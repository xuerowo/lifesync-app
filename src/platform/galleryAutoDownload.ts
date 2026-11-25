// 手機「連上 Wi-Fi 時自動下載全部圖片」的開關（第 5 階段計畫 D9，預設關）：存在這台的 localStorage。
// 設定頁的「雲端圖庫」卡片（GalleryCard.tsx）讀寫；圖庫同步的協調者（gallerySync.ts）每輪做完時讀。

/**
 * 「連上 Wi-Fi 時自動下載全部圖片」存在 localStorage 的位置。和 gallerySync.ts 的 AUTO_DOWNLOAD_ALL_STORAGE_KEY 一樣
 * （tests/galleryCard.test.tsx 比對）；不從那裡 import，免得設定頁把整個圖庫同步的程式一起載入（它只在新同步打開時才動態載入）
 */
export const AUTO_DOWNLOAD_ALL_KEY = 'lifesync.gallery.autoDownloadAll';

/** 「連上 Wi-Fi 時自動下載全部圖片」：讀不到（私密模式等）算關 */
export function readAutoDownloadAll(): boolean {
  try {
    return localStorage.getItem(AUTO_DOWNLOAD_ALL_KEY) === 'true';
  } catch {
    return false;
  }
}

export function writeAutoDownloadAll(on: boolean): void {
  try {
    if (on) localStorage.setItem(AUTO_DOWNLOAD_ALL_KEY, 'true');
    else localStorage.removeItem(AUTO_DOWNLOAD_ALL_KEY);
  } catch {
    // 存不了：這次開著 App 時照畫面上的，下次打開又是關的
  }
}
