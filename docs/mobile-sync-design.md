# 手機同步設計

電腦和手機自動同步（畫面上叫「自動同步」，程式裡叫「新同步」）的規則與實作，給開發用。使用者怎麼用見[自動同步使用說明](auto-sync-guide.md)，產品上的決定見[決策紀錄](decisions.md)。文中的 A、B、C、D、E、F、P、S 編號是當初各階段計畫裡那條決定的代號，只用來追來由（對照見 [AGENTS.md](../AGENTS.md)「註解裡的文件名稱」）。

用語：**紀錄**＝資料裡的一筆東西（一個任務、一筆完成紀錄、一個獎品…），每筆都有一個不會重複的編號 `id`（`crypto.randomUUID()`）。**清單**＝資料檔裡裝紀錄的陣列，例如 `subTasks`。**HLC**（混合邏輯時鐘）＝結合實際時間和計數器的時間戳記，兩台裝置時鐘差幾分鐘，先後順序也不會亂。**戳記**＝某個欄位最後一次被改的 HLC。

程式的位置：同步核心全在 `src/sync/`（純 TypeScript，不碰 React、檔案、網路，手機和電腦共用）；電腦版接上的部分是 `src/platform/desktopSync.ts`（畫面這一側的控制器）、`electron/storage.ts`（存檔）、`electron/syncIdentity.ts`（本機身分檔）、`electron/newSyncMain.ts`（關窗前同步、本機存檔點、測試用雲端設定）、`electron/syncDavHandlers.ts` 和 `electron/guardedWebdav.ts`（雲端連線），路徑規則在 `src/shared/syncDav.ts`。手機接上的部分（第 8 節）：`src/platform/phoneSync.ts`（用同一個控制器組出手機版）、`phoneSyncApi.ts`（手機版的「主程序」）、`phoneStorage.ts`（存檔）、`phoneIdentity.ts`、`phoneSavepoints.ts`、`phoneSyncTransport.ts`，原生的在 `android/app/src/main/java/com/lifesync/app/` 的 `files/`、`secure/`、`ui/`、`webdav/`；電腦和手機共用的存檔規則在 `src/shared/storageRules.ts`。會扣券的動作是 `src/domain/taskActions.ts` 的純函式。

## 什麼時候打開、已知限制

- 電腦版的新同步在兩種情況下打開（第 10 節）：沙盒加 `--new-sync`（測試設定，只連本機的假雲端），或用戶在設定頁「雲端」卡片打開「自動同步」開關（寫本機開關檔，用用戶自己的雲端設定，第 7 節「電腦版的開關」）。沒打開時和改版前的行為一樣。手機一律用新同步（手機沒有舊的同步方式）：測試版只連電腦上的假雲端，正式版連用戶自己填的雲端。
- 怎麼驗證：隨機收斂測試（`tests/syncConvergence.test.ts`）、存檔層級的隨機測試（`tests/syncSessionRandom.test.ts`）、`scripts/sync-compare.ts` 比對兩個沙盒、模擬器上的 `npm run phone:e2e`（同步 S、圖庫 G、完整備份 Z 情境）和 `npm run phone:pomodoro-e2e`（鬧鐘 E 情境）。自動測試做不到的（真的存檔／開檔視窗、相片挑選器、實機、正式版雲端設定表單、鬧鐘音量 0）在[手動檢查清單](manual-checks.md)。
- **已知限制**（接受或很少發生）：
  - **同一個扣券動作在兩台各做一次，券扣兩次**：兩台在同步前都撤銷了同一筆完成、或都刪了同一個任務。決定不偵測、不提示（A8）；刪除記號仍分裝置記，以後要加提示不必改格式。反過來，兩台在同步前都撤銷了同一筆違反紀錄，紀錄只刪一次，券會加回兩次。
  - **身分檔被複製的那段時間**（例如把整個程式資料夾複製到另一台）：兩份用同一個裝置代號，偵測到之前其中一份的券數、完成次數增減會不見（A57）。
  - **救回的上層紀錄**（第 5 節）會留著，即使救它的那筆子紀錄之後被刪了（A57）。
  - **舊版程式改過資料＋資料檔壞掉＋離線「載入最近備份」**三件事同時發生時，那些舊版的修改如果其實已經同步出去，會重複算一次（A58）。
  - 開檔時「資料檔格式比這版新」的提醒只在新同步打開時顯示；沒打開時照舊讀進來、存檔時才擋（A24、A70）。
  - 手機加入雲端前的那份資料（`before-sync-join` 快照）和手機上其他快照、每日備份都存在 App 裡，用戶在手機上打不開；完整備份 zip 只放目前的資料和圖庫，不含 `backups/`。
  - 圖庫只增不減：雲端 `/LifeSync/gallery/` 和每台本機的圖庫都不會自動刪任何一張圖，刪掉獎品也不會（第 7 節「圖庫」）。新同步關著時，舊方式的圖庫（雲端根目錄 `/gallery/` 和電腦本機）可以用「清掉沒用到的圖片」手動清。
  - 手機上單張圖片的上限是 App 記憶體上限的 ¼（解密要整份讀進記憶體，第 8 節「圖庫（手機）」）。
  - App 開著時改手機的「顯示大小」，WebView 不跟著重排（主畫面宣告自己處理 `density` 變更），要把 App 從最近使用的 App 滑掉再打開。拿掉這個宣告會讓改顯示大小時重建畫面，可能丟掉打開的面板和還沒存的筆記，所以沒改。

## 1. 同步資訊放在哪裡、什麼時候蓋戳記

### 資料檔裡的 `_sync`

資料檔多一個頂層欄位 `_sync`（型別在 `src/sync/model.ts` 的 `SyncMetaLocal`）。存檔時用 `src/sync/size.ts` 的 `stringifyDataFile` 寫：資料照舊縮排，`_sync` 放最後、寫成一行（A34）。

| 欄位 | 內容 |
|---|---|
| `formatVersion` | 資料格式版本（`src/sync/format.ts` 的 `SYNC_FORMAT_VERSION`，目前 2；2 加了違反紀錄 `ruleViolations`）。這台開檔或換上新的同步資訊時，舊的版本號一律升到這版（`src/sync/session.ts` 的 `withCurrentFormat`），馬上存一次，之後寫出的資料檔、雲端檔都是新版本；還沒更新的裝置讀到就當成「格式太新」跳過、提示更新，所以每台要一起更新 |
| `dataSetId` | 這組資料的代號（16 個十六進位字元），第一次轉換時產生，同一組資料的所有裝置都一樣 |
| `deviceId` | 這台的裝置代號（12 個十六進位字元），雲端檔名也用它 |
| `saveNo` | 這台的存檔序號（見下面「本機身分檔」） |
| `clock` | 這台 HLC 的目前值 |
| `floor` | 轉換時的 HLC：沒有戳記的欄位當成這時候改的，所以戳記一開始是空的，檔案比較小 |
| `stamps` | 紀錄鍵 → 欄位鍵 → HLC（稀疏）。欄位鍵除了欄位名稱，還有 `@status`、`@pos`、`@revive`（第 2 節） |
| `created` | 紀錄鍵 → 建立時的 HLC（HLC 裡有建立的裝置，判斷「重複完成」用） |
| `pos` | 紀錄鍵 → 位置鍵（決定清單順序，第 2 節） |
| `deleted` | 紀錄鍵 → 裝置代號 → 刪除的 HLC（每台一格，A22；第 1 階段永遠不清，A12） |
| `counters` | 抽卡券、完成次數（第 3 節） |
| `retired` | 這台以前用過、被換掉的裝置代號（上傳，別台才知道是同一台） |
| `base` | **這台上次存檔時的資料內容**，不含 `_sync` 和只屬於這台的欄位（A29：密碼不會多存一份）。只在本機，不上傳 |

- 紀錄鍵是 `<集合>:<id>`（例如 `task:9b2…`）；不屬於任何清單的頂層欄位合成一筆 `@settings`；目標、卡池物件裡看不懂的非陣列鍵放在 `@extra:goals`、`@extra:lotteryPrizes`（A30，原樣保留、不刪）。沒有 `id` 或不是物件的舊項目用內容雜湊當鍵（`<集合>:#<雜湊>`），同一個集合裡重複的鍵從第二個起加 `~2`、`~3`（A31）。拆、組的程式在 `src/sync/index.ts`。
- 違反紀錄（`ruleViolations`）是自己一個集合，新的排前面（`violatedAt`）；不掛在準則底下，準則刪掉後紀錄照樣留著。準則違反一次扣幾張（`penaltyTickets`）是準則的一般欄位。
- **不同步的欄位**（只屬於這台，`src/sync/schema.ts` 的 `LOCAL_ONLY_TOP`）：`cloudConfig`、`rewardFolderPath`、`_sync` 本身。專注計時的狀態與設定本來就在 localStorage，不在資料檔；完成的專注紀錄（`pomodoroHistory`）會同步。
- `_sync` 只在資料檔和雲端檔裡，**不進畫面的 React 狀態**；匯入、還原進來的資料和匯出、上傳出去的資料都先去掉 `_sync`（`format.ts` 的 `stripSyncMeta`，`src/shared/cloudSecrets.ts` 的 `mergeIncomingData` 也會去掉）。要存的內容沒有 `_sync`、但資料檔上有時，存檔那一刻原封不動帶過去（`carryOverSyncMeta`，例如覆蓋前快照先存的畫面資料）。這三條不管新同步有沒有打開都有效。
- **格式版本保護一直開著**：資料檔的 `formatVersion` 比這版程式新（或 `_sync` 的樣子認不得）時照常讀進來，但存檔一律拒絕（`FORMAT_TOO_NEW`，`electron/storage.ts`）。

### 存檔時蓋戳記（`src/sync/diff.ts` 的 `stampChanges`）

每次存檔比對 `base` 和這次要存的內容，變了的地方蓋上同一個新的 HLC（一次存檔只走一次時鐘；完全沒變時什麼都不動）：

- 新建立的紀錄只記 `created`、給位置鍵，欄位等真的改了才蓋戳記（沒記的欄位戳記當成 `created`，再沒有就是 `floor`，`fieldStampOf`，A26）。
- 同步資訊認得、但 `base` 裡沒有的紀錄（整份還原、匯入把它帶回來）：所有欄位、`@status`、`@pos` 重新蓋戳記，`created` 保留原本的；有刪除記號的另外蓋 `@revive`（A27）。
- 改了的欄位蓋戳記；狀態組變了蓋 `@status`；換了清單時同一個 tick 也蓋 `@pos`；只調順序只蓋 `@pos`（A20）。
- `base` 有、這次沒有的紀錄：記這台的刪除記號，拿掉它的戳記和位置鍵（`created` 和計數器留著）。
- 只比有變的集合（畫面改資料都是淺層複製，沒動到的清單是同一個陣列，直接跳過）。實測：沒有變動時約 0.01 毫秒，開檔時整份比對約 2.4 毫秒（P3.5）。
- 所有改資料的地方（幾十個 `updateData`、`setData`）都不用動。

**開檔時也比對一次**（`src/sync/session.ts` 的 `SyncSession.fromLoaded`）：舊版程式、手動改檔、`scripts/clean-data.ts` 造成的變動在這時補蓋戳記；`base` 有、內容沒有的就是被舊版刪掉的，補刪除記號。

### 開檔、存檔的順序（`src/sync/session.ts`、`src/platform/desktopSync.ts`、`electron/storage.ts`）

- 畫面資料的「真相」放在控制器裡（`desktopSync.ts` 的 `screen`）：每次改資料都經過 `session.derive(prev, next)` 登記成上一份的後代（A1、A32）。存檔只接受「這一代、而且不比已存的舊」的資料物件，否則丟 `SyncSessionError`（`DATA_NOT_TRACKED`／`DATA_FROM_OLD_BASE`／`DATA_OLDER_THAN_BASE`）。原因：畫面的 `latestDataRef` 會落後、存檔 effect 抓的是排程當時的資料，舊物件拿去存會把新的變動改回去。
- 存檔排隊一次一個：**先**在本機身分檔把存檔序號加 1 並寫到磁碟 → `prepareSave(data, saveNo)` 蓋戳記 → 寫資料檔 → 寫成功、而且沒有被更新的寫入取代，才 `commit(seq)`。同步只上傳已經 commit 的狀態。
- 主程序（`electron/storage.ts`）收到帶 `_sync` 的寫入，如果裝置代號和資料檔上目前的一樣、存檔序號卻比較小（重新載入或關窗時，非同步存檔比同步存檔晚到），當成已被取代、不寫（A67），所以資料檔的序號不會倒退。
- 時鐘從「資料檔的 `clock`」和「身分檔的 `lastCommittedClock`」比較大的那個接著走（A55）：退回舊檔時，新的戳記不會比自己以前發出、上傳過的舊。
- 大小（A34、P3.5）：354 KB 的資料轉換後 668 KB（1.89 倍），模擬用 90 天後 976 KB（1.99 倍）；兩份真實資料的複本轉換後 642～725 KB。每次存檔約 1～2.5 毫秒。

### 本機身分檔與換代號（A4、A33、A51）

`electron/syncIdentity.ts`：Electron 的 userData 裡的 `lifesync-sync-device.json`（沙盒是 `沙盒資料夾\.electron-userdata\`），**不跟資料檔一起複製**。只在新同步打開時才建立、讀取；沒打開時 IPC 一律回 `NEW_SYNC_DISABLED`。內容：`v`、`deviceId`、`newSyncEnabled`（目前只是記錄，開關見第 10 節）、`saveNumber`、`lastCommittedClock`、`lastUploadedHash`、`serverOffsetMs`、`abandonedDataSets`（最多 50 個，第 4 節）。寫入一律同步（暫存檔 → fsync → 改名）。檔案壞了就改名保留、重建一個新代號的。手機是 `src/platform/phoneIdentity.ts`：同樣的格式和規則，非同步、經 `LifeSyncFiles` 原子寫入，放在 Android 的 `noBackupFilesDir`，沒有 `newSyncEnabled` 開關（第 8 節）。

開檔時身分檔讀不到（被鎖住、沒有權限），或要換的新代號寫不進去：不打開資料、不存檔，顯示讀檔失敗畫面（錯誤碼 `SYNC_IDENTITY_ERROR`），說明出問題的是身分檔、不是資料檔，只提供「重試」，不提供「載入最近一次自動備份」（`src/domain/loadError.ts` 的 `describeLoadError`）。從備份載入只換資料檔，身分檔照樣讀不到、寫不進去；存檔層也只在最近一次讀資料檔失敗時才准還原。兩種順序：身分檔讀不到時資料檔還沒讀（身分檔讀到一次就留在記憶體，之後不會再讀不到）；換代號寫不進去時資料檔已經讀了，可能是剛從備份換上的，這時畫面改說資料檔已經換成哪份備份、原檔改名保留在哪，不說「沒有被改動」。

**換代號**＝這台改用新的裝置代號，舊的記進 `retired`，舊代號那一格計數器不再改（舊的雲端檔照常當成別台合併）。多換一次沒有壞處，少換一次會掉資料。什麼時候換：

- 開檔時（`session.ts` 的 `decideRotation`）：沒有身分檔、資料檔的裝置代號或存檔序號和身分檔對不上（資料檔是複製來的、退回了舊檔），或「載入最近備份」強制換。新代號**先寫進身分檔**，才寫第一次資料檔（A33）。
- 同步時（`src/sync/engine.ts`）：雲端上「這台代號」的檔，存檔序號比身分檔大（`cloudSaveNoAhead`），或不是這台最後上傳的那份（雜湊不是 `lastUploadedHash`，也不是這次執行裡試著上傳過的，`cloudFileNotOurs`）。上傳前先記下雜湊，所以「伺服器其實換好了、卻回錯誤」不會誤判。這台的雲端檔壞了只會被蓋掉，不算換代號的理由。換了會出現提示「這台的資料換成了比較舊的一份……已經重新接上同步」（不講「同步身分」，用戶不必做什麼）。

## 2. 合併規則（`src/sync/merge.ts` 的 `joinDocs`、`src/sync/schema.ts`）

合併結果和參加的檔案順序、分組無關，同一份合併兩次結果不變，連清單順序和同步資訊都逐字相同。

- **欄位**：每筆紀錄的每個頂層欄位整個比戳記，大的贏（HLC 裡有裝置代號，不會同分；萬一戳記相同、值不同，比標準 JSON，結果仍固定，A41）。贏的那份沒有這個欄位，結果就沒有。所以抽卡紀錄的 `odds`、專注紀錄的 `timeline`、`lotteryProbability` 都是整組一起比，不會拼出加起來不是 100 的機率。
- **狀態組 `@status`**：「在哪個清單」和下面這些欄位一起變、一起比一個戳記，不然會拼出不可能的組合（例如一台完成計畫把任務收起來，另一台同時完成同一個任務）：
  - 計畫（`majorTasks` ↔ `archivedTasks`）：`completed`、`completedAt`
  - 任務（`subTasks` ↔ `archivedSubTasks`）：`completed`、`completedAt`、`stoppedAt`、`archivedWithPlanId`、`priorityOrderBeforeArchive`
  - 目標（`goals.{維度}` ↔ `archivedGoals`）：`indicatorId`、`completedAt`
  - 卡池獎品（`lotteryPrizes.{稀有度}` 之間）：只有清單。舊資料沒有 `id` 的卡池獎品，`normalizeData` 讀檔時補固定的 `legacy-稀有度-位置`，每台補的都一樣。
- **位置 `@pos` 自己一個戳記**，不在狀態組裡（A20）：一台只是拖曳調順序，絕不能蓋掉另一台同時做的完成、歸檔。
- **計數器**（`completionCount`、`lotteryTickets`）不比戳記，見第 3 節。`id` 不合併。
- **活著還是刪除**（A5、A39）：紀錄的「這一輩子」從 max(`created`, `@revive`) 算起，各份裡取最新的 L；刪除時間 D 是各裝置刪除記號裡最新的。**L 比 D 新才活著**。一般欄位的修改（重新編號、改名）再新也不會讓刪掉的紀錄復活；要復活只能靠整份還原、匯入蓋的 `@revive`，或第 5 節的「救回」。
- **只用最新這一輩子的版本**（A39）：只有這一輩子等於 L 的那幾份參加欄位的比較。復活等於整筆在那個時間重寫一次，比它舊的那一輩子的修改都作廢（這樣才符合結合律）。
- **清單順序**：不再是「照這台原本的順序」。每筆紀錄有一個位置鍵（`src/sync/positions.ts`，base-62 的分數索引：要插在兩筆之間就產生介於兩者之間的新鍵，其他紀錄不用改），每個清單照（位置鍵, 同分規則, 紀錄鍵）排序。同分規則：任務歷史、抽卡紀錄、專注紀錄依時間新的在前（兩台同時各加一筆在最前面會拿到相同的位置鍵）；其他用紀錄鍵。存檔時盡量沿用原本的鍵（保留最長的已排好的一段），已經照順序的不換鍵，不會每次存檔都蓋新戳記（A16）。計畫、任務的 `sortOrder` 是一般欄位，照上面的規則合併，畫面照它排。
- **時鐘**：標準 HLC，看到比自己大的一律採用（A3）。雲端檔的時鐘比本機超前一年以上，整個檔案不合併並提示（`absurdClockFile`）。伺服器回應的 `Date` 標頭只拿來提醒（差超過 5 分鐘，`clockSkew`），不修正時鐘。
- **合併的結果**：`dropped` 是被刪掉、底下卻還有活著的子紀錄的上層紀錄（完成紀錄 `taskId` → 任務、任務 `majorTaskId` → 計畫，可以連鎖），交給第 5 節救回。轉換前就有的刪除不算（A42）。

一次同步的計算在 `src/sync/applySync.ts`：先把還沒存的變動蓋戳記 → 時鐘看過每個雲端檔 → `joinDocs` → 整理（第 5 節）→ 整理改了的地方再蓋戳記 → 救回的紀錄改用固定的復活戳記（刪除時間後面緊接的 HLC，`revivalStamp`，兩台各自救回同一筆時戳記一模一樣，A40）→ 提示。結果怎麼裝進畫面見第 7 節的流程。

## 3. 抽卡券與完成次數（`src/sync/counters.ts`）

- **計數器**＝起始值 `b`＋各裝置自己那一格的累計：`lotteryTickets = b + Σ 各裝置的累計`。每格是 [累計, 最後一次改的 HLC]，每台只改自己那格，合併時每格取 HLC 比較新的，再相加，所以不會重複算或漏算。每個任務的 `completionCount` 同樣做法。
- 本機操作照舊改數字；存檔時看到數字變了，這台的格子加上「這次的值 − 計數器**目前的合計**」（A2、A28；不是跟 `base` 比，這樣被刪掉又還原的紀錄也會回到還原的值）。紀錄被刪除時歸零（之後被救回，完成次數才和留下來的完成紀錄對得上）。上次是數字、這次欄位整個不見了也歸零。不是有限數字的值不改計數器。起始值 0 不存。
- 同步不限制最小值（A13）。**券可以是負數**：券本來就一律照實扣（[決策紀錄](decisions.md)「欠券」），同步合併出負數也照樣保留。完成次數的 `clampCompletionCount` 選項（`src/domain/taskActions.ts`、`src/domain/taskHistory.ts`，預設 true＝最少到 0）只在新同步**已經開始**（狀態 `active`，不只是開關打開）時由 `src/contexts/AppDataContext.tsx` 傳 false（`syncClampOptions`）。抽獎本來就要求券數夠，負數時不能抽。
- 畫面：券是負數時獎勵庫顯示「欠 N 張」（`src/domain/newSyncText.ts` 的 `owedTicketsText`，滑鼠停上去有說明），這時不顯示可以改的數字；券是正數時照常可以改，改了就是「照差額加減」（計數器規則本來就是跟合計比）。完成次數在畫面上最少顯示 0（例如維度進度），資料裡照實記。
- 已經對不上的舊完成次數（不自動修正，見[決策紀錄](decisions.md) Q18）照轉換時的值當起始值。
- 已知限制：同一個扣券動作在兩台各做一次會扣兩次（見開頭「已知限制」，A8）。

## 4. 轉換只做一次；新裝置一律從雲端開始

由同步流程依**雲端的檔案清單**決定（`engine.ts` 的 `firstConnect`），不看解密出來的內容（S1-5）：

- **第一次轉換**：這台沒有 `_sync`，而且 `/LifeSync/sync/` 裡沒有任何裝置檔、也沒有 10 分鐘內的暫存檔（另一台正在上傳第一份，擋下 `cloudBusy`，A48）。`src/sync/convert.ts` 的 `convertLegacy`：產生 `dataSetId`；戳記一開始是空的（`floor`＝轉換時間）；券數、完成次數的現值當起始值；照現在的順序給位置鍵。整組資料只有這一次。舊資料同一個集合裡有重複的 `id`、或 `id` 不是字串，拒絕轉換（`LEGACY_DUPLICATE_IDS`、`LEGACY_UNSUPPORTED_IDS`，A9、A31；兩份真實資料都沒有這種情況）。
- **加入（新裝置、或還沒轉換的另一台）**：雲端有裝置檔時，**每個檔**都要讀得懂（檔頭正常、同一組資料、時鐘合理、主密碼解得開、沒超過 32 MB），才 `bootstrapFromCloud`：採用雲端那組的 `dataSetId`、起始值和所有同步資訊，自己絕不建立起始值（A48）。任何一個讀不懂就擋下（`wrongPassword`／`cloudUnreadable`／`formatTooNew`），絕不另建一組資料。換上前先拍快照（`backups\snapshot-…-before-sync-join`），這台原本的內容整個換成雲端的。裝置代號和雲端上已有的撞到就換一個。手機永遠走這條。
- **兩組不同的資料**（已轉換的這台遇到 `dataSetId` 不同的雲端檔，看明文檔頭就知道，不必主密碼）：整次同步擋下、不上傳，面板上請用戶二選一（`engine.ts` 的 `resolveDataSetConflict`，A49、A63）：
  - 「用這台的」：雲端上另一組的每個檔先複製到 `versions/`，確認複製出來的和原檔一模一樣（比 SHA-256）才刪原檔，然後照常同步。
  - 「用雲端的」：先讀懂雲端那組（規則同「加入」），再把雲端上不屬於那組的檔（包括這台原本那組）照上面的方式移到 `versions/`，移好了才換：拍快照 → 身分檔記下放棄的組（`abandonedDataSets`）並換新代號 → 換上雲端那組 → 存檔 → 同步。移到一半失敗就整個不換，下次再選一樣安全。之後雲端上萬一還留著放棄的組的檔，一律略過，不會又問一次、換回去。
  - 還沒轉換的這台遇到兩組：擋下，沒有選擇的路（A49）。
- 從 `lifesync_backup_e2ee.dat`、完整備份、JSON 匯入進來的資料，一律走第 6 節的整份還原，**絕不**建立新的起始值。

## 5. 合併後的整理（`src/sync/fixups.ts` 的 `postMergeFixups`）

兩台各自做的事單獨看都合理，合起來可能違反規則。整理是純函式、冪等，只在不符合規則時才寫，寫的值固定（不看時間、不看是哪台），整理改了的地方照常蓋戳記。照這個順序，2～6 重複到沒有變化為止（最多 5 輪，正常一輪；A45）：

1. **救回**被刪掉、但底下還有活著的子紀錄的上層紀錄（例如另一台在刪除前不知道的新完成紀錄、新任務）：放回原本的清單，提示「另一台裝置刪掉了『…』，但這台在那之後還改過它，所以先保留下來」（`keptAfterRemoteDelete`），讓用戶自己決定要不要再刪。刪除那台扣的券只含它當時知道的完成紀錄，所以券數仍然一致。
2. 同一個集合裡同一個 `id` 只留一份（進行中的清單優先，再照清單順序、位置）。
3. 一次性任務有留下來的完成紀錄 ⇒ 已完成（在 `archivedSubTasks`、`completed: true`、沒有 `archivedWithPlanId`）。只看轉換後建立、而且記的類型不是重複任務的完成紀錄（A44）。
4. 任務跟著計畫收起來 ⇔ 計畫已完成（[決策紀錄](decisions.md) Q13，兩個方向，A6）：進行中的任務屬於已完成的計畫 ⇒ 照 `archivePlan` 收起來，`completedAt` 用計畫的；跟著計畫 P 收起來的任務、P 卻在進行中 ⇒ 照 `restorePlan` 放回進行中（包括另一台後來才加的任務）。
5. 已歸檔的任務（`archivedSubTasks`）不是優先：`isPriority` false、`priorityOrder` 0（A21）。
6. 優先順位是 1..n、沒有缺號或重複，不是時照 `renumberPriorityTasks` 重新編號。
7. 每個維度超過 3 個目標（`MAX_GOALS_PER_INDICATOR`）：不刪任何一個，只提示（`goalsOverLimit`）；畫面原本的上限檢查照舊，降到 3 個以下前不能新增。

**重複完成**（`src/sync/notices.ts` 的 `detectDuplicateCompletions`，A14、A43）：同一個任務、來自**不同來源裝置**、照任務類型不該同時存在的完成紀錄：一次性任務有兩筆以上；每日、每週任務同一天（本地日期）兩筆以上；隨時挑戰不算。來源看 `created` 的裝置（轉換前就有的算轉換那台），同一台換過的代號（`retired`）算同一個來源，所以同一台手動補登兩筆不算。

處理方式：面板的「要注意的事」列出每一筆（時間、這台或另一台完成的），每筆一個「撤銷這一筆」（`src/components/Settings/DuplicateCompletionList.tsx`）。動作是 `taskActions.ts` 的 `revertDuplicateCompletion`：刪掉那一筆、扣回它記的券（`rewardTickets`，新同步時可以扣成負數）、有完成次數的任務次數減 1、`lastCompletedAt` 改成剩下最新那筆的時間；任務本身的狀態不動（已歸檔的一次性任務照樣留在「已結束」區，另一筆還在）。不能用任務歷史的「刪除紀錄」（Q18 規則不扣券），也不能用 `revertTaskCompletion`（會把已歸檔的一次性任務拉回進行中）。另一台下次同步時跟著撤銷。

## 6. 還原與匯入

| 操作 | 效果 | 做法 |
|---|---|---|
| 讀回存檔點、自動保留的舊版、舊的整份雲端備份（新同步面板） | 兩台一起回到那份 | 整份還原；讀回前自動建「還原前」存檔點 |
| 還原完整備份、匯入 JSON、從雲端還原（設定頁原本的按鈕） | 同上 | 整份還原；確認視窗多一段新同步的說明（`withWholeRestoreSyncNote`）。完整備份（zip 或以前的資料夾）的圖片在換資料之前放回、一律不蓋掉，見第 8 節「完整備份 zip」 |
| 載入最近備份（資料檔讀不出來時），備份有 `_sync` | 只救回這台；比備份新的變動從雲端合併回來 | 見下面 |
| 載入最近備份，只有轉換前的備份（沒有 `_sync`） | 先問用戶 | 見下面 |

**整份還原**（`desktopSync.ts` 的 `beginWholeRestore`、`finishWholeRestore`；存檔點走 `engine.ts` 的 `restoreFrom`）：

1. **一定要先同步成功**，讓「目前」包含另一台最新的變動。連不上、或同步被擋下，就不還原、什麼都不改，畫面顯示「要先連上雲端同步成功才能還原，不然另一台的變動之後又會跑回來。」（`RESTORE_NEEDS_SYNC`，A60）。讀回存檔點時，同步後再建一個「還原前」自動存檔點，建不成也不還原。
2. 先存好，照現在的規則拍快照（`backups\snapshot-…`），失敗就不還原。
3. 還原的內容經過 `mergeIncomingData`：保留這台的雲端設定，`_sync` 一律不用外來的。
4. `SyncSession.restoreWhole`：目標裡**每一筆紀錄的每個欄位**、`@status`、`@pos` 都蓋還原這一刻的戳記（不只有差異的），集合裡的紀錄另外蓋 `@revive`；目標裡沒有的紀錄加刪除記號（A61）。戳記立刻蓋好，不等存檔。
5. 券數和完成次數照第 3 節：這台的格子加上「還原後的值 − 目前的合計」，不動起始值，所以在第二台還原也不會多出第二份起始值。
6. 存檔、再同步一次。
7. 結果：另一台在還原之前、還沒同步上來的**修改**都會被撤掉（就算它的時間比較晚）；它還沒同步的**新紀錄**會保留；它之後才做的刪除照樣算。確認視窗寫清楚：兩台都會回到這份、之後兩邊做的修改會撤掉、另一台還沒同步的新紀錄會保留。

**載入最近備份**（`src/sync/backupRestore.ts`、`desktopSync.ts` 的 `restoreFromBackup`，A56、A58、A62）：

- 主程序挑備份時，新同步打開就**優先挑最新一份有 `_sync` 的**（`storage.ts` 的 `restoreLatestBackup({ preferSyncMeta })`），沒有才用最新一份讀得出來的。轉換當天的每日備份通常就是轉換前的檔。
- 一律換新的裝置代號（A4）。
- 有 `_sync`：原樣開，然後同步，比備份新的變動從雲端合併回來。例外：備份裡有舊版程式改過、還沒蓋戳記的地方，而且雲端已經有這台在備份之後寫的狀態（這台代號的雲端檔序號比較大，或有雲端檔把那個代號記在 `retired`）時，只用備份記得的內容（`base`）開，那些修改由同步拿回來，免得重複算。連不上（最多等 10 秒）就原樣開（已知限制）。
- 沒有 `_sync`：開始同步前先問（`OLD_BACKUP_WHOLE_RESTORE_CONFIRM`）。按「確定」：加入雲端那組（先拍 `before-sync-join` 快照），再整份還原成備份的內容（拍 `before-backup-restore` 快照），兩台都回到備份。按「取消」：只加入雲端那組，這台改用雲端目前的資料，備份的內容留在加入前的快照裡。雲端還沒有資料時兩個選擇結果一樣（這份直接轉換）。

## 7. 雲端檔案與同步流程

### 位置（`src/sync/cloudLayout.ts`）

```
/LifeSync/sync/<deviceId>.lsync                           每台一個，只有那台會寫
/LifeSync/sync/<deviceId>.lsync.tmp                       上傳中的暫存檔
/LifeSync/sync/<deviceId>.probe                           探測雲端支援哪些動作用
/LifeSync/sync/versions/<deviceId>.prev-20261120-014112Z.lsync   自動保留的舊版（UTC；同一秒第二份加 -2）
/LifeSync/savepoints/20261124-153000Z-<deviceId>.lsync           手動存檔點
/LifeSync/savepoints/20261124-153000Z-<deviceId>.auto.lsync      自動存檔點（還原前）
/LifeSync/gallery/<雲端名>.e2ee                           圖庫的一張圖（加密，只增不減，見下面「圖庫」）
/LifeSync/gallery/<雲端名>.e2ee.<deviceId>.tmp            上傳中的暫存檔
```

新同步的雲端請求只准碰 `/LifeSync/` 底下（`src/shared/syncDav.ts` 的 `normalizeSyncDavPath`，送出前就擋，回 `PATH_NOT_ALLOWED`）；`/LifeSync/` 本身和上面那幾個資料夾不准刪除、複製、搬移，也不准當 COPY／MOVE 的目的地。`/LifeSync/gallery/` 裡另外擋（`checkGalleryWrite`，每一種連線都一樣，D3、C8）：DELETE 只准 `.tmp`；COPY／MOVE 進來不准蓋掉（overwrite true）；MOVE 出去只准來源是 `.tmp`（把正式檔搬走等於刪掉）。根目錄的舊檔（`lifesync_backup_e2ee.dat`、它的舊版、`/gallery/`）一般的同步請求碰不到；只有兩條各自檢查路徑的窄路：電腦版啟用時複製舊圖庫（只能列 `/gallery/`、讀、當伺服器端 COPY 的來源，目的地固定是 `/LifeSync/gallery/<一層>`、一律 `Overwrite: F`，下面「圖庫」），和新同步關著時的「清掉沒用到的圖片」（`electron/unusedImagesMain.ts`；兩者共用的窄路檢查在 `electron/narrowCloudDav.ts`）。

### 雲端檔格式（`src/sync/cloudFile.ts`）

- 內容：完整資料（去掉只屬於這台的欄位）加 `_sync`（不含 `base`），`engine.ts` 的 `cloudDocOf`。
- 檔案＝明文檔頭＋加密內容。加密沿用 `src/utils/crypto.ts`（PBKDF2-SHA256 十萬次、AES-256-GCM，`salt16|iv12|密文+驗證碼`）。
- **壓縮**：JSON 先 gzip 再加密，約小 6 倍。檔頭第 8 個位元組起的欄位改叫「檔案格式」：1＝沒壓縮的舊檔（照樣讀得懂），2 以上＝壓縮過、資料格式版本是這個值減 1。只認得 1 的舊版程式讀到 2 會當成「格式太新」跳過、提示更新，不會讀錯。現在寫出的是 3（資料格式 2，加了違反紀錄），只認得資料格式 1 的版本讀到 3 一樣跳過；所以每台都要裝同一版，才看得到彼此的修改。解壓縮上限 256 MB。
- **金鑰只算一次**：同一台在程式開著的期間，加密同步檔都用同一個 salt（每次 IV 還是新的亂數），算過的金鑰依 salt 記住（最多 64 把，`src/utils/crypto.ts` 的 `KEY_CACHE_LIMIT`），解別台的檔、解自己剛傳的檔都不必再算十萬次。
- 明文檔頭不用主密碼就能讀：`LSYNC`、檔頭版本、資料格式版本、PBKDF2 次數、存檔序號、加密內容長度、`dataSetId`、`deviceId`、`clock`，最後是整個檔的 SHA-256 檢查碼。所以分得出：上傳到一半（`LSYNC_TRUNCATED`）、壞掉（`LSYNC_CORRUPT`）、另一組資料、格式太新、主密碼不對（檢查碼對、AES-GCM 驗證失敗，`LSYNC_WRONG_PASSWORD`）。解密後再核對內容裡的 `_sync` 和檔頭一致。以後提高加密強度不必換檔名。
- 大小上限（A64）：下載超過 32 MB 的裝置檔跳過並提示（`fileTooLarge`；和 Android 外掛下載到記憶體的上限相同），已轉換的這台照常同步其他檔；第一次連上、「用雲端的」遇到就擋下。上傳超過 16 MB 照樣上傳，但提示（`uploadLarge`）。正常約 1 MB。

### 一次同步（`engine.ts` 的 `sync`，每一步都可以安全重試，失敗就停、下次從頭來）

1. 還沒寫的存檔先寫。
2. 列 `/LifeSync/sync/`（不先建資料夾：每多一趟來回就多等零點幾秒），回應的 `Date` 標頭和本機時間差超過 5 分鐘提醒。資料夾不存在時才建 `/LifeSync/`、`sync/`、`sync/versions/` 再列一次（還沒加入、又不准轉換的手機不建）。
3. 依清單決定：還沒轉換 → 轉換或加入或擋下（第 4 節）；已轉換、有另一組資料 → 擋下等用戶選。
4. 下載裝置檔：清單上 etag（沒有就看修改時間）和大小沒變的不重新下載、同一個主密碼不重複解密（A12）。列出後才被刪掉的檔當成不在。
5. 換代號檢查（第 1 節）。
6. 別台的檔（含這台換掉的舊代號）：檔頭有問題、時鐘離譜、解不開的跳過並提示（A50），其餘交給 `session.sync` 合併。有變動時**只在畫面的資料還是合併用的那份時**才裝進去（`session.install`），用戶在這期間又改了資料就丟掉結果重來，最多 3 次（`busy`，A1、A46）。
7. 等裝進去的結果寫進資料檔（寫失敗就不上傳，`commitFailed`）。
8. 寫進資料檔的狀態和雲端上這台的檔內容不同才上傳（A52）：這次開著程式時已經知道這台最新一份舊版還不到 10 分鐘，就連 `versions/` 都不列（不存舊版、也不清理）；否則列出來，最新一份舊版超過 10 分鐘，先把目前的雲端檔伺服器端複製（COPY）到 `versions/`（不支援就下載再上傳）；PUT `<id>.lsync.tmp` → MOVE 蓋掉正式檔（不支援 MOVE 就直接 PUT 正式檔）；記下雜湊；清理這台（含舊代號）的舊版：保留最新 5 份，加上最近 14 天（UTC 日期）每天最後一份，不符合命名規則的不碰。
9. 沒網路時建立的存檔點補傳、等待刪除的雲端存檔點刪掉、自動存檔點超過 5 個的刪掉。補傳失敗不算同步失敗。

同時只跑一次；跑的時候又被叫，就排一次（之後再叫都併進這一次）。雲端支援哪些動作（COPY、MOVE）用到時才知道：回 `UNSUPPORTED_METHOD` 就記下、改用替代做法。`probe()` 會在 `sync/` 用自己的探測檔試 MKCOL、PUT、PROPFIND、COPY、MOVE、DELETE；電腦版用自己的雲端設定啟用後，第一次同步前一定先跑（下面「電腦版的開關」①），試出來不支援的 COPY／MOVE 記下來、直接當成 `support` 交給引擎。

### 存檔點（`engine.ts`、`src/sync/savepoints.ts`，A37、A53、A66）

- 檔案：`.lsync` 格式，加密內容是資料（去掉只屬於這台的欄位）＋只有檔頭要的 `_sync` 欄位（不含戳記）＋ `_savepoint: { v, name, kind, createdAt, deviceId, onlyThisDevice }`。用戶取的名字只在加密內容裡，檔名只有時間、裝置、是不是自動的。
- 建立：先同步（能連線時），再把畫面目前的資料加密，寫到本機（電腦版：資料資料夾的 `sync-savepoints\`，`electron/newSyncMain.ts` 的 `createSavepointFileStore`）和雲端。沒網路（或同步沒成功）時只寫本機、標「等待上傳」（本機多一個空的 `<檔名>.pending`），並註明「只有這台的資料」，下次同步成功補傳。
- **手動的最多 20 個、永遠不自動刪**。滿了回 `full`，面板列出 20 個請用戶選一個「用新的取代這個」或「刪掉這個」。只能取代手動存檔點。沒網路時也照樣算上限：本機的加上這次執行最後一次看到的雲端清單（重開程式後要等看過一次雲端清單才有）。
- 沒網路時取代：新的先存本機（等待上傳）；被取代的本機那份刪掉、留一個 `<檔名>.delete` 記號（清單上看不到），下次同步成功先刪雲端那份、再刪記號。被取代的那份從沒上傳過就直接刪。
- **自動的**（讀回前建的「還原前」）：全部裝置合計留最新 5 個，不佔 20 格；剛存的那個一定留著。每台只刪「至少有 5 個比它新」的，幾台同時整理也不會刪光。
- 刪除：先刪雲端那份，刪不掉（沒網路）就不刪本機的，清單上還在、可以再試；只在本機、還沒上傳的直接刪。本機有、雲端那份不見了的照樣列成「只在這台」。
- 讀回清單的順序：手動存檔點 → 自動存檔點 → 自動保留的舊版 → 舊的整份雲端備份（只在設定頁填了雲端網址和主密碼時列出）。別台建立的存檔點，打開清單時下載一次讀名字（同一次執行裡記住，A71）。讀回一律走第 6 節的整份還原。

### 什麼時候同步（`desktopSync.ts`）

- 讀完檔、視窗拿到焦點或切回來（兩次至少隔 10 秒）、最後一次修改後 30 秒、面板的「立即同步」、關窗前。本機存檔仍然是改動後約 0.5 秒，和同步分開。
- **關窗前**（`newSyncMain.ts` 的 `setupCloseSync`，A11、A69）：攔下關窗，先把視窗藏起來，請畫面存檔並同步，最多等約 3.5 秒；主程序 4 秒後一定關，畫面卡住時再過 3 秒強制關。標題列的 X、Alt+F4、工作列關閉，以及畫面自己呼叫的 `window.close()`（改送 `sync-request-close`，`src/platform/windowCloseRoute.ts`）都走這條。Windows 登出、關機時不攔。新同步沒打開時這些都不註冊，關窗和改版前一樣。
- 新同步打開時，設定頁的「上傳到雲端」（舊的整份上傳）不顯示，因為它會蓋掉另一台的修改。「從雲端還原」：沙盒 `--new-sync` 照常可以用（走整份還原）；用自己的雲端設定開著時不顯示，舊的整份備份改在面板的讀回清單裡（「啟用新同步前的舊雲端備份」，S5）。

### 圖庫（`src/sync/galleryPlan.ts`、`src/platform/gallerySync.ts`）

圖庫是和資料同步分開的一層：`src/sync/engine.ts` 沒改，圖庫失敗絕不讓資料同步失敗（D1）。規劃是純函式（`planGallery`），執行由協調器透過 `GalleryLocalPort` 做，電腦和手機的差別都在 port 裡（電腦 `src/platform/desktopGalleryPort.ts`，手機 `phoneGalleryPort.ts`，第 8 節）。控制器多了 `getCloudAccess()` 給它連線和主密碼。共用的名稱規則在 `src/shared/galleryNames.ts`，雲端路徑在 `src/sync/cloudLayout.ts`。

- **哪些圖同步**（D2）：只有資料用到的（`referencedGalleryNames`：卡池的單張圖片獎品、圖庫卡池的每一張、抽卡紀錄裡的圖片獎品），而且路徑是 `gallery\<名稱>` 或 `gallery/<名稱>`。要上傳的＝用到的 ∩ 本機有的 ∖ 雲端有的；圖庫資料夾裡沒被用到的檔不上傳。`C:\…`、`\\server\…`、`/…` 這種絕對路徑不同步（手機顯示「這張圖片只在電腦上」）。
- **檔名**（D4）：既有的圖不改名。新圖（手機一律；電腦只在新同步打開時）用內容取名：`<整理過的原檔名>-<SHA-256 前 16 個小寫十六進位>.<副檔名>`，例如 `IMG_20261125-0123456789abcdef.jpg`。原檔名部分先 NFC，`<>:"/\|?*%#~` 和控制字元（含 U+0080～U+009F）換成 `_`，去掉頭尾空白和點，最多 40 個字（emoji 不切半），第一個點之前是 Windows 裝置名稱（`con.png`、`AUX.v2`）時前面加 `_`（不然 `con.png-<雜湊>.jpg` 會被名稱檢查擋掉），空的叫 `image`；副檔名小寫，只收 `.jpg .jpeg .png .gif .webp .bmp .svg`。資料裡存 `gallery\<名稱>`（反斜線）。所以兩台各加一張同名、內容不同的圖，會變成兩個名字，不會互相蓋掉。名稱檢查 `isSafeGalleryName` 和舊的 `toSafeLocalName` 一樣再加 200 位元組上限（C2）；Kotlin 用同一份測試夾具對齊（C10）。最後一個字是點或空白的舊名字不同步（Windows 存檔時會默默去掉，名字對不上，C3），算在「檔名有問題」。
- **雲端名**（D5、C4）：雲端名＝本機檔名，只有舊名字裡的 `% # ? ~` 和頭尾空白（含全形空白）換成 `~XX`（UTF-8、大寫十六進位，`galleryCloudName`），反過來只接受正向會產生的寫法，不會撞名。上傳一律用本機檔的名字（C12）；下載時先找完全相同的雲端名，沒有再找 NFC＋小寫後只有一個相同的，存成資料要的名字（D6）。
- **加密和大小**：和舊的雲端圖庫同一種格式（`salt16|iv12|密文|驗證碼16`，PBKDF2 十萬次、AES-256-GCM，電腦 `electron/galleryCrypto.ts`、手機 `GalleryCrypto.kt`），所以雲端檔剛好比原圖大 44 位元組（`encryptedSize`，C1）。
- **只增不減**（D3）：對 `/LifeSync/gallery/` 只新增，不刪、不蓋。上傳＝PUT 暫存檔 → 確認暫存檔大小＝原圖＋44 → 看正式檔在不在（伺服器可能不理 `Overwrite: F`，所以 MOVE 前一定先看；也看暫存檔有沒有被截短，C12）→ MOVE `Overwrite: F`。412＝別台先放了，留它的、刪自己的暫存檔。伺服器不支援 MOVE 時這次執行都記住，改成「正式檔不存在才直接 PUT」，傳完確認大小；只有這條備援路徑會把「內容雜湊名、比應有的小、而且本機 SHA-256 開頭真的等於名字裡的 16 碼」的正式檔（之前傳到一半斷了）重傳蓋掉（C5、C7、C12）。只刪這台自己、超過 10 分鐘的暫存檔。本機的圖庫檔也不會被同步刪掉。
- **什麼時候跑**（D7、C12）：資料同步成功後，只在有變化（加了圖、資料用到新的圖、畫面要的圖找不到、整份還原完成）或離上一輪 10 分鐘以上時跑一輪；加了圖之後 3 秒也自己跑一輪，讓圖比引用它的資料早上傳。只在同步狀態是 `active` 時跑。同時上傳 2 張、下載 2 張，畫面要的優先。連不上、逾時、雲端太忙依序等 30 秒、2 分、10 分再試；帳號或應用程式密碼錯就整個停，等資料同步又成功一次；單張的伺服器錯誤只算那張，下次再試。手機切到背景後不開始新的一輪。雲端清單記 60 秒，畫面要的圖找不到時重新列（最快 5 秒一次）。
- **電腦**（只在新同步打開時；沒打開時 `getGallerySync()` 是 null，圖片照舊用 `readImageBase64` 讀，畫面和以前一樣）：
  - 圖片的加解密和讀寫在主程序（`electron/syncGalleryMain.ts`，IPC `sync-gallery` 的 `list | stat | hash | upload | download`，一次一張，圖片內容不經過畫面），雲端一律經過 `performSyncDav`；列清單、MOVE、刪暫存檔由畫面經 `sync-dav` 做。新同步沒打開時一律回 `NEW_SYNC_DISABLED`，連圖庫資料夾都不碰。
  - 下載先寫暫存檔，再用「已存在就失敗」的方式放上（先試硬連結，不支援才 `copyFile(..., COPYFILE_EXCL)`），絕不蓋掉本機的圖。每張上限 256 MB、每次請求 5 分鐘逾時（C7）。這台缺的、資料用到的圖，每一輪後在背景一次一張下載（D10）。
  - 獎勵庫「從資料夾加入圖片」存成內容雜湊名（`copyImageIntoGalleryByContent`，D14）。已知代價：啟用前掃過的資料夾，啟用後再掃一次，會多一份雜湊名的複本。
  - 啟動時清掉當機留下的暫存檔（名字完全符合 `.(import|download|zip-restore)-<16hex>.download.tmp` 的），清完才處理圖庫請求、加圖和還原（C15）。
  - 設定頁的舊「上傳圖庫」「下載圖庫」不顯示，換成「雲端」卡片裡的「雲端圖庫」小區塊。
- **手機**：見第 8 節「圖庫（手機）」。
- **設定頁的「雲端圖庫」卡片**（`src/components/Settings/GalleryCard.tsx`，文字在 `src/domain/galleryText.ts`，D9、C17）：手機一律有（獨立卡片），電腦只在新同步打開時有（「雲端」卡片裡的小區塊）。狀態一句一句寫：正在同步、還有幾張等著上傳、這台少了幾張（手機附大約大小，說「要看的時候會自動下載」；電腦說「會在背景自動下載」）、資料用到但這台和雲端都沒有的、檔名有問題的、太大的、解不開的、上次的錯誤（帳密錯、雲端滿了有專門的說法）、上次檢查的時間；都沒事時「資料用到的圖片都同步好了。」手機另有「下載全部圖片」和自動下載的開關（第 8 節）。
- **舊圖庫複製**（D19、C12，`src/platform/legacyGalleryCopy.ts` 的 `copyLegacyGallery`）：把根目錄 `/gallery/` 的圖複製到 `/LifeSync/gallery/`（雲端名照上面的換法）。先檢查主密碼：讀最小的 3 個舊檔試解，3 個都解不開才算主密碼不同（`passwordMismatch`），什麼都不複製。每個還沒有的先試伺服器端 COPY `Overwrite: F`（412＝已經有）；不支援就下載密文 → PUT 暫存 → MOVE（或正式檔不存在才直接 PUT）；最後再列一次比大小。有進度、可以取消、再跑會接著做；根目錄一個位元組都不改。舊名字有問題的（頭尾空白、結尾點、`%XX` 解一次會變成斜線或控制字元等）列出來、不碰（C8）。這些舊圖庫操作只有電腦版的連線層有，而且只在新同步打開時能用。另有 `probeGallery`：在 `/LifeSync/gallery/` 用自己的 `*.probe.tmp` 試 MOVE、COPY 帶 `Overwrite: F` 到已存在的檔是否真的回 412、PROPFIND 有沒有給大小。電腦版打開自動同步後的設定步驟會用到這兩個（`src/platform/newSyncActivation.ts`，下面「電腦版的開關」）。

### 其他

- **舊方式的雲端檔**：`/lifesync_backup_e2ee.dat`、它的舊版、`/gallery/`（`electron/cloudManager.ts`、`electron/cloudVersions.ts`）。新同步不寫入、也不刪除；面板的讀回清單可以選舊的整份備份（走整份還原）。App 裡沒有任何程式會刪這些舊檔。
- **第一次連上用戶的雲端先試動作**：打開開關後第一次同步前用 `probe()` 試一遍，不支援的走上面的替代做法（下面「電腦版的開關」①）。
- **不在每次合併前拍快照**：本機快照只留 10 份，自動同步會在幾分鐘內把「還原前」那幾份重要快照擠掉。出錯時靠雲端依時間保留的舊版、存檔點和本機每日備份退回。快照只在還原、匯入、加入雲端那組、打開自動同步之前拍。本機每日備份（10 天）和快照（10 份）照舊；例外是最新兩份 `before-enable-new-sync` 快照不算在 10 份裡（電腦和手機都是）。

### 電腦版的開關

程式：開關檔 `electron/newSyncSetting.ts`（格式和 IPC 頻道在 `src/shared/newSyncSetting.ts`），開關判斷 `electron/syncIdentity.ts` 的 `isNewSyncEnabled(env, setting)`、`newSyncConfigSource()`，打開前的檢查 `electron/syncDavHandlers.ts`，打開後的設定步驟 `src/platform/newSyncActivation.ts`，畫面 `src/components/Settings/AutoSyncSwitch.tsx`（開關）、`NewSyncActivationProgress.tsx` 和 `NewSyncPanel.tsx` 的 variant `desktopUser`，文字 `src/domain/newSyncEnableText.ts`、`newSyncText.ts`。

- **開關檔**（S1～S3、F7）：`<userData>/lifesync-new-sync.json` `{v:1, enabled, enabledAt, disabledAt, activation}`，原子寫入。解析很嚴：任何一層有不認得的欄位、版本或型別不對都算壞掉＝關著，讀的時候不碰；只有用戶打開開關時把壞檔改名成 `.corrupt-<時間>` 再寫新的。打開＝（沙盒 && `LIFESYNC_NEW_SYNC=1`）或 `setting.enabled`；前者用測試設定（`configSource 'test'`），後者用資料裡的 `cloudConfig`（`'user'`）。啟動時讀一次固定成 `NEW_SYNC_ENABLED`，改開關要重開：寫檔後 `app.relaunch(); app.quit()`，值沒變就不寫、不重開；沙盒 `--new-sync` 下改開關永遠不重開。開→關時主程序先跑關窗前同步（最多約 4 秒），再寫檔重開。畫面這一側要先存好資料才呼叫 `newSyncSettingSet`。偵錯工具 `__lifesyncSyncDebug` 在電腦版只有 `configSource 'test'` 才裝。
- **關著時**（S4）：和改版前的請求、寫入一樣，不建身分檔。「雲端」卡片最上面是關著的「自動同步」開關，下面是雲端設定、「測試連線」「上傳到雲端」「從雲端還原」和「雲端圖庫備份」。唯一多的 IPC `new-sync-preflight` 只在打開開關時跑。
- **打開前的檢查**（§2、F10、F11、F22）：打開開關後自動依序做，畫面不列清單，只在開關下面寫現在在做哪一項；沒過就停、開關回到關著、顯示原因。檢查途中雲端設定被改就不啟用，要用戶再打開一次。① 雲端設定填完、主密碼不在修改中 → ② `cloud-test-connection` → ③ `cloud-download` 根目錄的 `lifesync_backup_e2ee.dat`，在畫面用 `decryptData` 試解（解不開擋下；沒有這個檔就略過）→ ④ `new-sync-preflight`：單一連線、不跟轉址，PROPFIND Depth 1 `/LifeSync/`（404＝`lifeSyncExists:false`），列到 `sync/` 才再列 `/LifeSync/sync/`；有裝置檔時下載最小的一個 `*.lsync`（上限 32 MB）在畫面用填的主密碼解（`newSyncMasterCheck.ts`），解不開擋下；最多 3 個請求。轉址（`REDIRECT`）擋下。`localHasSync`（這台資料檔有 `_sync`）＝接著用；雲端有裝置檔、這台沒有 `_sync`＝要改用雲端的 → ⑤ 確認框（預設取消；要改用雲端的資料時第一句就這樣寫）→ ⑥ 快照 `before-enable-new-sync`（失敗就停）→ 存好 → `newSyncSettingSet({enabled:true})` → 重開。
- **打開後的設定步驟**（§2、S6、S7、F6、F10）：照 `nextActivationStep(record)`，每步結果記進 `activation`（時間、結果）：
  1. `probe`：`activation.probe.ok` 不是 true 時，第一次同步前跑 `engine.probe()`。MKCOL／PUT／PROPFIND 失敗或轉址＝擋下，什麼都不轉換、0 個 PUT；不是單純連不上的失敗之後，自動同步直接回同樣的擋下結果、不上網，按「立即同步」或 `reconfigure()` 才重查；連不上不記錄。`SERVER_ERROR`、`RATE_LIMITED` 也擋。探測沒過之前 `getCloudAccess()` 回 null，圖庫、還原、存檔點都不碰雲端。改網址或使用者名稱寫 `probe:{ok:false, detail:'configChanged'}`，下次同步前重探（只改應用程式密碼不重探）。
  2. `firstSync`：第一次成功同步時記（轉換或加入；開→關→開那次是一般同步，detail `'synced'`）。
  3. `galleryProbe`：`probeGallery`；`ok`、`overwrote` 算過（後者記下，複製時每張先看在不在才放）；`noSize` 不複製，畫面給「不複製舊圖庫，繼續下一步」（記成 `galleryCopy.status 'skipped'`）。
  4. `galleryCopy`：`copyLegacyGallery`，有進度、可以取消，再跑會接著做；`done`（0 失敗、沒有大小不合）、`nothingToCopy`、`skipped` 算完成。
  5. `savepoint`：建立手動存檔點「啟用新同步」（電腦版和手機畫面上顯示成「啟用自動同步」，只有沙盒照舊），記下 `completedAt`。
  6. `completed`。

  ③～⑤ **只在設定頁開著時**自動跑，每次啟動每步只自動跑一次；取消或失敗後要按「再試一次」。①② 由控制器在同步時做。畫面不列這些步驟：進行中只顯示一行「正在完成自動同步的設定……請先停在這一頁。」，出錯或要用戶選擇時才顯示訊息和按鈕，全部做完什麼都不顯示。
- **開著時的「雲端」卡片**（S5、F6、F11、F24）：順序是「自動同步」開關 → 狀態和「立即同步」（含設定步驟的進度）→「雲端圖庫」小區塊 → 存檔點 →「雲端設定」（預設收起來，只有欄位和「測試連線」）。主密碼唯讀（這台解不開存著的主密碼、欄位是空的時才讓填）；網址、帳號、應用程式密碼改了呼叫 `reconfigure()`。主密碼在一次執行裡用第一個非空的，`reconfigure()` 不換。關掉開關：確認框（預設取消）→ 存檔 → 先同步一次 → 寫開關 → 重開。開關和「立即同步」、存檔點等按鈕互相鎖住，一邊在做事時另一邊不能按。沙盒和手機的面板是虛線紫框。

## 8. Android 實作重點

- **目標裝置**：小米手機，HyperOS 3（Android 16）；之後的 HyperOS 4（Android 17）推送後要再測鬧鐘（第 9 節）。自動測試在模擬器（API 36、WebView 133）上跑，實機要確認的列在[手動檢查清單](manual-checks.md)。
- **版本**：Capacitor 8（targetSdk / compileSdk 36，minSdk 24）。Capacitor 9（target 37）在 2026-11 查時還沒正式版；照它的升級說明，預設 `insetsHandling: 'native'`、不再注入 `--safe-area-inset-*`，R8 也預設開啟，換版時再確認（這裡自己注入邊距，見下面「全螢幕邊緣」，換版時要確認那段還接得上）。
- **專案**：Capacitor 的 Android 專案放 `android\`。自己寫的外掛在 `MainActivity.java` 的 `super.onCreate` 之前登記；邊距監聽在 `super.onCreate` 之後裝（那時 WebView 才建好）。
- **測試版和正式版是兩個 App**：Gradle product flavor 分 `dev`（`com.lifesync.app.test`，「LifeSync 測試版」）和 `prod`（`com.lifesync.app`）。`BuildConfig.ALLOW_USER_CLOUD_HOSTS` 只有 `prod` 的 release 版是 true，其他版本的雲端外掛只准連本機測試伺服器（見下面「連線對象防護」）。兩者可以同時裝、資料互不相干，測試資料不會混進正式版；正式版從空的開始、走第 4 節的「加入」。
  - `dev` 的雲端設定在**建置時**放進 App（D6、B12）：`scripts/android-gradle.ts` 對名稱含 `Dev` 的 Gradle 工作（和不分版本的 `assembleDebug`、`build`、`clean`）找或建 `%TEMP%\lifesync-sync-test\config.json`（和沙盒共用同一份，所以同一個主密碼、同一組資料），用環境變數交給 `android/app/build.gradle`；只有 `flavorName == 'dev'` 才寫進 `BuildConfig.TEST_CLOUD_*`，`prod` 一律空字串。檢查很嚴：網址只能 http(s)、主機只能 127.0.0.1／localhost、不能帶帳密，主密碼要是 `test-` 加 24 個十六進位字元，帳密要是可列印的 ASCII；不合格就警告、留空，App 說「這個測試版建置時沒有帶到測試用的雲端設定，請用 `npm run android:apk` 重新建置」。模擬器上 `TestCloud.kt` 把 127.0.0.1 改成 `10.0.2.2`；實體手機照用 127.0.0.1，要先 `adb reverse tcp:8765 tcp:8765`。`config.json` 重新產生後 APK 要重新建置，不然解不開（顯示測試版專用的說法）。這些值不在專案裡：假雲端的帳密本來就是公開的假值，隨機的測試主密碼只在 `%TEMP%` 和 APK 裡。
  - 只有 `dev` 的雲端設定是唯讀；`prod` 的 debug 版有可以填的表單，但連線對象防護一樣只准本機測試伺服器（D7）。理由：正式版的表單要能在模擬器上連假雲端測（S15）；就算填了真正的網址也會被擋下、不送出。
- **正式版的打包（S9～S14）**：版本照 `package.json`（`versionCode`＝主×10000＋次×100＋修訂，次、修訂超過 99 拒絕）；簽章設定只掛在 `prod` flavor、只在有 `LIFESYNC_SIGNING_PROPERTIES` 時建立，沒有時只有 `assembleProdRelease` 在規劃階段就失敗，`prod` debug 和 `dev` 照用 debug 金鑰；不開 R8（`minifyEnabled false`，外掛靠反射）。`npm run android:release` 用 `LIFESYNC_ANDROID_CHANNEL=prod` 建畫面（`vite.config.ts` 的 `includesAlarmTestPanel` 為假，「鬧鐘紀錄與小測試」不打包，建完檢查 `dist-android/assets` 沒有 `AlarmTestPanel-*`），簽名後用 apksigner 驗證、比對 `fingerprint.txt`，用 aapt2 確認代號和版本，複製到 `release\android\LifeSync-<版本>.apk`（[打包說明](build-and-packaging.md)第 6 節）。圖示和啟動畫面由 `scripts/make-android-icons.ps1` 從 `public/app-icon.png` 產生：圖案佔 108 dp 畫布的 60%、邊緣淡出，正式版底色 `#ECF2F3`，測試版 `#FFE7B3`（`android/app/src/dev/res`）；Android 12 以上用 `windowSplashScreen*`，狀態列、導覽列圖示一律深色。正式版的雲端設定表單有「怎麼建立應用程式密碼？」（`src/domain/phoneCloudHelpText.ts`）。
- **同步核心直接共用**（D4）：手機的控制器就是電腦版的 `createDesktopSync`（`src/platform/desktopSync.ts`），只是 `api` 換成 `src/platform/phoneSyncApi.ts`（手機版的「主程序」，和 `window.electronAPI` 同一組方法）、連線換成 `src/platform/phoneSyncTransport.ts`。組起來的地方是 `src/platform/phoneSync.ts` 的 `createPhoneSync()`：`allowConvert: false`、`legacyRestore: false`（不試舊的整份雲端備份）、`closeTarget: null`。`getDesktopSync()` 只在 `detectPlatform() === 'capacitor'` 時才動態載入 `phoneSync.ts`，電腦版絕不載入（`tests/desktopSync.test.ts`）。控制器多的選項（`allowConvert`、`legacyRestore`、`reconfigure()`）預設都是電腦版原本的行為。
  - `phoneSyncApi.ts` 照 `electron/main.ts` 做主程序的事（B8、B14）：存檔成功、而且沒被更新的寫入取代，才記 `lastCommittedClock`，存檔會等它記好；`restoreLatestBackup` 包成 `RESTORE_FAILED`、讀檔錯誤帶 `dataFile`／`backupDir`、還原後換裝置代號；快照不丟錯；只有電腦才有的方法（`saveDataSync` 等）一律失敗。`createPhoneSync()` 不會丟錯：建不起來時回 `null`，原因在 `getPhoneSyncStartupError()`，設定頁顯示「雲端同步沒有啟動……」（B3、B14）。
  - **手機永遠不轉換，只加入**（D5、B1）：引擎的 `allowConvert: false` 讓沒有 `_sync` 的手機遇到空的雲端時回 `blocked`、原因 `cloudEmpty`，什麼都不寫（沒有 MKCOL、PUT）；連還沒加入時的同步、讀回清單、兩組資料衝突也都不建資料夾，只有真的加入、而且雲端每個檔都解得開之後才建（主密碼錯什麼都不寫）。雲端有資料就加入：先拍 `before-sync-join` 快照、換成雲端的資料、上傳自己的裝置檔。測試版第一次開啟寫的範例資料沒有 `_sync`，永遠不會上傳。手機已經加入後雲端被清空，照常同步（重新上傳自己的檔不算轉換）。
  - 本機身分檔：`src/platform/phoneIdentity.ts`，格式和電腦版相同，放在 Android 的 `noBackupFilesDir`（`no_backup/lifesync-sync-device.json`），不會被任何備份、快照、完整備份 zip 帶走（D3；zip 只放資料和圖庫，第 5 階段 D15）。沒有「新同步開關」那一欄（手機一律開著，B10）。本機存檔點：`src/platform/phoneSavepoints.ts`，放 `files/sync-savepoints/`，`.pending`、`.delete` 記號的規則和電腦版一樣。
- **存檔**：
  - 電腦和手機的存檔各寫各的、共用純規則（D1）：備份與快照的檔名規則、日期戳記、`isStaleSave`（A67）、「載入最近備份」挑哪一份（最新的可讀的、優先有 `_sync` 的）、讀檔狀態的文字搬到 `src/shared/storageRules.ts`，電腦版的 `electron/storage.ts` 只改成 import 它；手機是 `src/platform/phoneStorage.ts`（`src/platform/capacitorData.ts` 只是畫面用的薄薄一層）。同一套情境（每日備份一天一次留 10 份、快照留 10 份、讀檔失敗擋存檔、資料檔不見但有備份、`_sync` 帶過去、格式太新、序號小的寫入略過、還原優先 `_sync`、壞檔改名不刪）用 `tests/storageContract.test.ts` 對兩邊各跑一次。理由：電腦版有關窗時的同步存檔、備份裡的同步檔案操作、Windows 改名重試，手機經過外掛只能非同步，硬湊成一份反而兩邊都難懂。
  - 檔案操作用自己寫的 Kotlin 外掛 `LifeSyncFiles`（`android/.../files/DurableFiles.kt`、`FilesPlugin.kt`，畫面端 `src/platform/filesPlugin.ts`，D2、B11）：寫同資料夾的 `<名稱>.lsw-<n>.tmp` → `fsync` → 關檔 → `renameTo`（ext4／f2fs 上是原子的）→ 盡量也 `fsync` 資料夾。不用 `AtomicFile`：minSdk 24 上它用 `.bak` 的做法，換檔中間正式檔會短暫不存在；而且還要原子複製、資料夾 `fsync`。另外有 `copy`（原子、會取代目標）、`rename`（目標存在就 `ALREADY_EXISTS`，絕不覆蓋）、`list`、`delete`；路徑最多 3 層、每段只准安全字元、不准跑出根資料夾；兩個根：`data`＝`filesDir`、`identity`＝`noBackupFilesDir`（其中 `secure/` 保留給密碼檔，這個外掛碰不到）。一條執行緒依序做，不記錄內容。
  - 位置（D3）：資料檔 `files/lifesync-data.json`；每日備份和快照 `files/backups/`；本機存檔點 `files/sync-savepoints/`；身分檔 `no_backup/lifesync-sync-device.json`；雲端密碼 `no_backup/secure/cloud.json`。
  - 和電腦版不同的小地方（B7）：手機不列出最上層資料夾，資料檔不見用讀檔時的 `NOT_FOUND` 判斷，只列 `backups`；資料檔不見又列不出 `backups` 時讀檔失敗（`READ_ERROR`），不建新檔（電腦版當成沒有備份）。存檔空間不足回 `ENOSPC`（手機的「空間不夠」說法）。手機備份檔的修改時間是複製的時間（Windows 保留原檔時間），所以「載入的是幾點的備份」可能差一點。早期版本（用 `@capacitor/filesystem` 寫檔）留下的 `lifesync-data.json.tmp` 照舊救回。
  - 「載入最近一次自動備份」手機上也有（`src/platform/appData.ts` 的 `canRestoreLatestBackup()`）；錯誤畫面的資料檔位置寫「手機上這個 App 自己的資料夾裡的…」（B17）。
- **切到背景、回到前景**（D4、B4、B14）：Capacitor `App` 的 `pause` 接到控制器原本的「關窗前同步」流程（先把還沒寫的存檔寫掉，再同步），只是做完不關 App（手機的 `syncCloseReady` 什麼都不做）；`resume` 當成電腦的「視窗取得焦點」，觸發同步。背景那次同步不算進前景同步的 10 秒間隔，剛切回來照樣同步（對電腦版沒影響）。有控制器時，沒有控制器才用的「切到背景立刻存檔」（`src/platform/flushOnBackground.ts`）關掉，改由控制器的 `flushPending` 等同一份正在寫的存檔，不重複存。系統可能中途停掉 App，所以每一步都要能重試（第 7 節的每一步都可以）；實機上背景能不能在幾秒內做完，要在實機確認。
- **密碼**（D7、B12、B15）：Kotlin 外掛 `LifeSyncCloudConfig`（`android/.../secure/`，畫面端 `src/platform/cloudConfigPlugin.ts`）。正式版的網址、帳號、應用程式密碼、主密碼整份 JSON 用 Android Keystore 裡不能匯出的 AES-256-GCM 金鑰加密，存成 `{v:1, iv, ct}`（金鑰名稱當附加驗證資料），原子寫到 `no_backup/secure/cloud.json`。不用 EncryptedSharedPreferences（已被 Google 標為不建議使用）。讀不出來（金鑰失效、驗證失敗、檔案壞了）時回 `unreadable`，畫面請用戶重新輸入，不當機、不記錄任何值；讀不出來的檔不刪，下次存會蓋掉。`getUserConfig` 永遠不把密碼回給畫面（只說有沒有存）。測試版拒絕用戶設定（`NOT_AVAILABLE`），只給建置時的測試設定（而且畫面只拿得到網址和帳號）。存的時候：應用程式密碼留空只有在網址和帳號都沒改時才沿用，主密碼留空就沿用；存完丟掉舊的連線（`reconfigure()`）、等正在跑的同步最多 20 秒，再同步一次。
- **不讓系統備份 App 資料**：`allowBackup=false`、`fullBackupContent=false`，Android 12 以上再用 `data_extraction_rules.xml` 排除雲端備份和換機搬移。理由：資料只放這台或加密後放用戶自己的雲端；而且系統自動還原的舊資料和身分檔會帶舊的 `_sync`，可能讓兩份用同一個裝置代號。
- **除錯版的系統記錄**：Capacitor 預設在除錯版把每次外掛呼叫的資料寫進 logcat（等於每次存檔都把整份資料寫進系統記錄），所以 `capacitor.config.ts` 設 `loggingBehavior: 'none'`。
- **WebDAV 外掛**（Kotlin + OkHttp）：支援 PROPFIND、MKCOL、GET、PUT、COPY、MOVE、DELETE。理由：Capacitor 內建的連線用的是只支援標準方法的 Android 元件，送不出 PROPFIND、MKCOL、COPY、MOVE；從畫面直接 `fetch` 又會被雲端服務沒開的跨網站限制（CORS）擋下。`copy`／`move` 的 `overwrite` 預設 false，換正式檔時要明確傳 true。下載到記憶體的上限 32 MB，和引擎的 `MAX_DEVICE_FILE_BYTES` 相同。
  - 同步這一側（B9）：同步用的 `SyncTransport` 是 `src/platform/phoneSyncTransport.ts`，在送進外掛之前先檢查路徑（只准 `/LifeSync/` 底下，受保護的資料夾回 `PATH_NOT_ALLOWED`）；同步檔用 base64 經過 `getText`／`putText`，沒有走「檔案路徑」那條（圖庫用 `putFromFile`／`getToFile` 走檔案路徑，見下面「圖庫（手機）」）；下載上限預設 8 MB（`DEFAULT_MAX_GET_BYTES`），最多 32 MB；`copy`／`move` 一律明確傳 `overwrite`。網址照用戶打的原樣接上路徑（不先標準化，讓 Kotlin 的防護看到原樣），基本網址裡有 `?`、`#`、`\` 就拒絕。
- **本機測試伺服器**：所有雲端測試都用電腦上的 `scripts/mock-webdav.ts`（http，只聽 127.0.0.1:8765），包括大量隨機合併、故障注入（上傳到一半斷線、某個方法回 500、清單藏起某個檔、延遲、轉址）。模擬器用 `10.0.2.2` 連；實體手機上的測試版要連電腦，用 USB 偵錯加 `adb reverse tcp:8765 tcp:8765`（區網 IP 被明碼設定擋下）。Windows 防火牆第一次會詢問，由用戶自己按允許（只限私人網路），代理不改防火牆設定。只在 debug 版開放明碼；正式版只准 https。模擬器上假雲端關掉時，要等約 15 秒才判定「連不上」（OkHttp 連線逾時 15 秒，B20）。
- **連線對象防護**：手機的 WebDAV 外掛和電腦版的雲端程式都只能透過**一個**包裝過的用戶端連雲端（手機 `GuardedHttpClient.kt`，電腦 `electron/guardedWebdav.ts`），測試確認 `createClient`／OkHttp 只在那裡出現。
  - 手機的測試用版本（`dev` flavor、`prod` debug 版）只准 `10.0.2.2`、`127.0.0.1`、`localhost` 和私人網段；COPY、MOVE 的目的地也檢查，不跟隨重新導向。
  - 電腦版：安裝版完全照舊（`createClient(url, { username, password })`，不加任何選項，A10）；沙盒只准 `127.0.0.1`、`localhost`（`src/shared/hostGuard.ts` 的 `isLoopbackHost`）。舊雲端功能在每一站重新導向建立連線前檢查主機；新同步（`sync-dav`）整個請求只准一條連線，**任何 3xx 都不跟著轉**，回 `REDIRECT`（A65），所以 `/LifeSync/` 的路徑檢查涵蓋所有流量。COPY、MOVE 的目的地一定和來源同一個伺服器。
- **設定頁**（D11、B5、B17）：手機上最上面的「雲端同步」就是新同步面板（`NewSyncPanel` 的 `variant: 'phone'`）：測試版標「測試版：連到電腦上的模擬雲端」，正式版沒有標籤；**沒有「用這台的」**（手機只會用雲端的那組）；還沒加入時狀態寫「還沒加入雲端上的資料」。面板中間是 `src/components/Settings/PhoneCloudSettings.tsx`：測試版只顯示內建設定、能測試連線；正式版是表單（網址、使用者名稱、應用程式密碼、主密碼兩次、「測試連線」「儲存並同步」，規則在 `src/domain/phoneCloudForm.ts`），「測試連線」只對 `/LifeSync/` 做一次唯讀的查詢，資料夾不存在也算連得上。手機上不顯示舊的「雲端加密備份」區塊（所以設定教學和推薦服務商的連結也看不到）；「本機完整備份」是 zip 的「匯出完整備份」「還原完整備份」，另有「雲端圖庫」卡片（見下面「完整備份 zip」「圖庫（手機）」；手機設定頁的順序：雲端同步 → 本機完整備份 → 專注計時的鬧鐘 → 雲端圖庫，C17）；「匯入 JSON」照常可用（整份還原，確認文字說會在手機上先備份一份；還沒加入雲端前會被擋下，請先同步）。手機的說法靠 `src/domain/newSyncText.ts` 等的 `device` 參數（`'sandbox' | 'phoneTest' | 'phoneUser'`），預設 `'sandbox'` 的文字一個字都沒變，電腦版和沙盒的設定頁畫面有快照測試固定住。加入前的快照存在 App 裡、用戶打不開（完整備份 zip 也不含快照），所以手機的文字不提路徑、不叫用戶去匯入它。
  - 存的是錯的應用程式密碼時，「儲存並同步」接著那次同步會白話說帳號或應用程式密碼不對、要去「雲端設定」改（B24）。還沒處理：「載入最近備份」遇到開始新同步之前的備份時的確認文字（`OLD_BACKUP_WHOLE_RESTORE_CONFIRM`）沒有手機專用的說法（B17）。
- **加密**：資料檔在畫面用 WebCrypto（`src/utils/crypto.ts` 直接沿用）。圖庫圖片的加解密和讀寫放在 Kotlin（輸出也是密文後接 16 位元組驗證碼，和 `electron/galleryCrypto.ts` 相同；金鑰推導是自己寫的 PBKDF2，理由見 `Pbkdf2Sha256.kt` 開頭），圖片內容不經過畫面、不轉 base64。
- **圖片路徑**（D20、C6、C16）：資料裡是 Windows 格式（`gallery\cat.jpg`）。只用 `\` 切檔名的四處（`src/domain/lottery.ts` 的排序名稱、`PoolConfig.tsx` 的卡池名稱、單張圖片獎品名稱，`DrawHistory.tsx` 的抽卡紀錄名稱、手機抽卡紀錄卡片）都改用 `src/shared/galleryNames.ts` 的 `lastPathSegment`（兩種斜線都切、不理結尾的斜線）。
- **圖庫（手機）**：規則和電腦共用，見第 7 節「圖庫」；這裡只寫手機的部分。
  - **外掛**：`LifeSyncGallery`（`android/.../gallery/GalleryStore.kt`、`GalleryStorePlugin.kt`、`GalleryImport.kt`、`ImageType.kt`、`NetworkStatus.kt`，畫面端 `src/platform/galleryStorePlugin.ts`）管 `files/gallery/`：`list`、`uriFor`、`hash`、`pickImages`、`environment`（有沒有連上、是不是不計流量、剩多少空間；畫面只用有沒有連上和剩多少空間）、`discardTemp`、`cleanTemps`。加解密用 `GalleryCrypto`，上傳下載用 WebDAV 外掛的 `putFromFile`／`getToFile`（檔案路徑進出）。`src/platform/phoneGalleryPort.ts` 不經過同步的連線層，所以自己做一樣的路徑檢查（`normalizeSyncDavPath` + `checkGalleryWrite` + 只准一層，C8）。加密暫存放 `cacheDir/gallery-sync/`，超過 10 分鐘的暫存檔自動清（外掛載入時也清一次）；`discardTemp` 只刪得到暫存樣式的名字。放檔先試硬連結，不支援才檢查後改名；同名同大小當成同一張，同名不同大小回 `NAME_CONFLICT`（C10）。圖庫來源在 `createPhoneSync()` 裡接上，同步控制器有沒有啟動成功都接（C14）。權限只多了 `ACCESS_NETWORK_STATE`。
  - **加圖片**（D13、C10、C16）：獎勵庫「卡池設定」的「從相簿加入圖片」（`src/components/Rewards/PhoneGalleryImport.tsx`，只在 App 裡出現；電腦和瀏覽器開發模式照舊是「從資料夾加入圖片」，畫面逐字不變）。填卡池名稱（預設「相簿 YYYY-MM-DD」，有斜線就拒絕、不偷偷拿掉，最多 60 字）、選稀有度（預設 N），按「從相簿選圖片」打開 Android 的相片挑選器（Photo Picker，`PickMultipleVisualMedia`，只選圖片、不用儲存空間權限），一次最多 50 張、一張最多 32 MB。Kotlin 一邊複製到 `files/gallery/.import-<亂數>.tmp` 一邊算雜湊，看檔頭判斷格式：JPEG、PNG、GIF、WEBP、BMP 照原樣；HEIC、HEIF、AVIF 轉成 JPEG（品質 90，要 Android 9 以上；超過約 2400 萬像素時每邊縮一半，避免記憶體不夠；有透明的地方可能變黑），存 `.jpg`。fsync 後改名成內容雜湊名。畫面建一個圖庫卡池獎品（`content` 是 `gallery\<名稱>` 的清單、`folderPath`＝卡池名稱），不動 `rewardFolderPath`；一張都沒加成功就不建空卡池。結果寫加了幾張、哪幾張為什麼沒加（太大、格式不支援、HEIC 要 Android 9、讀不到照片、空間不夠……）。加完叫圖庫同步 3 秒後上傳。
  - **顯示**（D8、D12、C11）：`IpcImage` 的手機分支用 `uriFor` 拿檔案網址，`Capacitor.convertFileSrc` 顯示，下載完加 `?v=<n>` 換掉快取（`src/platform/galleryImages.ts`）。本機沒有就向圖庫同步要那一張（`ensureLocal`，畫面要的優先）：抽卡結果、翻卡、看大圖、待領取、抽卡紀錄一律馬上下載，抽卡時也先預抓抽中的圖（`useLottery`）；卡池設定裡展開卡池的整片小圖，缺的也自動下載，不分 Wi-Fi 或行動數據。顯示不出來時的字：「這張圖片只在電腦上」（資料裡記的是電腦的絕對路徑）、「連上網路後會自動下載」、「雲端上還沒有這張圖片（等另一台同步）」、「這張圖片太大，手機開不了」、「解不開（主密碼不同或檔案壞了）」，其他原因一律「載入失敗」。很小的格子（抽卡紀錄的 48 px 縮圖，和手機上卡池預覽的小圖）只放圖示，整句放在 `title`／`aria-label`（`tinyPlaceholder`）。下載中用原本的轉圈圖示。
  - **大小**（C14）：解密要把整個檔讀進記憶體（約 2 倍），單張上限是 App 記憶體上限的 ¼（每支手機不同；模擬器約 48 MB）。畫面事先不知道上限，所以太大的圖會先下載完、解密時才回 `TOO_LARGE`；結果記住，不會一直重下。
  - **下載全部**（D9、C12、C17）：「雲端圖庫」卡片的「下載全部圖片」，旁邊寫「還有 N 張、約 X MB」。Wi-Fi、行動數據都能開始，換成行動數據也不會暫停。現在只有三種情況拒絕或暫停：沒網路、空間不夠（要多留 200 MB）、App 在背景。讀不到網路狀態時當成連得上，真的沒網路時下載自己會失敗。一次一張、每張前重查網路和空間；網路斷了、空間不夠就停，之後再按會從還沒下載的繼續；切到背景先停，回到 App 自動繼續。開關「自動下載全部圖片」**預設關**（localStorage `lifesync.gallery.autoDownloadAll`）；打開後不會立刻開始，等下一次同步完才下載，不看是不是 Wi-Fi。
- **完整備份 zip**（D15～D18、C9、C13～C15、C17）：
  - **什麼時候用 zip**：手機一律；電腦只在新同步打開時。設定頁「本機完整備份」是「匯出完整備份」「還原完整備份」兩顆（`src/components/Settings/BackupZipActions.tsx`，流程在 `fullBackupFlow.ts`），電腦另有小連結「還原以前的資料夾備份」。電腦新同步沒打開時完全照舊（資料夾備份、同名的圖會蓋掉；zip 的 IPC 都有註冊，但一律回 `NEW_SYNC_DISABLED`、不開對話框）。
  - **格式**（兩邊相同，只有 manifest 的 `createdBy` 不同，可以互相還原）：依序 `manifest.json`、`lifesync-data.json`（`JSON.stringify(toOutgoingData(data), null, 2)`，和資料夾備份的資料檔逐位元組相同）、每一個本機圖庫檔 `gallery/<名稱>`。圖片不壓縮（STORED）、JSON 用 DEFLATE；先算好 CRC 和 SHA-256 再寫，所以沒有 data descriptor；檔名一律 UTF-8；不用 zip64（超過 0xFFFFFFFF 位元組或 65,534 個項目，寫之前就拒絕）。manifest：`{"format":"lifesync-full-backup","version":1,"createdAt","createdBy":"desktop|phone","data":{"bytes","sha256"},"gallery":[{"name","bytes","sha256"}],"missingReferencedImages":N}`。檔名 `LifeSync_Backup_YYYYMMDD_HHMMSS.zip`（當地時間）。**不放**：同步身分檔、雲端密碼和主密碼、`_sync`、`backups/`（每日備份和快照）、本機存檔點、localStorage。名字有問題或超過 256 MB 的圖庫檔不放，成功訊息寫有幾個沒放。
  - **沒有加密**（和資料夾備份一樣，忘了主密碼也能還原；見[決策紀錄](decisions.md)）：匯出前的確認寫「這個 zip 檔沒有加密。拿到這個檔案的人都看得到裡面的資料和圖片，例如存到雲端硬碟……時，那個雲端硬碟的公司也看得到」和「備份裡不含雲端密碼和主密碼」，成功訊息再提醒一次（`src/domain/backupRestore.ts`）。
  - **讀**（`src/shared/backupZip.ts` 的規則，兩邊各自實作）：有 manifest 時只解 manifest 列出的 `gallery/<安全名稱>`，其他項目略過並計數（畫面寫「不認得的檔案，略過了」）；資料 ≤64 MB、每張圖 ≤256 MB；`version` 大於 1 拒絕；資料的 SHA-256 要對；每張圖解完比 SHA-256，不對就丟掉、算失敗。CRC 錯、截斷、不支援的壓縮法、加密的 zip、zip64、本機標頭和中央目錄不一致、項目重疊（重疊炸彈）、同名項目，整份拒絕、什麼都不改。沒有 manifest 的也收：資料在最上層或往下一層、旁邊有 `gallery/`（Windows「傳送到壓縮資料夾」做的資料夾備份，`.NET ZipFile`、`Compress-Archive` 做的都能讀；`Compress-Archive` 在 Windows PowerShell 5.1 會用反斜線當路徑分隔，兩邊讀取時都先換成 `/`）。檔名不管有沒有 UTF-8 旗標都當 UTF-8 解（macOS 的 zip 不設這個旗標），解不開整份拒絕（`NOT_UTF8`）；剩下的風險是 Big5 名字剛好也是合法 UTF-8 時會變亂碼（C9）。資料讀出來還要過 `isImportableData`，不是 LifeSync 的資料就停（`NOT_BACKUP`）。
  - **電腦**（`electron/zipArchive.ts`、`electron/backupZip.ts`、`electron/backupZipMain.ts`）：存檔對話框 → 寫 `<檔名>.partial` → 改名；取消或失敗都不留 `.partial`。開檔後畫面只拿到一次性的 token，拿不到 zip 的路徑；打開之後 zip 的大小或修改時間變了就拒絕放圖（C15）。缺幾張圖由主程序自己算（電腦缺的本來就在背景下載，不另外問）。
  - **手機**（`LifeSyncBackup` 外掛，`android/.../backup/BackupZip.kt`、`BackupZipPlugin.kt`、`ZipStreams.kt`、`StrictJson.kt`、`BackupRules.kt`，畫面端 `src/platform/backupZipPlugin.ts`、`phoneFullBackup.ts`）：匯出用系統的「建立文件」（`ACTION_CREATE_DOCUMENT`，`application/zip`）讓用戶選位置，直接寫進那份文件，失敗或取消時盡量刪掉寫一半的。zip 寫入器自己寫（只用 `java.util.zip` 的 CRC32、Deflater），因為 `ZipOutputStream` 的 DEFLATE 項目一定會加 data descriptor；JSON 用自己的嚴格解析（C13）。還原用「開啟文件」（`ACTION_OPEN_DOCUMENT`，接受 `application/zip`、`application/octet-stream`、`application/x-zip-compressed`）。`openZip` 第一次就把整份讀過一遍（只留 manifest 和資料），CRC 錯、截斷、格式不對在改任何東西前就抓到，代價是總共讀兩次。展開後超過 4 GB 或超過讀入量 200 倍算太大；放圖前查空間（留 64 MB）。和電腦版的小差別：名稱有 `..` 或開頭 `/` 整份拒絕（電腦版是略過）。一次只能做一件（`BUSY`）；App 被系統關掉後選的檔不見了（`NOT_OPEN`）就請用戶重選。進度最多 150 毫秒報一次，可以取消。
  - **手機匯出前缺圖**（D18）：資料用到、這支手機沒有的圖，先問「先下載缺的 N 張（約 X MB）」「照樣匯出（備份裡少 N 張）」或「取消，不匯出」；先下載走「下載全部圖片」，下載完還有缺會再問一次。少的張數寫進 manifest 的 `missingReferencedImages`，還原時的確認也會說。可下載的張數取自圖庫狀態，可能稍舊（C17）。
  - **還原順序**（D17，兩邊一樣）：選檔 → 讀出並檢查（什麼都不改）→ 確認（`confirmFullBackupRestoreMessage`，加上 `withWholeRestoreSyncNote` 的「兩台一起回到這份」）→ 整份還原的第一步 `beginWholeRestore`（先同步成功、拍快照；沒同步成功就停，`RESTORE_NEEDS_SYNC`）→ 放回圖片 → 換上資料 `finishWholeRestore`（第 6 節）→ 告訴圖庫同步有變化。前面任何一步失敗或取消，資料都沒有變（已經放進去的圖留著，原本的圖都沒被蓋掉）；不管結果，最後一定 `discard` 放掉開著的 zip。手機還沒加入雲端的資料（或控制器沒建好）時一律不還原，請先同步。
  - **放回圖片一律不蓋掉**（手機的所有還原、電腦新同步打開時的 zip 和資料夾還原）：先寫暫存，再「已存在就失敗」放上（先試硬連結）；同名同內容（SHA-256 一樣）略過；同名不同內容保留這台的、算衝突，結果訊息列出前 5 個名字。電腦新同步打開時的資料夾還原改走兩個新 IPC（`full-backup-read-data` 讀資料、`full-backup-restore-gallery` 放圖），中間由畫面做整份還原的第一步；放圖時也會出現舊的全域進度面板（C15、C17）。電腦新同步沒打開時，資料夾還原的回傳和以前逐位元組相同（同名的蓋掉）。
- **返回鍵**（D8、B6）：`@capacitor/app` 的 `backButton`（Android 16 的返回鍵、左右邊緣手勢都會觸發）交給 `src/platform/backStack.ts` 的登記表：1）關最上面登記的視窗（後開的先關），關法和按 X 一樣，有沒存的修改照樣先問；2）在「計畫清單」「抽卡大廳」而檢視不是第一個（「清單」「抽卡」）就退回第一個；3）「規劃」「獎勵庫」的小分頁不是第一個（`list`「計畫清單」、`lottery`「抽卡大廳」）就退回第一個；4）大分頁不是「維度」就回「維度」；5）都沒得退才 `App.minimizeApp()` 縮到背景。視窗用 `src/hooks/useBackHandler.ts` 登記。沒有安全關法的畫面登記成「吞掉返回」：單抽翻開前、十連抽還沒全部翻開、專注計時的結算畫面（兩個按鈕都會改資料）。不登記的（它們是頁面的一部分，不是視窗）：設定教學、鬧鐘紀錄與小測試（只在測試版）、新同步面板的清單、新目標的輸入框。鬧鐘設定面板有登記（返回＝按 X，只關掉、不開始專注）。`confirm()` 是原生對話框，返回等於取消；讀檔失敗畫面和載入中直接縮到背景。電腦版和瀏覽器不讀這個登記表。
- **全螢幕邊緣**（D9、B16）：targetSdk 36 在 Android 16 上強制全螢幕（edge-to-edge），不能關掉。
  - 不用 Capacitor 8 內建的 System Bars 處理：Capacitor 8.6.2 只在 WebView 140 以上、頁面有 `viewport-fit=cover` 時才填 `--safe-area-inset-*`，較舊的 WebView 改由原生四周留白（模擬器 WebView 133 就是這樣，留白處是灰白色），兩條路的行為不同。所以 `capacitor.config.ts` 設 `SystemBars.insetsHandling: 'disable'`，自己在 `android/.../ui/EdgeInsets.kt`（`EdgeInsetsListener`）照搬 Capacitor 8.6.2「把邊距交給網頁」那一支的算法，**不分 WebView 版本**一律把狀態列、手勢列和鏡頭挖孔的位置（dp，保留兩位小數）注入成 `--safe-area-inset-*`，頁面載入時再注入一次；只有鍵盤打開時才在整個畫面底部留白。API 35 以下另外呼叫 `WindowCompat.enableEdgeToEdge`（只有 API 36 的模擬器，沒測過）。理由：一條路比較好測，模擬器和真機行為一樣。
  - CSS：`--app-safe-*` 從 `#root` 搬到 `:root`（彈出視窗也拿得到）；全螢幕視窗用 Tailwind 外掛的 `safe-p-*`（`p-*` 再加上邊距，`tests/overlaySafeArea.test.ts` 檢查每個 `fixed inset-0` 視窗都有用）；看大圖的關閉鈕、貼著畫面邊緣的提示也讓開系統列；電腦版這些值都是 0。
  - 系統列顏色：`SystemBars.style: 'LIGHT'`（Capacitor 的意思是「淺色背景用」＝深色圖示），主題改成 `Theme.AppCompat.Light.NoActionBar`、`android:forceDarkAllowed=false`（系統開深色模式、小米強制深色都不會把畫面反色）。深色的全螢幕畫面（單抽、十連抽、看大圖、專注結算）開著時，`src/platform/systemBars.ts` 的 `useSystemBarStyle('dark')` 換成淺色圖示，疊好幾個時以最後開的為準。
  - 手機版面（`phoneSheet.ts`）的底部要用 `var(--app-safe-bottom)`，不能用 `env()`（WebView 133 上是 0）。
- **同步不靠背景工作**：Android 16 起 JobScheduler 的執行配額連前景時啟動的工作也算，所以同步直接在開啟、回前景、修改後、切背景時由 App 本身做（第 7 節），不排背景工作。
- **外部連結**：`target="_blank"` 的連結用系統瀏覽器開，不在 App 裡開；`tests/externalLinks.test.ts` 檢查 `src/components` 裡每個 `http…` 連結都有 `target="_blank"`，模擬器上 S16 實際點過。目前手機設定頁看不到任何外部連結（推薦服務商在不顯示的舊雲端區塊裡）。
- **alert／confirm**：Capacitor 的 WebView 會顯示成 Android 對話框；`src/utils/nativeDialogs.ts` 只在 Electron 下替換，手機不受影響。新同步的確認視窗（讀回、刪除存檔點、兩組資料二選一、載入沒有 `_sync` 的備份）都是 `confirm`。
- **測試用的除錯掛鉤和兩台自動測試**（D12、B18～B22）：測試版（和沙盒加 `--new-sync`）才有 `window.__lifesyncSyncDebug`（`src/platform/syncDebugHook.ts`：看狀態、同步、改資料、存檔點、解決衝突），安裝版的電腦版不會載入這個檔。`npm run phone:e2e`（`scripts/phone-e2e.ts`）在程式裡開假雲端、建置並裝好測試版、開兩個沙盒，透過 Chrome 的除錯協定（CDP，`scripts/cdp.ts`）操作兩邊，跑 S1～S17（S17 是行動準則違反紀錄的跨裝置合併與撤銷）。安全規則寫在程式裡：只碰 `com.lifesync.app.test`；只用 `emulator-*`，實體手機要 `--serial` 加 `--allow-physical`、永遠不 `pm clear`；8765 被占用就不跑（同一時間只能跑一份）。S15（正式版雲端設定表單）只能手動。`scripts/sync-compare.ts` 也能讀手機測試版的資料檔（`adb:com.lifesync.app.test`，經 `run-as` 唯讀）。

## 9. 專注計時（Android）

原始決定 P1～P18 和實作時的修正 D1～D8 在第 4 階段計畫與修訂。模擬器上 `npm run phone:pomodoro-e2e` 跑 E1～E19；E15（鬧鐘音量 0）模擬器改不了音量，只能手動。實機要確認的見下面「模擬器測不到的」。

電腦版完全不變：新加的選項預設都是電腦版原本的行為，只有 `detectPlatform() === 'capacitor'` 時才走下面這條路；電腦版不會載入手機的外掛（動態 `import()`）。

### 程式在哪裡

- 原生（`android/app/src/main/java/com/lifesync/app/alarm/`）：`PomodoroAlarmPlugin.kt`（外掛）、`AlarmScheduler.kt`（排鬧鐘、三個頻道、通知）、`AlarmReceiver.kt`（鬧鐘觸發）、`RingingService.kt`（響鈴的前景服務）、`AlarmRingingActivity.kt`（鎖定畫面上的「停止鈴聲」畫面）、`AlarmFate.kt`（開 App 時判斷鬧鐘的下場）、`AlarmStore.kt`（紀錄，最多 50 筆）、`AlarmRequest.kt`（檢查參數）、`RingPolicy.kt`（前景服務類型、鈴聲順序、60 分鐘上限）、`XiaomiSettings.kt`（小米設定頁的候選清單）、`ShutdownReceiver.kt`。純規則的部分都有 JVM 單元測試（`npm run android:test`）。
- 網頁：`src/domain/pomodoroNative.ts`（狀態 → 計畫、開 App 時的判斷、通知和說明文字，純函式）、`src/hooks/usePomodoroNativeAlarm.ts`（把計畫交給外掛）、`src/platform/pomodoroNativeAlarm.ts`（外掛的轉接層）、`src/platform/pomodoroAlarmPlugin.ts`（外掛的型別）、`src/domain/alarmSetup.ts`（設定步驟、問題清單、文字）、`src/hooks/useAlarmPreflight.ts`（開始前檢查）、`src/components/Pomodoro/AlarmSetupSheet.tsx`（設定面板）、`src/components/Settings/PhoneAlarmCard.tsx`（設定頁的卡片）。
- 測試版的工具：`src/components/AlarmTest/AlarmTestPanel.tsx`、`src/platform/alarmTest.ts`（鬧鐘紀錄與小測試）、`scripts/pomodoro-e2e.ts`（模擬器自動測試）。

### 基本做法

- **計時不靠常駐**：時間一律由時間軸的時間點算（`src/domain/pomodoroClock.ts`），App 被系統關掉也不影響計時。只有**響鈴的那段時間**才開前景服務（讓 App 在背景也能一直做事的 Android 機制）。
- **原生端不改時間軸**（P5）：原生只排鬧鐘、響鈴、停鈴聲、記紀錄；換階段、暫停全在網頁做。
- **網頁怎麼告訴原生**（P6）：`planNativeAlarm(狀態)` 算出現在應該排著什麼，hook 比對上一次的計畫，只在需要時呼叫外掛（一次只做一批、照順序做；做完時狀態又變了，直接照最新的做）。所以每個按鈕都不用自己去叫外掛：

  | 網頁的狀態 | 計畫 | 外掛做什麼 |
  |---|---|---|
  | 待機、總結、結算 | `none` | 取消自己的鬧鐘、拿掉常駐通知 |
  | 專注、休息倒數中 | `countdown` | 排響鈴的鬧鐘（同一個時間、同一種已經排著就不重排） |
  | 心流 | `flowGuard` | 排不響的保護鬧鐘（同一個 `stateKey` 已經排著就不重排） |
  | 暫停中 | `paused` | 取消鬧鐘、常駐通知改成「已暫停・剩 12:34」 |
  | 倒數剛到 0、網頁還沒寫 `await_start` | `due` | 不做（避免排一個過去的時間被拒絕，D2） |
  | 時間到、在等下一步 | `awaiting` | 不做（原生在響） |
  | 時間到、按了「先關掉鈴聲」 | `awaitingMuted` | 停鈴聲、常駐通知改成「時間到，回到 LifeSync 按『開始休息』」 |

  - 響鈴時間＝`pomodoroClock({ nowMs: 很久以後 }).phaseEndMs`，和網頁寫 `await_start` 用的是同一個毫秒，不會隨現在時間浮動，中間完成任務也不會重排。
  - 排好後在 localStorage 記 `pomodoroNativeRun = {runId, kind, triggerAtMs, stateKey, exact}`；`kind` 是 `pomodoro:focus|break|flowGuard`。手機同時只有一個鬧鐘：取消前一律先 `getState()`，正在排的不是 `pomodoro:` 開頭（例如測試面板或設定時試響）就不取消（D6）。
  - **完整同步**：開 App、回到前景、收到 `alarmFired` 時，以 `getState().active` 為準：自己的鬧鐘在排但不是記錄的那個 → 收編；記錄的已經不在排 → 清掉；常駐通知不見了（例如 App 更新後）→ 重送。只有回到前景時才檢查該不該補響，免得響兩次（D6）。
- **誰來響**（P7、D6）：手機上網頁自己每 4 秒的鈴聲關掉（`usePomodoroAutoAdvance({ systemRings: true })`），一律由原生響，不會響兩次。任何一次外掛呼叫失敗，`systemRings` 就變 false，改回網頁自己響，下一次成功再交回原生。App 開著、時間到 3 秒後原生還沒在響（例如不準時的鬧鐘還沒送到），網頁叫 `ringNow` 補響；補響前先取消還在排的那個，但保留 `pomodoroNativeRun`（要靠它知道那次鈴聲有沒有被按掉）。

### 鬧鐘

- **準時鬧鐘**：有準時鬧鐘權限就用 `AlarmManager.setAlarmClock`（打瞌睡模式也準時，狀態列有鬧鐘圖示）。Android 13 以上靠 `USE_EXACT_ALARM`，安裝時自動給、用戶收不回（只有 Google Play 的政策限制它，自己裝 APK 不受限）；`SCHEDULE_EXACT_ALARM` 加 `maxSdkVersion="32"`，只給 Android 12 用。小米手機 一定是準時的。
- **不準時的鬧鐘**（P13、D4）：沒有權限（只有 Android 12 沒開、或測試版打開「假裝沒有準時權限」`forceInexact`）時改用 `setAndAllowWhileIdle`，回傳 `exact:false`。API 36 上系統給的時間窗是間隔的 ¾（最多 1 小時），而且在窗尾才送：25 分鐘的專注可能晚約 19 分鐘。設定和開始前檢查照實說「時間到可能會晚很久才響……App 開著時會照時間響」；「打開準時鬧鐘的設定」按鈕只在 Android 12（API 31、32）出現。
- 響鈴時間已經過了的不送（送了會被拒絕，誤切回網頁響鈴）。
- **心流的保護鬧鐘**（P8、D3、D4）：心流沒有倒數，在「專注＋心流的時間剛好滿 300 分鐘（抽卡券上限）」那一刻排一個不響的鬧鐘（已經滿了就排 300 分鐘後），一律 `setAndAllowWhileIdle`：不響、狀態列沒有鬧鐘圖示，只用來在開 App 時判斷「中間有沒有被強制停止、重開機」。觸發時原生把紀錄的時間往後移 300 分鐘、記 `guardFiredCount`、再排下一次，不標成「已響」（強制停止的偵測照樣有效），常駐通知換成「心流中・已滿 300 分鐘（獎勵上限）」。保護鬧鐘一律回 `exact:false`，不拿來警告用戶。
- **不做開機接收器、不做定時心跳**（P17）：重開機後不自己把鬧鐘排回去，下次開 App 才判斷（見下面）。

### 計時中的常駐通知（P14）

頻道 `pomodoro_countdown_v1`「專注計時倒數」（低重要性，不響不震），通知 id 7100，沒有按鈕：
- 專注、休息：系統內建倒數（不用每秒更新），標題「專注中（第 N 輪）／休息中／長休息中」，內文「預計 HH:MM 響鈴」。
- 心流：從階段開始往上數，內文「心流不倒數，不會響鈴」（滿 300 分鐘後改成上面那句）。
- 暫停：不動的「已暫停・剩 00:41」（和 App 裡的計時器同格式，D8）；心流暫停寫已進行多久。
- 時間到、鈴聲已關：「時間到，回到 LifeSync 按『開始休息』」（按鈕名稱照下一步）。
- 沒做 Android 16 的 Live Updates（狀態列上的倒數膠囊）。

### 響鈴（P1～P4、P18、D3）

- **前景服務 `RingingService`**：鬧鐘觸發時 `AlarmReceiver` 啟動它，它第一件事就把自己變成前景服務。類型照順序試：Android 14 以上、有準時權限時先 `systemExempted`（給有準時鬧鐘權限的 App 用），被拒絕再 `mediaPlayback`；Android 10～13 用 `mediaPlayback`；更舊的不寫類型。模擬器上每次都是 `systemExempted`（由鬧鐘觸發而允許）。
- **聲音和震動由服務自己放**：`MediaPlayer` 用鬧鐘音量（`USAGE_ALARM`）循環播放，依序試系統的鬧鐘鈴聲 → 通知音 → 來電鈴聲 → 系統嗶嗶聲；不內建鈴聲檔、**不改音量**。震動一直重複；拿部分喚醒鎖（讓 CPU 不睡）；要求短暫的音訊焦點（失敗不管）。
- **響鈴通知**：頻道 `pomodoro_ring_v2`「專注計時時間到」（高重要性、頻道本身不出聲不震動、鎖定畫面顯示全部內容、要求略過勿擾），通知 id 7102。內容例如「專注時間到」「完成第 1 輪，回到 LifeSync 按『開始休息』」，有「停止鈴聲」按鈕；點通知打開 App 也會停；滑掉通知也會停（API 36 上 delete intent 會送到，不用重貼，E5）。不用 `setSilent`（androidx 會連跳出通知和全螢幕一起擋掉）。
  - **勿擾模式**：頻道的「略過勿擾」要用戶另外給 LifeSync 勿擾權限才生效，App 沒有要這個權限；聲音走鬧鐘音量，勿擾通常放行鬧鐘，但沒測過，留給小米實測。
- **鎖定畫面上的「停止鈴聲」畫面**（`AlarmRingingActivity`）：螢幕關著或鎖著時，全螢幕通知（full-screen intent）打開這個原生畫面：大字寫是什麼時間到了、大大的「停止鈴聲」和「打開 LifeSync」（先請系統解鎖，再開 App、停鈴聲）。設成鎖著也能顯示、會點亮螢幕、不出現在最近使用的 App、自己一個工作。網頁畫面永遠不顯示在鎖定畫面上。按返回鍵只關掉這個畫面，鈴聲照響（E19）。
  - Android 14 起全螢幕通知要權限（`canUseFullScreenIntent()`）。沒有時：設定面板多一步「螢幕關著時會亮起來」、開始前檢查列成提示（不擋開始），按鈕打開系統的那一頁；時間到只有跳出通知和聲音（E13）。
- **60 分鐘自動停**（P18）：響滿 `RingPolicy.SAFETY_LIMIT_MS`（60 分鐘）停聲音和震動，留一則通知（id 7103）「鈴聲響了 60 分鐘，已自動停了」，記 `ringStoppedBy: 'safety_limit'`。用戶想要不限時間的話，把這個常數改成 `Long.MAX_VALUE`。
- **服務起不來時的備用**：系統不讓 App 從背景開前景服務時，改發舊頻道 `pomodoro_alarm_v1`「專注計時鈴聲（備用）」的通知（id 7101），鈴聲和震動寫在頻道上、加 `FLAG_INSISTENT` 一直重複。缺點：拉下通知列鈴聲就停。
- **正在響的狀態**記在 `AlarmStore`（程序死了還在）和程序裡的旗標。記著「服務在響」、程序裡卻沒在響＝響到一半程序被系統關掉，記成 `process_died`；這不算用戶按掉，等待中打開 App 會重新響（D2）。
- **鈴聲停了 → 網頁**：原生送 `ringingStopped`，`by` 是 `notification_button`、`notification_swipe`、`notification_tap`、`fullscreen_button`、`safety_limit` 時當成用戶按掉：等待中的網頁設 `alarmMuted = true`，畫面寫「鈴聲已關掉」。`app`（網頁自己叫停的）和 `process_died` 不算（D6）。網頁上按「開始休息／開始專注」「繼續心流」「先關掉鈴聲」、停止，都會經由排新的、取消或 `stopRinging` 把鈴聲停掉。

### 開 App 時判斷「App 沒在跑的那段時間」（決定 C，P9、D2、D6）

決定 C：滑掉 App、被系統在背景關掉都**照常計時**；只有重開機、強制停止才比照電腦版「程式關掉」，停在那時的剩餘時間。

1. **原生記下每個鬧鐘的下場**（`AlarmFate`，外掛每次載入時做）：響了（FIRED）、還排著（STILL_SCHEDULED）、時間過了卻沒送到（NOT_DELIVERED：準時鬧鐘寬限 60 秒，不準時的寬限「系統時間窗＋15 分鐘」）、因重開機不見（LOST_REBOOT）、同一次開機裡不見（LOST_FORCE_STOP）。重開機和強制停止都會清掉 App 的鬧鐘（Android 15 起強制停止會取消所有 PendingIntent）；從最近使用滑掉、在背景被關掉不會。
   - **重開機**：開機次數（`Settings.Global.BOOT_COUNT`）變了，拿不到時看估算的開機時間差超過 5 分鐘。停止時間用關機廣播的時間（`ACTION_SHUTDOWN`，寫在 manifest 收不到，要在 App 執行時登記）；沒收到（`adb reboot`、沒電）就用最後一次確定 App 還在跑的時間（開 App、切到前景或背景、排鬧鐘時記），寧可少算。
   - **強制停止**：停止時間用系統的結束紀錄（`ApplicationExitInfo`），濾掉 WebView 子程序和說明文字是「remove task」（滑掉）、「kill background」（背景被關）的紀錄（Android 16 把這些和強制停止記成同一個原因代號 10）；拿不到就用最後一次確定還在跑的時間。原因看代號：10、11 或沒有紀錄 → 強制停止，16 → App 更新，其他 → 不知道；只有代號確定是強制停止時才算「確定」（小米的說明文字可能和原生不同，所以不看文字判斷原因）。
2. **網頁做一次判斷**（`decideStartup`，在網頁處理「時間到」或排鬧鐘之前）。Android 上 `loadPomodoroState(..., { closeRule: 'native' })` 不自動補暫停，`usePomodoroAutoAdvance({ suspendTimeouts: true })` 讓網頁在判斷完之前不寫 `await_start`：
   - 待機、總結、結算、暫停中 → 不做什麼。
   - 在等下一步：手機上鈴聲已經被按掉 → `alarmMuted = true`；手機沒在響、也沒響過（例如時間到之前 App 被停掉）→ 補響。
   - 計時中：鬧鐘響過、取消過、沒送到、還排著 → **照常計時**。LOST_REBOOT／LOST_FORCE_STOP → 在停止時間補一筆 `pause_start`（`reason: 'app_closed'`），停止時間夾在「時間軸最後一個事件」和「現在」之間；停止時間已經過了這段的結束時間 → 照常處理「時間到」（網頁寫 `await_start`、補響）。
   - 用電腦版規則（`lastPomodoroTick` 空了 10 秒以上就補暫停）的情況：沒有這一輪的鬧鐘紀錄（剛升級）；同一個鬧鐘已經判斷過一次（不重用舊的停止時間）；`getState()` 失敗或 3 秒沒回應（這時不記「已判斷」，下次再判）。所以 Android 上也照樣每秒寫 `lastPomodoroTick`。
   - 判斷結果只在用戶這段時間沒動過時間軸才套用；判斷完記 `pomodoroNativeVerdictRunId`。
3. **App 更新**：API 36 上 `adb install -r` 後鬧鐘還在（STILL_SCHEDULED），照常計時，只有常駐通知被清掉，開 App 時補回（D4、E17）。「更新時停了下來」那句只在手機廠商更新時會清掉鬧鐘才會看到。

**畫面上的說明**（P10、D7）：原因存在 localStorage 的 `pomodoroStopNotice = {cause, atMs, confirmed}`（不放進同步的資料）。專注計時畫面原本那行「程式關閉期間不計時……」在手機上照原因換一句：
- 重開機：「手機重新開機的這段時間不計時，已暫停在關機時的剩餘時間；按 ▶ 繼續」
- 強制停止：「LifeSync 被強制停止，停止期間不計時……」；沒有確定時多一句「（可能是手機的清理或省電功能）」；底下多一個「重新帶我設定」按鈕。
- 更新：「LifeSync 更新時停了下來，這段時間不計時……」
- 不知道：「LifeSync 被手機關掉了，關掉期間不計時……」

只有 `atMs` 和時間軸上最後一次 `app_closed` 暫停相差 2 秒內才用這些句子，否則用電腦版那句，舊的紀錄不會講錯原因。

### 鬧鐘設定面板和開始前檢查（P11、P12、P15、D1、D7）

- **什麼時候出現**：手機上第一次按「開始專注」（localStorage `lifesyncAlarmSetup` 還沒有 `doneAt`）跳出完整的「設定專注計時的鬧鐘」。底下兩個按鈕「設定好了，開始專注」（記為設好）和「之後再說，先開始專注」（開始但不記，下次還會跳出來）；按 X、背景、返回鍵只關掉、不開始。從設定頁或強制停止的說明打開時，按鈕是「設定好了」「之後再說」，都不會開始。另有「重新檢查」按鈕（調音量不會觸發「回到前景」）；從系統設定頁回來時也會自己重讀。
- **步驟**（照順序，條件不符的不顯示；打開時決定一次清單，之後只更新「看起來已經設好／還沒設好」）：
  1. 讓 LifeSync 可以發通知（允許通知，或打開通知設定）
  2. 時間到的通知要會跳出來、鎖定畫面也看得到（打開「專注計時時間到」那一項的設定）
  3. 讓鬧鐘準時響（只在沒有準時權限時）
  4. 螢幕關著時會亮起來（只在沒有全螢幕通知權限時）
  5. 把鬧鐘音量調大（只在鬧鐘音量是 0 時；沒有按鈕，說明怎麼調）
  6. 小米：打開「自動啟動」
  7. 小米：省電策略設成「無限制」；不是小米的手機在還受省電限制時改成「讓 LifeSync 不受省電限制」（系統的詢問視窗）
  8. 小米：在「最近使用的 App」裡鎖定 LifeSync（沒有設定頁可開，只有說明）
  9. 小米、可以不做：「鎖定畫面顯示」「後台彈出介面」（在「其他權限」頁）
  10. 試一次鈴聲（10 秒後響，`kind = 'setup:testRing'`）。專注計時沒閒著、或已經有別的鬧鐘在排或在響時不能按；試響還在等時開始專注，會被專注計時的鬧鐘換掉。
- **小米的判斷**：製造商或品牌符合 `/xiaomi|redmi|poco/i`。測試版可以用 localStorage `lifesyncAlarmSetupXiaomi = 'on' | 'off'` 強制顯示或不顯示（App ID 不是 `.test` 結尾時不理）。
- **小米的設定頁**：都不是公開的介面，依序試（`XiaomiSettings.kt`）：自動啟動 `com.miui.securitycenter/com.miui.permcenter.autostart.AutoStartManagementActivity`；省電策略 `com.miui.powerkeeper/.ui.HiddenAppsConfigActivity`；其他權限 `miui.intent.action.APP_PERM_EDITOR`（`PermissionsEditorActivity`）。打不開就改開小米安全中心裡 LifeSync 的「應用程式資訊」（`ApplicationsDetailsActivity`），最後才是系統的應用程式資訊頁。打得開也不保證是對的那一頁，所以 App 照實說打開了哪一頁，再問「有看到這個開關嗎？」有／沒有；答「沒有」就顯示自己找的步驟。答案記在 `lifesyncAlarmSetup.xiaomiAnswers`（「鎖定」那一步只問、不記）。App 沒有方法檢查自動啟動、鎖定有沒有開，所以不假裝能偵測。省電：系統回報「不受電池最佳化限制」時寫「看起來已經設好」；回報 false 在小米上不說「還沒設好」（設成「無限制」不一定會讓系統這樣回報）。正式版的 manifest 有 `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`（lint 有 Play 商店政策警告，我們自己裝 APK，不影響）。
- **開始前檢查**（`useAlarmPreflight`）：做過設定之後，每次從待機按「開始專注」先讀 `getStatus()`。警告：通知沒開、「專注計時時間到」被關掉或不會跳出來、鎖定畫面看不到、不能用準時鬧鐘、鬧鐘音量 0；提示（不擋）：沒有全螢幕通知權限。有警告時跳出「開始前，有幾件事可能讓鈴聲出問題」，每項有修正按鈕，另有「先這樣，照樣開始」。按過一次「先這樣，照樣開始」之後，只有出現新的警告才會再跳出來（記下的是警告項目的雜湊）。
- **設定頁的卡片**「專注計時的鬧鐘」（只在手機）：顯示現在的設定有沒有問題、上次設定的日期，按鈕「帶我設定」或「重新帶我設定」；在雲端圖庫卡片上面。
- HyperOS 3 繁體中文介面上的實際名稱（懸浮通知、省電策略、其他權限……）是照 MIUI 時代寫的，要在小米實機上對過再更正。

### 鬧鐘紀錄與小測試（只在測試版）

設定頁最下面的「鬧鐘紀錄與小測試」只在「LifeSync 測試版」（桌面名稱「LS 測試版」）出現。正式版連這個畫面的檔案都不打包（`vite.config.ts` 的 `includesAlarmTestPanel`、`src/platform/buildInfo.ts` 的 `ALARM_TEST_PANEL_IN_BUILD`，`tests/alarmTestPanelGate.test.tsx` 固定住）。它列出手機上每一次鬧鐘的結果（專注計時、設定時試響、這裡的小測試）、系統結束紀錄的原始說明和小米步驟的回答，給用戶截圖回報；專注計時沒閒著時「開始測試」不能按，也不提供取消專注計時鬧鐘的按鈕（D5）。測試版另有 `window.__lifesyncPomodoroDebug`（`plan()`、`stored()`、`native()`、`shorten(秒)`、`forceInexact(on)`），正式版沒有。

### 權限（`android/app/src/main/AndroidManifest.xml`）

`USE_EXACT_ALARM`、`SCHEDULE_EXACT_ALARM`（到 API 32）、`POST_NOTIFICATIONS`、`VIBRATE`、`USE_FULL_SCREEN_INTENT`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_SYSTEM_EXEMPTED`、`FOREGROUND_SERVICE_MEDIA_PLAYBACK`、`WAKE_LOCK`、`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`。服務宣告 `foregroundServiceType="systemExempted|mediaPlayback"`。

### 模擬器測不到、要在小米上確認的

- **小米 HyperOS 會不會把 App 強制停止**：HyperOS 的「清除全部」、手機管家「加速」、超級省電有 logcat 為證會真的強制停止 App；單純滑掉一個 App 會不會，只有未經證實的說法。被強制停止時照上面的判斷停在當時的剩餘時間（決定 C），不會亂算。如果做完三項設定後滑掉或「清除全部」還是會暫停，仍照決定 C。
- 其他：鬧鐘音量 0 的警告（E15）；小米三個設定頁打不打得開、名稱對不對；鎖定畫面上的「停止鈴聲」畫面（小米預設可能擋「鎖定畫面顯示」）和返回鍵；小米的省電和背景限制下準不準時（模擬器的打瞌睡模式不能代表）；小米通知列上滑掉響鈴通知；勿擾模式；HyperOS 上的強制停止、重開機有沒有留下同樣的紀錄；鈴聲實際聽不聽得到、夠不夠大聲；HyperOS 4（Android 17）推送後再測一次（Android 17 加強了背景播放聲音的限制，照官方說法前景服務加 `USAGE_ALARM` 符合，要實測）。
- 步驟在[手動檢查清單](manual-checks.md)「手機：專注計時鬧鐘」。

### 其他

- 專注計時的狀態存在 WebView 的 localStorage（App 被關掉後還在）；進行中的狀態不同步（每台各自獨立），完成的專注紀錄會同步。上面提到的 `pomodoroNativeRun`、`pomodoroNativeVerdictRunId`、`pomodoroStopNotice`、`lifesyncAlarmSetup` 也都只在這支手機。

## 10. 開發時的安全規則

- **測試不寫入真實資料**（專案的 `data\`、`%APPDATA%\lifesync-app\`）：電腦版一律用沙盒（`npm run sandbox`，見[開發說明](development.md)）；要用真實資料時只用 `--copy`／`--copy-installed` 複製進沙盒，原檔只讀不寫。`npm run dev` 會直接讀寫專案的 `data\`。碰真實資料複本的工具（`scripts/sync-dry-run.ts`）只接受沙盒資料夾、只讀不寫、只印筆數和雜湊（A18）。
- **測試不碰真正的雲端**：所有雲端測試只用本機測試伺服器（`scripts/mock-webdav.ts`），靠第 8 節的連線對象防護擋住其他主機。沙盒複製資料時會清掉雲端設定；新同步的測試連線設定放在系統暫存資料夾的 `lifesync-sync-test\config.json`（`scripts/dev-sandbox.ts` 建立：假雲端 `http://127.0.0.1:8765/` 的測試帳密，加一組隨機產生的測試用主密碼，不是用戶真正的主密碼），主程序只接受連到 127.0.0.1、localhost 的網址（`newSyncMain.ts` 的 `readSyncTestConfig`）。手機測試版在建置時把同一份 `config.json` 放進 APK（只有 `dev` flavor，見第 8 節「測試版和正式版是兩個 App」）；正式版的 debug 版雖然有可以填的表單，連線對象防護一樣只准本機測試伺服器。
- **電腦版的新同步預設關閉**：打開只有兩種情況（`electron/syncIdentity.ts` 的 `isNewSyncEnabled(env, setting)`）：沙盒（設了 `LIFESYNC_DATA_DIR`）而且 `LIFESYNC_NEW_SYNC=1`（`--new-sync`），用測試設定；或本機開關檔 `lifesync-new-sync.json` 是 `enabled:true`（只屬於這台電腦、不同步、不進備份），用用戶的雲端設定（第 7 節「電腦版的開關」）。開關檔只有用戶在「雲端」卡片打開、關閉「自動同步」開關時才寫；沙盒裡按的話寫進沙盒自己的 `.electron-userdata`，連線對象防護照樣只准本機。關閉時（測試確認和改版前一樣，A19、S4）：
  - 不建立、不讀身分檔，不寫 `_sync`、不做第 4 節的轉換、不寫 `/LifeSync/`；雲端完全走舊的整份上傳／下載；關窗前同步、本機存檔點的處理程序都不註冊。
  - 完成次數照舊最少扣到 0（券一律照實扣，和開關無關）。
  - 只有第 1 節那三條一直開著：格式版本保護、`_sync` 帶過去、匯入匯出去掉 `_sync`。
  - 手機沒有舊的同步方式，一律用新同步，這個開關對手機沒有意義。
- **舊版電腦程式不能把新格式弄壞**：新格式寫在雲端的新資料夾，舊版只認得 `lifesync_backup_e2ee.dat`，碰不到；那個檔不刪不改。資料檔有 `formatVersion`，以後的版本遇到更新的格式會拒絕存檔。沒有這個保護的舊版萬一開到新格式的資料檔，會保留 `_sync`，它做的變動在新版下次開檔時會比對出來（第 1 節）。
- **簽章金鑰和密碼不進 Git**（專案是公開的，S9）：`npm run android:keystore` 把金鑰、密碼檔、指紋檔放在 `%USERPROFILE%\.lifesync-signing\`（或 `LIFESYNC_SIGNING_DIR`／`--dir`），拒絕放在專案裡、拒絕覆蓋；打包時的設定檔位置可以用 `LIFESYNC_SIGNING_PROPERTIES` 換，也拒絕在專案裡。`.gitignore` 擋 `*.jks`、`*.keystore`、`keystore.properties`。細節見[打包說明](build-and-packaging.md)第 6 節。
- **手機的自動測試只碰測試版**（`scripts/phone-e2e.ts`、`scripts/sync-compare.ts` 程式裡檢查）：只操作 `com.lifesync.app.test`，正式版 `com.lifesync.app` 一律拒絕；只用模擬器，實體手機要明確加 `--allow-physical`，而且永遠不清除它的 App 資料（`pm clear`）。正式版的 debug 版只在模擬器上手動測（S15），不裝到用戶的手機：debug 金鑰簽的版本會擋住正式簽章的版本蓋過去安裝（B23）。
