// scripts/make-test-images.ts：做出來的 PNG、JPEG 格式正確、每張內容不同、只寫系統暫存資料夾
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { assertTempOutDir, bigPngBytes, jpegBytes, makeTestImages, pngBytes, pngSize } from '../scripts/make-test-images.ts';

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** PNG 的區段（檢查每段的 CRC） */
function pngChunks(buf: Buffer) {
  expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const chunks: { type: string; data: Buffer }[] = [];
  let p = 8;
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    expect(buf.readUInt32BE(p + 8 + len)).toBe(zlib.crc32(data, zlib.crc32(Buffer.from(type, 'ascii'))) >>> 0);
    chunks.push({ type, data });
    p += 12 + len;
  }
  return chunks;
}

describe('make-test-images', () => {
  it('PNG：區段和 CRC 正確，解壓後剛好是 高 ×（1 + 3 × 寬）', () => {
    const buf = pngBytes({ width: 33, height: 17, seed: 'x', pattern: 'gradient' });
    const chunks = pngChunks(buf);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    expect(pngSize(buf)).toEqual({ width: 33, height: 17 });
    expect(zlib.inflateSync(chunks[1].data).length).toBe(17 * (1 + 3 * 33));
  });

  it('大 PNG：不會比要的小，也不會大太多', () => {
    const buf = bigPngBytes(1_000_000, 'big');
    expect(buf.length).toBeGreaterThanOrEqual(1_000_000);
    expect(buf.length).toBeLessThan(1_010_000);
    const { width, height } = pngSize(buf);
    expect(width).toBe(height);
  });

  it('JPEG：SOI、COM、DQT、SOF0、兩個 DHT、SOS、EOI；不同灰階、不同說明的內容不同', () => {
    const a = jpegBytes(20, 9, 200, 'a');
    const markers: number[] = [];
    let p = 2;
    expect(a.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    while (a[p] === 0xff && a[p + 1] !== 0xda) {
      markers.push(a[p + 1]);
      p += 2 + a.readUInt16BE(p + 2);
    }
    expect(markers).toEqual([0xe0, 0xfe, 0xdb, 0xc0, 0xc4, 0xc4]);
    expect(a.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
    // SOF0 的寬高
    const sof = a.indexOf(Buffer.from([0xff, 0xc0]));
    expect(a.readUInt16BE(sof + 5)).toBe(9);
    expect(a.readUInt16BE(sof + 7)).toBe(20);
    expect(jpegBytes(20, 9, 200, 'b').equals(a)).toBe(false);
    expect(jpegBytes(20, 9, 0, 'a').equals(a)).toBe(false);
    // 灰階 0、128、255 都做得出來（類別 0 和最大的類別）
    for (const g of [0, 128, 255]) expect(jpegBytes(8, 8, g, 'c').length).toBeGreaterThan(100);
  });

  it('整批（不含大圖）：難搞的檔名都有、SHA-256 全部不同、manifest 對得上', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-test-images-test-'));
    made.push(dir);
    const entries = makeTestImages(dir, { big: false });
    const names = entries.map((e) => e.name);
    for (const n of ['貓咪 照片.png', 'a b c.png', '#1 第一張.png', '100%.png', '~tilde~.png', 'Cat.JPG', 'cat.jpg']) expect(names).toContain(n);
    expect(new Set(entries.map((e) => e.sha256)).size).toBe(entries.length);
    expect(entries.some((e) => e.rel.startsWith('big/'))).toBe(false);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    expect(manifest.images).toEqual(entries);
    for (const e of entries) expect(fs.statSync(path.join(dir, ...e.rel.split('/'))).size).toBe(e.bytes);
    // 資料夾不是空的就不做
    expect(() => makeTestImages(dir, { big: false })).toThrow(/不是空的/);
  });

  it('只能寫系統暫存資料夾裡面', () => {
    expect(() => assertTempOutDir(path.join(process.cwd(), 'imgs'), os.tmpdir())).toThrow(/系統暫存資料夾/);
    expect(() => assertTempOutDir(os.tmpdir(), os.tmpdir())).toThrow();
    expect(assertTempOutDir(path.join(os.tmpdir(), 'x'), os.tmpdir())).toBe(path.join(os.tmpdir(), 'x'));
  });
});
