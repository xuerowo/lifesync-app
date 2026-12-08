// 同步核心測試用：模擬幾台裝置各自改資料、彼此同步（固定種子，每次都一樣；內容都是編的）。
// 改資料一律用畫面真正呼叫的 domain 函式（完成、撤銷、刪除、完成計畫…），再照存檔那一層的做法蓋戳記。

import { applySync } from '../src/sync/applySync.ts';
import type { ApplySyncResult } from '../src/sync/applySync.ts';
import { bootstrapFromCloud, convertLegacy } from '../src/sync/convert.ts';
import { stampChanges } from '../src/sync/diff.ts';
import { createClock } from '../src/sync/hlc.ts';
import type { HlcClock } from '../src/sync/hlc.ts';
import { syncContentOf, withLocalOnly } from '../src/sync/index.ts';
import { joinCloudDocs } from '../src/sync/merge.ts';
import { toSharedMeta } from '../src/sync/metaIo.ts';
import type { CloudDoc, SyncMetaLocal } from '../src/sync/model.ts';
import { archivePlan, restorePlan } from '../src/domain/plans.ts';
import { completeTask, deletePlan, deleteTask, revertTaskCompletion } from '../src/domain/taskActions.ts';
import { deleteHistoryRecords } from '../src/domain/taskHistory.ts';
import { recordRuleViolation, undoRuleViolation } from '../src/domain/rules.ts';
import { renumberPriorityTasks, stopSubTask } from '../src/domain/tasks.ts';
import type { LifeSyncData, SubTask } from '../src/types/data.ts';
import { DATA_SET, fakeUuid, generateData } from './syncFixtures.ts';
import { createRng } from './syncRandom.ts';
import type { Rng } from './syncRandom.ts';

export interface SimDevice {
  id: string;
  clock: HlcClock;
  meta: SyncMetaLocal;
  data: LifeSyncData;
  /** 這台的「現在」（毫秒），每次讀都往前 */
  now: () => number;
}

/** 這台目前的雲端檔 */
export const docOf = (dev: SimDevice): CloudDoc => ({ ...dev.meta.base, _sync: toSharedMeta(dev.meta) }) as CloudDoc;

/** 存檔：照存檔那一層的做法蓋戳記 */
export function save(dev: SimDevice, next: LifeSyncData): void {
  dev.data = next;
  dev.meta = stampChanges(dev.meta, next, dev.clock).meta;
}

/** 用一個函式改資料再存檔；函式回傳 null 表示不改 */
export function edit(dev: SimDevice, fn: (data: LifeSyncData) => LifeSyncData | null): boolean {
  const next = fn(dev.data);
  if (!next) return false;
  save(dev, next);
  return true;
}

/** 這台和別台的雲端檔同步，結果直接裝進這台（測試裡沒有畫面，不用管 A1 的競賽） */
export function syncWith(dev: SimDevice, others: readonly SimDevice[], extra: readonly CloudDoc[] = []): ApplySyncResult {
  const r = applySync({ meta: dev.meta, data: dev.data, remotes: [...others.map(docOf), ...extra], clock: dev.clock, duplicateOptions: { offsetMinutes: -480 } });
  dev.data = withLocalOnly(r.content, dev.data as unknown as Record<string, unknown>) as unknown as LifeSyncData;
  dev.meta = r.meta;
  return r;
}

const startMs = Date.UTC(2026, 10, 10, 1, 0, 0);

function deviceNow(offsetMs: number): () => number {
  let t = startMs + offsetMs;
  return () => (t += 1000);
}

/** 轉換第一台裝置 */
export function convertDevice(id: string, data: LifeSyncData, offsetMs = 0): SimDevice {
  const now = deviceNow(offsetMs);
  const clock = createClock({ deviceId: id, now });
  const conv = convertLegacy(data, id, clock, { dataSetId: DATA_SET });
  return { id, clock, meta: conv.meta, data: conv.content as unknown as LifeSyncData, now };
}

/** 新裝置從其他裝置的雲端檔開始 */
export function bootstrapDevice(id: string, from: readonly SimDevice[], offsetMs = 0): SimDevice {
  const now = deviceNow(offsetMs);
  const boot = bootstrapFromCloud(from.map(docOf), id, { now, join: joinCloudDocs });
  const clock = createClock({ deviceId: id, now, last: boot.meta.clock });
  const dev: SimDevice = { id, clock, meta: boot.meta, data: boot.content, now };
  save(dev, boot.content);
  return dev;
}

const iso = (ms: number) => new Date(ms).toISOString();

const allTasks = (d: LifeSyncData): SubTask[] => [...d.subTasks, ...d.archivedSubTasks];

/** 隨機一個操作（用真正的 domain 函式）；回傳操作名稱 */
export function randomEdit(rng: Rng, dev: SimDevice, initial: LifeSyncData, legacy: LifeSyncData = initial): string {
  const ops: [string, (d: LifeSyncData) => LifeSyncData | null][] = [
    ['rename', (d) => {
      const all = allTasks(d);
      if (all.length === 0) return null;
      const t = rng.pick(all);
      const title = `改名${rng.int(1000)}`;
      const map = (list: SubTask[]) => list.map((x) => (x.id === t.id ? { ...x, title } : x));
      return { ...d, subTasks: map(d.subTasks), archivedSubTasks: map(d.archivedSubTasks) };
    }],
    ['complete', (d) => {
      if (d.subTasks.length === 0) return null;
      const t = rng.pick(d.subTasks);
      const ms = dev.now();
      const ch = completeTask(d, { task: t, recordId: fakeUuid(rng), completedAt: iso(ms), lastCompletedAt: iso(ms) });
      return { ...d, ...ch, lotteryTickets: (d.lotteryTickets || 0) + (t.rewardTickets ?? 1) };
    }],
    ['revert', (d) => {
      const withHistory = allTasks(d).filter((t) => d.taskHistory.some((h) => h.taskId === t.id));
      if (withHistory.length === 0) return null;
      const r = revertTaskCompletion(d, rng.pick(withHistory).id, { clampCompletionCount: false });
      return r ? { ...d, ...r.changes } : null;
    }],
    ['deleteTask', (d) => {
      const all = allTasks(d);
      if (all.length === 0) return null;
      return { ...d, ...deleteTask(d, rng.pick(all).id).changes };
    }],
    ['deletePlan', (d) => {
      const plans = [...d.majorTasks, ...d.archivedTasks];
      if (plans.length === 0 || !rng.chance(0.4)) return null;
      return { ...d, ...deletePlan(d, rng.pick(plans).id).changes };
    }],
    ['archivePlan', (d) => {
      if (d.majorTasks.length === 0) return null;
      const ch = archivePlan(d, rng.pick(d.majorTasks).id, iso(dev.now()));
      return ch ? { ...d, ...ch } : null;
    }],
    ['restorePlan', (d) => {
      if (d.archivedTasks.length === 0) return null;
      const ch = restorePlan(d, rng.pick(d.archivedTasks).id);
      return ch ? { ...d, ...ch } : null;
    }],
    ['stop', (d) => {
      if (d.subTasks.length === 0) return null;
      const ch = stopSubTask(d, rng.pick(d.subTasks).id, iso(dev.now()));
      return ch ? { ...d, ...ch } : null;
    }],
    ['priority', (d) => {
      const candidates = d.subTasks.filter((t) => t.type !== 'infinite');
      if (candidates.length === 0) return null;
      const t = rng.pick(candidates);
      const max = Math.max(0, ...d.subTasks.filter((x) => x.isPriority).map((x) => x.priorityOrder || 0));
      const subTasks = t.isPriority
        ? renumberPriorityTasks(d.subTasks.map((x) => (x.id === t.id ? { ...x, isPriority: false, priorityOrder: 0 } : x)))
        : d.subTasks.map((x) => (x.id === t.id ? { ...x, isPriority: true, priorityOrder: max + 1 } : x));
      return { ...d, subTasks };
    }],
    ['reorder', (d) => {
      if (d.rules.length < 2) return null;
      const rules = [...d.rules];
      const i = rng.int(rules.length);
      const j = rng.int(rules.length);
      [rules[i], rules[j]] = [rules[j], rules[i]];
      return { ...d, rules, subTasks: rng.chance(0.5) ? rng.shuffle(d.subTasks) : d.subTasks };
    }],
    ['addNote', (d) => ({ ...d, notes: [{ id: fakeUuid(rng), title: `新筆記${rng.int(100)}`, content: '…', createdAt: iso(dev.now()) }, ...d.notes] })],
    ['deleteNote', (d) => {
      if (d.notes.length === 0) return null;
      const gone = rng.pick(d.notes).id;
      return { ...d, notes: d.notes.filter((n) => n.id !== gone) };
    }],
    ['violateRule', (d) => {
      if (d.rules.length === 0) return null;
      return { ...d, ...recordRuleViolation(d, { rule: rng.pick(d.rules), id: fakeUuid(rng), at: iso(dev.now()) }).changes };
    }],
    ['undoViolation', (d) => {
      if (d.ruleViolations.length === 0) return null;
      const r = undoRuleViolation(d, rng.pick(d.ruleViolations).id);
      return r ? { ...d, ...r.changes } : null;
    }],
    ['addTask', (d) => {
      const plans = [...d.majorTasks, ...d.archivedTasks];
      if (plans.length === 0) return null;
      const plan = rng.pick(plans);
      const task: SubTask = { id: fakeUuid(rng), majorTaskId: plan.id, indicatorId: plan.indicatorId, title: `新任務${rng.int(100)}`, type: rng.pick(['precise', 'daily', 'weekly', 'infinite'] as const), completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 1, sortOrder: rng.int(20) };
      return { ...d, subTasks: [...d.subTasks, task] };
    }],
    ['deleteHistory', (d) => {
      if (d.taskHistory.length === 0) return null;
      return { ...d, ...deleteHistoryRecords(d, [rng.pick(d.taskHistory).id], { clampCompletionCount: false }) };
    }],
    ['restoreFromBackup', (d) => {
      // 整份還原的一部分：把一開始的資料裡、現在已經不在的紀錄放回去（有刪除記號的會復活，不認得的會重新建立）
      const gone = initial.subTasks.filter((t) => !allTasks(d).some((x) => x.id === t.id));
      const goneNotes = initial.notes.filter((n) => !d.notes.some((x) => x.id === n.id));
      if (gone.length === 0 && goneNotes.length === 0) return null;
      if (gone.length > 0 && rng.chance(0.6)) return { ...d, subTasks: [...d.subTasks, rng.pick(gone)] };
      if (goneNotes.length === 0) return null;
      return { ...d, notes: [...d.notes, rng.pick(goneNotes)] };
    }],
    ['restoreLegacyBackup', (d) => {
      // 轉換前的舊備份裡的紀錄（這組資料從來沒見過）：兩台各自放回同一筆時，建立時間不同
      const notes = legacy.notes.filter((n) => !d.notes.some((x) => x.id === n.id));
      if (notes.length === 0) return null;
      return { ...d, notes: [...d.notes, rng.pick(notes)] };
    }],
    ['odds', (d) => ({ ...d, lotteryProbability: { N: 40 + rng.int(10), R: 25, SR: 15, SSR: 8, UR: 2 } })],
    ['addGoal', (d) => {
      const k = rng.pick(['growth', 'health', 'happiness'] as const);
      return { ...d, goals: { ...d.goals, [k]: [...d.goals[k], { id: fakeUuid(rng), title: `目標${rng.int(100)}` }] } };
    }],
    ['movePrize', (d) => {
      const from = rng.pick(['N', 'R', 'SR', 'SSR', 'UR'] as const);
      const to = rng.pick(['N', 'R', 'SR', 'SSR', 'UR'] as const);
      if (from === to || d.lotteryPrizes[from].length === 0) return null;
      const p = rng.pick(d.lotteryPrizes[from]);
      return { ...d, lotteryPrizes: { ...d.lotteryPrizes, [from]: d.lotteryPrizes[from].filter((x) => x !== p), [to]: [...d.lotteryPrizes[to], p] } };
    }],
    ['unknownKey', (d) => ({ ...d, diaries: [`日記${rng.int(50)}`] }) as LifeSyncData],
    ['tickets', (d) => ({ ...d, lotteryTickets: (d.lotteryTickets || 0) + rng.int(5) - 2 })],
  ];
  for (let attempt = 0; attempt < 6; attempt++) {
    const [name, fn] = rng.pick(ops);
    if (edit(dev, fn)) return name;
  }
  return 'none';
}

export interface Simulation {
  rng: Rng;
  initial: LifeSyncData;
  devices: SimDevice[];
}

/** 轉換前的舊備份（只有幾則筆記，id 固定，和 initial 不重複） */
const legacyBackup = (seed: number): LifeSyncData => generateData({ seed: seed + 100_000, plans: 0, history: 0, rewards: 0, pomodoros: 0, notes: 3 });

/**
 * 三台裝置：A 轉換、B 從 A 開始、C 晚一點才加入（不認得 C 加入前就刪掉的紀錄）。
 * 各自隨機改資料，偶爾和其中幾台同步；時鐘各自偏差幾分鐘。
 */
export function simulate(seed: number, steps = 30 + (seed % 4) * 15): Simulation {
  const rng = createRng(seed);
  const initial = generateData({ seed, plans: 4, tasksPerPlan: 4, history: 16, rewards: 3, pomodoros: 2, notes: 4 });
  const legacy = legacyBackup(seed);
  const a = convertDevice('aaaaaaaaaaaa', initial, 0);
  const b = bootstrapDevice('bbbbbbbbbbbb', [a], (rng.int(21) - 10) * 60_000);
  const devices = [a, b];
  for (let i = 0; i < steps; i++) {
    if (i === Math.floor(steps / 3)) devices.push(bootstrapDevice('cccccccccccc', [rng.pick(devices)], (rng.int(21) - 10) * 60_000));
    const dev = rng.pick(devices);
    if (rng.chance(0.2)) {
      const others = devices.filter((d) => d !== dev && rng.chance(0.6));
      if (others.length > 0) syncWith(dev, others);
    } else {
      randomEdit(rng, dev, initial, legacy);
    }
  }
  if (devices.length < 3) devices.push(bootstrapDevice('cccccccccccc', [a], 0));
  return { rng, initial, devices };
}

/** 每台輪流和其他所有台同步，做 rounds 輪 */
export function syncAll(devices: readonly SimDevice[], rounds = 2): ApplySyncResult[] {
  const out: ApplySyncResult[] = [];
  for (let r = 0; r < rounds; r++) {
    for (const dev of devices) out.push(syncWith(dev, devices.filter((d) => d !== dev)));
  }
  return out;
}

export { syncContentOf };
