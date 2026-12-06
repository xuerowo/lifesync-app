import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { completeTask, deletePlan, deleteTask, revertTaskCompletion } from '../src/domain/taskActions.ts';
import type { TaskActionData } from '../src/domain/taskActions.ts';
import { actualTicketDeduction, historyRemovalImpact, revertCompletionImpact } from '../src/domain/confirmations.ts';
import { addHistoryRecord, completionCountChanges, deleteHistoryRecords } from '../src/domain/taskHistory.ts';
import { completionRewardTickets, isOneTimeTask } from '../src/domain/tasks.ts';
import type { ArchivedSubTask, MajorTask, SubTask, TaskHistoryRecord, TaskType } from '../src/types/data.ts';

// 完成、撤銷、刪除任務的屬性測試。修過的 bug：確認視窗說的扣券數、刪除筆數、完成次數和實際做的不一樣；
// 撤銷後完成次數、紀錄不對；舊紀錄的負數或文字券數；刪除後優先順位沒重排。

const TASK_IDS = ['t1', 't2', 't3', 't4', 't5', 't6'];
const PLAN_IDS = ['m1', 'm2', 'm3'];
const TYPES: TaskType[] = ['precise', 'daily', 'weekly', 'infinite'];
const DAY = 86_400_000;

const rewardArb = fc.oneof(fc.integer({ min: 0, max: 5 }), fc.constant(undefined), fc.constantFrom(-2, '3', 'x', Number.NaN));

interface TaskSeed {
  id: string;
  type: TaskType;
  plan: string;
  where: 'active' | 'done' | 'stopped' | 'withPlan';
  priority: boolean;
  count: number;
  reward: unknown;
}

const taskSeedArb = (id: string): fc.Arbitrary<TaskSeed> =>
  fc.record({
    id: fc.constant(id),
    type: fc.constantFrom(...TYPES),
    plan: fc.constantFrom(...PLAN_IDS),
    where: fc.constantFrom('active', 'active', 'done', 'stopped', 'withPlan') as fc.Arbitrary<TaskSeed['where']>,
    priority: fc.boolean(),
    count: fc.integer({ min: 0, max: 4 }),
    reward: rewardArb,
  });

const worldArb: fc.Arbitrary<TaskActionData> = fc
  .record({
    seeds: fc.tuple(...TASK_IDS.map(taskSeedArb)),
    history: fc.array(
      fc.record({ taskId: fc.constantFrom(...TASK_IDS, undefined, 'gone'), reward: rewardArb, age: fc.integer({ min: 0, max: 30 }) }),
      { maxLength: 12 },
    ),
    tickets: fc.integer({ min: 0, max: 30 }),
  })
  .map(({ seeds, history, tickets }) => {
    const subTasks: SubTask[] = [];
    const archivedSubTasks: ArchivedSubTask[] = [];
    let rank = 0;
    for (const s of seeds) {
      // 停止只有重複任務會有；一次性任務「已結束」就是完成
      const where = s.where === 'stopped' && isOneTimeTask(s) ? 'done' : s.where;
      const base: SubTask = { id: s.id, title: s.id, type: s.type, majorTaskId: s.plan, completionCount: s.count, rewardTickets: s.reward as number };
      if (where === 'active') {
        const priority = s.priority && s.type !== 'infinite';
        subTasks.push({ ...base, completed: false, isPriority: priority, priorityOrder: priority ? ++rank : 0 });
      } else if (where === 'done') {
        archivedSubTasks.push({ ...base, completed: true, isPriority: false, priorityOrder: 0 });
      } else if (where === 'stopped') {
        archivedSubTasks.push({ ...base, completed: true, stoppedAt: '2026-11-01T00:00:00.000Z', isPriority: false, priorityOrder: 0 });
      } else {
        archivedSubTasks.push({ ...base, completed: false, archivedWithPlanId: s.plan, isPriority: false, priorityOrder: 0 });
      }
    }
    const taskHistory: TaskHistoryRecord[] = history
      .sort((a, b) => a.age - b.age)
      .map((h, i) => ({
        id: `h${i}`,
        taskId: h.taskId,
        title: h.taskId ?? '補登',
        completedAt: new Date(Date.UTC(2026, 10, 30) - h.age * DAY).toISOString(),
        type: 'daily',
        rewardTickets: h.reward as number,
      }));
    const plan = (id: string): MajorTask => ({ id, title: id, indicatorId: 'growth' });
    return {
      majorTasks: [plan('m1'), plan('m2')],
      archivedTasks: [{ ...plan('m3'), completed: true }],
      subTasks,
      archivedSubTasks,
      taskHistory,
      lotteryTickets: tickets,
    };
  });

const clampArb = fc.boolean();
const apply = (data: TaskActionData, changes: Partial<TaskActionData>): TaskActionData => ({ ...data, ...changes });
const ticketsOf = (data: TaskActionData) => data.lotteryTickets || 0;
const ledger = (data: TaskActionData) => ticketsOf(data) - data.taskHistory.reduce((s, h) => s + completionRewardTickets(h), 0);
const countOf = (data: TaskActionData, id: string) => data.subTasks.find((t) => t.id === id)?.completionCount;

/** 畫面上會出現「撤銷完成」的任務：進行中的任務、真的完成的一次性任務（停止的、跟著計畫收起來的沒有這個按鈕） */
const revertableIds = (data: TaskActionData) => [
  ...data.subTasks.map((t) => t.id),
  ...data.archivedSubTasks.filter((t) => isOneTimeTask(t) && !t.archivedWithPlanId && !data.subTasks.some((s) => s.id === t.id)).map((t) => t.id),
];

describe('確認視窗說的就是實際會做的（修過：扣券數、筆數、完成次數不一致）', () => {
  it('撤銷最近一次完成：刪幾筆紀錄、扣幾張券、完成次數、搬回進行中，都和確認文字算的一樣', () => {
    fc.assert(
      fc.property(worldArb, fc.nat(), clampArb, (data, pick, clampTickets) => {
        const ids = revertableIds(data);
        fc.pre(ids.length > 0);
        const id = ids[pick % ids.length];
        const impact = revertCompletionImpact(data, id);
        const result = revertTaskCompletion(data, id, { clampTickets });
        expect(result).not.toBeNull();
        if (!result) return;
        const after = apply(data, result.changes);
        expect(data.taskHistory.length - after.taskHistory.length).toBe(impact.records);
        expect(result.ticketsDeducted).toBe(impact.tickets);
        expect(ticketsOf(data) - ticketsOf(after)).toBe(actualTicketDeduction(impact.tickets, data.lotteryTickets, { clampTickets }));
        if (impact.countChange) expect(countOf(after, id)).toBe(impact.countChange.to);
        const movedBack = data.archivedSubTasks.some((t) => t.id === id) && !after.archivedSubTasks.some((t) => t.id === id);
        expect(movedBack).toBe(impact.movesBackToActive);
      }),
      { numRuns: 1000 },
    );
  });

  it('刪除任務：確認文字算的紀錄筆數、券數和實際刪掉、扣掉的一樣', () => {
    fc.assert(
      fc.property(worldArb, fc.constantFrom(...TASK_IDS), clampArb, (data, id, clampTickets) => {
        const impact = historyRemovalImpact(data.taskHistory, [id]);
        const { changes, ticketsDeducted } = deleteTask(data, id, { clampTickets });
        const after = apply(data, changes);
        expect(data.taskHistory.length - after.taskHistory.length).toBe(impact.records);
        expect(ticketsDeducted).toBe(impact.tickets);
        expect(ticketsOf(data) - ticketsOf(after)).toBe(actualTicketDeduction(impact.tickets, data.lotteryTickets, { clampTickets }));
      }),
      { numRuns: 500 },
    );
  });

  it('刪除計畫：同上，算的是計畫裡所有任務（進行中和已結束）的紀錄', () => {
    fc.assert(
      fc.property(worldArb, fc.constantFrom(...PLAN_IDS), clampArb, (data, planId, clampTickets) => {
        const ids = [...data.subTasks, ...data.archivedSubTasks].filter((t) => t.majorTaskId === planId).map((t) => t.id);
        const impact = historyRemovalImpact(data.taskHistory, ids);
        const { changes, ticketsDeducted } = deletePlan(data, planId, { clampTickets });
        const after = apply(data, changes);
        expect(data.taskHistory.length - after.taskHistory.length).toBe(impact.records);
        expect(ticketsDeducted).toBe(impact.tickets);
        expect(ticketsOf(data) - ticketsOf(after)).toBe(actualTicketDeduction(impact.tickets, data.lotteryTickets, { clampTickets }));
        expect(after.subTasks.some((t) => t.majorTaskId === planId) || after.archivedSubTasks.some((t) => t.majorTaskId === planId)).toBe(false);
      }),
      { numRuns: 500 },
    );
  });
});

describe('完成與撤銷互相抵銷（修過：撤銷後完成次數、紀錄、券不對）', () => {
  it('進行中的重複任務：完成再撤銷，完成次數、任務歷史、抽卡券都回到原樣', () => {
    fc.assert(
      fc.property(worldArb, fc.nat(), clampArb, (data, pick, clampTickets) => {
        const repeating = data.subTasks.filter((t) => !isOneTimeTask(t));
        fc.pre(repeating.length > 0);
        const task = repeating[pick % repeating.length];
        const done = apply(data, completeTask(data, { task, recordId: 'new', completedAt: '2026-12-01T00:00:00.000Z', lastCompletedAt: '2026-12-01T08:00:00.000Z' }));
        const credited = { ...done, lotteryTickets: ticketsOf(done) + completionRewardTickets(task) };
        const result = revertTaskCompletion(credited, task.id, { clampTickets });
        expect(result).not.toBeNull();
        const back = apply(credited, result?.changes ?? {});
        expect(back.taskHistory).toEqual(data.taskHistory);
        expect(ticketsOf(back)).toBe(ticketsOf(data));
        expect(countOf(back, task.id)).toBe(task.completionCount);
      }),
      { numRuns: 500 },
    );
  });

  it('任務歷史：刪掉幾筆再補登回去，各任務的完成次數回到原樣（沒有被「最少到 0」截掉時）', () => {
    fc.assert(
      fc.property(worldArb, fc.subarray(Array.from({ length: 12 }, (_, i) => `h${i}`)), (data, ids) => {
        const removed = data.taskHistory.filter((h) => ids.includes(h.id));
        const clamped = completionCountChanges(data, removed, -1, { clampCompletionCount: false }).some((c) => c.to < 0);
        fc.pre(!clamped);
        let world: TaskActionData = apply(data, deleteHistoryRecords(data, ids));
        for (const r of removed) world = apply(world, addHistoryRecord(world, r));
        for (const t of [...data.subTasks, ...data.archivedSubTasks]) {
          const before = (data.subTasks.find((s) => s.id === t.id) ?? t).completionCount;
          const now = (world.subTasks.find((s) => s.id === t.id) ?? world.archivedSubTasks.find((s) => s.id === t.id))?.completionCount;
          expect(now).toBe(before);
        }
        expect([...world.taskHistory].map((h) => h.id).sort()).toEqual(data.taskHistory.map((h) => h.id).sort());
      }),
      { numRuns: 500 },
    );
  });
});

describe('一連串操作之後仍然成立的規則', () => {
  type Op =
    | { kind: 'complete'; pick: number }
    | { kind: 'revert'; pick: number }
    | { kind: 'deleteTask'; id: string }
    | { kind: 'deletePlan'; id: string };
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ kind: fc.constant('complete' as const), pick: fc.nat() }),
    fc.record({ kind: fc.constant('revert' as const), pick: fc.nat() }),
    fc.record({ kind: fc.constant('deleteTask' as const), id: fc.constantFrom(...TASK_IDS) }),
    fc.record({ kind: fc.constant('deletePlan' as const), id: fc.constantFrom(...PLAN_IDS) }),
  );

  const run = (data: TaskActionData, ops: Op[], clampTickets: boolean, check: (before: TaskActionData, after: TaskActionData, op: Op) => void) => {
    let world = data;
    let n = 0;
    for (const op of ops) {
      let next = world;
      if (op.kind === 'complete') {
        const candidates = world.subTasks;
        if (candidates.length === 0) continue;
        const task = candidates[op.pick % candidates.length];
        next = apply(world, completeTask(world, { task, recordId: `op${n++}`, completedAt: new Date(Date.UTC(2026, 11, 1) + n * 1000).toISOString(), lastCompletedAt: '2026-12-01T08:00:00.000Z' }));
        next = { ...next, lotteryTickets: ticketsOf(next) + completionRewardTickets(task) };
      } else if (op.kind === 'revert') {
        const ids = revertableIds(world);
        if (ids.length === 0) continue;
        const result = revertTaskCompletion(world, ids[op.pick % ids.length], { clampTickets });
        if (result) next = apply(world, result.changes);
      } else if (op.kind === 'deleteTask') {
        next = apply(world, deleteTask(world, op.id, { clampTickets }).changes);
      } else {
        next = apply(world, deletePlan(world, op.id, { clampTickets }).changes);
      }
      check(world, next, op);
      world = next;
    }
  };

  it('進行中的優先任務一直編成 1..n；任務 id 不重複', () => {
    fc.assert(
      fc.property(worldArb, fc.array(opArb, { maxLength: 15 }), clampArb, (data, ops, clampTickets) => {
        run(data, ops, clampTickets, (_before, after) => {
          const orders = after.subTasks.filter((t) => t.isPriority).map((t) => t.priorityOrder).sort((a, b) => (a ?? 0) - (b ?? 0));
          expect(orders).toEqual(orders.map((_, i) => i + 1));
          const ids = [...after.subTasks, ...after.archivedSubTasks].map((t) => t.id);
          expect(new Set(ids).size).toBe(ids.length);
        });
      }),
      { numRuns: 500 },
    );
  });

  it('抽卡券帳本：券可以是負數時（新同步），「持有的券 − 任務歷史記的券」每一步都不變；最少到 0 時券不會是負數', () => {
    fc.assert(
      fc.property(worldArb, fc.array(opArb, { maxLength: 15 }), clampArb, (data, ops, clampTickets) => {
        run(data, ops, clampTickets, (before, after) => {
          if (clampTickets) expect(ticketsOf(after)).toBeGreaterThanOrEqual(0);
          else expect(ledger(after)).toBe(ledger(before));
        });
      }),
      { numRuns: 500 },
    );
  });
});
