// 完整備份 zip 的匯出、還原介面（手機版第 5 階段，第 5 階段計畫 D15～D18）。
// - 電腦（新同步打開時）：desktopFullBackup.ts（主程序的 electron/backupZip.ts，存檔對話框、.zip.partial 再改名）
// - 手機：phoneFullBackup.ts（LifeSyncBackup 外掛，系統的「建立文件」「開啟文件」，java.util.zip）
// zip 的格式規則在 src/shared/backupZip.ts。還原的流程（確認、整份還原、解圖庫）由畫面那邊照 D17 串起來，這裡只管檔案。

import type { BackupManifest } from '../shared/backupZip.ts';

/** 進度（匯出、讀取、解圖庫都用這個） */
export interface FullBackupProgress {
  phase: 'export' | 'read' | 'restoreGallery';
  /** 做完幾張圖片 */
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
}

export type FullBackupErrorCode =
  /** 用戶取消（選檔時按返回、或做到一半按取消） */
  | 'CANCELLED'
  /** 電腦版新同步沒打開（zip 的 IPC 一律回這個） */
  | 'NEW_SYNC_DISABLED'
  /** 不是 LifeSync 的備份（找不到資料、manifest 的 format 不對） */
  | 'NOT_BACKUP'
  /** 備份是比較新的版本做的（manifest version > 1） */
  | 'TOO_NEW'
  /** zip 壞了、被截斷、或內容和 manifest 對不上（例如資料的 SHA-256 不符） */
  | 'CORRUPT'
  /** 資料超過 64 MB，或整個 zip 超過 4 GB（不支援 zip64） */
  | 'TOO_LARGE'
  /** zip 裡的檔名不是 UTF-8（某些舊的壓縮工具），看不懂 */
  | 'NOT_UTF8'
  /** 空間不夠 */
  | 'NO_SPACE'
  /** 讀寫失敗 */
  | 'FILE_ERROR'
  /** 已經有一件匯出／讀取／解圖庫在做（手機的 LifeSyncBackup 一次只做一件） */
  | 'BUSY'
  /** openZip 給的 token 已經不能用（App 被系統關掉重開、或已經 discard）：請用戶重新選一次備份檔 */
  | 'NOT_OPEN'
  | 'UNKNOWN';

export interface FullBackupFailure {
  ok: false;
  code: FullBackupErrorCode;
  message: string;
}

/** 讀 zip 時略過或丟掉的東西（還原完告訴用戶） */
export interface BackupReadProblems {
  /** 不認得或名稱不安全、略過的項目 */
  ignoredEntries: number;
  /** SHA-256 不符或太大、丟掉的圖片 */
  badImages: number;
}

/** 匯出的結果 */
export type FullBackupExportResult =
  | {
      ok: true;
      /** 存成的檔名（例如 LifeSync_Backup_20261125_093000.zip） */
      fileName: string;
      imageCount: number;
      /** zip 的大小 */
      totalBytes: number;
      /** 資料用到、但沒放進去的圖片張數（manifest 的 missingReferencedImages） */
      missingReferencedImages: number;
      /** 圖庫裡有、但沒放進去的檔案（名稱不安全、結尾是點或空白、超過 256 MB）；平台沒回報時不給 */
      skippedImages?: number;
    }
  | FullBackupFailure;

/** 選好、讀完、檢查過的備份（還沒改任何東西） */
export interface OpenedFullBackup {
  /** 之後 restoreGallery／discard 用的代號 */
  token: string;
  /** lifesync-data.json 的內容（還沒 JSON.parse） */
  dataJson: string;
  /** 沒有 manifest 的舊資料夾備份是 null */
  manifest: BackupManifest | null;
  /** 能還原的圖片張數 */
  imageCount: number;
  /** 圖片合計幾個位元組 */
  totalBytes: number;
  problems: BackupReadProblems;
}

export type FullBackupOpenResult = ({ ok: true } & OpenedFullBackup) | FullBackupFailure;

/** 解圖庫的結果（新同步打開時一律不覆蓋，D17） */
export type GalleryRestoreResult =
  | {
      ok: true;
      /** 新加進圖庫的張數 */
      added: number;
      /** 本機已經有、內容相同，略過的張數 */
      skippedSame: number;
      /** 本機已經有同名、但內容不同的（保留本機的，列給用戶看） */
      conflicts: string[];
      /** 讀不出來或 SHA-256 不符、沒解出來的張數 */
      failed: number;
    }
  | FullBackupFailure;

/** 兩個平台各自提供的完整備份功能 */
export interface FullBackupPort {
  readonly platform: 'desktop' | 'phone';
  /**
   * 匯出：讓用戶選位置，寫出 zip（manifest、資料、圖庫每一張）。
   * dataJson 用 src/shared/backupZip.ts 的 backupDataJson(data) 產生（和資料夾備份逐字相同）。
   */
  exportZip(
    request: { dataJson: string; suggestedName: string; missingReferencedImages: number },
    onProgress?: (p: FullBackupProgress) => void,
  ): Promise<FullBackupExportResult>;
  /** 還原第一步：讓用戶選 zip，讀出資料並檢查（不改任何東西） */
  openZip(onProgress?: (p: FullBackupProgress) => void): Promise<FullBackupOpenResult>;
  /** 還原的圖庫部分（整份還原的第一步做完之後才叫，D17） */
  restoreGallery(token: string, onProgress?: (p: FullBackupProgress) => void): Promise<GalleryRestoreResult>;
  /** 不還原了（放掉 openZip 開著的檔案） */
  discard(token: string): Promise<void>;
  /** 取消正在做的匯出、讀取或解圖庫 */
  cancel(): Promise<void>;
}
