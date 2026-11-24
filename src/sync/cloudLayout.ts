// 同步核心：雲端上新同步的資料夾與檔名（手機同步設計第 7 節）。
//
//   /lifesync-sync/<deviceId>.lsync           每台裝置一個，只有那台會寫
//   /lifesync-sync/<deviceId>.lsync.tmp       上傳中的暫存檔，傳完用 MOVE 換成正式檔名
//   /lifesync-sync/<deviceId>.probe           第一次連上時試 MKCOL、PUT、MOVE… 用的探測檔
//   /lifesync-sync/versions/<deviceId>.prev-20261120-014112Z.lsync   舊版（時間是 UTC；同一秒第二份加 -2、-3…）
//
// 舊版保留規則（取代 electron/cloudVersions.ts 依份數的 selectVersionsToPrune）：每台裝置各自保留
// 最新 5 份，加上最近 14 天（UTC 日期，含今天）每天最後一份。不符合命名規則的檔案一律不碰。
// 不用 Node 的 path，手機和電腦共用。

import { isDeviceId } from './model.ts';
import type { DeviceId } from './model.ts';

/** 新同步的資料夾（WebDAV 資料夾路徑以 / 結尾） */
export const SYNC_DIR = '/lifesync-sync/';
/** 舊版的資料夾 */
export const VERSIONS_DIR = `${SYNC_DIR}versions/`;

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

/** '/lifesync-sync/<deviceId>.lsync' */
export const deviceFilePath = (deviceId: DeviceId): string => SYNC_DIR + deviceFileName(deviceId);

/** '/lifesync-sync/<deviceId>.lsync.tmp' */
export const tempFilePath = (deviceId: DeviceId): string => SYNC_DIR + deviceFileName(deviceId) + TEMP_SUFFIX;

/** '/lifesync-sync/<deviceId>.probe' */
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

/** '/lifesync-sync/versions/<舊版檔名>' */
export const versionFilePath = (name: string): string => VERSIONS_DIR + name;

/** 新同步資料夾（/lifesync-sync/）裡認得的檔名 */
export type SyncDirEntry =
  | { kind: 'device'; deviceId: DeviceId }
  | { kind: 'temp'; deviceId: DeviceId }
  | { kind: 'probe'; deviceId: DeviceId };

const SYNC_DIR_RE = /^([0-9a-f]{12})(\.lsync|\.lsync\.tmp|\.probe)$/;

/** 認得 /lifesync-sync/ 裡的檔名；不是我們的檔案時回傳 null（例如別的程式放的、大小寫不同的） */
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

/** 認得舊版檔名；不符合命名規則（或日期不存在，例如 13 月）時回傳 null */
export function parseVersionFileName(name: string): ParsedVersionFile | null {
  const m = VERSION_RE.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(2, 8).map(Number);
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
  const n = m[8] ? Number(m[8]) : 1;
  if (n === 1 && m[8]) return null; // '-1' 不是我們會產生的檔名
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
