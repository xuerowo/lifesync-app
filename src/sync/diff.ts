// 同步核心：存檔時比對「上次存檔的內容（base）」和「這次要存的內容」，把變了的地方蓋上戳記（stampChanges）。
// 設計見手機同步設計第 1 節、第 1 階段計畫草稿「stampChanges」與第 1 階段計畫修訂 A2、A5、A14、A20、A22。
//
// 規則（每次存檔只走一次 HLC：這次所有的變動共用同一個戳記；完全沒變時時鐘不動、同步資訊也不變）：
// - 只比有變的集合：一個集合的所有清單都和 base 是同一個陣列（參考相同）時整個跳過
//   （畫面每次改資料都是淺層複製，沒動到的清單會沿用原本的陣列）。頂層設定每次都比（很小）
// - 新的紀錄鍵（base 裡沒有）：
//   - 同步資訊完全不認得（新建立的）：只記建立時間 created，欄位先不蓋戳記（沒記的欄位戳記當成 created，
//     見 fieldStampOf），給位置鍵
//   - 同步資訊認得（有刪除記號、有戳記或位置鍵：整份還原、匯入把它帶回來）：created 保留原本的（A14；沒有就不補），
//     所有欄位、'@status'、'@pos' 都蓋戳記；有刪除記號時另外蓋復活戳記 '@revive'（A5）
// - 兩邊都有的紀錄：每個變了的欄位蓋戳記；狀態組（在哪個清單＋statusFields）變了蓋 '@status'；
//   換了清單時同一個 tick 也蓋 '@pos'（A20）；只調順序（位置鍵換了）只蓋 '@pos'
// - base 裡有、這次沒有的紀錄：這台的刪除記號（A22：分裝置記），拿掉它的戳記和位置鍵（created 和計數器留著）
// - 計數器：見 counters.ts（A2：差額一律跟目前的合計比；刪除時歸零；原本有數字、這次欄位整個不見了也歸零）
// - 位置鍵：每個有變的清單用 assignPositions 重新決定，盡量沿用原本的鍵
// - 最後 base = 這次的內容（不含只屬於這台的欄位）
// 純 TypeScript，手機和電腦共用。

import { deepEqual } from './canonical.ts';
import { applyCounterDelta, counterDeltaTo, counterFieldsOf, counterValue } from './counters.ts';
import type { Hlc, HlcClock } from './hlc.ts';
import { EXTRAS_GROUP, collectionOf, extrasKey, indexRecords, syncContentOf } from './index.ts';
import type { IndexedRecord, RecordIndex } from './index.ts';
import { counterKey, effectiveDeletion } from './model.ts';
import type { CounterKey, CounterState, DeletionMarks, RecordKey, StampKey, SyncMetaLocal, SyncMetaShared } from './model.ts';
import { assignPositions } from './positions.ts';
import {
  COLLECTION_LIST,
  POSITION_STAMP,
  REVIVAL_STAMP,
  SETTINGS_KEY,
  STATUS_GROUP,
  compareTieBreak,
  settingsStampKeyOf,
  stampKeyOf,
} from './schema.ts';
import type { CollectionDef, CollectionName } from './schema.ts';

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 紀錄某個欄位（或 '@status'、'@pos'）的戳記：有記的用記的；沒記的當成這筆的建立時間 created，
 * 沒有 created（轉換前就有的紀錄）就是 floor。合併（merge.ts）比戳記時一律用這個。
 */
export function fieldStampOf(meta: Pick<SyncMetaShared, 'stamps' | 'created' | 'floor'>, key: RecordKey, stampKey: StampKey): Hlc {
  const own = meta.stamps[key];
  if (own && hasOwn(own, stampKey)) return own[stampKey];
  return hasOwn(meta.created, key) ? meta.created[key] : meta.floor;
}

/** 這次存檔改了什麼（測試和提示用；紀錄鍵照處理的順序） */
export interface ChangeSummary {
  /** 新建立的紀錄 */
  created: RecordKey[];
  /** 有刪除記號、這次又出現的紀錄（蓋了 '@revive'） */
  revived: RecordKey[];
  /** 同步資訊認得、沒有刪除記號、但 base 裡沒有的紀錄（所有欄位重新蓋戳記） */
  restored: RecordKey[];
  /** 刪除的紀錄 */
  deleted: RecordKey[];
  /** 改了欄位或狀態組的紀錄 */
  edited: RecordKey[];
  /** 換了清單的紀錄 */
  moved: RecordKey[];
  /** 蓋了 '@pos' 的紀錄（含換了清單的；不含新建立、復活、還原的，那些另外列） */
  repositioned: RecordKey[];
  /** 改了的計數器 */
  counters: CounterKey[];
}

export interface StampResult {
  /** 新的同步資訊（沒有變動時是同一個物件，只有 base 換成這次的內容） */
  meta: SyncMetaLocal;
  /** 有沒有蓋任何戳記、改任何同步資訊（false 時時鐘沒有走） */
  changed: boolean;
  summary: ChangeSummary;
}

/** 寫入時才複製（copy-on-write）的同步資訊，傳入的物件一律不改 */
class MetaWriter {
  private readonly src: SyncMetaLocal;
  stamps: Record<RecordKey, Record<StampKey, Hlc>>;
  created: Record<RecordKey, Hlc>;
  pos: Record<RecordKey, string>;
  deleted: Record<RecordKey, DeletionMarks>;
  counters: Record<CounterKey, CounterState>;
  private copied = new Set<string>();

  constructor(src: SyncMetaLocal) {
    this.src = src;
    this.stamps = src.stamps;
    this.created = src.created;
    this.pos = src.pos;
    this.deleted = src.deleted;
    this.counters = src.counters;
  }

  /** 第一次要寫某個表時才複製它 */
  private own(name: 'stamps' | 'created' | 'pos' | 'deleted' | 'counters'): void {
    if (this.copied.has(name)) return;
    this.copied.add(name);
    if (name === 'stamps') this.stamps = { ...this.src.stamps };
    else if (name === 'created') this.created = { ...this.src.created };
    else if (name === 'pos') this.pos = { ...this.src.pos };
    else if (name === 'deleted') this.deleted = { ...this.src.deleted };
    else this.counters = { ...this.src.counters };
  }

  stamp(key: RecordKey, stampKey: StampKey, at: Hlc): void {
    this.own('stamps');
    this.stamps[key] = { ...(this.stamps[key] ?? {}), [stampKey]: at };
  }

  dropStamps(key: RecordKey): void {
    if (!hasOwn(this.stamps, key)) return;
    this.own('stamps');
    delete this.stamps[key];
  }

  setCreated(key: RecordKey, at: Hlc): void {
    this.own('created');
    this.created[key] = at;
  }

  setPos(key: RecordKey, p: string): void {
    if (this.pos[key] === p) return;
    this.own('pos');
    this.pos[key] = p;
  }

  dropPos(key: RecordKey): void {
    if (!hasOwn(this.pos, key)) return;
    this.own('pos');
    delete this.pos[key];
  }

  markDeleted(key: RecordKey, deviceId: string, at: Hlc): void {
    this.own('deleted');
    this.deleted[key] = { ...(this.deleted[key] ?? {}), [deviceId]: at };
  }

  setCounter(key: CounterKey, state: CounterState): void {
    if (this.counters[key] === state) return;
    this.own('counters');
    this.counters[key] = state;
  }

  get touched(): boolean {
    return this.copied.size > 0;
  }
}

/** 哪些集合有變（任何一個清單或以鍵分組的物件和 base 不是同一個參考） */
function changedCollections(base: Readonly<Record<string, unknown>>, next: Readonly<Record<string, unknown>>): Set<CollectionName> {
  const out = new Set<CollectionName>();
  for (const def of COLLECTION_LIST) {
    const tops: string[] = [...def.lists];
    if (def.keyedLists) tops.push(def.keyedLists.top);
    if (tops.some((top) => base[top] !== next[top] || hasOwn(base, top) !== hasOwn(next, top))) out.add(def.name);
  }
  return out;
}

/** 紀錄的戳記欄位鍵（集合的紀錄用 stampKeyOf；頂層設定用 settingsStampKeyOf；額外欄位紀錄每個鍵一個） */
function stampKeyFor(rec: IndexedRecord, field: string): StampKey | null {
  const def = collectionOf(rec);
  if (def) return stampKeyOf(def, field);
  if (rec.group === SETTINGS_KEY) return settingsStampKeyOf(field);
  return field;
}

const fieldsOf = (record: unknown): string[] => (isPlainObject(record) ? Object.keys(record) : []);

export interface StampOptions {
  /**
   * 整份還原（第 6 節）：next 裡每一筆紀錄的每個欄位、'@status'、'@pos' 都蓋這次的戳記（不只有變的），
   * 集合裡的紀錄另外蓋 '@revive'（這一輩子從還原這一刻算起，A39）；base 有、next 沒有的照常加刪除記號；
   * 計數器照 A2／A28 跟目前的合計比。這樣另一台在「還原前那次同步」之後才上傳的修改、刪除，
   * 都不會在之後的合併裡贏過還原（只有另一台完全沒見過的新紀錄會留著）。
   */
  wholeRestore?: boolean;
}

/**
 * 比對 meta.base 和 next，把變動蓋上戳記，回傳新的同步資訊（base 換成 next 去掉只屬於這台的欄位）。
 * @param meta 目前的同步資訊（不會被修改）
 * @param next 這次要存的資料（可以含只屬於這台的欄位和 _sync，都會略過）
 * @param clock 這台的時鐘（裝置代號要和 meta.deviceId 相同）；有變動時走一次
 */
export function stampChanges(meta: SyncMetaLocal, next: object, clock: HlcClock, options: StampOptions = {}): StampResult {
  const whole = options.wholeRestore === true;
  if (clock.deviceId !== meta.deviceId) {
    throw new RangeError(`stampChanges: 時鐘的裝置代號（${clock.deviceId}）和同步資訊的（${meta.deviceId}）不同`);
  }
  const deviceId = meta.deviceId;
  const base = meta.base;
  const nextContent = syncContentOf(next);
  const w = new MetaWriter(meta);
  let at: Hlc | null = null;
  const tick = (): Hlc => (at ??= clock.tick());
  const summary: ChangeSummary = {
    created: [],
    revived: [],
    restored: [],
    deleted: [],
    edited: [],
    moved: [],
    repositioned: [],
    counters: [],
  };
  const counterTouched = new Set<CounterKey>();

  const setCounterTo = (key: CounterKey, value: number) => {
    const state = w.counters[key];
    const delta = counterDeltaTo(state, value);
    if (delta === 0) return;
    w.setCounter(key, applyCounterDelta(state, deviceId, delta, tick()));
    counterTouched.add(key);
  };

  const collections = whole ? new Set(COLLECTION_LIST.map((d) => d.name)) : changedCollections(base, nextContent);
  const bIdx = indexRecords(base, { collections });
  const nIdx = indexRecords(nextContent, { collections });
  const emptyExtras = (): IndexedRecord => ({ group: EXTRAS_GROUP, listPath: null, record: {}, opaque: false, index: 0 });
  // 額外欄位紀錄一邊有一邊沒有時，沒有的那邊當成空的（不是建立或刪除）
  for (const def of COLLECTION_LIST) {
    if (!def.keyedLists || !collections.has(def.name)) continue;
    const key = extrasKey(def.keyedLists.top);
    if (bIdx.has(key) && !nIdx.has(key)) nIdx.set(key, emptyExtras());
    if (!bIdx.has(key) && nIdx.has(key)) bIdx.set(key, emptyExtras());
  }

  /** 位置鍵換了也不用再蓋 '@pos' 的紀錄：新建立的（欄位都還沒蓋戳記），和上面已經蓋過的（搬動、復活、還原） */
  const posDone = new Set<RecordKey>();

  for (const [key, n] of nIdx) {
    const b = bIdx.get(key);
    if (b && whole) {
      // 整份還原：整筆重新寫一次
      const now = tick();
      const br = (isPlainObject(b.record) ? b.record : {}) as Record<string, unknown>;
      const nr = (isPlainObject(n.record) ? n.record : {}) as Record<string, unknown>;
      for (const field of new Set([...fieldsOf(b.record), ...fieldsOf(n.record)])) {
        const sk = stampKeyFor(n, field);
        if (sk !== null) w.stamp(key, sk, now);
      }
      const def = collectionOf(n);
      if (def) {
        w.stamp(key, STATUS_GROUP, now);
        w.stamp(key, POSITION_STAMP, now);
        w.stamp(key, REVIVAL_STAMP, now);
        posDone.add(key);
        if (b.listPath !== n.listPath) summary.moved.push(key);
      }
      if (def || n.group === SETTINGS_KEY) {
        for (const field of counterFieldsOf(def)) {
          const ck = counterKey(key, field);
          const nv = counterValue(nr[field]);
          if (nv !== null) setCounterTo(ck, nv);
          else if (nr[field] === undefined && (counterValue(br[field]) !== null || w.counters[ck] !== undefined)) setCounterTo(ck, 0);
        }
      }
      summary.edited.push(key);
      continue;
    }
    if (b) {
      // 兩邊都有
      if (b.record === n.record && b.listPath === n.listPath) continue;
      const moved = b.listPath !== n.listPath;
      let edited = moved;
      if (moved) {
        w.stamp(key, STATUS_GROUP, tick());
        w.stamp(key, POSITION_STAMP, tick());
        summary.moved.push(key);
        summary.repositioned.push(key);
        posDone.add(key);
      }
      if (!n.opaque && b.record !== n.record) {
        const fields = new Set([...fieldsOf(b.record), ...fieldsOf(n.record)]);
        const br = (isPlainObject(b.record) ? b.record : {}) as Record<string, unknown>;
        const nr = (isPlainObject(n.record) ? n.record : {}) as Record<string, unknown>;
        for (const field of fields) {
          const sk = stampKeyFor(n, field);
          if (sk === null) continue;
          const bv = br[field];
          const nv = nr[field];
          if (bv === nv || deepEqual(bv, nv)) continue;
          w.stamp(key, sk, tick());
          edited = true;
        }
        const def = collectionOf(n);
        if (def || n.group === SETTINGS_KEY) {
          for (const field of counterFieldsOf(def)) {
            const nv = counterValue(nr[field]);
            if (nv !== null) setCounterTo(counterKey(key, field), nv);
            // 欄位整個不見了（整份還原、匯入帶回還沒有這個欄位的舊版本）：畫面當成 0，計數器也要歸零，
            // 不然同步後舊的次數又跑回來
            else if (nr[field] === undefined && counterValue(br[field]) !== null) setCounterTo(counterKey(key, field), 0);
          }
        }
      }
      if (edited) summary.edited.push(key);
      continue;
    }

    // 新的紀錄鍵
    const def = collectionOf(n) as CollectionDef;
    const marks = meta.deleted[key];
    const deletedAt = effectiveDeletion(marks);
    const known = deletedAt !== null || hasOwn(meta.created, key) || hasOwn(meta.stamps, key) || hasOwn(meta.pos, key);
    if (!known) {
      w.setCreated(key, tick());
      posDone.add(key);
      summary.created.push(key);
    } else {
      const now = tick();
      for (const field of fieldsOf(n.record)) {
        const sk = stampKeyOf(def, field);
        if (sk !== null) w.stamp(key, sk, now);
      }
      w.stamp(key, STATUS_GROUP, now);
      w.stamp(key, POSITION_STAMP, now);
      posDone.add(key);
      if (deletedAt !== null || whole) w.stamp(key, REVIVAL_STAMP, now);
      if (deletedAt !== null) summary.revived.push(key);
      else summary.restored.push(key);
    }
    for (const field of def.counters) {
      const nv = counterValue((isPlainObject(n.record) ? n.record : {})[field]);
      if (nv !== null) setCounterTo(counterKey(key, field), nv);
    }
  }

  for (const [key, b] of bIdx) {
    if (nIdx.has(key)) continue;
    const def = collectionOf(b) as CollectionDef;
    w.markDeleted(key, deviceId, tick());
    w.dropStamps(key);
    w.dropPos(key);
    summary.deleted.push(key);
    for (const field of def.counters) {
      const ck = counterKey(key, field);
      if (w.counters[ck] !== undefined) setCounterTo(ck, 0);
    }
  }

  // 位置鍵：每個有變的集合的每個清單
  const byList = new Map<string, { def: CollectionDef; keys: RecordKey[] }>();
  for (const [key, n] of nIdx) {
    if (n.listPath === null) continue;
    let entry = byList.get(n.listPath);
    if (!entry) byList.set(n.listPath, (entry = { def: collectionOf(n) as CollectionDef, keys: [] }));
    entry.keys.push(key);
  }
  for (const { def, keys } of byList.values()) {
    const tie = def.newestFirstBy
      ? (a: RecordKey, b: RecordKey) => compareTieBreak(def, nIdx.get(a)?.record, nIdx.get(b)?.record)
      : undefined;
    const { positions, changed } = assignPositions(w.pos, keys, tie);
    for (const key of changed) {
      w.setPos(key, positions[key]);
      if (posDone.has(key)) continue;
      w.stamp(key, POSITION_STAMP, tick());
      summary.repositioned.push(key);
    }
  }
  summary.counters = [...counterTouched];

  const changed = w.touched;
  const out: SyncMetaLocal = changed
    ? {
        ...meta,
        clock: clock.current(),
        stamps: w.stamps,
        created: w.created,
        pos: w.pos,
        deleted: w.deleted,
        counters: w.counters,
        base: nextContent,
      }
    : { ...meta, base: nextContent };
  return { meta: out, changed, summary };
}

export type { RecordIndex };
