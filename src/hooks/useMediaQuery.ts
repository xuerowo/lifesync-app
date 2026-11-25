// 在程式裡判斷「畫面寬度」和「輸入方式」（第 3 階段計畫第 2、3 節）。
// 能用 CSS 做的就用 CSS（md:、max-md:、can-hover:、no-hover:）；這裡只給 CSS 做不到的地方用，
// 例如 framer-motion 的動畫數值、拖曳排序的感應方式、提示泡泡的行為。
// 條件和 tailwind.config.js、src/styles/phone.css 用的完全一樣，CSS 和程式的判斷不會不一致。
import { useCallback, useSyncExternalStore } from 'react';

/** 有滑鼠（可以停在東西上、指得很準）；和 Tailwind 的 can-hover: 相同 */
export const CAN_HOVER_QUERY = '(hover: hover) and (pointer: fine)';
/** 沒有滑鼠（手指點按）；和 Tailwind 的 no-hover: 相同，剛好是 CAN_HOVER_QUERY 的相反 */
export const NO_HOVER_QUERY = 'not all and (hover: hover) and (pointer: fine)';
/** 手機寬度（小於 768px）；和 Tailwind 的 max-md: 相同 */
export const PHONE_LAYOUT_QUERY = 'not all and (min-width: 768px)';

/** 目前是否符合（沒有 matchMedia 的環境，例如測試，一律當作不符合） */
export function matchesMedia(query: string, win: { matchMedia?: (q: string) => MediaQueryList } | undefined = globalThis.window): boolean {
  return typeof win?.matchMedia === 'function' ? win.matchMedia(query).matches : false;
}

/**
 * 某個 media query 目前是否符合，條件改變時（例如視窗拉寬、接上滑鼠）自動重繪。
 * 第一次畫面就直接讀 matchMedia 的結果，不會先畫成另一種樣子再跳過來。
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
      const list = window.matchMedia(query);
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => matchesMedia(query), () => false);
}

/** 有滑鼠（電腦）時是 true；手機、平板是 false */
export function useCanHover(): boolean {
  return useMediaQuery(CAN_HOVER_QUERY);
}

/** 畫面寬度小於 768px（用手機版面）時是 true */
export function useIsPhoneLayout(): boolean {
  return useMediaQuery(PHONE_LAYOUT_QUERY);
}
