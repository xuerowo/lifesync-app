// 手機的螢幕鍵盤（第 3 階段計畫第 3 節）：
// - installKeepFocusedVisible：點了輸入框、鍵盤跳出來後，輸入框如果被鍵盤蓋住，就把它捲到看得到的地方
// - useSoftKeyboardOpen：鍵盤現在是不是開著（例如鍵盤開著時把下方的分頁列藏起來）
// 只在「沒有滑鼠」（手指點按）時作用；電腦版什麼都不做。
// 判斷規則寫成純函式（isTextField、isOutsideVisibleArea、isKeyboardOpen），方便測試。
import { useSyncExternalStore } from 'react';
import { NO_HOVER_QUERY } from '../hooks/useMediaQuery.ts';

/** 鍵盤跳出來、畫面縮小要一點時間，等這麼久再判斷要不要捲動 */
export const SETTLE_MS = 250;
/** 可見高度比「沒有鍵盤時」少超過這麼多（px），才當作鍵盤開著（網址列收合、系統列變化都比這小） */
export const KEYBOARD_MIN_PX = 150;
/** 輸入框離可見範圍上下邊緣至少要有這麼多空間（px），不然也算被蓋住 */
const EDGE_MARGIN_PX = 8;

/** 會叫出螢幕鍵盤的輸入欄位種類 */
const NON_TEXT_INPUT_TYPES = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);

/** 元素用得到的部分（瀏覽器的元素、測試的假物件都符合） */
export interface FieldLike {
  tagName: string;
  type?: string;
  readOnly?: boolean;
  disabled?: boolean;
  isContentEditable?: boolean;
}

/** 這個元素是不是會叫出鍵盤的文字欄位 */
export function isTextField(el: FieldLike | null | undefined): boolean {
  if (!el || el.disabled || el.readOnly) return false;
  const tag = el.tagName.toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') return !NON_TEXT_INPUT_TYPES.has((el.type || 'text').toLowerCase());
  return !!el.isContentEditable;
}

/**
 * 欄位（上下位置，相對於版面）是不是有一部分在可見範圍外。
 * @param field 欄位的 top、bottom（getBoundingClientRect）
 * @param visible 可見範圍的 top、height（visualViewport 的 offsetTop、height；沒有 visualViewport 時是 0 和 innerHeight）
 */
export function isOutsideVisibleArea(field: { top: number; bottom: number }, visible: { top: number; height: number }): boolean {
  return field.top < visible.top + EDGE_MARGIN_PX || field.bottom > visible.top + visible.height - EDGE_MARGIN_PX;
}

/**
 * 鍵盤是不是開著：有文字欄位在輸入，而且可見高度比「沒有鍵盤時的高度」少了一大截。
 * 不能只拿 visualViewport 和 innerHeight 比：Android 的 App 鍵盤跳出來時整個視窗會一起變矮，兩者一樣高。
 * 所以另外記住「同一個寬度下見過最高的高度」當作沒有鍵盤時的高度（轉向時寬度改變，重新記）。
 */
export function isKeyboardOpen(state: { textFieldFocused: boolean; baselineHeight: number; currentHeight: number }): boolean {
  return state.textFieldFocused && state.baselineHeight - state.currentHeight > KEYBOARD_MIN_PX;
}

/** 視窗用得到的部分 */
type Win = Window & typeof globalThis;

function visibleArea(win: Win): { top: number; height: number } {
  const vv = win.visualViewport;
  return vv ? { top: vv.offsetTop, height: vv.height } : { top: 0, height: win.innerHeight };
}

function isTouch(win: Win): boolean {
  return typeof win.matchMedia === 'function' && win.matchMedia(NO_HOVER_QUERY).matches;
}

/**
 * 點了輸入框（或鍵盤跳出來、畫面變矮）後，如果正在輸入的欄位在可見範圍外，就把它捲到畫面中間。
 * 回傳拿掉監聽的函式。
 */
export function installKeepFocusedVisible(win: Win): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const check = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!isTouch(win)) return;
      const el = win.document.activeElement as (HTMLElement & FieldLike) | null;
      if (!el || !isTextField(el)) return;
      if (isOutsideVisibleArea(el.getBoundingClientRect(), visibleArea(win))) {
        el.scrollIntoView({ block: 'center' });
      }
    }, SETTLE_MS);
  };
  win.document.addEventListener('focusin', check);
  win.visualViewport?.addEventListener('resize', check);
  win.addEventListener('resize', check);
  return () => {
    if (timer) clearTimeout(timer);
    win.document.removeEventListener('focusin', check);
    win.visualViewport?.removeEventListener('resize', check);
    win.removeEventListener('resize', check);
  };
}

// ---------------------------------------------------------------------------
// 鍵盤是否開著（全部元件共用一份，監聽只裝一次）
// ---------------------------------------------------------------------------

const keyboardListeners = new Set<() => void>();
let keyboardOpen = false;
let baseline = { width: 0, height: 0 };
let stopWatching: (() => void) | null = null;

function updateKeyboardOpen(win: Win) {
  const { height } = visibleArea(win);
  const width = win.innerWidth;
  // 寬度變了（轉向）就重新記；同一個寬度只往上更新
  if (width !== baseline.width || height > baseline.height) baseline = { width, height };
  const el = win.document.activeElement as (Element & FieldLike) | null;
  const next = isTouch(win) && isKeyboardOpen({ textFieldFocused: isTextField(el), baselineHeight: baseline.height, currentHeight: height });
  if (next !== keyboardOpen) {
    keyboardOpen = next;
    for (const fn of keyboardListeners) fn();
  }
}

function subscribeKeyboard(onChange: () => void): () => void {
  keyboardListeners.add(onChange);
  if (!stopWatching && typeof window !== 'undefined') {
    const win = window;
    const update = () => updateKeyboardOpen(win);
    // focusout 之後焦點還沒移到下一個欄位，等一下再看
    const updateLater = () => setTimeout(update, 0);
    update();
    win.visualViewport?.addEventListener('resize', update);
    win.addEventListener('resize', update);
    win.document.addEventListener('focusin', update);
    win.document.addEventListener('focusout', updateLater);
    stopWatching = () => {
      win.visualViewport?.removeEventListener('resize', update);
      win.removeEventListener('resize', update);
      win.document.removeEventListener('focusin', update);
      win.document.removeEventListener('focusout', updateLater);
    };
  }
  return () => {
    keyboardListeners.delete(onChange);
    if (keyboardListeners.size === 0 && stopWatching) {
      stopWatching();
      stopWatching = null;
    }
  };
}

/** 手機的螢幕鍵盤現在是不是開著（電腦版一律 false） */
export function useSoftKeyboardOpen(): boolean {
  return useSyncExternalStore(subscribeKeyboard, () => keyboardOpen, () => false);
}
