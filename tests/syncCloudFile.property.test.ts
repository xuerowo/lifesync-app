import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { decodeLsync, encodeLsync, isLsyncError, peekHeader } from '../src/sync/cloudFile.ts';
import { formatHlc, ZERO_HLC } from '../src/sync/hlc.ts';
import type { CloudDoc } from '../src/sync/model.ts';

// 雲端同步檔（先 gzip 壓縮再加密，2026-11-30 起）的屬性測試：任何內容都要原樣解回來，
// 檔頭不用主密碼就讀得到，換一個主密碼一定是「主密碼不對」，不會解出別的東西。

const hex = (n: number) => fc.stringMatching(new RegExp(`^[0-9a-f]{${n}}$`));
/** 只屬於這台、不准上傳的欄位（encodeLsync 會拒絕），內容裡不產生 */
const LOCAL_ONLY = new Set(['cloudConfig', 'rewardFolderPath', '_sync']);

const contentArb = fc.dictionary(
  fc.string({ unit: 'binary', maxLength: 12 }).filter((k) => !LOCAL_ONLY.has(k) && k !== '__proto__'),
  fc.jsonValue({ maxDepth: 3 }),
  { maxKeys: 6 },
);
const metaArb = fc.record({
  dataSetId: hex(16),
  deviceId: hex(12),
  saveNo: fc.oneof(fc.integer({ min: 0, max: 1000 }), fc.constant(Number.MAX_SAFE_INTEGER)),
  ms: fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2100, 0, 1) }),
  counter: fc.integer({ min: 0, max: 0xffff }),
});
const passwordArb = fc.oneof(fc.constant('測試用主密碼 correct horse'), fc.string({ unit: 'binary', minLength: 1, maxLength: 20 }));

interface MetaSeed {
  dataSetId: string;
  deviceId: string;
  saveNo: number;
  ms: number;
  counter: number;
}

const docOf = (content: Record<string, unknown>, m: MetaSeed): CloudDoc => ({
  ...content,
  _sync: {
    formatVersion: 1,
    dataSetId: m.dataSetId,
    deviceId: m.deviceId,
    saveNo: m.saveNo,
    clock: formatHlc({ ms: m.ms, counter: m.counter, deviceId: m.deviceId }),
    floor: ZERO_HLC,
    stamps: {},
    created: {},
    pos: {},
    deleted: {},
    counters: {},
  },
});

describe('encodeLsync / decodeLsync', () => {
  it('任何內容、任何主密碼：解回來和 JSON 來回一次的結果相同，檔頭和 _sync 一致', async () => {
    await fc.assert(
      fc.asyncProperty(contentArb, metaArb, passwordArb, async (content, meta, password) => {
        const doc = docOf(content, meta);
        const bytes = await encodeLsync(doc, password);
        const header = peekHeader(bytes);
        expect(header).toMatchObject({ dataSetId: meta.dataSetId, deviceId: meta.deviceId, saveNo: meta.saveNo, clock: doc._sync.clock });
        const decoded = await decodeLsync(bytes, password, { expectDataSetId: meta.dataSetId });
        expect(decoded.doc).toEqual(JSON.parse(JSON.stringify(doc)));
      }),
      { numRuns: 40 },
    );
  }, 120_000);

  it('換一個主密碼一定是 LSYNC_WRONG_PASSWORD', async () => {
    await fc.assert(
      fc.asyncProperty(contentArb, metaArb, passwordArb, passwordArb, async (content, meta, right, wrong) => {
        fc.pre(right !== wrong);
        const bytes = await encodeLsync(docOf(content, meta), right);
        const error = await decodeLsync(bytes, wrong).then(() => null, (e: unknown) => e);
        expect(isLsyncError(error, 'LSYNC_WRONG_PASSWORD')).toBe(true);
      }),
      { numRuns: 15 },
    );
  }, 120_000);
});
