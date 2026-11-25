// 電腦版的 SyncTransport：每個動作經過 IPC sync-dav 交給主程序（electron/syncDavHandlers.ts），
// 主程序檢查路徑（只准 /LifeSync/ 底下、圖庫的寫入規則）和連線對象後才送出。失敗時丟 SyncTransportError。
// 新同步沒開時主程序回 NEW_SYNC_DISABLED，什麼都不做。
// legacyGallery：讀舊圖庫（/gallery/）的三個只讀動作，也經過同一個 IPC，規則一樣由主程序檢查。
import type { SyncDavConnection, SyncDavRequest, SyncDavRequestOp, SyncDavResponse, SyncDavResults } from '../shared/syncDav.ts';
import { SyncTransportError } from './syncTransport.ts';
import type { SyncTransport } from './syncTransport.ts';

/** 只需要 ElectronAPI 的這一個方法（測試可以直接給假的） */
export interface SyncDavInvoker {
  syncDav(request: SyncDavRequest): Promise<SyncDavResponse>;
}

/** 主程序回傳的格式不對時（照理不會發生）用的錯誤 */
const badResponse = () =>
  new SyncTransportError({ code: 'BAD_RESPONSE', message: 'sync-dav returned an unexpected value', status: null, serverDate: null, serverTime: null });

export function createElectronSyncTransport(connection: SyncDavConnection, api: SyncDavInvoker | undefined = window.electronAPI): SyncTransport {
  if (!api) throw new Error('electronAPI is not available (not running in Electron)');
  const call = async <Op extends SyncDavRequestOp>(request: SyncDavRequest & { op: Op }): Promise<SyncDavResults[Op]> => {
    const response = (await api.syncDav(request)) as SyncDavResponse<Op> | null | undefined;
    if (!response || typeof response !== 'object') throw badResponse();
    if (response.ok === false) throw new SyncTransportError(response.error);
    if (response.ok !== true) throw badResponse();
    const { ok: _ok, ...result } = response;
    return result as unknown as SyncDavResults[Op];
  };
  return {
    list: (path) => call({ connection, op: 'list', path }),
    stat: (path) => call({ connection, op: 'stat', path }),
    mkcol: (path) => call({ connection, op: 'mkcol', path }),
    get: (path, options) => call({ connection, op: 'get', path, ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}) }),
    put: (path, data, options) => call({ connection, op: 'put', path, data, ...(options?.contentType ? { contentType: options.contentType } : {}) }),
    copy: (path, destination, options) => call({ connection, op: 'copy', path, destination, overwrite: options?.overwrite === true }),
    move: (path, destination, options) => call({ connection, op: 'move', path, destination, overwrite: options?.overwrite === true }),
    delete: (path) => call({ connection, op: 'delete', path }),
    legacyGallery: {
      list: () => call({ connection, op: 'legacyGalleryList' }),
      get: (name, options) =>
        call({ connection, op: 'legacyGalleryGet', name, ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}) }),
      copyTo: (name, destCloudName) => call({ connection, op: 'legacyGalleryCopyTo', name, destCloudName }),
    },
  };
}
