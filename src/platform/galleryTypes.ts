// 圖庫同步的介面和狀態（手機版第 5 階段，第 5 階段計畫第 0、2 節、D1、D3、D7～D12）。
// 協調者（之後的 src/platform/gallerySync.ts）只認這裡的介面，不直接碰 Electron 或 Android：
// - 電腦：desktopGalleryPort.ts（經過主程序的 sync-gallery IPC，主程序加密＋上傳、下載＋解密，一次一張）
// - 手機：phoneGalleryPort.ts（GalleryCrypto 外掛加解密、WebDav 外掛 putFromFile／getToFile、LifeSyncGallery 外掛；
//   圖片內容不經過畫面）
// 雲端的列清單、MOVE、刪暫存檔照樣走 SyncTransport（src/platform/syncTransport.ts），只有圖片內容走這裡。

import type { SyncDavConnection, SyncDavErrorCode } from '../shared/syncDav.ts';
import type { SyncTransport } from './syncTransport.ts';

/** 圖庫裡的一個檔案 */
export interface GalleryLocalFile {
  /** 圖庫檔名（src/shared/galleryNames.ts 的 isSafeGalleryName） */
  name: string;
  /** 位元組數 */
  size: number;
}

/** 每次上傳、下載都帶的雲端連線資料（主程序和外掛不記住，D11） */
export interface GalleryCloudAccess {
  connection: SyncDavConnection;
  masterPassword: string;
}

/** 控制器給圖庫同步的雲端存取（D1：控制器加的 getCloudAccess()；沒連線設定或沒主密碼時是 null） */
export interface GalleryControllerAccess extends GalleryCloudAccess {
  transport: SyncTransport;
}

/** 圖庫這一層自己的錯誤代號（另外也會回 SyncDavErrorCode） */
export type GalleryLocalErrorCode =
  /** 電腦版新同步沒打開（主程序的 IPC 一律回這個） */
  | 'NEW_SYNC_DISABLED'
  /** 名稱不安全（isSafeGalleryName）或雲端路徑不是 /LifeSync/gallery/ 底下一層 */
  | 'UNSAFE_NAME'
  /** 本機圖庫沒有這張 */
  | 'NOT_FOUND_LOCAL'
  /** 下載時本機已經有同名的檔案（下載一律不覆蓋） */
  | 'ALREADY_EXISTS_LOCAL'
  /** 解不開（主密碼不同或檔案壞了） */
  | 'DECRYPT_FAILED'
  /** 太大，這台處理不了（手機記憶體上限） */
  | 'TOO_LARGE'
  /** 本機空間不夠 */
  | 'NO_SPACE'
  /** 本機讀寫失敗 */
  | 'FILE_ERROR';

export type GalleryErrorCode = GalleryLocalErrorCode | SyncDavErrorCode;

/** 失敗的結果（不丟錯，用回傳值表示，方便排隊時逐張記錄） */
export interface GalleryFailure {
  ok: false;
  code: GalleryErrorCode;
  message: string;
}

export type GalleryResult<T> = ({ ok: true } & T) | GalleryFailure;

/**
 * 兩個平台各自提供的本機圖庫操作（一次一張）。
 * 雲端路徑一律由協調者用 src/sync/cloudLayout.ts 的 galleryFilePath／galleryTempPath 算好再傳進來，
 * 實作端還要再檢查一次（只准 /LifeSync/gallery/ 底下一層）。
 */
export interface GalleryLocalPort {
  readonly platform: 'desktop' | 'phone';
  /** 圖庫裡的檔案（不含暫存檔和不安全的名稱） */
  list(): Promise<GalleryResult<{ files: GalleryLocalFile[] }>>;
  /** 一張的大小；沒有時 exists false */
  stat(name: string): Promise<GalleryResult<{ exists: boolean; size: number | null }>>;
  /** 一張的 SHA-256（64 碼小寫十六進位） */
  hash(name: string): Promise<GalleryResult<{ sha256: string }>>;
  /**
   * 把本機的 name 加密後 PUT 到 remotePath（通常是暫存檔 galleryTempPath）。
   * encryptedBytes 是上傳的位元組數（應該等於 encryptedSize(本機大小)）。
   */
  upload(request: { name: string; remotePath: string; access: GalleryCloudAccess }): Promise<GalleryResult<{ encryptedBytes: number }>>;
  /**
   * 從 remotePath 下載、解密，存成本機的 name（先寫暫存檔，最後用「已存在就失敗」的方式改名，絕不覆蓋）。
   * maxBytes：雲端檔超過這個大小就不下載（TOO_LARGE）。
   */
  download(request: {
    name: string;
    remotePath: string;
    access: GalleryCloudAccess;
    maxBytes?: number;
  }): Promise<GalleryResult<{ size: number }>>;
  /**
   * 網路和空間（手機的「下載全部圖片」、autoDownload 'unmetered' 用，D8、D9）。
   * 電腦不用提供：沒有這個方法時當成連得上、不計流量、空間不限。
   */
  environment?(): Promise<GalleryResult<GalleryEnvironment>>;
}

/** 這台現在的網路和空間（手機由 LifeSyncGallery 外掛的 environment 提供） */
export interface GalleryEnvironment {
  /** 有連上網路（Android 的 VALIDATED） */
  connected: boolean;
  /** 不計流量（Wi-Fi 等；Android 的 NOT_METERED 或 TEMPORARILY_NOT_METERED） */
  unmetered: boolean;
  /** 圖庫所在位置還剩幾個位元組；不知道時 null */
  freeBytes: number | null;
}

/** 圖庫同步現在在做什麼 */
export type GallerySyncState =
  /** 沒在做事 */
  | 'idle'
  /** 正在比對清單或上傳、下載 */
  | 'running'
  /** 上次失敗（網路、雲端忙），等一下會再試（D7 的 30 秒／2 分／10 分） */
  | 'backoff'
  /** 停了，要用戶處理（例如 AUTH_FAILED 帳號密碼不對） */
  | 'stopped'
  /** 不能用（沒連線設定、同步模式不是 active、手機暫停中） */
  | 'disabled';

/** 「下載全部圖片」（手機，只在不計流量的網路，D9） */
export interface GalleryDownloadAllStatus {
  state: 'idle' | 'running' | 'paused' | 'done' | 'refused';
  /** 還有幾張沒下載 */
  remaining: number;
  /** 還要下載大約幾個位元組（雲端的加密大小減掉 44 的合計） */
  remainingBytes: number;
  /** refused／paused 的原因：metered 用行動數據、noSpace 空間不夠、offline 沒網路、paused App 暫停 */
  reason: 'metered' | 'noSpace' | 'offline' | 'paused' | null;
}

/** 圖庫同步的狀態（plan 第 2 節第 7 步；畫面的圖庫卡片顯示這些） */
export interface GallerySyncStatus {
  state: GallerySyncState;
  /** 資料用到、這台有、雲端還沒有的張數（等著上傳） */
  pendingUploads: number;
  /** 資料用到、雲端有、這台還沒有的張數 */
  missingLocal: number;
  /** 資料用到、但這台和雲端都沒有的張數（等另一台同步） */
  missingEverywhere: number;
  /** 資料裡名稱不安全、不能同步的張數 */
  unsafe: number;
  /** 太大、這台開不了的張數 */
  tooLarge: number;
  /** 解不開的張數（主密碼不同或檔案壞了） */
  decryptFailed: number;
  /** 上次整輪做完的時間（毫秒）；還沒做過是 null */
  lastPassAt: number | null;
  /** 上次的錯誤；沒有是 null */
  lastError: { code: GalleryErrorCode; message: string } | null;
  /** 手機的「下載全部圖片」；電腦是 null */
  downloadAll: GalleryDownloadAllStatus | null;
}

/** 畫面要一張圖時的結果（D8、D12 的提示文字依這個決定） */
export type GalleryEnsureResult =
  | { ok: true; name: string }
  | {
      ok: false;
      /** offline 沒網路；notInCloud 雲端上還沒有；tooLarge 太大；decryptFailed 解不開；unsafe 名稱不安全；
       *  metered 只在 Wi-Fi 才自動下載（autoDownload 'unmetered'）；disabled 圖庫同步沒開；error 其他錯誤 */
      reason: 'offline' | 'notInCloud' | 'tooLarge' | 'decryptFailed' | 'unsafe' | 'metered' | 'disabled' | 'error';
      message: string;
    };

/** 圖庫同步協調者對畫面提供的功能（WP2 的 gallerySync.ts 實作） */
export interface GallerySync {
  getStatus(): GallerySyncStatus;
  subscribe(listener: () => void): () => void;
  /** 有新變化（加了圖片、資料用到新的圖、整份還原完成）：排一輪 */
  markChanged(): void;
  /**
   * 確保本機有這張圖（畫面顯示時找不到才呼叫；排在最前面）。
   * autoDownload：'always' 一律下載；'unmetered' 只在不計流量的網路才下載（否則回 metered）
   */
  ensureLocal(name: string, options?: { autoDownload?: 'always' | 'unmetered' }): Promise<GalleryEnsureResult>;
  /**
   * 手機的「下載全部圖片」（D9）：只在不計流量的網路、空間夠（多留 200 MB）時開始，每張下載前再檢查一次，
   * 換成行動數據、App 進背景時停下（狀態 paused），之後再按一次從剩下的繼續。電腦什麼都不做。
   * 做完（或被拒絕、停下）時回傳當時的 downloadAll 狀態（電腦是 null）。
   */
  downloadAll(): Promise<GalleryDownloadAllStatus | null>;
  /** 停下「下載全部圖片」（正在下載的那張做完就停） */
  stopDownloadAll(): void;
}
