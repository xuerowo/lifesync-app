import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { isDeepStrictEqual } from 'node:util';
import { completeTask, deletePlan, deleteTask, revertTaskCompletion } from '../src/domain/taskActions.ts';
import type { TaskActionData } from '../src/domain/taskActions.ts';
import { addHistoryRecord, deleteHistoryRecords, revertStoppedTaskRecord } from '../src/domain/taskHistory.ts';
import { actualTicketDeduction, deleteMajorTaskMessage, deleteSubTaskMessage, historyRemovalImpact, revertCompletionMessage } from '../src/domain/confirmations.ts';
import { completionRewardTickets, isStoppedTask, priorityAfterCompletion, renumberPriorityTasks } from '../src/domain/tasks.ts';
import { localStampedIsoFromUtcIso } from '../src/domain/dates.ts';
import { getLocalISOString } from '../src/utils/index.ts';
import type { ArchivedSubTask, MajorTask, SubTask, TaskHistoryRecord, TaskType } from '../src/types/data.ts';

// ===========================================================================
// 舊程式的原樣複製（對照組）
//
// 下面是改版前寫在 src/contexts/AppDataContext.tsx 裡的 updater 內容，以及當時
// src/domain/taskHistory.ts 的 revertStoppedTaskRecord（連同它用到的函式），逐字照抄；
// 只把 setTicketNotification 換成記進 notices、把 updateData 外層拿掉。
// 新的純函式（src/domain/taskActions.ts）在預設選項下必須和它們產生完全相同的資料與提示。
// ===========================================================================

type Data = TaskActionData;
interface Notice { count: number; type: 'loss' }

// ---- 舊 taskHistory.ts ----
const LEGACY_COUNTED_TYPES: readonly (TaskType | undefined)[] = ['daily', 'weekly', 'infinite'];
const legacyHasCompletionCount = (task: Pick<SubTask, 'type'> | null | undefined): boolean => LEGACY_COUNTED_TYPES.includes(task?.type);
type LegacyListName = 'subTasks' | 'archivedSubTasks';
interface LegacyCountChange { taskId: string; list: LegacyListName; task: SubTask | ArchivedSubTask; from: number; to: number }
function legacyFindCountedTask(data: Partial<Data> | null | undefined, taskId: string | undefined) {
  if (!taskId) return null;
  const active = (data?.subTasks || []).find((t) => t.id === taskId);
  if (active) return legacyHasCompletionCount(active) ? { list: 'subTasks' as const, task: active } : null;
  const archived = (data?.archivedSubTasks || []).find((t) => t.id === taskId);
  return archived && legacyHasCompletionCount(archived) ? { list: 'archivedSubTasks' as const, task: archived } : null;
}
const legacyCountOf = (task: Pick<SubTask, 'completionCount'> | null | undefined) => {
  const n = Number(task?.completionCount);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
};
function legacyCompletionCountChanges(
  data: Partial<Data> | null | undefined,
  records: readonly (Pick<TaskHistoryRecord, 'taskId'> | null | undefined)[] | null | undefined,
  delta: number,
): LegacyCountChange[] {
  const byTask = new Map<string, { taskId: string; list: LegacyListName; task: SubTask | ArchivedSubTask; times: number }>();
  for (const record of Array.isArray(records) ? records : []) {
    const found = legacyFindCountedTask(data, record?.taskId);
    if (!found) continue;
    const entry = byTask.get(found.task.id) || { taskId: found.task.id, list: found.list, task: found.task, times: 0 };
    entry.times += 1;
    byTask.set(found.task.id, entry);
  }
  return [...byTask.values()].map(({ times, ...rest }) => {
    const from = legacyCountOf(rest.task);
    return { ...rest, from, to: Math.max(0, from + delta * times) };
  });
}
function legacyApplyCountChanges(data: Partial<Data> | null | undefined, changes: LegacyCountChange[]) {
  const apply = <T extends SubTask>(list: T[], name: LegacyListName): T[] => {
    const targets = new Map(changes.filter((c) => c.list === name).map((c) => [c.taskId, c.to]));
    if (targets.size === 0) return list;
    return list.map((t) => (targets.has(t.id) ? { ...t, completionCount: targets.get(t.id) } : t));
  };
  return {
    subTasks: apply(data?.subTasks || [], 'subTasks'),
    archivedSubTasks: apply(data?.archivedSubTasks || [], 'archivedSubTasks'),
  };
}
function legacyDeleteHistoryRecords(data: Partial<Data> | null | undefined, recordIds: readonly string[]) {
  const ids = new Set(recordIds);
  const history = data?.taskHistory || [];
  const removed = history.filter((h) => ids.has(h?.id));
  const changes = legacyCompletionCountChanges(data, removed, -1);
  return {
    taskHistory: history.filter((h) => !ids.has(h?.id)),
    ...legacyApplyCountChanges(data, changes),
  };
}
function legacyRevertStoppedTaskRecord(data: Partial<Data> | null | undefined, taskId: string, recordId: string, deductTickets: boolean = false) {
  const record = (data?.taskHistory || []).find((h) => h?.id === recordId && h?.taskId === taskId);
  if (!record) return null;
  const ticketsDeducted = deductTickets ? completionRewardTickets(record) : 0;
  return {
    ...legacyDeleteHistoryRecords(data, [recordId]),
    lotteryTickets: Math.max(0, (data?.lotteryTickets || 0) - ticketsDeducted),
    ticketsDeducted,
  };
}

// ---- 舊 AppDataContext.tsx ----
function legacyApplyRevertTaskCompletion(prev: Data, id: string, skipTicketUpdate: boolean, recordId: string | undefined, notices: Notice[]): Data {
  const setTicketNotification = (n: Notice & { id: string }) => notices.push({ count: n.count, type: n.type });
  const targetArchivedTask = prev.archivedSubTasks.find(t => t.id === id);
  if (targetArchivedTask?.archivedWithPlanId) return prev;
  if (targetArchivedTask && isStoppedTask(targetArchivedTask) && !prev.subTasks.some(t => t.id === id)) {
    if (!recordId) return prev;
    const reverted = legacyRevertStoppedTaskRecord(prev, id, recordId, !skipTicketUpdate);
    if (!reverted) return prev;
    const { ticketsDeducted, ...changes } = reverted;
    if (ticketsDeducted > 0) {
      setTicketNotification({ count: ticketsDeducted, type: 'loss', id: 'x' });
    }
    return { ...prev, ...changes };
  }
  const isRestoringRepetitive = targetArchivedTask && (targetArchivedTask.type === 'daily' || targetArchivedTask.type === 'weekly');
  const historyIndex = isRestoringRepetitive ? -1 : prev.taskHistory.findIndex(h => (recordId ? h.id === recordId : h.taskId === id));
  if (recordId && !isRestoringRepetitive && historyIndex === -1) return prev;
  const newTaskHistory = [...prev.taskHistory];
  let ticketsToRecover = 0;

  if (historyIndex !== -1) {
    ticketsToRecover = completionRewardTickets(newTaskHistory[historyIndex]);
    newTaskHistory.splice(historyIndex, 1);
    if (!skipTicketUpdate && ticketsToRecover > 0) {
      setTicketNotification({ count: ticketsToRecover, type: 'loss', id: 'x' });
    }
  }

  const newTickets = (historyIndex !== -1 && !skipTicketUpdate)
    ? Math.max(0, (prev.lotteryTickets || 0) - ticketsToRecover)
    : (prev.lotteryTickets || 0);

  const dailyTask = prev.subTasks.find(t => t.id === id);
  if (dailyTask && (dailyTask.type === 'daily' || dailyTask.type === 'weekly' || dailyTask.type === 'infinite')) {
    const newCount = Math.max(0, (dailyTask.completionCount || 0) - 1);
    const remainingHistory = newTaskHistory.filter(h => h.taskId === id);
    const lastRecord = remainingHistory.length > 0 ? remainingHistory[0] : null;

    return {
      ...prev,
      lotteryTickets: newTickets,
      taskHistory: newTaskHistory,
      subTasks: prev.subTasks.map(t => t.id === id ? {
        ...t,
        completionCount: newCount,
        lastCompletedAt: lastRecord ? localStampedIsoFromUtcIso(lastRecord.completedAt) : null
      } : t)
    };
  }

  if (targetArchivedTask) {
    return {
      ...prev,
      lotteryTickets: newTickets,
      taskHistory: newTaskHistory,
      archivedSubTasks: prev.archivedSubTasks.filter(t => t.id !== id),
      subTasks: [...prev.subTasks, { ...targetArchivedTask, completed: false }]
    };
  }

  return { ...prev, lotteryTickets: newTickets, taskHistory: newTaskHistory };
}

function legacyDeleteSubTask(prev: Data, id: string, notices: Notice[]): Data {
  const setTicketNotification = (n: Notice & { id: string }) => notices.push({ count: n.count, type: n.type });
  const task = prev.subTasks.find(t => t.id === id) || prev.archivedSubTasks.find(t => t.id === id);
  const relevantHistory = prev.taskHistory.filter(h => h.taskId === id);
  const ticketsToRecover = relevantHistory.reduce((acc, h) => acc + completionRewardTickets(h), 0);
  const newTickets = Math.max(0, (prev.lotteryTickets || 0) - ticketsToRecover);

  if (ticketsToRecover > 0) {
    setTicketNotification({ count: ticketsToRecover, type: 'loss', id: 'x' });
  }

  let newSubTasks = prev.subTasks;
  if (task && task.isPriority) {
      newSubTasks = renumberPriorityTasks(prev.subTasks, id);
  }
  return {
    ...prev,
    lotteryTickets: newTickets,
    subTasks: newSubTasks.filter(t => t.id !== id),
    archivedSubTasks: prev.archivedSubTasks.filter(t => t.id !== id),
    taskHistory: prev.taskHistory.filter(h => h.taskId !== id)
  };
}

function legacyDeleteMajorTask(prev: Data, id: string, notices: Notice[]): Data {
  const setTicketNotification = (n: Notice & { id: string }) => notices.push({ count: n.count, type: n.type });
  const subTaskIdsToDelete: (string | undefined)[] = [
    ...prev.subTasks.filter(s => s.majorTaskId === id).map(s => s.id),
    ...prev.archivedSubTasks.filter(s => s.majorTaskId === id).map(s => s.id)
  ];
  const relevantHistory = prev.taskHistory.filter(h => subTaskIdsToDelete.includes(h.taskId));
  const ticketsToRecover = relevantHistory.reduce((acc, h) => acc + completionRewardTickets(h), 0);
  const newTickets = Math.max(0, (prev.lotteryTickets || 0) - ticketsToRecover);

  if (ticketsToRecover > 0) {
    setTicketNotification({ count: ticketsToRecover, type: 'loss', id: 'x' });
  }

  const remainingSubTasks = renumberPriorityTasks(prev.subTasks.filter(s => s.majorTaskId !== id));

  return {
    ...prev,
    majorTasks: prev.majorTasks.filter(t => t.id !== id),
    archivedTasks: prev.archivedTasks.filter(t => t.id !== id),
    lotteryTickets: newTickets,
    subTasks: remainingSubTasks,
    archivedSubTasks: prev.archivedSubTasks.filter(s => s.majorTaskId !== id),
    taskHistory: prev.taskHistory.filter(h => !subTaskIdsToDelete.includes(h.taskId))
  };
}

// completeSubTaskData 傳給 updateData 的 updater（task、majorTask、options、id 是外層閉包裡的值）
function legacyCompleteUpdater(
  prev: Data,
  id: string,
  task: SubTask,
  majorTask: MajorTask | undefined,
  options: { rewardTickets?: number; recordId?: string },
): Data {
  let newSubTasks = priorityAfterCompletion(prev.subTasks, id);
  let newArchivedSubTasks: ArchivedSubTask[] = [...prev.archivedSubTasks];

  const completionRecord: TaskHistoryRecord = {
    id: options.recordId || crypto.randomUUID(),
    taskId: task.id,
    title: task.title,
    majorTaskTitle: majorTask?.title || '獨立任務',
    indicatorId: task.indicatorId,
    completedAt: new Date().toISOString(),
    type: task.type,
    rewardTickets: completionRewardTickets(task, options)
  };

  if (task.type === 'daily' || task.type === 'weekly' || task.type === 'infinite') {
    newSubTasks = newSubTasks.map(t => t.id === id ? { ...t, completionCount: (t.completionCount || 0) + 1, lastCompletedAt: getLocalISOString() } : t);
    return { ...prev, subTasks: newSubTasks, taskHistory: [completionRecord, ...prev.taskHistory] };
  } else {
    const taskToArchive = newSubTasks.find(t => t.id === id);
    newSubTasks = newSubTasks.filter(t => t.id !== id);
    if (taskToArchive) {
       newArchivedSubTasks = [...newArchivedSubTasks, { ...taskToArchive, completed: true, completedAt: new Date().toISOString(), isPriority: false, priorityOrder: 0 }];
    }
    return { ...prev, subTasks: newSubTasks, archivedSubTasks: newArchivedSubTasks, taskHistory: [completionRecord, ...prev.taskHistory] };
  }
}

// ===========================================================================
// 新程式：和 AppDataContext 現在呼叫純函式的寫法相同
// ===========================================================================

const merge = (prev: Data, changes: Partial<Data> | null | undefined): Data => (changes ? { ...prev, ...changes } : prev);

function newRevert(prev: Data, id: string, skipTicketUpdate: boolean, recordId: string | undefined, notices: Notice[], clamp = true): Data {
  const result = revertTaskCompletion(prev, id, { recordId, deductTickets: !skipTicketUpdate, clampTickets: clamp });
  if (!result) return prev;
  if (result.ticketsDeducted > 0) notices.push({ count: result.ticketsDeducted, type: 'loss' });
  return merge(prev, result.changes);
}
function newDeleteTask(prev: Data, id: string, notices: Notice[], clamp = true): Data {
  const { changes, ticketsDeducted } = deleteTask(prev, id, { clampTickets: clamp });
  if (ticketsDeducted > 0) notices.push({ count: ticketsDeducted, type: 'loss' });
  return merge(prev, changes);
}
function newDeletePlan(prev: Data, id: string, notices: Notice[], clamp = true): Data {
  const { changes, ticketsDeducted } = deletePlan(prev, id, { clampTickets: clamp });
  if (ticketsDeducted > 0) notices.push({ count: ticketsDeducted, type: 'loss' });
  return merge(prev, changes);
}
function newComplete(prev: Data, task: SubTask, majorTask: MajorTask | undefined, options: { rewardTickets?: number; recordId?: string }): Data {
  const now = new Date();
  return merge(prev, completeTask(prev, {
    task,
    planTitle: majorTask?.title,
    recordId: options.recordId || crypto.randomUUID(),
    completedAt: now.toISOString(),
    lastCompletedAt: getLocalISOString(now),
    rewardTickets: options.rewardTickets,
  }));
}

// ===========================================================================
// 測試資料
// ===========================================================================

const iso = (day: number, hour = 2) => new Date(Date.UTC(2026, 10, day, hour)).toISOString();

// 每種任務類型、進行中／已結束／停止／跟著計畫收起來、有沒有計畫、舊資料重複 id、各種券數寫法
const richData = (lotteryTickets: number): Data => ({
  lotteryTickets,
  majorTasks: [
    { id: 'm1', title: '讀書計畫', indicatorId: 'growth' },
    { id: 'm3', title: '', indicatorId: 'health' },
    { id: 'mEmpty', title: '空計畫', indicatorId: 'growth' },
  ] as MajorTask[],
  archivedTasks: [{ id: 'm2', title: '舊計畫', indicatorId: 'growth', completed: true, completedAt: iso(10) }] as MajorTask[],
  subTasks: [
    { id: 'o1', majorTaskId: 'm1', title: '買書', type: 'precise', completed: false, isPriority: true, priorityOrder: 1, rewardTickets: 2 },
    { id: 'o2', title: '獨立的一次性', type: 'precise', completed: false },
    { id: 'o3', majorTaskId: 'm3', title: '負數券的舊任務', type: 'precise', completed: false, rewardTickets: -4, isPriority: true, priorityOrder: 3 },
    { id: 'd1', majorTaskId: 'm1', title: '每天讀書', type: 'daily', completionCount: 3, isPriority: true, priorityOrder: 2, lastCompletedAt: '2026-11-19T09:00:00.000Z', rewardTickets: 2 },
    { id: 'dNo', majorTaskId: 'm1', title: '沒有次數', type: 'daily' },
    { id: 'w1', majorTaskId: 'm3', title: '每週跑步', type: 'weekly', days: [1, 3], completionCount: 0 },
    { id: 'i1', majorTaskId: 'm1', title: '隨時挑戰', type: 'infinite', completionCount: 5, rewardTickets: 3 },
    { id: 'dup', majorTaskId: 'm1', title: '重複的每日', type: 'daily', completionCount: 2 },
    { id: 'oDup', majorTaskId: 'm1', title: '重複的一次性', type: 'precise', completed: false },
    { id: 'ghostPlan', majorTaskId: 'mGone', title: '計畫不見了', type: 'infinite', completionCount: 1 },
  ],
  archivedSubTasks: [
    { id: 'a1', majorTaskId: 'm1', title: '報名', type: 'precise', completed: true, completedAt: iso(12) },
    { id: 'aNo', title: '獨立已完成', type: 'precise', completed: true, completedAt: iso(11) },
    { id: 'ap', majorTaskId: 'm2', title: '跟著計畫收起來', type: 'precise', completed: false, completedAt: iso(10), archivedWithPlanId: 'm2' },
    { id: 'apd', majorTaskId: 'm2', title: '跟著計畫收起來的每日', type: 'daily', completed: false, completionCount: 6, completedAt: iso(10), archivedWithPlanId: 'm2', priorityOrderBeforeArchive: 1 },
    { id: 'sd', majorTaskId: 'm1', title: '停止的每日', type: 'daily', completed: true, completionCount: 4, completedAt: iso(13), stoppedAt: iso(13) },
    { id: 'si', majorTaskId: 'm1', title: '改版前停止的隨時挑戰', type: 'infinite', completed: true, completionCount: 0, completedAt: iso(9) },
    { id: 'sw', majorTaskId: 'm2', title: '改版前跟計畫收起來的每週', type: 'weekly', completed: true, completionCount: 23, completedAt: iso(10) },
    { id: 'dup', majorTaskId: 'm1', title: '重複的每日（已結束那份）', type: 'daily', completed: true, completionCount: 9, completedAt: iso(8) },
    { id: 'oDup', majorTaskId: 'm1', title: '重複的一次性（已完成那份）', type: 'precise', completed: true, completedAt: iso(8) },
  ],
  // 新的在前
  taskHistory: [
    { id: 'h1', taskId: 'd1', completedAt: iso(20), rewardTickets: 2 },
    { id: 'h2', taskId: 'i1', completedAt: iso(19), rewardTickets: 3 },
    { id: 'h3', taskId: 'sd', completedAt: iso(13), rewardTickets: 3 },
    { id: 'h4', taskId: 'd1', completedAt: iso(18) }, // 舊紀錄沒有 rewardTickets：當作 1 張
    { id: 'h5', taskId: 'a1', completedAt: iso(12), rewardTickets: 5 },
    { id: 'h6', taskId: 'sd', completedAt: iso(12), rewardTickets: 0 },
    { id: 'h7', taskId: 'w1', completedAt: iso(11), rewardTickets: -2 }, // 舊資料的負數：當作 0 張
    { id: 'h8', taskId: 'si', completedAt: iso(9), rewardTickets: '3' as unknown as number }, // 舊資料存成字串
    { id: 'h9', title: '補登、沒選任務', completedAt: iso(8), rewardTickets: 0 },
    { id: 'h10', taskId: 'apd', completedAt: iso(7), rewardTickets: 1 },
    { id: 'h11', taskId: 'dup', completedAt: iso(7), rewardTickets: 4 },
    { id: 'h12', taskId: 'oDup', completedAt: iso(6), rewardTickets: 1 },
    { id: 'h13', taskId: 'sw', completedAt: iso(5), rewardTickets: 2 },
    { id: 'h14', taskId: 'aNo', completedAt: iso(5) },
    { id: 'h15', taskId: 'deletedTask', completedAt: iso(4), rewardTickets: 7 },
    { id: 'h16', taskId: 'ap', completedAt: iso(4), rewardTickets: 2 },
    { id: 'h17', taskId: 'i1', rewardTickets: 1 }, // 很舊的紀錄沒有 completedAt
    { id: 'h18', taskId: 'ghostPlan', completedAt: iso(3), rewardTickets: 1 },
  ] as TaskHistoryRecord[],
});

// 券數：沒有、0、不夠扣、剛好、很多、負數（舊資料或新同步之後）
const TICKET_LEVELS: (number | undefined)[] = [undefined, 0, 1, 3, 4, 50, -2];

// 可重現的亂數產生器（mulberry32）
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TYPES: TaskType[] = ['precise', 'daily', 'weekly', 'infinite'];

/** 隨機產生一份資料：任務的類型、清單、計畫、優先順位、完成次數、紀錄的券數都亂數決定（包含不正常的舊資料） */
function randomData(seed: number): Data {
  const rand = seeded(seed);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  const chance = (p: number) => rand() < p;
  const plans = ['p1', 'p2', 'p3', 'p4'];
  const majorTasks = plans.slice(0, 2).map((id) => ({ id, title: chance(0.8) ? `計畫${id}` : '', indicatorId: 'growth' })) as MajorTask[];
  const archivedTasks = plans.slice(2).map((id) => ({ id, title: `完成的${id}`, indicatorId: 'growth', completed: true })) as MajorTask[];
  const planIds = [...plans, undefined, 'pGone'];
  const ids: string[] = [];
  const subTasks: SubTask[] = [];
  const archivedSubTasks: ArchivedSubTask[] = [];
  const taskCount = 3 + Math.floor(rand() * 9);
  for (let i = 0; i < taskCount; i++) {
    const id = chance(0.1) && ids.length > 0 ? pick(ids) : `t${i}`; // 偶爾是舊資料的重複 id
    ids.push(id);
    const type = pick(TYPES);
    const base: SubTask = {
      id,
      majorTaskId: pick(planIds),
      title: chance(0.9) ? `任務${i}` : undefined,
      indicatorId: pick(['growth', 'health', undefined] as const),
      type,
      completionCount: type === 'precise' ? undefined : pick([undefined, 0, 1, 2, 7, -1]),
      rewardTickets: pick([undefined, 0, 1, 2, 5, -3]),
    };
    if (chance(0.6)) {
      const priority = chance(0.35) && type !== 'infinite';
      subTasks.push({
        ...base,
        completed: false,
        ...(priority ? { isPriority: true, priorityOrder: pick([1, 2, 2, 3, 5, undefined]) } : {}),
        ...(chance(0.4) ? { lastCompletedAt: pick(['2026-11-20T08:00:00.000Z', '2026-11-23T08:00:00.000Z']) } : {}),
      });
    } else {
      const kind = pick(['done', 'stopped', 'withPlan', 'legacyStopped'] as const);
      archivedSubTasks.push({
        ...base,
        completed: kind !== 'withPlan',
        completedAt: iso(1 + Math.floor(rand() * 20)),
        ...(kind === 'stopped' ? { stoppedAt: iso(15) } : {}),
        ...(kind === 'withPlan' ? { archivedWithPlanId: pick(plans) } : {}),
      });
    }
  }
  const taskHistory: TaskHistoryRecord[] = [];
  const historyCount = Math.floor(rand() * 14);
  for (let i = 0; i < historyCount; i++) {
    taskHistory.push({
      id: chance(0.05) && taskHistory.length > 0 ? taskHistory[0].id : `r${i}`,
      taskId: pick([...ids, ...ids, undefined, 'ghost']),
      title: `紀錄${i}`,
      completedAt: chance(0.9) ? iso(28 - i) : undefined,
      rewardTickets: pick([undefined, 0, 1, 2, 5, -1, '3' as unknown as number, 'abc' as unknown as number]),
    });
  }
  return {
    lotteryTickets: pick(TICKET_LEVELS) as number,
    majorTasks,
    archivedTasks,
    subTasks,
    archivedSubTasks,
    taskHistory,
  };
}

/** 一份資料上要試的情境：所有任務 id、所有計畫 id，加上找不到的 id */
function datasets(): { name: string; data: Data }[] {
  const list: { name: string; data: Data }[] = [];
  for (const t of TICKET_LEVELS) list.push({ name: `rich tickets=${t}`, data: richData(t as number) });
  for (let seed = 1; seed <= 250; seed++) list.push({ name: `random seed=${seed}`, data: randomData(seed) });
  return list;
}

const taskIdsOf = (data: Data) => [...new Set([...data.subTasks.map(t => t.id), ...data.archivedSubTasks.map(t => t.id), 'missing'])];
const planIdsOf = (data: Data) => [...new Set([...data.majorTasks.map(p => p.id), ...data.archivedTasks.map(p => p.id), 'pGone', 'missing'])];
const recordIdsFor = (data: Data, taskId: string): (string | undefined)[] => {
  const own = data.taskHistory.filter(h => h.taskId === taskId).map(h => h.id);
  const other = data.taskHistory.find(h => h.taskId !== taskId)?.id;
  return [undefined, ...own, ...(other ? [other] : []), 'nope'];
};

/** 收集不一致的情境（全部比完再一起報，比逐一 expect 快很多） */
function collect() {
  const failures: string[] = [];
  return {
    failures,
    check(label: string, actual: unknown, expected: unknown) {
      if (!isDeepStrictEqual(actual, expected)) failures.push(label);
    },
  };
}

// 時間和 UUID 固定下來，舊程式（在 updater 裡自己讀時間、產生 id）和新程式才比得出相同的結果
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-24T05:06:07.089Z'));
  vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000000');
});
afterAll(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ===========================================================================
// 對照：預設（最少扣到 0）和舊程式完全相同
// ===========================================================================

describe('預設選項下，結果和改版前 AppDataContext 的寫法完全相同', () => {
  it('撤銷完成（revertTaskCompletion）：每個任務 × 每筆紀錄 × 扣不扣券', () => {
    const { failures, check } = collect();
    let cases = 0;
    for (const { name, data } of datasets()) {
      for (const id of taskIdsOf(data)) {
        for (const recordId of recordIdsFor(data, id)) {
          for (const skip of [false, true]) {
            const oldNotices: Notice[] = [];
            const newNotices: Notice[] = [];
            const label = `${name} id=${id} recordId=${recordId} skip=${skip}`;
            check(label, newRevert(data, id, skip, recordId, newNotices), legacyApplyRevertTaskCompletion(data, id, skip, recordId, oldNotices));
            check(`${label} (提示)`, newNotices, oldNotices);
            cases++;
          }
        }
      }
    }
    expect(failures).toEqual([]);
    expect(cases).toBeGreaterThan(3000);
  });

  it('刪除任務（deleteTask）', () => {
    const { failures, check } = collect();
    for (const { name, data } of datasets()) {
      for (const id of taskIdsOf(data)) {
        const oldNotices: Notice[] = [];
        const newNotices: Notice[] = [];
        check(`${name} id=${id}`, newDeleteTask(data, id, newNotices), legacyDeleteSubTask(data, id, oldNotices));
        check(`${name} id=${id} (提示)`, newNotices, oldNotices);
      }
    }
    expect(failures).toEqual([]);
  });

  it('刪除計畫（deletePlan）', () => {
    const { failures, check } = collect();
    for (const { name, data } of datasets()) {
      for (const id of planIdsOf(data)) {
        const oldNotices: Notice[] = [];
        const newNotices: Notice[] = [];
        check(`${name} id=${id}`, newDeletePlan(data, id, newNotices), legacyDeleteMajorTask(data, id, oldNotices));
        check(`${name} id=${id} (提示)`, newNotices, oldNotices);
      }
    }
    expect(failures).toEqual([]);
  });

  it('完成任務（completeTask）：每個進行中的任務 × 指定／不指定紀錄 id 與券數', () => {
    const { failures, check } = collect();
    const optionVariants = [{}, { recordId: 'rec-given' }, { rewardTickets: 0 }, { recordId: 'pomo', rewardTickets: 0 }, { rewardTickets: 4 }];
    for (const { name, data } of datasets()) {
      for (const task of data.subTasks) {
        const majorTask = data.majorTasks.find(m => m.id === task.majorTaskId) || data.archivedTasks.find(m => m.id === task.majorTaskId);
        // 呼叫端拿的是按下去當時的任務；也試試它和 updater 執行時的資料不同（例如期間改了名稱、類型）
        const snapshots: SubTask[] = [task, { ...task, title: '改名前', type: task.type === 'precise' ? 'daily' : 'precise' }];
        for (const snapshot of snapshots) {
          for (const options of optionVariants) {
            const label = `${name} id=${task.id} type=${snapshot.type} options=${JSON.stringify(options)}`;
            check(label, newComplete(data, snapshot, majorTask, options), legacyCompleteUpdater(data, task.id, snapshot, majorTask, options));
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('停止任務的單筆紀錄（revertStoppedTaskRecord）預設和舊版相同', () => {
    const { failures, check } = collect();
    for (const { name, data } of datasets()) {
      for (const id of taskIdsOf(data)) {
        for (const recordId of recordIdsFor(data, id)) {
          if (!recordId) continue;
          for (const deduct of [false, true]) {
            check(`${name} id=${id} recordId=${recordId} deduct=${deduct}`,
              revertStoppedTaskRecord(data, id, recordId, deduct),
              legacyRevertStoppedTaskRecord(data, id, recordId, deduct));
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

// ===========================================================================
// clampTickets: false：券照實扣，可以變成負數；其他欄位和預設完全相同
// ===========================================================================

/** 關掉最少到 0 時應有的券數：原本的張數（沒有當 0）減掉要扣的張數 */
const unclampedTickets = (data: Data, ticketsDeducted: number) => (data.lotteryTickets || 0) - ticketsDeducted;

describe('clampTickets: false', () => {
  it('撤銷完成：只有券數不同，券數 = 原本 − 那筆紀錄記的張數', () => {
    const { failures, check } = collect();
    for (const { name, data } of datasets()) {
      for (const id of taskIdsOf(data)) {
        for (const recordId of recordIdsFor(data, id)) {
          for (const deductTickets of [true, false]) {
            const on = revertTaskCompletion(data, id, { recordId, deductTickets });
            const off = revertTaskCompletion(data, id, { recordId, deductTickets, clampTickets: false });
            const label = `${name} id=${id} recordId=${recordId} deduct=${deductTickets}`;
            if (!on || !off) {
              check(`${label} (都不變)`, off, on);
              continue;
            }
            check(`${label} (張數)`, off.ticketsDeducted, on.ticketsDeducted);
            check(`${label} (券數)`, off.changes.lotteryTickets, unclampedTickets(data, on.ticketsDeducted));
            check(`${label} (其他欄位)`, { ...off.changes, lotteryTickets: 0 }, { ...on.changes, lotteryTickets: 0 });
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('刪除任務、刪除計畫：只有券數不同', () => {
    const { failures, check } = collect();
    for (const { name, data } of datasets()) {
      const actions: [string, string[], typeof deleteTask][] = [['task', taskIdsOf(data), deleteTask], ['plan', planIdsOf(data), deletePlan]];
      for (const [kind, ids, action] of actions) {
        for (const id of ids) {
          const on = action(data, id);
          const off = action(data, id, { clampTickets: false });
          const label = `${name} ${kind}=${id}`;
          check(`${label} (張數)`, off.ticketsDeducted, on.ticketsDeducted);
          check(`${label} (券數)`, off.changes.lotteryTickets, unclampedTickets(data, on.ticketsDeducted));
          check(`${label} (其他欄位)`, { ...off.changes, lotteryTickets: 0 }, { ...on.changes, lotteryTickets: 0 });
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('券不夠扣時變成負數（手寫的例子）', () => {
    // d1 有兩筆紀錄：2 張 + 舊紀錄當 1 張
    expect(deleteTask(richData(1), 'd1').changes.lotteryTickets).toBe(0);
    expect(deleteTask(richData(1), 'd1', { clampTickets: false }).changes.lotteryTickets).toBe(-2);
    // 計畫 m1 底下的紀錄：h1 2、h2 3、h3 3、h4 1、h5 5、h6 0、h8 '3'、h11 4、h12 1、h17 1 = 23 張
    expect(deletePlan(richData(3), 'm1', { clampTickets: false })).toMatchObject({ ticketsDeducted: 23, changes: { lotteryTickets: -20 } });
    // 撤銷 d1 最新的一筆（2 張）
    expect(revertTaskCompletion(richData(1), 'd1', { clampTickets: false })?.changes.lotteryTickets).toBe(-1);
    // 已經是負數時再扣，照實往下扣；預設則會變回 0（和改版前一樣）
    expect(revertTaskCompletion(richData(-2), 'd1', { clampTickets: false })?.changes.lotteryTickets).toBe(-4);
    expect(revertTaskCompletion(richData(-2), 'd1')?.changes.lotteryTickets).toBe(0);
    // 停止的任務：番茄鐘撤銷指定的那一筆（3 張）
    expect(revertTaskCompletion(richData(1), 'sd', { recordId: 'h3', clampTickets: false })?.changes.lotteryTickets).toBe(-2);
    expect(revertStoppedTaskRecord(richData(1), 'sd', 'h3', true, { clampTickets: false })?.lotteryTickets).toBe(-2);
  });

  it('不扣券時，負數的券保持原樣（預設的停止任務那條路會變成 0，和改版前一樣）', () => {
    expect(revertTaskCompletion(richData(-2), 'd1', { deductTickets: false })?.changes.lotteryTickets).toBe(-2);
    expect(revertTaskCompletion(richData(-2), 'sd', { recordId: 'h3', deductTickets: false })?.changes.lotteryTickets).toBe(0);
    expect(revertTaskCompletion(richData(-2), 'sd', { recordId: 'h3', deductTickets: false, clampTickets: false })?.changes.lotteryTickets).toBe(-2);
  });
});

// ===========================================================================
// clampCompletionCount: false：完成次數照實減，可以變成負數
// ===========================================================================

describe('clampCompletionCount: false', () => {
  it('撤銷完成：次數 0 的任務變成 -1；預設仍是 0', () => {
    const subTask = (changes: Partial<Data> | undefined, id: string) => changes?.subTasks?.find(t => t.id === id);
    expect(subTask(revertTaskCompletion(richData(5), 'w1')?.changes, 'w1')?.completionCount).toBe(0);
    expect(subTask(revertTaskCompletion(richData(5), 'w1', { clampCompletionCount: false })?.changes, 'w1')?.completionCount).toBe(-1);
    // 沒有次數的任務當作 0
    expect(subTask(revertTaskCompletion(richData(5), 'dNo', { clampCompletionCount: false })?.changes, 'dNo')?.completionCount).toBe(-1);
  });

  it('停止的任務：撤銷指定紀錄，次數 0 變成 -1', () => {
    const si = (changes: { archivedSubTasks?: ArchivedSubTask[] } | null | undefined) => changes?.archivedSubTasks?.find(t => t.id === 'si')?.completionCount;
    expect(si(revertStoppedTaskRecord(richData(5), 'si', 'h8', true))).toBe(0);
    expect(si(revertStoppedTaskRecord(richData(5), 'si', 'h8', true, { clampCompletionCount: false }))).toBe(-1);
    expect(si(revertTaskCompletion(richData(5), 'si', { recordId: 'h8', clampCompletionCount: false })?.changes)).toBe(-1);
  });

  it('任務歷史刪除、補登：存成負數的次數照實計算', () => {
    const data = { ...richData(5), subTasks: [{ id: 'neg', type: 'daily' as const, completionCount: -2 }] };
    const record = { id: 'new', taskId: 'neg', completedAt: iso(21) };
    expect(addHistoryRecord(data, record).subTasks[0].completionCount).toBe(1);
    expect(addHistoryRecord(data, record, { clampCompletionCount: false }).subTasks[0].completionCount).toBe(-1);
    const withRecord = { ...data, taskHistory: [record] };
    expect(deleteHistoryRecords(withRecord, ['new']).subTasks[0].completionCount).toBe(0);
    expect(deleteHistoryRecords(withRecord, ['new'], { clampCompletionCount: false }).subTasks[0].completionCount).toBe(-3);
  });

  it('只影響完成次數，其他欄位和預設相同', () => {
    const { failures, check } = collect();
    for (const { name, data } of datasets()) {
      for (const id of taskIdsOf(data)) {
        for (const recordId of recordIdsFor(data, id)) {
          const on = revertTaskCompletion(data, id, { recordId });
          const off = revertTaskCompletion(data, id, { recordId, clampCompletionCount: false });
          const strip = (r: typeof on) => r && {
            ...r,
            changes: {
              ...r.changes,
              subTasks: r.changes.subTasks?.map(({ completionCount: _c, ...t }) => t),
              archivedSubTasks: r.changes.archivedSubTasks?.map(({ completionCount: _c, ...t }) => t),
            },
          };
          check(`${name} id=${id} recordId=${recordId}`, strip(off), strip(on));
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

// ===========================================================================
// 確認文字算的張數和實際扣掉的一致
// ===========================================================================

describe('確認文字（domain/confirmations.ts）和實際扣券一致', () => {
  it('actualTicketDeduction：預設最多扣到持有的張數；clampTickets: false 照實回報', () => {
    expect(actualTicketDeduction(5, 3)).toBe(3);
    expect(actualTicketDeduction(5, 3, { clampTickets: false })).toBe(5);
    expect(actualTicketDeduction(5, -2, { clampTickets: false })).toBe(5);
    expect(actualTicketDeduction(5, undefined, { clampTickets: false })).toBe(5);
    expect(actualTicketDeduction(-1, 3, { clampTickets: false })).toBe(0);
  });

  it('刪除任務、刪除計畫：預告的張數 = 資料裡實際少掉的張數（持有量不是負數時）', () => {
    const { failures, check } = collect();
    for (const { name, data } of datasets()) {
      if ((data.lotteryTickets || 0) < 0) continue; // 已經是負數時，預設規則會把券「扣」回 0，不是扣掉
      const before = data.lotteryTickets || 0;
      for (const clampTickets of [true, false]) {
        for (const id of taskIdsOf(data)) {
          const { tickets } = historyRemovalImpact(data.taskHistory, [id]);
          const after = deleteTask(data, id, { clampTickets }).changes.lotteryTickets as number;
          check(`${name} task=${id} clamp=${clampTickets}`, before - after, actualTicketDeduction(tickets, data.lotteryTickets, { clampTickets }));
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('確認文字：預設說明只會扣到 0；clampTickets: false 照實寫要扣的張數', () => {
    const data = richData(1);
    expect(deleteSubTaskMessage(data, 'd1')).toContain('應扣 3 張，你目前只有 1 張');
    expect(deleteSubTaskMessage(data, 'd1', { clampTickets: false })).toContain('並扣回 3 張抽卡券');
    expect(deleteMajorTaskMessage(data, 'm1')).toContain('會扣到 0 張');
    expect(deleteMajorTaskMessage(data, 'm1', { clampTickets: false })).toContain('並扣回 23 張抽卡券');
    expect(revertCompletionMessage(data, 'd1')).toContain('應扣 2 張');
    expect(revertCompletionMessage(data, 'd1', { clampTickets: false })).toContain('並扣回 2 張抽卡券');
  });
});
