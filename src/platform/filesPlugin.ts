// Android 的耐久檔案外掛（android/app/src/main/java/com/lifesync/app/files/FilesPlugin.kt、DurableFiles.kt）的型別。
// 為什麼要自己的外掛：@capacitor/filesystem 的改名不是原子的（手機版第 0 階段結果第 1 部分問題 1），
// 存檔、備份、同步身分都要「任何時候讀到的都是完整的舊檔或完整的新檔」（第 2 階段計畫 D2、WP2）。
// - 寫入：先寫同一個資料夾的 `<名稱>.lsw-<n>.tmp`、寫到磁碟、關檔，再改成正式檔名（原子地取代），最後盡力把資料夾也寫到磁碟。
//   copy 也一樣，所以目的地不會出現半截的檔案。rename 絕不覆蓋（目的地有檔案就 ALREADY_EXISTS）。
// - 兩個根資料夾：'data' = App 的 filesDir（存檔 lifesync-data.json、backups/、sync-savepoints/；
//   和 @capacitor/filesystem 的 Directory.Data 是同一個資料夾，第 0 階段的資料不用搬）；
//   'identity' = noBackupFilesDir（同步身分 lifesync-sync-device.json；分開放，任何備份都帶不走它）。
//   'identity' 的 `secure/` 保留給雲端設定的安全儲存區，這個外掛碰不到（INVALID_PATH）。
// - 路徑規則見 isValidFilesPath；資料夾在寫入時自動建立。
// - 所有呼叫在原生端同一條執行緒依序執行（先送的先做完）。
// - 失敗時 Promise 會 reject，錯誤物件的 code 是 FilesErrorCode。
import { registerPlugin } from '@capacitor/core';

export type FilesRoot = 'data' | 'identity';

export type FilesErrorCode =
  /** 檔案不存在（讀、copy／rename 的來源） */
  | 'NOT_FOUND'
  /** rename 的目的地已經有檔案 */
  | 'ALREADY_EXISTS'
  /** 路徑不合規定（見 isValidFilesPath） */
  | 'INVALID_PATH'
  /** 路徑以外的參數不對：不認得的 root、text／data 不是字串、base64 格式錯 */
  | 'INVALID_ARGUMENT'
  /** 手機空間不夠，沒寫成（原本的檔案不受影響） */
  | 'NO_SPACE'
  /** 其他讀寫錯誤：包括該是檔案的地方是資料夾（或反過來）、檔案大到記憶體放不下 */
  | 'IO_ERROR';

/** list 的一筆：只有一般檔案（不含子資料夾和外掛自己的暫存檔） */
export interface FilesEntry {
  name: string;
  /** 位元組數 */
  size: number;
  /** 最後修改時間（毫秒） */
  modifiedMs: number;
}

export interface FilesPathRequest {
  root: FilesRoot;
  /** 相對路徑，用 / 分隔，例如 `backups/lifesync-data.2026-11-25.json` */
  path: string;
}

export interface FilesWriteTextRequest extends FilesPathRequest {
  /** 文字（UTF-8；開頭的 \uFEFF 會寫成 BOM） */
  text: string;
}

export interface FilesWriteBase64Request extends FilesPathRequest {
  /** 標準 base64（要補 =、不能有空白換行） */
  data: string;
}

export interface FilesMoveRequest {
  root: FilesRoot;
  from: string;
  to: string;
}

export interface LifeSyncFilesPlugin {
  /** 資料夾裡的一般檔案，依名稱排序；資料夾不存在時是空的。dir 省略或 '' = 根資料夾本身 */
  list(options: { root: FilesRoot; dir?: string }): Promise<{ entries: FilesEntry[] }>;
  /** UTF-8 文字；開頭的 BOM 照原樣保留成 \uFEFF（要不要去掉由呼叫端決定） */
  readText(options: FilesPathRequest): Promise<{ text: string }>;
  /** 標準 base64（有補 =、不換行） */
  readBase64(options: FilesPathRequest): Promise<{ data: string }>;
  /** 原子地寫入（取代原本的檔案） */
  writeText(options: FilesWriteTextRequest): Promise<void>;
  writeBase64(options: FilesWriteBase64Request): Promise<void>;
  /** 原子地複製；目的地已經有檔案時取代它 */
  copy(options: FilesMoveRequest): Promise<void>;
  /** 改名（可以換資料夾）；目的地已經有檔案就 ALREADY_EXISTS，絕不覆蓋 */
  rename(options: FilesMoveRequest): Promise<void>;
  /** 刪除檔案；existed = 原本有沒有這個檔案 */
  delete(options: FilesPathRequest): Promise<{ existed: boolean }>;
}

/** 只在 Android App 裡能用；電腦版和瀏覽器呼叫會失敗（沒有網頁版實作） */
export const LifeSyncFiles = registerPlugin<LifeSyncFilesPlugin>('LifeSyncFiles');

// ---------------------------------------------------------------------------
// 和 DurableFiles.kt 相同的路徑規則（給畫面端的假外掛、測試、事先檢查用；tests/filesPlugin.test.ts 確認兩邊一致）
// ---------------------------------------------------------------------------

/** 路徑最多幾段 */
export const FILES_MAX_SEGMENTS = 3;
/** 每一段：英數字開頭，之後英數字、.、_、-，最長 128 字 */
export const FILES_PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** 外掛自己的暫存檔名（list 看不到、外掛載入時刪掉、不能當成路徑用） */
export const FILES_TEMP_NAME = /^.+\.lsw-[0-9]+\.tmp$/;
/** 各根資料夾保留給別的程式的第一層名稱 */
export const FILES_RESERVED_TOP_LEVEL: Record<FilesRoot, readonly string[]> = { data: [], identity: ['secure'] };

/**
 * 路徑合不合外掛的規定：用 / 分隔、1～3 段、每段符合 FILES_PATH_SEGMENT、不是 . 或 ..、不是暫存檔名、第一段不是保留名稱。
 * （原生端另外確認解析掉符號連結後仍在根資料夾裡。）
 * @param allowRoot '' 代表根資料夾本身（只有 list 可以）
 */
export function isValidFilesPath(root: FilesRoot, path: string, allowRoot = false): boolean {
  if (path === '') return allowRoot;
  const segments = path.split('/');
  if (segments.length > FILES_MAX_SEGMENTS) return false;
  if (segments.some((s) => s === '.' || s === '..' || !FILES_PATH_SEGMENT.test(s) || FILES_TEMP_NAME.test(s))) return false;
  return !FILES_RESERVED_TOP_LEVEL[root].includes(segments[0]);
}

const FILES_ERROR_CODES: ReadonlySet<string> = new Set<FilesErrorCode>([
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'INVALID_PATH',
  'INVALID_ARGUMENT',
  'NO_SPACE',
  'IO_ERROR',
]);

/** 外掛 reject 的錯誤代號（不是這個外掛的錯誤時是 undefined） */
export function filesErrorCode(error: unknown): FilesErrorCode | undefined {
  const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && FILES_ERROR_CODES.has(code) ? (code as FilesErrorCode) : undefined;
}

