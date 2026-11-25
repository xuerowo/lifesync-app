// useLottery（src/hooks/useLottery.ts）抽卡後先請圖庫同步下載抽中的圖片（plan D8）。
// 圖庫同步是 null（電腦新同步沒打開）時什麼都不做；抽卡結果和原本一樣。
import { act, useEffect } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { useLottery } from '../src/hooks/useLottery.ts';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import { prefetchDrawnImages, setGalleryImageEnvForTests } from '../src/platform/galleryImages.ts';
import type { GallerySync } from '../src/platform/galleryTypes.ts';
import type { LotteryPrize } from '../src/types/data.ts';
import { installFakeDomGlobals, mountFake } from './fakeDom.ts';
import type { Mounted } from './fakeDom.ts';

const fakeSync = () => {
  const ensureLocal = vi.fn(async (name: string) => ({ ok: true as const, name }));
  return { sync: { getStatus: vi.fn(), subscribe: () => () => {}, markChanged: vi.fn(), ensureLocal } as unknown as GallerySync, ensureLocal };
};

const onlyN = (prizes: LotteryPrize[]) => ({
  lotteryPrizes: { UR: [], SSR: [], SR: [], R: [], N: prizes },
  lotteryProbability: { UR: 0, SSR: 0, SR: 0, R: 0, N: 100 },
});

type Lottery = ReturnType<typeof useLottery>;

/** 掛上 useLottery，拿到它回傳的函式 */
function withLottery(data: ReturnType<typeof onlyN>): { lottery: () => Lottery; m: Mounted } {
  const box: { current: Lottery | null } = { current: null };
  const Probe = () => {
    const lottery = useLottery();
    useEffect(() => {
      box.current = lottery;
    });
    return null;
  };
  const value = { data } as unknown as AppDataContextValue;
  const m = mountFake(<AppDataContext.Provider value={value}><Probe /></AppDataContext.Provider>);
  return { lottery: () => box.current as Lottery, m };
}

let mounts: Mounted[] = [];
beforeAll(() => installFakeDomGlobals(vi.stubGlobal));
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  mounts.forEach((m) => m.unmount());
  mounts = [];
  setGalleryImageEnvForTests();
});

describe('抽卡後先下載抽中的圖片', () => {
  it('抽中圖庫圖片 → ensureLocal(檔名, always)', async () => {
    const { sync, ensureLocal } = fakeSync();
    setGalleryImageEnvForTests({ currentSync: () => sync });
    const { lottery, m } = withLottery(onlyN([{ id: 'p1', type: 'image-pool', folderPath: 'x', content: ['gallery\\cat.png'] } as LotteryPrize]));
    mounts.push(m);
    let result: ReturnType<Lottery['performLottery']> = null;
    await act(async () => {
      result = lottery().performLottery();
    });
    expect(result).toEqual({ rarity: 'N', prize: { type: 'image', content: 'gallery\\cat.png' } });
    expect(ensureLocal).toHaveBeenCalledWith('cat.png', { autoDownload: 'always' });
  });

  it('指定稀有度抽（performLotteryForRarity）也會先下載', async () => {
    const { sync, ensureLocal } = fakeSync();
    setGalleryImageEnvForTests({ currentSync: () => sync });
    const { lottery, m } = withLottery(onlyN([{ id: 'p1', type: 'image', content: 'gallery/dog.jpg' } as LotteryPrize]));
    mounts.push(m);
    await act(async () => {
      lottery().performLotteryForRarity('N');
    });
    expect(ensureLocal).toHaveBeenCalledWith('dog.jpg', { autoDownload: 'always' });
  });

  it('圖庫同步是 null（電腦新同步沒打開）→ 不下載，抽卡結果照舊', async () => {
    const getSync = vi.fn(async () => null);
    setGalleryImageEnvForTests({ currentSync: () => null, getSync });
    const { lottery, m } = withLottery(onlyN([{ id: 'p1', type: 'image', content: 'gallery\\cat.png' } as LotteryPrize]));
    mounts.push(m);
    let result: ReturnType<Lottery['performLottery']> = null;
    await act(async () => {
      result = lottery().performLottery();
    });
    expect(result).toEqual({ rarity: 'N', prize: { id: 'p1', type: 'image', content: 'gallery\\cat.png' } });
    // 連建立圖庫同步都不會觸發
    expect(getSync).not.toHaveBeenCalled();
  });

  it('文字獎品、電腦上的絕對路徑、不安全的名稱、抽不到：不下載；同一批重複的只問一次', () => {
    const { sync, ensureLocal } = fakeSync();
    setGalleryImageEnvForTests({ currentSync: () => sync });
    prefetchDrawnImages([
      { prize: { type: 'text', content: 'gallery\\cat.png' } },
      { prize: { type: 'image', content: 'C:\\pics\\a.png' } },
      { prize: { type: 'image', content: 'gallery\\CON' } },
      null,
      { prize: { type: 'image', content: 'gallery\\a.png' } },
      { prize: { type: 'image', content: 'gallery/a.png' } },
    ]);
    expect(ensureLocal).toHaveBeenCalledTimes(1);
    expect(ensureLocal).toHaveBeenCalledWith('a.png', { autoDownload: 'always' });
  });

  it('圖庫同步丟錯也不影響抽卡', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sync = { ensureLocal: vi.fn(async () => { throw new Error('boom'); }) } as unknown as GallerySync;
    setGalleryImageEnvForTests({ currentSync: () => sync });
    expect(() => prefetchDrawnImages([{ prize: { type: 'image', content: 'gallery\\a.png' } }])).not.toThrow();
    await act(async () => {});
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
