// electron/narrowCloudDav.ts：「清掉沒用到的圖片」連雲端用的很窄的動作。
// 路徑規則的測試在 tests/unusedImagesMain.test.ts；這裡補連線的安全規則（原本在清掉舊版雲端檔案的測試裡，功能拿掉時補回）：
// - 伺服器要轉址就不跟（REDIRECT），第二條連線不會建立
// - 每個請求建一條新的連線
// - loopback-only（沙盒）擋掉非本機網址（HOST_NOT_ALLOWED），連線前就擋，不送任何請求
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSyncDavClient } from '../electron/guardedWebdav.ts';
import { CleanupDavError, createCleanupDav } from '../electron/narrowCloudDav.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockRequestEntry, MockWebDavServer } from '../scripts/mock-webdav.ts';

let tmpRoot: string;
let server: MockWebDavServer;
const log: MockRequestEntry[] = [];
let clientsCreated = 0;

const allowAll = () => true;
const options = () => ({
  mode: 'loopback-only' as const,
  timeoutMs: 5000,
  clientFactory: (url: string, credentials: { username?: string; password?: string }) => {
    clientsCreated++;
    return createSyncDavClient(url, credentials, 'loopback-only');
  },
});
const connection = () => ({ url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD });

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-narrow-dav-'));
  server = await startMockWebDav({ root: tmpRoot, port: 0, onRequest: (e) => log.push(e) });
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(server.davDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(server.davDir, 'gallery'), { recursive: true });
  fs.writeFileSync(path.join(server.davDir, 'gallery', 'a.png.e2ee'), 'a');
  server.faults.clear();
  log.length = 0;
  clientsCreated = 0;
});

describe('narrowCloudDav：轉址不跟', () => {
  it('伺服器回 302 轉到別處：結果是 REDIRECT，沒有任何請求送去轉址的網址', async () => {
    server.faults.add({ method: 'PROPFIND', path: '/gallery', action: { type: 'redirect', location: 'http://127.0.0.1:1/elsewhere/' } });
    const dav = createCleanupDav(connection(), options(), allowAll);
    const error = await dav.list('/gallery/').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CleanupDavError);
    expect((error as CleanupDavError).info.code).toBe('REDIRECT');
    expect(clientsCreated).toBe(1);
    expect(log.every((e) => !e.path.startsWith('/elsewhere'))).toBe(true);
  });

  it('沒有 Location 的 3xx 也是 REDIRECT', async () => {
    server.faults.add({ method: 'PROPFIND', path: '/gallery', action: { type: 'status', status: 302 } });
    const dav = createCleanupDav(connection(), options(), allowAll);
    await expect(dav.list('/gallery/')).rejects.toMatchObject({ info: { code: 'REDIRECT' } });
  });
});

describe('narrowCloudDav：每個請求一條新連線', () => {
  it('連做三個動作，就建三個用戶端', async () => {
    const dav = createCleanupDav(connection(), options(), allowAll);
    await dav.list('/gallery/');
    await dav.stat('/gallery/a.png.e2ee');
    await dav.list('/gallery/');
    expect(clientsCreated).toBe(3);
  });
});

describe('narrowCloudDav：loopback-only 只准本機', () => {
  it('非本機網址：建立時就丟 HOST_NOT_ALLOWED，一個請求都沒送', () => {
    for (const url of ['https://app.koofr.net/dav/Koofr', 'http://192.168.1.5/dav', 'https://example.com/']) {
      let thrown: unknown;
      try {
        createCleanupDav({ url, username: 'u', password: 'p' }, options(), allowAll);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, url).toBeInstanceOf(CleanupDavError);
      expect((thrown as CleanupDavError).info.code, url).toBe('HOST_NOT_ALLOWED');
    }
    expect(clientsCreated).toBe(0);
    expect(log).toEqual([]);
  });

  it('本機網址可以用', async () => {
    const dav = createCleanupDav(connection(), options(), allowAll);
    const entries = await dav.list('/gallery/');
    expect(entries?.map((e) => e.name)).toEqual(['a.png.e2ee']);
  });
});
