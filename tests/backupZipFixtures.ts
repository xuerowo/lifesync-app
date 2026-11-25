// 完整備份 zip 測試用的工具（tests/backupZip.test.ts、tests/zipArchive.test.ts）。
// - buildZip：自己一個位元組一個位元組組出 zip，不經過 electron/zipArchive.ts，
//   才能做出「壞掉的」zip（截斷、改過、zip64、加密、Big5 檔名、資料描述、Windows 壓縮資料夾的樣子…）。
// - parseZipRaw：同樣不經過 zipArchive.ts，直接看寫出來的 zip 每個欄位，檢查格式。
// - 其他：暫存資料夾、範例資料、範例圖片。測試只在系統暫存資料夾裡做事，不碰真的資料。

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';

export const sha256Hex = (data: Uint8Array) => crypto.createHash('sha256').update(data).digest('hex');

/** 建一個暫存資料夾（測試完用 fs.rm 刪掉） */
export const makeTempDir = (label: string) => fs.mkdtemp(path.join(os.tmpdir(), `lifesync-${label}-`));

/** 一份看起來像 LifeSync 的資料：有密碼、_sync、中文、emoji，還有用到圖庫圖片的卡池和抽卡紀錄 */
export function sampleData(galleryNames: readonly string[] = []): Record<string, unknown> {
  return {
    tasks: [{ id: 't1', title: '寫日記 ✍️', note: '「引號」\n換行\t和 \\ 反斜線' }],
    lotteryPrizes: {
      common: [{ id: 'p1', type: 'image-pool', folderPath: '相簿 2026-11-25', content: galleryNames.map((n) => `gallery\\${n}`) }],
      rare: [{ id: 'p2', type: 'image', content: 'gallery\\只在資料裡.png' }],
    },
    rewardHistory: [{ id: 'h1', prize: { type: 'image', content: 'C:\\圖片\\舊的.jpg' } }],
    cloudConfig: { url: 'https://dav.example.test/', username: 'me', password: 'secret-pass', masterPassword: 'secret-master', enabled: true },
    _sync: { deviceId: 'abcdef012345', base: { big: 'x'.repeat(100) } },
  };
}

/** 一張假的「圖片」：內容由 seed 決定，每次都一樣 */
export function fakeImage(seed: string, bytes = 1000): Buffer {
  // AES-CTR 加密一串 0：很快、看起來像亂數（壓不小），同一個 seed 每次都一樣
  const key = crypto.createHash('sha256').update(seed).digest().subarray(0, 16);
  return crypto.createCipheriv('aes-128-ctr', key, Buffer.alloc(16)).update(Buffer.alloc(bytes));
}

/** 把圖片寫進資料夾 */
export async function writeImages(dir: string, images: Record<string, Buffer>): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  for (const [name, data] of Object.entries(images)) await fs.writeFile(path.join(dir, name), data);
}

// ── 自己組 zip ─────────────────────────────────────────────────────────────

export interface RawEntry {
  /** 名稱：字串會用 UTF-8；要做非 UTF-8 的名稱就直接給 Buffer */
  name: string | Buffer;
  /** 解壓後的內容（資料夾給空的） */
  data?: Buffer;
  /** 0 STORED、8 DEFLATE，或其他代號（測不支援的方法） */
  method?: number;
  /** 直接指定壓縮後的內容（預設由 data 算） */
  compressed?: Buffer;
  /** 旗標（預設 0x0800：UTF-8） */
  flags?: number;
  /** 以下幾個是故意寫錯用的（同時用在中央目錄和本機檔頭） */
  crc32?: number;
  size?: number;
  compressedSize?: number;
  /** 用資料描述（旗標第 3 位元，本機檔頭的 CRC、大小寫 0，內容後面接 16 位元組的描述） */
  dataDescriptor?: boolean;
  /** 本機檔頭的名稱和中央目錄不同（測改過的 zip） */
  localName?: string | Buffer;
  /** 中央目錄裡記的本機檔頭位置（測重疊）：給另一個項目的索引，就指到那個項目的檔頭 */
  pointToEntry?: number;
  /** 中央目錄裡的「從第幾片開始」 */
  diskStart?: number;
}

export interface BuildZipOptions {
  /** 結尾記錄的欄位改成這些值 */
  eocd?: Partial<{ disk: number; cdDisk: number; countOnDisk: number; count: number; cdSize: number; cdOffset: number }>;
  /** 在結尾記錄前面放一個 zip64 結尾定位記錄 */
  zip64Locator?: boolean;
  comment?: string;
}

const nameBuf = (n: string | Buffer) => (typeof n === 'string' ? Buffer.from(n, 'utf8') : n);

/** 照 APPNOTE 組一個 zip（見檔案開頭）；預設 DOS 時間 2026-11-25 10:20:30 */
export function buildZip(entries: readonly RawEntry[], options: BuildZipOptions = {}): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  const offsets: number[] = [];
  let offset = 0;
  const dosTime = (10 << 11) | (20 << 5) | 15;
  const dosDate = ((2026 - 1980) << 9) | (11 << 5) | 25;
  const fields = entries.map((e) => {
    const data = e.data ?? Buffer.alloc(0);
    const method = e.method ?? 0;
    const compressed = e.compressed ?? (method === 8 ? zlib.deflateRawSync(data) : data);
    return {
      e, data, method, compressed,
      flags: (e.flags ?? 0x0800) | (e.dataDescriptor ? 0x0008 : 0),
      crc: e.crc32 ?? zlib.crc32(data),
      size: e.size ?? data.length,
      csize: e.compressedSize ?? compressed.length,
    };
  });
  for (const f of fields) {
    offsets.push(offset);
    const name = nameBuf(f.e.localName ?? f.e.name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(f.method === 8 ? 20 : 10, 4);
    h.writeUInt16LE(f.flags, 6);
    h.writeUInt16LE(f.method, 8);
    h.writeUInt16LE(dosTime, 10);
    h.writeUInt16LE(dosDate, 12);
    h.writeUInt32LE(f.e.dataDescriptor ? 0 : f.crc >>> 0, 14);
    h.writeUInt32LE(f.e.dataDescriptor ? 0 : f.csize, 18);
    h.writeUInt32LE(f.e.dataDescriptor ? 0 : f.size, 22);
    h.writeUInt16LE(name.length, 26);
    h.writeUInt16LE(0, 28);
    parts.push(h, name, f.compressed);
    offset += h.length + name.length + f.compressed.length;
    if (f.e.dataDescriptor) {
      const d = Buffer.alloc(16);
      d.writeUInt32LE(0x08074b50, 0);
      d.writeUInt32LE(f.crc >>> 0, 4);
      d.writeUInt32LE(f.csize, 8);
      d.writeUInt32LE(f.size, 12);
      parts.push(d);
      offset += d.length;
    }
  }
  const cdOffset = offset;
  fields.forEach((f, i) => {
    const name = nameBuf(f.e.name);
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(f.method === 8 ? 20 : 10, 6);
    h.writeUInt16LE(f.flags, 8);
    h.writeUInt16LE(f.method, 10);
    h.writeUInt16LE(dosTime, 12);
    h.writeUInt16LE(dosDate, 14);
    h.writeUInt32LE(f.crc >>> 0, 16);
    h.writeUInt32LE(f.csize, 20);
    h.writeUInt32LE(f.size, 24);
    h.writeUInt16LE(name.length, 28);
    h.writeUInt16LE(0, 30);
    h.writeUInt16LE(0, 32);
    h.writeUInt16LE(f.e.diskStart ?? 0, 34);
    h.writeUInt16LE(0, 36);
    h.writeUInt32LE(0, 38);
    h.writeUInt32LE(offsets[f.e.pointToEntry ?? i], 42);
    central.push(h, name);
  });
  const cd = Buffer.concat(central);
  const comment = Buffer.from(options.comment ?? '', 'utf8');
  const end = Buffer.alloc(22);
  const o = { disk: 0, cdDisk: 0, countOnDisk: entries.length, count: entries.length, cdSize: cd.length, cdOffset, ...options.eocd };
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(o.disk, 4);
  end.writeUInt16LE(o.cdDisk, 6);
  end.writeUInt16LE(o.countOnDisk, 8);
  end.writeUInt16LE(o.count, 10);
  end.writeUInt32LE(o.cdSize, 12);
  end.writeUInt32LE(o.cdOffset, 16);
  end.writeUInt16LE(comment.length, 20);
  const locator = options.zip64Locator ? Buffer.alloc(20) : Buffer.alloc(0);
  if (options.zip64Locator) locator.writeUInt32LE(0x07064b50, 0);
  return Buffer.concat([...parts, cd, locator, end, comment]);
}

/**
 * 模仿 Windows 檔案總管「傳送到 → 壓縮的 (zipped) 資料夾」壓舊的資料夾備份：
 * 外面一層資料夾、有資料夾項目、全部 DEFLATE、用資料描述（旗標第 3 位元）。
 */
export function windowsFolderZip(folder: string, dataJson: string, images: Record<string, Buffer>): Buffer {
  return buildZip([
    { name: `${folder}/`, flags: 0x0800 },
    { name: `${folder}/gallery/`, flags: 0x0800 },
    ...Object.entries(images).map(([n, data]) => ({ name: `${folder}/gallery/${n}`, data, method: 8, dataDescriptor: true })),
    { name: `${folder}/lifesync-data.json`, data: Buffer.from(dataJson, 'utf8'), method: 8, dataDescriptor: true },
  ]);
}

// ── 直接看 zip 的欄位 ───────────────────────────────────────────────────────

export interface RawParsedEntry {
  name: string;
  versionMadeBy: number;
  versionNeeded: number;
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  crc32: number;
  compressedSize: number;
  size: number;
  extraLength: number;
  externalAttributes: number;
  localOffset: number;
  local: { versionNeeded: number; flags: number; method: number; crc32: number; compressedSize: number; size: number; extraLength: number; name: string };
  /** 解壓後的內容 */
  data: Buffer;
}

/** 照結尾記錄 → 中央目錄 → 本機檔頭讀一個「乾淨」的 zip（沒有註解、沒有 zip64），回傳所有欄位 */
export function parseZipRaw(buf: Buffer): { entries: RawParsedEntry[]; eocd: { count: number; cdSize: number; cdOffset: number; commentLength: number } } {
  const e = buf.length - 22;
  if (buf.readUInt32LE(e) !== 0x06054b50) throw new Error('沒有結尾記錄（或有註解）');
  const eocd = { count: buf.readUInt16LE(e + 10), cdSize: buf.readUInt32LE(e + 12), cdOffset: buf.readUInt32LE(e + 16), commentLength: buf.readUInt16LE(e + 20) };
  const entries: RawParsedEntry[] = [];
  let p = eocd.cdOffset;
  for (let i = 0; i < eocd.count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('中央目錄簽名不對');
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lo = localOffset;
    if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error('本機檔頭簽名不對');
    const lNameLen = buf.readUInt16LE(lo + 26);
    const lExtraLen = buf.readUInt16LE(lo + 28);
    const compressedSize = buf.readUInt32LE(p + 20);
    const method = buf.readUInt16LE(p + 10);
    const start = lo + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compressedSize);
    entries.push({
      name,
      versionMadeBy: buf.readUInt16LE(p + 4),
      versionNeeded: buf.readUInt16LE(p + 6),
      flags: buf.readUInt16LE(p + 8),
      method,
      dosTime: buf.readUInt16LE(p + 12),
      dosDate: buf.readUInt16LE(p + 14),
      crc32: buf.readUInt32LE(p + 16),
      compressedSize,
      size: buf.readUInt32LE(p + 24),
      extraLength: extraLen,
      externalAttributes: buf.readUInt32LE(p + 38),
      localOffset,
      local: {
        versionNeeded: buf.readUInt16LE(lo + 4),
        flags: buf.readUInt16LE(lo + 6),
        method: buf.readUInt16LE(lo + 8),
        crc32: buf.readUInt32LE(lo + 14),
        compressedSize: buf.readUInt32LE(lo + 18),
        size: buf.readUInt32LE(lo + 22),
        extraLength: lExtraLen,
        name: buf.subarray(lo + 30, lo + 30 + lNameLen).toString('utf8'),
      },
      data: method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, eocd };
}
