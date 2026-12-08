// 資料檔裡的同步資訊（頂層欄位 _sync）的格式版本保護與搬運規則。
// 設計見手機同步設計第 1、10 節。
//
// 這幾條規則不管新同步開關有沒有打開都一直有效：
// - 資料檔的 _sync.formatVersion 比這版程式認得的還新：照常讀進來，但一律拒絕存檔（FORMAT_TOO_NEW），
//   以免舊程式把看不懂的同步資訊寫壞。
// - 要存的內容沒有 _sync、但資料檔上原本有：原封不動帶過去（carryOverSyncMeta），不會被存檔洗掉。
// - 匯入、還原進來的資料，以及匯出、上傳出去的資料，都不帶 _sync（stripSyncMeta）：
//   _sync 只屬於這台裝置，不能被別處的資料換掉，也不該跟著備份流出去。
//
// 這個檔案只能是純 TypeScript：不可 import Node、Electron、瀏覽器或 Capacitor 的模組
// （電腦版主程序、server.ts、畫面和 Android 都會用到）。

/**
 * 這版程式認得的最新資料格式版本。自動同步運作時，這台寫出的資料檔、雲端檔、存檔點一律用這個版本（session.ts 開始時升上來）；
 * 沒開自動同步時存檔只把資料檔上原有的 _sync 原樣帶過去。
 * 2：加了違反紀錄（ruleViolations）集合。舊版看不懂新集合，會把它當成頂層設定整個比，所以要擋下舊版。
 */
export const SYNC_FORMAT_VERSION = 2;

/** 資料檔裡放同步資訊的頂層欄位名稱 */
export const SYNC_META_KEY = '_sync';

/** 資料檔的格式比這版程式新，拒絕存檔時用的錯誤碼 */
export const FORMAT_TOO_NEW = 'FORMAT_TOO_NEW';

export interface SyncFormatInfo {
  /** 資料裡有沒有 _sync */
  present: boolean;
  /** _sync.formatVersion；沒有 _sync 或讀不出合理的版本號時是 null */
  version: number | null;
  /** 這版程式不能寫這份資料（版本比較新，或 _sync 的樣子認不得） */
  tooNew: boolean;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 讀出資料（剛從檔案解析出來的原始內容）的同步格式版本。
 * 有 _sync 但認不得（不是物件、沒有版本號、版本號不是正整數）時也當成 tooNew：
 * 認不得就不寫，寧可多擋一次，也不要把可能是新版寫的內容弄壞。
 */
export function readSyncFormat(raw: unknown): SyncFormatInfo {
  if (!isPlainObject(raw) || raw[SYNC_META_KEY] === undefined) {
    return { present: false, version: null, tooNew: false };
  }
  const meta = raw[SYNC_META_KEY];
  const version = isPlainObject(meta) ? meta.formatVersion : undefined;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { present: true, version: null, tooNew: true };
  }
  return { present: true, version, tooNew: version > SYNC_FORMAT_VERSION };
}

/**
 * 去掉資料裡的 _sync。
 * 沒有 _sync（或不是物件）時原樣回傳同一個物件，所以沒有 _sync 的資料完全不受影響；
 * 有的話回傳淺層複製，不修改傳入的物件。
 */
export function stripSyncMeta<T>(data: T): T {
  if (!isPlainObject(data) || !(SYNC_META_KEY in data)) return data;
  const { [SYNC_META_KEY]: _omitted, ...rest } = data;
  return rest as T;
}

/**
 * 存檔前的保險：要存的內容沒有 _sync，但資料檔上目前有（last），就把 last 原封不動帶過去。
 * 要存的內容自己有 _sync、或 last 是 undefined（資料檔上沒有）時原樣回傳同一個物件。
 * @param last 資料檔上目前的 _sync（最近一次讀檔或成功寫入的那份）；沒有就是 undefined
 */
export function carryOverSyncMeta<T>(payload: T, last: unknown): T {
  if (last === undefined || !isPlainObject(payload) || payload[SYNC_META_KEY] !== undefined) return payload;
  return { ...payload, [SYNC_META_KEY]: last };
}

/** 要寫進檔案的內容裡的 _sync（沒有就是 undefined） */
export const syncMetaOf = (data: unknown): unknown => (isPlainObject(data) ? data[SYNC_META_KEY] : undefined);
