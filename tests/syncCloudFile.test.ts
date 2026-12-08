import { describe, it, expect, beforeAll } from 'vitest';
import {
  LSYNC_HEADER_VERSION,
  LSYNC_MIN_PAYLOAD,
  LSYNC_PBKDF2_ITERATIONS,
  LsyncError,
  decodeLsync,
  encodeLsync,
  isLsyncError,
  peekHeader,
  type LsyncErrorCode,
} from '../src/sync/cloudFile.ts';
import { ZERO_HLC, formatHlc } from '../src/sync/hlc.ts';
import { SYNC_FORMAT_VERSION } from '../src/sync/format.ts';
import type { CloudDoc, SyncMetaShared } from '../src/sync/model.ts';
import { clearKeyCacheForTest, decryptBytes, encryptData } from '../src/utils/crypto.ts';

const PASSWORD = '測試用主密碼 correct horse';
const DATA_SET = '0123456789abcdef';
const DEVICE = 'a1b2c3d4e5f6';
const CLOCK = formatHlc({ ms: Date.UTC(2026, 10, 24), counter: 3, deviceId: DEVICE });

function sampleDoc(meta: Partial<SyncMetaShared> = {}, extra: Record<string, unknown> = {}): CloudDoc {
  return {
    majorTasks: [],
    notes: [{ id: 'n1', title: '讀書筆記', content: '第一行\n第二行' }],
    lotteryTickets: 3,
    ...extra,
    _sync: {
      formatVersion: 1,
      dataSetId: DATA_SET,
      deviceId: DEVICE,
      saveNo: 42,
      clock: CLOCK,
      floor: ZERO_HLC,
      stamps: {},
      created: {},
      pos: {},
      deleted: {},
      counters: { '@settings.lotteryTickets': { b: 3, c: {} } },
      ...meta,
    },
  };
}

/** 丟出的錯誤代碼；沒有丟錯時回傳 'OK' */
async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<LsyncErrorCode | 'OK' | 'OTHER'> {
  try {
    await (typeof p === 'function' ? p() : p);
    return 'OK';
  } catch (e) {
    return isLsyncError(e) ? e.code : 'OTHER';
  }
}

/** 改過檔頭後重新算檢查碼（模擬「檔頭被有心人改過、檢查碼也跟著改」） */
async function withFixedDigest(bytes: Uint8Array): Promise<Uint8Array> {
  const { payloadOffset } = peekHeader(bytes);
  const digestOffset = payloadOffset - 32;
  const input = new Uint8Array(digestOffset + bytes.length - payloadOffset);
  input.set(bytes.subarray(0, digestOffset), 0);
  input.set(bytes.subarray(payloadOffset), digestOffset);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  const out = new Uint8Array(bytes);
  out.set(digest, digestOffset);
  return out;
}

/** gzip 解壓縮（測試自己解，不經過 decodeLsync） */
async function gunzipBytes(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}

/**
 * 用新檔的檔頭、換上別的加密內容做出一個檔（檔案格式欄位、內容長度、檢查碼都跟著改）。
 * fileFormat 1 + 沒壓縮的 JSON ＝ 改版前（還沒壓縮）的舊檔
 */
async function withPayload(base: Uint8Array, fileFormat: number, payload: Uint8Array): Promise<Uint8Array> {
  const { payloadOffset } = peekHeader(base);
  const out = new Uint8Array(payloadOffset + payload.length);
  out.set(base.subarray(0, payloadOffset));
  const view = new DataView(out.buffer);
  view.setUint16(8, fileFormat);
  view.setUint32(22, payload.length);
  out.set(payload, payloadOffset);
  return withFixedDigest(out);
}

let file: Uint8Array;

beforeAll(async () => {
  file = await encodeLsync(sampleDoc(), PASSWORD);
});

describe('encodeLsync / decodeLsync（雲端同步檔）', () => {
  it('加密後解密還原同樣的內容', async () => {
    const { doc, header } = await decodeLsync(file, PASSWORD);
    expect(doc).toEqual(sampleDoc());
    expect(header.deviceId).toBe(DEVICE);
  });

  it('也接受 ArrayBuffer', async () => {
    const copy = file.slice().buffer;
    expect((await decodeLsync(copy, PASSWORD)).doc).toEqual(sampleDoc());
  });

  it('明文檔頭不用主密碼就讀得到', () => {
    const h = peekHeader(file);
    expect(h).toMatchObject({
      headerVersion: LSYNC_HEADER_VERSION,
      formatVersion: 1,
      iterations: LSYNC_PBKDF2_ITERATIONS,
      dataSetId: DATA_SET,
      deviceId: DEVICE,
      saveNo: 42,
      clock: CLOCK,
    });
    expect(h.payloadOffset + h.payloadLength).toBe(file.length);
    expect(new TextDecoder().decode(file.subarray(0, 5))).toBe('LSYNC');
  });

  it('檔頭後面就是 src/utils/crypto.ts 的格式（salt16|iv12|密文+驗證碼），解開後是 gzip 壓縮過的 JSON', async () => {
    const h = peekHeader(file);
    expect(h.payloadLength).toBeGreaterThanOrEqual(LSYNC_MIN_PAYLOAD);
    expect(h.compressed).toBe(true);
    const packed = await decryptBytes(file.subarray(h.payloadOffset), PASSWORD);
    const text = new TextDecoder().decode(await gunzipBytes(packed));
    expect(JSON.parse(text)).toEqual(sampleDoc());
  });

  it('壓縮過的檔，檔頭的檔案格式欄位是 資料格式版本 + 1（舊版程式只認得 1，會當成「格式太新」跳過、提示更新）', () => {
    expect(new DataView(file.buffer, file.byteOffset).getUint16(8)).toBe(2);
    expect(peekHeader(file)).toMatchObject({ formatVersion: 1, compressed: true });
  });

  it('改版前沒壓縮的舊檔（檔案格式 1）照樣讀得懂', async () => {
    const plain = new Uint8Array(await encryptData(JSON.stringify(sampleDoc()), PASSWORD));
    const legacy = await withPayload(file, 1, plain);
    expect(peekHeader(legacy)).toMatchObject({ formatVersion: 1, compressed: false });
    const { doc, header } = await decodeLsync(legacy, PASSWORD);
    expect(doc).toEqual(sampleDoc());
    expect(header.compressed).toBe(false);
  });

  it('標成壓縮、內容卻不是 gzip：LSYNC_CORRUPT（不是主密碼不對）', async () => {
    const notGzip = new Uint8Array(await encryptData(JSON.stringify(sampleDoc()), PASSWORD));
    expect(await codeOf(decodeLsync(await withPayload(file, 2, notGzip), PASSWORD))).toBe('LSYNC_CORRUPT');
  });

  it('重複多的內容壓縮後小很多', async () => {
    const notes = Array.from({ length: 2000 }, (_, i) => ({ id: `n${i}`, title: `第 ${i} 篇筆記`, content: '今天讀了第三章，重點整理如下。' }));
    const doc = sampleDoc({}, { notes });
    const big = await encodeLsync(doc, PASSWORD);
    expect(big.length).toBeLessThan(JSON.stringify(doc).length / 4);
    expect((await decodeLsync(big, PASSWORD)).doc).toEqual(doc);
  });

  it('同一個 salt 先用錯的主密碼、再用對的：記住的金鑰不會拿錯，照樣解得開', async () => {
    clearKeyCacheForTest();
    expect(await codeOf(decodeLsync(file, 'wrong password'))).toBe('LSYNC_WRONG_PASSWORD');
    expect((await decodeLsync(file, PASSWORD)).doc).toEqual(sampleDoc());
    expect(await codeOf(decodeLsync(file, 'wrong password'))).toBe('LSYNC_WRONG_PASSWORD');
    expect((await decodeLsync(file, PASSWORD)).doc).toEqual(sampleDoc());
  });

  it('同一個主密碼連續加密：沿用同一個 salt（金鑰只算一次），IV 每次都不同', async () => {
    const first = await encodeLsync(sampleDoc(), PASSWORD);
    const again = await encodeLsync(sampleDoc(), PASSWORD);
    const a = first.subarray(peekHeader(first).payloadOffset);
    const b = again.subarray(peekHeader(again).payloadOffset);
    expect(Array.from(a.subarray(0, 16))).toEqual(Array.from(b.subarray(0, 16)));
    expect(Array.from(a.subarray(16, 28))).not.toEqual(Array.from(b.subarray(16, 28)));
    const other = await encodeLsync(sampleDoc(), 'another password');
    expect(Array.from(other.subarray(peekHeader(other).payloadOffset).subarray(0, 16))).not.toEqual(Array.from(a.subarray(0, 16)));
  });

  it('存檔序號最大可以到 2^53-1', async () => {
    const big = await encodeLsync(sampleDoc({ saveNo: Number.MAX_SAFE_INTEGER }), PASSWORD);
    expect(peekHeader(big).saveNo).toBe(Number.MAX_SAFE_INTEGER);
    expect((await decodeLsync(big, PASSWORD)).header.saveNo).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('主密碼不對：LSYNC_WRONG_PASSWORD（不是「檔案壞了」）', async () => {
    expect(await codeOf(decodeLsync(file, 'wrong password'))).toBe('LSYNC_WRONG_PASSWORD');
  });

  it('另一組資料：LSYNC_DIFFERENT_DATA_SET（不必主密碼就分得出來）', async () => {
    expect(await codeOf(decodeLsync(file, 'wrong password', { expectDataSetId: 'fedcba9876543210' }))).toBe(
      'LSYNC_DIFFERENT_DATA_SET',
    );
    expect(await codeOf(decodeLsync(file, PASSWORD, { expectDataSetId: DATA_SET }))).toBe('OK');
  });

  it('格式版本比這個程式新：LSYNC_FORMAT_TOO_NEW（檔頭照樣讀得到）', async () => {
    const newer = await encodeLsync(sampleDoc({ formatVersion: SYNC_FORMAT_VERSION + 1 }), PASSWORD);
    expect(peekHeader(newer).formatVersion).toBe(SYNC_FORMAT_VERSION + 1);
    expect(await codeOf(decodeLsync(newer, PASSWORD))).toBe('LSYNC_FORMAT_TOO_NEW');
  });

  it('檔頭版本比這個程式新：LSYNC_HEADER_TOO_NEW', async () => {
    const newer = new Uint8Array(file);
    newer[5] = LSYNC_HEADER_VERSION + 1;
    expect(await codeOf(() => peekHeader(newer))).toBe('LSYNC_HEADER_TOO_NEW');
    expect(await codeOf(decodeLsync(newer, PASSWORD))).toBe('LSYNC_HEADER_TOO_NEW');
  });

  it('PBKDF2 次數不支援：LSYNC_UNSUPPORTED_KDF', async () => {
    const changed = new Uint8Array(file);
    new DataView(changed.buffer).setUint32(10, 200000);
    expect(await codeOf(decodeLsync(await withFixedDigest(changed), PASSWORD))).toBe('LSYNC_UNSUPPORTED_KDF');
  });

  it('檔頭被改過（檢查碼也重算）：解密後發現和內容對不上，LSYNC_HEADER_MISMATCH', async () => {
    const changed = new Uint8Array(file);
    new DataView(changed.buffer).setUint32(18, 43); // 存檔序號 42 → 43
    const fixed = await withFixedDigest(changed);
    expect(peekHeader(fixed).saveNo).toBe(43);
    expect(await codeOf(decodeLsync(fixed, PASSWORD))).toBe('LSYNC_HEADER_MISMATCH');
  });

  it('不是同步檔（舊的 lifesync_backup_e2ee.dat 格式、亂碼、空檔）', async () => {
    const legacy = new Uint8Array(await encryptData('{"a":1}', PASSWORD));
    expect(await codeOf(decodeLsync(legacy, PASSWORD))).toBe('LSYNC_NOT_LSYNC');
    expect(await codeOf(decodeLsync(new TextEncoder().encode('hello world, not a sync file'), PASSWORD))).toBe('LSYNC_NOT_LSYNC');
    expect(await codeOf(decodeLsync(new Uint8Array(0), PASSWORD))).toBe('LSYNC_TRUNCATED');
  });

  it('每一個位置被截斷（上傳到一半）都是 LSYNC_TRUNCATED', async () => {
    for (let len = 0; len < file.length; len++) {
      const cut = file.subarray(0, len);
      expect(await codeOf(() => peekHeader(cut)), `截到 ${len} 個位元組`).toBe('LSYNC_TRUNCATED');
      expect(await codeOf(decodeLsync(cut, PASSWORD)), `截到 ${len} 個位元組`).toBe('LSYNC_TRUNCATED');
    }
  });

  it('後面多了東西：LSYNC_CORRUPT', async () => {
    const longer = new Uint8Array(file.length + 3);
    longer.set(file);
    expect(await codeOf(() => peekHeader(longer))).toBe('LSYNC_CORRUPT');
    expect(await codeOf(decodeLsync(longer, PASSWORD))).toBe('LSYNC_CORRUPT');
  });

  it('任何一個位元組壞掉都不會被當成「主密碼不對」或成功；加密內容裡壞掉一定是 LSYNC_CORRUPT', async () => {
    const { payloadOffset } = peekHeader(file);
    const allowedInHeader = new Set(['LSYNC_NOT_LSYNC', 'LSYNC_CORRUPT', 'LSYNC_TRUNCATED', 'LSYNC_HEADER_TOO_NEW']);
    for (let i = 0; i < file.length; i++) {
      const bad = new Uint8Array(file);
      bad[i] ^= 0x01;
      const code = await codeOf(decodeLsync(bad, PASSWORD));
      if (i >= payloadOffset - 32) expect(code, `第 ${i} 個位元組`).toBe('LSYNC_CORRUPT');
      else expect(allowedInHeader.has(code), `第 ${i} 個位元組：${code}`).toBe(true);
    }
  });

  it('錯誤是 LsyncError，帶固定的 code', async () => {
    try {
      await decodeLsync(file, 'nope');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(LsyncError);
      expect((e as LsyncError).code).toBe('LSYNC_WRONG_PASSWORD');
      expect(isLsyncError(e, 'LSYNC_WRONG_PASSWORD')).toBe(true);
      expect(isLsyncError(e, 'LSYNC_CORRUPT')).toBe(false);
    }
  });
});

describe('encodeLsync 拒絕不該上傳的內容', () => {
  it('_sync.base 只在本機', async () => {
    const doc = sampleDoc();
    (doc._sync as unknown as Record<string, unknown>).base = {};
    await expect(encodeLsync(doc, PASSWORD)).rejects.toThrow(TypeError);
  });

  it('只屬於這台的欄位（cloudConfig、rewardFolderPath）', async () => {
    await expect(encodeLsync(sampleDoc({}, { cloudConfig: {} }), PASSWORD)).rejects.toThrow(TypeError);
    await expect(encodeLsync(sampleDoc({}, { rewardFolderPath: '' }), PASSWORD)).rejects.toThrow(TypeError);
  });

  it('檔頭要的值不正確', async () => {
    await expect(encodeLsync(sampleDoc({ deviceId: 'XYZ' }), PASSWORD)).rejects.toThrow(TypeError);
    await expect(encodeLsync(sampleDoc({ dataSetId: 'short' }), PASSWORD)).rejects.toThrow(TypeError);
    await expect(encodeLsync(sampleDoc({ saveNo: -1 }), PASSWORD)).rejects.toThrow(TypeError);
    await expect(encodeLsync(sampleDoc({ saveNo: 2 ** 53 }), PASSWORD)).rejects.toThrow(TypeError);
    await expect(encodeLsync(sampleDoc({ clock: 'not-a-clock' }), PASSWORD)).rejects.toThrow(TypeError);
    await expect(encodeLsync(sampleDoc({ formatVersion: 0 }), PASSWORD)).rejects.toThrow(TypeError);
    await expect(encodeLsync({ a: 1 } as unknown as CloudDoc, PASSWORD)).rejects.toThrow(TypeError);
  });
});
