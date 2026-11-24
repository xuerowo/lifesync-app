// Android App 的資料檔讀寫、每日備份、快照與還原：和電腦版 electron/storage.ts 同一套規則
// （檔名、排序、保留份數、挑哪一份備份、錯誤訊息都來自 src/shared/storageRules.ts），
// 兩邊的行為由 tests/storageContract.test.ts 跑同一套案例檢查。
//
// 檔案都在 App 的私有資料夾（LifeSyncFiles 外掛的 'data'，也就是 filesDir），其他 App 讀不到：
//   lifesync-data.json                      資料檔（和第 0 階段同一個位置，預覽版的資料更新後還在）
//   backups/lifesync-data-YYYY-MM-DD.json   每日備份（每天第一次存檔前複製原檔，保留 10 份）
//   backups/snapshot-<時間>-<原因>.json      覆蓋前快照（保留 10 份）
//   lifesync-data.corrupt-<時間>.json       從備份還原時，讀不出來的資料檔改名保留在這裡（絕不刪除）
//
// 和電腦版不同的地方：
// - 只有非同步存檔（手機沒有關窗前的同步存檔），所有操作在同一個佇列裡依序做，一次只做一件。
// - 原子寫入、fsync、改名重試都在外掛裡做（android/.../files/DurableFiles.kt），這裡只呼叫一次 writeText。
// - 雲端密碼（password、masterPassword）不寫進資料檔，一律存成空字串（手機的密碼放在系統的安全儲存區）。
// - 第一次打開、沒有資料檔也沒有備份時，用 initialData 產生的資料（測試版是範例資料）並馬上存一份。
// - 第 0 階段的版本用 @capacitor/filesystem 寫 lifesync-data.json.tmp 再改名；只剩這個暫存檔時照舊救回來。
// - 外掛的錯誤碼 NO_SPACE 轉成 ENOSPC（存檔失敗的提示認得它），其他寫入錯誤是 WRITE_FAILED。
// - 讀不到備份資料夾時當成讀檔失敗（READ_ERROR），不當成「沒有備份」去建新的資料檔。
//
// 檔案操作透過 files 注入（實際是 LifeSyncFiles 外掛），測試時用記憶體裡的假外掛。

import { createDefaultData, normalizeData } from '../shared/defaultData.ts';
import { SAVE_BLOCKED } from '../domain/saveRetry.ts';
import { carryOverSyncMeta, FORMAT_TOO_NEW, readSyncFormat, syncMetaOf } from '../sync/format.ts';
import { stringifyDataFile } from '../sync/size.ts';
import {
  BACKUP_DIR_NAME,
  backupsToPrune,
  corruptBaseName,
  DAILY_BACKUP_RE,
  dailyBackupName,
  DATA_FILE_NAME,
  INVALID_DATA_MESSAGE,
  INVALID_FORMAT_MESSAGE,
  inspectBackupText,
  isBackupFileName,
  isPlainObject,
  isStaleSave,
  MISSING_WITH_BACKUPS_MESSAGE,
  NO_BACKUP_MESSAGE,
  numberedFileName,
  orderRestoreCandidates,
  parsesAsObject,
  pickRestoreCandidateAsync,
  restoredFromTimeOf,
  restoreNotAllowedMessage,
  saveBlockedMessage,
  selectBackupNames,
  snapshotBaseName,
  snapshotBlockedMessage,
  SNAPSHOT_RE,
  stripBom,
  UNREADABLE_BACKUP,
} from '../shared/storageRules.ts';
import type { StorageLoadStatus, WriteResult } from '../shared/storageRules.ts';
import type { FilesEntry, LifeSyncFilesPlugin } from './filesPlugin.ts';
import type { LifeSyncData } from '../types/data.ts';
import type { LoadFailure, LoadResult, RestoreBackupResult } from '../types/electronApi.ts';

export { DATA_FILE_NAME, BACKUP_DIR_NAME };

/** 第 0 階段寫資料檔時用的暫存檔（先寫它再改名）；只剩它、沒有資料檔時，表示上次改名被中斷 */
export const LEGACY_TEMP_FILE_NAME = `${DATA_FILE_NAME}.tmp`;

/** 手機存檔用到的外掛功能（實際是 LifeSyncFiles；測試時換成記憶體裡的假外掛） */
export type PhoneStorageFiles = Pick<LifeSyncFilesPlugin, 'list' | 'readText' | 'writeText' | 'copy' | 'rename' | 'delete'>;

export interface PhoneStorageOptions {
  files: PhoneStorageFiles;
  /** 第一次打開、還沒有資料檔也沒有備份時用的資料（測試版是範例資料，正式版是空的） */
  initialData: () => Promise<LifeSyncData> | LifeSyncData;
  /** 現在時間（測試用） */
  now?: () => Date;
  maxDailyBackups?: number;
  maxSnapshots?: number;
}

export interface PhoneStorage {
  /** 資料檔在 'data' 裡的相對路徑 */
  readonly dataFile: string;
  /** 備份資料夾在 'data' 裡的相對路徑 */
  readonly backupDir: string;
  /** 讀取資料（不丟錯）；失敗後一律拒絕存檔，直到重新讀檔成功或從備份還原 */
  load(): Promise<LoadResult>;
  /** 存檔；失敗或被擋下時丟出帶 code 的錯誤（SAVE_BLOCKED、FORMAT_TOO_NEW、INVALID_DATA、ENOSPC、WRITE_FAILED） */
  save(data: unknown): Promise<WriteResult>;
  /** 把目前的資料檔複製一份到 backups/；回傳快照的相對路徑，沒有資料檔時是 null */
  snapshot(reason?: unknown): Promise<string | null>;
  /** 覆蓋本機資料之前用：有傳 data 時先存好再拍快照 */
  snapshotCurrent(reason: unknown, data?: unknown): Promise<string | null>;
  /** 只在上次讀檔失敗時能用：壞檔改名保留，改用最新一份讀得出來的備份 */
  restoreLatestBackup(options?: { preferSyncMeta?: boolean }): Promise<RestoreBackupResult>;
}

const ROOT = 'data' as const;
// 同一秒內改名保留的壞檔最多試這麼多個名字（照理不會用到第 2 個）
const MAX_NUMBERED_NAMES = 1000;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** 外掛 reject 時錯誤物件的 code（FilesErrorCode）；沒有就是 undefined */
const codeOf = (e: unknown): string | undefined => {
  const code = e !== null && typeof e === 'object' ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
};
const isNotFound = (e: unknown) => codeOf(e) === 'NOT_FOUND';
const makeError = (code: string, message: string) => Object.assign(new Error(message), { code });
/** 外掛的錯誤轉成存檔層的錯誤：空間不足是 ENOSPC（和電腦版、存檔失敗提示的說法一致），其他用 fallback */
const fileError = (e: unknown, fallback: string) => makeError(codeOf(e) === 'NO_SPACE' ? 'ENOSPC' : fallback, messageOf(e));

const backupPath = (name: string) => `${BACKUP_DIR_NAME}/${name}`;

/** prepareForPhone 的結果：密碼清空的物件和它的 JSON（還沒補上 _sync） */
interface Serialized {
  out: Record<string, unknown>;
  json: string;
}

/** 要寫進檔案的物件和 JSON：雲端密碼清空，_sync 寫成一行（A34），不修改傳入的物件 */
const prepareForPhone = (data: unknown): Serialized => {
  if (!isPlainObject(data)) throw makeError('INVALID_DATA', INVALID_DATA_MESSAGE);
  const out: Record<string, unknown> = { ...data };
  if (isPlainObject(data.cloudConfig)) {
    out.cloudConfig = { ...data.cloudConfig, password: '', masterPassword: '' };
  }
  return { out, json: stringifyDataFile(out) };
};

/** 要寫進檔案的 JSON：雲端密碼清空、_sync 寫成一行；沒有 _sync 時和 JSON.stringify(…, null, 2) 相同 */
export const serializeForPhone = (data: LifeSyncData): string => prepareForPhone(data).json;

export function createPhoneStorage({
  files,
  initialData,
  now = () => new Date(),
  maxDailyBackups = 10,
  maxSnapshots = 10,
}: PhoneStorageOptions): PhoneStorage {
  // 最近一次讀檔的結果；只有 ok、new 時才允許存檔
  let status: StorageLoadStatus | null = null;
  // 讀到的資料檔格式比這版新：照常讀進來，但不允許存檔
  let formatTooNew = false;
  // 資料檔上目前的 _sync（最近一次讀檔，或最近一次成功、沒有被取代的寫入）；沒有就是 undefined
  let committedSync: unknown = undefined;
  // 每次存檔要求都拿一個遞增編號；committedGeneration 是已經寫入的最新編號。
  // 從備份還原時跳號，排在還原前、內容較舊的存檔就不會蓋掉還原後的資料
  let generation = 0;
  let committedGeneration = 0;
  // 今天的每日備份已經確定有了（省得每次存檔都去列備份資料夾）
  let dailyBackupDoneFor: string | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };

  const canSave = () => status === 'ok' || status === 'new';

  const assertCanSave = () => {
    if (!canSave()) throw makeError(SAVE_BLOCKED, saveBlockedMessage(status));
    if (formatTooNew) {
      throw makeError(FORMAT_TOO_NEW, '資料檔是比較新版本的 App 存的，這一版看不懂其中的同步資訊，已停止存檔以免把它弄壞');
    }
  };

  // 真正寫入前才決定要不要補上資料檔上的 _sync（排在前面的存檔可能剛換掉它）；
  // 沒有 _sync 可補時直接用算好的 JSON，一個字都不變
  const resolveSyncMeta = ({ out, json }: Serialized): { json: string; sync: unknown } => {
    const withSync = carryOverSyncMeta(out, committedSync);
    if (withSync === out) return { json, sync: syncMetaOf(out) };
    return { json: stringifyDataFile(withSync), sync: committedSync };
  };

  // ---- 備份資料夾 ----

  /** 備份資料夾裡的檔案；資料夾不存在時是 []，讀不到時丟錯 */
  const listBackups = async (): Promise<FilesEntry[]> => (await files.list({ root: ROOT, dir: BACKUP_DIR_NAME })).entries;

  const prune = async (names: readonly string[], re: RegExp, keep: number) => {
    for (const name of backupsToPrune(selectBackupNames(names, re), keep)) {
      try {
        await files.delete({ root: ROOT, path: backupPath(name) });
      } catch (e) {
        console.warn('[phoneStorage] 刪除舊備份失敗:', name, messageOf(e));
      }
    }
  };

  // 每天第一次存檔前，把原檔複製到 backups/。失敗不阻擋存檔：存下使用者的最新資料比較重要
  const ensureDailyBackup = async () => {
    const name = dailyBackupName(now());
    if (dailyBackupDoneFor === name) return;
    try {
      const names = (await listBackups()).map((e) => e.name);
      if (!names.includes(name)) {
        try {
          await files.copy({ root: ROOT, from: DATA_FILE_NAME, to: backupPath(name) });
        } catch (e) {
          // 還沒有資料檔（第一次存檔），沒有東西可以備份；之後的存檔會再檢查
          if (isNotFound(e)) return;
          throw e;
        }
        await prune([...names, name], DAILY_BACKUP_RE, maxDailyBackups);
      }
      dailyBackupDoneFor = name;
    } catch (e) {
      console.warn('[phoneStorage] 建立每日備份失敗:', messageOf(e));
    }
  };

  /**
   * 把檔案改名成 <base>.json（同一秒內已經有了就 <base>-2.json…），絕不蓋掉已有的檔案。
   * 回傳新的相對路徑；來源不存在時回傳 null
   */
  const renameAside = async (from: string, base: string): Promise<string | null> => {
    for (let n = 1; n <= MAX_NUMBERED_NAMES; n++) {
      const to = numberedFileName(base, n);
      try {
        await files.rename({ root: ROOT, from, to });
        return to;
      } catch (e) {
        if (isNotFound(e)) return null;
        if (codeOf(e) !== 'ALREADY_EXISTS') throw e;
      }
    }
    throw makeError('ALREADY_EXISTS', `找不到可以改名保留的檔名：${base}`);
  };

  // ---- 讀取 ----

  const loadError = (code: string, error: string): LoadFailure => {
    status = 'error';
    committedSync = undefined;
    return { status: 'error', code, error };
  };

  /** 讀資料檔的文字；沒有資料檔時是 null */
  const readDataText = async (): Promise<string | null> => {
    try {
      return (await files.readText({ root: ROOT, path: DATA_FILE_NAME })).text;
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  };

  /**
   * 沒有資料檔時，看看有沒有第 0 階段留下的暫存檔（上次存檔在「改名」那一步被中斷）。
   * 完整寫好的（讀得出來）改回正式檔名並回傳它的文字；讀不出來就改名保留（不刪），回傳 null（當成沒有資料）。
   */
  const recoverLegacyTemp = async (): Promise<string | LoadFailure | null> => {
    let text: string;
    try {
      text = (await files.readText({ root: ROOT, path: LEGACY_TEMP_FILE_NAME })).text;
    } catch (e) {
      if (isNotFound(e)) return null;
      return loadError('READ_ERROR', `找到上次沒存完的資料，但讀不出來：${messageOf(e)}`);
    }
    if (parsesAsObject(text)) {
      try {
        await files.rename({ root: ROOT, from: LEGACY_TEMP_FILE_NAME, to: DATA_FILE_NAME });
      } catch (e) {
        return loadError('READ_ERROR', `找到上次沒存完的資料，但無法改回正式檔名：${messageOf(e)}`);
      }
      return text;
    }
    try {
      await renameAside(LEGACY_TEMP_FILE_NAME, corruptBaseName(now()));
    } catch (e) {
      return loadError('READ_ERROR', `上次沒存完的暫存檔讀不出來，也無法改名保留：${messageOf(e)}`);
    }
    return null;
  };

  // 沒有資料檔：有備份就停下來讓使用者決定（MISSING_WITH_BACKUPS）；真的是第一次打開才用初始資料，並馬上存一份
  const loadFirstRun = async (): Promise<LoadResult> => {
    let entries: FilesEntry[];
    try {
      entries = await listBackups();
    } catch (e) {
      return loadError('READ_ERROR', `找不到資料檔，也讀不到備份資料夾：${messageOf(e)}`);
    }
    if (entries.some((e) => isBackupFileName(e.name))) {
      return loadError('MISSING_WITH_BACKUPS', MISSING_WITH_BACKUPS_MESSAGE);
    }
    let data: LifeSyncData;
    try {
      data = normalizeData(await initialData());
    } catch (e) {
      console.warn('[phoneStorage] 產生初始資料失敗，改用空白資料:', messageOf(e));
      data = createDefaultData();
    }
    status = 'new';
    committedSync = undefined;
    try {
      await files.writeText({ root: ROOT, path: DATA_FILE_NAME, text: serializeForPhone(data) });
      committedSync = syncMetaOf(data);
    } catch (e) {
      // 存不進去不影響使用：下一次修改時會再存，失敗時畫面會顯示存檔失敗的提示
      console.warn('[phoneStorage] 第一次存檔失敗:', messageOf(e));
    }
    return { status: 'new', data, secretsUnavailable: [] };
  };

  const doLoad = async (): Promise<LoadResult> => {
    formatTooNew = false;
    let text: string | null;
    try {
      text = await readDataText();
    } catch (e) {
      return loadError('READ_ERROR', messageOf(e));
    }
    if (text === null) {
      const recovered = await recoverLegacyTemp();
      if (recovered === null) return loadFirstRun();
      if (typeof recovered !== 'string') return recovered;
      text = recovered;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(text));
    } catch (e) {
      return loadError('PARSE_ERROR', messageOf(e));
    }
    if (!isPlainObject(parsed)) return loadError('INVALID_FORMAT', INVALID_FORMAT_MESSAGE);
    // 格式比這版新也照常讀進來（使用者看得到自己的資料），只是之後一律拒絕存檔
    formatTooNew = readSyncFormat(parsed).tooNew;
    committedSync = syncMetaOf(parsed);
    status = 'ok';
    return { status: 'ok', data: normalizeData(parsed), secretsUnavailable: [] };
  };

  // ---- 寫入 ----

  const writeData = async ({ json, sync }: { json: string; sync: unknown }, gen: number): Promise<WriteResult> => {
    // 還原後跳過的舊存檔、同一台裝置號碼倒退的晚到存檔（A67）：不寫，當作被取代
    if (committedGeneration > gen || isStaleSave(sync, committedSync)) return { success: true, superseded: true };
    await ensureDailyBackup();
    try {
      await files.writeText({ root: ROOT, path: DATA_FILE_NAME, text: json });
    } catch (e) {
      throw fileError(e, 'WRITE_FAILED');
    }
    committedGeneration = Math.max(committedGeneration, gen);
    committedSync = sync;
    return { success: true };
  };

  // ---- 對外介面 ----

  const save = async (data: unknown): Promise<WriteResult> => {
    assertCanSave();
    const serialized = prepareForPhone(data);
    const gen = ++generation;
    return enqueue(async () => {
      // 排隊期間可能重新讀檔失敗了
      assertCanSave();
      return writeData(resolveSyncMeta(serialized), gen);
    });
  };

  // 拍快照：把目前的資料檔複製一份到 backups/。
  // 上次讀檔失敗、而且資料檔現在還是讀不出來時拒絕（SNAPSHOT_BLOCKED）：
  // 否則每拍一次壞檔，就會把一份好的快照擠出「最多保留 N 份」的範圍。
  const snapshot = (reason: unknown = 'manual') =>
    enqueue(async (): Promise<string | null> => {
      if (!canSave()) {
        let text: string | null;
        try {
          text = await readDataText();
        } catch (e) {
          throw fileError(e, 'SNAPSHOT_FAILED');
        }
        if (text === null) return null;
        if (!parsesAsObject(text)) throw makeError('SNAPSHOT_BLOCKED', snapshotBlockedMessage(status));
      }
      let names: string[];
      try {
        names = (await listBackups()).map((e) => e.name);
      } catch (e) {
        throw fileError(e, 'SNAPSHOT_FAILED');
      }
      const base = snapshotBaseName(now(), reason);
      let n = 1;
      while (names.includes(numberedFileName(base, n))) n++;
      const name = numberedFileName(base, n);
      try {
        await files.copy({ root: ROOT, from: DATA_FILE_NAME, to: backupPath(name) });
      } catch (e) {
        if (isNotFound(e)) return null;
        throw fileError(e, 'SNAPSHOT_FAILED');
      }
      await prune([...names, name], SNAPSHOT_RE, maxSnapshots);
      return backupPath(name);
    });

  // 覆蓋本機資料（同步加入、匯入）之前使用：有傳 data 時先把它存好再拍快照，
  // 快照才會包含畫面上最新、存檔排程還沒寫進檔案的修改。存檔或快照失敗都會丟錯，呼叫端必須因此取消覆蓋。
  const snapshotCurrent = async (reason: unknown, data?: unknown): Promise<string | null> => {
    if (data !== undefined && data !== null) await save(data);
    return snapshot(reason);
  };

  // 只在上次讀檔失敗時才能用：資料檔好好的時候還原，會把一份健康的資料檔改名成 .corrupt、改用較舊的備份。
  // preferSyncMeta（新同步打開時給）：有帶 _sync 的備份時，挑其中最新的一份（規則見 storageRules.ts）。
  // 檔案操作失敗時丟出帶 code 的錯誤（和電腦版一樣，由呼叫端轉成 RESTORE_FAILED 之類的結果）
  const restoreLatestBackup = (options: { preferSyncMeta?: boolean } = {}) =>
    enqueue(async (): Promise<RestoreBackupResult> => {
      if (status !== 'error') {
        return { status: 'error', code: 'RESTORE_NOT_ALLOWED', error: restoreNotAllowedMessage(status) };
      }
      let entries: FilesEntry[];
      try {
        entries = await listBackups();
      } catch (e) {
        throw fileError(e, 'RESTORE_FAILED');
      }
      const names = entries.map((e) => e.name);
      const mtimeOf = new Map(entries.map((e) => [e.name, e.modifiedMs]));
      const candidates = orderRestoreCandidates(
        [...selectBackupNames(names, DAILY_BACKUP_RE), ...selectBackupNames(names, SNAPSHOT_RE)].map((name) => ({
          name,
          mtime: mtimeOf.get(name) || 0,
        })),
      );
      const usable = await pickRestoreCandidateAsync(candidates, Boolean(options.preferSyncMeta), async ({ name }) => {
        try {
          return inspectBackupText((await files.readText({ root: ROOT, path: backupPath(name) })).text);
        } catch {
          return UNREADABLE_BACKUP;
        }
      });
      if (!usable) return { status: 'error', code: 'NO_BACKUP', error: NO_BACKUP_MESSAGE };

      // 讓排隊中、內容較舊的存檔不會蓋掉還原後的資料
      committedGeneration = ++generation;

      // 壞掉的資料檔只改名保留，絕不刪除（之後可能還救得回裡面的內容）
      let preservedAs: string | null;
      try {
        preservedAs = await renameAside(DATA_FILE_NAME, corruptBaseName(now()));
        await files.copy({ root: ROOT, from: backupPath(usable.name), to: DATA_FILE_NAME });
      } catch (e) {
        throw fileError(e, 'RESTORE_FAILED');
      }
      const result = await doLoad();
      return {
        ...result,
        restoredFrom: backupPath(usable.name),
        restoredFromTime: restoredFromTimeOf(usable.mtime),
        preservedAs,
      };
    });

  return {
    dataFile: DATA_FILE_NAME,
    backupDir: BACKUP_DIR_NAME,
    load: () => enqueue(doLoad),
    save,
    snapshot,
    snapshotCurrent,
    restoreLatestBackup,
  };
}
