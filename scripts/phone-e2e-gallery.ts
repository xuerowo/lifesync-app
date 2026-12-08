// 手機 ↔ 電腦沙盒的自動測試：第 5 階段的圖庫（G1～G11）和完整備份 zip（Z1～Z8）情境（第 5 階段計畫 §6、WP12）。
// 由 scripts/phone-e2e.ts 執行（npm run phone:e2e -- --only G1,Z1），S1、S2（手機加入、電腦沙盒 A）照樣先跑。
//
// 怎麼做：
// - 測試圖片：scripts/make-test-images.ts 產生在這次的證據資料夾（系統暫存資料夾）裡，另外每個情境自己產生幾張不重複的
// - 手機加圖片：adb push 到 /data/local/tmp，再用 run-as 複製進 App 的 cache/e2e/，最後用除錯掛鉤的 importFromCache 加進圖庫
//   （和「從相簿加入圖片」同一套規則）；G1 另外用 uiautomator 真的點一次系統的相片挑選器
// - 電腦加圖片：沙盒畫面的 window.electronAPI.scanFolder／syncImages（和「從資料夾加入圖片」同一條路），再像畫面一樣加一個圖庫卡池
// - 顯示：真的打開「獎勵庫 → 抽卡大廳 → 卡池設定」、展開卡池，看每一格是圖片（naturalWidth > 0）還是提示文字
// - 完整備份：電腦的存檔／開檔對話框照沙盒 zip-dialog\next-dialog.json 回答（electron/sandboxZipDialogs.ts，只有沙盒測試設定才有）；
//   手機的系統檔案挑選器（建立文件、開啟文件）用 uiautomator 點
// - 舊版沙盒 B（沒有 --new-sync）：做舊雲端圖庫（根目錄 /gallery/）和以前的資料夾備份
//
// 自動化做不到、要人看的步驟（電腦真正的存檔／開檔視窗，C15 說 Z1、Z2、Z5 要真的視窗）寫在結果的 MANUAL。
// 收尾（phone-e2e.ts 的 Cleanup）：刪掉放進模擬器 /sdcard、/data/local/tmp 的測試檔，Wi-Fi 和計量設定改回原本的樣子。
//
// 注意循環引用：這個檔 import phone-e2e.ts，phone-e2e.ts 也 import 這個檔。這個檔只在函式裡用 phone-e2e.ts 的東西，
// 最上層不碰（不然載入順序不對時會拿到還沒初始化的值）。

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  HOOK,
  J,
  Skip,
  TEST_APP_ID,
  adbRunnerFor,
  check,
  desktopOf,
  messageOf,
  newSandboxDir,
  relaunchPhone,
  restartMock,
  sleep,
  stamp,
  startMock,
  startSandbox,
  syncUntilIdentical,
  waitFor,
  zipDialogDirOf,
} from './phone-e2e.ts';
import type { Ctx, DavRequest, GalleryScenarioId, Page, Sandbox, ScenarioFn, ScenarioResult } from './phone-e2e.ts';
import { jpegBytes, makeTestImages, pngBytes } from './make-test-images.ts';
import { compareGalleries, contentOf, readGallerySide, readSandboxGallery } from './sync-compare.ts';
import type { CompareReport, GalleryListing } from './sync-compare.ts';
import { MOCK_PASSWORD, MOCK_USERNAME } from './mock-webdav.ts';
import { ENCRYPTED_OVERHEAD_BYTES, galleryCloudName } from '../src/shared/galleryNames.ts';
import { RESTORE_NEEDS_SYNC_MESSAGE } from '../src/sync/engine.ts';
import { readBackupZip } from '../electron/backupZip.ts';

// ── 共用的狀態 ──────────────────────────────────────────────────────────────

interface GalleryState {
  /** make-test-images.ts 產生的圖片 */
  imagesDir: string;
  /** 各情境自己產生的圖片 */
  extraDir: string;
  /** 放進模擬器 /sdcard 的檔（收尾刪掉） */
  sdcard: Set<string>;
  /** 舊版沙盒 B（沒有 --new-sync；第一次要用時才開） */
  sandboxB: Sandbox | null;
  /** 舊版沙盒在上傳舊圖庫的時段（G7 不算這段時間寫進根目錄 /gallery/ 的請求：那是舊版本來就會做的事） */
  legacyWindows: Array<[number, number]>;
  /** 舊圖庫裡的怪檔名已經複製到新圖庫（G10 用） */
  legacyOddDone: boolean;
  /** 電腦加過的大圖（40 MB、60 MB）的圖庫檔名 */
  bigNames: { big40: string; big60: string } | null;
  /** 電腦匯出的 zip（Z1 做的，Z3、Z6 再用） */
  desktopZip: { local: string; name: string; sdcard: string } | null;
}

const stateOf = (ctx: Ctx): GalleryState => {
  const st = ctx.extras.gallery as GalleryState | undefined;
  if (!st) throw new Error('圖庫情境沒有準備好（prepareGallery 沒跑）');
  return st;
};

const sha256 = (buf: Buffer | Uint8Array) => crypto.createHash('sha256').update(buf).digest('hex');
const fileSha = (file: string) => sha256(fs.readFileSync(file));
const hex = (n = 6) => crypto.randomBytes(n).toString('hex');

/** 準備圖庫情境：產生測試圖片，登記收尾 */
export async function prepareGallery(ctx: Ctx): Promise<void> {
  const imagesDir = path.join(ctx.workDir, 'images');
  ctx.log('[e2e] 產生測試圖片（含 40 MB、60 MB 各一張）…');
  makeTestImages(imagesDir);
  const extraDir = path.join(ctx.workDir, 'extra-images');
  fs.mkdirSync(extraDir, { recursive: true });
  const st: GalleryState = {
    imagesDir,
    extraDir,
    sdcard: new Set(),
    sandboxB: null,
    legacyWindows: [],
    legacyOddDone: false,
    bigNames: null,
    desktopZip: null,
  };
  ctx.extras.gallery = st;
  ctx.cleanup.add('刪掉放進模擬器的測試檔', async () => {
    for (const f of st.sdcard) await ctx.adb.shell(`rm -rf '${f}'`, { allowFail: true });
    await ctx.adb.shell('rm -f /data/local/tmp/lifesync-e2e-*', { allowFail: true });
  });
}

/** make-test-images.ts 產生的一張（rel 例如 'odd/貓咪 照片.png'） */
const testImage = (ctx: Ctx, rel: string) => path.join(stateOf(ctx).imagesDir, ...rel.split('/'));

/** 這次才產生的一張（內容由 seed 決定，每個 seed 都不一樣） */
function extraImage(ctx: Ctx, name: string, seed: string, { side = 96, jpeg = false } = {}): string {
  const file = path.join(stateOf(ctx).extraDir, name);
  if (!fs.existsSync(file)) {
    const gray = parseInt(sha256(Buffer.from(seed)).slice(0, 2), 16);
    fs.writeFileSync(file, jpeg ? jpegBytes(side, side, gray, `LifeSync e2e ${seed}`) : pngBytes({ width: side, height: side, seed, pattern: 'noise' }));
  }
  return file;
}

// ── 手機：把檔案放進 App 的 cacheDir、加進圖庫 ───────────────────────────────

/** 放進 App cache/e2e/ 的檔名不能有會弄壞 shell 引號的字元 */
const SHELL_SAFE_NAME = /^[^'"`$\\/\r\n]+$/;

/** 把電腦上的檔案放進手機 App 的 cache/e2e/<name>；回傳給 importFromCache 的相對路徑 */
async function pushToPhoneCache(ctx: Ctx, local: string, name: string): Promise<string> {
  check(SHELL_SAFE_NAME.test(name), `檔名不能放進手機：${name}`);
  const tmp = `/data/local/tmp/lifesync-e2e-${hex()}.bin`;
  try {
    await ctx.adb.run(['push', local, tmp], { timeoutMs: 300_000 });
    await ctx.adb.shell(`chmod 644 ${tmp}`);
    const out = await ctx.adb.shell(`run-as ${TEST_APP_ID} sh -c 'mkdir -p cache/e2e && cp ${tmp} "cache/e2e/${name}"'`, { allowFail: true, timeoutMs: 300_000 });
    check(!out.trim(), `放不進 App 的 cacheDir：${out.trim().slice(0, 200)}`);
  } finally {
    await ctx.adb.shell(`rm -f ${tmp}`, { allowFail: true });
  }
  return `e2e/${name}`;
}

type ImportResult =
  | { ok: true; names: string[]; added: number; failed: number; failureCodes: string[]; prizeId: string | null; headline: string }
  | { ok: false; code: string; message: string };

/** 手機：把幾個檔案加進圖庫，建一個卡池（poolName） */
async function importOnPhone(ctx: Ctx, files: Array<{ local: string; name: string }>, poolName: string): Promise<Extract<ImportResult, { ok: true }>> {
  const rels: string[] = [];
  for (const f of files) rels.push(await pushToPhoneCache(ctx, f.local, f.name));
  const r = await ctx.phone.eval<ImportResult>(`${HOOK}.importFromCache(${J(rels)}, { poolName: ${J(poolName)} })`, 300_000);
  check(r.ok, `importFromCache 失敗：${r.ok ? '' : `${r.code} ${r.message}`}`);
  return r;
}

// ── 電腦：加圖片（和「從資料夾加入圖片」同一條路）──────────────────────────

interface DesktopAdd {
  names: string[];
  content: string[];
}

/** 電腦（沙盒的畫面）：syncImages 把圖片放進圖庫，加一個圖庫卡池（folderPath = poolName）；scanDir 給了就先掃資料夾 */
async function desktopAddImages(page: Page, { files = [], scanDir = null, poolName, apply = true }: { files?: string[]; scanDir?: string | null; poolName: string; apply?: boolean }): Promise<DesktopAdd> {
  const r = await page.eval<{ ok: boolean; error?: string; names?: string[]; content?: string[] }>(
    `(async () => {
      const api = window.electronAPI;
      let paths = ${J(files)};
      const scanDir = ${J(scanDir)};
      if (scanDir) {
        const scan = await api.scanFolder(scanDir);
        if (!scan.success) return { ok: false, error: 'scanFolder: ' + scan.error };
        paths = scan.images.map((i) => i.path);
      }
      const r = await api.syncImages(paths);
      if (!r.success) return { ok: false, error: 'syncImages: ' + r.error };
      const content = r.images.map((i) => i.path);
      if (${apply} && typeof ${HOOK} === 'object' && ${HOOK}) {
        const id = crypto.randomUUID();
        ${HOOK}.apply((d) => ({ ...d, lotteryPrizes: { ...d.lotteryPrizes, N: [...d.lotteryPrizes.N, { id, type: 'image-pool', content, folderPath: ${J(poolName)} }] } }));
      }
      return { ok: true, names: r.images.map((i) => i.name), content };
    })()`,
    300_000,
  );
  check(r.ok, `電腦加圖片失敗：${r.error}`);
  return { names: r.names ?? [], content: r.content ?? [] };
}

/** 像畫面一樣加一個圖庫卡池（content 已經是 'gallery\<檔名>' 或其他路徑） */
const addPool = (page: Page, poolName: string, content: string[]) =>
  page.apply(`(d) => ({ ...d, lotteryPrizes: { ...d.lotteryPrizes, N: [...d.lotteryPrizes.N, { id: crypto.randomUUID(), type: 'image-pool', content: ${J(content)}, folderPath: ${J(poolName)} }] } })`);

/** 卡池（folderPath = poolName）的 content；沒有時 null */
const poolContent = (page: Page, poolName: string) =>
  page.data<string[] | null>(
    `(d) => { const p = Object.values(d.lotteryPrizes).flat().find((p) => p.type === 'image-pool' && p.folderPath === ${J(poolName)}); return p ? p.content : null; }`,
  );

const galleryRef = (name: string) => `gallery\\${name}`;

// ── 圖庫同步（經過除錯掛鉤）──────────────────────────────────────────────────

interface GalleryStatusLite {
  state: string;
  pendingUploads: number;
  missingLocal: number;
  missingEverywhere: number;
  tooLarge: number;
  decryptFailed: number;
  lastError: { code: string; message: string } | null;
  downloadAll: { state: string; remaining: number; remainingBytes: number; reason: string | null } | null;
}

type EnsureResult = { ok: true; name: string } | { ok: false; reason: string; message: string };

const galleryPass = (page: Page) => page.eval<GalleryStatusLite | null>(`${HOOK}.galleryPass()`, 600_000);
const galleryStatus = (page: Page) => page.eval<GalleryStatusLite | null>(`${HOOK}.galleryStatus()`);
const galleryEnsure = (page: Page, name: string) =>
  page.eval<EnsureResult | null>(`${HOOK}.galleryEnsure(${J(name)})`, 600_000);

/** 同步資料，再跑一輪圖庫同步 */
async function syncAndPass(page: Page) {
  const o = await page.syncNow(120_000);
  const g = await galleryPass(page);
  return { sync: o?.status ?? null, gallery: g };
}

/** 電腦 → 手機 → 電腦，各同步一次、跑一輪圖庫 */
async function syncAll(ctx: Ctx) {
  const desktop = desktopOf(ctx);
  await syncAndPass(desktop);
  await syncAndPass(ctx.phone);
  await syncAndPass(desktop);
}

// ── 兩邊的圖庫、雲端 ────────────────────────────────────────────────────────

const phoneGallery = (ctx: Ctx): GalleryListing => readGallerySide({ kind: 'adb', appId: TEST_APP_ID, serial: ctx.device.serial }, adbRunnerFor(ctx));
const desktopGallery = (ctx: Ctx): GalleryListing => readSandboxGallery(ctx.sandboxDir!);

/** 假雲端上 /LifeSync/gallery/ 的檔（雲端檔名 → 大小） */
function cloudGallery(ctx: Ctx): Map<string, number> {
  const out = new Map<string, number>();
  if (!ctx.mock) return out;
  const dir = path.join(ctx.mock.davDir, 'LifeSync', 'gallery');
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isFile()) out.set(e.name, fs.statSync(path.join(dir, e.name)).size);
  return out;
}

/** 圖庫檔名 → 雲端正式檔的大小（沒有時 null） */
const cloudSizeOf = (ctx: Ctx, name: string) => cloudGallery(ctx).get(`${galleryCloudName(name)}.e2ee`) ?? null;

/** 等雲端有這張的正式檔、大小 = 本機 + 44 */
async function waitCloudFinal(ctx: Ctx, name: string, plainSize: number, page: Page | null = null, timeoutMs = 120_000) {
  return waitFor(`雲端有 ${name}（${plainSize + ENCRYPTED_OVERHEAD_BYTES} 位元組）`, async () => {
    const size = cloudSizeOf(ctx, name);
    if (size === plainSize + ENCRYPTED_OVERHEAD_BYTES) return size;
    if (page) await galleryPass(page);
    return null;
  }, { timeoutMs, intervalMs: 1_500 });
}

/** 假雲端根目錄的舊圖庫 /gallery/（檔名 → SHA-256） */
function legacyRootHashes(ctx: Ctx): Map<string, string> {
  const out = new Map<string, string>();
  if (!ctx.mock) return out;
  const dir = path.join(ctx.mock.davDir, 'gallery');
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isFile()) out.set(e.name, fileSha(path.join(dir, e.name)));
  return out;
}

const sameMap = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

// ── 畫面：展開卡池，看每一格 ─────────────────────────────────────────────────

interface Tile {
  kind: 'img' | 'text';
  width?: number;
  complete?: boolean;
  text?: string;
}

/** 打開「獎勵庫 → 抽卡大廳 → 卡池設定」（上次停在待領取、成就區時要先回抽卡大廳），展開名稱是 poolName 的圖庫卡池，回傳每一格（順序和 content 一樣） */
const POOL_TILES_JS = `async (poolName) => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const findLabel = () => [...document.querySelectorAll('p')].find((p) => p.textContent.trim() === poolName);
  if (!findLabel()) {
    const nav = document.querySelectorAll('nav button');
    if (nav[2]) nav[2].click();
    await wait(500);
    const hall = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '抽卡大廳'); if (hall) hall.click();
    await wait(300);
    const cfg = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '卡池設定');
    if (cfg) cfg.click();
    await wait(600);
  }
  const label = findLabel();
  if (!label) return { error: '找不到卡池「' + poolName + '」' };
  const TOGGLE = 'button[aria-label="展開圖片"], button[aria-label="收合圖片"]';
  let box = label;
  while (box && !box.querySelector(TOGGLE)) box = box.parentElement;
  if (!box) return { error: '找不到展開圖片的按鈕' };
  const toggle = box.querySelector(TOGGLE);
  if (toggle.getAttribute('aria-label') === '展開圖片') { toggle.click(); await wait(500); }
  let gridBox = label;
  let grid = null;
  while (gridBox && !(grid = gridBox.querySelector('.grid.grid-cols-5'))) gridBox = gridBox.parentElement;
  if (!grid) return { error: '展開了但找不到圖片格子' };
  return {
    tiles: [...grid.children].map((tile) => {
      const img = tile.querySelector('img');
      if (img) return { kind: 'img', width: img.naturalWidth, complete: img.complete };
      const lab = tile.querySelector('[aria-label]') || tile.querySelector('[title]');
      return { kind: 'text', text: (lab && (lab.getAttribute('aria-label') || lab.getAttribute('title'))) || tile.innerText.trim() };
    }),
  };
}`;

async function poolTiles(page: Page, poolName: string): Promise<Tile[]> {
  const r = await page.eval<{ error?: string; tiles?: Tile[] }>(`(${POOL_TILES_JS})(${J(poolName)})`);
  if (r.error || !r.tiles) throw new Error(r.error ?? '讀不到圖片格子');
  return r.tiles;
}

const tileOk = (t: Tile | undefined) => !!t && t.kind === 'img' && (t.width ?? 0) > 0;
const tileText = (t: Tile | undefined) => (t ? (t.kind === 'img' ? `圖片 ${t.width}px` : `「${t.text}」`) : '(沒有這格)');

/** 等卡池每一格都顯示成圖片（naturalWidth > 0）；回傳每一格 */
async function waitPoolShown(page: Page, poolName: string, count: number, timeoutMs = 120_000): Promise<Tile[]> {
  return waitFor(`${page.name} 的卡池「${poolName}」${count} 張都顯示出來`, async () => {
    const tiles = await poolTiles(page, poolName);
    return tiles.length === count && tiles.every(tileOk) ? tiles : null;
  }, { timeoutMs, intervalMs: 1_500 });
}

/** 回到第一個分頁（不讓卡池的格子一直在畫面上觸發下載） */
const leaveRewards = (page: Page) => page.clickMainTab(0);

// ── uiautomator（系統的相片挑選器、檔案挑選器）─────────────────────────────

interface UiNode {
  text: string;
  desc: string;
  pkg: string;
  bounds: [number, number, number, number];
}

const decodeXml = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

export function parseUiDump(xml: string): UiNode[] {
  const out: UiNode[] = [];
  for (const m of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = decodeXml(a[2]);
    const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attrs.bounds ?? '');
    if (!b) continue;
    out.push({ text: attrs.text ?? '', desc: attrs['content-desc'] ?? '', pkg: attrs.package ?? '', bounds: [Number(b[1]), Number(b[2]), Number(b[3]), Number(b[4])] });
  }
  return out;
}

const UI_DUMP = '/data/local/tmp/lifesync-e2e-ui.xml';

async function uiNodes(ctx: Ctx): Promise<UiNode[]> {
  await ctx.adb.shell(`uiautomator dump ${UI_DUMP}`, { allowFail: true, timeoutMs: 30_000 });
  const xml = (await ctx.adb.run(['exec-out', 'cat', UI_DUMP], { allowFail: true })).stdout.toString('utf-8');
  return parseUiDump(xml);
}

async function tap(ctx: Ctx, n: UiNode) {
  const x = Math.round((n.bounds[0] + n.bounds[2]) / 2);
  const y = Math.round((n.bounds[1] + n.bounds[3]) / 2);
  await ctx.adb.shell(`input tap ${x} ${y}`);
}

const waitNode = (ctx: Ctx, what: string, pred: (n: UiNode) => boolean, timeoutMs = 20_000) =>
  waitFor(what, async () => (await uiNodes(ctx)).find(pred) ?? null, { timeoutMs, intervalMs: 800 });

async function screenshot(ctx: Ctx, label: string) {
  const file = path.join(ctx.workDir, `screen-${label}-${stamp()}.png`);
  await ctx.app.screencap(file).catch(() => {});
  return file;
}

/** 系統「建立文件」畫面：按「儲存」（預設存在上次的位置，第一次是「下載」） */
async function safSave(ctx: Ctx) {
  const save = await waitNode(ctx, '系統存檔畫面的「SAVE」', (n) => /^(save|儲存)$/i.test(n.text.trim()), 30_000);
  await tap(ctx, save);
}

/** 系統「開啟文件」畫面：到「下載」(Downloads) 點 fileName */
async function safOpen(ctx: Ctx, fileName: string) {
  const deadline = Date.now() + 45_000;
  let triedRoots = 0;
  while (Date.now() < deadline) {
    const nodes = await uiNodes(ctx);
    const target = nodes.find((n) => n.text === fileName);
    if (target) {
      await tap(ctx, target);
      return;
    }
    const roots = nodes.find((n) => n.desc === 'Show roots');
    if (roots && triedRoots < 4) {
      triedRoots++;
      await tap(ctx, roots);
      await sleep(1_500);
      const downloads = (await uiNodes(ctx)).find((n) => n.text === 'Downloads' && n.bounds[0] < 200);
      if (downloads) await tap(ctx, downloads);
      await sleep(1_500);
      continue;
    }
    await sleep(800);
  }
  const shot = await screenshot(ctx, 'saf-open');
  throw new Error(`系統的開啟文件畫面裡找不到 ${fileName}（截圖：${shot}）`);
}

/** 手機上跑一個會開系統挑選器的動作：一邊等結果、一邊用 drive 點畫面；點不成時按返回取消，免得卡住 */
async function withPicker<T>(ctx: Ctx, expression: string, drive: () => Promise<void>, timeoutMs = 600_000): Promise<T> {
  const pending = ctx.phone.eval<T>(expression, timeoutMs);
  pending.catch(() => {});
  try {
    await drive();
  } catch (e) {
    await ctx.app.key('KEYCODE_BACK').catch(() => {});
    await pending.catch(() => {});
    throw e;
  }
  return pending;
}

/** 手機的 /sdcard/Download/ 裡的一個檔（收尾刪掉） */
const sdcardDownload = (ctx: Ctx, name: string) => {
  check(/^[\w.\- ]+$/.test(name), `下載資料夾的檔名只用簡單的字：${name}`);
  const p = `/sdcard/Download/${name}`;
  stateOf(ctx).sdcard.add(p);
  return p;
};

async function sdcardSize(ctx: Ctx, p: string): Promise<number | null> {
  const out = (await ctx.adb.shell(`stat -c %s '${p}'`, { allowFail: true })).trim();
  return /^\d+$/.test(out) ? Number(out) : null;
}

// ── 完整備份 ─────────────────────────────────────────────────────────────────

type ExportResult =
  | { ok: true; fileName: string; imageCount: number; totalBytes: number; missingReferencedImages: number }
  | { ok: false; code: string; message: string };

/** 電腦：下一個對話框的答案（electron/sandboxZipDialogs.ts） */
function answerDialog(ctx: Ctx, answer: { save: string | true } | { open: string } | { cancel: true }) {
  fs.writeFileSync(path.join(zipDialogDirOf(ctx.sandboxDir!), 'next-dialog.json'), JSON.stringify(answer));
}

/** 電腦匯出 zip 到 zip-dialog\<name>；回傳路徑 */
async function desktopExportZip(ctx: Ctx, name: string): Promise<string> {
  answerDialog(ctx, { save: name });
  const r = await desktopOf(ctx).eval<ExportResult>(`${HOOK}.exportZipTo(${J(name)})`, 600_000);
  check(r.ok, `電腦匯出 zip 失敗：${r.ok ? '' : `${r.code} ${r.message}`}`);
  const file = path.join(zipDialogDirOf(ctx.sandboxDir!), name);
  check(fs.existsSync(file), `zip 不在預期的位置：${file}`);
  return file;
}

/** 手機匯出 zip（系統存檔畫面按「儲存」）→ adb pull 到 localDir；回傳 { result, local, sdcard } */
/** 手機匯出 zip（系統存檔畫面按儲存），頁面裡收到第一個有寫出位元組的進度就取消（Z5） */
async function phoneExportAndCancel(ctx: Ctx, name: string): Promise<{ result: ExportResult; cancelledAt: number | null; events: unknown[]; cancelReply: unknown }> {
  await ctx.phone.eval<void>(`(async () => {
    const z = (window.__e2eZ5 = { cancelledAt: null, events: [], cancelReply: null, t0: Date.now() });
    const p = window.Capacitor.Plugins.LifeSyncBackup;
    z.listener = await p.addListener('progress', (e) => {
      z.events.push([Date.now() - z.t0, e && e.bytesDone, e && e.bytesTotal]);
      if (z.cancelledAt === null && e && e.bytesDone > 0) {
        z.cancelledAt = e.bytesDone;
        const sent = Date.now() - z.t0;
        p.cancel().then((r) => { z.cancelReply = [sent, Date.now() - z.t0, r && r.cancelled]; });
      }
    });
  })()`);
  let result: ExportResult;
  try {
    result = await withPicker<ExportResult>(ctx, `${HOOK}.exportZipTo(${J(name)})`, async () => {
      await safSave(ctx);
    });
  } finally {
    await ctx.phone.eval<void>('(async () => { await window.__e2eZ5?.listener?.remove(); })()').catch(() => {});
  }
  const trace = await ctx.phone.eval<{ cancelledAt: number | null; events: unknown[]; cancelReply: unknown }>(
    '({ cancelledAt: window.__e2eZ5.cancelledAt, events: window.__e2eZ5.events.slice(0, 12), cancelReply: window.__e2eZ5.cancelReply })',
  );
  return { result, ...trace };
}

async function phoneExportZip(ctx: Ctx, name: string, localDir: string) {
  const r = await withPicker<ExportResult>(ctx, `${HOOK}.exportZipTo(${J(name)})`, () => safSave(ctx));
  check(r.ok, `手機匯出 zip 失敗：${r.ok ? '' : `${r.code} ${r.message}`}`);
  const remote = sdcardDownload(ctx, r.fileName);
  check((await sdcardSize(ctx, remote)) !== null, `手機的「下載」裡找不到 ${r.fileName}`);
  const local = path.join(localDir, r.fileName);
  await ctx.adb.run(['pull', remote, local], { timeoutMs: 600_000 });
  return { result: r, local, sdcard: remote };
}

/** 把電腦上的 zip 放進手機的「下載」 */
async function pushZipToPhone(ctx: Ctx, local: string, name: string): Promise<string> {
  const remote = sdcardDownload(ctx, name);
  await ctx.adb.run(['push', local, remote], { timeoutMs: 600_000 });
  return remote;
}

/** 手機還原 zip（系統開啟文件畫面點 fileName）；回傳給用戶看的訊息 */
const phoneRestoreZip = (ctx: Ctx, fileName: string) => withPicker<string | null>(ctx, `${HOOK}.restoreZip()`, () => safOpen(ctx, fileName));

/** 電腦還原 zip-dialog 裡的 name */
async function desktopRestoreZip(ctx: Ctx, name: string): Promise<string | null> {
  answerDialog(ctx, { open: name });
  return desktopOf(ctx).eval<string | null>(`${HOOK}.restoreZip()`, 600_000);
}

/** 資料的內容（不含同步資訊），用來比「什麼都沒變」 */
const contentSnapshot = async (page: Page) => JSON.stringify(contentOf((await page.data<Record<string, unknown>>('(d) => d')) ?? {}));

const listingSnapshot = (g: GalleryListing) => JSON.stringify([...g].map(([k, v]) => [k, v.sha256]).sort());

/** zip 裡 manifest 的圖片（檔名 → SHA-256） */
async function zipImages(file: string): Promise<Map<string, string>> {
  const r = await readBackupZip(file);
  return new Map((r.manifest?.gallery ?? []).map((i) => [i.name, i.sha256]));
}

/** 圖庫 listing 是不是包含 zip 裡每一張（SHA 相同）；回傳缺的、不一樣的 */
function missingFrom(listing: GalleryListing, images: Map<string, string>): string[] {
  return [...images].filter(([name, sha]) => listing.get(name)?.sha256 !== sha).map(([name]) => name);
}

/** 兩邊同步到一樣，連圖庫（資料用到的）也比；回傳報告 */
async function compareAll(ctx: Ctx): Promise<CompareReport> {
  const desktop = desktopOf(ctx);
  let report = await syncUntilIdentical(ctx, desktop, ctx.sandboxDir!, 3);
  // 資料一樣後再比圖庫（資料用到的那些）
  const refs = new Set<string>();
  const d = (await desktop.data<string[]>(`(d) => Object.values(d.lotteryPrizes).flat().flatMap((p) => p.type === 'image-pool' ? p.content : [p.content])`)) ?? [];
  for (const ref of d) if (typeof ref === 'string' && /^gallery[\\/]/.test(ref)) refs.add(ref.slice('gallery/'.length));
  const g = compareGalleries(desktopGallery(ctx), phoneGallery(ctx), 'referenced', refs);
  if (g.onlyA.length || g.onlyB.length || g.differ.length || g.missingBoth.length) {
    report = { ...report, ok: false, gallery: g, problems: [...report.problems, `gallery: onlyDesktop ${g.onlyA.length}, onlyPhone ${g.onlyB.length}, differ ${g.differ.length}, missingBoth ${g.missingBoth.length}`] };
  } else report = { ...report, gallery: g };
  return report;
}

// ── 舊版沙盒 B（沒有 --new-sync）────────────────────────────────────────────

async function sandboxB(ctx: Ctx): Promise<Sandbox> {
  const st = stateOf(ctx);
  if (st.sandboxB && st.sandboxB.child.exitCode === null && !st.sandboxB.page.session.closed) return st.sandboxB;
  const dir = newSandboxDir();
  st.sandboxB = await startSandbox(ctx, dir, 'B-off', { newSync: false });
  ctx.log(`[e2e] 舊版沙盒 B：${dir}`);
  return st.sandboxB;
}

/** 舊版：把沙盒 B 的圖庫「上傳圖庫」到假雲端根目錄的 /gallery/（舊版雲端備份的做法） */
async function legacyUpload(ctx: Ctx, b: Sandbox): Promise<{ uploaded: number; skipped: number; failed: number }> {
  check(ctx.masterPassword, '讀不到測試設定的主密碼（%TEMP%\\lifesync-sync-test\\config.json）');
  const st = stateOf(ctx);
  const config = { type: 'webdav', url: ctx.mock!.url, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword: ctx.masterPassword, enabled: true };
  const t0 = Date.now();
  try {
    const r = await b.page.eval<{ success: boolean; error?: string; results?: { uploaded: number; skipped: number; failed: number } }>(
      `window.electronAPI.cloudSyncGallery(${J({ config, masterPassword: ctx.masterPassword })})`,
      600_000,
    );
    check(r.success && r.results, `舊版上傳圖庫失敗：${r.error}`);
    return r.results;
  } finally {
    st.legacyWindows.push([t0, Date.now()]);
  }
}

type LegacyCopy = {
  status: string;
  total: number;
  copied: number;
  already: number;
  failed: number;
  skippedUnsafe: number;
  sizeMismatch: string[];
  method: string | null;
  errors: Array<{ name: string; code: string; message: string }>;
};

const copyLegacy = (page: Page, masterPassword?: string) =>
  page.eval<LegacyCopy>(`${HOOK}.copyLegacyGallery(${masterPassword ? J({ masterPassword }) : ''})`, 600_000);

const legacyText = (r: LegacyCopy) => `${r.status} method=${r.method} total=${r.total} copied=${r.copied} already=${r.already} failed=${r.failed}${r.errors.length ? ` errors=${J(r.errors.slice(0, 2))}` : ''}`;

/** 舊圖庫裡放怪檔名的圖（odd/ 和 Cat.JPG），複製到新圖庫（G10 用；只做一次） */
async function ensureLegacyOdd(ctx: Ctx, ev: string[]): Promise<string[]> {
  const st = stateOf(ctx);
  const names = ['貓咪 照片.png', 'a b c.png', '#1 第一張.png', '100%.png', '~tilde~.png', 'Cat.JPG'];
  if (st.legacyOddDone) return names;
  const b = await sandboxB(ctx);
  const files = [...names.slice(0, 5).map((n) => testImage(ctx, `odd/${n}`)), testImage(ctx, 'case-a/Cat.JPG')];
  const added = await desktopAddImages(b.page, { files, poolName: 'unused', apply: false });
  check(J(added.names) === J(names), `舊版應該保留原檔名：${added.names.join('、')}`);
  const up = await legacyUpload(ctx, b);
  ev.push(`舊版沙盒「上傳圖庫」：上傳 ${up.uploaded}、略過 ${up.skipped}、失敗 ${up.failed}`);
  const copy = await copyLegacy(desktopOf(ctx));
  ev.push(`copyLegacyGallery：${legacyText(copy)}`);
  check(copy.status === 'done' && copy.failed === 0, '舊圖庫沒有複製成功');
  st.legacyOddDone = true;
  return names;
}

// ── 大圖（G11、Z5）───────────────────────────────────────────────────────────

async function ensureBigOnDesktop(ctx: Ctx, ev: string[]): Promise<{ big40: string; big60: string }> {
  const st = stateOf(ctx);
  if (st.bigNames) return st.bigNames;
  const desktop = desktopOf(ctx);
  const files = [testImage(ctx, 'big/big-40mb.png'), testImage(ctx, 'big/big-60mb.png')];
  const added = await desktopAddImages(desktop, { files, poolName: 'G11 大圖' });
  const [big40, big60] = added.names;
  ev.push(`電腦加大圖：${added.names.join('、')}`);
  await syncAndPass(desktop);
  for (const [i, name] of [big40, big60].entries()) await waitCloudFinal(ctx, name, fs.statSync(files[i]).size, desktop, 600_000);
  ev.push(`雲端：${big40} ${cloudSizeOf(ctx, big40)}、${big60} ${cloudSizeOf(ctx, big60)} 位元組`);
  st.bigNames = { big40, big60 };
  return st.bigNames;
}

// ── 網路（G6）────────────────────────────────────────────────────────────────

interface NetState {
  transport: string | null;
  unmetered: boolean;
}

async function defaultNetwork(ctx: Ctx): Promise<NetState> {
  const out = await ctx.adb.shell('dumpsys connectivity', { allowFail: true, timeoutMs: 30_000 });
  const id = /Active default network: (\d+)/.exec(out)?.[1];
  if (!id) return { transport: null, unmetered: false };
  const line = out.split(/\r?\n/).find((l) => l.includes(`NetworkAgentInfo{network{${id}}`)) ?? '';
  return { transport: /ni\{(\w+)/.exec(line)?.[1] ?? null, unmetered: /IS_UNMETERED|NOT_METERED/.test(line) };
}

const waitNetwork = (ctx: Ctx, what: string, pred: (n: NetState) => boolean) =>
  waitFor(what, async () => {
    const n = await defaultNetwork(ctx);
    return pred(n) ? n : null;
  }, { timeoutMs: 60_000, intervalMs: 1_500 });

// ── G7：請求紀錄 ─────────────────────────────────────────────────────────────

const inLegacyRoot = (p: string) => p.toLowerCase() === '/gallery' || p.toLowerCase().startsWith('/gallery/');
const inNewGallery = (p: string) => p.startsWith('/LifeSync/gallery/');
const isTempPath = (p: string) => p.endsWith('.tmp');

/**
 * 找出圖庫不該有的請求（D3、G7）：寫進根目錄的舊圖庫 /gallery/、刪掉或搬走 /LifeSync/gallery/ 的正式檔、
 * PUT 蓋掉已經存在的正式檔、COPY／MOVE 到正式檔卻沒帶 Overwrite: F 或真的蓋掉了。
 * exclude：不算的時段（舊版沙盒在做舊版本來就會做的「上傳圖庫」）
 */
export function galleryLogViolations(log: readonly DavRequest[], exclude: ReadonlyArray<readonly [number, number]> = []): string[] {
  const out: string[] = [];
  const ok2xx = (s: number | string) => typeof s === 'number' && s >= 200 && s < 300;
  for (const r of log) {
    if (exclude.some(([a, b]) => r.at >= a && r.at <= b)) continue;
    const m = r.method.toUpperCase();
    const where = `${m} ${r.path}${r.destination ? ` → ${r.destination}` : ''}（${r.status}）`;
    const writes = ['PUT', 'DELETE', 'MKCOL', 'PROPPATCH', 'MOVE', 'LOCK'].includes(m);
    if (inLegacyRoot(r.path) && writes) out.push(`寫了根目錄的舊圖庫：${where}`);
    if (r.destination && inLegacyRoot(r.destination)) out.push(`複製或搬到根目錄的舊圖庫：${where}`);
    if (inNewGallery(r.path) && !isTempPath(r.path)) {
      if (m === 'DELETE') out.push(`刪了正式檔：${where}`);
      if (m === 'MOVE') out.push(`搬走了正式檔：${where}`);
      if (m === 'PUT' && r.targetExisted) out.push(`PUT 蓋了已經存在的正式檔：${where}`);
    }
    if ((m === 'MOVE' || m === 'COPY') && r.destination && inNewGallery(r.destination)) {
      if ((r.overwrite ?? '').toUpperCase() !== 'F') out.push(`沒帶 Overwrite: F：${where}`);
      if (r.destinationExisted && ok2xx(r.status)) out.push(`蓋掉了已經存在的正式檔：${where}`);
    }
  }
  return out;
}

function logSummary(log: readonly DavRequest[]): string {
  const g = log.filter((r) => inNewGallery(r.path) || r.path === '/LifeSync/gallery' || inLegacyRoot(r.path));
  const by = new Map<string, number>();
  for (const r of g) by.set(r.method, (by.get(r.method) ?? 0) + 1);
  return `圖庫相關請求 ${g.length} 個（${[...by].map(([k, v]) => `${k} ${v}`).join('、') || '沒有'}）`;
}

/** 所有情境跑完：G7 有跑的話，用整次的請求紀錄再看一次 */
export async function finalGalleryCheck(ctx: Ctx, results: ScenarioResult[]): Promise<void> {
  const g7 = results.find((r) => r.id === 'G7');
  const st = ctx.extras.gallery as GalleryState | undefined;
  if (!g7 || !st) return;
  const v = galleryLogViolations(ctx.davLog, st.legacyWindows);
  g7.evidence.push(`全部情境跑完再看一次：${logSummary(ctx.davLog)}，不該有的 ${v.length} 個`);
  if (v.length && g7.status === 'pass') {
    g7.status = 'fail';
    g7.error = `全部跑完後發現不該有的請求：${v.slice(0, 5).join('；')}`;
  }
}

// ── 情境 ────────────────────────────────────────────────────────────────────

const HASH_NAME = (stem: string, ext: string) => new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-([0-9a-f]{16})\\.${ext}$`);

/** 名稱是內容雜湊名，而且雜湊是這個檔的 SHA-256 前 16 碼 */
function checkHashName(name: string, stem: string, ext: string, file: string) {
  const m = HASH_NAME(stem, ext).exec(name);
  check(m, `名稱不是「${stem}-<16 碼>.${ext}」：${name}`);
  check(fileSha(file).startsWith(m[1]), `名稱裡的雜湊不是內容的 SHA-256：${name}`);
}

export const galleryScenarios: Record<GalleryScenarioId, ScenarioFn> = {
  async G1(ctx, ev, manual) {
    const desktop = desktopOf(ctx);
    // 1. importFromCache
    const file = extraImage(ctx, 'g1 手機.jpg', 'g1-phone', { side: 80, jpeg: true });
    const r = await importOnPhone(ctx, [{ local: file, name: 'g1 手機.jpg' }], 'G1 手機加的');
    const name = r.names[0];
    ev.push(`手機加入：${r.headline}；檔名 ${name}`);
    check(r.added === 1, `應該加入 1 張：added=${r.added} failed=${r.failed} ${r.failureCodes.join(',')}`);
    checkHashName(name, 'g1 手機', 'jpg', file);
    const content = await poolContent(ctx.phone, 'G1 手機加的');
    ev.push(`卡池內容：${J(content)}`);
    check(J(content) === J([galleryRef(name)]), '卡池應該指向 gallery\\<檔名>');
    const local = phoneGallery(ctx).get(name);
    check(local && local.sha256 === fileSha(file), `手機 files/gallery 沒有這張、或內容不同`);
    ev.push(`手機 files/gallery/${name}：${local.bytes} 位元組，SHA 和原檔相同`);
    // 2. 上傳：雲端 .e2ee 大小 = n + 44
    await galleryPass(ctx.phone);
    const size = await waitCloudFinal(ctx, name, local.bytes, ctx.phone);
    ev.push(`雲端 /LifeSync/gallery/${galleryCloudName(name)}.e2ee：${size} 位元組（${local.bytes} + 44）`);
    // 3. 電腦收到、顯示、SHA 相同
    await ctx.phone.syncNow();
    await syncAndPass(desktop);
    const ens = await galleryEnsure(desktop, name);
    check(ens?.ok, `電腦下載不到：${J(ens)}`);
    const d = desktopGallery(ctx).get(name);
    check(d && d.sha256 === local.sha256, '電腦的圖庫沒有這張、或 SHA 不同');
    const tiles = await waitPoolShown(desktop, 'G1 手機加的', 1, 60_000);
    ev.push(`電腦：圖庫有這張、SHA 相同，卡池顯示 ${tileText(tiles[0])}`);
    await leaveRewards(desktop);

    // 4. 真的相片挑選器點一次（uiautomator）
    const st = stateOf(ctx);
    const pickerFile = extraImage(ctx, 'g1-picker.png', 'g1-picker', { side: 90 });
    const remoteDir = '/sdcard/Pictures/LifeSyncE2E';
    st.sdcard.add(remoteDir);
    const remote = `${remoteDir}/g1-picker-${hex(3)}.png`;
    await ctx.adb.shell(`mkdir -p ${remoteDir}`);
    // 挑選器的照片說明是「Photo taken on Nov 25, 2026 9:36 AM」（手機的時區）；用手機自己的時間比，挑剛放進去的那張
    const pushedAt = Date.parse((await ctx.adb.shell('date "+%b %d, %Y %I:%M %p"')).trim());
    await ctx.adb.run(['push', pickerFile, remote]);
    // adb push 進去的檔案在相簿資料庫裡是「還沒完成（is_pending=1）」，挑選器不會列出；要請系統掃描一次
    const fullPath = remote.replace('/sdcard', '/storage/emulated/0');
    await waitFor('相簿（MediaStore）收錄測試圖片', async () => {
      await ctx.adb.shell(`am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d 'file://${fullPath}'`, { allowFail: true });
      const rows = await ctx.adb.shell('content query --uri content://media/external/images/media --projection _data:is_pending', { allowFail: true });
      return rows.split('\n').some((l) => l.includes(`_data=${fullPath},`) && l.includes('is_pending=0'));
    }, { timeoutMs: 30_000, intervalMs: 2_000 });
    const openPicker = () => ctx.phone.eval<string>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelectorAll('nav button')[2].click(); await wait(500);
      const hall = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '抽卡大廳'); if (hall) hall.click(); await wait(300);
      const cfg = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '卡池設定'); if (cfg) cfg.click(); await wait(600);
      const input = document.querySelector('input[aria-label="卡池名稱"]');
      if (!input) return 'no input';
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'G1 相片挑選器');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(300);
      const b = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('從相簿選圖片'));
      if (!b) return 'no button';
      b.click();
      return 'ok';
    })()`);
    try {
      // 挑選器有自己的照片清單，剛放進去的可能要等一下才出現；沒出現就關掉重開
      let photo: UiNode | null = null;
      for (let attempt = 1; attempt <= 3 && !photo; attempt++) {
        const clicked = await openPicker();
        check(clicked === 'ok', `點不到「從相簿選圖片」：${clicked}`);
        photo = await waitFor('相片挑選器出現剛放進去的照片', async () => {
          const photos = (await uiNodes(ctx)).filter((n) => /^Photo taken on /i.test(n.desc));
          return photos.find((n) => Date.parse(n.desc.replace(/^Photo taken on /i, '')) >= pushedAt) ?? null;
        }, { timeoutMs: 15_000, intervalMs: 1_000 }).catch(async () => {
          await ctx.app.key('KEYCODE_BACK');
          await sleep(3_000);
          return null;
        });
      }
      check(photo, '相片挑選器裡一直沒有剛放進去的照片');
      ev.push(`相片挑選器裡點「${photo.desc}」`);
      await tap(ctx, photo);
      const done = await waitNode(ctx, '相片挑選器的「Done／Add」', (n) => /^(done|add|完成|新增)$/i.test(n.text.trim()));
      await tap(ctx, done);
    } catch (e) {
      const shot = await screenshot(ctx, 'photo-picker');
      await ctx.app.key('KEYCODE_BACK').catch(() => {});
      throw new Error(`${messageOf(e)}（截圖：${shot}）`);
    }
    const picked = await waitFor('相片挑選器選的圖加進卡池', () => poolContent(ctx.phone, 'G1 相片挑選器'), { timeoutMs: 60_000 });
    check(picked.length === 1, `挑選器的卡池應該有 1 張：${J(picked)}`);
    const pickedName = picked[0].replace(/^gallery\\/, '');
    const m = /^(.+)-([0-9a-f]{16})\.png$/.exec(pickedName);
    check(m && fileSha(pickerFile).startsWith(m[2]), `挑選器加的名稱不是內容雜湊名：${pickedName}`);
    ev.push(`相片挑選器（uiautomator）：加入 ${pickedName}（原檔名部分是「${m[1]}」：系統挑選器不給原檔名時用媒體編號）`);
    await galleryPass(ctx.phone);
    await waitCloudFinal(ctx, pickedName, fs.statSync(pickerFile).size, ctx.phone);
    ev.push('挑選器加的也上傳了（雲端大小 n + 44）');
    await leaveRewards(ctx.phone);
    manual.push('小米 14 的相片挑選器可能是 MIUI 自己的畫面：要在真手機點一次「從相簿選圖片」，確認選得到、卡池有圖、檔名是「<名稱>-<16 碼>.<副檔名>」');
  },

  async G2(ctx, ev) {
    const desktop = desktopOf(ctx);
    const dir = path.join(stateOf(ctx).imagesDir, 'basic');
    const added = await desktopAddImages(desktop, { scanDir: dir, poolName: 'G2 電腦資料夾' });
    ev.push(`電腦掃資料夾（scanFolder → syncImages）：${added.names.join('、')}`);
    check(added.names.length === 3, '應該加入 3 張');
    for (const n of added.names) {
      const m = /^(photo-\d)-([0-9a-f]{16})\.(jpg|png)$/.exec(n);
      check(m, `不是內容雜湊名：${n}`);
      checkHashName(n, m[1], m[3], path.join(dir, `${m[1]}.${m[3]}`));
    }
    await syncAndPass(desktop);
    for (const n of added.names) await waitCloudFinal(ctx, n, fs.statSync(path.join(ctx.sandboxDir!, 'gallery', n)).size, desktop);
    ev.push('三張都上傳了（雲端大小 n + 44）');
    await ctx.phone.syncNow();
    const before = phoneGallery(ctx);
    const notYet = added.names.filter((n) => !before.has(n));
    ev.push(`手機同步資料後還沒下載的：${notYet.length} 張（要顯示時才下載）`);
    check(notYet.length === 3, '手機不該先下載（D8：要顯示時才下載）');
    const tiles = await waitPoolShown(ctx.phone, 'G2 電腦資料夾', 3);
    ev.push(`手機展開卡池：${tiles.map(tileText).join('、')}`);
    const after = phoneGallery(ctx);
    const desk = desktopGallery(ctx);
    check(added.names.every((n) => after.get(n)?.sha256 === desk.get(n)?.sha256), '手機下載的和電腦的 SHA 不同');
    ev.push('手機下載的三張 SHA 和電腦相同');
    await leaveRewards(ctx.phone);
  },

  async G3(ctx, ev) {
    const desktop = desktopOf(ctx);
    const a = testImage(ctx, 'same-name/a/same.png');
    const b = testImage(ctx, 'same-name/b/same.png');
    const p = await importOnPhone(ctx, [{ local: a, name: 'same.png' }], 'G3 手機同名');
    const d = await desktopAddImages(desktop, { files: [b], poolName: 'G3 電腦同名' });
    const [pn, dn] = [p.names[0], d.names[0]];
    ev.push(`手機：${pn}；電腦：${dn}`);
    checkHashName(pn, 'same', 'png', a);
    checkHashName(dn, 'same', 'png', b);
    check(pn !== dn, '兩張內容不同，名稱應該不同');
    await syncAll(ctx);
    await waitCloudFinal(ctx, pn, fs.statSync(a).size, ctx.phone);
    await waitCloudFinal(ctx, dn, fs.statSync(b).size, desktop);
    await syncAll(ctx);
    for (const page of [ctx.phone, desktop]) {
      const t1 = await waitPoolShown(page, 'G3 手機同名', 1);
      const t2 = await waitPoolShown(page, 'G3 電腦同名', 1);
      ev.push(`${page.name}：兩個卡池都顯示（${tileText(t1[0])}、${tileText(t2[0])}）`);
      await leaveRewards(page);
    }
    const pg = phoneGallery(ctx);
    const dg = desktopGallery(ctx);
    check([pn, dn].every((n) => pg.get(n) && pg.get(n)?.sha256 === dg.get(n)?.sha256), '兩邊的圖庫應該都有這兩張、SHA 相同');
    ev.push('兩邊圖庫都有兩張、SHA 相同');
  },

  async G4(ctx, ev) {
    const desktop = desktopOf(ctx);
    const TMP_PUT = /^\/LifeSync\/gallery\/.+\.tmp$/;
    const leftovers = (name: string) => [...cloudGallery(ctx).keys()].filter((k) => k.startsWith(`${galleryCloudName(name)}.e2ee.`) && k.endsWith('.tmp'));
    try {
      // a. 電腦：PUT 暫存檔傳到一半斷線
      const fa = extraImage(ctx, 'g4-a.png', 'g4-a', { side: 160 });
      const cutA = ctx.mock!.faults.add({ method: 'PUT', path: TMP_PUT, times: 1, action: { type: 'cut', afterBytes: 8192 } });
      const [na] = (await desktopAddImages(desktop, { files: [fa], poolName: 'G4 斷線（電腦）' })).names;
      await desktop.syncNow();
      const s1 = await galleryPass(desktop);
      ev.push(`電腦：斷線 ${cutA.fired} 次後：雲端正式檔 ${cloudSizeOf(ctx, na) ?? '沒有'}，狀態 ${s1?.state} ${s1?.lastError?.code ?? ''}`);
      check(cutA.fired === 1, '斷線的故障沒有觸發');
      check(cloudSizeOf(ctx, na) === null, '斷線後不該有正式檔');
      await galleryPass(desktop);
      await waitCloudFinal(ctx, na, fs.statSync(fa).size, desktop);
      check(leftovers(na).length === 0, `暫存檔沒清掉：${leftovers(na).join(',')}`);
      ev.push(`電腦：下一輪補完（${cloudSizeOf(ctx, na)} 位元組），沒有留下暫存檔`);

      // b. 手機：同樣斷線
      const fb = extraImage(ctx, 'g4-b.png', 'g4-b', { side: 160 });
      const cutB = ctx.mock!.faults.add({ method: 'PUT', path: TMP_PUT, times: 1, action: { type: 'cut', afterBytes: 8192 } });
      const [nb] = (await importOnPhone(ctx, [{ local: fb, name: 'g4-b.png' }], 'G4 斷線（手機）')).names;
      await waitFor('手機那次上傳被切斷', async () => cutB.fired >= 1 || (await galleryPass(ctx.phone), cutB.fired >= 1), { timeoutMs: 60_000, intervalMs: 2_000 });
      const s2 = await galleryStatus(ctx.phone);
      const finalB = cloudSizeOf(ctx, nb);
      ev.push(`手機：斷線後：雲端正式檔 ${finalB ?? '沒有'}，狀態 ${s2?.state} ${s2?.lastError?.code ?? ''}`);
      if (finalB !== null) {
        // 手機的連線元件（OkHttp）遇到連線被切斷會自己重送一次同一個請求；只要正式檔是完整的、而且是在暫存檔重送之後才搬過去就沒問題
        const tempPrefix = `/LifeSync/gallery/${galleryCloudName(nb)}.e2ee.`;
        const tempPuts = ctx.davLog.filter((r) => r.method === 'PUT' && r.path.startsWith(tempPrefix) && r.path.endsWith('.tmp'));
        const okPut = tempPuts.find((r) => typeof r.status === 'number' && r.status >= 200 && r.status < 300);
        ev.push(`手機：連線元件自動重送暫存檔 PUT（成功的那次 ${okPut?.status ?? '沒有'}），正式檔 ${finalB} 位元組`);
        check(okPut && finalB === fs.statSync(fb).size + ENCRYPTED_OVERHEAD_BYTES, '正式檔出現了，但不是在暫存檔重送完整之後');
      }
      await waitCloudFinal(ctx, nb, fs.statSync(fb).size, ctx.phone);
      check(leftovers(nb).length === 0, `暫存檔沒清掉：${leftovers(nb).join(',')}`);
      ev.push(`手機：下一輪補完（${cloudSizeOf(ctx, nb)} 位元組），沒有留下暫存檔`);

      // c. 暫存檔傳完、MOVE 失敗：雲端「只有暫存檔」，下一輪換成正式檔
      const fc = extraImage(ctx, 'g4-c.png', 'g4-c', { side: 120 });
      const move500 = ctx.mock!.faults.add({ method: 'MOVE', path: /^\/LifeSync\/gallery\//, times: 1, action: { type: 'status', status: 500 } });
      const tc = Date.now();
      const [nc] = (await desktopAddImages(desktop, { files: [fc], poolName: 'G4 只有暫存檔' })).names;
      await desktop.syncNow();
      await galleryPass(desktop);
      check(move500.fired === 1, 'MOVE 的故障沒有觸發');
      // 「立即同步」和這裡要的那一輪可能接著跑，MOVE 失敗後馬上就重試了；所以從請求紀錄看失敗當下雲端的樣子
      const seq = ctx.davLog.filter((r) => r.at >= tc && r.path.includes(nc));
      ev.push(`這張的請求：${seq.map((r) => `${r.method} ${r.path.replace(/^.*\//, '')} ${r.status}`).join('；')}`);
      const i500 = seq.findIndex((r) => r.method === 'MOVE' && r.status === 500);
      const after500 = seq.slice(i500 + 1);
      const iOk = after500.findIndex((r) => r.method === 'MOVE' && r.status === 201);
      if (iOk < 0) {
        // 還沒重試：現在雲端應該只有暫存檔
        const temps = leftovers(nc);
        ev.push(`MOVE 失敗後：正式檔 ${cloudSizeOf(ctx, nc) ?? '沒有'}，暫存檔 ${temps.length} 個`);
        check(cloudSizeOf(ctx, nc) === null && temps.length === 1, '應該只有暫存檔、沒有正式檔');
        await galleryPass(desktop);
      } else {
        const finalChecks = after500.slice(0, iOk).filter((r) => r.method === 'PROPFIND' && r.path.endsWith(`${galleryCloudName(nc)}.e2ee`));
        ev.push(`MOVE 失敗後、重試搬成正式檔之前，查正式檔：${finalChecks.map((r) => r.status).join('、') || '沒查'}`);
        check(finalChecks.length > 0 && finalChecks.every((r) => r.status === 404), 'MOVE 失敗後到重試之前，雲端不該有正式檔');
      }
      await waitCloudFinal(ctx, nc, fs.statSync(fc).size, desktop);
      check(leftovers(nc).length === 0, '下一輪之後暫存檔應該不見了');
      ev.push(`下一輪：換成正式檔（${cloudSizeOf(ctx, nc)} 位元組），暫存檔不見了`);

      // d. --no-copy-move：直接 PUT 正式檔，傳到一半斷線
      await restartMock(ctx, { allowCopyMove: false });
      const fd = extraImage(ctx, 'g4-d.png', 'g4-d', { side: 160 });
      const cutD = ctx.mock!.faults.add({ method: 'PUT', path: /^\/LifeSync\/gallery\/[^/]+\.e2ee$/, times: 1, action: { type: 'cut', afterBytes: 8192 } });
      const [nd] = (await desktopAddImages(desktop, { files: [fd], poolName: 'G4 不支援 MOVE' })).names;
      await desktop.syncNow();
      await galleryPass(desktop);
      await galleryPass(desktop);
      ev.push(`--no-copy-move：斷線 ${cutD.fired} 次；正式檔 ${cloudSizeOf(ctx, nd) ?? '沒有'}`);
      await waitCloudFinal(ctx, nd, fs.statSync(fd).size, desktop);
      check(cutD.fired === 1, '直接 PUT 正式檔的斷線沒有觸發');
      check(leftovers(nd).length === 0, `暫存檔沒清掉：${leftovers(nd).join(',')}`);
      ev.push(`--no-copy-move：補完（${cloudSizeOf(ctx, nd)} 位元組），沒有暫存檔`);
    } finally {
      await restartMock(ctx, {});
    }
  },

  async G5(ctx, ev) {
    const desktop = desktopOf(ctx);
    const f = extraImage(ctx, 'g5.png', 'g5', { side: 100 });
    const [name] = (await desktopAddImages(desktop, { files: [f], poolName: 'G5 離線' })).names;
    await syncAndPass(desktop);
    await waitCloudFinal(ctx, name, fs.statSync(f).size, desktop);
    await ctx.phone.syncNow();
    // 手機先做完一輪圖庫同步（雲端清單裡有這張），再斷網：這才是「知道雲端有、但現在連不上」。
    // 清單是 5 秒內剛列的、裡面又還沒有這張時，斷網後會顯示「雲端上還沒有」（見報告）
    await galleryPass(ctx.phone);
    await ctx.mock!.close();
    ctx.mock = null;
    try {
      let last = '';
      const tiles = await waitFor('手機顯示「連上網路後會自動下載」', async () => {
        const t = await poolTiles(ctx.phone, 'G5 離線');
        last = t.map(tileText).join('、') || '（沒有格子）';
        return t[0]?.kind === 'text' && t[0].text === '連上網路後會自動下載' ? t : null;
      }, { timeoutMs: 60_000, intervalMs: 2_000 }).catch((e: unknown) => {
        throw new Error(`${messageOf(e)}；最後看到：${last}`);
      });
      ev.push(`假雲端停掉：手機的格子 ${tileText(tiles[0])}`);
    } finally {
      ctx.mock = await startMock(ctx, ctx.mockRoot);
    }
    const t0 = Date.now();
    await ctx.phone.syncNow();
    const shown = await waitPoolShown(ctx.phone, 'G5 離線', 1, 90_000);
    ev.push(`假雲端開回來、手機同步一次後 ${((Date.now() - t0) / 1000).toFixed(1)} 秒：${tileText(shown[0])}`);
    await leaveRewards(ctx.phone);
  },

  async G6(ctx, ev) {
    const desktop = desktopOf(ctx);
    await leaveRewards(ctx.phone);
    // 準備：電腦加 4 張，手機只同步資料、不顯示
    const files = [1, 2, 3, 4].map((i) => extraImage(ctx, `g6-${i}.png`, `g6-${i}`, { side: 200 }));
    const added = await desktopAddImages(desktop, { files, poolName: 'G6 下載全部' });
    await syncAndPass(desktop);
    for (const [i, n] of added.names.entries()) await waitCloudFinal(ctx, n, fs.statSync(files[i]).size, desktop);
    await ctx.phone.syncNow();
    // 「本機缺幾張」是圖庫同步那一輪算的：資料同步完再跑一輪才會算到這 4 張
    await galleryPass(ctx.phone);
    const before = await waitFor('手機算出缺這 4 張', async () => {
      const s = await galleryStatus(ctx.phone);
      return (s?.missingLocal ?? 0) >= 4 ? s : null;
    }, { timeoutMs: 30_000, intervalMs: 1_000 }).catch(() => galleryStatus(ctx.phone));
    ev.push(`手機還沒有的：${before?.missingLocal} 張`);
    check((before?.missingLocal ?? 0) >= 4, '手機應該至少缺這 4 張');

    const initial = await defaultNetwork(ctx);
    const wifiInitiallyOn = (await ctx.adb.shell('settings get global wifi_on', { allowFail: true })).trim() !== '0';
    ev.push(`原本的網路：${initial.transport}，${initial.unmetered ? '不計流量' : '計量'}；Wi-Fi ${wifiInitiallyOn ? '開' : '關'}`);
    check(initial.transport === 'WIFI' && initial.unmetered, '模擬器原本應該是不計流量的 Wi-Fi');
    const restoreNet = async () => {
      await ctx.adb.shell('cmd netpolicy set metered-network AndroidWifi false', { allowFail: true });
      if (wifiInitiallyOn) await ctx.adb.shell('svc wifi enable', { allowFail: true });
    };
    const removeRestore = ctx.cleanup.add('Wi-Fi、計量設定改回原本的樣子', restoreNet);
    const slowMetered = ctx.mock!.faults.add({ method: 'GET', path: /^\/LifeSync\/gallery\/[^/]+\.e2ee$/, action: { type: 'delay', ms: 2_500 } });
    try {
      // 1. Wi-Fi 設成計量（App 看到的和行動數據一樣）→ 「下載全部圖片」照樣開始下載，不拒絕、不暫停
      // 這個指令在 API 36 模擬器上設成功了也回 255，所以不看結束碼，改看下面網路真的變成計量
      await ctx.adb.shell('cmd netpolicy set metered-network AndroidWifi true', { allowFail: true });
      await waitNetwork(ctx, 'Wi-Fi 變成計量', (n) => n.transport === 'WIFI' && !n.unmetered);
      void ctx.phone.eval(`${HOOK}.galleryDownloadAll()`, 600_000).catch(() => {});
      const running = await waitFor('計量的網路下載全部也開始跑', async () => {
        const s = await galleryStatus(ctx.phone);
        return s?.downloadAll?.state === 'running' ? s : null;
      }, { timeoutMs: 60_000, intervalMs: 500 });
      ev.push(`Wi-Fi 設成計量：下載全部 → ${running.downloadAll?.state}/${running.downloadAll?.reason}，剩 ${running.downloadAll?.remaining} 張`);
      check(running.downloadAll?.state === 'running' && running.downloadAll.reason === null, '計量的網路也應該照常下載（不拒絕、不暫停）');
      await ctx.phone.eval(`${HOOK}.galleryStopDownloadAll()`, 120_000);
      await waitFor('下載全部停下來', async () => {
        const s = await galleryStatus(ctx.phone);
        return s?.downloadAll?.state !== 'running' ? s : null;
      }, { timeoutMs: 60_000, intervalMs: 500 });
      await ctx.adb.shell('cmd netpolicy set metered-network AndroidWifi false', { allowFail: true });
      await waitNetwork(ctx, 'Wi-Fi 回到不計流量', (n) => n.transport === 'WIFI' && n.unmetered);
    } finally {
      slowMetered.remove();
      await restoreNet();
      removeRestore();
    }
    // 2. 一般的 Wi-Fi：有進度；下載途中強制停止，重開後接著下載（接著上面那一輪，已經下載好的不再下載）
    const slow = ctx.mock!.faults.add({ method: 'GET', path: /^\/LifeSync\/gallery\/[^/]+\.e2ee$/, action: { type: 'delay', ms: 2_500 } });
    try {
      const startedAt = Date.now();
      const missingAtStart = (await galleryStatus(ctx.phone))?.missingLocal ?? 0;
      void ctx.phone.eval(`${HOOK}.galleryDownloadAll()`, 600_000).catch(() => {});
      const progress: number[] = [];
      await waitFor('下載全部有進度（剩下的變少）', async () => {
        const s = await galleryStatus(ctx.phone);
        const rem = s?.downloadAll?.remaining;
        if (typeof rem === 'number' && (progress.length === 0 || progress[progress.length - 1] !== rem)) progress.push(rem);
        return s?.downloadAll?.state === 'running' && typeof rem === 'number' && rem < missingAtStart && rem > 0 ? s : null;
      }, { timeoutMs: 120_000, intervalMs: 500 });
      ev.push(`Wi-Fi：下載全部進行中，剩下的張數 ${progress.join(' → ')}`);
      const gotBefore = ctx.davLog.filter((r) => r.at >= startedAt && r.method === 'GET' && r.status === 200 && inNewGallery(r.path)).map((r) => r.path);
      await ctx.app.forceStop();
      ev.push(`強制停止（已經下載完的 GET ${gotBefore.length} 個）`);
      const restartedAt = Date.now();
      await relaunchPhone(ctx, { stop: false });
      const r3 = await ctx.phone.eval<GalleryStatusLite['downloadAll']>(`${HOOK}.galleryDownloadAll()`, 600_000);
      ev.push(`重開 App 再按一次：${r3?.state}，剩 ${r3?.remaining}`);
      check(r3?.state === 'done' && r3.remaining === 0, '重開後應該下載完');
      const again = ctx.davLog.filter((r) => r.at >= restartedAt && r.method === 'GET' && inNewGallery(r.path) && gotBefore.includes(r.path));
      ev.push(`重開後又下載了已經完成的：${again.length} 個`);
      check(again.length === 0, `已經下載完的不該重新下載：${again.map((r) => r.path).join(', ')}`);
      const g = phoneGallery(ctx);
      const desk = desktopGallery(ctx);
      check(added.names.every((n) => g.get(n)?.sha256 === desk.get(n)?.sha256), '這 4 張應該都下載好、SHA 和電腦相同');
      const temps = (await ctx.app.list('files/gallery')).filter((n) => /\.(tmp|part)$/i.test(n));
      check(temps.length === 0, `手機留下了暫存檔：${temps.join(',')}`);
      ev.push('4 張都在、SHA 相同，沒有留下暫存檔');
    } finally {
      slow.remove();
    }
  },

  async G7(ctx, ev) {
    const st = stateOf(ctx);
    const v = galleryLogViolations(ctx.davLog, st.legacyWindows);
    ev.push(`到目前為止：${logSummary(ctx.davLog)}`);
    ev.push(`不該有的請求：${v.length} 個${v.length ? `（${v.slice(0, 3).join('；')}）` : ''}（全部情境跑完會再看一次）`);
    check(v.length === 0, v.slice(0, 5).join('；'));
  },

  async G8(ctx, ev) {
    const desktop = desktopOf(ctx);
    const b = await sandboxB(ctx);
    // 1. 舊版：加兩張（原檔名）、上傳圖庫到根目錄 /gallery/
    const set1 = [extraImage(ctx, 'g8 舊圖 一.png', 'g8-1'), extraImage(ctx, 'g8-two.jpg', 'g8-2', { jpeg: true })];
    const added1 = await desktopAddImages(b.page, { files: set1, poolName: 'unused', apply: false });
    ev.push(`舊版沙盒加圖（保留原檔名）：${added1.names.join('、')}`);
    check(J(added1.names) === J(['g8 舊圖 一.png', 'g8-two.jpg']), '舊版應該保留原檔名');
    const up1 = await legacyUpload(ctx, b);
    ev.push(`舊版「上傳圖庫」：上傳 ${up1.uploaded}、略過 ${up1.skipped}`);
    let root = legacyRootHashes(ctx);
    check(added1.names.every((n) => root.has(`${n}.e2ee`)), '根目錄 /gallery/ 應該有這兩張');
    // 2. 主密碼不同 → 什麼都不複製
    let t = Date.now();
    const wrong = await copyLegacy(desktop, `wrong-${hex()}`);
    const wrongWrites = ctx.davLog.filter((r) => r.at >= t && ['PUT', 'COPY', 'MOVE', 'MKCOL', 'DELETE'].includes(r.method));
    ev.push(`主密碼不同：${legacyText(wrong)}；寫入的請求 ${wrongWrites.length} 個`);
    check(wrong.status === 'passwordMismatch' && wrong.copied === 0 && wrongWrites.length === 0, '主密碼不同時應該什麼都不寫');
    // 3. COPY
    t = Date.now();
    const copy = await copyLegacy(desktop);
    const copies = ctx.davLog.filter((r) => r.at >= t && r.method === 'COPY');
    ev.push(`複製：${legacyText(copy)}；COPY 請求 ${copies.length} 個（Overwrite ${[...new Set(copies.map((r) => r.overwrite))].join('/')}）`);
    check(copy.status === 'done' && copy.method === 'copy' && copy.failed === 0 && copy.copied >= 2, '應該用 COPY 複製成功');
    const cloud = cloudGallery(ctx);
    for (const n of added1.names) check(cloud.get(`${galleryCloudName(n)}.e2ee`) === fs.statSync(path.join(ctx.mock!.davDir, 'gallery', `${n}.e2ee`)).size, `新圖庫的 ${n} 大小和舊的不同`);
    check(sameMap(root, legacyRootHashes(ctx)), '複製之後根目錄 /gallery/ 有變動');
    ev.push(`新圖庫有 ${added1.names.map((n) => `${galleryCloudName(n)}.e2ee`).join('、')}，大小和舊的相同；根目錄一個位元組都沒變`);
    // 4. 再跑一次：不重複
    t = Date.now();
    const again = await copyLegacy(desktop);
    const againWrites = ctx.davLog.filter((r) => r.at >= t && ['PUT', 'COPY', 'MOVE'].includes(r.method));
    ev.push(`再跑一次：${legacyText(again)}；寫入的請求 ${againWrites.length} 個`);
    check(again.copied === 0 && again.already >= 2 && againWrites.length === 0, '再跑一次不該重複複製');
    // 5. 伺服器不支援 COPY → 備援做法
    const set2 = [extraImage(ctx, 'g8-three.png', 'g8-3')];
    await desktopAddImages(b.page, { files: set2, poolName: 'unused', apply: false });
    await legacyUpload(ctx, b);
    root = legacyRootHashes(ctx);
    try {
      await restartMock(ctx, { allowCopyMove: false });
      const fb = await copyLegacy(desktop);
      ev.push(`不支援 COPY 的雲端：${legacyText(fb)}`);
      check(fb.status === 'done' && fb.method === 'fallback' && fb.copied >= 1 && fb.failed === 0, '應該改用備援做法複製');
      check(cloudGallery(ctx).has(`${galleryCloudName('g8-three.png')}.e2ee`), '備援做法沒有放進新圖庫');
    } finally {
      await restartMock(ctx, {});
    }
    check(sameMap(root, legacyRootHashes(ctx)), '備援做法之後根目錄 /gallery/ 有變動');
    ev.push(`根目錄 /gallery/ 的 ${root.size} 個檔一個位元組都沒變`);
    // 6. 複製過來的手機下載得了（舊名稱）
    await addPool(desktop, 'G8 舊圖庫', added1.names.map(galleryRef));
    await desktop.syncNow();
    await ctx.phone.syncNow();
    const tiles = await waitPoolShown(ctx.phone, 'G8 舊圖庫', 2);
    const pg = phoneGallery(ctx);
    check(added1.names.every((n, i) => pg.get(n)?.sha256 === fileSha(set1[i])), '手機下載的舊圖和原檔 SHA 不同');
    ev.push(`手機顯示舊圖庫複製過來的圖：${tiles.map(tileText).join('、')}，SHA 和原檔相同`);
    await leaveRewards(ctx.phone);
  },

  async G9(ctx, ev) {
    const desktop = desktopOf(ctx);
    const t0 = Date.now();
    await addPool(desktop, 'G9 電腦路徑', ['C:\\Users\\Public\\Pictures\\只在電腦上.png', 'D:\\相片\\g9-只在電腦.jpg']);
    await desktop.syncNow();
    await ctx.phone.syncNow();
    const tiles = await waitFor('手機顯示「這張圖片只在電腦上」', async () => {
      const t = await poolTiles(ctx.phone, 'G9 電腦路徑');
      return t.length === 2 && t.every((x) => x.kind === 'text' && x.text === '這張圖片只在電腦上') ? t : null;
    }, { timeoutMs: 30_000, intervalMs: 1_500 });
    ev.push(`手機：${tiles.map(tileText).join('、')}`);
    await sleep(3_000);
    // 雲端上不會有這兩個檔名；只要有任何請求提到它們，就是把電腦路徑拿去雲端找了（其他圖片的背景下載不算）
    const asked = ctx.davLog.filter((r) => r.at >= t0 && /只在電腦/.test(r.path));
    check(asked.length === 0, `電腦路徑不該去雲端找：${asked.map((r) => `${r.method} ${r.path}`).join('、')}`);
    ev.push('假雲端沒有收到任何提到這兩個路徑的請求');
    await leaveRewards(ctx.phone);
  },

  async G10(ctx, ev) {
    const desktop = desktopOf(ctx);
    // 1. 新加的：手機加 odd/* 和 Cat.JPG，電腦加 cat.jpg 和同一張「貓咪 照片.png」
    const odd = ['貓咪 照片.png', 'a b c.png', '#1 第一張.png', '100%.png', '~tilde~.png'];
    const phoneFiles = [...odd.map((n) => ({ local: testImage(ctx, `odd/${n}`), name: n })), { local: testImage(ctx, 'case-a/Cat.JPG'), name: 'Cat.JPG' }];
    const p = await importOnPhone(ctx, phoneFiles, 'G10 手機怪檔名');
    ev.push(`手機加入：${p.names.join('、')}`);
    check(p.added === 6, `應該加入 6 張：${p.headline}`);
    const expectStem = ['貓咪 照片', 'a b c', '_1 第一張', '100_', '_tilde_', 'Cat'];
    p.names.forEach((n, i) => checkHashName(n, expectStem[i], i === 5 ? 'jpg' : 'png', phoneFiles[i].local));
    const d = await desktopAddImages(desktop, { files: [testImage(ctx, 'case-b/cat.jpg'), testImage(ctx, 'odd/貓咪 照片.png')], poolName: 'G10 電腦怪檔名' });
    ev.push(`電腦加入：${d.names.join('、')}`);
    checkHashName(d.names[0], 'cat', 'jpg', testImage(ctx, 'case-b/cat.jpg'));
    check(d.names[1] === p.names[0], '同一張圖兩邊的名稱應該一樣（內容雜湊）');
    check(d.names[0].toLowerCase() !== p.names[5].toLowerCase(), 'Cat.JPG 和 cat.jpg 內容不同，名稱不該只差大小寫');
    // 2. 舊圖庫的怪檔名（原檔名，雲端要跳脫 # % ~ 空白）
    const legacy = await ensureLegacyOdd(ctx, ev);
    const cloudNames = legacy.map((n) => `${galleryCloudName(n)}.e2ee`);
    const cloud = cloudGallery(ctx);
    ev.push(`舊圖庫複製到新圖庫的雲端檔名：${cloudNames.join('、')}`);
    check(cloudNames.every((n) => cloud.has(n)), '新圖庫的雲端檔名不對');
    await addPool(desktop, 'G10 舊名稱', legacy.map(galleryRef));
    await syncAll(ctx);
    for (const n of p.names) await waitCloudFinal(ctx, n, fs.statSync(phoneFiles[p.names.indexOf(n)].local).size, ctx.phone);
    await syncAll(ctx);
    // 3. 兩邊都顯示、SHA 相同
    for (const page of [ctx.phone, desktop]) {
      const a = await waitPoolShown(page, 'G10 手機怪檔名', 6);
      const b = await waitPoolShown(page, 'G10 電腦怪檔名', 2);
      const c = await waitPoolShown(page, 'G10 舊名稱', legacy.length);
      ev.push(`${page.name}：三個卡池 ${a.length + b.length + c.length} 張都顯示`);
      await leaveRewards(page);
    }
    const pg = phoneGallery(ctx);
    const dg = desktopGallery(ctx);
    const all = [...p.names, ...d.names, ...legacy];
    const bad = all.filter((n) => !pg.get(n) || pg.get(n)?.sha256 !== dg.get(n)?.sha256);
    check(bad.length === 0, `兩邊不一樣：${bad.join('、')}`);
    const orig = legacy.map((n, i) => (i < 5 ? testImage(ctx, `odd/${n}`) : testImage(ctx, 'case-a/Cat.JPG')));
    check(legacy.every((n, i) => pg.get(n)?.sha256 === fileSha(orig[i])), '舊名稱的圖下載後和原檔不同');
    ev.push(`兩邊圖庫 ${all.length} 張都有、SHA 相同（含舊名稱的 # % ~ 空白 中文，和原檔相同）`);
  },

  async G11(ctx, ev) {
    const { big40, big60 } = await ensureBigOnDesktop(ctx, ev);
    await ctx.phone.syncNow();
    const pid = await ctx.app.pid();
    const r40 = await galleryEnsure(ctx.phone, big40);
    ev.push(`手機要 40 MB 那張：${J(r40)}`);
    check(r40?.ok, '40 MB 應該下載得了');
    const g = phoneGallery(ctx).get(big40);
    check(g && g.sha256 === fileSha(testImage(ctx, 'big/big-40mb.png')), '40 MB 下載後 SHA 不同');
    const r60 = await galleryEnsure(ctx.phone, big60);
    ev.push(`手機要 60 MB 那張：${J(r60)}`);
    check(r60 && !r60.ok && r60.reason === 'tooLarge', '60 MB 應該是 tooLarge');
    const pid2 = await ctx.app.pid();
    check(pid !== null && pid === pid2, `App 的程序換了（當掉過？）${pid} → ${pid2}`);
    const tiles = await waitFor('手機卡池：40 MB 顯示、60 MB 寫太大', async () => {
      const t = await poolTiles(ctx.phone, 'G11 大圖');
      return tileOk(t[0]) && t[1]?.kind === 'text' && t[1].text === '這張圖片太大，這台開不了' ? t : null;
    }, { timeoutMs: 120_000, intervalMs: 2_000 });
    ev.push(`手機卡池：${tiles.map(tileText).join('、')}；App 沒當掉（pid ${pid2}）`);
    await leaveRewards(ctx.phone);
    // 手機從相簿加 40 MB：超過 32 MB 的上限
    const r = await ctx.phone.eval<ImportResult>(`${HOOK}.importFromCache(${J([await pushToPhoneCache(ctx, testImage(ctx, 'big/big-40mb.png'), 'big-40mb.png')])}, { poolName: 'G11 手機大圖' })`, 300_000);
    ev.push(`手機加 40 MB：${r.ok ? `${r.headline}（${r.failureCodes.join(',')}）` : `${r.code}`}`);
    check(r.ok && r.added === 0 && r.failureCodes.includes('TOO_LARGE'), '手機加 40 MB 應該是 TOO_LARGE');
    await ctx.adb.shell(`run-as ${TEST_APP_ID} rm -rf cache/e2e`, { allowFail: true });
  },

  async Z1(ctx, ev, manual) {
    const desktop = desktopOf(ctx);
    const st = stateOf(ctx);
    await syncAll(ctx);
    const name = `z1-desktop-${stamp()}.zip`;
    const zip = await desktopExportZip(ctx, name);
    const images = await zipImages(zip);
    ev.push(`電腦匯出 ${name}：${(fs.statSync(zip).size / 1048576).toFixed(1)} MB，${images.size} 張圖`);
    st.desktopZip = { local: zip, name, sdcard: await pushZipToPhone(ctx, zip, name) };
    // 匯出之後手機加一筆，還原後應該不見（兩台一起回到備份的內容）
    await ctx.phone.apply(`(d) => ({ ...d, notes: [{ id: 'e2e-z1-after', title: 'Z1 匯出後加的', content: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, ...d.notes] })`);
    await ctx.phone.syncNow();
    const msg = await phoneRestoreZip(ctx, name);
    ev.push(`手機還原：${(msg ?? '(沒有訊息)').split('\n')[0]}`);
    check(msg?.startsWith('完整備份還原成功'), `手機還原失敗：${msg}`);
    check(!(await ctx.phone.noteTitles())?.includes('Z1 匯出後加的'), '還原後手機的資料應該是備份的內容');
    const missing = missingFrom(phoneGallery(ctx), images);
    check(missing.length === 0, `手機圖庫少了 zip 裡的：${missing.slice(0, 5).join('、')}`);
    ev.push(`手機圖庫有 zip 裡的 ${images.size} 張（SHA 相同）`);
    const report = await compareAll(ctx);
    ev.push(report.ok ? `sync-compare：identical；圖庫（資料用到的）${report.gallery?.same} 張相同` : `sync-compare：${report.problems.join('; ')}`);
    check(report.ok, `兩邊不一樣：${report.problems.join('; ')}`);
    check(!(await desktop.noteTitles())?.includes('Z1 匯出後加的'), '電腦也應該回到備份的內容');
    manual.push('電腦真正的「匯出完整備份」存檔視窗（C15）：在真的視窗按一次，確認預設檔名 LifeSync_Backup_<日期>_<時間>.zip、存得出來、取消時什麼都沒寫');
  },

  async Z2(ctx, ev, manual) {
    const desktop = desktopOf(ctx);
    await syncAll(ctx);
    const out = await phoneExportZip(ctx, `z2-phone-${stamp()}.zip`, zipDialogDirOf(ctx.sandboxDir!));
    const images = await zipImages(out.local);
    ev.push(`手機匯出 ${out.result.ok ? out.result.fileName : ''}：${(fs.statSync(out.local).size / 1048576).toFixed(1)} MB，${images.size} 張圖；adb pull 到電腦`);
    await desktop.apply(`(d) => ({ ...d, notes: [{ id: 'e2e-z2-after', title: 'Z2 匯出後加的', content: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, ...d.notes] })`);
    await desktop.syncNow();
    const msg = await desktopRestoreZip(ctx, path.basename(out.local));
    ev.push(`電腦還原：${(msg ?? '(沒有訊息)').split('\n')[0]}`);
    check(msg?.startsWith('完整備份還原成功'), `電腦還原失敗：${msg}`);
    check(!(await desktop.noteTitles())?.includes('Z2 匯出後加的'), '還原後電腦的資料應該是備份的內容');
    const missing = missingFrom(desktopGallery(ctx), images);
    check(missing.length === 0, `電腦圖庫少了 zip 裡的：${missing.slice(0, 5).join('、')}`);
    const report = await compareAll(ctx);
    ev.push(report.ok ? `sync-compare：identical；圖庫（資料用到的）${report.gallery?.same} 張相同` : `sync-compare：${report.problems.join('; ')}`);
    check(report.ok, `兩邊不一樣：${report.problems.join('; ')}`);
    manual.push('電腦真正的「還原完整備份」開檔視窗（C15）：在真的視窗選一次手機匯出的 zip，確認還原成功、取消時什麼都沒變');
  },

  async Z3(ctx, ev) {
    const desktop = desktopOf(ctx);
    const st = stateOf(ctx);
    if (!st.desktopZip) throw new Skip('沒有 Z1 匯出的 zip（Z1 沒跑或失敗）');
    const zipName = st.desktopZip.name;
    // 電腦用的 zip 放在 zip-dialog 裡（Z1 就是存在那裡）
    const dBefore = await contentSnapshot(desktop);
    const pBefore = await contentSnapshot(ctx.phone);
    const dg = listingSnapshot(desktopGallery(ctx));
    const pg = listingSnapshot(phoneGallery(ctx));
    await ctx.mock!.close();
    ctx.mock = null;
    try {
      const dm = await desktopRestoreZip(ctx, zipName);
      ev.push(`假雲端停掉，電腦還原：${dm}`);
      check(dm === RESTORE_NEEDS_SYNC_MESSAGE, '電腦應該說要先同步（RESTORE_NEEDS_SYNC）');
      const pm = await phoneRestoreZip(ctx, zipName);
      ev.push(`假雲端停掉，手機還原：${pm}`);
      check(pm === RESTORE_NEEDS_SYNC_MESSAGE, '手機應該說要先同步（RESTORE_NEEDS_SYNC）');
    } finally {
      ctx.mock = await startMock(ctx, ctx.mockRoot);
    }
    check((await contentSnapshot(desktop)) === dBefore && listingSnapshot(desktopGallery(ctx)) === dg, '電腦的資料或圖庫變了');
    check((await contentSnapshot(ctx.phone)) === pBefore && listingSnapshot(phoneGallery(ctx)) === pg, '手機的資料或圖庫變了');
    ev.push('兩邊的資料、圖庫都沒變');
  },

  async Z4(ctx, ev) {
    const desktop = desktopOf(ctx);
    const b = await sandboxB(ctx);
    await syncAll(ctx);
    // 準備以前的資料夾備份：舊版沙盒 B 匯出（資料用電腦 A 現在的），圖庫裡放一張和 A 同名、內容不同的
    const dg = desktopGallery(ctx);
    const conflict = [...dg.keys()].find((n) => /^photo-2-[0-9a-f]{16}\.png$/.test(n)) ?? [...dg.keys()][0];
    check(conflict, '電腦的圖庫是空的，做不出同名衝突');
    const bGallery = path.join(b.dir, 'gallery');
    fs.mkdirSync(bGallery, { recursive: true });
    fs.writeFileSync(path.join(bGallery, conflict), pngBytes({ width: 50, height: 50, seed: 'z4-conflict', pattern: 'noise' }));
    const bOnly = extraImage(ctx, 'z4-only-in-backup.png', 'z4-only');
    fs.copyFileSync(bOnly, path.join(bGallery, 'z4-only-in-backup.png'));
    const data = await desktop.data<unknown>('(d) => d');
    const target = path.join(ctx.workDir, 'z4-folder-backups');
    fs.mkdirSync(target, { recursive: true });
    const exp = await b.page.eval<{ success: boolean; path: string | null; error?: string }>(`window.electronAPI.exportFullBackup(${J({ targetDir: target, data })})`, 600_000);
    check(exp.success && exp.path, `舊版匯出資料夾備份失敗：${exp.error}`);
    ctx.extras.z4Folder = exp.path;
    const folderConflictSha = fileSha(path.join(exp.path, 'gallery', conflict));
    ev.push(`舊版沙盒匯出資料夾備份：${path.basename(exp.path)}（gallery 裡 ${fs.readdirSync(path.join(exp.path, 'gallery')).length} 個檔，含同名衝突 ${conflict}）`);
    // 新同步打開（A）：不蓋掉、列出衝突
    const beforeSha = dg.get(conflict)!.sha256;
    const msg = await desktop.eval<string | null>(`${HOOK}.restoreFolderBackup(${J(exp.path)})`, 600_000);
    ev.push(`電腦（新同步打開）還原：${(msg ?? '').replace(/\n+/g, ' / ').slice(0, 300)}`);
    check(msg !== null && msg.startsWith('完整備份還原成功'), '還原應該成功');
    check(msg.includes(conflict), '訊息應該列出同名、內容不同的那張');
    const after = desktopGallery(ctx);
    check(after.get(conflict)?.sha256 === beforeSha, '新同步打開時同名的圖被蓋掉了');
    check(after.get('z4-only-in-backup.png')?.sha256 === fileSha(bOnly), '備份裡才有的圖應該放進圖庫');
    ev.push(`電腦的 ${conflict} 沒被蓋掉；備份裡才有的 z4-only-in-backup.png 放進來了`);
    // 新同步沒打開（B，舊版）：照舊蓋掉
    fs.writeFileSync(path.join(bGallery, conflict), pngBytes({ width: 30, height: 30, seed: 'z4-local-b', pattern: 'noise' }));
    const imp = await b.page.eval<{ success: boolean; error?: string; gallery?: { copied: number; failed: number; conflicts?: string[] } }>(`window.electronAPI.importFullBackup(${J(exp.path)})`, 600_000);
    ev.push(`舊版還原：success=${imp.success} copied=${imp.gallery?.copied} conflicts=${imp.gallery?.conflicts === undefined ? '（沒有這個欄位）' : J(imp.gallery.conflicts)}`);
    check(imp.success && imp.gallery && imp.gallery.conflicts === undefined, '舊版還原應該成功、而且不列衝突');
    check(fileSha(path.join(bGallery, conflict)) === folderConflictSha, '舊版應該照舊蓋掉同名的圖');
    ev.push('舊版：同名的圖照舊被蓋成備份裡的');
    await syncAll(ctx);
  },

  async Z5(ctx, ev, manual) {
    const desktop = desktopOf(ctx);
    const big = await ensureBigOnDesktop(ctx, ev);
    // 手機也要有夠大的圖，匯出才不會在取消之前就做完
    await ctx.phone.syncNow();
    let got40 = await galleryEnsure(ctx.phone, big.big40);
    for (let i = 0; i < 2 && got40?.ok === false && got40.reason === 'offline'; i++) {
      await sleep(5_000);
      got40 = await galleryEnsure(ctx.phone, big.big40);
    }
    check(got40?.ok, `手機下載不到 40 MB 那張：${J(got40)}`);
    const dir = zipDialogDirOf(ctx.sandboxDir!);
    const beforeFiles = new Set(fs.readdirSync(dir));
    answerDialog(ctx, { save: 'z5-cancel.zip' });
    const r = await desktop.eval<ExportResult & { sawProgress?: boolean }>(`(async () => {
      const api = window.electronAPI;
      let cancelled = false;
      const off = api.onBackupZipProgress((e) => { if (!cancelled && e && e.progress && e.progress.bytesDone > 0) { cancelled = true; api.backupZipCancel(); } });
      try {
        const r = await api.backupZipExport({ requestId: 'e2e-z5-' + Date.now(), dataJson: JSON.stringify(${HOOK}.currentData()), suggestedName: 'z5-cancel.zip' });
        return { ...r, sawProgress: cancelled };
      } finally { off(); }
    })()`, 600_000);
    const leftovers = fs.readdirSync(dir).filter((n) => !beforeFiles.has(n));
    ev.push(`電腦匯出到一半按取消：${r.ok ? '做完了（來不及取消）' : r.code}；資料夾多了：${leftovers.join('、') || '沒有'}`);
    check(!r.ok && r.code === 'CANCELLED', '應該是 CANCELLED');
    check(leftovers.length === 0, `寫到一半的檔沒刪掉：${leftovers.join('、')}`);
    // 手機：系統存檔畫面按「儲存」，開始寫之後取消
    const pg = phoneGallery(ctx);
    const phoneBytes = [...pg.values()].reduce((s, v) => s + v.bytes, 0);
    ev.push(`手機圖庫 ${pg.size} 張、${(phoneBytes / 1048576).toFixed(1)} MB`);
    // 模擬器寫 40 MB 不到一秒，從電腦這邊看到檔案再取消來不及；改成在頁面裡收到第一個「有寫出位元組」的進度就取消
    // （和設定頁進度列的「取消」按鈕一樣是呼叫外掛的 cancel）。進度事件偶爾晚到、匯出已經做完：刪掉再試，最多 3 次
    let pr: ExportResult | null = null;
    let left: number | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const name = `z5-phone-${stamp()}-${attempt}.zip`;
      const remote = sdcardDownload(ctx, name);
      const out = await phoneExportAndCancel(ctx, name);
      pr = out.result;
      left = await sdcardSize(ctx, remote);
      ev.push(`第 ${attempt} 次：寫出 ${out.cancelledAt ?? '?'} 位元組時按取消 → ${pr.ok ? '做完了（來不及取消）' : pr.code}；下載資料夾裡 ${name}：${left === null ? '沒有（刪掉了）' : `${left} 位元組`}；進度事件（毫秒, 已寫, 全部）${J(out.events)}，取消（送出, 回覆, 外掛說有在跑）${J(out.cancelReply)}`);
      if (!pr.ok) break;
      await ctx.adb.shell(`rm -f '${remote}'`, { allowFail: true });
    }
    check(pr && !pr.ok && pr.code === 'CANCELLED', '手機應該是 CANCELLED');
    check(left === null, '手機寫到一半的 zip 應該刪掉');
    manual.push('電腦真正的視窗（C15）：匯出時在存檔視窗按「取消」→ 什麼都不寫；匯出途中按進度列的「取消」→ 選的位置沒有留下 .zip 或 .partial');
  },

  async Z6(ctx, ev) {
    const desktop = desktopOf(ctx);
    const st = stateOf(ctx);
    if (!st.desktopZip) throw new Skip('沒有 Z1 匯出的 zip（Z1 沒跑或失敗）');
    const src = fs.readFileSync(st.desktopZip.local);
    const dir = zipDialogDirOf(ctx.sandboxDir!);
    const truncated = 'z6-truncated.zip';
    fs.writeFileSync(path.join(dir, truncated), src.subarray(0, Math.floor(src.length * 0.6)));
    // 改資料：lifesync-data.json 壓縮後的內容改一個位元組（CRC 對不上）
    const edited = Buffer.from(src);
    const nameAt = edited.indexOf(Buffer.from('lifesync-data.json'));
    const header = edited.lastIndexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), nameAt);
    check(header >= 0 && nameAt - header === 30, '找不到 lifesync-data.json 的本地檔頭');
    const dataAt = header + 30 + edited.readUInt16LE(header + 26) + edited.readUInt16LE(header + 28);
    edited[dataAt + 8] ^= 0xff;
    const editedName = 'z6-edited.zip';
    fs.writeFileSync(path.join(dir, editedName), edited);
    const dBefore = await contentSnapshot(desktop);
    const pBefore = await contentSnapshot(ctx.phone);
    const dg = listingSnapshot(desktopGallery(ctx));
    const pg = listingSnapshot(phoneGallery(ctx));
    for (const name of [truncated, editedName]) {
      const dm = await desktopRestoreZip(ctx, name);
      ev.push(`電腦還原 ${name}：${(dm ?? '').split('\n')[0]}`);
      check(dm?.startsWith('沒辦法還原這份備份'), `電腦應該拒絕 ${name}`);
      await pushZipToPhone(ctx, path.join(dir, name), name);
      const pm = await phoneRestoreZip(ctx, name);
      ev.push(`手機還原 ${name}：${(pm ?? '').split('\n')[0]}`);
      check(pm?.startsWith('沒辦法還原這份備份'), `手機應該拒絕 ${name}`);
    }
    check((await contentSnapshot(desktop)) === dBefore && listingSnapshot(desktopGallery(ctx)) === dg, '電腦的資料或圖庫變了');
    check((await contentSnapshot(ctx.phone)) === pBefore && listingSnapshot(phoneGallery(ctx)) === pg, '手機的資料或圖庫變了');
    ev.push('兩邊的資料、圖庫都沒變');
  },

  async Z7(ctx, ev, manual) {
    const desktop = desktopOf(ctx);
    const b = await sandboxB(ctx);
    // 舊版沙盒 B 做一份資料夾備份（資料用電腦 A 的；B 的圖庫是舊版原檔名，含中文、空白、#、%、~）。
    // 資料要用到這些圖，備份的 gallery 資料夾裡才會有
    const legacy = await ensureLegacyOdd(ctx, ev);
    await addPool(desktop, 'Z7 舊名稱', legacy.map(galleryRef));
    const data = await desktop.data<unknown>('(d) => d');
    const target = path.join(ctx.workDir, 'z7-folder-backups');
    fs.mkdirSync(target, { recursive: true });
    const exp = await b.page.eval<{ success: boolean; path: string | null; error?: string }>(`window.electronAPI.exportFullBackup(${J({ targetDir: target, data })})`, 600_000);
    check(exp.success && exp.path, `舊版匯出資料夾備份失敗：${exp.error}`);
    const folder = exp.path;
    const galleryFiles = fs.readdirSync(path.join(folder, 'gallery'));
    ev.push(`資料夾備份 ${path.basename(folder)}：gallery 裡 ${galleryFiles.length} 個檔（${galleryFiles.slice(0, 6).join('、')}…）`);
    check(legacy.every((n) => galleryFiles.includes(n)), `資料夾備份裡應該有舊名稱的圖：${legacy.filter((n) => !galleryFiles.includes(n)).join('、')}`);
    const zips: Array<{ label: string; file: string }> = [];
    // a. Windows 內建的 PowerShell 5.1（powershell.exe）：Compress-Archive 的項目名稱用反斜線（gallery\x.png）
    const compress = (exe: string, file: string) => spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -LiteralPath '${folder.replace(/'/g, "''")}' -DestinationPath '${file.replace(/'/g, "''")}'`], { encoding: 'utf-8' });
    const psZip = path.join(target, 'z7-compress-archive-ps51.zip');
    const ps = compress('powershell.exe', psZip);
    if (ps.status === 0 && fs.existsSync(psZip)) {
      zips.push({ label: 'Compress-Archive（Windows PowerShell 5.1，powershell.exe）', file: psZip });
      // 直接看項目名稱，不靠「5.1 就是反斜線」的假設
      ev.push(`PowerShell 5.1 的 zip 項目名稱${fs.readFileSync(psZip).includes(Buffer.from('gallery\\')) ? '用反斜線（gallery\\…）' : '沒有用反斜線（這台的 5.1 行為不同）'}`);
    } else ev.push(`PowerShell 5.1 的 Compress-Archive 做不出 zip：${(ps.stderr || '').trim().slice(0, 200)}`);
    // a2. PowerShell 7（pwsh，有裝才做）：項目名稱用 /
    const pwshZip = path.join(target, 'z7-compress-archive-pwsh7.zip');
    const pw = compress('pwsh', pwshZip);
    if (!pw.error && pw.status === 0 && fs.existsSync(pwshZip)) zips.push({ label: 'Compress-Archive（PowerShell 7，pwsh）', file: pwshZip });
    else ev.push(`這台沒有 PowerShell 7（pwsh），略過這一種：${(pw.error?.message ?? pw.stderr ?? '').trim().slice(0, 120)}`);
    // b. 檔案總管「傳送到 → 壓縮的資料夾」用的引擎（Shell.Application 的 CopyHere）
    const shellZip = path.join(target, 'z7-explorer.zip');
    const script = [
      `$zip = '${shellZip.replace(/'/g, "''")}'`,
      `[IO.File]::WriteAllBytes($zip, [byte[]](80,75,5,6 + (,0 * 18)))`,
      `$sh = New-Object -ComObject Shell.Application`,
      `$sh.NameSpace($zip).CopyHere('${folder.replace(/'/g, "''")}', 0x14)`,
      `$n = 0; $last = -1; while ($n -lt 120) { Start-Sleep -Milliseconds 500; $n++; try { $s = (Get-Item $zip).Length; $fs = [IO.File]::Open($zip, 'Open', 'Read', 'None'); $fs.Close(); if ($s -eq $last -and $s -gt 22) { break }; $last = $s } catch {} }`,
    ].join('; ');
    const sh = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { encoding: 'utf-8', timeout: 120_000 });
    if (fs.existsSync(shellZip) && fs.statSync(shellZip).size > 22) zips.push({ label: '檔案總管的壓縮（Shell.Application）', file: shellZip });
    else ev.push(`檔案總管的壓縮做不出 zip：${(sh.stderr || '').trim().slice(0, 200)}`);
    check(zips.some((z) => z.file === psZip), 'Windows PowerShell 5.1 的 Compress-Archive 做不出 zip（Z7 一定要測這一種）');
    const folderShas = new Map(galleryFiles.map((n) => [n, fileSha(path.join(folder, 'gallery', n))]));
    const failures: string[] = [];
    for (const z of zips) {
      const name = path.basename(z.file);
      await pushZipToPhone(ctx, z.file, name);
      const msg = await phoneRestoreZip(ctx, name);
      const first = (msg ?? '(沒有訊息)').split('\n')[0];
      // 手機已經有同名、內容不同的圖（Z4 故意做的衝突）會保留手機的，訊息裡用「・檔名」列出；這些不算缺
      const conflicts = new Set((msg ?? '').split('\n').filter((l) => l.startsWith('・')).map((l) => l.slice(1).trim()));
      const missing = missingFrom(phoneGallery(ctx), folderShas).filter((n) => !conflicts.has(n));
      ev.push(`${z.label}：手機還原「${first}」；資料夾裡的圖手機缺 ${missing.length} 張${missing.length ? `（${missing.slice(0, 4).join('、')}）` : ''}${conflicts.size ? `；同名不同內容、保留手機的：${[...conflicts].join('、')}` : ''}`);
      if (!msg?.startsWith('完整備份還原成功') || missing.length) failures.push(`${z.label}：${msg?.replace(/\n+/g, ' / ').slice(0, 200)}`);
    }
    await syncAll(ctx);
    check(failures.length === 0, failures.join('；'));
    if (!zips.some((z) => z.file === shellZip)) manual.push('有一種 Windows 壓縮方式這台做不出來：在真的 Windows 檔案總管對資料夾備份按右鍵「傳送到 → 壓縮的 (zipped) 資料夾」，放到小米 14 上還原一次');
  },

  async Z8(ctx, ev) {
    const desktop = desktopOf(ctx);
    // 電腦加兩張新圖、上傳；手機只同步資料、不顯示 → 手機缺這兩張
    const files = [extraImage(ctx, 'z8-1.png', 'z8-1'), extraImage(ctx, 'z8-2.png', 'z8-2')];
    const added = await desktopAddImages(desktop, { files, poolName: 'Z8 手機沒有' });
    await syncAndPass(desktop);
    for (const [i, n] of added.names.entries()) await waitCloudFinal(ctx, n, fs.statSync(files[i]).size, desktop);
    await ctx.phone.syncNow();
    await galleryPass(ctx.phone);
    const s = await waitFor('手機算出缺這兩張', async () => {
      const st = await galleryStatus(ctx.phone);
      return (st?.missingLocal ?? 0) >= 2 ? st : null;
    }, { timeoutMs: 30_000, intervalMs: 1_000 }).catch(() => galleryStatus(ctx.phone));
    ev.push(`手機缺 ${s?.missingLocal} 張`);
    check((s?.missingLocal ?? 0) >= 2, '手機應該缺這兩張');
    // 設定頁按「匯出完整備份」→ 確認 → D18 的詢問
    await ctx.phone.stubConfirm(true);
    check(await ctx.phone.clickMainTab(3), '點不到設定分頁');
    await sleep(800);
    check(await ctx.phone.eval<boolean>(`(() => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent.includes('匯出完整備份')); if (!b) return false; b.scrollIntoView(); b.click(); return true; })()`), '點不到「匯出完整備份」');
    const prompt = await waitFor('D18 的詢問「有圖片這台還沒有」', () =>
      ctx.phone.eval<string | null>(`(() => { const d = document.querySelector('[role="dialog"][aria-label="有圖片這台還沒有"]'); return d ? d.innerText : null; })()`), { timeoutMs: 30_000 });
    ev.push(`D18 詢問：${prompt.replace(/\n+/g, ' / ').slice(0, 300)}`);
    check(/\d+ 張/.test(prompt), '詢問裡應該寫缺幾張');
    // 取消 → 不匯出
    check(await ctx.phone.eval<boolean>(`(() => { const b = [...document.querySelectorAll('[role="dialog"] button')].find((e) => e.textContent.includes('取消，不匯出')); if (!b) return false; b.click(); return true; })()`), '點不到「取消，不匯出」');
    await waitFor('詢問關掉', async () => !(await ctx.phone.eval<boolean>(`!!document.querySelector('[role="dialog"][aria-label="有圖片這台還沒有"]')`)), { timeoutMs: 10_000 });
    ev.push('按「取消，不匯出」：詢問關掉、沒有開存檔畫面');
    // 照樣匯出 → manifest 記下缺幾張
    // 建議檔名由畫面決定（LifeSync_Backup_<時間>.zip）；看「下載」裡多了哪個 zip
    const beforeList = (await ctx.adb.shell('ls /sdcard/Download/', { allowFail: true })).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    await ctx.phone.eval<void>('(() => { window.__e2eAlerts = []; window.alert = (m) => { window.__e2eAlerts.push(String(m)); }; })()');
    await ctx.phone.eval<boolean>(`(() => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent.includes('匯出完整備份')); b.click(); return true; })()`);
    await waitFor('D18 的詢問再出現', () => ctx.phone.eval<boolean>(`!!document.querySelector('[role="dialog"][aria-label="有圖片這台還沒有"]')`), { timeoutMs: 30_000 });
    check(await ctx.phone.eval<boolean>(`(() => { const btns = [...document.querySelectorAll('[role="dialog"] button')]; const b = btns.find((e) => e.textContent.includes('匯出') && !e.textContent.includes('取消') && !e.textContent.includes('下載')); if (!b) return false; b.click(); return true; })()`), '點不到「照樣匯出」');
    await safSave(ctx);
    const newZip = await waitFor('「下載」裡多了匯出的 zip', async () => {
      const list = (await ctx.adb.shell('ls /sdcard/Download/', { allowFail: true })).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const fresh = list.filter((n) => !beforeList.includes(n) && n.endsWith('.zip'));
      if (fresh.length !== 1) return null;
      const size1 = await sdcardSize(ctx, `/sdcard/Download/${fresh[0]}`);
      await sleep(1_500);
      const size2 = await sdcardSize(ctx, `/sdcard/Download/${fresh[0]}`);
      // 成功訊息是 alert()；stubConfirm 把 alert 換掉了，這裡記下來再看
      const alerts = await ctx.phone.eval<string[]>('window.__e2eAlerts || []');
      return size1 && size1 === size2 && alerts.some((a) => a.includes('完整備份匯出成功')) ? fresh[0] : null;
    }, { timeoutMs: 300_000, intervalMs: 1_000 });
    stateOf(ctx).sdcard.add(`/sdcard/Download/${newZip}`);
    const local = path.join(ctx.workDir, newZip);
    await ctx.adb.run(['pull', `/sdcard/Download/${newZip}`, local], { timeoutMs: 600_000 });
    const read = await readBackupZip(local);
    ev.push(`照樣匯出 ${newZip}：manifest 的 missingReferencedImages = ${read.manifest?.missingReferencedImages}`);
    check((read.manifest?.missingReferencedImages ?? 0) >= 2, 'manifest 應該記下缺的張數');
    await ctx.phone.clickMainTab(0);
  },
};
