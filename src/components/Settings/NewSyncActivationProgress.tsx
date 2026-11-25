// 「雲端同步」（電腦版用自己的雲端設定開著新同步，NewSyncPanel 的 variant 'desktopUser'）裡的啟用進度（第 6 階段 §2「Desktop ON」、WP7）。
// 清單 ①–⑥ 照 nextActivationStep（src/platform/newSyncActivation.ts）：做完的打勾、正在做的那步下面寫現在怎樣、要不要按什麼。
// ① 檢查雲端、② 第一次同步由控制器自己做（同步時）；③ 檢查圖庫、④ 複製舊圖庫、⑤ 建立存檔點在這一頁開著時自動做
// （每一步這次開 App 只自動做一次；沒成功時有「再試一次」，取消了也要按「再試一次」才接著做）。
// ③ 說伺服器不給大小（noSize）時可以選擇不複製舊圖庫（skipLegacyGalleryCopy）、繼續往下。
// 全部做完後收起來，只留 ⑥「現在可以在手機安裝正式版」和「看每一步的紀錄」。

import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Circle, Loader2, XCircle } from 'lucide-react';
import type { DesktopSync, DesktopSyncStatus } from '../../platform/desktopSync.ts';
import {
  ACTIVATION_STEPS,
  createActivationSavepoint,
  galleryCopyFinished,
  isProbeReset,
  nextActivationStep,
  runGalleryProbe,
  runLegacyGalleryCopy,
  skipLegacyGalleryCopy,
} from '../../platform/newSyncActivation.ts';
import type { ActivationStep, GalleryProbeRun } from '../../platform/newSyncActivation.ts';
import type { ActivationRecord } from '../../shared/newSyncSetting.ts';
import {
  ACTIVATION_STEP_TEXT,
  activationSavepointText,
  activationStepStateText,
  galleryProbeText,
  legacyCopyProgressText,
  legacyCopyResultText,
} from '../../domain/newSyncText.ts';
import {
  ACTIVATION_CANCEL_BUTTON,
  ACTIVATION_DONE_HEADING,
  ACTIVATION_FIRST_SYNC_WAITING,
  ACTIVATION_GALLERY_COPY_STARTING,
  ACTIVATION_GALLERY_PROBE_RUNNING,
  ACTIVATION_HIDE_STEPS,
  ACTIVATION_PROBE_BLOCKED,
  ACTIVATION_PROBE_RESET,
  ACTIVATION_PROBE_WAITING,
  ACTIVATION_PROGRESS_HEADING,
  ACTIVATION_PROGRESS_HINT,
  ACTIVATION_RETRY_BUTTON,
  ACTIVATION_SAVEPOINT_RUNNING,
  ACTIVATION_SHOW_STEPS,
  ACTIVATION_SKIP_COPY_BUTTON,
  ACTIVATION_SKIP_COPY_HINT,
  activationStepTimeText,
  galleryCopyRecordText,
} from '../../domain/newSyncEnableText.ts';

/** 啟用步驟要的控制器功能（電腦版的 DesktopSync 都有） */
export type ActivationProgressSync = Pick<DesktopSync, 'getStatus' | 'getCloudAccess' | 'createSavepoint' | 'recordActivation' | 'getActivation'>;

type Tone = 'ok' | 'warning' | 'error' | 'info';
type Message = { tone: Tone; text: string };
/** 這次開 App 某一步自己跑出來的結果；action：結果下面放哪個按鈕 */
type StepResult = { message: Message; action?: 'retry' | 'skip' };
type StepState = 'done' | 'current' | 'pending' | 'failed';

const TONE_CLASS: Record<Tone, string> = {
  ok: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  warning: 'bg-amber-50 border-amber-200 text-amber-800',
  error: 'bg-rose-50 border-rose-200 text-rose-700',
  info: 'bg-sky-50 border-sky-200 text-sky-800',
};

const buttonClass =
  'px-4 py-2 rounded-2xl bg-white border-2 border-sky-300 text-sky-700 text-xs md:text-sm font-black hover:bg-sky-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

const NUMBERS = ['①', '②', '③', '④', '⑤', '⑥'];

/** 這一步記下來的時間 */
function stepTime(record: ActivationRecord | null, step: ActivationStep): number | undefined {
  if (!record) return undefined;
  if (step === 'completed') return record.completedAt;
  return record[step]?.at;
}

/** 記下來的圖庫檢查結果（這次開 App 還沒自己跑過時用） */
function recordedGalleryProbe(record: ActivationRecord | null): GalleryProbeRun | null {
  const probe = record?.galleryProbe;
  if (!probe?.result) return null;
  const status = probe.detail;
  if (status !== 'ok' && status !== 'overwrote' && status !== 'noSize' && status !== 'error') return null;
  return { status, result: probe.result };
}

/** 正在做的那一步是不是卡住了（要用戶處理） */
function failedNow(step: ActivationStep, record: ActivationRecord | null, status: DesktopSyncStatus, results: Partial<Record<ActivationStep, StepResult>>): boolean {
  switch (step) {
    case 'probe':
      return Boolean(status.probeBlocked) || Boolean(record?.probe && !record.probe.ok && !isProbeReset(record.probe));
    case 'galleryProbe':
      return results.galleryProbe ? results.galleryProbe.action !== undefined : Boolean(record?.galleryProbe && !record.galleryProbe.ok);
    case 'galleryCopy': {
      const copy = record?.galleryCopy;
      if (results.galleryCopy) return results.galleryCopy.message.tone === 'error';
      return Boolean(copy && copy.status !== 'cancelled' && !galleryCopyFinished(copy));
    }
    case 'savepoint':
      return results.savepoint?.action === 'retry';
    default:
      return false;
  }
}

function Box({ message }: { message: Message }) {
  return <p className={`p-3 rounded-2xl border text-xs md:text-sm font-bold whitespace-pre-line break-words ${TONE_CLASS[message.tone]}`}>{message.text}</p>;
}

const StateIcon = ({ state }: { state: StepState }) =>
  state === 'done' ? (
    <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-500" />
  ) : state === 'failed' ? (
    <XCircle className="w-5 h-5 shrink-0 text-rose-500" />
  ) : state === 'current' ? (
    <Loader2 className="w-5 h-5 shrink-0 text-sky-500" />
  ) : (
    <Circle className="w-5 h-5 shrink-0 text-sky-300" />
  );

export interface NewSyncActivationProgressProps {
  sync: ActivationProgressSync;
  status: DesktopSyncStatus;
}

const NewSyncActivationProgress = ({ sync, status }: NewSyncActivationProgressProps) => {
  const record = status.activation ?? null;
  const step = nextActivationStep(record);
  const currentIndex = ACTIVATION_STEPS.indexOf(step);
  const [running, setRunning] = useState<ActivationStep | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [results, setResults] = useState<Partial<Record<ActivationStep, StepResult>>>({});
  const [expanded, setExpanded] = useState(false);
  // 每一步這次開 App 只自動做一次（StrictMode 重跑 effect 也不會做兩次）
  const autoRan = useRef(new Set<ActivationStep>());
  const abortRef = useRef<{ aborted: boolean } | null>(null);
  const runningRef = useRef(false);

  // 啟用紀錄只有在建立同步引擎時才會讀；雲端設定沒填好時不會建，這裡先讀一次
  useEffect(() => {
    if (status.activation === null) void sync.getActivation();
    // 只在換了控制器時讀
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sync]);

  const latestRecord = () => sync.getStatus().activation ?? null;
  const setResult = (s: ActivationStep, result: StepResult) => setResults((prev) => ({ ...prev, [s]: result }));

  const runStep = async (s: ActivationStep, fn: () => Promise<StepResult>) => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(s);
    try {
      setResult(s, await fn());
    } catch (error) {
      setResult(s, { message: { tone: 'error', text: `發生錯誤：${(error as { message?: string })?.message ?? String(error)}` }, action: 'retry' });
    } finally {
      runningRef.current = false;
      setRunning(null);
      setProgress(null);
      abortRef.current = null;
    }
  };

  const doGalleryProbe = () =>
    runStep('galleryProbe', async () => {
      const run = await runGalleryProbe({ controller: sync, record: latestRecord() });
      const ok = run.status === 'ok' || run.status === 'overwrote';
      return { message: galleryProbeText(run), ...(ok ? {} : { action: run.status === 'noSize' ? ('skip' as const) : ('retry' as const) }) };
    });

  const doCopy = () =>
    runStep('galleryCopy', async () => {
      const signal = { aborted: false };
      abortRef.current = signal;
      setProgress(ACTIVATION_GALLERY_COPY_STARTING);
      const run = await runLegacyGalleryCopy({ controller: sync, record: latestRecord() }, { onProgress: (p) => setProgress(legacyCopyProgressText(p)), signal });
      const r = run.status === 'ran' ? run.result : null;
      const finished = Boolean(r && (r.status === 'nothingToCopy' || (r.status === 'done' && r.failed === 0 && r.sizeMismatch.length === 0)));
      return { message: legacyCopyResultText(run), ...(finished ? {} : { action: 'retry' as const }) };
    });

  const doSavepoint = () =>
    runStep('savepoint', async () => {
      const run = await createActivationSavepoint({ controller: sync });
      const key = run.status === 'created' ? (run.uploaded ? 'created' : 'pendingUpload') : run.status;
      return { message: activationSavepointText(key), ...(run.status === 'created' ? {} : { action: 'retry' as const }) };
    });

  const doSkip = () =>
    runStep('galleryCopy', async () => {
      await skipLegacyGalleryCopy({ controller: sync });
      return { message: galleryCopyRecordText({ at: Date.now(), ok: true, status: 'skipped' }) };
    });

  // ③④⑤ 輪到時自動做（第一次同步成功、新同步開始了才會輪到）
  useEffect(() => {
    if (running || status.mode !== 'active' || autoRan.current.has(step)) return;
    if (step === 'galleryProbe' && !record?.galleryProbe) {
      autoRan.current.add(step);
      void doGalleryProbe();
    } else if (step === 'galleryCopy' && !record?.galleryCopy) {
      autoRan.current.add(step);
      void doCopy();
    } else if (step === 'savepoint' && !record?.savepoint) {
      autoRan.current.add(step);
      void doSavepoint();
    }
    // doGalleryProbe 等每次重畫都是新的函式，只看步驟和狀態
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, running, status.mode, record]);

  if (status.activation === null || status.activation === undefined) return null;

  const retryFor = (s: ActivationStep) => {
    if (s === 'galleryProbe') return doGalleryProbe;
    if (s === 'galleryCopy') return doCopy;
    return doSavepoint;
  };

  /** 正在做（或卡住）的那一步下面的說明和按鈕 */
  const currentDetail = (s: ActivationStep) => {
    if (running === s) {
      const text = s === 'galleryProbe' ? ACTIVATION_GALLERY_PROBE_RUNNING : s === 'savepoint' ? ACTIVATION_SAVEPOINT_RUNNING : (progress ?? ACTIVATION_GALLERY_COPY_STARTING);
      return (
        <div className="space-y-2">
          <Box message={{ tone: 'info', text }} />
          {s === 'galleryCopy' && (
            <button
              type="button"
              onClick={() => {
                if (abortRef.current) abortRef.current.aborted = true;
              }}
              className={buttonClass}
            >
              {ACTIVATION_CANCEL_BUTTON}
            </button>
          )}
        </div>
      );
    }
    if (s === 'probe') {
      const text = status.probeBlocked || (record?.probe && !record.probe.ok && !isProbeReset(record.probe)) ? ACTIVATION_PROBE_BLOCKED : isProbeReset(record?.probe) ? ACTIVATION_PROBE_RESET : ACTIVATION_PROBE_WAITING;
      return <Box message={{ tone: status.probeBlocked ? 'error' : 'info', text }} />;
    }
    if (s === 'firstSync') return <Box message={{ tone: 'info', text: ACTIVATION_FIRST_SYNC_WAITING }} />;
    let result: StepResult | null = results[s] ?? null;
    if (!result && s === 'galleryProbe') {
      const recorded = recordedGalleryProbe(record);
      if (recorded) result = { message: galleryProbeText(recorded), action: recorded.status === 'noSize' ? 'skip' : 'retry' };
    }
    if (!result && s === 'galleryCopy' && record?.galleryCopy) result = { message: galleryCopyRecordText(record.galleryCopy), action: 'retry' };
    // 馬上會自動開始做
    if (!result) return null;
    return (
      <div className="space-y-2">
        <Box message={result.message} />
        {result.action === 'skip' && <p className="text-[11px] md:text-xs font-bold text-sky-700">{ACTIVATION_SKIP_COPY_HINT}</p>}
        <div className="flex flex-wrap gap-3 max-md:flex-col">
          {result.action && (
            <button type="button" onClick={() => void retryFor(s)()} disabled={running !== null} className={buttonClass}>
              {ACTIVATION_RETRY_BUTTON}
            </button>
          )}
          {result.action === 'skip' && (
            <button type="button" onClick={() => void doSkip()} disabled={running !== null} className={buttonClass}>
              {ACTIVATION_SKIP_COPY_BUTTON}
            </button>
          )}
        </div>
      </div>
    );
  };

  const completed = step === 'completed';

  if (completed && !expanded) {
    return (
      <div data-activation="done" className="p-4 md:p-5 rounded-2xl bg-emerald-50/80 border border-emerald-200 space-y-2">
        <p className="flex items-center gap-2 text-sm md:text-base font-black text-emerald-800">
          <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-500" /> {ACTIVATION_DONE_HEADING}
        </p>
        <p className="text-sm md:text-base font-black text-sky-900">⑥ {ACTIVATION_STEP_TEXT.completed.title}</p>
        <p className="text-[11px] md:text-xs font-bold text-sky-700 leading-relaxed">{ACTIVATION_STEP_TEXT.completed.hint}</p>
        <button type="button" onClick={() => setExpanded(true)} className="text-xs font-black text-sky-600 underline">
          {ACTIVATION_SHOW_STEPS}
        </button>
      </div>
    );
  }

  return (
    <div data-activation="steps" className="p-4 md:p-5 rounded-2xl bg-white/70 border border-sky-100 space-y-3">
      <div className="space-y-1">
        <h3 className="text-base md:text-lg font-black text-sky-900">{completed ? ACTIVATION_DONE_HEADING : ACTIVATION_PROGRESS_HEADING}</h3>
        {!completed && <p className="text-[11px] md:text-xs font-bold text-sky-700">{ACTIVATION_PROGRESS_HINT}</p>}
      </div>
      <ol className="space-y-2">
        {ACTIVATION_STEPS.map((s, i) => {
          const state: StepState =
            i < currentIndex || completed ? 'done' : i > currentIndex ? 'pending' : running === s ? 'current' : failedNow(s, record, status, results) ? 'failed' : 'current';
          const time = state === 'done' ? activationStepTimeText(stepTime(record, s)) : '';
          const showHint = state !== 'done' || s === 'completed';
          return (
            <li key={s} data-step={s} data-state={state} className="p-3 rounded-2xl bg-white/80 border border-sky-100 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <StateIcon state={state} />
                <span className="flex-1 min-w-[12rem] text-xs md:text-sm font-black text-sky-900">
                  {NUMBERS[i]} {ACTIVATION_STEP_TEXT[s].title}
                </span>
                <span className="text-[11px] md:text-xs font-black text-sky-600">
                  {activationStepStateText(state)}
                  {time ? `（${time}）` : ''}
                </span>
              </div>
              {showHint && <p className="text-[11px] md:text-xs font-bold text-sky-700 leading-relaxed">{ACTIVATION_STEP_TEXT[s].hint}</p>}
              {(state === 'current' || state === 'failed') && currentDetail(s)}
              {state === 'done' && results[s] && s !== 'completed' && <Box message={results[s]!.message} />}
            </li>
          );
        })}
      </ol>
      {completed && (
        <button type="button" onClick={() => setExpanded(false)} className="text-xs font-black text-sky-600 underline">
          {ACTIVATION_HIDE_STEPS}
        </button>
      )}
    </div>
  );
};

export default NewSyncActivationProgress;
