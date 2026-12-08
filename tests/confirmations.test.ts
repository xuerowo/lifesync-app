import { describe, it, expect } from 'vitest';
import {
  historyRemovalImpact,
  deleteSubTaskMessage,
  deleteMajorTaskMessage,
  revertCompletionImpact,
  revertCompletionMessage,
  completeMajorTaskMessage,
  deleteGoalMessage,
  deleteAchievementMessage,
  deleteRuleMessage,
  hasUnsavedNoteChanges,
  recordViolationMessage,
  undoViolationMessage,
} from '../src/domain/confirmations.ts';
import type { ConfirmData } from '../src/domain/confirmations.ts';
import type { MajorTask, Note, TaskHistoryRecord } from '../src/types/data.ts';

// 下面的 `as MajorTask[]`、`as TaskHistoryRecord[]`：測試資料只寫確認文字用得到的欄位，
// 省略了計畫的 indicatorId、完成紀錄的 id 和 completedAt（這些函式都不看）
const baseData = (): Required<ConfirmData> => ({
  lotteryTickets: 50,
  majorTasks: [{ id: 'm1', title: '讀書計畫', goalId: 'g1' }] as MajorTask[],
  archivedTasks: [{ id: 'm2', title: '舊計畫', goalId: 'g1' }] as MajorTask[],
  subTasks: [
    { id: 'd1', majorTaskId: 'm1', title: '每天讀書', type: 'daily', completionCount: 3 },
    { id: 'o1', majorTaskId: 'm1', title: '買書', type: 'precise', completed: false },
  ],
  archivedSubTasks: [
    { id: 'a1', majorTaskId: 'm1', title: '報名', type: 'precise', completed: true },
    { id: 'aw', majorTaskId: 'm2', title: '舊的每週', type: 'weekly', completed: true, completionCount: 4 },
  ],
  // 新的在前（和 completeSubTaskData 寫入的順序相同）
  taskHistory: [
    { taskId: 'd1', rewardTickets: 2 },
    { taskId: 'd1', rewardTickets: 2 },
    { taskId: 'd1' }, // 舊紀錄沒有 rewardTickets，當作 1 張
    { taskId: 'a1', rewardTickets: 5 },
    { taskId: 'aw', rewardTickets: 1 },
  ] as TaskHistoryRecord[],
});

describe('historyRemovalImpact：刪除任務會刪掉的紀錄與券數', () => {
  it('依 taskId 加總，舊紀錄沒有 rewardTickets 時算 1 張', () => {
    expect(historyRemovalImpact(baseData().taskHistory, ['d1'])).toEqual({ records: 3, tickets: 5 });
  });
  it('rewardTickets 為 0 的紀錄算 0 張', () => {
    expect(historyRemovalImpact([{ taskId: 'x', rewardTickets: 0 }] as TaskHistoryRecord[], ['x'])).toEqual({ records: 1, tickets: 0 });
  });
});

describe('deleteSubTaskMessage', () => {
  it('寫出任務名稱、紀錄筆數與扣券數', () => {
    const msg = deleteSubTaskMessage(baseData(), 'd1');
    expect(msg).toContain('「每天讀書」');
    expect(msg).toContain('3 筆完成紀錄');
    expect(msg).toContain('扣回 5 張抽卡券');
    expect(msg).toContain('無法復原');
  });
  it('沒有完成紀錄時說明不會扣券', () => {
    const msg = deleteSubTaskMessage(baseData(), 'o1');
    expect(msg).toContain('沒有完成紀錄');
    expect(msg).not.toContain('扣回');
  });
  it('已完成區的任務也找得到', () => {
    expect(deleteSubTaskMessage(baseData(), 'a1')).toContain('「報名」');
  });
  it('持有的券不夠扣時，照實扣並說明扣完會欠幾張', () => {
    const data = { ...baseData(), lotteryTickets: 2 };
    const msg = deleteSubTaskMessage(data, 'd1');
    expect(msg).toContain('並扣回 5 張抽卡券');
    expect(msg).toContain('你目前只有 2 張，扣完會欠 3 張');
  });
});

describe('deleteMajorTaskMessage', () => {
  it('包含進行中與已完成的任務及其紀錄', () => {
    const msg = deleteMajorTaskMessage(baseData(), 'm1');
    expect(msg).toContain('「讀書計畫」');
    expect(msg).toContain('3 個任務');
    expect(msg).toContain('4 筆完成紀錄');
    expect(msg).toContain('扣回 10 張抽卡券');
  });
  it('已完成的計畫也適用', () => {
    const msg = deleteMajorTaskMessage(baseData(), 'm2');
    expect(msg).toContain('「舊計畫」');
    expect(msg).toContain('1 個任務');
    expect(msg).toContain('扣回 1 張抽卡券');
  });
  it('沒有任務的計畫', () => {
    const data = { ...baseData(), majorTasks: [{ id: 'empty', title: '空' }] as MajorTask[] };
    expect(deleteMajorTaskMessage(data, 'empty')).toContain('沒有任務');
  });
});

describe('revertCompletionImpact：與 revertTaskCompletion 的規則一致', () => {
  it('進行中的每日任務：刪最新一筆紀錄、扣那筆的券、次數減 1', () => {
    expect(revertCompletionImpact(baseData(), 'd1')).toMatchObject({
      records: 1,
      tickets: 2,
      movesBackToActive: false,
      countChange: { from: 3, to: 2 },
    });
  });
  it('已歸檔的一次性任務：刪一筆紀錄、扣券、搬回進行中', () => {
    expect(revertCompletionImpact(baseData(), 'a1')).toMatchObject({
      records: 1,
      tickets: 5,
      movesBackToActive: true,
      countChange: null,
    });
  });
  it('已歸檔的每日／每週任務：只搬回進行中，不刪紀錄也不扣券', () => {
    expect(revertCompletionImpact(baseData(), 'aw')).toMatchObject({ records: 0, tickets: 0, movesBackToActive: true });
  });
  it('進行中的一次性任務（例如在已完成計畫裡撤銷過）若還有紀錄，仍會再扣一次', () => {
    const data = { ...baseData(), taskHistory: [{ taskId: 'o1', rewardTickets: 3 }] as TaskHistoryRecord[] };
    expect(revertCompletionImpact(data, 'o1')).toMatchObject({ records: 1, tickets: 3, movesBackToActive: false });
  });
});

describe('revertCompletionMessage', () => {
  it('每日任務：寫出扣券與次數變化', () => {
    const msg = revertCompletionMessage(baseData(), 'd1');
    expect(msg).toContain('「每天讀書」');
    expect(msg).toContain('1 筆完成紀錄');
    expect(msg).toContain('扣回 2 張抽卡券');
    expect(msg).toContain('從 3 次變成 2 次');
  });
  it('已歸檔的每週任務：說明紀錄與券都不變', () => {
    const msg = revertCompletionMessage(baseData(), 'aw');
    expect(msg).toContain('都不會變動');
  });
});

describe('revertCompletionMessage：計畫已完成、舊資料重複的情況', () => {
  it('計畫還在進行中：說會回到進行中', () => {
    const impact = revertCompletionImpact(baseData(), 'a1');
    expect(impact.archivedPlan).toBeNull();
    expect(revertCompletionMessage(baseData(), 'a1')).toContain('這個任務會回到進行中');
  });

  it('計畫已經完成：不說「回到進行中」，改說要先恢復計畫', () => {
    const msg = revertCompletionMessage(baseData(), 'aw');
    expect(revertCompletionImpact(baseData(), 'aw').archivedPlan).toMatchObject({ id: 'm2' });
    expect(msg).toContain('「舊計畫」已經完成');
    expect(msg).toContain('恢復計畫');
    expect(msg).not.toContain('這個任務會回到進行中');
  });

  it('同一個 id 同時在進行中（每日任務）和「已完成」區：只改進行中那份的次數，已完成那份不動', () => {
    const data = baseData();
    data.archivedSubTasks.push({ id: 'd1', majorTaskId: 'm1', title: '每天讀書', type: 'daily', completed: true });
    const impact = revertCompletionImpact(data, 'd1');
    // 已歸檔那份是每日任務 → 和 revertTaskCompletion 一樣不刪紀錄、不扣券
    expect(impact).toMatchObject({ records: 0, tickets: 0, movesBackToActive: false, countChange: { from: 3, to: 2 }, duplicate: true });
    const msg = revertCompletionMessage(data, 'd1');
    expect(msg).toContain('都不會變動');
    expect(msg).toContain('從 3 次變成 2 次');
    expect(msg).toContain('它不會變動');
    expect(msg).not.toContain('回到進行中');
  });

  it('同一個 id 同時在進行中（一次性任務）和「已完成」區：已完成那份搬回去，進行中會有兩份', () => {
    const data = baseData();
    data.subTasks.push({ id: 'a1', majorTaskId: 'm1', title: '報名', type: 'precise', completed: false });
    const impact = revertCompletionImpact(data, 'a1');
    expect(impact).toMatchObject({ records: 1, tickets: 5, movesBackToActive: true, countChange: null, duplicate: true });
    expect(revertCompletionMessage(data, 'a1')).toContain('撤銷後進行中會有兩份');
  });
});

describe('completeMajorTaskMessage', () => {
  it('說明進行中任務會一起歸檔、不刪紀錄不扣券', () => {
    const msg = completeMajorTaskMessage(baseData(), 'm1');
    expect(msg).toContain('「讀書計畫」');
    expect(msg).toContain('2 個任務會跟著計畫一起收起來');
    expect(msg).toContain('不會刪除任何完成紀錄');
    // 「買書」還沒做完：不算進成就；恢復計畫時兩個任務會一起回來
    expect(msg).toContain('其中 1 個一次性任務還沒完成');
    expect(msg).toContain('這 2 個任務會一起回到進行中');
    expect(msg).not.toContain('只會拿回計畫本身');
  });
});

describe('deleteGoalMessage', () => {
  it('提到屬於這個目標的計畫數（含已完成的計畫）', () => {
    const msg = deleteGoalMessage(baseData(), { id: 'g1', title: '考證照' });
    expect(msg).toContain('「考證照」');
    expect(msg).toContain('2 個計畫');
  });
  it('已達成的目標不提計畫', () => {
    const msg = deleteGoalMessage(baseData(), { id: 'g1', title: '考證照' }, { archived: true });
    expect(msg).toContain('已達成的目標');
    expect(msg).not.toContain('個計畫');
  });
});

describe('deleteAchievementMessage', () => {
  it('已領取的成就會提醒領取狀態也會消失', () => {
    expect(deleteAchievementMessage({ title: '百日', claimed: true })).toContain('領取狀態');
    expect(deleteAchievementMessage({ title: '百日', claimed: false })).not.toContain('領取狀態');
  });
  it('沒有名稱時用替代文字', () => {
    expect(deleteAchievementMessage({ title: '  ' })).toContain('未命名成就');
  });
});

describe('deleteRuleMessage', () => {
  it('空白守則不必確認', () => {
    expect(deleteRuleMessage({ content: '   ' })).toBeNull();
    expect(deleteRuleMessage(undefined)).toBeNull();
  });
  it('長內容只顯示前 30 字', () => {
    const msg = deleteRuleMessage({ content: 'あ'.repeat(40) });
    expect(msg).toContain(`「${'あ'.repeat(30)}……」`);
  });
  it('有違反紀錄時說明紀錄會留著、券不退', () => {
    expect(deleteRuleMessage({ content: '不熬夜' }, 2)).toBe(
      '確定要刪除這條準則嗎？\n\n「不熬夜」\n\n它的 2 筆違反紀錄會留著，已經扣掉的抽卡券不會退回。\n刪除後無法復原。',
    );
    expect(deleteRuleMessage({ content: '不熬夜' })).not.toContain('違反紀錄');
  });
});

describe('recordViolationMessage：記一次違反', () => {
  it('券夠扣：說扣掉幾張、可以撤銷', () => {
    expect(recordViolationMessage({ content: '不熬夜' }, 5)).toBe(
      '確定要記一次違反「不熬夜」嗎？\n\n會扣掉 1 張抽卡券。\n記錯了可以在下面的「違反紀錄」撤銷這一筆。',
    );
  });
  it('券不夠或已經欠券：說扣完會欠幾張', () => {
    expect(recordViolationMessage({ content: '不熬夜', penaltyTickets: 3 }, 1)).toContain(
      '會扣掉 3 張抽卡券。\n注意：你目前只有 1 張，扣完會欠 2 張，之後拿到的券會先拿來補欠的。',
    );
    expect(recordViolationMessage({ content: '不熬夜' }, -2)).toContain('注意：你目前已經欠 2 張，扣完會欠 3 張');
    expect(recordViolationMessage({ content: '不熬夜' }, 0)).toContain('注意：你目前沒有抽卡券，扣完會欠 1 張');
  });
  it('設 0 張：說只記紀錄、不扣券', () => {
    const msg = recordViolationMessage({ content: '不熬夜', penaltyTickets: 0 }, 0);
    expect(msg).toContain('只會記下這一筆，不扣抽卡券。');
    expect(msg).not.toContain('欠');
  });
});

describe('undoViolationMessage：撤銷違反紀錄', () => {
  it('說會加回幾張；當時沒扣券時照實說', () => {
    expect(undoViolationMessage({ penaltyTickets: 2 })).toBe('確定要撤銷這筆違反紀錄嗎？\n\n當時扣掉的 2 張抽卡券會加回來。');
    expect(undoViolationMessage({ penaltyTickets: 0 })).toContain('這一筆當時沒有扣抽卡券。');
  });
});

describe('hasUnsavedNoteChanges', () => {
  it('沒改就不算', () => {
    expect(hasUnsavedNoteChanges({ title: 'a', content: 'b' }, { title: 'a', content: 'b' })).toBe(false);
  });
  it('新筆記欄位是 undefined 與空字串視為相同', () => {
    const opened: Partial<Note> = { id: 'n' };
    const edited: Partial<Note> = { id: 'n', title: '', content: '' };
    expect(hasUnsavedNoteChanges(opened, edited)).toBe(false);
  });
  it('改了主題或內容就算', () => {
    expect(hasUnsavedNoteChanges({ title: 'a', content: 'b' }, { title: 'a2', content: 'b' })).toBe(true);
    expect(hasUnsavedNoteChanges({ title: 'a', content: 'b' }, { title: 'a', content: 'b!' })).toBe(true);
  });
});

describe('扣完會欠券：確認文字要直接警告', () => {
  it('撤銷：持有 0 張、要扣 2 張 → 說會欠 2 張', () => {
    const data = { ...baseData(), lotteryTickets: 0 };
    expect(revertCompletionMessage(data, 'd1')).toBe(
      '確定要撤銷「每天讀書」最近一次完成嗎？\n\n' +
        '會刪除 1 筆完成紀錄，並扣回 2 張抽卡券。\n' +
        '注意：你目前沒有抽卡券，扣完會欠 2 張，之後拿到的券會先拿來補欠的。\n' +
        '完成次數會從 3 次變成 2 次。',
    );
  });

  it('刪除任務、刪除計畫：持有不夠或已經欠券時也說清楚', () => {
    expect(deleteSubTaskMessage({ ...baseData(), lotteryTickets: 1 }, 'd1')).toContain(
      '並扣回 5 張抽卡券。\n注意：你目前只有 1 張，扣完會欠 4 張',
    );
    expect(deleteMajorTaskMessage({ ...baseData(), lotteryTickets: -1 }, 'm1')).toContain(
      '並扣回 10 張抽卡券。\n注意：你目前已經欠 1 張，扣完會欠 11 張',
    );
  });

  it('夠扣時不警告', () => {
    const msg = revertCompletionMessage({ ...baseData(), lotteryTickets: 2 }, 'd1');
    expect(msg).toContain('並扣回 2 張抽卡券。');
    expect(msg).not.toContain('欠');
  });
});

describe('舊紀錄的負數或文字發券數', async () => {
  const { completionRewardTickets } = await import('../src/domain/tasks.ts');
  it('讀紀錄時負數當 0、文字數字轉成數字、沒有欄位當 1', () => {
    expect(completionRewardTickets({ rewardTickets: -3 })).toBe(0);
    expect(completionRewardTickets({ rewardTickets: '3' })).toBe(3);
    expect(completionRewardTickets({})).toBe(1);
    expect(completionRewardTickets({ rewardTickets: 'abc' })).toBe(0);
  });
});
