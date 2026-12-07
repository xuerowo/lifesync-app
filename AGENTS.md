# AGENTS.md

給在這個專案工作的 AI 代理。用戶看的說明在 [README](README.md)。

## 先讀

- [README](README.md)：功能、資料放在哪裡、怎麼啟動。
- [開發說明](docs/development.md)：沙盒、假雲端、測試指令、資料夾說明。
- 和任務有關的 `docs/`：[決策紀錄](docs/decisions.md)、[手機同步設計](docs/mobile-sync-design.md)、[打包說明](docs/build-and-packaging.md)、[TypeScript 說明](docs/typescript.md)、[用詞規範](docs/wording.md)、[手動檢查清單](docs/manual-checks.md)。
- `docs/pitfalls.md`：只在維護者本機（被 `.gitignore` 擋著），有就讀。

## 指令

```bash
npm test              # 自動測試
npm run typecheck     # 型別檢查
npm run lint          # 程式碼檢查，要維持 0 個問題
npm run build         # 打包電腦版
npm run sandbox       # 在暫存資料夾開一份獨立的資料
npm run mock-webdav   # 本機假雲端
```

端到端測試（`activation:e2e`、`unused-images:e2e`、`phone:e2e`、`phone:pomodoro-e2e`）見[開發說明](docs/development.md)「檢查與測試」。

## 紅線

- **不碰真實資料**：測試一律用沙盒（`LIFESYNC_DATA_DIR`）。不要直接開 `dist_electron\win-unpacked\LifeSync.exe`，也不要讀寫安裝版的 `%APPDATA%\lifesync-app\data\`。
- **不連真的雲端**：雲端測試只連 `npm run mock-webdav`。
- **手機只動測試版、只用模擬器**：自動測試只操作 `com.lifesync.app.test`；實體手機和正式版 `com.lifesync.app` 由用戶自己操作。
- **建立簽名金鑰（`npm run android:keystore`）前先問用戶**：那把金鑰就是正式版 App 的身分。
- **秘密不進 Git**：金鑰、`keystore.properties`、密碼、`data/`。
- **新增套件用 `npm install -D`**（原因見[打包說明](docs/build-and-packaging.md)第 1 節）。

## 寫法

- TypeScript 規則見 [TypeScript 說明](docs/typescript.md)；畫面文字、錯誤訊息、確認視窗照[用詞規範](docs/wording.md)。
- 改畫面文字時，一起搜尋 `scripts/*e2e*.ts` 裡比對的字串。
- 程式註解要指向文件時，用下表左欄的名稱，不寫路徑。

## 註解裡的文件名稱

| 註解裡寫的 | 在哪裡 |
|---|---|
| 決策紀錄 | `docs/decisions.md`（「決策紀錄 Q13」等編號就是那份裡的同名條目） |
| 手機同步設計（第 N 節） | `docs/mobile-sync-design.md` |
| 手動檢查清單（「F2」等） | `docs/manual-checks.md` |
| 打包說明 | `docs/build-and-packaging.md` |
| TypeScript 說明 | `docs/typescript.md` |
| 用詞檢視 | 現行規則在 `docs/wording.md` |
| 第 N 階段計畫、第 N 階段計畫修訂、第 1 階段計畫草稿、手機版計畫、手機版第 0 階段結果、正式啟用指南 | 手機版開發時的計畫與紀錄，已完成，只存在維護者本機的 `agent-work/archive/mobile-app-2026-11/`。現在仍有效的內容已寫進 `docs/mobile-sync-design.md` 和 `docs/decisions.md` |

註解裡的修訂編號字母對應的階段：A＝第 1、B＝第 2、E＝第 3、D＝第 4、C＝第 5、F＝第 6 階段（例如「A37」是第 1 階段計畫修訂第 37 條）。`S`、`P`、`G`、`Z`、`E` 加數字也可能是各階段計畫或端到端測試的情境編號。

## 改了什麼要更新哪份文件

| 改了 | 更新 |
|---|---|
| 用戶看得到的功能、操作方式 | README；自動同步相關也更新 `docs/auto-sync-guide.md` |
| 為什麼這樣做的決定、評估後不做的事 | `docs/decisions.md` |
| 同步、圖庫、手機版的做法 | `docs/mobile-sync-design.md` |
| 自動測試做不到、要人確認的行為 | `docs/manual-checks.md` |
| 指令、測試工具、資料夾 | `docs/development.md`，必要時 README「開發」 |
| 套件、打包、Electron 或簽名 | `docs/build-and-packaging.md` |
| 畫面用詞 | `docs/wording.md` |

文件只寫現在仍然成立的內容，不寫修改經過。
