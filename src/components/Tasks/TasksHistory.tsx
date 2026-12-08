import React, { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { History, Trash2, CheckCircle2, ChevronLeft, ChevronRight, Clock, Layers, Plus, Edit3 } from 'lucide-react';
import { useAppData } from '../../contexts/useAppData.ts';
import { ITEMS_PER_PAGE, INDICATORS } from '../../constants/index.tsx';
import { clampPage, formatPageRange, getTotalPages } from '../../domain/pagination.ts';
import { deleteHistoryRecords } from '../../domain/taskHistory.ts';
import { deleteHistoryRecordsMessage } from '../../domain/confirmations.ts';
import { matchesIndicator } from '../../domain/calendar.ts';
import type { IndicatorFilter } from '../../domain/calendar.ts';
import { formatDisplayDate, formatDisplayTime } from '../../utils/displayFormat.ts';
import type { Dispatch, SetStateAction } from 'react';
import type { TaskType } from '../../types/data.ts';
import type { EditingTaskHistory } from '../../types/ui.ts';

interface TasksHistoryProps {
  setEditingTaskHistory: Dispatch<SetStateAction<EditingTaskHistory | null>>;
  /**
   * 計畫清單上方選的維度。換維度時由 PlansPage 換 key 重新建立這個元件，
   * 頁碼和勾選一起清掉（否則「刪除選取的紀錄」會刪到看不到的那幾筆）
   */
  filterIndicator: IndicatorFilter;
}

/** 紀錄的任務類型（電腦版表格和手機卡片共用；沒有類型的舊紀錄當作一次性任務） */
const taskTypeLabel = (type: TaskType | undefined) =>
  type === 'daily' ? '每日任務' : type === 'weekly' ? '每週任務' : type === 'infinite' ? '隨時挑戰' : '一次性任務';

/** 手機卡片用的勾選框外觀（真正的勾選框是旁邊看不到的 input） */
const CardCheckbox = ({ checked }: { checked: boolean }) => (
  <div className={`w-6 h-6 rounded-lg border-2 flex items-center justify-center shadow-sm transition-colors ${checked ? 'bg-sky-500 border-sky-500' : 'bg-white border-sky-100'}`}>
    <CheckCircle2 className={`w-4 h-4 text-white transition-opacity ${checked ? 'opacity-100' : 'opacity-0'}`} />
  </div>
);

const TasksHistory = ({ setEditingTaskHistory, filterIndicator }: TasksHistoryProps) => {
  // syncClampOptions：新同步啟用時完成次數照實減（可以變成負數，畫面上顯示 0）；平常是 undefined
  const { data, updateData, syncClampOptions } = useAppData();
  const [currentPageState, setCurrentPage] = useState(1);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // 取得所有任務完成紀錄並按時間排序
  const historyTasks = data.taskHistory.filter(h => matchesIndicator(h.indicatorId, filterIndicator)).sort((a, b) =>
    new Date(b.completedAt ?? NaN).getTime() - new Date(a.completedAt ?? NaN).getTime()
  );

  // 刪除紀錄使目前頁碼超過總頁數時，自動顯示最後一頁（在 render 時計算，不在 effect 裡改 state）
  const totalPages = getTotalPages(historyTasks.length, ITEMS_PER_PAGE);
  const currentPage = clampPage(currentPageState, historyTasks.length, ITEMS_PER_PAGE);

  const paginatedTasks = historyTasks.slice(
    (currentPage - 1) * ITEMS_PER_PAGE,
    currentPage * ITEMS_PER_PAGE
  );

  // 刪除紀錄時，對應任務的完成次數跟著減少（Q18，規則見 domain/taskHistory.ts）；確認文字會寫出次數怎麼變
  const handleDelete = (id: string) => {
    if (confirm(deleteHistoryRecordsMessage(data, [id]))) {
      updateData(prev => ({ ...prev, ...deleteHistoryRecords(prev, [id], syncClampOptions) }));
    }
  };

  const handleBulkDelete = () => {
    const ids = [...selectedIds];
    if (confirm(deleteHistoryRecordsMessage(data, ids))) {
      updateData(prev => ({ ...prev, ...deleteHistoryRecords(prev, ids, syncClampOptions) }));
      setSelectedIds([]);
    }
  };

  const allPageSelected = selectedIds.length > 0 && selectedIds.length === paginatedTasks.length;

  const toggleSelectAll = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.checked) {
      setSelectedIds(paginatedTasks.map(t => t.id));
    } else {
      setSelectedIds([]);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds(prev => 
      prev.includes(id) ? prev.filter(i => i !== id) : [...prev, id]
    );
  };

  return (
    <div className="space-y-6 animate-in slide-up">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 px-2">
        <div className="flex items-center gap-5">
          <div className="w-12 h-12 rounded-2xl bg-white/40 backdrop-blur-2xl border border-white/60 flex items-center justify-center shadow-xl shadow-sky-100/50 text-sky-500">
            <History className="w-5 h-5" />
          </div>
          {/* 「任務歷史」已經寫在上面的檢視切換，這裡寫筆數 */}
          <h3 className="text-xl font-black text-sky-900">共 {historyTasks.length} 筆完成紀錄</h3>
        </div>
        <button
          onClick={() => setEditingTaskHistory({ title: '', majorTaskTitle: '手動補登', indicatorId: 'growth', type: 'daily', completedAt: new Date().toISOString() })}
          className="group relative px-6 py-3 bg-sky-500/5 backdrop-blur-md text-sky-600 text-[11px] font-black rounded-2xl transition-all shadow-sm hover:bg-sky-500/10 hover:!translate-y-[-6px] hover:scale-105 active:scale-95 flex items-center gap-2 border border-sky-500/20 overflow-hidden"
        >
          <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/40 to-transparent -translate-x-full group-hover:animate-shine pointer-events-none" />
          <span className="relative flex items-center gap-2">
            <Plus className="w-4 h-4 group-hover:rotate-90 transition-transform duration-500" />
            手動補登紀錄
          </span>
        </button>
      </div>

      <div className="bg-white/40 backdrop-blur-md rounded-[40px] border border-white shadow-xl overflow-hidden flex flex-col">
        {selectedIds.length > 0 && (
          <div className="bg-rose-50/80 p-4 flex justify-between items-center border-b border-rose-100 animate-in slide-down max-md:flex-wrap max-md:gap-2 max-md:px-3">
            <span className="text-xs font-black text-rose-600 ml-8 max-md:ml-2">已選取 {selectedIds.length} 筆紀錄</span>
            <div className="flex gap-2 mr-4 max-md:mr-0 max-md:ml-auto">
              <button onClick={() => setSelectedIds([])} className="px-4 py-2 text-[10px] font-black text-rose-400 hover:bg-rose-100 rounded-xl transition-colors">取消選取</button>
              <button onClick={handleBulkDelete} className="px-4 py-2 bg-rose-500 hover:bg-rose-600 text-white text-[10px] font-black rounded-xl shadow-sm transition-colors flex items-center gap-2"><Trash2 className="w-3.5 h-3.5" /> 刪除選取的紀錄</button>
            </div>
          </div>
        )}

        {/* 電腦版（寬度 768px 以上）：表格 */}
        <div className="overflow-x-auto custom-scrollbar hidden md:block">
          <table className="w-full text-left border-separate border-spacing-y-2 px-8">
            <thead>
              <tr className="text-sky-400">
                <th className="px-4 py-2 w-10">
                  <label className="relative flex items-center justify-center cursor-pointer group">
                    <input 
                      type="checkbox" 
                      className="peer sr-only" 
                      checked={allPageSelected} 
                      onChange={toggleSelectAll} 
                      aria-label="選取這一頁的全部紀錄"
                    />
                    <div className="w-5 h-5 rounded-lg border-2 border-sky-100 bg-white peer-checked:bg-sky-500 peer-checked:border-sky-500 transition-all duration-200 flex items-center justify-center shadow-sm group-hover:border-sky-300">
                      <CheckCircle2 className="w-3.5 h-3.5 text-white opacity-0 peer-checked:opacity-100 transition-opacity duration-200" />
                    </div>
                  </label>
                </th>
                <th className="px-4 py-2 text-[10px] font-black uppercase tracking-widest">完成時間</th>
                <th className="px-4 py-2 text-[10px] font-black uppercase tracking-widest">任務與計畫</th>
                <th className="px-4 py-2 text-[10px] font-black uppercase tracking-widest text-center">維度</th>
                <th className="px-4 py-2 text-[10px] font-black uppercase tracking-widest text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              <AnimatePresence mode="popLayout">
                {paginatedTasks.map((task) => {
                  const ind = INDICATORS.find(i => i.id === task.indicatorId);
                  const isSelected = selectedIds.includes(task.id);
                  return (
                    <motion.tr
                      key={task.id}
                      layout
                      initial={{ opacity: 0, x: -20 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, scale: 0.95 }}
                      className={`group/row transition-all duration-300 ${isSelected ? 'translate-x-1' : ''}`}
                    >
                      <td className={`px-4 py-4 bg-white/50 backdrop-blur-sm rounded-l-3xl border-y border-l transition-all duration-300 group-hover/row:bg-white group-hover/row:shadow-md ${isSelected ? 'border-sky-200 bg-sky-50/50' : 'border-white'}`}>
                        <label className="relative flex items-center justify-center cursor-pointer group">
                          <input 
                            type="checkbox" 
                            className="peer sr-only" 
                            checked={isSelected} 
                            onChange={() => toggleSelect(task.id)} 
                          />
                          <div className="w-5 h-5 rounded-lg border-2 border-sky-100 bg-white peer-checked:bg-sky-500 peer-checked:border-sky-500 transition-all duration-200 flex items-center justify-center shadow-sm group-hover:border-sky-300">
                            <CheckCircle2 className="w-3.5 h-3.5 text-white opacity-0 peer-checked:opacity-100 transition-opacity duration-200" />
                          </div>
                        </label>
                      </td>
                      <td className={`px-4 py-4 bg-white/50 backdrop-blur-sm border-y transition-all duration-300 group-hover/row:bg-white group-hover/row:shadow-md ${isSelected ? 'border-sky-200 bg-sky-50/50' : 'border-white'}`}>
                        <div className="flex flex-col">
                          <span className="text-xs font-black text-sky-800">{formatDisplayDate(task.completedAt || task.createdAt)}</span>
                          <span className="text-[10px] font-bold text-sky-500">{formatDisplayTime(task.completedAt || task.createdAt)}</span>
                        </div>
                      </td>
                      <td className={`px-4 py-4 bg-white/50 backdrop-blur-sm border-y transition-all duration-300 group-hover/row:bg-white group-hover/row:shadow-md ${isSelected ? 'border-sky-200 bg-sky-50/50' : 'border-white'}`}>
                        <div className="flex items-center gap-4">
                          <div className="w-12 h-12 rounded-xl bg-emerald-50 flex items-center justify-center text-emerald-500 flex-shrink-0 border border-emerald-100 group-hover/row:bg-emerald-100 transition-colors">
                            <CheckCircle2 className="w-5 h-5" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-black text-sky-900 line-clamp-1 group-hover/row:text-sky-600 transition-colors">{task.title}</p>
                            <div className="flex items-center gap-3 mt-0.5">
                              <div className="flex items-center gap-1">
                                <Clock className="w-3 h-3 text-sky-400" />
                                <span className="text-[9px] font-black text-sky-600 uppercase tracking-tighter">
                                  {taskTypeLabel(task.type)}
                                </span>
                              </div>
                              <div className="flex items-center gap-1.5 px-2 py-0.5 bg-sky-500/5 rounded-md border border-sky-500/10">
                                <span className="text-[8px] font-black text-sky-400 uppercase tracking-widest">計畫：</span>
                                <span className="text-[9px] font-bold text-sky-700 truncate max-w-[120px]">{task.majorTaskTitle}</span>
                              </div>
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className={`px-4 py-4 bg-white/50 backdrop-blur-sm border-y transition-all duration-300 group-hover/row:bg-white group-hover/row:shadow-md ${isSelected ? 'border-sky-200 bg-sky-50/50' : 'border-white'}`}>
                        <div className="flex flex-col items-center gap-1">
                          <div className={`w-8 h-8 rounded-xl bg-gradient-to-br ${ind?.color} flex items-center justify-center text-white shadow-sm scale-75`}>
                            {ind?.icon}
                          </div>
                          <span className="text-[8px] font-black text-sky-600 uppercase tracking-widest">{ind?.name}</span>
                        </div>
                      </td>
                      <td className={`px-4 py-4 bg-white/50 backdrop-blur-sm rounded-r-3xl border-y border-r transition-all duration-300 group-hover/row:bg-white group-hover/row:shadow-md ${isSelected ? 'border-sky-200 bg-sky-50/50' : 'border-white'}`}>
                        {/* 沒有滑鼠（觸控平板）時一直顯示 */}
                        <div className="flex items-center justify-end gap-1 opacity-0 group-hover/row:opacity-100 transition-all duration-300 translate-x-2 group-hover/row:translate-x-0 no-hover:opacity-100 no-hover:translate-x-0">
                          <button
                            onClick={() => setEditingTaskHistory(task)}
                            className="p-2 text-sky-300 hover:text-sky-500 hover:bg-sky-50 rounded-xl transition-all"
                            title="編輯紀錄"
                            aria-label="編輯紀錄"
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => handleDelete(task.id)}
                            className="p-2 text-sky-200 hover:text-red-500 hover:bg-red-50 rounded-xl transition-all"
                            title="刪除紀錄"
                            aria-label="刪除紀錄"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </motion.tr>
                  );
                })}
              </AnimatePresence>
            </tbody>
          </table>
        </div>

        {/* 手機（寬度小於 768px）：表格放不下，改成一筆一張卡片，編輯、刪除按鈕一直看得到 */}
        {paginatedTasks.length > 0 && (
          <div className="md:hidden p-3 space-y-2">
            <label className="flex items-center gap-3 w-fit px-3 py-1 cursor-pointer">
              <input type="checkbox" className="sr-only" checked={allPageSelected} onChange={toggleSelectAll} />
              <CardCheckbox checked={allPageSelected} />
              <span className="text-xs font-black text-sky-500">選取這一頁全部</span>
            </label>
            {paginatedTasks.map((task) => {
              const ind = INDICATORS.find(i => i.id === task.indicatorId);
              const isSelected = selectedIds.includes(task.id);
              const when = task.completedAt || task.createdAt;
              return (
                <div
                  key={task.id}
                  className={`flex items-start gap-3 p-3 rounded-3xl border transition-colors ${isSelected ? 'bg-sky-50/80 border-sky-200' : 'bg-white/50 border-white'}`}
                >
                  <label className="relative shrink-0 mt-0.5 cursor-pointer touch-target">
                    <input type="checkbox" className="sr-only" checked={isSelected} onChange={() => toggleSelect(task.id)} aria-label="選取這筆紀錄" />
                    <CardCheckbox checked={isSelected} />
                  </label>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-black text-sky-900 break-words line-clamp-2">{task.title}</p>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="text-xs font-black text-sky-800 whitespace-nowrap">
                        {formatDisplayDate(when)} <span className="font-bold text-sky-500">{formatDisplayTime(when)}</span>
                      </span>
                      <span className="flex items-center gap-1 text-xs font-black text-sky-600 whitespace-nowrap">
                        <Clock className="w-3 h-3 text-sky-400" />
                        {taskTypeLabel(task.type)}
                      </span>
                      {ind && (
                        <span className="flex items-center gap-1 text-xs font-black text-sky-600 whitespace-nowrap">
                          <span className={`w-5 h-5 rounded-md bg-gradient-to-br ${ind.color} flex items-center justify-center text-white [&>svg]:w-3 [&>svg]:h-3`}>
                            {ind.icon}
                          </span>
                          {ind.name}
                        </span>
                      )}
                    </div>
                    {task.majorTaskTitle && (
                      <p className="mt-1 text-xs font-bold text-sky-700 truncate">
                        <span className="font-black text-sky-400">計畫：</span>{task.majorTaskTitle}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 -mr-1 -mt-1">
                    <button
                      onClick={() => setEditingTaskHistory(task)}
                      className="p-2 text-sky-400 active:text-sky-600 active:bg-sky-50 rounded-xl transition-colors touch-target"
                      title="編輯紀錄"
                      aria-label="編輯紀錄"
                    >
                      <Edit3 className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => handleDelete(task.id)}
                      className="p-2 text-sky-400 active:text-red-500 active:bg-red-50 rounded-xl transition-colors touch-target"
                      title="刪除紀錄"
                      aria-label="刪除紀錄"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {historyTasks.length > ITEMS_PER_PAGE && (
          <div className="px-8 py-6 flex justify-between items-center bg-sky-50/30 backdrop-blur-md border-t border-white/60 max-md:flex-col max-md:gap-3 max-md:px-4 max-md:py-4">
            <div className="flex items-center gap-2">
              <div className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
              <span className="text-[10px] font-black text-sky-600 uppercase tracking-widest">
                {formatPageRange(currentPage, historyTasks.length, ITEMS_PER_PAGE)}
              </span>
            </div>
            <div className="flex items-center gap-3">
              <button 
                onClick={() => setCurrentPage(Math.max(1, currentPage - 1))} 
                disabled={currentPage === 1} 
                title="上一頁"
                aria-label="上一頁"
                className="p-2.5 rounded-2xl bg-white/60 hover:bg-white disabled:opacity-30 text-sky-600 shadow-sm border border-white transition-all hover:-translate-x-1 active:scale-90"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <div className="flex items-center gap-1.5 px-4 py-2 bg-white/40 rounded-2xl border border-white/60 shadow-inner">
                <span className="text-sm font-black text-sky-800">{currentPage}</span>
                <span className="text-xs font-bold text-sky-300">/</span>
                <span className="text-xs font-bold text-sky-400">{totalPages}</span>
              </div>
              <button 
                onClick={() => setCurrentPage(Math.min(totalPages, currentPage + 1))} 
                disabled={currentPage >= totalPages} 
                title="下一頁"
                aria-label="下一頁"
                className="p-2.5 rounded-2xl bg-white/60 hover:bg-white disabled:opacity-30 text-sky-600 shadow-sm border border-white transition-all hover:translate-x-1 active:scale-90"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {historyTasks.length === 0 && (
          <div className="py-20 text-center bg-white/20 rounded-[40px] border-4 border-dashed border-white/60">
            <Layers className="w-16 h-16 text-sky-100 mx-auto mb-6" />
            <p className="text-sky-300 font-black text-xl">尚無任務歷史紀錄</p>
            <p className="text-sky-200 font-bold text-sm mt-2">完成計畫中的任務後，紀錄會出現在這裡</p>
          </div>
        )}
      </div>
    </div>
  );
};

export default TasksHistory;