// 新同步的「這台裝置是誰」：只屬於這台電腦、不跟資料檔一起複製的身分檔
// （第 1 階段計畫草稿 S1-2、第 1 階段計畫修訂 A4）。
//
// 檔案：<userData>/lifesync-sync-device.json
//   { v, deviceId, newSyncEnabled, saveNumber, lastCommittedClock, lastUploadedHash, serverOffsetMs? }
// - deviceId：雲端檔名 <deviceId>.lsync 用的 12 位十六進位。
// - saveNumber：每次寫資料檔「之前」先加一並寫進這個檔（bumpSaveNumber），資料檔的 _sync 帶同一個號碼。
//   開檔時兩邊對不上（資料檔是別台複製來的、從備份還原、手動複製……）就換新的 deviceId（rotate）。
//   多換一次沒有壞處，少換一次會掉資料。
// - lastCommittedClock、lastUploadedHash、serverOffsetMs：同步引擎記錄用（之後的階段接上）。
//
// 階段 1 的開關：只有同時設了 LIFESYNC_DATA_DIR（沙盒）和 LIFESYNC_NEW_SYNC=1（npm run sandbox -- --new-sync）
// 才算打開。沒打開時這個檔永遠不會被建立或讀取，IPC 一律回 NEW_SYNC_DISABLED。
//
// 寫入一律是同步的（寫暫存檔 → fsync → 改名蓋掉舊檔）：檔案只有幾百位元組，而且同步寫入不會和別的寫入交錯，
// 舊的號碼不可能在新的號碼之後才寫進去；存資料的同步版本（關窗前的 saveDataSync）也能直接用。
// 這個檔案刻意不 import electron，讓它能直接在 Node（Vitest）中測試。
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { IpcMain } from 'electron';
import { nodeError } from './nodeError.ts';
import { parseSyncIdentity, SYNC_IDENTITY_FILE_NAME, SYNC_IDENTITY_VERSION } from '../src/shared/syncIdentity.ts';
import type { SyncDeviceIdentity, SyncIdentityGetResult, SyncIdentityPatch } from '../src/shared/syncIdentity.ts';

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

/** 階段 1：沙盒（LIFESYNC_DATA_DIR）而且 LIFESYNC_NEW_SYNC=1 才算打開 */
export function isNewSyncEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.LIFESYNC_DATA_DIR) && env.LIFESYNC_NEW_SYNC === '1';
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
  /** 換新的 deviceId（資料檔是複製來的、從備份還原時）；存檔號碼照常往上，不歸零；lastUploadedHash 清掉 */
  rotate(): { identity: SyncDeviceIdentity; previousDeviceId: string };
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
      if (!parseSyncIdentity(next)) throw new TypeError('Invalid sync identity update');
      writeAtomic(next);
      return next;
    },
    rotate() {
      const base = get();
      let deviceId = randomDeviceId();
      while (deviceId === base.deviceId) deviceId = randomDeviceId();
      const next: SyncDeviceIdentity = { ...base, deviceId, lastUploadedHash: null };
      writeAtomic(next);
      return { identity: next, previousDeviceId: base.deviceId };
    },
  };
}

export function getSyncIdentityForIpc(store: SyncIdentityStore): SyncIdentityGetResult {
  if (!store.enabled) return { ok: false, code: 'NEW_SYNC_DISABLED', error: new NewSyncDisabledError().message };
  try {
    return { ok: true, identity: store.get() };
  } catch (e) {
    return { ok: false, code: 'IDENTITY_ERROR', error: nodeError(e).message ?? String(e) };
  }
}

/** 註冊 IPC sync-identity-get。新同步沒開時照樣註冊，但只回 NEW_SYNC_DISABLED，不碰任何檔案 */
export function setupSyncIdentityHandlers(ipcMain: Pick<IpcMain, 'handle'>, store: SyncIdentityStore): void {
  ipcMain.handle('sync-identity-get', () => getSyncIdentityForIpc(store));
}
