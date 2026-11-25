import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import electron from 'vite-plugin-electron'
import renderer from 'vite-plugin-electron-renderer'
import type { Plugin } from 'vite'

// LIFESYNC_NO_ELECTRON=1：只啟動網頁（瀏覽器模式，搭配 server.ts），不建置也不開啟 Electron
const noElectronEnv = process.env.LIFESYNC_NO_ELECTRON === '1'
// `vite build --mode android`（npm run build:android）：給 Android App 用的畫面，
// 不含 Electron 外掛，輸出到 dist-android/（capacitor.config.ts 的 webDir），不會蓋掉電腦版的 dist/
const ANDROID_MODE = 'android'
const ANDROID_OUT_DIR = 'dist-android'

// 手機畫面給測試版還是正式版（第 6 階段計畫 S12）。兩個 App 共用同一份 dist-android，所以要在建置時決定：
// - 沒設定或 'dev'（npm run build:android、npm run android:apk）：測試版，包含「鬧鐘紀錄與小測試」
// - 'prod'（npm run android:release 會自動設）：正式版，不包含那個畫面（連檔案都不產生）
// 要自己做正式版的 debug 版來檢查時：PowerShell 先 $env:LIFESYNC_ANDROID_CHANNEL='prod'，再 npm run build:android
const ANDROID_CHANNEL_ENV = 'LIFESYNC_ANDROID_CHANNEL'

/** 這次建置要不要包含「鬧鐘紀錄與小測試」：只有手機測試版要 */
export function includesAlarmTestPanel(mode: string, env: NodeJS.ProcessEnv): boolean {
  const channel = env[ANDROID_CHANNEL_ENV]
  if (channel !== undefined && channel !== '' && channel !== 'dev' && channel !== 'prod') {
    throw new Error(`${ANDROID_CHANNEL_ENV} 只能是 dev 或 prod，現在是：${channel}`)
  }
  return mode === ANDROID_MODE && channel !== 'prod'
}

// 內容安全政策（CSP）：規定頁面只能載入程式自己的東西，不能連到外部網站。
// 只在打包（vite build）時加入；開發模式的 Vite 熱更新需要內嵌腳本，加了會壞。
// - style-src 要允許 'unsafe-inline'：App.tsx、MultiRewardReveal.tsx 有 <style> 標籤，framer-motion 也會動態插入 <style>
// - img-src 要允許 data: 與 blob:：圖片是由主程序讀成 data: 網址再顯示
// - 沒有使用外部字型，字型只允許自己與 data:
// 瀏覽器模式（LIFESYNC_NO_ELECTRON=1）的建置也套用同一份：它只呼叫同一個網站的 /api，政策同樣適用。
// Android 版也套用：畫面和 Capacitor 外掛溝通走 App 內建的通道，不是網路連線，不受 connect-src 限制。
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
].join('; ')

const injectCsp = (): Plugin => ({
  name: 'lifesync-inject-csp',
  apply: 'build',
  transformIndexHtml() {
    return [
      {
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: CONTENT_SECURITY_POLICY },
        // 必須放在所有 <script> 之前才會生效
        injectTo: 'head-prepend',
      },
    ]
  },
})

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const isAndroid = mode === ANDROID_MODE
  const noElectron = noElectronEnv || isAndroid
  return {
    // 打包版用 file:// 載入 dist/index.html，資源必須用相對路徑
    base: './',
    // 只換這一個名稱，程式裡讀 import.meta.env.LIFESYNC_ALARM_TEST_PANEL 的地方建置後變成固定的 'true' 或 'false'
    //（src/platform/buildInfo.ts 的 ALARM_TEST_PANEL_IN_BUILD）
    define: {
      'import.meta.env.LIFESYNC_ALARM_TEST_PANEL': JSON.stringify(String(includesAlarmTestPanel(mode, process.env))),
    },
    ...(isAndroid ? { build: { outDir: ANDROID_OUT_DIR } } : {}),
    plugins: [
      react(),
      injectCsp(),
      ...(noElectron
        ? []
        : [
            electron([
              {
                // Main-Process entry file of the Electron App.
                entry: 'electron/main.ts',
              },
              {
                entry: 'electron/preload.ts',
                onstart(options) {
                  // Notify the Renderer-Process to reload the page when the Preload-Script build is complete,
                  // instead of restarting the entire Electron App.
                  options.reload()
                },
              },
            ]),
            renderer(),
          ]),
    ],
    server: {
      proxy: {
        '/api': {
          // server.ts 只監聽 127.0.0.1；寫 localhost 可能被解析成 IPv6 的 ::1 而連不上
          target: 'http://127.0.0.1:3001',
          changeOrigin: true,
        }
      }
    }
  }
})
