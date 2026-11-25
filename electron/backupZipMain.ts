// 電腦版完整備份 zip 在主程序這一側的 IPC（第 5 階段計畫 D15～D17；格式見 src/shared/backupZipIpc.ts）。
// 真正讀寫 zip 的是 electron/backupZip.ts；這裡只負責：存檔／開檔對話框、記住選好的 zip、進度事件、取消。
//
// 規則：
// - 新同步沒打開時一律回 NEW_SYNC_DISABLED：不開對話框、不讀寫任何檔案（電腦安裝版照舊用資料夾備份）。
// - 畫面拿不到也傳不進 zip 的路徑：open 選好的檔案只用一次性的 token 記在主程序，解圖庫時用 token 找回來；
//   讀完之後檔案大小或修改時間變了就不解（避免解到和剛剛還原的資料不同的一份）。
// - 解圖庫一律不覆蓋（overwrite: false，D17）。
// - 不丟錯，一律回 { ok: false, code, message }。
// 這個檔案刻意不 import electron（對話框和送進度的方式由 main.ts 傳進來），讓它能直接在 Node（Vitest）中測試。

import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { BackupZipError, exportBackupZip, extractBackupGallery, readBackupZip } from './backupZip.ts';
import { nodeError } from './nodeError.ts';
import { backupZipFileName } from '../src/shared/backupZip.ts';
import { describeFileError } from '../src/shared/errorMessages.ts';
import { BACKUP_ZIP_CHANNELS } from '../src/shared/backupZipIpc.ts';
import type {
  BackupZipExportResponse,
  BackupZipFailure,
  BackupZipOpenResponse,
  BackupZipProgressEvent,
  BackupZipRestoreGalleryResponse,
} from '../src/shared/backupZipIpc.ts';
import type { FullBackupProgress } from '../src/platform/fullBackupTypes.ts';

/** 對話框（main.ts 用 Electron 的 dialog 實作；測試給假的） */
export interface BackupZipDialogs {
  /** 存檔對話框；按取消時 null */
  chooseSavePath(suggestedName: string): Promise<string | null>;
  /** 開檔對話框（只選一個 zip）；按取消時 null */
  chooseOpenPath(): Promise<string | null>;
}

export interface BackupZipMainOptions {
  /** 新同步有沒有開；沒開時一律回 NEW_SYNC_DISABLED */
  enabled: boolean;
  /** 本機圖庫資料夾（main.ts 的 GALLERY_DIR） */
  galleryDir: string;
  dialogs: BackupZipDialogs;
  /** 寫圖庫之前要等的事（main.ts：啟動時清掉上次留下的暫存檔） */
  beforeGalleryWrite?: () => Promise<void>;
  /** 測試用：匯出時間 */
  now?: () => Date;
}

/** 送進度給畫面（每個請求一個；畫面關掉了就不送） */
export type ProgressSender = (event: BackupZipProgressEvent) => void;

const disabled = (): BackupZipFailure => ({ ok: false, code: 'NEW_SYNC_DISABLED', message: 'New sync is turned off' });
const cancelled = (): BackupZipFailure => ({ ok: false, code: 'CANCELLED', message: '已取消' });

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 錯誤 → 回傳格式 */
function failureOf(error: unknown, action: 'export-backup' | 'restore-backup'): BackupZipFailure {
  if (error instanceof BackupZipError) return { ok: false, code: error.code, message: error.message, detail: error.detail };
  const e = nodeError(error);
  if (e?.code === 'ENOSPC') return { ok: false, code: 'NO_SPACE', message: '磁碟空間不夠', detail: e.code };
  return { ok: false, code: 'FILE_ERROR', message: describeFileError(error, { action }), detail: e?.code ?? 'FILE_ERROR' };
}

/** 對話框預設的檔名：畫面給的要是單純的「xxx.zip」（不能有資料夾、Windows 不允許的字元），否則用現在時間產生 */
export function safeSuggestedName(name: unknown, now: Date): string {
  if (
    typeof name === 'string' &&
    name.length <= 200 &&
    /\.zip$/i.test(name) &&
    // eslint-disable-next-line no-control-regex
    !/[<>:"/\\|?*\u0000-\u001f]/.test(name) &&
    name.trim() === name &&
    !name.startsWith('.')
  ) {
    return name;
  }
  return backupZipFileName(now);
}

interface OpenedZip {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface BackupZipMain {
  exportZip(request: unknown, send: ProgressSender): Promise<BackupZipExportResponse>;
  openZip(request: unknown, send: ProgressSender): Promise<BackupZipOpenResponse>;
  restoreGallery(request: unknown, send: ProgressSender): Promise<BackupZipRestoreGalleryResponse>;
  discard(token: unknown): Promise<{ ok: true } | BackupZipFailure>;
  cancel(): Promise<{ ok: true } | BackupZipFailure>;
}

export function createBackupZipMain(options: BackupZipMainOptions): BackupZipMain {
  const { enabled, galleryDir, dialogs } = options;
  const now = options.now ?? (() => new Date());
  const opened = new Map<string, OpenedZip>();
  // 正在做的動作；cancel() 一次全部取消
  const running = new Set<AbortController>();

  /** 執行一個可以取消的動作 */
  const withAbort = async <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    running.add(controller);
    try {
      return await fn(controller.signal);
    } finally {
      running.delete(controller);
    }
  };

  const requestIdOf = (request: unknown): string | null =>
    isPlainObject(request) && typeof request.requestId === 'string' && request.requestId.length <= 100 ? request.requestId : null;

  const badRequest = (message: string): BackupZipFailure => ({ ok: false, code: 'UNKNOWN', message, detail: 'INVALID_ARGUMENT' });

  return {
    async exportZip(request, send) {
      if (!enabled) return disabled();
      const requestId = requestIdOf(request);
      if (!requestId || !isPlainObject(request) || typeof request.dataJson !== 'string') {
        return badRequest('匯出的請求格式不對');
      }
      let data: unknown;
      try {
        data = JSON.parse(request.dataJson);
      } catch {
        return badRequest('要匯出的資料不是正確的 JSON');
      }
      const startedAt = now();
      let target = await dialogs.chooseSavePath(safeSuggestedName(request.suggestedName, startedAt));
      if (!target) return cancelled();
      if (!/\.zip$/i.test(target)) {
        // 用戶自己打的檔名沒有 .zip：補上。補上後的檔名已經有檔案時不蓋掉（對話框沒問過用戶這個名字）
        target = `${target}.zip`;
        if (await fs.stat(target).then(() => true, () => false)) {
          return { ok: false, code: 'FILE_ERROR', message: `已經有「${path.basename(target)}」，請換一個檔名`, detail: 'EEXIST' };
        }
      }
      try {
        const result = await withAbort((signal) =>
          exportBackupZip({
            data,
            galleryDir,
            targetPath: target,
            signal,
            now: startedAt,
            createdBy: 'desktop',
            onProgress: (progress) => send({ requestId, progress }),
          }),
        );
        return {
          ok: true,
          fileName: result.fileName,
          path: result.path,
          imageCount: result.imageCount,
          totalBytes: result.bytes,
          missingReferencedImages: result.manifest.missingReferencedImages,
          skipped: result.skipped,
        };
      } catch (error) {
        return failureOf(error, 'export-backup');
      }
    },

    async openZip(request, send) {
      if (!enabled) return disabled();
      const requestId = requestIdOf(request);
      if (!requestId) return badRequest('開啟備份的請求格式不對');
      const zipPath = await dialogs.chooseOpenPath();
      if (!zipPath) return cancelled();
      try {
        const before = await fs.stat(zipPath);
        const progress = (bytesDone: number): FullBackupProgress => ({ phase: 'read', done: 0, total: 0, bytesDone, bytesTotal: before.size });
        send({ requestId, progress: progress(0) });
        const read = await withAbort((signal) => readBackupZip(zipPath, { signal }));
        send({ requestId, progress: progress(before.size) });
        const token = crypto.randomBytes(16).toString('hex');
        opened.set(token, { path: zipPath, size: before.size, mtimeMs: before.mtimeMs });
        return {
          ok: true,
          token,
          dataJson: read.dataJson,
          manifest: read.manifest,
          imageCount: read.imageCount,
          totalBytes: read.totalBytes,
          problems: read.problems,
        };
      } catch (error) {
        return failureOf(error, 'restore-backup');
      }
    },

    async restoreGallery(request, send) {
      if (!enabled) return disabled();
      const requestId = requestIdOf(request);
      const token = isPlainObject(request) && typeof request.token === 'string' ? request.token : null;
      if (!requestId || !token) return badRequest('還原圖庫的請求格式不對');
      const zip = opened.get(token);
      if (!zip) return { ok: false, code: 'UNKNOWN', message: '找不到剛才選的備份，請重新選一次', detail: 'UNKNOWN_TOKEN' };
      try {
        const current = await fs.stat(zip.path);
        if (current.size !== zip.size || current.mtimeMs !== zip.mtimeMs) {
          return { ok: false, code: 'FILE_ERROR', message: '備份檔在讀完之後被改動了，請重新選一次', detail: 'CHANGED' };
        }
        await options.beforeGalleryWrite?.();
        const result = await withAbort((signal) =>
          extractBackupGallery(zip.path, galleryDir, {
            overwrite: false,
            signal,
            onProgress: (progress) => send({ requestId, progress }),
          }),
        );
        if (result.aborted) return cancelled();
        return {
          ok: true,
          added: result.written,
          skippedSame: result.skippedSame,
          conflicts: result.conflicts,
          failed: result.failed,
          ignored: result.ignored,
          errors: result.errors,
        };
      } catch (error) {
        return failureOf(error, 'restore-backup');
      }
    },

    async discard(token) {
      if (!enabled) return disabled();
      if (typeof token === 'string') opened.delete(token);
      return { ok: true };
    },

    async cancel() {
      if (!enabled) return disabled();
      for (const controller of running) controller.abort();
      return { ok: true };
    },
  };
}

/** 在 main.ts 註冊 IPC（新同步沒開時也註冊，只回 NEW_SYNC_DISABLED） */
export function setupBackupZipHandlers(ipcMain: Pick<IpcMain, 'handle'>, main: BackupZipMain): void {
  const senderOf =
    (event: IpcMainInvokeEvent): ProgressSender =>
    (progressEvent) => {
      if (!event.sender.isDestroyed()) event.sender.send(BACKUP_ZIP_CHANNELS.progress, progressEvent);
    };
  ipcMain.handle(BACKUP_ZIP_CHANNELS.export, (event, request: unknown) => main.exportZip(request, senderOf(event)));
  ipcMain.handle(BACKUP_ZIP_CHANNELS.open, (event, request: unknown) => main.openZip(request, senderOf(event)));
  ipcMain.handle(BACKUP_ZIP_CHANNELS.restoreGallery, (event, request: unknown) => main.restoreGallery(request, senderOf(event)));
  ipcMain.handle(BACKUP_ZIP_CHANNELS.discard, (_event, token: unknown) => main.discard(token));
  ipcMain.handle(BACKUP_ZIP_CHANNELS.cancel, () => main.cancel());
}
