// 手機螢幕鍵盤的判斷規則（src/utils/softKeyboard.ts）
import { describe, it, expect, vi, afterEach } from 'vitest';
import { KEYBOARD_MIN_PX, SETTLE_MS, installKeepFocusedVisible, isKeyboardOpen, isOutsideVisibleArea, isTextField } from '../src/utils/softKeyboard.ts';

describe('isTextField：會叫出鍵盤的欄位', () => {
  it('文字類的 input、textarea、可編輯區塊算', () => {
    expect(isTextField({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(isTextField({ tagName: 'INPUT' })).toBe(true);
    expect(isTextField({ tagName: 'input', type: 'number' })).toBe(true);
    expect(isTextField({ tagName: 'INPUT', type: 'datetime-local' })).toBe(true);
    expect(isTextField({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isTextField({ tagName: 'DIV', isContentEditable: true })).toBe(true);
  });

  it('勾選框、按鈕、拉桿、唯讀或停用的欄位不算', () => {
    for (const type of ['checkbox', 'radio', 'button', 'submit', 'range', 'file', 'color']) {
      expect(isTextField({ tagName: 'INPUT', type })).toBe(false);
    }
    expect(isTextField({ tagName: 'INPUT', type: 'text', readOnly: true })).toBe(false);
    expect(isTextField({ tagName: 'TEXTAREA', disabled: true })).toBe(false);
    expect(isTextField({ tagName: 'BUTTON' })).toBe(false);
    expect(isTextField(null)).toBe(false);
  });
});

describe('isOutsideVisibleArea：欄位有沒有被擋住', () => {
  const visible = { top: 0, height: 400 };
  it('整個在可見範圍裡（離邊緣有空間）：沒被擋住', () => {
    expect(isOutsideVisibleArea({ top: 100, bottom: 150 }, visible)).toBe(false);
  });
  it('下半部被鍵盤蓋住、或貼著下緣：算被擋住', () => {
    expect(isOutsideVisibleArea({ top: 380, bottom: 430 }, visible)).toBe(true);
    expect(isOutsideVisibleArea({ top: 350, bottom: 396 }, visible)).toBe(true);
  });
  it('在可見範圍上方：算被擋住', () => {
    expect(isOutsideVisibleArea({ top: -20, bottom: 30 }, visible)).toBe(true);
  });
  it('可見範圍往下捲過（visualViewport 的 offsetTop）也照算', () => {
    expect(isOutsideVisibleArea({ top: 250, bottom: 300 }, { top: 200, height: 400 })).toBe(false);
    expect(isOutsideVisibleArea({ top: 150, bottom: 200 }, { top: 200, height: 400 })).toBe(true);
  });
});

describe('isKeyboardOpen：鍵盤是不是開著', () => {
  it('正在輸入、可見高度少了一大截：開著', () => {
    expect(isKeyboardOpen({ textFieldFocused: true, baselineHeight: 900, currentHeight: 500 })).toBe(true);
  });
  it('高度只少一點點（網址列、系統列變化）：不算', () => {
    expect(isKeyboardOpen({ textFieldFocused: true, baselineHeight: 900, currentHeight: 900 - KEYBOARD_MIN_PX })).toBe(false);
  });
  it('沒有在輸入：就算畫面變矮也不算（例如分割畫面）', () => {
    expect(isKeyboardOpen({ textFieldFocused: false, baselineHeight: 900, currentHeight: 400 })).toBe(false);
  });
});

describe('installKeepFocusedVisible', () => {
  afterEach(() => vi.useRealTimers());

  /** 假視窗：可以指定有沒有滑鼠、焦點在哪、欄位位置 */
  function fakeWindow(opts: { touch: boolean; field: { tagName: string; type?: string; top: number; bottom: number } }) {
    const docListeners: Record<string, () => void> = {};
    const winListeners: Record<string, () => void> = {};
    const scrollIntoView = vi.fn();
    const active = { tagName: opts.field.tagName, type: opts.field.type, getBoundingClientRect: () => ({ top: opts.field.top, bottom: opts.field.bottom }), scrollIntoView };
    const win = {
      innerHeight: 800,
      visualViewport: { offsetTop: 0, height: 400, addEventListener: vi.fn(), removeEventListener: vi.fn() },
      matchMedia: () => ({ matches: opts.touch }),
      document: {
        activeElement: active,
        addEventListener: (t: string, fn: () => void) => { docListeners[t] = fn; },
        removeEventListener: (t: string) => { delete docListeners[t]; },
      },
      addEventListener: (t: string, fn: () => void) => { winListeners[t] = fn; },
      removeEventListener: (t: string) => { delete winListeners[t]; },
    };
    return { win: win as unknown as Window & typeof globalThis, docListeners, scrollIntoView };
  }

  it('手機上點了被鍵盤蓋住的欄位：等一下後捲到畫面中間', () => {
    vi.useFakeTimers();
    const { win, docListeners, scrollIntoView } = fakeWindow({ touch: true, field: { tagName: 'INPUT', type: 'text', top: 600, bottom: 640 } });
    installKeepFocusedVisible(win);
    docListeners.focusin();
    expect(scrollIntoView).not.toHaveBeenCalled();
    vi.advanceTimersByTime(SETTLE_MS);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
  });

  it('欄位本來就看得到：不捲動', () => {
    vi.useFakeTimers();
    const { win, docListeners, scrollIntoView } = fakeWindow({ touch: true, field: { tagName: 'TEXTAREA', top: 100, bottom: 200 } });
    installKeepFocusedVisible(win);
    docListeners.focusin();
    vi.advanceTimersByTime(SETTLE_MS);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('有滑鼠的電腦：什麼都不做', () => {
    vi.useFakeTimers();
    const { win, docListeners, scrollIntoView } = fakeWindow({ touch: false, field: { tagName: 'INPUT', type: 'text', top: 600, bottom: 640 } });
    installKeepFocusedVisible(win);
    docListeners.focusin();
    vi.advanceTimersByTime(SETTLE_MS);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('焦點在勾選框（不會叫出鍵盤）：不捲動', () => {
    vi.useFakeTimers();
    const { win, docListeners, scrollIntoView } = fakeWindow({ touch: true, field: { tagName: 'INPUT', type: 'checkbox', top: 600, bottom: 640 } });
    installKeepFocusedVisible(win);
    docListeners.focusin();
    vi.advanceTimersByTime(SETTLE_MS);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('拿掉後不再監聽', () => {
    const { win, docListeners } = fakeWindow({ touch: true, field: { tagName: 'INPUT', top: 0, bottom: 10 } });
    const uninstall = installKeepFocusedVisible(win);
    expect(docListeners.focusin).toBeTypeOf('function');
    uninstall();
    expect(docListeners.focusin).toBeUndefined();
  });
});
