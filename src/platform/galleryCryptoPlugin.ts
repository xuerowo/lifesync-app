// Android 的圖庫加解密外掛（android/app/src/main/java/com/lifesync/app/gallery/GalleryCryptoPlugin.kt）的型別。
// 為什麼放在原生：幾百 MB 的圖片如果在畫面用 WebCrypto 處理，要經過 base64 在外掛和畫面之間來回（手機同步設計第 8 節）。
// - 檔案格式和電腦版 electron/galleryCrypto.ts 完全相同：[salt 16][iv 12][密文][驗證碼 16]，
//   PBKDF2-HMAC-SHA256 十萬次（密碼用 UTF-8）+ AES-256-GCM；互通由 tests/galleryCryptoAndroid.test.ts 和 Android 的單元測試把關。
// - 檔案對檔案，都在 App 的私有資料夾裡（path + directory），內容不經過畫面。
// - 輸出先寫暫存檔、寫到磁碟後才改成正式檔名；失敗時（包括主密碼錯誤）目的地不會出現半截的檔案。
// - 每張圖都要算一次 PBKDF2（每張有自己的 salt），可以同時送好幾張，外掛最多 4 張一起算。
// - 失敗時 Promise 會 reject，錯誤物件的 code 是 GalleryCryptoErrorCode。
import { registerPlugin } from '@capacitor/core';

export type GalleryCryptoErrorCode =
  /** 參數不對（缺少、路徑跑出 App 的資料夾、來源和目的地是同一個檔案、密碼是空的） */
  | 'INVALID_ARGUMENT'
  /** 來源檔案不存在 */
  | 'NOT_FOUND'
  /** 目的地已經有檔案，而且沒有指定 overwrite */
  | 'ALREADY_EXISTS'
  /** 不是這個格式的加密檔（太短） */
  | 'BAD_FORMAT'
  /** 解不開：主密碼錯誤，或檔案被改過、損壞（分不出是哪一種） */
  | 'DECRYPT_FAILED'
  /** 檔案太大，這台手機一次放不進記憶體（上限約是 App 記憶體上限的 1/4；模擬器是 48 MB） */
  | 'TOO_LARGE'
  /** 讀寫手機上的檔案失敗 */
  | 'FILE_ERROR'
  | 'UNKNOWN';

/** App 私有資料夾裡的檔案：DATA = @capacitor/filesystem 的 Directory.Data（預設），CACHE = Directory.Cache */
export interface GalleryCryptoFile {
  /** 相對於 directory 的路徑，用 / 分隔（例如 gallery/cat.jpg）；不能跑出那個資料夾 */
  path: string;
  directory?: 'DATA' | 'CACHE';
}

export interface GalleryCryptoRequest {
  source: GalleryCryptoFile;
  target: GalleryCryptoFile;
  /** 主密碼 */
  password: string;
  /** 目的地已經有檔案時要不要取代；預設 false（目的地存在就回 ALREADY_EXISTS） */
  overwrite?: boolean;
}

export interface GalleryCryptoResult {
  /** 寫出的檔案有幾個位元組 */
  bytes: number;
  /** 各步驟花的毫秒數（kdfMs 是 PBKDF2，通常佔大部分） */
  timings: { kdfMs: number; cipherMs: number; readMs: number; writeMs: number; totalMs: number };
}

export interface GalleryCryptoPlugin {
  /** 加密 source 寫到 target（每次用新的隨機 salt、iv） */
  encryptFile(options: GalleryCryptoRequest): Promise<GalleryCryptoResult>;
  /** 解密 source 寫到 target */
  decryptFile(options: GalleryCryptoRequest): Promise<GalleryCryptoResult>;
}

/** 只在 Android App 裡能用；電腦版和瀏覽器呼叫會失敗（沒有網頁版實作） */
export const GalleryCrypto = registerPlugin<GalleryCryptoPlugin>('GalleryCrypto');
