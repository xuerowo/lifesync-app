// 新同步在主程序這一側的其他部分（第 9 部分）：沙盒的測試用雲端設定、關窗前同步、本機存檔點資料夾。
// 設計見第 1 階段計畫草稿「Desktop integration」、第 1 階段計畫修訂 A11、A37、A53。
//
// 這裡的每一個功能都只在新同步打開時（electron/syncIdentity.ts 的 isNewSyncEnabled：沙盒 + --new-sync，
// 或第 6 階段用戶打開的開關檔）才註冊；沒開時什麼都不註冊、不讀寫任何檔案，關窗也照舊直接關（A11、A19）。
// 這個檔案刻意不 import electron，讓它能直接在 Node（Vitest）中測試。
import fs from 'fs';
import path from 'path';
import type { IpcMain, IpcMainEvent } from 'electron';
import { nodeError } from './nodeError.ts';
import { isLoopbackHost, parseHttpUrl } from '../src/shared/hostGuard.ts';
import { parseSavepointFileName } from '../src/sync/cloudLayout.ts';
import type { SavepointLocalRequest, SavepointLocalResponse, SyncTestConfig, SyncTestConfigResult } from '../src/shared/newSyncIpc.ts';
import type { NewSyncConfigSource } from '../src/shared/newSyncSetting.ts';

// ---------------------------------------------------------------------------
// 沙盒的測試用雲端設定
// ---------------------------------------------------------------------------

/** 沙盒啟動時（scripts/dev-sandbox.ts --new-sync）指向測試用雲端設定檔的環境變數 */
export const SYNC_TEST_CONFIG_ENV = 'LIFESYNC_SYNC_TEST_CONFIG';

/**
 * 讀沙盒的測試用雲端設定（本機假雲端的網址、帳號、密碼、另外產生的測試用主密碼；檔案放在專案以外的暫存資料夾）。
 * 只接受連到這台電腦（127.0.0.1、localhost）的網址：測試用設定絕不連真正的雲端（手機同步設計第 10 節）。
 * 新同步是用戶在設定頁打開的（configSource 'user'，第 6 階段 S3）時回 USER_CONFIG：不讀測試用設定，畫面改用 data.cloudConfig。
 */
export function readSyncTestConfig(env: NodeJS.ProcessEnv, enabled: boolean, configSource: NewSyncConfigSource = 'test'): SyncTestConfigResult {
  if (!enabled) return { ok: false, code: 'NEW_SYNC_DISABLED', error: 'New sync is turned off' };
  if (configSource === 'user') {
    return { ok: false, code: 'USER_CONFIG', error: 'New sync was turned on in settings: use the cloud settings in the data (cloudConfig)' };
  }
  const file = env[SYNC_TEST_CONFIG_ENV];
  if (!file) return { ok: false, code: 'NO_TEST_CONFIG', error: `${SYNC_TEST_CONFIG_ENV} is not set` };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''));
  } catch (e) {
    return { ok: false, code: 'BAD_TEST_CONFIG', error: nodeError(e).message ?? String(e) };
  }
  const c = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const config: SyncTestConfig = { url: str(c.url), username: str(c.username), password: str(c.password), masterPassword: str(c.masterPassword) };
  const url = parseHttpUrl(config.url);
  if (!url || !isLoopbackHost(url.hostname)) {
    return { ok: false, code: 'BAD_TEST_CONFIG', error: 'The test cloud must be on this computer (127.0.0.1 or localhost)' };
  }
  if (!config.masterPassword) return { ok: false, code: 'BAD_TEST_CONFIG', error: 'masterPassword is empty' };
  return { ok: true, config };
}

// ---------------------------------------------------------------------------
// 關窗前同步（A11）
// ---------------------------------------------------------------------------

/** 主程序 → 畫面：要關窗了，先存檔、同步，做完送 sync-close-ready */
export const SYNC_BEFORE_CLOSE_CHANNEL = 'sync-before-close';
export const SYNC_CLOSE_READY_CHANNEL = 'sync-close-ready';
/**
 * 畫面 → 主程序：畫面自己呼叫了 window.close()（A59）。Electron 的 window.close() 不會發視窗的 close 事件，
 * 會跳過關窗前同步；所以新同步打開時，畫面把 window.close() 改成送這個請求，由主程序照標題列的 X 一樣關（win.close()）。
 * 回傳 true＝主程序接手了；false 或沒有處理程序（拒絕）時，畫面照原本的 window.close() 關。
 */
export const SYNC_REQUEST_CLOSE_CHANNEL = 'sync-request-close';

/** 等畫面同步的上限（A11：3～5 秒） */
export const CLOSE_SYNC_TIMEOUT_MS = 4000;
/** 時間到、叫視窗關了卻還沒關（畫面卡住，連 beforeunload 都跑不完）時，再等這麼久就強制關掉 */
export const CLOSE_FORCE_AFTER_MS = 3000;

/** 只用到 BrowserWindow 的這些（測試給假的） */
export interface CloseSyncWindow {
  on(event: 'close', listener: (event: { preventDefault(): void }) => void): unknown;
  on(event: 'query-session-end' | 'session-end', listener: () => void): unknown;
  hide(): void;
  close(): void;
  destroy(): void;
  isDestroyed(): boolean;
  webContents: { send(channel: string): void; isDestroyed(): boolean; isCrashed(): boolean };
}

export interface CloseSyncOptions {
  enabled: boolean;
  timeoutMs?: number;
  forceAfterMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/**
 * 新同步打開時，攔下視窗的關閉：先把視窗藏起來（用戶覺得已經關了），請畫面存檔並同步，
 * 畫面回 sync-close-ready 或等滿 timeoutMs 就真的關（關的時候畫面的 beforeunload 照舊做最後一次同步存檔）。
 * - 每一種關法都走這裡：標題列的 X、Alt+F4、工作列關閉、app.quit()（都會發 close 事件），
 *   以及畫面自己呼叫的 window.close()（畫面改送 sync-request-close，這裡用 win.close() 照樣關）
 * - Windows 登出、關機（query-session-end、session-end）時不攔，免得擋住關機
 * - 畫面已經當掉、或關不掉（卡住）時，再過 forceAfterMs 強制關，絕不讓程式關不掉
 * 沒打開時什麼都不註冊，回傳 null（關窗和改版前完全一樣）。
 *
 * syncBeforeQuit()（第 6 階段：關掉新同步、重新啟動 App 之前用）：同樣請畫面存檔並同步、最多等 timeoutMs，
 * 但不關窗、不藏視窗；做完之後下一次關窗（app.quit()）直接關，不再同步一次（照樣有 forceAfterMs 的保險）。
 */
export interface CloseSyncHandle {
  readonly phase: 'open' | 'syncing' | 'presynced' | 'closing';
  syncBeforeQuit(): Promise<void>;
  /**
   * syncBeforeQuit() 之後決定不關了（例如關掉新同步時開關檔寫不進去，App 不會重新啟動）：回到 'open'，
   * 之後用戶關窗時照常先同步再關。只有在 'presynced' 時才有作用（已經在關、或正在等畫面時不動）
   */
  cancelPresync(): void;
}

export function setupCloseSync(
  win: CloseSyncWindow,
  ipcMain: Pick<IpcMain, 'on' | 'handle' | 'removeHandler'>,
  { enabled, timeoutMs = CLOSE_SYNC_TIMEOUT_MS, forceAfterMs = CLOSE_FORCE_AFTER_MS, setTimer = setTimeout, clearTimer = (t) => clearTimeout(t as ReturnType<typeof setTimeout>) }: CloseSyncOptions,
): CloseSyncHandle | null {
  if (!enabled) return null;
  let phase: CloseSyncHandle['phase'] = 'open';
  let sessionEnding = false;
  let waitTimer: unknown = null;
  /** syncBeforeQuit 正在等畫面的 sync-close-ready（不關窗） */
  let presyncDone: (() => void) | null = null;

  const forceCloseLater = () =>
    setTimer(() => {
      if (!win.isDestroyed()) win.destroy();
    }, forceAfterMs);

  const reallyClose = () => {
    if (phase === 'closing') return;
    phase = 'closing';
    if (waitTimer !== null) clearTimer(waitTimer);
    waitTimer = null;
    if (win.isDestroyed()) return;
    win.close();
    // 畫面卡住時 close 可能永遠等不到 beforeunload：過一段時間還在就強制關
    forceCloseLater();
  };

  win.on('query-session-end', () => {
    sessionEnding = true;
  });
  win.on('session-end', () => {
    sessionEnding = true;
  });
  win.on('close', (event) => {
    if (phase === 'closing' || sessionEnding) return;
    if (phase === 'presynced') {
      // 剛做完 syncBeforeQuit：直接關（畫面的 beforeunload 照舊補存），卡住時照樣強制關
      phase = 'closing';
      forceCloseLater();
      return;
    }
    event.preventDefault();
    if (phase === 'syncing') return;
    phase = 'syncing';
    win.hide();
    const contents = win.webContents;
    if (contents.isDestroyed() || contents.isCrashed()) {
      reallyClose();
      return;
    }
    waitTimer = setTimer(reallyClose, timeoutMs);
    try {
      contents.send(SYNC_BEFORE_CLOSE_CHANNEL);
    } catch {
      reallyClose();
    }
  });
  ipcMain.on(SYNC_CLOSE_READY_CHANNEL, (event: Pick<IpcMainEvent, 'sender'>) => {
    if (phase !== 'syncing' || event.sender !== (win.webContents as unknown)) return;
    if (presyncDone) {
      presyncDone();
      return;
    }
    reallyClose();
  });
  // 畫面的 window.close()：照標題列的 X 一樣關（上面的 close 事件會接手）。同一個頻道只能有一個處理程序，先拿掉舊的
  ipcMain.removeHandler(SYNC_REQUEST_CLOSE_CHANNEL);
  ipcMain.handle(SYNC_REQUEST_CLOSE_CHANNEL, (event: Pick<IpcMainEvent, 'sender'>) => {
    if (event.sender !== (win.webContents as unknown) || win.isDestroyed()) return false;
    win.close();
    return true;
  });
  const syncBeforeQuit = () =>
    new Promise<void>((resolve) => {
      // 已經在關、或已經做過：不再做一次
      if (phase !== 'open') return resolve();
      const contents = win.webContents;
      if (win.isDestroyed() || contents.isDestroyed() || contents.isCrashed()) {
        phase = 'presynced';
        return resolve();
      }
      phase = 'syncing';
      let timer: unknown = null;
      const done = () => {
        if (presyncDone !== done) return;
        presyncDone = null;
        if (timer !== null) clearTimer(timer);
        // 等的時候用戶按了 X 之類的（被擋下來了）：照樣交給接下來的 app.quit() 關
        if (phase === 'syncing') phase = 'presynced';
        resolve();
      };
      presyncDone = done;
      timer = setTimer(done, timeoutMs);
      try {
        contents.send(SYNC_BEFORE_CLOSE_CHANNEL);
      } catch {
        done();
      }
    });

  return {
    get phase() {
      return phase;
    },
    syncBeforeQuit,
    cancelPresync: () => {
      if (phase === 'presynced') phase = 'open';
    },
  };
}

// ---------------------------------------------------------------------------
// 本機存檔點資料夾（A37、A53）
// ---------------------------------------------------------------------------

/** 資料資料夾裡放本機存檔點的子資料夾 */
export const SAVEPOINT_DIR_NAME = 'sync-savepoints';
const PENDING_SUFFIX = '.pending';
const DELETING_SUFFIX = '.delete';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * 本機存檔點：<資料資料夾>/sync-savepoints/<存檔點檔名>，還沒上傳的另外放一個空的 <檔名>.pending 記號檔。
 * 覆蓋時雲端那份刪不掉（沒網路）的，本機那份刪掉、改放一個空的 <檔名>.delete 記號檔（等下次同步刪雲端那份）。
 * 檔名一律先用 cloudLayout.ts 的 parseSavepointFileName 檢查，所以碰不到這個資料夾以外的檔案。
 * 寫入是完整的（暫存檔寫完再改名）。
 */
export function createSavepointFileStore(dir: string) {
  const check = (name: unknown): string => {
    if (typeof name !== 'string' || !parseSavepointFileName(name)) throw Object.assign(new Error(`Not a save point file name: ${String(name)}`), { code: 'BAD_NAME' });
    return name;
  };
  const full = (name: string) => path.join(dir, name);
  let tmpCounter = 0;

  const renameWithRetry = (from: string, to: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(from, to);
        return;
      } catch (e) {
        if (!RETRYABLE_RENAME_CODES.has(nodeError(e).code ?? '') || attempt >= 5) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
      }
    }
  };

  const setPending = (name: string, pending: boolean) => {
    const marker = full(name) + PENDING_SUFFIX;
    if (pending) fs.writeFileSync(marker, '');
    else fs.rmSync(marker, { force: true });
  };

  return {
    dir,
    list(): { name: string; pending: boolean }[] {
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch (e) {
        if (nodeError(e).code === 'ENOENT') return [];
        throw e;
      }
      const set = new Set(names);
      const deleting = names
        .filter((n) => n.endsWith(DELETING_SUFFIX))
        .map((n) => n.slice(0, -DELETING_SUFFIX.length))
        .filter((n) => parseSavepointFileName(n));
      const deletingSet = new Set(deleting);
      return [
        ...names.filter((n) => parseSavepointFileName(n) && !deletingSet.has(n)).map((name) => ({ name, pending: set.has(name + PENDING_SUFFIX) })),
        ...deleting.map((name) => ({ name, pending: false, deleting: true })),
      ];
    },
    read(name: unknown): Uint8Array | null {
      try {
        return new Uint8Array(fs.readFileSync(full(check(name))));
      } catch (e) {
        if (nodeError(e).code === 'ENOENT') return null;
        throw e;
      }
    },
    write(name: unknown, bytes: Uint8Array, pending: boolean): void {
      const n = check(name);
      fs.mkdirSync(dir, { recursive: true });
      // 記號先放：寫到一半當掉時，下次只會多傳一次，不會漏傳
      if (pending) setPending(n, true);
      const tmp = `${full(n)}.${process.pid}.${++tmpCounter}.tmp`;
      try {
        const fd = fs.openSync(tmp, 'w');
        try {
          fs.writeFileSync(fd, bytes);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        renameWithRetry(tmp, full(n));
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      if (!pending) setPending(n, false);
    },
    setPending(name: unknown, pending: boolean): void {
      const n = check(name);
      if (pending && !fs.existsSync(full(n))) return;
      setPending(n, pending);
    },
    delete(name: unknown): void {
      const n = check(name);
      fs.rmSync(full(n), { force: true });
      fs.rmSync(full(n) + PENDING_SUFFIX, { force: true });
      fs.rmSync(full(n) + DELETING_SUFFIX, { force: true });
    },
    markDeleting(name: unknown): void {
      const n = check(name);
      fs.mkdirSync(dir, { recursive: true });
      // 記號先放：刪到一半當掉時，下次仍會去刪雲端那份
      fs.writeFileSync(full(n) + DELETING_SUFFIX, '');
      fs.rmSync(full(n), { force: true });
      fs.rmSync(full(n) + PENDING_SUFFIX, { force: true });
    },
  };
}

export type SavepointFileStore = ReturnType<typeof createSavepointFileStore>;

/** IPC sync-savepoint-local 的一個請求（不丟錯，失敗時回 { ok: false }） */
export function handleSavepointRequest(store: SavepointFileStore, request: unknown): SavepointLocalResponse {
  const r = (request !== null && typeof request === 'object' ? request : {}) as Partial<SavepointLocalRequest> & Record<string, unknown>;
  try {
    switch (r.op) {
      case 'list':
        return { ok: true, entries: store.list() };
      case 'read':
        return { ok: true, bytes: store.read(r.name) };
      case 'write': {
        if (!(r.bytes instanceof Uint8Array)) return { ok: false, code: 'BAD_REQUEST', error: 'bytes must be a Uint8Array' };
        store.write(r.name, r.bytes, r.pending === true);
        return { ok: true };
      }
      case 'setPending':
        store.setPending(r.name, r.pending === true);
        return { ok: true };
      case 'delete':
        store.delete(r.name);
        return { ok: true };
      case 'markDeleting':
        store.markDeleting(r.name);
        return { ok: true };
      default:
        return { ok: false, code: 'BAD_REQUEST', error: `Unknown op: ${String(r.op)}` };
    }
  } catch (e) {
    const err = nodeError(e);
    return { ok: false, code: err.code ?? 'FILE_ERROR', error: err.message ?? String(e) };
  }
}

/**
 * 新同步打開時才註冊：sync-test-config-get（測試用雲端設定；用戶自己打開的回 USER_CONFIG）、sync-savepoint-local（本機存檔點）。
 * 沒開時什麼都不註冊。configSource 不給時當成 test（沙盒 --new-sync）。
 */
export function setupNewSyncMainHandlers(
  ipcMain: Pick<IpcMain, 'handle'>,
  { enabled, env, dataDir, configSource = 'test' }: { enabled: boolean; env: NodeJS.ProcessEnv; dataDir: string; configSource?: NewSyncConfigSource },
): boolean {
  if (!enabled) return false;
  const store = createSavepointFileStore(path.join(dataDir, SAVEPOINT_DIR_NAME));
  ipcMain.handle('sync-test-config-get', () => readSyncTestConfig(env, enabled, configSource));
  ipcMain.handle('sync-savepoint-local', (_event, request: unknown) => handleSavepointRequest(store, request));
  return true;
}
