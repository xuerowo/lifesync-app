// 啟用新同步前的唯讀檢查（electron/syncDavHandlers.ts 的 performNewSyncPreflight，IPC new-sync-preflight，第 6 階段 §2 第 4 步）。
// 真的連本機測試伺服器（scripts/mock-webdav.ts）。重點：
// - 最多兩個請求，都是 PROPFIND（/LifeSync/，有 sync/ 時再加 /LifeSync/sync/），不寫任何東西
// - 伺服器要求轉址一律不跟（REDIRECT），轉址的目的地收不到任何請求；安裝版（passthrough）和沙盒（loopback-only）都一樣
// - 沙盒裡只准連本機；設定格式不對時一個請求都不送
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { performNewSyncPreflight } from '../electron/syncDavHandlers.ts';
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
    expect(await performNewSyncPreflight(config, loopback)).toEqual({ ok: true, lifeSyncExists: false, hasDeviceFiles: false, localHasSync: false });
    expect(methods(requests)).toEqual(['PROPFIND /LifeSync/']);
  });

  it('有 /LifeSync/ 但沒有 sync/：還是只有一個 PROPFIND', async () => {
    mkdir('LifeSync', 'gallery');
    expect(await performNewSyncPreflight(config, loopback)).toEqual({ ok: true, lifeSyncExists: true, hasDeviceFiles: false, localHasSync: false });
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
    });
    expect(methods(requests)).toEqual(['PROPFIND /LifeSync/', 'PROPFIND /LifeSync/sync/']);
    // 什麼都沒寫
    expect(fs.readdirSync(path.join(server.davDir, 'LifeSync', 'sync')).sort()).toEqual(
      ['0123456789ab.lsync', 'aaaaaaaaaaaa.lsync.tmp', 'bbbbbbbbbbbb.probe', 'notes.lsync', 'versions'].sort(),
    );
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
