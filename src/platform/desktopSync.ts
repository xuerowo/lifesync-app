// 電腦版的新同步（第 9 部分，階段 1 只在沙盒加 --new-sync 時打開）：畫面這一側的控制器。
//
// 新同步沒開時（一般安裝版、沒加 --new-sync 的沙盒）：getDesktopSync() 回 null，
// AppDataContext 完全照原本的方式讀檔、存檔（fetchAppData、persistData），這個檔的其他東西都不會用到。
//
// 打開時，這裡負責（設計見第 1 階段計畫草稿「Desktop integration」、第 1 階段計畫修訂）：
// - 開檔：SyncSession.fromLoaded；要換裝置代號時，先把新代號寫進本機身分檔，才回報讀檔成功（A33）
// - 畫面資料的「真相」放在這裡（screen）：每次改資料都同步算出結果、經過 session.derive 登記（A1、A32），
//   再把結果（值，不是函式）交給 React。這樣同步結果「只在畫面資料還是 basis 時才裝進去」的判斷是精確的，
//   不受 React 延後處理更新、StrictMode 重跑更新函式的影響
// - 存檔排隊（一次一個）：身分檔存檔號碼先加一（A4）→ prepareSave → 寫資料檔 → 成功而且沒被取代才 commit
// - 同步引擎（src/sync/engine.ts）要的 host、身分檔、雲端（測試用設定，只准本機假雲端）、本機存檔點
// - 什麼時候同步：讀完檔、視窗拿到焦點或切回來、最後一次修改後 30 秒、「立即同步」、關窗前（最多等約 3.5 秒；
//   畫面自己呼叫 window.close() 也一樣，見 windowCloseRoute.ts）
// - 整份還原（存檔點、完整備份、匯入、舊的雲端備份）：先同步（沒成功就不還原）→ 快照 →
//   換上並整筆重新蓋戳記（SyncSession.restoreWhole）→ 存檔 → 同步
// - 讀檔失敗後「載入最近備份」：一定換代號；備份裡有舊版程式改過、還沒蓋戳記的地方時先看雲端，免得重複算（A56）；
//   沒有 _sync 的舊備份加入雲端那組後再整份還原（S2-11）。詳見 src/sync/backupRestore.ts
// 控制器不放在 React 裡面（整個 App 只有一個），StrictMode 重跑 effect 也不會多建一份。
//
// 手機版（第 2 階段計畫 D4）用同一個控制器：src/platform/phoneSync.ts 給一個照 DesktopSyncApi 做的手機版 api，
// 加上 allowConvert: false（只加入）、legacyRestore: false（不碰舊的整份雲端備份）、closeTarget: null。
// 這些選項不給時（電腦版）行為和以前完全一樣。
//
// 第 6 階段（第 6 階段計畫 S3、S6）：安裝版的電腦也可以打開新同步。這時 configSource 是 'user'：
// - 雲端連線用畫面資料的 cloudConfig（網址、使用者名稱、應用程式密碼、主密碼），完全不呼叫 api.syncTestConfigGet；
//   缺欄位時 configError 是一句白話（不連雲端）。網址、帳號、應用程式密碼改了由畫面呼叫 reconfigure()；
//   網址或帳號改了時畫面給 resetProbe（WP7、F6）：清掉 activation.probe，下一次同步前重新檢查雲端；
//   主密碼一經用上就不換（新同步開著時不能改主密碼，S5）
// - 有 activation（開關檔裡的啟用紀錄）時，第一次同步前先檢查雲端（newSyncActivation.ts 的 runSyncProbe）：
//   沒通過就擋下，什麼都不轉換、不上傳；試出來不支援的 COPY、MOVE 記下來，之後開 App 交給引擎（options.support）；
//   第一次同步成功時記下 firstSync。檢查通過時也記下是哪個雲端（activation.target，網址＋使用者名稱）：
//   上次通過的是別的雲端（或紀錄裡沒有雲端）時一定再檢查；檢查通過時發現換了雲端，之前的步驟都從頭再做（mergeActivationRecord）
// configSource 不給（'test'）、沒有 activation 時，行為和以前完全一樣。

import { createElectronBackend } from './appData.ts';
import type { AppLoadResult } from './appData.ts';
import { detectPlatform } from './detect.ts';
import { createElectronSyncTransport } from './electronSyncTransport.ts';
import type { GalleryControllerAccess } from './galleryTypes.ts';
import type { SyncTransport } from './syncTransport.ts';
import { routeWindowCloseThroughMain } from './windowCloseRoute.ts';
import type { ClosableTarget } from './windowCloseRoute.ts';
import { saveResultError } from '../domain/saveRetry.ts';
import { FORMAT_TOO_NEW_LOAD_WARNING, INVALID_SYNC_META_WARNING } from '../domain/newSyncText.ts';
import { isImportableData, mergeIncomingData } from '../shared/cloudSecrets.ts';
import type { SyncDavConnection } from '../shared/syncDav.ts';
import { SYNC_IDENTITY_ERROR_CODE } from '../shared/syncIdentity.ts';
import type { SyncDeviceIdentity, SyncIdentityFailure } from '../shared/syncIdentity.ts';
import { RESTORE_NEEDS_SYNC, RESTORE_NEEDS_SYNC_MESSAGE, createSyncEngine } from '../sync/engine.ts';
import type {
  AdoptRequest,
  CreateSavepointResult,
  DeleteSavepointResult,
  EngineIdentity,
  LocalState,
  RestorePointList,
  SyncEngine,
  SyncEngineHost,
  SyncOutcome,
} from '../sync/engine.ts';
import type { ApplySyncResult } from '../sync/applySync.ts';
import { cloudHasLaterWrites, untrackedBackupChanges } from '../sync/backupRestore.ts';
import { readSyncFormat } from '../sync/format.ts';
import { isHlc } from '../sync/hlc.ts';
import { withLocalOnly } from '../sync/index.ts';
import type { DeviceId, SyncMetaLocal } from '../sync/model.ts';
import { recordCreatedBy } from '../sync/notices.ts';
import type { SyncNotice } from '../sync/notices.ts';
import type { LegacyRestorePointSource, RestorePoint, SavepointLocalStore } from '../sync/savepoints.ts';
import { SyncSession, SyncSessionError, rotateMeta } from '../sync/session.ts';
import type { SessionOptions } from '../sync/session.ts';
import type { LifeSyncData } from '../types/data.ts';
import type { ElectronAPI, SnapshotResult } from '../types/electronApi.ts';
import { decryptData } from '../utils/crypto.ts';
import { desktopUserConfigMissingText } from '../domain/newSyncText.ts';
import type { CloudConfigField } from '../domain/newSyncText.ts';
import { activationTargetOf, mergeActivationRecord, sameActivationTarget } from '../shared/newSyncSetting.ts';
import type { ActivationRecord, ActivationRecordPatch, ActivationSupport, NewSyncConfigSource, NewSyncSettingResult } from '../shared/newSyncSetting.ts';
import { PROBE_RESET_DETAIL, ipcActivationStore, isProbeReset, runSyncProbe } from './newSyncActivation.ts';
import type { ActivationStore } from './newSyncActivation.ts';

/** 控制器用到的 electronAPI（測試可以給假的） */
export type DesktopSyncApi = Pick<
  ElectronAPI,
  | 'getData'
  | 'saveData'
  | 'saveDataSync'
  | 'snapshotData'
  | 'syncDav'
  | 'syncIdentityGet'
  | 'syncIdentityBump'
  | 'syncIdentityBumpSync'
  | 'syncIdentityUpdate'
  | 'syncIdentityRotate'
  | 'syncTestConfigGet'
  | 'syncSavepointLocal'
  | 'onSyncBeforeClose'
  | 'syncCloseReady'
  | 'syncRequestClose'
  | 'cloudDownload'
>;

/** 加事件監聽的對象（window、document；測試給假的） */
interface EventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

interface DocumentLike extends EventTargetLike {
  visibilityState?: string;
}

interface TimerApi {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
}

export interface DesktopSyncDeps {
  api: DesktopSyncApi;
  /** 預設 createElectronSyncTransport（經過主程序；主程序只准本機假雲端） */
  createTransport?: (connection: SyncDavConnection) => SyncTransport;
  timers?: TimerApi;
  now?: () => number;
  /** 視窗焦點事件（預設 window；沒有時不裝） */
  windowTarget?: EventTargetLike | null;
  /** 切回視窗事件（預設 document；沒有時不裝） */
  documentTarget?: DocumentLike | null;
  /** 畫面的 window.close() 改成請主程序關、先同步（預設 window；沒有時不換，見 windowCloseRoute.ts） */
  closeTarget?: ClosableTarget | null;
  /** SyncSession 的時間、裝置代號產生器（測試用） */
  sessionOptions?: SessionOptions;
  /** 最後一次修改後幾毫秒同步（預設 30 秒） */
  idleSyncMs?: number;
  /** 關窗前最多等幾毫秒（預設 3.5 秒；主程序 4 秒後一定關） */
  closeWaitMs?: number;
  /** 視窗焦點觸發的同步，最少間隔幾毫秒（預設 10 秒） */
  focusMinIntervalMs?: number;
  /** 載入最近備份時，看雲端最多等幾毫秒（預設 10 秒；等不到當成連不上） */
  backupCheckMs?: number;
  /**
   * 這台可不可以第一次轉換（交給引擎的 allowConvert；預設 true＝電腦版）。手機給 false：只加入雲端上已經有的那組，
   * 雲端是空的時擋下 'cloudEmpty'、什麼都不寫（plan D5）
   */
  allowConvert?: boolean;
  /**
   * 還原清單要不要列「舊的整份雲端備份」（/lifesync_backup_e2ee.dat，經過 api.cloudDownload 下載；預設 true）。
   * 手機給 false：永遠不會呼叫 cloudDownload
   */
  legacyRestore?: boolean;
  /**
   * 用哪一份雲端設定（第 6 階段 S3；預設 'test'）：
   * - test：api.syncTestConfigGet()（沙盒的測試設定，只准本機假雲端；手機版的 api 給自己的設定）
   * - user：畫面資料的 cloudConfig（用戶自己填的），不呼叫 syncTestConfigGet
   */
  configSource?: NewSyncConfigSource;
  /**
   * 啟用紀錄（第 6 階段，電腦版開關檔的 activation；只在 configSource 'user' 時給）。
   * 有給時：還沒檢查過雲端（probe 沒有成功的紀錄）就在第一次同步前檢查（S6）；第一次同步成功時記 firstSync
   */
  activation?: ActivationStore;
}

/** 畫面（AppDataContext）提供給控制器的東西 */
export interface DesktopSyncView {
  /** 把資料交給 React（setData 的值版本）；控制器已經算好、登記好 */
  render(data: LifeSyncData): void;
  /** 還在等的存檔（0.5 秒延遲那個）現在存，存完或失敗才回來 */
  flushPending(): Promise<void>;
  /** 照常存一次檔（經過畫面的存檔流程：失敗會顯示紅色提示並自動重試）；force：內容相同也存 */
  saveNow(data: LifeSyncData, force?: boolean): Promise<void>;
}

export type DesktopSyncMode = 'loading' | 'unconverted' | 'active' | 'unavailable';

/** 給畫面顯示的狀態（每次變動都換一個新物件，給 useSyncExternalStore 用） */
export interface DesktopSyncStatus {
  mode: DesktopSyncMode;
  /** unavailable 的原因：formatTooNew、invalidMeta、loadFailed */
  unavailableReason: string | null;
  /** 正在同步（含排隊中的） */
  syncing: boolean;
  lastOutcome: SyncOutcome | null;
  lastOutcomeAt: number | null;
  lastSuccessAt: number | null;
  /** 最近一次同步的提醒 */
  notices: SyncNotice[];
  /** 雲端有另一組資料，等用戶選 */
  conflict: boolean;
  /** 測試用雲端設定讀不到時的原因 */
  configError: string | null;
  deviceId: string | null;
  /** 開檔時的提醒（格式太新等） */
  loadWarning: string | null;
  /** 最近一次加入雲端那組資料前，這台原本的資料備份到哪（快照檔的完整路徑；沒加入過、或不知道時是 null） */
  joinBackupPath: string | null;
  /** 啟用紀錄（只有給了 activation 的控制器才有這欄；還沒讀到時 null） */
  activation?: ActivationRecord | null;
  /** 檢查雲端沒通過，同步擋下來了（只有給了 activation 的控制器才有這欄）；原因在 lastOutcome（step 'probe'） */
  probeBlocked?: boolean;
}

/** 讀檔的結果：畫面照常處理 result；needsSave 時要馬上存一次（開檔時補蓋了戳記、或換了裝置代號） */
export interface DesktopLoadResult {
  result: AppLoadResult;
  needsSave: boolean;
  warning: string | null;
  /** 「載入最近備份」時用了哪種方式開（見 src/sync/backupRestore.ts）；一般讀檔沒有 */
  backupPlan?: BackupRestorePlan;
}

/**
 * 「載入最近備份」的開法：
 * - asIs：原樣開（換裝置代號），然後同步；比備份新的變動從雲端合併回來
 * - trackedOnly：備份裡有舊版程式改過、還沒蓋戳記的地方，而且雲端已經有這台之後寫的狀態：
 *   只用備份記得的內容開，那些修改由同步從雲端拿回來（不會重複算，A56）
 * - joinThenRestore：備份沒有 _sync（轉換前的舊備份），用戶同意兩台一起回到備份：
 *   第一次同步加入雲端那組資料後，整份還原成備份的內容（S2-11）
 * - joinOnly：備份沒有 _sync，用戶不要兩台一起回去：第一次同步照常加入雲端那組（雲端是空的時就轉換這份備份）
 */
export type BackupRestorePlan = 'asIs' | 'trackedOnly' | 'joinThenRestore' | 'joinOnly';

interface LoadOptions {
  /** 一定要換裝置代號（載入最近備份，A4） */
  forceRotate?: boolean;
}

/** 整份還原的第一步（同步 → 存好 → 快照）的結果 */
export type WholeRestoreBegin = { ok: true; snapshotPath: string | null } | { ok: false; error: string; code?: string };

export interface DesktopSync {
  getStatus(): DesktopSyncStatus;
  subscribe(listener: () => void): () => void;
  /** 畫面接上控制器（StrictMode 重跑時再呼叫一次也沒關係）；也在這時接上關窗前的同步 */
  attach(view: DesktopSyncView): void;
  /** 讀檔（同時只讀一次；StrictMode 重跑時拿到同一個結果） */
  load(): Promise<DesktopLoadResult>;
  /**
   * 讀檔失敗畫面上的「載入最近一次自動備份」：主程序已經把備份換成資料檔、換了裝置代號，result 是它讀到的內容。
   * 一定換代號開檔；備份裡有還沒蓋戳記的修改時先看雲端決定怎麼開；沒有 _sync 時先問用戶
   * （confirmWholeRestore，見 OLD_BACKUP_WHOLE_RESTORE_CONFIRM）：同意就之後加入雲端那組再整份還原，
   * 不同意就只加入雲端那組（這台改用雲端的資料，備份的內容在加入前的快照裡）。見 BackupRestorePlan
   */
  restoreFromBackup(result: AppLoadResult, options: { confirmWholeRestore: () => boolean | Promise<boolean> }): Promise<DesktopLoadResult>;
  /** 讀檔成功、畫面換上資料之後呼叫：裝上自動同步的時機，並同步第一次（只做一次） */
  start(): void;
  /** 目前畫面上的資料（還沒讀完是 null） */
  currentData(): LifeSyncData | null;
  /** 紀錄（例如 'taskHistory:<id>'）是這台還是別台建立的（「重複完成」清單用）；新同步還沒開始或看不出來時 null */
  recordOrigin(key: string): 'this' | 'other' | null;
  /** 讀完檔了（之後畫面的 setData 都要經過 apply） */
  isLoaded(): boolean;
  /** 畫面改資料（setData、updateData 都經過這裡） */
  apply(action: LifeSyncData | ((prev: LifeSyncData) => LifeSyncData)): void;
  /** 存檔（排隊）：回傳 true＝寫了；false＝這份已經不是畫面上的資料，略過（較新的會自己存）。失敗時丟錯 */
  save(data: LifeSyncData): Promise<boolean>;
  /** 關窗、重新整理前的同步存檔；回傳有沒有寫成功 */
  saveSync(data: LifeSyncData): boolean;
  /** 畫面資料變了（AppDataContext 的 effect 呼叫）：最後一次修改後 30 秒同步 */
  noteChange(data: LifeSyncData): void;
  /** 同步一次（還沒讀完、不能同步、沒有雲端設定時回 null） */
  syncNow(trigger?: string): Promise<SyncOutcome | null>;
  resolveConflict(choice: 'useCloud' | 'useLocal'): Promise<SyncOutcome | null>;
  createSavepoint(options: { name?: string | null; replace?: string }): Promise<CreateSavepointResult | null>;
  listRestorePoints(): Promise<RestorePointList | null>;
  deleteSavepoint(id: string): Promise<DeleteSavepointResult | null>;
  /** 讀回存檔點、舊版或舊的雲端備份（整份還原） */
  restorePoint(point: RestorePoint): Promise<WholeRestoreBegin>;
  /** 整份還原的第一步：先同步、存好，再拍快照（失敗就不可還原） */
  beginWholeRestore(reason: string): Promise<WholeRestoreBegin>;
  /** 整份還原的第二步：換上內容（雲端設定保留這台的）、存檔、同步 */
  finishWholeRestore(content: unknown): Promise<void>;
  /**
   * 雲端設定改了（手機的雲端設定頁存檔後；電腦版 configSource 'user' 時改了網址、使用者名稱、應用程式密碼）：
   * 丟掉記住的同步引擎，下一個動作重新讀設定（'test' 是 api.syncTestConfigGet，'user' 是畫面資料的 cloudConfig）、
   * 建新的引擎和連線。已經在跑的動作照舊用原本的引擎跑完。之後通常接著 syncNow()。
   * 'user' 的主密碼不會因此換掉（S5）；新的引擎照啟用紀錄判斷要不要再檢查雲端（沒通過過的會再檢查）。
   * resetProbe（第 6 階段 F6，網址或使用者名稱改了）：有啟用紀錄時把 activation.probe 記成「設定改了」
   * （PROBE_RESET_DETAIL），之後第一次同步前一定重新檢查雲端，通過了才同步
   */
  reconfigure(options?: { resetProbe?: boolean }): void;
  /**
   * 給圖庫同步用的雲端存取（第 5 階段計畫 D1）：和同步引擎用同一個連線（同一個 transport）、同一個主密碼。
   * 讀不到雲端設定、或沒有主密碼時回 null。只是拿東西，不會連雲端；reconfigure() 之後拿到的是新設定的
   */
  getCloudAccess(): Promise<GalleryControllerAccess | null>;
  /** 用哪一份雲端設定（見 DesktopSyncDeps.configSource） */
  readonly configSource: NewSyncConfigSource;
  /** 重新讀啟用紀錄（沒有 activation 時 null）；狀態上的 activation 跟著更新 */
  getActivation(): Promise<ActivationRecord | null>;
  /** 合併一些步驟進啟用紀錄（newSyncActivation.ts 的步驟用；沒有 activation、或記不進去時 null） */
  recordActivation(patch: ActivationRecordPatch): Promise<ActivationRecord | null>;
  /** 同步引擎的 host（測試直接呼叫用） */
  readonly engineHost: SyncEngineHost;
}

/** 同步控制器（電腦版和手機版共用同一個，手機版經過 src/platform/phoneSync.ts 建立） */
export type SyncController = DesktopSync;

const DEFAULT_IDLE_SYNC_MS = 30_000;
const DEFAULT_CLOSE_WAIT_MS = 3_500;
const DEFAULT_FOCUS_MIN_INTERVAL_MS = 10_000;
const DEFAULT_BACKUP_CHECK_MS = 10_000;

/** 舊的整份雲端備份的檔名（設定頁「上傳到雲端」用的） */
const LEGACY_BACKUP_FILE = 'lifesync_backup_e2ee.dat';

const defaultTimers: TimerApi = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

const codedError = (code: string, message: string) => Object.assign(new Error(message), { code });

const identityError = (failure: SyncIdentityFailure) => codedError(SYNC_IDENTITY_ERROR_CODE, failure.error || '讀不到這台的同步身分檔');

/** 一次只做一件（存檔排隊） */
function createQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

type Mode =
  | { kind: 'loading' }
  | { kind: 'unconverted' }
  | { kind: 'active'; session: SyncSession }
  | { kind: 'unavailable'; reason: 'formatTooNew' | 'invalidMeta' | 'loadFailed' };

/** 經過 IPC 的本機存檔點資料夾 */
function ipcSavepointStore(api: DesktopSyncApi): SavepointLocalStore {
  const call = async (request: Parameters<DesktopSyncApi['syncSavepointLocal']>[0]) => {
    const res = await api.syncSavepointLocal(request);
    if (!res || res.ok !== true) throw codedError(res?.code ?? 'SAVEPOINT_STORE_ERROR', res?.error ?? '本機存檔點讀寫失敗');
    return res;
  };
  return {
    list: async () => (await call({ op: 'list' })).entries ?? [],
    read: async (name) => (await call({ op: 'read', name })).bytes ?? null,
    write: async (name, bytes, pending) => {
      await call({ op: 'write', name, bytes, pending });
    },
    setPending: async (name, pending) => {
      await call({ op: 'setPending', name, pending });
    },
    delete: async (name) => {
      await call({ op: 'delete', name });
    },
    markDeleting: async (name) => {
      await call({ op: 'markDeleting', name });
    },
  };
}

export function createDesktopSync(deps: DesktopSyncDeps): DesktopSync {
  const { api } = deps;
  const timers = deps.timers ?? defaultTimers;
  const now = deps.now ?? Date.now;
  const idleSyncMs = deps.idleSyncMs ?? DEFAULT_IDLE_SYNC_MS;
  const closeWaitMs = deps.closeWaitMs ?? DEFAULT_CLOSE_WAIT_MS;
  const focusMinIntervalMs = deps.focusMinIntervalMs ?? DEFAULT_FOCUS_MIN_INTERVAL_MS;
  const backupCheckMs = deps.backupCheckMs ?? DEFAULT_BACKUP_CHECK_MS;
  const allowConvert = deps.allowConvert !== false;
  const legacyRestore = deps.legacyRestore !== false;
  const windowTarget = deps.windowTarget !== undefined ? deps.windowTarget : typeof window !== 'undefined' ? window : null;
  const documentTarget = deps.documentTarget !== undefined ? deps.documentTarget : typeof document !== 'undefined' ? document : null;
  const closeTarget = deps.closeTarget !== undefined ? deps.closeTarget : typeof window !== 'undefined' ? window : null;
  const createTransport = deps.createTransport ?? ((connection: SyncDavConnection) => createElectronSyncTransport(connection, api));
  const configSource: NewSyncConfigSource = deps.configSource ?? 'test';
  const activation = deps.activation ?? null;
  const backend = createElectronBackend(api);
  const enqueue = createQueue();

  let mode: Mode = { kind: 'loading' };
  let screen: LifeSyncData | null = null;
  // 讀檔、同步換上的資料物件：不算用戶的修改，不觸發「30 秒後同步」
  const quiet = new WeakSet<object>();
  let view: DesktopSyncView | null = null;
  let lastSaveFailed = false;
  let loading: Promise<DesktopLoadResult> | null = null;
  let started = false;
  let closeHooked = false;
  let idleTimer: unknown = null;
  let lastAutoSyncAt = -Infinity;
  let syncingCount = 0;
  let engine: Promise<SyncEngine | null> | null = null;
  // 每個引擎用的雲端連線（getCloudAccess 給圖庫同步用同一份）
  const accessOf = new WeakMap<SyncEngine, GalleryControllerAccess>();
  let deviceId: string | null = null;
  // 載入了沒有 _sync 的備份（S2-11）：'armed'＝等第一次同步；加入雲端那組時記下加入前畫面上的資料（備份內容＋之後的修改），
  // 同步完整份還原成它；轉換（雲端是空的）時不必還原
  let restoreAfterJoin: 'armed' | LifeSyncData | null = null;
  // 第 6 階段：啟用紀錄（記住最近讀到、寫進去的那份）
  let activationRecord: ActivationRecord | null = null;
  // 每個引擎的「檢查雲端」：passed＝可以同步；沒通過時記著擋下的結果（自動觸發的同步直接回它、不再連雲端；
  // 按「立即同步」或 reconfigure() 後才重新檢查）；正在檢查時記著那個 Promise（同時只檢查一次）
  type ProbeGate = { passed: true } | { passed: false; blocked: SyncOutcome | null; running: Promise<SyncOutcome | null> | null };
  const gateOf = new WeakMap<SyncEngine, ProbeGate>();
  // 用戶的主密碼：第一次用上之後就不換（S5：新同步開著時不能改主密碼）
  let userMasterPassword: string | null = null;
  // 第 6 階段 F6：網址或帳號改了（reconfigure({ resetProbe: true })）。檢查雲端通過之前，新的引擎一律要再檢查
  // （紀錄寫不進去、或讀到舊的那份時也一樣）；probeReset 是正在寫的那筆紀錄
  let probeRequired = false;
  let probeReset: Promise<unknown> | null = null;
  // reconfigure 一次加 1；每個引擎記著建立時是第幾次（之前的引擎晚到的檢查結果，不代表新的設定通過了）
  let configGeneration = 0;
  const generationOf = new WeakMap<SyncEngine, number>();

  let status: DesktopSyncStatus = {
    mode: 'loading',
    unavailableReason: null,
    syncing: false,
    lastOutcome: null,
    lastOutcomeAt: null,
    lastSuccessAt: null,
    notices: [],
    conflict: false,
    configError: null,
    deviceId: null,
    loadWarning: null,
    joinBackupPath: null,
    ...(activation ? { activation: null, probeBlocked: false } : {}),
  };
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<DesktopSyncStatus> = {}) => {
    status = {
      ...status,
      ...patch,
      mode: mode.kind,
      unavailableReason: mode.kind === 'unavailable' ? mode.reason : null,
      syncing: syncingCount > 0,
      deviceId: mode.kind === 'active' ? mode.session.deviceId : deviceId,
    };
    for (const l of [...listeners]) l();
  };

  /** 換上畫面資料（讀檔、同步的結果）：不算用戶的修改 */
  const showQuietly = (data: LifeSyncData) => {
    quiet.add(data);
    screen = data;
    view?.render(data);
  };

  // ── 讀檔 ──

  const adoptLoaded = async (result: AppLoadResult, identity: SyncDeviceIdentity, options: LoadOptions = {}): Promise<DesktopLoadResult> => {
    deviceId = identity.deviceId;
    if (!result.ok) {
      mode = { kind: 'unavailable', reason: 'loadFailed' };
      publish();
      return { result, needsSave: false, warning: null };
    }
    const raw = result.data;
    const fmt = readSyncFormat(raw);
    if (!fmt.present) {
      mode = { kind: 'unconverted' };
      quiet.add(raw);
      screen = raw;
      publish({ loadWarning: null });
      return { result, needsSave: false, warning: null };
    }
    // 時鐘從資料檔的 clock 和身分檔的 lastCommittedClock 比較大的那個接著走（A4、A55：退回舊檔時不會比自己以前發出的戳記舊）
    const loaded = SyncSession.fromLoaded(
      raw,
      {
        deviceId: identity.deviceId,
        saveNo: identity.saveNumber,
        lastCommittedClock: isHlc(identity.lastCommittedClock) ? identity.lastCommittedClock : null,
        ...(options.forceRotate ? { forceRotate: true } : {}),
      },
      deps.sessionOptions,
    );
    if (loaded.status !== 'active') {
      // 格式太新（存檔會被主程序拒絕）、同步資訊壞了：資料照常顯示（不含 _sync），這次不同步
      const warning = loaded.status === 'formatTooNew' ? FORMAT_TOO_NEW_LOAD_WARNING : loaded.status === 'invalidMeta' ? INVALID_SYNC_META_WARNING : null;
      mode = { kind: 'unavailable', reason: loaded.status === 'formatTooNew' ? 'formatTooNew' : 'invalidMeta' };
      quiet.add(loaded.data);
      screen = loaded.data;
      publish({ loadWarning: warning });
      return { result: { ...result, data: loaded.data }, needsSave: false, warning };
    }
    if (loaded.rotation) {
      // A33：新的代號先寫進身分檔，才可以寫第一次檔
      const rotated = await api.syncIdentityRotate(loaded.rotation.newDeviceId);
      if (!rotated || rotated.ok !== true) {
        mode = { kind: 'unavailable', reason: 'loadFailed' };
        screen = null;
        publish();
        const error = rotated && rotated.ok === false ? rotated.error : '寫不進這台的同步身分檔';
        return { result: { ok: false, code: SYNC_IDENTITY_ERROR_CODE, error: `自動同步的裝置身分換不過去：${error}` }, needsSave: false, warning: null };
      }
      deviceId = rotated.identity.deviceId;
    }
    mode = { kind: 'active', session: loaded.session };
    quiet.add(loaded.data);
    screen = loaded.data;
    publish({ loadWarning: null });
    return {
      result: { ...result, data: loaded.data },
      needsSave: loaded.loadChanged || loaded.rotation !== null,
      warning: null,
    };
  };

  const loadWith = (fetchResult: () => Promise<AppLoadResult>, options: LoadOptions = {}): Promise<DesktopLoadResult> => {
    if (loading) return loading;
    const run = (async (): Promise<DesktopLoadResult> => {
      mode = { kind: 'loading' };
      screen = null;
      publish();
      let identityRes;
      try {
        identityRes = await api.syncIdentityGet();
      } catch (error) {
        identityRes = { ok: false as const, code: 'IDENTITY_ERROR' as const, error: (error as Error)?.message ?? String(error) };
      }
      if (!identityRes || identityRes.ok !== true) {
        mode = { kind: 'unavailable', reason: 'loadFailed' };
        publish();
        const err = identityError(identityRes ?? { ok: false, code: 'IDENTITY_ERROR', error: '' });
        return { result: { ok: false, code: err.code, error: `讀不到自動同步的裝置身分檔：${err.message}` }, needsSave: false, warning: null };
      }
      return adoptLoaded(await fetchResult(), identityRes.identity, options);
    })();
    loading = run;
    void run.finally(() => {
      if (loading === run) loading = null;
    });
    return run;
  };

  // ── 存檔 ──

  const save = (target: LifeSyncData): Promise<boolean> =>
    enqueue(async () => {
      if (mode.kind !== 'active') {
        // 還沒轉換（或不能同步）：和原本一樣整份寫進去。也排在同一個隊伍裡，免得轉換後才寫到舊的
        try {
          await backend.save(target);
        } catch (error) {
          if (target === screen) lastSaveFailed = true;
          throw error;
        }
        if (target === screen) lastSaveFailed = false;
        return true;
      }
      let session = mode.session;
      if (!session.isCurrent(target)) {
        if (target !== screen) return false;
        throw codedError('SYNC_DATA_NOT_TRACKED', '畫面上的資料沒有登記在同步狀態裡，先不存檔');
      }
      const bump = await api.syncIdentityBump();
      if (!bump || bump.ok !== true) {
        lastSaveFailed = true;
        throw identityError(bump && bump.ok === false ? bump : { ok: false, code: 'IDENTITY_ERROR', error: '' });
      }
      // 等身分檔的期間，同步可能已經換上新的一代（或換了 session）：這份就不是要存的了
      if (mode.kind !== 'active') return false;
      session = mode.session;
      let prepared;
      try {
        prepared = session.prepareSave(target, bump.saveNumber);
      } catch (error) {
        if (error instanceof SyncSessionError && target !== screen) return false;
        throw error;
      }
      let res;
      try {
        res = await api.saveData(prepared.payload as unknown as LifeSyncData);
      } catch (error) {
        lastSaveFailed = true;
        throw error;
      }
      const err = saveResultError(res);
      if (err) {
        lastSaveFailed = true;
        throw err;
      }
      if (res.success && !res.superseded) session.commit(prepared.seq);
      lastSaveFailed = false;
      return true;
    });

  const saveSync = (target: LifeSyncData): boolean => {
    if (mode.kind !== 'active') {
      const res = api.saveDataSync(target);
      return Boolean(res?.success);
    }
    const session = mode.session;
    if (!session.isCurrent(target)) return false;
    const bump = api.syncIdentityBumpSync();
    if (!bump || bump.ok !== true) return false;
    const prepared = session.prepareSave(target, bump.saveNumber);
    const res = api.saveDataSync(prepared.payload as unknown as LifeSyncData);
    if (!res?.success) return false;
    session.commit(prepared.seq);
    return true;
  };

  const flushSave = async () => {
    await view?.flushPending();
    // 排在前面的存檔都做完
    await enqueue(async () => undefined);
  };

  /** 經過畫面的存檔流程存一次（畫面還沒接上時直接存） */
  const saveThroughView = async (data: LifeSyncData) => {
    if (view) await view.saveNow(data, true);
    else await save(data);
  };

  // ── 同步引擎要的東西 ──

  const engineIdentity: EngineIdentity = {
    get: async () => {
      const res = await api.syncIdentityGet();
      if (!res || res.ok !== true) throw identityError(res && res.ok === false ? res : { ok: false, code: 'IDENTITY_ERROR', error: '' });
      deviceId = res.identity.deviceId;
      return res.identity;
    },
    update: async (patch) => {
      const res = await api.syncIdentityUpdate(patch);
      if (!res || res.ok !== true) throw identityError(res && res.ok === false ? res : { ok: false, code: 'IDENTITY_ERROR', error: '' });
      return res.identity;
    },
    rotate: async (requested) => {
      const res = await api.syncIdentityRotate(requested);
      if (!res || res.ok !== true) throw identityError(res && res.ok === false ? res : { ok: false, code: 'IDENTITY_ERROR', error: '' });
      deviceId = res.identity.deviceId;
      return { identity: res.identity, previousDeviceId: res.previousDeviceId };
    },
  };

  const engineHost: SyncEngineHost = {
    flushSave,
    getLocal: (): LocalState => {
      if (!screen) return { kind: 'unavailable', reason: 'notLoaded' };
      if (mode.kind === 'active') return { kind: 'active', session: mode.session, data: screen };
      if (mode.kind === 'unconverted') return { kind: 'unconverted', data: screen };
      return { kind: 'unavailable', reason: mode.kind === 'unavailable' ? mode.reason : 'notLoaded' };
    },
    adopt: async (request: AdoptRequest) => {
      if (!screen || screen !== request.basis) return 'stale';
      let joinBackupPath: string | null = null;
      if (request.kind === 'join') {
        // 這台的資料要整個換成雲端那組：先存好、拍快照，萬一要找回來（路徑顯示在加入的訊息裡）
        await flushSave();
        let snap: SnapshotResult | null = null;
        try {
          snap = await api.snapshotData({ reason: 'before-sync-join' });
        } catch {
          snap = null;
        }
        if (!snap || !snap.success) return 'declined';
        if (screen !== request.basis) return 'stale';
        joinBackupPath = snap.path ?? null;
      }
      // 引擎要先做的事（換身分檔的代號等，A33）：失敗就不換上
      if (request.beforeStart) await request.beforeStart();
      if (restoreAfterJoin === 'armed') restoreAfterJoin = request.kind === 'join' ? (request.basis as LifeSyncData) : null;
      const begun = SyncSession.start(request.content, request.meta, deps.sessionOptions);
      mode = { kind: 'active', session: begun.session };
      showQuietly(begun.data);
      publish(request.kind === 'join' ? { joinBackupPath } : {});
      await saveThroughView(begun.data);
      return 'adopted';
    },
    install: async (basis: object, result: ApplySyncResult) => {
      if (mode.kind !== 'active' || !screen || screen !== basis) return false;
      const next = mode.session.install(withLocalOnly(result.content, basis as Record<string, unknown>), result.meta) as unknown as LifeSyncData;
      showQuietly(next);
      await saveThroughView(next);
      return true;
    },
    rotateSession: async (newDeviceId: DeviceId) => {
      if (mode.kind !== 'active' || !screen) throw codedError('SYNC_NOT_ACTIVE', 'no active session to rotate');
      const begun = SyncSession.start(screen, rotateMeta(mode.session.head, newDeviceId), deps.sessionOptions);
      mode = { kind: 'active', session: begun.session };
      if (begun.data !== screen) showQuietly(begun.data);
      publish();
      await saveThroughView(begun.data);
    },
    waitForCommit: async (): Promise<SyncMetaLocal | null> => {
      await flushSave();
      if (lastSaveFailed || mode.kind !== 'active') return null;
      return mode.session.committedState.meta;
    },
  };

  /** 舊的整份雲端備份（只在這台的設定頁填了雲端網址和主密碼時才列出） */
  const legacyRestorePoints = async (): Promise<LegacyRestorePointSource[]> => {
    const config = screen?.cloudConfig;
    if (!config?.url || !config.masterPassword) return [];
    return [
      {
        id: 'legacy-cloud-backup',
        // 第 6 階段 S5：用自己的雲端設定開著新同步時，設定頁已經沒有「上傳到雲端」，改叫它「啟用自動同步前的舊雲端備份」
        label: configSource === 'user' ? '啟用自動同步前的舊雲端備份' : '設定頁「上傳到雲端」存的那份',
        time: null,
        load: async () => {
          const res = await api.cloudDownload({ config, fileName: LEGACY_BACKUP_FILE });
          if (!res.success) throw codedError('LEGACY_DOWNLOAD_FAILED', res.error);
          const parsed: unknown = JSON.parse(await decryptData(res.data, config.masterPassword));
          if (!isImportableData(parsed)) throw codedError('LEGACY_NOT_LIFESYNC', '雲端上的舊備份不是 LifeSync 的資料');
          return parsed;
        },
      },
    ];
  };

  /** 雲端連線（測試用設定，只准本機假雲端）；讀不到設定時回 null */
  const getTestConnection = async (): Promise<GalleryControllerAccess | null> => {
    let res;
    try {
      res = await api.syncTestConfigGet();
    } catch (error) {
      res = { ok: false as const, code: 'BAD_TEST_CONFIG' as const, error: (error as Error)?.message ?? String(error) };
    }
    if (!res || res.ok !== true) {
      publish({ configError: res?.error || '讀不到測試用的雲端設定' });
      return null;
    }
    const { url, username, password, masterPassword } = res.config;
    publish({ configError: null });
    const connection: SyncDavConnection = { url, username, password };
    return { connection, transport: createTransport(connection), masterPassword };
  };

  /**
   * 雲端連線（用戶自己的雲端設定，configSource 'user'）：照 source（預設畫面上的資料）的 cloudConfig；
   * 缺欄位時 configError 是一句白話，回 null（不連雲端）
   */
  const getUserConnection = (source: LifeSyncData | null): GalleryControllerAccess | null => {
    const config = source?.cloudConfig;
    const url = typeof config?.url === 'string' ? config.url.trim() : '';
    const username = typeof config?.username === 'string' ? config.username.trim() : '';
    const password = typeof config?.password === 'string' ? config.password : '';
    const master = userMasterPassword ?? (typeof config?.masterPassword === 'string' ? config.masterPassword : '');
    const missing: CloudConfigField[] = [];
    if (!url) missing.push('url');
    if (!username) missing.push('username');
    if (!password) missing.push('password');
    if (!master) missing.push('masterPassword');
    if (missing.length > 0) {
      publish({ configError: desktopUserConfigMissingText(missing) });
      return null;
    }
    userMasterPassword = master;
    publish({ configError: null });
    const connection: SyncDavConnection = { url, username, password };
    return { connection, transport: createTransport(connection), masterPassword: master };
  };

  /** 雲端連線；讀不到設定時回 null（configError 說原因）。source：用哪份資料的雲端設定（'user' 才用；預設畫面上的） */
  const getConnection = async (source?: LifeSyncData | null): Promise<GalleryControllerAccess | null> =>
    configSource === 'user' ? getUserConnection(source === undefined ? screen : source) : getTestConnection();

  /** 合併進啟用紀錄，記住寫進去之後的那份 */
  const recordActivation = async (patch: ActivationRecordPatch): Promise<ActivationRecord | null> => {
    if (!activation) return null;
    let next: ActivationRecord | null = null;
    try {
      next = await activation.record(patch);
    } catch (error) {
      console.error('[desktopSync] 啟用紀錄寫不進去:', error);
      next = null;
    }
    // 寫不進去時，記憶體裡照樣記上（這次 App 開著時不重做；下次開 App 從沒記到的那步再做）。
    // 合併的方式和主程序一樣（換了雲端時之前的步驟都不算數）
    activationRecord = next ?? mergeActivationRecord(activationRecord ?? {}, patch, now());
    publish({ activation: activationRecord });
    return next;
  };

  /** 重新讀啟用紀錄（讀不到時保留記憶體裡的那份） */
  const readActivation = async (): Promise<ActivationRecord | null> => {
    if (!activation) return null;
    let read: ActivationRecord | null = null;
    try {
      read = await activation.get();
    } catch (error) {
      console.error('[desktopSync] 讀不到啟用紀錄:', error);
      read = null;
    }
    if (read) activationRecord = read;
    publish({ activation: activationRecord });
    return activationRecord;
  };

  const getEngine = (): Promise<SyncEngine | null> => {
    if (engine) return engine;
    const made = (async (): Promise<SyncEngine | null> => {
      const connection = await getConnection();
      if (!connection) return null;
      const { transport, masterPassword } = connection;
      // 第 6 階段：之前檢查雲端通過了，就照那次試出來的 COPY、MOVE 能力開始（S6）。
      // 網址或帳號剛改過：等「設定改了」那筆紀錄寫好再讀，而且一定再檢查一次（F6）
      const generation = configGeneration;
      if (probeReset) await probeReset;
      const record = activation ? await readActivation() : null;
      // 上次檢查通過的是同一個雲端才算（F14 第 1 點：紀錄裡沒有雲端、或是別的雲端時，一定再檢查一次；
      // 檢查通過時記下這個雲端，和紀錄裡的不一樣就從頭再做）
      const probed =
        !probeRequired &&
        record?.probe?.ok === true &&
        sameActivationTarget(record.target, activationTargetOf(connection.connection.url ?? '', connection.connection.username ?? ''));
      const support: ActivationSupport | undefined = probed ? record.probe?.support : undefined;
      const created = createSyncEngine({
        transport,
        identity: engineIdentity,
        host: engineHost,
        password: () => masterPassword,
        now,
        savepoints: ipcSavepointStore(api),
        ...(legacyRestore ? { legacyRestorePoints } : {}),
        ...(allowConvert ? {} : { allowConvert: false }),
        ...(support ? { support: { ...support } } : {}),
      });
      accessOf.set(created, connection);
      generationOf.set(created, generation);
      if (activation) gateOf.set(created, probed ? { passed: true } : { passed: false, blocked: null, running: null });
      return created;
    })();
    engine = made;
    // 設定讀不到時，下次再試
    void made.then((e) => {
      if (!e && engine === made) engine = null;
    });
    return made;
  };

  const record = (outcome: SyncOutcome) => {
    const at = now();
    publish({
      lastOutcome: outcome,
      lastOutcomeAt: at,
      lastSuccessAt: outcome.status === 'synced' ? at : status.lastSuccessAt,
      notices: outcome.notices,
      conflict: outcome.status === 'blocked' && outcome.reason === 'differentDataSet',
    });
    // 第 6 階段 ②：第一次同步成功（轉換、加入，或之前就開始過的這台照常同步）記下來
    if (activation && outcome.status === 'synced' && activationRecord?.firstSync?.ok !== true) {
      void recordActivation({ firstSync: { at, ok: true, detail: outcome.started ?? 'synced' } });
    }
  };

  /**
   * 第 6 階段 S6：這個引擎還沒通過「檢查雲端」就先檢查。回傳 null＝可以同步；否則是擋下的結果（step 'probe'）。
   * 沒通過（不是連不上）時，自動觸發的同步直接回上次的結果、不再連雲端；trigger 'manual' 才重新檢查
   */
  const passProbeGate = async (e: SyncEngine, trigger: string): Promise<SyncOutcome | null> => {
    const gate = gateOf.get(e);
    if (!gate || gate.passed) return null;
    if (gate.running) return gate.running;
    if (gate.blocked && trigger !== 'manual') return gate.blocked;
    const run = (async (): Promise<SyncOutcome | null> => {
      const access = accessOf.get(e);
      const target = access ? activationTargetOf(access.connection.url ?? '', access.connection.username ?? '') : undefined;
      const probe = await runSyncProbe(e, { recordActivation, now, ...(target ? { target } : {}) });
      if (probe.status === 'ok') {
        if (generationOf.get(e) === configGeneration) probeRequired = false;
        gateOf.set(e, { passed: true });
        publish({ probeBlocked: false });
        return null;
      }
      gateOf.set(e, { passed: false, blocked: probe.status === 'offline' ? null : probe.outcome, running: null });
      publish({ probeBlocked: probe.status !== 'offline' });
      return probe.outcome;
    })();
    gateOf.set(e, { ...gate, running: run });
    try {
      return await run;
    } catch (error) {
      gateOf.set(e, { passed: false, blocked: null, running: null });
      throw error;
    }
  };

  /**
   * 跑一件會同步的事：顯示「同步中」，結束時記下結果。
   * 檢查雲端沒通過時記下擋下的結果、不做 fn，回 blocked(擋下的結果)（預設 null）
   */
  const running = async <T>(
    fn: (e: SyncEngine) => Promise<T>,
    outcomeOf: (r: T) => SyncOutcome | null,
    { trigger = 'manual', blocked = () => null }: { trigger?: string; blocked?: (outcome: SyncOutcome) => T | null } = {},
  ): Promise<T | null> => {
    if (!screen || mode.kind === 'loading' || mode.kind === 'unavailable') return null;
    const e = await getEngine();
    if (!e) return null;
    syncingCount += 1;
    publish();
    let r: T;
    try {
      const gateBlock = await passProbeGate(e, trigger);
      if (gateBlock) {
        record(gateBlock);
        return blocked(gateBlock);
      }
      r = await fn(e);
      const outcome = outcomeOf(r);
      if (outcome) record(outcome);
    } finally {
      syncingCount -= 1;
      publish();
    }
    await restorePendingBackup();
    return r;
  };

  /** 沒有 _sync 的備份加入了雲端那組之後：整份還原成加入前畫面上的內容（S2-11）。快照失敗時不還原，下次同步再試 */
  const restorePendingBackup = async () => {
    if (restoreAfterJoin === null || restoreAfterJoin === 'armed' || mode.kind !== 'active') return;
    const target = restoreAfterJoin;
    restoreAfterJoin = null;
    const begun = await beginWholeRestore('before-backup-restore', true);
    if (!begun.ok) {
      restoreAfterJoin = target;
      return;
    }
    await finishWholeRestore(target);
  };

  const syncNow = (trigger = 'manual'): Promise<SyncOutcome | null> => {
    // 關窗前（手機是進背景）那次不算：手機進背景後幾秒內又回來時，回到前景照樣同步（電腦版關窗後程式就結束了，沒有差別）
    if (trigger !== 'manual' && trigger !== 'close') lastAutoSyncAt = now();
    return running(
      (e) => e.sync(),
      (o) => o,
      { trigger, blocked: (o) => o },
    );
  };

  // ── 自動同步的時機 ──

  const onFocus = () => {
    if (now() - lastAutoSyncAt < focusMinIntervalMs) return;
    void syncNow('focus');
  };
  const onVisibility = () => {
    if (documentTarget?.visibilityState === 'visible') onFocus();
  };

  /**
   * 關窗前（api.onSyncBeforeClose 叫的）：存好、同步，最多等 closeWaitMs，然後 api.syncCloseReady()。
   * 控制器自己不關、不縮小任何東西：「做完了」只經過 api.syncCloseReady() 告訴對方（電腦版是主程序，收到才關窗）。
   * 手機把 App 進背景（Capacitor App 'pause'）接到 onSyncBeforeClose、syncCloseReady 什麼都不做，
   * 就是「進背景時存好並同步」，App 不會被關掉（plan D4）。超過 closeWaitMs 後同步也不會被取消，只是先回報
   */
  const closeFlow = async () => {
    let timer: unknown = null;
    const cap = new Promise<void>((resolve) => {
      timer = timers.setTimeout(resolve, closeWaitMs);
    });
    try {
      await Promise.race([
        (async () => {
          await flushSave();
          await syncNow('close');
        })(),
        cap,
      ]);
    } catch {
      // 關窗前的同步失敗也照樣關：修改都已經存在電腦裡，下次打開會再同步
    } finally {
      if (timer !== null) timers.clearTimeout(timer);
      api.syncCloseReady();
    }
  };

  const beginWholeRestore = async (reason: string, alreadySynced = false): Promise<WholeRestoreBegin> => {
    // 先同步一次，另一台的修改先收進來。沒同步成功就不還原：沒看到的修改之後會贏過還原，
    // 兩台都會有一部分跑回來，卻顯示還原成功（第 6 節）
    if (!alreadySynced) {
      let outcome: SyncOutcome | null = null;
      try {
        outcome = await syncNow('beforeRestore');
      } catch {
        outcome = null;
      }
      if (outcome?.status !== 'synced') return { ok: false, error: RESTORE_NEEDS_SYNC_MESSAGE, code: RESTORE_NEEDS_SYNC };
    }
    await flushSave();
    try {
      const snap = await api.snapshotData({ reason });
      if (!snap?.success) {
        const failed = snap as { error?: string; code?: string } | null;
        return { ok: false, error: failed?.error || '未知的錯誤', ...(failed?.code ? { code: failed.code } : {}) };
      }
      return { ok: true, snapshotPath: snap.path ?? null };
    } catch (error) {
      const e = error as { message?: string; code?: string } | null;
      return { ok: false, error: e?.message || String(error), ...(e?.code ? { code: e.code } : {}) };
    }
  };

  const apply = (action: LifeSyncData | ((prev: LifeSyncData) => LifeSyncData)) => {
    if (!screen) return;
    const prev = screen;
    const next = typeof action === 'function' ? action(prev) : action;
    if (next === prev) return;
    const tracked = mode.kind === 'active' ? mode.session.derive(prev, next) : next;
    screen = tracked;
    view?.render(tracked);
  };

  const finishWholeRestore = async (content: unknown) => {
    if (!screen) throw codedError('SYNC_NOT_LOADED', '資料還沒讀完');
    // 雲端設定保留這台的；_sync 一律不用外來的。
    // 新同步進行中：整筆重新寫一次（每筆紀錄的每個欄位都蓋還原這一刻的戳記，不只有差異的），
    // 另一台在還原前那次同步之後才上傳的修改也不會贏過還原
    const prev = screen;
    const next = mergeIncomingData(prev, content);
    if (mode.kind === 'active') {
      const tracked = mode.session.restoreWhole(prev, next);
      screen = tracked;
      view?.render(tracked);
    } else {
      apply(() => next);
    }
    if (screen) await saveThroughView(screen);
    await syncNow('afterRestore');
  };

  return {
    engineHost,
    getStatus: () => status,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    attach(v) {
      view = v;
      if (!closeHooked) {
        closeHooked = true;
        api.onSyncBeforeClose(() => void closeFlow());
        // 畫面自己呼叫 window.close() 時也走同一個關窗前同步（A59）
        if (closeTarget) routeWindowCloseThroughMain(closeTarget, () => api.syncRequestClose());
      }
    },
    load: () => loadWith(() => backend.load()),
    restoreFromBackup: async (result, { confirmWholeRestore }) => {
      let plan: BackupRestorePlan | undefined;
      const loaded = await loadWith(async () => {
        if (!result.ok) return result;
        if (!readSyncFormat(result.data).present) {
          plan = 'joinThenRestore';
          restoreAfterJoin = 'armed';
          return result;
        }
        plan = 'asIs';
        const untracked = untrackedBackupChanges(result.data);
        if (!untracked) return result;
        // 舊版程式改過、還沒蓋戳記的地方：看雲端是不是已經有這台之後寫的狀態（等太久當成連不上）
        let timer: unknown = null;
        const later = await Promise.race([
          getConnection(result.data)
            .then((c) => (c ? cloudHasLaterWrites(c.transport, c.masterPassword, untracked.meta) : null))
            .catch(() => null),
          new Promise<null>((resolve) => {
            timer = timers.setTimeout(() => resolve(null), backupCheckMs);
          }),
        ]);
        if (timer !== null) timers.clearTimeout(timer);
        if (later !== true) return result;
        plan = 'trackedOnly';
        return { ...result, data: untracked.trackedFile as unknown as LifeSyncData };
      }, { forceRotate: true });
      if (!loaded.result.ok && plan === 'joinThenRestore') restoreAfterJoin = null;
      if (loaded.result.ok && plan === 'joinThenRestore') {
        // 沒有 _sync 的舊備份會讓兩台一起回到那份（另一台的修改也會撤掉）：開始同步前先問用戶
        let agreed = false;
        try {
          agreed = (await confirmWholeRestore()) === true;
        } catch {
          agreed = false;
        }
        if (!agreed) {
          restoreAfterJoin = null;
          plan = 'joinOnly';
        }
      }
      return plan && loaded.result.ok ? { ...loaded, backupPlan: plan } : loaded;
    },
    start() {
      if (started) return;
      started = true;
      windowTarget?.addEventListener('focus', onFocus);
      documentTarget?.addEventListener('visibilitychange', onVisibility);
      void syncNow('load');
    },
    currentData: () => screen,
    recordOrigin: (key) => (mode.kind === 'active' ? recordCreatedBy(mode.session.head, key) : null),
    isLoaded: () => screen !== null,
    apply,
    save,
    saveSync,
    noteChange(data) {
      if (quiet.has(data) || !started) return;
      if (mode.kind !== 'active' && mode.kind !== 'unconverted') return;
      if (idleTimer !== null) timers.clearTimeout(idleTimer);
      idleTimer = timers.setTimeout(() => {
        idleTimer = null;
        void syncNow('idle');
      }, idleSyncMs);
    },
    syncNow,
    resolveConflict: (choice) =>
      running(
        (e) => e.resolveDataSetConflict(choice),
        (o) => o,
      ),
    createSavepoint: ({ name, replace }) =>
      running(
        (e) => e.createSavepoint({ name: name ?? null, kind: 'manual', ...(replace ? { replace } : {}) }),
        (r) => (r.status === 'unavailable' ? null : r.sync),
      ),
    listRestorePoints: () =>
      running(
        (e) => e.listRestorePoints({ fetchRemoteNames: true }),
        () => null,
      ),
    deleteSavepoint: (id) =>
      running(
        (e) => e.deleteSavepoint(id),
        () => null,
      ),
    async restorePoint(point) {
      const e = await getEngine();
      if (!e || !screen) return { ok: false, error: '自動同步還沒準備好' };
      // 第 6 階段：還沒通過檢查雲端時不讀回（讀回會先同步、建存檔點）
      const gateBlock = await passProbeGate(e, 'manual');
      if (gateBlock) {
        record(gateBlock);
        return { ok: false, error: RESTORE_NEEDS_SYNC_MESSAGE, code: RESTORE_NEEDS_SYNC };
      }
      // 讀出內容、先建「還原前」存檔點（引擎裡會先同步）
      let content: unknown;
      syncingCount += 1;
      publish();
      try {
        content = (await e.restoreFrom(point)).content;
      } catch (error) {
        const err = error as { message?: string; code?: string } | null;
        return { ok: false, error: err?.message || String(error), ...(err?.code ? { code: err.code } : {}) };
      } finally {
        syncingCount -= 1;
        publish();
      }
      // restoreFrom 建「還原前」存檔點時已經同步過
      const begun = await beginWholeRestore('before-savepoint-restore', true);
      if (!begun.ok) return begun;
      await finishWholeRestore(content);
      return begun;
    },
    beginWholeRestore: (reason) => beginWholeRestore(reason),
    finishWholeRestore,
    reconfigure(options = {}) {
      engine = null;
      configGeneration += 1;
      if (!options.resetProbe || !activation) return;
      probeRequired = true;
      // 已經記成（或正在記成）「設定改了」就不再寫（打網址時每打一個字都會呼叫一次）
      if (probeReset || isProbeReset(activationRecord?.probe)) return;
      const pending = recordActivation({ probe: { at: now(), ok: false, detail: PROBE_RESET_DETAIL } });
      probeReset = pending;
      void pending.finally(() => {
        if (probeReset === pending) probeReset = null;
      });
    },
    async getCloudAccess() {
      const e = await getEngine();
      // 第 6 階段：還沒通過檢查雲端時，圖庫也先不碰雲端
      const gate = e ? gateOf.get(e) : undefined;
      if (gate && !gate.passed) return null;
      const access = e ? accessOf.get(e) : undefined;
      return access && access.masterPassword ? access : null;
    },
    configSource,
    getActivation: () => readActivation(),
    recordActivation,
  };
}

// ── 整個 App 只有一個 ────────────────────────────────────────────────────────

let shared: Promise<DesktopSync | null> | null = null;

/**
 * 新同步有沒有打開：問主程序要身分檔。沒開（NEW_SYNC_DISABLED）、不是電腦版、或沒有這個 IPC 時回 null，
 * 畫面照原本的方式讀檔、存檔。打開但身分檔有問題時照樣建立控制器（讀檔時會顯示讀檔失敗畫面，不會用舊方式寫檔）。
 */
export async function detectDesktopSync(api: Partial<DesktopSyncDetectApi> | undefined, deps: Omit<DesktopSyncDeps, 'api'> = {}): Promise<DesktopSync | null> {
  if (!api || typeof api.syncIdentityGet !== 'function') return null;
  let res;
  try {
    res = await api.syncIdentityGet();
  } catch {
    return null;
  }
  if (!res || (res.ok === false && res.code === 'NEW_SYNC_DISABLED')) return null;
  // 第 6 階段 S3：用戶的雲端設定（主程序說的）；呼叫端自己指定了就照它
  const userSource =
    !deps.configSource && typeof api.newSyncActivationRecord === 'function' && (await pickConfigSource(api)) === 'user'
      ? { configSource: 'user' as const, activation: ipcActivationStore(api as Pick<DesktopSyncDetectApi, 'newSyncSettingGet' | 'newSyncActivationRecord'>) }
      : {};
  return createDesktopSync({ ...userSource, ...deps, api: api as DesktopSyncApi });
}

/** detectDesktopSync 會用到的 electronAPI：控制器的那些，加上第 6 階段的開關（舊版主程序可能沒有） */
export type DesktopSyncDetectApi = DesktopSyncApi & Pick<ElectronAPI, 'newSyncSettingGet' | 'newSyncActivationRecord'>;

/**
 * 第 6 階段 S3：問主程序這次用哪一份雲端設定。只有主程序明確回 active 而且 configSource 'user' 才是 'user'；
 * 沒有這個 IPC、出錯、或其他回答都照原本的方式（'test'，api.syncTestConfigGet）
 */
export async function pickConfigSource(api: Partial<Pick<ElectronAPI, 'newSyncSettingGet'>>): Promise<NewSyncConfigSource> {
  if (typeof api.newSyncSettingGet !== 'function') return 'test';
  let res: NewSyncSettingResult | null | undefined;
  try {
    res = await api.newSyncSettingGet();
  } catch {
    return 'test';
  }
  return res && res.active === true && res.configSource === 'user' ? 'user' : 'test';
}

/**
 * 新同步的控制器（沒開時是 null）；第一次呼叫時判斷，之後都回同一個。
 * Android App（detectPlatform() === 'capacitor'）：手機版的控制器在 phoneSync.ts，用動態載入，
 * 電腦版和瀏覽器永遠不會載入那個檔（tests/desktopSync.test.ts 有測）。
 */
export function getDesktopSync(): Promise<SyncController | null> {
  shared ??= (
    detectPlatform() === 'capacitor'
      ? import('./phoneSync.ts')
          .then((m) => m.createPhoneSync())
          // 連手機版的檔都載入不了（照理不會）：照第 0 階段的方式讀檔、存檔，不要讓畫面卡在讀取中
          .catch((e: unknown) => {
            console.error('[phoneSync] 載入失敗:', e);
            return null;
          })
      : detectDesktopSync(typeof window !== 'undefined' ? window.electronAPI : undefined)
  ).then((controller) => {
    // 測試版的除錯掛鉤（plan D12）：有控制器才載入 syncDebugHook.ts，由它判斷能不能掛（沙盒 --new-sync、手機測試版）。
    // 安裝版的電腦沒有控制器，這個檔永遠不會載入。掛不上也不影響同步
    if (controller) {
      void import('./syncDebugHook.ts')
        .then((m) => m.installSyncDebugHook(controller))
        .catch((e: unknown) => console.error('[syncDebug] 掛不上除錯掛鉤:', e));
    }
    return controller;
  });
  return shared;
}
