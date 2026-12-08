// 新同步的裝置身分檔（electron/syncIdentity.ts）的格式；畫面透過 IPC sync-identity-get 拿到同樣的內容。
// 不 import 任何 Node 或瀏覽器專用的東西。

export const SYNC_IDENTITY_FILE_NAME = 'lifesync-sync-device.json';
export const SYNC_IDENTITY_VERSION = 1;

export interface SyncDeviceIdentity {
  v: 1;
  /** 12 位小寫十六進位 */
  deviceId: string;
  newSyncEnabled: boolean;
  /** 已經寫進這個檔的最新存檔號碼（從 0 開始；第一次存檔前加到 1） */
  saveNumber: number;
  /** 最近一次成功寫進資料檔的 _sync 時鐘；還沒有時是 null */
  lastCommittedClock: string | null;
  /** 這台最近一次上傳到雲端的檔案的雜湊；還沒上傳過是 null */
  lastUploadedHash: string | null;
  /** 伺服器時間 − 本機時間（毫秒），只用來提醒時間差 */
  serverOffsetMs?: number;
  /**
   * 這台放棄的資料組代號（另一組資料時選了「用雲端的」，A49）：雲端上還留著這些組的檔案時，
   * 一律當成沒清掉的舊檔，不當成「雲端上的另一組資料」，免得再選一次「用雲端的」又換回舊的那組
   */
  abandonedDataSets?: string[];
}

/** 同步引擎可以更新的欄位 */
export type SyncIdentityPatch = Partial<Pick<SyncDeviceIdentity, 'lastCommittedClock' | 'lastUploadedHash' | 'serverOffsetMs' | 'abandonedDataSets'>>;

const DEVICE_ID_RE = /^[0-9a-f]{12}$/;
/** 資料組代號（src/sync/model.ts 的 newDataSetId：16 位小寫十六進位） */
const DATA_SET_ID_RE = /^[0-9a-f]{16}$/;
/** abandonedDataSets 最多記幾個（多的丟掉最舊的） */
export const MAX_ABANDONED_DATA_SETS = 50;

/** abandonedDataSets 的格式對不對 */
export const isAbandonedDataSets = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= MAX_ABANDONED_DATA_SETS && value.every((x) => typeof x === 'string' && DATA_SET_ID_RE.test(x));

/** 內容格式對不對；不對時回傳 null */
export function parseSyncIdentity(value: unknown): SyncDeviceIdentity | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const nullableString = (x: unknown) => x === null || typeof x === 'string';
  if (
    v.v !== SYNC_IDENTITY_VERSION ||
    typeof v.deviceId !== 'string' ||
    !DEVICE_ID_RE.test(v.deviceId) ||
    typeof v.newSyncEnabled !== 'boolean' ||
    typeof v.saveNumber !== 'number' ||
    !Number.isSafeInteger(v.saveNumber) ||
    v.saveNumber < 0 ||
    !nullableString(v.lastCommittedClock) ||
    !nullableString(v.lastUploadedHash) ||
    (v.serverOffsetMs !== undefined && (typeof v.serverOffsetMs !== 'number' || !Number.isFinite(v.serverOffsetMs))) ||
    (v.abandonedDataSets !== undefined && !isAbandonedDataSets(v.abandonedDataSets))
  ) {
    return null;
  }
  return {
    v: SYNC_IDENTITY_VERSION,
    deviceId: v.deviceId,
    newSyncEnabled: v.newSyncEnabled,
    saveNumber: v.saveNumber,
    lastCommittedClock: v.lastCommittedClock as string | null,
    lastUploadedHash: v.lastUploadedHash as string | null,
    ...(v.serverOffsetMs !== undefined ? { serverOffsetMs: v.serverOffsetMs as number } : {}),
    ...(v.abandonedDataSets !== undefined ? { abandonedDataSets: [...(v.abandonedDataSets as string[])] } : {}),
  };
}

/** 身分檔 IPC 失敗時的回傳值 */
export type SyncIdentityFailure = { ok: false; code: 'NEW_SYNC_DISABLED' | 'IDENTITY_ERROR'; error: string };

/**
 * 畫面這一側身分檔讀不到、寫不進去時的錯誤碼（讀檔失敗、存檔失敗都用）。
 * 讀檔失敗畫面看到它就不提供從備份載入：換掉資料檔幫不上忙（見手機同步設計第 1 節）
 */
export const SYNC_IDENTITY_ERROR_CODE = 'SYNC_IDENTITY_ERROR';

/** IPC sync-identity-get 的回傳值 */
export type SyncIdentityGetResult = { ok: true; identity: SyncDeviceIdentity } | SyncIdentityFailure;

/** IPC sync-identity-bump（invoke）、sync-identity-bump-sync（關窗前用的同步版本）：存檔號碼加一並寫進身分檔之後的號碼 */
export type SyncIdentityBumpResult = { ok: true; saveNumber: number } | SyncIdentityFailure;

/** IPC sync-identity-update：更新後的身分 */
export type SyncIdentityUpdateResult = { ok: true; identity: SyncDeviceIdentity } | SyncIdentityFailure;

/** IPC sync-identity-rotate：換了代號之後的身分和原本的代號 */
export type SyncIdentityRotateResult = { ok: true; identity: SyncDeviceIdentity; previousDeviceId: string } | SyncIdentityFailure;

/** 新的裝置代號格式對不對（12 位小寫十六進位） */
export const isSyncDeviceId = (value: unknown): value is string => typeof value === 'string' && DEVICE_ID_RE.test(value);

