// 「⋯」打開的工具列和 Android 返回鍵（第 3 階段計畫修訂 E9 ③）：
// 工具列開著時按返回，先關工具列，不換頁；關掉之後再按才照原本的規則換頁。
// 三個「⋯」（規劃的任務、維度的目標、獎勵庫的獎品卡片）都用 useOutsideTap（src/hooks/useOutsideTap.ts）關，
// 返回鍵也登記在那裡。這裡測 hook 本身、用真的獎勵庫畫面按一次，再確認三個畫面都用它。
// 測試環境沒有瀏覽器，用 tests/fakeDom.ts 的假 DOM 讓 react-dom 真的掛上。
import fs from 'fs';
import path from 'path';
import { act, useRef, useState } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/platform/detect.ts', () => ({ detectPlatform: () => 'browser' }));
vi.mock('../src/platform/gallerySyncInstance.ts', () => ({ currentGallerySync: () => null, getGallerySync: async () => null }));

import RewardsView from '../src/components/Rewards/RewardsView.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import { useOutsideTap } from '../src/hooks/useOutsideTap.ts';
import { backStack } from '../src/platform/backStack.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import { click, findElement, installFakeDomGlobals, mountFake } from './fakeDom.ts';
import type { FakeElement, Mounted } from './fakeDom.ts';

let mounted: Mounted[] = [];
const mount = (el: React.ReactNode) => {
  const m = mountFake(el);
  mounted.push(m);
  return m;
};

/** 按一次返回鍵；回傳 App 有沒有自己處理掉 */
const pressBack = () => {
  let handled = false;
  act(() => {
    handled = backStack.handleBack();
  });
  return handled;
};

beforeAll(() => {
  installFakeDomGlobals((name, value) => vi.stubGlobal(name, value));
  // useOutsideTap 會在 document 上聽 pointerdown；假 DOM 沒有 document，給一個什麼都不做的
  vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {} });
});
afterEach(() => {
  mounted.forEach((m) => m.unmount());
  mounted = [];
  expect(backStack.size()).toBe(0);
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe('useOutsideTap：開著時返回鍵先關它', () => {
  /** 一個「⋯」選單：按 toggle 打開或收起 */
  const Menu = ({ log }: { log: string[] }) => {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    useOutsideTap(ref, open, () => {
      log.push('close');
      setOpen(false);
    });
    return (
      <div ref={ref}>
        <button data-testid="toggle" onClick={() => setOpen((v) => !v)}>⋯</button>
        {open && <p>選單打開了</p>}
      </div>
    );
  };

  it('沒打開時不登記；打開時返回＝關選單（不換頁），關了之後才換頁', () => {
    const log: string[] = [];
    const navigation = vi.fn(() => true);
    const stopNavigation = backStack.setNavigation(navigation);
    try {
      const m = mount(<Menu log={log} />);
      expect(backStack.size()).toBe(0);
      click(findElement(m.container, (el) => el.attributes.get('data-testid') === 'toggle')!);
      expect(m.html()).toContain('選單打開了');
      expect(backStack.size()).toBe(1);

      expect(pressBack()).toBe(true);
      expect(log).toEqual(['close']);
      expect(navigation).not.toHaveBeenCalled();
      expect(m.html()).not.toContain('選單打開了');
      expect(backStack.size()).toBe(0);

      expect(pressBack()).toBe(true);
      expect(navigation).toHaveBeenCalledTimes(1);
      expect(log).toEqual(['close']);
    } finally {
      stopNavigation();
    }
  });
});

describe('獎勵庫的獎品卡片「⋯」', () => {
  it('打開選單 → 返回鍵關掉選單，不換頁', () => {
    const data = createDefaultData();
    data.lotteryPrizes = { ...data.lotteryPrizes, R: [{ id: 'txt-1', type: 'text', content: '喝一杯咖啡' }] };
    const value = {
      data,
      updateData: () => {},
      getIndicatorStats: () => 0,
      consumeLotteryTickets: () => true,
      newSync: null,
    } as unknown as AppDataContextValue;
    const navigation = vi.fn(() => true);
    const stopNavigation = backStack.setNavigation(navigation);
    try {
      const m = mount(
        <AppDataContext.Provider value={value}>
          <RewardsView
            rewardSubTab="config"
            setRewardSubTab={() => {}}
            setEditingHistory={() => {}}
            setRewardToShow={() => {}}
            setRewardStage={() => {}}
            isScanning={false}
            setIsScanning={() => {}}
            blurImages={false}
            setBlurImages={() => {}}
          />
        </AppDataContext.Provider>,
      );
      const moreButton = () => findElement(m.container, (el: FakeElement) => el.attributes.get('aria-label') === '更多操作');
      expect(moreButton()?.attributes.get('aria-expanded')).toBe('false');
      expect(backStack.size()).toBe(0);

      click(moreButton()!);
      expect(moreButton()?.attributes.get('aria-expanded')).toBe('true');
      expect(backStack.size()).toBe(1);

      expect(pressBack()).toBe(true);
      expect(moreButton()?.attributes.get('aria-expanded')).toBe('false');
      expect(navigation).not.toHaveBeenCalled();
      expect(backStack.size()).toBe(0);
    } finally {
      stopNavigation();
    }
  });
});

describe('三個「⋯」都用 useOutsideTap 關（所以都接上了返回鍵）', () => {
  const COMPONENTS = path.resolve(__dirname, '../src/components');
  it.each([
    ['Tasks/TasksView.tsx'],
    ['Indicators/IndicatorsView.tsx'],
    ['Rewards/RewardsView.tsx'],
  ])('%s', (file) => {
    const source = fs.readFileSync(path.join(COMPONENTS, file), 'utf8');
    expect(source).toContain('<MoreActionsButton');
    expect(source).toMatch(/useOutsideTap\(/);
  });

  it('用到 MoreActionsButton 的只有這三個畫面（新加的「⋯」也要記得用 useOutsideTap）', () => {
    const users = fs
      .readdirSync(COMPONENTS, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx$/.test(f))
      .map((f) => f.replace(/\\/g, '/'))
      .filter((f) => f !== 'Shared/MoreActionsButton.tsx' && fs.readFileSync(path.join(COMPONENTS, f), 'utf8').includes('<MoreActionsButton'));
    expect(users.sort()).toEqual(['Indicators/IndicatorsView.tsx', 'Rewards/RewardsView.tsx', 'Tasks/TasksView.tsx']);
  });
});
