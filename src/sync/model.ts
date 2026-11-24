// 同步核心：同步資訊（資料檔的頂層欄位 _sync）的型別，以及紀錄鍵、計數器鍵、裝置代號的小工具。
// 設計見手機同步設計第 1～3 節、第 1 階段計畫草稿「Data model」與第 1 階段計畫修訂。
// 純 TypeScript，手機和電腦共用。

import type { Hlc } from './hlc.ts';
import type { CollectionName } from './schema.ts';
import { COLLECTIONS, SETTINGS_KEY } from './schema.ts';

/** 裝置代號：12 個小寫十六進位字元（雲端檔名也用它） */
export type DeviceId = string;
/** 資料組代號：第一次轉換時產生，同一組資料的所有裝置都一樣 */
export type DataSetId = string;

/**
 * 紀錄鍵：`<集合>:<id>`（例如 'task:9b2…'），頂層設定是固定的 '@settings'。
 * 同一個 id 在不同集合是不同的紀錄（任務和完成紀錄不會撞在一起）。
 */
export type RecordKey = string;

/** 計數器鍵：`<紀錄鍵>.<欄位>`，例如 '@settings.lotteryTickets'、'task:<id>.completionCount' */
export type CounterKey = string;

/**
 * 戳記的欄位鍵：一般欄位用欄位名稱；狀態組（在哪個清單、和清單一起變的欄位，見 schema.ts 的 statusFields）
 * 共用一個 STATUS_GROUP（'@status'）；位置鍵自己一個 POSITION_STAMP（'@pos'）。
 * 位置鍵不放進狀態組，調順序才不會撤銷另一台同時做的完成、歸檔（理由見 schema.ts 的 POSITION_STAMP）。
 */
export type StampKey = string;

/** 一台裝置在一個計數器上的累計：[這台累計增減了多少, 最後一次改的時間] */
export type CounterCell = readonly [value: number, at: Hlc];

/**
 * 一個計數器（抽卡券、任務完成次數）：目前值 = b + Σ 各裝置 c[裝置][0]。
 * 每台只改自己那一格，合併時每格取 at 比較新的，再相加（手機同步設計第 3 節）。
 */
export interface CounterState {
  /** 起始值（轉換時的值）；沒有時當 0 */
  b?: number;
  /** 各裝置的累計 */
  c: Record<DeviceId, CounterCell>;
}

/**
 * 一筆紀錄的刪除記號：各裝置最後一次刪除它的時間。
 * 紀錄的刪除時間＝裡面最大的那個（effectiveDeletion）。分裝置記，才看得出「兩台都刪了同一筆」
 * （同一個撤銷完成、刪除任務在兩台各做一次會扣兩次券，第 1 階段計畫修訂 A8）。
 * 每台只寫自己那一格，合併時每格取比較新的。第 1 階段永遠不清理（A12）。
 */
export type DeletionMarks = Record<DeviceId, Hlc>;

/** 和雲端檔一起上傳的同步資訊（_sync 去掉只屬於這台的部分） */
export interface SyncMetaShared {
  /** 資料格式版本（format.ts 的 SYNC_FORMAT_VERSION）；比自己新的拒絕存檔、雲端檔跳過 */
  formatVersion: number;
  dataSetId: DataSetId;
  /** 寫這份資料的裝置 */
  deviceId: DeviceId;
  /**
   * 這台裝置的存檔序號（第 1 階段計畫修訂 A4）：每次寫資料檔前，先在本機身分檔把序號加 1 並寫到磁碟，
   * 再把同一個值寫進資料檔。開檔時兩邊對不上（資料檔被複製、還原了舊備份）就換新的裝置代號。
   * 雲端檔的明文檔頭也有這個值。
   */
  saveNo: number;
  /** 這台 HLC 時鐘的目前值 */
  clock: Hlc;
  /**
   * 轉換時的時間：沒有戳記的欄位當成這個時間改的（隱含的「底」戳記，戳記一開始可以是空的，檔案比較小）。
   */
  floor: Hlc;
  /**
   * 紀錄鍵 → 欄位鍵 → 最後一次改的時間（稀疏）。
   * 除了欄位名稱、'@status'、'@pos'，還有 '@revive'（schema.ts 的 REVIVAL_STAMP：被刪除的紀錄復活的時間）。
   * 沒有記的欄位，戳記當成 created[紀錄鍵]（有的話），否則當成 floor（diff.ts 的 fieldStampOf）：
   * 轉換後新建立的紀錄只記 created，欄位等到之後真的改了才蓋戳記，檔案比較小。
   * 紀錄被刪除時這筆的戳記整個拿掉（created 和計數器留著）。
   */
  stamps: Record<RecordKey, Record<StampKey, Hlc>>;
  /** 紀錄鍵 → 建立時間（HLC 裡有建立的裝置，用來判斷「不同裝置的重複完成」） */
  created: Record<RecordKey, Hlc>;
  /**
   * 紀錄鍵 → 位置鍵（positions.ts）。戳記是 stamps[紀錄鍵]['@pos']（POSITION_STAMP），和狀態組分開：
   * 只調順序時只蓋 '@pos'；在清單之間搬動時同一個 tick 蓋 '@status' 和 '@pos'。
   */
  pos: Record<RecordKey, string>;
  /** 紀錄鍵 → 刪除記號（分裝置） */
  deleted: Record<RecordKey, DeletionMarks>;
  /** 計數器鍵 → 計數器 */
  counters: Record<CounterKey, CounterState>;
  /**
   * 這台裝置以前用過的裝置代號（被換掉的，A4、A14）。上傳到雲端，別台才知道這幾個代號是同一台，
   * 判斷「不同裝置的重複完成」時算同一個來源。
   */
  retired?: DeviceId[];
}

/** 本機資料檔裡的 _sync：上傳的部分，加上只在本機的 base */
export interface SyncMetaLocal extends SyncMetaShared {
  /** 這台上次存檔時的資料內容（不含 _sync），用來比出這次改了什麼；不上傳 */
  base: Record<string, unknown>;
}

/** 雲端檔解密後的內容：資料（已去掉密碼與只屬於這台的欄位）加 _sync（不含 base） */
export type CloudDoc = Record<string, unknown> & { _sync: SyncMetaShared };

/**
 * 同步後要給用戶看的提示（骨架；第 4 部分 fixups/notices、第 8 部分 engine 會補齊內容）。
 * 每種都有固定的 kind，畫面照 kind 決定說法。
 *
 * 第 4 部分（fixups.ts）必做、不產生提示的整理（在這裡記下，免得漏掉）：
 * - 已歸檔的任務一定不是優先任務：archivedSubTasks 裡的任務 isPriority = false、priorityOrder = 0。
 *   原因：archivePlan（src/domain/plans.ts）和停止任務（src/domain/tasks.ts）除了狀態組的欄位，
 *   還會把 isPriority、priorityOrder 改掉，但這兩個欄位不在狀態組裡（放進去的話，另一台重新編優先順位
 *   就會把歸檔整組蓋掉），所以合併後可能出現「已歸檔、但還標著優先」，要在整理時改回來
 *   （計畫歸檔時原本的順位已經記在狀態組的 priorityOrderBeforeArchive，不受影響）。只在不符合時才寫（A6）。
 */
export type SyncNotice =
  /** 另一台刪了這筆，但這台之後還有新的變動（例如新的完成紀錄），所以先留著 */
  | { kind: 'keptAfterRemoteDelete'; record: RecordKey; deletedBy: DeviceId[] }
  /** 同一個任務有來自不同裝置、不該同時存在的完成紀錄 */
  | { kind: 'duplicateCompletion'; task: RecordKey; records: RecordKey[] }
  /** 兩台各加了目標，某個維度超過 3 個 */
  | { kind: 'goalsOverLimit'; indicatorId: string; count: number }
  /** 兩台都刪了同一筆（同一個撤銷完成、刪除任務做了兩次，券可能扣了兩次，A8） */
  | { kind: 'deletedOnSeveralDevices'; record: RecordKey; devices: DeviceId[] }
  /** 本機時間和雲端伺服器的時間差太多（A3：只提醒，不修正時鐘） */
  | { kind: 'clockSkew'; offsetMs: number }
  /** 某台裝置的雲端檔時鐘超前一年以上，整個檔案沒有合併（A3） */
  | { kind: 'absurdClockFile'; file: string; deviceId: DeviceId; clock: Hlc }
  /** 解不開的雲端檔（主密碼不對、上傳到一半、損壞），這次跳過 */
  | { kind: 'undecryptableFile'; file: string; code: string }
  /** 比這個版本新的格式寫的雲端檔，跳過；要更新程式 */
  | { kind: 'formatTooNewFile'; file: string; formatVersion: number }
  /** 雲端上有另一組資料（dataSetId 不同），沒有合併，要用戶選 */
  | { kind: 'differentDataSet'; file: string; dataSetId: DataSetId }
  /** 偵測到資料檔被複製或退回舊版，這台換了新的裝置代號 */
  | { kind: 'regressionRotated'; oldDeviceId: DeviceId; newDeviceId: DeviceId; reason: string };

export type SyncNoticeKind = SyncNotice['kind'];

// ---------------------------------------------------------------------------
// 紀錄鍵、計數器鍵
// ---------------------------------------------------------------------------

/** 集合名稱＋紀錄 id → 紀錄鍵 */
export function recordKey(collection: CollectionName, id: string): RecordKey {
  if (typeof id !== 'string' || id === '') throw new RangeError('紀錄 id 不能是空的');
  return `${collection}:${id}`;
}

/** 拆開紀錄鍵；頂層設定回傳 { collection: '@settings' }；不認得時回傳 null */
export function parseRecordKey(key: RecordKey): { collection: CollectionName; id: string } | { collection: typeof SETTINGS_KEY } | null {
  if (key === SETTINGS_KEY) return { collection: SETTINGS_KEY };
  const at = key.indexOf(':');
  if (at <= 0 || at === key.length - 1) return null;
  const collection = key.slice(0, at);
  if (!Object.prototype.hasOwnProperty.call(COLLECTIONS, collection)) return null;
  return { collection: collection as CollectionName, id: key.slice(at + 1) };
}

/** 紀錄鍵＋欄位 → 計數器鍵 */
export function counterKey(record: RecordKey, field: string): CounterKey {
  if (field === '' || field.includes('.')) throw new RangeError(`計數器欄位名稱不合規則：${field}`);
  return `${record}.${field}`;
}

/** 拆開計數器鍵（欄位名稱不含「.」，所以從最後一個「.」切；紀錄 id 裡有「.」也沒關係） */
export function parseCounterKey(key: CounterKey): { record: RecordKey; field: string } | null {
  const at = key.lastIndexOf('.');
  if (at <= 0 || at === key.length - 1) return null;
  return { record: key.slice(0, at), field: key.slice(at + 1) };
}

/** 計數器目前的值：b + Σ 各裝置累計 */
export function counterTotal(state: CounterState | undefined): number {
  if (!state) return 0;
  let total = state.b ?? 0;
  for (const cell of Object.values(state.c)) total += cell[0];
  return total;
}

/** 這筆紀錄的刪除時間（各裝置刪除記號裡最新的）；沒有記號時回傳 null */
export function effectiveDeletion(marks: DeletionMarks | undefined): Hlc | null {
  if (!marks) return null;
  let max: Hlc | null = null;
  for (const at of Object.values(marks)) if (max === null || at > max) max = at;
  return max;
}

// ---------------------------------------------------------------------------
// 裝置代號、資料組代號
// ---------------------------------------------------------------------------

const DEVICE_ID_RE = /^[0-9a-f]{12}$/;
const DATA_SET_ID_RE = /^[0-9a-f]{16}$/;

export const isDeviceId = (value: unknown): value is DeviceId => typeof value === 'string' && DEVICE_ID_RE.test(value);
export const isDataSetId = (value: unknown): value is DataSetId => typeof value === 'string' && DATA_SET_ID_RE.test(value);

function randomHex(bytes: number): string {
  const buf = globalThis.crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 新的裝置代號（12 個十六進位字元，48 位元亂數） */
export const newDeviceId = (): DeviceId => randomHex(6);

/** 新的資料組代號（16 個十六進位字元，64 位元亂數） */
export const newDataSetId = (): DataSetId => randomHex(8);
