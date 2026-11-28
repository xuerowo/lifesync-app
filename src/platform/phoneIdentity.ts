// 手機版的「這台裝置是誰」：electron/syncIdentity.ts 的非同步版本（第 2 階段計畫 D3、D4、WP6a）。
//
// 檔案：檔案外掛（filesPlugin.ts）的 root 'identity'（Android 的 noBackupFilesDir）裡的 lifesync-sync-device.json，
// 格式和電腦版完全相同（src/shared/syncIdentity.ts 的 parseSyncIdentity）。放在另一個 root，
// 所以備份、快照、之後的完整備份 zip 都帶不走它（複製到別台的資料不會共用同一個 deviceId）。
//
// 和電腦版的差別：
// - 外掛只有非同步的呼叫，所以每個動作都排進同一個佇列，一次只做一件：存檔號碼不會交錯寫入，
//   舊的號碼不可能在新的號碼之後才寫進去。身分檔寫成功之後才更新記憶體裡的內容、才回傳。
// - 寫入的完整性（暫存檔 → fsync → 改名、清掉當掉留下的暫存檔）由外掛負責（第 2 階段計畫 D2）。
// - 手機一律用新同步，沒有「沒打開」的狀態，也沒有關窗前的同步版本（syncIdentityBumpSync 一律回失敗，D4）。
// - 壞掉的檔改名保留時外掛不准蓋掉既有的檔：同一秒又壞一次時改用 <檔名>.corrupt-<時間>-2。
import type { FilesRoot, LifeSyncFilesPlugin } from './filesPlugin.ts';
import { isSyncDeviceId, parseSyncIdentity, SYNC_IDENTITY_FILE_NAME, SYNC_IDENTITY_VERSION } from '../shared/syncIdentity.ts';
import type {
  SyncDeviceIdentity,
  SyncIdentityBumpResult,
  SyncIdentityFailure,
  SyncIdentityGetResult,
  SyncIdentityPatch,
  SyncIdentityRotateResult,
  SyncIdentityUpdateResult,
} from '../shared/syncIdentity.ts';

export { SYNC_IDENTITY_FILE_NAME };

/** 身分檔放在哪個 root */
export const IDENTITY_ROOT: FilesRoot = 'identity';

/** 只用到外掛的這幾個方法（測試給假的） */
export type PhoneIdentityFiles = Pick<LifeSyncFilesPlugin, 'readText' | 'writeText' | 'rename'>;

/** load() 的結果：existing 讀到既有的檔；created 第一次建立；replaced-corrupt 原本的檔壞了，改名保留後重建（新的 deviceId） */
export type PhoneIdentityLoadStatus = 'existing' | 'created' | 'replaced-corrupt';

export interface PhoneIdentityStore {
  /** 身分檔在 root 'identity' 裡的檔名 */
  readonly file: string;
  /** 讀取（第一次用時建立）。讀檔本身失敗（不是「沒有這個檔」）時丟錯，不會重建 */
  load(): Promise<{ identity: SyncDeviceIdentity; status: PhoneIdentityLoadStatus; preservedAs?: string }>;
  /** 目前的身分（必要時先 load） */
  get(): Promise<SyncDeviceIdentity>;
  /**
   * 寫資料檔之前呼叫：存檔號碼加一，寫進身分檔之後才回傳新的號碼。
   * 寫不進去時丟錯，號碼不變；呼叫端這時不能寫資料檔。
   */
  bumpSaveNumber(): Promise<number>;
  /** 更新同步引擎的欄位（立刻寫入）；格式不對時丟 TypeError，身分檔不變 */
  update(patch: SyncIdentityPatch): Promise<SyncDeviceIdentity>;
  /**
   * 換新的 deviceId（資料檔是複製來的、從備份還原時）；存檔號碼照常往上，不歸零；lastUploadedHash 清掉。
   * 給的代號格式不對、或和目前的相同時丟 RangeError，身分檔不變；不給就隨機產生。
   */
  rotate(deviceId?: string): Promise<{ identity: SyncDeviceIdentity; previousDeviceId: string }>;
}

export interface PhoneIdentityStoreOptions {
  files: PhoneIdentityFiles;
  /** 測試用 */
  randomDeviceId?: () => string;
  now?: () => Date;
}

/** 12 位小寫十六進位（同電腦版的 newDeviceId） */
export function newDeviceId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const errorCode = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
};

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String((error as { message?: unknown })?.message ?? error));

/** 一次只做一件；前一件失敗不影響下一件 */
function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/** 改名保留時最多試幾個名字（同一秒壞很多次才會用到） */
const MAX_PRESERVE_ATTEMPTS = 20;

export function createPhoneIdentityStore({ files, randomDeviceId = newDeviceId, now = () => new Date() }: PhoneIdentityStoreOptions): PhoneIdentityStore {
  const file = SYNC_IDENTITY_FILE_NAME;
  const enqueue = createSerialQueue();
  let current: SyncDeviceIdentity | null = null;

  /** 完整寫入（外掛負責暫存檔、fsync、改名）；成功後才換掉記憶體裡的內容 */
  const write = async (identity: SyncDeviceIdentity) => {
    await files.writeText({ root: IDENTITY_ROOT, path: file, text: JSON.stringify(identity, null, 2) + '\n' });
    current = identity;
  };

  const fresh = (): SyncDeviceIdentity => ({
    v: SYNC_IDENTITY_VERSION,
    deviceId: randomDeviceId(),
    newSyncEnabled: true,
    saveNumber: 0,
    lastCommittedClock: null,
    lastUploadedHash: null,
  });

  /** 壞掉的檔改名保留（外掛不准蓋掉既有的檔，名字被用掉了就換下一個） */
  const preserveCorrupt = async (): Promise<string> => {
    const base = `${file}.corrupt-${stamp(now())}`;
    for (let n = 1; n <= MAX_PRESERVE_ATTEMPTS; n++) {
      const to = n === 1 ? base : `${base}-${n}`;
      try {
        await files.rename({ root: IDENTITY_ROOT, from: file, to });
        return to;
      } catch (e) {
        if (errorCode(e) !== 'ALREADY_EXISTS') throw e;
      }
    }
    throw Object.assign(new Error(`Could not find a free name to keep the damaged ${file}`), { code: 'IO_ERROR' });
  };

  const loadNow: PhoneIdentityStore['load'] = async () => {
    let text: string | null = null;
    try {
      text = (await files.readText({ root: IDENTITY_ROOT, path: file })).text;
    } catch (e) {
      // 只有「沒有這個檔」才建立新的；其他讀檔錯誤照丟，絕不因為一時讀不到就換掉身分
      if (errorCode(e) !== 'NOT_FOUND') throw e;
    }
    if (text !== null && typeof text !== 'string') throw Object.assign(new Error('readText returned no text'), { code: 'IO_ERROR' });
    if (text === null) {
      const identity = fresh();
      await write(identity);
      return { identity, status: 'created' };
    }
    let parsed: SyncDeviceIdentity | null = null;
    try {
      // 開頭的 BOM（U+FEFF）去掉再解析（同電腦版）
      parsed = parseSyncIdentity(JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text));
    } catch {
      parsed = null;
    }
    if (parsed) {
      current = parsed;
      return { identity: parsed, status: 'existing' };
    }
    // 壞掉或看不懂：改名保留（方便查原因），用新的 deviceId 重建。新的 deviceId 一定和資料檔對不上，
    // 開檔時會照「對不上就換身分」處理，不會有兩個寫入者共用同一個 deviceId。
    const preservedAs = await preserveCorrupt();
    const identity = fresh();
    await write(identity);
    return { identity, status: 'replaced-corrupt', preservedAs };
  };

  /** 佇列裡面用：目前的身分，必要時先讀 */
  const base = async (): Promise<SyncDeviceIdentity> => current ?? (await loadNow()).identity;

  return {
    file,
    load: () => enqueue(loadNow),
    get: () => enqueue(base),
    bumpSaveNumber: () =>
      enqueue(async () => {
        const b = await base();
        const next = { ...b, saveNumber: b.saveNumber + 1 };
        await write(next);
        return next.saveNumber;
      }),
    update: (patch) =>
      enqueue(async () => {
        const b = await base();
        const next: SyncDeviceIdentity = { ...b };
        if (patch.lastCommittedClock !== undefined) next.lastCommittedClock = patch.lastCommittedClock;
        if (patch.lastUploadedHash !== undefined) next.lastUploadedHash = patch.lastUploadedHash;
        if (patch.serverOffsetMs !== undefined) next.serverOffsetMs = patch.serverOffsetMs;
        if (patch.abandonedDataSets !== undefined) next.abandonedDataSets = patch.abandonedDataSets;
        if (!parseSyncIdentity(next)) throw new TypeError('Invalid sync identity update');
        await write(next);
        return next;
      }),
    rotate: (requested) =>
      enqueue(async () => {
        const b = await base();
        if (requested !== undefined && (!isSyncDeviceId(requested) || requested === b.deviceId)) {
          throw new RangeError(`Invalid new device id: ${String(requested)}`);
        }
        let deviceId = requested ?? randomDeviceId();
        while (deviceId === b.deviceId) deviceId = randomDeviceId();
        const next: SyncDeviceIdentity = { ...b, deviceId, lastUploadedHash: null };
        await write(next);
        return { identity: next, previousDeviceId: b.deviceId };
      }),
  };
}

// ---------------------------------------------------------------------------
// 給 phoneSyncApi（WP7）用：和電腦版 IPC 相同的回傳格式
// ---------------------------------------------------------------------------

/** 呼叫 store 的一個方法，轉成 IPC 的回傳格式（不丟錯，同 electron/syncIdentity.ts 的 forIpc） */
async function asResult<T extends object>(fn: () => Promise<T>): Promise<({ ok: true } & T) | SyncIdentityFailure> {
  try {
    return { ok: true, ...(await fn()) };
  } catch (e) {
    return { ok: false, code: 'IDENTITY_ERROR', error: errorMessage(e) };
  }
}

/** 手機版的 electronAPI 身分檔方法（DesktopSyncApi 的 syncIdentity*） */
export interface PhoneIdentityApi {
  syncIdentityGet(): Promise<SyncIdentityGetResult>;
  syncIdentityBump(): Promise<SyncIdentityBumpResult>;
  /** 手機沒有關窗前的同步存檔，永遠不會被呼叫；一律回失敗（D4） */
  syncIdentityBumpSync(): SyncIdentityBumpResult;
  syncIdentityUpdate(patch: SyncIdentityPatch): Promise<SyncIdentityUpdateResult>;
  syncIdentityRotate(deviceId?: string): Promise<SyncIdentityRotateResult>;
}

export function createPhoneIdentityApi(store: PhoneIdentityStore): PhoneIdentityApi {
  return {
    syncIdentityGet: () => asResult(async () => ({ identity: await store.get() })),
    syncIdentityBump: () => asResult(async () => ({ saveNumber: await store.bumpSaveNumber() })),
    syncIdentityBumpSync: () => ({ ok: false, code: 'IDENTITY_ERROR', error: 'The phone has no synchronous save (syncIdentityBumpSync is desktop only)' }),
    syncIdentityUpdate: (patch: unknown) =>
      asResult(async () => {
        const p = (patch !== null && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
        const clean: SyncIdentityPatch = {};
        if (p.lastUploadedHash !== undefined) clean.lastUploadedHash = p.lastUploadedHash as string | null;
        if (p.serverOffsetMs !== undefined) clean.serverOffsetMs = p.serverOffsetMs as number;
        if (p.abandonedDataSets !== undefined) clean.abandonedDataSets = p.abandonedDataSets as string[];
        // lastCommittedClock 只在資料檔寫成功後由 recordCommittedWrite 更新，同步引擎不能改（同電腦版）
        return { identity: await store.update(clean) };
      }),
    syncIdentityRotate: (deviceId?: unknown) =>
      asResult(() => store.rotate(deviceId === undefined || deviceId === null ? undefined : String(deviceId))),
  };
}

/**
 * 資料檔寫入成功、而且沒有被更新的寫入取代之後（A4）：要寫的內容帶 _sync 時，把它的時鐘記成 lastCommittedClock。
 * 內容沒有 _sync、寫入失敗或被取代時什麼都不做（回傳 false）。記不下來只寫一行警告，不影響存檔結果。
 */
export async function recordCommittedWrite(
  store: PhoneIdentityStore,
  payload: unknown,
  result: { success: boolean; superseded?: boolean },
): Promise<boolean> {
  if (!result.success || result.superseded) return false;
  const meta = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>)._sync : undefined;
  const clock = meta !== null && typeof meta === 'object' ? (meta as Record<string, unknown>).clock : undefined;
  if (typeof clock !== 'string') return false;
  try {
    await store.update({ lastCommittedClock: clock });
    return true;
  } catch (e) {
    console.warn('[sync-identity] 記不下 lastCommittedClock:', errorMessage(e));
    return false;
  }
}
