// 做一批測試用的假圖片（第 5 階段計畫 WP12、§6 的 G 情境）：全部是程式畫出來的，不含任何真的照片。
//
// 用法（在專案資料夾執行）：
//   node scripts/make-test-images.ts                 放進系統暫存資料夾的新資料夾 lifesync-test-images-<時間>-…
//   node scripts/make-test-images.ts --out <資料夾>   放進指定的資料夾（一定要在系統暫存資料夾裡，已經有東西就不做）
//   node scripts/make-test-images.ts --no-big        不做 40 MB、60 MB 那兩張（快很多）
// 最後一行印出資料夾的路徑；資料夾裡的 manifest.json 列出每張的相對路徑、大小、SHA-256、寬高、格式。
//
// 做哪些（每張內容都不一樣，SHA-256 都不同）：
// - odd/：難搞的檔名：中文、空白、#、%、~（PNG）
// - case-a/Cat.JPG、case-b/cat.jpg：只差大小寫的兩張（真的 JPEG，內容不同）。
//   Windows 的資料夾不分大小寫，同一個資料夾放不下這兩個名字，所以分兩個資料夾。
// - same-name/a/same.png、same-name/b/same.png：同名、內容不同（G3：兩台各加一張同名的圖）
// - basic/：三張普通的圖（photo-1.jpg、photo-2.png、photo-3.png）
// - big/big-40mb.png、big/big-60mb.png：大約 40 MiB 和 60 MiB 的真 PNG（不壓縮的像素，解得開）
// PNG 用 Node 內建的 zlib 寫；JPEG 是單色的灰階基線 JPEG（自己寫的最簡單編碼器：每個 8×8 區塊只有 DC 值）。
// 不碰專案的 data\、%APPDATA%\lifesync-app\；只寫指定的暫存資料夾。

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';

// ── PNG ─────────────────────────────────────────────────────────────────────

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(data, zlib.crc32(Buffer.from(type, 'ascii'))) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** 由 seed 決定、每次都一樣的「亂數」位元組（AES-CTR 加密一串 0，很快） */
export function seededBytes(seed: string, length: number): Buffer {
  const key = crypto.createHash('sha256').update(seed).digest().subarray(0, 16);
  const cipher = crypto.createCipheriv('aes-128-ctr', key, Buffer.alloc(16));
  const out = Buffer.alloc(length);
  const step = 16 * 1024 * 1024;
  for (let off = 0; off < length; off += step) {
    const n = Math.min(step, length - off);
    cipher.update(Buffer.alloc(n)).copy(out, off);
  }
  return out;
}

export interface PngOptions {
  width: number;
  height: number;
  seed: string;
  /** noise：每個像素亂數（不壓縮時大小可預測）；gradient：漸層加一點雜訊（小檔） */
  pattern: 'noise' | 'gradient';
  /** zlib 壓縮等級（0 = 不壓縮） */
  level?: number;
}

/** 一張 RGB 8 位元的 PNG */
export function pngBytes({ width, height, seed, pattern, level = 9 }: PngOptions): Buffer {
  const rowBytes = 1 + width * 3;
  let raw: Buffer;
  if (pattern === 'noise') {
    raw = seededBytes(seed, rowBytes * height);
    for (let y = 0; y < height; y++) raw[y * rowBytes] = 0; // 每列開頭的濾波方式：0（不濾）
  } else {
    raw = Buffer.alloc(rowBytes * height);
    const noise = seededBytes(seed, width * height);
    const tint = crypto.createHash('sha256').update(seed).digest();
    for (let y = 0; y < height; y++) {
      raw[y * rowBytes] = 0;
      for (let x = 0; x < width; x++) {
        const p = y * rowBytes + 1 + x * 3;
        const n = noise[y * width + x] & 0x0f;
        raw[p] = (tint[0] + (x * 255) / Math.max(1, width - 1) + n) & 0xff;
        raw[p + 1] = (tint[1] + (y * 255) / Math.max(1, height - 1) + n) & 0xff;
        raw[p + 2] = (tint[2] + n * 8) & 0xff;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 位元深度
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level });
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

/** 不壓縮的雜訊 PNG：寬高相同、檔案大約 targetBytes（不會比它小） */
export function bigPngBytes(targetBytes: number, seed: string): Buffer {
  // 大小 ≈ 高 × (1 + 3 × 寬) + 不壓縮的 deflate 每 64 KB 多 5 個位元組 + 檔頭
  let side = Math.ceil(Math.sqrt(targetBytes / 3));
  while (side * (1 + 3 * side) < targetBytes) side++;
  return pngBytes({ width: side, height: side, seed, pattern: 'noise', level: 0 });
}

// ── JPEG（單色灰階、基線、每個區塊只有 DC 值）──────────────────────────────

class BitWriter {
  private bytes: number[] = [];
  private acc = 0;
  private count = 0;
  write(value: number, length: number) {
    for (let i = length - 1; i >= 0; i--) {
      this.acc = (this.acc << 1) | ((value >> i) & 1);
      this.count++;
      if (this.count === 8) this.flushByte();
    }
  }
  private flushByte() {
    this.bytes.push(this.acc);
    // 0xFF 後面要補 0x00（JPEG 的位元組填充）
    if (this.acc === 0xff) this.bytes.push(0x00);
    this.acc = 0;
    this.count = 0;
  }
  finish(): Buffer {
    // 最後不滿一個位元組時用 1 補滿
    if (this.count > 0) this.write((1 << (8 - this.count)) - 1, 8 - this.count);
    return Buffer.from(this.bytes);
  }
}

const marker = (code: number, payload: Buffer) => {
  const head = Buffer.from([0xff, code, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
};

/** 數值的 JPEG「類別」（要幾個位元）和那幾個位元 */
function dcCategory(value: number): { size: number; bits: number } {
  if (value === 0) return { size: 0, bits: 0 };
  const size = Math.floor(Math.log2(Math.abs(value))) + 1;
  const bits = value > 0 ? value : value + (1 << size) - 1;
  return { size, bits };
}

/**
 * 一張單色灰階的基線 JPEG（寬高任意，灰階值 gray 0～255）。
 * 量化表全是 1；DC 的霍夫曼表只放兩個符號（類別 0 和第一個區塊要的類別），AC 的只放 EOB。
 * comment 放進 COM 區段，讓內容不同的圖 SHA-256 不同。
 */
export function jpegBytes(width: number, height: number, gray: number, comment: string): Buffer {
  const level = Math.max(0, Math.min(255, Math.round(gray)));
  const dc = 8 * (level - 128); // 常數區塊的 DCT 直流係數
  const first = dcCategory(dc);
  const firstSymbol = first.size === 0 ? 1 : first.size; // 類別 0 以外再放一個，兩個符號的碼長都是 2
  const dcSymbols = first.size === 0 ? [0, 1] : [0, firstSymbol];
  const dcCode = new Map<number, number>([
    [dcSymbols[0], 0b00],
    [dcSymbols[1], 0b01],
  ]);
  const bits = new BitWriter();
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  let prev = 0;
  for (let b = 0; b < blocks; b++) {
    const diff = dc - prev;
    prev = dc;
    const cat = dcCategory(diff);
    bits.write(dcCode.get(cat.size)!, 2);
    if (cat.size > 0) bits.write(cat.bits, cat.size);
    bits.write(0, 1); // AC：EOB（碼是一個 0）
  }
  const scan = bits.finish();

  const app0 = Buffer.from([0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const dqt = Buffer.concat([Buffer.from([0x00]), Buffer.alloc(64, 1)]);
  const sof = Buffer.from([8, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 1, 1, 0x11, 0]);
  const dhtDc = Buffer.concat([Buffer.from([0x00, 0, 2, ...Array(14).fill(0)]), Buffer.from(dcSymbols)]);
  const dhtAc = Buffer.concat([Buffer.from([0x10, 1, ...Array(15).fill(0)]), Buffer.from([0x00])]);
  const sos = Buffer.from([1, 1, 0x00, 0, 63, 0]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    marker(0xe0, app0),
    marker(0xfe, Buffer.from(comment, 'utf8')),
    marker(0xdb, dqt),
    marker(0xc0, sof),
    marker(0xc4, dhtDc),
    marker(0xc4, dhtAc),
    marker(0xda, sos),
    scan,
    Buffer.from([0xff, 0xd9]),
  ]);
}

// ── 整批 ────────────────────────────────────────────────────────────────────

export const BIG_40_BYTES = 40 * 1024 * 1024;
export const BIG_60_BYTES = 60 * 1024 * 1024;

export interface TestImageSpec {
  /** 相對資料夾的路徑（用 / 分開） */
  rel: string;
  type: 'png' | 'jpeg';
  width: number;
  height: number;
  /** 做出內容的方法 */
  make: () => Buffer;
}

export function testImageSpecs({ big = true }: { big?: boolean } = {}): TestImageSpec[] {
  const png = (rel: string, width: number, height: number): TestImageSpec => ({
    rel,
    type: 'png',
    width,
    height,
    make: () => pngBytes({ width, height, seed: rel, pattern: 'gradient' }),
  });
  const jpeg = (rel: string, width: number, height: number, gray: number): TestImageSpec => ({
    rel,
    type: 'jpeg',
    width,
    height,
    make: () => jpegBytes(width, height, gray, `LifeSync test image ${rel}`),
  });
  const specs: TestImageSpec[] = [
    png('odd/貓咪 照片.png', 96, 64),
    png('odd/a b c.png', 80, 60),
    png('odd/#1 第一張.png', 64, 64),
    png('odd/100%.png', 48, 72),
    png('odd/~tilde~.png', 72, 48),
    jpeg('case-a/Cat.JPG', 64, 48, 200),
    jpeg('case-b/cat.jpg', 48, 64, 60),
    png('same-name/a/same.png', 64, 40),
    png('same-name/b/same.png', 40, 64),
    jpeg('basic/photo-1.jpg', 120, 80, 150),
    png('basic/photo-2.png', 100, 100),
    png('basic/photo-3.png', 160, 90),
  ];
  if (big) {
    // 寬高由 bigPngBytes 算；這裡先填 0，做完再補
    specs.push({ rel: 'big/big-40mb.png', type: 'png', width: 0, height: 0, make: () => bigPngBytes(BIG_40_BYTES, 'big-40') });
    specs.push({ rel: 'big/big-60mb.png', type: 'png', width: 0, height: 0, make: () => bigPngBytes(BIG_60_BYTES, 'big-60') });
  }
  return specs;
}

export interface TestImageEntry {
  rel: string;
  name: string;
  type: 'png' | 'jpeg';
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}

/** PNG 的寬高（IHDR） */
export function pngSize(buf: Buffer): { width: number; height: number } {
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** 檢查資料夾：一定在系統暫存資料夾裡（大小寫不分），而且不是暫存資料夾本身 */
export function assertTempOutDir(dir: string, tmpRoot = os.tmpdir()): string {
  const resolved = path.resolve(dir);
  const rel = path.relative(path.resolve(tmpRoot).toLowerCase(), resolved.toLowerCase());
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`圖片只能放在系統暫存資料夾（${tmpRoot}）裡：${resolved}`);
  return resolved;
}

/** 做好整批圖片，回傳每張的資料（也寫進 outDir/manifest.json） */
export function makeTestImages(outDir: string, options: { big?: boolean } = {}): TestImageEntry[] {
  const dir = assertTempOutDir(outDir);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.readdirSync(dir).length > 0) throw new Error(`資料夾不是空的：${dir}`);
  const entries: TestImageEntry[] = [];
  for (const spec of testImageSpecs(options)) {
    const buf = spec.make();
    const file = path.join(dir, ...spec.rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buf, { flag: 'wx' });
    const size = spec.type === 'png' ? pngSize(buf) : { width: spec.width, height: spec.height };
    entries.push({
      rel: spec.rel,
      name: path.posix.basename(spec.rel),
      type: spec.type,
      width: size.width,
      height: size.height,
      bytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    });
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ createdBy: 'scripts/make-test-images.ts', images: entries }, null, 2) + '\n');
  return entries;
}

function main() {
  const argv = process.argv.slice(2);
  let out: string | null = null;
  let big = true;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out = argv[++i] ?? null;
    else if (argv[i] === '--no-big') big = false;
    else {
      console.error('用法：node scripts/make-test-images.ts [--out <系統暫存資料夾裡的資料夾>] [--no-big]');
      process.exit(2);
    }
  }
  const dir = out ?? fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-test-images-'));
  const entries = makeTestImages(dir, { big });
  for (const e of entries) console.log(`${e.rel}\t${e.bytes} 位元組\t${e.width}×${e.height}\t${e.sha256.slice(0, 16)}…`);
  console.log(path.resolve(dir));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
