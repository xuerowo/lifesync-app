// 手機版「為什麼自動暫停」的紀錄 pomodoroStopNotice（第 4 階段計畫 P10）：讀出來、確認它說的是現在這次暫停。
// 寫入的是打開 App 時的判斷（usePomodoroNativeAlarm，內容是 decideStartup 的 stopNotice）；
// 番茄鐘畫面讀它，換掉「程式關閉期間不計時…」那一句。不放進同步的資料。純函式（tests/alarmSetupUi.test.tsx）。
import type { StopCause, StopNotice } from './pomodoroNative.ts';

export const POMODORO_STOP_NOTICE_KEY = 'pomodoroStopNotice';

const CAUSES: readonly StopCause[] = ['reboot', 'forceStop', 'update', 'unknown'];

/** 讀紀錄；沒有、格式不對都是 null（不丟錯誤） */
export const parseStopNotice = (raw: string | null | undefined): StopNotice | null => {
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    const data: unknown = JSON.parse(raw);
    if (typeof data !== 'object' || data === null) return null;
    const { cause, atMs, confirmed } = data as Record<string, unknown>;
    if (!CAUSES.includes(cause as StopCause)) return null;
    if (typeof atMs !== 'number' || !Number.isFinite(atMs)) return null;
    return { cause: cause as StopCause, atMs, confirmed: confirmed === true };
  } catch {
    return null;
  }
};

/** 從 storage 讀；storage 本身出錯也是 null */
export const loadStopNotice = (storage: Pick<Storage, 'getItem'>): StopNotice | null => {
  try {
    return parseStopNotice(storage.getItem(POMODORO_STOP_NOTICE_KEY));
  } catch {
    return null;
  }
};

/** 紀錄的時間和時間軸上那一筆暫停差多少以內算同一次（兩邊都是同一個毫秒數，留一點餘地） */
const MATCH_TOLERANCE_MS = 2000;

/**
 * 這筆紀錄是不是在說時間軸上最後那一次「程式停掉而自動暫停」（pause_start、reason app_closed）。
 * 不是（例如舊的紀錄沒清掉、這次暫停是別的原因補的）就回傳 null，畫面改用原本那一句，免得說錯原因。
 */
export const stopNoticeForPause = (
  notice: StopNotice | null,
  timeline: readonly { type?: string; time?: string; reason?: string }[] | null | undefined,
): StopNotice | null => {
  if (!notice || !Array.isArray(timeline)) return null;
  for (let i = timeline.length - 1; i >= 0; i--) {
    const e = timeline[i];
    if (e?.type !== 'pause_start') continue;
    if (e.reason !== 'app_closed') return null;
    const ms = Date.parse(e.time ?? '');
    return Number.isFinite(ms) && Math.abs(ms - notice.atMs) <= MATCH_TOLERANCE_MS ? notice : null;
  }
  return null;
};
