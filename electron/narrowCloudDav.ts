// 很窄的 WebDAV 動作：「清掉沒用到的圖片」（electron/unusedImagesMain.ts）連用戶雲端時用的。
// 新同步的 sync-dav 碰不到根目錄和 /gallery/（src/shared/syncDav.ts 的路徑檢查不放寬）；這裡另外有一條很窄的路，
// 由呼叫的人傳進 allow：每個動作只准固定的幾種路徑，送出前就擋，不符合的丟 PATH_NOT_ALLOWED。
// 連線一律用新同步的 createSyncDavClient（只准一條連線＝不跟著轉址；沙盒裡另外只准本機），每個請求建一個新的。
// 這個檔案刻意不 import electron，能直接在 Node（Vitest）中測試。
import type { WebDAVClient } from 'webdav';
import type { DavCredentials, GuardMode } from './guardedWebdav.ts';
import { decodedSegments, errorInfoOf, parsePropfind, readBody, send } from './syncDavHandlers.ts';
import type { ParsedItem, Prepared } from './syncDavHandlers.ts';
import { checkConnection, isLoopbackHost, parseHttpUrl } from '../src/shared/hostGuard.ts';
import type { SyncDavConnection, SyncDavErrorInfo, SyncDavOp } from '../src/shared/syncDav.ts';

/** 雲端列出來的一個項目（名稱是解碼過的檔名或資料夾名，不含路徑） */
export interface CleanupListEntry {
  name: string;
  isDir: boolean;
  /** 位元組數；資料夾或伺服器沒給時 null */
  size: number | null;
  /** 伺服器給的 ETag（沒給時 null 或沒有這欄） */
  etag?: string | null;
  /** 伺服器給的最後修改時間（毫秒；沒給時 null 或沒有這欄） */
  lastModified?: number | null;
}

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
 * allow 決定每個動作能碰哪些路徑（「清掉沒用到的圖片」在 electron/unusedImagesMain.ts 傳入很窄的規則）。
 */
export function createCleanupDav(connection: SyncDavConnection, options: DavOptions, allowed: CleanupDavAllow): CleanupDav {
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
    if (!allowed(op, path)) throw davError('PATH_NOT_ALLOWED', `Cleanup cannot ${op} ${path}`);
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

