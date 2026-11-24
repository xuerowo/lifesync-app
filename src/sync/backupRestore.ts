// 「載入最近備份」（資料檔讀不出來時）要用什麼內容開檔（第 1 階段計畫修訂 A56、第 1 階段計畫草稿 S2-11）。
//
// 每日備份是「今天第一次存檔前」的資料檔。如果那時的資料檔被舊版程式（不認得 _sync）改過，
// 備份裡就有「還沒蓋戳記」的修改：內容和 _sync.base 不一樣。新版開那個檔時，這些修改已經用當時的代號蓋了戳記、
// 寫進資料檔（備份就是那次寫入前拍的），之後也可能同步出去了。
// 載入備份時強制換代號（A4），如果照常讓開檔比對把這些修改用新代號再蓋一次，已經同步出去的券、完成次數會重複算。
//
// 所以：
// - 備份沒有還沒蓋戳記的修改（一般情況）：原樣開（換代號），然後同步。比備份新的變動從雲端合併回來
//   （手機同步設計第 6 節：載入最近備份只救回這台，什麼都不會少）
// - 有、而且雲端已經有這台在備份之後寫的狀態：只用備份記得的內容（base）開，還沒蓋戳記的那些修改由同步從雲端拿回來
// - 有、但雲端沒有這台之後寫的狀態（那些修改從來沒同步出去）：原樣開，用新代號蓋戳記（不會重複）
// - 連不上雲端、雲端檔讀不出來（判斷不了）：原樣開（和離線時從備份自己的同步資訊開始一樣）。這時如果那些修改其實已經同步出去，
//   還是會重複算一次（已知限制，只在「舊版程式改過資料＋資料檔壞掉＋離線載入備份」同時發生時）
// - 備份沒有 _sync（轉換前的舊備份）：開檔後第一次同步會加入雲端那組資料，加入後再「整份還原」成備份的內容（S2-11）

import type { SyncTransport } from '../platform/syncTransport.ts';
import { normalizeData } from '../shared/defaultData.ts';
import { deepEqual } from './canonical.ts';
import { decodeLsync, peekHeader } from './cloudFile.ts';
import { SYNC_DIR, parseSyncDirName } from './cloudLayout.ts';
import { SYNC_META_KEY, readSyncFormat, stripSyncMeta } from './format.ts';
import { syncContentOf, withLocalOnly } from './index.ts';
import { parseLocalMeta } from './metaIo.ts';
import type { SyncMetaLocal, SyncMetaShared } from './model.ts';

/** 備份裡還沒蓋戳記的修改 */
export interface UntrackedBackupChanges {
  /** 備份的同步資訊 */
  meta: SyncMetaLocal;
  /** 只含已經蓋過戳記的內容的資料檔（_sync.base 加上這台的本機欄位，_sync 原樣），用來代替備份開檔 */
  trackedFile: Record<string, unknown>;
}

/**
 * 備份的內容和它的 _sync.base 不一樣（舊版程式改過、還沒蓋戳記）時回傳那份同步資訊和只含已蓋戳記內容的資料檔；
 * 一樣、沒有 _sync、格式太新、同步資訊壞了都回傳 null（照一般開檔處理）。
 */
export function untrackedBackupChanges(raw: unknown): UntrackedBackupChanges | null {
  const fmt = readSyncFormat(raw);
  if (!fmt.present || fmt.tooNew) return null;
  const rawMeta = (raw as Record<string, unknown>)[SYNC_META_KEY];
  let meta: SyncMetaLocal;
  try {
    meta = parseLocalMeta(rawMeta);
  } catch {
    return null;
  }
  const content = normalizeData(stripSyncMeta(raw)) as unknown as Record<string, unknown>;
  if (deepEqual(syncContentOf(content), meta.base)) return null;
  const tracked = normalizeData(withLocalOnly(meta.base, content)) as unknown as Record<string, unknown>;
  return { meta, trackedFile: { ...tracked, [SYNC_META_KEY]: rawMeta } };
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
};

/**
 * 雲端是否已經有「這台在備份之後寫的狀態」：
 * - 備份那個裝置代號的雲端檔，存檔序號比備份的大（備份之後至少又寫過一次、而且上傳了）；或
 * - 同一組資料裡有雲端檔把那個代號記在 retired（這台之後換過代號，新代號的檔包含換之前的狀態）
 * 回傳 true／false；連不上、有檔案讀不出來（判斷不了）時回傳 null。
 * 備份之後的第一次寫入一定包含開檔時蓋的戳記，所以 true 表示還沒蓋戳記的那些修改已經在雲端。
 */
export async function cloudHasLaterWrites(
  transport: SyncTransport,
  password: string,
  meta: Pick<SyncMetaShared, 'deviceId' | 'saveNo' | 'dataSetId'>,
): Promise<boolean | null> {
  let items;
  try {
    items = (await transport.list(SYNC_DIR)).items;
  } catch (error) {
    const code = errorCode(error);
    // 雲端還沒有同步資料夾：沒有任何人上傳過
    if (code === 'NOT_FOUND' || code === 'CONFLICT') return false;
    return null;
  }
  const others: Uint8Array[] = [];
  let unreadable = false;
  for (const entry of items) {
    if (entry.isDir) continue;
    const parsed = parseSyncDirName(entry.name);
    if (!parsed || parsed.kind !== 'device') continue;
    let bytes: Uint8Array;
    try {
      bytes = (await transport.get(entry.path)).data;
    } catch (error) {
      if (errorCode(error) === 'NOT_FOUND') continue;
      return null;
    }
    let header;
    try {
      header = peekHeader(bytes);
    } catch {
      unreadable = true;
      continue;
    }
    if (header.dataSetId !== meta.dataSetId) continue;
    if (header.deviceId === meta.deviceId) {
      if (header.saveNo > meta.saveNo) return true;
      continue;
    }
    others.push(bytes);
  }
  for (const bytes of others) {
    try {
      const { doc } = await decodeLsync(bytes, password, { expectDataSetId: meta.dataSetId });
      if ((doc[SYNC_META_KEY].retired ?? []).includes(meta.deviceId)) return true;
    } catch {
      unreadable = true;
    }
  }
  return unreadable ? null : false;
}
