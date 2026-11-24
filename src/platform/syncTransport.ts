// 新同步連雲端的介面：同步引擎（之後的 src/sync/engine.ts）只認這個介面，不直接碰 Electron 或 Android。
// - 電腦版：src/platform/electronSyncTransport.ts（經過主程序的 electron/syncDavHandlers.ts）
// - Android：之後用 src/platform/webdavPlugin.ts 的外掛實作同一個介面
//
// 和 Android 外掛（webdavPlugin.ts）對應：list/stat/mkcol/get/put/copy/move/delete，每個成功的結果都有
// status、serverDate、serverTime（伺服器的 Date 標頭，用來提醒時間差）；失敗時丟 SyncTransportError，
// code 和外掛的錯誤代號相同（另外有 PATH_NOT_ALLOWED、NEW_SYNC_DISABLED，見 src/shared/syncDav.ts）。
// 路徑一律是相對於用戶填的 WebDAV 網址、在 /lifesync-sync/ 底下的路徑，例如 /lifesync-sync/0123456789ab.lsync。
import type { SyncDavEntry, SyncDavErrorCode, SyncDavErrorInfo, SyncDavMeta } from '../shared/syncDav.ts';

export type { SyncDavEntry as SyncEntry, SyncDavErrorCode as SyncTransportErrorCode, SyncDavMeta as SyncMeta };
export { SYNC_DAV_ROOT as SYNC_ROOT } from '../shared/syncDav.ts';

export interface SyncTransport {
  /** 資料夾裡的項目（PROPFIND Depth 1，不含資料夾本身） */
  list(path: string): Promise<SyncDavMeta & { items: SyncDavEntry[] }>;
  /** 單一項目的資訊（PROPFIND Depth 0）；不存在時 NOT_FOUND */
  stat(path: string): Promise<SyncDavMeta & { item: SyncDavEntry }>;
  /** 建資料夾；已存在 ALREADY_EXISTS，上層不存在 CONFLICT */
  mkcol(path: string): Promise<SyncDavMeta>;
  /** 下載；超過 maxBytes（預設 8 MB）時 TOO_LARGE */
  get(
    path: string,
    options?: { maxBytes?: number },
  ): Promise<SyncDavMeta & { data: Uint8Array; size: number; etag: string | null; lastModified: number | null }>;
  /** 上傳（取代既有檔案）；上層資料夾不存在時 CONFLICT */
  put(path: string, data: Uint8Array, options?: { contentType?: string }): Promise<SyncDavMeta & { bytes: number }>;
  /** 伺服器端複製；overwrite 預設 false（目的地已存在時 PRECONDITION_FAILED），不支援時 UNSUPPORTED_METHOD */
  copy(path: string, destination: string, options?: { overwrite?: boolean }): Promise<SyncDavMeta>;
  /** 伺服器端搬移／改名；錯誤同 copy */
  move(path: string, destination: string, options?: { overwrite?: boolean }): Promise<SyncDavMeta>;
  /** 刪除；不存在時 NOT_FOUND */
  delete(path: string): Promise<SyncDavMeta>;
}

/** SyncTransport 的錯誤；status、serverDate、serverTime 在有收到伺服器回應時才有值 */
export class SyncTransportError extends Error {
  readonly code: SyncDavErrorCode;
  readonly status: number | null;
  readonly serverDate: string | null;
  readonly serverTime: number | null;

  constructor(info: SyncDavErrorInfo) {
    super(info.message);
    this.name = 'SyncTransportError';
    this.code = info.code;
    this.status = info.status;
    this.serverDate = info.serverDate;
    this.serverTime = info.serverTime;
  }
}
