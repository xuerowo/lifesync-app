import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { ZipError, digestFile, dosDateTime, openZip, writeZip } from '../electron/zipArchive.ts';
import type { ZipErrorCode, ZipWriteEntry } from '../electron/zipArchive.ts';
import { buildZip, fakeImage, makeTempDir, parseZipRaw, sha256Hex } from './backupZipFixtures.ts';

// 測試只在系統暫存資料夾內操作，不碰真實資料
let dir: string;
beforeEach(async () => {
  dir = await makeTempDir('zip-archive-test');
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const expectZipError = async (p: Promise<unknown>, code: ZipErrorCode) => {
  const error = await p.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(ZipError);
  expect((error as ZipError).code).toBe(code);
};

const writeRaw = async (buf: Buffer, name = 'raw.zip') => {
  const p = path.join(dir, name);
  await fs.writeFile(p, buf);
  return p;
};

/** 打開 zip、把每個項目讀成 buffer */
const readAll = async (zipPath: string) => {
  const reader = await openZip(zipPath);
  try {
    const out: Record<string, Buffer> = {};
    for (const e of reader.entries) out[e.name] = await reader.readBuffer(e, { maxBytes: 1e9 });
    return out;
  } finally {
    await reader.close();
  }
};

describe('writeZip 寫出來的格式', () => {
  it('旗標、版本、方法、CRC、大小、時間都照規定；本機檔頭和中央目錄一致；沒有資料描述、extra、註解', async () => {
    const img = fakeImage('貓', 5000);
    const imgPath = path.join(dir, '貓 #1.png');
    await fs.writeFile(imgPath, img);
    const d = await digestFile(imgPath);
    expect(d).toEqual({ size: 5000, crc32: zlib.crc32(img), sha256: sha256Hex(img) });
    const json = Buffer.from(JSON.stringify({ a: '中文', b: [1, 2, 3] }, null, 2));
    const date = new Date(2026, 10, 25, 9, 30, 41); // 當地時間；秒數只存偶數
    const target = path.join(dir, 'out.zip');
    const { bytes } = await writeZip(
      target,
      [
        { name: 'manifest.json', data: json, method: 'deflate' },
        { name: 'gallery/貓 #1.png', file: imgPath, size: d.size, crc32: d.crc32 },
      ],
      { date },
    );
    const buf = await fs.readFile(target);
    expect(buf.length).toBe(bytes);
    const { entries, eocd } = parseZipRaw(buf);
    expect(eocd).toMatchObject({ count: 2, commentLength: 0 });
    expect(entries.map((e) => e.name)).toEqual(['manifest.json', 'gallery/貓 #1.png']);
    const [m, g] = entries;
    expect(m).toMatchObject({ method: 8, versionNeeded: 20, versionMadeBy: 20, flags: 0x0800, size: json.length, crc32: zlib.crc32(json) });
    expect(g).toMatchObject({ method: 0, versionNeeded: 10, versionMadeBy: 20, flags: 0x0800, size: 5000, compressedSize: 5000, crc32: zlib.crc32(img) });
    for (const e of entries) {
      expect(e.extraLength).toBe(0);
      expect(e.externalAttributes).toBe(0);
      expect(e.local).toEqual({
        versionNeeded: e.versionNeeded, flags: e.flags, method: e.method, crc32: e.crc32,
        compressedSize: e.compressedSize, size: e.size, extraLength: 0, name: e.name,
      });
      expect(e.dosTime).toBe((9 << 11) | (30 << 5) | 20);
      expect(e.dosDate).toBe(((2026 - 1980) << 9) | (11 << 5) | 25);
    }
    expect(m.data.equals(json)).toBe(true);
    expect(g.data.equals(img)).toBe(true);
    expect(entries[0].localOffset).toBe(0);
    // 不留 .partial
    expect(await fs.readdir(dir)).toEqual(['out.zip', '貓 #1.png']);
  });

  it('自己的讀取也讀得回來', async () => {
    const target = path.join(dir, 'a.zip');
    await writeZip(target, [
      { name: 'a.txt', data: Buffer.from('hello'), method: 'store' },
      { name: '空的.json', data: Buffer.alloc(0), method: 'deflate' },
    ]);
    const all = await readAll(target);
    expect(all['a.txt'].toString()).toBe('hello');
    expect(all['空的.json'].length).toBe(0);
  });

  it('dosDateTime：1980 以前、2107 以後夾在範圍內', () => {
    expect(dosDateTime(new Date(1970, 0, 1))).toEqual({ time: 0, date: (1 << 5) | 1 });
    expect(dosDateTime(new Date(2200, 0, 1)).date).toBe((127 << 9) | (12 << 5) | 31);
  });
});

describe('writeZip 拒絕的情況（一個位元組都不寫）', () => {
  const noFiles = async () => expect(await fs.readdir(dir)).toEqual([]);

  it('超過 4 GB：TOO_LARGE（單一項目、或加起來）', async () => {
    const big = (name: string, size: number): ZipWriteEntry => ({ name, file: path.join(dir, 'nope'), size, crc32: 0 });
    await expectZipError(writeZip(path.join(dir, 'x.zip'), [big('a', 0xffffffff)]), 'TOO_LARGE');
    await expectZipError(writeZip(path.join(dir, 'x.zip'), [big('a', 0x80000000), big('b', 0x80000000)]), 'TOO_LARGE');
    await noFiles();
  });

  it('65535 個項目以上：TOO_MANY_ENTRIES', async () => {
    const entries: ZipWriteEntry[] = Array.from({ length: 0xffff }, (_, i) => ({ name: `f${i}`, data: Buffer.alloc(0), method: 'store' as const }));
    await expectZipError(writeZip(path.join(dir, 'x.zip'), entries), 'TOO_MANY_ENTRIES');
    await noFiles();
  });

  it('名稱不能用或重複：BAD_NAME', async () => {
    for (const name of ['', '../x', 'a/../b', 'a\\b', '/abs', 'dir/', 'a//b', 'nul\0']) {
      await expectZipError(writeZip(path.join(dir, 'x.zip'), [{ name, data: Buffer.alloc(1), method: 'store' }]), 'BAD_NAME');
    }
    const dup = { name: 'same', data: Buffer.alloc(1), method: 'store' as const };
    await expectZipError(writeZip(path.join(dir, 'x.zip'), [dup, dup]), 'BAD_NAME');
    await noFiles();
  });

  it('檔案在事先計算之後被改：CHANGED，不留 .partial 也不留 zip', async () => {
    const p = path.join(dir, 'img.png');
    await fs.writeFile(p, fakeImage('a', 3000));
    const d = await digestFile(p);
    await fs.writeFile(p, fakeImage('b', 3000)); // 一樣大、內容不同
    await expectZipError(writeZip(path.join(dir, 'x.zip'), [{ name: 'img.png', file: p, size: d.size, crc32: d.crc32 }]), 'CHANGED');
    await fs.writeFile(p, fakeImage('a', 4000)); // 變大
    await expectZipError(writeZip(path.join(dir, 'x.zip'), [{ name: 'img.png', file: p, size: d.size, crc32: d.crc32 }]), 'CHANGED');
    expect(await fs.readdir(dir)).toEqual(['img.png']);
  });

  it('寫到一半取消：CANCELLED，.partial 刪掉', async () => {
    const p = path.join(dir, 'big.bin');
    await fs.writeFile(p, Buffer.alloc(5 * 1024 * 1024, 7));
    const d = await digestFile(p);
    const ac = new AbortController();
    let seenPartial = false;
    const result = writeZip(path.join(dir, 'x.zip'), [{ name: 'a', file: p, size: d.size, crc32: d.crc32 }, { name: 'b', file: p, size: d.size, crc32: d.crc32 }], {
      signal: ac.signal,
      onProgress: () => {
        seenPartial ||= existsSync(path.join(dir, 'x.zip.partial'));
        ac.abort();
      },
    });
    await expectZipError(result, 'CANCELLED');
    expect(seenPartial).toBe(true);
    expect(await fs.readdir(dir)).toEqual(['big.bin']);
  });
});

describe('openZip 拒絕的情況', () => {
  const ok = (over: Parameters<typeof buildZip>[0][number] = { name: 'a.txt' }) => ({ data: Buffer.from('abc'), ...over });

  it('不是 zip：NOT_ZIP；被截斷：TRUNCATED', async () => {
    await expectZipError(openZip(await writeRaw(Buffer.from('hello, not a zip at all, just text....'))), 'NOT_ZIP');
    await expectZipError(openZip(await writeRaw(Buffer.alloc(3))), 'NOT_ZIP');
    const good = buildZip([ok(), ok({ name: 'b.txt' })]);
    await expectZipError(openZip(await writeRaw(good.subarray(0, good.length - 5))), 'TRUNCATED');
    await expectZipError(openZip(await writeRaw(good.subarray(0, 40))), 'TRUNCATED');
  });

  it('結尾記錄的目錄位置不對：CORRUPT / TRUNCATED', async () => {
    const z = buildZip([ok()]);
    const { eocd } = parseZipRaw(z);
    await expectZipError(openZip(await writeRaw(buildZip([ok()], { eocd: { cdOffset: eocd.cdOffset - 1 } }))), 'CORRUPT');
    await expectZipError(openZip(await writeRaw(buildZip([ok()], { eocd: { cdSize: eocd.cdSize + 10 } }))), 'TRUNCATED');
  });

  it('zip64：結尾記錄、項目欄位、zip64 定位記錄', async () => {
    await expectZipError(openZip(await writeRaw(buildZip([ok()], { eocd: { count: 0xffff, countOnDisk: 0xffff } }))), 'ZIP64');
    await expectZipError(openZip(await writeRaw(buildZip([ok()], { eocd: { cdOffset: 0xffffffff } }))), 'ZIP64');
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: 'a', size: 0xffffffff, method: 8 })]))), 'ZIP64');
    await expectZipError(openZip(await writeRaw(buildZip([ok()], { zip64Locator: true }))), 'ZIP64');
  });

  it('分割的 zip：MULTI_DISK', async () => {
    await expectZipError(openZip(await writeRaw(buildZip([ok()], { eocd: { disk: 1 } }))), 'MULTI_DISK');
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: 'a', diskStart: 1 })]))), 'MULTI_DISK');
  });

  it('加密：ENCRYPTED（傳統加密、強加密、AES 方法 99）', async () => {
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: 'a', flags: 0x0801 })]))), 'ENCRYPTED');
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: 'a', flags: 0x0840 })]))), 'ENCRYPTED');
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: 'a', method: 99, compressed: Buffer.from('xx') })]))), 'ENCRYPTED');
  });

  it('不支援的壓縮方法（bzip2 12、LZMA 14）：UNSUPPORTED_METHOD', async () => {
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: 'a', method: 12, compressed: Buffer.from('xx') })]))), 'UNSUPPORTED_METHOD');
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: 'a', method: 14, compressed: Buffer.from('xx') })]))), 'UNSUPPORTED_METHOD');
  });

  it('檔名不是 UTF-8（Big5 的「貓.png」、沒設旗標）：BAD_NAME_ENCODING；UTF-8 但沒設旗標（macOS）照收', async () => {
    const big5 = Buffer.concat([Buffer.from([0xbf, 0xdf]), Buffer.from('.png')]);
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: big5, flags: 0 })]))), 'BAD_NAME_ENCODING');
    const reader = await openZip(await writeRaw(buildZip([ok({ name: '貓.png', flags: 0 })])));
    expect(reader.entries.map((e) => e.name)).toEqual(['貓.png']);
    await reader.close();
  });

  it('同名項目、本機檔頭名稱不同、項目重疊、STORED 大小不一致：CORRUPT', async () => {
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: 'a' }), ok({ name: 'a' })]))), 'CORRUPT');
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: 'gallery/a.png', localName: 'gallery/b.png' })]))), 'CORRUPT');
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: 'a' }), ok({ name: 'b', pointToEntry: 0 })]))), 'CORRUPT');
    await expectZipError(openZip(await writeRaw(buildZip([ok({ name: 'a', size: 2 })]))), 'CORRUPT');
  });

  it('資料描述（Windows、Java 寫的 zip）照收：以中央目錄的大小為準', async () => {
    const data = fakeImage('dd', 2000);
    const all = await readAll(await writeRaw(buildZip([{ name: 'a', data, method: 8, dataDescriptor: true }, { name: 'b', data, dataDescriptor: true }])));
    expect(all.a.equals(data)).toBe(true);
    expect(all.b.equals(data)).toBe(true);
  });
});

describe('解壓時的檢查', () => {
  it('CRC 不符：CRC_MISMATCH', async () => {
    const reader = await openZip(await writeRaw(buildZip([{ name: 'a', data: Buffer.from('abc'), crc32: 1234 }])));
    await expectZipError(reader.readBuffer(reader.entries[0], { maxBytes: 100 }), 'CRC_MISMATCH');
    await reader.close();
  });

  it('zip 炸彈：宣稱 100 位元組、實際解出 50 MB → 解到超過就停（SIZE_MISMATCH），不會把 50 MB 全交出去', async () => {
    const huge = Buffer.alloc(50 * 1024 * 1024);
    const reader = await openZip(await writeRaw(buildZip([{ name: 'bomb', data: huge, method: 8, size: 100, crc32: 0 }])));
    let delivered = 0;
    await expectZipError(reader.stream(reader.entries[0], (c) => void (delivered += c.length)), 'SIZE_MISMATCH');
    expect(delivered).toBeLessThanOrEqual(100);
    await reader.close();
  });

  it('解出來比宣稱的小：SIZE_MISMATCH；宣稱超過上限：ENTRY_TOO_LARGE（不開始解）', async () => {
    const data = Buffer.from('short');
    const reader = await openZip(await writeRaw(buildZip([{ name: 'a', data, method: 8, size: 500 }])));
    await expectZipError(reader.readBuffer(reader.entries[0], { maxBytes: 1000 }), 'SIZE_MISMATCH');
    await expectZipError(reader.readBuffer(reader.entries[0], { maxBytes: 499 }), 'ENTRY_TOO_LARGE');
    await reader.close();
  });

  it('壓縮內容壞掉：CORRUPT', async () => {
    const reader = await openZip(await writeRaw(buildZip([{ name: 'a', data: Buffer.from('x'.repeat(100)), method: 8, compressed: Buffer.from([0xff, 0xff, 0xff, 0xff]) }])));
    await expectZipError(reader.readBuffer(reader.entries[0], { maxBytes: 1000 }), 'CORRUPT');
    await reader.close();
  });

  it('取消：CANCELLED', async () => {
    const reader = await openZip(await writeRaw(buildZip([{ name: 'a', data: Buffer.alloc(3 * 1024 * 1024, 1) }])));
    const ac = new AbortController();
    await expectZipError(reader.stream(reader.entries[0], () => ac.abort(), { signal: ac.signal }), 'CANCELLED');
    await reader.close();
  });

  it('大檔串流：40 MB 一段一段交出（每段最多 1 MB），寫和讀都不用整個放進記憶體', async () => {
    const big = fakeImage('big', 40 * 1024 * 1024);
    const src = path.join(dir, 'big.png');
    await fs.writeFile(src, big);
    const d = await digestFile(src);
    const target = path.join(dir, 'big.zip');
    let writeChunks = 0;
    await writeZip(target, [{ name: 'gallery/big.png', file: src, size: d.size, crc32: d.crc32 }], { onProgress: () => void writeChunks++ });
    expect(writeChunks).toBeGreaterThanOrEqual(40);
    const reader = await openZip(target);
    const sizes: number[] = [];
    const hash = crypto.createHash('sha256');
    await reader.stream(reader.entries[0], (c) => {
      sizes.push(c.length);
      hash.update(c);
    });
    await reader.close();
    expect(sizes.length).toBeGreaterThanOrEqual(40);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1024 * 1024);
    expect(hash.digest('hex')).toBe(sha256Hex(big));
  }, 60_000);
});
