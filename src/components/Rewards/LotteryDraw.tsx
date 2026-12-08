import { Tag, Sparkles } from 'lucide-react';
import { useAppData } from '../../contexts/useAppData.ts';
import { useLottery } from '../../hooks/useLottery.ts';
import { OWED_TICKETS_NOTE, owedTicketsText } from '../../domain/newSyncText.ts';
import { effectiveOdds, emptyPoolFallbacks, hasAnyUsablePrize } from '../../domain/lottery.ts';
import { toNonNegativeInt } from '../../domain/inputs.ts';
import type { RewardHistoryRecord } from '../../types/data.ts';
import type { RewardStage, RewardToShow } from '../../types/ui.ts';

interface LotteryDrawProps {
  /** 切到抽卡大廳的「卡池設定」（卡池空了的提醒裡的按鈕） */
  onOpenPoolConfig: () => void;
  /** 開啟抽卡結果畫面 */
  setRewardToShow: (reward: RewardToShow) => void;
  setRewardStage: (stage: RewardStage) => void;
}

/** 抽卡大廳的「抽卡」：持有抽卡券、單抽、十連抽 */
const LotteryDraw = ({ onOpenPoolConfig, setRewardToShow, setRewardStage }: LotteryDrawProps) => {
  const { data, updateData, consumeLotteryTickets, newSync } = useAppData();
  // 新同步打開（沙盒限定）時券可能是負數（兩台同時用了券等）：顯示「欠 N 張」，不顯示可以改的數字。平常是 null
  const owedTickets = newSync ? owedTicketsText(data.lotteryTickets) : null;
  const { performLottery } = useLottery();

  const handleDraw = (count: number) => {
    const cost = count === 10 ? 9 : count;
    // 與 consumeLotteryTickets 相同的判斷，先確認券夠不夠
    if (data.lotteryTickets < cost) {
      alert('抽卡券不足！');
      return;
    }

    // 這次抽卡各稀有度實際的機率（和 performLottery 用同一份卡池與機率設定），每筆紀錄都記下來，
    // 之後改機率設定，機率統計仍然拿這一抽當時的機率來比。卡池全空時是 null，這時也抽不到東西
    const odds = effectiveOdds(data.lotteryPrizes, data.lotteryProbability);

    // 先抽、確認抽得到，再扣券
    const results: RewardHistoryRecord[] = [];
    for (let i = 0; i < count; i++) {
      const result = performLottery();
      if (result) {
        results.push({
          id: crypto.randomUUID(),
          ...result,
          timestamp: new Date().toISOString(),
          claimed: false,
          ...(odds ? { odds: { ...odds } } : {})
        });
      }
    }

    if (results.length === 0) {
      alert('卡池裡還沒有可以抽的獎品，請先到「卡池設定」新增獎品。');
      return;
    }

    // 十連抽若只抽到部分，只扣實際抽到的張數（全部抽到時仍是 9 張）
    const actualCost = Math.min(cost, results.length);
    if (!consumeLotteryTickets(actualCost)) {
      alert('抽卡券不足！');
      return;
    }

    updateData(prev => ({ ...prev, rewardHistory: [...results, ...prev.rewardHistory] }));
    if (count === 1) {
      setRewardToShow(results[0]);
      setRewardStage('pack');
    } else {
      // 觸發十連抽專屬動畫狀態
      setRewardToShow({ results, isMulti: true });
      setRewardStage('multi-pack');
    }
  };

  return (
    <div className="space-y-6 md:space-y-8 animate-in slide-up">
      <div className="bg-white/40 backdrop-blur-xl rounded-3xl md:rounded-[40px] p-6 md:p-12 border border-white shadow-xl text-center relative overflow-hidden">
        <div className="absolute top-0 left-0 w-full h-full bg-gradient-to-br from-sky-400/10 to-purple-400/10 pointer-events-none" />
        
        <div className="relative z-10 flex flex-col items-center">
          <div className="mb-6 md:mb-8">
            <div className="inline-flex items-center gap-3 px-4 py-2 md:px-6 md:py-3 bg-white/60 backdrop-blur-md rounded-full border border-white/60 shadow-sm mb-4 md:mb-6">
              <Tag className="w-4 h-4 md:w-5 md:h-5 text-amber-500 fill-current" />
              <div className="flex items-center gap-1">
                <span className="text-sm md:text-lg font-black text-sky-900">持有抽卡券：</span>
                {owedTickets ? (
                  <span className="text-xl md:text-2xl font-black text-rose-500 px-2" title={OWED_TICKETS_NOTE}>{owedTickets}</span>
                ) : (<>
                <input
                  type="number"
                  min="0"
                  value={data.lotteryTickets || 0}
                  onChange={(e) => updateData(prev => ({ ...prev, lotteryTickets: toNonNegativeInt(e.target.value) }))}
                  style={{ width: `${(data.lotteryTickets || 0).toString().length + 1.5}ch`, minWidth: '3ch' }}
                  className="bg-sky-50/50 hover:bg-white focus:bg-white text-amber-500 text-xl md:text-2xl font-black px-2 rounded-xl outline-none border-2 border-transparent focus:border-amber-300 transition-all text-center [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  title="點一下可以修改張數"
                  aria-label="持有抽卡券張數"
                />
                <span className="text-sm md:text-lg font-black text-sky-900">張</span>
                </>)}
              </div>
            </div>
            {/* 手指點按時沒有「滑鼠移上去的說明」，欠券的原因直接寫在下面 */}
            {owedTickets && (
              <p className="hidden no-hover:block -mt-2 mb-4 max-w-xs mx-auto text-xs font-bold text-rose-500 leading-relaxed">{OWED_TICKETS_NOTE}</p>
            )}
            <h3 className="text-3xl md:text-4xl font-black text-sky-900 tracking-tight mb-1 md:mb-2">幸運抽卡</h3>
            <p className="text-xs md:text-sm text-sky-500 font-bold">消耗抽卡券，抽一個隨機獎勵</p>
            {(() => {
              // 卡池空了才提醒：抽中空的稀有度時會改給別的稀有度（見 src/domain/lottery.ts 的 emptyPoolFallbacks），平常什麼都不顯示
              if (!hasAnyUsablePrize(data.lotteryPrizes)) {
                return (
                  <div className="mt-4 px-4 py-3 rounded-2xl bg-amber-50/80 border border-amber-200 text-xs md:text-sm font-bold text-amber-700 flex flex-col items-center gap-2">
                    <p>卡池裡還沒有可以抽的獎品，請先到「卡池設定」新增獎品。</p>
                    <button type="button" onClick={onOpenPoolConfig} className="px-4 py-2 max-md:min-h-[44px] rounded-xl bg-amber-400 hover:bg-amber-500 text-white font-black transition-colors shadow-sm">打開卡池設定</button>
                  </div>
                );
              }
              const empties = emptyPoolFallbacks(data.lotteryPrizes, data.lotteryProbability);
              if (empties.length === 0) return null;
              return (
                <div className="mt-4 px-4 py-2 rounded-2xl bg-amber-50/80 border border-amber-200 text-xs md:text-sm font-bold text-amber-700 space-y-1">
                  {empties.map(({ rarity, fallback }) => (
                    <p key={rarity}>{rarity} 卡池裡沒有可以抽的獎品，抽中 {rarity} 時會改給 {fallback} 的獎品。</p>
                  ))}
                  <p className="text-[10px] md:text-xs text-amber-600">到「卡池設定」新增獎品就不會這樣。</p>
                </div>
              );
            })()}
          </div>

          {/* 手機寬度（小於 640px）：兩個按鈕左右並排、高度照內容，不再各佔一整個螢幕高；sm: 以上不變 */}
          <div className="flex gap-3 sm:gap-4 md:gap-6 w-full max-w-2xl justify-center">
            <button
              onClick={() => handleDraw(1)}
              disabled={(data.lotteryTickets || 0) < 1}
              className="group relative flex-1 sm:w-64 sm:h-80 bg-white/60 hover:bg-white rounded-3xl sm:rounded-[32px] border-2 border-white shadow-xl transition-all hover:-translate-y-2 hover:shadow-2xl flex flex-col items-center justify-center gap-3 sm:gap-4 md:gap-6 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:translate-y-0 disabled:hover:shadow-xl p-6 max-md:px-3 max-md:py-5"
            >
              <div className="w-14 h-14 sm:w-16 sm:h-16 md:w-24 md:h-24 bg-gradient-to-br from-sky-400 to-blue-500 rounded-full flex items-center justify-center text-white shadow-lg group-hover:scale-110 transition-transform duration-500">
                <Sparkles className="w-7 h-7 sm:w-8 sm:h-8 md:w-12 md:h-12" />
              </div>
              <div className="text-center">
                <h4 className="text-xl md:text-2xl font-black text-sky-900 mb-0.5 md:mb-1">單抽</h4>
                <p className="text-sky-500 font-bold text-xs md:text-sm">消耗 1 張抽卡券</p>
              </div>
            </button>

            <button
              onClick={() => handleDraw(10)}
              disabled={(data.lotteryTickets || 0) < 9}
              className="group relative flex-1 sm:w-64 sm:h-80 bg-gradient-to-br from-amber-50 to-orange-50 hover:from-white hover:to-white rounded-3xl sm:rounded-[32px] border-2 border-amber-200 hover:border-amber-300 shadow-xl transition-all hover:-translate-y-2 hover:shadow-2xl flex flex-col items-center justify-center gap-3 sm:gap-4 md:gap-6 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:translate-y-0 disabled:hover:shadow-xl p-6 max-md:px-3 max-md:py-5"
            >
              {/* 小於 640px 時按鈕比較窄，標籤改成橫跨在按鈕上緣正中間，不會蓋到圖示 */}
              <div className="absolute top-3 right-3 md:top-4 md:right-4 max-sm:top-0 max-sm:right-auto max-sm:left-1/2 max-sm:-translate-x-1/2 max-sm:-translate-y-1/2 max-sm:whitespace-nowrap px-2 md:px-3 py-1 bg-rose-500 text-white text-[8px] md:text-[10px] font-black rounded-full shadow-md">10 抽只要 9 張</div>
              <div className="w-14 h-14 sm:w-16 sm:h-16 md:w-24 md:h-24 bg-gradient-to-br from-amber-400 to-orange-500 rounded-full flex items-center justify-center text-white shadow-lg group-hover:scale-110 transition-transform duration-500">
                <div className="relative">
                  <Sparkles className="w-7 h-7 sm:w-8 sm:h-8 md:w-12 md:h-12" />
                  <Sparkles className="w-4 h-4 md:w-6 md:h-6 absolute -top-1 -right-3 md:-top-2 md:-right-4 text-yellow-200 animate-pulse" />
                </div>
              </div>
              <div className="text-center">
                <h4 className="text-xl md:text-2xl font-black text-amber-800 mb-0.5 md:mb-1">十連抽</h4>
                <p className="text-amber-600 font-bold text-xs md:text-sm">消耗 <span className="line-through opacity-50 mr-1">10</span> <span className="whitespace-nowrap"><span className="text-rose-500 font-black">9</span> 張抽卡券</span></p>
              </div>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default LotteryDraw;
