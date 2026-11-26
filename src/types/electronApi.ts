// 主程序透過 electron/preload 提供給畫面的功能（window.electronAPI）。
// 每個方法對應 electron/main.ts、electron/cloudManager.ts、electron/focusDiagnostics.ts 等檔案裡的一個 IPC 處理程序，
// 參數和回傳值的格式照那邊實際的寫法。
//
// 瀏覽器模式（server.ts）沒有 window.electronAPI，所以它是可以沒有的（?）；
// 用之前一律先判斷，例如 `if (window.electronAPI)`、`typeof api?.snapshotData === 'function'`。
//
// 經過 IPC 的值會被複製一份（structured clone）：Node 的 Buffer 到畫面會變成 Uint8Array，函式和 class 不會過來。

import type { CloudConfig, LifeSyncData } from './data.ts';
import type { SyncDavRequest, SyncDavResponse } from '../shared/syncDav.ts';
import type {
  SyncIdentityBumpResult,
  SyncIdentityGetResult,
  SyncIdentityPatch,
  SyncIdentityRotateResult,
  SyncIdentityUpdateResult,
} from '../shared/syncIdentity.ts';
import type { SavepointLocalRequest, SavepointLocalResponse, SyncTestConfigResult } from '../shared/newSyncIpc.ts';
import type { SyncGalleryRequest, SyncGalleryResponse } from '../shared/syncGalleryIpc.ts';
import type {
  ActivationRecordPatch,
  ActivationRecordResult,
  NewSyncPreflightResult,
  NewSyncSettingResult,
  NewSyncSettingSetRequest,
  NewSyncSettingSetResult,
} from '../shared/newSyncSetting.ts';
import type { CleanupPlanResult, CleanupResult } from '../shared/legacyCleanup.ts';
import type { UnusedImagesExecuteRequest, UnusedImagesPlanRequest, UnusedImagesPlanResult, UnusedImagesResult } from '../shared/unusedImages.ts';
import type {
  BackupZipExportRequest,
  BackupZipExportResponse,
  BackupZipFailure,
  BackupZipOpenRequest,
  BackupZipOpenResponse,
  BackupZipProgressEvent,
  BackupZipRestoreGalleryRequest,
  BackupZipRestoreGalleryResponse,
} from '../shared/backupZipIpc.ts';

/** cloudConfig 裡加密存放的欄位：WebDAV 密碼、資料加密主密碼 */
export type SecretField = 'password' | 'masterPassword';

// ---------------------------------------------------------------------------
// 讀檔
// ---------------------------------------------------------------------------

/** 讀檔成功：ok 是讀到既有的資料檔，new 是第一次使用（沒有資料檔也沒有備份） */
export interface LoadSuccess {
  status: 'ok' | 'new';
  /** 已經過 normalizeData，密碼已解密 */
  data: LifeSyncData;
  /** 這台電腦解不開的密碼欄位（例如資料是從另一台電腦搬過來的），設定頁會是空白 */
  secretsUnavailable: SecretField[];
}

/**
 * 讀檔失敗。讀檔失敗後主程序會暫停存檔，避免空白資料蓋掉原檔。
 * code：PARSE_ERROR（內容壞掉）、INVALID_FORMAT（不是物件）、MISSING_WITH_BACKUPS（沒有資料檔但有備份）、
 * RESTORE_NOT_ALLOWED、NO_BACKUP、RESTORE_FAILED，或 Node 的錯誤碼（EBUSY、EPERM、EACCES……）
 */
export interface LoadFailure {
  status: 'error';
  code: string;
  error: string;
  /** 資料檔的完整路徑（讀檔失敗畫面上顯示） */
  dataFile?: string;
  /** 備份資料夾的完整路徑 */
  backupDir?: string;
}

export type LoadResult = LoadSuccess | LoadFailure;

/** 從自動備份還原時多帶的資訊 */
export interface RestoreInfo {
  /** 用了哪一份備份（完整路徑） */
  restoredFrom: string;
  /** 那份備份的修改時間；讀不到時是 null */
  restoredFromTime: string | null;
  /** 原本讀不出來的資料檔改名保留在哪裡；原本就沒有資料檔時是 null */
  preservedAs: string | null;
}

/**
 * 「載入最近一次自動備份」的結果。還原後重新讀檔仍失敗時，是帶著 RestoreInfo 的 LoadFailure；
 * 根本沒還原（沒有備份、不允許）時只有 LoadFailure。
 */
export type RestoreBackupResult = (LoadSuccess & RestoreInfo) | (LoadFailure & Partial<RestoreInfo>);

// ---------------------------------------------------------------------------
// 存檔、快照
// ---------------------------------------------------------------------------

/**
 * save-data 的結果。失敗時不丟錯、回傳 code（丟錯經過 IPC 之後錯誤碼會不見）：
 * SAVE_BLOCKED 表示上次讀檔失敗、存檔被擋下（重試也沒用）；
 * FORMAT_TOO_NEW 表示資料檔是較新版本的程式存的，這版不能寫（要更新程式，重試也沒用）。
 * superseded：這次的內容已經被更新的存檔取代，沒有寫入（不算失敗）。
 */
export type SaveResult =
  | { success: true; superseded?: boolean }
  | { success: false; code: string; error: string };

/** save-data-sync（關窗前同步存檔）的結果 */
export type SaveSyncResult = { success: true } | { success: false; error: string };

/** 覆蓋本機資料前拍快照的參數 */
export interface SnapshotPayload {
  /** 原因，會寫進快照檔名，例如 before-cloud-restore（見 src/domain/overwriteGuard.ts 的 SNAPSHOT_REASONS） */
  reason?: string;
  /** 畫面上目前的資料：先存好再拍，快照才不會漏掉最後幾秒的修改 */
  data?: LifeSyncData;
}

/** path 是快照檔的完整路徑；本來就沒有資料檔可拍時是 null。code 例如 EEXIST、ENOSPC、SNAPSHOT_BLOCKED */
export type SnapshotResult =
  | { success: true; path: string | null }
  | { success: false; code: string; error: string };

// ---------------------------------------------------------------------------
// 圖片
// ---------------------------------------------------------------------------

/** 掃描資料夾找到的圖片 */
export interface ScannedImage {
  name: string;
  /** 完整路徑 */
  path: string;
}

export type ScanFolderResult =
  | { success: true; images: ScannedImage[]; count: number }
  | { success: false; error: string };

/** 複製進圖庫的圖片 */
export interface SyncedImage {
  originalPath: string;
  /** 相對於資料資料夾的路徑，例如 'gallery\cat.jpg' */
  path: string;
  name: string;
}

/** 複製失敗的圖片不會出現在 images 裡（只記在主程序的紀錄），所以 count 可能比傳入的張數少 */
export type SyncImagesResult =
  | { success: true; images: SyncedImage[]; count: number }
  | { success: false; error: string };

// ---------------------------------------------------------------------------
// 雲端
// ---------------------------------------------------------------------------

/** 失敗時的 error 是給使用者看的完整文字（白話說明＋技術細節，見 src/shared/errorMessages.ts） */
export type CloudTestResult = { success: true } | { success: false; error: string };

export interface CloudUploadPayload {
  config: CloudConfig;
  /** 雲端上的檔名，目前固定是 lifesync_backup_e2ee.dat */
  fileName: string;
  /** encryptData（src/utils/crypto.ts）加密後的內容 */
  encryptedData: ArrayBuffer;
}

export type CloudUploadResult =
  | {
      success: true;
      /** 雲端上原本那份另存成的舊版檔名；雲端上原本沒有檔案時是 null */
      versionedAs: string | null;
      /** 最多保留幾份舊版 */
      keep: number;
      /** 上傳成功但有舊版沒刪掉時的提醒 */
      warning: string | null;
    }
  | {
      success: false;
      error: string;
      /** 已經另存了舊版、但上傳失敗時才有 */
      versionedAs?: string | null;
    };

export interface CloudDownloadPayload {
  config: CloudConfig;
  fileName: string;
}

/** data 是加密的檔案內容（主程序的 Buffer 到畫面會變成 Uint8Array），用 decryptData 解開 */
export type CloudDownloadResult = { success: true; data: Uint8Array } | { success: false; error: string };

export interface CloudGalleryPayload {
  config: CloudConfig;
  masterPassword: string;
}

/** 失敗的圖片（最多記前幾筆，見 electron/galleryFiles.ts 的 pushError） */
export interface GalleryError {
  name: string;
  reason: string;
}

export interface GalleryUploadResults {
  uploaded: number;
  skipped: number;
  failed: number;
  total: number;
  aborted: boolean;
  errors: GalleryError[];
}

export interface GalleryDownloadResults {
  downloaded: number;
  skipped: number;
  failed: number;
  total: number;
  aborted: boolean;
  errors: GalleryError[];
}

export type CloudSyncGalleryResult =
  | { success: true; results: GalleryUploadResults; aborted: boolean }
  | { success: false; error: string };

export type CloudRestoreGalleryResult =
  | { success: true; results: GalleryDownloadResults; aborted: boolean }
  | { success: false; error: string };

/** 雲端同步、完整備份進行中的進度（cloud-progress 事件） */
export interface CloudProgress {
  /** 第幾個、共幾個；畫面端自己顯示的進度（例如「準備匯出……」）只有文字，沒有這兩個 */
  current?: number;
  total?: number;
  message: string;
}

// ---------------------------------------------------------------------------
// 完整備份
// ---------------------------------------------------------------------------

export interface ExportFullBackupPayload {
  /** 使用者選的資料夾；備份會建在它底下的 LifeSync_Backup_日期_時間 */
  targetDir: string;
  /** 要備份的資料（主程序會清掉密碼再寫入） */
  data: LifeSyncData;
}

/**
 * aborted：中途取消，這時 path 是還沒改名的「.partial」資料夾。
 * 失敗時 path 是留下來、不完整的資料夾；沒有留下時是 null。
 */
export type ExportFullBackupResult =
  | { success: true; path: string; aborted: boolean }
  | { success: false; path: string | null; error: string };

/** 還原完整備份時，備份裡的圖片複製回圖庫的結果（electron/backupGallery.ts） */
export interface BackupGalleryRestore {
  /** 備份裡有沒有 gallery 資料夾；沒有時不算錯，其他欄位都是 0 */
  found: boolean;
  /** gallery 資料夾裡有幾張要複製（只算檔案，子資料夾略過） */
  total: number;
  copied: number;
  failed: number;
  /** 失敗的檔名和原文（最多 MAX_ERROR_DETAILS 筆） */
  errors: GalleryError[];
  /** gallery 資料夾在、但整個讀不到時的說明（白話＋技術細節）；這時一張都沒有複製 */
  listError: string | null;
  /**
   * 以下兩個只在新同步打開時才有（那時圖庫裡已經有同名的絕不蓋掉，第 5 階段計畫 D17）；
   * 新同步沒打開時同名的照舊直接蓋掉，回傳值沒有這兩個欄位。
   * skippedSame：圖庫裡已經有、內容相同，略過的張數（不算在 copied 裡）
   */
  skippedSame?: number;
  /** 圖庫裡已經有同名、但內容不同的（保留本機的，沒有複製；不算在 copied 和 failed 裡） */
  conflicts?: string[];
}

/**
 * data 是備份裡的 lifesync-data.json 原樣讀出來的內容（只確認過「看起來是 LifeSync 的資料」），
 * 還沒經過 normalizeData，所以是 unknown；要用 mergeIncomingData 合併進目前的資料。
 * 圖片有幾張複製失敗時仍是 success：資料照樣還原，gallery 寫出哪些圖片沒有複製。
 */
export type ImportFullBackupResult =
  | { success: true; data: unknown; aborted: boolean; gallery: BackupGalleryRestore }
  | { success: false; error: string };

/**
 * 新同步打開時「還原以前的資料夾備份」的第一步：只讀出資料並檢查（什麼都不改，第 5 階段計畫 D17）。
 * imageCount：備份裡 gallery 資料夾有幾個檔案（沒有這個資料夾時 0）。
 * 新同步沒打開時這兩步一律回 { success: false, code: 'NEW_SYNC_DISABLED' }（沒開時照舊用 importFullBackup）
 */
export type ReadFullBackupDataResult =
  | { success: true; data: unknown; imageCount: number }
  | { success: false; error: string; code?: string };

/**
 * 第二步（整份還原的第一步做完之後）：把備份裡的圖片放回圖庫，一律不蓋掉（gallery 有 skippedSame、conflicts）。
 * aborted：按了取消（已經放進去的圖片留著）
 */
export type RestoreFullBackupGalleryResult =
  | { success: true; aborted: boolean; gallery: BackupGalleryRestore }
  | { success: false; error: string; code?: string };

// ---------------------------------------------------------------------------
// 整個介面
// ---------------------------------------------------------------------------

/** 取消監聽用的函式 */
export type Unsubscribe = () => void;

export interface ElectronAPI {
  getData(): Promise<LoadResult>;
  /** 只有上次讀檔失敗時才會真的還原；壞掉的資料檔會改名保留，不會刪除 */
  restoreLatestBackup(): Promise<RestoreBackupResult>;
  saveData(data: LifeSyncData): Promise<SaveResult>;
  /** 關窗或重新整理前用：同步等到寫入完成 */
  saveDataSync(data: LifeSyncData): SaveSyncResult;
  snapshotData(payload: SnapshotPayload): Promise<SnapshotResult>;
  scanFolder(folderPath: string): Promise<ScanFolderResult>;
  /** 把圖片複製進圖庫（同名但內容不同時自動改名） */
  syncImages(imagePaths: string[]): Promise<SyncImagesResult>;
  /** 讀圖片成 data: 網址；不允許讀的路徑或讀不到時是 null */
  readImageBase64(filePath: string): Promise<string | null>;
  cloudTestConnection(config: CloudConfig): Promise<CloudTestResult>;
  cloudUpload(payload: CloudUploadPayload): Promise<CloudUploadResult>;
  cloudDownload(payload: CloudDownloadPayload): Promise<CloudDownloadResult>;
  cloudSyncGallery(payload: CloudGalleryPayload): Promise<CloudSyncGalleryResult>;
  cloudRestoreGallery(payload: CloudGalleryPayload): Promise<CloudRestoreGalleryResult>;
  /** 選資料夾；按取消時是 null */
  selectDirectory(): Promise<string | null>;
  exportFullBackup(payload: ExportFullBackupPayload): Promise<ExportFullBackupResult>;
  importFullBackup(backupDir: string): Promise<ImportFullBackupResult>;
  /** 新同步打開時的資料夾還原，第一步：讀出資料並檢查（沒開時回 NEW_SYNC_DISABLED） */
  readFullBackupData(backupDir: string): Promise<ReadFullBackupDataResult>;
  /** 新同步打開時的資料夾還原，第二步：放回圖片，不蓋掉（沒開時回 NEW_SYNC_DISABLED）；進度走 onCloudProgress */
  restoreFullBackupGallery(backupDir: string): Promise<RestoreFullBackupGalleryResult>;
  onCloudProgress(callback: (progress: CloudProgress) => void): Unsubscribe;
  /** 取消雲端圖庫同步、完整備份的匯出與還原 */
  cancelCloudSync(): Promise<{ success: true }>;
  /** 番茄鐘時間到、等使用者按按鈕：true 讓工作列圖示閃爍，false 停止 */
  setAttention(on: boolean): void;
  /** 取代 window.alert：由主程序顯示 Windows 標準訊息框，等使用者按完才回傳 */
  alertSync(message: string): void;
  /** 取代 window.confirm：按「確定」才是 true */
  confirmSync(message: string): boolean;
  /** 同 confirmSync，但預設按鈕（按 Enter）是「取消」：會改資料、不能輕易復原的確認用 */
  confirmDestructiveSync(message: string): boolean;
  /** 點了畫面、頁面卻沒有鍵盤焦點時，請主程序把焦點交回頁面 */
  refocusPage(): void;
  /** 焦點診斷記錄有沒有開 */
  isFocusDiagnosticsEnabled(): Promise<boolean>;
  onFocusDiagnosticsToggle(callback: (enabled: boolean) => void): Unsubscribe;
  /** 主程序要畫面回傳目前的焦點狀態（按 Ctrl+Shift+F12 時） */
  onFocusDiagnosticsRequest(callback: (requestId: number) => void): Unsubscribe;
  /** 回傳焦點狀態；result 會原樣寫進診斷檔 */
  sendFocusDiagnostics(requestId: number, result: unknown): void;
  /**
   * 新同步的 WebDAV 動作（electron/syncDavHandlers.ts）；路徑只准 /LifeSync/ 底下。
   * 新同步沒開時（沙盒加 --new-sync，或用戶在設定頁打開才開）回 NEW_SYNC_DISABLED。畫面用 src/platform/electronSyncTransport.ts，不直接呼叫
   */
  syncDav(request: SyncDavRequest): Promise<SyncDavResponse>;
  /** 新同步的裝置身分（electron/syncIdentity.ts）；新同步沒開時回 NEW_SYNC_DISABLED，不建立任何檔案 */
  syncIdentityGet(): Promise<SyncIdentityGetResult>;
  // 下面幾個只在新同步打開時（沙盒加 --new-sync，或用戶在設定頁打開）主程序才有處理程序；畫面只在 syncIdentityGet 成功後才呼叫
  /** 寫帶 _sync 的資料檔之前：存檔號碼加一並寫進身分檔（A4），回傳新的號碼 */
  syncIdentityBump(): Promise<SyncIdentityBumpResult>;
  /** 同上，關窗前（beforeunload）用的同步版本 */
  syncIdentityBumpSync(): SyncIdentityBumpResult;
  /** 同步引擎記錄 lastUploadedHash、serverOffsetMs */
  syncIdentityUpdate(patch: SyncIdentityPatch): Promise<SyncIdentityUpdateResult>;
  /** 換新的裝置代號（deviceId：開檔時已經決定好的新代號；不給就隨機產生） */
  syncIdentityRotate(deviceId?: string): Promise<SyncIdentityRotateResult>;
  /** 沙盒的測試用雲端設定（本機假雲端）；新同步是用戶在設定頁打開的時回 USER_CONFIG（改用 data.cloudConfig） */
  syncTestConfigGet(): Promise<SyncTestConfigResult>;
  /** 本機存檔點資料夾（資料資料夾裡的 sync-savepoints） */
  syncSavepointLocal(request: SavepointLocalRequest): Promise<SavepointLocalResponse>;
  /** 主程序要關窗了（視窗已經藏起來）：存檔、同步，做完呼叫 syncCloseReady */
  onSyncBeforeClose(callback: () => void): Unsubscribe;
  syncCloseReady(): void;
  /**
   * 畫面要關窗（取代 window.close()）：請主程序照標題列的 X 一樣關，先做關窗前同步（A59）。
   * 回傳 true＝主程序接手；新同步沒開時主程序沒有處理程序，會丟錯（畫面這時照原本的 window.close() 關）
   */
  syncRequestClose(): Promise<boolean>;
  /**
   * 圖庫同步一次處理一張（electron/syncGalleryMain.ts，IPC sync-gallery）。新同步沒開時回 NEW_SYNC_DISABLED。
   * 畫面用 src/platform/desktopGalleryPort.ts，不直接呼叫
   */
  syncGallery(request: SyncGalleryRequest): Promise<SyncGalleryResponse>;
  // 完整備份 zip（electron/backupZipMain.ts）。新同步沒開時一律回 NEW_SYNC_DISABLED、不開對話框。
  // 畫面用 src/platform/desktopFullBackup.ts，不直接呼叫
  /** 選存檔位置、匯出 zip（按取消回 CANCELLED） */
  backupZipExport(request: BackupZipExportRequest): Promise<BackupZipExportResponse>;
  /** 選 zip、讀出資料並檢查（不改任何東西；按取消回 CANCELLED） */
  backupZipOpen(request: BackupZipOpenRequest): Promise<BackupZipOpenResponse>;
  /** 把 backupZipOpen 選好的 zip 的圖庫解進圖庫（一律不覆蓋） */
  backupZipRestoreGallery(request: BackupZipRestoreGalleryRequest): Promise<BackupZipRestoreGalleryResponse>;
  /** 放掉 backupZipOpen 記下的 zip */
  backupZipDiscard(token: string): Promise<{ ok: true } | BackupZipFailure>;
  /** 取消正在做的匯出、讀取、解圖庫 */
  backupZipCancel(): Promise<{ ok: true } | BackupZipFailure>;
  /** 匯出、讀取、解圖庫的進度（帶請求時給的 requestId） */
  onBackupZipProgress(callback: (event: BackupZipProgressEvent) => void): Unsubscribe;
  // 電腦版新同步開關（第 6 階段，src/shared/newSyncSetting.ts、electron/newSyncSetting.ts）。
  // 這四個一定有註冊（新同步關著時也有），因為「啟用自動同步…」要在關著時用
  /** 這次啟動有沒有開新同步、用哪份雲端設定、開關檔內容 */
  newSyncSettingGet(): Promise<NewSyncSettingResult>;
  /**
   * 寫入開關；下次啟動的狀態和這次不同時重新啟動 App（relaunching: true，通常收不到回覆）。
   * 主程序不會叫畫面先存檔：呼叫前畫面要自己先存好（關窗時 beforeunload 的同步存檔只是保險）。開著要關時，主程序寫檔前先做一次關窗前同步
   */
  newSyncSettingSet(request: NewSyncSettingSetRequest): Promise<NewSyncSettingSetResult>;
  /** 把啟用步驟的紀錄合併進開關檔（新同步沒開時回 NEW_SYNC_DISABLED） */
  newSyncActivationRecord(patch: ActivationRecordPatch): Promise<ActivationRecordResult>;
  /**
   * 啟用前的唯讀檢查：對 /LifeSync/ 做一次 PROPFIND（裡面有 sync/ 時再列一次 /LifeSync/sync/；有裝置檔時再下載最小的一個，
   * 放在 deviceFile 給畫面確認主密碼），最多三個請求，不跟轉址
   */
  newSyncPreflight(config: CloudConfig): Promise<NewSyncPreflightResult>;
  // 清掉舊版雲端檔案（第 6 階段 S8，src/shared/legacyCleanup.ts、electron/legacyCleanupWiring.ts）。
  // 只在新同步用你自己的雲端設定開著時主程序才有處理程序（其他時候呼叫會被拒絕）
  /** 列出雲端上的舊版檔案、算出要刪哪些；可以清時附一個權杖（只能用一次、10 分鐘內有效） */
  legacyCleanupPlan(): Promise<CleanupPlanResult>;
  /** 照權杖刪：主程序先跳一個 Windows 視窗最後確認（預設按鈕是「取消」），按了「刪除」才一個一個刪 */
  legacyCleanupExecute(token: string): Promise<CleanupResult>;
  // 清掉沒用到的圖片（src/shared/unusedImages.ts、electron/unusedImagesWiring.ts）：只有電腦版、新同步關著時有用；
  // 新同步打開時兩個都回 NEW_SYNC_ENABLED、什麼都不做
  /** 列出這台電腦的圖庫和雲端 /gallery/ 裡沒用到的圖；refs 是畫面目前資料用到的每個圖片路徑。有東西可以清時附一個權杖（只能用一次、10 分鐘內有效） */
  unusedImagesPlan(request: UnusedImagesPlanRequest): Promise<UnusedImagesPlanResult>;
  /** 照權杖刪：主程序先跳一個 Windows 視窗最後確認（預設按鈕是「取消」），按了「刪除」才一張一張刪（本機放進資源回收筒、雲端直接刪） */
  unusedImagesExecute(request: UnusedImagesExecuteRequest): Promise<UnusedImagesResult>;
}

declare global {
  interface Window {
    /** 只有在 Electron 裡才有；瀏覽器模式（server.ts）沒有 */
    electronAPI?: ElectronAPI;
    /**
     * 會改資料、不能輕易復原的確認（預設按鈕是「取消」）；Electron 裡由 src/utils/nativeDialogs.ts 的 installNativeDialogs 裝上，
     * 瀏覽器模式、手機沒有（呼叫端用 confirmDestructive()，沒有時改用一般的 confirm）
     */
    confirmDestructive?: (message?: unknown) => boolean;
  }
}
