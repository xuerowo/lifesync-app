// 電腦版完整備份 zip 在主程序和畫面之間的 IPC 格式（第 5 階段計畫 D15～D17）。
// 主程序那一側在 electron/backupZipMain.ts；畫面那一側是 src/platform/desktopFullBackup.ts。
// 這些 IPC 一定會註冊，但新同步沒打開時一律回 NEW_SYNC_DISABLED（不開對話框、不碰任何檔案）。
// 不 import 任何 Node 或瀏覽器專用的東西。

import type {
  FullBackupExportResult,
  FullBackupFailure,
  FullBackupOpenResult,
  FullBackupProgress,
  GalleryRestoreResult,
} from '../platform/fullBackupTypes.ts';

/** IPC 頻道名稱 */
export const BACKUP_ZIP_CHANNELS = {
  /** 畫面 → 主程序：選存檔位置、匯出 zip */
  export: 'backup-zip-export',
  /** 畫面 → 主程序：選 zip、讀出資料並檢查（不改任何東西） */
  open: 'backup-zip-open',
  /** 畫面 → 主程序：把 open 選好的 zip 的圖庫解進圖庫（一律不覆蓋） */
  restoreGallery: 'backup-zip-restore-gallery',
  /** 畫面 → 主程序：放掉 open 記下的 zip */
  discard: 'backup-zip-discard',
  /** 畫面 → 主程序：取消正在做的匯出、讀取、解圖庫 */
  cancel: 'backup-zip-cancel',
  /** 主程序 → 畫面：進度（BackupZipProgressEvent） */
  progress: 'backup-zip-progress',
} as const;

/**
 * 每個請求都帶畫面自己產生的 requestId；進度事件帶同一個 requestId，
 * 畫面才分得出是哪一個動作的進度（同時有兩個動作時不會混在一起）。
 */
export interface BackupZipExportRequest {
  requestId: string;
  /** src/shared/backupZip.ts 的 backupDataJson(data)（已經拿掉密碼和 _sync） */
  dataJson: string;
  /** 存檔對話框預設的檔名（backupZipFileName(now)）；不是單純的 .zip 檔名時主程序自己產生 */
  suggestedName: string;
}

export interface BackupZipOpenRequest {
  requestId: string;
}

export interface BackupZipRestoreGalleryRequest {
  requestId: string;
  /** open 回傳的 token */
  token: string;
}

export interface BackupZipProgressEvent {
  requestId: string;
  progress: FullBackupProgress;
}

/** 失敗時多帶的細節（BackupZipError 的 detail，方便查問題；畫面不必顯示） */
export type BackupZipFailure = FullBackupFailure & { detail?: string };

/** 匯出的結果：成功時另外帶完整路徑、放不進備份的圖庫檔（名稱不安全或超過 256 MB） */
export type BackupZipExportResponse =
  | (Extract<FullBackupExportResult, { ok: true }> & { path: string; skipped: Array<{ name: string; reason: string }> })
  | BackupZipFailure;

export type BackupZipOpenResponse = Extract<FullBackupOpenResult, { ok: true }> | BackupZipFailure;

/**
 * 解圖庫的結果：成功時另外帶 zip 裡略過的項目數、失敗的前幾筆原因。
 * 做到一半被取消時回 CANCELLED（取消前已經解出來的圖片照樣留著；一律不覆蓋，所以不會弄壞本機的圖）。
 */
export type BackupZipRestoreGalleryResponse =
  | (Extract<GalleryRestoreResult, { ok: true }> & { ignored: number; errors: Array<{ name: string; reason: string }> })
  | BackupZipFailure;
