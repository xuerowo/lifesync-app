// 手機版專注計時和 Android 鬧鐘之間的規則（純函式，不碰 React、localStorage 和外掛，方便測試）
//
// 做法（第 4 階段計畫的 P5–P10、§3.1、§3.3）：
// - 手機的鬧鐘只負責「排時間、響鈴、停鈴、記錄」，不會改時間軸；切換階段一律由網頁做。
// - planNativeAlarm：從番茄鐘目前的狀態算出「手機這時候應該排著什麼」（計畫）。
//   畫面上任何按鈕（暫停、繼續、跳過、心流、停止…）改了狀態，計畫就跟著變，不必每個按鈕各自去叫外掛。
// - nativeCallsFor：比較上一次的計畫、已經排好的鬧鐘和新計畫，算出要叫外掛做哪幾件事（沒變就什麼都不做）。
// - decideStartup：打開 App 時，看手機記下的鬧鐘結果，決定「關掉 App 的那段時間」要不要算（決定 C）：
//   被滑掉、被系統關掉照樣計時；強制停止、重開機才暫停在停下來的那一刻。
// - 通知列、鈴聲通知上的文字也在這裡產生。

import { isLongBreak } from './pomodoro.ts';
import {
  applyAppStopPause,
  applyLastTickRule,
  awaitingOf,
  lastEventMs,
  pomodoroClock,
} from './pomodoroClock.ts';
import type { PomodoroSettings, PomodoroStatus } from './pomodoro.ts';
import type { AppStopPauseState } from './pomodoroClock.ts';
import type { PomodoroEvent, PomodoroEventType } from '../types/data.ts';

export { applyAppStopPause } from './pomodoroClock.ts';

/** 算「這個階段在哪一刻歸零」時用的「很久以後」：時間軸上的事件都已經發生，結果不會因為現在幾點而改變 */
export const FAR_FUTURE_MS = 8.64e15;

/** 心流的保護鬧鐘：總專注（專注 + 心流）滿 300 分鐘（抽卡券的上限）時觸發，之後每 300 分鐘再排一次 */
export const FLOW_GUARD_WORK_SECONDS = 300 * 60;
const FLOW_GUARD_REPEAT_MS = 300 * 60 * 1000;

/** 排在手機上的鬧鐘分類（外掛的 kind）；開頭是 pomodoro: 的才是專注計時排的，其他（例如鬧鐘小測試）不能動 */
export type NativeRunKind = 'pomodoro:focus' | 'pomodoro:break' | 'pomodoro:flowGuard';
const OUR_KIND_PREFIX = 'pomodoro:';

/** 通知列上那則「計時中」通知的內容（和外掛的 OngoingSpec 相同） */
export interface OngoingSpec {
  title: string;
  text: string;
  /** 系統自己跑的計時：down 倒數到 baseMs，up 從 baseMs 往上數；沒有就是不動的文字 */
  chronometer?: 'down' | 'up';
  baseMs?: number;
}

type Timeline = readonly (PomodoroEvent | null | undefined)[] | null | undefined;
type PomodoroSettingsInput = Pick<PomodoroSettings, 'focus' | 'break'> & Partial<PomodoroSettings>;

/** planNativeAlarm 需要的番茄鐘狀態（App 裡的那幾個 state） */
export interface NativePlanInput {
  status: PomodoroStatus;
  timeline: Timeline;
  /** 目前這個專注／休息階段要倒數幾秒；待機和心流是 null */
  phaseLength: number | null;
  isPaused: boolean;
  showSummary: boolean;
  showSettlement: boolean;
  /** 時間到、等待中的鈴聲已經按「先關掉鈴聲」或在手機上停掉 */
  alarmMuted: boolean;
  /** 完成了幾個番茄 */
  cycles: number;
  settings: PomodoroSettingsInput;
  /** 這一輪開始的時間（ISO 字串） */
  sessionStartTime: string | null;
  nowMs: number;
}

/**
 * 手機這時候應該排著什麼（第 4 階段計畫 §3.1 的表格）：
 * - none：沒在計時（待機、總結、結算）→ 取消我們排的鬧鐘、收掉通知
 * - countdown：專注／休息倒數中 → 在 triggerAtMs 響鈴
 * - due：倒數已經歸零，但網頁還沒寫 await_start（例如剛打開 App、還在等手機的鬧鐘紀錄）→ 先什麼都不做
 * - flowGuard：心流中 → 排一個不響的保護鬧鐘（讓手機記得 App 在跑，被強制停止才查得到）
 * - paused：暫停中 → 取消鬧鐘，通知列留一則不動的「已暫停」
 * - awaiting：時間到、還沒關鈴聲 → 手機正在響，什麼都不做
 * - awaitingMuted：時間到、鈴聲已關 → 停鈴，通知列提醒回 App 按按鈕
 */
export type NativePlan =
  | { kind: 'none' }
  | {
    kind: 'countdown';
    phase: 'focus' | 'break';
    runKind: 'pomodoro:focus' | 'pomodoro:break';
    triggerAtMs: number;
    stateKey: string;
    alarmTitle: string;
    alarmText: string;
    ongoing: OngoingSpec;
  }
  | { kind: 'due'; phase: 'focus' | 'break'; triggerAtMs: number }
  | {
    kind: 'flowGuard';
    runKind: 'pomodoro:flowGuard';
    guardAtMs: number;
    stateKey: string;
    ongoing: OngoingSpec;
  }
  | { kind: 'paused'; phase: 'focus' | 'break' | 'flow'; remainingSec: number | null; ongoing: OngoingSpec }
  | { kind: 'awaiting'; next: 'break' | 'focus'; ringTitle: string; ringText: string }
  | { kind: 'awaitingMuted'; next: 'break' | 'focus'; ongoing: OngoingSpec };

/** 每次排鬧鐘成功後存在 localStorage 的 pomodoroNativeRun；取消時清掉 */
export interface StoredNativeRun {
  runId: string;
  kind: string;
  triggerAtMs: number;
  stateKey?: string;
  /** 有沒有用準時鬧鐘（沒有權限時手機可能晚很久才響，最多晚到原本間隔的四分之三） */
  exact?: boolean;
}

// ---------------------------------------------------------------------------
// 文字
// ---------------------------------------------------------------------------

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 幾點幾分（手機的當地時間，例如 14:05） */
const clockTimeOf = (ms: number): string => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

/** 剩幾分幾秒，和畫面上的倒數同一種寫法（90 分鐘是 90:00） */
const minutesSecondsOf = (seconds: number): string => {
  const s = Math.max(0, Math.round(seconds));
  return `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
};

/** 已經過多久，和畫面上的心流時長同一種寫法（超過一小時是 1:02:03） */
const elapsedOf = (seconds: number): string => {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const rest = `${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`;
  return h > 0 ? `${h}:${rest}` : rest;
};

/** 回到 App 要按的按鈕名稱（和等待畫面上的按鈕一樣） */
const nextButtonOf = (next: 'break' | 'focus', completedCycles: number, settings: PomodoroSettingsInput): string => {
  if (next === 'focus') return '開始專注';
  return isLongBreak(completedCycles, settings) ? '開始長休息' : '開始休息';
};

/**
 * 通知標題：「專注中（第 N 輪）」「休息中」「長休息中」「心流中」。
 * @param cycles 已完成的番茄數（專注中是第 cycles + 1 輪；休息時用來判斷是不是長休息）
 */
export const pomodoroPhaseTitle = (phase: 'focus' | 'break' | 'flow', cycles: number, settings: PomodoroSettingsInput): string => {
  if (phase === 'focus') return `專注中（第 ${cycles + 1} 輪）`;
  if (phase === 'flow') return '心流中';
  return isLongBreak(cycles, settings) ? '長休息中' : '休息中';
};

/**
 * 時間到時，鈴聲通知（和鎖定畫面上的響鈴畫面）的標題與內文。
 * @param ended 剛結束的是專注還是休息
 * @param completedCycles 結束之後已完成的番茄數（專注結束時已經 +1）
 */
export const pomodoroAlarmTexts = (
  ended: 'focus' | 'break',
  completedCycles: number,
  settings: PomodoroSettingsInput,
): { title: string; text: string } => {
  if (ended === 'focus') {
    return {
      title: '專注時間到',
      text: `完成第 ${completedCycles} 輪，回到 LifeSync 按『${nextButtonOf('break', completedCycles, settings)}』`,
    };
  }
  return { title: '休息時間到', text: '準備好就回到 LifeSync 按『開始專注』' };
};

/** 心流滿 300 分鐘（抽卡券的上限）之後，通知列上的文字；手機的保護鬧鐘觸發時也要換成這句 */
export const FLOW_CAP_TEXT = '心流中・已滿 300 分鐘（獎勵上限）';
const FLOW_TEXT = '心流不倒數，不會響鈴';

/** 倒數中：系統自己倒數到響鈴那一刻，下面寫預計幾點響 */
export const countdownOngoing = (title: string, triggerAtMs: number): OngoingSpec => ({
  title,
  text: `預計 ${clockTimeOf(triggerAtMs)} 響鈴`,
  chronometer: 'down',
  baseMs: triggerAtMs,
});

/** 暫停中：不動的文字「已暫停・剩 12:34」（心流沒有倒數，寫已經進行多久） */
export const pausedOngoing = (title: string, remainingSec: number | null, elapsedSec: number): OngoingSpec => ({
  title,
  text: remainingSec != null ? `已暫停・剩 ${minutesSecondsOf(remainingSec)}` : `已暫停・已進行 ${elapsedOf(elapsedSec)}`,
});

/** 時間到、鈴聲已關：提醒回 App 按按鈕 */
export const awaitingMutedOngoing = (title: string, button: string): OngoingSpec => ({
  title,
  text: `時間到，回到 LifeSync 按『${button}』`,
});

// ---------------------------------------------------------------------------
// 狀態 → 計畫
// ---------------------------------------------------------------------------

const PHASE_START_TYPES: ReadonlySet<PomodoroEventType | undefined> = new Set<PomodoroEventType>(['focus_start', 'flow_start', 'break_start']);

/** 目前這個階段開始的時間（時間軸上最後一個階段開始事件的時間）；沒有就是空字串 */
const phaseStartIsoOf = (timeline: Timeline): string => {
  if (!Array.isArray(timeline)) return '';
  for (let i = timeline.length - 1; i >= 0; i--) {
    const e = timeline[i];
    if (PHASE_START_TYPES.has(e?.type) && typeof e?.time === 'string') return e.time;
  }
  return '';
};

/** 同一輪、同一個階段、同一種計畫，stateKey 就一樣（心流的保護鬧鐘只看這個決定要不要重排） */
const stateKeyOf = (sessionStartTime: string | null, timeline: Timeline, kind: 'countdown' | 'flowGuard') =>
  `${sessionStartTime ?? ''}|${phaseStartIsoOf(timeline)}|${kind}`;

/**
 * 這個倒數在哪一刻歸零：和網頁 handleTimeout 寫 await_start 用的是同一個值（pomodoroClock 的 phaseEndMs），
 * 用「很久以後」來算，所以不管現在幾點、中間有沒有完成任務（task_complete），結果都一樣，不會一直重排。
 * 暫停中、沒有倒數長度時是 null。
 */
export const countdownTriggerAtMs = (timeline: Timeline, phaseLength: number | null): number | null =>
  pomodoroClock({ timeline, phaseLength, nowMs: FAR_FUTURE_MS }).phaseEndMs;

/** 從番茄鐘目前的狀態，算出手機這時候應該排著什麼（見 NativePlan） */
export const planNativeAlarm = (input: NativePlanInput): NativePlan => {
  const { status, timeline, phaseLength, isPaused, showSummary, showSettlement, alarmMuted, cycles, settings, sessionStartTime } = input;
  if (status === 'idle' || showSummary || showSettlement) return { kind: 'none' };

  const awaiting = awaitingOf(timeline);
  if (awaiting) {
    const ended = awaiting.next === 'break' ? 'focus' : 'break';
    const texts = pomodoroAlarmTexts(ended, cycles, settings);
    if (alarmMuted) {
      return {
        kind: 'awaitingMuted',
        next: awaiting.next,
        ongoing: awaitingMutedOngoing(texts.title, nextButtonOf(awaiting.next, cycles, settings)),
      };
    }
    return { kind: 'awaiting', next: awaiting.next, ringTitle: texts.title, ringText: texts.text };
  }

  // 和 App 一樣：「現在」不早於時間軸最後一個事件
  const nowMs = Math.max(input.nowMs, lastEventMs(timeline) ?? input.nowMs);
  const title = pomodoroPhaseTitle(status, cycles, settings);

  if (isPaused) {
    const clock = pomodoroClock({ timeline, phaseLength: status === 'flow' ? null : phaseLength, nowMs });
    const remainingSec = status === 'flow' ? null : clock.timeLeft;
    return { kind: 'paused', phase: status, remainingSec, ongoing: pausedOngoing(title, remainingSec, clock.phaseElapsed) };
  }

  if (status === 'flow') {
    const clock = pomodoroClock({ timeline, phaseLength: null, nowMs });
    const leftSec = FLOW_GUARD_WORK_SECONDS - clock.workSeconds;
    // 還沒滿 300 分鐘：在剛好滿的那一刻；已經滿了：300 分鐘後
    const guardAtMs = leftSec > 0 ? Math.ceil(nowMs + leftSec * 1000) : nowMs + FLOW_GUARD_REPEAT_MS;
    return {
      kind: 'flowGuard',
      runKind: 'pomodoro:flowGuard',
      guardAtMs,
      stateKey: stateKeyOf(sessionStartTime, timeline, 'flowGuard'),
      ongoing: {
        title,
        text: leftSec > 0 ? FLOW_TEXT : FLOW_CAP_TEXT,
        chronometer: 'up',
        // 往上數的起點：扣掉這個心流階段已經進行的時間（暫停過的不算）
        baseMs: Math.round(nowMs - clock.phaseElapsed * 1000),
      },
    };
  }

  const triggerAtMs = countdownTriggerAtMs(timeline, phaseLength);
  // 沒有倒數長度（存檔壞掉）：沒有東西可以排
  if (triggerAtMs == null) return { kind: 'none' };
  if (triggerAtMs <= input.nowMs) return { kind: 'due', phase: status, triggerAtMs };
  const texts = pomodoroAlarmTexts(status, status === 'focus' ? cycles + 1 : cycles, settings);
  return {
    kind: 'countdown',
    phase: status,
    runKind: status === 'focus' ? 'pomodoro:focus' : 'pomodoro:break',
    triggerAtMs,
    stateKey: stateKeyOf(sessionStartTime, timeline, 'countdown'),
    alarmTitle: texts.title,
    alarmText: texts.text,
    ongoing: countdownOngoing(title, triggerAtMs),
  };
};

// ---------------------------------------------------------------------------
// 計畫 → 外掛要做的事
// ---------------------------------------------------------------------------

/** 排鬧鐘的參數（和外掛的 ScheduleOptions 相同；runId 由呼叫端產生 pomodoro-<uuid>） */
export interface NativeScheduleOptions {
  triggerAtMs: number;
  kind: NativeRunKind;
  stateKey: string;
  /** ring：時間到響鈴；guard：不響、不在狀態列顯示鬧鐘圖示，觸發後手機自己再排 300 分鐘後 */
  mode: 'ring' | 'guard';
  alarmTitle?: string;
  alarmText?: string;
  ongoing: OngoingSpec;
}

/** 要叫外掛做的一件事（照順序做） */
export type NativeCall =
  | { method: 'schedule'; options: NativeScheduleOptions }
  | { method: 'cancel'; keepOngoing: boolean }
  | { method: 'setOngoing'; spec: OngoingSpec | null }
  | { method: 'stopRinging' };

/** 上一次的狀況：上一次照著做的計畫（剛打開 App 還沒做過是 null），以及 localStorage 存的 pomodoroNativeRun */
export interface NativeReconcileState {
  plan: NativePlan | null;
  stored: StoredNativeRun | null;
}

/** 這個鬧鐘是不是專注計時排的（鬧鐘小測試排的不能被取消） */
export const isOurNativeRun = (stored: { kind?: unknown } | null | undefined): boolean =>
  typeof stored?.kind === 'string' && stored.kind.startsWith(OUR_KIND_PREFIX);

const hasOngoing = (plan: NativePlan | null): boolean =>
  plan != null && (plan.kind === 'countdown' || plan.kind === 'flowGuard' || plan.kind === 'paused' || plan.kind === 'awaitingMuted');

const sameOngoing = (a: OngoingSpec, b: OngoingSpec) =>
  a.title === b.title && a.text === b.text && a.chronometer === b.chronometer && a.baseMs === b.baseMs;

/**
 * 從上一次的狀況換到新計畫，要叫外掛做哪幾件事（§3.1 表格的 Reconcile 欄）；沒有要做的就是空陣列。
 * - 倒數：已經排著同一個時間、同一種的鬧鐘就不重排（重新整理畫面、完成任務都不會重排）；
 * - 心流：已經排著同一個 stateKey 的保護鬧鐘就不重排（保護鬧鐘的時間會隨「現在」浮動，不拿來比）；
 * - 只取消專注計時自己排的鬧鐘。
 */
export const nativeCallsFor = (prev: NativeReconcileState, plan: NativePlan): NativeCall[] => {
  const ours = isOurNativeRun(prev.stored) ? prev.stored : null;
  switch (plan.kind) {
    case 'none':
      if (ours) return [{ method: 'cancel', keepOngoing: false }];
      return hasOngoing(prev.plan) ? [{ method: 'setOngoing', spec: null }] : [];
    case 'due':
    case 'awaiting':
      return [];
    case 'countdown':
      if (ours && ours.kind === plan.runKind && ours.triggerAtMs === plan.triggerAtMs) return [];
      return [{
        method: 'schedule',
        options: {
          triggerAtMs: plan.triggerAtMs,
          kind: plan.runKind,
          stateKey: plan.stateKey,
          mode: 'ring',
          alarmTitle: plan.alarmTitle,
          alarmText: plan.alarmText,
          ongoing: plan.ongoing,
        },
      }];
    case 'flowGuard':
      if (ours && ours.kind === plan.runKind && ours.stateKey === plan.stateKey) return [];
      return [{
        method: 'schedule',
        options: { triggerAtMs: plan.guardAtMs, kind: plan.runKind, stateKey: plan.stateKey, mode: 'guard', ongoing: plan.ongoing },
      }];
    case 'paused':
      if (!ours && prev.plan?.kind === 'paused' && sameOngoing(prev.plan.ongoing, plan.ongoing)) return [];
      return [
        ...(ours ? [{ method: 'cancel', keepOngoing: true } as const] : []),
        { method: 'setOngoing', spec: plan.ongoing },
      ];
    case 'awaitingMuted':
      if (prev.plan?.kind === 'awaitingMuted' && sameOngoing(prev.plan.ongoing, plan.ongoing)) return [];
      return [{ method: 'stopRinging' }, { method: 'setOngoing', spec: plan.ongoing }];
  }
};

/** 換到新計畫時，要不要叫外掛（nativeCallsFor 有沒有要做的事） */
export const nativePlanNeedsCall = (prev: NativeReconcileState, plan: NativePlan): boolean =>
  nativeCallsFor(prev, plan).length > 0;

/** 排鬧鐘成功後要存進 pomodoroNativeRun 的內容 */
export const storedRunAfterSchedule = (
  options: Pick<NativeScheduleOptions, 'kind' | 'stateKey'>,
  result: { runId: string; triggerAtMs: number; exact?: boolean },
): StoredNativeRun => ({
  runId: result.runId,
  kind: options.kind,
  triggerAtMs: result.triggerAtMs,
  stateKey: options.stateKey,
  exact: result.exact !== false,
});

// ---------------------------------------------------------------------------
// 打開 App 時的判斷（§3.3）
// ---------------------------------------------------------------------------

/** 為什麼停下來：重開機、被強制停止、App 更新、不知道 */
export type StopCause = 'reboot' | 'forceStop' | 'update' | 'unknown';

/** 存在 localStorage 的 pomodoroStopNotice（不放進同步的資料） */
export interface StopNotice {
  cause: StopCause;
  /** 從什麼時候開始暫停 */
  atMs: number;
  /** 系統的紀錄也確認是這個原因 */
  confirmed: boolean;
}

/** 手機記下的一次排鬧鐘（外掛 getState().runs 的一筆；只列出這裡用得到的欄位） */
export interface NativeRunInfo {
  runId: string;
  kind?: string;
  firedAtMs?: number;
  cancelledAtMs?: number;
  ringStoppedAtMs?: number;
  /** 怎麼停掉鈴聲的；process_died 是響鈴的程式自己死掉，不是使用者按停 */
  ringStoppedBy?: string;
  lostFate?: 'NOT_DELIVERED' | 'LOST_REBOOT' | 'LOST_FORCE_STOP';
  lostStoppedAtMs?: number;
  lostConfirmedByExitReason?: boolean;
  /** 被清掉的原因（外掛的 AlarmFate.causeOf）；舊版外掛沒有，改看 lostExit.reason */
  lostCause?: 'FORCE_STOP' | 'PACKAGE_UPDATED' | 'UNKNOWN';
  /** 系統的結束紀錄（reason 10 = 強制停止，16 = App 更新） */
  lostExit?: { reason: number } | null;
}

/** 外掛 getState() 的結果（只列出這裡用得到的欄位） */
export interface NativeStateInfo {
  active?: { runId: string } | null;
  runs: readonly NativeRunInfo[];
  /** 正在響 */
  ringing: boolean;
}

/** decideStartup 需要的番茄鐘狀態（loadPomodoroState 的結果都有這些） */
export interface StartupState extends AppStopPauseState {
  phaseLength: number | null;
  alarmMuted: boolean;
}

export interface StartupInput<S extends StartupState> {
  /** loadPomodoroState(localStorage, now, { closeRule: 'native' }) 的結果 */
  loaded: S;
  /** localStorage 的 pomodoroNativeRun */
  stored: StoredNativeRun | null;
  /** localStorage 的 pomodoroNativeVerdictRunId：已經判斷過的那一次鬧鐘 */
  consumedRunId: string | null;
  /** 外掛 getState() 的結果；失敗或超過 3 秒沒回應時傳 null（改用電腦版的規則） */
  native: NativeStateInfo | null;
  /** localStorage 的 lastPomodoroTick（毫秒；用 lastTickMsOf 讀） */
  lastPomodoroTick: number | null;
  nowMs: number;
}

/**
 * 判斷的結果：
 * - none：不用做什麼（待機、總結、結算、暫停中、等待中而且沒什麼要補的）
 * - mute：等待中，鈴聲已經在手機上停掉 → alarmMuted = true
 * - ringNow：等待中，但手機沒在響（例如響鈴前 App 被停掉）→ 叫外掛 ringNow
 * - continue：照樣計時（App 被滑掉、被系統關掉，鬧鐘照常）
 * - legacyTick：沒有這一輪的鬧鐘紀錄（剛升級），或問不到手機 → 用電腦版的規則（最後一次還活著的時間）
 * - pauseAt：被強制停止、重開機 → 暫停在停下來的那一刻
 */
export type StartupVerdict = 'none' | 'mute' | 'ringNow' | 'continue' | 'legacyTick' | 'pauseAt';

export interface StartupDecision<S extends StartupState> {
  verdict: StartupVerdict;
  /** 判斷之後的番茄鐘狀態（legacyTick、pauseAt 可能補了一筆暫停；mute 的 alarmMuted 是 true）；沒變時是同一個物件 */
  state: S;
  /** 這次新補的暫停要顯示的原因（存進 pomodoroStopNotice）；沒有新補暫停時是 null（舊的不動） */
  stopNotice: StopNotice | null;
  /** 判斷完要存進 pomodoroNativeVerdictRunId 的值；null 表示不用改 */
  verdictRunId: string | null;
}

/** 被清掉的鬧鐘是什麼原因停下來的 */
export const stopCauseOf = (run: Pick<NativeRunInfo, 'lostFate' | 'lostCause' | 'lostExit'>): StopCause => {
  if (run.lostFate === 'LOST_REBOOT') return 'reboot';
  if (run.lostCause === 'PACKAGE_UPDATED') return 'update';
  if (run.lostCause === 'UNKNOWN') return 'unknown';
  if (run.lostCause === 'FORCE_STOP') return 'forceStop';
  const reason = run.lostExit?.reason;
  if (reason === 16) return 'update';
  if (reason == null || reason === 10) return 'forceStop';
  return 'unknown';
};

/**
 * 打開 App（手機版）時，決定「App 沒在跑的那段時間」怎麼算（第 4 階段計畫 §3.3、決定 C）。
 * 在網頁處理「時間到」或排鬧鐘之前做一次。
 */
export const decideStartup = <S extends StartupState>(input: StartupInput<S>): StartupDecision<S> => {
  const { loaded, stored, consumedRunId, native, lastPomodoroTick, nowMs } = input;
  const decision = (verdict: StartupVerdict, state: S = loaded, stopNotice: StopNotice | null = null): StartupDecision<S> => ({
    verdict,
    state,
    stopNotice,
    verdictRunId: native ? stored?.runId ?? null : null,
  });

  // 問不到手機：和電腦版一樣（而且不記下「已經判斷過」，下次問得到時再照手機的紀錄判斷）
  if (!native) return legacyTick(decision, loaded, lastPomodoroTick, nowMs);

  if (loaded.status === 'idle' || loaded.showSummary || loaded.showSettlement) return decision('none');

  const run = stored ? native.runs.find(r => r?.runId === stored.runId) : undefined;

  if (awaitingOf(loaded.timeline)) {
    // 響鈴的程式自己死掉（process_died）不是使用者按停，當成沒響過
    const diedWhileRinging = run?.ringStoppedBy === 'process_died';
    // 鈴聲在手機上被停掉了（按停止鈴聲、滑掉通知、點通知打開 App、響太久自動停）→ 視同按了「先關掉鈴聲」
    if (run?.ringStoppedAtMs != null && !diedWhileRinging) {
      return decision('mute', loaded.alarmMuted ? loaded : { ...loaded, alarmMuted: true });
    }
    // 手機沒在響、也沒響過（例如時間到之前 App 被停掉）→ 現在補響
    const rang = run?.firedAtMs != null && !diedWhileRinging;
    if (!native.ringing && !rang && !loaded.alarmMuted) return decision('ringNow');
    return decision('none');
  }

  if (loaded.isPaused) return decision('none');

  // 計時中
  if (!stored || !run) return legacyTick(decision, loaded, lastPomodoroTick, nowMs);
  if (run.firedAtMs != null || run.cancelledAtMs != null || run.lostFate === 'NOT_DELIVERED' || native.active?.runId === run.runId) {
    return decision('continue');
  }
  if (run.lostFate === 'LOST_REBOOT' || run.lostFate === 'LOST_FORCE_STOP') {
    // 這一次的鬧鐘已經判斷過（停止時間已經用過一次）：不再拿舊的停止時間補暫停，改用電腦版的規則
    if (stored.runId === consumedRunId) return legacyTick(decision, loaded, lastPomodoroTick, nowMs);
    const lastMs = lastEventMs(loaded.timeline);
    const rawAt = run.lostStoppedAtMs ?? lastPomodoroTick ?? lastMs ?? nowMs;
    const at = Math.min(Math.max(rawAt, lastMs ?? rawAt), nowMs);
    // 停下來之前這個階段就已經歸零：照常處理「時間到」（網頁會寫 await_start、補響鈴）
    const phaseEnd = loaded.status === 'flow' ? null : countdownTriggerAtMs(loaded.timeline, loaded.phaseLength);
    if (phaseEnd != null && at >= phaseEnd) return decision('continue');
    const paused = applyAppStopPause(loaded, at, nowMs);
    const cause = stopCauseOf(run);
    const confirmed = cause === 'reboot' || run.lostConfirmedByExitReason === true;
    // closedGap 一定有值（applyAppStopPause 剛設好）
    return decision('pauseAt', paused, { cause, atMs: paused.closedGap!.fromMs, confirmed });
  }
  return decision('continue');
};

/** 用電腦版的規則；真的補了暫停時，原因記成「不知道」 */
const legacyTick = <S extends StartupState>(
  decision: (verdict: StartupVerdict, state?: S, stopNotice?: StopNotice | null) => StartupDecision<S>,
  loaded: S,
  lastPomodoroTick: number | null,
  nowMs: number,
): StartupDecision<S> => {
  const state = applyLastTickRule(loaded, lastPomodoroTick, nowMs);
  const gap = state !== loaded ? state.closedGap : null;
  return decision('legacyTick', state, gap ? { cause: 'unknown', atMs: gap.fromMs, confirmed: false } : null);
};

// ---------------------------------------------------------------------------
// 暫停原因的說明（番茄鐘畫面上「程式關閉期間不計時」那一行）
// ---------------------------------------------------------------------------

/** 電腦版的說明（沒有 pomodoroStopNotice 時也用這句） */
export const DESKTOP_STOP_NOTICE = '程式關閉期間不計時，已暫停在關閉時的剩餘時間；按 ▶ 繼續';

/**
 * 因為 App 停掉而自動暫停時，畫面上的說明。
 * @param cause pomodoroStopNotice 的原因；沒有（電腦版）時是電腦版原本那一句
 * @param confirmed 系統的紀錄也確認是這個原因（強制停止沒確認時，多說明可能是手機自己清掉的）
 */
export const stopNoticeText = (cause: StopCause | null | undefined, confirmed = true): string => {
  switch (cause) {
    case 'reboot':
      return '手機重新開機的這段時間不計時，已暫停在關機時的剩餘時間；按 ▶ 繼續';
    case 'forceStop':
      return confirmed
        ? 'LifeSync 被強制停止，停止期間不計時，已暫停在當時的剩餘時間；按 ▶ 繼續'
        : 'LifeSync 被強制停止（可能是手機的清理或省電功能），停止期間不計時，已暫停在當時的剩餘時間；按 ▶ 繼續';
    case 'update':
      return 'LifeSync 更新時停了下來，這段時間不計時，已暫停在更新時的剩餘時間；按 ▶ 繼續';
    case 'unknown':
      return 'LifeSync 被手機關掉了，關掉期間不計時，已暫停在當時的剩餘時間；按 ▶ 繼續';
    default:
      return DESKTOP_STOP_NOTICE;
  }
};

/** 這個原因要不要在說明旁邊多一個「重新帶我設定」（被強制停止通常是手機的設定還沒調好） */
export const stopNoticeOffersSetup = (cause: StopCause | null | undefined): boolean => cause === 'forceStop';
