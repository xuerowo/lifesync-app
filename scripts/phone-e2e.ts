// 手機 ↔ 電腦沙盒的兩台自動測試（第 2 階段計畫 WP11、§3 的 S1–S16，之後加的 S17）。
//
// 用法（在專案資料夾執行；同一時間只跑一份）：
//   npm run phone:e2e
//   npm run phone:e2e -- --skip-build                 不重新建置 APK，用 android/app/build/outputs/apk/dev/debug/app-dev-debug.apk
//   npm run phone:e2e -- --only S7,S8                 只跑這幾個情境（S1、S2 是準備步驟，一定會跑）
//   npm run phone:e2e -- --only G1,Z1                 第 5 階段的圖庫（G1～G11）、完整備份 zip（Z1～Z8）情境（第 5 階段計畫 §6，
//                                                     實作在 scripts/phone-e2e-gallery.ts；要人看的步驟在結果裡標 MANUAL）
//   npm run phone:e2e -- --serial emulator-5556       指定模擬器（有好幾台時）
//   npm run phone:e2e -- --serial <序號> --allow-physical   用接上的實體手機（不會清除 App 資料；要先自己清乾淨）
//   npm run phone:e2e -- --avd <名稱>                 沒有開著的模擬器時要開哪一台（預設 Medium_Phone_API_36.0）
//   npm run phone:e2e -- --wait-port 600              8765 有人在用時最多等 600 秒（預設不等，直接不跑）
//
// 做的事：
// 1. 檢查：8765 連接埠沒人用、找到 adb 和裝置
// 2. 建置測試版 APK（npm run android:apk；cap sync 會改寫 android/capacitor.settings.gradle、android/app/capacitor.build.gradle，
//    建置完原樣改回去，第 2 階段計畫修訂 B13）
// 3. 在這支程式裡開假雲端（scripts/mock-webdav.ts，系統暫存資料夾裡的全新資料夾，127.0.0.1:8765），記下每個請求
// 4. 模擬器：adb install -r、pm clear（只清測試版 App）、啟動，adb forward 到 WebView 的除錯通道，用 CDP 操作
// 5. 電腦沙盒：node scripts/dev-sandbox.ts --built --new-sync --debug-port <空的連接埠>，用 CDP 操作
// 6. 兩邊都經過測試版才有的 window.__lifesyncSyncDebug（src/platform/syncDebugHook.ts）改資料、同步、看狀態
// 7. 跑情境、印出每個情境的結果和證據；結束時（成功、失敗、Ctrl+C 都一樣）關掉所有開的程式、移除連接埠轉送、改回 Gradle 檔
//
// 安全規則（程式裡檢查，tests/phoneE2e.test.ts 有測）：
// - 只碰測試版 App（com.lifesync.app.test）；正式版是用戶真正的資料
// - 只用 emulator-* 裝置；實體手機要 --serial <序號> --allow-physical，而且永遠不 pm clear
// - 假雲端的資料夾一定在系統暫存資料夾裡；8765 已經有人在用就不跑（可能是別人的假雲端）
// - 永遠不執行 npm run dev／server／dev:all；沙盒資料只放系統暫存資料夾
// - 絕不讀寫專案的 data\ 和 %APPDATA%\lifesync-app\（安裝版的資料）
// - 連接埠轉送只移除自己加的；模擬器上別的 App 不碰
// 證據（請求紀錄、沙盒紀錄、截圖、report.json）留在系統暫存資料夾的 lifesync-phone-e2e-…（路徑最後會印出來）。

import { spawn, spawnSync } from 'child_process';
import type { ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { attachToPage } from './cdp.ts';
import type { CdpSession } from './cdp.ts';
import { isSandboxDir } from './dev-sandbox.ts';
import { DEFAULT_PORT as MOCK_PORT, assertInsideTempDir, startMockWebDav } from './mock-webdav.ts';
import type { MockRequestEntry, MockWebDavOptions, MockWebDavServer } from './mock-webdav.ts';
// 圖庫、zip 情境（循環引用：那個檔只在函式裡用這個檔的東西，這個檔也只在 main 裡用它的）
import { finalGalleryCheck, galleryScenarios, prepareGallery } from './phone-e2e-gallery.ts';
import { ADB_TEST_APP_ID, compareSides, defaultAdbPath, formatReport } from './sync-compare.ts';
import type { AdbRunner, CompareReport, CompareSide } from './sync-compare.ts';
import { peekHeader } from '../src/sync/cloudFile.ts';
import { SANDBOX_ZIP_DIALOG_ENV } from '../electron/sandboxZipDialogs.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

/** 只准操作的 App：測試版 */
export const TEST_APP_ID = ADB_TEST_APP_ID;
/** 測試版的主畫面（namespace 是 com.lifesync.app，所以類別名稱不帶 .test） */
export const MAIN_ACTIVITY = 'com.lifesync.app.MainActivity';
export const DEFAULT_AVD = 'Medium_Phone_API_36.0';
/** 建置出來的測試版 APK（相對專案資料夾） */
export const APK_REL = path.join('android', 'app', 'build', 'outputs', 'apk', 'dev', 'debug', 'app-dev-debug.apk');
/** cap sync 會改寫、建置完要改回去的檔（相對專案資料夾，B13） */
export const GENERATED_GRADLE_FILES = [path.join('android', 'capacitor.settings.gradle'), path.join('android', 'app', 'capacitor.build.gradle')];
/** 第 5 階段的圖庫（G）、完整備份 zip（Z）情境（第 5 階段計畫 §6；實作在 phone-e2e-gallery.ts） */
export const GALLERY_SCENARIO_IDS = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8', 'G9', 'G10', 'G11', 'Z1', 'Z2', 'Z3', 'Z4', 'Z5', 'Z6', 'Z7', 'Z8'] as const;
export type GalleryScenarioId = (typeof GALLERY_SCENARIO_IDS)[number];
export const SCENARIO_IDS = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10', 'S11', 'S12', 'S13', 'S14', 'S15', 'S16', 'S17', ...GALLERY_SCENARIO_IDS] as const;
export type ScenarioId = (typeof SCENARIO_IDS)[number];
export const isGalleryScenario = (id: ScenarioId): id is GalleryScenarioId => (GALLERY_SCENARIO_IDS as readonly string[]).includes(id);
/** 準備步驟：之後的情境都要它們（--only 時照樣跑） */
export const SETUP_SCENARIOS: readonly ScenarioId[] = ['S1', 'S2'];
/** S7：假雲端停掉後，幾秒內要知道連不上（WebDav 外掛的連線逾時 15 秒 + 1 秒給 CDP 來回） */
export const OFFLINE_LIMIT_S = 16;

// ── 參數 ─────────────────────────────────────────────────────────────────────

export class E2eArgsError extends Error {}

export interface E2eOptions {
  serial: string | null;
  allowPhysical: boolean;
  skipBuild: boolean;
  avd: string;
  only: Set<ScenarioId> | null;
  /** 8765 有人在用時最多等幾秒（預設 0 = 不等，直接不跑） */
  waitPortS: number;
  help: boolean;
}

const SERIAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.:_-]{0,63}$/;
const AVD_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

export function parseE2eArgs(argv: string[]): E2eOptions {
  const options: E2eOptions = { serial: null, allowPhysical: false, skipBuild: false, avd: DEFAULT_AVD, only: null, waitPortS: 0, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new E2eArgsError(`${arg} 後面要接值`);
      return v;
    };
    if (arg === '--serial') {
      const v = value();
      if (!SERIAL_PATTERN.test(v)) throw new E2eArgsError(`裝置序號不合格：${v}`);
      options.serial = v;
    } else if (arg === '--allow-physical') options.allowPhysical = true;
    else if (arg === '--skip-build') options.skipBuild = true;
    else if (arg === '--avd') {
      const v = value();
      if (!AVD_PATTERN.test(v)) throw new E2eArgsError(`模擬器名稱不合格：${v}`);
      options.avd = v;
    } else if (arg === '--only') {
      const ids = value()
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const bad = ids.filter((id) => !(SCENARIO_IDS as readonly string[]).includes(id));
      if (bad.length || ids.length === 0) throw new E2eArgsError(`--only 只能填 S1～S17、G1～G11、Z1～Z8（用逗號分開）：${bad.join(', ') || '(空的)'}`);
      options.only = new Set(ids as ScenarioId[]);
    } else if (arg === '--wait-port') {
      const v = value();
      if (!/^\d{1,5}$/.test(v)) throw new E2eArgsError('--wait-port 後面要接秒數');
      options.waitPortS = Number(v);
    } else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new E2eArgsError(`看不懂的參數：${arg}`);
  }
  if (options.allowPhysical && !options.serial) throw new E2eArgsError('--allow-physical 一定要和 --serial <序號> 一起用（指明是哪一支手機）');
  if (options.serial && !isEmulatorSerial(options.serial) && !options.allowPhysical) {
    throw new E2eArgsError(`${options.serial} 不是模擬器；要用實體手機請加 --allow-physical（不會清除 App 資料）`);
  }
  return options;
}

/** 這次要跑哪些情境（--only 時加上準備步驟） */
export function scenariosToRun(only: Set<ScenarioId> | null): ScenarioId[] {
  if (!only) return [...SCENARIO_IDS];
  return SCENARIO_IDS.filter((id) => only.has(id) || SETUP_SCENARIOS.includes(id));
}

// ── 安全檢查 ────────────────────────────────────────────────────────────────

export const isEmulatorSerial = (serial: string): boolean => /^emulator-\d+$/.test(serial);

/** 只准測試版 App */
export function assertTestAppId(appId: string): string {
  if (appId !== TEST_APP_ID) throw new Error(`只准操作測試版 App（${TEST_APP_ID}），不准碰 ${appId}`);
  return appId;
}

export interface AdbDevice {
  serial: string;
  state: string;
}

/** `adb devices` 的輸出 → 裝置清單 */
export function parseAdbDevices(output: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^(\S+)\s+(device|offline|unauthorized|recovery|sideload|bootloader|authorizing|no permissions)\b/.exec(line.trim());
    if (m && !line.startsWith('List of devices')) devices.push({ serial: m[1], state: m[2] });
  }
  return devices;
}

export interface ChosenDevice {
  serial: string;
  /** 實體手機：永遠不 pm clear、要 adb reverse 才連得到電腦上的假雲端 */
  physical: boolean;
}

/**
 * 挑裝置：
 * - 有 --serial：一定要在清單上而且是 device 狀態；不是 emulator-* 時一定要 --allow-physical
 * - 沒有：清單上 device 狀態的 emulator-* 只有一台時用它；沒有時回 null（呼叫端開模擬器）；超過一台要用 --serial 指定
 * 實體手機沒有 --serial 時絕對不會被挑到
 */
export function chooseDevice(devices: AdbDevice[], options: Pick<E2eOptions, 'serial' | 'allowPhysical'>): ChosenDevice | null {
  if (options.serial) {
    const found = devices.find((d) => d.serial === options.serial);
    if (!found) throw new Error(`adb 找不到裝置 ${options.serial}`);
    if (found.state !== 'device') throw new Error(`裝置 ${options.serial} 現在是 ${found.state}，不能用`);
    const physical = !isEmulatorSerial(options.serial);
    if (physical && !options.allowPhysical) throw new Error(`${options.serial} 不是模擬器；要用實體手機請加 --allow-physical`);
    return { serial: options.serial, physical };
  }
  const emulators = devices.filter((d) => isEmulatorSerial(d.serial) && d.state === 'device');
  if (emulators.length === 0) return null;
  if (emulators.length > 1) throw new Error(`開著好幾台模擬器（${emulators.map((d) => d.serial).join('、')}），請用 --serial 指定一台`);
  return { serial: emulators[0].serial, physical: false };
}

/** 能不能清除 App 資料（pm clear）：只有模擬器可以 */
export const canClearAppData = (device: ChosenDevice): boolean => !device.physical && isEmulatorSerial(device.serial);

/** pm clear 的 adb 參數（實體手機、不是測試版 App 時丟錯，絕不送出） */
export function pmClearArgs(device: ChosenDevice, appId: string): string[] {
  assertTestAppId(appId);
  if (!canClearAppData(device)) throw new Error(`不准清除實體手機上的 App 資料（${device.serial}）`);
  return ['-s', device.serial, 'shell', 'pm', 'clear', appId];
}

/** 真正的資料夾（專案的 data\、安裝版的 %APPDATA%\lifesync-app\）：這支程式絕不讀寫 */
export function realDataDirs(env: NodeJS.ProcessEnv = process.env, projectRoot = PROJECT_ROOT): string[] {
  const dirs = [path.join(projectRoot, 'data')];
  // 在 worktree（<主專案>\.claude\worktrees\<名稱>）裡跑時，主專案的 data\ 也算
  const m = /^(.*?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(path.resolve(projectRoot));
  if (m) dirs.push(path.join(m[1], 'data'));
  const appData = env.APPDATA;
  if (appData) dirs.push(path.join(appData, 'lifesync-app'));
  return dirs.map((d) => path.resolve(d));
}

const isInside = (dir: string, parent: string) => {
  const rel = path.relative(parent, dir);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * 這支程式要讀寫的資料夾：一定在系統暫存資料夾裡，而且不在真正的資料夾裡（大小寫不分）。回傳完整路徑
 */
export function assertSafeWorkDir(dir: string, { tmpRoot = os.tmpdir(), realDirs = realDataDirs() }: { tmpRoot?: string; realDirs?: string[] } = {}): string {
  const resolved = assertInsideTempDir(dir, tmpRoot);
  const lower = resolved.toLowerCase();
  for (const real of realDirs) {
    if (isInside(lower, real.toLowerCase())) throw new Error(`不准碰真正的資料夾：${resolved}`);
  }
  return resolved;
}

/** 連接埠有沒有人在用（試著在 127.0.0.1 開一下） */
export function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

/** 8765（假雲端，APK 裡寫死的）已經有人用就不跑：可能是別人的假雲端或測試 */
export async function assertMockPortFree(port = MOCK_PORT, check: (p: number) => Promise<boolean> = isPortFree): Promise<void> {
  if (!(await check(port))) throw new Error(`連接埠 ${port} 已經有人在用（可能是另一個假雲端或另一份自動測試），這次不跑`);
}

/** 由系統挑一個現在空著的連接埠（CDP、adb forward 用；別人的沙盒常用 9301，所以不寫死） */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

export interface Command {
  command: string;
  args: string[];
}

/** 建置測試版 APK 的指令（只有 npm run android:apk；不准 npm run dev／server／dev:all） */
export function buildCommands(): Command[] {
  return [{ command: 'npm', args: ['run', 'android:apk'] }];
}

/** 這支程式絕不執行的 npm 指令 */
export const FORBIDDEN_NPM_SCRIPTS = ['dev', 'server', 'dev:all'];

export function assertAllowedCommand(cmd: Command): Command {
  if (cmd.command === 'npm' && cmd.args[0] === 'run' && FORBIDDEN_NPM_SCRIPTS.includes(cmd.args[1] ?? '')) {
    throw new Error(`不准執行 npm run ${cmd.args[1]}`);
  }
  return cmd;
}

/** 記下檔案原本的內容（不存在時 null） */
export function snapshotFiles(root: string, rels: string[]): Map<string, Buffer | null> {
  const out = new Map<string, Buffer | null>();
  for (const rel of rels) {
    const file = path.join(root, rel);
    out.set(rel, fs.existsSync(file) ? fs.readFileSync(file) : null);
  }
  return out;
}

/** 內容和記下的不一樣的檔案改回去；回傳改回去的檔案 */
export function restoreFiles(root: string, snapshot: Map<string, Buffer | null>): string[] {
  const restored: string[] = [];
  for (const [rel, before] of snapshot) {
    const file = path.join(root, rel);
    const now = fs.existsSync(file) ? fs.readFileSync(file) : null;
    if (before === null && now === null) continue;
    if (before !== null && now !== null && before.equals(now)) continue;
    if (before === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, before);
    restored.push(rel);
  }
  return restored;
}

/** 手機上 App 自己的檔案的相對路徑（run-as 用；只准安全的字元，不准 ..） */
export function assertAppRelPath(rel: string): string {
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+){0,3}$/.test(rel) || rel.split('/').some((s) => s === '.' || s === '..')) {
    throw new Error(`不合格的 App 檔案路徑：${rel}`);
  }
  return rel;
}

// ── 收尾 ────────────────────────────────────────────────────────────────────

/** 結束時要做的事（後加的先做；每一件都做，失敗也繼續） */
export class Cleanup {
  private tasks: { label: string; fn: () => Promise<void> | void }[] = [];
  private ran = false;
  add(label: string, fn: () => Promise<void> | void): () => void {
    const task = { label, fn };
    this.tasks.push(task);
    return () => {
      this.tasks = this.tasks.filter((t) => t !== task);
    };
  }
  async runAll(log: (line: string) => void = console.log): Promise<string[]> {
    if (this.ran) return [];
    this.ran = true;
    const failed: string[] = [];
    for (const task of [...this.tasks].reverse()) {
      try {
        await task.fn();
      } catch (e) {
        failed.push(task.label);
        log(`[e2e] 收尾失敗：${task.label}（${e instanceof Error ? e.message : String(e)}）`);
      }
    }
    this.tasks = [];
    return failed;
  }
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const J = (v: unknown) => JSON.stringify(v);
export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class CheckFailed extends Error {}
export class Skip extends Error {}
/** 整個情境都要人來做（自動化做不到）：結果標 MANUAL，訊息寫要人看什麼 */
export class Manual extends Error {}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckFailed(message);
}

export async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, { timeoutMs = 30_000, intervalMs = 500 } = {}): Promise<T> {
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

export function stamp(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Windows 上結束整個程序樹（dev-sandbox 底下還有 electron.exe） */
export function killTree(child: ChildProcess) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

export function waitExit(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

// ── adb ─────────────────────────────────────────────────────────────────────

export interface AdbResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export class Adb {
  readonly exe: string;
  readonly serial: string | null;
  constructor(exe: string, serial: string | null) {
    this.exe = exe;
    this.serial = serial;
  }

  /** 直接執行 adb（不經過 shell）；serial 有時一律加 -s */
  run(args: string[], { timeoutMs = 120_000, allowFail = false }: { timeoutMs?: number; allowFail?: boolean } = {}): Promise<AdbResult> {
    const full = [...(this.serial ? ['-s', this.serial] : []), ...args];
    return new Promise((resolve, reject) => {
      const child = spawn(this.exe, full, { stdio: ['ignore', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      let err = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`adb ${args.slice(0, 3).join(' ')} 超過 ${timeoutMs} ms`));
      }, timeoutMs);
      child.stdout.on('data', (b: Buffer) => out.push(b));
      child.stderr.on('data', (b: Buffer) => (err += b.toString()));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const res = { code: code ?? 1, stdout: Buffer.concat(out), stderr: err };
        if (res.code !== 0 && !allowFail) reject(new Error(`adb ${args.slice(0, 4).join(' ')} 失敗（${res.code}）：${err.trim().slice(0, 300)}`));
        else resolve(res);
      });
    });
  }

  async shell(command: string, opts: { timeoutMs?: number; allowFail?: boolean } = {}): Promise<string> {
    return (await this.run(['shell', command], opts)).stdout.toString('utf-8');
  }
}

/** 包一層只能操作測試版 App 的 adb */
export class TestApp {
  readonly appId = assertTestAppId(TEST_APP_ID);
  readonly adb: Adb;
  readonly device: ChosenDevice;
  constructor(adb: Adb, device: ChosenDevice) {
    this.adb = adb;
    this.device = device;
  }

  runAs(command: string, opts: { allowFail?: boolean; timeoutMs?: number } = {}) {
    return this.adb.shell(`run-as ${this.appId} ${command}`, opts);
  }

  async readFile(rel: string): Promise<Buffer> {
    const res = await this.adb.run(['exec-out', 'run-as', this.appId, 'cat', assertAppRelPath(rel)]);
    return res.stdout;
  }

  async list(rel: string): Promise<string[]> {
    const out = await this.runAs(`ls -1 ${assertAppRelPath(rel)}`, { allowFail: true });
    if (/No such file|Permission denied|not debuggable/i.test(out)) return [];
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  /** 把內容寫進 App 自己的檔案：先 push 到 /data/local/tmp，再用 run-as 複製進去，最後刪掉暫存檔 */
  async writeFile(rel: string, content: Buffer, localTmpDir: string) {
    assertAppRelPath(rel);
    const name = `lifesync-e2e-${crypto.randomBytes(6).toString('hex')}.tmp`;
    const local = path.join(localTmpDir, name);
    fs.writeFileSync(local, content);
    const remote = `/data/local/tmp/${name}`;
    try {
      await this.adb.run(['push', local, remote]);
      await this.adb.shell(`chmod 644 ${remote}`);
      const out = await this.runAs(`cp ${remote} ${rel}`, { allowFail: true });
      check(!out.trim(), `寫不進 App 的檔案 ${rel}：${out.trim().slice(0, 200)}`);
    } finally {
      await this.adb.shell(`rm -f ${remote}`, { allowFail: true });
      fs.rmSync(local, { force: true });
    }
  }

  async pid(): Promise<number | null> {
    const out = (await this.adb.shell(`pidof ${this.appId}`, { allowFail: true })).trim();
    const pid = Number(out.split(/\s+/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }

  async launch() {
    await this.adb.shell(`am start -W -n ${this.appId}/${MAIN_ACTIVITY}`);
  }

  async forceStop() {
    await this.adb.shell(`am force-stop ${this.appId}`);
  }

  async clear() {
    await this.adb.run(pmClearArgs(this.device, this.appId).slice(2));
  }

  /** 現在在前景的 App（topResumedActivity／mResumedActivity 那一行的套件名稱） */
  async resumedPackage(): Promise<string | null> {
    const out = await this.adb.shell('dumpsys activity activities', { allowFail: true });
    const m = /(?:topResumedActivity|mResumedActivity|ResumedActivity)[:=]\s*ActivityRecord\{[^}]*?\s([A-Za-z0-9._]+)\/[A-Za-z0-9._$]+/.exec(out);
    return m ? m[1] : null;
  }

  async key(keyName: string) {
    if (!/^KEYCODE_[A-Z0-9_]+$/.test(keyName)) throw new Error(`bad key ${keyName}`);
    await this.adb.shell(`input keyevent ${keyName}`);
  }

  async screencap(file: string) {
    const res = await this.adb.run(['exec-out', 'screencap', '-p']);
    fs.writeFileSync(file, res.stdout);
  }
}

// ── 畫面（CDP）──────────────────────────────────────────────────────────────

export const HOOK = 'window.__lifesyncSyncDebug';

/** 同步結果的重點（經過 CDP 傳回來） */
export interface OutcomeLite {
  status: string;
  reason: string | null;
  started: string | null;
  step: string | null;
  code: string | null;
  changed: boolean | null;
  rotated: boolean;
  notices: string[];
}

export interface StatusLite {
  mode: string;
  unavailableReason: string | null;
  syncing: boolean;
  conflict: boolean;
  configError: string | null;
  deviceId: string | null;
  loadWarning: string | null;
  joinBackupPath: string | null;
  lastOutcome: OutcomeLite | null;
  notices: { kind: string; records?: string[] }[];
}

/** 在頁面裡把 SyncOutcome 縮成重點的 JS（字串，放進 evaluate） */
const OUTCOME_LITE_JS = `(o) => o && ({ status: o.status, reason: o.reason ?? null, started: o.started ?? null, step: o.step ?? null, code: o.code ?? null, changed: typeof o.changed === 'boolean' ? o.changed : null, rotated: !!o.rotated, notices: (o.notices || []).map((n) => n.kind) })`;

export class Page {
  readonly name: string;
  session: CdpSession;
  constructor(name: string, session: CdpSession) {
    this.name = name;
    this.session = session;
  }

  eval<T>(expression: string, timeoutMs = 60_000): Promise<T> {
    return this.session.evaluate<T>(expression, { timeoutMs });
  }

  hookReady() {
    return this.eval<boolean>(`typeof ${HOOK} === 'object' && ${HOOK} !== null`);
  }

  status() {
    return this.eval<StatusLite>(
      `(() => { const s = ${HOOK}.status(); const lite = ${OUTCOME_LITE_JS}; return { mode: s.mode, unavailableReason: s.unavailableReason, syncing: s.syncing, conflict: s.conflict, configError: s.configError, deviceId: s.deviceId, loadWarning: s.loadWarning, joinBackupPath: s.joinBackupPath, lastOutcome: lite(s.lastOutcome), notices: (s.notices || []).map((n) => ({ kind: n.kind, records: n.records })) }; })()`,
    );
  }

  syncNow(timeoutMs = 60_000) {
    return this.eval<OutcomeLite | null>(`${HOOK}.syncNow().then(${OUTCOME_LITE_JS})`, timeoutMs);
  }

  /** 像畫面一樣改資料；fn 是 (d) => 新資料 的原始碼 */
  apply(fnSource: string) {
    return this.eval<void>(`(() => { ${HOOK}.apply(${fnSource}); })()`);
  }

  /** 在 currentData() 上執行 fn（原始碼），回傳結果 */
  data<T>(fnSource: string) {
    return this.eval<T>(`(() => { const d = ${HOOK}.currentData(); return d ? (${fnSource})(d) : null; })()`);
  }

  noteTitles() {
    return this.data<string[]>(`(d) => d.notes.map((n) => n.title)`);
  }

  tickets() {
    return this.data<number>(`(d) => d.lotteryTickets`);
  }

  /** 畫面上看得到的文字有沒有包含 text */
  hasText(text: string) {
    return this.eval<boolean>(`document.body.innerText.includes(${J(text)})`);
  }

  /** 有沒有文字包含 text、看得到的按鈕（只看按鈕，說明文字裡剛好有同樣的字不算） */
  hasButton(text: string) {
    return this.eval<boolean>(
      `[...document.querySelectorAll('button, a, [role="button"]')].some((e) => e.offsetParent !== null && e.textContent.includes(${J(text)}))`,
    );
  }

  /** 點第一個文字包含 text、看得到的按鈕；回傳有沒有點到 */
  clickText(text: string) {
    return this.eval<boolean>(
      `(() => { const el = [...document.querySelectorAll('button, a, [role="button"]')].find((e) => e.offsetParent !== null && e.textContent.includes(${J(text)})); if (!el) return false; el.click(); return true; })()`,
    );
  }

  /** 點主選單的分頁（0 維度、1 規劃、2 獎勵庫、3 設定） */
  clickMainTab(index: number) {
    return this.eval<boolean>(`(() => { const b = document.querySelectorAll('nav button')[${index}]; if (!b) return false; b.click(); return true; })()`);
  }

  /** 確認對話框一律回答 answer（native confirm 會卡住 CDP） */
  stubConfirm(answer: boolean) {
    return this.eval<void>(`(() => { window.confirm = () => ${answer ? 'true' : 'false'}; window.alert = () => {}; })()`);
  }
}

// ── 資料修改（apply 用的原始碼）─────────────────────────────────────────────

const addNote = (id: string, title: string) =>
  `(d) => ({ ...d, notes: [{ id: ${J(id)}, title: ${J(title)}, content: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, ...d.notes] })`;
const renameNote = (id: string, title: string) =>
  `(d) => ({ ...d, notes: d.notes.map((n) => (n.id === ${J(id)} ? { ...n, title: ${J(title)}, updatedAt: new Date().toISOString() } : n)) })`;
const setTickets = (expr: string) => `(d) => ({ ...d, lotteryTickets: ${expr} })`;
const addDailyTask = (id: string, title: string) =>
  `(d) => ({ ...d, subTasks: [...d.subTasks, { id: ${J(id)}, title: ${J(title)}, type: 'daily', noTime: true, days: [0, 1, 2, 3, 4, 5, 6], completionCount: 0, rewardTickets: 1 }] })`;
const completeDaily = (taskId: string, recordId: string, title: string) =>
  `(d) => ({ ...d, lotteryTickets: d.lotteryTickets + 1, subTasks: d.subTasks.map((t) => (t.id === ${J(taskId)} ? { ...t, completionCount: (t.completionCount || 0) + 1 } : t)), taskHistory: [{ id: ${J(recordId)}, taskId: ${J(taskId)}, title: ${J(title)}, majorTaskTitle: '獨立任務', completedAt: new Date().toISOString(), type: 'daily', rewardTickets: 1 }, ...d.taskHistory] })`;

// ── 情境的執行環境 ──────────────────────────────────────────────────────────

export interface MockRequest {
  at: number;
  method: string;
  url: string;
  status: string;
}

export interface DavRequest extends MockRequestEntry {
  at: number;
}

export interface ScenarioResult {
  id: ScenarioId;
  title: string;
  /** manual：整個情境要人來做（自動化做不到） */
  status: 'pass' | 'fail' | 'skip' | 'manual';
  evidence: string[];
  /** 自動化做不到、要人看的步驟（PASS 的情境也可能有） */
  manual: string[];
  error?: string;
  ms: number;
}

const TITLES: Record<ScenarioId, string> = {
  S1: '手機先開、雲端是空的 → cloudEmpty，沒有 MKCOL／PUT',
  S2: '電腦轉換，手機立即同步加入（before-sync-join 快照、內容相同、身分檔在 no_backup）',
  S3: '輪流修改、同步，sync-compare → RESULT: identical',
  S4: '手機改完按 HOME → 10 秒內雲端 .lsync 的 saveNo 變大；電腦看得到',
  S5: '電腦修改，am start 叫回手機 → 自動同步到',
  S6: '手機改完放著 → 35 秒內上傳',
  S7: '假雲端停掉：offline（15 秒內）、離線存檔點 .pending、還原要先同步；假雲端回來後補傳',
  S8: '存檔點兩邊互通、還原前自動存檔點、刪除',
  S9: '資料檔壞掉 → 讀檔失敗畫面 → 載入最近一次自動備份 → 新代號，之後的修改照常合併',
  S10: 'formatVersion 99 → 警告、不存檔',
  S11: '欠 N 張、撤銷這一筆（跨裝置）',
  S12: '雲端換成另一組資料 → 手機只顯示「用雲端的」，選了之後一致',
  S13: '返回鍵的順序（視窗 → 小分頁 → 檢視 → 維度 → 離開）',
  S14: '安全區域（每個視窗）＋截圖（含深色模式）',
  S15: '正式版 debug 的雲端設定表單',
  S16: '外部連結用 Chrome 開',
  S17: '行動準則：兩台各記一次違反 → 合併、扣到欠券；手機撤銷一筆 → 電腦加回（跨裝置）',
  G1: '手機加圖片（importFromCache＋一次真的相片挑選器）→ 內容雜湊名、雲端 .e2ee 大小 n+44、電腦顯示、SHA 相同',
  G2: '電腦掃資料夾（新同步）→ 內容雜湊名 → 上傳；手機要顯示時才下載、naturalWidth > 0',
  G3: '兩邊加同名、內容不同的圖 → 兩個雜湊名，兩邊都顯示兩張',
  G4: 'PUT 傳到一半斷線（一般／--no-copy-move）→ 沒有正式檔；下一輪補完、暫存檔清掉',
  G5: '假雲端停掉 → 手機顯示「連上網路後會自動下載」；開回來 → 圖片出現',
  G6: '下載全部：Wi-Fi 設成計量（等於行動數據）照樣下載、不拒絕；有進度；中途強制停止後接著下載',
  G7: '假雲端的請求紀錄：沒有蓋掉或刪掉正式檔、沒有寫根目錄的 /gallery/',
  G8: '舊圖庫複製（舊版沙盒「上傳圖庫」→ copyLegacyGallery）：COPY、備援做法、主密碼不同、重跑不重複、根目錄一個位元組都沒變',
  G9: '資料裡是 C:\\ 的路徑 → 手機顯示「這張圖片只在電腦上」',
  G10: '怪檔名（中文、空白、#、%、~、Cat.JPG 和 cat.jpg）兩邊都對',
  G11: '大小上限：40 MB 手機下載得了；60 MB → TOO_LARGE、App 沒當掉；手機挑選 40 MB 拒絕',
  Z1: '電腦（新同步）匯出 zip → adb push → 手機還原（系統檔案挑選器）→ sync-compare＋圖庫相同',
  Z2: '手機匯出 zip → adb pull → 電腦還原 → 相同',
  Z3: '假雲端停掉時兩邊還原 → RESTORE_NEEDS_SYNC，什麼都沒變',
  Z4: '以前的資料夾備份：電腦新同步打開保留既有＋衝突訊息；沒打開照舊蓋掉',
  Z5: '匯出到一半取消 → 寫到一半的 zip 刪掉',
  Z6: '截斷、改過的 zip → 拒絕，什麼都沒變',
  Z7: 'Windows 壓縮的資料夾備份（檔案總管、PowerShell 5.1 與 7 的 Compress-Archive）→ 手機還原得了',
  Z8: '手機匯出時有圖片手機沒有 → D18 的詢問',
};

export interface Ctx {
  workDir: string;
  log: (line: string) => void;
  adb: Adb;
  app: TestApp;
  device: ChosenDevice;
  phone: Page;
  phonePort: number;
  desktop: Page | null;
  sandboxDir: string | null;
  mock: MockWebDavServer | null;
  mockRoot: string;
  requests: MockRequest[];
  /** 假雲端每個請求的結構化紀錄（G7 檢查有沒有蓋掉、刪掉不該動的檔） */
  davLog: DavRequest[];
  masterPassword: string | null;
  cleanup: Cleanup;
  /** 手機上一次自動同步（load、focus、idle）的時間，給 10 秒間隔判斷 */
  lastPhoneAutoSync: number;
  extras: Record<string, unknown>;
}

// ── 假雲端 ──

/** 假雲端的選項（G4 的 --no-copy-move、故障注入）；不給 = 一般的假雲端 */
export type MockOptions = Pick<MockWebDavOptions, 'allowCopyMove' | 'faults'>;

export async function startMock(ctx: Pick<Ctx, 'requests' | 'davLog' | 'log'>, root: string, options: MockOptions = {}): Promise<MockWebDavServer> {
  await assertMockPortFree();
  return startMockWebDav({
    ...options,
    root: assertSafeWorkDir(root),
    port: MOCK_PORT,
    log: (line) => {
      const m = /^(\S+) (\S+) -> (.+?)(?: \(\d+ ms\))?$/.exec(line);
      if (m) ctx.requests.push({ at: Date.now(), method: m[1], url: m[2], status: m[3] });
      ctx.log(`[mock] ${line}`);
    },
    onRequest: (entry) => ctx.davLog.push({ ...entry, at: Date.now() }),
  });
}

/** 換一個假雲端（同一個資料夾，選項不同）；關掉舊的再開新的 */
export async function restartMock(ctx: Ctx, options: MockOptions = {}): Promise<MockWebDavServer> {
  if (ctx.mock) await ctx.mock.close();
  ctx.mock = null;
  ctx.mock = await startMock(ctx, ctx.mockRoot, options);
  return ctx.mock;
}

export const writesSince = (ctx: Ctx, since: number) => ctx.requests.filter((r) => r.at >= since && ['MKCOL', 'PUT', 'DELETE', 'COPY', 'MOVE'].includes(r.method));

/** 雲端上某台的 .lsync 檔頭的 saveNo（沒有檔時 null） */
export function cloudSaveNo(ctx: Ctx, deviceId: string): number | null {
  if (!ctx.mock) return null;
  const file = path.join(ctx.mock.davDir, 'LifeSync', 'sync', `${deviceId}.lsync`);
  if (!fs.existsSync(file)) return null;
  try {
    return peekHeader(new Uint8Array(fs.readFileSync(file))).saveNo;
  } catch {
    return null;
  }
}

// ── 手機 ──

export async function attachPhone(ctx: Pick<Ctx, 'app' | 'adb' | 'phonePort' | 'log'>): Promise<Page> {
  const pid = await waitFor('App 的程序', () => ctx.app.pid(), { timeoutMs: 30_000 });
  const socket = `webview_devtools_remote_${pid}`;
  await waitFor('WebView 的除錯通道', async () => (await ctx.adb.shell('cat /proc/net/unix', { allowFail: true })).includes(socket), { timeoutMs: 30_000 });
  await ctx.adb.run(['forward', `tcp:${ctx.phonePort}`, `localabstract:${socket}`]);
  const { session, target } = await attachToPage(ctx.phonePort, { timeoutMs: 30_000, match: (t) => t.type === 'page' && /^https?:\/\/localhost/.test(t.url) });
  ctx.log(`[e2e] 手機 CDP：pid ${pid}，${target.url}`);
  const page = new Page('phone', session);
  await waitFor('手機的除錯掛鉤（window.__lifesyncSyncDebug）', () => page.hookReady(), { timeoutMs: 30_000 });
  return page;
}

/** 重新啟動 App（force-stop 後）並重新接上 CDP */
export async function relaunchPhone(ctx: Ctx, { stop = true } = {}) {
  await ctx.phone.session.close().catch(() => {});
  if (stop) await ctx.app.forceStop();
  await ctx.app.launch();
  ctx.phone = await attachPhone(ctx);
  ctx.lastPhoneAutoSync = Date.now();
}

/** 手機的 CDP 斷了（App 進背景再回來不會斷，被關掉才會）就重新接上；App 沒在跑時先打開 */
export async function ensurePhone(ctx: Ctx) {
  if (!ctx.phone.session.closed) return;
  if ((await ctx.app.pid()) === null) {
    await ctx.app.launch();
    ctx.lastPhoneAutoSync = Date.now();
  }
  ctx.phone = await attachPhone(ctx);
}

/** 一個情境失敗後，把共用的東西恢復成後面的情境要的樣子：假雲端開著、手機 App 開著並接上 CDP */
async function recover(ctx: Ctx) {
  if (!ctx.mock) ctx.mock = await startMock(ctx, ctx.mockRoot);
  await ensurePhone(ctx);
}

// ── 電腦沙盒 ──

export interface Sandbox {
  dir: string;
  page: Page;
  child: ChildProcess;
  stop: () => Promise<void>;
}

export function newSandboxDir(): string {
  const res = spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'scripts', 'dev-sandbox.ts'), '--no-launch'], { cwd: PROJECT_ROOT, encoding: 'utf-8' });
  const dir = res.stdout.trim().split(/\r?\n/).pop() ?? '';
  if (res.status !== 0 || !isSandboxDir(dir)) throw new Error(`建不起沙盒資料夾：${res.stderr.trim().slice(0, 300)}`);
  return assertSafeWorkDir(dir);
}

/** 沙盒裡給 zip 存檔／開檔對話框用的資料夾（electron/sandboxZipDialogs.ts；只有新同步的沙盒才有作用） */
export const zipDialogDirOf = (sandboxDir: string) => path.join(sandboxDir, 'zip-dialog');

/**
 * 開沙盒。newSync false：舊版（沒有 --new-sync，沒有除錯掛鉤，只等 window.electronAPI）。
 * 新同步的沙盒一律設 LIFESYNC_SANDBOX_ZIP_DIALOG_DIR（zip 的對話框改照 zip-dialog\next-dialog.json 回答，第 5 階段的 Z 情境用）
 */
export async function startSandbox(ctx: Pick<Ctx, 'workDir' | 'log' | 'cleanup'>, dir: string, label: string, { newSync = true } = {}): Promise<Sandbox> {
  assertSafeWorkDir(dir);
  if (!isSandboxDir(dir)) throw new Error(`不是 dev-sandbox.ts 建的沙盒：${dir}`);
  const port = await freePort();
  const logFile = path.join(ctx.workDir, `sandbox-${label}.log`);
  const out = fs.openSync(logFile, 'a');
  const args = [path.join(PROJECT_ROOT, 'scripts', 'dev-sandbox.ts'), '--reuse', dir, '--built', ...(newSync ? ['--new-sync'] : []), '--debug-port', String(port)];
  const env = { ...process.env };
  delete env[SANDBOX_ZIP_DIALOG_ENV];
  if (newSync) {
    fs.mkdirSync(zipDialogDirOf(dir), { recursive: true });
    env[SANDBOX_ZIP_DIALOG_ENV] = zipDialogDirOf(dir);
  }
  ctx.log(`[e2e] 沙盒 ${label}：node ${args.slice(1).join(' ')}（紀錄：${logFile}）`);
  const child = spawn(process.execPath, args, { cwd: PROJECT_ROOT, stdio: ['ignore', out, out], windowsHide: true, env });
  fs.closeSync(out);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    killTree(child);
    await waitExit(child, 5_000);
  };
  const remove = ctx.cleanup.add(`關掉沙盒 ${label}`, stop);
  child.once('exit', () => remove());
  // 第一次可能要先 vite build（電腦版），等久一點
  const { session } = await attachToPage(port, { timeoutMs: 240_000, match: (t) => t.type === 'page' && t.url.startsWith('file:') });
  const page = new Page(`desktop-${label}`, session);
  if (newSync) await waitFor(`沙盒 ${label} 的除錯掛鉤`, () => page.hookReady(), { timeoutMs: 60_000 });
  else await waitFor(`沙盒 ${label} 的 window.electronAPI`, () => page.eval<boolean>(`typeof window.electronAPI === 'object'`), { timeoutMs: 60_000 });
  return { dir, page, child, stop };
}

// ── 比較 ──

export function adbRunnerFor(ctx: Pick<Ctx, 'adb'>): AdbRunner {
  return (args) => {
    // sync-compare 給的參數已經含 -s <序號>
    const res = spawnSync(ctx.adb.exe, args, { maxBuffer: 64 * 1024 * 1024 });
    if (res.status !== 0) throw new Error(`adb failed: ${res.stderr?.toString().slice(0, 200)}`);
    return res.stdout;
  };
}

export async function compareWithPhone(ctx: Ctx, sandboxDir: string, expectTickets: number | null = null): Promise<CompareReport> {
  const phoneSide: CompareSide = { kind: 'adb', appId: TEST_APP_ID, serial: ctx.device.serial };
  return compareSides({ kind: 'sandbox', dir: sandboxDir }, phoneSide, { cloudDavDir: ctx.mock?.davDir ?? null, masterPassword: ctx.masterPassword, expectTickets }, adbRunnerFor(ctx));
}

/** 兩邊輪流同步到 sync-compare 說一模一樣（最多 rounds 輪）；回傳最後的報告 */
export async function syncUntilIdentical(ctx: Ctx, desktop: Page, sandboxDir: string, rounds = 4, expectTickets: number | null = null): Promise<CompareReport> {
  let report: CompareReport | null = null;
  for (let i = 0; i < rounds; i++) {
    await desktop.syncNow();
    await ctx.phone.syncNow();
    await desktop.syncNow();
    await sleep(800);
    report = await compareWithPhone(ctx, sandboxDir, expectTickets);
    if (report.ok) return report;
  }
  return report as CompareReport;
}

// ── 情境 ────────────────────────────────────────────────────────────────────

/** ev：證據（每一行一件事）；manual：自動化做不到、要人看的步驟 */
export type ScenarioFn = (ctx: Ctx, ev: string[], manual: string[]) => Promise<void>;

export const desktopOf = (ctx: Ctx): Page => {
  if (!ctx.desktop || !ctx.sandboxDir) throw new Skip('電腦沙盒沒有開（S2 沒有成功）');
  return ctx.desktop;
};

const scenarios: Record<Exclude<ScenarioId, GalleryScenarioId>, ScenarioFn> = {
  async S1(ctx, ev) {
    // 開 App 時就會同步一次（trigger 'load'）；再按一次「立即同步」
    const first = await waitFor('手機第一次同步的結果', async () => (await ctx.phone.status()).lastOutcome, { timeoutMs: 30_000 });
    ev.push(`開 App 時的同步：${first.status}/${first.reason}`);
    const manual = await ctx.phone.syncNow();
    ev.push(`立即同步：${manual?.status}/${manual?.reason}`);
    const st = await ctx.phone.status();
    ev.push(`mode ${st.mode}`);
    const writes = writesSince(ctx, 0);
    ev.push(`假雲端收到的請求 ${ctx.requests.length} 個：${[...new Set(ctx.requests.map((r) => r.method))].join(',') || '(沒有)'}；會寫入的 ${writes.length} 個`);
    check(first.status === 'blocked' && first.reason === 'cloudEmpty', '開 App 時的同步不是 blocked/cloudEmpty');
    check(manual?.status === 'blocked' && manual.reason === 'cloudEmpty', '立即同步不是 blocked/cloudEmpty');
    check(st.mode === 'unconverted', '手機應該還沒轉換');
    check(writes.length === 0, `雲端是空的時手機不該寫任何東西：${writes.map((w) => `${w.method} ${w.url}`).join('; ')}`);
    check(fs.readdirSync(ctx.mock!.davDir).length === 0, '假雲端的資料夾應該還是空的');
  },

  async S2(ctx, ev) {
    ctx.sandboxDir = newSandboxDir();
    const sandbox = await startSandbox(ctx, ctx.sandboxDir, 'A');
    ctx.desktop = sandbox.page;
    ctx.extras.sandboxA = sandbox;
    const converted = await waitFor('電腦第一次同步（轉換）', async () => {
      const o = (await sandbox.page.status()).lastOutcome;
      return o && o.status !== 'offline' ? o : null;
    }, { timeoutMs: 60_000 });
    ev.push(`電腦：${converted.status} started=${converted.started}`);
    check(converted.status === 'synced' && converted.started === 'convert', '電腦第一次同步應該是轉換');
    const join = await ctx.phone.syncNow();
    ev.push(`手機立即同步：${join?.status} started=${join?.started}`);
    check(join?.status === 'synced' && join.started === 'join', '手機應該加入雲端那組');
    const st = await ctx.phone.status();
    ev.push(`手機 joinBackupPath=${st.joinBackupPath}，deviceId=${st.deviceId}`);
    check(st.joinBackupPath && /^backups\/snapshot-.*before-sync-join/.test(st.joinBackupPath), 'joinBackupPath 應該是 backups/snapshot-…before-sync-join');
    const backups = await ctx.app.list('files/backups');
    check(backups.includes(st.joinBackupPath.replace(/^backups\//, '')), `快照檔不在 files/backups：${backups.join(',')}`);
    const noBackup = await ctx.app.list('no_backup');
    const filesTop = await ctx.app.list('files');
    ev.push(`no_backup：${noBackup.join(',')}；files：${filesTop.join(',')}`);
    check(noBackup.includes('lifesync-sync-device.json'), '身分檔應該在 no_backup/');
    check(!filesTop.includes('lifesync-sync-device.json'), '身分檔不該在 files/');
    const report = await syncUntilIdentical(ctx, sandbox.page, ctx.sandboxDir, 2);
    ev.push(report.ok ? 'sync-compare：RESULT: identical' : `sync-compare：${report.problems.join('; ')}`);
    check(report.content.identical, '加入後兩邊內容應該一樣');
    check(report.ok, 'sync-compare 不是 identical');
  },

  async S3(ctx, ev) {
    const desktop = desktopOf(ctx);
    for (let i = 1; i <= 3; i++) {
      await desktop.apply(addNote(`e2e-d${i}`, `電腦第 ${i} 筆`));
      const d1 = await desktop.syncNow();
      const p1 = await ctx.phone.syncNow();
      check(d1?.status === 'synced' && p1?.status === 'synced', `第 ${i} 輪：同步沒成功（電腦 ${d1?.status}、手機 ${p1?.status}）`);
      check((await ctx.phone.noteTitles())?.includes(`電腦第 ${i} 筆`), `第 ${i} 輪：手機沒收到電腦的筆記`);
      await ctx.phone.apply(addNote(`e2e-p${i}`, `手機第 ${i} 筆`));
      await ctx.phone.apply(renameNote(`e2e-d${i}`, `電腦第 ${i} 筆（手機改過）`));
      const p2 = await ctx.phone.syncNow();
      const d2 = await desktop.syncNow();
      check(p2?.status === 'synced' && d2?.status === 'synced', `第 ${i} 輪：第二次同步沒成功`);
      const titles = (await desktop.noteTitles()) ?? [];
      check(titles.includes(`手機第 ${i} 筆`) && titles.includes(`電腦第 ${i} 筆（手機改過）`), `第 ${i} 輪：電腦沒收到手機的修改`);
      ev.push(`第 ${i} 輪：兩邊都收到`);
    }
    const report = await syncUntilIdentical(ctx, desktop, ctx.sandboxDir!);
    ev.push(...formatReport(report).split('\n').filter((l) => /^RESULT|content identical|shared sync meta identical/.test(l)));
    check(report.ok, `sync-compare：${report.problems.join('; ')}`);
  },

  async S4(ctx, ev) {
    const desktop = desktopOf(ctx);
    const phoneId = (await ctx.phone.status()).deviceId!;
    const before = cloudSaveNo(ctx, phoneId);
    await ctx.phone.apply(addNote('e2e-bg', '進背景前寫的'));
    const t0 = Date.now();
    await ctx.app.key('KEYCODE_HOME');
    const after = await waitFor('手機的 .lsync saveNo 變大', async () => {
      const n = cloudSaveNo(ctx, phoneId);
      return n !== null && (before === null || n > before) ? n : null;
    }, { timeoutMs: 10_000, intervalMs: 250 });
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    ev.push(`按 HOME 後 ${secs} 秒，雲端 saveNo ${before} → ${after}`);
    const d = await desktop.syncNow();
    check(d?.status === 'synced', '電腦同步沒成功');
    check((await desktop.noteTitles())?.includes('進背景前寫的'), '電腦沒看到手機進背景前的修改');
    ev.push('電腦看得到');
    ctx.extras.s4BackgroundAt = Date.now();
  },

  async S5(ctx, ev) {
    const desktop = desktopOf(ctx);
    // 手機要在背景（S4 留下的，或現在按 HOME）
    if ((await ctx.app.resumedPackage()) === TEST_APP_ID) await ctx.app.key('KEYCODE_HOME');
    await desktop.apply(addNote('e2e-resume', '電腦寫、手機回前景時收到'));
    const d = await desktop.syncNow();
    check(d?.status === 'synced', '電腦同步沒成功');
    // 前景同步最少隔 10 秒（進背景那次不算，B14）
    const wait = Math.max(0, ctx.lastPhoneAutoSync + 11_000 - Date.now());
    if (wait) await sleep(wait);
    const t0 = Date.now();
    await ctx.app.launch();
    await ensurePhone(ctx);
    await waitFor('手機回前景後收到電腦的修改', async () => (await ctx.phone.noteTitles())?.includes('電腦寫、手機回前景時收到'), { timeoutMs: 20_000 });
    ctx.lastPhoneAutoSync = Date.now();
    ev.push(`am start 後 ${((Date.now() - t0) / 1000).toFixed(1)} 秒收到（沒有按立即同步）`);
  },

  async S6(ctx, ev) {
    const desktop = desktopOf(ctx);
    const phoneId = (await ctx.phone.status()).deviceId!;
    // 等回前景那次同步跑完，免得量到它
    await waitFor('手機沒有在同步', async () => !(await ctx.phone.status()).syncing, { timeoutMs: 20_000 });
    await sleep(1_500);
    const before = cloudSaveNo(ctx, phoneId);
    const t0 = Date.now();
    await ctx.phone.apply(addNote('e2e-idle', '放著不動自動上傳'));
    const after = await waitFor('手機放著不動後上傳', async () => {
      const n = cloudSaveNo(ctx, phoneId);
      return n !== null && before !== null && n > before ? n : null;
    }, { timeoutMs: 35_000, intervalMs: 500 });
    const secs = (Date.now() - t0) / 1000;
    ev.push(`修改後 ${secs.toFixed(1)} 秒上傳（saveNo ${before} → ${after}）`);
    check(secs >= 25, `太早上傳了（${secs.toFixed(1)} 秒），可能不是「最後一次修改後 30 秒」那次`);
    await desktop.syncNow();
    check((await desktop.noteTitles())?.includes('放著不動自動上傳'), '電腦沒看到');
  },

  async S7(ctx, ev) {
    // 假雲端停掉（這個情境不管成功失敗，最後一定把它開回來，見 recover）
    await ctx.mock!.close();
    ctx.mock = null;
    const t0 = Date.now();
    const off = await ctx.phone.syncNow(30_000);
    const secs = (Date.now() - t0) / 1000;
    ev.push(`假雲端停掉後同步：${off?.status}（${off?.step}/${off?.code}），${secs.toFixed(1)} 秒（WebDav 外掛的連線逾時是 15 秒）`);
    check(off?.status === 'offline', '應該是 offline');
    // 模擬器連 10.0.2.2 上沒人聽的連接埠時，要等外掛的 15 秒連線逾時；加 1 秒給 CDP 來回
    check(secs <= OFFLINE_LIMIT_S, `超過 ${OFFLINE_LIMIT_S} 秒才知道連不上`);
    const sp = await ctx.phone.eval<{ status: string; uploaded?: boolean; id?: string } | null>(
      `${HOOK}.createSavepoint('e2e-offline').then((r) => r && { status: r.status, uploaded: r.uploaded, id: r.savepoint && r.savepoint.id })`,
    );
    ev.push(`離線建存檔點：${sp?.status} uploaded=${sp?.uploaded}`);
    check(sp?.status === 'created' && sp.uploaded === false && sp.id, '離線時應該建在本機、標等待上傳');
    const local = await ctx.app.list('files/sync-savepoints');
    const pending = local.filter((n) => n.endsWith('.pending'));
    ev.push(`files/sync-savepoints：${local.length} 個檔，.pending ${pending.length} 個`);
    check(pending.some((n) => n.startsWith(sp.id!)), '沒有 .pending 記號');
    const restore = await ctx.phone.eval<{ ok: boolean; code?: string }>(`${HOOK}.restorePoint(${J(sp.id)}).then((r) => ({ ok: r.ok, code: r.code }))`);
    ev.push(`離線還原：ok=${restore.ok} code=${restore.code}`);
    check(!restore.ok && restore.code === 'RESTORE_NEEDS_SYNC', '離線時還原應該是 RESTORE_NEEDS_SYNC');
    // 假雲端回來（同一個資料夾）
    ctx.mock = await startMock(ctx, ctx.mockRoot);
    const t1 = Date.now();
    const back = await ctx.phone.syncNow();
    ev.push(`假雲端回來後同步：${back?.status}`);
    check(back?.status === 'synced', '假雲端回來後應該同步成功');
    const uploaded = ctx.requests.filter((r) => r.at >= t1 && r.method === 'PUT' && r.url.includes('/LifeSync/savepoints/'));
    const after = await ctx.app.list('files/sync-savepoints');
    ev.push(`補傳存檔點的 PUT ${uploaded.length} 個；之後 .pending ${after.filter((n) => n.endsWith('.pending')).length} 個`);
    check(uploaded.length > 0, '沒有補傳存檔點');
    check(!after.some((n) => n.startsWith(sp.id!) && n.endsWith('.pending')), '.pending 記號沒拿掉');
    ctx.extras.offlineSavepoint = sp.id;
  },

  async S8(ctx, ev) {
    const desktop = desktopOf(ctx);
    await desktop.apply(addNote('e2e-sp-before', '存檔點裡有這筆'));
    const dsp = await desktop.eval<{ status: string; uploaded?: boolean; id?: string } | null>(
      `${HOOK}.createSavepoint('e2e-desktop-sp').then((r) => r && { status: r.status, uploaded: r.uploaded, id: r.savepoint && r.savepoint.id })`,
    );
    ev.push(`電腦建存檔點：${dsp?.status} uploaded=${dsp?.uploaded}`);
    check(dsp?.status === 'created' && dsp.uploaded && dsp.id, '電腦存檔點沒建好');
    // 存檔點之後再改，還原後應該不見
    await desktop.apply(addNote('e2e-sp-after', '存檔點之後才加的'));
    await desktop.syncNow();
    const listJs = `${HOOK}.listRestorePoints().then((l) => l && l.points.map((p) => ({ id: p.id, type: p.type, kind: p.kind ?? null, name: p.name ?? null, cloud: p.cloud ?? null, local: p.local ?? null, pending: p.pending ?? null })))`;
    type P = { id: string; type: string; kind: string | null; name: string | null; cloud: boolean | null; local: boolean | null; pending: boolean | null };
    const phoneList = (await ctx.phone.eval<P[] | null>(listJs)) ?? [];
    const seen = phoneList.find((p) => p.id === dsp.id);
    ev.push(`手機的還原清單有電腦的存檔點：${!!seen}（cloud=${seen?.cloud}）`);
    check(seen?.cloud, '手機看不到電腦的存檔點');
    const psp = await ctx.phone.eval<{ status: string; uploaded?: boolean; id?: string } | null>(
      `${HOOK}.createSavepoint('e2e-phone-sp').then((r) => r && { status: r.status, uploaded: r.uploaded, id: r.savepoint && r.savepoint.id })`,
    );
    check(psp?.status === 'created' && psp.uploaded && psp.id, '手機存檔點沒建好');
    const desktopList = (await desktop.eval<P[] | null>(listJs)) ?? [];
    check(desktopList.some((p) => p.id === psp.id && p.cloud), '電腦看不到手機的存檔點');
    ev.push('電腦的還原清單有手機的存檔點');
    // 手機還原電腦的存檔點
    const autoBefore = phoneList.filter((p) => p.kind && p.kind !== 'manual').length;
    const restored = await ctx.phone.eval<{ ok: boolean; code?: string; error?: string; snapshotPath?: string | null }>(
      `${HOOK}.restorePoint(${J(dsp.id)}).then((r) => r)`,
      90_000,
    );
    ev.push(`手機還原電腦的存檔點：ok=${restored.ok}${restored.ok ? `，快照 ${restored.snapshotPath}` : `（${restored.code} ${restored.error}）`}`);
    check(restored.ok, '還原失敗');
    const titles = (await ctx.phone.noteTitles()) ?? [];
    check(titles.includes('存檔點裡有這筆') && !titles.includes('存檔點之後才加的'), '還原後的內容不對');
    const phoneAfter = (await ctx.phone.eval<P[] | null>(listJs)) ?? [];
    const autos = phoneAfter.filter((p) => p.kind && p.kind !== 'manual');
    ev.push(`還原前的自動存檔點：${autoBefore} → ${autos.length}（kind ${[...new Set(autos.map((p) => p.kind))].join(',')}）`);
    check(autos.length > autoBefore, '沒有建「還原前」的自動存檔點');
    await desktop.syncNow();
    const dTitles = (await desktop.noteTitles()) ?? [];
    check(dTitles.includes('存檔點裡有這筆') && !dTitles.includes('存檔點之後才加的'), '電腦沒跟著還原');
    ev.push('電腦也回到存檔點的內容');
    // 刪除（手機同步設計「存檔點」：先刪雲端那份；本機有、雲端那份不見了的照樣列成「只在這台」）
    const delJs = (id: string) => `${HOOK}.deleteSavepoint(${J(id)}).then((r) => r && { status: r.status, local: r.local ?? null, cloud: r.cloud ?? null })`;
    type Del = { status: string; local: boolean | null; cloud: boolean | null } | null;
    const cloudCopy = () => fs.existsSync(path.join(ctx.mock!.davDir, 'LifeSync', 'savepoints', psp.id!));
    check(cloudCopy(), '手機的存檔點不在雲端上');
    const del = await desktop.eval<Del>(delJs(psp.id));
    ev.push(`電腦刪手機建的存檔點：${del?.status}（本機 ${del?.local}、雲端 ${del?.cloud}）；雲端那份${cloudCopy() ? '還在' : '不見了'}`);
    check(del?.status === 'deleted' && del.cloud && !cloudCopy(), '電腦刪存檔點：雲端那份應該刪掉');
    check(!((await desktop.eval<P[] | null>(listJs)) ?? []).some((p) => p.id === psp.id), '電腦的清單還有刪掉的存檔點');
    const onPhone = ((await ctx.phone.eval<P[] | null>(listJs)) ?? []).find((p) => p.id === psp.id);
    ev.push(`手機的清單：${onPhone ? `還有（本機 ${onPhone.local}、雲端 ${onPhone.cloud}，設計如此：列成「只在這台」）` : '沒有了'}`);
    check(onPhone && onPhone.local && !onPhone.cloud, '手機自己那份應該留著、標成只在這台');
    const del2 = await ctx.phone.eval<Del>(delJs(psp.id));
    const phoneFinal = (await ctx.phone.eval<P[] | null>(listJs)) ?? [];
    const localFiles = await ctx.app.list('files/sync-savepoints');
    ev.push(`手機再刪自己那份：${del2?.status}（本機 ${del2?.local}）；之後兩台的清單都沒有，手機的 sync-savepoints 也沒有`);
    check(del2?.status === 'deleted' && !phoneFinal.some((p) => p.id === psp.id) && !localFiles.some((n) => n.startsWith(psp.id!)), '手機刪自己的存檔點沒刪乾淨');
    const report = await syncUntilIdentical(ctx, desktop, ctx.sandboxDir!);
    check(report.ok, `sync-compare：${report.problems.join('; ')}`);
    ev.push('sync-compare：RESULT: identical');
  },

  async S9(ctx, ev) {
    const desktop = desktopOf(ctx);
    const oldId = (await ctx.phone.status()).deviceId;
    await ctx.app.forceStop();
    await ctx.app.writeFile('files/lifesync-data.json', Buffer.from('{"this is": not json', 'utf-8'), ctx.workDir);
    await relaunchPhone(ctx, { stop: false });
    const st = await waitFor('讀檔失敗', async () => {
      const s = await ctx.phone.status();
      return s.mode === 'unavailable' ? s : null;
    }, { timeoutMs: 20_000 });
    ev.push(`讀檔：${st.mode}/${st.unavailableReason}`);
    await waitFor('讀檔失敗畫面的按鈕', () => ctx.phone.hasText('載入最近一次自動備份'), { timeoutMs: 15_000 });
    await ctx.app.screencap(path.join(ctx.workDir, 'S9-load-error.png'));
    // 沒有 _sync 的備份時會問要不要兩台一起回去：回答不要（只加入雲端那組）
    await ctx.phone.stubConfirm(false);
    check(await ctx.phone.clickText('載入最近一次自動備份'), '點不到「載入最近一次自動備份」');
    const active = await waitFor('從備份開好', async () => {
      const s = await ctx.phone.status();
      return s.mode === 'active' && s.deviceId ? s : null;
    }, { timeoutMs: 30_000 });
    ev.push(`裝置代號 ${oldId} → ${active.deviceId}`);
    check(active.deviceId !== oldId, '從備份開檔後應該換新的裝置代號');
    const files = await ctx.app.list('files');
    const corrupt = files.filter((n) => /^lifesync-data\.corrupt-/.test(n));
    ev.push(`壞掉的檔保留成：${corrupt.join(',') || '(沒有)'}`);
    check(corrupt.length > 0, '壞掉的資料檔應該改名保留');
    await waitFor('手機同步完', async () => (await ctx.phone.status()).lastOutcome?.status === 'synced', { timeoutMs: 30_000 });
    await ctx.phone.apply(addNote('e2e-after-backup', '從備份開檔後寫的'));
    await desktop.apply(addNote('e2e-desktop-during', '電腦同時寫的'));
    const report = await syncUntilIdentical(ctx, desktop, ctx.sandboxDir!);
    const dTitles = (await desktop.noteTitles()) ?? [];
    const pTitles = (await ctx.phone.noteTitles()) ?? [];
    check(dTitles.includes('從備份開檔後寫的') && pTitles.includes('電腦同時寫的'), '之後的修改沒有互相合併');
    check(report.ok, `sync-compare：${report.problems.join('; ')}`);
    ev.push('之後兩邊的修改都合併了；sync-compare：RESULT: identical');
  },

  async S10(ctx, ev) {
    await ctx.app.forceStop();
    const original = await ctx.app.readFile('files/lifesync-data.json');
    const data = JSON.parse(original.toString('utf-8').trimStart()) as { _sync?: { formatVersion?: number } };
    check(data._sync, '資料檔沒有 _sync');
    data._sync.formatVersion = 99;
    const tooNew = Buffer.from(JSON.stringify(data), 'utf-8');
    await ctx.app.writeFile('files/lifesync-data.json', tooNew, ctx.workDir);
    try {
      await relaunchPhone(ctx, { stop: false });
      const st = await waitFor('開檔', async () => {
        const s = await ctx.phone.status();
        return s.mode !== 'loading' ? s : null;
      }, { timeoutMs: 20_000 });
      ev.push(`開檔：${st.mode}/${st.unavailableReason}；警告：${st.loadWarning ? '有' : '沒有'}`);
      check(st.mode === 'unavailable' && st.unavailableReason === 'formatTooNew', '應該是 unavailable/formatTooNew');
      check(st.loadWarning, '應該有開檔警告');
      const shown = await waitFor('畫面上的警告', () => ctx.phone.hasText('比較新版本的 LifeSync'), { timeoutMs: 10_000 }).catch(() => false);
      ev.push(`畫面顯示警告：${shown}`);
      await ctx.app.screencap(path.join(ctx.workDir, 'S10-format-too-new.png'));
      await ctx.phone.apply(addNote('e2e-too-new', '不該存進去'));
      await sleep(3_000);
      const now = await ctx.app.readFile('files/lifesync-data.json');
      ev.push(`改資料 3 秒後資料檔${now.equals(tooNew) ? '沒變' : '變了'}`);
      check(now.equals(tooNew), '格式太新時不該存檔');
      const sync = await ctx.phone.syncNow();
      ev.push(`立即同步：${sync === null ? 'null（不同步）' : sync.status}`);
      check(sync === null, '格式太新時不該同步');
      check(shown, '畫面上沒有警告');
    } finally {
      // 換回原本的資料檔，給後面的情境用
      await ctx.app.forceStop();
      await ctx.app.writeFile('files/lifesync-data.json', original, ctx.workDir);
      await relaunchPhone(ctx, { stop: false });
      await waitFor('換回原本的資料檔後開好', async () => (await ctx.phone.status()).mode === 'active', { timeoutMs: 20_000 });
    }
  },

  async S11(ctx, ev) {
    const desktop = desktopOf(ctx);
    await desktop.apply(setTickets('0'));
    await desktop.apply(addDailyTask('e2e-dup-task', '兩台都完成的每日任務'));
    let report = await syncUntilIdentical(ctx, desktop, ctx.sandboxDir!);
    check(report.ok, `準備：sync-compare：${report.problems.join('; ')}`);
    const startTickets = await ctx.phone.tickets();
    check(startTickets === 0, `準備：手機券數應該是 0（實際 ${startTickets}）`);
    // 兩台各完成一次（中間不同步）
    await desktop.apply(completeDaily('e2e-dup-task', 'e2e-dup-desktop', '兩台都完成的每日任務'));
    await ctx.phone.apply(completeDaily('e2e-dup-task', 'e2e-dup-phone', '兩台都完成的每日任務'));
    await desktop.syncNow();
    const merged = await ctx.phone.syncNow();
    ev.push(`手機合併：${merged?.status}，提醒 ${merged?.notices.join(',') || '(沒有)'}`);
    check(merged?.notices.includes('duplicateCompletion'), '應該提醒重複完成');
    await desktop.syncNow();
    check((await desktop.tickets()) === 2 && (await ctx.phone.tickets()) === 2, '兩台各完成一次後券數應該是 2');
    // 電腦花掉 2 張
    await desktop.apply(setTickets('d.lotteryTickets - 2'));
    await desktop.syncNow();
    await ctx.phone.syncNow();
    check((await ctx.phone.tickets()) === 0, '電腦花掉 2 張後手機應該是 0');
    // 手機在設定頁按「撤銷這一筆」
    await ctx.phone.clickMainTab(3);
    await ctx.phone.stubConfirm(true);
    await waitFor('設定頁的「撤銷這一筆」', () => ctx.phone.hasText('撤銷這一筆'), { timeoutMs: 15_000 });
    await ctx.app.screencap(path.join(ctx.workDir, 'S11-duplicate.png'));
    check(await ctx.phone.clickText('撤銷這一筆'), '點不到「撤銷這一筆」');
    await waitFor('撤銷後券數變 -1', async () => (await ctx.phone.tickets()) === -1, { timeoutMs: 10_000 });
    const left = await ctx.phone.data<number>(`(d) => d.taskHistory.filter((h) => h.taskId === 'e2e-dup-task').length`);
    ev.push(`手機撤銷一筆：券 -1，這個任務剩 ${left} 筆完成紀錄`);
    check(left === 1, '撤銷後應該剩一筆');
    report = await syncUntilIdentical(ctx, desktop, ctx.sandboxDir!, 4, -1);
    check((await desktop.tickets()) === -1, '電腦的券數應該也是 -1');
    await ctx.phone.clickMainTab(2);
    await desktop.clickMainTab(2);
    const phoneOwes = await waitFor('手機獎勵庫顯示欠 1 張', () => ctx.phone.hasText('欠 1 張'), { timeoutMs: 10_000 }).catch(() => false);
    const desktopOwes = await waitFor('電腦獎勵庫顯示欠 1 張', () => desktop.hasText('欠 1 張'), { timeoutMs: 10_000 }).catch(() => false);
    await ctx.app.screencap(path.join(ctx.workDir, 'S11-owed.png'));
    ev.push(`「欠 1 張」：手機 ${phoneOwes}、電腦 ${desktopOwes}`);
    check(phoneOwes && desktopOwes, '獎勵庫沒有顯示「欠 1 張」');
    check(report.ok, `sync-compare（預期 -1 張）：${report.problems.join('; ')}`);
    ev.push('sync-compare --expect-tickets -1：RESULT: identical');
    await ctx.phone.clickMainTab(0);
    await desktop.clickMainTab(0);
  },

  async S12(ctx, ev) {
    const desktopA = ctx.extras.sandboxA as Sandbox | undefined;
    if (!desktopA) throw new Skip('沒有沙盒 A');
    // 換雲端的期間兩台都不要同步：關掉沙盒 A，手機 force-stop
    await desktopA.stop();
    ctx.desktop = null;
    await ctx.app.forceStop();
    // 另一個空的雲端上，沙盒 B 轉換出另一組資料
    await ctx.mock!.close();
    const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lifesync-mock-webdav-e2e2-${stamp()}-`));
    ctx.mock = await startMock(ctx, otherRoot);
    const dirB = newSandboxDir();
    const sandboxB = await startSandbox(ctx, dirB, 'B');
    const conv = await waitFor('沙盒 B 轉換', async () => (await sandboxB.page.status()).lastOutcome, { timeoutMs: 60_000 });
    check(conv.status === 'synced' && conv.started === 'convert', '沙盒 B 應該轉換出另一組資料');
    await sandboxB.page.apply(addNote('e2e-set-x', '另一組資料的筆記'));
    await sandboxB.page.syncNow();
    // 換回原本的雲端：B 看到另一組 → 選「用這台的」，原本那組移到 versions/
    await ctx.mock.close();
    ctx.mock = await startMock(ctx, ctx.mockRoot);
    const conflict = await sandboxB.page.syncNow();
    ev.push(`沙盒 B 在原本的雲端：${conflict?.status}/${conflict?.reason}`);
    check(conflict?.status === 'blocked' && conflict.reason === 'differentDataSet', '沙盒 B 應該看到另一組資料');
    const useLocal = await sandboxB.page.eval<OutcomeLite | null>(`${HOOK}.resolveConflict('useLocal').then(${OUTCOME_LITE_JS})`);
    ev.push(`沙盒 B 選「用這台的」：${useLocal?.status}`);
    check(useLocal?.status === 'synced', '沙盒 B 選了之後應該同步成功');
    // 手機開起來：雲端是另一組 → 要選
    await relaunchPhone(ctx, { stop: false });
    const st = await waitFor('手機看到另一組資料', async () => {
      const s = await ctx.phone.status();
      return s.lastOutcome ? s : null;
    }, { timeoutMs: 30_000 });
    ev.push(`手機開 App 的同步：${st.lastOutcome?.status}/${st.lastOutcome?.reason}，conflict=${st.conflict}`);
    check(st.conflict, '手機應該要用戶選');
    await ctx.phone.clickMainTab(3);
    await waitFor('設定頁的「用雲端的」按鈕', () => ctx.phone.hasButton('用雲端的'), { timeoutMs: 15_000 });
    const hasUseLocal = await ctx.phone.hasButton('用這台的');
    await ctx.app.screencap(path.join(ctx.workDir, 'S12-conflict.png'));
    ev.push(`手機設定頁：「用雲端的」有，「用這台的」${hasUseLocal ? '也有' : '沒有'}`);
    await ctx.phone.stubConfirm(true);
    check(await ctx.phone.clickText('用雲端的'), '點不到「用雲端的」');
    await waitFor('手機選了用雲端的之後同步完', async () => {
      const s = await ctx.phone.status();
      return !s.conflict && s.lastOutcome?.status === 'synced';
    }, { timeoutMs: 30_000 });
    check((await ctx.phone.noteTitles())?.includes('另一組資料的筆記'), '手機沒有換成雲端那組');
    const report = await syncUntilIdentical(ctx, sandboxB.page, dirB);
    ev.push(report.ok ? 'sync-compare（沙盒 B 對手機）：RESULT: identical' : `sync-compare：${report.problems.join('; ')}`);
    ctx.desktop = sandboxB.page;
    ctx.sandboxDir = dirB;
    ctx.extras.sandboxB = sandboxB;
    await ctx.phone.clickMainTab(0);
    check(report.ok, 'sync-compare 不是 identical');
    check(!hasUseLocal, '手機不該顯示「用這台的」（plan D11；WP10 還沒做的話會失敗）');
  },

  async S13(ctx, ev) {
    await ensurePhone(ctx);
    if ((await ctx.app.resumedPackage()) !== TEST_APP_ID) await ctx.app.launch();
    type BackState = { tab: string | null; taskSub: string | null; planView: string | null; editor: boolean };
    const state = () => ctx.phone.eval<BackState>(
      `({ tab: localStorage.getItem('activeTab'), taskSub: localStorage.getItem('taskSubTab'), planView: localStorage.getItem('planView'), editor: !!document.querySelector('input[placeholder="輸入筆記標題"]') })`,
    );
    // 規劃 → 計畫清單的「週曆」→ 生活筆記 → 打開一筆筆記（計畫清單記著停在週曆）
    check(await ctx.phone.clickMainTab(1), '點不到「規劃」');
    await sleep(500);
    check(await ctx.phone.clickText('計畫清單'), '點不到「計畫清單」');
    await sleep(300);
    check(await ctx.phone.clickText('週曆'), '點不到「週曆」');
    await sleep(300);
    check(await ctx.phone.clickText('生活筆記'), '點不到「生活筆記」');
    await sleep(500);
    check(await ctx.phone.eval<boolean>(`(() => { const b = document.querySelector('[aria-label="編輯筆記"]'); if (!b) return false; b.click(); return true; })()`), '沒有可以打開的筆記');
    await waitFor('筆記視窗打開', async () => (await state()).editor, { timeoutMs: 5_000 });
    const steps: string[] = [];
    const expectAfterBack = async (what: string, ok: (s: BackState) => boolean) => {
      await ctx.app.key('KEYCODE_BACK');
      const s = await waitFor(what, async () => {
        const v = await state();
        return ok(v) ? v : null;
      }, { timeoutMs: 5_000 });
      steps.push(`${what}（tab=${s.tab}, sub=${s.taskSub}, view=${s.planView}, editor=${s.editor}）`);
    };
    await expectAfterBack('1. 關掉筆記視窗，還在生活筆記', (s) => !s.editor && s.tab === 'tasks' && s.taskSub === 'note');
    await expectAfterBack('2. 回到計畫清單（停在記著的週曆）', (s) => s.tab === 'tasks' && s.taskSub === 'list' && s.planView === 'calendar');
    await expectAfterBack('3. 回到計畫清單的「清單」', (s) => s.tab === 'tasks' && s.taskSub === 'list' && s.planView === 'list');
    await expectAfterBack('4. 回到維度', (s) => s.tab === 'indicators');
    await ctx.app.key('KEYCODE_BACK');
    const left = await waitFor('5. 離開 App（縮到背景）', async () => ((await ctx.app.resumedPackage()) !== TEST_APP_ID ? true : null), { timeoutMs: 5_000 });
    steps.push(`5. 離開 App：${left}`);
    ev.push(...steps);
    await ctx.app.launch();
    await ensurePhone(ctx);
    const pid = await ctx.app.pid();
    ev.push(`回來後 App 還是同一個程序（沒有被關掉）：pid ${pid}`);
  },

  async S14(ctx, ev) {
    await ensurePhone(ctx);
    if ((await ctx.app.resumedPackage()) !== TEST_APP_ID) await ctx.app.launch();
    const insets = await ctx.phone.eval<{ top: string; bottom: string; appTop: string }>(
      `(() => { const cs = getComputedStyle(document.documentElement); const r = getComputedStyle(document.getElementById('root')); return { top: cs.getPropertyValue('--safe-area-inset-top').trim(), bottom: cs.getPropertyValue('--safe-area-inset-bottom').trim(), appTop: r.paddingTop }; })()`,
    );
    ev.push(`--safe-area-inset-top=${insets.top || '(沒有)'}，bottom=${insets.bottom || '(沒有)'}，#root padding-top=${insets.appTop}`);
    const originalNight = (await ctx.adb.shell('cmd uimode night', { allowFail: true })).trim();
    const shots: string[] = [];
    const problems: string[] = [];
    const overlayCheck = async (label: string) => {
      // 最上層的全螢幕視窗（內容區 = 面板裡最外層、可捲動的非表單元素，textarea 自己也會捲動但不算）。手機上它是「從下面滑上來的面板」（SHEET_BACKDROP 把外層留白清成 0、面板貼齊底部，
      // 讓開狀態列靠面板的 max-height、讓開導覽列靠內容區的底部留白），所以不能只量外層的 padding，要量面板和內容區：
      //  - 上：面板頂端不能在狀態列底下（外層留白＋面板離外層頂端的距離，直接用面板的 top 就等於兩者相加）
      //  - 下：面板底端到畫面底端的距離＋最底下那個可捲動內容區的底部留白，要 ≥ 導覽列高度（內容捲到底時不被導覽列蓋住）
      const r = await ctx.phone.eval<{ found: boolean; panelTop: number; panelBottom: number; padTop: number; padBottom: number; bodyPadBottom: number; hasBody: boolean; inset: number; insetBottom: number; height: number }>(
        `(() => { const cs = getComputedStyle(document.documentElement); const inset = parseFloat(cs.getPropertyValue('--safe-area-inset-top')) || 0; const insetBottom = parseFloat(cs.getPropertyValue('--safe-area-inset-bottom')) || 0; const roots = [...document.querySelectorAll('.fixed.inset-0')].filter((e) => getComputedStyle(e).position === 'fixed' && e.getBoundingClientRect().height > 0); const root = roots[roots.length - 1]; const empty = { found: false, panelTop: 0, panelBottom: 0, padTop: 0, padBottom: 0, bodyPadBottom: 0, hasBody: false, inset, insetBottom, height: innerHeight }; if (!root || !/(撰寫|編輯)筆記/.test(root.innerText)) return empty; const rs = getComputedStyle(root); const panel = root.firstElementChild || root; const rect = panel.getBoundingClientRect(); const scrollers = [...panel.querySelectorAll('*')].filter((e) => !e.matches('textarea, input, select') && /(auto|scroll)/.test(getComputedStyle(e).overflowY)); const body = scrollers[0]; return { found: true, panelTop: rect.top, panelBottom: rect.bottom, padTop: parseFloat(rs.paddingTop) || 0, padBottom: parseFloat(rs.paddingBottom) || 0, bodyPadBottom: body ? parseFloat(getComputedStyle(body).paddingBottom) || 0 : 0, hasBody: !!body, inset, insetBottom, height: innerHeight }; })()`,
      );
      if (!r.found) {
        problems.push(`${label}：找不到全螢幕視窗`);
        return;
      }
      const bottomGap = r.height - r.panelBottom;
      const bottomClear = bottomGap + (r.hasBody ? r.bodyPadBottom : 0) + r.padBottom;
      ev.push(`${label}：面板 ${r.panelTop.toFixed(0)}～${r.panelBottom.toFixed(0)}px／畫面高 ${r.height}px（狀態列 ${r.inset}px、導覽列 ${r.insetBottom}px）；外層留白 上 ${r.padTop}px／下 ${r.padBottom}px，內容區底部留白 ${r.hasBody ? `${r.bodyPadBottom}px` : '（沒有可捲動的內容區）'}，面板底端離畫面底端 ${bottomGap.toFixed(0)}px → 內容底下空 ${bottomClear.toFixed(0)}px`);
      if (r.panelTop < r.inset - 0.5) problems.push(`${label} 的面板頂端（${r.panelTop.toFixed(0)}px）被狀態列（${r.inset}px）蓋到`);
      if (bottomClear < r.insetBottom - 0.5) problems.push(`${label} 的內容底下只空 ${bottomClear.toFixed(0)}px，會被導覽列（${r.insetBottom}px）蓋到`);
    };
    try {
      for (const night of ['no', 'yes']) {
        await ctx.adb.shell(`cmd uimode night ${night}`, { allowFail: true });
        await sleep(1_500);
        await ensurePhone(ctx);
        const main = path.join(ctx.workDir, `S14-main-night-${night}.png`);
        await ctx.app.screencap(main);
        shots.push(main);
        await ctx.phone.clickMainTab(1);
        await sleep(400);
        await ctx.phone.clickText('生活筆記');
        await sleep(400);
        // 測試資料沒有任何筆記，所以開「撰寫新筆記」的編輯視窗（`[aria-label="編輯筆記"]` 在空清單裡不存在，以前點了沒反應、量到的是別的東西）
        check(await ctx.phone.clickText('撰寫新筆記'), '點不到「撰寫新筆記」');
        await sleep(800);
        await overlayCheck(`筆記視窗（深色 ${night}）`);
        const overlay = path.join(ctx.workDir, `S14-note-editor-night-${night}.png`);
        await ctx.app.screencap(overlay);
        shots.push(overlay);
        await ctx.app.key('KEYCODE_BACK');
        await sleep(400);
        await ctx.phone.clickMainTab(0);
      }
    } finally {
      // 模擬器是大家共用的：深色模式一定改回原本的
      const m = /Night mode:\s*(yes|no|auto|custom)/i.exec(originalNight);
      await ctx.adb.shell(`cmd uimode night ${m ? m[1].toLowerCase() : 'no'}`, { allowFail: true });
    }
    ev.push(`截圖：${shots.map((s) => path.basename(s)).join('、')}（在 ${ctx.workDir}）`);
    check(insets.top && parseFloat(insets.top) > 0, '沒有注入 --safe-area-inset-top（WP9 還沒做的話會失敗）');
    check(problems.length === 0, problems.join('；'));
  },

  async S15() {
    // 雲端設定表單只在正式版 App（com.lifesync.app）出現；測試版只顯示內建的測試設定、不能改（PhoneCloudSettings.tsx）。
    // 這支程式只准碰測試版（安全規則），所以 S15 要另外用正式版 debug App 手動測。
    throw new Skip('雲端設定表單只在正式版 App（com.lifesync.app）；這支程式只准碰測試版，S15 要用正式版 debug App 手動測');
  },

  async S16(ctx, ev) {
    await ensurePhone(ctx);
    if ((await ctx.app.resumedPackage()) !== TEST_APP_ID) await ctx.app.launch();
    // 不連真正的網站：把設定頁裡真的外部連結換成模擬器連得到的假雲端網址再點（target="_blank" 的處理照舊）
    const local = ctx.device.physical ? `http://127.0.0.1:${MOCK_PORT}/e2e-external-link` : `http://10.0.2.2:${MOCK_PORT}/e2e-external-link`;
    await ctx.phone.clickMainTab(3);
    await sleep(800);
    const how = await ctx.phone.eval<string>(
      `(() => { let a = document.querySelector('a[href^="http"][target="_blank"]'); let how = 'settings link'; if (!a) { a = document.createElement('a'); a.target = '_blank'; a.textContent = 'e2e'; document.body.appendChild(a); how = 'injected link'; } a.href = ${J(local)}; a.click(); return how; })()`,
    );
    const t0 = Date.now();
    const pkg = await waitFor('Chrome 到前景', async () => {
      const p = await ctx.app.resumedPackage();
      return p && p !== TEST_APP_ID ? p : null;
    }, { timeoutMs: 15_000 });
    const hit = await waitFor('Chrome 打開那個網址', async () => ctx.requests.some((r) => r.at >= t0 - 2_000 && r.url.includes('e2e-external-link')), { timeoutMs: 10_000 }).catch(() => false);
    await ctx.app.screencap(path.join(ctx.workDir, 'S16-external.png'));
    ev.push(`點了${how === 'settings link' ? '設定頁的外部連結（網址換成本機）' : '注入的連結'}；前景：${pkg}；假雲端收到那個網址：${hit}`);
    await ctx.app.launch();
    await ensurePhone(ctx);
    await ctx.phone.clickMainTab(0);
    check(/chrome/i.test(pkg), `前景不是 Chrome：${pkg}`);
  },
  async S17(ctx, ev) {
    const desktop = desktopOf(ctx);
    await ensurePhone(ctx);
    if ((await ctx.app.resumedPackage()) !== TEST_APP_ID) await ctx.app.launch();
    const RULE = '跨裝置測試的準則';
    const count = (page: Page) => page.data<number>(`(d) => d.ruleViolations.filter((v) => v.ruleId === 'e2e-rule').length`);
    // 在畫面上按這條準則的「記一次違反」（確認框一律按確定）
    const record = async (page: Page) => {
      await page.stubConfirm(true);
      check(await page.clickMainTab(1), '點不到「規劃」');
      await sleep(500);
      check(await page.clickText('行動準則'), '點不到「行動準則」');
      const clicked = await waitFor('「記一次違反」按鈕', () => page.eval<boolean>(
        `(() => { const t = [...document.querySelectorAll('textarea')].find((e) => e.value === ${J(RULE)}); const b = t && [...t.closest('.group').querySelectorAll('button')].find((e) => e.textContent.includes('記一次違反')); if (!b || b.disabled) return false; b.click(); return true; })()`,
      ), { timeoutMs: 10_000 });
      check(clicked, '點不到「記一次違反」');
    };
    await desktop.apply(setTickets('1'));
    await desktop.apply(`(d) => ({ ...d, rules: [{ id: 'e2e-rule', content: ${J(RULE)}, penaltyTickets: 3 }, ...d.rules] })`);
    let report = await syncUntilIdentical(ctx, desktop, ctx.sandboxDir!);
    check(report.ok, `準備：sync-compare：${report.problems.join('; ')}`);
    check((await ctx.phone.tickets()) === 1, '準備：手機券數應該是 1');
    // 兩台各記一次（中間不同步）：1 − 3 − 3 = −5
    await record(desktop);
    await waitFor('電腦記完券數 -2', async () => (await desktop.tickets()) === -2, { timeoutMs: 10_000 });
    await record(ctx.phone);
    await waitFor('手機記完券數 -2', async () => (await ctx.phone.tickets()) === -2, { timeoutMs: 10_000 });
    report = await syncUntilIdentical(ctx, desktop, ctx.sandboxDir!, 4, -5);
    const both = [await desktop.tickets(), await ctx.phone.tickets(), await count(desktop), await count(ctx.phone)];
    ev.push(`兩台各記一次後：電腦券 ${both[0]}、手機券 ${both[1]}；違反紀錄 電腦 ${both[2]} 筆、手機 ${both[3]} 筆`);
    check(report.ok, `sync-compare（預期 -5 張）：${report.problems.join('; ')}`);
    check(both[0] === -5 && both[1] === -5 && both[2] === 2 && both[3] === 2, '兩台各記一次後應該是 -5 張、2 筆紀錄');
    const shownTwice = await waitFor('手機顯示「已違反 2 次」', () => ctx.phone.hasText('已違反 2 次'), { timeoutMs: 10_000 }).catch(() => false);
    check(shownTwice, '手機沒有顯示「已違反 2 次」');
    // 手機在違反紀錄撤銷其中一筆 → 加回 3 張
    check(await ctx.phone.clickText('違反紀錄（'), '點不到「違反紀錄」');
    await sleep(500);
    await ctx.app.screencap(path.join(ctx.workDir, 'S17-violation-log.png'));
    const undone = await ctx.phone.eval<boolean>(
      `(() => { const row = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '撤銷' && b.parentElement.textContent.includes(${J(RULE)})); if (!row) return false; row.click(); return true; })()`,
    );
    check(undone, '點不到違反紀錄的「撤銷」');
    await waitFor('手機撤銷後券數 -2', async () => (await ctx.phone.tickets()) === -2, { timeoutMs: 10_000 });
    report = await syncUntilIdentical(ctx, desktop, ctx.sandboxDir!, 4, -2);
    const after = [await desktop.tickets(), await count(desktop)];
    ev.push(`手機撤銷一筆後：電腦券 ${after[0]}、紀錄 ${after[1]} 筆`);
    check(report.ok, `sync-compare（預期 -2 張）：${report.problems.join('; ')}`);
    check(after[0] === -2 && after[1] === 1, '撤銷後電腦應該是 -2 張、1 筆紀錄');
    await desktop.clickMainTab(2);
    const desktopOwes = await waitFor('電腦獎勵庫顯示欠 2 張', () => desktop.hasText('欠 2 張'), { timeoutMs: 10_000 }).catch(() => false);
    ev.push(`電腦獎勵庫「欠 2 張」：${desktopOwes}`);
    check(desktopOwes, '電腦獎勵庫沒有顯示「欠 2 張」');
    await ctx.phone.clickMainTab(0);
    await desktop.clickMainTab(0);
  },
};

// ── 主程式 ──────────────────────────────────────────────────────────────────

const HELP = `用法：npm run phone:e2e -- [--skip-build] [--only S7,S8,G1,Z1] [--serial <序號> [--allow-physical]] [--avd <模擬器名稱>] [--wait-port <秒>]`;

export async function findOrStartEmulator(
  adb: Adb,
  options: Pick<E2eOptions, 'serial' | 'allowPhysical' | 'avd'>,
  cleanup: Cleanup,
  log: (l: string) => void,
): Promise<ChosenDevice> {
  const list = async () => parseAdbDevices((await adb.run(['devices'])).stdout.toString());
  const chosen = chooseDevice(await list(), options);
  if (chosen) return chosen;
  // 沒有開著的模擬器：開一台（不寫回快照，結束時關掉）
  const sdk = path.dirname(path.dirname(adb.exe));
  const emulatorExe = path.join(sdk, 'emulator', process.platform === 'win32' ? 'emulator.exe' : 'emulator');
  if (!fs.existsSync(emulatorExe)) throw new Error('沒有開著的模擬器，也找不到 emulator 程式');
  log(`[e2e] 沒有開著的模擬器，開 ${options.avd}…`);
  const child = spawn(emulatorExe, ['-avd', options.avd, '-no-snapshot-save', '-no-boot-anim'], { stdio: 'ignore', detached: false });
  const device = await waitFor('模擬器開機', async () => chooseDevice(await list(), options), { timeoutMs: 180_000, intervalMs: 2_000 });
  cleanup.add('關掉這次開的模擬器', async () => {
    await new Adb(adb.exe, device.serial).run(['emu', 'kill'], { allowFail: true });
    await waitExit(child, 10_000);
    killTree(child);
  });
  const devAdb = new Adb(adb.exe, device.serial);
  await waitFor('模擬器開完機', async () => (await devAdb.shell('getprop sys.boot_completed', { allowFail: true })).trim() === '1', { timeoutMs: 240_000, intervalMs: 2_000 });
  return device;
}

export function runBuild(workDir: string, log: (l: string) => void): Promise<void> {
  const snapshot = snapshotFiles(PROJECT_ROOT, GENERATED_GRADLE_FILES);
  const restore = () => {
    const restored = restoreFiles(PROJECT_ROOT, snapshot);
    if (restored.length) log(`[e2e] 改回 cap sync 改寫的檔：${restored.join('、')}`);
  };
  return (async () => {
    try {
      for (const cmd of buildCommands().map(assertAllowedCommand)) {
        const logFile = path.join(workDir, 'build.log');
        log(`[e2e] 建置：${cmd.command} ${cmd.args.join(' ')}（紀錄：${logFile}）`);
        const out = fs.openSync(logFile, 'a');
        // Windows 的 npm 是 .cmd，要經過 shell；參數是固定的（buildCommands），不含空白或特殊字元
        const child =
          process.platform === 'win32'
            ? spawn([cmd.command, ...cmd.args].join(' '), { cwd: PROJECT_ROOT, stdio: ['ignore', out, out], shell: true, windowsHide: true })
            : spawn(cmd.command, cmd.args, { cwd: PROJECT_ROOT, stdio: ['ignore', out, out], windowsHide: true });
        fs.closeSync(out);
        const code = await new Promise<number>((resolve) => child.on('exit', (c) => resolve(c ?? 1)));
        if (code !== 0) throw new Error(`建置失敗（${code}），看 ${logFile}`);
      }
    } finally {
      restore();
    }
  })();
}

function readMasterPassword(): string | null {
  try {
    const text = fs.readFileSync(path.join(os.tmpdir(), 'lifesync-sync-test', 'config.json'), 'utf-8');
    const c = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as { masterPassword?: unknown };
    return typeof c.masterPassword === 'string' ? c.masterPassword : null;
  } catch {
    return null;
  }
}

function printTable(results: ScenarioResult[]) {
  const mark = { pass: 'PASS', fail: 'FAIL', skip: 'SKIP', manual: 'MANUAL' } as const;
  console.log('\n情境結果：');
  for (const r of results) {
    console.log(`${mark[r.status].padEnd(6)} ${r.id.padEnd(3)} ${r.title}（${(r.ms / 1000).toFixed(1)} 秒）`);
    for (const e of r.evidence) console.log(`        - ${e}`);
    for (const m of r.manual) console.log(`        MANUAL（要人看）：${m}`);
    if (r.error) console.log(`        ! ${r.error}`);
  }
  const count = (s: ScenarioResult['status']) => results.filter((r) => r.status === s).length;
  const withManual = results.filter((r) => r.status !== 'manual' && r.manual.length > 0).length;
  console.log(`\n通過 ${count('pass')}、失敗 ${count('fail')}、略過 ${count('skip')}、整個要人做 ${count('manual')}；另有 ${withManual} 個情境有一部分要人看`);
}

async function main() {
  let options: E2eOptions;
  try {
    options = parseE2eArgs(process.argv.slice(2));
  } catch (e) {
    console.error(HELP);
    console.error(messageOf(e));
    process.exit(2);
  }
  if (options.help) {
    console.log(HELP);
    return;
  }
  const workDir = assertSafeWorkDir(fs.mkdtempSync(path.join(os.tmpdir(), `lifesync-phone-e2e-${stamp()}-`)));
  const logFile = path.join(workDir, 'e2e.log');
  const log = (line: string) => {
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    if (!line.startsWith('[mock]')) console.log(line);
  };
  const cleanup = new Cleanup();
  let interrupted = false;
  const onSignal = () => {
    if (interrupted) return;
    interrupted = true;
    log('[e2e] 中斷，收尾中…');
    void cleanup.runAll(log).finally(() => process.exit(130));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const results: ScenarioResult[] = [];
  let exitCode = 1;
  try {
    log(`[e2e] 證據資料夾：${workDir}`);
    if (options.waitPortS > 0 && !(await isPortFree(MOCK_PORT))) {
      log(`[e2e] 連接埠 ${MOCK_PORT} 有人在用，最多等 ${options.waitPortS} 秒…`);
      await waitFor(`連接埠 ${MOCK_PORT} 空出來`, () => isPortFree(MOCK_PORT), { timeoutMs: options.waitPortS * 1000, intervalMs: 2_000 }).catch(() => undefined);
    }
    await assertMockPortFree();
    const adbExe = defaultAdbPath();
    const hostAdb = new Adb(adbExe, null);
    const device = await findOrStartEmulator(hostAdb, options, cleanup, log);
    log(`[e2e] 裝置：${device.serial}${device.physical ? '（實體手機：不清除資料）' : ''}`);
    const adb = new Adb(adbExe, device.serial);
    const app = new TestApp(adb, device);

    if (!options.skipBuild) await runBuild(workDir, log);
    const apk = path.join(PROJECT_ROOT, APK_REL);
    check(fs.existsSync(apk), `沒有 APK：${apk}（先不加 --skip-build 跑一次）`);

    const requests: MockRequest[] = [];
    const mockRoot = assertSafeWorkDir(fs.mkdtempSync(path.join(os.tmpdir(), `lifesync-mock-webdav-e2e-${stamp()}-`)));
    const davLog: DavRequest[] = [];
    const mockCtx = { requests, davLog, log };
    let mock: MockWebDavServer | null = await startMock(mockCtx, mockRoot);
    log(`[e2e] 假雲端：${mock.url}（${mock.davDir}）`);
    // 結束時關掉「當時」的假雲端（情境裡會換）
    const ctxRef: { ctx: Ctx | null } = { ctx: null };
    cleanup.add('關掉假雲端', async () => {
      const m = ctxRef.ctx ? ctxRef.ctx.mock : mock;
      if (m) await m.close();
    });

    if (device.physical) {
      await adb.run(['reverse', `tcp:${MOCK_PORT}`, `tcp:${MOCK_PORT}`]);
      cleanup.add('移除 adb reverse', async () => void (await adb.run(['reverse', '--remove', `tcp:${MOCK_PORT}`], { allowFail: true })));
    }

    log('[e2e] 安裝 APK…');
    await adb.run(['install', '-r', apk], { timeoutMs: 180_000 });
    if (canClearAppData(device)) {
      await app.clear();
    } else {
      const existing = await app.list('files');
      if (existing.length > 0) throw new Error('實體手機上的測試版 App 已經有資料；這支程式不清除實體手機的資料，請自己到「設定 → 應用程式 → LifeSync 測試版 → 清除資料」後再跑');
    }
    const phonePort = await freePort();
    cleanup.add('移除 adb forward', async () => void (await adb.run(['forward', '--remove', `tcp:${phonePort}`], { allowFail: true })));
    cleanup.add('關掉手機上的測試版 App', () => app.forceStop());
    await app.launch();
    const phone = await attachPhone({ app, adb, phonePort, log });

    const ctx: Ctx = {
      workDir,
      log,
      adb,
      app,
      device,
      phone,
      phonePort,
      desktop: null,
      sandboxDir: null,
      mock,
      mockRoot,
      requests,
      davLog,
      masterPassword: readMasterPassword(),
      cleanup,
      lastPhoneAutoSync: Date.now(),
      extras: {},
    };
    ctxRef.ctx = ctx;
    mock = null;
    cleanup.add('關掉 CDP 連線', async () => {
      await ctx.phone.session.close().catch(() => {});
      await ctx.desktop?.session.close().catch(() => {});
    });

    const toRun = scenariosToRun(options.only);
    // 圖庫、zip 情境要的東西（測試圖片等）：有要跑才準備
    if (toRun.some(isGalleryScenario)) await prepareGallery(ctx);
    for (const id of toRun) {
      if (interrupted) break;
      const ev: string[] = [];
      const manual: string[] = [];
      const t0 = Date.now();
      log(`\n[e2e] ── ${id} ${TITLES[id]}`);
      try {
        await (isGalleryScenario(id) ? galleryScenarios[id] : scenarios[id])(ctx, ev, manual);
        results.push({ id, title: TITLES[id], status: 'pass', evidence: ev, manual, ms: Date.now() - t0 });
      } catch (e) {
        const status = e instanceof Skip ? 'skip' : e instanceof Manual ? 'manual' : 'fail';
        if (e instanceof Manual) manual.push(messageOf(e));
        results.push({ id, title: TITLES[id], status, evidence: ev, manual, error: status === 'manual' ? undefined : messageOf(e), ms: Date.now() - t0 });
        log(`[e2e] ${id} ${status}：${messageOf(e)}`);
        if (status === 'fail' && SETUP_SCENARIOS.includes(id)) {
          log('[e2e] 準備步驟失敗，後面的情境不跑');
          break;
        }
        // 假雲端停著就開回來、手機 CDP 斷了就接回來，讓後面的情境照常跑
        try {
          await recover(ctx);
        } catch (re) {
          log(`[e2e] 恢復失敗（後面的情境可能跟著失敗）：${messageOf(re)}`);
        }
      }
      for (const e of ev) log(`[e2e]   ${e}`);
      for (const m of manual) log(`[e2e]   MANUAL：${m}`);
    }
    // G7 看的是整次的請求紀錄：所有情境跑完再看一次（後面的 Z 情境也會碰雲端）
    if (!interrupted) await finalGalleryCheck(ctx, results);
    exitCode = results.some((r) => r.status === 'fail') ? 1 : 0;
  } catch (e) {
    log(`[e2e] 中止：${messageOf(e)}`);
  } finally {
    const failed = await cleanup.runAll(log);
    if (failed.length) log(`[e2e] 有收尾沒做完：${failed.join('、')}`);
    fs.writeFileSync(path.join(workDir, 'report.json'), JSON.stringify(results, null, 2));
    printTable(results);
    console.log(`\n證據資料夾：${workDir}`);
  }
  process.exit(exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
