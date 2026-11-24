import { describe, it, expect } from 'vitest';
import { ConversionError, bootstrapFromCloud, convertLegacy, fixLegacyIdentity } from '../src/sync/convert.ts';
import { indexRecords, materialize, syncContentOf } from '../src/sync/index.ts';
import { stampChanges } from '../src/sync/diff.ts';
import { toSharedMeta, parseLocalMeta } from '../src/sync/metaIo.ts';
import { createClock, compareHlc } from '../src/sync/hlc.ts';
import { deepEqual } from '../src/sync/canonical.ts';
import { SYNC_FORMAT_VERSION } from '../src/sync/format.ts';
import { isDataSetId } from '../src/sync/model.ts';
import type { CloudDoc } from '../src/sync/model.ts';
import { normalizeData } from '../src/shared/defaultData.ts';
import { DATA_SET, DEV_A, DEV_B, DEV_C, clockFor, fakeNow, generateData, smallData } from './syncFixtures.ts';

/** 舊資料的樣子：沒有 id 的紀錄、字串的完成次數、不是物件的項目、看不懂的欄位、舊的卡池獎品 */
function legacyFixture() {
  return normalizeData({
    goals: { growth: [{ title: '沒有 id 的目標' }, { id: 'g1', title: 'ok' }], health: [], happiness: [], note: '看不懂的鍵' },
    majorTasks: [{ id: 'p1', indicatorId: 'growth', title: '計畫' }],
    subTasks: [
      { id: 't1', majorTaskId: 'p1', type: 'daily', title: '掃地', completionCount: '12' },
      { majorTaskId: 'p1', type: 'precise', title: '沒有 id 的任務' },
      { id: '', type: 'weekly', title: 'id 是空字串', completionCount: 'abc' },
      { id: 't9', type: 'infinite', completionCount: 3 },
    ],
    archivedSubTasks: [{ id: 'a1', type: 'precise', completed: true }],
    taskHistory: [{ taskId: 't1', title: '掃地', createdAt: '2020-01-01T00:00:00.000Z' }, { id: 'h1', taskId: 't1' }],
    lotteryPrizes: { N: [{ type: 'text', content: '舊獎品' }, { id: 'legacy-N-0', type: 'text', content: '撞到的' }], R: [], SR: [], SSR: [], UR: [] },
    rules: ['純文字準則', { id: 'r1', content: 'ok' }, 7],
    diaries: [{ date: '2020-01-01' }],
    lotteryTickets: '9',
    rewardFolderPath: 'D:\\pics',
  });
}

describe('fixLegacyIdentity', () => {
  it('沒有 id（或空字串）的紀錄補上固定的 id；不是物件的項目只回報；不修改傳入的內容', () => {
    const data = legacyFixture();
    const before = JSON.stringify(data);
    const { content, report } = fixLegacyIdentity(data);
    expect(JSON.stringify(data)).toBe(before);
    expect(report.assignedIds.map((a) => a.id).sort()).toEqual(
      // 沒有 notes、只有 diaries 的舊資料：normalizeData 轉出來的筆記沒有 id
      ['legacy-goals-growth-0', 'legacy-notes-0', 'legacy-subTasks-1', 'legacy-subTasks-2', 'legacy-taskHistory-0'].sort(),
    );
    expect((content.subTasks as { id: string }[]).map((t) => t.id)).toEqual(['t1', 'legacy-subTasks-1', 'legacy-subTasks-2', 't9']);
    expect(report.opaqueItems).toEqual([
      { collection: 'rules', listPath: 'rules', index: 0 },
      { collection: 'rules', listPath: 'rules', index: 2 },
    ]);
    expect(report.duplicateIds).toEqual([]);
    // 沒改的清單沿用原本的參考
    expect(content.rules).toBe(data.rules);
    expect(content.majorTasks).toBe(data.majorTasks);
    // 卡池：normalizeData 已經補過（legacy-N-0 撞到了，補成 legacy-N-0-2）
    expect((content.lotteryPrizes as Record<string, { id: string }[]>).N.map((p) => p.id)).toEqual(['legacy-N-0-2', 'legacy-N-0']);
    // 再做一次不會再變
    expect(fixLegacyIdentity(content).report.assignedIds).toEqual([]);
  });

  it('補的 id 和已有的 id 撞到時加 -2', () => {
    const data = normalizeData({ rules: [{ content: 'a' }, { id: 'legacy-rules-0' }] });
    const { report } = fixLegacyIdentity(data);
    expect(report.assignedIds.map((a) => a.id)).toEqual(['legacy-rules-0-2']);
  });

  it('同一個集合裡重複的 id（不同清單、同一個清單）都回報，不改名', () => {
    const data = normalizeData({
      subTasks: [{ id: 'dup', type: 'daily' }],
      archivedSubTasks: [{ id: 'dup', type: 'daily' }],
      rules: [{ id: 'r' }, { id: 'r' }],
      taskHistory: [{ id: 'dup' }],
    });
    const { content, report } = fixLegacyIdentity(data);
    expect(report.duplicateIds).toEqual([
      { collection: 'task', id: 'dup', places: [{ listPath: 'subTasks', index: 0 }, { listPath: 'archivedSubTasks', index: 0 }] },
      { collection: 'rules', id: 'r', places: [{ listPath: 'rules', index: 0 }, { listPath: 'rules', index: 1 }] },
    ]);
    expect(content.subTasks).toBe(data.subTasks);
  });

  it('id 不是字串（例如數字）的紀錄只回報', () => {
    const { report } = fixLegacyIdentity(normalizeData({ notes: [{ id: 5, title: 'x' }] }));
    expect(report.unsupportedIds).toEqual([{ collection: 'notes', listPath: 'notes', index: 0, id: 5 }]);
    expect(report.assignedIds).toEqual([]);
  });
});

describe('convertLegacy', () => {
  it('產生 dataSetId、floor、空的戳記；起始值＝現在的值；位置鍵照現在的順序', () => {
    const data = generateData({ seed: 11 });
    const clock = clockFor(DEV_A);
    const { content, meta, report } = convertLegacy(data, DEV_A, clock);
    expect(isDataSetId(meta.dataSetId)).toBe(true);
    expect(meta.formatVersion).toBe(SYNC_FORMAT_VERSION);
    expect(meta.deviceId).toBe(DEV_A);
    expect(meta.saveNo).toBe(0);
    expect(meta.stamps).toEqual({});
    expect(meta.created).toEqual({});
    expect(meta.deleted).toEqual({});
    expect(compareHlc(meta.floor, meta.clock)).toBe(0);
    expect(report.assignedIds).toEqual([]);
    expect(content).toEqual(data);
    // 只屬於這台的欄位不進 base
    expect(meta.base).toEqual(syncContentOf(data));
    expect('cloudConfig' in meta.base).toBe(false);
    // 起始值
    expect(meta.counters['@settings.lotteryTickets']).toEqual({ b: data.lotteryTickets, c: {} });
    for (const t of [...data.subTasks, ...data.archivedSubTasks]) {
      const c = meta.counters[`task:${t.id}.completionCount`];
      if (t.completionCount) expect(c).toEqual({ b: t.completionCount, c: {} });
      else expect(c).toBeUndefined();
    }
    // 每筆清單紀錄都有位置鍵，照位置鍵組回去和原本一樣
    const idx = indexRecords(meta.base);
    for (const [key, rec] of idx) if (rec.listPath !== null) expect(meta.pos[key]).toBeDefined();
    expect(deepEqual(materialize(idx, meta), meta.base)).toBe(true);
    // 轉換完馬上存檔沒有任何變動
    expect(stampChanges(meta, content, clock).changed).toBe(false);
    // 能通過讀檔的檢查
    expect(parseLocalMeta(JSON.parse(JSON.stringify(meta)))).toEqual(meta);
  });

  it('舊資料：補 id、字串的完成次數換成數字（Q18：照現在的值當起始值）、看不懂的東西原樣保留', () => {
    const data = legacyFixture();
    const { content, meta, report } = convertLegacy(data, DEV_A, clockFor(DEV_A), { dataSetId: DATA_SET });
    expect(meta.dataSetId).toBe(DATA_SET);
    expect(report.coercedCounters).toEqual([{ record: 'task:t1', field: 'completionCount', from: '12', to: 12 }]);
    expect(report.invalidCounters).toEqual([{ record: 'task:legacy-subTasks-2', field: 'completionCount' }]);
    const t1 = (content.subTasks as { id: string; completionCount?: unknown }[]).find((t) => t.id === 't1');
    expect(t1?.completionCount).toBe(12);
    expect(meta.counters['task:t1.completionCount']).toEqual({ b: 12, c: {} });
    expect(meta.counters['task:t9.completionCount']).toEqual({ b: 3, c: {} });
    expect(meta.counters['task:legacy-subTasks-2.completionCount']).toBeUndefined();
    expect(meta.counters['@settings.lotteryTickets']).toEqual({ b: 9, c: {} });
    expect(content.diaries).toEqual([{ date: '2020-01-01' }]);
    expect((content.goals as Record<string, unknown>).note).toBe('看不懂的鍵');
    expect(content.rules).toEqual(['純文字準則', { id: 'r1', content: 'ok' }, 7]);
    expect(content.rewardFolderPath).toBe('D:\\pics');
    expect(deepEqual(materialize(indexRecords(meta.base), meta), meta.base)).toBe(true);
  });

  it('有重複的 id：拒絕轉換（A9），錯誤裡有報告', () => {
    const data = normalizeData({ subTasks: [{ id: 'd', type: 'daily' }], archivedSubTasks: [{ id: 'd', type: 'daily' }] });
    try {
      convertLegacy(data, DEV_A, clockFor(DEV_A));
      throw new Error('應該要丟錯');
    } catch (err) {
      expect(err).toBeInstanceOf(ConversionError);
      expect((err as ConversionError).code).toBe('LEGACY_DUPLICATE_IDS');
      expect((err as ConversionError).report?.duplicateIds[0]).toMatchObject({ collection: 'task', id: 'd' });
    }
  });

  it('id 不是字串、已經轉換過、時鐘不是這台的：拒絕', () => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return (err as ConversionError).code;
      }
      return null;
    };
    expect(code(() => convertLegacy(normalizeData({ notes: [{ id: 1 }] }), DEV_A, clockFor(DEV_A)))).toBe('LEGACY_UNSUPPORTED_IDS');
    expect(code(() => convertLegacy({ ...smallData(), _sync: {} }, DEV_A, clockFor(DEV_A)))).toBe('ALREADY_CONVERTED');
    expect(code(() => convertLegacy(smallData(), DEV_A, clockFor(DEV_B)))).toBe('DEVICE_MISMATCH');
  });
});

describe('bootstrapFromCloud', () => {
  const cloudDoc = () => {
    const conv = convertLegacy(smallData(), DEV_A, clockFor(DEV_A), { dataSetId: DATA_SET });
    const edited = stampChanges(conv.meta, { ...conv.content, lotteryTickets: 30 }, createClock({ deviceId: DEV_A, now: fakeNow(), last: conv.meta.clock }));
    return { ...edited.meta.base, _sync: { ...toSharedMeta(edited.meta), retired: [DEV_C] } } as CloudDoc;
  };

  it('採用雲端的 dataSetId、起始值和同步資訊；裝置代號是這台的；時鐘比雲端的新', () => {
    const doc = cloudDoc();
    const { content, meta } = bootstrapFromCloud([doc], DEV_B);
    expect(meta.dataSetId).toBe(DATA_SET);
    expect(meta.deviceId).toBe(DEV_B);
    expect(meta.saveNo).toBe(0);
    expect(meta.retired).toBeUndefined();
    expect(meta.counters).toEqual(doc._sync.counters);
    expect(meta.pos).toEqual(doc._sync.pos);
    expect(meta.floor).toBe(doc._sync.floor);
    expect(compareHlc(meta.clock, doc._sync.clock)).toBeGreaterThanOrEqual(0);
    expect(content.lotteryTickets).toBe(30);
    expect(content.cloudConfig.url).toBe('');
    const { _sync: _s, ...docContent } = doc;
    expect(meta.base).toEqual(docContent);
    // 從雲端開始後馬上存檔沒有任何變動
    expect(stampChanges(meta, content, createClock({ deviceId: DEV_B, last: meta.clock })).changed).toBe(false);
  });

  it('好幾個檔要給合併函式；資料組不同、格式太新、代號已經用過、沒有檔案：拒絕', () => {
    const doc = cloudDoc();
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return (err as ConversionError).code;
      }
      return null;
    };
    const other = { ...doc, _sync: { ...doc._sync, deviceId: DEV_C, retired: undefined } } as CloudDoc;
    expect(code(() => bootstrapFromCloud([doc, other], DEV_B))).toBe('JOIN_REQUIRED');
    expect(bootstrapFromCloud([doc, other], DEV_B, { join: (docs) => docs[0] }).meta.deviceId).toBe(DEV_B);
    expect(code(() => bootstrapFromCloud([doc, { ...other, _sync: { ...other._sync, dataSetId: 'ffffffffffffffff' } } as CloudDoc], DEV_B))).toBe('DIFFERENT_DATA_SETS');
    expect(code(() => bootstrapFromCloud([{ ...doc, _sync: { ...doc._sync, formatVersion: 99 } } as CloudDoc], DEV_B))).toBe('FORMAT_TOO_NEW');
    expect(code(() => bootstrapFromCloud([doc], DEV_A))).toBe('DEVICE_ID_IN_USE');
    expect(code(() => bootstrapFromCloud([doc], DEV_C))).toBe('DEVICE_ID_IN_USE');
    expect(code(() => bootstrapFromCloud([], DEV_B))).toBe('NO_CLOUD_DOCS');
    expect(code(() => bootstrapFromCloud([{ ...doc, _sync: { ...doc._sync, clock: 'bad' } } as CloudDoc], DEV_B))).toBe('INVALID_CLOUD_DOC');
  });
});
