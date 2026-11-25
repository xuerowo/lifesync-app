// 新同步的 WebDAV 動作：主程序（electron/syncDavHandlers.ts）和畫面（src/platform/electronSyncTransport.ts）共用的
// 路徑規則、錯誤代號和 IPC 格式。不 import 任何 Node 或瀏覽器專用的東西。
//
// 新同步只准碰雲端的 /LifeSync/ 資料夾（手機同步設計第 7 節、第 1 階段計畫修訂 A10）：
// 舊的 /lifesync_backup_e2ee.dat、它的舊版和 /gallery/ 一律不碰，路徑不在 /LifeSync/ 底下的請求送出前就擋掉。
// 資料夾的分工見 src/sync/cloudLayout.ts：/LifeSync/sync/（含 versions/）、/LifeSync/savepoints/、/LifeSync/gallery/。

/** 新同步的雲端資料夾（相對於用戶填的 WebDAV 網址） */
export const SYNC_DAV_ROOT = '/LifeSync/';
const ROOT_SEGMENT = 'LifeSync';
const MAX_PATH_LENGTH = 1024;

/**
 * 不准刪除、複製、搬移，也不准被 COPY/MOVE 蓋掉的資料夾（裡面的檔案可以刪；MKCOL 建立它們可以）：
 * 免得一個請求就弄掉所有裝置的同步檔、舊版、存檔點或圖庫。
 */
export const PROTECTED_SYNC_DAV_FOLDERS: readonly string[] = [
  SYNC_DAV_ROOT,
  `${SYNC_DAV_ROOT}sync/`,
  `${SYNC_DAV_ROOT}sync/versions/`,
  `${SYNC_DAV_ROOT}savepoints/`,
  `${SYNC_DAV_ROOT}gallery/`,
];

/**
 * 錯誤代號：和 Android WebDAV 外掛（src/platform/webdavPlugin.ts 的 WebDavErrorCode）相同，另外加上
 * - PATH_NOT_ALLOWED：路徑不在 /LifeSync/ 底下（或格式不對、或要刪除／複製／搬移／蓋掉受保護的資料夾），請求沒有送出
 * - NEW_SYNC_DISABLED：新同步沒有開（階段 1 只在沙盒加 --new-sync 時開），什麼都沒做
 */
export type SyncDavErrorCode =
  | 'INVALID_ARGUMENT'
  | 'HOST_NOT_ALLOWED'
  | 'CLEARTEXT_NOT_ALLOWED'
  | 'AUTH_FAILED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'CONFLICT'
  | 'PRECONDITION_FAILED'
  | 'LOCKED'
  | 'UNSUPPORTED_METHOD'
  | 'TOO_LARGE'
  | 'INSUFFICIENT_STORAGE'
  | 'RATE_LIMITED'
  | 'REDIRECT'
  | 'PARTIAL_FAILURE'
  | 'HTTP_ERROR'
  | 'SERVER_ERROR'
  | 'BAD_RESPONSE'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'TLS_ERROR'
  | 'FILE_ERROR'
  | 'UNKNOWN'
  | 'PATH_NOT_ALLOWED'
  | 'NEW_SYNC_DISABLED';

/** WebDAV 的動作 */
export type SyncDavOp = 'list' | 'stat' | 'mkcol' | 'get' | 'put' | 'copy' | 'move' | 'delete';

/**
 * 不成功的 HTTP 狀態碼 → 錯誤代號（同 Android 的 WebDavErrors.codeForStatus）。
 * 207 只在 DELETE、COPY、MOVE 算失敗（資料夾裡有部分項目失敗），呼叫端決定要不要當成錯誤。
 */
export function codeForStatus(status: number, op: SyncDavOp): SyncDavErrorCode {
  if (status === 207) return 'PARTIAL_FAILURE';
  if (status >= 300 && status <= 399) return 'REDIRECT';
  if (status === 401) return 'AUTH_FAILED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404 || status === 410) return 'NOT_FOUND';
  if (status === 405 && op === 'mkcol') return 'ALREADY_EXISTS';
  if (status === 405 || status === 501) return 'UNSUPPORTED_METHOD';
  if (status === 409) return 'CONFLICT';
  if (status === 412) return 'PRECONDITION_FAILED';
  if (status === 413) return 'TOO_LARGE';
  if (status === 423) return 'LOCKED';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 507) return 'INSUFFICIENT_STORAGE';
  if (status >= 400 && status <= 499) return 'HTTP_ERROR';
  if (status >= 500) return 'SERVER_ERROR';
  return 'BAD_RESPONSE';
}

// 不准出現在路徑裡的字元：反斜線（有些伺服器當成分隔符號）、% ? #（會被當成編碼或網址的其他部分）、控制字元
// eslint-disable-next-line no-control-regex -- 就是要擋控制字元
const FORBIDDEN_CHARS = /[\\%?#\u0000-\u001f\u007f]/;

/**
 * 新同步的路徑 → 標準寫法；不在 /LifeSync/ 底下或格式不對時回傳 null。
 * - 一定要以 / 開頭，第一層一定是 LifeSync（大小寫要完全相同）。
 * - 不准空的片段（連續的斜線）、前後有空白的片段、以 . 結尾的片段（含 . 和 ..；Windows 的伺服器會把 'sync.' 當成 'sync'）、
 *   反斜線、% ? #、控制字元；不做任何解碼或合併，有疑問就拒絕。
 * - 結尾的斜線保留（代表資料夾）。
 * 例：'/LifeSync/sync/a.lsync' → 同樣的字串；'/LifeSync' → '/LifeSync/'；
 *     '/lifesync_backup_e2ee.dat'、'/gallery/x.jpg'、'/LifeSync/../gallery'、'/lifesync/a' → null
 */
export function normalizeSyncDavPath(input: unknown): string | null {
  if (typeof input !== 'string' || input.length === 0 || input.length > MAX_PATH_LENGTH) return null;
  if (!input.startsWith('/') || FORBIDDEN_CHARS.test(input)) return null;
  const trailingSlash = input.endsWith('/');
  const segments = input.slice(1, trailingSlash ? -1 : undefined).split('/');
  if (segments[0] !== ROOT_SEGMENT) return null;
  if (segments.some((s) => s === '' || s.endsWith('.') || s.trim() !== s)) return null;
  if (segments.length === 1) return SYNC_DAV_ROOT;
  return '/' + segments.join('/') + (trailingSlash ? '/' : '');
}

const PROTECTED_KEYS = new Set(PROTECTED_SYNC_DAV_FOLDERS.map((p) => p.slice(0, -1).toLowerCase()));

/**
 * 是不是受保護的資料夾（PROTECTED_SYNC_DAV_FOLDERS；有沒有結尾斜線都算）：刪除、複製、搬移不准動它們，
 * COPY/MOVE 的目的地也不准是它們。比對不分大小寫：有些伺服器不分大小寫，'/LifeSync/SYNC' 可能就是 '/LifeSync/sync/'。
 * @param normalized normalizeSyncDavPath 的結果
 */
export const isProtectedSyncDavFolder = (normalized: string): boolean =>
  PROTECTED_KEYS.has((normalized.endsWith('/') ? normalized.slice(0, -1) : normalized).toLowerCase());

/** 每個成功的回應都有（同 Android 的 WebDavMeta） */
export interface SyncDavMeta {
  /** HTTP 狀態碼 */
  status: number;
  /** 伺服器回應的 Date 標頭原文（用來比對這台電腦的時間準不準）；伺服器沒給時是 null */
  serverDate: string | null;
  /** 同一個時間的毫秒數；沒給或看不懂時是 null */
  serverTime: number | null;
}

/** 資料夾裡的一個項目 */
export interface SyncDavEntry {
  /** 檔名或資料夾名稱（已解碼） */
  name: string;
  /** 新同步的路徑（例如 /LifeSync/sync/versions/），可以直接拿去做下一個動作；資料夾結尾有斜線 */
  path: string;
  isDir: boolean;
  /** 位元組數；資料夾或伺服器沒給時是 null */
  size: number | null;
  /** 最後修改時間（毫秒） */
  lastModified: number | null;
  /** ETag 原樣（含引號） */
  etag: string | null;
  contentType: string | null;
}

/** 連到哪個 WebDAV（每次呼叫都帶，同 Android 外掛；網址不能帶帳號密碼） */
export interface SyncDavConnection {
  url: string;
  username?: string;
  password?: string;
}

/** 畫面 → 主程序（IPC sync-dav） */
export type SyncDavRequest = { connection: SyncDavConnection } & (
  | { op: 'list'; path: string }
  | { op: 'stat'; path: string }
  | { op: 'mkcol'; path: string }
  | { op: 'get'; path: string; maxBytes?: number }
  | { op: 'put'; path: string; data: Uint8Array; contentType?: string }
  | { op: 'copy'; path: string; destination: string; overwrite?: boolean }
  | { op: 'move'; path: string; destination: string; overwrite?: boolean }
  | { op: 'delete'; path: string }
);

/** 失敗時的內容（status、serverDate、serverTime 在有收到伺服器回應時才有值） */
export interface SyncDavErrorInfo {
  code: SyncDavErrorCode;
  /** 英文的技術說明（不含帳號密碼） */
  message: string;
  status: number | null;
  serverDate: string | null;
  serverTime: number | null;
}

/** 各動作成功時的內容 */
export interface SyncDavResults {
  list: SyncDavMeta & { items: SyncDavEntry[] };
  stat: SyncDavMeta & { item: SyncDavEntry };
  mkcol: SyncDavMeta;
  get: SyncDavMeta & { data: Uint8Array; size: number; etag: string | null; lastModified: number | null };
  put: SyncDavMeta & { bytes: number };
  copy: SyncDavMeta;
  move: SyncDavMeta;
  delete: SyncDavMeta;
}

/** 主程序 → 畫面：IPC 傳不了自訂的錯誤物件，所以成功、失敗都用一般物件回傳 */
export type SyncDavResponse<Op extends SyncDavOp = SyncDavOp> =
  | ({ ok: true } & SyncDavResults[Op])
  | { ok: false; error: SyncDavErrorInfo };

/** 下載的預設上限（同 Android 外掛 getText 的預設 8 MB） */
export const DEFAULT_MAX_GET_BYTES = 8 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 新同步的路徑 ↔ 完整網址（手機版 src/platform/phoneSyncTransport.ts 用；Android 外掛只認完整網址）。
// 規則和電腦版 electron/syncDavHandlers.ts 的 resolveDavUrl、列出項目時去掉網址路徑的做法相同。
// ---------------------------------------------------------------------------

/**
 * 用戶填的 WebDAV 網址能不能當成新同步的起點：http(s) 的絕對網址，不帶帳號密碼、查詢字串、#（連 ? 和 # 本身都不准）、反斜線。
 * 可以時回傳解析過的 URL 和「原本的寫法去掉結尾斜線」，否則回傳 null（不檢查主機，主機由連線那一側的防護決定）。
 */
function parseSyncDavBase(base: string | URL): { url: URL; prefix: string } | null {
  const raw = typeof base === 'string' ? base.trim() : base.href;
  if (/[?#\\]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  return { url, prefix: raw.replace(/\/+$/, '') };
}

/**
 * 新同步的路徑 → 完整網址：用戶填的網址 + 各片段編碼後的路徑。
 * 例：('https://app.koofr.net/dav/Koofr', '/LifeSync/sync/a b.lsync') → 'https://app.koofr.net/dav/Koofr/LifeSync/sync/a%20b.lsync'
 * 用戶填的部分照原本的寫法接上去、不先換成標準寫法：主機的寫法（例如 127.1）交給連線那一側的防護照原樣判斷，
 * 不會因為這裡先改成 127.0.0.1 而變寬鬆。
 * 網址不能用（見 parseSyncDavBase）、或路徑不在 /LifeSync/ 底下（normalizeSyncDavPath）時回傳 null。
 */
export function resolveSyncDavUrl(base: string | URL, path: string): string | null {
  const parsed = parseSyncDavBase(base);
  const normalized = normalizeSyncDavPath(path);
  if (!parsed || !normalized) return null;
  const encoded = normalized
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const result = parsed.prefix + encoded;
  try {
    new URL(result);
  } catch {
    return null;
  }
  return result;
}

/** 網址路徑的片段（解碼、去掉空的）；有解不開的編碼時回傳 null */
function decodedPathSegments(url: URL): string[] | null {
  try {
    return url.pathname
      .split('/')
      .filter((s) => s !== '')
      .map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
}

/**
 * 伺服器列出來的項目網址 → 新同步的路徑（去掉用戶填的網址本身的路徑，例如 /dav/Koofr）。
 * isDir：是資料夾時結尾加斜線（伺服器給的網址不一定有）。
 * 不在用戶填的網址底下、名稱有斜線或反斜線、或換回來的路徑不在 /LifeSync/ 底下時回傳 null。
 * 只比對路徑，不比對主機（Android 外掛已經把項目網址的主機換成送出請求的那台）。
 */
export function entryPathFromUrl(base: string | URL, entryUrl: string, isDir: boolean): string | null {
  const baseUrl = parseSyncDavBase(base)?.url;
  if (!baseUrl) return null;
  let entry: URL;
  try {
    entry = new URL(entryUrl);
  } catch {
    return null;
  }
  const baseSegments = decodedPathSegments(baseUrl);
  const segments = decodedPathSegments(entry);
  if (!baseSegments || !segments || segments.length <= baseSegments.length) return null;
  if (!baseSegments.every((s, i) => segments[i] === s)) return null;
  const rel = segments.slice(baseSegments.length);
  if (rel.some((s) => /[/\\]/.test(s))) return null;
  return normalizeSyncDavPath('/' + rel.join('/') + (isDir ? '/' : ''));
}
