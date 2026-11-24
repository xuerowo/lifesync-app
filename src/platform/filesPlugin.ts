// Android 的檔案外掛（android/.../files/FilesPlugin.kt，plugin 名稱 LifeSyncFiles）的型別（第 2 階段計畫 D2、WP2）。
// 為什麼要自己的外掛：每次寫入都要完整（寫暫存檔 → fsync → 改名），@capacitor/filesystem 做不到。
// - root 'data' = App 的 filesDir（資料檔、備份、本機存檔點）；'identity' = noBackupFilesDir（裝置身分檔，
//   不跟備份、快照一起帶走，D3）。
// - 路徑一律相對於 root，最多 3 層，每層 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$，不准 . 和 ..；不合法時 INVALID_PATH。
// - 寫入一律完整（暫存檔 *.lsw-*.tmp → fsync → 改名，list 看不到暫存檔）；上層資料夾在寫入時自動建立。
// - rename 不會蓋掉既有的檔案（目的地存在時 ALREADY_EXISTS）；copy 也是完整的。
// - 失敗時 Promise 會 reject，錯誤物件的 code 是 FilesErrorCode。
// 手機版的程式（phoneIdentity.ts、phoneSavepoints.ts、phoneStorage.ts）一律把外掛當參數傳進去，測試給記憶體裡的假外掛。
import { registerPlugin } from '@capacitor/core';

export type FilesRoot = 'data' | 'identity';

export type FilesErrorCode = 'NOT_FOUND' | 'ALREADY_EXISTS' | 'INVALID_PATH' | 'NO_SPACE' | 'IO_ERROR';

/** 資料夾裡的一個檔案（只列一般檔案，不含資料夾和寫到一半的暫存檔） */
export interface FilesEntry {
  name: string;
  /** 位元組數 */
  size: number;
  /** 最後修改時間（毫秒） */
  modifiedMs: number;
}

export interface LifeSyncFilesPlugin {
  /** 資料夾裡的檔案；資料夾不存在時是空的 */
  list(options: { root: FilesRoot; dir: string }): Promise<{ entries: FilesEntry[] }>;
  /** 讀文字（UTF-8；開頭的 BOM 原樣保留）；不存在時 NOT_FOUND */
  readText(options: { root: FilesRoot; path: string }): Promise<{ text: string }>;
  /** 讀二進位檔（base64）；不存在時 NOT_FOUND */
  readBase64(options: { root: FilesRoot; path: string }): Promise<{ data: string }>;
  /** 完整寫入文字（取代既有的檔案） */
  writeText(options: { root: FilesRoot; path: string; text: string }): Promise<void>;
  /** 完整寫入二進位檔（base64；取代既有的檔案） */
  writeBase64(options: { root: FilesRoot; path: string; data: string }): Promise<void>;
  /** 完整複製（取代目的地） */
  copy(options: { root: FilesRoot; from: string; to: string }): Promise<void>;
  /** 改名；目的地已經存在時 ALREADY_EXISTS（不蓋掉） */
  rename(options: { root: FilesRoot; from: string; to: string }): Promise<void>;
  /** 刪除；existed：原本有沒有這個檔 */
  delete(options: { root: FilesRoot; path: string }): Promise<{ existed: boolean }>;
}

/** 只在 Android App 裡能用；電腦版和瀏覽器呼叫會失敗（沒有網頁版實作） */
export const LifeSyncFiles = registerPlugin<LifeSyncFilesPlugin>('LifeSyncFiles');
