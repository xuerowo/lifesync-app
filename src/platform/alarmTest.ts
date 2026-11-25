// 「鬧鐘紀錄與小測試」（測試版設定頁最下面）的文字和判斷：測試項目、說明、紀錄怎麼顯示。
// 紀錄裡除了這裡排的小測試，還有真正的專注計時（kind 是 pomodoro:…）和鬧鐘設定時的試響（setup:testRing）。
// 純函式，不碰外掛和畫面，方便測試（tests/alarmTest.test.ts）。畫面在 src/components/AlarmTest/AlarmTestPanel.tsx。
// 這個畫面給不熟電腦的人看：一律用白話中文，不出現英文和術語（「系統的原文」那一行是給開發者看的，照原樣顯示）。
import type {
  AlarmExitInfo, AlarmLaunch, AlarmLostCause, AlarmRun, PomodoroAlarmStatus, RingStoppedBy,
} from './pomodoroAlarmPlugin.ts';
import { IMPORTANCE_HIGH, openedPageText } from '../domain/alarmSetup.ts';
import type { AlarmSetupPage, AlarmSetupRecord, XiaomiAnswerKey } from '../domain/alarmSetup.ts';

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

/** 鬧鐘設定（AlarmSetupSheet）「試一次鈴聲」排的鬧鐘的 kind */
export const SETUP_TEST_RING_KIND = 'setup:testRing';

/** 這個鬧鐘是誰排的：這裡的小測試、真正的專注計時、鬧鐘設定時的試響，或看不出來 */
export type RunSource = 'test' | 'pomodoro' | 'setup' | 'other';

export const runSourceOf = (kind: string | undefined): RunSource => {
  if (kindInfo(kind)) return 'test';
  if (typeof kind === 'string' && kind.startsWith('pomodoro:')) return 'pomodoro';
  if (kind === SETUP_TEST_RING_KIND) return 'setup';
  return 'other';
};

const POMODORO_PHASE_TEXT: Readonly<Record<string, string>> = {
  'pomodoro:focus': '專注',
  'pomodoro:break': '休息',
  'pomodoro:flowGuard': '心流',
};

/** 紀錄每一筆的標題：測試「關螢幕」、專注計時・專注、設定時試響… */
export const runTitleOf = (kind: string | undefined): string => {
  const test = kindInfo(kind);
  if (test) return `測試「${test.label}」`;
  switch (runSourceOf(kind)) {
    case 'pomodoro': {
      const phase = POMODORO_PHASE_TEXT[kind ?? ''];
      return phase ? `專注計時・${phase}` : '專注計時';
    }
    case 'setup': return '設定時試響';
    default: return '其他';
  }
};

/**
 * 專注計時有沒有在用手機的鬧鐘（同一時間只能排一個，這時開始測試會把專注計時的鬧鐘換掉）。
 * 和 planNativeAlarm 一樣：不是待機、也不在總結或結算畫面，就是在用（包含暫停中、時間到在等下一步）；
 * 手機上排著的鬧鐘是專注計時的，也算。
 */
export const pomodoroUsesAlarm = (input: {
  status: string;
  showSummary: boolean;
  showSettlement: boolean;
  activeKind?: string;
}): boolean =>
  (input.status !== 'idle' && !input.showSummary && !input.showSettlement) || runSourceOf(input.activeKind) === 'pomodoro';

export const POMODORO_BUSY_TEXT =
  '專注計時正在進行（暫停中、時間到在等下一步也算）。手機同時只能排一個鬧鐘，現在開始測試會把專注計時的鬧鐘換掉，'
  + '所以先不能按。等專注計時結束（按「停止」或做完這一輪）再來試。';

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
  fullscreen_button: '按了亮起來的畫面上的「停止鈴聲」或「打開 LifeSync」',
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

/** 系統的原始說明（英文），照原樣給開發者看；沒有就是 null */
export const exitRawText = (exit: Pick<AlarmExitInfo, 'description'>): string | null => {
  const description = (exit.description ?? '').trim();
  return description ? `系統的原文（回報用）：${description}` : null;
};

/** silent：時間到了，但鈴聲沒有出聲（用備用的鈴聲通知時，通知沒出現或被設成不出聲） */
export type RunOutcome = 'waiting' | 'ok' | 'late' | 'silent' | 'missed' | 'cancelled' | 'overdue';

export interface RunView {
  runId: string;
  /** 「關螢幕」「滑掉 App」…；不是這裡的小測試時是「專注計時」「設定時試響」「其他」 */
  kindLabel: string;
  /** 紀錄的標題：測試「關螢幕」、專注計時・專注、設定時試響… */
  title: string;
  source: RunSource;
  outcome: RunOutcome;
  /** 第一行：排定幾點、實際幾點、差幾秒或「沒有響」 */
  headline: string;
  /** 補充說明（每個一行） */
  details: string[];
}

/** 時間過了這麼久還沒響、鬧鐘也還排著，就提醒「時間過了還沒響」（準時鬧鐘） */
export const OVERDUE_GRACE_MS = 60 * 1000;
/** 不準時的鬧鐘：系統給的時間範圍是「排定到該響」的 3/4，最多 1 小時；範圍過了再等 15 分鐘（和 AlarmFate.deliveryGraceMs 相同） */
const INEXACT_MAX_WINDOW_MS = 60 * 60 * 1000;
const INEXACT_EXTRA_GRACE_MS = 15 * 60 * 1000;

/** 時間過了多久還沒收到，才提醒「時間過了還沒響」：準時鬧鐘 1 分鐘；不準時的鬧鐘、心流的保護鬧鐘照系統給的範圍 */
export const overdueGraceMs = (run: Pick<AlarmRun, 'mode' | 'exact' | 'scheduledAtMs' | 'triggerAtMs'>): number => {
  if (run.mode !== 'guard' && run.exact !== false) return OVERDUE_GRACE_MS;
  const window = Math.min(Math.max(0, run.triggerAtMs - run.scheduledAtMs) * 3 / 4, INEXACT_MAX_WINDOW_MS);
  return window + INEXACT_EXTRA_GRACE_MS;
};

/** 通知頻道的重要性至少要這麼高才會出聲（Android 的 IMPORTANCE_DEFAULT） */
export const CHANNEL_IMPORTANCE_SOUND = 3;

/** 頻道在手機設定裡的名字 */
const RING_CHANNEL_NAME = '「專注計時時間到」';
const BACKUP_CHANNEL_NAME = '「專注計時鈴聲（備用）」';

const FGS_TYPE_TEXT: Readonly<Record<string, string>> = {
  SYSTEM_EXEMPTED: '鬧鐘專用',
  MEDIA_PLAYBACK: '播放聲音',
  NONE: '舊版手機不用分',
};

const FALLBACK_REASON_TEXT: Readonly<Record<string, string>> = {
  start_not_allowed: '系統不讓 LifeSync 在背景開始響鈴',
  start_foreground_failed: '響鈴的程式起不來',
};

/** 響鈴服務沒能啟動、改用備用通知的原因；看不懂的原樣附上 */
const fallbackReasonText = (reason: string | undefined): string => {
  if (!reason) return '原因沒有記到';
  return FALLBACK_REASON_TEXT[reason] ?? `其他原因（${reason}）`;
};

/** 怎麼響的（一行）；舊紀錄沒有就是 null */
const ringingModeText = (mode: AlarmRun['ringingMode'], fgsType: string | undefined, fallbackReason: string | undefined): string | null => {
  if (mode === 'service') {
    const type = fgsType ? `（系統類型：${FGS_TYPE_TEXT[fgsType] ?? fgsType}）` : '';
    return `響的方式：LifeSync 自己放鈴聲${type}`;
  }
  if (mode === 'notification') {
    return `響的方式：LifeSync 自己放鈴聲沒有成功（${fallbackReasonText(fallbackReason)}），改用備用的鈴聲通知`;
  }
  return null;
};

/**
 * 響了，但有沒有聲音、通知有沒有跳出來。
 * - 響鈴服務（ringingMode = service）：聲音是 App 自己放的，不靠通知；通知沒出現只是看不到「停止鈴聲」，不算沒聲音。
 *   這時看「專注計時時間到」頻道的重要性：不夠高就不會跳出來、螢幕關著時不會亮。
 * - 備用的鈴聲通知（notification），或還沒分方式的舊紀錄：聲音跟著通知（「專注計時鈴聲（備用）」頻道），
 *   通知沒出現或頻道被設成不出聲，就是沒響。
 */
const soundCheck = (run: AlarmRun): { silent: string | null; details: string[] } => {
  if (run.ringingMode === 'service') {
    const details: string[] = [];
    if (run.notificationShown === false) {
      details.push(run.notificationsEnabled === false
        ? '鈴聲照響，但 LifeSync 的通知被關掉了，看不到「停止鈴聲」。請到上面「先確認這幾項」把通知打開。'
        : `鈴聲照響，但通知沒有出現，看不到「停止鈴聲」。請檢查${RING_CHANNEL_NAME}這項通知有沒有被關掉。`);
    } else if (run.ringChannelImportance != null && run.ringChannelImportance < IMPORTANCE_HIGH) {
      details.push(`鈴聲照響，但${RING_CHANNEL_NAME}這項通知沒有設成會跳出來，螢幕關著時可能不會亮起來。`);
    }
    return { silent: null, details };
  }
  if (run.notificationShown === false) {
    return {
      silent: '但鈴聲通知沒有出現',
      details: [run.notificationsEnabled === false
        ? 'LifeSync 的通知被關掉了，請到上面「先確認這幾項」把通知打開。'
        : `請檢查通知權限，還有${BACKUP_CHANNEL_NAME}這項通知有沒有被關掉。`],
    };
  }
  // 頻道被調成「不出聲」（重要性低於預設）
  if (run.alarmChannelImportance != null && run.alarmChannelImportance < CHANNEL_IMPORTANCE_SOUND) {
    return { silent: '但鈴聲被設成不出聲', details: [`${BACKUP_CHANNEL_NAME}這項通知被設成不出聲，請到通知設定把它的聲音打開。`] };
  }
  return { silent: null, details: [] };
};

/** 鈴聲怎麼停的（從 sinceMs 開始算響了幾秒） */
const ringStoppedText = (run: AlarmRun, sinceMs: number): string => {
  if (run.ringStoppedAtMs == null) return '鈴聲還沒停，或 App 沒記到怎麼停的';
  const rang = Math.max(0, Math.round((run.ringStoppedAtMs - sinceMs) / 1000));
  const by = run.ringStoppedBy ? `（${STOPPED_BY_TEXT[run.ringStoppedBy]}）` : '';
  return `響了 ${rang} 秒後停止${by}`;
};

/** App 叫它補響（ringNow）的那幾行：補響之前怎麼停的、補響的時間和方式 */
const ringNowDetails = (run: AlarmRun, nowMs: number): string[] => {
  const details: string[] = [];
  if (run.earlierRingStoppedAtMs != null) {
    const by = run.earlierRingStoppedBy ? `（${STOPPED_BY_TEXT[run.earlierRingStoppedBy]}）` : '';
    details.push(`補響之前：${formatWhen(run.earlierRingStoppedAtMs, nowMs)} 停了${by}`);
  }
  if (run.ringNowAtMs != null) {
    const how = run.ringNowMode === 'notification' ? '，用備用的鈴聲通知' : '';
    details.push(`${formatWhen(run.ringNowAtMs, nowMs)} 打開 LifeSync 時，發現還沒在響，補響了一次${how}`);
  }
  return details;
};

/** 不準時的鬧鐘的提醒（心流的保護鬧鐘本來就不準時，不提醒） */
const INEXACT_RUN_TEXT = '這次排的是不準時的鬧鐘（手機沒有給準時鬧鐘的權限，或開了下面測試用的「假裝沒有」），時間到可能晚很久才響。';

/** 取消的原因，依是誰排的說 */
const cancelledText = (run: AlarmRun, source: RunSource): string => {
  if (source === 'pomodoro') {
    return run.cancelledBy === 'replaced' ? '專注計時排了下一個鬧鐘' : '專注計時暫停、停止或改了時間';
  }
  if (run.cancelledBy === 'replaced') return '排了新的鬧鐘（新的測試或專注計時），這次就取消了';
  return source === 'test' ? '你按了取消' : '取消了';
};

/** 沒響（被清掉、沒送到）的那幾行，不含標題 */
const lostDetails = (run: AlarmRun, nowMs: number, guard: boolean): string[] => {
  const details: string[] = [];
  details.push(guard && run.lostFate === 'NOT_DELIVERED'
    ? '時間到了，但系統一直沒把它送到 LifeSync（可能被手機的背景限制擋下）'
    : lostText(run.lostFate, run.lostConfirmedByExitReason, run.lostCause));
  if (run.lostStoppedAtMs != null) {
    const source = run.lostStoppedAtSource === 'SHUTDOWN_BROADCAST' ? '關機'
      : run.lostStoppedAtSource === 'EXIT_INFO' ? '被停止'
        : run.lostStoppedAtSource === 'LAST_SEEN' ? '最後一次確定 App 還在跑' : '排鬧鐘';
    details.push(`估計是 ${formatWhen(run.lostStoppedAtMs, nowMs)} 停掉的（用${source}的時間）`);
  }
  if (run.lostExit) {
    details.push(`系統記的原因：${exitReasonText(run.lostExit)}`);
    const raw = exitRawText(run.lostExit);
    if (raw) details.push(raw);
  }
  if (run.lostFate === 'NOT_DELIVERED') details.push('可以照下面「小米手機的三項設定」設定好，再試一次。');
  if (run.lostDetectedAtMs != null) details.push(`${formatWhen(run.lostDetectedAtMs, nowMs)} 檢查時發現的`);
  return details;
};

/** 心流的保護鬧鐘（mode = guard）：不會響，只用來發現 App 有沒有被強制停止 */
const describeGuard = (run: AlarmRun, nowMs: number, base: Omit<RunView, 'outcome' | 'headline' | 'details'>): RunView => {
  const next = `下一次 ${formatWhen(run.triggerAtMs, nowMs)}`;
  const fired = run.guardFiredCount
    ? `已經觸發 ${run.guardFiredCount} 次${run.lastGuardFiredAtMs != null ? `（最後一次 ${formatWhen(run.lastGuardFiredAtMs, nowMs)}）` : ''}`
    : '還沒觸發過';
  const title = '心流的保護鬧鐘（不會響）';
  if (run.lostDetectedAtMs != null) {
    return { ...base, outcome: 'missed', headline: `${title} → 被清掉了`, details: [...lostDetails(run, nowMs, true), fired] };
  }
  if (run.cancelledAtMs != null) {
    return { ...base, outcome: 'cancelled', headline: `${title} → 收掉了（${cancelledText(run, base.source)}）`, details: [fired] };
  }
  const details = [fired, '只用來發現 LifeSync 有沒有被強制停止；心流不倒數，所以不響鈴。'];
  if (nowMs > run.triggerAtMs + overdueGraceMs(run)) {
    return {
      ...base, outcome: 'overdue', headline: `${title} → ${next}，時間過了還沒收到`,
      details: [...details, '可以截圖下來，回報給開發者。'],
    };
  }
  return { ...base, outcome: 'waiting', headline: `${title} → ${next}`, details };
};

/** 一次鬧鐘的紀錄怎麼顯示（小測試、專注計時、設定時試響都用這個） */
export const describeRun = (run: AlarmRun, nowMs: number): RunView => {
  const source = runSourceOf(run.kind);
  const kindLabel = kindInfo(run.kind)?.label
    ?? (source === 'pomodoro' ? '專注計時' : source === 'setup' ? '設定時試響' : '其他');
  const base = { runId: run.runId, kindLabel, title: runTitleOf(run.kind), source };
  if (run.mode === 'guard') return describeGuard(run, nowMs, base);

  const scheduled = `排定 ${formatWhen(run.triggerAtMs, nowMs)}`;
  const details: string[] = [];
  if (run.exact === false) details.push(INEXACT_RUN_TEXT);
  const delay = ringDelaySeconds(run);
  const mode = ringingModeText(run.ringingMode, run.ringingFgsType, run.ringingFallbackReason);

  if (delay != null && run.firedAtMs != null) {
    const firedText = `${scheduled} → 實際 ${formatWhen(run.firedAtMs, nowMs)}`;
    const late = delay > ON_TIME_SECONDS;
    const timeText = late ? `時間到了（${delayText(delay)}）` : '時間準時到了';
    if (run.lostFate === 'NOT_DELIVERED') details.push('檢查時還沒響，系統晚了很久才讓 LifeSync 響鈴');
    const sound = soundCheck(run);
    details.push(...sound.details);
    if (sound.silent) {
      if (mode) details.push(mode);
      return { ...base, outcome: 'silent', headline: `${firedText}，${timeText}，${sound.silent}`, details };
    }
    if (mode) details.push(mode);
    details.push(...ringNowDetails(run, nowMs));
    // 補響過的話，現在的停止紀錄是補響那一次的
    details.push(ringStoppedText(run, run.ringNowAtMs ?? run.firedAtMs));
    return { ...base, outcome: late ? 'late' : 'ok', headline: `${firedText}，${delayText(delay)}`, details };
  }

  // 鬧鐘自己沒響，打開 App 時才補響
  if (run.ringNowAtMs != null) {
    if (run.lostDetectedAtMs != null) details.push(...lostDetails(run, nowMs, false));
    details.push(...ringNowDetails(run, nowMs));
    details.push(ringStoppedText(run, run.ringNowAtMs));
    return {
      ...base, outcome: 'late',
      headline: `${scheduled} → 鬧鐘沒有自己響，${formatWhen(run.ringNowAtMs, nowMs)} 打開 LifeSync 時補響`, details,
    };
  }

  if (run.lostDetectedAtMs != null) {
    details.push(...lostDetails(run, nowMs, false));
    return { ...base, outcome: 'missed', headline: `${scheduled} → 沒有響`, details };
  }

  if (run.cancelledAtMs != null) {
    return { ...base, outcome: 'cancelled', headline: `${scheduled} → 沒有響（${cancelledText(run, source)}）`, details };
  }

  if (nowMs > run.triggerAtMs + overdueGraceMs(run)) {
    details.push('時間已經過了，還沒收到鬧鐘。可以截圖下來，回報給開發者。');
    return { ...base, outcome: 'overdue', headline: `${scheduled} → 時間過了還沒響`, details };
  }
  return { ...base, outcome: 'waiting', headline: `${scheduled} → 等待中`, details };
};

/**
 * 鬧鐘沒響的原因，用白話說；強制停止只有在系統的結束紀錄也這麼說時才說死。
 * cause 是外掛判斷的原因（只有 LOST_FORCE_STOP 有）：App 更新、其他原因另外說。
 */
export const lostText = (
  fate: AlarmRun['lostFate'],
  confirmedForceStop: boolean | undefined,
  cause?: AlarmLostCause,
): string => {
  switch (fate) {
    case 'LOST_REBOOT': return '手機重新開機過，鬧鐘被系統清掉了';
    case 'NOT_DELIVERED': return '時間到了，但系統沒有讓 LifeSync 響鈴（可能被手機的背景限制擋下）';
    default:
      if (cause === 'PACKAGE_UPDATED') return 'LifeSync 更新時，鬧鐘被系統清掉了';
      if (cause === 'UNKNOWN') return '鬧鐘被系統取消了（系統記的結束原因不是強制停止，可能是手機的清理功能）';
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

/**
 * App 打開時的檢查怎麼顯示。
 * runTitle：打開時排著的那個鬧鐘的標題（例如「專注計時・專注」），從紀錄裡找；找不到就不寫
 */
export const describeLaunch = (launch: AlarmLaunch, nowMs: number, runTitle?: string): LaunchView => {
  const details: string[] = [];
  const which = runTitle ? `（${runTitle}）` : '';
  let warning = false;
  switch (launch.fate) {
    case 'STILL_SCHEDULED':
      details.push(`鬧鐘還排著，沒有被取消${which}`);
      break;
    case 'FIRED':
      details.push(`鬧鐘已經響過${which}`);
      break;
    case 'LOST_REBOOT':
    case 'LOST_FORCE_STOP':
    case 'NOT_DELIVERED':
      details.push(`鬧鐘沒有響${which}：${lostText(launch.fate, launch.confirmedByExitReason, launch.lostCause)}`);
      warning = true;
      break;
    default:
      details.push('沒有在等的鬧鐘');
  }
  if (launch.ringingDiedRunId) {
    details.push('上次響到一半，App 被手機關掉，鈴聲跟著停了');
    warning = true;
  }
  if (launch.fate !== 'LOST_REBOOT' && launch.previousBootCount != null && launch.bootCount != null
    && launch.previousBootCount !== launch.bootCount) {
    details.push('手機在上次打開之後重新開機過');
  }
  if (launch.exit) {
    details.push(`App 上次結束的原因：${exitReasonText(launch.exit)}（${formatWhen(launch.exit.timestamp, nowMs)}）`);
    const raw = exitRawText(launch.exit);
    if (raw) details.push(raw);
  }
  return { headline: `${formatWhen(launch.atMs, nowMs)} 打開 App`, details, warning };
};

export type LogEntry =
  | { type: 'run'; atMs: number; run: RunView }
  | { type: 'launch'; atMs: number; launch: LaunchView };

/**
 * 這次打開 App 的檢查值不值得列出來：鬧鐘還排著（滑掉、關掉後打開，確認沒被取消）、系統記了 App 怎麼結束的、重開機過、
 * 響到一半 App 被關掉。
 * 鬧鐘被清掉的那一次不列：那筆紀錄本身已經寫了「幾點打開 App 時發現的」。什麼都沒發生的打開也不列。
 */
export const launchWorthShowing = (launch: AlarmLaunch): boolean => {
  if (launch.ringingDiedRunId) return true;
  if (launch.fate === 'LOST_REBOOT' || launch.fate === 'LOST_FORCE_STOP' || launch.fate === 'NOT_DELIVERED') return false;
  if (launch.fate === 'STILL_SCHEDULED' || launch.exit) return true;
  return launch.previousBootCount != null && launch.bootCount != null && launch.previousBootCount !== launch.bootCount;
};

/** 鬧鐘紀錄和打開 App 的檢查排在一起，新的在前 */
export const buildLog = (runs: readonly AlarmRun[], launches: readonly AlarmLaunch[], nowMs: number): LogEntry[] => {
  const titles = new Map(runs.map(run => [run.runId, runTitleOf(run.kind)]));
  const entries: LogEntry[] = [
    ...runs.map((run): LogEntry => ({ type: 'run', atMs: run.scheduledAtMs, run: describeRun(run, nowMs) })),
    ...launches.filter(launchWorthShowing).map((launch): LogEntry => ({
      type: 'launch',
      atMs: launch.atMs,
      launch: describeLaunch(launch, nowMs, launch.activeRunId ? titles.get(launch.activeRunId) : undefined),
    })),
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

/** 「專注計時時間到」這項通知（時間到的通知；聲音不靠它，但要設成會跳出來，螢幕關著時才會亮起來） */
export const ringChannelView = (
  status: Pick<PomodoroAlarmStatus, 'ringChannelEnabled' | 'ringChannelImportance'>,
): PermissionView => {
  if (!status.ringChannelEnabled) return { ok: false, text: `${RING_CHANNEL_NAME}這項通知被關掉了` };
  if (status.ringChannelImportance != null && status.ringChannelImportance < IMPORTANCE_HIGH) {
    return { ok: false, text: `${RING_CHANNEL_NAME}這項通知沒有設成會跳出來` };
  }
  return { ok: true, text: `${RING_CHANNEL_NAME}會跳出來` };
};

/** 鬧鐘設定裡小米那幾步：答案記在哪一欄、這一步的名稱、按鈕想打開的頁面 */
const XIAOMI_ANSWER_ROWS: readonly { key: XiaomiAnswerKey; label: string; page: AlarmSetupPage }[] = [
  { key: 'autostart', label: '自動啟動', page: 'xiaomiAutostart' },
  { key: 'battery', label: '省電策略', page: 'xiaomiBattery' },
  { key: 'otherPermissions', label: '鎖定畫面顯示、後台彈出介面', page: 'xiaomiOtherPermissions' },
];

/** 鬧鐘設定（專注計時第一次開始時跳出來的那幾步）記下的東西，一項一行：做完了沒、小米那幾步答了什麼、按鈕打開了哪一頁 */
export const describeAlarmSetupRecord = (record: AlarmSetupRecord, nowMs: number): string[] => {
  const lines: string[] = [];
  lines.push(record.doneAt != null ? `鬧鐘設定：${formatWhen(record.doneAt, nowMs)} 做完` : '鬧鐘設定：還沒做完');
  if (record.dismissedIssueHash != null) lines.push('開始前的提醒：按過「先這樣，照樣開始」');
  for (const row of XIAOMI_ANSWER_ROWS) {
    const answer = record.xiaomiAnswers[row.key];
    const answerText = answer === 'yes' ? '有看到這個開關' : answer === 'no' ? '沒有看到這個開關' : '還沒回答';
    const opened = record.xiaomiAnswers.opened[row.key];
    lines.push(`「${row.label}」：${answerText}${opened ? `。${openedPageText(opened, row.page)}` : ''}`);
  }
  return lines;
};
