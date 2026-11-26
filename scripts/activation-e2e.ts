// 電腦版「啟用自動同步」的自動測試（第 6 階段計畫 WP9、§5 的 A1–A9）。
//
// 用法（在專案資料夾執行；同一時間只跑一份）：
//   npm run activation:e2e
//   npm run activation:e2e -- --only A4,A8        只跑這幾個情境（需要的準備會自己做，例如 A9 會先啟用）
//   npm run activation:e2e -- --skip-build        A7 不重新建置 APK，沿用上次這支程式建的（系統暫存資料夾的
//                                                 lifesync-activation-e2e-cloud\app-dev-debug-8766.apk）
//   npm run activation:e2e -- --serial emulator-5556   A7 指定模擬器（有好幾台時）
//   npm run activation:e2e -- --keep              結束後留下沙盒和假雲端的資料夾（預設會刪掉）
//
// 做的事：
// 1. 在這支程式裡開假雲端（scripts/mock-webdav.ts，127.0.0.1:8766，系統暫存資料夾裡的全新資料夾），記下每個請求。
//    8765 是別的測試（phone:e2e、沙盒 --new-sync）用的，這支程式完全不碰；8766 已經有人用就不跑。
// 2. 電腦沙盒：node scripts/dev-sandbox.ts --built --debug-port <空的連接埠>（不加 --new-sync），
//    像用戶一樣在設定頁填雲端設定（網址指到假雲端），用 CDP 點畫面：「上傳到雲端」「上傳圖庫」、「啟用自動同步」那一顆按鈕（檢查自動做，確認框由這支程式自動回答）。
//    開關檔寫在沙盒自己的 .electron-userdata\lifesync-new-sync.json。
// 3. App 自己重新開啟（app.relaunch）之後，新的 Electron 不是沙盒程式的子程序：用同一個連接埠重新接上 CDP；
//    結束時依指令列找出還開著的 Electron（指令列含沙盒資料夾），一個一個關掉。
// 4. 跑情境、印出每個情境的結果和證據（PASS／FAIL／SKIPPED）。
//
// 安全規則（tests/activationE2e.test.ts 有測一部分）：
// - 假雲端的資料夾、沙盒、證據資料夾都在系統暫存資料夾裡，不在專案的 data\、%APPDATA%\lifesync-app\ 裡
// - 只連 127.0.0.1:8766；永遠不碰 8765、真正的雲端、D:\Lifesync
// - 永遠不執行 npm run dev／server／dev:all
// - A7 只用 emulator-* 和測試版 App（com.lifesync.app.test）；模擬器有別人在用（有連接埠轉送、測試版 App 開著、
//   8765 有人在用）時不跑，標成 SKIPPED-BUSY
// 證據（e2e.log、report.json、沙盒紀錄）留在系統暫存資料夾的 lifesync-activation-e2e-…（路徑最後會印出來）。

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
import type { FaultRule, MockWebDavServer } from './mock-webdav.ts';
import {
  APK_REL,
  Adb,
  Cleanup,
  GENERATED_GRADLE_FILES,
  TEST_APP_ID,
  TestApp,
  assertAllowedCommand,
  assertSafeWorkDir,
  buildCommands,
  chooseDevice,
  findOrStartEmulator,
  freePort,
  isEmulatorSerial,
  isPortFree,
  parseAdbDevices,
  restoreFiles,
  snapshotFiles,
  stamp,
} from './phone-e2e.ts';
import { compareSides, defaultAdbPath, formatReport } from './sync-compare.ts';
import type { AdbRunner } from './sync-compare.ts';
import { parseNewSyncSetting } from '../electron/newSyncSetting.ts';
import {
  CLOSE_NEW_SYNC_BUTTON,
  CONFIRM_ENABLE_OTHER_DATA_SET,
  CONFIRM_ENABLE_PLAIN,
  CONFIRM_ENABLE_USE_CLOUD,
  ENABLE_BUTTON,
  ENABLE_CARD_TITLE,
  ENABLE_CONNECTION_RUNNING,
  ENABLE_MASTER_RUNNING,
  ENABLE_MASTER_WRONG,
  ENABLE_PREFLIGHT_RUNNING,
  ENABLE_RUNNING_FLUSH,
  ENABLE_RUNNING_SET,
  ENABLE_RUNNING_SNAPSHOT,
  ACTIVATION_CANCEL_BUTTON,
  ACTIVATION_RETRY_BUTTON,
  preflightFailedText,
} from '../src/domain/newSyncEnableText.ts';
import { CLEANUP_BLOCKED_HEADING, CLEANUP_DELETE_BUTTON, CLEANUP_OPEN_BUTTON } from '../src/domain/legacyCleanupText.ts';
import { galleryCloudName, referencedGalleryNames } from '../src/shared/galleryNames.ts';
import { NEW_SYNC_SETTING_FILE_NAME } from '../src/shared/newSyncSetting.ts';
import type { ActivationRecord, NewSyncSetting } from '../src/shared/newSyncSetting.ts';
import { SYNC_IDENTITY_FILE_NAME } from '../src/shared/syncIdentity.ts';
import { peekHeader } from '../src/sync/cloudFile.ts';
import { isSyncableGalleryName } from '../src/sync/galleryPlan.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

// ── 常數 ────────────────────────────────────────────────────────────────────

/** 這支程式的假雲端連接埠（8765 是別的測試在用的，絕不碰） */
export const E2E_MOCK_PORT = 8766;
/** 別的測試的假雲端連接埠：這支程式不開、不連 */
export const OTHER_MOCK_PORT = 8765;
export const ACTIVATION_SCENARIO_IDS = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9'] as const;
export type ActivationScenarioId = (typeof ACTIVATION_SCENARIO_IDS)[number];
/**
 * 執行順序：A1–A4、A8、A9、A7 共用同一個沙盒（主沙盒）和同一個假雲端；跑完關掉，
 * A5、A6 各自用新的沙盒和新的假雲端（同一時間只有一個假雲端開在 8766）
 */
export const RUN_ORDER: readonly ActivationScenarioId[] = ['A1', 'A2', 'A3', 'A4', 'A8', 'A9', 'A7', 'A5', 'A6'];
/** A7 建置 APK、放測試用雲端設定的資料夾（系統暫存資料夾底下；建置時把 TEMP 指到這裡） */
export const CLOUD_CONFIG_DIR_NAME = 'lifesync-activation-e2e-cloud';
const DAY_MS = 24 * 60 * 60 * 1000;
const LEGACY_BACKUP = 'lifesync_backup_e2ee.dat';

const TITLES: Record<ActivationScenarioId, string> = {
  A1: '關著：「雲端加密備份」裡多一個「和手機自動同步」小區塊；上傳、還原、圖庫按鈕照常；沒有 /LifeSync 請求；沒有身分檔、開關檔',
  A2: '主密碼和雲端上的舊 .dat 不一樣 → 擋下，開關檔沒寫',
  A3: '啟用前檢查遇到轉址（/LifeSync/ 回 302）→ 擋下、白話說明，不跟著轉',
  A4: '啟用 → 快照 before-enable-new-sync；第一次資料 PUT 之前先探測；雲端只有一個 .lsync',
  A5: '雲端不支援 COPY/MOVE、不理 Overwrite: F → 替代做法；舊圖庫複製的大小（內容）相同',
  A6: '複製舊圖庫取消再接著做 → 這次複製 + 之前就有 = 全部；根目錄 /gallery/ 一個位元組都沒變',
  A7: '測試版手機 App 加入（模擬器連 http://10.0.2.2:8766/），sync-compare 一致',
  A8: '開 → 關 → 開：dataSetId 不變，沒有重新轉換',
  A9: '清掉舊版雲端檔案（啟用時間往前調 8 天）：主 .dat、舊版、驗證過的舊圖庫刪掉；其他留著；/LifeSync/ 沒變；只有單一檔案的 DELETE',
};

// ── 參數 ────────────────────────────────────────────────────────────────────

export class ActivationArgsError extends Error {}

export interface ActivationE2eOptions {
  only: Set<ActivationScenarioId> | null;
  /** A7 不重新建置 APK */
  skipBuild: boolean;
  /** 結束後留下沙盒和假雲端的資料夾 */
  keep: boolean;
  /** A7 用哪一台模擬器 */
  serial: string | null;
  avd: string;
  help: boolean;
}

export function parseActivationArgs(argv: string[]): ActivationE2eOptions {
  const options: ActivationE2eOptions = { only: null, skipBuild: false, keep: false, serial: null, avd: 'Medium_Phone_API_36.0', help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new ActivationArgsError(`${arg} 後面要接值`);
      return v;
    };
    if (arg === '--only') {
      const ids = value()
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const bad = ids.filter((id) => !(ACTIVATION_SCENARIO_IDS as readonly string[]).includes(id));
      if (bad.length || ids.length === 0) throw new ActivationArgsError(`--only 只能填 A1～A9（用逗號分開）：${bad.join(', ') || '(空的)'}`);
      options.only = new Set(ids as ActivationScenarioId[]);
    } else if (arg === '--skip-build') options.skipBuild = true;
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--serial') {
      const v = value();
      // 只准模擬器：這支程式會 pm clear 測試版 App
      if (!isEmulatorSerial(v)) throw new ActivationArgsError(`只能用模擬器（emulator-<數字>）：${v}`);
      options.serial = v;
    } else if (arg === '--avd') {
      const v = value();
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(v)) throw new ActivationArgsError(`模擬器名稱不合格：${v}`);
      options.avd = v;
    } else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new ActivationArgsError(`看不懂的參數：${arg}`);
  }
  return options;
}

/** 這次要跑的情境，照執行順序 */
export function scenarioOrder(only: Set<ActivationScenarioId> | null): ActivationScenarioId[] {
  return RUN_ORDER.filter((id) => !only || only.has(id));
}

// ── 測試用雲端設定 ─────────────────────────────────────────────────────────

export interface E2eCloudConfig {
  url: string;
  username: string;
  password: string;
  masterPassword: string;
}

/** 測試用主密碼的格式（和 android/app/build.gradle、TestCloud.kt 一樣：test- 加 24 個十六進位字） */
export const isTestMasterPassword = (s: unknown): s is string => typeof s === 'string' && /^test-[0-9a-f]{24}$/.test(s);

/** 電腦沙盒填進設定頁的雲端設定（假雲端、公開的假帳密、測試用主密碼） */
export function e2eCloudConfig(masterPassword: string): E2eCloudConfig {
  if (!isTestMasterPassword(masterPassword)) throw new Error('不是測試用主密碼');
  return { url: `http://127.0.0.1:${E2E_MOCK_PORT}/`, username: MOCK_USERNAME, password: MOCK_PASSWORD, masterPassword };
}

/**
 * 拿到（沒有就建立）這支程式固定用的測試用雲端設定。放在
 * <系統暫存資料夾>\lifesync-activation-e2e-cloud\lifesync-sync-test\config.json：A7 建置 APK 時把 TEMP 指到
 * <系統暫存資料夾>\lifesync-activation-e2e-cloud，scripts/android-gradle.ts 的 ensureSyncTestConfig 就會讀到這份
 * （網址是 8766），不會用到別的測試共用的 lifesync-sync-test\config.json（8765）。
 */
export function ensureE2eCloudConfig(tmpRoot = os.tmpdir()): { tempRoot: string; file: string; config: E2eCloudConfig } {
  const tempRoot = path.join(tmpRoot, CLOUD_CONFIG_DIR_NAME);
  const file = path.join(tempRoot, 'lifesync-sync-test', 'config.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '')) as Partial<E2eCloudConfig>;
    const expected = isTestMasterPassword(raw.masterPassword) ? e2eCloudConfig(raw.masterPassword) : null;
    if (expected && raw.url === expected.url && raw.username === expected.username && raw.password === expected.password) {
      return { tempRoot, file, config: expected };
    }
  } catch {
    // 沒有或看不懂：重寫一份
  }
  const config = e2eCloudConfig(`test-${crypto.randomBytes(12).toString('hex')}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', 'utf-8');
  return { tempRoot, file, config };
}

// ── 請求紀錄的判斷（純函式）─────────────────────────────────────────────────

export interface LoggedRequest {
  seq: number;
  at: number;
  method: string;
  /** 解碼後的路徑（開頭有斜線、結尾沒有） */
  path: string;
  destination: string | null;
  status: number | string;
}

const WRITE_METHODS = new Set(['PUT', 'DELETE', 'COPY', 'MOVE', 'MKCOL', 'PROPPATCH']);
export const isLifeSyncPath = (p: string): boolean => p === '/LifeSync' || p.startsWith('/LifeSync/');
const isDataPut = (r: LoggedRequest) => r.method === 'PUT' && /^\/LifeSync\/sync\/[^/]+\.lsync(\.tmp)?$/.test(r.path);
const isProbePut = (r: LoggedRequest) => r.method === 'PUT' && /^\/LifeSync\/sync\/[^/]+\.probe$/.test(r.path);

/**
 * A4：第一次寫同步資料（/LifeSync/sync/<裝置>.lsync 或 .lsync.tmp 的 PUT）之前，要先有探測檔的 PUT；
 * 探測之前只准建資料夾（MKCOL），不准寫別的
 */
export function probeBeforeFirstDataPut(requests: readonly LoggedRequest[]): {
  ok: boolean;
  probePut: LoggedRequest | null;
  firstDataPut: LoggedRequest | null;
  writesBeforeProbe: LoggedRequest[];
} {
  const probeIndex = requests.findIndex(isProbePut);
  const dataIndex = requests.findIndex(isDataPut);
  const upTo = probeIndex === -1 ? requests.length : probeIndex;
  const writesBeforeProbe = requests.slice(0, upTo).filter((r) => WRITE_METHODS.has(r.method) && r.method !== 'MKCOL');
  return {
    ok: probeIndex !== -1 && dataIndex !== -1 && probeIndex < dataIndex && writesBeforeProbe.length === 0,
    probePut: probeIndex === -1 ? null : requests[probeIndex],
    firstDataPut: dataIndex === -1 ? null : requests[dataIndex],
    writesBeforeProbe,
  };
}

/**
 * A9：清理時的請求只准 DELETE 清理前就存在的「檔案」（不准刪資料夾），也不准寫任何東西
 * @param filesBefore 清理前雲端上所有檔案的路徑（開頭有斜線）
 */
export function checkCleanupRequests(requests: readonly LoggedRequest[], filesBefore: ReadonlySet<string>): {
  deletes: string[];
  notFiles: string[];
  otherWrites: LoggedRequest[];
} {
  const deletes = requests.filter((r) => r.method === 'DELETE').map((r) => r.path);
  return {
    deletes,
    notFiles: deletes.filter((p) => !filesBefore.has(p)),
    otherWrites: requests.filter((r) => WRITE_METHODS.has(r.method) && r.method !== 'DELETE'),
  };
}

/** A9：把開關檔的 enabledAt 往前調 days 天（App 關著時改；格式不對時丟錯，不寫壞） */
export function backdateEnabledAt(text: string, now: number, days: number): { text: string; setting: NewSyncSetting } {
  const parsed = parseNewSyncSetting(JSON.parse(text.replace(/^\uFEFF/, '')));
  if (!parsed) throw new Error('開關檔格式不對');
  if (!parsed.enabled || parsed.enabledAt === null) throw new Error('開關檔不是「開著」');
  const next: NewSyncSetting = { ...parsed, enabledAt: now - days * DAY_MS };
  if (!parseNewSyncSetting(next)) throw new Error('改完的開關檔格式不對');
  return { text: JSON.stringify(next, null, 2) + '\n', setting: next };
}

// ── 程序（重新啟動後留下的 Electron）────────────────────────────────────────

export interface ProcInfo {
  pid: number;
  name: string;
  commandLine: string;
}

/** PowerShell 的 ConvertTo-Json（一個物件或陣列）→ 程序清單 */
export function parseProcessJson(text: string): ProcInfo[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const raw: unknown = JSON.parse(trimmed);
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .map((p) => p as { ProcessId?: unknown; Name?: unknown; CommandLine?: unknown })
    .filter((p) => typeof p.ProcessId === 'number')
    .map((p) => ({ pid: p.ProcessId as number, name: typeof p.Name === 'string' ? p.Name : '', commandLine: typeof p.CommandLine === 'string' ? p.CommandLine : '' }));
}

/** 指令列含 fragment（沙盒資料夾，大小寫不分）的 electron.exe；別的程式一律不挑 */
export function pickLeftovers(list: readonly ProcInfo[], fragment: string): ProcInfo[] {
  const needle = path.resolve(fragment).toLowerCase();
  if (needle.length < 10) return [];
  return list.filter((p) => p.name.toLowerCase() === 'electron.exe' && p.commandLine.toLowerCase().includes(needle));
}

export function listElectronProcesses(): ProcInfo[] {
  if (process.platform !== 'win32') return [];
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress"],
    { encoding: 'utf-8', windowsHide: true, timeout: 60_000 },
  );
  try {
    return parseProcessJson(res.stdout ?? '');
  } catch {
    return [];
  }
}

export function killPid(pid: number) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 已經結束
    }
  }
}

function killTree(child: ChildProcess | null) {
  if (!child || child.exitCode !== null || child.pid === undefined) return;
  killPid(child.pid);
}

// ── 模擬器有沒有人在用（A7）──────────────────────────────────────────────────

/** 有人在用就回原因（給 SKIPPED-BUSY），沒有就 null */
export function emulatorBusyReason(state: { forwards: string; appRunning: boolean; otherMockPortBusy: boolean; otherE2e?: readonly string[] }): string | null {
  const reasons: string[] = [];
  if (state.otherE2e?.length) reasons.push(`別的手機測試或 Android 建置正在跑（${state.otherE2e.join('、')}）`);
  if (state.forwards.trim()) reasons.push(`已經有連接埠轉送（adb forward --list：${state.forwards.trim().split(/\r?\n/).length} 條，可能是別的測試的 CDP）`);
  if (state.appRunning) reasons.push(`測試版 App（${TEST_APP_ID}）正在跑`);
  if (state.otherMockPortBusy) reasons.push(`${OTHER_MOCK_PORT} 有人在用（別的手機測試的假雲端）`);
  return reasons.length ? reasons.join('；') : null;
}

/** 會用到模擬器或 Android 建置的腳本（看到就當模擬器有人在用） */
export const EMULATOR_USER_SCRIPTS = ['phone-e2e.ts', 'pomodoro-e2e.ts', 'android-gradle.ts', 'android-release.ts'] as const;

/** 從 node.exe 的清單挑出正在跑上面那些腳本的（不含自己），回傳腳本名 */
export function otherEmulatorUsers(list: readonly ProcInfo[], selfPid: number): string[] {
  const found = new Set<string>();
  for (const p of list) {
    if (p.pid === selfPid || p.name.toLowerCase() !== 'node.exe') continue;
    const cmd = p.commandLine.toLowerCase();
    for (const script of EMULATOR_USER_SCRIPTS) if (cmd.includes(script)) found.add(script);
  }
  return [...found];
}

function listNodeProcesses(): ProcInfo[] {
  if (process.platform !== 'win32') return [];
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress"],
    { encoding: 'utf-8', windowsHide: true, timeout: 60_000 },
  );
  try {
    return parseProcessJson(res.stdout ?? '');
  } catch {
    return [];
  }
}

// ── 檔案樹 ──────────────────────────────────────────────────────────────────

export interface TreeFile {
  size: number;
  sha256: string;
}

/** 資料夾裡所有檔案（路徑用 / 分隔、開頭有 /）和所有子資料夾 */
export function listTree(root: string): { files: Map<string, TreeFile>; dirs: Set<string> } {
  const files = new Map<string, TreeFile>();
  const dirs = new Set<string>();
  const walk = (abs: string, rel: string) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const a = path.join(abs, entry.name);
      const r = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        dirs.add(r);
        walk(a, r);
      } else if (entry.isFile()) {
        const buf = fs.readFileSync(a);
        files.set(r, { size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
      }
    }
  };
  if (fs.existsSync(root)) walk(root, '');
  return { files, dirs };
}

/** 兩份檔案清單的差別（多了、少了、內容不同）；一樣時空陣列 */
export function diffTrees(a: ReadonlyMap<string, TreeFile>, b: ReadonlyMap<string, TreeFile>): string[] {
  const out: string[] = [];
  for (const [p, f] of a) {
    const g = b.get(p);
    if (!g) out.push(`少了 ${p}`);
    else if (g.sha256 !== f.sha256) out.push(`內容變了 ${p}`);
  }
  for (const p of b.keys()) if (!a.has(p)) out.push(`多了 ${p}`);
  return out;
}

/**
 * 舊圖庫（/gallery/<名稱>.e2ee）和新圖庫（/LifeSync/gallery/<galleryCloudName(名稱)>.e2ee）一張一張比內容：
 * 複製是原樣搬密文，所以大小、內容都要一樣
 */
export function legacyGalleryCopyCheck(davDir: string): { total: number; same: string[]; missing: string[]; different: string[] } {
  const oldDir = path.join(davDir, 'gallery');
  const result = { total: 0, same: [] as string[], missing: [] as string[], different: [] as string[] };
  if (!fs.existsSync(oldDir)) return result;
  for (const file of fs.readdirSync(oldDir)) {
    if (!file.endsWith('.e2ee')) continue;
    const name = file.slice(0, -'.e2ee'.length);
    if (!isSyncableGalleryName(name)) continue;
    result.total++;
    const target = path.join(davDir, 'LifeSync', 'gallery', `${galleryCloudName(name)}.e2ee`);
    if (!fs.existsSync(target)) {
      result.missing.push(name);
      continue;
    }
    const a = fs.readFileSync(path.join(oldDir, file));
    const b = fs.readFileSync(target);
    (a.equals(b) ? result.same : result.different).push(name);
  }
  return result;
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const J = (v: unknown) => JSON.stringify(v);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

class CheckFailed extends Error {}
class Skip extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckFailed(message);
}

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, { timeoutMs = 30_000, intervalMs = 500 } = {}): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      if (e instanceof CheckFailed) throw e;
      lastError = messageOf(e);
    }
    if (Date.now() > deadline) throw new CheckFailed(`等不到：${what}（${timeoutMs} ms${lastError ? `；最後的錯誤：${lastError}` : ''}）`);
    await sleep(intervalMs);
  }
}

const oneLine = (s: string, max = 200) => s.replace(/\s+/g, ' ').trim().slice(0, max);

// ── 畫面（CDP）──────────────────────────────────────────────────────────────

class Page {
  readonly session: CdpSession;
  readonly targetId: string;
  constructor(session: CdpSession, targetId: string) {
    this.session = session;
    this.targetId = targetId;
  }

  eval<T>(expression: string, timeoutMs = 60_000): Promise<T> {
    return this.session.evaluate<T>(expression, { timeoutMs });
  }

  /** 主選單有四個按鈕＝App 畫面出來了 */
  ready() {
    return this.eval<boolean>(`document.querySelectorAll('header nav button').length >= 4`);
  }

  /**
   * 換掉 alert／confirm（Electron 版本來換成主程序的 Windows 視窗，CDP 按不到）：
   * 記下每一則訊息，confirm 照 window.__e2e.answer 回答（預設 true）。
   * 預設按「取消」的確認（window.confirmDestructive，src/utils/nativeDialogs.ts）也一樣換掉、記在同一份清單
   */
  installDialogStubs() {
    return this.eval<boolean>(
      `(() => { const s = window.__e2e || (window.__e2e = { alerts: [], confirms: [], answer: true }); window.alert = (m) => { s.alerts.push(String(m ?? '')); }; window.confirm = (m) => { s.confirms.push(String(m ?? '')); return s.answer; }; window.confirmDestructive = window.confirm; return true; })()`,
    );
  }

  alerts() {
    return this.eval<string[]>(`(window.__e2e && window.__e2e.alerts) || []`);
  }

  confirms() {
    return this.eval<string[]>(`(window.__e2e && window.__e2e.confirms) || []`);
  }

  text(selector = 'body') {
    return this.eval<string | null>(`(() => { const el = document.querySelector(${J(selector)}); return el ? el.textContent : null; })()`);
  }

  exists(selector: string) {
    return this.eval<boolean>(`!!document.querySelector(${J(selector)})`);
  }

  /**
   * 點第一個看得到、符合 selector、文字含 text（null＝不管文字）、不在 exclude 裡面的元素。
   * 用 setTimeout 點：點下去會跳確認、重新啟動 App 時，Runtime.evaluate 才回得來
   */
  async click(selector: string, text: string | null = null, exclude: string | null = null): Promise<void> {
    const res = await this.eval<string>(
      `(() => { const els = [...document.querySelectorAll(${J(selector)})].filter((e) => e.offsetParent !== null && (${J(text)} === null || e.textContent.includes(${J(text)})) && !(${J(exclude)} && e.closest(${J(exclude)}))); const el = els[0]; if (!el) return 'missing'; if (el.disabled) return 'disabled'; el.scrollIntoView({ block: 'center' }); setTimeout(() => el.click(), 0); return 'ok'; })()`,
    );
    if (res !== 'ok') throw new CheckFailed(`點不到「${text ?? selector}」（${res === 'missing' ? '找不到' : '不能按'}）`);
  }

  /** 像打字一樣改輸入框（React 要用原生的 value setter + input 事件才收得到） */
  async setInput(selector: string, value: string): Promise<void> {
    const ok = await this.eval<boolean>(
      `(() => { const el = document.querySelector(${J(selector)}); if (!el) return false; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(el, ${J(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
    );
    if (!ok) throw new CheckFailed(`找不到輸入框 ${selector}`);
    await sleep(100);
  }

  /** 打開設定頁（主選單第 4 個） */
  async openSettings() {
    await this.eval<boolean>(`(() => { const b = document.querySelectorAll('header nav button')[3]; if (!b) return false; b.click(); return true; })()`);
    await waitFor('設定頁', () => this.eval<boolean>(`document.body.textContent.includes('本機完整備份')`), { timeoutMs: 20_000 });
  }

  /**
   * 「雲端同步」裡啟用的步驟現在長怎樣：none＝什麼都沒有（沒開始或做完了）；working＝有「正在完成自動同步的設定」那一行；
   * attention＝沒有那一行、但有訊息或按鈕（某一步沒成功、或要用戶決定）。text 是那一塊的文字
   */
  activationView() {
    return this.eval<{ kind: 'none' | 'working' | 'attention'; text: string; buttons: string[] }>(
      `(() => { const root = document.querySelector('[data-activation="progress"]'); if (!root) return { kind: 'none', text: '', buttons: [] }; return { kind: root.querySelector('[data-activation="working"]') ? 'working' : 'attention', text: root.textContent, buttons: [...root.querySelectorAll('button')].map((b) => b.textContent.trim()) }; })()`,
    );
  }
}

// ── 執行環境 ────────────────────────────────────────────────────────────────

interface Ctx {
  options: ActivationE2eOptions;
  workDir: string;
  log: (line: string) => void;
  cleanup: Cleanup;
  cloud: { tempRoot: string; file: string; config: E2eCloudConfig };
  mock: MockWebDavServer | null;
  requests: LoggedRequest[];
  /** 這次建的沙盒、假雲端資料夾（結束時刪） */
  createdDirs: string[];
  desktops: Desktop[];
  main: MainSandbox | null;
}

interface MainSandbox {
  desktop: Desktop;
  mockRoot: string;
  images: string[];
  phase: 'off' | 'on';
  /** 假雲端開始時的請求序號 */
  reqStart: number;
}

let requestSeq = 0;

/** 關掉現在的假雲端，用 root、options 在 8766 開一個新的（同一個 root 的檔案會留著） */
async function openMock(ctx: Ctx, root: string, options: { allowCopyMove?: boolean; ignoreOverwrite?: boolean } = {}): Promise<MockWebDavServer> {
  if (ctx.mock) {
    await ctx.mock.close();
    ctx.mock = null;
  }
  if (!(await isPortFree(E2E_MOCK_PORT))) throw new Error(`連接埠 ${E2E_MOCK_PORT} 有人在用，這次不跑`);
  ctx.mock = await startMockWebDav({
    root: assertSafeWorkDir(root),
    port: E2E_MOCK_PORT,
    ...options,
    onRequest: (e) => ctx.requests.push({ seq: ++requestSeq, at: Date.now(), method: e.method, path: e.path, destination: e.destination, status: e.status }),
    log: (line) => ctx.log(`[mock] ${line}`),
  });
  ctx.log(`[e2e] 假雲端：${ctx.mock.url}（${ctx.mock.davDir}${options.allowCopyMove === false ? '，COPY/MOVE 回 501' : ''}${options.ignoreOverwrite ? '，不理 Overwrite: F' : ''}）`);
  return ctx.mock;
}

const davDir = (ctx: Ctx): string => {
  if (!ctx.mock) throw new Error('假雲端沒開');
  return ctx.mock.davDir;
};

function newMockRoot(ctx: Ctx, label: string): string {
  const dir = assertSafeWorkDir(fs.mkdtempSync(path.join(os.tmpdir(), `lifesync-activation-mock-${label}-${stamp()}-`)));
  ctx.createdDirs.push(dir);
  return dir;
}

function newSandboxDir(ctx: Ctx): string {
  const res = spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'scripts', 'dev-sandbox.ts'), '--no-launch'], { cwd: PROJECT_ROOT, encoding: 'utf-8' });
  const dir = res.stdout.trim().split(/\r?\n/).pop() ?? '';
  if (res.status !== 0 || !isSandboxDir(dir)) throw new Error(`建不起沙盒資料夾：${(res.stderr ?? '').trim().slice(0, 300)}`);
  ctx.createdDirs.push(dir);
  return assertSafeWorkDir(dir);
}

/** 一個電腦沙盒（App 可能會自己重新開好幾次） */
class Desktop {
  readonly dir: string;
  readonly label: string;
  private readonly ctx: Ctx;
  port = 0;
  page: Page | null = null;
  runner: ChildProcess | null = null;

  constructor(ctx: Ctx, dir: string, label: string) {
    this.ctx = ctx;
    this.dir = assertSafeWorkDir(dir);
    this.label = label;
    ctx.desktops.push(this);
  }

  get userDataDir() {
    return path.join(this.dir, '.electron-userdata');
  }
  get settingFile() {
    return path.join(this.userDataDir, NEW_SYNC_SETTING_FILE_NAME);
  }
  get dataFile() {
    return path.join(this.dir, 'lifesync-data.json');
  }
  get p(): Page {
    if (!this.page || this.page.session.closed) throw new CheckFailed(`沙盒 ${this.label} 的畫面沒接上`);
    return this.page;
  }

  readSetting(): NewSyncSetting | null {
    try {
      return JSON.parse(fs.readFileSync(this.settingFile, 'utf-8')) as NewSyncSetting;
    } catch {
      return null;
    }
  }
  activation(): ActivationRecord {
    return this.readSetting()?.activation ?? {};
  }
  readData(): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(this.dataFile, 'utf-8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
  }
  dataSetId(): string | null {
    try {
      const meta = this.readData()._sync as { dataSetId?: unknown } | undefined;
      return typeof meta?.dataSetId === 'string' ? meta.dataSetId : null;
    } catch {
      return null;
    }
  }

  leftovers(): ProcInfo[] {
    return pickLeftovers(listElectronProcesses(), this.dir);
  }

  /** 開 App（dev-sandbox --reuse <資料夾> --built --debug-port <連接埠>，不加 --new-sync） */
  async start(extraEnv: Record<string, string> = {}) {
    check(this.leftovers().length === 0, `沙盒 ${this.label} 的 App 還開著`);
    this.port = await freePort();
    const logFile = path.join(this.ctx.workDir, `sandbox-${this.label}.log`);
    const out = fs.openSync(logFile, 'a');
    const args = [path.join(PROJECT_ROOT, 'scripts', 'dev-sandbox.ts'), '--reuse', this.dir, '--built', '--debug-port', String(this.port)];
    this.ctx.log(`[e2e] 沙盒 ${this.label}：node ${args.slice(1).join(' ')}${Object.keys(extraEnv).length ? `（另外設 ${Object.keys(extraEnv).join('、')}）` : ''}（紀錄：${logFile}）`);
    this.runner = spawn(process.execPath, args, { cwd: PROJECT_ROOT, stdio: ['ignore', out, out], windowsHide: true, env: { ...process.env, ...extraEnv } });
    fs.closeSync(out);
    // 第一次可能要先 vite build（電腦版），等久一點
    await this.attach(null, 300_000);
  }

  private async attach(excludeTargetId: string | null, timeoutMs: number) {
    const { session, target } = await attachToPage(this.port, {
      timeoutMs,
      match: (t) => t.type === 'page' && t.url.startsWith('file:') && t.id !== excludeTargetId,
    });
    this.page = new Page(session, target.id);
    await waitFor(`沙盒 ${this.label} 的畫面`, () => this.p.ready(), { timeoutMs: 60_000 });
    await this.p.installDialogStubs();
  }

  /** App 自己重新開啟（app.relaunch）：等舊的畫面斷線，用同一個連接埠接上新的 */
  async waitRelaunch() {
    const old = this.page;
    if (old) await waitFor(`沙盒 ${this.label} 關掉重開`, async () => old.session.closed, { timeoutMs: 90_000 });
    this.ctx.log(`[e2e] 沙盒 ${this.label} 重新開啟中，接回 127.0.0.1:${this.port}…`);
    await this.attach(old?.targetId ?? null, 120_000);
  }

  /** 正常關掉 App（像按右上角的叉叉：開著新同步時會先同步）；30 秒內沒關掉就強制結束 */
  async close() {
    if (this.page && !this.page.session.closed) {
      await this.page.eval<boolean>(`(() => { setTimeout(() => window.close(), 0); return true; })()`).catch(() => false);
    }
    try {
      await waitFor(`沙盒 ${this.label} 的 App 關掉`, async () => this.leftovers().length === 0, { timeoutMs: 30_000, intervalMs: 1_000 });
    } catch {
      this.ctx.log(`[e2e] 沙盒 ${this.label} 沒有自己關掉，強制結束`);
      this.forceKill();
    }
    await this.page?.session.close().catch(() => {});
    this.page = null;
    killTree(this.runner);
    this.runner = null;
  }

  /** 強制結束：沙盒程式和它開的 Electron，加上重新啟動後不是它子程序的 Electron（依指令列找） */
  forceKill() {
    killTree(this.runner);
    for (const p of this.leftovers()) killPid(p.pid);
  }
}

// ── 畫面操作 ────────────────────────────────────────────────────────────────

/** 在設定頁填雲端設定（網址、使用者名稱、應用程式密碼、主密碼兩次 + 「確認主密碼」），等資料檔存好 */
async function fillCloudConfig(desktop: Desktop, cfg: E2eCloudConfig) {
  const p = desktop.p;
  await p.setInput('input[name="url"]', cfg.url);
  await p.setInput('input[name="username"]', cfg.username);
  await p.setInput('input[name="password"]', cfg.password);
  await setMasterPassword(desktop, cfg.masterPassword);
  await waitFor('雲端設定存進資料檔', async () => {
    const c = desktop.readData().cloudConfig as Record<string, unknown> | undefined;
    return c && c.url === cfg.url && c.username === cfg.username && typeof c.password === 'string' && c.password !== '' && typeof c.masterPassword === 'string' && c.masterPassword !== '';
  }, { timeoutMs: 20_000 });
}

/** 改主密碼：兩欄都填、按「確認主密碼」 */
async function setMasterPassword(desktop: Desktop, value: string) {
  const p = desktop.p;
  await p.setInput('input[name="masterPassword"]', value);
  await p.setInput('input[name="masterPasswordConfirm"]', value);
  // 和已存的一樣時不會出現「確認主密碼」
  if (await p.eval<boolean>(`[...document.querySelectorAll('button')].some((b) => b.offsetParent !== null && b.textContent.includes('確認主密碼'))`)) {
    await p.click('button', '確認主密碼');
    await waitFor('主密碼確認好', async () => !(await p.eval<boolean>(`[...document.querySelectorAll('button')].some((b) => b.offsetParent !== null && b.textContent.includes('確認主密碼'))`)), { timeoutMs: 10_000 });
  }
  // 等存檔（主密碼改了才會存）
  await sleep(1_500);
}

/** 按一個會跳 alert 的按鈕，等那則 alert（回傳內容） */
async function clickForAlert(p: Page, text: string, exclude: string | null, timeoutMs = 120_000): Promise<string> {
  const before = (await p.alerts()).length;
  await p.click('button', text, exclude);
  return waitFor(`「${text}」的結果`, async () => {
    const a = await p.alerts();
    return a.length > before ? a[a.length - 1] : null;
  }, { timeoutMs });
}

/** 關著時原本就有的按鈕：上傳到雲端 */
const oldUpload = (p: Page) => clickForAlert(p, '上傳到雲端', null);

/** 準備好一個「關著」的沙盒：新假雲端、圖庫放幾張圖、填雲端設定、上傳兩次（第二次留下舊版）、上傳圖庫 */
async function prepareOffSandbox(ctx: Ctx, label: string, { images = 6 }: { images?: number } = {}): Promise<MainSandbox> {
  const mockRoot = newMockRoot(ctx, label);
  await openMock(ctx, mockRoot);
  const reqStart = ctx.requests.length;
  const dir = newSandboxDir(ctx);
  const names: string[] = [];
  fs.mkdirSync(path.join(dir, 'gallery'), { recursive: true });
  for (let i = 1; i <= images; i++) {
    const name = `e2e-${label}-${String(i).padStart(2, '0')}.png`;
    fs.writeFileSync(path.join(dir, 'gallery', name), crypto.randomBytes(4_000 + i * 1_500));
    names.push(name);
  }
  const desktop = new Desktop(ctx, dir, label);
  await desktop.start();
  await desktop.p.openSettings();
  await fillCloudConfig(desktop, ctx.cloud.config);
  const a1 = await oldUpload(desktop.p);
  check(fs.existsSync(path.join(davDir(ctx), LEGACY_BACKUP)), `上傳到雲端沒有成功：${oneLine(a1)}`);
  await sleep(1_100);
  const a2 = await oldUpload(desktop.p);
  check(prevVersions(ctx).length >= 1, `第二次上傳沒有留下舊版：${oneLine(a2)}`);
  const g = await clickForAlert(desktop.p, '上傳圖庫', null);
  const uploaded = fs.readdirSync(path.join(davDir(ctx), 'gallery')).filter((n) => n.endsWith('.e2ee'));
  check(uploaded.length === images, `上傳圖庫後雲端 /gallery/ 有 ${uploaded.length} 張，應該 ${images} 張：${oneLine(g)}`);
  return { desktop, mockRoot, images: names, phase: 'off', reqStart };
}

const prevVersions = (ctx: Ctx) => fs.readdirSync(davDir(ctx)).filter((n) => /^lifesync_backup_e2ee\.prev-.*\.dat$/.test(n));
const lsyncFiles = (ctx: Ctx) => {
  const dir = path.join(davDir(ctx), 'LifeSync', 'sync');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.lsync')) : [];
};
const lsyncHeader = (ctx: Ctx, name: string) => peekHeader(new Uint8Array(fs.readFileSync(path.join(davDir(ctx), 'LifeSync', 'sync', name))));

/** 「和手機自動同步」小區塊進行中會出現的那一行字（有這些字＝還在做） */
const ENABLE_RUNNING_TEXTS = [ENABLE_CONNECTION_RUNNING, ENABLE_MASTER_RUNNING, ENABLE_PREFLIGHT_RUNNING, ENABLE_RUNNING_SNAPSHOT, ENABLE_RUNNING_FLUSH, ENABLE_RUNNING_SET];

/** 「和手機自動同步」小區塊裡的訊息框文字（最後一則；沒有時 null）和進行中的那一行字 */
const enableCardState = (p: Page) =>
  p.eval<{ running: boolean; last: string | null }>(
    `(() => { const h = [...document.querySelectorAll('h3')].find((e) => e.textContent.includes(${J(ENABLE_CARD_TITLE)})); const card = h && h.closest('.border-dashed'); if (!card) return { running: false, last: null }; const boxes = [...card.querySelectorAll('[role="status"]')]; return { running: boxes.some((b) => ${J(ENABLE_RUNNING_TEXTS)}.includes(b.textContent)), last: boxes.length ? boxes[boxes.length - 1].textContent : null }; })()`,
  );

/**
 * 按「啟用自動同步」，等檢查做完；有一項沒過就停在那裡（回傳畫面上的訊息）。
 * 檢查都過的話會繼續啟用、App 重新開啟（這支函式不處理那種情況，要啟用請用 clickEnable）。
 * 回傳按下去之後畫面問的確認（沙盒自動回答「確定」）
 */
async function pressEnableExpectStop(desktop: Desktop): Promise<{ message: string; confirms: string[] }> {
  const p = desktop.p;
  await p.openSettings();
  await sleep(200);
  const confirmsBefore = (await p.confirms()).length;
  await p.click('button', ENABLE_BUTTON);
  await sleep(400);
  const message = await waitFor('「啟用自動同步」的結果', async () => {
    const r = await enableCardState(p);
    return !r.running && r.last ? r.last : null;
  }, { timeoutMs: 90_000 });
  return { message, confirms: (await p.confirms()).slice(confirmsBefore) };
}

/**
 * 按「啟用自動同步」：檢查自動做、確認框自動回答「確定」、啟用，等 App 重新開啟。
 * 回傳按下去之後畫面問的確認（重新開啟前一直讀，最後讀到的那份）
 */
async function clickEnable(desktop: Desktop): Promise<string[]> {
  const p = desktop.p;
  await p.openSettings();
  await sleep(200);
  const confirmsBefore = (await p.confirms()).length;
  let confirms: string[] = [];
  let stop = false;
  const poll = (async () => {
    while (!stop) {
      const all = await Promise.race([p.confirms().catch(() => null), sleep(1_500).then(() => null)]);
      if (all && all.length - confirmsBefore > confirms.length) confirms = all.slice(confirmsBefore);
      await sleep(100);
    }
  })();
  try {
    await p.click('button', ENABLE_BUTTON);
    await desktop.waitRelaunch();
  } catch (e) {
    const state = await enableCardState(p).catch(() => null);
    throw new CheckFailed(`按了「啟用自動同步」之後沒有重新開啟：${messageOf(e)}${state?.last ? `；畫面上：${oneLine(state.last, 300)}` : ''}`);
  } finally {
    stop = true;
    await poll;
  }
  return confirms;
}

/** 在設定頁等啟用步驟做完（啟用紀錄有 completedAt、畫面上那一塊也消失了）；卡在 ①② 太久時按一次「立即同步」；有一步要處理就停 */
async function waitActivationDone(ctx: Ctx, desktop: Desktop, timeoutMs = 240_000): Promise<void> {
  const p = desktop.p;
  await p.openSettings();
  const t0 = Date.now();
  let nudged = false;
  let last = '';
  let attention = 0;
  await waitFor('啟用步驟全部做完', async () => {
    const view = await p.activationView();
    const a = desktop.activation();
    const now = `${view.kind}${a.completedAt ? ' completed' : ''}`;
    if (now !== last) {
      ctx.log(`[e2e]   啟用步驟：${now}`);
      last = now;
    }
    if (a.completedAt && view.kind === 'none') return true;
    // 要處理的訊息連續出現幾次才算（兩步之間換畫面時可能閃過一下）
    attention = view.kind === 'attention' ? attention + 1 : 0;
    if (attention >= 3) throw new CheckFailed(`啟用步驟沒有成功：${oneLine(view.text, 400)}（${view.buttons.join('、')}）`);
    if (!nudged && Date.now() - t0 > 45_000 && (!a.probe?.ok || !a.firstSync?.ok)) {
      nudged = true;
      ctx.log('[e2e]   卡在 ①② 太久，按一次「立即同步」');
      await p.click('button', '立即同步').catch(() => undefined);
    }
    return false;
  }, { timeoutMs, intervalMs: 1_000 });
}

/** 新同步開著時按「立即同步」，等同步做完 */
async function desktopSyncNow(desktop: Desktop) {
  const p = desktop.p;
  await p.openSettings();
  await waitFor('沒有在同步', async () => !(await p.eval<boolean>(`document.body.textContent.includes('同步中……')`)), { timeoutMs: 60_000 });
  await p.click('button', '立即同步');
  await sleep(500);
  await waitFor('同步做完', async () => !(await p.eval<boolean>(`document.body.textContent.includes('同步中……')`)), { timeoutMs: 90_000 });
  await sleep(500);
}

/** 完整啟用：按「啟用自動同步」（檢查自動做）、等重新開啟、等啟用步驟做完 */
async function enableNewSync(ctx: Ctx, desktop: Desktop): Promise<{ confirms: string[]; clickAt: number; reqAt: number }> {
  const clickAt = Date.now();
  const reqAt = ctx.requests.length;
  const confirms = await clickEnable(desktop);
  await waitActivationDone(ctx, desktop);
  return { confirms, clickAt, reqAt };
}

async function ensureMainOff(ctx: Ctx): Promise<MainSandbox> {
  if (!ctx.main) ctx.main = await prepareOffSandbox(ctx, 'main');
  if (ctx.main.phase !== 'off') throw new Skip('主沙盒已經開了新同步，這個情境要在關著時跑');
  return ctx.main;
}

async function ensureMainOn(ctx: Ctx): Promise<MainSandbox> {
  if (ctx.main?.phase === 'on') return ctx.main;
  const main = await ensureMainOff(ctx);
  await enableNewSync(ctx, main.desktop);
  main.phase = 'on';
  return main;
}

/** 主沙盒和它的假雲端都關掉（A5、A6 要在 8766 開別的假雲端） */
async function stopMain(ctx: Ctx) {
  if (!ctx.main) return;
  await ctx.main.desktop.close();
  if (ctx.mock) {
    await ctx.mock.close();
    ctx.mock = null;
  }
  ctx.main = null;
}

// ── 情境 ────────────────────────────────────────────────────────────────────

type ScenarioFn = (ctx: Ctx, ev: string[]) => Promise<void>;

const scenarios: Record<ActivationScenarioId, ScenarioFn> = {
  async A1(ctx, ev) {
    const main = await ensureMainOff(ctx);
    const p = main.desktop.p;
    await p.openSettings();
    const body = (await p.text()) ?? '';
    const cardCount = await p.eval<number>(`[...document.querySelectorAll('h3')].filter((h) => h.textContent.includes(${J(ENABLE_CARD_TITLE)})).length`);
    ev.push(`設定頁「${ENABLE_CARD_TITLE}」小區塊 ${cardCount} 個；「立即同步」按鈕 ${body.includes('立即同步') ? '有' : '沒有'}；「（測試中）」${body.includes('測試中') ? '有' : '沒有'}`);
    check(cardCount === 1, '「和手機自動同步」小區塊應該剛好一個');
    const cardView = await p.eval<{ items: number; buttons: string[] }>(
      `(() => { const h = [...document.querySelectorAll('h3')].find((e) => e.textContent.includes(${J(ENABLE_CARD_TITLE)})); const card = h && h.closest('.border-dashed'); return { items: card ? card.querySelectorAll('li').length : -1, buttons: card ? [...card.querySelectorAll('button')].map((b) => b.textContent.trim()) : [] }; })()`,
    );
    ev.push(`小區塊裡的清單項目 ${cardView.items} 個、按鈕：${cardView.buttons.join('、')}`);
    check(cardView.items === 0 && cardView.buttons.length === 1 && cardView.buttons[0] === ENABLE_BUTTON, '小區塊應該沒有清單、只有一顆「啟用自動同步」');
    check(!body.includes('立即同步'), '關著時不該有新同步的「立即同步」');
    for (const b of ['上傳到雲端', '從雲端還原', '上傳圖庫', '下載圖庫']) {
      check(await p.eval<boolean>(`[...document.querySelectorAll('button')].some((e) => e.offsetParent !== null && e.textContent.includes(${J(b)}))`), `按鈕「${b}」不見了`);
    }
    ev.push('按鈕都在：上傳到雲端、從雲端還原、上傳圖庫、下載圖庫');
    // 準備時已經按過「上傳到雲端」兩次、「上傳圖庫」一次；這裡再按「下載圖庫」
    const download = await clickForAlert(p, '下載圖庫', null);
    ev.push(`上傳到雲端 ×2：雲端有 ${LEGACY_BACKUP} 和 ${prevVersions(ctx).length} 個舊版；上傳圖庫：/gallery/ ${main.images.length} 張；下載圖庫：${oneLine(download, 80)}`);
    check(download.includes('圖庫下載完成') && download.includes('失敗：0 張'), `下載圖庫的結果不對：${oneLine(download)}`);
    // 做完之後雲端按鈕要能再按（以前晚到的進度事件會讓「處理中」卡住，src/platform/cloudProgress.ts）
    await waitFor('下載圖庫之後按鈕又能按', () => p.eval<boolean>(`[...document.querySelectorAll('button')].some((b) => b.offsetParent !== null && b.textContent.includes('上傳到雲端') && !b.disabled)`), { timeoutMs: 5_000 })
      .catch(() => {
        throw new CheckFailed('下載圖庫之後雲端按鈕一直不能按（「處理中」卡住）');
      });
    ev.push('下載圖庫之後雲端按鈕又能按');
    const lifeSync = ctx.requests.slice(main.reqStart).filter((r) => isLifeSyncPath(r.path));
    const methods = [...new Set(ctx.requests.slice(main.reqStart).map((r) => r.method))].join(',');
    ev.push(`假雲端收到 ${ctx.requests.length - main.reqStart} 個請求（${methods}）；/LifeSync 的 ${lifeSync.length} 個`);
    check(lifeSync.length === 0, `關著時不該碰 /LifeSync：${lifeSync.map((r) => `${r.method} ${r.path}`).join('; ')}`);
    check(!fs.existsSync(path.join(davDir(ctx), 'LifeSync')), '雲端不該有 /LifeSync/');
    const userData = fs.existsSync(main.desktop.userDataDir) ? fs.readdirSync(main.desktop.userDataDir) : [];
    const syncFiles = [NEW_SYNC_SETTING_FILE_NAME, SYNC_IDENTITY_FILE_NAME].filter((n) => userData.includes(n) || fs.existsSync(path.join(main.desktop.dir, n)));
    ev.push(`.electron-userdata 裡沒有 ${NEW_SYNC_SETTING_FILE_NAME}、${SYNC_IDENTITY_FILE_NAME}：${syncFiles.length === 0 ? '對' : `有 ${syncFiles.join('、')}`}`);
    check(syncFiles.length === 0, `關著時不該有開關檔或身分檔：${syncFiles.join('、')}`);
    check(main.desktop.dataSetId() === null, '關著時資料檔不該有 _sync');
  },

  async A2(ctx, ev) {
    const main = await ensureMainOff(ctx);
    const d = main.desktop;
    const wrong = `test-${'0'.repeat(24)}`;
    const reqAt = ctx.requests.length;
    await d.p.openSettings();
    await setMasterPassword(d, wrong);
    try {
      const backupsBefore = snapshotNames(d.dir);
      const r = await pressEnableExpectStop(d);
      ev.push(`畫面上：${oneLine(r.message, 100)}；畫面問的確認 ${r.confirms.length} 個`);
      check(r.message.includes(ENABLE_MASTER_WRONG), '應該說主密碼和雲端備份不一樣');
      check(r.confirms.length === 0, '主密碼沒過時不該問啟用的確認');
      check(snapshotNames(d.dir).filter((n) => !backupsBefore.includes(n)).length === 0, '主密碼沒過時不該拍快照');
      check(!fs.existsSync(d.settingFile), '開關檔不該寫');
      const lifeSync = ctx.requests.slice(reqAt).filter((r2) => isLifeSyncPath(r2.path));
      check(lifeSync.length === 0, `主密碼不對時不該碰 /LifeSync：${lifeSync.length} 個請求`);
      ev.push(`開關檔沒寫；/LifeSync 的請求 0 個`);
    } finally {
      await setMasterPassword(d, ctx.cloud.config.masterPassword);
    }
  },

  async A3(ctx, ev) {
    const main = await ensureMainOff(ctx);
    const d = main.desktop;
    const target = `http://127.0.0.1:${E2E_MOCK_PORT}/e2e-redirect-target/`;
    const rule: FaultRule = { method: 'PROPFIND', path: '/LifeSync', action: { type: 'redirect', location: target } };
    const fault = ctx.mock!.faults.add(rule);
    const reqAt = ctx.requests.length;
    try {
      const r = await pressEnableExpectStop(d);
      const expected = preflightFailedText({ ok: false, code: 'REDIRECT', error: '' }).split('\n')[0];
      ev.push(`畫面上：${oneLine(r.message, 160)}；畫面問的確認 ${r.confirms.length} 個`);
      check(r.message.includes(expected), '應該說伺服器要求轉址、不能啟用');
      check(r.confirms.length === 0, '轉址擋下時不該問啟用的確認');
      const reqs = ctx.requests.slice(reqAt);
      const redirected = reqs.filter((x) => x.path === '/LifeSync' && x.status === 302);
      const followed = reqs.filter((x) => x.path.startsWith('/e2e-redirect-target'));
      ev.push(`PROPFIND /LifeSync/ → 302 ${redirected.length} 次；跟著轉的請求 ${followed.length} 個；故障生效 ${fault.fired} 次`);
      check(redirected.length >= 1 && followed.length === 0, '應該收到 302、而且沒有跟著轉');
      check(!fs.existsSync(d.settingFile), '開關檔不該寫');
      ev.push('開關檔沒寫');
    } finally {
      fault.remove();
    }
  },

  async A4(ctx, ev) {
    const main = await ensureMainOff(ctx);
    const d = main.desktop;
    const backupsBefore = snapshotNames(d.dir);
    const { confirms, reqAt, clickAt } = await enableNewSync(ctx, d);
    main.phase = 'on';
    ev.push(`畫面問的確認：${confirms.length ? oneLine(confirms[0], 60) : '(沒讀到)'}`);
    check(confirms.length === 0 || confirms[0] === CONFIRM_ENABLE_PLAIN, '雲端上沒有自動同步的資料時，應該問簡單的確認');
    const snaps = snapshotNames(d.dir).filter((n) => !backupsBefore.includes(n) && n.includes('before-enable-new-sync'));
    ev.push(`快照：${snaps.join('、') || '(沒有)'}`);
    check(snaps.length === 1, '應該剛好多一份 before-enable-new-sync 快照');
    const setting = d.readSetting();
    check(setting?.enabled === true && typeof setting.enabledAt === 'number' && setting.enabledAt >= clickAt - 5_000, '開關檔應該是開著、enabledAt 是剛剛');
    const order = probeBeforeFirstDataPut(ctx.requests.slice(reqAt));
    ev.push(`探測 PUT #${order.probePut?.seq ?? '-'} ${order.probePut?.path ?? ''}；第一次資料 PUT #${order.firstDataPut?.seq ?? '-'} ${order.firstDataPut?.path ?? ''}；探測前的寫入 ${order.writesBeforeProbe.length} 個`);
    check(order.ok, `探測要在第一次資料 PUT 之前：${order.writesBeforeProbe.map((r) => `${r.method} ${r.path}`).join('; ')}`);
    const files = lsyncFiles(ctx);
    check(files.length === 1, `雲端 /LifeSync/sync/ 應該剛好一個 .lsync：${files.join('、')}`);
    const header = lsyncHeader(ctx, files[0]);
    const local = d.dataSetId();
    ev.push(`.lsync：${files[0]}（dataSetId ${header.dataSetId}；資料檔 _sync.dataSetId ${local}）`);
    check(local && header.dataSetId === local, '雲端 .lsync 的 dataSetId 要和資料檔一樣');
    const a = d.activation();
    ev.push(`啟用紀錄：probe ${a.probe?.ok}、firstSync ${a.firstSync?.ok}（${a.firstSync?.detail ?? ''}）、galleryProbe ${a.galleryProbe?.detail}、galleryCopy ${a.galleryCopy?.status} ${a.galleryCopy?.copied}/${a.galleryCopy?.total}、savepoint ${a.savepoint?.ok}、completedAt ${a.completedAt ? '有' : '沒有'}`);
    check(a.completedAt && a.galleryCopy?.status === 'done' && a.galleryCopy.copied === main.images.length, '啟用步驟要全部做完、舊圖庫全部複製');
    const copyCheck = legacyGalleryCopyCheck(davDir(ctx));
    ev.push(`舊圖庫 ${copyCheck.total} 張：新圖庫內容相同 ${copyCheck.same.length}、沒有 ${copyCheck.missing.length}、不同 ${copyCheck.different.length}`);
    check(copyCheck.same.length === main.images.length && copyCheck.missing.length === 0 && copyCheck.different.length === 0, '舊圖庫要原樣複製到新圖庫');
  },

  async A5(ctx, ev) {
    await stopMain(ctx);
    const variants = [
      { label: 'nocopymove', options: { allowCopyMove: false }, title: 'COPY/MOVE 回 501' },
      { label: 'ignoreow', options: { ignoreOverwrite: true }, title: '不理 Overwrite: F' },
    ] as const;
    const problems: string[] = [];
    for (const v of variants) {
      const s = await prepareOffSandbox(ctx, v.label, { images: 4 });
      try {
        // 舊的上傳（要 COPY 存舊版）在一般的假雲端上做完；啟用前才換成這種雲端（同一個資料夾）
        await openMock(ctx, s.mockRoot, v.options);
        const reqAt = ctx.requests.length;
        await enableNewSync(ctx, s.desktop);
        s.phase = 'on';
        const a = s.desktop.activation();
        const reqs = ctx.requests.slice(reqAt);
        const copyMove = reqs.filter((r) => r.method === 'COPY' || r.method === 'MOVE');
        const copyCheck = legacyGalleryCopyCheck(davDir(ctx));
        const files = lsyncFiles(ctx);
        ev.push(
          `${v.title}：探測 support ${J(a.probe?.support ?? {})}；圖庫檢查 ${a.galleryProbe?.detail}（copy ${a.galleryProbe?.result?.copy}、move ${a.galleryProbe?.result?.move}）；` +
            `複製 ${a.galleryCopy?.status} ${a.galleryCopy?.copied}/${a.galleryCopy?.total}${a.galleryCopy?.overwroteServer ? '（伺服器會蓋掉）' : ''}；` +
            `COPY/MOVE 請求 ${copyMove.length} 個（${[...new Set(copyMove.map((r) => r.status))].join(',')}）；內容相同 ${copyCheck.same.length}/${copyCheck.total}；.lsync ${files.length} 個`,
        );
        const ok = (cond: unknown, msg: string) => {
          if (!cond) problems.push(`${v.title}：${msg}`);
        };
        ok(a.completedAt, '啟用步驟沒做完');
        ok(a.galleryCopy?.status === 'done' && a.galleryCopy.failed === 0 && (a.galleryCopy.sizeMismatch?.length ?? 0) === 0, '舊圖庫複製沒有完整成功');
        ok(copyCheck.same.length === s.images.length && copyCheck.missing.length === 0 && copyCheck.different.length === 0, '新圖庫和舊圖庫內容不同');
        ok(files.length === 1, `.lsync 應該一個，有 ${files.length} 個`);
        if (v.label === 'nocopymove') {
          ok(a.probe?.support?.copy === false && a.probe?.support?.move === false, '探測應該記下不支援 COPY/MOVE');
          ok(a.galleryProbe?.result?.copy === 'unsupported' && a.galleryProbe?.result?.move === 'unsupported', '圖庫檢查應該記下不支援');
          ok(copyMove.every((r) => r.status === 501), 'COPY/MOVE 應該都是 501');
        } else {
          ok(a.galleryProbe?.detail === 'overwrote', '圖庫檢查應該是 overwrote');
          ok(a.galleryCopy?.overwroteServer === true, '複製紀錄應該記下伺服器會蓋掉');
        }
      } finally {
        await s.desktop.close();
      }
    }
    check(problems.length === 0, problems.join('；'));
  },

  async A6(ctx, ev) {
    await stopMain(ctx);
    const s = await prepareOffSandbox(ctx, 'cancel', { images: 10 });
    try {
      const rootGalleryBefore = listTree(path.join(davDir(ctx), 'gallery')).files;
      // 每個 COPY 慢 1.5 秒，才來得及按取消
      const slow = ctx.mock!.faults.add({ method: 'COPY', action: { type: 'delay', ms: 1_500 } });
      await clickEnable(s.desktop);
      const p = s.desktop.p;
      await p.openSettings();
      const copied = () => {
        const dir = path.join(davDir(ctx), 'LifeSync', 'gallery');
        return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.e2ee')).length : 0;
      };
      await waitFor('開始複製舊圖庫、複製了 2 張', async () => {
        const view = await p.activationView();
        if (view.kind === 'attention') throw new CheckFailed(`啟用步驟要處理：${oneLine(view.text, 300)}`);
        return view.buttons.includes(ACTIVATION_CANCEL_BUTTON) && copied() >= 2;
      }, { timeoutMs: 180_000, intervalMs: 300 });
      await p.click('[data-activation="progress"] button', ACTIVATION_CANCEL_BUTTON);
      const r1 = await waitFor('取消的紀錄', async () => {
        const c = s.desktop.activation().galleryCopy;
        if (c?.status === 'done') throw new CheckFailed('來不及取消就複製完了');
        return c?.status === 'cancelled' ? c : null;
      }, { timeoutMs: 30_000 });
      ev.push(`取消：${r1.status}，共 ${r1.total} 張，這次複製 ${r1.copied}、之前就有 ${r1.already}`);
      check((r1.copied ?? 0) >= 1 && (r1.copied ?? 0) < (r1.total ?? 0), '取消時應該複製了一部分');
      slow.remove();
      await waitFor('「再試一次」', async () => (await p.activationView()).buttons.includes(ACTIVATION_RETRY_BUTTON), { timeoutMs: 20_000 });
      await p.click('[data-activation="progress"] button', ACTIVATION_RETRY_BUTTON);
      const r2 = await waitFor('接著複製完', async () => {
        const c = s.desktop.activation().galleryCopy;
        return c?.status === 'done' ? c : null;
      }, { timeoutMs: 120_000 });
      ev.push(`再試一次：${r2.status}，共 ${r2.total} 張，這次複製 ${r2.copied}、之前就有 ${r2.already}、失敗 ${r2.failed}`);
      check(r2.total === s.images.length, `總數應該是 ${s.images.length}`);
      check((r2.copied ?? 0) + (r2.already ?? 0) === r2.total, '這次複製 + 之前就有 應該等於全部');
      check((r2.already ?? 0) >= (r1.copied ?? 0), '取消前複製的，第二次應該算「之前就有」');
      await waitActivationDone(ctx, s.desktop);
      const copyCheck = legacyGalleryCopyCheck(davDir(ctx));
      ev.push(`新圖庫內容和舊的相同 ${copyCheck.same.length}/${copyCheck.total}`);
      check(copyCheck.same.length === s.images.length, '新圖庫要和舊圖庫內容一樣');
      const diff = diffTrees(rootGalleryBefore, listTree(path.join(davDir(ctx), 'gallery')).files);
      ev.push(`根目錄 /gallery/ 前後：${diff.length === 0 ? `一樣（${rootGalleryBefore.size} 個檔，逐位元組）` : diff.join('；')}`);
      check(diff.length === 0, '根目錄 /gallery/ 不該變');
    } finally {
      await s.desktop.close();
    }
  },

  async A7(ctx, ev) {
    const adbExe = defaultAdbPath();
    const hostAdb = new Adb(adbExe, null);
    const devices = parseAdbDevices((await hostAdb.run(['devices'])).stdout.toString());
    const chosen = chooseDevice(devices, { serial: ctx.options.serial, allowPhysical: false });
    if (chosen) {
      const devAdb = new Adb(adbExe, chosen.serial);
      const forwards = (await devAdb.run(['forward', '--list'], { allowFail: true })).stdout.toString();
      const appRunning = (await devAdb.shell(`pidof ${TEST_APP_ID}`, { allowFail: true })).trim() !== '';
      const otherE2e = otherEmulatorUsers(listNodeProcesses(), process.pid);
      const busy = emulatorBusyReason({ forwards, appRunning, otherMockPortBusy: !(await isPortFree(OTHER_MOCK_PORT)), otherE2e });
      if (busy) throw new Skip(`SKIPPED-BUSY：模擬器 ${chosen.serial} 有別人在用（${busy}）；之後沒人用時再跑 --only A7`);
    }
    const main = await ensureMainOn(ctx);
    const apk = await prepareE2eApk(ctx);
    const device = await findOrStartEmulator(hostAdb, { serial: ctx.options.serial, allowPhysical: false, avd: ctx.options.avd }, ctx.cleanup, ctx.log);
    check(!device.physical && isEmulatorSerial(device.serial), '只能用模擬器');
    const adb = new Adb(adbExe, device.serial);
    const app = new TestApp(adb, device);
    ctx.log(`[e2e] 安裝 ${apk} 到 ${device.serial}…`);
    await adb.run(['install', '-r', apk], { timeoutMs: 180_000 });
    await app.clear();
    const phonePort = await freePort();
    const removeForward = ctx.cleanup.add('移除 adb forward', async () => void (await adb.run(['forward', '--remove', `tcp:${phonePort}`], { allowFail: true })));
    const stopApp = ctx.cleanup.add('關掉手機上的測試版 App', () => app.forceStop());
    let phone: CdpSession | null = null;
    try {
      await app.launch();
      const pid = await waitFor('App 的程序', () => app.pid(), { timeoutMs: 30_000 });
      const socket = `webview_devtools_remote_${pid}`;
      await waitFor('WebView 的除錯通道', async () => (await adb.shell('cat /proc/net/unix', { allowFail: true })).includes(socket), { timeoutMs: 30_000 });
      await adb.run(['forward', `tcp:${phonePort}`, `localabstract:${socket}`]);
      phone = (await attachToPage(phonePort, { timeoutMs: 30_000, match: (t) => t.type === 'page' && /^https?:\/\/localhost/.test(t.url) })).session;
      const hook = 'window.__lifesyncSyncDebug';
      await waitFor('手機的除錯掛鉤', () => phone!.evaluate<boolean>(`typeof ${hook} === 'object' && ${hook} !== null`), { timeoutMs: 30_000 });
      const phoneSync = () => phone!.evaluate<{ status: string; started: string | null; reason: string | null } | null>(`${hook}.syncNow().then((o) => o && ({ status: o.status, started: o.started ?? null, reason: o.reason ?? null }))`, { timeoutMs: 90_000 });
      await desktopSyncNow(main.desktop);
      const join = await phoneSync();
      ev.push(`手機立即同步：${join?.status} started=${join?.started} reason=${join?.reason}`);
      // App 一打開就自己同步一次（desktopSync.start 的 'load'），加入那一次早在這個手動同步之前完成，所以這裡的 started 通常是 null；
      // 是不是真的加入了，看雲端有沒有第二台裝置的檔，和後面 sync-compare 的資料組代號是否相同
      check(join?.status === 'synced', '手機應該同步成功');
      const deviceFiles = fs.readdirSync(path.join(davDir(ctx), 'LifeSync', 'sync')).filter((n) => n.endsWith('.lsync'));
      ev.push(`雲端裝置檔 ${deviceFiles.length} 個`);
      check(deviceFiles.length === 2, `手機加入後雲端應該有 2 個裝置檔，實際 ${deviceFiles.length}`);
      const runAdb: AdbRunner = (args) => {
        const res = spawnSync(adbExe, args, { maxBuffer: 64 * 1024 * 1024 });
        if (res.status !== 0) throw new Error(`adb failed: ${res.stderr?.toString().slice(0, 200)}`);
        return res.stdout;
      };
      let report = null;
      for (let round = 0; round < 3; round++) {
        await desktopSyncNow(main.desktop);
        await phoneSync();
        await desktopSyncNow(main.desktop);
        report = await compareSides(
          { kind: 'sandbox', dir: main.desktop.dir },
          { kind: 'adb', appId: TEST_APP_ID, serial: device.serial },
          { cloudDavDir: davDir(ctx), masterPassword: ctx.cloud.config.masterPassword },
          runAdb,
        );
        if (report.ok) break;
      }
      ev.push(...formatReport(report!).split('\n').filter((l) => /^RESULT|content identical|shared sync meta identical/.test(l)));
      check(report!.ok, `sync-compare：${report!.problems.join('; ')}`);
      const phoneGallery = (await app.list('files/gallery')).sort();
      const referenced = referencedGalleryNames(main.desktop.readData());
      const missing = referenced.filter((n) => !phoneGallery.includes(n));
      ev.push(`資料用到的圖 ${referenced.length} 張，手機缺 ${missing.length} 張`);
      check(missing.length === 0, `手機缺圖：${missing.join('、')}`);
    } finally {
      await phone?.close().catch(() => {});
      await app.forceStop().catch(() => {});
      await adb.run(['forward', '--remove', `tcp:${phonePort}`], { allowFail: true }).catch(() => undefined);
      removeForward();
      stopApp();
    }
  },

  async A8(ctx, ev) {
    const main = await ensureMainOn(ctx);
    const d = main.desktop;
    const id0 = d.dataSetId();
    const files0 = lsyncFiles(ctx);
    check(id0 && files0.length === 1, '開著時應該有 dataSetId 和一個 .lsync');
    const head0 = lsyncHeader(ctx, files0[0]);
    // 開 → 關
    await d.p.openSettings();
    await d.p.click('button', CLOSE_NEW_SYNC_BUTTON);
    await d.waitRelaunch();
    await d.p.openSettings();
    const off = d.readSetting();
    const cardShown = await d.p.eval<boolean>(`[...document.querySelectorAll('h3')].some((h) => h.textContent.includes(${J(ENABLE_CARD_TITLE)}))`);
    ev.push(`關閉後：開關檔 enabled=${off?.enabled}；設定頁有「${ENABLE_CARD_TITLE}」小區塊：${cardShown}；dataSetId ${d.dataSetId()}`);
    check(off?.enabled === false && cardShown, '關閉後應該回到關著的畫面');
    check(d.dataSetId() === id0, '關閉後資料檔的 dataSetId 不該變');
    main.phase = 'off';
    // 關 → 開
    const reqAt = ctx.requests.length;
    const confirms = await clickEnable(d);
    // 同一組資料（雲端同步檔和本機 _sync 的資料組代號一樣）才是「接著用」：只問簡單的確認，不問「改用雲端」或「另一組資料」
    ev.push(`畫面問的確認：${confirms.length ? oneLine(confirms[0], 60) : '(沒讀到)'}`);
    check(!confirms.includes(CONFIRM_ENABLE_USE_CLOUD) && !confirms.includes(CONFIRM_ENABLE_OTHER_DATA_SET), '這台之前開過、雲端上是同一組資料，不該問「改用雲端」或「另一組資料」的確認');
    check(confirms.length === 0 || confirms[0] === CONFIRM_ENABLE_PLAIN, '應該只問簡單的確認');
    main.phase = 'on';
    await waitActivationDone(ctx, d);
    await desktopSyncNow(d);
    const id1 = d.dataSetId();
    const files1 = lsyncFiles(ctx);
    const head1 = lsyncHeader(ctx, files1[0]);
    const newDevicePuts = ctx.requests.slice(reqAt).filter((r) => r.method === 'PUT' && /^\/LifeSync\/sync\/[^/]+\.lsync$/.test(r.path) && !r.path.endsWith(`/${files0[0]}`));
    ev.push(`再啟用後：dataSetId ${id0} → ${id1}；.lsync ${files0.join('、')} → ${files1.join('、')}；雲端檔頭 dataSetId ${head0.dataSetId} → ${head1.dataSetId}、deviceId ${head0.deviceId} → ${head1.deviceId}；別台檔名的 PUT ${newDevicePuts.length} 個`);
    check(id1 === id0 && head1.dataSetId === head0.dataSetId, 'dataSetId 應該不變（沒有重新轉換）');
    check(files1.length === 1 && files1[0] === files0[0] && head1.deviceId === head0.deviceId, '雲端應該還是同一個裝置檔');
    check(newDevicePuts.length === 0, '不該上傳新的裝置檔');
    check(d.activation().completedAt, '啟用紀錄應該還是做完的');
  },

  async A9(ctx, ev) {
    const main = await ensureMainOn(ctx);
    const d = main.desktop;
    const dav = davDir(ctx);
    // 一張沒複製過的舊圖庫檔（直接放進假雲端）：要留著
    const unverified = '/gallery/e2e-unverified.png.e2ee';
    fs.writeFileSync(path.join(dav, 'gallery', 'e2e-unverified.png.e2ee'), crypto.randomBytes(3_000));
    // 關掉 App，把開關檔的 enabledAt 往前調 8 天（App 開著時改會被蓋掉）
    await d.close();
    const backdated = backdateEnabledAt(fs.readFileSync(d.settingFile, 'utf-8'), Date.now(), 8);
    fs.writeFileSync(d.settingFile, backdated.text, 'utf-8');
    ev.push(`enabledAt 改成 ${new Date(backdated.setting.enabledAt!).toISOString()}`);
    await d.start({ LIFESYNC_SANDBOX_CLEANUP_DIALOG: 'confirm' });
    await waitActivationDone(ctx, d);
    await desktopSyncNow(d);
    const before = listTree(dav);
    const lifeSyncBefore = listTree(path.join(dav, 'LifeSync')).files;
    const prevBefore = prevVersions(ctx);
    const p = d.p;
    await p.click('[data-slot="legacy-cleanup"] button', CLEANUP_OPEN_BUTTON);
    const planText = await waitFor('清理計畫', () => p.text('[data-testid="legacy-cleanup-plan"]'), { timeoutMs: 60_000 });
    ev.push(`計畫：${oneLine(planText, 300)}`);
    check(!planText.includes(CLEANUP_BLOCKED_HEADING), '條件應該都符合');
    check(planText.includes(unverified), '沒複製過的舊圖庫檔應該列在留著的檔裡');
    const reqAt = ctx.requests.length;
    await p.click('[data-slot="legacy-cleanup"] button', CLEANUP_DELETE_BUTTON);
    const result = await waitFor('清理結果', async () => {
      const t = await p.eval<string | null>(`(() => { const card = document.querySelector('[data-testid="legacy-cleanup-card"]'); const boxes = card ? [...card.querySelectorAll('[role="status"]')] : []; const last = boxes[boxes.length - 1]; return last && !last.textContent.includes('正在') ? last.textContent : null; })()`);
      return t;
    }, { timeoutMs: 120_000 });
    ev.push(`結果：${oneLine(result, 200)}；畫面確認 ${(await p.confirms()).length} 次（沙盒自動回答主程序的確認）`);
    check(result.includes('清好了'), '應該全部清好');
    const after = listTree(dav);
    const reqs = ctx.requests.slice(reqAt);
    const cleanupReqs = checkCleanupRequests(reqs, new Set(before.files.keys()));
    const expected = [`/${LEGACY_BACKUP}`, ...prevBefore.map((n) => `/${n}`), ...main.images.map((n) => `/gallery/${n}.e2ee`)].sort();
    const gone = [...before.files.keys()].filter((f) => !after.files.has(f)).sort();
    ev.push(`刪掉 ${gone.length} 個：${gone.join('、')}`);
    ev.push(`清理時的請求：${Object.entries(countBy(reqs.map((r) => r.method))).map(([m, n]) => `${m} ${n}`).join('、')}；DELETE 不是清理前就有的檔 ${cleanupReqs.notFiles.length} 個；其他寫入 ${cleanupReqs.otherWrites.length} 個`);
    check(J(gone) === J(expected), `刪掉的檔不對：應該是 ${expected.join('、')}`);
    check(cleanupReqs.notFiles.length === 0 && cleanupReqs.otherWrites.length === 0, `只准刪單一檔案：${[...cleanupReqs.notFiles, ...cleanupReqs.otherWrites.map((r) => `${r.method} ${r.path}`)].join('; ')}`);
    check(J([...cleanupReqs.deletes].sort()) === J(expected), 'DELETE 的路徑應該剛好是刪掉的那些檔');
    // 順序（S8）：舊圖庫 → 舊版本 → 主備份 .dat 最後
    const kindOf = (p2: string) => (p2.startsWith('/gallery/') ? 0 : p2 === `/${LEGACY_BACKUP}` ? 2 : 1);
    const kinds = cleanupReqs.deletes.map(kindOf);
    ev.push(`刪除順序：${cleanupReqs.deletes.map((p2) => ['圖', '舊版', '主備份'][kindOf(p2)]).join(' → ')}`);
    check(kinds.every((k, i) => i === 0 || kinds[i - 1] <= k) && kinds[kinds.length - 1] === 2, '刪除順序應該是舊圖庫 → 舊版本 → 主備份 .dat 最後');
    check(after.files.has(unverified) && after.dirs.has('/gallery'), '沒複製過的舊圖庫檔和 /gallery/ 資料夾要留著');
    const lifeSyncDiff = diffTrees(lifeSyncBefore, listTree(path.join(dav, 'LifeSync')).files);
    ev.push(`/LifeSync/ 前後：${lifeSyncDiff.length === 0 ? `一樣（${lifeSyncBefore.size} 個檔，逐位元組）` : lifeSyncDiff.join('；')}；/gallery/ 還在、留著 ${unverified}`);
    check(lifeSyncDiff.length === 0, '/LifeSync/ 不該變');
  },
};

function countBy(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}

/** 沙盒裡快照檔的名稱（backups\ 底下，不看建置複本和 Electron 的資料夾） */
function snapshotNames(dir: string): string[] {
  const backups = path.join(dir, 'backups');
  return fs.existsSync(backups) ? fs.readdirSync(backups) : [];
}

/**
 * A7 的測試版 APK：內建的測試用雲端設定是 http://127.0.0.1:8766/（模擬器上換成 10.0.2.2）。
 * 建置時把 TEMP／TMP 指到 ensureE2eCloudConfig 的資料夾，scripts/android-gradle.ts 就讀到那份設定；
 * 建好後複製一份到那個資料夾，再把專案裡原本的 APK 和 cap sync 改寫的 Gradle 檔改回去（不影響 phone:e2e --skip-build）。
 */
async function prepareE2eApk(ctx: Ctx): Promise<string> {
  const target = path.join(ctx.cloud.tempRoot, 'app-dev-debug-8766.apk');
  if (ctx.options.skipBuild) {
    check(fs.existsSync(target), `沒有 ${target}（先不加 --skip-build 跑一次 A7）`);
    return target;
  }
  const keep = snapshotFiles(PROJECT_ROOT, [APK_REL, ...GENERATED_GRADLE_FILES]);
  try {
    for (const cmd of buildCommands().map(assertAllowedCommand)) {
      const logFile = path.join(ctx.workDir, 'apk-build.log');
      ctx.log(`[e2e] 建置 A7 用的測試版 APK：${cmd.command} ${cmd.args.join(' ')}（TEMP=${ctx.cloud.tempRoot}；紀錄：${logFile}）`);
      const out = fs.openSync(logFile, 'a');
      const env = { ...process.env, TEMP: ctx.cloud.tempRoot, TMP: ctx.cloud.tempRoot };
      // Windows 的 npm 是 .cmd，要經過 shell；參數是固定的（buildCommands）
      const child =
        process.platform === 'win32'
          ? spawn([cmd.command, ...cmd.args].join(' '), { cwd: PROJECT_ROOT, stdio: ['ignore', out, out], shell: true, windowsHide: true, env })
          : spawn(cmd.command, cmd.args, { cwd: PROJECT_ROOT, stdio: ['ignore', out, out], windowsHide: true, env });
      fs.closeSync(out);
      const code = await new Promise<number>((resolve) => child.on('exit', (c) => resolve(c ?? 1)));
      check(code === 0, `建置失敗（${code}），看 ${logFile}`);
    }
    fs.copyFileSync(path.join(PROJECT_ROOT, APK_REL), target);
    return target;
  } finally {
    const restored = restoreFiles(PROJECT_ROOT, keep);
    if (restored.length) ctx.log(`[e2e] 改回：${restored.join('、')}`);
  }
}

// ── 主程式 ──────────────────────────────────────────────────────────────────

interface ScenarioResult {
  id: ActivationScenarioId;
  title: string;
  status: 'pass' | 'fail' | 'skip';
  evidence: string[];
  error?: string;
  ms: number;
}

const HELP = `用法：npm run activation:e2e -- [--only A1,A4] [--skip-build] [--serial emulator-5554] [--avd <模擬器名稱>] [--keep]`;

function printTable(results: ScenarioResult[]) {
  const mark = { pass: 'PASS   ', fail: 'FAIL   ', skip: 'SKIPPED' } as const;
  console.log('\n情境結果：');
  for (const r of [...results].sort((a, b) => a.id.localeCompare(b.id))) {
    console.log(`${mark[r.status]}  ${r.id} ${r.title}（${(r.ms / 1000).toFixed(1)} 秒）`);
    for (const e of r.evidence) console.log(`          - ${e}`);
    if (r.error) console.log(`          ! ${r.error}`);
  }
  const count = (s: ScenarioResult['status']) => results.filter((r) => r.status === s).length;
  console.log(`\n通過 ${count('pass')}、失敗 ${count('fail')}、略過 ${count('skip')}`);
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
  let options: ActivationE2eOptions;
  try {
    options = parseActivationArgs(process.argv.slice(2));
  } catch (e) {
    console.error(HELP);
    console.error(messageOf(e));
    process.exit(2);
  }
  if (options.help) {
    console.log(HELP);
    return;
  }
  const workDir = assertSafeWorkDir(fs.mkdtempSync(path.join(os.tmpdir(), `lifesync-activation-e2e-${stamp()}-`)));
  const logFile = path.join(workDir, 'e2e.log');
  const log = (line: string) => {
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    if (!line.startsWith('[mock]')) console.log(line);
  };
  const cleanup = new Cleanup();
  const ctx: Ctx = {
    options,
    workDir,
    log,
    cleanup,
    cloud: ensureE2eCloudConfig(),
    mock: null,
    requests: [],
    createdDirs: [],
    desktops: [],
    main: null,
  };
  // 收尾（後加的先做）：關掉所有沙盒（含重新啟動後留下的 Electron）、假雲端
  cleanup.add('關掉假雲端', async () => {
    if (ctx.mock) await ctx.mock.close();
    ctx.mock = null;
  });
  cleanup.add('關掉所有沙盒', async () => {
    for (const d of ctx.desktops) {
      await d.page?.session.close().catch(() => {});
      d.forceKill();
    }
  });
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
    log(`[e2e] 測試用雲端設定：${ctx.cloud.file}`);
    if (!(await isPortFree(E2E_MOCK_PORT))) throw new Error(`連接埠 ${E2E_MOCK_PORT} 已經有人在用（可能是另一份這個測試），這次不跑`);
    for (const id of scenarioOrder(options.only)) {
      if (interrupted) break;
      const ev: string[] = [];
      const t0 = Date.now();
      log(`\n[e2e] ── ${id} ${TITLES[id]}`);
      try {
        await scenarios[id](ctx, ev);
        results.push({ id, title: TITLES[id], status: 'pass', evidence: ev, ms: Date.now() - t0 });
      } catch (e) {
        const status = e instanceof Skip ? 'skip' : 'fail';
        results.push({ id, title: TITLES[id], status, evidence: ev, error: messageOf(e), ms: Date.now() - t0 });
        log(`[e2e] ${id} ${status}：${messageOf(e)}`);
      }
      for (const e of ev) log(`[e2e]   ${e}`);
    }
    exitCode = results.some((r) => r.status === 'fail') ? 1 : 0;
  } catch (e) {
    log(`[e2e] 中止：${messageOf(e)}`);
  } finally {
    const failed = await cleanup.runAll(log);
    if (failed.length) log(`[e2e] 有收尾沒做完：${failed.join('、')}`);
    // 重新啟動後留下的 Electron（依指令列）：再確認一次
    for (const d of ctx.desktops) {
      const left = d.leftovers();
      if (left.length) {
        log(`[e2e] 沙盒 ${d.label} 還有 ${left.length} 個 Electron，關掉`);
        for (const p of left) killPid(p.pid);
      }
    }
    fs.writeFileSync(path.join(workDir, 'report.json'), JSON.stringify(results, null, 2));
    fs.writeFileSync(path.join(workDir, 'requests.json'), JSON.stringify(ctx.requests, null, 1));
    if (!options.keep) {
      const notRemoved = ctx.createdDirs.filter((dir) => !removeDir(dir));
      log(`[e2e] 刪掉沙盒和假雲端的資料夾 ${ctx.createdDirs.length - notRemoved.length} 個${notRemoved.length ? `；刪不掉：${notRemoved.join('、')}` : ''}`);
    } else {
      log(`[e2e] 留下的資料夾：${ctx.createdDirs.join('、')}`);
    }
    printTable(results);
    console.log(`\n證據資料夾：${workDir}`);
  }
  process.exit(exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
