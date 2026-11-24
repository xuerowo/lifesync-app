import { describe, it, expect } from 'vitest';
import { fieldStampOf, stampChanges } from '../src/sync/diff.ts';
import { bootstrapFromCloud, convertLegacy } from '../src/sync/convert.ts';
import { contentHash, extrasKey, indexRecords, materialize } from '../src/sync/index.ts';
import { counterTotal, effectiveDeletion } from '../src/sync/model.ts';
import type { CloudDoc, CounterState, SyncMetaLocal } from '../src/sync/model.ts';
import { toSharedMeta } from '../src/sync/metaIo.ts';
import { createClock } from '../src/sync/hlc.ts';
import type { HlcClock } from '../src/sync/hlc.ts';
import { deepEqual } from '../src/sync/canonical.ts';
import { normalizeData } from '../src/shared/defaultData.ts';
import type { ArchivedSubTask, LifeSyncData, SubTask } from '../src/types/data.ts';
import { DATA_SET, DEV_A, DEV_B, fakeNow, smallData } from './syncFixtures.ts';

type Data = LifeSyncData & Record<string, unknown>;

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const child of Object.values(v)) deepFreeze(child);
  }
  return v;
}

function setup(data: LifeSyncData = smallData()) {
  const clock = createClock({ deviceId: DEV_A, now: fakeNow() });
  const conv = convertLegacy(data, DEV_A, clock, { dataSetId: DATA_SET });
  return { clock, meta: conv.meta, data: conv.content as Data };
}

/** 一個有完成次數的重複任務（在 subTasks 裡） */
function repeatTask(data: LifeSyncData): SubTask {
  const t = data.subTasks.find((s) => s.type !== 'precise' && (s.completionCount ?? 0) > 0);
  if (!t) throw new Error('測試資料裡要有進行中、完成過的重複任務');
  return t;
}

const total = (meta: SyncMetaLocal, key: string) => counterTotal(meta.counters[key]);

describe('stampChanges：沒有變動', () => {
  it('時鐘不走、同步資訊不變，只有 base 換成這次的內容（不含只屬於這台的欄位）', () => {
    const { clock, meta, data } = setup();
    const before = clock.current();
    const next = { ...data, cloudConfig: { ...data.cloudConfig, url: 'https://example.test' }, rewardFolderPath: 'D:\\x' };
    const r = stampChanges(meta, next, clock);
    expect(r.changed).toBe(false);
    expect(clock.current()).toBe(before);
    expect(r.meta.clock).toBe(meta.clock);
    expect(r.meta.stamps).toBe(meta.stamps);
    expect(r.meta.pos).toBe(meta.pos);
    expect(r.meta.counters).toBe(meta.counters);
    expect('cloudConfig' in r.meta.base || 'rewardFolderPath' in r.meta.base).toBe(false);
    expect(r.meta.base.subTasks).toBe(next.subTasks);
  });

  it('內容一樣、但物件不是同一個（例如讀檔後）也不算變動', () => {
    const { clock, meta, data } = setup();
    const r = stampChanges(meta, JSON.parse(JSON.stringify(data)), clock);
    expect(r.changed).toBe(false);
  });

  it('不修改傳入的同步資訊', () => {
    const { clock, meta, data } = setup();
    deepFreeze(meta);
    const next = { ...data, rules: [...data.rules].reverse(), notes: data.notes.slice(1) };
    expect(() => stampChanges(meta, next, clock)).not.toThrow();
  });

  it('時鐘的裝置代號不對時丟錯', () => {
    const { meta, data } = setup();
    expect(() => stampChanges(meta, data, createClock({ deviceId: DEV_B }))).toThrow(RangeError);
  });
});

describe('stampChanges：只比有變的集合（和 base 是同一個陣列就跳過）', () => {
  it('沒變的清單不處理：位置鍵不見了也不會補（集合整個跳過）；換成新陣列才會重新處理', () => {
    const { clock, meta, data } = setup();
    const pos = Object.fromEntries(Object.entries(meta.pos).filter(([k]) => !k.startsWith('rules:')));
    const r1 = stampChanges({ ...meta, pos }, { ...data }, clock);
    expect(r1.changed).toBe(false);
    const r2 = stampChanges({ ...meta, pos }, { ...data, rules: [...data.rules] }, clock);
    expect(r2.changed).toBe(true);
    expect(Object.keys(r2.meta.pos).filter((k) => k.startsWith('rules:'))).toHaveLength(data.rules.length);
  });
});

describe('stampChanges：新增紀錄', () => {
  it('新的紀錄只記建立時間、給位置鍵，欄位不蓋戳記；新的計數器從 0 加上去', () => {
    const { clock, meta, data } = setup();
    const task: SubTask = { id: 'new-task', type: 'daily', title: '新任務', completionCount: 3, sortOrder: 99 };
    const r = stampChanges(meta, { ...data, subTasks: [...data.subTasks, task] }, clock);
    const rk = 'task:new-task';
    expect(r.summary.created).toEqual([rk]);
    expect(r.meta.created[rk]).toBe(r.meta.clock);
    expect(r.meta.stamps[rk]).toBeUndefined();
    expect(fieldStampOf(r.meta, rk, 'title')).toBe(r.meta.created[rk]);
    expect(r.meta.pos[rk] > r.meta.pos[`task:${data.subTasks.at(-1)?.id}`]).toBe(true);
    expect(r.meta.counters[`${rk}.completionCount`]).toEqual({ c: { [DEV_A]: [3, r.meta.clock] } });
    expect(r.summary.repositioned).toEqual([]);
  });

  it('加在最前面的歷史紀錄排在最前面', () => {
    const { clock, meta, data } = setup();
    const rec = { id: 'h-new', taskId: 'x', completedAt: '2027-01-01T00:00:00.000Z', rewardTickets: 1 };
    const next = { ...data, taskHistory: [rec, ...data.taskHistory] };
    const r = stampChanges(meta, next, clock);
    const out = materialize(indexRecords(next), r.meta);
    expect((out.taskHistory as { id: string }[])[0].id).toBe('h-new');
    expect(deepEqual(out.taskHistory, next.taskHistory)).toBe(true);
  });
});

describe('stampChanges：修改紀錄', () => {
  it('只蓋變了的欄位；同一次存檔的戳記都是同一個 tick', () => {
    const { clock, meta, data } = setup();
    const [t0, t1] = data.subTasks;
    const next = {
      ...data,
      subTasks: data.subTasks.map((t) => (t === t0 ? { ...t, title: '改名', startTime: '07:00' } : t === t1 ? { ...t, noTime: !t.noTime } : t)),
    };
    const r = stampChanges(meta, next, clock);
    const at = r.meta.clock;
    expect(r.meta.stamps[`task:${t0.id}`]).toEqual({ title: at, startTime: at });
    expect(r.meta.stamps[`task:${t1.id}`]).toEqual({ noTime: at });
    expect(r.summary.edited.sort()).toEqual([`task:${t0.id}`, `task:${t1.id}`].sort());
    // 下一次存檔的 tick 比較大
    const r2 = stampChanges(r.meta, { ...next, subTasks: next.subTasks.map((t) => (t.id === t0.id ? { ...t, title: '再改' } : t)) }, clock);
    expect(r2.meta.stamps[`task:${t0.id}`].title > at).toBe(true);
    expect(r2.meta.stamps[`task:${t0.id}`].startTime).toBe(at);
  });

  it('拿掉欄位也算變動', () => {
    const { clock, meta, data } = setup();
    const t = data.subTasks[0];
    const { startTime: _gone, ...rest } = t;
    const r = stampChanges(meta, { ...data, subTasks: data.subTasks.map((x) => (x === t ? rest : x)) }, clock);
    expect(r.meta.stamps[`task:${t.id}`]).toEqual({ startTime: r.meta.clock });
  });

  it('狀態組的欄位蓋 @status，不蓋欄位名稱', () => {
    const { clock, meta, data } = setup();
    const t = data.archivedSubTasks[0];
    const r = stampChanges(meta, { ...data, archivedSubTasks: data.archivedSubTasks.map((x) => (x === t ? { ...x, completedAt: '2027-01-01T00:00:00.000Z' } : x)) }, clock);
    expect(r.meta.stamps[`task:${t.id}`]).toEqual({ '@status': r.meta.clock });
  });

  it('完成次數改了：這台的格子加上差額，不蓋戳記（可以變成負的）', () => {
    const { clock, meta, data } = setup();
    const t = repeatTask(data);
    const rk = `task:${t.id}`;
    const ck = `${rk}.completionCount`;
    const base = t.completionCount as number;
    const r = stampChanges(meta, { ...data, subTasks: data.subTasks.map((x) => (x === t ? { ...x, completionCount: base + 1, lastCompletedAt: 'z' } : x)) }, clock);
    expect(r.meta.counters[ck]).toEqual({ b: base, c: { [DEV_A]: [1, r.meta.clock] } });
    expect(r.meta.stamps[rk]).toEqual({ lastCompletedAt: r.meta.clock });
    expect(r.summary.counters).toEqual([ck]);
    const r2 = stampChanges(r.meta, { ...data, subTasks: data.subTasks.map((x) => (x === t ? { ...x, completionCount: -2 } : x)) }, clock);
    expect(total(r2.meta, ck)).toBe(-2);
    expect(r2.meta.counters[ck].c[DEV_A][0]).toBe(-2 - base);
  });

  it('A2：計數器已經有別台的格子時，差額跟目前的合計比', () => {
    const { clock, meta, data } = setup();
    const t = repeatTask(data);
    const ck = `task:${t.id}.completionCount`;
    const b = t.completionCount as number;
    // 合併後：B 加了 2，畫面上的值是合計 b + 2
    const merged: SyncMetaLocal = { ...meta, counters: { ...meta.counters, [ck]: { b, c: { [DEV_B]: [2, meta.clock] } } } };
    const shown = { ...data, subTasks: data.subTasks.map((x) => (x === t ? { ...x, completionCount: b + 2 } : x)) };
    const r0 = stampChanges({ ...merged, base: { ...merged.base, subTasks: shown.subTasks } }, shown, clock);
    expect(r0.changed).toBe(false);
    const r = stampChanges(r0.meta, { ...shown, subTasks: shown.subTasks.map((x) => (x.id === t.id ? { ...x, completionCount: b + 3 } : x)) }, clock);
    expect(r.meta.counters[ck].c).toEqual({ [DEV_B]: [2, meta.clock], [DEV_A]: [1, r.meta.clock] });
    expect(total(r.meta, ck)).toBe(b + 3);
  });

  it('抽卡券、機率設定、看不懂的頂層欄位', () => {
    const { clock, meta, data } = setup();
    const next = { ...data, lotteryTickets: data.lotteryTickets - 20, lotteryProbability: { ...data.lotteryProbability, N: 40, R: 35 }, diaries: [{ date: 'x' }] };
    const r = stampChanges(meta, next, clock);
    expect(r.meta.stamps['@settings']).toEqual({ lotteryProbability: r.meta.clock, diaries: r.meta.clock });
    expect(total(r.meta, '@settings.lotteryTickets')).toBe(data.lotteryTickets - 20);
    const { diaries: _d, ...without } = next;
    const r2 = stampChanges(r.meta, without, clock);
    expect(r2.meta.stamps['@settings'].diaries > r.meta.clock).toBe(true);
  });

  it('只屬於這台的欄位怎麼改都不算', () => {
    const { clock, meta, data } = setup();
    const r = stampChanges(meta, { ...data, cloudConfig: { ...data.cloudConfig, password: 'x' }, rewardFolderPath: 'y', _sync: { junk: 1 } }, clock);
    expect(r.changed).toBe(false);
  });

  it('goals 裡看不懂的鍵改了：蓋在額外欄位紀錄上', () => {
    const data = normalizeData({ ...smallData(), goals: { ...smallData().goals, note: 'a' } });
    const { clock, meta, data: d } = setup(data);
    const r = stampChanges(meta, { ...d, goals: { ...d.goals, note: 'b', extra2: 1 } as LifeSyncData['goals'] }, clock);
    expect(r.meta.stamps[extrasKey('goals')]).toEqual({ note: r.meta.clock, extra2: r.meta.clock });
    // 全部拿掉：額外欄位紀錄沒有了也只是欄位拿掉，不是刪除
    const { note: _n, extra2: _e, ...plain } = r.meta.base.goals as Record<string, unknown>;
    const r2 = stampChanges(r.meta, { ...d, goals: plain as LifeSyncData['goals'] }, clock);
    expect(Object.keys(r2.meta.stamps[extrasKey('goals')]).sort()).toEqual(['extra2', 'note']);
    expect(r2.meta.deleted[extrasKey('goals')]).toBeUndefined();
  });
});

describe('stampChanges：在清單之間搬動、調順序', () => {
  it('完成一次性任務（subTasks → archivedSubTasks）：同一個 tick 蓋 @status 和 @pos（A20）', () => {
    const { clock, meta, data } = setup();
    const t = data.subTasks[0];
    const done: ArchivedSubTask = { ...t, completed: true, completedAt: '2027-01-01T00:00:00.000Z', isPriority: false, priorityOrder: 0 };
    const next = { ...data, subTasks: data.subTasks.slice(1), archivedSubTasks: [done, ...data.archivedSubTasks] };
    const r = stampChanges(meta, next, clock);
    const rk = `task:${t.id}`;
    const at = r.meta.clock;
    expect(r.meta.stamps[rk]['@status']).toBe(at);
    expect(r.meta.stamps[rk]['@pos']).toBe(at);
    expect(r.meta.stamps[rk].completed).toBeUndefined();
    expect(r.summary.moved).toEqual([rk]);
    expect(r.summary.deleted).toEqual([]);
    expect(r.meta.deleted[rk]).toBeUndefined();
    expect(deepEqual(materialize(indexRecords(next), r.meta), r.meta.base)).toBe(true);
  });

  it('換了清單、位置鍵剛好不用換，也一樣蓋 @pos', () => {
    const { clock, meta, data } = setup();
    const t = data.subTasks.at(-1) as SubTask;
    // 放到 archivedSubTasks 的最後面：原本的位置鍵可能剛好排得下
    const next = { ...data, subTasks: data.subTasks.slice(0, -1), archivedSubTasks: [...data.archivedSubTasks, { ...t, completed: true }] };
    const r = stampChanges(meta, next, clock);
    expect(r.meta.stamps[`task:${t.id}`]['@pos']).toBe(r.meta.clock);
  });

  it('目標達成（goals/<維度> → archivedGoals）再恢復', () => {
    const { clock, meta, data } = setup();
    const g = data.goals.health[0];
    const next = { ...data, goals: { ...data.goals, health: data.goals.health.slice(1) }, archivedGoals: [...data.archivedGoals, { ...g, indicatorId: 'health' as const, completedAt: 'z' }] };
    const r = stampChanges(meta, next, clock);
    expect(r.meta.stamps[`goal:${g.id}`]).toEqual({ '@status': r.meta.clock, '@pos': r.meta.clock });
    const back = { ...data, goals: { ...data.goals, health: [g, ...data.goals.health.slice(1)] } };
    const r2 = stampChanges(r.meta, back, clock);
    expect(r2.meta.stamps[`goal:${g.id}`]['@status'] > r.meta.clock).toBe(true);
    expect(r2.summary.moved).toEqual([`goal:${g.id}`]);
  });

  it('卡池裡把獎品移到別的稀有度', () => {
    const { clock, meta, data } = setup();
    const p = data.lotteryPrizes.N[0];
    const next = { ...data, lotteryPrizes: { ...data.lotteryPrizes, N: data.lotteryPrizes.N.slice(1), UR: [...data.lotteryPrizes.UR, p] } };
    const r = stampChanges(meta, next, clock);
    expect(r.summary.moved).toEqual([`prize:${p.id}`]);
    expect(r.meta.stamps[`prize:${p.id}`]).toEqual({ '@status': r.meta.clock, '@pos': r.meta.clock });
  });

  it('只調順序：只蓋被移動的那筆的 @pos（其他沿用原本的位置鍵）', () => {
    const { clock, meta, data } = setup(normalizeData({ ...smallData(), rules: ['r1', 'r2', 'r3', 'r4', 'r5'].map((id) => ({ id, content: id })) }));
    const [r1, r2, r3, r4, r5] = data.rules;
    const next = { ...data, rules: [r1, r4, r2, r3, r5] };
    const r = stampChanges(meta, next, clock);
    expect(r.summary.repositioned).toEqual(['rules:r4']);
    expect(Object.keys(r.meta.stamps)).toEqual(['rules:r4']);
    expect(r.meta.stamps['rules:r4']).toEqual({ '@pos': r.meta.clock });
    for (const id of ['r1', 'r2', 'r3', 'r5']) expect(r.meta.pos[`rules:${id}`]).toBe(meta.pos[`rules:${id}`]);
    expect((materialize(indexRecords(next), r.meta).rules as { id: string }[]).map((x) => x.id)).toEqual(['r1', 'r4', 'r2', 'r3', 'r5']);
  });
});

describe('stampChanges：刪除', () => {
  it('記這台的刪除記號、拿掉戳記和位置鍵，留下 created；完成次數歸零（−目前的值）', () => {
    const { clock, meta, data } = setup();
    const t = repeatTask(data);
    const rk = `task:${t.id}`;
    const withEdit = stampChanges(meta, { ...data, subTasks: data.subTasks.map((x) => (x === t ? { ...x, title: 'x' } : x)) }, clock);
    const created = { ...withEdit.meta, created: { ...withEdit.meta.created, [rk]: withEdit.meta.clock } };
    const r = stampChanges(created, { ...data, subTasks: data.subTasks.filter((x) => x !== t) }, clock);
    expect(r.summary.deleted).toEqual([rk]);
    expect(r.meta.deleted[rk]).toEqual({ [DEV_A]: r.meta.clock });
    expect(r.meta.stamps[rk]).toBeUndefined();
    expect(r.meta.pos[rk]).toBeUndefined();
    expect(r.meta.created[rk]).toBe(withEdit.meta.clock);
    expect(total(r.meta, `${rk}.completionCount`)).toBe(0);
  });

  it('不是物件的項目：拿掉是刪除，同樣的內容再加回來是復活', () => {
    const { clock, meta, data } = setup(normalizeData({ ...smallData(), rules: ['純文字', { id: 'r1' }] }));
    const rk = `rules:#${contentHash('純文字')}`;
    const r1 = stampChanges(meta, { ...data, rules: [data.rules[1]] }, clock);
    expect(r1.summary.deleted).toEqual([rk]);
    const r2 = stampChanges(r1.meta, { ...data, rules: [data.rules[1], '純文字'] as unknown as LifeSyncData['rules'] }, clock);
    expect(r2.summary.revived).toEqual([rk]);
    expect(r2.meta.stamps[rk]['@revive']).toBe(r2.meta.clock);
  });
});

describe('stampChanges：整份還原把刪掉的紀錄帶回來（復活）', () => {
  it('蓋 @revive 和所有欄位，created 保留原本的（A14），計數器回到還原的值', () => {
    const { clock, meta, data } = setup();
    const t = repeatTask(data);
    const rk = `task:${t.id}`;
    const ck = `${rk}.completionCount`;
    const createdAt = 'mhx3k2ab0-0000-aaaaaaaaaaaa';
    const m0 = { ...meta, created: { ...meta.created, [rk]: createdAt } };
    const del = stampChanges(m0, { ...data, subTasks: data.subTasks.filter((x) => x !== t) }, clock);
    const restored = stampChanges(del.meta, data, clock);
    const at = restored.meta.clock;
    expect(restored.summary.revived).toEqual([rk]);
    expect(restored.meta.created[rk]).toBe(createdAt);
    const stamps = restored.meta.stamps[rk];
    expect(stamps['@revive']).toBe(at);
    expect(stamps['@status']).toBe(at);
    expect(stamps['@pos']).toBe(at);
    expect(stamps.title).toBe(at);
    expect(stamps.completionCount).toBeUndefined();
    expect(stamps.id).toBeUndefined();
    expect(effectiveDeletion(restored.meta.deleted[rk]) as string < at).toBe(true);
    expect(total(restored.meta, ck)).toBe(t.completionCount);
  });

  it('同步資訊認得但 base 裡沒有、也沒有刪除記號的紀錄：所有欄位重新蓋戳記，不蓋 @revive', () => {
    const { clock, meta, data } = setup();
    const t = data.subTasks[0];
    const rk = `task:${t.id}`;
    const missing = { ...meta, base: { ...meta.base, subTasks: data.subTasks.slice(1) } };
    const r = stampChanges(missing, data, clock);
    expect(r.summary.restored).toEqual([rk]);
    expect(r.meta.stamps[rk]['@revive']).toBeUndefined();
    expect(r.meta.stamps[rk].title).toBe(r.meta.clock);
    expect(r.meta.created[rk]).toBeUndefined();
  });
});

describe('stampChanges：整份還原（wholeRestore）整筆重新寫一次', () => {
  it('沒變的紀錄也蓋：每個欄位、@status、@pos、@revive 都是這次的戳記；頂層設定的每個欄位也蓋；created 不動', () => {
    const { clock, meta, data } = setup();
    const t = data.subTasks[0];
    const rk = `task:${t.id}`;
    const r = stampChanges(meta, data, clock, { wholeRestore: true });
    expect(r.changed).toBe(true);
    const at = r.meta.clock;
    const stamps = r.meta.stamps[rk];
    for (const key of ['title', '@status', '@pos', '@revive']) expect(stamps[key], key).toBe(at);
    expect(r.meta.created[rk]).toBe(meta.created[rk]);
    expect(r.meta.stamps['@settings'].lotteryProbability).toBe(at);
    // 每筆集合紀錄都有
    for (const n of data.notes) expect(r.meta.stamps[`notes:${n.id}`]?.['@revive']).toBe(at);
    // 沒有刪除記號
    expect(r.summary.deleted).toEqual([]);
  });

  it('base 有、還原的內容沒有的紀錄照樣加刪除記號；計數器照 A2 跟目前的合計比（數字沒變就不動）', () => {
    const { clock, meta, data } = setup();
    const t = repeatTask(data);
    const ck = `task:${t.id}.completionCount`;
    const gone = data.notes[0];
    const target = { ...data, notes: data.notes.slice(1), lotteryTickets: data.lotteryTickets + 5 };
    const r = stampChanges(meta, target, clock, { wholeRestore: true });
    expect(r.summary.deleted).toEqual([`notes:${gone.id}`]);
    expect(effectiveDeletion(r.meta.deleted[`notes:${gone.id}`])).toBe(r.meta.clock);
    expect(total(r.meta, '@settings.lotteryTickets')).toBe(data.lotteryTickets + 5);
    expect(total(r.meta, ck)).toBe(t.completionCount);
    expect(r.meta.counters[ck]).toBe(meta.counters[ck]);
  });

  it('合併時贏過另一台在還原前同步之後的修改和刪除（另一台的那一輩子比較舊）', () => {
    const { a, b } = twoDevices();
    const t = b.data.subTasks[1];
    const note = b.data.notes[0];
    // B 改了任務名稱、刪了筆記（A 沒看過），然後 A 用自己看到的內容整份還原
    const rb = stampChanges(b.meta, { ...b.data, subTasks: b.data.subTasks.map((x) => (x.id === t.id ? { ...x, title: 'B 改的' } : x)), notes: b.data.notes.slice(1) }, b.clock);
    a.clock.observe(rb.meta.clock);
    const ra = stampChanges(a.meta, a.data, a.clock, { wholeRestore: true });
    const rkT = `task:${t.id}`;
    const rkN = `notes:${note.id}`;
    // A 的這一輩子（@revive）比 B 的刪除和修改都新
    expect(ra.meta.stamps[rkT]['@revive'] > (rb.meta.stamps[rkT]?.title ?? '')).toBe(true);
    expect(ra.meta.stamps[rkN]['@revive'] > (effectiveDeletion(rb.meta.deleted[rkN]) ?? '')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 兩台裝置（合併是第 4 部分的事；這裡只用最簡單的方式合併計數器和刪除記號，驗證計數器的算法）
// ---------------------------------------------------------------------------

function mergeCounters(a: Record<string, CounterState>, b: Record<string, CounterState>): Record<string, CounterState> {
  const out: Record<string, CounterState> = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const c: CounterState['c'] = { ...(a[key]?.c ?? {}) };
    for (const [dev, cell] of Object.entries(b[key]?.c ?? {})) if (!c[dev] || cell[1] > c[dev][1]) c[dev] = cell;
    const bv = a[key]?.b ?? b[key]?.b;
    out[key] = bv === undefined ? { c } : { b: bv, c };
  }
  return out;
}

function mergeDeleted(a: SyncMetaLocal['deleted'], b: SyncMetaLocal['deleted']): SyncMetaLocal['deleted'] {
  const out: SyncMetaLocal['deleted'] = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) out[key] = { ...(a[key] ?? {}), ...(b[key] ?? {}) };
  return out;
}

function twoDevices() {
  const a = setup();
  const doc = { ...(a.meta.base as Record<string, unknown>), _sync: toSharedMeta(a.meta) } as CloudDoc;
  const boot = bootstrapFromCloud([doc], DEV_B, { now: fakeNow(Date.UTC(2026, 10, 2)) });
  const clockB: HlcClock = createClock({ deviceId: DEV_B, now: fakeNow(Date.UTC(2026, 10, 2)), last: boot.meta.clock });
  return { a, b: { clock: clockB, meta: boot.meta, data: boot.content as Data } };
}

describe('計數器：兩台裝置', () => {
  it('A2：兩台都刪了同一個任務，之後整份還原 → 完成次數回到還原的值', () => {
    const { a, b } = twoDevices();
    const t = repeatTask(a.data);
    const rk = `task:${t.id}`;
    const ck = `${rk}.completionCount`;
    const delA = stampChanges(a.meta, { ...a.data, subTasks: a.data.subTasks.filter((x) => x.id !== t.id) }, a.clock);
    const delB = stampChanges(b.meta, { ...b.data, subTasks: b.data.subTasks.filter((x) => x.id !== t.id) }, b.clock);
    expect(total(delA.meta, ck)).toBe(0);
    expect(total(delB.meta, ck)).toBe(0);
    // 合併：兩台各扣一次，合計 = b − 2b
    const mergedCounters = mergeCounters(delA.meta.counters, delB.meta.counters);
    const n = t.completionCount as number;
    expect(counterTotal(mergedCounters[ck])).toBe(-n);
    const mergedDeleted = mergeDeleted(delA.meta.deleted, delB.meta.deleted);
    expect(Object.keys(mergedDeleted[rk]).sort()).toEqual([DEV_A, DEV_B]);
    // A 整份還原到刪除前的備份
    const merged: SyncMetaLocal = { ...delA.meta, counters: mergedCounters, deleted: mergedDeleted };
    const restored = stampChanges(merged, a.data, a.clock);
    expect(restored.summary.revived).toEqual([rk]);
    expect(total(restored.meta, ck)).toBe(n);
  });

  it('刪除和另一台的完成同時發生：合計等於另一台新增的完成次數（S1-4）', () => {
    const { a, b } = twoDevices();
    const t = repeatTask(a.data);
    const ck = `task:${t.id}.completionCount`;
    const n = t.completionCount as number;
    const delA = stampChanges(a.meta, { ...a.data, subTasks: a.data.subTasks.filter((x) => x.id !== t.id) }, a.clock);
    const doneB = stampChanges(b.meta, { ...b.data, subTasks: b.data.subTasks.map((x) => (x.id === t.id ? { ...x, completionCount: n + 1 } : x)) }, b.clock);
    expect(total(doneB.meta, ck)).toBe(n + 1);
    const merged = mergeCounters(delA.meta.counters, doneB.meta.counters);
    // 任務被救回來時（第 4 部分的整理），完成次數 1 = 留下來的那一筆新完成紀錄
    expect(counterTotal(merged[ck])).toBe(1);
  });

  it('兩台各自完成：合計不重複、不漏算；抽卡券也一樣', () => {
    const { a, b } = twoDevices();
    const t = repeatTask(a.data);
    const ck = `task:${t.id}.completionCount`;
    const n = t.completionCount as number;
    const ra = stampChanges(a.meta, { ...a.data, lotteryTickets: a.data.lotteryTickets + 2, subTasks: a.data.subTasks.map((x) => (x.id === t.id ? { ...x, completionCount: n + 2 } : x)) }, a.clock);
    const rb = stampChanges(b.meta, { ...b.data, lotteryTickets: b.data.lotteryTickets - 5, subTasks: b.data.subTasks.map((x) => (x.id === t.id ? { ...x, completionCount: n + 1 } : x)) }, b.clock);
    const merged = mergeCounters(ra.meta.counters, rb.meta.counters);
    expect(counterTotal(merged[ck])).toBe(n + 3);
    expect(counterTotal(merged['@settings.lotteryTickets'])).toBe(a.data.lotteryTickets - 3);
  });

  it('整份還原帶回「還沒完成過、沒有完成次數欄位」的舊版本：計數器歸零，materialize 後是 0（隨機收斂測試種子 43 找到的）', () => {
    const { clock, meta, data } = setup();
    const t = repeatTask(data);
    const ck = `task:${t.id}.completionCount`;
    expect(total(meta, ck)).toBe(t.completionCount);
    const { completionCount: _drop, ...withoutCount } = t;
    const restored = stampChanges(meta, { ...data, subTasks: data.subTasks.map((x) => (x.id === t.id ? (withoutCount as SubTask) : x)) }, clock);
    expect(total(restored.meta, ck)).toBe(0);
    const shown = materialize(indexRecords(restored.meta.base), restored.meta) as unknown as LifeSyncData;
    expect(shown.subTasks.find((x) => x.id === t.id)?.completionCount).toBe(0);
    // 值壞掉（不是數字）的欄位還是不動計數器
    const broken = stampChanges(meta, { ...data, subTasks: data.subTasks.map((x) => (x.id === t.id ? ({ ...x, completionCount: 'x' } as unknown as SubTask) : x)) }, clock);
    expect(total(broken.meta, ck)).toBe(t.completionCount);
  });
});

describe('fieldStampOf', () => {
  it('有記的用記的，沒記的用 created，都沒有用 floor', () => {
    const meta = { floor: 'f', created: { 'task:a': 'c' }, stamps: { 'task:a': { title: 's' } } };
    expect(fieldStampOf(meta, 'task:a', 'title')).toBe('s');
    expect(fieldStampOf(meta, 'task:a', 'days')).toBe('c');
    expect(fieldStampOf(meta, 'task:b', 'title')).toBe('f');
  });
});
