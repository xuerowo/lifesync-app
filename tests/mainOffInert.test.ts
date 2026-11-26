// 電腦版新同步沒打開（安裝版的預設）時，第 5 階段加進 electron/main.ts 的東西一律不起作用（第 5 階段計畫第 3 節）：
// - 新的 IPC（sync-gallery、完整備份 zip、資料夾還原的兩步）有註冊，但每個都只回 NEW_SYNC_DISABLED：不開對話框、不碰圖庫、不連網路
// - sync-images 照舊保留原檔名；import-full-backup 照舊蓋掉同名的圖（回傳格式和以前一樣，沒有多的欄位）
// - 不建立身分檔、啟動時不清圖庫裡的暫存檔、本機假雲端收不到任何請求
// - 清掉沒用到的圖片（新同步關著時才有的功能）：兩個 IPC 有註冊，但沒被呼叫之前不連網路、不碰圖庫、不碰資源回收筒
// - 第 6 階段：沒有開關檔＝關；開關檔只讀不建立，開關的 IPC 有註冊但不連網路（啟用前的檢查只在呼叫時才連）
// 真的載入 main.ts（electron 換成 tests/fakeElectron.ts），測的是實際接線，不是另外抄一份。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeElectron, invoke } from './fakeElectron.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { SYNC_IDENTITY_FILE_NAME } from '../src/shared/syncIdentity.ts';
import { NEW_SYNC_IPC, NEW_SYNC_SETTING_FILE_NAME } from '../src/shared/newSyncSetting.ts';
import { LEGACY_CLEANUP_IPC } from '../src/shared/legacyCleanup.ts';
import { BACKUP_ZIP_CHANNELS } from '../src/shared/backupZipIpc.ts';
import { SYNC_GALLERY_CHANNEL } from '../src/shared/syncGalleryIpc.ts';
import { UNUSED_IMAGES_IPC } from '../src/shared/unusedImages.ts';
import type { ImportFullBackupResult, SyncImagesResult } from '../src/types/electronApi.ts';

vi.mock('electron', async () => (await import('./fakeElectron.ts')).fakeElectronModule);

let tmpRoot: string;
let dataDir: string;
let galleryDir: string;
let server: MockWebDavServer;
const requests: string[] = [];
let access: { connection: { url: string; username: string; password: string }; masterPassword: string };
const LEFTOVER_TEMP = '.download-0123456789abcdef.download.tmp';
const savedEnv = { ...process.env };

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-main-off-'));
  dataDir = path.join(tmpRoot, 'data');
  galleryDir = path.join(dataDir, 'gallery');
  fs.mkdirSync(galleryDir, { recursive: true });
  // 上次留下的暫存檔：新同步沒開時啟動也不能被刪（不碰圖庫）
  fs.writeFileSync(path.join(galleryDir, LEFTOVER_TEMP), 'partial');
  server = await startMockWebDav({ root: path.join(tmpRoot, 'mock'), port: 0, log: (line) => requests.push(line) });
  access = { connection: { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD }, masterPassword: 'test-master' };

  process.env.LIFESYNC_DATA_DIR = dataDir;
  delete process.env.LIFESYNC_NEW_SYNC;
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

const userDataDir = () => path.join(dataDir, '.electron-userdata');

describe('新同步沒打開時 main.ts 的新功能不起作用', () => {
  it('新的 IPC 都有註冊', () => {
    expect(fakeElectron.handlers.has(SYNC_GALLERY_CHANNEL)).toBe(true);
    for (const channel of [
      BACKUP_ZIP_CHANNELS.export,
      BACKUP_ZIP_CHANNELS.open,
      BACKUP_ZIP_CHANNELS.restoreGallery,
      BACKUP_ZIP_CHANNELS.discard,
      BACKUP_ZIP_CHANNELS.cancel,
    ]) {
      expect(fakeElectron.handlers.has(channel), channel).toBe(true);
    }
  });

  it('清掉沒用到的圖片的兩個 IPC 有註冊；沒被呼叫之前不連雲端、不動圖庫、不動資源回收筒', () => {
    for (const channel of Object.values(UNUSED_IMAGES_IPC)) expect(fakeElectron.handlers.has(channel), channel).toBe(true);
    expect(requests).toEqual([]);
    expect(fs.existsSync(path.join(galleryDir, LEFTOVER_TEMP))).toBe(true);
    expect(fakeElectron.trashItem).not.toHaveBeenCalled();
  });

  it('sync-gallery 每一種動作都回 NEW_SYNC_DISABLED，不送請求、不碰圖庫', async () => {
    fs.writeFileSync(path.join(galleryDir, 'here.png'), 'img');
    const requestsList = [
      { op: 'list' },
      { op: 'stat', name: 'here.png' },
      { op: 'hash', name: 'here.png' },
      { op: 'upload', name: 'here.png', remotePath: '/LifeSync/gallery/here.png.e2ee', access },
      { op: 'download', name: 'there.png', remotePath: '/LifeSync/gallery/there.png.e2ee', access },
      { op: 'bogus' },
      null,
    ];
    for (const request of requestsList) {
      const { result } = await invoke<{ ok: boolean; code?: string }>(SYNC_GALLERY_CHANNEL, request);
      expect(result).toMatchObject({ ok: false, code: 'NEW_SYNC_DISABLED' });
    }
    expect(fs.existsSync(path.join(galleryDir, 'there.png'))).toBe(false);
    fs.rmSync(path.join(galleryDir, 'here.png'));
  });

  it('完整備份 zip 的 IPC 都回 NEW_SYNC_DISABLED，不開對話框', async () => {
    const calls: Array<[string, unknown[]]> = [
      [BACKUP_ZIP_CHANNELS.export, [{ requestId: 'r1', dataJson: '{"majorTasks":[]}', suggestedName: 'LifeSync_Backup_20261125_093000.zip' }]],
      [BACKUP_ZIP_CHANNELS.open, [{ requestId: 'r2' }]],
      [BACKUP_ZIP_CHANNELS.restoreGallery, [{ requestId: 'r3', token: 'whatever' }]],
      [BACKUP_ZIP_CHANNELS.discard, ['whatever']],
      [BACKUP_ZIP_CHANNELS.cancel, []],
    ];
    for (const [channel, args] of calls) {
      const { result, sent } = await invoke(channel, ...args);
      expect(result, channel).toMatchObject({ ok: false, code: 'NEW_SYNC_DISABLED' });
      expect(sent).toEqual([]);
    }
    expect(fakeElectron.dialog.showSaveDialog).not.toHaveBeenCalled();
    expect(fakeElectron.dialog.showOpenDialog).not.toHaveBeenCalled();
  });

  it('新同步打開時用的資料夾還原兩步（讀資料、放圖片）有註冊，但都回 NEW_SYNC_DISABLED，不讀也不碰圖庫', async () => {
    const backupDir = path.join(tmpRoot, 'LifeSync_Backup_20261125_101500');
    fs.mkdirSync(path.join(backupDir, 'gallery'), { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'lifesync-data.json'), JSON.stringify({ majorTasks: [] }));
    fs.writeFileSync(path.join(backupDir, 'gallery', 'step.png'), 'STEP');
    for (const channel of ['full-backup-read-data', 'full-backup-restore-gallery']) {
      expect(fakeElectron.handlers.has(channel), channel).toBe(true);
      const { result, sent } = await invoke(channel, backupDir);
      expect(result, channel).toEqual({ success: false, code: 'NEW_SYNC_DISABLED', error: '新同步沒有打開' });
      expect(sent).toEqual([]);
    }
    expect(fs.existsSync(path.join(galleryDir, 'step.png'))).toBe(false);
  });

  it('sync-images 照舊保留原檔名；同名不同內容時加 8 碼', async () => {
    const src = path.join(tmpRoot, 'pool');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'cat.png'), 'cat-v1');
    const first = await invoke<SyncImagesResult>('sync-images', [path.join(src, 'cat.png')]);
    expect(first.result).toMatchObject({ success: true, count: 1, images: [{ name: 'cat.png', path: path.join('gallery', 'cat.png') }] });

    fs.writeFileSync(path.join(src, 'cat.png'), 'cat-v2');
    const second = await invoke<SyncImagesResult>('sync-images', [path.join(src, 'cat.png')]);
    expect(second.result.success).toBe(true);
    if (second.result.success) expect(second.result.images[0].name).toMatch(/^cat-[0-9a-f]{8}\.png$/);
    expect(fs.readFileSync(path.join(galleryDir, 'cat.png'), 'utf-8')).toBe('cat-v1');
  });

  it('import-full-backup 照舊蓋掉同名的圖，回傳格式沒有多的欄位', async () => {
    const backupDir = path.join(tmpRoot, 'LifeSync_Backup_20261125_093000');
    fs.mkdirSync(path.join(backupDir, 'gallery'), { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'lifesync-data.json'), JSON.stringify({ majorTasks: [] }));
    fs.writeFileSync(path.join(backupDir, 'gallery', 'b.png'), 'B-from-backup');
    fs.writeFileSync(path.join(galleryDir, 'b.png'), 'B-local');

    const { result } = await invoke<ImportFullBackupResult>('import-full-backup', backupDir);
    expect(result).toEqual({
      success: true,
      data: { majorTasks: [] },
      aborted: false,
      gallery: { found: true, total: 1, copied: 1, failed: 0, errors: [], listError: null },
    });
    expect(fs.readFileSync(path.join(galleryDir, 'b.png'), 'utf-8')).toBe('B-from-backup');
  });

  it('新同步開關的四個 IPC 有註冊；get 回「關」，activation-record 回 NEW_SYNC_DISABLED，set 格式不對時不寫、不重新啟動', async () => {
    for (const channel of Object.values(NEW_SYNC_IPC)) expect(fakeElectron.handlers.has(channel), channel).toBe(true);
    expect((await invoke(NEW_SYNC_IPC.settingGet)).result).toEqual({ active: false, configSource: null, setting: null, corrupt: false });
    expect((await invoke(NEW_SYNC_IPC.activationRecord, { firstSync: { at: 1, ok: true } })).result).toMatchObject({ ok: false, code: 'NEW_SYNC_DISABLED' });
    expect((await invoke(NEW_SYNC_IPC.settingSet, { enabled: 'yes' })).result).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    // 已經是關的，再關一次：什麼都不寫
    expect((await invoke(NEW_SYNC_IPC.settingSet, { enabled: false })).result).toEqual({ ok: true, relaunching: false });
    expect(fakeElectron.appCalls).toEqual([]);
    // 測試用雲端設定、本機存檔點照舊沒有處理程序
    expect(fakeElectron.handlers.has('sync-test-config-get')).toBe(false);
    expect(fakeElectron.handlers.has('sync-savepoint-local')).toBe(false);
    // 清掉舊版雲端檔案（WP8）也沒有處理程序：新同步沒開時一定不會刪雲端上的東西
    for (const channel of Object.values(LEGACY_CLEANUP_IPC)) expect(fakeElectron.handlers.has(channel), channel).toBe(false);
  });

  it('沒有身分檔、沒有開關檔（只讀不建立）、啟動時沒清圖庫的暫存檔、假雲端沒收到任何請求', () => {
    expect(fs.existsSync(path.join(userDataDir(), SYNC_IDENTITY_FILE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(userDataDir(), NEW_SYNC_SETTING_FILE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(galleryDir, LEFTOVER_TEMP))).toBe(true);
    expect(requests).toEqual([]);
  });

  it('啟用前的檢查只在呼叫時連雲端：一個 PROPFIND /LifeSync/，不寫任何東西（沙盒照樣只准本機）', async () => {
    const config = { type: 'webdav', url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: 'test-master', enabled: true };
    const { result } = await invoke(NEW_SYNC_IPC.preflight, config);
    expect(result).toEqual({ ok: true, lifeSyncExists: false, hasDeviceFiles: false, localHasSync: false, localDataSetId: null, cloudDataSetId: null });
    expect(requests.map((line) => line.split(' ').slice(0, 2).join(' '))).toEqual(['PROPFIND /LifeSync/']);
    expect((await invoke(NEW_SYNC_IPC.preflight, { ...config, url: 'https://app.koofr.net/dav/Koofr' })).result).toMatchObject({
      ok: false,
      code: 'HOST_NOT_ALLOWED',
    });
    expect(fs.existsSync(path.join(userDataDir(), SYNC_IDENTITY_FILE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(userDataDir(), NEW_SYNC_SETTING_FILE_NAME))).toBe(false);
  });
});
