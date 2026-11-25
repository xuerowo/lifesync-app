// Android 的專注計時鬧鐘外掛（android/app/src/main/java/com/lifesync/app/alarm/PomodoroAlarmPlugin.kt）的型別。
// 做法見手機同步設計第 9 節：
// - 用系統的準時鬧鐘（AlarmManager.setAlarmClock）排在絕對時間：關螢幕、打瞌睡模式、App 被滑掉或在背景被系統關掉都照響；
//   計時中不用前景服務（讓 App 常駐的機制）。
// - 心流模式另有不響的「保護鬧鐘」（mode: 'guard'），只用來讓手機發現 App 被強制停止。
// - 計時中通知列有一則系統自己倒數（或往上數、或只有文字）的常駐通知（OngoingSpec）。時間到由響鈴服務（短暫的前景服務，RingingService.kt）用鬧鐘音量
//   一直響、一直震動，螢幕關著時亮起來顯示「停止鈴聲」畫面；直到按通知或那個畫面上的「停止鈴聲」、滑掉通知、
//   點通知打開 App、呼叫 stopRinging／cancel，或響滿 60 分鐘自動停。服務起不來時改用舊的一直重複的鈴聲通知。
// - 同一時間只有一個鬧鐘；排新的會取代舊的。
// - App 每次打開時（和每次 getState），外掛檢查排著的鬧鐘後來怎麼了：重開機、強制停止都會清掉 App 的鬧鐘；
//   時間過了卻一直沒送到（被手機的背景限制擋下）也算沒響。打開時的結果在 getState() 的 launches[0]，
//   沒響的那一筆 run 會有 lost* 欄位。
// - 失敗時 Promise 會 reject，錯誤物件的 code 是 PomodoroAlarmErrorCode。
// 階段 0 只有設定頁的「鬧鐘小測試」（測試版）在用；階段 4 接到真正的專注計時。
import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export type PomodoroAlarmErrorCode =
  /** 參數不對（例如響鈴的時間不是未來、mode 看不懂、ongoing 少了標題） */
  | 'INVALID_ARGUMENT'
  /**
   * 不能用準時鬧鐘、又給了 allowInexact: false（Android 12 要用戶到設定開，openSettings({ page: 'exactAlarm' })；
   * 測試版 setDebug({ forceInexact: true }) 也會）
   */
  | 'EXACT_ALARM_NOT_ALLOWED'
  /** 這個版本沒有這個功能（正式版呼叫測試版專用的 setDebug） */
  | 'NOT_AVAILABLE'
  | 'UNKNOWN';

/** 和 Capacitor 的權限狀態相同；prompt-with-rationale 是被拒絕過一次、還可以再問 */
export type NotificationPermission = 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale';

export interface PomodoroAlarmStatus {
  sdkInt: number;
  manufacturer: string;
  model: string;
  /** App ID：測試版是 com.lifesync.app.test */
  appId: string;
  notificationPermission: NotificationPermission;
  /** 整個 App 的通知有沒有開（沒有權限也是 false） */
  notificationsEnabled: boolean;
  /** 舊的備用鈴聲頻道（pomodoro_alarm_v1，只在響鈴服務起不來時用）有沒有被關掉 */
  alarmChannelEnabled: boolean;
  /** 舊的備用鈴聲頻道的重要性；Android 8 以前沒有 */
  alarmChannelImportance?: number;
  countdownChannelEnabled: boolean;
  /**
   * 排響鈴的鬧鐘時能不能用準時鬧鐘（Android 13 以上有 USE_EXACT_ALARM 一定是 true）。
   * 測試版 setDebug({ forceInexact: true }) 時也是 false（看 debugForceInexact 分辨）
   */
  canScheduleExactAlarms: boolean;
  /** 已經不受「電池最佳化」限制（小米設成「無限制」不一定會讓它變 true） */
  ignoringBatteryOptimizations: boolean;
  /** 能不能用全螢幕通知（螢幕關著時亮起來顯示「停止鈴聲」畫面）；Android 14 起用戶可以關掉，13 以前一定是 true */
  canUseFullScreenIntent: boolean;
  /** 「專注計時時間到」頻道（pomodoro_ring_v2）有沒有被關掉 */
  ringChannelEnabled: boolean;
  /** 同一個頻道的重要性（4 = 高，會跳出來；0 = 關掉）；Android 8 以前沒有 */
  ringChannelImportance?: number;
  /** 同一個頻道在鎖定畫面的顯示方式：1 = 全部顯示，0 = 隱藏內容，-1 = 不顯示，-1000 = 沒有特別設定；Android 8 以前沒有 */
  ringChannelLockscreenVisibility?: number;
  /** 鬧鐘音量（0 到 alarmVolumeMax；鈴聲用這個音量放，0 就聽不到） */
  alarmVolume?: number;
  alarmVolumeMax?: number;
  /** 測試版 setDebug({ forceInexact: true }) 打開了（正式版一律 false） */
  debugForceInexact: boolean;
}

/**
 * 計時中的常駐通知（低重要性，不響、不震動）。
 * chronometer：down = 系統自己倒數到 baseMs；up = 從 baseMs 往上數；沒給 = 只有文字（例如「已暫停・剩 12:34」）
 */
export interface OngoingSpec {
  /** 不能是空白 */
  title: string;
  text: string;
  chronometer?: 'down' | 'up';
  /** 有 chronometer 就一定要給（1970 年起的毫秒數） */
  baseMs?: number;
}

export interface ScheduleOptions {
  /**
   * 什麼時候響（1970 年起的毫秒數）。響鈴的鬧鐘要是未來；保護鬧鐘（guard）給了現在或過去的時間時，改排 300 分鐘後
   * （實際排的時間在 ScheduleResult.triggerAtMs）
   */
  triggerAtMs: number;
  /** 這次的代號；沒給就自動產生 */
  runId?: string;
  /** 自己的分類（專注計時是 pomodoro:…，鬧鐘小測試是測試項目），原樣記在紀錄上 */
  kind?: string;
  /** 時間到的通知標題、內文 */
  alarmTitle?: string;
  alarmText?: string;
  /** 呼叫端自己的比對用代號，原樣記在紀錄上 */
  stateKey?: string;
  /**
   * ring（預設）：時間到響鈴。
   * guard：心流的保護鬧鐘，不響、狀態列沒有鬧鐘圖示（一律不準時的 setAndAllowWhileIdle），觸發時手機自己再排 300 分鐘後，
   * 常駐通知的文字換成「心流中・已滿 300 分鐘（獎勵上限）」；用途是讓手機發現 App 被強制停止
   */
  mode?: 'ring' | 'guard';
  /**
   * 響鈴的鬧鐘不能用準時鬧鐘時，要不要改用可能晚很久的鬧鐘（Android 會延後到間隔的四分之三，最多 1 小時）（ScheduleResult.exact = false）；預設 true。
   * false 又不能用準時鬧鐘 → reject EXACT_ALARM_NOT_ALLOWED
   */
  allowInexact?: boolean;
  /**
   * 計時中的常駐通知；null = 不顯示（前一次的也收掉）。有給這個欄位時不看下面三個舊欄位。
   * 沒給這個欄位時照舊寫法：響鈴的鬧鐘預設顯示倒數到 triggerAtMs 的通知；保護鬧鐘不顯示
   */
  ongoing?: OngoingSpec | null;
  /** 舊寫法（鬧鐘小測試在用）：要不要顯示計時中的倒數通知；預設 true */
  showCountdown?: boolean;
  /** 舊寫法：倒數通知的標題、內文（預設「計時中」「時間到時會響鈴」） */
  countdownTitle?: string;
  countdownText?: string;
}

export interface ScheduleResult {
  runId: string;
  scheduledAtMs: number;
  /** 實際排的時間（響鈴的和給的一樣；保護鬧鐘給了過去的時間時是 300 分鐘後） */
  triggerAtMs: number;
  /** 排定時的開機次數 */
  bootCount?: number;
  /**
   * 是不是準時鬧鐘。響鈴的鬧鐘沒有準時權限（或測試版假裝沒有）時是 false：時間到可能晚很久才響。
   * 保護鬧鐘一律 false（本來就不需要準時），不要拿來提醒用戶
   */
  exact: boolean;
  mode: 'ring' | 'guard';
}

/** 被強制停止那一類的原因（AlarmFate.causeOf）：強制停止、App 更新、其他原因（例如廠商的清理功能） */
export type AlarmLostCause = 'FORCE_STOP' | 'PACKAGE_UPDATED' | 'UNKNOWN';

/** 怎麼停掉鈴聲的：通知上的按鈕、滑掉通知、點通知打開 App、App 呼叫 stopRinging／cancel／排新的 */
export type RingStoppedBy =
  | 'notification_button'
  | 'notification_swipe'
  | 'notification_tap'
  | 'app'
  /** 鎖定畫面上的全螢幕畫面的「停止鈴聲」或「打開 LifeSync」 */
  | 'fullscreen_button'
  /** 響滿 60 分鐘自動停 */
  | 'safety_limit'
  /** 響的途中 App 的程序被系統關掉（下次打開 App 才發現；不是用戶按停，等待中打開 App 要再響） */
  | 'process_died';

/**
 * 打開 App（或 getState）時判斷的鬧鐘狀態。NOT_DELIVERED：時間過了一分鐘以上，鬧鐘也還在，但一直沒收到觸發
 * （系統沒把它送到 App，例如被手機的背景限制擋下）。
 */
export type AlarmFate = 'STILL_SCHEDULED' | 'FIRED' | 'NOT_DELIVERED' | 'LOST_REBOOT' | 'LOST_FORCE_STOP';

/** 估計的停止時間是從哪裡來的：關機廣播、系統的結束紀錄、最後一次確定還在跑、排定的時間（什麼都沒有時） */
export type StopTimeSource = 'SHUTDOWN_BROADCAST' | 'EXIT_INFO' | 'LAST_SEEN' | 'SCHEDULED_AT';

/** 系統記下的一次 App 結束（ApplicationExitInfo，Android 11 起） */
export interface AlarmExitInfo {
  /** ApplicationExitInfo.REASON_*（10 = 強制停止，13 = 其他…，見 alarmTest.ts 的 exitReasonText） */
  reason: number;
  timestamp: number;
  /** 系統的原始說明（英文，可能沒有） */
  description: string | null;
  importance: number;
  status: number;
  processName?: string;
}

/** 一次排鬧鐘的紀錄（新的在前，最多 50 筆） */
export interface AlarmRun {
  runId: string;
  kind?: string;
  scheduledAtMs: number;
  /** 該響的時間（保護鬧鐘每次觸發後會改成下一次的時間） */
  triggerAtMs: number;
  /** 階段 0 排的沒有（當成 ring） */
  mode?: 'ring' | 'guard';
  /** 有沒有用準時鬧鐘（階段 0 排的沒有，當成 true） */
  exact?: boolean;
  stateKey?: string;
  /** 排的時候給的常駐通知內容 */
  ongoing?: OngoingSpec;
  /** 保護鬧鐘觸發過幾次、最後一次觸發的時間 */
  guardFiredCount?: number;
  lastGuardFiredAtMs?: number;
  /** App 叫它補響（ringNow）的時間和實際的方式 */
  ringNowAtMs?: number;
  ringNowMode?: 'service' | 'notification';
  /** 補響之前記過的「鈴聲停了」（例如 process_died），補響時搬到這裡 */
  earlierRingStoppedAtMs?: number;
  earlierRingStoppedBy?: RingStoppedBy | null;
  bootCount?: number;
  bootWallMs?: number;
  alarmTitle?: string;
  alarmText?: string;
  /** 實際響的時間 */
  firedAtMs?: number;
  firedBootCount?: number;
  /** 響的時候（約 1.5 秒後查）鈴聲通知有沒有真的出現；沒有通知權限、通知被關掉時是 false */
  notificationShown?: boolean;
  /** 響的時候整個 App 的通知有沒有開 */
  notificationsEnabled?: boolean;
  /** 響的時候備用鈴聲頻道的重要性（3 以上才會出聲）；只有改用備用通知（ringingMode = notification）時才記 */
  alarmChannelImportance?: number;
  /** 怎麼響的：service = 響鈴服務；notification = 服務起不來，改用備用的一直重複的鈴聲通知 */
  ringingMode?: 'service' | 'notification';
  /** 響鈴服務用的前景服務類型 */
  ringingFgsType?: 'SYSTEM_EXEMPTED' | 'MEDIA_PLAYBACK' | 'NONE';
  /** 改用備用通知的原因（start_not_allowed = 系統不讓 App 從背景開前景服務） */
  ringingFallbackReason?: string;
  /** 響的時候「專注計時時間到」頻道的重要性（4 = 會跳出來） */
  ringChannelImportance?: number;
  ringStoppedAtMs?: number;
  ringStoppedBy?: RingStoppedBy;
  /** App 取消（cancel）或被新的鬧鐘取代（replaced） */
  cancelledAtMs?: number;
  cancelledBy?: 'app' | 'replaced';
  /** 檢查時（打開 App、getState）發現鬧鐘沒響：被系統清掉了，或時間過了卻沒送到 */
  lostDetectedAtMs?: number;
  lostFate?: 'NOT_DELIVERED' | 'LOST_REBOOT' | 'LOST_FORCE_STOP';
  lostStoppedAtMs?: number;
  lostStoppedAtSource?: StopTimeSource;
  /** 系統的結束紀錄也說是強制停止 */
  lostConfirmedByExitReason?: boolean;
  /**
   * 只有 lostFate = LOST_FORCE_STOP 有：FORCE_STOP（強制停止；沒有可用的結束紀錄時也是）、
   * PACKAGE_UPDATED（App 更新，結束原因 16）、UNKNOWN（結束紀錄是別的原因）
   */
  lostCause?: AlarmLostCause;
  /** 估計停止時間用的那筆結束紀錄（只有用它算時間時才有） */
  lostExit?: AlarmExitInfo;
}

/** App 打開時的檢查（新的在前，最多 50 筆） */
export interface AlarmLaunch {
  atMs: number;
  /** 打開時自己的鬧鐘還在不在 */
  alarmPending: boolean;
  bootCount?: number;
  /** 上次打開時的開機次數 */
  previousBootCount?: number;
  /** 打開前最後一次確定 App 還在跑的時間 */
  lastSeenMs?: number;
  /** 上次打開之後，系統新記下的那一次 App 結束（同一筆只報一次） */
  exit?: AlarmExitInfo;
  /** 打開時有排著的鬧鐘，才有下面幾個 */
  activeRunId?: string;
  fate?: AlarmFate;
  stoppedAtMs?: number;
  stoppedAtSource?: StopTimeSource;
  /** fate 是 LOST_FORCE_STOP 時：系統的結束紀錄也說是強制停止 */
  confirmedByExitReason?: boolean;
  /** fate 是 LOST_FORCE_STOP 時的原因（同 AlarmRun.lostCause） */
  lostCause?: AlarmLostCause;
  /** 上次響到一半 App 的程序被關掉了：那一筆的 runId（那一筆記成 ringStoppedBy = process_died） */
  ringingDiedRunId?: string;
}

export interface PomodoroAlarmState {
  nowMs: number;
  bootCount?: number;
  /** 目前排著的鬧鐘 */
  active?: AlarmRun;
  /** 自己的鬧鐘還在系統裡（PendingIntent 還在） */
  alarmPending: boolean;
  /** 系統的「下一個鬧鐘」是我們的（別的 App 有更早的鬧鐘時是 false） */
  nextAlarmClockIsOurs: boolean;
  /** 還在響（響鈴服務在響，或備用的鈴聲通知還在） */
  ringing: boolean;
  /** 在響時才有：service = 響鈴服務；notification = 服務起不來，用備用的一直重複的鈴聲通知 */
  ringingMode?: 'service' | 'notification';
  /** 在響時才有：從什麼時候開始響 */
  ringingSinceMs?: number;
  /** 在響時才有：正在響的那一筆 */
  ringingRunId?: string;
  /** 計時中的常駐通知還在不在 */
  countdownShowing: boolean;
  lastSeenMs?: number;
  /** 關機廣播記下的最後一次關機 */
  shutdown?: { atMs: number; bootCount?: number };
  runs: AlarmRun[];
  launches: AlarmLaunch[];
  /** 系統記下的最近幾次 App 結束（新的在前） */
  exits: AlarmExitInfo[];
}

/**
 * openSettings 能開的頁面（打不開就依序換下一個，最後一定是 App 資訊頁）：
 * - notifications：App 的通知設定
 * - ringChannel：「專注計時時間到」這項通知（打不開 → notifications）
 * - alarmChannel：舊的備用鈴聲頻道（打不開 → notifications）
 * - fullScreenIntent：全螢幕通知的權限（Android 14 起才有這頁）
 * - exactAlarm：準時鬧鐘的權限（Android 12 起；只有 12 需要用戶開）
 * - batteryOptimization：先試系統的詢問視窗，再試電池最佳化清單
 * - appDetails：App 資訊頁
 * - xiaomiAutostart、xiaomiBattery、xiaomiOtherPermissions：小米的自動啟動、省電策略、其他權限頁
 *   （打不開 → 小米安全中心裡的 App 資訊頁 xiaomiAppDetails → 系統的 App 資訊頁）
 */
export type AlarmSettingsPage =
  | 'notifications'
  | 'ringChannel'
  | 'alarmChannel'
  | 'fullScreenIntent'
  | 'appDetails'
  | 'batteryOptimization'
  | 'exactAlarm'
  | 'xiaomiAutostart'
  | 'xiaomiBattery'
  | 'xiaomiOtherPermissions';

/** openSettings 回傳的 opened：上面的頁面名稱，或 batteryOptimizationRequest（系統的詢問視窗）、xiaomiAppDetails */
export type AlarmOpenedPage = AlarmSettingsPage | 'batteryOptimizationRequest' | 'xiaomiAppDetails';

export interface OpenSettingsResult {
  /** 實際打開的頁面（打開了也不保證是對的那一頁，尤其是小米的頁面） */
  opened: AlarmOpenedPage;
  /** 依序試過的頁面（最後一個就是 opened） */
  candidatesTried: AlarmOpenedPage[];
}

export interface PomodoroAlarmPlugin {
  /** 排鬧鐘（取代前一個，還在響的鈴聲也停掉） */
  schedule(options: ScheduleOptions): Promise<ScheduleResult>;
  /** 取消排著的鬧鐘和正在響的鈴聲；keepOngoing: true 時留著常駐通知（暫停時接著 setOngoing 換內容） */
  cancel(options?: { keepOngoing?: boolean }): Promise<{ cancelled: boolean }>;
  /** 停掉正在響的鈴聲 */
  stopRinging(): Promise<{ wasRinging: boolean }>;
  /** 換掉計時中的常駐通知（null = 收掉）；不影響鬧鐘和鈴聲 */
  setOngoing(options: { spec: OngoingSpec | null }): Promise<void>;
  /**
   * 馬上開始響（App 開著、時間到了手機卻沒在響時補響），直到按停止（和鬧鐘觸發時一樣）。不排、不取消鬧鐘。
   * runId 給紀錄裡的那一筆時，停的時候記在那一筆上；沒給就自動產生一個（回傳的 runId）。
   * mode：service = 響鈴服務；notification = 服務起不來，用備用的鈴聲通知
   */
  ringNow(options: { runId?: string; title: string; text: string }): Promise<{ mode: 'service' | 'notification'; runId: string }>;
  getState(): Promise<PomodoroAlarmState>;
  getStatus(): Promise<PomodoroAlarmStatus>;
  /** 跳出系統的通知權限詢問（Android 13 以上；已經拒絕兩次時系統不會再問，回傳 denied） */
  requestNotificationPermission(): Promise<PomodoroAlarmStatus>;
  openSettings(options: { page: AlarmSettingsPage }): Promise<OpenSettingsResult>;
  /**
   * 測試版專用：forceInexact = 假裝沒有準時鬧鐘權限（之後排的響鈴鬧鐘都不準時，getStatus 的 canScheduleExactAlarms 是 false）。
   * 不給 forceInexact 就只回傳目前的值。正式版一律 reject NOT_AVAILABLE
   */
  setDebug(options: { forceInexact?: boolean }): Promise<{ debugForceInexact: boolean }>;
  /** 清掉 runs 和 launches 紀錄（不影響排著的鬧鐘） */
  clearHistory(): Promise<void>;
  addListener(
    eventName: 'alarmFired',
    listener: (event: { runId: string | null; firedAtMs: number; triggerAtMs?: number }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'ringingStopped',
    listener: (event: { runId: string; stoppedAtMs: number; by: RingStoppedBy }) => void,
  ): Promise<PluginListenerHandle>;
}

/** 只在 Android App 裡能用；電腦版和瀏覽器呼叫會失敗（沒有網頁版實作） */
export const PomodoroAlarm = registerPlugin<PomodoroAlarmPlugin>('PomodoroAlarm');
