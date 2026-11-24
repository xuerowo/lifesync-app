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
}

/** 同步引擎可以更新的欄位 */
export type SyncIdentityPatch = Partial<Pick<SyncDeviceIdentity, 'lastCommittedClock' | 'lastUploadedHash' | 'serverOffsetMs'>>;

const DEVICE_ID_RE = /^[0-9a-f]{12}$/;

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
    (v.serverOffsetMs !== undefined && (typeof v.serverOffsetMs !== 'number' || !Number.isFinite(v.serverOffsetMs)))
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
  };
}

/** IPC sync-identity-get 的回傳值 */
export type SyncIdentityGetResult =
  | { ok: true; identity: SyncDeviceIdentity }
  | { ok: false; code: 'NEW_SYNC_DISABLED' | 'IDENTITY_ERROR'; error: string };

