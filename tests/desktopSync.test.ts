// 電腦版新同步的畫面控制器（src/platform/desktopSync.ts）：
// 新同步沒開時不建立控制器；打開時的開檔（換代號先寫身分檔）、存檔（先加存檔號碼）、同步（本機假雲端）、
// 同步途中用戶改的資料不會被蓋掉（A1）、關窗前同步、存檔點。
// 主程序和資料檔用記憶體裡的假的代替（行為照 electron/storage.ts、electron/syncIdentity.ts）。內容都是編的測試資料。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { createDesktopSync, detectDesktopSync } from '../src/platform/desktopSync.ts';
import type { DesktopSync, DesktopSyncApi, DesktopSyncDeps, DesktopSyncView } from '../src/platform/desktopSync.ts';
import type { AppLoadResult } from '../src/platform/appData.ts';
import { describeLoadError } from '../src/domain/loadError.ts';
import { CLOUD_EMPTY_TEXT, describeSyncOutcome } from '../src/domain/newSyncText.ts';
import { createPhoneSync } from '../src/platform/phoneSync.ts';
import type { SyncTransport } from '../src/platform/syncTransport.ts';
import { createDefaultData, normalizeData } from '../src/shared/defaultData.ts';
import { SYNC_IDENTITY_ERROR_CODE } from '../src/shared/syncIdentity.ts';
import type { SyncDeviceIdentity } from '../src/shared/syncIdentity.ts';
import { RESTORE_NEEDS_SYNC, RESTORE_NEEDS_SYNC_MESSAGE } from '../src/sync/engine.ts';
import type { SyncOutcome } from '../src/sync/engine.ts';
import { SYNC_META_KEY } from '../src/sync/format.ts';
import { compareHlc, formatHlc, parseHlc } from '../src/sync/hlc.ts';
import { syncContentOf } from '../src/sync/index.ts';
import { newDeviceId } from '../src/sync/model.ts';
import type { SyncMetaLocal } from '../src/sync/model.ts';
import type { LifeSyncData, LotteryPrize } from '../src/types/data.ts';
import { createGallerySync } from '../src/platform/gallerySync.ts';
import { createFakeGalleryPort } from './fakeGalleryPort.ts';
import { createNodeSyncTransport } from './syncNodeTransport.ts';
import type { NodeSyncTransport } from './syncNodeTransport.ts';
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
    // 主程序在帶 _sync 的寫入成功後記下 lastCommittedClock（electron/syncIdentity.ts 的 recordCommittedWrite）
    const clock = (d[SYNC_META_KEY] as { clock?: unknown } | undefined)?.clock;
    if (typeof clock === 'string') self.identity = { ...self.identity, lastCommittedClock: clock };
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
    syncRequestClose: async () => {
      self.calls.push('requestClose');
      return true;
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
    const originalClose = () => {};
    const win = { close: originalClose };
    expect(await detectDesktopSync(api, { closeTarget: win })).toBeNull();
    expect(called).toEqual(['syncIdentityGet']);
    // 畫面的 window.close() 不動（A59 的改道只在打開時）
    expect(win.close).toBe(originalClose);
  });

  it('打開了但身分檔有問題：照樣建立控制器（讀檔時顯示讀檔失敗，不會用舊方式寫檔）', async () => {
    const fake = fakeDesktop();
    fake.api.syncIdentityGet = async () => ({ ok: false, code: 'IDENTITY_ERROR', error: '身分檔壞了' });
    const sync = await detectDesktopSync(fake.api, { windowTarget: null, documentTarget: null });
    expect(sync).not.toBeNull();
    const loaded = await sync!.load();
    expect(loaded.result.ok).toBe(false);
    expect(loaded.result.ok === false && loaded.result.code).toBe(SYNC_IDENTITY_ERROR_CODE);
    expect(fake.calls).not.toContain('saveData');
    // 資料檔還沒讀：主程序的「載入最近一次自動備份」只在資料檔讀檔失敗後才准，讀檔失敗畫面也不該提供
    expect(fake.calls).not.toContain('getData');
    expect(loaded.result.ok === false && describeLoadError(loaded.result).insteadOfBackup).toEqual(expect.any(String));
  });

  it('身分檔寫不進新的代號（換代號失敗）：讀檔失敗畫面說明是身分檔的問題，不提供從備份載入', async () => {
    // 資料檔是別台的（裝置代號對不上），開檔時要換代號；身分檔寫不進去
    const a = makeDevice(fakeDesktop({ disk: smallData() as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const fake = fakeDesktop({ disk: a.fake.disk! });
    fake.api.syncIdentityRotate = async () => ({ ok: false, code: 'IDENTITY_ERROR', error: 'EPERM: operation not permitted（測試）' });
    const sync = await detectDesktopSync(fake.api, { windowTarget: null, documentTarget: null });
    const loaded = await sync!.load();
    expect(loaded.result.ok === false && loaded.result.code).toBe(SYNC_IDENTITY_ERROR_CODE);
    expect(fake.calls).not.toContain('saveData');
    expect(loaded.result.ok === false && describeLoadError(loaded.result).insteadOfBackup).toEqual(expect.any(String));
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
    // 加入前的快照路徑記在狀態裡，加入的訊息會說備份在哪；轉換的那台沒有
    expect(b.sync.getStatus().joinBackupPath).toBe('C:\\fake\\backups\\before-sync-join.json');
    expect(describeSyncOutcome(joined, { joinBackupPath: b.sync.getStatus().joinBackupPath }).text).toContain('C:\\fake\\backups\\before-sync-join.json');
    expect(a.sync.getStatus().joinBackupPath).toBeNull();
    expect(hasNote(b.sync.currentData(), 'note-a')).toBe(true);

    await edit(b, addNote('note-b', 'B 的筆記'));
    // 這台改了東西：訊息說「傳上雲端」；另一台收到：說「拿到另一台的變動」；都沒變：說「沒有新的變動」
    expect(describeSyncOutcome(expectSynced(await b.sync.syncNow())).text).toBe('同步完成：已把這台的變動傳上雲端。');
    const received = expectSynced(await a.sync.syncNow());
    expect(received.changed).toBe(true);
    expect(describeSyncOutcome(received).text).toContain('已拿到另一台的變動');
    expect(describeSyncOutcome(expectSynced(await b.sync.syncNow())).text).toBe('同步完成：沒有新的變動。');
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

  it('畫面自己呼叫 window.close()：改成請主程序關（走同一個關窗前同步）；主程序沒接手或出錯時照原本的方式關（A59）', async () => {
    const fake = fakeDesktop({ disk: smallData(6) as unknown as Record<string, unknown> });
    let directCloses = 0;
    const win = {
      close() {
        directCloses += 1;
      },
    };
    makeDevice(fake, { closeTarget: win });
    const settle = () => new Promise((r) => setTimeout(r, 0));

    win.close();
    await settle();
    expect(fake.calls.filter((c) => c === 'requestClose')).toHaveLength(1);
    expect(directCloses).toBe(0);

    fake.api.syncRequestClose = async () => false;
    win.close();
    await settle();
    expect(directCloses).toBe(1);

    // 新同步沒開的主程序沒有處理程序：invoke 會丟錯
    fake.api.syncRequestClose = async () => {
      throw new Error("No handler registered for 'sync-request-close'");
    };
    win.close();
    await settle();
    expect(directCloses).toBe(2);

    fake.api.syncRequestClose = () => {
      throw new Error('bridge gone');
    };
    win.close();
    expect(directCloses).toBe(3);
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

describe('整份還原：要先同步成功，而且整筆重新寫一次', () => {
  const titleOf = (d: unknown, i: number) => (d as LifeSyncData).subTasks[i].title;
  const renameTask = (i: number, title: string) => (d: LifeSyncData): LifeSyncData => ({
    ...d,
    subTasks: d.subTasks.map((t, j) => (j === i ? { ...t, title } : t)),
  });

  /** 雲端可以切成沒網路的裝置 */
  function switchableDevice(fake: FakeDesktop) {
    let transport: NodeSyncTransport | null = null;
    const dev = makeDevice(fake, {
      createTransport: (connection) => (transport = createNodeSyncTransport(connection)),
    });
    return {
      ...dev,
      setOffline(value: boolean) {
        if (!transport) throw new Error('transport not created yet');
        transport.offline = value;
      },
    };
  }

  it('沒網路時讀回存檔點：擋下、資料不變、不拍快照；連上後再讀回，兩台都回到存檔點的內容', async () => {
    const a = switchableDevice(fakeDesktop({ disk: smallData(30) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    await edit(a, renameTask(0, 'v1'));
    expectSynced(await a.sync.syncNow());
    const created = await a.sync.createSavepoint({ name: 'S' });
    expect(created?.status).toBe('created');
    const b = switchableDevice(fakeDesktop());
    await b.sync.load();
    expectSynced(await b.sync.syncNow());
    await edit(b, renameTask(0, 'v2'));
    expectSynced(await b.sync.syncNow());

    // B 讀回 A 建的存檔點（只在雲端，要下載）：連不上時也是同一句白話的說明，不是技術錯誤
    const remotePoint = (await b.sync.listRestorePoints())!.points.find((p) => p.type === 'savepoint' && p.kind === 'manual')!;
    b.setOffline(true);
    const refusedOnB = await b.sync.restorePoint(remotePoint);
    expect(refusedOnB).toEqual({ ok: false, error: RESTORE_NEEDS_SYNC_MESSAGE, code: RESTORE_NEEDS_SYNC });
    expect(b.fake.calls).not.toContain('snapshot:before-savepoint-restore');
    b.setOffline(false);

    const point = (await a.sync.listRestorePoints())!.points.find((p) => p.type === 'savepoint' && p.kind === 'manual')!;
    a.setOffline(true);
    const before = a.sync.currentData();
    const refused = await a.sync.restorePoint(point);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.code).toBe(RESTORE_NEEDS_SYNC);
    expect(!refused.ok && refused.error).toBe(RESTORE_NEEDS_SYNC_MESSAGE);
    expect(a.sync.currentData()).toBe(before);
    expect(a.fake.calls).not.toContain('snapshot:before-savepoint-restore');
    // 完整備份、匯入、舊的雲端備份走的 beginWholeRestore 也一樣擋下
    const begun = await a.sync.beginWholeRestore('before-json-import');
    expect(begun).toEqual({ ok: false, error: RESTORE_NEEDS_SYNC_MESSAGE, code: RESTORE_NEEDS_SYNC });
    expect(a.fake.calls).not.toContain('snapshot:before-json-import');

    a.setOffline(false);
    const restored = await a.sync.restorePoint(point);
    expect(restored.ok, JSON.stringify(restored)).toBe(true);
    expect(titleOf(a.sync.currentData(), 0)).toBe('v1');
    expectSynced(await b.sync.syncNow());
    expect(titleOf(b.sync.currentData(), 0)).toBe('v1');
    expectSynced(await a.sync.syncNow());
    expect(titleOf(a.sync.currentData(), 0)).toBe('v1');
  }, T);

  it('還原前那次同步之後，另一台才上傳的修改、刪除：還原照樣贏（每筆都重新蓋戳記、蓋復活戳記）；另一台沒見過的新紀錄留著', async () => {
    let a: ReturnType<typeof makeDevice> | null = null;
    let b: ReturnType<typeof makeDevice> | null = null;
    let windowDone = false;
    // A 上傳「還原前」自動存檔點的時候（還原前的同步已經做完），B 剛好改了、刪了、新增了東西並上傳
    const wrapping = (connection: Parameters<NonNullable<DesktopSyncDeps['createTransport']>>[0]): SyncTransport => {
      const inner = createNodeSyncTransport(connection);
      return {
        ...inner,
        put: async (p, bytes) => {
          const r = await inner.put(p, bytes);
          if (!windowDone && p.includes('/savepoints/') && p.includes('.auto')) {
            windowDone = true;
            await edit(b!, renameTask(1, 'window-edit'));
            await edit(b!, (d) => ({ ...d, notes: d.notes.filter((n) => n.id !== noteId) }));
            await edit(b!, addNote('note-b-window', 'B 在空檔新增的'));
            expectSynced(await b!.sync.syncNow());
          }
          return r;
        },
      };
    };
    a = makeDevice(fakeDesktop({ disk: smallData(31) as unknown as Record<string, unknown> }), { createTransport: wrapping });
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const noteId = a.sync.currentData()!.notes[0].id;
    const created = await a.sync.createSavepoint({ name: 'S' });
    expect(created?.status).toBe('created');
    const originalTitle1 = titleOf(a.sync.currentData(), 1);
    b = makeDevice(fakeDesktop());
    await b.sync.load();
    expectSynced(await b.sync.syncNow());

    const point = (await a.sync.listRestorePoints())!.points.find((p) => p.type === 'savepoint' && p.kind === 'manual')!;
    const restored = await a.sync.restorePoint(point);
    expect(restored.ok, JSON.stringify(restored)).toBe(true);
    expect(windowDone).toBe(true);
    expectSynced(await b.sync.syncNow());
    expectSynced(await a.sync.syncNow());
    for (const dev of [a, b]) {
      const d = dev.sync.currentData()!;
      expect(titleOf(d, 1)).toBe(originalTitle1);
      expect(hasNote(d, noteId)).toBe(true);
      expect(hasNote(d, 'note-b-window')).toBe(true);
    }
    expect(syncContentOf(a.sync.currentData()!)).toEqual(syncContentOf(b.sync.currentData()!));
  }, T);
});

// ── 載入最近備份 ──

/** 舊版程式（不認得 _sync）改資料檔：_sync 原封不動；回傳改完的資料檔（今天第一次存檔前的這份，就是之後的每日備份） */
function oldAppEdit(fake: FakeDesktop, fn: (d: LifeSyncData) => LifeSyncData): Record<string, unknown> {
  const before = structuredClone(fake.disk!) as unknown as LifeSyncData & Record<string, unknown>;
  fake.disk = { ...(fn(before) as unknown as Record<string, unknown>), [SYNC_META_KEY]: before[SYNC_META_KEY] };
  return structuredClone(fake.disk);
}

/** 資料檔壞掉：讀檔失敗 */
function corrupt(fake: FakeDesktop) {
  fake.disk = null;
  fake.api.getData = async () => ({ status: 'error', code: 'PARSE_ERROR', error: '資料檔壞了（測試）' });
}

/** 主程序的「載入最近備份」（electron/main.ts）：備份換成資料檔、換裝置代號，回傳讀到的內容 */
async function mainRestoresBackup(fake: FakeDesktop, backup: Record<string, unknown>): Promise<AppLoadResult> {
  fake.disk = structuredClone(backup);
  await fake.api.syncIdentityRotate();
  return { ok: true, data: normalizeData(structuredClone(backup)), secretsUnavailable: [] };
}

/** 讀檔失敗的畫面上按「載入最近備份」：同一個控制器先讀檔失敗，再用主程序還原的結果開檔、存檔、同步 */
async function restoreOnLoadErrorScreen(fake: FakeDesktop, backup: Record<string, unknown>, answer = true) {
  corrupt(fake);
  const dev = makeDevice(fake);
  expect((await dev.sync.load()).result.ok).toBe(false);
  let asked = 0;
  const loaded = await dev.sync.restoreFromBackup(await mainRestoresBackup(fake, backup), {
    confirmWholeRestore: () => {
      asked += 1;
      // 問的時候還沒開始同步
      expect(dev.sync.getStatus().syncing).toBe(false);
      return answer;
    },
  });
  expect(loaded.result.ok).toBe(true);
  if (loaded.needsSave) await dev.sync.save(dev.sync.currentData()!);
  return { dev, loaded, asked };
}

const ticketsOf = (d: unknown) => (d as LifeSyncData).lotteryTickets;
/** 資料檔裡抽卡券計數器各裝置的累計（不是 0 的） */
const ticketCells = (disk: Record<string, unknown> | null) => {
  const counters = (disk?.[SYNC_META_KEY] as SyncMetaLocal | undefined)?.counters ?? {};
  const cells = counters['@settings.lotteryTickets']?.c ?? {};
  return Object.values(cells).map((c) => c[0]).filter((v) => v !== 0);
};

describe('載入最近備份（A55、A56、S2-11）', () => {
  it('備份換上之後身分檔寫不進新代號：開檔失敗是身分檔的錯，不存檔、不再提供從備份載入', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData() as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const backup = structuredClone(a.fake.disk!);
    corrupt(a.fake);
    const dev = makeDevice(a.fake);
    expect((await dev.sync.load()).result.ok).toBe(false);
    const restored = await mainRestoresBackup(a.fake, backup);
    a.fake.api.syncIdentityRotate = async () => ({ ok: false, code: 'IDENTITY_ERROR', error: 'EPERM（測試）' });
    const saves = a.fake.calls.filter((c) => c === 'saveData').length;
    const loaded = await dev.sync.restoreFromBackup(restored, { confirmWholeRestore: () => true });
    expect(loaded.result.ok === false && loaded.result.code).toBe(SYNC_IDENTITY_ERROR_CODE);
    expect(a.fake.calls.filter((c) => c === 'saveData').length).toBe(saves);
    expect(dev.sync.currentData()).toBeNull();
    expect(loaded.result.ok === false && describeLoadError(loaded.result).insteadOfBackup).toEqual(expect.any(String));
  }, T);

  it('身分檔的 lastCommittedClock 交給開檔：時鐘不會比以前寫過的舊；寫入成功後記下新的', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(24) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const parts = parseHlc((a.fake.disk![SYNC_META_KEY] as SyncMetaLocal).clock)!;
    const ahead = formatHlc({ ...parts, ms: parts.ms + 100 * 24 * 3600_000 });
    a.fake.identity = { ...a.fake.identity, lastCommittedClock: ahead };
    const again = makeDevice(a.fake);
    await again.sync.load();
    await edit(again, renameFirstTask('時鐘從身分檔記的接著走'));
    const written = (again.fake.disk![SYNC_META_KEY] as SyncMetaLocal).clock;
    expect(compareHlc(written, ahead)).toBeGreaterThan(0);
    expect(again.fake.identity.lastCommittedClock).toBe(written);
  }, T);

  it('舊版程式扣的券已經同步出去，之後資料檔壞掉、載入含那次修改的備份：不會再扣一次；別台比備份新的修改也還在', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(20) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const b = makeDevice(fakeDesktop());
    await b.sync.load();
    expectSynced(await b.sync.syncNow());
    const start = ticketsOf(a.sync.currentData());
    const oldId = a.fake.identity.deviceId;

    // 舊版程式扣了 3 張；新版開檔補蓋戳記、存檔（存檔前的資料檔進了每日備份）、同步出去
    const backup = oldAppEdit(a.fake, (d) => ({ ...d, lotteryTickets: d.lotteryTickets - 3 }));
    const reopened = makeDevice(a.fake);
    const first = await reopened.sync.load();
    expect(first.needsSave).toBe(true);
    await reopened.sync.save(reopened.sync.currentData()!);
    expectSynced(await reopened.sync.syncNow());
    expectSynced(await b.sync.syncNow());
    expect(ticketsOf(b.sync.currentData())).toBe(start - 3);
    // 另一台在那之後的修改
    await edit(b, addNote('note-b-after-backup', '備份之後別台寫的'));
    expectSynced(await b.sync.syncNow());

    const { dev, loaded } = await restoreOnLoadErrorScreen(a.fake, backup);
    expect(loaded.backupPlan).toBe('trackedOnly');
    expect(dev.fake.identity.deviceId).not.toBe(oldId);
    expectSynced(await dev.sync.syncNow());
    expect(ticketsOf(dev.sync.currentData())).toBe(start - 3);
    expect(hasNote(dev.sync.currentData(), 'note-b-after-backup')).toBe(true);
    // 帳本只有一筆 -3（舊代號那格），新代號沒有再扣
    expect(ticketCells(dev.fake.disk)).toEqual([-3]);
    const meta = dev.fake.disk![SYNC_META_KEY] as SyncMetaLocal;
    expect(meta.deviceId).toBe(dev.fake.identity.deviceId);
    expect(meta.retired).toContain(oldId);
    expectSynced(await b.sync.syncNow());
    expect(ticketsOf(b.sync.currentData())).toBe(start - 3);
  }, T);

  it('舊版程式扣的券還沒同步出去就壞了：載入備份照原樣開，用新代號扣（只扣一次，不會不見）', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(21) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const b = makeDevice(fakeDesktop());
    await b.sync.load();
    expectSynced(await b.sync.syncNow());
    const start = ticketsOf(a.sync.currentData());

    const backup = oldAppEdit(a.fake, (d) => ({ ...d, lotteryTickets: d.lotteryTickets - 3 }));
    const reopened = makeDevice(a.fake);
    await reopened.sync.load();
    await reopened.sync.save(reopened.sync.currentData()!);
    // 沒有同步就壞了

    const { dev, loaded } = await restoreOnLoadErrorScreen(a.fake, backup);
    expect(loaded.backupPlan).toBe('asIs');
    expectSynced(await dev.sync.syncNow());
    expect(ticketsOf(dev.sync.currentData())).toBe(start - 3);
    expect(ticketCells(dev.fake.disk)).toEqual([-3]);
    expectSynced(await b.sync.syncNow());
    expect(ticketsOf(b.sync.currentData())).toBe(start - 3);
  }, T);

  it('一般的備份（沒有舊版改過的地方）：原樣開、換代號、同步；比備份新的修改（這台同步過的、別台的）都合併回來', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(22) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const b = makeDevice(fakeDesktop());
    await b.sync.load();
    expectSynced(await b.sync.syncNow());
    const backup = structuredClone(a.fake.disk!);
    await edit(a, addNote('note-a-after-backup', '備份之後這台寫的'));
    expectSynced(await a.sync.syncNow());
    await edit(b, addNote('note-b-after-backup', '備份之後別台寫的'));
    expectSynced(await b.sync.syncNow());

    const { dev, loaded, asked } = await restoreOnLoadErrorScreen(a.fake, backup);
    expect(asked).toBe(0);
    expect(loaded.backupPlan).toBe('asIs');
    expect(dev.fake.calls.filter((c) => c.startsWith('rotate:')).length).toBeGreaterThanOrEqual(2);
    expectSynced(await dev.sync.syncNow());
    expect(hasNote(dev.sync.currentData(), 'note-a-after-backup')).toBe(true);
    expect(hasNote(dev.sync.currentData(), 'note-b-after-backup')).toBe(true);
    expectSynced(await b.sync.syncNow());
    expect(hasNote(b.sync.currentData(), 'note-b-after-backup')).toBe(true);
  }, T);

  it('轉換前的舊備份（沒有 _sync）：同步時先加入雲端那組（拍快照），再整份還原成備份的內容（再拍一次快照），兩台都回到那份', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(23) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const b = makeDevice(fakeDesktop());
    await b.sync.load();
    expectSynced(await b.sync.syncNow());
    await edit(b, addNote('note-b-cloud-only', '只在雲端的筆記'));
    expectSynced(await b.sync.syncNow());
    const oldBackup = { ...smallData(23), lotteryTickets: 42 } as unknown as Record<string, unknown>;
    oldBackup.notes = [...(oldBackup.notes as LifeSyncData['notes']), { id: 'note-only-in-old-backup', title: '舊備份裡的', content: '舊備份裡的內容', createdAt: '2026-01-01T00:00:00.000Z' }];

    const { dev, loaded, asked } = await restoreOnLoadErrorScreen(a.fake, oldBackup);
    expect(asked).toBe(1);
    expect(loaded.backupPlan).toBe('joinThenRestore');
    expect(dev.sync.getStatus().mode).toBe('unconverted');
    expectSynced(await dev.sync.syncNow());
    const calls = dev.fake.calls;
    expect(calls.indexOf('snapshot:before-sync-join')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('snapshot:before-backup-restore')).toBeGreaterThan(calls.indexOf('snapshot:before-sync-join'));
    expect(dev.sync.getStatus().mode).toBe('active');
    expect(ticketsOf(dev.sync.currentData())).toBe(42);
    expect(hasNote(dev.sync.currentData(), 'note-only-in-old-backup')).toBe(true);
    expect(hasNote(dev.sync.currentData(), 'note-b-cloud-only')).toBe(false);
    expect(ticketsOf(dev.fake.disk)).toBe(42);
    expectSynced(await b.sync.syncNow());
    expect(ticketsOf(b.sync.currentData())).toBe(42);
    expect(hasNote(b.sync.currentData(), 'note-only-in-old-backup')).toBe(true);
    // 只還原一次
    expectSynced(await dev.sync.syncNow());
    expect(dev.fake.calls.filter((c) => c === 'snapshot:before-backup-restore').length).toBe(1);
  }, T);

  it('轉換前的舊備份，用戶按「取消」：不讓兩台回到備份，這台只加入雲端那組；另一台的修改都還在', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(26) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const b = makeDevice(fakeDesktop());
    await b.sync.load();
    expectSynced(await b.sync.syncNow());
    await edit(b, addNote('note-b-cloud-only', '只在雲端的筆記'));
    expectSynced(await b.sync.syncNow());
    const bTickets = ticketsOf(b.sync.currentData());
    const oldBackup = { ...smallData(26), lotteryTickets: 42 } as unknown as Record<string, unknown>;

    const { dev, loaded, asked } = await restoreOnLoadErrorScreen(a.fake, oldBackup, false);
    expect(asked).toBe(1);
    expect(loaded.backupPlan).toBe('joinOnly');
    expectSynced(await dev.sync.syncNow());
    expect(dev.fake.calls).toContain('snapshot:before-sync-join');
    expect(dev.fake.calls).not.toContain('snapshot:before-backup-restore');
    expect(hasNote(dev.sync.currentData(), 'note-b-cloud-only')).toBe(true);
    expect(ticketsOf(dev.sync.currentData())).toBe(bTickets);
    expectSynced(await dev.sync.syncNow());
    expectSynced(await b.sync.syncNow());
    expect(hasNote(b.sync.currentData(), 'note-b-cloud-only')).toBe(true);
    expect(ticketsOf(b.sync.currentData())).toBe(bTickets);
  }, T);

  it('看雲端等太久：當成連不上，照原樣開', async () => {    const a = makeDevice(fakeDesktop({ disk: smallData(25) as unknown as Record<string, unknown> }));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const backup = oldAppEdit(a.fake, (d) => ({ ...d, lotteryTickets: d.lotteryTickets - 3 }));
    corrupt(a.fake);
    const hanging: SyncTransport = new Proxy({} as SyncTransport, { get: () => () => new Promise(() => {}) });
    const dev = makeDevice(a.fake, { createTransport: () => hanging, backupCheckMs: 50 });
    await dev.sync.load();
    const loaded = await dev.sync.restoreFromBackup(await mainRestoresBackup(a.fake, backup), { confirmWholeRestore: () => true });
    expect(loaded.result.ok).toBe(true);
    expect(loaded.backupPlan).toBe('asIs');
  }, T);
});

// ── 手機用的選項（第 2 階段計畫 D4、D5）：不給時和上面一樣是電腦版的行為 ──

/** 寫雲端的請求（建資料夾、上傳、複製、搬移、刪除） */
const cloudWrites = (t: NodeSyncTransport | null) => (t?.log ?? []).filter((r) => r.op !== 'list' && r.op !== 'stat' && r.op !== 'get');

/** 像手機那樣設定的控制器：只加入、不碰舊的整份雲端備份、不改 window.close；記下建立的雲端連線 */
function phoneLikeDevice(fake: FakeDesktop, deps: Partial<DesktopSyncDeps> = {}) {
  const transports: NodeSyncTransport[] = [];
  const dev = makeDevice(fake, {
    allowConvert: false,
    legacyRestore: false,
    closeTarget: null,
    createTransport: (connection) => {
      const t = createNodeSyncTransport(connection);
      transports.push(t);
      return t;
    },
    ...deps,
  });
  return { ...dev, transports, transport: () => transports.at(-1) ?? null };
}

const waitFor = async (check: () => boolean, ms = 10_000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('手機用的選項：allowConvert、legacyRestore、reconfigure、進背景時的同步', () => {
  it('allowConvert: false：雲端是空的時擋下 cloudEmpty、雲端什麼都不寫；電腦開始新同步後，手機加入（先拍快照）、兩邊互相看得到', async () => {
    const phone = phoneLikeDevice(fakeDesktop({ disk: smallData(40) as unknown as Record<string, unknown> }));
    await phone.sync.load();
    const blocked = await phone.sync.syncNow();
    expect(blocked).toMatchObject({ status: 'blocked', reason: 'cloudEmpty' });
    expect(describeSyncOutcome(blocked!)).toEqual({ tone: 'warning', text: CLOUD_EMPTY_TEXT });
    expect(CLOUD_EMPTY_TEXT).toContain('立即同步');
    expect(cloudWrites(phone.transport())).toEqual([]);
    expect(fs.existsSync(path.join(server.davDir, 'LifeSync'))).toBe(false);
    expect(phone.sync.getStatus().mode).toBe('unconverted');
    expect(phone.fake.disk?.[SYNC_META_KEY]).toBeUndefined();
    expect(phone.fake.calls.some((c) => c.startsWith('snapshot:'))).toBe(false);
    // 30 秒沒動、還原清單也一樣不寫雲端
    expect(await phone.sync.listRestorePoints()).toMatchObject({ points: [] });
    expect(cloudWrites(phone.transport())).toEqual([]);

    const desktop = makeDevice(fakeDesktop({ disk: smallData(41) as unknown as Record<string, unknown> }));
    await desktop.sync.load();
    expect(expectSynced(await desktop.sync.syncNow()).started).toBe('convert');

    const joined = expectSynced(await phone.sync.syncNow());
    expect(joined.started).toBe('join');
    expect(phone.fake.calls).toContain('snapshot:before-sync-join');
    expect(phone.sync.getStatus().mode).toBe('active');
    expect(syncContentOf(phone.sync.currentData()!)).toEqual(syncContentOf(desktop.sync.currentData()!));

    await edit(phone, addNote('note-phone', '手機的筆記'));
    expectSynced(await phone.sync.syncNow());
    expectSynced(await desktop.sync.syncNow());
    expect(hasNote(desktop.sync.currentData(), 'note-phone')).toBe(true);
  }, T);

  it('allowConvert: false，載入轉換前的舊備份（沒有 _sync）、雲端是空的：擋下 cloudEmpty；電腦開始新同步後才加入、再整份還原成備份', async () => {
    const fake = fakeDesktop({ disk: smallData(42) as unknown as Record<string, unknown> });
    corrupt(fake);
    const phone = phoneLikeDevice(fake);
    expect((await phone.sync.load()).result.ok).toBe(false);
    const oldBackup = { ...smallData(42), lotteryTickets: 42 } as unknown as Record<string, unknown>;
    const loaded = await phone.sync.restoreFromBackup(await mainRestoresBackup(fake, oldBackup), { confirmWholeRestore: () => true });
    expect(loaded.backupPlan).toBe('joinThenRestore');
    expect(await phone.sync.syncNow()).toMatchObject({ status: 'blocked', reason: 'cloudEmpty' });
    expect(cloudWrites(phone.transport())).toEqual([]);
    expect(fake.calls.some((c) => c.startsWith('snapshot:'))).toBe(false);

    const desktop = makeDevice(fakeDesktop({ disk: smallData(43) as unknown as Record<string, unknown> }));
    await desktop.sync.load();
    expectSynced(await desktop.sync.syncNow());
    expectSynced(await phone.sync.syncNow());
    expect(fake.calls.indexOf('snapshot:before-backup-restore')).toBeGreaterThan(fake.calls.indexOf('snapshot:before-sync-join'));
    expect(ticketsOf(phone.sync.currentData())).toBe(42);
    expectSynced(await desktop.sync.syncNow());
    expect(ticketsOf(desktop.sync.currentData())).toBe(42);
  }, T);

  it('legacyRestore: false：還原清單不列舊的整份雲端備份，也從來不呼叫 cloudDownload；預設照樣列出', async () => {
    const withLegacyConfig = {
      ...smallData(44),
      cloudConfig: { type: 'webdav', url: 'https://example.invalid/dav', username: 'someone', password: 'fake-password', masterPassword: 'fake-master' },
    } as unknown as Record<string, unknown>;
    let downloads = 0;
    const desktopFake = fakeDesktop({ disk: withLegacyConfig });
    const desktop = makeDevice(desktopFake);
    await desktop.sync.load();
    expectSynced(await desktop.sync.syncNow());
    expect((await desktop.sync.listRestorePoints())!.points.some((p) => p.type === 'legacy')).toBe(true);

    const phoneFake = fakeDesktop({ disk: withLegacyConfig });
    phoneFake.api.cloudDownload = async () => {
      downloads += 1;
      return { success: false, error: 'must not be called' };
    };
    const phone = phoneLikeDevice(phoneFake);
    await phone.sync.load();
    expectSynced(await phone.sync.syncNow());
    const list = await phone.sync.listRestorePoints();
    expect(list?.cloudAvailable).toBe(true);
    expect(list!.points.some((p) => p.type === 'legacy')).toBe(false);
    expect(downloads).toBe(0);
  }, T);

  it('reconfigure()：丟掉記住的引擎，下一次同步重新讀雲端設定、建新的連線', async () => {
    const fake = fakeDesktop({ disk: smallData(45) as unknown as Record<string, unknown> });
    let configReads = 0;
    const original = fake.api.syncTestConfigGet;
    fake.api.syncTestConfigGet = async () => {
      configReads += 1;
      return original();
    };
    const dev = phoneLikeDevice(fake, { allowConvert: true });
    await dev.sync.load();
    expectSynced(await dev.sync.syncNow());
    expectSynced(await dev.sync.syncNow());
    expect(configReads).toBe(1);
    expect(dev.transports).toHaveLength(1);

    dev.sync.reconfigure();
    expectSynced(await dev.sync.syncNow());
    expect(configReads).toBe(2);
    expect(dev.transports).toHaveLength(2);
    expect(dev.transports[1].counts.list).toBeGreaterThan(0);
    // 設定讀不到時：照樣回 null 並顯示原因，設定好了再 reconfigure 就能同步
    dev.sync.reconfigure();
    fake.api.syncTestConfigGet = async () => ({ ok: false, code: 'BAD_TEST_CONFIG', error: '還沒填雲端設定（測試）' });
    expect(await dev.sync.syncNow()).toBeNull();
    expect(dev.sync.getStatus().configError).toBe('還沒填雲端設定（測試）');
    fake.api.syncTestConfigGet = original;
    dev.sync.reconfigure();
    expectSynced(await dev.sync.syncNow());
    expect(dev.sync.getStatus().configError).toBeNull();
  }, T);

  it('進背景時（手機把 App 的 pause 接到 onSyncBeforeClose）：存好、同步，只回報 syncCloseReady，不會關掉或改道任何東西', async () => {
    const desktop = makeDevice(fakeDesktop({ disk: smallData(46) as unknown as Record<string, unknown> }));
    await desktop.sync.load();
    expectSynced(await desktop.sync.syncNow());

    const fake = fakeDesktop({ disk: smallData(47) as unknown as Record<string, unknown> });
    fake.api.syncRequestClose = async () => {
      throw new Error('the phone never asks to close');
    };
    const phone = phoneLikeDevice(fake);
    await phone.sync.load();
    phone.sync.start();
    await waitFor(() => phone.sync.getStatus().mode === 'active' && !phone.sync.getStatus().syncing);

    // 改了還沒存（0.5 秒的延遲還沒到）就切到背景，之後又切到背景一次
    phone.sync.apply(addNote('note-before-background', '切到背景前寫的'));
    fake.close!();
    await waitFor(() => fake.calls.filter((c) => c === 'closeReady').length === 1);
    expect(hasNote(fake.disk as unknown as LifeSyncData, 'note-before-background')).toBe(true);
    phone.sync.apply(addNote('note-second-background', '第二次切到背景前寫的'));
    fake.close!();
    await waitFor(() => fake.calls.filter((c) => c === 'closeReady').length === 2);
    await waitFor(() => !phone.sync.getStatus().syncing);
    expect(fake.calls).not.toContain('requestClose');
    expect(phone.sync.getStatus().lastOutcome?.status).toBe('synced');

    expectSynced(await desktop.sync.syncNow());
    expect(hasNote(desktop.sync.currentData(), 'note-before-background')).toBe(true);
    expect(hasNote(desktop.sync.currentData(), 'note-second-background')).toBe(true);
  }, T);
});

// ── getDesktopSync：電腦版永遠不載入手機版的檔 ──

describe('getDesktopSync：Android App 才載入 phoneSync.ts', () => {
  afterEach(() => {
    vi.doUnmock('../src/platform/phoneSync.ts');
    vi.doUnmock('../src/platform/detect.ts');
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** 換一份全新的 desktopSync.ts（getDesktopSync 記住的結果清掉）；記下 phoneSync.ts 有沒有被載入 */
  async function freshModule(phoneResult: unknown = null) {
    vi.resetModules();
    const loaded = { phoneModule: false, created: 0 };
    vi.doMock('../src/platform/phoneSync.ts', () => {
      loaded.phoneModule = true;
      return {
        createPhoneSync: async () => {
          loaded.created += 1;
          return phoneResult;
        },
      };
    });
    const mod = await import('../src/platform/desktopSync.ts');
    return { mod, loaded };
  }

  it('電腦版、新同步沒開（NEW_SYNC_DISABLED）：null，而且從來不載入 phoneSync.ts', async () => {
    const calls: string[] = [];
    vi.stubGlobal('window', {
      electronAPI: {
        syncIdentityGet: async () => {
          calls.push('syncIdentityGet');
          return { ok: false, code: 'NEW_SYNC_DISABLED', error: '新同步沒有打開' };
        },
      },
    });
    const { mod, loaded } = await freshModule();
    expect(await mod.getDesktopSync()).toBeNull();
    expect(await mod.getDesktopSync()).toBeNull();
    expect(calls).toEqual(['syncIdentityGet']);
    expect(loaded.phoneModule).toBe(false);
  });

  it('瀏覽器模式（沒有 electronAPI、不是 App）：null，也不載入 phoneSync.ts', async () => {
    const { mod, loaded } = await freshModule();
    expect(await mod.getDesktopSync()).toBeNull();
    expect(loaded.phoneModule).toBe(false);
  });

  it('Android App：載入 phoneSync.ts、用 createPhoneSync() 建（只建一次）', async () => {
    vi.doMock('../src/platform/detect.ts', () => ({ detectPlatform: () => 'capacitor' }));
    const controller = { fake: 'phone controller' };
    const { mod, loaded } = await freshModule(controller);
    expect(await mod.getDesktopSync()).toBe(controller);
    expect(await mod.getDesktopSync()).toBe(controller);
    expect(loaded.phoneModule).toBe(true);
    expect(loaded.created).toBe(1);
  });

  it('Android App：連 phoneSync.ts 都載入不了時當成沒有控制器（null），畫面不會卡在讀取中', async () => {
    vi.resetModules();
    vi.doMock('../src/platform/detect.ts', () => ({ detectPlatform: () => 'capacitor' }));
    vi.doMock('../src/platform/phoneSync.ts', () => {
      throw new Error('chunk failed to load (test)');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const mod = await import('../src/platform/desktopSync.ts');
    expect(await mod.getDesktopSync()).toBeNull();
    errors.mockRestore();
  });

  it('createPhoneSync() 絕不丟錯（第 2 階段計畫修訂 B3）：沒有 Android 外掛時照樣建好控制器，讀檔回報失敗而不是卡住', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sync = await createPhoneSync();
    expect(sync).not.toBeNull();
    const loaded = await sync!.load();
    expect(loaded.result.ok).toBe(false);
    expect(sync!.getStatus().mode).toBe('unavailable');
    errors.mockRestore();
  });
});

describe('給圖庫同步的雲端存取（getCloudAccess，第 5 階段 D1）', () => {
  it('和同步引擎用同一個 transport、同一個主密碼；reconfigure 後換新的；只是拿東西，不連雲端', async () => {
    const made: NodeSyncTransport[] = [];
    const a = makeDevice(fakeDesktop({ disk: smallData(1) as unknown as Record<string, unknown> }), {
      createTransport: (connection) => {
        const t = createNodeSyncTransport(connection);
        made.push(t);
        return t;
      },
    });
    await a.sync.load();
    const access = await a.sync.getCloudAccess();
    expect(access?.connection).toEqual({ url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD });
    expect(access?.masterPassword).toBe(MASTER);
    expect(made).toHaveLength(1);
    expect(access?.transport).toBe(made[0]);
    expect(made[0].log).toEqual([]);
    expectSynced(await a.sync.syncNow());
    expect(made).toHaveLength(1);
    expect((await a.sync.getCloudAccess())?.transport).toBe(made[0]);

    a.sync.reconfigure();
    const next = await a.sync.getCloudAccess();
    expect(made).toHaveLength(2);
    expect(next?.transport).toBe(made[1]);
  });

  it('沒有主密碼、或讀不到雲端設定時是 null', async () => {
    const fake = fakeDesktop();
    fake.api.syncTestConfigGet = async () => ({ ok: true, config: { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: '' } });
    expect(await makeDevice(fake).sync.getCloudAccess()).toBeNull();
    const broken = fakeDesktop();
    broken.api.syncTestConfigGet = async () => ({ ok: false, code: 'BAD_TEST_CONFIG', error: '假的設定錯誤' });
    expect(await makeDevice(broken).sync.getCloudAccess()).toBeNull();
  });

  it('真的控制器接上圖庫同步：資料同步成功後跑一輪，把資料用到的圖片傳上雲端', async () => {
    const a = makeDevice(fakeDesktop({ disk: smallData(1) as unknown as Record<string, unknown> }));
    await a.sync.load();
    await edit(a, (d) => ({
      ...d,
      lotteryPrizes: { ...d.lotteryPrizes, N: [...d.lotteryPrizes.N, { id: 'img-1', type: 'image', content: 'gallery\\photo.png' } as LotteryPrize] },
    }));
    const port = createFakeGalleryPort({ files: { 'photo.png': new Uint8Array(123) } });
    const gallery = createGallerySync({ controller: a.sync, port });
    gallery.attachToController();
    expectSynced(await a.sync.syncNow());
    await vi.waitFor(() => expect(gallery.getStatus().lastPassAt).not.toBeNull());
    await gallery.settled();
    expect(fs.statSync(path.join(server.davDir, 'LifeSync', 'gallery', 'photo.png.e2ee')).size).toBe(167);
    expect(gallery.getStatus()).toMatchObject({ state: 'idle', pendingUploads: 0, lastError: null });
    gallery.dispose();
  });
});
