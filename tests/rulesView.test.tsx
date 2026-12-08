// 行動準則畫面（RulesView、RuleViolationLog）：扣幾張、記一次違反、違反紀錄。內容都是編的測試資料。
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import RulesView from '../src/components/Rules/RulesView.tsx';
import { AppDataContext } from '../src/contexts/useAppData.ts';
import type { AppDataContextValue } from '../src/contexts/useAppData.ts';
import { createDefaultData } from '../src/shared/defaultData.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import { click, findElement, installFakeDomGlobals, mountFake, reactProps } from './fakeDom.ts';
import type { FakeElement } from './fakeDom.ts';

function sample(): LifeSyncData {
  const data = createDefaultData();
  data.lotteryTickets = 1;
  data.rules = [
    { id: 'r1', content: '不熬夜' },
    { id: 'r2', content: '先做最重要的事', penaltyTickets: 3 },
    { id: 'r3', content: '' },
  ];
  data.ruleViolations = [
    { id: 'v2', ruleId: 'r2', ruleContent: '先做最重要的事', violatedAt: '2026-12-08T02:00:00.000Z', penaltyTickets: 3 },
    { id: 'v1', ruleId: 'gone', ruleContent: '已經刪掉的準則', violatedAt: '2026-12-07T02:00:00.000Z', penaltyTickets: 1 },
  ];
  return data;
}

function mount(data: LifeSyncData, extra: Partial<AppDataContextValue> = {}) {
  const value = { data, updateData: () => {}, violateRule: () => {}, undoRuleViolation: () => {}, ...extra } as unknown as AppDataContextValue;
  return mountFake(
    <AppDataContext.Provider value={value}>
      <RulesView />
    </AppDataContext.Provider>,
  );
}

const textOf = (el: FakeElement): string => el.textContent ?? '';
const all = (root: FakeElement, match: (el: FakeElement) => boolean): FakeElement[] => {
  const out: FakeElement[] = [];
  const walk = (node: FakeElement) => {
    for (const child of node.childNodes) {
      if (!(child && typeof child === 'object' && 'localName' in child)) continue;
      const el = child as FakeElement;
      if (match(el)) out.push(el);
      walk(el);
    }
  };
  walk(root);
  return out;
};
const buttons = (root: FakeElement, text: string) => all(root, (el) => el.localName === 'button' && textOf(el).trim() === text);

describe('行動準則', () => {
  const confirmSpy = vi.fn(() => true);
  beforeAll(() => {
    installFakeDomGlobals((name, value) => vi.stubGlobal(name, value));
    vi.stubGlobal('confirm', confirmSpy);
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('每條準則顯示扣幾張（沒設是 1）和違反過幾次', () => {
    const mounted = mount(sample());
    const inputs = all(mounted.container, (el) => el.attributes.get('aria-label') === '違反一次扣幾張抽卡券');
    expect(inputs.map((el) => String(reactProps(el).value))).toEqual(['1', '3', '1']);
    expect(mounted.html()).toContain('已違反 1 次');
    expect(mounted.html().split('已違反').length - 1).toBe(1);
    mounted.unmount();
  });

  it('「記一次違反」先確認（說明扣幾張、扣完會欠幾張），按確定才記；內容是空的準則不能按', () => {
    const violateRule = vi.fn();
    const mounted = mount(sample(), { violateRule });
    const [first, second, third] = buttons(mounted.container, '記一次違反');
    confirmSpy.mockReturnValueOnce(false);
    click(second);
    expect(confirmSpy).toHaveBeenLastCalledWith(expect.stringContaining('會扣掉 3 張抽卡券。\n注意：你目前只有 1 張，扣完會欠 2 張'));
    expect(violateRule).not.toHaveBeenCalled();
    click(first);
    expect(violateRule).toHaveBeenCalledWith('r1');
    expect(third.attributes.has('disabled')).toBe(true);
    mounted.unmount();
  });

  it('違反紀錄：預設收起，展開後新的在前、準則刪掉的標出來，撤銷先確認', () => {
    const undoRuleViolation = vi.fn();
    const mounted = mount(sample(), { undoRuleViolation });
    const toggle = findElement(mounted.container, (el) => el.attributes.get('aria-expanded') !== undefined)!;
    expect(textOf(toggle)).toContain('違反紀錄（2）');
    expect(mounted.html()).not.toContain('（準則已刪除）');
    click(toggle);
    const html = mounted.html();
    expect(html.indexOf('先做最重要的事', html.indexOf('違反紀錄'))).toBeLessThan(html.indexOf('已經刪掉的準則'));
    expect(html).toContain('（準則已刪除）');
    expect(html).toContain('扣掉 3 張');
    click(buttons(mounted.container, '撤銷')[0]);
    expect(confirmSpy).toHaveBeenLastCalledWith('確定要撤銷這筆違反紀錄嗎？\n\n當時扣掉的 3 張抽卡券會加回來。');
    expect(undoRuleViolation).toHaveBeenCalledWith('v2');
    mounted.unmount();
  });

  it('壞掉的違反紀錄（匯入的 null、內容不是文字）展開時不會出錯，數量只算看得到的', () => {
    const data = sample();
    data.ruleViolations = [null, { id: 'v9', ruleId: 'r1', ruleContent: 42, violatedAt: '2026-12-08T05:00:00.000Z', penaltyTickets: 1 }] as unknown as LifeSyncData['ruleViolations'];
    const mounted = mount(data);
    const toggle = all(mounted.container, (el) => el.localName === 'button' && textOf(el).includes('違反紀錄（'))[0];
    expect(textOf(toggle)).toContain('違反紀錄（1）');
    click(toggle);
    expect(mounted.html()).toContain('（沒有內容的準則）');
    mounted.unmount();
  });

  it('沒有違反紀錄時不顯示違反紀錄', () => {
    const data = sample();
    data.ruleViolations = [];
    const mounted = mount(data);
    expect(mounted.html()).not.toContain('違反紀錄');
    mounted.unmount();
  });
});
