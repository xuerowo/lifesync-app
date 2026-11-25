// 專注計時用的 Android 鬧鐘外掛轉接層（第 4 階段計畫 P6、§3.5）。
//
// 只有 usePomodoroNativeAlarm（src/hooks/usePomodoroNativeAlarm.ts）在 detectPlatform() === 'capacitor' 時
// 用動態載入（import()）拿這個檔；電腦版和瀏覽器永遠不會載入它，也就不會碰到外掛（tests/pomodoroNativeAlarm.test.tsx 有測）。
//
// 這裡只是把外掛（src/platform/pomodoroAlarmPlugin.ts）和 Capacitor App 的「回到前景」事件
// 包成比較好用、好換成假的樣子：事件登記改成同步回傳「取消登記」的函式，回傳值只留用得到的。
// 不做任何判斷；要排什麼、什麼時候排，由 hook 照 src/domain/pomodoroNative.ts 的規則決定。

import { App } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';
import { PomodoroAlarm } from './pomodoroAlarmPlugin.ts';
import type {
  OngoingSpec,
  PomodoroAlarmPlugin,
  PomodoroAlarmState,
  RingStoppedBy,
  ScheduleOptions,
  ScheduleResult,
} from './pomodoroAlarmPlugin.ts';

/** 鈴聲停了的事件內容 */
export interface RingingStoppedEvent {
  runId: string;
  stoppedAtMs: number;
  by: RingStoppedBy;
}

/** hook 用到的鬧鐘操作（測試換成假的） */
export interface PomodoroNativeAlarmAdapter {
  /** 排鬧鐘（取代前一個，還在響的鈴聲也停掉） */
  schedule(options: ScheduleOptions): Promise<ScheduleResult>;
  /** 取消排著的鬧鐘和正在響的鈴聲；keepOngoing 為 true 時留著通知列的計時通知 */
  cancel(keepOngoing: boolean): Promise<void>;
  /** 換掉通知列的計時通知（null = 收掉） */
  setOngoing(spec: OngoingSpec | null): Promise<void>;
  /** 停掉正在響的鈴聲 */
  stopRinging(): Promise<void>;
  /** 馬上開始響（不排、不取消鬧鐘）；回傳記在哪一筆紀錄上 */
  ringNow(options: { runId?: string; title: string; text: string }): Promise<{ runId: string }>;
  /** 手機記下的鬧鐘狀態和紀錄 */
  getState(): Promise<PomodoroAlarmState>;
  /** 測試版專用：假裝沒有準時鬧鐘權限（正式版會失敗） */
  setDebug(forceInexact: boolean): Promise<{ debugForceInexact: boolean }>;
  /** 鬧鐘觸發（響鈴，或心流的保護鬧鐘） */
  onAlarmFired(listener: () => void): () => void;
  /** 鈴聲停了（按停止、滑掉通知、點通知、響太久自動停、App 自己停…） */
  onRingingStopped(listener: (event: RingingStoppedEvent) => void): () => void;
  /** App 回到前景 */
  onResume(listener: () => void): () => void;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? e));

/** 外掛的 addListener 是非同步的；包成「馬上回傳取消函式」，登記完成前就取消也不會漏掉 */
const listen = (name: string, add: () => Promise<PluginListenerHandle>): (() => void) => {
  let removed = false;
  let handle: PluginListenerHandle | null = null;
  add().then(
    (h) => {
      if (removed) void h.remove();
      else handle = h;
    },
    (e: unknown) => console.error(`[pomodoroNativeAlarm] 接不上 ${name} 事件:`, messageOf(e)),
  );
  return () => {
    removed = true;
    if (handle) void handle.remove();
  };
};

/** 用給定的外掛建轉接層（預設是真的外掛和 Capacitor App） */
export function createPomodoroNativeAlarm(
  plugin: PomodoroAlarmPlugin = PomodoroAlarm,
  onAppResume: (listener: () => void) => Promise<PluginListenerHandle> = (listener) => App.addListener('resume', listener),
): PomodoroNativeAlarmAdapter {
  return {
    schedule: (options) => plugin.schedule(options),
    cancel: async (keepOngoing) => {
      await plugin.cancel({ keepOngoing });
    },
    setOngoing: (spec) => plugin.setOngoing({ spec }),
    stopRinging: async () => {
      await plugin.stopRinging();
    },
    ringNow: async (options) => {
      const result = await plugin.ringNow(options);
      return { runId: result.runId };
    },
    getState: () => plugin.getState(),
    setDebug: (forceInexact) => plugin.setDebug({ forceInexact }),
    onAlarmFired: (listener) => listen('alarmFired', () => plugin.addListener('alarmFired', () => listener())),
    onRingingStopped: (listener) => listen('ringingStopped', () => plugin.addListener('ringingStopped', listener)),
    onResume: (listener) => listen('resume', () => onAppResume(listener)),
  };
}

/** 真的轉接層（第一次用到時才建） */
let shared: PomodoroNativeAlarmAdapter | null = null;
export const getPomodoroNativeAlarm = (): PomodoroNativeAlarmAdapter => (shared ??= createPomodoroNativeAlarm());
