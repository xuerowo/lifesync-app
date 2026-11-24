// 手機測試版（dev flavor）第一次打開、還沒有任何資料時用的範例資料，讓人一打開就有東西可以點。
// 內容全部是編出來的（不是從任何人的真實資料改的）；id 都以 sample- 開頭，一看就知道是範例。
// 日期以「現在」往前推算，所以「今天」「這週」的畫面也有內容。
// 正式版（prod）不會用到：它從空的資料開始（手機同步設計第 4 節）。

import { normalizeData } from '../shared/defaultData.ts';
import { getDateStr, getLocalISOString } from '../utils/index.ts';
import type { LifeSyncData, PomodoroRecord, RewardHistoryRecord, TaskHistoryRecord } from '../types/data.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/** 範例資料（每次呼叫都是全新物件）。now：以這個時間為「現在」 */
export function createSampleData(now: Date = new Date()): LifeSyncData {
  const at = (daysAgo: number, hour = 9, minute = 0): Date => {
    const d = new Date(now.getTime() - daysAgo * DAY_MS);
    d.setHours(hour, minute, 0, 0);
    return d;
  };
  const utc = (daysAgo: number, hour?: number, minute?: number) => at(daysAgo, hour, minute).toISOString();
  const dateOnly = (daysFromNow: number) => getDateStr(new Date(now.getTime() + daysFromNow * DAY_MS));

  const taskHistory: TaskHistoryRecord[] = [
    { id: 'sample-record-1', taskId: 'sample-task-reading', title: '讀 20 頁書', majorTaskTitle: '讀完《時間管理入門》', indicatorId: 'growth', completedAt: utc(1, 21, 10), type: 'daily', rewardTickets: 1 },
    { id: 'sample-record-2', taskId: 'sample-task-stretch', title: '伸展 10 分鐘', majorTaskTitle: '養成運動習慣', indicatorId: 'health', completedAt: utc(1, 7, 30), type: 'infinite', rewardTickets: 1 },
    { id: 'sample-record-3', taskId: 'sample-task-run', title: '慢跑 30 分鐘', majorTaskTitle: '養成運動習慣', indicatorId: 'health', completedAt: utc(2, 18, 45), type: 'weekly', rewardTickets: 2 },
    { id: 'sample-record-4', taskId: 'sample-task-reading', title: '讀 20 頁書', majorTaskTitle: '讀完《時間管理入門》', indicatorId: 'growth', completedAt: utc(2, 21, 5), type: 'daily', rewardTickets: 1 },
    { id: 'sample-record-5', taskId: 'sample-task-buy-book', title: '買書', majorTaskTitle: '讀完《時間管理入門》', indicatorId: 'growth', completedAt: utc(4, 15, 20), type: 'precise', rewardTickets: 1 },
    { id: 'sample-record-6', taskId: 'sample-task-call-family', title: '打電話給家人', majorTaskTitle: '週末放鬆計畫', indicatorId: 'happiness', completedAt: utc(6, 20, 0), type: 'precise', rewardTickets: 1 },
  ];

  const rewardHistory: RewardHistoryRecord[] = [
    {
      id: 'sample-draw-1',
      rarity: 'R',
      prize: { id: 'sample-prize-r1', type: 'text', content: '看一集喜歡的影集' },
      timestamp: utc(1, 21, 30),
      claimed: false,
      odds: { N: 50, R: 25, SR: 15, SSR: 8, UR: 2 },
    },
    {
      id: 'sample-draw-2',
      rarity: 'N',
      prize: { id: 'sample-prize-n1', type: 'text', content: '喝一杯手搖飲' },
      timestamp: utc(3, 19, 0),
      claimed: true,
      claimedAt: utc(3, 19, 30),
      odds: { N: 50, R: 25, SR: 15, SSR: 8, UR: 2 },
    },
  ];

  const focusStart = at(1, 14, 0);
  const plus = (minutes: number) => new Date(focusStart.getTime() + minutes * MINUTE_MS).toISOString();
  const pomodoroHistory: PomodoroRecord[] = [
    {
      id: 'sample-pomodoro-1',
      startTime: plus(0),
      endTime: plus(31),
      totalDuration: 31 * 60,
      focusDuration: 25 * 60,
      flowDuration: 0,
      breakDuration: 5 * 60,
      completedCycles: 1,
      timeline: [
        { type: 'focus_start', time: plus(0) },
        { type: 'await_start', time: plus(25), next: 'break' },
        { type: 'break_start', time: plus(26) },
        { type: 'end', time: plus(31) },
      ],
      tasks: [],
    },
  ];

  // 經過 normalizeData，和讀檔時一樣補齊其他欄位（例如 sortOrder 沒寫到的）
  return normalizeData({
    goals: {
      growth: [{ id: 'sample-goal-growth', title: '每個月讀完一本書', order: 1 }],
      health: [{ id: 'sample-goal-health', title: '每週運動三次', order: 1 }],
      happiness: [{ id: 'sample-goal-happiness', title: '每週留一段自己的時間', order: 1 }],
    },
    majorTasks: [
      { id: 'sample-plan-reading', indicatorId: 'growth', goalId: 'sample-goal-growth', title: '讀完《時間管理入門》', startDate: dateOnly(-7), endDate: dateOnly(21), completed: false, createdAt: utc(7), sortOrder: 0 },
      { id: 'sample-plan-exercise', indicatorId: 'health', goalId: 'sample-goal-health', title: '養成運動習慣', startDate: dateOnly(-14), endDate: dateOnly(30), completed: false, createdAt: utc(14), sortOrder: 1 },
      { id: 'sample-plan-weekend', indicatorId: 'happiness', goalId: 'sample-goal-happiness', title: '週末放鬆計畫', startDate: dateOnly(-6), endDate: dateOnly(8), completed: false, createdAt: utc(6), sortOrder: 2 },
    ],
    subTasks: [
      { id: 'sample-task-reading', majorTaskId: 'sample-plan-reading', indicatorId: 'growth', goalId: 'sample-goal-growth', title: '讀 20 頁書', type: 'daily', startTime: '21:00', endTime: '21:30', noTime: false, completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 1, createdAt: utc(7), completionCount: 2, lastCompletedAt: getLocalISOString(at(1, 21, 10)), sortOrder: 0 },
      { id: 'sample-task-notes', majorTaskId: 'sample-plan-reading', indicatorId: 'growth', goalId: 'sample-goal-growth', title: '寫一頁讀書心得', type: 'precise', startDateTime: `${dateOnly(2)}T20:00`, endDateTime: `${dateOnly(2)}T21:00`, noTime: false, completed: false, isPriority: true, priorityOrder: 1, rewardTickets: 2, createdAt: utc(5), sortOrder: 1 },
      { id: 'sample-task-run', majorTaskId: 'sample-plan-exercise', indicatorId: 'health', goalId: 'sample-goal-health', title: '慢跑 30 分鐘', type: 'weekly', days: [1, 3, 5], startTime: '18:30', endTime: '19:00', noTime: false, completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 2, createdAt: utc(14), completionCount: 1, lastCompletedAt: getLocalISOString(at(2, 18, 45)), sortOrder: 0 },
      { id: 'sample-task-stretch', majorTaskId: 'sample-plan-exercise', indicatorId: 'health', goalId: 'sample-goal-health', title: '伸展 10 分鐘', type: 'infinite', noTime: true, completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 1, createdAt: utc(14), completionCount: 1, lastCompletedAt: getLocalISOString(at(1, 7, 30)), sortOrder: 1 },
      { id: 'sample-task-picnic', majorTaskId: 'sample-plan-weekend', indicatorId: 'happiness', goalId: 'sample-goal-happiness', title: '去公園野餐', type: 'precise', noTime: true, completed: false, isPriority: false, priorityOrder: 0, rewardTickets: 1, createdAt: utc(6), sortOrder: 0 },
    ],
    archivedTasks: [
      { id: 'sample-plan-desk', indicatorId: 'happiness', title: '整理書桌', startDate: dateOnly(-20), endDate: dateOnly(-10), completed: true, completedAt: utc(10, 17, 0), createdAt: utc(20) },
    ],
    archivedSubTasks: [
      { id: 'sample-task-buy-book', majorTaskId: 'sample-plan-reading', indicatorId: 'growth', goalId: 'sample-goal-growth', title: '買書', type: 'precise', noTime: true, completed: true, completedAt: utc(4, 15, 20), isPriority: false, priorityOrder: 0, rewardTickets: 1, createdAt: utc(7) },
      { id: 'sample-task-call-family', majorTaskId: 'sample-plan-weekend', indicatorId: 'happiness', goalId: 'sample-goal-happiness', title: '打電話給家人', type: 'precise', noTime: true, completed: true, completedAt: utc(6, 20, 0), isPriority: false, priorityOrder: 0, rewardTickets: 1, createdAt: utc(6) },
    ],
    rewardFolderPath: '',
    lotteryPrizes: {
      N: [
        { id: 'sample-prize-n1', type: 'text', content: '喝一杯手搖飲' },
        { id: 'sample-prize-n2', type: 'text', content: '滑手機 15 分鐘' },
      ],
      R: [
        { id: 'sample-prize-r1', type: 'text', content: '看一集喜歡的影集' },
        { id: 'sample-prize-r2', type: 'text', content: '吃一份甜點' },
      ],
      SR: [{ id: 'sample-prize-sr1', type: 'text', content: '玩一小時遊戲' }],
      SSR: [{ id: 'sample-prize-ssr1', type: 'text', content: '去看一場電影' }],
      UR: [{ id: 'sample-prize-ur1', type: 'text', content: '買一個想要很久的東西' }],
    },
    lotteryProbability: { N: 50, R: 25, SR: 15, SSR: 8, UR: 2 },
    rewardHistory,
    archivedGoals: [
      { id: 'sample-goal-done', indicatorId: 'health', title: '連續一週早睡', order: 2, completedAt: utc(12, 22, 0) },
    ],
    achievements: [
      { id: 'sample-achievement-1', type: 'total', title: '起步', condition: 5, rewardText: '買一本新書', claimed: false, claimedAt: null, createdAt: utc(14) },
      { id: 'sample-achievement-2', type: 'health', title: '動起來', condition: 10, rewardText: '換一雙新的運動鞋', claimed: false, claimedAt: null, createdAt: utc(14) },
    ],
    notes: [
      {
        id: 'sample-note-1',
        title: '這是範例資料',
        content: '這是「LifeSync 測試版」第一次打開時放的範例內容，全部是編出來的，可以隨意修改、刪除。\n在這裡做的任何事都只存在這支手機的測試版裡。',
        createdAt: utc(3, 10, 0),
        updatedAt: utc(3, 10, 0),
      },
    ],
    rules: [
      { id: 'sample-rule-1', content: '先做最重要的一件事，再看訊息。', createdAt: utc(14) },
      { id: 'sample-rule-2', content: '累了就休息五分鐘，不要硬撐。', createdAt: utc(14) },
    ],
    pomodoroHistory,
    lotteryTickets: 5,
    taskHistory,
  });
}
