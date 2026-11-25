import { useAppData } from '../contexts/useAppData.ts';
import { drawPrize, drawFromRarity } from '../domain/lottery.ts';
import type { DrawResult } from '../domain/lottery.ts';
import { prefetchDrawnImages } from '../platform/galleryImages.ts';
import type { Rarity } from '../types/data.ts';

/** 抽中圖片時，先請圖庫同步下載那張圖（D8；圖庫同步是 null 時什麼都不做） */
const withPrefetch = (result: DrawResult | null): DrawResult | null => {
  if (result) prefetchDrawnImages([result]);
  return result;
};

export const useLottery = () => {
  const { data } = useAppData();

  // 抽一次；整個獎池都沒有可用獎品時回傳 null
  const performLottery = () => withPrefetch(drawPrize(data.lotteryPrizes, data.lotteryProbability));

  // 從指定稀有度抽一次；該稀有度沒有可用獎品時回傳 null
  const performLotteryForRarity = (rarity: Rarity) => withPrefetch(drawFromRarity(data.lotteryPrizes, rarity));

  return { performLottery, performLotteryForRarity };
};
