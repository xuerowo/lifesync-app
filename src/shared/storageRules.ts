// 資料檔、每日備份、快照的純規則（不碰檔案）：電腦版 electron/storage.ts 和手機版 src/platform/phoneStorage.ts 共用，
// 兩邊的檔名、排序、保留份數、挑哪一份備份還原、錯誤訊息才會一模一樣。
// 兩邊實際的行為由 tests/storageContract.test.ts 跑同一套案例檢查。
//
// 這個檔案只能是純 TypeScript：不可 import Node、Electron、瀏覽器或 Capacitor 的模組
// （電腦版主程序、server.ts 和 Android App 都會用到）。

import { readSyncFormat } from '../sync/format.ts';
import type { SaveResult } from '../types/electronApi.ts';

export const DATA_FILE_NAME = 'lifesync-data.json';
export const BACKUP_DIR_NAME = 'backups';

/** 寫入成功（失敗時丟錯，由呼叫端轉成 SaveResult 的失敗格式） */
export type WriteResult = Extract<SaveResult, { success: true }>;

/** 讀檔結果的狀態；error 時禁止存檔 */
export type StorageLoadStatus = 'ok' | 'new' | 'error';

export const DAILY_BACKUP_RE = /^lifesync-data-\d{4}-\d{2}-\d{2}\.json$/;
export const SNAPSHOT_RE = /^snapshot-\d{8}-\d{6}(-[A-Za-z0-9_-]+)?\.json$/;
// 從檔名取出時間（daily：日期；snapshot：日期-時間）與同一秒內的序號（-2、-3…，沒有就是 1）
const DAILY_KEY_RE = /^lifesync-data-(\d{4}-\d{2}-\d{2})\.json$/;
const SNAPSHOT_KEY_RE = /^snapshot-(\d{8}-\d{6})(?:-[A-Za-z0-9_-]*?)?(?:-(\d+))?\.json$/;

/** 是不是程式自己建立的備份檔（每日備份或快照）；偵測「有沒有備份」和還原時都用這個判斷 */
export const isBackupFileName = (name: string): boolean => DAILY_BACKUP_RE.test(name) || SNAPSHOT_RE.test(name);

/**
 * 備份檔的排序依據：先比時間，同一秒內再比序號（沒有序號的是第 1 份）。
 * 不能直接比字串：「-2.json」的「-」排在「.json」的「.」前面，第 2 份會被當成比第 1 份舊。
 */
const backupSortKey = (name: string): { time: string; seq: number } => {
  const daily = DAILY_KEY_RE.exec(name);
  if (daily) return { time: daily[1], seq: 1 };
  const snap = SNAPSHOT_KEY_RE.exec(name);
  if (snap) return { time: snap[1], seq: snap[2] ? Number(snap[2]) : 1 };
  return { time: '', seq: 0 };
};

/** 舊的在前 */
export const compareBackupNames = (a: string, b: string): number => {
  const ka = backupSortKey(a);
  const kb = backupSortKey(b);
  if (ka.time !== kb.time) return ka.time < kb.time ? -1 : 1;
  if (ka.seq !== kb.seq) return ka.seq - kb.seq;
  return a < b ? -1 : a > b ? 1 : 0;
};

/** 資料夾裡符合某種備份檔名（DAILY_BACKUP_RE 或 SNAPSHOT_RE）的檔案，舊的在前 */
export const selectBackupNames = (names: readonly string[], re: RegExp): string[] =>
  names.filter((name) => re.test(name)).sort(compareBackupNames);

/**
 * 「啟用新同步」前拍的快照（原因 before-enable-new-sync，src/domain/overwriteGuard.ts 的 SNAPSHOT_REASONS.enableNewSync）。
 * 關閉新同步後想整個回到啟用前，要用這份（第 6 階段 F10 ①），所以不跟著「最多保留 N 份」輪替掉。
 */
export const ENABLE_NEW_SYNC_SNAPSHOT_RE = /^snapshot-\d{8}-\d{6}-before-enable-new-sync(?:-\d+)?\.json$/;
/** 最新的幾份 before-enable-new-sync 快照不輪替（開→關→開會多拍一份；留最新兩份＝最近兩次啟用前的樣子） */
export const PROTECTED_ENABLE_SNAPSHOTS = 2;

/**
 * 只保留最新 keep 份時要刪掉哪些（sortedNames 是 selectBackupNames 的結果，舊的在前）。
 * 例外：最新 PROTECTED_ENABLE_SNAPSHOTS 份 before-enable-new-sync 快照不算在 keep 裡，也永遠不刪
 * （更舊的那幾份照一般快照輪替）。每日備份的檔名不會符合，所以每日備份的行為不變。
 */
export const backupsToPrune = (sortedNames: readonly string[], keep: number): string[] => {
  const enableSnapshots = sortedNames.filter((name) => ENABLE_NEW_SYNC_SNAPSHOT_RE.test(name));
  const protectedNames = new Set(enableSnapshots.slice(Math.max(0, enableSnapshots.length - PROTECTED_ENABLE_SNAPSHOTS)));
  const rotating = sortedNames.filter((name) => !protectedNames.has(name));
  const excess = rotating.length - Math.max(0, keep);
  return excess > 0 ? rotating.slice(0, excess) : [];
};

const pad = (n: number) => String(n).padStart(2, '0');
/** 本地時間的日期，例如 2026-11-20（每日備份的檔名用） */
export const dateStamp = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** 本地時間的日期-時間，例如 20261120-093000（快照、壞檔保留的檔名用） */
export const timeStamp = (d: Date) =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

/** 那一天的每日備份檔名 */
export const dailyBackupName = (d: Date) => `lifesync-data-${dateStamp(d)}.json`;

/**
 * 快照原因寫進檔名前的整理：只留英數、底線、減號，最多 40 個字，空的就是 manual。
 * 原因結尾若是「-數字」，會和同一秒內的序號（-2、-3…）分不清，所以改成「_數字」
 */
export const sanitizeSnapshotReason = (reason: unknown): string =>
  String(reason).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40).replace(/-(\d+)$/, '_$1') || 'manual';

/** 快照檔名（不含 .json 和同一秒內的序號） */
export const snapshotBaseName = (d: Date, reason: unknown) => `snapshot-${timeStamp(d)}-${sanitizeSnapshotReason(reason)}`;

/** 讀不出來的資料檔改名保留時的檔名（不含 .json 和同一秒內的序號） */
export const corruptBaseName = (d: Date) => `lifesync-data.corrupt-${timeStamp(d)}`;

/** 同一個名稱的第 n 份：第 1 份是 <base>.json，之後是 <base>-2.json、<base>-3.json… */
export const numberedFileName = (base: string, n: number) => (n <= 1 ? `${base}.json` : `${base}-${n}.json`);

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
// 去掉可能被文字編輯器加上的 BOM
export const stripBom = (s: string) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);

/** 文字是不是一個 JSON 物件（資料檔、備份檔能不能用） */
export const parsesAsObject = (text: string): boolean => {
  try {
    return isPlainObject(JSON.parse(stripBom(text)));
  } catch {
    return false;
  }
};

// ---- 錯誤訊息 ----
// 訊息會顯示在畫面的「錯誤代碼」那一行，不要露出 error、ok 這種內部代碼

const LOAD_STATUS_TEXT: Record<StorageLoadStatus, string> = { ok: '已正常讀取', new: '新建立的資料', error: '上次讀檔失敗' };
export const loadStatusText = (status: StorageLoadStatus | null) => (status && LOAD_STATUS_TEXT[status]) || '還沒讀取';

/** SAVE_BLOCKED：上次讀檔失敗或還沒讀檔 */
export const saveBlockedMessage = (status: StorageLoadStatus | null) =>
  `資料沒有成功載入（${loadStatusText(status)}），已停止存檔以免覆蓋原檔`;

/** SNAPSHOT_BLOCKED：上次讀檔失敗、而且資料檔現在仍讀不出來 */
export const snapshotBlockedMessage = (status: StorageLoadStatus | null) =>
  `資料檔沒有成功載入（${loadStatusText(status)}），而且現在仍讀不出來，不替它拍快照，以免擠掉較舊的好快照`;

/** RESTORE_NOT_ALLOWED：資料讀得好好的（或還沒讀）時不從備份還原 */
export const restoreNotAllowedMessage = (status: StorageLoadStatus | null) =>
  `資料沒有讀檔失敗（${loadStatusText(status)}），不需要也不允許從備份還原`;

export const INVALID_DATA_MESSAGE = '要存檔的資料格式不正確';
export const INVALID_FORMAT_MESSAGE = '資料檔的內容不是預期的格式';
export const MISSING_WITH_BACKUPS_MESSAGE = '找不到資料檔，但備份資料夾中有備份檔';
export const NO_BACKUP_MESSAGE = '找不到可用的備份';

// ---- 新同步：晚到的舊存檔（A67） ----

/** _sync 裡的裝置代號和存檔號碼；沒有或格式不對時是 null */
export const saveStampOf = (sync: unknown): { deviceId: string; saveNo: number } | null => {
  if (!isPlainObject(sync)) return null;
  const { deviceId, saveNo } = sync;
  return typeof deviceId === 'string' && typeof saveNo === 'number' && Number.isSafeInteger(saveNo) ? { deviceId, saveNo } : null;
};

/**
 * 新同步：同一台裝置、存檔號碼比資料檔上目前的小，就是排在後面才到的舊存檔
 * （例如畫面重新載入、關窗前，非同步存檔已經拿到號碼但還沒送到，同步存檔就用較大的號碼先寫了）。
 * 它的內容不會比已經寫進去的新，寫了反而讓資料檔的號碼倒退、下次開檔時誤以為檔案被退回而換裝置代號，
 * 所以不寫，當作被較新的存檔取代。沒有 _sync 的資料（新同步沒開）永遠不會是 true。
 * @param next 要寫的內容的 _sync
 * @param committed 資料檔上目前的 _sync
 */
export const isStaleSave = (next: unknown, committed: unknown): boolean => {
  const a = saveStampOf(next);
  const b = saveStampOf(committed);
  return a !== null && b !== null && a.deviceId === b.deviceId && a.saveNo < b.saveNo;
};

// ---- 從自動備份還原：挑哪一份 ----

export interface RestoreCandidate {
  name: string;
  /** 修改時間（毫秒）；讀不到時是 0（排最後） */
  mtime: number;
}

/** 還原時的候選順序：新的在前；修改時間相同時依檔名排序 */
export const orderRestoreCandidates = <C extends RestoreCandidate>(candidates: readonly C[]): C[] =>
  [...candidates].sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));

/** 一份備份檔能不能用來還原 */
export interface BackupInspection {
  /** 讀得出來而且是物件 */
  parses: boolean;
  /** 帶著 _sync */
  hasSyncMeta: boolean;
}

export const UNREADABLE_BACKUP: BackupInspection = { parses: false, hasSyncMeta: false };

export const inspectBackupText = (text: string): BackupInspection => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch {
    return UNREADABLE_BACKUP;
  }
  const parses = isPlainObject(parsed);
  return { parses, hasSyncMeta: parses && readSyncFormat(parsed).present };
};

/**
 * 從排好順序的候選（orderRestoreCandidates）挑要還原的那一份：最新一份讀得出來的。
 * preferSyncMeta（只有新同步打開時才給）：有帶 _sync 的備份時，挑其中最新的一份，不挑比它新、但沒有 _sync 的
 * （轉換當天的每日備份就是轉換前的檔案；那種備份要讓兩台一起回到備份，見 src/platform/desktopSync.ts）。
 * 每份最多讀一次（inspect 的結果會記下來）。
 */
export function pickRestoreCandidate<C>(
  ordered: readonly C[],
  preferSyncMeta: boolean,
  inspect: (candidate: C) => BackupInspection,
): C | undefined {
  const seen = new Map<C, BackupInspection>();
  const look = (c: C) => {
    let result = seen.get(c);
    if (!result) {
      result = inspect(c);
      seen.set(c, result);
    }
    return result;
  };
  return (preferSyncMeta ? ordered.find((c) => look(c).parses && look(c).hasSyncMeta) : undefined) ?? ordered.find((c) => look(c).parses);
}

/** pickRestoreCandidate 的非同步版本（手機要透過外掛讀檔）；挑的規則完全相同 */
export async function pickRestoreCandidateAsync<C>(
  ordered: readonly C[],
  preferSyncMeta: boolean,
  inspect: (candidate: C) => Promise<BackupInspection>,
): Promise<C | undefined> {
  const seen = new Map<C, BackupInspection>();
  const look = async (c: C) => {
    let result = seen.get(c);
    if (!result) {
      result = await inspect(c);
      seen.set(c, result);
    }
    return result;
  };
  if (preferSyncMeta) {
    for (const c of ordered) {
      const { parses, hasSyncMeta } = await look(c);
      if (parses && hasSyncMeta) return c;
    }
  }
  for (const c of ordered) {
    if ((await look(c)).parses) return c;
  }
  return undefined;
}

/** 備份檔的修改時間，讓畫面告訴使用者「還原到什麼時候的資料」；讀不到（0）時是 null */
export const restoredFromTimeOf = (mtime: number): string | null => (mtime ? new Date(mtime).toISOString() : null);
