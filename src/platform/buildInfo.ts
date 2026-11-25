// 這個 App 是不是測試版（com.lifesync.app.test，名稱「LifeSync 測試版」）。
// 測試版才顯示的東西（例如設定頁的「鬧鐘紀錄與小測試」）用這裡判斷；電腦版和瀏覽器一律不是。
import { App } from '@capacitor/app';
import { detectPlatform } from './detect.ts';
import { isTestAppId } from './alarmTest.ts';

/**
 * 這次建置的畫面有沒有包含「鬧鐘紀錄與小測試」（第 6 階段計畫 S12）。
 * 建置時就決定（vite.config.ts 把 import.meta.env.LIFESYNC_ALARM_TEST_PANEL 換成固定的字）：
 * - 手機測試版（npm run build:android、npm run android:apk）：'true'，測試版 App 照舊顯示
 * - 手機正式版（npm run android:release 會設 LIFESYNC_ANDROID_CHANNEL=prod）、電腦版、瀏覽器：'false'，
 *   這時 SettingsView 連載入那個畫面的程式都沒有，打包工具會把那一塊整個丟掉，正式版 APK 裡不會有
 * 測試時沒有設定（undefined）＝不包含；tests/alarmTestPanelGate.test.tsx 用 vi.stubEnv 切換。
 */
export const ALARM_TEST_PANEL_IN_BUILD: boolean = import.meta.env.LIFESYNC_ALARM_TEST_PANEL === 'true';

let cached: Promise<boolean> | null = null;

export function isTestBuild(): Promise<boolean> {
  if (detectPlatform() !== 'capacitor') return Promise.resolve(false);
  cached ??= App.getInfo().then(info => isTestAppId(info.id), () => false);
  return cached;
}
