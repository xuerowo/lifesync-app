// 注意：此檔會在沙盒（sandbox）中執行，只能使用 require，請勿改用 import。
// （建置時保留這行 require 原樣輸出；改成 import 會被輸出成 ES 模組的 import，沙盒裡的 preload 不支援，視窗會拿不到 electronAPI。
//  下面的 import type 只是型別，建置時整行刪掉，不會出現在輸出裡。）
//
// 提供給畫面的功能照 src/types/electronApi.ts 的 ElectronAPI 實作：少一個、多一個或格式不對，型別檢查都會報錯。
import type { ContextBridge, IpcRenderer, IpcRendererEvent } from 'electron';
import type { CloudProgress, ElectronAPI } from '../src/types/electronApi.ts';
import type { BackupZipProgressEvent } from '../src/shared/backupZipIpc.ts';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- 原因見檔案開頭
const { contextBridge, ipcRenderer }: { contextBridge: ContextBridge; ipcRenderer: IpcRenderer } = require('electron');

const electronAPI: ElectronAPI = {
  // 回傳 { status: 'ok' | 'new' | 'error', data?, secretsUnavailable?, code?, error? }
  getData: () => ipcRenderer.invoke('get-data'),
  // 讀檔失敗時用：從最近一份自動備份還原（壞檔會改名保留），回傳格式同 getData，另有 restoredFrom、preservedAs
  restoreLatestBackup: () => ipcRenderer.invoke('restore-latest-backup'),
  // 回傳 { success: true } 或 { success: false, code, error }（code 為 SAVE_BLOCKED 時表示讀檔失敗而被擋下；FORMAT_TOO_NEW 表示資料檔是較新版本的程式存的）
  saveData: (data) => ipcRenderer.invoke('save-data', data),
  // 關窗或重新整理前使用：同步等到寫入完成，回傳 { success, error? }
  saveDataSync: (data) => ipcRenderer.sendSync('save-data-sync', data),
  // 覆蓋本機資料前先存好目前資料並拍快照，回傳 { success, path?, error? }
  snapshotData: (payload) => ipcRenderer.invoke('snapshot-data', payload),
  scanFolder: (folderPath) => ipcRenderer.invoke('scan-folder', folderPath),
  syncImages: (imagePaths) => ipcRenderer.invoke('sync-images', imagePaths),
  readImageBase64: (filePath) => ipcRenderer.invoke('read-image-base64', filePath),
  cloudTestConnection: (config) => ipcRenderer.invoke('cloud-test-connection', config),
  cloudUpload: (payload) => ipcRenderer.invoke('cloud-upload', payload),
  cloudDownload: (payload) => ipcRenderer.invoke('cloud-download', payload),
  cloudSyncGallery: (payload) => ipcRenderer.invoke('cloud-sync-gallery', payload),
  cloudRestoreGallery: (payload) => ipcRenderer.invoke('cloud-restore-gallery', payload),
  selectDirectory: () => ipcRenderer.invoke('select-directory'),
  exportFullBackup: (payload) => ipcRenderer.invoke('export-full-backup', payload),
  importFullBackup: (backupDir) => ipcRenderer.invoke('import-full-backup', backupDir),
  // 新同步打開時的資料夾還原分兩步（先讀資料、整份還原的第一步之後才放圖片）；沒開時主程序只回 NEW_SYNC_DISABLED
  readFullBackupData: (backupDir) => ipcRenderer.invoke('full-backup-read-data', backupDir),
  restoreFullBackupGallery: (backupDir) => ipcRenderer.invoke('full-backup-restore-gallery', backupDir),
  // 回傳取消監聽的函式；畫面卸載（或開發模式重跑 effect）時呼叫，監聽才不會越積越多
  onCloudProgress: (callback) => {
    const handler = (event: IpcRendererEvent, data: CloudProgress) => callback(data);
    ipcRenderer.on('cloud-progress', handler);
    return () => ipcRenderer.removeListener('cloud-progress', handler);
  },
  cancelCloudSync: () => ipcRenderer.invoke('cloud-cancel-sync'),
  // 番茄鐘時間到、等你按按鈕時：true 讓工作列圖示閃爍（視窗已在前面就不閃），false 停止閃爍
  setAttention: (on) => ipcRenderer.send('pomodoro-attention', on === true),
  // 取代畫面的 alert()／confirm()：由主程序顯示 Windows 標準訊息框，等使用者按完才回傳
  // （畫面原生的訊息框關掉後頁面常會失去鍵盤焦點，詳見 src/utils/nativeDialogs.ts）
  alertSync: (message) => {
    ipcRenderer.sendSync('dialog-alert-sync', String(message ?? ''));
  },
  confirmSync: (message) => ipcRenderer.sendSync('dialog-confirm-sync', String(message ?? '')) === true,
  // 同上，但預設按鈕是「取消」：會改資料、不能輕易復原的確認用（src/utils/nativeDialogs.ts 的 confirmDestructive）
  confirmDestructiveSync: (message) => ipcRenderer.sendSync('dialog-confirm-destructive-sync', String(message ?? '')) === true,
  // 點了畫面、頁面卻沒有鍵盤焦點時呼叫：請主程序把鍵盤焦點交回頁面（見 src/utils/focusGuard.ts）
  refocusPage: () => ipcRenderer.send('page-refocus'),
  // 焦點診斷（見 src/utils/focusDiagnostics.ts）：記錄有沒有開、開關切換、主程序要狀態時回傳
  isFocusDiagnosticsEnabled: () => ipcRenderer.invoke('focus-diagnostics-enabled'),
  onFocusDiagnosticsToggle: (callback) => {
    const handler = (event: IpcRendererEvent, enabled: unknown) => callback(enabled === true);
    ipcRenderer.on('focus-diagnostics-toggle', handler);
    return () => ipcRenderer.removeListener('focus-diagnostics-toggle', handler);
  },
  onFocusDiagnosticsRequest: (callback) => {
    const handler = (event: IpcRendererEvent, requestId: number) => callback(requestId);
    ipcRenderer.on('focus-diagnostics-request', handler);
    return () => ipcRenderer.removeListener('focus-diagnostics-request', handler);
  },
  sendFocusDiagnostics: (requestId, result) => ipcRenderer.send('focus-diagnostics-result', requestId, result),
  // 新同步（沒開時主程序回 NEW_SYNC_DISABLED，什麼都不做）：WebDAV 動作、裝置身分
  syncDav: (request) => ipcRenderer.invoke('sync-dav', request),
  syncIdentityGet: () => ipcRenderer.invoke('sync-identity-get'),
  // 以下只在新同步打開時主程序才有處理程序（electron/syncIdentity.ts、electron/newSyncMain.ts）
  syncIdentityBump: () => ipcRenderer.invoke('sync-identity-bump'),
  syncIdentityBumpSync: () => ipcRenderer.sendSync('sync-identity-bump-sync'),
  syncIdentityUpdate: (patch) => ipcRenderer.invoke('sync-identity-update', patch),
  syncIdentityRotate: (deviceId) => ipcRenderer.invoke('sync-identity-rotate', deviceId),
  syncTestConfigGet: () => ipcRenderer.invoke('sync-test-config-get'),
  syncSavepointLocal: (request) => ipcRenderer.invoke('sync-savepoint-local', request),
  onSyncBeforeClose: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('sync-before-close', handler);
    return () => ipcRenderer.removeListener('sync-before-close', handler);
  },
  syncCloseReady: () => ipcRenderer.send('sync-close-ready'),
  syncRequestClose: () => ipcRenderer.invoke('sync-request-close'),
  // 圖庫同步、完整備份 zip（一定有處理程序；新同步沒開時主程序只回 NEW_SYNC_DISABLED）。
  // 頻道名稱和 src/shared/syncGalleryIpc.ts、src/shared/backupZipIpc.ts 相同（這裡不能 import，原因見檔案開頭；tests/desktopWiring.test.ts 比對）
  syncGallery: (request) => ipcRenderer.invoke('sync-gallery', request),
  backupZipExport: (request) => ipcRenderer.invoke('backup-zip-export', request),
  backupZipOpen: (request) => ipcRenderer.invoke('backup-zip-open', request),
  backupZipRestoreGallery: (request) => ipcRenderer.invoke('backup-zip-restore-gallery', request),
  backupZipDiscard: (token) => ipcRenderer.invoke('backup-zip-discard', token),
  backupZipCancel: () => ipcRenderer.invoke('backup-zip-cancel'),
  onBackupZipProgress: (callback) => {
    const handler = (event: IpcRendererEvent, data: BackupZipProgressEvent) => callback(data);
    ipcRenderer.on('backup-zip-progress', handler);
    return () => ipcRenderer.removeListener('backup-zip-progress', handler);
  },
  // 頻道名稱見 src/shared/newSyncSetting.ts 的 NEW_SYNC_IPC
  newSyncSettingGet: () => ipcRenderer.invoke('new-sync-setting-get'),
  newSyncSettingSet: (request) => ipcRenderer.invoke('new-sync-setting-set', request),
  newSyncActivationRecord: (patch) => ipcRenderer.invoke('new-sync-activation-record', patch),
  newSyncPreflight: (config) => ipcRenderer.invoke('new-sync-preflight', config),
  // 清掉舊版雲端檔案（頻道名稱見 src/shared/legacyCleanup.ts 的 LEGACY_CLEANUP_IPC）：
  // 只在新同步用你自己的雲端設定開著時主程序才有處理程序
  legacyCleanupPlan: () => ipcRenderer.invoke('legacy-cleanup-plan'),
  legacyCleanupExecute: (token) => ipcRenderer.invoke('legacy-cleanup-execute', { token: String(token ?? '') }),
  // 清掉沒用到的圖片（頻道名稱見 src/shared/unusedImages.ts 的 UNUSED_IMAGES_IPC）：資料格式主程序會再檢查一次
  unusedImagesPlan: (request) => ipcRenderer.invoke('unused-images-plan', { refs: request?.refs }),
  unusedImagesExecute: (request) => ipcRenderer.invoke('unused-images-execute', { token: request?.token, refs: request?.refs }),
};

contextBridge.exposeInMainWorld('electronAPI', electronAPI);
