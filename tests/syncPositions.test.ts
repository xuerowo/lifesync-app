import { describe, it, expect } from 'vitest';
import {
  assignPositions,
  comparePositionKeys,
  isPositionKey,
  keyBetween,
  keysBetween,
  positionComparator,
  type TieBreak,
} from '../src/sync/positions.ts';
import { createRng, type Rng } from './syncRandom.ts';

describe('keyBetween（兩個位置鍵之間的新鍵）', () => {
  it('兩端都是 null 時是 a0；往後、往前加', () => {
    expect(keyBetween(null, null)).toBe('a0');
    expect(keyBetween('a0', null)).toBe('a1');
    expect(keyBetween(null, 'a0')).toBe('Zz');
    expect(keyBetween('az', null)).toBe('b00');
    expect(keyBetween(null, 'Z0')).toBe('Yzz');
  });

  it('中間插入', () => {
    expect(keyBetween('a0', 'a1')).toBe('a0V');
    expect(keyBetween('a0', 'a0V')).toBe('a0G');
    expect(keyBetween('a1', 'a2')).toBe('a1V');
  });

  it('接近最小值時仍然產生合法的鍵', () => {
    const almostSmallest = `A${'0'.repeat(25)}1`;
    const k = keyBetween(null, almostSmallest);
    expect(isPositionKey(k)).toBe(true);
    expect(k < almostSmallest).toBe(true);
    const k2 = keyBetween(null, k);
    expect(isPositionKey(k2)).toBe(true);
    expect(k2 < k).toBe(true);
  });

  it('兩邊相同時回傳同一個鍵（順序交給同分規則）', () => {
    expect(keyBetween('a0V', 'a0V')).toBe('a0V');
  });

  it('順序反了或鍵不合法時丟錯', () => {
    expect(() => keyBetween('a1', 'a0')).toThrow(RangeError);
    expect(() => keyBetween('a00', null)).toThrow(RangeError); // 小數部分不能以 0 結尾
    expect(() => keyBetween('!', null)).toThrow(RangeError);
    expect(() => keyBetween('b0', null)).toThrow(RangeError); // b 開頭的整數部分要 3 個字元
  });

  it('isPositionKey', () => {
    for (const ok of ['a0', 'a0V', 'Zz', 'b00', 'z'.repeat(27), `A${'0'.repeat(25)}1`, `A${'0'.repeat(26)}V`]) {
      expect(isPositionKey(ok)).toBe(true);
    }
    for (const bad of ['', 'a', 'a0' + '0', 'b0', '0a', 'a0-', `A${'0'.repeat(26)}`, null, 3]) expect(isPositionKey(bad)).toBe(false);
  });

  it('隨機測試：結果嚴格介於兩者之間、合法；字串比較就是順序', () => {
    const rng = createRng(5);
    const keys = ['a0'];
    for (let i = 0; i < 3000; i++) {
      const sorted = [...keys].sort();
      const at = rng.int(sorted.length + 1);
      const a = at > 0 ? sorted[at - 1] : null;
      const b = at < sorted.length ? sorted[at] : null;
      const k = keyBetween(a, b);
      expect(isPositionKey(k)).toBe(true);
      if (a !== null) expect(comparePositionKeys(a, k)).toBeLessThan(0);
      if (b !== null) expect(comparePositionKeys(k, b)).toBeLessThan(0);
      keys.push(k);
    }
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('一直加在最前面或最後面，鍵不會變很長（歷史紀錄一直加在最前面）', () => {
    let first = keyBetween(null, null);
    let last = first;
    for (let i = 0; i < 20000; i++) {
      first = keyBetween(null, first);
      last = keyBetween(last, null);
    }
    expect(first.length).toBeLessThanOrEqual(4);
    expect(last.length).toBeLessThanOrEqual(4);
  });
});

describe('keysBetween（一次產生多個）', () => {
  it('嚴格遞增且在範圍內；中間插入時鍵不會一個比一個長', () => {
    for (const [a, b] of [[null, null], ['a0', null], [null, 'a0'], ['a0', 'a1'], ['a0', 'a0V']] as const) {
      const ks = keysBetween(a, b, 100);
      expect(ks).toHaveLength(100);
      for (let i = 0; i < ks.length; i++) {
        expect(isPositionKey(ks[i])).toBe(true);
        if (i > 0) expect(ks[i - 1] < ks[i]).toBe(true);
      }
      if (a !== null) expect(a < ks[0]).toBe(true);
      if (b !== null) expect(ks[ks.length - 1] < b).toBe(true);
    }
    expect(Math.max(...keysBetween('a0', 'a1', 1000).map((k) => k.length))).toBeLessThanOrEqual(5);
  });

  it('0 個時回傳空陣列；數量不合法時丟錯', () => {
    expect(keysBetween('a0', 'a1', 0)).toEqual([]);
    expect(() => keysBetween(null, null, -1)).toThrow(RangeError);
  });
});

/** 照 assignPositions 的結果排序（和合併後重組清單相同的規則） */
function sortedBy(positions: Record<string, string>, keys: readonly string[], tieBreak?: TieBreak): string[] {
  return [...keys].sort(positionComparator((rk) => positions[rk], tieBreak));
}

/** O(n²) 的最長遞增子序列長度（照完整的排序規則；用來核對） */
function lisLength(order: readonly string[], prev: Record<string, string>, tieBreak?: TieBreak): number {
  const cmp = positionComparator((rk) => prev[rk], tieBreak);
  const items = order.filter((rk) => isPositionKey(prev[rk]));
  const best = items.map(() => 1);
  for (let i = 0; i < items.length; i++) {
    for (let j = 0; j < i; j++) if (cmp(items[j], items[i]) < 0) best[i] = Math.max(best[i], best[j] + 1);
  }
  return best.length ? Math.max(...best) : 0;
}

function randomPrev(rng: Rng, keys: readonly string[], allowEqual: boolean): Record<string, string> {
  const prev: Record<string, string> = {};
  const pool = keysBetween(null, null, keys.length);
  for (const rk of keys) {
    const r = rng.int(10);
    if (r === 0) continue; // 沒有位置鍵（新紀錄）
    if (r === 1) {
      prev[rk] = 'a00'; // 不合法的鍵，當成沒有
      continue;
    }
    prev[rk] = allowEqual && rng.chance(0.4) ? pool[rng.int(Math.min(3, pool.length))] : rng.pick(pool);
  }
  return prev;
}

describe('assignPositions（依清單順序決定位置鍵，盡量不改舊的）', () => {
  it('順序沒變時一個都不改', () => {
    const order = ['x', 'y', 'z'];
    const prev = { x: 'a0', y: 'a1', z: 'a2' };
    expect(assignPositions(prev, order)).toEqual({ positions: prev, changed: [] });
  });

  it('新紀錄只給新紀錄新鍵（加在最前面、中間、最後面）', () => {
    const prev = { x: 'a0', y: 'a1' };
    const r = assignPositions(prev, ['n1', 'x', 'n2', 'y', 'n3']);
    expect(r.changed).toEqual(['n1', 'n2', 'n3']);
    expect(r.positions.x).toBe('a0');
    expect(r.positions.y).toBe('a1');
    expect(sortedBy(r.positions, ['y', 'n3', 'x', 'n2', 'n1'])).toEqual(['n1', 'x', 'n2', 'y', 'n3']);
  });

  it('把一筆移到最前面：只換那一筆的鍵', () => {
    const prev = { a: 'a0', b: 'a1', c: 'a2', d: 'a3' };
    const r = assignPositions(prev, ['d', 'a', 'b', 'c']);
    expect(r.changed).toEqual(['d']);
    expect(r.positions.d < 'a0').toBe(true);
  });

  it('位置鍵相同、順序符合同分規則的紀錄算排好，不換鍵（A16）', () => {
    // 兩台同時各加一筆在最前面，拿到相同的鍵；同分規則用紀錄鍵（預設）
    const prev = { h1: 'Zz', h2: 'Zz', old: 'a0' };
    expect(assignPositions(prev, ['h1', 'h2', 'old']).changed).toEqual([]);
    // 自訂同分規則：新的在前
    const time: Record<string, number> = { h1: 1, h2: 2, old: 0 };
    const newestFirst: TieBreak = (a, b) => time[b] - time[a];
    expect(assignPositions(prev, ['h2', 'h1', 'old'], newestFirst).changed).toEqual([]);
  });

  it('位置鍵相同但順序和同分規則相反時，換掉必要的鍵讓排序結果正確', () => {
    const prev = { h1: 'Zz', h2: 'Zz', old: 'a0' };
    const r = assignPositions(prev, ['h2', 'h1', 'old']);
    expect(r.changed).toHaveLength(1);
    expect(sortedBy(r.positions, ['old', 'h1', 'h2'])).toEqual(['h2', 'h1', 'old']);
  });

  it('合併後清單裡的位置鍵來自不同裝置、甚至是替別的清單算的：照規則排出固定順序，下次存檔也不換鍵', () => {
    // 例：t2 在 A 被完成搬進這個清單（A 替這個清單算了 'a1V'），t3 的位置鍵是 B 在另一個清單調順序時算的 'Zz'，
    // t4 和 t1 剛好一樣。位置鍵和狀態分開合併，所以這種組合是正常的；位置鍵只決定先後。
    const merged = { t1: 'a1', t2: 'a1V', t3: 'Zz', t4: 'a1' };
    const order = sortedBy(merged, ['t1', 't2', 't3', 't4']);
    expect(order).toEqual(['t3', 't1', 't4', 't2']);
    expect(sortedBy(merged, ['t4', 't3', 't2', 't1'])).toEqual(order);
    expect(assignPositions(merged, order).changed).toEqual([]);
  });

  it('只調順序：只有被移動的那一筆換位置鍵（只會蓋 @pos，不碰狀態）', () => {
    const prev = { a: 'a0', b: 'a1', c: 'a2' };
    const r = assignPositions(prev, ['a', 'c', 'b']);
    expect(r.changed).toHaveLength(1);
    expect(sortedBy(r.positions, ['a', 'b', 'c'])).toEqual(['a', 'c', 'b']);
  });

  it('要插在兩筆相同鍵中間時，後面那筆也換鍵', () => {
    const prev = { p: 'a0', q: 'a0' };
    const r = assignPositions(prev, ['p', 'n', 'q']);
    expect(r.positions.p).toBe('a0');
    expect(r.changed).toEqual(['n', 'q']);
    expect(sortedBy(r.positions, ['q', 'n', 'p'])).toEqual(['p', 'n', 'q']);
  });

  it('空清單；重複的紀錄鍵丟錯', () => {
    expect(assignPositions({}, [])).toEqual({ positions: {}, changed: [] });
    expect(() => assignPositions({}, ['a', 'a'])).toThrow(RangeError);
  });

  it('prevPos 裡的鍵如果是原型上的名稱也不會誤用', () => {
    const r = assignPositions({}, ['toString', 'constructor']);
    expect(r.changed).toEqual(['toString', 'constructor']);
    expect(sortedBy(r.positions, ['constructor', 'toString'])).toEqual(['toString', 'constructor']);
  });

  it('隨機測試：排序結果一定是 nextOrder；沿用的鍵沒變；換鍵的數量等於最少需要的數量', () => {
    const rng = createRng(2026);
    for (let round = 0; round < 1500; round++) {
      const n = rng.int(25);
      const keys = Array.from({ length: n }, (_, i) => `r${i}`);
      const allowEqual = rng.chance(0.5);
      const prev = randomPrev(rng, keys, allowEqual);
      // 新順序：從「照舊鍵排好」開始，隨機搬動幾筆或整個打亂
      let order = sortedBy(Object.fromEntries(keys.map((k) => [k, isPositionKey(prev[k]) ? prev[k] : 'a0'])), keys);
      if (rng.chance(0.3)) order = rng.shuffle(order);
      else {
        for (let m = rng.int(4); m > 0 && order.length > 1; m--) {
          const [item] = order.splice(rng.int(order.length), 1);
          order.splice(rng.int(order.length + 1), 0, item);
        }
      }
      const tieMode = rng.int(3);
      const rank = Object.fromEntries(rng.shuffle(keys).map((k, i) => [k, i]));
      const tieBreak: TieBreak | undefined = tieMode === 0 ? undefined : tieMode === 1 ? (a, b) => rank[a] - rank[b] : () => 0;

      const r = assignPositions(prev, order, tieBreak);
      expect(sortedBy(r.positions, rng.shuffle(order), tieBreak)).toEqual(order);
      for (const rk of order) {
        expect(isPositionKey(r.positions[rk])).toBe(true);
        if (!r.changed.includes(rk)) expect(r.positions[rk]).toBe(prev[rk]);
        else expect(r.positions[rk]).not.toBe(prev[rk]);
      }
      // 沒有相同的舊鍵時，換鍵的數量正好是 n − 最長遞增子序列
      const valid = order.filter((rk) => isPositionKey(prev[rk])).map((rk) => prev[rk]);
      if (new Set(valid).size === valid.length) expect(r.changed.length).toBe(n - lisLength(order, prev, tieBreak));
      else expect(r.changed.length).toBeGreaterThanOrEqual(n - lisLength(order, prev, tieBreak));
      // 再跑一次（下一次存檔）：什麼都不改
      expect(assignPositions(r.positions, order, tieBreak).changed).toEqual([]);
    }
  });
});
