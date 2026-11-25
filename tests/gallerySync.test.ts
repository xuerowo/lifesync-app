// 圖庫同步的協調者（src/platform/gallerySync.ts）對本機假雲端（scripts/mock-webdav.ts）：
// 上傳的步驟（暫存檔 → MOVE 不覆蓋；不支援 MOVE 時直接 PUT）、各種故障、重試、排隊順序、什麼時候跑、下載、下載全部。
// 本機圖庫用假的（tests/fakeGalleryPort.ts），控制器也用假的（只給協調者用到的那幾個功能）。
// 每個測試結束時都檢查假雲端的請求紀錄：從來沒有刪掉不是 .tmp 的檔、沒有會覆蓋的 COPY／MOVE、沒有 PUT 蓋掉已經有的正式檔
// （唯一的例外是直接 PUT 做法裡重傳太小的內容雜湊名檔，測試自己標出來）。圖片都是隨機產生的測試資料。
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockRequestEntry, MockWebDavOptions, MockWebDavServer } from '../scripts/mock-webdav.ts';
import type { DesktopSyncStatus } from '../src/platform/desktopSync.ts';
import { GALLERY_BACKOFF_MS, GALLERY_CHANGE_DEBOUNCE_MS, GALLERY_PASS_INTERVAL_MS, createGallerySync } from '../src/platform/gallerySync.ts';
import type { GallerySyncDeps, GallerySyncTimers } from '../src/platform/gallerySync.ts';
import type { GalleryEnvironment } from '../src/platform/galleryTypes.ts';
import type { SyncTransport } from '../src/platform/syncTransport.ts';
import { SyncTransportError } from '../src/platform/syncTransport.ts';
import { contentHashName } from '../src/shared/galleryNames.ts';
import type { SyncDavConnection } from '../src/shared/syncDav.ts';
import { newDeviceId } from '../src/sync/model.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { createFakeGalleryPort, fakeEncrypt, sha256hex } from './fakeGalleryPort.ts';
import type { FakeGalleryPort } from './fakeGalleryPort.ts';
import { createNodeSyncTransport } from './syncNodeTransport.ts';
import type { NodeSyncTransport } from './syncNodeTransport.ts';

const MASTER = 'test-master-password-for-gallery-sync';
const GALLERY = '/LifeSync/gallery/';

let tmpRoot: string;
beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-gallery-sync-'));
});
afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface TestServer {
  server: MockWebDavServer;
  entries: MockRequestEntry[];
  connection: SyncDavConnection;
  /** 准許 PUT 蓋掉的正式檔（直接 PUT 做法重傳太小的雜湊名檔） */
  allowedRepairs: Set<string>;
  galleryDir: string;
}
const servers: TestServer[] = [];

async function startServer(options: Partial<MockWebDavOptions> = {}): Promise<TestServer> {
  const entries: MockRequestEntry[] = [];
  const server = await startMockWebDav({ root: fs.mkdtempSync(path.join(tmpRoot, 's-')), port: 0, onRequest: (e) => entries.push(e), ...options });
  // 同步模式 active 時 /LifeSync/ 一定已經有了；/LifeSync/gallery/ 由協調者第一次上傳前建
  fs.mkdirSync(path.join(server.davDir, 'LifeSync'), { recursive: true });
  const s: TestServer = {
    server,
    entries,
    connection: { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD },
    allowedRepairs: new Set(),
    galleryDir: path.join(server.davDir, 'LifeSync', 'gallery'),
  };
  servers.push(s);
  return s;
}

/** 請求紀錄裡絕對不能出現的（見檔案開頭） */
function assertNothingDestructive(s: TestServer) {
  for (const e of s.entries) {
    const where = `${e.method} ${e.path} -> ${e.status}`;
    if (e.method === 'DELETE' && e.path.startsWith(GALLERY)) expect(e.path.endsWith('.tmp'), where).toBe(true);
    if (e.method === 'COPY' || e.method === 'MOVE') expect(e.overwrite, where).toBe('F');
    if (e.method === 'PUT' && /^\/LifeSync\/gallery\/[^/]+\.e2ee$/.test(e.path) && e.targetExisted) {
      expect(s.allowedRepairs.has(e.path), `PUT 蓋掉了已經有的正式檔：${where}`).toBe(true);
    }
    // 舊的根目錄 /gallery/ 一律不碰
    expect(e.path.startsWith('/gallery'), where).toBe(false);
  }
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    assertNothingDestructive(s);
    await s.server.close();
  }
});

const randomBytes = (n: number) => new Uint8Array(crypto.randomBytes(n));

/** 資料：卡池裡用到這些圖庫圖片 */
const dataWith = (...names: string[]): LifeSyncData =>
  ({ lotteryPrizes: { common: names.map((n) => ({ id: n, type: 'image', content: `gallery\\${n}` })) }, rewardHistory: [] }) as unknown as LifeSyncData;

/** 直接在假雲端放一個圖庫檔（別台傳的、或故意做壞的） */
function putCloud(s: TestServer, fileName: string, data: Uint8Array, mtimeMs?: number) {
  fs.mkdirSync(s.galleryDir, { recursive: true });
  const p = path.join(s.galleryDir, fileName);
  fs.writeFileSync(p, data);
  if (mtimeMs !== undefined) fs.utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
}
const cloudFiles = (s: TestServer) => (fs.existsSync(s.galleryDir) ? fs.readdirSync(s.galleryDir).sort() : []);
const cloudSize = (s: TestServer, fileName: string) => fs.statSync(path.join(s.galleryDir, fileName)).size;
const cloudBytes = (s: TestServer, fileName: string) => new Uint8Array(fs.readFileSync(path.join(s.galleryDir, fileName)));

interface FakeController {
  status: DesktopSyncStatus;
  data: LifeSyncData | null;
  transport: NodeSyncTransport;
  /** 給協調者的 transport（可以包一層） */
  given: SyncTransport;
  getStatus: () => DesktopSyncStatus;
  subscribe: (l: () => void) => () => void;
  currentData: () => LifeSyncData | null;
  getCloudAccess: () => Promise<{ connection: SyncDavConnection; transport: SyncTransport; masterPassword: string } | null>;
  /** 資料同步成功了一次 */
  synced: () => void;
  setMode: (mode: DesktopSyncStatus['mode']) => void;
  /** 列 /LifeSync/gallery/ 列了幾次 */
  listings: () => number;
}

function fakeController(connection: SyncDavConnection, options: { data?: LifeSyncData; deviceId?: string; wrap?: (t: NodeSyncTransport) => SyncTransport } = {}): FakeController {
  const listeners = new Set<() => void>();
  const transport = createNodeSyncTransport(connection);
  let tick = 1_000;
  const emit = () => [...listeners].forEach((l) => l());
  const ctl: FakeController = {
    status: {
      mode: 'active',
      unavailableReason: null,
      syncing: false,
      lastOutcome: null,
      lastOutcomeAt: null,
      lastSuccessAt: null,
      notices: [],
      conflict: false,
      configError: null,
      deviceId: options.deviceId ?? newDeviceId(),
      loadWarning: null,
      joinBackupPath: null,
    },
    data: options.data ?? dataWith(),
    transport,
    given: options.wrap ? options.wrap(transport) : transport,
    getStatus: () => ctl.status,
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    currentData: () => ctl.data,
    getCloudAccess: async () => ({ connection, transport: ctl.given, masterPassword: MASTER }),
    synced() {
      tick += 1;
      ctl.status = { ...ctl.status, lastSuccessAt: tick, lastOutcomeAt: tick, lastOutcome: { status: 'synced' } as DesktopSyncStatus['lastOutcome'] };
      emit();
    },
    setMode(mode) {
      ctl.status = { ...ctl.status, mode };
      emit();
    },
    listings: () => transport.log.filter((e) => e.op === 'list' && e.path === GALLERY).length,
  };
  return ctl;
}

interface FakeTimer {
  fn: () => void;
  ms: number;
  cleared: boolean;
  fired: boolean;
}
function fakeTimers(): GallerySyncTimers & { pending: () => FakeTimer[]; fire: (t: FakeTimer) => void } {
  const all: FakeTimer[] = [];
  return {
    setTimeout(fn, ms) {
      const t: FakeTimer = { fn, ms, cleared: false, fired: false };
      all.push(t);
      return t;
    },
    clearTimeout(id) {
      if (id) (id as FakeTimer).cleared = true;
    },
    pending: () => all.filter((t) => !t.cleared && !t.fired),
    fire(t) {
      t.fired = true;
      t.fn();
    },
  };
}

function setup(
  s: TestServer,
  options: {
    files?: Record<string, Uint8Array>;
    refs?: string[];
    platform?: 'desktop' | 'phone';
    env?: GalleryEnvironment | null;
    wrap?: (t: NodeSyncTransport) => SyncTransport;
    connection?: SyncDavConnection;
    deviceId?: string;
    deps?: Partial<GallerySyncDeps>;
  } = {},
) {
  const port: FakeGalleryPort = createFakeGalleryPort({ platform: options.platform, files: options.files, env: options.env });
  const controller = fakeController(options.connection ?? s.connection, {
    data: dataWith(...(options.refs ?? Object.keys(options.files ?? {}))),
    ...(options.deviceId ? { deviceId: options.deviceId } : {}),
    ...(options.wrap ? { wrap: options.wrap } : {}),
  });
  const timers = fakeTimers();
  const clock = { now: Date.now() };
  const sync = createGallerySync({ controller, port, timers, now: () => clock.now, ...options.deps });
  return { port, controller, timers, clock, sync, deviceId: controller.status.deviceId as string };
}

const uploads = (port: FakeGalleryPort) => port.calls.filter((c) => c.startsWith('upload:'));
const downloads = (port: FakeGalleryPort) => port.calls.filter((c) => c.startsWith('download:'));

// ─────────────────────────────────────────────────────────────────────────────

describe('上傳：PUT 暫存檔 → 確認大小 → 看正式檔 → MOVE（Overwrite: F）', () => {
  it('資料用到的才上傳；第一次上傳前才建 /LifeSync/gallery/；大小 = 原圖 + 44；不留暫存檔；再跑一輪什麼都不傳', async () => {
    const s = await startServer();
    const t = setup(s, {
      files: { 'a.png': randomBytes(100), 'b c#%~.png': randomBytes(50), 'unused.png': randomBytes(30) },
      refs: ['a.png', 'b c#%~.png', 'missing.png', 'bad.'],
    });
    await t.sync.runPass();
    expect(cloudFiles(s)).toEqual(['a.png.e2ee', 'b c~23~25~7E.png.e2ee']);
    expect(cloudSize(s, 'a.png.e2ee')).toBe(144);
    expect(cloudSize(s, 'b c~23~25~7E.png.e2ee')).toBe(94);
    const st = t.sync.getStatus();
    expect(st).toMatchObject({ state: 'idle', pendingUploads: 0, missingLocal: 0, missingEverywhere: 1, unsafe: 1, lastError: null });
    expect(st.lastPassAt).toBe(t.clock.now);
    expect(s.entries.filter((e) => e.method === 'MKCOL').map((e) => e.path)).toEqual(['/LifeSync/gallery']);
    const moves = s.entries.filter((e) => e.method === 'MOVE');
    expect(moves).toHaveLength(2);
    for (const m of moves) {
      expect(m.path).toMatch(new RegExp(`\\.e2ee\\.${t.deviceId}\\.tmp$`));
      expect(m.destinationExisted).toBe(false);
    }

    const before = s.entries.length;
    await t.sync.runPass();
    expect(uploads(t.port)).toHaveLength(2);
    expect(s.entries.slice(before).map((e) => e.method)).toEqual(['PROPFIND']);
  });

  it('上傳到一半斷線：雲端最多只有暫存檔，30 秒後重試就傳完；這台放超過 10 分鐘的暫存檔刪掉，別台的和新的不碰', async () => {
    const s = await startServer({ faults: [{ method: 'PUT', path: /\.tmp$/, times: 1, action: { type: 'cut', afterBytes: 10 } }] });
    const t = setup(s, { files: { 'a.png': randomBytes(200) } });
    const other = 'bbbbbbbbbbbb';
    const old = Date.now() - 20 * 60 * 1000;
    putCloud(s, `old.png.e2ee.${t.deviceId}.tmp`, randomBytes(5), old);
    putCloud(s, `old.png.e2ee.${other}.tmp`, randomBytes(5), old);
    putCloud(s, `fresh.png.e2ee.${t.deviceId}.tmp`, randomBytes(5));

    await t.sync.runPass();
    expect(t.sync.getStatus().state).toBe('backoff');
    expect(t.sync.getStatus().lastError?.code).toBe('NETWORK');
    expect(cloudFiles(s).filter((f) => !f.endsWith('.tmp'))).toEqual([]);
    const [retry] = t.timers.pending();
    expect(retry.ms).toBe(GALLERY_BACKOFF_MS[0]);

    t.timers.fire(retry);
    await t.sync.settled();
    expect(t.sync.getStatus()).toMatchObject({ state: 'idle', pendingUploads: 0, lastError: null });
    expect(cloudFiles(s)).toEqual(['a.png.e2ee', `fresh.png.e2ee.${t.deviceId}.tmp`, `old.png.e2ee.${other}.tmp`]);
    expect(cloudSize(s, 'a.png.e2ee')).toBe(244);
  });

  it('MOVE 時正式檔剛好被別台搶先（412）：留別人的、刪我們的暫存檔', async () => {
    const s = await startServer();
    const theirs = fakeEncrypt(randomBytes(70), MASTER);
    const t = setup(s, {
      files: { 'a.png': randomBytes(100) },
      wrap: (inner) => ({
        ...inner,
        // MOVE 前看正式檔時還沒有；看完的瞬間別台傳好了
        stat: async (p) => {
          try {
            return await inner.stat(p);
          } catch (e) {
            if (p === `${GALLERY}a.png.e2ee` && e instanceof SyncTransportError && e.code === 'NOT_FOUND') putCloud(s, 'a.png.e2ee', theirs);
            throw e;
          }
        },
      }),
    });
    await t.sync.runPass();
    expect(s.entries.filter((e) => e.method === 'MOVE').map((e) => e.status)).toEqual([412]);
    expect(cloudFiles(s)).toEqual(['a.png.e2ee']);
    expect(cloudBytes(s, 'a.png.e2ee')).toEqual(theirs);
    expect(t.sync.getStatus()).toMatchObject({ state: 'idle', pendingUploads: 0, lastError: null });
  });

  it('伺服器不理 Overwrite: F、清單又沒列出正式檔：MOVE 前先看到正式檔，不送 MOVE、留別人的', async () => {
    const s = await startServer({ ignoreOverwrite: true, faults: [{ path: `${GALLERY}a.png.e2ee`, action: { type: 'hide' } }] });
    const theirs = fakeEncrypt(randomBytes(70), MASTER);
    putCloud(s, 'a.png.e2ee', theirs);
    const t = setup(s, { files: { 'a.png': randomBytes(100) } });
    await t.sync.runPass();
    expect(s.entries.some((e) => e.method === 'MOVE')).toBe(false);
    expect(cloudFiles(s)).toEqual(['a.png.e2ee']);
    expect(cloudBytes(s, 'a.png.e2ee')).toEqual(theirs);
  });

  it('MOVE 失敗一次（500）：這張這輪失敗、暫存檔留著，下一輪完成', async () => {
    const s = await startServer({ faults: [{ method: 'MOVE', times: 1, action: { type: 'status', status: 500 } }] });
    const t = setup(s, { files: { 'a.png': randomBytes(100) } });
    await t.sync.runPass();
    expect(t.sync.getStatus()).toMatchObject({ state: 'idle', pendingUploads: 1, lastError: { code: 'SERVER_ERROR' } });
    expect(cloudFiles(s)).toEqual([`a.png.e2ee.${t.deviceId}.tmp`]);
    // 有失敗的：下次資料同步成功就再跑（不必等 10 分鐘）
    t.sync.attachToController();
    t.controller.synced();
    await t.sync.settled();
    expect(t.sync.getStatus()).toMatchObject({ state: 'idle', pendingUploads: 0, lastError: null });
    expect(cloudFiles(s)).toEqual(['a.png.e2ee']);
  });

  it('伺服器不支援 MOVE（--no-copy-move）：記住，改成正式檔不存在才直接 PUT；只重傳太小的內容雜湊名檔，舊名字的不動', async () => {
    const s = await startServer({ allowCopyMove: false });
    const hashed = randomBytes(100);
    const hashName = contentHashName('IMG_1', sha256hex(hashed), '.png');
    const t = setup(s, { files: { 'new.png': randomBytes(60), [hashName]: hashed, 'old.png': randomBytes(100) } });
    const truncatedHash = fakeEncrypt(hashed, MASTER).slice(0, 50);
    const truncatedOld = randomBytes(50);
    putCloud(s, `${hashName}.e2ee`, truncatedHash);
    putCloud(s, 'old.png.e2ee', truncatedOld);
    s.allowedRepairs.add(`${GALLERY}${hashName}.e2ee`);

    await t.sync.runPass();
    expect(cloudSize(s, 'new.png.e2ee')).toBe(104);
    expect(cloudSize(s, `${hashName}.e2ee`)).toBe(144);
    expect(cloudBytes(s, `${hashName}.e2ee`).slice(44)).toEqual(hashed);
    expect(cloudBytes(s, 'old.png.e2ee')).toEqual(truncatedOld);
    expect(cloudFiles(s).some((f) => f.endsWith('.tmp'))).toBe(false);
    expect(s.entries.filter((e) => e.method === 'MOVE').map((e) => e.status)).toEqual([501]);

    // 同一次開 App：之後的上傳直接 PUT，不再試 MOVE
    t.port.files.set('later.png', randomBytes(10));
    t.controller.data = dataWith('new.png', hashName, 'old.png', 'later.png');
    await t.sync.runPass();
    expect(cloudSize(s, 'later.png.e2ee')).toBe(54);
    expect(s.entries.filter((e) => e.method === 'MOVE')).toHaveLength(1);
    expect(s.entries.some((e) => e.method === 'PUT' && e.path.endsWith('.tmp') && e.path.includes('later'))).toBe(false);
  });
});

describe('重試和停下', () => {
  it('沒網路：30 秒、2 分、10 分、10 分後再試；連上後回到正常，下次失敗又從 30 秒開始', async () => {
    const s = await startServer();
    const t = setup(s, { files: { 'a.png': randomBytes(10) } });
    t.controller.transport.offline = true;
    await t.sync.runPass();
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      const pending = t.timers.pending();
      expect(pending).toHaveLength(1);
      expect(t.sync.getStatus().state).toBe('backoff');
      seen.push(pending[0].ms);
      t.timers.fire(pending[0]);
      await t.sync.settled();
    }
    expect(seen).toEqual([30_000, 120_000, 600_000, 600_000]);
    t.controller.transport.offline = false;
    t.timers.fire(t.timers.pending()[0]);
    await t.sync.settled();
    expect(t.sync.getStatus()).toMatchObject({ state: 'idle', lastError: null });
    expect(cloudFiles(s)).toEqual(['a.png.e2ee']);
    expect(t.timers.pending()).toEqual([]);

    t.controller.transport.offline = true;
    await t.sync.runPass();
    expect(t.timers.pending().map((x) => x.ms)).toEqual([30_000]);
  });

  it('帳號密碼不對（AUTH_FAILED）：停下、不排重試、markChanged 不跑；下次資料同步成功才再試', async () => {
    const s = await startServer();
    const t = setup(s, { files: { 'a.png': randomBytes(10) }, connection: { url: s.server.url, username: MOCK_USERNAME, password: 'wrong-test-password' } });
    t.sync.attachToController();
    t.controller.synced();
    await t.sync.settled();
    expect(t.sync.getStatus()).toMatchObject({ state: 'stopped', lastError: { code: 'AUTH_FAILED' } });
    expect(t.timers.pending()).toEqual([]);
    t.sync.markChanged();
    expect(t.timers.pending()).toEqual([]);
    expect(await t.sync.ensureLocal('b.png')).toMatchObject({ ok: false, reason: 'error' });
    expect(t.controller.listings()).toBe(1);

    t.controller.synced();
    await t.sync.settled();
    expect(t.controller.listings()).toBe(2);
    expect(t.sync.getStatus().state).toBe('stopped');
  });
});

describe('什麼時候跑（D7）', () => {
  it('資料同步成功後：第一次一定跑；沒變化不跑；用到新的圖、markChanged（3 秒後）、離上次 ≥10 分鐘才跑；模式不是 active 不跑', async () => {
    const s = await startServer();
    const t = setup(s, { files: { 'a.png': randomBytes(10), 'b.png': randomBytes(10) }, refs: ['a.png'] });
    t.sync.attachToController();
    expect(t.controller.listings()).toBe(0);
    t.controller.synced();
    await t.sync.settled();
    expect(t.controller.listings()).toBe(1);

    t.controller.synced();
    await t.sync.settled();
    expect(t.controller.listings()).toBe(1);

    t.controller.data = dataWith('a.png', 'b.png');
    t.controller.synced();
    await t.sync.settled();
    expect(t.controller.listings()).toBe(2);
    expect(cloudFiles(s)).toEqual(['a.png.e2ee', 'b.png.e2ee']);

    t.sync.markChanged();
    t.sync.markChanged();
    const timers = t.timers.pending();
    expect(timers.map((x) => x.ms)).toEqual([GALLERY_CHANGE_DEBOUNCE_MS]);
    t.timers.fire(timers[0]);
    await t.sync.settled();
    expect(t.controller.listings()).toBe(3);

    t.clock.now += GALLERY_PASS_INTERVAL_MS;
    t.controller.synced();
    await t.sync.settled();
    expect(t.controller.listings()).toBe(4);

    t.controller.setMode('unavailable');
    expect(t.sync.getStatus().state).toBe('disabled');
    t.clock.now += GALLERY_PASS_INTERVAL_MS;
    t.controller.synced();
    await t.sync.settled();
    expect(t.controller.listings()).toBe(4);
  });

  it('接上之前資料已經同步成功過：接上就跑一輪', async () => {
    const s = await startServer();
    const t = setup(s, { files: { 'a.png': randomBytes(10) } });
    t.controller.synced();
    t.sync.attachToController();
    await t.sync.settled();
    expect(cloudFiles(s)).toEqual(['a.png.e2ee']);
  });

  it('沒有雲端存取（getCloudAccess 是 null）：disabled，一個請求都沒有', async () => {
    const s = await startServer();
    const t = setup(s, { files: { 'a.png': randomBytes(10) } });
    t.controller.getCloudAccess = async () => null;
    await t.sync.runPass();
    expect(t.sync.getStatus().state).toBe('disabled');
    expect(await t.sync.ensureLocal('x.png')).toMatchObject({ ok: false, reason: 'disabled' });
    expect(s.entries).toEqual([]);
  });

  it('手機進背景（pause）：不開始新的一輪、正在傳的做完就停；回到前景、下次同步成功後接著做', async () => {
    const s = await startServer();
    const pause = new Set<() => void>();
    const resume = new Set<() => void>();
    const source = (set: Set<() => void>) => (l: () => void) => {
      set.add(l);
      return () => set.delete(l);
    };
    const t = setup(s, {
      platform: 'phone',
      files: { 'a.png': randomBytes(10), 'b.png': randomBytes(10), 'c.png': randomBytes(10) },
      deps: { lifecycle: { onPause: source(pause), onResume: source(resume) } },
    });
    t.sync.attachToController();
    [...pause].forEach((l) => l());
    t.controller.synced();
    await t.sync.settled();
    expect(t.controller.listings()).toBe(0);
    expect(t.sync.getStatus().state).toBe('disabled');

    [...resume].forEach((l) => l());
    // 第一張、第二張上傳中途進背景
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    t.port.gate = (op) => (op === 'upload' ? held : Promise.resolve());
    t.controller.synced();
    await vi.waitFor(() => expect(uploads(t.port)).toHaveLength(2));
    [...pause].forEach((l) => l());
    release();
    await t.sync.settled();
    expect(uploads(t.port)).toHaveLength(2);
    expect(cloudFiles(s)).toEqual(['a.png.e2ee', 'b.png.e2ee']);
    expect(t.sync.getStatus().state).toBe('disabled');

    [...resume].forEach((l) => l());
    t.controller.synced();
    await t.sync.settled();
    expect(cloudFiles(s)).toEqual(['a.png.e2ee', 'b.png.e2ee', 'c.png.e2ee']);
  });
});

describe('下載', () => {
  /** 在假雲端放 names（假加密），回傳原圖 */
  const seedCloud = (s: TestServer, names: string[], password = MASTER) => {
    const plain: Record<string, Uint8Array> = {};
    for (const n of names) {
      plain[n] = randomBytes(20 + n.length);
      putCloud(s, `${n}.e2ee`, fakeEncrypt(plain[n], password));
    }
    return plain;
  };

  it('電腦：每輪之後在背景一次一張下載缺的；畫面要的（ensureLocal）插到最前面，不用等背景的', async () => {
    const s = await startServer();
    const names = ['d1.png', 'd2.png', 'd3.png', 'd4.png'];
    const plain = seedCloud(s, names);
    const t = setup(s, { refs: names });
    const waiting = new Map<string, () => void>();
    t.port.gate = (op, name) => (op === 'download' ? new Promise<void>((r) => waiting.set(name, r)) : Promise.resolve());
    await t.sync.runPass();
    expect(t.sync.getStatus().missingLocal).toBe(4);
    await vi.waitFor(() => expect(downloads(t.port)).toEqual(['download:d1.png']));

    const onDemand = t.sync.ensureLocal('d4.png');
    await vi.waitFor(() => expect(downloads(t.port)).toEqual(['download:d1.png', 'download:d4.png']));
    waiting.get('d4.png')!();
    expect(await onDemand).toEqual({ ok: true, name: 'd4.png' });
    t.port.gate = async () => {};
    waiting.get('d1.png')!();
    await t.sync.settled();
    expect(downloads(t.port)).toEqual(['download:d1.png', 'download:d4.png', 'download:d2.png', 'download:d3.png']);
    for (const n of names) expect(t.port.files.get(n)).toEqual(plain[n]);
    expect(t.sync.getStatus().missingLocal).toBe(0);
  });

  it('手機 ensureLocal：只差大小寫的照 D6 找、存成資料要的名字；不安全、太大、解不開、雲端沒有、行動數據、沒網路各自回原因', async () => {
    const s = await startServer();
    const plain = seedCloud(s, ['cat.jpg', 'big.png']);
    putCloud(s, 'big.png.e2ee', fakeEncrypt(randomBytes(3000), MASTER));
    seedCloud(s, ['wrong.png'], 'another-test-master-password');
    const t = setup(s, {
      platform: 'phone',
      refs: ['Cat.JPG', 'big.png', 'wrong.png', 'later.png'],
      env: { connected: true, unmetered: true, freeBytes: null },
      deps: { maxDownloadBytes: 1000 },
    });
    await t.sync.runPass();
    // 手機不在背景下載
    expect(downloads(t.port)).toEqual([]);
    expect(t.sync.getStatus()).toMatchObject({ missingLocal: 3, missingEverywhere: 1 });

    expect(await t.sync.ensureLocal('Cat.JPG')).toEqual({ ok: true, name: 'Cat.JPG' });
    expect(t.port.files.get('Cat.JPG')).toEqual(plain['cat.jpg']);
    expect(await t.sync.ensureLocal('Cat.JPG')).toEqual({ ok: true, name: 'Cat.JPG' });
    expect(downloads(t.port)).toEqual(['download:Cat.JPG']);
    expect(await t.sync.ensureLocal('bad.')).toMatchObject({ ok: false, reason: 'unsafe' });

    expect(await t.sync.ensureLocal('big.png')).toMatchObject({ ok: false, reason: 'tooLarge' });
    expect(await t.sync.ensureLocal('big.png')).toMatchObject({ ok: false, reason: 'tooLarge' });
    expect(await t.sync.ensureLocal('wrong.png')).toMatchObject({ ok: false, reason: 'decryptFailed' });
    expect(downloads(t.port)).toEqual(['download:Cat.JPG', 'download:big.png', 'download:wrong.png']);
    expect(t.sync.getStatus()).toMatchObject({ tooLarge: 1, decryptFailed: 1, missingLocal: 2 });
    // 60 秒內都用同一份清單（這一輪列的）
    expect(t.controller.listings()).toBe(1);

    // 雲端沒有：找不到時重新列（5 秒內列過的不再列）
    t.clock.now += 6_000;
    expect(await t.sync.ensureLocal('later.png')).toMatchObject({ ok: false, reason: 'notInCloud' });
    expect(t.controller.listings()).toBe(2);
    const later = seedCloud(s, ['later.png'])['later.png'];
    t.clock.now += 1_000;
    expect(await t.sync.ensureLocal('later.png')).toMatchObject({ ok: false, reason: 'notInCloud' });
    expect(t.controller.listings()).toBe(2);
    t.clock.now += 5_000;
    expect(await t.sync.ensureLocal('later.png')).toEqual({ ok: true, name: 'later.png' });
    expect(t.port.files.get('later.png')).toEqual(later);
    expect(t.controller.listings()).toBe(3);

    // 只在 Wi-Fi 自動下載的（卡池格子）
    const moreNames = seedCloud(s, ['m.png']);
    t.controller.data = dataWith('m.png');
    t.port.env = { connected: true, unmetered: false, freeBytes: null };
    expect(await t.sync.ensureLocal('m.png', { autoDownload: 'unmetered' })).toMatchObject({ ok: false, reason: 'metered' });
    t.port.env = { connected: false, unmetered: false, freeBytes: null };
    expect(await t.sync.ensureLocal('m.png', { autoDownload: 'unmetered' })).toMatchObject({ ok: false, reason: 'offline' });
    t.port.env = { connected: true, unmetered: false, freeBytes: null };
    t.clock.now += 61_000;
    expect(await t.sync.ensureLocal('m.png', { autoDownload: 'always' })).toEqual({ ok: true, name: 'm.png' });
    expect(t.port.files.get('m.png')).toEqual(moreNames['m.png']);

    // 沒網路
    t.controller.transport.offline = true;
    t.clock.now += 61_000;
    expect(await t.sync.ensureLocal('nothere.png')).toMatchObject({ ok: false, reason: 'offline' });
  });

  it('手機「下載全部圖片」：行動數據、空間不夠時拒絕；中途換成行動數據就停，再按一次接著下載剩下的', async () => {
    const s = await startServer();
    const names = ['p1.png', 'p2.png', 'p3.png'];
    seedCloud(s, names);
    const t = setup(s, { platform: 'phone', refs: names, env: { connected: true, unmetered: false, freeBytes: null } });
    await t.sync.runPass();
    expect(t.sync.getStatus().downloadAll).toMatchObject({ state: 'idle', remaining: 3 });
    expect(t.sync.getStatus().downloadAll!.remainingBytes).toBeGreaterThan(0);

    expect(await t.sync.downloadAll()).toMatchObject({ state: 'refused', reason: 'metered' });
    t.port.env = { connected: true, unmetered: true, freeBytes: 100 * 1024 * 1024 };
    expect(await t.sync.downloadAll()).toMatchObject({ state: 'refused', reason: 'noSpace' });
    expect(downloads(t.port)).toEqual([]);

    t.port.env = { connected: true, unmetered: true, freeBytes: null };
    t.port.gate = async (op) => {
      // 第一張下載時換成行動數據
      if (op === 'download') t.port.env = { connected: true, unmetered: false, freeBytes: null };
    };
    expect(await t.sync.downloadAll()).toMatchObject({ state: 'paused', reason: 'metered', remaining: 2 });
    expect(downloads(t.port)).toHaveLength(1);

    t.port.gate = async () => {};
    t.port.env = { connected: true, unmetered: true, freeBytes: null };
    expect(await t.sync.downloadAll()).toMatchObject({ state: 'done', remaining: 0, remainingBytes: 0 });
    expect([...t.port.files.keys()].sort()).toEqual(names);
    expect(t.sync.getStatus().missingLocal).toBe(0);
  });

  it('電腦沒有「下載全部圖片」（回 null、狀態也是 null）', async () => {
    const s = await startServer();
    const t = setup(s);
    expect(await t.sync.downloadAll()).toBeNull();
    expect(t.sync.getStatus().downloadAll).toBeNull();
  });
});
