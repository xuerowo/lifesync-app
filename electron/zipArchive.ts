// 電腦主程序用的 zip 讀寫（手機版第 5 階段 WP3，第 5 階段計畫 D15）。只用 Node 內建的 zlib、fs，不靠套件。
// 這裡只管 zip 本身；「完整備份」要放什麼、怎麼檢查，在 electron/backupZip.ts。
//
// 寫出來的 zip 長這樣（手機的 Kotlin 讀寫要和這裡一致）：
// - 每個項目：本機檔頭（local header）+ 內容，最後是中央目錄（central directory）和結尾記錄（EOCD）。
// - 圖片 STORED（不壓縮，方法 0），JSON DEFLATE（方法 8）。CRC 和大小事先算好寫進檔頭，所以不用「資料描述」（旗標第 3 位元不設）。
// - 旗標只設第 11 位元（檔名是 UTF-8）。需要的版本：STORED 10、DEFLATE 20；「製作版本」20（MS-DOS）。
// - 時間：全部項目用同一個匯出時間（這台的當地時間，MS-DOS 格式，秒數只到偶數），沒有其他附加欄位（extra 長度 0），沒有註解。
// - 不用 zip64：整個 zip 不超過 0xFFFFFFFF 位元組、最多 65534 個項目
//   （0xFFFFFFFF 和 0xFFFF 在 zip 裡是「請看 zip64」的記號，所以剛好等於的也不寫，讀到的也當成 zip64 拒絕）。
// - 先寫到「<目標>.partial」，寫完、存進磁碟（fsync）才改成正式檔名；取消或失敗時把 .partial 刪掉。
//
// 讀的時候以中央目錄為準（Windows「傳送到壓縮資料夾」、Java 寫的 zip 會用資料描述，本機檔頭的大小可能是 0）：
// - 打開時就把每個項目的本機檔頭都核對一次（名稱一樣、方法一樣、內容沒有超出檔案或和別的項目重疊），
//   所以被截斷或被改過結構的 zip 在「改任何東西之前」就會被擋下來。
// - 拒絕：zip64、分割成好幾片的 zip、加密的項目、STORED 和 DEFLATE 以外的壓縮方法、名稱不是 UTF-8、名稱重複。
// - 解壓時邊解邊算：實際大小超過中央目錄寫的大小就馬上停（防「zip 炸彈」），結束時大小和 CRC 都要相符。
// - 這裡不把項目名稱變成路徑；要寫到哪裡由呼叫端決定（backupZip.ts 用 classifyEntryName + resolveInsideDir），所以不會被 '../' 帶出去。

import fs from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import { createReadStream } from 'fs';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import zlib from 'zlib';
import crypto from 'crypto';
import { MAX_ZIP_BYTES, MAX_ZIP_ENTRIES } from '../src/shared/backupZip.ts';
import { nodeError } from './nodeError.ts';

const LOCAL_HEADER_SIG = 0x04034b50;
const CENTRAL_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const EOCD_SIZE = 22;
/** 旗標第 11 位元：檔名是 UTF-8 */
export const FLAG_UTF8 = 0x0800;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_STRONG_ENCRYPTION = 0x0040;
export const METHOD_STORE = 0;
export const METHOD_DEFLATE = 8;
/** AES 加密（WinZip）用的方法代號 */
const METHOD_AES = 99;
/** 「製作版本」：低位元組 20（2.0），高位元組 0（MS-DOS） */
const VERSION_MADE_BY = 20;
const VERSION_NEEDED_STORE = 10;
const VERSION_NEEDED_DEFLATE = 20;
/** 讀寫內容時一次多少位元組 */
const CHUNK_BYTES = 1024 * 1024;
/** 中央目錄最多讀多大（65534 個項目、每個名稱 200 位元組左右也才十幾 MB） */
const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;

// ── 錯誤 ───────────────────────────────────────────────────────────────────

export type ZipErrorCode =
  /** 寫：項目太多（65534 個以上） */
  | 'TOO_MANY_ENTRIES'
  /** 寫：整個 zip 會超過 4 GB；讀：中央目錄大得不合理 */
  | 'TOO_LARGE'
  /** 寫：項目名稱不能用（空的、有 '\'、'..'、開頭 '/'…）或重複 */
  | 'BAD_NAME'
  /** 寫：檔案在事先計算之後、寫進 zip 之前被改了（大小或 CRC 不符） */
  | 'CHANGED'
  /** 讀寫：被取消（AbortSignal） */
  | 'CANCELLED'
  /** 讀：根本不是 zip（找不到結尾記錄，開頭也不像 zip） */
  | 'NOT_ZIP'
  /** 讀：看起來是 zip 但被截斷了（結尾不見、內容超出檔案） */
  | 'TRUNCATED'
  /** 讀：結構不對（檔頭對不上、項目重疊、名稱重複…），多半是被改過 */
  | 'CORRUPT'
  /** 讀：用了 zip64（超過 4 GB 或 65535 個項目的 zip） */
  | 'ZIP64'
  /** 讀：分割成好幾片的 zip */
  | 'MULTI_DISK'
  /** 讀：有加密（設了密碼）的項目 */
  | 'ENCRYPTED'
  /** 讀：STORED、DEFLATE 以外的壓縮方法 */
  | 'UNSUPPORTED_METHOD'
  /** 讀：項目名稱不是 UTF-8（某些舊的壓縮工具用 Big5 之類的編碼） */
  | 'BAD_NAME_ENCODING'
  /** 讀：項目宣稱的大小超過呼叫端給的上限 */
  | 'ENTRY_TOO_LARGE'
  /** 讀：解出來的大小和中央目錄寫的不一樣（可能是 zip 炸彈或檔案壞了） */
  | 'SIZE_MISMATCH'
  /** 讀：解出來的 CRC 不對（內容壞了或被改過） */
  | 'CRC_MISMATCH';

/** zip 讀寫的錯誤；code 是上面的代號，message 是給人看的中文 */
export class ZipError extends Error {
  readonly code: ZipErrorCode;
  constructor(code: ZipErrorCode, message: string) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

const isAbort = (error: unknown) => {
  const e = nodeError(error);
  return e?.name === 'AbortError' || e?.code === 'ABORT_ERR';
};

const throwIfAborted = (signal: AbortSignal | undefined) => {
  if (signal?.aborted) throw new ZipError('CANCELLED', '已取消');
};

// ── 小工具 ─────────────────────────────────────────────────────────────────

/** 把整個 buffer 寫進檔案的 position 位置（FileHandle.write 不保證一次寫完，所以用迴圈） */
export async function writeAll(handle: FileHandle, data: Uint8Array, position: number): Promise<void> {
  let done = 0;
  while (done < data.length) {
    const { bytesWritten } = await handle.write(data, done, data.length - done, position + done);
    if (bytesWritten <= 0) throw new Error('寫入檔案失敗（寫不進去）');
    done += bytesWritten;
  }
}

/** 從檔案的 position 位置讀 length 個位元組；讀不滿（檔案比預期短）時回傳 null */
async function readExactly(handle: FileHandle, position: number, length: number): Promise<Buffer | null> {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buf, done, length - done, position + done);
    if (bytesRead === 0) return null;
    done += bytesRead;
  }
  return buf;
}

/** MS-DOS 格式的日期時間（zip 檔頭用）；1980 年以前寫成 1980-01-01 00:00，2107 年以後寫成 2107-12-31 23:59:58 */
export function dosDateTime(date: Date): { time: number; date: number } {
  const y = date.getFullYear();
  if (!Number.isFinite(y) || y < 1980) return { time: 0, date: (1 << 5) | 1 };
  if (y > 2107) return { time: (23 << 11) | (59 << 5) | 29, date: (127 << 9) | (12 << 5) | 31 };
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/** 一個檔案的大小、CRC-32 和 SHA-256（串流讀取，一次 1 MB，不會整個讀進記憶體） */
export interface FileDigest {
  size: number;
  crc32: number;
  sha256: string;
}

/**
 * 算一個檔案的大小、CRC-32、SHA-256（匯出前的事先計算，一次讀完就三樣都有）。
 * @param onBytes 每讀一段呼叫一次，參數是這一段的位元組數（拿來更新進度）
 */
export async function digestFile(
  filePath: string,
  { signal, onBytes }: { signal?: AbortSignal; onBytes?: (n: number) => void } = {},
): Promise<FileDigest> {
  const hash = crypto.createHash('sha256');
  let crc = 0;
  let size = 0;
  try {
    for await (const chunk of createReadStream(filePath, { highWaterMark: CHUNK_BYTES, signal }) as AsyncIterable<Buffer>) {
      hash.update(chunk);
      crc = zlib.crc32(chunk, crc);
      size += chunk.length;
      onBytes?.(chunk.length);
    }
  } catch (error) {
    if (isAbort(error)) throw new ZipError('CANCELLED', '已取消');
    throw error;
  }
  return { size, crc32: crc, sha256: hash.digest('hex') };
}

// ── 寫 ─────────────────────────────────────────────────────────────────────

/**
 * 要寫進 zip 的一個項目：
 * - data：記憶體裡的內容（JSON），method 'deflate' 或 'store'
 * - file：磁碟上的檔案（圖片），一律 STORED；size 和 crc32 要先用 digestFile 算好，寫的時候會再核對一次
 */
export type ZipWriteEntry =
  | { name: string; data: Uint8Array; method: 'store' | 'deflate' }
  | { name: string; file: string; size: number; crc32: number };

export interface ZipWriteProgress {
  /** 正在寫第幾個項目（從 0 開始） */
  index: number;
  count: number;
  name: string;
  /** 這一段寫了幾個位元組的內容（不含檔頭） */
  bytes: number;
}

export interface WriteZipOptions {
  /** 檔頭上的時間（預設現在） */
  date?: Date;
  signal?: AbortSignal;
  /** 每寫一段內容呼叫一次 */
  onProgress?: (p: ZipWriteProgress) => void;
}

/** 名稱能不能寫進 zip：不能空、不能有 '\' 或 NUL、不能以 '/' 開頭或結尾、不能有空的段或 '.'、'..' 段 */
function isWritableEntryName(name: string): boolean {
  if (name === '' || name.includes('\\') || name.includes('\0') || name.startsWith('/') || name.endsWith('/')) return false;
  return name.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

interface PreparedEntry {
  name: string;
  nameBytes: Buffer;
  method: number;
  crc32: number;
  size: number;
  compressedSize: number;
  /** 記憶體裡的內容（已經壓縮好）；檔案的項目是 null */
  payload: Buffer | null;
  file: string | null;
  offset: number;
}

function localHeader(e: PreparedEntry, dos: { time: number; date: number }): Buffer {
  const h = Buffer.alloc(LOCAL_HEADER_SIZE);
  h.writeUInt32LE(LOCAL_HEADER_SIG, 0);
  h.writeUInt16LE(e.method === METHOD_DEFLATE ? VERSION_NEEDED_DEFLATE : VERSION_NEEDED_STORE, 4);
  h.writeUInt16LE(FLAG_UTF8, 6);
  h.writeUInt16LE(e.method, 8);
  h.writeUInt16LE(dos.time, 10);
  h.writeUInt16LE(dos.date, 12);
  h.writeUInt32LE(e.crc32 >>> 0, 14);
  h.writeUInt32LE(e.compressedSize, 18);
  h.writeUInt32LE(e.size, 22);
  h.writeUInt16LE(e.nameBytes.length, 26);
  h.writeUInt16LE(0, 28); // extra 長度
  return Buffer.concat([h, e.nameBytes]);
}

function centralHeader(e: PreparedEntry, dos: { time: number; date: number }): Buffer {
  const h = Buffer.alloc(CENTRAL_HEADER_SIZE);
  h.writeUInt32LE(CENTRAL_HEADER_SIG, 0);
  h.writeUInt16LE(VERSION_MADE_BY, 4);
  h.writeUInt16LE(e.method === METHOD_DEFLATE ? VERSION_NEEDED_DEFLATE : VERSION_NEEDED_STORE, 6);
  h.writeUInt16LE(FLAG_UTF8, 8);
  h.writeUInt16LE(e.method, 10);
  h.writeUInt16LE(dos.time, 12);
  h.writeUInt16LE(dos.date, 14);
  h.writeUInt32LE(e.crc32 >>> 0, 16);
  h.writeUInt32LE(e.compressedSize, 20);
  h.writeUInt32LE(e.size, 24);
  h.writeUInt16LE(e.nameBytes.length, 28);
  h.writeUInt16LE(0, 30); // extra 長度
  h.writeUInt16LE(0, 32); // 註解長度
  h.writeUInt16LE(0, 34); // 從第幾片開始
  h.writeUInt16LE(0, 36); // 內部屬性
  h.writeUInt32LE(0, 38); // 外部屬性
  h.writeUInt32LE(e.offset, 42);
  return Buffer.concat([h, e.nameBytes]);
}

function endOfCentralDirectory(count: number, cdSize: number, cdOffset: number): Buffer {
  const h = Buffer.alloc(EOCD_SIZE);
  h.writeUInt32LE(EOCD_SIG, 0);
  h.writeUInt16LE(0, 4); // 這是第幾片
  h.writeUInt16LE(0, 6); // 中央目錄在第幾片
  h.writeUInt16LE(count, 8);
  h.writeUInt16LE(count, 10);
  h.writeUInt32LE(cdSize, 12);
  h.writeUInt32LE(cdOffset, 16);
  h.writeUInt16LE(0, 20); // 註解長度
  return h;
}

/** 改名；Windows 上剛寫好的檔案可能被防毒軟體暫時鎖住，失敗時重試幾次（和資料夾備份一樣） */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const retryable = ['EPERM', 'EACCES', 'EBUSY'].includes(nodeError(error).code ?? '');
      if (!retryable || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}

/**
 * 寫出一個 zip 到 targetPath（先寫 targetPath + '.partial'，完成才改名；已經有同名的 targetPath 會被換掉，
 * 存檔對話框已經問過用戶）。項目照 entries 的順序寫。
 * 寫之前先算好整個 zip 多大：超過 4 GB（TOO_LARGE）或項目太多（TOO_MANY_ENTRIES）就一個位元組都不寫。
 * 取消（signal）或任何失敗都會刪掉 .partial，然後丟出錯誤（取消是 ZipError CANCELLED）。
 * @returns zip 的大小（位元組）
 */
export async function writeZip(targetPath: string, entries: readonly ZipWriteEntry[], options: WriteZipOptions = {}): Promise<{ bytes: number }> {
  const { signal, onProgress } = options;
  const dos = dosDateTime(options.date ?? new Date());
  throwIfAborted(signal);
  if (entries.length >= MAX_ZIP_ENTRIES) {
    throw new ZipError('TOO_MANY_ENTRIES', `項目太多（${entries.length} 個），zip 最多 ${MAX_ZIP_ENTRIES - 1} 個`);
  }

  // 1. 事先準備：名稱、壓縮 JSON、每個項目的位置和整個 zip 的大小
  const prepared: PreparedEntry[] = [];
  const seen = new Set<string>();
  let offset = 0;
  let cdSize = 0;
  for (const entry of entries) {
    if (!isWritableEntryName(entry.name) || seen.has(entry.name)) {
      throw new ZipError('BAD_NAME', `zip 裡不能用這個名稱：${entry.name}`);
    }
    seen.add(entry.name);
    const nameBytes = Buffer.from(entry.name, 'utf8');
    if (nameBytes.length > 0xffff) throw new ZipError('BAD_NAME', `名稱太長：${entry.name}`);
    let p: PreparedEntry;
    if ('data' in entry) {
      const raw = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
      const payload = entry.method === 'deflate' ? zlib.deflateRawSync(raw) : raw;
      p = {
        name: entry.name, nameBytes, method: entry.method === 'deflate' ? METHOD_DEFLATE : METHOD_STORE,
        crc32: zlib.crc32(raw), size: raw.length, compressedSize: payload.length, payload, file: null, offset,
      };
    } else {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new RangeError(`大小不正確：${entry.name}`);
      p = {
        name: entry.name, nameBytes, method: METHOD_STORE,
        crc32: entry.crc32 >>> 0, size: entry.size, compressedSize: entry.size, payload: null, file: entry.file, offset,
      };
    }
    // 先檢查，免得算出來的位置超過 32 位元時 writeUInt32LE 丟出看不懂的錯
    if (p.size >= MAX_ZIP_BYTES || p.compressedSize >= MAX_ZIP_BYTES) {
      throw new ZipError('TOO_LARGE', `「${entry.name}」太大，zip 不能超過 4 GB`);
    }
    prepared.push(p);
    offset += LOCAL_HEADER_SIZE + nameBytes.length + p.compressedSize;
    cdSize += CENTRAL_HEADER_SIZE + nameBytes.length;
  }
  const cdOffset = offset;
  const total = cdOffset + cdSize + EOCD_SIZE;
  if (total > MAX_ZIP_BYTES) {
    throw new ZipError('TOO_LARGE', `整個備份約 ${(total / 1024 ** 3).toFixed(2)} GB，zip 不能超過 4 GB`);
  }

  // 2. 寫到 .partial
  const partialPath = `${targetPath}.partial`;
  let handle: FileHandle | null = null;
  try {
    handle = await fs.open(partialPath, 'w');
    for (let i = 0; i < prepared.length; i++) {
      throwIfAborted(signal);
      const e = prepared[i];
      const header = localHeader(e, dos);
      await writeAll(handle, header, e.offset);
      let pos = e.offset + header.length;
      if (e.payload) {
        await writeAll(handle, e.payload, pos);
        onProgress?.({ index: i, count: prepared.length, name: e.name, bytes: e.payload.length });
        continue;
      }
      // 檔案：邊讀邊寫，同時核對大小和 CRC 和事先算的一樣（中途被改就整個不要）
      let crc = 0;
      let size = 0;
      try {
        for await (const chunk of createReadStream(e.file as string, { highWaterMark: CHUNK_BYTES, signal }) as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > e.size) break;
          crc = zlib.crc32(chunk, crc);
          await writeAll(handle, chunk, pos);
          pos += chunk.length;
          onProgress?.({ index: i, count: prepared.length, name: e.name, bytes: chunk.length });
        }
      } catch (error) {
        if (isAbort(error)) throw new ZipError('CANCELLED', '已取消');
        throw error;
      }
      if (size !== e.size || crc !== e.crc32) {
        throw new ZipError('CHANGED', `「${e.name}」在匯出途中被改動了，請再匯出一次`);
      }
    }
    throwIfAborted(signal);
    const central = Buffer.concat([...prepared.map((e) => centralHeader(e, dos)), endOfCentralDirectory(prepared.length, cdSize, cdOffset)]);
    await writeAll(handle, central, cdOffset);
    await handle.truncate(total); // 'w' 已經清空，這行只是保險
    await handle.sync();
    await handle.close();
    handle = null;
    throwIfAborted(signal);
    await renameWithRetry(partialPath, targetPath);
    return { bytes: total };
  } catch (error) {
    await handle?.close().catch(() => {});
    await fs.rm(partialPath, { force: true }).catch(() => {});
    throw error;
  }
}

// ── 讀 ─────────────────────────────────────────────────────────────────────

/** zip 裡的一個項目（以中央目錄為準） */
export interface ZipEntry {
  /** 名稱（UTF-8 解出來的；資料夾以 '/' 結尾） */
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  /** 解壓後的大小 */
  size: number;
  isDirectory: boolean;
  /** 內容在 zip 檔裡從哪裡開始（已經跳過本機檔頭） */
  dataOffset: number;
}

export interface ZipReader {
  readonly path: string;
  /** zip 檔的大小 */
  readonly fileSize: number;
  /** 照中央目錄的順序 */
  readonly entries: readonly ZipEntry[];
  /**
   * 串流解出一個項目：每解出一段就呼叫 onChunk（等它做完才繼續，所以可以邊解邊寫檔）。
   * 實際大小超過 entry.size 馬上停（SIZE_MISMATCH）；結束時大小、CRC 都要相符（SIZE_MISMATCH / CRC_MISMATCH）。
   * @param maxBytes 宣稱的大小超過這個就不解（ENTRY_TOO_LARGE）
   */
  stream(entry: ZipEntry, onChunk: (chunk: Buffer) => void | Promise<void>, options?: { maxBytes?: number; signal?: AbortSignal }): Promise<void>;
  /** 解出一個項目放進記憶體（只給小東西用：manifest、資料） */
  readBuffer(entry: ZipEntry, options: { maxBytes: number; signal?: AbortSignal }): Promise<Buffer>;
  close(): Promise<void>;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * 打開一個 zip、讀中央目錄並逐一核對本機檔頭（見檔案開頭）。不合格就丟 ZipError，檔案會關掉。
 * 用完記得 close()。
 */
export async function openZip(zipPath: string): Promise<ZipReader> {
  const handle = await fs.open(zipPath, 'r');
  try {
    const entries = await readCentralDirectory(handle);
    const fileSize = (await handle.stat()).size;
    return makeReader(zipPath, fileSize, handle, entries);
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function readCentralDirectory(handle: FileHandle): Promise<ZipEntry[]> {
  const fileSize = (await handle.stat()).size;
  const looksLikeZip = async () => {
    const head = await readExactly(handle, 0, 4);
    return !!head && head.readUInt32LE(0) === LOCAL_HEADER_SIG;
  };
  if (fileSize < EOCD_SIZE) {
    throw (await looksLikeZip()) ? new ZipError('TRUNCATED', 'zip 檔不完整（被截斷了）') : new ZipError('NOT_ZIP', '這不是 zip 檔');
  }

  // 1. 從後面找結尾記錄：簽名對、而且註解長度剛好到檔案結尾
  const tailLength = Math.min(fileSize, EOCD_SIZE + 0xffff);
  const tailStart = fileSize - tailLength;
  const tail = (await readExactly(handle, tailStart, tailLength)) as Buffer;
  let eocdAt = -1;
  for (let i = tail.length - EOCD_SIZE; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG && i + EOCD_SIZE + tail.readUInt16LE(i + 20) === tail.length) {
      eocdAt = i;
      break;
    }
  }
  if (eocdAt < 0) {
    throw (await looksLikeZip()) ? new ZipError('TRUNCATED', 'zip 檔不完整（被截斷了）') : new ZipError('NOT_ZIP', '這不是 zip 檔');
  }
  const eocdPos = tailStart + eocdAt;
  const diskNo = tail.readUInt16LE(eocdAt + 4);
  const cdDisk = tail.readUInt16LE(eocdAt + 6);
  const countOnDisk = tail.readUInt16LE(eocdAt + 8);
  const count = tail.readUInt16LE(eocdAt + 10);
  const cdSize = tail.readUInt32LE(eocdAt + 12);
  const cdOffset = tail.readUInt32LE(eocdAt + 16);
  if (count === 0xffff || countOnDisk === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError('ZIP64', '這個 zip 用了 zip64（超過 4 GB 或項目太多），LifeSync 不支援');
  }
  if (eocdPos >= 20) {
    const loc = await readExactly(handle, eocdPos - 20, 4);
    if (loc && loc.readUInt32LE(0) === ZIP64_LOCATOR_SIG) {
      throw new ZipError('ZIP64', '這個 zip 用了 zip64（超過 4 GB 或項目太多），LifeSync 不支援');
    }
  }
  if (diskNo !== 0 || cdDisk !== 0 || countOnDisk !== count) {
    throw new ZipError('MULTI_DISK', '這是分割成好幾個檔案的 zip，LifeSync 不支援');
  }
  if (cdSize > MAX_CENTRAL_DIRECTORY_BYTES) throw new ZipError('TOO_LARGE', 'zip 的目錄大得不合理');
  if (cdOffset + cdSize !== eocdPos) {
    // 目錄應該剛好接在結尾記錄前面；不是的話多半是被截斷或前面被插了東西
    throw new ZipError(cdOffset + cdSize > eocdPos ? 'TRUNCATED' : 'CORRUPT', 'zip 檔的目錄位置不對（檔案不完整或被改過）');
  }

  // 2. 讀中央目錄
  const cd = (await readExactly(handle, cdOffset, cdSize)) as Buffer;
  const entries: ZipEntry[] = [];
  const rawNames: Buffer[] = [];
  const localOffsets: number[] = [];
  const names = new Set<string>();
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + CENTRAL_HEADER_SIZE > cd.length || cd.readUInt32LE(p) !== CENTRAL_HEADER_SIG) {
      throw new ZipError('CORRUPT', 'zip 的目錄壞了');
    }
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    const crc = cd.readUInt32LE(p + 16);
    const compressedSize = cd.readUInt32LE(p + 20);
    const size = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    const diskStart = cd.readUInt16LE(p + 34);
    const localOffset = cd.readUInt32LE(p + 42);
    const end = p + CENTRAL_HEADER_SIZE + nameLen + extraLen + commentLen;
    if (end > cd.length) throw new ZipError('CORRUPT', 'zip 的目錄壞了');
    const rawName = cd.subarray(p + CENTRAL_HEADER_SIZE, p + CENTRAL_HEADER_SIZE + nameLen);
    p = end;

    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff || diskStart === 0xffff) {
      throw new ZipError('ZIP64', '這個 zip 用了 zip64（超過 4 GB 或項目太多），LifeSync 不支援');
    }
    if (diskStart !== 0) throw new ZipError('MULTI_DISK', '這是分割成好幾個檔案的 zip，LifeSync 不支援');
    if (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION) || method === METHOD_AES) {
      throw new ZipError('ENCRYPTED', 'zip 裡有設密碼（加密）的檔案，LifeSync 打不開；請用沒有密碼的方式重新壓縮');
    }
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      throw new ZipError('UNSUPPORTED_METHOD', `zip 用了 LifeSync 看不懂的壓縮方式（代號 ${method}）；請用一般的「壓縮成 zip」重新壓縮`);
    }
    let name: string;
    try {
      // 不管旗標第 11 位元有沒有設都當 UTF-8 讀（macOS 壓的 zip 是 UTF-8 但不設旗標）；解不開就是別的編碼
      name = utf8Decoder.decode(rawName);
    } catch {
      throw new ZipError(
        'BAD_NAME_ENCODING',
        'zip 裡的檔名不是 UTF-8 編碼（多半是舊版的壓縮工具壓的），LifeSync 看不懂。請先解壓縮，再用「還原以前的資料夾備份」，或用 7-Zip 重新壓縮',
      );
    }
    // Windows PowerShell 5.1 的 Compress-Archive 用反斜線當路徑分隔（'gallery\x.png'）：
    // 在所有名稱檢查（'..'、開頭 '/'、磁碟機、空的段）之前先換成 '/'，之後的檢查看到的就都是 '/'，不會因此多出能穿越的路徑
    name = name.replaceAll('\\', '/');
    if (names.has(name)) throw new ZipError('CORRUPT', `zip 裡有兩個同名的項目：${name}`);
    names.add(name);
    const isDirectory = name.endsWith('/');
    if (method === METHOD_STORE && compressedSize !== size) throw new ZipError('CORRUPT', `zip 裡「${name}」的大小對不上`);
    entries.push({ name, method, flags, crc32: crc, compressedSize, size, isDirectory, dataOffset: 0 });
    rawNames.push(rawName);
    localOffsets.push(localOffset);
  }
  if (p !== cd.length) throw new ZipError('CORRUPT', 'zip 的目錄長度對不上');

  // 3. 核對每個本機檔頭，算出內容的位置；內容不能超出目錄的位置，也不能和別的項目重疊
  const spans: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const off = localOffsets[i];
    const h = off + LOCAL_HEADER_SIZE <= cdOffset ? await readExactly(handle, off, LOCAL_HEADER_SIZE) : null;
    if (!h) throw new ZipError('TRUNCATED', `zip 裡「${e.name}」不完整`);
    if (h.readUInt32LE(0) !== LOCAL_HEADER_SIG) throw new ZipError('CORRUPT', `zip 裡「${e.name}」的檔頭壞了`);
    const flags = h.readUInt16LE(6);
    if (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) {
      throw new ZipError('ENCRYPTED', 'zip 裡有設密碼（加密）的檔案，LifeSync 打不開；請用沒有密碼的方式重新壓縮');
    }
    if (h.readUInt16LE(8) !== e.method) throw new ZipError('CORRUPT', `zip 裡「${e.name}」的檔頭和目錄對不上`);
    const nameLen = h.readUInt16LE(26);
    const extraLen = h.readUInt16LE(28);
    const localName = await readExactly(handle, off + LOCAL_HEADER_SIZE, nameLen);
    if (!localName || !localName.equals(rawNames[i])) throw new ZipError('CORRUPT', `zip 裡「${e.name}」的檔頭和目錄對不上`);
    e.dataOffset = off + LOCAL_HEADER_SIZE + nameLen + extraLen;
    const dataEnd = e.dataOffset + e.compressedSize;
    if (dataEnd > cdOffset) throw new ZipError('TRUNCATED', `zip 裡「${e.name}」不完整`);
    spans.push({ start: off, end: dataEnd });
  }
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) throw new ZipError('CORRUPT', 'zip 裡有項目互相重疊（檔案被改過）');
  }
  return entries;
}

function makeReader(zipPath: string, fileSize: number, handle: FileHandle, entries: ZipEntry[]): ZipReader {
  const stream: ZipReader['stream'] = async (entry, onChunk, { maxBytes = Infinity, signal } = {}) => {
    throwIfAborted(signal);
    if (entry.size > maxBytes) {
      throw new ZipError('ENTRY_TOO_LARGE', `「${entry.name}」太大（${entry.size} 位元組），上限 ${maxBytes} 位元組`);
    }
    const raw =
      entry.compressedSize === 0
        ? Readable.from([])
        : createReadStream(zipPath, { start: entry.dataOffset, end: entry.dataOffset + entry.compressedSize - 1, highWaterMark: CHUNK_BYTES });
    let produced = 0;
    let crc = 0;
    const consume = async (source: AsyncIterable<Buffer>) => {
      for await (const chunk of source) {
        produced += chunk.length;
        if (produced > entry.size) {
          throw new ZipError('SIZE_MISMATCH', `「${entry.name}」解出來比宣稱的大（檔案壞了，或是惡意的 zip）`);
        }
        crc = zlib.crc32(chunk, crc);
        await onChunk(chunk);
      }
    };
    try {
      if (entry.method === METHOD_DEFLATE) await pipeline(raw, zlib.createInflateRaw(), consume, { signal });
      else await pipeline(raw, consume, { signal });
    } catch (error) {
      if (error instanceof ZipError) throw error;
      if (isAbort(error)) throw new ZipError('CANCELLED', '已取消');
      if (String(nodeError(error)?.code ?? '').startsWith('Z_')) {
        throw new ZipError('CORRUPT', `「${entry.name}」解壓縮失敗（內容壞了或被改過）`);
      }
      throw error;
    }
    if (produced !== entry.size) throw new ZipError('SIZE_MISMATCH', `「${entry.name}」解出來的大小不對（檔案壞了）`);
    if (crc !== entry.crc32) throw new ZipError('CRC_MISMATCH', `「${entry.name}」的內容壞了或被改過（CRC 不符）`);
  };
  return {
    path: zipPath,
    fileSize,
    entries,
    stream,
    async readBuffer(entry, { maxBytes, signal }) {
      const chunks: Buffer[] = [];
      await stream(entry, (c) => void chunks.push(c), { maxBytes, signal });
      return Buffer.concat(chunks);
    },
    close: () => handle.close(),
  };
}
