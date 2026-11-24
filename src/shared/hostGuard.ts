// 連線對象防護的主機規則（手機同步設計第 8 節「連線對象防護」）。
//
// 照 Android 的 android/app/src/main/java/com/lifesync/app/webdav/ConnectionGuard.kt 移植，規則相同：
// - isAllowedTestHost：Android 測試版准連的主機（localhost、127.0.0.1、10.*、172.16–31.*、192.168.*）。
// - isLoopbackHost：電腦版沙盒准連的主機，只有本機（localhost、127.0.0.1）；本機測試伺服器只聽 127.0.0.1
//   （第 1 階段計畫修訂 A10）。
// tests/hostGuard.test.ts 直接讀 Kotlin 測試檔裡的表格來比對，兩邊規則改了其中一邊，測試會失敗。
//
// 判斷的一律是「真正會連的主機」：Node（node-fetch、http.request）用 WHATWG URL 解析網址，
// 所以這裡也用 WHATWG URL 解析後的 hostname，而不是對原始字串做比對。
// WHATWG URL 會把 `167772674`、`0xa.0.2.2`、`127.1`、`10.0.2.2.`、全形數字這類寫法改成標準的 IPv4。
// 傳入的是網址字串時（一開始的網址、COPY/MOVE 的目的地），另外要求「寫的主機」本來就是標準寫法，
// 否則一律拒絕，和 Android 一樣不接受這些寫法（只會更嚴，不會更鬆）。
// 重新導向的每一站只拿得到解析過的主機（electron/guardedWebdav.ts），照解析後真正會連的主機判斷。
// IPv6 一律不准（包括 `::ffff:10.0.2.2`；WHATWG URL 不會把它轉成 IPv4，所以這點比 Android 嚴）。
//
// 這個檔案不 import 任何 Node 或瀏覽器專用的東西（URL 兩邊都有），主程序和畫面都能用。

/** 連線對象不被允許：請求沒有送出。code 和 Android 外掛的錯誤代號相同 */
export class HostNotAllowedError extends Error {
  readonly code = 'HOST_NOT_ALLOWED';
  constructor(message: string) {
    super(message);
    this.name = 'HostNotAllowedError';
  }
}

const IPV4 = /^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$/;

/** 標準寫法的 IPv4（四段十進位、每段 0～255、沒有多餘的 0）；不是的話回傳 null */
export function parseIpv4(host: string): number[] | null {
  const match = IPV4.exec(host);
  if (!match) return null;
  const octets = match.slice(1, 5).map(Number);
  return octets.every((n) => n >= 0 && n <= 255) ? octets : null;
}

/** Android 測試版准連的主機（同 ConnectionGuard.isAllowedTestHost）；host 要是解析過的主機名稱 */
export function isAllowedTestHost(host: string): boolean {
  if (host === 'localhost') return true;
  const octets = parseIpv4(host);
  if (!octets) return false;
  const [a, b] = octets;
  if (octets.join('.') === '127.0.0.1') return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/** 電腦版沙盒准連的主機：只有本機 */
export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1';
}

/** 網址開頭到第一個 / ? # \ 之前（帳號密碼、主機、連接埠） */
const AUTHORITY = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#\\]*)/;

/**
 * 網址字串裡「寫的」主機（去掉帳號密碼和連接埠、轉小寫）；格式不是 scheme://authority 時回傳 null。
 * 只用來確認寫法是標準的（和解析結果相同），不拿來決定連哪裡。
 */
export function writtenHostOf(url: string): string | null {
  const match = AUTHORITY.exec(url);
  if (!match) return null;
  const authority = match[1].slice(match[1].lastIndexOf('@') + 1);
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    return end < 0 ? null : authority.slice(0, end + 1).toLowerCase();
  }
  const colon = authority.indexOf(':');
  return (colon < 0 ? authority : authority.slice(0, colon)).toLowerCase();
}

/**
 * 解析網址；不是 http、https 的絕對網址時回傳 null。字串會先去掉前後空白。
 * @param strictHost true：主機的寫法和解析結果不同（非標準寫法，例如 `127.1`、`0x7f.0.0.1`、結尾多一點、全形字）也回傳 null
 */
export function parseHttpUrl(url: string | URL, { strictHost = false }: { strictHost?: boolean } = {}): URL | null {
  let parsed: URL;
  const raw = typeof url === 'string' ? url.trim() : null;
  try {
    parsed = new URL(raw ?? (url as URL).href);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (strictHost && raw !== null && writtenHostOf(raw) !== parsed.hostname) return null;
  return parsed;
}

/** Node 真正會連的主機（WHATWG URL 的 hostname；IPv6 保留方括號）；網址不是 http(s) 時回傳 null */
export function connectHostOf(url: string | URL): string | null {
  return parseHttpUrl(url)?.hostname ?? null;
}

/**
 * 送出前的檢查；不通過就丟 HostNotAllowedError（同 ConnectionGuard.check）。
 * @param isAllowedHost null = 不限主機（正式版連用戶填的雲端）；有限制時，網址字串的主機還必須是標準寫法
 * @param destination COPY、MOVE 的目的地：一律要和 url 同一個伺服器（協定、主機、連接埠都相同）
 */
export function checkConnection(
  url: string | URL,
  isAllowedHost: ((host: string) => boolean) | null,
  destination?: string | URL | null,
): void {
  const strictHost = isAllowedHost !== null;
  const parsed = parseHttpUrl(url, { strictHost });
  if (!parsed) throw new HostNotAllowedError(strictHost ? 'Not an absolute http(s) URL with a plainly written host' : 'Not an absolute http(s) URL');
  if (isAllowedHost && !isAllowedHost(parsed.hostname)) {
    throw new HostNotAllowedError(`Host not allowed in this build: ${parsed.hostname}`);
  }
  if (destination !== undefined && destination !== null) {
    const dest = parseHttpUrl(destination, { strictHost });
    if (!dest) throw new HostNotAllowedError('Destination is not an absolute http(s) URL');
    // URL.port 在預設連接埠時是空字串，所以 http://h/ 和 http://h:80/ 視為相同
    if (dest.protocol !== parsed.protocol || dest.hostname !== parsed.hostname || dest.port !== parsed.port) {
      throw new HostNotAllowedError(`Destination must be on the same server as the request: ${dest.hostname}`);
    }
    if (isAllowedHost && !isAllowedHost(dest.hostname)) {
      throw new HostNotAllowedError(`Destination host not allowed in this build: ${dest.hostname}`);
    }
  }
}
