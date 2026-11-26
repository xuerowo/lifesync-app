// 「雲端」卡片（電腦版用自己的雲端設定開著自動同步，NewSyncPanel 的 variant 'desktopUser'）裡的啟用進度（第 6 階段 §2「Desktop ON」、WP7）。
// 啟用的步驟照 nextActivationStep（src/platform/newSyncActivation.ts）：① 檢查雲端、② 第一次同步由控制器自己做（同步時）；
// ③ 檢查圖庫、④ 複製舊圖庫、⑤ 建立存檔點在這一頁開著時自動做
// （每一步這次開 App 只自動做一次；沒成功時有「再試一次」，取消了也要按「再試一次」才接著做）。
// 步驟自己做完，畫面上不列步驟、不寫每一步的名稱和說明，只有兩種情況會顯示東西：
// - 還沒做完、正在自動進行：一行小字（請先停在這一頁）；複製舊圖庫跑的時候多一行進度和「取消」。
// - 某一步沒成功、或要用戶決定：原本的訊息和按鈕（再試一次、③ 說伺服器不給大小時「不複製舊圖庫，繼續下一步」、
//   ④ 新同步圖庫裡本來就有同名、大小不一樣的圖片時「分開保留，繼續下一步」）。
// 全部做完（⑥）之後什麼都不顯示。啟用紀錄（ActivationRecord）照樣由控制器和執行者寫。
// ③④⑤ 由 newSyncActivationRunner.ts 的執行者做（每個控制器一個、放在模組裡）：離開設定頁時複製不會停，
// 回到設定頁時接上正在跑的那一步（看得到進度、「取消」照樣有用），不會再開第二個。
// 執行者只在這個元件掛著（設定頁開著）時才會自動開始下一步，所以進行中的那一行小字要用戶先停在這一頁。

import { useEffect, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { DesktopSyncStatus } from '../../platform/desktopSync.ts';
import { isProbeReset, nextActivationStep } from '../../platform/newSyncActivation.ts';
import type { ActivationStep, GalleryProbeRun } from '../../platform/newSyncActivation.ts';
import type { ActivationRecord } from '../../shared/newSyncSetting.ts';
import { galleryProbeText } from '../../domain/newSyncText.ts';
import {
  ACTIVATION_CANCEL_BUTTON,
  ACTIVATION_KEEP_SEPARATELY_BUTTON,
  ACTIVATION_KEEP_SEPARATELY_HINT,
  ACTIVATION_PROBE_BLOCKED,
  ACTIVATION_RETRY_BUTTON,
  ACTIVATION_SKIP_COPY_BUTTON,
  ACTIVATION_SKIP_COPY_HINT,
  ACTIVATION_WORKING_STUCK_TEXT,
  ACTIVATION_WORKING_TEXT,
  ACTIVATION_GALLERY_COPY_STARTING,
  galleryCopyRecordText,
} from '../../domain/newSyncEnableText.ts';
import { activationRunnerFor, galleryCopyActionFor } from './newSyncActivationRunner.ts';
import type {
  ActivationMessage as Message,
  ActivationProgressSync,
  ActivationStepResult as StepResult,
  ActivationTone as Tone,
} from './newSyncActivationRunner.ts';

export type { ActivationProgressSync };

const TONE_CLASS: Record<Tone, string> = {
  ok: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  warning: 'bg-amber-50 border-amber-200 text-amber-800',
  error: 'bg-rose-50 border-rose-200 text-rose-700',
  info: 'bg-sky-50 border-sky-200 text-sky-800',
};

const buttonClass =
  'px-4 py-2 rounded-2xl bg-white border-2 border-sky-300 text-sky-700 text-xs md:text-sm font-black hover:bg-sky-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

/** 記下來的圖庫檢查結果（這次開 App 還沒自己跑過時用） */
function recordedGalleryProbe(record: ActivationRecord | null): GalleryProbeRun | null {
  const probe = record?.galleryProbe;
  if (!probe?.result) return null;
  const status = probe.detail;
  if (status !== 'ok' && status !== 'overwrote' && status !== 'noSize' && status !== 'error') return null;
  return { status, result: probe.result };
}

function Box({ message }: { message: Message }) {
  return <p className={`p-3 rounded-2xl border text-xs md:text-sm font-bold whitespace-pre-line break-words ${TONE_CLASS[message.tone]}`}>{message.text}</p>;
}

export interface NewSyncActivationProgressProps {
  sync: ActivationProgressSync;
  status: DesktopSyncStatus;
}

const NewSyncActivationProgress = ({ sync, status }: NewSyncActivationProgressProps) => {
  const record = status.activation ?? null;
  const step = nextActivationStep(record);
  // ③④⑤ 的執行者：每個控制器一個，離開設定頁再回來還是同一個（正在跑的那一步、進度、結果都還在）
  const runner = activationRunnerFor(sync);
  const { running, progress, results } = useSyncExternalStore(runner.subscribe, runner.getState, runner.getState);

  // 啟用紀錄只有在建立同步引擎時才會讀；雲端設定沒填好時不會建，這裡先讀一次
  useEffect(() => {
    if (status.activation === null) void sync.getActivation();
    // 只在換了控制器時讀
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sync]);

  // ③④⑤ 輪到時自動做（第一次同步成功、新同步開始了才會輪到）；已經有一步在跑、或這次開 App 自動做過了就不做
  useEffect(() => {
    runner.autoRun(step, record, status.mode);
  }, [runner, step, running, status.mode, record]);

  if (status.activation === null || status.activation === undefined) return null;
  // 全部做完：什麼都不顯示
  if (step === 'completed') return null;

  const retryFor = (s: ActivationStep) => {
    if (s === 'galleryProbe') return runner.galleryProbe;
    if (s === 'galleryCopy') return runner.copy;
    return runner.savepoint;
  };

  /**
   * 正在做的那一步卡住了、或要用戶決定時，要顯示的訊息和按鈕；沒有的話（自己在做、馬上會自動開始）回 null。
   * working：這一塊旁邊還是要有「正在進行」那一行小字（複製舊圖庫跑的時候）
   */
  const detailFor = (s: ActivationStep): { node: ReactNode; working: boolean } | null => {
    if (running === s) {
      if (s !== 'galleryCopy') return null;
      return {
        working: true,
        node: (
          <div className="space-y-2">
            <Box message={{ tone: 'info', text: progress ?? ACTIVATION_GALLERY_COPY_STARTING }} />
            <button type="button" onClick={() => runner.cancel()} className={buttonClass}>
              {ACTIVATION_CANCEL_BUTTON}
            </button>
          </div>
        ),
      };
    }
    if (s === 'probe') {
      const blocked = Boolean(status.probeBlocked) || Boolean(record?.probe && !record.probe.ok && !isProbeReset(record.probe));
      return blocked ? { working: false, node: <Box message={{ tone: status.probeBlocked ? 'error' : 'info', text: ACTIVATION_PROBE_BLOCKED }} /> } : null;
    }
    if (s === 'firstSync') return null;
    let result: StepResult | null = results[s] ?? null;
    if (!result && s === 'galleryProbe') {
      const recorded = recordedGalleryProbe(record);
      if (recorded) result = { message: galleryProbeText(recorded), action: recorded.status === 'noSize' ? 'skip' : 'retry' };
    }
    if (!result && s === 'galleryCopy' && record?.galleryCopy) result = { message: galleryCopyRecordText(record.galleryCopy), action: galleryCopyActionFor(record.galleryCopy) };
    // 馬上會自動開始做；做成功了（沒有要用戶處理的）也沒有東西要顯示
    if (!result || (result.message.tone === 'ok' && !result.action)) return null;
    return {
      working: false,
      node: (
        <div className="space-y-2">
          <Box message={result.message} />
          {result.action === 'skip' && <p className="text-[11px] md:text-xs font-bold text-sky-700">{ACTIVATION_SKIP_COPY_HINT}</p>}
          {result.action === 'keepSeparately' && <p className="text-[11px] md:text-xs font-bold text-sky-700">{ACTIVATION_KEEP_SEPARATELY_HINT}</p>}
          <div className="flex flex-wrap gap-3 max-md:flex-col">
            {result.action === 'keepSeparately' && (
              <button type="button" onClick={() => void runner.keepSeparately()} disabled={running !== null} className={buttonClass}>
                {ACTIVATION_KEEP_SEPARATELY_BUTTON}
              </button>
            )}
            {result.action && (
              <button type="button" onClick={() => void retryFor(s)()} disabled={running !== null} className={buttonClass}>
                {ACTIVATION_RETRY_BUTTON}
              </button>
            )}
            {result.action === 'skip' && (
              <button type="button" onClick={() => void runner.skip()} disabled={running !== null} className={buttonClass}>
                {ACTIVATION_SKIP_COPY_BUTTON}
              </button>
            )}
          </div>
        </div>
      ),
    };
  };

  const detail = detailFor(step);
  const showWorking = !detail || detail.working;

  return (
    <div data-activation="progress" className="space-y-2">
      {showWorking && (
        <p data-activation="working" className="text-[11px] md:text-xs font-bold text-sky-700 leading-relaxed">
          {step === 'probe' || step === 'firstSync' ? ACTIVATION_WORKING_STUCK_TEXT : ACTIVATION_WORKING_TEXT}
        </p>
      )}
      {detail?.node}
    </div>
  );
};

export default NewSyncActivationProgress;
