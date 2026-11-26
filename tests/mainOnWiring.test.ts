// 電腦版新同步打開（沙盒 --new-sync）時 electron/main.ts 的第 5 階段接線（第 5 階段計畫 D11、D14、D16、D17、C7、C9）：
// - 啟動時清掉圖庫裡上次留下的暫存檔（只清符合樣式的，其他檔案不碰）
// - sync-images 用內容雜湊檔名；import-full-backup 不蓋掉同名的圖（相同略過、不同保留本機的並列出）
// - sync-gallery 接到 performSyncGallery：上傳的暫存檔一定要是這台身分檔的裝置代號
// - 完整備份 zip 的 IPC：存檔對話框 → 匯出；開檔對話框 → 讀出資料；解圖庫不覆蓋
// - 清掉沒用到的圖片（只給新同步關著的電腦版）：IPC 有註冊，但新同步打開時一律回 NEW_SYNC_ENABLED，不連雲端、不碰圖庫、不跳視窗
// 真的載入 main.ts（electron 換成 tests/fakeElectron.ts），連本機測試伺服器（scripts/mock-webdav.ts）。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeElectron, invoke } from './fakeElectron.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { BACKUP_ZIP_CHANNELS } from '../src/shared/backupZipIpc.ts';
import type { BackupZipExportResponse, BackupZipOpenResponse, BackupZipRestoreGalleryResponse } from '../src/shared/backupZipIpc.ts';
import { SYNC_GALLERY_CHANNEL } from '../src/shared/syncGalleryIpc.ts';
import { NEW_SYNC_IPC } from '../src/shared/newSyncSetting.ts';
import { LEGACY_CLEANUP_IPC } from '../src/shared/legacyCleanup.ts';
import { UNUSED_IMAGES_IPC } from '../src/shared/unusedImages.ts';
import { encryptedSize, parseContentHashName } from '../src/shared/galleryNames.ts';
import { galleryTempPath } from '../src/sync/cloudLayout.ts';
import type { ImportFullBackupResult, SyncImagesResult } from '../src/types/electronApi.ts';
import type { SyncIdentityGetResult } from '../src/shared/syncIdentity.ts';

vi.mock('electron', async () => (await import('./fakeElectron.ts')).fakeElectronModule);

let tmpRoot: string;
let dataDir: string;
let galleryDir: string;
let server: MockWebDavServer;
const requests: string[] = [];
let access: { connection: { url: string; username: string; password: string }; masterPassword: string };
const LEFTOVERS = ['.download-0123456789abcdef.download.tmp', '.import-fedcba9876543210.download.tmp', '.zip-restore-00112233445566ff.download.tmp'];
const NOT_LEFTOVERS = ['keep.download.tmp', '.download-XYZ.download.tmp', 'old.png'];
const savedEnv = { ...process.env };

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-main-on-'));
  dataDir = path.join(tmpRoot, 'data');
  galleryDir = path.join(dataDir, 'gallery');
  fs.mkdirSync(galleryDir, { recursive: true });
  for (const name of [...LEFTOVERS, ...NOT_LEFTOVERS]) fs.writeFileSync(path.join(galleryDir, name), 'x');
  server = await startMockWebDav({ root: path.join(tmpRoot, 'mock'), port: 0, log: (line) => requests.push(line) });
  access = { connection: { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD }, masterPassword: 'test-master' };

  process.env.LIFESYNC_DATA_DIR = dataDir;
  process.env.LIFESYNC_NEW_SYNC = '1';
  delete process.env.LIFESYNC_SYNC_TEST_CONFIG;
  fakeElectron.paths.set('documents', path.join(tmpRoot, 'documents'));
  delete process.env.VITE_DEV_SERVER_URL;
  delete process.env.LIFESYNC_DEBUG;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await import('../electron/main.ts');
});

afterAll(async () => {
  await server?.close();
  process.env = savedEnv;
  vi.restoreAllMocks();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const writeSource = (name: string, content: string | Buffer): string => {
  const dir = path.join(tmpRoot, 'pool');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
  return path.join(dir, name);
};

describe('新同步打開時 main.ts 的接線', () => {
  it('啟動時清掉圖庫裡上次留下的暫存檔，其他檔案不碰', async () => {
    // 任何 sync-gallery 請求都會先等清理做完
    const { result } = await invoke<{ ok: boolean }>(SYNC_GALLERY_CHANNEL, { op: 'list' });
    expect(result.ok).toBe(true);
    const left = fs.readdirSync(galleryDir);
    for (const name of LEFTOVERS) expect(left).not.toContain(name);
    for (const name of NOT_LEFTOVERS) expect(left).toContain(name);
  });

  it('sync-images 用內容雜湊檔名（兩次加同一張得到同一個名字）', async () => {
    const src = writeSource('My Cat.PNG', 'cat-bytes');
    const first = await invoke<SyncImagesResult>('sync-images', [src]);
    expect(first.result.success).toBe(true);
    if (!first.result.success) return;
    const name = first.result.images[0].name;
    expect(parseContentHashName(name)).not.toBeNull();
    expect(name).toMatch(/^My Cat-[0-9a-f]{16}\.png$/);
    expect(first.result.images[0].path).toBe(path.join('gallery', name));
    const again = await invoke<SyncImagesResult>('sync-images', [src]);
    expect(again.result).toMatchObject({ success: true, images: [{ name }] });
  });

  it('import-full-backup 不蓋掉同名的圖：相同略過，不同保留本機的並列出', async () => {
    const backupDir = path.join(tmpRoot, 'LifeSync_Backup_20261125_093000');
    fs.mkdirSync(path.join(backupDir, 'gallery'), { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'lifesync-data.json'), JSON.stringify({ majorTasks: [] }));
    fs.writeFileSync(path.join(backupDir, 'gallery', 'new.png'), 'NEW');
    fs.writeFileSync(path.join(backupDir, 'gallery', 'same.png'), 'SAME');
    fs.writeFileSync(path.join(backupDir, 'gallery', 'differs.png'), 'FROM-BACKUP');
    fs.writeFileSync(path.join(galleryDir, 'same.png'), 'SAME');
    fs.writeFileSync(path.join(galleryDir, 'differs.png'), 'LOCAL');

    const { result } = await invoke<ImportFullBackupResult>('import-full-backup', backupDir);
    expect(result).toMatchObject({
      success: true,
      gallery: { found: true, total: 3, copied: 1, failed: 0, skippedSame: 1, conflicts: ['differs.png'] },
    });
    expect(fs.readFileSync(path.join(galleryDir, 'differs.png'), 'utf-8')).toBe('LOCAL');
    expect(fs.readFileSync(path.join(galleryDir, 'new.png'), 'utf-8')).toBe('NEW');
  });

  it('資料夾還原分兩步（D17）：先只讀資料（圖庫不動），第二步才放圖片、不蓋掉同名的', async () => {
    const backupDir = path.join(tmpRoot, 'LifeSync_Backup_20261125_101500');
    fs.mkdirSync(path.join(backupDir, 'gallery', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'lifesync-data.json'), JSON.stringify({ majorTasks: [{ id: 'm1' }] }));
    fs.writeFileSync(path.join(backupDir, 'gallery', 'step-new.png'), 'STEP-NEW');
    fs.writeFileSync(path.join(backupDir, 'gallery', 'step-differs.png'), 'FROM-BACKUP');
    fs.writeFileSync(path.join(galleryDir, 'step-differs.png'), 'LOCAL');

    const read = await invoke('full-backup-read-data', backupDir);
    expect(read.result).toEqual({ success: true, data: { majorTasks: [{ id: 'm1' }] }, imageCount: 2 });
    expect(fs.existsSync(path.join(galleryDir, 'step-new.png'))).toBe(false);

    const copied = await invoke('full-backup-restore-gallery', backupDir);
    expect(copied.result).toMatchObject({
      success: true,
      aborted: false,
      gallery: { found: true, total: 2, copied: 1, failed: 0, skippedSame: 0, conflicts: ['step-differs.png'] },
    });
    expect(fs.readFileSync(path.join(galleryDir, 'step-differs.png'), 'utf-8')).toBe('LOCAL');
    expect(fs.readFileSync(path.join(galleryDir, 'step-new.png'), 'utf-8')).toBe('STEP-NEW');

    // 不是 LifeSync 的資料、沒選資料夾：第一步就擋下
    const notOurs = path.join(tmpRoot, 'not-ours');
    fs.mkdirSync(notOurs, { recursive: true });
    fs.writeFileSync(path.join(notOurs, 'lifesync-data.json'), JSON.stringify({ hello: 1 }));
    expect((await invoke('full-backup-read-data', notOurs)).result).toMatchObject({ success: false });
    expect((await invoke('full-backup-read-data', '')).result).toMatchObject({ success: false });
    expect((await invoke('full-backup-restore-gallery', null)).result).toMatchObject({ success: false });
  });

  it('sync-gallery 上傳到這台裝置代號的暫存檔（大小 = 原圖 + 44）；別台的代號被擋', async () => {
    const identity = (await invoke<SyncIdentityGetResult>('sync-identity-get')).result;
    expect(identity.ok).toBe(true);
    if (!identity.ok) return;
    const deviceId = identity.identity.deviceId;
    fs.mkdirSync(path.join(server.davDir, 'LifeSync', 'gallery'), { recursive: true });
    const plain = Buffer.from('a-picture');
    fs.writeFileSync(path.join(galleryDir, 'pic.png'), plain);

    const remotePath = galleryTempPath('pic.png', deviceId);
    const { result } = await invoke<{ ok: boolean; encryptedBytes?: number }>(SYNC_GALLERY_CHANNEL, {
      op: 'upload',
      name: 'pic.png',
      remotePath,
      access,
    });
    expect(result).toEqual({ ok: true, encryptedBytes: encryptedSize(plain.length) });
    const onServer = path.join(server.davDir, ...remotePath.split('/').filter(Boolean));
    expect(fs.statSync(onServer).size).toBe(plain.length + 44);

    const other = deviceId === 'aaaaaaaaaaaa' ? 'bbbbbbbbbbbb' : 'aaaaaaaaaaaa';
    const refused = await invoke<{ ok: boolean; code?: string }>(SYNC_GALLERY_CHANNEL, {
      op: 'upload',
      name: 'pic.png',
      remotePath: galleryTempPath('pic.png', other),
      access,
    });
    expect(refused.result).toMatchObject({ ok: false, code: 'UNSAFE_NAME' });
  });

  it('完整備份 zip：匯出、讀出資料、解圖庫不覆蓋', async () => {
    const zipPath = path.join(tmpRoot, 'out', 'LifeSync_Backup_20261125_093000.zip');
    fs.mkdirSync(path.dirname(zipPath), { recursive: true });
    fakeElectron.dialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: zipPath });
    const dataJson = JSON.stringify({ majorTasks: [{ id: 'm1' }] }, null, 2);
    const exported = await invoke<BackupZipExportResponse>(BACKUP_ZIP_CHANNELS.export, {
      requestId: 'e1',
      dataJson,
      suggestedName: 'LifeSync_Backup_20261125_093000.zip',
    });
    expect(exported.result).toMatchObject({ ok: true, fileName: 'LifeSync_Backup_20261125_093000.zip', path: zipPath });
    expect(fs.existsSync(zipPath)).toBe(true);
    expect(fs.existsSync(`${zipPath}.partial`)).toBe(false);
    expect(exported.sent.length).toBeGreaterThan(0);
    expect(exported.sent.every(([channel, payload]) => channel === BACKUP_ZIP_CHANNELS.progress && (payload as { requestId: string }).requestId === 'e1')).toBe(true);
    // 預設檔名照畫面給的
    const saveOptions = fakeElectron.dialog.showSaveDialog.mock.calls.at(-1)?.at(-1) as { defaultPath: string };
    expect(path.basename(saveOptions.defaultPath)).toBe('LifeSync_Backup_20261125_093000.zip');

    // 本機改掉一張、刪掉一張，再還原
    fs.writeFileSync(path.join(galleryDir, 'pic.png'), 'changed-locally');
    fs.rmSync(path.join(galleryDir, 'new.png'));
    fakeElectron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [zipPath] });
    const opened = await invoke<BackupZipOpenResponse>(BACKUP_ZIP_CHANNELS.open, { requestId: 'o1' });
    expect(opened.result.ok).toBe(true);
    if (!opened.result.ok) return;
    expect(opened.result.dataJson).toBe(dataJson);
    expect(opened.result.manifest?.createdBy).toBe('desktop');

    const restored = await invoke<BackupZipRestoreGalleryResponse>(BACKUP_ZIP_CHANNELS.restoreGallery, { requestId: 'g1', token: opened.result.token });
    expect(restored.result).toMatchObject({ ok: true, added: 1, conflicts: ['pic.png'], failed: 0 });
    expect(fs.readFileSync(path.join(galleryDir, 'pic.png'), 'utf-8')).toBe('changed-locally');
    expect(fs.readFileSync(path.join(galleryDir, 'new.png'), 'utf-8')).toBe('NEW');

    expect((await invoke(BACKUP_ZIP_CHANNELS.discard, opened.result.token)).result).toEqual({ ok: true });
    const afterDiscard = await invoke<BackupZipRestoreGalleryResponse>(BACKUP_ZIP_CHANNELS.restoreGallery, { requestId: 'g2', token: opened.result.token });
    expect(afterDiscard.result).toMatchObject({ ok: false, detail: 'UNKNOWN_TOKEN' });
  });

  it('第 6 階段：--new-sync 的雲端設定來源是 test；沒有開關檔時 setting 是 null，sync-test-config-get 不回 USER_CONFIG', async () => {
    expect((await invoke(NEW_SYNC_IPC.settingGet)).result).toEqual({ active: true, configSource: 'test', setting: null, corrupt: false });
    // 測試裡沒給測試用設定檔：照舊回 NO_TEST_CONFIG（不是 USER_CONFIG）
    expect((await invoke('sync-test-config-get')).result).toMatchObject({ ok: false, code: 'NO_TEST_CONFIG' });
    // 清掉舊版雲端檔案（WP8）只給用自己雲端設定的電腦：測試用雲端設定時沒有處理程序
    for (const channel of Object.values(LEGACY_CLEANUP_IPC)) expect(fakeElectron.handlers.has(channel), channel).toBe(false);
    // 改開關檔不影響這次（測試開關還在）：不重新啟動
    expect((await invoke(NEW_SYNC_IPC.settingSet, { enabled: true })).result).toEqual({ ok: true, relaunching: false });
    expect(fakeElectron.appCalls).toEqual([]);
  });

  it('清掉沒用到的圖片：新同步打開時兩個 IPC 都回 NEW_SYNC_ENABLED，不連雲端、不動圖庫、不跳視窗、不動資源回收筒', async () => {
    for (const channel of Object.values(UNUSED_IMAGES_IPC)) expect(fakeElectron.handlers.has(channel), channel).toBe(true);
    const before = fs.readdirSync(galleryDir).sort();
    const requestsBefore = requests.length;
    fakeElectron.dialog.showMessageBox.mockClear();
    for (const request of [{ refs: [] }, { refs: ['gallery\\a.png'] }, { token: 'a'.repeat(64), refs: [] }, 'garbage', null]) {
      for (const channel of Object.values(UNUSED_IMAGES_IPC)) {
        expect((await invoke(channel, request)).result, channel).toMatchObject({ ok: false, code: 'NEW_SYNC_ENABLED' });
      }
    }
    expect(requests.length).toBe(requestsBefore);
    expect(fs.readdirSync(galleryDir).sort()).toEqual(before);
    expect(fakeElectron.dialog.showMessageBox).not.toHaveBeenCalled();
    expect(fakeElectron.trashItem).not.toHaveBeenCalled();
  });

  it('新同步打開時圖庫不拿鎖（行為和以前一樣）：兩次 sync-images、sync-images 加 import-full-backup 同時進來都能完成', async () => {
    const first = writeSource('lock-a.png', 'lock-a');
    const second = writeSource('lock-b.png', 'lock-b');
    const [a, b] = await Promise.all([invoke<SyncImagesResult>('sync-images', [first]), invoke<SyncImagesResult>('sync-images', [second])]);
    expect(a.result).toMatchObject({ success: true, count: 1 });
    expect(b.result).toMatchObject({ success: true, count: 1 });
    const backupDir = path.join(tmpRoot, 'LifeSync_Backup_parallel');
    fs.mkdirSync(path.join(backupDir, 'gallery'), { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'lifesync-data.json'), JSON.stringify({ majorTasks: [] }));
    fs.writeFileSync(path.join(backupDir, 'gallery', 'parallel.png'), 'P');
    const [c, d] = await Promise.all([invoke<ImportFullBackupResult>('import-full-backup', backupDir), invoke<SyncImagesResult>('sync-images', [first])]);
    expect(c.result).toMatchObject({ success: true });
    expect(d.result).toMatchObject({ success: true });
  });

  it('對話框按取消回 CANCELLED', async () => {
    fakeElectron.dialog.showSaveDialog.mockResolvedValueOnce({ canceled: true });
    expect((await invoke(BACKUP_ZIP_CHANNELS.export, { requestId: 'e2', dataJson: '{}', suggestedName: 'x.zip' })).result).toMatchObject({
      ok: false,
      code: 'CANCELLED',
    });
    fakeElectron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect((await invoke(BACKUP_ZIP_CHANNELS.open, { requestId: 'o2' })).result).toMatchObject({ ok: false, code: 'CANCELLED' });
  });
});
