// 本機測試用的 WebDAV 伺服器（假的雲端）：手機版和電腦沙盒的雲端測試都連它，不碰真正的雲端。
//   npm run mock-webdav                       → 在系統暫存資料夾建一個新的空資料夾來放「雲端檔案」
//   npm run mock-webdav -- --port 8765        → 指定連接埠（預設 8765）
//   npm run mock-webdav -- --root <資料夾>     → 沿用之前的資料夾（必須在系統暫存資料夾裡面）
//   npm run mock-webdav -- --no-copy-move     → COPY、MOVE 一律回 501，用來測「雲端不支援時」的替代做法
//   npm run mock-webdav -- --ignore-overwrite → COPY、MOVE 不理 Overwrite: F，照樣蓋掉目的地（模擬不守規矩的雲端）
// 故障注入（測試出錯時 App 怎麼處理；可以重複、混用。程式裡用 faults 選項或 server.faults.add()）：
//   --cut-put <位元組數>          每次 PUT 收到這麼多內容後就切斷連線（模擬上傳到一半斷線）
//   --fail <方法>[:once]          這個方法回 500（加 :once 只有第一次），例如 --fail MOVE:once
//   --hide <路徑>                 PROPFIND 列資料夾內容時不列出這個項目（GET 照樣拿得到）
//   --latency <毫秒>              每個請求都延遲這麼久再處理
//   --redirect <路徑>=<網址>      這個路徑一律回 302 轉到指定網址（測 App 不會跟著轉到別的主機）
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
  /** 每個請求一筆結構化的紀錄（測試檢查「從來沒有蓋掉、刪掉不該動的檔」用） */
  onRequest?: (entry: MockRequestEntry) => void;
  /** true：COPY、MOVE 不理 Overwrite: F，目的地已存在也照樣蓋掉（模擬不守規矩的雲端） */
  ignoreOverwrite?: boolean;
  /** 一開始就生效的故障（之後還可以用 server.faults.add() 加） */
  faults?: FaultRule[];
}

/** onRequest 收到的一筆紀錄 */
export interface MockRequestEntry {
  method: string;
  /** 解碼後的路徑（開頭有斜線、結尾沒有斜線）；路徑不合法時是原本的網址路徑 */
  path: string;
  /** COPY、MOVE 的目的地（解碼後的路徑）；其他方法或沒給時 null */
  destination: string | null;
  /** Overwrite 標頭原樣；沒送時 null */
  overwrite: string | null;
  /** 處理前 path 存不存在 */
  targetExisted: boolean;
  /** 處理前目的地存不存在（COPY、MOVE 才有，其他 null） */
  destinationExisted: boolean | null;
  /** 狀態碼，或故障切斷連線時的說明 */
  status: number | string;
}

/**
 * 故障的內容：
 * - cut：切斷連線。PUT 是收到至少 afterBytes 個位元組的內容後切斷（內容不足就在收完時切斷），不回應、不存檔；
 *   GET 是送出標頭和前 afterBytes 個位元組後切斷；其他方法收到請求就切斷。
 * - status：直接回這個狀態碼（例如 500），不做任何事。
 * - delay：等 ms 毫秒再照常處理（可以和其他故障同時生效）。
 * - redirect：回 3xx（預設 302）加 Location，叫用戶端轉去別的網址；伺服器自己不會連過去。
 * - hide：PROPFIND 列資料夾內容（Depth: 1）時不列出符合 path 的項目；直接存取那個項目照常可以。
 */
export type FaultAction =
  | { type: 'cut'; afterBytes: number }
  | { type: 'status'; status: number; body?: string }
  | { type: 'delay'; ms: number }
  | { type: 'redirect'; location: string; status?: 301 | 302 | 303 | 307 | 308 }
  | { type: 'hide' };

export interface FaultRule {
  /** 只對這個方法生效（不分大小寫）；不填 = 所有方法。hide 只看 PROPFIND，填了也不影響 */
  method?: string;
  /**
   * 只對這個路徑生效；不填 = 所有路徑（hide 一定要填）。
   * 字串：解碼後完全相同才算，結尾斜線不影響（'/sync/a b' 和 '/sync/a%20b/' 一樣）。
   * RegExp：拿解碼後、開頭有斜線、結尾沒有斜線的路徑來比對，例如 /^\/sync\/.*\.tmp$/。
   */
  path?: string | RegExp;
  /** 生效幾次後自動移除；不填 = 一直生效 */
  times?: number;
  action: FaultAction;
}

export interface FaultHandle {
  /** 到目前為止生效了幾次 */
  readonly fired: number;
  /** 移除這個故障（已經自動移除的再呼叫也沒關係） */
  remove: () => void;
}

export interface FaultController {
  add: (rule: FaultRule) => FaultHandle;
  /** 移除所有故障 */
  clear: () => void;
  /** 還在生效的故障 */
  list: () => FaultRule[];
}

export interface MockWebDavServer {
  /** 例如 http://127.0.0.1:8765/ */
  url: string;
  port: number;
  /** 「雲端」根目錄在這台電腦上的位置 */
  davDir: string;
  /** 故障注入：加、移除、列出故障 */
  faults: FaultController;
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

/** 片段 → 故障比對用的路徑（解碼、開頭有斜線、結尾沒有斜線） */
const faultPathOf = (segments: string[]) => '/' + segments.join('/');

interface ActiveFault {
  rule: FaultRule;
  fired: number;
  /** null = 一直生效 */
  remaining: number | null;
  matchesPath: (faultPath: string) => boolean;
}

function checkFaultRule(rule: FaultRule): (faultPath: string) => boolean {
  const { action } = rule;
  const isCount = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  if (rule.times !== undefined && !(isCount(rule.times) && rule.times > 0)) throw new Error('故障的 times 要是正整數');
  if (action.type === 'cut' && !isCount(action.afterBytes)) throw new Error('cut 的 afterBytes 要是 0 以上的整數');
  if (action.type === 'delay' && !isCount(action.ms)) throw new Error('delay 的 ms 要是 0 以上的整數');
  if (action.type === 'status' && !(Number.isInteger(action.status) && action.status >= 100 && action.status <= 599)) {
    throw new Error('status 的狀態碼要是 100～599');
  }
  if (action.type === 'redirect') {
    try {
      new URL(action.location);
    } catch {
      throw new Error(`redirect 的網址要是完整網址：${action.location}`);
    }
  }
  if (action.type === 'hide' && rule.path === undefined) throw new Error('hide 一定要指定 path');
  const rulePath = rule.path;
  if (rulePath === undefined) return () => true;
  if (rulePath instanceof RegExp) return (p) => rulePath.test(p);
  const segments = urlPathToSegments(rulePath);
  if (!segments) throw new Error(`故障的路徑不合法：${rulePath}`);
  const wanted = faultPathOf(segments);
  return (p) => p === wanted;
}

function createFaultController(initial: FaultRule[]): {
  controller: FaultController;
  /** 找出符合的故障（只是找，不算生效） */
  match: (method: string, faultPath: string, types: FaultAction['type'][]) => ActiveFault[];
  /** 算一次生效；times 用完就移除 */
  fire: (fault: ActiveFault) => void;
} {
  let active: ActiveFault[] = [];
  const fire = (fault: ActiveFault) => {
    fault.fired++;
    if (fault.remaining !== null && --fault.remaining <= 0) active = active.filter((f) => f !== fault);
  };
  const controller: FaultController = {
    add: (rule) => {
      const fault: ActiveFault = { rule, fired: 0, remaining: rule.times ?? null, matchesPath: checkFaultRule(rule) };
      active.push(fault);
      return {
        get fired() {
          return fault.fired;
        },
        remove: () => {
          active = active.filter((f) => f !== fault);
        },
      };
    },
    clear: () => {
      active = [];
    },
    list: () => active.map((f) => f.rule),
  };
  for (const rule of initial) controller.add(rule);
  const match = (method: string, faultPath: string, types: FaultAction['type'][]) =>
    active.filter(
      (f) =>
        types.includes(f.rule.action.type) &&
        (f.rule.action.type === 'hide' || !f.rule.method || f.rule.method.toUpperCase() === method) &&
        f.matchesPath(faultPath),
    );
  return { controller, match, fire };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
  const onRequest = options.onRequest ?? null;
  const ignoreOverwrite = options.ignoreOverwrite ?? false;
  const faults = createFaultController(options.faults ?? []);
  const expectedAuth = Buffer.from('Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64'));

  const toFsPath = (segments: string[]) => path.join(davDir, ...segments);

  // 回傳狀態碼，或故障切斷連線時的說明（給 log 用）
  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<number | string> => {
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

    // 故障注入：先延遲，再看有沒有要直接回應或切斷的
    const requestPath = faultPathOf(segments);
    for (const fault of faults.match(method, requestPath, ['delay'])) {
      faults.fire(fault);
      if (fault.rule.action.type === 'delay') await sleep(fault.rule.action.ms);
    }
    const [terminal] = faults.match(method, requestPath, ['status', 'redirect', 'cut']);
    // PUT、GET 的切斷要到真的開始傳內容時才算生效（例如檔案不存在、回 404 時不算）
    let cutFault: ActiveFault | null = null;
    let cutAfter: number | null = null;
    if (terminal) {
      const action = terminal.rule.action;
      if (action.type !== 'cut' || (method !== 'PUT' && method !== 'GET')) faults.fire(terminal);
      if (action.type === 'status') {
        req.resume();
        return send(action.status, action.body ?? `Injected fault: ${action.status}`);
      }
      if (action.type === 'redirect') {
        req.resume();
        return send(action.status ?? 302, '', { Location: action.location });
      }
      if (action.type === 'cut') {
        if (method !== 'PUT' && method !== 'GET') {
          req.socket.destroy();
          return 'connection cut (fault)';
        }
        cutFault = terminal;
        cutAfter = action.afterBytes;
      }
    }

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
            const hidden = faults.match(method, faultPathOf([...segments, name]), ['hide']);
            if (hidden.length > 0) {
              hidden.forEach(faults.fire);
              continue;
            }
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
        } else if (cutFault && cutAfter !== null) {
          // 故障：只送前面一段就切斷（標頭說的長度是完整的，用戶端會發現少了）
          faults.fire(cutFault);
          const handleFile = await fs.promises.open(target, 'r');
          let partial: Buffer;
          try {
            partial = Buffer.alloc(Math.min(cutAfter, st.size));
            await handleFile.read(partial, 0, partial.length, 0);
          } finally {
            await handleFile.close();
          }
          await new Promise<void>((resolve) => res.write(partial, () => resolve()));
          res.destroy();
          return `connection cut after ${partial.length} bytes of the response (fault)`;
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
        if (cutFault && cutAfter !== null) {
          // 故障：收到一段內容後切斷連線，不回應、不存檔
          faults.fire(cutFault);
          const afterBytes = cutAfter;
          const received = await new Promise<number>((resolve) => {
            let count = 0;
            const cut = () => {
              req.socket.destroy();
              resolve(count);
            };
            if (afterBytes === 0) return cut();
            req.on('data', (chunk: Buffer) => {
              count += chunk.length;
              if (count >= afterBytes) cut();
            });
            req.on('end', cut);
            req.on('close', () => resolve(count));
          });
          return `connection cut after ${received} bytes of the upload (fault)`;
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
        const overwrite = ignoreOverwrite || (req.headers.overwrite ?? 'T').toString().toUpperCase() !== 'F';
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

  /** 處理前先看目標和目的地在不在（給 onRequest） */
  const describe = async (req: http.IncomingMessage) => {
    const requestUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? LISTEN_HOST}`);
    const segments = urlPathToSegments(requestUrl.pathname);
    const method = (req.method ?? '').toUpperCase();
    let destination: string | null = null;
    let destinationExisted: boolean | null = null;
    if ((method === 'COPY' || method === 'MOVE') && typeof req.headers.destination === 'string') {
      try {
        const destSegments = urlPathToSegments(new URL(req.headers.destination, requestUrl).pathname);
        if (destSegments) {
          destination = faultPathOf(destSegments);
          destinationExisted = !!(await statOrNull(toFsPath(destSegments)));
        }
      } catch {
        destination = null;
      }
    }
    const overwriteHeader = req.headers.overwrite;
    return {
      method,
      path: segments ? faultPathOf(segments) : requestUrl.pathname,
      destination,
      overwrite: typeof overwriteHeader === 'string' ? overwriteHeader : null,
      targetExisted: segments ? !!(await statOrNull(toFsPath(segments))) : false,
      destinationExisted,
    };
  };

  const server = http.createServer((req, res) => {
    const started = Date.now();
    const described = onRequest ? describe(req) : null;
    // 先看完目標在不在才處理（不然 PUT 可能已經寫好了）
    (described ? described.then(() => handle(req, res)) : handle(req, res))
      .then(async (status) => {
        log(`${req.method} ${req.url} -> ${status} (${Date.now() - started} ms)`);
        if (described && onRequest) onRequest({ ...(await described), status });
      })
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
    faults: faults.controller,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

export interface MockWebDavArgs {
  port: number;
  root: string | null;
  allowCopyMove: boolean;
  ignoreOverwrite: boolean;
  faults: FaultRule[];
}

/** 命令列參數 */
export function parseArgs(argv: string[]): MockWebDavArgs {
  let port = DEFAULT_PORT;
  let root: string | null = null;
  let allowCopyMove = true;
  let ignoreOverwrite = false;
  const faults: FaultRule[] = [];
  const valueOf = (flag: string, i: number) => {
    const value = argv[i];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} 後面要接值`);
    return value;
  };
  const countOf = (flag: string, value: string) => {
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n)) throw new Error(`${flag} 要是 0 以上的整數`);
    return n;
  };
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
    } else if (arg === '--ignore-overwrite') {
      ignoreOverwrite = true;
    } else if (arg === '--cut-put') {
      faults.push({ method: 'PUT', action: { type: 'cut', afterBytes: countOf(arg, valueOf(arg, ++i)) } });
    } else if (arg === '--fail') {
      const match = /^([A-Za-z]+)(:once)?$/.exec(valueOf(arg, ++i));
      if (!match) throw new Error('--fail 的寫法是 <方法> 或 <方法>:once，例如 MOVE:once');
      faults.push({ method: match[1].toUpperCase(), ...(match[2] ? { times: 1 } : {}), action: { type: 'status', status: 500 } });
    } else if (arg === '--hide') {
      faults.push({ path: valueOf(arg, ++i), action: { type: 'hide' } });
    } else if (arg === '--latency') {
      faults.push({ action: { type: 'delay', ms: countOf(arg, valueOf(arg, ++i)) } });
    } else if (arg === '--redirect') {
      const value = valueOf(arg, ++i);
      const at = value.indexOf('=');
      if (at <= 0) throw new Error('--redirect 的寫法是 <路徑>=<網址>');
      faults.push({ path: value.slice(0, at), action: { type: 'redirect', location: value.slice(at + 1) } });
    } else {
      throw new Error(`不認得的參數：${arg}`);
    }
  }
  // 先檢查一次格式（路徑、網址不對時在啟動前就報錯）
  for (const rule of faults) checkFaultRule(rule);
  return { port, root, allowCopyMove, ignoreOverwrite, faults };
}

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const root = args.root ?? (await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lifesync-mock-webdav-')));
  const server = await startMockWebDav({
    root,
    port: args.port,
    allowCopyMove: args.allowCopyMove,
    ignoreOverwrite: args.ignoreOverwrite,
    faults: args.faults,
    log: (line) => console.log(`${new Date().toISOString()} ${line}`),
  });
  console.log(`本機測試 WebDAV 伺服器：${server.url}（模擬器裡用 http://10.0.2.2:${server.port}/）`);
  console.log(`帳號 ${MOCK_USERNAME}／密碼 ${MOCK_PASSWORD}（測試值）`);
  console.log(`雲端檔案放在：${server.davDir}`);
  if (!args.allowCopyMove) console.log('COPY、MOVE 已關閉（一律回 501）');
  if (args.ignoreOverwrite) console.log('COPY、MOVE 不理 Overwrite: F（會蓋掉目的地）');
  if (args.faults.length > 0) console.log(`已開啟 ${args.faults.length} 個故障注入（說明見 scripts/mock-webdav.ts 開頭）`);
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
