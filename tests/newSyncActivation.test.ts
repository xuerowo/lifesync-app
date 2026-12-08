// 第 6 階段 WP2：電腦版用自己的雲端設定打開新同步（configSource 'user'）時的控制器（src/platform/desktopSync.ts）
// 和啟用步驟（src/platform/newSyncActivation.ts）、desktopUser 的文字（src/domain/newSyncText.ts）。
// 對本機假雲端（scripts/mock-webdav.ts），經過電腦版主程序真正用的 performSyncDav（tests/syncNodeTransport.ts）。
// 主程序和資料檔用記憶體裡的假的代替；內容都是編的測試資料。
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockRequestEntry, MockWebDavOptions, MockWebDavServer } from '../scripts/mock-webdav.ts';
import {
  ACTIVATION_SAVEPOINT_DISPLAY_NAME,
  ACTIVATION_SAVEPOINT_STORED_NAME,
  CLOUD_EMPTY_TEXT,
  DESKTOP_USER_OLD_BACKUP_WHOLE_RESTORE_CONFIRM,
  DESKTOP_USER_WHOLE_RESTORE_SYNC_NOTE,
  DESKTOP_USER_WRONG_PASSWORD_TEXT,
  OLD_BACKUP_WHOLE_RESTORE_CONFIRM,
  PHONE_OLD_BACKUP_WHOLE_RESTORE_CONFIRM,
  PROBE_REDIRECT_TEXT,
  activationSavepointText,
  describeBlockReason,
  describeNotice,
  describeSyncMode,
  describeSyncOutcome,
  desktopUserConfigMissingText,
  savepointDisplayName,
  galleryProbeText,
  joinedText,
  legacyCopyProgressText,
  legacyCopyResultText,
  oldBackupWholeRestoreConfirm,
  restoredText,
  WHOLE_RESTORE_SYNC_NOTE,
  withWholeRestoreSyncNote,
} from '../src/domain/newSyncText.ts';
import { galleryCopyRecordText } from '../src/domain/newSyncEnableText.ts';
import type { RestorePoint } from '../src/sync/savepoints.ts';
import { createDesktopSync, detectDesktopSync, pickConfigSource } from '../src/platform/desktopSync.ts';
import type { DesktopSync, DesktopSyncApi, DesktopSyncDeps } from '../src/platform/desktopSync.ts';
import type { GalleryProbeResult, LegacyCopyResult } from '../src/platform/legacyGalleryCopy.ts';
import {
  ACTIVATION_SAVEPOINT_NAME,
  classifyGalleryProbe,
  classifyProbe,
  cloudTransportChanged,
  createActivationSavepoint,
  createMemoryActivationStore,
  galleryCopyNeedsDecision,
  keepLegacyCopiesSeparately,
  PROBE_RESET_DETAIL,
  isProbeBlock,
  isProbeReset,
  nextActivationStep,
  runGalleryProbe,
  runLegacyGalleryCopy,
} from '../src/platform/newSyncActivation.ts';
import type { ActivationStep } from '../src/platform/newSyncActivation.ts';
import type { SyncTransport } from '../src/platform/syncTransport.ts';
import { createDefaultData, normalizeData } from '../src/shared/defaultData.ts';
import { activationTargetOf } from '../src/shared/newSyncSetting.ts';
import type { ActivationRecord } from '../src/shared/newSyncSetting.ts';
import type { SyncDavConnection } from '../src/shared/syncDav.ts';
import type { SyncDeviceIdentity } from '../src/shared/syncIdentity.ts';
import type { ProbeResult, SyncOutcome } from '../src/sync/engine.ts';
import { SYNC_META_KEY } from '../src/sync/format.ts';
import { newDeviceId } from '../src/sync/model.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { encryptData } from '../src/utils/crypto.ts';
import { smallData } from './syncFixtures.ts';
import { createNodeSyncTransport } from './syncNodeTransport.ts';

const T = 60_000;
const MASTER = 'test-master-password-for-activation';

let tmpRoot: string;
beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-activation-'));
});
afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface TestServer {
  server: MockWebDavServer;
  entries: MockRequestEntry[];
}
const servers: TestServer[] = [];

async function startServer(options: Partial<MockWebDavOptions> = {}): Promise<TestServer> {
  const entries: MockRequestEntry[] = [];
  const server = await startMockWebDav({ root: fs.mkdtempSync(path.join(tmpRoot, 's-')), port: 0, onRequest: (e) => entries.push(e), ...options });
  const s = { server, entries };
  servers.push(s);
  return s;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    // 根目錄（舊的整份備份、舊圖庫）只准讀：這裡的步驟從來不寫、不刪 /LifeSync/ 以外的東西
    for (const e of s.entries) {
      if (['PUT', 'DELETE', 'MKCOL', 'MOVE'].includes(e.method)) expect(e.path.startsWith('/LifeSync'), `${e.method} ${e.path}`).toBe(true);
      if (e.destination) expect(e.destination.startsWith('/LifeSync/'), `${e.method} ${e.path} -> ${e.destination}`).toBe(true);
    }
    await s.server.close();
  }
});

/** 資料的上傳：探測檔以外的每個 PUT（裝置檔先傳暫存檔再改名、存檔點、舊版都算） */
const dataPuts = (entries: MockRequestEntry[]) => entries.filter((e) => e.method === 'PUT' && !/\.probe$/.test(e.path));
const probePuts = (entries: MockRequestEntry[]) => entries.filter((e) => e.method === 'PUT' && /\.probe$/.test(e.path));

const userCloudConfig = (s: TestServer, overrides: Partial<LifeSyncData['cloudConfig']> = {}): LifeSyncData['cloudConfig'] => ({
  type: 'webdav',
  url: s.server.url,
  username: MOCK_USERNAME,
  password: MOCK_PASSWORD,
  masterPassword: MASTER,
  enabled: true,
  ...overrides,
});

const withCloud = (data: LifeSyncData, cloudConfig: LifeSyncData['cloudConfig']): Record<string, unknown> =>
  ({ ...structuredClone(data), cloudConfig }) as unknown as Record<string, unknown>;

interface FakeDesktop {
  api: DesktopSyncApi;
  calls: string[];
  disk: Record<string, unknown> | null;
  identity: SyncDeviceIdentity;
}

/** 假的主程序（照 tests/desktopSync.test.ts 的那個，簡化）：syncTestConfigGet 一律不准呼叫（'user' 不用測試設定） */
function fakeDesktop(disk: Record<string, unknown> | null): FakeDesktop {
  const self: FakeDesktop = {
    calls: [],
    disk: disk ? structuredClone(disk) : null,
    identity: { v: 1, deviceId: newDeviceId(), newSyncEnabled: true, saveNumber: 0, lastCommittedClock: null, lastUploadedHash: null },
    api: undefined as unknown as DesktopSyncApi,
  };
  const savepoints = new Map<string, { bytes: Uint8Array; pending: boolean }>();
  const write = (data: unknown) => {
    const d = structuredClone(data) as Record<string, unknown>;
    const clock = (d[SYNC_META_KEY] as { clock?: unknown } | undefined)?.clock;
    if (typeof clock === 'string') self.identity = { ...self.identity, lastCommittedClock: clock };
    if (d[SYNC_META_KEY] === undefined && self.disk && self.disk[SYNC_META_KEY] !== undefined) d[SYNC_META_KEY] = self.disk[SYNC_META_KEY];
    self.disk = d;
  };
  self.api = {
    getData: async () =>
      self.disk
        ? { status: 'ok', data: normalizeData(structuredClone(self.disk)), secretsUnavailable: [] }
        : { status: 'new', data: createDefaultData(), secretsUnavailable: [] },
    saveData: async (data) => {
      self.calls.push('saveData');
      write(data);
      return { success: true };
    },
    saveDataSync: (data) => {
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
      self.identity = { ...self.identity, saveNumber: self.identity.saveNumber + 1 };
      return { ok: true, saveNumber: self.identity.saveNumber };
    },
    syncIdentityBumpSync: () => {
      self.identity = { ...self.identity, saveNumber: self.identity.saveNumber + 1 };
      return { ok: true, saveNumber: self.identity.saveNumber };
    },
    syncIdentityUpdate: async (patch) => {
      self.identity = { ...self.identity, ...patch };
      return { ok: true, identity: { ...self.identity } };
    },
    syncIdentityRotate: async (deviceId) => {
      const previousDeviceId = self.identity.deviceId;
      self.identity = { ...self.identity, deviceId: deviceId ?? newDeviceId(), lastUploadedHash: null };
      return { ok: true, identity: { ...self.identity }, previousDeviceId };
    },
    syncTestConfigGet: async () => {
      self.calls.push('syncTestConfigGet');
      throw new Error("configSource 'user' must never read the test config");
    },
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
    onSyncBeforeClose: () => () => {},
    syncCloseReady: () => {},
    syncRequestClose: async () => true,
    cloudDownload: async () => ({ success: false, error: 'not used' }),
  };
  return self;
}

interface UserDevice {
  sync: DesktopSync;
  fake: FakeDesktop;
  store: ReturnType<typeof createMemoryActivationStore>;
  connections: SyncDavConnection[];
  transports: SyncTransport[];
}

function userDevice(fake: FakeDesktop, store = createMemoryActivationStore(), deps: Partial<DesktopSyncDeps> = {}): UserDevice {
  const connections: SyncDavConnection[] = [];
  const transports: SyncTransport[] = [];
  const sync = createDesktopSync({
    api: fake.api,
    configSource: 'user',
    activation: store,
    createTransport: (connection) => {
      connections.push(connection);
      const t = createNodeSyncTransport(connection);
      transports.push(t);
      return t;
    },
    windowTarget: null,
    documentTarget: null,
    closeTarget: null,
    ...deps,
  });
  sync.attach({
    render: () => {},
    flushPending: async () => {
      const current = sync.currentData();
      if (current) await sync.save(current);
    },
    saveNow: async (d) => {
      await sync.save(d);
    },
  });
  return { sync, fake, store, connections, transports };
}

function expectSynced(outcome: SyncOutcome | null): Extract<SyncOutcome, { status: 'synced' }> {
  expect(outcome?.status, JSON.stringify(outcome)).toBe('synced');
  return outcome as Extract<SyncOutcome, { status: 'synced' }>;
}

/** 等幾個微任務（記錄啟用步驟是不等的） */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// ── 用自己的雲端設定 ──────────────────────────────────────────────────────────

describe("configSource 'user'：雲端設定來自畫面資料", () => {
  it('缺欄位：configError 是白話、不連雲端；從來不呼叫 syncTestConfigGet', async () => {
    const s = await startServer();
    const dev = userDevice(fakeDesktop(withCloud(smallData(1), userCloudConfig(s, { url: '', password: '' }))));
    await dev.sync.load();
    expect(await dev.sync.syncNow()).toBeNull();
    expect(dev.sync.getStatus().configError).toBe(desktopUserConfigMissingText(['url', 'password']));
    expect(dev.sync.getStatus().configError).toBe('雲端設定還沒填完整（缺少「伺服器網址」、「應用程式密碼」），所以還不能同步。請在下面的「雲端設定」填好。');
    expect(s.entries).toEqual([]);
    expect(dev.connections).toEqual([]);
    expect(dev.fake.calls).not.toContain('syncTestConfigGet');
    expect(dev.sync.configSource).toBe('user');
  });

  it('第一次同步前先檢查雲端（探測檔在任何資料檔之前），通過才轉換；記下 probe、firstSync；下次開 App 不再檢查', async () => {
    const s = await startServer();
    const store = createMemoryActivationStore();
    const fake = fakeDesktop(withCloud(smallData(2), userCloudConfig(s)));
    const dev = userDevice(fake, store);
    await dev.sync.load();
    const outcome = expectSynced(await dev.sync.syncNow());
    expect(outcome.started).toBe('convert');
    await settle();
    expect(dev.connections[0]).toEqual({ url: s.server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD });
    const firstProbe = s.entries.findIndex((e) => e.method === 'PUT' && e.path.endsWith('.probe'));
    const firstData = s.entries.findIndex((e) => e.method === 'PUT' && !e.path.endsWith('.probe'));
    expect(s.entries.some((e) => (e.destination ?? e.path).endsWith('.lsync'))).toBe(true);
    expect(firstProbe).toBeGreaterThanOrEqual(0);
    expect(firstData).toBeGreaterThan(firstProbe);
    expect(store.current.probe).toMatchObject({ ok: true, detail: 'ok', support: { copy: true, move: true } });
    // 檢查通過時記下是哪個雲端（網址＋使用者名稱，沒有密碼）
    expect(store.current.target).toEqual(activationTargetOf(s.server.url, MOCK_USERNAME));
    expect(JSON.stringify(store.current)).not.toContain(MOCK_PASSWORD);
    expect(store.current.firstSync).toMatchObject({ ok: true, detail: 'convert' });
    expect(dev.sync.getStatus().activation?.firstSync?.ok).toBe(true);
    expect(dev.sync.getStatus().probeBlocked).toBe(false);
    expect(nextActivationStep(store.current)).toBe('galleryProbe');
    expect(fake.calls).not.toContain('syncTestConfigGet');

    // 重開 App（新的控制器、同一份啟用紀錄）：不再放探測檔
    s.entries.length = 0;
    const again = userDevice(fakeDesktop(fake.disk), store);
    again.fake.identity = { ...fake.identity };
    await again.sync.load();
    expectSynced(await again.sync.syncNow());
    expect(probePuts(s.entries)).toEqual([]);
  }, T);

  it('F14 第 1 點：啟用紀錄是別的雲端做的（關掉、改雲端、再打開）→ 先檢查新的雲端，通過時之前的步驟都不算數、從頭再做，留下 reset', async () => {
    const s = await startServer();
    const oldTarget = activationTargetOf('https://old.example.test/dav', 'someone-else');
    const done = { at: 5, ok: true };
    const store = createMemoryActivationStore(
      {
        target: oldTarget,
        probe: { ...done, detail: 'ok', support: { copy: true, move: true } },
        firstSync: done,
        galleryProbe: done,
        galleryCopy: { ...done, status: 'done', total: 1, copied: 1, already: 0, failed: 0, sizeMismatch: [] },
        savepoint: { ...done, name: ACTIVATION_SAVEPOINT_NAME },
        completedAt: 6,
      },
      () => 1234,
    );
    expect(nextActivationStep(store.current)).toBe('completed');
    const dev = userDevice(fakeDesktop(withCloud(smallData(14), userCloudConfig(s))), store);
    await dev.sync.load();
    expectSynced(await dev.sync.syncNow());
    await settle();
    // 紀錄上的 probe 是別的雲端的：照樣先檢查這個雲端
    expect(probePuts(s.entries).length).toBeGreaterThan(0);
    expect(store.current).toEqual({
      target: activationTargetOf(s.server.url, MOCK_USERNAME),
      reset: { at: 1234, detail: 'targetChanged', from: oldTarget },
      probe: expect.objectContaining({ ok: true }),
      firstSync: expect.objectContaining({ ok: true }),
    });
    // 圖庫檢查、複製舊圖庫、存檔點要對這個雲端重做
    expect(nextActivationStep(store.current)).toBe('galleryProbe');
    expect(dev.sync.getStatus().activation).toEqual(store.current);
  }, T);

  it('舊版的啟用紀錄沒有記雲端：再檢查一次，通過時記上這個雲端，之前的步驟照樣留著', async () => {
    const s = await startServer();
    const done = { at: 5, ok: true };
    const store = createMemoryActivationStore({ probe: { ...done, detail: 'ok' }, firstSync: done, galleryProbe: done });
    const dev = userDevice(fakeDesktop(withCloud(smallData(15), userCloudConfig(s))), store);
    await dev.sync.load();
    expectSynced(await dev.sync.syncNow());
    await settle();
    expect(probePuts(s.entries).length).toBeGreaterThan(0);
    expect(store.current.target).toEqual(activationTargetOf(s.server.url, MOCK_USERNAME));
    expect(store.current.reset).toBeUndefined();
    expect(store.current.galleryProbe).toEqual(done);
    expect(nextActivationStep(store.current)).toBe('galleryCopy');
  }, T);

  it('檢查雲端沒通過（PUT 被拒）：擋下、什麼都不轉換（沒有任何資料檔的 PUT）；自動同步不再連雲端；改好後按「立即同步」才再檢查', async () => {
    const s = await startServer({ faults: [{ method: 'PUT', path: /^\/LifeSync\/sync\//, action: { type: 'status', status: 403 } }] });
    const store = createMemoryActivationStore();
    const fake = fakeDesktop(withCloud(smallData(3), userCloudConfig(s)));
    const dev = userDevice(fake, store);
    await dev.sync.load();
    const outcome = await dev.sync.syncNow();
    expect(outcome).toMatchObject({ status: 'error', step: 'probe', code: 'FORBIDDEN' });
    expect(isProbeBlock(outcome)).toBe(true);
    expect(dataPuts(s.entries)).toEqual([]);
    expect(s.entries.filter((e) => e.method === 'PUT' && e.status !== 403)).toEqual([]);
    expect(dev.sync.getStatus().mode).toBe('unconverted');
    expect(dev.sync.getStatus().probeBlocked).toBe(true);
    expect(dev.sync.getStatus().lastOutcome).toEqual(outcome);
    expect(fake.disk?.[SYNC_META_KEY]).toBeUndefined();
    expect(store.current.probe).toMatchObject({ ok: false, detail: 'PUT FORBIDDEN' });
    expect(store.current.firstSync).toBeUndefined();
    expect(nextActivationStep(store.current)).toBe('probe');
    const text = describeSyncOutcome(outcome!, { device: 'desktopUser' });
    expect(text.tone).toBe('error');
    expect(text.text).toContain('所以先不開始同步');
    expect(text.text).toContain('這台的資料沒有轉換，也還沒有上傳任何資料。');
    expect(text.text).toContain('技術細節：檢查雲端／FORBIDDEN');
    // 圖庫也先不碰雲端
    expect(await dev.sync.getCloudAccess()).toBeNull();

    // 自動觸發的同步：直接回上次的結果，不連雲端
    const before = s.entries.length;
    expect(await dev.sync.syncNow('focus')).toEqual(outcome);
    expect(await dev.sync.syncNow('idle')).toEqual(outcome);
    expect(s.entries.length).toBe(before);

    // 雲端好了：按「立即同步」重新檢查、轉換
    s.server.faults.clear();
    expect(expectSynced(await dev.sync.syncNow()).started).toBe('convert');
    expect(dev.sync.getStatus().probeBlocked).toBe(false);
    await settle();
    expect(store.current.probe?.ok).toBe(true);
    expect(store.current.firstSync?.ok).toBe(true);
  }, T);

  it('伺服器要求轉址（REDIRECT）：擋下、不跟著轉、沒有任何 PUT；文字請用戶檢查網址或回報', async () => {
    const s = await startServer({ faults: [{ path: /^\/LifeSync/, action: { type: 'redirect', location: 'http://127.0.0.1:9/elsewhere/' } }] });
    const store = createMemoryActivationStore();
    const dev = userDevice(fakeDesktop(withCloud(smallData(4), userCloudConfig(s))), store);
    await dev.sync.load();
    const outcome = await dev.sync.syncNow();
    expect(outcome).toMatchObject({ status: 'error', step: 'probe', code: 'REDIRECT' });
    expect(s.entries.filter((e) => e.method === 'PUT')).toEqual([]);
    expect(s.entries.every((e) => e.status === 302)).toBe(true);
    expect(dev.sync.getStatus().mode).toBe('unconverted');
    expect(store.current.probe?.ok).toBe(false);
    const text = describeSyncOutcome(outcome!, { device: 'desktopUser' }).text;
    expect(text.startsWith(PROBE_REDIRECT_TEXT)).toBe(true);
    expect(text).toContain('回報給開發者');
  }, T);

  it('連不上（沒網路）：是 offline、不記成沒通過，下一次自動同步會再檢查', async () => {
    const s = await startServer();
    const store = createMemoryActivationStore();
    let transport: ReturnType<typeof createNodeSyncTransport> | null = null;
    const dev = userDevice(fakeDesktop(withCloud(smallData(5), userCloudConfig(s))), store, {
      createTransport: (c) => {
        transport = createNodeSyncTransport(c);
        transport.offline = true;
        return transport;
      },
    });
    await dev.sync.load();
    const outcome = await dev.sync.syncNow('load');
    expect(outcome).toMatchObject({ status: 'offline', step: 'probe', code: 'NETWORK' });
    expect(isProbeBlock(outcome)).toBe(false);
    expect(describeSyncOutcome(outcome!, { device: 'desktopUser' }).tone).toBe('warning');
    expect(store.current.probe).toBeUndefined();
    expect(dev.sync.getStatus().probeBlocked).toBe(false);
    expect(s.entries).toEqual([]);
    // 網路回來：下一次自動同步就會檢查、開始
    transport!.offline = false;
    expect(expectSynced(await dev.sync.syncNow('focus')).started).toBe('convert');
    await settle();
    expect(store.current.probe?.ok).toBe(true);
  }, T);

  it('雲端不支援 COPY、MOVE（--no-copy-move）：通過、記下 support，下次開 App 交給引擎（之後一個 COPY、MOVE 都不送）', async () => {
    const s = await startServer({ allowCopyMove: false });
    const store = createMemoryActivationStore();
    const fake = fakeDesktop(withCloud(smallData(6), userCloudConfig(s)));
    const dev = userDevice(fake, store);
    await dev.sync.load();
    expectSynced(await dev.sync.syncNow());
    await settle();
    expect(store.current.probe).toMatchObject({ ok: true, detail: '不支援 COPY、MOVE', support: { copy: false, move: false } });
    expect(store.current.probe?.result).toMatchObject({ mkcol: true, put: true, propfind: true, copy: false, move: false });

    // 重開 App：引擎一開始就知道不支援，改資料、同步（會留舊版）時不再試 COPY、MOVE
    s.entries.length = 0;
    const again = userDevice(fakeDesktop(fake.disk), store);
    again.fake.identity = { ...fake.identity };
    await again.sync.load();
    for (let i = 0; i < 2; i++) {
      again.sync.apply((d) => ({ ...d, notes: [...d.notes, { id: `n-${i}`, title: `第 ${i} 則`, content: '內容', createdAt: '2026-11-25T00:00:00.000Z' }] }));
      await again.sync.engineHost.flushSave();
      expect(expectSynced(await again.sync.syncNow()).stats.uploaded).toBe(true);
    }
    expect(dataPuts(s.entries).length).toBeGreaterThan(0);
    expect(s.entries.filter((e) => e.method === 'COPY' || e.method === 'MOVE')).toEqual([]);
  }, T);

  it('主密碼和雲端上那組不一樣：加入時擋下 wrongPassword，這台什麼資料檔都沒傳；desktopUser 的說法', async () => {
    const s = await startServer();
    // 第一台用 MASTER 開始新同步
    const a = userDevice(fakeDesktop(withCloud(smallData(7), userCloudConfig(s))));
    await a.sync.load();
    expectSynced(await a.sync.syncNow());
    const putsBefore = dataPuts(s.entries).length;
    // 第二台的主密碼不一樣
    const b = userDevice(fakeDesktop(withCloud(smallData(8), userCloudConfig(s, { masterPassword: 'a-different-master-password' }))));
    await b.sync.load();
    const outcome = await b.sync.syncNow();
    expect(outcome).toMatchObject({ status: 'blocked', reason: 'wrongPassword' });
    expect(dataPuts(s.entries).length).toBe(putsBefore);
    expect(b.sync.getStatus().mode).toBe('unconverted');
    expect(b.fake.calls.filter((c) => c.startsWith('snapshot:'))).toEqual([]);
    expect(describeSyncOutcome(outcome!, { device: 'desktopUser' }).text).toBe(DESKTOP_USER_WRONG_PASSWORD_TEXT);
  }, T);

  it('reconfigure()：網址、帳號、應用程式密碼改了就用新的建連線；主密碼一經用上就不換（S5）', async () => {
    const s = await startServer();
    const dev = userDevice(fakeDesktop(withCloud(smallData(9), userCloudConfig(s))));
    await dev.sync.load();
    expectSynced(await dev.sync.syncNow());
    const masterBefore = (await dev.sync.getCloudAccess())?.masterPassword;
    expect(masterBefore).toBe(MASTER);

    // 主密碼改了（照理畫面不准改）、使用者名稱也改了：reconfigure 後連線用新的使用者名稱，主密碼還是原本的
    dev.sync.apply((d) => ({ ...d, cloudConfig: { ...d.cloudConfig, username: 'someone-else', masterPassword: 'changed-master' } }));
    dev.sync.reconfigure();
    const outcome = await dev.sync.syncNow();
    expect(dev.connections).toHaveLength(2);
    expect(dev.connections[1].username).toBe('someone-else');
    expect(outcome?.status).toBe('error');
    expect(outcome && outcome.status === 'error' && outcome.code).toBe('AUTH_FAILED');

    dev.sync.apply((d) => ({ ...d, cloudConfig: { ...d.cloudConfig, username: MOCK_USERNAME } }));
    dev.sync.reconfigure();
    expectSynced(await dev.sync.syncNow());
    expect((await dev.sync.getCloudAccess())?.masterPassword).toBe(MASTER);
  }, T);
});

describe('reconfigure({ resetProbe })：網址或帳號改了要重新檢查雲端（F6、WP7）', () => {
  it('檢查過之後改網址：記成「設定改了」（只寫一次），下一次同步先放探測檔、通過才同步；只改應用程式密碼不重新檢查', async () => {
    const s = await startServer();
    const store = createMemoryActivationStore();
    const dev = userDevice(fakeDesktop(withCloud(smallData(11), userCloudConfig(s))), store);
    await dev.sync.load();
    expectSynced(await dev.sync.syncNow());
    await settle();
    expect(store.current.probe?.ok).toBe(true);

    // 只改應用程式密碼（同一個雲端）：不重新檢查
    s.entries.length = 0;
    dev.sync.reconfigure({ resetProbe: false });
    expectSynced(await dev.sync.syncNow());
    expect(probePuts(s.entries)).toEqual([]);

    // 改網址（同一台假雲端、網址多一個斜線）：打字時每個字都呼叫一次，紀錄只寫一次
    const before = store.patches.length;
    dev.sync.apply((d) => ({ ...d, cloudConfig: { ...d.cloudConfig, url: `${s.server.url}/` } }));
    dev.sync.reconfigure({ resetProbe: true });
    dev.sync.reconfigure({ resetProbe: true });
    dev.sync.reconfigure({ resetProbe: true });
    await settle();
    expect(store.patches.slice(before)).toEqual([{ probe: expect.objectContaining({ ok: false, detail: PROBE_RESET_DETAIL }) }]);
    expect(isProbeReset(store.current.probe)).toBe(true);
    expect(nextActivationStep(store.current)).toBe('probe');

    s.entries.length = 0;
    expectSynced(await dev.sync.syncNow());
    await settle();
    const firstProbe = s.entries.findIndex((e) => e.method === 'PUT' && e.path.endsWith('.probe'));
    expect(firstProbe).toBeGreaterThanOrEqual(0);
    for (const put of dataPuts(s.entries)) expect(s.entries.indexOf(put)).toBeGreaterThan(firstProbe);
    expect(store.current.probe).toMatchObject({ ok: true, detail: 'ok' });
    expect(dev.sync.getStatus().activation?.probe?.ok).toBe(true);

    // 通過之後不再檢查
    s.entries.length = 0;
    expectSynced(await dev.sync.syncNow());
    expect(probePuts(s.entries)).toEqual([]);
  }, T);

  it('紀錄寫不進去（或讀到舊的那份）時，新的引擎照樣要先檢查雲端', async () => {
    const s = await startServer();
    const store = createMemoryActivationStore();
    const dev = userDevice(fakeDesktop(withCloud(smallData(12), userCloudConfig(s))), store);
    await dev.sync.load();
    expectSynced(await dev.sync.syncNow());
    await settle();
    // 之後的紀錄都寫不進去：讀到的還是舊的 probe ok
    const original = store.record;
    store.record = async () => null;
    dev.sync.reconfigure({ resetProbe: true });
    s.entries.length = 0;
    expectSynced(await dev.sync.syncNow());
    expect(probePuts(s.entries).length).toBeGreaterThan(0);
    store.record = original;
  }, T);
});

describe('cloudTransportChanged：只有網址、使用者名稱、應用程式密碼算', () => {
  const base = { type: 'webdav' as const, url: 'https://a/dav', username: 'u', password: 'p', masterPassword: 'm', enabled: true };
  it.each([
    [{ url: 'https://b/dav' }, true],
    [{ username: 'v' }, true],
    [{ password: 'q' }, true],
    [{ masterPassword: 'other' }, false],
    [{ enabled: false }, false],
    [{}, false],
  ])('%o → %s', (patch, expected) => {
    expect(cloudTransportChanged(base, { ...base, ...patch })).toBe(expected);
  });
});

// ── 主程序說的設定來源 ──────────────────────────────────────────────────────

describe('pickConfigSource、detectDesktopSync', () => {
  const settingResult = (active: boolean, configSource: 'test' | 'user' | null, activation: ActivationRecord = { probe: { at: 1, ok: true } }) => ({
    active,
    configSource,
    setting: { v: 1 as const, enabled: true, enabledAt: 1, disabledAt: null, activation },
    corrupt: false,
  });

  it('沒有 IPC、出錯、沒開、test → test；開著而且 user → user', async () => {
    expect(await pickConfigSource({})).toBe('test');
    expect(await pickConfigSource({ newSyncSettingGet: async () => Promise.reject(new Error('no handler')) })).toBe('test');
    expect(await pickConfigSource({ newSyncSettingGet: async () => settingResult(false, null) })).toBe('test');
    expect(await pickConfigSource({ newSyncSettingGet: async () => settingResult(true, 'test') })).toBe('test');
    expect(await pickConfigSource({ newSyncSettingGet: async () => settingResult(true, 'user') })).toBe('user');
  });

  it("主程序說 user：控制器用畫面資料的設定、經過 IPC 記啟用步驟；說 test：照原本的", async () => {
    const s = await startServer();
    const fake = fakeDesktop(withCloud(smallData(10), userCloudConfig(s)));
    const recorded: unknown[] = [];
    // 上次檢查通過的就是這個雲端（網址大小寫、結尾斜線不同也算同一個）
    const stored: ActivationRecord = { target: activationTargetOf(`${s.server.url.replace('http://', 'HTTP://')}/`, ` ${MOCK_USERNAME} `), probe: { at: 1, ok: true } };
    const api = {
      ...fake.api,
      newSyncSettingGet: async () => settingResult(true, 'user', stored),
      newSyncActivationRecord: async (patch: Partial<ActivationRecord>) => {
        recorded.push(patch);
        return { ok: true as const, activation: { ...stored, ...patch } };
      },
    };
    const sync = await detectDesktopSync(api, { windowTarget: null, documentTarget: null, closeTarget: null, createTransport: (c) => createNodeSyncTransport(c) });
    expect(sync?.configSource).toBe('user');
    await sync!.load();
    expectSynced(await sync!.syncNow());
    await settle();
    // 啟用紀錄已經有這個雲端的 probe（成功）：不再檢查；第一次同步成功記進去
    expect(probePuts(s.entries)).toEqual([]);
    expect(recorded).toEqual([{ firstSync: expect.objectContaining({ ok: true, detail: 'convert' }) }]);
    expect(fake.calls).not.toContain('syncTestConfigGet');

    const testSource = await detectDesktopSync({ ...fake.api, newSyncSettingGet: async () => settingResult(true, 'test'), newSyncActivationRecord: api.newSyncActivationRecord });
    expect(testSource?.configSource).toBe('test');
    const old = await detectDesktopSync(fake.api);
    expect(old?.configSource).toBe('test');
    expect(old?.getStatus()).not.toHaveProperty('activation');
    expect(await old?.recordActivation({ completedAt: 1 })).toBeNull();
  }, T);
});

// ── 啟用步驟 ────────────────────────────────────────────────────────────────

describe('nextActivationStep', () => {
  const ok = { at: 1, ok: true };
  const bad = { at: 1, ok: false };
  const cases: [string, ActivationRecord | null, ActivationStep][] = [
    ['沒有紀錄', null, 'probe'],
    ['空的', {}, 'probe'],
    ['檢查雲端沒通過', { probe: bad }, 'probe'],
    ['檢查通過', { probe: ok }, 'firstSync'],
    ['第一次同步失敗（照理不記）', { probe: ok, firstSync: bad }, 'firstSync'],
    ['同步過了', { probe: ok, firstSync: ok }, 'galleryProbe'],
    ['圖庫不給大小（停在這步）', { probe: ok, firstSync: ok, galleryProbe: bad }, 'galleryProbe'],
    ['圖庫檢查通過', { probe: ok, firstSync: ok, galleryProbe: ok }, 'galleryCopy'],
    ['複製取消了', { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...bad, status: 'cancelled' } }, 'galleryCopy'],
    ['複製完但有失敗', { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'done', failed: 1 } }, 'galleryCopy'],
    ['複製完但大小不對', { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'done', failed: 0, sizeMismatch: ['a.png'] } }, 'galleryCopy'],
    ['主密碼解不開舊圖庫', { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...bad, status: 'passwordMismatch' } }, 'galleryCopy'],
    ['複製好了', { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'done', failed: 0, sizeMismatch: [] } }, 'savepoint'],
    [
      '新圖庫本來就有、大小不一樣，還沒決定',
      { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'done', failed: 0, sizeMismatch: [], existingDiffers: ['a.png', 'b.png'], keptSeparately: ['a.png'] } },
      'galleryCopy',
    ],
    [
      '新圖庫本來就有、大小不一樣，都選了分開保留',
      { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'done', failed: 0, sizeMismatch: [], existingDiffers: ['a.png'], keptSeparately: ['a.png'] } },
      'savepoint',
    ],
    [
      '分開保留了，但還有複製失敗的',
      { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'done', failed: 1, existingDiffers: ['a.png'], keptSeparately: ['a.png'] } },
      'galleryCopy',
    ],
    ['沒有舊圖庫', { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'nothingToCopy' } }, 'savepoint'],
    ['略過複製', { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'skipped' } }, 'savepoint'],
    ['存檔點好了', { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'nothingToCopy' }, savepoint: ok }, 'completed'],
    ['全部做完', { probe: ok, firstSync: ok, galleryProbe: ok, galleryCopy: { ...ok, status: 'done', failed: 0 }, savepoint: ok, completedAt: 2 }, 'completed'],
  ];
  it.each(cases)('%s → %s', (_name, record, expected) => {
    expect(nextActivationStep(record)).toBe(expected);
  });
});

describe('classifyProbe、classifyGalleryProbe', () => {
  const probe = (patch: Partial<ProbeResult>): ProbeResult => ({ mkcol: true, put: true, propfind: true, copy: true, move: true, delete: true, errors: [], ...patch });
  it('S6：MKCOL、PUT、PROPFIND 不行或轉址才擋；COPY、MOVE 不支援照樣通過', () => {
    expect(classifyProbe(probe({}))).toEqual({ ok: true });
    expect(classifyProbe(probe({ copy: false, move: false, errors: [{ op: 'copy', code: 'UNSUPPORTED_METHOD', message: '' }] }))).toEqual({ ok: true });
    expect(classifyProbe(probe({ copy: null, errors: [{ op: 'copy', code: 'REDIRECT', message: '302' }] }))).toMatchObject({ ok: false, kind: 'redirect' });
    expect(classifyProbe(probe({ put: null, propfind: null, errors: [{ op: 'put', code: 'TIMEOUT', message: '' }] }))).toMatchObject({ ok: false, kind: 'offline' });
    expect(classifyProbe(probe({ propfind: false, errors: [{ op: 'propfind', code: 'BAD_RESPONSE', message: 'not listed' }] }))).toMatchObject({
      ok: false,
      kind: 'blocked',
      failure: { op: 'propfind', code: 'BAD_RESPONSE' },
    });
    expect(classifyProbe(probe({ mkcol: false, put: null, propfind: null, errors: [{ op: 'mkcol', code: 'UNSUPPORTED_METHOD', message: '' }] }))).toMatchObject({
      ok: false,
      kind: 'blocked',
    });
  });

  it('S7：不給大小 → noSize（不複製）；蓋掉 → overwrote（照樣複製）；出錯 → error', () => {
    const g = (patch: Partial<GalleryProbeResult>): GalleryProbeResult => ({ ok: true, reportsSize: true, move: 'keepsExisting', copy: 'keepsExisting', problems: [], ...patch });
    expect(classifyGalleryProbe(g({}))).toBe('ok');
    expect(classifyGalleryProbe(g({ move: 'unsupported', copy: 'unsupported' }))).toBe('ok');
    expect(classifyGalleryProbe(g({ ok: false, move: 'overwrote' }))).toBe('overwrote');
    expect(classifyGalleryProbe(g({ ok: false, reportsSize: false }))).toBe('noSize');
    expect(classifyGalleryProbe(g({ ok: false, reportsSize: false, move: 'error', copy: 'error' }))).toBe('error');
    expect(galleryProbeText({ status: 'noSize', result: g({ reportsSize: false }) }).tone).toBe('error');
    expect(galleryProbeText({ status: 'noSize', result: g({ reportsSize: false }) }).text).toContain('先不複製舊圖庫');
  });
});

/** 用舊的「上傳圖庫」的方式在根目錄的 /gallery/ 放一張（真的加密） */
async function putLegacy(s: TestServer, name: string, size: number, password = MASTER) {
  const dir = path.join(s.server.davDir, 'gallery');
  fs.mkdirSync(dir, { recursive: true });
  const cipher = new Uint8Array(await encryptData(new Uint8Array(crypto.randomBytes(size)), password));
  fs.writeFileSync(path.join(dir, `${name}.e2ee`), cipher);
}

const rootGalleryFingerprint = (s: TestServer) => {
  const dir = path.join(s.server.davDir, 'gallery');
  return Object.fromEntries(fs.readdirSync(dir).sort().map((f) => [f, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')]));
};

describe('啟用步驟 ③④⑤：檢查圖庫、複製舊圖庫（取消、接著做）、建立存檔點', () => {
  it('第一次同步之前不做；之後照順序做完，複製可以取消再接著做（copied ∪ already = total），根目錄一個位元組都沒動', async () => {
    const s = await startServer();
    for (let i = 0; i < 6; i++) await putLegacy(s, `pic-${i}.png`, 200 + i * 10);
    const rootBefore = rootGalleryFingerprint(s);
    const store = createMemoryActivationStore();
    const dev = userDevice(fakeDesktop(withCloud(smallData(11), userCloudConfig(s))), store);
    await dev.sync.load();
    const ctx = () => ({ controller: dev.sync, record: store.current });

    // 第一次同步之前：不連雲端
    expect(await runGalleryProbe(ctx())).toEqual({ status: 'notReady', reason: 'firstSyncPending' });
    expect(await runLegacyGalleryCopy(ctx())).toEqual({ status: 'notReady', reason: 'firstSyncPending' });
    expect(s.entries).toEqual([]);

    expectSynced(await dev.sync.syncNow());
    await settle();
    expect(nextActivationStep(store.current)).toBe('galleryProbe');
    expect(await runLegacyGalleryCopy(ctx())).toEqual({ status: 'notReady', reason: 'galleryProbePending' });

    const probe = await runGalleryProbe(ctx());
    expect(probe.status).toBe('ok');
    expect(store.current.galleryProbe).toMatchObject({ ok: true, detail: 'ok' });
    expect(galleryProbeText(probe).tone).toBe('ok');
    expect(nextActivationStep(store.current)).toBe('galleryCopy');

    // 複製到第 2 張時取消
    const controller = new AbortController();
    const progress: string[] = [];
    const first = await runLegacyGalleryCopy(ctx(), {
      signal: controller.signal,
      onProgress: (p) => {
        progress.push(legacyCopyProgressText(p));
        // 第 2 張開始處理時按取消：手上那張做完就停
        if (p.phase === 'copying' && p.done === 1) controller.abort();
      },
    });
    expect(first.status).toBe('ran');
    const r1 = (first as { result: LegacyCopyResult }).result;
    expect(r1.status).toBe('cancelled');
    expect(r1.copied).toBe(2);
    expect(store.current.galleryCopy).toMatchObject({ ok: false, status: 'cancelled', total: 6, copied: 2 });
    expect(nextActivationStep(store.current)).toBe('galleryCopy');
    expect(progress[0]).toBe('正在確認主密碼解得開舊圖庫……');
    expect(progress).toContain('正在複製第 1／6 張：pic-0.png');
    expect(legacyCopyResultText(first).text).toBe('已經取消。這次複製了 2 張；已經複製好的會留著，之後按「再試一次」會從還沒複製的接著做。');

    // 再跑一次：接著做
    const second = await runLegacyGalleryCopy(ctx());
    const r2 = (second as { result: LegacyCopyResult }).result;
    expect(r2.status).toBe('done');
    expect(r2.copied + r2.already).toBe(r2.total);
    expect(r2.already).toBe(r1.copied);
    expect(r2.failed).toBe(0);
    expect(r2.sizeMismatch).toEqual([]);
    expect(store.current.galleryCopy).toMatchObject({ ok: true, status: 'done', total: 6, copied: 4, already: 2, failed: 0, sizeMismatch: [] });
    expect(legacyCopyResultText(second)).toEqual({ tone: 'ok', text: '舊圖庫已經全部複製好。共 6 張：這次複製了 4 張，2 張之前就有了。' });
    expect(fs.readdirSync(path.join(s.server.davDir, 'LifeSync', 'gallery')).filter((f) => f.endsWith('.e2ee'))).toHaveLength(6);
    expect(rootGalleryFingerprint(s)).toEqual(rootBefore);
    expect(nextActivationStep(store.current)).toBe('savepoint');

    // ⑤ 存檔點
    const saved = await createActivationSavepoint({ controller: dev.sync });
    expect(saved.status).toBe('created');
    expect(store.current.savepoint).toMatchObject({ ok: true, name: ACTIVATION_SAVEPOINT_NAME });
    expect(typeof store.current.completedAt).toBe('number');
    expect(nextActivationStep(store.current)).toBe('completed');
    const list = await dev.sync.listRestorePoints();
    expect(list?.points.some((p) => p.type === 'savepoint' && p.kind === 'manual' && p.name === '啟用新同步')).toBe(true);
  }, T);

  it('新圖庫本來就有同名、大小不一樣的（F14）：不會一直卡住，選「分開保留」就往下走；再複製一次不用再問；兩邊的檔都沒動', async () => {
    const s = await startServer();
    for (const n of ['pic-0.png', 'pic-1.png', 'pic-2.png']) await putLegacy(s, n, 150);
    const newGallery = path.join(s.server.davDir, 'LifeSync', 'gallery');
    fs.mkdirSync(newGallery, { recursive: true });
    const other = new Uint8Array(crypto.randomBytes(55));
    fs.writeFileSync(path.join(newGallery, 'pic-1.png.e2ee'), other);
    const rootBefore = rootGalleryFingerprint(s);
    const store = createMemoryActivationStore();
    const dev = userDevice(fakeDesktop(withCloud(smallData(13), userCloudConfig(s))), store);
    await dev.sync.load();
    expectSynced(await dev.sync.syncNow());
    await settle();
    const ctx = () => ({ controller: dev.sync, record: store.current });
    expect((await runGalleryProbe(ctx())).status).toBe('ok');

    const run = await runLegacyGalleryCopy(ctx());
    expect(run).toMatchObject({ status: 'ran', result: { status: 'done', copied: 2, already: 1, failed: 0, sizeMismatch: [], existingDiffers: ['pic-1.png'] } });
    expect(store.current.galleryCopy).toMatchObject({ ok: false, status: 'done', sizeMismatch: [], existingDiffers: ['pic-1.png'] });
    expect(store.current.galleryCopy?.keptSeparately).toBeUndefined();
    expect(nextActivationStep(store.current)).toBe('galleryCopy');
    expect(galleryCopyNeedsDecision(store.current.galleryCopy)).toBe(true);
    const text = legacyCopyResultText(run);
    expect(text.tone).toBe('warning');
    expect(text.text).toContain('有 1 張沒有複製：pic-1.png。');
    expect(text.text).toContain('按幾次「再試一次」結果都一樣');
    expect(galleryCopyRecordText(store.current.galleryCopy!).text).toContain('有 1 張沒有複製：pic-1.png。');

    // 選分開保留
    const kept = await keepLegacyCopiesSeparately(ctx());
    expect(kept).toMatchObject({ status: 'kept', names: ['pic-1.png'] });
    expect(store.current.galleryCopy).toMatchObject({ ok: true, existingDiffers: ['pic-1.png'], keptSeparately: ['pic-1.png'] });
    expect(nextActivationStep(store.current)).toBe('savepoint');
    expect(galleryCopyRecordText(store.current.galleryCopy!)).toMatchObject({ tone: 'ok' });
    expect(galleryCopyRecordText(store.current.galleryCopy!).text).toContain('有 1 張你選了分開保留（pic-1.png）');
    // 再按一次沒有要決定的
    expect(await keepLegacyCopiesSeparately(ctx())).toEqual({ status: 'nothingToDecide' });

    // 再複製一次：之前選了分開保留的不用再問
    const again = await runLegacyGalleryCopy(ctx());
    expect(again).toMatchObject({ status: 'ran', record: { ok: true, keptSeparately: ['pic-1.png'] } });
    expect(nextActivationStep(store.current)).toBe('savepoint');
    expect(legacyCopyResultText(again)).toMatchObject({ tone: 'ok' });
    expect(legacyCopyResultText(again).text).toContain('有 1 張你選了分開保留（pic-1.png）');

    // 兩邊的檔都沒動
    expect(new Uint8Array(fs.readFileSync(path.join(newGallery, 'pic-1.png.e2ee')))).toEqual(other);
    expect(rootGalleryFingerprint(s)).toEqual(rootBefore);
  }, T);

  it('伺服器不理 Overwrite: F（overwrote）：照樣複製、記下 overwroteServer，已經有的不會被蓋掉', async () => {
    const s = await startServer({ ignoreOverwrite: true });
    for (let i = 0; i < 3; i++) await putLegacy(s, `pic-${i}.png`, 150);
    const store = createMemoryActivationStore();
    const dev = userDevice(fakeDesktop(withCloud(smallData(12), userCloudConfig(s))), store);
    await dev.sync.load();
    expectSynced(await dev.sync.syncNow());
    await settle();
    const ctx = () => ({ controller: dev.sync, record: store.current });
    const probe = await runGalleryProbe(ctx());
    expect(probe.status).toBe('overwrote');
    expect(store.current.galleryProbe?.ok).toBe(true);
    // 會蓋掉的雲端照樣複製得了，用戶不必知道：和一般的檢查通過同一句
    expect(galleryProbeText(probe)).toEqual({ tone: 'ok', text: '圖庫檢查通過，可以開始複製舊圖庫。' });
    const run = await runLegacyGalleryCopy(ctx());
    expect(run).toMatchObject({ status: 'ran', overwroteServer: true, result: { status: 'done', copied: 3, failed: 0 } });
    expect(store.current.galleryCopy).toMatchObject({ ok: true, overwroteServer: true });
    for (const e of s.entries) {
      const intoGallery = e.destination?.startsWith('/LifeSync/gallery/') && e.destination.endsWith('.e2ee');
      if ((e.method === 'COPY' || e.method === 'MOVE') && intoGallery) expect(e.destinationExisted, `${e.method} ${e.path}`).toBe(false);
    }
  }, T);
});

// ── 文字 ────────────────────────────────────────────────────────────────────

describe("文字：'desktopUser' 和沙盒、手機的不同", () => {
  const blocked = (reason: Extract<SyncOutcome, { status: 'blocked' }>['reason']): SyncOutcome => ({
    status: 'blocked',
    reason,
    notices: [],
    stats: { downloaded: 0, unchanged: 0, merged: 0, uploaded: false, versionsCreated: 0, versionsPruned: 0, savepointsUploaded: 0 },
  });

  it('主密碼解不開、缺設定', () => {
    expect(describeBlockReason('wrongPassword', undefined, 'desktopUser')).toBe(DESKTOP_USER_WRONG_PASSWORD_TEXT);
    // 沙盒的說法一個字都沒變
    expect(describeBlockReason('wrongPassword')).toBe('雲端上的資料用這台的主密碼解不開。請確認這台的主密碼和另一台一樣。');
    expect(desktopUserConfigMissingText(['masterPassword'])).toBe('雲端設定還沒填完整（缺少「資料加密主密碼」），所以還不能同步。請在下面的「雲端設定」填好。');
  });

  it('其他地方 desktopUser 是電腦的說法（和沙盒一樣，不是手機的）', () => {
    expect(describeSyncMode('unconverted', null, 'desktopUser')).toBe(describeSyncMode('unconverted', null));
    expect(describeBlockReason('commitFailed', undefined, 'desktopUser')).toBe(describeBlockReason('commitFailed'));
    expect(describeBlockReason('differentDataSet', undefined, 'desktopUser')).toBe(describeBlockReason('differentDataSet'));
    expect(describeBlockReason('cloudEmpty', undefined, 'desktopUser')).toBe(CLOUD_EMPTY_TEXT);
    expect(describeNotice({ kind: 'clockSkew', offsetMs: 600_000 } as never)).toBe(describeNotice({ kind: 'clockSkew', offsetMs: 600_000 } as never));
    expect(restoredText('C:\\b.json', 'desktopUser')).toBe(restoredText('C:\\b.json'));
    // 整份還原的補充說明：電腦版（desktopUser）叫「自動同步」，沙盒照原本的說法
    expect(withWholeRestoreSyncNote('x', 'desktopUser')).toBe(`x\n\n${DESKTOP_USER_WHOLE_RESTORE_SYNC_NOTE}`);
    expect(DESKTOP_USER_WHOLE_RESTORE_SYNC_NOTE).toBe(WHOLE_RESTORE_SYNC_NOTE.replace('新同步已經打開', '自動同步已經打開'));
    expect(DESKTOP_USER_WHOLE_RESTORE_SYNC_NOTE).toContain('自動同步已經打開');
    expect(withWholeRestoreSyncNote('x')).toBe(`x\n\n${WHOLE_RESTORE_SYNC_NOTE}`);
    expect(describeSyncOutcome({ ...blocked('busy') }, { device: 'desktopUser' })).toEqual(describeSyncOutcome(blocked('busy')));
    const join: SyncOutcome = { status: 'synced', started: 'join', changed: true, notices: [], stats: blocked('busy').stats };
    expect(describeSyncOutcome(join, { joinBackupPath: 'C:\\j.json', device: 'desktopUser' }).text).toBe(joinedText('C:\\j.json'));
    // 沙盒看到檢查雲端的錯誤時照原本的說法（沙盒不會檢查雲端，只是確認沒改到）
    const probeError: SyncOutcome = { status: 'error', step: 'probe', code: 'FORBIDDEN', message: 'PUT: 403', notices: [], stats: blocked('busy').stats };
    expect(describeSyncOutcome(probeError).text).toBe('同步時發生錯誤，等一下會再試。（技術細節：probe／FORBIDDEN：PUT: 403）');
  });

  it('B17：「載入最近備份」的確認，手機有自己的說法；電腦（沙盒、desktopUser）照原本的', () => {
    expect(oldBackupWholeRestoreConfirm()).toBe(OLD_BACKUP_WHOLE_RESTORE_CONFIRM);
    expect(oldBackupWholeRestoreConfirm('desktopUser')).toBe(DESKTOP_USER_OLD_BACKUP_WHOLE_RESTORE_CONFIRM);
    expect(DESKTOP_USER_OLD_BACKUP_WHOLE_RESTORE_CONFIRM).toContain('開始自動同步之前存的');
    expect(DESKTOP_USER_OLD_BACKUP_WHOLE_RESTORE_CONFIRM).not.toContain('新同步');
    expect(oldBackupWholeRestoreConfirm('phoneUser')).toBe(PHONE_OLD_BACKUP_WHOLE_RESTORE_CONFIRM);
    expect(oldBackupWholeRestoreConfirm('phoneTest')).toBe(PHONE_OLD_BACKUP_WHOLE_RESTORE_CONFIRM);
    expect(PHONE_OLD_BACKUP_WHOLE_RESTORE_CONFIRM).not.toContain('新同步');
    expect(PHONE_OLD_BACKUP_WHOLE_RESTORE_CONFIRM).toContain('這台加入雲端同步之前存的');
    expect(OLD_BACKUP_WHOLE_RESTORE_CONFIRM).toBe(
      '找到的備份是開始新同步之前存的，要怎麼用它？\n\n' +
        '按「確定」：兩台裝置都回到這份備份的內容。在那之後兩邊做的修改（包括另一台的）都會被復原。\n\n' +
        '按「取消」：另一台不受影響，這台改用雲端上目前的資料。這份備份的內容會先另外存一份，之後還找得回來。\n\n' +
        '雲端上還沒有資料時，兩個選擇的結果一樣。',
    );
  });
});

// ── 電腦版看到的名稱是「自動同步」（存在資料裡的名稱不變）──────────────────────

describe('「啟用新同步」存檔點：電腦版和手機顯示成「啟用自動同步」，資料裡的名稱不變', () => {
  it('存在資料裡的名稱還是「啟用新同步」（和 newSyncActivation.ts 的 ACTIVATION_SAVEPOINT_NAME 一樣）', () => {
    expect(ACTIVATION_SAVEPOINT_NAME).toBe('啟用新同步');
    expect(ACTIVATION_SAVEPOINT_STORED_NAME).toBe(ACTIVATION_SAVEPOINT_NAME);
    expect(ACTIVATION_SAVEPOINT_DISPLAY_NAME).toBe('啟用自動同步');
  });

  it('savepointDisplayName：只換名稱是「啟用新同步」的存檔點，其他原樣回傳', () => {
    const base = { type: 'savepoint', id: 'a', kind: 'manual', nameKnown: true, time: 1, deviceId: 'aaaaaaaaaaaa', local: true, cloud: true, pending: false };
    const activation = { ...base, name: '啟用新同步' } as unknown as RestorePoint;
    const other = { ...base, name: '整理前' } as unknown as RestorePoint;
    const version = { type: 'version', id: 'v', time: 2 } as unknown as RestorePoint;
    expect(savepointDisplayName(activation)).toMatchObject({ name: '啟用自動同步', id: 'a' });
    // 沒有改到傳進來的那一份
    expect(activation).toMatchObject({ name: '啟用新同步' });
    expect(savepointDisplayName(other)).toBe(other);
    expect(savepointDisplayName(version)).toBe(version);
  });

  it('建立存檔點的結果訊息用「啟用自動同步」', () => {
    expect(activationSavepointText('created').text).toBe('已經建立存檔點「啟用自動同步」。');
    expect(activationSavepointText('pendingUpload').text).toContain('「啟用自動同步」');
  });

  it('安裝版電腦和手機看到的錯誤說法不講「新同步」，只有沙盒講', () => {
    expect(DESKTOP_USER_WRONG_PASSWORD_TEXT).not.toContain('新同步');
    expect(DESKTOP_USER_WRONG_PASSWORD_TEXT).toContain('先把「自動同步」關掉');
    expect(describeBlockReason('conversionFailed', 'X1', 'desktopUser')).toBe('這台的資料裡有紀錄的格式不對，沒辦法開始自動同步，資料沒有任何改變。請把技術細節告訴開發者。\n（技術細節：X1）');
    expect(describeBlockReason('conversionFailed', 'X1')).toBe('這台的資料裡有紀錄的格式不對，沒辦法開始新同步，資料沒有任何改變。請把技術細節告訴開發者。\n（技術細節：X1）');
    expect(describeBlockReason('conversionFailed', 'X1', 'phoneUser')).toContain('沒辦法開始自動同步');
    expect(describeBlockReason('conversionFailed', undefined, 'desktopUser')).toBe('這台的資料裡有紀錄的格式不對，沒辦法開始自動同步，資料沒有任何改變。');
    const stats = { downloaded: 0, unchanged: 0, merged: 0, uploaded: true, versionsCreated: 0, versionsPruned: 0, savepointsUploaded: 0 };
    const started: SyncOutcome = { status: 'synced', started: 'convert', changed: true, notices: [], stats };
    expect(describeSyncOutcome(started, { device: 'desktopUser' }).text).toBe('已經開始自動同步，這台的資料已經上傳到雲端。');
    expect(describeSyncOutcome(started).text).toBe('已經開始新同步，這台的資料已經上傳到雲端。');
    const probeError: SyncOutcome = { status: 'error', step: 'probe', code: 'UNSUPPORTED_METHOD', message: 'x', notices: [], stats };
    expect(describeSyncOutcome(probeError, { device: 'desktopUser' }).text).toContain('自動同步一定要用到的動作');
    expect(describeSyncOutcome(probeError, { device: 'desktopUser' }).text).not.toContain('新同步');
  });
});
