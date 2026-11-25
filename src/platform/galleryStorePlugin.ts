// Android 的手機圖庫外掛（android/app/src/main/java/com/lifesync/app/gallery/GalleryStorePlugin.kt）的型別。
// 手機版第 5 階段（第 5 階段計畫 D9、D12、D13）。
// - 圖庫資料夾是 App 的 filesDir/gallery；GalleryCrypto、WebDav 外掛用 { directory: 'DATA', path: 'gallery/<檔名>' } 讀寫同一個地方，
//   圖片內容不經過畫面。
// - 圖庫檔名的規則和 src/shared/galleryNames.ts 完全一樣（Kotlin 的 GalleryNames.kt，tests/galleryNamesKotlinParity.test.ts 比對）。
// - 顯示：uriFor 給 file:// 網址（# % ? 空白中文都已編碼），畫面用 Capacitor.convertFileSrc(uri) 換成 WebView 載得到的網址。
// - 加圖片：pickImages 開系統的相片挑選器（不用儲存空間權限），每張串流寫進圖庫、邊寫邊算 SHA-256，
//   存成 '<原檔名>-<雜湊前 16 碼>.<副檔名>'；HEIC／HEIF／AVIF 轉成 JPEG（Android 9 以上）。一張最多 32 MB。
// - 同步用的暫存檔（WP9 加密上傳、下載時的 .e2ee）放在 { directory: 'CACHE', path: 'gallery-sync/<名稱>' }，用完 discardTemp。
// - 失敗時 Promise 會 reject，錯誤物件的 code 是 GalleryStoreErrorCode；匯入時每一張的錯誤放在結果裡，不 reject。
import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export type GalleryStoreErrorCode =
  /** 參數不對（缺少、型別錯、discardTemp 的路徑不是規定的暫存檔位置） */
  | 'INVALID_ARGUMENT'
  /** 圖庫檔名不安全（isSafeGalleryName）或是暫存檔名 */
  | 'UNSAFE_NAME'
  /** 圖庫裡沒有這張（hash） */
  | 'NOT_FOUND'
  /** 超過 32 MB（原始檔或轉好的 JPEG），或轉檔時記憶體不夠 */
  | 'TOO_LARGE'
  /** 不是認得的圖片格式（例如 SVG、影片、壞掉的檔案） */
  | 'UNSUPPORTED_TYPE'
  /** HEIC／HEIF／AVIF 要 Android 9 以上才能轉成 JPEG */
  | 'CONVERT_UNSUPPORTED'
  /** 轉成 JPEG 失敗（檔案壞了，或這台手機解不開，例如 Android 12 以前的 AVIF） */
  | 'CONVERT_FAILED'
  /** 圖庫裡已經有同名但大小不同的檔案（不覆蓋，這張沒加進去） */
  | 'NAME_CONFLICT'
  /** 讀不到相簿給的圖片（權限過期、檔案被刪、雲端相簿下載失敗） */
  | 'READ_FAILED'
  /** 手機空間不夠 */
  | 'NO_SPACE'
  /** 其他讀寫手機檔案的錯誤 */
  | 'FILE_ERROR'
  /** 選圖片的畫面已經開著 */
  | 'BUSY'
  /** 這個版本或這台手機不能用（正式版呼叫 importFromCache、沒有畫面可以開挑選器） */
  | 'NOT_AVAILABLE'
  | 'UNKNOWN';

/** 一次最多選幾張（和 GalleryStorePlugin.kt 的 MAX_PICK 相同） */
export const GALLERY_PICK_MAX = 50;
/** 一張最多幾個位元組（和 GalleryImport.kt 的 MAX_IMPORT_BYTES 相同） */
export const GALLERY_IMPORT_MAX_BYTES = 32 * 1024 * 1024;
/** filesDir 底下的圖庫資料夾（和 GalleryStore.kt 的 GALLERY_DIR 相同） */
export const GALLERY_DATA_DIR = 'gallery';
/** cacheDir 底下同步用的暫存區（和 GalleryStore.kt 的 SCRATCH_DIR 相同） */
export const GALLERY_SCRATCH_DIR = 'gallery-sync';

/** 圖庫裡的一個檔案 */
export interface GalleryStoreFile {
  /** 圖庫檔名 */
  name: string;
  /** 位元組數 */
  size: number;
  /** 最後修改時間（毫秒） */
  modifiedMs: number;
}

/** 認出來的原始格式（HEIC、HEIF、AVIF 會轉成 JPEG） */
export type GalleryImageType = 'JPEG' | 'PNG' | 'GIF' | 'WEBP' | 'BMP' | 'HEIC' | 'HEIF' | 'AVIF';

export interface GalleryImportSuccess {
  ok: true;
  /** 圖庫檔名（資料裡存 galleryRef(name)，也就是 'gallery\<name>'） */
  name: string;
  size: number;
  /** 相簿給的顯示名稱；沒有時 null */
  sourceName: string | null;
  type: GalleryImageType;
  /** 有沒有轉成 JPEG */
  converted: boolean;
  /** 圖庫本來就有同一張（同名同大小），沒有寫新檔 */
  reused: boolean;
}

export interface GalleryImportFailure {
  ok: false;
  code: GalleryStoreErrorCode;
  message: string;
  sourceName: string | null;
}

export type GalleryImportItem = GalleryImportSuccess | GalleryImportFailure;

export interface GalleryImportResult {
  /** 用戶沒選就關掉挑選器（items 是空的） */
  cancelled: boolean;
  /** 照選的順序，每張一筆 */
  items: GalleryImportItem[];
}

/** 目前的網路和空間（D9「下載全部圖片」用） */
export interface GalleryEnvironment {
  /** 有網路而且系統確認過連得到網際網路（VALIDATED） */
  connected: boolean;
  /** 連上了而且不計流量（NOT_METERED，或 Android 11 起的 TEMPORARILY_NOT_METERED） */
  unmetered: boolean;
  transport: 'wifi' | 'cellular' | 'ethernet' | 'vpn' | 'other' | 'none';
  /** filesDir 所在空間還剩幾個位元組（StatFs） */
  freeBytes: number;
}

/** 同步用的暫存檔位置（和 GalleryCrypto、WebDav 外掛的 { path, directory } 同一種寫法） */
export type GalleryTempFile =
  /** 圖庫資料夾裡的暫存檔：'gallery/<暫存檔名>'（只准暫存檔名，刪不到真正的圖片） */
  | { directory: 'DATA'; path: string }
  /** 同步暫存區：'gallery-sync/<一段名稱>' */
  | { directory: 'CACHE'; path: string };

export interface LifeSyncGalleryPlugin {
  /** 圖庫裡的檔案（不含暫存檔、名稱不能同步的檔案），依名稱排序；skipped = 名稱不能同步、沒列出的張數 */
  list(): Promise<{ files: GalleryStoreFile[]; skipped: number }>;
  /** 顯示用：uri 一律有（檔案不存在也算得出來）；不存在時 exists false、size 和 modifiedMs 是 null */
  uriFor(options: { name: string }): Promise<{ exists: boolean; size: number | null; modifiedMs: number | null; uri: string }>;
  /** 一張的 SHA-256（64 碼小寫十六進位，串流算）和大小 */
  hash(options: { name: string }): Promise<{ sha256: string; size: number }>;
  /** 開相片挑選器選圖片（max 1～50，預設 50）並加進圖庫 */
  pickImages(options?: { max?: number }): Promise<GalleryImportResult>;
  /** 只有測試版：把 App cacheDir 裡的檔案（相對路徑）加進圖庫，給自動化測試用；正式版 NOT_AVAILABLE */
  importFromCache(options: { paths: string[] }): Promise<GalleryImportResult>;
  environment(): Promise<GalleryEnvironment>;
  /** 刪掉一個同步用的暫存檔；existed = 原本有沒有 */
  discardTemp(options: GalleryTempFile): Promise<{ existed: boolean }>;
  /** 刪掉比 olderThanMs（預設 10 分鐘）舊的暫存檔（正在匯入的除外）；外掛載入時也會自動做一次 */
  cleanTemps(options?: { olderThanMs?: number }): Promise<{ deleted: number }>;
  /** 匯入時每做完一張送一次 */
  addListener(eventName: 'importProgress', listener: (event: { done: number; total: number }) => void): Promise<PluginListenerHandle>;
}

/** 只在 Android App 裡能用；電腦版和瀏覽器呼叫會失敗（沒有網頁版實作）。WP9 才在 MainActivity.java 登記。 */
export const LifeSyncGallery = registerPlugin<LifeSyncGalleryPlugin>('LifeSyncGallery');

const GALLERY_STORE_ERROR_CODES: ReadonlySet<string> = new Set<GalleryStoreErrorCode>([
  'INVALID_ARGUMENT',
  'UNSAFE_NAME',
  'NOT_FOUND',
  'TOO_LARGE',
  'UNSUPPORTED_TYPE',
  'CONVERT_UNSUPPORTED',
  'CONVERT_FAILED',
  'NAME_CONFLICT',
  'READ_FAILED',
  'NO_SPACE',
  'FILE_ERROR',
  'BUSY',
  'NOT_AVAILABLE',
  'UNKNOWN',
]);

/** 外掛 reject 的錯誤代號（不是這個外掛的錯誤時是 undefined） */
export function galleryStoreErrorCode(error: unknown): GalleryStoreErrorCode | undefined {
  const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && GALLERY_STORE_ERROR_CODES.has(code) ? (code as GalleryStoreErrorCode) : undefined;
}
