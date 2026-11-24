import { describe, it, expect } from 'vitest';
import { joinDocs, toCloudDoc, JoinError } from '../src/sync/merge.ts';
import { revivalStamp } from '../src/sync/applySync.ts';
import { fieldStampOf } from '../src/sync/diff.ts';
import { counterTotal } from '../src/sync/model.ts';
import type { CloudDoc } from '../src/sync/model.ts';
import { deepEqual } from '../src/sync/canonical.ts';
import { archivePlan, restorePlan } from '../src/domain/plans.ts';
import { completeTask, deletePlan, deleteTask } from '../src/domain/taskActions.ts';
import { renumberPriorityTasks } from '../src/domain/tasks.ts';
import type { ArchivedSubTask, LifeSyncData, SubTask, TaskHistoryRecord } from '../src/types/data.ts';
import { bootstrapDevice, convertDevice, docOf, edit, save, syncWith } from './syncSim.ts';
import type { SimDevice } from './syncSim.ts';
import { generateData } from './syncFixtures.ts';

const DEV_A = 'aaaaaaaaaaaa';
const DEV_B = 'bbbbbbbbbbbb';
const DEV_C = 'cccccccccccc';

function pair(seed = 3): { a: SimDevice; b: SimDevice } {
  const data = generateData({ seed, plans: 3, tasksPerPlan: 4, history: 12, rewards: 2, pomodoros: 1, notes: 3 });
  const a = convertDevice(DEV_A, data);
  const b = bootstrapDevice(DEV_B, [a], 90_000);
  return { a, b };
}

const iso = (ms: number) => new Date(ms).toISOString();
const findTask = (d: LifeSyncData, id: string) => [...d.subTasks, ...d.archivedSubTasks].find((t) => t.id === id);
const inList = (d: LifeSyncData, id: string) =>
  d.subTasks.some((t) => t.id === id) ? 'subTasks' : d.archivedSubTasks.some((t) => t.id === id) ? 'archivedSubTasks' : null;

/** 完成一個任務（含發券），和畫面一樣 */
function complete(dev: SimDevice, task: SubTask, recordId: string): void {
  edit(dev, (d) => {
    const ms = dev.now();
    const t = d.subTasks.find((x) => x.id === task.id) as SubTask;
    const ch = completeTask(d, { task: t, recordId, completedAt: iso(ms), lastCompletedAt: iso(ms) });
    return { ...d, ...ch, lotteryTickets: (d.lotteryTickets || 0) + (t.rewardTickets ?? 1) };
  });
}

/** 一個有完成次數、有完成紀錄的進行中重複任務 */
function repeatTaskWithHistory(d: LifeSyncData): SubTask {
  const t = d.subTasks.find((s) => s.type !== 'precise' && s.type !== undefined && (s.completionCount ?? 0) > 0 && d.taskHistory.some((h) => h.taskId === s.id));
  if (!t) throw new Error('測試資料裡要有完成過的進行中重複任務');
  return t;
}

/** 兩台互相同步到一樣（A 拿 B 的，B 再拿 A 的） */
function syncBoth(a: SimDevice, b: SimDevice) {
  const ra = syncWith(a, [b]);
  const rb = syncWith(b, [a]);
  return { ra, rb };
}

describe('joinDocs：基本規則', () => {
  it('每個欄位各自取戳記最新的；不同欄位的修改都留下', () => {
    const { a, b } = pair();
    const [t0, t1] = a.data.subTasks;
    edit(a, (d) => ({ ...d, subTasks: d.subTasks.map((t) => (t.id === t0.id ? { ...t, title: 'A 改的' } : t)) }));
    edit(b, (d) => ({ ...d, subTasks: d.subTasks.map((t) => (t.id === t0.id ? { ...t, noTime: !t.noTime } : t.id === t1.id ? { ...t, title: 'B 改的' } : t)) }));
    const j = joinDocs([docOf(a), docOf(b)]);
    const tasks = j.content.subTasks as SubTask[];
    expect(tasks.find((t) => t.id === t0.id)?.title).toBe('A 改的');
    expect(tasks.find((t) => t.id === t0.id)?.noTime).toBe(!t0.noTime);
    expect(tasks.find((t) => t.id === t1.id)?.title).toBe('B 改的');
  });

  it('同一個欄位兩台都改：新的贏（B 的時鐘比較快，後改的是 B）', () => {
    const { a, b } = pair();
    const id = a.data.subTasks[0].id;
    edit(a, (d) => ({ ...d, subTasks: d.subTasks.map((t) => (t.id === id ? { ...t, title: 'A' } : t)) }));
    edit(b, (d) => ({ ...d, subTasks: d.subTasks.map((t) => (t.id === id ? { ...t, title: 'B' } : t)) }));
    const j = joinDocs([docOf(a), docOf(b)]);
    expect((j.content.subTasks as SubTask[]).find((t) => t.id === id)?.title).toBe('B');
    expect(fieldStampOf(j.meta, `task:${id}`, 'title')).toBe(fieldStampOf(b.meta, `task:${id}`, 'title'));
  });

  it('同步資訊：時鐘取最大、刪除記號每台一格取新的、退役代號取聯集、檔案不同組時丟錯', () => {
    const { a, b } = pair();
    const note = a.data.notes[0].id;
    edit(a, (d) => ({ ...d, notes: d.notes.filter((n) => n.id !== note) }));
    edit(b, (d) => ({ ...d, notes: d.notes.filter((n) => n.id !== note) }));
    const da = docOf(a);
    const db = { ...docOf(b), _sync: { ...docOf(b)._sync, retired: ['dddddddddddd'] } } as CloudDoc;
    const j = joinDocs([da, db]);
    expect(j.meta.clock).toBe(a.meta.clock > b.meta.clock ? a.meta.clock : b.meta.clock);
    expect(Object.keys(j.meta.deleted[`notes:${note}`])).toEqual([DEV_A, DEV_B]);
    expect(j.meta.retired).toEqual(['dddddddddddd']);
    expect(() => joinDocs([da, { ...db, _sync: { ...db._sync, dataSetId: 'ffffffffffffffff' } } as CloudDoc])).toThrow(JoinError);
    expect(() => joinDocs([])).toThrow(JoinError);
  });

  it('計數器：每台各自的格子都留下，合計＝起始值＋各格', () => {
    const { a, b } = pair();
    edit(a, (d) => ({ ...d, lotteryTickets: (d.lotteryTickets || 0) + 3 }));
    edit(b, (d) => ({ ...d, lotteryTickets: (d.lotteryTickets || 0) - 1 }));
    const j = joinDocs([docOf(a), docOf(b)]);
    expect(j.content.lotteryTickets).toBe(17 + 3 - 1);
    expect(counterTotal(j.meta.counters['@settings.lotteryTickets'])).toBe(19);
  });

  it('新裝置從好幾個雲端檔開始（bootstrapFromCloud 的 join 用 joinCloudDocs）：內容就是合併結果', () => {
    const { a, b } = pair();
    edit(a, (d) => ({ ...d, notes: d.notes.slice(1) }));
    edit(b, (d) => ({ ...d, rules: d.rules.slice(1) }));
    const c = bootstrapDevice(DEV_C, [a, b]);
    const j = joinDocs([docOf(a), docOf(b)]);
    expect(deepEqual(c.meta.base, j.content)).toBe(true);
    expect(c.meta.deviceId).toBe(DEV_C);
  });

  it('看不懂的頂層欄位、目標和卡池裡看不懂的鍵都保留並合併', () => {
    const { a, b } = pair();
    edit(a, (d) => ({ ...d, diaries: ['舊日記'] }) as LifeSyncData);
    edit(b, (d) => ({ ...d, goals: { ...d.goals, note: 'x' } }) as LifeSyncData);
    const j = joinDocs([docOf(a), docOf(b)]);
    expect(j.content.diaries).toEqual(['舊日記']);
    expect((j.content.goals as Record<string, unknown>).note).toBe('x');
    // 刪掉看不懂的鍵也會同步
    edit(b, (d) => {
      const { note: _n, ...goals } = d.goals as Record<string, unknown>;
      return { ...d, goals } as LifeSyncData;
    });
    const j2 = joinDocs([toCloudDoc(j), docOf(b)]);
    expect('note' in (j2.content.goals as Record<string, unknown>)).toBe(false);
  });
});

describe('刪除與復活（A5、A27）', () => {
  it('刪除贏過另一台同時做的一般修改（改名、重新編號）；不會救回來', () => {
    const { a, b } = pair();
    const id = a.data.notes[0].id;
    edit(a, (d) => ({ ...d, notes: d.notes.filter((n) => n.id !== id) }));
    edit(b, (d) => ({ ...d, notes: d.notes.map((n) => (n.id === id ? { ...n, title: '後來改的' } : n)) }));
    const j = joinDocs([docOf(a), docOf(b)]);
    expect((j.content.notes as { id: string }[]).some((n) => n.id === id)).toBe(false);
    expect(j.meta.stamps[`notes:${id}`]).toBeUndefined();
    expect(j.meta.pos[`notes:${id}`]).toBeUndefined();
    expect(j.dropped).toEqual([]);
  });

  it('副作用的重新編號不會讓刪掉的優先任務復活', () => {
    const { a, b } = pair();
    // 先讓三個任務成為優先任務 1、2、3，兩台同步好
    const ids = a.data.subTasks.filter((t) => t.type !== 'infinite').slice(0, 3).map((t) => t.id);
    edit(a, (d) => ({ ...d, subTasks: d.subTasks.map((t) => (ids.includes(t.id) ? { ...t, isPriority: true, priorityOrder: ids.indexOf(t.id) + 1 } : t)) }));
    syncBoth(a, b);
    const [first, , third] = ids;
    // A 刪掉第 3 名；B 同時拿掉第 1 名的優先標記，重新編號時第 3 名變成第 2 名（副作用）
    edit(a, (d) => ({ ...d, ...deleteTask(d, third, { clampTickets: false }).changes }));
    edit(b, (d) => ({ ...d, subTasks: renumberPriorityTasks(d.subTasks.map((t) => (t.id === first ? { ...t, isPriority: false, priorityOrder: 0 } : t))) }));
    expect(b.data.subTasks.find((t) => t.id === third)?.priorityOrder).toBe(2);
    const { ra } = syncBoth(a, b);
    expect(findTask(a.data, third)).toBeUndefined();
    expect(ra.steps.joined.dropped).toEqual([]);
    expect(a.data.subTasks.filter((t) => t.isPriority).map((t) => t.priorityOrder)).toEqual([1]);
    expect(deepEqual(a.meta.base, b.meta.base)).toBe(true);
  });

  it('整份還原把刪掉的紀錄帶回來（復活戳記比刪除新）：活著', () => {
    const { a, b } = pair();
    const note = a.data.notes[0];
    edit(a, (d) => ({ ...d, notes: d.notes.filter((n) => n.id !== note.id) }));
    syncBoth(a, b);
    edit(b, (d) => ({ ...d, notes: [...d.notes, note] }));
    const j = joinDocs([docOf(a), docOf(b)]);
    expect((j.content.notes as { id: string }[]).some((n) => n.id === note.id)).toBe(true);
    expect(j.meta.stamps[`notes:${note.id}`]['@revive']).toBeDefined();
  });

  it('復活之後，舊的那一輩子的修改不算（不管先合併哪兩份，結果都一樣）', () => {
    // A 改了 n 的標題（不知道 B 刪了 n）；B 刪 n；C 之後從備份把 n 帶回來
    const { a, b } = pair();
    const c = bootstrapDevice(DEV_C, [a], -60_000);
    const note = a.data.notes[0];
    edit(b, (d) => ({ ...d, notes: d.notes.filter((n) => n.id !== note.id) }));
    syncWith(c, [b]);
    edit(a, (d) => ({ ...d, notes: d.notes.map((n) => (n.id === note.id ? { ...n, title: 'A 在刪除後才改' } : n)) }));
    edit(c, (d) => ({ ...d, notes: [...d.notes, note] }));
    const [da, db, dc] = [docOf(a), docOf(b), docOf(c)];
    const flat = joinDocs([da, db, dc]);
    const titleOf = (j: { content: Record<string, unknown> }) => (j.content.notes as { id: string; title: string }[]).find((n) => n.id === note.id)?.title;
    expect(titleOf(flat)).toBe(note.title);
    expect(JSON.stringify(joinDocs([toCloudDoc(joinDocs([da, db])), dc]))).toBe(JSON.stringify(flat));
    expect(JSON.stringify(joinDocs([da, toCloudDoc(joinDocs([db, dc]))]))).toBe(JSON.stringify(flat));
  });

  it('兩台都刪了同一個任務、同步後再整份還原：完成次數回到還原的值（A2、A28）', () => {
    const { a, b } = pair();
    const t = repeatTaskWithHistory(a.data);
    const count = t.completionCount as number;
    const original = findTask(a.data, t.id) as SubTask;
    edit(a, (d) => ({ ...d, ...deleteTask(d, t.id, { clampTickets: false }).changes }));
    edit(b, (d) => ({ ...d, ...deleteTask(d, t.id, { clampTickets: false }).changes }));
    syncBoth(a, b);
    expect(findTask(a.data, t.id)).toBeUndefined();
    edit(a, (d) => ({ ...d, subTasks: [...d.subTasks, original] }));
    expect(findTask(a.data, t.id)?.completionCount).toBe(count);
    syncBoth(a, b);
    expect(findTask(a.data, t.id)?.completionCount).toBe(count);
    expect(findTask(b.data, t.id)?.completionCount).toBe(count);
  });
});

describe('刪除和另一台同時完成（第 1 階段計畫草稿 S1-4）', () => {
  it('任務被刪、另一台同時完成它：任務救回來，完成次數是 1（只剩新的那筆），券數一致、不重複算', () => {
    const { a, b } = pair();
    const t = repeatTaskWithHistory(a.data);
    const oldRecords = a.data.taskHistory.filter((h) => h.taskId === t.id);
    const oldTickets = oldRecords.reduce((n, h) => n + (h.rewardTickets ?? 1), 0);
    const tickets0 = a.data.lotteryTickets;
    complete(b, t, 'rec-new');
    edit(a, (d) => ({ ...d, ...deleteTask(d, t.id, { clampTickets: false }).changes }));

    const { ra, rb } = syncBoth(a, b);
    for (const dev of [a, b]) {
      const revived = findTask(dev.data, t.id);
      expect(revived).toBeDefined();
      expect(revived?.completionCount).toBe(1);
      expect(dev.data.taskHistory.filter((h) => h.taskId === t.id).map((h) => h.id)).toEqual(['rec-new']);
      expect(dev.data.lotteryTickets).toBe(tickets0 - oldTickets + (t.rewardTickets ?? 1));
    }
    expect(ra.notices).toContainEqual(
      expect.objectContaining({ kind: 'keptAfterRemoteDelete', record: `task:${t.id}`, deletedBy: [DEV_A], children: ['taskHistory:rec-new'] }),
    );
    // 救回來的計數器：這台的格子沒有多加（差額是 0）
    expect(ra.steps.stamped.summary.revived).toEqual([`task:${t.id}`]);
    expect(ra.steps.stamped.summary.counters).not.toContain(`task:${t.id}.completionCount`);
    // 兩台各自救回，戳記一模一樣（固定的復活戳記），同步資訊收斂
    const deletedAt = ra.steps.fixups.revived[0].deletedAt;
    expect(a.meta.stamps[`task:${t.id}`]['@revive']).toBe(revivalStamp(deletedAt));
    expect(b.meta.stamps[`task:${t.id}`]).toEqual(a.meta.stamps[`task:${t.id}`]);
    expect(rb.steps.joined.dropped).toEqual([]);
    expect(deepEqual(a.meta.base, b.meta.base)).toBe(true);
    // 不再有變化
    expect(syncWith(a, [b]).changed).toBe(false);
    expect(syncWith(b, [a]).changed).toBe(false);
  });

  it('兩台同時各自救回（都還沒看到對方的救回）：結果一樣，之後彼此的修改都留下', () => {
    const { a, b } = pair();
    const t = repeatTaskWithHistory(a.data);
    complete(b, t, 'rec-new');
    edit(a, (d) => ({ ...d, ...deleteTask(d, t.id, { clampTickets: false }).changes }));
    const docA = docOf(a);
    const docB = docOf(b);
    syncWith(a, [], [docB]);
    syncWith(b, [], [docA]);
    expect(b.meta.stamps[`task:${t.id}`]).toEqual(a.meta.stamps[`task:${t.id}`]);
    edit(a, (d) => ({ ...d, subTasks: d.subTasks.map((x) => (x.id === t.id ? { ...x, title: 'A 改名' } : x)) }));
    edit(b, (d) => ({ ...d, subTasks: d.subTasks.map((x) => (x.id === t.id ? { ...x, noTime: !x.noTime } : x)) }));
    const bNoTime = findTask(b.data, t.id)?.noTime;
    syncBoth(a, b);
    const merged = findTask(a.data, t.id) as SubTask;
    expect(merged.title).toBe('A 改名');
    expect(merged.noTime).toBe(bNoTime);
    expect(deepEqual(a.meta.base, b.meta.base)).toBe(true);
  });

  it('計畫被刪、另一台同時在計畫裡加任務並完成：計畫和任務都救回來', () => {
    const { a, b } = pair();
    const plan = a.data.majorTasks[0];
    const task: SubTask = { id: 'new-task', majorTaskId: plan.id, title: '新任務', type: 'daily', completed: false, isPriority: false, priorityOrder: 0, completionCount: 0, rewardTickets: 2 };
    edit(b, (d) => ({ ...d, subTasks: [...d.subTasks, task] }));
    complete(b, task, 'rec-plan');
    edit(a, (d) => ({ ...d, ...deletePlan(d, plan.id, { clampTickets: false }).changes }));
    const { ra } = syncBoth(a, b);
    expect(a.data.majorTasks.some((p) => p.id === plan.id)).toBe(true);
    expect(findTask(a.data, 'new-task')?.completionCount).toBe(1);
    // 計畫原本的任務是 A 刪的（A 知道它們），不會回來
    const oldTasks = [...b.data.subTasks, ...b.data.archivedSubTasks].filter((t) => t.majorTaskId === plan.id).map((t) => t.id);
    expect(oldTasks).toEqual(['new-task']);
    expect(ra.steps.joined.dropped.map((d) => d.key)).toEqual([`plan:${plan.id}`]);
    expect(deepEqual(a.meta.base, b.meta.base)).toBe(true);
  });
});

describe('調順序和同時完成（A20）', () => {
  it('B 只是把任務拖到最前面，A 同時完成它：完成留下，順序也留下', () => {
    const { a, b } = pair();
    const t = a.data.subTasks.filter((s) => s.type === 'precise').at(-1) as SubTask;
    complete(a, t, 'rec-once');
    edit(b, (d) => ({ ...d, subTasks: [d.subTasks.find((s) => s.id === t.id) as SubTask, ...d.subTasks.filter((s) => s.id !== t.id)] }));
    expect(b.meta.stamps[`task:${t.id}`]['@pos']).toBeDefined();
    expect(b.meta.stamps[`task:${t.id}`]['@status']).toBeUndefined();
    syncBoth(a, b);
    for (const dev of [a, b]) {
      expect(inList(dev.data, t.id)).toBe('archivedSubTasks');
      expect(findTask(dev.data, t.id)?.completed).toBe(true);
      expect(dev.data.taskHistory.some((h) => h.id === 'rec-once')).toBe(true);
    }
  });
});

describe('Q13：任務跟著計畫收起來 ⇔ 計畫已完成', () => {
  it('A 完成整個計畫、B 同時在計畫裡加任務：新任務也跟著收起來，completedAt 用計畫的時間', () => {
    const { a, b } = pair();
    const plan = a.data.majorTasks[0];
    const task: SubTask = { id: 'late-task', majorTaskId: plan.id, title: '晚加的', type: 'precise', completed: false, isPriority: true, priorityOrder: 1, rewardTickets: 1 };
    edit(b, (d) => ({ ...d, subTasks: renumberPriorityTasks([...d.subTasks.map((s) => (s.isPriority ? { ...s, priorityOrder: (s.priorityOrder ?? 0) + 1 } : s)), task]) }));
    edit(a, (d) => ({ ...d, ...(archivePlan(d, plan.id, iso(a.now())) as object) }));
    syncBoth(a, b);
    const archivedPlan = a.data.archivedTasks.find((p) => p.id === plan.id);
    for (const dev of [a, b]) {
      const t = dev.data.archivedSubTasks.find((s) => s.id === 'late-task') as ArchivedSubTask;
      expect(t).toBeDefined();
      expect(t.archivedWithPlanId).toBe(plan.id);
      expect(t.completed).toBe(false);
      expect(t.completedAt).toBe(archivedPlan?.completedAt);
      expect(t.isPriority).toBe(false);
      expect(t.priorityOrder).toBe(0);
      expect(t.priorityOrderBeforeArchive).toBe(1);
      // 剩下的優先任務重新編成 1..n
      const orders = dev.data.subTasks.filter((s) => s.isPriority).map((s) => s.priorityOrder).sort();
      expect(orders).toEqual(orders.map((_, i) => i + 1));
    }
    expect(deepEqual(a.meta.base, b.meta.base)).toBe(true);
  });

  it('恢復計畫時，另一台收起來的任務（這台不知道的）也一起回到進行中', () => {
    const { a, b } = pair();
    const plan = a.data.majorTasks[0];
    const task: SubTask = { id: 'b-task', majorTaskId: plan.id, title: 'B 加的', type: 'daily', completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 1 };
    // B 加任務後完成整個計畫；A 同時完成整個計畫，接著又恢復它
    edit(b, (d) => ({ ...d, subTasks: [...d.subTasks, task] }));
    edit(b, (d) => ({ ...d, ...(archivePlan(d, plan.id, iso(b.now())) as object) }));
    edit(a, (d) => ({ ...d, ...(archivePlan(d, plan.id, iso(a.now())) as object) }));
    for (let i = 0; i < 200; i++) a.now();
    edit(a, (d) => ({ ...d, ...(restorePlan(d, plan.id) as object) }));
    syncBoth(a, b);
    for (const dev of [a, b]) {
      expect(dev.data.majorTasks.some((p) => p.id === plan.id)).toBe(true);
      const t = dev.data.subTasks.find((s) => s.id === 'b-task');
      expect(t).toBeDefined();
      expect((t as ArchivedSubTask).archivedWithPlanId).toBeUndefined();
      expect(t?.completed).toBe(false);
      expect(dev.data.archivedSubTasks.filter((s) => s.archivedWithPlanId === plan.id)).toEqual([]);
    }
    expect(deepEqual(a.meta.base, b.meta.base)).toBe(true);
  });

  it('一次性任務：A 完成它、B 同時完成整個計畫（把它當成沒做完收起來）：留下的完成紀錄讓它算已完成', () => {
    const { a, b } = pair();
    const plan = a.data.majorTasks.find((p) => a.data.subTasks.some((s) => s.majorTaskId === p.id && s.type === 'precise'));
    if (!plan) throw new Error('測試資料裡要有含一次性任務的進行中計畫');
    const t = a.data.subTasks.find((s) => s.majorTaskId === plan.id && s.type === 'precise') as SubTask;
    complete(a, t, 'rec-done');
    for (let i = 0; i < 500; i++) b.now();
    edit(b, (d) => ({ ...d, ...(archivePlan(d, plan.id, iso(b.now())) as object) }));
    syncBoth(a, b);
    for (const dev of [a, b]) {
      const got = dev.data.archivedSubTasks.find((s) => s.id === t.id) as ArchivedSubTask;
      expect(got.completed).toBe(true);
      expect(got.archivedWithPlanId).toBeUndefined();
      expect(got.completedAt).toBe((dev.data.taskHistory.find((h) => h.id === 'rec-done') as TaskHistoryRecord).completedAt);
    }
  });
});

describe('整理只在不符合規則時才寫、不會來回改（no churn）', () => {
  it('同步完再同步一次：什麼都不寫；整理過的內容再整理也不變', () => {
    const { a, b } = pair();
    const t = repeatTaskWithHistory(a.data);
    complete(b, t, 'rec-x');
    edit(a, (d) => ({ ...d, ...deleteTask(d, t.id, { clampTickets: false }).changes }));
    syncBoth(a, b);
    syncBoth(a, b);
    const again = syncBoth(a, b);
    expect(again.ra.changed).toBe(false);
    expect(again.rb.changed).toBe(false);
    expect(again.ra.steps.fixups.changed).toBe(false);
    expect(again.ra.steps.stamped.changed).toBe(false);
  });

  it('存檔沒有改任何東西時，同步也不會讓時鐘或同步資訊變', () => {
    const { a, b } = pair();
    syncBoth(a, b);
    const before = JSON.stringify(a.meta);
    save(a, a.data);
    const r = syncWith(a, [b]);
    expect(r.changed).toBe(false);
    expect(deepEqual(JSON.parse(before), a.meta)).toBe(true);
  });
});
