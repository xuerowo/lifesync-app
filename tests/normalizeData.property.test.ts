import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { normalizeData } from '../src/shared/defaultData.ts';
import { isValidOdds, RARITIES } from '../src/domain/lottery.ts';

// normalizeData（每次讀檔、匯入、還原、雲端下載都會經過）的屬性測試：
// 任何 JSON 讀得出來的資料都要整理得完，頂層欄位照函式最後寫明的格式，整理兩次和一次一樣。
// 修過的 bug：欄位是 {"toString": ""} 這種轉不成文字或數字的物件時丟錯，整份資料讀不進來
// （抽獎券數、抽獎機率、舊計畫的開始日期／建立時間／優先編號）。

const KEYS = [
  'majorTasks', 'subTasks', 'archivedTasks', 'archivedSubTasks', 'rewardHistory', 'archivedGoals', 'achievements', 'notes', 'diaries',
  'rules', 'ruleViolations', 'pomodoroHistory', 'taskHistory', 'goals', 'lotteryPrizes', 'lotteryProbability', 'cloudConfig', 'lotteryTickets', 'rewardFolderPath',
  'rewards', 'id', 'startDate', 'createdAt', 'priorityOrder', 'isPriority', 'majorTaskId', 'sortOrder', 'type', 'days', 'lastCompletedAt',
  'completed', 'indicatorId', 'tasks', 'odds', 'content', 'title', 'date', ...RARITIES, 'growth', 'learning', 'health', 'happiness',
  'toString', 'valueOf', '__proto__', 'constructor',
];
/** JSON 讀得出來、但轉不成文字或數字的值 */
const poison = fc.constantFrom<unknown>({ toString: '' }, { toString: '', valueOf: '' }, { valueOf: {}, toString: {} });
const { json } = fc.letrec((tie) => ({
  json: fc.oneof(
    { depthSize: 'small' },
    fc.constantFrom<unknown>(null, true, false, 0, -1, 1.5, 1e308, '', 'x', '3', '2026-01-01', '2026-12-06T08:00:00', 'growth', 'learning', 'daily', 'weekly', 'image-pool'),
    fc.string({ maxLength: 4 }),
    fc.integer(),
    poison,
    fc.array(tie('json'), { maxLength: 4 }),
    fc.dictionary(fc.constantFrom(...KEYS), tie('json'), { maxKeys: 6 }),
  ),
}));
/** 欄位值：大多是正常的，偶爾是壞的（任意 JSON 或轉不成文字的物件） */
const fieldOf = (normal: fc.Arbitrary<unknown>) => fc.oneof({ weight: 4, arbitrary: normal }, { weight: 1, arbitrary: poison }, { weight: 1, arbitrary: json });
const id = fc.constantFrom('p1', 'p2', 'p3');
/** 長得像真資料的計畫、任務、抽卡紀錄（不然幾乎走不到補排序、補機率這些路徑） */
const shapedArb = fc.record(
  {
    majorTasks: fc.array(fc.record({ id: fieldOf(id), startDate: fieldOf(fc.constantFrom('2026-01-01', '2026-02-01')), createdAt: fieldOf(fc.constantFrom('2026-01-01T00:00:00Z', '2026-03-01T00:00:00Z')) }, { requiredKeys: [] }), { maxLength: 4 }),
    subTasks: fc.array(fc.record({ majorTaskId: fieldOf(id), isPriority: fc.boolean(), priorityOrder: fieldOf(fc.integer({ min: 1, max: 5 })), type: fieldOf(fc.constantFrom('daily', 'weekly', 'once')), completed: fc.boolean() }, { requiredKeys: [] }), { maxLength: 5 }),
    rewardHistory: fc.array(fc.record({ odds: fieldOf(fc.constant({ UR: 1, SSR: 4, SR: 15, R: 30, N: 50 })) }, { requiredKeys: [] }), { maxLength: 3 }),
    lotteryPrizes: fc.dictionary(fc.constantFrom(...RARITIES), fc.array(fc.oneof(fc.record({ id: fieldOf(fc.constantFrom('a', 'b', '')), type: fc.constantFrom('text', 'image-pool'), content: fieldOf(fc.constant(['x.png'])) }, { requiredKeys: [] }), json), { maxLength: 3 })),
    lotteryProbability: fc.dictionary(fc.constantFrom(...RARITIES), fieldOf(fc.integer({ min: 0, max: 100 }))),
    lotteryTickets: fieldOf(fc.integer({ min: 0, max: 99 })),
  },
  { requiredKeys: [] },
);
/** 讀檔時一定先 JSON.parse：用它產生的物件（'__proto__' 會變成自己的欄位，和真的讀檔一樣） */
const rawArb = fc.oneof(shapedArb, fc.dictionary(fc.constantFrom(...KEYS), json, { maxKeys: 12 }), json).map((v) => JSON.parse(JSON.stringify(v ?? null)) as unknown);

const ARRAY_FIELDS = ['majorTasks', 'subTasks', 'archivedTasks', 'archivedSubTasks', 'rewardHistory', 'archivedGoals', 'achievements', 'notes', 'rules', 'ruleViolations', 'pomodoroHistory', 'taskHistory'] as const;

describe('normalizeData', () => {
  it('JSON 讀得出來的任何資料都整理得完；頂層欄位照寫明的格式；整理兩次和一次一樣', () => {
    fc.assert(
      fc.property(rawArb, (raw) => {
        const before = JSON.stringify(raw);
        const r = normalizeData(raw) as unknown as Record<string, unknown>;
        expect(JSON.stringify(raw)).toBe(before); // 不改動傳入的資料

        for (const f of ARRAY_FIELDS) expect(Array.isArray(r[f])).toBe(true);
        expect('rewards' in r).toBe(false);
        expect(typeof r.rewardFolderPath).toBe('string');
        expect(Number.isFinite(r.lotteryTickets)).toBe(true);
        expect(isValidOdds(r.lotteryProbability)).toBe(true);
        const goals = r.goals as Record<string, unknown>;
        for (const c of ['growth', 'health', 'happiness']) expect(Array.isArray(goals[c])).toBe(true);
        expect('learning' in goals).toBe(false);
        const prizes = r.lotteryPrizes as Record<string, unknown[]>;
        for (const rarity of RARITIES) {
          expect(Array.isArray(prizes[rarity])).toBe(true);
          const ids = prizes[rarity].filter((p) => p && typeof p === 'object' && !Array.isArray(p)).map((p) => (p as { id: unknown }).id);
          // 只保證有 id；原本就重複的 id 不在這裡處理（畫面用 prizeKeys 分開，見 lottery.property.test.ts）
          for (const id of ids) expect(typeof id === 'string' && id !== '').toBe(true);
        }
        expect(r.cloudConfig !== null && typeof r.cloudConfig === 'object').toBe(true);

        expect(normalizeData(r)).toEqual(r);
      }),
      { numRuns: 3000 },
    );
  });
});
