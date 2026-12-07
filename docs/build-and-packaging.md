# 打包說明

裝套件（`npm install`）、打包電腦版（`npm run build`）和手機正式版（`npm run android:release`）時要知道的事，以及為什麼這樣設定。

## 1. 所有套件都列在「開發用」清單

`package.json` 裡只有 `devDependencies`（開發時才需要的套件），沒有 `dependencies`（正式執行時需要的套件）。

- **為什麼**：畫面和主程序用的套件（例如雲端用的 `webdav`）在 `vite build` 時就已經被打包進 `dist/` 和 `dist-electron/`，執行時不需要 `node_modules`。electron-builder 會把 `dependencies` 裡的套件整包塞進安裝檔，多約 50 MB 用不到的東西。
- **主程序的套件會被打包進去**：`vite-plugin-electron` 只把 `electron` 和 Node.js 內建模組（例如 `fs`、`path`）留在外面，其他套件一律打包進 `dist-electron/`。確認方法：打包後看 `dist-electron/*.js` 開頭的 `import`，只能出現 `electron` 和 Node 內建模組。
- **新增套件一律用 `npm install -D 套件名稱`**。唯一例外是原生模組（裡面有 `.node` 檔、要針對作業系統編譯的套件），它沒辦法被打包進 JS 檔；真的需要時放進 `dependencies`，並重新確認打包版能啟動。
- 不要寫死 `@rollup/rollup-win32-x64-msvc` 這類作業系統專用套件：Rollup 會自動裝對應的版本，寫死反而讓其他作業系統裝不起來。

## 2. npm 12 的兩個限制

npm 從 12 版開始預設更嚴格，這個專案已經設定好，直接 `npm install` 就可以。

### 不下載「直接指向 git 儲存庫」的套件

- **症狀**：`npm install` 失敗，訊息是 `EALLOWGIT`、`Fetching packages of type "git" have been disabled`。
- **原因**：electron-builder 間接用到 `@electron/node-gyp`，它在 `package-lock.json` 裡記的來源是 GitHub 上一個固定版本，不是 npm 套件庫。
- **設定**：專案根目錄的 `.npmrc` 寫了 `allow-git=all`，只對這個專案生效。目前只有這一個套件用到 git 來源，而且鎖定檔記了固定版本和檢查碼。把 electron-builder 升到改用一般 npm 套件的新版後，就可以拿掉這行。

### 套件的安裝腳本預設不執行

- npm 12 預設擋下所有安裝腳本，只執行 `package.json` 的 `allowScripts` 允許的。
- `electron` 沒有安裝腳本，第一次用到時才自動下載 `electron.exe`。下載中斷、出現「Electron failed to install correctly」時，刪掉 `node_modules\electron` 再 `npm install`。
- `esbuild`、`electron-winstaller` **不允許**：esbuild 的安裝腳本只是檢查和加速，不跑也能建置；electron-winstaller 是這個專案沒用到的 Squirrel 安裝格式。
- `npm install-scripts ls` 可以列出還沒決定要不要允許的安裝腳本。
- 用 npm 11 以前的版本時，`.npmrc` 和 `allowScripts` 可能被忽略或出現「不認得的設定」警告，不影響安裝。

## 3. 打包時解壓 winCodeSign 失敗

- **症狀**：`npm run build` 在 electron-builder 階段失敗，訊息有 `Cannot create symbolic link`，路徑是 `%LOCALAPPDATA%\electron-builder\Cache\winCodeSign\...\darwin\...\libcrypto.dylib`。
- **原因**：electron-builder 要用 winCodeSign 工具包裡的 rcedit 幫 `LifeSync.exe` 寫入圖示、版本與版權資訊。工具包裡有兩個 macOS 用的符號連結，Windows 預設只有系統管理員或開了「開發人員模式」才能建立，所以解壓失敗。這兩個檔在 Windows 上用不到。
- **解法一（建議）**：Windows 設定 → 系統 → 開發人員專用 → 打開「開發人員模式」。
- **解法二**：手動把工具包解壓到 electron-builder 的快取資料夾，跳過那兩個符號連結；electron-builder 看到快取已經在就不再解壓。在 Git Bash 執行：

  ```
  cd "$LOCALAPPDATA/electron-builder/Cache/winCodeSign"
  # 任選一個之前下載失敗留下的 .7z（檔名是一串數字，內容都一樣），或從
  # https://github.com/electron-userland/electron-builder-binaries/releases/download/winCodeSign-2.6.0/winCodeSign-2.6.0.7z 下載
  "<專案資料夾>/node_modules/7zip-bin/win/x64/7za.exe" x 某個數字.7z -owinCodeSign-2.6.0 '-x!darwin/10.12/lib/libcrypto.dylib' '-x!darwin/10.12/lib/libssl.dylib'
  ```

  `<專案資料夾>` 換成專案的完整路徑（用 `/` 分隔）。解壓完成後，那些數字名稱的 `.7z` 和資料夾都是失敗留下的，可以刪掉。
- **不建議**在 `package.json` 關掉 `signAndEditExecutable`：能繞過錯誤，但 `LifeSync.exe` 會變成 Electron 預設圖示，也沒有產品名稱、版本和版權資訊。
- electron-builder 不能在 Git worktree 裡打包（worktree 的 `node_modules` 是連結，它會拒絕），要在主資料夾打包。

## 4. 打包版的檢查方法

打包完不要直接雙擊 `dist_electron\win-unpacked\LifeSync.exe`，那樣會讀寫真正的資料。先設定沙盒資料夾再開（PowerShell）：

```
$env:LIFESYNC_DATA_DIR = "沙盒資料夾"; $env:LIFESYNC_DEBUG = "1"; & "dist_electron\win-unpacked\LifeSync.exe"
```

- `LIFESYNC_DATA_DIR`：資料、Electron 自己的設定、「只能開一個」的鎖都換到這個資料夾，就算安裝版開著也不受影響。
- `LIFESYNC_DEBUG=1`：把畫面的錯誤訊息（包括 CSP 網頁安全規則擋下的東西）印到終端機。

## 5. Electron 版本（要定期升級）

- 版本號寫死（`"electron": "45.5.0"`，前面沒有 `^`），升級一定是刻意的。
- **官方只維護最新的 3 個大版本**，大約每 8 週出一個，所以每半年左右要升一次。
- **升到 46 之前一定要先改**：`electron/main.ts` 用的同步版 `safeStorage.isEncryptionAvailable`／`encryptString`／`decryptString`（把雲端密碼等秘密交給 Windows 加密）在 46 會被拿掉，要改成非同步版 `isAsyncEncryptionAvailable`／`encryptStringAsync`／`decryptStringAsync`（官方說用同一把系統金鑰，舊的加密字串照樣解得開）。`electron/storage.ts` 讀檔、存檔時的加密是同步呼叫，要連同存檔流程一起改成非同步。
- 選檔案、選資料夾的視窗：Electron 43 起沒給起始位置時一律從「下載」開始，Windows 也不再記上次的位置。所以 `electron/main.ts` 自己記住這次執行期間上次選的資料夾，第一次從「文件」開始。
- **大版本升級的步驟**：

  ```
  npm install -D --save-exact electron@新版本
  ```

  然後先看官方的破壞性變更（https://github.com/electron/electron/blob/main/docs/breaking-changes.md）對照程式碼，再跑 `npm test`、`npm run lint`、`npm run typecheck`、`npm run build`、`npm run unused-images:e2e`、`npm run activation:e2e`，用第 4 節的方法開打包版，並照[手動檢查清單](manual-checks.md)的「發版前冒煙檢查」看主要功能。

## 6. 手機正式版的簽名和打包

Android 只讓**同一把金鑰簽名**的新版蓋過舊版安裝，所以正式版（`com.lifesync.app`）用一把固定、只存在專案以外的金鑰簽名。R8／程式壓縮不開：Capacitor 外掛靠名字找類別，壓縮後可能找不到。

### 版本號

- 電腦和手機都照 `package.json` 的 `version`。電腦安裝檔叫 `LifeSync Setup <版本>.exe`。
- Android 的 `versionName` 就是這個版本號；`versionCode`（Android 判斷新舊的整數）＝主版號×10000＋次版號×100＋修訂號，例如 0.1.0 是 100、1.0.0 是 10000。次版號、修訂號超過 99 會被拒絕（`android/app/build.gradle` 和 `scripts/android-signing.ts` 的 `versionCodeFor` 同一個算法，有測試對照）。
- 只能往上加：Android 不讓 `versionCode` 比較小的版本蓋過去安裝。手機上裝過 `versionCode` 比較大的測試版時，要先解除安裝（手機上沒同步的資料會不見）。

### 建立金鑰：`npm run android:keystore`（只做一次）

- **要先問過用戶才執行**：這把金鑰就是正式版 App 的身分。
- 產生 RSA 4096、別名 `lifesync`、有效 36,500 天的 PKCS12 金鑰檔，憑證上只寫 `CN=LifeSync`。用 Android Studio 內附的 Java（或 `JAVA_HOME`）裡的 `keytool`。
- 放在 `%USERPROFILE%\.lifesync-signing\`（`--dir <資料夾>` 或環境變數 `LIFESYNC_SIGNING_DIR` 可以換，測試用）：
  - `lifesync-release.jks`：金鑰。
  - `keystore.properties`：`storeFile`、`storePassword`、`keyAlias`、`keyPassword`。PKCS12 只能有一組密碼，所以兩個密碼是同一個 32 字隨機英數字。密碼經環境變數交給 keytool，不放在命令列上（別的程式看得到命令列）。
  - `fingerprint.txt`：憑證的 SHA-256 指紋（用 Node 從匯出的憑證自己算，不受 keytool 介面語言影響）和建立時間。
- 資料夾在專案裡、或三個檔有任何一個已經存在，一律拒絕；做到一半失敗只刪這次建立的檔。
- 建好後**馬上把整個資料夾備份到兩個這台電腦以外的地方**，三個檔都要（發布腳本要 `fingerprint.txt`，沒有就停）。弄丟就做不出能蓋過去安裝的更新，只能解除安裝再裝，手機上還沒同步的資料會不見。
- `.gitignore` 擋 `*.jks`、`*.keystore`、`keystore.properties`；就算這樣，也不要把資料夾搬進專案。
- 目前金鑰的 SHA-256 指紋（公開資訊，不是密碼）：`8A:C8:11:85:1B:F2:F7:BA:A8:2C:98:82:0D:12:9E:BD:DD:E6:B2:7E:66:31:0F:AB:7D:8D:4E:E5:DB:CF:E7:58`。`npm run android:release` 也會印出來。

### 打包正式版：`npm run android:release`

依序做（`scripts/android-release.ts`），任何一步失敗就停、不留下 APK：

1. 找簽名設定：環境變數 `LIFESYNC_SIGNING_PROPERTIES`，沒有就用 `%USERPROFILE%\.lifesync-signing\keystore.properties`；設定檔或它指的金鑰檔在專案裡就拒絕。讀金鑰旁邊的 `fingerprint.txt`，沒有就停。再確認 Android SDK 裡有 build-tools（apksigner、aapt2）。這些檢查都在建置前做完。
2. 刪掉上次 Gradle 留下的 APK（後面驗證的一定是這次做的）。
3. `npm run build:android`，帶 `LIFESYNC_ANDROID_CHANNEL=prod`：`vite.config.ts` 的 `includesAlarmTestPanel` 為假，正式版不含「鬧鐘紀錄與小測試」；建完檢查 `dist-android/assets` 裡沒有 `AlarmTestPanel-*` 檔。
4. `assembleProdRelease`（經過 `scripts/android-gradle.ts`）。簽名設定只掛在 `prod` flavor、只在有 `LIFESYNC_SIGNING_PROPERTIES` 時建立；沒有時只有打包 prod release 的工作會在 Gradle 規劃階段就失敗（中文訊息），其他工作照常。`prod` debug 和測試版（`dev`）用 debug 金鑰。
5. `apksigner verify --print-certs`：簽名有效、只有一個簽名者、憑證指紋等於 `fingerprint.txt` 記的那一把；不同就停（那個 APK 蓋不過手機上已經裝的正式版）。
6. `aapt2 dump badging`：App 代號是 `com.lifesync.app`，`versionName`、`versionCode` 和 `package.json` 對得上。
7. 複製到 `release\android\LifeSync-<版本>.apk`（`release/` 不進 Git），印出 APK 的 SHA-256。

要在模擬器看正式版的 debug 版（沒有正式簽名，只能連本機測試伺服器）：`$env:LIFESYNC_ANDROID_CHANNEL='prod'; npm run build:android; node scripts/android-gradle.ts assembleProdDebug`；之後要做測試版，先 `Remove-Item Env:LIFESYNC_ANDROID_CHANNEL`（或開新的 PowerShell），再跑一次 `npm run android:apk`（重新建置畫面）。正式版的 debug 版不要裝到用戶的手機：它用 debug 金鑰簽，裝了之後正式簽名的版本就蓋不過去。

測試版是 `npm run android:apk` → `android\app\build\outputs\apk\dev\debug\app-dev-debug.apk`（`com.lifesync.app.test`，這台電腦的 debug 金鑰）。
