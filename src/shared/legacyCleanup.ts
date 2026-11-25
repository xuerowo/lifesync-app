// 清掉舊版雲端檔案（第 6 階段 S8）的格式。純規則（哪些檔可以刪、什麼時候可以刪）由 WP3 加在這個檔；
// 主程序那一側在 electron/legacyCleanupMain.ts。不 import 任何 Node 或瀏覽器專用的東西。
//
// 可以刪的只有三種「檔案」，永遠不刪資料夾（WebDAV 刪資料夾會連裡面全部刪掉）：
//   /lifesync_backup_e2ee.dat、/lifesync_backup_e2ee.prev-YYYYMMDD-HHMMSSZ.dat、/gallery/<名稱>.e2ee
// 順序：圖庫檔 → 舊版本 → 最後才刪 /lifesync_backup_e2ee.dat。

export const LEGACY_CLEANUP_IPC = {
  plan: 'legacy-cleanup-plan',
  execute: 'legacy-cleanup-execute',
} as const;

/** 啟用新同步後要等多久才能清（S8：硬性規定 7 天） */
export const LEGACY_CLEANUP_WAIT_MS = 7 * 24 * 60 * 60 * 1000;

/** 計畫用的權杖多久失效 */
export const LEGACY_CLEANUP_TOKEN_TTL_MS = 10 * 60 * 1000;

export type LegacyCleanupKind = 'gallery' | 'oldVersion' | 'mainBackup';

/** 還不能清的原因（可以有好幾個） */
export type LegacyCleanupBlocker =
  /** 啟用還不到 7 天 */
  | 'tooSoon'
  /** 舊圖庫還沒複製完，或有失敗、大小不合的 */
  | 'galleryCopyIncomplete'
  /** 雲端上找不到這台的裝置檔，或資料組代號和本機不同 */
  | 'deviceFileMissing'
  /** 這組資料一個存檔點都沒有 */
  | 'noSavepoint'
  /** 新同步沒開 */
  | 'newSyncOff';

export interface LegacyCleanupItem {
  /** 雲端上的完整路徑（例如 /gallery/abc.e2ee） */
  path: string;
  kind: LegacyCleanupKind;
  size: number;
}

/** 列出來但不刪的檔，和原因 */
export interface LegacyCleanupKept {
  path: string;
  reason:
    /** 新圖庫裡沒有同名的檔 */
    | 'notInNewGallery'
    /** 新圖庫裡的大小不對（加密後應該一樣大） */
    | 'sizeMismatch'
    /** 名稱不安全，不碰 */
    | 'unsafeName'
    /** 不是這三種檔 */
    | 'notTarget';
}

export interface CleanupPlan {
  /** 可以清時才有權杖（單次使用，10 分鐘內有效，綁定 items 的路徑） */
  token: string | null;
  blockers: LegacyCleanupBlocker[];
  /** 依刪除順序排好（圖庫檔 → 舊版本 → 主備份） */
  items: LegacyCleanupItem[];
  kept: LegacyCleanupKept[];
  totalBytes: number;
  /** 啟用的時間和最早可以清的時間（毫秒），給畫面顯示 */
  enabledAt: number | null;
  earliestAt: number | null;
}

export type CleanupPlanResult =
  | { ok: true; plan: CleanupPlan }
  | { ok: false; code: string; error: string };

export type CleanupResult =
  | {
      ok: true;
      /** cancelled＝用戶在主程序的確認視窗按了取消，什麼都沒刪 */
      status: 'done' | 'partial' | 'cancelled';
      deleted: string[];
      /** 刪之前重新檢查發現不對、所以沒刪的 */
      skipped: { path: string; reason: string }[];
      failed: { path: string; code: string; error: string }[];
    }
  | { ok: false; code: 'TOKEN_INVALID' | 'TOKEN_EXPIRED' | 'NEW_SYNC_DISABLED' | 'BUSY' | string; error: string };
