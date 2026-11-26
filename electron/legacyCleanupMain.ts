// 清掉舊版雲端檔案（第 6 階段 S8）在主程序這一側的動作：列出雲端、決定可以刪哪些、發權杖、一個一個刪。
// 規則（哪些檔可以刪、什麼時候可以刪）在 src/shared/legacyCleanup.ts；這裡只負責連雲端和照規則做。
// main.ts 在新同步用用戶自己的雲端設定開著時接到 IPC（electron/legacyCleanupWiring.ts，WP8）；
// 這個檔案刻意不 import electron，能直接在 Node（Vitest）中測試。
//
// 安全規則（第 6 階段計畫 S8、風險 8）：
// - 連線一律用新同步的 createSyncDavClient（只准一條連線＝不跟著轉址；沙盒裡另外只准本機），每個請求建一個新的。
// - 新同步的 sync-dav 碰不到根目錄和 /gallery/（src/shared/syncDav.ts 的路徑檢查不放寬）；這裡另外有一條很窄的路，
//   每個動作只准固定的幾種路徑，送出前就擋：
//     列出（PROPFIND Depth 1）：只有 /、/gallery/、/LifeSync/gallery/、/LifeSync/sync/、/LifeSync/savepoints/
//     查一個（PROPFIND Depth 0）：可以刪的檔（isLegacyCleanupTarget）、/LifeSync/gallery/ 的正式檔
//     下載（GET，只為了讀明文檔頭）：這台的裝置檔 /LifeSync/sync/<deviceId>.lsync、/LifeSync/savepoints/ 的存檔點
//     刪除（DELETE）：只有 isLegacyCleanupTarget 的檔；結尾是 / 的寫法、雲端說是資料夾的，一律不送
// - 權杖只能用一次、10 分鐘內有效，綁定當時的路徑和大小（還有雲端網址、帳號）。
// - execute：先問主程序的確認視窗（WP8 傳進來）→ 重新列出、重新算一次計畫 → 只刪「權杖裡有、新的計畫也還有、
//   大小也沒變」的 → 每個檔刪之前再查一次（圖庫檔另外再查一次新圖庫那份的大小）→ 一次刪一個，
//   照「圖庫檔 → 舊版 → 主備份」的順序；任何一個失敗就停，所以主備份 /lifesync_backup_e2ee.dat 一定最後才刪、
//   前面出錯時一定還在。
import crypto from 'crypto';
import type { WebDAVClient } from 'webdav';
import { createSyncDavClient, guardModeFromEnv } from './guardedWebdav.ts';
import type { DavCredentials, GuardMode } from './guardedWebdav.ts';
import { DEFAULT_TIMEOUT_MS, decodedSegments, errorInfoOf, parsePropfind, readBody, send } from './syncDavHandlers.ts';
import type { ParsedItem, Prepared } from './syncDavHandlers.ts';
import { checkConnection, isLoopbackHost, parseHttpUrl } from '../src/shared/hostGuard.ts';
import {
  LEGACY_CLEANUP_TOKEN_TTL_MS,
  buildCleanupPlan,
  isLegacyCleanupTarget,
  newGalleryPathFor,
  savepointNamesToCheck,
  summarizeCleanupItems,
} from '../src/shared/legacyCleanup.ts';
import type {
  CleanupConfirmSummary,
  CleanupListEntry,
  CleanupPlan,
  CleanupPlanResult,
  CleanupResult,
  LegacyCleanupItem,
} from '../src/shared/legacyCleanup.ts';
import type { NewSyncSetting } from '../src/shared/newSyncSetting.ts';
import { LEGACY_GALLERY_DIR, normalizeSyncDavPath } from '../src/shared/syncDav.ts';
import type { SyncDavConnection, SyncDavErrorInfo, SyncDavOp } from '../src/shared/syncDav.ts';
import { isLsyncError, peekHeader } from '../src/sync/cloudFile.ts';
import { GALLERY_DIR, SAVEPOINTS_DIR, SYNC_DIR, deviceFileName, deviceFilePath, parseGalleryDirName, parseSavepointFileName } from '../src/sync/cloudLayout.ts';
import { isDataSetId, isDeviceId } from '../src/sync/model.ts';

type MaybePromise<T> = T | Promise<T>;

/** 讀明文檔頭時下載的上限：和 src/sync/engine.ts 的 MAX_DEVICE_FILE_BYTES 相同（32 MB；tests/legacyCleanup.test.ts 對照） */
export const CLEANUP_MAX_HEADER_FILE_BYTES = 32 * 1024 * 1024;
/** 找「這組資料的存檔點」最多讀幾個存檔點的檔頭（手動最多 20 個 + 自動 5 個） */
export const CLEANUP_MAX_SAVEPOINT_READS = 25;

/** execute 刪之前重新檢查、決定不刪的原因（CleanupResult 的 skipped[].reason） */
export const CLEANUP_SKIP_REASONS = {
  /** 雲端上已經沒有這個檔（之前刪過，或別人刪了） */
  alreadyGone: 'alreadyGone',
  /** 和當初的計畫不一樣了（大小變了：可能有人又用舊版上傳過） */
  changedSincePlan: 'changedSincePlan',
  /** 新的計畫不准刪了（例如新圖庫那份不見了、名稱不再安全） */
  noLongerAllowed: 'noLongerAllowed',
  /** 雲端說它是資料夾 */
  notAFile: 'notAFile',
  /** 刪之前再查一次，新圖庫裡沒有複製過去的那份 */
  newCopyMissing: 'newCopyMissing',
  /** 刪之前再查一次，新圖庫那份的大小不一樣 */
  newCopySizeMismatch: 'newCopySizeMismatch',
  /** 計畫時大小不明（或是 0），伺服器也沒給 ETag、最後修改時間：確認不了計畫之後有沒有被改過，寧可留著 */
  unverifiable: 'unverifiable',
} as const;

/** 主程序拿來清理的設定（WP8 從開關檔、身分檔、雲端設定組出來） */
export interface LegacyCleanupConfig {
  /** 用戶的雲端（網址不能帶帳號密碼） */
  connection: SyncDavConnection;
  /** 這台的裝置代號 */
  deviceId: string;
  /** 開關檔的內容（enabled、enabledAt、activation）；沒有時 null */
  setting: Pick<NewSyncSetting, 'enabled' | 'enabledAt' | 'activation'> | null;
}

export interface LegacyCleanupDeps {
  /**
   * 現在的設定；新同步沒開時回 null，plan、execute 就回 NEW_SYNC_DISABLED。
   * 讀不到（例如沒有雲端設定）時可以丟錯：錯誤有字串的 code 就回那個代號，沒有就回 CONFIG_UNAVAILABLE（訊息照錯誤的 message）
   */
  getConfig: () => MaybePromise<LegacyCleanupConfig | null>;
  /** 讀本機資料的 _sync（只用 dataSetId）；沒有 _sync 時回 null */
  readLocalSync: () => MaybePromise<{ dataSetId?: unknown } | null | undefined>;
  /** 現在的時間（毫秒），測試用 */
  now?: () => number;
  /** 建 WebDAV 用戶端（測試用）；預設 createSyncDavClient。每個請求都會叫一次 */
  clientFactory?: (url: string, credentials: DavCredentials) => WebDAVClient;
  /** 預設照 LIFESYNC_DATA_DIR 決定（沙盒只准連本機） */
  mode?: GuardMode;
  timeoutMs?: number;
}

export interface LegacyCleanup {
  /** 列出雲端、算出計畫；可以清時附一個權杖 */
  plan(): Promise<CleanupPlanResult>;
  /**
   * 照權杖刪。confirm 是主程序的確認視窗（WP8 傳進來；拿到權杖那份計畫的檔案數、總大小、每一種各幾個），
   * 回 true 才刪；回 false 或出錯＝取消，什麼都不刪。權杖不管結果如何都只能用一次（取消了要重新 plan）。
   */
  execute(token: unknown, confirm: (summary: CleanupConfirmSummary) => MaybePromise<boolean>): Promise<CleanupResult>;
}

// ── 很窄的 WebDAV 動作 ───────────────────────────────────────────────────────

/** 雲端動作失敗（代號同 sync-dav） */
export class CleanupDavError extends Error {
  readonly info: SyncDavErrorInfo;
  constructor(info: SyncDavErrorInfo) {
    super(info.message);
    this.info = info;
  }
}

export const davError = (code: SyncDavErrorInfo['code'], message: string) =>
  new CleanupDavError({ code, message, status: null, serverDate: null, serverTime: null });

/** 可以列出的資料夾（寫死，不接受別的） */
const LIST_PATHS: ReadonlySet<string> = new Set(['/', LEGACY_GALLERY_DIR, GALLERY_DIR, SYNC_DIR, SAVEPOINTS_DIR]);

/** 是不是直接在 folder 底下的一個檔名（folder 結尾有 /） */
const childNameOf = (path: string, folder: string): string | null => {
  if (!path.startsWith(folder)) return null;
  const name = path.slice(folder.length);
  return name !== '' && !name.includes('/') ? name : null;
};

/** /LifeSync/gallery/ 的正式檔（只有一層，而且過得了新同步的路徑檢查） */
function isNewGalleryFinalPath(path: string): boolean {
  const name = childNameOf(path, GALLERY_DIR);
  return name !== null && normalizeSyncDavPath(path) === path && parseGalleryDirName(name).kind === 'final';
}

/** 這個動作能不能碰這個路徑（見檔案開頭） */
function isAllowed(op: SyncDavOp, path: string, deviceId: string): boolean {
  switch (op) {
    case 'list':
      return LIST_PATHS.has(path);
    case 'stat':
      return isLegacyCleanupTarget(path) || isNewGalleryFinalPath(path);
    case 'get': {
      if (isDeviceId(deviceId) && path === deviceFilePath(deviceId)) return true;
      const name = childNameOf(path, SAVEPOINTS_DIR);
      return name !== null && normalizeSyncDavPath(path) === path && parseSavepointFileName(name) !== null;
    }
    case 'delete':
      return isLegacyCleanupTarget(path) && !path.endsWith('/');
    default:
      return false;
  }
}

const sameSegments = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((s, i) => s === b[i]);

export interface CleanupDav {
  /** 列出資料夾裡直接的項目；資料夾不存在時 null */
  list(path: string): Promise<CleanupListEntry[] | null>;
  /** 查一個項目；不存在時 null */
  stat(path: string): Promise<CleanupListEntry | null>;
  get(path: string, maxBytes: number): Promise<Uint8Array>;
  delete(path: string): Promise<void>;
}

export interface DavOptions {
  mode: GuardMode;
  timeoutMs: number;
  clientFactory: (url: string, credentials: DavCredentials) => WebDAVClient;
}

/** 哪些動作可以碰哪些路徑（送出前就擋，不符合的丟 PATH_NOT_ALLOWED） */
export type CleanupDavAllow = (op: SyncDavOp, path: string) => boolean;

/**
 * 照用戶的雲端設定建一組很窄的動作；網址不能用時丟 CleanupDavError。
 * allow 預設是清掉舊版雲端檔案的規則（isAllowed）；「清掉沒用到的圖片」（electron/unusedImagesMain.ts）傳入更窄的規則。
 */
export function createCleanupDav(connection: SyncDavConnection, deviceId: string, options: DavOptions, allow?: CleanupDavAllow): CleanupDav {
  const allowed: CleanupDavAllow = allow ?? ((op, path) => isAllowed(op, path, deviceId));
  const isAllowedHost = options.mode === 'loopback-only' ? isLoopbackHost : null;
  if (typeof connection?.url !== 'string') throw davError('INVALID_ARGUMENT', 'connection must have a url');
  try {
    checkConnection(connection.url, isAllowedHost);
  } catch (error) {
    throw new CleanupDavError({ ...errorInfoOf(error), code: 'HOST_NOT_ALLOWED' });
  }
  const base = parseHttpUrl(connection.url, { strictHost: isAllowedHost !== null });
  if (!base) throw davError('INVALID_ARGUMENT', 'url must be an absolute http(s) URL');
  if (base.username || base.password) throw davError('INVALID_ARGUMENT', 'url must not contain a username or password');
  if (base.search || base.hash) throw davError('INVALID_ARGUMENT', 'url must not contain a query or #fragment');
  const baseUrl: URL = base;
  const baseSegments = decodedSegments(base) ?? [];
  const credentials: DavCredentials = {
    username: typeof connection.username === 'string' ? connection.username : undefined,
    password: typeof connection.password === 'string' ? connection.password : undefined,
  };
  const basePath = base.pathname.replace(/\/+$/, '');
  /** 路徑 → 完整網址（和 sync-dav 的 resolveDavUrl 一樣：每段各自編碼，接在用戶填的網址後面） */
  const urlOf = (path: string) => new URL(base.origin + basePath + path.split('/').map((s) => encodeURIComponent(s)).join('/'));

  async function request(op: SyncDavOp, path: string, maxBytes = 0) {
    // 送出前先擋：只准這個動作的那幾種路徑
    if (!allowed(op, path)) throw davError('PATH_NOT_ALLOWED', `${allow ? 'Cleanup' : 'Legacy cleanup'} cannot ${op} ${path}`);
    const url = urlOf(path);
    try {
      checkConnection(url, isAllowedHost);
    } catch (error) {
      throw new CleanupDavError({ ...errorInfoOf(error), code: 'HOST_NOT_ALLOWED' });
    }
    const prepared: Prepared = {
      op,
      legacy: null,
      path,
      url,
      destinationUrl: null,
      base: baseUrl,
      credentials: { username: credentials.username, password: credentials.password },
      maxBytes,
      data: null,
      contentType: 'application/octet-stream',
      overwrite: false,
    };
    try {
      // 每個請求一個新的用戶端：只准一條連線，第二條一定是在跟著轉址，會被擋下（REDIRECT）
      const client = options.clientFactory(baseUrl.href, credentials);
      const { response, meta } = await send(client, prepared, options.timeoutMs);
      if (op === 'list' || op === 'stat') {
        const items = await parsePropfind(await response.text(), url, meta);
        return { url, items, data: null };
      }
      if (op === 'get') return { url, items: [] as ParsedItem[], data: await readBody(response, maxBytes, meta) };
      return { url, items: [] as ParsedItem[], data: null };
    } catch (error) {
      throw error instanceof CleanupDavError ? error : new CleanupDavError(errorInfoOf(error));
    }
  }

  const isNotFound = (error: unknown) => error instanceof CleanupDavError && error.info.code === 'NOT_FOUND';
  const entryOf = (item: ParsedItem, name: string): CleanupListEntry => ({
    name,
    isDir: item.isDir,
    size: item.size,
    etag: item.etag,
    lastModified: item.lastModified,
  });

  return {
    async list(path) {
      let result;
      try {
        result = await request('list', path);
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
      const folder = [...baseSegments, ...path.split('/').filter((s) => s !== '')];
      const entries: CleanupListEntry[] = [];
      for (const item of result.items) {
        if (item.segments.length !== folder.length + 1 || !sameSegments(item.segments.slice(0, folder.length), folder)) continue;
        const name = item.segments[folder.length];
        // 解碼後有斜線、反斜線的名稱不是一層的檔名，不列
        if (!name || /[/\\]/.test(name)) continue;
        entries.push(entryOf(item, name));
      }
      return entries;
    },
    async stat(path) {
      let result;
      try {
        result = await request('stat', path);
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
      const self = decodedSegments(result.url) ?? [];
      const item = result.items.find((i) => sameSegments(i.segments, self));
      if (!item) throw davError('BAD_RESPONSE', 'PROPFIND returned no entry for the requested path');
      return entryOf(item, self[self.length - 1] ?? '');
    },
    async get(path, maxBytes) {
      const result = await request('get', path, maxBytes);
      return result.data ?? new Uint8Array(0);
    },
    async delete(path) {
      await request('delete', path);
    },
  };
}

// ── 計畫 ─────────────────────────────────────────────────────────────────────

/** 下載一個 .lsync 讀明文檔頭的資料組代號；檔案不在、太大、讀不懂時 null（連不上等其他錯誤照樣丟） */
async function readDataSetId(dav: CleanupDav, path: string): Promise<string | null> {
  try {
    return peekHeader(await dav.get(path, CLEANUP_MAX_HEADER_FILE_BYTES)).dataSetId;
  } catch (error) {
    if (isLsyncError(error)) return null;
    if (error instanceof CleanupDavError && (error.info.code === 'NOT_FOUND' || error.info.code === 'TOO_LARGE')) return null;
    throw error;
  }
}

/** 列出雲端、讀檔頭和本機的資料組代號，算出計畫（token 是 null）；root 是根目錄的清單（權杖記大小不明的檔的 ETag 用） */
async function collectPlan(
  dav: CleanupDav,
  config: LegacyCleanupConfig,
  deps: Required<Pick<LegacyCleanupDeps, 'readLocalSync' | 'now'>>,
): Promise<{ plan: CleanupPlan; root: CleanupListEntry[] }> {
  const root = (await dav.list('/')) ?? [];
  const legacyGallery = await dav.list(LEGACY_GALLERY_DIR);
  const newGallery = await dav.list(GALLERY_DIR);
  const sync = await dav.list(SYNC_DIR);
  const savepoints = await dav.list(SAVEPOINTS_DIR);

  const local = await deps.readLocalSync();
  const localDataSetId = isDataSetId(local?.dataSetId) ? local.dataSetId : null;

  // 這台的裝置檔
  let deviceFileDataSetId: string | null = null;
  if (isDeviceId(config.deviceId)) {
    const name = deviceFileName(config.deviceId);
    if (sync?.some((e) => !e.isDir && e.name === name)) deviceFileDataSetId = await readDataSetId(dav, deviceFilePath(config.deviceId));
  }

  // 這組資料的存檔點：這台的新的先讀，找到一個就停
  const savepointHeaders: { name: string; dataSetId: string }[] = [];
  if (localDataSetId !== null) {
    for (const name of savepointNamesToCheck(savepoints, config.deviceId).slice(0, CLEANUP_MAX_SAVEPOINT_READS)) {
      const dataSetId = await readDataSetId(dav, SAVEPOINTS_DIR + name);
      if (dataSetId === null) continue;
      savepointHeaders.push({ name, dataSetId });
      if (dataSetId === localDataSetId) break;
    }
  }

  const setting = config.setting;
  const plan = buildCleanupPlan(
    {
      newSyncEnabled: setting?.enabled === true,
      enabledAt: setting?.enabledAt ?? null,
      activation: setting?.activation ?? null,
      deviceId: config.deviceId,
      localDataSetId,
      deviceFileDataSetId,
      savepointHeaders,
      listings: { root, legacyGallery, newGallery, sync, savepoints },
    },
    deps.now(),
  );
  return { plan, root };
}

// ── 權杖 ─────────────────────────────────────────────────────────────────────

/**
 * 根目錄的檔（舊版、主備份）計畫時列出來的樣子。計畫裡的大小是 0（伺服器沒給大小，或真的是 0）時，
 * 大小比不出有沒有被改過，刪之前改比 ETag，沒有 ETag 時比最後修改時間；兩個都沒有就不刪（CLEANUP_SKIP_REASONS.unverifiable）
 */
interface PlannedFingerprint {
  /** 清單上的大小（沒給時 null） */
  listedSize: number | null;
  etag: string | null;
  lastModified: number | null;
}

interface IssuedToken {
  token: string;
  expiresAt: number;
  /** 雲端網址 + 帳號：換了雲端設定，權杖就不算數 */
  connectionKey: string;
  /** fingerprint 只有根目錄的檔有（圖庫檔另外比對新圖庫那份的大小） */
  items: { path: string; size: number; kind: LegacyCleanupItem['kind']; fingerprint?: PlannedFingerprint }[];
}

/** 根目錄清單裡這個檔（'/<名稱>'）的樣子；找不到時 undefined */
function fingerprintOf(root: readonly CleanupListEntry[], path: string): PlannedFingerprint | undefined {
  const entry = root.find((e) => !e.isDir && `/${e.name}` === path);
  if (!entry) return undefined;
  return {
    listedSize: typeof entry.size === 'number' ? entry.size : null,
    etag: typeof entry.etag === 'string' && entry.etag !== '' ? entry.etag : null,
    lastModified: typeof entry.lastModified === 'number' && Number.isFinite(entry.lastModified) ? entry.lastModified : null,
  };
}

/**
 * 大小不明（或是 0）的檔，計畫之後有沒有被改過：先比清單上有給的大小，再比 ETag，沒有 ETag 時比最後修改時間。
 * 兩邊都沒有 ETag、也沒有最後修改時間時是 'unknown'（確認不了）
 */
function compareFingerprint(planned: PlannedFingerprint | undefined, now: CleanupListEntry): 'same' | 'changed' | 'unknown' {
  if (!planned) return 'unknown';
  if (planned.listedSize !== null && typeof now.size === 'number' && now.size !== planned.listedSize) return 'changed';
  const nowEtag = typeof now.etag === 'string' && now.etag !== '' ? now.etag : null;
  if (planned.etag !== null && nowEtag !== null) return planned.etag === nowEtag ? 'same' : 'changed';
  const nowModified = typeof now.lastModified === 'number' && Number.isFinite(now.lastModified) ? now.lastModified : null;
  if (planned.lastModified !== null && nowModified !== null) return planned.lastModified === nowModified ? 'same' : 'changed';
  return 'unknown';
}

const connectionKeyOf = (connection: SyncDavConnection) => JSON.stringify([connection?.url ?? '', connection?.username ?? '']);

const sameToken = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const failure = (code: string, error: string) => ({ ok: false as const, code, error });

/** getConfig 丟的錯 → 失敗的回傳值 */
const configFailure = (error: unknown) => {
  const e = (error ?? {}) as { code?: unknown; message?: unknown };
  return failure(typeof e.code === 'string' && e.code ? e.code : 'CONFIG_UNAVAILABLE', typeof e.message === 'string' ? e.message : String(error));
};

/** 讀設定；丟錯時回 { failed } */
async function loadConfig(deps: LegacyCleanupDeps): Promise<{ config: LegacyCleanupConfig | null } | { failed: ReturnType<typeof failure> }> {
  try {
    return { config: await deps.getConfig() };
  } catch (error) {
    return { failed: configFailure(error) };
  }
}

const BLOCKER_TEXT: Record<string, string> = {
  newSyncOff: '新同步沒開',
  tooSoon: '啟用新同步還不到 7 天',
  galleryCopyIncomplete: '舊圖庫還沒完整複製到新圖庫',
  deviceFileMissing: '雲端上找不到這台電腦的同步檔，或它屬於另一組資料',
  noSavepoint: '這組資料在雲端上還沒有存檔點',
};

// ── 主程式 ───────────────────────────────────────────────────────────────────

/** 建立清理舊雲端檔案的動作（WP8 在新同步開著時接到 IPC legacy-cleanup-plan、legacy-cleanup-execute） */
export function createLegacyCleanup(deps: LegacyCleanupDeps): LegacyCleanup {
  const now = deps.now ?? (() => Date.now());
  const mode = deps.mode ?? guardModeFromEnv();
  const options: DavOptions = {
    mode,
    timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    clientFactory: deps.clientFactory ?? ((url, credentials) => createSyncDavClient(url, credentials, mode)),
  };
  const collectDeps = { readLocalSync: deps.readLocalSync, now };
  /** 目前唯一有效的權杖（發新的計畫時換掉舊的；用過就清掉） */
  let issued: IssuedToken | null = null;
  /** plan、execute 同時只能有一個在跑 */
  let busy = false;

  const errorResult = (error: unknown) => {
    if (error instanceof CleanupDavError) return failure(error.info.code, error.info.message);
    return failure('UNKNOWN', error instanceof Error ? error.message : String(error));
  };

  async function plan(): Promise<CleanupPlanResult> {
    if (busy) return failure('BUSY', '正在清理或列出雲端檔案，請等一下再試');
    busy = true;
    try {
      issued = null;
      const loaded = await loadConfig(deps);
      if ('failed' in loaded) return loaded.failed;
      const config = loaded.config;
      if (!config) return failure('NEW_SYNC_DISABLED', '新同步沒開');
      let result: CleanupPlan;
      let root: CleanupListEntry[];
      try {
        ({ plan: result, root } = await collectPlan(createCleanupDav(config.connection, config.deviceId, options), config, collectDeps));
      } catch (error) {
        return errorResult(error);
      }
      if (result.blockers.length > 0 || result.items.length === 0) return { ok: true, plan: result };
      const token = crypto.randomBytes(32).toString('hex');
      issued = {
        token,
        expiresAt: now() + LEGACY_CLEANUP_TOKEN_TTL_MS,
        connectionKey: connectionKeyOf(config.connection),
        items: result.items.map((i) => {
          const fingerprint = i.kind === 'gallery' ? undefined : fingerprintOf(root, i.path);
          return { path: i.path, size: i.size, kind: i.kind, ...(fingerprint ? { fingerprint } : {}) };
        }),
      };
      return { ok: true, plan: { ...result, token } };
    } finally {
      busy = false;
    }
  }

  async function execute(token: unknown, confirm: (summary: CleanupConfirmSummary) => MaybePromise<boolean>): Promise<CleanupResult> {
    if (busy) return failure('BUSY', '正在清理或列出雲端檔案，請等一下再試');
    busy = true;
    try {
      // 1. 權杖：對、沒過期；用了就作廢（不管後面成功、取消或失敗）
      const current = issued;
      if (typeof token !== 'string' || current === null || !sameToken(token, current.token)) {
        return failure('TOKEN_INVALID', '這份清理計畫已經用過或不存在，請重新檢查一次');
      }
      issued = null;
      if (now() > current.expiresAt) return failure('TOKEN_EXPIRED', '這份清理計畫已經過期，請重新檢查一次');
      const loaded = await loadConfig(deps);
      if ('failed' in loaded) return loaded.failed;
      const config = loaded.config;
      if (!config) return failure('NEW_SYNC_DISABLED', '新同步沒開');
      if (connectionKeyOf(config.connection) !== current.connectionKey) {
        return failure('TOKEN_INVALID', '雲端設定改過了，請重新檢查一次');
      }

      // 2. 主程序的確認視窗：不是明確的 true 就當取消
      let confirmed = false;
      try {
        confirmed = (await confirm(summarizeCleanupItems(current.items))) === true;
      } catch {
        confirmed = false;
      }
      if (!confirmed) return { ok: true, status: 'cancelled', deleted: [], skipped: [], failed: [] };

      // 3. 重新列出、重新算一次計畫
      let dav: CleanupDav;
      let fresh: CleanupPlan;
      try {
        dav = createCleanupDav(config.connection, config.deviceId, options);
        fresh = (await collectPlan(dav, config, collectDeps)).plan;
      } catch (error) {
        return errorResult(error);
      }
      if (fresh.blockers.length > 0) {
        return failure('BLOCKED', `現在不能清：${fresh.blockers.map((b) => BLOCKER_TEXT[b] ?? b).join('、')}`);
      }

      // 4. 只刪權杖裡有、新的計畫也還有、大小沒變的；順序照新的計畫（圖庫檔 → 舊版 → 主備份）
      const deleted: string[] = [];
      const skipped: { path: string; reason: string }[] = [];
      const failed: { path: string; code: string; error: string }[] = [];
      const planned = new Map(current.items.map((i) => [i.path, i.size]));
      const fingerprints = new Map(current.items.map((i) => [i.path, i.fingerprint]));
      const freshPaths = new Set(fresh.items.map((i) => i.path));
      for (const item of current.items) {
        if (freshPaths.has(item.path)) continue;
        const stillListed = fresh.kept.some((k) => k.path === item.path || k.path === `${item.path}/`);
        skipped.push({ path: item.path, reason: stillListed ? CLEANUP_SKIP_REASONS.noLongerAllowed : CLEANUP_SKIP_REASONS.alreadyGone });
      }
      const todo: LegacyCleanupItem[] = [];
      for (const item of fresh.items) {
        if (!planned.has(item.path)) continue;
        if (planned.get(item.path) !== item.size) skipped.push({ path: item.path, reason: CLEANUP_SKIP_REASONS.changedSincePlan });
        else todo.push(item);
      }

      for (const item of todo) {
        try {
          const reason = await checkBeforeDelete(dav, item, fingerprints.get(item.path));
          if (reason) {
            skipped.push({ path: item.path, reason });
            continue;
          }
          await dav.delete(item.path);
          deleted.push(item.path);
        } catch (error) {
          if (error instanceof CleanupDavError && error.info.code === 'NOT_FOUND') {
            skipped.push({ path: item.path, reason: CLEANUP_SKIP_REASONS.alreadyGone });
            continue;
          }
          const info = error instanceof CleanupDavError ? error.info : errorInfoOf(error);
          failed.push({ path: item.path, code: info.code, error: info.message });
          // 出錯就停：後面的（最後是主備份）都不刪
          break;
        }
      }

      const gone = new Set([...deleted, ...skipped.filter((s) => s.reason === CLEANUP_SKIP_REASONS.alreadyGone).map((s) => s.path)]);
      const allGone = current.items.every((i) => gone.has(i.path));
      return { ok: true, status: failed.length === 0 && allGone ? 'done' : 'partial', deleted, skipped, failed };
    } finally {
      busy = false;
    }
  }

  return { plan, execute };
}

/**
 * 刪之前再查一次（PROPFIND Depth 0）：還在、是檔案、大小和計畫一樣；圖庫檔另外查新圖庫那份還在、大小一樣。
 * 根目錄的檔計畫時大小是 0（伺服器沒給大小、或真的是 0）時，大小比不出變化：改比計畫時記下的 ETag 或最後修改時間
 * （fingerprint），兩個都沒有就不刪（unverifiable：寧可留著，也不要刪掉一個可能被改過的檔）。
 * 可以刪時回傳 null，不刪時回傳原因；連不上等錯誤照樣丟（呼叫端會停下來）。
 */
async function checkBeforeDelete(dav: CleanupDav, item: LegacyCleanupItem, fingerprint?: PlannedFingerprint): Promise<string | null> {
  const now = await dav.stat(item.path);
  if (now === null) return CLEANUP_SKIP_REASONS.alreadyGone;
  if (now.isDir) return CLEANUP_SKIP_REASONS.notAFile;
  if (item.kind === 'gallery') {
    if (now.size !== item.size) return CLEANUP_SKIP_REASONS.changedSincePlan;
    const newPath = newGalleryPathFor(item.path);
    if (newPath === null) return CLEANUP_SKIP_REASONS.noLongerAllowed;
    const copy = await dav.stat(newPath);
    if (copy === null) return CLEANUP_SKIP_REASONS.newCopyMissing;
    if (copy.isDir || copy.size !== item.size) return CLEANUP_SKIP_REASONS.newCopySizeMismatch;
    return null;
  }
  // 舊版和主備份：大小要和計畫一樣
  if (item.size !== 0) return now.size !== item.size ? CLEANUP_SKIP_REASONS.changedSincePlan : null;
  // 計畫裡大小是 0（不明）：比 ETag 或最後修改時間
  const verdict = compareFingerprint(fingerprint, now);
  if (verdict === 'changed') return CLEANUP_SKIP_REASONS.changedSincePlan;
  if (verdict === 'unknown') return CLEANUP_SKIP_REASONS.unverifiable;
  return null;
}
