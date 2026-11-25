// 這個 App 是不是測試版（com.lifesync.app.test，名稱「LifeSync 測試版」）。
// 測試版才顯示的東西（例如設定頁的「鬧鐘紀錄與小測試」）用這裡判斷；電腦版和瀏覽器一律不是。
import { App } from '@capacitor/app';
import { detectPlatform } from './detect.ts';
import { isTestAppId } from './alarmTest.ts';

let cached: Promise<boolean> | null = null;

export function isTestBuild(): Promise<boolean> {
  if (detectPlatform() !== 'capacitor') return Promise.resolve(false);
  cached ??= App.getInfo().then(info => isTestAppId(info.id), () => false);
  return cached;
}
