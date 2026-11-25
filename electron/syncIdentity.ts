// 新同步的「這台裝置是誰」：只屬於這台電腦、不跟資料檔一起複製的身分檔
// （第 1 階段計畫草稿 S1-2、第 1 階段計畫修訂 A4）。
//
// 檔案：<userData>/lifesync-sync-device.json
//   { v, deviceId, newSyncEnabled, saveNumber, lastCommittedClock, lastUploadedHash, serverOffsetMs?, abandonedDataSets? }
// - deviceId：雲端檔名 <deviceId>.lsync 用的 12 位十六進位。
// - saveNumber：每次寫資料檔「之前」先加一並寫進這個檔（bumpSaveNumber），資料檔的 _sync 帶同一個號碼。
//   開檔時兩邊對不上（資料檔是別台複製來的、從備份還原、手動複製……）就換新的 deviceId（rotate）。
//   多換一次沒有壞處，少換一次會掉資料。
// - lastCommittedClock：主程序在帶 _sync 的資料檔寫入成功（而且沒有被更新的寫入取代）後記下（recordCommittedWrite）。
// - lastUploadedHash、serverOffsetMs、abandonedDataSets：同步引擎（畫面，經過 IPC sync-identity-update）記錄用。
//
// 開關（isNewSyncEnabled）：沙盒的測試開關（同時設了 LIFESYNC_DATA_DIR 和 LIFESYNC_NEW_SYNC=1，npm run sandbox -- --new-sync），
// 或第 6 階段用戶在設定頁打開的開關檔（electron/newSyncSetting.ts）。沒打開時這個檔永遠不會被建立或讀取，IPC 一律回 NEW_SYNC_DISABLED。
//
// 寫入一律是同步的（寫暫存檔 → fsync → 改名蓋掉舊檔）：檔案只有幾百位元組，而且同步寫入不會和別的寫入交錯，
// 舊的號碼不可能在新的號碼之後才寫進去；存資料的同步版本（關窗前的 saveDataSync）也能直接用。
// 這個檔案刻意不 import electron，讓它能直接在 Node（Vitest）中測試。
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { IpcMain } from 'electron';
import { nodeError } from './nodeError.ts';
import { isSyncDeviceId, parseSyncIdentity, SYNC_IDENTITY_FILE_NAME, SYNC_IDENTITY_VERSION } from '../src/shared/syncIdentity.ts';
import type {
  SyncDeviceIdentity,
  SyncIdentityBumpResult,
  SyncIdentityFailure,
  SyncIdentityGetResult,
  SyncIdentityPatch,
  SyncIdentityRotateResult,
  SyncIdentityUpdateResult,
} from '../src/shared/syncIdentity.ts';
import type { NewSyncConfigSource, NewSyncSetting } from '../src/shared/newSyncSetting.ts';

export { SYNC_IDENTITY_FILE_NAME };
export type { SyncDeviceIdentity, SyncIdentityGetResult, SyncIdentityPatch };

/** 新同步沒開：沒有讀寫任何檔案 */
export class NewSyncDisabledError extends Error {
  readonly code = 'NEW_SYNC_DISABLED';
  constructor() {
    super('New sync is turned off (stage 1: only in the sandbox with --new-sync)');
    this.name = 'NewSyncDisabledError';
  }
}

/** 沙盒的測試開關：沙盒（LIFESYNC_DATA_DIR）而且 LIFESYNC_NEW_SYNC=1（npm run sandbox -- --new-sync） */
const isTestSwitchOn = (env: NodeJS.ProcessEnv) => Boolean(env.LIFESYNC_DATA_DIR) && env.LIFESYNC_NEW_SYNC === '1';

/**
 * 新同步有沒有打開（第 6 階段 S3）：沙盒的測試開關，或用戶在設定頁打開的開關檔（electron/newSyncSetting.ts）
 * 寫著 enabled: true。沒給開關檔（或檔不存在、壞掉＝null）時只看測試開關，和階段 1 一樣。
 */
export function isNewSyncEnabled(env: NodeJS.ProcessEnv = process.env, setting?: Pick<NewSyncSetting, 'enabled'> | null): boolean {
  return isTestSwitchOn(env) || setting?.enabled === true;
}

/**
 * 新同步用哪一份雲端設定（S3）：測試開關打開＝test（沙盒的測試用設定，sync-test-config-get）；
 * 否則開關檔打開＝user（用戶自己的 data.cloudConfig）；都沒開＝null。兩個都開時測試開關優先。
 */
export function newSyncConfigSource(env: NodeJS.ProcessEnv = process.env, setting?: Pick<NewSyncSetting, 'enabled'> | null): NewSyncConfigSource | null {
  if (isTestSwitchOn(env)) return 'test';
  return setting?.enabled === true ? 'user' : null;
}

export const newDeviceId = (): string => crypto.randomBytes(6).toString('hex');

/** load() 的結果：existing 讀到既有的檔；created 第一次建立；replaced-corrupt 原本的檔壞了，改名保留後重建（新的 deviceId） */
export type SyncIdentityLoadStatus = 'existing' | 'created' | 'replaced-corrupt';

export interface SyncIdentityStore {
  readonly enabled: boolean;
  readonly file: string;
  /** 讀取（第一次用時建立）；新同步沒開時丟 NewSyncDisabledError，不碰任何檔案 */
  load(): { identity: SyncDeviceIdentity; status: SyncIdentityLoadStatus; preservedAs?: string };
  /** 目前的身分（必要時先 load） */
  get(): SyncDeviceIdentity;
  /**
   * 寫資料檔之前呼叫：存檔號碼加一，寫進身分檔（fsync 後改名）才回傳新的號碼。
   * 寫不進去時丟錯，號碼不變；呼叫端這時不能寫資料檔。
   */
  bumpSaveNumber(): number;
  /** 更新同步引擎的欄位（立刻寫入） */
  update(patch: SyncIdentityPatch): SyncDeviceIdentity;
  /**
   * 換新的 deviceId（資料檔是複製來的、從備份還原時）；存檔號碼照常往上，不歸零；lastUploadedHash 清掉。
   * deviceId：畫面開檔時已經決定好的新代號（SyncSession.fromLoaded 的 rotation，A33）；不給就隨機產生。
   * 給的代號格式不對、或和目前的相同時丟 RangeError，身分檔不變。
   */
  rotate(deviceId?: string): { identity: SyncDeviceIdentity; previousDeviceId: string };
}

export interface SyncIdentityStoreOptions {
  /** 放身分檔的資料夾（Electron 的 userData） */
  dir: string;
  enabled: boolean;
  /** 測試用 */
  randomDeviceId?: () => string;
  now?: () => Date;
  /** 改名被暫時鎖住時，第 n 次重試前等 retryDelayMs × n 毫秒 */
  retryDelayMs?: number;
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const MAX_RENAME_RETRIES = 5;
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const TMP_RE = new RegExp(`^${SYNC_IDENTITY_FILE_NAME.replace(/\./g, '\\.')}\\.\\d+\\.\\d+\\.tmp$`);

export function createSyncIdentityStore({
  dir,
  enabled,
  randomDeviceId = newDeviceId,
  now = () => new Date(),
  retryDelayMs = 50,
}: SyncIdentityStoreOptions): SyncIdentityStore {
  const file = path.join(dir, SYNC_IDENTITY_FILE_NAME);
  let current: SyncDeviceIdentity | null = null;
  let tmpCounter = 0;

  const requireEnabled = () => {
    if (!enabled) throw new NewSyncDisabledError();
  };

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
  const writeAtomic = (identity: SyncDeviceIdentity) => {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`;
    try {
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, JSON.stringify(identity, null, 2) + '\n', 'utf-8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      renameWithRetry(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    // 讓改名本身也寫進磁碟；Windows 不支援對資料夾 fsync，失敗就算了（改名在 NTFS 上本來就有記錄）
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
    current = identity;
  };

  /** 上次中途當掉留下的暫存檔 */
  const removeLeftoverTmp = () => {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (TMP_RE.test(name)) fs.rmSync(path.join(dir, name), { force: true });
      }
    } catch {
      // 資料夾不存在或讀不到：沒有東西要清
    }
  };

  const fresh = (): SyncDeviceIdentity => ({
    v: SYNC_IDENTITY_VERSION,
    deviceId: randomDeviceId(),
    newSyncEnabled: true,
    saveNumber: 0,
    lastCommittedClock: null,
    lastUploadedHash: null,
  });

  const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

  const load: SyncIdentityStore['load'] = () => {
    requireEnabled();
    removeLeftoverTmp();
    let text: string | null = null;
    try {
      text = fs.readFileSync(file, 'utf-8');
    } catch (e) {
      if (nodeError(e).code !== 'ENOENT') throw e;
    }
    if (text === null) {
      const identity = fresh();
      writeAtomic(identity);
      return { identity, status: 'created' };
    }
    let parsed: SyncDeviceIdentity | null = null;
    try {
      parsed = parseSyncIdentity(JSON.parse(text.replace(/^\uFEFF/, '')));
    } catch {
      parsed = null;
    }
    if (parsed) {
      current = parsed;
      return { identity: parsed, status: 'existing' };
    }
    // 壞掉或看不懂：改名保留（方便查原因），用新的 deviceId 重建。新的 deviceId 一定和資料檔對不上，
    // 開檔時會照「對不上就換身分」處理，不會有兩個寫入者共用同一個 deviceId。
    const preservedAs = `${file}.corrupt-${stamp(now())}`;
    renameWithRetry(file, preservedAs);
    const identity = fresh();
    writeAtomic(identity);
    return { identity, status: 'replaced-corrupt', preservedAs };
  };

  const get = (): SyncDeviceIdentity => {
    requireEnabled();
    return current ?? load().identity;
  };

  return {
    enabled,
    file,
    load,
    get,
    bumpSaveNumber() {
      const base = get();
      const next = { ...base, saveNumber: base.saveNumber + 1 };
      writeAtomic(next);
      return next.saveNumber;
    },
    update(patch) {
      const base = get();
      const next: SyncDeviceIdentity = { ...base };
      if (patch.lastCommittedClock !== undefined) next.lastCommittedClock = patch.lastCommittedClock;
      if (patch.lastUploadedHash !== undefined) next.lastUploadedHash = patch.lastUploadedHash;
      if (patch.serverOffsetMs !== undefined) next.serverOffsetMs = patch.serverOffsetMs;
      if (patch.abandonedDataSets !== undefined) next.abandonedDataSets = patch.abandonedDataSets;
      if (!parseSyncIdentity(next)) throw new TypeError('Invalid sync identity update');
      writeAtomic(next);
      return next;
    },
    rotate(requested) {
      const base = get();
      if (requested !== undefined && (!isSyncDeviceId(requested) || requested === base.deviceId)) {
        throw new RangeError(`Invalid new device id: ${String(requested)}`);
      }
      let deviceId = requested ?? randomDeviceId();
      while (deviceId === base.deviceId) deviceId = randomDeviceId();
      const next: SyncDeviceIdentity = { ...base, deviceId, lastUploadedHash: null };
      writeAtomic(next);
      return { identity: next, previousDeviceId: base.deviceId };
    },
  };
}

/** 呼叫 store 的一個方法，轉成 IPC 的回傳格式（不丟錯；丟錯經過 IPC 之後錯誤碼會不見） */
function forIpc<T extends object>(store: SyncIdentityStore, fn: () => T): ({ ok: true } & T) | SyncIdentityFailure {
  if (!store.enabled) return { ok: false, code: 'NEW_SYNC_DISABLED', error: new NewSyncDisabledError().message };
  try {
    return { ok: true, ...fn() };
  } catch (e) {
    return { ok: false, code: 'IDENTITY_ERROR', error: nodeError(e).message ?? String(e) };
  }
}

export function getSyncIdentityForIpc(store: SyncIdentityStore): SyncIdentityGetResult {
  return forIpc(store, () => ({ identity: store.get() }));
}

/** 寫資料檔之前：存檔號碼加一並寫進身分檔（A4）；寫不進去時回 IDENTITY_ERROR，呼叫端不能寫資料檔 */
export const bumpSaveNumberForIpc = (store: SyncIdentityStore): SyncIdentityBumpResult =>
  forIpc(store, () => ({ saveNumber: store.bumpSaveNumber() }));

/** 同步引擎更新 lastUploadedHash、serverOffsetMs（畫面傳來的值；格式不對時 update 丟錯，回 IDENTITY_ERROR） */
export function updateIdentityForIpc(store: SyncIdentityStore, patch: unknown): SyncIdentityUpdateResult {
  return forIpc(store, () => {
    const p = (patch !== null && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
    const clean: SyncIdentityPatch = {};
    if (p.lastUploadedHash !== undefined) clean.lastUploadedHash = p.lastUploadedHash as string | null;
    if (p.serverOffsetMs !== undefined) clean.serverOffsetMs = p.serverOffsetMs as number;
    if (p.abandonedDataSets !== undefined) clean.abandonedDataSets = p.abandonedDataSets as string[];
    // lastCommittedClock 只由主程序在資料檔寫成功後更新（recordCommittedWrite），畫面不能改
    return { identity: store.update(clean) };
  });
}

/** 換新的裝置代號（畫面開檔時決定的新代號，或同步時由引擎要求、隨機產生） */
export function rotateIdentityForIpc(store: SyncIdentityStore, deviceId: unknown): SyncIdentityRotateResult {
  return forIpc(store, () => store.rotate(deviceId === undefined || deviceId === null ? undefined : String(deviceId)));
}

/**
 * 資料檔寫入成功、而且沒有被更新的寫入取代之後（A4）：要寫的內容帶 _sync 時，把它的時鐘記成 lastCommittedClock。
 * 新同步沒開、內容沒有 _sync、寫入失敗或被取代時什麼都不做（回傳 false）。記不下來只寫一行警告，不影響存檔結果。
 */
export function recordCommittedWrite(store: SyncIdentityStore, payload: unknown, result: { success: boolean; superseded?: boolean }): boolean {
  if (!store.enabled || !result.success || result.superseded) return false;
  const meta = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>)._sync : undefined;
  const clock = meta !== null && typeof meta === 'object' ? (meta as Record<string, unknown>).clock : undefined;
  if (typeof clock !== 'string') return false;
  try {
    store.update({ lastCommittedClock: clock });
    return true;
  } catch (e) {
    console.warn('[sync-identity] 記不下 lastCommittedClock:', nodeError(e).message);
    return false;
  }
}

/**
 * 註冊身分檔的 IPC。sync-identity-get 一律註冊（沒開時只回 NEW_SYNC_DISABLED，不碰任何檔案）；
 * 其他（加存檔號碼、更新、換代號）只在新同步打開時才註冊，沒開時主程序的 IPC 和改版前完全一樣。
 */
export function setupSyncIdentityHandlers(ipcMain: Pick<IpcMain, 'handle' | 'on'>, store: SyncIdentityStore): void {
  ipcMain.handle('sync-identity-get', () => getSyncIdentityForIpc(store));
  if (!store.enabled) return;
  ipcMain.handle('sync-identity-bump', () => bumpSaveNumberForIpc(store));
  // 關窗前的同步存檔要用同步版本（畫面在 beforeunload 裡不能等非同步的回覆）
  ipcMain.on('sync-identity-bump-sync', (event) => {
    event.returnValue = bumpSaveNumberForIpc(store);
  });
  ipcMain.handle('sync-identity-update', (_event, patch: unknown) => updateIdentityForIpc(store, patch));
  ipcMain.handle('sync-identity-rotate', (_event, deviceId: unknown) => rotateIdentityForIpc(store, deviceId));
}
