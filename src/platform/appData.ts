// 資料檔的讀取與存檔：畫面（src/contexts/AppDataContext.tsx）只呼叫這裡的 fetchAppData、persistData，
// 由這裡依環境（src/platform/detect.ts）決定實際怎麼做：
// - electron：透過 window.electronAPI 交給主程序（electron/storage.ts）
// - browser：呼叫 server.ts 的 /api/data
// - capacitor：Android App，存在 App 自己的私有資料夾（src/platform/capacitorData.ts → phoneStorage.ts）
// 電腦版、瀏覽器模式的做法和搬過來之前完全一樣。

import { normalizeData } from '../shared/defaultData.ts';
import { saveResultError } from '../domain/saveRetry.ts';
import { detectPlatform } from './detect.ts';
import type { LifeSyncData } from '../types/data.ts';
import type { ElectronAPI, LoadResult, RestoreBackupResult, SecretField } from '../types/electronApi.ts';

/** 畫面用的讀取結果：成功時帶資料，失敗時帶原因 */
export type AppLoadResult =
  | { ok: true; data: LifeSyncData; secretsUnavailable: SecretField[] }
  | { ok: false; code?: string; error?: string; dataFile?: string };

/** 一種環境的讀檔、存檔做法 */
export interface AppDataBackend {
  /** 讀取資料。不丟錯，一律回傳 { ok, ... } */
  load(): Promise<AppLoadResult>;
  /** 存檔。失敗時丟出帶 code 的錯誤（code 是 SAVE_BLOCKED、FORMAT_TOO_NEW 時畫面不自動重試） */
  save(data: LifeSyncData): Promise<void>;
}

/** server.ts 錯誤回應（JSON）裡的 error、code */
const errorBodyFields = (body: unknown): { error?: string; code?: string } =>
  // 照理是字串；萬一不是，和原本的 JS（body?.error、body?.code）一樣原樣使用，as 只是型別上的說法。
  // 不是物件（null、數字、字串）時原本讀到的也是 undefined，所以換成空物件結果相同
  (body != null && typeof body === 'object' ? body : {}) as { error?: string; code?: string };

/** 丟出來的錯誤的 message（原本的 error?.message） */
export const messageOf = (error: unknown): string | undefined =>
  // 照理是字串；萬一不是，和原本的 JS 一樣原樣使用（as 只是型別上的說法）
  (error != null && typeof error === 'object' ? (error as { message?: string }).message : undefined);

/** 把主程序回傳的 { status, data, secretsUnavailable, code, error } 轉成畫面用的讀取結果 */
export const toLoadResult = (res: LoadResult | RestoreBackupResult | null | undefined): AppLoadResult => {
  if (!res || res.status === 'error') {
    return { ok: false, code: res?.code, error: res?.error, dataFile: res?.dataFile };
  }
  return {
    ok: true,
    // 主程序已經補齊欄位、解密密碼
    data: res.data,
    secretsUnavailable: Array.isArray(res.secretsUnavailable) ? res.secretsUnavailable : [],
  };
};

/** 電腦版：交給主程序 */
export const createElectronBackend = (api: Pick<ElectronAPI, 'getData' | 'saveData'>): AppDataBackend => ({
  async load() {
    try {
      return toLoadResult(await api.getData());
    } catch (error) {
      return { ok: false, code: 'LOAD_FAILED', error: messageOf(error) };
    }
  },
  async save(data) {
    // 密碼由主程序負責加密
    const error = saveResultError(await api.saveData(data));
    if (error) throw error;
  },
});

/** 瀏覽器模式：呼叫 server.ts */
export const createBrowserBackend = (fetchImpl: typeof fetch = (...args) => fetch(...args)): AppDataBackend => ({
  async load() {
    try {
      const response = await fetchImpl('/api/data');
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        let code = `HTTP_${response.status}`;
        try {
          const body = errorBodyFields(await response.json());
          if (body.error) message = body.error;
          // server.ts 會帶上讀檔失敗的原因（例如 PARSE_ERROR），畫面才能說明得具體
          if (body.code) code = body.code;
        } catch {
          // 回應不是 JSON，沿用 HTTP 狀態碼
        }
        return { ok: false, code, error: message };
      }
      // 伺服器回傳的內容還沒檢查過，normalizeData 整理之後才是 LifeSyncData
      const raw: unknown = await response.json();
      return { ok: true, data: normalizeData(raw), secretsUnavailable: [] };
    } catch (error) {
      return { ok: false, code: 'LOAD_FAILED', error: messageOf(error) };
    }
  },
  async save(data) {
    let response;
    try {
      response = await fetchImpl('/api/data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
    } catch (error) {
      throw Object.assign(new Error(messageOf(error) || '連不到資料伺服器'), { code: 'SERVER_UNREACHABLE' });
    }
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      let code = `HTTP_${response.status}`;
      try {
        const body = errorBodyFields(await response.json());
        if (body.error) message = body.error;
        // server.ts 拒絕存檔時會帶 SAVE_BLOCKED 或 FORMAT_TOO_NEW
        if (body.code) code = body.code;
      } catch {
        // 回應不是 JSON，沿用 HTTP 狀態碼
      }
      throw Object.assign(new Error(message), { code });
    }
  },
});

// Android 版的做法只在手機上載入（另外打包成一個小檔），電腦版和瀏覽器模式不會讀到手機的檔案外掛
let capacitorBackend: Promise<AppDataBackend> | null = null;
const loadCapacitorBackend = (): Promise<AppDataBackend> => {
  capacitorBackend ??= import('./capacitorData.ts').then((m) => m.createCapacitorBackend());
  // 載入失敗（照理不會）時下次再試，不要一直沿用失敗的結果
  capacitorBackend.catch(() => {
    capacitorBackend = null;
  });
  return capacitorBackend;
};

/** 讀取資料。不丟錯，一律回傳 { ok, ... } */
export const fetchAppData = async (): Promise<AppLoadResult> => {
  const platform = detectPlatform();
  if (platform === 'electron') {
    // detectPlatform 回傳 electron 就表示有 window.electronAPI
    return createElectronBackend(window.electronAPI!).load();
  }
  if (platform === 'capacitor') {
    try {
      return await (await loadCapacitorBackend()).load();
    } catch (error) {
      return { ok: false, code: 'LOAD_FAILED', error: messageOf(error) };
    }
  }
  return createBrowserBackend().load();
};

/**
 * 讀檔失敗畫面能不能提供「載入最近一次自動備份」：電腦版看 electronAPI 有沒有 restoreLatestBackup（和原本一樣）；
 * Android App 一律可以（手機的存檔層也有每日備份和快照）；瀏覽器模式不行
 */
export const canRestoreLatestBackup = (): boolean => {
  if (window.electronAPI?.restoreLatestBackup) return true;
  return detectPlatform() === 'capacitor';
};

/**
 * 「載入最近一次自動備份」：電腦版交給主程序（electronAPI.restoreLatestBackup，和原本一樣，失敗時可能丟錯）；
 * Android App 用手機的存檔層（優先用帶 _sync 的備份、還原後換裝置代號，不丟錯）。
 * 只在 canRestoreLatestBackup() 是 true 時呼叫
 */
export const restoreLatestBackupOnPlatform = async (): Promise<RestoreBackupResult> => {
  if (window.electronAPI?.restoreLatestBackup) return window.electronAPI.restoreLatestBackup();
  if (detectPlatform() === 'capacitor') return (await import('./capacitorData.ts')).restorePhoneLatestBackup();
  return { status: 'error', code: 'RESTORE_NOT_AVAILABLE', error: '這個環境不能從自動備份還原' };
};

/** 存檔。失敗時丟出帶 code 的錯誤 */
export const persistData = async (data: LifeSyncData): Promise<void> => {
  const platform = detectPlatform();
  if (platform === 'electron') return createElectronBackend(window.electronAPI!).save(data);
  if (platform === 'capacitor') return (await loadCapacitorBackend()).save(data);
  return createBrowserBackend().save(data);
};
