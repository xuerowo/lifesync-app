// 電腦版第 5 階段的接線（WP8）裡不必載入 main.ts 的部分：
// - 畫面那一側的 desktopGalleryPort.ts、desktopFullBackup.ts 怎麼呼叫 IPC、怎麼分辨進度、IPC 壞掉時不丟錯
// - preload.ts 用的頻道名稱和 src/shared 的常數一致（preload 不能 import，只能寫死字串）
// - sync-gallery 處理程序只在新同步打開、要上傳時才問裝置代號
// - 啟動時清暫存檔只清符合樣式的檔案
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesktopGalleryPort } from '../src/platform/desktopGalleryPort.ts';
import { createDesktopFullBackup } from '../src/platform/desktopFullBackup.ts';
import type { BackupZipInvoker } from '../src/platform/desktopFullBackup.ts';
import { BACKUP_ZIP_CHANNELS } from '../src/shared/backupZipIpc.ts';
import type { BackupZipProgressEvent } from '../src/shared/backupZipIpc.ts';
import { SYNC_GALLERY_CHANNEL } from '../src/shared/syncGalleryIpc.ts';
import { LEGACY_CLEANUP_IPC } from '../src/shared/legacyCleanup.ts';
import type { SyncGalleryRequest, SyncGalleryResponse } from '../src/shared/syncGalleryIpc.ts';
import { handleSyncGalleryRequest } from '../electron/syncGalleryMain.ts';
import { removeLeftoverGalleryTemps } from '../electron/galleryFiles.ts';
import type { FullBackupProgress } from '../src/platform/fullBackupTypes.ts';

const access = { connection: { url: 'http://127.0.0.1:1/', username: 'u', password: 'p' }, masterPassword: 'm' };

describe('desktopGalleryPort', () => {
  it('每個方法送對應的 sync-gallery 請求，原樣回傳主程序的結果；只帶連線和主密碼', async () => {
    const seen: SyncGalleryRequest[] = [];
    const port = createDesktopGalleryPort({
      syncGallery: async (request) => {
        seen.push(request);
        return { ok: true, files: [] } as SyncGalleryResponse;
      },
    });
    expect(port?.platform).toBe('desktop');
    await port!.list();
    await port!.stat('a.png');
    await port!.hash('a.png');
    const transport = { list: () => {} };
    await port!.upload({ name: 'a.png', remotePath: '/LifeSync/gallery/a.png.e2ee.0123456789ab.tmp', access: { ...access, transport } as typeof access });
    await port!.download({ name: 'a.png', remotePath: '/LifeSync/gallery/a.png.e2ee', access, maxBytes: 10 });
    await port!.download({ name: 'b.png', remotePath: '/LifeSync/gallery/b.png.e2ee', access });
    expect(seen).toEqual([
      { op: 'list' },
      { op: 'stat', name: 'a.png' },
      { op: 'hash', name: 'a.png' },
      { op: 'upload', name: 'a.png', remotePath: '/LifeSync/gallery/a.png.e2ee.0123456789ab.tmp', access },
      { op: 'download', name: 'a.png', remotePath: '/LifeSync/gallery/a.png.e2ee', access, maxBytes: 10 },
      { op: 'download', name: 'b.png', remotePath: '/LifeSync/gallery/b.png.e2ee', access },
    ]);
  });

  it('IPC 丟錯或回傳格式不對：不丟錯，回 BAD_RESPONSE；主程序的失敗原樣回傳', async () => {
    const throwing = createDesktopGalleryPort({ syncGallery: async () => { throw new Error('boom'); } });
    expect(await throwing!.list()).toMatchObject({ ok: false, code: 'BAD_RESPONSE' });
    const weird = createDesktopGalleryPort({ syncGallery: async () => null as unknown as SyncGalleryResponse });
    expect(await weird!.stat('a.png')).toMatchObject({ ok: false, code: 'BAD_RESPONSE' });
    const off = createDesktopGalleryPort({ syncGallery: async () => ({ ok: false, code: 'NEW_SYNC_DISABLED', message: 'off' }) });
    expect(await off!.hash('a.png')).toEqual({ ok: false, code: 'NEW_SYNC_DISABLED', message: 'off' });
  });

  it('沒有 syncGallery（舊的 preload）時回 null', () => {
    expect(createDesktopGalleryPort({} as never)).toBeNull();
    expect(createDesktopGalleryPort(undefined)).toBeNull();
  });
});

describe('desktopFullBackup', () => {
  function fakeApi() {
    const listeners = new Set<(e: BackupZipProgressEvent) => void>();
    const emit = (e: BackupZipProgressEvent) => listeners.forEach((l) => l(e));
    const progress = (phase: FullBackupProgress['phase']): FullBackupProgress => ({ phase, done: 1, total: 2, bytesDone: 3, bytesTotal: 4 });
    const api: BackupZipInvoker & { calls: unknown[][] } = {
      calls: [],
      backupZipExport: vi.fn<BackupZipInvoker['backupZipExport']>(async (request) => {
        api.calls.push(['export', request]);
        emit({ requestId: 'someone-else', progress: progress('read') });
        emit({ requestId: request.requestId, progress: progress('export') });
        return { ok: true, fileName: 'x.zip', path: 'C:\\x.zip', imageCount: 0, totalBytes: 1, missingReferencedImages: 0, skipped: [] };
      }),
      backupZipOpen: vi.fn<BackupZipInvoker['backupZipOpen']>(async (request) => {
        api.calls.push(['open', request]);
        emit({ requestId: request.requestId, progress: progress('read') });
        return { ok: false, code: 'CANCELLED', message: '已取消' };
      }),
      backupZipRestoreGallery: vi.fn<BackupZipInvoker['backupZipRestoreGallery']>(async (request) => {
        api.calls.push(['restore', request]);
        emit({ requestId: request.requestId, progress: progress('restoreGallery') });
        return { ok: true, added: 1, skippedSame: 0, conflicts: [], failed: 0, ignored: 0, errors: [] };
      }),
      backupZipDiscard: vi.fn(async () => ({ ok: true as const })),
      backupZipCancel: vi.fn(async () => ({ ok: true as const })),
      onBackupZipProgress: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    return { api, listeners };
  }

  it('只收自己請求的進度；做完就取消監聽', async () => {
    const { api, listeners } = fakeApi();
    const port = createDesktopFullBackup(api)!;
    const got: FullBackupProgress[] = [];
    const exported = await port.exportZip({ dataJson: '{}', suggestedName: 'x.zip', missingReferencedImages: 3 }, (p) => got.push(p));
    expect(exported).toMatchObject({ ok: true, fileName: 'x.zip' });
    expect(got.map((p) => p.phase)).toEqual(['export']);
    expect(listeners.size).toBe(0);
    const request = api.calls[0][1] as { requestId: string; dataJson: string; suggestedName: string };
    expect(request).toEqual({ requestId: request.requestId, dataJson: '{}', suggestedName: 'x.zip' });

    got.length = 0;
    expect(await port.openZip((p) => got.push(p))).toMatchObject({ ok: false, code: 'CANCELLED' });
    expect(await port.restoreGallery('tok', (p) => got.push(p))).toMatchObject({ ok: true, added: 1 });
    expect(got.map((p) => p.phase)).toEqual(['read', 'restoreGallery']);
    expect((api.calls[2][1] as { token: string }).token).toBe('tok');
    // 每個請求的 requestId 都不一樣
    const ids = api.calls.map((c) => (c[1] as { requestId: string }).requestId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(listeners.size).toBe(0);

    await port.discard('tok');
    await port.cancel();
    expect(api.backupZipDiscard).toHaveBeenCalledWith('tok');
    expect(api.backupZipCancel).toHaveBeenCalled();
  });

  it('IPC 丟錯或回傳格式不對：不丟錯，回 UNKNOWN；監聽照樣取消', async () => {
    const { api, listeners } = fakeApi();
    api.backupZipOpen = async () => {
      throw new Error('boom');
    };
    api.backupZipRestoreGallery = async () => 'weird' as never;
    api.backupZipCancel = async () => {
      throw new Error('boom');
    };
    const port = createDesktopFullBackup(api)!;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await port.openZip(() => {})).toMatchObject({ ok: false, code: 'UNKNOWN' });
    expect(await port.restoreGallery('t', () => {})).toMatchObject({ ok: false, code: 'UNKNOWN' });
    await expect(port.cancel()).resolves.toBeUndefined();
    expect(listeners.size).toBe(0);
    vi.restoreAllMocks();
  });

  it('少了任何一個方法（舊的 preload）時回 null', () => {
    const { api } = fakeApi();
    const { onBackupZipProgress: _drop, ...partial } = api;
    expect(createDesktopFullBackup(partial as never)).toBeNull();
    expect(createDesktopFullBackup(undefined)).toBeNull();
  });
});

describe('preload.ts 的頻道名稱', () => {
  it('和 src/shared 的常數一致', () => {
    const preload = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.ts'), 'utf-8');
    expect(preload).toContain(`ipcRenderer.invoke('${SYNC_GALLERY_CHANNEL}', request)`);
    expect(preload).toContain(`ipcRenderer.invoke('${BACKUP_ZIP_CHANNELS.export}', request)`);
    expect(preload).toContain(`ipcRenderer.invoke('${BACKUP_ZIP_CHANNELS.open}', request)`);
    expect(preload).toContain(`ipcRenderer.invoke('${BACKUP_ZIP_CHANNELS.restoreGallery}', request)`);
    expect(preload).toContain(`ipcRenderer.invoke('${BACKUP_ZIP_CHANNELS.discard}', token)`);
    expect(preload).toContain(`ipcRenderer.invoke('${BACKUP_ZIP_CHANNELS.cancel}')`);
    expect(preload).toContain(`ipcRenderer.on('${BACKUP_ZIP_CHANNELS.progress}', handler)`);
    expect(preload).toContain(`ipcRenderer.removeListener('${BACKUP_ZIP_CHANNELS.progress}', handler)`);
  });

  it('資料夾還原的兩步和 main.ts 註冊的頻道一致', () => {
    const preload = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.ts'), 'utf-8');
    const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.ts'), 'utf-8');
    for (const channel of ['full-backup-read-data', 'full-backup-restore-gallery']) {
      expect(preload).toContain(`ipcRenderer.invoke('${channel}', backupDir)`);
      expect(main).toContain(`ipcMain.handle('${channel}'`);
    }
  });

  it('清掉舊版雲端檔案的兩個頻道和 LEGACY_CLEANUP_IPC 一致', () => {
    const preload = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.ts'), 'utf-8');
    expect(preload).toContain(`ipcRenderer.invoke('${LEGACY_CLEANUP_IPC.plan}')`);
    expect(preload).toContain(`ipcRenderer.invoke('${LEGACY_CLEANUP_IPC.execute}', { token: String(token ?? '') })`);
  });
});

describe('sync-gallery 處理程序', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-sync-gallery-handler-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('新同步沒開：不問裝置代號、不等清理，回 NEW_SYNC_DISABLED', async () => {
    const getDeviceId = vi.fn(() => '0123456789ab');
    const beforeEach = vi.fn(async () => {});
    const result = await handleSyncGalleryRequest({ op: 'upload', name: 'a.png', remotePath: '/LifeSync/gallery/a.png.e2ee', access }, {
      enabled: false,
      galleryDir: dir,
      getDeviceId,
      beforeEach,
    });
    expect(result).toMatchObject({ ok: false, code: 'NEW_SYNC_DISABLED' });
    expect(getDeviceId).not.toHaveBeenCalled();
    expect(beforeEach).not.toHaveBeenCalled();
  });

  it('打開時：只有上傳才問裝置代號，用它擋別台的暫存檔；讀不到身分時不上傳', async () => {
    fs.writeFileSync(path.join(dir, 'a.png'), 'A');
    const getDeviceId = vi.fn(() => '0123456789ab');
    const options = { enabled: true, galleryDir: dir, getDeviceId };
    expect(await handleSyncGalleryRequest({ op: 'list' }, options)).toEqual({ ok: true, files: [{ name: 'a.png', size: 1 }] });
    expect(getDeviceId).not.toHaveBeenCalled();
    const other = await handleSyncGalleryRequest(
      { op: 'upload', name: 'a.png', remotePath: '/LifeSync/gallery/a.png.e2ee.ba9876543210.tmp', access },
      options,
    );
    expect(other).toMatchObject({ ok: false, code: 'UNSAFE_NAME' });
    expect(getDeviceId).toHaveBeenCalledTimes(1);

    const broken = await handleSyncGalleryRequest(
      { op: 'upload', name: 'a.png', remotePath: '/LifeSync/gallery/a.png.e2ee.0123456789ab.tmp', access },
      { ...options, getDeviceId: () => { throw new Error('disk gone'); } },
    );
    expect(broken).toMatchObject({ ok: false, code: 'FILE_ERROR' });
  });
});

describe('removeLeftoverGalleryTemps', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-gallery-temps-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('只刪新同步和 zip 還原用的暫存檔樣式，其他檔案和資料夾不碰', async () => {
    const remove = ['.import-0123456789abcdef.download.tmp', '.download-0123456789abcdef.download.tmp', '.zip-restore-0123456789abcdef.download.tmp'];
    const keep = [
      'cat.png',
      'cat.png.download.tmp', // 舊的下載圖庫用的暫存檔樣式（cloudManager.ts），不歸這裡管
      '.import-FEDCBA9876543210.download.tmp', // 大寫（Windows 不分大小寫，所以用和上面不同的十六進位）
      '.import-0123456789abcde.download.tmp',
      '.other-0123456789abcdef.download.tmp',
      '.download-0123456789abcdef.download.tmp.png',
    ];
    for (const name of [...remove, ...keep]) fs.writeFileSync(path.join(dir, name), 'x');
    fs.mkdirSync(path.join(dir, '.download-fedcba9876543210.download.tmp'));
    expect(await removeLeftoverGalleryTemps(dir)).toBe(3);
    expect(fs.readdirSync(dir).sort()).toEqual([...keep, '.download-fedcba9876543210.download.tmp'].sort());
  });

  it('圖庫資料夾不存在：什麼都不做', async () => {
    expect(await removeLeftoverGalleryTemps(path.join(dir, 'nope'))).toBe(0);
    expect(fs.existsSync(path.join(dir, 'nope'))).toBe(false);
  });
});
