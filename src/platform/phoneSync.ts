// 手機版（Android App）的新同步控制器：還沒做（第 2 階段計畫 WP7 才做）。
//
// 只有 getDesktopSync()（src/platform/desktopSync.ts）在 detectPlatform() === 'capacitor' 時動態載入這個檔；
// 電腦版和瀏覽器永遠不會載入。
//
// 現在回 null：手機照階段 0 的方式讀檔、存檔（src/platform/capacitorData.ts），和這個檔出現之前完全一樣。
// 不丟錯，因為 AppDataContext 讀檔時沒有接 getDesktopSync() 的錯誤，丟錯會讓手機卡在讀取畫面。
//
// WP7 要在這裡建立：createDesktopSync({ api: 手機版 api, createTransport: 手機版雲端連線, allowConvert: false,
// legacyRestore: false, closeTarget: null, windowTarget: App 'resume' 時發 'focus' 的替身, documentTarget: document })。

import type { SyncController } from './desktopSync.ts';

/** 手機版的新同步控制器還沒做（WP7）：一律回 null（手機照原本的方式讀檔、存檔） */
export async function createPhoneSync(): Promise<SyncController | null> {
  return null;
}
