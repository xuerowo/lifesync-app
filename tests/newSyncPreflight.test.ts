// 啟用新同步前的唯讀檢查（electron/syncDavHandlers.ts 的 performNewSyncPreflight，IPC new-sync-preflight，第 6 階段 §2 第 4 步）。
// 真的連本機測試伺服器（scripts/mock-webdav.ts）。重點：
// - 最多三個請求：PROPFIND /LifeSync/，有 sync/ 時再 PROPFIND /LifeSync/sync/，有裝置檔時再 GET 最小的那一個
//   （給畫面用填的主密碼試著解開，F10 ②）；不寫任何東西
// - 伺服器要求轉址一律不跟（REDIRECT），轉址的目的地收不到任何請求；安裝版（passthrough）和沙盒（loopback-only）都一樣
// - 沙盒裡只准連本機；設定格式不對時一個請求都不送
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PREFLIGHT_MAX_DEVICE_FILE_BYTES, performNewSyncPreflight } from '../electron/syncDavHandlers.ts';
import { dataFileHasSyncMeta, dataFileSyncDataSetId } from '../electron/newSyncSetting.ts';
import { encodeLsync } from '../src/sync/cloudFile.ts';
import { MAX_DEVICE_FILE_BYTES } from '../src/sync/engine.ts';
import { ZERO_HLC, formatHlc } from '../src/sync/hlc.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';

let tmpRoot: string;
let server: MockWebDavServer;
let other: MockWebDavServer;
const requests: string[] = [];
const otherRequests: string[] = [];
let config: { type: 'webdav'; url: string; username: string; password: string; masterPassword: string; enabled: boolean };

const loopback = { mode: 'loopback-only' as const, localHasSync: () => false };
/** 請求紀錄只留「方法 路徑」 */
const methods = (log: string[]) => log.map((line) => line.split(' ').slice(0, 2).join(' '));

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-preflight-'));
  server = await startMockWebDav({ root: path.join(tmpRoot, 'mock'), port: 0, log: (line) => requests.push(line) });
  other = await startMockWebDav({ root: path.join(tmpRoot, 'other'), port: 0, log: (line) => otherRequests.push(line) });
  // 主密碼不會被送出（只用網址、帳號、應用程式密碼）
  config = { type: 'webdav', url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: 'test-master-not-sent', enabled: true };
});

afterAll(async () => {
  await server?.close();
  await other?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  server.faults.clear();
  requests.length = 0;
  otherRequests.length = 0;
  fs.rmSync(path.join(server.davDir, 'LifeSync'), { recursive: true, force: true });
});

const mkdir = (...segments: string[]) => fs.mkdirSync(path.join(server.davDir, ...segments), { recursive: true });

describe('啟用前的檢查', () => {
  it('雲端還沒有 /LifeSync/：只有一個 PROPFIND，lifeSyncExists false', async () => {
    expect(await performNewSyncPreflight(config, loopback)).toEqual({ ok: true, lifeSyncExists: false, hasDeviceFiles: false, localHasSync: false, localDataSetId: null, cloudDataSetId: null });
    expect(methods(requests)).toEqual(['PROPFIND /LifeSync/']);
  });

  it('有 /LifeSync/ 但沒有 sync/：還是只有一個 PROPFIND', async () => {
    mkdir('LifeSync', 'gallery');
    expect(await performNewSyncPreflight(config, loopback)).toEqual({ ok: true, lifeSyncExists: true, hasDeviceFiles: false, localHasSync: false, localDataSetId: null, cloudDataSetId: null });
    expect(methods(requests)).toEqual(['PROPFIND /LifeSync/']);
  });

  it('有 sync/：再列一次 sync/（共兩個 PROPFIND）；只有 12 位裝置代號的 .lsync 才算裝置檔', async () => {
    mkdir('LifeSync', 'sync', 'versions');
    fs.writeFileSync(path.join(server.davDir, 'LifeSync', 'sync', 'aaaaaaaaaaaa.lsync.tmp'), 'x');
    fs.writeFileSync(path.join(server.davDir, 'LifeSync', 'sync', 'bbbbbbbbbbbb.probe'), 'x');
    fs.writeFileSync(path.join(server.davDir, 'LifeSync', 'sync', 'notes.lsync'), 'x');
    expect(await performNewSyncPreflight(config, loopback)).toMatchObject({ ok: true, lifeSyncExists: true, hasDeviceFiles: false });
    expect(methods(requests)).toEqual(['PROPFIND /LifeSync/', 'PROPFIND /LifeSync/sync/']);

    fs.writeFileSync(path.join(server.davDir, 'LifeSync', 'sync', '0123456789ab.lsync'), 'x');
    requests.length = 0;
    expect(await performNewSyncPreflight(config, { ...loopback, localHasSync: async () => true })).toEqual({
      ok: true,
      lifeSyncExists: true,
      hasDeviceFiles: true,
      localHasSync: true,
      // 'x' 不是同步檔，讀不出檔頭：雲端的資料組代號不明；沒給 localDataSetId 時本機的也不明
      localDataSetId: null,
      cloudDataSetId: null,
      deviceFile: { name: '0123456789ab.lsync', data: new Uint8Array(Buffer.from('x')) },
    });
    // 有裝置檔：多一個 GET（下載那個裝置檔給畫面確認主密碼），共三個請求
    // 假雲端在回應送完時才記錄，GET 那一行可能晚一點才到
    await vi.waitFor(() => expect(methods(requests)).toEqual(['PROPFIND /LifeSync/', 'PROPFIND /LifeSync/sync/', 'GET /LifeSync/sync/0123456789ab.lsync']));
    // 什麼都沒寫
    expect(fs.readdirSync(path.join(server.davDir, 'LifeSync', 'sync')).sort()).toEqual(
      ['0123456789ab.lsync', 'aaaaaaaaaaaa.lsync.tmp', 'bbbbbbbbbbbb.probe', 'notes.lsync', 'versions'].sort(),
    );
  });

  it('好幾個裝置檔：只下載最小的那一個（一樣大時照名稱，沒給大小的排最後）；最小的超過 32 MB 時不下載，回 TOO_LARGE', async () => {
    mkdir('LifeSync', 'sync');
    const put = (name: string, size: number) => fs.writeFileSync(path.join(server.davDir, 'LifeSync', 'sync', name), Buffer.alloc(size, 7));
    put('cccccccccccc.lsync', 300);
    put('bbbbbbbbbbbb.lsync', 120);
    put('aaaaaaaaaaab.lsync', 120);
    put('dddddddddddd.lsync', 50);
    // 比最小的還小、但不是裝置檔的不算
    put('dddddddddddd.lsync.tmp', 1);
    server.faults.add({ path: '/LifeSync/sync/dddddddddddd.lsync', action: { type: 'hide' } });
    const result = await performNewSyncPreflight(config, loopback);
    expect(result).toMatchObject({ ok: true, hasDeviceFiles: true, deviceFile: { name: 'aaaaaaaaaaab.lsync' } });
    expect(result.ok && result.deviceFile?.data.byteLength).toBe(120);
    await vi.waitFor(() => expect(methods(requests)).toEqual(['PROPFIND /LifeSync/', 'PROPFIND /LifeSync/sync/', 'GET /LifeSync/sync/aaaaaaaaaaab.lsync']));

    // 沒有 Content-Length 也一樣擋得住：最小的比上限大就不下載
    server.faults.clear();
    fs.rmSync(path.join(server.davDir, 'LifeSync', 'sync'), { recursive: true, force: true });
    mkdir('LifeSync', 'sync');
    put('eeeeeeeeeeee.lsync', PREFLIGHT_MAX_DEVICE_FILE_BYTES + 1);
    requests.length = 0;
    expect(await performNewSyncPreflight(config, loopback)).toMatchObject({ ok: false, code: 'TOO_LARGE' });
    expect(methods(requests)).toEqual(['PROPFIND /LifeSync/', 'PROPFIND /LifeSync/sync/']);
  });

  it('下載裝置檔失敗（例如剛好被刪掉）：照實回報，不當成檢查過了', async () => {
    mkdir('LifeSync', 'sync');
    fs.writeFileSync(path.join(server.davDir, 'LifeSync', 'sync', '0123456789ab.lsync'), 'x');
    server.faults.add({ method: 'GET', path: '/LifeSync/sync/0123456789ab.lsync', action: { type: 'status', status: 404 } });
    expect(await performNewSyncPreflight(config, loopback)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('下載上限和同步引擎讀裝置檔的上限一樣（32 MB）', () => {
    expect(PREFLIGHT_MAX_DEVICE_FILE_BYTES).toBe(MAX_DEVICE_FILE_BYTES);
  });

  it('回報雲端同步檔（明文檔頭）和本機 _sync 的資料組代號，給畫面判斷是不是同一組（不是同一組就不算「接著用」）', async () => {
    const deviceId = '0123456789ab';
    const doc = {
      notes: [],
      _sync: {
        formatVersion: 1,
        dataSetId: 'aaaaaaaaaaaaaaaa',
        deviceId,
        saveNo: 1,
        clock: formatHlc({ ms: 1_800_000_000_000, counter: 0, deviceId }),
        floor: ZERO_HLC,
        stamps: {},
        created: {},
        pos: {},
        deleted: {},
        counters: {},
      },
    };
    mkdir('LifeSync', 'sync');
    fs.writeFileSync(path.join(server.davDir, 'LifeSync', 'sync', `${deviceId}.lsync`), await encodeLsync(doc as never, 'some-master'));
    // 本機資料檔（真的讀檔：electron/newSyncSetting.ts 的 dataFileSyncDataSetId）
    const dataFile = path.join(tmpRoot, 'lifesync-data.json');
    const local = (dataSetId: unknown) => fs.writeFileSync(dataFile, JSON.stringify({ notes: [], _sync: { v: 1, dataSetId } }));
    const options = { ...loopback, localHasSync: () => dataFileHasSyncMeta(dataFile), localDataSetId: () => dataFileSyncDataSetId(dataFile) };

    local('aaaaaaaaaaaaaaaa');
    expect(await performNewSyncPreflight(config, options)).toMatchObject({ ok: true, localHasSync: true, localDataSetId: 'aaaaaaaaaaaaaaaa', cloudDataSetId: 'aaaaaaaaaaaaaaaa' });
    local('bbbbbbbbbbbbbbbb');
    expect(await performNewSyncPreflight(config, options)).toMatchObject({ ok: true, localHasSync: true, localDataSetId: 'bbbbbbbbbbbbbbbb', cloudDataSetId: 'aaaaaaaaaaaaaaaa' });
    // 本機的代號格式不對：不明（null），不是空字串之類的
    local('not-a-data-set');
    expect(await performNewSyncPreflight(config, options)).toMatchObject({ ok: true, localHasSync: true, localDataSetId: null, cloudDataSetId: 'aaaaaaaaaaaaaaaa' });
    // 本機沒有 _sync：不讀代號
    fs.writeFileSync(dataFile, JSON.stringify({ notes: [] }));
    expect(await performNewSyncPreflight(config, options)).toMatchObject({ ok: true, localHasSync: false, localDataSetId: null });
    fs.rmSync(dataFile, { force: true });
  });

  it('讀本機資料出錯當成沒有 _sync', async () => {
    const result = await performNewSyncPreflight(config, {
      ...loopback,
      localHasSync: () => {
        throw new Error('locked');
      },
    });
    expect(result).toMatchObject({ ok: true, localHasSync: false });
  });

  it('帳號密碼錯：AUTH_FAILED', async () => {
    expect(await performNewSyncPreflight({ ...config, password: 'wrong' }, loopback)).toMatchObject({ ok: false, code: 'AUTH_FAILED' });
  });

  it('伺服器錯誤照實回報（不當成沒有 /LifeSync/）', async () => {
    server.faults.add({ path: '/LifeSync/', action: { type: 'status', status: 500 } });
    expect(await performNewSyncPreflight(config, loopback)).toMatchObject({ ok: false, code: 'SERVER_ERROR' });
    server.faults.clear();
    mkdir('LifeSync', 'sync');
    server.faults.add({ path: '/LifeSync/sync/', action: { type: 'status', status: 403 } });
    expect(await performNewSyncPreflight(config, loopback)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('設定格式不對：一個請求都不送', async () => {
    for (const bad of [null, 'http://x', {}, { ...config, url: '' }, { ...config, url: 5 }, { ...config, username: 1 }, { ...config, password: {} }]) {
      expect(await performNewSyncPreflight(bad, loopback), JSON.stringify(bad)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    }
    expect(requests).toEqual([]);
  });

  it('沙盒（loopback-only）：不是本機的網址在連線前就擋下', async () => {
    expect(await performNewSyncPreflight({ ...config, url: 'https://app.koofr.net/dav/Koofr' }, loopback)).toMatchObject({ ok: false, code: 'HOST_NOT_ALLOWED' });
  });
});

describe('啟用前的檢查不跟轉址', () => {
  for (const mode of ['loopback-only', 'passthrough'] as const) {
    for (const status of [301, 302, 307, 308] as const) {
      it(`${mode}：/LifeSync/ 回 ${status} 轉到別台（或同一台的別的路徑）：REDIRECT，目的地什麼都沒收到`, async () => {
        for (const location of [`${other.url}LifeSync/`, `${server.url}gallery/`]) {
          server.faults.clear();
          requests.length = 0;
          otherRequests.length = 0;
          server.faults.add({ path: '/LifeSync/', action: { type: 'redirect', location, status } });
          expect(await performNewSyncPreflight(config, { mode, localHasSync: () => false })).toMatchObject({ ok: false, code: 'REDIRECT' });
          expect(methods(requests)).toEqual(['PROPFIND /LifeSync/']);
          expect(otherRequests).toEqual([]);
        }
      });
    }
  }

  it('第二個請求（/LifeSync/sync/）被轉址也一樣擋下', async () => {
    mkdir('LifeSync', 'sync');
    server.faults.add({ path: '/LifeSync/sync/', action: { type: 'redirect', location: `${other.url}stolen`, status: 302 } });
    expect(await performNewSyncPreflight(config, { mode: 'passthrough', localHasSync: () => false })).toMatchObject({ ok: false, code: 'REDIRECT' });
    expect(methods(requests)).toEqual(['PROPFIND /LifeSync/', 'PROPFIND /LifeSync/sync/']);
    expect(otherRequests).toEqual([]);
  });

  it('轉到外部主機：連線都沒有建立', async () => {
    let externalConnections = 0;
    const external = net.createServer((socket) => {
      externalConnections++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => external.listen(0, '127.0.0.1', resolve));
    try {
      const location = `http://127.0.0.1:${(external.address() as net.AddressInfo).port}/stolen`;
      server.faults.add({ path: '/LifeSync/', action: { type: 'redirect', location, status: 307 } });
      expect(await performNewSyncPreflight(config, { mode: 'passthrough', localHasSync: () => false })).toMatchObject({ ok: false, code: 'REDIRECT' });
      expect(externalConnections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => external.close(() => resolve()));
    }
  });
});
