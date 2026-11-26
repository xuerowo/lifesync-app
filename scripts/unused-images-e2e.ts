// 「清掉沒用到的圖片」的自動測試（真的開 Electron 沙盒，用 CDP 點設定頁的按鈕，連本機假雲端）。
//
// 用法（在專案資料夾執行；同一時間只跑一份）：
//   npm run unused-images:e2e
//   npm run unused-images:e2e -- --keep      結束後留下沙盒和假雲端的資料夾（預設會刪掉）
//
// 做的事：
// 1. 在這支程式裡開假雲端（scripts/mock-webdav.ts，127.0.0.1、系統挑的空連接埠，系統暫存資料夾裡的全新資料夾），記下每個請求。
// 2. 建一個全新的沙盒資料夾（node scripts/dev-sandbox.ts --no-launch），放進：資料檔（卡池用到 1 張、待領取的抽卡紀錄用到 1 張）、
//    圖庫 4 張本機圖、雲端 /gallery/ 4 個 .e2ee（兩邊都有 / 只在本機 / 只在雲端 / 有在用的）、主備份 .dat、/LifeSync/ 裡一個檔。
//    只用沙盒自己的資料資料夾（LIFESYNC_DATA_DIR）；不碰專案的 data\、%APPDATA%\lifesync-app\、D:\Lifesync、真正的雲端。
// 3. 第一次開 App（LIFESYNC_SANDBOX_UNUSED_IMAGES_DIALOG=cancel）：像用戶一樣在設定頁填雲端設定，按「清掉沒用到的圖片…」
//    看計畫，按「刪除這些圖片」→ 主程序的確認視窗自動回答取消 → 驗證零刪除（雲端沒有 DELETE、本機沒動）。
// 4. 關掉 App，第二次開（…DIALOG=confirm、LIFESYNC_SANDBOX_TRASH_DIR=沙盒裡的資料夾）：再按一次 → 驗證
//    - 雲端的 DELETE 只出現在 /gallery/<名稱>.e2ee，而且只有沒用到的那兩個；沒有資料夾、.dat、/LifeSync/ 的 DELETE
//    - 有用到的圖（本機和雲端）一個位元組都沒動
//    - 被清掉的本機圖出現在沙盒的資源回收筒資料夾（不是永久刪除）
//    「剛加入」的保護在沙盒裡用 LIFESYNC_SANDBOX_UNUSED_IMAGES_RECENT_MS=0 關掉（檔案的變動時間改不了，總不能等 10 分鐘）。
// 證據（e2e.log、report.json、requests.json）留在系統暫存資料夾的 lifesync-unused-images-e2e-…（路徑最後會印出來）。
//
// 安全規則（tests/unusedImagesE2e.test.ts 有測一部分）：資料夾都在系統暫存資料夾裡；只連 127.0.0.1；
// 永遠不執行 npm run dev／server／dev:all。

import { spawn, spawnSync } from 'child_process';
import type { ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { attachToPage } from './cdp.ts';
import type { CdpSession } from './cdp.ts';
import { isSandboxDir } from './dev-sandbox.ts';
import { MOCK_PASSWORD, MOCK_USERNAME, startMockWebDav } from './mock-webdav.ts';
import type { MockWebDavServer } from './mock-webdav.ts';
import { assertSafeWorkDir, freePort, killTree, stamp } from './phone-e2e.ts';
import { listElectronProcesses, killPid, pickLeftovers } from './activation-e2e.ts';
import { UNUSED_CANCELLED_TEXT } from '../src/domain/unusedImagesText.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

// ── 純規則（tests/unusedImagesE2e.test.ts） ─────────────────────────────────────

export interface LoggedRequest {
  method: string;
  path: string;
}

export class UnusedImagesE2eArgsError extends Error {}

export function parseUnusedImagesArgs(argv: string[]): { keep: boolean; help: boolean } {
  const options = { keep: false, help: false };
  for (const arg of argv) {
    if (arg === '--keep') options.keep = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new UnusedImagesE2eArgsError(`不認得的參數：${arg}`);
  }
  return options;
}

/** 雲端圖庫檔的路徑：/gallery/<一層名稱>.e2ee */
export const isCloudGalleryFilePath = (p: string): boolean => /^\/gallery\/[^/]+\.e2ee$/.test(p);

/**
 * 檢查假雲端收到的請求：
 * - 只准 PROPFIND（列 /gallery 或查一個 /gallery/<名稱>.e2ee）和 DELETE（/gallery/<名稱>.e2ee）
 * - 任何請求都不准碰 /LifeSync、根目錄的 .dat／.prev-；DELETE 不准是資料夾
 * - DELETE 的路徑清單要剛好等於 expectedDeletes
 * 回傳違反的地方（空陣列＝都符合）
 */
export function checkUnusedImagesRequests(requests: readonly LoggedRequest[], expectedDeletes: readonly string[]): string[] {
  const problems: string[] = [];
  for (const r of requests) {
    const what = `${r.method} ${r.path}`;
    if (r.path === '/LifeSync' || r.path.startsWith('/LifeSync/')) problems.push(`碰了 /LifeSync/：${what}`);
    if (/lifesync_backup_e2ee/.test(r.path)) problems.push(`碰了主備份或舊版：${what}`);
    if (r.method === 'PROPFIND') {
      if (r.path !== '/gallery' && !isCloudGalleryFilePath(r.path)) problems.push(`PROPFIND 的路徑不對：${what}`);
    } else if (r.method === 'DELETE') {
      if (!isCloudGalleryFilePath(r.path)) problems.push(`DELETE 的不是 /gallery/<名稱>.e2ee：${what}`);
    } else {
      problems.push(`不該出現的請求：${what}`);
    }
  }
  const deletes = requests.filter((r) => r.method === 'DELETE').map((r) => r.path).sort();
  const expected = [...expectedDeletes].sort();
  if (JSON.stringify(deletes) !== JSON.stringify(expected)) problems.push(`DELETE 清單不對：實際 ${JSON.stringify(deletes)}，應該是 ${JSON.stringify(expected)}`);
  return problems;
}

/** 資料夾底下每個檔的相對路徑 → SHA-256（用來確認有用到的圖和別的檔案一個位元組都沒動） */
export function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(d, entry.name), next);
      else out[next] = crypto.createHash('sha256').update(fs.readFileSync(path.join(d, entry.name))).digest('hex');
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}

// ── 準備 ────────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const J = (v: unknown) => JSON.stringify(v);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

class CheckFailed extends Error {}

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, { timeoutMs = 30_000, intervalMs = 500 } = {}): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastError = messageOf(e);
    }
    if (Date.now() > deadline) throw new CheckFailed(`等不到：${what}（${timeoutMs} ms${lastError ? `；最後的錯誤：${lastError}` : ''}）`);
    await sleep(intervalMs);
  }
}

/** 本機圖庫和雲端 /gallery/ 的場景（內容都是編的） */
const SCENE = {
  usedInPool: 'used-in-pool.png',
  pendingReward: 'pending-reward.png',
  unusedBoth: 'unused-both.png',
  unusedLocal: 'unused-local.png',
  unusedCloud: 'unused-cloud.png',
} as const;
const bytes = (label: string, n: number) => Buffer.alloc(n, label);

function seedScene(sandboxDir: string, davDir: string) {
  // 資料檔：卡池用到 used-in-pool.png，抽卡紀錄（待領取）用到 pending-reward.png
  // 其他欄位沒寫，App 讀檔時會補上預設值
  const data = {
    lotteryPrizes: { N: [{ id: 'p-used', type: 'image', content: `gallery\\${SCENE.usedInPool}` }] },
    rewardHistory: [
      { id: 'h-pending', rarity: 'N', prize: { type: 'image', content: `gallery\\${SCENE.pendingReward}` }, timestamp: '2026-11-01T00:00:00.000Z', claimed: false },
    ],
  };
  fs.writeFileSync(path.join(sandboxDir, 'lifesync-data.json'), JSON.stringify(data));
  const gallery = path.join(sandboxDir, 'gallery');
  fs.mkdirSync(gallery, { recursive: true });
  const local: Record<string, number> = { [SCENE.usedInPool]: 300, [SCENE.pendingReward]: 310, [SCENE.unusedBoth]: 1000, [SCENE.unusedLocal]: 500 };
  for (const [name, size] of Object.entries(local)) fs.writeFileSync(path.join(gallery, name), bytes(name[0], size));
  const cloudGallery = path.join(davDir, 'gallery');
  fs.mkdirSync(cloudGallery, { recursive: true });
  const cloud: Record<string, number> = { [SCENE.usedInPool]: 344, [SCENE.pendingReward]: 354, [SCENE.unusedBoth]: 1044, [SCENE.unusedCloud]: 744 };
  for (const [name, size] of Object.entries(cloud)) fs.writeFileSync(path.join(cloudGallery, `${name}.e2ee`), bytes(name[0], size));
  fs.writeFileSync(path.join(davDir, 'lifesync_backup_e2ee.dat'), 'main backup (fake)');
  fs.mkdirSync(path.join(davDir, 'LifeSync', 'sync'), { recursive: true });
  fs.writeFileSync(path.join(davDir, 'LifeSync', 'sync', 'aaaaaaaaaaaa.lsync'), 'device file (fake)');
}

class Page {
  readonly session: CdpSession;
  constructor(session: CdpSession) {
    this.session = session;
  }
  eval<T>(expression: string, timeoutMs = 60_000): Promise<T> {
    return this.session.evaluate<T>(expression, { timeoutMs });
  }
  ready() {
    return this.eval<boolean>(`document.querySelectorAll('header nav button').length >= 4`);
  }
  async openSettings() {
    await this.eval<boolean>(`(() => { const b = document.querySelectorAll('header nav button')[3]; if (!b) return false; b.click(); return true; })()`);
    await waitFor('設定頁', () => this.eval<boolean>(`document.body.textContent.includes('本機完整備份')`), { timeoutMs: 20_000 });
  }
  async click(selector: string, text: string): Promise<void> {
    const res = await this.eval<string>(
      `(() => { const el = [...document.querySelectorAll(${J(selector)})].find((e) => e.offsetParent !== null && e.textContent.trim().includes(${J(text)})); if (!el) return 'missing'; if (el.disabled) return 'disabled'; el.scrollIntoView({ block: 'center' }); setTimeout(() => el.click(), 0); return 'ok'; })()`,
    );
    if (res !== 'ok') throw new CheckFailed(`點不到「${text}」（${res === 'missing' ? '找不到' : '不能按'}）`);
  }
  async setInput(selector: string, value: string): Promise<void> {
    const ok = await this.eval<boolean>(
      `(() => { const el = document.querySelector(${J(selector)}); if (!el) return false; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(el, ${J(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
    );
    if (!ok) throw new CheckFailed(`找不到輸入框 ${selector}`);
    await sleep(100);
  }
  text(selector: string) {
    return this.eval<string | null>(`(() => { const el = document.querySelector(${J(selector)}); return el ? el.textContent : null; })()`);
  }
}

interface Ctx {
  workDir: string;
  log: (line: string) => void;
  mock: MockWebDavServer;
  requests: LoggedRequest[];
  sandboxDir: string;
  trashDir: string;
  createdDirs: string[];
}

class App {
  readonly ctx: Ctx;
  readonly label: string;
  runner: ChildProcess | null = null;
  page: Page | null = null;
  port = 0;
  constructor(ctx: Ctx, label: string) {
    this.ctx = ctx;
    this.label = label;
  }

  get p(): Page {
    if (!this.page || this.page.session.closed) throw new CheckFailed(`App（${this.label}）的畫面沒接上`);
    return this.page;
  }

  leftovers() {
    return pickLeftovers(listElectronProcesses(), this.ctx.sandboxDir);
  }

  async start(env: Record<string, string>) {
    if (this.leftovers().length > 0) throw new CheckFailed(`沙盒的 App 還開著（${this.label}）`);
    this.port = await freePort();
    const logFile = path.join(this.ctx.workDir, `sandbox-${this.label}.log`);
    const out = fs.openSync(logFile, 'a');
    const args = [path.join(PROJECT_ROOT, 'scripts', 'dev-sandbox.ts'), '--reuse', this.ctx.sandboxDir, '--built', '--debug-port', String(this.port)];
    this.ctx.log(`[e2e] 開 App（${this.label}）：node ${args.slice(1).join(' ')}（另外設 ${Object.keys(env).join('、')}；紀錄：${logFile}）`);
    this.runner = spawn(process.execPath, args, { cwd: PROJECT_ROOT, stdio: ['ignore', out, out], windowsHide: true, env: { ...process.env, ...env } });
    fs.closeSync(out);
    const { session } = await attachToPage(this.port, { timeoutMs: 300_000, match: (t) => t.type === 'page' && t.url.startsWith('file:') });
    this.page = new Page(session);
    await waitFor('App 的畫面', () => this.p.ready(), { timeoutMs: 60_000 });
  }

  async close() {
    if (this.page && !this.page.session.closed) {
      await this.page.eval<boolean>(`(() => { setTimeout(() => window.close(), 0); return true; })()`).catch(() => false);
    }
    try {
      await waitFor(`App（${this.label}）關掉`, async () => this.leftovers().length === 0, { timeoutMs: 30_000, intervalMs: 1_000 });
    } catch {
      this.ctx.log(`[e2e] App（${this.label}）沒有自己關掉，強制結束`);
      this.forceKill();
    }
    await this.page?.session.close().catch(() => {});
    this.page = null;
    if (this.runner) killTree(this.runner);
    this.runner = null;
  }

  forceKill() {
    if (this.runner) killTree(this.runner);
    for (const proc of this.leftovers()) killPid(proc.pid);
  }
}

/** 在設定頁填雲端設定（網址、使用者名稱、應用程式密碼），等密碼被加密存進資料檔 */
async function fillCloudConfig(app: App) {
  const p = app.p;
  await p.setInput('input[name="url"]', app.ctx.mock.url);
  await p.setInput('input[name="username"]', MOCK_USERNAME);
  await p.setInput('input[name="password"]', MOCK_PASSWORD);
  const dataFile = path.join(app.ctx.sandboxDir, 'lifesync-data.json');
  await waitFor(
    '雲端設定存進資料檔',
    async () => {
      const c = (JSON.parse(fs.readFileSync(dataFile, 'utf-8').replace(/^\uFEFF/, '')) as { cloudConfig?: Record<string, unknown> }).cloudConfig;
      return Boolean(c && c.url === app.ctx.mock.url && c.username === MOCK_USERNAME && typeof c.password === 'string' && c.password !== '' && c.password !== MOCK_PASSWORD);
    },
    { timeoutMs: 30_000 },
  );
}

/** 按「清掉沒用到的圖片…」，等計畫出現，回傳計畫的文字 */
async function openPlan(p: Page): Promise<string> {
  await p.click('button', '清掉沒用到的圖片…');
  return waitFor('清理計畫', async () => (await p.text('[data-testid="unused-images-plan"]')) || null, { timeoutMs: 60_000 });
}

/** 按「刪除這些圖片」，等結果訊息（role=status 裡含 expectText），回傳結果文字 */
async function pressDelete(p: Page, expectText: string): Promise<string> {
  await p.click('button', '刪除這些圖片');
  return waitFor(
    `結果訊息（${expectText}）`,
    async () => {
      const text = await p.eval<string>(`[...document.querySelectorAll('[role="status"]')].map((e) => e.textContent).join('\\n')`);
      return text.includes(expectText) ? text : null;
    },
    { timeoutMs: 120_000 },
  );
}

// ── 主程式 ──────────────────────────────────────────────────────────────────

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

function removeDir(dir: string) {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(assertSafeWorkDir(dir), { recursive: true, force: true });
      return true;
    } catch {
      spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 1000)']);
    }
  }
  return false;
}

async function main() {
  let options;
  try {
    options = parseUnusedImagesArgs(process.argv.slice(2));
  } catch (e) {
    console.error(messageOf(e));
    process.exit(2);
  }
  if (options.help) {
    console.log('npm run unused-images:e2e [-- --keep]');
    return;
  }
  const workDir = assertSafeWorkDir(fs.mkdtempSync(path.join(os.tmpdir(), `lifesync-unused-images-e2e-${stamp()}-`)));
  const logLines: string[] = [];
  const log = (line: string) => {
    logLines.push(line);
    console.log(line);
  };
  const createdDirs: string[] = [];
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail = '') => {
    checks.push({ name, ok, detail });
    log(`[e2e] ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `（${detail}）` : ''}`);
  };
  const requests: LoggedRequest[] = [];
  let mock: MockWebDavServer | null = null;
  let app: App | null = null;
  let exitCode = 0;
  try {
    const mockRoot = assertSafeWorkDir(fs.mkdtempSync(path.join(os.tmpdir(), `lifesync-unused-images-mock-${stamp()}-`)));
    createdDirs.push(mockRoot);
    mock = await startMockWebDav({
      root: mockRoot,
      port: 0,
      onRequest: (e) => requests.push({ method: e.method, path: e.path }),
      log: (line) => log(`[mock] ${line}`),
    });
    log(`[e2e] 假雲端：${mock.url}（${mock.davDir}）`);

    const created = spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'scripts', 'dev-sandbox.ts'), '--no-launch'], { cwd: PROJECT_ROOT, encoding: 'utf-8' });
    const sandboxDir = created.stdout.trim().split(/\r?\n/).pop() ?? '';
    if (created.status !== 0 || !isSandboxDir(sandboxDir)) throw new Error(`建不起沙盒資料夾：${(created.stderr ?? '').trim().slice(0, 300)}`);
    createdDirs.push(sandboxDir);
    assertSafeWorkDir(sandboxDir);
    const trashDir = path.join(sandboxDir, 'sandbox-trash');
    seedScene(sandboxDir, mock.davDir);
    const ctx: Ctx = { workDir, log, mock, requests, sandboxDir, trashDir, createdDirs };
    const gallery = path.join(sandboxDir, 'gallery');
    const keepFiles = [SCENE.usedInPool, SCENE.pendingReward];
    const localBefore = hashTree(gallery);
    const cloudBefore = hashTree(mock.davDir);
    const baseEnv = { LIFESYNC_SANDBOX_TRASH_DIR: trashDir, LIFESYNC_SANDBOX_UNUSED_IMAGES_RECENT_MS: '0' };

    // ── 第一次：確認視窗自動回答「取消」→ 零刪除 ──
    app = new App(ctx, 'cancel');
    await app.start({ ...baseEnv, LIFESYNC_SANDBOX_UNUSED_IMAGES_DIALOG: 'cancel' });
    await app.p.openSettings();
    await fillCloudConfig(app);
    requests.length = 0;
    const planText = await openPlan(app.p);
    log(`[e2e] 計畫畫面：${planText.replace(/\s+/g, ' ').slice(0, 400)}`);
    add('計畫：3 張沒用到（兩邊都有 1、只在本機 1、只在雲端 1）', /有 3 張圖片/.test(planText) && /都有：1 張/.test(planText) && /只在這台電腦：1 張/.test(planText) && /只在雲端：1 張/.test(planText), planText.replace(/\s+/g, ' ').slice(0, 160));
    add('計畫裡沒有有在用的圖', !planText.includes(SCENE.usedInPool) && !planText.includes(SCENE.pendingReward));
    const cancelText = await pressDelete(app.p, UNUSED_CANCELLED_TEXT);
    add('確認視窗取消：畫面說什麼都沒刪', cancelText.includes(UNUSED_CANCELLED_TEXT));
    const cancelDeletes = requests.filter((r) => r.method === 'DELETE');
    add('取消那條路徑：雲端零個 DELETE', cancelDeletes.length === 0, `${cancelDeletes.length} 個`);
    add('取消那條路徑：本機圖庫和雲端的檔案一個位元組都沒動', JSON.stringify(hashTree(gallery)) === JSON.stringify(localBefore) && JSON.stringify(hashTree(mock.davDir)) === JSON.stringify(cloudBefore));
    add('取消那條路徑：資源回收筒資料夾沒有東西', !fs.existsSync(trashDir) || fs.readdirSync(trashDir).length === 0);
    const cancelProblems = checkUnusedImagesRequests(requests, []);
    add('取消那條路徑的請求都在規則內（只有 PROPFIND）', cancelProblems.length === 0, cancelProblems.join('；'));
    await app.close();
    app = null;

    // ── 第二次：確認視窗自動回答「刪除」 ──
    app = new App(ctx, 'confirm');
    await app.start({ ...baseEnv, LIFESYNC_SANDBOX_UNUSED_IMAGES_DIALOG: 'confirm' });
    await app.p.openSettings();
    requests.length = 0;
    await openPlan(app.p);
    const doneText = await pressDelete(app.p, '清好了');
    log(`[e2e] 結果：${doneText.replace(/\s+/g, ' ').slice(0, 400)}`);
    add('畫面說清好了：刪掉 3 張（這台電腦 2 張、雲端 2 張）', /刪掉了 3 張/.test(doneText) && /這台電腦 2 張/.test(doneText) && /雲端 2 張/.test(doneText), doneText.replace(/\s+/g, ' ').slice(0, 160));
    const problems = checkUnusedImagesRequests(requests, [`/gallery/${SCENE.unusedBoth}.e2ee`, `/gallery/${SCENE.unusedCloud}.e2ee`]);
    add('雲端的 DELETE 只出現在 /gallery/*.e2ee，而且只有沒用到的那兩個；沒碰資料夾、.dat、/LifeSync/', problems.length === 0, problems.join('；'));
    const localAfter = hashTree(gallery);
    const cloudAfter = hashTree(mock.davDir);
    add('有用到的圖（本機）一個位元組都沒動', keepFiles.every((n) => localAfter[n] === localBefore[n]));
    add('有用到的圖（雲端）、主備份 .dat、/LifeSync/ 的檔案一個位元組都沒動', ['gallery/used-in-pool.png.e2ee', 'gallery/pending-reward.png.e2ee', 'lifesync_backup_e2ee.dat', 'LifeSync/sync/aaaaaaaaaaaa.lsync'].every((n) => cloudAfter[n] === cloudBefore[n]));
    add('雲端沒用到的兩個檔已經刪掉', !(`gallery/${SCENE.unusedBoth}.e2ee` in cloudAfter) && !(`gallery/${SCENE.unusedCloud}.e2ee` in cloudAfter));
    add('本機沒用到的兩張已經不在圖庫', !(SCENE.unusedBoth in localAfter) && !(SCENE.unusedLocal in localAfter));
    const trashed = fs.existsSync(trashDir) ? fs.readdirSync(trashDir).sort() : [];
    add('被清掉的本機圖出現在沙盒的資源回收筒資料夾（內容沒變）', JSON.stringify(trashed) === JSON.stringify([SCENE.unusedBoth, SCENE.unusedLocal].sort()) && trashed.every((n) => crypto.createHash('sha256').update(fs.readFileSync(path.join(trashDir, n))).digest('hex') === localBefore[n]), trashed.join('、'));
    await app.close();
    app = null;
  } catch (e) {
    exitCode = 1;
    add('執行過程沒有出錯', false, messageOf(e));
  } finally {
    if (app) {
      await app.close().catch(() => {});
      app.forceKill();
    }
    await mock?.close().catch(() => {});
    fs.writeFileSync(path.join(workDir, 'e2e.log'), logLines.join('\n'));
    fs.writeFileSync(path.join(workDir, 'report.json'), JSON.stringify(checks, null, 2));
    fs.writeFileSync(path.join(workDir, 'requests.json'), JSON.stringify(requests, null, 1));
    if (!options.keep) {
      const notRemoved = createdDirs.filter((dir) => !removeDir(dir));
      log(`[e2e] 刪掉沙盒和假雲端的資料夾 ${createdDirs.length - notRemoved.length} 個${notRemoved.length ? `；刪不掉：${notRemoved.join('、')}` : ''}`);
    } else {
      log(`[e2e] 留下的資料夾：${createdDirs.join('、')}`);
    }
    const failed = checks.filter((c) => !c.ok);
    console.log(`\n通過 ${checks.length - failed.length}、失敗 ${failed.length}`);
    for (const c of failed) console.log(`  FAIL ${c.name}${c.detail ? `：${c.detail}` : ''}`);
    console.log(`證據資料夾：${workDir}`);
    if (failed.length > 0) exitCode = 1;
  }
  process.exit(exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
