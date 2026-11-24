// Android App（Capacitor）的資料檔讀寫：畫面用的薄薄一層，實際的讀寫、每日備份、快照與還原
// 在 src/platform/phoneStorage.ts（和電腦版 electron/storage.ts 同一套規則），檔案操作交給 LifeSyncFiles 外掛
// （src/platform/filesPlugin.ts），都在 App 自己的私有資料夾裡，其他 App 讀不到，解除安裝 App 時會一起刪掉。
//
// 雲端密碼（password、masterPassword）不寫進資料檔，一律存成空字串。

import { createDefaultData } from '../shared/defaultData.ts';
import { createSampleData } from './sampleData.ts';
import { createPhoneStorage, DATA_FILE_NAME } from './phoneStorage.ts';
import type { PhoneStorage } from './phoneStorage.ts';
import type { AppDataBackend } from './appData.ts';

export { serializeForPhone } from './phoneStorage.ts';

/** 這個 App 是不是測試版（dev flavor 的 App 代號是 com.lifesync.app.test） */
export const isTestAppId = (appId: string | undefined | null): boolean => typeof appId === 'string' && appId.endsWith('.test');

const isTestBuild = async (): Promise<boolean> => {
  try {
    const { App } = await import('@capacitor/app');
    return isTestAppId((await App.getInfo()).id);
  } catch {
    return false;
  }
};

/**
 * 把手機存檔層包成畫面用的讀檔、存檔做法（和電腦版 createElectronBackend 回傳的格式相同）。
 * 讀檔失敗時帶上資料檔的位置（讀檔失敗畫面顯示）；存檔失敗時把帶 code 的錯誤原樣丟出。
 */
export const createPhoneBackend = (storage: PhoneStorage): AppDataBackend => ({
  async load() {
    try {
      const result = await storage.load();
      if (result.status === 'error') {
        console.error('[phoneStorage] 讀取資料失敗，已停止存檔:', result.code, result.error);
        return { ok: false, code: result.code, error: result.error, dataFile: storage.dataFile };
      }
      return { ok: true, data: result.data, secretsUnavailable: result.secretsUnavailable };
    } catch (error) {
      return { ok: false, code: 'LOAD_FAILED', error: error instanceof Error ? error.message : String(error), dataFile: DATA_FILE_NAME };
    }
  },
  async save(data) {
    await storage.save(data);
  },
});

// 整個 App 只有一份手機存檔層：畫面的讀檔存檔和之後的同步（src/platform/phoneSync.ts）共用同一個佇列
let phoneStorage: Promise<PhoneStorage> | null = null;

/** 手機的存檔層（第一次呼叫時才載入外掛） */
export const getPhoneStorage = (): Promise<PhoneStorage> => {
  phoneStorage ??= import('./filesPlugin.ts').then(({ LifeSyncFiles }) =>
    createPhoneStorage({
      files: LifeSyncFiles,
      // 只有測試版第一次打開時放範例資料；正式版從空的開始
      initialData: async () => ((await isTestBuild()) ? createSampleData() : createDefaultData()),
    }),
  );
  // 載入失敗（照理不會）時下次再試，不要一直沿用失敗的結果
  phoneStorage.catch(() => {
    phoneStorage = null;
  });
  return phoneStorage;
};

export const createCapacitorBackend = async (): Promise<AppDataBackend> => createPhoneBackend(await getPhoneStorage());
