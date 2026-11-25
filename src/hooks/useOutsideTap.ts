// 點了某個區塊以外的地方，或按 Android 返回鍵，就關掉它（「⋯」打開的工具列、提示泡泡之類）。
import { useEffect } from 'react';
import type { RefObject } from 'react';
import { useBackHandler } from './useBackHandler.ts';

/**
 * open 為 true 時，點（按下）ref 區塊以外的任何地方就呼叫 close。
 * 用 pointerdown 的捕捉階段：就算點到的東西自己擋掉了點擊，也一樣會關。
 *
 * 同時登記到 Android 返回鍵（src/platform/backStack.ts）：開著時按返回先關掉它，不會換頁。
 * 它打開之後才開的視窗（例如按了工具列上的「編輯」）排在它上面，返回鍵會先關那個視窗。
 * 電腦版也會登記，但只有 Android 的返回鍵會來讀，電腦版行為不變。
 */
export function useOutsideTap(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void): void {
  useBackHandler(open, close);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const el = ref.current;
      if (el && e.target instanceof Node && el.contains(e.target)) return;
      close();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [ref, open, close]);
}
