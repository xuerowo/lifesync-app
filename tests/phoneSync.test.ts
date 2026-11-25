// 手機版的新同步控制器（src/platform/phoneSync.ts、phoneSyncApi.ts）整合測試：
// 手機＝電腦版的控制器 + 手機版 api（手機存檔層、身分檔、存檔點都在記憶體裡的假檔案外掛上，雲端經過假的 WebDav 外掛），
// 電腦＝電腦版的控制器 + 真正的主程序零件（electron/storage.ts、syncIdentity.ts、newSyncMain.ts 的存檔點，放在暫存資料夾），
// 兩台都連同一個本機假雲端（scripts/mock-webdav.ts，127.0.0.1、隨機埠）。內容都是編的測試資料。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { createStorage } from '../electron/storage.ts';
import {
  bumpSaveNumberForIpc,
  createSyncIdentityStore,
  getSyncIdentityForIpc,
  recordCommittedWrite as recordDesktopWrite,
  rotateIdentityForIpc,
  updateIdentityForIpc,
} from '../electron/syncIdentity.ts';
import { createSavepointFileStore, handleSavepointRequest } from '../electron/newSyncMain.ts';
import { toLoadResult } from '../src/platform/appData.ts';
import type { LifeSyncCloudConfigPlugin } from '../src/platform/cloudConfigPlugin.ts';
import { createDesktopSync } from '../src/platform/desktopSync.ts';
import type { DesktopSync, DesktopSyncApi, DesktopSyncView } from '../src/platform/desktopSync.ts';
import { createPhoneIdentityStore, SYNC_IDENTITY_FILE_NAME } from '../src/platform/phoneIdentity.ts';
import { createPhoneSavepointStore, SAVEPOINT_DIR_NAME } from '../src/platform/phoneSavepoints.ts';
import { createPhoneStorage, DATA_FILE_NAME } from '../src/platform/phoneStorage.ts';
import type { PhoneStorage } from '../src/platform/phoneStorage.ts';
import { createPhoneCloud, createPhoneSyncController, createResumeTarget } from '../src/platform/phoneSync.ts';
import { createPhoneSyncApi, readPhoneCloudConfig, restorePhoneBackup } from '../src/platform/phoneSyncApi.ts';
import type { PhoneWebDav } from '../src/platform/phoneSyncTransport.ts';
import {
  FORMAT_TOO_NEW_LOAD_WARNING,
  PHONE_TEST_CONFIG_MISSING_TEXT,
  PHONE_USER_CONFIG_MISSING_TEXT,
  PHONE_USER_CONFIG_UNREADABLE_TEXT,
} from '../src/domain/newSyncText.ts';
import { canonicalJson } from '../src/sync/canonical.ts';
import type { SyncOutcome } from '../src/sync/engine.ts';
import { syncContentOf } from '../src/sync/index.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { createFakeFilesPlugin } from './fakeFilesPlugin.ts';
import type { FakeFilesPlugin } from './fakeFilesPlugin.ts';
import { createFakeWebDavPlugin } from './fakeWebDavPlugin.ts';
import type { FakeWebDavPlugin } from './fakeWebDavPlugin.ts';
import { createNodeSyncTransport } from './syncNodeTransport.ts';
import { smallData } from './syncFixtures.ts';

let tmpRoot: string;
let server: MockWebDavServer;

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-phone-sync-'));
  server = await startMockWebDav({ root: tmpRoot, port: 0 });
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(server.davDir, { recursive: true, force: true });
  fs.mkdirSync(server.davDir, { recursive: true });
});

const T = 60_000;
const MASTER = 'test-master-password-for-phone-sync';
const WRITE_METHODS = new Set(['mkcol', 'putText', 'copy', 'move', 'delete']);

const addNote = (id: string) => (d: LifeSyncData): LifeSyncData => ({
  ...d,
  notes: [...d.notes, { id, title: id, content: `${id} 的內容`, createdAt: '2026-11-20T00:00:00.000Z' }],
});
const hasNote = (d: LifeSyncData | null, id: string) => Boolean(d?.notes.some((n) => n.id === id));
const sameContent = (a: LifeSyncData | null, b: LifeSyncData | null) =>
  canonicalJson(syncContentOf(a as object)) === canonicalJson(syncContentOf(b as object));

function expectSynced(outcome: SyncOutcome | null): Extract<SyncOutcome, { status: 'synced' }> {
  expect(outcome?.status, JSON.stringify(outcome)).toBe('synced');
  return outcome as Extract<SyncOutcome, { status: 'synced' }>;
}

/** 假的畫面（AppDataContext 的存檔流程：最後一次存好的、失敗時記下來） */
function attachView(sync: DesktopSync) {
  const state = { saved: null as LifeSyncData | null, errors: [] as unknown[] };
  const view: DesktopSyncView = {
    render: () => {},
    flushPending: async () => {
      const current = sync.currentData();
      if (current && current !== state.saved) await view.saveNow(current);
    },
    saveNow: async (d, force) => {
      if (d === state.saved && !force) return;
      try {
        if (await sync.save(d)) state.saved = d;
      } catch (error) {
        state.errors.push(error);
      }
    },
  };
  sync.attach(view);
  return state;
}

/** 改資料並存檔（畫面上的修改 + 0.5 秒後的存檔） */
async function edit(sync: DesktopSync, fn: (d: LifeSyncData) => LifeSyncData) {
  sync.apply(fn);
  await sync.engineHost.flushSave();
}

/** 數控制器記下了幾次同步結果（每次同步都換一個新的 lastOutcome 物件） */
function countOutcomes(sync: DesktopSync) {
  const seen = new Set<unknown>();
  const counter = { count: 0 };
  sync.subscribe(() => {
    const o = sync.getStatus().lastOutcome;
    if (o && !seen.has(o)) {
      seen.add(o);
      counter.count += 1;
    }
  });
  return counter;
}

/** 等背景裡的同步（讀完檔那次、進背景、回到前景、30 秒）跑完 */
async function waitForOutcome(sync: DesktopSync, counter: { count: number }, atLeast: number) {
  await vi.waitFor(
    () => {
      expect(counter.count).toBeGreaterThanOrEqual(atLeast);
      expect(sync.getStatus().syncing).toBe(false);
    },
    { timeout: 30_000, interval: 20 },
  );
}

/** 手動的計時器：控制器排的 30 秒同步、3.5 秒上限都不會自己到，測試要時才叫 */
function manualTimers() {
  let nextId = 0;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  return {
    setTimeout: (fn: () => void, ms: number) => {
      const id = ++nextId;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: unknown) => {
      pending.delete(id as number);
    },
    has: (ms: number) => [...pending.values()].some((t) => t.ms === ms),
    fire(ms: number) {
      for (const [id, t] of [...pending]) {
        if (t.ms !== ms) continue;
        pending.delete(id);
        t.fn();
      }
    },
  };
}

/** 可以切成「沒網路」的外掛（每個呼叫都 reject NETWORK，請求不送出） */
function switchablePlugin(inner: PhoneWebDav) {
  const state = { offline: false };
  const wrap = <K extends keyof PhoneWebDav>(key: K) =>
    ((options: never) =>
      state.offline
        ? Promise.reject(Object.assign(new Error('offline (test)'), { code: 'NETWORK', data: { status: null, serverDate: null, serverTime: null } }))
        : (inner[key] as (o: never) => Promise<unknown>)(options)) as PhoneWebDav[K];
  const plugin: PhoneWebDav = {
    list: wrap('list'),
    stat: wrap('stat'),
    mkcol: wrap('mkcol'),
    getText: wrap('getText'),
    putText: wrap('putText'),
    copy: wrap('copy'),
    move: wrap('move'),
    delete: wrap('delete'),
  };
  return { plugin, state };
}

const testInfo = { mode: 'test' as const, allowUserHosts: false, testConfigPresent: true, isEmulator: false };
const notAvailable = () => Promise.reject(Object.assign(new Error('Not available in the test build'), { code: 'NOT_AVAILABLE' }));

/** 測試版的雲端設定外掛：內建的測試用設定連到假雲端 */
function testCloudConfig(): LifeSyncCloudConfigPlugin {
  return {
    getInfo: async () => testInfo,
    getTestConfig: async () => ({ url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: MASTER }),
    getUserConfig: notAvailable,
    setUserConfig: notAvailable,
    clearUserConfig: notAvailable,
  };
}

interface PhoneDevice {
  sync: DesktopSync;
  view: ReturnType<typeof attachView>;
  files: FakeFilesPlugin;
  webdav: FakeWebDavPlugin;
  net: { offline: boolean };
  storage: PhoneStorage;
  identity: ReturnType<typeof createPhoneIdentityStore>;
  timers: ReturnType<typeof manualTimers>;
  outcomes: { count: number };
  /** 往後撥的時間（毫秒）；控制器的「回到前景至少隔 10 秒」用它 */
  clock: { offset: number };
  pause(): void;
  resume(): void;
}

/** 手機：控制器 + 手機版 api（假檔案外掛、假 WebDav 外掛）。files 給了就是「重新打開 App」 */
function phoneDevice(options: { files?: FakeFilesPlugin; initial?: LifeSyncData; cloudConfig?: LifeSyncCloudConfigPlugin } = {}): PhoneDevice {
  const files = options.files ?? createFakeFilesPlugin();
  const webdav = createFakeWebDavPlugin();
  const net = switchablePlugin(webdav);
  const storage = createPhoneStorage({ files, initialData: () => structuredClone(options.initial ?? smallData(2)) });
  const identity = createPhoneIdentityStore({ files });
  const savepoints = createPhoneSavepointStore({ files });
  const listeners = { pause: new Set<() => void>(), resume: new Set<() => void>() };
  const source = (set: Set<() => void>) => (l: () => void) => {
    set.add(l);
    return () => set.delete(l);
  };
  const timers = manualTimers();
  const clock = { offset: 0 };
  const sync = createPhoneSyncController({
    storage,
    identity,
    savepoints,
    cloudConfig: options.cloudConfig ?? testCloudConfig(),
    webdav: net.plugin,
    onPause: source(listeners.pause),
    onResume: source(listeners.resume),
    documentTarget: null,
    timers,
    now: () => Date.now() + clock.offset,
  });
  const view = attachView(sync);
  return {
    sync,
    view,
    files,
    webdav,
    net: net.state,
    storage,
    identity,
    timers,
    outcomes: countOutcomes(sync),
    clock,
    pause: () => [...listeners.pause].forEach((l) => l()),
    resume: () => [...listeners.resume].forEach((l) => l()),
  };
}

/** 電腦：控制器 + 真正的主程序零件（照 electron/main.ts 接上），資料放在暫存資料夾 */
function desktopDevice(initial: LifeSyncData) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'desktop-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'lifesync-data.json'), JSON.stringify(initial, null, 2));
  const storage = createStorage({ dataDir, retryDelayMs: 1 });
  const identity = createSyncIdentityStore({ dir, enabled: true });
  const savepoints = createSavepointFileStore(path.join(dataDir, 'sync-savepoints'));
  const api: DesktopSyncApi = {
    getData: async () => {
      const result = await storage.load();
      return result.status === 'error' ? { ...result, dataFile: storage.dataFile, backupDir: storage.backupDir } : result;
    },
    saveData: async (data) => {
      try {
        const result = await storage.save(data);
        recordDesktopWrite(identity, data, result);
        return result;
      } catch (e) {
        const err = e as { code?: string; message: string };
        return { success: false, code: err.code || 'SAVE_FAILED', error: err.message };
      }
    },
    saveDataSync: (data) => {
      const result = storage.saveSync(data);
      recordDesktopWrite(identity, data, result);
      return { success: true };
    },
    snapshotData: async ({ reason, data }) => ({ success: true, path: await storage.snapshotCurrent(reason, data) }),
    syncDav: async () => {
      throw new Error('tests use the node transport');
    },
    syncIdentityGet: async () => getSyncIdentityForIpc(identity),
    syncIdentityBump: async () => bumpSaveNumberForIpc(identity),
    syncIdentityBumpSync: () => bumpSaveNumberForIpc(identity),
    syncIdentityUpdate: async (patch) => updateIdentityForIpc(identity, patch),
    syncIdentityRotate: async (deviceId) => rotateIdentityForIpc(identity, deviceId),
    syncTestConfigGet: async () => ({ ok: true, config: { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: MASTER } }),
    syncSavepointLocal: async (request) => handleSavepointRequest(savepoints, request),
    onSyncBeforeClose: () => () => {},
    syncCloseReady: () => {},
    syncRequestClose: async () => false,
    cloudDownload: async () => ({ success: false, error: 'not used' }),
  };
  const sync = createDesktopSync({ api, createTransport: (c) => createNodeSyncTransport(c), windowTarget: null, documentTarget: null, closeTarget: null });
  const view = attachView(sync);
  return { sync, view, storage, outcomes: countOutcomes(sync) };
}

/** 讀檔、開始自動同步，等讀完檔後的第一次同步跑完 */
async function open(device: { sync: DesktopSync; outcomes: { count: number } }) {
  const loaded = await device.sync.load();
  expect(loaded.result.ok, JSON.stringify(loaded.result)).toBe(true);
  const before = device.outcomes.count;
  device.sync.start();
  await waitForOutcome(device.sync, device.outcomes, before + 1);
  return loaded;
}

/** 電腦轉換、手機加入（最常見的開頭） */
async function desktopThenPhone() {
  const desktop = desktopDevice(smallData(1));
  await open(desktop);
  expect(expectSynced(desktop.sync.getStatus().lastOutcome).started).toBe('convert');
  const phone = phoneDevice();
  await open(phone);
  expect(expectSynced(phone.sync.getStatus().lastOutcome).started).toBe('join');
  return { desktop, phone };
}

const writeCalls = (webdav: FakeWebDavPlugin) => webdav.calls.filter((c) => WRITE_METHODS.has(c.method));
const identityOf = (files: FakeFilesPlugin) => JSON.parse(files.get(SYNC_IDENTITY_FILE_NAME, 'identity') ?? 'null') as { deviceId: string; lastCommittedClock: string | null } | null;
const dataFileOf = (files: FakeFilesPlugin) => JSON.parse(files.get(DATA_FILE_NAME) ?? 'null') as (LifeSyncData & { _sync?: { clock?: string } }) | null;

describe('手機只加入（D5）', () => {
  it('雲端是空的：手機擋下 cloudEmpty，雲端一個檔、一個資料夾都沒寫；電腦轉換後手機加入（先拍快照）、兩邊互改後一樣', async () => {
    const phone = phoneDevice();
    await open(phone);
    const blocked = phone.sync.getStatus();
    expect(blocked.mode).toBe('unconverted');
    expect(blocked.lastOutcome).toMatchObject({ status: 'blocked', reason: 'cloudEmpty' });
    expect(writeCalls(phone.webdav)).toEqual([]);
    expect(fs.readdirSync(server.davDir)).toEqual([]);
    // 範例資料只在手機上（沒有 _sync），身分檔在另一個 root
    expect(dataFileOf(phone.files)?._sync).toBeUndefined();
    expect(phone.files.has(SYNC_IDENTITY_FILE_NAME, 'identity')).toBe(true);
    expect(phone.files.has(SYNC_IDENTITY_FILE_NAME, 'data')).toBe(false);
    const sample = phone.sync.currentData();

    const desktop = desktopDevice(smallData(1));
    await open(desktop);
    expect(expectSynced(desktop.sync.getStatus().lastOutcome).started).toBe('convert');

    // 手機按「立即同步」：加入電腦那份，加入前的範例資料拍成快照
    const joined = expectSynced(await phone.sync.syncNow());
    expect(joined.started).toBe('join');
    const status = phone.sync.getStatus();
    expect(status.mode).toBe('active');
    expect(status.joinBackupPath).toMatch(/^backups\/snapshot-\d{8}-\d{6}-before-sync-join\.json$/);
    const snapshotText = phone.files.get(status.joinBackupPath!);
    expect(sameContent(JSON.parse(snapshotText!) as LifeSyncData, sample)).toBe(true);
    expect(sameContent(phone.sync.currentData(), desktop.sync.currentData())).toBe(true);
    // 手機的資料檔已經帶 _sync，雲端有兩台的裝置檔
    expect(dataFileOf(phone.files)?._sync).toBeDefined();
    const deviceFiles = fs.readdirSync(path.join(server.davDir, 'LifeSync', 'sync')).filter((n) => n.endsWith('.lsync'));
    expect(deviceFiles.sort()).toEqual([`${desktop.sync.getStatus().deviceId}.lsync`, `${status.deviceId}.lsync`].sort());

    await edit(phone.sync, addNote('from-phone'));
    expectSynced(await phone.sync.syncNow());
    await edit(desktop.sync, addNote('from-desktop'));
    expectSynced(await desktop.sync.syncNow());
    expectSynced(await phone.sync.syncNow());
    expect(hasNote(desktop.sync.currentData(), 'from-phone')).toBe(true);
    expect(hasNote(phone.sync.currentData(), 'from-desktop')).toBe(true);
    expect(sameContent(phone.sync.currentData(), desktop.sync.currentData())).toBe(true);
    // 手機存進檔案的也是同步後的內容
    expect(hasNote(dataFileOf(phone.files), 'from-desktop')).toBe(true);
  }, T);

  it('雲端上已經有另一組資料（電腦重新開了一組）：手機擋下 differentDataSet，選「用雲端的」後換成那一組', async () => {
    const { phone } = await desktopThenPhone();
    // 雲端被清掉、另一台電腦用自己的資料重新開始一組
    fs.rmSync(path.join(server.davDir, 'LifeSync'), { recursive: true, force: true });
    const desktop2 = desktopDevice(smallData(7));
    await open(desktop2);
    expect(expectSynced(desktop2.sync.getStatus().lastOutcome).started).toBe('convert');

    const blocked = await phone.sync.syncNow();
    expect(blocked).toMatchObject({ status: 'blocked', reason: 'differentDataSet' });
    expect(phone.sync.getStatus().conflict).toBe(true);

    expectSynced(await phone.sync.resolveConflict('useCloud'));
    expect(phone.sync.getStatus().conflict).toBe(false);
    expect(sameContent(phone.sync.currentData(), desktop2.sync.currentData())).toBe(true);
    await edit(phone.sync, addNote('after-switch'));
    expectSynced(await phone.sync.syncNow());
    expectSynced(await desktop2.sync.syncNow());
    expect(hasNote(desktop2.sync.currentData(), 'after-switch')).toBe(true);
  }, T);
});

describe('什麼時候同步', () => {
  it('進背景（App pause）：還沒存的修改先存好，再同步上傳', async () => {
    const { desktop, phone } = await desktopThenPhone();
    phone.sync.apply(addNote('before-home'));
    // 還沒存（0.5 秒的延遲還沒到）
    expect(hasNote(dataFileOf(phone.files), 'before-home')).toBe(false);
    const before = phone.outcomes.count;
    phone.pause();
    await waitForOutcome(phone.sync, phone.outcomes, before + 1);
    expectSynced(phone.sync.getStatus().lastOutcome);
    expect(hasNote(dataFileOf(phone.files), 'before-home')).toBe(true);
    // App 沒有被關掉：控制器還在、之後照常能改
    expect(phone.sync.isLoaded()).toBe(true);
    expectSynced(await desktop.sync.syncNow());
    expect(hasNote(desktop.sync.currentData(), 'before-home')).toBe(true);
  }, T);

  it('回到前景（App resume）：同步一次；10 秒內再回來不重複同步', async () => {
    const { desktop, phone } = await desktopThenPhone();
    await edit(desktop.sync, addNote('while-away'));
    expectSynced(await desktop.sync.syncNow());

    // 讀完檔那次同步才剛做完：馬上回到前景不同步
    const start = phone.outcomes.count;
    phone.resume();
    await new Promise((r) => setTimeout(r, 100));
    expect(phone.outcomes.count).toBe(start);

    phone.clock.offset += 11_000;
    phone.resume();
    await waitForOutcome(phone.sync, phone.outcomes, start + 1);
    expect(hasNote(phone.sync.currentData(), 'while-away')).toBe(true);
    const afterFirst = phone.outcomes.count;
    phone.clock.offset += 2_000;
    phone.resume();
    await new Promise((r) => setTimeout(r, 100));
    expect(phone.outcomes.count).toBe(afterFirst);
  }, T);

  it('進背景後幾秒內又回來：回到前景照樣同步（進背景那次同步不算在 10 秒間隔裡）', async () => {
    const { desktop, phone } = await desktopThenPhone();
    phone.clock.offset += 11_000;
    const before = phone.outcomes.count;
    phone.pause();
    await waitForOutcome(phone.sync, phone.outcomes, before + 1);
    // 不在的這幾秒，電腦改了東西
    await edit(desktop.sync, addNote('during-short-break'));
    expectSynced(await desktop.sync.syncNow());
    phone.clock.offset += 3_000;
    phone.resume();
    await waitForOutcome(phone.sync, phone.outcomes, before + 2);
    expect(hasNote(phone.sync.currentData(), 'during-short-break')).toBe(true);
  }, T);

  it('存雲端設定時舊的連線還在同步：等它跑完才用新設定同步', async () => {
    const listeners = new Set<() => void>();
    const state = { syncing: true };
    const order: string[] = [];
    const controller = {
      getStatus: () => ({ syncing: state.syncing }),
      subscribe: (l: () => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      reconfigure: () => order.push('reconfigure'),
      syncNow: async () => {
        order.push(`syncNow(syncing=${state.syncing})`);
        return null;
      },
    } as unknown as DesktopSync;
    const cloudConfig: LifeSyncCloudConfigPlugin = {
      ...testCloudConfig(),
      getUserConfig: async () => ({ status: 'missing' }),
      setUserConfig: async () => {},
    };
    const cloud = createPhoneCloud({ cloudConfig, webdav: createFakeWebDavPlugin(), controller: async () => controller });
    const saving = cloud.save({ url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: MASTER });
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(['reconfigure']);
    state.syncing = false;
    listeners.forEach((l) => l());
    expect(await saving).toEqual({ ok: true, outcome: null });
    expect(order).toEqual(['reconfigure', 'syncNow(syncing=false)']);
  });

  it('最後一次修改後 30 秒（假計時器）：同步上傳', async () => {
    const { desktop, phone } = await desktopThenPhone();
    await edit(phone.sync, addNote('idle-edit'));
    // AppDataContext 的 effect：畫面資料變了
    phone.sync.noteChange(phone.sync.currentData()!);
    expect(phone.timers.has(30_000)).toBe(true);
    const before = phone.outcomes.count;
    await new Promise((r) => setTimeout(r, 50));
    expect(phone.outcomes.count).toBe(before);
    phone.timers.fire(30_000);
    await waitForOutcome(phone.sync, phone.outcomes, before + 1);
    expectSynced(await desktop.sync.syncNow());
    expect(hasNote(desktop.sync.currentData(), 'idle-edit')).toBe(true);
  }, T);
});

describe('手機版 api 照電腦版主程序的規則', () => {
  it('寫成功之後身分檔記下 lastCommittedClock（等於資料檔上的 _sync.clock）', async () => {
    const { phone } = await desktopThenPhone();
    await edit(phone.sync, addNote('clock'));
    const clock = dataFileOf(phone.files)?._sync?.clock;
    expect(typeof clock).toBe('string');
    expect(identityOf(phone.files)?.lastCommittedClock).toBe(clock);
  }, T);

  it('被較新的寫入取代（superseded）、或寫入失敗時，不記 lastCommittedClock', async () => {
    const files = createFakeFilesPlugin();
    const identity = createPhoneIdentityStore({ files });
    const results: Awaited<ReturnType<PhoneStorage['save']>>[] = [{ success: true, superseded: true }];
    const storage = {
      dataFile: DATA_FILE_NAME,
      backupDir: 'backups',
      save: async () => {
        const r = results.shift();
        if (!r) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        return r;
      },
    } as unknown as PhoneStorage;
    const api = createPhoneSyncApi({ storage, identity, savepoints: createPhoneSavepointStore({ files }), cloudConfig: testCloudConfig(), onPause: () => () => {} });
    const payload = { ...smallData(1), _sync: { clock: '0000000000001-0000-aaaaaaaaaaaa' } } as unknown as LifeSyncData;
    expect(await api.saveData(payload)).toEqual({ success: true, superseded: true });
    expect(await api.saveData(payload)).toEqual({ success: false, code: 'ENOSPC', error: 'disk full' });
    expect((await identity.get()).lastCommittedClock).toBeNull();
  });

  it('讀檔失敗時帶上 dataFile、backupDir；手機沒有的功能一律回失敗', async () => {
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, '{ broken');
    const storage = createPhoneStorage({ files, initialData: () => smallData(1) });
    const api = createPhoneSyncApi({
      storage,
      identity: createPhoneIdentityStore({ files }),
      savepoints: createPhoneSavepointStore({ files }),
      cloudConfig: testCloudConfig(),
      onPause: () => () => {},
    });
    expect(await api.getData()).toMatchObject({ status: 'error', code: 'PARSE_ERROR', dataFile: 'lifesync-data.json', backupDir: 'backups' });
    expect(api.saveDataSync(smallData(1))).toMatchObject({ success: false });
    expect(api.syncIdentityBumpSync()).toMatchObject({ ok: false });
    expect(await api.syncRequestClose()).toBe(false);
    expect(await api.cloudDownload({ config: smallData(1).cloudConfig, fileName: 'x' })).toMatchObject({ success: false });
    expect(await api.syncDav({ op: 'list', path: '/LifeSync/' } as never)).toMatchObject({ ok: false });
    // 控制器的「做完了」在手機上什麼都不做（App 不會被關掉）
    expect(() => api.syncCloseReady()).not.toThrow();
  });

  it('讀檔失敗後「載入最近一次自動備份」：優先用帶 _sync 的備份、換新的裝置代號，之後照常同步', async () => {
    const { desktop, phone } = await desktopThenPhone();
    await edit(phone.sync, addNote('in-backup'));
    expectSynced(await phone.sync.syncNow());
    const oldDeviceId = phone.sync.getStatus().deviceId!;
    // 一份帶 _sync 的舊備份（日期較早），另外還有加入前的快照（較新、沒有 _sync）
    const withSync = phone.files.get(DATA_FILE_NAME)!;
    phone.files.put('backups/lifesync-data-2026-01-01.json', withSync, { modifiedMs: Date.UTC(2026, 0, 1) });
    expect(phone.files.names('backups').some((n) => n.includes('before-sync-join'))).toBe(true);
    // 資料檔壞掉，App 重新打開
    phone.files.put(DATA_FILE_NAME, '{ not json');
    const reopened = phoneDevice({ files: phone.files.reopen() });
    const failed = await reopened.sync.load();
    expect(failed.result).toMatchObject({ ok: false, code: 'PARSE_ERROR', dataFile: 'lifesync-data.json' });

    const res = await restorePhoneBackup(reopened.storage, reopened.identity);
    expect(res.status, JSON.stringify(res)).toBe('ok');
    expect(res.restoredFrom).toBe('backups/lifesync-data-2026-01-01.json');
    expect(res.preservedAs).toMatch(/^lifesync-data\.corrupt-\d{8}-\d{6}\.json$/);
    expect(identityOf(reopened.files)?.deviceId).not.toBe(oldDeviceId);
    // 壞掉的檔改名保留，沒有刪掉
    expect(reopened.files.get(res.preservedAs!)).toBe('{ not json');

    const loaded = await reopened.sync.restoreFromBackup(toLoadResult(res), { confirmWholeRestore: () => true });
    expect(loaded.result.ok).toBe(true);
    expect(loaded.backupPlan).toBe('asIs');
    const before = reopened.outcomes.count;
    reopened.sync.start();
    await waitForOutcome(reopened.sync, reopened.outcomes, before + 1);
    expectSynced(reopened.sync.getStatus().lastOutcome);
    expect(reopened.sync.getStatus().deviceId).not.toBe(oldDeviceId);
    expect(hasNote(reopened.sync.currentData(), 'in-backup')).toBe(true);
    await edit(reopened.sync, addNote('after-restore'));
    expectSynced(await reopened.sync.syncNow());
    expectSynced(await desktop.sync.syncNow());
    expect(hasNote(desktop.sync.currentData(), 'after-restore')).toBe(true);
  }, T);

  it('還原失敗（沒有可用的備份）：回 NO_BACKUP 並帶上 dataFile、backupDir，裝置代號不變', async () => {
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, '{ broken');
    const storage = createPhoneStorage({ files, initialData: () => smallData(1) });
    const identity = createPhoneIdentityStore({ files });
    const before = (await identity.get()).deviceId;
    await storage.load();
    const res = await restorePhoneBackup(storage, identity);
    expect(res).toMatchObject({ status: 'error', code: 'NO_BACKUP', dataFile: 'lifesync-data.json', backupDir: 'backups' });
    expect((await identity.get()).deviceId).toBe(before);
  });

  it('資料檔格式太新（FORMAT_TOO_NEW）：照常顯示、提醒，不存檔也不連雲端', async () => {
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, JSON.stringify({ ...smallData(2), _sync: { formatVersion: 99 } }));
    const phone = phoneDevice({ files });
    const loaded = await phone.sync.load();
    expect(loaded.result.ok).toBe(true);
    expect(loaded.warning).toBe(FORMAT_TOO_NEW_LOAD_WARNING);
    phone.sync.start();
    const status = phone.sync.getStatus();
    expect(status.mode).toBe('unavailable');
    expect(status.unavailableReason).toBe('formatTooNew');
    await expect(phone.sync.save(phone.sync.currentData()!)).rejects.toMatchObject({ code: 'FORMAT_TOO_NEW' });
    expect(await phone.sync.syncNow()).toBeNull();
    expect(phone.webdav.calls).toEqual([]);
    expect(JSON.parse(files.get(DATA_FILE_NAME)!)._sync).toEqual({ formatVersion: 99 });
  });

  it('沒網路時建立的存檔點：本機留 .pending 記號；連上後同步時補傳、記號拿掉，電腦看得到', async () => {
    const { desktop, phone } = await desktopThenPhone();
    phone.net.offline = true;
    const created = (await phone.sync.createSavepoint({ name: '沒網路' })) as { status: string; uploaded: boolean; savepoint: { id: string } };
    expect(created.status, JSON.stringify(created)).toBe('created');
    expect(created.uploaded).toBe(false);
    const id = created.savepoint.id;
    expect(phone.files.names(SAVEPOINT_DIR_NAME)).toEqual([id, `${id}.pending`]);
    expect(phone.sync.getStatus().lastOutcome).toMatchObject({ status: 'offline' });

    phone.net.offline = false;
    expect(expectSynced(await phone.sync.syncNow()).stats.savepointsUploaded).toBe(1);
    expect(phone.files.names(SAVEPOINT_DIR_NAME)).toEqual([id]);
    const list = await desktop.sync.listRestorePoints();
    expect(list?.points.some((p) => p.type === 'savepoint' && p.id === id)).toBe(true);
  }, T);
});

describe('雲端設定', () => {
  it('測試版沒帶到設定（NOT_CONFIGURED）：NO_CLOUD_CONFIG，畫面上說要重新建置；不同步', async () => {
    const cloudConfig: LifeSyncCloudConfigPlugin = {
      ...testCloudConfig(),
      getInfo: async () => ({ ...testInfo, testConfigPresent: false }),
      getTestConfig: () => Promise.reject(Object.assign(new Error('no test config'), { code: 'NOT_CONFIGURED' })),
    };
    expect(await readPhoneCloudConfig(cloudConfig)).toEqual({ ok: false, code: 'NO_CLOUD_CONFIG', error: PHONE_TEST_CONFIG_MISSING_TEXT });
    const phone = phoneDevice({ cloudConfig });
    await phone.sync.load();
    phone.sync.start();
    expect(await phone.sync.syncNow()).toBeNull();
    expect(phone.sync.getStatus().configError).toBe(PHONE_TEST_CONFIG_MISSING_TEXT);
    expect(phone.webdav.calls).toEqual([]);
  });

  it('正式版：沒填 → NO_CLOUD_CONFIG；讀不出來 → CLOUD_CONFIG_UNREADABLE；有填 → 用它', async () => {
    const user = (result: Awaited<ReturnType<LifeSyncCloudConfigPlugin['getUserConfig']>>): LifeSyncCloudConfigPlugin => ({
      ...testCloudConfig(),
      getInfo: async () => ({ ...testInfo, mode: 'user', testConfigPresent: false }),
      getTestConfig: notAvailable,
      getUserConfig: async () => result,
    });
    expect(await readPhoneCloudConfig(user({ status: 'missing' }))).toEqual({ ok: false, code: 'NO_CLOUD_CONFIG', error: PHONE_USER_CONFIG_MISSING_TEXT });
    expect(await readPhoneCloudConfig(user({ status: 'unreadable', reason: 'keyInvalid' }))).toEqual({
      ok: false,
      code: 'CLOUD_CONFIG_UNREADABLE',
      error: PHONE_USER_CONFIG_UNREADABLE_TEXT,
    });
    const config = { url: 'https://dav.example.test/dav', username: 'u', password: 'p', masterPassword: 'm' };
    expect(await readPhoneCloudConfig(user({ status: 'ok', config }))).toEqual({ ok: true, config });
  });

  it('phoneCloud：讀設定不給密碼；存設定沿用密碼的規則；存好後重新連線並同步一次', async () => {
    let stored: { url: string; username: string; password: string; masterPassword: string } | null = {
      url: server.url,
      username: MOCK_USERNAME,
      password: MOCK_PASSWORD,
      masterPassword: MASTER,
    };
    const saved: unknown[] = [];
    const cloudConfig: LifeSyncCloudConfigPlugin = {
      getInfo: async () => ({ ...testInfo, mode: 'user', testConfigPresent: false }),
      getTestConfig: notAvailable,
      getUserConfig: async () => (stored ? { status: 'ok', config: { ...stored } } : { status: 'missing' }),
      setUserConfig: async (c) => {
        saved.push(c);
        stored = { ...c };
      },
      clearUserConfig: async () => {
        stored = null;
      },
    };
    const calls: string[] = [];
    const controller = {
      getStatus: () => ({ syncing: false }),
      subscribe: () => () => {},
      reconfigure: () => calls.push('reconfigure'),
      syncNow: async (trigger?: string) => {
        calls.push(`syncNow:${trigger}`);
        return null;
      },
    } as unknown as DesktopSync;
    const cloud = createPhoneCloud({ cloudConfig, webdav: createFakeWebDavPlugin(), controller: async () => controller });

    expect(await cloud.getUserConfig()).toEqual({
      status: 'ok',
      config: { url: server.url, username: MOCK_USERNAME, hasPassword: true, hasMasterPassword: true },
    });
    // 網址、帳號沒改：雲端密碼和主密碼都沿用
    expect(await cloud.save({ url: server.url, username: MOCK_USERNAME })).toEqual({ ok: true, outcome: null });
    expect(saved.at(-1)).toEqual({ url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: MASTER });
    expect(calls).toEqual(['reconfigure', 'syncNow:manual']);
    // 網址改了：雲端密碼要重新輸入（不會把舊密碼送到新的伺服器），主密碼照樣沿用
    expect(await cloud.save({ url: 'https://other.example.test/dav', username: MOCK_USERNAME })).toMatchObject({ ok: false, code: 'PASSWORD_REQUIRED' });
    expect(saved).toHaveLength(1);
    expect(await cloud.save({ url: 'https://other.example.test/dav', username: MOCK_USERNAME, password: 'new' })).toMatchObject({ ok: true });
    expect(saved.at(-1)).toEqual({ url: 'https://other.example.test/dav', username: MOCK_USERNAME, password: 'new', masterPassword: MASTER });
    // 清掉之後讀不到，主密碼也要重新輸入
    expect(await cloud.clear()).toEqual({ ok: true });
    expect(await cloud.getUserConfig()).toEqual({ status: 'missing' });
    expect(await cloud.save({ url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD })).toMatchObject({ ok: false, code: 'MASTER_PASSWORD_REQUIRED' });
  });

  it('phoneCloud.testConnection：雲端連得上但還沒有 /LifeSync/ 也算成功；密碼錯是 AUTH_FAILED；什麼都不寫', async () => {
    const webdav = createFakeWebDavPlugin();
    const cloud = createPhoneCloud({ cloudConfig: testCloudConfig(), webdav, controller: async () => null });
    expect(await cloud.getUserConfig()).toEqual({ status: 'notAvailable' });
    // 不給設定：測目前在用的（測試版內建的）
    expect(await cloud.testConnection()).toEqual({ ok: true, folderExists: false });
    expect(await cloud.testConnection({ url: server.url, username: MOCK_USERNAME, password: 'wrong' })).toMatchObject({ ok: false, code: 'AUTH_FAILED' });
    expect(await cloud.testConnection({ url: 'not a url', username: MOCK_USERNAME, password: 'x' })).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    expect(writeCalls(webdav)).toEqual([]);
    fs.mkdirSync(path.join(server.davDir, 'LifeSync'));
    expect(await cloud.testConnection({ url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD })).toEqual({ ok: true, folderExists: true });
  });
});

describe('回到前景的替身（windowTarget）', () => {
  it('App resume 時對 focus 的監聽者發一次；最後一個拿掉時取消登記', () => {
    const resumeListeners = new Set<() => void>();
    const target = createResumeTarget((l) => {
      resumeListeners.add(l);
      return () => resumeListeners.delete(l);
    });
    const got: string[] = [];
    const a = () => got.push('a');
    target.addEventListener('blur', a);
    expect(resumeListeners.size).toBe(0);
    target.addEventListener('focus', a);
    target.addEventListener('focus', () => got.push('b'));
    expect(resumeListeners.size).toBe(1);
    [...resumeListeners].forEach((l) => l());
    expect(got).toEqual(['a', 'b']);
    target.removeEventListener('focus', a);
    expect(resumeListeners.size).toBe(1);
  });
});
