// 讓視窗和分頁接上 Android 返回鍵（規則見 src/platform/backStack.ts）。
import { useEffect, useEffectEvent } from 'react';
import { backStack } from '../platform/backStack.ts';

/**
 * 視窗開著（active 為 true）時登記到返回鍵；關掉或元件拿掉時自動取消。
 * onBack 傳和按 X／取消一樣的關法；傳 null 表示這個視窗現在沒有安全的關法，返回鍵按了也不做事（吃掉）。
 *
 * onBack 每次重繪換成新的函式也沒關係：按返回時一定呼叫最新的那個，登記的位置（誰在上面）不會變。
 */
export function useBackHandler(active: boolean, onBack: (() => void) | null | undefined): void {
  const handle = useEffectEvent(() => {
    onBack?.();
  });
  useEffect(() => {
    if (!active) return;
    const token = backStack.push(() => handle());
    return () => {
      backStack.remove(token);
    };
  }, [active]);
}

/**
 * 沒有開著的視窗時，返回鍵的分頁導覽（只有 App.tsx 用）。
 * handler 有換分頁就回傳 true；已經在最前面、該離開 App 時回傳 false。
 */
export function useBackNavigation(handler: () => boolean): void {
  const handle = useEffectEvent(() => handler());
  useEffect(() => backStack.setNavigation(() => handle()), []);
}
