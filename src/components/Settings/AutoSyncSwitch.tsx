// 設定頁「雲端」卡片最上面那一列：「自動同步」開關（電腦版；第 6 階段 §2、S4、WP7，後來把「啟用自動同步」按鈕改成開關）。
// 開關是 role="switch"，aria-checked 反映現在有沒有開著（userSync）；旁邊一句說明，進行中的那一行字和訊息都在開關下面。
//
// 打開（開關關著時按它）：雲端設定填好了、主密碼不在修改中 → 測試連線 → 主密碼打得開雲端備份（沒有雲端備份就略過）
// → 檢查雲端（new-sync-preflight：轉址擋下；雲端已有自動同步的資料時，主密碼要解得開其中一個同步檔（F10 ②），
//   而且這台沒開過 → 啟用時再問一次；這台開過、雲端上是同一組資料 → 接著用；這台開過、雲端上是另一組 → 啟用時再問一次）
// → 確認（雲端上有資料、或另一組資料時用各自的說明；其他情況問一次「確定要啟用嗎」，預設按取消）
// → 啟用：快照 before-enable-new-sync（失敗就停）→ 存好畫面上的資料（F7）→ 寫開關（主程序重新啟動 App）。
// 任何一項沒過就停在那裡，在開關下面顯示那一項的訊息；改好之後再打開一次，從頭重做。
// 檢查的途中雲端設定被改了，也不啟用（要重新打開、重新檢查）。
//
// 關閉（開關開著時按它）：確認（預設按取消）→ 存好畫面上的資料 → 寫開關（主程序先同步一次再重新啟動 App）。
// 存檔沒存好、寫開關失敗，都不改開關，在開關下面說原因。
// 文字都在 src/domain/newSyncEnableText.ts。

import { useEffect, useRef, useState } from 'react';
import {
  AUTO_SYNC_HINT_OFF,
  AUTO_SYNC_HINT_ON,
  AUTO_SYNC_SWITCH_LABEL,
  CLOSE_FLUSH_FAILED_TEXT,
  CLOSE_NO_RELAUNCH_TEXT,
  CLOSE_RELAUNCHING_TEXT,
  CLOSE_RUNNING_TEXT,
  CONFIRM_CLOSE_NEW_SYNC,
  CONFIRM_ENABLE_OTHER_DATA_SET,
  CONFIRM_ENABLE_PLAIN,
  CONFIRM_ENABLE_USE_CLOUD,
  ENABLE_CONFIG_CHANGED_TEXT,
  ENABLE_CONNECTION_RUNNING,
  ENABLE_FLUSH_FAILED_TEXT,
  ENABLE_MASTER_EDITING_TEXT,
  ENABLE_MASTER_RUNNING,
  ENABLE_MASTER_WRONG,
  ENABLE_NOT_AVAILABLE_TEXT,
  ENABLE_NO_RELAUNCH_TEXT,
  ENABLE_PREFLIGHT_RUNNING,
  ENABLE_RELAUNCHING_TEXT,
  ENABLE_RUNNING_FLUSH,
  ENABLE_RUNNING_SET,
  ENABLE_RUNNING_SNAPSHOT,
  ENABLE_SNAPSHOT_UNAVAILABLE_TEXT,
  closeSetFailedText,
  enableConfigMissingText,
  enableConnectionFailedText,
  enableMasterDownloadFailedText,
  enableSetFailedText,
  enableSnapshotFailedText,
  preflightFailedText,
  preflightKind,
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

/** 這個開關用到的主程序功能（瀏覽器模式沒有 electronAPI） */
export type EnableApi = Partial<Pick<ElectronAPI, 'cloudTestConnection' | 'cloudDownload' | 'newSyncPreflight' | 'newSyncSettingSet' | 'snapshotData'>>;

export interface AutoSyncSwitchProps {
  /** 自動同步現在有沒有開著（開關的樣子；開著時按它是關閉、關著時按它是打開） */
  enabled: boolean;
  /** 畫面上的資料（雲端設定、拍快照前先存的那份） */
  data: LifeSyncData;
  /** 主密碼欄正在修改、還沒按「確認主密碼」 */
  masterEditing: boolean;
  /** 其他雲端或備份動作正在做 */
  busy: boolean;
  api: EnableApi | undefined;
  /** 同步面板正在做事（同步中、存檔點、還原…）：開關先停用，免得做到一半被關掉 */
  panelBusy?: boolean;
  /** 開關自己進行中（檢查、啟用、關閉）時通知外面，外面據此停用面板的按鈕 */
  onBusyChange?: (busy: boolean) => void;
  /** 把還在等的存檔存完（F7）；回傳有沒有存好 */
  flushPendingSave: () => Promise<boolean>;
  /** 測試用：解密（雲端備份、自動同步的同步檔）、確認對話框（打開、關閉都用；預設 confirmDestructive：預設按鈕是「取消」） */
  decrypt?: (data: Uint8Array, password: string) => Promise<string>;
  decodeDeviceFile?: DecodeDeviceFile;
  confirmAction?: (message: string) => boolean;
}

type Tone = 'ok' | 'warning' | 'error' | 'info';
type Message = { tone: Tone; text: string };

const TONE_CLASS: Record<Tone, string> = {
  ok: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  warning: 'bg-amber-50 border-amber-200 text-amber-800',
  error: 'bg-rose-50 border-rose-200 text-rose-700',
  info: 'bg-sky-50 border-sky-200 text-sky-800',
};

/** 雲端設定的「指紋」：檢查開始時記下來，之後不一樣＝設定改過了 */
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

const AutoSyncSwitch = ({
  enabled,
  data,
  masterEditing,
  busy,
  api,
  panelBusy = false,
  onBusyChange,
  flushPendingSave,
  decrypt = decryptData,
  decodeDeviceFile = decodeLsync,
  confirmAction = (message) => confirmDestructive(message),
}: AutoSyncSwitchProps) => {
  /** 現在在做哪一項（一行字）；null＝沒有在做 */
  const [progress, setProgress] = useState<string | null>(null);
  /** 沒過或做完時，開關下面的訊息 */
  const [message, setMessage] = useState<Message | null>(null);

  const config = data.cloudConfig;
  const key = configKey(config);
  // 檢查途中雲端設定被改了就不啟用：最新的指紋放在 ref 裡，async 流程裡才看得到改後的值
  const latestKey = useRef(key);
  latestKey.current = key;
  const available = typeof api?.newSyncSettingSet === 'function' && typeof api.newSyncPreflight === 'function';
  useEffect(() => {
    onBusyChange?.(progress !== null);
  }, [progress, onBusyChange]);
  const disabled = busy || panelBusy || progress !== null || (enabled && typeof api?.newSyncSettingSet !== 'function');

  /** 打開開關：檢查一項一項自動做 → 確認 → 快照 → 存好 → 寫開關（主程序寫好後重新啟動 App） */
  const handleEnable = async () => {
    if (disabled) return;
    setMessage(null);
    if (!api || !available) {
      setMessage({ tone: 'warning', text: ENABLE_NOT_AVAILABLE_TEXT });
      return;
    }
    const missing = missingFields(config);
    if (missing.length > 0) {
      setMessage({ tone: 'warning', text: enableConfigMissingText(missing) });
      return;
    }
    if (masterEditing) {
      setMessage({ tone: 'warning', text: ENABLE_MASTER_EDITING_TEXT });
      return;
    }
    const at = key;
    const stop = (tone: Tone, text: string) => setMessage({ tone, text });
    try {
      // 1. 測試連線（和上面「測試連線」按鈕同一個 IPC）
      setProgress(ENABLE_CONNECTION_RUNNING);
      try {
        const result = await api.cloudTestConnection!(config);
        if (!result.success) return stop('error', enableConnectionFailedText(result.error));
      } catch (error) {
        return stop('error', enableConnectionFailedText(describeCloudError(error, { action: 'test' })));
      }

      // 2. 主密碼：下載雲端備份、在畫面這邊解密（解得開＝同一個主密碼）。雲端上沒有雲端備份 → 當作通過
      setProgress(ENABLE_MASTER_RUNNING);
      let res;
      try {
        res = await api.cloudDownload!({ config, fileName: LEGACY_BACKUP_FILE });
      } catch (error) {
        return stop('error', enableMasterDownloadFailedText(describeCloudError(error, { action: 'download' })));
      }
      if (!res.success) {
        if (!res.error.startsWith(CLOUD_DOWNLOAD_NOT_FOUND_REASON)) return stop('error', enableMasterDownloadFailedText(res.error));
      } else {
        try {
          await decrypt(res.data, config.masterPassword);
        } catch {
          return stop('error', ENABLE_MASTER_WRONG);
        }
      }

      // 3. 檢查雲端（主程序 new-sync-preflight：只列出、不跟轉址）。雲端上已經有新同步的資料時，
      // 主程序另外下載最小的一個同步檔（deviceFile），這裡用填的主密碼解開，確認主密碼和新同步的資料一樣（F10 ②）
      setProgress(ENABLE_PREFLIGHT_RUNNING);
      let pre: NewSyncPreflightResult;
      try {
        pre = await api.newSyncPreflight!(config);
      } catch (error) {
        pre = { ok: false, code: 'UNKNOWN', error: errorText(error) };
      }
      if (!pre.ok) return stop('error', preflightFailedText(pre));
      if (pre.hasDeviceFiles) {
        const refusal = await checkNewSyncMaster(pre.deviceFile, config.masterPassword, decodeDeviceFile);
        if (refusal) return stop('error', refusal);
      }
      if (latestKey.current !== at) return stop('warning', ENABLE_CONFIG_CHANGED_TEXT);

      // 4. 確認（預設按取消）：雲端上有資料、另一組資料時各有各的說明，其他情況問一次
      setProgress(null);
      const kind = preflightKind(pre);
      const question = kind === 'cloudHasData' ? CONFIRM_ENABLE_USE_CLOUD : kind === 'otherDataSet' ? CONFIRM_ENABLE_OTHER_DATA_SET : CONFIRM_ENABLE_PLAIN;
      if (!confirmAction(question)) return;

      // 5. 啟用：快照 → 存好 → 寫開關
      setProgress(ENABLE_RUNNING_SNAPSHOT);
      const snapshot = await snapshotBeforeOverwrite(api, { reason: SNAPSHOT_REASONS.enableNewSync, data });
      if (!snapshot.ok) return stop('error', enableSnapshotFailedText(snapshotFailureReason(snapshot)));
      // 略過（skipped）＝主程序沒有拍快照的功能（electronAPI 裡沒有 snapshotData）：沒有備份就不啟用
      if (snapshot.skipped) return stop('error', ENABLE_SNAPSHOT_UNAVAILABLE_TEXT);
      setProgress(ENABLE_RUNNING_FLUSH);
      let flushed = false;
      try {
        flushed = await flushPendingSave();
      } catch {
        flushed = false;
      }
      if (!flushed) return stop('error', ENABLE_FLUSH_FAILED_TEXT);
      if (latestKey.current !== at) return stop('warning', ENABLE_CONFIG_CHANGED_TEXT);
      setProgress(ENABLE_RUNNING_SET);
      try {
        const set = await api.newSyncSettingSet!({ enabled: true });
        if (set.ok) stop('ok', set.relaunching ? ENABLE_RELAUNCHING_TEXT : ENABLE_NO_RELAUNCH_TEXT);
        else stop('error', enableSetFailedText(set.code, set.error));
      } catch (error) {
        stop('error', enableSetFailedText('UNKNOWN', errorText(error)));
      }
    } finally {
      setProgress(null);
    }
  };

  /** 關閉開關：確認（預設取消）→ 存好 → 寫開關（主程序先同步一次再重新啟動 App） */
  const handleClose = async () => {
    if (disabled) return;
    setMessage(null);
    if (!api?.newSyncSettingSet) return;
    if (!confirmAction(CONFIRM_CLOSE_NEW_SYNC)) return;
    try {
      setProgress(CLOSE_RUNNING_TEXT);
      let flushed = false;
      try {
        flushed = await flushPendingSave();
      } catch {
        flushed = false;
      }
      if (!flushed) return setMessage({ tone: 'error', text: CLOSE_FLUSH_FAILED_TEXT });
      try {
        const res = await api.newSyncSettingSet({ enabled: false });
        if (res.ok) setMessage({ tone: 'ok', text: res.relaunching ? CLOSE_RELAUNCHING_TEXT : CLOSE_NO_RELAUNCH_TEXT });
        else setMessage({ tone: 'error', text: closeSetFailedText(res.code, res.error) });
      } catch (error) {
        setMessage({ tone: 'error', text: closeSetFailedText('UNKNOWN', errorText(error)) });
      }
    } finally {
      setProgress(null);
    }
  };

  return (
    <div className="space-y-3" data-testid="auto-sync-switch">
      <div className="flex items-center justify-between gap-4 p-4 md:p-5 rounded-2xl bg-white/70 border border-sky-100">
        <div className="space-y-1 min-w-0">
          <p id="auto-sync-switch-label" className="text-base md:text-lg font-black text-sky-900">
            {AUTO_SYNC_SWITCH_LABEL}
          </p>
          <p id="auto-sync-switch-hint" className="text-[12px] md:text-xs font-bold text-sky-700 leading-relaxed">
            {enabled ? AUTO_SYNC_HINT_ON : AUTO_SYNC_HINT_OFF}
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <span className="text-xs font-black text-sky-700" aria-hidden="true">
            {enabled ? '開' : '關'}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-labelledby="auto-sync-switch-label"
            aria-describedby="auto-sync-switch-hint"
            aria-busy={progress !== null ? true : undefined}
            onClick={() => void (enabled ? handleClose() : handleEnable())}
            disabled={disabled}
            className={`relative w-14 h-8 rounded-full border-2 transition-colors focus:outline-none focus-visible:ring-4 focus-visible:ring-sky-200 disabled:opacity-40 disabled:cursor-not-allowed ${
              enabled ? 'bg-sky-500 border-sky-500' : 'bg-sky-100 border-sky-200'
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 w-6 h-6 rounded-full bg-white shadow transition-transform ${enabled ? 'translate-x-6' : 'translate-x-0'}`}
            />
          </button>
        </div>
      </div>
      {progress !== null && <MessageBox message={{ tone: 'info', text: progress }} />}
      {progress === null && message && <MessageBox message={message} />}
    </div>
  );
};

export default AutoSyncSwitch;
