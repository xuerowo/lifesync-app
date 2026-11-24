// 同步核心：把好幾份資料（這台和雲端上各裝置的檔案）合併成一份（joinDocs）。
// 設計見手機同步設計第 2、3 節、第 1 階段計畫草稿「joinDocs」與第 1 階段計畫修訂 A3、A5、A12、A20、A22、A26、A27。
//
// 合併結果和參加的檔案的先後、分組無關（交換律、結合律），同一份合併兩次結果不變（冪等），
// 連清單順序和同步資訊都一模一樣（JSON 逐字相同）。規則：
// - 戳記一律用 fieldStampOf 讀（沒記的欄位當成 created，沒有 created 就是 floor，A26）
// - 活著還是刪除（A5、A27）：紀錄的「這一輩子」從 max(created, '@revive') 算起；
//   各檔案裡這筆紀錄的「這一輩子」取最新的 L，刪除時間 D＝各裝置刪除記號裡最新的（A22）。L > D 才活著。
//   一般欄位的修改（重新編號、改名）再新也不會讓刪掉的紀錄復活
// - 只用「最新這一輩子」的版本：紀錄有好幾個檔案，只有 max(created, '@revive') 等於 L 的那幾份參加欄位的比較。
//   復活（'@revive'）等於把整筆紀錄在那個時間重新寫一次，比它舊的那一輩子的修改都作廢。
//   這樣才符合結合律：先合併的兩份裡紀錄已經被刪掉時，舊的那一輩子的內容就不在了，
//   所以任何分組方式都不能讓舊一輩子的修改出現在結果裡
// - 每個欄位各自取戳記最新的（HLC 裡有裝置代號，所以不同裝置不會同分）；狀態組（在哪個清單＋statusFields）
//   整組取一個（'@status'），位置鍵另外取（'@pos'，A20）；贏的那份沒有這個欄位，結果就沒有
// - 戳記相同、值卻不同（只有壞掉的資料才會）：比標準 JSON，再比原始 JSON，所以結果一定固定
// - 計數器：每台裝置那一格取 HLC 最新的，合計＝b＋各格（第 3 節）
// - 清單照（位置鍵, 同分規則, 紀錄鍵）排序（index.ts 的 materialize）
// - 刪除記號、created、計數器永遠不清（A12）；刪除的紀錄拿掉欄位戳記和位置鍵（和 stampChanges 一樣）
// - 時鐘取最大的（A3）；退役的裝置代號取聯集
// - dropped：被刪掉、但底下還有活著的子紀錄（完成紀錄 taskId → 任務、任務 majorTaskId → 計畫）的上層紀錄，
//   交給 fixups.ts 救回來（第 1 階段計畫草稿 S1-4）
// 純 TypeScript，手機和電腦共用。

import { canonicalJson } from './canonical.ts';
import { applyCounterTotals } from './counters.ts';
import { fieldStampOf } from './diff.ts';
import { SYNC_META_KEY } from './format.ts';
import type { Hlc } from './hlc.ts';
import { EXTRAS_GROUP, indexRecords, materialize } from './index.ts';
import type { IndexedRecord, RecordIndex } from './index.ts';
import { effectiveDeletion } from './model.ts';
import type {
  CloudDoc,
  CounterCell,
  CounterKey,
  CounterState,
  DeletionMarks,
  DeviceId,
  RecordKey,
  StampKey,
  SyncMetaShared,
} from './model.ts';
import { COLLECTIONS, POSITION_STAMP, REVIVAL_STAMP, SETTINGS_KEY, STATUS_GROUP, stampKeyOf } from './schema.ts';
import type { CollectionDef, CollectionName } from './schema.ts';

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 合併失敗：沒有檔案、或檔案屬於不同組資料 */
export class JoinError extends Error {
  readonly code: 'NO_DOCS' | 'DIFFERENT_DATA_SETS';
  constructor(code: JoinError['code'], message: string) {
    super(message);
    this.name = 'JoinError';
    this.code = code;
  }
}

/** 被刪掉、但底下還有活著的子紀錄的上層紀錄（fixups.ts 會把它放回去） */
export interface DroppedRecord {
  key: RecordKey;
  collection: CollectionName;
  /** 要放回哪個清單 */
  listPath: string;
  /** 紀錄內容（最新那一輩子的各欄位合併結果；計數器欄位已換成合併後的值） */
  record: unknown;
  /** 原本的位置鍵（放回清單時參考；沒有時放最後） */
  pos?: string;
  /** 刪除時間（各裝置刪除記號裡最新的） */
  deletedAt: Hlc;
  /** 刪除記號比這筆紀錄最新這一輩子還新的裝置（照代號排序） */
  deletedBy: DeviceId[];
  /** 活著的子紀錄（照紀錄鍵排序） */
  children: RecordKey[];
}

export interface JoinResult {
  /** 合併後的資料內容（不含只屬於這台的欄位和 _sync） */
  content: Record<string, unknown>;
  /**
   * 合併後的同步資訊。deviceId、saveNo 只是佔位（各檔案裡最大的），呼叫端要換成這台自己的；
   * retired 是所有檔案的聯集（也要換成這台自己的，見 applySync.ts）。
   */
  meta: SyncMetaShared;
  /** 被刪掉、但底下還有活著的子紀錄的上層紀錄（照紀錄鍵排序） */
  dropped: DroppedRecord[];
}

/** 合併結果寫成雲端檔的樣子（可以再拿來合併：joinDocs([toCloudDoc(j), …])） */
export function toCloudDoc(result: Pick<JoinResult, 'content' | 'meta'>): CloudDoc {
  return { ...result.content, [SYNC_META_KEY]: result.meta } as CloudDoc;
}

/** 給 bootstrapFromCloud（convert.ts）的 join 選項用：合併好幾個雲端檔，回傳雲端檔的樣子 */
export const joinCloudDocs = (docs: readonly CloudDoc[]): CloudDoc => toCloudDoc(joinDocs(docs));

// ---------------------------------------------------------------------------
// 值的比較（戳記相同時決定誰贏，結果一定固定）
// ---------------------------------------------------------------------------

/** 「沒有這個欄位」 */
const ABSENT: unique symbol = Symbol('absent');
type Value = unknown;

const rawJson = (v: Value): string => (v === ABSENT ? '' : (JSON.stringify(v) ?? ''));

/** a 比 b「大」回傳正數：沒有 < 有；再比標準 JSON；再比原始 JSON（鍵的先後） */
function compareValues(a: Value, b: Value): number {
  if (a === b) return 0;
  if (a === ABSENT) return -1;
  if (b === ABSENT) return 1;
  const ca = canonicalJson(a);
  const cb = canonicalJson(b);
  if (ca !== cb) return ca < cb ? -1 : 1;
  const ra = rawJson(a);
  const rb = rawJson(b);
  return ra === rb ? 0 : ra < rb ? -1 : 1;
}

interface Candidate {
  stamp: Hlc;
  value: Value;
}

/** 戳記新的贏；同分時比值 */
const beats = (a: Candidate, b: Candidate): boolean => a.stamp > b.stamp || (a.stamp === b.stamp && compareValues(a.value, b.value) > 0);

function pickBest(cands: readonly Candidate[]): Candidate {
  let best = cands[0];
  for (let i = 1; i < cands.length; i++) if (beats(cands[i], best)) best = cands[i];
  return best;
}

const fieldValue = (record: unknown, field: string): Value => {
  if (!isPlainObject(record) || !hasOwn(record, field)) return ABSENT;
  const v = record[field];
  return v === undefined ? ABSENT : v;
};

// ---------------------------------------------------------------------------
// 一筆紀錄的各版本合併
// ---------------------------------------------------------------------------

interface View {
  meta: SyncMetaShared;
  index: RecordIndex;
}

interface MergedVersion {
  record: unknown;
  listPath: string | null;
  pos: string | undefined;
  /** 每個戳記欄位鍵（欄位、'@status'、'@pos'）贏的戳記 */
  stamps: Record<StampKey, Hlc>;
}

const SPECIAL_STAMPS: readonly string[] = [STATUS_GROUP, POSITION_STAMP, REVIVAL_STAMP];

/**
 * 合併同一筆紀錄的幾個版本（都是最新那一輩子的；頂層設定和額外欄位紀錄是所有檔案，沒有的當成空的）。
 * def 是 null 時是頂層設定或額外欄位紀錄（沒有狀態組、位置鍵）。
 */
function mergeVersions(key: RecordKey, views: readonly View[], def: CollectionDef | null): MergedVersion {
  const entries: (IndexedRecord | undefined)[] = views.map((v) => v.index.get(key));
  const records = entries.map((e) => (e ? e.record : {}));
  const first = entries.find((e) => e !== undefined);
  const opaque = first?.opaque ?? false;
  const stamps: Record<StampKey, Hlc> = {};

  // 狀態組：在哪個清單＋statusFields，整組取一個贏家
  let status: { l: string | null; f: Record<string, unknown> } = { l: null, f: {} };
  if (def) {
    const best = pickBest(
      views.map((v, i) => {
        const picked: Record<string, unknown> = {};
        if (!opaque) {
          for (const f of def.statusFields) {
            const val = fieldValue(records[i], f);
            if (val !== ABSENT) picked[f] = val;
          }
        }
        return { stamp: fieldStampOf(v.meta, key, STATUS_GROUP), value: { l: entries[i]?.listPath ?? null, f: picked } };
      }),
    );
    stamps[STATUS_GROUP] = best.stamp;
    status = best.value as typeof status;
  }

  let record: unknown;
  if (opaque) {
    // 內容就是身分：取「最大」的那份（正常時每份都一樣）
    record = records.reduce((best, r) => (compareValues(r, best) > 0 ? r : best));
  } else {
    const names = new Set<string>();
    views.forEach((v, i) => {
      const rec = records[i];
      if (isPlainObject(rec)) for (const f of Object.keys(rec)) if (f !== 'id') names.add(f);
      const own = v.meta.stamps[key];
      if (own) for (const sk of Object.keys(own)) if (!SPECIAL_STAMPS.includes(sk)) names.add(sk);
    });
    const fields: Record<string, unknown> = {};
    for (const f of [...names].sort()) {
      const sk = def ? stampKeyOf(def, f) : f;
      if (sk === STATUS_GROUP) continue;
      // 計數器欄位從來不蓋戳記（值由計數器決定），用欄位名稱查就是隱含的戳記
      const best = pickBest(views.map((v, i) => ({ stamp: fieldStampOf(v.meta, key, f), value: fieldValue(records[i], f) })));
      stamps[f] = best.stamp;
      if (best.value !== ABSENT) fields[f] = best.value;
    }
    Object.assign(fields, status.f);
    const id = isPlainObject(first?.record) ? first.record.id : undefined;
    const out: Record<string, unknown> = {};
    if (id !== undefined) out.id = id;
    for (const f of Object.keys(fields).sort()) out[f] = fields[f];
    record = out;
  }

  let pos: string | undefined;
  if (def) {
    const p = pickBest(
      views.map((v) => ({ stamp: fieldStampOf(v.meta, key, POSITION_STAMP), value: hasOwn(v.meta.pos, key) ? v.meta.pos[key] : ABSENT })),
    );
    stamps[POSITION_STAMP] = p.stamp;
    pos = p.value === ABSENT ? undefined : (p.value as string);
  }
  return { record, listPath: status.l, pos, stamps };
}

// ---------------------------------------------------------------------------
// 合併
// ---------------------------------------------------------------------------

const minHlc = (a: Hlc, b: Hlc): Hlc => (a <= b ? a : b);

/** 物件照鍵排序（合併結果的同步資訊每一層都排序，JSON 才會逐字相同） */
function sortedObject<T>(entries: Iterable<[string, T]>): Record<string, T> {
  const arr = [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const out: Record<string, T> = {};
  for (const [k, v] of arr) out[k] = v;
  return out;
}

/** 紀錄鍵屬於哪個群組（從任何一份有它的檔案拿；都沒有時從鍵本身猜） */
function groupOf(key: RecordKey, views: readonly View[]): string {
  for (const v of views) {
    const rec = v.index.get(key);
    if (rec) return rec.group;
  }
  if (key === SETTINGS_KEY) return SETTINGS_KEY;
  const at = key.indexOf(':');
  return at > 0 ? key.slice(0, at) : key;
}

/** 這份檔案裡這筆紀錄「這一輩子」從什麼時候開始：max(created（沒有就是 floor）, '@revive') */
function lifeOf(meta: SyncMetaShared, key: RecordKey): Hlc {
  const born = hasOwn(meta.created, key) ? meta.created[key] : meta.floor;
  const own = meta.stamps[key];
  const revive = own && hasOwn(own, REVIVAL_STAMP) ? own[REVIVAL_STAMP] : null;
  return revive !== null && revive > born ? revive : born;
}

/** 合併計數器：每台裝置那一格取 HLC 最新的（同一個 HLC 取值大的，正常不會發生）；b 取有值的裡面最大的 */
function joinCounters(views: readonly View[]): Record<CounterKey, CounterState> {
  const keys = new Set<string>();
  for (const v of views) for (const k of Object.keys(v.meta.counters)) keys.add(k);
  const out: [string, CounterState][] = [];
  for (const key of keys) {
    let b: number | undefined;
    const cells = new Map<DeviceId, CounterCell>();
    for (const v of views) {
      const state = v.meta.counters[key];
      if (!state) continue;
      if (state.b !== undefined && (b === undefined || state.b > b)) b = state.b;
      for (const [dev, cell] of Object.entries(state.c)) {
        const prev = cells.get(dev);
        if (!prev || cell[1] > prev[1] || (cell[1] === prev[1] && cell[0] > prev[0])) cells.set(dev, cell);
      }
    }
    const c = sortedObject([...cells].map(([dev, cell]): [string, CounterCell] => [dev, [cell[0], cell[1]]]));
    out.push([key, b !== undefined ? { b, c } : { c }]);
  }
  return sortedObject(out);
}

/**
 * 合併好幾份資料（這台的、雲端上各裝置的）。結果和順序、分組無關，同一份合併兩次不變。
 * @param docs 同一組資料（dataSetId 相同）的檔案：資料內容＋_sync（有 base 也沒關係，不看）。
 *   格式太新、時鐘離譜、解不開的檔案呼叫端要先擋下（notices.ts）。
 * @throws JoinError NO_DOCS、DIFFERENT_DATA_SETS
 */
export function joinDocs(docs: readonly CloudDoc[]): JoinResult {
  if (docs.length === 0) throw new JoinError('NO_DOCS', '沒有要合併的資料');
  const views: View[] = docs.map((doc) => ({ meta: doc[SYNC_META_KEY], index: indexRecords(doc) }));

  // 檔案層的資訊
  const m0 = views[0].meta;
  let formatVersion = m0.formatVersion;
  let deviceId = m0.deviceId;
  let saveNo = m0.saveNo;
  let clock = m0.clock;
  let floor = m0.floor;
  const retired = new Set<DeviceId>();
  for (const { meta } of views) {
    if (meta.dataSetId !== m0.dataSetId) throw new JoinError('DIFFERENT_DATA_SETS', '要合併的檔案屬於不同組資料');
    if (meta.formatVersion > formatVersion) formatVersion = meta.formatVersion;
    if (meta.deviceId > deviceId) deviceId = meta.deviceId;
    if (meta.saveNo > saveNo) saveNo = meta.saveNo;
    if (meta.clock > clock) clock = meta.clock;
    floor = minHlc(floor, meta.floor);
    for (const id of meta.retired ?? []) retired.add(id);
  }

  // 所有出現過的紀錄鍵
  const keys = new Set<RecordKey>();
  for (const { meta, index } of views) {
    for (const k of index.keys()) keys.add(k);
    for (const k of Object.keys(meta.created)) keys.add(k);
    for (const k of Object.keys(meta.deleted)) keys.add(k);
    // 額外欄位紀錄全部的鍵都刪掉時內容裡沒有它，只剩戳記
    for (const k of Object.keys(meta.stamps)) if (k.startsWith(`${EXTRAS_GROUP}:`)) keys.add(k);
  }

  const outIndex: RecordIndex = new Map();
  const outCreated: [RecordKey, Hlc][] = [];
  const outDeleted: [RecordKey, DeletionMarks][] = [];
  const outStamps: [RecordKey, Record<StampKey, Hlc>][] = [];
  const outPos: [RecordKey, string][] = [];
  /** 死掉、但有檔案還有它的紀錄（找 dropped 用） */
  const dead = new Map<RecordKey, { views: View[]; life: Hlc; deletedAt: Hlc; marks: DeletionMarks; def: CollectionDef }>();

  /** 把一個版本的戳記寫成稀疏的樣子：和隱含值（created，沒有就是 floor）相同的不記 */
  const sparse = (stamps: Record<StampKey, Hlc>, implicit: Hlc): Record<StampKey, Hlc> | null => {
    const kept = Object.entries(stamps).filter(([, s]) => s !== implicit);
    return kept.length > 0 ? sortedObject(kept) : null;
  };

  // 頂層設定放最前面（和 indexRecords 一樣）
  const ordered = [...keys].sort((a, b) => (a === SETTINGS_KEY ? -1 : b === SETTINGS_KEY ? 1 : a < b ? -1 : a > b ? 1 : 0));
  for (const key of ordered) {
    let created: Hlc | null = null;
    for (const { meta } of views) if (hasOwn(meta.created, key)) created = created === null ? meta.created[key] : minHlc(created, meta.created[key]);
    if (created !== null) outCreated.push([key, created]);
    const implicit = created ?? floor;

    const marks = new Map<DeviceId, Hlc>();
    for (const { meta } of views) {
      const own = meta.deleted[key];
      if (!own) continue;
      for (const [dev, at] of Object.entries(own)) {
        const prev = marks.get(dev);
        if (prev === undefined || at > prev) marks.set(dev, at);
      }
    }
    const markObj = marks.size > 0 ? sortedObject(marks) : null;
    if (markObj) outDeleted.push([key, markObj]);

    const group = groupOf(key, views);
    const present = views.filter((v) => v.index.has(key));

    // 頂層設定、額外欄位紀錄：不會被刪除，每份檔案都參加（沒有的當成空的）
    if (group === SETTINGS_KEY || group === EXTRAS_GROUP) {
      const known = present.length > 0 || views.some((v) => v.meta.stamps[key]);
      if (!known) continue;
      const merged = mergeVersions(key, views, null);
      const s = sparse(merged.stamps, implicit);
      if (s) outStamps.push([key, s]);
      const isEmpty = isPlainObject(merged.record) && Object.keys(merged.record).length === 0;
      if (group === SETTINGS_KEY || !isEmpty) {
        outIndex.set(key, { group: group as typeof SETTINGS_KEY, listPath: null, record: merged.record, opaque: false, index: 0 });
      }
      continue;
    }

    if (present.length === 0) continue;
    const def = COLLECTIONS[group as CollectionName];
    if (!def) continue;
    let life = lifeOf(present[0].meta, key);
    for (const v of present) {
      const l = lifeOf(v.meta, key);
      if (l > life) life = l;
    }
    const latest = present.filter((v) => lifeOf(v.meta, key) === life);
    const deletedAt = effectiveDeletion(markObj ?? undefined);
    if (deletedAt !== null && life <= deletedAt) {
      dead.set(key, { views: latest, life, deletedAt, marks: markObj as DeletionMarks, def });
      continue;
    }
    const merged = mergeVersions(key, latest, def);
    if (life > implicit) merged.stamps[REVIVAL_STAMP] = life;
    const s = sparse(merged.stamps, implicit);
    if (s) outStamps.push([key, s]);
    if (merged.pos !== undefined) outPos.push([key, merged.pos]);
    outIndex.set(key, { group: def.name, listPath: merged.listPath, record: merged.record, opaque: present[0].index.get(key)?.opaque ?? false, index: 0 });
  }

  const counters = joinCounters(views);
  const meta: SyncMetaShared = {
    formatVersion,
    dataSetId: m0.dataSetId,
    deviceId,
    saveNo,
    clock,
    floor,
    stamps: sortedObject(outStamps),
    created: sortedObject(outCreated),
    pos: sortedObject(outPos),
    deleted: sortedObject(outDeleted),
    counters,
  };
  if (retired.size > 0) meta.retired = [...retired].sort();

  const content = materialize(outIndex, meta);
  const dropped = findDropped(outIndex, dead, counters);
  return { content, meta, dropped };
}

/**
 * 找出被刪掉、但底下還有活著的子紀錄的上層紀錄（第 1 階段計畫草稿 S1-4、A5）。
 * 救回來的上層紀錄本身也算活著的子紀錄（完成紀錄 → 任務 → 計畫，一路往上）。
 * 刪除一律連帶刪掉子紀錄（taskActions.ts 的 deleteTask、deletePlan），所以「死掉的上層底下還有活著的子紀錄」
 * 就表示子紀錄是刪除那台不知道的（之後才同步進來）、或刪除之後才建立的。
 */
function findDropped(
  outIndex: RecordIndex,
  dead: Map<RecordKey, { views: View[]; life: Hlc; deletedAt: Hlc; marks: DeletionMarks; def: CollectionDef }>,
  counters: Readonly<Record<CounterKey, CounterState>>,
): DroppedRecord[] {
  if (dead.size === 0) return [];
  const found = new Map<RecordKey, { entry: DroppedRecord; children: Set<RecordKey> }>();
  const queue: [RecordKey, CollectionDef, unknown][] = [];
  for (const [key, rec] of outIndex) {
    if (rec.group === SETTINGS_KEY || rec.group === EXTRAS_GROUP) continue;
    const def = COLLECTIONS[rec.group];
    if (def.parent) queue.push([key, def, rec.record]);
  }
  while (queue.length > 0) {
    const [childKey, def, record] = queue.pop() as [RecordKey, CollectionDef, unknown];
    const parent = def.parent;
    if (!parent) continue;
    const pid = isPlainObject(record) ? record[parent.field] : undefined;
    if (typeof pid !== 'string' || pid === '') continue;
    const pk = `${parent.collection}:${pid}`;
    if (outIndex.has(pk)) continue;
    let item = found.get(pk);
    if (!item) {
      const info = dead.get(pk);
      if (!info) continue;
      const merged = mergeVersions(pk, info.views, info.def);
      const deletedBy = Object.entries(info.marks)
        .filter(([, at]) => at > info.life)
        .map(([dev]) => dev)
        .sort();
      const entry: DroppedRecord = {
        key: pk,
        collection: info.def.name,
        listPath: merged.listPath as string,
        record: applyCounterTotals(info.def, pk, merged.record, counters),
        deletedAt: info.deletedAt,
        deletedBy,
        children: [],
      };
      if (merged.pos !== undefined) entry.pos = merged.pos;
      item = { entry, children: new Set() };
      found.set(pk, item);
      queue.push([pk, info.def, merged.record]);
    }
    item.children.add(childKey);
  }
  return [...found.values()]
    .map(({ entry, children }) => ({ ...entry, children: [...children].sort() }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
}
