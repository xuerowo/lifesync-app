// 手機版的 SyncTransport（phoneSyncTransport.ts）和本機存檔點（phoneSavepoints.ts）接上真正的同步引擎（src/sync/engine.ts），
// 和電腦版的裝置一起對本機假雲端（scripts/mock-webdav.ts）同步：電腦版轉換、手機加入、兩邊互改會收斂、
// 手機沒網路時建立的存檔點留著「等待上傳」記號，連上之後補傳。完整的手機版控制器測試在 WP7（tests/phoneSync.test.ts）。
// 內容都是編的測試資料；只連 127.0.0.1 上的假雲端。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFakeFilesPlugin } from './fakeDurableFilesPlugin.ts';
import { createFakeWebDavPlugin } from './fakeWebDavPlugin.ts';
import { TestDevice } from './syncEngineHarness.ts';
import { smallData } from './syncFixtures.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { createPhoneSavepointStore, SAVEPOINT_DIR_NAME } from '../src/platform/phoneSavepoints.ts';
import { createPhoneSyncTransport } from '../src/platform/phoneSyncTransport.ts';
import type { PhoneWebDav } from '../src/platform/phoneSyncTransport.ts';
import { canonicalJson } from '../src/sync/canonical.ts';
import type { SyncOutcome } from '../src/sync/engine.ts';
import type { LifeSyncData } from '../src/types/data.ts';

let tmpRoot: string;
let server: MockWebDavServer;

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-phone-engine-'));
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

function expectSynced(outcome: SyncOutcome): Extract<SyncOutcome, { status: 'synced' }> {
  expect(outcome.status, JSON.stringify(outcome)).toBe('synced');
  return outcome as Extract<SyncOutcome, { status: 'synced' }>;
}

const addNote = (id: string) => (d: LifeSyncData): LifeSyncData => ({ ...d, notes: [...d.notes, { id, title: id, content: id }] });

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

/** 手機：引擎經過手機版的 SyncTransport（假外掛連假雲端），存檔點放在假檔案外掛裡 */
function phoneDevice(data: LifeSyncData) {
  const files = createFakeFilesPlugin();
  const net = switchablePlugin(createFakeWebDavPlugin());
  const device = new TestDevice({
    serverUrl: server.url,
    data,
    engineTransport: createPhoneSyncTransport({ url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD }, net.plugin),
    savepoints: createPhoneSavepointStore({ files }),
  });
  return { device, files, net };
}

describe('手機版的連線和存檔點接上同步引擎', () => {
  it('電腦轉換 → 手機加入 → 兩邊互改後收斂', async () => {
    const desktop = new TestDevice({ serverUrl: server.url, data: smallData(1) });
    expect(expectSynced(await desktop.engine.sync()).started).toBe('convert');

    const { device: phone } = phoneDevice(smallData(2));
    expect(expectSynced(await phone.engine.sync()).started).toBe('join');
    expect(phone.snapshots).toHaveLength(1);
    expect(canonicalJson(phone.content())).toBe(canonicalJson(desktop.content()));
    expect(fs.readdirSync(path.join(server.davDir, 'LifeSync', 'sync')).sort()).toEqual([`${desktop.deviceId}.lsync`, `${phone.deviceId}.lsync`, 'versions'].sort());

    phone.edit(addNote('from-phone'));
    expectSynced(await phone.engine.sync());
    desktop.edit(addNote('from-desktop'));
    expectSynced(await desktop.engine.sync());
    expectSynced(await phone.engine.sync());
    expectSynced(await desktop.engine.sync());
    expect(canonicalJson(phone.content())).toBe(canonicalJson(desktop.content()));
    const ids = (phone.content().notes as { id: string }[]).map((n) => n.id);
    expect(ids).toEqual(expect.arrayContaining(['from-phone', 'from-desktop']));
  }, T);

  it('手機沒網路時建立的存檔點：本機留「等待上傳」記號；連上後同步時補傳、記號拿掉', async () => {
    const desktop = new TestDevice({ serverUrl: server.url, data: smallData(1) });
    expectSynced(await desktop.engine.sync());
    const { device: phone, files, net } = phoneDevice(smallData(2));
    expectSynced(await phone.engine.sync());

    net.state.offline = true;
    const created = (await phone.engine.createSavepoint({ name: '沒網路' })) as { status: string; uploaded: boolean; savepoint: { id: string } };
    expect(created.status, JSON.stringify(created)).toBe('created');
    expect(created.uploaded).toBe(false);
    const id = created.savepoint.id;
    expect([...files.roots.data.keys()].sort()).toEqual([`${SAVEPOINT_DIR_NAME}/${id}`, `${SAVEPOINT_DIR_NAME}/${id}.pending`]);

    net.state.offline = false;
    expect(expectSynced(await phone.engine.sync()).stats.savepointsUploaded).toBe(1);
    expect([...files.roots.data.keys()]).toEqual([`${SAVEPOINT_DIR_NAME}/${id}`]);
    expect(fs.readdirSync(path.join(server.davDir, 'LifeSync', 'savepoints'))).toEqual([id]);
    // 電腦版看得到手機的存檔點
    const fromDesktop = await desktop.engine.listRestorePoints();
    expect(fromDesktop.points.some((p) => p.type === 'savepoint' && p.id === id)).toBe(true);
  }, T);
});
