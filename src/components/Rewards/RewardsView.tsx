import type { ReactElement } from 'react';
import { motion } from 'framer-motion';
import IpcImage from '../Shared/IpcImage.tsx';
import EditableContent from '../Shared/EditableContent.tsx';
import { Gift, CheckCircle2, Plus, Trash2, Sprout, Heart, Smile, Trophy, RotateCw, Layers } from 'lucide-react';
import { useAppData } from '../../contexts/useAppData.ts';
import RarityBadge from '../Shared/RarityBadge.tsx';
import { deleteAchievementMessage } from '../../domain/confirmations.ts';
import { getPrizeSortName } from '../../domain/lottery.ts';
import CountInput from '../Shared/CountInput.tsx';
import LotteryDraw from './LotteryDraw.tsx';
import PoolConfig from './PoolConfig.tsx';
import DrawHistory from './DrawHistory.tsx';
import ViewSwitch from '../Shared/ViewSwitch.tsx';
import type { HallView } from '../../platform/backStack.ts';
import type { Achievement, AchievementCategory, Rarity, RewardHistoryRecord } from '../../types/data.ts';
import type { EditingRewardHistory, RewardStage, RewardToShow } from '../../types/ui.ts';

/** 成就區的一個類別（總成就、各維度） */
interface AchievementCategoryTab {
  id: AchievementCategory;
  name: string;
  icon: ReactElement;
  /** 圖示底色（Tailwind 漸層） */
  color: string;
}

const HALL_VIEW_TABS: readonly { id: HallView; name: string }[] = [
  { id: 'draw', name: '抽卡' },
  { id: 'config', name: '卡池設定' },
  { id: 'history', name: '抽卡紀錄' },
];

interface RewardsViewProps {
  /** 目前的小分頁：'lottery' 抽卡大廳、'pending' 待領取、'achievements' 成就區 */
  rewardSubTab: string;
  setRewardSubTab: (tab: string) => void;
  /** 抽卡大廳裡的檢視：'draw' 抽卡、'config' 卡池設定、'history' 抽卡紀錄 */
  hallView: HallView;
  setHallView: (view: HallView) => void;
  /** 開啟抽卡紀錄的編輯視窗（補登時傳沒有 id 的新紀錄） */
  setEditingHistory: (history: EditingRewardHistory) => void;
  /** 開啟抽卡結果畫面 */
  setRewardToShow: (reward: RewardToShow) => void;
  setRewardStage: (stage: RewardStage) => void;
  /** 正在掃描資料夾（加入卡池的按鈕顯示「掃描中」） */
  isScanning: boolean;
  setIsScanning: (scanning: boolean) => void;
  /** 圖庫預覽要不要模糊 */
  blurImages: boolean;
  setBlurImages: (blur: boolean) => void;
}

const RewardsView = ({
  rewardSubTab,
  setRewardSubTab,
  hallView,
  setHallView,
  setEditingHistory,
  setRewardToShow,
  setRewardStage,
  isScanning,
  setIsScanning,
  blurImages,
  setBlurImages
}: RewardsViewProps) => {
  const { data, updateData, getIndicatorStats } = useAppData();

  const claimAchievementReward = (achievement: Achievement) => {
    if (achievement.claimed) return;
    const currentCount = getIndicatorStats(achievement.type);
    if (currentCount < achievement.condition) {
      alert(`還沒達成條件：已完成 ${currentCount} 次任務，需要 ${achievement.condition} 次。`);
      return;
    }
    updateData(prev => ({
      ...prev,
      achievements: prev.achievements.map(a => a.id === achievement.id ? { ...a, claimed: true, claimedAt: new Date().toISOString() } : a)
    }));
  };

  return (
    <div className="space-y-6 md:space-y-8 animate-in fade-in">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 mb-4">
        <div className="flex items-center gap-4 md:gap-5">
          <div className="w-12 h-12 md:w-16 md:h-16 rounded-2xl md:rounded-[2rem] bg-white/40 backdrop-blur-2xl border border-white/60 flex items-center justify-center shadow-xl shadow-sky-100/50 text-sky-500 shrink-0">
            <Gift className="w-6 h-6 md:w-8 md:h-8" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-2xl md:text-4xl font-black text-sky-900 tracking-tight">獎勵庫</h2>
            {/* 可以左右捲動的容器會把超出範圍的東西切掉，數字徽章的紅色光暈（陰影）會被切到。
                四邊加內距留出光暈的空間，再用負的外距抵銷，位置和原本（mt-1、pb-1）一樣。
                手機寬度：放不下一行時自動換行、不捲動（捲動時看不出後面還有分頁），也就不會切到光暈 */}
            <nav className="flex gap-4 max-md:gap-x-3 max-md:gap-y-1 max-md:flex-wrap max-md:overflow-visible -mx-4 px-4 -mt-2 pt-3 -mb-4 pb-5 overflow-x-auto no-scrollbar">
              {[
                { id: 'lottery', name: '抽卡大廳' },
                { id: 'pending', name: '待領取', count: data.rewardHistory.filter(h => !h.claimed).length },
                { id: 'achievements', name: '成就區', count: data.achievements.filter(a => {
                  const currentCount = getIndicatorStats(a.type);
                  return currentCount >= a.condition && !a.claimed;
                }).length }
              ].map(tab => (
                <button
                  key={tab.id}
                  onClick={() => setRewardSubTab(tab.id)}
                  className={`text-xs md:text-sm font-black transition-all flex items-center gap-2 group relative py-1 whitespace-nowrap ${rewardSubTab === tab.id ? 'text-sky-700' : 'text-sky-500 hover:text-sky-600'}`}
                >
                  <span className={`relative ${rewardSubTab === tab.id ? 'after:absolute after:-bottom-1 after:left-0 after:w-full after:h-1 after:bg-sky-500 after:rounded-full' : ''}`}>
                    {tab.name}
                  </span>
                  {/* 沒有 count 的分頁（undefined）和原本一樣不顯示數字 */}
                  {(tab.count ?? 0) > 0 && (
                    <motion.span
                      initial={{ scale: 0.5, opacity: 0, x: 10 }}
                      animate={{ scale: 1, opacity: 1, x: 0 }}
                      className="flex items-center justify-center min-w-[16px] h-[16px] md:min-w-[18px] md:h-[18px] px-1 bg-gradient-to-tr from-rose-500 to-rose-400 text-white text-[8px] md:text-[9px] font-black rounded-full shadow-[0_4px_12px_rgba(244,63,94,0.4)] border border-white/20 -ml-1"
                    >
                      {tab.count}
                    </motion.span>
                  )}
                </button>
              ))}
            </nav>
          </div>
        </div>
      </div>

      {rewardSubTab === 'lottery' && (
        <div className="space-y-6 md:space-y-8">
          <ViewSwitch label="抽卡大廳的檢視" views={HALL_VIEW_TABS} value={hallView} onChange={setHallView} />
          {hallView === 'draw' && (
            <LotteryDraw onOpenPoolConfig={() => setHallView('config')} setRewardToShow={setRewardToShow} setRewardStage={setRewardStage} />
          )}
          {hallView === 'config' && (
            <PoolConfig isScanning={isScanning} setIsScanning={setIsScanning} blurImages={blurImages} setBlurImages={setBlurImages} />
          )}
          {hallView === 'history' && <DrawHistory setEditingHistory={setEditingHistory} />}
        </div>
      )}

      {rewardSubTab === 'achievements' && (
        <div className="space-y-10 max-md:space-y-6 animate-in slide-up">
          {([
            { id: 'total', name: '總成就', icon: <Trophy className="w-6 h-6" />, color: 'from-slate-400 to-slate-600' },
            { id: 'growth', name: '成長成就', icon: <Sprout className="w-6 h-6" />, color: 'from-blue-400 to-indigo-400' },
            { id: 'health', name: '健康成就', icon: <Heart className="w-6 h-6" />, color: 'from-cyan-400 to-teal-400' },
            { id: 'happiness', name: '幸福成就', icon: <Smile className="w-6 h-6" />, color: 'from-amber-300 to-orange-400' }
          ] satisfies AchievementCategoryTab[]).map(category => {
            const categoryAchievements = data.achievements
              .filter(a => a.type === category.id)
              .sort((a, b) => {
                if (a.condition !== b.condition) return a.condition - b.condition;
                // 舊資料可能沒有 createdAt：和原本一樣 new Date(undefined) 是無效日期，相減得 NaN（排序當作相同）
                return new Date(a.createdAt as string).getTime() - new Date(b.createdAt as string).getTime();
              });
            const currentCount = getIndicatorStats(category.id);
            
            return (
              <div key={category.id} className="bg-white/40 backdrop-blur-xl rounded-[40px] max-md:rounded-3xl p-8 max-md:p-5 border border-white shadow-xl">
                {/* 手機寬度：標題和「新增成就」放不下一行時，按鈕換到下一行 */}
                <div className="flex justify-between items-center mb-8 max-md:mb-5 max-md:flex-wrap max-md:gap-3">
                  <div className="flex items-center gap-4 max-md:gap-3">
                    <div className={`w-12 h-12 max-md:w-10 max-md:h-10 rounded-2xl bg-gradient-to-br ${category.color} flex items-center justify-center text-white shadow-lg`}>{category.icon}</div>
                    <div>
                      <h3 className="text-2xl font-black text-sky-900">{category.name}</h3>
                      <p className="text-[10px] font-black text-sky-400 uppercase tracking-widest">已完成 {currentCount} 次任務</p>
                    </div>
                  </div>
                  <button onClick={() => {
                    const existingAchievements = data.achievements.filter(a => a.type === category.id);
                    const maxCondition = existingAchievements.length > 0 ? Math.max(...existingAchievements.map(a => a.condition || 0)) : 0;
                    const newAchievement: Achievement = { id: crypto.randomUUID(), type: category.id, title: '', condition: maxCondition + 10, rewardText: '', claimed: false, createdAt: new Date().toISOString() };
                    updateData(prev => ({ ...prev, achievements: [...prev.achievements, newAchievement] }));
                  }} className="group relative px-5 max-md:px-4 py-3 bg-white/40 backdrop-blur-md border border-white/60 text-sky-600 rounded-2xl hover:bg-white/60 hover:-translate-y-1.5 hover:scale-[1.05] active:scale-95 transition-all duration-300 flex items-center gap-2 font-black text-xs shadow-sm overflow-hidden max-md:whitespace-nowrap">
                    <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/30 to-transparent -translate-x-full group-hover:animate-shine pointer-events-none" />
                    <Plus className="w-4 h-4 group-hover:rotate-90 transition-transform duration-500" />
                    <span className="relative">新增成就</span>
                  </button>
                </div>
                
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 max-md:gap-4">
                  {categoryAchievements.map(achievement => {
                    const isAchieved = currentCount >= achievement.condition;
                    const progress = Math.min(100, (currentCount / achievement.condition) * 100);
                    
                    return (
                      // 改了條件次數後卡片會換位置：用 layout 動畫讓它滑過去，看得出移到哪裡
                      // （不用 transition-all，CSS 的位移動畫會和 layout 動畫互相干擾）
                      <motion.div layout="position" transition={{ layout: { duration: 0.35, ease: 'easeInOut' } }} key={achievement.id} data-achievement-card className={`relative group p-6 max-md:p-5 rounded-[32px] max-md:rounded-3xl border-2 transition-[background-color,border-color,opacity,box-shadow] ${achievement.claimed ? 'bg-emerald-50/50 border-emerald-100 opacity-80' : isAchieved ? 'bg-amber-50/50 border-amber-200 shadow-amber-100 shadow-lg' : 'bg-white/60 border-white hover:border-sky-200'}`}>
                        <div className="flex justify-between items-start mb-4">
                          <div className="flex-grow min-w-0">
                            <input
                              className="w-full bg-transparent font-black text-sky-900 outline-none focus:text-sky-500 text-lg mb-1"
                              placeholder="輸入成就名稱"
                              value={achievement.title}
                              onChange={e => updateData(prev => ({ ...prev, achievements: prev.achievements.map(a => a.id === achievement.id ? { ...a, title: e.target.value } : a) }))}
                            />
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-black text-sky-300 uppercase tracking-widest">完成</span>
                              {/* 打字時卡片不跟著重新排序，打完（離開欄位或按 Enter）才存，見 CountInput */}
                              <CountInput
                                className="w-16 bg-sky-50/50 rounded-lg px-2 py-0.5 text-xs font-black text-sky-600 outline-none"
                                ariaLabel="要完成幾次任務"
                                value={achievement.condition}
                                onCommit={(n, input) => {
                                  updateData(prev => ({ ...prev, achievements: prev.achievements.map(a => a.id === achievement.id ? { ...a, condition: n } : a) }));
                                  // 卡片滑到新位置後（動畫約 0.35 秒），捲到看得到它的地方
                                  setTimeout(() => input.closest('[data-achievement-card]')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 400);
                                }}
                              />
                              <span className="text-[10px] font-black text-sky-300 uppercase tracking-widest">次任務</span>
                            </div>
                          </div>
                          <button onClick={() => { if (confirm(deleteAchievementMessage(achievement))) updateData(prev => ({ ...prev, achievements: prev.achievements.filter(a => a.id !== achievement.id) })); }} title="刪除成就" aria-label="刪除成就" className="p-2 text-sky-200 hover:text-red-400 opacity-0 group-hover:opacity-100 no-hover:opacity-100 no-hover:text-sky-300 touch-target transition-all"><Trash2 className="w-4 h-4" /></button>
                        </div>
                        <div className="space-y-4">
                          <div className="flex items-center gap-3">
                            <div className="flex-grow h-2 bg-sky-100 rounded-full overflow-hidden">
                              <div className={`h-full transition-all duration-1000 ${isAchieved ? 'bg-amber-400' : 'bg-sky-400'}`} style={{ width: `${progress}%` }} />
                            </div>
                            <span className="text-[10px] font-black text-sky-400 whitespace-nowrap">{currentCount} / {achievement.condition}</span>
                          </div>
                          <div className="flex flex-col gap-2 pt-2">
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-black text-sky-300 uppercase tracking-widest shrink-0">獎勵：</span>
                              <EditableContent
                                initialValue={achievement.rewardText || ''}
                                onSave={(newVal) => {
                                  updateData(prev => ({
                                    ...prev,
                                    achievements: prev.achievements.map(a => a.id === achievement.id ? { ...a, rewardText: newVal } : a)
                                  }));
                                }}
                                className="flex-grow bg-sky-50/50 rounded-lg px-2 py-1 text-[10px] font-black text-sky-600 outline-none border border-transparent focus:border-sky-200 resize-none overflow-hidden min-h-[24px]"
                                placeholder="輸入獎勵內容"
                              />
                            </div>
                            <div className="flex justify-end">
                            {achievement.claimed ? (
                              <div className="flex items-center gap-3">
                                <div className="flex items-center gap-1 text-emerald-500 font-black text-[10px] uppercase tracking-widest">
                                  <CheckCircle2 className="w-3 h-3" /> 已領取
                                </div>
                                <button
                                  onClick={() => { if (confirm('要把這個成就改回還沒領取嗎？之後可以在成就區再領一次。')) updateData(prev => ({ ...prev, achievements: prev.achievements.map(a => a.id === achievement.id ? { ...a, claimed: false, claimedAt: null } : a) })); }}
                                  className="p-1.5 text-sky-300 hover:text-sky-500 hover:bg-sky-50 rounded-lg transition-all touch-target"
                                  title="改回未領取"
                                  aria-label="改回未領取"
                                >
                                  <RotateCw className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            ) : isAchieved ? (
                              <button onClick={() => claimAchievementReward(achievement)} className="px-4 py-2 bg-amber-400 text-white rounded-xl font-black text-[10px] uppercase tracking-widest hover:bg-amber-500 transition-all shadow-md shadow-amber-200">領取獎勵</button>
                            ) : (
                              <div className="px-4 py-2 bg-slate-100 text-slate-400 rounded-xl font-black text-[10px] uppercase tracking-widest cursor-not-allowed">未達成</div>
                            )}
                            </div>
                          </div>
                        </div>
                      </motion.div>
                    );
                    })}
                  {categoryAchievements.length === 0 && (
                    <div className="col-span-full py-10 text-center border-2 border-dashed border-sky-100 rounded-[32px]">
                      <p className="text-sky-300 font-bold text-sm">按右上角的「新增成就」來新增</p>
                    </div>
                  )}
                </div>
              </div>
              );
            })}
        </div>
      )}

      {rewardSubTab === 'pending' && (
        <div className="space-y-6 animate-in slide-up">
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-8 max-md:gap-4">
            {(() => {
              const pendingRewards = data.rewardHistory.filter(h => !h.claimed);
              if (pendingRewards.length === 0) {
                return (
                  <div className="col-span-full bg-white/20 border-4 border-dashed border-white/60 rounded-[40px] max-md:rounded-3xl p-16 max-md:p-8 max-md:min-h-[280px] flex flex-col items-center justify-center gap-6 min-h-[400px] animate-in fade-in">
                    <div className="w-20 h-20 rounded-3xl bg-white/40 backdrop-blur-xl border border-white/60 flex items-center justify-center shadow-xl shadow-sky-100/50 text-sky-200">
                      <Gift className="w-10 h-10" />
                    </div>
                    <div className="text-center">
                      <p className="font-black text-xs text-sky-400 uppercase tracking-[0.2em] mb-2">沒有待領取的獎勵</p>
                      <p className="text-[10px] text-sky-300 italic">快去抽卡大廳試試手氣吧！</p>
                    </div>
                  </div>
                );
              }

              // 根據內容進行分組
              const grouped = pendingRewards.reduce<Record<string, RewardHistoryRecord[]>>((acc, reward) => {
                const key = reward.prize.type === 'image' ? reward.prize.content : `text:${reward.prize.content}`;
                if (!acc[key]) acc[key] = [];
                acc[key].push(reward);
                return acc;
              }, {});

              // 排序邏輯：稀有度等級 (UR > SSR > SR > R > N) > 名稱
              const sortedGroups = Object.values(grouped).sort((a, b) => {
                const rarityOrder: Record<Rarity, number> = { 'UR': 0, 'SSR': 1, 'SR': 2, 'R': 3, 'N': 4 };
                const rewardA = a[0];
                const rewardB = b[0];
                
                if (rarityOrder[rewardA.rarity] !== rarityOrder[rewardB.rarity]) {
                  return rarityOrder[rewardA.rarity] - rarityOrder[rewardB.rarity];
                }
                
                // 內容不是字串（例如舊資料裡的陣列）時也能安全比較，不會讓頁面當掉
                const nameA = getPrizeSortName(rewardA.prize);
                const nameB = getPrizeSortName(rewardB.prize);
                return nameA.localeCompare(nameB);
              });

              return sortedGroups.map((group) => {
                const reward = group[0];
                const count = group.length;
                
                return (
                  <div key={reward.id} className="relative group">
                    {/* 堆疊陰影效果 */}
                    {count > 1 && (
                      <>
                        <div className="absolute inset-0 translate-x-2 translate-y-2 bg-gray-800/40 rounded-2xl border-2 border-white/10 -z-10" />
                        <div className="absolute inset-0 translate-x-1 translate-y-1 bg-gray-800/60 rounded-2xl border-2 border-white/20 -z-10" />
                      </>
                    )}
                    
                    <div
                      className={`aspect-[2/3] rounded-2xl bg-gray-900 overflow-hidden flex items-center justify-center relative border-4 group/img cursor-pointer transition-all duration-500 hover:shadow-2xl hover:-translate-y-3 hover:scale-[1.05] ${
                        reward.rarity === 'UR' ? 'border-rose-500 shadow-rose-500/30' :
                        reward.rarity === 'SSR' ? 'border-amber-400 shadow-amber-500/30' :
                        reward.rarity === 'SR' ? 'border-purple-400 shadow-purple-500/30' :
                        reward.rarity === 'R' ? 'border-sky-400 shadow-sky-500/30' :
                        'border-slate-400 shadow-slate-500/30'
                      }`}
                      onClick={() => { setRewardToShow({ ...reward, groupIds: group.map(r => r.id), totalInStack: count }); setRewardStage('revealed'); }}
                    >
                      <div className="absolute top-3 left-3 z-20">
                        {/* 整張卡片點了是打開獎勵，標籤不另外跳說明 */}
                        <RarityBadge rarity={reward.rarity} size="xs" hint={false} />
                      </div>
                      
                      {/* 數量標籤 */}
                      {count > 1 && (
                        <div className="absolute bottom-3 right-3 z-20 flex items-center gap-1.5 px-3 py-1.5 bg-gradient-to-tr from-rose-600 to-rose-400 text-white rounded-2xl shadow-[0_8px_20px_-4px_rgba(225,29,72,0.6)] border border-white/30 animate-in zoom-in duration-500 group-hover:scale-110 transition-transform">
                          <Layers className="w-3 h-3" />
                          <span className="text-[11px] font-black tracking-tighter leading-none">×{count}</span>
                        </div>
                      )}

                      {reward.prize.type === 'image' ? (
                        <IpcImage
                          src={reward.prize.content}
                          className="w-full h-full object-cover relative z-10 transition-transform duration-700 group-hover/img:scale-110"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center p-4 bg-slate-800 transition-colors group-hover/img:bg-slate-700">
                          <p className="text-white font-black text-[10px] text-center break-words line-clamp-6 leading-relaxed transition-transform duration-500 group-hover/img:scale-110">"{reward.prize.content}"</p>
                        </div>
                      )}
                    </div>
                  </div>
                );
              });
            })()}
          </div>
        </div>
      )}

    </div>
  );
};

export default RewardsView;