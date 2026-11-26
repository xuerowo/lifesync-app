// 設定頁的新同步區塊：狀態、立即同步、提醒（重複完成可以撤銷其中一筆）、另一組資料的選擇、存檔點（建立、讀回、刪除）。
// 文字都在 src/domain/newSyncText.ts。兩種樣子（variant）：
// - 'sandbox'（預設）：電腦版的「新同步（測試中）」，只在新同步打開時（沙盒加 --new-sync）出現，平常完全看不到。
//   768 寬以上的畫面和加入手機版之前一樣（tests/newSyncUi.test.tsx 的快照；第 3 階段 WP8 只多了 768 以下才生效的 max-md: 樣式）。
// - 'phone'：Android App 的「雲端同步」（第 2 階段計畫 D11）。手機只會加入雲端上的資料，所以沒有「用這台的」；
//   測試版有「測試版：連到電腦上的模擬雲端」標籤；雲端設定（PhoneCloudSettings）放在存檔點上面。
// - 'desktopUser'：安裝版的電腦用自己的雲端設定開著新同步（第 6 階段 §2「Desktop ON」、S5、WP7）。標題「雲端同步」、沒有標籤、
//   外框和圖示顏色同設定頁其他卡片（沒有「測試中」的紫色虛線框，F10 ③）；
//   多了啟用進度（NewSyncActivationProgress：進行中、出錯、要決定時才有東西）和最下面的「進階」：「清掉舊版雲端檔案…」的位置（WP8 放卡片）和「關閉新同步…」。
//   沙盒、手機的畫面不受影響（tests/newSyncUi.test.tsx、tests/phoneSettings.test.tsx 的快照）。
import { useState } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle, Archive, CloudCog, RefreshCw, Wrench } from 'lucide-react';
import type { DesktopSync, DesktopSyncStatus } from '../../platform/desktopSync.ts';
import type { ElectronAPI } from '../../types/electronApi.ts';
import { confirmDestructive } from '../../utils/nativeDialogs.ts';
import NewSyncActivationProgress from './NewSyncActivationProgress.tsx';
import {
  CLOSE_FLUSH_FAILED_TEXT,
  CLOSE_NEW_SYNC_BUTTON,
  CLOSE_NEW_SYNC_HINT,
  CLOSE_NO_RELAUNCH_TEXT,
  CLOSE_RELAUNCHING_TEXT,
  CLOSE_RUNNING_TEXT,
  CONFIRM_CLOSE_NEW_SYNC,
  closeSetFailedText,
} from '../../domain/newSyncEnableText.ts';
import type { RestorePoint, SavepointRestorePoint } from '../../sync/savepoints.ts';
import DuplicateCompletionList from './DuplicateCompletionList.tsx';
import type { DuplicateCompletionNotice } from './DuplicateCompletionList.tsx';
import {
  CONFIRM_USE_CLOUD_SET,
  CONFIRM_USE_LOCAL_SET,
  DESKTOP_USER_PANEL_TITLE,
  KEPT_LOCAL_SET_TEXT,
  PHONE_AUTO_SYNC_HINT,
  PHONE_CONFIRM_USE_CLOUD_SET,
  PHONE_CONFLICT_TEXT,
  PHONE_PANEL_TITLE,
  PHONE_SAVEPOINT_UNAVAILABLE_TEXT,
  PHONE_TEST_BADGE,
  PHONE_UNCONVERTED_HINT,
  RESTORE_GROUP_TEXT,
  SAVEPOINTS_FULL_TEXT,
  confirmDeleteSavepointMessage,
  confirmReplaceSavepointMessage,
  confirmRestorePointMessage,
  describeSyncMode,
  describeSyncOutcome,
  formatSyncTime,
  groupRestorePoints,
  noticeLines,
  phoneConfigErrorText,
  restoredText,
  restorePointRow,
  restorePointTitle,
} from '../../domain/newSyncText.ts';
import type { SyncTextDevice } from '../../domain/newSyncText.ts';

/** variant 'desktopUser' 才用到的東西 */
export interface DesktopUserPanelControls {
  /** 改開關（關閉新同步；主程序寫好後重新啟動 App） */
  settingApi: Partial<Pick<ElectronAPI, 'newSyncSettingSet'>> | undefined;
  /** 把還在等的存檔存完（F7）；回傳有沒有存好 */
  flushPendingSave: () => Promise<boolean>;
  /** 「進階」裡「清掉舊版雲端檔案…」的位置（WP8 放卡片；沒給時不顯示） */
  cleanupSlot?: ReactNode;
  /** 測試用：確認對話框 */
  confirmAction?: (message: string) => boolean;
}

interface NewSyncPanelProps {
  sync: DesktopSync;
  status: DesktopSyncStatus;
  /** 'sandbox'（預設）：電腦上測試用的電腦版；'phone'：Android App；'desktopUser'：安裝版的電腦用自己的雲端設定 */
  variant?: 'sandbox' | 'phone' | 'desktopUser';
  /** 手機測試版（「LifeSync 測試版」）；variant 是 'phone' 時才看 */
  testBuild?: boolean;
  /** 手機的雲端設定（放在存檔點上面）；variant 是 'phone' 時才顯示 */
  cloudSettings?: ReactNode;
  /** variant 是 'desktopUser' 時才看 */
  desktopUser?: DesktopUserPanelControls;
}

type Message = { tone: 'ok' | 'warning' | 'error'; text: string };

const TONE_CLASS: Record<Message['tone'], string> = {
  ok: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  warning: 'bg-amber-50 border-amber-200 text-amber-800',
  error: 'bg-rose-50 border-rose-200 text-rose-700',
};

const buttonClass =
  'px-4 py-2 rounded-2xl bg-white border-2 border-sky-300 text-sky-700 text-xs md:text-sm font-black hover:bg-sky-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
// 手機上（768 以下）：按鈕列排成一個一個整排寬（BUTTON_ROW）；存檔點那幾列的說明文字自己一行，按鈕在下一行平分寬度（ROW_TEXT、rowButtonClass）
const BUTTON_ROW = 'flex flex-wrap gap-3 max-md:flex-col';
const ROW_TEXT = 'max-md:basis-full max-md:break-words';
const rowButtonClass = `${buttonClass} max-md:flex-1`;
// 外框：沙盒、手機是「測試中」的紫色虛線框；安裝版電腦（desktopUser）和設定頁其他卡片一樣（F10 ③）
const TEST_CARD_BORDER = 'border-2 border-dashed border-violet-300';
const USER_CARD_BORDER = 'border border-white/60';

const NewSyncPanel = ({ sync, status, variant = 'sandbox', testBuild = false, cloudSettings = null, desktopUser }: NewSyncPanelProps) => {
  const phone = variant === 'phone';
  const user = variant === 'desktopUser';
  const device: SyncTextDevice = phone ? (testBuild ? 'phoneTest' : 'phoneUser') : user ? 'desktopUser' : 'sandbox';
  // 標題旁圖示的顏色：desktopUser 用設定頁其他卡片的天藍色，其他照舊紫色
  const accent = user ? 'text-sky-500' : 'text-violet-500';
  // 關閉新同步（desktopUser）的進度和結果
  const [closeMessage, setCloseMessage] = useState<Message | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [name, setName] = useState('');
  const [points, setPoints] = useState<RestorePoint[] | null>(null);
  const [cloudAvailable, setCloudAvailable] = useState(true);
  // 手動存檔點滿了：列出來讓用戶選一個取代或刪掉
  const [fullList, setFullList] = useState<SavepointRestorePoint[] | null>(null);

  const disabled = busy || status.mode === 'loading';
  const latest = status.lastOutcome ? describeSyncOutcome(status.lastOutcome, { joinBackupPath: status.joinBackupPath, device }) : null;
  // 重複完成另外列出那幾筆、各有「撤銷這一筆」（DuplicateCompletionList）；其他提醒只顯示一句話
  const duplicates = status.notices.filter((n): n is DuplicateCompletionNotice => n.kind === 'duplicateCompletion');
  const notices = noticeLines(status.notices.filter((n) => n.kind !== 'duplicateCompletion'), device);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (error) {
      setMessage({ tone: 'error', text: `發生錯誤：${(error as { message?: string })?.message ?? String(error)}` });
    } finally {
      setBusy(false);
    }
  };

  const notReady = (): Message =>
    status.configError
      ? {
          tone: 'error',
          // desktopUser 的 configError 本身就是一句完整的白話（desktopUserConfigMissingText）
          text: phone ? phoneConfigErrorText(status.configError) : user ? status.configError : `讀不到測試用的雲端設定，沒辦法同步：${status.configError}`,
        }
      : { tone: 'warning', text: '現在還不能同步（資料還沒讀完，或資料檔有問題）。' };

  // desktopUser：關閉新同步（確認預設按取消；先存好，再改開關，主程序先同步一次再重新啟動 App）
  const handleCloseNewSync = () =>
    run(async () => {
      if (!desktopUser?.settingApi?.newSyncSettingSet) return;
      const ask = desktopUser.confirmAction ?? ((m: string) => confirmDestructive(m));
      if (!ask(CONFIRM_CLOSE_NEW_SYNC)) return;
      setCloseMessage({ tone: 'warning', text: CLOSE_RUNNING_TEXT });
      let flushed = false;
      try {
        flushed = await desktopUser.flushPendingSave();
      } catch {
        flushed = false;
      }
      if (!flushed) {
        setCloseMessage({ tone: 'error', text: CLOSE_FLUSH_FAILED_TEXT });
        return;
      }
      const res = await desktopUser.settingApi.newSyncSettingSet({ enabled: false });
      if (res.ok) setCloseMessage({ tone: 'ok', text: res.relaunching ? CLOSE_RELAUNCHING_TEXT : CLOSE_NO_RELAUNCH_TEXT });
      else setCloseMessage({ tone: 'error', text: closeSetFailedText(res.code, res.error) });
    });

  const refreshPoints = async () => {
    const list = await sync.listRestorePoints();
    if (!list) {
      setMessage(notReady());
      return;
    }
    setPoints(list.points);
    setCloudAvailable(list.cloudAvailable);
  };

  const handleSyncNow = () =>
    run(async () => {
      const outcome = await sync.syncNow('manual');
      // 加入雲端那組時，備份的路徑在同步後才寫進 status，直接問控制器拿最新的
      setMessage(outcome ? describeSyncOutcome(outcome, { joinBackupPath: sync.getStatus().joinBackupPath, device }) : notReady());
    });

  const handleResolve = (choice: 'useCloud' | 'useLocal') =>
    run(async () => {
      // 換掉其中一邊的資料：預設按鈕是「取消」（電腦版；手機照舊用一般的 confirm）
      if (!confirmDestructive(choice === 'useCloud' ? (phone ? PHONE_CONFIRM_USE_CLOUD_SET : CONFIRM_USE_CLOUD_SET) : CONFIRM_USE_LOCAL_SET)) return;
      const outcome = await sync.resolveConflict(choice);
      if (!outcome) {
        setMessage(notReady());
        return;
      }
      setMessage(
        choice === 'useLocal' && outcome.status === 'synced'
          ? { tone: 'ok', text: KEPT_LOCAL_SET_TEXT }
          : describeSyncOutcome(outcome, { joinBackupPath: sync.getStatus().joinBackupPath, device }),
      );
    });

  const createSavepoint = async (replace?: SavepointRestorePoint) => {
    const trimmed = name.trim();
    const result = await sync.createSavepoint({ name: trimmed || null, ...(replace ? { replace: replace.id } : {}) });
    if (!result) {
      setMessage(notReady());
      return;
    }
    if (result.status === 'unavailable') {
      setMessage({ tone: 'warning', text: phone ? PHONE_SAVEPOINT_UNAVAILABLE_TEXT : '現在還不能建立存檔點：新同步要先開始（先按「立即同步」）。' });
      return;
    }
    if (result.status === 'full') {
      setFullList(result.manual);
      setMessage({ tone: 'warning', text: SAVEPOINTS_FULL_TEXT });
      return;
    }
    setFullList(null);
    setName('');
    setMessage({
      tone: 'ok',
      text: result.uploaded
        ? '已經建立存檔點，也存到雲端了。'
        : '已經建立存檔點。這次沒連上雲端，先只存在這台，下次同步成功時會補傳。',
    });
    await refreshPoints();
  };

  const handleCreate = () => run(() => createSavepoint());

  const handleReplace = (point: SavepointRestorePoint) =>
    run(async () => {
      if (!confirm(confirmReplaceSavepointMessage(point, name.trim() || null))) return;
      await createSavepoint(point);
    });

  const deletePoint = async (point: RestorePoint): Promise<boolean> => {
    const result = await sync.deleteSavepoint(point.id);
    if (!result) {
      setMessage(notReady());
      return false;
    }
    if (result.status !== 'deleted') {
      setMessage({
        tone: 'error',
        text: result.status === 'offline' ? '連不上雲端，這次沒有刪掉。等連得上時再試一次。' : `刪除失敗（${result.code}）：${result.message}`,
      });
      return false;
    }
    return true;
  };

  const handleDeleteFromFull = (point: SavepointRestorePoint) =>
    run(async () => {
      if (!confirm(confirmDeleteSavepointMessage(point))) return;
      if (!(await deletePoint(point))) return;
      setFullList((list) => (list ? list.filter((p) => p.id !== point.id) : list));
      // 有空位了，接著建立新的
      await createSavepoint();
    });

  const handleDelete = (point: RestorePoint) =>
    run(async () => {
      if (!confirm(confirmDeleteSavepointMessage(point))) return;
      if (!(await deletePoint(point))) return;
      setMessage({ tone: 'ok', text: '已經刪除這個存檔點。' });
      await refreshPoints();
    });

  const handleRestore = (point: RestorePoint) =>
    run(async () => {
      if (!confirm(confirmRestorePointMessage(point))) return;
      const result = await sync.restorePoint(point);
      if (!result.ok) {
        setMessage({ tone: 'error', text: `讀回失敗，資料沒有變動。原因：${result.error}` });
        return;
      }
      setMessage({ tone: 'ok', text: restoredText(result.snapshotPath, device) });
      await refreshPoints();
    });

  return (
    <div className={`bg-white/40 backdrop-blur-xl rounded-3xl md:rounded-[48px] p-6 md:p-12 ${user ? USER_CARD_BORDER : TEST_CARD_BORDER} shadow-xl text-sky-950 space-y-6`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl md:text-2xl font-black text-sky-900 flex items-center gap-3">
          <CloudCog className={`w-6 h-6 md:w-8 md:h-8 ${accent}`} /> {phone ? PHONE_PANEL_TITLE : user ? DESKTOP_USER_PANEL_TITLE : '新同步（測試中）'}
        </h2>
        {!phone && !user && <span className="px-3 py-1 rounded-full bg-violet-100 text-violet-700 text-[10px] md:text-xs font-black">只在測試用的沙盒裡出現</span>}
        {phone && testBuild && (
          <span className="px-3 py-1 rounded-full bg-violet-100 text-violet-700 text-[10px] md:text-xs font-black">{PHONE_TEST_BADGE}</span>
        )}
      </div>
      {phone && <p className="text-[11px] md:text-xs font-bold text-sky-700">{PHONE_AUTO_SYNC_HINT}</p>}

      {/* 狀態 */}
      <div className="p-4 md:p-5 rounded-2xl bg-white/70 border border-sky-100 space-y-1.5 text-xs md:text-sm font-bold">
        <p>
          狀態：{describeSyncMode(status.mode, status.unavailableReason, device)}
          {status.syncing && <span className="ml-2 text-sky-500">同步中……</span>}
        </p>
        {phone && status.mode === 'unconverted' && <p className="text-sky-700">{PHONE_UNCONVERTED_HINT}</p>}
        <p>上次同步成功：{status.lastSuccessAt === null ? '還沒有成功同步過' : formatSyncTime(status.lastSuccessAt)}</p>
        {latest && status.lastOutcomeAt !== null && (
          <p className={`whitespace-pre-line break-all ${latest.tone === 'ok' ? 'text-emerald-700' : latest.tone === 'warning' ? 'text-amber-700' : 'text-rose-600'}`}>
            最近一次（{formatSyncTime(status.lastOutcomeAt)}）：{latest.text}
          </p>
        )}
        {status.configError &&
          (phone ? (
            <p className="text-rose-600 whitespace-pre-line break-all">{phoneConfigErrorText(status.configError)}</p>
          ) : user ? (
            <p className="text-rose-600 whitespace-pre-line break-words">{status.configError}</p>
          ) : (
            <p className="text-rose-600">讀不到測試用的雲端設定：{status.configError}</p>
          ))}
      </div>

      <div className={BUTTON_ROW}>
        <button type="button" onClick={handleSyncNow} disabled={disabled} className={buttonClass}>
          <span className="inline-flex items-center gap-2">
            <RefreshCw className={`w-4 h-4 ${status.syncing ? 'animate-spin' : ''}`} /> 立即同步
          </span>
        </button>
      </div>

      {message && (
        <p role="status" className={`p-3 rounded-2xl border text-xs md:text-sm font-bold whitespace-pre-line break-all ${TONE_CLASS[message.tone]}`}>
          {message.text}
        </p>
      )}

      {/* 啟用的步驟（desktopUser）：自己做；只有進行中、出錯、要決定時才顯示，做完什麼都不顯示 */}
      {user && <NewSyncActivationProgress sync={sync} status={status} />}

      {/* 提醒 */}
      {notices.length > 0 && (
        <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 space-y-1.5">
          <p className="text-xs md:text-sm font-black text-amber-800">要注意的事：</p>
          {notices.map((line) => (
            <p key={line} className="text-xs md:text-sm font-bold text-amber-800">・{line}</p>
          ))}
        </div>
      )}
      {duplicates.length > 0 && <DuplicateCompletionList sync={sync} notices={duplicates} disabled={disabled} />}

      {/* 另一組資料 */}
      {status.conflict && (
        <div className="p-4 md:p-5 rounded-2xl bg-rose-50 border-2 border-rose-200 space-y-3">
          <p className="flex items-start gap-2 text-xs md:text-sm font-black text-rose-700">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            {phone ? PHONE_CONFLICT_TEXT : '雲端上有另一組資料，和這台的不是同一組。要用哪一組？選了之後，沒被選的那組會移到雲端的舊版區保留。'}
          </p>
          <div className={BUTTON_ROW}>
            <button type="button" onClick={() => handleResolve('useCloud')} disabled={disabled} className={buttonClass}>
              用雲端的
            </button>
            {/* 手機只會加入雲端上的資料（plan D11） */}
            {!phone && (
              <button type="button" onClick={() => handleResolve('useLocal')} disabled={disabled} className={buttonClass}>
                用這台的
              </button>
            )}
          </div>
        </div>
      )}

      {/* 手機的雲端設定 */}
      {phone && cloudSettings}

      {/* 存檔點 */}
      <div className="space-y-3">
        <h3 className="text-base md:text-lg font-black text-sky-900 flex items-center gap-2">
          <Archive className={`w-5 h-5 ${accent}`} /> 存檔點
        </h3>
        <p className="text-[11px] md:text-xs font-bold text-sky-700">
          存檔點是某個時候的完整資料，之後可以讀回來。讀回時兩台裝置都會回到那個時候。
        </p>
        <div className="flex flex-wrap items-center gap-3 max-md:flex-col max-md:items-stretch">
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={60}
            placeholder="名稱（可以不填）"
            aria-label="存檔點名稱"
            className="flex-1 max-md:flex-none min-w-[12rem] px-4 py-2 rounded-2xl bg-white border-2 border-sky-100 focus:border-sky-400 outline-none text-sm font-medium"
          />
          <button type="button" onClick={handleCreate} disabled={disabled} className={buttonClass}>
            建立存檔點
          </button>
          <button type="button" onClick={() => run(refreshPoints)} disabled={disabled} className={buttonClass}>
            {points ? '重新整理清單' : '列出可以讀回的'}
          </button>
        </div>

        {fullList && (
          <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 space-y-2">
            <p className="text-xs md:text-sm font-black text-amber-800">{SAVEPOINTS_FULL_TEXT}</p>
            {fullList.map((point) => (
              <div key={point.id} className="flex flex-wrap items-center gap-2 p-2 rounded-xl bg-white/80">
                <span className={`flex-1 min-w-[10rem] text-xs md:text-sm font-bold ${ROW_TEXT}`}>
                  {restorePointTitle(point)}（{formatSyncTime(point.time)}）
                </span>
                <button type="button" onClick={() => handleReplace(point)} disabled={disabled} className={rowButtonClass}>
                  用新的取代這個
                </button>
                <button type="button" onClick={() => handleDeleteFromFull(point)} disabled={disabled} className={rowButtonClass}>
                  刪掉這個
                </button>
              </div>
            ))}
            <button type="button" onClick={() => setFullList(null)} className="text-xs font-black text-amber-700 underline">
              先不建立
            </button>
          </div>
        )}

        {points && (
          <div className="space-y-2">
            {!cloudAvailable && (
              <p className="text-xs font-bold text-amber-700">現在連不上雲端，只列出這台的存檔點。</p>
            )}
            {points.length === 0 && <p className="text-xs md:text-sm font-bold text-sky-600">還沒有可以讀回的存檔點。</p>}
            {groupRestorePoints(points).map(({ group, points: inGroup }) => (
              <section key={group} className="space-y-2 pt-2">
                <div>
                  <h4 className="text-sm md:text-base font-black text-sky-900">
                    {RESTORE_GROUP_TEXT[group].heading}（{inGroup.length} 個）
                  </h4>
                  <p className="text-[11px] md:text-xs font-bold text-sky-600">{RESTORE_GROUP_TEXT[group].hint}</p>
                </div>
                {inGroup.map((point) => {
                  const row = restorePointRow(point, status.deviceId);
                  return (
                    <div key={`${point.type}:${point.id}`} className="flex flex-wrap items-center gap-2 p-3 rounded-2xl bg-white/80 border border-sky-100">
                      <div className={`flex-1 min-w-[12rem] ${ROW_TEXT}`}>
                        <p className="text-xs md:text-sm font-black text-sky-900">{row.title}</p>
                        {row.details.length > 0 && (
                          <p className="text-[11px] md:text-xs font-bold text-sky-600">{row.details.join('・')}</p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRestore(point)}
                        disabled={disabled || (point.type === 'savepoint' && Boolean(point.unreadable))}
                        className={rowButtonClass}
                      >
                        讀回
                      </button>
                      {point.type === 'savepoint' && (
                        <button type="button" onClick={() => handleDelete(point)} disabled={disabled} className={rowButtonClass}>
                          刪除
                        </button>
                      )}
                    </div>
                  );
                })}
              </section>
            ))}
          </div>
        )}
      </div>

      {/* 進階（desktopUser）：清掉舊版雲端檔案（WP8 放進 cleanupSlot）、關閉新同步 */}
      {user && (
        <div className="space-y-3">
          <h3 className="text-base md:text-lg font-black text-sky-900 flex items-center gap-2">
            <Wrench className={`w-5 h-5 ${accent}`} /> 進階
          </h3>
          {desktopUser?.cleanupSlot && <div data-slot="legacy-cleanup">{desktopUser.cleanupSlot}</div>}
          <div className="p-4 rounded-2xl bg-white/70 border border-sky-100 space-y-2">
            <p className="text-[11px] md:text-xs font-bold text-sky-700">{CLOSE_NEW_SYNC_HINT}</p>
            <div className={BUTTON_ROW}>
              <button type="button" onClick={handleCloseNewSync} disabled={disabled || !desktopUser?.settingApi?.newSyncSettingSet} className={buttonClass}>
                {CLOSE_NEW_SYNC_BUTTON}
              </button>
            </div>
            {closeMessage && (
              <p role="status" className={`p-3 rounded-2xl border text-xs md:text-sm font-bold whitespace-pre-line break-words ${TONE_CLASS[closeMessage.tone]}`}>
                {closeMessage.text}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default NewSyncPanel;
