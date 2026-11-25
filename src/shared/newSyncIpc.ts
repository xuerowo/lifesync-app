// 新同步（第 9 部分）在主程序和畫面之間的 IPC 格式：沙盒的測試用雲端設定、本機存檔點。
// 主程序那一側在 electron/newSyncMain.ts；這些 IPC 只在新同步打開時才註冊。
// 不 import 任何 Node 或瀏覽器專用的東西。

/** 沙盒的測試用雲端設定（本機假雲端 scripts/mock-webdav.ts；主密碼是另外產生的測試值） */
export interface SyncTestConfig {
  url: string;
  username: string;
  password: string;
  masterPassword: string;
}

/**
 * IPC sync-test-config-get 的回傳值（手機版的 src/platform/phoneSyncApi.ts 也回同樣的格式）。
 * 手機才有的錯誤碼：
 * - NO_CLOUD_CONFIG：沒有雲端設定（測試版：建置時沒帶到測試用設定，要用 npm run android:apk 重新建置；
 *   正式版：用戶還沒填）
 * - CLOUD_CONFIG_UNREADABLE：正式版存的設定讀不出來（金鑰失效、檔案壞了），請用戶重新輸入
 * 電腦版才有的錯誤碼：
 * - USER_CONFIG：新同步是用戶在設定頁打開的（第 6 階段，雲端設定來源是 user）：沒有測試用設定，
 *   畫面改用自己的 data.cloudConfig
 */
export type SyncTestConfigResult =
  | { ok: true; config: SyncTestConfig }
  | {
      ok: false;
      code: 'NEW_SYNC_DISABLED' | 'NO_TEST_CONFIG' | 'BAD_TEST_CONFIG' | 'NO_CLOUD_CONFIG' | 'CLOUD_CONFIG_UNREADABLE' | 'USER_CONFIG';
      error: string;
    };

/** IPC sync-savepoint-local 的請求（檔名一律是存檔點檔名，見 src/sync/cloudLayout.ts） */
export type SavepointLocalRequest =
  | { op: 'list' }
  | { op: 'read'; name: string }
  | { op: 'write'; name: string; bytes: Uint8Array; pending: boolean }
  | { op: 'setPending'; name: string; pending: boolean }
  | { op: 'delete'; name: string }
  | { op: 'markDeleting'; name: string };

export type SavepointLocalResponse =
  | { ok: true; entries?: { name: string; pending: boolean; deleting?: boolean }[]; bytes?: Uint8Array | null }
  | { ok: false; code: string; error: string };
