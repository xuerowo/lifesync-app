// 同步核心：同步後要給用戶看的提示（型別），以及找出這些情況的純函式。
// 設計見手機同步設計第 2、5 節、第 1 階段計畫修訂 A3、A8、A14。
// 每種提示都有固定的 kind，畫面照 kind 決定說法；這裡只判斷「有沒有、是哪幾筆」，不寫文字。
// 純 TypeScript，手機和電腦共用。

import { localDateFromUtcIso } from '../domain/dates.ts';
import { MAX_GOALS_PER_INDICATOR } from '../shared/defaultData.ts';
import { SYNC_FORMAT_VERSION } from './format.ts';
import { hlcDevice, isAbsurdlyFuture } from './hlc.ts';
import type { Hlc } from './hlc.ts';
import type { DataSetId, DeviceId, RecordKey, SyncMetaShared } from './model.ts';
import { GOAL_KEYS } from './schema.ts';

/**
 * 同步後要給用戶看的提示。
 * 兩台都刪了同一筆（同一個撤銷完成、刪除任務各做一次，券扣兩次）不提示（A8，用戶 2026-11-24 決定），
 * 刪除記號仍分裝置記，以後要加不必改格式。
 */
export type SyncNotice =
  /** 另一台刪了這筆，但這台（或第三台）之後還有新的變動（例如新的完成紀錄），所以先留著（fixups.ts） */
  | { kind: 'keptAfterRemoteDelete'; record: RecordKey; title?: string; deletedBy: DeviceId[]; children: RecordKey[] }
  /** 同一個任務有來自不同裝置、不該同時存在的完成紀錄；date 是每日、每週任務重複的那一天（本地日期） */
  | { kind: 'duplicateCompletion'; task: RecordKey; records: RecordKey[]; date?: string }
  /** 兩台各加了目標，某個維度超過 3 個（不刪任何一個） */
  | { kind: 'goalsOverLimit'; indicatorId: string; count: number }
  /** 本機時間和雲端伺服器的時間差太多（A3：只提醒，不修正時鐘）；offsetMs＝伺服器時間 − 本機時間 */
  | { kind: 'clockSkew'; offsetMs: number }
  /** 某台裝置的雲端檔時鐘超前一年以上，整個檔案沒有合併（A3） */
  | { kind: 'absurdClockFile'; file: string; deviceId: DeviceId; clock: Hlc }
  /** 解不開的雲端檔（主密碼不對、上傳到一半、損壞），這次跳過；code 是 cloudFile.ts 的錯誤碼 */
  | { kind: 'undecryptableFile'; file: string; code: string }
  /** 比這個版本新的格式寫的雲端檔，跳過；要更新程式 */
  | { kind: 'formatTooNewFile'; file: string; formatVersion: number }
  /** 雲端上有另一組資料（dataSetId 不同），沒有合併，要用戶選 */
  | { kind: 'differentDataSet'; file: string; dataSetId: DataSetId }
  /** 偵測到資料檔被複製或退回舊版，這台換了新的裝置代號 */
  | { kind: 'regressionRotated'; oldDeviceId: DeviceId; newDeviceId: DeviceId; reason: string }
  /** 雲端上某台裝置的檔超過下載上限（engine.ts 的 MAX_DEVICE_FILE_BYTES），這次跳過；size 是清單上的大小（不知道時 null） */
  | { kind: 'fileTooLarge'; file: string; size: number | null; limit: number }
  /** 這台上傳的檔已經很大（超過 LARGE_UPLOAD_WARN_BYTES），再大下去其他裝置會讀不到 */
  | { kind: 'uploadLarge'; size: number; limit: number };

export type SyncNoticeKind = SyncNotice['kind'];

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

// ---------------------------------------------------------------------------
// 目標超過上限
// ---------------------------------------------------------------------------

/** 每個維度的目標超過 MAX_GOALS_PER_INDICATOR 個時各一則提示（照 GOAL_KEYS 的順序） */
export function detectGoalsOverLimit(content: Readonly<Record<string, unknown>>): SyncNotice[] {
  const goals = content.goals;
  if (!isPlainObject(goals)) return [];
  const out: SyncNotice[] = [];
  for (const key of GOAL_KEYS) {
    const list = goals[key];
    if (Array.isArray(list) && list.length > MAX_GOALS_PER_INDICATOR) out.push({ kind: 'goalsOverLimit', indicatorId: key, count: list.length });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 重複完成（A14）
// ---------------------------------------------------------------------------

/** 有裝置代號和退役代號的東西（雲端檔、這台的同步資訊） */
export interface DeviceLineage {
  deviceId: DeviceId;
  retired?: readonly DeviceId[];
}

/**
 * 「同一個來源」的判斷：同一台裝置換過代號（A4 rotation），新舊代號算同一個來源（A14）。
 * 回傳一個函式：裝置代號 → 來源代號（同一組裡最小的代號）；沒見過的代號就是它自己。
 */
export function originResolver(lineages: readonly DeviceLineage[]): (deviceId: DeviceId) => DeviceId {
  const parent = new Map<DeviceId, DeviceId>();
  const find = (x: DeviceId): DeviceId => {
    let root = x;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root) as DeviceId;
    // 路徑壓縮
    let cur = x;
    while (cur !== root) {
      const next = parent.get(cur) as DeviceId;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a: DeviceId, b: DeviceId) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent.set(rb, ra);
    else parent.set(ra, rb);
  };
  for (const { deviceId, retired } of lineages) {
    if (!parent.has(deviceId)) parent.set(deviceId, deviceId);
    for (const r of retired ?? []) {
      if (!parent.has(r)) parent.set(r, r);
      union(deviceId, r);
    }
  }
  return (deviceId) => (parent.has(deviceId) ? find(deviceId) : deviceId);
}

const REPEATING = ['daily', 'weekly'];

export interface DuplicateOptions {
  /** 時區差（分鐘，正負號同 Date#getTimezoneOffset）；不給就用這台的時區。只給測試用 */
  offsetMinutes?: number;
}

/**
 * 找出不該同時存在、又來自不同裝置的完成紀錄（手機同步設計第 5 節、A14）：
 * - 一次性任務：同一個任務有兩筆以上
 * - 每日、每週任務：同一天（本地日期）有兩筆以上
 * - 隨時挑戰：本來就不限次數，不算
 * 紀錄的來源＝建立它的裝置（created 的 HLC；轉換前就有的紀錄沒有 created，算轉換那台，也就是 floor 的裝置），
 * 再用 originOf 把同一台換過的代號算成同一個來源。同一個來源的不算（手動補登可以同一天有兩筆）。
 * 任務類型看任務本身；任務已經不在了就看紀錄記的類型。
 */
export function detectDuplicateCompletions(
  content: Readonly<Record<string, unknown>>,
  meta: Pick<SyncMetaShared, 'created' | 'floor'>,
  originOf: (deviceId: DeviceId) => DeviceId,
  options: DuplicateOptions = {},
): SyncNotice[] {
  const typeOfTask = new Map<string, unknown>();
  for (const top of ['subTasks', 'archivedSubTasks']) {
    const list = content[top];
    if (!Array.isArray(list)) continue;
    for (const t of list) if (isPlainObject(t) && typeof t.id === 'string' && !typeOfTask.has(t.id)) typeOfTask.set(t.id, t.type);
  }
  const byTask = new Map<string, { key: RecordKey; record: Record<string, unknown> }[]>();
  const history = content.taskHistory;
  if (Array.isArray(history)) {
    for (const h of history) {
      if (!isPlainObject(h) || typeof h.id !== 'string' || typeof h.taskId !== 'string' || h.taskId === '') continue;
      let group = byTask.get(h.taskId);
      if (!group) byTask.set(h.taskId, (group = []));
      group.push({ key: `taskHistory:${h.id}`, record: h });
    }
  }
  const originOfRecord = (key: RecordKey): DeviceId => {
    const at = hasOwn(meta.created, key) ? meta.created[key] : meta.floor;
    return originOf(hlcDevice(at));
  };
  const out: SyncNotice[] = [];
  for (const taskId of [...byTask.keys()].sort()) {
    const group = byTask.get(taskId) as { key: RecordKey; record: Record<string, unknown> }[];
    if (group.length < 2) continue;
    const type = typeOfTask.has(taskId) ? typeOfTask.get(taskId) : group[0].record.type;
    if (type === 'infinite') continue;
    const clusters = new Map<string, RecordKey[]>();
    if (REPEATING.includes(type as string)) {
      for (const { key, record } of group) {
        const time = typeof record.completedAt === 'string' && record.completedAt ? record.completedAt : record.createdAt;
        const date = localDateFromUtcIso(time, options.offsetMinutes);
        if (date === null) continue;
        let keys = clusters.get(date);
        if (!keys) clusters.set(date, (keys = []));
        keys.push(key);
      }
    } else {
      clusters.set('', group.map((g) => g.key));
    }
    for (const date of [...clusters.keys()].sort()) {
      const keys = (clusters.get(date) as RecordKey[]).sort();
      if (keys.length < 2 || new Set(keys.map(originOfRecord)).size < 2) continue;
      const notice: SyncNotice = { kind: 'duplicateCompletion', task: `task:${taskId}`, records: keys };
      if (date !== '') notice.date = date;
      out.push(notice);
    }
  }
  return out;
}

/**
 * 一筆紀錄是哪一台建立的（給「重複完成」的清單顯示）：'this'＝這台（含這台換掉的舊代號，A14），'other'＝別台。
 * 判斷方式和 detectDuplicateCompletions 相同：看 created 的 HLC，沒有就算轉換那台（floor 的裝置）。
 * 時間格式壞了、看不出來時回傳 null。
 */
export function recordCreatedBy(
  meta: Pick<SyncMetaShared, 'created' | 'floor' | 'deviceId' | 'retired'>,
  key: RecordKey,
): 'this' | 'other' | null {
  let device: DeviceId;
  try {
    device = hlcDevice(hasOwn(meta.created, key) ? meta.created[key] : meta.floor);
  } catch {
    return null;
  }
  return device === meta.deviceId || (meta.retired ?? []).includes(device) ? 'this' : 'other';
}

// ---------------------------------------------------------------------------
// 雲端檔、時鐘、換代號
// ---------------------------------------------------------------------------

/** 時間差超過這麼多就提醒（5 分鐘，A3） */
export const CLOCK_SKEW_LIMIT_MS = 5 * 60 * 1000;

/**
 * 本機時間和伺服器時間（回應的 Date 標頭）差太多時回傳提示，否則 null。只提醒，不修正時鐘（A3）。
 * Date 標頭只到秒，所以差距算法不扣這一秒以內的誤差，交給上限的寬度吸收。
 */
export function detectClockSkew(localNowMs: number, serverNowMs: number, limitMs: number = CLOCK_SKEW_LIMIT_MS): SyncNotice | null {
  if (!Number.isFinite(localNowMs) || !Number.isFinite(serverNowMs)) return null;
  const offsetMs = serverNowMs - localNowMs;
  return Math.abs(offsetMs) > limitMs ? { kind: 'clockSkew', offsetMs } : null;
}

/** 雲端檔的時鐘超前本機一年以上（或不是 HLC）時回傳提示：這個檔案整個不合併（A3） */
export function detectAbsurdClock(file: string, meta: Pick<SyncMetaShared, 'deviceId' | 'clock'>, localNowMs: number): SyncNotice | null {
  return isAbsurdlyFuture(meta.clock, localNowMs) ? { kind: 'absurdClockFile', file, deviceId: meta.deviceId, clock: meta.clock } : null;
}

/** 雲端檔的格式版本比這版程式新時回傳提示：跳過這個檔案，要更新程式 */
export function detectFormatTooNew(file: string, formatVersion: number): SyncNotice | null {
  return formatVersion > SYNC_FORMAT_VERSION ? { kind: 'formatTooNewFile', file, formatVersion } : null;
}

/** 雲端檔屬於另一組資料時回傳提示：不合併，要用戶選 */
export function detectDifferentDataSet(file: string, fileDataSetId: DataSetId, localDataSetId: DataSetId): SyncNotice | null {
  return fileDataSetId !== localDataSetId ? { kind: 'differentDataSet', file, dataSetId: fileDataSetId } : null;
}

/** 解不開的雲端檔（code 是 cloudFile.ts 的錯誤碼，或其他錯誤的 code） */
export function undecryptableFileNotice(file: string, code: string): SyncNotice {
  return { kind: 'undecryptableFile', file, code };
}

/** 開檔時換了裝置代號（session.ts 的 Rotation） */
export function regressionRotatedNotice(rotation: { reason: string; oldDeviceId: DeviceId; newDeviceId: DeviceId }): SyncNotice {
  return { kind: 'regressionRotated', oldDeviceId: rotation.oldDeviceId, newDeviceId: rotation.newDeviceId, reason: rotation.reason };
}
