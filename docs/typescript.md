# TypeScript 說明

LifeSync 的程式全部用 TypeScript（在 JavaScript 上加「型別」：先寫清楚每個資料長什麼樣子，寫錯時在執行前就會被檢查出來）。只有工具自己的設定檔（`eslint.config.js`、`tailwind.config.js`、`postcss.config.js`）維持 JavaScript，它們由各自的工具讀取。

## 為什麼用 TypeScript

- 資料檔（`lifesync-data.json`）欄位多，還要兼容舊版格式；「停止的任務」這類規則靠欄位組合判斷，用型別寫清楚比只靠註解可靠。
- 手機版和電腦同步同一份資料，兩邊共用同一份型別定義。
- 改欄位名稱時，用到的地方都會被標出來，不會漏改。
- 自動測試抓「做出來的結果對不對」，型別檢查抓「打錯字、漏處理沒有資料的情況、傳錯參數」，兩者互補。

## 檢查指令

- `npm run typecheck`：型別檢查（`tsc -b`）。`npm run build` 也會先跑它，型別有錯就不打包。
- `npm run lint`：程式碼檢查（ESLint）。`npm test`：自動測試（Vitest）。

## 設定檔

| 檔案 | 管哪些程式 | 環境 |
|---|---|---|
| `tsconfig.base.json` | 三份共用的選項 | — |
| `tsconfig.app.json` | `src/`（畫面） | 瀏覽器 |
| `tsconfig.node.json` | `electron/`、`server`、`scripts/`、設定檔 | Node |
| `tsconfig.test.json` | `tests/` | 兩者都有（測試會用到兩邊的程式） |
| `tsconfig.json` | 只把上面三份串起來 | — |

TypeScript 用 6.0 版：7.0 版（改用 Go 重寫的版本）目前 `typescript-eslint` 還不支援。

## 寫法規則

1. **相對路徑的 import 要寫副檔名**：`import { x } from './a.ts'`、`'./View.tsx'`。
   原因：瀏覽器模式的 `server`、`scripts/` 直接用 Node 執行 TypeScript（Node 22.18 起內建，會把型別直接刪掉再跑），Node 不會自己把 `.js` 換成 `.ts`。全專案統一寫法，就不用記哪些檔案例外。
2. **只用「刪掉型別就能跑」的語法**（設定裡的 `erasableSyntaxOnly`）：不用 `enum`、`namespace`、建構子參數屬性（`constructor(private x)`）。需要列舉時用 `as const` 的物件或字串聯集。
3. **只拿來當型別的 import 要寫 `import type`**（設定裡的 `verbatimModuleSyntax`），例如 `import type { SubTask } from '../types/data.ts'`。
4. **從檔案、網路、使用者輸入拿到的內容一律先當成 `unknown`**，經過 `normalizeData`（或對應的檢查函式）之後才是 `LifeSyncData`。不要直接宣告它是某個型別。
5. **不用 `any`**。不知道是什麼就用 `unknown` 再判斷。真的必須強制轉型（`as`）或用 `!` 時，旁邊寫一句為什麼這樣是安全的。
6. 測試也寫成 `.ts`／`.tsx`。

## 主程序、server、腳本要注意的地方

- **`electron/preload.ts` 只能用 `require('electron')`，不能改成 `import`。** 專案是 ES 模組，建置後的 preload 也是 ES 格式；`require` 會原樣留下，`import` 卻會被輸出成 `import` 語句，而沙盒裡的 preload 不支援，視窗會拿不到 `window.electronAPI`。型別用 `import type` 拿（建置時整行刪掉）。建置後可以看 `dist-electron/preload.js` 開頭是不是 `require("electron")` 確認。
- **`catch` 到的錯誤用 `nodeError(e)`（`electron/nodeError.ts`）讀 `message`、`code`。** TypeScript 裡 catch 到的東西是 `unknown`；這裡會丟錯的都是 Node 或 webdav 的錯誤，`nodeError` 只改型別、不改值，執行起來和直接寫 `e.message` 一樣。
- **IPC 處理程序（`ipcMain.handle`、`ipcMain.on`）的參數和回傳值，用 `src/types/electronApi.ts` 的型別標註。** 主程序回傳的格式和畫面以為的不同時，型別檢查會報錯。
- 執行方式：`node server.ts`、`node scripts/xxx.ts`（`npm run server`、`npm run sandbox` 也是）。Node 會直接刪掉型別再跑，不需要先編譯。

## 型別放哪裡

- 資料檔的格式：`src/types/data.ts`（`LifeSyncData` 和裡面每種資料）。
- 主程序提供給畫面的功能（`window.electronAPI`）：`src/types/electronApi.ts`。`electron/preload.ts` 寫成 `const electronAPI: ElectronAPI = { … }`，少一個功能、多一個或格式不對，型別檢查都會報錯。
- 資料中心（`useAppData()` 回傳的內容）：`src/contexts/useAppData.ts`。畫面元件從這裡 import `useAppData`，不要從 `AppDataContext.tsx` import。
- `App` 傳給各頁面的編輯狀態（正在編輯的計畫、抽卡紀錄……）：`src/types/ui.ts`。

## 要注意的地方

- **需要 Node 22.18 以上**（`package.json` 的 `engines`）：`npm run server`、`npm run sandbox`、`npm run build` 都直接用 Node 執行 `.ts` 檔，舊版 Node 會出現看不懂的錯誤。目前測過的是 Node 24.20。
- **型別寫得比實際資料嚴格時，改型別，不要到處加 `as`。** 例如舊資料、補登的紀錄可能缺欄位，就在 `data.ts` 把那個欄位標成可以沒有（`?`），再讓用到的地方照原本的防呆寫法處理。
- **沒用到的變數和 import（包括 `import type`）由型別檢查抓**（`tsconfig.base.json` 的 `noUnusedLocals`），`npm run typecheck` 會報錯。ESLint 的 `no-unused-vars` 忽略大寫開頭的名字，抓不到型別名稱。
- 測試環境（Vitest）用的是新的 JSX 轉換，`.tsx` 檔不需要為了測試 `import React`。

