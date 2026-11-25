// 電腦版新同步由開關檔打開（第 6 階段 S3：沙盒但沒加 --new-sync，<userData>/lifesync-new-sync.json 寫著 enabled: true）時
// electron/main.ts 的接線：和 --new-sync 一樣註冊新同步的處理程序，但雲端設定來源是 user：
// - sync-test-config-get 回 USER_CONFIG（畫面改用 data.cloudConfig）
// - new-sync-setting-get 回 active、configSource 'user'
// - 連線防護照舊只准本機（沙盒）
// - 啟用紀錄合併進開關檔；關掉時寫 disabledAt、保留紀錄，再 app.relaunch()、app.quit()
// （mainOnWiring.test.ts 一個檔只能載入一次 main.ts，所以另外放一個檔。）
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeElectron, invoke } from './fakeElectron.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { NEW_SYNC_IPC, NEW_SYNC_SETTING_FILE_NAME } from '../src/shared/newSyncSetting.ts';
import type { NewSyncSetting } from '../src/shared/newSyncSetting.ts';
import { SYNC_IDENTITY_FILE_NAME } from '../src/shared/syncIdentity.ts';
import type { SyncIdentityGetResult } from '../src/shared/syncIdentity.ts';
import { LEGACY_CLEANUP_IPC } from '../src/shared/legacyCleanup.ts';
import type { CleanupPlanResult, CleanupResult } from '../src/shared/legacyCleanup.ts';
import { DATA_FILE_NAME } from '../src/shared/storageRules.ts';
import { encodeLsync } from '../src/sync/cloudFile.ts';
import { ZERO_HLC, formatHlc } from '../src/sync/hlc.ts';
import type { CloudDoc } from '../src/sync/model.ts';

vi.mock('electron', async () => (await import('./fakeElectron.ts')).fakeElectronModule);

let tmpRoot: string;
let dataDir: string;
let server: MockWebDavServer;
const requests: string[] = [];
const savedEnv = { ...process.env };
const setting: NewSyncSetting = {
  v: 1,
  enabled: true,
  enabledAt: 1_000,
  disabledAt: null,
  activation: { probe: { at: 1_100, ok: true, support: { copy: true, move: true } } },
};

const userDataDir = () => path.join(dataDir, '.electron-userdata');
const dataFile = () => path.join(dataDir, DATA_FILE_NAME);

/** 一個 .lsync 檔（清理只看明文檔頭的 dataSetId；主密碼隨便） */
function lsyncBytes(dataSetId: string, deviceId: string): Promise<Uint8Array> {
  const clock = formatHlc({ ms: 2_000, counter: 0, deviceId });
  const doc: CloudDoc = {
    notes: [],
    _sync: { formatVersion: 1, dataSetId, deviceId, saveNo: 1, clock, floor: ZERO_HLC, stamps: {}, created: {}, pos: {}, deleted: {}, counters: {} },
  };
  return encodeLsync(doc, 'master');
}

/** 資料夾底下每個檔的相對路徑 → SHA-256（資料夾的值是 'dir'） */
function treeHash(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      if (fs.statSync(full).isDirectory()) {
        out[r] = 'dir';
        walk(full, r);
      } else {
        out[r] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  walk(dir, '');
  return out;
}
const settingFile = () => path.join(userDataDir(), NEW_SYNC_SETTING_FILE_NAME);

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-main-setting-on-'));
  dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(path.join(dataDir, '.electron-userdata'), { recursive: true });
  // 開關檔只放在沙盒自己的 userData（絕不是 %APPDATA%\lifesync-app）
  fs.writeFileSync(path.join(dataDir, '.electron-userdata', NEW_SYNC_SETTING_FILE_NAME), JSON.stringify(setting));
  server = await startMockWebDav({ root: path.join(tmpRoot, 'mock'), port: 0, log: (line) => requests.push(line) });

  process.env.LIFESYNC_DATA_DIR = dataDir;
  delete process.env.LIFESYNC_NEW_SYNC;
  delete process.env.LIFESYNC_SYNC_TEST_CONFIG;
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

describe('開關檔打開新同步時 main.ts 的接線', () => {
  it('新同步的處理程序都有註冊（同 --new-sync）', () => {
    for (const channel of ['sync-identity-bump', 'sync-identity-update', 'sync-identity-rotate', 'sync-test-config-get', 'sync-savepoint-local']) {
      expect(fakeElectron.handlers.has(channel), channel).toBe(true);
    }
    expect(fakeElectron.listeners.has('sync-identity-bump-sync')).toBe(true);
    for (const channel of Object.values(NEW_SYNC_IPC)) expect(fakeElectron.handlers.has(channel), channel).toBe(true);
    // 清掉舊版雲端檔案：只有用自己的雲端設定開著時才有（WP8）
    for (const channel of Object.values(LEGACY_CLEANUP_IPC)) expect(fakeElectron.handlers.has(channel), channel).toBe(true);
  });

  it('雲端設定來源是 user：setting-get 回報，sync-test-config-get 回 USER_CONFIG', async () => {
    expect((await invoke(NEW_SYNC_IPC.settingGet)).result).toEqual({ active: true, configSource: 'user', setting, corrupt: false });
    expect((await invoke('sync-test-config-get')).result).toMatchObject({ ok: false, code: 'USER_CONFIG' });
  });

  it('身分檔照常建立（新同步打開了）', async () => {
    const identity = (await invoke<SyncIdentityGetResult>('sync-identity-get')).result;
    expect(identity.ok).toBe(true);
    expect(fs.existsSync(path.join(userDataDir(), SYNC_IDENTITY_FILE_NAME))).toBe(true);
  });

  it('沙盒裡連線防護照舊只准本機：sync-dav、啟用前的檢查連外部主機都在連線前擋下', async () => {
    const remote = { url: 'https://app.koofr.net/dav/Koofr', username: 'u', password: 'p' };
    expect((await invoke('sync-dav', { op: 'list', path: '/LifeSync/', connection: remote })).result).toMatchObject({
      ok: false,
      error: { code: 'HOST_NOT_ALLOWED' },
    });
    expect((await invoke(NEW_SYNC_IPC.preflight, { ...remote, type: 'webdav', masterPassword: 'm', enabled: true })).result).toMatchObject({
      ok: false,
      code: 'HOST_NOT_ALLOWED',
    });
    // 本機假雲端照常可以用
    const local = { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD };
    expect((await invoke('sync-dav', { op: 'mkcol', path: '/LifeSync/', connection: local })).result).toMatchObject({ ok: true });
  });

  it('啟用紀錄合併進開關檔，原本的步驟保留', async () => {
    const { result } = await invoke(NEW_SYNC_IPC.activationRecord, { firstSync: { at: 1_200, ok: true } });
    expect(result).toEqual({ ok: true, activation: { ...setting.activation, firstSync: { at: 1_200, ok: true } } });
    expect(JSON.parse(fs.readFileSync(settingFile(), 'utf8')).activation).toEqual({ ...setting.activation, firstSync: { at: 1_200, ok: true } });
  });

  it('清掉舊版雲端檔案：資料檔沒有雲端設定時回 CLOUD_CONFIG_MISSING，什麼都不連', async () => {
    fs.writeFileSync(dataFile(), JSON.stringify({ cloudConfig: { url: '', username: '', password: '' } }));
    const before = requests.length;
    expect((await invoke<CleanupPlanResult>(LEGACY_CLEANUP_IPC.plan)).result).toMatchObject({ ok: false, code: 'CLOUD_CONFIG_MISSING' });
    expect((await invoke<CleanupResult>(LEGACY_CLEANUP_IPC.execute, { token: 'nope' })).result).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    expect(requests.length).toBe(before);
  });

  it('清掉舊版雲端檔案：雲端設定和 _sync 從資料檔讀；最後確認是主程序的視窗（預設取消），按「刪除」才一個一個刪', async () => {
    const identity = (await invoke<SyncIdentityGetResult>('sync-identity-get')).result;
    if (!identity.ok) throw new Error('identity');
    const deviceId = identity.identity.deviceId;
    const dataSetId = '0123456789abcdef';
    const header = await lsyncBytes(dataSetId, deviceId);
    const dav = (rel: string) => path.join(server.davDir, ...rel.split('/').filter(Boolean));
    const put = (rel: string, content: string | Uint8Array) => {
      fs.mkdirSync(path.dirname(dav(rel)), { recursive: true });
      fs.writeFileSync(dav(rel), content);
    };
    put('/lifesync_backup_e2ee.dat', 'main old backup');
    put('/lifesync_backup_e2ee.prev-20261101-000000Z.dat', 'old version');
    put('/gallery/cat.jpg.e2ee', 'cat-bytes');
    put('/gallery/dog.png.e2ee', 'dog-not-copied');
    put('/LifeSync/gallery/cat.jpg.e2ee', 'cat-bytes');
    put(`/LifeSync/sync/${deviceId}.lsync`, header);
    put(`/LifeSync/savepoints/20261118-120000Z-${deviceId}.lsync`, header);
    // 應用程式密碼在資料檔裡是加密的；測試用的 safeStorage 不能用，存的就是原文（同 storage）
    fs.writeFileSync(
      dataFile(),
      JSON.stringify({ cloudConfig: { url: ` ${server.url} `, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: '' }, _sync: { dataSetId } }),
    );
    await invoke(NEW_SYNC_IPC.activationRecord, {
      galleryCopy: { at: 1_300, ok: true, status: 'done', total: 1, copied: 1, already: 0, failed: 0, sizeMismatch: [] },
    });
    const lifeSyncBefore = treeHash(dav('/LifeSync/'));

    const plan = async () => {
      const { result } = await invoke<CleanupPlanResult>(LEGACY_CLEANUP_IPC.plan);
      if (!result.ok) throw new Error(`${result.code} ${result.error}`);
      return result.plan;
    };
    const first = await plan();
    expect(first.blockers).toEqual([]);
    expect(first.items.map((i) => i.path)).toEqual(['/gallery/cat.jpg.e2ee', '/lifesync_backup_e2ee.prev-20261101-000000Z.dat', '/lifesync_backup_e2ee.dat']);
    expect(first.kept).toEqual([{ path: '/gallery/dog.png.e2ee', reason: 'notInNewGallery' }]);

    // 視窗按「取消」（response 0）：什麼都不刪；視窗的設定是預設取消
    const showMessageBox = fakeElectron.dialog.showMessageBox;
    showMessageBox.mockClear();
    showMessageBox.mockResolvedValueOnce({ response: 0 });
    expect((await invoke<CleanupResult>(LEGACY_CLEANUP_IPC.execute, { token: first.token })).result).toEqual({
      ok: true,
      status: 'cancelled',
      deleted: [],
      skipped: [],
      failed: [],
    });
    expect(showMessageBox).toHaveBeenCalledTimes(1);
    const options = showMessageBox.mock.calls[0].at(-1) as unknown as Record<string, unknown>;
    expect(options).toMatchObject({ type: 'warning', defaultId: 0, cancelId: 0, buttons: ['取消', '刪除'], noLink: true });
    expect(String(options.message)).toContain('3 個舊版檔案');
    expect(String(options.detail)).toContain('不能復原');
    expect(fs.existsSync(dav('/lifesync_backup_e2ee.dat'))).toBe(true);
    // 權杖用過了
    expect((await invoke<CleanupResult>(LEGACY_CLEANUP_IPC.execute, { token: first.token })).result).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });

    // 重新檢查，按「刪除」（response 1）
    const second = await plan();
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    requests.length = 0;
    const { result } = await invoke<CleanupResult>(LEGACY_CLEANUP_IPC.execute, { token: second.token });
    expect(result).toEqual({ ok: true, status: 'done', deleted: second.items.map((i) => i.path), skipped: [], failed: [] });
    expect(fs.existsSync(dav('/lifesync_backup_e2ee.dat'))).toBe(false);
    expect(fs.existsSync(dav('/lifesync_backup_e2ee.prev-20261101-000000Z.dat'))).toBe(false);
    expect(fs.existsSync(dav('/gallery/cat.jpg.e2ee'))).toBe(false);
    expect(fs.existsSync(dav('/gallery/dog.png.e2ee'))).toBe(true);
    expect(fs.statSync(dav('/gallery/')).isDirectory()).toBe(true);
    expect(treeHash(dav('/LifeSync/'))).toEqual(lifeSyncBefore);
    await vi.waitFor(() => expect(requests.filter((r) => r.startsWith('DELETE '))).toHaveLength(3));
    // 只有刪單一檔案（沒有刪資料夾、沒有寫入）
    const changes = requests.filter((r) => !/^(PROPFIND|GET) /.test(r));
    expect(changes.every((r) => /^DELETE \S+\.(e2ee|dat) -> 204\b/.test(r)), changes.join('\n')).toBe(true);
  });

  it('關掉：寫 disabledAt（enabledAt、紀錄保留），然後 app.relaunch()、app.quit()', async () => {
    const before = Date.now();
    expect((await invoke(NEW_SYNC_IPC.settingSet, { enabled: false })).result).toEqual({ ok: true, relaunching: true });
    const written = JSON.parse(fs.readFileSync(settingFile(), 'utf8')) as NewSyncSetting;
    expect(written).toMatchObject({ v: 1, enabled: false, enabledAt: 1_000, activation: { ...setting.activation, firstSync: { at: 1_200, ok: true } } });
    expect(written.disabledAt).toBeGreaterThanOrEqual(before);
    await vi.waitFor(() => expect(fakeElectron.appCalls).toEqual(['relaunch', 'quit']));
  });
});
