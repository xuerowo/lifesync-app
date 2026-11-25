// 「鬧鐘小測試」（測試版設定頁最下面）的文字和判斷：測試項目、說明、紀錄怎麼顯示。
// 純函式，不碰外掛和畫面，方便測試（tests/alarmTest.test.ts）。畫面在 src/components/AlarmTest/AlarmTestPanel.tsx。
// 這個畫面給不熟電腦的人看：一律用白話中文，不出現英文和術語。
import type { AlarmExitInfo, AlarmLaunch, AlarmRun, PomodoroAlarmStatus, RingStoppedBy } from './pomodoroAlarmPlugin.ts';

/** 測試版的 App ID 結尾是 .test（android/app/build.gradle 的 applicationIdSuffix） */
export const isTestAppId = (id: string | null | undefined): boolean => typeof id === 'string' && id.endsWith('.test');

export type AlarmTestKind = 'foreground' | 'screenOff' | 'swipe' | 'clearAll';

export interface AlarmTestKindInfo {
  id: AlarmTestKind;
  /** 按鈕上的字 */
  label: string;
  /** 等待時要做的事（一步一行） */
  steps: string[];
}

export const ALARM_TEST_KINDS: readonly AlarmTestKindInfo[] = [
  {
    id: 'screenOff',
    label: '關螢幕',
    steps: [
      '按一下電源鍵，把螢幕關掉。',
      '手機放著不要動，等時間到。',
      '想確認手機很久沒動、進入深度省電時也會響：選 30 分鐘，拔掉充電線，關螢幕後放著別碰。',
    ],
  },
  {
    id: 'swipe',
    label: '滑掉 App',
    steps: [
      '從螢幕最下面往上滑、停一下，打開「最近使用的 App」。',
      '找到「LifeSync 測試版」，把它往上滑掉（只滑掉這一個）。',
      '關螢幕或做別的事，等時間到。',
    ],
  },
  {
    id: 'clearAll',
    label: '按「清除全部」',
    steps: [
      '打開「最近使用的 App」，按下面的「清除全部」（通常是一個叉叉圖示）。',
      '關螢幕或做別的事，等時間到。',
      '可以試兩次：一次沒有鎖定 LifeSync，一次照下面「小米手機的三項設定」鎖定之後再按。',
    ],
  },
  {
    id: 'foreground',
    label: 'App 開著',
    steps: ['畫面停在這裡，等時間到。'],
  },
];

export const ALARM_TEST_DELAYS_MINUTES: readonly number[] = [1, 3, 5, 30];

export const kindInfo = (kind: string | undefined): AlarmTestKindInfo | undefined =>
  ALARM_TEST_KINDS.find(k => k.id === kind);

/** 響的時間比排定的晚幾秒（四捨五入成整數；早響是負數）；還沒響是 null */
export const ringDelaySeconds = (run: Pick<AlarmRun, 'triggerAtMs' | 'firedAtMs'>): number | null => {
  if (typeof run.firedAtMs !== 'number' || typeof run.triggerAtMs !== 'number') return null;
  return Math.round((run.firedAtMs - run.triggerAtMs) / 1000);
};

/** 晚這麼多秒以內都算準時（系統排程本身就有一兩秒的誤差） */
export const ON_TIME_SECONDS = 5;

export const delayText = (seconds: number): string => {
  if (Math.abs(seconds) <= ON_TIME_SECONDS) return seconds === 0 ? '準時' : `準時（差 ${Math.abs(seconds)} 秒）`;
  if (seconds < 0) return `早了 ${-seconds} 秒`;
  if (seconds < 120) return `晚了 ${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `晚了 ${minutes} 分${rest ? ` ${rest} 秒` : '鐘'}（${seconds} 秒）`;
};

const pad = (n: number) => String(n).padStart(2, '0');

/** 時:分:秒（手機的時區） */
export const formatClock = (ms: number): string => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/** 月/日 時:分:秒；和 nowMs 同一天時只有時:分:秒 */
export const formatWhen = (ms: number, nowMs: number): string => {
  const d = new Date(ms);
  const now = new Date(nowMs);
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? formatClock(ms) : `${d.getMonth() + 1}/${d.getDate()} ${formatClock(ms)}`;
};

/** 剩下的時間，例如「2 分 05 秒」 */
export const formatRemaining = (ms: number): string => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes} 分 ${pad(seconds)} 秒` : `${seconds} 秒`;
};

const STOPPED_BY_TEXT: Record<RingStoppedBy, string> = {
  notification_button: '按了通知上的「停止鈴聲」',
  notification_swipe: '把通知滑掉',
  notification_tap: '點通知打開 App',
  app: '在 App 裡按停止',
  fullscreen_button: '按了鎖定畫面上的按鈕',
  safety_limit: '響了 60 分鐘，自動停了',
  process_died: '響到一半 App 被手機關掉，鈴聲跟著停了',
};

/**
 * 系統記下的 App 結束原因，用白話說。
 * reason 是 Android 的 ApplicationExitInfo.REASON_*；13（其他）再看系統的原始說明分得更細。
 */
export const exitReasonText = (exit: Pick<AlarmExitInfo, 'reason' | 'description'>): string => {
  const description = (exit.description ?? '').toLowerCase();
  // Android 16 把「從最近使用清單滑掉」「在背景被關掉」也記成 10（和強制停止一樣），只能看系統的說明分辨
  // （模擬器上看到的：[REMOVE TASK] remove task、[KILL BACKGROUND] kill background、[FORCE STOP] stop … due to …）
  if (description.includes('remove task')) return '從「最近使用的 App」被滑掉或清除，系統把它關掉';
  if (description.includes('kill background') || description.includes('kill all background')) return '在背景被系統關掉';
  if (description.includes('force stop')) return '被「強制停止」（在設定裡按了強制停止，或被手機的清理功能停掉）';
  switch (exit.reason) {
    case 1: return 'App 自己結束';
    case 2: return '被系統結束';
    case 3: return '手機記憶體不夠，被系統關掉';
    case 4:
    case 5: return 'App 當掉了';
    case 6: return 'App 卡住沒有回應，被系統關掉';
    case 7: return 'App 啟動失敗';
    case 8: return '權限改了，系統把 App 關掉重來';
    case 9: return '太耗電或太耗資源，被系統關掉';
    case 10: return '被「強制停止」（在設定裡按了強制停止，或被手機的清理功能停掉）';
    case 11: return '被你從系統的「執行中的 App」停止';
    case 12: return '和它一起運作的程式結束了，App 跟著被關掉';
    case 13: return '被系統關掉（其他原因）';
    case 14: return '在背景被系統凍結後關掉';
    case 15: return 'App 被停用或狀態改變';
    case 16: return 'App 更新時被關掉';
    default: return '原因不明（例如手機關機或重新開機）';
  }
};

/** silent：時間到了，但鈴聲通知沒出現或被設成不出聲 */
export type RunOutcome = 'waiting' | 'ok' | 'late' | 'silent' | 'missed' | 'cancelled' | 'overdue';

export interface RunView {
  runId: string;
  /** 「關螢幕」「滑掉 App」… */
  kindLabel: string;
  outcome: RunOutcome;
  /** 第一行：排定幾點、實際幾點、差幾秒或「沒有響」 */
  headline: string;
  /** 補充說明（每個一行） */
  details: string[];
}

/** 時間過了這麼久還沒響、鬧鐘也還排著，就提醒「時間過了還沒響」 */
export const OVERDUE_GRACE_MS = 60 * 1000;

/** 一次測試的紀錄怎麼顯示 */
export const describeRun = (run: AlarmRun, nowMs: number): RunView => {
  const kindLabel = kindInfo(run.kind)?.label ?? '其他';
  const scheduled = `排定 ${formatWhen(run.triggerAtMs, nowMs)}`;
  const details: string[] = [];
  const delay = ringDelaySeconds(run);

  if (delay != null && run.firedAtMs != null) {
    const firedText = `${scheduled} → 實際 ${formatWhen(run.firedAtMs, nowMs)}`;
    const late = delay > ON_TIME_SECONDS;
    const timeText = late ? `時間到了（${delayText(delay)}）` : '時間準時到了';
    if (run.lostFate === 'NOT_DELIVERED') details.push('檢查時還沒響，系統晚了很久才讓 LifeSync 響鈴');
    // 鈴聲通知沒出現（沒有通知權限、通知或鈴聲被關掉）：時間雖然到了，但其實沒響
    if (run.notificationShown === false) {
      details.push(run.notificationsEnabled === false
        ? 'LifeSync 的通知被關掉了，請到上面「先確認這幾項」把通知打開。'
        : '請檢查通知權限，還有「專注計時鈴聲」這類通知有沒有被關掉。');
      return { runId: run.runId, kindLabel, outcome: 'silent', headline: `${firedText}，${timeText}，但鈴聲通知沒有出現`, details };
    }
    // 頻道被調成「不出聲」（重要性低於預設）
    if (run.alarmChannelImportance != null && run.alarmChannelImportance < CHANNEL_IMPORTANCE_SOUND) {
      details.push('「專注計時鈴聲」這類通知被設成不出聲，請到通知設定把它的聲音打開。');
      return { runId: run.runId, kindLabel, outcome: 'silent', headline: `${firedText}，${timeText}，但鈴聲被設成不出聲`, details };
    }
    if (run.ringStoppedAtMs != null) {
      const rang = Math.max(0, Math.round((run.ringStoppedAtMs - run.firedAtMs) / 1000));
      const by = run.ringStoppedBy ? `（${STOPPED_BY_TEXT[run.ringStoppedBy]}）` : '';
      details.push(`響了 ${rang} 秒後停止${by}`);
    } else {
      details.push('鈴聲還沒停，或 App 沒記到怎麼停的');
    }
    return { runId: run.runId, kindLabel, outcome: late ? 'late' : 'ok', headline: `${firedText}，${delayText(delay)}`, details };
  }

  if (run.lostDetectedAtMs != null) {
    details.push(lostText(run.lostFate, run.lostConfirmedByExitReason));
    if (run.lostStoppedAtMs != null) {
      const source = run.lostStoppedAtSource === 'SHUTDOWN_BROADCAST' ? '關機'
        : run.lostStoppedAtSource === 'EXIT_INFO' ? '被停止'
          : run.lostStoppedAtSource === 'LAST_SEEN' ? '最後一次確定 App 還在跑' : '開始測試';
      details.push(`估計是 ${formatWhen(run.lostStoppedAtMs, nowMs)} 停掉的（用${source}的時間）`);
    }
    if (run.lostExit) details.push(`系統記的原因：${exitReasonText(run.lostExit)}`);
    if (run.lostFate === 'NOT_DELIVERED') details.push('可以照下面「小米手機的三項設定」設定好，再試一次。');
    details.push(`${formatWhen(run.lostDetectedAtMs, nowMs)} 檢查時發現的`);
    return { runId: run.runId, kindLabel, outcome: 'missed', headline: `${scheduled} → 沒有響`, details };
  }

  if (run.cancelledAtMs != null) {
    const how = run.cancelledBy === 'replaced' ? '開始了新的測試，這次就取消了' : '你按了取消';
    return { runId: run.runId, kindLabel, outcome: 'cancelled', headline: `${scheduled} → 沒有響（${how}）`, details };
  }

  if (nowMs > run.triggerAtMs + OVERDUE_GRACE_MS) {
    details.push('時間已經過了，還沒收到鬧鐘。可以截圖下來，回報給開發者。');
    return { runId: run.runId, kindLabel, outcome: 'overdue', headline: `${scheduled} → 時間過了還沒響`, details };
  }
  return { runId: run.runId, kindLabel, outcome: 'waiting', headline: `${scheduled} → 等待中`, details };
};

/** 通知頻道的重要性至少要這麼高才會出聲（Android 的 IMPORTANCE_DEFAULT） */
export const CHANNEL_IMPORTANCE_SOUND = 3;

/** 鬧鐘沒響的原因，用白話說；強制停止只有在系統的結束紀錄也這麼說時才說死 */
export const lostText = (fate: AlarmRun['lostFate'], confirmedForceStop: boolean | undefined): string => {
  switch (fate) {
    case 'LOST_REBOOT': return '手機重新開機過，鬧鐘被系統清掉了';
    case 'NOT_DELIVERED': return '時間到了，但系統沒有讓 LifeSync 響鈴（可能被手機的背景限制擋下）';
    default:
      return confirmedForceStop
        ? 'App 被「強制停止」，鬧鐘被系統取消了'
        : '鬧鐘被系統取消了（通常是 App 被強制停止，或被手機的清理功能停掉）';
  }
};

export interface LaunchView {
  headline: string;
  details: string[];
  /** 這次打開有發現問題（鬧鐘沒響） */
  warning: boolean;
}

/** App 打開時的檢查怎麼顯示 */
export const describeLaunch = (launch: AlarmLaunch, nowMs: number): LaunchView => {
  const details: string[] = [];
  let warning = false;
  switch (launch.fate) {
    case 'STILL_SCHEDULED':
      details.push('測試的鬧鐘還排著，沒有被取消');
      break;
    case 'FIRED':
      details.push('測試的鬧鐘已經響過');
      break;
    case 'LOST_REBOOT':
    case 'LOST_FORCE_STOP':
    case 'NOT_DELIVERED':
      details.push(`測試的鬧鐘沒有響：${lostText(launch.fate, launch.confirmedByExitReason)}`);
      warning = true;
      break;
    default:
      details.push('沒有在等的測試鬧鐘');
  }
  if (launch.fate !== 'LOST_REBOOT' && launch.previousBootCount != null && launch.bootCount != null
    && launch.previousBootCount !== launch.bootCount) {
    details.push('手機在上次打開之後重新開機過');
  }
  if (launch.exit) {
    details.push(`App 上次結束的原因：${exitReasonText(launch.exit)}（${formatWhen(launch.exit.timestamp, nowMs)}）`);
  }
  return { headline: `${formatWhen(launch.atMs, nowMs)} 打開 App`, details, warning };
};

export type LogEntry =
  | { type: 'run'; atMs: number; run: RunView }
  | { type: 'launch'; atMs: number; launch: LaunchView };

/**
 * 這次打開 App 的檢查值不值得列出來：鬧鐘還排著（滑掉、關掉後打開，確認沒被取消）、系統記了 App 怎麼結束的、重開機過。
 * 鬧鐘被清掉的那一次不列：那筆測試紀錄本身已經寫了「幾點打開 App 時發現的」。什麼都沒發生的打開也不列。
 */
export const launchWorthShowing = (launch: AlarmLaunch): boolean => {
  if (launch.fate === 'LOST_REBOOT' || launch.fate === 'LOST_FORCE_STOP' || launch.fate === 'NOT_DELIVERED') return false;
  if (launch.fate === 'STILL_SCHEDULED' || launch.exit) return true;
  return launch.previousBootCount != null && launch.bootCount != null && launch.previousBootCount !== launch.bootCount;
};

/** 測試紀錄和打開 App 的檢查排在一起，新的在前 */
export const buildLog = (runs: readonly AlarmRun[], launches: readonly AlarmLaunch[], nowMs: number): LogEntry[] => {
  const entries: LogEntry[] = [
    ...runs.map((run): LogEntry => ({ type: 'run', atMs: run.scheduledAtMs, run: describeRun(run, nowMs) })),
    ...launches.filter(launchWorthShowing)
      .map((launch): LogEntry => ({ type: 'launch', atMs: launch.atMs, launch: describeLaunch(launch, nowMs) })),
  ];
  return entries.sort((a, b) => b.atMs - a.atMs);
};

export interface PermissionView {
  ok: boolean;
  text: string;
}

/** 通知權限的狀態文字 */
export const notificationPermissionView = (status: Pick<PomodoroAlarmStatus, 'notificationPermission' | 'notificationsEnabled'>): PermissionView => {
  if (status.notificationPermission === 'granted' && status.notificationsEnabled) return { ok: true, text: '已經允許' };
  if (status.notificationPermission === 'granted') return { ok: false, text: '允許了，但通知被關掉了' };
  if (status.notificationPermission === 'denied') return { ok: false, text: '被拒絕了，要到設定裡打開' };
  return { ok: false, text: '還沒允許' };
};
