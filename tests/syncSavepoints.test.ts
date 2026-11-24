// 存檔點（src/sync/engine.ts 的 createSavepoint、listRestorePoints、restoreFrom、deleteSavepoint，
// 格式在 src/sync/savepoints.ts）對本機假雲端（scripts/mock-webdav.ts）：
// 有網路時本機和雲端各一份、沒網路時只存本機並在下次同步補傳、清單的順序、手動 20 個滿了回 'full'、
// 自動的留最新 5 個、讀回前自動建「還原前」、刪除時兩邊一起刪。內容都是編的測試資料。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { MAX_MANUAL_SAVEPOINTS, parseSavepointFileName, savepointFileName } from '../src/sync/cloudLayout.ts';
import type { SyncOutcome } from '../src/sync/engine.ts';
import { syncContentOf } from '../src/sync/index.ts';
import { PRE_RESTORE_SAVEPOINT_NAME, decodeSavepoint } from '../src/sync/savepoints.ts';
import type { LegacyRestorePointSource, SavepointRestorePoint } from '../src/sync/savepoints.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { TEST_MASTER_PASSWORD, TestDevice } from './syncEngineHarness.ts';
import { smallData } from './syncFixtures.ts';

let tmpRoot: string;
let server: MockWebDavServer;

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-savepoints-'));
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
afterEach(() => server.faults.clear());

const T = 60_000;

const cloudSavepoints = (): string[] => {
  const dir = path.join(server.davDir, 'LifeSync', 'savepoints');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

function expectSynced(outcome: SyncOutcome) {
  expect(outcome.status, JSON.stringify(outcome)).toBe('synced');
  return outcome as Extract<SyncOutcome, { status: 'synced' }>;
}

/** 每次讀時間都往後 1 秒（存檔點檔名到秒，這樣每個都不同秒） */
function steppingNow(start = Date.now()): () => number {
  let t = start;
  return () => (t += 1000);
}

async function convertedDevice(data: LifeSyncData = smallData(1)): Promise<TestDevice> {
  const d = new TestDevice({ serverUrl: server.url, data, now: steppingNow() });
  expectSynced(await d.engine.sync());
  return d;
}

const addNote = (id: string) => (d: LifeSyncData): LifeSyncData => ({ ...d, notes: [...d.notes, { id, title: id, content: id }] });

async function created(p: Promise<unknown>): Promise<{ savepoint: SavepointRestorePoint; uploaded: boolean }> {
  const r = (await p) as { status: string };
  expect(r.status, JSON.stringify(r)).toBe('created');
  return r as unknown as { savepoint: SavepointRestorePoint; uploaded: boolean };
}

describe('creating save points', () => {
  it('online: syncs first, then stores the merged content locally and in /LifeSync/savepoints/', async () => {
    const a = await convertedDevice();
    const b = new TestDevice({ serverUrl: server.url, data: smallData(2) });
    expectSynced(await b.engine.sync());
    b.edit(addNote('from-b'));
    expectSynced(await b.engine.sync());

    const { savepoint, uploaded } = await created(a.engine.createSavepoint({ name: '週末前' }));
    expect(uploaded).toBe(true);
    expect(savepoint).toMatchObject({ kind: 'manual', name: '週末前', nameKnown: true, local: true, cloud: true, pending: false, onlyThisDevice: false, deviceId: a.deviceId });
    expect(cloudSavepoints()).toEqual([savepoint.id]);
    expect(a.store.files.get(savepoint.id)?.pending).toBe(false);

    const bytes = fs.readFileSync(path.join(server.davDir, 'LifeSync', 'savepoints', savepoint.id));
    const decoded = await decodeSavepoint(bytes, TEST_MASTER_PASSWORD);
    expect(decoded.info).toMatchObject({ name: '週末前', kind: 'manual', deviceId: a.deviceId, onlyThisDevice: false });
    // 先同步過：B 的筆記在裡面；名稱不在檔名裡
    expect((decoded.content.notes as { id: string }[]).some((n) => n.id === 'from-b')).toBe(true);
    expect(decoded.content).toEqual(a.content());
    expect(savepoint.id).not.toContain('週末前');
  }, T);

  it('offline: stored locally as pending (this device only), uploaded on the next successful sync', async () => {
    const a = await convertedDevice();
    a.transport.offline = true;
    const { savepoint, uploaded } = await created(a.engine.createSavepoint({ name: '沒網路' }));
    expect(uploaded).toBe(false);
    expect(savepoint).toMatchObject({ local: true, cloud: false, pending: true, onlyThisDevice: true });
    expect(cloudSavepoints()).toEqual([]);

    a.transport.offline = false;
    const outcome = expectSynced(await a.engine.sync());
    expect(outcome.stats.savepointsUploaded).toBe(1);
    expect(cloudSavepoints()).toEqual([savepoint.id]);
    expect(a.store.files.get(savepoint.id)?.pending).toBe(false);
    const list = await a.engine.listRestorePoints();
    expect(list.points[0]).toMatchObject({ id: savepoint.id, cloud: true, local: true, pending: false, onlyThisDevice: true });
  }, T);

  it('20 manual save points: the 21st returns full (nothing deleted); replace overwrites the chosen one', async () => {
    const a = await convertedDevice();
    const ids: string[] = [];
    for (let i = 0; i < MAX_MANUAL_SAVEPOINTS; i++) ids.push((await created(a.engine.createSavepoint({ name: `第 ${i} 個` }))).savepoint.id);
    // 自動的不算在 20 個裡
    await created(a.engine.createSavepoint({ kind: 'auto', name: PRE_RESTORE_SAVEPOINT_NAME }));

    const full = await a.engine.createSavepoint({ name: '第 21 個' });
    expect(full.status).toBe('full');
    if (full.status !== 'full') return;
    expect(full.manual.map((s) => s.id).sort()).toEqual([...ids].sort());
    expect(full.manual.find((s) => s.id === ids[0])?.name).toBe('第 0 個');
    expect(cloudSavepoints().filter((n) => parseSavepointFileName(n)?.kind === 'manual')).toHaveLength(MAX_MANUAL_SAVEPOINTS);

    const replaced = await created(a.engine.createSavepoint({ name: '取代第 0 個', replace: ids[0] }));
    const manual = cloudSavepoints().filter((n) => parseSavepointFileName(n)?.kind === 'manual');
    expect(manual).toHaveLength(MAX_MANUAL_SAVEPOINTS);
    expect(manual).toContain(replaced.savepoint.id);
    expect(manual).not.toContain(ids[0]);
    expect(a.store.files.has(ids[0])).toBe(false);
  }, 120_000);

  describe('offline: the 20 limit counts the known cloud list, and replacing deletes the old one later', () => {
    const OTHER = 'abcdef012345';
    /** 雲端放 n 個另一台的手動存檔點（只看檔名算上限；內容不必解得開） */
    const seedCloudManual = (n: number): string[] => {
      const dir = path.join(server.davDir, 'LifeSync', 'savepoints');
      fs.mkdirSync(dir, { recursive: true });
      const names = Array.from({ length: n }, (_, i) => savepointFileName(OTHER, new Date(Date.UTC(2026, 0, 1, 0, 0, i)), 'manual'));
      for (const name of names) fs.writeFileSync(path.join(dir, name), 'x');
      return names;
    };
    const manualIn = (names: string[]) => names.filter((n) => parseSavepointFileName(n)?.kind === 'manual');

    it('offline after seeing 20 in the cloud: full instead of a 21st', async () => {
      const a = await convertedDevice();
      seedCloudManual(MAX_MANUAL_SAVEPOINTS - 1);
      const own = (await created(a.engine.createSavepoint({ name: '第 20 個' }))).savepoint;
      a.transport.offline = true;
      const full = await a.engine.createSavepoint({ name: '離線第 21 個' });
      expect(full.status).toBe('full');
      if (full.status !== 'full') return;
      expect(full.manual).toHaveLength(MAX_MANUAL_SAVEPOINTS);
      expect(full.manual.find((s) => s.id === own.id)).toMatchObject({ local: true, cloud: true });
      expect([...a.store.files.keys()]).toEqual([own.id]);
    }, T);

    it('offline replace: the old one disappears now and its cloud copy is deleted on the next sync', async () => {
      const a = await convertedDevice();
      const others = seedCloudManual(MAX_MANUAL_SAVEPOINTS - 2);
      const own = (await created(a.engine.createSavepoint({ name: '自己的' }))).savepoint;
      const own2 = (await created(a.engine.createSavepoint({ name: '自己的 2' }))).savepoint;
      a.transport.offline = true;

      // 換掉另一台的（只在雲端）和自己已上傳的各一個
      const r1 = await created(a.engine.createSavepoint({ name: '換掉另一台的', replace: others[0] }));
      const r2 = await created(a.engine.createSavepoint({ name: '換掉自己的', replace: own.id }));
      expect([r1.uploaded, r2.uploaded]).toEqual([false, false]);
      expect(a.store.files.has(own.id)).toBe(false);
      const offlineList = (await a.engine.listRestorePoints()).points.map((p) => p.id);
      expect(offlineList).not.toContain(own.id);
      expect(offlineList).toContain(own2.id);
      // 還是滿的：不會因為離線而超過 20 個
      expect((await a.engine.createSavepoint({ name: '再一個' })).status).toBe('full');
      // 雲端那兩份還在（連不上）
      expect(cloudSavepoints()).toEqual(expect.arrayContaining([others[0], own.id]));

      a.transport.offline = false;
      expectSynced(await a.engine.sync());
      const cloud = cloudSavepoints();
      expect(cloud).not.toContain(others[0]);
      expect(cloud).not.toContain(own.id);
      expect(cloud).toEqual(expect.arrayContaining([r1.savepoint.id, r2.savepoint.id, own2.id]));
      expect(manualIn(cloud)).toHaveLength(MAX_MANUAL_SAVEPOINTS);
      // 記號清掉了
      expect((await a.store.list()).filter((e) => e.deleting)).toEqual([]);
    }, T);

    it('cloud delete still failing at the next sync: the mark stays and is retried', async () => {
      const a = await convertedDevice();
      const own = (await created(a.engine.createSavepoint({ name: '舊的' }))).savepoint;
      a.transport.offline = true;
      await created(a.engine.createSavepoint({ name: '新的', replace: own.id }));
      a.transport.offline = false;
      server.faults.add({ method: 'DELETE', path: `/LifeSync/savepoints/${own.id}`, times: 1, action: { type: 'status', status: 503 } });
      expectSynced(await a.engine.sync());
      expect(cloudSavepoints()).toContain(own.id);
      expect((await a.store.list()).filter((e) => e.deleting).map((e) => e.name)).toEqual([own.id]);
      expect((await a.engine.listRestorePoints()).points.map((p) => p.id)).not.toContain(own.id);
      expectSynced(await a.engine.sync());
      expect(cloudSavepoints()).not.toContain(own.id);
      expect(await a.store.list()).not.toContainEqual(expect.objectContaining({ name: own.id }));
    }, T);
  });

  it('replace only takes a manual save point: naming an auto one never deletes it', async () => {
    const a = await convertedDevice();
    const auto = (await created(a.engine.createSavepoint({ kind: 'auto', name: PRE_RESTORE_SAVEPOINT_NAME }))).savepoint;
    // 沒滿：照常建立新的，自動的那個還在
    const made = await created(a.engine.createSavepoint({ name: '新的', replace: auto.id }));
    expect(cloudSavepoints()).toEqual([auto.id, made.savepoint.id].sort());
    // 自動存檔點也不能拿 replace 去刪別的
    const manual = made.savepoint.id;
    await created(a.engine.createSavepoint({ kind: 'auto', name: PRE_RESTORE_SAVEPOINT_NAME, replace: manual }));
    expect(cloudSavepoints()).toContain(manual);
    expect(a.store.files.has(manual)).toBe(true);
    expect(cloudSavepoints()).toContain(auto.id);
  }, T);

  it('replace only takes a manual save point: when full, naming an auto one still returns full', async () => {
    const a = await convertedDevice();
    const dir = path.join(server.davDir, 'LifeSync', 'savepoints');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < MAX_MANUAL_SAVEPOINTS; i++) {
      fs.writeFileSync(path.join(dir, savepointFileName('abcdef012345', new Date(Date.UTC(2026, 0, 1, 0, 0, i)), 'manual')), 'x');
    }
    const auto = (await created(a.engine.createSavepoint({ kind: 'auto', name: PRE_RESTORE_SAVEPOINT_NAME }))).savepoint;
    expect((await a.engine.createSavepoint({ name: '第 21 個', replace: auto.id })).status).toBe('full');
    expect(cloudSavepoints()).toContain(auto.id);
    expect(a.store.files.has(auto.id)).toBe(true);
  }, T);

  it('auto save points keep only the newest 5 (local and cloud); manual ones are never pruned', async () => {
    const a = await convertedDevice();
    const manual = (await created(a.engine.createSavepoint({ name: '手動' }))).savepoint.id;
    const autos: string[] = [];
    for (let i = 0; i < 7; i++) autos.push((await created(a.engine.createSavepoint({ kind: 'auto', name: PRE_RESTORE_SAVEPOINT_NAME }))).savepoint.id);
    const keep = autos.slice(2).sort();
    expect(cloudSavepoints()).toEqual([...keep, manual].sort());
    expect([...a.store.files.keys()].sort()).toEqual([...keep, manual].sort());
  }, T);
});

describe('listing, restoring and deleting', () => {
  it('lists manual, then auto, then automatic versions, then legacy entries', async () => {
    let t = Date.UTC(2026, 10, 20, 8, 0, 0);
    const a = new TestDevice({
      serverUrl: server.url,
      data: smallData(1),
      now: () => (t += 1000),
      engine: {
        legacyRestorePoints: async (): Promise<LegacyRestorePointSource[]> => [
          { id: 'lifesync_backup_e2ee.dat', label: '舊的雲端備份', time: null, load: async () => smallData(9) },
        ],
      },
    });
    expectSynced(await a.engine.sync());
    a.edit(addNote('n1'));
    t += 11 * 60_000;
    expectSynced(await a.engine.sync()); // 存一份舊版
    const m1 = (await created(a.engine.createSavepoint({ name: 'M1' }))).savepoint.id;
    const auto1 = (await created(a.engine.createSavepoint({ kind: 'auto', name: PRE_RESTORE_SAVEPOINT_NAME }))).savepoint.id;
    const m2 = (await created(a.engine.createSavepoint({ name: 'M2' }))).savepoint.id;

    const list = await a.engine.listRestorePoints();
    expect(list.cloudAvailable).toBe(true);
    expect(list.points.map((p) => `${p.type}:${p.type === 'savepoint' ? p.kind : ''}:${p.id}`)).toEqual([
      `savepoint:manual:${m2}`,
      `savepoint:manual:${m1}`,
      `savepoint:auto:${auto1}`,
      expect.stringMatching(new RegExp(`^version::${a.deviceId}\\.prev-`)),
      'legacy::lifesync_backup_e2ee.dat',
    ]);
    expect(list.points.slice(0, 3).map((p) => (p as SavepointRestorePoint).name)).toEqual(['M2', 'M1', PRE_RESTORE_SAVEPOINT_NAME]);
    expect(list.points[4]).toMatchObject({ type: 'legacy', legacy: true, label: '舊的雲端備份' });

    // 沒網路：只列本機的存檔點和舊的雲端備份
    a.transport.offline = true;
    const offline = await a.engine.listRestorePoints();
    expect(offline.cloudAvailable).toBe(false);
    expect(offline.points.map((p) => p.type)).toEqual(['savepoint', 'savepoint', 'savepoint', 'legacy']);
  }, T);

  it("another device's save points are listed without downloading; names only when asked for", async () => {
    const a = await convertedDevice();
    const { savepoint } = await created(a.engine.createSavepoint({ name: 'A 的存檔點' }));
    const b = new TestDevice({ serverUrl: server.url, data: smallData(2) });
    expectSynced(await b.engine.sync());
    b.transport.resetCounts();
    const plain = await b.engine.listRestorePoints();
    expect(plain.points[0]).toMatchObject({ id: savepoint.id, local: false, cloud: true, name: null, nameKnown: false, deviceId: a.deviceId });
    expect(b.transport.counts.get).toBe(0);
    const named = await b.engine.listRestorePoints({ fetchRemoteNames: true });
    expect(named.points[0]).toMatchObject({ name: 'A 的存檔點', nameKnown: true });
    // 解過一次就記住
    b.transport.resetCounts();
    expect((await b.engine.listRestorePoints()).points[0]).toMatchObject({ name: 'A 的存檔點' });
    expect(b.transport.counts.get).toBe(0);
  }, T);

  it('restoreFrom returns the saved content and first creates an automatic 還原前 save point of the current state', async () => {
    const a = await convertedDevice();
    const before = a.content();
    const { savepoint } = await created(a.engine.createSavepoint({ name: '改之前' }));
    a.edit(addNote('after-savepoint'));
    const current = a.content();

    const restored = await a.engine.restoreFrom(savepoint);
    expect(restored.content).toEqual(before);
    expect(restored.preRestore).toMatchObject({ kind: 'auto', name: PRE_RESTORE_SAVEPOINT_NAME });
    const preBytes = a.store.files.get(restored.preRestore.id)!.bytes;
    expect((await decodeSavepoint(preBytes, TEST_MASTER_PASSWORD)).content).toEqual(current);

    // 從另一台（只在雲端）的存檔點、自動舊版、舊的雲端備份也能讀回
    const b = new TestDevice({ serverUrl: server.url, data: smallData(2), now: steppingNow() });
    expectSynced(await b.engine.sync());
    const fromCloud = await b.engine.restoreFrom(savepoint);
    expect(fromCloud.content).toEqual(before);
    const legacy = await b.engine.restoreFrom({ type: 'legacy', legacy: true, id: 'old', label: '舊', time: null, load: async () => ({ legacy: true }) });
    expect(legacy.content).toEqual({ legacy: true });
  }, T);

  it('restoreFrom an automatic version', async () => {
    let t = Date.UTC(2026, 10, 20, 8, 0, 0);
    const a = new TestDevice({ serverUrl: server.url, data: smallData(1), now: () => (t += 1000) });
    expectSynced(await a.engine.sync());
    const first = a.content();
    a.edit(addNote('later'));
    t += 11 * 60_000;
    expectSynced(await a.engine.sync());
    const version = (await a.engine.listRestorePoints()).points.find((p) => p.type === 'version');
    expect(version).toBeDefined();
    const restored = await a.engine.restoreFrom(version!);
    expect(syncContentOf(restored.content as object)).toEqual(first);
  }, T);

  it('deleteSavepoint removes the local and the cloud copy; offline it refuses instead of half-deleting', async () => {
    const a = await convertedDevice();
    const { savepoint } = await created(a.engine.createSavepoint({ name: '要刪的' }));
    const keep = (await created(a.engine.createSavepoint({ name: '留著' }))).savepoint;

    a.transport.offline = true;
    expect(await a.engine.deleteSavepoint(savepoint.id)).toMatchObject({ status: 'offline', code: 'NETWORK' });
    expect(a.store.files.has(savepoint.id)).toBe(true);
    expect(cloudSavepoints()).toContain(savepoint.id);
    // 還沒上傳過的（等待上傳）沒網路也能刪
    const pending = (await created(a.engine.createSavepoint({ name: '沒傳上去的' }))).savepoint;
    expect(await a.engine.deleteSavepoint(pending.id)).toEqual({ status: 'deleted', local: true, cloud: false });
    expect(a.store.files.has(pending.id)).toBe(false);

    a.transport.offline = false;
    expect(await a.engine.deleteSavepoint(savepoint.id)).toEqual({ status: 'deleted', local: true, cloud: true });
    expect(a.store.files.has(savepoint.id)).toBe(false);
    expect(cloudSavepoints()).toEqual([keep.id]);
    const ids = (await a.engine.listRestorePoints()).points.map((p) => p.id);
    expect(ids).toEqual([keep.id]);
  }, T);

  it('save point names never reach the cloud in plain text and the path guard stays inside /LifeSync/', async () => {
    const a = await convertedDevice();
    const { savepoint } = await created(a.engine.createSavepoint({ name: '秘密的名字' }));
    const bytes = fs.readFileSync(path.join(server.davDir, 'LifeSync', 'savepoints', savepoint.id));
    expect(Buffer.from(bytes).includes(Buffer.from('秘密的名字'))).toBe(false);
    expect(a.transport.log.every((r) => r.path.startsWith('/LifeSync/'))).toBe(true);
  }, T);
});
