// Capacitor：把同一套畫面包成 Android App（跟 Electron 包成 Windows 程式是同一個概念）。
// 畫面先用 `npm run build:android` 建置到 dist-android/（不含 Electron 外掛，也不會動到電腦版用的 dist/），
// 再由 `cap sync android` 複製進 android/ 專案。
// 測試版（dev）和正式版（prod）的 App 代號、名稱寫在 android/app/build.gradle 的 productFlavors，不在這裡。
import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  // 正式版的代號；測試版在 build.gradle 加上 .test，兩個 App 可以同時裝、資料互不相干
  appId: 'com.lifesync.app',
  appName: 'LifeSync',
  webDir: 'dist-android',
  // 不把外掛呼叫寫進 Android 的系統紀錄（logcat）。預設在 debug 版會寫，而且每次存檔都會把整份資料檔內容寫進去。
  // 要看畫面的錯誤訊息，用電腦的 Chrome 打開 chrome://inspect（debug 版可以檢查 App 裡的畫面）。
  loggingBehavior: 'none',
  plugins: {
    SystemBars: {
      // 狀態列、手勢列的位置由 App 自己處理（android/.../ui/EdgeInsets.kt）：畫面一律畫到系統列底下，
      // 不分 WebView 版本都注入 --safe-area-inset-*。Capacitor 自己的做法在 WebView 140 以前是原生留白，
      // 露出灰白底色，不是 App 的顏色（第 2 階段計畫 D9）。
      insetsHandling: 'disable',
      // 'LIGHT' 指「淺色背景用的樣式」＝深色圖示（Capacitor 8.6.2 SystemBars.java：
      // setAppearanceLightStatusBars(!style.equals("DARK"))）。系統開深色模式也一樣，因為 App 永遠是淺色畫面；
      // 深色的全螢幕畫面（抽卡、看大圖、專注結算）打開時由 src/platform/systemBars.ts 暫時換成淺色圖示。
      style: 'LIGHT',
    },
  },
};

export default config;
