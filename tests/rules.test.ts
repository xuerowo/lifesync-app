// 行動準則扣券（src/domain/rules.ts）：記一次違反、撤銷、扣幾張的讀法。內容都是編的測試資料。
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  DEFAULT_RULE_PENALTY,
  recordRuleViolation,
  rulePenaltyTickets,
  undoRuleViolation,
  violationCountByRule,
  violationsNewestFirst,
  violationTickets,
} from '../src/domain/rules.ts';
import type { Rule, RuleViolation } from '../src/types/data.ts';

const AT = '2026-12-08T03:00:00.000Z';
const rule = (patch: Partial<Rule> = {}): Rule => ({ id: 'r1', content: '不熬夜', ...patch });

describe('rulePenaltyTickets：違反一次扣幾張', () => {
  it('沒設時是 1 張；設了就照設定（0 張也可以）', () => {
    expect(DEFAULT_RULE_PENALTY).toBe(1);
    expect(rulePenaltyTickets(rule())).toBe(1);
    expect(rulePenaltyTickets(rule({ penaltyTickets: 3 }))).toBe(3);
    expect(rulePenaltyTickets(rule({ penaltyTickets: 0 }))).toBe(0);
  });
  it('壞掉的值：負數當 0、小數捨去、不是數字當 1', () => {
    expect(rulePenaltyTickets(rule({ penaltyTickets: -2 }))).toBe(0);
    expect(rulePenaltyTickets(rule({ penaltyTickets: 2.7 }))).toBe(2);
    expect(rulePenaltyTickets(rule({ penaltyTickets: '5' as unknown as number }))).toBe(1);
    expect(rulePenaltyTickets(rule({ penaltyTickets: Number.NaN }))).toBe(1);
    expect(rulePenaltyTickets(null)).toBe(1);
  });
  it('紀錄裡記的張數：沒有或壞掉時是 0（撤銷時不會多加）', () => {
    expect(violationTickets({ penaltyTickets: 2 })).toBe(2);
    expect(violationTickets({})).toBe(0);
    expect(violationTickets({ penaltyTickets: -1 })).toBe(0);
  });
});

describe('recordRuleViolation：記一次違反', () => {
  it('新的紀錄放最前面，記下準則內容和實際扣的張數，券照實扣', () => {
    const old: RuleViolation = { id: 'v0', ruleId: 'r1', ruleContent: '不熬夜', violatedAt: '2026-12-01T00:00:00.000Z', penaltyTickets: 1 };
    const r = recordRuleViolation({ ruleViolations: [old], lotteryTickets: 5 }, { rule: rule({ penaltyTickets: 2 }), id: 'v1', at: AT });
    expect(r.ticketsDeducted).toBe(2);
    expect(r.changes.lotteryTickets).toBe(3);
    expect(r.changes.ruleViolations).toEqual([
      { id: 'v1', ruleId: 'r1', ruleContent: '不熬夜', violatedAt: AT, penaltyTickets: 2 },
      old,
    ]);
  });
  it('券不夠扣時變成負數（欠券）；已經欠券時再往下扣', () => {
    expect(recordRuleViolation({ ruleViolations: [], lotteryTickets: 0 }, { rule: rule(), id: 'v', at: AT }).changes.lotteryTickets).toBe(-1);
    expect(recordRuleViolation({ ruleViolations: [], lotteryTickets: -2 }, { rule: rule({ penaltyTickets: 3 }), id: 'v', at: AT }).changes.lotteryTickets).toBe(-5);
  });
  it('設 0 張：只記紀錄，券不動', () => {
    const r = recordRuleViolation({ ruleViolations: [], lotteryTickets: 4 }, { rule: rule({ penaltyTickets: 0 }), id: 'v', at: AT });
    expect(r.ticketsDeducted).toBe(0);
    expect(r.changes.lotteryTickets).toBe(4);
    expect(r.changes.ruleViolations[0].penaltyTickets).toBe(0);
  });
  it('準則內容是空的也照記（記成空字串）', () => {
    const r = recordRuleViolation({ ruleViolations: [], lotteryTickets: 1 }, { rule: { id: 'r2' }, id: 'v', at: AT });
    expect(r.changes.ruleViolations[0]).toMatchObject({ ruleId: 'r2', ruleContent: '' });
  });
});

describe('undoRuleViolation：撤銷一筆違反紀錄', () => {
  it('刪掉那一筆，加回當時實際扣的張數（不是準則現在的設定）', () => {
    const v: RuleViolation = { id: 'v1', ruleId: 'r1', violatedAt: AT, penaltyTickets: 2 };
    const other: RuleViolation = { id: 'v2', ruleId: 'r1', violatedAt: AT, penaltyTickets: 1 };
    const r = undoRuleViolation({ ruleViolations: [v, other], lotteryTickets: -1 }, 'v1');
    expect(r?.ticketsReturned).toBe(2);
    expect(r?.changes).toEqual({ ruleViolations: [other], lotteryTickets: 1 });
  });
  it('找不到時回傳 null', () => {
    expect(undoRuleViolation({ ruleViolations: [], lotteryTickets: 0 }, 'nope')).toBeNull();
  });
  it('記了再撤銷：券和紀錄都回到原樣（不論原本券是多少、扣幾張）', () => {
    fc.assert(
      fc.property(fc.integer({ min: -20, max: 50 }), fc.integer({ min: 0, max: 9 }), (tickets, penalty) => {
        const before = { ruleViolations: [] as RuleViolation[], lotteryTickets: tickets };
        const recorded = { ...before, ...recordRuleViolation(before, { rule: rule({ penaltyTickets: penalty }), id: 'v', at: AT }).changes };
        expect(recorded.lotteryTickets).toBe(tickets - penalty);
        const undone = undoRuleViolation(recorded, 'v');
        expect(undone?.changes).toEqual(before);
      }),
    );
  });
});

describe('violationCountByRule', () => {
  it('依準則數違反次數；準則已刪除的紀錄（沒有 ruleId）不算', () => {
    const counts = violationCountByRule([
      { id: 'a', ruleId: 'r1', violatedAt: AT },
      { id: 'b', ruleId: 'r2', violatedAt: AT },
      { id: 'c', ruleId: 'r1', violatedAt: AT },
      { id: 'd', violatedAt: AT },
      null,
    ]);
    expect([...counts]).toEqual([['r1', 2], ['r2', 1]]);
  });
});

describe('violationsNewestFirst：畫面上列出的順序', () => {
  it('照時間新的在前（同步合併後陣列先後不照時間時也一樣），同一時間比 id；不是物件、id 不是文字的略過', () => {
    const at = (h: number) => `2026-12-08T0${h}:00:00.000Z`;
    // 電腦離線記 v1、v2，手機稍晚記 v3；合併後陣列是 v2、v3、v1、v0
    const merged: unknown[] = [
      { id: 'v2', violatedAt: at(4) }, { id: 'v3', violatedAt: at(5) }, null, 'x', { id: { toString: null }, violatedAt: at(1) },
      { id: 'v1', violatedAt: at(3) }, { id: 'v0', violatedAt: at(1) }, { id: 'v0b', violatedAt: at(1) },
    ];
    expect(violationsNewestFirst(merged).map((v) => v.id)).toEqual(['v3', 'v2', 'v1', 'v0b', 'v0']);
  });
});
