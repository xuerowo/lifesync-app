// 電腦版讀舊圖庫（/gallery/）的三個只讀動作（electron/syncDavHandlers.ts 的 legacyGalleryList / legacyGalleryGet /
// legacyGalleryCopyTo，畫面那一側是 createElectronSyncTransport 的 legacyGallery），第 5 階段計畫 D19。
// 真的連本機測試伺服器（scripts/mock-webdav.ts）。重點：
// - 舊圖庫只能列出、下載、當 COPY 的來源；PUT、DELETE、MOVE、MKCOL 舊圖庫的路徑沒有任何方法做得到
// - COPY 的目的地一定是 /LifeSync/gallery/<cloudName>.e2ee（只有一層），一律送 Overwrite: F
// - 檔名的 % 和 # 只在這裡准，送出時每段用 encodeURIComponent 編碼
// - /lifesync_backup_e2ee.dat 碰不到；新同步沒開時什麼都不做
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNodeSyncTransport } from './syncNodeTransport.ts';
import { performSyncDav } from '../electron/syncDavHandlers.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { createElectronSyncTransport } from '../src/platform/electronSyncTransport.ts';
import { SyncTransportError } from '../src/platform/syncTransport.ts';
import type { LegacyGalleryTransport, SyncTransport } from '../src/platform/syncTransport.ts';
import { galleryCloudName } from '../src/shared/galleryNames.ts';
import { legacyGalleryFilePath, normalizeLegacyGalleryPath, normalizeSyncDavPath } from '../src/shared/syncDav.ts';
import type { SyncDavRequest, SyncDavResponse } from '../src/shared/syncDav.ts';

let tmpRoot: string;
let server: MockWebDavServer;
const requests: string[] = [];
let transport: SyncTransport;
let legacy: LegacyGalleryTransport;
let connection: { url: string; username: string; password: string };

const enabled = { enabled: true, mode: 'loopback-only' as const };
const invoker = { syncDav: (request: SyncDavRequest) => performSyncDav(request, enabled) as Promise<SyncDavResponse> };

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
/** 送到伺服器的「方法 路徑」（不含狀態碼和時間） */
const sent = () => requests.map((line) => line.split(' ').slice(0, 2).join(' '));
/** 測試伺服器在回應送完後才記紀錄，整套測試很忙時可能晚一點，等一下再比 */
const expectSent = (expected: string[]) => vi.waitFor(() => expect(sent()).toEqual(expected));

// 舊版「上傳圖庫」放的檔名：電腦上的檔名 + .e2ee（可能有 # % ~ 空白、中文）
const ODD = 'a#b%c ~.png.e2ee';
const CHINESE = '中文 圖.jpg.e2ee';
const LEAD_SPACE = ' lead.jpg.e2ee';

/** 名稱、內容都和雲端根目錄的舊檔案一模一樣（測「舊圖庫沒被動過」用） */
function snapshotRoot(): Record<string, string> {
  const result: Record<string, string> = {};
  result['lifesync_backup_e2ee.dat'] = fs.readFileSync(davFile('lifesync_backup_e2ee.dat'), 'hex');
  for (const name of fs.readdirSync(davFile('gallery'))) {
    const p = davFile('gallery', name);
    result[`gallery/${name}`] = fs.statSync(p).isDirectory() ? 'dir' : fs.readFileSync(p, 'hex');
  }
  return result;
}

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-legacy-gallery-'));
  server = await startMockWebDav({ root: tmpRoot, port: 0, log: (line) => requests.push(line) });
  connection = { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD };
  transport = createElectronSyncTransport(connection, invoker);
  legacy = transport.legacyGallery!;
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  server.faults.clear();
  fs.rmSync(server.davDir, { recursive: true, force: true });
  fs.mkdirSync(server.davDir, { recursive: true });
  fs.writeFileSync(davFile('lifesync_backup_e2ee.dat'), 'old backup');
  fs.mkdirSync(davFile('gallery'));
  fs.writeFileSync(davFile('gallery', 'cat.jpg.e2ee'), Buffer.from([1, 2, 3]));
  fs.writeFileSync(davFile('gallery', ODD), Buffer.from([4, 5]));
  fs.writeFileSync(davFile('gallery', CHINESE), Buffer.from([6]));
  fs.writeFileSync(davFile('gallery', LEAD_SPACE), Buffer.from([7]));
  fs.mkdirSync(davFile('gallery', 'sub'));
  fs.writeFileSync(davFile('gallery', 'sub', 'deep.jpg.e2ee'), Buffer.from([8]));
  requests.length = 0;
});

async function makeNewGallery(t: SyncTransport = transport) {
  await t.mkcol('/LifeSync/');
  await t.mkcol('/LifeSync/gallery/');
  // 等這兩個請求記進紀錄，之後清掉紀錄才不會混進晚到的
  if (t === transport) await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(2));
}

describe('normalizeLegacyGalleryPath：只准 /gallery/ 和 /gallery/<一層>', () => {
  it('可以的', () => {
    expect(normalizeLegacyGalleryPath('/gallery/')).toBe('/gallery/');
    for (const name of ['cat.jpg.e2ee', ODD, CHINESE, 'a%b', 'a#b', '100%.png', '~7E.png', 'x', 'lifesync_backup_e2ee.dat']) {
      expect(normalizeLegacyGalleryPath(`/gallery/${name}`)).toBe(`/gallery/${name}`);
      expect(legacyGalleryFilePath(name)).toBe(`/gallery/${name}`);
    }
  });

  it('不可以的（null）', () => {
    const bad = [
      '/gallery', 'gallery/', '/Gallery/', '/GALLERY/a', '/gallery//', '/gallery/a/', '/gallery/a/b', '/gallery/sub/deep.jpg.e2ee',
      '/', '', '/lifesync_backup_e2ee.dat', '/lifesync_backup_e2ee.dat.prev-20261124T000000Z', '/gallery/../lifesync_backup_e2ee.dat',
      '/gallery/..', '/gallery/.', '/gallery/a.', '/gallery/ a', '/gallery/a ', '/gallery/a\\b', '/gallery/a?b', '/gallery/a\u0000',
      '/gallery/a\n', '/gallery/a\u007f', '/LifeSync/gallery/a', '/gallery/%2e%2e', '/gallery/..%2Flifesync_backup_e2ee.dat',
      '/gallery/a%2fb', '/gallery/a%5Cb', '/gallery/a%00', '/gallery/x%2E', '/gallery/%20x', 'http://127.0.0.1/gallery/a',
      `/gallery/${'a'.repeat(2000)}`,
    ];
    for (const p of bad) expect([p, normalizeLegacyGalleryPath(p)]).toEqual([p, null]);
    for (const p of [undefined, null, 1, {}, ['/gallery/']]) expect(normalizeLegacyGalleryPath(p)).toBeNull();
    for (const name of ['', '..', 'a/b', '../lifesync_backup_e2ee.dat', 1, null]) expect(legacyGalleryFilePath(name)).toBeNull();
  });

  it('新同步一般的路徑檢查照舊不准 /gallery/、%、#（只有舊圖庫的動作放寬）', () => {
    for (const p of ['/gallery/', '/gallery/cat.jpg.e2ee', '/LifeSync/gallery/a%b', '/LifeSync/gallery/a#b']) {
      expect([p, normalizeSyncDavPath(p)]).toEqual([p, null]);
    }
  });
});

describe('legacyGallery.list：列出 /gallery/', () => {
  it('列出直接在底下的項目（名稱已解碼、帶大小）；名稱碰不到的放 skippedNames；不會往下一層', async () => {
    const result = await legacy.list();
    expect(result.status).toBe(207);
    expect(result.serverDate).toMatch(/GMT$/);
    const items = [...result.items].sort((a, b) => (a.name < b.name ? -1 : 1));
    expect(items.map((i) => [i.name, i.isDir, i.size])).toEqual(
      [[ODD, false, 2], ['cat.jpg.e2ee', false, 3], ['sub', true, null], [CHINESE, false, 1]].sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
    );
    expect(items.every((i) => !('path' in i))).toBe(true);
    expect(result.skippedNames).toEqual([LEAD_SPACE]);
    await expectSent(['PROPFIND /gallery/']);
  });

  it('WebDAV 網址本身有路徑（Koofr 的 /dav/Koofr）：列的是那底下的 /gallery/', async () => {
    fs.mkdirSync(davFile('dav', 'Koofr', 'gallery'), { recursive: true });
    fs.writeFileSync(davFile('dav', 'Koofr', 'gallery', 'k.png.e2ee'), Buffer.from([9]));
    const nested = createElectronSyncTransport({ ...connection, url: `${server.url}dav/Koofr` }, invoker).legacyGallery!;
    expect((await nested.list()).items.map((i) => i.name)).toEqual(['k.png.e2ee']);
    expect([...(await nested.get('k.png.e2ee')).data]).toEqual([9]);
  });

  it('沒有舊圖庫：NOT_FOUND', async () => {
    fs.rmSync(davFile('gallery'), { recursive: true });
    expect((await errorOf(legacy.list())).code).toBe('NOT_FOUND');
  });
});

describe('legacyGallery.get：下載 /gallery/<name>', () => {
  it('內容一樣；% # 空白、中文編碼正確', async () => {
    expect([...(await legacy.get('cat.jpg.e2ee')).data]).toEqual([1, 2, 3]);
    const odd = await legacy.get(ODD);
    expect([...odd.data]).toEqual([4, 5]);
    expect(odd.size).toBe(2);
    expect([...(await legacy.get(CHINESE)).data]).toEqual([6]);
    await expectSent([
      'GET /gallery/cat.jpg.e2ee',
      `GET /gallery/${encodeURIComponent(ODD)}`,
      `GET /gallery/${encodeURIComponent(CHINESE)}`,
    ]);
    expect(sent()[1]).toBe('GET /gallery/a%23b%25c%20~.png.e2ee');
  });

  it('超過 maxBytes：TOO_LARGE；不存在：NOT_FOUND', async () => {
    expect((await errorOf(legacy.get('cat.jpg.e2ee', { maxBytes: 2 }))).code).toBe('TOO_LARGE');
    expect((await legacy.get('cat.jpg.e2ee', { maxBytes: 3 })).size).toBe(3);
    expect((await errorOf(legacy.get('none.e2ee'))).code).toBe('NOT_FOUND');
  });
});

describe('legacyGallery.copyTo：伺服器端 COPY 到 /LifeSync/gallery/<cloudName>.e2ee，一律不覆蓋', () => {
  it('複製到新圖庫；舊圖庫原封不動；名稱有 # % 時用 galleryCloudName 的寫法', async () => {
    await makeNewGallery();
    const before = snapshotRoot();
    requests.length = 0;
    const oddCloud = galleryCloudName(ODD.slice(0, -'.e2ee'.length));
    expect(oddCloud).toBe('a~23b~25c ~7E.png');
    expect((await legacy.copyTo('cat.jpg.e2ee', 'cat.jpg')).status).toBe(201);
    expect((await legacy.copyTo(ODD, oddCloud)).status).toBe(201);
    expect(fs.readFileSync(davFile('LifeSync', 'gallery', 'cat.jpg.e2ee'))).toEqual(Buffer.from([1, 2, 3]));
    expect(fs.readFileSync(davFile('LifeSync', 'gallery', `${oddCloud}.e2ee`))).toEqual(Buffer.from([4, 5]));
    await expectSent(['COPY /gallery/cat.jpg.e2ee', `COPY /gallery/${encodeURIComponent(ODD)}`]);
    expect(snapshotRoot()).toEqual(before);
    // 複製過去的檔，新同步一般的動作就讀得到
    expect([...(await transport.get(`/LifeSync/gallery/${oddCloud}.e2ee`)).data]).toEqual([4, 5]);
  });

  it('目的地已存在：PRECONDITION_FAILED，目的地不變（就算請求裡偷塞 overwrite: true 也一樣）', async () => {
    await makeNewGallery();
    await transport.put('/LifeSync/gallery/cat.jpg.e2ee', new Uint8Array([42]));
    expect((await errorOf(legacy.copyTo('cat.jpg.e2ee', 'cat.jpg'))).code).toBe('PRECONDITION_FAILED');
    const smuggled = await performSyncDav(
      { op: 'legacyGalleryCopyTo', name: 'cat.jpg.e2ee', destCloudName: 'cat.jpg', overwrite: true, connection },
      enabled,
    );
    expect(smuggled.ok ? null : smuggled.error.code).toBe('PRECONDITION_FAILED');
    expect(fs.readFileSync(davFile('LifeSync', 'gallery', 'cat.jpg.e2ee'))).toEqual(Buffer.from([42]));
  });

  it('伺服器不支援 COPY：UNSUPPORTED_METHOD；新圖庫資料夾不存在：CONFLICT', async () => {
    expect((await errorOf(legacy.copyTo('cat.jpg.e2ee', 'cat.jpg'))).code).toBe('CONFLICT');
    await makeNewGallery();
    server.faults.add({ method: 'COPY', action: { type: 'status', status: 501 } });
    expect((await errorOf(legacy.copyTo('cat.jpg.e2ee', 'cat.jpg'))).code).toBe('UNSUPPORTED_METHOD');
    expect(fs.readdirSync(davFile('LifeSync', 'gallery'))).toEqual([]);
  });

  it('實際送出的標頭：Overwrite: F；Destination 是同一台伺服器的 /LifeSync/gallery/<一層>，每段編碼過', async () => {
    const seen: { method?: string; url?: string; overwrite?: string; destination?: string }[] = [];
    const spy = http.createServer((req, res) => {
      seen.push({
        method: req.method,
        url: req.url,
        overwrite: req.headers.overwrite as string | undefined,
        destination: req.headers.destination as string | undefined,
      });
      req.resume();
      res.writeHead(201, { Date: new Date().toUTCString() }).end();
    });
    await new Promise<void>((resolve) => spy.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(spy.address() as net.AddressInfo).port}/dav`;
      const t = createElectronSyncTransport({ ...connection, url: base }, invoker).legacyGallery!;
      await t.copyTo('a#b.jpg.e2ee', 'a~23b.jpg');
      await performSyncDav({ op: 'legacyGalleryCopyTo', name: 'x.e2ee', destCloudName: 'x', overwrite: true, connection: { ...connection, url: base } }, enabled);
      expect(seen).toEqual([
        { method: 'COPY', url: '/dav/gallery/a%23b.jpg.e2ee', overwrite: 'F', destination: `${base}/LifeSync/gallery/a~23b.jpg.e2ee` },
        { method: 'COPY', url: '/dav/gallery/x.e2ee', overwrite: 'F', destination: `${base}/LifeSync/gallery/x.e2ee` },
      ]);
    } finally {
      await new Promise<void>((resolve) => spy.close(() => resolve()));
    }
  });
});

describe('擋下的請求（PATH_NOT_ALLOWED / INVALID_ARGUMENT），伺服器一個請求都沒收到', () => {
  const badNames = [
    '', '.', '..', 'a/b', 'sub/deep.jpg.e2ee', '../lifesync_backup_e2ee.dat', '..%2Flifesync_backup_e2ee.dat', '%2e%2e',
    'a\\b', 'a?b', LEAD_SPACE, 'a ', 'a.', 'x\u0000', 'x\n',
  ];
  // galleryCloudName 產生不出來的雲端檔名：沒跳脫的 # %、小寫跳脫、斜線、跳出資料夾、不安全的名稱
  const badDest = ['', 'a#b', 'a%b', 'a~7e', '~41', 'x/y', '../x', '..', 'a\\b', 'a?b', ' a', 'CON', 'a:b', 'a\u0000'];

  it('舊圖庫的檔名不合規則：PATH_NOT_ALLOWED；目的地不是新圖庫的雲端檔名：PATH_NOT_ALLOWED', async () => {
    await makeNewGallery();
    requests.length = 0;
    const before = snapshotRoot();
    for (const name of badNames) {
      expect([name, (await errorOf(legacy.get(name))).code]).toEqual([name, 'PATH_NOT_ALLOWED']);
      expect([name, (await errorOf(legacy.copyTo(name, 'x'))).code]).toEqual([name, 'PATH_NOT_ALLOWED']);
    }
    for (const dest of badDest) {
      expect([dest, (await errorOf(legacy.copyTo('cat.jpg.e2ee', dest))).code]).toEqual([dest, 'PATH_NOT_ALLOWED']);
    }
    expect(requests).toEqual([]);
    expect(snapshotRoot()).toEqual(before);
    expect(fs.readdirSync(davFile('LifeSync', 'gallery'))).toEqual([]);
  });

  it('IPC 直接送：格式不對 INVALID_ARGUMENT；沒有寫入舊圖庫的動作；path、destination 欄位一律不看', async () => {
    const invalid: unknown[] = [
      { op: 'legacyGalleryGet', connection },
      { op: 'legacyGalleryGet', name: 1, connection },
      { op: 'legacyGalleryCopyTo', name: 'cat.jpg.e2ee', connection },
      { op: 'legacyGalleryCopyTo', name: 'cat.jpg.e2ee', destCloudName: 1, connection },
      { op: 'legacyGalleryGet', name: 'cat.jpg.e2ee', maxBytes: -1, connection },
      { op: 'legacyGalleryList' },
      // 不存在的動作：舊圖庫沒有寫入、刪除、搬移、建資料夾、查詢
      { op: 'legacyGalleryPut', name: 'cat.jpg.e2ee', data: new Uint8Array([1]), connection },
      { op: 'legacyGalleryDelete', name: 'cat.jpg.e2ee', connection },
      { op: 'legacyGalleryMove', name: 'cat.jpg.e2ee', destCloudName: 'x', connection },
      { op: 'legacyGalleryMkcol', connection },
      { op: 'legacyGalleryStat', name: 'cat.jpg.e2ee', connection },
    ];
    for (const request of invalid) {
      const result = await performSyncDav(request, enabled);
      expect([request, result.ok ? null : result.error.code]).toEqual([request, 'INVALID_ARGUMENT']);
    }
    expect(requests).toEqual([]);
    // 偷塞的 path、destination 不會被用到：照樣只讀 /gallery/<name>、只寫 /LifeSync/gallery/<cloudName>.e2ee
    await makeNewGallery();
    requests.length = 0;
    const got = await performSyncDav({ op: 'legacyGalleryGet', name: 'cat.jpg.e2ee', path: '/lifesync_backup_e2ee.dat', connection }, enabled);
    expect(got.ok).toBe(true);
    const copied = await performSyncDav(
      { op: 'legacyGalleryCopyTo', name: 'cat.jpg.e2ee', destCloudName: 'cat.jpg', path: '/lifesync_backup_e2ee.dat', destination: '/gallery/x', connection },
      enabled,
    );
    expect(copied.ok).toBe(true);
    await expectSent(['GET /gallery/cat.jpg.e2ee', 'COPY /gallery/cat.jpg.e2ee']);
    expect(fs.readFileSync(davFile('lifesync_backup_e2ee.dat'), 'utf8')).toBe('old backup');
  });

  it('一般的動作碰不到 /gallery/ 和 /lifesync_backup_e2ee.dat（PUT、DELETE、MOVE、MKCOL、COPY 都不行）', async () => {
    const before = snapshotRoot();
    const targets = ['/gallery/', '/gallery', '/gallery/cat.jpg.e2ee', `/gallery/${ODD}`, '/gallery/new.e2ee', '/lifesync_backup_e2ee.dat'];
    for (const p of targets) {
      for (const call of [
        transport.put(p, new Uint8Array([1])),
        transport.delete(p),
        transport.mkcol(p),
        transport.move(p, '/LifeSync/gallery/x.e2ee'),
        transport.move('/LifeSync/gallery/x.e2ee.0123456789ab.tmp', p),
        transport.copy(p, '/LifeSync/gallery/x.e2ee'),
        transport.copy('/LifeSync/sync/a', p),
        transport.get(p),
        transport.list(p),
        transport.stat(p),
      ]) {
        expect([p, (await errorOf(call)).code]).toEqual([p, 'PATH_NOT_ALLOWED']);
      }
    }
    expect(requests).toEqual([]);
    expect(snapshotRoot()).toEqual(before);
  });
});

describe('新同步沒開', () => {
  it('三個動作都回 NEW_SYNC_DISABLED，伺服器沒收到請求', async () => {
    const off = createElectronSyncTransport(connection, { syncDav: (r) => performSyncDav(r, { enabled: false }) }).legacyGallery!;
    for (const call of [off.list(), off.get('cat.jpg.e2ee'), off.copyTo('cat.jpg.e2ee', 'cat.jpg')]) {
      expect((await errorOf(call)).code).toBe('NEW_SYNC_DISABLED');
    }
    expect(requests).toEqual([]);
  });
});

describe('測試用的 Node 版 SyncTransport（tests/syncNodeTransport.ts）', () => {
  it('舊圖庫的動作照實際的 WebDAV 動作計數，紀錄的路徑是 /gallery/…（「只碰 /LifeSync/」的檢查抓得到）', async () => {
    await makeNewGallery();
    const t = createNodeSyncTransport(connection);
    await t.legacyGallery!.list();
    await t.legacyGallery!.get('cat.jpg.e2ee');
    await t.legacyGallery!.copyTo('cat.jpg.e2ee', 'cat.jpg');
    expect([t.counts.list, t.counts.get, t.counts.copy]).toEqual([1, 1, 1]);
    expect(t.log.map((r) => [r.op, r.path, r.ok])).toEqual([
      ['list', '/gallery/', true],
      ['get', '/gallery/cat.jpg.e2ee', true],
      ['copy', '/gallery/cat.jpg.e2ee', true],
    ]);
    expect(t.log.every((r) => r.path.startsWith('/LifeSync/'))).toBe(false);
  });
});
