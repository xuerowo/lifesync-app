// 畫面現在跑在哪一種環境裡。
// - electron：Windows 電腦版（preload 提供 window.electronAPI）
// - capacitor：Android App（Capacitor 包起來的 WebView）
// - browser：一般瀏覽器（開發用的瀏覽器模式，資料經由 server.ts 的 /api）
//
// 注意：手機上不會有 window.electronAPI，也不要假造一個。畫面有些地方用「有沒有 electronAPI」
// 判斷是不是電腦版（系統對話框、焦點修正、雲端按鈕…），假造會讓它們以為自己在電腦上。

import { Capacitor } from '@capacitor/core';

export type PlatformKind = 'electron' | 'capacitor' | 'browser';

/** 判斷環境要看的東西（window 符合；測試時可以傳假的） */
export interface PlatformProbe {
  electronAPI?: unknown;
}

export function detectPlatform(
  target: PlatformProbe | undefined = typeof window !== 'undefined' ? window : undefined,
  isNativePlatform: () => boolean = () => Capacitor.isNativePlatform(),
): PlatformKind {
  if (target?.electronAPI) return 'electron';
  if (isNativePlatform()) return 'capacitor';
  return 'browser';
}
