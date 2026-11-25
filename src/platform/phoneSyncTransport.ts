// 手機版的 SyncTransport：每個動作交給 Android 的 WebDAV 外掛（src/platform/webdavPlugin.ts）送出
// （第 2 階段計畫 WP6b）。規則和電腦版的 electron/syncDavHandlers.ts 相同：
// - 路徑一律先用 normalizeSyncDavPath 檢查，不在 /LifeSync/ 底下就丟 PATH_NOT_ALLOWED，外掛一次都不會被呼叫；
//   刪除、複製、搬移不准動受保護的資料夾，COPY/MOVE 也不准拿它們當目的地（isProtectedSyncDavFolder）；
//   圖庫（/LifeSync/gallery/）另外照 checkGalleryWrite：只准刪、搬走 .tmp 暫存檔，COPY/MOVE 進去不准覆蓋。
// - 手機版沒有讀舊圖庫（/gallery/）的動作（legacyGallery 只有電腦版有）。
// - 外掛只認完整網址：路徑用 resolveSyncDavUrl 接在用戶填的網址後面（Koofr 這類網址本身有路徑，例如 /dav/Koofr）；
//   列出來的項目用 entryPathFromUrl 去掉那段路徑，換回新同步的路徑。
// - 下載、上傳都用 base64 經過外掛（getText/putText 的 encoding: 'base64'）；下載上限預設 DEFAULT_MAX_GET_BYTES（8 MB），
//   最多 32 MB（外掛的上限；更大的檔一律 TOO_LARGE）。
// - COPY/MOVE 一律明確送 overwrite（沒給時是 false）。
// - 連線對象的檢查（測試版只准連本機測試伺服器）、不跟著 3xx 轉址，都由外掛負責。
// - 外掛 reject 時轉成 SyncTransportError：code 照外掛的錯誤代號，status、serverDate、serverTime 取自錯誤的 data。
import { base64ToBytes, bytesToBase64 } from './base64.ts';
import { SyncTransportError } from './syncTransport.ts';
import type { SyncTransport } from './syncTransport.ts';
import type { WebDavEntry, WebDavPlugin, WebDavRequest } from './webdavPlugin.ts';
import {
  checkGalleryWrite,
  DEFAULT_MAX_GET_BYTES,
  entryPathFromUrl,
  isProtectedSyncDavFolder,
  normalizeSyncDavPath,
  resolveSyncDavUrl,
} from '../shared/syncDav.ts';
import type { SyncDavConnection, SyncDavEntry, SyncDavErrorCode, SyncDavMeta } from '../shared/syncDav.ts';

/** 只用到外掛的這幾個方法（測試給假的） */
export type PhoneWebDav = Pick<WebDavPlugin, 'list' | 'stat' | 'mkcol' | 'getText' | 'putText' | 'copy' | 'move' | 'delete'>;

/** 手機一次最多下載多少（同 Android 外掛 getText 的上限） */
export const PHONE_MAX_GET_BYTES = 32 * 1024 * 1024;

/** 外掛的錯誤代號（webdavPlugin.ts 的 WebDavErrorCode）；不在裡面的（例如 Capacitor 的 UNIMPLEMENTED）一律 UNKNOWN */
const PLUGIN_CODES: ReadonlySet<SyncDavErrorCode> = new Set<SyncDavErrorCode>([
  'INVALID_ARGUMENT', 'HOST_NOT_ALLOWED', 'CLEARTEXT_NOT_ALLOWED', 'AUTH_FAILED', 'FORBIDDEN', 'NOT_FOUND', 'ALREADY_EXISTS',
  'CONFLICT', 'PRECONDITION_FAILED', 'LOCKED', 'UNSUPPORTED_METHOD', 'TOO_LARGE', 'INSUFFICIENT_STORAGE', 'RATE_LIMITED',
  'REDIRECT', 'PARTIAL_FAILURE', 'HTTP_ERROR', 'SERVER_ERROR', 'BAD_RESPONSE', 'NETWORK', 'TIMEOUT', 'TLS_ERROR', 'FILE_ERROR', 'UNKNOWN',
]);

const transportError = (code: SyncDavErrorCode, message: string, meta?: { [K in keyof SyncDavMeta]?: SyncDavMeta[K] | null } | null) =>
  new SyncTransportError({
    code,
    message,
    status: meta?.status ?? null,
    serverDate: meta?.serverDate ?? null,
    serverTime: meta?.serverTime ?? null,
  });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const numberOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** 外掛 reject 的錯誤 → SyncTransportError（Capacitor 的錯誤物件：message、code、data） */
export function fromPluginError(error: unknown): SyncTransportError {
  if (error instanceof SyncTransportError) return error;
  const e = isRecord(error) || error instanceof Error ? (error as unknown as Record<string, unknown>) : {};
  const rawCode = typeof e.code === 'string' ? e.code : '';
  const code: SyncDavErrorCode = PLUGIN_CODES.has(rawCode as SyncDavErrorCode) ? (rawCode as SyncDavErrorCode) : 'UNKNOWN';
  const rawMessage = typeof e.message === 'string' && e.message ? e.message : String(error);
  const message = code === 'UNKNOWN' && rawCode && rawCode !== 'UNKNOWN' ? `${rawCode}: ${rawMessage}` : rawMessage;
  const data = isRecord(e.data) ? e.data : {};
  return transportError(code, message, {
    status: numberOrNull(data.status),
    serverDate: stringOrNull(data.serverDate),
    serverTime: numberOrNull(data.serverTime),
  });
}

/** 外掛成功時的 status、serverDate、serverTime；格式不對時丟 BAD_RESPONSE */
function metaOf(result: unknown): SyncDavMeta {
  if (!isRecord(result) || typeof result.status !== 'number') throw transportError('BAD_RESPONSE', 'WebDav plugin returned an unexpected value');
  return { status: result.status, serverDate: stringOrNull(result.serverDate), serverTime: numberOrNull(result.serverTime) };
}

export function createPhoneSyncTransport(connection: SyncDavConnection, plugin: PhoneWebDav): SyncTransport {
  const credentials = {
    ...(connection.username !== undefined ? { username: connection.username } : {}),
    ...(connection.password !== undefined ? { password: connection.password } : {}),
  };

  /** 1. 路徑：送出前先擋（不通過時丟 PATH_NOT_ALLOWED，外掛不會被呼叫） */
  const checkPath = (path: unknown, label = 'Path'): string => {
    const normalized = normalizeSyncDavPath(path);
    if (!normalized) throw transportError('PATH_NOT_ALLOWED', `${label} must be inside /LifeSync/`);
    return normalized;
  };
  /** 2. 網址：用戶填的網址 + 路徑（網址不能用時丟 INVALID_ARGUMENT） */
  const urlFor = (normalized: string): string => {
    const url = resolveSyncDavUrl(connection.url, normalized);
    if (!url) throw transportError('INVALID_ARGUMENT', 'url must be an absolute http(s) URL without a username, password, query or #fragment');
    return url;
  };
  const requestFor = (path: unknown): { path: string; request: WebDavRequest } => {
    const normalized = checkPath(path);
    return { path: normalized, request: { url: urlFor(normalized), ...credentials } };
  };

  /** 呼叫外掛；reject 一律轉成 SyncTransportError */
  const call = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      throw fromPluginError(error);
    }
  };

  /** 外掛的項目 → SyncTransport 的項目；不在用戶填的網址底下、或不在 /LifeSync/ 底下時回傳 null */
  const toEntry = (item: unknown): SyncDavEntry | null => {
    if (!isRecord(item) || typeof item.url !== 'string' || typeof item.isDir !== 'boolean') return null;
    const raw = item as unknown as WebDavEntry;
    const path = entryPathFromUrl(connection.url, raw.url, raw.isDir);
    if (!path) return null;
    const name = path.replace(/\/$/, '').split('/').pop() ?? '';
    if (!name) return null;
    const size = numberOrNull(raw.size);
    return {
      name,
      path,
      isDir: raw.isDir,
      size: raw.isDir ? null : size !== null && Number.isSafeInteger(size) && size >= 0 ? size : null,
      lastModified: numberOrNull(raw.lastModified),
      etag: stringOrNull(raw.etag),
      contentType: stringOrNull(raw.contentType),
    };
  };

  /** COPY/MOVE 的來源、目的地檢查（同電腦版） */
  const copyMoveRequest = (op: 'copy' | 'move', path: string, destination: string, overwrite: boolean | undefined) => {
    const source = checkPath(path);
    const target = checkPath(destination, 'Destination');
    if (isProtectedSyncDavFolder(target)) throw transportError('PATH_NOT_ALLOWED', `Cannot replace the protected folder ${target}`);
    if (isProtectedSyncDavFolder(source)) throw transportError('PATH_NOT_ALLOWED', `Cannot delete, copy or move the protected folder ${source}`);
    const galleryRefusal = checkGalleryWrite(op, source, target, overwrite === true);
    if (galleryRefusal) throw transportError('PATH_NOT_ALLOWED', galleryRefusal);
    return { url: urlFor(source), ...credentials, destination: urlFor(target), overwrite: overwrite === true };
  };

  // 每個方法都是 async：檢查不通過時回傳被拒絕的 Promise（不在呼叫當下丟錯），和電腦版一樣
  return {
    async list(path) {
      const { request } = requestFor(path);
      const result = await call(() => plugin.list(request));
      const meta = metaOf(result);
      if (!Array.isArray(result.items)) throw transportError('BAD_RESPONSE', 'WebDav list returned no items', meta);
      return { ...meta, items: result.items.map(toEntry).filter((entry): entry is SyncDavEntry => entry !== null) };
    },
    async stat(path) {
      const { request } = requestFor(path);
      const result = await call(() => plugin.stat(request));
      const meta = metaOf(result);
      const item = toEntry(result.item);
      if (!item) throw transportError('BAD_RESPONSE', 'PROPFIND returned no usable entry', meta);
      return { ...meta, item };
    },
    async mkcol(path) {
      const { request } = requestFor(path);
      return metaOf(await call(() => plugin.mkcol(request)));
    },
    async get(path, options) {
      const { request } = requestFor(path);
      let maxBytes = DEFAULT_MAX_GET_BYTES;
      if (options?.maxBytes !== undefined) {
        if (typeof options.maxBytes !== 'number' || !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) {
          throw transportError('INVALID_ARGUMENT', 'maxBytes must be a non-negative integer');
        }
        maxBytes = Math.min(options.maxBytes, PHONE_MAX_GET_BYTES);
      }
      const result = await call(() => plugin.getText({ ...request, encoding: 'base64', maxBytes }));
      const meta = metaOf(result);
      if (typeof result.data !== 'string') throw transportError('BAD_RESPONSE', 'WebDav getText returned no data', meta);
      let data: Uint8Array;
      try {
        data = base64ToBytes(result.data);
      } catch {
        throw transportError('BAD_RESPONSE', 'WebDav getText returned data that is not base64', meta);
      }
      if (data.byteLength > maxBytes) throw transportError('TOO_LARGE', `File is more than maxBytes (${maxBytes})`, meta);
      return { ...meta, data, size: data.byteLength, etag: stringOrNull(result.etag), lastModified: numberOrNull(result.lastModified) };
    },
    async put(path, data, options) {
      const { request } = requestFor(path);
      if (!(data instanceof Uint8Array)) throw transportError('INVALID_ARGUMENT', 'data must be a Uint8Array');
      const encoded = bytesToBase64(data);
      const result = await call(() =>
        plugin.putText({ ...request, data: encoded, encoding: 'base64', ...(options?.contentType ? { contentType: options.contentType } : {}) }),
      );
      return { ...metaOf(result), bytes: data.byteLength };
    },
    async copy(path, destination, options) {
      const request = copyMoveRequest('copy', path, destination, options?.overwrite);
      return metaOf(await call(() => plugin.copy(request)));
    },
    async move(path, destination, options) {
      const request = copyMoveRequest('move', path, destination, options?.overwrite);
      return metaOf(await call(() => plugin.move(request)));
    },
    async delete(path) {
      const normalized = checkPath(path);
      if (isProtectedSyncDavFolder(normalized)) throw transportError('PATH_NOT_ALLOWED', `Cannot delete, copy or move the protected folder ${normalized}`);
      const galleryRefusal = checkGalleryWrite('delete', normalized, null, false);
      if (galleryRefusal) throw transportError('PATH_NOT_ALLOWED', galleryRefusal);
      const request = { url: urlFor(normalized), ...credentials };
      return metaOf(await call(() => plugin.delete(request)));
    },
  };
}
