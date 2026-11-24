// 新同步「重複完成」的「撤銷這一筆」（手機同步設計第 5 節）：
// 刪那一筆、扣回它給的券、完成次數減 1、重算 lastCompletedAt，任務狀態不動；
// 清單只在新同步打開時出現。內容都是編的測試資料。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import SettingsView from '../src/components/Settings/SettingsView.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import { localStampedIsoFromUtcIso } from '../src/domain/dates.ts';
import { confirmRevertDuplicateMessage, duplicateCompletionHeading } from '../src/domain/newSyncText.ts';
import { revertDuplicateCompletion, revertTaskCompletion } from '../src/domain/taskActions.ts';
import type { TaskActionData } from '../src/domain/taskActions.ts';
import type { DesktopSync, DesktopSyncStatus } from '../src/platform/desktopSync.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import { formatHlc } from '../src/sync/hlc.ts';
import { recordCreatedBy } from '../src/sync/notices.ts';
import type { SyncNotice } from '../src/sync/notices.ts';
import type { ArchivedSubTask, LifeSyncData, SubTask, TaskHistoryRecord } from '../src/types/data.ts';

const SYNC_OFF_CLAMPS = { clampTickets: false, clampCompletionCount: false } as const;

const rec = (id: string, taskId: string, completedAt: string, rewardTickets = 1, type: SubTask['type'] = 'daily'): TaskHistoryRecord =>
  ({ id, taskId, title: '讀書', majorTaskTitle: '獨立任務', indicatorId: 'growth', completedAt, type, rewardTickets }) as TaskHistoryRecord;

const task = (patch: Partial<SubTask>): SubTask =>
  ({ id: 't1', title: '讀書', type: 'daily', indicatorId: 'growth', completed: false, completionCount: 0, ...patch }) as SubTask;

const base = (patch: Partial<TaskActionData>): TaskActionData => ({
  majorTasks: [],
  archivedTasks: [],
  subTasks: [],
  archivedSubTasks: [],
  taskHistory: [],
  lotteryTickets: 0,
  ...patch,
});

/** 深度凍結：確認不會改到傳進來的資料 */
const freeze = <T,>(value: T): T => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

describe('revertDuplicateCompletion', () => {
  it('一次性任務（已歸檔）：刪那一筆、扣券，任務照樣留在「已結束」區（revertTaskCompletion 會把它拉回來）', () => {
    const archived = { ...task({ type: 'precise', completed: true, completedAt: '2026-11-10T02:00:00.000Z' }) } as ArchivedSubTask;
    const data = freeze(base({
      archivedSubTasks: [archived],
      taskHistory: [rec('rb', 't1', '2026-11-10T03:00:00.000Z', 2, 'precise'), rec('ra', 't1', '2026-11-10T02:00:00.000Z', 2, 'precise')],
      lotteryTickets: 5,
    }));
    const result = revertDuplicateCompletion(data, 'rb', SYNC_OFF_CLAMPS)!;
    expect(result.ticketsDeducted).toBe(2);
    expect(result.changes.lotteryTickets).toBe(3);
    expect(result.changes.taskHistory!.map((h) => h.id)).toEqual(['ra']);
    expect(result.changes.archivedSubTasks).toEqual([archived]);
    expect(result.changes.subTasks).toEqual([]);
    // 對照：既有的撤銷完成會把已歸檔的一次性任務拉回進行中，所以不能拿來用
    expect(revertTaskCompletion(data, 't1', { recordId: 'rb' })!.changes.subTasks!.map((t) => t.id)).toEqual(['t1']);
  });

  it('每日任務：完成次數減 1，lastCompletedAt 改成剩下最新那筆（清單順序亂的也一樣）', () => {
    const newest = '2026-11-10T09:00:00.000Z';
    const other = '2026-11-10T01:00:00.000Z';
    const data = freeze(base({
      subTasks: [task({ completionCount: 5, lastCompletedAt: localStampedIsoFromUtcIso(newest) }), task({ id: 't2', completionCount: 7 })],
      taskHistory: [rec('ra', 't1', other), rec('r0', 't1', '2026-11-09T01:00:00.000Z'), rec('rb', 't1', newest, 1), rec('x', 't2', '2026-11-11T01:00:00.000Z')],
      lotteryTickets: 4,
    }));

    const dropNewest = revertDuplicateCompletion(data, 'rb', SYNC_OFF_CLAMPS)!;
    expect(dropNewest.changes.taskHistory!.map((h) => h.id)).toEqual(['ra', 'r0', 'x']);
    expect(dropNewest.changes.subTasks![0]).toMatchObject({ completionCount: 4, lastCompletedAt: localStampedIsoFromUtcIso(other) });
    expect(dropNewest.changes.subTasks![1]).toBe(data.subTasks[1]);
    expect(dropNewest.changes.lotteryTickets).toBe(3);

    const dropOlder = revertDuplicateCompletion(data, 'ra', SYNC_OFF_CLAMPS)!;
    expect(dropOlder.changes.subTasks![0]).toMatchObject({ completionCount: 4, lastCompletedAt: localStampedIsoFromUtcIso(newest) });
  });

  it('沒有剩下的紀錄時 lastCompletedAt 變成 null', () => {
    const data = base({ subTasks: [task({ completionCount: 1, lastCompletedAt: '2026-11-10T09:00:00.000Z' })], taskHistory: [rec('ra', 't1', '2026-11-10T01:00:00.000Z')] });
    expect(revertDuplicateCompletion(data, 'ra', SYNC_OFF_CLAMPS)!.changes.subTasks![0]).toMatchObject({ completionCount: 0, lastCompletedAt: null });
  });

  it('已停止（在「已結束」區）的每日任務：次數減 1，任務維持停止', () => {
    const stopped = { ...task({ completionCount: 3 }) } as ArchivedSubTask;
    const data = base({ archivedSubTasks: [stopped], taskHistory: [rec('ra', 't1', '2026-11-10T01:00:00.000Z'), rec('rb', 't1', '2026-11-10T02:00:00.000Z')] });
    const result = revertDuplicateCompletion(data, 'rb', SYNC_OFF_CLAMPS)!;
    expect(result.changes.subTasks).toEqual([]);
    expect(result.changes.archivedSubTasks![0]).toMatchObject({ id: 't1', completionCount: 2, lastCompletedAt: localStampedIsoFromUtcIso('2026-11-10T01:00:00.000Z') });
  });

  it('新同步啟用時券和次數照實扣，可以變成負數；預設最少到 0', () => {
    const data = base({ subTasks: [task({ completionCount: 0 })], taskHistory: [rec('ra', 't1', '2026-11-10T01:00:00.000Z', 3), rec('rb', 't1', '2026-11-10T02:00:00.000Z', 3)], lotteryTickets: 1 });
    const off = revertDuplicateCompletion(data, 'ra', SYNC_OFF_CLAMPS)!;
    expect(off.ticketsDeducted).toBe(3);
    expect(off.changes.lotteryTickets).toBe(-2);
    expect(off.changes.subTasks![0].completionCount).toBe(-1);
    const clamped = revertDuplicateCompletion(data, 'ra')!;
    expect(clamped.ticketsDeducted).toBe(3);
    expect(clamped.changes.lotteryTickets).toBe(0);
    expect(clamped.changes.subTasks![0].completionCount).toBe(0);
  });

  it('找不到這筆紀錄時回傳 null', () => {
    expect(revertDuplicateCompletion(base({ taskHistory: [rec('ra', 't1', '2026-11-10T01:00:00.000Z')] }), 'nope')).toBeNull();
  });
});

describe('哪台完成的（recordCreatedBy）', () => {
  const meta = {
    deviceId: 'aaaaaaaaaaaa',
    retired: ['cccccccccccc'],
    floor: formatHlc({ ms: 1_700_000_000_000, counter: 0, deviceId: 'aaaaaaaaaaaa' }),
    created: {
      'taskHistory:mine': formatHlc({ ms: 1_700_000_000_001, counter: 0, deviceId: 'aaaaaaaaaaaa' }),
      'taskHistory:old': formatHlc({ ms: 1_700_000_000_001, counter: 0, deviceId: 'cccccccccccc' }),
      'taskHistory:theirs': formatHlc({ ms: 1_700_000_000_001, counter: 0, deviceId: 'bbbbbbbbbbbb' }),
      'taskHistory:bad': 'not-a-clock',
    },
  };
  it('看 created；沒有就算轉換那台；換掉的舊代號也算這台；格式壞了不知道', () => {
    expect(recordCreatedBy(meta, 'taskHistory:mine')).toBe('this');
    expect(recordCreatedBy(meta, 'taskHistory:old')).toBe('this');
    expect(recordCreatedBy(meta, 'taskHistory:theirs')).toBe('other');
    expect(recordCreatedBy(meta, 'taskHistory:converted')).toBe('this');
    expect(recordCreatedBy({ ...meta, deviceId: 'dddddddddddd', retired: [] }, 'taskHistory:converted')).toBe('other');
    expect(recordCreatedBy(meta, 'taskHistory:bad')).toBeNull();
  });
});

describe('確認文字', () => {
  it('寫出扣幾張券、次數減 1、是哪台完成的', () => {
    const text = confirmRevertDuplicateMessage({ title: '讀書', time: null, origin: 'other', tickets: 2, countsCompletion: true, ticketsAfter: 3 });
    expect(text).toContain('「讀書」');
    expect(text).toContain('另一台裝置完成的');
    expect(text).toContain('扣回它給的 2 張抽卡券');
    expect(text).toContain('完成次數減 1');
    expect(text).not.toContain('欠');
  });

  it('一次性任務不提完成次數；券不夠時說會欠幾張；沒給券時說不扣', () => {
    const owed = confirmRevertDuplicateMessage({ title: '寄信', time: null, origin: 'this', tickets: 3, countsCompletion: false, ticketsAfter: -2 });
    expect(owed).not.toContain('完成次數');
    expect(owed).toContain('先欠 2 張');
    expect(owed).toContain('這台完成的');
    const free = confirmRevertDuplicateMessage({ title: '寄信', time: null, origin: null, tickets: 0, countsCompletion: false, ticketsAfter: 0 });
    expect(free).toContain('不會扣券');
    expect(free).not.toContain('完成的）');
  });
});

describe('設定頁的重複完成清單', () => {
  const notice: SyncNotice = { kind: 'duplicateCompletion', task: 'task:t1', records: ['taskHistory:ra', 'taskHistory:rb'], date: '2026-11-10' };
  const status = (notices: SyncNotice[]): DesktopSyncStatus => ({
    mode: 'active', unavailableReason: null, syncing: false, lastOutcome: null, lastOutcomeAt: null, lastSuccessAt: null,
    notices, conflict: false, configError: null, deviceId: 'aaaaaaaaaaaa', loadWarning: null, joinBackupPath: null,
  });
  const fakeSync = { recordOrigin: (key: string) => (key === 'taskHistory:ra' ? 'this' : 'other') } as unknown as DesktopSync;
  const dataWith = (history: TaskHistoryRecord[]): LifeSyncData => ({
    ...createDefaultData(),
    subTasks: [task({ title: '晨跑', completionCount: 2 })],
    taskHistory: history,
  });
  const render = (extra: Partial<AppDataContextValue>) =>
    renderToStaticMarkup(
      <AppDataContext.Provider
        value={{
          data: createDefaultData(), setData: () => {}, updateData: () => {}, isSyncing: false, setIsSyncing: () => {},
          setSyncProgress: () => {}, markSecretReentered: () => {}, setTicketNotification: () => {},
          newSync: null, newSyncStatus: null, syncClampOptions: undefined, ...extra,
        } as unknown as AppDataContextValue}
      >
        <SettingsView />
      </AppDataContext.Provider>,
    );
  const both = [rec('ra', 't1', '2026-11-10T01:00:00.000Z'), rec('rb', 't1', '2026-11-10T02:00:00.000Z')];

  it('新同步沒開：沒有這個清單', () => {
    const html = render({ data: dataWith(both) });
    expect(html).not.toContain('撤銷這一筆');
    expect(html).not.toContain('各完成了一次');
  });

  it('新同步打開、有重複完成：列出每一筆（任務、哪台完成的），各有「撤銷這一筆」', () => {
    const html = render({ data: dataWith(both), newSync: fakeSync, newSyncStatus: status([notice]), syncClampOptions: SYNC_OFF_CLAMPS });
    expect(html.split('撤銷這一筆</span>').length - 1).toBe(2);
    expect(duplicateCompletionHeading('晨跑', '2026-11-10')).toContain('「晨跑」在 2026-11-10 被兩台裝置各完成了一次');
    expect(html).toContain('「晨跑」在 2026-11-10 被兩台裝置各完成了一次');
    expect(html).toContain('這台完成的');
    expect(html).toContain('另一台裝置完成的');
    // 一般提醒區不重複同一件事
    expect(html).not.toContain('要注意的事');
  });

  it('撤銷到只剩一筆：這則提醒不再顯示', () => {
    const html = render({ data: dataWith(both.slice(0, 1)), newSync: fakeSync, newSyncStatus: status([notice]), syncClampOptions: SYNC_OFF_CLAMPS });
    expect(html).not.toContain('撤銷這一筆');
    expect(html).not.toContain('各完成了一次');
  });
});
