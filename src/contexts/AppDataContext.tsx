import { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore } from 'react';
import type { ReactNode, SetStateAction } from 'react';
import { getTodayStr, getLocalISOString } from '../utils/index.ts';
import { createDefaultData } from '../shared/defaultData.ts';
import { computeActivePriorityTasks, createRecentGuard, isOneTimeTask, renumberPriorityTasks, restoreStoppedSubTask as restoreStoppedSubTaskChanges, stopSubTask as stopSubTaskChanges } from '../domain/tasks.ts';
import { parseLocalDate } from '../domain/dates.ts';
import { archivePlan, countIndicatorProgress, restorePlan } from '../domain/plans.ts';
import { recordRuleViolation, undoRuleViolation as undoRuleViolationChanges } from '../domain/rules.ts';
import { toSaveFailure } from '../domain/saveRetry.ts';
import {
  completeTask as completeTaskChanges, deletePlan as deletePlanChanges, deleteTask as deleteTaskChanges, revertTaskCompletion as revertTaskCompletionChanges,
} from '../domain/taskActions.ts';
import { withoutReenteredSecret } from '../domain/loadError.ts';
import { AppDataContext } from './useAppData.ts';
import { canRestoreLatestBackup, fetchAppData, messageOf, persistData, restoreLatestBackupOnPlatform, toLoadResult } from '../platform/appData.ts';
import { createPendingRun, installFlushOnBackground } from '../platform/flushOnBackground.ts';
import { getDesktopSync } from '../platform/desktopSync.ts';
import { subscribeCloudProgress } from '../platform/cloudProgress.ts';
import { getGallerySync } from '../platform/gallerySyncInstance.ts';
import { oldBackupWholeRestoreConfirm } from '../domain/newSyncText.ts';
import { detectPlatform } from '../platform/detect.ts';
import { cloudTargetChanged, cloudTransportChanged } from '../platform/newSyncActivation.ts';
import type { DesktopLoadResult, DesktopSync, DesktopSyncStatus } from '../platform/desktopSync.ts';
import type { AppLoadResult } from '../platform/appData.ts';
import type { LoadErrorInfo } from '../domain/loadError.ts';
import type { SaveFailure } from '../domain/saveRetry.ts';
import type { LifeSyncData, PomodoroRecord, SubTask } from '../types/data.ts';
import type { CloudProgress, LoadFailure, RestoreBackupResult, RestoreInfo, SecretField } from '../types/electronApi.ts';
import type {
  AppDataContextValue, CompleteSubTaskOptions, DataUpdater, LoadBusy, LoadErrorState, RevertTaskCompletionOptions, SyncClampOptions, TicketNotification,
} from './useAppData.ts';

// 新同步（沙盒限定）沒開時用的空訂閱：useSyncExternalStore 一律要給
const noSyncSubscribe = () => () => {};
const noSyncStatus = (): DesktopSyncStatus | null => null;

// 新同步開檔時補蓋了戳記（或換了裝置代號）：讀完要馬上存一次。用一個不會等於任何資料的物件當「還沒存」
const NOT_SAVED_YET = {} as LifeSyncData;

// 新同步啟用（資料已轉換）時：完成次數照實加減，可以變成負數（A13；只在畫面上顯示 0）
const SYNC_CLAMP_OFF: SyncClampOptions = { clampCompletionCount: false };

export const AppDataProvider = ({ children }: { children?: ReactNode }) => {
  const [ticketNotification, setTicketNotification] = useState<TicketNotification | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState<CloudProgress | null>(null); // { current, total, message }

  // 監聽全局同步進度：只更新進度文字，「處理中」由發起的程式自己開關（原因見 cloudProgress.ts）
  useEffect(() => subscribeCloudProgress(window.electronAPI, setSyncProgress), []);

  // 通知自動關閉處理
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (ticketNotification) {
      timer = setTimeout(() => setTicketNotification(null), 3000);
    }
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [ticketNotification]);

  const [data, setData] = useState(createDefaultData);
  const [isLoading, setIsLoading] = useState(true);
  // 讀檔失敗：{ code, error, dataFile?, at }。此時畫面改顯示讀檔失敗畫面，而且一律不存檔，避免空白資料蓋掉原檔
  const [loadError, setLoadError] = useState<LoadErrorState | null>(null);
  // 存檔失敗（H9）：{ code, error, blocked, failures, retryInMs, at }，畫面上方顯示紅色提示並自動重試
  const [saveError, setSaveError] = useState<SaveFailure | null>(null);
  // 改變這個數字就會再存一次（自動重試、「立即重試」按鈕）
  const [saveRetryNonce, setSaveRetryNonce] = useState(0);
  // 失敗狀態下正在重試（只在失敗時才更新，平常存檔不會因此多重繪一次）
  const [isRetryingSave, setIsRetryingSave] = useState(false);
  const saveFailedRef = useRef(false);
  // 還在等的存檔（修改後 500 毫秒才存）；手機退到背景時提早執行
  const pendingSaveRef = useRef(createPendingRun());
  const saveFailCountRef = useRef(0);
  const lastFailedSeqRef = useRef(0);
  // 新同步：正在經過控制器存的那一份（沒有時 null）
  const inFlightSaveRef = useRef<{ target: LifeSyncData; done: Promise<void> } | null>(null);

  // 關窗前存檔用：記住最新資料、最後一次確定存好的資料，以及是否允許存檔
  const latestDataRef = useRef(data);
  const savedDataRef = useRef(data);
  const canSaveRef = useRef(false);
  // 存檔要求的編號，避免較舊的存檔結果蓋掉較新的「已存」狀態
  const saveSeqRef = useRef(0);
  const savedSeqRef = useRef(0);

  // 新同步（只在沙盒加 --new-sync 時打開；見 src/platform/desktopSync.ts）。沒開時一直是 null，下面所有新同步的分支都不會走到
  const [newSync, setNewSync] = useState<DesktopSync | null>(null);
  const syncRef = useRef<DesktopSync | null>(null);
  const newSyncStatus = useSyncExternalStore(newSync ? newSync.subscribe : noSyncSubscribe, newSync ? newSync.getStatus : noSyncStatus);
  // 資料已經轉換成新同步格式：完成次數不再在資料裡壓到 0
  const syncClampOptions = newSyncStatus?.mode === 'active' ? SYNC_CLAMP_OFF : undefined;
  // 開檔時的提醒（新同步打開、資料檔格式太新等）
  const [loadWarning, setLoadWarning] = useState<string | null>(null);

  const markSaved = (seq: number, savedData: LifeSyncData) => {
    if (seq > savedSeqRef.current) {
      savedSeqRef.current = seq;
      savedDataRef.current = savedData;
    }
  };

  useEffect(() => {
    latestDataRef.current = data;
  }, [data]);

  // 讀檔失敗畫面（H8）的狀態：正在重試或還原、上一次還原失敗的原因
  const [loadBusy, setLoadBusy] = useState<LoadBusy>(null); // 'retry' | 'restore' | null
  const [restoreFailure, setRestoreFailure] = useState<LoadErrorInfo | null>(null);
  // 從備份還原成功後顯示的提示：{ restoredFrom, restoredFromTime, preservedAs }
  const [restoreNotice, setRestoreNotice] = useState<RestoreInfo | null>(null);
  // 這台電腦解不開的雲端密碼欄位（例如資料從另一台電腦搬過來），畫面上提示重新輸入
  const [secretsUnavailable, setSecretsUnavailable] = useState<SecretField[]>([]);

  // 讀取結果的共同處理：成功就換上資料、開放存檔；失敗就記下錯誤，畫面改顯示讀檔失敗畫面
  // needsSave：新同步開檔時補蓋了戳記或換了裝置代號，讀完要馬上存一次（原本的讀檔不會傳）
  const finishLoad = useCallback((result: AppLoadResult, needsSave = false) => {
    if (!result.ok) {
      const info: LoadErrorState = {
        code: result.code || 'LOAD_FAILED',
        error: result.error || '讀取資料失敗',
        dataFile: result.dataFile,
        // 讓錯誤畫面顯示「最後一次讀取的時間」，按重試後仍失敗也看得出來有重新讀過
        at: new Date().toISOString(),
      };
      console.error('Failed to load data:', info);
      // isLoading 保持 true，也不會觸發存檔
      setLoadError(info);
      return false;
    }
    if (result.secretsUnavailable.length > 0) {
      console.warn('部分雲端密碼無法解密，請重新輸入:', result.secretsUnavailable);
    }
    latestDataRef.current = result.data;
    savedDataRef.current = needsSave ? NOT_SAVED_YET : result.data;
    canSaveRef.current = true;
    setData(result.data);
    setSecretsUnavailable(result.secretsUnavailable);
    setLoadError(null);
    setIsLoading(false);
    return true;
  }, []);

  const clearSaveFailure = useCallback(() => {
    saveFailedRef.current = false;
    saveFailCountRef.current = 0;
    setSaveError(null);
  }, []);

  // 存一次檔（0.5 秒延遲到了、新同步要先存好時）。新同步沒開時和原本 effect 裡的存檔一模一樣（persistData）。
  // force：內容和最後一次存好的相同也存（新同步換了裝置代號、換上同步結果之後要照常存一次）
  const saveDataNow = useCallback(async (target: LifeSyncData, force = false) => {
    if (target === savedDataRef.current && !force) {
      // 期間已經存好了（例如關窗前的同步存檔）
      if (saveFailedRef.current) clearSaveFailure();
      return;
    }
    const seq = ++saveSeqRef.current;
    const retrying = saveFailedRef.current;
    if (retrying) setIsRetryingSave(true);
    // 新同步：記下正在存哪一份，控制器要「先存好」（flushPending）時同一份不必再排一次。
    // 整個存檔流程（含失敗的紀錄）做完才算完，等的人才看得到這次是成功還是失敗
    let inFlight: { target: LifeSyncData; done: Promise<void> } | null = null;
    let finishInFlight = () => {};
    try {
      const sync = syncRef.current;
      if (sync) {
        inFlight = { target, done: new Promise<void>((resolve) => { finishInFlight = resolve; }) };
        inFlightSaveRef.current = inFlight;
        // 新同步：排隊、先加存檔號碼、蓋戳記再寫。這份已經不是畫面上的資料時略過（較新的會自己存）
        if (!(await sync.save(target))) return;
      } else {
        await persistData(target);
      }
      markSaved(seq, target);
      // 比最後一次失敗還新的存檔成功了，失敗的修改也已經包含在裡面
      if (seq > lastFailedSeqRef.current && saveFailedRef.current) clearSaveFailure();
    } catch (error) {
      console.error('Failed to save data:', error);
      // 較新的存檔已經成功，這次較舊的失敗不必理會
      if (seq > savedSeqRef.current) {
        lastFailedSeqRef.current = seq;
        saveFailedRef.current = true;
        saveFailCountRef.current += 1;
        setSaveError(toSaveFailure(error, saveFailCountRef.current));
      }
    } finally {
      if (retrying) setIsRetryingSave(false);
      if (inFlight && inFlightSaveRef.current === inFlight) inFlightSaveRef.current = null;
      finishInFlight();
    }
  }, [clearSaveFailure]);

  // 新同步：讀檔（換代號、補蓋戳記都在控制器裡做完），讀成功就開始自動同步
  const loadWithSync = useCallback(async (sync: DesktopSync, read: () => Promise<DesktopLoadResult>) => {
    const loaded = await read();
    const ok = finishLoad(loaded.result, loaded.needsSave);
    setLoadWarning(loaded.warning);
    if (ok) {
      sync.start();
      // 圖庫同步（第 5 階段）：有控制器才建立，接上後跟著資料同步跑；建不起來也不影響其他功能
      void getGallerySync();
    }
    return { loaded, ok };
  }, [finishLoad]);

  // Load data
  useEffect(() => {
    let cancelled = false;
    void getDesktopSync().then((sync) => {
      if (!sync) {
        // 新同步沒開（一般情況）：和原本一樣
        return fetchAppData().then((result) => {
          if (!cancelled) finishLoad(result);
        });
      }
      syncRef.current = sync;
      setNewSync(sync);
      // 控制器是整個 App 共用的；StrictMode 重跑時再接一次也沒關係，讀檔也只會讀一次
      sync.attach({
        render: (next) => setData(next),
        flushPending: async () => {
          pendingSaveRef.current.cancel();
          if (!canSaveRef.current) return;
          const needsSave = (d: LifeSyncData | null): d is LifeSyncData => Boolean(d) && (d !== savedDataRef.current || saveFailedRef.current);
          let current = sync.currentData();
          if (!needsSave(current)) return;
          // 同一份正在存（0.5 秒的延遲剛到、或另一個「先存好」剛開始）：等它做完；存好了就不再多存一次，
          // 失敗了（或期間又改了）才再存
          const inFlight = inFlightSaveRef.current;
          if (inFlight && inFlight.target === current) {
            await inFlight.done;
            current = sync.currentData();
            if (!needsSave(current)) return;
          }
          await saveDataNow(current);
        },
        saveNow: (next, force) => saveDataNow(next, force),
      });
      return sync.load().then(async (loaded) => {
        if (cancelled) return;
        await loadWithSync(sync, async () => loaded);
      });
    });
    return () => {
      cancelled = true;
    };
  }, [finishLoad, saveDataNow, loadWithSync]);

  // 讀檔失敗畫面的「重試」
  const retryLoad = async () => {
    if (loadBusy) return;
    setLoadBusy('retry');
    setRestoreFailure(null);
    const sync = syncRef.current;
    if (sync) await loadWithSync(sync, () => sync.load());
    else finishLoad(await fetchAppData());
    setLoadBusy(null);
  };

  // 讀檔失敗畫面的「載入最近一次自動備份」（電腦版、Android App 有；瀏覽器模式沒有）
  const canRestoreFromBackup = canRestoreLatestBackup();
  const restoreFromBackup = async () => {
    if (loadBusy || !canRestoreFromBackup) return;
    setLoadBusy('restore');
    setRestoreFailure(null);
    let res: RestoreBackupResult;
    try {
      // 電腦版：主程序（electronAPI.restoreLatestBackup）；手機：手機的存檔層，還原後換裝置代號（見 appData.ts）
      res = await restoreLatestBackupOnPlatform();
    } catch (error) {
      res = { status: 'error', code: 'RESTORE_FAILED', error: messageOf(error) || String(error) };
    }
    if (res && (res.status === 'ok' || res.status === 'new')) {
      const sync = syncRef.current;
      if (sync) {
        // 新同步：主程序（手機是 appData.ts 的還原）已經換了裝置代號（A4）；控制器一定再換一次，並避免備份裡還沒蓋戳記的修改重複算（A56、S2-11）
        // 沒有 _sync 的舊備份會讓兩台一起回到那份：開始同步前先問用戶
        const { loaded } = await loadWithSync(sync, () =>
          sync.restoreFromBackup(toLoadResult(res), {
            confirmWholeRestore: () => confirm(oldBackupWholeRestoreConfirm(detectPlatform() === 'capacitor' ? 'phoneUser' : sync.configSource === 'user' ? 'desktopUser' : 'sandbox')),
          }),
        );
        if (loaded.result.ok) setRestoreNotice({ restoredFrom: res.restoredFrom, restoredFromTime: res.restoredFromTime, preservedAs: res.preservedAs });
      } else {
        finishLoad(toLoadResult(res));
        setRestoreNotice({ restoredFrom: res.restoredFrom, restoredFromTime: res.restoredFromTime, preservedAs: res.preservedAs });
      }
    } else {
      console.error('Failed to restore from backup:', res);
      // 不是 ok 也不是 new，就是還原失敗的結果；型別檢查分辨不出「兩個都不是」，所以用 as 說明
      const failure = res as LoadFailure | null | undefined;
      setRestoreFailure({ code: failure?.code, error: failure?.error });
    }
    setLoadBusy(null);
  };

  // Save data
  useEffect(() => {
    if (isLoading || loadError) return;
    // 和最後一次存好的內容相同（例如剛載入完），不必再存；但失敗狀態下仍要往下走，才能清掉紅色提示
    if (data === savedDataRef.current && !saveFailedRef.current) return;
    // 修改後 500 毫秒才存（連續修改只存一次）；手機退到背景時會提早存（見下面的 installFlushOnBackground）
    const pendingSave = pendingSaveRef.current;
    pendingSave.schedule(() => void saveDataNow(data), 500);
    return () => pendingSave.cancel();
  }, [data, isLoading, loadError, saveRetryNonce, saveDataNow]);

  // 新同步：資料變了，最後一次修改後 30 秒同步（讀檔、同步換上的資料不算）
  useEffect(() => {
    newSync?.noteChange(data);
  }, [data, newSync]);

  // 第 6 階段 S5：電腦版用自己的雲端設定開著新同步時（configSource 'user'），網址、使用者名稱、應用程式密碼改了就重建連線
  // （下一次同步用新的設定）。主密碼不算：新同步開著時不能改（控制器一直用第一次用上的那個）。
  // 網址或使用者名稱改了（可能換了一個雲端）還要重新檢查雲端（F6：清掉 activation.probe）。
  // 'test'（沙盒的測試設定）和手機都不經過這裡（手機的設定頁存檔後自己呼叫 reconfigure）
  const userCloudSync = newSync?.configSource === 'user' ? newSync : null;
  const lastCloudConfigRef = useRef<LifeSyncData['cloudConfig'] | null>(null);
  useEffect(() => {
    if (!userCloudSync || isLoading) return;
    const prev = lastCloudConfigRef.current;
    lastCloudConfigRef.current = data.cloudConfig;
    if (prev && cloudTransportChanged(prev, data.cloudConfig)) userCloudSync.reconfigure({ resetProbe: cloudTargetChanged(prev, data.cloudConfig) });
  }, [data.cloudConfig, userCloudSync, isLoading]);

  // 第 6 階段 F7：改新同步開關（會重新啟動 App）之前，把還在等的存檔馬上存完。
  // 回傳有沒有存好（失敗時不可以改開關：主程序不會替畫面存檔，關窗時的同步存檔只是保險）
  const flushPendingSave = useCallback(async (): Promise<boolean> => {
    pendingSaveRef.current.cancel();
    if (!canSaveRef.current) return false;
    const inFlight = inFlightSaveRef.current;
    if (inFlight) await inFlight.done;
    // 新同步開著時，畫面上的資料以控制器的為準（和 flushPending 一樣）
    const sync = syncRef.current;
    const latest = sync ? sync.currentData() : latestDataRef.current;
    if (!latest) return false;
    if (latest !== savedDataRef.current || saveFailedRef.current) await saveDataNow(latest);
    return !saveFailedRef.current;
  }, [saveDataNow]);

  // 手機（Capacitor）退到背景時，把還在等的存檔馬上存完：之後 App 隨時可能被滑掉或被系統關掉。
  // 電腦版關窗時由下面的 beforeunload 同步存檔處理；電腦版和瀏覽器模式這裡什麼都不做。
  // 手機有新同步控制器時不在這裡存：控制器自己接了 App 進背景（phoneSync.ts），會先存好畫面上最新的資料再同步，
  // 這裡再存一次只會和它搶著存同一份（多寫一次、多用一個存檔號碼）
  useEffect(() => installFlushOnBackground(() => {
    if (syncRef.current) return;
    pendingSaveRef.current.flush();
  }), []);

  // 存檔失敗後自動重試：2、5、10、30 秒，之後每 60 秒一次。
  // 被擋下的存檔（SAVE_BLOCKED：資料沒有成功載入；FORMAT_TOO_NEW：資料檔是較新版本的程式存的）重試也沒用，不自動重試。
  useEffect(() => {
    if (!saveError || saveError.retryInMs == null) return;
    const timer = setTimeout(() => setSaveRetryNonce((n) => n + 1), saveError.retryInMs);
    return () => clearTimeout(timer);
  }, [saveError]);

  // 紅色提示上的「立即重試」
  const retrySaveNow = () => setSaveRetryNonce((n) => n + 1);

  // 關閉視窗或重新整理前，立刻把還沒存的資料同步存完（只限 Electron）。
  // 注意：這裡不可設定 returnValue 或呼叫 preventDefault，否則 Electron 會默默取消關窗。
  useEffect(() => {
    const handleBeforeUnload = () => {
      if (!window.electronAPI?.saveDataSync) return;
      if (!canSaveRef.current) return;
      const sync = syncRef.current;
      // 新同步打開時，畫面資料的「真相」在控制器裡（latestDataRef 要等重繪後才更新）
      const latest = sync?.currentData() ?? latestDataRef.current;
      if (latest === savedDataRef.current) return;
      const seq = ++saveSeqRef.current;
      try {
        if (sync) {
          // 新同步：身分檔先加存檔號碼、蓋戳記，再同步寫入
          if (sync.saveSync(latest)) markSaved(seq, latest);
          else console.error('Failed to save data before unload (new sync)');
          return;
        }
        const res = window.electronAPI.saveDataSync(latest);
        if (res?.success) {
          markSaved(seq, latest);
        } else {
          console.error('Failed to save data before unload:', res?.error);
        }
      } catch (error) {
        console.error('Failed to save data before unload:', error);
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // 畫面改資料：新同步讀完檔之後，一律經過控制器（同步算出結果、登記，再交給 React）；沒開時就是原本的 setData
  const setDataTracked = useCallback((action: SetStateAction<LifeSyncData>) => {
    const sync = syncRef.current;
    if (sync && sync.isLoaded()) sync.apply(action);
    else setData(action);
  }, []);

  const updateData = (updater: DataUpdater) => setDataTracked(prev => {
    const newData = typeof updater === 'function' ? updater(prev) : updater;
    return { ...prev, ...newData };
  });

  // 成就與維度的進度。跟著計畫一起收起來、沒做完的一次性任務不算（Q13，規則見 domain/plans.ts）
  // 新同步啟用時完成次數可能存成負數（A13）：只在這裡（畫面上）當成 0
  const getIndicatorStats: AppDataContextValue['getIndicatorStats'] = (indicatorId) =>
    countIndicatorProgress(data, indicatorId, syncClampOptions ? { clampCompletionCount: true } : undefined);

  // 重排優先順序（1..n），規則見 domain/tasks.ts
  const reorderPriorityTasks = renumberPriorityTasks;

  // 今天的本地日期。程式開著跨過午夜時，每分鐘檢查一次，日期變了就更新，讓優先任務清單重新計算
  const [todayStr, setTodayStr] = useState(getTodayStr);
  useEffect(() => {
    const timer = setInterval(() => {
      const current = getTodayStr();
      setTodayStr(prev => (prev === current ? prev : current));
    }, 60 * 1000);
    return () => clearInterval(timer);
  }, []);

  const activePriorityTasks = useMemo(
    () => computeActivePriorityTasks(data.subTasks, parseLocalDate(todayStr) || new Date()),
    [data.subTasks, todayStr]
  );

  // Business Logic Methods
  // 完成整個計畫：還在進行中的任務跟著計畫一起收起來，並記下是跟著哪個計畫（Q13，規則見 domain/plans.ts）
  const toggleMajorTask = (taskId: string) => {
    updateData(prev => {
      const changes = archivePlan(prev, taskId);
      return changes ? { ...prev, ...changes } : prev;
    });
  };

  // 恢復計畫：跟著計畫一起收起來的任務也一起回到進行中，優先順序盡量排回原本的位置
  const restoreMajorTask = (taskId: string) => {
    updateData(prev => {
      const changes = restorePlan(prev, taskId);
      return changes ? { ...prev, ...changes } : prev;
    });
  };

  // 防連點：一次性任務完成後，那一列會播放約 0.3 秒的淡出動畫。動畫期間它還點得到，
  // 而且拿的是完成前的舊資料，連點會被完成兩次（兩筆紀錄、發兩次券、歸檔兩份）。
  // 所以記住剛完成的一次性任務 id，1.5 秒內同一個 id 再呼叫就直接回傳 null。
  // 撤銷完成（revertTaskCompletion、uncompleteSubTask）時要把 id 清掉，否則撤銷後 1.5 秒內重新完成會沒有反應。
  // 選擇在這裡擋而不是在任務清單畫面擋：番茄鐘等所有呼叫入口都會一起受到保護，也不用改畫面。
  const [oneTimeCompletionGuard] = useState(() => createRecentGuard(1500));

  // options.recordId：指定要撤銷哪一筆完成紀錄（番茄鐘用，避免撤銷到同一個任務別的紀錄）；
  // 那筆紀錄已經不在（例如已在任務清單撤銷過）時什麼都不做
  const revertTaskCompletion = (id: string, skipTicketUpdate = false, options: RevertTaskCompletionOptions = {}) => {
    oneTimeCompletionGuard.clear(id);
    applyRevertTaskCompletion(id, skipTicketUpdate, options.recordId);
  };

  // 規則見 domain/taskActions.ts；這裡只負責「扣了幾張券」的提示
  const applyRevertTaskCompletion = (id: string, skipTicketUpdate: boolean, recordId: string | undefined) => updateData(prev => {
    const result = revertTaskCompletionChanges(prev, id, { recordId, deductTickets: !skipTicketUpdate, ...syncClampOptions });
    if (!result) return prev;
    if (result.ticketsDeducted > 0) {
      setTicketNotification({ count: result.ticketsDeducted, type: 'loss', id: crypto.randomUUID() });
    }
    return { ...prev, ...result.changes };
  });

  const uncompleteSubTask = (id: string) => {
    oneTimeCompletionGuard.clear(id);
    updateData(prev => {
      const task = prev.archivedSubTasks.find(t => t.id === id);
      if (task?.archivedWithPlanId) return prev;
      if (task) return { ...prev, archivedSubTasks: prev.archivedSubTasks.filter(t => t.id !== id), subTasks: [...prev.subTasks, { ...task, completed: false }] };
      return prev;
    });
  };

  // 刪除任務、刪除計畫：連同完成紀錄一起刪，並扣回那些紀錄記的券（規則見 domain/taskActions.ts）
  const deleteSubTask = (id: string) => updateData(prev => {
    const { changes, ticketsDeducted } = deleteTaskChanges(prev, id);
    if (ticketsDeducted > 0) {
      setTicketNotification({ count: ticketsDeducted, type: 'loss', id: crypto.randomUUID() });
    }
    return { ...prev, ...changes };
  });

  const deleteMajorTask = (id: string) => updateData(prev => {
    const { changes, ticketsDeducted } = deletePlanChanges(prev, id);
    if (ticketsDeducted > 0) {
      setTicketNotification({ count: ticketsDeducted, type: 'loss', id: crypto.randomUUID() });
    }
    return { ...prev, ...changes };
  });

  // 停止重複任務：不再出現在清單，完成紀錄、完成次數、抽卡券都保留（規則見 domain/tasks.ts）
  const stopSubTask = (id: string) => updateData(prev => {
    const changes = stopSubTaskChanges(prev, id);
    return changes ? { ...prev, ...changes } : prev;
  });

  // 恢復停止的任務：放回清單，不動完成紀錄、完成次數和抽卡券
  const restoreStoppedSubTask = (id: string) => updateData(prev => {
    const changes = restoreStoppedSubTaskChanges(prev, id);
    return changes ? { ...prev, ...changes } : prev;
  });

  /**
   * 完成一個子任務：寫完成紀錄、更新次數或歸檔。被拒絕（今日已完成、有未完成的優先任務）時回傳 null。
   * 這裡不發券，券由呼叫端發。
   * options.rewardTickets：完成紀錄要記下的實際發券數，不給就用任務設定的張數。番茄鐘傳 0：
   *   券要到結算按「領取」才給，領取時才把紀錄改成任務的張數（見 domain/pomodoro.ts）。
   * options.recordId：完成紀錄要用的 id（番茄鐘先產生好，結算和撤銷時才找得到這一筆）。
   */
  const completeSubTaskData = (id: string, options: CompleteSubTaskOptions = {}): SubTask | null => {
    // 剛完成的一次性任務，在淡出動畫期間連點又被完成一次：直接忽略
    if (oneTimeCompletionGuard.isBlocked(id)) return null;

    const task = data.subTasks.find(t => t.id === id);
    if (!task) return null;

    if (task.type === 'daily' || task.type === 'weekly') {
      const todayStr = getTodayStr();
      if (task.lastCompletedAt && task.lastCompletedAt.startsWith(todayStr)) {
        alert('這個任務今天已經完成了。');
        return null;
      }
    }

    if (task.type !== 'infinite' && activePriorityTasks.length > 0) {
      const topPriority = activePriorityTasks[0];
      if (task.id !== topPriority.id) {
        alert(`還有優先任務沒完成，請先完成「${topPriority.title || '未命名任務'}」。`);
        return null;
      }
    }

    if (isOneTimeTask(task)) oneTimeCompletionGuard.mark(id);

    const majorTask = data.majorTasks.find(m => m.id === task.majorTaskId) ||
                      data.archivedTasks.find(m => m.id === task.majorTaskId);

    // 寫完成紀錄、更新次數或歸檔（規則見 domain/taskActions.ts）。紀錄的內容用上面檢查過的 task
    updateData(prev => {
      const now = new Date();
      return {
        ...prev,
        ...completeTaskChanges(prev, {
          task,
          planTitle: majorTask?.title,
          recordId: options.recordId || crypto.randomUUID(),
          completedAt: now.toISOString(),
          // lastCompletedAt 用「本地時間標 Z」格式
          lastCompletedAt: getLocalISOString(now),
          rewardTickets: options.rewardTickets,
        }),
      };
    });

    return task;
  };

  const addPomodoroRecord = (record: PomodoroRecord) => {
    updateData(prev => ({
      ...prev,
      pomodoroHistory: [record, ...prev.pomodoroHistory]
    }));
  };

  const deletePomodoroRecord = (id: string) => {
    updateData(prev => ({
      ...prev,
      pomodoroHistory: prev.pomodoroHistory.filter(r => r.id !== id)
    }));
  };

  // 行動準則的扣券（規則見 domain/rules.ts）；這裡負責 id、時間和提示
  const violateRule = (ruleId: string) => updateData(prev => {
    const rule = prev.rules.find(r => r.id === ruleId);
    if (!rule) return prev;
    const { changes, ticketsDeducted } = recordRuleViolation(prev, { rule, id: crypto.randomUUID(), at: new Date().toISOString() });
    if (ticketsDeducted > 0) setTicketNotification({ count: ticketsDeducted, type: 'penalty', id: crypto.randomUUID() });
    return { ...prev, ...changes };
  });

  const undoRuleViolation = (id: string) => updateData(prev => {
    const result = undoRuleViolationChanges(prev, id);
    if (!result) return prev;
    if (result.ticketsReturned > 0) setTicketNotification({ count: result.ticketsReturned, type: 'refund', id: crypto.randomUUID() });
    return { ...prev, ...result.changes };
  });

  const addLotteryTickets = (amount: number) => {
    updateData(prev => ({
      ...prev,
      lotteryTickets: (prev.lotteryTickets || 0) + amount
    }));
  };

  const consumeLotteryTickets = (amount: number) => {
    if (data.lotteryTickets < amount) return false;
    updateData(prev => ({
      ...prev,
      lotteryTickets: prev.lotteryTickets - amount
    }));
    return true;
  };

  const value: AppDataContextValue = {
    data,
    setData: setDataTracked,
    updateData,
    isLoading,
    loadError,
    loadBusy,
    restoreFailure,
    retryLoad,
    canRestoreFromBackup,
    restoreFromBackup,
    restoreNotice,
    dismissRestoreNotice: () => setRestoreNotice(null),
    secretsUnavailable,
    dismissSecretsNotice: () => setSecretsUnavailable([]),
    // 設定頁重新輸入了解不開的密碼（WebDAV 密碼、確認後的主密碼）時呼叫，提示裡就不再列這個欄位
    markSecretReentered: (field) => setSecretsUnavailable((prev) => withoutReenteredSecret(prev, field)),
    saveError,
    isRetryingSave,
    retrySaveNow,
    getIndicatorStats,
    reorderPriorityTasks,
    activePriorityTasks,
    todayStr,
    toggleMajorTask,
    restoreMajorTask,
    revertTaskCompletion,
    uncompleteSubTask,
    deleteSubTask,
    deleteMajorTask,
    stopSubTask,
    restoreStoppedSubTask,
    violateRule,
    undoRuleViolation,
    completeSubTaskData,
    addPomodoroRecord,
    deletePomodoroRecord,
    addLotteryTickets,
    consumeLotteryTickets,
    ticketNotification,
    setTicketNotification,
    isSyncing,
    setIsSyncing,
    syncProgress,
    setSyncProgress,
    newSync,
    newSyncStatus,
    flushPendingSave,
    syncClampOptions,
    loadWarning,
    dismissLoadWarning: () => setLoadWarning(null),
  };

  return (
    <AppDataContext.Provider value={value}>
      {children}
    </AppDataContext.Provider>
  );
};
