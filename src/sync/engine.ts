// 同步核心：同步引擎（雲端那一段的流程）與存檔點的建立、上傳、還原、刪除。
// 設計見手機同步設計第 4、6、7 節、第 1 階段計畫草稿「Engine flow」、
// 第 1 階段計畫修訂 A1、A3、A4、A5（第 1 階段計畫草稿 S1-5）、A12、A33、A35、A36、A37、A46。
//
// 引擎不碰 React、計時器、檔案：本機的一切（目前的資料、SyncSession、存檔、裝進畫面）由呼叫端（第 9 部分）
// 透過 SyncEngineHost 提供；雲端只經過 SyncTransport（只准 /LifeSync/ 底下）；本機身分檔經過 EngineIdentity。
//
// 一次同步（sync()）的步驟，每一步都可以安全重試（失敗就停，下次從頭來；合併重做幾次結果都一樣）：
//  1. host.flushSave()：還沒寫的存檔先寫
//  2. （不先建資料夾：雲端很遠，每多一趟就多等零點幾秒）
//  3. PROPFIND /LifeSync/sync/：回應的 Date 標頭和本機時間差超過 5 分鐘只提醒（A3）；
//     資料夾不存在時才 MKCOL /LifeSync/、/LifeSync/sync/、/LifeSync/sync/versions/ 再列一次
//     （這台還沒轉換、又不准轉換時不建，plan D5）
//  4. 依「清單」決定（S1-5）：
//     - 這台還沒轉換、雲端沒有任何裝置檔 → 轉換（convertLegacy），整組資料只有這一次
//       （allowConvert: false 的這台〔手機〕不轉換：擋下 cloudEmpty；這時也不建資料夾，雲端什麼都不寫，plan D5）
//     - 這台還沒轉換、雲端有裝置檔 → 每個檔都要讀得懂、同一組、主密碼對，才加入（bootstrapFromCloud）；
//       任何一個讀不懂（主密碼不對、格式太新、壞掉、清單讀不到）都擋下，絕不另建一組資料
//     - 這台已經轉換：雲端有另一組資料（dataSetId 不同，看明文檔頭就知道，不必主密碼）→ 整次同步擋下，等用戶選
//       （resolveDataSetConflict）；主密碼不對、壞掉、格式太新、時鐘超前一年以上（A3）的檔跳過並提示
//  5. 清單上 etag、大小沒變的檔不重新下載、不重新解密（A12）
//  6. 換代號檢查（A4）：雲端上「這台代號」的檔，存檔序號比本機身分檔大、或不是這台最後上傳的那個 → 換新代號
//     （identity.rotate() 先寫進身分檔，再 host.rotateSession()），舊代號的檔之後當成別台的檔合併
//  7. session.sync(畫面目前的資料, 別台的檔) → 有變動時 host.install(basis, 結果)：
//     只在畫面資料還是 basis 時裝進去（A1、A46），否則重來（最多 3 次）
//  8. host.waitForCommit()：等裝進去的結果寫進資料檔；上傳的一律是已經寫進資料檔的狀態（S1-3b）
//  9. 寫進資料檔的狀態和雲端上這台的檔不同才上傳：
//     這台最新的舊版超過 10 分鐘 → 先 COPY 目前的檔到 versions/（不支援時下載再上傳）；
//     這次開著程式時已經知道最新的舊版還不到 10 分鐘，就連 versions/ 都不列（少跑一趟，也不清理）；
//     PUT <id>.lsync.tmp → MOVE 蓋掉正式檔（不支援時直接 PUT 正式檔）；記下上傳的雜湊（A4）；
//     依時間清理這台（含換掉的舊代號）的舊版（selectVersionsToPrune）
// 10. 沒網路時建立的存檔點補傳，自動存檔點超過 5 個的刪掉
// 同時只跑一次；跑的時候又被叫，就排一次（之後再叫都併進這一次）。
//
// 存檔點（A37）：createSavepoint 先同步（能連線時），再把目前的資料加密存到本機和 /LifeSync/savepoints/；
// 沒網路時只存本機、標「等待上傳」。手動的最多 20 個，滿了回 'full' 讓畫面請用戶選一個覆蓋或刪掉（手動的永遠不自動刪）；
// 自動的（還原前）全部裝置合計留最新 5 個。restoreFrom 讀出要還原的內容，先同步（沒同步成功就不還原，
// RESTORE_NEEDS_SYNC），回傳前先建一個「還原前」自動存檔點。
// 純 TypeScript，手機和電腦共用。

import type { SyncEntry, SyncTransport } from '../platform/syncTransport.ts';
import { MAX_ABANDONED_DATA_SETS } from '../shared/syncIdentity.ts';
import type { SyncDeviceIdentity, SyncIdentityPatch } from '../shared/syncIdentity.ts';
import type { ApplySyncResult } from './applySync.ts';
import { deepEqual } from './canonical.ts';
import { decodeLsync, encodeLsync, isLsyncError, peekHeader } from './cloudFile.ts';
import type { LsyncHeader } from './cloudFile.ts';
import {
  SAVEPOINTS_DIR,
  SYNC_DIR,
  LIFESYNC_DIR,
  VERSIONS_DIR,
  VERSION_MIN_INTERVAL_MS,
  deviceFilePath,
  latestVersionOf,
  listSavepoints,
  MAX_MANUAL_SAVEPOINTS,
  nextSavepointFileName,
  nextVersionFileName,
  parseSavepointFileName,
  parseSyncDirName,
  parseVersionFileName,
  probeFilePath,
  savepointFilePath,
  selectAutoSavepointsToPrune,
  selectVersionsToPrune,
  tempFilePath,
  versionFilePath,
} from './cloudLayout.ts';
import type { SavepointKind } from './cloudLayout.ts';
import { ConversionError, bootstrapFromCloud, convertLegacy } from './convert.ts';
import type { LegacyReport } from './convert.ts';
import { SYNC_META_KEY, stripSyncMeta } from './format.ts';
import { createClock } from './hlc.ts';
import { withLocalOnly } from './index.ts';
import { joinCloudDocs } from './merge.ts';
import { parseSharedMeta, toSharedMeta } from './metaIo.ts';
import { newDeviceId } from './model.ts';
import type { CloudDoc, DataSetId, DeviceId, SyncMetaLocal } from './model.ts';
import {
  detectAbsurdClock,
  detectClockSkew,
  detectFormatTooNew,
  regressionRotatedNotice,
  undecryptableFileNotice,
} from './notices.ts';
import type { DuplicateOptions, SyncNotice } from './notices.ts';
import {
  PRE_RESTORE_SAVEPOINT_NAME,
  decodeSavepoint,
  encodeSavepoint,
  orderRestorePoints,
  savepointPointOf,
} from './savepoints.ts';
import type {
  LegacyRestorePointSource,
  LocalSavepointEntry,
  RestorePoint,
  SavepointInfo,
  SavepointLocalStore,
  SavepointRestorePoint,
} from './savepoints.ts';
import type { SyncSession } from './session.ts';

type MaybePromise<T> = T | Promise<T>;

// ── 呼叫端要提供的東西 ────────────────────────────────────────────────────────

/** 本機身分檔（electron/syncIdentity.ts、手機版各自實作；畫面經過 IPC） */
export interface EngineIdentity {
  get(): MaybePromise<SyncDeviceIdentity>;
  update(patch: SyncIdentityPatch): MaybePromise<unknown>;
  /** 換新的裝置代號並寫進身分檔（lastUploadedHash 清掉）；deviceId：要換成的代號（不給就隨機產生）。回傳新的身分 */
  rotate(deviceId?: DeviceId): MaybePromise<{ identity: SyncDeviceIdentity; previousDeviceId: string }>;
}

/** 這台目前的狀態 */
export type LocalState =
  /** 資料還沒轉換（沒有 _sync）：data 是畫面目前的資料 */
  | { kind: 'unconverted'; data: object }
  /** 新同步進行中：data 是畫面目前的資料（session 登記過的） */
  | { kind: 'active'; session: SyncSession; data: object }
  /** 不能同步（資料檔格式太新、_sync 壞了、還沒載入完） */
  | { kind: 'unavailable'; reason: string };

/** 轉換完、或加入雲端那組資料之後，要換上的開始狀態 */
export interface AdoptRequest {
  /** convert：這台第一次轉換；join：採用雲端那組資料（這台的資料先拍快照再換掉） */
  kind: 'convert' | 'join';
  /** 要交給畫面的資料（含這台只屬於自己的欄位） */
  content: Record<string, unknown>;
  /** 新的同步資訊：呼叫端用 SyncSession.start(content, meta) 開始，再照常存一次檔 */
  meta: SyncMetaLocal;
  /** 被取代的畫面資料：畫面已經不是它（用戶在這期間改了資料）就回 'stale' */
  basis: object;
  /** 轉換時舊資料的檢查結果 */
  report?: LegacyReport;
  /**
   * 呼叫端確定要換上（不是 stale、快照也拍好了）之後、SyncSession.start 和存檔之前要先呼叫（失敗就不換，把錯誤丟出來）：
   * 引擎在這裡把新的裝置代號寫進身分檔（A33），所以沒換上時身分檔不會先換掉
   */
  beforeStart?: () => Promise<void>;
}

export interface SyncEngineHost {
  /** 還沒寫的存檔立刻寫（寫完或失敗才回來；沒有要寫的就直接回來） */
  flushSave(): Promise<void>;
  /** 這台目前的狀態（每次都要回最新的） */
  getLocal(): LocalState;
  /**
   * 換上轉換、加入的結果：拍快照（join）→ SyncSession.start → 裝進畫面 → 存檔。
   * 回 'stale'：畫面已經不是 basis（這次不換，引擎會重來）；'declined'：不換（例如還要問用戶）。
   */
  adopt(request: AdoptRequest): Promise<'adopted' | 'stale' | 'declined'>;
  /**
   * 裝進同步結果（A1、A46）：只有畫面資料還是 basis 時才
   * session.install(withLocalOnly(result.content, basis), result.meta)，然後照常存檔；回傳有沒有裝進去
   */
  install(basis: object, result: ApplySyncResult): MaybePromise<boolean>;
  /** 身分檔已經換成 newDeviceId：用 rotateMeta 換掉 session 的代號（重開 session），再照常存檔 */
  rotateSession(newDeviceId: DeviceId, reason: RotationAtSync): MaybePromise<void>;
  /** 等最新的存檔寫進資料檔，回傳寫進去的同步資訊（session.committedState.meta）；寫失敗時回 null */
  waitForCommit(): Promise<SyncMetaLocal | null>;
}

/** 雲端支援哪些動作（probe() 試出來的，或用的時候發現的）；undefined＝還不知道，先試 */
export interface DavSupport {
  copy?: boolean;
  move?: boolean;
}

export interface SyncEngineOptions {
  transport: SyncTransport;
  identity: EngineIdentity;
  host: SyncEngineHost;
  /** 主密碼 */
  password: () => MaybePromise<string>;
  /** 這台的時間（毫秒）；預設 Date.now。舊版、存檔點的檔名和時間差提醒用 */
  now?: () => number;
  /** 本機存檔點的存放；沒給時不能建立存檔點 */
  savepoints?: SavepointLocalStore;
  /** 舊的雲端備份（/lifesync_backup_e2ee.dat）列在還原清單最後；第 9 部分提供 */
  legacyRestorePoints?: () => Promise<LegacyRestorePointSource[]>;
  /** 之前試出來的雲端能力（probe 的結果），可以省掉第一次試 */
  support?: DavSupport;
  /** 判斷重複完成時用的時區（只給測試用） */
  duplicateOptions?: DuplicateOptions;
  /**
   * 這台可不可以「第一次轉換」（預設 true＝電腦版今天的行為）。
   * false（手機，plan D5）：這台永遠只加入雲端上已經有的那組資料。還沒轉換時先只列 /LifeSync/sync/、不建任何資料夾
   * （不存在＝空的）；雲端沒有裝置檔就擋下 'cloudEmpty'，雲端什麼都不寫（沒有 MKCOL、PUT）。
   * 已經開始新同步（有 _sync）的這台不受影響：雲端後來被清空也照常同步、重新上傳自己的檔（那不是轉換）
   */
  allowConvert?: boolean;
}

// ── 結果 ────────────────────────────────────────────────────────────────────

/** 同步時換代號的原因（A4） */
export type RotationAtSync =
  /** 雲端上這台代號的檔，存檔序號比本機身分檔大 */
  | 'cloudSaveNoAhead'
  /** 雲端上這台代號的檔不是這台最後上傳的 */
  | 'cloudFileNotOurs';

/** 同步被擋下的原因 */
export type BlockReason =
  /** 這台不能同步（host.getLocal() 是 unavailable） */
  | 'localUnavailable'
  /** 雲端有另一組資料（dataSetId 不同），要用戶選（resolveDataSetConflict） */
  | 'differentDataSet'
  /** 還沒轉換，雲端的檔主密碼解不開：不轉換、不加入 */
  | 'wrongPassword'
  /** 還沒轉換，雲端有讀不懂的檔（壞掉、上傳到一半、時鐘離譜）：不轉換、不加入，下次再試 */
  | 'cloudUnreadable'
  /** 還沒轉換，雲端的檔是比較新的程式寫的：要更新程式 */
  | 'formatTooNew'
  /** 轉換失敗（舊資料有重複的 id 等，見 conversionCode） */
  | 'conversionFailed'
  /** host.adopt 回 'declined' */
  | 'adoptDeclined'
  /** 用戶一直在改資料，合併結果三次都沒裝進去，等一下再同步 */
  | 'busy'
  /** 合併結果寫進資料檔失敗 */
  | 'commitFailed'
  /** 還沒轉換，雲端還沒有裝置檔、但另一台正在上傳第一個檔（有最近的暫存檔）：等一下再試 */
  | 'cloudBusy'
  /** 還沒轉換、這台不准轉換（allowConvert: false，手機），雲端還沒有任何一組資料：要先在電腦上開始新同步 */
  | 'cloudEmpty';

export interface SyncStats {
  /** 下載了幾個裝置檔 */
  downloaded: number;
  /** 清單上沒變、沒重新下載的裝置檔 */
  unchanged: number;
  /** 合併了幾個別台的檔 */
  merged: number;
  /** 有沒有上傳這台的檔 */
  uploaded: boolean;
  versionsCreated: number;
  versionsPruned: number;
  savepointsUploaded: number;
}

export type SyncOutcome =
  | {
      status: 'synced';
      /** 'convert'：這次做了第一次轉換；'join'：這次加入了雲端那組資料 */
      started?: 'convert' | 'join';
      /** 這次換了代號 */
      rotated?: { reason: RotationAtSync; oldDeviceId: DeviceId; newDeviceId: DeviceId };
      /** 合併後畫面的資料有沒有變 */
      changed: boolean;
      notices: SyncNotice[];
      stats: SyncStats;
    }
  | { status: 'blocked'; reason: BlockReason; conversionCode?: string; notices: SyncNotice[]; stats: SyncStats }
  /** offline：連不上（網路、逾時）；error：其他錯誤（step 是哪一步、code 是錯誤代號） */
  | { status: 'offline' | 'error'; step: string; code: string; message: string; notices: SyncNotice[]; stats: SyncStats };

export interface ProbeResult {
  /** 各動作：true 可以、false 雲端不支援、null 沒試到或失敗原因不是「不支援」（看 errors） */
  mkcol: boolean | null;
  put: boolean | null;
  propfind: boolean | null;
  copy: boolean | null;
  move: boolean | null;
  delete: boolean | null;
  errors: { op: string; code: string; message: string }[];
}

export type CreateSavepointResult =
  | {
      status: 'created';
      savepoint: SavepointRestorePoint;
      /** 有沒有上傳到雲端（沒有的話標等待上傳，下次同步補傳） */
      uploaded: boolean;
      /** 先同步的結果 */
      sync: SyncOutcome;
    }
  /** 手動存檔點已經 20 個：請用戶選一個覆蓋（replace）或刪掉 */
  | { status: 'full'; manual: SavepointRestorePoint[]; sync: SyncOutcome }
  /** 不能建立：還沒開始新同步、沒有本機存放 */
  | { status: 'unavailable'; reason: string };

export interface RestorePointList {
  points: RestorePoint[];
  /** 雲端有沒有連上（沒有的話只列本機的存檔點和舊的雲端備份） */
  cloudAvailable: boolean;
}

export interface RestoreResult {
  /** 要還原成的資料（不含 _sync；呼叫端照第 6 節「整份還原」處理） */
  content: unknown;
  /** 還原前自動建的存檔點 */
  preRestore: SavepointRestorePoint;
  preRestoreUploaded: boolean;
}

export type DeleteSavepointResult = { status: 'deleted'; local: boolean; cloud: boolean } | { status: 'offline' | 'error'; code: string; message: string };

export interface SyncEngine {
  /** 同步一次（同時只跑一次，跑的時候又叫就排一次） */
  sync(): Promise<SyncOutcome>;
  /** 在 /LifeSync/sync/ 用這台自己的探測檔試 MKCOL、PUT、PROPFIND、COPY、MOVE、DELETE */
  probe(): Promise<ProbeResult>;
  /** 目前知道的雲端能力（呼叫端可以存起來，下次用 options.support 帶回來） */
  readonly support: Readonly<DavSupport>;
  /**
   * 雲端有另一組資料時用戶的選擇（第 4 節）：
   * - useCloud：這台改用雲端那組（呼叫端 adopt 時先拍快照），這台原本那組的雲端檔移到 versions/
   * - useLocal：保留這台這組，雲端另一組的檔移到 versions/（留著舊版），再同步
   */
  resolveDataSetConflict(choice: 'useCloud' | 'useLocal'): Promise<SyncOutcome>;
  createSavepoint(options?: { name?: string | null; kind?: SavepointKind; replace?: string }): Promise<CreateSavepointResult>;
  /** 手動存檔點 → 自動存檔點 → 自動舊版 → 舊的雲端備份 */
  listRestorePoints(options?: { fetchRemoteNames?: boolean }): Promise<RestorePointList>;
  restoreFrom(point: RestorePoint): Promise<RestoreResult>;
  deleteSavepoint(id: string): Promise<DeleteSavepointResult>;
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

const NETWORK_CODES = new Set(['NETWORK', 'TIMEOUT']);

/**
 * 裝置檔（.lsync）下載的上限：比這大的檔跳過並提示，不讓一個異常變大的檔擋住整個同步。
 * 32 MB 是 Android WebDAV 外掛下載到記憶體的上限（WebDavPlugin.kt 的 MAX_TEXT_BYTES_LIMIT），兩邊用同一個值。
 * 正常的資料檔約 1 MB（第 1 階段計畫修訂 A34）。
 */
export const MAX_DEVICE_FILE_BYTES = 32 * 1024 * 1024;
/** 這台要上傳的檔超過這個大小就提醒（還沒到別台讀不到的上限） */
export const LARGE_UPLOAD_WARN_BYTES = 16 * 1024 * 1024;

/** 整份還原前的同步沒有成功：不還原（錯誤碼與給用戶看的說明） */
export const RESTORE_NEEDS_SYNC = 'RESTORE_NEEDS_SYNC';
export const RESTORE_NEEDS_SYNC_MESSAGE = '要先連上雲端同步成功才能還原，不然另一台的變動之後又會跑回來。請確認網路後再試。';

/** 暫存檔在這段時間內改過，就當成另一台正在上傳（還沒轉換的這台先不轉換） */
const UPLOAD_IN_PROGRESS_MS = 10 * 60 * 1000;

/** 雲端、加密、引擎自己的錯誤都轉成 { code, message } */
function errorParts(error: unknown): { code: string; message: string } {
  const e = error as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : 'UNKNOWN';
  const message = typeof e?.message === 'string' ? e.message : String(error);
  return { code, message };
}

const codeOf = (error: unknown): string => errorParts(error).code;

/** 引擎流程中斷用（帶哪一步） */
class StepError extends Error {
  readonly step: string;
  readonly code: string;
  constructor(step: string, error: unknown) {
    const { code, message } = errorParts(error);
    super(message);
    this.step = step;
    this.code = code;
  }
}

/** 某一步的雲端動作；失敗時丟 StepError */
async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof StepError) throw error;
    throw new StepError(name, error);
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

const emptyStats = (): SyncStats => ({
  downloaded: 0,
  unchanged: 0,
  merged: 0,
  uploaded: false,
  versionsCreated: 0,
  versionsPruned: 0,
  savepointsUploaded: 0,
});

/** 雲端檔讀出來的結果（依 etag、大小快取） */
interface CachedFile {
  etag: string | null;
  size: number;
  lastModified: number | null;
  bytes: Uint8Array;
  hash: string;
  header: LsyncHeader | null;
  headerError: string | null;
  /** 解密的結果（用哪個主密碼解的；換主密碼要重解） */
  decoded?: { password: string; doc: CloudDoc | null; error: string | null };
}

/** 清單上的一個裝置檔 */
interface DeviceFile {
  entry: SyncEntry;
  /** 檔名上的裝置代號 */
  deviceId: DeviceId;
  file: CachedFile;
}

/** 一個簡單的鎖：同一時間只跑一件（同步、存檔點的動作） */
function createLock() {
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

// ── 引擎 ────────────────────────────────────────────────────────────────────

export function createSyncEngine(options: SyncEngineOptions): SyncEngine {
  const { transport, identity, host } = options;
  const now = options.now ?? Date.now;
  const allowConvert = options.allowConvert !== false;
  const support: DavSupport = { ...options.support };
  const lock = createLock();
  /** 路徑 → 下載過的雲端檔 */
  const cache = new Map<string, CachedFile>();
  /** 這個引擎上傳過的雜湊（身分檔只記最後一個；MOVE 失敗但其實成功時靠這個認得自己的檔） */
  const ourHashes = new Set<string>();
  /** 存檔點檔名 → 說明（解密過的） */
  const savepointInfo = new Map<string, SavepointInfo | { error: string }>();
  let dirsReady = false;
  /** 裝置代號 → 這個引擎知道的、這台最新一份舊版的時間（列過 versions/ 或剛存了舊版時記下） */
  const latestVersionAt = new Map<DeviceId, number>();
  /** 最後一次列 /LifeSync/sync/ 時伺服器的時間（沒有 Date 標頭時用本機時間） */
  let lastListingTime = 0;
  let current: Promise<SyncOutcome> | null = null;
  let queued: Promise<SyncOutcome> | null = null;

  const isMissing = (error: unknown) => {
    const code = codeOf(error);
    return code === 'NOT_FOUND' || code === 'CONFLICT';
  };

  /**
   * 這次可不可以在雲端建資料夾：不准轉換（allowConvert: false）而且還沒開始新同步的這台不可以
   * （雲端是空的時什麼都不寫，plan D5）；預設一律可以
   */
  const mayCreateDirs = (): boolean => allowConvert || host.getLocal().kind !== 'unconverted';

  async function mkcolIfMissing(path: string): Promise<void> {
    try {
      await transport.mkcol(path);
    } catch (error) {
      if (codeOf(error) !== 'ALREADY_EXISTS') throw error;
    }
  }

  async function ensureSyncDirs(): Promise<void> {
    if (dirsReady) return;
    await step('mkcol', async () => {
      await mkcolIfMissing(LIFESYNC_DIR);
      await mkcolIfMissing(SYNC_DIR);
      await mkcolIfMissing(VERSIONS_DIR);
    });
    dirsReady = true;
  }

  /** 列資料夾；不存在時建起來再回傳空的（不可以建資料夾時只回傳空的） */
  async function listOrCreate(dir: string): Promise<SyncEntry[]> {
    try {
      return (await transport.list(dir)).items;
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (!mayCreateDirs()) return [];
      await mkcolIfMissing(LIFESYNC_DIR);
      await mkcolIfMissing(dir);
      return [];
    }
  }

  /** 下載（清單上 etag、大小沒變就用上次的）並讀明文檔頭 */
  async function fetchFile(entry: SyncEntry, stats: SyncStats): Promise<CachedFile> {
    const cached = cache.get(entry.path);
    const sameAsListed =
      cached &&
      entry.size !== null &&
      cached.size === entry.size &&
      (entry.etag !== null ? cached.etag === entry.etag : entry.lastModified !== null && cached.lastModified === entry.lastModified);
    if (cached && sameAsListed) {
      stats.unchanged += 1;
      return cached;
    }
    const got = await transport.get(entry.path, { maxBytes: MAX_DEVICE_FILE_BYTES });
    stats.downloaded += 1;
    let header: LsyncHeader | null = null;
    let headerError: string | null = null;
    try {
      header = peekHeader(got.data);
    } catch (error) {
      headerError = codeOf(error);
    }
    const file: CachedFile = {
      etag: got.etag ?? entry.etag,
      size: got.data.byteLength,
      lastModified: entry.lastModified,
      bytes: got.data,
      hash: await sha256Hex(got.data),
      header,
      headerError,
    };
    cache.set(entry.path, file);
    return file;
  }

  /** 解密（同一個檔、同一個主密碼只解一次）；失敗時 doc 是 null、error 是錯誤碼 */
  async function decodeFile(file: CachedFile, password: string): Promise<{ doc: CloudDoc | null; error: string | null }> {
    if (file.decoded && file.decoded.password === password) return file.decoded;
    let result: { doc: CloudDoc | null; error: string | null };
    try {
      const { doc } = await decodeLsync(file.bytes, password);
      parseSharedMeta(doc[SYNC_META_KEY]);
      result = { doc, error: null };
    } catch (error) {
      result = { doc: null, error: isLsyncError(error) ? error.code : 'INVALID_SYNC_META' };
    }
    file.decoded = { password, ...result };
    return result;
  }

  /** /LifeSync/sync/ 的清單 + Date 標頭的時間差提醒（不可以建資料夾時，不存在就當成空的） */
  async function listSyncDir(notices: SyncNotice[]): Promise<SyncEntry[]> {
    const listing = await step('list', async () => {
      try {
        return await transport.list(SYNC_DIR);
      } catch (error) {
        if (!isMissing(error)) throw error;
        if (!mayCreateDirs()) {
          const serverTime = (error as { serverTime?: unknown } | null)?.serverTime;
          return { items: [] as SyncEntry[], serverTime: typeof serverTime === 'number' ? serverTime : null };
        }
        dirsReady = false;
        await ensureSyncDirs();
        return transport.list(SYNC_DIR);
      }
    });
    lastListingTime = listing.serverTime ?? now();
    if (listing.serverTime !== null) {
      const localNow = now();
      const skew = detectClockSkew(localNow, listing.serverTime);
      if (skew && !notices.some((n) => n.kind === 'clockSkew')) notices.push(skew);
      const offset = listing.serverTime - localNow;
      try {
        const idn = await identity.get();
        if (idn.serverOffsetMs === undefined || Math.abs(idn.serverOffsetMs - offset) > 1000) await identity.update({ serverOffsetMs: offset });
      } catch {
        // 只是記錄用，寫不進去不影響同步
      }
    }
    return listing.items;
  }

  /**
   * 清單上的裝置檔（<12 位十六進位>.lsync），下載、讀檔頭。
   * 超過下載上限的檔跳過（加一則 fileTooLarge 提示，記在 tooLarge 裡），不擋住其他檔
   */
  async function fetchDeviceFiles(items: readonly SyncEntry[], stats: SyncStats, notices: SyncNotice[], tooLarge: string[] = []): Promise<DeviceFile[]> {
    const out: DeviceFile[] = [];
    for (const entry of items) {
      if (entry.isDir) continue;
      const parsed = parseSyncDirName(entry.name);
      if (!parsed || parsed.kind !== 'device') continue;
      const skipLarge = () => {
        cache.delete(entry.path);
        tooLarge.push(entry.path);
        if (!notices.some((n) => n.kind === 'fileTooLarge' && n.file === entry.path)) {
          notices.push({ kind: 'fileTooLarge', file: entry.path, size: entry.size, limit: MAX_DEVICE_FILE_BYTES });
        }
      };
      if (entry.size !== null && entry.size > MAX_DEVICE_FILE_BYTES) {
        skipLarge();
        continue;
      }
      let file: CachedFile;
      try {
        file = await fetchFile(entry, stats);
      } catch (error) {
        // 列出之後才被刪掉（例如另一台選了「用這台的」把它移到 versions/）：當成不在
        if (codeOf(error) === 'NOT_FOUND') {
          cache.delete(entry.path);
          continue;
        }
        if (codeOf(error) === 'TOO_LARGE') {
          skipLarge();
          continue;
        }
        throw new StepError('get', error);
      }
      out.push({ entry, deviceId: parsed.deviceId, file });
    }
    return out;
  }

  /** 檔頭有問題時的提示（沒問題回 null） */
  function headerNotice(f: DeviceFile): SyncNotice | null {
    const { file, entry } = f;
    if (!file.header) return undecryptableFileNotice(entry.path, file.headerError ?? 'LSYNC_CORRUPT');
    if (file.header.deviceId !== f.deviceId) return undecryptableFileNotice(entry.path, 'NAME_MISMATCH');
    return detectFormatTooNew(entry.path, file.header.formatVersion);
  }

  // ── 上傳 ──

  /** 先傳暫存檔再 MOVE 蓋掉正式檔；雲端不支援 MOVE 時直接 PUT 正式檔 */
  async function putAtomic(realPath: string, tmpPath: string, bytes: Uint8Array): Promise<void> {
    if (support.move !== false) {
      await transport.put(tmpPath, bytes);
      try {
        await transport.move(tmpPath, realPath, { overwrite: true });
        support.move = true;
        return;
      } catch (error) {
        if (codeOf(error) !== 'UNSUPPORTED_METHOD') throw error;
        support.move = false;
        try {
          await transport.delete(tmpPath);
        } catch {
          // 留下的暫存檔下次上傳會被蓋掉
        }
      }
    }
    await transport.put(realPath, bytes);
  }

  /** 伺服器端複製；不支援時下載再上傳（knownBytes：已經有的內容，不必再下載） */
  async function copyFile(from: string, to: string, knownBytes: Uint8Array | null): Promise<void> {
    if (support.copy !== false) {
      try {
        await transport.copy(from, to, { overwrite: false });
        support.copy = true;
        return;
      } catch (error) {
        const code = codeOf(error);
        if (code === 'PRECONDITION_FAILED') return;
        if (code !== 'UNSUPPORTED_METHOD') throw error;
        support.copy = false;
      }
    }
    const bytes = knownBytes ?? (await transport.get(from)).data;
    await transport.put(to, bytes);
  }

  /**
   * 上傳這台的檔：必要時先存舊版 → 暫存檔 + MOVE → 記下雜湊 → 清理舊版。
   * @param existing 雲端上這台目前的檔（沒有時是 null）
   */
  async function uploadDeviceFile(
    deviceId: DeviceId,
    retired: readonly DeviceId[],
    doc: CloudDoc,
    existing: CachedFile | null,
    password: string,
    stats: SyncStats,
    notices: SyncNotice[],
  ): Promise<void> {
    const bytes = await encodeLsync(doc, password);
    if (bytes.byteLength > LARGE_UPLOAD_WARN_BYTES) notices.push({ kind: 'uploadLarge', size: bytes.byteLength, limit: MAX_DEVICE_FILE_BYTES });
    const hash = await sha256Hex(bytes);
    let versionNames: string[] | null = null;
    const nowMs = now();
    const knownLatest = latestVersionAt.get(deviceId);
    const versionMaybeDue = knownLatest === undefined || nowMs < knownLatest || nowMs - knownLatest >= VERSION_MIN_INTERVAL_MS;
    if (existing && versionMaybeDue) {
      versionNames = await step('listVersions', async () => (await listOrCreate(VERSIONS_DIR)).filter((e) => !e.isDir).map((e) => e.name));
      const latest = latestVersionOf(versionNames, deviceId);
      if (!latest || nowMs - latest.time >= VERSION_MIN_INTERVAL_MS) {
        const name = nextVersionFileName(deviceId, new Date(nowMs), versionNames);
        await step('copyVersion', () => copyFile(deviceFilePath(deviceId), versionFilePath(name), existing.bytes));
        versionNames.push(name);
        stats.versionsCreated += 1;
        latestVersionAt.set(deviceId, nowMs);
      } else {
        latestVersionAt.set(deviceId, latest.time);
      }
    }
    // 先記下：MOVE 回錯誤、但伺服器其實換好了的時候，下次同步才認得出這是自己的檔（不必換代號）
    ourHashes.add(hash);
    await step('upload', () => putAtomic(deviceFilePath(deviceId), tempFilePath(deviceId), bytes));
    stats.uploaded = true;
    try {
      await identity.update({ lastUploadedHash: hash });
    } catch {
      // 記不下來只會讓下次多換一次代號（無害，A4）
    }
    if (versionNames) {
      const mine = new Set([deviceId, ...retired]);
      const own = versionNames.filter((n) => {
        const v = parseVersionFileName(n);
        return v !== null && mine.has(v.deviceId);
      });
      for (const name of selectVersionsToPrune(own, now())) {
        try {
          await transport.delete(versionFilePath(name));
          stats.versionsPruned += 1;
        } catch {
          // 下次再清
        }
      }
    }
  }

  // ── 一次同步 ──

  async function runSync(): Promise<SyncOutcome> {
    const notices: SyncNotice[] = [];
    const stats = emptyStats();
    try {
      try {
        await host.flushSave();
      } catch (error) {
        throw new StepError('flush', error);
      }
      // 不先建資料夾（每多一趟就多等）：列清單時發現不存在才建；不准轉換、還沒開始新同步的這台不建
      //（雲端是空的時什麼都不寫），加入時才建
      const items = await listSyncDir(notices);
      const local = host.getLocal();
      if (local.kind === 'unavailable') return { status: 'blocked', reason: 'localUnavailable', notices, stats };
      if (local.kind === 'unconverted') return await firstConnect(items, notices, stats);
      return await activeSync(items, notices, stats);
    } catch (error) {
      const e = error instanceof StepError ? error : new StepError('sync', error);
      return {
        status: NETWORK_CODES.has(e.code) ? 'offline' : 'error',
        step: e.step,
        code: e.code,
        message: e.message,
        notices,
        stats,
      };
    }
  }

  /** 還沒轉換的這台第一次連上：依清單決定轉換、加入或擋下（S1-5） */
  async function firstConnect(items: readonly SyncEntry[], notices: SyncNotice[], stats: SyncStats, attempt = 1): Promise<SyncOutcome> {
    const local = host.getLocal();
    if (local.kind === 'active') {
      // 列清單時還沒轉換（可能沒建資料夾），現在已經開始了：照常同步前先補建
      await ensureSyncDirs();
      return activeSync(items, notices, stats);
    }
    if (local.kind !== 'unconverted') return { status: 'blocked', reason: 'localUnavailable', notices, stats };
    const basis = local.data;
    const tooLarge: string[] = [];
    const files = await fetchDeviceFiles(items, stats, notices, tooLarge);
    // 加入要每個檔都讀得到（A48）；讀不到的檔也不能當成「雲端沒有檔」而轉換
    if (tooLarge.length > 0) return { status: 'blocked', reason: 'cloudUnreadable', notices, stats };
    let request: AdoptRequest;

    if (files.length === 0) {
      // 另一台正在上傳它的第一個檔（暫存檔還沒 MOVE 成正式檔）：這時轉換會變成兩組資料，等一下再試。
      // 很久以前留下的暫存檔（那台上傳到一半就沒再回來）不算，免得永遠不能轉換
      const uploading = items.some((e) => {
        if (e.isDir || parseSyncDirName(e.name)?.kind !== 'temp') return false;
        return e.lastModified === null || Math.abs(lastListingTime - e.lastModified) < UPLOAD_IN_PROGRESS_MS;
      });
      if (uploading) return { status: 'blocked', reason: 'cloudBusy', notices, stats };
      // 這台只能加入（手機）：雲端沒有任何一組資料時不轉換、什麼都不寫，等電腦先開始新同步
      if (!allowConvert) return { status: 'blocked', reason: 'cloudEmpty', notices, stats };
      const idn = await identity.get();
      const clock = createClock({ deviceId: idn.deviceId, now });
      try {
        const conv = convertLegacy(stripSyncMeta(basis), idn.deviceId, clock);
        request = { kind: 'convert', content: conv.content, meta: conv.meta, basis, report: conv.report };
      } catch (error) {
        if (error instanceof ConversionError) return { status: 'blocked', reason: 'conversionFailed', conversionCode: error.code, notices, stats };
        throw error;
      }
    } else {
      const blocked = await checkJoinable(files, notices);
      if (blocked) return { status: 'blocked', reason: blocked, notices, stats };
      const password = await options.password();
      const docs: CloudDoc[] = [];
      for (const f of files) {
        const { doc, error } = await decodeFile(f.file, password);
        if (!doc) {
          notices.push(undecryptableFileNotice(f.entry.path, error ?? 'UNKNOWN'));
          return { status: 'blocked', reason: error === 'LSYNC_WRONG_PASSWORD' ? 'wrongPassword' : 'cloudUnreadable', notices, stats };
        }
        docs.push(doc);
      }
      // 確定要加入了：加入後會上傳這台的檔，資料夾要在（加入只有一次，多跑這幾趟無妨；建過了就不再做）
      await ensureSyncDirs();
      let deviceId = (await identity.get()).deviceId;
      const taken = new Set(docs.flatMap((d) => [d[SYNC_META_KEY].deviceId, ...(d[SYNC_META_KEY].retired ?? [])]));
      for (let i = 0; i < 8 && taken.has(deviceId); i++) deviceId = (await identity.rotate()).identity.deviceId;
      const boot = bootstrapFromCloud(docs, deviceId, { join: joinCloudDocs, now });
      request = { kind: 'join', content: withLocalOnly(boot.content as unknown as Record<string, unknown>, basis as Record<string, unknown>), meta: boot.meta, basis };
    }

    const adopted = await host.adopt(request);
    if (adopted === 'declined') return { status: 'blocked', reason: 'adoptDeclined', notices, stats };
    if (adopted === 'stale') {
      if (attempt >= 3) return { status: 'blocked', reason: 'busy', notices, stats };
      await host.flushSave();
      return firstConnect(items, notices, stats, attempt + 1);
    }
    // 換上之後重新看一次清單（剛好有別台也在轉換時，這裡會看到另一組資料而擋下，不會蓋掉）
    const fresh = await listSyncDir(notices);
    const outcome = await activeSync(fresh, notices, stats);
    return outcome.status === 'synced' ? { ...outcome, started: request.kind } : outcome;
  }

  /** 還沒轉換、雲端有檔時：每個檔的檔頭都要正常、同一組；有問題就回擋下的原因 */
  async function checkJoinable(files: readonly DeviceFile[], notices: SyncNotice[]): Promise<BlockReason | null> {
    let reason: BlockReason | null = null;
    const sets = new Set<DataSetId>();
    for (const f of files) {
      const problem = headerNotice(f);
      if (problem) {
        notices.push(problem);
        reason ??= problem.kind === 'formatTooNewFile' ? 'formatTooNew' : 'cloudUnreadable';
        continue;
      }
      const header = f.file.header as LsyncHeader;
      const absurd = detectAbsurdClock(f.entry.path, header, now());
      if (absurd) {
        notices.push(absurd);
        reason ??= 'cloudUnreadable';
        continue;
      }
      sets.add(header.dataSetId);
    }
    if (reason) return reason;
    if (sets.size > 1) {
      for (const f of files) notices.push({ kind: 'differentDataSet', file: f.entry.path, dataSetId: (f.file.header as LsyncHeader).dataSetId });
      return 'differentDataSet';
    }
    return null;
  }

  /** 已經轉換的這台：合併、裝進畫面、上傳 */
  async function activeSync(items: readonly SyncEntry[], notices: SyncNotice[], stats: SyncStats): Promise<SyncOutcome> {
    const startState = host.getLocal();
    if (startState.kind !== 'active') return { status: 'blocked', reason: 'localUnavailable', notices, stats };
    let session = startState.session;
    const dataSetId = session.head.dataSetId;
    // 這台以前放棄的組留下的檔（選「用雲端的」時沒清掉的）：不合併、也不當成另一組資料
    const abandoned = await abandonedSetsOf(dataSetId);
    const files = (await fetchDeviceFiles(items, stats, notices)).filter((f) => !(f.file.header && abandoned.has(f.file.header.dataSetId)));
    const password = await options.password();

    // 另一組資料：整次擋下（不上傳，免得雲端變成兩組混在一起），等用戶選
    let foreign = false;
    for (const f of files) {
      if (f.file.header && f.file.header.dataSetId !== dataSetId) {
        notices.push({ kind: 'differentDataSet', file: f.entry.path, dataSetId: f.file.header.dataSetId });
        foreign = true;
      }
    }
    if (foreign) return { status: 'blocked', reason: 'differentDataSet', notices, stats };

    // 換代號檢查（A4）
    let rotated: { reason: RotationAtSync; oldDeviceId: DeviceId; newDeviceId: DeviceId } | undefined;
    const startId = session.deviceId;
    const ownBefore = files.find((f) => f.deviceId === startId) ?? null;
    if (ownBefore?.file.header && ownBefore.file.header.deviceId === ownBefore.deviceId) {
      const idn = await identity.get();
      const reason: RotationAtSync | null =
        ownBefore.file.header.saveNo > idn.saveNumber
          ? 'cloudSaveNoAhead'
          : ownBefore.file.hash !== idn.lastUploadedHash && !ourHashes.has(ownBefore.file.hash)
            ? 'cloudFileNotOurs'
            : null;
      if (reason) {
        const { identity: next } = await identity.rotate();
        await host.rotateSession(next.deviceId, reason);
        const after = host.getLocal();
        if (after.kind !== 'active' || after.session.deviceId !== next.deviceId) {
          throw new StepError('rotate', { code: 'ROTATION_FAILED', message: 'host.rotateSession did not switch the session to the new device id' });
        }
        session = after.session;
        rotated = { reason, oldDeviceId: startId, newDeviceId: next.deviceId };
        notices.push(regressionRotatedNotice({ reason, oldDeviceId: startId, newDeviceId: next.deviceId }));
      }
    }
    const myId = session.deviceId;

    // 別台的檔（含換掉的舊代號）：檔頭、時鐘、解密都過關的才合併
    const remotes: CloudDoc[] = [];
    let own: DeviceFile | null = null;
    for (const f of files) {
      if (f.deviceId === myId) {
        own = f;
        continue;
      }
      const problem = headerNotice(f);
      if (problem) {
        notices.push(problem);
        continue;
      }
      const absurd = detectAbsurdClock(f.entry.path, f.file.header as LsyncHeader, now());
      if (absurd) {
        notices.push(absurd);
        continue;
      }
      const { doc, error } = await decodeFile(f.file, password);
      if (!doc) {
        notices.push(undecryptableFileNotice(f.entry.path, error ?? 'UNKNOWN'));
        continue;
      }
      remotes.push(doc);
    }
    stats.merged = remotes.length;

    // 合併、裝進畫面（A1、A46）
    let changed = false;
    let installed = false;
    let lastNotices: SyncNotice[] = [];
    for (let attempt = 1; attempt <= 3 && !installed; attempt++) {
      const state = host.getLocal();
      if (state.kind !== 'active' || state.session.deviceId !== myId) return { status: 'blocked', reason: 'localUnavailable', notices, stats };
      const basis = state.data;
      let result: ApplySyncResult;
      try {
        result = state.session.sync(basis, remotes, options.duplicateOptions);
      } catch (error) {
        // 畫面的資料還沒登記（剛改、還在存）：先存再試
        if (attempt >= 3) throw new StepError('merge', error);
        await host.flushSave();
        continue;
      }
      lastNotices = result.notices;
      if (!result.changed) {
        installed = true;
        break;
      }
      if (await host.install(basis, result)) {
        changed = true;
        installed = true;
        break;
      }
      await host.flushSave();
    }
    notices.push(...lastNotices);
    if (!installed) return { status: 'blocked', reason: 'busy', notices, stats };

    const committed = await host.waitForCommit();
    if (!committed) return { status: 'blocked', reason: 'commitFailed', notices, stats };
    if (committed.deviceId !== myId) throw new StepError('commit', { code: 'DEVICE_CHANGED', message: 'the committed state belongs to another device id' });

    // 和雲端上這台的檔不同才上傳
    const doc = cloudDocOf(committed);
    let needUpload = true;
    if (own && own.file.header) {
      const ownDoc = (await decodeFile(own.file, password)).doc;
      needUpload = !ownDoc || !deepEqual(ownDoc, doc);
    }
    if (needUpload) await uploadDeviceFile(myId, committed.retired ?? [], doc, own?.file ?? null, password, stats, notices);

    await uploadPendingSavepoints(stats);
    return { status: 'synced', changed, notices, stats, ...(rotated ? { rotated } : {}) };
  }

  function sync(): Promise<SyncOutcome> {
    const start = (): Promise<SyncOutcome> => {
      const p = lock(runSync);
      current = p;
      void p.finally(() => {
        if (current === p) current = null;
      });
      return p;
    };
    if (!current) return start();
    if (!queued) {
      const after = current;
      queued = after.then(
        () => {
          queued = null;
          return start();
        },
        () => {
          queued = null;
          return start();
        },
      );
    }
    return queued;
  }

  // ── 另一組資料：用戶的選擇 ──

  /** 身分檔記的「這台放棄的組」（不含目前這組）；讀不到時當成沒有 */
  async function abandonedSetsOf(current: DataSetId): Promise<Set<DataSetId>> {
    try {
      const list = (await identity.get()).abandonedDataSets ?? [];
      return new Set(list.filter((s) => s !== current));
    } catch {
      return new Set();
    }
  }

  /** 下載一個檔的雜湊；不存在時回 null */
  async function hashOf(path: string): Promise<string | null> {
    try {
      return await sha256Hex((await transport.get(path)).data);
    } catch (error) {
      if (codeOf(error) === 'NOT_FOUND') return null;
      throw error;
    }
  }

  /**
   * 把一個裝置檔複製到 versions/，確認複製出來的和原檔一模一樣才回 true（呼叫端這時才可以刪原檔）；
   * 原檔已經不在時回 false（不必刪）。伺服器端複製（COPY）遇到同名的檔（PRECONDITION_FAILED）換個名字再試，
   * 不當成成功；不支援 COPY 時重新下載原檔再上傳（不用之前快取的內容，那可能已經舊了）。
   */
  async function archiveFile(from: string, deviceId: DeviceId, versionNames: string[]): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const name = nextVersionFileName(deviceId, new Date(now()), versionNames);
      versionNames.push(name);
      const to = versionFilePath(name);
      let copied = false;
      if (support.copy !== false) {
        try {
          await transport.copy(from, to, { overwrite: false });
          support.copy = true;
          copied = true;
        } catch (error) {
          const code = codeOf(error);
          if (code === 'NOT_FOUND') return false;
          if (code === 'PRECONDITION_FAILED') continue;
          if (code !== 'UNSUPPORTED_METHOD') throw error;
          support.copy = false;
        }
      }
      if (!copied) {
        let fresh: Uint8Array;
        try {
          fresh = (await transport.get(from)).data;
        } catch (error) {
          if (codeOf(error) === 'NOT_FOUND') return false;
          throw error;
        }
        await transport.put(to, fresh);
      }
      // 確認：複製出來的和原檔現在的內容一樣（期間原檔被別台換掉的話，換個名字再存一次）
      const source = await hashOf(from);
      if (source === null) return false;
      if ((await hashOf(to)) === source) return true;
    }
    throw Object.assign(new Error(`could not archive ${from} into versions/ (the copy never matched the original)`), { code: 'ARCHIVE_UNVERIFIED' });
  }

  /** 雲端上不屬於 keep 這組的裝置檔：先複製一份到 versions/（確認複製好了），再刪掉 */
  async function archiveOtherSets(keep: DataSetId, stats: SyncStats, notices: SyncNotice[]): Promise<void> {
    const files = await fetchDeviceFiles(await listSyncDir(notices), stats, notices);
    const versionNames = await step('listVersions', async () => (await listOrCreate(VERSIONS_DIR)).map((e) => e.name));
    for (const f of files) {
      if (!f.file.header || f.file.header.dataSetId === keep) continue;
      const present = await step('archive', () => archiveFile(f.entry.path, f.deviceId, versionNames));
      if (present) {
        await step('archive', async () => {
          try {
            await transport.delete(f.entry.path);
          } catch (error) {
            if (codeOf(error) !== 'NOT_FOUND') throw error;
          }
        });
      }
      cache.delete(f.entry.path);
    }
  }

  async function resolveDataSetConflictInner(choice: 'useCloud' | 'useLocal'): Promise<SyncOutcome> {
    const notices: SyncNotice[] = [];
    const stats = emptyStats();
    try {
      await host.flushSave();
      if (mayCreateDirs()) await ensureSyncDirs();
      const local = host.getLocal();
      if (local.kind !== 'active') return { status: 'blocked', reason: 'localUnavailable', notices, stats };
      const mySet = local.session.head.dataSetId;
      if (choice === 'useLocal') {
        await archiveOtherSets(mySet, stats, notices);
        return { status: 'synced', changed: false, notices, stats };
      }
      // 這台以前放棄的組留下的檔不算「雲端那組」（只是沒清掉的舊檔）
      const abandoned = await abandonedSetsOf(mySet);
      const tooLarge: string[] = [];
      const files = await fetchDeviceFiles(await listSyncDir(notices), stats, notices, tooLarge);
      if (tooLarge.length > 0) return { status: 'blocked', reason: 'cloudUnreadable', notices, stats };
      const others = files.filter((f) => f.file.header && f.file.header.dataSetId !== mySet && !abandoned.has(f.file.header.dataSetId));
      if (others.length === 0) return { status: 'synced', changed: false, notices, stats };
      const blocked = await checkJoinable(others, notices);
      if (blocked) return { status: 'blocked', reason: blocked, notices, stats };
      const password = await options.password();
      const docs: CloudDoc[] = [];
      for (const f of others) {
        const { doc, error } = await decodeFile(f.file, password);
        if (!doc) {
          notices.push(undecryptableFileNotice(f.entry.path, error ?? 'UNKNOWN'));
          return { status: 'blocked', reason: error === 'LSYNC_WRONG_PASSWORD' ? 'wrongPassword' : 'cloudUnreadable', notices, stats };
        }
        docs.push(doc);
      }
      // 換一組資料＝新的裝置代號（舊的代號屬於舊那組）。代號先決定好，真的換上時才寫進身分檔
      const taken = new Set<DeviceId>([
        local.session.deviceId,
        ...(local.session.head.retired ?? []),
        ...docs.flatMap((d) => [d[SYNC_META_KEY].deviceId, ...(d[SYNC_META_KEY].retired ?? [])]),
      ]);
      let deviceId = newDeviceId();
      for (let i = 0; i < 8 && taken.has(deviceId); i++) deviceId = newDeviceId();
      const boot = bootstrapFromCloud(docs, deviceId, { join: joinCloudDocs, now });
      // 先把這台原本那組（和其他不是雲端那組）的檔移到 versions/，確定移好了才換：
      // 移到一半失敗就整個不換，下次再選一次也一樣安全；換好之後雲端上不會留著舊組的檔
      await archiveOtherSets(boot.meta.dataSetId, stats, notices);
      const adopted = await host.adopt({
        kind: 'join',
        content: withLocalOnly(boot.content as unknown as Record<string, unknown>, local.data as Record<string, unknown>),
        meta: boot.meta,
        basis: local.data,
        beforeStart: async () => {
          // 記下放棄的這組（萬一雲端還有它的檔，不會被當成「雲端那組」再換回去），再換代號（A33：先寫身分檔才寫資料檔）
          const kept = [...abandoned].filter((s) => s !== mySet && s !== boot.meta.dataSetId);
          await identity.update({ abandonedDataSets: [...kept, mySet].slice(-MAX_ABANDONED_DATA_SETS) });
          await identity.rotate(deviceId);
        },
      });
      if (adopted !== 'adopted') return { status: 'blocked', reason: adopted === 'declined' ? 'adoptDeclined' : 'busy', notices, stats };
      return { status: 'synced', started: 'join', changed: true, notices, stats };
    } catch (error) {
      const e = error instanceof StepError ? error : new StepError('resolve', error);
      return { status: NETWORK_CODES.has(e.code) ? 'offline' : 'error', step: e.step, code: e.code, message: e.message, notices, stats };
    }
  }

  async function resolveDataSetConflict(choice: 'useCloud' | 'useLocal'): Promise<SyncOutcome> {
    const resolved = await lock(() => resolveDataSetConflictInner(choice));
    if (resolved.status !== 'synced') return resolved;
    const after = await sync();
    if (after.status !== 'synced') return { ...after, notices: [...resolved.notices, ...after.notices] };
    return {
      ...after,
      ...(resolved.started ? { started: resolved.started } : {}),
      changed: after.changed || resolved.changed,
      notices: [...resolved.notices, ...after.notices],
    };
  }

  // ── 探測 ──

  async function probe(): Promise<ProbeResult> {
    return lock(async () => {
      const result: ProbeResult = { mkcol: null, put: null, propfind: null, copy: null, move: null, delete: null, errors: [] };
      const record = (op: keyof Omit<ProbeResult, 'errors'>, error: unknown) => {
        const { code, message } = errorParts(error);
        result[op] = code === 'UNSUPPORTED_METHOD' ? false : null;
        result.errors.push({ op, code, message });
      };
      const local = host.getLocal();
      const deviceId = local.kind === 'active' ? local.session.deviceId : (await identity.get()).deviceId;
      const first = probeFilePath(deviceId);
      const second = `${first}-2`;
      try {
        await mkcolIfMissing(LIFESYNC_DIR);
        await mkcolIfMissing(SYNC_DIR);
        await mkcolIfMissing(VERSIONS_DIR);
        result.mkcol = true;
        dirsReady = true;
      } catch (error) {
        record('mkcol', error);
        return result;
      }
      try {
        await transport.put(first, new TextEncoder().encode(`LifeSync probe ${new Date(now()).toISOString()}`));
        result.put = true;
      } catch (error) {
        record('put', error);
        return result;
      }
      try {
        const listing = await transport.list(SYNC_DIR);
        result.propfind = listing.items.some((e) => e.path === first);
        if (!result.propfind) result.errors.push({ op: 'propfind', code: 'BAD_RESPONSE', message: 'the probe file was not listed' });
      } catch (error) {
        record('propfind', error);
      }
      try {
        await transport.copy(first, second, { overwrite: true });
        result.copy = true;
      } catch (error) {
        record('copy', error);
      }
      try {
        await transport.move(first, second, { overwrite: true });
        result.move = true;
      } catch (error) {
        record('move', error);
      }
      let deleted = 0;
      let deleteError: unknown = null;
      for (const path of [first, second]) {
        try {
          await transport.delete(path);
          deleted += 1;
        } catch (error) {
          if (codeOf(error) !== 'NOT_FOUND') deleteError = error;
        }
      }
      if (deleteError) record('delete', deleteError);
      else result.delete = deleted > 0;
      if (result.copy !== null) support.copy = result.copy;
      if (result.move !== null) support.move = result.move;
      return result;
    });
  }

  // ── 存檔點 ──

  const store = options.savepoints ?? null;

  /**
   * 最後一次看到的雲端存檔點檔名（記憶體裡；重開 App 後要等看過一次雲端的存檔點清單才有，例如打開還原清單、連線時存檔點）。
   * 沒網路時用它來算 20 個手動存檔點的上限，避免離線時一直存、連上後超過上限。
   */
  const knownCloudSavepoints = new Set<string>();
  const rememberCloudSavepoints = (names: readonly string[]) => {
    knownCloudSavepoints.clear();
    for (const name of names) knownCloudSavepoints.add(name);
  };

  /** 本機的存檔點：live 是看得到的，deleting 是「等待刪除雲端那份」的檔名（見 LocalSavepointEntry.deleting） */
  async function localSavepoints(): Promise<{ live: LocalSavepointEntry[]; deleting: Set<string> }> {
    const entries = store ? await store.list() : [];
    return { live: entries.filter((e) => !e.deleting), deleting: new Set(entries.filter((e) => e.deleting).map((e) => e.name)) };
  }

  /** 雲端的存檔點檔名；連不上時回 null */
  async function cloudSavepointNames(): Promise<string[] | null> {
    try {
      const names = (await listOrCreate(SAVEPOINTS_DIR)).filter((e) => !e.isDir).map((e) => e.name);
      rememberCloudSavepoints(names);
      return names;
    } catch {
      return null;
    }
  }

  /** 存檔點的說明：本機有就解本機的，否則（fetchRemote 時）下載雲端的；結果快取 */
  async function infoOf(name: string, localBytes: Uint8Array | null, fetchRemote: boolean, password: string): Promise<SavepointInfo | { error: string } | null> {
    const known = savepointInfo.get(name);
    if (known) return known;
    let bytes = localBytes;
    if (!bytes && fetchRemote) {
      try {
        bytes = (await transport.get(savepointFilePath(name))).data;
      } catch (error) {
        return { error: codeOf(error) };
      }
    }
    if (!bytes) return null;
    let info: SavepointInfo | { error: string };
    try {
      info = (await decodeSavepoint(bytes, password)).info;
    } catch (error) {
      info = { error: codeOf(error) };
    }
    savepointInfo.set(name, info);
    return info;
  }

  /** 檔名 → 清單上的存檔點（含名稱） */
  async function describeSavepoint(
    name: string,
    where: { local: boolean; cloud: boolean; pending: boolean },
    fetchRemote: boolean,
    password: string,
  ): Promise<SavepointRestorePoint | null> {
    const point = savepointPointOf(name, where);
    if (!point) return null;
    const localBytes = where.local && store ? await store.read(name) : null;
    const info = await infoOf(name, localBytes, fetchRemote, password);
    if (info && 'error' in info) return { ...point, unreadable: info.error };
    if (info) return { ...point, name: info.name, nameKnown: true, onlyThisDevice: info.onlyThisDevice };
    return point;
  }

  async function deleteCloudSavepoint(name: string): Promise<void> {
    try {
      await transport.delete(savepointFilePath(name));
    } catch (error) {
      if (codeOf(error) !== 'NOT_FOUND') throw error;
    }
    knownCloudSavepoints.delete(name);
  }

  /** 自動存檔點超過 5 個（本機＋雲端合計）的刪掉；cloudNames 是 null（連不上）時只刪本機的 */
  async function pruneAutoSavepoints(cloudNames: string[] | null, keep: readonly string[]): Promise<void> {
    if (!store) return;
    const localNames = (await localSavepoints()).live.map((e) => e.name);
    const all = [...new Set([...localNames, ...(cloudNames ?? [])])];
    for (const name of selectAutoSavepointsToPrune(all, keep)) {
      if (cloudNames?.includes(name)) {
        try {
          await deleteCloudSavepoint(name);
        } catch {
          continue;
        }
      }
      if (localNames.includes(name)) await store.delete(name);
      savepointInfo.delete(name);
    }
  }

  /** 同步成功後：沒網路時建立的存檔點補傳，再整理自動存檔點 */
  async function uploadPendingSavepoints(stats: SyncStats): Promise<void> {
    if (!store) return;
    const entries = await store.list();
    // 離線時覆蓋掉的存檔點：雲端那份現在刪（刪不掉就留著記號，下次再刪）
    for (const entry of entries.filter((e) => e.deleting && parseSavepointFileName(e.name))) {
      try {
        await deleteCloudSavepoint(entry.name);
        await store.delete(entry.name);
        savepointInfo.delete(entry.name);
      } catch {
        // 下次同步再刪
      }
    }
    const pending = entries.filter((e) => e.pending && !e.deleting && parseSavepointFileName(e.name));
    if (pending.length === 0) return;
    try {
      const cloudNames = (await listOrCreate(SAVEPOINTS_DIR)).map((e) => e.name);
      rememberCloudSavepoints(cloudNames);
      for (const entry of pending) {
        const bytes = await store.read(entry.name);
        if (!bytes) continue;
        await putAtomic(savepointFilePath(entry.name), `${savepointFilePath(entry.name)}.tmp`, bytes);
        await store.setPending(entry.name, false);
        cloudNames.push(entry.name);
        stats.savepointsUploaded += 1;
      }
      await pruneAutoSavepoints(cloudNames, []);
    } catch {
      // 存檔點補傳失敗不算同步失敗：還標著等待上傳，下次同步再傳
    }
  }

  async function createSavepoint(opts: { name?: string | null; kind?: SavepointKind; replace?: string } = {}): Promise<CreateSavepointResult> {
    if (!store) return { status: 'unavailable', reason: 'noLocalStore' };
    if (host.getLocal().kind !== 'active') return { status: 'unavailable', reason: 'syncNotActive' };
    // 先同步（能連線時），存的才是合併後的內容
    return createSavepointAfter(await sync(), opts);
  }

  /** 已經同步過（synced 是那次的結果）之後建立存檔點 */
  async function createSavepointAfter(synced: SyncOutcome, opts: { name?: string | null; kind?: SavepointKind; replace?: string }): Promise<CreateSavepointResult> {
    const kind = opts.kind ?? 'manual';
    if (!store) return { status: 'unavailable', reason: 'noLocalStore' };
    return lock(async () => {
      const local = host.getLocal();
      if (local.kind !== 'active') return { status: 'unavailable', reason: 'syncNotActive' } as const;
      const online = synced.status === 'synced';
      const cloudNames = online ? await cloudSavepointNames() : null;
      // 連不上時用最後一次看到的雲端清單：離線也照樣算 20 個的上限
      const cloudKnown = cloudNames ?? [...knownCloudSavepoints];
      const { live: localEntries, deleting } = await localSavepoints();
      const visible = [...new Set([...localEntries.map((e) => e.name), ...cloudKnown])].filter((name) => !deleting.has(name));
      // 只能覆蓋手動存檔點（自動的，例如「還原前」那個，不准拿來覆蓋）
      const replacing =
        kind === 'manual' && opts.replace && parseSavepointFileName(opts.replace)?.kind === 'manual' && visible.includes(opts.replace)
          ? opts.replace
          : null;
      if (kind === 'manual' && !replacing) {
        const manual = listSavepoints(visible).filter((s) => s.kind === 'manual');
        if (manual.length >= MAX_MANUAL_SAVEPOINTS) {
          const password = await options.password();
          const points: SavepointRestorePoint[] = [];
          for (const s of manual) {
            const isLocal = localEntries.find((e) => e.name === s.name);
            const p = await describeSavepoint(s.name, { local: !!isLocal, cloud: cloudKnown.includes(s.name), pending: !!isLocal?.pending }, false, password);
            if (p) points.push(p);
          }
          return { status: 'full', manual: points, sync: synced } as const;
        }
      }
      const all = [...visible, ...deleting];

      const session = local.session;
      const nowMs = now();
      const fileName = nextSavepointFileName(session.deviceId, new Date(nowMs), kind, all);
      const info: SavepointInfo = {
        v: 1,
        name: opts.name ?? null,
        kind,
        createdAt: new Date(nowMs).toISOString(),
        deviceId: session.deviceId,
        onlyThisDevice: !online,
      };
      const password = await options.password();
      const bytes = await encodeSavepoint({
        content: stripSyncMeta(local.data),
        info,
        dataSetId: session.head.dataSetId,
        clock: session.clock.current(),
        password,
      });
      await store.write(fileName, bytes, true);
      savepointInfo.set(fileName, info);
      let uploaded = false;
      if (cloudNames) {
        try {
          await putAtomic(savepointFilePath(fileName), `${savepointFilePath(fileName)}.tmp`, bytes);
          await store.setPending(fileName, false);
          uploaded = true;
          cloudNames.push(fileName);
          knownCloudSavepoints.add(fileName);
        } catch {
          // 留在本機、等待上傳
        }
      }
      if (replacing) {
        const target = localEntries.find((e) => e.name === replacing);
        try {
          // 只在本機、還沒上傳的：直接刪；其他的連得上就連雲端一起刪
          if (!online && !target?.pending) throw Object.assign(new Error('offline'), { code: 'NETWORK' });
          await deleteSavepointInner(replacing);
        } catch {
          // 雲端那份刪不掉（沒網路等）：本機那份先刪、記下來，下次同步成功再刪雲端那份。
          // 不然新的已經存了、舊的還在，清單上會超過 20 個。
          try {
            await store.markDeleting(replacing);
            savepointInfo.delete(replacing);
          } catch {
            // 記號寫不進去：清單上會多一個，用戶可以再刪
          }
        }
      }
      if (kind === 'auto') await pruneAutoSavepoints(cloudNames, [fileName]);
      const point = (await describeSavepoint(fileName, { local: true, cloud: uploaded, pending: !uploaded }, false, password)) as SavepointRestorePoint;
      return { status: 'created', savepoint: point, uploaded, sync: synced } as const;
    });
  }

  async function listRestorePoints(opts: { fetchRemoteNames?: boolean } = {}): Promise<RestorePointList> {
    return lock(async () => {
      const password = await options.password();
      const { live: localEntries, deleting } = await localSavepoints();
      const cloudNames = await cloudSavepointNames();
      let versionNames: string[] = [];
      let cloudAvailable = cloudNames !== null;
      if (cloudAvailable) {
        try {
          versionNames = (await transport.list(VERSIONS_DIR)).items.filter((e) => !e.isDir).map((e) => e.name);
        } catch (error) {
          if (!isMissing(error)) cloudAvailable = false;
        }
      }
      // 等待刪除的（離線時被覆蓋掉的）不列出來
      const names = [...new Set([...localEntries.map((e) => e.name), ...(cloudNames ?? [])])].filter((name) => !deleting.has(name));
      const savepoints: SavepointRestorePoint[] = [];
      for (const name of names) {
        const entry = localEntries.find((e) => e.name === name);
        const p = await describeSavepoint(
          name,
          { local: !!entry, cloud: !!cloudNames?.includes(name), pending: !!entry?.pending },
          opts.fetchRemoteNames === true && cloudAvailable,
          password,
        );
        if (p) savepoints.push(p);
      }
      let legacy: LegacyRestorePointSource[] = [];
      if (options.legacyRestorePoints) {
        try {
          legacy = await options.legacyRestorePoints();
        } catch {
          legacy = [];
        }
      }
      return { points: orderRestorePoints(savepoints, versionNames, legacy), cloudAvailable };
    });
  }

  /** 讀出要還原的內容（不含 _sync） */
  async function loadRestoreContent(point: RestorePoint): Promise<unknown> {
    const password = await options.password();
    if (point.type === 'legacy') return point.load();
    if (point.type === 'version') {
      if (!parseVersionFileName(point.id)) throw new RangeError(`不是舊版檔名：${point.id}`);
      const { data } = await transport.get(versionFilePath(point.id));
      const { doc } = await decodeLsync(data, password);
      return stripSyncMeta(doc);
    }
    if (!parseSavepointFileName(point.id)) throw new RangeError(`不是存檔點檔名：${point.id}`);
    const bytes = (store ? await store.read(point.id) : null) ?? (await transport.get(savepointFilePath(point.id))).data;
    return (await decodeSavepoint(bytes, password)).content;
  }

  async function restoreFrom(point: RestorePoint): Promise<RestoreResult> {
    // 先讀出要還原的內容（讀不到就不必建「還原前」存檔點）。
    // 只在雲端的（另一台建的存檔點、舊版）連不上時下載失敗：和「還原前同步失敗」一樣給白話的說明
    let content: unknown;
    try {
      content = await lock(() => loadRestoreContent(point));
    } catch (error) {
      if (NETWORK_CODES.has(codeOf(error))) throw Object.assign(new Error(RESTORE_NEEDS_SYNC_MESSAGE), { code: RESTORE_NEEDS_SYNC });
      throw error;
    }
    if (host.getLocal().kind !== 'active') throw Object.assign(new Error('自動同步還沒開始，先不還原'), { code: 'SYNC_NOT_ACTIVE' });
    // 整份還原一定要先和雲端同步成功：沒看到另一台最新的修改就還原，那些修改之後會贏過還原（第 6 節）
    const synced = await sync();
    if (synced.status !== 'synced') throw Object.assign(new Error(RESTORE_NEEDS_SYNC_MESSAGE), { code: RESTORE_NEEDS_SYNC, sync: synced });
    const pre = await createSavepointAfter(synced, { kind: 'auto', name: PRE_RESTORE_SAVEPOINT_NAME });
    if (pre.status !== 'created') {
      throw Object.assign(new Error(`還原前沒辦法先建立自動存檔點，先不還原（技術細節：${pre.status}）`), { code: 'PRE_RESTORE_SAVEPOINT_FAILED' });
    }
    return { content, preRestore: pre.savepoint, preRestoreUploaded: pre.uploaded };
  }

  async function deleteSavepointInner(id: string): Promise<{ local: boolean; cloud: boolean }> {
    if (!parseSavepointFileName(id)) throw new RangeError(`不是存檔點檔名：${id}`);
    const entry = store ? (await store.list()).find((e) => e.name === id) : undefined;
    let cloud = false;
    if (!entry?.pending) {
      // 雲端那份先刪：刪不掉（例如沒網路）就不刪本機的，清單上還看得到、可以再試
      await deleteCloudSavepoint(id);
      cloud = true;
    }
    if (entry && store) await store.delete(id);
    savepointInfo.delete(id);
    return { local: !!entry, cloud };
  }

  async function deleteSavepoint(id: string): Promise<DeleteSavepointResult> {
    return lock(async () => {
      try {
        return { status: 'deleted', ...(await deleteSavepointInner(id)) } as const;
      } catch (error) {
        const { code, message } = errorParts(error);
        return { status: NETWORK_CODES.has(code) ? 'offline' : 'error', code, message } as const;
      }
    });
  }

  return {
    sync,
    probe,
    get support() {
      return { ...support };
    },
    resolveDataSetConflict,
    createSavepoint,
    listRestorePoints,
    restoreFrom,
    deleteSavepoint,
  };
}

/** 本機寫進資料檔的同步狀態 → 要上傳的雲端檔內容（base + _sync 去掉 base） */
export function cloudDocOf(meta: SyncMetaLocal): CloudDoc {
  return { ...meta.base, [SYNC_META_KEY]: toSharedMeta(meta) } as CloudDoc;
}
