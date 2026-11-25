// 電腦版的本機圖庫操作（GalleryLocalPort，src/platform/galleryTypes.ts）：每個方法經過 IPC sync-gallery
// 交給主程序（electron/syncGalleryMain.ts），主程序檢查名稱和雲端路徑、加密上傳、下載解密，一次一張。圖片內容不經過畫面。
// 只有新同步打開時才會被載入（src/platform/gallerySyncInstance.ts：沒有同步控制器就不載入）；
// 萬一新同步其實沒開，主程序每個請求都回 NEW_SYNC_DISABLED，什麼都不做。
// 不丟錯：IPC 本身失敗或回傳格式不對時，也回 { ok: false, code, message }。

import type { SyncGalleryRequest, SyncGalleryResponse, SyncGalleryResults } from '../shared/syncGalleryIpc.ts';
import type { GalleryCloudAccess, GalleryLocalPort, GalleryResult } from './galleryTypes.ts';

/** 只需要 ElectronAPI 的這一個方法（測試可以直接給假的） */
export interface SyncGalleryInvoker {
  syncGallery(request: SyncGalleryRequest): Promise<SyncGalleryResponse>;
}

/** 只帶連線資料和主密碼過 IPC（呼叫端多給的東西，例如 transport，不能也不必複製過去） */
const accessOnly = (access: GalleryCloudAccess): GalleryCloudAccess => ({
  connection: access.connection,
  masterPassword: access.masterPassword,
});

/** 電腦版的圖庫操作；不在 Electron 裡（或 preload 太舊、沒有 syncGallery）時回 null */
export function createDesktopGalleryPort(
  api: SyncGalleryInvoker | undefined = typeof window === 'undefined' ? undefined : window.electronAPI,
): GalleryLocalPort | null {
  if (!api || typeof api.syncGallery !== 'function') return null;

  const call = async <Op extends keyof SyncGalleryResults>(
    request: SyncGalleryRequest & { op: Op },
  ): Promise<GalleryResult<SyncGalleryResults[Op]>> => {
    let response: unknown;
    try {
      response = await api.syncGallery(request);
    } catch (error) {
      return { ok: false, code: 'BAD_RESPONSE', message: `sync-gallery failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (!response || typeof response !== 'object' || typeof (response as { ok?: unknown }).ok !== 'boolean') {
      return { ok: false, code: 'BAD_RESPONSE', message: 'sync-gallery returned an unexpected value' };
    }
    return response as GalleryResult<SyncGalleryResults[Op]>; // 主程序的回傳格式照 SyncGalleryResponse
  };

  return {
    platform: 'desktop',
    list: () => call({ op: 'list' }),
    stat: (name) => call({ op: 'stat', name }),
    hash: (name) => call({ op: 'hash', name }),
    upload: ({ name, remotePath, access }) => call({ op: 'upload', name, remotePath, access: accessOnly(access) }),
    download: ({ name, remotePath, access, maxBytes }) =>
      call({ op: 'download', name, remotePath, access: accessOnly(access), ...(maxBytes !== undefined ? { maxBytes } : {}) }),
  };
}
