// 電腦版「啟用新同步」之後的幾個步驟（第 6 階段 §2「Desktop ON」、S6、S7）：畫面這一側的邏輯，不碰 React。
//
// 步驟照順序（nextActivationStep 說下一步是哪個）：
// ① 檢查雲端（runSyncProbe）：engine.probe() 在 /LifeSync/sync/ 用探測檔試 MKCOL、PUT、PROPFIND、COPY、MOVE、DELETE。
//    MKCOL、PUT、PROPFIND 不行、或伺服器要求轉址（REDIRECT）→ 擋下，什麼都不轉換；COPY、MOVE 不支援只記下來，
//    之後每次開 App 交給引擎（options.support），省掉重試。控制器（desktopSync.ts）在第一次同步前自己呼叫，畫面不用叫
// ② 第一次同步（轉換、上傳）：控制器同步成功時自己記
// ③ 檢查圖庫（runGalleryProbe）：probeGallery。PROPFIND 不給大小 → 不複製、告訴用戶、停在這步；
//    伺服器不理 Overwrite: F（overwrote）→ 照樣複製（複製前一定先看目的地在不在），記下來（S7）
// ④ 複製舊圖庫（runLegacyGalleryCopy）：copyLegacyGallery，有進度、可以取消；再跑一次會接著做（已經有的略過）。
//    第一次同步成功、圖庫檢查過了才做。新圖庫本來就有同名、大小不一樣的（existingDiffers）不會蓋掉，
//    再跑幾次都一樣：用戶可以選「分開保留」（keepLegacyCopiesSeparately），這幾張不算失敗、往下走
// ⑤ 建立存檔點「啟用新同步」（createActivationSavepoint）
// 每一步做完經過 recordActivation（主程序的 new-sync-activation-record，合併進開關檔的 activation）記一次。
// 記不進去不會讓步驟失敗（下次開 App 會從沒記到的那步再做一次，每一步都可以重做）。

import { copyLegacyGallery, probeGallery } from './legacyGalleryCopy.ts';
import type { GalleryProbeResult, LegacyCopyProgress, LegacyCopyResult } from './legacyGalleryCopy.ts';
import type { GalleryControllerAccess } from './galleryTypes.ts';
import type { DesktopSyncStatus } from './desktopSync.ts';
import type { CreateSavepointResult, ProbeResult, SyncEngine, SyncOutcome, SyncStats } from '../sync/engine.ts';
import { galleryCopyComplete, galleryCopyUndecided, mergeActivationRecord } from '../shared/newSyncSetting.ts';
import type {
  ActivationRecord,
  ActivationRecordPatch,
  ActivationRecordResult,
  ActivationSupport,
  ActivationTarget,
  NewSyncSettingResult,
} from '../shared/newSyncSetting.ts';
import type { CloudConfig } from '../types/data.ts';

/** 「啟用新同步」那個存檔點的名稱 */
export const ACTIVATION_SAVEPOINT_NAME = '啟用新同步';

/** 把一些步驟合併進啟用紀錄；記不進去時回 null（不丟錯） */
export type RecordActivation = (patch: ActivationRecordPatch) => Promise<ActivationRecord | null>;

/** 啟用紀錄放在哪裡（電腦版是主程序的開關檔；測試給記憶體裡的） */
export interface ActivationStore {
  /** 目前的紀錄；讀不到時 null */
  get(): Promise<ActivationRecord | null>;
  record: RecordActivation;
}

/** 經過主程序 IPC 的啟用紀錄（new-sync-setting-get、new-sync-activation-record） */
export function ipcActivationStore(api: {
  newSyncSettingGet(): Promise<NewSyncSettingResult>;
  newSyncActivationRecord(patch: ActivationRecordPatch): Promise<ActivationRecordResult>;
}): ActivationStore {
  return {
    get: async () => {
      try {
        const res = await api.newSyncSettingGet();
        return res?.setting?.activation ?? null;
      } catch (error) {
        console.error('[newSyncActivation] 讀不到啟用紀錄:', error);
        return null;
      }
    },
    record: async (patch) => {
      try {
        const res = await api.newSyncActivationRecord(patch);
        if (res && res.ok === true) return res.activation;
        console.error('[newSyncActivation] 啟用紀錄寫不進去:', res && res.ok === false ? `${res.code} ${res.error}` : res);
        return null;
      } catch (error) {
        console.error('[newSyncActivation] 啟用紀錄寫不進去:', error);
        return null;
      }
    },
  };
}

/** 記憶體裡的啟用紀錄（測試用）：合併的方式照主程序（mergeActivationRecord：一步一步蓋過去；換了雲端時從頭再做） */
export function createMemoryActivationStore(
  initial: ActivationRecord = {},
  now: () => number = Date.now,
): ActivationStore & { readonly current: ActivationRecord; patches: ActivationRecordPatch[] } {
  let current: ActivationRecord = structuredClone(initial);
  const patches: ActivationRecordPatch[] = [];
  return {
    get current() {
      return current;
    },
    patches,
    get: async () => structuredClone(current),
    record: async (patch) => {
      patches.push(structuredClone(patch));
      current = mergeActivationRecord(current, structuredClone(patch), now());
      return structuredClone(current);
    },
  };
}

// ── 下一步是哪個 ─────────────────────────────────────────────────────────────

export type ActivationStep = 'probe' | 'firstSync' | 'galleryProbe' | 'galleryCopy' | 'savepoint' | 'completed';

export const ACTIVATION_STEPS: readonly ActivationStep[] = ['probe', 'firstSync', 'galleryProbe', 'galleryCopy', 'savepoint', 'completed'];

/**
 * 舊圖庫複製完成了嗎：沒東西要複製、或全部複製好（沒有失敗、大小都對；新圖庫本來就有、大小不一樣的都選了分開保留）、
 * 或用戶選了略過
 */
export function galleryCopyFinished(copy: ActivationRecord['galleryCopy']): boolean {
  if (!copy) return false;
  return copy.status === 'skipped' || galleryCopyComplete(copy);
}

/**
 * 下一步要做哪個（照 ①→⑤ 的順序，第一個還沒成功的那步）；全部做完是 'completed'。
 * 某一步失敗了（例如圖庫檢查說伺服器不給大小）就一直停在那步，不會跳過
 */
export function nextActivationStep(record: ActivationRecord | null | undefined): ActivationStep {
  if (record?.probe?.ok !== true) return 'probe';
  if (record.firstSync?.ok !== true) return 'firstSync';
  // 圖庫檢查沒通過（例如伺服器不給大小），但用戶選了不複製舊圖庫（skipped）：照樣往下走（F6）
  if (record.galleryProbe?.ok !== true && record.galleryCopy?.status !== 'skipped') return 'galleryProbe';
  if (!galleryCopyFinished(record.galleryCopy)) return 'galleryCopy';
  if (record.savepoint?.ok !== true) return 'savepoint';
  return 'completed';
}

// ── ① 檢查雲端 ──────────────────────────────────────────────────────────────

/**
 * 雲端網址或使用者名稱改了（第 6 階段 F6、WP7）：把 activation.probe 記成這個（ok: false），下一次同步前重新檢查雲端。
 * 不是「沒通過」：畫面上這步顯示成「還沒做」，不是「沒有成功」
 */
export const PROBE_RESET_DETAIL = 'configChanged';

/** 這個 probe 紀錄是不是「設定改了、等著重新檢查」（不是檢查沒通過） */
export const isProbeReset = (probe: ActivationRecord['probe'] | null | undefined): boolean =>
  Boolean(probe && probe.ok === false && probe.detail === PROBE_RESET_DETAIL);

const NETWORK_CODES = new Set(['NETWORK', 'TIMEOUT']);

const EMPTY_STATS: SyncStats = { downloaded: 0, unchanged: 0, merged: 0, uploaded: false, versionsCreated: 0, versionsPruned: 0, savepointsUploaded: 0 };

/** 擋下同步的結果裡 step 用這個（describeSyncOutcome 的 desktopUser 看到它會用檢查雲端的說法） */
export const PROBE_STEP = 'probe';

export type SyncProbeRun =
  | { status: 'ok'; result: ProbeResult; support: ActivationSupport }
  | {
      /** blocked：MKCOL、PUT、PROPFIND 不行；redirect：伺服器要求轉址；offline：連不上（下次再試，不記錄） */
      status: 'blocked' | 'redirect' | 'offline';
      result: ProbeResult;
      failure: { op: string; code: string; message: string };
      /** 給控制器記的同步結果（status 'error' 或 'offline'，step 'probe'） */
      outcome: SyncOutcome;
    };

/** 探測結果裡試出來的 COPY、MOVE 能力（null＝沒試到，不記） */
export function supportOf(result: ProbeResult): ActivationSupport {
  return {
    ...(result.copy !== null ? { copy: result.copy } : {}),
    ...(result.move !== null ? { move: result.move } : {}),
  };
}

/** 探測結果能不能開始同步（S6）；不能的話是哪個動作、什麼原因 */
export function classifyProbe(result: ProbeResult): { ok: true } | { ok: false; kind: 'blocked' | 'redirect' | 'offline'; failure: { op: string; code: string; message: string } } {
  const redirect = result.errors.find((e) => e.code === 'REDIRECT');
  if (redirect) return { ok: false, kind: 'redirect', failure: redirect };
  for (const op of ['mkcol', 'put', 'propfind'] as const) {
    if (result[op] === true) continue;
    const failure = result.errors.find((e) => e.op === op) ?? { op, code: result[op] === false ? 'UNSUPPORTED_METHOD' : 'UNKNOWN', message: `${op} did not succeed` };
    return { ok: false, kind: NETWORK_CODES.has(failure.code) ? 'offline' : 'blocked', failure };
  }
  return { ok: true };
}

const errorParts = (error: unknown): { code: string; message: string } => {
  const e = error as { code?: unknown; message?: unknown } | null;
  return { code: typeof e?.code === 'string' ? e.code : 'UNKNOWN', message: typeof e?.message === 'string' ? e.message : String(error) };
};

/**
 * ① 檢查雲端：跑 engine.probe()，判斷能不能開始同步，記進 activation.probe（連不上時不記，下次再試）。
 * 通過時把試出來的 COPY、MOVE 能力一起記下（之後開 App 交給引擎的 options.support）；
 * 有給 target（這次檢查的雲端）時也一起記：和紀錄裡的雲端不一樣時，之前的步驟從頭再做（mergeActivationRecord）
 */
export async function runSyncProbe(
  engine: Pick<SyncEngine, 'probe'>,
  ctx: { recordActivation?: RecordActivation; now?: () => number; target?: ActivationTarget },
): Promise<SyncProbeRun> {
  const now = ctx.now ?? Date.now;
  let result: ProbeResult;
  try {
    result = await engine.probe();
  } catch (error) {
    // probe 自己會接住每個動作的錯；會到這裡的是讀身分檔之類的錯
    const { code, message } = errorParts(error);
    result = { mkcol: null, put: null, propfind: null, copy: null, move: null, delete: null, errors: [{ op: 'mkcol', code, message }] };
  }
  const verdict = classifyProbe(result);
  if (verdict.ok) {
    const support = supportOf(result);
    const unsupported = (['copy', 'move'] as const).filter((op) => support[op] === false).map((op) => op.toUpperCase());
    await ctx.recordActivation?.({
      ...(ctx.target ? { target: { ...ctx.target } } : {}),
      probe: { at: now(), ok: true, detail: unsupported.length ? `不支援 ${unsupported.join('、')}` : 'ok', result, support },
    });
    return { status: 'ok', result, support };
  }
  const { kind, failure } = verdict;
  // 哪個動作沒成功寫在 message 前面（技術細節會顯示）
  const message = `${failure.op.toUpperCase()}: ${failure.message}`;
  const outcome: SyncOutcome =
    kind === 'offline'
      ? { status: 'offline', step: PROBE_STEP, code: failure.code, message, notices: [], stats: { ...EMPTY_STATS } }
      : { status: 'error', step: PROBE_STEP, code: failure.code, message, notices: [], stats: { ...EMPTY_STATS } };
  if (kind !== 'offline') {
    await ctx.recordActivation?.({ probe: { at: now(), ok: false, detail: `${failure.op.toUpperCase()} ${failure.code}`, result } });
  }
  return { status: kind, result, failure, outcome };
}

/** 擋下同步的結果是不是「檢查雲端沒通過」（不是連不上） */
export const isProbeBlock = (outcome: SyncOutcome | null | undefined): boolean => outcome?.status === 'error' && outcome.step === PROBE_STEP;

// ── 共用：控制器 ─────────────────────────────────────────────────────────────

/** 下面幾個步驟要的控制器功能（電腦版的 SyncController 都有） */
export interface ActivationControllerLike {
  getStatus(): Pick<DesktopSyncStatus, 'mode' | 'deviceId'>;
  getCloudAccess(): Promise<GalleryControllerAccess | null>;
  createSavepoint(options: { name?: string | null; replace?: string }): Promise<CreateSavepointResult | null>;
  /** 合併進啟用紀錄（控制器同時更新它記住的那份，狀態上的 activation 跟著變） */
  recordActivation: RecordActivation;
}

export interface ActivationContext {
  controller: ActivationControllerLike;
  /** 目前的啟用紀錄（判斷前面的步驟做完了沒） */
  record: ActivationRecord | null;
  now?: () => number;
}

/** 還不能做這步的原因 */
export type NotReadyReason = 'firstSyncPending' | 'galleryProbePending' | 'notActive' | 'noCloudAccess';

// ── ③ 檢查圖庫 ──────────────────────────────────────────────────────────────

export type GalleryProbeRun =
  | {
      /** ok：可以複製；overwrote：伺服器不理 Overwrite: F，照樣複製（複製前先看目的地在不在，S7）；
       *  noSize：PROPFIND 不給大小，不複製、停在這步；error：檢查時出錯（再試一次） */
      status: 'ok' | 'overwrote' | 'noSize' | 'error';
      result: GalleryProbeResult;
    }
  | { status: 'notReady'; reason: NotReadyReason };

/** probeGallery 的結果是哪種（見 GalleryProbeRun） */
export function classifyGalleryProbe(result: GalleryProbeResult): 'ok' | 'overwrote' | 'noSize' | 'error' {
  if (result.move === 'error' || result.copy === 'error') return 'error';
  if (!result.reportsSize) return 'noSize';
  if (result.move === 'overwrote' || result.copy === 'overwrote') return 'overwrote';
  return 'ok';
}

/** ③ 檢查圖庫：第一次同步成功後才做；結果記進 activation.galleryProbe（ok＝可以開始複製） */
export async function runGalleryProbe(ctx: ActivationContext, options: { tag?: string } = {}): Promise<GalleryProbeRun> {
  const now = ctx.now ?? Date.now;
  if (ctx.record?.firstSync?.ok !== true) return { status: 'notReady', reason: 'firstSyncPending' };
  if (ctx.controller.getStatus().mode !== 'active') return { status: 'notReady', reason: 'notActive' };
  const access = await ctx.controller.getCloudAccess();
  if (!access) return { status: 'notReady', reason: 'noCloudAccess' };
  const result = await probeGallery(access.transport, options.tag ? { tag: options.tag } : {});
  const status = classifyGalleryProbe(result);
  await ctx.controller.recordActivation({
    galleryProbe: { at: now(), ok: status === 'ok' || status === 'overwrote', detail: status, result },
  });
  return { status, result };
}

// ── ④ 複製舊圖庫 ────────────────────────────────────────────────────────────

export type LegacyCopyRun =
  | {
      status: 'ran';
      result: LegacyCopyResult;
      overwroteServer: boolean;
      /** 記進 activation.galleryCopy 的那份（含之前選了分開保留、這次照樣大小不一樣的 keptSeparately） */
      record: NonNullable<ActivationRecord['galleryCopy']>;
    }
  | { status: 'notReady'; reason: NotReadyReason };

/** 圖庫檢查時發現伺服器不理 Overwrite: F */
const serverOverwrote = (record: ActivationRecord | null): boolean => {
  const r = record?.galleryProbe?.result;
  return Boolean(r && (r.move === 'overwrote' || r.copy === 'overwrote'));
};

/**
 * ④ 複製舊圖庫（/gallery/ → /LifeSync/gallery/）：第一次同步成功、圖庫檢查通過後才做。
 * 有進度（onProgress）、可以取消（signal，處理完手上那張就停）；再跑一次會接著做（已經有的算 already）。
 * 結果記進 activation.galleryCopy（ok＝全部複製好、沒有失敗、大小都對）
 */
export async function runLegacyGalleryCopy(
  ctx: ActivationContext,
  options: { onProgress?: (p: LegacyCopyProgress) => void; signal?: { readonly aborted: boolean } } = {},
): Promise<LegacyCopyRun> {
  const now = ctx.now ?? Date.now;
  if (ctx.record?.firstSync?.ok !== true) return { status: 'notReady', reason: 'firstSyncPending' };
  if (ctx.record.galleryProbe?.ok !== true) return { status: 'notReady', reason: 'galleryProbePending' };
  const st = ctx.controller.getStatus();
  if (st.mode !== 'active' || !st.deviceId) return { status: 'notReady', reason: 'notActive' };
  const access = await ctx.controller.getCloudAccess();
  if (!access) return { status: 'notReady', reason: 'noCloudAccess' };
  const overwroteServer = serverOverwrote(ctx.record);
  const result = await copyLegacyGallery({
    transport: access.transport,
    masterPassword: access.masterPassword,
    deviceId: st.deviceId,
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  // 之前選了分開保留、這次照樣大小不一樣的，不用再問一次（這次才出現的要再問）
  const previouslyKept = new Set(ctx.record.galleryCopy?.keptSeparately ?? []);
  const keptSeparately = result.existingDiffers.filter((name) => previouslyKept.has(name));
  const galleryCopy: NonNullable<ActivationRecord['galleryCopy']> = {
    at: now(),
    ok: false,
    status: result.status,
    total: result.total,
    copied: result.copied,
    already: result.already,
    failed: result.failed,
    sizeMismatch: [...result.sizeMismatch],
    ...(result.existingDiffers.length ? { existingDiffers: [...result.existingDiffers] } : {}),
    ...(keptSeparately.length ? { keptSeparately } : {}),
    ...(overwroteServer ? { overwroteServer: true } : {}),
    ...(result.errors.length ? { detail: result.errors.slice(0, 3).map((e) => `${e.name ? `${e.name}：` : ''}${e.code}`).join('；') } : {}),
  };
  galleryCopy.ok = galleryCopyFinished(galleryCopy);
  await ctx.controller.recordActivation({ galleryCopy });
  return { status: 'ran', result, overwroteServer, record: galleryCopy };
}

export type KeepSeparatelyRun =
  | { status: 'kept'; names: string[]; record: NonNullable<ActivationRecord['galleryCopy']> }
  /** 沒有要決定的（紀錄裡沒有本來就有、大小不一樣的，或還有失敗、大小不對的要先「再試一次」） */
  | { status: 'nothingToDecide' };

/**
 * 用戶選了「分開保留，繼續下一步」：新圖庫本來就有同名、大小不一樣的那幾張（existingDiffers）不複製、不蓋掉，
 * 舊圖庫的留在原本的地方（清掉舊版雲端檔案時也不會刪，因為大小對不上）。記成 keptSeparately，這一步就算做完。
 * 只有其他都好了（做完、沒有失敗、這次複製的大小都對）才做：其他問題要先「再試一次」
 */
export async function keepLegacyCopiesSeparately(ctx: ActivationContext): Promise<KeepSeparatelyRun> {
  const copy = ctx.record?.galleryCopy;
  if (!copy || !galleryCopyNeedsDecision(copy)) return { status: 'nothingToDecide' };
  const undecided = galleryCopyUndecided(copy);
  const now = ctx.now ?? Date.now;
  const galleryCopy: NonNullable<ActivationRecord['galleryCopy']> = { ...copy, at: now(), keptSeparately: [...(copy.keptSeparately ?? []), ...undecided] };
  galleryCopy.ok = galleryCopyFinished(galleryCopy);
  await ctx.controller.recordActivation({ galleryCopy });
  return { status: 'kept', names: undecided, record: galleryCopy };
}

/** 這份複製紀錄是不是只差用戶決定「分開保留」（其他都好了） */
export function galleryCopyNeedsDecision(copy: ActivationRecord['galleryCopy'] | null | undefined): boolean {
  return Boolean(copy && copy.status === 'done' && (copy.failed ?? 0) === 0 && (copy.sizeMismatch?.length ?? 0) === 0 && galleryCopyUndecided(copy).length > 0);
}

/** 用戶選擇不複製舊圖庫（例如圖庫檢查說不能複製時，仍要繼續後面的步驟）：記成 skipped */
export async function skipLegacyGalleryCopy(ctx: Pick<ActivationContext, 'controller' | 'now'>): Promise<ActivationRecord | null> {
  const now = ctx.now ?? Date.now;
  return ctx.controller.recordActivation({ galleryCopy: { at: now(), ok: true, status: 'skipped' } });
}

// ── ⑤ 建立存檔點 ────────────────────────────────────────────────────────────

export type ActivationSavepointRun =
  | { status: 'created'; uploaded: boolean; result: Extract<CreateSavepointResult, { status: 'created' }> }
  /** 手動存檔點已經 20 個：要用戶選一個覆蓋（options.replace）或刪掉 */
  | { status: 'full'; result: Extract<CreateSavepointResult, { status: 'full' }> }
  | { status: 'unavailable'; reason: string };

/** ⑤ 建立存檔點「啟用新同步」；建好了記進 activation.savepoint，同時記下 completedAt（全部做完） */
export async function createActivationSavepoint(
  ctx: Pick<ActivationContext, 'controller' | 'now'>,
  options: { replace?: string } = {},
): Promise<ActivationSavepointRun> {
  const now = ctx.now ?? Date.now;
  const result = await ctx.controller.createSavepoint({ name: ACTIVATION_SAVEPOINT_NAME, ...(options.replace ? { replace: options.replace } : {}) });
  if (!result) return { status: 'unavailable', reason: 'notReady' };
  if (result.status === 'unavailable') return { status: 'unavailable', reason: result.reason };
  if (result.status === 'full') return { status: 'full', result };
  const at = now();
  await ctx.controller.recordActivation({
    savepoint: { at, ok: true, name: ACTIVATION_SAVEPOINT_NAME, detail: result.uploaded ? 'uploaded' : 'pendingUpload' },
    completedAt: at,
  });
  return { status: 'created', uploaded: result.uploaded, result };
}

// ── 雲端設定改了 ────────────────────────────────────────────────────────────

/**
 * 雲端設定的改變要不要重建連線（新同步開著時，AppDataContext 用）：只看網址、使用者名稱、應用程式密碼。
 * 主密碼不算：新同步開著時不能改（S5，改了另一台會解不開），控制器一直用啟動時的那個
 */
/**
 * 要不要重新檢查雲端（清掉 activation.probe）：網址或使用者名稱改了＝可能換了一個雲端（F6）。
 * 只改應用程式密碼還是同一個雲端，不必重新檢查
 */
export function cloudTargetChanged(prev: Partial<CloudConfig> | null | undefined, next: Partial<CloudConfig> | null | undefined): boolean {
  return (prev?.url ?? '') !== (next?.url ?? '') || (prev?.username ?? '') !== (next?.username ?? '');
}

export function cloudTransportChanged(prev: Partial<CloudConfig> | null | undefined, next: Partial<CloudConfig> | null | undefined): boolean {
  return (prev?.url ?? '') !== (next?.url ?? '') || (prev?.username ?? '') !== (next?.username ?? '') || (prev?.password ?? '') !== (next?.password ?? '');
}
