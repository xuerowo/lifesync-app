// 同步核心：資料檔的寫法（_sync 寫成一行）與大小量測。
// 第 1 階段計畫草稿第 16 點：資料＋base＋戳記＋位置鍵如果整份縮排寫出來可能到 1.5～3 MB，每 0.5 秒寫一次太大。
// 所以資料照舊縮排（人看得懂、和現在的檔案一樣），_sync（含 base）寫成一行、不縮排。
// 存檔那一層（electron/storage.ts、src/platform/capacitorData.ts，第 9 部分接上）改用 stringifyDataFile 寫檔。
// 純 TypeScript，手機和電腦共用。

import { SYNC_META_KEY } from './format.ts';

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 資料檔的文字：_sync 以外照 JSON.stringify(…, null, 2) 縮排，_sync 放在最後、寫成一行。
 * 沒有 _sync 時和 JSON.stringify(payload, null, 2) 一模一樣。結果是合法的 JSON，讀回來和 payload 相同。
 */
export function stringifyDataFile(payload: Readonly<Record<string, unknown>>): string {
  if (!isPlainObject(payload) || payload[SYNC_META_KEY] === undefined) return JSON.stringify(payload, null, 2);
  const { [SYNC_META_KEY]: meta, ...rest } = payload;
  const head = JSON.stringify(rest, null, 2);
  const line = `"${SYNC_META_KEY}": ${JSON.stringify(meta)}`;
  if (head === '{}') return `{\n  ${line}\n}`;
  // head 一定以 "\n}" 結尾
  return `${head.slice(0, -2)},\n  ${line}\n}`;
}

const utf8Length = (s: string): number => new TextEncoder().encode(s).length;

export interface SyncSizeReport {
  /** 不含 _sync 的資料檔大小（照現在的寫法縮排；就是「現在的檔案」大小） */
  dataBytes: number;
  /** _sync 寫成一行的大小（含 base） */
  syncBytes: number;
  /** 其中 base 的大小 */
  baseBytes: number;
  /** 其中戳記、建立時間、位置鍵、刪除記號、計數器各自的大小 */
  parts: Record<'stamps' | 'created' | 'pos' | 'deleted' | 'counters', number>;
  /** stringifyDataFile 寫出來的整個檔案 */
  totalBytes: number;
  /** totalBytes / dataBytes */
  ratio: number;
}

/** 量資料檔各部分的大小（UTF-8 位元組） */
export function measureSyncSize(payload: Readonly<Record<string, unknown>>): SyncSizeReport {
  const { [SYNC_META_KEY]: meta, ...rest } = payload;
  const dataBytes = utf8Length(JSON.stringify(rest, null, 2));
  const m = isPlainObject(meta) ? meta : {};
  const size = (v: unknown) => (v === undefined ? 0 : utf8Length(JSON.stringify(v)));
  const totalBytes = utf8Length(stringifyDataFile(payload));
  return {
    dataBytes,
    syncBytes: size(meta),
    baseBytes: size(m.base),
    parts: {
      stamps: size(m.stamps),
      created: size(m.created),
      pos: size(m.pos),
      deleted: size(m.deleted),
      counters: size(m.counters),
    },
    totalBytes,
    ratio: totalBytes / dataBytes,
  };
}
