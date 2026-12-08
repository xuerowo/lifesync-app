import { describe, it, expect } from 'vitest';
import {
  COLLECTIONS,
  COLLECTION_LIST,
  GOAL_KEYS,
  LOCAL_ONLY_TOP,
  PRIZE_KEYS,
  SETTINGS,
  SETTINGS_KEY,
  POSITION_STAMP,
  STATUS_GROUP,
  classifyTopKey,
  compareTieBreak,
  listPath,
  listPathsOf,
  parseListPath,
  settingsStampKeyOf,
  stampKeyOf,
} from '../src/sync/schema.ts';
import {
  counterKey,
  counterTotal,
  effectiveDeletion,
  isDataSetId,
  isDeviceId,
  newDataSetId,
  newDeviceId,
  parseCounterKey,
  parseRecordKey,
  recordKey,
} from '../src/sync/model.ts';
import * as schema from '../src/sync/schema.ts';
import { SYNC_FORMAT_VERSION, SYNC_META_KEY } from '../src/sync/format.ts';
import { RARITIES, createDefaultData, normalizeData } from '../src/shared/defaultData.ts';

describe('集合登記表（schema.ts）和實際資料格式一致', () => {
  it('資料檔的每個頂層欄位剛好歸一個地方管（集合、只屬於這台、頂層設定）', () => {
    const data = createDefaultData();
    const kinds = Object.fromEntries(Object.keys(data).map((k) => [k, classifyTopKey(k).kind]));
    expect(kinds).toEqual({
      goals: 'collection',
      majorTasks: 'collection',
      subTasks: 'collection',
      archivedTasks: 'collection',
      archivedSubTasks: 'collection',
      rewardFolderPath: 'localOnly',
      lotteryPrizes: 'collection',
      lotteryProbability: 'settings',
      rewardHistory: 'collection',
      archivedGoals: 'collection',
      achievements: 'collection',
      notes: 'collection',
      rules: 'collection',
      ruleViolations: 'collection',
      pomodoroHistory: 'collection',
      lotteryTickets: 'settings',
      taskHistory: 'collection',
      cloudConfig: 'localOnly',
    });
    expect(classifyTopKey('_sync').kind).toBe('localOnly');
    // 看不懂的欄位（例如舊版的 diaries）歸頂層設定，整個保留
    expect(classifyTopKey('diaries').kind).toBe('settings');
    expect(classifyTopKey('someFutureField').kind).toBe('settings');
  });

  it('資料檔裡每個陣列欄位都是某個集合的清單，每個清單只屬於一個集合', () => {
    const data = createDefaultData() as unknown as Record<string, unknown>;
    const arrayTops = Object.keys(data).filter((k) => Array.isArray(data[k])).sort();
    const listTops = COLLECTION_LIST.flatMap((def) => def.lists).sort();
    expect(listTops).toEqual(arrayTops);
    expect(new Set(listTops).size).toBe(listTops.length);
  });

  it('以鍵分組的清單：目標的維度、卡池的稀有度和 defaultData 相同', () => {
    const data = createDefaultData();
    expect([...GOAL_KEYS]).toEqual(Object.keys(data.goals));
    expect([...PRIZE_KEYS]).toEqual(RARITIES);
    expect([...PRIZE_KEYS]).toEqual(Object.keys(data.lotteryPrizes));
    expect(COLLECTIONS.goal.keyedLists?.top).toBe('goals');
    expect(COLLECTIONS.prize.keyedLists?.top).toBe('lotteryPrizes');
  });

  it('草案的表：狀態組、計數器、上層、同分規則', () => {
    expect(COLLECTIONS.plan.statusFields).toEqual(['completed', 'completedAt']);
    expect(COLLECTIONS.task.statusFields).toEqual([
      'completed',
      'completedAt',
      'stoppedAt',
      'archivedWithPlanId',
      'priorityOrderBeforeArchive',
    ]);
    expect(COLLECTIONS.goal.statusFields).toEqual(['indicatorId', 'completedAt']);
    expect(COLLECTIONS.task.counters).toEqual(['completionCount']);
    expect(COLLECTIONS.task.parent).toEqual({ field: 'majorTaskId', collection: 'plan' });
    expect(COLLECTIONS.taskHistory.parent).toEqual({ field: 'taskId', collection: 'task' });
    expect(COLLECTION_LIST.filter((d) => d.newestFirstBy).map((d) => d.name)).toEqual([
      'taskHistory',
      'rewardHistory',
      'pomodoroHistory',
      'ruleViolations',
    ]);
    expect(COLLECTIONS.ruleViolations.newestFirstBy).toEqual(['violatedAt']);
    expect(COLLECTIONS.ruleViolations.parent).toBeUndefined();
    expect(SETTINGS.atomic).toEqual(['lotteryProbability']);
    expect(SETTINGS.counters).toEqual(['lotteryTickets']);
    expect([...LOCAL_ONLY_TOP]).toEqual(['cloudConfig', 'rewardFolderPath', '_sync']);
    expect(SETTINGS_KEY).toBe('@settings');
  });

  it('格式版本和 _sync 欄位名稱只定義在 format.ts（schema.ts 不重複定義）', () => {
    expect(SYNC_FORMAT_VERSION).toBe(2);
    expect(Object.keys(schema)).not.toContain('SYNC_FORMAT_VERSION');
    expect(Object.keys(schema)).not.toContain('SYNC_META_KEY');
    expect(LOCAL_ONLY_TOP).toContain(SYNC_META_KEY);
  });

  it('位置鍵有自己的戳記 @pos，不在狀態組裡（調順序不能撤銷另一台的完成、歸檔）', () => {
    expect(POSITION_STAMP).toBe('@pos');
    expect(POSITION_STAMP).not.toBe(STATUS_GROUP);
    for (const def of COLLECTION_LIST) {
      expect(def.statusFields).not.toContain('pos');
      expect(def.statusFields).not.toContain(POSITION_STAMP);
      // 紀錄的欄位不會對到 @pos
      for (const field of [...def.statusFields, 'title', 'sortOrder', 'priorityOrder']) {
        expect(stampKeyOf(def, field)).not.toBe(POSITION_STAMP);
      }
    }
  });

  it('上層關係指向存在的集合', () => {
    for (const def of COLLECTION_LIST) {
      if (def.parent) expect(COLLECTIONS[def.parent.collection]).toBeDefined();
    }
  });

  it('欄位在戳記裡的鍵：狀態組共用 @status，計數器和 id 不蓋戳記', () => {
    const task = COLLECTIONS.task;
    expect(stampKeyOf(task, 'completed')).toBe(STATUS_GROUP);
    expect(stampKeyOf(task, 'archivedWithPlanId')).toBe(STATUS_GROUP);
    expect(stampKeyOf(task, 'title')).toBe('title');
    expect(stampKeyOf(task, 'isPriority')).toBe('isPriority');
    expect(stampKeyOf(task, 'completionCount')).toBeNull();
    expect(stampKeyOf(task, 'id')).toBeNull();
    expect(settingsStampKeyOf('lotteryTickets')).toBeNull();
    expect(settingsStampKeyOf('lotteryProbability')).toBe('lotteryProbability');
  });
});

describe('清單路徑', () => {
  it('組成與拆開', () => {
    expect(listPath('majorTasks')).toBe('majorTasks');
    expect(listPath('goals', 'growth')).toBe('goals/growth');
    expect(parseListPath('goals/growth')).toEqual({ top: 'goals', key: 'growth' });
    expect(parseListPath('lotteryPrizes/a/b')).toEqual({ top: 'lotteryPrizes', key: 'a/b' });
    expect(parseListPath('rules')).toEqual({ top: 'rules' });
    expect(() => listPath('a/b')).toThrow(RangeError);
  });

  it('listPathsOf：固定清單 + 已知的鍵 + 物件裡其他是陣列的鍵（normalizeData 會保留看不懂的鍵）', () => {
    const data = normalizeData({ goals: { growth: [], zeta: [], alpha: [{ id: 'g' }], junk: 'x' } });
    expect(listPathsOf(COLLECTIONS.goal, data as unknown as Record<string, unknown>)).toEqual([
      'archivedGoals',
      'goals/growth',
      'goals/health',
      'goals/happiness',
      'goals/alpha',
      'goals/zeta',
    ]);
    expect(listPathsOf(COLLECTIONS.prize, createDefaultData() as unknown as Record<string, unknown>)).toEqual([
      'lotteryPrizes/N',
      'lotteryPrizes/R',
      'lotteryPrizes/SR',
      'lotteryPrizes/SSR',
      'lotteryPrizes/UR',
    ]);
    expect(listPathsOf(COLLECTIONS.task, {})).toEqual(['subTasks', 'archivedSubTasks']);
  });
});

describe('同分規則（歷史類清單新的在前）', () => {
  it('完成紀錄：看 completedAt，沒有時看 createdAt；有時間的在前', () => {
    const def = COLLECTIONS.taskHistory;
    const older = { completedAt: '2026-01-01T00:00:00.000Z' };
    const newer = { completedAt: '2026-01-02T00:00:00.000Z' };
    const legacy = { createdAt: '2026-01-03T00:00:00.000Z' };
    expect(compareTieBreak(def, newer, older)).toBeLessThan(0);
    expect(compareTieBreak(def, older, newer)).toBeGreaterThan(0);
    expect(compareTieBreak(def, legacy, newer)).toBeLessThan(0);
    expect(compareTieBreak(def, {}, older)).toBeGreaterThan(0);
    expect(compareTieBreak(def, older, { ...older })).toBe(0);
  });

  it('抽卡紀錄看 timestamp，番茄鐘紀錄看 startTime；其他清單沒有同分規則', () => {
    expect(compareTieBreak(COLLECTIONS.rewardHistory, { timestamp: 'b' }, { timestamp: 'a' })).toBeLessThan(0);
    expect(compareTieBreak(COLLECTIONS.pomodoroHistory, { startTime: 'b' }, { startTime: 'a' })).toBeLessThan(0);
    expect(compareTieBreak(COLLECTIONS.rules, { createdAt: 'b' }, { createdAt: 'a' })).toBe(0);
  });
});

describe('紀錄鍵、計數器鍵、代號（model.ts）', () => {
  it('紀錄鍵', () => {
    expect(recordKey('task', 'abc')).toBe('task:abc');
    expect(parseRecordKey('task:abc')).toEqual({ collection: 'task', id: 'abc' });
    expect(parseRecordKey('prize:legacy-UR-0')).toEqual({ collection: 'prize', id: 'legacy-UR-0' });
    expect(parseRecordKey('notes:a:b')).toEqual({ collection: 'notes', id: 'a:b' });
    expect(parseRecordKey('@settings')).toEqual({ collection: '@settings' });
    expect(parseRecordKey('nope:1')).toBeNull();
    expect(parseRecordKey('task:')).toBeNull();
    expect(parseRecordKey('constructor:1')).toBeNull();
    expect(() => recordKey('task', '')).toThrow(RangeError);
  });

  it('計數器鍵：紀錄 id 裡有「.」也拆得開', () => {
    expect(counterKey('@settings', 'lotteryTickets')).toBe('@settings.lotteryTickets');
    expect(parseCounterKey('task:1.5.completionCount')).toEqual({ record: 'task:1.5', field: 'completionCount' });
    expect(parseCounterKey('nodot')).toBeNull();
    expect(() => counterKey('task:a', 'a.b')).toThrow(RangeError);
  });

  it('計數器目前值 = 起始值 + 各裝置累計', () => {
    expect(counterTotal(undefined)).toBe(0);
    expect(counterTotal({ c: {} })).toBe(0);
    expect(counterTotal({ b: 10, c: { aaa: [3, 'x'], bbb: [-5, 'y'] } })).toBe(8);
  });

  it('刪除記號：分裝置記，刪除時間取最新的', () => {
    expect(effectiveDeletion(undefined)).toBeNull();
    expect(effectiveDeletion({})).toBeNull();
    expect(effectiveDeletion({ aaa: '000000001-0000-aaa', bbb: '000000002-0000-bbb' })).toBe('000000002-0000-bbb');
  });

  it('新的裝置代號、資料組代號格式正確且不重複', () => {
    const ids = new Set(Array.from({ length: 200 }, newDeviceId));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(isDeviceId(id)).toBe(true);
    expect(isDataSetId(newDataSetId())).toBe(true);
    expect(isDeviceId('A1B2C3D4E5F6')).toBe(false);
    expect(isDeviceId('a1b2c3d4e5f')).toBe(false);
    expect(isDataSetId('a1b2c3d4e5f6')).toBe(false);
  });
});
