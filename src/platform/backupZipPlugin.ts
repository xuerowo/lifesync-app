// Android 的完整備份 zip 外掛（android/app/src/main/java/com/lifesync/app/backup/BackupZipPlugin.kt、BackupZip.kt）的型別。
// 手機版第 5 階段（第 5 階段計畫 D15～D18）；phoneFullBackup.ts（WP9）把它包成 FullBackupPort。
// - exportZip：系統的「建立文件」畫面讓用戶選位置，直接寫進那份文件（不先存暫存的 zip）；失敗或取消時盡力刪掉寫到一半的文件。
//   zip 照 D15：manifest.json、lifesync-data.json（都 DEFLATE）、gallery/<名稱>（STORED，filesDir/gallery 的每一張，依名稱排序）。
// - openZip：系統的「開啟文件」畫面讓用戶選 zip；從頭讀一遍，收下 manifest 和資料、檢查整個檔案（CRC、沒有被截斷、
//   資料的 SHA-256），什麼都不改。回傳 token 給 restoreGallery 用。
// - restoreGallery：用 token 再讀一遍，把圖片解進圖庫，絕不覆蓋（同內容略過、不同內容保留本機的並列進 conflicts，D17）。
// - 一次只做一件（第二件 BUSY）；cancel() 取消正在做的那一件（回 CANCELLED）。事件 progress。
// - token 只存在原生端的記憶體：App 被系統關掉重開後就沒了（NOT_OPEN，請用戶重選）。
// - 失敗時 Promise 會 reject，錯誤物件的 code 是 BackupZipErrorCode。
import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import type { BackupManifest } from '../shared/backupZip.ts';
import type { BackupReadProblems, FullBackupErrorCode, FullBackupProgress } from './fullBackupTypes.ts';

export type BackupZipErrorCode =
  /** 和 FullBackupErrorCode 相同的那些（NEW_SYNC_DISABLED 只有電腦版會回） */
  | Exclude<FullBackupErrorCode, 'NEW_SYNC_DISABLED'>
  /** 參數不對（dataJson 不是字串、suggestedName 不能當檔名、missingReferencedImages 不是 0 以上的整數） */
  | 'INVALID_ARGUMENT'
  /** 已經有一件匯出／讀取／解圖庫在做 */
  | 'BUSY'
  /** token 不是開著的備份（已經 discard，或 App 被系統關掉重開過） */
  | 'NOT_OPEN';

export interface BackupZipExportRequest {
  /** src/shared/backupZip.ts 的 backupDataJson(data)（和資料夾備份逐字相同）；UTF-8 最多 64 MB */
  dataJson: string;
  /** 存檔畫面預先填的檔名（backupZipFileName(new Date())）；用戶可以改 */
  suggestedName: string;
  /** 資料用到、但這台沒有的圖片張數（寫進 manifest，D18）；預設 0 */
  missingReferencedImages?: number;
}

export interface BackupZipExportResult {
  /** 實際存成的檔名（用戶可能改過；問不到時是 suggestedName） */
  fileName: string;
  imageCount: number;
  /** zip 的大小 */
  totalBytes: number;
  missingReferencedImages: number;
  /** 圖庫裡有、但沒放進去的檔案：名稱不安全、結尾是點或空白（第 5 階段計畫修訂 C3）、超過 256 MB */
  skippedImages: number;
}

export interface BackupZipOpenResult {
  token: string;
  /** lifesync-data.json 的內容（還沒 JSON.parse；照原樣，開頭若有 BOM 也留著） */
  dataJson: string;
  /** 沒有 manifest 的舊資料夾備份是 null */
  manifest: BackupManifest | null;
  /** 能還原的圖片張數 */
  imageCount: number;
  /** 能還原的圖片合計幾個位元組 */
  totalBytes: number;
  problems: BackupReadProblems;
}

export interface BackupZipRestoreResult {
  added: number;
  skippedSame: number;
  conflicts: string[];
  failed: number;
}

export interface LifeSyncBackupPlugin {
  exportZip(options: BackupZipExportRequest): Promise<BackupZipExportResult>;
  openZip(): Promise<BackupZipOpenResult>;
  restoreGallery(options: { token: string }): Promise<BackupZipRestoreResult>;
  /** 放掉 token（不認得的 token 也算成功） */
  discard(options: { token: string }): Promise<void>;
  /** cancelled：當時有沒有正在做的事 */
  cancel(): Promise<{ cancelled: boolean }>;
  /** 進度：最多每 150 毫秒一次，全部做完那一次一定送 */
  addListener(eventName: 'progress', listener: (progress: FullBackupProgress) => void): Promise<PluginListenerHandle>;
}

/** 只在 Android App 裡能用；電腦版和瀏覽器呼叫會失敗（沒有網頁版實作） */
export const LifeSyncBackup = registerPlugin<LifeSyncBackupPlugin>('LifeSyncBackup');

const BACKUP_ZIP_ERROR_CODES: ReadonlySet<string> = new Set<BackupZipErrorCode>([
  'CANCELLED',
  'NOT_BACKUP',
  'TOO_NEW',
  'CORRUPT',
  'TOO_LARGE',
  'NOT_UTF8',
  'NO_SPACE',
  'FILE_ERROR',
  'UNKNOWN',
  'INVALID_ARGUMENT',
  'BUSY',
  'NOT_OPEN',
]);

/** 外掛 reject 的錯誤代號（不是這個外掛的錯誤時是 undefined） */
export function backupZipErrorCode(error: unknown): BackupZipErrorCode | undefined {
  const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && BACKUP_ZIP_ERROR_CODES.has(code) ? (code as BackupZipErrorCode) : undefined;
}
