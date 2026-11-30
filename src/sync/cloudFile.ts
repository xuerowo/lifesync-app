// 同步核心：雲端檔 /LifeSync/sync/<deviceId>.lsync 的格式（加密、解密、讀明文檔頭）。
//
// 檔案 = 明文檔頭 + 加密內容。加密內容沿用 src/utils/crypto.ts 的格式（PBKDF2-SHA256 十萬次、AES-256-GCM）：
//   salt(16) | iv(12) | 密文 + 驗證碼(16)
// 加密前的內容是 JSON；新寫的檔先用 gzip 壓縮再加密（約小 6 倍，同步時上傳、下載都快很多）。
// 同一台在程式開著的期間沿用同一個 salt（每次 IV 都是新的），金鑰只要算一次（src/utils/crypto.ts 的 reuseSalt）。
// 明文檔頭不用主密碼就能讀：列出雲端檔時就能知道是哪組資料、哪台裝置、第幾次存檔、格式版本，
// 也才分得出「主密碼不對」「另一組資料」「檔案壞了或上傳到一半」（第 1 階段計畫草稿 S1-5、第 1 階段計畫修訂 A4）。
//
// 檔頭的位元組（多位元組整數一律 big-endian）：
//   0   5  'LSYNC'（ASCII）
//   5   1  檔頭版本（目前 1；比這個新的讀不懂，回 LSYNC_HEADER_TOO_NEW）
//   6   2  檔頭其餘部分的長度 N（從第 8 個位元組算到檢查碼結束）
//   8   2  檔案格式：1 = 資料格式版本 1、內容沒壓縮（舊檔，仍然讀得懂）；
//          2 以上 = 內容先 gzip 壓縮再加密，資料格式版本（_sync.formatVersion）是這個值減 1。
//          舊版程式只認得 1，讀到 2 會照「資料格式比這個程式新」處理：跳過那個檔、提示要更新，不會讀錯
//   10  4  PBKDF2 次數（目前固定 100000）
//   14  8  存檔序號（_sync.saveNo，不超過 2^53-1）
//   22  4  加密內容的長度（位元組）
//   26  …  dataSetId、deviceId、寫檔時的 HLC（_sync.clock）：各是 1 個位元組的長度 + ASCII
//   …   …  （同一個檔頭版本以後要加欄位時加在這裡；讀的一方略過看不懂的部分）
//   8+N-32  32  SHA-256 檢查碼：檔頭（檢查碼之前的部分）+ 加密內容
//   8+N 起  加密內容
// - 有記加密內容的長度，所以上傳到一半（檔案變短）一定是 LSYNC_TRUNCATED
// - 有檢查碼，所以檔案任何地方壞掉都是 LSYNC_CORRUPT；檢查碼對、但 AES-GCM 驗證失敗，才是主密碼不對
// - 解密後再核對內容裡的 _sync 和檔頭一致（檔頭沒有加密，被改過時這裡會發現）
// 純 TypeScript（加密用 WebCrypto，電腦版畫面和 Android WebView 都有），手機和電腦共用。

import { DECRYPT_FAILED, decryptBytes, encryptData } from '../utils/crypto.ts';
import { isHlc } from './hlc.ts';
import type { Hlc } from './hlc.ts';
import { isDataSetId, isDeviceId } from './model.ts';
import type { CloudDoc, DataSetId, DeviceId } from './model.ts';
import { SYNC_FORMAT_VERSION, SYNC_META_KEY } from './format.ts';
import { LOCAL_ONLY_TOP } from './schema.ts';

export const LSYNC_MAGIC = 'LSYNC';
export const LSYNC_HEADER_VERSION = 1;
/** src/utils/crypto.ts 用的 PBKDF2 次數（那裡固定是十萬次） */
export const LSYNC_PBKDF2_ITERATIONS = 100000;

const MAGIC_BYTES = Array.from(LSYNC_MAGIC, (ch) => ch.charCodeAt(0));
const PREFIX_LENGTH = 8;
const FIXED_FIELDS_LENGTH = 2 + 4 + 8 + 4;
const DIGEST_LENGTH = 32;
/** 加密內容最短的長度：salt 16 + iv 12 + 驗證碼 16（內容是空的時候） */
export const LSYNC_MIN_PAYLOAD = 16 + 12 + 16;
const MAX_U32 = 0xffffffff;
/** 檔頭「檔案格式」欄位是 1 時：沒壓縮的舊檔 */
const PLAIN_FILE_FORMAT = 1;
/** 解壓縮後最多多大（防止壞掉或惡意的檔解開後大到吃光記憶體）；正常的資料遠小於這個 */
export const LSYNC_MAX_PLAIN_BYTES = 256 * 1024 * 1024;

/**
 * 讀雲端檔失敗的原因（固定的代碼，畫面和同步流程照它決定怎麼處理）：
 * - LSYNC_NOT_LSYNC：開頭不是 'LSYNC'，不是這種檔案
 * - LSYNC_TRUNCATED：檔案比檔頭說的短（上傳或下載到一半）
 * - LSYNC_CORRUPT：檔頭格式不對、檢查碼不對、檔案比檔頭說的長、解密後解壓縮失敗或解開後太大、內容不是正確的資料
 * - LSYNC_HEADER_TOO_NEW：檔頭版本比這個程式新
 * - LSYNC_FORMAT_TOO_NEW：資料格式版本比這個程式新（要更新程式）
 * - LSYNC_UNSUPPORTED_KDF：PBKDF2 次數不是這個程式支援的
 * - LSYNC_DIFFERENT_DATA_SET：檔案屬於另一組資料（dataSetId 不同）
 * - LSYNC_WRONG_PASSWORD：檔案完整，但主密碼不對
 * - LSYNC_HEADER_MISMATCH：解密後內容裡的 _sync 和明文檔頭對不上（檔頭被改過）
 */
export type LsyncErrorCode =
  | 'LSYNC_NOT_LSYNC'
  | 'LSYNC_TRUNCATED'
  | 'LSYNC_CORRUPT'
  | 'LSYNC_HEADER_TOO_NEW'
  | 'LSYNC_FORMAT_TOO_NEW'
  | 'LSYNC_UNSUPPORTED_KDF'
  | 'LSYNC_DIFFERENT_DATA_SET'
  | 'LSYNC_WRONG_PASSWORD'
  | 'LSYNC_HEADER_MISMATCH';

export class LsyncError extends Error {
  readonly code: LsyncErrorCode;
  constructor(code: LsyncErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LsyncError';
    this.code = code;
  }
}

/** 是不是讀雲端檔失敗的錯誤（可以指定代碼） */
export function isLsyncError(err: unknown, code?: LsyncErrorCode): err is LsyncError {
  return err instanceof LsyncError && (code === undefined || err.code === code);
}

/** 明文檔頭 */
export interface LsyncHeader {
  headerVersion: number;
  /** 資料格式版本（_sync.formatVersion；不是檔頭裡原本的欄位值，見檔案開頭的說明） */
  formatVersion: number;
  /** 內容有沒有先 gzip 壓縮再加密 */
  compressed: boolean;
  iterations: number;
  dataSetId: DataSetId;
  deviceId: DeviceId;
  saveNo: number;
  /** 寫檔時這台的 HLC（_sync.clock） */
  clock: Hlc;
  /** 加密內容從第幾個位元組開始（＝檔頭長度） */
  payloadOffset: number;
  payloadLength: number;
}

interface ParsedHeader {
  header: LsyncHeader;
  /** 檢查碼從第幾個位元組開始 */
  digestOffset: number;
}

function fail(code: LsyncErrorCode, message: string, cause?: unknown): never {
  throw new LsyncError(code, message, cause === undefined ? undefined : { cause });
}

const toBytes = (bytes: Uint8Array | ArrayBuffer): Uint8Array => (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));

/** 解析明文檔頭並檢查檔案長度；不需要主密碼，不驗檢查碼 */
function parseHeader(b: Uint8Array): ParsedHeader {
  for (let i = 0; i < Math.min(b.length, MAGIC_BYTES.length); i++) {
    if (b[i] !== MAGIC_BYTES[i]) fail('LSYNC_NOT_LSYNC', '不是 LifeSync 同步檔');
  }
  if (b.length < PREFIX_LENGTH) fail('LSYNC_TRUNCATED', '同步檔不完整（檔頭被截斷）');
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const headerVersion = b[5];
  if (headerVersion === 0) fail('LSYNC_CORRUPT', '同步檔的檔頭版本不正確');
  if (headerVersion > LSYNC_HEADER_VERSION) fail('LSYNC_HEADER_TOO_NEW', `同步檔的檔頭版本 ${headerVersion} 比這個程式新`);
  const bodyLength = view.getUint16(6);
  if (bodyLength < FIXED_FIELDS_LENGTH + 3 + DIGEST_LENGTH) fail('LSYNC_CORRUPT', '同步檔的檔頭長度不正確');
  const payloadOffset = PREFIX_LENGTH + bodyLength;
  if (b.length < payloadOffset) fail('LSYNC_TRUNCATED', '同步檔不完整（檔頭被截斷）');
  const digestOffset = payloadOffset - DIGEST_LENGTH;

  let at = PREFIX_LENGTH;
  const fileFormat = view.getUint16(at);
  const iterations = view.getUint32(at + 2);
  const saveHi = view.getUint32(at + 6);
  const saveLo = view.getUint32(at + 10);
  const payloadLength = view.getUint32(at + 14);
  at += FIXED_FIELDS_LENGTH;
  const readString = (): string => {
    if (at >= digestOffset) fail('LSYNC_CORRUPT', '同步檔的檔頭欄位不完整');
    const len = b[at];
    if (at + 1 + len > digestOffset) fail('LSYNC_CORRUPT', '同步檔的檔頭欄位不完整');
    let s = '';
    for (let i = at + 1; i < at + 1 + len; i++) {
      if (b[i] < 0x21 || b[i] > 0x7e) fail('LSYNC_CORRUPT', '同步檔的檔頭欄位有不合法的字元');
      s += String.fromCharCode(b[i]);
    }
    at += 1 + len;
    return s;
  };
  const dataSetId = readString();
  const deviceId = readString();
  const clock = readString();

  if (saveHi > 0x1fffff) fail('LSYNC_CORRUPT', '同步檔的存檔序號不正確');
  const saveNo = saveHi * 2 ** 32 + saveLo;
  if (fileFormat === 0 || iterations === 0) fail('LSYNC_CORRUPT', '同步檔的檔頭欄位不正確');
  const compressed = fileFormat !== PLAIN_FILE_FORMAT;
  const formatVersion = compressed ? fileFormat - 1 : fileFormat;
  if (!isDataSetId(dataSetId) || !isDeviceId(deviceId) || !isHlc(clock)) fail('LSYNC_CORRUPT', '同步檔的檔頭欄位不正確');
  if (payloadLength < LSYNC_MIN_PAYLOAD) fail('LSYNC_CORRUPT', '同步檔的加密內容長度不正確');

  const expected = payloadOffset + payloadLength;
  if (b.length < expected) fail('LSYNC_TRUNCATED', '同步檔不完整（加密內容被截斷）');
  if (b.length > expected) fail('LSYNC_CORRUPT', '同步檔比檔頭說的長');

  return {
    header: { headerVersion, formatVersion, compressed, iterations, dataSetId, deviceId, saveNo, clock, payloadOffset, payloadLength },
    digestOffset,
  };
}

/**
 * 讀明文檔頭（不需要主密碼）。會檢查檔頭格式和檔案長度（被截斷時丟 LSYNC_TRUNCATED），
 * 但不驗檢查碼；要確定內容沒壞，用 decodeLsync。
 * 失敗時丟 LsyncError（LSYNC_NOT_LSYNC、LSYNC_TRUNCATED、LSYNC_CORRUPT、LSYNC_HEADER_TOO_NEW）。
 */
export function peekHeader(bytes: Uint8Array | ArrayBuffer): LsyncHeader {
  return parseHeader(toBytes(bytes)).header;
}

/** 檢查碼：檔頭（檢查碼之前）+ 加密內容 的 SHA-256 */
async function digestOf(b: Uint8Array, digestOffset: number, payloadOffset: number): Promise<Uint8Array> {
  const input = new Uint8Array(digestOffset + (b.length - payloadOffset));
  input.set(b.subarray(0, digestOffset), 0);
  input.set(b.subarray(payloadOffset), digestOffset);
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', input));
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** encodeLsync 前檢查：只上傳該上傳的東西，檔頭要的值都正確 */
function checkDocForUpload(doc: CloudDoc): void {
  if (!isPlainObject(doc)) throw new TypeError('encodeLsync: doc 必須是物件');
  for (const key of LOCAL_ONLY_TOP) {
    if (key !== SYNC_META_KEY && Object.prototype.hasOwnProperty.call(doc, key)) {
      throw new TypeError(`encodeLsync: 只屬於這台的欄位 ${key} 不能上傳`);
    }
  }
  const meta: unknown = doc[SYNC_META_KEY];
  if (!isPlainObject(meta)) throw new TypeError('encodeLsync: 缺少 _sync');
  if (Object.prototype.hasOwnProperty.call(meta, 'base')) throw new TypeError('encodeLsync: _sync.base 只在本機，不能上傳');
  const { formatVersion, dataSetId, deviceId, saveNo, clock } = meta;
  if (!Number.isInteger(formatVersion) || (formatVersion as number) < 1 || (formatVersion as number) > 0xfffe) {
    throw new TypeError(`encodeLsync: formatVersion 不正確：${String(formatVersion)}`);
  }
  if (!isDataSetId(dataSetId)) throw new TypeError(`encodeLsync: dataSetId 不正確：${String(dataSetId)}`);
  if (!isDeviceId(deviceId)) throw new TypeError(`encodeLsync: deviceId 不正確：${String(deviceId)}`);
  if (!Number.isSafeInteger(saveNo) || (saveNo as number) < 0) throw new TypeError(`encodeLsync: saveNo 不正確：${String(saveNo)}`);
  if (!isHlc(clock)) throw new TypeError(`encodeLsync: clock 不是 HLC：${String(clock)}`);
}

/** 整段資料流讀成一個 Uint8Array；超過 limit 時丟 RangeError */
async function readAll(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new RangeError('too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** gzip 壓縮（CompressionStream：電腦版畫面、主程序、Android WebView 都有） */
async function gzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return readAll(stream, Number.MAX_SAFE_INTEGER);
}

/** gzip 解壓縮；不是 gzip、或解開後超過 LSYNC_MAX_PLAIN_BYTES 時丟 LSYNC_CORRUPT */
async function gunzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await readAll(stream, LSYNC_MAX_PLAIN_BYTES);
  } catch (e) {
    if (e instanceof RangeError) fail('LSYNC_CORRUPT', '同步檔解壓縮後太大', e);
    fail('LSYNC_CORRUPT', '同步檔的內容解壓縮失敗', e);
  }
}

/**
 * 把要上傳的內容（資料 + _sync，不含 base 和只屬於這台的欄位）壓縮、加密成雲端檔。
 * 檔頭的值取自 doc._sync。內容不合規則時丟 TypeError（程式寫錯，不是使用者的問題）。
 */
export async function encodeLsync(doc: CloudDoc, password: string): Promise<Uint8Array<ArrayBuffer>> {
  checkDocForUpload(doc);
  const meta = doc[SYNC_META_KEY];
  const packed = await gzip(new TextEncoder().encode(JSON.stringify(doc)));
  const payload = new Uint8Array(await encryptData(packed, password, { reuseSalt: true }));
  if (payload.length > MAX_U32) throw new RangeError('encodeLsync: 內容太大');

  const strings = [meta.dataSetId, meta.deviceId, meta.clock];
  const bodyLength = FIXED_FIELDS_LENGTH + strings.reduce((n, s) => n + 1 + s.length, 0) + DIGEST_LENGTH;
  const payloadOffset = PREFIX_LENGTH + bodyLength;
  const out = new Uint8Array(payloadOffset + payload.length);
  const view = new DataView(out.buffer);
  MAGIC_BYTES.forEach((byte, i) => (out[i] = byte));
  out[5] = LSYNC_HEADER_VERSION;
  view.setUint16(6, bodyLength);
  let at = PREFIX_LENGTH;
  view.setUint16(at, meta.formatVersion + 1); // 壓縮過的檔：檔案格式 = 資料格式版本 + 1
  view.setUint32(at + 2, LSYNC_PBKDF2_ITERATIONS);
  view.setUint32(at + 6, Math.floor(meta.saveNo / 2 ** 32));
  view.setUint32(at + 10, meta.saveNo % 2 ** 32);
  view.setUint32(at + 14, payload.length);
  at += FIXED_FIELDS_LENGTH;
  for (const s of strings) {
    out[at] = s.length;
    for (let i = 0; i < s.length; i++) out[at + 1 + i] = s.charCodeAt(i);
    at += 1 + s.length;
  }
  out.set(payload, payloadOffset);
  out.set(await digestOf(out, at, payloadOffset), at);
  return out;
}

export interface DecodeLsyncOptions {
  /** 這台目前的資料組代號：檔案屬於別組時丟 LSYNC_DIFFERENT_DATA_SET（不必先解密）。不給就不檢查 */
  expectDataSetId?: DataSetId;
}

/**
 * 解開雲端檔。依序檢查：檔頭格式與長度 → 檢查碼 → 格式版本 → PBKDF2 次數 → 資料組 → 主密碼 → 解壓縮（壓縮過的檔）→ 內容與檔頭一致。
 * 失敗時丟 LsyncError，代碼見 LsyncErrorCode。
 */
export async function decodeLsync(
  bytes: Uint8Array | ArrayBuffer,
  password: string,
  options: DecodeLsyncOptions = {},
): Promise<{ header: LsyncHeader; doc: CloudDoc }> {
  const b = toBytes(bytes);
  const { header, digestOffset } = parseHeader(b);
  const digest = await digestOf(b, digestOffset, header.payloadOffset);
  for (let i = 0; i < DIGEST_LENGTH; i++) {
    if (digest[i] !== b[digestOffset + i]) fail('LSYNC_CORRUPT', '同步檔已損壞（檢查碼不符）');
  }
  if (header.formatVersion > SYNC_FORMAT_VERSION) {
    fail('LSYNC_FORMAT_TOO_NEW', `同步檔的資料格式版本 ${header.formatVersion} 比這個程式新，請更新程式`);
  }
  if (header.iterations !== LSYNC_PBKDF2_ITERATIONS) fail('LSYNC_UNSUPPORTED_KDF', `不支援的 PBKDF2 次數：${header.iterations}`);
  if (options.expectDataSetId !== undefined && header.dataSetId !== options.expectDataSetId) {
    fail('LSYNC_DIFFERENT_DATA_SET', '同步檔屬於另一組資料');
  }

  let plain: Uint8Array<ArrayBuffer>;
  try {
    plain = await decryptBytes(b.subarray(header.payloadOffset), password);
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === DECRYPT_FAILED) fail('LSYNC_WRONG_PASSWORD', '主密碼不正確', e);
    throw e;
  }
  if (header.compressed) plain = await gunzip(plain);

  let doc: unknown;
  try {
    doc = JSON.parse(new TextDecoder().decode(plain));
  } catch (e) {
    fail('LSYNC_CORRUPT', '同步檔的內容不是正確的資料', e);
  }
  const meta = isPlainObject(doc) ? doc[SYNC_META_KEY] : undefined;
  if (!isPlainObject(meta)) fail('LSYNC_CORRUPT', '同步檔的內容缺少 _sync');
  const m = meta as Record<string, unknown>;
  if (
    m.formatVersion !== header.formatVersion ||
    m.dataSetId !== header.dataSetId ||
    m.deviceId !== header.deviceId ||
    m.saveNo !== header.saveNo ||
    m.clock !== header.clock
  ) {
    fail('LSYNC_HEADER_MISMATCH', '同步檔的檔頭和內容對不上');
  }
  return { header, doc: doc as CloudDoc };
}
