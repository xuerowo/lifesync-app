// usePomodoroAutoAdvance（src/hooks/usePomodoroAutoAdvance.ts）的兩個手機用選項（第 4 階段計畫 P7、P9）：
// - systemRings：手機會自己響時，等待中網頁不每 4 秒響一次；
// - suspendTimeouts：打開 App、還沒問完手機的鬧鐘紀錄之前，先不處理「時間到」（不寫 await_start）。
// 兩個都不給（電腦版）時和以前一模一樣：時間到寫 await_start，馬上響一次、之後每 4 秒再響。
import { StrictMode, act, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PomodoroStatus } from '../src/domain/pomodoro.ts';
import type { PomodoroEvent } from '../src/types/data.ts';

const sounds = vi.hoisted(() => ({ count: 0 }));
vi.mock('../src/hooks/useAudio.ts', () => ({
  useAudio: () => ({ playNotificationSound: () => { sounds.count += 1; } }),
}));

const { ALARM_REPEAT_MS, usePomodoroAutoAdvance } = await import('../src/hooks/usePomodoroAutoAdvance.ts');

const BASE = Date.UTC(2026, 10, 25, 6, 0, 0);
const settings = { focus: 25, break: 5, longBreakEnabled: true, longBreakMinutes: 20, longBreakEvery: 4 };

interface Props {
  timeLeft: number;
  systemRings?: boolean;
  suspendTimeouts?: boolean;
  /** 不給就完全不傳這兩個選項（電腦版的寫法） */
  passOptions?: boolean;
}

let latest: { timeline: PomodoroEvent[]; alarmMuted: boolean; cycles: number } | null = null;

const Harness = ({ timeLeft, systemRings, suspendTimeouts, passOptions = true }: Props) => {
  const [status, setStatus] = useState<PomodoroStatus>('focus');
  const [phaseLength, setPhaseLength] = useState<number | null>(1500);
  const [isPaused, setIsPaused] = useState(false);
  const [cycles, setCycles] = useState(0);
  const [showSettlement, setShowSettlement] = useState(false);
  const [showSummary, setShowSummary] = useState(false);
  const [timeline, setTimeline] = useState<PomodoroEvent[]>([{ type: 'focus_start', time: new Date(BASE).toISOString() }]);
  const [alarmMuted, setAlarmMuted] = useState(false);
  usePomodoroAutoAdvance({
    status, setStatus, settings, timeLeft, phaseLength, setPhaseLength, isPaused, setIsPaused, cycles, setCycles,
    showSettlement, setShowSettlement, showSummary, setShowSummary, timeline, setTimeline, alarmMuted, setAlarmMuted,
    ...(passOptions ? { systemRings, suspendTimeouts } : {}),
  });
  useEffect(() => {
    latest = { timeline, alarmMuted, cycles };
  });
  return null;
};

const fakeContainer = () => {
  const listeners = { addEventListener() {}, removeEventListener() {} };
  return { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', textContent: '', ownerDocument: listeners, ...listeners } as unknown as Element;
};

let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('window', { HTMLIFrameElement: class {} });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.useFakeTimers({ now: BASE + 1500 * 1000, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  sounds.count = 0;
  latest = null;
  root = createRoot(fakeContainer());
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.useRealTimers();
});

const render = (props: Props) => act(() => root!.render(<StrictMode><Harness {...props} /></StrictMode>));
const awaitCount = () => latest!.timeline.filter(e => e.type === 'await_start').length;

describe('usePomodoroAutoAdvance：預設（電腦版）', () => {
  it('完全不給兩個選項：時間到寫一筆 await_start、完成一個番茄，馬上響、之後每 4 秒再響', () => {
    render({ timeLeft: 0, passOptions: false });
    expect(awaitCount()).toBe(1);
    expect(latest!.cycles).toBe(1);
    const first = sounds.count;
    expect(first).toBeGreaterThanOrEqual(1);
    act(() => vi.advanceTimersByTime(ALARM_REPEAT_MS * 3));
    expect(sounds.count).toBe(first + 3);
  });

  it('兩個都給 false：和不給一樣', () => {
    render({ timeLeft: 0, systemRings: false, suspendTimeouts: false });
    expect(awaitCount()).toBe(1);
    const first = sounds.count;
    act(() => vi.advanceTimersByTime(ALARM_REPEAT_MS * 2));
    expect(sounds.count).toBe(first + 2);
  });
});

describe('usePomodoroAutoAdvance：systemRings', () => {
  it('true：照樣寫 await_start，但網頁不響；改回 false（叫外掛失敗）→ 網頁馬上開始響', () => {
    render({ timeLeft: 0, systemRings: true });
    expect(awaitCount()).toBe(1);
    act(() => vi.advanceTimersByTime(ALARM_REPEAT_MS * 3));
    expect(sounds.count).toBe(0);
    render({ timeLeft: 0, systemRings: false });
    const first = sounds.count;
    expect(first).toBeGreaterThanOrEqual(1);
    act(() => vi.advanceTimersByTime(ALARM_REPEAT_MS));
    expect(sounds.count).toBe(first + 1);
    // 又改回 true：網頁停
    render({ timeLeft: 0, systemRings: true });
    const stopped = sounds.count;
    act(() => vi.advanceTimersByTime(ALARM_REPEAT_MS * 3));
    expect(sounds.count).toBe(stopped);
  });
});

describe('usePomodoroAutoAdvance：suspendTimeouts', () => {
  it('true：倒數歸零也不寫 await_start；改成 false → 馬上補寫一筆（只寫一次）', () => {
    render({ timeLeft: 0, suspendTimeouts: true });
    act(() => vi.advanceTimersByTime(10_000));
    expect(awaitCount()).toBe(0);
    expect(sounds.count).toBe(0);
    render({ timeLeft: 0, suspendTimeouts: false });
    expect(awaitCount()).toBe(1);
    render({ timeLeft: 0, suspendTimeouts: false });
    expect(awaitCount()).toBe(1);
  });

  it('還沒歸零時 suspend 不影響任何事', () => {
    render({ timeLeft: 30, suspendTimeouts: true });
    render({ timeLeft: 30, suspendTimeouts: false });
    expect(awaitCount()).toBe(0);
  });
});
