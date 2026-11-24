// 同步核心：存檔點（手機同步設計第 7 節「存檔點」、第 1 階段計畫修訂 A37）的檔案內容、
// 本機存放的介面、還原清單的排法。實際的建立、上傳、刪除、讀回在 engine.ts（要先同步、要連雲端）。
//
// 存檔點檔案 = .lsync 格式（cloudFile.ts：明文檔頭 + 加密內容），加密的內容是
//   { ...資料內容（不含 cloudConfig、rewardFolderPath 這些只屬於這台的欄位）,
//     _sync: { formatVersion, dataSetId, deviceId, saveNo: 0, clock }   ← 只有檔頭要的欄位，不含戳記
//     _savepoint: { v: 1, name, kind, createdAt, deviceId, onlyThisDevice } }
// 用戶取的名稱和種類只在加密內容裡（檔名只有時間、裝置、是不是自動的，cloudLayout.ts）。
// 讀回時只用資料內容（走第 6 節「整份還原」），_sync 和 _savepoint 都去掉。
// 純 TypeScript，手機和電腦共用。

import { decodeLsync, encodeLsync } from './cloudFile.ts';
import type { LsyncHeader } from './cloudFile.ts';
import { SYNC_FORMAT_VERSION, SYNC_META_KEY } from './format.ts';
import type { Hlc } from './hlc.ts';
import { syncContentOf } from './index.ts';
import type { CloudDoc, DataSetId, DeviceId } from './model.ts';
import { listSavepoints, parseSavepointFileName, parseVersionFileName } from './cloudLayout.ts';
import type { SavepointKind } from './cloudLayout.ts';

/** 存檔點內容裡放名稱、種類的頂層欄位 */
export const SAVEPOINT_META_KEY = '_savepoint';
/** 「還原前」自動存檔點的名稱 */
export const PRE_RESTORE_SAVEPOINT_NAME = '還原前';

type MaybePromise<T> = T | Promise<T>;

/** 存檔點的說明（在加密內容裡） */
export interface SavepointInfo {
  v: 1;
  /** 用戶取的名稱；沒取時是 null */
  name: string | null;
  kind: SavepointKind;
  /** 建立的時間（ISO，這台的時間） */
  createdAt: string;
  /** 建立的裝置 */
  deviceId: DeviceId;
  /** true：建立時沒有網路（或同步沒成功），只含這台的資料（清單上要註明） */
  onlyThisDevice: boolean;
}

export interface EncodeSavepointInput {
  /** 要存的資料（可以含只屬於這台的欄位和 _sync，都會去掉） */
  content: object;
  info: SavepointInfo;
  dataSetId: DataSetId;
  /** 這台目前的時鐘（只放進檔頭） */
  clock: Hlc;
  password: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 把資料加密成存檔點檔案 */
export function encodeSavepoint(input: EncodeSavepointInput): Promise<Uint8Array<ArrayBuffer>> {
  const content = syncContentOf(input.content);
  delete content[SAVEPOINT_META_KEY];
  const doc = {
    ...content,
    [SYNC_META_KEY]: {
      formatVersion: SYNC_FORMAT_VERSION,
      dataSetId: input.dataSetId,
      deviceId: input.info.deviceId,
      saveNo: 0,
      clock: input.clock,
    },
    [SAVEPOINT_META_KEY]: input.info,
  } as unknown as CloudDoc;
  return encodeLsync(doc, input.password);
}

/** 存檔點檔案的內容讀不懂（不是 cloudFile.ts 的錯誤時用） */
export class SavepointFormatError extends Error {
  readonly code = 'SAVEPOINT_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'SavepointFormatError';
  }
}

function parseInfo(raw: unknown): SavepointInfo {
  if (!isPlainObject(raw)) throw new SavepointFormatError('存檔點缺少 _savepoint');
  const { name, kind, createdAt, deviceId, onlyThisDevice } = raw;
  if (raw.v !== 1) throw new SavepointFormatError('存檔點的版本不認得');
  if (name !== null && typeof name !== 'string') throw new SavepointFormatError('存檔點的名稱不對');
  if (kind !== 'manual' && kind !== 'auto') throw new SavepointFormatError('存檔點的種類不對');
  if (typeof createdAt !== 'string' || typeof deviceId !== 'string') throw new SavepointFormatError('存檔點的說明不完整');
  return { v: 1, name, kind, createdAt, deviceId, onlyThisDevice: onlyThisDevice === true };
}

/**
 * 解開存檔點檔案：回傳說明和資料內容（已去掉 _sync、_savepoint）。
 * 失敗時丟 cloudFile.ts 的 LsyncError（主密碼不對、檔案壞了…）或 SavepointFormatError。
 */
export async function decodeSavepoint(
  bytes: Uint8Array,
  password: string,
): Promise<{ header: LsyncHeader; info: SavepointInfo; content: Record<string, unknown> }> {
  const { header, doc } = await decodeLsync(bytes, password);
  const info = parseInfo((doc as Record<string, unknown>)[SAVEPOINT_META_KEY]);
  const { [SYNC_META_KEY]: _meta, [SAVEPOINT_META_KEY]: _info, ...content } = doc as Record<string, unknown>;
  return { header, info, content };
}

// ── 本機存放 ─────────────────────────────────────────────────────────────────

/** 本機存的一個存檔點 */
export interface LocalSavepointEntry {
  /** 檔名（cloudLayout.ts 的存檔點檔名，也是雲端上的檔名） */
  name: string;
  /** true：還沒上傳到雲端（沒網路時建立的），下次同步成功時補傳 */
  pending: boolean;
  /**
   * true：覆蓋時要刪掉、但雲端那份當時刪不掉（例如沒網路）。本機那份已經刪了，只剩記號；
   * 清單上不顯示、不算在 20 個裡，下次同步成功時刪掉雲端那份再清掉記號。
   */
  deleting?: boolean;
}

/**
 * 本機存檔點的存放（電腦版、手機版各自實作：放在資料檔旁邊的資料夾）。只放這台建立的存檔點。
 * 寫入要是完整的（寫暫存檔再改名），讀不到時回傳 null。
 */
export interface SavepointLocalStore {
  list(): MaybePromise<LocalSavepointEntry[]>;
  read(name: string): MaybePromise<Uint8Array | null>;
  write(name: string, bytes: Uint8Array, pending: boolean): MaybePromise<void>;
  setPending(name: string, pending: boolean): MaybePromise<void>;
  /** 不存在時不算錯；「等待刪除」的記號也一起清掉 */
  delete(name: string): MaybePromise<void>;
  /** 刪掉本機那份，留下「等待刪除」記號（list 回傳 deleting: true），雲端那份等下次同步再刪 */
  markDeleting(name: string): MaybePromise<void>;
}

/** 放在記憶體裡的本機存放（測試、還沒接上檔案時用） */
export function createMemorySavepointStore(): SavepointLocalStore & { readonly files: Map<string, { bytes: Uint8Array; pending: boolean }> } {
  const files = new Map<string, { bytes: Uint8Array; pending: boolean }>();
  const deleting = new Set<string>();
  return {
    files,
    list: () => [
      ...[...files].filter(([name]) => !deleting.has(name)).map(([name, f]) => ({ name, pending: f.pending })),
      ...[...deleting].map((name) => ({ name, pending: false, deleting: true })),
    ],
    read: (name) => files.get(name)?.bytes ?? null,
    write: (name, bytes, pending) => {
      files.set(name, { bytes: bytes.slice(), pending });
    },
    setPending: (name, pending) => {
      const f = files.get(name);
      if (f) f.pending = pending;
    },
    delete: (name) => {
      files.delete(name);
      deleting.delete(name);
    },
    markDeleting: (name) => {
      files.delete(name);
      deleting.add(name);
    },
  };
}

// ── 還原清單 ─────────────────────────────────────────────────────────────────

/** 還原清單上的一個存檔點 */
export interface SavepointRestorePoint {
  type: 'savepoint';
  /** 檔名 */
  id: string;
  kind: SavepointKind;
  /** 用戶取的名稱；沒取、或還不知道（另一台的存檔點，還沒下載過）時是 null，看 nameKnown */
  name: string | null;
  /** 名稱、onlyThisDevice 是不是已經知道（另一台建立、只在雲端的，要下載解密才知道） */
  nameKnown: boolean;
  /** 建立的時間（毫秒，取自檔名，UTC） */
  time: number;
  deviceId: DeviceId;
  /** 本機有一份 */
  local: boolean;
  /** 雲端有一份（雲端連不上時，看 RestorePointList.cloudAvailable） */
  cloud: boolean;
  /** 還沒上傳 */
  pending: boolean;
  /** 建立時沒同步成功，只含那台的資料；不知道時是 null */
  onlyThisDevice: boolean | null;
  /** 解不開時的錯誤碼（例如 LSYNC_WRONG_PASSWORD） */
  unreadable?: string;
}

/** 還原清單上的一份自動舊版（/LifeSync/sync/versions/） */
export interface VersionRestorePoint {
  type: 'version';
  /** 檔名 */
  id: string;
  time: number;
  deviceId: DeviceId;
}

/** 舊的雲端備份（/lifesync_backup_e2ee.dat 等）：由第 9 部分提供，新同步的雲端程式碰不到那個路徑 */
export interface LegacyRestorePointSource {
  id: string;
  /** 顯示用的說明 */
  label: string;
  time: number | null;
  /** 讀出要還原的資料（舊格式的完整資料） */
  load(): Promise<unknown>;
}

export interface LegacyRestorePoint extends LegacyRestorePointSource {
  type: 'legacy';
  legacy: true;
}

export type RestorePoint = SavepointRestorePoint | VersionRestorePoint | LegacyRestorePoint;

/**
 * 排出還原清單：手動存檔點（新的在前）→ 自動存檔點（新的在前）→ 自動舊版（新的在前）→ 舊的雲端備份（照提供的順序）。
 * savepoints 要已經合併好本機、雲端兩邊；versionNames 是 versions/ 裡的檔名（不認得的略過）。
 */
export function orderRestorePoints(
  savepoints: readonly SavepointRestorePoint[],
  versionNames: readonly string[],
  legacy: readonly LegacyRestorePointSource[],
): RestorePoint[] {
  const order = new Map(listSavepoints(savepoints.map((s) => s.id)).map((s, i) => [s.name, i]));
  const sorted = [...savepoints].filter((s) => order.has(s.id)).sort((a, b) => (order.get(a.id) as number) - (order.get(b.id) as number));
  const versions: VersionRestorePoint[] = [...new Set(versionNames)]
    .map(parseVersionFileName)
    .filter((v) => v !== null)
    .sort((a, b) => (a.stamp !== b.stamp ? (a.stamp < b.stamp ? 1 : -1) : b.n - a.n || (a.deviceId < b.deviceId ? -1 : 1)))
    .map((v) => ({ type: 'version', id: v.name, time: v.time, deviceId: v.deviceId }));
  return [
    ...sorted.filter((s) => s.kind === 'manual'),
    ...sorted.filter((s) => s.kind === 'auto'),
    ...versions,
    ...legacy.map((l): LegacyRestorePoint => ({ ...l, type: 'legacy', legacy: true })),
  ];
}

/** 檔名 → 清單上的存檔點（名稱還不知道） */
export function savepointPointOf(name: string, where: { local: boolean; cloud: boolean; pending: boolean }): SavepointRestorePoint | null {
  const parsed = parseSavepointFileName(name);
  if (!parsed) return null;
  return {
    type: 'savepoint',
    id: name,
    kind: parsed.kind,
    name: null,
    nameKnown: false,
    time: parsed.time,
    deviceId: parsed.deviceId,
    ...where,
    onlyThisDevice: null,
  };
}
