// 電腦版圖庫同步在主程序和畫面之間的 IPC 格式（IPC sync-gallery，第 5 階段計畫 D11）。
// 主程序那一側在 electron/syncGalleryMain.ts；畫面那一側是 src/platform/desktopGalleryPort.ts（WP8 接上）。
// 每一種動作對應 GalleryLocalPort（src/platform/galleryTypes.ts）的一個方法，回傳值也一樣。
// 不 import 任何 Node 或瀏覽器專用的東西。

import type { GalleryCloudAccess, GalleryLocalFile, GalleryResult } from '../platform/galleryTypes.ts';

/** IPC 頻道名稱 */
export const SYNC_GALLERY_CHANNEL = 'sync-gallery';

/**
 * 畫面 → 主程序。name 一律是圖庫檔名（不是 'gallery\…' 路徑）；remotePath 是新同步的雲端路徑：
 * - upload：通常是這台的暫存檔 '/LifeSync/gallery/<cloudName>.e2ee.<deviceId>.tmp'（之後畫面自己 stat、MOVE）；
 *   也可以是正式檔 '/LifeSync/gallery/<cloudName>.e2ee'（伺服器不支援 MOVE 時的直接上傳，主程序先確認雲端沒有才傳）
 * - download：正式檔 '/LifeSync/gallery/<cloudName>.e2ee'
 * access（連線資料和主密碼）每次都帶，主程序不記住。
 */
export type SyncGalleryRequest =
  | { op: 'list' }
  | { op: 'stat'; name: string }
  | { op: 'hash'; name: string }
  | { op: 'upload'; name: string; remotePath: string; access: GalleryCloudAccess }
  | { op: 'download'; name: string; remotePath: string; access: GalleryCloudAccess; maxBytes?: number };

/** 各動作成功時多帶的欄位（和 GalleryLocalPort 相同） */
export interface SyncGalleryResults {
  list: { files: GalleryLocalFile[] };
  stat: { exists: boolean; size: number | null };
  hash: { sha256: string };
  upload: { encryptedBytes: number };
  download: { size: number };
}

export type SyncGalleryOp = SyncGalleryRequest['op'];

/** 主程序 → 畫面：不丟錯，成功、失敗都用一般物件回傳 */
export type SyncGalleryResponse<Op extends SyncGalleryOp = SyncGalleryOp> = GalleryResult<SyncGalleryResults[Op]>;
