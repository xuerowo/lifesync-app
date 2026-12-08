import { describe, it, expect } from 'vitest';
import {
  detectAbsurdClock,
  detectClockSkew,
  detectDifferentDataSet,
  detectDuplicateCompletions,
  detectFormatTooNew,
  detectGoalsOverLimit,
  originResolver,
  regressionRotatedNotice,
  undecryptableFileNotice,
} from '../src/sync/notices.ts';
import { postMergeFixups } from '../src/sync/fixups.ts';
import { rotateMeta } from '../src/sync/session.ts';
import { createClock, formatHlc } from '../src/sync/hlc.ts';
import { completeTask } from '../src/domain/taskActions.ts';
import { addHistoryRecord } from '../src/domain/taskHistory.ts';
import { MAX_GOALS_PER_INDICATOR } from '../src/shared/defaultData.ts';
import { SYNC_FORMAT_VERSION } from '../src/sync/format.ts';
import type { ArchivedSubTask, LifeSyncData, SubTask } from '../src/types/data.ts';
import { bootstrapDevice, convertDevice, edit, syncWith } from './syncSim.ts';
import type { SimDevice } from './syncSim.ts';
import { generateData } from './syncFixtures.ts';

const DEV_A = 'aaaaaaaaaaaa';
const DEV_B = 'bbbbbbbbbbbb';
const hlc = (ms: number, dev: string) => formatHlc({ ms, counter: 0, deviceId: dev });

function pair(seed = 5): { a: SimDevice; b: SimDevice } {
  const data = generateData({ seed, plans: 3, tasksPerPlan: 4, history: 6, rewards: 1, pomodoros: 1, notes: 1 });
  // 每種類型各一個進行中的任務
  const plan = data.majorTasks[0];
  for (const type of ['precise', 'daily', 'infinite'] as const) {
    data.subTasks.push({ id: `t-${type}`, majorTaskId: plan.id, title: type, type, completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 1, completionCount: 0 });
  }
  const a = convertDevice(DEV_A, data);
  const b = bootstrapDevice(DEV_B, [a], 30_000);
  return { a, b };
}

/** 在指定的時間（UTC ISO）完成任務 */
function completeAt(dev: SimDevice, taskId: string, recordId: string, at: string): void {
  edit(dev, (d) => {
    const task = d.subTasks.find((t) => t.id === taskId) as SubTask;
    return { ...d, ...completeTask(d, { task, recordId, completedAt: at, lastCompletedAt: at }) };
  });
}

const taskOfType = (d: LifeSyncData, type: SubTask['type']) => {
  const t = d.subTasks.find((s) => s.id === `t-${type}`);
  if (!t) throw new Error(`測試資料裡要有進行中的 ${type} 任務`);
  return t;
};

const dupNotices = (r: { notices: { kind: string }[] }) => r.notices.filter((n) => n.kind === 'duplicateCompletion');

describe('重複完成（A14）', () => {
  it('一次性任務：兩台在同步前都完成了 → 提示，列出兩筆', () => {
    const { a, b } = pair();
    const t = taskOfType(a.data, 'precise');
    completeAt(a, t.id, 'ra', '2026-11-10T02:00:00.000Z');
    completeAt(b, t.id, 'rb', '2026-11-12T02:00:00.000Z');
    const r = syncWith(a, [b]);
    expect(dupNotices(r)).toEqual([{ kind: 'duplicateCompletion', task: `task:${t.id}`, records: ['taskHistory:ra', 'taskHistory:rb'] }]);
  });

  it('每日任務：同一天（本地日期）才算；不同天不算', () => {
    const { a, b } = pair();
    const t = taskOfType(a.data, 'daily');
    // UTC+8：02:00Z 和 15:00Z 都是 11/10；16:30Z 是 11/11
    completeAt(a, t.id, 'ra', '2026-11-10T02:00:00.000Z');
    completeAt(b, t.id, 'rb', '2026-11-10T15:00:00.000Z');
    completeAt(b, t.id, 'rc', '2026-11-11T16:30:00.000Z');
    const r = syncWith(a, [b]);
    expect(dupNotices(r)).toEqual([
      { kind: 'duplicateCompletion', task: `task:${t.id}`, records: ['taskHistory:ra', 'taskHistory:rb'], date: '2026-11-10' },
    ]);
  });

  it('隨時挑戰：不限次數，不算', () => {
    const { a, b } = pair();
    const t = taskOfType(a.data, 'infinite');
    completeAt(a, t.id, 'ra', '2026-11-10T02:00:00.000Z');
    completeAt(b, t.id, 'rb', '2026-11-10T02:05:00.000Z');
    expect(dupNotices(syncWith(a, [b]))).toEqual([]);
  });

  it('同一台的兩筆（手動補登同一天）不算', () => {
    const { a, b } = pair();
    const t = taskOfType(a.data, 'daily');
    completeAt(a, t.id, 'ra', '2026-11-10T02:00:00.000Z');
    edit(a, (d) => ({ ...d, ...addHistoryRecord(d, { id: 'manual', taskId: t.id, completedAt: '2026-11-10T05:00:00.000Z', rewardTickets: 0 }) }));
    expect(dupNotices(syncWith(a, [b]))).toEqual([]);
  });

  it('同一台換過裝置代號（retired）：新舊代號算同一個來源', () => {
    const { a, b } = pair();
    const t = taskOfType(a.data, 'precise');
    completeAt(a, t.id, 'ra', '2026-11-10T02:00:00.000Z');
    // A 退回舊備份後換了新代號（session.fromLoaded 的 rotation），之後又完成同一個任務（另一個 id）
    const rotated: SimDevice = {
      ...a,
      id: 'eeeeeeeeeeee',
      meta: rotateMeta(a.meta, 'eeeeeeeeeeee'),
      clock: createClock({ deviceId: 'eeeeeeeeeeee', now: a.now, last: a.meta.clock }),
    };
    edit(rotated, (d) => {
      const archived = d.archivedSubTasks.find((s) => s.id === t.id) as ArchivedSubTask;
      const back = { ...archived, completed: false };
      const dd = { ...d, archivedSubTasks: d.archivedSubTasks.filter((s) => s.id !== t.id), subTasks: [...d.subTasks, back] };
      return { ...dd, ...completeTask(dd, { task: back, recordId: 'ra2', completedAt: '2026-11-11T02:00:00.000Z', lastCompletedAt: '2026-11-11T02:00:00.000Z' }) };
    });
    expect(rotated.meta.created['taskHistory:ra2'].endsWith('eeeeeeeeeeee')).toBe(true);
    // B 看到的是：A 的舊檔（裡面有 ra）和換代號後的新檔（retired: [A]，裡面有 ra、ra2）
    expect(dupNotices(syncWith(b, [a, rotated]))).toEqual([]);
    // 沒有 retired 的話就會被當成兩台
    const noLineage: SimDevice = { ...rotated, meta: { ...rotated.meta, retired: [] } };
    expect(dupNotices(syncWith(b, [a, noLineage]))).toHaveLength(1);
  });

  it('來源：轉換前就有的紀錄（沒有 created）算轉換那台（floor 的裝置）', () => {
    const content = {
      subTasks: [{ id: 't', type: 'precise' }],
      archivedSubTasks: [],
      taskHistory: [
        { id: 'old', taskId: 't', completedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'new', taskId: 't', completedAt: '2026-02-01T00:00:00.000Z' },
      ],
    };
    const meta = { floor: hlc(1000, DEV_A), created: { 'taskHistory:new': hlc(2000, DEV_B) } };
    expect(detectDuplicateCompletions(content, meta, originResolver([]))).toHaveLength(1);
    const sameOrigin = { floor: hlc(1000, DEV_A), created: { 'taskHistory:new': hlc(2000, DEV_A) } };
    expect(detectDuplicateCompletions(content, sameOrigin, originResolver([]))).toEqual([]);
  });

  it('originResolver：換代號的鏈（A → E → F）都算同一個來源；沒見過的代號是自己', () => {
    const origin = originResolver([{ deviceId: 'ffffffffffff', retired: ['eeeeeeeeeeee'] }, { deviceId: 'eeeeeeeeeeee', retired: [DEV_A] }, { deviceId: DEV_B }]);
    expect(origin('ffffffffffff')).toBe(DEV_A);
    expect(origin('eeeeeeeeeeee')).toBe(DEV_A);
    expect(origin(DEV_A)).toBe(DEV_A);
    expect(origin(DEV_B)).toBe(DEV_B);
    expect(origin('999999999999')).toBe('999999999999');
  });
});

describe('其他提示', () => {
  it('目標超過上限：只提示，不刪', () => {
    const goals = { growth: [1, 2, 3, 4].map((i) => ({ id: `g${i}`, title: `${i}` })), health: [], happiness: [{ id: 'h', title: 'h' }] };
    expect(MAX_GOALS_PER_INDICATOR).toBe(3);
    expect(detectGoalsOverLimit({ goals })).toEqual([{ kind: 'goalsOverLimit', indicatorId: 'growth', count: 4 }]);
    const f = postMergeFixups({ goals, subTasks: [], archivedSubTasks: [] }, [], { created: {}, pos: {} });
    expect(f.notices).toEqual([{ kind: 'goalsOverLimit', indicatorId: 'growth', count: 4 }]);
    expect(f.changed).toBe(false);
  });

  it('時間差超過 5 分鐘提醒；時鐘超前一年以上的檔案擋下；格式太新、不同資料組、解不開、換代號', () => {
    expect(detectClockSkew(1_000_000, 1_000_000 + 5 * 60_000)).toBeNull();
    expect(detectClockSkew(1_000_000, 1_000_000 - 6 * 60_000)).toEqual({ kind: 'clockSkew', offsetMs: -6 * 60_000 });
    const now = Date.UTC(2026, 10, 1);
    expect(detectAbsurdClock('b.lsync', { deviceId: DEV_B, clock: hlc(now + 30 * 86_400_000, DEV_B) }, now)).toBeNull();
    const far = hlc(now + 400 * 86_400_000, DEV_B);
    expect(detectAbsurdClock('b.lsync', { deviceId: DEV_B, clock: far }, now)).toEqual({ kind: 'absurdClockFile', file: 'b.lsync', deviceId: DEV_B, clock: far });
    expect(detectFormatTooNew('b.lsync', 1)).toBeNull();
    expect(detectFormatTooNew('b.lsync', SYNC_FORMAT_VERSION)).toBeNull();
    const newer = SYNC_FORMAT_VERSION + 1;
    expect(detectFormatTooNew('b.lsync', newer)).toEqual({ kind: 'formatTooNewFile', file: 'b.lsync', formatVersion: newer });
    expect(detectDifferentDataSet('b.lsync', '0123456789abcdef', '0123456789abcdef')).toBeNull();
    expect(detectDifferentDataSet('b.lsync', 'ffffffffffffffff', '0123456789abcdef')).toEqual({ kind: 'differentDataSet', file: 'b.lsync', dataSetId: 'ffffffffffffffff' });
    expect(undecryptableFileNotice('b.lsync', 'LSYNC_WRONG_PASSWORD')).toEqual({ kind: 'undecryptableFile', file: 'b.lsync', code: 'LSYNC_WRONG_PASSWORD' });
    expect(regressionRotatedNotice({ reason: 'saveNoMismatch', oldDeviceId: DEV_A, newDeviceId: DEV_B })).toEqual({
      kind: 'regressionRotated',
      oldDeviceId: DEV_A,
      newDeviceId: DEV_B,
      reason: 'saveNoMismatch',
    });
  });
});

describe('postMergeFixups：單獨的規則', () => {
  const meta = { created: {}, pos: {} };
  const base = { majorTasks: [], archivedTasks: [], taskHistory: [] };

  it('已歸檔的任務不是優先任務（A21）；優先順位有缺號時照 renumberPriorityTasks 重新編號；之後再整理不變', () => {
    const content = {
      ...base,
      subTasks: [
        { id: 'x', type: 'daily', isPriority: true, priorityOrder: 5 },
        { id: 'y', type: 'daily', isPriority: false, priorityOrder: 0 },
        { id: 'z', type: 'precise', isPriority: true, priorityOrder: 2 },
      ],
      archivedSubTasks: [
        { id: 'p', type: 'precise', completed: true, isPriority: true, priorityOrder: 3 },
        { id: 'q', type: 'precise', completed: true },
      ],
    };
    const f = postMergeFixups(content, [], meta);
    expect(f.changed).toBe(true);
    const sub = f.content.subTasks as SubTask[];
    expect(sub.map((t) => [t.id, t.priorityOrder])).toEqual([['x', 2], ['y', 0], ['z', 1]]);
    expect(sub[1]).toBe(content.subTasks[1]);
    const arch = f.content.archivedSubTasks as SubTask[];
    expect(arch[0]).toMatchObject({ isPriority: false, priorityOrder: 0 });
    expect(arch[1]).toBe(content.archivedSubTasks[1]);
    const again = postMergeFixups(f.content, [], meta);
    expect(again.changed).toBe(false);
    expect(again.content).toBe(f.content);
  });

  it('順位已經是 1..n 時不寫（同一個物件）', () => {
    const content = { ...base, subTasks: [{ id: 'a', type: 'daily', isPriority: true, priorityOrder: 2 }, { id: 'b', type: 'daily', isPriority: true, priorityOrder: 1 }], archivedSubTasks: [] };
    const f = postMergeFixups(content, [], meta);
    expect(f.changed).toBe(false);
    expect(f.content).toBe(content);
  });

  it('同一個 id 出現在兩個清單：進行中的留下', () => {
    const content = { ...base, subTasks: [{ id: 'a', type: 'daily', title: '進行中' }], archivedSubTasks: [{ id: 'a', type: 'daily', title: '已歸檔' }] };
    const f = postMergeFixups(content, [], meta);
    expect(f.content.subTasks).toEqual([{ id: 'a', type: 'daily', title: '進行中' }]);
    expect(f.content.archivedSubTasks).toEqual([]);
  });

  it('一次性任務的完成紀錄只算轉換後建立、紀錄類型不是重複任務的', () => {
    const content = {
      ...base,
      subTasks: [
        { id: 'legacy', type: 'precise' },
        { id: 'changed', type: 'precise' },
        { id: 'real', type: 'precise', isPriority: true, priorityOrder: 1 },
      ],
      archivedSubTasks: [],
      taskHistory: [
        { id: 'h1', taskId: 'legacy', type: 'precise', completedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'h2', taskId: 'changed', type: 'daily', completedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'h3', taskId: 'real', type: 'precise', completedAt: '2026-03-01T00:00:00.000Z' },
      ],
    };
    const created = { 'taskHistory:h2': hlc(5, DEV_A), 'taskHistory:h3': hlc(6, DEV_A) };
    const f = postMergeFixups(content, [], { created, pos: {} });
    expect((f.content.subTasks as SubTask[]).map((t) => t.id)).toEqual(['legacy', 'changed']);
    expect(f.content.archivedSubTasks).toEqual([{ id: 'real', type: 'precise', completed: true, completedAt: '2026-03-01T00:00:00.000Z', isPriority: false, priorityOrder: 0 }]);
  });
});
