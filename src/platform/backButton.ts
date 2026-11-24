// Android 返回鍵（含手勢返回）。
// 先交給返回鍵登記表（backStack.ts）：關最上面的視窗、退回第一個小分頁、退回「維度」；
// 都沒得退時才把 App 縮到背景（不會關掉，資料和計時都不受影響）。
// 沒有這段的話，Capacitor 預設什麼都不做，用戶會以為當機。
// 只有 Android 會裝這個監聽；電腦版和瀏覽器不讀登記表，行為不變。

import { App } from '@capacitor/app';
import { detectPlatform } from './detect.ts';
import { backStack } from './backStack.ts';

export function installBackButton(): void {
  if (detectPlatform() !== 'capacitor') return;
  void App.addListener('backButton', () => {
    if (!backStack.handleBack()) void App.minimizeApp();
  });
}
