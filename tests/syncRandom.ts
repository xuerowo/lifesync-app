// 同步核心的隨機測試用：固定種子的亂數（同一個種子每次都產生一樣的序列，失敗時可以重現）

export interface Rng {
  /** [0, 1) */
  next(): number;
  /** [0, n) 的整數 */
  int(n: number): number;
  /** 陣列裡隨機一個 */
  pick<T>(items: readonly T[]): T;
  /** 洗牌後的新陣列 */
  shuffle<T>(items: readonly T[]): T[];
  /** 機率 p 為 true */
  chance(p: number): boolean;
}

/** mulberry32 */
export function createRng(seed: number): Rng {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return {
    next,
    int,
    pick: (items) => items[int(items.length)],
    shuffle: (items) => {
      const out = [...items];
      for (let i = out.length - 1; i > 0; i--) {
        const j = int(i + 1);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
    chance: (p) => next() < p,
  };
}
