// 電腦版新同步的畫面控制器（src/platform/desktopSync.ts）：
// 新同步沒開時不建立控制器；打開時的開檔（換代號先寫身分檔）、存檔（先加存檔號碼）、同步（本機假雲端）、
// 同步途中用戶改的資料不會被蓋掉（A1）、關窗前同步、存檔點。
// 主程序和資料檔用記憶體裡的假的代替（行為照 electron/storage.ts、electron/syncIdentity.ts）。內容都是編的測試資料。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { createDesktopSync, detectDesktopSync } from '../src/platform/desktopSync.ts';
import type { DesktopSync, DesktopSyncApi, DesktopSyncDeps, DesktopSyncView } from '../src/platform/desktopSync.ts';
import type { SyncTransport } from '../src/platform/syncTransport.ts';
import { createDefaultData, normalizeData } from '../src/shared/defaultData.ts';
import type { SyncDeviceIdentity } from '../src/shared/syncIdentity.ts';
import type { SyncOutcome } from '../src/sync/engine.ts';
import { SYNC_META_KEY } from '../src/sync/format.ts';
import { syncContentOf } from '../src/sync/index.ts';
import { newDeviceId } from '../src/sync/model.ts';
import type { SyncMetaLocal } from '../src/sync/model.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { createNodeSyncTransport } from './syncNodeTransport.ts';
import { smallData } from './syncFixtures.ts';

let tmpRoot: string;
let server: MockWebDavServer;

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-desktop-sync-'));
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
const MASTER = 'test-master-password-for-desktop-sync';

const renameFirstTask = (title: string) => (d: LifeSyncData): LifeSyncData => ({
  ...d,
  subTasks: d.subTasks.map((t, i) => (i === 0 ? { ...t, title } : t)),
});
const addNote = (id: string, title: string) => (d: LifeSyncData): LifeSyncData => ({
  ...d,
  notes: [...d.notes, { id, title, content: `${title} 的內容`, createdAt: '2026-11-20T00:00:00.000Z' }],
});

const hasNote = (d: LifeSyncData | null, id: string) => Boolean(d?.notes.some((n) => n.id === id));

function expectSynced(outcome: SyncOutcome | null): Extract<SyncOutcome, { status: 'synced' }> {
  expect(outcome?.status, JSON.stringify(outcome)).toBe('synced');
  return outcome as Extract<SyncOutcome, { status: 'synced' }>;
}

interface FakeDesktop {
  api: DesktopSyncApi;
  /** 呼叫過的 IPC（照順序） */
  calls: string[];
  disk: Record<string, unknown> | null;
  identity: SyncDeviceIdentity;
  /** 主程序要關窗時呼叫（onSyncBeforeClose 登記的） */
  close: (() => void) | null;
  saveFails: boolean;
}

/** 假的主程序：資料檔（照 storage.ts：要存的內容沒有 _sync 時帶上檔案上的）、身分檔、本機存檔點、快照 */
function fakeDesktop(options: { disk?: Record<string, unknown> | null; identity?: Partial<SyncDeviceIdentity> } = {}): FakeDesktop {
  const self: FakeDesktop = {
    calls: [],
    disk: options.disk ? structuredClone(options.disk) : null,
    identity: {
      v: 1,
      deviceId: newDeviceId(),
      newSyncEnabled: true,
      saveNumber: 0,
      lastCommittedClock: null,
      lastUploadedHash: null,
      ...options.identity,
    },
    close: null,
    saveFails: false,
    api: undefined as unknown as DesktopSyncApi,
  };
  const savepoints = new Map<string, { bytes: Uint8Array; pending: boolean }>();
  const write = (data: unknown) => {
    const d = structuredClone(data) as Record<string, unknown>;
    if (d[SYNC_META_KEY] === undefined && self.disk && self.disk[SYNC_META_KEY] !== undefined) d[SYNC_META_KEY] = self.disk[SYNC_META_KEY];
    self.disk = d;
  };
  self.api = {
    getData: async () => {
      self.calls.push('getData');
      return self.disk
        ? { status: 'ok', data: normalizeData(structuredClone(self.disk)), secretsUnavailable: [] }
        : { status: 'new', data: createDefaultData(), secretsUnavailable: [] };
    },
    saveData: async (data) => {
      self.calls.push('saveData');
      if (self.saveFails) return { success: false, code: 'EIO', error: '假的寫入失敗' };
      write(data);
      return { success: true };
    },
    saveDataSync: (data) => {
      self.calls.push('saveDataSync');
      write(data);
      return { success: true };
    },
    snapshotData: async (payload) => {
      self.calls.push(`snapshot:${payload.reason}`);
      return { success: true, path: `C:\\fake\\backups\\${payload.reason}.json` };
    },
    syncDav: async () => {
      throw new Error('tests use the node transport');
    },
    syncIdentityGet: async () => ({ ok: true, identity: { ...self.identity } }),
    syncIdentityBump: async () => {
      self.calls.push('bump');
      self.identity = { ...self.identity, saveNumber: self.identity.saveNumber + 1 };
      return { ok: true, saveNumber: self.identity.saveNumber };
    },
    syncIdentityBumpSync: () => {
      self.calls.push('bumpSync');
      self.identity = { ...self.identity, saveNumber: self.identity.saveNumber + 1 };
      return { ok: true, saveNumber: self.identity.saveNumber };
    },
    syncIdentityUpdate: async (patch) => {
      self.identity = { ...self.identity, ...patch };
      return { ok: true, identity: { ...self.identity } };
    },
    syncIdentityRotate: async (deviceId) => {
      self.calls.push(`rotate:${deviceId ?? 'random'}`);
      const previousDeviceId = self.identity.deviceId;
      self.identity = { ...self.identity, deviceId: deviceId ?? newDeviceId(), lastUploadedHash: null };
      return { ok: true, identity: { ...self.identity }, previousDeviceId };
    },
    syncTestConfigGet: async () => ({
      ok: true,
      config: { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: MASTER },
    }),
    syncSavepointLocal: async (request) => {
      switch (request.op) {
        case 'list':
          return { ok: true, entries: [...savepoints].map(([name, v]) => ({ name, pending: v.pending })) };
        case 'read':
          return { ok: true, bytes: savepoints.get(request.name)?.bytes ?? null };
        case 'write':
          savepoints.set(request.name, { bytes: request.bytes, pending: request.pending });
          return { ok: true };
        case 'setPending': {
          const e = savepoints.get(request.name);
          if (e) e.pending = request.pending;
          return { ok: true };
        }
        default:
          savepoints.delete(request.name);
          return { ok: true };
      }
    },
    onSyncBeforeClose: (callback) => {
      self.close = callback;
      return () => {
        self.close = null;
      };
    },
    syncCloseReady: () => {
      self.calls.push('closeReady');
    },
    cloudDownload: async () => ({ success: false, error: 'not used' }),
  };
  return self;
}

/** 假的畫面（AppDataContext 的存檔流程：最後一次存好的、失敗時記下來） */
function attachView(sync: DesktopSync) {
  const state = { rendered: [] as LifeSyncData[], saved: null as LifeSyncData | null, errors: [] as unknown[] };
  const view: DesktopSyncView = {
    render: (d) => state.rendered.push(d),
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

function makeDevice(fake: FakeDesktop, deps: Partial<DesktopSyncDeps> = {}) {
  const sync = createDesktopSync({
    api: fake.api,
    createTransport: (connection) => createNodeSyncTransport(connection),
    windowTarget: null,
    documentTarget: null,
    ...deps,
  });
  const view = attachView(sync);
  return { sync, view, fake };
}

/** 改資料並存檔（畫面上的修改 + 0.5 秒後的存檔） */
async function edit(device: { sync: DesktopSync; view: { saved: LifeSyncData | null } }, fn: (d: LifeSyncData) => LifeSyncData) {
  device.sync.apply(fn);
  await device.sync.engineHost.flushSave();
}

describe('新同步沒開：不建立控制器', () => {
  it('沒有 electronAPI（瀏覽器、手機）時是 null', async () => {
    expect(await detectDesktopSync(undefined)).toBeNull();
  });

  it('主程序回 NEW_SYNC_DISABLED 時是 null，而且除了問一次身分以外什麼都沒呼叫', async () => {
    const called: string[] = [];
    const api = new Proxy({} as DesktopSyncApi, {
      get: (_t, prop: string) => {
        if (prop === 'syncIdentityGet') {
          return async () => {
            called.push(prop);
            return { ok: false, code: 'NEW_SYNC_DISABLED', error: '新同步沒有打開' };
          };
        }
        if (prop === 'then') return undefined;
        return () => {
          called.push(prop);
          throw new Error(`OFF 時不可以呼叫 ${prop}`);
        };
      },
    });
    expect(await detectDesktopSync(api)).toBeNull();
    expect(called).toEqual(['syncIdentityGet']);
  });

  it('打開了但身分檔有問題：照樣建立控制器（讀檔時顯示讀檔失敗，不會用舊方式寫檔）', async () => {
    const fake = fakeDesktop();
    fake.api.syncIdentityGet = async () => ({ ok: false, code: 'IDENTITY_ERROR', error: '身分檔壞了' });
    const sync = await detectDesktopSync(fake.api, { windowTarget: null, documentTarget: null });
    expect(sync).not.toBeNull();
    const loaded = await sync!.load();
    expect(loaded.result.ok).toBe(false);
    expect(loaded.result.ok === false && loaded.result.code).toBe('SYNC_IDENTITY_ERROR');
    expect(fake.calls).not.toContain('saveData');
  });
});

describe('開檔', () => {
  it('還沒轉換：資料原樣交給畫面，存檔整份寫、不加存檔號碼', async () => {
    const data = smallData();
    const dev = makeDevice(fakeDesktop({ disk: data as unknown as Record<string, unknown> }));
    const loaded = await dev.sync.load();
    expect(loaded.result.ok).toBe(true);
    expect(loaded.needsSave).toBe(false);
    expect(dev.sync.getStatus().mode).toBe('unconverted');
    await edit(dev, renameFirstTask('還沒轉換時改的'));
    expect(dev.fake.calls.filter((c) => c === 'bump')).toEqual([]);
    expect(dev.fake.disk?.[SYNC_META_KEY]).toBeUndefined();
    expect((dev.fake.disk as unknown as LifeSyncData).subTasks[0].title).toBe('還沒轉換時改的');
  });

  it('資料檔的裝置代號不是這台的：先把新代號寫進身分檔，才回報讀完、才寫第一次檔（A33）', async () => {
    // 先在 A 轉換、存好，再把資料檔搬到身分不同的 B
    const a = makeDevice(fakeDesktop({ disk: smallData() as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const fileFromA = a.fake.disk!;
    const metaA = fileFromA[SYNC_META_KEY] as SyncMetaLocal;

    const b = makeDevice(fakeDesktop({ disk: fileFromA }));
    const loaded = await b.sync.load();
    expect(loaded.result.ok).toBe(true);
    expect(loaded.needsSave).toBe(true);
    const rotateCall = b.fake.calls.findIndex((c) => c.startsWith('rotate:'));
    expect(rotateCall).toBeGreaterThanOrEqual(0);
    expect(b.fake.calls.indexOf('saveData')).toBe(-1);
    const newId = b.fake.identity.deviceId;
    expect(newId).not.toBe(metaA.deviceId);
    // 畫面上的資料不含 _sync
    expect(loaded.result.ok && SYNC_META_KEY in loaded.result.data).toBe(false);
    // 第一次寫檔：先加存檔號碼，資料檔帶新代號、舊代號記進 retired
    await b.sync.save(b.sync.currentData()!);
    const order = b.fake.calls.filter((c) => c === 'bump' || c === 'saveData' || c.startsWith('rotate:'));
    expect(order.slice(0, 3)).toEqual([`rotate:${newId}`, 'bump', 'saveData']);
    const metaB = b.fake.disk![SYNC_META_KEY] as SyncMetaLocal;
    expect(metaB.deviceId).toBe(newId);
    expect(metaB.retired).toContain(metaA.deviceId);
    expect(metaB.saveNo).toBe(b.fake.identity.saveNumber);
  }, T);

  it('資料檔格式太新：不同步、提醒更新（A24）', async () => {
    const dev = makeDevice(fakeDesktop({ disk: { ...smallData(), [SYNC_META_KEY]: { formatVersion: 99 } } as unknown as Record<string, unknown> }));
    const loaded = await dev.sync.load();
    expect(loaded.result.ok).toBe(true);
    expect(loaded.warning).toContain('比較新版本');
    expect(dev.sync.getStatus().mode).toBe('unavailable');
    expect(await dev.sync.syncNow()).toBeNull();
    expect(loaded.result.ok && SYNC_META_KEY in loaded.result.data).toBe(false);
  });
});

describe('同步（本機假雲端）', () => {
  it('第一台轉換、第二台加入（先拍快照）、兩邊的修改互相看得到；畫面資料從來不含 _sync', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(1) as unknown as Record<string, unknown> }));
    await a.sync.load();
    const first = expectSynced(await a.sync.syncNow());
    expect(first.started).toBe('convert');
    expect(a.sync.getStatus().mode).toBe('active');
    expect(a.sync.getStatus().lastSuccessAt).not.toBeNull();
    // 轉換後寫過檔：資料檔帶 _sync，存檔號碼和身分檔一致（A4）
    const metaA = a.fake.disk![SYNC_META_KEY] as SyncMetaLocal;
    expect(metaA.saveNo).toBe(a.fake.identity.saveNumber);

    await edit(a, addNote('note-a', 'A 的筆記'));
    expectSynced(await a.sync.syncNow());

    const b = makeDevice(fakeDesktop({ disk: smallData(2) as unknown as Record<string, unknown> }));
    await b.sync.load();
    const joined = expectSynced(await b.sync.syncNow());
    expect(joined.started).toBe('join');
    expect(b.fake.calls).toContain('snapshot:before-sync-join');
    expect(hasNote(b.sync.currentData(), 'note-a')).toBe(true);

    await edit(b, addNote('note-b', 'B 的筆記'));
    expectSynced(await b.sync.syncNow());
    expectSynced(await a.sync.syncNow());
    expect(hasNote(a.sync.currentData(), 'note-b')).toBe(true);
    expect(hasNote(a.fake.disk as unknown as LifeSyncData, 'note-b')).toBe(true);

    for (const d of [...a.view.rendered, ...b.view.rendered, a.sync.currentData()!, b.sync.currentData()!]) {
      expect(SYNC_META_KEY in d).toBe(false);
    }
  }, T);

  it('A1：同步途中（等雲端的時候）用戶改的資料不會被同步結果蓋掉', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(3) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const b = makeDevice(fakeDesktop());
    await b.sync.load();
    expectSynced(await b.sync.syncNow());
    await edit(b, addNote('note-b', '另一台的筆記'));
    expectSynced(await b.sync.syncNow());

    // A 下載 B 的檔案時，用戶剛好在 A 上新增了一篇筆記（還沒存）
    let edited = false;
    const wrapping = (connection: Parameters<NonNullable<DesktopSyncDeps['createTransport']>>[0]): SyncTransport => {
      const inner = createNodeSyncTransport(connection);
      return {
        ...inner,
        get: async (p, o) => {
          const r = await inner.get(p, o);
          if (!edited && p.includes('/sync/')) {
            edited = true;
            a2.sync.apply(addNote('note-a-during-sync', '同步途中寫的筆記'));
          }
          return r;
        },
      };
    };
    // 用同一個資料檔、身分檔再開一次 A（換上會在下載時改資料的雲端）
    const a2 = makeDevice(a.fake, { createTransport: wrapping });
    await a2.sync.load();
    expectSynced(await a2.sync.syncNow());
    expect(edited).toBe(true);
    const screen = a2.sync.currentData();
    expect(hasNote(screen, 'note-a-during-sync')).toBe(true);
    expect(hasNote(screen, 'note-b')).toBe(true);
    // 兩個都寫進資料檔、也上傳了：B 同步後也看得到
    expect(hasNote(a2.fake.disk as unknown as LifeSyncData, 'note-a-during-sync')).toBe(true);
    expectSynced(await b.sync.syncNow());
    expect(hasNote(b.sync.currentData(), 'note-a-during-sync')).toBe(true);
  }, T);

  it('A1：畫面資料已經不是 basis 時，同步結果不裝進去', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(4) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const basis = a.sync.currentData()!;
    a.sync.apply(addNote('note-newer', '比 basis 新的修改'));
    const after = a.sync.currentData();
    const installed = await a.sync.engineHost.install(basis, {
      content: syncContentOf(basis),
      meta: {} as SyncMetaLocal,
      notices: [],
      changed: true,
    } as unknown as Parameters<typeof a.sync.engineHost.install>[1]);
    expect(installed).toBe(false);
    expect(a.sync.currentData()).toBe(after);
    expect(hasNote(a.sync.currentData(), 'note-newer')).toBe(true);
  }, T);

  it('存檔失敗時不上傳（waitForCommit 回 null → 擋下 commitFailed）', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(5) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    a.fake.saveFails = true;
    a.sync.apply(addNote('note-unsaved', '存不進去的筆記'));
    expect(await a.sync.engineHost.waitForCommit()).toBeNull();
    const outcome = await a.sync.syncNow();
    expect(outcome?.status).toBe('blocked');
    expect(outcome?.status === 'blocked' && outcome.reason).toBe('commitFailed');
  }, T);

  it('關窗前：存好、同步，最多等一下就回報可以關（雲端沒回應也一樣）', async () => {
    const fake = fakeDesktop({ disk: smallData(6) as unknown as Record<string, unknown> });
    const hanging = (): SyncTransport => {
      const never = () => new Promise<never>(() => {});
      return { list: never, stat: never, mkcol: never, get: never, put: never, copy: never, move: never, delete: never };
    };
    const dev = makeDevice(fake, { createTransport: hanging, closeWaitMs: 50 });
    await dev.sync.load();
    dev.sync.apply(renameFirstTask('關窗前改的'));
    expect(fake.close).not.toBeNull();
    fake.close!();
    await new Promise((r) => setTimeout(r, 200));
    expect(fake.calls).toContain('closeReady');
    // 關窗前還沒存的修改已經寫進資料檔
    expect((fake.disk as unknown as LifeSyncData).subTasks[0].title).toBe('關窗前改的');
  });

  it('關窗前的同步存檔（beforeunload）：先加存檔號碼再寫', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(7) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    a.sync.apply(addNote('note-unload', '關窗前的筆記'));
    expect(a.sync.saveSync(a.sync.currentData()!)).toBe(true);
    const tail = a.fake.calls.slice(-2);
    expect(tail).toEqual(['bumpSync', 'saveDataSync']);
    expect((a.fake.disk![SYNC_META_KEY] as SyncMetaLocal).saveNo).toBe(a.fake.identity.saveNumber);
    expect(hasNote(a.fake.disk as unknown as LifeSyncData, 'note-unload')).toBe(true);
  }, T);
});

describe('存檔點', () => {
  it('建立、列出（手動的在前）、讀回（先拍快照，兩台都回到那時候）、刪除', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(8) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const created = await a.sync.createSavepoint({ name: '整理前' });
    expect(created?.status).toBe('created');
    expect(created?.status === 'created' && created.uploaded).toBe(true);

    await edit(a, addNote('note-after-savepoint', '存檔點之後的筆記'));
    expectSynced(await a.sync.syncNow());
    const b = makeDevice(fakeDesktop());
    await b.sync.load();
    expectSynced(await b.sync.syncNow());
    expect(hasNote(b.sync.currentData(), 'note-after-savepoint')).toBe(true);

    const list = await a.sync.listRestorePoints();
    expect(list?.cloudAvailable).toBe(true);
    const manual = list!.points.find((p) => p.type === 'savepoint' && p.kind === 'manual' && p.name === '整理前');
    expect(manual).toBeDefined();
    expect(list!.points[0]).toBe(manual);

    const restored = await a.sync.restorePoint(manual!);
    expect(restored.ok).toBe(true);
    expect(a.fake.calls).toContain('snapshot:before-savepoint-restore');
    expect(hasNote(a.sync.currentData(), 'note-after-savepoint')).toBe(false);
    expect(hasNote(a.fake.disk as unknown as LifeSyncData, 'note-after-savepoint')).toBe(false);
    // 另一台同步後也回到那時候
    expectSynced(await b.sync.syncNow());
    expect(hasNote(b.sync.currentData(), 'note-after-savepoint')).toBe(false);
    // 讀回前自動建了「還原前」存檔點，排在手動的後面
    const after = await a.sync.listRestorePoints();
    const kinds = after!.points.filter((p) => p.type === 'savepoint').map((p) => (p.type === 'savepoint' ? p.kind : ''));
    expect(kinds.indexOf('auto')).toBeGreaterThan(kinds.lastIndexOf('manual'));

    const del = await a.sync.deleteSavepoint(manual!.id);
    expect(del?.status).toBe('deleted');
    const final = await a.sync.listRestorePoints();
    expect(final!.points.some((p) => p.id === manual!.id)).toBe(false);
  }, T);
});
