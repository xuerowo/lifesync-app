// 新同步連雲端的介面：同步引擎（之後的 src/sync/engine.ts）只認這個介面，不直接碰 Electron 或 Android。
// - 電腦版：src/platform/electronSyncTransport.ts（經過主程序的 electron/syncDavHandlers.ts）
// - Android：之後用 src/platform/webdavPlugin.ts 的外掛實作同一個介面
//
// 和 Android 外掛（webdavPlugin.ts）對應：list/stat/mkcol/get/put/copy/move/delete，每個成功的結果都有
// status、serverDate、serverTime（伺服器的 Date 標頭，用來提醒時間差）；失敗時丟 SyncTransportError，
// code 和外掛的錯誤代號相同（另外有 PATH_NOT_ALLOWED、NEW_SYNC_DISABLED，見 src/shared/syncDav.ts）。
// 路徑一律是相對於用戶填的 WebDAV 網址、在 /LifeSync/ 底下的路徑，例如 /LifeSync/sync/0123456789ab.lsync。
//
// 圖庫（/LifeSync/gallery/）每種實作都照 src/shared/syncDav.ts 的 checkGalleryWrite：只准刪、搬走 .tmp 暫存檔，
// COPY/MOVE 進去不准覆蓋（不准時丟 PATH_NOT_ALLOWED）。
import type { LegacyGalleryEntry, SyncDavEntry, SyncDavErrorCode, SyncDavErrorInfo, SyncDavMeta } from '../shared/syncDav.ts';

export type { LegacyGalleryEntry, SyncDavEntry as SyncEntry, SyncDavErrorCode as SyncTransportErrorCode, SyncDavMeta as SyncMeta };
export { SYNC_DAV_ROOT as SYNC_ROOT } from '../shared/syncDav.ts';

/**
 * 讀舊圖庫（/gallery/，舊版「上傳圖庫」放的）：只有電腦版有，只給搬舊圖庫（第 5 階段計畫 D19）用。
 * 只讀：列出、下載，和把一個檔用伺服器端 COPY 複製到新圖庫（一律不覆蓋）。新同步沒開時一樣回 NEW_SYNC_DISABLED。
 * name 是 list() 列出來的檔名（例如 'cat.jpg.e2ee'），名稱不合規則時 PATH_NOT_ALLOWED。
 */
export interface LegacyGalleryTransport {
  /** 列出 /gallery/；skippedNames 是有這個檔、但名稱碰不到的（例如開頭有空白）；資料夾不存在時 NOT_FOUND */
  list(): Promise<SyncDavMeta & { items: LegacyGalleryEntry[]; skippedNames: string[] }>;
  /** 下載 /gallery/<name>；超過 maxBytes（預設 8 MB）時 TOO_LARGE */
  get(
    name: string,
    options?: { maxBytes?: number },
  ): Promise<SyncDavMeta & { data: Uint8Array; size: number; etag: string | null; lastModified: number | null }>;
  /**
   * 伺服器端把 /gallery/<name> 複製成 /LifeSync/gallery/<destCloudName>.e2ee（destCloudName 是 galleryCloudName 的結果，
   * 不含 .e2ee）。一律送 Overwrite: F：目的地已存在時 PRECONDITION_FAILED；伺服器不支援 COPY 時 UNSUPPORTED_METHOD。
   */
  copyTo(name: string, destCloudName: string): Promise<SyncDavMeta>;
}

export interface SyncTransport {
  /** 讀舊圖庫：只有電腦版有（手機版沒有這個欄位） */
  readonly legacyGallery?: LegacyGalleryTransport;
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
