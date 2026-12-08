// 同步核心的隨機收斂測試（第 5 部分，P5）用的模擬世界：幾台「機器」各自有資料檔、本機身分檔、SyncSession、
// 自己的時鐘，加上一個記憶體裡的雲端（每台裝置一個檔）。內容都是編的，不是真的使用者資料。
//
// - 改資料一律用畫面真正呼叫的 domain 函式（src/domain/*），再走 SyncSession 的 derive / prepareSave / commit / sync / install
// - 引擎（同步流程）照第 1 階段計畫草稿「Engine flow」與第 1 階段計畫修訂 A1、A4、A33、A46 的規則在這裡模擬：
//   先存檔 → 看自己的雲端檔（序號、上次上傳的內容對不上就換代號）→ 讀別台的檔（時鐘超前一年以上的擋掉）
//   → session.sync → 有變動才 install、存檔 → 只上傳已經寫進資料檔的狀態
// - 帳本：每個操作記下它在那台裝置上看到的抽卡券、完成次數變化（delta），以及它「知道」哪些操作（known）。
//   每份資料（畫面、資料檔、雲端檔、備份）都帶著「含有哪些操作」的集合；合併時取聯集。
//   最後的券數、完成次數要剛好等於起始值＋最後集合裡每個操作的 delta（每個操作只算一次）。
// - 失敗時印出種子和縮小過的操作清單（對半刪，見 shrinkSteps）。
//
// 引擎本身（src/sync/engine.ts）由另一個部分負責；這裡的模擬只用 SyncSession 和純函式，規則寫在 World.sync 的註解。

import { completeTask, deletePlan, deleteTask, revertTaskCompletion } from '../src/domain/taskActions.ts';
import { archivePlan, restorePlan } from '../src/domain/plans.ts';
import { completionRewardTickets, isStoppedTask, renumberPriorityTasks, restoreStoppedSubTask, stopSubTask } from '../src/domain/tasks.ts';
import { addHistoryRecord, deleteHistoryRecords, historyFieldsFromTask, linkableHistoryTasks } from '../src/domain/taskHistory.ts';
import { drawPrize, effectiveOdds, movePoolPrize, removePoolPrize, updatePoolPrize } from '../src/domain/lottery.ts';
import { focusTicketsFor, pomodoroTaskTicketGrants, settlePomodoroTickets } from '../src/domain/pomodoro.ts';
import { recordRuleViolation, undoRuleViolation } from '../src/domain/rules.ts';
import { localDateFromUtcIso, localStampedIsoFromUtcIso } from '../src/domain/dates.ts';
import { applySortOrders, reorderSortOrders, topSortOrder } from '../src/shared/taskOrder.ts';
import { MAX_GOALS_PER_INDICATOR, normalizeData } from '../src/shared/defaultData.ts';
import { mergeIncomingData } from '../src/shared/cloudSecrets.ts';
import { canonicalJson, deepEqual } from '../src/sync/canonical.ts';
import { bootstrapFromCloud, convertLegacy } from '../src/sync/convert.ts';
import { postMergeFixups } from '../src/sync/fixups.ts';
import { stripSyncMeta } from '../src/sync/format.ts';
import { createClock } from '../src/sync/hlc.ts';
import { indexRecords, listAt, syncContentOf, withLocalOnly } from '../src/sync/index.ts';
import type { RecordIndex } from '../src/sync/index.ts';
import { joinCloudDocs, joinDocs } from '../src/sync/merge.ts';
import { toSharedMeta } from '../src/sync/metaIo.ts';
import { counterKey, counterTotal, effectiveDeletion } from '../src/sync/model.ts';
import type { CloudDoc, CounterState, SyncMetaLocal, SyncMetaShared } from '../src/sync/model.ts';
import { detectAbsurdClock } from '../src/sync/notices.ts';
import type { SyncNotice } from '../src/sync/notices.ts';
import { COLLECTION_LIST, REVIVAL_STAMP, listPathsOf } from '../src/sync/schema.ts';
import { SyncSession } from '../src/sync/session.ts';
import type { SyncIdentity } from '../src/sync/session.ts';
import { stringifyDataFile } from '../src/sync/size.ts';
import type {
  ArchivedSubTask,
  IndicatorId,
  LifeSyncData,
  LotteryPrize,
  MajorTask,
  PomodoroEvent,
  PomodoroRecord,
  Rarity,
  RewardHistoryRecord,
  SubTask,
  TaskHistoryRecord,
  TaskType,
} from '../src/types/data.ts';
import { DATA_SET, fakeUuid, generateData } from './syncFixtures.ts';
import { createRng } from './syncRandom.ts';
import type { Rng } from './syncRandom.ts';

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 模擬裡的時區（UTC+8，和 syncSim 相同） */
export const TZ = -480;
const DAY = 24 * 3600 * 1000;
const INDICATORS: readonly IndicatorId[] = ['growth', 'health', 'happiness'];
const RARITY_LIST: readonly Rarity[] = ['N', 'R', 'SR', 'SSR', 'UR'];
const TASK_TYPES: readonly TaskType[] = ['precise', 'daily', 'weekly', 'infinite'];
const REPEATING: readonly (TaskType | undefined)[] = ['daily', 'weekly', 'infinite'];

export class HarnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HarnessError';
  }
}

export function check(cond: unknown, message: string | (() => string)): asserts cond {
  if (!cond) throw new HarnessError(typeof message === 'function' ? message() : message);
}

type Data = LifeSyncData;
export type OpSet = Set<number>;
const union = (...sets: readonly ReadonlySet<number>[]): OpSet => {
  const out = new Set<number>();
  for (const s of sets) for (const x of s) out.add(x);
  return out;
};
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const allTasks = (d: Data): SubTask[] => [...d.subTasks, ...d.archivedSubTasks];
const allPlans = (d: Data): MajorTask[] => [...d.majorTasks, ...d.archivedTasks];
const isRepeating = (t: Pick<SubTask, 'type'>) => t.type === 'daily' || t.type === 'weekly';

// ---------------------------------------------------------------------------
// 編輯操作：都用畫面真正呼叫的 domain 函式
// ---------------------------------------------------------------------------

export interface PendingPomodoro {
  timeline: PomodoroEvent[];
  workSeconds: number;
}

export interface EditCtx {
  rng: Rng;
  /** 這台機器的實際時間（毫秒） */
  now: () => number;
  uuid: () => string;
  /** 這台機器的 localStorage（番茄鐘還沒結算的那一輪；不同步，當機也不會不見） */
  pomodoros: PendingPomodoro[];
  /** 舊版程式：券、完成次數最少到 0（clamp） */
  old?: boolean;
}

export type EditFn = (d: Data, c: EditCtx) => Data | null;

const isoOf = (c: EditCtx) => new Date(c.now()).toISOString();
const todayOf = (c: EditCtx) => localDateFromUtcIso(isoOf(c), TZ) as string;
const stampOf = (c: EditCtx) => localStampedIsoFromUtcIso(isoOf(c), TZ) as string;
const planTitleOf = (d: Data, t: SubTask) => allPlans(d).find((p) => p.id === t.majorTaskId)?.title;
const doneToday = (t: SubTask, c: EditCtx) => isRepeating(t) && typeof t.lastCompletedAt === 'string' && t.lastCompletedAt.startsWith(todayOf(c));
const clampOpts = (c: EditCtx) => ({ clampCompletionCount: !!c.old });

function mapAllTasks(d: Data, id: string, fn: (t: SubTask) => SubTask): Data {
  return { ...d, subTasks: d.subTasks.map((t) => (t.id === id ? fn(t) : t)), archivedSubTasks: d.archivedSubTasks.map((t) => (t.id === id ? (fn(t) as ArchivedSubTask) : t)) };
}

function draw(d: Data, c: EditCtx, count: number): Data | null {
  const cost = count === 10 ? 9 : count;
  if ((d.lotteryTickets || 0) < cost) return null;
  const odds = effectiveOdds(d.lotteryPrizes, d.lotteryProbability);
  const results: RewardHistoryRecord[] = [];
  for (let i = 0; i < count; i++) {
    const r = drawPrize(d.lotteryPrizes, d.lotteryProbability, c.rng.next);
    if (r) results.push({ id: c.uuid(), ...r, timestamp: isoOf(c), claimed: false, ...(odds ? { odds: { ...odds } } : {}) });
  }
  if (results.length === 0) return null;
  const actual = Math.min(cost, results.length);
  return { ...d, lotteryTickets: (d.lotteryTickets || 0) - actual, rewardHistory: [...results, ...d.rewardHistory] };
}

function complete(d: Data, c: EditCtx, task: SubTask, rewardTickets?: number): Data {
  const at = isoOf(c);
  const ch = completeTask(d, { task, planTitle: planTitleOf(d, task), recordId: c.uuid(), completedAt: at, lastCompletedAt: stampOf(c), rewardTickets });
  return { ...d, ...ch };
}

export const EDIT_OPS: Record<string, EditFn> = {
  addPlan(d, c) {
    const ind = c.rng.pick(INDICATORS);
    const plan: MajorTask = { id: c.uuid(), indicatorId: ind, goalId: d.goals[ind][0]?.id, title: `計畫${c.rng.int(1000)}`, startDate: '2026-01-01', endDate: '2026-12-31', completed: false, createdAt: isoOf(c), sortOrder: topSortOrder(d.majorTasks) };
    return { ...d, majorTasks: [...d.majorTasks, plan] };
  },
  renamePlan(d, c) {
    const plans = allPlans(d);
    if (plans.length === 0) return null;
    const id = c.rng.pick(plans).id;
    const title = `計畫改名${c.rng.int(1000)}`;
    const f = (l: MajorTask[]) => l.map((p) => (p.id === id ? { ...p, title } : p));
    return { ...d, majorTasks: f(d.majorTasks), archivedTasks: f(d.archivedTasks) };
  },
  deletePlan(d, c) {
    const plans = allPlans(d);
    if (plans.length === 0) return null;
    return { ...d, ...deletePlan(d, c.rng.pick(plans).id).changes };
  },
  archivePlan(d, c) {
    if (d.majorTasks.length === 0) return null;
    const ch = archivePlan(d, c.rng.pick(d.majorTasks).id, isoOf(c));
    return ch ? { ...d, ...ch } : null;
  },
  restorePlan(d, c) {
    if (d.archivedTasks.length === 0) return null;
    const ch = restorePlan(d, c.rng.pick(d.archivedTasks).id);
    return ch ? { ...d, ...ch } : null;
  },
  reorderPlans(d, c) {
    if (d.majorTasks.length < 2) return null;
    const [a, b] = c.rng.shuffle(d.majorTasks);
    const orders = reorderSortOrders(d.majorTasks, null, a.id, b.id);
    return orders.size === 0 ? null : { ...d, majorTasks: applySortOrders(d.majorTasks, orders) };
  },
  addTask(d, c) {
    if (d.majorTasks.length === 0) return null;
    const plan = c.rng.pick(d.majorTasks);
    const siblings = d.subTasks.filter((t) => t.majorTaskId === plan.id);
    const task: SubTask = {
      id: c.uuid(), majorTaskId: plan.id, indicatorId: plan.indicatorId, goalId: plan.goalId, title: `任務${c.rng.int(1000)}`, type: c.rng.pick(TASK_TYPES),
      startTime: '09:00', endTime: '10:00', days: [1, 2, 3, 4, 5], noTime: true, completed: false, isPriority: false, priorityOrder: 0,
      rewardTickets: 1 + c.rng.int(3), createdAt: isoOf(c), sortOrder: topSortOrder(siblings),
    };
    return { ...d, subTasks: [...d.subTasks, task] };
  },
  renameTask(d, c) {
    const all = allTasks(d);
    if (all.length === 0) return null;
    const title = `任務改名${c.rng.int(1000)}`;
    return mapAllTasks(d, c.rng.pick(all).id, (t) => ({ ...t, title }));
  },
  setTaskReward(d, c) {
    if (d.subTasks.length === 0) return null;
    const n = c.rng.int(4);
    return mapAllTasks(d, c.rng.pick(d.subTasks).id, (t) => ({ ...t, rewardTickets: n }));
  },
  deleteTask(d, c) {
    const all = allTasks(d);
    if (all.length === 0) return null;
    return { ...d, ...deleteTask(d, c.rng.pick(all).id).changes };
  },
  completeTask(d, c) {
    const cands = d.subTasks.filter((t) => !doneToday(t, c));
    if (cands.length === 0) return null;
    const t = c.rng.pick(cands);
    const next = complete(d, c, t);
    return { ...next, lotteryTickets: (d.lotteryTickets || 0) + completionRewardTickets(t) };
  },
  revertTask(d, c) {
    const withHistory = new Set(d.taskHistory.map((h) => h.taskId));
    const cands = allTasks(d).filter((t) => withHistory.has(t.id));
    if (cands.length === 0) return null;
    const r = revertTaskCompletion(d, c.rng.pick(cands).id, clampOpts(c));
    return r ? { ...d, ...r.changes } : null;
  },
  revertStoppedRecord(d, c) {
    const cands = d.archivedSubTasks.filter((t) => isStoppedTask(t) && d.taskHistory.some((h) => h.taskId === t.id));
    if (cands.length === 0) return null;
    const t = c.rng.pick(cands);
    const rec = c.rng.pick(d.taskHistory.filter((h) => h.taskId === t.id));
    const r = revertTaskCompletion(d, t.id, { recordId: rec.id, deductTickets: c.rng.chance(0.5), ...clampOpts(c) });
    return r ? { ...d, ...r.changes } : null;
  },
  stopTask(d, c) {
    if (d.subTasks.length === 0) return null;
    const ch = stopSubTask(d, c.rng.pick(d.subTasks).id, isoOf(c));
    return ch ? { ...d, ...ch } : null;
  },
  restoreStopped(d, c) {
    const cands = d.archivedSubTasks.filter((t) => isStoppedTask(t));
    if (cands.length === 0) return null;
    const ch = restoreStoppedSubTask(d, c.rng.pick(cands).id);
    return ch ? { ...d, ...ch } : null;
  },
  togglePriority(d, c) {
    const cands = d.subTasks.filter((t) => t.type !== 'infinite');
    if (cands.length === 0) return null;
    const t = c.rng.pick(cands);
    const max = Math.max(0, ...d.subTasks.filter((x) => x.isPriority).map((x) => x.priorityOrder || 0));
    const subTasks = t.isPriority
      ? renumberPriorityTasks(d.subTasks.map((x) => (x.id === t.id ? { ...x, isPriority: false, priorityOrder: 0 } : x)))
      : d.subTasks.map((x) => (x.id === t.id ? { ...x, isPriority: true, priorityOrder: max + 1 } : x));
    return { ...d, subTasks };
  },
  reorderTasks(d, c) {
    if (d.subTasks.length === 0) return null;
    const plan = c.rng.pick(d.subTasks).majorTaskId;
    const siblings = d.subTasks.filter((t) => t.majorTaskId === plan);
    if (siblings.length < 2) return null;
    const [a, b] = c.rng.shuffle(siblings);
    const orders = reorderSortOrders(siblings, null, a.id, b.id);
    return orders.size === 0 ? null : { ...d, subTasks: applySortOrders(d.subTasks, orders) };
  },
  addRule: (d, c) => ({ ...d, rules: [...d.rules, { id: c.uuid(), content: `準則${c.rng.int(1000)}`, createdAt: isoOf(c) }] }),
  editRule(d, c) {
    if (d.rules.length === 0) return null;
    const id = c.rng.pick(d.rules).id;
    const content = `準則改${c.rng.int(1000)}`;
    return { ...d, rules: d.rules.map((r) => (r.id === id ? { ...r, content } : r)) };
  },
  deleteRule(d, c) {
    if (d.rules.length === 0) return null;
    const id = c.rng.pick(d.rules).id;
    return { ...d, rules: d.rules.filter((r) => r.id !== id) };
  },
  moveRule(d, c) {
    // RulesView.moveRule：和上一條或下一條交換
    if (d.rules.length < 2) return null;
    const i = c.rng.int(d.rules.length);
    const j = i === 0 ? 1 : i === d.rules.length - 1 ? i - 1 : i + (c.rng.chance(0.5) ? 1 : -1);
    const rules = [...d.rules];
    [rules[i], rules[j]] = [rules[j], rules[i]];
    return { ...d, rules };
  },
  setRulePenalty(d, c) {
    if (d.rules.length === 0) return null;
    const id = c.rng.pick(d.rules).id;
    const penaltyTickets = c.rng.int(4);
    return { ...d, rules: d.rules.map((r) => (r.id === id ? { ...r, penaltyTickets } : r)) };
  },
  violateRule(d, c) {
    if (d.rules.length === 0) return null;
    return { ...d, ...recordRuleViolation(d, { rule: c.rng.pick(d.rules), id: c.uuid(), at: isoOf(c) }).changes };
  },
  undoViolation(d, c) {
    // 兩台同時撤銷同一筆：紀錄只刪一次，券加回兩次（每個操作的變化都算，帳本照樣對得上）
    if (d.ruleViolations.length === 0) return null;
    const r = undoRuleViolation(d, c.rng.pick(d.ruleViolations).id);
    return r ? { ...d, ...r.changes } : null;
  },
  addNote: (d, c) => ({ ...d, notes: [{ id: c.uuid(), title: `筆記${c.rng.int(100)}`, content: '…', createdAt: isoOf(c), updatedAt: isoOf(c) }, ...d.notes] }),
  editNote(d, c) {
    if (d.notes.length === 0) return null;
    const id = c.rng.pick(d.notes).id;
    const content = `內容${c.rng.int(10000)}`;
    return { ...d, notes: d.notes.map((n) => (n.id === id ? { ...n, content, updatedAt: isoOf(c) } : n)) };
  },
  deleteNote(d, c) {
    if (d.notes.length === 0) return null;
    const id = c.rng.pick(d.notes).id;
    return { ...d, notes: d.notes.filter((n) => n.id !== id) };
  },
  addGoal(d, c) {
    const k = c.rng.pick(INDICATORS);
    if (d.goals[k].length >= MAX_GOALS_PER_INDICATOR) return null;
    return { ...d, goals: { ...d.goals, [k]: [...d.goals[k], { id: c.uuid(), title: `目標${c.rng.int(100)}`, order: d.goals[k].length + 1 }] } };
  },
  editGoal(d, c) {
    const k = c.rng.pick(INDICATORS);
    if (d.goals[k].length === 0) return null;
    const id = c.rng.pick(d.goals[k]).id;
    const title = `目標改${c.rng.int(1000)}`;
    return { ...d, goals: { ...d.goals, [k]: d.goals[k].map((g) => (g.id === id ? { ...g, title } : g)) } };
  },
  deleteGoal(d, c) {
    const k = c.rng.pick(INDICATORS);
    if (d.goals[k].length === 0) return null;
    const id = c.rng.pick(d.goals[k]).id;
    return { ...d, goals: { ...d.goals, [k]: d.goals[k].filter((g) => g.id !== id) } };
  },
  achieveGoal(d, c) {
    // IndicatorsView.completeGoal
    const k = c.rng.pick(INDICATORS);
    if (d.goals[k].length === 0) return null;
    const goal = c.rng.pick(d.goals[k]);
    return { ...d, goals: { ...d.goals, [k]: d.goals[k].filter((g) => g.id !== goal.id) }, archivedGoals: [...d.archivedGoals, { ...goal, indicatorId: k, completedAt: isoOf(c) }] };
  },
  restoreGoal(d, c) {
    // IndicatorsView.uncompleteGoal（該維度已滿 3 個時擋下）
    if (d.archivedGoals.length === 0) return null;
    const goal = c.rng.pick(d.archivedGoals);
    const k = goal.indicatorId;
    if ((d.goals[k] || []).length >= MAX_GOALS_PER_INDICATOR) return null;
    return {
      ...d,
      archivedGoals: d.archivedGoals.filter((g) => g.id !== goal.id),
      goals: { ...d.goals, [k]: [...(d.goals[k] || []), { id: goal.id, title: goal.title, order: (d.goals[k] || []).length + 1 }] },
    };
  },
  addPrize(d, c) {
    const r = c.rng.pick(RARITY_LIST);
    const prize: LotteryPrize = { id: c.uuid(), type: 'text', content: `${r} 獎品${c.rng.int(1000)}` };
    return { ...d, lotteryPrizes: { ...d.lotteryPrizes, [r]: [...d.lotteryPrizes[r], prize] } };
  },
  editPrize(d, c) {
    const r = c.rng.pick(RARITY_LIST);
    const list = d.lotteryPrizes[r];
    if (list.length === 0) return null;
    const i = c.rng.int(list.length);
    const content = `獎品改${c.rng.int(1000)}`;
    return { ...d, lotteryPrizes: updatePoolPrize(d.lotteryPrizes, r, list[i], i, (p) => ({ ...p, type: 'text', content }) as LotteryPrize) };
  },
  deletePrize(d, c) {
    const r = c.rng.pick(RARITY_LIST);
    const list = d.lotteryPrizes[r];
    if (list.length === 0) return null;
    const i = c.rng.int(list.length);
    return { ...d, lotteryPrizes: removePoolPrize(d.lotteryPrizes, r, list[i], i) };
  },
  movePrize(d, c) {
    const from = c.rng.pick(RARITY_LIST);
    const to = c.rng.pick(RARITY_LIST);
    const list = d.lotteryPrizes[from];
    if (from === to || list.length === 0) return null;
    const i = c.rng.int(list.length);
    return { ...d, lotteryPrizes: movePoolPrize(d.lotteryPrizes, from, to, list[i], i) };
  },
  draw1: (d, c) => draw(d, c, 1),
  draw10: (d, c) => draw(d, c, 10),
  claimReward(d, c) {
    if (d.rewardHistory.length === 0) return null;
    const id = c.rng.pick(d.rewardHistory).id;
    return { ...d, rewardHistory: d.rewardHistory.map((r) => (r.id === id ? { ...r, claimed: !r.claimed, claimedAt: r.claimed ? null : isoOf(c) } : r)) };
  },
  addAchievement: (d, c) => ({ ...d, achievements: [...d.achievements, { id: c.uuid(), type: c.rng.pick([...INDICATORS, 'total'] as const), title: `成就${c.rng.int(100)}`, condition: 5 + c.rng.int(20), rewardText: '獎勵', claimed: false, createdAt: isoOf(c) }] }),
  claimAchievement(d, c) {
    if (d.achievements.length === 0) return null;
    const id = c.rng.pick(d.achievements).id;
    return { ...d, achievements: d.achievements.map((a) => (a.id === id ? { ...a, claimed: true, claimedAt: isoOf(c) } : a)) };
  },
  pomodoro(d, c) {
    // 一輪番茄鐘：裡面完成 0～2 個任務（完成紀錄先記 0 張券），結算留到之後（settlePomodoro）
    const start = isoOf(c);
    const timeline: PomodoroEvent[] = [{ type: 'focus_start', time: start }];
    let data = d;
    const picked = c.rng.shuffle(d.subTasks).slice(0, c.rng.int(3));
    for (const t of picked) {
      const cur = data.subTasks.find((x) => x.id === t.id);
      if (!cur || doneToday(cur, c)) continue;
      const before = data.taskHistory;
      data = complete(data, c, cur, 0);
      const rec = data.taskHistory.find((h) => !before.includes(h)) as TaskHistoryRecord;
      timeline.push({ type: 'task_complete', time: isoOf(c), taskId: cur.id, taskTitle: cur.title, recordId: rec.id, rewardTickets: completionRewardTickets(cur) });
    }
    const workSeconds = 1500 * (1 + c.rng.int(8));
    const end = isoOf(c);
    const record: PomodoroRecord = {
      id: c.uuid(), startTime: start, endTime: end, totalDuration: workSeconds, focusDuration: workSeconds, flowDuration: 0, breakDuration: 0,
      completedCycles: 1, timeline: [...timeline, { type: 'end', time: end }], tasks: [],
    };
    c.pomodoros.push({ timeline, workSeconds });
    return { ...data, pomodoroHistory: [record, ...data.pomodoroHistory] };
  },
  settlePomodoro(d, c) {
    const p = c.pomodoros.shift();
    if (!p) return null;
    const grants = pomodoroTaskTicketGrants(p.timeline, d.taskHistory);
    return settlePomodoroTickets(d, { grants, timeTickets: focusTicketsFor(p.workSeconds), claim: c.rng.chance(0.8) });
  },
  addHistory(d, c) {
    // 補登：有完成次數的任務可以選，也可以不選
    const linkable = linkableHistoryTasks(d);
    const at = new Date(c.now() - c.rng.int(10) * DAY).toISOString();
    const base = linkable.length > 0 && c.rng.chance(0.8) ? (() => { const l = c.rng.pick(linkable); return historyFieldsFromTask(l.task, l.planTitle); })() : { title: '補登的紀錄', majorTaskTitle: '獨立任務' };
    const record: TaskHistoryRecord = { id: c.uuid(), ...base, completedAt: at, rewardTickets: 0 };
    return { ...d, ...addHistoryRecord(d, record, { clampCompletionCount: !!c.old }) };
  },
  deleteHistory(d, c) {
    if (d.taskHistory.length === 0) return null;
    return { ...d, ...deleteHistoryRecords(d, [c.rng.pick(d.taskHistory).id], { clampCompletionCount: !!c.old }) };
  },
  setTickets: (d, c) => ({ ...d, lotteryTickets: c.rng.int(30) }),
  setOdds: (d, c) => ({ ...d, lotteryProbability: { N: 40 + c.rng.int(15), R: 25, SR: 15, SSR: 8, UR: 2 + c.rng.int(3) } }),
  setExtra: (d, c) => ({ ...d, diaries: [`日記${c.rng.int(50)}`] }) as Data,
};

/** 舊版程式（已安裝、不認得 _sync）做得到的操作：完成次數最少扣到 0 */
export const OLD_VERSION_OPS = ['completeTask', 'revertTask', 'deleteTask', 'renameTask', 'addNote', 'editNote', 'draw1', 'deleteHistory'] as const;

export const EDIT_WEIGHTS: Record<string, number> = {
  completeTask: 9, revertTask: 5, deleteTask: 3, deletePlan: 1.2, archivePlan: 2, restorePlan: 2, addPlan: 1.5, renamePlan: 1, reorderPlans: 1,
  addTask: 4, renameTask: 2, setTaskReward: 1, stopTask: 1.5, restoreStopped: 1.5, revertStoppedRecord: 1, togglePriority: 3, reorderTasks: 1.5,
  addRule: 1, editRule: 1, deleteRule: 0.8, moveRule: 1.5, setRulePenalty: 0.6, violateRule: 1.5, undoViolation: 1, addNote: 1, editNote: 1.5, deleteNote: 0.8,
  addGoal: 1.5, editGoal: 1, deleteGoal: 1, achieveGoal: 1.5, restoreGoal: 1.5,
  addPrize: 1, editPrize: 1, deletePrize: 0.6, movePrize: 1.5, draw1: 3, draw10: 1, claimReward: 1, addAchievement: 0.4, claimAchievement: 0.4,
  pomodoro: 1.5, settlePomodoro: 1.5, addHistory: 2, deleteHistory: 2, setTickets: 1.2, setOdds: 1, setExtra: 0.3,
};

// ---------------------------------------------------------------------------
// 帳本：每個操作的效果
// ---------------------------------------------------------------------------

/** 只有一台機器寫過時要剛好是它最後寫的值的欄位（集合 → 欄位） */
const TRACKED_FIELDS: Record<string, readonly string[]> = {
  plan: ['title'],
  task: ['title', 'rewardTickets'],
  notes: ['content'],
  rules: ['content', 'penaltyTickets'],
  ruleViolations: ['penaltyTickets'],
  goal: ['title'],
  prize: ['content'],
  '@settings': ['lotteryProbability'],
};

export interface OpInfo {
  id: number;
  /** 哪台實體機器做的 */
  machine: string;
  /** 當時這台用的裝置代號 */
  deviceId: string;
  kind: string;
  /** 做這個操作時，這台的資料含有哪些操作 */
  known: OpSet;
  /** 抽卡券的變化（這台看到的） */
  tickets: number;
  /** 任務完成次數的變化（task:<id> → 變化） */
  counts: Map<string, number>;
  /** 新出現的紀錄鍵（新建立、或還原帶回來的） */
  created: string[];
  /** 不見了的紀錄鍵 */
  removed: string[];
  /** 不見了的完成紀錄 → 它的 taskId */
  removedHistoryTask: Map<string, string>;
  /** 寫了哪些追蹤的欄位（'<紀錄鍵>|<欄位>' → 值） */
  writes: Map<string, unknown>;
}

const countOf = (idx: RecordIndex, key: string): number => {
  const r = idx.get(key)?.record;
  return isObj(r) ? num(r.completionCount) : 0;
};

const groupOfKey = (key: string) => (key.startsWith('@settings') ? '@settings' : key.slice(0, key.indexOf(':')));

/** describeOp 需要的同步資訊：計數器，和上次蓋戳記時的內容（base） */
export interface OpMeta {
  counters: Readonly<Record<string, CounterState>>;
  base?: object;
}

/**
 * 比較操作前後的資料，算出這個操作的效果。
 * meta：這台當時的同步資訊。已經蓋過刪除戳記的任務（base 裡也沒有）計數器可能不是 0（別台同時的增減），
 * 被帶回來時計數器直接設成帶回來的值（A2），所以這種任務的變化要從計數器目前的合計算起；
 * 還沒存檔的刪除（base 裡還有）存檔時看不到，從畫面上的 0 算起
 */
export function describeOp(before: object, after: object, meta?: OpMeta): Omit<OpInfo, 'id' | 'machine' | 'deviceId' | 'kind' | 'known'> {
  const bi = indexRecords(syncContentOf(before));
  const ai = indexRecords(syncContentOf(after));
  const baseIdx = meta?.base ? indexRecords(syncContentOf(meta.base)) : null;
  const counts = new Map<string, number>();
  const created: string[] = [];
  const removed: string[] = [];
  const removedHistoryTask = new Map<string, string>();
  const writes = new Map<string, unknown>();
  for (const key of new Set([...bi.keys(), ...ai.keys()])) {
    if (key.startsWith('@extra')) continue;
    if (key.startsWith('task:')) {
      const hidden = bi.has(key) || baseIdx?.has(key) ? countOf(bi, key) : counterTotal(meta?.counters[counterKey(key, 'completionCount')]);
      const dc = countOf(ai, key) - hidden;
      if (dc !== 0) counts.set(key, dc);
    }
    const inB = bi.has(key);
    const inA = ai.has(key);
    if (inA && !inB) created.push(key);
    if (inB && !inA) {
      removed.push(key);
      const rec = bi.get(key)?.record;
      if (key.startsWith('taskHistory:') && isObj(rec) && typeof rec.taskId === 'string') removedHistoryTask.set(key, rec.taskId);
    }
    const fields = TRACKED_FIELDS[groupOfKey(key)];
    if (!fields || !inA) continue;
    const ar = ai.get(key)?.record;
    const br = bi.get(key)?.record;
    for (const f of fields) {
      const av = isObj(ar) ? ar[f] : undefined;
      const bv = isObj(br) ? br[f] : undefined;
      if (!inB || !deepEqual(av, bv)) writes.set(`${key}|${f}`, av);
    }
  }
  const tickets = num((after as Data).lotteryTickets) - num((before as Data).lotteryTickets);
  return { tickets, counts, created, removed, removedHistoryTask, writes };
}

// ---------------------------------------------------------------------------
// 機器、雲端
// ---------------------------------------------------------------------------

export interface Identity {
  deviceId: string;
  /** A4：每次寫資料檔前先加 1 並寫到磁碟 */
  saveNo: number;
  /** 最近一次成功上傳的雲端檔內容（模擬裡直接存文字當雜湊） */
  lastUploaded: string | null;
  /** 最後一次成功寫進資料檔的 _sync.clock（A4；開檔時時鐘從這裡和資料檔的 clock 比較大的接著走） */
  lastCommittedClock: string | null;
}

export interface DiskState {
  text: string;
  ops: OpSet;
  /** 舊版程式改過、還沒蓋戳記的資料檔 */
  untracked?: boolean;
}

export interface Machine {
  name: string;
  /** 時鐘偏差（毫秒），可以往回跳 */
  offset: number;
  /** 還要離線幾步 */
  offline: number;
  identity: Identity;
  disk: DiskState | null;
  /** 過去的資料檔（每日備份、快照） */
  backups: DiskState[];
  session: SyncSession | null;
  screen: Data | null;
  /** 畫面上的資料含有哪些操作 */
  memOps: OpSet;
  /** 畫面上有還沒寫進資料檔的變動 */
  dirty: boolean;
  pomodoros: PendingPomodoro[];
  /** 只屬於這台的雲端設定（不同步）：每台不同，最後檢查沒有被別台蓋掉 */
  url: string;
  lastBackupDay: number;
  rotations: { reason: string; from: string; to: string }[];
}

export interface CloudFile {
  text: string;
  saveNo: number;
  ops: OpSet;
}

export interface SyncReport {
  rotated: boolean;
  changed: boolean;
  saved: boolean;
  uploaded: boolean;
  notices: SyncNotice[];
}

export interface Step {
  kind: string;
  dev: number;
  seed: number;
}

export interface WorldOptions {
  /** 一開始有幾台（轉換的那台 + 從雲端開始的） */
  machines?: number;
  /** 第二台的時鐘超前很多（但在一年以內） */
  farFutureMs?: number;
  /** 最多幾台（含之後加入、複製的） */
  maxMachines?: number;
}

const START_MS = Date.UTC(2026, 10, 10, 1, 0, 0);

export class World {
  readonly seed: number;
  time = START_MS;
  readonly machines: Machine[] = [];
  readonly cloud = new Map<string, CloudFile>();
  /** 雲端上被取代的舊版（整份還原用） */
  readonly cloudHistory: string[] = [];
  readonly ops = new Map<number, OpInfo>();
  /** 上傳過的所有操作 */
  readonly uploaded: OpSet = new Set();
  readonly initial: Data;
  readonly startTickets: number;
  readonly startCounts = new Map<string, number>();
  readonly maxMachines: number;
  /** 複製出來、同一個裝置代號在兩台機器上（只會有一次） */
  clone: { deviceId: string; original: string; copy: string; atOp: number } | null = null;
  /** 開檔時把身分檔的 lastCommittedClock 交給 SyncSession（關掉可以重現沒有這個修正時的問題） */
  useClockFloor = true;
  /** 舊版程式改過、還沒蓋戳記的資料檔也進每日備份（已知限制，見 save） */
  backupUntracked = false;
  log: string[] = [];
  private opSeq = 0;
  private idSeq = 0;

  constructor(seed: number, options: WorldOptions = {}) {
    this.seed = seed;
    this.maxMachines = options.maxMachines ?? 4;
    this.initial = generateData({ seed, plans: 3, tasksPerPlan: 3, history: 8, rewards: 3, pomodoros: 1, notes: 3 });
    this.startTickets = this.initial.lotteryTickets;
    for (const t of allTasks(this.initial)) this.startCounts.set(`task:${t.id}`, num(t.completionCount));
    const rng = createRng(seed ^ 0x5eed);
    const first = this.addMachine(0);
    this.convert(first);
    const n = options.machines ?? 2;
    for (let i = 1; i < n; i++) {
      const offset = i === 1 && options.farFutureMs ? options.farFutureMs : (rng.int(21) - 10) * 60_000;
      this.join(this.addMachine(offset));
    }
  }

  // ---- 基本 ----

  newDeviceId(): string {
    this.idSeq += 1;
    return (0xa00000000000 + this.idSeq).toString(16);
  }

  now(m: Machine): number {
    return this.time + m.offset;
  }

  private addMachine(offset: number): Machine {
    const name = `m${this.machines.length}`;
    const m: Machine = {
      name, offset, offline: 0, identity: { deviceId: '', saveNo: 0, lastUploaded: null, lastCommittedClock: null }, disk: null, backups: [], session: null, screen: null,
      memOps: new Set([0]), dirty: false, pomodoros: [], url: `https://${name}.example.test/dav`, lastBackupDay: Math.floor(this.time / DAY), rotations: [],
    };
    this.machines.push(m);
    return m;
  }

  private sessionOptions(m: Machine) {
    return { now: () => this.now(m), newDeviceId: () => this.newDeviceId() };
  }

  /** 換上新的畫面資料（只屬於這台的雲端設定換成這台的） */
  private withUrl(m: Machine, session: SyncSession, data: Data): Data {
    if (data.cloudConfig?.url === m.url) return data;
    return session.derive(data, { ...data, cloudConfig: { ...data.cloudConfig, url: m.url } });
  }

  private convert(m: Machine): void {
    const id = this.newDeviceId();
    const clock = createClock({ deviceId: id, now: () => this.now(m) });
    const conv = convertLegacy(this.initial, id, clock, { dataSetId: DATA_SET });
    const started = SyncSession.start(conv.content, conv.meta, this.sessionOptions(m));
    m.identity = { deviceId: id, saveNo: 0, lastUploaded: null, lastCommittedClock: null };
    m.session = started.session;
    m.screen = this.withUrl(m, started.session, started.data);
    m.memOps = new Set([0]);
    m.dirty = true;
    this.save(m);
    this.upload(m);
  }

  /** 新裝置從雲端開始（bootstrapFromCloud） */
  join(m: Machine): void {
    const files = this.readableFiles(m, () => true, null);
    check(files.length > 0, '雲端上沒有檔案可以加入');
    const id = this.newDeviceId();
    const boot = bootstrapFromCloud(files.map((f) => f.doc), id, { now: () => this.now(m), join: joinCloudDocs });
    const started = SyncSession.start(boot.content, boot.meta, this.sessionOptions(m));
    m.identity = { deviceId: id, saveNo: 0, lastUploaded: null, lastCommittedClock: null };
    m.session = started.session;
    m.screen = this.withUrl(m, started.session, started.data);
    m.memOps = union(new Set([0]), ...files.map((f) => f.ops));
    m.dirty = true;
    this.save(m);
    this.upload(m);
  }

  // ---- 存檔、開檔 ----

  /** 存檔：A4 先把存檔序號加 1 寫進身分檔，再寫資料檔；成功才 commit。fail 時寫入失敗 */
  save(m: Machine, fail = false): boolean {
    if (!m.session || !m.screen) return false;
    const saveNo = m.identity.saveNo + 1;
    m.identity = { ...m.identity, saveNo };
    const prepared = m.session.prepareSave(m.screen, saveNo);
    if (fail) return false;
    const day = Math.floor(this.time / DAY);
    if (m.disk && day > m.lastBackupDay) {
      // 已知限制（隨機測試預設不模擬，backupUntracked）：舊版程式改過、還沒蓋戳記的資料檔被備份起來，
      // 之後「載入最近備份」時，那些變動會用新的代號再蓋一次戳記；如果它們已經用舊代號同步出去，券和完成次數會重複算。
      // 見 tests/syncConvergence.test.ts 的「已知限制」
      if (!m.disk.untracked || this.backupUntracked) m.backups.push(m.disk);
      m.lastBackupDay = day;
    }
    m.disk = { text: stringifyDataFile(prepared.payload), ops: new Set(m.memOps) };
    check(m.session.commit(prepared.seq), `${m.name}：commit 失敗`);
    m.identity = { ...m.identity, lastCommittedClock: m.session.committedState.meta.clock };
    m.dirty = false;
    if (m.backups.length > 8) m.backups.shift();
    return true;
  }

  /** 開檔（重新啟動、當機之後）：照資料檔和身分檔建立 session；換了代號時先寫身分檔（A33） */
  load(m: Machine, forceRotate = false): void {
    check(m.disk, `${m.name}：沒有資料檔可以開`);
    const parsed = JSON.parse(m.disk.text) as unknown;
    const identity: SyncIdentity = {
      deviceId: m.identity.deviceId, saveNo: m.identity.saveNo, lastCommittedClock: this.useClockFloor ? m.identity.lastCommittedClock : null, ...(forceRotate ? { forceRotate: true } : {}),
    };
    const r = SyncSession.fromLoaded(parsed, identity, this.sessionOptions(m));
    check(r.status === 'active', () => `${m.name}：開檔結果是 ${r.status}`);
    if (r.status !== 'active') return;
    if (r.rotation) {
      m.rotations.push({ reason: r.rotation.reason, from: r.rotation.oldDeviceId, to: r.rotation.newDeviceId });
      m.identity = { ...m.identity, deviceId: r.rotation.newDeviceId, lastUploaded: null };
    }
    m.session = r.session;
    m.screen = r.data;
    check(r.data.cloudConfig.url === m.url, `${m.name}：開檔後雲端設定不是這台的`);
    m.memOps = new Set(m.disk.ops);
    m.dirty = r.loadChanged;
    if (m.dirty) this.save(m);
  }

  crash(m: Machine): void {
    m.session = null;
    m.screen = null;
    this.load(m);
  }

  /** 同步途中發現別台在用這台的代號（或自己的雲端檔不是上次上傳的）：在記憶體裡換代號（不丟掉還沒存的變動） */
  private rotateNow(m: Machine, reason: string): void {
    const session = m.session as SyncSession;
    const parsed = { ...(m.screen as Data), _sync: session.head };
    const r = SyncSession.fromLoaded(parsed, { deviceId: m.identity.deviceId, saveNo: m.identity.saveNo, forceRotate: true }, this.sessionOptions(m));
    check(r.status === 'active' && r.rotation, `${m.name}：同步時換代號失敗`);
    if (r.status !== 'active' || !r.rotation) return;
    m.rotations.push({ reason, from: r.rotation.oldDeviceId, to: r.rotation.newDeviceId });
    m.identity = { ...m.identity, deviceId: r.rotation.newDeviceId, lastUploaded: null };
    m.session = r.session;
    m.screen = r.data;
    m.dirty = true;
    this.save(m);
  }

  // ---- 編輯 ----

  /** 記下一個操作（before → after 的效果），回傳操作編號 */
  recordOp(m: Machine, kind: string, before: object, after: object, known: OpSet, deviceId: string, meta: OpMeta): number {
    const id = ++this.opSeq;
    this.ops.set(id, { id, machine: m.name, deviceId, kind, known: new Set(known), ...describeOp(before, after, meta) });
    return id;
  }

  ctx(m: Machine, rng: Rng, old = false): EditCtx {
    return { rng, now: () => this.now(m), uuid: () => fakeUuid(rng), pomodoros: m.pomodoros, ...(old ? { old: true } : {}) };
  }

  /** 在畫面上做一個操作（還沒存檔） */
  edit(m: Machine, name: string, rng: Rng): boolean {
    const fn = EDIT_OPS[name];
    check(fn, `沒有這個操作：${name}`);
    return this.apply(m, name, (d) => fn(d, this.ctx(m, rng)));
  }

  /** 在畫面上做一個自訂的操作（固定情境的測試用；還沒存檔） */
  apply(m: Machine, kind: string, fn: (d: Data) => Data | null): boolean {
    if (!m.session || !m.screen) return false;
    const before = m.screen;
    const after = fn(before);
    if (!after || after === before) return false;
    const id = this.recordOp(m, kind, before, after, m.memOps, m.session.deviceId, m.session.head);
    m.screen = m.session.derive(before, after);
    m.memOps = union(m.memOps, new Set([id]));
    m.dirty = true;
    return true;
  }

  /** 舊版程式（已安裝的版本）改資料檔：_sync 原封不動，完成次數最少到 0；新版要先關掉 */
  oldVersionEdit(m: Machine, rng: Rng): void {
    if (!m.session) return;
    if (m.dirty) this.save(m);
    m.session = null;
    m.screen = null;
    const disk = m.disk as DiskState;
    const parsed = JSON.parse(disk.text) as Record<string, unknown>;
    const data = normalizeData(parsed);
    let next: Data | null = null;
    let kind = '';
    for (let i = 0; i < 4 && !next; i++) {
      kind = rng.pick(OLD_VERSION_OPS);
      next = EDIT_OPS[kind](data, this.ctx(m, rng, true));
    }
    if (next) {
      const shared = parsed._sync as SyncMetaShared;
      const id = this.recordOp(m, `old:${kind}`, stripSyncMeta(data), stripSyncMeta(next), disk.ops, String(shared.deviceId), shared as SyncMetaShared & { base?: object });
      m.disk = { text: JSON.stringify(next, null, 2), ops: union(disk.ops, new Set([id])), untracked: true };
    }
    this.load(m);
  }

  /** 整份還原（第 6 節）：先同步，把目標內容經過 mergeIncomingData 換進畫面，差異當成現在做的新變動 */
  wholeRestore(m: Machine, rng: Rng, snapshotText?: string): void {
    if (!m.session || !m.screen) return;
    this.sync(m);
    if (!m.session || !m.screen) return;
    const sources: string[] = [...m.backups.map((b) => b.text), ...this.cloudHistory.slice(-6), JSON.stringify(this.initial)];
    const snapshot = JSON.parse(snapshotText ?? rng.pick(sources)) as unknown;
    const before = m.screen;
    const target = mergeIncomingData(before, snapshot);
    const id = this.recordOp(m, 'wholeRestore', before, target, m.memOps, m.session.deviceId, m.session.head);
    m.screen = m.session.derive(before, target);
    m.memOps = union(m.memOps, new Set([id]));
    m.dirty = true;
    this.save(m);
    if (rng.chance(0.5)) this.sync(m);
  }

  /** 載入最近備份（資料檔壞掉時）：換成舊的資料檔，強制換代號（A4） */
  restoreStaleBackup(m: Machine, rng: Rng): void {
    if (m.backups.length === 0 || !m.session) return;
    const i = rng.int(m.backups.length);
    m.disk = m.backups[i];
    m.backups = m.backups.slice(0, i + 1);
    m.session = null;
    m.screen = null;
    this.load(m, true);
  }

  /** 把整台機器（資料檔＋本機身分檔）複製到另一台，兩台都繼續用 */
  cloneMachine(m: Machine): Machine | null {
    if (this.clone || this.machines.length >= this.maxMachines || !m.session || !m.disk) return null;
    if (m.dirty) this.save(m);
    const copy = this.addMachine(m.offset + 7 * 60_000);
    copy.identity = { ...m.identity };
    copy.disk = m.disk;
    // 複製過去的資料檔（和備份）裡是原本那台的雲端設定；模擬裡換成這台自己的，最後才能檢查只屬於這台的欄位沒被別台蓋掉
    const relabel = (d: DiskState): DiskState => {
      const parsed = JSON.parse(d.text) as Record<string, unknown>;
      return { ...d, text: stringifyDataFile({ ...parsed, cloudConfig: { ...(parsed.cloudConfig as object), url: copy.url } }) };
    };
    copy.backups = m.backups.map(relabel);
    copy.disk = relabel(m.disk);
    this.clone = { deviceId: m.identity.deviceId, original: m.name, copy: copy.name, atOp: this.opSeq };
    this.load(copy);
    check(copy.session?.deviceId === m.identity.deviceId, '複製的機器開檔時不該換代號（身分檔也一起複製了）');
    return copy;
  }

  // ---- 雲端 ----

  /** 讀得到的雲端檔（visible 決定列表裡看得到哪些；時鐘超前一年以上的擋掉） */
  readableFiles(m: Machine, visible: (id: string) => boolean, skip: string | null, notices: SyncNotice[] = []) {
    const out: { id: string; doc: CloudDoc; ops: OpSet }[] = [];
    for (const [id, f] of [...this.cloud.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (id === skip || !visible(id)) continue;
      const doc = JSON.parse(f.text) as CloudDoc;
      const blocked = detectAbsurdClock(`${id}.lsync`, doc._sync, this.now(m));
      if (blocked) {
        notices.push(blocked);
        continue;
      }
      out.push({ id, doc, ops: f.ops });
    }
    return out;
  }

  /**
   * 上傳：只上傳已經寫進資料檔的狀態（committed，S1-3b）；代號還沒寫進資料檔（剛換代號、還沒存成功）時不傳。
   * interrupt：'beforeMove' 上傳到 .tmp 就當機（正式檔沒變）；'afterMove' 改名完成、還沒記下上傳的內容就當機。
   */
  upload(m: Machine, interrupt?: 'beforeMove' | 'afterMove'): boolean | 'crash' {
    if (!m.session || !m.disk) return false;
    const meta = m.session.committedState.meta;
    if (meta.deviceId !== m.session.deviceId) return false;
    const text = JSON.stringify({ ...meta.base, _sync: toSharedMeta(meta) });
    const cur = this.cloud.get(meta.deviceId);
    if (cur?.text === text) {
      m.identity = { ...m.identity, lastUploaded: text };
      return false;
    }
    if (interrupt === 'beforeMove') return 'crash';
    if (cur) this.cloudHistory.push(cur.text);
    this.cloud.set(meta.deviceId, { text, saveNo: meta.saveNo, ops: m.disk.ops });
    for (const op of m.disk.ops) this.uploaded.add(op);
    if (interrupt === 'afterMove') return 'crash';
    m.identity = { ...m.identity, lastUploaded: text };
    return true;
  }

  /**
   * 同步（引擎流程的模擬）：
   * 1. 有還沒存的變動先存檔
   * 2. 自己的雲端檔存檔序號比這台已寫進資料檔的大、或不是這台上次上傳的那份 → 換代號（A4；複製出來的機器在這裡被抓到）
   * 3. 讀別台的檔（visible 決定列表看得到哪些；時鐘超前一年以上的擋掉，A3）
   * 4. session.sync；有變動才 install（A46）再存檔
   * 5. 上傳已經寫進資料檔的狀態
   */
  sync(m: Machine, options: { visible?: (id: string) => boolean; interrupt?: 'beforeMove' | 'afterMove' } = {}): SyncReport {
    const report: SyncReport = { rotated: false, changed: false, saved: false, uploaded: false, notices: [] };
    if (!m.session || !m.screen || m.offline > 0) return report;
    if (m.dirty) report.saved = this.save(m) || report.saved;
    const own = this.cloud.get(m.session.deviceId);
    const committed = m.session.committedState.meta;
    if (own && (own.saveNo > committed.saveNo || own.text !== m.identity.lastUploaded)) {
      this.rotateNow(m, own.saveNo > committed.saveNo ? 'cloudSaveNoAhead' : 'cloudNotLastUploaded');
      report.rotated = true;
      report.saved = true;
    }
    const session = m.session as SyncSession;
    const files = this.readableFiles(m, options.visible ?? (() => true), session.deviceId, report.notices);
    const basis = m.screen as Data;
    const r = session.sync(basis, files.map((f) => f.doc), { offsetMinutes: TZ });
    report.notices.push(...r.notices);
    m.memOps = this.withRescues(m, union(m.memOps, ...files.map((f) => f.ops)), r.notices, session.deviceId);
    if (r.changed) {
      report.changed = true;
      m.screen = session.install(withLocalOnly(r.content, basis as unknown as Record<string, unknown>) as unknown as Data, r.meta);
      m.dirty = true;
      report.saved = this.save(m) || report.saved;
      checkNoDuplicateIds(m.screen, `${m.name} 同步後`);
    }
    const up = this.upload(m, options.interrupt);
    if (up === 'crash') this.crash(m);
    else report.uploaded = up;
    return report;
  }

  /**
   * 救回被刪掉的上層紀錄（keptAfterRemoteDelete）：當成這台現在做的「建立」，活著／刪除的檢查會用到。
   * ops 是合併後的資料含有的操作；回傳加上這些救回操作的集合
   */
  withRescues(m: Machine, ops: OpSet, notices: readonly SyncNotice[], deviceId: string): OpSet {
    const out = new Set(ops);
    for (const n of notices) {
      if (n.kind !== 'keptAfterRemoteDelete') continue;
      const id = ++this.opSeq;
      this.ops.set(id, {
        id, machine: m.name, deviceId, kind: 'rescue', known: new Set(out), tickets: 0, counts: new Map(),
        created: [n.record], removed: [], removedHistoryTask: new Map(), writes: new Map(),
      });
      out.add(id);
    }
    return out;
  }

  // ---- 隨機步驟 ----

  machineFor(step: Step): Machine {
    return this.machines[step.dev % this.machines.length];
  }

  exec(step: Step): void {
    const rng = createRng(step.seed);
    this.time += 1000 * (1 + rng.int(120));
    for (const x of this.machines) if (x.offline > 0) x.offline -= 1;
    const m = this.machineFor(step);
    const [kind, arg] = step.kind.split(':');
    switch (kind) {
      case 'edit':
        if (this.edit(m, arg, rng) && rng.chance(0.6)) this.save(m);
        break;
      case 'save':
        if (m.dirty) this.save(m);
        break;
      case 'saveFail':
        if (m.dirty) this.save(m, true);
        break;
      case 'sync':
        this.sync(m);
        break;
      case 'syncPartial': {
        const ids = [...this.cloud.keys()];
        const hidden = new Set(rng.shuffle(ids).slice(0, 1 + rng.int(Math.max(1, ids.length - 1))));
        this.sync(m, { visible: (id) => !hidden.has(id) });
        break;
      }
      case 'syncBeforeMove':
        this.sync(m, { interrupt: 'beforeMove' });
        break;
      case 'syncAfterMove':
        this.sync(m, { interrupt: 'afterMove' });
        break;
      case 'offline':
        m.offline = 2 + rng.int(12);
        break;
      case 'crash':
        if (m.disk) this.crash(m);
        break;
      case 'crashMidSave':
        // 身分檔的存檔序號已經加 1，資料檔還沒寫就當機（下次開檔換代號）
        if (m.disk) {
          m.identity = { ...m.identity, saveNo: m.identity.saveNo + 1 };
          this.crash(m);
        }
        break;
      case 'staleBackup':
        this.restoreStaleBackup(m, rng);
        break;
      case 'wholeRestore':
        this.wholeRestore(m, rng);
        break;
      case 'oldVersion':
        this.oldVersionEdit(m, rng);
        break;
      case 'clockBack':
        m.offset -= (1 + rng.int(30)) * 60_000;
        break;
      case 'nextDay':
        this.time += (6 + rng.int(30)) * 3600_000;
        break;
      case 'join':
        if (this.machines.length < this.maxMachines) this.join(this.addMachine((rng.int(21) - 10) * 60_000));
        break;
      case 'clone':
        this.cloneMachine(m);
        break;
      default:
        throw new HarnessError(`不認得的步驟：${step.kind}`);
    }
  }

  // ---- 收斂與檢查 ----

  /** 每台輪流（隨機順序）和雲端同步，rounds 輪；全部上線、全部看得到 */
  converge(rounds = 2, rng: Rng = createRng(this.seed ^ 0xc0ffee)): SyncReport[] {
    for (const m of this.machines) m.offline = 0;
    const out: SyncReport[] = [];
    for (let r = 0; r < rounds; r++) for (const m of rng.shuffle(this.machines)) out.push(this.sync(m));
    return out;
  }

  /** 最後集合：所有機器的操作集合（收斂後應該都一樣） */
  finalOps(): OpSet {
    return new Set(this.machines[0].memOps);
  }

  /** 收斂後的所有檢查（見 checkConverged） */
  checkAll(lastRound: SyncReport[]): CheckStats {
    return checkConverged(this, lastRound);
  }
}

// ---------------------------------------------------------------------------
// 檢查
// ---------------------------------------------------------------------------

/** 同一個集合的各清單裡，同一個 id 只出現一次 */
export function checkNoDuplicateIds(data: object, where: string): void {
  const content = data as Record<string, unknown>;
  for (const def of COLLECTION_LIST) {
    const seen = new Map<string, string>();
    for (const path of listPathsOf(def, content)) {
      const list = listAt(content, path);
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!isObj(item) || typeof item.id !== 'string') continue;
        const id = item.id;
        check(!seen.has(id), () => `${where}：${def.name} ${id} 同時在 ${seen.get(id)} 和 ${path}`);
        seen.set(id, path);
      }
    }
  }
}

/** 資料本身該有的規則（A6、A21、A44、Q13、第 5 節） */
export function checkDomainInvariants(content: Data, meta: Pick<SyncMetaShared, 'created'>, notices: readonly SyncNotice[], where: string): void {
  checkNoDuplicateIds(content, where);
  const pr = content.subTasks.filter((t) => t.isPriority).map((t) => t.priorityOrder).sort((a, b) => num(a) - num(b));
  check(pr.every((o, i) => o === i + 1), () => `${where}：優先順位不是 1..n：${JSON.stringify(pr)}`);
  for (const t of content.archivedSubTasks) check(!t.isPriority && !t.priorityOrder, () => `${where}：已歸檔的任務 ${t.id} 還是優先任務`);
  const active = new Set(content.majorTasks.map((p) => p.id));
  const archived = new Set(content.archivedTasks.map((p) => p.id));
  for (const t of content.subTasks) {
    check(!t.majorTaskId || !archived.has(t.majorTaskId), () => `${where}：進行中的任務 ${t.id} 屬於已完成的計畫（Q13）`);
  }
  for (const t of content.archivedSubTasks) {
    check(!t.archivedWithPlanId || !active.has(t.archivedWithPlanId), () => `${where}：跟著計畫收起來的任務 ${t.id}，計畫卻在進行中（Q13）`);
  }
  for (const t of allTasks(content)) {
    check(!t.majorTaskId || active.has(t.majorTaskId) || archived.has(t.majorTaskId), () => `${where}：任務 ${t.id} 的計畫不在了`);
  }
  const taskIds = new Set(allTasks(content).map((t) => t.id));
  for (const h of content.taskHistory) check(!h.taskId || taskIds.has(h.taskId), () => `${where}：完成紀錄 ${h.id} 的任務 ${h.taskId} 不在了`);
  // A44：一次性任務有轉換後建立、本身類型不是重複任務的完成紀錄 ⇒ 已完成
  const archivedById = new Map(content.archivedSubTasks.map((t) => [t.id, t]));
  for (const h of content.taskHistory) {
    if (!h.taskId || REPEATING.includes(h.type) || !Object.prototype.hasOwnProperty.call(meta.created, `taskHistory:${h.id}`)) continue;
    const task = allTasks(content).find((t) => t.id === h.taskId);
    if (!task || REPEATING.includes(task.type)) continue;
    const a = archivedById.get(task.id);
    check(a && a.completed === true && !a.archivedWithPlanId, () => `${where}：一次性任務 ${task.id} 有完成紀錄 ${h.id}，卻不是已完成（A44）`);
  }
  for (const k of INDICATORS) {
    if (content.goals[k].length <= MAX_GOALS_PER_INDICATOR) continue;
    check(notices.some((n) => n.kind === 'goalsOverLimit' && n.indicatorId === k), () => `${where}：${k} 有 ${content.goals[k].length} 個目標，卻沒有 goalsOverLimit 提示`);
  }
}

const sharedWithoutOwn = (meta: SyncMetaLocal) => {
  const { deviceId: _d, saveNo: _s, retired: _r, ...rest } = toSharedMeta(meta);
  return rest;
};

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

export interface CheckStats {
  a8Events: number;
  clone: boolean;
  rotations: number;
  machines: number;
  ops: number;
  finalOps: number;
}

/** 這筆紀錄（同步資訊裡）的「這一輩子」從什麼時候開始 */
function lifeOf(meta: SyncMetaShared, key: string): string {
  const born = Object.prototype.hasOwnProperty.call(meta.created, key) ? meta.created[key] : meta.floor;
  const revive = meta.stamps[key]?.[REVIVAL_STAMP];
  return revive !== undefined && revive > born ? revive : born;
}

/**
 * 收斂後（每台同步兩輪之後）的檢查：
 * - 每台的畫面、base、資料檔、雲端檔內容完全一樣（含清單順序），同步資訊（扣掉各台自己的代號、序號、退役代號）也一樣
 * - 雲端檔任何順序合併結果逐字相同，而且等於收斂後的內容
 * - 整理是冪等的；normalizeData 不改合併後的資料
 * - 資料本身的規則、各台只屬於這台的欄位沒被動到、裝置代號各不相同
 * - 帳本、活著／刪除、只有一台寫過的欄位
 */
export function checkConverged(w: World, lastRound: SyncReport[]): CheckStats {
  const ms = w.machines;
  for (const m of ms) check(m.session && m.screen && m.disk && !m.dirty, `${m.name}：收斂後沒有 session 或還有沒存的變動`);
  const first = ms[0];
  const content = syncContentOf(first.screen as Data);
  const contentJson = canonicalJson(content);
  const metaJson = canonicalJson(sharedWithoutOwn((first.session as SyncSession).head));
  const ids = new Map<string, string>();
  for (const m of ms) {
    const s = m.session as SyncSession;
    check(canonicalJson(syncContentOf(m.screen as Data)) === contentJson, () => `${m.name} 的內容和 ${first.name} 不同`);
    check(canonicalJson(s.head.base) === contentJson, () => `${m.name} 的 base 和畫面不同`);
    check(canonicalJson(sharedWithoutOwn(s.head)) === metaJson, () => `${m.name} 的同步資訊和 ${first.name} 不同`);
    check(s.committedState.meta === s.head || canonicalJson(toSharedMeta(s.committedState.meta)) === canonicalJson(toSharedMeta(s.head)), () => `${m.name}：資料檔不是最新的同步資訊`);
    const disk = JSON.parse((m.disk as DiskState).text) as Record<string, unknown>;
    check(canonicalJson(syncContentOf(stripSyncMeta(disk))) === contentJson, () => `${m.name} 的資料檔內容和畫面不同`);
    check((m.screen as Data).cloudConfig.url === m.url, () => `${m.name} 的雲端設定被換掉了`);
    // 同一個代號只有一種情況可以：被複製的兩台在複製之後都沒有寫過東西（內容完全一樣，上面已經檢查），還沒被抓到
    const other = ids.get(s.deviceId);
    const clonePair = !!w.clone && s.deviceId === w.clone.deviceId && [w.clone.original, w.clone.copy].sort().join() === [other, m.name].sort().join();
    check(other === undefined || clonePair, () => `${m.name} 和 ${other} 用同一個裝置代號 ${s.deviceId}`);
    ids.set(s.deviceId, m.name);
    check(canonicalJson([...m.memOps].sort((a, b) => a - b)) === canonicalJson([...first.memOps].sort((a, b) => a - b)), () => `${m.name} 的操作集合和 ${first.name} 不同`);
    const file = w.cloud.get(s.deviceId);
    check(file && file.text === m.identity.lastUploaded, () => `${m.name} 的最新狀態沒有上傳`);
  }

  // 雲端檔：不含只屬於這台的欄位；任何順序合併結果相同，而且等於收斂後的內容
  const docs = [...w.cloud.values()].map((f) => JSON.parse(f.text) as CloudDoc);
  for (const doc of docs) check(!('cloudConfig' in doc) && !('rewardFolderPath' in doc), '雲端檔裡有只屬於這台的欄位');
  const exact = (d: readonly CloudDoc[]) => {
    const j = joinDocs(d);
    return JSON.stringify({ content: j.content, meta: j.meta, dropped: j.dropped });
  };
  const expected = exact(docs);
  const perms = docs.length <= 4 ? permutations(docs) : Array.from({ length: 24 }, (_, i) => createRng(w.seed + i).shuffle(docs));
  for (const p of perms) check(exact(p) === expected, '雲端檔換個順序合併，結果不同');
  const joined = joinDocs(docs);
  check(canonicalJson(joined.content) === contentJson, '所有雲端檔合併的內容不等於收斂後的內容');
  check(joined.dropped.length === 0, () => `收斂後還有要救回的紀錄：${joined.dropped.map((d) => d.key).join(', ')}`);

  // 整理冪等、normalizeData 不改
  const meta = (first.session as SyncSession).head;
  const fx = postMergeFixups(content, [], meta);
  check(!fx.changed, '收斂後的內容再整理一次會變');
  check(canonicalJson(syncContentOf(normalizeData(content))) === contentJson, 'normalizeData 會改收斂後的內容');

  const data = content as unknown as Data;
  const notices = lastRound.flatMap((r) => r.notices);
  checkDomainInvariants(data, meta, notices, '收斂後');

  // 刪除記號和活著的紀錄（A5、A39）：活著的紀錄這一輩子一定比刪除記號新
  const live = indexRecords(content);
  for (const [key, marks] of Object.entries(meta.deleted)) {
    const d = effectiveDeletion(marks);
    if (live.has(key) && d !== null) check(lifeOf(meta, key) > d, () => `${key} 活著，但刪除記號比它這一輩子新`);
  }

  const F = w.finalOps();
  for (const op of w.uploaded) check(F.has(op), () => `操作 ${op}（${w.ops.get(op)?.kind}）上傳過，最後卻不見了`);
  const a8 = checkLedger(w, F, data);
  checkLiveness(w, F, live);
  checkSingleWriter(w, F, live);
  return {
    a8Events: a8,
    clone: !!w.clone,
    rotations: ms.reduce((n, m) => n + m.rotations.length, 0),
    machines: ms.length,
    ops: w.ops.size,
    finalOps: F.size,
  };
}

/** 兩個操作是不是同時（彼此都不知道對方） */
const concurrent = (a: OpInfo, b: OpInfo) => !a.known.has(b.id) && !b.known.has(a.id);

/**
 * 帳本（A7）：
 * - 券數、每個任務的完成次數＝起始值＋最後集合裡每個操作的變化（每個操作只算一次，不多不少）
 *   唯一的例外是複製出來的機器：兩台用同一個代號時，同一格計數器只會留一台的版本（見 cloneAlternatives）
 * - 轉換後建立的重複任務：完成次數＝留下來的完成紀錄數。
 *   允許不一致的只有 A8：同一筆完成紀錄（或同一個任務）被兩台在同步前各自撤銷／刪除；這裡把這種情況找出來、只放過這些任務
 * 回傳找到幾件 A8
 */
function checkLedger(w: World, F: OpSet, data: Data): number {
  const ops = [...F].filter((id) => id !== 0).map((id) => w.ops.get(id) as OpInfo);
  const clone = w.clone;
  /**
   * 某個計數器的期望值。複製出來的兩台在被抓到之前都用同一個代號的格子，合併時那一格只留最新的版本，
   * 之後那一台又從留下來的值繼續加減，所以那段期間用共同代號的操作只會算到其中一部分：
   * 這些操作的變化允許是任何一個子集合的和（其他操作還是每個剛好算一次）
   */
  const expectedFor = (start: number, delta: (op: OpInfo) => number): number[] => {
    let sum = start;
    let sides = new Set<number>([0]);
    for (const op of ops) {
      const d = delta(op);
      if (d === 0) continue;
      if (clone && op.deviceId === clone.deviceId && op.id > clone.atOp) {
        const next = new Set(sides);
        for (const s of sides) if (next.size < 5000) next.add(s + d);
        sides = next;
      } else sum += d;
    }
    return [...sides].map((s) => sum + s).sort((a, b) => a - b);
  };
  const tickets = num(data.lotteryTickets);
  const exp = expectedFor(w.startTickets, (op) => op.tickets);
  check(exp.includes(tickets), () => `抽卡券帳本對不上：實際 ${tickets}，期望 ${exp.join(' 或 ')}`);

  // A8：同一筆紀錄被兩個同時的操作刪掉
  const removers = new Map<string, OpInfo[]>();
  for (const op of ops) for (const k of op.removed) if (k.startsWith('taskHistory:') || k.startsWith('task:')) (removers.get(k) ?? removers.set(k, []).get(k))?.push(op);
  const a8Tasks = new Set<string>();
  let a8 = 0;
  for (const [k, list] of removers) {
    const dup = list.some((x, i) => list.some((y, j) => j > i && concurrent(x, y)));
    if (!dup) continue;
    a8 += 1;
    if (k.startsWith('task:')) a8Tasks.add(k);
    for (const op of list) {
      const t = op.removedHistoryTask.get(k);
      if (t) a8Tasks.add(`task:${t}`);
    }
  }
  // 複製期間兩台都改過的任務：計數器只留一台的版本，完成次數不一定等於紀錄數
  const cloneTouched = new Set<string>();
  if (clone) for (const op of ops) if (op.deviceId === clone.deviceId && op.id > clone.atOp) for (const k of op.counts.keys()) cloneTouched.add(k);

  const created = new Set(ops.flatMap((op) => op.created));
  const historyCount = new Map<string, number>();
  for (const h of data.taskHistory) if (h.taskId) historyCount.set(`task:${h.taskId}`, (historyCount.get(`task:${h.taskId}`) ?? 0) + 1);
  for (const t of allTasks(data)) {
    const key = `task:${t.id}`;
    const count = num(t.completionCount);
    const e = expectedFor(w.startCounts.get(key) ?? 0, (op) => op.counts.get(key) ?? 0);
    check(e.includes(count), () => `任務 ${t.id} 的完成次數帳本對不上：實際 ${count}，期望 ${e.join(' 或 ')}`);
    if (!REPEATING.includes(t.type) || !created.has(key) || w.startCounts.has(key)) continue;
    if (a8Tasks.has(key) || cloneTouched.has(key)) continue;
    const records = historyCount.get(key) ?? 0;
    check(count === records, () => `任務 ${t.id}（轉換後建立）的完成次數 ${count} 不等於留下來的完成紀錄數 ${records}，也不是 A8 的情況`);
  }
  return a8;
}

/**
 * 活著／刪除（A5、A39、A42）：
 * - 最後集合裡有操作建立（或帶回來）、而且沒有任何操作刪掉的紀錄，一定活著
 * - 最後集合裡有操作 d 刪掉、而且每個建立、帶回、救回它的操作 d 都知道（刪除在它們之後）的紀錄：一定不在。
 *   和刪除同時的一般修改不會讓它復活。
 *   「救回」（同步時因為底下有刪除那一方不知道的新子紀錄而把上層紀錄留下，keptAfterRemoteDelete）算是同步的那台做的建立：
 *   它和之後別台同時的刪除是並行的，可能贏（例如子紀錄後來被刪掉，救回來的上層還是留著，A42）
 */
function checkLiveness(w: World, F: OpSet, live: RecordIndex): void {
  const ops = [...F].filter((id) => id !== 0).map((id) => w.ops.get(id) as OpInfo);
  const creators = new Map<string, OpInfo[]>();
  const removers = new Map<string, OpInfo[]>();
  for (const op of ops) {
    for (const k of op.created) (creators.get(k) ?? creators.set(k, []).get(k))?.push(op);
    for (const k of op.removed) (removers.get(k) ?? removers.set(k, []).get(k))?.push(op);
  }
  const initial = indexRecords(syncContentOf(w.initial));
  for (const k of new Set([...creators.keys(), ...initial.keys()])) {
    if (k.startsWith('@') || removers.has(k)) continue;
    check(live.has(k), () => `${k} 沒有被任何操作刪掉，最後卻不見了`);
  }
  for (const [k, list] of removers) {
    const makers = creators.get(k) ?? [];
    const clear = list.filter((d) => makers.every((c) => d.known.has(c.id)));
    check(clear.length === 0 || !live.has(k), () => `${k} 已經被刪掉（${clear.map((d) => `${d.machine}#${d.id} ${d.kind}`).join('、')}），刪除的那一方知道每一次建立、帶回、救回，它卻還活著`);
  }
}

/** 只有一台機器寫過的欄位，最後要是它最後寫的值（A7） */
function checkSingleWriter(w: World, F: OpSet, live: RecordIndex): void {
  const writes = new Map<string, OpInfo[]>();
  const touched = new Set<string>();
  for (const id of F) {
    if (id === 0) continue;
    const op = w.ops.get(id) as OpInfo;
    for (const k of op.writes.keys()) (writes.get(k) ?? writes.set(k, []).get(k))?.push(op);
    for (const k of op.removed) touched.add(k);
  }
  for (const [wk, list] of writes) {
    const [key, field] = wk.split('|');
    if (!live.has(key) || touched.has(key)) continue;
    if (new Set(list.map((op) => op.machine)).size !== 1) continue;
    const last = list.reduce((a, b) => (b.id > a.id ? b : a));
    const rec = live.get(key)?.record;
    const value = isObj(rec) ? rec[field] : undefined;
    check(deepEqual(value, last.writes.get(wk)), () => `${key}.${field} 只有 ${last.machine} 寫過，最後應該是 #${last.id}（${last.kind}）寫的 ${JSON.stringify(last.writes.get(wk))}，實際是 ${JSON.stringify(value)}`);
  }
}

// ---------------------------------------------------------------------------
// 產生步驟、執行、縮小
// ---------------------------------------------------------------------------

const STEP_WEIGHTS: [string, number][] = [
  ['edit', 60], ['save', 7], ['sync', 10], ['syncPartial', 4], ['syncBeforeMove', 1.5], ['syncAfterMove', 1.5], ['offline', 2],
  ['crash', 2.5], ['crashMidSave', 1], ['saveFail', 1], ['staleBackup', 1.5], ['wholeRestore', 1.2], ['oldVersion', 1.5],
  ['clockBack', 1.5], ['nextDay', 2.5], ['join', 0.5], ['clone', 0.5],
];

function weighted(rng: Rng, entries: readonly [string, number][]): string {
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let x = rng.next() * total;
  for (const [name, w] of entries) {
    x -= w;
    if (x < 0) return name;
  }
  return entries[entries.length - 1][0];
}

const EDIT_ENTRIES = Object.entries(EDIT_WEIGHTS);

export interface Scenario {
  seed: number;
  options: WorldOptions;
  steps: Step[];
}

/** 一個種子的情境：幾台機器、要不要有超前很多的時鐘、隨機的步驟 */
export function generateScenario(seed: number, length: number): Scenario {
  const rng = createRng(seed * 2654435761);
  const options: WorldOptions = {
    machines: 2 + rng.int(2),
    ...(rng.chance(0.3) ? { farFutureMs: (100 + rng.int(200)) * DAY } : {}),
  };
  const steps: Step[] = [];
  for (let i = 0; i < length; i++) {
    let kind = weighted(rng, STEP_WEIGHTS);
    if (kind === 'edit') kind = `edit:${weighted(rng, EDIT_ENTRIES)}`;
    steps.push({ kind, dev: rng.int(4), seed: (seed * 7919 + i * 104729 + 1) >>> 0 });
  }
  return { seed, options, steps };
}

export interface RunResult {
  error: string | null;
  stats?: CheckStats;
}

/** 執行一個情境：所有步驟 → 每台同步兩輪（隨機順序）→ 檢查 → 再一輪不能寫任何東西 */
export function runScenario(sc: Scenario, steps: readonly Step[] = sc.steps): RunResult {
  try {
    const w = new World(sc.seed, sc.options);
    for (const step of steps) {
      w.log.push(`${step.kind}@${w.machineFor(step).name}`);
      w.exec(step);
    }
    const rounds = w.converge(2);
    const lastRound = rounds.slice(-w.machines.length);
    const stats = w.checkAll(lastRound);
    // 不再有變動：再一輪什麼都不寫、不傳
    for (const r of w.converge(1)) {
      check(!r.changed && !r.saved && !r.uploaded && !r.rotated, () => `收斂後再同步一輪還在變：${JSON.stringify({ ...r, notices: r.notices.length })}`);
    }
    return { error: null, stats };
  } catch (err) {
    const e = err as Error;
    return { error: `${e.name}: ${e.message}${e instanceof HarnessError ? '' : `\n${e.stack?.split('\n').slice(1, 6).join('\n')}`}` };
  }
}

/**
 * 縮小失敗的步驟清單（對半刪）：每次試著拿掉一段，還是失敗就留著拿掉後的清單；段落從一半開始，一直減半到一步。
 * 最多試 maxRuns 次。
 */
export function shrinkSteps(steps: readonly Step[], fails: (s: readonly Step[]) => boolean, maxRuns = 600): Step[] {
  let cur = [...steps];
  let runs = 0;
  for (let chunk = Math.max(1, Math.floor(cur.length / 2)); chunk >= 1 && runs < maxRuns; chunk = Math.floor(chunk / 2)) {
    let i = 0;
    while (i < cur.length && runs < maxRuns) {
      const cand = [...cur.slice(0, i), ...cur.slice(i + chunk)];
      runs += 1;
      if (cand.length < cur.length && fails(cand)) cur = cand;
      else i += chunk;
    }
    if (chunk === 1) break;
  }
  return cur;
}

/** 失敗訊息：種子、縮小過的步驟、錯誤 */
export function describeFailure(sc: Scenario, error: string): string {
  const shrunk = shrinkSteps(sc.steps, (s) => runScenario(sc, s).error !== null);
  const again = runScenario(sc, shrunk).error ?? error;
  const lines = shrunk.map((s, i) => `  ${i + 1}. ${s.kind} dev=${s.dev} seed=${s.seed}`);
  return [
    `同步收斂測試失敗：種子 ${sc.seed}（${JSON.stringify(sc.options)}），原本 ${sc.steps.length} 步，縮小成 ${shrunk.length} 步：`,
    ...lines,
    `錯誤：${again}`,
    `重現：runScenario({ seed: ${sc.seed}, options: ${JSON.stringify(sc.options)}, steps: ${JSON.stringify(shrunk)} })`,
  ].join('\n');
}
