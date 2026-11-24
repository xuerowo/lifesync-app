import { describe, it, expect } from 'vitest';
import {
  EXTRAS_GROUP,
  contentHash,
  extrasKey,
  indexRecords,
  materialize,
  syncContentOf,
  withLocalOnly,
} from '../src/sync/index.ts';
import type { RecordIndex } from '../src/sync/index.ts';
import type { CounterState } from '../src/sync/model.ts';
import { convertLegacy } from '../src/sync/convert.ts';
import { deepEqual } from '../src/sync/canonical.ts';
import { SETTINGS_KEY } from '../src/sync/schema.ts';
import { normalizeData } from '../src/shared/defaultData.ts';
import { DEV_A, clockFor, generateData, smallData } from './syncFixtures.ts';
import { createRng } from './syncRandom.ts';

const posOf = (content: Record<string, unknown>) => convertLegacy(content, DEV_A, clockFor(DEV_A)).meta.pos;

describe('indexRecords：把資料拆成紀錄', () => {
  it('每筆紀錄的紀錄鍵、群組、清單路徑', () => {
    const data = smallData();
    const idx = indexRecords(data as unknown as Record<string, unknown>);
    const task = data.subTasks[0];
    expect(idx.get(`task:${task.id}`)).toMatchObject({ group: 'task', listPath: 'subTasks', record: task, opaque: false });
    const goal = data.goals.health[1];
    expect(idx.get(`goal:${goal.id}`)).toMatchObject({ group: 'goal', listPath: 'goals/health', index: 1 });
    const prize = data.lotteryPrizes.SR[2];
    expect(idx.get(`prize:${prize.id}`)).toMatchObject({ group: 'prize', listPath: 'lotteryPrizes/SR' });
    const archived = data.archivedSubTasks[0];
    expect(idx.get(`task:${archived.id}`)?.listPath).toBe('archivedSubTasks');
    expect(idx.get(`taskHistory:${data.taskHistory[0].id}`)?.group).toBe('taskHistory');
  });

  it('頂層設定：只屬於這台的欄位不算，看不懂的頂層欄位算', () => {
    const data = { ...smallData(), diaries: [{ date: '2020-01-01' }], someFlag: true, _sync: { x: 1 } } as Record<string, unknown>;
    const settings = indexRecords(data).get(SETTINGS_KEY)?.record as Record<string, unknown>;
    expect(Object.keys(settings).sort()).toEqual(['diaries', 'lotteryProbability', 'lotteryTickets', 'someFlag']);
    for (const key of indexRecords(data).keys()) expect(key.startsWith('cloudConfig')).toBe(false);
  });

  it('不是物件、或沒有 id 的項目用內容雜湊當紀錄鍵；內容一樣的第二個起加 ~2', () => {
    const data = normalizeData({ rules: ['準則一', { content: '沒有 id' }, '準則一', null, { id: 'r1', content: 'x' }] });
    const idx = indexRecords(data as unknown as Record<string, unknown>);
    const keys = [...idx.keys()].filter((k) => k.startsWith('rules:'));
    const h = contentHash('準則一');
    expect(keys).toEqual([`rules:#${h}`, `rules:#${contentHash({ content: '沒有 id' })}`, `rules:#${h}~2`, `rules:#${contentHash(null)}`, 'rules:r1']);
    expect(idx.get(`rules:#${h}`)?.opaque).toBe(true);
    expect(idx.get('rules:r1')?.opaque).toBe(false);
  });

  it('同一個集合裡重複的 id：第二個起加 ~2（照清單順序），不和原本的鍵撞在一起', () => {
    const data = normalizeData({
      subTasks: [{ id: 'x', type: 'daily' }, { id: 'x~2', type: 'daily' }],
      archivedSubTasks: [{ id: 'x', type: 'daily', completed: true }],
    });
    const idx = indexRecords(data as unknown as Record<string, unknown>);
    expect(idx.get('task:x')?.listPath).toBe('subTasks');
    expect(idx.get('task:x~2')?.record).toMatchObject({ id: 'x~2' });
    expect(idx.get('task:x~3')?.listPath).toBe('archivedSubTasks');
  });

  it('不同集合的同一個 id 是不同的紀錄', () => {
    const data = normalizeData({ subTasks: [{ id: 'same', type: 'daily' }], taskHistory: [{ id: 'same' }] });
    const idx = indexRecords(data as unknown as Record<string, unknown>);
    expect(idx.has('task:same')).toBe(true);
    expect(idx.has('taskHistory:same')).toBe(true);
  });

  it('goals、lotteryPrizes 裡看不懂的鍵：非空陣列是清單，其他放進額外欄位紀錄', () => {
    const data = normalizeData({
      goals: { growth: [], health: [], happiness: [], future: [{ id: 'g9', title: '新維度' }], emptyOne: [], note: 'hi', meta: { v: 1 } },
      lotteryPrizes: { N: [], LR: [{ id: 'p9', type: 'text', content: '傳說' }], flag: false },
    });
    const idx = indexRecords(data as unknown as Record<string, unknown>);
    expect(idx.get('goal:g9')?.listPath).toBe('goals/future');
    expect(idx.get('prize:p9')?.listPath).toBe('lotteryPrizes/LR');
    expect(idx.get(extrasKey('goals'))).toMatchObject({ group: EXTRAS_GROUP, record: { emptyOne: [], note: 'hi', meta: { v: 1 } } });
    expect(idx.get(extrasKey('lotteryPrizes'))?.record).toEqual({ flag: false });
  });

  it('只拆指定的集合（頂層設定一定會拆）', () => {
    const data = smallData() as unknown as Record<string, unknown>;
    const idx = indexRecords(data, { collections: new Set(['rules'] as const) });
    const groups = new Set([...idx.values()].map((r) => r.group));
    expect([...groups].sort()).toEqual([SETTINGS_KEY, 'rules'].sort());
  });
});

describe('materialize：把紀錄組回資料', () => {
  const roundTrip = (content: Record<string, unknown>, pos = posOf(content)) => materialize(indexRecords(content), { pos, counters: {} });

  it('排好順序的內容拆開再組回去一模一樣（小份、大份、空的）', () => {
    for (const data of [smallData(), generateData({ seed: 3 }), normalizeData({})]) {
      const content = syncContentOf(data);
      expect(deepEqual(roundTrip(content), content)).toBe(true);
    }
  });

  it('看不懂的頂層欄位、goals／lotteryPrizes 裡看不懂的鍵、不是物件的項目都保留', () => {
    const content = syncContentOf(
      normalizeData({
        diaries: [{ date: '2020-01-01', text: 'old' }],
        weird: { nested: [1, 2] },
        rules: ['純文字準則', 42, null, { id: 'r1', content: 'ok' }, '純文字準則'],
        goals: { growth: [{ id: 'g1', title: 'a' }], health: [], happiness: [], future: [{ id: 'g9' }], emptyOne: [], note: 'hi' },
        lotteryPrizes: { N: [], LR: [{ id: 'p9', type: 'text', content: 'x' }], flag: false },
      }),
    );
    const out = roundTrip(content);
    expect(deepEqual(out, content)).toBe(true);
    expect(out.rules).toEqual(['純文字準則', 42, null, { id: 'r1', content: 'ok' }, '純文字準則']);
  });

  it('Map 的順序不影響結果：照位置鍵排', () => {
    const content = syncContentOf(generateData({ seed: 5, history: 50 }));
    const pos = posOf(content);
    const idx = indexRecords(content);
    const shuffled: RecordIndex = new Map(createRng(9).shuffle([...idx.entries()]));
    expect(deepEqual(materialize(shuffled, { pos, counters: {} }), content)).toBe(true);
  });

  it('位置鍵相同時照同分規則：歷史紀錄新的在前；沒有同分規則時照紀錄鍵', () => {
    const content = syncContentOf(
      normalizeData({
        taskHistory: [
          { id: 'h1', completedAt: '2026-01-01T00:00:00.000Z' },
          { id: 'h2', completedAt: '2026-03-01T00:00:00.000Z' },
          { id: 'h3', createdAt: '2026-02-01T00:00:00.000Z' },
        ],
        rules: [{ id: 'r2' }, { id: 'r1' }],
      }),
    );
    const pos = { 'taskHistory:h1': 'a0', 'taskHistory:h2': 'a0', 'taskHistory:h3': 'a0', 'rules:r1': 'a0', 'rules:r2': 'a0' };
    const out = materialize(indexRecords(content), { pos, counters: {} });
    expect((out.taskHistory as { id: string }[]).map((h) => h.id)).toEqual(['h2', 'h3', 'h1']);
    expect((out.rules as { id: string }[]).map((h) => h.id)).toEqual(['r1', 'r2']);
  });

  it('紀錄換了清單：組回去在新的清單裡', () => {
    const data = smallData();
    const content = syncContentOf(data);
    const pos = posOf(content);
    const idx = indexRecords(content);
    const task = data.subTasks[0];
    const rk = `task:${task.id}`;
    idx.set(rk, { ...(idx.get(rk) as NonNullable<ReturnType<typeof idx.get>>), listPath: 'archivedSubTasks' });
    const out = materialize(idx, { pos, counters: {} });
    expect((out.subTasks as { id: string }[]).some((t) => t.id === task.id)).toBe(false);
    expect((out.archivedSubTasks as { id: string }[]).some((t) => t.id === task.id)).toBe(true);
  });

  it('計數器欄位換成計數器目前的值（只換有計數器的；可以是負的）', () => {
    const data = smallData();
    const content = syncContentOf(data);
    const task = [...data.subTasks, ...data.archivedSubTasks].find((t) => t.completionCount !== undefined);
    if (!task) throw new Error('測試資料裡要有重複任務');
    const counters: Record<string, CounterState> = {
      [`task:${task.id}.completionCount`]: { b: 5, c: { [DEV_A]: [2, 'x'], bbbbbbbbbbbb: [-1, 'y'] } },
      '@settings.lotteryTickets': { b: 1, c: { [DEV_A]: [-4, 'x'] } },
    };
    const out = materialize(indexRecords(content), { pos: posOf(content), counters });
    const all = [...(out.subTasks as { id: string; completionCount?: number }[]), ...(out.archivedSubTasks as { id: string; completionCount?: number }[])];
    expect(all.find((t) => t.id === task.id)?.completionCount).toBe(6);
    expect(out.lotteryTickets).toBe(-3);
    // 沒有計數器的紀錄原樣
    const other = all.find((t) => t.id !== task.id && t.completionCount !== undefined);
    if (other) expect(other).toBe([...data.subTasks, ...data.archivedSubTasks].find((t) => t.id === other.id));
  });

  it('withLocalOnly 把只屬於這台的欄位放回去（不含 _sync）', () => {
    const data = { ...smallData(), rewardFolderPath: 'D:\\pics', _sync: { a: 1 } } as Record<string, unknown>;
    const content = syncContentOf(data);
    expect('cloudConfig' in content || 'rewardFolderPath' in content || '_sync' in content).toBe(false);
    const back = withLocalOnly(content, data);
    expect(back.rewardFolderPath).toBe('D:\\pics');
    expect(back.cloudConfig).toBe(data.cloudConfig);
    expect('_sync' in back).toBe(false);
  });
});
