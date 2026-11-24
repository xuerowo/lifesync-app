// Android App（Capacitor）的資料檔讀寫：存在 App 自己的私有資料夾（/data/data/<App 代號>/files），
// 其他 App 讀不到，解除安裝 App 時會一起刪掉。
//
// 照電腦版 electron/storage.ts 的精神，先做最重要的幾條：
// - 原子寫入：先寫暫存檔，寫完才改名成正式檔名，寫到一半被中斷也不會留下半個資料檔。
// - 讀檔失敗（內容壞掉、格式不對）時回報錯誤、停止存檔（SAVE_BLOCKED），不拿空白資料蓋掉原檔。
// - 讀到的內容一律經過 normalizeData。
// 每日備份、覆蓋前快照還沒做（階段 2）。
//
// 雲端密碼（password、masterPassword）不寫進資料檔：手機要放在系統的安全儲存區（階段 2），
// 在那之前一律存成空字串。手機上的雲端功能目前也還不能用。
//
// 檔案操作透過 DataFiles 注入，測試時用記憶體裡的假檔案，不需要真的手機。

import { createDefaultData, normalizeData } from '../shared/defaultData.ts';
import { SAVE_BLOCKED } from '../domain/saveRetry.ts';
import { createSampleData } from './sampleData.ts';
import type { AppDataBackend, AppLoadResult } from './appData.ts';
import type { LifeSyncData } from '../types/data.ts';

export const DATA_FILE_NAME = 'lifesync-data.json';
export const TEMP_FILE_NAME = `${DATA_FILE_NAME}.tmp`;

/** 資料夾裡的檔案操作（名稱都是資料夾裡的檔名，不含路徑） */
export interface DataFiles {
  /** 資料夾裡有哪些檔案；資料夾還不存在時回傳 [] */
  list(): Promise<string[]>;
  read(name: string): Promise<string>;
  /** 整個覆寫（沒有就建立） */
  write(name: string, text: string): Promise<void>;
  /** 改名；目標已經存在時換掉它 */
  rename(from: string, to: string): Promise<void>;
}

export interface CapacitorStoreOptions {
  files: DataFiles;
  /** 第一次打開、還沒有資料檔時用的資料（測試版是範例資料，正式版是空的） */
  initialData: () => Promise<LifeSyncData> | LifeSyncData;
  /** 現在時間（測試用） */
  now?: () => Date;
}

type LoadStatus = 'ok' | 'new' | 'error';

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
// 去掉可能被文字編輯器加上的 BOM
const stripBom = (s: string) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const makeError = (code: string, message: string) => Object.assign(new Error(message), { code });

const pad = (n: number) => String(n).padStart(2, '0');
const timeStamp = (d: Date) =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

/** 要寫進檔案的 JSON：雲端密碼清空，不修改傳入的物件 */
export const serializeForPhone = (data: LifeSyncData): string => {
  if (!isPlainObject(data)) throw makeError('INVALID_DATA', '要存檔的資料格式不正確');
  const out: Record<string, unknown> = { ...data };
  if (isPlainObject(data.cloudConfig)) {
    out.cloudConfig = { ...data.cloudConfig, password: '', masterPassword: '' };
  }
  return JSON.stringify(out, null, 2);
};

export function createCapacitorDataStore({ files, initialData, now = () => new Date() }: CapacitorStoreOptions): AppDataBackend {
  // 最近一次讀檔的結果；只有 ok、new 時才允許存檔
  let status: LoadStatus | null = null;
  // 讀檔、存檔依序排隊，一次只做一件，兩次存檔的暫存檔不會互相干擾
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };

  const fail = (code: string, error: string): AppLoadResult => {
    status = 'error';
    return { ok: false, code, error, dataFile: DATA_FILE_NAME };
  };

  const writeAtomic = async (json: string) => {
    await files.write(TEMP_FILE_NAME, json);
    await files.rename(TEMP_FILE_NAME, DATA_FILE_NAME);
  };

  const parseObject = (text: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(stripBom(text));
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  const doLoad = async (): Promise<AppLoadResult> => {
    let names: string[];
    try {
      names = await files.list();
    } catch (e) {
      return fail('READ_ERROR', messageOf(e));
    }

    if (!names.includes(DATA_FILE_NAME)) {
      if (names.includes(TEMP_FILE_NAME)) {
        // 只有暫存檔、沒有正式檔：上次存檔在「改名」那一步被中斷了。
        // 暫存檔是完整寫好的（讀得出來）就用它；讀不出來就改名留著（不刪），當成沒有資料
        let tempText: string | null = null;
        try {
          tempText = await files.read(TEMP_FILE_NAME);
        } catch {
          tempText = null;
        }
        if (tempText !== null && parseObject(tempText)) {
          try {
            await files.rename(TEMP_FILE_NAME, DATA_FILE_NAME);
          } catch (e) {
            return fail('READ_ERROR', `找到上次沒存完的資料，但無法改回正式檔名：${messageOf(e)}`);
          }
          return doLoadDataFile();
        }
        try {
          await files.rename(TEMP_FILE_NAME, `lifesync-data.corrupt-${timeStamp(now())}.json`);
        } catch (e) {
          return fail('READ_ERROR', `上次沒存完的暫存檔讀不出來，也無法改名保留：${messageOf(e)}`);
        }
      }
      // 第一次打開：用初始資料，並馬上存一份，下次打開看到的是同一份
      let data: LifeSyncData;
      try {
        data = normalizeData(await initialData());
      } catch (e) {
        console.warn('[capacitorData] 產生初始資料失敗，改用空白資料:', messageOf(e));
        data = createDefaultData();
      }
      status = 'new';
      try {
        await writeAtomic(serializeForPhone(data));
      } catch (e) {
        // 存不進去不影響使用：下一次修改時會再存，失敗時畫面會顯示存檔失敗的提示
        console.warn('[capacitorData] 第一次存檔失敗:', messageOf(e));
      }
      return { ok: true, data, secretsUnavailable: [] };
    }
    return doLoadDataFile();
  };

  const doLoadDataFile = async (): Promise<AppLoadResult> => {
    let text: string;
    try {
      text = await files.read(DATA_FILE_NAME);
    } catch (e) {
      return fail('READ_ERROR', messageOf(e));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(text));
    } catch (e) {
      return fail('PARSE_ERROR', messageOf(e));
    }
    if (!isPlainObject(parsed)) return fail('INVALID_FORMAT', '資料檔的內容不是預期的格式');
    status = 'ok';
    return { ok: true, data: normalizeData(parsed), secretsUnavailable: [] };
  };

  const assertCanSave = () => {
    if (status !== 'ok' && status !== 'new') {
      throw makeError(SAVE_BLOCKED, '資料沒有成功載入，已停止存檔以免覆蓋原檔');
    }
  };

  return {
    load: () => enqueue(doLoad),
    async save(data) {
      assertCanSave();
      const json = serializeForPhone(data);
      return enqueue(async () => {
        // 排隊期間可能重新讀檔失敗了
        assertCanSave();
        try {
          await writeAtomic(json);
        } catch (e) {
          throw makeError('WRITE_FAILED', messageOf(e));
        }
      });
    },
  };
}

// ---- 實際接上 @capacitor/filesystem 與 @capacitor/app ----

/** Capacitor 的檔案操作，全部在 App 的私有資料夾（Directory.Data）裡 */
const capacitorFiles = async (): Promise<DataFiles> => {
  const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
  const directory = Directory.Data;
  return {
    async list() {
      // 私有資料夾由系統建立，照理一定存在；萬一讀不到就讓它丟錯（當成讀檔失敗，不當成「沒有資料」）
      const { files } = await Filesystem.readdir({ path: '', directory });
      return files.filter((f) => f.type === 'file').map((f) => f.name);
    },
    async read(name) {
      const { data } = await Filesystem.readFile({ path: name, directory, encoding: Encoding.UTF8 });
      // 指定了 encoding，在 Android 上一定是字串（Blob 只出現在網頁版）
      return typeof data === 'string' ? data : await data.text();
    },
    async write(name, text) {
      await Filesystem.writeFile({ path: name, data: text, directory, encoding: Encoding.UTF8 });
    },
    async rename(from, to) {
      await Filesystem.rename({ from, to, directory, toDirectory: directory });
    },
  };
};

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

export const createCapacitorBackend = async (): Promise<AppDataBackend> =>
  createCapacitorDataStore({
    files: await capacitorFiles(),
    // 只有測試版第一次打開時放範例資料；正式版從空的開始
    initialData: async () => ((await isTestBuild()) ? createSampleData() : createDefaultData()),
  });
