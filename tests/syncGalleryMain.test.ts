// 電腦版圖庫同步的主程序那一側（electron/syncGalleryMain.ts），真的連本機測試伺服器（scripts/mock-webdav.ts）。重點：
// - 新同步沒開時什麼都不做（不碰圖庫資料夾、不送請求），回 NEW_SYNC_DISABLED
// - 下載絕不覆蓋本機已有的檔；解不開、太大時圖庫裡什麼都不會多
// - 名稱、雲端路徑不對的請求在送出前就擋掉
// - 上傳的內容是 galleryCrypto 的格式（大小 = 原圖 + 44），解得回原圖
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { performSyncGallery, isSyncableGalleryName, DEFAULT_MAX_DOWNLOAD_BYTES } from '../electron/syncGalleryMain.ts';
import type { SyncGalleryOptions } from '../electron/syncGalleryMain.ts';
import { performSyncDav } from '../electron/syncDavHandlers.ts';
import { decryptBuffer, encryptBuffer } from '../electron/galleryCrypto.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockWebDavServer } from '../scripts/mock-webdav.ts';
import { contentHashName, galleryCloudName } from '../src/shared/galleryNames.ts';
import { galleryFilePath, galleryTempPath } from '../src/sync/cloudLayout.ts';
import type { SyncDavRequest } from '../src/shared/syncDav.ts';
import type { SyncGalleryRequest, SyncGalleryResponse } from '../src/shared/syncGalleryIpc.ts';

const DEVICE = '0123456789ab';
const OTHER_DEVICE = 'ba9876543210';
const MASTER = 'test-master-password';

let tmpRoot: string;
let server: MockWebDavServer;
const requests: string[] = [];
let galleryDir: string;
let access: { connection: { url: string; username: string; password: string }; masterPassword: string };
let options: SyncGalleryOptions;

const run = (request: SyncGalleryRequest | Record<string, unknown>, opts: SyncGalleryOptions = options) =>
  performSyncGallery(request, opts);

const cloudFile = (cloudName: string, suffix = '.e2ee') => path.join(server.davDir, 'LifeSync', 'gallery', cloudName + suffix);
const finalPathOf = (name: string) => galleryFilePath(galleryCloudName(name));
const tempPathOf = (name: string, device = DEVICE) => galleryTempPath(galleryCloudName(name), device);
const localFile = (name: string) => path.join(galleryDir, name);
/** 圖庫資料夾裡所有的檔名（含暫存檔） */
const galleryContents = () => (fs.existsSync(galleryDir) ? fs.readdirSync(galleryDir).sort() : []);

/** 直接在假雲端放一個加密檔 */
async function putCloud(name: string, plain: Buffer, password = MASTER): Promise<void> {
  fs.writeFileSync(cloudFile(galleryCloudName(name)), await encryptBuffer(plain, password));
}

function expectFailure(result: SyncGalleryResponse, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe(code);
}

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-sync-gallery-'));
  server = await startMockWebDav({ root: path.join(tmpRoot, 'mock'), port: 0, log: (line) => requests.push(line) });
  access = { connection: { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD }, masterPassword: MASTER };
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(server.davDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(server.davDir, 'LifeSync', 'gallery'), { recursive: true });
  // 舊的雲端圖庫：新同步絕對不能碰
  fs.mkdirSync(path.join(server.davDir, 'gallery'));
  fs.writeFileSync(path.join(server.davDir, 'gallery', 'cat.jpg.e2ee'), 'old');
  galleryDir = fs.mkdtempSync(path.join(tmpRoot, 'gallery-'));
  options = { enabled: true, galleryDir, mode: 'loopback-only', deviceId: DEVICE };
  requests.length = 0;
});
afterEach(() => {
  server.faults.clear();
  // 舊的雲端圖庫一律沒被碰
  expect(fs.readFileSync(path.join(server.davDir, 'gallery', 'cat.jpg.e2ee'), 'utf-8')).toBe('old');
});

describe('新同步沒開', () => {
  it('每一種動作都回 NEW_SYNC_DISABLED，不碰圖庫資料夾、不送請求', async () => {
    const missingDir = path.join(tmpRoot, 'never-created');
    const syncDav = vi.fn((request: SyncDavRequest) => performSyncDav(request, { enabled: true, mode: 'loopback-only' }));
    const off: SyncGalleryOptions = { enabled: false, galleryDir: missingDir, syncDav };
    fs.writeFileSync(localFile('a.png'), 'png');
    const all: SyncGalleryRequest[] = [
      { op: 'list' },
      { op: 'stat', name: 'a.png' },
      { op: 'hash', name: 'a.png' },
      { op: 'upload', name: 'a.png', remotePath: tempPathOf('a.png'), access },
      { op: 'download', name: 'a.png', remotePath: finalPathOf('a.png'), access },
    ];
    for (const request of all) {
      expectFailure(await run(request, off), 'NEW_SYNC_DISABLED');
      // 就算給的是真的圖庫資料夾也一樣
      expectFailure(await run(request, { ...off, galleryDir }), 'NEW_SYNC_DISABLED');
    }
    expectFailure(await run({ op: 'nonsense' }, off), 'NEW_SYNC_DISABLED');
    expect(fs.existsSync(missingDir)).toBe(false);
    expect(galleryContents()).toEqual(['a.png']);
    expect(syncDav).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });
});

describe('list、stat、hash', () => {
  it('只列名稱能同步的一般檔案（暫存檔、不安全的名稱、資料夾不列）', async () => {
    fs.writeFileSync(localFile('cat.jpg'), 'cat');
    fs.writeFileSync(localFile('貓 #1.png'), 'meow!');
    fs.writeFileSync(localFile('.download-0011223344556677.download.tmp'), 'half');
    fs.writeFileSync(localFile('x.png.download.tmp'), 'half');
    fs.mkdirSync(localFile('sub'));
    const result = (await run({ op: 'list' })) as SyncGalleryResponse<'list'>;
    expect(result).toEqual({
      ok: true,
      files: expect.arrayContaining([
        { name: 'cat.jpg', size: 3 },
        { name: '貓 #1.png', size: 5 },
      ]),
    });
    if (result.ok) expect(result.files).toHaveLength(2);
  });

  it('圖庫資料夾還沒建時清單是空的', async () => {
    expect(await run({ op: 'list' }, { ...options, galleryDir: path.join(galleryDir, 'missing') })).toEqual({ ok: true, files: [] });
  });

  it('stat：有的回大小，沒有的回 exists false', async () => {
    fs.writeFileSync(localFile('cat.jpg'), 'cat');
    expect(await run({ op: 'stat', name: 'cat.jpg' })).toEqual({ ok: true, exists: true, size: 3 });
    expect(await run({ op: 'stat', name: 'dog.jpg' })).toEqual({ ok: true, exists: false, size: null });
  });

  it('hash：SHA-256 小寫十六進位；沒有的回 NOT_FOUND_LOCAL', async () => {
    fs.writeFileSync(localFile('cat.jpg'), 'cat');
    const sha = crypto.createHash('sha256').update('cat').digest('hex');
    expect(await run({ op: 'hash', name: 'cat.jpg' })).toEqual({ ok: true, sha256: sha });
    expectFailure(await run({ op: 'hash', name: 'dog.jpg' }), 'NOT_FOUND_LOCAL');
  });

  it('資料夾不是一般檔案，算 FILE_ERROR', async () => {
    fs.mkdirSync(localFile('dir.png'));
    expectFailure(await run({ op: 'stat', name: 'dir.png' }), 'FILE_ERROR');
  });

  it('不安全的名稱一律 UNSAFE_NAME（含結尾是點或空白，C3）', async () => {
    const bad: unknown[] = ['', '.', '..', '../x.png', 'a/b.png', 'a\\b.png', 'CON.png', 'nul', 'a?.png', 'x.png.', 'x.png ', 'x.png　',
      'x.png.download.tmp', 'a'.repeat(201), 42, null, undefined];
    for (const name of bad) {
      expectFailure(await run({ op: 'stat', name }), 'UNSAFE_NAME');
      expectFailure(await run({ op: 'hash', name }), 'UNSAFE_NAME');
      expectFailure(await run({ op: 'upload', name, remotePath: '/LifeSync/gallery/x.png.e2ee.0123456789ab.tmp', access }), 'UNSAFE_NAME');
      expectFailure(await run({ op: 'download', name, remotePath: '/LifeSync/gallery/x.png.e2ee', access }), 'UNSAFE_NAME');
    }
    expect(requests).toEqual([]);
    expect(galleryContents()).toEqual([]);
  });

  it('isSyncableGalleryName：isSafeGalleryName 再加上結尾不能是點或空白', () => {
    expect(isSyncableGalleryName('cat.jpg')).toBe(true);
    expect(isSyncableGalleryName(' cat.jpg')).toBe(true);
    expect(isSyncableGalleryName('cat.jpg.')).toBe(false);
    expect(isSyncableGalleryName('cat.jpg\t')).toBe(false);
    expect(isSyncableGalleryName('../cat.jpg')).toBe(false);
  });

  it('不認得的動作、格式不對的請求回 INVALID_ARGUMENT', async () => {
    expectFailure(await run({ op: 'delete', name: 'cat.jpg' }), 'INVALID_ARGUMENT');
    expectFailure(await run(null as unknown as Record<string, unknown>), 'INVALID_ARGUMENT');
    expectFailure(await run({}), 'INVALID_ARGUMENT');
  });
});

describe('upload', () => {
  it('加密後 PUT 到這台的暫存檔；雲端大小 = 原圖 + 44，解得回原圖', async () => {
    const plain = crypto.randomBytes(5000);
    fs.writeFileSync(localFile('貓 #1~.png'), plain);
    const result = await run({ op: 'upload', name: '貓 #1~.png', remotePath: tempPathOf('貓 #1~.png'), access });
    expect(result).toEqual({ ok: true, encryptedBytes: 5044 });
    const stored = fs.readFileSync(cloudFile(galleryCloudName('貓 #1~.png'), `.e2ee.${DEVICE}.tmp`));
    expect(stored.length).toBe(5044);
    expect(Buffer.compare(await decryptBuffer(stored, MASTER), plain)).toBe(0);
    // 只有一個 PUT；正式檔沒被碰（MOVE 是畫面的事）
    expect(requests.filter((r) => !r.startsWith('PUT '))).toEqual([]);
    expect(fs.existsSync(cloudFile(galleryCloudName('貓 #1~.png')))).toBe(false);
  });

  it('雲端路徑不對的在送出前就擋掉', async () => {
    fs.writeFileSync(localFile('cat.jpg'), 'cat');
    const bad: unknown[] = [
      '/gallery/cat.jpg.e2ee',
      '/LifeSync/sync/cat.jpg.e2ee.0123456789ab.tmp',
      '/LifeSync/gallery/',
      '/LifeSync/gallery/sub/cat.jpg.e2ee.0123456789ab.tmp',
      '/LifeSync/gallery/../gallery/cat.jpg.e2ee.0123456789ab.tmp',
      '/LifeSync/gallery/cat.jpg',
      '/LifeSync/gallery/cat.jpg.e2ee.0123456789AB.tmp',
      '/LifeSync/Gallery/cat.jpg.e2ee.0123456789ab.tmp',
      tempPathOf('dog.jpg'), // 別張圖的暫存檔
      tempPathOf('cat.jpg', OTHER_DEVICE), // 別台的暫存檔
      42,
    ];
    for (const remotePath of bad) {
      expectFailure(await run({ op: 'upload', name: 'cat.jpg', remotePath, access }), 'UNSAFE_NAME');
    }
    expect(requests).toEqual([]);
  });

  it('沒給 deviceId 時任何一台的暫存檔名都收', async () => {
    fs.writeFileSync(localFile('cat.jpg'), 'cat');
    const { deviceId: _omit, ...noDevice } = options;
    void _omit;
    const result = await run({ op: 'upload', name: 'cat.jpg', remotePath: tempPathOf('cat.jpg', OTHER_DEVICE), access }, noDevice);
    expect(result.ok).toBe(true);
  });

  it('本機沒有、主密碼或連線缺了', async () => {
    expectFailure(await run({ op: 'upload', name: 'cat.jpg', remotePath: tempPathOf('cat.jpg'), access }), 'NOT_FOUND_LOCAL');
    fs.writeFileSync(localFile('cat.jpg'), 'cat');
    expectFailure(await run({ op: 'upload', name: 'cat.jpg', remotePath: tempPathOf('cat.jpg'), access: { ...access, masterPassword: '' } }), 'INVALID_ARGUMENT');
    expectFailure(await run({ op: 'upload', name: 'cat.jpg', remotePath: tempPathOf('cat.jpg'), access: { masterPassword: MASTER } }), 'INVALID_ARGUMENT');
    expectFailure(await run({ op: 'upload', name: 'cat.jpg', remotePath: tempPathOf('cat.jpg') }), 'INVALID_ARGUMENT');
    expect(requests).toEqual([]);
  });

  it('雲端的錯誤代號照傳（帳號密碼錯 → AUTH_FAILED）', async () => {
    fs.writeFileSync(localFile('cat.jpg'), 'cat');
    const wrong = { ...access, connection: { ...access.connection, password: 'wrong' } };
    expectFailure(await run({ op: 'upload', name: 'cat.jpg', remotePath: tempPathOf('cat.jpg'), access: wrong }), 'AUTH_FAILED');
  });

  it('直接上傳到正式檔（伺服器不支援 MOVE 時）：雲端沒有才傳', async () => {
    fs.writeFileSync(localFile('cat.jpg'), 'cat');
    expect(await run({ op: 'upload', name: 'cat.jpg', remotePath: finalPathOf('cat.jpg'), access })).toEqual({ ok: true, encryptedBytes: 47 });
    expect(fs.statSync(cloudFile('cat.jpg')).size).toBe(47);
    expect(requests.map((r) => r.split(' ')[0])).toEqual(['PROPFIND', 'PUT']);
  });

  it('直接上傳：雲端已經有正式檔就不蓋掉（ALREADY_EXISTS）', async () => {
    fs.writeFileSync(localFile('cat.jpg'), 'new cat, longer');
    await putCloud('cat.jpg', Buffer.from('cat'));
    const before = fs.readFileSync(cloudFile('cat.jpg'));
    expectFailure(await run({ op: 'upload', name: 'cat.jpg', remotePath: finalPathOf('cat.jpg'), access }), 'ALREADY_EXISTS');
    expect(Buffer.compare(fs.readFileSync(cloudFile('cat.jpg')), before)).toBe(0);
    expect(requests.some((r) => r.startsWith('PUT '))).toBe(false);
  });

  it('直接上傳：內容雜湊名的雲端檔比應有的小（上次傳一半）才可以重傳', async () => {
    const plain = crypto.randomBytes(3000);
    const name = contentHashName('IMG_1', crypto.createHash('sha256').update(plain).digest('hex'), '.jpg');
    fs.writeFileSync(localFile(name), plain);
    fs.writeFileSync(cloudFile(galleryCloudName(name)), crypto.randomBytes(1000)); // 傳一半的
    expect(await run({ op: 'upload', name, remotePath: finalPathOf(name), access })).toEqual({ ok: true, encryptedBytes: 3044 });
    expect(Buffer.compare(await decryptBuffer(fs.readFileSync(cloudFile(galleryCloudName(name))), MASTER), plain)).toBe(0);
  });

  it('直接上傳：看起來像雜湊名、但本機內容的雜湊對不上（舊檔名剛好長這樣）時不蓋掉', async () => {
    const name = 'old-0123456789abcdef.png';
    fs.writeFileSync(localFile(name), crypto.randomBytes(3000));
    fs.writeFileSync(cloudFile(name), Buffer.from('a different, smaller legacy image'));
    expectFailure(await run({ op: 'upload', name, remotePath: finalPathOf(name), access }), 'ALREADY_EXISTS');
    expect(fs.readFileSync(cloudFile(name), 'utf-8')).toBe('a different, smaller legacy image');
  });
});

describe('download', () => {
  it('GET → 解密 → 存成資料要的名字；不留暫存檔', async () => {
    const plain = crypto.randomBytes(4000);
    await putCloud('貓 #1~.png', plain);
    const result = await run({ op: 'download', name: '貓 #1~.png', remotePath: finalPathOf('貓 #1~.png'), access });
    expect(result).toEqual({ ok: true, size: 4000 });
    expect(Buffer.compare(fs.readFileSync(localFile('貓 #1~.png')), plain)).toBe(0);
    expect(galleryContents()).toEqual(['貓 #1~.png']);
    expect(requests.map((r) => r.split(' ')[0])).toEqual(['GET']);
  });

  it('雲端名字只差大小寫時（D6）存成資料要的寫法', async () => {
    await putCloud('cat.jpg', Buffer.from('cat'));
    expect(await run({ op: 'download', name: 'Cat.JPG', remotePath: finalPathOf('cat.jpg'), access })).toEqual({ ok: true, size: 3 });
    expect(galleryContents()).toEqual(['Cat.JPG']);
  });

  it('雲端名字對不上、或是暫存檔時不下載', async () => {
    await putCloud('cat.jpg', Buffer.from('cat'));
    expectFailure(await run({ op: 'download', name: 'dog.jpg', remotePath: finalPathOf('cat.jpg'), access }), 'UNSAFE_NAME');
    expectFailure(await run({ op: 'download', name: 'cat.jpg', remotePath: tempPathOf('cat.jpg'), access }), 'UNSAFE_NAME');
    expectFailure(await run({ op: 'download', name: 'cat.jpg', remotePath: '/gallery/cat.jpg.e2ee', access }), 'UNSAFE_NAME');
    expect(requests).toEqual([]);
    expect(galleryContents()).toEqual([]);
  });

  it('本機已經有同名的檔：不下載、不覆蓋（ALREADY_EXISTS_LOCAL）', async () => {
    await putCloud('cat.jpg', Buffer.from('cloud cat'));
    fs.writeFileSync(localFile('cat.jpg'), 'local cat');
    expectFailure(await run({ op: 'download', name: 'cat.jpg', remotePath: finalPathOf('cat.jpg'), access }), 'ALREADY_EXISTS_LOCAL');
    expect(fs.readFileSync(localFile('cat.jpg'), 'utf-8')).toBe('local cat');
    expect(requests).toEqual([]);
  });

  it('下載途中本機冒出同名的檔：保留本機那份，不留暫存檔', async () => {
    await putCloud('cat.jpg', Buffer.from('cloud cat'));
    const racing: SyncGalleryOptions = {
      ...options,
      syncDav: async (request) => {
        const response = await performSyncDav(request, { enabled: true, mode: 'loopback-only' });
        fs.writeFileSync(localFile('cat.jpg'), 'local cat');
        return response;
      },
    };
    expectFailure(await run({ op: 'download', name: 'cat.jpg', remotePath: finalPathOf('cat.jpg'), access }, racing), 'ALREADY_EXISTS_LOCAL');
    expect(fs.readFileSync(localFile('cat.jpg'), 'utf-8')).toBe('local cat');
    expect(galleryContents()).toEqual(['cat.jpg']);
  });

  it('解不開（主密碼不同）：DECRYPT_FAILED，圖庫裡什麼都沒有', async () => {
    await putCloud('cat.jpg', Buffer.from('cat'), 'another-master-password');
    expectFailure(await run({ op: 'download', name: 'cat.jpg', remotePath: finalPathOf('cat.jpg'), access }), 'DECRYPT_FAILED');
    // 壞掉的檔（太短）也一樣
    fs.writeFileSync(cloudFile('dog.jpg'), 'short');
    expectFailure(await run({ op: 'download', name: 'dog.jpg', remotePath: finalPathOf('dog.jpg'), access }), 'DECRYPT_FAILED');
    expect(galleryContents()).toEqual([]);
  });

  it('maxBytes：雲端檔超過就不下載（TOO_LARGE），格式不對回 INVALID_ARGUMENT', async () => {
    await putCloud('big.png', crypto.randomBytes(2000));
    expectFailure(await run({ op: 'download', name: 'big.png', remotePath: finalPathOf('big.png'), access, maxBytes: 2043 }), 'TOO_LARGE');
    expect(galleryContents()).toEqual([]);
    expect(await run({ op: 'download', name: 'big.png', remotePath: finalPathOf('big.png'), access, maxBytes: 2044 })).toEqual({ ok: true, size: 2000 });
    for (const maxBytes of [-1, 1.5, '10', Number.MAX_SAFE_INTEGER + 1]) {
      expectFailure(await run({ op: 'download', name: 'x.png', remotePath: finalPathOf('x.png'), access, maxBytes }), 'INVALID_ARGUMENT');
    }
    expect(DEFAULT_MAX_DOWNLOAD_BYTES).toBe(256 * 1024 * 1024 + 44);
  });

  it('沒指定 maxBytes 時不受同步資料的 8 MB 預設限制', async () => {
    const plain = crypto.randomBytes(9 * 1024 * 1024);
    await putCloud('large.png', plain);
    expect(await run({ op: 'download', name: 'large.png', remotePath: finalPathOf('large.png'), access })).toEqual({ ok: true, size: plain.length });
    expect(fs.statSync(localFile('large.png')).size).toBe(plain.length);
  });

  it('雲端沒有：NOT_FOUND；圖庫資料夾還沒建時會自己建', async () => {
    const dir = path.join(galleryDir, 'new');
    expectFailure(await run({ op: 'download', name: 'cat.jpg', remotePath: finalPathOf('cat.jpg'), access }, { ...options, galleryDir: dir }), 'NOT_FOUND');
    expect(fs.existsSync(dir)).toBe(false);
    await putCloud('cat.jpg', Buffer.from('cat'));
    expect(await run({ op: 'download', name: 'cat.jpg', remotePath: finalPathOf('cat.jpg'), access }, { ...options, galleryDir: dir })).toEqual({ ok: true, size: 3 });
    expect(fs.readdirSync(dir)).toEqual(['cat.jpg']);
  });

  it('上傳再下載到另一個圖庫：內容一樣', async () => {
    const plain = crypto.randomBytes(1234);
    fs.writeFileSync(localFile('round trip.webp'), plain);
    expect((await run({ op: 'upload', name: 'round trip.webp', remotePath: finalPathOf('round trip.webp'), access })).ok).toBe(true);
    const other = fs.mkdtempSync(path.join(tmpRoot, 'other-'));
    expect(await run({ op: 'download', name: 'round trip.webp', remotePath: finalPathOf('round trip.webp'), access }, { ...options, galleryDir: other })).toEqual({ ok: true, size: 1234 });
    expect(Buffer.compare(fs.readFileSync(path.join(other, 'round trip.webp')), plain)).toBe(0);
  });
});
