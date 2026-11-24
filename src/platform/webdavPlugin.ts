// Android 的 WebDAV 外掛（android/app/src/main/java/com/lifesync/app/webdav/WebDavPlugin.kt）的型別。
// 為什麼要原生外掛：Capacitor 內建的連線送不出 PROPFIND、MKCOL、COPY、MOVE，畫面直接 fetch 又會被雲端的 CORS 擋下
// （手機同步設計第 8 節）。
// - 每次呼叫都帶完整網址和帳號密碼（之後的階段改由安全儲存區提供）。
// - 測試版（dev、prod 的 debug 版）只准連本機測試伺服器，其他主機回 HOST_NOT_ALLOWED，請求不會送出。
// - 大檔案用 App 私有資料夾裡的檔案路徑傳（path + directory），不轉成 base64 經過畫面。
// - 失敗時 Promise 會 reject，錯誤物件的 code 是 WebDavErrorCode，data 有 status、serverDate、serverTime（有收到回應時）。
import { registerPlugin } from '@capacitor/core';

export type WebDavErrorCode =
  | 'INVALID_ARGUMENT'
  | 'HOST_NOT_ALLOWED'
  | 'CLEARTEXT_NOT_ALLOWED'
  | 'AUTH_FAILED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'CONFLICT'
  | 'PRECONDITION_FAILED'
  | 'LOCKED'
  | 'UNSUPPORTED_METHOD'
  | 'TOO_LARGE'
  | 'INSUFFICIENT_STORAGE'
  | 'RATE_LIMITED'
  | 'REDIRECT'
  | 'PARTIAL_FAILURE'
  | 'HTTP_ERROR'
  | 'SERVER_ERROR'
  | 'BAD_RESPONSE'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'TLS_ERROR'
  | 'FILE_ERROR'
  | 'UNKNOWN';

/** 每個成功的回應都有 */
export interface WebDavMeta {
  /** HTTP 狀態碼 */
  status: number;
  /** 伺服器回應的 Date 標頭原文（用來比對手機時間準不準）；伺服器沒給時是 null */
  serverDate: string | null;
  /** 同一個時間的毫秒數 */
  serverTime: number | null;
}

/** reject 時錯誤物件的 data */
export interface WebDavErrorData {
  status: number | null;
  serverDate: string | null;
  serverTime: number | null;
}

export interface WebDavRequest {
  /** 完整網址，例如 http://10.0.2.2:8765/lifesync-sync/；不能帶帳號密碼 */
  url: string;
  username?: string;
  password?: string;
}

/** App 私有資料夾裡的檔案：DATA = @capacitor/filesystem 的 Directory.Data，CACHE = Directory.Cache */
export interface WebDavLocalFile {
  /** 相對於 directory 的路徑；不能跑出那個資料夾 */
  path: string;
  directory?: 'DATA' | 'CACHE';
}

export interface WebDavEntry {
  /** 檔名或資料夾名稱（已解碼） */
  name: string;
  /** 完整網址（已編碼，可以直接拿去做下一個請求） */
  url: string;
  isDir: boolean;
  /** 位元組數；資料夾或伺服器沒給時是 null */
  size: number | null;
  /** 最後修改時間（毫秒） */
  lastModified: number | null;
  /** ETag 原樣（含引號） */
  etag: string | null;
  contentType: string | null;
}

export interface WebDavCopyMoveRequest extends WebDavRequest {
  /** 目的地完整網址；必須和 url 在同一台伺服器 */
  destination: string;
  /** 目的地已經有檔案時要不要蓋掉；預設 false（目的地存在就回 PRECONDITION_FAILED） */
  overwrite?: boolean;
}

export interface WebDavPlugin {
  /** 資料夾裡的項目（PROPFIND Depth 1，不含資料夾本身） */
  list(options: WebDavRequest): Promise<WebDavMeta & { items: WebDavEntry[] }>;
  /** 單一項目的資訊（PROPFIND Depth 0）；不存在時 NOT_FOUND */
  stat(options: WebDavRequest): Promise<WebDavMeta & { item: WebDavEntry }>;
  /** 建資料夾；已存在 ALREADY_EXISTS，上層不存在 CONFLICT */
  mkcol(options: WebDavRequest): Promise<WebDavMeta>;
  /** 下載小檔案；utf8（預設）或 base64（二進位檔，例如加密過的資料檔）；超過 maxBytes（預設 8 MB）回 TOO_LARGE */
  getText(
    options: WebDavRequest & { encoding?: 'utf8' | 'base64'; maxBytes?: number },
  ): Promise<WebDavMeta & { data: string; size: number; etag: string | null; lastModified: number | null }>;
  /** 下載到檔案（先寫 <檔名>.part，完整收到才換成正式檔名） */
  getToFile(
    options: WebDavRequest & WebDavLocalFile,
  ): Promise<WebDavMeta & { bytes: number; etag: string | null; lastModified: number | null }>;
  /** 上傳文字或 base64 的小檔案（取代既有檔案） */
  putText(
    options: WebDavRequest & { data: string; encoding?: 'utf8' | 'base64'; contentType?: string },
  ): Promise<WebDavMeta & { bytes: number }>;
  /** 從檔案上傳（取代既有檔案） */
  putFromFile(options: WebDavRequest & WebDavLocalFile & { contentType?: string }): Promise<WebDavMeta & { bytes: number }>;
  /** 伺服器端複製；不支援時 UNSUPPORTED_METHOD */
  copy(options: WebDavCopyMoveRequest): Promise<WebDavMeta>;
  /** 伺服器端搬移／改名；不支援時 UNSUPPORTED_METHOD */
  move(options: WebDavCopyMoveRequest): Promise<WebDavMeta>;
  /** 刪除檔案或資料夾；不存在時 NOT_FOUND */
  delete(options: WebDavRequest): Promise<WebDavMeta>;
}

/** 只在 Android App 裡能用；電腦版和瀏覽器呼叫會失敗（沒有網頁版實作） */
export const WebDav = registerPlugin<WebDavPlugin>('WebDav');
