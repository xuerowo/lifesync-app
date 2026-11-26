// 「清掉沒用到的圖片」在主程序這一側（electron/unusedImagesMain.ts）：連本機測試伺服器（scripts/mock-webdav.ts）、
// 暫存資料夾當圖庫、假的資源回收筒。內容都是編的測試資料。
// 注意：測試伺服器的 DELETE 會連資料夾裡面全部一起刪，所以每個測試都檢查「根本沒有對資料夾送 DELETE」。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from '../scripts/mock-webdav.ts';
import type { MockRequestEntry, MockWebDavServer } from '../scripts/mock-webdav.ts';
import { createGalleryLock } from '../electron/galleryLock.ts';
import { createSyncDavClient } from '../electron/guardedWebdav.ts';
import { createCleanupDav } from '../electron/legacyCleanupMain.ts';
import { createUnusedImages, unusedImagesDavAllow } from '../electron/unusedImagesMain.ts';
import type { UnusedImages, UnusedImagesDeps } from '../electron/unusedImagesMain.ts';
import { UNUSED_IMAGES_RECENT_MS, UNUSED_IMAGES_TOKEN_TTL_MS } from '../src/shared/unusedImages.ts';
import type { UnusedImagesConfirmSummary, UnusedImagesPlan, UnusedImagesPlanResult, UnusedImagesResult } from '../src/shared/unusedImages.ts';

let tmpRoot: string;
let server: MockWebDavServer;
let galleryDir: string;
let trashDir: string;
const log: MockRequestEntry[] = [];

/** 假的時鐘：檔案是剛寫的，所以預設把「現在」撥到 1 小時後，檔案才算舊的 */
let clock = 0;
const OLD_CLOCK = () => Date.now() + 60 * 60 * 1000;

let loadStatus: 'ok' | 'new' | 'error' | null = 'ok';
let diskRefs: string[] | null = [];
let connection: { url: string; username: string; password: string } | null = null;
let trashFails = new Set<string>();
const trashed: string[] = [];
let lock = createGalleryLock();

const deps = (patch: Partial<UnusedImagesDeps> = {}): UnusedImagesDeps => ({
  enabled: false,
  galleryDir,
  lock,
  getLoadStatus: () => loadStatus,
  readDiskRefs: () => diskRefs,
  getCloudConnection: () => connection,
  trashItem: async (filePath) => {
    const name = path.basename(filePath);
    if (trashFails.has(name)) throw new Error(`trash refused ${name}`);
    fs.mkdirSync(trashDir, { recursive: true });
    fs.renameSync(filePath, path.join(trashDir, name));
    trashed.push(name);
  },
  now: () => clock,
  mode: 'loopback-only',
  ...patch,
});
const make = (patch: Partial<UnusedImagesDeps> = {}): UnusedImages => createUnusedImages(deps(patch));

const davFile = (p: string) => path.join(server.davDir, ...p.split('/').filter(Boolean));
const putCloud = (p: string, content: string) => {
  fs.mkdirSync(path.dirname(davFile(p)), { recursive: true });
  fs.writeFileSync(davFile(p), content);
};
const putLocal = (name: string, content: string) => fs.writeFileSync(path.join(galleryDir, name), content);
const cloudExists = (p: string) => fs.existsSync(davFile(p));
const localExists = (name: string) => fs.existsSync(path.join(galleryDir, name));
const deletes = () => log.filter((e) => e.method === 'DELETE').map((e) => e.path);
const writes = () => log.filter((e) => !['PROPFIND', 'GET', 'DELETE'].includes(e.method));

const planOk = (result: UnusedImagesPlanResult): UnusedImagesPlan => {
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.plan;
};
const execOk = (result: UnusedImagesResult) => {
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result;
};
const yes = () => true;

/** 一個固定的場景：兩邊都有 / 只在本機 / 只在雲端 / 有在用的 */
function seedScene() {
  putLocal('both.png', 'BOTH-LOCAL-12345'); // 16 位元組
  putCloud('/gallery/both.png.e2ee', 'x'.repeat(16 + 44));
  putLocal('local-only.jpg', 'LOCAL-ONLY-1234567890'); // 21
  putCloud('/gallery/cloud-only.gif.e2ee', 'y'.repeat(30 + 44));
  putLocal('Used.PNG', 'USED-LOCAL');
  putCloud('/gallery/Used.PNG.e2ee', 'u'.repeat(10 + 44));
  putLocal('pool-pic.jpg', 'POOL-LOCAL');
  putCloud('/gallery/pool-pic.jpg.e2ee', 'p'.repeat(10 + 44));
}

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-unused-images-'));
  server = await startMockWebDav({ root: path.join(tmpRoot, 'mock'), port: 0, onRequest: (e) => log.push(e) });
  connection = { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD };
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  galleryDir = path.join(tmpRoot, 'gallery');
  trashDir = path.join(tmpRoot, 'trash');
  fs.rmSync(galleryDir, { recursive: true, force: true });
  fs.rmSync(trashDir, { recursive: true, force: true });
  fs.mkdirSync(galleryDir, { recursive: true });
  fs.rmSync(server.davDir, { recursive: true, force: true });
  fs.mkdirSync(server.davDir, { recursive: true });
  server.faults.clear();
  connection = { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD };
  loadStatus = 'ok';
  diskRefs = [];
  trashFails = new Set();
  trashed.length = 0;
  lock = createGalleryLock();
  clock = OLD_CLOCK();
  log.length = 0;
});

const REFS = ['gallery\\used.png', 'D:\\old-folder\\Pool-Pic.JPG'];

describe('plan：列出、分類、不寫任何東西', () => {
  it('兩邊都有、只在本機、只在雲端分開算；有在用的（大小寫、絕對路徑都算）留著；大小用原圖大小', async () => {
    seedScene();
    const plan = planOk(await make().plan(REFS));
    expect(plan.cloud).toBe('checked');
    expect(plan.items).toEqual([
      { name: 'both.png', where: 'both', size: 16 },
      { name: 'cloud-only.gif', where: 'cloud', size: 30 },
      { name: 'local-only.jpg', where: 'local', size: 21 },
    ]);
    expect(plan).toMatchObject({ bothCount: 1, localOnlyCount: 1, cloudOnlyCount: 1, totalBytes: 16 + 30 + 21, recentKeptCount: 0 });
    expect(plan.token).toMatch(/^[0-9a-f]{64}$/);
    // 只列出、一個字都沒寫、沒刪
    expect(log.map((e) => `${e.method} ${e.path}`)).toEqual(['PROPFIND /gallery']);
    expect(deletes()).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it('磁碟上資料檔的引用也算有在用（畫面還沒存檔、或畫面送來的不完整時）', async () => {
    seedScene();
    diskRefs = ['gallery\\both.png', 'gallery\\local-only.jpg'];
    const plan = planOk(await make().plan(REFS));
    expect(plan.items.map((i) => i.name)).toEqual(['cloud-only.gif']);
  });

  it('沒有沒用到的圖：沒有權杖', async () => {
    seedScene();
    const plan = planOk(await make().plan([...REFS, 'gallery\\both.png', 'gallery\\local-only.jpg', 'gallery\\cloud-only.gif']));
    expect(plan.items).toEqual([]);
    expect(plan.token).toBeNull();
  });

  it('只收 /gallery/<名稱>.e2ee 的圖片檔：資料夾、主備份、舊版、非圖片、有 %XX 的名稱、/LifeSync/ 底下的都不列', async () => {
    seedScene();
    putCloud('/lifesync_backup_e2ee.dat', 'main backup');
    putCloud('/lifesync_backup_e2ee.prev-20261101-000000Z.dat', 'old');
    putCloud('/gallery/lifesync_backup_e2ee.dat', 'odd');
    putCloud('/gallery/notes.txt.e2ee', 'not an image');
    putCloud('/gallery/readme.txt', 'readme');
    putCloud('/gallery/x%41.png.e2ee', 'percent');
    putCloud('/gallery/trap.png.e2ee/inner.png.e2ee', 'inside a folder named like an image');
    putCloud('/gallery/sub/deep.png.e2ee', 'sub folder');
    putCloud('/LifeSync/gallery/new-sync.png.e2ee', 'new sync gallery');
    putLocal('readme.txt', 'local text');
    putLocal('.import-0123456789abcdef.download.tmp', 'tmp');
    fs.mkdirSync(path.join(galleryDir, 'folder.png'));
    fs.writeFileSync(path.join(galleryDir, 'folder.png', 'inner.png'), 'inner');
    const plan = planOk(await make().plan(REFS));
    expect(plan.items.map((i) => i.name)).toEqual(['both.png', 'cloud-only.gif', 'local-only.jpg']);
  });

  it('符號連結（資料夾連結）不跟：連結指到的檔案不列', async () => {
    seedScene();
    const outside = path.join(tmpRoot, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.png'), 'outside file');
    fs.symlinkSync(outside, path.join(galleryDir, 'linked.png'), 'junction');
    let fileLink = false;
    try {
      fs.symlinkSync(path.join(outside, 'secret.png'), path.join(galleryDir, 'file-link.png'), 'file');
      fileLink = true;
    } catch {
      // Windows 沒有建檔案連結的權限時只測資料夾連結
    }
    const unused = make();
    const plan = planOk(await unused.plan(REFS));
    expect(plan.items.map((i) => i.name)).not.toContain('linked.png');
    if (fileLink) expect(plan.items.map((i) => i.name)).not.toContain('file-link.png');
    execOk(await unused.execute(plan.token, REFS, yes));
    // 連結和它指到的檔案都沒被動
    expect(fs.existsSync(path.join(outside, 'secret.png'))).toBe(true);
    expect(fs.lstatSync(path.join(galleryDir, 'linked.png')).isSymbolicLink()).toBe(true);
    if (fileLink) expect(fs.lstatSync(path.join(galleryDir, 'file-link.png')).isSymbolicLink()).toBe(true);
  });

  it('NFC/NFD：資料裡是 NFD、檔案是 NFC，一樣算有在用', async () => {
    putLocal('caf\u00e9.png', 'accent');
    putLocal('other.png', 'other');
    const plan = planOk(await make({ getCloudConnection: () => null }).plan(['gallery\\cafe\u0301.png']));
    expect(plan.items.map((i) => i.name)).toEqual(['other.png']);
  });
});

describe('10 分鐘保護', () => {
  it('本機檔剛加入（10 分鐘內）先保留、不列入，雲端那份同名的也不動', async () => {
    seedScene();
    putLocal('fresh.png', 'fresh');
    putCloud('/gallery/fresh.png.e2ee', 'f'.repeat(5 + 44));
    // 檔案都是剛寫的：把「現在」撥到 1 分鐘後，本機檔全部都算最近
    clock = Date.now() + 60 * 1000;
    const plan = planOk(await make().plan(REFS));
    expect(plan.recentKeptCount).toBeGreaterThanOrEqual(1);
    expect(plan.items.map((i) => i.name)).not.toContain('fresh.png');
    expect(plan.items.map((i) => i.name)).not.toContain('both.png');
    // 只在雲端的沒有本機檔，不受保護
    expect(plan.items.map((i) => i.name)).toContain('cloud-only.gif');
  });

  it('剛好超過 10 分鐘就列入', async () => {
    putLocal('edge.png', 'edge');
    const t = fs.lstatSync(path.join(galleryDir, 'edge.png'));
    const born = Math.max(t.mtimeMs, t.birthtimeMs, t.ctimeMs);
    clock = born + UNUSED_IMAGES_RECENT_MS - 1;
    expect(planOk(await make({ getCloudConnection: () => null }).plan(REFS)).items).toEqual([]);
    clock = born + UNUSED_IMAGES_RECENT_MS + 1;
    expect(planOk(await make({ getCloudConnection: () => null }).plan(REFS)).items.map((i) => i.name)).toEqual(['edge.png']);
  });
});

describe('失敗就不刪', () => {
  it.each([
    ['讀檔狀態是錯誤', () => { loadStatus = 'error'; }, 'DATA_LOAD_ERROR'],
    ['讀到預設空資料', () => { loadStatus = 'new'; }, 'DATA_NEW'],
    ['還沒讀過', () => { loadStatus = null; }, 'DATA_UNREADABLE'],
    ['磁碟上的資料檔讀不出來', () => { diskRefs = null; }, 'DATA_UNREADABLE'],
  ])('%s：不產生計畫，不連雲端', async (_label, arrange, code) => {
    seedScene();
    arrange();
    expect(await make().plan(REFS)).toMatchObject({ ok: false, code });
    expect(log).toEqual([]);
  });

  it('讀資料檔丟錯也當成讀不出來', async () => {
    seedScene();
    const result = await make({ readDiskRefs: () => { throw new Error('EBUSY'); } }).plan(REFS);
    expect(result).toMatchObject({ ok: false, code: 'DATA_UNREADABLE' });
  });

  it('卡池和抽卡紀錄一張圖都沒用到，但圖庫有 20 張以上：不產生計畫；19 張可以', async () => {
    for (let i = 0; i < 19; i++) putLocal(`p${i}.png`, 'x');
    expect(planOk(await make({ getCloudConnection: () => null }).plan([])).items).toHaveLength(19);
    putLocal('p19.png', 'x');
    expect(await make({ getCloudConnection: () => null }).plan([])).toMatchObject({ ok: false, code: 'NO_REFERENCES' });
    // 雲端上的也算進圖庫張數
    for (let i = 0; i < 20; i++) fs.rmSync(path.join(galleryDir, `p${i}.png`));
    for (let i = 0; i < 20; i++) putCloud(`/gallery/c${i}.png.e2ee`, 'z'.repeat(60));
    expect(await make().plan([])).toMatchObject({ ok: false, code: 'NO_REFERENCES' });
  });

  it('雲端連不上：整個不產生計畫（不會只清本機）', async () => {
    seedScene();
    const closed = await startMockWebDav({ root: path.join(tmpRoot, 'closed'), port: 0 });
    const url = closed.url;
    await closed.close();
    const result = await make({ getCloudConnection: () => ({ url, username: MOCK_USERNAME, password: MOCK_PASSWORD }) }).plan(REFS);
    expect(result).toMatchObject({ ok: false, code: 'NETWORK' });
    expect(localExists('local-only.jpg')).toBe(true);
  });

  it('雲端帳號密碼不對：整個不產生計畫', async () => {
    seedScene();
    const result = await make({ getCloudConnection: () => ({ url: server.url, username: MOCK_USERNAME, password: 'wrong' }) }).plan(REFS);
    expect(result).toMatchObject({ ok: false, code: 'AUTH_FAILED' });
  });

  it('讀雲端設定時出錯（不是沒設定）：回那個代號', async () => {
    seedScene();
    const result = await make({ getCloudConnection: () => { throw Object.assign(new Error('boom'), { code: 'WEIRD' }); } }).plan(REFS);
    expect(result).toMatchObject({ ok: false, code: 'WEIRD' });
  });

  it('雲端設定沒填齊（回 null）：只清這台電腦，計畫寫明，不送任何請求', async () => {
    seedScene();
    const plan = planOk(await make({ getCloudConnection: () => null }).plan(REFS));
    expect(plan.cloud).toBe('notConfigured');
    expect(plan.items).toEqual([
      { name: 'both.png', where: 'local', size: 16 },
      { name: 'local-only.jpg', where: 'local', size: 21 },
    ]);
    expect(plan.cloudOnlyCount).toBe(0);
    expect(log).toEqual([]);
  });
});

describe('輸入驗證', () => {
  it('畫面送來的格式不對：INVALID_ARGUMENT，不碰雲端、權杖也不會被用掉', async () => {
    seedScene();
    const unused = make();
    const plan = planOk(await unused.plan(REFS));
    const bad: unknown[] = ['x', undefined, [1], ['a\0b'], ['x'.repeat(5000)], new Array(60000).fill('a')];
    for (const refs of bad) expect(await unused.plan(refs)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    for (const token of [undefined, 5, 'a\0b', 'x'.repeat(300), null]) {
      expect(await unused.execute(token, REFS, yes)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    }
    expect(await unused.execute(plan.token, 'nope', yes)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    // 壞輸入沒有清掉權杖（plan 失敗也沒有）；但上面 plan 的壞輸入在驗證階段就擋下，沒有重新發權杖
    expect(execOk(await unused.execute(plan.token, REFS, yes)).status).toBe('done');
  });
});

describe('execute：刪的順序和範圍', () => {
  it('先刪雲端、再把本機放進資源回收筒；有在用的完全沒動；沒有對資料夾、.dat、.prev-、/LifeSync/ 送 DELETE', async () => {
    seedScene();
    putCloud('/lifesync_backup_e2ee.dat', 'main backup');
    putCloud('/lifesync_backup_e2ee.prev-20261101-000000Z.dat', 'old');
    putCloud('/gallery/trap.png.e2ee/inner.png.e2ee', 'inside a folder named like an image');
    putCloud('/gallery/x%41.png.e2ee', 'percent');
    putCloud('/LifeSync/gallery/both.png.e2ee', 'new sync copy');
    putCloud('/LifeSync/sync/aaaaaaaaaaaa.lsync', 'device');
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    log.length = 0;
    let summary: UnusedImagesConfirmSummary | null = null;
    const result = execOk(
      await unused.execute(token, REFS, (s) => {
        summary = s;
        expect(lock.busy).toBe(true); // 確認視窗開著的時候，共用鎖是拿著的
        return true;
      }),
    );
    expect(summary).toMatchObject({ count: 3, bothCount: 1, localOnlyCount: 1, cloudOnlyCount: 1, cloudChecked: true });
    expect(result).toMatchObject({ status: 'done', deletedLocal: 2, deletedCloud: 2, skipped: [], failed: [] });
    expect(result.deleted.sort()).toEqual(['both.png', 'cloud-only.gif', 'local-only.jpg']);
    // DELETE 只出現在要刪的三個雲端圖，而且只有兩個真的存在
    expect(deletes().sort()).toEqual(['/gallery/both.png.e2ee', '/gallery/cloud-only.gif.e2ee']);
    expect(writes()).toEqual([]);
    // 雲端：沒碰的都還在
    for (const kept of [
      '/gallery/Used.PNG.e2ee',
      '/gallery/pool-pic.jpg.e2ee',
      '/lifesync_backup_e2ee.dat',
      '/lifesync_backup_e2ee.prev-20261101-000000Z.dat',
      '/gallery/trap.png.e2ee/inner.png.e2ee',
      '/gallery/x%41.png.e2ee',
      '/LifeSync/gallery/both.png.e2ee',
      '/LifeSync/sync/aaaaaaaaaaaa.lsync',
    ]) {
      expect(cloudExists(kept), kept).toBe(true);
    }
    expect(cloudExists('/gallery/both.png.e2ee')).toBe(false);
    expect(cloudExists('/gallery/cloud-only.gif.e2ee')).toBe(false);
    // 本機：被清掉的在資源回收筒（不是永久刪除），有在用的還在
    expect(trashed.sort()).toEqual(['both.png', 'local-only.jpg']);
    expect(fs.readdirSync(trashDir).sort()).toEqual(['both.png', 'local-only.jpg']);
    expect(localExists('Used.PNG')).toBe(true);
    expect(localExists('pool-pic.jpg')).toBe(true);
    expect(localExists('both.png')).toBe(false);
  });

  it('雲端設定沒填齊：只清本機，沒有任何網路請求', async () => {
    seedScene();
    const unused = make({ getCloudConnection: () => null });
    const token = planOk(await unused.plan(REFS)).token!;
    let summary: UnusedImagesConfirmSummary | null = null;
    const result = execOk(await unused.execute(token, REFS, (s) => ((summary = s), true)));
    expect(summary).toMatchObject({ cloudChecked: false });
    expect(result).toMatchObject({ status: 'done', deletedLocal: 2, deletedCloud: 0 });
    expect(log).toEqual([]);
    expect(cloudExists('/gallery/both.png.e2ee')).toBe(true);
  });

  it('只在雲端的圖：只刪雲端；只在本機的圖：只進資源回收筒', async () => {
    putCloud('/gallery/only-cloud.png.e2ee', 'c'.repeat(50));
    putLocal('only-local.png', 'LL');
    putLocal('keep.png', 'K');
    const unused = make();
    const token = planOk(await unused.plan(['gallery\\keep.png'])).token!;
    log.length = 0;
    const result = execOk(await unused.execute(token, ['gallery\\keep.png'], yes));
    expect(result).toMatchObject({ status: 'done', deletedLocal: 1, deletedCloud: 1 });
    expect(deletes()).toEqual(['/gallery/only-cloud.png.e2ee']);
    expect(trashed).toEqual(['only-local.png']);
  });
});

describe('權杖', () => {
  it('只能用一次', async () => {
    seedScene();
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    execOk(await unused.execute(token, REFS, yes));
    log.length = 0;
    expect(await unused.execute(token, REFS, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    expect(log).toEqual([]);
  });

  it('沒有計畫、亂填的權杖：TOKEN_INVALID；重新 plan 之後舊的權杖作廢', async () => {
    seedScene();
    const unused = make();
    expect(await unused.execute('a'.repeat(64), REFS, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    const first = planOk(await unused.plan(REFS)).token!;
    const second = planOk(await unused.plan(REFS)).token!;
    expect(first).not.toBe(second);
    expect(await unused.execute(first, REFS, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
  });

  it('10 分鐘後過期：什麼都沒刪，而且用掉了', async () => {
    seedScene();
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    clock += UNUSED_IMAGES_TOKEN_TTL_MS + 1;
    log.length = 0;
    expect(await unused.execute(token, REFS, yes)).toMatchObject({ ok: false, code: 'TOKEN_EXPIRED' });
    expect(log).toEqual([]);
    expect(await unused.execute(token, REFS, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    expect(trashed).toEqual([]);
  });

  it('換了雲端設定（帳號不同、或從有變成沒有）：權杖不算數，什麼都沒刪', async () => {
    seedScene();
    let current: typeof connection = connection;
    const unused = make({ getCloudConnection: () => current });
    const token = planOk(await unused.plan(REFS)).token!;
    current = { ...(connection as NonNullable<typeof connection>), username: 'someone-else' };
    log.length = 0;
    expect(await unused.execute(token, REFS, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    expect(log).toEqual([]);

    current = connection;
    const token2 = planOk(await unused.plan(REFS)).token!;
    current = null;
    expect(await unused.execute(token2, REFS, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    expect(trashed).toEqual([]);
  });
});

describe('取消', () => {
  it('確認視窗按取消（false）、出錯、回傳不是 true：什麼都不刪，權杖用掉', async () => {
    seedScene();
    for (const answer of [() => false, () => { throw new Error('dialog broke'); }, () => 'yes' as unknown as boolean, () => undefined as unknown as boolean]) {
      const unused = make();
      const token = planOk(await unused.plan(REFS)).token!;
      log.length = 0;
      expect(await unused.execute(token, REFS, answer)).toEqual({ ok: true, status: 'cancelled', deleted: [], deletedLocal: 0, deletedCloud: 0, skipped: [], failed: [] });
      expect(deletes()).toEqual([]);
      expect(log.filter((e) => e.method !== 'PROPFIND')).toEqual([]);
      expect(trashed).toEqual([]);
      expect(await unused.execute(token, REFS, yes)).toMatchObject({ ok: false, code: 'TOKEN_INVALID' });
    }
    expect(localExists('both.png')).toBe(true);
    expect(cloudExists('/gallery/both.png.e2ee')).toBe(true);
  });
});

describe('刪之前重新檢查', () => {
  it('計畫之後變成有在用（畫面送來的新引用）：跳過，兩邊都不動', async () => {
    seedScene();
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    const result = execOk(await unused.execute(token, [...REFS, 'gallery\\both.png'], yes));
    expect(result).toMatchObject({ status: 'partial', deletedLocal: 1, deletedCloud: 1 });
    expect(result.skipped).toEqual([{ name: 'both.png', reason: 'nowInUse' }]);
    expect(localExists('both.png')).toBe(true);
    expect(cloudExists('/gallery/both.png.e2ee')).toBe(true);
    expect(deletes()).toEqual(['/gallery/cloud-only.gif.e2ee']);
  });

  it('計畫之後磁碟上的資料檔多了引用：跳過', async () => {
    seedScene();
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    diskRefs = ['gallery\\local-only.jpg'];
    const result = execOk(await unused.execute(token, REFS, yes));
    expect(result.skipped).toEqual([{ name: 'local-only.jpg', reason: 'nowInUse' }]);
    expect(localExists('local-only.jpg')).toBe(true);
  });

  it('計畫之後資料變成不可靠（讀檔狀態變錯誤、一張圖都沒用到）：整批不刪', async () => {
    seedScene();
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    loadStatus = 'error';
    expect(await unused.execute(token, REFS, yes)).toMatchObject({ ok: false, code: 'DATA_LOAD_ERROR' });
    expect(deletes()).toEqual([]);
    expect(trashed).toEqual([]);
  });

  it('計畫之後本機檔大小變了、雲端檔大小變了：跳過', async () => {
    seedScene();
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    putLocal('local-only.jpg', 'changed after the plan');
    putCloud('/gallery/cloud-only.gif.e2ee', 'z'.repeat(200));
    const result = execOk(await unused.execute(token, REFS, yes));
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { name: 'local-only.jpg', reason: 'changedSincePlan' },
        { name: 'cloud-only.gif', reason: 'changedSincePlan' },
      ]),
    );
    expect(result.deleted).toEqual(['both.png']);
    expect(localExists('local-only.jpg')).toBe(true);
    expect(cloudExists('/gallery/cloud-only.gif.e2ee')).toBe(true);
  });

  it('計畫之後已經不見了：跳過（alreadyGone）', async () => {
    seedScene();
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    fs.rmSync(path.join(galleryDir, 'local-only.jpg'));
    const result = execOk(await unused.execute(token, REFS, yes));
    expect(result.skipped).toEqual([{ name: 'local-only.jpg', reason: 'alreadyGone' }]);
  });

  it('計畫之後那張被改過（變成剛變動）：跳過，雲端那份也不刪', async () => {
    seedScene();
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    // 把時鐘撥回到檔案剛寫完不久：重新列出時全部本機檔都算最近
    clock = Date.now() + 1000;
    const result = execOk(await unused.execute(token, REFS, yes));
    expect(result.skipped.map((s) => s.name).sort()).toEqual(['both.png', 'local-only.jpg']);
    expect(result.skipped.every((s) => s.reason === 'recentlyChanged')).toBe(true);
    expect(cloudExists('/gallery/both.png.e2ee')).toBe(true);
    expect(result.deleted).toEqual(['cloud-only.gif']);
  });
});

describe('出錯時', () => {
  it('雲端刪除出錯：整批停下；這張的本機已經先在資源回收筒裡（localTrashed），後面的都沒動', async () => {
    seedScene();
    putLocal('z-last.png', 'LAST');
    putCloud('/gallery/z-last.png.e2ee', 'l'.repeat(4 + 44));
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    server.faults.add({ method: 'DELETE', path: '/gallery/both.png.e2ee', action: { type: 'status', status: 500 } });
    const result = execOk(await unused.execute(token, REFS, yes));
    // 順序照名字：both.png（本機先進資源回收筒，雲端刪除失敗，停）→ 後面都沒處理
    expect(result.status).toBe('partial');
    expect(result.deleted).toEqual([]);
    expect(result.failed).toEqual([{ name: 'both.png', code: 'SERVER_ERROR', error: expect.any(String), localTrashed: true }]);
    expect(result).toMatchObject({ deletedLocal: 1, deletedCloud: 0 });
    expect(trashed).toEqual(['both.png']);
    expect(localExists('both.png')).toBe(false);
    expect(cloudExists('/gallery/both.png.e2ee')).toBe(true);
    expect(localExists('local-only.jpg')).toBe(true);
    expect(localExists('z-last.png')).toBe(true);
    expect(cloudExists('/gallery/cloud-only.gif.e2ee')).toBe(true);
    expect(cloudExists('/gallery/z-last.png.e2ee')).toBe(true);
  });

  it('只在雲端的圖刪除失敗：沒有 localTrashed；之前處理好的不受影響', async () => {
    seedScene();
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    server.faults.add({ method: 'DELETE', path: '/gallery/cloud-only.gif.e2ee', action: { type: 'status', status: 500 } });
    const result = execOk(await unused.execute(token, REFS, yes));
    expect(result.deleted).toEqual(['both.png']);
    expect(result.failed).toEqual([{ name: 'cloud-only.gif', code: 'SERVER_ERROR', error: expect.any(String) }]);
    expect(localExists('local-only.jpg')).toBe(true);
  });

  it('雲端那份在查的時候就連不上：整批停下，這張的本機檔還沒動（還沒進資源回收筒）', async () => {
    seedScene();
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    server.faults.add({ method: 'PROPFIND', path: '/gallery/both.png.e2ee', action: { type: 'status', status: 500 } });
    const result = execOk(await unused.execute(token, REFS, yes));
    expect(result.failed).toEqual([{ name: 'both.png', code: 'SERVER_ERROR', error: expect.any(String) }]);
    expect(trashed).toEqual([]);
    expect(localExists('both.png')).toBe(true);
    expect(deletes()).toEqual([]);
  });

  it('本機放不進資源回收筒：這張兩邊都不動（雲端也不刪）、跳過、繼續下一張；絕不永久刪除', async () => {
    seedScene();
    trashFails = new Set(['both.png']);
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    const result = execOk(await unused.execute(token, REFS, yes));
    expect(result.status).toBe('partial');
    expect(result.skipped).toEqual([{ name: 'both.png', reason: 'trashFailed', detail: 'trash refused both.png' }]);
    expect(result.deleted.sort()).toEqual(['cloud-only.gif', 'local-only.jpg']);
    expect(result).toMatchObject({ deletedLocal: 1, deletedCloud: 1 });
    expect(localExists('both.png')).toBe(true);
    expect(cloudExists('/gallery/both.png.e2ee')).toBe(true);
    expect(deletes()).toEqual(['/gallery/cloud-only.gif.e2ee']);
    expect(trashed).toEqual(['local-only.jpg']);
  });

  it('每一張都是先放進資源回收筒、再刪雲端（順序）', async () => {
    seedScene();
    const deletesWhenTrashing: number[] = [];
    const unused = make({
      trashItem: async (p) => {
        deletesWhenTrashing.push(deletes().length);
        fs.mkdirSync(trashDir, { recursive: true });
        fs.renameSync(p, path.join(trashDir, path.basename(p)));
      },
    });
    const token = planOk(await unused.plan(REFS)).token!;
    log.length = 0;
    execOk(await unused.execute(token, REFS, yes));
    // both.png 排第一：進資源回收筒的那一刻雲端還沒有 DELETE；local-only.jpg 進去時只有 both.png 的那一個
    expect(deletesWhenTrashing).toEqual([0, 2]);
    expect(deletes()).toEqual(['/gallery/both.png.e2ee', '/gallery/cloud-only.gif.e2ee']);
  });

  it('計畫上寫的雲端略過數：檔名特殊（%XX）的 .e2ee 和沒給大小的算進去，資料夾、非 .e2ee 不算', async () => {
    seedScene();
    putCloud('/gallery/x%41.png.e2ee', 'percent');
    putCloud('/gallery/a%20b.png.e2ee', 'percent2');
    putCloud('/gallery/readme.txt', 'readme');
    putCloud('/gallery/trap.png.e2ee/inner.png.e2ee', 'folder');
    const plan = planOk(await make().plan(REFS));
    expect(plan.cloudSkippedCount).toBe(2);
    expect(planOk(await make({ getCloudConnection: () => null }).plan(REFS)).cloudSkippedCount).toBe(0);
  });

  it('資源回收筒的函式不會收到圖庫以外的路徑', async () => {
    seedScene();
    const seen: string[] = [];
    const unused = make({ trashItem: async (p) => void seen.push(p) });
    const token = planOk(await unused.plan(REFS)).token!;
    execOk(await unused.execute(token, REFS, yes));
    expect(seen.length).toBe(2);
    for (const p of seen) expect(path.dirname(p)).toBe(path.resolve(galleryDir));
  });
});

describe('共用鎖', () => {
  it('別人拿著鎖（上傳圖庫、加入圖片進行中）時，plan、execute 都回 BUSY，不連雲端', async () => {
    seedScene();
    const unused = make();
    const token = planOk(await unused.plan(REFS)).token!;
    const release = lock.tryAcquire()!;
    log.length = 0;
    expect(await unused.plan(REFS)).toMatchObject({ ok: false, code: 'BUSY' });
    expect(await unused.execute(token, REFS, yes)).toMatchObject({ ok: false, code: 'BUSY' });
    expect(log).toEqual([]);
    release();
    // BUSY 沒有用掉權杖
    expect(execOk(await unused.execute(token, REFS, yes)).status).toBe('done');
    expect(lock.busy).toBe(false);
  });

  it('plan、execute 結束後（成功、失敗、取消）鎖都放開了', async () => {
    seedScene();
    const unused = make();
    loadStatus = 'error';
    await unused.plan(REFS);
    expect(lock.busy).toBe(false);
    loadStatus = 'ok';
    const token = planOk(await unused.plan(REFS)).token!;
    await unused.execute(token, REFS, () => false);
    expect(lock.busy).toBe(false);
  });
});

describe('新同步打開時', () => {
  it('plan、execute 一律回 NEW_SYNC_ENABLED：不連網路、不碰圖庫、不讀資料', async () => {
    seedScene();
    let touched = 0;
    const unused = make({
      enabled: true,
      getLoadStatus: () => (touched++, 'ok'),
      readDiskRefs: () => (touched++, []),
      getCloudConnection: () => (touched++, connection),
      trashItem: async () => void touched++,
    });
    expect(await unused.plan(REFS)).toMatchObject({ ok: false, code: 'NEW_SYNC_ENABLED' });
    expect(await unused.plan('garbage')).toMatchObject({ ok: false, code: 'NEW_SYNC_ENABLED' });
    expect(await unused.execute('a'.repeat(64), REFS, yes)).toMatchObject({ ok: false, code: 'NEW_SYNC_ENABLED' });
    expect(touched).toBe(0);
    expect(log).toEqual([]);
    expect(lock.busy).toBe(false);
    expect(localExists('both.png')).toBe(true);
  });
});

describe('雲端這一側的路徑規則（送出前就擋）', () => {
  it('列出只准 /gallery/；查和刪只准 /gallery/<名稱>.e2ee；其他一律 PATH_NOT_ALLOWED，而且沒有送出任何請求', async () => {
    seedScene();
    const real = createCleanupDav(
      { url: server.url, username: MOCK_USERNAME, password: MOCK_PASSWORD },
      '',
      { mode: 'loopback-only', timeoutMs: 5000, clientFactory: (url, credentials) => createSyncDavClient(url, credentials, 'loopback-only') },
      unusedImagesDavAllow,
    );
    log.length = 0;
    for (const p of ['/', '/LifeSync/', '/LifeSync/gallery/', '/gallery', '/lifesync_backup_e2ee.dat']) {
      await expect(real.list(p), `list ${p}`).rejects.toMatchObject({ info: { code: 'PATH_NOT_ALLOWED' } });
    }
    for (const p of [
      '/gallery/',
      '/gallery/trap.png.e2ee/',
      '/lifesync_backup_e2ee.dat',
      '/lifesync_backup_e2ee.prev-20261101-000000Z.dat',
      '/LifeSync/',
      '/LifeSync/gallery/both.png.e2ee',
      '/gallery/x%41.png.e2ee',
      '/gallery/both.png',
      '/gallery/sub/both.png.e2ee',
    ]) {
      await expect(real.delete(p), `delete ${p}`).rejects.toMatchObject({ info: { code: 'PATH_NOT_ALLOWED' } });
      await expect(real.stat(p), `stat ${p}`).rejects.toMatchObject({ info: { code: 'PATH_NOT_ALLOWED' } });
    }
    await expect(real.get('/gallery/both.png.e2ee', 10)).rejects.toMatchObject({ info: { code: 'PATH_NOT_ALLOWED' } });
    expect(log).toEqual([]);
    // 對的路徑可以
    expect((await real.list('/gallery/'))?.map((e) => e.name).sort()).toContain('both.png.e2ee');
    await real.delete('/gallery/both.png.e2ee');
    expect(cloudExists('/gallery/both.png.e2ee')).toBe(false);
  });
});
