// 用暫存資料安全地啟動開發版，完全不碰真實資料。
//
// 用法（在專案資料夾執行）：
//   npm run sandbox                          空白資料，開 Electron
//   npm run sandbox -- --copy <資料檔路徑>    複製一份資料檔進沙盒（來源只讀不寫）
//   npm run sandbox -- --copy-installed      複製安裝版的資料檔（%APPDATA%\lifesync-app\data\lifesync-data.json）
//   npm run sandbox -- --reuse <沙盒資料夾>   沿用之前建立的沙盒（例如關窗後再開，確認資料有存到）
//   npm run sandbox -- --browser             改用瀏覽器模式（server.ts + 網頁），可和上面的參數一起用
//   npm run sandbox -- --built               不開 vite 開發伺服器，改用建置好的版本開 Electron（可以同時開好幾個）
//   npm run sandbox -- --new-sync            啟動時加上 LIFESYNC_NEW_SYNC=1（新同步功能的開關，electron/syncIdentity.ts 的 isNewSyncEnabled 讀它），
//                                            並指向測試用雲端設定（系統暫存資料夾的 lifesync-sync-test\config.json，見 ensureSyncTestConfig）
//   node scripts/dev-sandbox.ts --no-launch  只建立沙盒資料夾、印出路徑就結束，不啟動任何程式
//   npm run sandbox -- --built --debug-port 9301
//                                            給 Electron 加上 --remote-debugging-port=9301（只聽本機），讓自動測試用 CDP 操作畫面
//
// 複製進來的資料會清掉雲端設定（網址、帳號、密碼、主密碼，並關閉雲端），避免誤連真實雲端。
// 沙盒放在系統暫存資料夾，結束後不會自動刪除，方便檢查；路徑會印在畫面上。
//
// --built 的做法：
// - 建置結果（dist/、dist-electron/）比原始碼舊或不存在時，先跑一次 vite build（和開發模式一樣不做型別檢查）。
//   同時開好幾個沙盒時用一個鎖檔排隊，只有一個會建置，其他等它建好直接用。
// - 把建置結果複製一份到沙盒的 .app-build\ 再從那裡開 Electron。之後別人重新建置，已經開著的沙盒也不受影響。
// - Electron 自己的設定、快取（userData）由 electron/main.ts 依 LIFESYNC_DATA_DIR 放進沙盒的 .electron-userdata\，
//   每個沙盒各一份；開發版不申請「同時只能開一個」的鎖（electron/singleInstance.ts），所以可以同時開。
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { nodeError } from '../electron/nodeError.ts';
import { SYNC_TEST_CONFIG_ENV } from '../electron/newSyncMain.ts';
import { DEFAULT_PORT as MOCK_DEFAULT_PORT, LISTEN_HOST as MOCK_LISTEN_HOST, MOCK_PASSWORD, MOCK_USERNAME } from './mock-webdav.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DATA_FILE_NAME = 'lifesync-data.json';
/** 沙盒裡放建置結果複本的資料夾 */
export const APP_BUILD_DIR_NAME = '.app-build';

const HELP = `用法：
  npm run sandbox                          空白資料，開 Electron
  npm run sandbox -- --copy <資料檔路徑>    複製指定的資料檔進沙盒
  npm run sandbox -- --copy-installed      複製安裝版的資料檔
  npm run sandbox -- --reuse <沙盒資料夾>   沿用之前建立的沙盒
  npm run sandbox -- --browser             改用瀏覽器模式（server.ts + 網頁）
  npm run sandbox -- --built               改用建置好的版本開 Electron，可以同時開好幾個沙盒
  npm run sandbox -- --new-sync            打開新同步（測試中），連本機假雲端（另外執行 npm run mock-webdav）
  node scripts/dev-sandbox.ts --no-launch  只建立沙盒、印出路徑，不啟動程式
  npm run sandbox -- --built --debug-port <連接埠>
                                           開放 Electron 的遠端除錯連接埠（只聽本機），給自動測試操作畫面`;

function fail(message: string): never {
  console.error(`[sandbox] ${message}`);
  process.exit(1);
}

/** 參數寫錯（由 main 印出用法後結束） */
export class SandboxArgsError extends Error {}

export interface SandboxOptions {
  copyFrom: string | null;
  reuse: string | null;
  browser: boolean;
  /** 用建置好的版本開 Electron，不開 vite 開發伺服器 */
  built: boolean;
  /** 只建立沙盒、印出路徑，不啟動任何程式 */
  noLaunch: boolean;
  /** 啟動的程式加上 LIFESYNC_NEW_SYNC=1 */
  newSync: boolean;
  /** 給 Electron 加 --remote-debugging-port（只用在 --built）；null = 不開 */
  debugPort: number | null;
  help: boolean;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): SandboxOptions {
  const options: SandboxOptions = {
    copyFrom: null,
    reuse: null,
    browser: false,
    built: false,
    noLaunch: false,
    newSync: false,
    debugPort: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--copy') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new SandboxArgsError('--copy 後面要接資料檔路徑');
      options.copyFrom = path.resolve(value);
    } else if (arg === '--copy-installed') {
      const appData = env.APPDATA;
      if (!appData) throw new SandboxArgsError('找不到 APPDATA 環境變數，無法定位安裝版資料檔');
      options.copyFrom = path.join(appData, 'lifesync-app', 'data', DATA_FILE_NAME);
    } else if (arg === '--reuse') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new SandboxArgsError('--reuse 後面要接沙盒資料夾路徑');
      options.reuse = path.resolve(value);
    } else if (arg === '--browser') {
      options.browser = true;
    } else if (arg === '--built') {
      options.built = true;
    } else if (arg === '--no-launch') {
      options.noLaunch = true;
    } else if (arg === '--new-sync') {
      options.newSync = true;
    } else if (arg === '--debug-port') {
      const value = argv[++i];
      const port = Number(value);
      if (!value || !/^\d+$/.test(value) || port < 1024 || port > 65535) throw new SandboxArgsError('--debug-port 後面要接 1024～65535 的連接埠');
      options.debugPort = port;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new SandboxArgsError(`看不懂的參數：${arg}`);
    }
  }
  if (options.reuse && options.copyFrom) throw new SandboxArgsError('--reuse 不能和 --copy／--copy-installed 一起用');
  if (options.built && options.browser) throw new SandboxArgsError('--built 只用在 Electron，不能和 --browser 一起用');
  if (options.noLaunch && (options.built || options.browser || options.newSync)) {
    throw new SandboxArgsError('--no-launch 不會啟動程式，不能和 --built、--browser、--new-sync 一起用');
  }
  if (options.debugPort !== null && !options.built) throw new SandboxArgsError('--debug-port 只能和 --built 一起用');
  return options;
}

// 只接受系統暫存資料夾底下、由本腳本建立的沙盒，避免不小心指到真實資料夾
export function isSandboxDir(dir: string, tmpRoot = os.tmpdir()): boolean {
  const resolved = path.resolve(dir);
  return (
    path.dirname(resolved).toLowerCase() === path.resolve(tmpRoot).toLowerCase() &&
    path.basename(resolved).startsWith('lifesync-sandbox-') &&
    fs.existsSync(resolved) &&
    fs.statSync(resolved).isDirectory()
  );
}

function timeStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function createSandbox(copyFrom: string | null | undefined, tmpRoot = os.tmpdir()): string {
  // mkdtemp 會在名稱後加上隨機字元，保證是全新的空資料夾（同一秒建立兩個也不會撞名）
  const sandboxDir = fs.mkdtempSync(path.join(tmpRoot, `lifesync-sandbox-${timeStamp()}-`));

  if (copyFrom) {
    try {
      copyDataInto(copyFrom, sandboxDir);
    } catch (e) {
      // 複製失敗就不留下空的沙盒
      fs.rmSync(sandboxDir, { recursive: true, force: true });
      throw e;
    }
  }

  return sandboxDir;
}

// 讀取來源資料檔（只讀不寫），清掉雲端設定後寫進沙盒
function copyDataInto(copyFrom: string, sandboxDir: string) {
  let text: string;
  try {
    // 只讀取來源，絕不寫回
    text = fs.readFileSync(copyFrom, 'utf-8');
  } catch (e) {
    throw new Error(`讀不到來源資料檔：${copyFrom}（${nodeError(e).message}）`);
  }
  // 來源是任意的資料檔，還沒確認格式
  let data: unknown;
  try {
    data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (e) {
    throw new Error(`來源資料檔不是有效的 JSON：${copyFrom}（${nodeError(e).message}）`);
  }
  // 清掉雲端設定，避免沙盒誤連真實雲端；加密過的密碼在沙盒裡本來也解不開
  if (data && typeof data === 'object' && 'cloudConfig' in data && data.cloudConfig && typeof data.cloudConfig === 'object') {
    data.cloudConfig = {
      ...data.cloudConfig,
      url: '',
      username: '',
      password: '',
      masterPassword: '',
      enabled: false,
    };
  }
  fs.writeFileSync(path.join(sandboxDir, DATA_FILE_NAME), JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * 給啟動的程式用的環境變數：資料放沙盒；LIFESYNC_NEW_SYNC 只由 --new-sync 決定（不沿用外面設的）。
 * 也拿掉外面可能殘留、會讓程式走錯路的設定：
 * VITE_DEV_SERVER_URL（Electron 會改去連開發伺服器）、ELECTRON_RUN_AS_NODE（Electron 會變成單純的 Node）、
 * LIFESYNC_NO_ELECTRON（vite 不會開 Electron；瀏覽器模式另外設定）。
 */
export function buildChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  sandboxDir: string,
  options: { newSync: boolean; syncTestConfig?: string | null },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, LIFESYNC_DATA_DIR: sandboxDir };
  for (const key of ['VITE_DEV_SERVER_URL', 'ELECTRON_RUN_AS_NODE', 'LIFESYNC_NO_ELECTRON', 'LIFESYNC_NEW_SYNC', SYNC_TEST_CONFIG_ENV]) delete env[key];
  if (options.newSync) {
    env.LIFESYNC_NEW_SYNC = '1';
    if (options.syncTestConfig) env[SYNC_TEST_CONFIG_ENV] = options.syncTestConfig;
  }
  return env;
}

/** 新同步的測試用雲端設定放在系統暫存資料夾的這個子資料夾（專案以外；每個沙盒共用，才能互相同步） */
export const SYNC_TEST_CONFIG_DIR_NAME = 'lifesync-sync-test';

/**
 * --new-sync：確保有一份測試用雲端設定，回傳檔案路徑。
 * 內容是本機假雲端（npm run mock-webdav，http://127.0.0.1:8765/）的網址、帳號、密碼，加上一組隨機產生的測試用主密碼
 * （不是用戶真正的主密碼，手機同步設計第 10 節）。已經有就沿用，好幾個沙盒才會用同一組主密碼、互相同步。
 */
export function ensureSyncTestConfig(tmpRoot = os.tmpdir()): string {
  const dir = path.join(tmpRoot, SYNC_TEST_CONFIG_DIR_NAME);
  const file = path.join(dir, 'config.json');
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(dir, { recursive: true });
  const config = {
    url: `http://${MOCK_LISTEN_HOST}:${MOCK_DEFAULT_PORT}/`,
    username: MOCK_USERNAME,
    password: MOCK_PASSWORD,
    masterPassword: `test-${crypto.randomBytes(12).toString('hex')}`,
  };
  // 'wx'：同時開兩個沙盒時只有一個寫得進去，另一個沿用它寫的
  try {
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf-8', flag: 'wx' });
  } catch (e) {
    if (nodeError(e).code !== 'EEXIST') throw e;
  }
  return file;
}

/** 會影響建置結果的檔案和資料夾（相對專案資料夾） */
export const BUILD_INPUTS = [
  'src',
  'electron',
  'public',
  'index.html',
  'vite.config.ts',
  'tailwind.config.js',
  'postcss.config.js',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.base.json',
  'tsconfig.app.json',
  'tsconfig.node.json',
];
/** vite build 一定會產生的檔案（相對專案資料夾） */
export const BUILD_OUTPUTS = ['dist/index.html', 'dist-electron/main.js', 'dist-electron/preload.js'];

/** 檔案或資料夾裡最新的修改時間；資料夾本身也算（刪掉檔案時資料夾的時間會變） */
function newestMtime(target: string): number {
  let st: fs.Stats;
  try {
    st = fs.statSync(target);
  } catch {
    return 0;
  }
  let newest = st.mtimeMs;
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(target)) newest = Math.max(newest, newestMtime(path.join(target, name)));
  }
  return newest;
}

/** 建置結果是否都在、而且比所有原始碼新 */
export function isBuildUpToDate(projectRoot: string): { upToDate: boolean; reason: string } {
  let oldestOutput = Infinity;
  for (const rel of BUILD_OUTPUTS) {
    const file = path.join(projectRoot, rel);
    if (!fs.existsSync(file)) return { upToDate: false, reason: `還沒有建置結果（缺 ${rel}）` };
    oldestOutput = Math.min(oldestOutput, fs.statSync(file).mtimeMs);
  }
  for (const rel of BUILD_INPUTS) {
    if (newestMtime(path.join(projectRoot, rel)) > oldestOutput) return { upToDate: false, reason: `${rel} 比建置結果新` };
  }
  return { upToDate: true, reason: '建置結果比原始碼新' };
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM：程序在，只是沒權限碰它
    return nodeError(e).code === 'EPERM';
  }
}

export interface BuildLockOptions {
  pollMs?: number;
  timeoutMs?: number;
  isAlive?: (pid: number) => boolean;
  /** 第一次發現要等別人時呼叫一次 */
  onWait?: () => void;
}

/**
 * 拿到鎖檔才執行 fn，執行完一定放掉。鎖檔裡寫的是拿鎖的程序編號；那個程序已經不在（例如建置到一半按了 Ctrl+C），
 * 就當作沒人拿，直接清掉。
 */
export async function withBuildLock<T>(lockFile: string, fn: () => Promise<T>, options: BuildLockOptions = {}): Promise<T> {
  const { pollMs = 500, timeoutMs = 10 * 60_000, isAlive = isProcessAlive, onWait } = options;
  const deadline = Date.now() + timeoutMs;
  let waited = false;
  for (;;) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      break;
    } catch (e) {
      if (nodeError(e).code !== 'EEXIST') throw e;
    }
    let holder = NaN;
    let lockAge = 0;
    try {
      holder = Number(fs.readFileSync(lockFile, 'utf-8').trim());
      lockAge = Date.now() - fs.statSync(lockFile).mtimeMs;
    } catch {
      // 剛好被放掉了，重來一次
      continue;
    }
    // 內容不是程序編號：可能是對方剛建立、還沒寫進去；放太久（超過 1 分鐘）就當作壞掉的鎖
    const stale = Number.isInteger(holder) && holder > 0 ? !isAlive(holder) : lockAge > 60_000;
    if (stale) {
      fs.rmSync(lockFile, { force: true });
      continue;
    }
    if (Date.now() > deadline) throw new Error(`等其他沙盒建置等太久了（鎖檔：${lockFile}）`);
    if (!waited) {
      waited = true;
      onWait?.();
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
}

/**
 * 把建置結果複製到沙盒的 .app-build\（先清掉舊的複本），回傳給 Electron 開的資料夾。
 * package.json 的 name 改成 lifesync-app-sandbox：Electron 換掉 userData 之前如果寫了什麼，
 * 也只會落在 %APPDATA%\lifesync-app-sandbox，碰不到安裝版的 %APPDATA%\lifesync-app。
 */
export function snapshotBuild(projectRoot: string, sandboxDir: string): string {
  const appDir = path.join(sandboxDir, APP_BUILD_DIR_NAME);
  fs.rmSync(appDir, { recursive: true, force: true });
  fs.mkdirSync(appDir);
  fs.cpSync(path.join(projectRoot, 'dist'), path.join(appDir, 'dist'), { recursive: true });
  fs.cpSync(path.join(projectRoot, 'dist-electron'), path.join(appDir, 'dist-electron'), { recursive: true });
  // 視窗圖示（electron/main.ts 用 ../public/app-icon.png）
  fs.mkdirSync(path.join(appDir, 'public'));
  fs.copyFileSync(path.join(projectRoot, 'public', 'app-icon.png'), path.join(appDir, 'public', 'app-icon.png'));
  const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ ...pkg, name: 'lifesync-app-sandbox' }, null, 2), 'utf-8');
  return appDir;
}

/** 每個專案資料夾一把建置鎖（同一台電腦有好幾份專案時互不影響） */
function buildLockFile(projectRoot: string): string {
  const hash = crypto.createHash('sha256').update(path.resolve(projectRoot).toLowerCase()).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `lifesync-sandbox-build-${hash}.lock`);
}

function runViteBuild(projectRoot: string): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // 要建置含 Electron 的電腦版
  delete env.LIFESYNC_NO_ELECTRON;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], {
      cwd: projectRoot,
      env,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => (code === 0 ? resolve() : reject(new Error(`vite build 失敗（${signal || code}）`))));
  });
}

/** --built：需要時先建置，再把建置結果複製進沙盒，回傳給 Electron 開的資料夾 */
async function prepareBuiltApp(sandboxDir: string): Promise<string> {
  // 拿著鎖做檢查、建置和複製：別的沙盒不會在複製到一半時重新建置
  return withBuildLock(
    buildLockFile(PROJECT_ROOT),
    async () => {
      const state = isBuildUpToDate(PROJECT_ROOT);
      if (state.upToDate) {
        console.log(`[sandbox] 沿用現有的建置結果（${state.reason}）`);
      } else {
        console.log(`[sandbox] 先建置（${state.reason}）…`);
        await runViteBuild(PROJECT_ROOT);
      }
      return snapshotBuild(PROJECT_ROOT, sandboxDir);
    },
    { onWait: () => console.log('[sandbox] 另一個沙盒正在建置，等它完成…') },
  );
}

/**
 * --built 時給 electron.exe 的參數。--debug-port：Chromium 的遠端除錯（CDP）連接埠，預設只聽 127.0.0.1，
 * 自動測試用它點畫面（第 1 階段計畫修訂 A18）。
 */
export function electronArgs(appDir: string, debugPort: number | null): string[] {
  return debugPort === null ? [appDir] : [`--remote-debugging-port=${debugPort}`, appDir];
}

function startChildren(sandboxDir: string, options: SandboxOptions, appDir: string | null, syncTestConfig: string | null) {
  const isWindows = process.platform === 'win32';
  const baseEnv = buildChildEnv(process.env, sandboxDir, { newSync: options.newSync, syncTestConfig });
  const children: ChildProcess[] = [];

  const run = (label: string, command: string, args: string[], env: NodeJS.ProcessEnv, useShell: boolean) => {
    const child = spawn(command, args, {
      cwd: PROJECT_ROOT,
      env,
      stdio: 'inherit',
      // Windows 上 npx 是 .cmd 檔，需要透過 shell 執行
      shell: useShell,
    });
    children.push(child);
    child.on('exit', (code, signal) => {
      console.log(`[sandbox] ${label} 已結束（${signal || code}）`);
      shutdown(code ?? 0);
    });
    child.on('error', (e) => {
      console.error(`[sandbox] 無法啟動 ${label}：${e.message}`);
      shutdown(1);
    });
    return child;
  };

  let shuttingDown = false;
  const shutdown = (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of children) {
      if (child.exitCode === null && !child.killed) child.kill();
    }
    console.log(`[sandbox] 沙盒資料保留在：${sandboxDir}`);
    setTimeout(() => process.exit(code), 500);
  };

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  if (options.browser) {
    run('server.ts', process.execPath, ['server.ts'], baseEnv, false);
    run('vite', 'npx', ['vite'], { ...baseEnv, LIFESYNC_NO_ELECTRON: '1' }, isWindows);
  } else if (appDir) {
    // electron 套件在 Node 裡 require 進來就是 electron.exe 的路徑
    const electronPath = createRequire(import.meta.url)('electron') as string;
    run('Electron（建置好的版本）', electronPath, electronArgs(appDir, options.debugPort), baseEnv, false);
  } else {
    run('vite + Electron', 'npx', ['vite'], baseEnv, isWindows);
  }
}

async function main() {
  let options: SandboxOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof SandboxArgsError)) throw e;
    console.log(HELP);
    fail(e.message);
  }
  if (options.help) {
    console.log(HELP);
    return;
  }

  let sandboxDir: string;
  if (options.reuse) {
    if (!isSandboxDir(options.reuse)) {
      fail(`不是本腳本建立的沙盒資料夾（必須在 ${os.tmpdir()} 底下，名稱以 lifesync-sandbox- 開頭）：${options.reuse}`);
    }
    sandboxDir = options.reuse;
  } else {
    try {
      sandboxDir = createSandbox(options.copyFrom);
    } catch (e) {
      fail(nodeError(e).message);
    }
  }

  // --no-launch：說明印到 stderr，stdout 只有沙盒資料夾路徑，方便其他程式直接拿來用
  const info = options.noLaunch ? console.error : console.log;
  const mode = options.noLaunch
    ? '不啟動程式（--no-launch）'
    : options.browser
      ? '瀏覽器（請開啟 vite 顯示的網址）'
      : options.built
        ? 'Electron（建置好的版本）'
        : 'Electron';
  info('');
  info(`[sandbox] 沙盒資料夾：${sandboxDir}`);
  info(`[sandbox] 資料檔：${path.join(sandboxDir, DATA_FILE_NAME)}${options.reuse ? '（沿用既有沙盒）' : options.copyFrom ? `（複製自 ${options.copyFrom}）` : '（空資料）'}`);
  info(`[sandbox] 模式：${mode}${options.newSync ? '；LIFESYNC_NEW_SYNC=1' : ''}${options.debugPort !== null ? `；遠端除錯 127.0.0.1:${options.debugPort}` : ''}${options.noLaunch ? '' : '；按 Ctrl+C 結束'}`);
  info('');

  if (options.noLaunch) {
    console.log(sandboxDir);
    return;
  }

  let syncTestConfig: string | null = null;
  if (options.newSync) {
    try {
      syncTestConfig = ensureSyncTestConfig();
    } catch (e) {
      fail(`無法建立新同步的測試用雲端設定：${nodeError(e).message}`);
    }
    info(`[sandbox] 新同步的測試用雲端設定：${syncTestConfig}（連本機假雲端，請另外執行 npm run mock-webdav）`);
  }

  let appDir: string | null = null;
  if (options.built) {
    try {
      appDir = await prepareBuiltApp(sandboxDir);
    } catch (e) {
      fail(`無法準備建置好的版本：${nodeError(e).message}`);
    }
  }
  startChildren(sandboxDir, options, appDir, syncTestConfig);
}

// 直接執行時才啟動；被測試 import 時只提供函式
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => fail(nodeError(e).message));
}
