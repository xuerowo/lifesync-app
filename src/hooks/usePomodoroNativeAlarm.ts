// 手機版專注計時接上 Android 鬧鐘（第 4 階段計畫 P5–P10、P14、§3.1、§3.3、§3.5）。
//
// 電腦版、瀏覽器：什麼都不做，第一次畫面就回傳 { ready: true, systemRings: false }（等於 usePomodoroAutoAdvance 的預設），
// 也從來不載入鬧鐘外掛（轉接層 src/platform/pomodoroNativeAlarm.ts 只在 Android App 裡用 import() 載入）。
//
// Android App：
// 1. 打開 App 時先問手機的鬧鐘紀錄（getState，最多等 3 秒），用 decideStartup 決定「App 沒在跑的那段時間」怎麼算
//    （決定 C：被滑掉、被系統關掉照樣計時；強制停止、重開機才暫停在停下來的那一刻）。判斷完之前 ready 是 false，
//    App 用它讓 usePomodoroAutoAdvance 先不處理「時間到」（suspendTimeouts），免得在判斷前就寫了 await_start。
// 2. 判斷完之後，番茄鐘的狀態一變，就用 planNativeAlarm 算出「手機現在應該排著什麼」，
//    再用 nativeCallsFor 算出要叫外掛做哪幾件事，一件一件照順序做（同時只做一批；做完時如果狀態又變了，直接跳到最新的那個）。
// 3. 手機能響（最近一次叫外掛成功）時 systemRings 是 true，網頁就不自己每 4 秒響一次；任何一次失敗就改回 false（網頁照舊響），
//    下一次成功再改回 true。
// 4. 手機上停掉鈴聲（按停止、滑掉通知、點通知打開 App、響太久自動停）→ 等待中就當成按了「先關掉鈴聲」。
// 5. App 回到前景時整個重新對一次（getState）：鬧鐘被弄丟了就重排、通知列的計時通知不見了就補（App 更新後會被清掉）、
//    沒在計時卻留著通知就收掉、等待中手機沒在響就補響。
// 6. 時間到、等待中，3 秒後手機還沒在響（例如不準時的鬧鐘）就叫它馬上響（ringNow）。
// 7. 測試版另外掛 window.__lifesyncPomodoroDebug，讓自動測試看計畫、縮短倒數、假裝沒有準時鬧鐘。
//
// 鬧鐘只有一個位子，設定頁的「鬧鐘小測試」也用它：只要排著的不是專注計時排的（kind 不是 pomodoro: 開頭），就絕不取消。

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { detectPlatform } from '../platform/detect.ts';
import type { PlatformKind } from '../platform/detect.ts';
import type { PomodoroNativeAlarmAdapter } from '../platform/pomodoroNativeAlarm.ts';
import type { AlarmRun, PomodoroAlarmState } from '../platform/pomodoroAlarmPlugin.ts';
import { awaitingOf, lastTickMsOf, pomodoroClock } from '../domain/pomodoroClock.ts';
import type { LoadedPomodoroState } from '../domain/pomodoroClock.ts';
import { decideStartup, isOurNativeRun, nativeCallsFor, planNativeAlarm, storedRunAfterSchedule } from '../domain/pomodoroNative.ts';
import type { NativeCall, NativePlan, OngoingSpec, StoredNativeRun } from '../domain/pomodoroNative.ts';
import type { PomodoroSettings, PomodoroStatus } from '../domain/pomodoro.ts';
import type { PomodoroEvent } from '../types/data.ts';

/** localStorage：最近一次排成功的鬧鐘（取消時清掉） */
export const NATIVE_RUN_KEY = 'pomodoroNativeRun';
/** localStorage：已經判斷過的那一次鬧鐘（同一個停止時間不會用兩次） */
export const NATIVE_VERDICT_KEY = 'pomodoroNativeVerdictRunId';
/** localStorage：因為 App 被停掉而自動暫停的原因（番茄鐘畫面的說明用） */
export const STOP_NOTICE_KEY = 'pomodoroStopNotice';
/** 測試版掛在 window 上的除錯工具名稱 */
export const POMODORO_DEBUG_GLOBAL = '__lifesyncPomodoroDebug';

/** 問手機的鬧鐘狀態最多等幾毫秒（超過就當成問不到） */
export const NATIVE_STATE_TIMEOUT_MS = 3000;
/** 時間到之後等幾毫秒，手機還沒在響就叫它馬上響 */
export const RING_CHECK_DELAY_MS = 3000;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** usePomodoroNativeAlarm 的參數：App 的番茄鐘狀態與 setState */
export interface PomodoroNativeAlarmOptions {
  status: PomodoroStatus;
  timeline: PomodoroEvent[];
  phaseLength: number | null;
  isPaused: boolean;
  showSummary: boolean;
  showSettlement: boolean;
  alarmMuted: boolean;
  cycles: number;
  settings: PomodoroSettings;
  /** 這一輪開始的時間（App 的 ref；只在處理時讀，不在畫面上讀） */
  sessionStartTimeRef: { readonly current: string | null };
  /** 打開 App 時讀出來的狀態（Android 上用 closeRule: 'native' 讀，還沒處理 App 沒在跑的那段時間） */
  initialState: LoadedPomodoroState;
  setTimeline: Dispatch<SetStateAction<PomodoroEvent[]>>;
  setIsPaused: Dispatch<SetStateAction<boolean>>;
  setAlarmMuted: Dispatch<SetStateAction<boolean>>;
  setPhaseLength: Dispatch<SetStateAction<number | null>>;
}

/** 測試用：換掉環境判斷、外掛、localStorage（只在第一次畫面時讀） */
export interface PomodoroNativeAlarmDeps {
  platform?: PlatformKind;
  loadAdapter?: () => Promise<PomodoroNativeAlarmAdapter>;
  storage?: StorageLike;
  isTestBuild?: () => Promise<boolean>;
  /** 除錯工具掛在哪裡（預設 window） */
  debugTarget?: Record<string, unknown>;
}

export interface PomodoroNativeAlarm {
  /** 打開 App 時的判斷做完了（電腦版一律 true）；false 時先不要處理「時間到」 */
  ready: boolean;
  /** 手機會自己響鈴（電腦版一律 false）；true 時網頁不必每 4 秒響一次 */
  systemRings: boolean;
}

/** 測試版的除錯工具（scripts/pomodoro-e2e.ts 經過 CDP 用） */
export interface PomodoroDebugHook {
  /** 現在的番茄鐘狀態算出來的計畫 */
  plan(): NativePlan;
  /** localStorage 的 pomodoroNativeRun */
  stored(): StoredNativeRun | null;
  /** 外掛的 getState() */
  native(): Promise<PomodoroAlarmState>;
  /** 讓目前的專注／休息再過 seconds 秒就時間到；回傳新的倒數長度（不在倒數時是 null） */
  shorten(seconds: number): number | null;
  /** 假裝沒有準時鬧鐘權限（測試版才有） */
  forceInexact(on: boolean): Promise<{ debugForceInexact: boolean }>;
}

// ---------------------------------------------------------------------------
// localStorage
// ---------------------------------------------------------------------------

const safeGet = (storage: StorageLike, key: string): string | null => {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
};

const safeSet = (storage: StorageLike, key: string, value: string | null) => {
  try {
    if (value == null) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch (e) {
    console.error(`[pomodoroNativeAlarm] 存不了 ${key}:`, e);
  }
};

/** 讀 pomodoroNativeRun；看不懂就當成沒有 */
const readStoredRun = (storage: StorageLike): StoredNativeRun | null => {
  const text = safeGet(storage, NATIVE_RUN_KEY);
  if (!text) return null;
  try {
    const v = JSON.parse(text) as Partial<StoredNativeRun> | null;
    if (!v || typeof v.runId !== 'string' || typeof v.kind !== 'string' || typeof v.triggerAtMs !== 'number') return null;
    return {
      runId: v.runId,
      kind: v.kind,
      triggerAtMs: v.triggerAtMs,
      ...(typeof v.stateKey === 'string' ? { stateKey: v.stateKey } : {}),
      ...(typeof v.exact === 'boolean' ? { exact: v.exact } : {}),
    };
  } catch {
    return null;
  }
};

/** 手機上排著的那一筆，換成 pomodoroNativeRun 的樣子 */
const storedFromRun = (run: AlarmRun): StoredNativeRun => ({
  runId: run.runId,
  kind: run.kind ?? '',
  triggerAtMs: run.triggerAtMs,
  ...(run.stateKey != null ? { stateKey: run.stateKey } : {}),
  exact: run.exact !== false,
});

// ---------------------------------------------------------------------------
// 和外掛對齊的那一套（不碰 React；hook 在 Android 上建一份）
// ---------------------------------------------------------------------------

type Inputs = Omit<PomodoroNativeAlarmOptions, 'initialState' | 'setTimeline' | 'setIsPaused' | 'setAlarmMuted' | 'setPhaseLength'>;

const planOf = (inputs: Inputs, nowMs: number): NativePlan =>
  planNativeAlarm({
    status: inputs.status,
    timeline: inputs.timeline,
    phaseLength: inputs.phaseLength,
    isPaused: inputs.isPaused,
    showSummary: inputs.showSummary,
    showSettlement: inputs.showSettlement,
    alarmMuted: inputs.alarmMuted,
    cycles: inputs.cycles,
    settings: inputs.settings,
    sessionStartTime: inputs.sessionStartTimeRef.current,
    nowMs,
  });

const ongoingOf = (plan: NativePlan): OngoingSpec | null =>
  plan.kind === 'countdown' || plan.kind === 'flowGuard' || plan.kind === 'paused' || plan.kind === 'awaitingMuted' ? plan.ongoing : null;

/** 這幾種計畫還要用到上一次排的鬧鐘紀錄（時間到了要查有沒有響、有沒有被停掉），不清掉 pomodoroNativeRun */
const KEEPS_RECORD: ReadonlySet<NativePlan['kind']> = new Set<NativePlan['kind']>(['due', 'awaiting', 'awaitingMuted']);

interface ControllerEnv {
  adapter: PomodoroNativeAlarmAdapter | null;
  storage: StorageLike;
  getInputs: () => Inputs;
  initialState: LoadedPomodoroState;
  startupReads: StartupReads;
  setTimeline: Dispatch<SetStateAction<PomodoroEvent[]>>;
  setIsPaused: Dispatch<SetStateAction<boolean>>;
  setAlarmMuted: Dispatch<SetStateAction<boolean>>;
  setReady: (ready: boolean) => void;
  setSystemRings: (ok: boolean) => void;
}

interface StartupReads {
  stored: StoredNativeRun | null;
  consumedRunId: string | null;
  lastPomodoroTick: number | null;
}

type CallResult<T> = { ok: true; value: T } | { ok: false };
type StepResult = 'ok' | 'failed' | 'skipped';

const withTimeout = <T,>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const id = setTimeout(() => reject(new Error(`超過 ${ms} 毫秒沒有回應`)), ms);
    promise.then(
      (v) => {
        clearTimeout(id);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });

const createController = (env: ControllerEnv) => {
  const { adapter, storage, getInputs } = env;
  let disposed = false;
  /** 上一次真的照著做完的計畫（剛打開 App 是 null） */
  let applied: NativePlan | null = null;
  /** 這一次「時間到」已經檢查過有沒有在響（await_start 的時間） */
  let checkedAwaitSince: string | null = null;
  let chain: Promise<void> = Promise.resolve();
  let reconcileQueued = false;
  let syncQueued: { checkAwaiting: boolean } | null = null;

  const writeStored = (run: StoredNativeRun | null) => safeSet(storage, NATIVE_RUN_KEY, run ? JSON.stringify(run) : null);

  /** 一件一件照順序做 */
  const enqueue = (job: () => Promise<void>) => {
    chain = chain
      .then(() => (disposed ? undefined : job()))
      .catch((e: unknown) => console.error('[pomodoroNativeAlarm] 處理鬧鐘時出錯:', e));
    return chain;
  };

  /** 叫外掛；失敗就讓網頁自己響（systemRings = false），成功就交回給手機 */
  const call = async <T,>(label: string, fn: (a: PomodoroNativeAlarmAdapter) => Promise<T>): Promise<CallResult<T>> => {
    if (!adapter) {
      env.setSystemRings(false);
      return { ok: false };
    }
    try {
      const value = await fn(adapter);
      if (!disposed) env.setSystemRings(true);
      return { ok: true, value };
    } catch (e) {
      console.error(`[pomodoroNativeAlarm] ${label} 失敗:`, e);
      if (!disposed) env.setSystemRings(false);
      return { ok: false };
    }
  };

  const getState = () => call('getState', (a) => withTimeout(a.getState(), NATIVE_STATE_TIMEOUT_MS));

  const runCall = async (c: NativeCall): Promise<StepResult> => {
    switch (c.method) {
      case 'schedule': {
        // 計畫是剛才算的；這中間時間已經到了就不排（外掛會拒絕過去的時間，誤切回網頁響鈴），等網頁寫 await_start
        if (c.options.mode === 'ring' && c.options.triggerAtMs <= Date.now()) return 'skipped';
        const options = { ...c.options, runId: `pomodoro-${crypto.randomUUID()}` };
        const r = await call('schedule', (a) => a.schedule(options));
        if (!r.ok) return 'failed';
        writeStored(storedRunAfterSchedule(c.options, r.value));
        return 'ok';
      }
      case 'cancel': {
        // 鬧鐘只有一個位子：排著的是「鬧鐘小測試」的就不取消
        const st = await getState();
        if (!st.ok) return 'failed';
        if (st.value.active && !isOurNativeRun(st.value.active)) {
          writeStored(null);
          return 'ok';
        }
        const r = await call('cancel', (a) => a.cancel(c.keepOngoing));
        if (!r.ok) return 'failed';
        writeStored(null);
        return 'ok';
      }
      case 'setOngoing':
        return (await call('setOngoing', (a) => a.setOngoing(c.spec))).ok ? 'ok' : 'failed';
      case 'stopRinging':
        return (await call('stopRinging', (a) => a.stopRinging())).ok ? 'ok' : 'failed';
    }
  };

  const runCalls = async (calls: readonly NativeCall[]): Promise<StepResult> => {
    for (const c of calls) {
      if (disposed) return 'failed';
      const r = await runCall(c);
      if (r !== 'ok') return r;
    }
    return 'ok';
  };

  /** 狀態變了：照最新的狀態算計畫，做該做的事 */
  const reconcile = async () => {
    const plan = planOf(getInputs(), Date.now());
    const result = await runCalls(nativeCallsFor({ plan: applied, stored: readStoredRun(storage) }, plan));
    if (result === 'ok') applied = plan;
  };

  /**
   * 時間到、等待中：手機上的鈴聲已經被停掉 → 當成「先關掉鈴聲」；手機沒在響 → 叫它馬上響。
   * 鬧鐘還排著（不準時的鬧鐘還沒到）時先取消它，免得之後又響一次。
   */
  const awaitCheck = async (known: PomodoroAlarmState | null, inputs: Inputs) => {
    const plan = planOf(inputs, Date.now());
    if (plan.kind !== 'awaiting') return;
    // 這一次時間到已經檢查過（之後 3 秒的那次檢查就不用再做）
    checkedAwaitSince = awaitingOf(inputs.timeline)?.since ?? checkedAwaitSince;
    let native = known;
    if (!native) {
      const r = await getState();
      if (!r.ok || disposed) return;
      native = r.value;
    }
    const stored = readStoredRun(storage);
    const run = stored ? native.runs.find((r) => r?.runId === stored.runId) : undefined;
    // 響鈴的程式自己死掉（process_died）不是使用者按停，當成沒響過
    if (run?.ringStoppedAtMs != null && run.ringStoppedBy !== 'process_died') {
      env.setAlarmMuted(true);
      return;
    }
    if (native.ringing) return;
    if (stored && native.active?.runId === stored.runId) {
      // 只是把還沒響的鬧鐘拿掉；pomodoroNativeRun 留著，之後還要用它查這一次的鈴聲有沒有被停掉
      if (!(await call('cancel', (a) => a.cancel(true))).ok) return;
    }
    if (disposed) return;
    await call('ringNow', (a) => a.ringNow({ ...(stored ? { runId: stored.runId } : {}), title: plan.ringTitle, text: plan.ringText }));
  };

  /**
   * 整個重新對一次（打開 App、回到前景、鬧鐘觸發時）：以手機上真的排著的為準，
   * 鬧鐘被弄丟就重排，通知列的計時通知該有沒有就補上或收掉。
   */
  const fullSync = async ({ native: known, inputs: given, checkAwaiting }: {
    native?: PomodoroAlarmState;
    inputs?: Inputs;
    checkAwaiting: boolean;
  }) => {
    let native = known ?? null;
    if (!native) {
      const r = await getState();
      if (!r.ok || disposed) return;
      native = r.value;
    }
    const inputs = given ?? getInputs();
    const plan = planOf(inputs, Date.now());
    const active = native.active ?? null;
    const ourActive = active && isOurNativeRun(active) ? active : null;
    let stored = readStoredRun(storage);
    if (ourActive) {
      // 手機上排著專注計時的鬧鐘，但記錄不是它（例如紀錄被清掉）：照手機上的記
      if (stored?.runId !== ourActive.runId) {
        stored = storedFromRun(ourActive);
        writeStored(stored);
      }
    } else if (stored && !KEEPS_RECORD.has(plan.kind)) {
      // 記著的鬧鐘已經不在手機上了（響過、被取消、被清掉）
      stored = null;
      writeStored(null);
    }
    const calls = nativeCallsFor({ plan: applied, stored: ourActive ? stored : null }, plan);
    const touchesOngoing = calls.some((c) => c.method === 'schedule' || c.method === 'setOngoing' || (c.method === 'cancel' && !c.keepOngoing));
    if (!touchesOngoing) {
      const spec = ongoingOf(plan);
      if (spec) {
        // App 更新後鬧鐘還在，但通知列的計時通知會被清掉：補回來
        if (!native.countdownShowing) calls.push({ method: 'setOngoing', spec });
      } else if (plan.kind !== 'due' && native.countdownShowing && !(active && !isOurNativeRun(active))) {
        // 沒在計時卻還留著上一次的計時通知（例如上一個程序留下的）：收掉；「鬧鐘小測試」的不動
        calls.push({ method: 'setOngoing', spec: null });
      }
    }
    if ((await runCalls(calls)) === 'ok') applied = plan;
    if (checkAwaiting && !disposed) await awaitCheck(native, inputs);
  };

  /** 打開 App：問手機、決定 App 沒在跑的那段時間怎麼算、對齊一次，之後 ready */
  const startup = async () => {
    const { stored, consumedRunId, lastPomodoroTick } = env.startupReads;
    const r = adapter ? await getState() : null;
    if (!adapter) env.setSystemRings(false);
    if (disposed) return;
    const native = r?.ok ? r.value : null;
    const loaded = env.initialState;
    const decision = decideStartup({ loaded, stored, consumedRunId, native, lastPomodoroTick, nowMs: Date.now() });
    let inputs = getInputs();
    // 判斷的這段時間裡使用者已經按了按鈕（時間軸換了），就不再套用判斷的結果
    if (decision.state !== loaded && inputs.timeline === loaded.timeline) {
      env.setTimeline(decision.state.timeline);
      env.setIsPaused(decision.state.isPaused);
      env.setAlarmMuted(decision.state.alarmMuted);
      inputs = { ...inputs, timeline: decision.state.timeline, isPaused: decision.state.isPaused, alarmMuted: decision.state.alarmMuted };
    }
    if (decision.stopNotice) safeSet(storage, STOP_NOTICE_KEY, JSON.stringify(decision.stopNotice));
    if (decision.verdictRunId != null) safeSet(storage, NATIVE_VERDICT_KEY, decision.verdictRunId);
    // 打開時已經在等待：下面就處理完，不必再等 3 秒檢查一次
    const since = awaitingOf(inputs.timeline)?.since;
    if (since) checkedAwaitSince = since;
    if (native) {
      await fullSync({ native, inputs, checkAwaiting: false });
      if (decision.verdict === 'ringNow' && !disposed) await awaitCheck(native, inputs);
    }
    if (!disposed) env.setReady(true);
  };

  return {
    startup: () => enqueue(startup),
    requestReconcile: () => {
      if (reconcileQueued) return;
      reconcileQueued = true;
      void enqueue(async () => {
        reconcileQueued = false;
        await reconcile();
      });
    },
    requestSync: (checkAwaiting: boolean) => {
      if (syncQueued) {
        syncQueued.checkAwaiting ||= checkAwaiting;
        return;
      }
      const job = { checkAwaiting };
      syncQueued = job;
      void enqueue(async () => {
        syncQueued = null;
        await fullSync({ checkAwaiting: job.checkAwaiting });
      });
    },
    /** 時間到之後 3 秒：同一次時間到只檢查一次 */
    requestAwaitCheck: (since: string) => {
      void enqueue(async () => {
        if (checkedAwaitSince === since) return;
        const inputs = getInputs();
        if (awaitingOf(inputs.timeline)?.since !== since) return;
        checkedAwaitSince = since;
        await awaitCheck(null, inputs);
      });
    },
    /** 手機上的鈴聲停了 */
    onRingingStopped: (by: string) => {
      // App 自己停的（按開始休息、取消…）和程式死掉的不算
      if (by === 'app' || by === 'process_died') return;
      if (planOf(getInputs(), Date.now()).kind === 'awaiting') env.setAlarmMuted(true);
    },
    currentPlan: () => planOf(getInputs(), Date.now()),
    stored: () => readStoredRun(storage),
    dispose: () => {
      disposed = true;
    },
  };
};

type Controller = ReturnType<typeof createController>;

// ---------------------------------------------------------------------------
// hook
// ---------------------------------------------------------------------------

const DESKTOP_RESULT: PomodoroNativeAlarm = { ready: true, systemRings: false };

/** 讀不到 localStorage 時（不應該發生）：什麼都沒有、什麼都不記 */
const NO_STORAGE: StorageLike = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const defaultStorage = (): StorageLike | null => {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
};

/** 手機版專注計時和 Android 鬧鐘的接線（見檔案開頭）；電腦版什麼都不做 */
export const usePomodoroNativeAlarm = (options: PomodoroNativeAlarmOptions, deps: PomodoroNativeAlarmDeps = {}): PomodoroNativeAlarm => {
  const [env] = useState(() => {
    const platform = deps.platform ?? detectPlatform();
    const native = platform === 'capacitor';
    const storage = native ? (deps.storage ?? defaultStorage() ?? NO_STORAGE) : NO_STORAGE;
    // 打開 App 時的紀錄要在任何 effect 之前讀：App 一掛上就會把 lastPomodoroTick 改成現在
    const startupReads: StartupReads = native
      ? {
        stored: readStoredRun(storage),
        consumedRunId: safeGet(storage, NATIVE_VERDICT_KEY),
        lastPomodoroTick: lastTickMsOf(safeGet(storage, 'lastPomodoroTick')),
      }
      : { stored: null, consumedRunId: null, lastPomodoroTick: null };
    return {
      native,
      storage,
      startupReads,
      loadAdapter: deps.loadAdapter ?? (() => import('../platform/pomodoroNativeAlarm.ts').then((m) => m.getPomodoroNativeAlarm())),
      isTestBuild: deps.isTestBuild ?? (() => import('../platform/buildInfo.ts').then((m) => m.isTestBuild())),
      debugTarget: deps.debugTarget ?? (typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : undefined),
    };
  });
  const [ready, setReady] = useState(!env.native);
  // 手機版一開始先假設手機會響（等待中打開 App 時網頁不要跟著響）；叫外掛失敗才改回網頁響
  const [systemRings, setSystemRings] = useState(env.native);
  const latestRef = useRef(options);
  const controllerRef = useRef<Controller | null>(null);

  useLayoutEffect(() => {
    latestRef.current = options;
  });

  const { status, timeline, phaseLength, isPaused, showSummary, showSettlement, alarmMuted, cycles, settings } = options;

  // 掛上時：載入外掛、接事件、做打開 App 的判斷；測試版掛除錯工具
  useEffect(() => {
    if (!env.native) return undefined;
    const { storage, startupReads } = env;
    let disposed = false;
    let controller: Controller | null = null;
    const unsubs: (() => void)[] = [];
    let debugInstalled: PomodoroDebugHook | null = null;

    void (async () => {
      let adapter: PomodoroNativeAlarmAdapter | null = null;
      try {
        adapter = await env.loadAdapter();
      } catch (e) {
        console.error('[pomodoroNativeAlarm] 載入不了鬧鐘外掛:', e);
      }
      if (disposed) return;
      const { initialState, setTimeline, setIsPaused, setAlarmMuted, setPhaseLength } = latestRef.current;
      const c = createController({
        adapter,
        storage,
        getInputs: () => latestRef.current,
        initialState,
        startupReads,
        setTimeline,
        setIsPaused,
        setAlarmMuted,
        setReady,
        setSystemRings,
      });
      controller = c;
      controllerRef.current = c;
      if (adapter) {
        const a = adapter;
        unsubs.push(a.onRingingStopped((e) => c.onRingingStopped(e.by)));
        unsubs.push(a.onResume(() => c.requestSync(true)));
        unsubs.push(a.onAlarmFired(() => c.requestSync(false)));
        void env.isTestBuild().then(
          (isTest) => {
            if (!isTest || disposed || !env.debugTarget) return;
            const hook: PomodoroDebugHook = {
              plan: () => c.currentPlan(),
              stored: () => c.stored(),
              native: () => a.getState(),
              shorten: (seconds) => {
                const inp = latestRef.current;
                if ((inp.status !== 'focus' && inp.status !== 'break') || inp.phaseLength == null) return null;
                const clock = pomodoroClock({ timeline: inp.timeline, phaseLength: inp.phaseLength, nowMs: Date.now() });
                // 倒數長度維持整數秒（和平常一樣）；實際會在 seconds 到 seconds + 1 秒後時間到
                const next = Math.ceil(clock.phaseElapsed) + seconds;
                setPhaseLength(next);
                return next;
              },
              forceInexact: (on) => a.setDebug(on),
            };
            env.debugTarget[POMODORO_DEBUG_GLOBAL] = hook;
            debugInstalled = hook;
          },
          () => {},
        );
      }
      await c.startup();
    })();

    return () => {
      disposed = true;
      controller?.dispose();
      if (controllerRef.current === controller) controllerRef.current = null;
      unsubs.forEach((u) => u());
      if (debugInstalled && env.debugTarget?.[POMODORO_DEBUG_GLOBAL] === debugInstalled) delete env.debugTarget[POMODORO_DEBUG_GLOBAL];
    };
  }, [env]);

  // 番茄鐘的狀態變了：重新對齊（判斷完之前先不動）
  useEffect(() => {
    if (!env.native || !ready) return;
    controllerRef.current?.requestReconcile();
  }, [env, ready, status, timeline, phaseLength, isPaused, showSummary, showSettlement, alarmMuted, cycles, settings]);

  // 時間到、等待中（還沒關鈴聲）：3 秒後手機還沒在響就叫它馬上響
  const awaitingSince = env.native && ready && status !== 'idle' && !showSummary && !showSettlement && !alarmMuted
    ? awaitingOf(timeline)?.since ?? null
    : null;
  useEffect(() => {
    if (awaitingSince == null) return undefined;
    const sinceMs = Date.parse(awaitingSince);
    const delay = Number.isFinite(sinceMs) ? Math.max(0, sinceMs + RING_CHECK_DELAY_MS - Date.now()) : RING_CHECK_DELAY_MS;
    const id = setTimeout(() => controllerRef.current?.requestAwaitCheck(awaitingSince), delay);
    return () => clearTimeout(id);
  }, [awaitingSince]);

  if (!env.native) return DESKTOP_RESULT;
  return { ready, systemRings };
};
