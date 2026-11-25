// 測試用：產生一大批「localStorage 裡可能存著的番茄鐘狀態」，給 loadPomodoroState 的比對測試用。
// 用固定種子的亂數，每次產生的內容都一樣（才能和錄下來的結果比對）。
// 刻意混進壞掉的值：看不懂的時間、缺欄位、舊版欄位、JSON 讀不出來等。

export interface StorageCase {
  /** localStorage 的內容（值都是字串） */
  values: Record<string, string>;
  /** 開啟程式的時間 */
  nowMs: number;
}

/** 固定種子的亂數（mulberry32），回傳 0 ≤ x < 1 */
export const seededRandom = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const BASE = Date.UTC(2026, 10, 20, 9, 0, 0);
const SEC = 1000;

/** 產生 count 筆狀態；同一個 seed 每次結果相同 */
export const pomodoroStorageCases = (count: number, seed = 20261125): StorageCase[] => {
  const rand = seededRandom(seed);
  const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  const chance = (p: number) => rand() < p;
  const cases: StorageCase[] = [];

  for (let n = 0; n < count; n++) {
    const values: Record<string, string> = {};
    const status = pick(['focus', 'focus', 'flow', 'break', 'break', 'idle', 'weird', '']);
    if (status !== '' || chance(0.5)) values.pomodoroStatus = status;

    // 時間軸：從某個時間開始，一筆一筆往後加
    let t = BASE + int(0, 3600) * SEC;
    const startMs = t;
    const events: (Record<string, unknown> | null)[] = [];
    const firstType = status === 'flow' ? pick(['focus_start', 'flow_start']) : status === 'break' ? pick(['focus_start', 'break_start']) : 'focus_start';
    if (!chance(0.08)) events.push({ type: firstType, time: new Date(t).toISOString() });
    let paused = false;
    const eventCount = int(0, 8);
    for (let i = 0; i < eventCount; i++) {
      t += int(1, 1800) * SEC + (chance(0.3) ? int(1, 999) : 0);
      const type = pick(['pause_start', 'pause_end', 'task_complete', 'focus_start', 'flow_start', 'break_start', 'await_start', 'task_complete']);
      if (type === 'pause_start' && paused) continue;
      if (type === 'pause_end' && !paused) continue;
      if (type === 'pause_start') paused = true;
      if (type === 'pause_end' || (type.endsWith('_start') && type !== 'pause_start')) paused = false;
      const event: Record<string, unknown> = { type, time: new Date(t).toISOString() };
      if (type === 'await_start') event.next = pick(['break', 'focus']);
      if (type === 'task_complete') Object.assign(event, { taskId: `t${i}`, taskTitle: `任務 ${i}`, recordId: `r${i}`, rewardTickets: int(0, 3) });
      events.push(event);
    }
    // 有一些停在「時間到、等你按繼續」（最後一筆是 await_start）
    if (chance(0.15)) {
      t += int(1, 1800) * SEC;
      events.push({ type: 'await_start', time: new Date(t).toISOString(), next: pick(['break', 'focus']) });
    }
    // 偶爾混進壞掉的事件
    if (chance(0.15)) events.splice(int(0, events.length), 0, pick([{ type: 'pause_start', time: null }, { type: 'focus_start', time: 'oops' }, null, { time: true }]));
    if (chance(0.95)) values.pomodoroTimeline = chance(0.03) ? 'not json' : JSON.stringify(events);
    const lastEvent = t;

    if (chance(0.85)) values.pomodoroIsPaused = String(chance(0.5) ? paused : chance(0.3));
    if (chance(0.1)) values.pomodoroShowSummary = 'true';
    if (chance(0.1)) values.pomodoroShowSettlement = 'true';
    if (chance(0.8)) {
      values.pomodoroSettings = chance(0.05)
        ? '{oops'
        : JSON.stringify(pick([
          { focus: 25, break: 5 },
          { focus: 30, break: 15 },
          { focus: 1, break: 1, longBreakEnabled: true, longBreakMinutes: 2, longBreakEvery: 2 },
          { focus: 50, break: 10, longBreakEnabled: false },
        ]));
    }
    const phaseLengthKind = pick(['normal', 'normal', 'normal', 'missing', 'negative', 'garbage', 'short']);
    if (phaseLengthKind === 'normal') values.pomodoroPhaseLength = String(pick([1500, 300, 1200, 600, 3000]));
    else if (phaseLengthKind === 'negative') values.pomodoroPhaseLength = '-5';
    else if (phaseLengthKind === 'garbage') values.pomodoroPhaseLength = 'abc';
    else if (phaseLengthKind === 'short') values.pomodoroPhaseLength = String(int(1, 120));
    if (phaseLengthKind === 'missing' && chance(0.7)) values.pomodoroTimeLeft = String(pick([0, 600, 900, int(1, 1500), -3]));

    // 最後一次「還活著」：沒有、重新整理（幾秒內）、關了很久、比最後一個事件還早、看不懂
    const tickKind = pick(['none', 'reload', 'closed', 'closed', 'beforeLast', 'garbage']);
    let nowMs = lastEvent + int(1, 7200) * SEC;
    if (tickKind === 'reload') {
      const tick = lastEvent + int(0, 600) * SEC;
      values.lastPomodoroTick = String(tick);
      nowMs = tick + int(0, 12) * SEC;
    } else if (tickKind === 'closed') {
      const tick = lastEvent + int(0, 3600) * SEC + int(0, 999);
      values.lastPomodoroTick = String(tick);
      nowMs = tick + int(11, 86400) * SEC;
    } else if (tickKind === 'beforeLast') {
      values.lastPomodoroTick = String(lastEvent - int(1, 600) * SEC);
    } else if (tickKind === 'garbage') {
      values.lastPomodoroTick = 'xyz';
    }

    if (chance(0.8)) values.pomodoroSessionStartTime = chance(0.1) ? '' : chance(0.05) ? 'garbage' : new Date(startMs).toISOString();
    if (chance(0.7)) values.pomodoroCycles = String(chance(0.05) ? 'abc' : int(0, 9));
    if (chance(0.3)) values.pomodoroAlarmMuted = String(chance(0.6));
    if (chance(0.3)) values.pomodoroSelectedTaskIds = JSON.stringify(['a', 'b']);
    if (chance(0.3)) values.pomodoroSessionTasks = JSON.stringify([{ id: 'a', title: 'A', indicatorId: pick(['learning', 'growth', 'health']) }]);
    if (chance(0.3)) values.pomodoroCompletedSessionTaskIds = JSON.stringify(['a']);
    if (chance(0.2)) values.pomodoroSessionStats = chance(0.2) ? '[[' : JSON.stringify({ endTime: new Date(lastEvent).toISOString() });
    cases.push({ values, nowMs });
  }
  return cases;
};

/** 把一筆狀態包成有 getItem 的假 localStorage */
export const storageOf = (values: Record<string, string>) => ({
  getItem: (key: string) => (key in values ? values[key] : null),
});
