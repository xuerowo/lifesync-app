// 新同步「重複完成」提醒的清單：列出重複的那幾筆完成紀錄（任務、時間、哪台完成的），每筆一個「撤銷這一筆」。
// 只在設定頁的「新同步（測試中）」裡出現（新同步沒開時整個區塊不存在）。
// 撤銷的規則見 src/domain/taskActions.ts 的 revertDuplicateCompletion（手機同步設計第 5 節）。
// 提醒是上一次同步留下的；撤銷到只剩一筆時，這一則就不再顯示（下次同步也不會再提醒）。
import { Undo2 } from 'lucide-react';
import { useAppData } from '../../contexts/useAppData.ts';
import { revertDuplicateCompletion } from '../../domain/taskActions.ts';
import { hasCompletionCount } from '../../domain/taskHistory.ts';
import { confirmRevertDuplicateMessage, duplicateCompletionHeading, formatSyncTime, recordOriginText } from '../../domain/newSyncText.ts';
import type { DesktopSync } from '../../platform/desktopSync.ts';
import type { SyncNotice } from '../../sync/notices.ts';
import type { LifeSyncData, TaskHistoryRecord } from '../../types/data.ts';

export type DuplicateCompletionNotice = Extract<SyncNotice, { kind: 'duplicateCompletion' }>;

interface Props {
  sync: DesktopSync;
  notices: readonly DuplicateCompletionNotice[];
  disabled: boolean;
}

/** 紀錄鍵（'taskHistory:<id>'、'task:<id>'）裡的 id；集合不對時 null */
const idIn = (key: string, collection: string): string | null => (key.startsWith(`${collection}:`) ? key.slice(collection.length + 1) : null);

const timeOf = (record: TaskHistoryRecord): number | null => {
  const ms = record.completedAt ? Date.parse(record.completedAt) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

/** 每則提醒現在還在的紀錄；剩不到兩筆的提醒不列 */
function duplicateGroups(data: Pick<LifeSyncData, 'taskHistory' | 'subTasks' | 'archivedSubTasks'>, notices: readonly DuplicateCompletionNotice[]) {
  const byId = new Map(data.taskHistory.map((h) => [h.id, h]));
  const groups = [];
  for (const notice of notices) {
    const records = notice.records
      .map((key) => idIn(key, 'taskHistory'))
      .map((id) => (id === null ? undefined : byId.get(id)))
      .filter((r): r is TaskHistoryRecord => r !== undefined);
    if (records.length < 2) continue;
    const taskId = idIn(notice.task, 'task');
    const task = data.subTasks.find((t) => t.id === taskId) ?? data.archivedSubTasks.find((t) => t.id === taskId);
    const title = (task?.title || records[0].title || '').trim() || '（未命名任務）';
    groups.push({ notice, records, title, task: task ?? null });
  }
  return groups;
}

const buttonClass =
  'px-3 py-1.5 rounded-2xl bg-white border-2 border-amber-300 text-amber-800 text-xs font-black hover:bg-amber-100 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

const DuplicateCompletionList = ({ sync, notices, disabled }: Props) => {
  const { data, setData, syncClampOptions, setTicketNotification } = useAppData();
  const groups = duplicateGroups(data, notices);
  if (groups.length === 0) return null;

  const handleRevert = (record: TaskHistoryRecord, title: string, countsCompletion: boolean) => {
    const preview = revertDuplicateCompletion(data, record.id, syncClampOptions);
    if (!preview) return;
    const ok = confirm(
      confirmRevertDuplicateMessage({
        title,
        time: timeOf(record),
        origin: sync.recordOrigin(`taskHistory:${record.id}`),
        tickets: preview.ticketsDeducted,
        countsCompletion,
        ticketsAfter: preview.changes.lotteryTickets ?? 0,
      }),
    );
    if (!ok) return;
    setData((prev) => {
      const result = revertDuplicateCompletion(prev, record.id, syncClampOptions);
      return result ? { ...prev, ...result.changes } : prev;
    });
    if (preview.ticketsDeducted > 0) {
      setTicketNotification({ count: preview.ticketsDeducted, type: 'loss', id: crypto.randomUUID() });
    }
  };

  return (
    <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 space-y-4">
      {groups.map(({ notice, records, title, task }) => (
        <div key={`${notice.task}|${notice.date ?? ''}`} className="space-y-2">
          <p className="text-xs md:text-sm font-black text-amber-800">{duplicateCompletionHeading(title, notice.date)}</p>
          {records.map((record) => {
            const origin = recordOriginText(sync.recordOrigin(`taskHistory:${record.id}`));
            return (
              <div key={record.id} className="flex flex-wrap items-center gap-2 p-2 rounded-xl bg-white/80">
                {/* 手機上（768 以下）文字自己一行，「撤銷這一筆」在下一行整排寬 */}
                <span className="flex-1 min-w-[10rem] max-md:basis-full max-md:break-words text-xs md:text-sm font-bold text-amber-900">
                  {title}・{formatSyncTime(timeOf(record))}
                  {origin && `・${origin}`}
                </span>
                <button
                  type="button"
                  onClick={() => handleRevert(record, title, hasCompletionCount(task))}
                  disabled={disabled}
                  className={`${buttonClass} max-md:flex-1`}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Undo2 className="w-3.5 h-3.5" /> 撤銷這一筆
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
};

export default DuplicateCompletionList;
