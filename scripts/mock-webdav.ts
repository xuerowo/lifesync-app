// 本機測試用的 WebDAV 伺服器（假的雲端）：手機版和電腦沙盒的雲端測試都連它，不碰真正的雲端。
//   npm run mock-webdav                       → 在系統暫存資料夾建一個新的空資料夾來放「雲端檔案」
//   npm run mock-webdav -- --port 8765        → 指定連接埠（預設 8765）
//   npm run mock-webdav -- --root <資料夾>     → 沿用之前的資料夾（必須在系統暫存資料夾裡面）
//   npm run mock-webdav -- --no-copy-move     → COPY、MOVE 一律回 501，用來測「雲端不支援時」的替代做法
// 模擬器裡的 App 用 http://10.0.2.2:<port>/ 連到這台電腦的 127.0.0.1。
// 只聽 127.0.0.1：不對區網開放（開放的話 Windows 防火牆會跳出詢問；實體手機連線是之後的階段）。
// 帳號密碼是寫死的測試值（下面的 MOCK_USERNAME、MOCK_PASSWORD），不是任何真實帳號。
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { fileURLToPath } from 'url';

/** 測試用帳號密碼（假的，只給這個本機伺服器用） */
export const MOCK_USERNAME = 'lifesync-test';
export const MOCK_PASSWORD = 'mock-only-not-a-real-password';
export const DEFAULT_PORT = 8765;
/** 只聽本機；這個伺服器不提供改成其他位址的選項 */
export const LISTEN_HOST = '127.0.0.1';

export interface MockWebDavOptions {
  /** 測試用資料夾；裡面的 dav/ 是「雲端」的根目錄，staging/ 放上傳到一半的檔案。必須在系統暫存資料夾裡面 */
  root: string;
  /** 0 = 由系統挑一個空的連接埠 */
  port?: number;
  username?: string;
  password?: string;
  /** false：COPY、MOVE 回 501（模擬不支援伺服器端複製、改名的雲端） */
  allowCopyMove?: boolean;
  /** 每個請求記一行（方法、路徑、狀態碼；不含帳號密碼） */
  log?: (line: string) => void;
}

export interface MockWebDavServer {
  /** 例如 http://127.0.0.1:8765/ */
  url: string;
  port: number;
  /** 「雲端」根目錄在這台電腦上的位置 */
  davDir: string;
  close: () => Promise<void>;
}

/** path.relative 的結果是不是在外面（注意「..abc」這種名字其實在裡面） */
const isOutside = (rel: string) => rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);

/** 測試資料夾一定要在系統暫存資料夾裡面，避免不小心把專案的 data\ 或 %APPDATA% 當成雲端來讀寫 */
export function assertInsideTempDir(dir: string, tempDir: string = os.tmpdir()): string {
  const resolved = path.resolve(dir);
  const base = path.resolve(tempDir);
  const rel = path.relative(base, resolved);
  if (!rel || isOutside(rel)) {
    throw new Error(`測試資料夾必須在系統暫存資料夾（${base}）裡面：${resolved}`);
  }
  return resolved;
}

// Windows 檔名不能用的字元（: 還會變成 NTFS 的替代資料流），以及控制字元
const BAD_NAME_CHARS = /[<>:"|?*\\/]/;
const hasControlChar = (s: string) => [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

/**
 * 網址路徑 → 「雲端」根目錄裡的相對路徑片段。不合法（..、Windows 不能用的字元、編碼錯誤）時回傳 null。
 * 結尾的斜線不影響結果（/a/ 和 /a 是同一個）。
 */
export function urlPathToSegments(urlPath: string): string[] | null {
  const segments: string[] = [];
  for (const raw of urlPath.split('/')) {
    if (raw === '') continue;
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (seg === '.' || seg === '..' || BAD_NAME_CHARS.test(seg) || hasControlChar(seg) || seg.endsWith('.') || seg.endsWith(' ')) return null;
    segments.push(seg);
  }
  return segments;
}

/** 片段 → 網址路徑（每段各自編碼；資料夾結尾加斜線） */
export function segmentsToHref(segments: string[], isDir: boolean): string {
  const p = '/' + segments.map((s) => encodeURIComponent(s)).join('/');
  return isDir && segments.length > 0 ? p + '/' : p;
}

const xmlEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const etagOf = (st: fs.Stats) => `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;

function propResponse(segments: string[], st: fs.Stats): string {
  const isDir = st.isDirectory();
  const props = [
    `<d:resourcetype>${isDir ? '<d:collection/>' : ''}</d:resourcetype>`,
    `<d:getlastmodified>${st.mtime.toUTCString()}</d:getlastmodified>`,
    isDir ? '' : `<d:getcontentlength>${st.size}</d:getcontentlength>`,
    isDir ? '' : `<d:getetag>${xmlEscape(etagOf(st))}</d:getetag>`,
    isDir ? '' : '<d:getcontenttype>application/octet-stream</d:getcontenttype>',
  ].join('');
  return (
    `<d:response><d:href>${xmlEscape(segmentsToHref(segments, isDir))}</d:href>` +
    `<d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
  );
}

const statOrNull = async (p: string) => fs.promises.stat(p).catch(() => null);

export async function startMockWebDav(options: MockWebDavOptions): Promise<MockWebDavServer> {
  const root = assertInsideTempDir(options.root);
  const davDir = path.join(root, 'dav');
  const stagingDir = path.join(root, 'staging');
  await fs.promises.mkdir(davDir, { recursive: true });
  await fs.promises.mkdir(stagingDir, { recursive: true });
  const username = options.username ?? MOCK_USERNAME;
  const password = options.password ?? MOCK_PASSWORD;
  const allowCopyMove = options.allowCopyMove ?? true;
  const log = options.log ?? (() => {});
  const expectedAuth = Buffer.from('Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64'));

  const toFsPath = (segments: string[]) => path.join(davDir, ...segments);

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<number> => {
    const send = (status: number, body = '', headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Length': Buffer.byteLength(body).toString(), ...headers });
      res.end(body);
      return status;
    };

    const given = Buffer.from(req.headers.authorization ?? '');
    if (given.length !== expectedAuth.length || !crypto.timingSafeEqual(given, expectedAuth)) {
      req.resume();
      return send(401, 'Unauthorized', { 'WWW-Authenticate': 'Basic realm="LifeSync mock WebDAV", charset="UTF-8"' });
    }

    const requestUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? LISTEN_HOST}`);
    const segments = urlPathToSegments(requestUrl.pathname);
    if (!segments) {
      req.resume();
      return send(400, 'Bad path');
    }
    const target = toFsPath(segments);
    const method = (req.method ?? '').toUpperCase();

    switch (method) {
      case 'OPTIONS':
        return send(200, '', {
          DAV: '1',
          Allow: 'OPTIONS, PROPFIND, MKCOL, GET, HEAD, PUT, DELETE' + (allowCopyMove ? ', COPY, MOVE' : ''),
        });

      case 'PROPFIND': {
        req.resume();
        const depth = (req.headers.depth ?? '1').toString().toLowerCase();
        if (depth !== '0' && depth !== '1') return send(403, 'Depth infinity is not supported');
        const st = await statOrNull(target);
        if (!st) return send(404, 'Not Found');
        const parts = [propResponse(segments, st)];
        if (depth === '1' && st.isDirectory()) {
          const names = (await fs.promises.readdir(target)).sort();
          for (const name of names) {
            const childStat = await statOrNull(path.join(target, name));
            if (childStat) parts.push(propResponse([...segments, name], childStat));
          }
        }
        const body = `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">${parts.join('')}</d:multistatus>`;
        return send(207, body, { 'Content-Type': 'application/xml; charset=utf-8' });
      }

      case 'MKCOL': {
        req.resume();
        if (segments.length === 0 || (await statOrNull(target))) return send(405, 'Already exists');
        const parent = await statOrNull(path.dirname(target));
        if (!parent?.isDirectory()) return send(409, 'Parent collection does not exist');
        await fs.promises.mkdir(target);
        return send(201);
      }

      case 'GET':
      case 'HEAD': {
        req.resume();
        const st = await statOrNull(target);
        if (!st) return send(404, 'Not Found');
        if (st.isDirectory()) {
          return send(200, method === 'HEAD' ? '' : (await fs.promises.readdir(target)).sort().join('\n'), {
            'Content-Type': 'text/plain; charset=utf-8',
          });
        }
        res.writeHead(200, {
          'Content-Length': st.size.toString(),
          'Content-Type': 'application/octet-stream',
          'Last-Modified': st.mtime.toUTCString(),
          ETag: etagOf(st),
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          await pipeline(fs.createReadStream(target), res);
        }
        return 200;
      }

      case 'PUT': {
        if (segments.length === 0) {
          req.resume();
          return send(405, 'Cannot PUT to the root collection');
        }
        const existing = await statOrNull(target);
        if (existing?.isDirectory()) {
          req.resume();
          return send(405, 'Target is a collection');
        }
        const parent = await statOrNull(path.dirname(target));
        if (!parent?.isDirectory()) {
          req.resume();
          return send(409, 'Parent collection does not exist');
        }
        // 先寫到「雲端」以外的暫存檔，完整收到才換上去：上傳到一半斷線時，原本的檔案不受影響
        const staging = path.join(stagingDir, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.part`);
        try {
          await pipeline(req, fs.createWriteStream(staging));
          await fs.promises.rename(staging, target);
        } catch (error) {
          await fs.promises.rm(staging, { force: true });
          throw error;
        }
        return send(existing ? 204 : 201);
      }

      case 'DELETE': {
        req.resume();
        if (segments.length === 0) return send(403, 'Cannot delete the root collection');
        if (!(await statOrNull(target))) return send(404, 'Not Found');
        await fs.promises.rm(target, { recursive: true, force: true });
        return send(204);
      }

      case 'COPY':
      case 'MOVE': {
        req.resume();
        if (!allowCopyMove) return send(501, `${method} is turned off (--no-copy-move)`);
        const destinationHeader = req.headers.destination;
        if (typeof destinationHeader !== 'string' || !destinationHeader) return send(400, 'Missing Destination');
        let destinationUrl: URL;
        try {
          destinationUrl = new URL(destinationHeader, requestUrl);
        } catch {
          return send(400, 'Bad Destination');
        }
        // 目的地在別台伺服器（RFC 4918 9.8.5：502）
        if (destinationUrl.host !== requestUrl.host) return send(502, 'Destination is on another server');
        const destSegments = urlPathToSegments(destinationUrl.pathname);
        if (!destSegments || destSegments.length === 0 || segments.length === 0) return send(403, 'Bad Destination');
        const source = await statOrNull(target);
        if (!source) return send(404, 'Not Found');
        const destination = toFsPath(destSegments);
        const rel = path.relative(target, destination);
        if (!rel) return send(403, 'Source and destination are the same');
        if (!isOutside(rel)) return send(409, 'Destination is inside the source');
        const destParent = await statOrNull(path.dirname(destination));
        if (!destParent?.isDirectory()) return send(409, 'Destination parent does not exist');
        const overwrite = (req.headers.overwrite ?? 'T').toString().toUpperCase() !== 'F';
        const destExists = !!(await statOrNull(destination));
        if (destExists && !overwrite) return send(412, 'Destination exists and Overwrite is F');
        if (destExists) await fs.promises.rm(destination, { recursive: true, force: true });
        if (method === 'MOVE') {
          await fs.promises.rename(target, destination);
        } else {
          await fs.promises.cp(target, destination, { recursive: true, preserveTimestamps: true });
        }
        return send(destExists ? 204 : 201);
      }

      default:
        req.resume();
        return send(501, `${method} is not implemented`);
    }
  };

  const server = http.createServer((req, res) => {
    const started = Date.now();
    handle(req, res)
      .then((status) => log(`${req.method} ${req.url} -> ${status} (${Date.now() - started} ms)`))
      .catch((error: unknown) => {
        // 用戶端中途斷線（例如手機那邊讀到一半就不要了）不是伺服器的錯
        const aborted = (error as NodeJS.ErrnoException)?.code === 'ERR_STREAM_PREMATURE_CLOSE' || req.destroyed;
        log(`${req.method} ${req.url} -> ${aborted ? 'aborted by client' : `500 ${error instanceof Error ? error.message : String(error)}`}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Internal error');
        } else {
          res.destroy();
        }
      });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? DEFAULT_PORT, LISTEN_HOST, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : (options.port ?? DEFAULT_PORT);
  return {
    url: `http://${LISTEN_HOST}:${port}/`,
    port,
    davDir,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/** 命令列參數 */
export function parseArgs(argv: string[]): { port: number; root: string | null; allowCopyMove: boolean } {
  let port = DEFAULT_PORT;
  let root: string | null = null;
  let allowCopyMove = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port') {
      port = Number(argv[++i]);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port 要是 0～65535 的整數');
    } else if (arg === '--root') {
      root = argv[++i] ?? null;
      if (!root) throw new Error('--root 後面要接資料夾');
    } else if (arg === '--no-copy-move') {
      allowCopyMove = false;
    } else {
      throw new Error(`不認得的參數：${arg}`);
    }
  }
  return { port, root, allowCopyMove };
}

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const root = args.root ?? (await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lifesync-mock-webdav-')));
  const server = await startMockWebDav({
    root,
    port: args.port,
    allowCopyMove: args.allowCopyMove,
    log: (line) => console.log(`${new Date().toISOString()} ${line}`),
  });
  console.log(`本機測試 WebDAV 伺服器：${server.url}（模擬器裡用 http://10.0.2.2:${server.port}/）`);
  console.log(`帳號 ${MOCK_USERNAME}／密碼 ${MOCK_PASSWORD}（測試值）`);
  console.log(`雲端檔案放在：${server.davDir}`);
  if (!args.allowCopyMove) console.log('COPY、MOVE 已關閉（一律回 501）');
  const stop = () => {
    server.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
};

// 只有直接執行時才跑（測試 import 這個檔案時不跑）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
