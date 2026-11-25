// 手機版的「主程序」：照 DesktopSyncApi（電腦版 window.electronAPI 給控制器的那一組）做一份，
// 讓手機直接用電腦版的同步控制器（src/platform/desktopSync.ts 的 createDesktopSync；第 2 階段計畫 D4）。
// 電腦版主程序（electron/main.ts、electron/newSyncMain.ts）為控制器做的事，這裡照樣做：
// - getData：讀資料檔（和畫面共用同一個手機存檔層 phoneStorage.ts、同一個佇列）；失敗時帶上 dataFile、backupDir
// - saveData：寫資料檔；寫成功、而且沒有被較新的寫入取代時，才把內容的 _sync.clock 記成身分檔的 lastCommittedClock（A4）
// - snapshotData：覆蓋前快照（失敗時回 { success: false, code, error }，不丟錯）
// - syncIdentity*：手機的身分檔（phoneIdentity.ts，放在不會被備份帶走的 noBackupFilesDir）
// - syncTestConfigGet：雲端設定（LifeSyncCloudConfig 外掛）。測試版用建置時內建的測試用設定，正式版用用戶填的
// - syncSavepointLocal：本機存檔點資料夾（phoneSavepoints.ts）
// - onSyncBeforeClose：接到 App 進背景（Capacitor App 的 'pause'）。控制器的「關窗前同步」就變成
//   「進背景時存好並同步」；syncCloseReady 什麼都不做（App 不會被關掉或縮小，第 2 階段計畫修訂 B4）
// 手機永遠不會用到的：saveDataSync、syncIdentityBumpSync（沒有關窗前的同步存檔）、syncDav（連線走 phoneSyncTransport.ts）、
// syncRequestClose（closeTarget 是 null）、cloudDownload（legacyRestore 是 false）。一律回失敗，不碰任何東西。
//
// 外掛（檔案、雲端設定、App 事件）都由 phoneSync.ts 傳進來，測試時換成假的。這裡只從 cloudConfigPlugin.ts 拿錯誤代號的判斷
// （那個檔載入時會登記外掛，但不會呼叫它；這個檔只在手機上和測試裡載入）。

import { cloudConfigErrorCode } from './cloudConfigPlugin.ts';
import type { LifeSyncCloudConfigPlugin } from './cloudConfigPlugin.ts';
import { createPhoneIdentityApi, recordCommittedWrite } from './phoneIdentity.ts';
import type { PhoneIdentityStore } from './phoneIdentity.ts';
import { handlePhoneSavepointRequest } from './phoneSavepoints.ts';
import type { PhoneSavepointStore } from './phoneSavepoints.ts';
import type { PhoneStorage } from './phoneStorage.ts';
import type { DesktopSyncApi } from './desktopSync.ts';
import { PHONE_TEST_CONFIG_MISSING_TEXT, PHONE_USER_CONFIG_MISSING_TEXT, PHONE_USER_CONFIG_UNREADABLE_TEXT } from '../domain/newSyncText.ts';
import type { SyncTestConfigResult } from '../shared/newSyncIpc.ts';
import type { RestoreBackupResult } from '../types/electronApi.ts';

/** 雲端設定外掛用到的方法（測試給假的） */
export type PhoneCloudConfigSource = Pick<LifeSyncCloudConfigPlugin, 'getInfo' | 'getTestConfig' | 'getUserConfig'>;

export interface PhoneSyncApiDeps {
  storage: PhoneStorage;
  identity: PhoneIdentityStore;
  savepoints: PhoneSavepointStore;
  cloudConfig: PhoneCloudConfigSource;
  /** App 進背景時呼叫 listener（Capacitor App 的 'pause'）；回傳取消登記的函式 */
  onPause: (listener: () => void) => () => void;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? e));
const codeOf = (e: unknown): string | undefined => {
  const code = e !== null && typeof e === 'object' ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' && code ? code : undefined;
};

/**
 * 讀雲端設定，回傳和電腦版 sync-test-config-get 一樣的格式（不丟錯）。
 * - 測試版（mode 'test'）：建置時內建的測試用設定；沒帶到 → NO_CLOUD_CONFIG（請用 npm run android:apk 重新建置）
 * - 正式版（mode 'user'）：用戶填的設定；沒填 → NO_CLOUD_CONFIG；讀不出來 → CLOUD_CONFIG_UNREADABLE（請重新輸入）
 */
export async function readPhoneCloudConfig(plugin: PhoneCloudConfigSource): Promise<SyncTestConfigResult> {
  let mode: 'test' | 'user';
  try {
    mode = (await plugin.getInfo()).mode;
  } catch (e) {
    return { ok: false, code: 'CLOUD_CONFIG_UNREADABLE', error: `讀不到雲端設定：${messageOf(e)}` };
  }
  if (mode === 'test') {
    try {
      return { ok: true, config: await plugin.getTestConfig() };
    } catch (e) {
      if (cloudConfigErrorCode(e) === 'NOT_CONFIGURED') return { ok: false, code: 'NO_CLOUD_CONFIG', error: PHONE_TEST_CONFIG_MISSING_TEXT };
      return { ok: false, code: 'BAD_TEST_CONFIG', error: `讀不到測試用的雲端設定：${messageOf(e)}` };
    }
  }
  let res;
  try {
    res = await plugin.getUserConfig();
  } catch (e) {
    return { ok: false, code: 'CLOUD_CONFIG_UNREADABLE', error: `${PHONE_USER_CONFIG_UNREADABLE_TEXT}（${messageOf(e)}）` };
  }
  if (res.status === 'ok') return { ok: true, config: res.config };
  if (res.status === 'missing') return { ok: false, code: 'NO_CLOUD_CONFIG', error: PHONE_USER_CONFIG_MISSING_TEXT };
  // reason 只給除錯用，不顯示（第 2 階段計畫修訂 B12）
  return { ok: false, code: 'CLOUD_CONFIG_UNREADABLE', error: PHONE_USER_CONFIG_UNREADABLE_TEXT };
}

/**
 * 讀檔失敗畫面的「載入最近一次自動備份」（同 electron/main.ts 的 restore-latest-backup，新同步打開時的做法）：
 * 優先用帶 _sync 的備份；還原成功後換新的裝置代號（A4）；失敗時一律回 RESTORE_FAILED 之類的結果並帶上 dataFile、backupDir，不丟錯。
 */
export async function restorePhoneBackup(storage: PhoneStorage, identity: Pick<PhoneIdentityStore, 'rotate'>): Promise<RestoreBackupResult> {
  try {
    const result = await storage.restoreLatestBackup({ preferSyncMeta: true });
    if (result.status === 'error') {
      console.error('[phoneStorage] 從備份還原失敗:', result.code, result.error);
      return { ...result, dataFile: storage.dataFile, backupDir: storage.backupDir };
    }
    console.warn('[phoneStorage] 已從備份還原:', result.restoredFrom, '壞檔保留為:', result.preservedAs);
    // 備份裡的同步資訊開檔時一定和身分檔對不上、會再換一次，不會和還原前的寫入共用同一格計數器
    try {
      await identity.rotate();
    } catch (e) {
      console.error('[sync-identity] 還原後換裝置代號失敗:', messageOf(e));
    }
    return result;
  } catch (e) {
    console.error('[phoneStorage] 從備份還原失敗:', messageOf(e));
    return { status: 'error', code: codeOf(e) ?? 'RESTORE_FAILED', error: messageOf(e), dataFile: storage.dataFile, backupDir: storage.backupDir };
  }
}

/** 手機版的 DesktopSyncApi */
export function createPhoneSyncApi({ storage, identity, savepoints, cloudConfig, onPause }: PhoneSyncApiDeps): DesktopSyncApi {
  return {
    ...createPhoneIdentityApi(identity),
    async getData() {
      try {
        const result = await storage.load();
        if (result.status === 'error') {
          console.error('[phoneStorage] 讀取資料失敗，已停止存檔:', result.code, result.error);
          // 讀檔失敗的錯誤畫面會顯示資料檔放在哪裡
          return { ...result, dataFile: storage.dataFile, backupDir: storage.backupDir };
        }
        return result;
      } catch (e) {
        // 照理不會（storage.load 不丟錯）
        return { status: 'error', code: codeOf(e) ?? 'READ_ERROR', error: messageOf(e), dataFile: storage.dataFile, backupDir: storage.backupDir };
      }
    },
    async saveData(data) {
      try {
        const result = await storage.save(data);
        // 帶 _sync 的內容寫成功、沒有被取代，才記下 lastCommittedClock（A4）。等它記好才回報，
        // 和電腦版主程序（同步寫身分檔）一樣：下一次存檔、同步看到的身分檔一定已經是新的
        await recordCommittedWrite(identity, data, result);
        return result;
      } catch (e) {
        console.error('[phoneStorage] 存檔失敗:', codeOf(e), messageOf(e));
        return { success: false, code: codeOf(e) ?? 'SAVE_FAILED', error: messageOf(e) };
      }
    },
    saveDataSync: () => ({ success: false, error: 'The phone has no synchronous save (saveDataSync is desktop only)' }),
    async snapshotData(payload) {
      try {
        const path = await storage.snapshotCurrent(payload?.reason, payload?.data);
        return { success: true, path };
      } catch (e) {
        console.error('[phoneStorage] 建立快照失敗:', messageOf(e));
        return { success: false, code: codeOf(e) ?? 'SNAPSHOT_FAILED', error: messageOf(e) };
      }
    },
    syncDav: async () => ({
      ok: false,
      error: { code: 'UNKNOWN', message: 'The phone talks to the cloud through phoneSyncTransport.ts', status: null, serverDate: null, serverTime: null },
    }),
    syncTestConfigGet: () => readPhoneCloudConfig(cloudConfig),
    syncSavepointLocal: (request) => handlePhoneSavepointRequest(savepoints, request),
    onSyncBeforeClose: (callback) => onPause(callback),
    syncCloseReady: () => {},
    syncRequestClose: async () => false,
    cloudDownload: async () => ({ success: false, error: 'The phone has no old whole-file cloud backup restore' }),
  };
}
