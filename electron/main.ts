import { app, BaseWindow, BrowserWindow, ipcMain, Menu, safeStorage, dialog, session, shell } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import type { IpcMainEvent, MenuItemConstructorOptions, WebContents } from 'electron';
import { setupCloudHandlers, setAbortFlag } from './cloudManager.ts';
import { performNewSyncPreflight, setupSyncDavHandlers } from './syncDavHandlers.ts';
import { createSyncIdentityStore, isNewSyncEnabled, newSyncConfigSource, recordCommittedWrite, setupSyncIdentityHandlers } from './syncIdentity.ts';
import { setupCloseSync, setupNewSyncMainHandlers } from './newSyncMain.ts';
import type { CloseSyncHandle } from './newSyncMain.ts';
import { createNewSyncSettingStore, dataFileHasSyncMeta, dataFileSyncDataSetId, setupNewSyncSettingHandlers } from './newSyncSetting.ts';
import { createLegacyCleanup } from './legacyCleanupMain.ts';
import { readDataFileSyncMeta, readUserCloudConnection, sandboxDialogAnswer, setupLegacyCleanupHandlers } from './legacyCleanupWiring.ts';
import { createUnusedImages } from './unusedImagesMain.ts';
import { moveToSandboxTrash, readDiskImageRefs, sandboxRecentMs, sandboxTrashDir, sandboxUnusedImagesDialogAnswer, setupUnusedImagesHandlers, userCloudConnectionOrNull } from './unusedImagesWiring.ts';
import { createGalleryLock, GALLERY_BUSY_MESSAGE } from './galleryLock.ts';
import type { GalleryLock } from './galleryLock.ts';
import { createStorage } from './storage.ts';
import { resolveImageReadPath, copyImageIntoGallery, copyImageIntoGalleryByContent, removeLeftoverGalleryTemps } from './galleryFiles.ts';
import { restoreBackupGallery } from './backupGallery.ts';
import { setupSyncGalleryHandlers } from './syncGalleryMain.ts';
import { createBackupZipMain, setupBackupZipHandlers } from './backupZipMain.ts';
import { sandboxZipDialogDir, sandboxZipDialogs } from './sandboxZipDialogs.ts';
import { isImportableData, toOutgoingData } from '../src/shared/cloudSecrets.ts';
import { decideWindowOpen } from './windowOpen.ts';
import { setupSingleInstance } from './singleInstance.ts';
import { buildMessageBoxOptions, confirmResultFromResponse } from './nativeDialogs.ts';
import type { DialogKind } from './nativeDialogs.ts';
import { createFocusDiagnostics } from './focusDiagnostics.ts';
import { describeFileError, NOT_LIFESYNC_BACKUP_MESSAGE } from '../src/shared/errorMessages.ts';
import { nodeError } from './nodeError.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import type {
  ExportFullBackupPayload,
  ExportFullBackupResult,
  ImportFullBackupResult,
  LoadResult,
  ReadFullBackupDataResult,
  RestoreFullBackupGalleryResult,
  RestoreBackupResult,
  SaveResult,
  SaveSyncResult,
  ScanFolderResult,
  SnapshotPayload,
  SnapshotResult,
  SyncedImage,
  SyncImagesResult,
} from '../src/types/electronApi.ts';

// IPC 處理程序的參數與回傳值照 src/types/electronApi.ts（畫面透過 electron/preload.ts 呼叫）。
// 參數是畫面傳來的；會碰到檔案路徑的（讀圖片、複製圖片）另外檢查，其他和原本一樣沒有另外檢查格式。

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


let mainWindow: BrowserWindow | undefined;
/** 關窗前同步（新同步沒開、還沒有視窗時 null） */
let closeSync: CloseSyncHandle | null = null;
let abortLocalSync = false;

// 數據文件路徑
// 設了 LIFESYNC_DATA_DIR（沙盒、測試用）時，資料與 Electron 自己的設定、快取都放進該資料夾，
// 完全不碰安裝版的真實資料。setPath 必須在 app ready 之前呼叫。
const SANDBOX_DATA_DIR = process.env.LIFESYNC_DATA_DIR ? path.resolve(process.env.LIFESYNC_DATA_DIR) : null;
if (SANDBOX_DATA_DIR) {
  app.setPath('userData', path.join(SANDBOX_DATA_DIR, '.electron-userdata'));
}
const DATA_DIR = SANDBOX_DATA_DIR
  ? SANDBOX_DATA_DIR
  : app.isPackaged
    ? path.join(app.getPath('userData'), 'data')
    : path.join(app.getAppPath(), 'data');
const GALLERY_DIR = path.join(DATA_DIR, 'gallery');

// 焦點診斷（「點輸入框沒有游標、打不了字」時用）：平常不記錄，Ctrl+Shift+F11 開關、Ctrl+Shift+F12 記下狀態。
// LIFESYNC_DEBUG=1 啟動時一律記錄。說明見 src/utils/focusDiagnostics.ts、手動檢查清單「F2」。
const focusDiagnostics = createFocusDiagnostics({
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  getWindow: () => mainWindow,
  dataDir: DATA_DIR,
  settingsFile: path.join(app.getPath('userData'), 'focus-diagnostics.json'),
  forceEnabled: process.env.LIFESYNC_DEBUG === '1',
});

// 打包版同時只能開一個程式，第二次開啟時把已開的視窗叫到前面（開發版不限制，原因見 singleInstance.ts）。
// 必須在上面換掉 userData 之後才申請：鎖是依 userData 區分的，沙盒才會有自己的一把鎖。
const isPrimaryInstance = setupSingleInstance(app, () => mainWindow);
if (!isPrimaryInstance) {
  // 已經有一個在跑了：這個程序不開視窗、不讀寫資料，直接結束
  app.quit();
}

// 密碼的加密方式與舊版相同（safeStorage + base64），舊資料可以照常解開。
// safeStorage 要在 app ready 之後才能用；這兩個函式只會在 IPC 呼叫時執行，那時視窗已建立。
const decryptSecret = (encryptedBase64: string) => {
  if (!safeStorage.isEncryptionAvailable()) return encryptedBase64;
  // 解不開時會丟錯，由 storage 保留原本的加密字串
  return safeStorage.decryptString(Buffer.from(encryptedBase64, 'base64'));
};
const storage = createStorage({
  dataDir: DATA_DIR,
  encrypt: (plainText) => {
    if (!safeStorage.isEncryptionAvailable()) return plainText;
    return safeStorage.encryptString(plainText).toString('base64');
  },
  decrypt: decryptSecret,
});

async function ensureDataDir() {
  try {
    await fs.access(DATA_DIR);
  } catch {
    await fs.mkdir(DATA_DIR, { recursive: true });
  }
}

async function ensureGalleryDir() {
  await ensureDataDir();
  try {
    await fs.access(GALLERY_DIR);
  } catch {
    await fs.mkdir(GALLERY_DIR, { recursive: true });
  }
}

// 打包版載入的頁面
const INDEX_HTML = path.join(__dirname, '../dist/index.html');

/**
 * 主視窗只能停留在程式自己的頁面：
 * 開發時是 Vite 開發伺服器的同一個網站，打包後是本機的 dist/index.html。
 * 重新整理（Ctrl+R）與 Vite 熱更新的整頁重載都是回到同一頁，不受影響。
 */
function isOwnPage(targetUrl: string | undefined): boolean {
  // 沒有網址時 new URL 會丟錯，結果一樣是 false；先判斷只是讓型別檢查知道
  if (targetUrl === undefined) return false;
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    return false;
  }
  if (process.env.VITE_DEV_SERVER_URL) {
    try {
      return url.origin === new URL(process.env.VITE_DEV_SERVER_URL).origin;
    } catch {
      return false;
    }
  }
  if (url.protocol !== 'file:') return false;
  try {
    const target = path.resolve(fileURLToPath(url));
    const index = path.resolve(INDEX_HTML);
    return process.platform === 'win32'
      ? target.toLowerCase() === index.toLowerCase()
      : target === index;
  } catch {
    return false;
  }
}

/**
 * 除錯輸出（只在設定 LIFESYNC_DEBUG=1 時啟用）：
 * 把畫面的主控台訊息（含 CSP 違規）、載入失敗，以及載入完成後的畫面概況印到主程序的輸出。
 */
function attachDebugOutput(webContents: WebContents) {
  webContents.on('console-message', (event) => {
    const { level, message, lineNumber, sourceId } = event;
    console.log(`[debug][console:${level}] ${message}${sourceId ? ` (${sourceId}:${lineNumber})` : ''}`);
  });
  webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    console.log(`[debug][did-fail-load] ${errorCode} ${errorDescription} ${validatedURL} mainFrame=${isMainFrame}`);
  });
  const printSummary = (label: string) =>
    webContents
      .executeJavaScript(
        "JSON.stringify({ textLength: document.body.innerText.length, styleTags: document.querySelectorAll('style').length })",
      )
      .then((summary) => console.log(`[debug][${label}] ${summary}`))
      .catch((error: unknown) => console.log(`[debug][${label}] executeJavaScript 失敗: ${nodeError(error).message}`));
  webContents.on('did-finish-load', () => {
    printSummary('did-finish-load');
    // 資料是非同步載入的，幾秒後再看一次實際畫面
    setTimeout(() => {
      if (!webContents.isDestroyed()) printSummary('did-finish-load+3s');
    }, 3000);
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    autoHideMenuBar: true, // 自動隱藏選單列（按下 Alt 鍵才會顯示）
    webPreferences: {
      backgroundThrottling: false, // 禁用背景節流，確保番茄鐘在視窗不在焦點時也能持續運行
      // 建置後的 preload 是 dist-electron/preload.js（vite-plugin-electron 從 electron/preload.ts 建置）
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    title: 'LifeSync',
    icon: path.join(__dirname, '../public/app-icon.png'),
  });

  // 禁止畫面被導到別的網址（例如把檔案拖進視窗、點到沒開新視窗的外部連結）
  mainWindow.webContents.on('will-navigate', (event, legacyUrl) => {
    const targetUrl = event.url ?? legacyUrl;
    if (!isOwnPage(targetUrl)) {
      event.preventDefault();
      console.warn('[security] 已阻止頁面跳轉:', targetUrl);
    }
  });

  // 攔截所有「開新視窗」（設定頁的外部連結、window.open）：
  // http／https 網址交給系統預設的瀏覽器開，看得到網址；其他一律不開，也從不開新的 Electron 視窗
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const decision = decideWindowOpen(url);
    if (decision.action === 'external') {
      shell.openExternal(decision.url).catch((error) => {
        console.error('[security] 無法用瀏覽器開啟連結:', decision.url, error.message);
      });
    } else {
      console.warn('[security] 已阻止開新視窗:', url);
    }
    return { action: 'deny' };
  });

  // 保險：視窗重新拿到焦點時，一併把鍵盤焦點交給頁面（開發者工具正在用時不搶它的焦點）。
  // 注意：實測「原生 confirm 關掉後頁面沒有焦點」那種狀態，這一行修不好（Electron 以為頁面已有焦點，
  // webContents.focus() 什麼都不做），真正修好的是下面 page-refocus 的做法；這裡只是成本很低的額外保險。
  mainWindow.on('focus', () => {
    const contents = mainWindow?.webContents;
    if (!contents || contents.isDestroyed()) return;
    if (contents.isDevToolsOpened() && contents.isDevToolsFocused()) return;
    contents.focus();
  });

  focusDiagnostics.attach(mainWindow);

  // 新同步打開時：關窗先藏起視窗、讓畫面存檔並同步，最多等幾秒（A11）。沒開時什麼都不註冊
  closeSync = setupCloseSync(mainWindow, ipcMain, { enabled: NEW_SYNC_ENABLED });

  if (process.env.LIFESYNC_DEBUG === '1') attachDebugOutput(mainWindow.webContents);

  // 開發環境使用 Vite 開發伺服器，生產環境加載打包後的 index.html
  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(INDEX_HTML);
  }
}


app.whenReady().then(() => {
  if (!isPrimaryInstance) return;

  // 定義基本的快速鍵選單，保留全螢幕與開發者工具功能
  const template: MenuItemConstructorOptions[] = [
    {
      // 有指定 label 時選單顯示這個文字，role 照樣負責實際的動作
      label: '檢視',
      submenu: [
        { role: 'reload', label: '重新載入', accelerator: 'CmdOrCtrl+R' },
        { role: 'forceReload', label: '強制重新載入', accelerator: 'CmdOrCtrl+Shift+R' },
        { role: 'toggleDevTools', label: '開發者工具', accelerator: 'F12' },
        { type: 'separator' },
        { role: 'zoomIn', label: '放大', accelerator: 'CmdOrCtrl+=' },
        { role: 'zoomIn', label: '放大', accelerator: 'CmdOrCtrl+Plus', visible: false },
        { role: 'zoomIn', label: '放大', accelerator: 'CmdOrCtrl+numadd', visible: false },
        { role: 'zoomOut', label: '縮小', accelerator: 'CmdOrCtrl+-' },
        { role: 'zoomOut', label: '縮小', accelerator: 'CmdOrCtrl+numsub', visible: false },
        { role: 'resetZoom', label: '實際大小', accelerator: 'CmdOrCtrl+0' },
        { role: 'resetZoom', label: '實際大小', accelerator: 'CmdOrCtrl+num0', visible: false },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全螢幕', accelerator: 'F11' },
        { type: 'separator' },
        ...focusDiagnostics.menuItems,
      ]
    }
  ];
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);

  // 程式沒有用到相機、麥克風、通知、剪貼簿等需要權限的功能，網頁提出的權限要求一律拒絕
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(false);
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// --- IPC Handlers (遷移自 server.ts) ---

// 圖庫的共用鎖：上傳圖庫、下載圖庫、從資料夾加入圖片、清掉沒用到的圖片不能同時進行
const galleryLockCore = createGalleryLock();
// 新同步打開時圖庫改由新同步管（自動同步），行為跟以前完全一樣：不拿鎖、不會被擋。只有新同步關著時才真的互相排隊
// （NEW_SYNC_ENABLED 在下面才算出來，這裡每次呼叫時才看）
const galleryLock: GalleryLock = {
  tryAcquire: () => (NEW_SYNC_ENABLED ? () => {} : galleryLockCore.tryAcquire()),
  get busy() {
    return !NEW_SYNC_ENABLED && galleryLockCore.busy;
  },
};

// 註冊雲端處理程序
setupCloudHandlers(ipcMain, { GALLERY_DIR, galleryLock });

// 新同步的開關（第 6 階段 S1–S3）：沙盒加 --new-sync（測試開關），或用戶在設定頁打開的開關檔
// <userData>/lifesync-new-sync.json。啟動時讀一次就固定，改開關要重新啟動 App 才生效。
// 開關檔只讀不建立；沒有檔或壞掉＝關（壞掉時記一行警告，不改寫）。
const newSyncSettingStore = createNewSyncSettingStore({ dir: app.getPath('userData') });
const NEW_SYNC_SETTING_AT_START = newSyncSettingStore.read().setting;
const NEW_SYNC_ENABLED = isNewSyncEnabled(process.env, NEW_SYNC_SETTING_AT_START);
/** test＝沙盒的測試用雲端設定；user＝用戶自己的 data.cloudConfig；沒開時 null */
const NEW_SYNC_CONFIG_SOURCE = newSyncConfigSource(process.env, NEW_SYNC_SETTING_AT_START);

// 新同步沒開時這兩個處理程序只回 NEW_SYNC_DISABLED，身分檔不會被建立
const syncIdentity = createSyncIdentityStore({ dir: app.getPath('userData'), enabled: NEW_SYNC_ENABLED });
setupSyncIdentityHandlers(ipcMain, syncIdentity);
// 連線的防護照 LIFESYNC_DATA_DIR：安裝版不限主機、沙盒只准連本機（用戶自己打開的也一樣）；都只准一條連線、不跟轉址
setupSyncDavHandlers(ipcMain, { enabled: NEW_SYNC_ENABLED });
// 測試用雲端設定（來源是 user 時回 USER_CONFIG）、本機存檔點資料夾（沒開時不註冊）
setupNewSyncMainHandlers(ipcMain, {
  enabled: NEW_SYNC_ENABLED,
  env: process.env,
  dataDir: DATA_DIR,
  configSource: NEW_SYNC_CONFIG_SOURCE ?? 'test',
});

// 開關的四個 IPC（一定註冊，關著時「啟用新同步…」要用）。寫好開關、下次啟動的狀態不同時重新啟動 App；
// 開著要關時先走一次關窗前同步。畫面要在呼叫之前自己先存好；關窗時的 beforeunload 照舊補存（newSyncSetting.ts）
setupNewSyncSettingHandlers(ipcMain, {
  store: newSyncSettingStore,
  active: NEW_SYNC_ENABLED,
  configSource: NEW_SYNC_CONFIG_SOURCE,
  env: process.env,
  preflight: (config) =>
    performNewSyncPreflight(config, {
      localHasSync: () => dataFileHasSyncMeta(storage.dataFile),
      localDataSetId: () => dataFileSyncDataSetId(storage.dataFile),
    }),
  syncBeforeDisable: () => closeSync?.syncBeforeQuit() ?? Promise.resolve(),
  // 開關檔寫不進去、新同步沒關成：之後關窗照常先同步再關
  cancelSyncBeforeDisable: () => closeSync?.cancelPresync(),
  relaunch: () => {
    app.relaunch();
    app.quit();
  },
});

// 清掉舊版雲端檔案（第 6 階段 S8、WP8；electron/legacyCleanupWiring.ts）：只有新同步用你自己的雲端設定開著時才註冊。
// 雲端設定、_sync 每次從資料檔讀（只讀）；最後確認是主程序的 Windows 訊息框（預設按鈕是「取消」）。
// 沙盒裡另外設 LIFESYNC_SANDBOX_CLEANUP_DIALOG=confirm|cancel 時不跳視窗、照那個值回答（只給自動測試用）
if (NEW_SYNC_ENABLED && NEW_SYNC_CONFIG_SOURCE === 'user') {
  setupLegacyCleanupHandlers(ipcMain, {
    cleanup: createLegacyCleanup({
      getConfig: () => ({
        connection: readUserCloudConnection(storage.dataFile, decryptSecret),
        deviceId: syncIdentity.get().deviceId,
        setting: newSyncSettingStore.read().setting,
      }),
      readLocalSync: () => readDataFileSyncMeta(storage.dataFile),
    }),
    showDialog: (options) => (mainWindow && !mainWindow.isDestroyed() ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options)),
    autoAnswer: sandboxDialogAnswer(process.env, SANDBOX_DATA_DIR !== null),
  });
}

// 清掉沒用到的圖片（電腦版、新同步關著時；electron/unusedImagesWiring.ts）：一律註冊，新同步打開時全部回 NEW_SYNC_ENABLED、什麼都不做。
// 放進資源回收筒用 shell.trashItem（沙盒裡另外設 LIFESYNC_SANDBOX_TRASH_DIR 時改成移進那個資料夾）；最後確認是主程序的 Windows 訊息框
// （預設按鈕是「取消」；沙盒裡另外設 LIFESYNC_SANDBOX_UNUSED_IMAGES_DIALOG=confirm|cancel 時不跳視窗、照那個值回答，只給自動測試用）
const SANDBOX_TRASH_DIR = sandboxTrashDir(process.env, SANDBOX_DATA_DIR);
setupUnusedImagesHandlers(ipcMain, {
  enabled: NEW_SYNC_ENABLED,
  unused: createUnusedImages({
    enabled: NEW_SYNC_ENABLED,
    galleryDir: GALLERY_DIR,
    lock: galleryLock,
    recentMs: sandboxRecentMs(process.env, SANDBOX_DATA_DIR !== null),
    getLoadStatus: () => storage.getLoadStatus(),
    readDiskRefs: () => readDiskImageRefs(storage.dataFile),
    getCloudConnection: () => userCloudConnectionOrNull(storage.dataFile, decryptSecret),
    trashItem: SANDBOX_TRASH_DIR ? moveToSandboxTrash(SANDBOX_TRASH_DIR) : (filePath) => shell.trashItem(filePath),
  }),
  showDialog: (options) => (mainWindow && !mainWindow.isDestroyed() ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options)),
  autoAnswer: sandboxUnusedImagesDialogAnswer(process.env, SANDBOX_DATA_DIR !== null),
});

// 新同步打開時：啟動先清掉圖庫裡上次當機留下的暫存檔（第 5 階段計畫修訂 C7、C9）。
// 圖庫同步、解 zip、加圖片都先等它做完，不會刪到正在寫的暫存檔。沒開時什麼都不做、不碰圖庫。
const galleryTempsCleaned: Promise<void> =
  NEW_SYNC_ENABLED && isPrimaryInstance
    ? removeLeftoverGalleryTemps(GALLERY_DIR).then((removed) => {
        if (removed > 0) console.warn(`[gallery] 清掉上次留下的 ${removed} 個暫存檔`);
      })
    : Promise.resolve();

// 圖庫同步（第 5 階段計畫 D11；畫面用 src/platform/desktopGalleryPort.ts）。一定註冊，沒開時只回 NEW_SYNC_DISABLED
setupSyncGalleryHandlers(ipcMain, {
  enabled: NEW_SYNC_ENABLED,
  galleryDir: GALLERY_DIR,
  // 只在新同步打開、要上傳時才問（沒開時不會讀或建立身分檔）
  getDeviceId: () => syncIdentity.get().deviceId,
  beforeEach: () => galleryTempsCleaned,
});

// 完整備份 zip（D15～D17；畫面用 src/platform/desktopFullBackup.ts）。一定註冊，沒開時只回 NEW_SYNC_DISABLED、不開對話框。
// 沙盒加 --new-sync 時，另外設了 LIFESYNC_SANDBOX_ZIP_DIALOG_DIR（沙盒裡的資料夾）才不跳視窗、照答案檔回答（只給自動測試用，
// electron/sandboxZipDialogs.ts）
const SANDBOX_ZIP_DIALOG_DIR = sandboxZipDialogDir(process.env, SANDBOX_DATA_DIR, NEW_SYNC_ENABLED && NEW_SYNC_CONFIG_SOURCE === 'test');
setupBackupZipHandlers(
  ipcMain,
  createBackupZipMain({
    enabled: NEW_SYNC_ENABLED,
    galleryDir: GALLERY_DIR,
    beforeGalleryWrite: () => galleryTempsCleaned,
    dialogs: SANDBOX_ZIP_DIALOG_DIR ? sandboxZipDialogs(SANDBOX_ZIP_DIALOG_DIR) : {
      async chooseSavePath(suggestedName) {
        const options = {
          title: '匯出完整備份',
          defaultPath: path.join(app.getPath('documents'), suggestedName),
          filters: [{ name: 'LifeSync 完整備份（zip）', extensions: ['zip'] }],
        };
        const { canceled, filePath } = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
        return canceled || !filePath ? null : filePath;
      },
      async chooseOpenPath() {
        const options = {
          title: '還原完整備份',
          properties: ['openFile' as const],
          filters: [{ name: 'LifeSync 完整備份（zip）', extensions: ['zip'] }],
        };
        const { canceled, filePaths } = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
        return canceled || !filePaths[0] ? null : filePaths[0];
      },
    },
  }),
);

// 讀取數據：回傳 { status: 'ok' | 'new' | 'error', ... }
ipcMain.handle('get-data', async (): Promise<LoadResult> => {
  const result = await storage.load();
  if (result.status === 'error') {
    console.error('[storage] 讀取資料失敗，已停止存檔:', result.code, result.error);
    // 讀檔失敗的錯誤畫面會顯示資料檔放在哪裡，方便使用者自己去看
    return { ...result, dataFile: storage.dataFile, backupDir: storage.backupDir };
  }
  if (result.secretsUnavailable.length > 0) {
    console.warn('[storage] 無法解密的密碼欄位:', result.secretsUnavailable.join(', '));
  }
  return result;
});

// 讀檔失敗時，從 backups\ 裡最近一份可用的自動備份還原。
// 壞掉的資料檔會先改名保留（lifesync-data.corrupt-時間.json），絕不刪除。
// 只有上一次讀檔失敗時才會執行；資料讀得好好的時候會回傳 RESTORE_NOT_ALLOWED，不動任何檔案。
// 回傳和 get-data 相同的格式，另外加上 restoredFrom、restoredFromTime、preservedAs。
ipcMain.handle('restore-latest-backup', async (): Promise<RestoreBackupResult> => {
  try {
    // 新同步打開時：優先用帶 _sync 的備份（沒有 _sync 的舊備份會讓兩台一起回到那份，畫面上要先問過）
    const result = await storage.restoreLatestBackup(NEW_SYNC_ENABLED ? { preferSyncMeta: true } : undefined);
    if (result.status === 'error') {
      console.error('[storage] 從備份還原失敗:', result.code, result.error);
      return { ...result, dataFile: storage.dataFile, backupDir: storage.backupDir };
    }
    console.warn('[storage] 已從備份還原:', result.restoredFrom, '壞檔保留為:', result.preservedAs);
    // 新同步打開時：從備份還原一律換新的裝置代號（A4）。備份裡的同步資訊開檔時一定和身分檔對不上、會再換一次，
    // 不會和還原前的寫入共用同一格計數器
    if (NEW_SYNC_ENABLED) {
      try {
        syncIdentity.rotate();
      } catch (caught) {
        console.error('[sync-identity] 還原後換裝置代號失敗:', nodeError(caught).message);
      }
    }
    return result;
  } catch (caught) {
    const e = nodeError(caught);
    console.error('[storage] 從備份還原失敗:', e.message);
    return {
      status: 'error',
      code: e.code || 'RESTORE_FAILED',
      error: e.message,
      dataFile: storage.dataFile,
      backupDir: storage.backupDir,
    };
  }
});

// 保存數據。失敗時回傳 { success: false, code, error }，不用丟錯：
// 丟錯經過 IPC 之後錯誤碼會不見，畫面就分不出「被擋下（SAVE_BLOCKED、FORMAT_TOO_NEW，不該重試）」和一般的寫入失敗。
ipcMain.handle('save-data', async (event, data: LifeSyncData): Promise<SaveResult> => {
  try {
    const result = await storage.save(data);
    // 新同步打開時：帶 _sync 的內容寫成功、沒有被取代，才記下 lastCommittedClock（A4）
    if (NEW_SYNC_ENABLED) recordCommittedWrite(syncIdentity, data, result);
    return result;
  } catch (caught) {
    const e = nodeError(caught);
    console.error('[storage] 存檔失敗:', e.code, e.message);
    return { success: false, code: e.code || 'SAVE_FAILED', error: e.message };
  }
});

// 關窗或重新整理前的同步存檔
ipcMain.on('save-data-sync', (event, data: LifeSyncData) => {
  try {
    const result = storage.saveSync(data);
    if (NEW_SYNC_ENABLED) recordCommittedWrite(syncIdentity, data, result);
    event.returnValue = { success: true } satisfies SaveSyncResult;
  } catch (caught) {
    const e = nodeError(caught);
    console.error('[storage] 同步存檔失敗:', e.message);
    event.returnValue = { success: false, error: e.message } satisfies SaveSyncResult;
  }
});

// 番茄鐘時間到、等使用者按「開始休息／開始專注」：讓工作列的圖示閃爍，提醒回到程式。
// 視窗已經在最前面時不閃；使用者切回視窗時 Windows 會自動停止閃爍，畫面端按下按鈕後也會送 false 停止。
// 只接受布林值，只作用在送出訊息的那個視窗，不做其他事。
ipcMain.on('pomodoro-attention', (event, on: unknown) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  if (on === true) {
    if (!win.isFocused()) win.flashFrame(true);
  } else {
    win.flashFrame(false);
  }
});

// 畫面的 alert()／confirm() 改由這裡顯示 Windows 標準訊息框（畫面端在 src/utils/nativeDialogs.ts 換掉）。
// 原因：畫面原生的 alert／confirm 關掉後，頁面常會失去鍵盤焦點，點輸入框不出現游標、打不了字。
// 這裡指定父視窗顯示，關掉後把焦點還給視窗與頁面。
// 用非同步的 showMessageBox：畫面端照樣等使用者按完才繼續（sendSync 會等到 returnValue 設好），
// 但主程序不會被卡住，雲端同步等背景工作在訊息框開著時仍會繼續。
// 只接受主視窗、而且是程式自己頁面送來的要求；其他一律當作按了「取消」。
function handleDialogRequest(kind: DialogKind, event: IpcMainEvent, message: unknown) {
  const fallback = kind === 'alert' ? undefined : false;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win !== mainWindow || win.isDestroyed() || !isOwnPage(event.senderFrame?.url)) {
    console.warn('[security] 已拒絕不明來源的訊息框要求');
    event.returnValue = fallback;
    return;
  }
  focusDiagnostics.record(`dialog-${kind}`);
  dialog
    .showMessageBox(win, buildMessageBoxOptions(kind, message))
    .then(
      ({ response }) => (kind === 'alert' ? undefined : confirmResultFromResponse(response)),
      (error: unknown) => {
        console.error('[dialog] 顯示訊息框失敗:', nodeError(error).message);
        return fallback;
      },
    )
    .then((result) => {
      // 先把焦點還給頁面，再讓畫面端繼續
      if (!win.isDestroyed()) {
        win.focus();
        win.webContents.focus();
      }
      event.returnValue = result;
    });
}

ipcMain.on('dialog-alert-sync', (event, message) => handleDialogRequest('alert', event, message));
ipcMain.on('dialog-confirm-sync', (event, message) => handleDialogRequest('confirm', event, message));
// 會改資料、不能輕易復原的確認：預設按鈕是「取消」（src/utils/nativeDialogs.ts 的 confirmDestructive）
ipcMain.on('dialog-confirm-destructive-sync', (event, message) => handleDialogRequest('confirmDestructive', event, message));

// 畫面被點了、頁面卻沒有鍵盤焦點（src/utils/focusGuard.ts）：讓視窗真的「失去焦點再拿回來」一次。
// 實測（打包版、真的滑鼠點擊）：原生 confirm 關掉後，Windows 的前景視窗是這個視窗，
// Electron 也認為視窗和頁面都有焦點（isFocused() 都是 true），但頁面裡 document.hasFocus() 是 false，
// 點輸入框不出現游標、打字進不去。這時 win.focus()、webContents.focus()、blurWebView() 都沒有用
// （Electron 以為已經有焦點，什麼都不做）；要讓視窗真的換一次焦點才會好。
// 做法：開一個 1×1、透明、不在工作列的小視窗（掛在主視窗底下）拿走焦點，馬上關掉再把焦點還給主視窗。
// 只在程式自己的視窗之間切換，不會動到別的程式（win.blur() 也有效，但會讓別的程式短暫跑到前面，所以不用）。
// 視窗本身不在前面時不做事，不會把視窗搶到前面。
let refocusing = false;
function cycleWindowFocus(win: BrowserWindow) {
  if (refocusing) return;
  refocusing = true;
  const bounds = win.getBounds();
  let helper: BaseWindow | null = null;
  try {
    helper = new BaseWindow({
      x: bounds.x + 10,
      y: bounds.y + 10,
      width: 1,
      height: 1,
      frame: false,
      transparent: true,
      skipTaskbar: true,
      resizable: false,
      show: false,
      parent: win,
    });
    helper.show();
    helper.focus();
  } catch (error) {
    console.error('[focus] 無法建立暫時的視窗:', nodeError(error).message);
  }
  setTimeout(() => {
    refocusing = false;
    if (helper && !helper.isDestroyed()) helper.destroy();
    if (win.isDestroyed()) return;
    win.focus();
    win.webContents.focus();
  }, 30);
}

ipcMain.on('page-refocus', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win !== mainWindow || win.isDestroyed() || !win.isFocused()) return;
  if (win.webContents.isDevToolsOpened() && win.webContents.isDevToolsFocused()) return;
  focusDiagnostics.record('page-refocus');
  if (process.env.LIFESYNC_DEBUG === '1') console.log('[debug][page-refocus] 頁面沒有鍵盤焦點，重新切換一次視窗焦點');
  cycleWindowFocus(win);
});

// 覆蓋本機資料（雲端還原、匯入 JSON、還原完整備份）之前，先在 backups\ 拍一份快照。
// data 是畫面上目前的資料：先存好再拍，快照才不會漏掉最後幾秒的修改。
// 回傳 { success, path?, code?, error? }；失敗時畫面端不可繼續覆蓋。
// code 是錯誤碼（例如 EEXIST、ENOSPC、SNAPSHOT_BLOCKED），畫面用它寫出白話的原因。
ipcMain.handle('snapshot-data', async (event, { reason, data }: SnapshotPayload = {}): Promise<SnapshotResult> => {
  try {
    const snapshotPath = await storage.snapshotCurrent(reason, data);
    return { success: true, path: snapshotPath };
  } catch (caught) {
    const e = nodeError(caught);
    console.error('[storage] 覆蓋前快照失敗:', e.code, e.message);
    return { success: false, code: e.code || 'SNAPSHOT_FAILED', error: e.message };
  }
});

// 掃描資料夾
// 失敗時回傳 { success: false, error }（白話說明＋技術細節），不丟錯：
// 丟出的錯誤到畫面時會被加上「Error invoking remote method 'scan-folder'」這串英文
ipcMain.handle('scan-folder', async (event, folderPath: string): Promise<ScanFolderResult> => {
  if (!folderPath) return { success: false, error: '請先輸入資料夾路徑。' };

  let files: string[];
  try {
    await fs.access(folderPath);
    files = await fs.readdir(folderPath);
  } catch (error) {
    console.warn('[scan-folder] 讀不到資料夾:', folderPath, nodeError(error).message);
    return { success: false, error: describeFileError(error, { action: 'scan-folder' }) };
  }
  const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'];
  
  const imageFiles = files
    .filter(file => {
      const ext = path.extname(file).toLowerCase();
      return imageExtensions.includes(ext);
    })
    .map(file => ({
      name: file,
      path: path.join(folderPath, file)
    }));

  return {
    success: true,
    images: imageFiles,
    count: imageFiles.length
  };
});

// 同步圖片到本地資料夾
ipcMain.handle('sync-images', async (event, imagePaths: string[]): Promise<SyncImagesResult> => {
  // 清掉沒用到的圖片（或上傳、下載圖庫）進行中時不能同時加圖片
  const releaseGalleryLock = galleryLock.tryAcquire();
  if (!releaseGalleryLock) return { success: false, error: GALLERY_BUSY_MESSAGE };
  try {
    await ensureGalleryDir();
    await galleryTempsCleaned;
    const syncedImages: SyncedImage[] = [];
    // 新同步打開時檔名用內容雜湊（D4、D14：'<原檔名>-<SHA-256 前 16 碼>.<副檔名>'，兩台加同一張圖名字一樣）；
    // 沒開時照舊保留原檔名
    const copyIntoGallery = NEW_SYNC_ENABLED ? copyImageIntoGalleryByContent : copyImageIntoGallery;

    for (const sourcePath of imagePaths) {
      try {
        // 同名但內容不同時自動改名，不會蓋掉舊卡池在用的圖片；內容相同就直接沿用
        const { name: fileName } = await copyIntoGallery(sourcePath, GALLERY_DIR);
        // 返回相對路徑，增加數據的可移植性
        syncedImages.push({
          originalPath: sourcePath,
          path: path.join('gallery', fileName),
          name: fileName
        });
      } catch (copyError) {
        console.error(`[Sync] Failed to copy ${sourcePath}:`, copyError);
      }
    }

    return {
      success: true,
      images: syncedImages,
      count: syncedImages.length
    };
  } catch (error) {
    console.error('[Sync] Error:', error);
    return { success: false, error: nodeError(error).message };
  } finally {
    releaseGalleryLock();
  }
});

// 備援機制：直接透過 IPC 讀取圖片 Base64
ipcMain.handle('read-image-base64', async (event, filePath: string): Promise<string | null> => {
  // 只讀圖片檔；相對路徑（圖庫）以資料資料夾為基準，且不能跳出資料資料夾
  const absolutePath = resolveImageReadPath(DATA_DIR, filePath);
  if (!absolutePath) {
    console.warn('[IPC Image] 不允許讀取:', filePath);
    return null;
  }
  try {
    const ext = path.extname(absolutePath).toLowerCase().replace('.', '');
    const buffer = await fs.readFile(absolutePath);
    const base64 = buffer.toString('base64');
    return `data:image/${ext === 'svg' ? 'svg+xml' : ext};base64,${base64}`;
  } catch (error) {
    console.error('[IPC Image] Error:', error);
    return null;
  }
});

// --- 完整本地備份 ---

// 選擇目錄
ipcMain.handle('select-directory', async (): Promise<string | null> => {
  // 畫面呼叫得到這裡時主視窗一定已經建立（! 只是讓型別檢查知道，執行時傳的值和原本相同）
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
    properties: ['openDirectory']
  });
  if (canceled) return null;
  return filePaths[0];
});

// 獲取格式化時間標記 (避免檔案名稱不合法字符)
function getPreciseTimestamp() {
    const now = new Date();
    const Y = now.getFullYear();
    const M = String(now.getMonth() + 1).padStart(2, '0');
    const D = String(now.getDate()).padStart(2, '0');
    const h = String(now.getHours()).padStart(2, '0');
    const m = String(now.getMinutes()).padStart(2, '0');
    const s = String(now.getSeconds()).padStart(2, '0');
    return `${Y}${M}${D}_${h}${m}${s}`;
}

// 修改取消同步的 IPC 處理 (整合雲端與本地)
ipcMain.handle('cloud-cancel-sync', async (): Promise<{ success: true }> => {
    abortLocalSync = true;
    setAbortFlag(true); // 通知雲端管理器
    return { success: true };
});

// 執行完整匯出 (JSON + Gallery)
ipcMain.handle('export-full-backup', async (event, { targetDir, data }: ExportFullBackupPayload): Promise<ExportFullBackupResult> => {
  abortLocalSync = false;
  setAbortFlag(false);
  // 先寫到「.partial」資料夾，全部完成才改成正式名稱；
  // 中途取消或失敗時保留 .partial 名稱，一看就知道這份備份不完整。
  let partialDir: string | null = null;
  try {
    const timestamp = getPreciseTimestamp();
    let finalDir = path.join(targetDir, `LifeSync_Backup_${timestamp}`);
    // 同一秒內重複匯出時，不要和既有的資料夾混在一起
    for (let n = 2; existsSync(finalDir) || existsSync(`${finalDir}.partial`); n++) {
      finalDir = path.join(targetDir, `LifeSync_Backup_${timestamp}_${n}`);
    }
    partialDir = `${finalDir}.partial`;
    const galleryBackupDir = path.join(partialDir, 'gallery');

    await fs.mkdir(galleryBackupDir, { recursive: true });

    // 1. 保存 JSON（不含 WebDAV 密碼與主密碼：備份檔外流時不會連帶洩漏雲端帳號和解密鑰匙；
    //    也不含這台電腦自己的同步資訊 _sync）
    await fs.writeFile(path.join(partialDir, 'lifesync-data.json'), JSON.stringify(toOutgoingData(data), null, 2), 'utf-8');

    // 2. 複製圖庫（圖庫資料夾不存在＝沒有圖片；複製途中出錯則整份備份視為失敗）
    let files: string[] = [];
    try {
      const entries = await fs.readdir(GALLERY_DIR, { withFileTypes: true });
      files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
    } catch (readError) {
      if (nodeError(readError).code !== 'ENOENT') throw readError;
      console.warn('圖庫資料夾不存在，只備份資料檔');
    }
    const total = files.length;
    for (let i = 0; i < files.length; i++) {
      if (abortLocalSync) break;
      const file = files[i];
      event.sender.send('cloud-progress', {
          current: i + 1,
          total,
          message: `正在備份圖庫：${file}`
      });
      await fs.copyFile(path.join(GALLERY_DIR, file), path.join(galleryBackupDir, file));
    }

    if (abortLocalSync) {
      return { success: true, path: partialDir, aborted: true };
    }

    // 3. 全部完成，改成正式名稱（Windows 上剛寫好的資料夾可能被防毒軟體暫時鎖住，失敗時重試幾次）
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await fs.rename(partialDir, finalDir);
          break;
        } catch (renameError) {
          const retryable = ['EPERM', 'EACCES', 'EBUSY'].includes(nodeError(renameError).code ?? '');
          if (!retryable || attempt >= 5) throw renameError;
          await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
        }
      }
    } catch (renameError) {
      return {
        success: false,
        path: partialDir,
        error: `備份已寫入「${partialDir}」，但最後改成正式名稱時失敗。這份備份是完整的，可以自己把資料夾名稱結尾的「.partial」刪掉。\n${describeFileError(renameError, { action: 'export-backup' })}`,
      };
    }
    return { success: true, path: finalDir, aborted: false };
  } catch (error) {
    const leftPartial = partialDir && existsSync(partialDir);
    return {
      success: false,
      path: leftPartial ? partialDir : null,
      error: leftPartial
        ? `${describeFileError(error, { action: 'export-backup' })}\n（沒完成的備份留在「${partialDir}」，可以刪掉）`
        : describeFileError(error, { action: 'export-backup' }),
    };
  }
});

// 執行完整還原
ipcMain.handle('import-full-backup', async (event, backupDir: string): Promise<ImportFullBackupResult> => {
  // 會寫進 gallery\：和上傳圖庫、下載圖庫、加入圖片、清掉沒用到的圖片不能同時進行（新同步打開時不拿鎖，照舊）
  const releaseGalleryLock = galleryLock.tryAcquire();
  if (!releaseGalleryLock) return { success: false, error: GALLERY_BUSY_MESSAGE };
  abortLocalSync = false;
  setAbortFlag(false);
  try {
    const jsonPath = path.join(backupDir, 'lifesync-data.json');
    const gallerySrcDir = path.join(backupDir, 'gallery');
    
    // 1. 讀取 JSON，並確認真的是 LifeSync 的資料；不是就整個取消，圖庫也不動
    const jsonData: unknown = JSON.parse(await fs.readFile(jsonPath, 'utf-8'));
    if (!isImportableData(jsonData)) {
      return { success: false, error: NOT_LIFESYNC_BACKUP_MESSAGE };
    }
    
    // 2. 恢復圖庫：沒有 gallery 資料夾不算錯；有幾張複製失敗時跳過、繼續下一張，
    //    資料照樣還原，失敗的張數和原因交給畫面告訴使用者
    //    新同步打開時圖庫裡已經有同名的絕不蓋掉（D17：內容相同略過，不同保留本機的、列成衝突）；沒開時照舊蓋掉
    await ensureGalleryDir();
    await galleryTempsCleaned;
    const gallery = await restoreBackupGallery(gallerySrcDir, GALLERY_DIR, {
      shouldAbort: () => abortLocalSync,
      onProgress: (progress) => event.sender.send('cloud-progress', progress),
      overwrite: !NEW_SYNC_ENABLED,
    });
    if (!gallery.found) console.warn('備份中無圖庫');
    if (gallery.listError) console.warn('[import-full-backup] 讀不到備份裡的圖庫:', gallery.listError);
    if (gallery.failed > 0) console.warn(`[import-full-backup] ${gallery.failed} 張圖片複製失敗:`, gallery.errors);

    return {
      success: true,
      data: jsonData,
      aborted: abortLocalSync,
      gallery: {
        found: gallery.found,
        total: gallery.total,
        copied: gallery.copied,
        failed: gallery.failed,
        errors: gallery.errors,
        listError: gallery.listError,
        // 只有不覆蓋（新同步打開）時才有這兩個欄位
        ...(gallery.conflicts ? { skippedSame: gallery.skippedSame ?? 0, conflicts: gallery.conflicts } : {}),
      },
    };
  } catch (error) {
    return { success: false, error: describeFileError(error, { action: 'restore-backup' }) };
  } finally {
    releaseGalleryLock();
  }
});

// 新同步打開時的「還原以前的資料夾備份」（第 5 階段計畫 D17 的順序）：分成兩步，畫面在中間做整份還原的第一步
// （先同步、拍快照；沒同步成功就停下，這時什麼都還沒改）。上面的 import-full-backup 是新同步沒打開時用的，完全照舊。
// 兩個 IPC 一定註冊；新同步沒打開時只回 NEW_SYNC_DISABLED，不讀任何檔案。
const FULL_BACKUP_FOLDER_DISABLED = { success: false, code: 'NEW_SYNC_DISABLED', error: '新同步沒有打開' } as const;

// 第一步：讀出 lifesync-data.json 並確認是 LifeSync 的資料，數一下 gallery 裡有幾個檔案（不改任何東西）
ipcMain.handle('full-backup-read-data', async (_event, backupDir: unknown): Promise<ReadFullBackupDataResult> => {
  if (!NEW_SYNC_ENABLED) return FULL_BACKUP_FOLDER_DISABLED;
  if (typeof backupDir !== 'string' || backupDir === '') return { success: false, error: '沒有選備份資料夾' };
  try {
    const jsonData: unknown = JSON.parse(await fs.readFile(path.join(backupDir, 'lifesync-data.json'), 'utf-8'));
    if (!isImportableData(jsonData)) return { success: false, error: NOT_LIFESYNC_BACKUP_MESSAGE };
    let imageCount = 0;
    try {
      const entries = await fs.readdir(path.join(backupDir, 'gallery'), { withFileTypes: true });
      imageCount = entries.filter((entry) => entry.isFile()).length;
    } catch (readError) {
      // 沒有 gallery 資料夾＝沒有圖片；其他讀不到的情況到第二步再照實回報
      if (nodeError(readError).code !== 'ENOENT') console.warn('[full-backup-read-data] 讀不到備份裡的圖庫:', readError);
    }
    return { success: true, data: jsonData, imageCount };
  } catch (error) {
    return { success: false, error: describeFileError(error, { action: 'restore-backup' }) };
  }
});

// 第二步：把備份裡的圖片放回圖庫，一律不蓋掉（內容相同略過、不同保留本機的並列成衝突）；可以用「中斷」取消
ipcMain.handle('full-backup-restore-gallery', async (event, backupDir: unknown): Promise<RestoreFullBackupGalleryResult> => {
  if (!NEW_SYNC_ENABLED) return FULL_BACKUP_FOLDER_DISABLED;
  if (typeof backupDir !== 'string' || backupDir === '') return { success: false, error: '沒有選備份資料夾' };
  // 會寫進 gallery\。這個 IPC 只在新同步打開時能用，而新同步打開時 galleryLock 不拿鎖（照舊），所以實際上不會被擋；
  // 仍然走同一把鎖，之後規則改了才不會漏
  const releaseGalleryLock = galleryLock.tryAcquire();
  if (!releaseGalleryLock) return { success: false, error: GALLERY_BUSY_MESSAGE };
  abortLocalSync = false;
  setAbortFlag(false);
  try {
    await ensureGalleryDir();
    await galleryTempsCleaned;
    const gallery = await restoreBackupGallery(path.join(backupDir, 'gallery'), GALLERY_DIR, {
      shouldAbort: () => abortLocalSync,
      onProgress: (progress) => event.sender.send('cloud-progress', progress),
      overwrite: false,
    });
    if (gallery.listError) console.warn('[full-backup-restore-gallery] 讀不到備份裡的圖庫:', gallery.listError);
    if (gallery.failed > 0) console.warn(`[full-backup-restore-gallery] ${gallery.failed} 張圖片複製失敗:`, gallery.errors);
    return {
      success: true,
      aborted: gallery.aborted,
      gallery: {
        found: gallery.found,
        total: gallery.total,
        copied: gallery.copied,
        failed: gallery.failed,
        errors: gallery.errors,
        listError: gallery.listError,
        skippedSame: gallery.skippedSame ?? 0,
        conflicts: gallery.conflicts ?? [],
      },
    };
  } catch (error) {
    return { success: false, error: describeFileError(error, { action: 'restore-backup' }) };
  } finally {
    releaseGalleryLock();
  }
});
