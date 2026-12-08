import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import ErrorBoundary from '../src/components/Shared/ErrorBoundary.tsx';
import { forgetSavedTabs, SAVED_TAB_KEYS } from '../src/utils/savedTabs.ts';

// 測試環境沒有瀏覽器 DOM，所以直接呼叫元件的 render 檢查輸出內容
const renderWithState = (
  state: { hasError?: boolean; error?: unknown },
  children: ReactNode = '正常內容',
  extra: { onLeave?: () => void; resetKey?: string; hideLeave?: boolean } = {},
) => {
  const boundary = new ErrorBoundary({ children, ...extra });
  boundary.state = { ...boundary.state, ...state };
  const output = boundary.render();
  return typeof output === 'string' ? output : renderToStaticMarkup(output);
};

describe('ErrorBoundary', () => {
  it('沒有錯誤時原樣顯示子元件', () => {
    expect(renderWithState({})).toBe('正常內容');
  });

  it('出錯時記下錯誤', () => {
    const error = new Error('boom');
    expect(ErrorBoundary.getDerivedStateFromError(error)).toEqual({ hasError: true, error });
  });

  it('出錯時顯示白話錯誤頁、錯誤摘要與重新載入按鈕', () => {
    const html = renderWithState({ hasError: true, error: new Error('Cannot read properties of undefined') });
    expect(html).toContain('畫面發生錯誤，你的資料不受影響');
    expect(html).toContain('Cannot read properties of undefined');
    expect(html).toContain('重新載入');
    expect(html).not.toContain('正常內容');
  });

  it('過長的錯誤訊息會被截短', () => {
    const html = renderWithState({ hasError: true, error: new Error('x'.repeat(1000)) });
    expect(html).toContain(`${'x'.repeat(300)}……`);
    expect(html).not.toContain('x'.repeat(301));
  });

  it('丟出的不是 Error 物件時也能顯示', () => {
    expect(renderWithState({ hasError: true, error: 'plain string' })).toContain('plain string');
  });

  it.each([
    [null, '未知的錯誤（丟出的值是 null）'],
    [undefined, '未知的錯誤（丟出的值是 undefined）'],
    [0, '未知的錯誤（丟出的值是 0）'],
    [false, '未知的錯誤（丟出的值是 false）'],
    ['', '未知的錯誤'],
  ])('丟出假值 %j 時仍顯示錯誤頁，不會回到原畫面', (thrown, message) => {
    const html = renderWithState(ErrorBoundary.getDerivedStateFromError(thrown));
    expect(html).toContain('畫面發生錯誤，你的資料不受影響');
    expect(html).toContain(`錯誤訊息：${message}<`);
    expect(html).not.toContain('正常內容');
  });

  it('丟出沒有 toString 的物件時也能顯示錯誤頁', () => {
    const html = renderWithState(ErrorBoundary.getDerivedStateFromError(Object.create(null)));
    expect(html).toContain('錯誤訊息：未知的錯誤<');
  });

  it('把錯誤印到主控台', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    new ErrorBoundary({}).componentDidCatch(new Error('boom'), { componentStack: 'at App' });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('重新載入前忘掉記住的分頁（不然會一直回到出錯的那一頁）', () => {
    const removed: string[] = [];
    forgetSavedTabs({ removeItem: (key: string) => { removed.push(key); } });
    expect(removed).toEqual([...SAVED_TAB_KEYS]);
    expect(removed).toEqual(['activeTab', 'taskSubTab', 'planView', 'rewardSubTab', 'hallView']);
  });

  it('localStorage 不能用時也不會丟錯', () => {
    expect(() => forgetSavedTabs({ removeItem: () => { throw new Error('denied'); } })).not.toThrow();
    expect(() => forgetSavedTabs(null)).not.toThrow();
  });

  it('分頁內容出錯（有 onLeave）時只在原地顯示說明，提示可以切到其他分頁', () => {
    const html = renderWithState({ hasError: true, error: new Error('boom') }, '正常內容', { onLeave: () => {} });
    expect(html).toContain('這個畫面發生錯誤，你的資料不受影響');
    expect(html).toContain('可以切到其他分頁繼續使用，例如到「設定」還原備份');
    // 手機的分頁列在底部，不能寫「上方」
    expect(html).not.toContain('上方');
    expect(html).toContain('回到第一個分頁');
    expect(html).toContain('boom');
    expect(html).not.toContain('重新載入');
    expect(html).not.toContain('正常內容');
  });

  it('已經在第一個分頁時不顯示「回到第一個分頁」（按了也不會變）', () => {
    const html = renderWithState({ hasError: true, error: new Error('boom') }, '正常內容', { onLeave: () => {}, hideLeave: true });
    expect(html).toContain('這個畫面發生錯誤，你的資料不受影響');
    expect(html).not.toContain('回到第一個分頁');
  });

  it('出錯後 resetKey 變了（換了分頁）就清掉錯誤；沒變或沒出錯時不動', () => {
    const boundary = new ErrorBoundary({ children: 'x', resetKey: 'tasks/history/lottery' });
    const setState = vi.fn();
    boundary.setState = setState;
    boundary.state = { hasError: true, error: new Error('boom') };
    boundary.componentDidUpdate({ resetKey: 'tasks/history/lottery' });
    expect(setState).not.toHaveBeenCalled();
    boundary.componentDidUpdate({ resetKey: 'tasks/list/lottery' });
    expect(setState).toHaveBeenCalledWith({ hasError: false, error: null });

    const healthy = new ErrorBoundary({ children: 'x', resetKey: 'b' });
    healthy.setState = vi.fn();
    healthy.componentDidUpdate({ resetKey: 'a' });
    expect(healthy.setState).not.toHaveBeenCalled();
  });
});
