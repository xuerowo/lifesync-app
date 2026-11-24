import { describe, expect, it } from 'vitest';
import {
  SYNC_FORMAT_VERSION,
  carryOverSyncMeta,
  readSyncFormat,
  stripSyncMeta,
  syncMetaOf,
} from '../src/sync/format.ts';

describe('readSyncFormat', () => {
  it('沒有 _sync（現在的使用者資料）：不擋', () => {
    expect(readSyncFormat({ majorTasks: [] })).toEqual({ present: false, version: null, tooNew: false });
    expect(readSyncFormat(null)).toEqual({ present: false, version: null, tooNew: false });
    expect(readSyncFormat([1])).toEqual({ present: false, version: null, tooNew: false });
  });

  it('版本號不超過這版認得的：不擋', () => {
    expect(readSyncFormat({ _sync: { formatVersion: 1 } })).toEqual({ present: true, version: 1, tooNew: false });
    expect(readSyncFormat({ _sync: { formatVersion: SYNC_FORMAT_VERSION } }).tooNew).toBe(false);
  });

  it('版本號比這版新：擋', () => {
    expect(readSyncFormat({ _sync: { formatVersion: SYNC_FORMAT_VERSION + 1 } })).toEqual({
      present: true,
      version: SYNC_FORMAT_VERSION + 1,
      tooNew: true,
    });
  });

  it('有 _sync 但認不得（不是物件、沒有版本號、版本號怪怪的）：一律擋', () => {
    for (const meta of [null, 'x', 3, [], {}, { formatVersion: '1' }, { formatVersion: 0 }, { formatVersion: 1.5 }, { formatVersion: NaN }]) {
      expect(readSyncFormat({ _sync: meta })).toMatchObject({ present: true, tooNew: true });
    }
  });
});

describe('stripSyncMeta', () => {
  it('沒有 _sync 時回傳同一個物件（完全不動）', () => {
    const data = { a: 1 };
    expect(stripSyncMeta(data)).toBe(data);
    expect(stripSyncMeta(null)).toBe(null);
    const arr = [1];
    expect(stripSyncMeta(arr)).toBe(arr);
  });

  it('有 _sync 時去掉它，不修改傳入的物件', () => {
    const data = { a: 1, _sync: { formatVersion: 1 }, b: 2 };
    const out = stripSyncMeta(data);
    expect(out).toEqual({ a: 1, b: 2 });
    expect(Object.keys(out)).toEqual(['a', 'b']);
    expect(data._sync).toEqual({ formatVersion: 1 });
  });
});

describe('carryOverSyncMeta', () => {
  const last = { formatVersion: 1, deviceId: 'abc' };

  it('要存的內容沒有 _sync、資料檔上有：帶過去（同一份，不複製也不修改）', () => {
    const payload = { a: 1 };
    const out = carryOverSyncMeta(payload, last);
    expect(out).toEqual({ a: 1, _sync: last });
    expect(syncMetaOf(out)).toBe(last);
    expect(payload).toEqual({ a: 1 });
  });

  it('_sync 是 undefined 也當成沒有', () => {
    expect(carryOverSyncMeta({ a: 1, _sync: undefined }, last)).toEqual({ a: 1, _sync: last });
  });

  it('要存的內容自己有 _sync，或資料檔上沒有：回傳同一個物件', () => {
    const own = { a: 1, _sync: { formatVersion: 1, deviceId: 'mine' } };
    expect(carryOverSyncMeta(own, last)).toBe(own);
    const plain = { a: 1 };
    expect(carryOverSyncMeta(plain, undefined)).toBe(plain);
  });
});
