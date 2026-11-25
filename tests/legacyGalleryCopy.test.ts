// 把舊的雲端圖庫（根目錄 /gallery/）複製到 /LifeSync/gallery/（src/platform/legacyGalleryCopy.ts，D19），
// 和 probeGallery。對本機假雲端，經過電腦版主程序真正用的 performSyncDav（含 WP1 的舊圖庫唯讀動作和圖庫的防護）。
// 舊圖庫的檔用真的加密（src/utils/crypto.ts）做；內容都是隨機的測試資料。
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockRequestEntry, MockWebDavOptions, MockWebDavServer } from '../scripts/mock-webdav.ts';
import { copyLegacyGallery, probeGallery } from '../src/platform/legacyGalleryCopy.ts';
import type { LegacyCopyProgress } from '../src/platform/legacyGalleryCopy.ts';
import type { SyncTransport } from '../src/platform/syncTransport.ts';
import { newDeviceId } from '../src/sync/model.ts';
import { encryptData } from '../src/utils/crypto.ts';
import { createNodeSyncTransport } from './syncNodeTransport.ts';

const MASTER = 'test-master-password-for-legacy-gallery';

let tmpRoot: string;
beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-legacy-gallery-'));
});
afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface TestServer {
  server: MockWebDavServer;
  entries: MockRequestEntry[];
  transport: SyncTransport;
  rootDir: string;
  newDir: string;
}
const servers: TestServer[] = [];

async function startServer(options: Partial<MockWebDavOptions> = {}): Promise<TestServer> {
  const entries: MockRequestEntry[] = [];
  const server = await startMockWebDav({ root: fs.mkdtempSync(path.join(tmpRoot, 's-')), port: 0, onRequest: (e) => entries.push(e), ...options });
  fs.mkdirSync(path.join(server.davDir, 'LifeSync'), { recursive: true });
  const s: TestServer = {
    server,
    entries,
    transport: createNodeSyncTransport({ url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD }),
    rootDir: path.join(server.davDir, 'gallery'),
    newDir: path.join(server.davDir, 'LifeSync', 'gallery'),
  };
  servers.push(s);
  return s;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    for (const e of s.entries) {
      const where = `${e.method} ${e.path} -> ${e.status}`;
      // 根目錄的 /gallery/ 只准列、下載、當 COPY 的來源
      if (e.path === '/gallery' || e.path.startsWith('/gallery/')) expect(['PROPFIND', 'GET', 'COPY'], where).toContain(e.method);
      if (e.destination) expect(e.destination.startsWith('/LifeSync/gallery/'), where).toBe(true);
      if (e.method === 'COPY' || e.method === 'MOVE') expect(e.overwrite, where).toBe('F');
      if (e.method === 'DELETE') expect(e.path.endsWith('.tmp'), where).toBe(true);
      if (e.method === 'PUT' && e.path.endsWith('.e2ee')) expect(e.targetExisted, where).toBe(false);
    }
    await s.server.close();
  }
});

/** 用舊的「上傳圖庫」的方式放一張（檔名 + .e2ee，真的加密）；回傳密文 */
async function putLegacy(s: TestServer, name: string, size: number, password = MASTER): Promise<Uint8Array> {
  fs.mkdirSync(s.rootDir, { recursive: true });
  const cipher = new Uint8Array(await encryptData(new Uint8Array(crypto.randomBytes(size)), password));
  fs.writeFileSync(path.join(s.rootDir, `${name}.e2ee`), cipher);
  return cipher;
}

/** 根目錄每個檔的 SHA-256（確認一個位元組都沒動） */
const rootFingerprint = (s: TestServer) =>
  Object.fromEntries(fs.readdirSync(s.rootDir).sort().map((f) => {
    const p = path.join(s.rootDir, f);
    return [f, fs.statSync(p).isDirectory() ? 'dir' : crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')];
  }));
const newFiles = (s: TestServer) => (fs.existsSync(s.newDir) ? fs.readdirSync(s.newDir).sort() : []);
const newBytes = (s: TestServer, f: string) => new Uint8Array(fs.readFileSync(path.join(s.newDir, f)));

describe('copyLegacyGallery', () => {
  it('伺服器端 COPY（不覆蓋）：名稱照 D5 跳脫、已經有的略過、不安全的略過；大小一樣；根目錄一個位元組都沒動；再跑一次什麼都不複製', async () => {
    const s = await startServer();
    const cat = await putLegacy(s, 'cat.jpg', 300);
    const odd = await putLegacy(s, '50% #1 ~x.png', 120);
    await putLegacy(s, 'existing.png', 80);
    await putLegacy(s, 'bad.', 10);
    fs.writeFileSync(path.join(s.rootDir, 'notes.txt'), 'not an image');
    fs.mkdirSync(path.join(s.rootDir, 'sub'));
    fs.mkdirSync(s.newDir, { recursive: true });
    fs.writeFileSync(path.join(s.newDir, 'existing.png.e2ee'), new Uint8Array(124));
    const before = rootFingerprint(s);

    const progress: LegacyCopyProgress[] = [];
    const result = await copyLegacyGallery({ transport: s.transport, masterPassword: MASTER, deviceId: newDeviceId(), onProgress: (p) => progress.push(p) });
    expect(result).toMatchObject({ status: 'done', total: 3, copied: 2, already: 1, failed: 0, skippedUnsafe: 1, sizeMismatch: [], method: 'copy', errors: [] });
    expect(newFiles(s)).toEqual(['50~25 ~231 ~7Ex.png.e2ee', 'cat.jpg.e2ee', 'existing.png.e2ee']);
    expect(newBytes(s, 'cat.jpg.e2ee')).toEqual(cat);
    expect(newBytes(s, '50~25 ~231 ~7Ex.png.e2ee')).toEqual(odd);
    expect(rootFingerprint(s)).toEqual(before);
    expect(progress[0]).toMatchObject({ phase: 'checking', total: 3 });
    expect(progress.at(-1)).toMatchObject({ phase: 'verifying', done: 3, total: 3 });
    // 密碼只檢查一次：下載最小的那個（existing.png 80 位元組）
    expect(s.entries.filter((e) => e.method === 'GET').map((e) => e.path)).toEqual(['/gallery/existing.png.e2ee']);

    const copiesBefore = s.entries.filter((e) => e.method === 'COPY').length;
    const again = await copyLegacyGallery({ transport: s.transport, masterPassword: MASTER, deviceId: newDeviceId() });
    expect(again).toMatchObject({ status: 'done', copied: 0, already: 3, failed: 0 });
    expect(s.entries.filter((e) => e.method === 'COPY').length).toBe(copiesBefore);
    expect(rootFingerprint(s)).toEqual(before);
  });

  it('新圖庫本來就有同名、大小不一樣的（F14）：不蓋掉，列在 existingDiffers（不算 sizeMismatch）；再跑一次結果一樣', async () => {
    const s = await startServer();
    await putLegacy(s, 'cat.jpg', 300);
    await putLegacy(s, 'dog.png', 100);
    fs.mkdirSync(s.newDir, { recursive: true });
    const other = new Uint8Array(crypto.randomBytes(77));
    fs.writeFileSync(path.join(s.newDir, 'dog.png.e2ee'), other);
    const before = rootFingerprint(s);

    const result = await copyLegacyGallery({ transport: s.transport, masterPassword: MASTER, deviceId: newDeviceId() });
    expect(result).toMatchObject({ status: 'done', total: 2, copied: 1, already: 1, failed: 0, sizeMismatch: [], existingDiffers: ['dog.png'] });
    // 新圖庫那張沒被蓋掉；根目錄沒動
    expect(newBytes(s, 'dog.png.e2ee')).toEqual(other);
    expect(rootFingerprint(s)).toEqual(before);

    const again = await copyLegacyGallery({ transport: s.transport, masterPassword: MASTER, deviceId: newDeviceId() });
    expect(again).toMatchObject({ status: 'done', copied: 0, already: 2, sizeMismatch: [], existingDiffers: ['dog.png'] });
    expect(newBytes(s, 'dog.png.e2ee')).toEqual(other);
  });

  it('新圖庫資料夾還沒有：先 MKCOL 再複製', async () => {
    const s = await startServer();
    await putLegacy(s, 'a.png', 50);
    const result = await copyLegacyGallery({ transport: s.transport, masterPassword: MASTER, deviceId: newDeviceId() });
    expect(result).toMatchObject({ status: 'done', copied: 1 });
    expect(s.entries.filter((e) => e.method === 'MKCOL').map((e) => e.path)).toEqual(['/LifeSync/gallery']);
    expect(newFiles(s)).toEqual(['a.png.e2ee']);
  });

  it('主密碼不同：passwordMismatch，什麼都不寫（沒有 MKCOL、PUT、COPY、MOVE）', async () => {
    const s = await startServer();
    await putLegacy(s, 'a.png', 50, 'a-different-test-master-password');
    await putLegacy(s, 'b.png', 60, 'a-different-test-master-password');
    const before = rootFingerprint(s);
    const result = await copyLegacyGallery({ transport: s.transport, masterPassword: MASTER, deviceId: newDeviceId() });
    expect(result).toMatchObject({ status: 'passwordMismatch', copied: 0 });
    expect(s.entries.filter((e) => !['PROPFIND', 'GET'].includes(e.method))).toEqual([]);
    expect(newFiles(s)).toEqual([]);
    expect(rootFingerprint(s)).toEqual(before);
  });

  it('伺服器不支援 COPY：下載密文 → PUT 暫存檔 → MOVE（不覆蓋）；內容一模一樣、不留暫存檔', async () => {
    const s = await startServer({ faults: [{ method: 'COPY', action: { type: 'status', status: 501 } }] });
    const a = await putLegacy(s, 'a.png', 70);
    const b = await putLegacy(s, 'b.png', 90);
    const before = rootFingerprint(s);
    const result = await copyLegacyGallery({ transport: s.transport, masterPassword: MASTER, deviceId: newDeviceId() });
    expect(result).toMatchObject({ status: 'done', copied: 2, failed: 0, method: 'fallback', sizeMismatch: [] });
    expect(newFiles(s)).toEqual(['a.png.e2ee', 'b.png.e2ee']);
    expect(newBytes(s, 'a.png.e2ee')).toEqual(a);
    expect(newBytes(s, 'b.png.e2ee')).toEqual(b);
    // 第一次 COPY 不支援之後就記住，不再試
    expect(s.entries.filter((e) => e.method === 'COPY')).toHaveLength(1);
    expect(s.entries.filter((e) => e.method === 'MOVE').map((e) => e.status)).toEqual([201, 201]);
    expect(rootFingerprint(s)).toEqual(before);
  });

  it('COPY、MOVE 都不支援（--no-copy-move）：正式檔不存在才直接 PUT', async () => {
    const s = await startServer({ allowCopyMove: false });
    const a = await putLegacy(s, 'a.png', 70);
    await putLegacy(s, 'b.png', 90);
    fs.mkdirSync(s.newDir, { recursive: true });
    const result = await copyLegacyGallery({ transport: s.transport, masterPassword: MASTER, deviceId: newDeviceId() });
    expect(result).toMatchObject({ status: 'done', copied: 2, method: 'fallback' });
    expect(newBytes(s, 'a.png.e2ee')).toEqual(a);
    expect(newFiles(s)).toEqual(['a.png.e2ee', 'b.png.e2ee']);
    expect(s.entries.filter((e) => e.method === 'MOVE')).toHaveLength(1);
  });

  it('可以中途取消；已經複製的留著，再跑一次接著做', async () => {
    const s = await startServer();
    for (const n of ['a.png', 'b.png', 'c.png']) await putLegacy(s, n, 50);
    const signal = { aborted: false };
    const result = await copyLegacyGallery({
      transport: s.transport,
      masterPassword: MASTER,
      deviceId: newDeviceId(),
      signal,
      onProgress: (p) => {
        if (p.phase === 'copying' && p.done === 1) signal.aborted = true;
      },
    });
    // 第二張開始時才發現要取消：它照樣做完，第三張不做
    expect(result).toMatchObject({ status: 'cancelled', copied: 2 });
    expect(newFiles(s)).toEqual(['a.png.e2ee', 'b.png.e2ee']);
    const rest = await copyLegacyGallery({ transport: s.transport, masterPassword: MASTER, deviceId: newDeviceId() });
    expect(rest).toMatchObject({ status: 'done', copied: 1, already: 2 });
  });

  it('舊圖庫不存在 → nothingToCopy；transport 沒有舊圖庫動作（手機）→ unsupported，一個請求都沒有', async () => {
    const s = await startServer();
    expect(await copyLegacyGallery({ transport: s.transport, masterPassword: MASTER, deviceId: newDeviceId() })).toMatchObject({ status: 'nothingToCopy' });
    const { legacyGallery: _drop, ...phoneLike } = s.transport;
    const before = s.entries.length;
    expect(await copyLegacyGallery({ transport: phoneLike as SyncTransport, masterPassword: MASTER, deviceId: newDeviceId() })).toMatchObject({ status: 'unsupported' });
    expect(s.entries.length).toBe(before);
  });
});

describe('probeGallery', () => {
  it('守規矩的伺服器：有給大小、MOVE／COPY 用 Overwrite: F 都回 412 不蓋掉；探測檔刪乾淨', async () => {
    const s = await startServer();
    const result = await probeGallery(s.transport, { tag: 'test' });
    expect(result).toEqual({ ok: true, reportsSize: true, move: 'keepsExisting', copy: 'keepsExisting', problems: [] });
    expect(newFiles(s)).toEqual([]);
    expect(s.entries.filter((e) => e.method === 'MOVE' || e.method === 'COPY').map((e) => e.status)).toEqual([412, 412]);
  });

  it('不理 Overwrite: F 的伺服器：overwrote，ok 是 false', async () => {
    const s = await startServer({ ignoreOverwrite: true });
    const result = await probeGallery(s.transport, { tag: 'test' });
    expect(result).toMatchObject({ ok: false, move: 'overwrote', copy: 'overwrote' });
    expect(newFiles(s)).toEqual([]);
  });

  it('不支援 COPY、MOVE：unsupported（圖庫同步會改用直接 PUT）', async () => {
    const s = await startServer({ allowCopyMove: false });
    expect(await probeGallery(s.transport, { tag: 'test' })).toMatchObject({ ok: true, move: 'unsupported', copy: 'unsupported' });
    expect(newFiles(s)).toEqual([]);
  });
});
