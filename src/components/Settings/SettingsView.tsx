import React, { Suspense, lazy, useEffect, useState } from 'react';
import { Settings2, Download, Upload, Cloud, ShieldCheck, RefreshCw, Image as ImageIcon, FolderOpen, HelpCircle, ChevronUp, ChevronDown, ExternalLink, Lock, User, Link2, Info, AlertTriangle, Zap, Server, Shield, Eye, EyeOff, AlarmClock } from 'lucide-react';
import { useAppData } from '../../contexts/useAppData.ts';
import { ALARM_TEST_PANEL_IN_BUILD, isTestBuild } from '../../platform/buildInfo.ts';
import { detectPlatform } from '../../platform/detect.ts';
import { encryptData, decryptData } from '../../utils/crypto.ts';
import { mergeIncomingData, toOutgoingData, isImportableData } from '../../shared/cloudSecrets.ts';
import {
  SNAPSHOT_REASONS, CONFIRM_BACKUP_RESTORE, CONFIRM_CLOUD_RESTORE, confirmJsonImportMessage,
  snapshotBeforeOverwrite, snapshotFailedMessage, snapshotSavedNote, canSnapshot
} from '../../domain/overwriteGuard.ts';
import {
  cloudUploadSuccessMessage, cloudRestoreFailureMessage, galleryResultMessage, CONFIRM_CLOUD_UPLOAD
} from '../../domain/cloudUpload.ts';
import { backupRestoreSuccessMessage, backupRestoreAbortedMessage } from '../../domain/backupRestore.ts';
import type { OverwriteSnapshot } from '../../domain/overwriteGuard.ts';
import { withWholeRestoreSyncNote } from '../../domain/newSyncText.ts';
import type { SyncTextDevice } from '../../domain/newSyncText.ts';
import { RESTORE_NEEDS_SYNC } from '../../sync/engine.ts';
import NewSyncPanel from './NewSyncPanel.tsx';
import AutoSyncSwitch from './AutoSyncSwitch.tsx';
import UnusedImagesBlock from './UnusedImagesBlock.tsx';
import { imageReferencesOf } from '../../shared/unusedImages.ts';
import { DESKTOP_USER_CLOUD_SETTINGS_TITLE, MASTER_LOCKED_NOTE } from '../../domain/newSyncEnableText.ts';
import GalleryCard from './GalleryCard.tsx';
import BackupZipActions from './BackupZipActions.tsx';
import PhoneCloudSettings, { PhoneSyncFallback } from './PhoneCloudSettings.tsx';
import PhoneAlarmCard from './PhoneAlarmCard.tsx';
import { describeCloudError } from '../../shared/errorMessages.ts';
import {
  evaluateMasterPassword, masterPasswordBlockMessage, isInsecureWebdavUrl, INSECURE_URL_WARNING,
  MASTER_PASSWORD_SAVED_MESSAGE
} from '../../domain/masterPassword.ts';

// catch 到的錯誤（TypeScript 裡是 unknown）讀 message：只改型別、不改值，和原本直接寫 err.message 一樣
const errMessage = (err: unknown): string | undefined => (err as { message?: string }).message;

// 手機上的雲端由「雲端同步」區塊（NewSyncPanel 的 variant 'phone'）管，舊的「雲端加密備份」區塊整個不顯示（plan D11）。
// 電腦版（不是手機、也不是沙盒）的雲端全部放在最上面的一張「雲端」卡片裡：最上面一顆「自動同步」開關（AutoSyncSwitch），
// 開關關著時是雲端設定、測試連線、上傳到雲端、從雲端還原、舊的上傳圖庫／下載圖庫；開著時是同步狀態和立即同步、圖庫同步狀態、
// 存檔點，最後是預設收起來的雲端設定。沙盒（--new-sync，測試用）照舊是「新同步（測試中）」加「雲端加密備份」兩張卡片。
// 完整備份和圖庫（手機版第 5 階段）：手機、電腦版自動同步打開時，完整備份改成一個 zip 檔（BackupZipActions），
// 圖庫改成自動同步（GalleryCard）；電腦版自動同步沒打開時照舊是資料夾備份和舊的上傳圖庫／下載圖庫。

// 舊的雲端圖庫備份（上傳圖庫／下載圖庫，只在電腦版新同步沒打開時）的說明
const COMPUTER_GALLERY_NOTE =
  '上傳只補傳雲端還沒有的圖片，下載只補這台電腦還沒有的圖片，都不會刪除或蓋掉已有的圖片。圖片會一張一張加密後傳輸，圖片很多時會花比較久。';

// 「鬧鐘紀錄與小測試」只有 Android 測試版用得到，要打開時才載入。
// 正式版、電腦版建置時 ALARM_TEST_PANEL_IN_BUILD 是固定的 false：這裡是 null，打包時不會產生那個畫面的檔案（S12）
const AlarmTestPanel = ALARM_TEST_PANEL_IN_BUILD ? lazy(() => import('../AlarmTest/AlarmTestPanel.tsx')) : null;

const SettingsView = () => {
  const { data, setData, updateData, isSyncing, setIsSyncing, setSyncProgress, markSecretReentered, newSync, newSyncStatus, flushPendingSave } = useAppData();
  const [testResult, setTestResult] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [testBuild, setTestBuild] = useState(false);
  // 在 Android App 裡：雲端改由「雲端同步」區塊管
  const onPhone = detectPlatform() === 'capacitor';
  // 完整備份 zip、自動的圖庫同步：手機一律用；電腦只在新同步打開時用（沒開時畫面和以前一模一樣）
  const newBackup = onPhone || Boolean(newSync);
  // 第 6 階段：安裝版的電腦用自己的雲端設定開著新同步（沙盒 --new-sync 是 'test'，畫面照舊）
  const userSync = !onPhone && newSync?.configSource === 'user';
  // 沙盒（--new-sync，測試用雲端設定）：畫面照舊，用戶看不到
  const sandboxSync = !onPhone && Boolean(newSync) && !userSync;
  // 電腦版的「雲端」卡片：自動同步開著（userSync）或關著（沒有 newSync）時都用同一張
  const desktopCloud = !onPhone && !sandboxSync;
  const [showAlarmTest, setShowAlarmTest] = useState(false);
  // 自動同步開著時，「雲端設定」預設收起來
  const [cloudSettingsOpen, setCloudSettingsOpen] = useState(false);
  // 「自動同步」開關和同步面板互相鎖住：一邊在做事，另一邊的按鈕先停用
  const [switchBusy, setSwitchBusy] = useState(false);
  const [panelBusy, setPanelBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void isTestBuild().then(value => { if (alive) setTestBuild(value); });
    return () => { alive = false; };
  }, []);
  // 同步相關文字的說法：電腦版是沙盒的說法；手機分測試版、正式版
  const syncDevice: SyncTextDevice = onPhone ? (testBuild ? 'phoneTest' : 'phoneUser') : userSync ? 'desktopUser' : 'sandbox';
  
  // 密碼顯示開關狀態
  const [showAppPassword, setShowAppPassword] = useState(false);
  const [showMasterPassword, setShowMasterPassword] = useState(false);

  // 主密碼（H11）：修改時要輸入兩次，兩次一樣、而且按了「確認主密碼」才存進資料（打字途中不會自動存）。
  // masterDraft 是主密碼欄正在改的內容（null＝沒有在改，顯示已存的主密碼）；masterConfirm 是「再輸入一次」欄。
  // 沒確認就離開設定頁，修改會被放棄，保留原本的主密碼。
  const [masterDraft, setMasterDraft] = useState<string | null>(null);
  const [masterConfirm, setMasterConfirm] = useState('');
  const [masterJustSaved, setMasterJustSaved] = useState(false);
  const masterState = evaluateMasterPassword({
    saved: data.cloudConfig.masterPassword, draft: masterDraft, confirm: masterConfirm
  });
  const masterMessage = masterState.status === 'verified' && masterJustSaved
    ? MASTER_PASSWORD_SAVED_MESSAGE
    : masterState.message;
  // 新同步開著（用自己的雲端設定）時主密碼不能改（S5）；這台沒有存好的主密碼（空的、或這台解不開）時才讓你填（F6）
  const masterLocked = userSync && Boolean(data.cloudConfig.masterPassword);

  // 打字時只更新畫面上的兩欄，不儲存
  const applyMasterInput = (nextDraft: string | null, nextConfirm: string) => {
    const next = evaluateMasterPassword({
      saved: data.cloudConfig.masterPassword, draft: nextDraft, confirm: nextConfirm
    });
    setMasterDraft(next.changed ? nextDraft : null);
    setMasterJustSaved(false);
    setMasterConfirm(nextConfirm);
  };
  // 「確認主密碼」按鈕（或在兩欄按 Enter）：兩次一樣才儲存
  const commitMasterPassword = () => {
    if (!masterState.canCommit) return;
    const value = masterState.value;
    updateData(prev => ({ ...prev, cloudConfig: { ...prev.cloudConfig, masterPassword: value } }));
    markSecretReentered('masterPassword');
    setMasterDraft(null);
    setMasterJustSaved(true);
  };
  const commitMasterOnEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') commitMasterPassword();
  };
  const cancelMasterEdit = () => {
    setMasterDraft(null);
    setMasterConfirm('');
    setMasterJustSaved(false);
  };

  // 主密碼還沒確認好時，雲端按鈕一律先擋下（以免用打錯、或不是畫面上那一個的主密碼加密或解密）
  const blockedByMasterPassword = (actionLabel: string) => {
    const message = masterPasswordBlockMessage(masterState, actionLabel);
    if (message) alert(message);
    return Boolean(message);
  };

  // --- 整份還原（完整備份、匯入 JSON、從雲端還原）共用 ---
  // 新同步沒開時（平常）：和原本一樣，拍快照（先存好畫面上的資料）、再用 mergeIncomingData 換上。
  // 新同步打開時（沙盒限定）：先同步一次 → 存好 → 拍快照 → 換上 → 存檔 → 同步（另一台同步時也會跟著回到這份資料）
  const confirmWholeRestore = (message: string) => confirm(newSync ? withWholeRestoreSyncNote(message, syncDevice) : message);
  const snapshotForRestore = async (reason: string): Promise<OverwriteSnapshot> => {
    if (!newSync) return snapshotBeforeOverwrite(window.electronAPI, { reason, data });
    const begun = await newSync.beginWholeRestore(reason);
    return begun.ok ? { ok: true, skipped: false, path: begun.snapshotPath } : begun;
  };
  // 新同步打開時，還原前的同步沒成功會擋下（說明直接給用戶看）；其他情況是快照失敗（新同步沒開時一定是這個）
  const restoreBlockedMessage = (failure: { error: string; code?: string }) =>
    failure.code === RESTORE_NEEDS_SYNC ? failure.error : snapshotFailedMessage(failure);
  const applyIncoming = async (incoming: unknown) => {
    if (newSync) await newSync.finishWholeRestore(incoming);
    else setData(prev => mergeIncomingData(prev, incoming));
  };

  // --- 本機備份處理 ---

  const handleFullExport = async () => {
    if (!window.electronAPI) return;
    const targetDir = await window.electronAPI.selectDirectory();
    if (!targetDir) return;

    setIsSyncing(true);
    setSyncProgress({ message: '準備匯出……' });
    try {
        const result = await window.electronAPI.exportFullBackup({ targetDir, data });
        if (result.success) {
            if (result.aborted) {
                alert(`匯出已中斷，這份備份不完整，可以刪掉。\n路徑：${result.path}`);
            } else {
                alert(`完整備份匯出成功！\n路徑：${result.path}\n\n備份裡不含雲端密碼和主密碼；在別台電腦還原後，需要重新輸入雲端設定。`);
            }
        } else {
            alert(`匯出失敗：${result.error}`);
        }
    } catch (err) {
        alert(`匯出時發生錯誤：${errMessage(err)}`);
    } finally {
        setIsSyncing(false);
        setSyncProgress(null);
    }
  };

  const handleFullImport = async () => {
    if (!window.electronAPI) return;
    const backupDir = await window.electronAPI.selectDirectory();
    if (!backupDir) return;

    if (!confirmWholeRestore(CONFIRM_BACKUP_RESTORE)) return;

    setIsSyncing(true);
    setSyncProgress({ message: '正在備份目前的資料……' });
    try {
        // 覆蓋前先拍快照；失敗就整個取消，連圖庫也不動
        const snapshot = await snapshotForRestore(SNAPSHOT_REASONS.backupRestore);
        if (!snapshot.ok) {
            alert(restoreBlockedMessage(snapshot));
            return;
        }
        setSyncProgress({ message: '準備還原……' });
        const result = await window.electronAPI.importFullBackup(backupDir);
        if (result.success) {
            if (result.aborted) {
                alert(backupRestoreAbortedMessage(result.gallery));
            } else if (!isImportableData(result.data)) {
                // 主程序已經擋過；這裡再擋一次，避免把不是 LifeSync 的內容蓋進資料
                alert('還原失敗：這個資料夾裡的資料檔不是 LifeSync 的資料。\n\n目前的資料沒有變動。');
            } else {
                // 雲端設定保留這台電腦目前的，不用備份裡的
                await applyIncoming(result.data);
                // 有幾張圖片複製失敗時資料照樣還原，訊息會寫出哪些圖片沒有複製
                alert(`${backupRestoreSuccessMessage(result.gallery)}${snapshotSavedNote(snapshot)}`);
            }
        } else {
            alert(`還原失敗：${result.error}\n\n目前的資料沒有變動。`);
        }
    } catch (err) {
        alert(`還原時發生錯誤：${errMessage(err)}`);
    } finally {
        setIsSyncing(false);
        setSyncProgress(null);
    }
  };

  const handleJsonImportOnly = (e: React.ChangeEvent<HTMLInputElement>) => {
    // type="file" 的 input 一定有 files（不是 null）
    const file = e.target.files![0];
    // 清空選取，取消後再選同一個檔案時才會再觸發
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (ev: ProgressEvent<FileReader>) => {
      let imported: unknown;
      try {
        // onload 的 target 就是 reader；用 readAsText 讀，result 一定是字串
        imported = JSON.parse(ev.target!.result as string);
      } catch {
        alert('匯入失敗：這個檔案打不開或已損壞，不是 LifeSync 匯出的資料檔。目前的資料沒有變動。');
        return;
      }
      if (!isImportableData(imported)) {
        alert('匯入失敗：這個檔案不是 LifeSync 匯出的資料檔。目前的資料沒有變動。');
        return;
      }
      // 瀏覽器模式不能拍快照，確認文字不能承諾會自動備份。手機有同步控制器時，覆蓋前由控制器拍快照（存在 App 裡面）；
      // 沒有控制器時（第 0 階段的讀檔存檔方式）不會拍
      const confirmText = confirmJsonImportMessage(file.name, {
        canSnapshot: Boolean(newSync) || canSnapshot(window.electronAPI),
        device: onPhone ? 'phone' : 'computer',
      });
      if (!confirmWholeRestore(confirmText)) return;
      // 覆蓋前先拍快照；失敗就不匯入
      const snapshot = await snapshotForRestore(SNAPSHOT_REASONS.jsonImport);
      if (!snapshot.ok) {
        alert(restoreBlockedMessage(snapshot));
        return;
      }
      // 雲端設定保留這台電腦目前的，不用檔案裡的（檔案裡的密碼可能是加密過、這台解不開的字串）
      try {
        await applyIncoming(imported);
      } catch (err) {
        alert(`匯入時發生錯誤：${errMessage(err)}`);
        return;
      }
      alert(`資料匯入成功！${snapshotSavedNote(snapshot, { device: onPhone ? 'phone' : 'computer' })}`);
    };
    reader.readAsText(file);
  };

  // --- 雲端備份處理 ---

  const handleCloudConfigChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value, type, checked } = e.target;
    // 重新輸入了這台電腦解不開的密碼：上方「解不開」的提示就不再適用
    if (name === 'password' && value !== '') markSecretReentered('password');
    updateData(prev => ({
      ...prev,
      cloudConfig: {
        ...prev.cloudConfig,
        [name]: type === 'checkbox' ? checked : value
      }
    }));
  };

  const testCloudConnection = async () => {
    if (!window.electronAPI) return;
    setTestResult('測試中……');
    try {
      const result = await window.electronAPI.cloudTestConnection(data.cloudConfig);
      setTestResult(result.success ? '連線成功！' : `連線失敗：${result.error}`);
    } catch (err) {
      // 主程序照理會把錯誤包成 { success: false } 回傳；萬一還是丟出錯誤，也不要讓畫面一直停在「測試中……」
      setTestResult(`連線失敗：${describeCloudError(err, { action: 'test' })}`);
    }
  };

  const handleCloudUpload = async () => {
    if (blockedByMasterPassword('上傳到雲端')) return;
    if (!data.cloudConfig.masterPassword) {
      alert('請先在上方「資料加密主密碼」欄位設定主密碼，才能上傳。');
      return;
    }
    if (!window.electronAPI) return;
    // 上傳會整份取代雲端上的備份（原本那份另存為舊版），先確認
    if (!confirm(CONFIRM_CLOUD_UPLOAD)) return;
    setIsSyncing(true);
    setSyncProgress({ message: '正在加密並上傳……' });
    try {
      // 上傳的內容不放密碼：下載時一律保留本機的雲端設定，用不到；也少一份可能外流的密碼。
      // 也不放這台電腦自己的同步資訊 _sync
      const encrypted = await encryptData(JSON.stringify(toOutgoingData(data)), data.cloudConfig.masterPassword);
      const result = await window.electronAPI.cloudUpload({
        config: data.cloudConfig,
        fileName: 'lifesync_backup_e2ee.dat',
        encryptedData: encrypted
      });
      if (result.success) {
        alert(cloudUploadSuccessMessage(result));
      } else {
        alert(`上傳失敗：${result.error}`);
      }
    } catch (err) {
      alert(`上傳失敗：${errMessage(err)}`);
    } finally {
      setIsSyncing(false);
      setSyncProgress(null);
    }
  };

  const handleCloudDownload = async () => {
    if (blockedByMasterPassword('從雲端還原')) return;
    if (!data.cloudConfig.masterPassword) {
      alert('請先在上方「資料加密主密碼」欄位設定主密碼（要和上傳時用的一樣），才能從雲端還原。');
      return;
    }
    if (!window.electronAPI) return;
    if (!confirmWholeRestore(CONFIRM_CLOUD_RESTORE)) return;
    setIsSyncing(true);
    setSyncProgress({ message: '正在從雲端下載資料……' });
    try {
      const result = await window.electronAPI.cloudDownload({
        config: data.cloudConfig,
        fileName: 'lifesync_backup_e2ee.dat'
      });
      if (result.success) {
        const decryptedJson = await decryptData(result.data, data.cloudConfig.masterPassword);
        const imported: unknown = JSON.parse(decryptedJson);
        if (!isImportableData(imported)) throw new Error('雲端上的檔案不是 LifeSync 的資料格式');
        // 下載、解密都成功了，覆蓋前先拍快照；失敗就不覆蓋
        setSyncProgress({ message: '正在備份目前的資料……' });
        const snapshot = await snapshotForRestore(SNAPSHOT_REASONS.cloudRestore);
        if (!snapshot.ok) {
          alert(restoreBlockedMessage(snapshot));
          return;
        }
        // 雲端設定保留這台電腦目前的，不用雲端那份的
        await applyIncoming(imported);
        alert(`已從雲端還原資料！${snapshotSavedNote(snapshot)}`);
      } else {
        alert(`下載失敗：${result.error}\n\n這台電腦上的資料沒有變動。`);
      }
    } catch (err) {
      alert(cloudRestoreFailureMessage(err));
    } finally {
      setIsSyncing(false);
      setSyncProgress(null);
    }
  };

  const handleSyncGallery = async () => {
    if (blockedByMasterPassword('上傳圖庫')) return;
    if (!data.cloudConfig.masterPassword) {
        alert('請先在上方「資料加密主密碼」欄位設定主密碼，才能上傳圖庫。');
        return;
    }
    if (!window.electronAPI) return;
    setIsSyncing(true);
    setSyncProgress({ message: '準備上傳圖庫……', current: 0, total: 100 });
    try {
        const result = await window.electronAPI.cloudSyncGallery({
            config: data.cloudConfig,
            masterPassword: data.cloudConfig.masterPassword
        });
        if (result.success) {
            alert(galleryResultMessage('upload', result.results, { aborted: result.aborted }));
        } else {
            alert(`圖庫上傳失敗：${result.error}`);
        }
    } catch (err) {
        alert(`圖庫上傳時發生錯誤：${errMessage(err)}`);
    } finally {
        setIsSyncing(false);
        setSyncProgress(null);
    }
  };

  const handleRestoreGallery = async () => {
    if (blockedByMasterPassword('下載圖庫')) return;
    if (!data.cloudConfig.masterPassword) {
        alert('請先在上方「資料加密主密碼」欄位設定主密碼（要和上傳時用的一樣），才能下載圖庫。');
        return;
    }
    if (!window.electronAPI) return;
    setIsSyncing(true);
    setSyncProgress({ message: '準備下載圖庫……', current: 0, total: 100 });
    try {
        const result = await window.electronAPI.cloudRestoreGallery({
            config: data.cloudConfig,
            masterPassword: data.cloudConfig.masterPassword
        });
        if (result.success) {
            alert(galleryResultMessage('download', result.results, { aborted: result.aborted }));
        } else {
            alert(`圖庫下載失敗：${result.error}`);
        }
    } catch (err) {
        alert(`圖庫下載時發生錯誤：${errMessage(err)}`);
    } finally {
        setIsSyncing(false);
        setSyncProgress(null);
    }
  };

  // 舊的雲端圖庫備份（電腦版新同步沒打開時，放在「雲端加密備份」區塊裡）
  const renderGalleryBlock = () => (
            <div className="p-6 md:p-8 rounded-3xl md:rounded-[40px] bg-sky-900/5 border-2 border-dashed border-sky-200 text-sky-950">
                <div className="flex items-center gap-2 md:gap-3 mb-4 md:mb-6">
                    <ImageIcon className="w-5 h-5 md:w-6 md:h-6 text-sky-500" />
                    <h3 className="text-base md:text-lg font-black text-sky-900 text-sky-950">雲端圖庫備份</h3>
                </div>
                <div className="flex flex-wrap max-md:flex-col gap-3 md:gap-4 text-sky-950">
                    <button
                        disabled={isSyncing}
                        onClick={handleSyncGallery}
                        className="flex-1 md:flex-none px-6 md:px-8 py-3 md:py-4 rounded-2xl md:rounded-3xl bg-white border-2 border-sky-400 text-sky-700 font-bold hover:bg-sky-100 transition-all flex items-center justify-center gap-2 disabled:opacity-50 shadow-sm text-sm text-sky-950"
                    >
                        {isSyncing ? <RefreshCw className="w-4 h-4 md:w-5 md:h-5 animate-spin" /> : <Upload className="w-4 h-4 md:w-5 md:h-5" />}
                        上傳圖庫
                    </button>
                    <button
                        disabled={isSyncing}
                        onClick={handleRestoreGallery}
                        className="flex-1 md:flex-none px-6 md:px-8 py-3 md:py-4 rounded-2xl md:rounded-3xl bg-white border-2 border-emerald-400 text-emerald-600 font-bold hover:bg-emerald-50 transition-all flex items-center justify-center gap-2 disabled:opacity-50 shadow-sm text-sm text-sky-950"
                    >
                        {isSyncing ? <RefreshCw className="w-4 h-4 md:w-5 md:h-5 animate-spin" /> : <Download className="w-4 h-4 md:w-5 md:h-5" />}
                        下載圖庫
                    </button>
                    <UnusedImagesBlock
                        api={typeof window === 'undefined' ? undefined : window.electronAPI}
                        getRefs={() => imageReferencesOf(data)}
                        disabled={isSyncing}
                    />
                </div>
                <p className="mt-3 md:mt-4 text-[8px] md:text-[10px] text-sky-400 font-bold uppercase tracking-widest text-sky-950">
                    {COMPUTER_GALLERY_NOTE}
                </p>
            </div>
  );

  // 設定教學的開關按鈕和教學內容
  const renderHelpButton = () => (
    <button
      onClick={() => setShowHelp(!showHelp)}
      className={`flex items-center gap-2 px-3 md:px-4 py-1.5 md:py-2 rounded-full transition-all font-bold text-[10px] md:text-xs ${showHelp ? 'bg-sky-500 text-white shadow-lg' : 'bg-sky-100 text-sky-500 hover:bg-sky-200'}`}
    >
      <HelpCircle className="w-3.5 h-3.5 md:w-4 md:h-4" />
      {showHelp ? '關閉教學' : '設定教學'}
    </button>
  );

  const renderCloudHelp = () =>
    showHelp ? (
            <div className="mb-8 md:mb-10 bg-white/90 rounded-3xl md:rounded-[40px] border-2 border-sky-200 overflow-hidden shadow-2xl animate-in slide-down text-sky-950">
                <div className="p-4 md:p-10 space-y-8 md:space-y-10">
                    <div className="flex items-center gap-3 md:gap-4 text-sky-900 font-black text-lg md:text-xl border-b-2 border-sky-50 pb-5 md:pb-6 text-sky-950">
                        <div className="w-10 h-10 md:w-12 md:h-12 bg-sky-500 rounded-xl md:rounded-2xl flex items-center justify-center text-white shadow-lg shrink-0">
                            <Info className="w-5 h-5 md:w-6 md:h-6" />
                        </div>
                        <div>
                            雲端加密備份設定教學
                        </div>
                    </div>

                    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 md:gap-8 text-sky-950">
                        <div className="group space-y-3 md:space-y-4 p-4 md:p-6 bg-sky-50/50 rounded-2xl md:rounded-[32px] border border-sky-100/50 relative overflow-hidden text-sky-950">
                            <div className="absolute top-0 right-0 text-sky-100 font-black text-6xl md:text-8xl opacity-40 group-hover:scale-110 transition-transform pointer-events-none select-none leading-none -translate-y-2 translate-x-2">1</div>
                            <h4 className="font-black text-sky-600 flex items-center gap-2 relative z-10 text-sky-950 text-sm md:text-base">
                                <Link2 className="w-4 h-4 md:w-5 md:h-5" /> WebDAV 服務
                            </h4>
                            <p className="text-[11px] md:text-xs font-bold text-sky-800 leading-relaxed relative z-10 text-sky-950">
                                WebDAV 是很多雲端硬碟都支援的連線方式。LifeSync 會先在這台電腦把資料加密，再存到你的雲端硬碟。
                            </p>
                            <div className="space-y-2 mt-3 md:mt-4 text-sky-950 relative z-10">
                                <div className="text-[9px] md:text-[10px] font-black text-sky-400 uppercase tracking-tighter">推薦服務商：</div>
                                <a href="https://koofr.eu" target="_blank" className="flex items-center justify-between p-2.5 md:p-3 bg-white rounded-xl md:rounded-2xl border border-sky-100 hover:border-sky-400 transition-colors group/link shadow-sm text-sky-950">
                                    <span className="text-[11px] md:text-xs font-bold text-sky-900">Koofr（最推薦）</span>
                                    <ExternalLink className="w-3 h-3 text-sky-300 group-hover/link:text-sky-500" />
                                </a>
                                <a href="https://www.infomaniak.com/en/kdrive" target="_blank" className="flex items-center justify-between p-2.5 md:p-3 bg-white rounded-xl md:rounded-2xl border border-sky-100 hover:border-sky-400 transition-colors group/link shadow-sm text-sky-950">
                                    <span className="text-[11px] md:text-xs font-bold text-sky-900 font-mono">Infomaniak</span>
                                    <ExternalLink className="w-3 h-3 text-sky-300 group-hover/link:text-sky-500" />
                                </a>
                            </div>
                        </div>

                        <div className="group space-y-3 md:space-y-4 p-4 md:p-6 bg-sky-50/50 rounded-2xl md:rounded-[32px] border border-sky-100/50 relative overflow-hidden text-sky-950">
                            <div className="absolute top-0 right-0 text-sky-100 font-black text-6xl md:text-8xl opacity-40 group-hover:scale-110 transition-transform pointer-events-none select-none leading-none -translate-y-2 translate-x-2 text-sky-950">2</div>
                            <h4 className="font-black text-sky-600 flex items-center gap-2 relative z-10 text-sky-950 text-sm md:text-base">
                                <User className="w-4 h-4 md:w-5 md:h-5 text-sky-950" /> 帳號與密碼
                            </h4>
                            <div className="space-y-2 md:space-y-3 relative z-10 text-sky-950">
                                <div className="p-2.5 md:p-3 bg-white rounded-xl border border-sky-100 shadow-sm text-sky-950">
                                    <p className="text-[9px] md:text-[10px] font-black text-sky-400 mb-0.5 md:mb-1 tracking-widest text-sky-950 uppercase">使用者名稱</p>
                                    <p className="text-[11px] md:text-xs font-bold text-sky-800 leading-relaxed text-sky-950">
                                        註冊雲端服務時使用的 Email 帳號。
                                    </p>
                                </div>
                                <div className="p-2.5 md:p-3 bg-white rounded-xl border border-sky-100 shadow-sm text-sky-950">
                                    <p className="text-[9px] md:text-[10px] font-black text-sky-400 mb-0.5 md:mb-1 tracking-widest text-sky-950 uppercase">應用程式密碼</p>
                                    <p className="text-[11px] md:text-xs font-bold text-sky-800 leading-relaxed text-sky-950">
                                        到雲端服務網站的設定裡，建立一組給 LifeSync 用的「應用程式密碼」（不是你的登入密碼）。
                                    </p>
                                </div>
                            </div>
                        </div>

                        <div className="group space-y-3 md:space-y-4 p-4 md:p-6 bg-sky-50/50 rounded-2xl md:rounded-[32px] border border-sky-100/50 relative overflow-hidden text-sky-950">
                            <div className="absolute top-0 right-0 text-sky-100 font-black text-6xl md:text-8xl opacity-40 group-hover:scale-110 transition-transform pointer-events-none select-none leading-none -translate-y-2 translate-x-2 text-sky-950">3</div>
                            <h4 className="font-black text-sky-600 flex items-center gap-2 relative z-10 text-sky-950 text-sm md:text-base">
                                <Lock className="w-4 h-4 md:w-5 md:h-5 text-sky-950" /> 資料加密主密碼
                            </h4>
                            <p className="text-[11px] md:text-xs font-bold text-sky-800 leading-relaxed relative z-10 text-sky-950">
                                另外設定的一組密碼，上傳前用它把資料加密；和雲端帳號密碼不同。
                            </p>
                            <div className="p-3 md:p-4 bg-amber-50 rounded-xl md:rounded-2xl border border-amber-100 space-y-2 relative z-10 shadow-sm text-sky-950">
                                <p className="text-[9px] md:text-[10px] font-bold text-amber-700 leading-tight flex items-start gap-1.5 md:gap-2 text-sky-950">
                                    <AlertTriangle className="w-3.5 h-3.5 md:w-4 md:h-4 shrink-0 text-sky-950" />
                                    這組密碼只存在這台電腦，忘記的話雲端上的備份就永遠打不開，請另外記下來。
                                </p>
                            </div>
                        </div>
                    </div>

                    {/* 服務商對比表格 */}
                    <div className="space-y-6 text-sky-950">
                        <div className="flex items-center gap-2 text-sky-900 font-black text-lg text-sky-950">
                            <Server className="w-5 h-5 text-sky-500 text-sky-950" /> 不同服務商的差別
                        </div>
                        <div className="overflow-hidden rounded-[32px] border-2 border-sky-100 bg-white text-sky-950 shadow-sm">
                            {/* 手機上三欄太擠：每一列改成「服務商｜免費空間」一行，特點整行放在下面（表頭的「特點」不顯示） */}
                            <table className="w-full text-left border-collapse text-sky-950 max-md:block">
                                <thead className="bg-sky-50 text-sky-950 max-md:block">
                                    <tr className="text-sky-950 max-md:grid max-md:grid-cols-2">
                                        <th className="p-5 max-md:p-3 text-xs font-black text-sky-600 uppercase tracking-widest border-b border-sky-100 text-sky-950">服務商</th>
                                        <th className="p-5 max-md:p-3 text-xs font-black text-sky-600 uppercase tracking-widest border-b border-sky-100 text-sky-950">免費空間</th>
                                        <th className="p-5 max-md:hidden text-xs font-black text-sky-600 uppercase tracking-widest border-b border-sky-100 text-sky-950">特點</th>
                                    </tr>
                                </thead>
                                <tbody className="text-sky-950 max-md:block">
                                    <tr className="hover:bg-sky-50/30 transition-colors text-sky-950 max-md:grid max-md:grid-cols-2">
                                        <td className="p-5 max-md:p-3 max-md:pb-1 max-md:border-b-0 max-md:text-[14px] border-b border-sky-50 font-black text-sky-900 text-sky-950">Koofr</td>
                                        <td className="p-5 max-md:p-3 max-md:pb-1 max-md:border-b-0 max-md:text-[14px] border-b border-sky-50 font-bold text-sky-700 text-sky-950">2 GB</td>
                                        <td className="p-5 max-md:p-3 max-md:pt-1 max-md:col-span-2 border-b border-sky-50 text-xs font-medium text-sky-800 text-sky-950">
                                            <span className="inline-flex items-center gap-1 bg-emerald-100 text-emerald-600 px-2 py-0.5 rounded-full text-[10px] mb-1">最推薦</span><br/>
                                            設定很簡單，連線穩定，受歐洲隱私法保護。
                                        </td>
                                    </tr>
                                    <tr className="hover:bg-sky-50/30 transition-colors text-sky-950 max-md:grid max-md:grid-cols-2">
                                        <td className="p-5 max-md:p-3 max-md:pb-1 max-md:border-b-0 max-md:text-[14px] border-b border-sky-50 font-black text-sky-900 font-mono text-sky-950 text-sky-950">Infomaniak</td>
                                        <td className="p-5 max-md:p-3 max-md:pb-1 max-md:border-b-0 max-md:text-[14px] border-b border-sky-50 font-bold text-sky-700 text-sky-950 text-sky-950">15 GB</td>
                                        <td className="p-5 max-md:p-3 max-md:pt-1 max-md:col-span-2 border-b border-sky-50 text-xs font-medium text-sky-800 text-sky-950 text-sky-950">
                                            瑞士主機，空間大。WebDAV 設定稍微麻煩（要另外建立 kDrive 的連線）。
                                        </td>
                                    </tr>
                                    <tr className="hover:bg-sky-50/30 transition-colors text-sky-950 max-md:grid max-md:grid-cols-2">
                                        <td className="p-5 max-md:p-3 max-md:pb-1 max-md:border-b-0 max-md:text-[14px] border-b border-sky-50 font-black text-sky-900 text-sky-950">Nextcloud</td>
                                        <td className="p-5 max-md:p-3 max-md:pb-1 max-md:border-b-0 max-md:text-[14px] border-b border-sky-50 font-bold text-sky-700 text-sky-950">自選</td>
                                        <td className="p-5 max-md:p-3 max-md:pt-1 max-md:col-span-2 border-b border-sky-50 text-xs font-medium text-sky-800 text-sky-950">
                                            如果你有自己的 NAS（家用網路硬碟）或伺服器，這是最能自己掌控的選擇。
                                        </td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                    </div>

                    {/* URL Examples */}
                    <div className="bg-sky-50/80 p-4 md:p-8 rounded-[24px] md:rounded-[32px] border-2 border-sky-100 space-y-4 shadow-inner text-sky-950">
                        <p className="text-[10px] md:text-xs font-black text-sky-600 flex items-center gap-2">
                            <Link2 className="w-3.5 h-3.5 md:w-4 md:h-4" /> 伺服器網址參考：
                        </p>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 md:gap-4">
                            <div className="bg-white p-3 md:p-4 rounded-xl md:rounded-2xl border border-sky-200 shadow-sm transition-transform hover:scale-[1.02]">
                                <div className="text-[8px] md:text-[9px] font-black text-sky-400 uppercase mb-1">Koofr</div>
                                <code className="text-[10px] md:text-xs text-sky-900 break-all font-mono font-bold select-all cursor-copy">https://app.koofr.net/dav/Koofr</code>
                            </div>
                            <div className="bg-white p-3 md:p-4 rounded-xl md:rounded-2xl border border-sky-200 shadow-sm transition-transform hover:scale-[1.02]">
                                <div className="text-[8px] md:text-[9px] font-black text-sky-400 uppercase mb-1 font-mono text-sky-950">Infomaniak</div>
                                <code className="text-[10px] md:text-xs text-sky-900 break-all font-bold select-all cursor-copy">https://connect.kdrive.infomaniak.com</code>
                            </div>
                        </div>
                    </div>
                </div>
                <button 
                    onClick={() => setShowHelp(false)}
                    className="w-full py-4 bg-sky-100 text-sky-600 font-black text-xs md:text-sm hover:bg-sky-200 transition-colors flex items-center justify-center gap-2"
                >
                    <ChevronUp className="w-4 h-4 md:w-5 md:h-5" /> 我明白了，收起教學
                </button>
            </div>
    ) : null;

  // 雲端設定的欄位：網址、帳號、應用程式密碼、主密碼
  const renderCloudFields = () => (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 md:gap-6 text-sky-950">
            <div className="space-y-2">
              <label className="text-xs md:text-sm font-bold text-sky-700 ml-3 md:ml-4">WebDAV 伺服器網址</label>
              <input
                type="text"
                name="url"
                value={data.cloudConfig.url}
                onChange={handleCloudConfigChange}
                placeholder="https://app.koofr.net/dav/Koofr"
                className="w-full px-5 md:px-6 py-3 md:py-4 rounded-2xl md:rounded-3xl bg-white border-2 border-sky-100 focus:border-sky-400 outline-none transition-all font-medium text-sky-900 text-sm shadow-sm"
              />
              {isInsecureWebdavUrl(data.cloudConfig.url) && (
                <p role="alert" className="flex items-start gap-2 mx-2 p-3 rounded-2xl bg-amber-50 border border-amber-200 text-[11px] md:text-xs font-bold text-amber-800 leading-relaxed">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-amber-500 mt-0.5" />
                  {INSECURE_URL_WARNING}
                </p>
              )}
            </div>
            <div className="space-y-2 text-sky-950">
              <label className="text-xs md:text-sm font-bold text-sky-700 ml-3 md:ml-4">使用者名稱</label>
              <input
                type="text"
                name="username"
                value={data.cloudConfig.username}
                onChange={handleCloudConfigChange}
                placeholder="example@email.com"
                className="w-full px-5 md:px-6 py-3 md:py-4 rounded-2xl md:rounded-3xl bg-white border-2 border-sky-100 focus:border-sky-400 outline-none transition-all font-medium text-sky-900 text-sm shadow-sm"
              />
            </div>
            <div className="space-y-2 text-sky-950 relative">
              <label className="text-xs md:text-sm font-bold text-sky-700 ml-3 md:ml-4">應用程式密碼</label>
              <div className="relative">
                <input
                    type={showAppPassword ? "text" : "password"}
                    name="password"
                    value={data.cloudConfig.password}
                    onChange={handleCloudConfigChange}
                    placeholder="應用程式專用密碼"
                    className="w-full px-5 md:px-6 py-3 md:py-4 pr-12 md:pr-14 rounded-2xl md:rounded-3xl bg-white border-2 border-sky-100 focus:border-sky-400 outline-none transition-all font-medium text-sky-900 text-sm shadow-sm"
                />
                <button 
                    type="button"
                    onClick={() => setShowAppPassword(!showAppPassword)}
                    title={showAppPassword ? '隱藏密碼' : '顯示密碼'}
                    aria-label={showAppPassword ? '隱藏密碼' : '顯示密碼'}
                    className="absolute right-4 top-1/2 -translate-y-1/2 text-sky-300 hover:text-sky-500 transition-colors p-1"
                >
                    {showAppPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>
            </div>
            <div className="space-y-2 text-sky-950 relative">
              <label className="text-xs md:text-sm font-bold text-sky-700 ml-3 md:ml-4 text-sky-950">資料加密主密碼</label>
              <div className="relative text-sky-950">
                {masterLocked ? (
                <input
                    type={showMasterPassword ? "text" : "password"}
                    name="masterPassword"
                    value={data.cloudConfig.masterPassword}
                    readOnly
                    aria-readonly="true"
                    className="w-full px-5 md:px-6 py-3 md:py-4 pr-12 md:pr-14 rounded-2xl md:rounded-3xl bg-sky-900/70 text-white border-2 border-sky-900 outline-none font-medium text-sm shadow-lg cursor-not-allowed"
                />
                ) : (
                <input
                    type={showMasterPassword ? "text" : "password"}
                    name="masterPassword"
                    value={masterState.value}
                    onChange={(e) => applyMasterInput(e.target.value, masterConfirm)}
                    onKeyDown={commitMasterOnEnter}
                    placeholder="忘記這組密碼，雲端備份就打不開"
                    className="w-full px-5 md:px-6 py-3 md:py-4 pr-12 md:pr-14 rounded-2xl md:rounded-3xl bg-sky-900 text-white placeholder:text-sky-400 border-2 border-sky-900 focus:border-sky-400 outline-none transition-all font-medium text-sm shadow-lg"
                />
                )}
                <button 
                    type="button"
                    onClick={() => setShowMasterPassword(!showMasterPassword)}
                    title={showMasterPassword ? '隱藏主密碼' : '顯示主密碼'}
                    aria-label={showMasterPassword ? '隱藏主密碼' : '顯示主密碼'}
                    className="absolute right-4 top-1/2 -translate-y-1/2 text-sky-400 hover:text-white transition-colors p-1"
                >
                    {showMasterPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>
            </div>
            {masterLocked ? (
            <div className="space-y-2 text-sky-950 md:col-start-2">
              <p role="note" className="flex items-start gap-2 mx-2 p-3 rounded-2xl bg-amber-50 border border-amber-200 text-[11px] md:text-xs font-bold text-amber-800 leading-relaxed">
                <Lock className="w-4 h-4 shrink-0 text-amber-500 mt-0.5" />
                {MASTER_LOCKED_NOTE}
              </p>
            </div>
            ) : (
            <div className="space-y-2 text-sky-950 md:col-start-2">
              <label className="text-xs md:text-sm font-bold text-sky-700 ml-3 md:ml-4 text-sky-950">再輸入一次主密碼</label>
              <input
                  type={showMasterPassword ? "text" : "password"}
                  name="masterPasswordConfirm"
                  value={masterConfirm}
                  onChange={(e) => applyMasterInput(masterDraft, e.target.value)}
                  onKeyDown={commitMasterOnEnter}
                  placeholder={masterState.changed ? "修改主密碼時必填，兩次要一樣" : "修改主密碼時才需要填"}
                  autoComplete="off"
                  className="w-full px-5 md:px-6 py-3 md:py-4 rounded-2xl md:rounded-3xl bg-sky-900 text-white placeholder:text-sky-400 border-2 border-sky-900 focus:border-sky-400 outline-none transition-all font-medium text-sm shadow-lg"
              />
              {masterMessage && (
                <p
                  role={masterState.tone === 'error' ? 'alert' : 'status'}
                  className={`mx-2 p-3 rounded-2xl text-[11px] md:text-xs font-bold leading-relaxed border ${
                    masterState.tone === 'error' ? 'bg-rose-50 border-rose-200 text-rose-700'
                      : masterState.tone === 'warning' ? 'bg-amber-50 border-amber-200 text-amber-800'
                        : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                  }`}
                >
                  {masterMessage}
                </p>
              )}
              {masterState.changed && (
                <div className="flex flex-wrap items-center gap-3 mx-2">
                  <button
                    type="button"
                    onClick={commitMasterPassword}
                    disabled={!masterState.canCommit}
                    className="px-4 py-2 rounded-2xl bg-sky-500 hover:bg-sky-600 text-white text-[11px] md:text-xs font-black shadow-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    確認主密碼
                  </button>
                  <button
                    type="button"
                    onClick={cancelMasterEdit}
                    className="text-[11px] md:text-xs font-black text-sky-500 hover:text-sky-700 underline"
                  >
                    取消修改（改回原本的主密碼）
                  </button>
                </div>
              )}
            </div>
            )}
          </div>
  );

  // 測試連線、上傳到雲端、從雲端還原（自動同步開著時只有測試連線）
  const renderCloudButtons = () => (
            <div className="flex flex-wrap max-md:flex-col gap-3 md:gap-4 text-sky-950">
              <button
                onClick={testCloudConnection}
                className="flex-1 md:flex-none px-6 md:px-8 py-3 md:py-4 rounded-2xl md:rounded-3xl bg-white border-2 border-sky-200 text-sky-700 font-bold hover:bg-sky-50 transition-all flex items-center justify-center gap-2 shadow-sm text-sm text-sky-950 disabled:opacity-50"
              >
                測試連線
              </button>
              {/* 新同步打開時（沙盒限定）不提供整份上傳：雲端改由新同步管理，舊的整份上傳會蓋掉另一台的修改 */}
              {!newSync && <button
                disabled={isSyncing}
                onClick={handleCloudUpload}
                className="flex-1 md:flex-none px-6 md:px-8 py-3 md:py-4 rounded-2xl md:rounded-3xl bg-white border-2 border-sky-400 text-sky-700 font-bold hover:bg-sky-50 transition-all flex items-center justify-center gap-2 disabled:opacity-50 text-sm text-sky-950"
              >
                {isSyncing ? <RefreshCw className="w-4 h-4 md:w-5 md:h-5 animate-spin" /> : <Cloud className="w-4 h-4 md:w-5 md:h-5 text-sky-500" />}
                上傳到雲端
              </button>}
              {/* 用自己的雲端設定開著自動同步時不提供：舊的整份備份在「雲端」卡片的還原清單裡（「啟用自動同步前的舊雲端備份」，S5） */}
              {!userSync && <button
                disabled={isSyncing}
                onClick={handleCloudDownload}
                className="flex-1 md:flex-none px-6 md:px-8 py-3 md:py-4 rounded-2xl md:rounded-3xl bg-white border-2 border-sky-400 text-sky-600 font-bold hover:bg-sky-50 transition-all flex items-center justify-center gap-2 disabled:opacity-50 shadow-sm text-sm text-sky-950"
              >
                {isSyncing ? <RefreshCw className="w-4 h-4 md:w-5 md:h-5 animate-spin" /> : <RefreshCw className="w-4 h-4 md:w-5 md:h-5" />}
                從雲端還原
              </button>}
            </div>
  );

  const renderTestResult = () =>
    testResult ? (
            <div className={`p-3 md:p-4 rounded-xl md:rounded-2xl text-xs md:text-sm font-bold whitespace-pre-line break-words ${testResult.includes('成功') ? 'bg-emerald-100 text-emerald-600 shadow-sm' : 'bg-red-100 text-red-600 shadow-sm'}`}>
              {testResult}
            </div>
          
    ) : null;

  const renderCloudNote = () => (
<p className="text-[10px] md:text-xs text-sky-400 font-medium px-2 md:px-4 text-sky-950">
            * 提醒：上傳到雲端的資料和圖片，都會先在這台電腦加密，雲端服務商看不到內容（圖片的檔名不會加密）。
          </p>
  );

  // 自動同步開著時：預設收起來的「雲端設定」（主密碼唯讀；只有測試連線，沒有上傳到雲端、從雲端還原）
  const renderCollapsibleCloudSettings = () => (
    <div className="space-y-4">
      <button
        type="button"
        onClick={() => setCloudSettingsOpen((open) => !open)}
        aria-expanded={cloudSettingsOpen}
        className="w-full flex items-center justify-between gap-3 p-4 md:p-5 rounded-2xl bg-white/70 border border-sky-100 hover:border-sky-300 transition-colors text-left"
      >
        <span className="flex items-center gap-2 text-base md:text-lg font-black text-sky-900">
          <Server className="w-5 h-5 text-sky-500" /> {DESKTOP_USER_CLOUD_SETTINGS_TITLE}
        </span>
        <span className="flex items-center gap-1 text-xs md:text-sm font-bold text-sky-600">
          {cloudSettingsOpen ? '收起來' : '展開'}
          {cloudSettingsOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </span>
      </button>
      {cloudSettingsOpen && (
        <div className="space-y-4 md:space-y-6 text-left text-sky-950">
          <div className="flex justify-end">{renderHelpButton()}</div>
          {renderCloudHelp()}
          {renderCloudFields()}
          <div className="pt-2 md:pt-4 space-y-4">
            {renderCloudButtons()}
            {renderTestResult()}
          </div>
        </div>
      )}
    </div>
  );

  // 自動同步關著時：雲端設定（展開，因為要用）、測試連線、上傳到雲端、從雲端還原、雲端圖庫備份
  const renderOffCloudBlocks = () => (
    <div className="space-y-4 md:space-y-6 text-left text-sky-950">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-base md:text-lg font-black text-sky-900 flex items-center gap-2">
          <Server className="w-5 h-5 text-sky-500" /> {DESKTOP_USER_CLOUD_SETTINGS_TITLE}
        </h3>
        {renderHelpButton()}
      </div>
      {renderCloudHelp()}
      {renderCloudFields()}
      <div className="pt-2 md:pt-4 space-y-4">
        {renderCloudButtons()}
        {renderTestResult()}
        {/* 舊的雲端圖庫備份（自動同步打開時改成自動同步，不顯示上傳圖庫／下載圖庫） */}
        {renderGalleryBlock()}
      </div>
      {renderCloudNote()}
    </div>
  );

  return (
    <div className="max-w-4xl mx-auto space-y-6 md:space-y-8 animate-in slide-up pb-20 text-sky-950">
      {/* 設定頁由一張張卡片組成（都是這一層的直接子元素，間距由 space-y 管）。之後要加的卡片
          也做成一張卡片插在這一層（手機鬧鐘設定是 PhoneAlarmCard、雲端圖庫是 GalleryCard）；手機上的按鈕列用 max-md:flex-col 排成整排寬 */}

      {/* 手機：「雲端同步」一定有（控制器沒建好時顯示原因）。
          電腦版（安裝版）：一張「雲端」卡片，最上面是「自動同步」開關；關著時是雲端設定和備份按鈕，開著時是同步狀態、圖庫、存檔點，
          最後是收起來的雲端設定。沙盒加 --new-sync 時另外有「新同步（測試中）」（用戶看不到），照舊 */}
      {onPhone ? (
        newSync && newSyncStatus ? (
          <NewSyncPanel
            sync={newSync}
            status={newSyncStatus}
            variant="phone"
            testBuild={testBuild}
            cloudSettings={<PhoneCloudSettings testBuild={testBuild} />}
          />
        ) : (
          <PhoneSyncFallback testBuild={testBuild} />
        )
      ) : sandboxSync && newSync && newSyncStatus ? (
        <NewSyncPanel sync={newSync} status={newSyncStatus} />
      ) : null}

      {desktopCloud && (
        <div className="bg-white/40 backdrop-blur-xl rounded-3xl md:rounded-[48px] p-6 md:p-12 border border-white/60 shadow-xl text-sky-950 space-y-6">
          <h2 className="text-xl md:text-2xl font-black text-sky-900 flex items-center gap-3">
            <Cloud className="w-6 h-6 md:w-8 md:h-8 text-sky-500" /> 雲端
          </h2>
          <AutoSyncSwitch
            enabled={userSync}
            data={data}
            masterEditing={masterState.changed}
            busy={isSyncing}
            api={typeof window === 'undefined' ? undefined : window.electronAPI}
            flushPendingSave={flushPendingSave}
            panelBusy={panelBusy || Boolean(newSyncStatus?.syncing)}
            onBusyChange={setSwitchBusy}
          />
          {userSync ? (
            newSync && newSyncStatus ? (
              <NewSyncPanel
                sync={newSync}
                status={newSyncStatus}
                variant="desktopUser"
                disabled={switchBusy}
                onBusyChange={setPanelBusy}
                gallerySlot={<GalleryCard platform="desktop" disabled={isSyncing} embedded />}
                footerSlot={renderCollapsibleCloudSettings()}
              />
            ) : (
              renderCollapsibleCloudSettings()
            )
          ) : (
            renderOffCloudBlocks()
          )}
        </div>
      )}

      {/* 本機完整備份 */}
      <div className="bg-white/40 backdrop-blur-xl rounded-3xl md:rounded-[48px] p-6 md:p-12 border border-white/60 shadow-xl text-center text-sky-950">
        <h2 className="text-2xl md:text-3xl font-black mb-8 md:mb-12 text-sky-900 flex items-center justify-center gap-3 md:gap-4 text-sky-950">
          <Settings2 className="w-8 h-8 md:w-10 md:h-10 text-sky-500" /> 本機完整備份
        </h2>
        {newBackup ? (
          <BackupZipActions
            device={onPhone ? 'phone' : 'computer'}
            syncDevice={syncDevice}
            sync={newSync}
            syncActive={newSyncStatus?.mode === 'active'}
            data={data}
            busy={isSyncing}
            setBusy={setIsSyncing}
            clearProgress={() => setSyncProgress(null)}
          />
        ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 md:gap-8 text-sky-950">
          <button
            disabled={isSyncing}
            onClick={handleFullExport}
            className="p-6 md:p-8 rounded-3xl md:rounded-[40px] bg-white/60 border-2 border-white hover:border-sky-400 transition-all group shadow-sm disabled:opacity-50 text-sky-950"
          >
            <FolderOpen className="w-10 h-10 md:w-12 md:h-12 mx-auto mb-4 text-sky-500 group-hover:scale-110 transition-transform" />
            <h3 className="text-base md:text-lg font-black text-sky-900 mb-2">匯出完整備份</h3>
            <p className="text-[8px] md:text-[10px] font-bold text-sky-300 uppercase tracking-widest text-sky-950">包含所有資料與圖庫圖片</p>
          </button>
          <button
            disabled={isSyncing}
            onClick={handleFullImport}
            className="p-6 md:p-8 rounded-3xl md:rounded-[40px] bg-white/60 border-2 border-white hover:border-emerald-400 transition-all group shadow-sm disabled:opacity-50 text-sky-950"
          >
            <Upload className="w-10 h-10 md:w-12 md:h-12 mx-auto mb-4 text-emerald-400 group-hover:scale-110 transition-transform" />
            <h3 className="text-base md:text-lg font-black text-sky-900 mb-2 text-sky-950">還原完整備份</h3>
            <p className="text-[8px] md:text-[10px] font-bold text-sky-300 uppercase tracking-widest text-sky-950 text-sky-950">選擇之前匯出的備份資料夾來還原</p>
          </button>
        </div>
        )}
        <div className="mt-6 md:mt-8 text-sky-950">
            <label className="text-[9px] md:text-[10px] font-black text-sky-300 hover:text-sky-500 cursor-pointer transition-colors text-sky-950">
                進階：只匯入資料檔（.json，不含圖片）
                <input type="file" accept=".json,application/json" className="hidden" onChange={handleJsonImportOnly} />
            </label>
        </div>
      </div>

      {/* 雲端加密備份（只有沙盒：電腦版和手機的雲端都在上面的卡片裡） */}
      {sandboxSync && (
      <div className="bg-gradient-to-br from-sky-50/50 to-white/50 backdrop-blur-xl rounded-3xl md:rounded-[48px] p-6 md:p-12 border border-sky-100 shadow-xl text-sky-950">
        <div className="flex flex-col md:flex-row md:items-center justify-between mb-6 md:mb-8 gap-4 text-sky-950">
          <h2 className="text-xl md:text-2xl font-black text-sky-900 flex items-center gap-3 md:gap-4 text-sky-950">
            <Cloud className="w-6 h-6 md:w-8 md:h-8 text-sky-500" /> 雲端加密備份
          </h2>
          <div className="flex flex-wrap items-center gap-2 md:gap-4 text-sky-950">
            {renderHelpButton()}
          </div>
        </div>

        {renderCloudHelp()}

        <div className="space-y-4 md:space-y-6 text-left text-sky-950">
          {renderCloudFields()}

          {/* 雲端備份按鈕 */}
          <div className="pt-2 md:pt-4 space-y-4">
            {renderCloudButtons()}
          </div>

          {renderTestResult()}

          {renderCloudNote()}
        </div>
      </div>
      )}

      {/* 專注計時的鬧鐘（只有手機）：設定有沒有問題、「重新帶我設定」 */}
      {onPhone && <PhoneAlarmCard />}

      {/* 雲端圖庫（手機、沙盒）：圖片自動同步的狀態；手機還有「下載全部圖片」。安裝版電腦的在上面「雲端」卡片裡面 */}
      {(onPhone || sandboxSync) && <GalleryCard platform={onPhone ? 'phone' : 'desktop'} disabled={isSyncing} />}

      {/* 鬧鐘紀錄與小測試（只有 Android 測試版有，正式版永遠不顯示） */}
      {AlarmTestPanel && testBuild && (
        <div className="bg-white/40 backdrop-blur-xl rounded-3xl md:rounded-[48px] p-6 md:p-12 border border-white/60 shadow-xl text-sky-950">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-xl md:text-2xl font-black text-sky-900 flex items-center gap-3">
              <AlarmClock className="w-6 h-6 md:w-8 md:h-8 text-sky-500" /> 鬧鐘紀錄與小測試
            </h2>
            <button
              onClick={() => setShowAlarmTest(v => !v)}
              className="px-4 py-2 rounded-2xl bg-white border-2 border-sky-400 text-sky-700 font-bold text-sm shrink-0"
            >
              {showAlarmTest ? '收起來' : '打開'}
            </button>
          </div>
          {showAlarmTest && (
            <div className="mt-4">
              <Suspense fallback={<p className="text-sm text-sky-700">載入中…</p>}>
                <AlarmTestPanel />
              </Suspense>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default SettingsView;
