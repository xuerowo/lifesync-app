/**
 * 完成任務、撤銷完成、刪除任務、刪除計畫，以及新同步的「撤銷重複完成的其中一筆」：
 * 會動到完成紀錄、完成次數與抽卡券的操作（純函式）。
 *
 * 規則和改版前寫在 AppDataContext 裡的一模一樣（tests/taskActions.test.ts 拿舊程式逐字對照）。
 * AppDataContext 負責呼叫前的檢查（防連點、今天已完成、優先任務擋住）、產生 id 和時間，
 * 以及「扣了幾張券」的提示；這裡只算資料要變成什麼樣子。
 *
 * 回傳的 changes 要合併進原本的資料（{ ...data, ...changes }）；回傳 null 表示資料不變。
 *
 * 選項（預設都是 true，也就是目前電腦版的規則）：
 * - clampTickets：抽卡券最少扣到 0。新同步啟用後傳 false，券照實扣、可以變成負數
 *   （手機同步設計第 3 節）。
 * - clampCompletionCount：撤銷完成時，完成次數最少到 0。新同步啟用後改成只在畫面上顯示 0
 *   （第 1 階段計畫修訂 A13）。
 */

import { completionRewardTickets, isStoppedTask, priorityAfterCompletion, renumberPriorityTasks, ticketsAfterDeduction } from './tasks.ts';
import { localStampedIsoFromUtcIso } from './dates.ts';
import { deleteHistoryRecords, hasCompletionCount, revertStoppedTaskRecord } from './taskHistory.ts';
import type { TicketClampOptions } from './tasks.ts';
import type { CountClampOptions } from './taskHistory.ts';
import type { ArchivedSubTask, LifeSyncData, SubTask, TaskHistoryRecord } from '../types/data.ts';

/** 這些操作會讀、會改的資料 */
export type TaskActionData = Pick<
  LifeSyncData,
  'majorTasks' | 'archivedTasks' | 'subTasks' | 'archivedSubTasks' | 'taskHistory' | 'lotteryTickets'
>;

/** 會扣券的操作的結果 */
export interface TicketActionResult {
  /** 要合併進資料的欄位 */
  changes: Partial<TaskActionData>;
  /**
   * 這次操作要扣回的張數（刪掉的紀錄記的券加總），畫面用它顯示「扣了幾張」。
   * 不受「最少扣到 0」影響：持有的券不夠時，實際少掉的張數會比這個少。沒有扣券時是 0。
   */
  ticketsDeducted: number;
}

// ---------------------------------------------------------------------------
// 完成
// ---------------------------------------------------------------------------

/** completeTask 需要的內容 */
export interface CompleteTaskInput {
  /**
   * 要完成的任務：呼叫端檢查過的那一份（按下去當時畫面上的資料）。
   * 完成紀錄的名稱、維度、類型、券數，以及要走「重複任務」還是「一次性任務」的規則，都看這一份；
   * 清單裡的任務則用 id 找 data 裡的那一份來改。
   */
  task: SubTask;
  /** 任務所屬計畫的名稱；沒有計畫（或計畫沒有名稱）時記成「獨立任務」 */
  planTitle?: string;
  /** 完成紀錄的 id */
  recordId: string;
  /** 完成的時間（UTC ISO）。完成紀錄和歸檔時間都用它 */
  completedAt: string;
  /** 每日、每週、隨時挑戰任務要記的 lastCompletedAt（「本地時間標 Z」格式，見 domain/dates.ts） */
  lastCompletedAt: string;
  /** 完成紀錄要記的發券數；不給就用任務設定的張數（見 completionRewardTickets） */
  rewardTickets?: number;
}

/** completeTask 的結果 */
export type CompleteTaskChanges = Pick<LifeSyncData, 'subTasks' | 'archivedSubTasks' | 'taskHistory'>;

/**
 * 完成一個任務：在任務歷史最前面加一筆完成紀錄。
 * - 每日、每週、隨時挑戰任務：完成次數加 1、記下 lastCompletedAt，留在進行中（每日、每週保留優先標記）。
 * - 一次性任務：搬到「已結束」區（completed、completedAt），拿掉優先標記並把剩下的優先任務重新編號。
 * 這裡不發券，券由呼叫端發。
 */
export function completeTask(
  data: Pick<LifeSyncData, 'subTasks' | 'archivedSubTasks' | 'taskHistory'>,
  input: CompleteTaskInput,
): CompleteTaskChanges {
  const { task, recordId, completedAt, lastCompletedAt } = input;
  const id = task.id;
  // 每日、每週任務完成後保留優先標記；一次性任務拿掉並重排（規則見 domain/tasks.ts）
  let newSubTasks = priorityAfterCompletion(data.subTasks, id);
  let newArchivedSubTasks: ArchivedSubTask[] = [...data.archivedSubTasks];

  const completionRecord: TaskHistoryRecord = {
    id: recordId,
    taskId: task.id,
    title: task.title,
    majorTaskTitle: input.planTitle || '獨立任務',
    indicatorId: task.indicatorId,
    completedAt,
    type: task.type,
    // 不會是負數：舊資料裡的負數券數若照記，之後撤銷或刪除反而會加券
    rewardTickets: completionRewardTickets(task, { rewardTickets: input.rewardTickets }),
  };

  if (task.type === 'daily' || task.type === 'weekly' || task.type === 'infinite') {
    newSubTasks = newSubTasks.map(t => t.id === id ? { ...t, completionCount: (t.completionCount || 0) + 1, lastCompletedAt } : t);
    return { subTasks: newSubTasks, archivedSubTasks: data.archivedSubTasks, taskHistory: [completionRecord, ...data.taskHistory] };
  }
  const taskToArchive = newSubTasks.find(t => t.id === id);
  newSubTasks = newSubTasks.filter(t => t.id !== id);
  if (taskToArchive) {
    newArchivedSubTasks = [...newArchivedSubTasks, { ...taskToArchive, completed: true, completedAt, isPriority: false, priorityOrder: 0 }];
  }
  return { subTasks: newSubTasks, archivedSubTasks: newArchivedSubTasks, taskHistory: [completionRecord, ...data.taskHistory] };
}

// ---------------------------------------------------------------------------
// 撤銷完成
// ---------------------------------------------------------------------------

/** revertTaskCompletion 的選項 */
export interface RevertCompletionOptions extends TicketClampOptions, CountClampOptions {
  /** 指定要撤銷哪一筆完成紀錄（番茄鐘用）；不給就撤銷這個任務最新的一筆 */
  recordId?: string;
  /** 扣回那筆紀錄記的券（預設 true）；番茄鐘的券要結算才發，撤銷時傳 false */
  deductTickets?: boolean;
}

/**
 * 撤銷任務 id 的一次完成（確認文字的算法在 domain/confirmations.ts 的 revertCompletionImpact，要一致）：
 * - 跟著計畫一起收起來的任務（計畫已完成）：不動。單獨拉回進行中的話，恢復計畫時會漏掉它；要改請先恢復計畫。
 * - 停止的任務（domain/tasks.ts 的 isStoppedTask）沒有「完成」可以撤銷，不動；
 *   只有指定了某一筆紀錄（recordId，番茄鐘）時，刪掉那一筆、完成次數減 1，任務仍維持停止。
 * - 已歸檔的每日／每週任務：不刪紀錄、不扣券。
 * - 其他情況：刪掉這個任務最新的一筆完成紀錄（或指定的 recordId；指定的找不到時不動），扣回那筆紀錄記的券。
 * - 進行中有這個任務、而且是每日／每週／隨時挑戰：完成次數減 1，lastCompletedAt 改成剩下最新那筆紀錄的時間。
 *   否則，已歸檔的任務搬回進行中（completed 改回 false）。
 * 回傳 null 表示資料不變。
 */
export function revertTaskCompletion(
  data: TaskActionData,
  id: string,
  options: RevertCompletionOptions = {},
): TicketActionResult | null {
  const { recordId, deductTickets = true, clampTickets = true, clampCompletionCount = true } = options;
  const targetArchivedTask = data.archivedSubTasks.find(t => t.id === id);
  if (targetArchivedTask?.archivedWithPlanId) return null;
  if (targetArchivedTask && isStoppedTask(targetArchivedTask) && !data.subTasks.some(t => t.id === id)) {
    if (!recordId) return null;
    const reverted = revertStoppedTaskRecord(data, id, recordId, deductTickets, { clampTickets, clampCompletionCount });
    if (!reverted) return null;
    const { ticketsDeducted, ...changes } = reverted;
    return { changes, ticketsDeducted };
  }
  const isRestoringRepetitive = targetArchivedTask && (targetArchivedTask.type === 'daily' || targetArchivedTask.type === 'weekly');
  const historyIndex = isRestoringRepetitive ? -1 : data.taskHistory.findIndex(h => (recordId ? h.id === recordId : h.taskId === id));
  if (recordId && !isRestoringRepetitive && historyIndex === -1) return null;
  const newTaskHistory = [...data.taskHistory];
  let ticketsToRecover = 0;

  if (historyIndex !== -1) {
    ticketsToRecover = completionRewardTickets(newTaskHistory[historyIndex]);
    newTaskHistory.splice(historyIndex, 1);
  }

  const deducting = historyIndex !== -1 && deductTickets;
  const ticketsDeducted = deducting ? ticketsToRecover : 0;
  const newTickets = deducting
    ? ticketsAfterDeduction(data.lotteryTickets, ticketsToRecover, { clampTickets })
    : (data.lotteryTickets || 0);

  const dailyTask = data.subTasks.find(t => t.id === id);
  if (dailyTask && (dailyTask.type === 'daily' || dailyTask.type === 'weekly' || dailyTask.type === 'infinite')) {
    const lowered = (dailyTask.completionCount || 0) - 1;
    const newCount = clampCompletionCount ? Math.max(0, lowered) : lowered;
    const remainingHistory = newTaskHistory.filter(h => h.taskId === id);
    const lastRecord = remainingHistory.length > 0 ? remainingHistory[0] : null;

    return {
      ticketsDeducted,
      changes: {
        lotteryTickets: newTickets,
        taskHistory: newTaskHistory,
        subTasks: data.subTasks.map(t => t.id === id ? {
          ...t,
          completionCount: newCount,
          // completedAt 是真正的 UTC 時間；lastCompletedAt 要用和其他地方一樣的「本地時間標 Z」格式
          lastCompletedAt: lastRecord ? localStampedIsoFromUtcIso(lastRecord.completedAt) : null,
        } : t),
      },
    };
  }

  if (targetArchivedTask) {
    return {
      ticketsDeducted,
      changes: {
        lotteryTickets: newTickets,
        taskHistory: newTaskHistory,
        archivedSubTasks: data.archivedSubTasks.filter(t => t.id !== id),
        subTasks: [...data.subTasks, { ...targetArchivedTask, completed: false }],
      },
    };
  }

  return { ticketsDeducted, changes: { lotteryTickets: newTickets, taskHistory: newTaskHistory } };
}

// ---------------------------------------------------------------------------
// 撤銷重複完成的其中一筆（新同步）
// ---------------------------------------------------------------------------

/**
 * 新同步提示「重複完成」（兩台裝置各完成了一次）時，「撤銷這一筆」的動作
 * （手機同步設計第 5 節「重複完成」）：
 * - 刪掉這一筆完成紀錄 recordId
 * - 扣回它記的券（rewardTickets；新同步啟用時傳 clampTickets: false，券可以變成負數）
 * - 對應任務有完成次數（每日、每週、隨時挑戰）時：完成次數減 1，
 *   lastCompletedAt 改成這個任務剩下最新那筆紀錄的時間（沒有紀錄了就是 null）。
 *   進行中和「已結束」區的任務都算，同一個 id 兩邊都有時只改進行中那一份（和任務歷史的刪除一樣）
 * - 任務本身的狀態不動：已歸檔的一次性任務照樣留在「已結束」區（另一筆紀錄還在）
 *
 * 和其他動作的差別：任務歷史的「刪除紀錄」（Q18）不扣券；revertTaskCompletion 會把已歸檔的一次性任務拉回進行中。
 * 找不到這筆紀錄時回傳 null。
 */
export function revertDuplicateCompletion(
  data: TaskActionData,
  recordId: string,
  options: TicketClampOptions & CountClampOptions = {},
): TicketActionResult | null {
  const record = data.taskHistory.find((h) => h?.id === recordId);
  if (!record) return null;
  const ticketsDeducted = completionRewardTickets(record);
  const { taskHistory, subTasks, archivedSubTasks } = deleteHistoryRecords(data, [recordId], options);

  // 重算 lastCompletedAt：剩下的紀錄裡完成時間最新的那一筆（同步合併後清單順序不一定是新的在前，所以比時間）
  const taskId = record.taskId;
  let latest: TaskHistoryRecord | null = null;
  let latestTime = -Infinity;
  for (const h of taskHistory) {
    if (!taskId || h?.taskId !== taskId) continue;
    const time = h.completedAt ? new Date(h.completedAt).getTime() : NaN;
    if (Number.isFinite(time) && time > latestTime) {
      latest = h;
      latestTime = time;
    }
  }
  const lastCompletedAt = latest ? localStampedIsoFromUtcIso(latest.completedAt) : null;
  const inActive = subTasks.some((t) => t.id === taskId);
  const withLast = <T extends SubTask>(list: T[], isTarget: boolean): T[] =>
    !isTarget
      ? list
      : list.map((t) => (t.id === taskId && hasCompletionCount(t) && t.lastCompletedAt !== lastCompletedAt ? { ...t, lastCompletedAt } : t));

  return {
    ticketsDeducted,
    changes: {
      taskHistory,
      subTasks: withLast(subTasks, inActive),
      archivedSubTasks: withLast(archivedSubTasks, !inActive),
      lotteryTickets: ticketsAfterDeduction(data.lotteryTickets, ticketsDeducted, options),
    },
  };
}

// ---------------------------------------------------------------------------
// 刪除
// ---------------------------------------------------------------------------

/**
 * 刪除任務 id（進行中或已結束的都一樣）：連同它所有的完成紀錄，並扣回那些紀錄記的券。
 * 原本是優先任務的，剩下的優先任務重新編號。確認文字見 domain/confirmations.ts 的 deleteSubTaskMessage。
 */
export function deleteTask(data: TaskActionData, id: string, { clampTickets = true }: TicketClampOptions = {}): TicketActionResult {
  const task = data.subTasks.find(t => t.id === id) || data.archivedSubTasks.find(t => t.id === id);
  const relevantHistory = data.taskHistory.filter(h => h.taskId === id);
  const ticketsToRecover = relevantHistory.reduce((acc, h) => acc + completionRewardTickets(h), 0);

  let newSubTasks = data.subTasks;
  if (task && task.isPriority) {
    newSubTasks = renumberPriorityTasks(data.subTasks, id);
  }
  return {
    ticketsDeducted: ticketsToRecover,
    changes: {
      lotteryTickets: ticketsAfterDeduction(data.lotteryTickets, ticketsToRecover, { clampTickets }),
      subTasks: newSubTasks.filter(t => t.id !== id),
      archivedSubTasks: data.archivedSubTasks.filter(t => t.id !== id),
      taskHistory: data.taskHistory.filter(h => h.taskId !== id),
    },
  };
}

/**
 * 刪除計畫 id（進行中或已完成的都一樣）：連同裡面所有的任務（進行中和已結束的）與它們的完成紀錄，
 * 並扣回那些紀錄記的券；剩下的優先任務重新編號。確認文字見 domain/confirmations.ts 的 deleteMajorTaskMessage。
 */
export function deletePlan(data: TaskActionData, id: string, { clampTickets = true }: TicketClampOptions = {}): TicketActionResult {
  // 寫成可以有 undefined：下面拿紀錄的 taskId（補登的紀錄沒有）來比對，undefined 一定比對不到
  const subTaskIdsToDelete: (string | undefined)[] = [
    ...data.subTasks.filter(s => s.majorTaskId === id).map(s => s.id),
    ...data.archivedSubTasks.filter(s => s.majorTaskId === id).map(s => s.id),
  ];
  const relevantHistory = data.taskHistory.filter(h => subTaskIdsToDelete.includes(h.taskId));
  const ticketsToRecover = relevantHistory.reduce((acc, h) => acc + completionRewardTickets(h), 0);

  return {
    ticketsDeducted: ticketsToRecover,
    changes: {
      majorTasks: data.majorTasks.filter(t => t.id !== id),
      archivedTasks: data.archivedTasks.filter(t => t.id !== id),
      lotteryTickets: ticketsAfterDeduction(data.lotteryTickets, ticketsToRecover, { clampTickets }),
      subTasks: renumberPriorityTasks(data.subTasks.filter(s => s.majorTaskId !== id)),
      archivedSubTasks: data.archivedSubTasks.filter(s => s.majorTaskId !== id),
      taskHistory: data.taskHistory.filter(h => !subTaskIdsToDelete.includes(h.taskId)),
    },
  };
}
