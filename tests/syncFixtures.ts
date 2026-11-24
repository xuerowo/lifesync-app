// 同步核心測試用：產生假的資料（固定種子，每次都一樣；內容都是編的，不是真的使用者資料）

import { createDefaultData, normalizeData } from '../src/shared/defaultData.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { createClock } from '../src/sync/hlc.ts';
import type { HlcClock } from '../src/sync/hlc.ts';
import { createRng } from './syncRandom.ts';
import type { Rng } from './syncRandom.ts';

export const DEV_A = 'aaaaaaaaaaaa';
export const DEV_B = 'bbbbbbbbbbbb';
export const DEV_C = 'cccccccccccc';
export const DATA_SET = '0123456789abcdef';

/** 每次讀時間都往前 1 秒的假時鐘（從 2026-11-01 開始） */
export function fakeNow(startMs = Date.UTC(2026, 10, 1)): () => number {
  let t = startMs;
  return () => (t += 1000);
}

export const clockFor = (deviceId: string, now = fakeNow()): HlcClock => createClock({ deviceId, now });

/** 看起來像 UUID 的固定 id（同一個種子產生的序列一樣） */
export function fakeUuid(rng: Rng): string {
  const hex = (n: number) => Array.from({ length: n }, () => '0123456789abcdef'[rng.int(16)]).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[rng.int(4)]}${hex(3)}-${hex(12)}`;
}

const WORDS = ['背單字', '掃地', '英文盲打練習', '跑步', '讀書', '寫日記', '冥想', '整理房間', '練琴', '做菜', '散步', '複習筆記'];
const INDICATORS = ['growth', 'health', 'happiness'] as const;
const TYPES = ['precise', 'daily', 'weekly', 'infinite'] as const;

const iso = (ms: number) => new Date(ms).toISOString();

export interface GenerateOptions {
  seed?: number;
  plans?: number;
  tasksPerPlan?: number;
  history?: number;
  rewards?: number;
  pomodoros?: number;
  notes?: number;
}

/** 產生一份看起來像真的資料（normalizeData 整理過） */
export function generateData(options: GenerateOptions = {}): LifeSyncData {
  const rng = createRng(options.seed ?? 1);
  const data = createDefaultData();
  const start = Date.UTC(2025, 0, 1);
  const word = () => rng.pick(WORDS);
  const time = () => start + rng.int(600 * 24 * 3600) * 1000;

  for (const ind of INDICATORS) {
    for (let i = 0; i < 3; i++) data.goals[ind].push({ id: fakeUuid(rng), title: `${word()}目標${i}`, order: i + 1 });
  }
  for (let i = 0; i < 6; i++) {
    data.archivedGoals.push({ id: fakeUuid(rng), title: `${word()}達成`, order: 1, indicatorId: rng.pick(INDICATORS), completedAt: iso(time()) });
  }
  const tasks: { id: string; title: string; planTitle: string; indicatorId: (typeof INDICATORS)[number]; type: (typeof TYPES)[number] }[] = [];
  const plans = options.plans ?? 20;
  for (let p = 0; p < plans; p++) {
    const planId = fakeUuid(rng);
    const indicatorId = rng.pick(INDICATORS);
    const archived = rng.chance(0.3);
    const plan = {
      id: planId,
      indicatorId,
      goalId: data.goals[indicatorId][0].id,
      title: `${word()}計畫${p}`,
      startDate: '2025-01-01',
      endDate: '2026-12-31',
      completed: archived,
      createdAt: iso(time()),
      sortOrder: p + 1,
      ...(archived ? { completedAt: iso(time()) } : {}),
    };
    (archived ? data.archivedTasks : data.majorTasks).push(plan);
    const n = options.tasksPerPlan ?? 6;
    for (let t = 0; t < n; t++) {
      const type = rng.pick(TYPES);
      const id = fakeUuid(rng);
      const title = `${word()}${t}`;
      const repeat = type !== 'precise';
      const task = {
        id,
        majorTaskId: planId,
        indicatorId,
        goalId: plan.goalId,
        title,
        type,
        startTime: '09:00',
        endTime: '10:00',
        days: [1, 2, 3, 4, 5],
        noTime: rng.chance(0.5),
        completed: false,
        isPriority: false,
        priorityOrder: 0,
        rewardTickets: 1 + rng.int(3),
        createdAt: iso(time()),
        sortOrder: t + 1,
        ...(repeat ? { completionCount: rng.int(40), lastCompletedAt: iso(time()) } : {}),
      };
      if (archived || (type === 'precise' && rng.chance(0.4))) {
        data.archivedSubTasks.push({ ...task, completed: !archived, completedAt: iso(time()), ...(archived ? { archivedWithPlanId: planId } : {}) });
      } else data.subTasks.push(task);
      tasks.push({ id, title, planTitle: plan.title, indicatorId, type });
    }
  }
  const history = options.history ?? 1200;
  const historyTimes = Array.from({ length: history }, time).sort((a, b) => b - a);
  for (const t of historyTimes) {
    const task = rng.pick(tasks);
    data.taskHistory.push({
      id: fakeUuid(rng),
      taskId: task.id,
      title: task.title,
      majorTaskTitle: task.planTitle,
      indicatorId: task.indicatorId,
      completedAt: iso(t),
      type: task.type,
      rewardTickets: 1,
    });
  }
  const rarities = ['N', 'R', 'SR', 'SSR', 'UR'] as const;
  for (const r of rarities) {
    for (let i = 0; i < 4; i++) data.lotteryPrizes[r].push({ id: fakeUuid(rng), type: 'text', content: `${r} 獎品 ${i}：${word()}` });
  }
  const rewardTimes = Array.from({ length: options.rewards ?? 200 }, time).sort((a, b) => b - a);
  for (const t of rewardTimes) {
    const rarity = rng.pick(rarities);
    data.rewardHistory.push({
      id: fakeUuid(rng),
      rarity,
      prize: { type: 'text', content: `${rarity} 獎品：${word()}` },
      timestamp: iso(t),
      claimed: rng.chance(0.8),
      claimedAt: iso(t + 3600_000),
      odds: { N: 50, R: 25, SR: 15, SSR: 8, UR: 2 },
    });
  }
  const pomTimes = Array.from({ length: options.pomodoros ?? 40 }, time).sort((a, b) => b - a);
  for (const t of pomTimes) {
    const task = rng.pick(tasks);
    data.pomodoroHistory.push({
      id: fakeUuid(rng),
      startTime: iso(t),
      endTime: iso(t + 3000_000),
      totalDuration: 3000,
      focusDuration: 1500,
      flowDuration: 0,
      breakDuration: 300,
      completedCycles: 2,
      timeline: [
        { type: 'focus_start', time: iso(t) },
        { type: 'break_start', time: iso(t + 1500_000) },
        { type: 'focus_start', time: iso(t + 1800_000) },
        { type: 'task_complete', time: iso(t + 2000_000), taskId: task.id, taskTitle: task.title },
        { type: 'end', time: iso(t + 3000_000) },
      ],
      tasks: [{ id: task.id, title: task.title, type: task.type, isCompleted: true, sessionCount: 1 }],
    });
  }
  for (let i = 0; i < (options.notes ?? 15); i++) {
    data.notes.push({ id: fakeUuid(rng), title: `筆記 ${i}`, content: `${word()}。`.repeat(20 + rng.int(40)), createdAt: iso(time()), updatedAt: iso(time()) });
  }
  for (let i = 0; i < 8; i++) data.rules.push({ id: fakeUuid(rng), content: `準則 ${i}：${word()}`, createdAt: iso(time()) });
  for (let i = 0; i < 6; i++) {
    data.achievements.push({ id: fakeUuid(rng), type: rng.pick([...INDICATORS, 'total'] as const), title: `成就 ${i}`, condition: 10 * (i + 1), rewardText: word(), claimed: false, createdAt: iso(time()) });
  }
  data.lotteryTickets = 17;
  return normalizeData(data);
}

/** 小份的資料（每種幾筆），單元測試用 */
export const smallData = (seed = 7): LifeSyncData =>
  generateData({ seed, plans: 3, tasksPerPlan: 3, history: 6, rewards: 3, pomodoros: 2, notes: 2 });
