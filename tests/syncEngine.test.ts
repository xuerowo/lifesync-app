// 同步引擎（src/sync/engine.ts）對本機假雲端（scripts/mock-webdav.ts）的整段流程：
// 第一台轉換、第二台加入、另一組資料擋下、主密碼不對不轉換、複製資料夾後換代號、雲端不支援 COPY/MOVE、
// 每一步出錯後重試會收斂、舊版依時間保留、時間差提醒、沒變的檔不重新下載、兩台輪流同步會收斂。
// 內容都是編的測試資料；只連 127.0.0.1 上的假雲端。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { canonicalJson } from '../src/sync/canonical.ts';
import { decodeLsync } from '../src/sync/cloudFile.ts';
import { parseVersionFileName, selectVersionsToKeep } from '../src/sync/cloudLayout.ts';
import { convertLegacy } from '../src/sync/convert.ts';
import { LARGE_UPLOAD_WARN_BYTES, MAX_DEVICE_FILE_BYTES } from '../src/sync/engine.ts';
import type { SyncOutcome } from '../src/sync/engine.ts';
import { SYNC_META_KEY } from '../src/sync/format.ts';
import { createClock } from '../src/sync/hlc.ts';
import { syncContentOf } from '../src/sync/index.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { TEST_MASTER_PASSWORD, TestDevice, memoryIdentity } from './syncEngineHarness.ts';
import { smallData } from './syncFixtures.ts';

let tmpRoot: string;
let server: MockWebDavServer;

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-sync-engine-'));
  server = await startMockWebDav({ root: tmpRoot, port: 0 });
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(server.davDir, { recursive: true, force: true });
  fs.mkdirSync(server.davDir, { recursive: true });
  // 舊的雲端檔案：新同步絕對不能碰
  fs.writeFileSync(path.join(server.davDir, 'lifesync_backup_e2ee.dat'), 'old backup');
  fs.mkdirSync(path.join(server.davDir, 'gallery'));
  fs.writeFileSync(path.join(server.davDir, 'gallery', 'cat.jpg'), 'cat');
});
afterEach(() => server.faults.clear());

const T = 60_000;

/** 雲端某個資料夾裡的檔名（照字母排） */
const cloudFiles = (dir: string, s: MockWebDavServer = server): string[] => {
  const full = path.join(s.davDir, ...dir.split('/').filter(Boolean));
  return fs.existsSync(full) ? fs.readdirSync(full).sort() : [];
};

const readCloud = (file: string, s: MockWebDavServer = server) => fs.readFileSync(path.join(s.davDir, ...file.split('/').filter(Boolean)));

function expectSynced(outcome: SyncOutcome): Extract<SyncOutcome, { status: 'synced' }> {
  expect(outcome.status, JSON.stringify(outcome)).toBe('synced');
  return outcome as Extract<SyncOutcome, { status: 'synced' }>;
}

/** 帶一組假的雲端設定（含密碼），確認不會被上傳 */
const withCloudConfig = (data: LifeSyncData): LifeSyncData =>
  ({ ...data, cloudConfig: { url: 'https://example.invalid/dav', username: 'someone', password: 'fake-cloud-password' } }) as LifeSyncData;

const device = (data: LifeSyncData | Record<string, unknown> = smallData(), extra: Partial<ConstructorParameters<typeof TestDevice>[0]> = {}, s = server) =>
  new TestDevice({ serverUrl: s.url, data, ...extra });

const renameFirstTask = (title: string) => (d: LifeSyncData): LifeSyncData => ({
  ...d,
  subTasks: d.subTasks.map((t, i) => (i === 0 ? { ...t, title } : t)),
});

const addNote = (id: string, title: string) => (d: LifeSyncData): LifeSyncData => ({
  ...d,
  notes: [...d.notes, { id, title, content: `${title} 的內容`, createdAt: '2026-11-20T00:00:00.000Z' }],
});

const addTickets = (n: number) => (d: LifeSyncData): LifeSyncData => ({ ...d, lotteryTickets: (d.lotteryTickets || 0) + n });

/** 兩台輪流同步直到內容一樣（最多 4 輪） */
async function converge(...devices: TestDevice[]): Promise<void> {
  for (let round = 0; round < 4; round++) {
    for (const d of devices) expectSynced(await d.engine.sync());
    if (devices.every((d) => canonicalJson(d.content()) === canonicalJson(devices[0].content()))) return;
  }
  throw new Error('devices did not converge');
}

describe('first device and joining', () => {
  it('converts the first device when the cloud has no sync files, uploads only shared content', async () => {
    const a = device(withCloudConfig(smallData(1)));
    const outcome = expectSynced(await a.engine.sync());
    expect(outcome.started).toBe('convert');
    expect(a.session).not.toBeNull();
    expect(cloudFiles('LifeSync')).toEqual(['sync']);
    expect(cloudFiles('LifeSync/sync')).toEqual([`${a.deviceId}.lsync`, 'versions']);
    const { doc, header } = await decodeLsync(readCloud(`LifeSync/sync/${a.deviceId}.lsync`), TEST_MASTER_PASSWORD);
    expect(header.dataSetId).toBe(a.session!.head.dataSetId);
    expect('cloudConfig' in doc).toBe(false);
    expect(JSON.stringify(doc)).not.toContain('fake-cloud-password');
    expect(syncContentOf(doc)).toEqual(a.content());
    expect(a.identity.value.lastUploadedHash).toMatch(/^[0-9a-f]{64}$/);
    // 舊的雲端檔案沒被碰
    expect(fs.readFileSync(path.join(server.davDir, 'lifesync_backup_e2ee.dat'), 'utf8')).toBe('old backup');
    expect(cloudFiles('gallery')).toEqual(['cat.jpg']);
    // 只用 /LifeSync/ 底下的路徑
    expect(a.transport.log.every((r) => r.path.startsWith('/LifeSync/'))).toBe(true);

    // 沒有變動：不上傳；第三次連自己的檔都不必再下載
    expectSynced(await a.engine.sync());
    a.transport.resetCounts();
    const third = expectSynced(await a.engine.sync());
    expect(a.transport.counts.put).toBe(0);
    expect(a.transport.counts.get).toBe(0);
    expect(third.stats.uploaded).toBe(false);
  }, T);

  it('a second device joins the existing data set (local data snapshotted, then replaced)', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const b = device(withCloudConfig(smallData(2)));
    const joined = expectSynced(await b.engine.sync());
    expect(joined.started).toBe('join');
    expect(b.snapshots).toHaveLength(1);
    expect(b.session!.head.dataSetId).toBe(a.session!.head.dataSetId);
    expect(b.deviceId).not.toBe(a.deviceId);
    expect(b.content()).toEqual(a.content());
    // 這台只屬於自己的設定留著
    expect((b.data.cloudConfig as { password: string }).password).toBe('fake-cloud-password');
    expect(cloudFiles('LifeSync/sync')).toEqual([`${a.deviceId}.lsync`, `${b.deviceId}.lsync`, 'versions'].sort());

    a.edit(renameFirstTask('A 改的名字'));
    b.edit(addNote('note-from-b', 'B 的筆記'));
    await converge(a, b);
    expect((a.data as unknown as LifeSyncData).subTasks[0].title).toBe('A 改的名字');
    expect((a.data as unknown as LifeSyncData).notes.some((n) => n.id === 'note-from-b')).toBe(true);
  }, T);

  it('lets the host decline a join (e.g. to ask the user first) without touching anything', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const b = device(smallData(2), { adoptAnswer: () => 'declined' });
    const before = b.data;
    const outcome = await b.engine.sync();
    expect(outcome).toMatchObject({ status: 'blocked', reason: 'adoptDeclined' });
    expect(b.session).toBeNull();
    expect(b.data).toBe(before);
    expect(cloudFiles('LifeSync/sync')).toEqual([`${a.deviceId}.lsync`, 'versions']);
  }, T);

  it('a wrong master password blocks joining and never creates a second data set', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const b = device(smallData(2), { password: 'not-the-master-password' });
    const outcome = await b.engine.sync();
    expect(outcome).toMatchObject({ status: 'blocked', reason: 'wrongPassword' });
    expect(outcome.notices).toContainEqual({ kind: 'undecryptableFile', file: `/LifeSync/sync/${a.deviceId}.lsync`, code: 'LSYNC_WRONG_PASSWORD' });
    expect(b.session).toBeNull();
    expect(b.adopts).toHaveLength(0);
    expect(cloudFiles('LifeSync/sync')).toEqual([`${a.deviceId}.lsync`, 'versions']);
    // 再試一次也一樣
    expect(await b.engine.sync()).toMatchObject({ status: 'blocked', reason: 'wrongPassword' });
    expect(cloudFiles('LifeSync/sync')).toEqual([`${a.deviceId}.lsync`, 'versions']);
  }, T);

  it('an unreadable file in the listing blocks conversion/joining (decided from the listing, not from what decrypts)', async () => {
    fs.mkdirSync(path.join(server.davDir, 'LifeSync', 'sync', 'versions'), { recursive: true });
    fs.writeFileSync(path.join(server.davDir, 'LifeSync', 'sync', '0123456789ab.lsync'), 'LSYNC garbage');
    const a = device(smallData(1));
    const outcome = await a.engine.sync();
    expect(outcome).toMatchObject({ status: 'blocked', reason: 'cloudUnreadable' });
    expect(a.session).toBeNull();
    expect(cloudFiles('LifeSync/sync')).toEqual(['0123456789ab.lsync', 'versions']);
  }, T);

  it("another device's first upload in progress (recent temp file only) blocks conversion; an old leftover does not", async () => {
    const dir = path.join(server.davDir, 'LifeSync', 'sync');
    fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
    const tmp = path.join(dir, '0123456789ab.lsync.tmp');
    fs.writeFileSync(tmp, 'partial');
    const a = device(smallData(1));
    expect(await a.engine.sync()).toMatchObject({ status: 'blocked', reason: 'cloudBusy' });
    expect(a.session).toBeNull();
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(tmp, old, old);
    expect(expectSynced(await a.engine.sync()).started).toBe('convert');
  }, T);

  it('a failed listing blocks conversion', async () => {
    server.faults.add({ method: 'PROPFIND', action: { type: 'status', status: 500 } });
    const a = device(smallData(1));
    const outcome = await a.engine.sync();
    expect(outcome).toMatchObject({ status: 'error', step: 'list', code: 'SERVER_ERROR' });
    expect(a.session).toBeNull();
  }, T);
});

describe('different data sets', () => {
  /** 在別處轉換過、屬於另一組資料的裝置（資料檔 + 身分檔） */
  function convertedElsewhere(data: LifeSyncData): TestDevice {
    const idn = memoryIdentity();
    const conv = convertLegacy(data, idn.value.deviceId, createClock({ deviceId: idn.value.deviceId }));
    const payload = { ...conv.content, [SYNC_META_KEY]: conv.meta };
    return new TestDevice({ serverUrl: server.url, fromFile: { payload, identity: idn.value } });
  }

  it('blocks a device of another data set, then resolves by the user choice', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const c = convertedElsewhere(smallData(3));
    expect(c.session!.head.dataSetId).not.toBe(a.session!.head.dataSetId);

    const blocked = await c.engine.sync();
    expect(blocked).toMatchObject({ status: 'blocked', reason: 'differentDataSet' });
    expect(blocked.notices).toContainEqual({ kind: 'differentDataSet', file: `/LifeSync/sync/${a.deviceId}.lsync`, dataSetId: a.session!.head.dataSetId });
    expect(cloudFiles('LifeSync/sync')).toEqual([`${a.deviceId}.lsync`, 'versions']);
    expectSynced(await a.engine.sync());

    // C 選「用這台的」：A 那組的檔移到 versions/（留著），C 上傳
    const kept = expectSynced(await c.engine.resolveDataSetConflict('useLocal'));
    expect(kept.stats.uploaded).toBe(true);
    expect(cloudFiles('LifeSync/sync')).toEqual([`${c.deviceId}.lsync`, 'versions'].sort());
    expect(cloudFiles('LifeSync/sync/versions')).toEqual([expect.stringMatching(new RegExp(`^${a.deviceId}\\.prev-`))]);

    // A 這時看到另一組 → 擋下；A 選「用雲端的」：拍快照、換成 C 那組、換新代號
    expect(await a.engine.sync()).toMatchObject({ status: 'blocked', reason: 'differentDataSet' });
    const oldA = a.deviceId;
    const switched = expectSynced(await a.engine.resolveDataSetConflict('useCloud'));
    expect(switched.started).toBe('join');
    expect(a.snapshots).toHaveLength(1);
    expect(a.deviceId).not.toBe(oldA);
    expect(a.session!.head.dataSetId).toBe(c.session!.head.dataSetId);
    expect(a.content()).toEqual(c.content());
    expect(cloudFiles('LifeSync/sync')).toEqual([`${a.deviceId}.lsync`, `${c.deviceId}.lsync`, 'versions'].sort());
    await converge(a, c);
  }, T);

  it('"use cloud" whose archive step fails changes nothing; a retry switches once, and choosing again never switches back', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const c = convertedElsewhere(smallData(3));
    expect(await c.engine.sync()).toMatchObject({ status: 'blocked', reason: 'differentDataSet' });
    // C 這組也要有檔在雲端：C 先「用這台的」把 A 的移走，A 再上傳一次自己的（兩組都在雲端）
    expectSynced(await c.engine.resolveDataSetConflict('useLocal'));
    const aSet = a.session!.head.dataSetId;
    const cSet = c.session!.head.dataSetId;
    const oldA = a.deviceId;
    fs.copyFileSync(
      path.join(server.davDir, 'LifeSync', 'sync', 'versions', cloudFiles('LifeSync/sync/versions')[0]),
      path.join(server.davDir, 'LifeSync', 'sync', `${oldA}.lsync`),
    );
    expect(await a.engine.sync()).toMatchObject({ status: 'blocked', reason: 'differentDataSet' });

    // A 選「用雲端的」，但移走 A 自己那組的檔時 DELETE 回 503：什麼都不換，身分檔的代號也不換
    server.faults.add({ method: 'DELETE', path: `/LifeSync/sync/${oldA}.lsync`, times: 1, action: { type: 'status', status: 503 } });
    const failed = await a.engine.resolveDataSetConflict('useCloud');
    expect(failed).toMatchObject({ status: 'error', step: 'archive' });
    expect(a.session!.head.dataSetId).toBe(aSet);
    expect(a.deviceId).toBe(oldA);
    expect(a.identity.value.deviceId).toBe(oldA);
    expect(a.adopts.filter((r) => r.kind === 'join')).toHaveLength(0);
    expect(cloudFiles('LifeSync/sync')).toContain(`${oldA}.lsync`);

    // 再選一次：移好了才換上 C 那組、才換代號；A 原本那組記成放棄的
    const switched = expectSynced(await a.engine.resolveDataSetConflict('useCloud'));
    expect(switched.started).toBe('join');
    expect(a.session!.head.dataSetId).toBe(cSet);
    expect(a.deviceId).not.toBe(oldA);
    expect(a.identity.value.deviceId).toBe(a.deviceId);
    expect(a.identity.value.abandonedDataSets).toEqual([aSet]);
    expect(cloudFiles('LifeSync/sync')).toEqual([`${a.deviceId}.lsync`, `${c.deviceId}.lsync`, 'versions'].sort());

    // 雲端又出現 A 舊那組的檔（例如沒清掉的、第三台還在用舊那組）：不擋同步、不合併；再按「用雲端的」也不會換回去
    fs.copyFileSync(
      path.join(server.davDir, 'LifeSync', 'sync', 'versions', cloudFiles('LifeSync/sync/versions').find((n) => n.startsWith(oldA))!),
      path.join(server.davDir, 'LifeSync', 'sync', `${oldA}.lsync`),
    );
    expectSynced(await a.engine.sync());
    const again = expectSynced(await a.engine.resolveDataSetConflict('useCloud'));
    expect(again.started).toBeUndefined();
    expect(a.session!.head.dataSetId).toBe(cSet);
    expect(cloudFiles('LifeSync/sync')).toContain(`${c.deviceId}.lsync`);
    // （C 沒有放棄過 A 舊那組，看到它一樣會擋下讓用戶選；這裡先清掉再比較兩台）
    fs.rmSync(path.join(server.davDir, 'LifeSync', 'sync', `${oldA}.lsync`));
    await converge(a, c);
  }, T);

  it('archiving does not trust COPY "already exists" (412): it copies under another name and checks the copy before deleting', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const c = convertedElsewhere(smallData(3));
    const original = readCloud(`LifeSync/sync/${a.deviceId}.lsync`);
    server.faults.add({ method: 'COPY', times: 1, action: { type: 'status', status: 412 } });
    expectSynced(await c.engine.resolveDataSetConflict('useLocal'));
    const versions = cloudFiles('LifeSync/sync/versions').filter((n) => n.startsWith(a.deviceId));
    expect(versions).toHaveLength(1);
    expect(readCloud(`LifeSync/sync/versions/${versions[0]}`).equals(original)).toBe(true);
    expect(cloudFiles('LifeSync/sync')).not.toContain(`${a.deviceId}.lsync`);
  }, T);

  it('archiving keeps the original when no verified copy could be made', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const c = convertedElsewhere(smallData(3));
    server.faults.add({ method: 'COPY', action: { type: 'status', status: 412 } });
    const outcome = await c.engine.resolveDataSetConflict('useLocal');
    expect(outcome).toMatchObject({ status: 'error', step: 'archive', code: 'ARCHIVE_UNVERIFIED' });
    expect(cloudFiles('LifeSync/sync')).toContain(`${a.deviceId}.lsync`);
  }, T);
});

describe('file size limits', () => {
  const placeOversizeFile = (deviceId: string) => {
    const dir = path.join(server.davDir, 'LifeSync', 'sync');
    fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
    fs.writeFileSync(path.join(dir, `${deviceId}.lsync`), Buffer.alloc(MAX_DEVICE_FILE_BYTES + 1));
  };

  it('an oversize device file is skipped with a notice (not downloaded); everything else still syncs', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const b = device(smallData(2));
    expectSynced(await b.engine.sync());
    placeOversizeFile('0123456789ab');
    b.edit(addNote('note-b', 'B 的筆記'));
    a.transport.resetCounts();
    expectSynced(await b.engine.sync());
    const outcome = expectSynced(await a.engine.sync());
    expect(outcome.notices).toContainEqual({ kind: 'fileTooLarge', file: '/LifeSync/sync/0123456789ab.lsync', size: MAX_DEVICE_FILE_BYTES + 1, limit: MAX_DEVICE_FILE_BYTES });
    expect(a.transport.log.some((r) => r.op === 'get' && r.path.includes('0123456789ab'))).toBe(false);
    expect((a.data as unknown as LifeSyncData).notes.some((n) => n.id === 'note-b')).toBe(true);
  }, T);

  it('a device that has not converted yet does not convert or join while a cloud file is too large to read', async () => {
    placeOversizeFile('0123456789ab');
    const a = device(smallData(1));
    const outcome = await a.engine.sync();
    expect(outcome).toMatchObject({ status: 'blocked', reason: 'cloudUnreadable' });
    expect(outcome.notices.some((n) => n.kind === 'fileTooLarge')).toBe(true);
    expect(a.session).toBeNull();
  }, T);

  it('warns before this device uploads a file past the warning size', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    // 上傳前會壓縮：用壓不小的亂數內容（base64，壓縮後約剩 3/4），才會真的超過提醒的大小
    const random = Buffer.alloc(Math.ceil(LARGE_UPLOAD_WARN_BYTES * 1.5));
    for (let at = 0; at < random.length; at += 65536) crypto.getRandomValues(random.subarray(at, at + 65536));
    a.edit((d) => ({ ...d, notes: [...d.notes, { id: 'huge', title: '很大的筆記', content: random.toString('base64'), createdAt: '2026-11-20T00:00:00.000Z' }] }));
    const outcome = expectSynced(await a.engine.sync());
    expect(outcome.stats.uploaded).toBe(true);
    expect(outcome.notices).toContainEqual(expect.objectContaining({ kind: 'uploadLarge', limit: MAX_DEVICE_FILE_BYTES }));
  }, T);
});

describe('identity copies (A4)', () => {
  it('rotates when the cloud file under this device id was written by a copy with a higher save number', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const copy = a.cloneTo(server.url);
    copy.edit(renameFirstTask('複製那台改的'));
    copy.edit(addNote('note-copy', '複製那台的筆記'));
    expectSynced(await copy.engine.sync());

    const oldId = a.deviceId;
    const outcome = expectSynced(await a.engine.sync());
    expect(outcome.rotated).toMatchObject({ reason: 'cloudSaveNoAhead', oldDeviceId: oldId });
    expect(a.deviceId).not.toBe(oldId);
    expect(a.session!.head.retired).toContain(oldId);
    expect(outcome.notices).toContainEqual(expect.objectContaining({ kind: 'regressionRotated', oldDeviceId: oldId, newDeviceId: a.deviceId }));
    expect((a.data as unknown as LifeSyncData).subTasks[0].title).toBe('複製那台改的');
    // 舊代號的檔留著（之後當成別台的檔），新代號另外一個檔
    expect(cloudFiles('LifeSync/sync')).toEqual([`${oldId}.lsync`, `${a.deviceId}.lsync`, 'versions'].sort());
    await converge(a, copy);
  }, T);

  it('rotates when the cloud file under this device id is not the one this device last uploaded', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const copy = a.cloneTo(server.url);
    // 原本那台存檔比較多次（存檔序號比較大），複製那台上傳的檔序號比較小、但不是原本那台上傳的
    a.edit(addTickets(2));
    a.edit(addTickets(3));
    copy.edit(renameFirstTask('複製那台改的'));
    expectSynced(await copy.engine.sync());
    const outcome = expectSynced(await a.engine.sync());
    expect(outcome.rotated?.reason).toBe('cloudFileNotOurs');
    await converge(a, copy);
    expect((a.data as unknown as LifeSyncData).lotteryTickets).toBe((smallData(1).lotteryTickets || 0) + 5);
  }, T);

  it('does not rotate after a MOVE that failed but actually completed in this run', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    a.edit(renameFirstTask('第一次'));
    // MOVE 回 500，但測試裡在回應之前把檔案換好，模擬「其實成功了」
    server.faults.add({ method: 'MOVE', times: 1, action: { type: 'status', status: 500 } });
    const failed = await a.engine.sync();
    expect(failed).toMatchObject({ status: 'error', step: 'upload' });
    const dir = path.join(server.davDir, 'LifeSync', 'sync');
    fs.renameSync(path.join(dir, `${a.deviceId}.lsync.tmp`), path.join(dir, `${a.deviceId}.lsync`));
    const id = a.deviceId;
    const outcome = expectSynced(await a.engine.sync());
    expect(outcome.rotated).toBeUndefined();
    expect(a.deviceId).toBe(id);
  }, T);
});

describe('servers without COPY/MOVE', () => {
  it('falls back to direct PUT and download+reupload for versions', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-sync-engine-nocopy-'));
    const plain = await startMockWebDav({ root, port: 0, allowCopyMove: false });
    try {
      let t = Date.UTC(2026, 10, 20, 8, 0, 0);
      const now = () => t;
      const a = device(smallData(1), { now }, plain);
      expectSynced(await a.engine.sync());
      expect(a.engine.support).toEqual({ move: false });
      expect(cloudFiles('LifeSync/sync', plain)).toEqual([`${a.deviceId}.lsync`, 'versions']);
      const firstUpload = readCloud(`LifeSync/sync/${a.deviceId}.lsync`, plain);

      a.edit(renameFirstTask('十一分鐘後'));
      t += 11 * 60 * 1000;
      const second = expectSynced(await a.engine.sync());
      expect(second.stats.versionsCreated).toBe(1);
      expect(a.engine.support).toEqual({ move: false, copy: false });
      const versions = cloudFiles('LifeSync/sync/versions', plain);
      expect(versions).toEqual([`${a.deviceId}.prev-20261120-081100Z.lsync`]);
      expect(readCloud(`LifeSync/sync/versions/${versions[0]}`, plain).equals(firstUpload)).toBe(true);
      // 沒有留下暫存檔；試過一次不支援之後就不再試 MOVE
      expect(cloudFiles('LifeSync/sync', plain).some((n) => n.endsWith('.tmp'))).toBe(false);
      a.transport.resetCounts();
      a.edit(renameFirstTask('再改一次'));
      expectSynced(await a.engine.sync());
      expect(a.transport.counts.move).toBe(0);
      expect(a.transport.counts.copy).toBe(0);

      const b = device(smallData(2), { now }, plain);
      expect(expectSynced(await b.engine.sync()).started).toBe('join');
      b.edit(addNote('note-b', 'B'));
      await converge(a, b);
    } finally {
      await plain.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, T);

  it('probe() records which methods the server supports and cleans up its own probe files', async () => {
    const a = device(smallData(1));
    const result = await a.engine.probe();
    expect(result).toMatchObject({ mkcol: true, put: true, propfind: true, copy: true, move: true, delete: true, errors: [] });
    expect(cloudFiles('LifeSync/sync')).toEqual(['versions']);
    expect(a.engine.support).toEqual({ copy: true, move: true });

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-sync-engine-probe-'));
    const plain = await startMockWebDav({ root, port: 0, allowCopyMove: false });
    try {
      const b = device(smallData(1), {}, plain);
      const r = await b.engine.probe();
      expect(r).toMatchObject({ mkcol: true, put: true, propfind: true, copy: false, move: false, delete: true });
      expect(cloudFiles('LifeSync/sync', plain)).toEqual(['versions']);
      expect(b.engine.support).toEqual({ copy: false, move: false });
    } finally {
      await plain.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, T);
});

describe('faults at each step, then retry converges', () => {
  async function pair(): Promise<[TestDevice, TestDevice]> {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const b = device(smallData(2));
    expectSynced(await b.engine.sync());
    return [a, b];
  }

  it('upload cut mid-body', async () => {
    const [a, b] = await pair();
    a.edit(renameFirstTask('斷線前'));
    server.faults.add({ method: 'PUT', path: /\.lsync\.tmp$/, times: 1, action: { type: 'cut', afterBytes: 200 } });
    const failed = await a.engine.sync();
    expect(failed.status === 'offline' || failed.status === 'error').toBe(true);
    expect(failed).toMatchObject({ step: 'upload' });
    expectSynced(await a.engine.sync());
    await converge(a, b);
    expect((b.data as unknown as LifeSyncData).subTasks[0].title).toBe('斷線前');
  }, T);

  it('500 on MOVE', async () => {
    const [a, b] = await pair();
    b.edit(addNote('n1', '一'));
    server.faults.add({ method: 'MOVE', times: 1, action: { type: 'status', status: 500 } });
    expect(await b.engine.sync()).toMatchObject({ status: 'error', step: 'upload', code: 'SERVER_ERROR' });
    await converge(a, b);
    expect((a.data as unknown as LifeSyncData).notes.some((n) => n.id === 'n1')).toBe(true);
  }, T);

  it('500 on the version COPY', async () => {
    let t = Date.UTC(2026, 10, 20, 8, 0, 0);
    const a = device(smallData(1), { now: () => t });
    expectSynced(await a.engine.sync());
    a.edit(addTickets(1));
    server.faults.add({ method: 'COPY', times: 1, action: { type: 'status', status: 500 } });
    expect(await a.engine.sync()).toMatchObject({ status: 'error', step: 'copyVersion' });
    t += 1000;
    const ok = expectSynced(await a.engine.sync());
    expect(ok.stats.versionsCreated).toBe(1);
    expect(ok.stats.uploaded).toBe(true);
  }, T);

  it('a device file hidden from the listing is simply not merged until it shows up', async () => {
    const [a, b] = await pair();
    b.edit(addNote('hidden-note', '藏起來的'));
    expectSynced(await b.engine.sync());
    const hide = server.faults.add({ path: `/LifeSync/sync/${b.deviceId}.lsync`, action: { type: 'hide' } });
    expectSynced(await a.engine.sync());
    expect((a.data as unknown as LifeSyncData).notes.some((n) => n.id === 'hidden-note')).toBe(false);
    hide.remove();
    await converge(a, b);
    expect((a.data as unknown as LifeSyncData).notes.some((n) => n.id === 'hidden-note')).toBe(true);
  }, T);

  it('a device file removed between the listing and the download is skipped', async () => {
    const [a, b] = await pair();
    b.edit(addNote('gone', '會不見的'));
    expectSynced(await b.engine.sync());
    server.faults.add({ method: 'GET', path: `/LifeSync/sync/${b.deviceId}.lsync`, times: 1, action: { type: 'status', status: 404 } });
    const outcome = expectSynced(await a.engine.sync());
    expect(outcome.stats.merged).toBe(0);
    await converge(a, b);
    expect((a.data as unknown as LifeSyncData).notes.some((n) => n.id === 'gone')).toBe(true);
  }, T);

  it('download cut mid-body, and slow responses', async () => {
    const [a, b] = await pair();
    b.edit(addTickets(4));
    expectSynced(await b.engine.sync());
    server.faults.add({ method: 'GET', path: `/LifeSync/sync/${b.deviceId}.lsync`, times: 1, action: { type: 'cut', afterBytes: 100 } });
    const failed = await a.engine.sync();
    expect(failed).toMatchObject({ step: 'get' });
    server.faults.add({ action: { type: 'delay', ms: 30 } });
    await converge(a, b);
    expect((a.data as unknown as LifeSyncData).lotteryTickets).toBe((b.data as unknown as LifeSyncData).lotteryTickets);
  }, T);

  it('the user edits while the merge is computed: the result is not installed over the edit, the sync reruns', async () => {
    const [a, b] = await pair();
    b.edit(addNote('from-b', 'B'));
    expectSynced(await b.engine.sync());
    let once = true;
    a.beforeInstall = () => {
      if (!once) return;
      once = false;
      a.edit(addNote('typed-during-sync', '同步途中打的'));
    };
    const outcome = expectSynced(await a.engine.sync());
    expect(outcome.changed).toBe(true);
    const notes = (a.data as unknown as LifeSyncData).notes.map((n) => n.id);
    expect(notes).toContain('from-b');
    expect(notes).toContain('typed-during-sync');
    await converge(a, b);
  }, T);
});

describe('versions, clocks and download cost', () => {
  it('keeps versions by time over simulated days (newest 5 + last per day for 14 days), at most one per 10 minutes', async () => {
    let t = Date.UTC(2026, 10, 1, 0, 0, 0);
    const a = device(smallData(1), { now: () => t });
    expectSynced(await a.engine.sync());
    // 10 分鐘內第二次上傳不另存舊版
    a.edit(addTickets(1));
    t += 60_000;
    expect(expectSynced(await a.engine.sync()).stats.versionsCreated).toBe(1);
    a.edit(addTickets(1));
    t += 5 * 60_000;
    expect(expectSynced(await a.engine.sync()).stats.versionsCreated).toBe(0);

    // 20 天，每 8 小時改一次、同步一次
    for (let i = 0; i < 60; i++) {
      t += 8 * 3600_000;
      a.edit(addTickets(1));
      expectSynced(await a.engine.sync());
    }
    const versions = cloudFiles('LifeSync/sync/versions');
    expect(versions.every((n) => parseVersionFileName(n)?.deviceId === a.deviceId)).toBe(true);
    expect(selectVersionsToKeep(versions, t).sort()).toEqual(versions);
    const days = new Set(versions.map((n) => Math.floor(parseVersionFileName(n)!.time / 86_400_000)));
    expect(days.size).toBe(14);
    expect(versions.length).toBeLessThanOrEqual(5 + 14);
    const oldest = Math.min(...versions.map((n) => parseVersionFileName(n)!.time));
    expect(t - oldest).toBeLessThan(14 * 86_400_000);
  }, 180_000);

  it('within 10 minutes of the last version, an upload does not even list versions/ (one round trip less)', async () => {
    let t = Date.UTC(2026, 10, 1, 0, 0, 0);
    const a = device(smallData(1), { now: () => t });
    expectSynced(await a.engine.sync());
    a.edit(addTickets(1));
    t += 60_000;
    expect(expectSynced(await a.engine.sync()).stats.versionsCreated).toBe(1);

    a.edit(addTickets(1));
    t += 3 * 60_000;
    a.transport.resetCounts();
    const quick = expectSynced(await a.engine.sync());
    expect(quick.stats.uploaded).toBe(true);
    expect(quick.stats.versionsCreated).toBe(0);
    expect(a.transport.log.filter((e) => e.op === 'list').map((e) => e.path)).toEqual(['/LifeSync/sync/']);

    // 過了 10 分鐘：再列一次、存新的舊版
    a.edit(addTickets(1));
    t += 10 * 60_000;
    a.transport.resetCounts();
    expect(expectSynced(await a.engine.sync()).stats.versionsCreated).toBe(1);
    expect(a.transport.counts.list).toBe(2);
    expect(cloudFiles('LifeSync/sync/versions')).toHaveLength(2);
  }, T);

  it('a reopened app does not MKCOL folders that already exist, and recreates them when they are gone', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const reopened = a.cloneTo(server.url);
    reopened.edit(addTickets(1));
    const outcome = expectSynced(await reopened.engine.sync());
    expect(outcome.stats.uploaded).toBe(true);
    expect(reopened.transport.counts.mkcol).toBe(0);

    // 只有 versions/ 不見了（sync/ 和這台的檔都在）：要存舊版時才建，照樣存舊版、上傳
    fs.rmSync(path.join(server.davDir, 'LifeSync', 'sync', 'versions'), { recursive: true, force: true });
    const noVersions = reopened.cloneTo(server.url, { now: () => Date.now() + 11 * 60_000 });
    noVersions.edit(addTickets(1));
    const kept = expectSynced(await noVersions.engine.sync());
    expect(kept.stats.uploaded).toBe(true);
    expect(kept.stats.versionsCreated).toBe(1);
    expect(cloudFiles('LifeSync/sync/versions')).toHaveLength(1);

    // 雲端的同步資料夾被整個刪掉：列清單時發現不見了才建，照樣上傳
    fs.rmSync(path.join(server.davDir, 'LifeSync', 'sync'), { recursive: true, force: true });
    const again = a.cloneTo(server.url);
    expectSynced(await again.engine.sync());
    expect(again.transport.counts.mkcol).toBeGreaterThan(0);
    expect(cloudFiles('LifeSync/sync')).toContain(`${again.deviceId}.lsync`);
  }, T);

  it('warns about clock skew from the Date header but still syncs', async () => {
    const a = device(smallData(1), { now: () => Date.now() + 10 * 60_000 });
    const outcome = expectSynced(await a.engine.sync());
    const skew = outcome.notices.find((n) => n.kind === 'clockSkew');
    expect(skew).toBeDefined();
    expect((skew as { offsetMs: number }).offsetMs).toBeLessThan(-9 * 60_000);
    expect(a.identity.value.serverOffsetMs).toBeLessThan(-9 * 60_000);

    const b = device(smallData(1));
    expect(expectSynced(await b.engine.sync()).notices.some((n) => n.kind === 'clockSkew')).toBe(false);
  }, T);

  it('skips a file whose clock is more than a year ahead (notice, not merged)', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const future = device(smallData(2), { sessionNow: () => Date.now() + 2 * 365 * 86_400_000 });
    expectSynced(await future.engine.sync());
    future.edit(addNote('from-the-future', '未來'));
    expectSynced(await future.engine.sync());
    const outcome = expectSynced(await a.engine.sync());
    expect(outcome.notices).toContainEqual(expect.objectContaining({ kind: 'absurdClockFile', file: `/LifeSync/sync/${future.deviceId}.lsync` }));
    expect((a.data as unknown as LifeSyncData).notes.some((n) => n.id === 'from-the-future')).toBe(false);
  }, T);

  it('does not download or decrypt device files whose etag and size did not change', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const b = device(smallData(2));
    expectSynced(await b.engine.sync());
    await converge(a, b);
    expectSynced(await a.engine.sync());
    a.transport.resetCounts();
    const quiet = expectSynced(await a.engine.sync());
    expect(a.transport.counts.get).toBe(0);
    expect(quiet.stats).toMatchObject({ downloaded: 0, unchanged: 2, uploaded: false });

    b.edit(addNote('n-b', 'B'));
    expectSynced(await b.engine.sync());
    a.transport.resetCounts();
    const once = expectSynced(await a.engine.sync());
    expect(a.transport.log.filter((r) => r.op === 'get').map((r) => r.path)).toEqual([`/LifeSync/sync/${b.deviceId}.lsync`]);
    expect(once.stats.downloaded).toBe(1);
  }, T);
});

describe('two engines alternating', () => {
  it('converge after interleaved edits and syncs, with no churn afterwards', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    const b = device(smallData(2));
    expectSynced(await b.engine.sync());
    const start = (a.data as unknown as LifeSyncData).lotteryTickets || 0;
    for (let i = 0; i < 6; i++) {
      a.edit(addTickets(1));
      a.edit(i % 2 ? renameFirstTask(`A${i}`) : addNote(`a-${i}`, `A 第 ${i} 則`));
      b.edit(addTickets(2));
      b.edit(i % 3 ? addNote(`b-${i}`, `B 第 ${i} 則`) : renameFirstTask(`B${i}`));
      expectSynced(await (i % 2 ? b : a).engine.sync());
      if (i % 3 === 0) expectSynced(await (i % 2 ? a : b).engine.sync());
    }
    await converge(a, b);
    expect(a.content()).toEqual(b.content());
    expect((a.data as unknown as LifeSyncData).lotteryTickets).toBe(start + 6 * 3);
    // 再一輪：誰都不上傳
    a.transport.resetCounts();
    b.transport.resetCounts();
    expectSynced(await a.engine.sync());
    expectSynced(await b.engine.sync());
    expectSynced(await a.engine.sync());
    expectSynced(await b.engine.sync());
    expect(a.transport.counts.put + b.transport.counts.put).toBe(0);
  }, 120_000);

  it('runs one sync at a time and folds extra calls into one queued rerun', async () => {
    const a = device(smallData(1));
    expectSynced(await a.engine.sync());
    a.transport.resetCounts();
    const calls = [a.engine.sync(), a.engine.sync(), a.engine.sync(), a.engine.sync()];
    expect(calls[1]).toBe(calls[2]);
    expect(calls[2]).toBe(calls[3]);
    for (const c of calls) expectSynced(await c);
    expect(a.transport.counts.list).toBe(2);
  }, T);
});

describe('join-only devices (allowConvert: false, the phone; stage 2 plan D5)', () => {
  const joinOnly = (data: LifeSyncData = smallData(), extra: Partial<ConstructorParameters<typeof TestDevice>[0]> = {}) =>
    device(data, { ...extra, engine: { ...extra.engine, allowConvert: false } });
  /** 寫雲端的請求（建資料夾、上傳、複製、搬移、刪除） */
  const writesOf = (d: TestDevice) => d.transport.log.filter((r) => r.op !== 'list' && r.op !== 'stat' && r.op !== 'get');

  it('an empty cloud blocks with cloudEmpty and writes nothing to the cloud (no MKCOL, no PUT), again and again', async () => {
    const phone = joinOnly(smallData(1));
    const before = phone.data;
    for (let i = 0; i < 2; i++) {
      const outcome = await phone.engine.sync();
      expect(outcome).toMatchObject({ status: 'blocked', reason: 'cloudEmpty' });
      expect(outcome.stats.uploaded).toBe(false);
    }
    expect(writesOf(phone)).toEqual([]);
    expect(phone.transport.counts.mkcol).toBe(0);
    expect(phone.transport.counts.put).toBe(0);
    expect(fs.existsSync(path.join(server.davDir, 'LifeSync'))).toBe(false);
    expect(phone.session).toBeNull();
    expect(phone.adopts).toHaveLength(0);
    expect(phone.data).toBe(before);
    // 舊的雲端檔案沒被碰、只看了 /LifeSync/ 底下
    expect(fs.readFileSync(path.join(server.davDir, 'lifesync_backup_e2ee.dat'), 'utf8')).toBe('old backup');
    expect(phone.transport.log.every((r) => r.path.startsWith('/LifeSync/'))).toBe(true);
    // 還原清單、存檔點也不會在雲端建資料夾
    const list = await phone.engine.listRestorePoints();
    expect(list.points).toEqual([]);
    expect(await phone.engine.createSavepoint({ name: 'x' })).toEqual({ status: 'unavailable', reason: 'syncNotActive' });
    expect(writesOf(phone)).toEqual([]);
    expect(fs.existsSync(path.join(server.davDir, 'LifeSync'))).toBe(false);
  }, T);

  it('an empty sync folder or an old leftover temp file is still cloudEmpty; a recent temp file is cloudBusy', async () => {
    const dir = path.join(server.davDir, 'LifeSync', 'sync');
    fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
    const phone = joinOnly(smallData(1));
    expect(await phone.engine.sync()).toMatchObject({ status: 'blocked', reason: 'cloudEmpty' });
    const tmp = path.join(dir, '0123456789ab.lsync.tmp');
    fs.writeFileSync(tmp, 'partial');
    expect(await phone.engine.sync()).toMatchObject({ status: 'blocked', reason: 'cloudBusy' });
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(tmp, old, old);
    expect(await phone.engine.sync()).toMatchObject({ status: 'blocked', reason: 'cloudEmpty' });
    expect(writesOf(phone)).toEqual([]);
    expect(cloudFiles('LifeSync/sync')).toEqual(['0123456789ab.lsync.tmp', 'versions']);
  }, T);

  it('joins once a converted set is in the cloud (snapshot first), then syncs both ways', async () => {
    const phone = joinOnly(withCloudConfig(smallData(2)));
    expect(await phone.engine.sync()).toMatchObject({ status: 'blocked', reason: 'cloudEmpty' });
    const desktop = device(smallData(1));
    expect(expectSynced(await desktop.engine.sync()).started).toBe('convert');
    // 加入時 versions/ 不在也沒關係（加入時才建）
    fs.rmSync(path.join(server.davDir, 'LifeSync', 'sync', 'versions'), { recursive: true, force: true });

    const joined = expectSynced(await phone.engine.sync());
    expect(joined.started).toBe('join');
    expect(phone.snapshots).toHaveLength(1);
    expect(phone.session!.head.dataSetId).toBe(desktop.session!.head.dataSetId);
    expect(phone.content()).toEqual(desktop.content());
    expect((phone.data.cloudConfig as { password: string }).password).toBe('fake-cloud-password');
    expect(cloudFiles('LifeSync/sync')).toEqual([`${desktop.deviceId}.lsync`, `${phone.deviceId}.lsync`, 'versions'].sort());

    desktop.edit(renameFirstTask('電腦改的'));
    phone.edit(addNote('note-from-phone', '手機的筆記'));
    await converge(desktop, phone);
    expect((desktop.data as unknown as LifeSyncData).notes.some((n) => n.id === 'note-from-phone')).toBe(true);
    expect((phone.data as unknown as LifeSyncData).subTasks[0].title).toBe('電腦改的');
  }, T);

  it('a wrong master password still blocks joining without writing anything', async () => {
    const desktop = device(smallData(1));
    expectSynced(await desktop.engine.sync());
    const phone = joinOnly(smallData(2), { password: 'not-the-master-password' });
    expect(await phone.engine.sync()).toMatchObject({ status: 'blocked', reason: 'wrongPassword' });
    expect(writesOf(phone)).toEqual([]);
  }, T);

  it('already joined and the cloud is wiped later: a normal sync that re-uploads its own file (not a conversion)', async () => {
    const desktop = device(smallData(1));
    expectSynced(await desktop.engine.sync());
    const phone = joinOnly(smallData(2));
    expectSynced(await phone.engine.sync());
    fs.rmSync(path.join(server.davDir, 'LifeSync'), { recursive: true, force: true });
    const again = expectSynced(await phone.engine.sync());
    expect(again.started).toBeUndefined();
    expect(again.stats.uploaded).toBe(true);
    expect(cloudFiles('LifeSync/sync')).toEqual([`${phone.deviceId}.lsync`, 'versions']);
    const { header } = await decodeLsync(readCloud(`LifeSync/sync/${phone.deviceId}.lsync`), TEST_MASTER_PASSWORD);
    expect(header.dataSetId).toBe(desktop.session!.head.dataSetId);
  }, T);
});
