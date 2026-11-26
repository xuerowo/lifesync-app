// 設定頁「雲端加密備份」卡片裡的「和手機自動同步」小區塊（第 6 階段 §2「Desktop OFF」、S4、WP7）：只在電腦版、新同步關著時出現，
// 放在備份按鈕和「雲端圖庫備份」小區塊的下面（SettingsView.tsx 放它）。
// 按「啟用自動同步…」打開檢查清單，每一項過了才能做下一項：
// ① 雲端設定填好、測試連線 → ② 主密碼打得開雲端備份（沒有雲端備份就略過）
// → ③ 啟用前檢查（new-sync-preflight：轉址擋下；雲端已有自動同步的資料時，主密碼要解得開其中一個同步檔（F10 ②），
//   而且這台沒開過 → 啟用時再問一次；這台開過、雲端上是同一組資料 → 接著用；這台開過、雲端上是另一組 → 啟用時再問一次）
// → ④（可以不做）先上傳到雲端一次 → ⑤ 啟用：快照 before-enable-new-sync（失敗就停）→ 存好畫面上的資料（F7）→ 寫開關（主程序重新啟動 App）。
// 檢查過之後雲端設定改了，①②③ 要重做。每一步只有標題、狀態小字、按鈕和結果訊息，沒有另外的說明。
// 收起來的時候（沒按「啟用自動同步…」）畫面上只有標題、一兩句說明和那個按鈕。
// 文字都在 src/domain/newSyncEnableText.ts。

import { useState } from 'react';
import type { ReactNode } from 'react';
import { CheckCircle2, Circle, Lock, Smartphone } from 'lucide-react';
import {
  CONFIRM_ENABLE_OTHER_DATA_SET,
  CONFIRM_ENABLE_USE_CLOUD,
  ENABLE_CARD_INTRO,
  ENABLE_CARD_TITLE,
  ENABLE_CLOSE_BUTTON,
  ENABLE_CONFIG_CHANGED_TEXT,
  ENABLE_CONNECTION_OK,
  ENABLE_CONNECTION_RUNNING,
  ENABLE_FLUSH_FAILED_TEXT,
  ENABLE_MASTER_EDITING_TEXT,
  ENABLE_MASTER_NO_BACKUP,
  ENABLE_MASTER_OK,
  ENABLE_MASTER_RUNNING,
  ENABLE_MASTER_WRONG,
  ENABLE_NOT_AVAILABLE_TEXT,
  ENABLE_NO_RELAUNCH_TEXT,
  ENABLE_OPEN_BUTTON,
  ENABLE_PREFLIGHT_RUNNING,
  ENABLE_RELAUNCHING_TEXT,
  ENABLE_RUNNING_FLUSH,
  ENABLE_RUNNING_SET,
  ENABLE_RUNNING_SNAPSHOT,
  ENABLE_SNAPSHOT_UNAVAILABLE_TEXT,
  ENABLE_STEP_TEXT,
  ENABLE_UPLOAD_DONE,
  enableConfigMissingText,
  enableConnectionFailedText,
  enableMasterDownloadFailedText,
  enableSetFailedText,
  enableSnapshotFailedText,
  enableStepStateText,
  preflightKind,
  preflightResultText,
} from '../../domain/newSyncEnableText.ts';
import type { EnableConfigField } from '../../domain/newSyncEnableText.ts';
import { SNAPSHOT_REASONS, snapshotBeforeOverwrite, snapshotFailureReason } from '../../domain/overwriteGuard.ts';
import { CLOUD_DOWNLOAD_NOT_FOUND_REASON, describeCloudError } from '../../shared/errorMessages.ts';
import type { NewSyncPreflightResult } from '../../shared/newSyncSetting.ts';
import { decodeLsync } from '../../sync/cloudFile.ts';
import type { LifeSyncData } from '../../types/data.ts';
import type { ElectronAPI } from '../../types/electronApi.ts';
import { decryptData } from '../../utils/crypto.ts';
import { confirmDestructive } from '../../utils/nativeDialogs.ts';
import { checkNewSyncMaster } from './newSyncMasterCheck.ts';
import type { DecodeDeviceFile } from './newSyncMasterCheck.ts';

/** 雲端備份的檔名（設定頁「上傳到雲端」存的那份） */
const LEGACY_BACKUP_FILE = 'lifesync_backup_e2ee.dat';

/** 這個小區塊用到的主程序功能（瀏覽器模式沒有 electronAPI） */
export type EnableApi = Partial<Pick<ElectronAPI, 'cloudTestConnection' | 'cloudDownload' | 'newSyncPreflight' | 'newSyncSettingSet' | 'snapshotData'>>;

export interface NewSyncActivationCardProps {
  /** 畫面上的資料（雲端設定、拍快照前先存的那份） */
  data: LifeSyncData;
  /** 主密碼欄正在修改、還沒按「確認主密碼」 */
  masterEditing: boolean;
  /** 其他雲端或備份動作正在做 */
  busy: boolean;
  api: EnableApi | undefined;
  /** 把還在等的存檔存完（F7）；回傳有沒有存好 */
  flushPendingSave: () => Promise<boolean>;
  /** 設定頁的「上傳到雲端」（會先確認）；回傳有沒有上傳成功 */
  onCloudUpload: () => Promise<boolean>;
  /** 測試用：解密（雲端備份、自動同步的同步檔）、確認對話框（預設 confirmDestructive：預設按鈕是「取消」） */
  decrypt?: (data: Uint8Array, password: string) => Promise<string>;
  decodeDeviceFile?: DecodeDeviceFile;
  confirmAction?: (message: string) => boolean;
}

type Tone = 'ok' | 'warning' | 'error' | 'info';
type Message = { tone: Tone; text: string };
/** 一項檢查的結果；key 是做檢查時的雲端設定（之後設定改了就不算數） */
type Check<T> = { key: string; passed: boolean; message: Message; value?: T } | null;

const TONE_CLASS: Record<Tone, string> = {
  ok: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  warning: 'bg-amber-50 border-amber-200 text-amber-800',
  error: 'bg-rose-50 border-rose-200 text-rose-700',
  info: 'bg-sky-50 border-sky-200 text-sky-800',
};

const buttonClass =
  'px-4 py-2 rounded-2xl bg-white border-2 border-sky-300 text-sky-700 text-xs md:text-sm font-black hover:bg-sky-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
const primaryButtonClass =
  'px-5 py-2.5 rounded-2xl bg-sky-500 hover:bg-sky-600 text-white text-xs md:text-sm font-black shadow-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

/** 雲端設定的「指紋」：檢查時記下來，之後不一樣＝設定改過了 */
const configKey = (c: LifeSyncData['cloudConfig']) => JSON.stringify([c.url.trim(), c.username.trim(), c.password, c.masterPassword]);

const missingFields = (c: LifeSyncData['cloudConfig']): EnableConfigField[] => {
  const missing: EnableConfigField[] = [];
  if (!c.url.trim()) missing.push('url');
  if (!c.username.trim()) missing.push('username');
  if (!c.password) missing.push('password');
  if (!c.masterPassword) missing.push('masterPassword');
  return missing;
};

const errorText = (error: unknown) => (error as { message?: string } | null)?.message ?? String(error);

function MessageBox({ message }: { message: Message }) {
  return (
    <p role="status" className={`p-3 rounded-2xl border text-xs md:text-sm font-bold whitespace-pre-line break-words ${TONE_CLASS[message.tone]}`}>
      {message.text}
    </p>
  );
}

function StepItem({
  number,
  title,
  state,
  children,
}: {
  number: string;
  title: string;
  state: 'done' | 'locked' | 'todo' | 'failed' | 'optional';
  children?: ReactNode;
}) {
  const locked = state === 'locked';
  const Icon = state === 'done' ? CheckCircle2 : locked ? Lock : Circle;
  return (
    <li data-step={number} className={`p-4 rounded-2xl border space-y-2 ${locked ? 'bg-white/30 border-sky-100 opacity-60' : 'bg-white/80 border-sky-200'}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Icon className={`w-5 h-5 shrink-0 ${state === 'done' ? 'text-emerald-500' : state === 'failed' ? 'text-rose-500' : 'text-sky-400'}`} />
        <h3 className="flex-1 min-w-[12rem] text-sm md:text-base font-black text-sky-900">
          {number} {title}
        </h3>
        <span className="text-[11px] md:text-xs font-black text-sky-600">{enableStepStateText(state)}</span>
      </div>
      {!locked && children}
    </li>
  );
}

const NewSyncActivationCard = ({
  data,
  masterEditing,
  busy,
  api,
  flushPendingSave,
  onCloudUpload,
  decrypt = decryptData,
  decodeDeviceFile = decodeLsync,
  confirmAction = (message) => confirmDestructive(message),
}: NewSyncActivationCardProps) => {
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState<string | null>(null);
  const [connection, setConnection] = useState<Check<null>>(null);
  const [master, setMaster] = useState<Check<null>>(null);
  const [preflight, setPreflight] = useState<Check<NewSyncPreflightResult>>(null);
  const [uploaded, setUploaded] = useState(false);
  const [enableMessage, setEnableMessage] = useState<Message | null>(null);

  const config = data.cloudConfig;
  const key = configKey(config);
  const missing = missingFields(config);
  // 做檢查時的設定和現在的一樣才算數
  const valid = <T,>(check: Check<T>) => (check && check.key === key ? check : null);
  const connectionOk = valid(connection)?.passed === true;
  const masterOk = connectionOk && valid(master)?.passed === true;
  const preflightOk = masterOk && valid(preflight)?.passed === true;
  const configChanged = Boolean(connection && connection.key !== key);
  const available = typeof api?.newSyncSettingSet === 'function' && typeof api.newSyncPreflight === 'function';
  const disabled = busy || running !== null;

  const run = async (label: string, fn: () => Promise<void>) => {
    if (running) return;
    setRunning(label);
    try {
      await fn();
    } finally {
      setRunning(null);
    }
  };

  // ① 測試連線（和上面「測試連線」按鈕同一個 IPC）
  const handleTestConnection = () =>
    run(ENABLE_CONNECTION_RUNNING, async () => {
      const at = key;
      try {
        const result = await api!.cloudTestConnection!(config);
        setConnection(
          result.success
            ? { key: at, passed: true, message: { tone: 'ok', text: ENABLE_CONNECTION_OK } }
            : { key: at, passed: false, message: { tone: 'error', text: enableConnectionFailedText(result.error) } },
        );
      } catch (error) {
        setConnection({ key: at, passed: false, message: { tone: 'error', text: enableConnectionFailedText(describeCloudError(error, { action: 'test' })) } });
      }
    });

  // ② 主密碼：下載雲端備份、在畫面這邊解密（解得開＝同一個主密碼）。雲端上沒有雲端備份 → 說明一下、可以往下
  const handleCheckMaster = () =>
    run(ENABLE_MASTER_RUNNING, async () => {
      const at = key;
      let res;
      try {
        res = await api!.cloudDownload!({ config, fileName: LEGACY_BACKUP_FILE });
      } catch (error) {
        setMaster({ key: at, passed: false, message: { tone: 'error', text: enableMasterDownloadFailedText(describeCloudError(error, { action: 'download' })) } });
        return;
      }
      if (!res.success) {
        setMaster(
          res.error.startsWith(CLOUD_DOWNLOAD_NOT_FOUND_REASON)
            ? { key: at, passed: true, message: { tone: 'info', text: ENABLE_MASTER_NO_BACKUP } }
            : { key: at, passed: false, message: { tone: 'error', text: enableMasterDownloadFailedText(res.error) } },
        );
        return;
      }
      try {
        await decrypt(res.data, config.masterPassword);
        setMaster({ key: at, passed: true, message: { tone: 'ok', text: ENABLE_MASTER_OK } });
      } catch {
        setMaster({ key: at, passed: false, message: { tone: 'error', text: ENABLE_MASTER_WRONG } });
      }
    });

  // ③ 啟用前檢查（主程序 new-sync-preflight：只列出、不跟轉址）。雲端上已經有新同步的資料時，
  // 主程序另外下載最小的一個同步檔（deviceFile），這裡用填的主密碼解開，確認主密碼和新同步的資料一樣（F10 ②）
  const handlePreflight = () =>
    run(ENABLE_PREFLIGHT_RUNNING, async () => {
      const at = key;
      let result: NewSyncPreflightResult;
      try {
        result = await api!.newSyncPreflight!(config);
      } catch (error) {
        result = { ok: false, code: 'UNKNOWN', error: errorText(error) };
      }
      if (result.ok && result.hasDeviceFiles) {
        const refusal = await checkNewSyncMaster(result.deviceFile, config.masterPassword, decodeDeviceFile);
        if (refusal) {
          setPreflight({ key: at, passed: false, message: { tone: 'error', text: refusal }, value: result });
          return;
        }
      }
      const text = preflightResultText(result);
      setPreflight({ key: at, passed: result.ok, message: text, value: result });
    });

  // ④ 先上傳一次（設定頁的「上傳到雲端」，會先確認）
  const handleUpload = () =>
    run('upload', async () => {
      if (await onCloudUpload()) setUploaded(true);
    });

  // ⑤ 啟用：快照 → 存好 → 寫開關（主程序寫好後重新啟動 App）
  const handleEnable = () => {
    const pre = valid(preflight)?.value;
    if (!pre || !preflightOk) return;
    const kind = preflightKind(pre);
    if (kind === 'cloudHasData' && !confirmAction(CONFIRM_ENABLE_USE_CLOUD)) return;
    if (kind === 'otherDataSet' && !confirmAction(CONFIRM_ENABLE_OTHER_DATA_SET)) return;
    void run(ENABLE_RUNNING_SNAPSHOT, async () => {
      setEnableMessage({ tone: 'info', text: ENABLE_RUNNING_SNAPSHOT });
      const snapshot = await snapshotBeforeOverwrite(api, { reason: SNAPSHOT_REASONS.enableNewSync, data });
      if (!snapshot.ok) {
        setEnableMessage({ tone: 'error', text: enableSnapshotFailedText(snapshotFailureReason(snapshot)) });
        return;
      }
      // 略過（skipped）＝主程序沒有拍快照的功能（electronAPI 裡沒有 snapshotData）：沒有備份就不啟用
      if (snapshot.skipped) {
        setEnableMessage({ tone: 'error', text: ENABLE_SNAPSHOT_UNAVAILABLE_TEXT });
        return;
      }
      setEnableMessage({ tone: 'info', text: ENABLE_RUNNING_FLUSH });
      let flushed = false;
      try {
        flushed = await flushPendingSave();
      } catch {
        flushed = false;
      }
      if (!flushed) {
        setEnableMessage({ tone: 'error', text: ENABLE_FLUSH_FAILED_TEXT });
        return;
      }
      setEnableMessage({ tone: 'info', text: ENABLE_RUNNING_SET });
      try {
        const res = await api!.newSyncSettingSet!({ enabled: true });
        if (res.ok) setEnableMessage({ tone: 'ok', text: res.relaunching ? ENABLE_RELAUNCHING_TEXT : ENABLE_NO_RELAUNCH_TEXT });
        else setEnableMessage({ tone: 'error', text: enableSetFailedText(res.code, res.error) });
      } catch (error) {
        setEnableMessage({ tone: 'error', text: enableSetFailedText('UNKNOWN', errorText(error)) });
      }
    });
  };

  const connectionCheck = valid(connection);
  const masterCheck = valid(master);
  const preflightCheck = valid(preflight);
  const stepState = (done: boolean, unlocked: boolean, check: Check<unknown>) =>
    done ? 'done' : !unlocked ? 'locked' : check && !check.passed ? 'failed' : 'todo';

  return (
    <div className="p-6 md:p-8 rounded-3xl md:rounded-[40px] bg-sky-900/5 border-2 border-dashed border-sky-200 text-sky-950 space-y-4">
      <div className="space-y-2">
        <div className="flex items-center gap-2 md:gap-3">
          <Smartphone className="w-5 h-5 md:w-6 md:h-6 text-sky-500" />
          <h3 className="text-base md:text-lg font-black text-sky-900">{ENABLE_CARD_TITLE}</h3>
        </div>
        <p className="text-[12px] md:text-xs font-bold text-sky-700 leading-relaxed">{ENABLE_CARD_INTRO}</p>
      </div>
      <div className="flex flex-wrap gap-3 max-md:flex-col">
        <button type="button" onClick={() => setOpen((v) => !v)} disabled={running !== null} className={open ? buttonClass : primaryButtonClass}>
          {open ? ENABLE_CLOSE_BUTTON : ENABLE_OPEN_BUTTON}
        </button>
      </div>

      {open && !available && <MessageBox message={{ tone: 'warning', text: ENABLE_NOT_AVAILABLE_TEXT }} />}

      {open && available && (
        <ol className="space-y-3">
          <StepItem number="①" title={ENABLE_STEP_TEXT.connection.title} state={stepState(connectionOk, true, connectionCheck)}>
            {missing.length > 0 && <MessageBox message={{ tone: 'warning', text: enableConfigMissingText(missing) }} />}
            {missing.length === 0 && masterEditing && <MessageBox message={{ tone: 'warning', text: ENABLE_MASTER_EDITING_TEXT }} />}
            {configChanged && !connectionCheck && <MessageBox message={{ tone: 'warning', text: ENABLE_CONFIG_CHANGED_TEXT }} />}
            <button
              type="button"
              onClick={handleTestConnection}
              disabled={disabled || missing.length > 0 || masterEditing}
              className={buttonClass}
            >
              {ENABLE_STEP_TEXT.connection.button}
            </button>
            {running === ENABLE_CONNECTION_RUNNING && <MessageBox message={{ tone: 'info', text: ENABLE_CONNECTION_RUNNING }} />}
            {connectionCheck && running !== ENABLE_CONNECTION_RUNNING && <MessageBox message={connectionCheck.message} />}
          </StepItem>

          <StepItem number="②" title={ENABLE_STEP_TEXT.master.title} state={stepState(masterOk, connectionOk, masterCheck)}>
            <button type="button" onClick={handleCheckMaster} disabled={disabled || masterEditing} className={buttonClass}>
              {ENABLE_STEP_TEXT.master.button}
            </button>
            {running === ENABLE_MASTER_RUNNING && <MessageBox message={{ tone: 'info', text: ENABLE_MASTER_RUNNING }} />}
            {masterCheck && running !== ENABLE_MASTER_RUNNING && <MessageBox message={masterCheck.message} />}
          </StepItem>

          <StepItem number="③" title={ENABLE_STEP_TEXT.preflight.title} state={stepState(preflightOk, masterOk, preflightCheck)}>
            <button type="button" onClick={handlePreflight} disabled={disabled || masterEditing} className={buttonClass}>
              {ENABLE_STEP_TEXT.preflight.button}
            </button>
            {running === ENABLE_PREFLIGHT_RUNNING && <MessageBox message={{ tone: 'info', text: ENABLE_PREFLIGHT_RUNNING }} />}
            {preflightCheck && running !== ENABLE_PREFLIGHT_RUNNING && <MessageBox message={preflightCheck.message} />}
          </StepItem>

          <StepItem number="④" title={ENABLE_STEP_TEXT.upload.title} state={uploaded ? 'done' : preflightOk ? 'optional' : 'locked'}>
            <button type="button" onClick={handleUpload} disabled={disabled || masterEditing} className={buttonClass}>
              {ENABLE_STEP_TEXT.upload.button}
            </button>
            {uploaded && <MessageBox message={{ tone: 'ok', text: ENABLE_UPLOAD_DONE }} />}
          </StepItem>

          <StepItem number="⑤" title={ENABLE_STEP_TEXT.enable.title} state={preflightOk ? 'todo' : 'locked'}>
            <button type="button" onClick={handleEnable} disabled={disabled || masterEditing} className={primaryButtonClass}>
              {ENABLE_STEP_TEXT.enable.button}
            </button>
            {enableMessage && <MessageBox message={enableMessage} />}
          </StepItem>
        </ol>
      )}
    </div>
  );
};

export default NewSyncActivationCard;
