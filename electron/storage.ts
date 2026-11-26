// 資料檔的讀寫、備份與還原。
// 這個檔案刻意不 import electron，讓它能直接在 Node（Vitest）中測試；
// 加密/解密函式由呼叫端（electron/main.ts）注入。
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { createDefaultData, normalizeData } from '../src/shared/defaultData.ts';
import type {
  LoadFailure,
  LoadResult,
  RestoreBackupResult,
  SecretField,
} from '../src/types/electronApi.ts';
import { nodeError } from './nodeError.ts';
import { carryOverSyncMeta, FORMAT_TOO_NEW, readSyncFormat, syncMetaOf } from '../src/sync/format.ts';
import { stringifyDataFile } from '../src/sync/size.ts';
// 檔名、排序、保留份數、挑哪一份備份還原、錯誤訊息這些純規則和手機版（src/platform/phoneStorage.ts）共用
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
  isStaleSave as isStaleSaveAgainst,
  MISSING_WITH_BACKUPS_MESSAGE,
  NO_BACKUP_MESSAGE,
  numberedFileName,
  orderRestoreCandidates,
  parsesAsObject,
  pickRestoreCandidate,
  restoredFromTimeOf,
  restoreNotAllowedMessage,
  saveBlockedMessage,
  selectBackupNames,
  snapshotBaseName,
  snapshotBlockedMessage,
  SNAPSHOT_RE,
  stripBom,
  UNREADABLE_BACKUP,
} from '../src/shared/storageRules.ts';
import type { StorageLoadStatus, WriteResult } from '../src/shared/storageRules.ts';

export { BACKUP_DIR_NAME, compareBackupNames, DATA_FILE_NAME, isBackupFileName } from '../src/shared/storageRules.ts';
export type { WriteResult } from '../src/shared/storageRules.ts';

const SECRET_FIELDS: readonly SecretField[] = ['password', 'masterPassword'];
// Windows 上防毒軟體或索引服務暫時鎖住檔案時常見的錯誤碼
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const MAX_RENAME_RETRIES = 5;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const makeError = (code: string, message: string) => Object.assign(new Error(message), { code });

const existsSync = (p: string) => {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
};

/** 讀檔結果的狀態；error 時禁止存檔 */
type LoadStatus = StorageLoadStatus;

export interface StorageOptions {
  /** 資料資料夾：資料檔與 backups\ 都在這裡 */
  dataDir?: string;
  /** 把密碼加密成要寫進檔案的字串（預設不加密） */
  encrypt?: (plainText: string) => string;
  /** 把檔案裡的密碼解開；解不開時丟錯（預設不解密） */
  decrypt?: (stored: string) => string;
  /** 現在時間（測試用） */
  now?: () => Date;
  maxDailyBackups?: number;
  maxSnapshots?: number;
  /** 改名被暫時鎖住時，第 n 次重試前等 retryDelayMs × n 毫秒 */
  retryDelayMs?: number;
}

export type Storage = ReturnType<typeof createStorage>;

/** serialize 的結果：處理過密碼的物件和它的 JSON（還沒補上 _sync） */
interface Serialized {
  out: Record<string, unknown>;
  json: string;
}

/** 真正要寫進檔案的內容，和其中的 _sync（寫入成功後就是資料檔上的 _sync） */
interface PreparedWrite {
  json: string;
  sync: unknown;
}

export function createStorage({
  dataDir,
  encrypt = (s) => s,
  decrypt = (s) => s,
  now = () => new Date(),
  maxDailyBackups = 10,
  maxSnapshots = 10,
  retryDelayMs = 50,
}: StorageOptions = {}) {
  if (!dataDir) throw new Error('createStorage: 需要 dataDir');

  const dataFile = path.join(dataDir, DATA_FILE_NAME);
  const backupDir = path.join(dataDir, BACKUP_DIR_NAME);

  // 最近一次 load 的結果；只有 'ok' 或 'new' 時才允許存檔
  let lastLoadStatus: LoadStatus | null = null;
  // 讀到的資料檔格式比這版程式新（_sync.formatVersion 太大）：照常讀進來，但不允許存檔
  let formatTooNew = false;
  // 資料檔上目前的 _sync（最近一次讀檔，或最近一次成功、而且沒有被較新的存檔取代的寫入）；沒有就是 undefined。
  // 要存的內容沒有 _sync 時，寫入那一刻用它補上（見 resolveSyncMeta）
  let committedSync: unknown = undefined;
  // 解不開的加密密碼：欄位名 → 原本的加密字串（存檔時原樣寫回）
  let retained: Partial<Record<SecretField, string>> = {};
  let tmpCounter = 0;
  // 每次存檔要求都拿一個遞增編號；committedGeneration 是已經成功寫入的最新編號
  let generation = 0;
  let committedGeneration = 0;
  // 最近一次同步存檔的內容，用來補救「非同步改名進行中時發生同步存檔」的極少數情況
  let lastSyncCommit: { gen: number; prepared: PreparedWrite } | null = null;
  // 所有非同步操作依序排隊，一次只做一件
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(task: () => T | Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };

  const canSave = () => lastLoadStatus === 'ok' || lastLoadStatus === 'new';

  const assertCanSave = () => {
    if (!canSave()) {
      throw makeError('SAVE_BLOCKED', saveBlockedMessage(lastLoadStatus));
    }
    if (formatTooNew) {
      throw makeError(FORMAT_TOO_NEW, '資料檔是比較新版本的程式存的，這一版看不懂其中的同步資訊，已停止存檔以免把它弄壞');
    }
  };

  const tmpPathFor = (target: string) => `${target}.${process.pid}.${++tmpCounter}.tmp`;

  // 把要寫入的資料轉成 JSON：處理密碼加密，不修改傳入物件。
  // 回傳 JSON 和轉換後的物件；_sync 的補上要等到真正寫入的那一刻（resolveSyncMeta）才決定
  const serialize = (data: unknown): Serialized => {
    if (!isPlainObject(data)) throw makeError('INVALID_DATA', INVALID_DATA_MESSAGE);
    const out = { ...data };
    if (isPlainObject(data.cloudConfig)) {
      const cloudConfig: Record<string, unknown> = { ...data.cloudConfig };
      for (const field of SECRET_FIELDS) {
        const value = cloudConfig[field];
        if (typeof value === 'string' && value !== '') {
          cloudConfig[field] = encrypt(value);
          delete retained[field];
        } else if (retained[field]) {
          cloudConfig[field] = retained[field];
        } else {
          cloudConfig[field] = '';
        }
      }
      out.cloudConfig = cloudConfig;
    }
    // _sync 寫成一行（A34）；沒有 _sync 時和 JSON.stringify(out, null, 2) 一模一樣
    return { out, json: stringifyDataFile(out) };
  };

  // 真正寫入前才呼叫（非同步存檔在排隊輪到它時、同步存檔馬上）：
  // 要存的內容沒有 _sync、但資料檔上目前有，就原封不動帶過去（例如覆蓋前快照先存的畫面資料）。
  // 一定要在寫入那一刻才決定：排在前面、還沒寫完的存檔可能會換掉資料檔上的 _sync。
  // 沒有 _sync 可補時（現在的使用者資料都是這樣）直接用 serialize 算好的 JSON，一個字都不變。
  const resolveSyncMeta = ({ out, json }: Serialized): PreparedWrite => {
    const withSync = carryOverSyncMeta(out, committedSync);
    if (withSync === out) return { json, sync: syncMetaOf(out) };
    return { json: stringifyDataFile(withSync), sync: committedSync };
  };

  // ---- 備份相關 ----

  const listBackupFiles = (re: RegExp): string[] => {
    try {
      return selectBackupNames(fs.readdirSync(backupDir), re);
    } catch {
      return [];
    }
  };

  const prune = (re: RegExp, keep: number) => {
    for (const name of backupsToPrune(listBackupFiles(re), keep)) {
      try {
        fs.rmSync(path.join(backupDir, name), { force: true });
      } catch (e) {
        console.warn('[storage] 刪除舊備份失敗:', name, nodeError(e).message);
      }
    }
  };

  // 只算程式自己建立的備份（和還原時接受的檔名相同），使用者自己丟進去的其他 .json 不算
  const hasAnyBackup = () => {
    try {
      return fs.readdirSync(backupDir).some(isBackupFileName);
    } catch {
      return false;
    }
  };

  // 資料檔現在讀得出來、而且是物件（用在上次讀檔失敗、但檔案可能已經好了的情況）
  const dataFileParses = () => {
    try {
      return parsesAsObject(fs.readFileSync(dataFile, 'utf-8'));
    } catch {
      return false;
    }
  };

  // ---- 同步版本的底層寫入（saveSync、備份、還原共用） ----

  const renameWithRetrySync = (from: string, to: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(from, to);
        return;
      } catch (e) {
        if (!RETRYABLE_RENAME_CODES.has(nodeError(e).code ?? '') || attempt >= MAX_RENAME_RETRIES) throw e;
        sleepSync(retryDelayMs * (attempt + 1));
      }
    }
  };

  const writeFileDurableSync = (file: string, content: string) => {
    const fd = fs.openSync(file, 'w');
    try {
      fs.writeFileSync(fd, content, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };

  // 複製檔案到目標位置：先複製到暫存檔再改名，避免留下複製到一半的檔案
  const copyAtomicSync = (from: string, to: string) => {
    const tmp = tmpPathFor(to);
    try {
      fs.copyFileSync(from, tmp);
      renameWithRetrySync(tmp, to);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  };

  // 每天第一次存檔前，把原檔複製到 backups/
  const ensureDailyBackupSync = () => {
    if (!existsSync(dataFile)) return;
    const target = path.join(backupDir, dailyBackupName(now()));
    if (existsSync(target)) return;
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      copyAtomicSync(dataFile, target);
      prune(DAILY_BACKUP_RE, maxDailyBackups);
    } catch (e) {
      // 備份失敗不阻擋存檔：存下使用者的最新資料比較重要
      console.warn('[storage] 建立每日備份失敗:', nodeError(e).message);
    }
  };

  // 新同步：同一台裝置、存檔號碼比資料檔上目前的小，就是排在後面才到的舊存檔，不寫（A67，規則見 storageRules.ts）
  const isStaleSave = (sync: unknown): boolean => isStaleSaveAgainst(sync, committedSync);

  const writeAtomicSync = ({ json, sync }: PreparedWrite, gen: number): WriteResult => {
    if (committedGeneration > gen || isStaleSave(sync)) return { success: true, superseded: true };
    fs.mkdirSync(dataDir, { recursive: true });
    ensureDailyBackupSync();
    const tmp = tmpPathFor(dataFile);
    try {
      writeFileDurableSync(tmp, json);
      if (committedGeneration > gen) {
        fs.rmSync(tmp, { force: true });
        return { success: true, superseded: true };
      }
      renameWithRetrySync(tmp, dataFile);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    committedGeneration = Math.max(committedGeneration, gen);
    committedSync = sync;
    // 第一次使用的人存過檔之後，資料檔就是真的存在了：狀態從 'new' 改成 'ok'（canSave、快照、還原都把兩者同等看待；
    // 只有「清掉沒用到的圖片」不信任 'new'，這樣新用戶存過檔就不用重開 App 才能清）
    if (lastLoadStatus === 'new') lastLoadStatus = 'ok';
    return { success: true };
  };

  // ---- 非同步版本的底層寫入 ----

  const writeFileDurable = async (file: string, content: string) => {
    const handle = await fsp.open(file, 'w');
    try {
      await handle.writeFile(content, 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  };

  const writeAtomic = async (prepared: PreparedWrite, gen: number): Promise<WriteResult> => {
    if (committedGeneration > gen || isStaleSave(prepared.sync)) return { success: true, superseded: true };
    await fsp.mkdir(dataDir, { recursive: true });
    ensureDailyBackupSync();
    const tmp = tmpPathFor(dataFile);
    try {
      await writeFileDurable(tmp, prepared.json);
      for (let attempt = 0; ; attempt++) {
        // 改名前再檢查一次：期間若已有較新的寫入（例如關窗前的同步存檔）完成，就放棄這次
        if (committedGeneration > gen || isStaleSave(prepared.sync)) {
          await fsp.rm(tmp, { force: true });
          return { success: true, superseded: true };
        }
        try {
          await fsp.rename(tmp, dataFile);
          break;
        } catch (e) {
          if (!RETRYABLE_RENAME_CODES.has(nodeError(e).code ?? '') || attempt >= MAX_RENAME_RETRIES) throw e;
          await sleep(retryDelayMs * (attempt + 1));
        }
      }
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
    if (committedGeneration > gen && lastSyncCommit && lastSyncCommit.gen === committedGeneration) {
      // 改名進行中時發生了同步存檔，無法確定哪一個改名較晚完成，所以把較新的內容再寫一次
      writeAtomicSync(lastSyncCommit.prepared, lastSyncCommit.gen);
      return { success: true, superseded: true };
    }
    committedGeneration = Math.max(committedGeneration, gen);
    committedSync = prepared.sync;
    // 第一次使用的人存過檔之後，資料檔就是真的存在了：狀態從 'new' 改成 'ok'（canSave、快照、還原都把兩者同等看待；
    // 只有「清掉沒用到的圖片」不信任 'new'，這樣新用戶存過檔就不用重開 App 才能清）
    if (lastLoadStatus === 'new') lastLoadStatus = 'ok';
    return { success: true };
  };

  // ---- 讀取 ----

  const loadError = (code: string, error: string): LoadFailure => {
    lastLoadStatus = 'error';
    committedSync = undefined;
    return { status: 'error', code, error };
  };

  const doLoad = async (): Promise<LoadResult> => {
    retained = {};
    formatTooNew = false;
    let text: string;
    try {
      text = await fsp.readFile(dataFile, 'utf-8');
    } catch (caught) {
      const e = nodeError(caught);
      if (e.code === 'ENOENT') {
        if (hasAnyBackup()) {
          return loadError('MISSING_WITH_BACKUPS', MISSING_WITH_BACKUPS_MESSAGE);
        }
        lastLoadStatus = 'new';
        committedSync = undefined;
        return { status: 'new', data: createDefaultData(), secretsUnavailable: [] };
      }
      return loadError(e.code || 'READ_ERROR', e.message);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(text));
    } catch (e) {
      return loadError('PARSE_ERROR', nodeError(e).message);
    }
    if (!isPlainObject(parsed)) {
      return loadError('INVALID_FORMAT', INVALID_FORMAT_MESSAGE);
    }

    const data = normalizeData(parsed);
    const secretsUnavailable: SecretField[] = [];
    // normalizeData 會建立新的 cloudConfig 物件，可以直接修改
    for (const field of SECRET_FIELDS) {
      const value = data.cloudConfig[field];
      if (typeof value !== 'string' || value === '') continue;
      try {
        data.cloudConfig[field] = decrypt(value);
      } catch {
        retained[field] = value;
        data.cloudConfig[field] = '';
        secretsUnavailable.push(field);
      }
    }

    // 格式比這版新也照常讀進來（使用者看得到自己的資料），只是之後一律拒絕存檔
    formatTooNew = readSyncFormat(parsed).tooNew;
    committedSync = syncMetaOf(parsed);
    lastLoadStatus = 'ok';
    return { status: 'ok', data, secretsUnavailable };
  };

  // ---- 對外介面 ----

  const load = () => enqueue(doLoad);

  const save = async (data: unknown): Promise<WriteResult> => {
    assertCanSave();
    const serialized = serialize(data);
    const gen = ++generation;
    return enqueue(async () => {
      assertCanSave();
      return writeAtomic(resolveSyncMeta(serialized), gen);
    });
  };

  const saveSync = (data: unknown): WriteResult => {
    assertCanSave();
    const prepared = resolveSyncMeta(serialize(data));
    const gen = ++generation;
    const result = writeAtomicSync(prepared, gen);
    if (!result.superseded) lastSyncCommit = { gen, prepared };
    return result;
  };

  // 拍快照：把目前的資料檔複製一份到 backups\。
  // 上次讀檔失敗、而且資料檔現在還是讀不出來時拒絕（SNAPSHOT_BLOCKED）：
  // 否則每拍一次壞檔，就會把一份好的快照擠出「最多保留 N 份」的範圍。
  const snapshot = (reason: unknown = 'manual') =>
    enqueue(async (): Promise<string | null> => {
      if (!existsSync(dataFile)) return null;
      if (!canSave() && !dataFileParses()) {
        throw makeError('SNAPSHOT_BLOCKED', snapshotBlockedMessage(lastLoadStatus));
      }
      fs.mkdirSync(backupDir, { recursive: true });
      // 原因裡的特殊字元換掉；結尾的「-數字」改成「_數字」（見 sanitizeSnapshotReason）
      const base = snapshotBaseName(now(), reason);
      let target = path.join(backupDir, numberedFileName(base, 1));
      for (let i = 2; existsSync(target); i++) {
        target = path.join(backupDir, numberedFileName(base, i));
      }
      copyAtomicSync(dataFile, target);
      prune(SNAPSHOT_RE, maxSnapshots);
      return target;
    });

  // 覆蓋本機資料（雲端還原、匯入）之前使用：有傳 data 時先把它存好再拍快照，
  // 快照才會包含畫面上最新、存檔排程還沒寫進檔案的修改。
  // 存檔或快照失敗都會丟錯，呼叫端必須因此取消覆蓋。
  const snapshotCurrent = async (reason: unknown, data?: unknown): Promise<string | null> => {
    if (data !== undefined && data !== null) await save(data);
    return snapshot(reason);
  };

  // 只在上次讀檔失敗時才能用：資料檔好好的時候還原，會把一份健康的資料檔改名成 .corrupt、改用較舊的備份。
  // preferSyncMeta（只有新同步打開時才給）：有帶 _sync 的備份時，挑其中最新的一份，不挑比它新、但沒有 _sync 的
  // （轉換當天的每日備份就是轉換前的檔案；那種備份要讓兩台一起回到備份，見 src/platform/desktopSync.ts）
  const restoreLatestBackup = (options: { preferSyncMeta?: boolean } = {}) =>
    enqueue(async (): Promise<RestoreBackupResult> => {
      if (lastLoadStatus !== 'error') {
        return {
          status: 'error',
          code: 'RESTORE_NOT_ALLOWED',
          error: restoreNotAllowedMessage(lastLoadStatus),
        };
      }
      // 新的在前；修改時間相同時依檔名排序
      const candidates = orderRestoreCandidates(
        [...listBackupFiles(DAILY_BACKUP_RE), ...listBackupFiles(SNAPSHOT_RE)].map((name) => {
          const full = path.join(backupDir, name);
          let mtime = 0;
          try {
            mtime = fs.statSync(full).mtimeMs;
          } catch {
            /* 讀不到就排最後 */
          }
          return { name, full, mtime };
        }),
      );

      const inspect = ({ full }: { full: string }) => {
        try {
          return inspectBackupText(fs.readFileSync(full, 'utf-8'));
        } catch {
          return UNREADABLE_BACKUP;
        }
      };
      const usable = pickRestoreCandidate(candidates, Boolean(options.preferSyncMeta), inspect);
      if (!usable) {
        return { status: 'error', code: 'NO_BACKUP', error: NO_BACKUP_MESSAGE };
      }

      // 讓排隊中、內容較舊的存檔不會蓋掉還原後的資料
      committedGeneration = ++generation;

      // 壞掉的資料檔只改名保留，絕不刪除（之後可能還救得回裡面的內容）
      let preservedAs: string | null = null;
      if (existsSync(dataFile)) {
        const base = corruptBaseName(now());
        let corruptPath = path.join(dataDir, numberedFileName(base, 1));
        for (let i = 2; existsSync(corruptPath); i++) {
          corruptPath = path.join(dataDir, numberedFileName(base, i));
        }
        renameWithRetrySync(dataFile, corruptPath);
        preservedAs = corruptPath;
      }
      copyAtomicSync(usable.full, dataFile);
      const result = await doLoad();
      return {
        ...result,
        restoredFrom: usable.full,
        // 備份檔的修改時間，讓畫面告訴使用者「還原到什麼時候的資料」
        restoredFromTime: restoredFromTimeOf(usable.mtime),
        preservedAs,
      };
    });

  return {
    dataFile,
    backupDir,
    load,
    save,
    saveSync,
    snapshot,
    snapshotCurrent,
    restoreLatestBackup,
    /** 最近一次讀檔的狀態（還沒讀過是 null）；「清掉沒用到的圖片」只在 'ok' 時才動作 */
    getLoadStatus: (): LoadStatus | null => lastLoadStatus,
  };
}
