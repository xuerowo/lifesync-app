import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { focusTicketsFor, pomodoroSettlementTickets, settlePomodoroTickets } from '../src/domain/pomodoro.ts';
import { completionRewardTickets } from '../src/domain/tasks.ts';
import type { PomodoroEvent, TaskHistoryRecord } from '../src/types/data.ts';

// 專注計時給券的屬性測試。修過的 bug：撤銷或刪掉的完成紀錄照樣給券、不領取的券之後撤銷時被扣掉。

describe('focusTicketsFor（README：第 n 個 50 分鐘給 n 張，最多算到 300 分鐘、21 張）', () => {
  const secondsArb = fc.oneof(fc.integer({ min: -100, max: 400 * 60 }), fc.double({ noNaN: false }), fc.constantFrom(50 * 60, 50 * 60 - 1, 300 * 60, 300 * 60 + 1));

  it('等於 1+2+…+(完整的 50 分鐘數)，不會超過 21 張，不是數字或不是正數時是 0', () => {
    fc.assert(
      fc.property(secondsArb, (s) => {
        const t = focusTicketsFor(s);
        if (!Number.isFinite(s) || s <= 0) {
          expect(t).toBe(0);
          return;
        }
        const n = Math.floor(Math.min(s, 300 * 60) / (50 * 60));
        let expected = 0;
        for (let i = 1; i <= n; i++) expected += i;
        expect(t).toBe(expected);
        expect(t).toBeLessThanOrEqual(21);
      }),
    );
  });

  it('專注越久券越多（不會變少）', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 400 * 60 }), fc.integer({ min: 0, max: 400 * 60 }), (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        expect(focusTicketsFor(lo)).toBeLessThanOrEqual(focusTicketsFor(hi));
      }),
    );
  });
});

describe('結算（修過：期間撤銷或刪掉的紀錄照樣給券；不領取時紀錄的券沒歸零）', () => {
  const recordIds = ['r1', 'r2', 'r3', 'r4'];
  const scenarioArb = fc.record({
    // 這次番茄鐘裡完成的任務（時間軸上的事件；舊版事件沒有 recordId）
    events: fc.array(
      fc.record({ recordId: fc.constantFrom(...recordIds), rewardTickets: fc.oneof(fc.integer({ min: 0, max: 5 }), fc.constantFrom(-1, '2', 'x')), legacy: fc.boolean() }),
      { maxLength: 6 },
    ),
    // 結算時還在的紀錄（其他的在期間被撤銷或刪掉）
    kept: fc.subarray(recordIds),
    // 紀錄現在記的券數：一般是 0（還沒給），舊版或異常資料可能不是 0
    keptTickets: fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 4, maxLength: 4 }),
    others: fc.array(fc.record({ id: fc.constantFrom('o1', 'o2'), rewardTickets: fc.integer({ min: 0, max: 5 }) }), { maxLength: 2 }),
    workSeconds: fc.integer({ min: 0, max: 400 * 60 }),
    tickets: fc.integer({ min: -5, max: 30 }),
    claim: fc.boolean(),
  });

  it('只給還在的紀錄、每筆最多一次；領取時券和紀錄都照實記，不領取時紀錄記 0、券不變', () => {
    fc.assert(
      fc.property(scenarioArb, ({ events, kept, keptTickets, others, workSeconds, tickets, claim }) => {
        const at = (id: string) => `2026-12-01T00:00:0${recordIds.indexOf(id)}.000Z`;
        const taskHistory: TaskHistoryRecord[] = [
          ...kept.map((id) => ({ id, taskId: `task-${id}`, completedAt: at(id), rewardTickets: keptTickets[recordIds.indexOf(id)] })),
          ...others.map((o, i) => ({ ...o, id: `${o.id}-${i}`, taskId: 'other', completedAt: '2026-11-01T00:00:00.000Z' })),
        ];
        const timeline: PomodoroEvent[] = events.map((e) =>
          e.legacy
            ? ({ type: 'task_complete', taskId: `task-${e.recordId}`, time: at(e.recordId) } as PomodoroEvent)
            : ({ type: 'task_complete', taskId: `task-${e.recordId}`, time: at(e.recordId), recordId: e.recordId, rewardTickets: e.rewardTickets } as PomodoroEvent),
        );
        const { grants, timeTickets, taskTickets, total } = pomodoroSettlementTickets({ workSeconds, timeline, taskHistory });
        const granted = grants.map((g) => g.recordId);
        expect(new Set(granted).size).toBe(granted.length);
        for (const id of granted) expect(kept).toContain(id);
        for (const g of grants) expect(g.tickets).toBeGreaterThanOrEqual(0);
        expect(total).toBe(timeTickets + taskTickets);

        const after = settlePomodoroTickets({ taskHistory, lotteryTickets: tickets }, { grants, timeTickets, claim });
        const recorded = (list: TaskHistoryRecord[]) => list.reduce((s, h) => s + completionRewardTickets(h), 0);
        if (claim) {
          expect(after.lotteryTickets).toBe(tickets + total);
          // 之後撤銷或刪除這些紀錄扣回的券，剛好是這次給的任務券
          const before = taskHistory.filter((h) => granted.includes(h.id)).reduce((sum, h) => sum + completionRewardTickets(h), 0);
          expect(recorded(after.taskHistory) - recorded(taskHistory)).toBe(taskTickets - before);
          for (const g of grants) expect(after.taskHistory.find((h) => h.id === g.recordId)?.rewardTickets).toBe(g.tickets);
        } else {
          expect(after.lotteryTickets).toBe(tickets);
          for (const h of after.taskHistory) if (granted.includes(h.id)) expect(h.rewardTickets).toBe(0);
        }
        // 不是這次番茄鐘的紀錄不動
        for (const h of taskHistory) if (!granted.includes(h.id)) expect(after.taskHistory.find((x) => x.id === h.id)).toBe(h);
      }),
      { numRuns: 500 },
    );
  });
});
