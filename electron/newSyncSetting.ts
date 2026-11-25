// 電腦版「新同步」開關檔（第 6 階段 S1–S3；格式見 src/shared/newSyncSetting.ts）。
//
// 檔案：<userData>/lifesync-new-sync.json   { v: 1, enabled, enabledAt, disabledAt, activation: {…} }
// - 和裝置身分檔（electron/syncIdentity.ts）分開；身分檔照舊只在新同步打開時才建立。
// - 讀法很嚴格：版本不對、欄位型別不對、多了不認得的欄位，都算「壞掉」＝當成關（記一行警告），
//   絕不自動改寫或刪掉（用戶自己按「啟用新同步」時，壞掉的檔先改名保留，再寫新的）。
// - 沒有檔＝關；只讀不建立。只有用戶按開關（new-sync-setting-set）或新同步打開時記錄啟用步驟
//   （new-sync-activation-record）才會寫。
// - 寫入一律是同步的原子寫入（寫暫存檔 → fsync → 改名蓋掉舊檔），同 syncIdentity.ts 的做法。
//
// 開關要重新啟動 App 才生效（S2）：main.ts 在啟動時讀一次，決定 NEW_SYNC_ENABLED，之後不變。
// 這個檔案刻意不 import electron，讓它能直接在 Node（Vitest）中測試。
import fs from 'fs';
import path from 'path';
import type { IpcMain } from 'electron';
import { nodeError } from './nodeError.ts';
import { isNewSyncEnabled } from './syncIdentity.ts';
import { isDataSetId } from '../src/sync/model.ts';
import {
  ACTIVATION_RESET_DETAIL,
  NEW_SYNC_IPC,
  NEW_SYNC_SETTING_FILE_NAME,
  NEW_SYNC_SETTING_VERSION,
  mergeActivationRecord,
} from '../src/shared/newSyncSetting.ts';
import type {
  ActivationRecord,
  ActivationRecordPatch,
  ActivationRecordResult,
  NewSyncConfigSource,
  NewSyncPreflightResult,
  NewSyncSetting,
  NewSyncSettingResult,
  NewSyncSettingSetResult,
} from '../src/shared/newSyncSetting.ts';

export { NEW_SYNC_SETTING_FILE_NAME };

// ---------------------------------------------------------------------------
// 嚴格的格式檢查
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

const isPlainObject = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

/** 只准出現這些欄位 */
const onlyKeys = (o: Obj, allowed: readonly string[]) => Object.keys(o).every((k) => allowed.includes(k));

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isOptional = (v: unknown, check: (x: unknown) => boolean) => v === undefined || check(v);
const isBoolOrNull = (v: unknown) => v === null || typeof v === 'boolean';
const isStringArray = (v: unknown) => Array.isArray(v) && v.every((s) => typeof s === 'string');

const STEP_KEYS = ['at', 'ok', 'detail'] as const;

/** 每一步共同的欄位：at、ok、detail? */
function isStepBase(o: Obj): boolean {
  return isTime(o.at) && typeof o.ok === 'boolean' && isOptional(o.detail, (d) => typeof d === 'string');
}

function isProbeResult(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  const keys = ['mkcol', 'put', 'propfind', 'copy', 'move', 'delete'];
  if (!onlyKeys(v, [...keys, 'errors'])) return false;
  if (!keys.every((k) => isBoolOrNull(v[k]))) return false;
  return (
    Array.isArray(v.errors) &&
    v.errors.every(
      (e) => isPlainObject(e) && onlyKeys(e, ['op', 'code', 'message']) && typeof e.op === 'string' && typeof e.code === 'string' && typeof e.message === 'string',
    )
  );
}

function isSupport(v: unknown): boolean {
  return isPlainObject(v) && onlyKeys(v, ['copy', 'move']) && isOptional(v.copy, (x) => typeof x === 'boolean') && isOptional(v.move, (x) => typeof x === 'boolean');
}

const GALLERY_VERDICTS = new Set(['keepsExisting', 'overwrote', 'unsupported', 'error']);

function isGalleryProbeResult(v: unknown): boolean {
  return (
    isPlainObject(v) &&
    onlyKeys(v, ['ok', 'reportsSize', 'move', 'copy', 'problems']) &&
    typeof v.ok === 'boolean' &&
    typeof v.reportsSize === 'boolean' &&
    GALLERY_VERDICTS.has(v.move as string) &&
    GALLERY_VERDICTS.has(v.copy as string) &&
    isStringArray(v.problems)
  );
}

const GALLERY_COPY_STATUSES = new Set(['done', 'nothingToCopy', 'passwordMismatch', 'cancelled', 'unsupported', 'failed', 'skipped']);

/** 雲端（target、reset.from）：網址和使用者名稱兩個字串，不准有別的欄位（絕不放密碼） */
const isTarget = (v: unknown): boolean => isPlainObject(v) && onlyKeys(v, ['url', 'username']) && typeof v.url === 'string' && typeof v.username === 'string';

/** 步驟以外的欄位的檢查 */
const OTHER_CHECKS: Record<'target' | 'reset' | 'completedAt', (v: unknown) => boolean> = {
  target: isTarget,
  reset: (v) => isPlainObject(v) && onlyKeys(v, ['at', 'detail', 'from']) && isTime(v.at) && v.detail === ACTIVATION_RESET_DETAIL && isOptional(v.from, isTarget),
  completedAt: isTime,
};

/** 每一步的檢查（不認得的步驟名稱一律不接受） */
const STEP_CHECKS: Record<Exclude<keyof ActivationRecord, keyof typeof OTHER_CHECKS>, (o: Obj) => boolean> = {
  probe: (o) =>
    onlyKeys(o, [...STEP_KEYS, 'result', 'support']) && isStepBase(o) && isOptional(o.result, isProbeResult) && isOptional(o.support, isSupport),
  firstSync: (o) => onlyKeys(o, STEP_KEYS) && isStepBase(o),
  galleryProbe: (o) => onlyKeys(o, [...STEP_KEYS, 'result']) && isStepBase(o) && isOptional(o.result, isGalleryProbeResult),
  galleryCopy: (o) =>
    onlyKeys(o, [...STEP_KEYS, 'status', 'total', 'copied', 'already', 'failed', 'sizeMismatch', 'existingDiffers', 'keptSeparately', 'overwroteServer']) &&
    isStepBase(o) &&
    GALLERY_COPY_STATUSES.has(o.status as string) &&
    ['total', 'copied', 'already', 'failed'].every((k) => isOptional(o[k], isCount)) &&
    ['sizeMismatch', 'existingDiffers', 'keptSeparately'].every((k) => isOptional(o[k], isStringArray)) &&
    isOptional(o.overwroteServer, (x) => typeof x === 'boolean'),
  savepoint: (o) => onlyKeys(o, [...STEP_KEYS, 'name']) && isStepBase(o) && isOptional(o.name, (x) => typeof x === 'string'),
};

const ACTIVATION_KEYS = [...Object.keys(STEP_CHECKS), ...Object.keys(OTHER_CHECKS)];

/** 啟用紀錄（或要合併進去的一部分）：每個出現的步驟都要完全合格；不合格回 null */
export function parseActivationPatch(raw: unknown): ActivationRecordPatch | null {
  if (!isPlainObject(raw) || !onlyKeys(raw, ACTIVATION_KEYS)) return null;
  for (const [key, check] of Object.entries(STEP_CHECKS)) {
    const step = raw[key];
    if (step === undefined) continue;
    if (!isPlainObject(step) || !check(step)) return null;
  }
  for (const [key, check] of Object.entries(OTHER_CHECKS)) {
    if (!isOptional(raw[key], check)) return null;
  }
  // 經過 JSON 來回一次：不留下任何共用的參照（畫面傳來的物件、之後再改也不影響）
  return JSON.parse(JSON.stringify(raw)) as ActivationRecordPatch;
}

/** 開關檔的內容；版本、欄位、型別有任何不對就回 null（＝壞掉，當成關） */
export function parseNewSyncSetting(raw: unknown): NewSyncSetting | null {
  if (!isPlainObject(raw) || !onlyKeys(raw, ['v', 'enabled', 'enabledAt', 'disabledAt', 'activation'])) return null;
  if (raw.v !== NEW_SYNC_SETTING_VERSION) return null;
  if (typeof raw.enabled !== 'boolean') return null;
  if (!(raw.enabledAt === null || isTime(raw.enabledAt))) return null;
  if (!(raw.disabledAt === null || isTime(raw.disabledAt))) return null;
  const activation = parseActivationPatch(raw.activation);
  if (!activation) return null;
  return { v: NEW_SYNC_SETTING_VERSION, enabled: raw.enabled, enabledAt: raw.enabledAt, disabledAt: raw.disabledAt, activation };
}

// ---------------------------------------------------------------------------
// 讀寫
// ---------------------------------------------------------------------------

/** read() 的結果：沒有檔 → setting null、corrupt false；讀不懂 → setting null、corrupt true（都＝關） */
export interface NewSyncSettingRead {
  setting: NewSyncSetting | null;
  corrupt: boolean;
}

export interface NewSyncSettingStore {
  readonly file: string;
  /** 讀開關檔（每次都從磁碟讀；不建立任何檔案或資料夾）。壞掉時記一行警告 */
  read(): NewSyncSettingRead;
  /** 原子寫入整份開關檔；格式不對時丟 TypeError，不寫 */
  write(setting: NewSyncSetting): void;
  /**
   * 用戶按開關：打開記 enabledAt＝現在，關掉記 disabledAt＝現在；另一個時間和 activation 都保留（關了再開會接著做），
   * 只有關著時打開（OFF→ON）會拿掉 activation.probe（重新檢查雲端）。
   * 原本的檔壞掉時，先改名保留成 <檔名>.corrupt-<時間>，再從空的開始。回傳寫進去的內容
   */
  setEnabled(enabled: boolean): NewSyncSetting;
  /**
   * 把啟用步驟合併進 activation（mergeActivationRecord）：patch 裡有的步驟整個換掉，沒有的步驟保留；
   * 只有 patch 帶了和紀錄不一樣的 target（換了雲端）時，之前的步驟全部拿掉、留下 reset。
   * 還沒有開關檔時（沙盒 --new-sync，新同步是環境變數打開的）建一個 enabled: false 的檔來放紀錄。
   * 開關檔壞掉時丟錯，不改寫。回傳合併後的 activation
   */
  mergeActivation(patch: ActivationRecordPatch): ActivationRecord;
}

export interface NewSyncSettingStoreOptions {
  /** 放開關檔的資料夾（Electron 的 userData） */
  dir: string;
  now?: () => number;
  /** 壞掉時的警告（預設 console.warn） */
  warn?: (message: string) => void;
  /** 改名被暫時鎖住時，第 n 次重試前等 retryDelayMs × n 毫秒 */
  retryDelayMs?: number;
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const MAX_RENAME_RETRIES = 5;
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** 開關檔壞掉、不能合併紀錄時丟的錯 */
export class NewSyncSettingCorruptError extends Error {
  readonly code = 'SETTING_CORRUPT';
  constructor(file: string) {
    super(`The new-sync setting file is unreadable and will not be rewritten automatically: ${file}`);
    this.name = 'NewSyncSettingCorruptError';
  }
}

export function createNewSyncSettingStore({
  dir,
  now = () => Date.now(),
  warn = (message) => console.warn(message),
  retryDelayMs = 50,
}: NewSyncSettingStoreOptions): NewSyncSettingStore {
  const file = path.join(dir, NEW_SYNC_SETTING_FILE_NAME);
  let tmpCounter = 0;

  const renameWithRetry = (from: string, to: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(from, to);
        return;
      } catch (e) {
        if (!RETRYABLE_RENAME_CODES.has(nodeError(e).code ?? '') || attempt >= MAX_RENAME_RETRIES) throw e;
        sleepSync(retryDelayMs * (attempt + 1));
      }
    }
  };

  /** 原子寫入：暫存檔寫完、fsync 後才改名蓋掉正式檔；失敗時正式檔維持原樣 */
  const write = (setting: NewSyncSetting) => {
    if (!parseNewSyncSetting(setting)) throw new TypeError('Invalid new-sync setting');
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`;
    try {
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, JSON.stringify(setting, null, 2) + '\n', 'utf-8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      renameWithRetry(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    // 讓改名本身也寫進磁碟；Windows 不支援對資料夾 fsync，失敗就算了
    try {
      const dirFd = fs.openSync(dir, 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // 忽略
    }
  };

  const read = (): NewSyncSettingRead => {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf-8');
    } catch (e) {
      if (nodeError(e).code === 'ENOENT') return { setting: null, corrupt: false };
      warn(`[new-sync-setting] 讀不到開關檔，當成關：${nodeError(e).message}`);
      return { setting: null, corrupt: true };
    }
    let setting: NewSyncSetting | null = null;
    try {
      setting = parseNewSyncSetting(JSON.parse(text.replace(/^\uFEFF/, '')));
    } catch {
      setting = null;
    }
    if (!setting) {
      warn(`[new-sync-setting] 開關檔看不懂，當成關（不會自動改寫）：${file}`);
      return { setting: null, corrupt: true };
    }
    return { setting, corrupt: false };
  };

  const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

  return {
    file,
    read,
    write,
    setEnabled(enabled) {
      const current = read();
      // 用戶明確按了開關：壞掉的檔改名保留（方便查原因），不直接蓋掉
      if (current.corrupt && fs.existsSync(file)) renameWithRetry(file, `${file}.corrupt-${stamp(now())}`);
      const prev = current.setting;
      const at = now();
      // 關著時打開（OFF→ON）：上次「檢查雲端」的結果不算數（關著的時候雲端設定可能改過，伺服器也可能換了），
      // 拿掉 probe，第一次同步前一定重新檢查；檢查通過時發現換了雲端，其他步驟也會從頭再做（mergeActivationRecord）
      const { probe: _staleProbe, ...kept } = prev?.activation ?? {};
      const activation = enabled && prev?.enabled !== true ? kept : (prev?.activation ?? {});
      const next: NewSyncSetting = {
        v: NEW_SYNC_SETTING_VERSION,
        enabled,
        enabledAt: enabled ? at : (prev?.enabledAt ?? null),
        disabledAt: enabled ? (prev?.disabledAt ?? null) : at,
        activation,
      };
      write(next);
      return next;
    },
    mergeActivation(patch) {
      const current = read();
      if (current.corrupt) throw new NewSyncSettingCorruptError(file);
      const base: NewSyncSetting = current.setting ?? {
        v: NEW_SYNC_SETTING_VERSION,
        enabled: false,
        enabledAt: null,
        disabledAt: null,
        activation: {},
      };
      const next: NewSyncSetting = { ...base, activation: mergeActivationRecord(base.activation, patch, now()) };
      write(next);
      return next.activation;
    },
  };
}

/**
 * 本機資料檔有沒有 _sync（之前開過新同步）：只讀，讀不到或看不懂都算沒有。
 * 給啟用前的檢查（new-sync-preflight）用，決定畫面說「接著用」還是「第一次」。
 */
export async function dataFileHasSyncMeta(dataFile: string): Promise<boolean> {
  return (await readDataFileSyncMeta(dataFile)) !== null;
}

/**
 * 本機資料檔 _sync 的資料組代號（只讀）：沒有 _sync、讀不到、看不懂、代號格式不對都回 null。
 * 給啟用前的檢查比對雲端上同步檔的資料組代號（同一組才算「接著用」）
 */
export async function dataFileSyncDataSetId(dataFile: string): Promise<string | null> {
  const meta = await readDataFileSyncMeta(dataFile);
  return meta && isDataSetId(meta.dataSetId) ? meta.dataSetId : null;
}

async function readDataFileSyncMeta(dataFile: string): Promise<Obj | null> {
  try {
    const parsed: unknown = JSON.parse((await fs.promises.readFile(dataFile, 'utf-8')).replace(/^\uFEFF/, ''));
    return isPlainObject(parsed) && isPlainObject(parsed._sync) ? parsed._sync : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

export interface NewSyncSettingHandlerOptions {
  store: NewSyncSettingStore;
  /** 這次啟動實際有沒有開新同步（啟動時決定，之後不變） */
  active: boolean;
  /** active 時用哪一份雲端設定 */
  configSource: NewSyncConfigSource | null;
  /** 用來算「寫完之後下次啟動會不會開」（同 main.ts 啟動時用的環境變數） */
  env: NodeJS.ProcessEnv;
  /** 啟用前的唯讀檢查（syncDavHandlers.ts 的 performNewSyncPreflight） */
  preflight: (config: unknown) => Promise<NewSyncPreflightResult>;
  /**
   * 開著要關（ON→OFF）、寫開關檔之前：先走一次關窗前同步（畫面存好、同步，最多等幾秒；newSyncMain.ts 的 setupCloseSync）。
   * 沒有視窗時不給
   */
  syncBeforeDisable?: () => Promise<void>;
  /**
   * 做了 syncBeforeDisable、開關檔卻寫不進去（App 不會重新啟動，新同步還開著）：把關窗前同步改回平常的樣子
   * （newSyncMain.ts 的 CloseSyncHandle.cancelPresync），之後用戶關窗時照常先同步再關
   */
  cancelSyncBeforeDisable?: () => void;
  /** 重新啟動 App（main.ts：app.relaunch(); app.quit()） */
  relaunch: () => void;
  /** 回覆畫面之後才重新啟動（預設下一輪事件迴圈；測試可以換掉） */
  schedule?: (fn: () => void) => void;
}

/**
 * 註冊四個開關 IPC。全部一定註冊（新同步關著時也有，「啟用新同步…」要在關著時用）：
 * - new-sync-setting-get：只讀開關檔（不建立）
 * - new-sync-setting-set：寫開關檔，下次啟動的狀態和這次不同時重新啟動 App
 * - new-sync-activation-record：新同步沒開時只回 NEW_SYNC_DISABLED，什麼都不寫
 * - new-sync-preflight：只在呼叫時連一次雲端（唯讀）
 *
 * 存檔：主程序沒有「叫畫面先存檔」的機制（關著時沒有關窗前同步），所以畫面要在呼叫 set 之前自己先存好（flush）。
 * 另外 app.quit() 關窗時，畫面的 beforeunload 照舊用 saveDataSync 補存最新的資料；
 * 開著要關時，寫檔前先走關窗前同步（syncBeforeDisable，裡面也會先存檔）。
 */
export function setupNewSyncSettingHandlers(
  ipcMain: Pick<IpcMain, 'handle'>,
  { store, active, configSource, env, preflight, syncBeforeDisable, cancelSyncBeforeDisable, relaunch, schedule = (fn) => void setTimeout(fn, 0) }: NewSyncSettingHandlerOptions,
): void {
  ipcMain.handle(NEW_SYNC_IPC.settingGet, (): NewSyncSettingResult => {
    const { setting, corrupt } = store.read();
    return { active, configSource: active ? configSource : null, setting, corrupt };
  });

  ipcMain.handle(NEW_SYNC_IPC.settingSet, async (_event, request: unknown): Promise<NewSyncSettingSetResult> => {
    if (!isPlainObject(request) || !onlyKeys(request, ['enabled']) || typeof request.enabled !== 'boolean') {
      return { ok: false, code: 'BAD_REQUEST', error: 'Request must be { enabled: boolean }' };
    }
    const enabled = request.enabled;
    const current = store.read();
    let after = current.setting;
    // 和檔案裡的一樣（壞掉的檔＝關，要關時也一樣）：不寫，不碰壞掉的檔
    const unchanged = (current.setting?.enabled ?? false) === enabled;
    if (!unchanged) {
      const willBeActive = isNewSyncEnabled(env, { enabled });
      // 開著要關：先存好、同步一次（關窗前同步），再寫開關檔
      const presynced = active && !willBeActive && syncBeforeDisable !== undefined;
      if (presynced) {
        try {
          await syncBeforeDisable();
        } catch (e) {
          // 同步失敗也照樣關：修改都已經存在電腦裡（關窗前同步本來就是這樣）
          console.warn('[new-sync-setting] 關掉前的同步沒做完:', nodeError(e).message);
        }
      }
      try {
        after = store.setEnabled(enabled);
      } catch (e) {
        // 沒關成、也不會重新啟動：關窗前同步回到平常的樣子，不然之後關窗會不同步就關（新同步還開著）
        if (presynced) cancelSyncBeforeDisable?.();
        return { ok: false, code: 'WRITE_FAILED', error: nodeError(e).message ?? String(e) };
      }
    }
    const relaunching = isNewSyncEnabled(env, after) !== active;
    if (relaunching) schedule(relaunch);
    return { ok: true, relaunching };
  });

  ipcMain.handle(NEW_SYNC_IPC.activationRecord, (_event, raw: unknown): ActivationRecordResult => {
    if (!active) return { ok: false, code: 'NEW_SYNC_DISABLED', error: 'New sync is turned off' };
    const patch = parseActivationPatch(raw);
    if (!patch) return { ok: false, code: 'BAD_REQUEST', error: 'Not a valid activation record' };
    try {
      return { ok: true, activation: store.mergeActivation(patch) };
    } catch (e) {
      return { ok: false, code: 'WRITE_FAILED', error: nodeError(e).message ?? String(e) };
    }
  });

  ipcMain.handle(NEW_SYNC_IPC.preflight, (_event, config: unknown) => preflight(config));
}
