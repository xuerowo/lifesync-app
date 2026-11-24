// 同步核心：第一次轉換（舊資料 → 有同步資訊的資料），以及新裝置從雲端開始（bootstrapFromCloud）。
// 設計見手機同步設計第 1、3、4 節、第 1 階段計畫草稿 S1-8、第 1 階段計畫修訂 A9、決策紀錄 Q18。
//
// - fixLegacyIdentity：檢查舊資料的身分問題。沒有 id 的紀錄補上固定的 id；同一個集合裡重複的 id 只回報、不改名
//   （A9：重複的話轉換直接拒絕，等 P3.5 數過實際資料再決定要不要支援）
// - convertLegacy：整組資料只做一次（第 4 節）。產生 dataSetId；戳記一開始是空的（隱含的 floor 戳記＝轉換時間）；
//   計數器的起始值 b＝現在的值（Q18：已經對不上的任務照現在的值）；照現在的順序給每筆紀錄位置鍵
// - bootstrapFromCloud：新裝置採用雲端那組資料的 dataSetId、起始值和所有同步資訊，自己絕不建立起始值
// 要不要轉換（雲端上還沒有任何新格式檔案）由同步流程依雲端的檔案清單決定（第 1 階段計畫草稿 S1-5），不在這裡。
// 純 TypeScript，手機和電腦共用。

import { normalizeData } from '../shared/defaultData.ts';
import type { LifeSyncData } from '../types/data.ts';
import { counterFieldsOf, counterValue } from './counters.ts';
import { SYNC_FORMAT_VERSION, SYNC_META_KEY, readSyncFormat, stripSyncMeta } from './format.ts';
import { createClock } from './hlc.ts';
import type { Hlc, HlcClock } from './hlc.ts';
import { collectionOf, hasRecordId, indexRecords, listAt, syncContentOf } from './index.ts';
import { parseSharedMeta } from './metaIo.ts';
import { counterKey, newDataSetId } from './model.ts';
import type { CloudDoc, CounterState, DataSetId, DeviceId, RecordKey, SyncMetaLocal } from './model.ts';
import { assignPositions } from './positions.ts';
import { COLLECTION_LIST, SETTINGS_KEY, compareTieBreak, listPathsOf, parseListPath } from './schema.ts';
import type { CollectionDef, CollectionName } from './schema.ts';

/**
 * 轉換、從雲端開始失敗的原因：
 * - ALREADY_CONVERTED：資料已經有 _sync
 * - LEGACY_DUPLICATE_IDS：同一個集合裡有重複的 id（A9，見 report.duplicateIds）
 * - LEGACY_UNSUPPORTED_IDS：有紀錄的 id 不是字串（例如數字），補 id 會弄斷別處的參照，先不轉換
 * - DEVICE_MISMATCH：時鐘的裝置代號和指定的不同
 * - NO_CLOUD_DOCS：雲端上沒有可以採用的檔案
 * - DIFFERENT_DATA_SETS：雲端的檔案屬於不同組資料
 * - FORMAT_TOO_NEW：雲端的檔案格式比這版程式新
 * - INVALID_CLOUD_DOC：雲端檔的 _sync 樣子不對
 * - DEVICE_ID_IN_USE：雲端上已經有這個裝置代號的檔案（新裝置要換一個代號）
 * - JOIN_REQUIRED：有好幾個雲端檔，要給合併函式（merge.ts 的 joinCloudDocs）
 */
export type ConversionErrorCode =
  | 'ALREADY_CONVERTED'
  | 'LEGACY_DUPLICATE_IDS'
  | 'LEGACY_UNSUPPORTED_IDS'
  | 'DEVICE_MISMATCH'
  | 'NO_CLOUD_DOCS'
  | 'DIFFERENT_DATA_SETS'
  | 'FORMAT_TOO_NEW'
  | 'INVALID_CLOUD_DOC'
  | 'DEVICE_ID_IN_USE'
  | 'JOIN_REQUIRED';

export class ConversionError extends Error {
  readonly code: ConversionErrorCode;
  /** 舊資料檢查的結果（LEGACY_* 時有） */
  readonly report?: LegacyReport;
  constructor(code: ConversionErrorCode, message: string, report?: LegacyReport) {
    super(message);
    this.name = 'ConversionError';
    this.code = code;
    if (report) this.report = report;
  }
}

/** 清單裡的一個位置 */
export interface ListPlace {
  listPath: string;
  index: number;
}

export interface LegacyReport {
  /** 補上 id 的紀錄 */
  assignedIds: (ListPlace & { collection: CollectionName; id: string })[];
  /** 同一個集合裡重複的 id（各出現在哪裡） */
  duplicateIds: { collection: CollectionName; id: string; places: ListPlace[] }[];
  /** id 不是字串的紀錄（例如數字）：不補也不改 */
  unsupportedIds: (ListPlace & { collection: CollectionName; id: unknown })[];
  /** 不是物件的項目（原樣保留，同步時用內容的雜湊當身分） */
  opaqueItems: (ListPlace & { collection: CollectionName })[];
  /** 寫成字串的計數器（例如 completionCount: "3"），已換成數字 */
  coercedCounters: { record: RecordKey; field: string; from: string; to: number }[];
  /** 不是數字、也換不成數字的計數器欄位（原樣保留，不當成計數器） */
  invalidCounters: { record: RecordKey; field: string }[];
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 把清單換掉（以鍵分組的會複製外層物件）；不修改傳入的 content */
function replaceList(content: Record<string, unknown>, path: string, list: unknown[]): void {
  const { top, key } = parseListPath(path);
  if (key === undefined) content[top] = list;
  else content[top] = { ...(content[top] as Record<string, unknown>), [key]: list };
}

/** 補 id 用的字首：'legacy-subTasks'、'legacy-goals-growth'（和卡池的 'legacy-UR-0' 同一個樣式） */
const legacyIdPrefix = (path: string) => `legacy-${path.replace('/', '-')}`;

/**
 * 檢查舊資料的身分：沒有 id（或 id 是空字串、null）的紀錄補上固定的 id「legacy-<清單>-<位置>」
 * （和已有的 id 撞到時加 -2、-3…）；重複的 id、不是字串的 id、不是物件的項目只回報。
 * 回傳新的內容（有補 id 的清單換成新陣列，其他沿用原本的參考）；不修改傳入的 content。
 */
export function fixLegacyIdentity(input: object): { content: Record<string, unknown>; report: LegacyReport } {
  const content = input as Readonly<Record<string, unknown>>;
  const out: Record<string, unknown> = { ...content };
  const report: LegacyReport = {
    assignedIds: [],
    duplicateIds: [],
    unsupportedIds: [],
    opaqueItems: [],
    coercedCounters: [],
    invalidCounters: [],
  };
  for (const def of COLLECTION_LIST) {
    const paths = listPathsOf(def, content);
    const used = new Set<string>();
    const places = new Map<string, ListPlace[]>();
    for (const path of paths) {
      const list = listAt(content, path);
      if (!Array.isArray(list)) continue;
      list.forEach((item, index) => {
        if (!hasRecordId(item)) return;
        used.add(item.id);
        let at = places.get(item.id);
        if (!at) places.set(item.id, (at = []));
        at.push({ listPath: path, index });
      });
    }
    for (const [id, at] of places) if (at.length > 1) report.duplicateIds.push({ collection: def.name, id, places: at });
    for (const path of paths) {
      const list = listAt(content, path);
      if (!Array.isArray(list)) continue;
      let next: unknown[] | null = null;
      list.forEach((item, index) => {
        if (!isPlainObject(item)) {
          report.opaqueItems.push({ collection: def.name, listPath: path, index });
          return;
        }
        if (hasRecordId(item)) return;
        const raw = item.id;
        if (raw !== undefined && raw !== null && raw !== '') {
          report.unsupportedIds.push({ collection: def.name, listPath: path, index, id: raw });
          return;
        }
        const base = `${legacyIdPrefix(path)}-${index}`;
        let id = base;
        for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
        used.add(id);
        next ??= [...list];
        next[index] = { ...item, id };
        report.assignedIds.push({ collection: def.name, listPath: path, index, id });
      });
      if (next) replaceList(out, path, next);
    }
  }
  return { content: out, report };
}

/** 寫成字串的計數器換成數字（例如 completionCount: "3"），回報換了哪些、哪些換不了 */
function fixLegacyCounters(content: Record<string, unknown>, report: LegacyReport): Record<string, unknown> {
  const out: Record<string, unknown> = { ...content };
  for (const def of COLLECTION_LIST) {
    if (def.counters.length === 0) continue;
    for (const path of listPathsOf(def, content)) {
      const list = listAt(content, path);
      if (!Array.isArray(list)) continue;
      let next: unknown[] | null = null;
      list.forEach((item, index) => {
        if (!hasRecordId(item)) return;
        let fixed: Record<string, unknown> | null = null;
        for (const field of def.counters) {
          const v = item[field];
          if (v === undefined || counterValue(v) !== null) continue;
          const record = `${def.name}:${item.id}`;
          const num = typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
          if (Number.isFinite(num)) {
            fixed ??= { ...item };
            fixed[field] = num;
            report.coercedCounters.push({ record, field, from: v as string, to: num });
          } else {
            report.invalidCounters.push({ record, field });
          }
        }
        if (fixed) {
          next ??= [...list];
          next[index] = fixed;
        }
      });
      if (next) replaceList(out, path, next);
    }
  }
  return out;
}

export interface ConvertOptions {
  /** 指定資料組代號（測試用）；沒給時隨機產生 */
  dataSetId?: DataSetId;
}

export interface ConvertResult {
  /** 轉換後的資料（補了 id、計數器換成數字；只屬於這台的欄位原樣保留），畫面要換成這一份 */
  content: Record<string, unknown>;
  /** 新的同步資訊（base 是 content 去掉只屬於這台的欄位） */
  meta: SyncMetaLocal;
  report: LegacyReport;
}

/** 每個清單照現在的順序給位置鍵 */
function initialPositions(content: Record<string, unknown>): Record<RecordKey, string> {
  const idx = indexRecords(content);
  const byList = new Map<string, { def: CollectionDef; keys: RecordKey[] }>();
  for (const [key, rec] of idx) {
    const def = collectionOf(rec);
    if (!def || rec.listPath === null) continue;
    let entry = byList.get(rec.listPath);
    if (!entry) byList.set(rec.listPath, (entry = { def, keys: [] }));
    entry.keys.push(key);
  }
  const pos: Record<RecordKey, string> = {};
  for (const { def, keys } of byList.values()) {
    const tie = def.newestFirstBy
      ? (a: RecordKey, b: RecordKey) => compareTieBreak(def, idx.get(a)?.record, idx.get(b)?.record)
      : undefined;
    Object.assign(pos, assignPositions({}, keys, tie).positions);
  }
  return pos;
}

/** 計數器的起始值：每個是有限數字、不是 0 的計數器欄位（0 不用記，沒有計數器就當成 0） */
function initialCounters(content: Record<string, unknown>): Record<string, CounterState> {
  const counters: Record<string, CounterState> = {};
  for (const [key, rec] of indexRecords(content)) {
    if (rec.opaque || !isPlainObject(rec.record)) continue;
    const def = collectionOf(rec);
    // 額外欄位紀錄沒有計數器；頂層設定的計數器是 lotteryTickets
    if (!def && key !== SETTINGS_KEY) continue;
    for (const field of counterFieldsOf(def)) {
      const v = counterValue(rec.record[field]);
      if (v !== null && v !== 0) counters[counterKey(key, field)] = { b: v, c: {} };
    }
  }
  return counters;
}

/**
 * 第一次轉換：舊資料（沒有 _sync）→ 有同步資訊的資料。整組資料只做一次（第 4 節）。
 * @param content 目前的資料（normalizeData 整理過，不含 _sync；可以含只屬於這台的欄位）
 * @param deviceId 這台的裝置代號
 * @param clock 這台的時鐘（裝置代號要相同）；走一次，當成 floor（所有欄位的隱含戳記）
 * @throws ConversionError ALREADY_CONVERTED、LEGACY_DUPLICATE_IDS、LEGACY_UNSUPPORTED_IDS、DEVICE_MISMATCH
 */
export function convertLegacy(
  input: object,
  deviceId: DeviceId,
  clock: HlcClock,
  options: ConvertOptions = {},
): ConvertResult {
  const content = input as Readonly<Record<string, unknown>>;
  if (clock.deviceId !== deviceId) throw new ConversionError('DEVICE_MISMATCH', `時鐘的裝置代號（${clock.deviceId}）不是 ${deviceId}`);
  if (content[SYNC_META_KEY] !== undefined) throw new ConversionError('ALREADY_CONVERTED', '資料已經有同步資訊，不能再轉換');
  const identity = fixLegacyIdentity(content);
  const report = identity.report;
  if (report.duplicateIds.length > 0) {
    const list = report.duplicateIds.map((d) => `${d.collection}:${d.id}`).join('、');
    throw new ConversionError('LEGACY_DUPLICATE_IDS', `舊資料裡有重複的 id，先不轉換：${list}`, report);
  }
  if (report.unsupportedIds.length > 0) {
    throw new ConversionError('LEGACY_UNSUPPORTED_IDS', `舊資料裡有 ${report.unsupportedIds.length} 筆紀錄的 id 不是字串，先不轉換`, report);
  }
  const fixed = fixLegacyCounters(identity.content, report);
  const syncContent = syncContentOf(fixed);
  const floor = clock.tick();
  const meta: SyncMetaLocal = {
    formatVersion: SYNC_FORMAT_VERSION,
    dataSetId: options.dataSetId ?? newDataSetId(),
    deviceId,
    saveNo: 0,
    clock: clock.current(),
    floor,
    stamps: {},
    created: {},
    pos: initialPositions(syncContent),
    deleted: {},
    counters: initialCounters(syncContent),
    base: syncContent,
  };
  return { content: fixed, meta, report };
}

export interface BootstrapOptions {
  /**
   * 合併好幾個雲端檔：傳 merge.ts 的 joinCloudDocs；只有一個檔時不用。
   * 合併結果沒有經過 fixups.ts 的整理（被刪掉、底下還有新紀錄的上層紀錄這時還不在），
   * 第一次同步（applySync）時會照常算出來、救回來
   */
  join?: (docs: readonly CloudDoc[]) => CloudDoc;
  /** 讀實際時間（毫秒）；預設 Date.now */
  now?: () => number;
}

export interface BootstrapResult {
  /** 要交給畫面的資料（normalizeData 整理過；只屬於這台的欄位是預設值，呼叫端換成自己的） */
  content: LifeSyncData;
  /**
   * 新的同步資訊：採用雲端的 dataSetId、floor、戳記、刪除記號、計數器（含起始值），裝置代號是這台的；
   * base 是雲端的內容原樣（normalizeData 補的值在開始時的比對裡蓋戳記，見 session.ts）
   */
  meta: SyncMetaLocal;
}

/**
 * 新裝置（或要加入現有資料組的電腦）從雲端開始：採用雲端那組資料，自己不建立 dataSetId 和起始值。
 * @param docs 雲端上這組資料的所有裝置檔（已解密）
 * @param deviceId 這台的新裝置代號（不能和雲端上任何檔案、任何被換掉的代號相同）
 * @throws ConversionError NO_CLOUD_DOCS、FORMAT_TOO_NEW、INVALID_CLOUD_DOC、DIFFERENT_DATA_SETS、DEVICE_ID_IN_USE、JOIN_REQUIRED
 */
export function bootstrapFromCloud(docs: readonly CloudDoc[], deviceId: DeviceId, options: BootstrapOptions = {}): BootstrapResult {
  if (docs.length === 0) throw new ConversionError('NO_CLOUD_DOCS', '雲端上沒有可以採用的資料');
  let maxClock: Hlc | null = null;
  let dataSetId: DataSetId | null = null;
  for (const doc of docs) {
    const fmt = readSyncFormat(doc);
    if (fmt.tooNew) throw new ConversionError('FORMAT_TOO_NEW', '雲端的資料是比較新的程式寫的，請先更新程式');
    let shared;
    try {
      shared = parseSharedMeta(doc[SYNC_META_KEY]);
    } catch (err) {
      throw new ConversionError('INVALID_CLOUD_DOC', `雲端檔的同步資訊不對：${(err as Error).message}`);
    }
    if (dataSetId === null) dataSetId = shared.dataSetId;
    else if (dataSetId !== shared.dataSetId) throw new ConversionError('DIFFERENT_DATA_SETS', '雲端上的檔案屬於不同組資料');
    if (shared.deviceId === deviceId || (shared.retired ?? []).includes(deviceId)) {
      throw new ConversionError('DEVICE_ID_IN_USE', `雲端上已經有裝置代號 ${deviceId}`);
    }
    if (maxClock === null || shared.clock > maxClock) maxClock = shared.clock;
  }
  let joined: CloudDoc;
  if (docs.length === 1) joined = docs[0];
  else if (options.join) joined = options.join(docs);
  else throw new ConversionError('JOIN_REQUIRED', '雲端上有好幾個檔案，要先合併');
  const shared = parseSharedMeta(joined[SYNC_META_KEY]);
  const clock = createClock({ deviceId, now: options.now, last: maxClock });
  const raw = stripSyncMeta(joined) as Record<string, unknown>;
  const { retired: _notOurs, ...rest } = shared;
  const meta: SyncMetaLocal = { ...rest, deviceId, saveNo: 0, clock: clock.current(), base: syncContentOf(raw) };
  return { content: normalizeData(raw), meta };
}
