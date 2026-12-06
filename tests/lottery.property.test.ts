import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  drawPrize,
  effectiveOdds,
  emptyPoolFallbacks,
  getUsablePrizes,
  hasAnyUsablePrize,
  movePoolPrize,
  pickRarityOdds,
  prizeKeys,
  RARITIES,
  removePoolPrize,
  updatePoolPrize,
} from '../src/domain/lottery.ts';
import type { FullPrizePools, PrizePools } from '../src/domain/lottery.ts';
import type { LotteryPrize, Rarity } from '../src/types/data.ts';

// 抽卡的屬性測試。修過的 bug：抽不出東西也扣券、空卡池抽到不存在的獎品、刪除或移動舊獎品會動到別的獎品。

const idArb = fc.constantFrom('p1', 'p2', 'p3', 'p4', 'dup', '');
const prizeArb: fc.Arbitrary<LotteryPrize> = fc.oneof(
  fc.record({ id: idArb, type: fc.constant('text' as const), content: fc.string({ maxLength: 6 }) }),
  fc.record({ id: idArb, type: fc.constant('image' as const), content: fc.constantFrom('gallery\\a.png', 'C:\\x\\b.jpg') }),
  fc.record({ id: idArb, type: fc.constant('image-pool' as const), content: fc.array(fc.constantFrom('gallery\\c.png', 'gallery\\d.png'), { maxLength: 3 }) }),
);
const fullPoolsArb: fc.Arbitrary<FullPrizePools> = fc.record(
  Object.fromEntries(RARITIES.map((r) => [r, fc.array(prizeArb, { maxLength: 4 })])) as Record<Rarity, fc.Arbitrary<LotteryPrize[]>>,
);
/** 讀檔前的舊資料可能缺稀有度、有 null */
const loosePoolsArb: fc.Arbitrary<PrizePools> = fc.record(
  Object.fromEntries(RARITIES.map((r) => [r, fc.array(fc.oneof(prizeArb, fc.constant(null as unknown as LotteryPrize)), { maxLength: 4 })])) as Record<Rarity, fc.Arbitrary<LotteryPrize[]>>,
  { requiredKeys: [] },
);
/** 機率：正常的、加起來不是 100 的、負數、NaN、缺欄位 */
const oddsArb = fc.oneof(
  fc.constant({ UR: 2, SSR: 8, SR: 15, R: 25, N: 50 }),
  fc.record(Object.fromEntries(RARITIES.map((r) => [r, fc.integer({ min: 0, max: 100 })])) as Record<Rarity, fc.Arbitrary<number>>),
  fc.record(
    Object.fromEntries(RARITIES.map((r) => [r, fc.oneof(fc.double({ min: -50, max: 150, noNaN: false }), fc.constant(Number.NaN))])) as Record<Rarity, fc.Arbitrary<number>>,
    { requiredKeys: [] },
  ),
);
const randSeq = (values: number[]) => {
  let i = 0;
  return () => values[i++ % values.length];
};
const unitArb = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });

describe('drawPrize（修過：抽不出東西也扣券、空卡池）', () => {
  it('抽得到 ⇔ 卡池裡有可用的獎品；抽到的一定是那個稀有度裡可用的獎品（圖庫換成其中一張圖）', () => {
    fc.assert(
      fc.property(loosePoolsArb, oddsArb, fc.array(unitArb, { minLength: 1, maxLength: 3 }), (pools, odds, rolls) => {
        const result = drawPrize(pools, odds, randSeq(rolls));
        expect(result !== null).toBe(hasAnyUsablePrize(pools));
        if (!result) return;
        const usable = getUsablePrizes(pools, result.rarity);
        expect(usable.length).toBeGreaterThan(0);
        const fromPool = usable.some((p) =>
          p.type === 'image-pool' ? result.prize.type === 'image' && p.content.includes(result.prize.content) : p === result.prize,
        );
        expect(fromPool).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});

describe('機率', () => {
  const sum = (o: Record<Rarity, number>) => RARITIES.reduce((s, r) => s + o[r], 0);

  it('pickRarityOdds：不管設定多奇怪，每一項都在 0～100、加起來是 100', () => {
    fc.assert(
      fc.property(oddsArb, (odds) => {
        const o = pickRarityOdds(odds);
        for (const r of RARITIES) {
          expect(o[r]).toBeGreaterThanOrEqual(0);
          expect(o[r]).toBeLessThanOrEqual(100);
        }
        expect(sum(o)).toBeCloseTo(100, 9);
      }),
      { numRuns: 500 },
    );
  });

  it('effectiveOdds：抽不出東西的稀有度是 0、加起來是 100；卡池全空時是 null', () => {
    fc.assert(
      fc.property(loosePoolsArb, oddsArb, (pools, odds) => {
        const o = effectiveOdds(pools, odds);
        if (!hasAnyUsablePrize(pools)) {
          expect(o).toBeNull();
          return;
        }
        expect(o).not.toBeNull();
        const eff = o as Record<Rarity, number>;
        for (const r of RARITIES) if (getUsablePrizes(pools, r).length === 0) expect(eff[r]).toBe(0);
        expect(sum(eff)).toBeCloseTo(100, 9);
      }),
      { numRuns: 500 },
    );
  });

  it('effectiveOdds 和 drawPrize 實際抽出來的分布一致（roll 從 0 到 99.99 每 0.01 掃一點）', () => {
    fc.assert(
      fc.property(fullPoolsArb, oddsArb, (pools, odds) => {
        const expected = effectiveOdds(pools, odds);
        fc.pre(expected !== null);
        const counts: Record<Rarity, number> = { UR: 0, SSR: 0, SR: 0, R: 0, N: 0 };
        for (let i = 0; i < 10000; i++) {
          const roll = i / 10000;
          const r = drawPrize(pools, odds, randSeq([roll, 0]));
          if (r) counts[r.rarity] += 1;
        }
        // 每個門檻最多讓一格（0.01%）落到隔壁，五個稀有度合計誤差不超過 0.05
        for (const r of RARITIES) expect(Math.abs(counts[r] / 100 - (expected as Record<Rarity, number>)[r])).toBeLessThanOrEqual(0.05 + 1e-9);
      }),
      { numRuns: 60 },
    );
  });

  it('emptyPoolFallbacks：列出的都是抽得中卻沒獎品的稀有度，改給的稀有度一定有獎品', () => {
    fc.assert(
      fc.property(loosePoolsArb, oddsArb, (pools, odds) => {
        const picked = pickRarityOdds(odds);
        for (const { rarity, fallback } of emptyPoolFallbacks(pools, odds)) {
          expect(picked[rarity]).toBeGreaterThan(0);
          expect(getUsablePrizes(pools, rarity)).toHaveLength(0);
          expect(getUsablePrizes(pools, fallback).length).toBeGreaterThan(0);
        }
      }),
    );
  });
});

describe('卡池設定（修過：刪除或移動舊獎品會動到別的獎品）', () => {
  /** 從卡池裡挑一個真的存在的獎品，和畫面上可能過時的位置 */
  const targetArb = fullPoolsArb
    .filter((pools) => RARITIES.some((r) => pools[r].length > 0))
    .chain((pools) => {
      const rarities = RARITIES.filter((r) => pools[r].length > 0);
      return fc.record({
        pools: fc.constant(pools),
        rarity: fc.constantFrom(...rarities),
        to: fc.constantFrom(...RARITIES),
        pick: fc.nat(),
        hintShift: fc.integer({ min: -2, max: 2 }),
      });
    });

  it('刪除：剛好少一筆，其他稀有度原封不動，剩下的順序不變', () => {
    fc.assert(
      fc.property(targetArb, ({ pools, rarity, pick, hintShift }) => {
        const list = pools[rarity];
        const index = pick % list.length;
        const next = removePoolPrize(pools, rarity, list[index], index + hintShift);
        expect(next[rarity]).toHaveLength(list.length - 1);
        expect(next[rarity]).toEqual(list.filter((_, i) => i !== index));
        for (const r of RARITIES) if (r !== rarity) expect(next[r]).toBe(pools[r]);
      }),
    );
  });

  it('移動：從來源少一筆、接在目的地最後，獎品總數不變，其他稀有度原封不動', () => {
    fc.assert(
      fc.property(targetArb, ({ pools, rarity, to, pick, hintShift }) => {
        const list = pools[rarity];
        const index = pick % list.length;
        const next = movePoolPrize(pools, rarity, to, list[index], index + hintShift);
        if (to === rarity) {
          expect(next).toBe(pools);
          return;
        }
        expect(next[rarity]).toEqual(list.filter((_, i) => i !== index));
        expect(next[to]).toEqual([...pools[to], list[index]]);
        for (const r of RARITIES) if (r !== rarity && r !== to) expect(next[r]).toBe(pools[r]);
      }),
    );
  });

  it('修改：只改到點的那一筆', () => {
    fc.assert(
      fc.property(targetArb, ({ pools, rarity, pick, hintShift }) => {
        const list = pools[rarity];
        const index = pick % list.length;
        const marker = { id: 'edited', type: 'text' as const, content: '改過' };
        const next = updatePoolPrize(pools, rarity, list[index], index + hintShift, () => marker);
        expect(next[rarity].filter((p) => p === marker)).toHaveLength(1);
        expect(next[rarity][index]).toBe(marker);
        next[rarity].forEach((p, i) => {
          if (i !== index) expect(p).toBe(list[i]);
        });
      }),
    );
  });

  it('prizeKeys：任何清單（id 重複、空的、沒有）都不會有重複的 key', () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(prizeArb, fc.record({ id: fc.constantFrom('#0', 'dup#1', 'dup', 'dup#', '') , type: fc.constant('text' as const), content: fc.constant('x') })), { maxLength: 12 }), (list) => {
        const keys = prizeKeys(list);
        expect(new Set(keys).size).toBe(list.length);
      }),
    );
  });
});
