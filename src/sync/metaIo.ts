// 同步核心：讀進來的同步資訊（資料檔的 _sync、雲端檔的 _sync）逐項檢查，以及只取要上傳的部分。
// 格式見 model.ts。檔案裡的 _sync 就是 SyncMetaLocal 原樣寫成 JSON（存檔時寫成一行，見 size.ts 的 stringifyDataFile）。
// 純 TypeScript，手機和電腦共用。

import { SYNC_FORMAT_VERSION } from './format.ts';
import { isHlc } from './hlc.ts';
import { isDataSetId, isDeviceId } from './model.ts';
import type { CounterState, SyncMetaLocal, SyncMetaShared } from './model.ts';

/** 同步資訊的樣子不對時丟的錯誤（code 固定是 SYNC_META_INVALID） */
export class SyncMetaError extends Error {
  readonly code = 'SYNC_META_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'SyncMetaError';
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function fail(path: string, what: string): never {
  throw new SyncMetaError(`同步資訊的 ${path} ${what}`);
}

function objectAt(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = raw[key];
  if (!isPlainObject(v)) fail(key, '不是物件');
  return v;
}

function checkHlcMap(map: Record<string, unknown>, path: string): void {
  for (const [k, v] of Object.entries(map)) if (!isHlc(v)) fail(`${path}["${k}"]`, '不是 HLC');
}

function checkCounters(map: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(map)) {
    const path = `counters["${k}"]`;
    if (!isPlainObject(v)) fail(path, '不是物件');
    const state = v as Partial<CounterState> & Record<string, unknown>;
    if (state.b !== undefined && (typeof state.b !== 'number' || !Number.isFinite(state.b))) fail(`${path}.b`, '不是數字');
    if (!isPlainObject(state.c)) fail(`${path}.c`, '不是物件');
    for (const [dev, cell] of Object.entries(state.c)) {
      if (
        !Array.isArray(cell) ||
        cell.length !== 2 ||
        typeof cell[0] !== 'number' ||
        !Number.isFinite(cell[0]) ||
        !isHlc(cell[1])
      ) {
        fail(`${path}.c["${dev}"]`, '不是 [數字, HLC]');
      }
    }
  }
}

/**
 * 檢查並取出同步資訊的共用部分（雲端檔的 _sync 也用這個檢查）。
 * 格式版本比這版程式新時也丟 SyncMetaError（呼叫端應該先用 format.ts 的 readSyncFormat 擋下）。
 */
export function parseSharedMeta(raw: unknown): SyncMetaShared {
  if (!isPlainObject(raw)) throw new SyncMetaError('同步資訊不是物件');
  const { formatVersion, dataSetId, deviceId, saveNo, clock, floor, retired } = raw;
  if (typeof formatVersion !== 'number' || !Number.isInteger(formatVersion) || formatVersion < 1 || formatVersion > SYNC_FORMAT_VERSION) {
    fail('formatVersion', `不是這版程式認得的版本（${String(formatVersion)}）`);
  }
  if (!isDataSetId(dataSetId)) fail('dataSetId', '格式不對');
  if (!isDeviceId(deviceId)) fail('deviceId', '格式不對');
  if (typeof saveNo !== 'number' || !Number.isSafeInteger(saveNo) || saveNo < 0) fail('saveNo', '不是非負整數');
  if (!isHlc(clock)) fail('clock', '不是 HLC');
  if (!isHlc(floor)) fail('floor', '不是 HLC');
  const stamps = objectAt(raw, 'stamps');
  for (const [k, v] of Object.entries(stamps)) {
    if (!isPlainObject(v)) fail(`stamps["${k}"]`, '不是物件');
    checkHlcMap(v, `stamps["${k}"]`);
  }
  const created = objectAt(raw, 'created');
  checkHlcMap(created, 'created');
  const pos = objectAt(raw, 'pos');
  for (const [k, v] of Object.entries(pos)) if (typeof v !== 'string') fail(`pos["${k}"]`, '不是字串');
  const deleted = objectAt(raw, 'deleted');
  for (const [k, v] of Object.entries(deleted)) {
    if (!isPlainObject(v)) fail(`deleted["${k}"]`, '不是物件');
    checkHlcMap(v, `deleted["${k}"]`);
  }
  const counters = objectAt(raw, 'counters');
  checkCounters(counters);
  if (retired !== undefined && (!Array.isArray(retired) || !retired.every(isDeviceId))) fail('retired', '不是裝置代號的清單');
  const out: SyncMetaShared = {
    formatVersion,
    dataSetId,
    deviceId,
    saveNo,
    clock,
    floor,
    stamps: stamps as SyncMetaShared['stamps'],
    created: created as SyncMetaShared['created'],
    pos: pos as SyncMetaShared['pos'],
    deleted: deleted as SyncMetaShared['deleted'],
    counters: counters as SyncMetaShared['counters'],
  };
  if (retired !== undefined) out.retired = [...(retired as string[])];
  return out;
}

/** 檢查並取出資料檔裡的 _sync（共用部分加上 base） */
export function parseLocalMeta(raw: unknown): SyncMetaLocal {
  const shared = parseSharedMeta(raw);
  const base = (raw as Record<string, unknown>).base;
  if (!isPlainObject(base)) fail('base', '不是物件');
  return { ...shared, base };
}

/** 要上傳的部分：去掉只在本機的 base */
export function toSharedMeta(meta: SyncMetaLocal | SyncMetaShared): SyncMetaShared {
  if (!('base' in meta)) return meta;
  const { base: _omitted, ...shared } = meta;
  return shared;
}
