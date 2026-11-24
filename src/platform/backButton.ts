// Android 返回鍵（含手勢返回）。
// 暫時做法：按返回就把 App 縮到背景（不會關掉、資料和計時都不受影響）。
// 沒有這段的話，Capacitor 預設什麼都不做，用戶會以為當機。
// 完整的順序（先關開著的視窗、再回上一個分頁、最後才離開）在手機版第 2 階段做，見手機版計畫。

import { App } from '@capacitor/app';
import { detectPlatform } from './detect.ts';

export function installBackButton(): void {
  if (detectPlatform() !== 'capacitor') return;
  void App.addListener('backButton', () => {
    void App.minimizeApp();
  });
}
