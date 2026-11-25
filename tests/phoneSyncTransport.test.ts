// 手機版的 SyncTransport（src/platform/phoneSyncTransport.ts），對照 tests/syncDavHandlers.test.ts（電腦版）。
// 外掛用 tests/fakeWebDavPlugin.ts（在 Node 裡照 Kotlin 外掛的規則，真的連本機假雲端 scripts/mock-webdav.ts，連接埠由系統挑）。
// 重點：
// - 路徑不在 /LifeSync/ 底下、或要動受保護的資料夾時，外掛一次都沒被呼叫（伺服器也沒收到請求）
// - 圖庫（/LifeSync/gallery/）只准刪、搬走 .tmp 暫存檔，COPY/MOVE 進去不准覆蓋（同電腦版）
// - 外掛只認完整網址：網址本身有路徑（Koofr 的 /dav/Koofr）時，送出的網址和列出來的路徑都對
// - 下載、上傳經過 base64 位元組不變；下載上限預設 8 MB、最多 32 MB；COPY/MOVE 一律明確送 overwrite
// - 外掛的錯誤轉成 SyncTransportError（code、status、serverDate、serverTime）
// - 和電腦版互通：電腦版上傳的，手機版讀得到；反過來也一樣
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeWebDavPlugin } from './fakeWebDavPlugin.ts';
import type { FakeWebDavPlugin } from './fakeWebDavPlugin.ts';
import { performSyncDav } from '../electron/syncDavHandlers.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { createElectronSyncTransport } from '../src/platform/electronSyncTransport.ts';
import { createPhoneSyncTransport, fromPluginError, PHONE_MAX_GET_BYTES } from '../src/platform/phoneSyncTransport.ts';
import type { PhoneWebDav } from '../src/platform/phoneSyncTransport.ts';
import { SyncTransportError } from '../src/platform/syncTransport.ts';
import type { SyncTransport } from '../src/platform/syncTransport.ts';
import { DEFAULT_MAX_GET_BYTES, entryPathFromUrl, resolveSyncDavUrl } from '../src/shared/syncDav.ts';
import type { SyncDavRequest, SyncDavResponse } from '../src/shared/syncDav.ts';

let tmpRoot: string;
let server: MockWebDavServer;
const requests: string[] = [];
let plugin: FakeWebDavPlugin;
let transport: SyncTransport;
let connection: { url: string; username: string; password: string };

/** 丟出的 SyncTransportError */
async function errorOf(promise: Promise<unknown>): Promise<SyncTransportError> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(SyncTransportError);
    return e as SyncTransportError;
  }
  throw new Error('expected the call to fail');
}

const davFile = (...segments: string[]) => path.join(server.davDir, ...segments);

async function makeSyncDir(t: SyncTransport) {
  await t.mkcol('/LifeSync/');
  return t.mkcol('/LifeSync/sync/');
}

const expectServerTime = (meta: { serverDate: string | null; serverTime: number | null; status: number }) => {
  expect(meta.serverDate).toMatch(/GMT$/);
  expect(meta.serverTime).toBe(Date.parse(meta.serverDate!));
  expect(Math.abs(meta.serverTime! - Date.now())).toBeLessThan(60_000);
};

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-phone-transport-'));
  server = await startMockWebDav({ root: tmpRoot, port: 0, log: (line) => requests.push(line) });
  connection = { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD };
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(server.davDir, { recursive: true, force: true });
  fs.mkdirSync(server.davDir, { recursive: true });
  // 舊的雲端檔案：新同步絕對不能碰
  fs.writeFileSync(davFile('lifesync_backup_e2ee.dat'), 'old backup');
  fs.mkdirSync(davFile('gallery'));
  fs.writeFileSync(davFile('gallery', 'cat.jpg'), 'cat');
  requests.length = 0;
  plugin = createFakeWebDavPlugin();
  transport = createPhoneSyncTransport(connection, plugin);
});
afterEach(() => server.faults.clear());

describe('每個動作（mkcol/put/list/stat/get/copy/move/delete）都能用，而且帶伺服器時間', () => {
  it('完整走一次：建資料夾、上傳、列出、查詢、下載、複製、搬移、刪除', async () => {
    const mk = await transport.mkcol('/LifeSync/');
    expect(mk.status).toBe(201);
    expectServerTime(mk);
    for (const dir of ['/LifeSync/sync/', '/LifeSync/sync/versions/', '/LifeSync/savepoints/', '/LifeSync/gallery']) {
      expectServerTime(await transport.mkcol(dir));
    }
    expect(fs.readdirSync(davFile('LifeSync')).sort()).toEqual(['gallery', 'savepoints', 'sync']);

    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const put = await transport.put('/LifeSync/sync/0123456789ab.lsync.tmp', bytes);
    expect(put.bytes).toBe(bytes.length);
    expectServerTime(put);
    expect([...fs.readFileSync(davFile('LifeSync', 'sync', '0123456789ab.lsync.tmp'))]).toEqual([...bytes]);

    const moved = await transport.move('/LifeSync/sync/0123456789ab.lsync.tmp', '/LifeSync/sync/0123456789ab.lsync');
    expect(moved.status).toBe(201);
    expectServerTime(moved);

    expectServerTime(await transport.copy('/LifeSync/sync/0123456789ab.lsync', '/LifeSync/sync/versions/0123456789ab.prev-20261124-000000Z.lsync'));

    const listed = await transport.list('/LifeSync/sync/');
    expectServerTime(listed);
    expect(listed.items.map((i) => [i.name, i.path, i.isDir])).toEqual([
      ['0123456789ab.lsync', '/LifeSync/sync/0123456789ab.lsync', false],
      ['versions', '/LifeSync/sync/versions/', true],
    ]);
    const file = listed.items[0];
    expect(file.size).toBe(bytes.length);
    expect(file.etag).toMatch(/^".+"$/);
    expect(file.lastModified).toBeGreaterThan(0);
    expect(file.contentType).toBe('application/octet-stream');
    expect(listed.items[1].size).toBeNull();

    const versions = await transport.list(listed.items[1].path);
    expect(versions.items.map((i) => i.path)).toEqual(['/LifeSync/sync/versions/0123456789ab.prev-20261124-000000Z.lsync']);

    const stat = await transport.stat('/LifeSync/sync/0123456789ab.lsync');
    expectServerTime(stat);
    expect(stat.item).toMatchObject({ name: '0123456789ab.lsync', path: '/LifeSync/sync/0123456789ab.lsync', isDir: false, size: bytes.length });
    expect((await transport.stat('/LifeSync/sync')).item).toMatchObject({ name: 'sync', path: '/LifeSync/sync/', isDir: true });
    expect((await transport.stat('/LifeSync')).item).toMatchObject({ name: 'LifeSync', path: '/LifeSync/', isDir: true });
    expect((await transport.list('/LifeSync/')).items.map((i) => i.path)).toEqual(['/LifeSync/gallery/', '/LifeSync/savepoints/', '/LifeSync/sync/']);

    const got = await transport.get('/LifeSync/sync/0123456789ab.lsync');
    expectServerTime(got);
    expect(got.data).toBeInstanceOf(Uint8Array);
    expect([...got.data]).toEqual([...bytes]);
    expect(got.size).toBe(bytes.length);
    expect(got.etag).toBe(file.etag);
    expect(got.lastModified).toBeGreaterThan(0);

    const deleted = await transport.delete('/LifeSync/sync/versions/0123456789ab.prev-20261124-000000Z.lsync');
    expect(deleted.status).toBe(204);
    expectServerTime(deleted);
    expect((await transport.list('/LifeSync/sync/versions/')).items).toEqual([]);

    expect(fs.readFileSync(davFile('lifesync_backup_e2ee.dat'), 'utf8')).toBe('old backup');
    expect(fs.readFileSync(davFile('gallery', 'cat.jpg'), 'utf8')).toBe('cat');
  });

  it('送給外掛的是完整網址和帳號密碼；下載、上傳一律用 base64；COPY/MOVE 一律明確送 overwrite', async () => {
    await makeSyncDir(transport);
    await transport.put('/LifeSync/sync/a', new Uint8Array([1]), { contentType: 'application/x-lsync' });
    await transport.get('/LifeSync/sync/a');
    await transport.copy('/LifeSync/sync/a', '/LifeSync/sync/b');
    await transport.move('/LifeSync/sync/b', '/LifeSync/sync/c', { overwrite: true });
    await transport.copy('/LifeSync/sync/a', '/LifeSync/sync/d', { overwrite: false });
    const byMethod = (m: string) => plugin.calls.filter((c) => c.method === m).map((c) => c.options);
    expect(byMethod('mkcol')[0]).toEqual({ url: `${server.url}LifeSync/`, username: MOCK_USERNAME });
    expect(byMethod('putText')).toEqual([{ url: `${server.url}LifeSync/sync/a`, username: MOCK_USERNAME, encoding: 'base64', contentType: 'application/x-lsync' }]);
    expect(byMethod('getText')).toEqual([{ url: `${server.url}LifeSync/sync/a`, username: MOCK_USERNAME, encoding: 'base64', maxBytes: DEFAULT_MAX_GET_BYTES }]);
    expect([...byMethod('copy'), ...byMethod('move')].map((o) => [o.destination, o.overwrite])).toEqual([
      [`${server.url}LifeSync/sync/b`, false],
      [`${server.url}LifeSync/sync/d`, false],
      [`${server.url}LifeSync/sync/c`, true],
    ]);
  });

  it('檔名有空白、中文時正確編碼，列出來的名稱是解碼後的', async () => {
    await makeSyncDir(transport);
    await transport.put('/LifeSync/sync/探測 檔.txt', new TextEncoder().encode('probe'));
    expect(fs.readFileSync(davFile('LifeSync', 'sync', '探測 檔.txt'), 'utf8')).toBe('probe');
    const listed = await transport.list('/LifeSync/sync/');
    expect(listed.items.map((i) => [i.name, i.path])).toEqual([['探測 檔.txt', '/LifeSync/sync/探測 檔.txt']]);
    expect(new TextDecoder().decode((await transport.get(listed.items[0].path)).data)).toBe('probe');
    expect(plugin.calls.find((c) => c.method === 'putText')!.options.url).toBe(`${server.url}LifeSync/sync/%E6%8E%A2%E6%B8%AC%20%E6%AA%94.txt`);
  });

  for (const suffix of ['dav/Koofr', 'dav/Koofr/']) {
    it(`WebDAV 網址本身有路徑（${suffix}）：/LifeSync/sync/ 放在那個路徑底下，列出來的路徑去掉那一段`, async () => {
      fs.mkdirSync(davFile('dav', 'Koofr'), { recursive: true });
      const nested = createPhoneSyncTransport({ ...connection, url: `${server.url}${suffix}` }, plugin);
      await makeSyncDir(nested);
      await nested.put('/LifeSync/sync/a.lsync', new Uint8Array([1]));
      expect(fs.existsSync(davFile('dav', 'Koofr', 'LifeSync', 'sync', 'a.lsync'))).toBe(true);
      expect((await nested.list('/LifeSync/sync/')).items.map((i) => i.path)).toEqual(['/LifeSync/sync/a.lsync']);
      expect((await nested.list('/LifeSync/')).items.map((i) => [i.name, i.path])).toEqual([['sync', '/LifeSync/sync/']]);
      expect((await nested.stat('/LifeSync/sync/a.lsync')).item.path).toBe('/LifeSync/sync/a.lsync');
      expect((await nested.stat('/LifeSync/')).item).toMatchObject({ name: 'LifeSync', path: '/LifeSync/' });
      expect(plugin.calls.find((c) => c.method === 'putText')!.options.url).toBe(`${server.url}dav/Koofr/LifeSync/sync/a.lsync`);
    });
  }

  it('上傳、下載的位元組不變（0～255 每個值、空檔、1 MB）', async () => {
    await makeSyncDir(transport);
    const all = new Uint8Array(256).map((_, i) => i);
    const big = new Uint8Array(1024 * 1024).map((_, i) => (i * 131 + 17) % 256);
    for (const [name, bytes] of [['all', all], ['empty', new Uint8Array(0)], ['big', big]] as const) {
      await transport.put(`/LifeSync/sync/${name}`, bytes);
      expect(fs.readFileSync(davFile('LifeSync', 'sync', name)).equals(Buffer.from(bytes))).toBe(true);
      const got = await transport.get(`/LifeSync/sync/${name}`);
      expect(Buffer.from(got.data).equals(Buffer.from(bytes))).toBe(true);
      expect(got.size).toBe(bytes.length);
    }
  });

  it('和電腦版互通：電腦版上傳的手機版讀得到、列得出；手機版上傳的電腦版也一樣', async () => {
    const desktop = createElectronSyncTransport(connection, {
      syncDav: (request: SyncDavRequest) => performSyncDav(request, { enabled: true, mode: 'loopback-only' }) as Promise<SyncDavResponse>,
    });
    await makeSyncDir(desktop);
    await desktop.put('/LifeSync/sync/aaaaaaaaaaaa.lsync', new Uint8Array([1, 2, 3]));
    await transport.put('/LifeSync/sync/bbbbbbbbbbbb.lsync', new Uint8Array([4, 5]));
    const fromPhone = await transport.list('/LifeSync/sync/');
    const fromDesktop = await desktop.list('/LifeSync/sync/');
    const shape = (items: { name: string; path: string; isDir: boolean; size: number | null; etag: string | null }[]) =>
      items.map(({ name, path: p, isDir, size, etag }) => ({ name, path: p, isDir, size, etag }));
    expect(shape(fromPhone.items)).toEqual(shape(fromDesktop.items));
    expect([...(await transport.get('/LifeSync/sync/aaaaaaaaaaaa.lsync')).data]).toEqual([1, 2, 3]);
    expect([...(await desktop.get('/LifeSync/sync/bbbbbbbbbbbb.lsync')).data]).toEqual([4, 5]);
  });
});

describe('錯誤代號（同 Android 外掛、同電腦版）', () => {
  it('不存在：NOT_FOUND；資料夾已存在：ALREADY_EXISTS；上層不存在：CONFLICT；目的地已存在：PRECONDITION_FAILED', async () => {
    expect((await errorOf(transport.get('/LifeSync/sync/none.lsync'))).code).toBe('NOT_FOUND');
    expect((await errorOf(transport.stat('/LifeSync/sync/'))).code).toBe('NOT_FOUND');
    expect((await errorOf(transport.list('/LifeSync/sync/'))).code).toBe('NOT_FOUND');
    expect((await errorOf(transport.delete('/LifeSync/sync/none.lsync'))).code).toBe('NOT_FOUND');
    await makeSyncDir(transport);
    const exists = await errorOf(transport.mkcol('/LifeSync/sync/'));
    expect(exists.code).toBe('ALREADY_EXISTS');
    expect(exists.status).toBe(405);
    expectServerTime(exists as unknown as { serverDate: string; serverTime: number; status: number });
    expect((await errorOf(transport.put('/LifeSync/sync/no-dir/a.lsync', new Uint8Array([1])))).code).toBe('CONFLICT');
    await transport.put('/LifeSync/sync/a', new Uint8Array([1]));
    await transport.put('/LifeSync/sync/b', new Uint8Array([2]));
    expect((await errorOf(transport.move('/LifeSync/sync/a', '/LifeSync/sync/b'))).code).toBe('PRECONDITION_FAILED');
    expect((await errorOf(transport.copy('/LifeSync/sync/a', '/LifeSync/sync/b'))).code).toBe('PRECONDITION_FAILED');
    expect(fs.readFileSync(davFile('LifeSync', 'sync', 'b'))[0]).toBe(2);
    expect((await transport.move('/LifeSync/sync/a', '/LifeSync/sync/b', { overwrite: true })).status).toBe(204);
    expect(fs.readFileSync(davFile('LifeSync', 'sync', 'b'))[0]).toBe(1);
  });

  it('帳號密碼錯：AUTH_FAILED；伺服器 500：SERVER_ERROR；不支援 COPY/MOVE：UNSUPPORTED_METHOD', async () => {
    const wrong = createPhoneSyncTransport({ ...connection, password: 'wrong' }, plugin);
    const auth = await errorOf(wrong.list('/LifeSync/sync/'));
    expect([auth.code, auth.status]).toEqual(['AUTH_FAILED', 401]);
    expect(auth.message).not.toContain('wrong');
    server.faults.add({ method: 'MOVE', action: { type: 'status', status: 500 } });
    await makeSyncDir(transport);
    await transport.put('/LifeSync/sync/a', new Uint8Array([1]));
    const e = await errorOf(transport.move('/LifeSync/sync/a', '/LifeSync/sync/b'));
    expect([e.code, e.status]).toEqual(['SERVER_ERROR', 500]);
    expectServerTime(e as unknown as { serverDate: string; serverTime: number; status: number });
    server.faults.clear();
    server.faults.add({ method: 'COPY', action: { type: 'status', status: 501 } });
    expect((await errorOf(transport.copy('/LifeSync/sync/a', '/LifeSync/sync/b'))).code).toBe('UNSUPPORTED_METHOD');
  });

  it('下載超過 maxBytes：TOO_LARGE；上傳、下載到一半斷線：NETWORK', async () => {
    await makeSyncDir(transport);
    await transport.put('/LifeSync/sync/big', new Uint8Array(1000));
    expect((await errorOf(transport.get('/LifeSync/sync/big', { maxBytes: 999 }))).code).toBe('TOO_LARGE');
    expect((await transport.get('/LifeSync/sync/big', { maxBytes: 1000 })).size).toBe(1000);
    server.faults.add({ method: 'GET', action: { type: 'cut', afterBytes: 10 } });
    expect((await errorOf(transport.get('/LifeSync/sync/big'))).code).toBe('NETWORK');
    server.faults.clear();
    server.faults.add({ method: 'PUT', action: { type: 'cut', afterBytes: 10 } });
    expect((await errorOf(transport.put('/LifeSync/sync/big', new Uint8Array(5000)))).code).toBe('NETWORK');
    expect(fs.statSync(davFile('LifeSync', 'sync', 'big')).size).toBe(1000);
  });

  it('maxBytes：預設 8 MB；超過 32 MB 的照 32 MB 下載；負數、小數、不是數字時 INVALID_ARGUMENT，外掛沒被呼叫', async () => {
    await makeSyncDir(transport);
    await transport.put('/LifeSync/sync/x', new Uint8Array(3));
    await transport.get('/LifeSync/sync/x', { maxBytes: 64 * 1024 * 1024 });
    await transport.get('/LifeSync/sync/x', { maxBytes: 0 }).catch(() => {});
    expect(plugin.calls.filter((c) => c.method === 'getText').map((c) => c.options.maxBytes)).toEqual([PHONE_MAX_GET_BYTES, 0]);
    expect(PHONE_MAX_GET_BYTES).toBe(32 * 1024 * 1024);
    plugin.calls.length = 0;
    for (const maxBytes of [-1, 1.5, Number.NaN, '10' as unknown as number]) {
      expect((await errorOf(transport.get('/LifeSync/sync/x', { maxBytes }))).code).toBe('INVALID_ARGUMENT');
    }
    expect(plugin.calls).toEqual([]);
  });

  it('伺服器沒開：NETWORK（沒有狀態碼和伺服器時間）', async () => {
    const closed = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const port = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(port));
      });
    });
    const t = createPhoneSyncTransport({ ...connection, url: `http://127.0.0.1:${closed}/` }, plugin);
    const e = await errorOf(t.list('/LifeSync/sync/'));
    expect([e.code, e.status, e.serverDate, e.serverTime]).toEqual(['NETWORK', null, null, null]);
  });

  it('逾時：TIMEOUT', async () => {
    server.faults.add({ action: { type: 'delay', ms: 400 } });
    const e = await errorOf(createPhoneSyncTransport(connection, createFakeWebDavPlugin({ timeoutMs: 100 })).list('/LifeSync/sync/'));
    expect(e.code).toBe('TIMEOUT');
  });

  it('伺服器要求轉址：REDIRECT（外掛不跟著轉）', async () => {
    await makeSyncDir(transport);
    server.faults.add({ path: '/LifeSync/sync/a', action: { type: 'redirect', location: `${server.url}gallery/cat.jpg`, status: 302 } });
    expect((await errorOf(transport.get('/LifeSync/sync/a'))).code).toBe('REDIRECT');
    expect(fs.readFileSync(davFile('gallery', 'cat.jpg'), 'utf8')).toBe('cat');
  });

  it('網址不是測試版准連的主機：HOST_NOT_ALLOWED（外掛擋下，沒有送出）', async () => {
    for (const url of ['https://app.koofr.net/dav/Koofr', 'http://127.1:8765/']) {
      const t = createPhoneSyncTransport({ ...connection, url }, plugin);
      expect([url, (await errorOf(t.list('/LifeSync/sync/'))).code]).toEqual([url, 'HOST_NOT_ALLOWED']);
    }
    expect(requests).toEqual([]);
  });

  it('網址不是 http(s)、帶帳號密碼、查詢字串、#：INVALID_ARGUMENT，外掛沒被呼叫', async () => {
    const host = server.url.replace('http://', '');
    for (const url of [`http://u:p@${host}`, `${server.url}?a=1`, `${server.url}#x`, 'ftp://127.0.0.1/', 'not a url', '']) {
      const t = createPhoneSyncTransport({ ...connection, url }, plugin);
      expect([url, (await errorOf(t.list('/LifeSync/sync/'))).code]).toEqual([url, 'INVALID_ARGUMENT']);
    }
    expect(plugin.calls).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('上傳的內容不是 Uint8Array：INVALID_ARGUMENT，外掛沒被呼叫', async () => {
    expect((await errorOf(transport.put('/LifeSync/sync/a', 'text' as unknown as Uint8Array))).code).toBe('INVALID_ARGUMENT');
    expect(plugin.calls).toEqual([]);
  });
});

describe('只准 /LifeSync/ 底下：其他路徑在交給外掛前就擋掉', () => {
  const outside = [
    '/lifesync_backup_e2ee.dat',
    '/lifesync_backup_e2ee.dat.prev-20261124T000000Z',
    '/gallery/',
    '/gallery/cat.jpg',
    '/gallery',
    '/',
    '',
    '/lifesync-sync/',
    '/lifesync-sync/a.lsync',
    '/lifesync/sync/a.lsync',
    '/LIFESYNC/sync/a.lsync',
    '/Lifesync/',
    '/LifeSyncX/a',
    '/LifeSync./sync/a',
    'LifeSync/sync/a.lsync',
    'http://127.0.0.1/LifeSync/sync/a',
    '//127.0.0.1/LifeSync/sync/a',
    '/LifeSync/../gallery',
    '/LifeSync/..',
    '/LifeSync/sync/../../lifesync_backup_e2ee.dat',
    '/LifeSync/./sync/a',
    '/LifeSync//sync/a',
    '/LifeSync/%2e%2e/gallery',
    '/LifeSync%2F..%2Fgallery',
    '/LifeSync\\..\\gallery',
    '/LifeSync/sync/a.',
    '/LifeSync/sync/a?x=1',
    '/LifeSync/sync/a#b',
    '/LifeSync/sync/a\u0000',
    '/LifeSync/sync/ a',
  ];

  it('每一種動作都擋（PATH_NOT_ALLOWED），外掛一次都沒被呼叫，伺服器一個請求都沒收到', async () => {
    const calls: Promise<unknown>[] = [];
    for (const p of [...outside, undefined as unknown as string, 42 as unknown as string]) {
      calls.push(
        transport.list(p),
        transport.stat(p),
        transport.mkcol(p),
        transport.get(p),
        transport.put(p, new Uint8Array([1])),
        transport.delete(p),
        transport.copy(p, '/LifeSync/sync/x'),
        transport.move(p, '/LifeSync/sync/x'),
        transport.copy('/LifeSync/sync/x', p),
        transport.move('/LifeSync/sync/x', p, { overwrite: true }),
      );
    }
    for (const call of calls) expect((await errorOf(call)).code).toBe('PATH_NOT_ALLOWED');
    expect(plugin.calls).toEqual([]);
    expect(requests).toEqual([]);
    expect(fs.readFileSync(davFile('lifesync_backup_e2ee.dat'), 'utf8')).toBe('old backup');
  });

  it('網址不能用時，路徑不對的仍然回 PATH_NOT_ALLOWED（先檢查路徑，同電腦版）', async () => {
    const t = createPhoneSyncTransport({ ...connection, url: 'ftp://nope/' }, plugin);
    expect((await errorOf(t.get('/gallery/cat.jpg'))).code).toBe('PATH_NOT_ALLOWED');
    expect((await errorOf(t.copy('/LifeSync/sync/a', '/gallery/x'))).code).toBe('PATH_NOT_ALLOWED');
    expect((await errorOf(t.delete('/LifeSync/sync/'))).code).toBe('PATH_NOT_ALLOWED');
  });

  it('/LifeSync/ 本身和 sync/、sync/versions/、savepoints/、gallery/ 不准刪除、複製、搬移，也不准被蓋掉', async () => {
    const folders = ['/LifeSync/', '/LifeSync', '/LifeSync/sync/', '/LifeSync/sync', '/LifeSync/sync/versions/', '/LifeSync/savepoints/', '/LifeSync/gallery', '/LifeSync/SYNC/'];
    const calls: Promise<unknown>[] = [];
    for (const dir of folders) {
      calls.push(
        transport.delete(dir),
        transport.move(dir, '/LifeSync/old/'),
        transport.copy(dir, '/LifeSync/x/'),
        transport.move('/LifeSync/sync/a', dir, { overwrite: true }),
        transport.copy('/LifeSync/sync/a', dir),
      );
    }
    for (const call of calls) expect((await errorOf(call)).code).toBe('PATH_NOT_ALLOWED');
    expect(plugin.calls).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('受保護的資料夾裡的檔案可以刪、可以搬；其他資料夾可以刪', async () => {
    await makeSyncDir(transport);
    await transport.mkcol('/LifeSync/savepoints/');
    await transport.mkcol('/LifeSync/gallery/');
    await transport.put('/LifeSync/savepoints/20261124-153000Z-0123456789ab.auto.lsync', new Uint8Array([1]));
    // 圖庫裡只有暫存檔可以搬走（見下面「圖庫的寫入規則」）
    await transport.put('/LifeSync/gallery/cat.jpg.e2ee.0123456789ab.tmp', new Uint8Array([2]));
    await transport.mkcol('/LifeSync/sync/scratch/');
    expect((await transport.delete('/LifeSync/savepoints/20261124-153000Z-0123456789ab.auto.lsync')).status).toBe(204);
    expect((await transport.move('/LifeSync/gallery/cat.jpg.e2ee.0123456789ab.tmp', '/LifeSync/gallery/cat.jpg.e2ee')).status).toBe(201);
    expect((await transport.delete('/LifeSync/sync/scratch/')).status).toBe(204);
    expect(fs.readdirSync(davFile('LifeSync', 'savepoints'))).toEqual([]);
    expect(fs.readdirSync(davFile('LifeSync', 'gallery'))).toEqual(['cat.jpg.e2ee']);
    expect(fs.readdirSync(davFile('gallery'))).toEqual(['cat.jpg']);
  });
});

describe('圖庫的寫入規則（同電腦版：/LifeSync/gallery/ 的正式檔只新增，不刪除、不覆蓋）', () => {
  const FINAL = '/LifeSync/gallery/cat.jpg.e2ee';
  const TEMP = '/LifeSync/gallery/dog.jpg.e2ee.0123456789ab.tmp';
  const PROBE = '/LifeSync/gallery/0123456789ab.probe.tmp';

  async function makeGallery() {
    await transport.mkcol('/LifeSync/');
    await transport.mkcol('/LifeSync/sync/');
    await transport.mkcol('/LifeSync/gallery/');
    await transport.put(FINAL, new Uint8Array([1]));
    await transport.put(TEMP, new Uint8Array([2]));
    await transport.put(PROBE, new Uint8Array([3]));
    await transport.put('/LifeSync/sync/a', new Uint8Array([4]));
    // 等這 7 個請求記進紀錄，之後清掉紀錄才不會混進晚到的
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(7));
    requests.length = 0;
    plugin.calls.length = 0;
  }

  it('刪正式檔、搬走正式檔、覆蓋到圖庫裡：PATH_NOT_ALLOWED，外掛沒被呼叫，檔案原封不動', async () => {
    await makeGallery();
    const calls = [
      transport.delete(FINAL),
      transport.delete('/LifeSync/Gallery/cat.jpg.e2ee'),
      transport.delete('/LifeSync/GALLERY/cat.jpg.e2ee'),
      transport.delete('/LifeSync/gallery/sub/'),
      transport.delete('/LifeSync/gallery/sub/a.tmp'),
      transport.delete(`${TEMP}/`),
      transport.delete('/LifeSync/gallery/cat.jpg.e2ee.TMP'),
      transport.move(FINAL, '/LifeSync/gallery/other.e2ee'),
      transport.move(FINAL, '/LifeSync/sync/x'),
      transport.move(TEMP, FINAL, { overwrite: true }),
      transport.copy('/LifeSync/sync/a', FINAL, { overwrite: true }),
      transport.copy(TEMP, '/LifeSync/Gallery/x.e2ee', { overwrite: true }),
      transport.move('/LifeSync/sync/a', '/LifeSync/gallery/sub/x', { overwrite: true }),
    ];
    for (const call of calls) expect((await errorOf(call)).code).toBe('PATH_NOT_ALLOWED');
    expect(plugin.calls).toEqual([]);
    expect(requests).toEqual([]);
    expect(fs.readdirSync(davFile('LifeSync', 'gallery')).sort()).toEqual([
      '0123456789ab.probe.tmp', 'cat.jpg.e2ee', 'dog.jpg.e2ee.0123456789ab.tmp',
    ]);
    expect(fs.readFileSync(davFile('LifeSync', 'gallery', 'cat.jpg.e2ee'))).toEqual(Buffer.from([1]));
  });

  it('暫存檔可以刪、可以 MOVE 成正式檔（不覆蓋）；正式檔可以當 COPY 的來源；上傳照常', async () => {
    await makeGallery();
    expect((await errorOf(transport.move(TEMP, FINAL))).code).toBe('PRECONDITION_FAILED');
    expect(fs.readFileSync(davFile('LifeSync', 'gallery', 'cat.jpg.e2ee'))).toEqual(Buffer.from([1]));
    expect((await transport.move(TEMP, '/LifeSync/gallery/dog.jpg.e2ee')).status).toBe(201);
    expect((await transport.delete(PROBE)).status).toBe(204);
    expect((await transport.copy(FINAL, '/LifeSync/gallery/copy.e2ee')).status).toBe(201);
    expect((await transport.copy(FINAL, '/LifeSync/sync/a', { overwrite: true })).status).toBe(204);
    expect((await transport.put('/LifeSync/gallery/new.e2ee', new Uint8Array([5]))).bytes).toBe(1);
    expect(fs.readdirSync(davFile('LifeSync', 'gallery')).sort()).toEqual(['cat.jpg.e2ee', 'copy.e2ee', 'dog.jpg.e2ee', 'new.e2ee']);
  });

  it('手機版沒有讀舊圖庫的動作', () => {
    expect(transport.legacyGallery).toBeUndefined();
  });
});

describe('外掛回來的東西不預設正確', () => {
  /** 只回傳固定內容的假外掛 */
  const stub = (overrides: Partial<PhoneWebDav>): PhoneWebDav => {
    const unused = () => Promise.reject(new Error('not used'));
    return { list: unused, stat: unused, mkcol: unused, getText: unused, putText: unused, copy: unused, move: unused, delete: unused, ...overrides } as PhoneWebDav;
  };
  const base = 'https://dav.example/dav/Koofr';
  const ok = { status: 207, serverDate: null, serverTime: null };
  const entry = (url: string, isDir = false) => ({ name: 'x', url, isDir, size: 3, lastModified: 1, etag: '"e"', contentType: null });

  it('列出的項目不在用戶填的網址底下、或不在 /LifeSync/ 底下：略過', async () => {
    const t = createPhoneSyncTransport(
      { url: base },
      stub({
        list: async () => ({
          ...ok,
          items: [
            entry('https://dav.example/dav/Koofr/LifeSync/sync/a.lsync'),
            entry('https://dav.example/dav/Koofr/LifeSync/sync/versions', true),
            entry('https://dav.example/other/LifeSync/sync/b.lsync'),
            entry('https://dav.example/dav/Koofr/gallery/c.jpg'),
            entry('https://dav.example/dav/Koofr/LifeSync/sync/a%2Fb'),
            entry('not a url'),
            { ...entry('https://dav.example/dav/Koofr/LifeSync/sync/d'), isDir: 'no' },
            null,
          ] as never,
        }),
      }),
    );
    const listed = await t.list('/LifeSync/sync/');
    expect(listed.items).toEqual([
      { name: 'a.lsync', path: '/LifeSync/sync/a.lsync', isDir: false, size: 3, lastModified: 1, etag: '"e"', contentType: null },
      { name: 'versions', path: '/LifeSync/sync/versions/', isDir: true, size: null, lastModified: 1, etag: '"e"', contentType: null },
    ]);
  });

  it('回傳格式不對：BAD_RESPONSE；查詢的項目用不了：BAD_RESPONSE', async () => {
    const badList = createPhoneSyncTransport({ url: base }, stub({ list: async () => ({ ...ok, items: 'x' }) as never }));
    expect((await errorOf(badList.list('/LifeSync/sync/'))).code).toBe('BAD_RESPONSE');
    const noStatus = createPhoneSyncTransport({ url: base }, stub({ mkcol: async () => ({}) as never }));
    expect((await errorOf(noStatus.mkcol('/LifeSync/'))).code).toBe('BAD_RESPONSE');
    const badStat = createPhoneSyncTransport({ url: base }, stub({ stat: async () => ({ ...ok, item: entry('https://dav.example/elsewhere/x') }) }));
    expect((await errorOf(badStat.stat('/LifeSync/sync/x'))).code).toBe('BAD_RESPONSE');
    const badData = createPhoneSyncTransport({ url: base }, stub({ getText: async () => ({ ...ok, data: '***', size: 3, etag: null, lastModified: null }) }));
    expect((await errorOf(badData.get('/LifeSync/sync/x'))).code).toBe('BAD_RESPONSE');
    const tooBig = createPhoneSyncTransport({ url: base }, stub({ getText: async () => ({ ...ok, data: 'AAAA', size: 3, etag: null, lastModified: null }) }));
    expect((await errorOf(tooBig.get('/LifeSync/sync/x', { maxBytes: 2 }))).code).toBe('TOO_LARGE');
  });

  it('外掛的錯誤：代號、狀態碼、伺服器時間原樣帶過來；不認得的代號（例如沒有這個外掛）是 UNKNOWN', async () => {
    const serverDate = 'Tue, 24 Nov 2026 08:00:00 GMT';
    const rejecting = (error: unknown) => createPhoneSyncTransport({ url: base }, stub({ delete: () => Promise.reject(error) }));
    const e = await errorOf(rejecting(Object.assign(new Error('DELETE failed with HTTP 423'), { code: 'LOCKED', data: { status: 423, serverDate, serverTime: Date.parse(serverDate) } })).delete('/LifeSync/sync/a'));
    expect([e.code, e.status, e.serverDate, e.serverTime, e.message]).toEqual(['LOCKED', 423, serverDate, Date.parse(serverDate), 'DELETE failed with HTTP 423']);

    const missing = await errorOf(rejecting(Object.assign(new Error('"WebDav" plugin is not implemented on web'), { code: 'UNIMPLEMENTED' })).delete('/LifeSync/sync/a'));
    expect([missing.code, missing.status, missing.serverTime]).toEqual(['UNKNOWN', null, null]);
    expect(missing.message).toContain('UNIMPLEMENTED');

    expect(fromPluginError('boom')).toMatchObject({ code: 'UNKNOWN', message: 'boom', status: null });
    expect(fromPluginError({ code: 'NETWORK', message: 'offline', data: { status: 'x', serverDate: 5 } })).toMatchObject({
      code: 'NETWORK',
      status: null,
      serverDate: null,
      serverTime: null,
    });
  });
});

describe('路徑 ↔ 網址（src/shared/syncDav.ts 新增的兩個函式）', () => {
  it('resolveSyncDavUrl：接在用戶填的網址後面，每段各自編碼；網址或路徑不能用時回 null', () => {
    expect(resolveSyncDavUrl('http://127.0.0.1:8765/', '/LifeSync/sync/a.lsync')).toBe('http://127.0.0.1:8765/LifeSync/sync/a.lsync');
    expect(resolveSyncDavUrl('http://127.0.0.1:8765', '/LifeSync')).toBe('http://127.0.0.1:8765/LifeSync/');
    expect(resolveSyncDavUrl('https://app.koofr.net/dav/Koofr', '/LifeSync/sync/')).toBe('https://app.koofr.net/dav/Koofr/LifeSync/sync/');
    expect(resolveSyncDavUrl('https://app.koofr.net/dav/Koofr//', '/LifeSync/sync/a b')).toBe('https://app.koofr.net/dav/Koofr/LifeSync/sync/a%20b');
    expect(resolveSyncDavUrl(' https://h.example/My%20Files/ ', '/LifeSync/探')).toBe('https://h.example/My%20Files/LifeSync/%E6%8E%A2');
    expect(resolveSyncDavUrl(new URL('https://h.example/x/'), '/LifeSync/a')).toBe('https://h.example/x/LifeSync/a');
    // 主機照用戶的寫法，不先換成標準寫法（交給外掛的防護照原樣判斷，見上面 127.1 的 HOST_NOT_ALLOWED）
    expect(resolveSyncDavUrl('http://127.1:8765/', '/LifeSync/a')).toBe('http://127.1:8765/LifeSync/a');
    for (const url of ['ftp://h/', 'http://u:p@h/', 'http://h/?q=1', 'http://h/?', 'http://h/#x', 'http://h/#', 'http://h\\x/', 'nope', '']) {
      expect([url, resolveSyncDavUrl(url, '/LifeSync/a')]).toEqual([url, null]);
    }
    for (const p of ['/gallery/a', '/LifeSync/../x', '', '/LifeSync/a%2F']) expect([p, resolveSyncDavUrl('http://h/', p)]).toEqual([p, null]);
  });

  it('entryPathFromUrl：去掉用戶填的網址的路徑；資料夾加結尾斜線；不在底下或不在 /LifeSync/ 底下時回 null', () => {
    const base = 'https://app.koofr.net/dav/Koofr';
    expect(entryPathFromUrl(base, 'https://app.koofr.net/dav/Koofr/LifeSync/sync/a.lsync', false)).toBe('/LifeSync/sync/a.lsync');
    expect(entryPathFromUrl(`${base}/`, 'https://app.koofr.net/dav/Koofr/LifeSync/sync', true)).toBe('/LifeSync/sync/');
    expect(entryPathFromUrl(base, 'https://app.koofr.net/dav/Koofr/LifeSync/sync/', true)).toBe('/LifeSync/sync/');
    expect(entryPathFromUrl(base, 'https://app.koofr.net/dav/Koofr/LifeSync/', true)).toBe('/LifeSync/');
    expect(entryPathFromUrl(base, 'https://app.koofr.net/dav/Koofr/LifeSync/sync/a%20b', false)).toBe('/LifeSync/sync/a b');
    expect(entryPathFromUrl('https://h.example/My%20Files', 'https://h.example/My%20Files/LifeSync/a', false)).toBe('/LifeSync/a');
    expect(entryPathFromUrl('http://127.0.0.1:8765/', 'http://127.0.0.1:8765/LifeSync/sync/a', false)).toBe('/LifeSync/sync/a');
    for (const url of [
      'https://app.koofr.net/dav/Koofr',
      'https://app.koofr.net/dav/Koofr/',
      'https://app.koofr.net/dav/Other/LifeSync/a',
      'https://app.koofr.net/LifeSync/a',
      'https://app.koofr.net/dav/Koofr/gallery/a.jpg',
      'https://app.koofr.net/dav/Koofr/LifeSync/a%2Fb',
      'https://app.koofr.net/dav/Koofr/LifeSync/a%5Cb',
      'https://app.koofr.net/dav/Koofr/LifeSync/%E0%A4%A',
      'https://app.koofr.net/dav/Koofr/lifesync/a',
      'not a url',
    ]) {
      expect([url, entryPathFromUrl(base, url, false)]).toEqual([url, null]);
    }
    expect(entryPathFromUrl('ftp://h/', 'ftp://h/LifeSync/a', false)).toBeNull();
  });
});
