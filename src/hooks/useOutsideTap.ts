// 點了某個區塊以外的地方，就關掉它（「⋯」打開的工具列、提示泡泡之類）。
import { useEffect } from 'react';
import type { RefObject } from 'react';

/**
 * open 為 true 時，點（按下）ref 區塊以外的任何地方就呼叫 close。
 * 用 pointerdown 的捕捉階段：就算點到的東西自己擋掉了點擊，也一樣會關。
 */
export function useOutsideTap(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void): void {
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
