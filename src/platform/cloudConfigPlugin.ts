// Android 的雲端設定外掛（android/app/src/main/java/com/lifesync/app/secure/CloudConfigPlugin.kt）的型別。
// 第 2 階段計畫 D6、D7：
// - 測試版（dev，mode 'test'）：只有建置時內建的測試用雲端設定（電腦上的模擬雲端、公開的假帳密、隨機的測試用主密碼；
//   和電腦沙盒共用系統暫存資料夾的 lifesync-sync-test\config.json）。不能存自己的設定（NOT_AVAILABLE）。
//   模擬器上網址的 127.0.0.1／localhost 已換成 10.0.2.2；真機保持 127.0.0.1（要 adb reverse tcp:8765 tcp:8765）。
//   建置時沒帶到設定 → getTestConfig 回 NOT_CONFIGURED：請用 npm run android:apk 重新建置。
// - 正式版（prod，mode 'user'）：用戶自己填的設定，用 Android Keystore 的金鑰（AES-256-GCM）加密存在
//   noBackupFilesDir/secure/cloud.json。讀不出來（金鑰失效、檔案損壞）時 status 是 'unreadable'，請用戶重新輸入。
//   正式版的 debug 版（allowUserHosts false）一樣能存，但 WebDav 外掛只准連本機測試伺服器。
// - 失敗時 Promise 會 reject，錯誤物件的 code 是 CloudConfigErrorCode。
import { registerPlugin } from '@capacitor/core';

export type CloudConfigErrorCode =
  /** 這個版本不提供這個功能：測試版不能用自己填的設定，正式版沒有內建測試設定 */
  | 'NOT_AVAILABLE'
  /** 測試版建置時沒有帶到測試用雲端設定（或設定不合格）：用 npm run android:apk 重新建置 */
  | 'NOT_CONFIGURED'
  /** setUserConfig 的參數不對：欄位不是字串、網址不是 http(s)、網址帶帳密或前後有空白、主密碼是空的、太長 */
  | 'INVALID_ARGUMENT'
  /** Android Keystore 建立金鑰或加密失敗 */
  | 'KEYSTORE_ERROR'
  /** 手機空間不夠，沒存成（原本的設定不受影響） */
  | 'NO_SPACE'
  /** 其他讀寫錯誤 */
  | 'IO_ERROR';

/** 雲端設定（和 src/shared/newSyncIpc.ts 的 SyncTestConfig 同樣四個欄位） */
export interface CloudConfig {
  /** WebDAV 網址，例如 https://app.koofr.net/dav/Koofr */
  url: string;
  username: string;
  /** 雲端的應用程式密碼 */
  password: string;
  /** 主密碼（加密同步資料用） */
  masterPassword: string;
}

export interface CloudConfigInfo {
  /** 'test' = 測試版（dev），只用內建的測試用雲端設定；'user' = 正式版（prod），用用戶自己填的 */
  mode: 'test' | 'user';
  /** BuildConfig.ALLOW_USER_CLOUD_HOSTS：只有正式版的 release 是 true；false 時 WebDav 外掛只准連本機測試伺服器 */
  allowUserHosts: boolean;
  /** 測試版而且建置時有帶到合格的測試用雲端設定（getTestConfig 會成功） */
  testConfigPresent: boolean;
  /** 在 Android 模擬器上執行 */
  isEmulator: boolean;
}

/**
 * 'unreadable' 的 reason（只給記錄、除錯用，不要顯示給用戶看）：
 * format（不是這個格式）、version（版本不認得）、auth（被改過或金鑰不對）、keyInvalid（金鑰失效）、crypto（其他加密錯誤）、
 * keyMissing（有設定檔但金鑰不見了）、keystore（讀金鑰失敗）、io（讀檔失敗）
 */
export type UserConfigUnreadableReason = 'format' | 'version' | 'auth' | 'keyInvalid' | 'crypto' | 'keyMissing' | 'keystore' | 'io';

export type UserConfigResult =
  | { status: 'ok'; config: CloudConfig }
  /** 還沒設定過（或已清除） */
  | { status: 'missing' }
  /** 有設定檔但讀不出來；請用戶重新輸入，setUserConfig 會覆蓋它 */
  | { status: 'unreadable'; reason: UserConfigUnreadableReason };

export interface LifeSyncCloudConfigPlugin {
  getInfo(): Promise<CloudConfigInfo>;
  /** 只有測試版：內建的測試用雲端設定（網址已依模擬器／真機改好）。正式版 NOT_AVAILABLE；沒帶到設定 NOT_CONFIGURED */
  getTestConfig(): Promise<CloudConfig>;
  /** 只有正式版（測試版 NOT_AVAILABLE） */
  getUserConfig(): Promise<UserConfigResult>;
  /** 只有正式版：加密後存起來，取代原本的（包括讀不出來的舊檔） */
  setUserConfig(config: CloudConfig): Promise<void>;
  /** 只有正式版：刪掉設定檔和金鑰（之後 getUserConfig 是 'missing'） */
  clearUserConfig(): Promise<void>;
}

/** 只在 Android App 裡能用；電腦版和瀏覽器呼叫會失敗（沒有網頁版實作） */
export const LifeSyncCloudConfig = registerPlugin<LifeSyncCloudConfigPlugin>('LifeSyncCloudConfig');

const CLOUD_CONFIG_ERROR_CODES: ReadonlySet<string> = new Set<CloudConfigErrorCode>([
  'NOT_AVAILABLE',
  'NOT_CONFIGURED',
  'INVALID_ARGUMENT',
  'KEYSTORE_ERROR',
  'NO_SPACE',
  'IO_ERROR',
]);

/** 外掛 reject 的錯誤代號（不是這個外掛的錯誤時是 undefined） */
export function cloudConfigErrorCode(error: unknown): CloudConfigErrorCode | undefined {
  const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && CLOUD_CONFIG_ERROR_CODES.has(code) ? (code as CloudConfigErrorCode) : undefined;
}
