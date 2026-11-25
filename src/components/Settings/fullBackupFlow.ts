// 設定頁「完整備份」新同步打開時（手機一律是）的匯出、還原流程（手機版第 5 階段 WP11，第 5 階段計畫 D15～D18）。
// 和畫面分開，才能用假的 port、假的同步控制器測順序（tests/fullBackupFlow.test.ts）。每個流程回傳要給用戶看的訊息
// （null＝不用說，例如取消選檔）。
//
// 還原（D17）一定照這個順序，前面任何一步失敗或取消，資料都沒有變動：
//   選檔 → 讀出並檢查（不改任何東西）→ 確認（加上兩台一起回到這份資料的說明）
//   → 整份還原的第一步（先同步成功、拍快照；沒同步成功就停，RESTORE_NEEDS_SYNC）
//   → 放回圖片（一律不蓋掉）→ 換上資料（整份還原的第二步）→ 告訴圖庫同步有變化
// zip 選好之後，不管成功、失敗、取消，最後一定 discard（放掉開著的檔）。
// 手機在加入雲端的資料之前（或同步控制器還沒建好）一律不還原，說要先同步（stage2 B17）。

import type { FullBackupPort, FullBackupProgress, GalleryRestoreResult } from '../../platform/fullBackupTypes.ts';
import type { GalleryDownloadAllStatus } from '../../platform/galleryTypes.ts';
import type { WholeRestoreBegin } from '../../platform/desktopSync.ts';
import type { ElectronAPI } from '../../types/electronApi.ts';
import { RESTORE_NEEDS_SYNC, RESTORE_NEEDS_SYNC_MESSAGE } from '../../sync/engine.ts';
import { isImportableData } from '../../shared/cloudSecrets.ts';
import { backupDataJson, backupZipFileName } from '../../shared/backupZip.ts';
import { NOT_LIFESYNC_BACKUP_MESSAGE } from '../../shared/errorMessages.ts';
import { withWholeRestoreSyncNote } from '../../domain/newSyncText.ts';
import type { SyncTextDevice } from '../../domain/newSyncText.ts';
import {
  SNAPSHOT_REASONS,
  confirmFullBackupRestoreMessage,
  snapshotFailedMessage,
  snapshotSavedNote,
} from '../../domain/overwriteGuard.ts';
import {
  backupRestoreAbortedMessage,
  backupRestoreSuccessMessage,
  confirmZipExportMessage,
  zipExportFailureMessage,
  zipExportSuccessMessage,
  zipGalleryFailureMessage,
  zipOpenFailureMessage,
  zipRestoreSuccessMessage,
} from '../../domain/backupRestore.ts';
import { downloadAllStatusLine } from '../../domain/galleryText.ts';

export type FlowDevice = 'computer' | 'phone';

/** 整份還原用到的同步控制器功能（src/platform/desktopSync.ts 的 DesktopSync） */
export interface WholeRestoreTarget {
  beginWholeRestore(reason: string): Promise<WholeRestoreBegin>;
  finishWholeRestore(content: unknown): Promise<void>;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 整份還原的第一步失敗時的說明（沒同步成功：直接給白話說明；其他：快照失敗） */
const beginFailedMessage = (failure: { error: string; code?: string }): string =>
  failure.code === RESTORE_NEEDS_SYNC ? failure.error : snapshotFailedMessage(failure);

const savedNote = (begun: Extract<WholeRestoreBegin, { ok: true }>, device: FlowDevice): string =>
  snapshotSavedNote({ ok: true, skipped: false, path: begun.snapshotPath }, { device });

// ── 還原完整備份 zip ──────────────────────────────────────────────────────────

export interface ZipRestoreDeps {
  port: FullBackupPort | null;
  /** 同步控制器；手機上還沒建好時 null */
  sync: WholeRestoreTarget | null;
  /** 同步模式是 active（已經加入雲端的資料）；手機不是的話不還原 */
  syncActive: boolean;
  device: FlowDevice;
  syncDevice: SyncTextDevice;
  confirm: (message: string) => boolean | Promise<boolean>;
  /** 還原完成：告訴圖庫同步有變化（plan D7） */
  markGalleryChanged: () => void;
  onProgress?: (p: FullBackupProgress) => void;
  /** 換到下一步時（畫面顯示「正在…」用） */
  onStep?: (step: 'open' | 'sync' | 'gallery' | 'data') => void;
}

export async function runZipRestore(deps: ZipRestoreDeps): Promise<string | null> {
  const { port, sync, device } = deps;
  // 手機加入雲端的資料之前不還原（B17）：不然另一台的變動之後又會跑回來
  if (!sync || (device === 'phone' && !deps.syncActive)) return RESTORE_NEEDS_SYNC_MESSAGE;
  if (!port) return '這個版本沒辦法還原完整備份。';

  deps.onStep?.('open');
  const opened = await port.openZip(deps.onProgress);
  if (!opened.ok) return zipOpenFailureMessage(opened);
  const { token } = opened;
  try {
    let data: unknown;
    try {
      data = JSON.parse(opened.dataJson);
    } catch {
      data = undefined;
    }
    if (!isImportableData(data)) return `沒辦法還原這份備份：${NOT_LIFESYNC_BACKUP_MESSAGE}\n\n目前的資料沒有變動。`;

    const confirmText = confirmFullBackupRestoreMessage(
      {
        kind: 'zip',
        createdAt: opened.manifest?.createdAt ?? null,
        createdBy: opened.manifest?.createdBy ?? null,
        imageCount: opened.imageCount,
        totalBytes: opened.totalBytes,
        missingReferencedImages: opened.manifest?.missingReferencedImages ?? 0,
        badImages: opened.problems.badImages,
      },
      { device },
    );
    if (!(await deps.confirm(withWholeRestoreSyncNote(confirmText, deps.syncDevice)))) return null;

    deps.onStep?.('sync');
    let begun: WholeRestoreBegin;
    try {
      begun = await sync.beginWholeRestore(SNAPSHOT_REASONS.backupRestore);
    } catch (error) {
      begun = { ok: false, error: errorText(error) };
    }
    if (!begun.ok) return beginFailedMessage(begun);

    deps.onStep?.('gallery');
    const gallery: GalleryRestoreResult = await port.restoreGallery(token, deps.onProgress);
    if (!gallery.ok) return zipGalleryFailureMessage(gallery, device);

    deps.onStep?.('data');
    try {
      await sync.finishWholeRestore(data);
    } catch (error) {
      return `還原時發生錯誤：${errorText(error)}`;
    }
    deps.markGalleryChanged();
    return zipRestoreSuccessMessage(gallery, { device, problems: opened.problems, snapshotNote: savedNote(begun, device) });
  } finally {
    await port.discard(token);
  }
}

// ── 匯出完整備份 zip ──────────────────────────────────────────────────────────

/** 資料用到、這台沒有的圖片（手機匯出前問，D18） */
export interface MissingImagesInfo {
  /** 這台沒有的張數（備份裡會少的） */
  missing: number;
  /** 其中雲端上有、可以先下載的張數 */
  downloadable: number;
  /** 可以下載的那些大約多大 */
  downloadableBytes: number;
}

export type MissingImagesChoice = 'download' | 'export' | 'cancel';

export interface ZipExportDeps {
  port: FullBackupPort | null;
  /** 畫面上目前的資料 */
  data: unknown;
  device: FlowDevice;
  confirm: (message: string) => boolean | Promise<boolean>;
  now?: () => Date;
  /** 手機：算一下缺幾張（電腦不給：主程序自己算，背景也會自動下載） */
  countMissing?: () => Promise<MissingImagesInfo>;
  /** 手機：缺圖片時讓用戶選（D18 的兩個按鈕和取消）；afterDownload：剛下載過一次、還是有缺 */
  chooseMissing?: (info: MissingImagesInfo, afterDownload: boolean) => Promise<MissingImagesChoice>;
  /** 手機：先下載缺的（圖庫同步的「下載全部圖片」，只在 Wi-Fi） */
  downloadMissing?: () => Promise<GalleryDownloadAllStatus | null>;
  onProgress?: (p: FullBackupProgress) => void;
  onStep?: (step: 'download' | 'export') => void;
}

export async function runZipExport(deps: ZipExportDeps): Promise<string | null> {
  const { port, device } = deps;
  if (!port) return '這個版本沒辦法匯出完整備份。';
  if (!(await deps.confirm(confirmZipExportMessage(device)))) return null;

  let missingReferencedImages = 0;
  if (deps.countMissing && deps.chooseMissing) {
    let afterDownload = false;
    for (;;) {
      const info = await deps.countMissing();
      if (info.missing <= 0) break;
      const choice = await deps.chooseMissing(info, afterDownload);
      if (choice === 'cancel') return null;
      if (choice === 'export' || !deps.downloadMissing) {
        missingReferencedImages = info.missing;
        break;
      }
      deps.onStep?.('download');
      const result = await deps.downloadMissing();
      if (!result) return '這台沒辦法下載全部圖片，沒有匯出。';
      if (result.state === 'idle') return '已經停止下載，沒有匯出。下載好的圖片會留著。';
      if (result.state !== 'done') return `${downloadAllStatusLine(result)?.text ?? '沒有下載完。'}\n\n沒有匯出。`;
      afterDownload = true;
    }
  }

  deps.onStep?.('export');
  const result = await port.exportZip(
    {
      dataJson: backupDataJson(deps.data),
      suggestedName: backupZipFileName((deps.now ?? (() => new Date()))()),
      missingReferencedImages,
    },
    deps.onProgress,
  );
  return result.ok ? zipExportSuccessMessage(result, device) : zipExportFailureMessage(result);
}

// ── 電腦版（新同步打開）還原以前的資料夾備份 ──────────────────────────────────

export interface FolderRestoreDeps {
  api: Pick<ElectronAPI, 'selectDirectory' | 'readFullBackupData' | 'restoreFullBackupGallery'>;
  sync: WholeRestoreTarget;
  syncDevice: SyncTextDevice;
  confirm: (message: string) => boolean | Promise<boolean>;
  markGalleryChanged: () => void;
  onStep?: (step: 'read' | 'sync' | 'gallery' | 'data') => void;
}

export async function runFolderRestore(deps: FolderRestoreDeps): Promise<string | null> {
  const { api, sync } = deps;
  const backupDir = await api.selectDirectory();
  if (!backupDir) return null;

  deps.onStep?.('read');
  const read = await api.readFullBackupData(backupDir);
  if (!read.success) return `還原失敗：${read.error}\n\n目前的資料沒有變動。`;
  // 主程序已經擋過；這裡再擋一次，避免把不是 LifeSync 的內容蓋進資料
  if (!isImportableData(read.data)) return '還原失敗：這個資料夾裡的資料檔不是 LifeSync 的資料。\n\n目前的資料沒有變動。';

  const confirmText = confirmFullBackupRestoreMessage({ kind: 'folder', imageCount: read.imageCount });
  if (!(await deps.confirm(withWholeRestoreSyncNote(confirmText, deps.syncDevice)))) return null;

  deps.onStep?.('sync');
  let begun: WholeRestoreBegin;
  try {
    begun = await sync.beginWholeRestore(SNAPSHOT_REASONS.backupRestore);
  } catch (error) {
    begun = { ok: false, error: errorText(error) };
  }
  if (!begun.ok) return beginFailedMessage(begun);

  deps.onStep?.('gallery');
  const copied = await api.restoreFullBackupGallery(backupDir);
  if (!copied.success) return `還原失敗：${copied.error}\n\n目前的資料沒有變動。`;
  if (copied.aborted) return backupRestoreAbortedMessage(copied.gallery);

  deps.onStep?.('data');
  try {
    await sync.finishWholeRestore(read.data);
  } catch (error) {
    return `還原時發生錯誤：${errorText(error)}`;
  }
  deps.markGalleryChanged();
  return `${backupRestoreSuccessMessage(copied.gallery)}${savedNote(begun, 'computer')}`;
}
