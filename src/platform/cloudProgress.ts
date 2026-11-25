// 主程序送來的進度事件（cloud-progress：上傳圖庫、下載圖庫、匯出／還原完整備份）。
//
// 事件只更新畫面上的進度文字，不改「處理中」（isSyncing）：開始和結束都由發起的那段程式自己設定。
// 原因：Electron 不保證 event.sender.send 的事件比 ipcMain.handle 的回覆先到。例如「下載圖庫」時每張都已經有、
// 一下子就做完，最後一個進度事件可能在回覆之後才到；以前事件會把「處理中」打開，發起的程式已經關過了，
// 就再也沒人關，設定頁的雲端按鈕全部變成不能按（第 6 階段 WP9 的自動測試發現）。
import type { CloudProgress, ElectronAPI } from '../types/electronApi.ts';

/** 訂閱進度事件；沒有 Electron 的 api 時什麼都不做。回傳取消訂閱的函式 */
export function subscribeCloudProgress(
  api: Partial<Pick<ElectronAPI, 'onCloudProgress'>> | undefined,
  setProgress: (progress: CloudProgress) => void,
): () => void {
  if (!api?.onCloudProgress) return () => {};
  const unsubscribe = api.onCloudProgress((progress) => setProgress(progress));
  return () => {
    if (typeof unsubscribe === 'function') unsubscribe();
  };
}
