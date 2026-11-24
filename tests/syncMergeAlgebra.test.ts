import { describe, it, expect } from 'vitest';
import { joinDocs, toCloudDoc } from '../src/sync/merge.ts';
import type { JoinResult } from '../src/sync/merge.ts';
import { postMergeFixups } from '../src/sync/fixups.ts';
import { deepEqual } from '../src/sync/canonical.ts';
import { toSharedMeta } from '../src/sync/metaIo.ts';
import type { CloudDoc } from '../src/sync/model.ts';
import { docOf, simulate, syncAll } from './syncSim.ts';

// 合併的代數性質：在模擬出來的三台裝置的檔案上（每個種子一組，內容和時鐘都不同）
// 逐字比較（JSON.stringify），連清單順序、同步資訊的鍵順序都要一樣

const SEEDS = Array.from({ length: Number(process.env.SYNC_MERGE_SEEDS ?? 40) }, (_, i) => i + 1);

const exact = (r: JoinResult) => JSON.stringify({ content: r.content, meta: r.meta });
const exactAll = (r: JoinResult) => JSON.stringify(r);

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

const docsOf = (seed: number): CloudDoc[] => simulate(seed).devices.map(docOf);

describe('joinDocs：交換律（任何順序結果逐字相同，dropped 也一樣）', () => {
  it.each(SEEDS)('種子 %i', (seed) => {
    const docs = docsOf(seed);
    const expected = exactAll(joinDocs(docs));
    for (const perm of permutations(docs)) expect(exactAll(joinDocs(perm))).toBe(expected);
    const [a, b] = docs;
    expect(exactAll(joinDocs([a, b]))).toBe(exactAll(joinDocs([b, a])));
  });
});

describe('joinDocs：結合律（先合併哪兩份都一樣）', () => {
  it.each(SEEDS)('種子 %i', (seed) => {
    const [a, b, c] = docsOf(seed);
    const flat = exact(joinDocs([a, b, c]));
    expect(exact(joinDocs([toCloudDoc(joinDocs([a, b])), c]))).toBe(flat);
    expect(exact(joinDocs([a, toCloudDoc(joinDocs([b, c]))]))).toBe(flat);
    expect(exact(joinDocs([toCloudDoc(joinDocs([a, c])), b]))).toBe(flat);
  });
});

describe('joinDocs：冪等（同一份合併兩次不變；已經含在裡面的再合併一次也不變）', () => {
  it.each(SEEDS)('種子 %i', (seed) => {
    const [a, b, c] = docsOf(seed);
    expect(exactAll(joinDocs([a, a]))).toBe(exactAll(joinDocs([a])));
    const j = joinDocs([a, b, c]);
    const jd = toCloudDoc(j);
    expect(exact(joinDocs([jd]))).toBe(exact(j));
    expect(exact(joinDocs([jd, jd]))).toBe(exact(j));
    expect(exact(joinDocs([jd, b]))).toBe(exact(j));
  });
});

describe('同步收斂（每台和其他台各同步兩輪）', () => {
  it.each(SEEDS)('種子 %i：內容和同步資訊（除了各台自己的代號）都相同；再同步一輪什麼都不寫；整理是冪等的', (seed) => {
    const { devices } = simulate(seed);
    syncAll(devices, 2);
    const shared = (i: number) => {
      const { deviceId: _d, saveNo: _s, retired: _r, ...rest } = toSharedMeta(devices[i].meta);
      return rest;
    };
    for (let i = 1; i < devices.length; i++) {
      expect(deepEqual(devices[i].meta.base, devices[0].meta.base)).toBe(true);
      expect(deepEqual(shared(i), shared(0))).toBe(true);
    }
    for (const r of syncAll(devices, 1)) expect(r.changed).toBe(false);
    for (const dev of devices) {
      const f = postMergeFixups(dev.meta.base, [], dev.meta);
      expect(f.changed).toBe(false);
      expect(f.content).toBe(dev.meta.base);
    }
  });
});
