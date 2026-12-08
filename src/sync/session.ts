// 同步核心：一次執行期間的同步狀態（SyncSession）：開檔、每次存檔前蓋戳記、寫入成功後確認。
// 設計見第 1 階段計畫草稿「Desktop integration」與第 1 階段計畫修訂 A1、A4。
// 這裡只有純邏輯：不碰 React、計時器、檔案或網路；本機身分檔的讀寫由呼叫端做。
//
// 三份狀態：
// - head：最新蓋好戳記的同步資訊（base＝最後一次 prepareSave 的內容）。下一次存檔從這裡接著比
//   （寫入失敗也沒關係：下一次寫的是整個檔案，包含這次的變動）
// - committed：最後一次「成功、而且沒有被更新的寫入取代」的寫入帶的同步資訊（commit(seq)）。
//   同步只上傳已經寫進資料檔的狀態（第 1 階段計畫草稿 S1-3b），本機身分檔的 lastCommittedClock 也看這份（A4）
// - 資料物件的家譜（A1）：WeakMap 記每個交給畫面的資料物件屬於哪一「代」base、第幾個。
//   畫面每次從 prev 改出 next 時呼叫 derive(prev, next)，next 才算這個 session 的資料。
//   prepareSave 只接受「這一代、而且不比目前 base 舊」的資料物件：
//   畫面的 latestDataRef 會落後、存檔 effect 抓的是排程當時的 data（AppDataContext.tsx），
//   舊的物件拿來存會被當成「把新的改回去」，所以一律拒絕（丟 SyncSessionError）。
//   同步的合併結果裝進畫面時（第 9 部分）用 install：換新的一代，舊一代的物件都不能再存。
//
// 開檔時（fromLoaded）：
// - 沒有 _sync：還沒轉換（status 'unconverted'），要等同步流程看過雲端再決定轉換或加入（第 1 階段計畫草稿 S1-5）
// - 格式比這版新：照常讀，但不建立 session（存檔會被 storage 拒絕）
// - 有 _sync：比對本機身分檔（A4）。裝置代號或存檔序號對不上、沒有身分檔、或呼叫端要求（載入最近備份），
//   就換一個新的裝置代號（rotation）：資料檔被複製到別台、或退回舊版時，兩份不會寫到同一格計數器。
//   換掉的代號記進 retired（A14），舊的那格計數器不再改（A4）。不必要的換代號沒有壞處，漏換才會掉資料
// - 時鐘從資料檔的 clock 和身分檔的 lastCommittedClock 比較大的那個接著走（退回舊檔時不會比自己以前發出的戳記舊）
// - 再比對一次 base 和實際內容（舊版程式、手動改檔造成的變動在這時補蓋戳記，第 1 節）
// - 同步資訊的格式版本比這版舊時升到 SYNC_FORMAT_VERSION，並馬上存一次檔（startWith、install 是同步資訊進來的唯二入口）
// 純 TypeScript，手機和電腦共用。

import { normalizeData } from '../shared/defaultData.ts';
import type { LifeSyncData } from '../types/data.ts';
import { applySync } from './applySync.ts';
import type { ApplySyncResult } from './applySync.ts';
import { stampChanges } from './diff.ts';
import type { ChangeSummary } from './diff.ts';
import { SYNC_FORMAT_VERSION, SYNC_META_KEY, readSyncFormat, stripSyncMeta } from './format.ts';
import { createClock, isHlc, maxHlc } from './hlc.ts';
import type { Hlc, HlcClock } from './hlc.ts';
import { syncContentOf } from './index.ts';
import { SyncMetaError, parseLocalMeta } from './metaIo.ts';
import { isDeviceId, newDeviceId } from './model.ts';
import type { CloudDoc, DeviceId, SyncMetaLocal } from './model.ts';
import type { DuplicateOptions } from './notices.ts';

/** 本機身分檔裡和開檔判斷有關的部分（檔案本身由電腦版主程序、手機版各自讀寫） */
export interface SyncIdentity {
  /** 這台目前的裝置代號 */
  deviceId: DeviceId;
  /** 這台最後一次寫資料檔前記下的存檔序號（A4：寫資料檔前先加 1 並寫到磁碟） */
  saveNo: number;
  /** 一定要換代號（例如「載入最近備份」之後，A4） */
  forceRotate?: boolean;
  /**
   * 本機身分檔記的 lastCommittedClock（最後一次成功寫進資料檔的 _sync.clock）。
   * 時鐘從「資料檔的 clock」和這個值比較大的那個接著走：退回舊的資料檔（載入最近備份）時，
   * 檔案裡的 clock 比這台已經發出、上傳過的戳記舊；從舊的接著走，之後的修改會輸給自己以前的修改
   * （時鐘曾經跟上超前很多的別台、或系統時間往回調過時）。格式不對時不用
   */
  lastCommittedClock?: Hlc | null;
}

/** 為什麼換了裝置代號 */
export type RotationReason =
  /** 這台沒有身分檔（資料檔是從別處複製來的，或身分檔不見了） */
  | 'noIdentity'
  /** 呼叫端要求（載入最近備份） */
  | 'forced'
  /** 資料檔的裝置代號不是這台的（從另一台複製過來） */
  | 'deviceMismatch'
  /** 存檔序號對不上（退回了舊的檔案、或寫入失敗後身分檔已經往前） */
  | 'saveNoMismatch';

export interface Rotation {
  reason: RotationReason;
  oldDeviceId: DeviceId;
  newDeviceId: DeviceId;
}

/**
 * 開檔時要不要換裝置代號（A4）；不用換時回傳 null。
 * 任何對不上都換：不必要的換代號沒有壞處，漏換才會讓兩份資料寫到同一格計數器。
 */
export function decideRotation(meta: Pick<SyncMetaLocal, 'deviceId' | 'saveNo'>, identity: SyncIdentity | null): RotationReason | null {
  if (!identity) return 'noIdentity';
  if (identity.forceRotate) return 'forced';
  if (identity.deviceId !== meta.deviceId) return 'deviceMismatch';
  if (identity.saveNo !== meta.saveNo) return 'saveNoMismatch';
  return null;
}

/** 換成新的裝置代號：舊的記進 retired（不重複），其他同步資訊不變（舊的計數器格子原樣留著） */
export function rotateMeta<T extends SyncMetaLocal>(meta: T, newId: DeviceId): T {
  if (!isDeviceId(newId)) throw new RangeError(`裝置代號格式不對：${newId}`);
  if (newId === meta.deviceId || (meta.retired ?? []).includes(newId)) throw new RangeError(`裝置代號 ${newId} 已經用過`);
  const retired = [...(meta.retired ?? []), meta.deviceId];
  return { ...meta, deviceId: newId, retired };
}

/** SyncSession 拒絕操作時丟的錯誤 */
export type SyncSessionErrorCode =
  /** 這個資料物件不是這個 session 交出去的、也不是從它們改出來的（沒有經過 derive） */
  | 'DATA_NOT_TRACKED'
  /** 這個資料物件屬於被同步結果取代的舊一代 */
  | 'DATA_FROM_OLD_BASE'
  /** 這個資料物件比已經存過的資料舊（拿來存會把新的變動改回去） */
  | 'DATA_OLDER_THAN_BASE';

export class SyncSessionError extends Error {
  readonly code: SyncSessionErrorCode;
  constructor(code: SyncSessionErrorCode, message: string) {
    super(message);
    this.name = 'SyncSessionError';
    this.code = code;
  }
}

/** prepareSave 的結果 */
export interface PreparedSave {
  /** 要寫進資料檔的內容：資料 + _sync（SyncMetaLocal） */
  payload: Record<string, unknown> & { [SYNC_META_KEY]: SyncMetaLocal };
  /** 這次寫入的序號；寫入成功、而且沒有被更新的寫入取代時呼叫 commit(seq) */
  seq: number;
  /** 這次有沒有蓋新的戳記 */
  changed: boolean;
  summary: ChangeSummary;
}

interface Lineage {
  generation: number;
  order: number;
}

export interface SessionOptions {
  /** 讀實際時間（毫秒）；預設 Date.now */
  now?: () => number;
  /** 產生新的裝置代號；預設 model.ts 的 newDeviceId */
  newDeviceId?: () => DeviceId;
}

export interface StartResult {
  /** 交給畫面的資料（不含 _sync），已經登記在 session 裡 */
  data: LifeSyncData;
  session: SyncSession;
  /** 開始時的比對有沒有蓋新的戳記（有的話要存一次檔） */
  loadChanged: boolean;
  summary: ChangeSummary;
}

export type LoadResult =
  | { status: 'unconverted'; data: LifeSyncData; session: null }
  | { status: 'formatTooNew'; data: LifeSyncData; session: null }
  | { status: 'invalidMeta'; data: LifeSyncData; session: null; error: SyncMetaError }
  | (StartResult & {
      status: 'active';
      /** 換了裝置代號時有值：呼叫端要在第一次存檔前把新的代號寫進本機身分檔 */
      rotation: Rotation | null;
    });

/** 這台寫出的同步資訊一律是這版的格式（比較舊的升上來；比較新的開檔時就擋下了，不會到這裡） */
const withCurrentFormat = (meta: SyncMetaLocal): SyncMetaLocal =>
  meta.formatVersion === SYNC_FORMAT_VERSION ? meta : { ...meta, formatVersion: SYNC_FORMAT_VERSION };

export class SyncSession {
  readonly clock: HlcClock;
  private headMeta: SyncMetaLocal;
  private committed: { seq: number; meta: SyncMetaLocal };
  private readonly pending = new Map<number, SyncMetaLocal>();
  private readonly lineage = new WeakMap<object, Lineage>();
  private generation = 0;
  private order = 0;
  private baseOrder = 0;
  private seq = 0;

  private constructor(head: SyncMetaLocal, committed: SyncMetaLocal, clock: HlcClock) {
    this.headMeta = head;
    this.committed = { seq: 0, meta: committed };
    this.clock = clock;
  }

  /**
   * 開檔：fileJson 是剛從資料檔解析出來的內容（含 _sync）。
   * @param identity 本機身分檔（還沒有時是 null）
   */
  static fromLoaded(fileJson: unknown, identity: SyncIdentity | null, options: SessionOptions = {}): LoadResult {
    const fmt = readSyncFormat(fileJson);
    if (!fmt.present) return { status: 'unconverted', data: normalizeData(fileJson), session: null };
    const data = normalizeData(stripSyncMeta(fileJson));
    if (fmt.tooNew) return { status: 'formatTooNew', data, session: null };
    let disk: SyncMetaLocal;
    try {
      disk = parseLocalMeta((fileJson as Record<string, unknown>)[SYNC_META_KEY]);
    } catch (err) {
      if (err instanceof SyncMetaError) return { status: 'invalidMeta', data, session: null, error: err };
      throw err;
    }
    const reason = decideRotation(disk, identity);
    let meta = disk;
    let rotation: Rotation | null = null;
    if (reason) {
      const make = options.newDeviceId ?? newDeviceId;
      let id = make();
      for (let i = 0; i < 8 && (id === disk.deviceId || (disk.retired ?? []).includes(id)); i++) id = make();
      meta = rotateMeta(disk, id);
      rotation = { reason, oldDeviceId: disk.deviceId, newDeviceId: id };
    }
    const floor = isHlc(identity?.lastCommittedClock) ? identity.lastCommittedClock : null;
    const started = SyncSession.startWith(data, meta, disk, options, floor);
    return { status: 'active', rotation, ...started };
  }

  /**
   * 從已經有的同步資訊開始（轉換完、從雲端開始之後）：比對 meta.base 和 data，有差異就蓋戳記。
   * 這時磁碟上還沒有這份同步資訊，committed 是 meta 本身（序號 0）；呼叫端要接著存一次檔。
   */
  static start(data: object, meta: SyncMetaLocal, options: SessionOptions = {}): StartResult {
    return SyncSession.startWith(data, meta, meta, options);
  }

  private static startWith(
    data: object,
    meta: SyncMetaLocal,
    disk: SyncMetaLocal,
    options: SessionOptions,
    clockFloor: Hlc | null = null,
  ): StartResult {
    const last = clockFloor === null ? meta.clock : maxHlc(meta.clock, clockFloor);
    const clock = createClock({ deviceId: meta.deviceId, now: options.now, last });
    const clean = stripSyncMeta(data) as unknown as LifeSyncData;
    const current = withCurrentFormat(meta);
    const r = stampChanges(current, clean, clock);
    const session = new SyncSession(r.meta, disk, clock);
    session.track(clean);
    session.baseOrder = session.order;
    return { data: clean, session, loadChanged: r.changed || current !== disk, summary: r.summary };
  }

  /** 這台目前的裝置代號 */
  get deviceId(): DeviceId {
    return this.headMeta.deviceId;
  }

  /** 最新蓋好戳記的同步資訊（含還沒寫進檔案的） */
  get head(): SyncMetaLocal {
    return this.headMeta;
  }

  /** 最後一次確認寫進資料檔的同步資訊，和它的寫入序號（還沒有寫過時序號是 0，是開檔時檔案裡的那份） */
  get committedState(): { readonly seq: number; readonly meta: SyncMetaLocal } {
    return this.committed;
  }

  private track(data: object): void {
    this.order += 1;
    this.lineage.set(data, { generation: this.generation, order: this.order });
  }

  /** 這個資料物件是不是這一代、可以拿來存的 */
  isCurrent(data: object): boolean {
    const tag = this.lineage.get(data);
    return !!tag && tag.generation === this.generation && tag.order >= this.baseOrder;
  }

  /**
   * 畫面從 prev 改出 next（updateData、setData 的每一次）：next 登記成 prev 的後代。
   * prev 不是這個 session 的資料時不登記（next 之後也不能存）。回傳 next。
   */
  derive<T extends object>(prev: object, next: T): T {
    if (next === prev || this.lineage.has(next)) return next;
    const tag = this.lineage.get(prev);
    if (!tag) return next;
    this.order += 1;
    this.lineage.set(next, { generation: tag.generation, order: this.order });
    return next;
  }

  /**
   * 存檔前：比對目前的 base 和 data，蓋戳記，回傳要寫進檔案的內容。
   * @param saveNo 這次寫入的存檔序號（呼叫端先在本機身分檔加 1 並寫到磁碟，A4）
   * @throws SyncSessionError data 不是這一代、或比已經存過的舊（A1）
   */
  prepareSave(data: object, saveNo: number): PreparedSave {
    if (!Number.isSafeInteger(saveNo) || saveNo < 0) throw new RangeError(`存檔序號不合法：${saveNo}`);
    const tag = this.checkCurrent(data);
    const r = stampChanges(this.headMeta, data, this.clock);
    const meta: SyncMetaLocal = { ...r.meta, saveNo };
    this.headMeta = meta;
    this.baseOrder = tag.order;
    this.seq += 1;
    this.pending.set(this.seq, meta);
    const payload = { ...stripSyncMeta(data), [SYNC_META_KEY]: meta } as PreparedSave['payload'];
    return { payload, seq: this.seq, changed: r.changed, summary: r.summary };
  }

  /**
   * 整份還原（第 6 節）：畫面從 prev 換成還原的內容 next。立刻蓋好「整筆重新寫一次」的戳記
   * （stampChanges 的 wholeRestore），head 的 base 換成 next，比 next 舊的資料物件都不能再存。
   * 回傳登記好的 next；磁碟上還是舊的，呼叫端要照常存一次檔（那次存檔不會再蓋新的戳記）。
   * 戳記立刻蓋好、不等存檔：中間要是先跑了一次同步，合併用的也已經是還原後的狀態。
   * @throws SyncSessionError prev 不是這一代、或比已經存過的舊
   */
  restoreWhole<T extends object>(prev: object, next: T): T {
    this.checkCurrent(prev);
    const r = stampChanges(this.headMeta, next, this.clock, { wholeRestore: true });
    this.headMeta = r.meta;
    this.track(next);
    this.baseOrder = this.order;
    return next;
  }

  /** data 要是這一代、而且不比目前 base 舊的資料物件（A1），否則丟 SyncSessionError；回傳它的家譜 */
  private checkCurrent(data: object): Lineage {
    const tag = this.lineage.get(data);
    if (!tag) throw new SyncSessionError('DATA_NOT_TRACKED', '要存的資料不是從同步狀態裡的資料改出來的，不能存');
    if (tag.generation !== this.generation) {
      throw new SyncSessionError('DATA_FROM_OLD_BASE', '要存的資料是同步合併之前的舊資料，不能存');
    }
    if (tag.order < this.baseOrder) throw new SyncSessionError('DATA_OLDER_THAN_BASE', '要存的資料比已經存過的舊，不能存');
    return tag;
  }

  /**
   * 同步的計算（applySync.ts；A1、A32）：用目前的 head 和時鐘，合併 data（畫面目前的資料）和雲端檔。
   * 只讓時鐘前進，不改 head、不登記任何資料物件。呼叫端（第 9 部分）接著：
   * - result.changed 是 false：什麼都不用做
   * - 否則只在畫面的資料還是 data 本身時（setData(prev => prev === data ? … : prev)）裝進去：
   *   next = install(withLocalOnly(result.content, data), result.meta)，再照常存檔、上傳；
   *   畫面已經換了（用戶在同步途中又改了資料）就丟掉這次結果、重新同步
   * @throws SyncSessionError data 不是這一代、或比已經存過的舊（和 prepareSave 相同的檢查）
   */
  sync(data: object, remotes: readonly CloudDoc[], duplicateOptions?: DuplicateOptions): ApplySyncResult {
    this.checkCurrent(data);
    return applySync({ meta: this.headMeta, data, remotes, clock: this.clock, duplicateOptions });
  }

  /**
   * 寫入成功、而且沒有被更新的寫入取代：committed 前進到這次寫入的狀態。
   * 比目前 committed 舊、或不認得的序號不處理（回傳 false）。
   */
  commit(seq: number): boolean {
    const meta = this.pending.get(seq);
    if (!meta || seq <= this.committed.seq) return false;
    this.committed = { seq, meta };
    for (const s of [...this.pending.keys()]) if (s <= seq) this.pending.delete(s);
    return true;
  }

  /**
   * 裝進新的一代（同步的合併結果已經裝進畫面之後，第 9 部分用；A1）：
   * head 換成 meta（base 要是 data 去掉只屬於這台的欄位的內容），之前一代的資料物件都不能再存。
   * 回傳登記好的 data。磁碟上還是舊的，呼叫端要照常存一次檔。
   */
  install<T extends object>(data: T, meta: SyncMetaLocal): T {
    if (meta.deviceId !== this.deviceId) throw new RangeError('install: 同步資訊的裝置代號不是這台的');
    // 合併應該已經用 this.clock 看過別台的時鐘；萬一 meta 的時鐘比較新，這裡補看一次，之後發出的戳記才會比它大
    if (meta.clock > this.clock.current()) this.clock.observe(meta.clock);
    this.generation += 1;
    this.headMeta = { ...withCurrentFormat(meta), base: syncContentOf(stripSyncMeta(data)) };
    this.track(data);
    this.baseOrder = this.order;
    return data;
  }
}
