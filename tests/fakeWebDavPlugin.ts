// 測試用：在 Node 裡模仿 Android 的 WebDAV 外掛（android/.../webdav/WebDavPlugin.kt，型別 src/platform/webdavPlugin.ts），
// 用 Node 的 fetch 真的連本機假雲端（scripts/mock-webdav.ts）。照 Kotlin 那一側的規則：
// - 網址要是完整的 http(s) 網址；連線對象檢查（預設同 Android 測試版：isAllowedTestHost）在送出前做，不通過回 HOST_NOT_ALLOWED；
//   網址帶帳號密碼、# 時 INVALID_ARGUMENT；COPY/MOVE 的目的地一定要在同一台伺服器
// - 不跟著 3xx 轉址（REDIRECT）；失敗的狀態碼照 codeForStatus（同 WebDavErrors.codeForStatus）；DELETE/COPY/MOVE 的 207 算失敗
// - PROPFIND 回應用電腦版的 parsePropfind 解析；項目網址的主機一律換成送出請求的那台；list 不含資料夾本身，stat 取它本身
// - getText 的 maxBytes 預設 8 MB、最多 32 MB；utf8 或 base64
// - 失敗時 reject 的錯誤物件和 Capacitor 的一樣：message、code、data（status、serverDate、serverTime）
// 另外記下每個呼叫（不含密碼），測「路徑不對時外掛一次都沒被呼叫」、「COPY/MOVE 一律送 overwrite」用。
import { parsePropfind } from '../electron/syncDavHandlers.ts';
import type { WebDavEntry, WebDavErrorCode, WebDavMeta, WebDavPlugin, WebDavRequest } from '../src/platform/webdavPlugin.ts';
import { checkConnection, isAllowedTestHost, parseHttpUrl } from '../src/shared/hostGuard.ts';
import { codeForStatus } from '../src/shared/syncDav.ts';
import type { SyncDavOp } from '../src/shared/syncDav.ts';

type PluginMethod = 'list' | 'stat' | 'mkcol' | 'getText' | 'putText' | 'copy' | 'move' | 'delete';

export interface FakeWebDavCall {
  method: PluginMethod;
  /** 呼叫時的參數，去掉 password 和上傳的內容 */
  options: Record<string, unknown>;
}

export type FakeWebDavPlugin = Pick<WebDavPlugin, PluginMethod> & { readonly calls: FakeWebDavCall[] };

const DEFAULT_MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_BYTES_LIMIT = 32 * 1024 * 1024;

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>\n' +
  '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/><d:getcontenttype/></d:prop></d:propfind>';

const OP_OF: Record<PluginMethod, SyncDavOp> = {
  list: 'list',
  stat: 'stat',
  mkcol: 'mkcol',
  getText: 'get',
  putText: 'put',
  copy: 'copy',
  move: 'move',
  delete: 'delete',
};

/** Capacitor 的 reject：錯誤物件帶 code、data */
const pluginError = (code: WebDavErrorCode, message: string, meta?: Partial<WebDavMeta>) =>
  Object.assign(new Error(message), {
    code,
    data: { status: meta?.status ?? null, serverDate: meta?.serverDate ?? null, serverTime: meta?.serverTime ?? null },
  });

const metaOf = (response: Response): WebDavMeta => {
  const serverDate = response.headers.get('date');
  const time = serverDate ? Date.parse(serverDate) : NaN;
  return { status: response.status, serverDate, serverTime: Number.isFinite(time) ? time : null };
};

const segmentsOf = (url: URL) =>
  url.pathname
    .split('/')
    .filter((s) => s !== '')
    .map((s) => decodeURIComponent(s));

const sameSegments = (a: string[], b: string[]) => a.length === b.length && a.every((s, i) => s === b[i]);

export function createFakeWebDavPlugin({
  isAllowedHost = isAllowedTestHost,
  timeoutMs = 20_000,
}: { isAllowedHost?: ((host: string) => boolean) | null; timeoutMs?: number } = {}): FakeWebDavPlugin {
  const calls: FakeWebDavCall[] = [];

  const record = (method: PluginMethod, options: object) => {
    const { password: _password, data: _data, ...rest } = options as Record<string, unknown>;
    calls.push({ method, options: rest });
  };

  /** 同 WebDavClient.parseUrl：先看格式，再看連線對象，再看帳號密碼和 # */
  const parseUrl = (raw: unknown, field = 'url'): URL => {
    if (typeof raw !== 'string' || !raw.trim()) throw pluginError('INVALID_ARGUMENT', `Missing ${field}`);
    const url = parseHttpUrl(raw);
    if (!url) throw pluginError('INVALID_ARGUMENT', `${field} must be an absolute http(s) URL`);
    try {
      checkConnection(raw, isAllowedHost);
    } catch (error) {
      throw pluginError('HOST_NOT_ALLOWED', (error as Error).message);
    }
    if (url.username || url.password) throw pluginError('INVALID_ARGUMENT', `${field} must not contain a username or password`);
    if (url.hash) throw pluginError('INVALID_ARGUMENT', `${field} must not contain a #fragment`);
    return url;
  };

  const authHeader = (options: WebDavRequest): Record<string, string> => {
    if (options.username === undefined && options.password === undefined) return {};
    return { Authorization: 'Basic ' + Buffer.from(`${options.username ?? ''}:${options.password ?? ''}`, 'utf8').toString('base64') };
  };

  /** 送出；2xx 回傳回應（DELETE、COPY、MOVE 的 207 算部分失敗），其他轉成錯誤 */
  const send = async (method: PluginMethod, httpMethod: string, url: URL, options: WebDavRequest, init: { headers?: Record<string, string>; body?: Uint8Array<ArrayBuffer> | string }) => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: httpMethod,
        headers: { ...authHeader(options), ...init.headers },
        ...(init.body !== undefined ? { body: init.body } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const name = (error as { name?: string }).name;
      throw pluginError(name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'NETWORK', (error as Error).message);
    }
    const meta = metaOf(response);
    const op = OP_OF[method];
    const partial = response.status === 207 && (op === 'delete' || op === 'copy' || op === 'move');
    if (response.status < 200 || response.status > 299 || partial) {
      await response.body?.cancel().catch(() => {});
      throw pluginError(codeForStatus(response.status, op) as WebDavErrorCode, `${httpMethod} failed with HTTP ${response.status}`, meta);
    }
    return { response, meta };
  };

  const readAll = async (response: Response, meta: WebDavMeta, maxBytes: number): Promise<Buffer> => {
    const declared = Number(response.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw pluginError('TOO_LARGE', `File is ${declared} bytes, more than maxBytes (${maxBytes})`, meta);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of response.body ?? []) {
        total += chunk.byteLength;
        if (total > maxBytes) throw pluginError('TOO_LARGE', `File is more than maxBytes (${maxBytes})`, meta);
        chunks.push(Buffer.from(chunk));
      }
    } catch (error) {
      if ((error as { code?: string }).code === 'TOO_LARGE') throw error;
      throw pluginError('NETWORK', (error as Error).message, meta);
    }
    if (Number.isFinite(declared) && declared !== total) throw pluginError('NETWORK', `Download ended early (${total} of ${declared} bytes)`, meta);
    return Buffer.concat(chunks, total);
  };

  const propfind = async (method: 'list' | 'stat', options: WebDavRequest) => {
    const url = parseUrl(options.url);
    const { response, meta } = await send(method, 'PROPFIND', url, options, {
      headers: { Depth: method === 'list' ? '1' : '0', 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY,
    });
    let items: Awaited<ReturnType<typeof parsePropfind>>;
    try {
      items = await parsePropfind(await response.text(), url, meta);
    } catch (error) {
      const info = (error as { info?: { code: WebDavErrorCode; message: string } }).info;
      if (info) throw pluginError(info.code, info.message, meta);
      throw pluginError('NETWORK', (error as Error).message, meta);
    }
    const selfSegments = segmentsOf(url);
    const entries = items.map((item) => ({
      entry: {
        name: item.segments[item.segments.length - 1] ?? '',
        // 主機一律用送出請求的那台（同 PropfindParser）
        url: url.origin + '/' + item.segments.map((s) => encodeURIComponent(s)).join('/') + (item.isDir && item.segments.length > 0 ? '/' : ''),
        isDir: item.isDir,
        size: item.size,
        lastModified: item.lastModified,
        etag: item.etag,
        contentType: item.contentType,
      } satisfies WebDavEntry,
      isSelf: sameSegments(item.segments, selfSegments),
    }));
    return { meta, entries };
  };

  const copyOrMove = async (method: 'copy' | 'move', options: Parameters<WebDavPlugin['copy']>[0]) => {
    record(method, options);
    const url = parseUrl(options.url);
    const destination = parseUrl(options.destination, 'destination');
    try {
      checkConnection(url, isAllowedHost, destination);
    } catch (error) {
      throw pluginError('HOST_NOT_ALLOWED', (error as Error).message);
    }
    if (options.overwrite !== undefined && typeof options.overwrite !== 'boolean') throw pluginError('INVALID_ARGUMENT', 'overwrite must be a boolean');
    const { meta } = await send(method, method.toUpperCase(), url, options, {
      headers: { Destination: destination.href, Overwrite: options.overwrite ? 'T' : 'F' },
    });
    return meta;
  };

  return {
    calls,
    async list(options) {
      record('list', options);
      const { meta, entries } = await propfind('list', options);
      return { ...meta, items: entries.filter((e) => !e.isSelf).map((e) => e.entry) };
    },
    async stat(options) {
      record('stat', options);
      const { meta, entries } = await propfind('stat', options);
      const self = entries.find((e) => e.isSelf) ?? entries[0];
      if (!self) throw pluginError('BAD_RESPONSE', 'PROPFIND returned no entries', meta);
      return { ...meta, item: self.entry };
    },
    async mkcol(options) {
      record('mkcol', options);
      return (await send('mkcol', 'MKCOL', parseUrl(options.url), options, {})).meta;
    },
    async getText(options) {
      record('getText', options);
      const url = parseUrl(options.url);
      const encoding = options.encoding ?? 'utf8';
      if (encoding !== 'utf8' && encoding !== 'base64') throw pluginError('INVALID_ARGUMENT', "encoding must be 'utf8' or 'base64'");
      const maxBytes = options.maxBytes ?? DEFAULT_MAX_TEXT_BYTES;
      if (!Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_TEXT_BYTES_LIMIT) {
        throw pluginError('INVALID_ARGUMENT', `maxBytes must be between 0 and ${MAX_TEXT_BYTES_LIMIT}`);
      }
      const { response, meta } = await send('getText', 'GET', url, options, {});
      const bytes = await readAll(response, meta, maxBytes);
      const modified = Date.parse(response.headers.get('last-modified') ?? '');
      return {
        ...meta,
        data: encoding === 'base64' ? bytes.toString('base64') : bytes.toString('utf8'),
        size: bytes.byteLength,
        etag: response.headers.get('etag'),
        lastModified: Number.isFinite(modified) ? modified : null,
      };
    },
    async putText(options) {
      record('putText', options);
      const url = parseUrl(options.url);
      if (typeof options.data !== 'string') throw pluginError('INVALID_ARGUMENT', 'data must be a string');
      const bytes = options.encoding === 'base64' ? Buffer.from(options.data, 'base64') : Buffer.from(options.data, 'utf8');
      const { meta } = await send('putText', 'PUT', url, options, {
        headers: { 'Content-Type': options.contentType ?? 'application/octet-stream' },
        body: new Uint8Array(bytes),
      });
      return { ...meta, bytes: bytes.byteLength };
    },
    copy: (options) => copyOrMove('copy', options),
    move: (options) => copyOrMove('move', options),
    async delete(options) {
      record('delete', options);
      return (await send('delete', 'DELETE', parseUrl(options.url), options, {})).meta;
    },
  };
}
