// 啟用步驟 ③ 檢查圖庫、④ 複製舊圖庫、⑤ 建立存檔點的執行者（第 6 階段 WP7 之後的修正，F12 第 3 點）。
// 不碰 React：NewSyncActivationProgress.tsx 用 useSyncExternalStore 看它的狀態、按鈕呼叫它的動作。
//
// 為什麼不放在元件的 state 裡：複製舊圖庫可能要跑很久，用戶切到別的分頁時元件會卸載，但複製不會停。
// 以前回到設定頁時元件是新的，不知道有一個複製在跑，會再開一個同時跑的複製，原本那個的「取消」也按不到了。
// 現在每個控制器（電腦版全 App 只有一個，見 detectDesktopSync）只有一個執行者，放在模組裡：
// - 同時只做一步（已經有一步在跑時，自動開始和按鈕都不會再開一個）
// - 回到設定頁時接上正在跑的那一步：看得到它的進度，「取消」照樣有用
// - 「每一步這次開 App 只自動做一次」也記在這裡（不會因為重新進設定頁又自動做一次）

import {
  createActivationSavepoint,
  galleryCopyFinished,
  galleryCopyNeedsDecision,
  keepLegacyCopiesSeparately,
  runGalleryProbe,
  runLegacyGalleryCopy,
  skipLegacyGalleryCopy,
} from '../../platform/newSyncActivation.ts';
import type { ActivationStep } from '../../platform/newSyncActivation.ts';
import type { DesktopSync, DesktopSyncStatus } from '../../platform/desktopSync.ts';
import type { ActivationRecord } from '../../shared/newSyncSetting.ts';
import { activationSavepointText, galleryProbeText, legacyCopyProgressText, legacyCopyResultText } from '../../domain/newSyncText.ts';
import { ACTIVATION_COPY_RECORD_MISSING, ACTIVATION_GALLERY_COPY_STARTING, galleryCopyRecordText } from '../../domain/newSyncEnableText.ts';

/** 啟用步驟要的控制器功能（電腦版的 DesktopSync 都有） */
export type ActivationProgressSync = Pick<DesktopSync, 'getStatus' | 'getCloudAccess' | 'createSavepoint' | 'recordActivation' | 'getActivation'>;

export type ActivationTone = 'ok' | 'warning' | 'error' | 'info';
export type ActivationMessage = { tone: ActivationTone; text: string };
/**
 * 這次開 App 某一步自己跑出來的結果；action：結果下面放哪個按鈕
 * （skip：再試一次＋不複製舊圖庫；keepSeparately：分開保留＋再試一次）
 */
export type ActivationStepResult = { message: ActivationMessage; action?: 'retry' | 'skip' | 'keepSeparately' };

export interface ActivationRunnerState {
  /** 正在做的那一步（同時只有一步） */
  running: ActivationStep | null;
  /** 複製舊圖庫的進度文字 */
  progress: string | null;
  /** 這次開 App 每一步最後一次的結果 */
  results: Partial<Record<ActivationStep, ActivationStepResult>>;
}

export interface ActivationRunner {
  /** 目前的狀態（沒變時是同一個物件，給 useSyncExternalStore） */
  getState(): ActivationRunnerState;
  subscribe(listener: () => void): () => void;
  /** 輪到 ③④⑤ 時自動做（第一次同步成功、新同步開始了才會輪到；每一步這次開 App 只自動做一次） */
  autoRun(step: ActivationStep, record: ActivationRecord | null, mode: DesktopSyncStatus['mode']): void;
  galleryProbe(): Promise<void>;
  copy(): Promise<void>;
  savepoint(): Promise<void>;
  /** 不複製舊圖庫，繼續下一步 */
  skip(): Promise<void>;
  /** 新圖庫本來就有同名、大小不一樣的那幾張分開保留，繼續下一步 */
  keepSeparately(): Promise<void>;
  /** 取消正在跑的複製（處理完手上那張就停） */
  cancel(): void;
}

/** 舊圖庫還沒複製完時，結果下面放哪個按鈕：只差用戶決定「分開保留」時是 keepSeparately，其他是再試一次 */
export const galleryCopyActionFor = (copy: ActivationRecord['galleryCopy'] | null | undefined): 'keepSeparately' | 'retry' =>
  galleryCopyNeedsDecision(copy) ? 'keepSeparately' : 'retry';

function createActivationRunner(sync: ActivationProgressSync): ActivationRunner {
  let state: ActivationRunnerState = { running: null, progress: null, results: {} };
  const listeners = new Set<() => void>();
  const autoRan = new Set<ActivationStep>();
  // 最近看到的 activation.reset.at（undefined＝還沒看過紀錄）
  let seenResetAt: number | null | undefined;
  let abort: { aborted: boolean } | null = null;

  const update = (patch: Partial<ActivationRunnerState>) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };
  const latestRecord = () => sync.getStatus().activation ?? null;

  const runStep = async (step: ActivationStep, fn: () => Promise<ActivationStepResult>) => {
    if (state.running) return;
    update({ running: step, progress: null });
    let result: ActivationStepResult;
    try {
      result = await fn();
    } catch (error) {
      result = { message: { tone: 'error', text: `發生錯誤：${(error as { message?: string })?.message ?? String(error)}` }, action: 'retry' };
    }
    abort = null;
    update({ running: null, progress: null, results: { ...state.results, [step]: result } });
  };

  const galleryProbe = () =>
    runStep('galleryProbe', async () => {
      const run = await runGalleryProbe({ controller: sync, record: latestRecord() });
      const ok = run.status === 'ok' || run.status === 'overwrote';
      return { message: galleryProbeText(run), ...(ok ? {} : { action: run.status === 'noSize' ? ('skip' as const) : ('retry' as const) }) };
    });

  const copy = () =>
    runStep('galleryCopy', async () => {
      const signal = { aborted: false };
      abort = signal;
      update({ progress: ACTIVATION_GALLERY_COPY_STARTING });
      const run = await runLegacyGalleryCopy(
        { controller: sync, record: latestRecord() },
        { onProgress: (p) => update({ progress: legacyCopyProgressText(p) }), signal },
      );
      const record = run.status === 'ran' ? run.record : undefined;
      return { message: legacyCopyResultText(run), ...(galleryCopyFinished(record) ? {} : { action: galleryCopyActionFor(record) }) };
    });

  const keepSeparately = () =>
    runStep('galleryCopy', async () => {
      const run = await keepLegacyCopiesSeparately({ controller: sync, record: latestRecord() });
      if (run.status === 'kept') return { message: galleryCopyRecordText(run.record) };
      // 沒有要決定的（例如紀錄已經變了）：照紀錄說現在怎樣
      const copy = latestRecord()?.galleryCopy;
      if (!copy) return { message: { tone: 'warning', text: ACTIVATION_COPY_RECORD_MISSING }, action: 'retry' };
      return { message: galleryCopyRecordText(copy), ...(galleryCopyFinished(copy) ? {} : { action: galleryCopyActionFor(copy) }) };
    });

  const savepoint = () =>
    runStep('savepoint', async () => {
      const run = await createActivationSavepoint({ controller: sync });
      const key = run.status === 'created' ? (run.uploaded ? 'created' : 'pendingUpload') : run.status;
      return { message: activationSavepointText(key), ...(run.status === 'created' ? {} : { action: 'retry' as const }) };
    });

  const skip = () =>
    runStep('galleryCopy', async () => {
      await skipLegacyGalleryCopy({ controller: sync });
      return { message: galleryCopyRecordText({ at: Date.now(), ok: true, status: 'skipped' }) };
    });

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    autoRun: (step, record, mode) => {
      // 換了雲端、步驟從頭再做（activation.reset 變了）：這次開 App 之前的結果都是舊雲端的，不算數；每一步可以再自動做一次
      const resetAt = record?.reset?.at ?? null;
      if (resetAt !== seenResetAt) {
        seenResetAt = resetAt;
        autoRan.clear();
        if (!state.running && Object.keys(state.results).length > 0) update({ results: {} });
      }
      if (state.running || mode !== 'active' || autoRan.has(step)) return;
      if (step === 'galleryProbe' && !record?.galleryProbe) {
        autoRan.add(step);
        void galleryProbe();
      } else if (step === 'galleryCopy' && !record?.galleryCopy) {
        autoRan.add(step);
        void copy();
      } else if (step === 'savepoint' && !record?.savepoint) {
        autoRan.add(step);
        void savepoint();
      }
    },
    galleryProbe,
    copy,
    savepoint,
    skip,
    keepSeparately,
    cancel: () => {
      if (abort) abort.aborted = true;
    },
  };
}

/** 每個控制器一個執行者（電腦版全 App 只有一個控制器，所以這次開 App 只有一個） */
const runners = new WeakMap<ActivationProgressSync, ActivationRunner>();

/** 這個控制器的啟用步驟執行者（第一次要時建立，之後一直用同一個） */
export function activationRunnerFor(sync: ActivationProgressSync): ActivationRunner {
  let runner = runners.get(sync);
  if (!runner) {
    runner = createActivationRunner(sync);
    runners.set(sync, runner);
  }
  return runner;
}
