import IpcImage from '../Shared/IpcImage.tsx';
import { useState } from 'react';
import { CheckCircle2, Plus, BarChart3, Edit3, Trash2, ChevronLeft, ChevronRight, RotateCw, Sparkles, History } from 'lucide-react';
import { useAppData } from '../../contexts/useAppData.ts';
import { ITEMS_PER_PAGE } from '../../constants/index.tsx';
import RarityBadge from '../Shared/RarityBadge.tsx';
import { computeLotteryStats } from '../../domain/lotteryStats.ts';
import { clampPage, formatPageRange, getTotalPages } from '../../domain/pagination.ts';
import { lastPathSegment } from '../../shared/galleryNames.ts';
import { formatDisplayDate, formatDisplayTime } from '../../utils/displayFormat.ts';
import type { RewardHistoryRecord } from '../../types/data.ts';
import type { EditingRewardHistory } from '../../types/ui.ts';

// 刪除抽卡紀錄的確認文字：抽卡券不會退回；還沒領取的會從「待領取」一起消失
const deleteRewardRecordsMessage = (records: readonly RewardHistoryRecord[]) => {
  const head = records.length === 1 ? '確定要刪除這筆抽卡紀錄嗎？' : `確定要刪除選取的 ${records.length} 筆抽卡紀錄嗎？`;
  const hasUnclaimed = records.some(r => r && !r.claimed);
  return `${head}\n抽卡券不會退回${hasUnclaimed ? '；還沒領取的獎勵也會一起消失' : ''}。刪除後無法復原。`;
};

interface DrawHistoryProps {
  /** 開啟抽卡紀錄的編輯視窗（補登時傳沒有 id 的新紀錄） */
  setEditingHistory: (history: EditingRewardHistory) => void;
}

/** 抽卡大廳的「抽卡紀錄」：機率統計和每一抽的紀錄 */
const DrawHistory = ({ setEditingHistory }: DrawHistoryProps) => {
  const { data, updateData } = useAppData();
  const [rewardHistoryPageState, setRewardHistoryPage] = useState(1);
  // 刪除紀錄使目前頁碼超過總頁數時，自動顯示最後一頁（在 render 時計算，不在 effect 裡改 state）
  const rewardHistoryTotalPages = getTotalPages(data.rewardHistory.length, ITEMS_PER_PAGE);
  const rewardHistoryPage = clampPage(rewardHistoryPageState, data.rewardHistory.length, ITEMS_PER_PAGE);
  const [selectedHistoryIds, setSelectedHistoryIds] = useState<string[]>([]);
  // 這一頁的抽卡紀錄（電腦版的表格、手機版的卡片共用）
  const pageHistory = data.rewardHistory.slice((rewardHistoryPage - 1) * ITEMS_PER_PAGE, rewardHistoryPage * ITEMS_PER_PAGE);
  const setHistorySelected = (id: string, selected: boolean) => {
    if (selected) setSelectedHistoryIds(prev => [...prev, id]);
    else setSelectedHistoryIds(prev => prev.filter(x => x !== id));
  };
  const setPageSelected = (selected: boolean) => setSelectedHistoryIds(selected ? pageHistory.map(h => h.id) : []);
  const unclaimHistory = (id: string) => {
    if (confirm('要把這個獎勵改回「待領取」嗎？')) updateData(prev => ({ ...prev, rewardHistory: prev.rewardHistory.map(item => item.id === id ? { ...item, claimed: false, claimedAt: null } : item) }));
  };
  const deleteHistory = (h: RewardHistoryRecord) => {
    if (confirm(deleteRewardRecordsMessage([h]))) updateData(prev => ({ ...prev, rewardHistory: prev.rewardHistory.filter(item => item.id !== h.id) }));
  };

  return (
    <div className="space-y-8 max-md:space-y-6 animate-in slide-up">
      <div className="bg-white/60 backdrop-blur-md rounded-[40px] max-md:rounded-3xl p-8 max-md:p-5 border border-white shadow-xl">
        <div className="flex items-center gap-3 mb-8 max-md:mb-5">
          <div className="p-2 bg-sky-100 rounded-xl text-sky-500"><BarChart3 className="w-5 h-5" /></div>
          <h3 className="text-xl font-black text-sky-900">機率統計</h3>
        </div>
        {(() => {
          // 每筆紀錄都存了抽的當下的機率（odds），應有次數和應有比例用它來算，改過機率設定也不會不準
          const stats = computeLotteryStats(data.rewardHistory);
          return (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-4 max-md:gap-3">
                {stats.rarities.map(({ rarity: r, count, actualPercent, expectedCount, expectedPercent, comparison }) => {
                  const isLucky = comparison === 'higher';
                  return (
                    <div key={r} className="relative group bg-white/40 backdrop-blur-md rounded-3xl p-5 max-md:p-4 border border-white/60 shadow-sm transition-all hover:shadow-md hover:-translate-y-2 hover:scale-[1.02]">
                      <div className="flex flex-col items-center gap-3">
                        <RarityBadge rarity={r} size="sm" />
                        <div className="text-center">
                          <p className="text-3xl font-black text-sky-900 leading-none mb-1">{count}</p>
                          <p className="text-[9px] font-black text-sky-300 uppercase tracking-widest">抽到次數</p>
                        </div>
                        <div className="w-full space-y-2 mt-2">
                          <div className="flex justify-between items-end">
                            <span className="text-[10px] font-black text-sky-400">應有次數</span>
                            <span className="text-xs font-black text-sky-600">{expectedPercent === null ? '—' : expectedCount.toFixed(1)}</span>
                          </div>
                          <div className="flex justify-between items-end">
                            <span className="text-[10px] font-black text-sky-400">實際比例</span>
                            <span className={`text-xs font-black ${isLucky ? 'text-emerald-500' : 'text-sky-600'}`}>{actualPercent.toFixed(1)}%</span>
                          </div>
                          <div className="flex justify-between items-center gap-2 text-[9px] font-bold">
                            <span className="text-gray-400">應有比例</span>
                            <span className="shrink-0 text-gray-400">{expectedPercent === null ? '—' : `${expectedPercent.toFixed(1)}%`}</span>
                          </div>
                          {comparison && (
                            <p className={`text-center text-[9px] font-bold ${comparison === 'higher' ? 'text-emerald-500' : comparison === 'lower' ? 'text-amber-500' : 'text-sky-400'}`}>
                              {comparison === 'higher' ? '比預期高' : comparison === 'lower' ? '比預期低' : '和預期一樣'}
                            </p>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              {(stats.assumedCount > 0 || stats.withoutOddsCount > 0) && (
                <div className="mt-6 space-y-1 text-[10px] font-bold text-gray-400 leading-relaxed">
                  {stats.assumedCount > 0 && (
                    <p>其中 {stats.assumedCount} 筆是改版前的舊紀錄或補登的紀錄，沒有記下抽的當下機率，是用改版時（補登的用補登時）的機率設定推算的。</p>
                  )}
                  {stats.withoutOddsCount > 0 && (
                    <p>另有 {stats.withoutOddsCount} 筆沒有抽的當下機率，也無法推算（卡池裡沒有獎品時會這樣），沒有算進應有次數和應有比例。</p>
                  )}
                </div>
              )}
            </>
          );
        })()}
      </div>
      <div className="bg-white/40 backdrop-blur-md rounded-[40px] max-md:rounded-3xl border border-white shadow-xl overflow-hidden flex flex-col">
        <div className="p-8 pb-4 max-md:p-5 max-md:pb-3 flex items-center justify-between max-md:flex-wrap max-md:gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-sky-100 rounded-xl text-sky-500">
              <History className="w-5 h-5" />
            </div>
            <h3 className="text-xl font-black text-sky-900">抽卡紀錄</h3>
          </div>
          <button onClick={() => setEditingHistory({ rarity: 'R', prize: { type: 'text', content: '' }, timestamp: new Date().toISOString(), claimed: true })} className="group relative px-6 py-3 bg-sky-500/5 backdrop-blur-md text-sky-600 text-[11px] font-black rounded-2xl transition-all shadow-sm hover:bg-sky-500/10 hover:!translate-y-[-6px] hover:scale-105 active:scale-95 flex items-center gap-2 border border-sky-500/20 overflow-hidden"><div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/40 to-transparent -translate-x-full group-hover:animate-shine pointer-events-none" /><span className="relative flex items-center gap-2"><Plus className="w-4 h-4 group-hover:rotate-90 transition-transform duration-500" /> 補登抽卡紀錄</span></button>
        </div>
        {selectedHistoryIds.length > 0 && (
          <div className="bg-rose-50/80 p-4 flex justify-between items-center border-b border-rose-100 animate-in slide-down max-md:flex-wrap max-md:gap-2">
            <span className="text-xs font-black text-rose-600 ml-4 max-md:ml-1">已選取 {selectedHistoryIds.length} 筆紀錄</span>
            <div className="flex gap-2 max-md:ml-auto">
              <button onClick={() => setSelectedHistoryIds([])} className="px-4 py-2 text-[10px] font-black text-rose-400 hover:bg-rose-100 rounded-xl transition-colors">取消選取</button>
              <button onClick={() => { if (confirm(deleteRewardRecordsMessage(data.rewardHistory.filter(h => selectedHistoryIds.includes(h.id))))) { updateData(prev => ({ ...prev, rewardHistory: prev.rewardHistory.filter(h => !selectedHistoryIds.includes(h.id)) })); setSelectedHistoryIds([]); } }} className="px-4 py-2 bg-rose-500 hover:bg-rose-600 text-white text-[10px] font-black rounded-xl shadow-sm transition-colors flex items-center gap-2"><Trash2 className="w-3.5 h-3.5" /> 刪除選取的紀錄</button>
            </div>
          </div>
        )}
        {/* 電腦版（768px 以上）：表格；手機寬度：下面的卡片列表 */}
        <div className="hidden md:block overflow-x-auto custom-scrollbar">
          <table className="w-full text-left border-separate border-spacing-y-2 px-8">
            <thead>
              <tr className="text-sky-400">
                <th className="px-4 py-2 w-10">
                  <label className="relative flex items-center justify-center cursor-pointer group">
                    <input type="checkbox" aria-label="選取這一頁的全部紀錄" className="peer sr-only" checked={selectedHistoryIds.length > 0 && selectedHistoryIds.length === pageHistory.length} onChange={(e) => setPageSelected(e.target.checked)} />
                    <div className="w-5 h-5 rounded-lg border-2 border-sky-100 bg-white peer-checked:bg-sky-500 peer-checked:border-sky-500 transition-all duration-200 flex items-center justify-center shadow-sm group-hover:border-sky-300"><CheckCircle2 className="w-3.5 h-3.5 text-white opacity-0 peer-checked:opacity-100 transition-opacity duration-200" /></div>
                  </label>
                </th>
                <th className="px-4 py-2 text-[10px] font-black uppercase tracking-widest">抽到時間</th>
                <th className="px-4 py-2 text-[10px] font-black uppercase tracking-widest">獎勵內容</th>
                <th className="px-4 py-2 text-[10px] font-black uppercase tracking-widest text-center">稀有度</th>
                <th className="px-4 py-2 text-[10px] font-black uppercase tracking-widest">領取時間</th>
                <th className="px-4 py-2 text-[10px] font-black uppercase tracking-widest text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {pageHistory.map(h => (
                <tr key={h.id} className={`group/row transition-all duration-300 ${selectedHistoryIds.includes(h.id) ? 'translate-x-1' : ''}`}>
                  <td className={`px-4 py-4 bg-white/50 backdrop-blur-sm rounded-l-3xl border-y border-l transition-all duration-300 group-hover/row:bg-white group-hover/row:shadow-md ${selectedHistoryIds.includes(h.id) ? 'border-sky-200 bg-sky-50/50' : 'border-white'}`}>
                    <label className="relative flex items-center justify-center cursor-pointer group">
                      <input type="checkbox" aria-label="選取這筆紀錄" className="peer sr-only" checked={selectedHistoryIds.includes(h.id)} onChange={(e) => setHistorySelected(h.id, e.target.checked)} />
                      <div className="w-5 h-5 rounded-lg border-2 border-sky-100 bg-white peer-checked:bg-sky-500 peer-checked:border-sky-500 transition-all duration-200 flex items-center justify-center shadow-sm group-hover:border-sky-300"><CheckCircle2 className="w-3.5 h-3.5 text-white opacity-0 peer-checked:opacity-100 transition-opacity duration-200" /></div>
                    </label>
                  </td>
                  <td className={`px-4 py-4 bg-white/50 backdrop-blur-sm border-y transition-all duration-300 group-hover/row:bg-white group-hover/row:shadow-md ${selectedHistoryIds.includes(h.id) ? 'border-sky-200 bg-sky-50/50' : 'border-white'}`}>
                    <div className="flex flex-col">
                      <span className="text-xs font-black text-sky-800">{formatDisplayDate(h.timestamp)}</span>
                      <span className="text-[10px] font-bold text-sky-400">{formatDisplayTime(h.timestamp)}</span>
                    </div>
                  </td>
                  <td className={`px-4 py-4 bg-white/50 backdrop-blur-sm border-y transition-all duration-300 group-hover/row:bg-white group-hover/row:shadow-md ${selectedHistoryIds.includes(h.id) ? 'border-sky-200 bg-sky-50/50' : 'border-white'}`}>
                    <div className="flex items-center gap-4">
                      {h.prize.type === 'image' ? (
                        <div className="w-14 h-14 rounded-xl bg-black overflow-hidden border border-sky-100 flex-shrink-0 shadow-sm group-hover/row:scale-110 transition-transform duration-500">
                          <IpcImage
                            src={h.prize.content}
                            className="w-full h-full object-cover"
                            tinyPlaceholder="always"
                          />
                        </div>
                      ) : (
                        <div className="w-14 h-14 rounded-xl bg-sky-50 flex items-center justify-center text-sky-400 flex-shrink-0 border border-sky-100 group-hover/row:bg-sky-100 transition-colors">
                          <Sparkles className="w-6 h-6" />
                        </div>
                      )}
                      <p className="text-sm font-bold text-sky-900 line-clamp-2 group-hover/row:text-sky-600 transition-colors max-w-[200px]">
                        {h.prize.type === 'image' ? lastPathSegment(h.prize.content) : h.prize.content}
                      </p>
                    </div>
                  </td>
                  <td className={`px-4 py-4 bg-white/50 backdrop-blur-sm border-y transition-all duration-300 group-hover/row:bg-white group-hover/row:shadow-md ${selectedHistoryIds.includes(h.id) ? 'border-sky-200 bg-sky-50/50' : 'border-white'}`}>
                    <div className="flex flex-col items-center">
                      <RarityBadge rarity={h.rarity} size="sm" />
                    </div>
                  </td>
                  <td className={`px-4 py-4 bg-white/50 backdrop-blur-sm border-y transition-all duration-300 group-hover/row:bg-white group-hover/row:shadow-md ${selectedHistoryIds.includes(h.id) ? 'border-sky-200 bg-sky-50/50' : 'border-white'}`}>
                    {h.claimed ? (
                      <div className="flex flex-col">
                        <div className="flex items-center gap-2">
                          {h.claimedAt ? (
                            <>
                              <span className="text-xs font-black text-emerald-600">{formatDisplayDate(h.claimedAt)}</span>
                              <button
                                onClick={() => unclaimHistory(h.id)}
                                className="p-1 text-sky-300 hover:text-sky-500 hover:bg-sky-50 rounded-lg transition-all"
                                title="改回待領取"
                                aria-label="改回待領取"
                              >
                                <RotateCw className="w-3 h-3" />
                              </button>
                            </>
                          ) : (
                            <div className="flex items-center gap-2">
                              <span className="px-2 py-0.5 bg-emerald-50 text-emerald-500 rounded-full text-[8px] font-black border border-emerald-100/50">已領取</span>
                              <button
                                onClick={() => unclaimHistory(h.id)}
                                className="p-1 text-sky-300 hover:text-sky-500 hover:bg-sky-50 rounded-lg transition-all"
                                title="改回待領取"
                                aria-label="改回待領取"
                              >
                                <RotateCw className="w-3 h-3" />
                              </button>
                            </div>
                          )}
                        </div>
                        {h.claimedAt && (
                          <span className="text-[10px] font-bold text-emerald-400">{formatDisplayTime(h.claimedAt)}</span>
                        )}
                      </div>
                    ) : (
                      <span className="text-[10px] font-bold text-gray-300 italic">待領取</span>
                    )}
                  </td>
                  <td className={`px-4 py-4 bg-white/50 backdrop-blur-sm rounded-r-3xl border-y border-r transition-all duration-300 group-hover/row:bg-white group-hover/row:shadow-md ${selectedHistoryIds.includes(h.id) ? 'border-sky-200 bg-sky-50/50' : 'border-white'}`}>
                    {/* 觸控的平板（768px 以上、沒有滑鼠）：沒辦法「移上去」，按鈕一直顯示 */}
                    <div className="flex items-center justify-end gap-1 opacity-0 group-hover/row:opacity-100 no-hover:opacity-100 no-hover:translate-x-0 transition-all duration-300 translate-x-2 group-hover/row:translate-x-0">
                      <button onClick={() => setEditingHistory(h)} title="編輯" aria-label="編輯" className="p-2 text-sky-300 hover:text-sky-500 hover:bg-sky-50 rounded-xl transition-all"><Edit3 className="w-4 h-4" /></button>
                      <button onClick={() => deleteHistory(h)} title="刪除" aria-label="刪除" className="p-2 text-sky-200 hover:text-red-500 hover:bg-red-50 rounded-xl transition-all"><Trash2 className="w-4 h-4" /></button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {/* 手機寬度：表格太寬（一個字一行），改成一筆一張卡片；按鈕都直接顯示 */}
        <div className="md:hidden px-4 pb-4 space-y-3">
          {pageHistory.length > 0 && (
            <label className="flex items-center gap-3 w-fit px-1 py-1 cursor-pointer">
              <input type="checkbox" className="sr-only" checked={selectedHistoryIds.length > 0 && selectedHistoryIds.length === pageHistory.length} onChange={(e) => setPageSelected(e.target.checked)} />
              <span className={`w-5 h-5 rounded-lg border-2 flex items-center justify-center shadow-sm transition-colors ${selectedHistoryIds.length > 0 && selectedHistoryIds.length === pageHistory.length ? 'bg-sky-500 border-sky-500' : 'bg-white border-sky-200'}`}>
                <CheckCircle2 className="w-3.5 h-3.5 text-white" />
              </span>
              <span className="text-xs font-black text-sky-500">選取這一頁的全部紀錄</span>
            </label>
          )}
          {pageHistory.map(h => {
            const selected = selectedHistoryIds.includes(h.id);
            return (
              <div key={h.id} className={`p-3 rounded-3xl border backdrop-blur-sm transition-colors ${selected ? 'bg-sky-50/80 border-sky-200' : 'bg-white/60 border-white'}`}>
                <div className="flex items-start gap-3">
                  <label className="shrink-0 self-center flex items-center justify-center w-8 h-12 -ml-1 cursor-pointer">
                    <input type="checkbox" aria-label="選取這筆紀錄" className="sr-only" checked={selected} onChange={(e) => setHistorySelected(h.id, e.target.checked)} />
                    <span className={`w-5 h-5 rounded-lg border-2 flex items-center justify-center shadow-sm transition-colors ${selected ? 'bg-sky-500 border-sky-500' : 'bg-white border-sky-200'}`}>
                      <CheckCircle2 className="w-3.5 h-3.5 text-white" />
                    </span>
                  </label>
                  {h.prize.type === 'image' ? (
                    <div className="w-12 h-12 rounded-xl bg-black overflow-hidden border border-sky-100 shrink-0 shadow-sm">
                      <IpcImage src={h.prize.content} className="w-full h-full object-cover" tinyPlaceholder="always" />
                    </div>
                  ) : (
                    <div className="w-12 h-12 rounded-xl bg-sky-50 flex items-center justify-center text-sky-400 shrink-0 border border-sky-100">
                      <Sparkles className="w-5 h-5" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1 space-y-1.5">
                    {/* 圖片獎品顯示檔名，和上面表格的寫法一樣 */}
                    <p className="text-sm font-bold text-sky-900 break-words">{h.prize.type === 'image' ? lastPathSegment(h.prize.content) : h.prize.content}</p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <RarityBadge rarity={h.rarity} size="sm" />
                      <span className="text-xs font-bold text-sky-500">抽到 {formatDisplayDate(h.timestamp)} {formatDisplayTime(h.timestamp)}</span>
                    </div>
                    {h.claimed ? (
                      <p className="text-xs font-bold text-emerald-600">已領取{h.claimedAt ? ` ${formatDisplayDate(h.claimedAt)} ${formatDisplayTime(h.claimedAt)}` : ''}</p>
                    ) : (
                      <p className="text-xs font-bold text-gray-400">待領取</p>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-1 mt-2 pt-2 border-t border-sky-100/80">
                  {h.claimed && (
                    <button onClick={() => unclaimHistory(h.id)} className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-black text-sky-500 active:bg-sky-50 transition-colors">
                      <RotateCw className="w-3.5 h-3.5" /> 改回待領取
                    </button>
                  )}
                  <button onClick={() => setEditingHistory(h)} className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-black text-sky-600 active:bg-sky-50 transition-colors">
                    <Edit3 className="w-3.5 h-3.5" /> 編輯
                  </button>
                  <button onClick={() => deleteHistory(h)} className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-black text-rose-500 active:bg-rose-50 transition-colors">
                    <Trash2 className="w-3.5 h-3.5" /> 刪除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        {data.rewardHistory.length > ITEMS_PER_PAGE && (
          <div className="px-8 py-6 max-md:px-4 max-md:py-4 flex justify-between items-center max-md:flex-col max-md:gap-3 bg-sky-50/30 backdrop-blur-md border-t border-white/60">
            <div className="flex items-center gap-2">
              <div className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
              <span className="text-[10px] font-black text-sky-400 uppercase tracking-widest max-md:tracking-wider">
                {formatPageRange(rewardHistoryPage, data.rewardHistory.length, ITEMS_PER_PAGE)}
              </span>
            </div>
            <div className="flex items-center gap-3">
              <button
                onClick={() => setRewardHistoryPage(Math.max(1, rewardHistoryPage - 1))}
                disabled={rewardHistoryPage === 1}
                title="上一頁"
                aria-label="上一頁"
                className="p-2.5 rounded-2xl bg-white/60 hover:bg-white disabled:opacity-30 text-sky-600 shadow-sm border border-white transition-all hover:-translate-x-1 active:scale-90"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <div className="flex items-center gap-1.5 px-4 py-2 bg-white/40 rounded-2xl border border-white/60 shadow-inner">
                <span className="text-sm font-black text-sky-800">{rewardHistoryPage}</span>
                <span className="text-xs font-bold text-sky-300">/</span>
                <span className="text-xs font-bold text-sky-400">{rewardHistoryTotalPages}</span>
              </div>
              <button
                onClick={() => setRewardHistoryPage(Math.min(rewardHistoryTotalPages, rewardHistoryPage + 1))}
                disabled={rewardHistoryPage >= rewardHistoryTotalPages}
                title="下一頁"
                aria-label="下一頁"
                className="p-2.5 rounded-2xl bg-white/60 hover:bg-white disabled:opacity-30 text-sky-600 shadow-sm border border-white transition-all hover:translate-x-1 active:scale-90"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default DrawHistory;
