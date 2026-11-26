// 「清掉沒用到的圖片…」（設定頁「雲端加密備份」→「雲端圖庫備份」小區塊裡，在「上傳圖庫」「下載圖庫」後面）：
// 只有電腦版、新同步（自動同步）關著時顯示（SettingsView 的 renderGalleryBlock 只在那時畫）。
//
// 流程：按「清掉沒用到的圖片…」→ 主程序列出這台電腦的圖庫和雲端 /gallery/、算出沒用到的圖（unusedImagesPlan）
// → 在這個小區塊裡顯示：幾張、多大、兩邊各幾張、前 24 張預覽、完整檔名清單（預設收起）
// → 按「刪除這些圖片」→ 主程序跳 Windows 視窗最後確認（預設取消；畫面這邊不再確認）→ 一張一張刪 → 顯示結果。
// 權杖只能用一次：刪完（或取消）之後要再按「重新檢查」才會有新的計畫。
// 文字都在 src/domain/unusedImagesText.ts。
import { useState } from 'react';
import type { ReactNode } from 'react';
import { Trash2 } from 'lucide-react';
import {
  UNUSED_CANCELLED_TEXT, UNUSED_CANCEL_BUTTON, UNUSED_CLOUD_NOT_CONFIGURED_TEXT, UNUSED_DELETE_BUTTON, UNUSED_EXECUTE_RUNNING,
  UNUSED_LIST_HIDE_BUTTON, UNUSED_LIST_SHOW_BUTTON, UNUSED_NOTHING_TEXT, UNUSED_NOT_AVAILABLE_TEXT, UNUSED_OPEN_BUTTON,
  UNUSED_PLAN_RUNNING, UNUSED_RECHECK_BUTTON,
  unusedCloudSkippedText, unusedErrorText, unusedFailedLine, unusedListHeading, unusedRecentKeptText, unusedResultHeadline, unusedSkippedLine,
  unusedSummaryText, unusedThumbHeading, unusedWhereLines,
} from '../../domain/unusedImagesText.ts';
import { UNUSED_IMAGES_THUMB_LIMIT } from '../../shared/unusedImages.ts';
import type { UnusedImageItem, UnusedImagesPlan } from '../../shared/unusedImages.ts';
import type { ElectronAPI } from '../../types/electronApi.ts';
import IpcImage from '../Shared/IpcImage.tsx';

type Tone = 'ok' | 'warning' | 'error';
type Message = { tone: Tone; lines: string[] };

const TONE_CLASS: Record<Tone, string> = {
  ok: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  warning: 'bg-amber-50 border-amber-200 text-amber-800',
  error: 'bg-rose-50 border-rose-200 text-rose-700',
};

const openButtonClass =
  'flex-1 md:flex-none px-6 md:px-8 py-3 md:py-4 rounded-2xl md:rounded-3xl bg-white border-2 border-rose-300 text-rose-700 font-bold hover:bg-rose-50 transition-all flex items-center justify-center gap-2 disabled:opacity-50 shadow-sm text-sm';
const smallButtonClass =
  'px-4 py-2 rounded-2xl bg-white border-2 border-sky-300 text-sky-700 text-xs md:text-sm font-black hover:bg-sky-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
const dangerButtonClass =
  'px-4 py-2 rounded-2xl bg-white border-2 border-rose-300 text-rose-700 text-xs md:text-sm font-black hover:bg-rose-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

interface UnusedImagesBlockProps {
  /** 主程序的兩個功能（沒有時按鈕不能按） */
  api: Partial<Pick<ElectronAPI, 'unusedImagesPlan' | 'unusedImagesExecute'>> | undefined;
  /** 畫面目前的資料用到的每個圖片路徑（包含還沒存檔的修改）；按下去的當下才呼叫 */
  getRefs: () => string[];
  /** 其他動作（例如上傳圖庫）進行中時傳 true，按鈕不能按 */
  disabled?: boolean;
  /** 縮圖（預設用 IpcImage 顯示本機圖庫裡的那張）；測試用 */
  renderThumb?: (name: string) => ReactNode;
}

const errorMessageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const defaultThumb = (name: string): ReactNode => (
  <IpcImage src={`gallery\\${name}`} alt={name} className="w-full h-full object-cover" />
);

const UnusedImagesBlock = ({ api, getRefs, disabled = false, renderThumb = defaultThumb }: UnusedImagesBlockProps) => {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'plan' | 'execute' | null>(null);
  const [plan, setPlan] = useState<UnusedImagesPlan | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [listOpen, setListOpen] = useState(false);

  const available = Boolean(api?.unusedImagesPlan && api?.unusedImagesExecute);

  const runPlan = async () => {
    if (!api?.unusedImagesPlan || busy) return;
    setOpen(true);
    setBusy('plan');
    setPlan(null);
    setMessage(null);
    setListOpen(false);
    try {
      const result = await api.unusedImagesPlan({ refs: getRefs() });
      if (result.ok) setPlan(result.plan);
      else setMessage({ tone: 'error', lines: [unusedErrorText(result.code, result.error)] });
    } catch (error) {
      setMessage({ tone: 'error', lines: [unusedErrorText('IPC_ERROR', errorMessageOf(error))] });
    } finally {
      setBusy(null);
    }
  };

  const runExecute = async () => {
    if (!api?.unusedImagesExecute || busy || !plan?.token) return;
    const token = plan.token;
    setBusy('execute');
    setMessage(null);
    try {
      const result = await api.unusedImagesExecute({ token, refs: getRefs() });
      // 權杖用過了（不管結果）：要再清就重新檢查
      setPlan(null);
      if (!result.ok) {
        setMessage({ tone: 'error', lines: [unusedErrorText(result.code, result.error)] });
      } else if (result.status === 'cancelled') {
        setMessage({ tone: 'warning', lines: [UNUSED_CANCELLED_TEXT] });
      } else {
        setMessage({
          tone: result.status === 'done' ? 'ok' : 'warning',
          lines: [
            unusedResultHeadline(result.status, { deleted: result.deleted.length, local: result.deletedLocal, cloud: result.deletedCloud }, result.failed.length > 0),
            ...result.failed.map((f) => unusedFailedLine(f.name, f.code, f.error, f.localTrashed === true)),
            ...result.skipped.map((s) => unusedSkippedLine(s.name, s.reason)),
          ],
        });
      }
    } catch (error) {
      setPlan(null);
      setMessage({ tone: 'error', lines: [unusedErrorText('IPC_ERROR', errorMessageOf(error))] });
    } finally {
      setBusy(null);
    }
  };

  const close = () => {
    setOpen(false);
    setPlan(null);
    setMessage(null);
    setListOpen(false);
  };

  const thumbs: UnusedImageItem[] = plan ? plan.items.slice(0, UNUSED_IMAGES_THUMB_LIMIT) : [];

  return (
    <>
      <button
        type="button"
        onClick={() => void runPlan()}
        disabled={disabled || !available || busy !== null}
        className={openButtonClass}
      >
        <Trash2 className="w-4 h-4 md:w-5 md:h-5" />
        {open ? UNUSED_RECHECK_BUTTON : UNUSED_OPEN_BUTTON}
      </button>

      {!available && open && <p className="basis-full w-full text-[11px] md:text-xs font-bold text-amber-700">{UNUSED_NOT_AVAILABLE_TEXT}</p>}

      {busy && (
        <p role="status" className="basis-full w-full text-xs md:text-sm font-bold text-sky-700">
          {busy === 'plan' ? UNUSED_PLAN_RUNNING : UNUSED_EXECUTE_RUNNING}
        </p>
      )}

      {open && plan && (
        <div className="basis-full w-full space-y-3 text-xs md:text-sm font-bold text-sky-800 normal-case tracking-normal" data-testid="unused-images-plan">
          {plan.items.length === 0 ? (
            <p>{UNUSED_NOTHING_TEXT}</p>
          ) : (
            <>
              <p>{unusedSummaryText(plan)}</p>
              <ul className="list-disc pl-5 space-y-1">
                {unusedWhereLines(plan).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </>
          )}
          {plan.cloud !== 'checked' && <p className="p-3 rounded-2xl border bg-amber-50 border-amber-200 text-amber-800">{UNUSED_CLOUD_NOT_CONFIGURED_TEXT}</p>}
          {plan.cloud === 'checked' && plan.cloudSkippedCount > 0 && <p className="text-[11px] md:text-xs text-sky-700">{unusedCloudSkippedText(plan.cloudSkippedCount)}</p>}
          {plan.recentKeptCount > 0 && <p className="text-[11px] md:text-xs text-sky-700">{unusedRecentKeptText(plan.recentKeptCount)}</p>}

          {thumbs.length > 0 && (
            <div className="space-y-2">
              <p>{unusedThumbHeading(thumbs.length)}</p>
              <ul className="grid grid-cols-3 md:grid-cols-6 gap-2 list-none p-0" data-testid="unused-images-thumbs">
                {thumbs.map((item) => (
                  <li key={item.name} className="rounded-xl overflow-hidden border border-sky-100 bg-white">
                    <div className="aspect-square flex items-center justify-center overflow-hidden">
                      {item.where === 'cloud' ? (
                        <span className="p-1 text-[10px] font-medium text-sky-700 break-all text-center">{item.name}</span>
                      ) : (
                        renderThumb(item.name)
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {plan.items.length > 0 && (
            <div className="space-y-1">
              <button type="button" onClick={() => setListOpen((v) => !v)} className={smallButtonClass}>
                {listOpen ? UNUSED_LIST_HIDE_BUTTON : UNUSED_LIST_SHOW_BUTTON}
              </button>
              {listOpen && (
                <div className="space-y-1" data-testid="unused-images-names">
                  <p>{unusedListHeading(plan.items.length)}</p>
                  <ul className="list-disc pl-5 space-y-1 break-all font-medium max-h-64 overflow-y-auto">
                    {plan.items.map((item) => (
                      <li key={item.name}>{item.name}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap gap-3 max-md:flex-col">
            {plan.token && (
              <button type="button" onClick={() => void runExecute()} disabled={disabled || busy !== null} className={dangerButtonClass}>
                {UNUSED_DELETE_BUTTON}
              </button>
            )}
            <button type="button" onClick={close} disabled={busy !== null} className={smallButtonClass}>
              {UNUSED_CANCEL_BUTTON}
            </button>
          </div>
        </div>
      )}

      {message && (
        <div role="status" className={`basis-full w-full p-3 rounded-2xl border text-xs md:text-sm font-bold whitespace-pre-line break-all space-y-1 normal-case tracking-normal ${TONE_CLASS[message.tone]}`}>
          {message.lines.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
        </div>
      )}
    </>
  );
};

export default UnusedImagesBlock;
