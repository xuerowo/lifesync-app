// Android 狀態列、手勢列圖示的顏色（第 2 階段計畫 D9）。
// App 平常是淺色畫面，系統列用深色圖示（capacitor.config.ts 的 SystemBars.style 'LIGHT'）。
// 深色的全螢幕畫面（抽卡、看大圖、專注結算）鋪到系統列底下時，深色圖示會看不清楚，
// 這時用 useSystemBarStyle('dark') 暫時換成淺色圖示；畫面關掉就換回來。
// 好幾個深色畫面疊在一起時，以最後打開、還開著的那個為準（登記成一疊）。
// 只有 Android 會真的換；電腦版和瀏覽器什麼都不做。

import { useEffect } from 'react';
import { SystemBars, SystemBarsStyle } from '@capacitor/core';
import { detectPlatform } from './detect.ts';

/** 系統列底下的畫面是淺色還是深色 */
export type SystemBarBackground = 'light' | 'dark';

/** 沒有任何登記時的樣式：App 平常的淺色畫面 */
export const DEFAULT_SYSTEM_BAR_BACKGROUND: SystemBarBackground = 'light';

export interface SystemBarStyleStack {
  /** 登記一個畫面的樣式，回傳取消用的代號 */
  push(background: SystemBarBackground): symbol;
  remove(token: symbol): void;
  /** 現在該用的樣式（最上面的登記；沒有登記時是淺色） */
  current(): SystemBarBackground;
}

/** apply：樣式真的改變時才呼叫（重複登記同一種樣式不會重複呼叫） */
export function createSystemBarStyleStack(apply: (background: SystemBarBackground) => void): SystemBarStyleStack {
  const entries: { token: symbol; background: SystemBarBackground }[] = [];
  let applied: SystemBarBackground = DEFAULT_SYSTEM_BAR_BACKGROUND;
  const current = () => entries.at(-1)?.background ?? DEFAULT_SYSTEM_BAR_BACKGROUND;
  const update = () => {
    const next = current();
    if (next === applied) return;
    applied = next;
    apply(next);
  };
  return {
    push(background) {
      const token = Symbol('systemBarStyle');
      entries.push({ token, background });
      update();
      return token;
    },
    remove(token) {
      const index = entries.findIndex((e) => e.token === token);
      if (index < 0) return;
      entries.splice(index, 1);
      update();
    },
    current,
  };
}

/** Capacitor 的樣式名稱描述的是「背景」：DARK＝深色背景用＝淺色圖示 */
function applyToAndroid(background: SystemBarBackground): void {
  if (detectPlatform() !== 'capacitor') return;
  const style = background === 'dark' ? SystemBarsStyle.Dark : SystemBarsStyle.Light;
  SystemBars.setStyle({ style }).catch((e: unknown) => {
    console.warn('[systemBars] setStyle failed', e);
  });
}

export const systemBarStyles = createSystemBarStyleStack(applyToAndroid);

/**
 * 畫面開著（active 為 true）時，把系統列換成適合 background 的圖示顏色；關掉或元件拿掉時自動換回。
 * 例：深色的全螢幕畫面用 useSystemBarStyle('dark')。
 */
export function useSystemBarStyle(background: SystemBarBackground, active = true): void {
  useEffect(() => {
    if (!active) return;
    const token = systemBarStyles.push(background);
    return () => {
      systemBarStyles.remove(token);
    };
  }, [background, active]);
}
