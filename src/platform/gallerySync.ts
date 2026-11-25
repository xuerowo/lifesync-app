// 圖庫同步的協調者（手機版第 5 階段，第 5 階段計畫 D1、D3、D6～D10、第 2 節）。
// 實作 src/platform/galleryTypes.ts 的 GallerySync；電腦、手機共用，平台的差別都在 GalleryLocalPort 裡。
//
// 一輪（pass）做的事：
// 1. 跟控制器拿雲端存取（getCloudAccess）；沒有、或同步模式不是 active 就不做
// 2. 列 /LifeSync/gallery/（NOT_FOUND 當成空的，第一次上傳前才 MKCOL）
// 3. 列本機圖庫、算出資料用到的圖片
// 4. src/sync/galleryPlan.ts 規劃
// 5. 上傳（同時 2 張），再刪這台留下、超過 10 分鐘的暫存檔
// 6. 電腦：在背景一次一張下載缺的（D10）；手機：畫面要用時才下載，或「下載全部圖片」（D9）
//
// 上傳（D3，絕不刪除、絕不覆蓋雲端的正式檔）：
//   PUT 暫存檔 → 確認暫存檔大小 = 本機 + 44 → 看正式檔在不在（伺服器可能不理 Overwrite: F，所以 MOVE 前一定先看）
//   → MOVE（Overwrite: F）。412 → 留別人的、刪我們的暫存檔。
//   UNSUPPORTED_METHOD（伺服器不支援 MOVE）→ 這次開 App 都記住，改成：正式檔不存在（NOT_FOUND）才直接 PUT 正式檔，
//   傳完確認大小。只有這種直接 PUT 的做法，才會把「內容雜湊名、比應有的小」的正式檔重傳蓋掉（之前傳到一半斷了）。
//
// 什麼時候跑（D7）：資料同步成功之後，只在有變化（加了圖、資料用到新的圖、畫面要的圖找不到、整份還原完成）
// 或離上一輪 ≥10 分鐘時跑；markChanged() 另外在 3 秒後跑一輪（新加的圖早點上傳）。
// NETWORK／TIMEOUT／RATE_LIMITED 等 30 秒／2 分／10 分再試；AUTH_FAILED 停下（下次資料同步成功才恢復）。
// 手機進背景（pause）之後不開始新的一輪，正在傳的那張做完就停。

import { ENCRYPTED_OVERHEAD_BYTES, matchCloudName, referencedGalleryNames } from '../shared/galleryNames.ts';
import { GALLERY_DIR, LIFESYNC_DIR, galleryFilePath, galleryTempPath } from '../sync/cloudLayout.ts';
import { indexGalleryListing, isSyncableGalleryName, planGallery } from '../sync/galleryPlan.ts';
import type { GalleryCloudFinal, GalleryPlan, GalleryPlanCloudItem, PlannedDownload, PlannedUpload, TruncatedHashFinal } from '../sync/galleryPlan.ts';
import { isDeviceId } from '../sync/model.ts';
import type { SyncController } from './desktopSync.ts';
import type {
  GalleryCloudAccess,
  GalleryControllerAccess,
  GalleryDownloadAllStatus,
  GalleryEnsureResult,
  GalleryEnvironment,
  GalleryErrorCode,
  GalleryLocalPort,
  GallerySync,
  GallerySyncState,
  GallerySyncStatus,
} from './galleryTypes.ts';
import { SyncTransportError } from './syncTransport.ts';
import type { SyncTransport } from './syncTransport.ts';

// ── 可以調的數字 ──────────────────────────────────────────────────────────────

/** 離上一輪超過這麼久，資料同步成功後就算沒變化也跑一輪（D7） */
export const GALLERY_PASS_INTERVAL_MS = 10 * 60 * 1000;
/** 網路類的錯誤之後，依序等這麼久再試（D7；之後一直是最後一個） */
export const GALLERY_BACKOFF_MS: readonly number[] = [30_000, 120_000, 600_000];
/** 雲端清單記住多久（畫面要圖時用；找不到時會重新列，D6／第 2 節第 7 步） */
export const GALLERY_LISTING_CACHE_MS = 60_000;
/** 畫面要的圖在清單裡找不到時，最快多久重新列一次（很多張同時找不到時不要一直列） */
export const GALLERY_LISTING_MIN_REFRESH_MS = 5_000;
/** markChanged() 之後幾毫秒跑一輪（連續加好幾張圖只跑一次） */
export const GALLERY_CHANGE_DEBOUNCE_MS = 3_000;
/** 同時上傳幾張、同時下載幾張（D7） */
export const GALLERY_UPLOAD_CONCURRENCY = 2;
export const GALLERY_DOWNLOAD_CONCURRENCY = 2;
/** 背景下載（電腦 D10、手機的下載全部）同時只做一張，留位置給畫面要的 */
const BACKGROUND_DOWNLOAD_CONCURRENCY = 1;
/** 「下載全部圖片」要多留的空間（D9） */
export const DOWNLOAD_ALL_SPACE_MARGIN_BYTES = 200 * 1024 * 1024;
/** 「連上 Wi-Fi 時自動下載全部圖片」存在 localStorage 的位置（設定頁 WP11 寫；預設關，D9） */
export const AUTO_DOWNLOAD_ALL_STORAGE_KEY = 'lifesync.gallery.autoDownloadAll';

// ── 介面 ─────────────────────────────────────────────────────────────────────

/** 協調者用到的控制器功能 */
export type GallerySyncControllerLike = Pick<SyncController, 'getStatus' | 'subscribe' | 'currentData' | 'getCloudAccess'>;

/** 登記一個 App 事件；回傳取消登記的函式（同 phoneSync.ts 的 AppEventSource） */
export type GalleryAppEventSource = (listener: () => void) => () => void;

export interface GallerySyncTimers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
}

export interface GallerySyncDeps {
  controller: GallerySyncControllerLike;
  port: GalleryLocalPort;
  now?: () => number;
  timers?: GallerySyncTimers;
  /** 手機 App 進背景／回前景（Capacitor App 的 pause／resume）；電腦不給 */
  lifecycle?: { onPause: GalleryAppEventSource; onResume: GalleryAppEventSource } | null;
  /** 每輪之後在背景下載缺的圖（預設：電腦 true、手機 false，D10） */
  backgroundDownloads?: boolean;
  /** 雲端檔超過這個大小就不下載（TOO_LARGE；手機給記憶體上限） */
  maxDownloadBytes?: number;
  /** 手機：「連上 Wi-Fi 時自動下載全部圖片」有沒有打開（預設讀 localStorage，讀不到算關） */
  autoDownloadAll?: () => boolean;
}

/** 協調者（GallerySync 再加上給 gallerySyncInstance、除錯掛鉤、測試用的功能） */
export interface GallerySyncCoordinator extends GallerySync {
  /** 開始聽控制器（資料同步成功後跑一輪）和手機的 pause／resume；回傳取消的函式（重複呼叫回同一個） */
  attachToController(): () => void;
  /** 現在就跑一輪（正在跑時等它跑完，必要時再跑一次） */
  runPass(): Promise<void>;
  /** 最近一輪的規劃（還沒跑過是 null） */
  lastPlan(): GalleryPlan | null;
  /** 等到手上的事都做完（這一輪、排著的下載、下載全部；除錯掛鉤和測試用） */
  settled(): Promise<void>;
  /** 停掉所有計時器和監聽（測試、換控制器時用） */
  dispose(): void;
}

// ── 錯誤 ─────────────────────────────────────────────────────────────────────

interface Failure {
  code: GalleryErrorCode;
  message: string;
}

const BACKOFF_CODES = new Set<GalleryErrorCode>(['NETWORK', 'TIMEOUT', 'RATE_LIMITED']);

const failureOf = (e: unknown): Failure => {
  if (e instanceof SyncTransportError) return { code: e.code, message: e.message };
  if (e instanceof PassStop) return e.failure;
  const message = e instanceof Error ? e.message : String(e);
  return { code: 'UNKNOWN', message };
};

const codeOf = (e: unknown): GalleryErrorCode | null => (e instanceof SyncTransportError ? e.code : null);

/** 這一輪要整個停下的原因 */
class PassStop extends Error {
  readonly failure: Failure;
  /** backoff：網路類，等一下再試；auth：帳號密碼不對；paused：手機進背景；storage：雲端滿了 */
  readonly kind: 'backoff' | 'auth' | 'paused' | 'storage';
  constructor(kind: PassStop['kind'], failure: Failure) {
    super(failure.message);
    this.kind = kind;
    this.failure = failure;
  }
}

/** 這個錯誤要不要讓整輪停下（不是的話只算這一張失敗） */
const stopKindOf = (f: Failure): PassStop['kind'] | null => {
  if (BACKOFF_CODES.has(f.code)) return 'backoff';
  if (f.code === 'AUTH_FAILED') return 'auth';
  if (f.code === 'INSUFFICIENT_STORAGE') return 'storage';
  return null;
};

// ── 畫面看到的訊息（D12；正式的提示文字由 WP7 的 imagePlaceholderText.ts 決定，這裡只是備用說明）────

const ENSURE_MESSAGES: Record<Exclude<GalleryEnsureResult, { ok: true }>['reason'], string> = {
  offline: '連上網路後會自動下載',
  notInCloud: '雲端上還沒有這張圖片（等另一台同步）',
  tooLarge: '這張圖片太大，手機開不了',
  decryptFailed: '解不開（主密碼不同或檔案壞了）',
  unsafe: '這張圖片的名稱有問題，不能同步',
  metered: '用行動數據時不自動下載，點一下下載',
  disabled: '圖庫同步沒有打開',
  error: '下載失敗',
};

const notOk = (reason: Exclude<GalleryEnsureResult, { ok: true }>['reason'], detail?: string): GalleryEnsureResult => ({
  ok: false,
  reason,
  message: detail ? `${ENSURE_MESSAGES[reason]}：${detail}` : ENSURE_MESSAGES[reason],
});

const defaultTimers: GallerySyncTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

const readAutoDownloadAll = (): boolean => {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(AUTO_DOWNLOAD_ALL_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
};

/** 沒有 environment() 的平台（電腦）：當成連得上、不計流量、空間不限 */
const UNLIMITED_ENVIRONMENT: GalleryEnvironment = { connected: true, unmetered: true, freeBytes: null };

/** 雲端檔大概是幾個位元組的圖（加密大小減 44；不知道時 0） */
const approxImageBytes = (cloudSize: number | null): number => (cloudSize === null ? 0 : Math.max(0, cloudSize - ENCRYPTED_OVERHEAD_BYTES));

interface PassContext {
  access: GalleryControllerAccess;
  /** 只給 port 的部分（不含 transport；電腦要經過 IPC，函式傳不過去） */
  cloud: GalleryCloudAccess;
  deviceId: string;
}

interface ListingCache {
  at: number;
  exists: boolean;
  items: GalleryPlanCloudItem[];
  finals: Map<string, GalleryCloudFinal>;
}

interface DownloadJob {
  name: string;
  cloudName: string;
  cloudSize: number | null;
  /** 0：畫面要的（先做）；1：背景的 */
  priority: 0 | 1;
  resolve: (r: GalleryEnsureResult) => void;
  promise: Promise<GalleryEnsureResult>;
}

export function createGallerySync(deps: GallerySyncDeps): GallerySyncCoordinator {
  const { controller, port } = deps;
  const now = deps.now ?? Date.now;
  const timers = deps.timers ?? defaultTimers;
  const isPhone = port.platform === 'phone';
  const backgroundDownloads = deps.backgroundDownloads ?? port.platform === 'desktop';
  const autoDownloadAll = deps.autoDownloadAll ?? readAutoDownloadAll;

  // ── 狀態 ──
  let state: GallerySyncState = 'idle';
  let lastPassAt: number | null = null;
  let lastError: Failure | null = null;
  let plan: GalleryPlan | null = null;
  const uploadedSincePlan = new Set<string>();
  const downloadedSincePlan = new Set<string>();
  /** 下載失敗、先不再自動重試的（雲端檔大小變了才再試） */
  const failures = new Map<string, { reason: 'tooLarge' | 'decryptFailed'; cloudName: string; cloudSize: number | null }>();
  let downloadAllStatus: GalleryDownloadAllStatus | null = isPhone ? { state: 'idle', remaining: 0, remainingBytes: 0, reason: null } : null;

  // 什麼時候跑
  let dirty = false;
  let lastRefs = new Set<string>();
  let paused = false;
  let stoppedAuth = false;
  let backoffLevel = 0;
  let backoffTimer: unknown = null;
  let changeTimer: unknown = null;
  let passRunning: Promise<void> | null = null;
  let rerunRequested = false;
  let disposed = false;
  let detach: (() => void) | null = null;

  // 雲端
  /** 這次開 App：伺服器不支援 MOVE，改成直接 PUT（D3） */
  let moveUnsupported = false;
  let listing: ListingCache | null = null;
  let listingInFlight: Promise<ListingCache> | null = null;

  // 下載排隊
  const queue: DownloadJob[] = [];
  const inflight = new Map<string, DownloadJob>();
  let activeDownloads = 0;
  let activeBackground = 0;
  let downloadAllRun: Promise<GalleryDownloadAllStatus | null> | null = null;
  let downloadAllStop = false;

  // ── 狀態發布 ──
  const listeners = new Set<() => void>();
  const countFailures = (reason: 'tooLarge' | 'decryptFailed') => [...failures.values()].filter((f) => f.reason === reason).length;
  const remainingDownloads = (): PlannedDownload[] =>
    plan ? plan.downloads.filter((d) => !downloadedSincePlan.has(d.name) && !failures.has(d.name)) : [];

  const buildStatus = (): GallerySyncStatus => {
    let downloadAll = downloadAllStatus;
    if (downloadAll && downloadAll.state !== 'running') {
      // 沒在跑時，「還有幾張」照最近一輪的規劃算（設定頁顯示「還有 N 張、約 X MB」）
      const left = remainingDownloads();
      downloadAll = {
        ...downloadAll,
        remaining: left.length,
        remainingBytes: left.reduce((sum, d) => sum + approxImageBytes(d.cloudSize), 0),
      };
    }
    return {
      state,
      pendingUploads: plan ? plan.uploads.filter((u) => !uploadedSincePlan.has(u.name)).length : 0,
      missingLocal: plan ? plan.downloads.filter((d) => !downloadedSincePlan.has(d.name)).length : 0,
      missingEverywhere: plan ? plan.missingEverywhere.length : 0,
      unsafe: plan ? plan.unsafeNames.length : 0,
      tooLarge: countFailures('tooLarge'),
      decryptFailed: countFailures('decryptFailed'),
      lastPassAt,
      lastError: lastError ? { code: lastError.code, message: lastError.message } : null,
      downloadAll,
    };
  };
  let status = buildStatus();
  const publish = () => {
    status = buildStatus();
    for (const l of [...listeners]) l();
  };
  const setState = (next: GallerySyncState) => {
    state = next;
    publish();
  };

  // ── 雲端存取 ──

  const getContext = async (): Promise<PassContext | null> => {
    const st = controller.getStatus();
    if (st.mode !== 'active' || !st.deviceId || !isDeviceId(st.deviceId)) return null;
    let access: GalleryControllerAccess | null;
    try {
      access = await controller.getCloudAccess();
    } catch {
      access = null;
    }
    if (!access) return null;
    return { access, cloud: { connection: access.connection, masterPassword: access.masterPassword }, deviceId: st.deviceId };
  };

  const fetchListing = (transport: SyncTransport): Promise<ListingCache> => {
    if (listingInFlight) return listingInFlight;
    const run = (async (): Promise<ListingCache> => {
      let items: GalleryPlanCloudItem[] = [];
      let exists = true;
      try {
        const res = await transport.list(GALLERY_DIR);
        items = res.items.map((i) => ({ name: i.name, isDir: i.isDir, size: i.size, lastModified: i.lastModified }));
      } catch (e) {
        if (codeOf(e) !== 'NOT_FOUND') throw e;
        exists = false;
      }
      const cache: ListingCache = { at: now(), exists, items, finals: indexGalleryListing(items).finals };
      listing = cache;
      return cache;
    })();
    listingInFlight = run;
    void run.then(
      () => (listingInFlight = null),
      () => (listingInFlight = null),
    );
    return run;
  };

  /** 雲端上有沒有這個檔：有 → 大小（伺服器沒給時 null）；NOT_FOUND → undefined；其他錯誤丟出去 */
  const statSize = async (transport: SyncTransport, path: string): Promise<number | null | undefined> => {
    try {
      return (await transport.stat(path)).item.size;
    } catch (e) {
      if (codeOf(e) === 'NOT_FOUND') return undefined;
      throw e;
    }
  };

  /** 只刪這台自己的上傳暫存檔（路徑不對就丟錯，絕不刪別的；不存在也算刪掉了） */
  const deleteOwnTemp = async (ctx: PassContext, path: string) => {
    if (!path.startsWith(GALLERY_DIR) || !path.endsWith(`.${ctx.deviceId}.tmp`) || path.slice(GALLERY_DIR.length).includes('/')) {
      throw new Error(`不是這台的圖庫暫存檔，不刪：${path}`);
    }
    try {
      await ctx.access.transport.delete(path);
    } catch (e) {
      if (codeOf(e) !== 'NOT_FOUND') throw e;
    }
  };

  // ── 上傳 ──

  /** /LifeSync/gallery/ 不存在時建起來（上傳前才做；兩個上傳同時要時只建一次） */
  const makeDirEnsurer = (ctx: PassContext, exists: boolean) => {
    let ready: Promise<void> | null = exists ? Promise.resolve() : null;
    const mkcol = async (path: string) => {
      try {
        await ctx.access.transport.mkcol(path);
      } catch (e) {
        if (codeOf(e) !== 'ALREADY_EXISTS') throw e;
      }
    };
    return (): Promise<void> => {
      ready ??= (async () => {
        try {
          await mkcol(GALLERY_DIR);
        } catch (e) {
          if (codeOf(e) !== 'CONFLICT') throw e;
          await mkcol(LIFESYNC_DIR);
          await mkcol(GALLERY_DIR);
        }
      })();
      // 失敗時下次再試
      ready.catch(() => (ready = null));
      return ready;
    };
  };

  /** port 的失敗 → 要丟出去的錯誤（讓整輪停下的包成 PassStop） */
  const portError = (f: Failure): Error => {
    const kind = stopKindOf(f);
    if (kind) return new PassStop(kind, f);
    return Object.assign(new Error(f.message), { galleryFailure: f });
  };

  /** 直接 PUT 正式檔（伺服器不支援 MOVE 時；只在正式檔不存在時），傳完確認大小 */
  const directPut = async (ctx: PassContext, item: PlannedUpload, ensureDir: () => Promise<void>): Promise<'uploaded' | 'theirs'> => {
    const { transport } = ctx.access;
    const final = galleryFilePath(item.cloudName);
    if ((await statSize(transport, final)) !== undefined) return 'theirs';
    await ensureDir();
    const up = await port.upload({ name: item.localName, remotePath: final, access: ctx.cloud });
    // 電腦主程序上傳正式檔前會再看一次，雲端已經有了就回 ALREADY_EXISTS（別台剛傳好）
    if (!up.ok && up.code === 'ALREADY_EXISTS') return 'theirs';
    if (!up.ok) throw portError(up);
    const size = await statSize(transport, final);
    if (size !== null && size !== item.expectedCloudSize) {
      throw portError({ code: 'BAD_RESPONSE', message: `上傳後雲端的大小不對（${size ?? '不存在'}，應該是 ${item.expectedCloudSize}）：${item.name}` });
    }
    return 'uploaded';
  };

  /** 上傳一張（D3） */
  const uploadOne = async (ctx: PassContext, item: PlannedUpload, ensureDir: () => Promise<void>): Promise<'uploaded' | 'theirs'> => {
    if (moveUnsupported) return directPut(ctx, item, ensureDir);
    const { transport } = ctx.access;
    const temp = galleryTempPath(item.cloudName, ctx.deviceId);
    const final = galleryFilePath(item.cloudName);
    await ensureDir();
    const up = await port.upload({ name: item.localName, remotePath: temp, access: ctx.cloud });
    if (!up.ok) throw portError(up);
    // 暫存檔要完整（伺服器收到的和本機加密後的一樣大），才可以換成正式檔
    const tempSize = await statSize(transport, temp);
    if (up.encryptedBytes !== item.expectedCloudSize || (tempSize !== null && tempSize !== item.expectedCloudSize)) {
      await deleteOwnTemp(ctx, temp);
      throw portError({
        code: 'BAD_RESPONSE',
        message: `上傳的暫存檔大小不對（${tempSize ?? up.encryptedBytes}，應該是 ${item.expectedCloudSize}）：${item.name}`,
      });
    }
    // 正式檔已經有了（別台剛傳完）：留別人的。伺服器可能不理 Overwrite: F，所以一定先看
    if ((await statSize(transport, final)) !== undefined) {
      await deleteOwnTemp(ctx, temp);
      return 'theirs';
    }
    try {
      await transport.move(temp, final, { overwrite: false });
      return 'uploaded';
    } catch (e) {
      const code = codeOf(e);
      if (code === 'PRECONDITION_FAILED') {
        await deleteOwnTemp(ctx, temp);
        return 'theirs';
      }
      if (code === 'UNSUPPORTED_METHOD') {
        moveUnsupported = true;
        await deleteOwnTemp(ctx, temp);
        return directPut(ctx, item, ensureDir);
      }
      throw e;
    }
  };

  /**
   * 重傳「內容雜湊名、比應有的小」的正式檔（只在直接 PUT 的做法裡，D3 的例外、C5）：
   * 本機檔的 SHA-256 開頭要真的是檔名裡的雜湊，PUT 前再看一次大小還是太小
   */
  const repairTruncated = async (ctx: PassContext, item: TruncatedHashFinal): Promise<boolean> => {
    const { transport } = ctx.access;
    const final = galleryFilePath(item.cloudName);
    const hash = await port.hash(item.localName);
    if (!hash.ok) throw portError(hash);
    if (!hash.sha256.toLowerCase().startsWith(item.hash16)) return false;
    const size = await statSize(transport, final);
    if (size === undefined || size === null || size >= item.expectedSize) return false;
    const up = await port.upload({ name: item.localName, remotePath: final, access: ctx.cloud });
    // 主程序自己也會檢查一次（雜湊對得上、而且真的太小才准蓋），不准時回 ALREADY_EXISTS
    if (!up.ok && up.code === 'ALREADY_EXISTS') return false;
    if (!up.ok) throw portError(up);
    const after = await statSize(transport, final);
    if (after !== null && after !== item.expectedSize) {
      throw portError({ code: 'BAD_RESPONSE', message: `重傳後雲端的大小還是不對（${after ?? '不存在'}）：${item.name}` });
    }
    return true;
  };

  /** 一個個做（同時 concurrency 個）；遇到要整輪停下的錯誤時不再開始新的，做完手上的就丟出那個錯誤 */
  const runLimited = async <T>(items: readonly T[], concurrency: number, work: (item: T) => Promise<void>): Promise<number> => {
    let next = 0;
    let stop: PassStop | null = null;
    let itemFailures = 0;
    const worker = async () => {
      while (next < items.length && !stop) {
        if (paused) {
          stop = new PassStop('paused', { code: 'UNKNOWN', message: 'App 進背景，這一輪先停' });
          break;
        }
        const item = items[next++];
        try {
          await work(item);
        } catch (e) {
          if (e instanceof PassStop) {
            stop ??= e;
            break;
          }
          const f = (e as { galleryFailure?: Failure }).galleryFailure ?? failureOf(e);
          const kind = stopKindOf(f);
          if (kind) {
            stop ??= new PassStop(kind, f);
            break;
          }
          itemFailures += 1;
          lastError = f;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    if (stop) throw stop;
    return itemFailures;
  };

  // ── 一輪 ──

  const scheduleBackoff = () => {
    if (backoffTimer !== null) timers.clearTimeout(backoffTimer);
    const delay = GALLERY_BACKOFF_MS[Math.min(backoffLevel, GALLERY_BACKOFF_MS.length - 1)];
    backoffLevel += 1;
    backoffTimer = timers.setTimeout(() => {
      backoffTimer = null;
      if (!paused && !stoppedAuth && !disposed) void pass();
    }, delay);
    setState('backoff');
  };

  const clearBackoffTimer = () => {
    if (backoffTimer !== null) timers.clearTimeout(backoffTimer);
    backoffTimer = null;
  };

  /** 整輪停下的錯誤怎麼處理 */
  const onStop = (stop: PassStop) => {
    dirty = true;
    if (stop.kind === 'paused') {
      setState('disabled');
      return;
    }
    lastError = stop.failure;
    if (stop.kind === 'auth') {
      stoppedAuth = true;
      clearBackoffTimer();
      setState('stopped');
    } else if (stop.kind === 'backoff') {
      scheduleBackoff();
    } else {
      setState('idle');
    }
  };

  /** 丟掉雲端檔大小變了的「下載失敗」紀錄（換了一份新的就再試） */
  const forgetChangedFailures = (finals: Map<string, GalleryCloudFinal>) => {
    for (const [name, f] of failures) {
      const final = finals.get(f.cloudName);
      if (!final || final.size !== f.cloudSize) failures.delete(name);
    }
  };

  const makePlan = async (ctx: PassContext): Promise<{ plan: GalleryPlan; cache: ListingCache; refs: string[] }> => {
    const cache = await fetchListing(ctx.access.transport);
    const local = await port.list();
    if (!local.ok) throw portError(local);
    const files = local.ok ? local.files : [];
    const refs = referencedGalleryNames(controller.currentData());
    const next = planGallery({ referenced: refs, local: files, cloud: cache.items, deviceId: ctx.deviceId, now: now() });
    plan = next;
    uploadedSincePlan.clear();
    downloadedSincePlan.clear();
    forgetChangedFailures(next.finals);
    return { plan: next, cache, refs };
  };

  const runPassOnce = async (): Promise<void> => {
    if (disposed) return;
    if (paused) {
      setState('disabled');
      return;
    }
    if (stoppedAuth) {
      setState('stopped');
      return;
    }
    const ctx = await getContext();
    if (!ctx) {
      setState('disabled');
      return;
    }
    setState('running');
    let itemFailures = 0;
    let made: Awaited<ReturnType<typeof makePlan>>;
    try {
      made = await makePlan(ctx);
      lastRefs = new Set(made.refs);
      publish();
      const ensureDir = makeDirEnsurer(ctx, made.cache.exists);
      const touched = new Set<string>();
      itemFailures += await runLimited(made.plan.uploads, GALLERY_UPLOAD_CONCURRENCY, async (item) => {
        touched.add(item.cloudName);
        await uploadOne(ctx, item, ensureDir);
        uploadedSincePlan.add(item.name);
        publish();
      });
      // 直接 PUT 的做法：重傳傳到一半的內容雜湊名正式檔
      if (moveUnsupported && made.plan.truncatedHashFinals.length > 0) {
        itemFailures += await runLimited(made.plan.truncatedHashFinals, GALLERY_UPLOAD_CONCURRENCY, async (item) => {
          await repairTruncated(ctx, item);
        });
      }
      // 這台留下、放太久的暫存檔（這一輪剛傳過的不算，那些上面已經處理了）
      itemFailures += await runLimited(
        made.plan.staleTemps.filter((t) => !touched.has(t.cloudName)),
        1,
        async (t) => {
          await deleteOwnTemp(ctx, t.path);
        },
      );
    } catch (e) {
      if (e instanceof PassStop) onStop(e);
      else {
        const f = (e as { galleryFailure?: Failure }).galleryFailure ?? failureOf(e);
        const kind = stopKindOf(f);
        if (kind) onStop(new PassStop(kind, f));
        else {
          lastError = f;
          dirty = true;
          setState('idle');
        }
      }
      return;
    }
    lastPassAt = now();
    backoffLevel = 0;
    clearBackoffTimer();
    dirty = itemFailures > 0;
    if (itemFailures === 0) lastError = null;
    setState('idle');
    afterPass(made.plan);
  };

  const pass = (): Promise<void> => {
    if (passRunning) {
      rerunRequested = true;
      return passRunning;
    }
    const run = (async () => {
      do {
        rerunRequested = false;
        await runPassOnce();
      } while (rerunRequested && !paused && !stoppedAuth && !disposed && state !== 'backoff');
    })();
    passRunning = run;
    void run.finally(() => {
      if (passRunning === run) passRunning = null;
    });
    return run;
  };

  // ── 下載 ──

  const resultForFailure = (job: DownloadJob, f: Failure): GalleryEnsureResult => {
    switch (f.code) {
      case 'TOO_LARGE':
        failures.set(job.name, { reason: 'tooLarge', cloudName: job.cloudName, cloudSize: job.cloudSize });
        return notOk('tooLarge');
      case 'DECRYPT_FAILED':
        failures.set(job.name, { reason: 'decryptFailed', cloudName: job.cloudName, cloudSize: job.cloudSize });
        return notOk('decryptFailed');
      case 'NOT_FOUND':
        // 清單過時了（檔案被搬走）：下次重新列
        listing = null;
        return notOk('notInCloud');
      case 'UNSAFE_NAME':
        return notOk('unsafe');
      case 'NETWORK':
      case 'TIMEOUT':
      case 'RATE_LIMITED':
        dirty = true;
        return notOk('offline');
      case 'AUTH_FAILED':
        lastError = f;
        stoppedAuth = true;
        clearBackoffTimer();
        setState('stopped');
        return notOk('error', f.message);
      default:
        lastError = f;
        return notOk('error', f.message);
    }
  };

  const runDownload = async (job: DownloadJob): Promise<GalleryEnsureResult> => {
    if (paused) return notOk('disabled');
    if (stoppedAuth) return notOk('error', '雲端的帳號密碼不對，圖庫同步停了');
    const ctx = await getContext();
    if (!ctx) return notOk('disabled');
    let r;
    try {
      r = await port.download({
        name: job.name,
        remotePath: galleryFilePath(job.cloudName),
        access: ctx.cloud,
        ...(deps.maxDownloadBytes !== undefined ? { maxBytes: deps.maxDownloadBytes } : {}),
      });
    } catch (e) {
      return resultForFailure(job, failureOf(e));
    }
    if (r.ok || r.code === 'ALREADY_EXISTS_LOCAL') {
      failures.delete(job.name);
      downloadedSincePlan.add(job.name);
      return { ok: true, name: job.name };
    }
    return resultForFailure(job, r);
  };

  const pump = () => {
    while (activeDownloads < GALLERY_DOWNLOAD_CONCURRENCY) {
      let idx = queue.findIndex((j) => j.priority === 0);
      if (idx < 0 && activeBackground < BACKGROUND_DOWNLOAD_CONCURRENCY) idx = queue.findIndex((j) => j.priority === 1);
      if (idx < 0) return;
      const [job] = queue.splice(idx, 1);
      const background = job.priority === 1;
      activeDownloads += 1;
      if (background) activeBackground += 1;
      void runDownload(job)
        .catch((e: unknown) => notOk('error', failureOf(e).message))
        .then((r) => {
          activeDownloads -= 1;
          if (background) activeBackground -= 1;
          inflight.delete(job.name);
          job.resolve(r);
          publish();
          pump();
        });
    }
  };

  /** 排一張下載（同一張已經在排或在下載時用同一個；畫面要的會插到背景的前面） */
  const enqueueDownload = (d: { name: string; cloudName: string; cloudSize: number | null }, priority: 0 | 1): Promise<GalleryEnsureResult> => {
    const existing = inflight.get(d.name);
    if (existing) {
      if (priority === 0 && existing.priority === 1) existing.priority = 0;
      pump();
      return existing.promise;
    }
    let resolve!: (r: GalleryEnsureResult) => void;
    const promise = new Promise<GalleryEnsureResult>((r) => (resolve = r));
    const job: DownloadJob = { ...d, priority, resolve, promise };
    inflight.set(d.name, job);
    queue.push(job);
    pump();
    return promise;
  };

  /** 還沒開始的背景下載全部拿掉（App 進背景、網路斷了） */
  const dropBackgroundQueue = (result: GalleryEnsureResult) => {
    for (let i = queue.length - 1; i >= 0; i--) {
      const job = queue[i];
      if (job.priority !== 1) continue;
      queue.splice(i, 1);
      inflight.delete(job.name);
      job.resolve(result);
    }
  };

  /** 電腦：每輪之後在背景一次一張下載缺的（D10）。網路斷了就停，下一輪再排 */
  const queueBackgroundDownloads = (p: GalleryPlan) => {
    for (const d of p.downloads) {
      if (failures.has(d.name) || inflight.has(d.name)) continue;
      void enqueueDownload(d, 1).then((r) => {
        if (!r.ok && r.reason === 'offline') dropBackgroundQueue(r);
      });
    }
  };

  const environment = async (): Promise<GalleryEnvironment> => {
    if (!port.environment) return UNLIMITED_ENVIRONMENT;
    try {
      const r = await port.environment();
      // 讀不到時保守一點：當成用行動數據（不自動下載）
      return r.ok ? { connected: r.connected, unmetered: r.unmetered, freeBytes: r.freeBytes } : { connected: true, unmetered: false, freeBytes: null };
    } catch {
      return { connected: true, unmetered: false, freeBytes: null };
    }
  };

  /** 找畫面要的圖在雲端是哪個檔：清單太舊（60 秒）就重列；找不到時再重列一次（5 秒內列過的不再列） */
  const findInCloud = async (ctx: PassContext, name: string): Promise<{ cloudName: string; cloudSize: number | null } | null> => {
    const lookup = (c: ListingCache) => {
      const cloudName = matchCloudName(name, [...c.finals.keys()]);
      return cloudName === null ? null : { cloudName, cloudSize: c.finals.get(cloudName)?.size ?? null };
    };
    let cache = listing && now() - listing.at < GALLERY_LISTING_CACHE_MS ? listing : await fetchListing(ctx.access.transport);
    const hit = lookup(cache);
    if (hit) return hit;
    if (now() - cache.at < GALLERY_LISTING_MIN_REFRESH_MS) return null;
    cache = await fetchListing(ctx.access.transport);
    return lookup(cache);
  };

  const ensureLocal = async (name: string, options: { autoDownload?: 'always' | 'unmetered' } = {}): Promise<GalleryEnsureResult> => {
    if (!isSyncableGalleryName(name)) return notOk('unsafe');
    try {
      const st = await port.stat(name);
      if (st.ok && st.exists) return { ok: true, name };
    } catch {
      // 看不到本機有沒有：照樣試著下載（下載絕不覆蓋本機的檔）
    }
    const pending = inflight.get(name);
    if (pending) return enqueueDownload(pending, 0);
    const known = failures.get(name);
    if (known) return notOk(known.reason);
    if (paused) return notOk('disabled');
    if (stoppedAuth) return notOk('error', '雲端的帳號密碼不對，圖庫同步停了');
    const ctx = await getContext();
    if (!ctx) return notOk('disabled');
    if (options.autoDownload === 'unmetered') {
      const env = await environment();
      if (!env.connected) return notOk('offline');
      if (!env.unmetered) return notOk('metered');
    }
    let found;
    try {
      found = await findInCloud(ctx, name);
    } catch (e) {
      const f = failureOf(e);
      if (BACKOFF_CODES.has(f.code)) return notOk('offline');
      if (f.code === 'AUTH_FAILED') {
        lastError = f;
        stoppedAuth = true;
        clearBackoffTimer();
        setState('stopped');
      }
      return notOk('error', f.message);
    }
    if (!found) {
      // 資料用到、雲端還沒有：下次資料同步後再看一次
      dirty = true;
      return notOk('notInCloud');
    }
    return enqueueDownload({ name, ...found }, 0);
  };

  // ── 下載全部圖片（手機，D9）──

  const setDownloadAll = (patch: Partial<GalleryDownloadAllStatus>) => {
    if (!downloadAllStatus) return;
    downloadAllStatus = { ...downloadAllStatus, ...patch };
    publish();
  };

  const runDownloadAll = async (auto: boolean): Promise<GalleryDownloadAllStatus | null> => {
    downloadAllStop = false;
    /** 自動下載時，不符合條件就安靜地不做（不顯示「拒絕」） */
    const refuse = (reason: GalleryDownloadAllStatus['reason']) => setDownloadAll(auto ? { state: 'idle', reason: null } : { state: 'refused', reason });
    if (paused) {
      refuse('paused');
      return downloadAllStatus;
    }
    const ctx = await getContext();
    let env = await environment();
    if (!ctx || !env.connected) {
      refuse('offline');
      return downloadAllStatus;
    }
    if (!env.unmetered) {
      refuse('metered');
      return downloadAllStatus;
    }
    // 重新列清單和本機（續傳：已經有的不算）
    try {
      await makePlan(ctx);
    } catch (e) {
      const f = (e as { galleryFailure?: Failure }).galleryFailure ?? failureOf(e instanceof PassStop ? e.failure : e);
      if (f.code === 'AUTH_FAILED') onStop(new PassStop('auth', f));
      else lastError = f;
      refuse('offline');
      return downloadAllStatus;
    }
    const todo = remainingDownloads();
    let remainingBytes = todo.reduce((sum, d) => sum + approxImageBytes(d.cloudSize), 0);
    let remaining = todo.length;
    if (env.freeBytes !== null && remainingBytes + DOWNLOAD_ALL_SPACE_MARGIN_BYTES > env.freeBytes) {
      setDownloadAll({ state: 'refused', reason: 'noSpace', remaining, remainingBytes });
      return downloadAllStatus;
    }
    setDownloadAll({ state: 'running', reason: null, remaining, remainingBytes });
    for (const d of todo) {
      if (downloadAllStop) {
        setDownloadAll({ state: 'idle', reason: null });
        return downloadAllStatus;
      }
      if (paused) {
        setDownloadAll({ state: 'paused', reason: 'paused' });
        return downloadAllStatus;
      }
      // 每張下載前再看一次網路和空間
      env = await environment();
      const bytes = approxImageBytes(d.cloudSize);
      if (!env.connected) {
        setDownloadAll({ state: 'paused', reason: 'offline' });
        return downloadAllStatus;
      }
      if (!env.unmetered) {
        setDownloadAll({ state: 'paused', reason: 'metered' });
        return downloadAllStatus;
      }
      if (env.freeBytes !== null && bytes + DOWNLOAD_ALL_SPACE_MARGIN_BYTES > env.freeBytes) {
        setDownloadAll({ state: 'paused', reason: 'noSpace' });
        return downloadAllStatus;
      }
      const r = await enqueueDownload(d, 1);
      if (!r.ok && (r.reason === 'offline' || r.reason === 'disabled')) {
        setDownloadAll({ state: 'paused', reason: paused ? 'paused' : 'offline' });
        return downloadAllStatus;
      }
      remaining -= 1;
      remainingBytes = Math.max(0, remainingBytes - bytes);
      setDownloadAll({ remaining, remainingBytes });
    }
    setDownloadAll({ state: 'done', reason: null, remaining: 0, remainingBytes: 0 });
    return downloadAllStatus;
  };

  const downloadAll = (auto = false): Promise<GalleryDownloadAllStatus | null> => {
    if (!downloadAllStatus) return Promise.resolve(null);
    if (downloadAllRun) return downloadAllRun;
    const run = runDownloadAll(auto).catch((e: unknown) => {
      lastError = failureOf(e);
      setDownloadAll({ state: 'paused', reason: 'offline' });
      return downloadAllStatus;
    });
    downloadAllRun = run;
    void run.finally(() => {
      if (downloadAllRun === run) downloadAllRun = null;
    });
    return run;
  };

  /** 一輪做完之後：電腦在背景下載缺的；手機打開了自動下載時，連上 Wi-Fi 就下載全部 */
  const afterPass = (p: GalleryPlan) => {
    if (paused || disposed) return;
    if (backgroundDownloads) queueBackgroundDownloads(p);
    if (isPhone && remainingDownloads().length > 0 && autoDownloadAll()) void downloadAll(true);
  };

  // ── 什麼時候跑 ──

  const onDataSynced = () => {
    if (paused || disposed) return;
    // 資料同步成功 = 帳號密碼沒問題了
    if (stoppedAuth) {
      stoppedAuth = false;
      setState('idle');
    }
    const refs = referencedGalleryNames(controller.currentData());
    const gained = refs.some((n) => !lastRefs.has(n));
    const due = lastPassAt === null || now() - lastPassAt >= GALLERY_PASS_INTERVAL_MS;
    if (dirty || gained || due) {
      clearBackoffTimer();
      void pass();
    }
  };

  const onPause = () => {
    paused = true;
    if (changeTimer !== null) timers.clearTimeout(changeTimer);
    changeTimer = null;
    clearBackoffTimer();
    dropBackgroundQueue(notOk('disabled'));
    if (downloadAllStatus?.state === 'running') setDownloadAll({ state: 'paused', reason: 'paused' });
    if (!passRunning) setState('disabled');
  };

  const onResume = () => {
    if (!paused) return;
    paused = false;
    // 背景時停下的那輪：下次資料同步成功後再跑
    dirty = true;
    setState(stoppedAuth ? 'stopped' : 'idle');
    if (downloadAllStatus?.state === 'paused' && downloadAllStatus.reason === 'paused') void downloadAll();
  };

  return {
    getStatus: () => status,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    markChanged() {
      dirty = true;
      if (paused || stoppedAuth || disposed) return;
      if (changeTimer !== null) timers.clearTimeout(changeTimer);
      changeTimer = timers.setTimeout(() => {
        changeTimer = null;
        // 等網路恢復中：交給重試的計時器
        if (!paused && !stoppedAuth && !disposed && state !== 'backoff') void pass();
      }, GALLERY_CHANGE_DEBOUNCE_MS);
    },
    ensureLocal,
    downloadAll: () => downloadAll(false),
    stopDownloadAll() {
      downloadAllStop = true;
    },
    attachToController() {
      if (detach) return detach;
      let seenSuccessAt: number | null = null;
      const check = () => {
        const st = controller.getStatus();
        if (st.mode !== 'active') {
          if (!passRunning && state === 'idle') setState('disabled');
          return;
        }
        if (state === 'disabled' && !paused && !passRunning) setState('idle');
        if (st.lastSuccessAt !== null && st.lastSuccessAt !== seenSuccessAt && st.lastOutcome?.status === 'synced') {
          seenSuccessAt = st.lastSuccessAt;
          onDataSynced();
        }
      };
      const unsubscribe = controller.subscribe(check);
      const offPause = deps.lifecycle?.onPause(onPause) ?? null;
      const offResume = deps.lifecycle?.onResume(onResume) ?? null;
      // 接上前已經同步成功過（圖庫同步建立得比第一次同步慢）：現在就算一次
      check();
      const off = () => {
        unsubscribe();
        offPause?.();
        offResume?.();
        if (detach === off) detach = null;
      };
      detach = off;
      return off;
    },
    runPass: () => pass(),
    lastPlan: () => plan,
    async settled() {
      for (;;) {
        const waiting: Promise<unknown>[] = [...inflight.values()].map((j) => j.promise);
        if (passRunning) waiting.push(passRunning);
        if (downloadAllRun) waiting.push(downloadAllRun);
        if (waiting.length === 0) return;
        await Promise.all(waiting.map((w) => w.catch(() => undefined)));
      }
    },
    dispose() {
      disposed = true;
      detach?.();
      clearBackoffTimer();
      if (changeTimer !== null) timers.clearTimeout(changeTimer);
      changeTimer = null;
      downloadAllStop = true;
      dropBackgroundQueue(notOk('disabled'));
    },
  };
}
