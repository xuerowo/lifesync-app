// 同步核心：雲端上新同步的資料夾與檔名（手機同步設計第 7 節）。
// 新同步寫的東西全部放在一個最上層資料夾 /LifeSync/ 裡（2026-11-24 決定）：
//
//   /LifeSync/sync/<deviceId>.lsync           每台裝置一個，只有那台會寫
//   /LifeSync/sync/<deviceId>.lsync.tmp       上傳中的暫存檔，傳完用 MOVE 換成正式檔名
//   /LifeSync/sync/<deviceId>.probe           第一次連上時試 MKCOL、PUT、MOVE… 用的探測檔
//   /LifeSync/sync/versions/<deviceId>.prev-20261120-014112Z.lsync   自動保留的舊版（時間是 UTC；同一秒第二份加 -2、-3…）
//   /LifeSync/savepoints/20261124-153000Z-<deviceId>.lsync           手動存檔點（同一秒第二份加 -2、-3…）
//   /LifeSync/savepoints/20261124-153000Z-<deviceId>.auto.lsync      自動存檔點（還原前自動存的）
//   /LifeSync/gallery/<cloudName>.e2ee        圖庫圖片（加密過；cloudName 見 src/shared/galleryNames.ts 的 galleryCloudName）
//   /LifeSync/gallery/<cloudName>.e2ee.<deviceId>.tmp   圖片上傳中的暫存檔，傳完用 MOVE（不覆蓋）換成正式檔名
//
// 舊的 /lifesync_backup_e2ee.dat、它的舊版和 /gallery/ 不在這裡面，新同步的程式碰不到
// （src/shared/syncDav.ts 的路徑檢查只准 /LifeSync/ 底下）。
//
// 舊版保留規則（取代 electron/cloudVersions.ts 依份數的 selectVersionsToPrune）：每台裝置各自保留
// 最新 5 份，加上最近 14 天（UTC 日期，含今天）每天最後一份。不符合命名規則的檔案一律不碰。
// 存檔點：手動的最多 20 個、永遠不自動刪；自動的（還原前）全部裝置合計保留最新 5 個。
// 用戶取的存檔點名稱只存在加密的檔案內容裡，檔名不含名稱（列出時不用解密就分得出手動、自動和時間）。
// 不用 Node 的 path，手機和電腦共用。

import { galleryNameFromCloud } from '../shared/galleryNames.ts';
import { isDeviceId } from './model.ts';
import type { DeviceId } from './model.ts';

/** 新同步全部東西的最上層資料夾（WebDAV 資料夾路徑以 / 結尾） */
export const LIFESYNC_DIR = '/LifeSync/';
/** 每台裝置的同步檔、暫存檔、探測檔所在的資料夾 */
export const SYNC_DIR = `${LIFESYNC_DIR}sync/`;
/** 自動保留的舊版所在的資料夾 */
export const VERSIONS_DIR = `${SYNC_DIR}versions/`;
/** 存檔點（手動和還原前自動存的）所在的資料夾 */
export const SAVEPOINTS_DIR = `${LIFESYNC_DIR}savepoints/`;
/** 新同步的圖庫（只新增、不刪除也不覆蓋正式檔，第 5 階段計畫 D3） */
export const GALLERY_DIR = `${LIFESYNC_DIR}gallery/`;

export const LSYNC_EXT = '.lsync';
export const TEMP_SUFFIX = '.tmp';
export const PROBE_EXT = '.probe';

/** 每台裝置保留最新幾份舊版 */
export const KEEP_NEWEST_VERSIONS = 5;
/** 最近幾天（UTC 日期，含今天）每天保留最後一份 */
export const KEEP_DAILY_DAYS = 14;
/** 最新一份舊版超過這麼久，才在取代雲端檔前再存一份舊版 */
export const VERSION_MIN_INTERVAL_MS = 10 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

function assertDeviceId(deviceId: string): void {
  if (!isDeviceId(deviceId)) throw new RangeError(`裝置代號不合規則：${deviceId}`);
}

/** '<deviceId>.lsync' */
export function deviceFileName(deviceId: DeviceId): string {
  assertDeviceId(deviceId);
  return `${deviceId}${LSYNC_EXT}`;
}

/** '/LifeSync/sync/<deviceId>.lsync' */
export const deviceFilePath = (deviceId: DeviceId): string => SYNC_DIR + deviceFileName(deviceId);

/** '/LifeSync/sync/<deviceId>.lsync.tmp' */
export const tempFilePath = (deviceId: DeviceId): string => SYNC_DIR + deviceFileName(deviceId) + TEMP_SUFFIX;

/** '/LifeSync/sync/<deviceId>.probe' */
export function probeFilePath(deviceId: DeviceId): string {
  assertDeviceId(deviceId);
  return `${SYNC_DIR}${deviceId}${PROBE_EXT}`;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** 20261120-014112（UTC） */
function utcStamp(date: Date): string {
  if (!Number.isFinite(date.getTime())) throw new RangeError('時間不正確');
  return (
    `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

/**
 * 舊版的檔名：'<deviceId>.prev-20261120-014112Z.lsync'。
 * @param n 同一秒內的第幾份（1 不加尾碼）
 */
export function versionFileName(deviceId: DeviceId, date: Date, n = 1): string {
  assertDeviceId(deviceId);
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`序號不正確：${n}`);
  return `${deviceId}.prev-${utcStamp(date)}Z${n > 1 ? `-${n}` : ''}${LSYNC_EXT}`;
}

/** '/LifeSync/sync/versions/<舊版檔名>' */
export const versionFilePath = (name: string): string => VERSIONS_DIR + name;

/** 同步資料夾（/LifeSync/sync/）裡認得的檔名 */
export type SyncDirEntry =
  | { kind: 'device'; deviceId: DeviceId }
  | { kind: 'temp'; deviceId: DeviceId }
  | { kind: 'probe'; deviceId: DeviceId };

const SYNC_DIR_RE = /^([0-9a-f]{12})(\.lsync|\.lsync\.tmp|\.probe)$/;

/** 認得 /LifeSync/sync/ 裡的檔名；不是我們的檔案時回傳 null（例如別的程式放的、大小寫不同的） */
export function parseSyncDirName(name: string): SyncDirEntry | null {
  const m = SYNC_DIR_RE.exec(name);
  if (!m) return null;
  const kind = m[2] === LSYNC_EXT ? 'device' : m[2] === PROBE_EXT ? 'probe' : 'temp';
  return { kind, deviceId: m[1] };
}

/** 舊版檔名解析的結果 */
export interface ParsedVersionFile {
  name: string;
  deviceId: DeviceId;
  /** '20261120-014112'（UTC）；同一台裝置照 (stamp, n) 排序就是新舊順序 */
  stamp: string;
  /** 同一秒內的第幾份 */
  n: number;
  /** 同一個時間的毫秒數 */
  time: number;
}

const VERSION_RE = /^([0-9a-f]{12})\.prev-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})Z(?:-([1-9]\d{0,5}))?\.lsync$/;

/** 年、月、日、時、分、秒（字串）→ UTC 毫秒數；日期不存在（例如 13 月、11 月 31 日）時回傳 null */
function utcTimeOf(parts: readonly string[]): number | null {
  const [y, mo, d, h, mi, s] = parts.map(Number);
  const time = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(time);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d ||
    check.getUTCHours() !== h ||
    check.getUTCMinutes() !== mi ||
    check.getUTCSeconds() !== s
  ) {
    return null;
  }
  return time;
}

/** 檔名裡的序號（-2、-3…）；沒有時是 1，'-1' 不是我們會產生的檔名，回傳 null */
function sequenceOf(raw: string | undefined): number | null {
  if (!raw) return 1;
  const n = Number(raw);
  return n === 1 ? null : n;
}

/** 認得舊版檔名；不符合命名規則（或日期不存在，例如 13 月）時回傳 null */
export function parseVersionFileName(name: string): ParsedVersionFile | null {
  const m = VERSION_RE.exec(name);
  if (!m) return null;
  const time = utcTimeOf(m.slice(2, 8));
  const n = sequenceOf(m[8]);
  if (time === null || n === null) return null;
  return { name, deviceId: m[1], stamp: `${m[2]}${m[3]}${m[4]}-${m[5]}${m[6]}${m[7]}`, n, time };
}

/** 新的在前 */
const newestFirst = (a: ParsedVersionFile, b: ParsedVersionFile): number =>
  a.stamp !== b.stamp ? (a.stamp < b.stamp ? 1 : -1) : b.n - a.n;

const toMs = (now: number | Date): number => (typeof now === 'number' ? now : now.getTime());

/**
 * 要保留的舊版檔名（照 names 原本的順序）：每台裝置各自保留最新 5 份，
 * 加上最近 14 天（以 now 的 UTC 日期為今天，往前共 14 天）每天最後一份。
 * 不符合命名規則的檔名不在結果裡，也不會出現在 selectVersionsToPrune 的結果裡。
 */
export function selectVersionsToKeep(names: readonly string[], now: number | Date): string[] {
  const nowMs = toMs(now);
  if (!Number.isFinite(nowMs)) throw new RangeError('now 不正確');
  const today = Math.floor(nowMs / DAY_MS);
  const byDevice = new Map<string, ParsedVersionFile[]>();
  for (const name of new Set(names)) {
    const v = parseVersionFileName(name);
    if (!v) continue;
    const list = byDevice.get(v.deviceId) ?? [];
    list.push(v);
    byDevice.set(v.deviceId, list);
  }
  const keep = new Set<string>();
  for (const list of byDevice.values()) {
    list.sort(newestFirst);
    list.slice(0, KEEP_NEWEST_VERSIONS).forEach((v) => keep.add(v.name));
    const seenDays = new Set<number>();
    for (const v of list) {
      const day = Math.floor(v.time / DAY_MS);
      const age = today - day;
      if (age < 0 || age >= KEEP_DAILY_DAYS || seenDays.has(day)) continue;
      // list 是新的在前，所以每天第一個遇到的就是那天最後一份
      seenDays.add(day);
      keep.add(v.name);
    }
  }
  return names.filter((name, i) => keep.has(name) && names.indexOf(name) === i);
}

/** 要刪掉的舊版檔名（符合命名規則、但不在 selectVersionsToKeep 裡的；照 names 原本的順序） */
export function selectVersionsToPrune(names: readonly string[], now: number | Date): string[] {
  const keep = new Set(selectVersionsToKeep(names, now));
  return names.filter((name, i) => parseVersionFileName(name) !== null && !keep.has(name) && names.indexOf(name) === i);
}

/** 這台裝置最新的一份舊版；沒有時回傳 null */
export function latestVersionOf(names: readonly string[], deviceId: DeviceId): ParsedVersionFile | null {
  const own = names.map(parseVersionFileName).filter((v): v is ParsedVersionFile => v !== null && v.deviceId === deviceId);
  own.sort(newestFirst);
  return own[0] ?? null;
}

/** 這一刻要存的新舊版檔名：同一秒已經有了就加 -2、-3…，不會和 existing 撞名 */
export function nextVersionFileName(deviceId: DeviceId, date: Date, existing: readonly string[]): string {
  const taken = new Set(existing);
  for (let n = 1; ; n++) {
    const name = versionFileName(deviceId, date, n);
    if (!taken.has(name)) return name;
  }
}

// ── 存檔點（/LifeSync/savepoints/）────────────────────────────────────────────

/** 手動存檔點最多幾個（到了就要用戶先刪掉舊的；手動的永遠不自動刪） */
export const MAX_MANUAL_SAVEPOINTS = 20;
/** 自動存檔點（還原前自動存的）保留最新幾個（全部裝置合計） */
export const MAX_AUTO_SAVEPOINTS = 5;
/** 自動存檔點檔名在 .lsync 前面多的一段 */
export const AUTO_SAVEPOINT_SUFFIX = '.auto';

/** manual：用戶自己存的；auto：還原前自動存的 */
export type SavepointKind = 'manual' | 'auto';

/**
 * 存檔點的檔名：時間（UTC）在最前面，照檔名排序就是時間順序。
 * - 手動：'20261124-153000Z-<deviceId>.lsync'
 * - 自動：'20261124-153000Z-<deviceId>.auto.lsync'
 * 用戶取的名稱不放在檔名裡（只存在加密的內容裡）。
 * @param n 同一秒、同一台裝置、同一種的第幾份（1 不加尾碼，2 起是 '-<deviceId>-2.lsync'）
 */
export function savepointFileName(deviceId: DeviceId, date: Date, kind: SavepointKind, n = 1): string {
  assertDeviceId(deviceId);
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`序號不正確：${n}`);
  if (kind !== 'manual' && kind !== 'auto') throw new RangeError(`存檔點種類不正確：${String(kind)}`);
  return `${utcStamp(date)}Z-${deviceId}${n > 1 ? `-${n}` : ''}${kind === 'auto' ? AUTO_SAVEPOINT_SUFFIX : ''}${LSYNC_EXT}`;
}

/** '/LifeSync/savepoints/<存檔點檔名>' */
export const savepointFilePath = (name: string): string => SAVEPOINTS_DIR + name;

/** 存檔點檔名解析的結果 */
export interface ParsedSavepointFile {
  name: string;
  kind: SavepointKind;
  /** 存的那台裝置 */
  deviceId: DeviceId;
  /** '20261124-153000'（UTC） */
  stamp: string;
  /** 同一秒、同一台、同一種的第幾份 */
  n: number;
  /** 同一個時間的毫秒數 */
  time: number;
}

const SAVEPOINT_RE = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})Z-([0-9a-f]{12})(?:-([1-9]\d{0,5}))?(\.auto)?\.lsync$/;

/** 認得存檔點檔名；不符合命名規則（或日期不存在）時回傳 null，這種檔案存檔點的功能一律不碰 */
export function parseSavepointFileName(name: string): ParsedSavepointFile | null {
  const m = SAVEPOINT_RE.exec(name);
  if (!m) return null;
  const time = utcTimeOf(m.slice(1, 7));
  const n = sequenceOf(m[8]);
  if (time === null || n === null) return null;
  return {
    name,
    kind: m[9] ? 'auto' : 'manual',
    deviceId: m[7],
    stamp: `${m[1]}${m[2]}${m[3]}-${m[4]}${m[5]}${m[6]}`,
    n,
    time,
  };
}

/** 新的在前；同一秒時照序號、再照檔名，結果固定 */
const savepointNewestFirst = (a: ParsedSavepointFile, b: ParsedSavepointFile): number =>
  a.stamp !== b.stamp ? (a.stamp < b.stamp ? 1 : -1) : a.n !== b.n ? b.n - a.n : a.name < b.name ? 1 : a.name > b.name ? -1 : 0;

/** 認得的存檔點（新的在前，重複的只留一個）；不符合命名規則的檔名略過 */
export function listSavepoints(names: readonly string[]): ParsedSavepointFile[] {
  return [...new Set(names)]
    .map(parseSavepointFileName)
    .filter((s): s is ParsedSavepointFile => s !== null)
    .sort(savepointNewestFirst);
}

/** 還能再存幾個手動存檔點（0 表示已經 20 個，要先刪掉舊的） */
export function manualSavepointsLeft(names: readonly string[]): number {
  const manual = listSavepoints(names).filter((s) => s.kind === 'manual').length;
  return Math.max(0, MAX_MANUAL_SAVEPOINTS - manual);
}

/** 這一刻要存的存檔點檔名：同一秒、同一台、同一種已經有了就加 -2、-3…，不會和 existing 撞名 */
export function nextSavepointFileName(deviceId: DeviceId, date: Date, kind: SavepointKind, existing: readonly string[]): string {
  const taken = new Set(existing);
  for (let n = 1; ; n++) {
    const name = savepointFileName(deviceId, date, kind, n);
    if (!taken.has(name)) return name;
  }
}

/**
 * 要刪掉的自動存檔點（照 names 原本的順序）：全部裝置合計保留最新 5 個（MAX_AUTO_SAVEPOINTS），其餘的刪。
 * 手動存檔點和不符合命名規則的檔名永遠不在結果裡。
 * 每台裝置都只刪「至少有 5 個比它新」的，所以幾台裝置同時整理也不會刪到全部最新的 5 個。
 * @param alsoKeep 一定要留的檔名（例如剛存好的那個：這台電腦的時間如果慢了，它可能排不進最新 5 個）
 */
export function selectAutoSavepointsToPrune(names: readonly string[], alsoKeep: readonly string[] = []): string[] {
  const auto = listSavepoints(names).filter((s) => s.kind === 'auto');
  const prune = new Set(auto.slice(MAX_AUTO_SAVEPOINTS).map((s) => s.name));
  for (const name of alsoKeep) prune.delete(name);
  return names.filter((name, i) => prune.has(name) && names.indexOf(name) === i);
}

// ── 圖庫（/LifeSync/gallery/，第 5 階段計畫 D3）──────────────────────────

/** 圖庫正式檔（加密過）的副檔名 */
export const GALLERY_ENCRYPTED_EXT = '.e2ee';

/** cloudName 必須是 galleryCloudName 產生得出來的雲端檔名，不然丟 RangeError（路徑只會有一層、不會碰到別的檔） */
function assertGalleryCloudName(cloudName: string): void {
  if (galleryNameFromCloud(cloudName) === null) throw new RangeError(`不是圖庫的雲端檔名：${cloudName}`);
}

/** '/LifeSync/gallery/<cloudName>.e2ee'：圖庫圖片的正式檔 */
export function galleryFilePath(cloudName: string): string {
  assertGalleryCloudName(cloudName);
  return `${GALLERY_DIR}${cloudName}${GALLERY_ENCRYPTED_EXT}`;
}

/** '/LifeSync/gallery/<cloudName>.e2ee.<deviceId>.tmp'：這台上傳中的暫存檔（每台各自一個，不會互相蓋掉） */
export function galleryTempPath(cloudName: string, deviceId: DeviceId): string {
  assertGalleryCloudName(cloudName);
  assertDeviceId(deviceId);
  return `${GALLERY_DIR}${cloudName}${GALLERY_ENCRYPTED_EXT}.${deviceId}${TEMP_SUFFIX}`;
}

/**
 * 圖庫資料夾裡認得的檔名：
 * - final：正式檔 '<cloudName>.e2ee'；name 是換回來的圖庫檔名
 * - temp：上傳中的暫存檔 '<cloudName>.e2ee.<12 碼裝置代號>.tmp'
 * - ignored：其他（別的程式放的、cloudName 不是我們的寫法、裝置代號大小寫不對…），圖庫同步一律不碰
 */
export type GalleryDirEntry =
  | { kind: 'final'; cloudName: string; name: string }
  | { kind: 'temp'; cloudName: string; name: string; deviceId: DeviceId }
  | { kind: 'ignored' };

const GALLERY_TEMP_RE = /^(.+)\.e2ee\.([0-9a-f]{12})\.tmp$/;

/** 認得 /LifeSync/gallery/ 裡的檔名（見 GalleryDirEntry） */
export function parseGalleryDirName(fileName: string): GalleryDirEntry {
  const temp = GALLERY_TEMP_RE.exec(fileName);
  if (temp) {
    const name = galleryNameFromCloud(temp[1]);
    return name === null ? { kind: 'ignored' } : { kind: 'temp', cloudName: temp[1], name, deviceId: temp[2] };
  }
  if (fileName.endsWith(GALLERY_ENCRYPTED_EXT)) {
    const cloudName = fileName.slice(0, -GALLERY_ENCRYPTED_EXT.length);
    const name = galleryNameFromCloud(cloudName);
    return name === null ? { kind: 'ignored' } : { kind: 'final', cloudName, name };
  }
  return { kind: 'ignored' };
}