// 電腦版所有 WebDAV 連線的唯一入口（手機同步設計第 8 節「連線對象防護」、
// 第 1 階段計畫修訂 A10）。tests/guardedWebdav.test.ts 確認 createClient 只在這個檔案出現。
//
// - 正式模式（安裝版，沒有設 LIFESYNC_DATA_DIR）：完全照舊，createClient(url, { username, password })，
//   不加任何 agent 或其他選項。
// - 沙盒、測試模式（設了 LIFESYNC_DATA_DIR）：只准連本機（src/shared/hostGuard.ts 的 isLoopbackHost）。
//   1. 一開始的網址：建立連線前檢查，不准就丟 HostNotAllowedError，什麼都不送。
//   2. 重新導向的每一站：webdav 5.9.0 有 httpAgent／httpsAgent 時，會給 node-fetch 3.3.2 一個「依網址挑 agent」的函式
//      （webdav/dist/node/request.js getFetchOptions），node-fetch 每一站都呼叫它（node-fetch/src/request.js
//      getNodeRequestOptions），轉址時把同一個函式帶到下一站（node-fetch/src/index.js 的 requestOptions.agent）。
//      所以兩種 agent 都換成會檢查的版本：真正建立連線（createConnection）前檢查這一站的主機，
//      不准就回錯誤，連線不會建立。http 轉 https 也走得到（兩個 agent 都有檢查）。
//      檢查的是 Node 真正要連的主機（options.host，來自 WHATWG URL 解析過的網址），不是原始字串。
//   被擋下時 node-fetch 丟 FetchError，code 是 HOST_NOT_ALLOWED（node-fetch 會把底層錯誤的 code 複製過來）。
// - 新同步（sync-dav）另用 createSyncDavClient：同樣靠 agent，但整個用戶端只准一條連線，等於完全不跟著轉址
//   （Android 外掛也不跟）。舊雲端不受影響。
import http from 'http';
import https from 'https';
import type { Duplex } from 'stream';
import { createClient } from 'webdav';
import type { WebDAVClient } from 'webdav';
import { checkConnection, HostNotAllowedError, isLoopbackHost } from '../src/shared/hostGuard.ts';

/** passthrough：照舊，不限主機；loopback-only：沙盒、測試，只准連本機 */
export type GuardMode = 'passthrough' | 'loopback-only';

/** 設了 LIFESYNC_DATA_DIR（沙盒、測試）就只准連本機 */
export function guardModeFromEnv(env: NodeJS.ProcessEnv = process.env): GuardMode {
  return env.LIFESYNC_DATA_DIR ? 'loopback-only' : 'passthrough';
}

export interface DavCredentials {
  username?: string;
  password?: string;
}

type ConnectCallback = (err: Error | null, stream: Duplex) => void;

/** 這一站要連的主機（http.request 把 WHATWG URL 的 hostname 放在 host；IPv6 沒有方括號） */
const hostOfConnection = (options: http.ClientRequestArgs): string => String(options.host ?? options.hostname ?? '');

function refuse(options: http.ClientRequestArgs, callback: ConnectCallback | undefined): undefined {
  const error = new HostNotAllowedError(`Host not allowed in the sandbox: ${hostOfConnection(options)}`);
  // Agent 的 createConnection 可以用 callback 回報錯誤（不回傳 socket）；請求會收到 error 事件，什麼都不送出
  if (callback) {
    callback(error, undefined as unknown as Duplex);
    return undefined;
  }
  throw error;
}

/** 只准連本機的 http agent */
export class LoopbackOnlyHttpAgent extends http.Agent {
  createConnection(options: http.ClientRequestArgs, callback?: ConnectCallback): Duplex | null | undefined {
    if (options.socketPath || !isLoopbackHost(hostOfConnection(options))) return refuse(options, callback);
    return super.createConnection(options, callback);
  }
}

/** 只准連本機的 https agent */
export class LoopbackOnlyHttpsAgent extends https.Agent {
  createConnection(options: http.ClientRequestArgs, callback?: ConnectCallback): Duplex | null | undefined {
    if (options.socketPath || !isLoopbackHost(hostOfConnection(options))) return refuse(options, callback);
    return super.createConnection(options, callback);
  }
}

/** 新同步拒絕跟著重新導向時的錯誤代號（node-fetch 會把它複製到 FetchError.code） */
export const REDIRECT_REFUSED = 'REDIRECT_REFUSED';

/**
 * 新同步（sync-dav）用的一對 agent：整個用戶端只准建立一條連線。
 * sync-dav 每個請求都建立新的用戶端，帳密用 Basic（webdav 的 AuthType.Password，不會為了 Digest 再送一次），
 * agent 也沒開 keepAlive（每個請求一條新連線），所以第二條連線一定是 node-fetch 在跟著 3xx 轉址。
 * 在建立連線前就擋下，轉址的目的地（就算是同一台主機的別的路徑）一個位元組都收不到。
 * Android 的外掛本來就不跟著轉址；這讓電腦版一樣（/LifeSync/ 的路徑檢查只做在第一站）。
 * http 轉 https 也擋得到：兩個 agent 共用同一個計數。沙盒模式另外照樣只准本機。
 */
function singleConnectionAgents(loopbackOnly: boolean): { httpAgent: http.Agent; httpsAgent: https.Agent } {
  let used = false;
  const take = (options: http.ClientRequestArgs, callback: ConnectCallback | undefined): boolean => {
    if (!used) {
      used = true;
      return true;
    }
    const error = Object.assign(new Error(`Redirect refused: ${hostOfConnection(options)}`), { code: REDIRECT_REFUSED });
    if (callback) callback(error, undefined as unknown as Duplex);
    else throw error;
    return false;
  };
  const HttpBase: typeof http.Agent = loopbackOnly ? LoopbackOnlyHttpAgent : http.Agent;
  const HttpsBase: typeof https.Agent = loopbackOnly ? LoopbackOnlyHttpsAgent : https.Agent;
  class SingleHttpAgent extends HttpBase {
    createConnection(options: http.ClientRequestArgs, callback?: ConnectCallback): Duplex | null | undefined {
      if (!take(options, callback)) return undefined;
      return super.createConnection(options, callback);
    }
  }
  class SingleHttpsAgent extends HttpsBase {
    createConnection(options: http.ClientRequestArgs, callback?: ConnectCallback): Duplex | null | undefined {
      if (!take(options, callback)) return undefined;
      return super.createConnection(options, callback);
    }
  }
  return { httpAgent: new SingleHttpAgent(), httpsAgent: new SingleHttpsAgent() };
}

function clientWithAgents(url: string, { username, password }: DavCredentials, agents: { httpAgent: http.Agent; httpsAgent: https.Agent }) {
  return createClient(url, { username, password, httpAgent: agents.httpAgent, httpsAgent: agents.httpsAgent });
}

/**
 * 建立 WebDAV 用戶端。帳號、密碼裡有中文或全形字時 createClient 會丟錯（照舊），沙盒裡主機不准時丟 HostNotAllowedError，
 * 所以要在 try 裡面呼叫。
 */
export function createGuardedClient(
  url: string,
  { username, password }: DavCredentials,
  mode: GuardMode = guardModeFromEnv(),
): WebDAVClient {
  if (mode === 'passthrough') {
    // 安裝版：和改版前完全相同的呼叫，不加 agent 或其他選項（tests/guardedWebdav.test.ts 檢查）
    return createClient(url, { username, password });
  }
  checkConnection(url, isLoopbackHost);
  return clientWithAgents(url, { username, password }, { httpAgent: new LoopbackOnlyHttpAgent(), httpsAgent: new LoopbackOnlyHttpsAgent() });
}

/**
 * 新同步（electron/syncDavHandlers.ts）專用：每次請求建一個，只准一條連線（不跟著轉址），沙盒裡另外只准本機。
 * 只有新同步開著才會用到；舊的雲端備份仍走 createGuardedClient，安裝版路徑完全不變。
 */
export function createSyncDavClient(url: string, credentials: DavCredentials, mode: GuardMode = guardModeFromEnv()): WebDAVClient {
  if (mode === 'loopback-only') checkConnection(url, isLoopbackHost);
  return clientWithAgents(url, credentials, singleConnectionAgents(mode === 'loopback-only'));
}
