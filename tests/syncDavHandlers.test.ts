// 新同步的 WebDAV 動作（electron/syncDavHandlers.ts）和畫面那一側的 SyncTransport（src/platform/electronSyncTransport.ts），
// 真的連本機測試伺服器（scripts/mock-webdav.ts）。重點：
// - 路徑不在 /LifeSync/ 底下的一律在送出前擋掉（伺服器一個請求都沒收到）；受保護的資料夾不准刪除、複製、搬移、蓋掉
// - 圖庫（/LifeSync/gallery/）只准刪、搬走 .tmp 暫存檔，COPY/MOVE 進去不准覆蓋（舊圖庫的動作見 syncDavLegacyGallery.test.ts）
// - 每個結果都帶伺服器的 Date 標頭
// - 重新導向到外部主機被擋下
// - 新同步沒開時什麼都不做
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parsePropfind, performSyncDav, setupSyncDavHandlers } from '../electron/syncDavHandlers.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { createElectronSyncTransport } from '../src/platform/electronSyncTransport.ts';
import { SyncTransportError } from '../src/platform/syncTransport.ts';
import type { SyncTransport } from '../src/platform/syncTransport.ts';
import type { WebDavErrorCode } from '../src/platform/webdavPlugin.ts';
import {
  checkGalleryWrite,
  codeForStatus,
  isInsideSyncGallery,
  isProtectedSyncDavFolder,
  isSyncGalleryTempPath,
  normalizeSyncDavPath,
} from '../src/shared/syncDav.ts';
import type { SyncDavErrorCode, SyncDavRequest, SyncDavResponse } from '../src/shared/syncDav.ts';

// 型別層面確認：Android 外掛的每個錯誤代號，SyncTransport 都有（多出 PATH_NOT_ALLOWED、NEW_SYNC_DISABLED）
type AssertSubset<A, B> = A extends B ? true : never;
const androidCodesCovered: AssertSubset<WebDavErrorCode, SyncDavErrorCode> = true;

let tmpRoot: string;
let server: MockWebDavServer;
const requests: string[] = [];
let transport: SyncTransport;
let connection: { url: string; username: string; password: string };

const enabled = { enabled: true, mode: 'loopback-only' as const };
const invoker = { syncDav: (request: SyncDavRequest) => performSyncDav(request, enabled) as Promise<SyncDavResponse> };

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

/** 建 /LifeSync/ 和 /LifeSync/sync/（WebDAV 的 MKCOL 一次只建一層） */
async function makeSyncDir(t: SyncTransport) {
  await t.mkcol('/LifeSync/');
  return t.mkcol('/LifeSync/sync/');
}

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-sync-dav-'));
  server = await startMockWebDav({ root: tmpRoot, port: 0, log: (line) => requests.push(line) });
  connection = { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD };
  transport = createElectronSyncTransport(connection, invoker);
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
});
afterEach(() => server.faults.clear());

const expectServerTime = (meta: { serverDate: string | null; serverTime: number | null; status: number }) => {
  expect(meta.serverDate).toMatch(/GMT$/);
  expect(meta.serverTime).toBe(Date.parse(meta.serverDate!));
  expect(Math.abs(meta.serverTime! - Date.now())).toBeLessThan(60_000);
};

describe('每個動作（mkcol/put/list/stat/get/copy/move/delete）都能用，而且帶伺服器時間', () => {
  it('完整走一次：建資料夾、上傳、列出、查詢、下載、複製、搬移、刪除', async () => {
    const mk = await transport.mkcol('/LifeSync/');
    expect(mk.status).toBe(201);
    expectServerTime(mk);
    // 受保護的資料夾可以建立
    for (const dir of ['/LifeSync/sync/', '/LifeSync/sync/versions/', '/LifeSync/savepoints/', '/LifeSync/gallery']) {
      expectServerTime(await transport.mkcol(dir));
    }
    expect(fs.readdirSync(davFile('LifeSync')).sort()).toEqual(['gallery', 'savepoints', 'sync']);

    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const put = await transport.put('/LifeSync/sync/0123456789ab.lsync.tmp', bytes);
    expect(put.bytes).toBe(bytes.length);
    expectServerTime(put);

    const moved = await transport.move('/LifeSync/sync/0123456789ab.lsync.tmp', '/LifeSync/sync/0123456789ab.lsync');
    expect(moved.status).toBe(201);
    expectServerTime(moved);

    const copied = await transport.copy('/LifeSync/sync/0123456789ab.lsync', '/LifeSync/sync/versions/0123456789ab.prev-20261124-000000Z.lsync');
    expectServerTime(copied);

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

    const deleted = await transport.delete('/LifeSync/sync/versions/0123456789ab.prev-20261124-000000Z.lsync');
    expect(deleted.status).toBe(204);
    expectServerTime(deleted);
    expect((await transport.list('/LifeSync/sync/versions/')).items).toEqual([]);

    // 舊的雲端檔案沒被動過
    expect(fs.readFileSync(davFile('lifesync_backup_e2ee.dat'), 'utf8')).toBe('old backup');
    expect(fs.readFileSync(davFile('gallery', 'cat.jpg'), 'utf8')).toBe('cat');
  });

  it('檔名有空白、中文時正確編碼，列出來的名稱是解碼後的', async () => {
    await makeSyncDir(transport);
    await transport.put('/LifeSync/sync/探測 檔.txt', new TextEncoder().encode('probe'));
    expect(fs.readFileSync(davFile('LifeSync', 'sync', '探測 檔.txt'), 'utf8')).toBe('probe');
    const listed = await transport.list('/LifeSync/sync/');
    expect(listed.items.map((i) => [i.name, i.path])).toEqual([['探測 檔.txt', '/LifeSync/sync/探測 檔.txt']]);
    expect(new TextDecoder().decode((await transport.get(listed.items[0].path)).data)).toBe('probe');
  });

  it('WebDAV 網址本身有路徑（像 Koofr 的 /dav/Koofr）：/LifeSync/sync/ 放在那個路徑底下', async () => {
    fs.mkdirSync(davFile('dav', 'Koofr'), { recursive: true });
    const nested = createElectronSyncTransport({ ...connection, url: `${server.url}dav/Koofr` }, invoker);
    await makeSyncDir(nested);
    await nested.put('/LifeSync/sync/a.lsync', new Uint8Array([1]));
    expect(fs.existsSync(davFile('dav', 'Koofr', 'LifeSync', 'sync', 'a.lsync'))).toBe(true);
    expect((await nested.list('/LifeSync/sync/')).items.map((i) => i.path)).toEqual(['/LifeSync/sync/a.lsync']);
    expect((await nested.stat('/LifeSync/sync/a.lsync')).item.path).toBe('/LifeSync/sync/a.lsync');
  });
});

describe('錯誤代號（同 Android 外掛）', () => {
  it('不存在：NOT_FOUND；資料夾已存在：ALREADY_EXISTS；上層不存在：CONFLICT；目的地已存在：PRECONDITION_FAILED', async () => {
    expect((await errorOf(transport.get('/LifeSync/sync/none.lsync'))).code).toBe('NOT_FOUND');
    expect((await errorOf(transport.stat('/LifeSync/sync/'))).code).toBe('NOT_FOUND');
    expect((await errorOf(transport.delete('/LifeSync/sync/none.lsync'))).code).toBe('NOT_FOUND');
    await makeSyncDir(transport);
    const exists = await errorOf(transport.mkcol('/LifeSync/sync/'));
    expect(exists.code).toBe('ALREADY_EXISTS');
    expect(exists.status).toBe(405);
    expectServerTime(exists as unknown as { serverDate: string; serverTime: number; status: number });
    expect((await errorOf(transport.put('/LifeSync/sync/no-dir/a.lsync', new Uint8Array([1])))).code).toBe('CONFLICT');
    await transport.put('/LifeSync/sync/a', new Uint8Array([1]));
    await transport.put('/LifeSync/sync/b', new Uint8Array([2]));
    // overwrite 預設 false：目的地已存在就不蓋掉
    expect((await errorOf(transport.move('/LifeSync/sync/a', '/LifeSync/sync/b'))).code).toBe('PRECONDITION_FAILED');
    expect((await errorOf(transport.copy('/LifeSync/sync/a', '/LifeSync/sync/b'))).code).toBe('PRECONDITION_FAILED');
    expect(fs.readFileSync(davFile('LifeSync', 'sync', 'b'))[0]).toBe(2);
    expect((await transport.move('/LifeSync/sync/a', '/LifeSync/sync/b', { overwrite: true })).status).toBe(204);
    expect(fs.readFileSync(davFile('LifeSync', 'sync', 'b'))[0]).toBe(1);
  });

  it('帳號密碼錯：AUTH_FAILED；伺服器 500：SERVER_ERROR；不支援 COPY/MOVE：UNSUPPORTED_METHOD', async () => {
    const wrong = createElectronSyncTransport({ ...connection, password: 'wrong' }, invoker);
    expect((await errorOf(wrong.list('/LifeSync/sync/'))).code).toBe('AUTH_FAILED');
    server.faults.add({ method: 'MOVE', action: { type: 'status', status: 500 } });
    await makeSyncDir(transport);
    await transport.put('/LifeSync/sync/a', new Uint8Array([1]));
    const e = await errorOf(transport.move('/LifeSync/sync/a', '/LifeSync/sync/b'));
    expect([e.code, e.status]).toEqual(['SERVER_ERROR', 500]);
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

  it('伺服器沒開：NETWORK', async () => {
    const closed = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const port = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(port));
      });
    });
    const t = createElectronSyncTransport({ ...connection, url: `http://127.0.0.1:${closed}/` }, invoker);
    const e = await errorOf(t.list('/LifeSync/sync/'));
    expect([e.code, e.status, e.serverTime]).toEqual(['NETWORK', null, null]);
  });

  it('逾時：TIMEOUT', async () => {
    server.faults.add({ action: { type: 'delay', ms: 400 } });
    const slow = { syncDav: (request: SyncDavRequest) => performSyncDav(request, { ...enabled, timeoutMs: 100 }) };
    const e = await errorOf(createElectronSyncTransport(connection, slow).list('/LifeSync/sync/'));
    expect(e.code).toBe('TIMEOUT');
  });

  it('codeForStatus 和 Android 的 WebDavErrors.codeForStatus 相同', () => {
    const table: [number, Parameters<typeof codeForStatus>[1], SyncDavErrorCode][] = [
      [207, 'delete', 'PARTIAL_FAILURE'], [301, 'get', 'REDIRECT'], [302, 'list', 'REDIRECT'], [401, 'get', 'AUTH_FAILED'],
      [403, 'put', 'FORBIDDEN'], [404, 'get', 'NOT_FOUND'], [410, 'get', 'NOT_FOUND'], [405, 'mkcol', 'ALREADY_EXISTS'],
      [405, 'copy', 'UNSUPPORTED_METHOD'], [501, 'move', 'UNSUPPORTED_METHOD'], [409, 'put', 'CONFLICT'],
      [412, 'move', 'PRECONDITION_FAILED'], [413, 'put', 'TOO_LARGE'], [423, 'put', 'LOCKED'], [429, 'get', 'RATE_LIMITED'],
      [507, 'put', 'INSUFFICIENT_STORAGE'], [418, 'get', 'HTTP_ERROR'], [500, 'get', 'SERVER_ERROR'], [503, 'get', 'SERVER_ERROR'],
      [100, 'get', 'BAD_RESPONSE'],
    ];
    for (const [status, op, code] of table) expect([status, op, codeForStatus(status, op)]).toEqual([status, op, code]);
    expect(androidCodesCovered).toBe(true);
  });
});

describe('只准 /LifeSync/ 底下：其他路徑在送出前就擋掉', () => {
  const outside = [
    // 舊的雲端檔案和圖庫
    '/lifesync_backup_e2ee.dat',
    '/lifesync_backup_e2ee.dat.prev-20261124T000000Z',
    '/gallery/',
    '/gallery/cat.jpg',
    '/gallery',
    '/',
    '',
    // 以前的新同步資料夾（2026-11-24 改成 /LifeSync/）
    '/lifesync-sync/',
    '/lifesync-sync/a.lsync',
    '/lifesync-sync/versions/a.prev-20261124-000000Z.lsync',
    // 大小寫不同、名稱相近
    '/lifesync/sync/a.lsync',
    '/LIFESYNC/sync/a.lsync',
    '/Lifesync/',
    '/LifeSync-Sync/a',
    '/LifeSyncX/a',
    '/LifeSync.bak/a',
    '/LifeSync.',
    '/LifeSync./sync/a',
    // 沒有開頭的斜線、完整網址
    'LifeSync/sync/a.lsync',
    'http://127.0.0.1/LifeSync/sync/a',
    '//127.0.0.1/LifeSync/sync/a',
    // 跳出資料夾、編碼、怪字元
    '/LifeSync/../gallery',
    '/LifeSync/../gallery/cat.jpg',
    '/LifeSync/..',
    '/LifeSync/sync/../../lifesync_backup_e2ee.dat',
    '/LifeSync/./sync/a',
    '/LifeSync/sync/./a',
    '/LifeSync//sync/a',
    '/LifeSync/sync//a',
    '/LifeSync/%2e%2e/gallery',
    '/LifeSync/sync/%2e%2e/lifesync_backup_e2ee.dat',
    '/LifeSync/..%2Fgallery',
    '/LifeSync%2F..%2Fgallery',
    '/LifeSync\\..\\gallery',
    '/LifeSync/sync\\..\\..\\gallery',
    '/LifeSync/sync./a',
    '/LifeSync/sync/a.',
    '/LifeSync/sync/a?x=1',
    '/LifeSync/sync/a#b',
    '/LifeSync/sync/a\u0000',
    '/LifeSync/sync/a\n',
    '/LifeSync/sync/ a',
    '/LifeSync/sync /a',
  ];

  it('normalizeSyncDavPath 的結果', () => {
    expect(normalizeSyncDavPath('/LifeSync')).toBe('/LifeSync/');
    expect(normalizeSyncDavPath('/LifeSync/')).toBe('/LifeSync/');
    expect(normalizeSyncDavPath('/LifeSync/sync')).toBe('/LifeSync/sync');
    expect(normalizeSyncDavPath('/LifeSync/sync/')).toBe('/LifeSync/sync/');
    expect(normalizeSyncDavPath('/LifeSync/sync/a.lsync')).toBe('/LifeSync/sync/a.lsync');
    expect(normalizeSyncDavPath('/LifeSync/sync/versions/')).toBe('/LifeSync/sync/versions/');
    expect(normalizeSyncDavPath('/LifeSync/savepoints/20261124-153000Z-0123456789ab.auto.lsync')).toBe(
      '/LifeSync/savepoints/20261124-153000Z-0123456789ab.auto.lsync',
    );
    expect(normalizeSyncDavPath('/LifeSync/gallery/cat.jpg')).toBe('/LifeSync/gallery/cat.jpg');
    for (const p of outside) expect([p, normalizeSyncDavPath(p)]).toEqual([p, null]);
    for (const p of [undefined, null, 1, {}, ['/LifeSync/sync/']]) expect(normalizeSyncDavPath(p)).toBeNull();
    expect(normalizeSyncDavPath('/LifeSync/sync/' + 'a'.repeat(2000))).toBeNull();
  });

  it('受保護的資料夾：有沒有結尾斜線、大小寫不同都算；裡面的檔案和其他資料夾不算', () => {
    for (const p of [
      '/LifeSync/', '/LifeSync/sync/', '/LifeSync/sync', '/LifeSync/sync/versions/', '/LifeSync/sync/versions',
      '/LifeSync/savepoints/', '/LifeSync/savepoints', '/LifeSync/gallery/', '/LifeSync/gallery',
      '/LifeSync/SYNC/', '/LifeSync/Sync/Versions', '/LifeSync/SavePoints/', '/LifeSync/GALLERY',
    ]) {
      expect([p, isProtectedSyncDavFolder(normalizeSyncDavPath(p)!)]).toEqual([p, true]);
    }
    for (const p of [
      '/LifeSync/sync/a.lsync', '/LifeSync/sync/versions/a.lsync', '/LifeSync/savepoints/a.lsync', '/LifeSync/gallery/a.jpg',
      '/LifeSync/sync/tmp/', '/LifeSync/other/', '/LifeSync/sync/versions/old/', '/LifeSync/a.txt',
    ]) {
      expect([p, isProtectedSyncDavFolder(normalizeSyncDavPath(p)!)]).toEqual([p, false]);
    }
  });

  it('每一種動作都擋（PATH_NOT_ALLOWED），伺服器一個請求都沒收到，舊檔案原封不動', async () => {
    // 舊的新同步資料夾就算存在，也碰不到
    fs.mkdirSync(davFile('lifesync-sync'));
    fs.writeFileSync(davFile('lifesync-sync', 'a.lsync'), 'old new-sync');
    const calls: Promise<unknown>[] = [];
    for (const p of outside) {
      calls.push(
        transport.list(p),
        transport.stat(p),
        transport.mkcol(p),
        transport.get(p),
        transport.put(p, new Uint8Array([1])),
        transport.delete(p),
        transport.copy(p, '/LifeSync/sync/x'),
        transport.move(p, '/LifeSync/sync/x'),
        // 來源合法、目的地在外面也不行
        transport.copy('/LifeSync/sync/x', p),
        transport.move('/LifeSync/sync/x', p, { overwrite: true }),
      );
    }
    for (const call of calls) expect((await errorOf(call)).code).toBe('PATH_NOT_ALLOWED');
    expect(requests).toEqual([]);
    expect(fs.readFileSync(davFile('lifesync_backup_e2ee.dat'), 'utf8')).toBe('old backup');
    expect(fs.readdirSync(davFile('gallery'))).toEqual(['cat.jpg']);
    expect(fs.readFileSync(davFile('lifesync-sync', 'a.lsync'), 'utf8')).toBe('old new-sync');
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
    expect(fs.readdirSync(davFile('LifeSync', 'sync'))).toEqual([]);
    // 舊的 /gallery/ 沒被動過
    expect(fs.readdirSync(davFile('gallery'))).toEqual(['cat.jpg']);
  });
});

describe('圖庫的寫入規則（/LifeSync/gallery/ 的正式檔只新增，不刪除、不覆蓋）', () => {
  const FINAL = '/LifeSync/gallery/cat.jpg.e2ee';
  const TEMP = '/LifeSync/gallery/dog.jpg.e2ee.0123456789ab.tmp';
  const PROBE = '/LifeSync/gallery/0123456789ab.probe.tmp';

  it('checkGalleryWrite、isSyncGalleryTempPath、isInsideSyncGallery 的結果', () => {
    const n = (p: string) => normalizeSyncDavPath(p)!;
    for (const p of [TEMP, PROBE, '/LifeSync/gallery/x.tmp', '/LifeSync/Gallery/x.tmp', '/LifeSync/GALLERY/a b.e2ee.0123456789ab.tmp']) {
      expect([p, isSyncGalleryTempPath(n(p))]).toEqual([p, true]);
    }
    for (const p of [FINAL, '/LifeSync/gallery/x.tmp/', '/LifeSync/gallery/sub/x.tmp', '/LifeSync/gallery/x.TMP', '/LifeSync/gallery/x.tmp.e2ee',
      '/LifeSync/sync/x.tmp', '/LifeSync/gallery/', '/LifeSync/gallery']) {
      expect([p, isSyncGalleryTempPath(n(p))]).toEqual([p, false]);
    }
    for (const p of [FINAL, TEMP, '/LifeSync/Gallery/a', '/LifeSync/gallery/sub/', '/LifeSync/gallery/sub/a']) {
      expect([p, isInsideSyncGallery(n(p))]).toEqual([p, true]);
    }
    for (const p of ['/LifeSync/gallery/', '/LifeSync/gallery', '/LifeSync/sync/a', '/LifeSync/galleryX/a', '/LifeSync/sync/gallery/a', '/LifeSync/']) {
      expect([p, isInsideSyncGallery(n(p))]).toEqual([p, false]);
    }
    // 不准的
    const refused: [Parameters<typeof checkGalleryWrite>[0], string, string | null, boolean][] = [
      ['delete', FINAL, null, false],
      ['delete', '/LifeSync/Gallery/cat.jpg.e2ee', null, false],
      ['delete', '/LifeSync/gallery/sub/', null, false],
      ['delete', '/LifeSync/gallery/sub/a.tmp', null, false],
      ['delete', '/LifeSync/gallery/a.tmp/', null, false],
      ['move', FINAL, '/LifeSync/gallery/other.e2ee', false],
      ['move', FINAL, '/LifeSync/sync/x', false],
      ['move', TEMP, FINAL, true],
      ['copy', '/LifeSync/sync/a', FINAL, true],
      ['copy', TEMP, '/LifeSync/GALLERY/x.e2ee', true],
      ['move', '/LifeSync/sync/a', '/LifeSync/gallery/sub/x', true],
    ];
    for (const [op, p, d, o] of refused) expect([op, p, d, o, typeof checkGalleryWrite(op, n(p), d && n(d), o)]).toEqual([op, p, d, o, 'string']);
    // 可以的
    const allowed: [Parameters<typeof checkGalleryWrite>[0], string, string | null, boolean][] = [
      ['delete', TEMP, null, false],
      ['delete', PROBE, null, false],
      ['move', TEMP, FINAL, false],
      ['move', PROBE, '/LifeSync/gallery/1123456789ab.probe.tmp', false],
      ['copy', FINAL, '/LifeSync/gallery/copy.e2ee', false],
      ['copy', FINAL, '/LifeSync/sync/x', true],
      ['put', FINAL, null, false],
      ['mkcol', '/LifeSync/gallery/sub/', null, false],
      ['get', FINAL, null, false],
      ['list', '/LifeSync/gallery/', null, false],
      ['delete', '/LifeSync/sync/a', null, false],
      ['move', '/LifeSync/sync/a', '/LifeSync/sync/b', true],
    ];
    for (const [op, p, d, o] of allowed) expect([op, p, d, o, checkGalleryWrite(op, n(p), d && n(d), o)]).toEqual([op, p, d, o, null]);
  });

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
  }

  it('刪正式檔、搬走正式檔、覆蓋到圖庫裡：PATH_NOT_ALLOWED，伺服器沒收到請求，檔案原封不動', async () => {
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
    // IPC 直接送也一樣（畫面傳來的東西不預設正確）
    for (const request of [
      { op: 'delete', path: FINAL, connection },
      { op: 'copy', path: '/LifeSync/sync/a', destination: FINAL, overwrite: true, connection },
    ]) {
      const result = await performSyncDav(request, enabled);
      expect(result.ok ? null : result.error.code).toBe('PATH_NOT_ALLOWED');
    }
    expect(requests).toEqual([]);
    expect(fs.readdirSync(davFile('LifeSync', 'gallery')).sort()).toEqual([
      '0123456789ab.probe.tmp', 'cat.jpg.e2ee', 'dog.jpg.e2ee.0123456789ab.tmp',
    ]);
    expect(fs.readFileSync(davFile('LifeSync', 'gallery', 'cat.jpg.e2ee'))).toEqual(Buffer.from([1]));
  });

  it('暫存檔可以刪、可以 MOVE 成正式檔（不覆蓋）；正式檔可以當 COPY 的來源；上傳照常', async () => {
    await makeGallery();
    // 正式檔已存在：MOVE 不覆蓋 → PRECONDITION_FAILED（伺服器有收到），正式檔不變
    expect((await errorOf(transport.move(TEMP, FINAL))).code).toBe('PRECONDITION_FAILED');
    expect(fs.readFileSync(davFile('LifeSync', 'gallery', 'cat.jpg.e2ee'))).toEqual(Buffer.from([1]));
    expect((await transport.move(TEMP, '/LifeSync/gallery/dog.jpg.e2ee')).status).toBe(201);
    expect((await transport.delete(PROBE)).status).toBe(204);
    expect((await transport.copy(FINAL, '/LifeSync/gallery/copy.e2ee')).status).toBe(201);
    expect((await transport.copy(FINAL, '/LifeSync/sync/a', { overwrite: true })).status).toBe(204);
    expect((await transport.put('/LifeSync/gallery/new.e2ee', new Uint8Array([5]))).bytes).toBe(1);
    expect(fs.readdirSync(davFile('LifeSync', 'gallery')).sort()).toEqual(['cat.jpg.e2ee', 'copy.e2ee', 'dog.jpg.e2ee', 'new.e2ee']);
  });
});

describe('連線對象', () => {
  it('網址不是本機：HOST_NOT_ALLOWED，沒有送出', async () => {
    for (const url of ['https://app.koofr.net/dav/Koofr', 'http://10.0.2.2:8765/', 'http://127.1:8765/']) {
      const t = createElectronSyncTransport({ ...connection, url }, invoker);
      expect([url, (await errorOf(t.list('/LifeSync/sync/'))).code]).toEqual([url, 'HOST_NOT_ALLOWED']);
    }
  });

  it('網址帶帳號密碼、查詢字串、#：INVALID_ARGUMENT', async () => {
    const host = server.url.replace('http://', '');
    for (const url of [`http://u:p@${host}`, `${server.url}?a=1`, `${server.url}#x`]) {
      const t = createElectronSyncTransport({ ...connection, url }, invoker);
      expect([url, (await errorOf(t.list('/LifeSync/sync/'))).code]).toEqual([url, 'INVALID_ARGUMENT']);
    }
    expect(requests).toEqual([]);
  });

  it('伺服器要求轉到外部主機：REDIRECT（不跟著轉），外部主機沒收到連線', async () => {
    let externalConnections = 0;
    const external = net.createServer((socket) => {
      externalConnections++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => external.listen(0, '127.0.0.2', resolve));
    const location = `http://127.0.0.2:${(external.address() as net.AddressInfo).port}/stolen`;
    try {
      await makeSyncDir(transport);
      server.faults.add({ path: /^\/LifeSync\/sync(\/|$)/, action: { type: 'redirect', location, status: 307 } });
      for (const call of [
        transport.list('/LifeSync/sync/'),
        transport.get('/LifeSync/sync/a'),
        transport.put('/LifeSync/sync/a', new Uint8Array([1, 2, 3])),
        transport.move('/LifeSync/sync/a', '/LifeSync/sync/b'),
        transport.delete('/LifeSync/sync/a'),
      ]) {
        expect((await errorOf(call)).code).toBe('REDIRECT');
      }
      expect(externalConnections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => external.close(() => resolve()));
    }
  });

  it('轉到外部時伺服器沒給 Location（不會跟著轉）：REDIRECT', async () => {
    await makeSyncDir(transport);
    server.faults.add({ path: '/LifeSync/sync/a', action: { type: 'status', status: 302 } });
    expect((await errorOf(transport.get('/LifeSync/sync/a'))).code).toBe('REDIRECT');
  });

  // 路徑檢查只做在第一站；同一台伺服器轉到別的路徑（/LifeSync/ 外面或裡面）也一律不跟，目的地收不到請求
  for (const mode of ['loopback-only', 'passthrough'] as const) {
    it(`同一台伺服器轉到別的路徑（${mode}）：REDIRECT，目的地沒收到請求`, async () => {
      const t = createElectronSyncTransport(connection, {
        syncDav: (request: SyncDavRequest) => performSyncDav(request, { enabled: true, mode }) as Promise<SyncDavResponse>,
      });
      await makeSyncDir(t);
      await t.put('/LifeSync/sync/target', new Uint8Array([9]));
      for (const status of [301, 302, 303, 307, 308] as const) {
        for (const location of [`${server.url}gallery/cat.jpg`, `${server.url}LifeSync/sync/target`]) {
          server.faults.clear();
          server.faults.add({ path: /^\/LifeSync\/sync\/a$/, action: { type: 'redirect', location, status } });
          requests.length = 0;
          for (const call of [
            () => t.get('/LifeSync/sync/a'),
            () => t.put('/LifeSync/sync/a', new Uint8Array([1, 2, 3])),
            () => t.delete('/LifeSync/sync/a'),
            () => t.list('/LifeSync/sync/a'),
          ]) {
            expect([status, location, (await errorOf(call())).code]).toEqual([status, location, 'REDIRECT']);
          }
          // 只有轉址前那一站。前面建資料夾時的 PROPFIND /LifeSync/sync/ 在整套測試很忙時可能晚一點才記進紀錄，
          // 和這次要驗的轉址無關，先排除
          expect(requests
            .map((line) => line.split(' ').slice(0, 2).join(' '))
            .filter((line) => line !== 'PROPFIND /LifeSync/sync/')).toEqual([
            'GET /LifeSync/sync/a', 'PUT /LifeSync/sync/a', 'DELETE /LifeSync/sync/a', 'PROPFIND /LifeSync/sync/a',
          ]);
        }
      }
      server.faults.clear();
      // 目的地沒被改動，舊的 /gallery/ 也一樣
      expect(fs.readFileSync(davFile('LifeSync', 'sync', 'target'))).toEqual(Buffer.from([9]));
      expect(fs.readFileSync(davFile('gallery', 'cat.jpg'), 'utf8')).toBe('cat');
      // 一般請求照常（一條連線就夠）
      expect([...(await t.get('/LifeSync/sync/target')).data]).toEqual([9]);
    });
  }
});

describe('新同步沒開', () => {
  it('什麼都不做，回 NEW_SYNC_DISABLED（伺服器沒收到請求）', async () => {
    const off = createElectronSyncTransport(connection, { syncDav: (r) => performSyncDav(r, { enabled: false }) });
    for (const call of [off.list('/LifeSync/sync/'), off.mkcol('/LifeSync/sync/'), off.put('/LifeSync/sync/a', new Uint8Array([1]))]) {
      expect((await errorOf(call)).code).toBe('NEW_SYNC_DISABLED');
    }
    expect(requests).toEqual([]);
    expect(fs.existsSync(davFile('LifeSync', 'sync'))).toBe(false);
  });

  it('IPC 照樣註冊（畫面收到清楚的錯誤，而不是「沒有處理程序」）', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    setupSyncDavHandlers({ handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn) } as never, { enabled: false });
    expect([...handlers.keys()]).toEqual(['sync-dav']);
    const result = (await handlers.get('sync-dav')!({}, { op: 'list', path: '/LifeSync/sync/', connection })) as SyncDavResponse;
    expect(result).toMatchObject({ ok: false, error: { code: 'NEW_SYNC_DISABLED' } });
    expect(requests).toEqual([]);
  });
});

describe('IPC 參數檢查（畫面傳來的東西不預設正確）', () => {
  it('格式不對：INVALID_ARGUMENT', async () => {
    const bad: unknown[] = [
      null,
      'list',
      { op: 'propfind', path: '/LifeSync/sync/', connection },
      { op: 'list', path: '/LifeSync/sync/' },
      { op: 'list', path: '/LifeSync/sync/', connection: { url: 1 } },
      { op: 'list', path: '/LifeSync/sync/', connection: { ...connection, password: 1 } },
      { op: 'put', path: '/LifeSync/sync/a', connection, data: 'text' },
      { op: 'put', path: '/LifeSync/sync/a', connection, data: [1, 2] },
      { op: 'get', path: '/LifeSync/sync/a', connection, maxBytes: -1 },
      { op: 'copy', path: '/LifeSync/sync/a', destination: '/LifeSync/sync/b', connection, overwrite: 'yes' },
    ];
    for (const request of bad) {
      const result = await performSyncDav(request, enabled);
      expect([request, result.ok ? null : result.error.code]).toEqual([request, 'INVALID_ARGUMENT']);
    }
    expect(requests).toEqual([]);
  });

  it('錯誤訊息不含密碼', async () => {
    const wrong = await performSyncDav({ op: 'list', path: '/LifeSync/sync/', connection: { ...connection, password: 'very-secret-pw' } }, enabled);
    expect(JSON.stringify(wrong)).not.toContain('very-secret-pw');
  });
});

describe('PROPFIND 回應的解析（測試伺服器不會產生的格式）', () => {
  const meta = { status: 207, serverDate: null, serverTime: null };
  const requestUrl = new URL('https://dav.example/dav/Koofr/LifeSync/sync/');

  it('有 200 和 404 兩個 propstat 時只採用 200 的；href 是完整網址也可以；ETag 原樣保留', async () => {
    const xml = `<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:">
  <D:response><D:href>https://dav.example/dav/Koofr/LifeSync/sync/</D:href>
    <D:propstat><D:prop><D:getetag/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>
    <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
  </D:response>
  <D:response><D:href>/dav/Koofr/LifeSync/sync/0123456789ab.lsync</D:href>
    <D:propstat><D:prop><D:resourcetype/><D:getcontenttype/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>
    <D:propstat><D:prop><D:getcontentlength>42</D:getcontentlength><D:getetag>"0x1f"</D:getetag>
      <D:getlastmodified>Tue, 24 Nov 2026 08:00:00 GMT</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
  </D:response>
</D:multistatus>`;
    const items = await parsePropfind(xml, requestUrl, meta);
    expect(items).toEqual([
      { segments: ['dav', 'Koofr', 'LifeSync', 'sync'], isDir: true, size: null, lastModified: null, etag: null, contentType: null },
      {
        segments: ['dav', 'Koofr', 'LifeSync', 'sync', '0123456789ab.lsync'],
        isDir: false,
        size: 42,
        lastModified: Date.parse('Tue, 24 Nov 2026 08:00:00 GMT'),
        etag: '"0x1f"',
        contentType: null,
      },
    ]);
  });

  it('有 DOCTYPE、不是 multistatus：BAD_RESPONSE', async () => {
    const doctype = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><d:multistatus xmlns:d="DAV:"></d:multistatus>';
    await expect(parsePropfind(doctype, requestUrl, meta)).rejects.toMatchObject({ info: { code: 'BAD_RESPONSE' } });
    await expect(parsePropfind('<html>nope</html>', requestUrl, meta)).rejects.toMatchObject({ info: { code: 'BAD_RESPONSE' } });
  });
});
