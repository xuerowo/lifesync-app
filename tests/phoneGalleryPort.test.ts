// 手機版的本機圖庫操作（src/platform/phoneGalleryPort.ts，手機版第 5 階段 WP9）對假外掛（tests/fakePhoneGalleryPlugins.ts）
// 和本機假雲端（scripts/mock-webdav.ts）：
// - 上傳：加密成暫存檔 → putFromFile → 刪暫存檔；正式檔已經有就不蓋（只有傳到一半的內容雜湊名可以補）
// - 下載：getToFile → 解密到圖庫（不覆蓋）→ 刪暫存檔；本機已經有就不下載
// - 不管成功失敗，同步暫存區最後都是空的
// - 雲端路徑不對時，三個外掛一次都沒被呼叫（第 5 階段計畫修訂 C8）
// - 網路和空間、清單、大小、雜湊、相片挑選器、畫面顯示的來源
// - 最後用真的協調者（gallerySync.ts）跑一輪：一台手機上傳、另一台手機下載
// 圖片都是隨機產生的測試資料。
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockRequestEntry, MockWebDavServer } from '../scripts/mock-webdav.ts';
import { decryptBuffer, encryptBuffer } from '../electron/galleryCrypto.ts';
import { createGallerySync } from '../src/platform/gallerySync.ts';
import type { GallerySyncControllerLike } from '../src/platform/gallerySync.ts';
import { connectPhoneGallerySource, createPhoneGalleryPort, phoneGallerySource, pickGalleryImages } from '../src/platform/phoneGalleryPort.ts';
import type { DesktopSyncStatus } from '../src/platform/desktopSync.ts';
import { contentHashName } from '../src/shared/galleryNames.ts';
import type { SyncDavConnection } from '../src/shared/syncDav.ts';
import { galleryFilePath, galleryTempPath } from '../src/sync/cloudLayout.ts';
import { newDeviceId } from '../src/sync/model.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { createFakePhone, pluginReject } from './fakePhoneGalleryPlugins.ts';
import { createNodeSyncTransport } from './syncNodeTransport.ts';

const MASTER = 'test-master-password-for-phone-gallery';
const GALLERY = '/LifeSync/gallery/';

let tmpRoot: string;
let server: MockWebDavServer;
let entries: MockRequestEntry[] = [];
let connection: SyncDavConnection;
let cloudDir: string;

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-phone-gallery-'));
  server = await startMockWebDav({ root: tmpRoot, port: 0, onRequest: (e) => entries.push(e) });
  connection = { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD };
  cloudDir = path.join(server.davDir, 'LifeSync', 'gallery');
});
afterAll(async () => {
  await server.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
afterEach(() => {
  // 每個測試之後看請求紀錄：只刪 .tmp、COPY／MOVE 一律不覆蓋（只有最後用協調者的測試會有，port 自己只會 PROPFIND、PUT、GET），
  // 也從來不碰舊的根目錄 /gallery/
  for (const e of entries) {
    const where = `${e.method} ${e.path} -> ${e.status}`;
    if (e.method === 'DELETE') expect(e.path.endsWith('.tmp'), where).toBe(true);
    if (e.method === 'COPY' || e.method === 'MOVE') expect(e.overwrite, where).toBe('F');
    expect(e.path.startsWith('/gallery'), where).toBe(false);
  }
  entries = [];
  fs.rmSync(path.join(server.davDir, 'LifeSync'), { recursive: true, force: true });
});

const access = () => ({ connection, masterPassword: MASTER });
const randomBytes = (n: number) => new Uint8Array(crypto.randomBytes(n));
const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
const cloudFile = (fileName: string) => path.join(cloudDir, fileName);
function putCloud(fileName: string, data: Uint8Array) {
  fs.mkdirSync(cloudDir, { recursive: true });
  fs.writeFileSync(cloudFile(fileName), data);
}

/** 一台假手機 + 它的 port；暫存檔名照順序給（方便檢查有沒有刪掉） */
function phone() {
  const p = createFakePhone();
  let n = 0;
  const port = createPhoneGalleryPort({
    gallery: p.gallery,
    crypto: p.crypto,
    webdav: p.webdav,
    randomHex: () => (++n).toString(16).padStart(16, '0'),
  });
  /** 三個外掛加起來，碰雲端或加解密的呼叫 */
  const workCalls = () => [...p.crypto.calls, ...p.webdav.calls];
  return { ...p, port, workCalls };
}

describe('上傳：加密成暫存檔 → putFromFile → 刪掉暫存檔', () => {
  it('上傳到暫存檔：雲端大小 = 原圖 + 44，用主密碼解得開、內容一樣；同步暫存區是空的', async () => {
    const t = phone();
    const img = randomBytes(1000);
    t.files.data.set('gallery/cat 貓#%.png', img);
    fs.mkdirSync(cloudDir, { recursive: true });
    const remotePath = galleryTempPath('cat 貓~23~25.png', 'abcdef012345');
    const r = await t.port.upload({ name: 'cat 貓#%.png', remotePath, access: access() });
    expect(r).toEqual({ ok: true, encryptedBytes: 1044 });
    const onCloud = fs.readFileSync(cloudFile('cat 貓~23~25.png.e2ee.abcdef012345.tmp'));
    expect(onCloud.byteLength).toBe(1044);
    expect(sha(await decryptBuffer(onCloud, MASTER))).toBe(sha(img));
    expect(t.files.cache.size).toBe(0);
    // 加密的來源是圖庫、目的地是同步暫存區；上傳的是同一個暫存檔；最後刪的也是它
    expect(t.crypto.calls[0].options).toMatchObject({
      source: { directory: 'DATA', path: 'gallery/cat 貓#%.png' },
      target: { directory: 'CACHE', path: 'gallery-sync/0000000000000001.e2ee' },
      overwrite: false,
    });
    expect(t.webdav.calls.map((c) => c.method)).toEqual(['putFromFile']);
    expect(t.webdav.calls[0].options).toMatchObject({ directory: 'CACHE', path: 'gallery-sync/0000000000000001.e2ee', username: MOCK_USERNAME });
    expect(t.gallery.calls.filter((c) => c.method === 'discardTemp').map((c) => c.options)).toEqual([
      { directory: 'CACHE', path: 'gallery-sync/0000000000000001.e2ee' },
    ]);
    // 雲端的帳密有帶，主密碼從來不會送到 WebDav 外掛
    expect(JSON.stringify(t.webdav.calls)).not.toContain(MASTER);
  });

  it('上傳失敗（網路斷了）：回 NETWORK，暫存檔照樣刪掉', async () => {
    const t = phone();
    t.files.data.set('gallery/a.png', randomBytes(10));
    t.webdav.failNext.set('putFromFile', 'NETWORK');
    const r = await t.port.upload({ name: 'a.png', remotePath: galleryTempPath('a.png', 'abcdef012345'), access: access() });
    expect(r).toMatchObject({ ok: false, code: 'NETWORK' });
    expect(t.files.cache.size).toBe(0);
    expect(t.gallery.calls.some((c) => c.method === 'discardTemp')).toBe(true);
  });

  it('上層資料夾不存在：回 CONFLICT（協調者負責先建），暫存檔照樣刪掉', async () => {
    const t = phone();
    t.files.data.set('gallery/a.png', randomBytes(10));
    const r = await t.port.upload({ name: 'a.png', remotePath: galleryTempPath('a.png', 'abcdef012345'), access: access() });
    expect(r).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(t.files.cache.size).toBe(0);
  });

  it('本機沒有這張：NOT_FOUND_LOCAL，沒有連雲端', async () => {
    const t = phone();
    const r = await t.port.upload({ name: 'gone.png', remotePath: galleryTempPath('gone.png', 'abcdef012345'), access: access() });
    expect(r).toMatchObject({ ok: false, code: 'NOT_FOUND_LOCAL' });
    expect(t.webdav.calls).toEqual([]);
    expect(t.files.cache.size).toBe(0);
  });

  it('太大（手機記憶體上限）：TOO_LARGE，沒有連雲端', async () => {
    const t = phone();
    t.crypto.maxBytes = 5;
    t.files.data.set('gallery/big.png', randomBytes(10));
    const r = await t.port.upload({ name: 'big.png', remotePath: galleryTempPath('big.png', 'abcdef012345'), access: access() });
    expect(r).toMatchObject({ ok: false, code: 'TOO_LARGE' });
    expect(t.webdav.calls).toEqual([]);
  });

  it('上傳到正式檔（不支援 MOVE 時）：雲端沒有才傳；已經有就回 ALREADY_EXISTS、不蓋掉', async () => {
    const t = phone();
    const img = randomBytes(20);
    t.files.data.set('gallery/a.png', img);
    fs.mkdirSync(cloudDir, { recursive: true });
    expect(await t.port.upload({ name: 'a.png', remotePath: galleryFilePath('a.png'), access: access() })).toEqual({ ok: true, encryptedBytes: 64 });
    const before = fs.readFileSync(cloudFile('a.png.e2ee'));
    const again = await t.port.upload({ name: 'a.png', remotePath: galleryFilePath('a.png'), access: access() });
    expect(again).toMatchObject({ ok: false, code: 'ALREADY_EXISTS' });
    expect(fs.readFileSync(cloudFile('a.png.e2ee')).equals(before)).toBe(true);
    expect(t.webdav.calls.map((c) => c.method)).toEqual(['stat', 'putFromFile', 'stat']);
    expect(t.files.cache.size).toBe(0);
  });

  it('正式檔的例外：內容雜湊名、雲端的比應有的小、本機雜湊對得上 → 可以重傳；雜湊對不上就不蓋', async () => {
    const t = phone();
    const img = randomBytes(300);
    const good = contentHashName('IMG', sha(img), '.jpg');
    const fake = contentHashName('IMG', 'f'.repeat(64), '.jpg');
    t.files.data.set(`gallery/${good}`, img);
    t.files.data.set(`gallery/${fake}`, img);
    putCloud(`${good}.e2ee`, randomBytes(100));
    putCloud(`${fake}.e2ee`, randomBytes(100));
    const ok = await t.port.upload({ name: good, remotePath: galleryFilePath(good), access: access() });
    expect(ok).toEqual({ ok: true, encryptedBytes: 344 });
    expect(sha(await decryptBuffer(fs.readFileSync(cloudFile(`${good}.e2ee`)), MASTER))).toBe(sha(img));
    const refused = await t.port.upload({ name: fake, remotePath: galleryFilePath(fake), access: access() });
    expect(refused).toMatchObject({ ok: false, code: 'ALREADY_EXISTS' });
    expect(fs.statSync(cloudFile(`${fake}.e2ee`)).size).toBe(100);
  });
});

describe('下載：getToFile → 解密到圖庫（不覆蓋）→ 刪掉暫存檔', () => {
  it('下載正式檔：圖庫多一張、內容一樣；同步暫存區是空的', async () => {
    const t = phone();
    const img = randomBytes(500);
    putCloud('b c~23~25~7E.png.e2ee', await encryptBuffer(img, MASTER));
    const r = await t.port.download({ name: 'b c#%~.png', remotePath: galleryFilePath('b c~23~25~7E.png'), access: access() });
    expect(r).toEqual({ ok: true, size: 500 });
    expect(sha(t.files.data.get('gallery/b c#%~.png')!)).toBe(sha(img));
    expect(t.files.cache.size).toBe(0);
    expect(t.crypto.calls[0].options).toMatchObject({
      source: { directory: 'CACHE', path: 'gallery-sync/0000000000000001.e2ee' },
      target: { directory: 'DATA', path: 'gallery/b c#%~.png' },
      overwrite: false,
    });
  });

  it('雲端名字只差大小寫（D6）：存成資料要的名字', async () => {
    const t = phone();
    const img = randomBytes(50);
    putCloud('cat.jpg.e2ee', await encryptBuffer(img, MASTER));
    const r = await t.port.download({ name: 'Cat.JPG', remotePath: galleryFilePath('cat.jpg'), access: access() });
    expect(r).toEqual({ ok: true, size: 50 });
    expect(t.files.data.has('gallery/Cat.JPG')).toBe(true);
  });

  it('本機已經有：ALREADY_EXISTS_LOCAL，不下載、本機的檔不動', async () => {
    const t = phone();
    const mine = randomBytes(10);
    t.files.data.set('gallery/a.png', mine);
    putCloud('a.png.e2ee', await encryptBuffer(randomBytes(10), MASTER));
    const r = await t.port.download({ name: 'a.png', remotePath: galleryFilePath('a.png'), access: access() });
    expect(r).toMatchObject({ ok: false, code: 'ALREADY_EXISTS_LOCAL' });
    expect(t.webdav.calls).toEqual([]);
    expect(t.files.data.get('gallery/a.png')).toBe(mine);
  });

  it('下載途中本機剛好出現同名檔（例如同時從相簿加了同一張）：不覆蓋，回 ALREADY_EXISTS_LOCAL，暫存檔刪掉', async () => {
    const t = phone();
    putCloud('a.png.e2ee', await encryptBuffer(randomBytes(10), MASTER));
    const mine = randomBytes(10);
    t.webdav.beforeGetWrite = () => t.files.data.set('gallery/a.png', mine);
    const r = await t.port.download({ name: 'a.png', remotePath: galleryFilePath('a.png'), access: access() });
    expect(r).toMatchObject({ ok: false, code: 'ALREADY_EXISTS_LOCAL' });
    expect(t.files.data.get('gallery/a.png')).toBe(mine);
    expect(t.files.cache.size).toBe(0);
  });

  it('主密碼不同：DECRYPT_FAILED，圖庫沒有多東西，暫存檔刪掉', async () => {
    const t = phone();
    putCloud('a.png.e2ee', await encryptBuffer(randomBytes(10), 'another-master-password'));
    const r = await t.port.download({ name: 'a.png', remotePath: galleryFilePath('a.png'), access: access() });
    expect(r).toMatchObject({ ok: false, code: 'DECRYPT_FAILED' });
    expect(t.files.data.size).toBe(0);
    expect(t.files.cache.size).toBe(0);
  });

  it('雲端的檔太短（壞了）：DECRYPT_FAILED', async () => {
    const t = phone();
    putCloud('a.png.e2ee', randomBytes(10));
    expect(await t.port.download({ name: 'a.png', remotePath: galleryFilePath('a.png'), access: access() })).toMatchObject({
      ok: false,
      code: 'DECRYPT_FAILED',
    });
    expect(t.files.cache.size).toBe(0);
  });

  it('雲端沒有：NOT_FOUND（協調者當作「雲端上還沒有」），暫存檔刪掉', async () => {
    const t = phone();
    fs.mkdirSync(cloudDir, { recursive: true });
    const r = await t.port.download({ name: 'a.png', remotePath: galleryFilePath('a.png'), access: access() });
    expect(r).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(t.files.cache.size).toBe(0);
    expect(t.gallery.calls.some((c) => c.method === 'discardTemp')).toBe(true);
  });

  it('下載中斷（網路）：NETWORK，圖庫和暫存區都沒東西', async () => {
    const t = phone();
    putCloud('a.png.e2ee', await encryptBuffer(randomBytes(10), MASTER));
    t.webdav.failNext.set('getToFile', 'NETWORK');
    expect(await t.port.download({ name: 'a.png', remotePath: galleryFilePath('a.png'), access: access() })).toMatchObject({ ok: false, code: 'NETWORK' });
    expect(t.files.data.size).toBe(0);
    expect(t.files.cache.size).toBe(0);
  });

  it('maxBytes：雲端檔太大時先擋下（TOO_LARGE），不浪費流量下載', async () => {
    const t = phone();
    putCloud('a.png.e2ee', await encryptBuffer(randomBytes(100), MASTER));
    const r = await t.port.download({ name: 'a.png', remotePath: galleryFilePath('a.png'), access: access(), maxBytes: 143 });
    expect(r).toMatchObject({ ok: false, code: 'TOO_LARGE' });
    expect(t.webdav.calls.map((c) => c.method)).toEqual(['stat']);
    expect(await t.port.download({ name: 'a.png', remotePath: galleryFilePath('a.png'), access: access(), maxBytes: 144 })).toEqual({ ok: true, size: 100 });
  });

  it('解密時手機記憶體不夠：TOO_LARGE', async () => {
    const t = phone();
    t.crypto.maxBytes = 50;
    putCloud('a.png.e2ee', await encryptBuffer(randomBytes(100), MASTER));
    expect(await t.port.download({ name: 'a.png', remotePath: galleryFilePath('a.png'), access: access() })).toMatchObject({ ok: false, code: 'TOO_LARGE' });
    expect(t.files.cache.size).toBe(0);
  });
});

describe('雲端路徑的保護（C8）：不對時三個外掛一次都沒被呼叫', () => {
  const badUploads: [string, string, string][] = [
    ['不在 /LifeSync/ 底下（舊的根目錄圖庫）', 'a.png', '/gallery/a.png.e2ee'],
    ['舊的整份備份', 'a.png', '/lifesync_backup_e2ee.dat'],
    ['同步資料夾', 'a.png', '/LifeSync/sync/a.png.e2ee'],
    ['往上一層', 'a.png', '/LifeSync/gallery/../a.png.e2ee'],
    ['兩層', 'a.png', '/LifeSync/gallery/sub/a.png.e2ee'],
    ['連續斜線（沒正規化）', 'a.png', '/LifeSync//gallery/a.png.e2ee'],
    ['資料夾本身', 'a.png', '/LifeSync/gallery/'],
    ['資料夾寫法', 'a.png', '/LifeSync/gallery/a.png.e2ee/'],
    ['大小寫不同的資料夾', 'a.png', '/LifeSync/Gallery/a.png.e2ee'],
    ['不是 .e2ee', 'a.png', '/LifeSync/gallery/a.png'],
    ['名字對不上', 'a.png', '/LifeSync/gallery/b.png.e2ee'],
    ['只差大小寫也不行（上傳要完全一樣）', 'a.png', '/LifeSync/gallery/A.png.e2ee'],
    ['沒跳脫的 #', 'a#.png', '/LifeSync/gallery/a#.png.e2ee'],
    ['相對路徑', 'a.png', 'LifeSync/gallery/a.png.e2ee'],
    ['完整網址', 'a.png', 'http://127.0.0.1/LifeSync/gallery/a.png.e2ee'],
  ];
  it.each(badUploads)('上傳：%s', async (_why, name, remotePath) => {
    const t = phone();
    t.files.data.set(`gallery/${name}`, randomBytes(10));
    const r = await t.port.upload({ name, remotePath, access: access() });
    expect(r.ok).toBe(false);
    expect(['PATH_NOT_ALLOWED', 'UNSAFE_NAME']).toContain(!r.ok && r.code);
    expect(t.workCalls()).toEqual([]);
    expect(entries).toEqual([]);
  });

  const badDownloads: [string, string, string][] = [
    ['暫存檔不能下載', 'a.png', galleryTempPath('a.png', 'abcdef012345')],
    ['名字對不上', 'a.png', '/LifeSync/gallery/b.png.e2ee'],
    ['不在圖庫', 'a.png', '/LifeSync/savepoints/a.png.e2ee'],
    ['舊的根目錄圖庫', 'a.png', '/gallery/a.png.e2ee'],
  ];
  it.each(badDownloads)('下載：%s', async (_why, name, remotePath) => {
    const t = phone();
    const r = await t.port.download({ name, remotePath, access: access() });
    expect(r.ok).toBe(false);
    expect(t.workCalls()).toEqual([]);
    expect(t.gallery.calls).toEqual([]);
    expect(entries).toEqual([]);
  });

  it.each(['../a.png', 'a/b.png', 'bad.', '', 'gallery\\a.png'])('本機名稱不安全（%j）：UNSAFE_NAME，什麼都不做', async (name) => {
    const t = phone();
    for (const r of [
      await t.port.upload({ name, remotePath: galleryFilePath('a.png'), access: access() }),
      await t.port.download({ name, remotePath: galleryFilePath('a.png'), access: access() }),
      await t.port.stat(name),
      await t.port.hash(name),
    ]) {
      expect(r).toMatchObject({ ok: false, code: 'UNSAFE_NAME' });
    }
    expect([...t.workCalls(), ...t.gallery.calls]).toEqual([]);
  });

  it('沒有主密碼、網址不能用：INVALID_ARGUMENT，沒有呼叫外掛', async () => {
    const t = phone();
    t.files.data.set('gallery/a.png', randomBytes(10));
    const remotePath = galleryFilePath('a.png');
    expect(await t.port.upload({ name: 'a.png', remotePath, access: { connection, masterPassword: '' } })).toMatchObject({
      ok: false,
      code: 'INVALID_ARGUMENT',
    });
    expect(
      await t.port.upload({ name: 'a.png', remotePath, access: { connection: { url: 'ftp://x/' }, masterPassword: MASTER } }),
    ).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    expect(t.workCalls()).toEqual([]);
  });
});

describe('清單、大小、雜湊、網路和空間', () => {
  it('list：只列能同步的名字；stat 沒有時 exists false；hash 沒有時 NOT_FOUND_LOCAL', async () => {
    const t = phone();
    const img = randomBytes(7);
    t.files.data.set('gallery/a.png', img);
    t.files.data.set('gallery/.import-0123456789abcdef.tmp', randomBytes(3));
    t.files.data.set('gallery/x.png.part', randomBytes(3));
    expect(await t.port.list()).toEqual({ ok: true, files: [{ name: 'a.png', size: 7 }] });
    expect(await t.port.stat('a.png')).toEqual({ ok: true, exists: true, size: 7 });
    expect(await t.port.stat('b.png')).toEqual({ ok: true, exists: false, size: null });
    expect(await t.port.hash('a.png')).toEqual({ ok: true, sha256: sha(img) });
    expect(await t.port.hash('b.png')).toMatchObject({ ok: false, code: 'NOT_FOUND_LOCAL' });
  });

  it('外掛沒登記（Capacitor 的 UNIMPLEMENTED）：UNKNOWN，訊息裡留著原本的代號', async () => {
    const t = phone();
    t.gallery.list = async () => {
      throw pluginReject('UNIMPLEMENTED', 'plugin is not implemented on android');
    };
    const r = await t.port.list();
    expect(r).toMatchObject({ ok: false, code: 'UNKNOWN' });
    expect(!r.ok && r.message).toContain('UNIMPLEMENTED');
  });

  it('environment：照外掛的值；沒連上就不算不計流量；空間讀不到是 null；外掛失敗回 ok false', async () => {
    const t = phone();
    t.gallery.env = { connected: true, unmetered: true, transport: 'wifi', freeBytes: 123 };
    expect(await t.port.environment!()).toEqual({ ok: true, connected: true, freeBytes: 123 });
    t.gallery.env = { connected: true, unmetered: false, transport: 'cellular', freeBytes: 5 };
    expect(await t.port.environment!()).toEqual({ ok: true, connected: true, freeBytes: 5 });
    t.gallery.env = { connected: false, unmetered: true, transport: 'none', freeBytes: -1 };
    expect(await t.port.environment!()).toEqual({ ok: true, connected: false, freeBytes: null });
    t.gallery.env = { connected: true, unmetered: true, transport: 'wifi', freeBytes: Number.NaN };
    expect(await t.port.environment!()).toEqual({ ok: true, connected: true, freeBytes: null });
    t.gallery.env = pluginReject('FILE_ERROR', 'StatFs failed');
    expect(await t.port.environment!()).toMatchObject({ ok: false, code: 'FILE_ERROR' });
  });
});

describe('相片挑選器（pickGalleryImages）', () => {
  it('每張回圖庫名稱和資料要存的寫法；失敗的照順序列出；名稱不重複', async () => {
    const t = phone();
    t.gallery.pick = {
      cancelled: false,
      items: [
        { ok: true, name: 'IMG_1-0123456789abcdef.jpg', size: 10, sourceName: 'IMG_1.HEIC', type: 'HEIC', converted: true, reused: false },
        { ok: false, code: 'TOO_LARGE', message: 'More than 32 MB', sourceName: 'huge.png' },
        { ok: true, name: 'IMG_1-0123456789abcdef.jpg', size: 10, sourceName: 'IMG_1 copy.HEIC', type: 'HEIC', converted: true, reused: true },
        { ok: true, name: '../evil.png', size: 1, sourceName: null, type: 'PNG', converted: false, reused: false },
      ],
    };
    const r = await pickGalleryImages({ max: 10 }, t.gallery);
    expect(t.gallery.calls.at(-1)).toEqual({ method: 'pickImages', options: { max: 10 } });
    expect(r).toEqual({
      ok: true,
      cancelled: false,
      names: ['IMG_1-0123456789abcdef.jpg'],
      items: [
        {
          ok: true,
          name: 'IMG_1-0123456789abcdef.jpg',
          ref: 'gallery\\IMG_1-0123456789abcdef.jpg',
          sourceName: 'IMG_1.HEIC',
          type: 'HEIC',
          converted: true,
          reused: false,
        },
        { ok: false, code: 'TOO_LARGE', message: 'More than 32 MB', sourceName: 'huge.png' },
        {
          ok: true,
          name: 'IMG_1-0123456789abcdef.jpg',
          ref: 'gallery\\IMG_1-0123456789abcdef.jpg',
          sourceName: 'IMG_1 copy.HEIC',
          type: 'HEIC',
          converted: true,
          reused: true,
        },
        { ok: false, code: 'UNSAFE_NAME', message: expect.any(String), sourceName: null },
      ],
    });
  });

  it('沒選就關掉：cancelled；挑選器已經開著：ok false + BUSY', async () => {
    const t = phone();
    expect(await pickGalleryImages({}, t.gallery)).toEqual({ ok: true, cancelled: true, items: [], names: [] });
    t.gallery.pick = pluginReject('BUSY', 'Picker already open');
    expect(await pickGalleryImages({}, t.gallery)).toEqual({ ok: false, code: 'BUSY', message: 'Picker already open' });
  });
});

describe('畫面顯示的來源（connectPhoneGallerySource）', () => {
  it('uriFor 照外掛；不存在時 size 是 0；接上時呼叫 setPhoneGallerySource 一次', async () => {
    const t = phone();
    t.files.data.set('gallery/a b.png', randomBytes(4));
    const source = phoneGallerySource(t.gallery);
    expect(await source.uriFor('a b.png')).toEqual({ exists: true, size: 4, uri: 'file:///data/user/0/com.lifesync.app/files/gallery/a%20b.png' });
    expect(await source.uriFor('none.png')).toEqual({ exists: false, size: 0, uri: 'file:///data/user/0/com.lifesync.app/files/gallery/none.png' });
    const set = vi.fn();
    connectPhoneGallerySource(set, t.gallery);
    expect(set).toHaveBeenCalledTimes(1);
    expect(await (set.mock.calls[0][0] as typeof source).uriFor('a b.png')).toMatchObject({ exists: true, size: 4 });
  });
});

describe('真的協調者（gallerySync.ts）＋手機 port：一台上傳、另一台下載', () => {
  const dataWith = (...names: string[]): LifeSyncData =>
    ({ lotteryPrizes: { common: names.map((n) => ({ id: n, type: 'image', content: `gallery\\${n}` })) }, rewardHistory: [] }) as unknown as LifeSyncData;

  function controller(data: LifeSyncData): GallerySyncControllerLike {
    const transport = createNodeSyncTransport(connection);
    const status = {
      mode: 'active',
      unavailableReason: null,
      syncing: false,
      lastOutcome: null,
      lastOutcomeAt: null,
      lastSuccessAt: null,
      notices: [],
      conflict: false,
      configError: null,
      deviceId: newDeviceId(),
      loadWarning: null,
      joinBackupPath: null,
    } as DesktopSyncStatus;
    return {
      getStatus: () => status,
      subscribe: () => () => {},
      currentData: () => data,
      getCloudAccess: async () => ({ connection, transport, masterPassword: MASTER }),
    };
  }

  it('A 手機上傳兩張（暫存檔 → MOVE），B 手機畫面要時下載；雲端只有正式檔、兩邊暫存區都是空的', async () => {
    fs.mkdirSync(path.join(server.davDir, 'LifeSync'), { recursive: true });
    const imgs = { 'a.png': randomBytes(200), '貓 #1.jpg': randomBytes(300) };
    const a = phone();
    for (const [n, b] of Object.entries(imgs)) a.files.data.set(`gallery/${n}`, b);
    const syncA = createGallerySync({ controller: controller(dataWith(...Object.keys(imgs))), port: a.port });
    await syncA.runPass();
    expect(syncA.getStatus()).toMatchObject({ state: 'idle', pendingUploads: 0, lastError: null });
    expect(fs.readdirSync(cloudDir).sort()).toEqual(['a.png.e2ee', '貓 ~231.jpg.e2ee']);
    expect(fs.statSync(cloudFile('a.png.e2ee')).size).toBe(244);
    expect(a.files.cache.size).toBe(0);
    syncA.dispose();

    const b = phone();
    const syncB = createGallerySync({ controller: controller(dataWith(...Object.keys(imgs))), port: b.port });
    await syncB.runPass();
    expect(syncB.getStatus().missingLocal).toBe(2);
    expect(await syncB.ensureLocal('貓 #1.jpg')).toEqual({ ok: true, name: '貓 #1.jpg' });
    expect(sha(b.files.data.get('gallery/貓 #1.jpg')!)).toBe(sha(imgs['貓 #1.jpg']));
    expect(b.files.cache.size).toBe(0);
    syncB.dispose();
  });

  // 用戶要求：圖片下載不分 Wi-Fi 或行動數據。這裡把手機的網路設成行動數據（外掛回報 unmetered: false、transport: cellular）
  async function seedCloudFrom(imgs: Record<string, Uint8Array>) {
    fs.mkdirSync(path.join(server.davDir, 'LifeSync'), { recursive: true });
    const a = phone();
    for (const [n, b] of Object.entries(imgs)) a.files.data.set(`gallery/${n}`, b);
    const syncA = createGallerySync({ controller: controller(dataWith(...Object.keys(imgs))), port: a.port });
    await syncA.runPass();
    syncA.dispose();
  }
  const onMobileData = (t: ReturnType<typeof phone>) => {
    t.gallery.env = { connected: true, unmetered: false, transport: 'cellular', freeBytes: 10 * 1024 ** 3 };
  };

  it('用行動數據：ensureLocal 照樣下載', async () => {
    const imgs = { 'x.png': randomBytes(120) };
    await seedCloudFrom(imgs);
    const b = phone();
    onMobileData(b);
    const sync = createGallerySync({ controller: controller(dataWith('x.png')), port: b.port });
    await sync.runPass();
    expect(await sync.ensureLocal('x.png')).toEqual({ ok: true, name: 'x.png' });
    expect(sha(b.files.data.get('gallery/x.png')!)).toBe(sha(imgs['x.png']));
    sync.dispose();
  });

  it('用行動數據：「下載全部圖片」能開始、跑完，不會因為是行動數據就拒絕或暫停', async () => {
    const imgs = { 'p1.png': randomBytes(100), 'p2.png': randomBytes(110), 'p3.png': randomBytes(120) };
    await seedCloudFrom(imgs);
    const b = phone();
    onMobileData(b);
    const sync = createGallerySync({ controller: controller(dataWith(...Object.keys(imgs))), port: b.port });
    await sync.runPass();
    expect(sync.getStatus().downloadAll).toMatchObject({ state: 'idle', remaining: 3 });
    expect(await sync.downloadAll()).toMatchObject({ state: 'done', reason: null, remaining: 0 });
    for (const [n, bytes] of Object.entries(imgs)) expect(sha(b.files.data.get(`gallery/${n}`)!)).toBe(sha(bytes));
    sync.dispose();
  });

  it('用行動數據：「自動下載全部圖片」開著時，同步完一輪就自己下載全部', async () => {
    const imgs = { 'q1.png': randomBytes(100), 'q2.png': randomBytes(100) };
    await seedCloudFrom(imgs);
    const b = phone();
    onMobileData(b);
    const sync = createGallerySync({
      controller: controller(dataWith(...Object.keys(imgs))),
      port: b.port,
      autoDownloadAll: () => true,
    });
    await sync.runPass();
    await sync.settled();
    expect(sync.getStatus().missingLocal).toBe(0);
    for (const [n, bytes] of Object.entries(imgs)) expect(sha(b.files.data.get(`gallery/${n}`)!)).toBe(sha(bytes));
    sync.dispose();
  });
});
