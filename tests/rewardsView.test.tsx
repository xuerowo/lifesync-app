// 獎勵庫（src/components/Rewards/RewardsView.tsx）的電腦版畫面不變（手機版第 5 階段 WP10）：
// 卡池設定、展開的卡池圖片、抽卡紀錄的 HTML 和加手機區塊之前一模一樣（快照是改之前產生的）。
// 內容都是編的測試資料。
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ kind: 'electron' as 'electron' | 'capacitor' | 'browser' }));
vi.mock('../src/platform/detect.ts', () => ({ detectPlatform: () => platform.kind }));

import RewardsView from '../src/components/Rewards/RewardsView.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { click, findElement, installFakeDomGlobals, mountFake } from './fakeDom.ts';

/** 卡池、抽卡紀錄都有圖庫、單張圖片、文字的測試資料（路徑都是反斜線，名稱的寫法改前改後一樣） */
export function sampleData(): LifeSyncData {
  const data = createDefaultData();
  data.rewardFolderPath = 'C:\\Users\\me\\Pictures\\cats';
  data.lotteryPrizes = {
    ...data.lotteryPrizes,
    R: [
      { id: 'pool-1', type: 'image-pool', content: ['gallery\\a.png', 'gallery\\b.png'], folderPath: 'C:\\Users\\me\\Pictures\\cats' },
      { id: 'img-1', type: 'image', content: 'gallery\\c.png' },
      { id: 'txt-1', type: 'text', content: '喝一杯咖啡' },
    ],
  };
  data.rewardHistory = [
    { id: 'h1', rarity: 'R', prize: { type: 'image', content: 'gallery\\a.png' }, timestamp: '2026-11-20T09:30:00.000Z', claimed: false },
    { id: 'h2', rarity: 'SR', prize: { type: 'text', content: '看一部電影' }, timestamp: '2026-11-21T09:30:00.000Z', claimed: true, claimedAt: '2026-11-22T09:30:00.000Z' },
  ];
  return data;
}

export function contextValue(data: LifeSyncData, extra: Partial<AppDataContextValue> = {}): AppDataContextValue {
  return {
    data,
    updateData: () => {},
    getIndicatorStats: () => 0,
    consumeLotteryTickets: () => true,
    newSync: null,
    ...extra,
  } as unknown as AppDataContextValue;
}

export const viewProps = (rewardSubTab: string) => ({
  rewardSubTab,
  setRewardSubTab: () => {},
  setEditingHistory: () => {},
  setRewardToShow: () => {},
  setRewardStage: () => {},
  isScanning: false,
  setIsScanning: () => {},
  blurImages: false,
  setBlurImages: () => {},
});

const renderTab = (tab: string, data: LifeSyncData = sampleData()) =>
  renderToStaticMarkup(
    <AppDataContext.Provider value={contextValue(data)}>
      <RewardsView {...viewProps(tab)} />
    </AppDataContext.Provider>,
  );

const electronApi = { readImageBase64: () => new Promise<string>(() => {}) };

describe('電腦版獎勵庫的畫面和原本一樣', () => {
  beforeAll(() => {
    platform.kind = 'electron';
    vi.stubGlobal('window', { electronAPI: electronApi, HTMLIFrameElement: class {} });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('卡池設定（從資料夾加入圖片的區塊）', async () => {
    await expect(renderTab('config')).toMatchFileSnapshot('./__snapshots__/rewards-config-desktop.html');
  });

  it('抽卡紀錄（表格和手機寬度的卡片）', async () => {
    await expect(renderTab('history')).toMatchFileSnapshot('./__snapshots__/rewards-history-desktop.html');
  });

  it('展開的卡池圖片', async () => {
    installFakeDomGlobals(() => {});
    const mounted = mountFake(
      <AppDataContext.Provider value={contextValue(sampleData())}>
        <RewardsView {...viewProps('config')} />
      </AppDataContext.Provider>,
    );
    const expand = findElement(mounted.container, (el) => el.localName === 'button' && el.attributes.get('aria-label') === '展開圖片');
    expect(expand).not.toBeNull();
    click(expand!);
    await act(async () => {});
    const grid = findElement(mounted.container, (el) => (el.attributes.get('class') ?? '').startsWith('mt-4 p-4 bg-gray-50/80'));
    expect(grid).not.toBeNull();
    const { toHtml } = await import('./fakeDom.ts');
    await expect(toHtml(grid!)).toMatchFileSnapshot('./__snapshots__/rewards-pool-expanded-desktop.html');
    mounted.unmount();
  });
});
