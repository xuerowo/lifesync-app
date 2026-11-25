// 新同步的 WebDAV 動作（IPC sync-dav）。畫面用 src/platform/electronSyncTransport.ts 呼叫。
//
// 規則（手機同步設計第 7、8 節，第 1 階段計畫修訂 A10）：
// - 新同步沒有開（electron/syncIdentity.ts 的 isNewSyncEnabled）時什麼都不做，回 NEW_SYNC_DISABLED
//   （舊圖庫的三個動作也一樣，只有新同步開著才碰得到）。
// - 路徑一律先用 normalizeSyncDavPath 檢查，不在 /LifeSync/ 底下就回 PATH_NOT_ALLOWED，請求不會送出
//   （舊的 /lifesync_backup_e2ee.dat、/gallery/ 都碰不到）。刪除、複製、搬移不准動 /LifeSync/ 本身和
//   /LifeSync/sync/、/LifeSync/sync/versions/、/LifeSync/savepoints/、/LifeSync/gallery/ 這幾個資料夾，
//   COPY/MOVE 也不准拿它們當目的地（PROTECTED_SYNC_DAV_FOLDERS）；裡面的檔案可以刪，MKCOL 建立它們可以。
// - 圖庫（/LifeSync/gallery/）另外照 checkGalleryWrite：只准刪、搬走 .tmp 暫存檔，COPY/MOVE 進去不准覆蓋。
// - 舊圖庫（/gallery/，搬舊圖庫用，第 5 階段計畫 D19）只有三個只讀動作：legacyGalleryList（PROPFIND）、
//   legacyGalleryGet（GET）、legacyGalleryCopyTo（COPY 到 /LifeSync/gallery/<cloudName>.e2ee，一律送 Overwrite: F）。
//   舊圖庫的路徑照 normalizeLegacyGalleryPath，PUT、DELETE、MOVE、MKCOL 舊圖庫的路徑沒有任何方法做得到。
// - 連線一律經過 guardedWebdav.ts 的 createSyncDavClient（沙盒只准連本機）；COPY、MOVE 的目的地也檢查，
//   而且一定和來源在同一個伺服器。伺服器回 3xx 一律不跟著轉（同 Android 外掛），回 REDIRECT：
//   有 Location 時第二站在建立連線前就被擋下，沒有 Location 時 3xx 本身就轉成 REDIRECT（codeForStatus）。
// - 每個成功的結果都帶伺服器的 Date 標頭（serverDate、serverTime）；錯誤代號同 Android 外掛。
// - 另外有啟用前的唯讀檢查 performNewSyncPreflight（IPC new-sync-preflight，新同步關著時也能用），走同一套連線。
// - send、readBody、errorInfoOf、decodedSegments 另外給 electron/legacyCleanupMain.ts（清掉舊版雲端檔案，S8）用：
//   它有自己更窄的路徑白名單、不經過這裡的 prepare，所以這裡的路徑檢查不必放寬。
import type { IpcMain } from 'electron';
import { parseXML } from 'webdav';
import type { WebDAVClient } from 'webdav';
import { createSyncDavClient, guardModeFromEnv, REDIRECT_REFUSED } from './guardedWebdav.ts';
import type { GuardMode } from './guardedWebdav.ts';
import { checkConnection, HostNotAllowedError, isLoopbackHost, parseHttpUrl } from '../src/shared/hostGuard.ts';
import {
  checkGalleryWrite,
  codeForStatus,
  DEFAULT_MAX_GET_BYTES,
  isInsideSyncGallery,
  isLegacyGalleryOp,
  isProtectedSyncDavFolder,
  LEGACY_GALLERY_DAV_OP,
  LEGACY_GALLERY_DIR,
  legacyGalleryFilePath,
  normalizeLegacyGalleryPath,
  normalizeSyncDavPath,
} from '../src/shared/syncDav.ts';
import type {
  LegacyGalleryEntry,
  SyncDavEntry,
  SyncDavErrorCode,
  SyncDavErrorInfo,
  SyncDavLegacyOp,
  SyncDavMeta,
  SyncDavOp,
  SyncDavRequestOp,
  SyncDavResponse,
  SyncDavResults,
} from '../src/shared/syncDav.ts';
import { galleryFilePath, LIFESYNC_DIR, parseSyncDirName, SYNC_DIR } from '../src/sync/cloudLayout.ts';
import type { NewSyncPreflightResult } from '../src/shared/newSyncSetting.ts';
import { peekHeader } from '../src/sync/cloudFile.ts';

/** 每個請求最久等多久（毫秒）；到了算 TIMEOUT */
export const DEFAULT_TIMEOUT_MS = 60_000;

const OPS: ReadonlySet<SyncDavRequestOp> = new Set<SyncDavRequestOp>([
  'list', 'stat', 'mkcol', 'get', 'put', 'copy', 'move', 'delete',
  'legacyGalleryList', 'legacyGalleryGet', 'legacyGalleryCopyTo',
]);

/** PROPFIND 要問的欄位（同 Android 的 PropfindParser.REQUEST_BODY） */
const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>\n' +
  '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/><d:getcontenttype/></d:prop></d:propfind>';

/** 處理過程中的錯誤（最後轉成 { ok: false, error }） */
class DavFailure extends Error {
  readonly info: SyncDavErrorInfo;
  constructor(code: SyncDavErrorCode, message: string, meta?: Partial<SyncDavMeta> | null) {
    super(message);
    this.info = {
      code,
      message,
      status: meta?.status ?? null,
      serverDate: meta?.serverDate ?? null,
      serverTime: meta?.serverTime ?? null,
    };
  }
}

const fail = (code: SyncDavErrorCode, message: string, meta?: Partial<SyncDavMeta> | null): never => {
  throw new DavFailure(code, message, meta);
};

/** 回應標頭的讀法（node-fetch 的 Headers） */
interface HeaderReader {
  get(name: string): string | null;
}
export interface DavResponse {
  status: number;
  headers: HeaderReader;
  body?: unknown;
  text(): Promise<string>;
}

function metaOf(response: { status: number; headers: HeaderReader }): SyncDavMeta {
  const serverDate = response.headers.get('date');
  const time = serverDate ? Date.parse(serverDate) : NaN;
  return { status: response.status, serverDate, serverTime: Number.isFinite(time) ? time : null };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const optionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === 'string';

/** 新同步的路徑 → 完整網址：用戶填的網址的路徑 + 各片段編碼後的路徑 */
function resolveDavUrl(base: URL, normalizedPath: string): URL {
  const basePath = base.pathname.replace(/\/+$/, '');
  const encoded = normalizedPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return new URL(base.origin + basePath + encoded);
}

/** 網址路徑的片段（解碼、去掉空的）；有解不開的編碼時回傳 null */
export function decodedSegments(url: URL): string[] | null {
  try {
    return url.pathname
      .split('/')
      .filter((s) => s !== '')
      .map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
}

const asText = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
  if (isPlainObject(value) && 'text' in value) return asText(value.text);
  return null;
};

const toArray = (value: unknown): unknown[] => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);

export interface ParsedItem {
  segments: string[];
  isDir: boolean;
  size: number | null;
  lastModified: number | null;
  etag: string | null;
  contentType: string | null;
}

/**
 * 解析 PROPFIND 的 207 回應（同 Android 的 PropfindParser）：
 * - 不接受 DOCTYPE（避免 XML 實體這類攻擊；正常的 WebDAV 回應不會有）
 * - 只採用狀態是 2xx 的 propstat（伺服器沒有的欄位會放在 404 的 propstat 裡）
 * - href 只取路徑，以送出的網址為準解析
 * webdav 套件的 parseXML 會把多個 propstat 只留第一個，所以解析前先把 propstat 標籤改名成 pstat，自己挑。
 */
export async function parsePropfind(xml: string, requestUrl: URL, meta: SyncDavMeta): Promise<ParsedItem[]> {
  if (/<!DOCTYPE/i.test(xml)) fail('BAD_RESPONSE', 'PROPFIND response must not contain a DOCTYPE', meta);
  let result: Awaited<ReturnType<typeof parseXML>>;
  try {
    result = await parseXML(xml.replace(/(<\/?)([A-Za-z_][\w.-]*:)?propstat\b/g, '$1$2pstat'));
  } catch {
    return fail('BAD_RESPONSE', 'PROPFIND response is not a DAV multistatus', meta);
  }
  const items: ParsedItem[] = [];
  for (const raw of toArray(result.multistatus?.response) as unknown[]) {
    if (!isPlainObject(raw)) continue;
    const href = asText(raw.href);
    if (!href) continue;
    let resolved: URL;
    try {
      resolved = new URL(href, requestUrl);
    } catch {
      continue;
    }
    const segments = decodedSegments(resolved);
    if (!segments) continue;
    const props = toArray(raw.pstat)
      .filter(isPlainObject)
      .filter((pstat) => {
        const status = asText(pstat.status);
        return status === null || /^HTTP\/\S+\s+2\d\d\b/.test(status);
      })
      .flatMap((pstat) => toArray(pstat.prop).filter(isPlainObject));
    const prop = (name: string): unknown => props.find((p) => name in p)?.[name];
    const resourceType = prop('resourcetype');
    const isDir = isPlainObject(resourceType) && 'collection' in resourceType;
    const size = isDir ? null : Number(asText(prop('getcontentlength')) ?? NaN);
    const modified = Date.parse(asText(prop('getlastmodified')) ?? '');
    items.push({
      segments,
      isDir,
      size: size !== null && Number.isSafeInteger(size) && size >= 0 ? size : null,
      lastModified: Number.isFinite(modified) ? modified : null,
      etag: asText(prop('getetag')),
      contentType: asText(prop('getcontenttype')),
    });
  }
  return items;
}

const sameSegments = (a: string[], b: string[]) => a.length === b.length && a.every((s, i) => s === b[i]);

/** 讀回應內容，超過 maxBytes 就停（丟 TOO_LARGE） */
export async function readBody(response: DavResponse, maxBytes: number, meta: SyncDavMeta): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    fail('TOO_LARGE', `File is ${declared} bytes, more than maxBytes (${maxBytes})`, meta);
  }
  const body = response.body as (AsyncIterable<Uint8Array> & { destroy?: () => void }) | null | undefined;
  if (!body) return new Uint8Array(0);
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of body) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        body.destroy?.();
        fail('TOO_LARGE', `File is more than maxBytes (${maxBytes})`, meta);
      }
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) {
    if (error instanceof DavFailure) throw error;
    const info = errorInfoOf(error);
    throw new DavFailure(info.code, info.message, meta);
  }
  const data = Buffer.concat(chunks, total);
  if (Number.isFinite(declared) && declared !== total) {
    fail('NETWORK', `Download ended early (${total} of ${declared} bytes)`, meta);
  }
  return data;
}

const NETWORK_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENETUNREACH', 'ENETDOWN',
  'EHOSTUNREACH', 'EHOSTDOWN', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE',
]);
const TLS_CODE = /^(CERT_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT|ERR_TLS_|ERR_SSL_)/;

/** 連線過程的錯誤（不是 HTTP 狀態碼的）→ 錯誤代號 */
export function errorInfoOf(error: unknown): SyncDavErrorInfo {
  if (error instanceof DavFailure) return error.info;
  const e = (error ?? {}) as { name?: unknown; code?: unknown; type?: unknown; message?: unknown; cause?: { code?: unknown } };
  const code = typeof e.code === 'string' ? e.code : typeof e.cause?.code === 'string' ? e.cause.code : '';
  const message = typeof e.message === 'string' && e.message ? e.message : String(error);
  const base = { status: null, serverDate: null, serverTime: null };
  if (error instanceof HostNotAllowedError || code === 'HOST_NOT_ALLOWED') return { code: 'HOST_NOT_ALLOWED', message, ...base };
  if (code === REDIRECT_REFUSED || e.type === 'max-redirect' || e.type === 'unsupported-redirect' || e.type === 'invalid-redirect') {
    return { code: 'REDIRECT', message, ...base };
  }
  if (e.name === 'AbortError' || e.name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') {
    return { code: 'TIMEOUT', message, ...base };
  }
  if (TLS_CODE.test(code)) return { code: 'TLS_ERROR', message, ...base };
  if (NETWORK_CODES.has(code) || e.type === 'system') return { code: 'NETWORK', message, ...base };
  // 帳號密碼要轉 Base64，只接受 Latin1 字元
  if (e.name === 'InvalidCharacterError' || /Latin1/i.test(message)) return { code: 'INVALID_ARGUMENT', message, ...base };
  return { code: 'UNKNOWN', message, ...base };
}

export interface SyncDavOptions {
  /** 新同步有沒有開；沒開時一律回 NEW_SYNC_DISABLED */
  enabled: boolean;
  /** 預設照 LIFESYNC_DATA_DIR 決定（沙盒只准連本機） */
  mode?: GuardMode;
  timeoutMs?: number;
}

/**
 * 舊圖庫動作的來源、目的地（送出前先擋）：
 * - 來源只能是 '/gallery/'（列出）或 '/gallery/<name>'（下載、複製），規則見 normalizeLegacyGalleryPath
 * - 複製的目的地一定是 galleryFilePath(destCloudName)，也就是 '/LifeSync/gallery/<cloudName>.e2ee'（只有一層）
 */
function legacyPaths(request: Record<string, unknown>, legacy: SyncDavLegacyOp): { path: string; destination: string | null } {
  if (legacy === 'legacyGalleryList') return { path: LEGACY_GALLERY_DIR, destination: null };
  if (typeof request.name !== 'string') return fail('INVALID_ARGUMENT', 'name must be a string');
  const path = legacyGalleryFilePath(request.name);
  if (!path) return fail('PATH_NOT_ALLOWED', `Not a usable file name inside ${LEGACY_GALLERY_DIR}`);
  if (legacy === 'legacyGalleryGet') return { path, destination: null };
  if (typeof request.destCloudName !== 'string') return fail('INVALID_ARGUMENT', 'destCloudName must be a string');
  let destination: string;
  try {
    destination = galleryFilePath(request.destCloudName);
  } catch {
    return fail('PATH_NOT_ALLOWED', 'destCloudName is not a gallery cloud name');
  }
  // galleryFilePath 產生的一定過得了新同步的路徑檢查（WP0 C4），這裡再確認一次，不相信沒驗過的假設
  if (normalizeSyncDavPath(destination) !== destination || !isInsideSyncGallery(destination) || destination.split('/').length !== 4) {
    return fail('PATH_NOT_ALLOWED', 'Destination must be one file inside /LifeSync/gallery/');
  }
  return { path, destination };
}

/** 檢查格式、路徑、主機；全部通過才回傳要送出的內容 */
function prepare(request: unknown, mode: GuardMode) {
  if (!isPlainObject(request) || typeof request.op !== 'string' || !OPS.has(request.op as SyncDavRequestOp)) {
    return fail('INVALID_ARGUMENT', 'Unknown sync-dav operation');
  }
  const requestOp = request.op as SyncDavRequestOp;
  /** 舊圖庫的動作；一般動作是 null */
  const legacy = isLegacyGalleryOp(requestOp) ? requestOp : null;
  /** 實際送出的 WebDAV 動作 */
  const op: SyncDavOp = legacy ? LEGACY_GALLERY_DAV_OP[legacy] : (requestOp as SyncDavOp);
  const connection = request.connection;
  if (
    !isPlainObject(connection) ||
    typeof connection.url !== 'string' ||
    !optionalString(connection.username) ||
    !optionalString(connection.password)
  ) {
    return fail('INVALID_ARGUMENT', 'connection must have a url and optional username/password strings');
  }

  // 1. 路徑：送出前先擋
  let path: string;
  let destination: string | null = null;
  if (legacy) {
    ({ path, destination } = legacyPaths(request, legacy));
  } else {
    const normalized = normalizeSyncDavPath(request.path);
    if (!normalized) return fail('PATH_NOT_ALLOWED', 'Path must be inside /LifeSync/');
    path = normalized;
    if (op === 'copy' || op === 'move') {
      destination = normalizeSyncDavPath(request.destination);
      if (!destination) return fail('PATH_NOT_ALLOWED', 'Destination must be inside /LifeSync/');
      if (isProtectedSyncDavFolder(destination)) return fail('PATH_NOT_ALLOWED', `Cannot replace the protected folder ${destination}`);
    }
    if ((op === 'delete' || op === 'copy' || op === 'move') && isProtectedSyncDavFolder(path)) {
      return fail('PATH_NOT_ALLOWED', `Cannot delete, copy or move the protected folder ${path}`);
    }
    // 圖庫：只准刪、搬走暫存檔，COPY/MOVE 進去不准覆蓋（overwrite 不是布林值的，後面會回 INVALID_ARGUMENT）
    const galleryRefusal = checkGalleryWrite(op, path, destination, request.overwrite === true);
    if (galleryRefusal) return fail('PATH_NOT_ALLOWED', galleryRefusal);
  }

  // 2. 主機（沙盒只准本機），再檢查其他格式問題（同 Android 的 WebDavClient.parseUrl）
  const isAllowedHost = mode === 'loopback-only' ? isLoopbackHost : null;
  try {
    checkConnection(connection.url, isAllowedHost);
  } catch (error) {
    return fail('HOST_NOT_ALLOWED', errorInfoOf(error).message);
  }
  const base = parseHttpUrl(connection.url, { strictHost: isAllowedHost !== null });
  if (!base) return fail('INVALID_ARGUMENT', 'url must be an absolute http(s) URL');
  if (base.username || base.password) return fail('INVALID_ARGUMENT', 'url must not contain a username or password');
  if (base.search || base.hash) return fail('INVALID_ARGUMENT', 'url must not contain a query or #fragment');

  const url = resolveDavUrl(base, path);
  const destinationUrl = destination ? resolveDavUrl(base, destination) : null;
  try {
    checkConnection(url, isAllowedHost, destinationUrl);
  } catch (error) {
    return fail('HOST_NOT_ALLOWED', errorInfoOf(error).message);
  }

  // 3. 其他參數
  let maxBytes = DEFAULT_MAX_GET_BYTES;
  if (op === 'get' && request.maxBytes !== undefined) {
    if (typeof request.maxBytes !== 'number' || !Number.isSafeInteger(request.maxBytes) || request.maxBytes < 0) {
      return fail('INVALID_ARGUMENT', 'maxBytes must be a non-negative integer');
    }
    maxBytes = request.maxBytes;
  }
  let data: Buffer | null = null;
  let contentType = 'application/octet-stream';
  if (op === 'put') {
    if (!(request.data instanceof Uint8Array)) return fail('INVALID_ARGUMENT', 'data must be a Uint8Array');
    if (!optionalString(request.contentType)) return fail('INVALID_ARGUMENT', 'contentType must be a string');
    data = Buffer.from(request.data.buffer, request.data.byteOffset, request.data.byteLength);
    if (request.contentType) contentType = request.contentType;
  }
  if (!legacy && (op === 'copy' || op === 'move') && request.overwrite !== undefined && typeof request.overwrite !== 'boolean') {
    return fail('INVALID_ARGUMENT', 'overwrite must be a boolean');
  }
  // 舊圖庫的複製一律不覆蓋（請求裡帶了什麼都不管）
  const overwrite = legacy ? false : request.overwrite === true;

  return {
    op,
    legacy,
    path,
    url,
    destinationUrl,
    base,
    credentials: { username: connection.username, password: connection.password },
    maxBytes,
    data,
    contentType,
    overwrite,
  };
}

export type Prepared = ReturnType<typeof prepare>;

const METHOD: Record<SyncDavOp, string> = {
  list: 'PROPFIND',
  stat: 'PROPFIND',
  mkcol: 'MKCOL',
  get: 'GET',
  put: 'PUT',
  copy: 'COPY',
  move: 'MOVE',
  delete: 'DELETE',
};

/** 送出請求；2xx 回傳回應（DELETE、COPY、MOVE 的 207 算部分失敗），其他轉成錯誤 */
export async function send(client: WebDAVClient, p: Prepared, timeoutMs: number): Promise<{ response: DavResponse; meta: SyncDavMeta }> {
  const headers: Record<string, string> = {};
  let data: string | Buffer | undefined;
  if (p.op === 'list' || p.op === 'stat') {
    headers.Depth = p.op === 'list' ? '1' : '0';
    headers['Content-Type'] = 'application/xml; charset=utf-8';
    data = PROPFIND_BODY;
  } else if (p.op === 'put') {
    headers['Content-Type'] = p.contentType;
    data = p.data ?? Buffer.alloc(0);
  } else if (p.op === 'copy' || p.op === 'move') {
    headers.Destination = p.destinationUrl!.href;
    // 一律明確送出 Overwrite（WebDAV 沒送時預設是 T，會蓋掉目的地）
    headers.Overwrite = p.overwrite ? 'T' : 'F';
  }
  const method = METHOD[p.op];
  let response: DavResponse;
  try {
    response = (await client.customRequest('', {
      url: p.url.href,
      method,
      headers,
      ...(data !== undefined ? { data } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })) as unknown as DavResponse;
  } catch (error) {
    // webdav 對 4xx、5xx 丟錯，錯誤帶 status 和 response
    const e = error as { status?: unknown; response?: { status: number; headers: HeaderReader } };
    if (typeof e?.status === 'number' && e.response) {
      const meta = metaOf(e.response);
      return fail(codeForStatus(meta.status, p.op), `${method} failed with HTTP ${meta.status}`, meta);
    }
    throw new DavFailure(errorInfoOf(error).code, errorInfoOf(error).message);
  }
  const meta = metaOf(response);
  const partial = response.status === 207 && (p.op === 'delete' || p.op === 'copy' || p.op === 'move');
  if (response.status < 200 || response.status > 299 || partial) {
    fail(codeForStatus(response.status, p.op), `${method} failed with HTTP ${response.status}`, meta);
  }
  return { response, meta };
}

const entryPath = (segments: string[], isDir: boolean) => '/' + segments.join('/') + (isDir ? '/' : '');

/**
 * 舊圖庫列出來的項目：只留直接在 /gallery/ 底下的。名稱不合 normalizeLegacyGalleryPath 的（例如開頭有空白）
 * 放進 skippedNames，之後的下載、複製本來就碰不到它們，畫面可以照實報告。
 */
function legacyListResult(items: ParsedItem[], selfSegments: string[], baseSegments: string[], meta: SyncDavMeta): SyncDavResults['legacyGalleryList'] {
  const entries: LegacyGalleryEntry[] = [];
  const skippedNames: string[] = [];
  for (const item of items) {
    if (sameSegments(item.segments, selfSegments)) continue;
    if (!sameSegments(item.segments.slice(0, baseSegments.length), baseSegments)) continue;
    const rel = item.segments.slice(baseSegments.length);
    if (rel.length !== 2 || rel[0] !== 'gallery') continue;
    const name = rel[1];
    if (!name) continue;
    if (normalizeLegacyGalleryPath(LEGACY_GALLERY_DIR + name) === null) {
      skippedNames.push(name);
      continue;
    }
    entries.push({ name, isDir: item.isDir, size: item.size, lastModified: item.lastModified, etag: item.etag, contentType: item.contentType });
  }
  return { ...meta, items: entries, skippedNames };
}

/** 執行一個 sync-dav 請求；不會丟錯，失敗時回傳 { ok: false, error } */
export async function performSyncDav(request: unknown, options: SyncDavOptions): Promise<SyncDavResponse> {
  if (!options.enabled) {
    return {
      ok: false,
      error: {
        code: 'NEW_SYNC_DISABLED',
        message: 'New sync is turned off (stage 1: only in the sandbox with --new-sync)',
        status: null,
        serverDate: null,
        serverTime: null,
      },
    };
  }
  const mode = options.mode ?? guardModeFromEnv();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const p = prepare(request, mode);
    let client: WebDAVClient;
    try {
      client = createSyncDavClient(p.base.href, p.credentials, mode);
    } catch (error) {
      throw new DavFailure(errorInfoOf(error).code, errorInfoOf(error).message);
    }
    const { response, meta } = await send(client, p, timeoutMs);
    const result = await finish(p, response, meta);
    return { ok: true, ...result } as SyncDavResponse;
  } catch (error) {
    return { ok: false, error: errorInfoOf(error) };
  }
}

async function finish(p: Prepared, response: DavResponse, meta: SyncDavMeta): Promise<SyncDavResults[SyncDavRequestOp]> {
  switch (p.op) {
    case 'list':
    case 'stat': {
      let xml: string;
      try {
        xml = await response.text();
      } catch (error) {
        throw new DavFailure(errorInfoOf(error).code, errorInfoOf(error).message, meta);
      }
      const items = await parsePropfind(xml, p.url, meta);
      const selfSegments = decodedSegments(p.url) ?? [];
      // 用戶填的網址本身的路徑（例如 /dav/Koofr）；項目的路徑要去掉這一段，換回新同步的路徑
      const baseSegments = decodedSegments(p.base) ?? [];
      if (p.legacy === 'legacyGalleryList') return legacyListResult(items, selfSegments, baseSegments, meta);
      const toEntry = (item: ParsedItem): SyncDavEntry | null => {
        const rel = item.segments.slice(baseSegments.length);
        if (!sameSegments(item.segments.slice(0, baseSegments.length), baseSegments)) return null;
        const name = rel[rel.length - 1] ?? '';
        if (!name || /[/\\]/.test(name)) return null;
        const path = normalizeSyncDavPath(entryPath(rel, item.isDir));
        if (!path) return null;
        return { name, path, isDir: item.isDir, size: item.size, lastModified: item.lastModified, etag: item.etag, contentType: item.contentType };
      };
      if (p.op === 'list') {
        const entries = items
          .filter((item) => !sameSegments(item.segments, selfSegments))
          .map(toEntry)
          .filter((entry): entry is SyncDavEntry => entry !== null);
        return { ...meta, items: entries };
      }
      const self = items.find((item) => sameSegments(item.segments, selfSegments)) ?? items[0];
      const entry = self ? toEntry(self) : null;
      if (!entry) return fail('BAD_RESPONSE', 'PROPFIND returned no usable entry', meta);
      return { ...meta, item: entry };
    }
    case 'get': {
      const data = await readBody(response, p.maxBytes, meta);
      const modified = Date.parse(response.headers.get('last-modified') ?? '');
      return {
        ...meta,
        data,
        size: data.byteLength,
        etag: response.headers.get('etag'),
        lastModified: Number.isFinite(modified) ? modified : null,
      };
    }
    case 'put':
      return { ...meta, bytes: p.data?.byteLength ?? 0 };
    default:
      return meta;
  }
}

// ---------------------------------------------------------------------------
// 啟用前的唯讀檢查（IPC new-sync-preflight，第 6 階段 §2 第 4 步）
// ---------------------------------------------------------------------------

export interface NewSyncPreflightOptions {
  /** 預設照 LIFESYNC_DATA_DIR 決定：安裝版 passthrough（不限主機），沙盒只准連本機；兩種都只准一條連線、不跟轉址 */
  mode?: GuardMode;
  timeoutMs?: number;
  /** 本機資料檔有沒有 _sync（只讀；electron/newSyncSetting.ts 的 dataFileHasSyncMeta） */
  localHasSync: () => boolean | Promise<boolean>;
  /** 本機資料檔 _sync 的資料組代號（只讀；electron/newSyncSetting.ts 的 dataFileSyncDataSetId）；沒給時算 null */
  localDataSetId?: () => string | null | Promise<string | null>;
}

/** 啟用前檢查下載裝置檔的上限：和 src/sync/engine.ts 的 MAX_DEVICE_FILE_BYTES 相同（32 MB；tests/newSyncPreflight.test.ts 對照） */
export const PREFLIGHT_MAX_DEVICE_FILE_BYTES = 32 * 1024 * 1024;

/**
 * 新同步還沒打開時也能用（用戶在「啟用新同步…」裡按下一步時才呼叫）。config 是用戶剛填的雲端設定（還沒存），
 * 只用 url、username、password（主密碼不用、不送出；主密碼對不對由畫面自己解開 deviceFile 來確認）。
 * - 第一個請求：對 /LifeSync/ 做一次 PROPFIND Depth 1。404＝lifeSyncExists false，到此為止。
 * - /LifeSync/ 存在、而且列出來有 sync/ 資料夾時，才對 /LifeSync/sync/ 再做一次 PROPFIND Depth 1，看有沒有裝置檔（*.lsync）。
 * - 有裝置檔時（hasDeviceFiles），再 GET 其中最小的一個（大小一樣時照名稱；伺服器沒給大小的排最後），
 *   上限 PREFLIGHT_MAX_DEVICE_FILE_BYTES，原樣放在 deviceFile 回給畫面（F10 ②：關著時改了主密碼、再重新啟用的情況）。
 *   最小的超過上限時不下載，回 TOO_LARGE。它明文檔頭裡的資料組代號放在 cloudDataSetId，
 *   本機 _sync 的資料組代號放在 localDataSetId：兩個一樣才算「接著用」（不一樣時畫面要另外確認）。
 * - 所以最多三個請求：兩個唯讀的 PROPFIND（/LifeSync/、/LifeSync/sync/）和一個 GET（/LifeSync/sync/<裝置代號>.lsync），
 *   都只碰 /LifeSync/sync/ 以內（GET 的路徑另外確認只有一層、在 /LifeSync/sync/ 底下）。
 * - 連線和 sync-dav 完全一樣（performSyncDav → createSyncDavClient）：每個請求一條連線，3xx 一律不跟（回 REDIRECT），
 *   同樣的逾時；沙盒照樣只准連本機。
 * 不會丟錯；失敗時回 { ok: false, code, error }，代號同 sync-dav。
 */
export async function performNewSyncPreflight(config: unknown, options: NewSyncPreflightOptions): Promise<NewSyncPreflightResult> {
  if (!isPlainObject(config) || typeof config.url !== 'string' || !config.url || !optionalString(config.username) || !optionalString(config.password)) {
    return { ok: false, code: 'INVALID_ARGUMENT', error: 'config must have a url and optional username/password strings' };
  }
  const connection = { url: config.url, username: config.username, password: config.password };
  const davOptions: SyncDavOptions = { enabled: true, mode: options.mode, timeoutMs: options.timeoutMs };
  const listItems = (response: SyncDavResponse): SyncDavEntry[] => (response as { items?: SyncDavEntry[] }).items ?? [];

  const root = await performSyncDav({ op: 'list', path: LIFESYNC_DIR, connection }, davOptions);
  let lifeSyncExists = true;
  let deviceFiles: SyncDavEntry[] = [];
  if (!root.ok) {
    if (root.error.code !== 'NOT_FOUND') return { ok: false, code: root.error.code, error: root.error.message };
    lifeSyncExists = false;
  } else if (listItems(root).some((item) => item.isDir && item.path === SYNC_DIR)) {
    const sync = await performSyncDav({ op: 'list', path: SYNC_DIR, connection }, davOptions);
    if (!sync.ok) {
      if (sync.error.code !== 'NOT_FOUND') return { ok: false, code: sync.error.code, error: sync.error.message };
    } else {
      deviceFiles = listItems(sync).filter(
        (item) => !item.isDir && parseSyncDirName(item.name)?.kind === 'device' && item.path === SYNC_DIR + item.name,
      );
    }
  }
  const hasDeviceFiles = deviceFiles.length > 0;

  // 有裝置檔：下載最小的一個，讓畫面用填的主密碼試著解開
  let deviceFile: { name: string; data: Uint8Array } | undefined;
  if (hasDeviceFiles) {
    const sizeOf = (e: SyncDavEntry) => (e.size === null ? Number.POSITIVE_INFINITY : e.size);
    const smallest = [...deviceFiles].sort((a, b) => sizeOf(a) - sizeOf(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))[0];
    if (smallest.size !== null && smallest.size > PREFLIGHT_MAX_DEVICE_FILE_BYTES) {
      return { ok: false, code: 'TOO_LARGE', error: `The smallest device file is ${smallest.size} bytes, more than ${PREFLIGHT_MAX_DEVICE_FILE_BYTES}` };
    }
    const path = SYNC_DIR + smallest.name;
    // 再確認一次：只有一層、就在 /LifeSync/sync/ 底下（performSyncDav 另外只准 /LifeSync/ 以內）
    if (normalizeSyncDavPath(path) !== path || path.slice(SYNC_DIR.length).includes('/')) {
      return { ok: false, code: 'PATH_NOT_ALLOWED', error: 'Device file path must be one file inside /LifeSync/sync/' };
    }
    const got = await performSyncDav({ op: 'get', path, maxBytes: PREFLIGHT_MAX_DEVICE_FILE_BYTES, connection }, davOptions);
    if (!got.ok) return { ok: false, code: got.error.code, error: got.error.message };
    // 複製成一般的 Uint8Array（不是 Node 的 Buffer），經過 IPC 給畫面
    deviceFile = { name: smallest.name, data: new Uint8Array((got as { data: Uint8Array }).data) };
  }

  // 下載來的同步檔明文檔頭裡的資料組代號（讀不懂時 null；主密碼對不對由畫面解開來確認）
  let cloudDataSetId: string | null = null;
  if (deviceFile) {
    try {
      cloudDataSetId = peekHeader(deviceFile.data).dataSetId;
    } catch {
      cloudDataSetId = null;
    }
  }

  let localHasSync = false;
  try {
    localHasSync = (await options.localHasSync()) === true;
  } catch {
    localHasSync = false;
  }
  let localDataSetId: string | null = null;
  try {
    const id = localHasSync && options.localDataSetId ? await options.localDataSetId() : null;
    localDataSetId = typeof id === 'string' && id ? id : null;
  } catch {
    localDataSetId = null;
  }
  return { ok: true, lifeSyncExists, hasDeviceFiles, localHasSync, localDataSetId, cloudDataSetId, ...(deviceFile ? { deviceFile } : {}) };
}

/** 註冊 IPC sync-dav。新同步沒開時照樣註冊（畫面會收到清楚的 NEW_SYNC_DISABLED，而不是「沒有這個處理程序」），但什麼都不做 */
export function setupSyncDavHandlers(ipcMain: Pick<IpcMain, 'handle'>, options: SyncDavOptions): void {
  ipcMain.handle('sync-dav', (_event, request: unknown) => performSyncDav(request, options));
}
