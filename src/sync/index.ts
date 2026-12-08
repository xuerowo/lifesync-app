// 同步核心：把資料內容拆成一筆一筆的紀錄（indexRecords），以及把紀錄組回資料內容（materialize）。
// 設計見第 1 階段計畫草稿「Module design」與第 1 階段計畫修訂 A23。
//
// 怎麼拆（照 schema.ts 的集合登記表）：
// - 集合的清單（subTasks、archivedSubTasks…）裡每一項是一筆紀錄，紀錄鍵 '<集合>:<id>'
// - 以鍵分組的物件（goals、lotteryPrizes）：每個值是陣列的鍵都是一個清單（'goals/growth'；看不懂的鍵也一樣）。
//   值不是陣列的看不懂的鍵，以及看不懂的「空陣列」鍵，放進這個物件的「額外欄位」紀錄（extrasKey），
//   每個鍵是一個欄位，原樣保留（A23）
// - 其他頂層欄位（lotteryProbability、lotteryTickets、看不懂的舊欄位例如 diaries）是頂層設定紀錄（SETTINGS_KEY）的欄位
// - 只屬於這台的欄位（cloudConfig、rewardFolderPath、_sync）不拆、不同步
// - 清單裡不是物件、或沒有 id 的項目（舊資料、手動改檔），紀錄鍵用內容的雜湊：'<集合>:#<雜湊>'（opaque）。
//   內容就是身分，所以這種紀錄沒有欄位可改，只會建立、刪除、搬動、調順序
// - 同一個集合裡紀錄鍵重複（舊資料同一個 id 出現兩次、內容一樣的 opaque 項目）：第二個起加上 '~2'、'~3'…，
//   照清單順序（集合的清單順序，再照陣列位置）決定誰是第幾個，所以同一份內容每次拆出來都一樣
//
// 怎麼組回去：每個清單照（位置鍵, 同分規則, 紀錄鍵）排序（和 positions.ts 的 positionComparator 相同），
// 計數器欄位換成計數器目前的值（counters.ts）。已經照位置鍵排好的內容，拆開再組回去會得到一模一樣的內容。
// 純 TypeScript，手機和電腦共用。

import { canonicalJson } from './canonical.ts';
import { applyCounterTotals } from './counters.ts';
import type { CounterState, RecordKey } from './model.ts';
import { comparePositionKeys } from './positions.ts';
import { COLLECTIONS, COLLECTION_LIST, LOCAL_ONLY_TOP, SETTINGS_KEY, classifyTopKey, compareTieBreak, listPath, listPathsOf, parseListPath } from './schema.ts';
import type { CollectionDef, CollectionName } from './schema.ts';

/** 以鍵分組的物件的「額外欄位」紀錄屬於這個群組 */
export const EXTRAS_GROUP = '@extra';

/** 以鍵分組的物件（goals、lotteryPrizes）的額外欄位紀錄的紀錄鍵，例如 '@extra:goals' */
export const extrasKey = (top: string): RecordKey => `${EXTRAS_GROUP}:${top}`;

/** 紀錄屬於哪個群組：某個集合、頂層設定、或以鍵分組物件的額外欄位 */
export type RecordGroup = CollectionName | typeof SETTINGS_KEY | typeof EXTRAS_GROUP;

export interface IndexedRecord {
  readonly group: RecordGroup;
  /** 在哪個清單（schema.ts 的清單路徑）；頂層設定和額外欄位紀錄是 null */
  readonly listPath: string | null;
  /** 紀錄本身（清單裡的那一項；頂層設定和額外欄位紀錄是組出來的物件，每個欄位一個鍵） */
  readonly record: unknown;
  /** 紀錄鍵是內容的雜湊（不是物件或沒有 id） */
  readonly opaque: boolean;
  /** 在清單裡的位置（拆的時候的陣列索引）；沒有位置鍵時組回去照它排 */
  readonly index: number;
}

/** 紀錄鍵 → 紀錄 */
export type RecordIndex = Map<RecordKey, IndexedRecord>;

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

// ---------------------------------------------------------------------------
// 雜湊（opaque 項目的紀錄鍵）
// ---------------------------------------------------------------------------

/** 字串的 53 位元雜湊（cyrb53），寫成 14 個十六進位字元。不是加密用，只用來給內容一個穩定的短代號 */
function hash53(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return n.toString(16).padStart(14, '0');
}

/** 清單項目的內容雜湊（用標準 JSON 算，所以鍵的先後不影響） */
export const contentHash = (item: unknown): string => hash53(canonicalJson(item));

/** 這一項有沒有可以當身分的 id（非空字串） */
export const hasRecordId = (item: unknown): item is Record<string, unknown> & { id: string } =>
  isPlainObject(item) && typeof item.id === 'string' && item.id !== '';

// ---------------------------------------------------------------------------
// 同步的內容
// ---------------------------------------------------------------------------

/** 去掉只屬於這台的頂層欄位（cloudConfig、rewardFolderPath、_sync），淺層複製 */
export function syncContentOf(data: object): Record<string, unknown> {
  const src = data as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (!(LOCAL_ONLY_TOP as readonly string[]).includes(key)) out[key] = src[key];
  }
  return out;
}

/** 把 from 裡只屬於這台的頂層欄位（_sync 除外）放回 content（合併結果要交給畫面時用） */
export function withLocalOnly(content: Readonly<Record<string, unknown>>, from: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...content };
  for (const key of LOCAL_ONLY_TOP) {
    if (key !== '_sync' && hasOwn(from, key)) out[key] = from[key];
  }
  return out;
}

/** 清單路徑在內容裡的值（不存在時是 undefined） */
export function listAt(content: Readonly<Record<string, unknown>>, path: string): unknown {
  const { top, key } = parseListPath(path);
  const v = content[top];
  if (key === undefined) return v;
  return isPlainObject(v) ? v[key] : undefined;
}

/** 以鍵分組的物件裡要放進額外欄位紀錄的鍵：值不是陣列的看不懂的鍵，和看不懂的空陣列鍵 */
function extrasOf(def: CollectionDef, content: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
  if (!def.keyedLists) return null;
  const container = content[def.keyedLists.top];
  if (!isPlainObject(container)) return null;
  let out: Record<string, unknown> | null = null;
  for (const key of Object.keys(container)) {
    if (def.keyedLists.knownKeys.includes(key)) continue;
    const v = container[key];
    if (Array.isArray(v) && v.length > 0) continue;
    (out ??= {})[key] = v;
  }
  return out;
}

/** 這個集合在內容裡實際是清單的路徑：固定清單照常；以鍵分組的只算非空的看不懂的鍵（空的放額外欄位） */
function indexedListPaths(def: CollectionDef, content: Readonly<Record<string, unknown>>): string[] {
  return listPathsOf(def, content).filter((path) => {
    if (!def.keyedLists) return true;
    const { key } = parseListPath(path);
    if (key === undefined || def.keyedLists.knownKeys.includes(key)) return true;
    const v = listAt(content, path);
    return Array.isArray(v) && v.length > 0;
  });
}

// ---------------------------------------------------------------------------
// 拆
// ---------------------------------------------------------------------------

/** 把一個集合的所有清單拆成紀錄，放進 out */
function indexCollection(def: CollectionDef, content: Readonly<Record<string, unknown>>, out: RecordIndex): void {
  const items: { base: RecordKey; path: string; index: number; item: unknown; opaque: boolean }[] = [];
  for (const path of indexedListPaths(def, content)) {
    const list = listAt(content, path);
    if (!Array.isArray(list)) continue;
    list.forEach((item, index) => {
      const opaque = !hasRecordId(item);
      const base = `${def.name}:${opaque ? `#${contentHash(item)}` : (item as { id: string }).id}`;
      items.push({ base, path, index, item, opaque });
    });
  }
  // 重複的紀錄鍵加上 ~2、~3…（不和這個集合裡任何原本的紀錄鍵撞在一起）
  const taken = new Set(items.map((it) => it.base));
  const seen = new Map<RecordKey, number>();
  for (const it of items) {
    const n = (seen.get(it.base) ?? 0) + 1;
    seen.set(it.base, n);
    let key = it.base;
    if (n > 1) {
      let k = n;
      while (taken.has((key = `${it.base}~${k}`))) k++;
      taken.add(key);
    }
    out.set(key, { group: def.name, listPath: it.path, record: it.item, opaque: it.opaque, index: it.index });
  }
  const extras = extrasOf(def, content);
  if (extras && def.keyedLists) {
    out.set(extrasKey(def.keyedLists.top), { group: EXTRAS_GROUP, listPath: null, record: extras, opaque: false, index: 0 });
  }
}

export interface IndexOptions {
  /** 只拆這幾個集合（頂層設定一定會拆）；沒給時全部拆 */
  collections?: ReadonlySet<CollectionName>;
}

/**
 * 把資料內容拆成紀錄：紀錄鍵 → { 群組, 清單路徑, 紀錄 }。
 * content 可以是整份資料（只屬於這台的欄位會略過），應該是 normalizeData 整理過的樣子；
 * 集合的清單不是陣列、以鍵分組的物件不是物件時，當成沒有紀錄。
 * Map 的順序：頂層設定，再照集合登記表的順序、各清單的順序。
 */
export function indexRecords(input: object, options: IndexOptions = {}): RecordIndex {
  const content = input as Readonly<Record<string, unknown>>;
  const out: RecordIndex = new Map();
  const settings: Record<string, unknown> = {};
  for (const key of Object.keys(content)) {
    if (classifyTopKey(key).kind === 'settings') settings[key] = content[key];
  }
  out.set(SETTINGS_KEY, { group: SETTINGS_KEY, listPath: null, record: settings, opaque: false, index: 0 });
  for (const def of COLLECTION_LIST) {
    if (options.collections && !options.collections.has(def.name)) continue;
    indexCollection(def, content, out);
  }
  return out;
}

/** 紀錄屬於哪個集合的定義（頂層設定、額外欄位紀錄回傳 null） */
export const collectionOf = (rec: IndexedRecord): CollectionDef | null =>
  rec.group === SETTINGS_KEY || rec.group === EXTRAS_GROUP ? null : COLLECTIONS[rec.group];

// ---------------------------------------------------------------------------
// 組回去
// ---------------------------------------------------------------------------

/** 組回去時要用的同步資訊：位置鍵和計數器 */
export interface MaterializeMeta {
  pos: Readonly<Record<RecordKey, string>>;
  counters: Readonly<Record<string, CounterState>>;
}

/**
 * 清單排序用的比較：（位置鍵, 同分規則, 紀錄鍵），和 positions.ts 的 positionComparator 一樣。
 * 沒有位置鍵的紀錄（不該發生，防呆）排在有位置鍵的後面，彼此照拆的時候的位置。
 */
export function listComparator(
  def: CollectionDef,
  pos: Readonly<Record<RecordKey, string>>,
  recordOf: (key: RecordKey) => IndexedRecord | undefined,
): (a: RecordKey, b: RecordKey) => number {
  return (a, b) => {
    if (a === b) return 0;
    const pa = hasOwn(pos, a) ? pos[a] : undefined;
    const pb = hasOwn(pos, b) ? pos[b] : undefined;
    if (pa !== undefined && pb !== undefined) {
      const byPos = comparePositionKeys(pa, pb);
      if (byPos !== 0) return byPos;
    } else if (pa !== undefined) return -1;
    else if (pb !== undefined) return 1;
    const byTie = compareTieBreak(def, recordOf(a)?.record, recordOf(b)?.record);
    if (byTie !== 0) return byTie;
    if (pa === undefined) {
      const byIndex = (recordOf(a)?.index ?? 0) - (recordOf(b)?.index ?? 0);
      if (byIndex !== 0) return byIndex;
    }
    return a < b ? -1 : 1;
  };
}

/** 頂層欄位在組回去的內容裡的順序：和 createDefaultData 相同，其他欄位接在後面 */
const TOP_ORDER = [
  'goals',
  'majorTasks',
  'subTasks',
  'archivedTasks',
  'archivedSubTasks',
  'lotteryPrizes',
  'lotteryProbability',
  'rewardHistory',
  'archivedGoals',
  'achievements',
  'notes',
  'rules',
  'ruleViolations',
  'pomodoroHistory',
  'lotteryTickets',
  'taskHistory',
];

/**
 * 把紀錄組回資料內容（不含只屬於這台的欄位；要交給畫面時用 withLocalOnly 補回）。
 * - 每個集合的固定清單、以鍵分組物件的已知鍵一定有（沒有紀錄就是空陣列）
 * - 清單照 listComparator 排序；計數器欄位換成計數器目前的值（只有同步資訊裡有這個計數器時）
 * - 頂層設定紀錄的欄位放回頂層；額外欄位紀錄的欄位放回以鍵分組的物件
 */
export function materialize(index: RecordIndex, meta: MaterializeMeta): Record<string, unknown> {
  const byList = new Map<string, RecordKey[]>();
  for (const [key, rec] of index) {
    if (rec.listPath === null) continue;
    let keys = byList.get(rec.listPath);
    if (!keys) byList.set(rec.listPath, (keys = []));
    keys.push(key);
  }
  const recordOf = (key: RecordKey) => index.get(key);
  const build = (def: CollectionDef, path: string): unknown[] => {
    const keys = byList.get(path) ?? [];
    keys.sort(listComparator(def, meta.pos, recordOf));
    return keys.map((key) => applyCounterTotals(def, key, (index.get(key) as IndexedRecord).record, meta.counters));
  };

  const parts: Record<string, unknown> = {};
  for (const def of COLLECTION_LIST) {
    for (const top of def.lists) parts[top] = build(def, listPath(top));
    if (def.keyedLists) {
      const { top, knownKeys } = def.keyedLists;
      const extras = index.get(extrasKey(top))?.record;
      const container: Record<string, unknown> = {};
      for (const key of knownKeys) container[key] = build(def, listPath(top, key));
      if (isPlainObject(extras)) for (const key of Object.keys(extras)) container[key] = extras[key];
      const prefix = `${top}/`;
      const extraLists = [...byList.keys()]
        .filter((p) => p.startsWith(prefix) && !knownKeys.includes(p.slice(prefix.length)))
        .sort();
      for (const path of extraLists) container[path.slice(prefix.length)] = build(def, path);
      parts[top] = container;
    }
  }
  const settingsRec = index.get(SETTINGS_KEY)?.record;
  const settings = isPlainObject(settingsRec) ? applyCounterTotals(null, SETTINGS_KEY, settingsRec, meta.counters) : {};
  if (isPlainObject(settings)) for (const key of Object.keys(settings)) parts[key] = settings[key];

  const out: Record<string, unknown> = {};
  for (const key of TOP_ORDER) if (hasOwn(parts, key)) out[key] = parts[key];
  for (const key of Object.keys(parts)) if (!hasOwn(out, key)) out[key] = parts[key];
  return out;
}
