// Android 的專注計時鬧鐘外掛（android/app/src/main/java/com/lifesync/app/alarm/PomodoroAlarmPlugin.kt）的型別。
// 做法見手機同步設計第 9 節：
// - 用系統的準時鬧鐘（AlarmManager.setAlarmClock）排在絕對時間：關螢幕、打瞌睡模式、App 被滑掉或在背景被系統關掉都照響；
//   計時中不用前景服務（讓 App 常駐的機制）。
// - 計時中通知列有一則系統自己倒數的通知。時間到由響鈴服務（短暫的前景服務，RingingService.kt）用鬧鐘音量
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
  /** 參數不對（例如時間不是未來） */
  | 'INVALID_ARGUMENT'
  /** 沒有準時鬧鐘權限（只會在 Android 12 發生：要用戶到設定開，openSettings({ page: 'exactAlarm' })） */
  | 'EXACT_ALARM_NOT_ALLOWED'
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
  /** 鈴聲頻道有沒有被關掉 */
  alarmChannelEnabled: boolean;
  /** 鈴聲頻道的重要性（4 = 高，會跳出來、會響；用戶可能調低）；Android 8 以前沒有 */
  alarmChannelImportance?: number;
  countdownChannelEnabled: boolean;
  /** 能不能排準時鬧鐘（Android 13 以上有 USE_EXACT_ALARM 一定是 true） */
  canScheduleExactAlarms: boolean;
  /** 已經不受「電池最佳化」限制 */
  ignoringBatteryOptimizations: boolean;
}

export interface ScheduleOptions {
  /** 什麼時候響（1970 年起的毫秒數，要是未來） */
  triggerAtMs: number;
  /** 這次的代號；沒給就自動產生 */
  runId?: string;
  /** 自己的分類（例如鬧鐘小測試的測試項目），原樣記在紀錄上 */
  kind?: string;
  /** 時間到的通知標題、內文 */
  alarmTitle?: string;
  alarmText?: string;
  /** 要不要顯示計時中的倒數通知；預設 true */
  showCountdown?: boolean;
  countdownTitle?: string;
  countdownText?: string;
}

export interface ScheduleResult {
  runId: string;
  scheduledAtMs: number;
  triggerAtMs: number;
  /** 排定時的開機次數 */
  bootCount?: number;
}

/** 怎麼停掉鈴聲的：通知上的按鈕、滑掉通知、點通知打開 App、App 呼叫 stopRinging／cancel／排新的 */
export type RingStoppedBy =
  | 'notification_button'
  | 'notification_swipe'
  | 'notification_tap'
  | 'app'
  /** 鎖定畫面上的全螢幕畫面的「停止鈴聲」或「打開 LifeSync」 */
  | 'fullscreen_button'
  /** 響滿 60 分鐘自動停 */
  | 'safety_limit';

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
  triggerAtMs: number;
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
  countdownShowing: boolean;
  lastSeenMs?: number;
  /** 關機廣播記下的最後一次關機 */
  shutdown?: { atMs: number; bootCount?: number };
  runs: AlarmRun[];
  launches: AlarmLaunch[];
  /** 系統記下的最近幾次 App 結束（新的在前） */
  exits: AlarmExitInfo[];
}

/** openSettings 能開的頁面；小米的兩頁打不開時改開 App 資訊頁 */
export type AlarmSettingsPage =
  | 'notifications'
  | 'alarmChannel'
  | 'appDetails'
  | 'batteryOptimization'
  | 'exactAlarm'
  | 'xiaomiAutostart'
  | 'xiaomiBattery';

export interface PomodoroAlarmPlugin {
  schedule(options: ScheduleOptions): Promise<ScheduleResult>;
  /** 取消排著的鬧鐘、倒數通知和正在響的鈴聲 */
  cancel(): Promise<{ cancelled: boolean }>;
  /** 停掉正在響的鈴聲 */
  stopRinging(): Promise<{ wasRinging: boolean }>;
  getState(): Promise<PomodoroAlarmState>;
  getStatus(): Promise<PomodoroAlarmStatus>;
  /** 跳出系統的通知權限詢問（Android 13 以上；已經拒絕兩次時系統不會再問，回傳 denied） */
  requestNotificationPermission(): Promise<PomodoroAlarmStatus>;
  /** opened：實際打開的頁面（'batteryOptimizationRequest' 是系統的詢問視窗） */
  openSettings(options: { page: AlarmSettingsPage }): Promise<{ opened: string }>;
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
