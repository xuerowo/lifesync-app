// 電腦版的完整備份 zip（FullBackupPort，src/platform/fullBackupTypes.ts），只在新同步打開時用。
// 每個方法經過 IPC 交給主程序（electron/backupZipMain.ts）：存檔／開檔對話框、寫 zip（先 .zip.partial 再改名）、
// 讀出資料並檢查、把圖庫解進圖庫（一律不覆蓋）。zip 的路徑只留在主程序，畫面只拿到 token。
// 還原的流程（確認、整份還原、解圖庫、標記圖庫有變化）由設定頁照 D17 串起來（WP11），這裡只管檔案。
// 新同步沒打開時主程序一律回 NEW_SYNC_DISABLED（設定頁那時照舊用資料夾備份，不會叫到這裡）。
// 不丟錯：IPC 本身失敗或回傳格式不對時，也回 { ok: false, code: 'UNKNOWN', message }。

import type {
  BackupZipExportRequest,
  BackupZipFailure,
  BackupZipOpenRequest,
  BackupZipProgressEvent,
  BackupZipRestoreGalleryRequest,
} from '../shared/backupZipIpc.ts';
import type { ElectronAPI } from '../types/electronApi.ts';
import type { FullBackupFailure, FullBackupPort, FullBackupProgress } from './fullBackupTypes.ts';

/** 只需要 ElectronAPI 的這幾個方法（測試可以直接給假的） */
export type BackupZipInvoker = Pick<
  ElectronAPI,
  'backupZipExport' | 'backupZipOpen' | 'backupZipRestoreGallery' | 'backupZipDiscard' | 'backupZipCancel' | 'onBackupZipProgress'
>;

const METHODS: Array<keyof BackupZipInvoker> = [
  'backupZipExport',
  'backupZipOpen',
  'backupZipRestoreGallery',
  'backupZipDiscard',
  'backupZipCancel',
  'onBackupZipProgress',
];

let requestCounter = 0;
/** 這個畫面裡不重複的請求代號（進度事件用它分辨是哪一個動作的） */
const nextRequestId = (): string => `zip-${Date.now().toString(36)}-${++requestCounter}`;

const failure = (message: string): FullBackupFailure => ({ ok: false, code: 'UNKNOWN', message });

/** 主程序的回傳要是 { ok: boolean, ... }；不是的話（照理不會發生）當成失敗 */
function checked<T extends { ok: boolean }>(response: unknown, what: string): T | FullBackupFailure {
  if (!response || typeof response !== 'object' || typeof (response as { ok?: unknown }).ok !== 'boolean') {
    return failure(`${what} 回傳的格式不對`);
  }
  return response as T;
}

/** 電腦版的完整備份 zip；不在 Electron 裡（或 preload 太舊）時回 null */
export function createDesktopFullBackup(
  api: BackupZipInvoker | undefined = typeof window === 'undefined' ? undefined : window.electronAPI,
): FullBackupPort | null {
  if (!api || METHODS.some((m) => typeof api[m] !== 'function')) return null;

  /** 送一個請求；做的期間把同一個 requestId 的進度交給 onProgress */
  const withProgress = async <T extends { ok: boolean }>(
    what: string,
    onProgress: ((p: FullBackupProgress) => void) | undefined,
    send: (requestId: string) => Promise<unknown>,
  ): Promise<T | FullBackupFailure> => {
    const requestId = nextRequestId();
    const unsubscribe = onProgress
      ? api.onBackupZipProgress((event: BackupZipProgressEvent) => {
          if (event?.requestId === requestId) onProgress(event.progress);
        })
      : null;
    try {
      return checked<T>(await send(requestId), what);
    } catch (error) {
      return failure(`${what} 失敗：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      unsubscribe?.();
    }
  };

  return {
    platform: 'desktop',

    exportZip({ dataJson, suggestedName }, onProgress) {
      // missingReferencedImages 由主程序依資料自己算（寫進 manifest 的就是那個數字），不用畫面給的
      return withProgress('匯出完整備份', onProgress, (requestId) =>
        api.backupZipExport({ requestId, dataJson, suggestedName } satisfies BackupZipExportRequest),
      );
    },

    openZip(onProgress) {
      return withProgress('開啟完整備份', onProgress, (requestId) => api.backupZipOpen({ requestId } satisfies BackupZipOpenRequest));
    },

    restoreGallery(token, onProgress) {
      return withProgress('還原圖庫', onProgress, (requestId) =>
        api.backupZipRestoreGallery({ requestId, token } satisfies BackupZipRestoreGalleryRequest),
      );
    },

    async discard(token) {
      try {
        const result: { ok: true } | BackupZipFailure = await api.backupZipDiscard(token);
        if (!result?.ok) console.warn('[fullBackup] 放掉備份失敗:', result);
      } catch (error) {
        console.warn('[fullBackup] 放掉備份失敗:', error);
      }
    },

    async cancel() {
      try {
        await api.backupZipCancel();
      } catch (error) {
        console.warn('[fullBackup] 取消失敗:', error);
      }
    },
  };
}
