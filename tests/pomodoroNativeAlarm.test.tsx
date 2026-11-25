// 手機版專注計時接上 Android 鬧鐘（src/hooks/usePomodoroNativeAlarm.ts、src/platform/pomodoroNativeAlarm.ts；
// 第 4 階段計畫 P5–P10、§3.1、§3.3、§3.5）。
//
// 用 react-dom 真的把 hook 掛上（和 backStack.test.tsx 一樣用假的容器，不畫任何東西），外掛換成假的轉接層，
// 時間用假的計時器控制。檢查：電腦版完全不碰外掛；狀態一變只叫該叫的外掛方法；打開 App 時的判斷；
// 失敗時交回網頁響鈴；時間到 3 秒後補響；回到前景時重新對齊；測試版的除錯工具。
import { StrictMode, act, useEffect, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadPomodoroState } from '../src/domain/pomodoroClock.ts';
import type { LoadedPomodoroState } from '../src/domain/pomodoroClock.ts';
import {
  NATIVE_RUN_KEY,
  NATIVE_VERDICT_KEY,
  POMODORO_DEBUG_GLOBAL,
  STOP_NOTICE_KEY,
  usePomodoroNativeAlarm,
} from '../src/hooks/usePomodoroNativeAlarm.ts';
import type { PomodoroDebugHook, PomodoroNativeAlarm, PomodoroNativeAlarmDeps } from '../src/hooks/usePomodoroNativeAlarm.ts';
import type { PomodoroNativeAlarmAdapter, RingingStoppedEvent } from '../src/platform/pomodoroNativeAlarm.ts';
import type { AlarmRun, OngoingSpec, PomodoroAlarmState, ScheduleOptions } from '../src/platform/pomodoroAlarmPlugin.ts';
import type { PomodoroEvent } from '../src/types/data.ts';

const BASE = Date.UTC(2026, 10, 25, 6, 0, 0);
const SEC = 1000;
const MIN = 60 * SEC;
const iso = (ms: number) => new Date(ms).toISOString();
const settings = { focus: 25, break: 5, longBreakEnabled: true, longBreakMinutes: 20, longBreakEvery: 4 };

// ---- 假的 localStorage ----

const createStorage = (values: Record<string, string> = {}) => {
  const map = new Map(Object.entries(values));
  return {
    map,
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
};
type FakeStorage = ReturnType<typeof createStorage>;

/** 「計時中」的 localStorage：startMs 開始專注，倒數 phaseLength 秒 */
const runningFocusStorage = (startMs: number, extra: Record<string, string> = {}) => ({
  pomodoroStatus: 'focus',
  pomodoroSettings: JSON.stringify(settings),
  pomodoroTimeline: JSON.stringify([{ type: 'focus_start', time: iso(startMs) }]),
  pomodoroPhaseLength: '1500',
  pomodoroSessionStartTime: iso(startMs),
  pomodoroIsPaused: 'false',
  lastPomodoroTick: String(startMs),
  ...extra,
});

// ---- 假的外掛 ----

interface Call {
  method: string;
  arg?: unknown;
}

const emptyState = (): PomodoroAlarmState => ({
  nowMs: Date.now(),
  alarmPending: false,
  nextAlarmClockIsOurs: false,
  ringing: false,
  countdownShowing: false,
  runs: [],
  launches: [],
  exits: [],
});

const createFakeAdapter = () => {
  const calls: Call[] = [];
  const failing = new Set<string>();
  let hangGetState = false;
  let state = emptyState();
  const fired = new Set<() => void>();
  const stopped = new Set<(e: RingingStoppedEvent) => void>();
  const resumed = new Set<() => void>();
  const maybeFail = (method: string) => {
    if (failing.has(method)) throw Object.assign(new Error(`${method} 失敗（測試）`), { code: 'UNKNOWN' });
  };
  const adapter: PomodoroNativeAlarmAdapter = {
    schedule: async (options: ScheduleOptions) => {
      calls.push({ method: 'schedule', arg: options });
      maybeFail('schedule');
      const run: AlarmRun = {
        runId: options.runId!,
        kind: options.kind,
        scheduledAtMs: Date.now(),
        triggerAtMs: options.triggerAtMs,
        mode: options.mode,
        exact: true,
        stateKey: options.stateKey,
      };
      state = { ...state, active: run, alarmPending: true, ringing: false, runs: [run, ...state.runs], countdownShowing: options.ongoing != null };
      return { runId: run.runId, scheduledAtMs: run.scheduledAtMs, triggerAtMs: run.triggerAtMs, exact: true, mode: options.mode ?? 'ring' };
    },
    cancel: async (keepOngoing: boolean) => {
      calls.push({ method: 'cancel', arg: keepOngoing });
      maybeFail('cancel');
      state = { ...state, active: undefined, alarmPending: false, ringing: false, countdownShowing: keepOngoing && state.countdownShowing };
    },
    setOngoing: async (spec: OngoingSpec | null) => {
      calls.push({ method: 'setOngoing', arg: spec });
      maybeFail('setOngoing');
      state = { ...state, countdownShowing: spec != null };
    },
    stopRinging: async () => {
      calls.push({ method: 'stopRinging' });
      maybeFail('stopRinging');
      state = { ...state, ringing: false };
    },
    ringNow: async (options) => {
      calls.push({ method: 'ringNow', arg: options });
      maybeFail('ringNow');
      state = { ...state, ringing: true };
      return { runId: options.runId ?? 'ring-auto' };
    },
    getState: async () => {
      calls.push({ method: 'getState' });
      if (hangGetState) return new Promise<PomodoroAlarmState>(() => {});
      maybeFail('getState');
      return structuredClone({ ...state, nowMs: Date.now() });
    },
    setDebug: async (forceInexact: boolean) => {
      calls.push({ method: 'setDebug', arg: forceInexact });
      return { debugForceInexact: forceInexact };
    },
    onAlarmFired: (l) => {
      fired.add(l);
      return () => fired.delete(l);
    },
    onRingingStopped: (l) => {
      stopped.add(l);
      return () => stopped.delete(l);
    },
    onResume: (l) => {
      resumed.add(l);
      return () => resumed.delete(l);
    },
  };
  return {
    adapter,
    calls,
    failing,
    setHang: (v: boolean) => {
      hangGetState = v;
    },
    get state() {
      return state;
    },
    set state(s: PomodoroAlarmState) {
      state = s;
    },
    /** 叫過的外掛方法（不算 getState） */
    methods: () => calls.filter((c) => c.method !== 'getState').map((c) => c.method),
    argsOf: (method: string) => calls.filter((c) => c.method === method).map((c) => c.arg),
    listenerCount: () => fired.size + stopped.size + resumed.size,
    emitStopped: (e: RingingStoppedEvent) => stopped.forEach((l) => l(e)),
    emitResume: () => resumed.forEach((l) => l()),
    emitFired: () => fired.forEach((l) => l()),
  };
};
type FakeAdapter = ReturnType<typeof createFakeAdapter>;

// ---- 掛 hook 的元件 ----

interface PomodoroState {
  status: LoadedPomodoroState['status'];
  timeline: PomodoroEvent[];
  phaseLength: number | null;
  isPaused: boolean;
  showSummary: boolean;
  showSettlement: boolean;
  alarmMuted: boolean;
  cycles: number;
}

interface Handle {
  state: PomodoroState;
  result: PomodoroNativeAlarm;
  /** 每次畫面的結果（第一個是第一次畫面） */
  renders: PomodoroNativeAlarm[];
  update: (patch: Partial<PomodoroState> | ((s: PomodoroState) => Partial<PomodoroState>)) => void;
  sessionStartTimeRef: { current: string | null };
}

const applyAction = <T,>(action: SetStateAction<T>, prev: T): T =>
  typeof action === 'function' ? (action as (p: T) => T)(prev) : action;

let handle: Handle | null = null;

const Harness = ({ initial, deps }: { initial: LoadedPomodoroState; deps: PomodoroNativeAlarmDeps }) => {
  const [s, setS] = useState<PomodoroState>(() => ({
    status: initial.status,
    timeline: initial.timeline,
    phaseLength: initial.phaseLength,
    isPaused: initial.isPaused,
    showSummary: initial.showSummary,
    showSettlement: initial.showSettlement,
    alarmMuted: initial.alarmMuted,
    cycles: initial.cycles,
  }));
  const [sessionStartTimeRef] = useState(() => ({ current: initial.sessionStartTime }));
  const [setters] = useState(() => {
    const field = <K extends keyof PomodoroState>(key: K): Dispatch<SetStateAction<PomodoroState[K]>> =>
      (action) => setS((p) => ({ ...p, [key]: applyAction(action, p[key]) }));
    return {
      setTimeline: field('timeline'),
      setIsPaused: field('isPaused'),
      setAlarmMuted: field('alarmMuted'),
      setPhaseLength: field('phaseLength'),
    };
  });
  const [renders] = useState<PomodoroNativeAlarm[]>(() => []);
  const result = usePomodoroNativeAlarm(
    { ...s, settings: initial.settings, sessionStartTimeRef, initialState: initial, ...setters },
    deps,
  );
  renders.push(result);
  useEffect(() => {
    handle = {
      state: s,
      result,
      renders,
      sessionStartTimeRef,
      update: (patch) => setS((p) => ({ ...p, ...(typeof patch === 'function' ? patch(p) : patch) })),
    };
  });
  return null;
};

const fakeContainer = () => {
  const listeners = { addEventListener() {}, removeEventListener() {} };
  return { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', textContent: '', ownerDocument: listeners, ...listeners } as unknown as Element;
};

let roots: Root[] = [];

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('window', { HTMLIFrameElement: class {} });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  // setImmediate 不換成假的：用它等所有 Promise 跑完
  vi.useFakeTimers({ now: BASE, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(() => {
  act(() => roots.forEach((r) => r.unmount()));
  roots = [];
  handle = null;
  vi.useRealTimers();
});

/** 讓所有排著的 Promise 跑完（再加上時間往前 ms 毫秒） */
const flush = async (ms = 0) => {
  await act(async () => {
    if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
  });
};

interface MountOptions {
  storage?: FakeStorage;
  fake?: FakeAdapter;
  platform?: PomodoroNativeAlarmDeps['platform'];
  isTestBuild?: () => Promise<boolean>;
  debugTarget?: Record<string, unknown>;
}

const mount = async ({ storage = createStorage(), fake = createFakeAdapter(), platform = 'capacitor', isTestBuild = async () => false, debugTarget }: MountOptions = {}) => {
  const loadAdapter = vi.fn(async () => fake.adapter);
  const initial = loadPomodoroState(storage, Date.now(), { closeRule: platform === 'capacitor' ? 'native' : 'lastTick' });
  const deps: PomodoroNativeAlarmDeps = { platform, loadAdapter, storage, isTestBuild, debugTarget };
  const root = createRoot(fakeContainer());
  roots.push(root);
  act(() => root.render(<StrictMode><Harness initial={initial} deps={deps} /></StrictMode>));
  await flush();
  return { storage, fake, loadAdapter, h: () => handle! };
};

/** 從待機按「開始專注」：和 usePomodoroAutoAdvance 的 startFocus({ newSession: true }) 寫的一樣 */
const startFocus = async (h: () => Handle) => {
  const now = iso(Date.now());
  act(() => {
    h().sessionStartTimeRef.current = now;
    h().update({ status: 'focus', phaseLength: 1500, isPaused: false, alarmMuted: false, timeline: [{ type: 'focus_start', time: now }] });
  });
  await flush();
};

const addEvent = async (h: () => Handle, event: Omit<PomodoroEvent, 'time'> & { time?: string }, patch: Partial<PomodoroState> = {}) => {
  act(() => h().update((s) => ({ ...patch, timeline: [...s.timeline, { time: iso(Date.now()), ...event } as PomodoroEvent] })));
  await flush();
};

const storedRun = (storage: FakeStorage) => {
  const text = storage.getItem(NATIVE_RUN_KEY);
  return text ? JSON.parse(text) : null;
};

// ---------------------------------------------------------------------------

describe('電腦版、瀏覽器：完全不碰外掛', () => {
  it('第一次畫面就是 { ready: true, systemRings: false }，不載入外掛、不叫任何方法、不寫 localStorage', async () => {
    for (const platform of ['electron', 'browser'] as const) {
      const storage = createStorage(runningFocusStorage(BASE - 10 * MIN));
      const before = new Map(storage.map);
      const { fake, loadAdapter, h } = await mount({ platform, storage });
      expect(h().renders[0]).toEqual({ ready: true, systemRings: false });
      await startFocus(h);
      await flush(30 * MIN);
      expect(loadAdapter).not.toHaveBeenCalled();
      expect(fake.calls).toEqual([]);
      expect(fake.listenerCount()).toBe(0);
      expect(storage.map).toEqual(before);
      expect(h().result).toEqual({ ready: true, systemRings: false });
      act(() => roots.forEach((r) => r.unmount()));
      roots = [];
    }
  });

  describe('預設的載入方式（不給 loadAdapter）', () => {
    afterEach(() => {
      vi.doUnmock('../src/platform/pomodoroNativeAlarm.ts');
      vi.doUnmock('../src/platform/detect.ts');
      vi.resetModules();
    });

    const freshHook = async (platform: 'electron' | 'capacitor') => {
      vi.resetModules();
      const loaded = { module: false };
      const fake = createFakeAdapter();
      vi.doMock('../src/platform/detect.ts', () => ({ detectPlatform: () => platform }));
      vi.doMock('../src/platform/pomodoroNativeAlarm.ts', () => {
        loaded.module = true;
        return { getPomodoroNativeAlarm: () => fake.adapter };
      });
      const mod = await import('../src/hooks/usePomodoroNativeAlarm.ts');
      return { mod, loaded, fake };
    };

    const Plain = ({ hook, initial }: { hook: typeof usePomodoroNativeAlarm; initial: LoadedPomodoroState }) => {
      const noop = () => {};
      hook({
        status: initial.status, timeline: initial.timeline, phaseLength: initial.phaseLength, isPaused: initial.isPaused,
        showSummary: false, showSettlement: false, alarmMuted: false, cycles: 0, settings: initial.settings,
        sessionStartTimeRef: { current: initial.sessionStartTime }, initialState: initial,
        setTimeline: noop, setIsPaused: noop, setAlarmMuted: noop, setPhaseLength: noop,
      }, { storage: createStorage(), isTestBuild: async () => false });
      return null;
    };

    it('電腦版：從來不載入 pomodoroNativeAlarm.ts（外掛）', async () => {
      const { mod, loaded, fake } = await freshHook('electron');
      const initial = loadPomodoroState(createStorage(runningFocusStorage(BASE)), BASE);
      const root = createRoot(fakeContainer());
      roots.push(root);
      act(() => root.render(<Plain hook={mod.usePomodoroNativeAlarm} initial={initial} />));
      await flush(5 * SEC);
      expect(loaded.module).toBe(false);
      expect(fake.calls).toEqual([]);
    });

    it('Android App：才載入它（證明上面那個測試真的看得出來）', async () => {
      const { mod, loaded, fake } = await freshHook('capacitor');
      const initial = loadPomodoroState(createStorage(), BASE, { closeRule: 'native' });
      const root = createRoot(fakeContainer());
      roots.push(root);
      act(() => root.render(<Plain hook={mod.usePomodoroNativeAlarm} initial={initial} />));
      await flush();
      expect(loaded.module).toBe(true);
      expect(fake.methods()).toEqual([]);
      expect(fake.calls.map((c) => c.method)).toEqual(['getState']);
    });
  });
});

describe('Android：狀態一變只叫該叫的外掛方法', () => {
  it('待機打開 App：只問一次 getState，什麼都不排；ready 從 false 變 true', async () => {
    const { fake, h } = await mount();
    expect(h().renders[0]).toEqual({ ready: false, systemRings: true });
    expect(h().result).toEqual({ ready: true, systemRings: true });
    expect(fake.methods()).toEqual([]);
  });

  it('開始專注 → 排一次鬧鐘（runId 是 pomodoro-…，時間 = 倒數歸零那一刻），排好後記進 pomodoroNativeRun', async () => {
    const { fake, storage, h } = await mount();
    await startFocus(h);
    expect(fake.methods()).toEqual(['schedule']);
    const options = fake.argsOf('schedule')[0] as ScheduleOptions;
    expect(options.runId).toMatch(/^pomodoro-[0-9a-f-]{36}$/);
    expect(options).toMatchObject({ kind: 'pomodoro:focus', mode: 'ring', triggerAtMs: BASE + 1500 * SEC, alarmTitle: '專注時間到' });
    expect(options.ongoing).toMatchObject({ title: '專注中（第 1 輪）', chronometer: 'down', baseMs: BASE + 1500 * SEC });
    expect(storedRun(storage)).toEqual({ runId: options.runId, kind: 'pomodoro:focus', triggerAtMs: BASE + 1500 * SEC, stateKey: options.stateKey, exact: true });
  });

  it('重新畫面、時間經過、完成任務（task_complete）都不重排', async () => {
    const { fake, h } = await mount();
    await startFocus(h);
    await flush(3 * MIN);
    act(() => h().update({}));
    await flush();
    await addEvent(h, { type: 'task_complete', taskId: 't1' });
    expect(fake.methods()).toEqual(['schedule']);
  });

  it('暫停 → 取消鬧鐘（留著通知）+ 通知改成「已暫停・剩 …」；繼續 → 用新的時間重排', async () => {
    const { fake, storage, h } = await mount();
    await startFocus(h);
    await flush(5 * MIN);
    await addEvent(h, { type: 'pause_start' }, { isPaused: true });
    expect(fake.methods()).toEqual(['schedule', 'cancel', 'setOngoing']);
    expect(fake.argsOf('cancel')).toEqual([true]);
    expect(fake.argsOf('setOngoing')[0]).toEqual({ title: '專注中（第 1 輪）', text: '已暫停・剩 20:00' });
    expect(storedRun(storage)).toBeNull();
    await flush(2 * MIN);
    await addEvent(h, { type: 'pause_end' }, { isPaused: false });
    expect(fake.methods()).toEqual(['schedule', 'cancel', 'setOngoing', 'schedule']);
    expect((fake.argsOf('schedule')[1] as ScheduleOptions).triggerAtMs).toBe(BASE + 1500 * SEC + 2 * MIN);
  });

  it('時間到（await_start）→ 不叫外掛（手機正在響）；按「先關掉鈴聲」→ 停鈴 + 通知提醒回 App', async () => {
    const { fake, h } = await mount();
    await startFocus(h);
    await flush(25 * MIN);
    fake.state = { ...fake.state, active: undefined, ringing: true };
    await addEvent(h, { type: 'await_start', next: 'break' }, { cycles: 1 });
    expect(fake.methods()).toEqual(['schedule']);
    act(() => h().update({ alarmMuted: true }));
    await flush();
    expect(fake.methods()).toEqual(['schedule', 'stopRinging', 'setOngoing']);
    expect(fake.argsOf('setOngoing')[0]).toEqual({ title: '專注時間到', text: '時間到，回到 LifeSync 按『開始休息』' });
  });

  it('停止（回到待機）→ 取消鬧鐘、收掉通知，清掉 pomodoroNativeRun', async () => {
    const { fake, storage, h } = await mount();
    await startFocus(h);
    await flush(MIN);
    act(() => h().update({ status: 'idle', phaseLength: null, timeline: [] }));
    await flush();
    expect(fake.methods()).toEqual(['schedule', 'cancel']);
    expect(fake.argsOf('cancel')).toEqual([false]);
    expect(storedRun(storage)).toBeNull();
  });

  it('心流：排不響的保護鬧鐘（mode guard），之後時間經過不重排', async () => {
    const { fake, h } = await mount();
    await startFocus(h);
    await flush(10 * MIN);
    await addEvent(h, { type: 'flow_start' }, { status: 'flow', phaseLength: null });
    expect(fake.methods()).toEqual(['schedule', 'schedule']);
    expect(fake.argsOf('schedule')[1]).toMatchObject({ kind: 'pomodoro:flowGuard', mode: 'guard', triggerAtMs: BASE + 10 * MIN + 290 * MIN });
    await flush(30 * MIN);
    act(() => h().update({}));
    await flush();
    expect(fake.methods()).toEqual(['schedule', 'schedule']);
  });

  it('「鬧鐘小測試」的鬧鐘絕不取消：手機上排著的不是 pomodoro: 開頭時，回到待機也不叫 cancel', async () => {
    const { fake, storage, h } = await mount();
    await startFocus(h);
    // 測試面板在這段時間排了自己的鬧鐘（只有一個位子）
    const testRun: AlarmRun = { runId: 'test-1', kind: 'screenOff', scheduledAtMs: Date.now(), triggerAtMs: Date.now() + MIN };
    fake.state = { ...fake.state, active: testRun, runs: [testRun, ...fake.state.runs], countdownShowing: true };
    act(() => h().update({ status: 'idle', phaseLength: null, timeline: [] }));
    await flush();
    expect(fake.methods()).toEqual(['schedule']);
    expect(storedRun(storage)).toBeNull();
    // 回到前景重新對齊時也不收掉測試面板的通知
    fake.emitResume();
    await flush();
    expect(fake.methods()).toEqual(['schedule']);
  });

  it('pomodoroNativeRun 記的不是專注計時的鬧鐘（kind 不是 pomodoro:）：待機時不取消', async () => {
    const storage = createStorage({ [NATIVE_RUN_KEY]: JSON.stringify({ runId: 'test-2', kind: 'screenOff', triggerAtMs: BASE + MIN }) });
    const { fake, h } = await mount({ storage });
    act(() => h().update({ alarmMuted: false }));
    await flush();
    expect(fake.methods()).toEqual([]);
  });
});

describe('Android：手機上停掉鈴聲', () => {
  it('ringingStopped（按停止、滑掉通知…）→ 等待中就 alarmMuted = true；App 自己停的不算', async () => {
    const { fake, h } = await mount();
    await startFocus(h);
    await flush(25 * MIN);
    fake.state = { ...fake.state, active: undefined, ringing: true };
    await addEvent(h, { type: 'await_start', next: 'break' }, { cycles: 1 });
    act(() => fake.emitStopped({ runId: 'x', stoppedAtMs: Date.now(), by: 'app' }));
    await flush();
    expect(h().state.alarmMuted).toBe(false);
    act(() => fake.emitStopped({ runId: 'x', stoppedAtMs: Date.now(), by: 'notification_button' }));
    await flush();
    expect(h().state.alarmMuted).toBe(true);
  });

  it('不在等待時收到 ringingStopped：不動', async () => {
    const { fake, h } = await mount();
    await startFocus(h);
    act(() => fake.emitStopped({ runId: 'x', stoppedAtMs: Date.now(), by: 'notification_swipe' }));
    await flush();
    expect(h().state.alarmMuted).toBe(false);
  });
});

describe('Android：打開 App 時的判斷（decideStartup）', () => {
  it('被強制停止（LOST_FORCE_STOP）：在任何排鬧鐘之前就暫停在停下來的那一刻，記下原因和已判斷', async () => {
    const start = BASE - 10 * MIN;
    const stopAt = BASE - 6 * MIN;
    const run: AlarmRun = {
      runId: 'pomodoro-r1', kind: 'pomodoro:focus', scheduledAtMs: start, triggerAtMs: start + 1500 * SEC,
      lostFate: 'LOST_FORCE_STOP', lostStoppedAtMs: stopAt, lostCause: 'FORCE_STOP', lostConfirmedByExitReason: true,
    };
    const storage = createStorage(runningFocusStorage(start, {
      [NATIVE_RUN_KEY]: JSON.stringify({ runId: 'pomodoro-r1', kind: 'pomodoro:focus', triggerAtMs: start + 1500 * SEC }),
      lastPomodoroTick: String(stopAt - 5 * SEC),
    }));
    const fake = createFakeAdapter();
    fake.state = { ...emptyState(), runs: [run] };
    const { h } = await mount({ storage, fake });
    expect(h().renders[0].ready).toBe(false);
    expect(h().result.ready).toBe(true);
    expect(h().state.isPaused).toBe(true);
    expect(h().state.timeline.at(-1)).toEqual({ type: 'pause_start', time: iso(stopAt), reason: 'app_closed' });
    expect(JSON.parse(storage.getItem(STOP_NOTICE_KEY)!)).toEqual({ cause: 'forceStop', atMs: stopAt, confirmed: true });
    expect(storage.getItem(NATIVE_VERDICT_KEY)).toBe('pomodoro-r1');
    // 沒有排鬧鐘；通知列換成「已暫停」；已經不在手機上的紀錄清掉
    expect(fake.methods()).toEqual(['setOngoing']);
    expect(fake.argsOf('setOngoing')[0]).toEqual({ title: '專注中（第 1 輪）', text: '已暫停・剩 21:00' });
    expect(storedRun(storage)).toBeNull();
  });

  it('被滑掉（鬧鐘還排著）：照樣計時、不重排；App 更新後通知不見了 → 補回通知', async () => {
    const start = BASE - 10 * MIN;
    const run: AlarmRun = { runId: 'pomodoro-r2', kind: 'pomodoro:focus', scheduledAtMs: start, triggerAtMs: start + 1500 * SEC, mode: 'ring' };
    const storage = createStorage(runningFocusStorage(start, {
      [NATIVE_RUN_KEY]: JSON.stringify({ runId: 'pomodoro-r2', kind: 'pomodoro:focus', triggerAtMs: start + 1500 * SEC }),
      lastPomodoroTick: String(start + MIN),
    }));
    const fake = createFakeAdapter();
    fake.state = { ...emptyState(), active: run, alarmPending: true, runs: [run], countdownShowing: false };
    const { h } = await mount({ storage, fake });
    expect(h().state.isPaused).toBe(false);
    expect(storage.getItem(STOP_NOTICE_KEY)).toBeNull();
    expect(fake.methods()).toEqual(['setOngoing']);
    expect(fake.argsOf('setOngoing')[0]).toMatchObject({ chronometer: 'down', baseMs: start + 1500 * SEC });
  });

  it('上一個程序留下的計時通知（待機、手機上沒排著）：收掉', async () => {
    const fake = createFakeAdapter();
    fake.state = { ...emptyState(), countdownShowing: true };
    await mount({ fake });
    expect(fake.methods()).toEqual(['setOngoing']);
    expect(fake.argsOf('setOngoing')).toEqual([null]);
  });

  it('getState 超過 3 秒沒回應：用電腦版的規則（最後一次還活著的時間），不記已判斷，交回網頁響鈴', async () => {
    const start = BASE - 10 * MIN;
    const lastTick = BASE - 4 * MIN;
    const storage = createStorage(runningFocusStorage(start, {
      [NATIVE_RUN_KEY]: JSON.stringify({ runId: 'pomodoro-r3', kind: 'pomodoro:focus', triggerAtMs: start + 1500 * SEC }),
      lastPomodoroTick: String(lastTick),
    }));
    const fake = createFakeAdapter();
    fake.setHang(true);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { h } = await mount({ storage, fake });
    expect(h().result.ready).toBe(false);
    await flush(2999);
    expect(h().result.ready).toBe(false);
    await flush(1);
    expect(h().result).toEqual({ ready: true, systemRings: false });
    expect(h().state.isPaused).toBe(true);
    expect(h().state.timeline.at(-1)).toEqual({ type: 'pause_start', time: iso(lastTick), reason: 'app_closed' });
    expect(JSON.parse(storage.getItem(STOP_NOTICE_KEY)!)).toMatchObject({ cause: 'unknown', atMs: lastTick });
    expect(storage.getItem(NATIVE_VERDICT_KEY)).toBeNull();
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });

  it('等待中打開 App、手機沒在響也沒響過 → 馬上補響（帶 stored 的 runId 和時間到的文字）', async () => {
    const start = BASE - 30 * MIN;
    const storage = createStorage(runningFocusStorage(start, {
      pomodoroTimeline: JSON.stringify([{ type: 'focus_start', time: iso(start) }, { type: 'await_start', next: 'break', time: iso(start + 1500 * SEC) }]),
      pomodoroCycles: '1',
      [NATIVE_RUN_KEY]: JSON.stringify({ runId: 'pomodoro-r4', kind: 'pomodoro:focus', triggerAtMs: start + 1500 * SEC }),
    }));
    const fake = createFakeAdapter();
    fake.state = { ...emptyState(), runs: [{ runId: 'pomodoro-r4', kind: 'pomodoro:focus', scheduledAtMs: start, triggerAtMs: start + 1500 * SEC, lostFate: 'LOST_FORCE_STOP' }] };
    await mount({ storage, fake });
    expect(fake.methods()).toEqual(['ringNow']);
    expect(fake.argsOf('ringNow')[0]).toEqual({ runId: 'pomodoro-r4', title: '專注時間到', text: '完成第 1 輪，回到 LifeSync 按『開始休息』' });
    // 之後 3 秒的檢查不會再補響一次
    await flush(5 * SEC);
    expect(fake.methods()).toEqual(['ringNow']);
  });

  it('等待中打開 App、鈴聲已經在手機上被停掉 → alarmMuted = true（停鈴 + 提醒通知）', async () => {
    const start = BASE - 30 * MIN;
    const storage = createStorage(runningFocusStorage(start, {
      pomodoroTimeline: JSON.stringify([{ type: 'focus_start', time: iso(start) }, { type: 'await_start', next: 'break', time: iso(start + 1500 * SEC) }]),
      pomodoroCycles: '1',
      [NATIVE_RUN_KEY]: JSON.stringify({ runId: 'pomodoro-r5', kind: 'pomodoro:focus', triggerAtMs: start + 1500 * SEC }),
    }));
    const fake = createFakeAdapter();
    fake.state = {
      ...emptyState(),
      runs: [{ runId: 'pomodoro-r5', kind: 'pomodoro:focus', scheduledAtMs: start, triggerAtMs: start + 1500 * SEC, firedAtMs: start + 1500 * SEC, ringStoppedAtMs: start + 1510 * SEC, ringStoppedBy: 'notification_tap' }],
    };
    const { h } = await mount({ storage, fake });
    expect(h().state.alarmMuted).toBe(true);
    expect(fake.methods()).toEqual(['stopRinging', 'setOngoing']);
  });
});

describe('Android：失敗時交回網頁響鈴', () => {
  it('排鬧鐘被拒絕 → systemRings false；下一次叫外掛成功 → 回到 true', async () => {
    const { fake, h } = await mount();
    fake.failing.add('schedule');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await startFocus(h);
    expect(h().result.systemRings).toBe(false);
    fake.failing.delete('schedule');
    await flush(MIN);
    await addEvent(h, { type: 'pause_start' }, { isPaused: true });
    expect(h().result.systemRings).toBe(true);
    errors.mockRestore();
  });

  it('載入外掛失敗 → ready true、systemRings false（電腦版的規則照樣處理關閉期間）', async () => {
    const storage = createStorage(runningFocusStorage(BASE - 10 * MIN, { lastPomodoroTick: String(BASE - 5 * MIN) }));
    const initial = loadPomodoroState(storage, Date.now(), { closeRule: 'native' });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const root = createRoot(fakeContainer());
    roots.push(root);
    act(() => root.render(<Harness initial={initial} deps={{ platform: 'capacitor', storage, loadAdapter: async () => { throw new Error('載不到（測試）'); } }} />));
    await flush();
    expect(handle!.result).toEqual({ ready: true, systemRings: false });
    expect(handle!.state.isPaused).toBe(true);
    errors.mockRestore();
  });
});

describe('Android：時間到 3 秒後手機還沒在響 → 補響', () => {
  const reachAwait = async (fake: FakeAdapter, h: () => Handle, ringing: boolean) => {
    await startFocus(h);
    await flush(25 * MIN);
    // 不準時的鬧鐘：時間到了還排著、沒在響
    fake.state = { ...fake.state, ringing };
    await addEvent(h, { type: 'await_start', next: 'break' }, { cycles: 1 });
  };

  it('不準時的鬧鐘還沒響：3 秒後先拿掉它（免得之後又響），再叫 ringNow', async () => {
    const { fake, storage, h } = await mount();
    await reachAwait(fake, h, false);
    const runId = storedRun(storage).runId;
    await flush(2999);
    expect(fake.methods()).toEqual(['schedule']);
    await flush(1);
    expect(fake.methods()).toEqual(['schedule', 'cancel', 'ringNow']);
    expect(fake.argsOf('cancel')).toEqual([true]);
    expect(fake.argsOf('ringNow')[0]).toEqual({ runId, title: '專注時間到', text: '完成第 1 輪，回到 LifeSync 按『開始休息』' });
    // 紀錄留著（之後查這次鈴聲有沒有被停掉）
    expect(storedRun(storage).runId).toBe(runId);
  });

  it('手機已經在響：不補響', async () => {
    const { fake, h } = await mount();
    await reachAwait(fake, h, true);
    await flush(10 * SEC);
    expect(fake.methods()).toEqual(['schedule']);
  });

  it('3 秒內已經按了「先關掉鈴聲」：不補響', async () => {
    const { fake, h } = await mount();
    await reachAwait(fake, h, false);
    act(() => h().update({ alarmMuted: true }));
    await flush(10 * SEC);
    expect(fake.methods()).toEqual(['schedule', 'stopRinging', 'setOngoing']);
  });
});

describe('Android：回到前景（resume）整個重新對一次', () => {
  it('鬧鐘被弄丟了 → 重排；通知不見了 → 補回通知；都在 → 什麼都不做', async () => {
    const { fake, h } = await mount();
    await startFocus(h);
    await flush(MIN);
    fake.emitResume();
    await flush();
    expect(fake.methods()).toEqual(['schedule']);

    fake.state = { ...fake.state, countdownShowing: false };
    fake.emitResume();
    await flush();
    expect(fake.methods()).toEqual(['schedule', 'setOngoing']);

    fake.state = { ...fake.state, active: undefined, alarmPending: false };
    fake.emitResume();
    await flush();
    expect(fake.methods()).toEqual(['schedule', 'setOngoing', 'schedule']);
    expect((fake.argsOf('schedule')[1] as ScheduleOptions).triggerAtMs).toBe(BASE + 1500 * SEC);
  });

  it('等待中回到前景：鈴聲在背景被停掉了（事件沒收到）→ alarmMuted = true', async () => {
    const { fake, storage, h } = await mount();
    await startFocus(h);
    await flush(25 * MIN);
    const runId = storedRun(storage).runId;
    fake.state = {
      ...fake.state,
      active: undefined,
      runs: fake.state.runs.map((r) => (r.runId === runId ? { ...r, firedAtMs: Date.now(), ringStoppedAtMs: Date.now() + SEC, ringStoppedBy: 'fullscreen_button' } : r)),
    };
    await addEvent(h, { type: 'await_start', next: 'break' }, { cycles: 1 });
    fake.emitResume();
    await flush();
    expect(h().state.alarmMuted).toBe(true);
  });

  it('鬧鐘觸發（alarmFired）也重新對一次，但不補響', async () => {
    const { fake, h } = await mount();
    await startFocus(h);
    fake.state = { ...fake.state, countdownShowing: false };
    fake.emitFired();
    await flush();
    expect(fake.methods()).toEqual(['schedule', 'setOngoing']);
  });
});

describe('Android 測試版：window.__lifesyncPomodoroDebug', () => {
  it('不是測試版：不掛', async () => {
    const target: Record<string, unknown> = {};
    await mount({ debugTarget: target, isTestBuild: async () => false });
    expect(target[POMODORO_DEBUG_GLOBAL]).toBeUndefined();
  });

  it('測試版：plan / stored / native / shorten / forceInexact；拿掉 hook 時一起拿掉', async () => {
    const target: Record<string, unknown> = {};
    const { fake, storage, h } = await mount({ debugTarget: target, isTestBuild: async () => true });
    const debug = target[POMODORO_DEBUG_GLOBAL] as PomodoroDebugHook;
    expect(debug).toBeDefined();
    expect(debug.plan()).toEqual({ kind: 'none' });
    expect(debug.shorten(60)).toBeNull();
    await startFocus(h);
    await flush(5 * MIN);
    expect(debug.plan().kind).toBe('countdown');
    expect(debug.stored()).toEqual(storedRun(storage));
    expect((await debug.native()).active?.kind).toBe('pomodoro:focus');
    let next: number | null = null;
    act(() => {
      next = debug.shorten(60);
    });
    await flush();
    expect(next).toBe(5 * 60 + 60);
    expect(fake.methods()).toEqual(['schedule', 'schedule']);
    expect((fake.argsOf('schedule')[1] as ScheduleOptions).triggerAtMs).toBe(Date.now() + 60 * SEC);
    expect(await debug.forceInexact(true)).toEqual({ debugForceInexact: true });
    expect(fake.argsOf('setDebug')).toEqual([true]);
    act(() => roots.forEach((r) => r.unmount()));
    roots = [];
    expect(target[POMODORO_DEBUG_GLOBAL]).toBeUndefined();
  });
});

describe('App.tsx 的接法（電腦版用的都是預設值）', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');

  it('只有 Android 用 closeRule: native 讀番茄鐘狀態；電腦版照舊不給選項（= lastTick）', () => {
    expect(app).toContain("loadPomodoroState(window.localStorage, Date.now(), detectPlatform() === 'capacitor' ? { closeRule: 'native' } : undefined)");
    expect(app.match(/loadPomodoroState\(/g)).toHaveLength(1);
  });

  it('usePomodoroAutoAdvance 的 systemRings / suspendTimeouts 來自 usePomodoroNativeAlarm（電腦版第一次畫面就是 false / false）', () => {
    expect(app).toContain('systemRings: pomodoroNativeAlarm.systemRings, suspendTimeouts: !pomodoroNativeAlarm.ready');
    expect(app).toMatch(/const pomodoroNativeAlarm = usePomodoroNativeAlarm\(\{/);
    // 電腦版的回傳值上面「電腦版、瀏覽器」那一組測試確認過：第一次畫面就是 { ready: true, systemRings: false }
  });
});
