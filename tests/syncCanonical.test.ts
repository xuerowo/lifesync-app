import { describe, it, expect } from 'vitest';
import { ABSENT_JSON, canonicalJson, deepEqual } from '../src/sync/canonical.ts';
import { createRng, type Rng } from './syncRandom.ts';

describe('canonicalJson（同步比對用的標準 JSON）', () => {
  it('物件的鍵排序，巢狀物件也一樣', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: 'x' } })).toBe('{"a":{"c":"x","d":[1,2]},"b":1}');
  });

  it('鍵的先後不影響結果', () => {
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });

  it('undefined 的鍵當成沒有；陣列裡的 undefined 寫成 null（和 JSON.stringify 一樣）', () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(canonicalJson([undefined, 1])).toBe('[null,1]');
    expect(canonicalJson({ f: () => 1 })).toBe('{}');
  });

  it('陣列保留原本的順序', () => {
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalJson([3, 1, 2])).not.toBe(canonicalJson([1, 2, 3]));
  });

  it('NaN、Infinity 寫成 null，-0 寫成 0，Date 用 toJSON', () => {
    expect(canonicalJson([NaN, Infinity, -0])).toBe('[null,null,0]');
    expect(canonicalJson({ d: new Date(Date.UTC(2026, 0, 2)) })).toBe('{"d":"2026-01-02T00:00:00.000Z"}');
  });

  it('頂層是 undefined 時回傳空字串（合法 JSON 不會是空字串）', () => {
    expect(canonicalJson(undefined)).toBe(ABSENT_JSON);
    expect(ABSENT_JSON).toBe('');
  });

  it('中文、特殊字元照 JSON 規則跳脫，讀回來不變', () => {
    const v = { 標題: '讀書 "20" 頁\n', ' ': 'x' };
    expect(JSON.parse(canonicalJson(v))).toEqual(v);
  });

  it('循環參考丟錯，BigInt 丟錯', () => {
    const a: Record<string, unknown> = {};
    a.self = a;
    expect(() => canonicalJson(a)).toThrow(TypeError);
    expect(() => canonicalJson({ n: BigInt(1) })).toThrow(TypeError);
  });

  it('同一個物件出現兩次（不是循環）沒問題', () => {
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: [shared] })).toBe('{"a":{"x":1},"b":[{"x":1}]}');
  });
});

// 隨機產生類似資料檔的值（含 undefined 的鍵、空物件、巢狀陣列）
function randomValue(rng: Rng, depth = 0): unknown {
  const r = rng.int(depth > 3 ? 6 : 9);
  switch (r) {
    case 0: return null;
    case 1: return rng.chance(0.5);
    case 2: return rng.pick([0, -0, 1, -1, 2.5, 1e21, NaN, Infinity]);
    case 3: return rng.pick(['', 'a', 'b', '中文', '"q"']);
    case 4: return undefined;
    case 5: return rng.int(3);
    case 6:
    case 7: {
      const obj: Record<string, unknown> = {};
      const n = rng.int(4);
      for (let i = 0; i < n; i++) obj[rng.pick(['a', 'b', 'c', 'id', '中'])] = randomValue(rng, depth + 1);
      return obj;
    }
    default:
      return Array.from({ length: rng.int(4) }, () => randomValue(rng, depth + 1));
  }
}

// 同樣內容、鍵的先後打亂的複本
function reorderKeys(rng: Rng, v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => reorderKeys(rng, x));
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of rng.shuffle(Object.keys(v))) out[k] = reorderKeys(rng, (v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

// 小幅修改：改一個值、加一個鍵或刪一個鍵
function mutate(rng: Rng, v: unknown): unknown {
  if (Array.isArray(v)) {
    if (v.length === 0 || rng.chance(0.3)) return [...v, randomValue(rng, 3)];
    const i = rng.int(v.length);
    return v.map((x, j) => (j === i ? mutate(rng, x) : x));
  }
  if (v !== null && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 0 || rng.chance(0.3)) return { ...v, [rng.pick(['a', 'z', 'id'])]: randomValue(rng, 3) };
    const k = rng.pick(keys);
    return { ...v, [k]: mutate(rng, (v as Record<string, unknown>)[k]) };
  }
  return randomValue(rng, 3);
}

describe('deepEqual（深度相等）', () => {
  it('基本情況', () => {
    expect(deepEqual({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(deepEqual({ a: 1 }, { a: 1, b: undefined })).toBe(true);
    expect(deepEqual({ a: null }, {})).toBe(false);
    expect(deepEqual([1, 2], [2, 1])).toBe(false);
    expect(deepEqual([], {})).toBe(false);
    expect(deepEqual('1', 1)).toBe(false);
    expect(deepEqual(0, -0)).toBe(true);
    expect(deepEqual(NaN, null)).toBe(true);
    expect(deepEqual([undefined], [null])).toBe(true);
    expect(deepEqual(undefined, undefined)).toBe(true);
    expect(deepEqual(undefined, null)).toBe(false);
  });

  it('隨機測試：結果和「canonicalJson 相同」一致；鍵打亂後仍相等', () => {
    const rng = createRng(20261124);
    for (let i = 0; i < 3000; i++) {
      const a = randomValue(rng);
      const b = rng.chance(0.5) ? mutate(rng, a) : randomValue(rng);
      expect(deepEqual(a, b)).toBe(canonicalJson(a) === canonicalJson(b));
      const shuffled = reorderKeys(rng, a);
      expect(deepEqual(a, shuffled)).toBe(true);
      expect(canonicalJson(shuffled)).toBe(canonicalJson(a));
    }
  });

  it('隨機測試：canonicalJson 讀回來和 JSON.stringify 讀回來一樣', () => {
    const rng = createRng(7);
    for (let i = 0; i < 1000; i++) {
      const a = randomValue(rng);
      const c = canonicalJson(a);
      const s = JSON.stringify(a);
      if (s === undefined) expect(c).toBe(ABSENT_JSON);
      else expect(JSON.parse(c)).toEqual(JSON.parse(s));
    }
  });
});
