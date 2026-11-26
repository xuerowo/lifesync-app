// 電腦版新同步由開關檔打開（第 6 階段 S3：沙盒但沒加 --new-sync，<userData>/lifesync-new-sync.json 寫著 enabled: true）時
// electron/main.ts 的接線：和 --new-sync 一樣註冊新同步的處理程序，但雲端設定來源是 user：
// - sync-test-config-get 回 USER_CONFIG（畫面改用 data.cloudConfig）
// - new-sync-setting-get 回 active、configSource 'user'
// - 連線防護照舊只准本機（沙盒）
// - 啟用紀錄合併進開關檔；關掉時寫 disabledAt、保留紀錄，再 app.relaunch()、app.quit()
// （mainOnWiring.test.ts 一個檔只能載入一次 main.ts，所以另外放一個檔。）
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
import { DATA_FILE_NAME } from '../src/shared/storageRules.ts';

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
    // 已經拿掉的「清掉舊版雲端檔案」不會再有處理程序
    for (const channel of ['legacy-cleanup-plan', 'legacy-cleanup-execute']) expect(fakeElectron.handlers.has(channel), channel).toBe(false);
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
  it('關掉：寫 disabledAt（enabledAt、紀錄保留），然後 app.relaunch()、app.quit()', async () => {
    const before = Date.now();
    expect((await invoke(NEW_SYNC_IPC.settingSet, { enabled: false })).result).toEqual({ ok: true, relaunching: true });
    const written = JSON.parse(fs.readFileSync(settingFile(), 'utf8')) as NewSyncSetting;
    expect(written).toMatchObject({ v: 1, enabled: false, enabledAt: 1_000, activation: { ...setting.activation, firstSync: { at: 1_200, ok: true } } });
    expect(written.disabledAt).toBeGreaterThanOrEqual(before);
    await vi.waitFor(() => expect(fakeElectron.appCalls).toEqual(['relaunch', 'quit']));
  });
});
