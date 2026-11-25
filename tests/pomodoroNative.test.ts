import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  DESKTOP_STOP_NOTICE,
  FAR_FUTURE_MS,
  FLOW_CAP_TEXT,
  applyAppStopPause,
  countdownTriggerAtMs,
  decideStartup,
  isOurNativeRun,
  nativeCallsFor,
  nativePlanNeedsCall,
  planNativeAlarm,
  pomodoroAlarmTexts,
  pomodoroPhaseTitle,
  stopCauseOf,
  stopNoticeOffersSetup,
  stopNoticeText,
  storedRunAfterSchedule,
} from '../src/domain/pomodoroNative.ts'
import type { NativePlan, NativePlanInput, NativeRunInfo, NativeStateInfo, StartupInput, StoredNativeRun } from '../src/domain/pomodoroNative.ts'
import { insertChronologically, lastEventMs, lastTickMsOf, loadPomodoroState, planPhaseEnd, pomodoroClock } from '../src/domain/pomodoroClock.ts'
import type { LoadedPomodoroState } from '../src/domain/pomodoroClock.ts'
import { shouldHandleTimeout } from '../src/domain/pomodoro.ts'
import type { PomodoroEvent, PomodoroEventType } from '../src/types/data.ts'
import { pomodoroStorageCases, seededRandom, storageOf } from './pomodoroStorageCases.ts'

const BASE = Date.UTC(2026, 10, 25, 6, 0, 0)
const SEC = 1000
const MIN = 60 * SEC
const ms = (minute: number) => BASE + minute * MIN
const at = (minute: number) => new Date(ms(minute)).toISOString()
type EventSpec = [type: PomodoroEventType, minute: number, extra?: Partial<PomodoroEvent>]
const tl = (...events: EventSpec[]): PomodoroEvent[] => events.map(([type, minute, extra]) => ({ type, time: at(minute), ...extra }))
const settings = { focus: 25, break: 5, longBreakEnabled: true, longBreakMinutes: 20, longBreakEvery: 4 }
const hhmm = (t: number) => {
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const input = (extra: Partial<NativePlanInput> = {}): NativePlanInput => ({
  status: 'focus',
  timeline: tl(['focus_start', 0]),
  phaseLength: 1500,
  isPaused: false,
  showSummary: false,
  showSettlement: false,
  alarmMuted: false,
  cycles: 0,
  settings,
  sessionStartTime: at(0),
  nowMs: ms(10),
  ...extra,
})

describe('planNativeAlarm：番茄鐘的狀態 → 手機應該排著什麼（§3.1 每一列）', () => {
  it('待機、總結、結算畫面：none', () => {
    expect(planNativeAlarm(input({ status: 'idle', timeline: [], phaseLength: null }))).toEqual({ kind: 'none' })
    expect(planNativeAlarm(input({ showSummary: true }))).toEqual({ kind: 'none' })
    expect(planNativeAlarm(input({ showSettlement: true }))).toEqual({ kind: 'none' })
  })

  it('專注倒數中：countdown，在倒數歸零那一刻響，通知寫第幾輪和預計幾點響', () => {
    const plan = planNativeAlarm(input({ cycles: 2 }))
    expect(plan).toEqual({
      kind: 'countdown',
      phase: 'focus',
      runKind: 'pomodoro:focus',
      triggerAtMs: ms(25),
      stateKey: `${at(0)}|${at(0)}|countdown`,
      alarmTitle: '專注時間到',
      alarmText: '完成第 3 輪，回到 LifeSync 按『開始休息』',
      ongoing: { title: '專注中（第 3 輪）', text: `預計 ${hhmm(ms(25))} 響鈴`, chronometer: 'down', baseMs: ms(25) },
    })
  })

  it('完成這一輪之後是長休息：鈴聲寫『開始長休息』', () => {
    const plan = planNativeAlarm(input({ cycles: 3 }))
    expect(plan.kind === 'countdown' && plan.alarmText).toBe('完成第 4 輪，回到 LifeSync 按『開始長休息』')
  })

  it('休息倒數中：countdown（break），長休息的標題是「長休息中」', () => {
    const timeline = tl(['focus_start', 0], ['await_start', 25, { next: 'break' }], ['break_start', 27])
    const plan = planNativeAlarm(input({ status: 'break', timeline, phaseLength: 300, cycles: 1, nowMs: ms(28) }))
    expect(plan).toMatchObject({
      kind: 'countdown', phase: 'break', runKind: 'pomodoro:break', triggerAtMs: ms(32),
      stateKey: `${at(0)}|${at(27)}|countdown`,
      alarmTitle: '休息時間到', alarmText: '準備好就回到 LifeSync 按『開始專注』',
      ongoing: { title: '休息中' },
    })
    const long = planNativeAlarm(input({ status: 'break', timeline, phaseLength: 1200, cycles: 4, nowMs: ms(28) }))
    expect(long).toMatchObject({ kind: 'countdown', triggerAtMs: ms(47), ongoing: { title: '長休息中' } })
  })

  it('心流中：flowGuard，在總專注剛好滿 300 分鐘那一刻；通知從這個心流開始往上數', () => {
    const timeline = tl(['focus_start', 0], ['flow_start', 25])
    const plan = planNativeAlarm(input({ status: 'flow', timeline, phaseLength: null, nowMs: ms(40) }))
    expect(plan).toEqual({
      kind: 'flowGuard',
      runKind: 'pomodoro:flowGuard',
      guardAtMs: ms(300),
      stateKey: `${at(0)}|${at(25)}|flowGuard`,
      ongoing: { title: '心流中', text: '心流不倒數，不會響鈴', chronometer: 'up', baseMs: ms(25) },
    })
  })

  it('心流中暫停過：保護鬧鐘往後延暫停的時間，往上數的起點也扣掉暫停', () => {
    const timeline = tl(['focus_start', 0], ['flow_start', 25], ['pause_start', 30], ['pause_end', 40])
    const plan = planNativeAlarm(input({ status: 'flow', timeline, phaseLength: null, nowMs: ms(50) }))
    expect(plan).toMatchObject({ kind: 'flowGuard', guardAtMs: ms(310), ongoing: { baseMs: ms(35) } })
  })

  it('心流已經滿 300 分鐘：保護鬧鐘排在 300 分鐘後，通知寫已滿上限', () => {
    const timeline = tl(['focus_start', 0], ['flow_start', 25])
    const plan = planNativeAlarm(input({ status: 'flow', timeline, phaseLength: null, nowMs: ms(320) }))
    expect(plan).toMatchObject({ kind: 'flowGuard', guardAtMs: ms(620), ongoing: { text: FLOW_CAP_TEXT } })
  })

  it('暫停中：paused，通知是不動的「已暫停・剩 12:34」', () => {
    const timeline = [...tl(['focus_start', 0]), { type: 'pause_start' as const, time: new Date(ms(12) + 26 * SEC).toISOString() }]
    const plan = planNativeAlarm(input({ timeline, isPaused: true, nowMs: ms(60) }))
    expect(plan).toEqual({
      kind: 'paused', phase: 'focus', remainingSec: 754,
      ongoing: { title: '專注中（第 1 輪）', text: '已暫停・剩 12:34' },
    })
  })

  it('心流暫停中：沒有剩餘時間，寫已經進行多久', () => {
    const timeline = tl(['focus_start', 0], ['flow_start', 25], ['pause_start', 90])
    const plan = planNativeAlarm(input({ status: 'flow', timeline, phaseLength: null, isPaused: true, nowMs: ms(100) }))
    expect(plan).toEqual({ kind: 'paused', phase: 'flow', remainingSec: null, ongoing: { title: '心流中', text: '已暫停・已進行 1:05:00' } })
  })

  it('時間到、還沒關鈴聲：awaiting（手機正在響），帶著補響用的文字', () => {
    const timeline = tl(['focus_start', 0], ['await_start', 25, { next: 'break' }])
    expect(planNativeAlarm(input({ timeline, cycles: 1, nowMs: ms(26) }))).toEqual({
      kind: 'awaiting', next: 'break', ringTitle: '專注時間到', ringText: '完成第 1 輪，回到 LifeSync 按『開始休息』',
    })
  })

  it('時間到、鈴聲已關：awaitingMuted，通知提醒回 App 按按鈕', () => {
    const timeline = tl(['focus_start', 0], ['await_start', 25, { next: 'break' }])
    expect(planNativeAlarm(input({ timeline, cycles: 1, alarmMuted: true, nowMs: ms(26) }))).toEqual({
      kind: 'awaitingMuted', next: 'break', ongoing: { title: '專注時間到', text: '時間到，回到 LifeSync 按『開始休息』' },
    })
    const afterBreak = tl(['focus_start', 0], ['await_start', 25, { next: 'break' }], ['break_start', 26], ['await_start', 31, { next: 'focus' }])
    expect(planNativeAlarm(input({ status: 'break', timeline: afterBreak, phaseLength: 300, cycles: 1, alarmMuted: true, nowMs: ms(40) }))).toEqual({
      kind: 'awaitingMuted', next: 'focus', ongoing: { title: '休息時間到', text: '時間到，回到 LifeSync 按『開始專注』' },
    })
  })

  it('倒數已經歸零、網頁還沒寫 await_start：due（先什麼都不排，避免排一個過去的時間）', () => {
    expect(planNativeAlarm(input({ nowMs: ms(25) }))).toEqual({ kind: 'due', phase: 'focus', triggerAtMs: ms(25) })
    expect(planNativeAlarm(input({ nowMs: ms(90) }))).toEqual({ kind: 'due', phase: 'focus', triggerAtMs: ms(25) })
  })

  it('存檔壞掉、沒有倒數長度：none', () => {
    expect(planNativeAlarm(input({ phaseLength: null }))).toEqual({ kind: 'none' })
  })
})

describe('planNativeAlarm：響鈴時間不隨「現在」變動', () => {
  it('同一個階段，現在是幾點都一樣；完成任務（task_complete）不會改', () => {
    const plans = [0, 1, 7.5, 13, 24.99].map(m => planNativeAlarm(input({ nowMs: ms(m) })))
    for (const p of plans) expect(p).toEqual(plans[0])
    const withTask = planNativeAlarm(input({ timeline: tl(['focus_start', 0], ['task_complete', 5, { taskId: 'a', recordId: 'r', rewardTickets: 1 }]), nowMs: ms(10) }))
    expect(withTask).toEqual(plans[0])
  })

  it('暫停再繼續：響鈴時間往後延暫停的長度，stateKey 不變', () => {
    const plan = planNativeAlarm(input({ timeline: tl(['focus_start', 0], ['pause_start', 5], ['pause_end', 12]), nowMs: ms(13) }))
    expect(plan).toMatchObject({ kind: 'countdown', triggerAtMs: ms(32), stateKey: `${at(0)}|${at(0)}|countdown` })
  })

  it('亂數產生的時間軸：響鈴的那一毫秒 = 網頁 handleTimeout 寫 await_start 的那一毫秒', () => {
    const rand = seededRandom(4242)
    const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1))
    let checked = 0
    for (let n = 0; n < 300; n++) {
      // 前面可能有幾個已經結束的階段，最後是正在倒數的專注或休息
      const status = rand() < 0.5 ? 'focus' : 'break'
      const phaseLength = rand() < 0.2 ? int(1, 5400) + int(0, 999) / 1000 : int(1, 90) * 60
      let t = BASE + int(0, 1e6)
      const timeline: PomodoroEvent[] = []
      if (rand() < 0.5) {
        timeline.push({ type: 'focus_start', time: new Date(t).toISOString() })
        t += int(1, 3000) * SEC
        timeline.push({ type: 'await_start', time: new Date(t).toISOString(), next: 'break' })
        t += int(0, 600) * SEC + int(0, 999)
      }
      timeline.push({ type: `${status}_start`, time: new Date(t).toISOString() })
      // 這個階段裡的暫停、完成任務（時間都在倒數歸零之前）
      let elapsedMs = 0
      let paused = false
      while (rand() < 0.7) {
        const step = int(1, 400) * SEC + int(0, 999)
        if (!paused && elapsedMs + step >= phaseLength * 1000) break
        t += step
        if (!paused) elapsedMs += step
        const type = rand() < 0.4 ? 'task_complete' : paused ? 'pause_end' : 'pause_start'
        if (type === 'pause_start') paused = true
        if (type === 'pause_end') paused = false
        timeline.push({ type, time: new Date(t).toISOString(), ...(type === 'task_complete' ? { taskId: 'x' } : {}) })
      }
      if (paused) {
        t += int(1, 600) * SEC
        timeline.push({ type: 'pause_end', time: new Date(t).toISOString() })
      }
      const base = { status, timeline, phaseLength, cycles: int(0, 6), sessionStartTime: timeline[0].time } as const
      const nowA = (lastEventMs(timeline) as number) + 1
      const plan = planNativeAlarm(input({ ...base, nowMs: nowA }))
      if (plan.kind !== 'countdown') throw new Error(`沒有倒數：${plan.kind}`)
      // 現在換成更晚的時間（但還沒歸零），結果一樣
      const nowB = nowA + Math.floor((plan.triggerAtMs - nowA) * rand())
      if (nowB < plan.triggerAtMs) expect(planNativeAlarm(input({ ...base, nowMs: nowB }))).toEqual(plan)

      // 網頁那邊：畫面上的倒數（App 的算法）第一次變成 0 的那一毫秒，handleTimeout 才會跑
      const webTimeLeft = (nowMs: number) => pomodoroClock({ timeline, phaseLength, nowMs: Math.max(nowMs, lastEventMs(timeline) ?? 0) }).timeLeft
      const canFire = (nowMs: number) => shouldHandleTimeout({ timeLeft: webTimeLeft(nowMs), status, isPaused: false, showSettlement: false, showSummary: false, awaiting: null })
      expect(canFire(plan.triggerAtMs - 1)).toBe(false)
      expect(canFire(plan.triggerAtMs)).toBe(true)
      // handleTimeout 在歸零那一刻、或晚一點（計時器每 250 毫秒、手機休眠）才跑，中間還可能完成任務：寫下的時間都一樣
      for (const delay of [0, int(1, 250), int(250, 60 * MIN)]) {
        const nowMs = plan.triggerAtMs + delay
        const later = delay > 0 && rand() < 0.5
          ? insertChronologically(timeline, [{ type: 'task_complete', time: new Date(plan.triggerAtMs + int(0, delay)).toISOString(), taskId: 'y' }])
          : timeline
        const clock = pomodoroClock({ timeline: later, phaseLength, nowMs })
        const phaseEnd = planPhaseEnd({ status, cycles: 0, settings, clock, nowMs })
        expect(phaseEnd?.events[0]).toEqual({ type: 'await_start', time: new Date(plan.triggerAtMs).toISOString(), next: status === 'focus' ? 'break' : 'focus' })
        checked++
      }
    }
    expect(checked).toBe(900)
  })
})

describe('nativeCallsFor：計畫變了要叫外掛做什麼', () => {
  const stored = (extra: Partial<StoredNativeRun> = {}): StoredNativeRun => ({
    runId: 'pomodoro-1', kind: 'pomodoro:focus', triggerAtMs: ms(25), stateKey: `${at(0)}|${at(0)}|countdown`, exact: true, ...extra,
  })
  const countdown = planNativeAlarm(input())
  const paused = planNativeAlarm(input({ timeline: tl(['focus_start', 0], ['pause_start', 10]), isPaused: true, nowMs: ms(11) }))
  const awaitingTl = tl(['focus_start', 0], ['await_start', 25, { next: 'break' }])
  const awaiting = planNativeAlarm(input({ timeline: awaitingTl, cycles: 1, nowMs: ms(26) }))
  const muted = planNativeAlarm(input({ timeline: awaitingTl, cycles: 1, alarmMuted: true, nowMs: ms(26) }))
  const flow = planNativeAlarm(input({ status: 'flow', timeline: tl(['focus_start', 0], ['flow_start', 25]), phaseLength: null, nowMs: ms(30) }))
  const none: NativePlan = { kind: 'none' }

  it('開始專注：排一個響鈴的鬧鐘（帶著通知內容）', () => {
    expect(nativeCallsFor({ plan: none, stored: null }, countdown)).toEqual([{
      method: 'schedule',
      options: {
        triggerAtMs: ms(25), kind: 'pomodoro:focus', stateKey: `${at(0)}|${at(0)}|countdown`, mode: 'ring',
        alarmTitle: '專注時間到', alarmText: '完成第 1 輪，回到 LifeSync 按『開始休息』',
        ongoing: { title: '專注中（第 1 輪）', text: `預計 ${hhmm(ms(25))} 響鈴`, chronometer: 'down', baseMs: ms(25) },
      },
    }])
  })

  it('已經排著同一個時間的鬧鐘：重新整理畫面、完成任務都不重排', () => {
    expect(nativeCallsFor({ plan: countdown, stored: stored() }, countdown)).toEqual([])
    expect(nativeCallsFor({ plan: null, stored: stored() }, countdown)).toEqual([])
    expect(nativePlanNeedsCall({ plan: null, stored: stored() }, countdown)).toBe(false)
  })

  it('時間不同或種類不同：重排（跳過休息、提早休息、繼續）', () => {
    expect(nativeCallsFor({ plan: countdown, stored: stored({ triggerAtMs: ms(30) }) }, countdown)).toMatchObject([{ method: 'schedule' }])
    expect(nativeCallsFor({ plan: countdown, stored: stored({ kind: 'pomodoro:break' }) }, countdown)).toMatchObject([{ method: 'schedule' }])
    expect(nativePlanNeedsCall({ plan: countdown, stored: null }, countdown)).toBe(true)
  })

  it('停止：取消我們排的鬧鐘；鬧鐘小測試排的不動，只收掉通知', () => {
    expect(nativeCallsFor({ plan: countdown, stored: stored() }, none)).toEqual([{ method: 'cancel', keepOngoing: false }])
    expect(nativeCallsFor({ plan: countdown, stored: stored({ kind: 'test:screenOff' }) }, none)).toEqual([{ method: 'setOngoing', spec: null }])
    expect(nativeCallsFor({ plan: none, stored: stored({ kind: 'test:screenOff' }) }, none)).toEqual([])
    expect(nativeCallsFor({ plan: paused, stored: null }, none)).toEqual([{ method: 'setOngoing', spec: null }])
    expect(nativeCallsFor({ plan: null, stored: null }, none)).toEqual([])
    expect(isOurNativeRun({ kind: 'pomodoro:break' })).toBe(true)
    expect(isOurNativeRun({ kind: 'alarmTest' })).toBe(false)
    expect(isOurNativeRun(null)).toBe(false)
  })

  it('暫停：取消鬧鐘但留著通知，換成「已暫停」；同樣的暫停不再叫', () => {
    expect(nativeCallsFor({ plan: countdown, stored: stored() }, paused)).toEqual([
      { method: 'cancel', keepOngoing: true },
      { method: 'setOngoing', spec: { title: '專注中（第 1 輪）', text: '已暫停・剩 15:00' } },
    ])
    expect(nativeCallsFor({ plan: paused, stored: null }, paused)).toEqual([])
    // 剛打開 App 就是暫停中：補一次通知
    expect(nativeCallsFor({ plan: null, stored: null }, paused)).toEqual([{ method: 'setOngoing', spec: paused.kind === 'paused' && paused.ongoing }])
  })

  it('心流：排不響的保護鬧鐘；stateKey 一樣就不重排（保護鬧鐘的時間不拿來比）', () => {
    expect(nativeCallsFor({ plan: countdown, stored: stored() }, flow)).toEqual([{
      method: 'schedule',
      options: { triggerAtMs: ms(300), kind: 'pomodoro:flowGuard', stateKey: `${at(0)}|${at(25)}|flowGuard`, mode: 'guard', ongoing: flow.kind === 'flowGuard' && flow.ongoing },
    }])
    const guardStored = stored({ kind: 'pomodoro:flowGuard', triggerAtMs: ms(301), stateKey: `${at(0)}|${at(25)}|flowGuard` })
    expect(nativeCallsFor({ plan: flow, stored: guardStored }, flow)).toEqual([])
    expect(nativeCallsFor({ plan: flow, stored: { ...guardStored, stateKey: 'other' } }, flow)).toMatchObject([{ method: 'schedule' }])
  })

  it('時間到、手機正在響：什麼都不做；關掉鈴聲：停鈴 + 換通知；同樣的不再叫', () => {
    expect(nativeCallsFor({ plan: countdown, stored: stored() }, awaiting)).toEqual([])
    expect(nativeCallsFor({ plan: awaiting, stored: stored() }, muted)).toEqual([
      { method: 'stopRinging' },
      { method: 'setOngoing', spec: { title: '專注時間到', text: '時間到，回到 LifeSync 按『開始休息』' } },
    ])
    expect(nativeCallsFor({ plan: muted, stored: stored() }, muted)).toEqual([])
  })

  it('倒數已歸零、網頁還沒寫 await_start：什麼都不做', () => {
    expect(nativeCallsFor({ plan: countdown, stored: null }, { kind: 'due', phase: 'focus', triggerAtMs: ms(25) })).toEqual([])
  })

  it('一整輪按下去：開始 → 完成任務 → 暫停 → 繼續 → 時間到 → 關鈴聲 → 開始休息 → 停止', () => {
    let prev: { plan: NativePlan | null; stored: StoredNativeRun | null } = { plan: null, stored: null }
    let runs = 0
    const step = (plan: NativePlan) => {
      const calls = nativeCallsFor(prev, plan)
      let storedNow = prev.stored
      for (const call of calls) {
        if (call.method === 'schedule') storedNow = storedRunAfterSchedule(call.options, { runId: `pomodoro-${++runs}`, triggerAtMs: call.options.triggerAtMs, exact: true })
        if (call.method === 'cancel') storedNow = null
      }
      prev = { plan, stored: storedNow }
      return calls.map(c => c.method)
    }
    const s = (extra: Partial<NativePlanInput>) => planNativeAlarm(input(extra))
    expect(step(s({ nowMs: ms(0) }))).toEqual(['schedule'])
    expect(step(s({ timeline: tl(['focus_start', 0], ['task_complete', 3]), nowMs: ms(4) }))).toEqual([])
    expect(step(s({ timeline: tl(['focus_start', 0], ['task_complete', 3], ['pause_start', 5]), isPaused: true, nowMs: ms(6) }))).toEqual(['cancel', 'setOngoing'])
    const resumed = tl(['focus_start', 0], ['task_complete', 3], ['pause_start', 5], ['pause_end', 9])
    expect(step(s({ timeline: resumed, nowMs: ms(9) }))).toEqual(['schedule'])
    expect(prev.stored).toMatchObject({ runId: 'pomodoro-2', kind: 'pomodoro:focus', triggerAtMs: ms(29) })
    const ended = [...resumed, ...tl(['await_start', 29, { next: 'break' }])]
    expect(step(s({ timeline: ended, cycles: 1, nowMs: ms(29) }))).toEqual([])
    expect(step(s({ timeline: ended, cycles: 1, alarmMuted: true, nowMs: ms(30) }))).toEqual(['stopRinging', 'setOngoing'])
    const onBreak = [...ended, ...tl(['break_start', 31])]
    expect(step(s({ status: 'break', timeline: onBreak, phaseLength: 300, cycles: 1, nowMs: ms(31) }))).toEqual(['schedule'])
    expect(prev.stored).toMatchObject({ kind: 'pomodoro:break', triggerAtMs: ms(36) })
    expect(step({ kind: 'none' })).toEqual(['cancel'])
    expect(step({ kind: 'none' })).toEqual([])
  })

  it('storedRunAfterSchedule：沒說 exact 時當成準時鬧鐘', () => {
    expect(storedRunAfterSchedule({ kind: 'pomodoro:focus', stateKey: 'k' }, { runId: 'pomodoro-x', triggerAtMs: 5 }))
      .toEqual({ runId: 'pomodoro-x', kind: 'pomodoro:focus', triggerAtMs: 5, stateKey: 'k', exact: true })
    expect(storedRunAfterSchedule({ kind: 'pomodoro:focus', stateKey: 'k' }, { runId: 'pomodoro-x', triggerAtMs: 5, exact: false }).exact).toBe(false)
  })
})

describe('decideStartup：打開 App 時，App 沒在跑的那段時間怎麼算（§3.3 每一條）', () => {
  // 專注 25 分鐘，從第 0 分鐘開始；第 10 分鐘最後一次還活著，第 20 分鐘打開
  const runningValues = (extra: Record<string, string> = {}) => ({
    pomodoroStatus: 'focus',
    pomodoroSettings: JSON.stringify(settings),
    pomodoroIsPaused: 'false',
    pomodoroTimeline: JSON.stringify(tl(['focus_start', 0])),
    pomodoroSessionStartTime: at(0),
    pomodoroPhaseLength: '1500',
    lastPomodoroTick: String(ms(10)),
    ...extra,
  })
  const loadNative = (values: Record<string, string>, nowMs: number) => loadPomodoroState(storageOf(values), nowMs, { closeRule: 'native' })
  const storedRun: StoredNativeRun = { runId: 'pomodoro-1', kind: 'pomodoro:focus', triggerAtMs: ms(25), stateKey: 'k', exact: true }
  const nativeWith = (run: Partial<NativeRunInfo> | null, extra: Partial<NativeStateInfo> = {}): NativeStateInfo => ({
    runs: run ? [{ runId: 'pomodoro-1', kind: 'pomodoro:focus', ...run }] : [],
    ringing: false,
    ...extra,
  })
  const decide = (extra: Partial<StartupInput<LoadedPomodoroState>> = {}) => decideStartup({
    loaded: loadNative(runningValues(), ms(20)),
    stored: storedRun,
    consumedRunId: null,
    native: nativeWith({}),
    lastPomodoroTick: ms(10),
    nowMs: ms(20),
    ...extra,
  })
  const timeLeftAt = (s: LoadedPomodoroState, nowMs: number) => pomodoroClock({ timeline: s.timeline, phaseLength: s.phaseLength, nowMs }).timeLeft

  it('closeRule: native 讀出來時還沒補暫停', () => {
    const s = loadNative(runningValues(), ms(20))
    expect(s.isPaused).toBe(false)
    expect(s.closedGap).toBeNull()
  })

  it('待機、總結、結算：none', () => {
    const idle = loadNative({}, ms(20))
    expect(decide({ loaded: idle }).verdict).toBe('none')
    expect(decide({ loaded: loadNative(runningValues({ pomodoroShowSummary: 'true' }), ms(20)) }).verdict).toBe('none')
    expect(decide({ loaded: loadNative(runningValues({ pomodoroShowSettlement: 'true' }), ms(20)) })).toMatchObject({ verdict: 'none', stopNotice: null })
  })

  describe('等待中（時間到、等你按按鈕）', () => {
    const awaitingLoaded = (muted = false) => loadNative(runningValues({
      pomodoroTimeline: JSON.stringify(tl(['focus_start', 0], ['await_start', 25, { next: 'break' }])),
      pomodoroCycles: '1',
      pomodoroAlarmMuted: String(muted),
    }), ms(40))
    const d = (run: Partial<NativeRunInfo> | null, extra: Partial<StartupInput<LoadedPomodoroState>> = {}, ringing = false) =>
      decide({ loaded: awaitingLoaded(), native: nativeWith(run, { ringing }), nowMs: ms(40), ...extra })

    it('鈴聲已經在手機上停掉：mute（alarmMuted 變 true），時間軸不動', () => {
      const r = d({ firedAtMs: ms(25), ringStoppedAtMs: ms(26), ringStoppedBy: 'notification_button' })
      expect(r.verdict).toBe('mute')
      expect(r.state.alarmMuted).toBe(true)
      expect(r.state.timeline).toEqual(awaitingLoaded().timeline)
      expect(r.verdictRunId).toBe('pomodoro-1')
    })

    it('沒響過、手機也沒在響：ringNow', () => {
      expect(d({}).verdict).toBe('ringNow')
      expect(d(null).verdict).toBe('ringNow')
      expect(d({}, { stored: null }).verdict).toBe('ringNow')
    })

    it('響鈴的程式自己死掉（process_died）：不算按停，補響', () => {
      expect(d({ firedAtMs: ms(25), ringStoppedAtMs: ms(30), ringStoppedBy: 'process_died' }).verdict).toBe('ringNow')
    })

    it('手機正在響、響過還沒停、或已經關掉鈴聲：none', () => {
      expect(d({ firedAtMs: ms(25) }, {}, true).verdict).toBe('none')
      expect(d({ firedAtMs: ms(25) }).verdict).toBe('none')
      expect(d({}, { loaded: awaitingLoaded(true) }).verdict).toBe('none')
      expect(d({}, { loaded: awaitingLoaded(true) }).state.isPaused).toBe(false)
    })
  })

  it('暫停中：none', () => {
    const loaded = loadNative(runningValues({ pomodoroIsPaused: 'true', pomodoroTimeline: JSON.stringify(tl(['focus_start', 0], ['pause_start', 5])) }), ms(20))
    expect(decide({ loaded, native: nativeWith({ lostFate: 'LOST_FORCE_STOP', lostStoppedAtMs: ms(8) }) })).toMatchObject({ verdict: 'none', state: loaded })
  })

  describe('計時中', () => {
    it('沒有存著鬧鐘、或手機找不到那一筆：legacyTick（電腦版規則，停在最後一次還活著的時間）', () => {
      for (const r of [decide({ stored: null }), decide({ native: nativeWith(null) })]) {
        expect(r.verdict).toBe('legacyTick')
        expect(r.state).toEqual(loadPomodoroState(storageOf(runningValues()), ms(20)))
        expect(r.stopNotice).toEqual({ cause: 'unknown', atMs: ms(10), confirmed: false })
      }
    })

    it('legacyTick 但幾秒內就重開：照常計時，沒有暫停原因', () => {
      const r = decide({ stored: null, nowMs: ms(10) + 3000, loaded: loadNative(runningValues(), ms(10) + 3000) })
      expect(r).toMatchObject({ verdict: 'legacyTick', stopNotice: null })
      expect(r.state.isPaused).toBe(false)
    })

    it('問不到手機（getState 失敗或超過 3 秒）：legacyTick，而且不記下「已判斷過」', () => {
      const r = decide({ native: null })
      expect(r.verdict).toBe('legacyTick')
      expect(r.state).toEqual(loadPomodoroState(storageOf(runningValues()), ms(20)))
      expect(r.verdictRunId).toBeNull()
    })

    it('鬧鐘還排著、響過、被取消、沒送到：continue（照樣計時，不暫停）', () => {
      for (const native of [
        nativeWith({}, { active: { runId: 'pomodoro-1' } }),
        nativeWith({ firedAtMs: ms(25) }),
        nativeWith({ cancelledAtMs: ms(15) }),
        nativeWith({ lostFate: 'NOT_DELIVERED' }),
        nativeWith({}),
      ]) {
        const r = decide({ native })
        expect(r.verdict).toBe('continue')
        expect(r.state.isPaused).toBe(false)
        expect(r.stopNotice).toBeNull()
        expect(r.verdictRunId).toBe('pomodoro-1')
      }
    })

    it('被強制停止：pauseAt，停在手機記下的停止時間，剩餘時間和當時一樣', () => {
      const r = decide({ native: nativeWith({ lostFate: 'LOST_FORCE_STOP', lostStoppedAtMs: ms(12), lostConfirmedByExitReason: true }) })
      expect(r.verdict).toBe('pauseAt')
      expect(r.state.timeline.at(-1)).toEqual({ type: 'pause_start', time: at(12), reason: 'app_closed' })
      expect(r.state.isPaused).toBe(true)
      expect(r.state.closedGap).toEqual({ fromMs: ms(12), toMs: ms(20) })
      expect(timeLeftAt(r.state, ms(20))).toBe(13 * 60)
      expect(r.stopNotice).toEqual({ cause: 'forceStop', atMs: ms(12), confirmed: true })
      expect(r.verdictRunId).toBe('pomodoro-1')
    })

    it('停止時間的來源：重開機、App 更新、看不懂的結束原因', () => {
      const cause = (run: Partial<NativeRunInfo>) => decide({ native: nativeWith({ lostStoppedAtMs: ms(12), ...run }) }).stopNotice
      expect(cause({ lostFate: 'LOST_REBOOT' })).toEqual({ cause: 'reboot', atMs: ms(12), confirmed: true })
      expect(cause({ lostFate: 'LOST_FORCE_STOP', lostExit: { reason: 16 } })).toMatchObject({ cause: 'update' })
      expect(cause({ lostFate: 'LOST_FORCE_STOP', lostCause: 'PACKAGE_UPDATED' })).toMatchObject({ cause: 'update' })
      expect(cause({ lostFate: 'LOST_FORCE_STOP', lostCause: 'UNKNOWN' })).toMatchObject({ cause: 'unknown', confirmed: false })
      expect(cause({ lostFate: 'LOST_FORCE_STOP' })).toMatchObject({ cause: 'forceStop', confirmed: false })
      expect(stopCauseOf({ lostFate: 'LOST_FORCE_STOP', lostExit: { reason: 10 } })).toBe('forceStop')
      expect(stopCauseOf({ lostFate: 'LOST_FORCE_STOP', lostExit: { reason: 13 } })).toBe('unknown')
      expect(stopCauseOf({ lostFate: 'LOST_FORCE_STOP', lostCause: 'FORCE_STOP', lostExit: { reason: 13 } })).toBe('forceStop')
    })

    it('停止時間比最後一個事件還早：從最後一個事件開始暫停；比現在還晚：用現在', () => {
      const loaded = loadNative(runningValues({ pomodoroTimeline: JSON.stringify(tl(['focus_start', 0], ['task_complete', 14])) }), ms(20))
      const early = decide({ loaded, native: nativeWith({ lostFate: 'LOST_FORCE_STOP', lostStoppedAtMs: ms(12) }) })
      expect(early.state.closedGap).toEqual({ fromMs: ms(14), toMs: ms(20) })
      expect(early.stopNotice?.atMs).toBe(ms(14))
      const future = decide({ native: nativeWith({ lostFate: 'LOST_REBOOT', lostStoppedAtMs: ms(18) }), nowMs: ms(16), loaded: loadNative(runningValues(), ms(16)) })
      expect(future.state.closedGap).toEqual({ fromMs: ms(16), toMs: ms(16) })
    })

    it('手機沒記下停止時間：用最後一次還活著的時間', () => {
      expect(decide({ native: nativeWith({ lostFate: 'LOST_FORCE_STOP' }) }).state.closedGap).toEqual({ fromMs: ms(10), toMs: ms(20) })
    })

    it('停下來之前這個階段就已經歸零：continue（網頁照常寫 await_start）', () => {
      const r = decide({ native: nativeWith({ lostFate: 'LOST_FORCE_STOP', lostStoppedAtMs: ms(25) }), nowMs: ms(40), loaded: loadNative(runningValues(), ms(40)) })
      expect(r.verdict).toBe('continue')
      expect(decide({ native: nativeWith({ lostFate: 'LOST_FORCE_STOP', lostStoppedAtMs: ms(25) - 1 }), nowMs: ms(40), loaded: loadNative(runningValues(), ms(40)) }).verdict).toBe('pauseAt')
    })

    it('心流中被強制停止：沒有歸零時間，一定暫停', () => {
      const loaded = loadNative(runningValues({ pomodoroStatus: 'flow', pomodoroTimeline: JSON.stringify(tl(['focus_start', 0], ['flow_start', 25])) }), ms(400))
      const r = decide({ loaded, stored: { ...storedRun, kind: 'pomodoro:flowGuard' }, native: nativeWith({ lostFate: 'LOST_FORCE_STOP', lostStoppedAtMs: ms(350) }), nowMs: ms(400) })
      expect(r.verdict).toBe('pauseAt')
      expect(r.state.closedGap).toEqual({ fromMs: ms(350), toMs: ms(400) })
    })

    it('同一次鬧鐘已經判斷過、又被清掉：不再用舊的停止時間，改用電腦版規則', () => {
      const r = decide({ consumedRunId: 'pomodoro-1', native: nativeWith({ lostFate: 'LOST_FORCE_STOP', lostStoppedAtMs: ms(12) }) })
      expect(r.verdict).toBe('legacyTick')
      expect(r.state.closedGap).toEqual({ fromMs: ms(10), toMs: ms(20) })
    })

    it('同一次鬧鐘已經判斷過、鬧鐘還排著（例如第二次被滑掉）：照樣計時', () => {
      expect(decide({ consumedRunId: 'pomodoro-1', native: nativeWith({}, { active: { runId: 'pomodoro-1' } }) }).verdict).toBe('continue')
      expect(decide({ consumedRunId: 'pomodoro-1', native: nativeWith({ firedAtMs: ms(25) }) }).verdict).toBe('continue')
    })
  })

  it('沒有手機紀錄時，每一種存檔的結果都和電腦版的 loadPomodoroState 一模一樣', () => {
    const verdicts = new Set<string>()
    for (const { values, nowMs } of pomodoroStorageCases(400)) {
      const desktop = loadPomodoroState(storageOf(values), nowMs)
      const loaded = loadPomodoroState(storageOf(values), nowMs, { closeRule: 'native' })
      const lastPomodoroTick = lastTickMsOf(values.lastPomodoroTick ?? null)
      for (const native of [null, { runs: [], ringing: true }]) {
        const r = decideStartup({ loaded, stored: null, consumedRunId: null, native, lastPomodoroTick, nowMs })
        verdicts.add(r.verdict)
        expect(r.state).toEqual(desktop)
        expect(JSON.stringify(r.state)).toBe(JSON.stringify(desktop))
      }
    }
    expect([...verdicts].sort()).toEqual(['legacyTick', 'none'])
  })
})

describe('applyAppStopPause：補上的暫停和電腦版長得一樣', () => {
  it('在 atMs 補一筆 app_closed 暫停，不改動傳入的狀態', () => {
    const state = { timeline: tl(['focus_start', 0]), isPaused: false, closedGap: null, extra: 1 }
    const r = applyAppStopPause(state, ms(5), ms(9))
    expect(r).toEqual({ timeline: [...tl(['focus_start', 0]), { type: 'pause_start', time: at(5), reason: 'app_closed' }], isPaused: true, closedGap: { fromMs: ms(5), toMs: ms(9) }, extra: 1 })
    expect(state.timeline).toHaveLength(1)
  })
})

describe('countdownTriggerAtMs', () => {
  it('和 pomodoroClock 在「很久以後」的 phaseEndMs 相同；暫停中是 null', () => {
    const timeline = tl(['focus_start', 0], ['pause_start', 3], ['pause_end', 4])
    expect(countdownTriggerAtMs(timeline, 600)).toBe(pomodoroClock({ timeline, phaseLength: 600, nowMs: FAR_FUTURE_MS }).phaseEndMs)
    expect(countdownTriggerAtMs(timeline, 600)).toBe(ms(11))
    expect(countdownTriggerAtMs(tl(['focus_start', 0], ['pause_start', 3]), 600)).toBeNull()
  })
})

describe('文字', () => {
  it('標題：專注第幾輪、休息、長休息、心流', () => {
    expect(pomodoroPhaseTitle('focus', 0, settings)).toBe('專注中（第 1 輪）')
    expect(pomodoroPhaseTitle('break', 1, settings)).toBe('休息中')
    expect(pomodoroPhaseTitle('break', 4, settings)).toBe('長休息中')
    expect(pomodoroPhaseTitle('break', 4, { ...settings, longBreakEnabled: false })).toBe('休息中')
    expect(pomodoroPhaseTitle('flow', 3, settings)).toBe('心流中')
  })

  it('鈴聲的文字', () => {
    expect(pomodoroAlarmTexts('focus', 2, settings)).toEqual({ title: '專注時間到', text: '完成第 2 輪，回到 LifeSync 按『開始休息』' })
    expect(pomodoroAlarmTexts('focus', 8, settings)).toEqual({ title: '專注時間到', text: '完成第 8 輪，回到 LifeSync 按『開始長休息』' })
    expect(pomodoroAlarmTexts('break', 8, settings)).toEqual({ title: '休息時間到', text: '準備好就回到 LifeSync 按『開始專注』' })
  })

  it('暫停原因的說明：各種原因；沒有原因時是電腦版原本那一句', () => {
    expect(stopNoticeText(null)).toBe(DESKTOP_STOP_NOTICE)
    expect(stopNoticeText(undefined)).toBe(DESKTOP_STOP_NOTICE)
    // 電腦版的番茄鐘畫面原本寫死的就是這一句；WP6 改用 stopNoticeText 之後字不能變
    // （畫面上實際顯示的字由 tests/alarmSetupUi.test.tsx 檢查）
    expect(DESKTOP_STOP_NOTICE).toBe('程式關閉期間不計時，已暫停在關閉時的剩餘時間；按 ▶ 繼續')
    expect(readFileSync(new URL('../src/components/Pomodoro/Pomodoro.tsx', import.meta.url), 'utf8')).toContain('stopNoticeText(')
    expect(stopNoticeText('forceStop')).toContain('被強制停止')
    expect(stopNoticeText('forceStop', false)).toContain('可能是手機的清理或省電功能')
    expect(stopNoticeText('reboot')).toContain('重新開機')
    expect(stopNoticeText('update')).toContain('更新')
    expect(stopNoticeText('unknown')).toContain('被手機關掉')
    for (const cause of ['reboot', 'forceStop', 'update', 'unknown'] as const) expect(stopNoticeText(cause)).toMatch(/按 ▶ 繼續$/)
    expect(stopNoticeOffersSetup('forceStop')).toBe(true)
    expect(stopNoticeOffersSetup('reboot')).toBe(false)
    expect(stopNoticeOffersSetup(null)).toBe(false)
  })
})
