// 位元組 ↔ base64：手機版經過原生外掛傳二進位資料（存檔點、雲端上的同步檔）時用。
// 只用 btoa/atob（瀏覽器、WebView、Node 都有），不 import 任何 Node 專用的東西。

/** 一次轉多少個位元組（String.fromCharCode 的參數個數有上限） */
const CHUNK = 0x8000;

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK)));
  }
  return btoa(parts.join(''));
}

/** 不是合法的 base64 時丟 TypeError（中間的空白、換行可以有） */
export function base64ToBytes(text: string): Uint8Array {
  if (typeof text !== 'string') throw new TypeError('base64 data must be a string');
  let binary: string;
  try {
    binary = atob(text.replace(/[\s]+/g, ''));
  } catch {
    throw new TypeError('Not valid base64');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
