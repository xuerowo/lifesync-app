// 鬧鐘設定畫面（Pomodoro/AlarmSetupSheet.tsx）和開始前檢查（hooks/useAlarmPreflight.ts）用到的手機功能，
// 包成一個小介面：測試時換成假的，電腦版也不必載入外掛。
// 這個檔只在 Android App 裡用 import() 載入（電腦版、瀏覽器永遠不會載入它，也就不會碰到外掛）。
import { App } from '@capacitor/app';
import { PomodoroAlarm } from './pomodoroAlarmPlugin.ts';
import { SETUP_TEST_RING_KIND } from './alarmTest.ts';
import { isXiaomi } from '../domain/alarmSetup.ts';
import type { AlarmSetupPage, AlarmSetupStatus } from '../domain/alarmSetup.ts';

/**
 * 試響鈴聲的分類（不是 pomodoro: 開頭：專注計時的對接不會取消它，打開 App 時的判斷也不會拿它來算）。
 * 和「鬧鐘紀錄與小測試」共用同一個常數，紀錄上顯示成「設定時試響」。
 */
export const TEST_RING_KIND = SETUP_TEST_RING_KIND;
/** 試響鈴聲的代號開頭 */
export const TEST_RING_RUN_PREFIX = 'setup-test-ring-';

/**
 * 測試版手動切換「當成小米手機」：localStorage 的這一項是 'on'（當成小米）或 'off'（當成不是），
 * 沒有就看手機廠牌。正式版不看（App ID 不是 .test 結尾）。給模擬器的測試（WP8）和測試面板用。
 */
export const XIAOMI_OVERRIDE_KEY = 'lifesyncAlarmSetupXiaomi';

export type TestRingResult =
  | { ok: true; triggerAtMs: number }
  /** 已經有別的鬧鐘排著或正在響（專注計時、鬧鐘小測試），試響會把它取代掉，所以不排 */
  | { ok: false; reason: 'busy' };

export interface AlarmSetupPort {
  getStatus(): Promise<AlarmSetupStatus>;
  /** 跳出系統的通知權限詢問，回傳問完之後的狀態 */
  requestNotificationPermission(): Promise<AlarmSetupStatus>;
  /** 打開設定頁；opened 是實際打開的那一頁 */
  openSettings(page: AlarmSetupPage): Promise<{ opened: string; candidatesTried: string[] }>;
  /** 排一個 delayMs 毫秒後響的試響（只在專注計時沒在進行時呼叫） */
  scheduleTestRing(delayMs: number, texts: { title: string; text: string }): Promise<TestRingResult>;
  /** 這支手機要不要顯示小米的步驟（測試版可以手動切換） */
  isXiaomi(status: AlarmSetupStatus): boolean;
  /** 從別的畫面（例如設定頁）回到 App 時通知；回傳取消的函式 */
  onResume(listener: () => void): () => void;
}

const isTestApp = (appId: string | undefined) => typeof appId === 'string' && appId.endsWith('.test');

const readOverride = (): boolean | null => {
  try {
    const value = localStorage.getItem(XIAOMI_OVERRIDE_KEY);
    return value === 'on' ? true : value === 'off' ? false : null;
  } catch {
    return null;
  }
};

/** 這次試響之外，還有沒有別的鬧鐘排著或正在響 */
const otherAlarmBusy = async (): Promise<boolean> => {
  try {
    const state = await PomodoroAlarm.getState();
    const activeIsOther = state.active != null && state.active.kind !== TEST_RING_KIND;
    const ringingIsOther = state.ringing && !(state.ringingRunId ?? '').startsWith(TEST_RING_RUN_PREFIX);
    return activeIsOther || ringingIsOther;
  } catch {
    // 問不到就照排（呼叫前已經確認專注計時沒在進行）
    return false;
  }
};

export const alarmSetupPort: AlarmSetupPort = {
  getStatus: () => PomodoroAlarm.getStatus(),
  requestNotificationPermission: () => PomodoroAlarm.requestNotificationPermission(),
  openSettings: page => PomodoroAlarm.openSettings({ page }),
  async scheduleTestRing(delayMs, texts) {
    if (await otherAlarmBusy()) return { ok: false, reason: 'busy' };
    const result = await PomodoroAlarm.schedule({
      triggerAtMs: Date.now() + delayMs,
      runId: `${TEST_RING_RUN_PREFIX}${Date.now()}`,
      kind: TEST_RING_KIND,
      alarmTitle: texts.title,
      alarmText: texts.text,
      mode: 'ring',
      // 不顯示計時中的常駐通知：專注計時的對接在待機時會收掉常駐通知，不要和它搶
      ongoing: null,
    });
    return { ok: true, triggerAtMs: result.triggerAtMs };
  },
  isXiaomi: status => isXiaomi(status.manufacturer, null, isTestApp(status.appId) ? readOverride() : null),
  onResume(listener) {
    let removed = false;
    let handle: { remove: () => Promise<void> } | null = null;
    void App.addListener('resume', () => listener()).then(h => {
      if (removed) void h.remove();
      else handle = h;
    });
    return () => {
      removed = true;
      void handle?.remove();
    };
  },
};
