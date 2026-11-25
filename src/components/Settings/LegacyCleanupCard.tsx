// 「清掉舊版雲端檔案…」（第 6 階段 S8、WP8）：設定頁「雲端同步」→「進階」裡的一塊（NewSyncPanel 的 cleanupSlot），
// 只在安裝版的電腦用自己的雲端設定開著新同步時顯示（SettingsView 放進去；主程序也只在那時才有處理程序）。
//
// 流程：按「清掉舊版雲端檔案…」→ 主程序列出雲端、算計畫（legacyCleanupPlan）→ 顯示
//   ① 還不能清的原因（tooSoon 附最早可以清的時間）② 會刪幾個、多大、每一種各幾個 ③ 會留著的檔和原因
//   （啟用時選了不複製舊圖庫的話，另外說明 gallery 裡的圖片為什麼大多留著）
// → 條件都符合時按「刪除這些檔案…」→ 畫面確認（預設不刪）→ 主程序再跳 Windows 視窗最後確認（預設取消）
// → 一個一個刪 → 顯示結果（刪了、這次不刪、失敗；只清一部分時說明原因）。
// 權杖只能用一次：刪完（或取消）之後要再按「重新檢查」才會有新的計畫。
// 文字都在 src/domain/legacyCleanupText.ts。
import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import {
  CLEANUP_BLOCKED_HEADING, CLEANUP_CANCELLED_TEXT, CLEANUP_CLOSE_BUTTON, CLEANUP_DELETE_BUTTON, CLEANUP_EXECUTE_RUNNING,
  CLEANUP_GALLERY_FOLDER_NOTE, CLEANUP_GALLERY_SKIPPED_NOTE, CLEANUP_INTRO, CLEANUP_KEPT_REASON_TEXT, CLEANUP_NOT_AVAILABLE_TEXT, CLEANUP_NOTHING_TEXT,
  CLEANUP_OPEN_BUTTON, CLEANUP_PLAN_RUNNING, CLEANUP_RECHECK_BUTTON, CLEANUP_TITLE,
  cleanupBlockerText, cleanupErrorText, cleanupFailedLine, cleanupKeptHeading, cleanupKeptMoreText, cleanupKindLines,
  cleanupResultHeadline, cleanupSkippedLine, cleanupSummaryText, confirmCleanupMessage,
} from '../../domain/legacyCleanupText.ts';
import { summarizeCleanupItems } from '../../shared/legacyCleanup.ts';
import type { CleanupPlan } from '../../shared/legacyCleanup.ts';
import type { ElectronAPI } from '../../types/electronApi.ts';
import { confirmDestructive } from '../../utils/nativeDialogs.ts';

/** 留著的檔太多時，只列前面這麼多個 */
const KEPT_LIST_LIMIT = 20;

type Tone = 'ok' | 'warning' | 'error';
type Message = { tone: Tone; lines: string[] };

const TONE_CLASS: Record<Tone, string> = {
  ok: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  warning: 'bg-amber-50 border-amber-200 text-amber-800',
  error: 'bg-rose-50 border-rose-200 text-rose-700',
};

const buttonClass =
  'px-4 py-2 rounded-2xl bg-white border-2 border-sky-300 text-sky-700 text-xs md:text-sm font-black hover:bg-sky-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
const dangerButtonClass =
  'px-4 py-2 rounded-2xl bg-white border-2 border-rose-300 text-rose-700 text-xs md:text-sm font-black hover:bg-rose-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
const BUTTON_ROW = 'flex flex-wrap gap-3 max-md:flex-col';
const LIST_CLASS = 'list-disc pl-5 space-y-1 break-all';

interface LegacyCleanupCardProps {
  /** 主程序的兩個功能（沒有時只顯示說明、按鈕不能按） */
  api: Partial<Pick<ElectronAPI, 'legacyCleanupPlan' | 'legacyCleanupExecute'>> | undefined;
  /** 其他動作進行中時傳 true，按鈕不能按 */
  disabled?: boolean;
  /** 測試用：畫面上的確認（預設 confirmDestructive：預設按鈕是「取消」；按「取消」＝不刪） */
  confirmAction?: (message: string) => boolean;
}

const errorMessageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const LegacyCleanupCard = ({ api, disabled = false, confirmAction = (message) => confirmDestructive(message) }: LegacyCleanupCardProps) => {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'plan' | 'execute' | null>(null);
  const [plan, setPlan] = useState<CleanupPlan | null>(null);
  const [message, setMessage] = useState<Message | null>(null);

  const available = Boolean(api?.legacyCleanupPlan && api?.legacyCleanupExecute);

  const runPlan = async () => {
    if (!api?.legacyCleanupPlan || busy) return;
    setOpen(true);
    setBusy('plan');
    setPlan(null);
    setMessage(null);
    try {
      const result = await api.legacyCleanupPlan();
      if (result.ok) setPlan(result.plan);
      else setMessage({ tone: 'error', lines: [cleanupErrorText(result.code, result.error)] });
    } catch (error) {
      setMessage({ tone: 'error', lines: [cleanupErrorText('IPC_ERROR', errorMessageOf(error))] });
    } finally {
      setBusy(null);
    }
  };

  const runExecute = async () => {
    if (!api?.legacyCleanupExecute || busy || !plan?.token) return;
    const summary = summarizeCleanupItems(plan.items);
    if (!confirmAction(confirmCleanupMessage(summary))) return;
    const token = plan.token;
    setBusy('execute');
    setMessage(null);
    try {
      const result = await api.legacyCleanupExecute(token);
      // 權杖用過了（不管結果）：要再清就重新檢查
      setPlan(null);
      if (!result.ok) {
        setMessage({ tone: 'error', lines: [cleanupErrorText(result.code, result.error)] });
      } else if (result.status === 'cancelled') {
        setMessage({ tone: 'warning', lines: [CLEANUP_CANCELLED_TEXT] });
      } else {
        setMessage({
          tone: result.status === 'done' ? 'ok' : 'warning',
          lines: [
            cleanupResultHeadline(result.status, result.deleted.length, result.failed.length > 0),
            ...result.failed.map((f) => cleanupFailedLine(f.path, f.code, f.error)),
            ...result.skipped.map((s) => cleanupSkippedLine(s.path, s.reason)),
          ],
        });
      }
    } catch (error) {
      setPlan(null);
      setMessage({ tone: 'error', lines: [cleanupErrorText('IPC_ERROR', errorMessageOf(error))] });
    } finally {
      setBusy(null);
    }
  };

  const close = () => {
    setOpen(false);
    setPlan(null);
    setMessage(null);
  };

  const summary = plan ? summarizeCleanupItems(plan.items) : null;
  const blocked = Boolean(plan && plan.blockers.length > 0);
  const canDelete = Boolean(plan && plan.token && !blocked && plan.items.length > 0);
  const keptShown = plan ? plan.kept.slice(0, KEPT_LIST_LIMIT) : [];

  return (
    <div className="p-4 rounded-2xl bg-white/70 border border-sky-100 space-y-3" data-testid="legacy-cleanup-card">
      <p className="text-sm md:text-base font-black text-sky-900 flex items-center gap-2">
        <Trash2 className="w-4 h-4 text-sky-500" /> {CLEANUP_TITLE}
      </p>
      <p className="text-[11px] md:text-xs font-bold text-sky-700">{CLEANUP_INTRO}</p>
      {!available && <p className="text-[11px] md:text-xs font-bold text-amber-700">{CLEANUP_NOT_AVAILABLE_TEXT}</p>}

      <div className={BUTTON_ROW}>
        <button type="button" onClick={() => void runPlan()} disabled={disabled || !available || busy !== null} className={buttonClass}>
          {open ? CLEANUP_RECHECK_BUTTON : CLEANUP_OPEN_BUTTON}
        </button>
        {open && (
          <button type="button" onClick={close} disabled={busy !== null} className={buttonClass}>
            {CLEANUP_CLOSE_BUTTON}
          </button>
        )}
      </div>

      {busy && (
        <p role="status" className="text-xs md:text-sm font-bold text-sky-700">
          {busy === 'plan' ? CLEANUP_PLAN_RUNNING : CLEANUP_EXECUTE_RUNNING}
        </p>
      )}

      {open && plan && summary && (
        <div className="space-y-3 text-xs md:text-sm font-bold text-sky-800" data-testid="legacy-cleanup-plan">
          {blocked && (
            <div className="p-3 rounded-2xl border bg-amber-50 border-amber-200 text-amber-800 space-y-1">
              <p>{CLEANUP_BLOCKED_HEADING}</p>
              <ul className={LIST_CLASS}>
                {plan.blockers.map((blocker) => (
                  <li key={blocker}>{cleanupBlockerText(blocker, plan.earliestAt)}</li>
                ))}
              </ul>
            </div>
          )}

          {summary.count === 0 ? (
            <p>{CLEANUP_NOTHING_TEXT}</p>
          ) : (
            <div className="space-y-1">
              <p>{cleanupSummaryText(summary, blocked)}</p>
              <ul className={LIST_CLASS}>
                {cleanupKindLines(summary).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          )}

          {plan.galleryCopySkipped && (
            <p className="p-3 rounded-2xl border bg-sky-50 border-sky-200 text-sky-800" data-testid="legacy-cleanup-gallery-skipped">
              {CLEANUP_GALLERY_SKIPPED_NOTE}
            </p>
          )}

          {plan.kept.length > 0 && (
            <div className="space-y-1">
              <p>{cleanupKeptHeading(plan.kept.length)}</p>
              <ul className={`${LIST_CLASS} font-medium`}>
                {keptShown.map((kept) => (
                  <li key={kept.path}>
                    {kept.path}：{CLEANUP_KEPT_REASON_TEXT[kept.reason] ?? kept.reason}
                  </li>
                ))}
                {plan.kept.length > keptShown.length && <li>{cleanupKeptMoreText(plan.kept.length - keptShown.length)}</li>}
              </ul>
            </div>
          )}

          <p className="text-[11px] md:text-xs text-sky-700">{CLEANUP_GALLERY_FOLDER_NOTE}</p>

          {canDelete && (
            <div className={BUTTON_ROW}>
              <button type="button" onClick={() => void runExecute()} disabled={disabled || busy !== null} className={dangerButtonClass}>
                {CLEANUP_DELETE_BUTTON}
              </button>
            </div>
          )}
        </div>
      )}

      {message && (
        <div role="status" className={`p-3 rounded-2xl border text-xs md:text-sm font-bold whitespace-pre-line break-all space-y-1 ${TONE_CLASS[message.tone]}`}>
          {message.lines.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
        </div>
      )}
    </div>
  );
};

export default LegacyCleanupCard;
