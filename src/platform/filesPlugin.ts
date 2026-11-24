// Android 的檔案外掛 LifeSyncFiles（android/app/src/main/java/com/lifesync/app/files/FilesPlugin.kt）的型別。
// 為什麼不用 @capacitor/filesystem：它寫檔不 fsync、也沒有「整個換掉」的原子寫入，斷電或 App 被殺時可能留下半個檔案
// （第 2 階段計畫 D2）。
// - root：'data' 是 App 的私有資料夾（filesDir：資料檔、備份、存檔點）；'identity' 是不會被系統備份的資料夾
//   （noBackupFilesDir：裝置身分檔），兩邊分開，備份、快照才不會帶到身分檔。
// - 路徑一律是相對路徑，最多 3 層，每層符合 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$，不能跑出 root。
// - 寫入、複製都是原子的（先寫 <檔名>.lsw-<n>.tmp、fsync、再改名），需要的資料夾會自動建立；
//   list 不會列出這種暫存檔。
// - 失敗時 Promise 會 reject，錯誤物件的 code 是 FilesErrorCode。
import { registerPlugin } from '@capacitor/core';

export type FilesRoot = 'data' | 'identity';

export type FilesErrorCode = 'NOT_FOUND' | 'ALREADY_EXISTS' | 'INVALID_PATH' | 'NO_SPACE' | 'IO_ERROR';

export interface FilesEntry {
  name: string;
  /** 位元組數 */
  size: number;
  /** 最後修改時間（毫秒） */
  modifiedMs: number;
}

export interface FilesPathRequest {
  root: FilesRoot;
  path: string;
}

export interface FilesMoveRequest {
  root: FilesRoot;
  from: string;
  to: string;
}

export interface LifeSyncFilesPlugin {
  /** 資料夾裡的一般檔案（不含子資料夾）；資料夾不存在時是 [] */
  list(options: { root: FilesRoot; dir: string }): Promise<{ entries: FilesEntry[] }>;
  /** 讀 UTF-8 文字；不存在時 NOT_FOUND */
  readText(options: FilesPathRequest): Promise<{ text: string }>;
  /** 讀二進位檔，回傳 base64；不存在時 NOT_FOUND */
  readBase64(options: FilesPathRequest): Promise<{ data: string }>;
  /** 原子寫入 UTF-8 文字（整個換掉，沒有就建立） */
  writeText(options: FilesPathRequest & { text: string }): Promise<void>;
  /** 原子寫入 base64 解開後的位元組 */
  writeBase64(options: FilesPathRequest & { data: string }): Promise<void>;
  /** 原子複製；來源不存在時 NOT_FOUND */
  copy(options: FilesMoveRequest): Promise<void>;
  /** 改名；目標已經存在時 ALREADY_EXISTS（絕不蓋掉），來源不存在時 NOT_FOUND */
  rename(options: FilesMoveRequest): Promise<void>;
  /** 刪除檔案；existed 是刪之前有沒有這個檔案 */
  delete(options: FilesPathRequest): Promise<{ existed: boolean }>;
}

/** 只在 Android App 裡能用；電腦版和瀏覽器呼叫會失敗（沒有網頁版實作） */
export const LifeSyncFiles = registerPlugin<LifeSyncFilesPlugin>('LifeSyncFiles');
