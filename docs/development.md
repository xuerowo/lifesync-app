# 開發說明

給想修改程式的人。最基本的準備和指令在 [README](../README.md)「開發」；這份寫細節。

## 開發模式與瀏覽器模式

雙擊 `run.bat`（或 `npm run dev:all`）會同時開：

- 開發版的 LifeSync 視窗（`npm run dev` 只開這個）；
- 瀏覽器模式：用瀏覽器打開終端機上顯示的網址（通常是 `http://localhost:5173`）操作同一份資料。它只接受這台電腦自己的連線。

注意：

- 兩者寫的是同一個資料檔（專案的 `data\`），**不要兩邊同時修改**，後存的會蓋掉先存的。
- 瀏覽器模式不會在覆蓋前拍快照（確認視窗會直接說明），雲端密碼也直接存進資料檔、沒有加密。
- 開發版和安裝版共用 Electron 設定資料夾 `%APPDATA%\lifesync-app`，但資料檔不同；「只能開一個」只在打包版啟用。

## 沙盒：測試時不碰真實資料

沙盒在暫存資料夾建立一份獨立的資料再啟動程式。原理：程式啟動時有環境變數 `LIFESYNC_DATA_DIR` 就改用它指定的資料夾（資料、Electron 設定、「只能開一個」的鎖都換掉）。

```bash
npm run sandbox                          # 空白資料
npm run sandbox -- --copy-installed      # 複製一份安裝版的資料進來
npm run sandbox -- --copy <資料檔路徑>    # 複製指定的資料檔進來（原檔只讀不寫）
npm run sandbox -- --reuse <沙盒資料夾>   # 沿用之前的沙盒
npm run sandbox -- --browser             # 改用瀏覽器模式，可以和上面的參數一起用
npm run sandbox -- --built               # 改用建置好的版本開視窗，可以同時開好幾個沙盒
npm run sandbox -- --new-sync            # 打開新同步、連本機的假雲端
node scripts/dev-sandbox.ts --no-launch  # 只建立沙盒、印出資料夾位置，不開程式
npm run sandbox -- --built --debug-port 9301   # 讓自動測試能從外面操作畫面
```

- 複製進來的資料會清掉雲端設定；只複製資料檔、不複製圖片，所以獎勵圖片會顯示不出來。沙盒用完不會自動刪除，位置會印在畫面上。
- 沙盒裡的雲端功能（包括舊的上傳、下載、圖庫）只准連這台電腦上的測試伺服器（`127.0.0.1`、`localhost`），連其他網址或被轉到其他網址時會被擋下（`electron/guardedWebdav.ts`）。
- `--built`：不開 vite 開發伺服器（同時開兩個會互相搶著寫同一份程式檔），改用建置結果開視窗，每個沙盒的資料和視窗設定各自分開，可以同時開兩個來測同步。
  - 程式比上次建置新時會先自動建置（不做型別檢查，型別要另外跑 `npm run typecheck`）；同時開好幾個時只有第一個會建置。
  - 建置結果會複製一份到沙盒的 `.app-build` 再開，之後重新建置不影響已經開著的視窗；要看新版就關掉重開。
  - 不能和 `--browser` 一起用。
- `--new-sync`：啟動時設 `LIFESYNC_NEW_SYNC=1`，用測試用的雲端設定打開新同步（`electron/syncIdentity.ts`、`electron/syncDavHandlers.ts`），優先於開關檔。只在沙盒裡有效。
  - 設定頁是測試用的畫面：多一塊「新同步（測試中）」（`src/components/Settings/NewSyncPanel.tsx`），可以看狀態、按「立即同步」、處理提醒、選「用雲端的」或「用這台的」、管理存檔點；舊的「雲端加密備份」卡片也還在。用戶的安裝版是「雲端」卡片加「自動同步」開關。
  - 連的是本機假雲端（下面的 `npm run mock-webdav`），設定放在系統暫存資料夾的 `lifesync-sync-test\config.json`，第一次用時自動建立（主密碼是隨機的測試值）。好幾個沙盒共用這一份，才能互相同步。
  - 沒加時和安裝版一樣看開關檔（沙盒的放在沙盒自己的 `.electron-userdata` 裡）。
- `--debug-port <連接埠>`：只能和 `--built` 一起用。開視窗時加 Electron 的 `--remote-debugging-port`（只聽這台電腦），自動測試可以透過 CDP（Chrome 的除錯協定）點按鈕、打字、讀畫面。
- `--no-launch`：只印出沙盒資料夾的路徑（說明文字印在另一個輸出），之後可以用 `--reuse` 開。用 `npm run` 執行時 npm 會多印幾行字，所以直接用 `node`。

## 本機測試 WebDAV 伺服器：不碰真正的雲端

```bash
npm run mock-webdav                       # 開在 http://127.0.0.1:8765/（Android 模擬器裡用 http://10.0.2.2:8765/）
npm run mock-webdav -- --root <資料夾>     # 沿用之前的資料夾（必須在系統暫存資料夾裡面）
npm run mock-webdav -- --no-copy-move     # 模擬不支援伺服器端複製、改名的雲端
```

故意製造問題（可以一次加好幾個；自動測試裡用 `faults` 選項或 `server.faults.add()`，寫法在 `scripts/mock-webdav.ts` 開頭）：

```bash
npm run mock-webdav -- --cut-put 4096               # 每次上傳收到 4096 個位元組就斷線
npm run mock-webdav -- --fail MOVE:once             # 第一次 MOVE 回 500；不加 :once 就每次都失敗
npm run mock-webdav -- --hide /sync/a.lsync         # 列資料夾時故意不列出這個檔（直接讀還是讀得到）
npm run mock-webdav -- --latency 500                # 每個請求都慢 0.5 秒
npm run mock-webdav -- --redirect /sync/a.lsync=http://example.com/x   # 叫 App 轉去別的網站（App 應該不跟著轉）
```

- 帳號 `lifesync-test`、密碼 `mock-only-not-a-real-password`，是寫死的測試值。只接受這台電腦自己的連線。
- Android 測試版只准連 `localhost`、`127.0.0.1` 和私人網段（`10.*`、`172.16.*`～`172.31.*`、`192.168.*`，模擬器連電腦用的 `10.0.2.2` 也在其中），其他一律擋下（`android/app/src/main/java/com/lifesync/app/webdav/`）。私人網段也包括區網裡的其他機器（例如 NAS），所以這只保證連不到外面的網路；測試時只填上面的測試網址。

兩個 `--new-sync` 沙盒交錯操作、同步完之後，檢查兩邊是不是真的一樣：

```bash
node scripts/sync-compare.ts <沙盒A> <沙盒B> --cloud <假雲端資料夾> --expect-tickets <自己算的券數>
```

比對兩邊資料檔（不含只屬於那台的欄位）、共用的同步資訊、假雲端上每台裝置的同步檔（用測試主密碼解開），只印出哪個位置不一樣和是非值，不印內容。全部一樣時最後一行是 `RESULT: identical`。

## 檢查與測試

```bash
npm test                     # 自動測試（Vitest，tests/）
npm run typecheck            # 型別檢查
npm run lint                 # 程式碼檢查（要維持 0 個問題）
npm run android:test         # Android 原生程式（Kotlin）的自動測試，在電腦上跑，不需要模擬器
npm run phone:e2e            # 手機測試版和電腦沙盒互相同步（要開著 Android 模擬器）
npm run phone:pomodoro-e2e   # 手機測試版的專注計時鬧鐘（要開著 Android 模擬器）
npm run activation:e2e       # 電腦版「自動同步」開關從頭到尾（沙盒＋假雲端；有一個情境要模擬器）
npm run unused-images:e2e    # 電腦版「清掉沒用到的圖片」（沙盒＋假雲端）
```

- 端到端測試（`scripts/*e2e*.ts`）照畫面文字找按鈕和提示，改畫面文字時要一起搜尋這些檔。
- 模擬器的測試只操作測試版（`com.lifesync.app.test`），正式版一律拒絕；只用模擬器，實體手機要另外明確允許。
- `activation:e2e` 自己開假雲端（`127.0.0.1:8766`）和沙盒，像用戶一樣打開開關，App 自己重開後接著測；全部在系統暫存資料夾。用法寫在 `scripts/activation-e2e.ts` 開頭。
- 屬性測試和同步隨機測試的分工見[決策紀錄](decisions.md)「測試策略」。
- 自動測試涵蓋不到、要親手確認的見[手動檢查清單](manual-checks.md)。

## 測試版和正式版

| | 電腦 | 手機 |
|---|---|---|
| 正式版 | `npm run build` 的安裝檔，資料在 `%APPDATA%\lifesync-app\data\` | `npm run android:release`，`com.lifesync.app`，連用戶自己的雲端 |
| 測試版 | `npm run sandbox`（資料在暫存資料夾） | `npm run android:apk`，`com.lifesync.app.test`，只能連本機假雲端，有「鬧鐘紀錄與小測試」 |

打包細節、簽名金鑰和 Electron 升級見[打包說明](build-and-packaging.md)。

## 清理資料裡的舊欄位（小心使用）

`scripts/clean-data.ts` 刪掉程式已經不用的舊欄位：成就的 `rewardRarity`、`rewardCount`，專注紀錄裡任務的 `isPriority`、`priorityOrder`、`learningOrder`。

```bash
node scripts/clean-data.ts --file <資料檔路徑>           # 只預覽，不寫入
node scripts/clean-data.ts --file <資料檔路徑> --apply   # 真的寫入
```

- `--apply` 會先在原檔旁邊複製一份 `<檔名>.before-clean-<時間>.json` 再寫入；刪掉的欄位只能靠這份還原。
- 執行前先關掉 LifeSync，不然程式下次存檔會把結果蓋回去。

## 資料夾說明

| 位置 | 內容 |
|---|---|
| `src/components/` | 各分頁的畫面 |
| `src/domain/` | 規則與計算，例如抽卡券、專注計時、完成計畫、停止任務；大多有自動測試 |
| `src/shared/` | 畫面和主程序共用的程式，例如預設資料、舊資料轉換、錯誤訊息 |
| `src/sync/` | 電腦和手機共用的同步核心（合併規則、雲端檔案格式） |
| `src/platform/` | 電腦、手機各自接上同步、圖庫的地方 |
| `src/contexts/`、`src/hooks/`、`src/utils/` | 資料狀態與其他共用程式 |
| `electron/` | 桌面程式的主程序；`storage.ts` 負責安全存檔與自動備份 |
| `android/` | Android 手機版的專案和原生程式 |
| `server.ts` | 瀏覽器模式用的本機資料伺服器 |
| `scripts/` | 沙盒、假雲端、端到端測試、打包等小工具 |
| `tests/` | 自動測試 |
| `docs/` | 說明文件 |
| `data/` | 開發模式的資料，不進 Git |

## 使用的技術

- **畫面**：React 19、Tailwind CSS、Framer Motion（動畫）、Lucide（圖示）、TypeScript（寫法見 [TypeScript 說明](typescript.md)）
- **桌面程式**：Electron 45，把畫面包成 Windows 程式，並負責讀寫硬碟
- **手機程式**：Capacitor 8，把同一套畫面包成 Android App；存檔、雲端連線、專注計時鬧鐘是 Kotlin 和 Java 寫的原生程式（`android/`）
- **建置與測試**：Vite、electron-builder、Vitest、fast-check、ESLint
- **瀏覽器模式的資料伺服器**：Express，只在開發時用
