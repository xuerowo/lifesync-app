// 同步核心：一次同步的計算（applySync）：這台最新的資料＋雲端上各裝置的檔案 → 合併、整理後的資料和同步資訊。
// 設計見第 1 階段計畫草稿「applySync」與第 1 階段計畫修訂 A1、A2、A28、A32。
//
// 步驟：
// 1. s1 = stampChanges(這台的同步資訊, 最新資料)：把還沒存檔的變動先蓋戳記（還沒看到別台的時鐘，所以戳記代表「之前」的變動）
// 2. 時鐘看過每個雲端檔的時鐘（A3：一律採用最大的），之後發出的戳記一定比它們新
// 3. J = joinDocs([s1, ...雲端檔])
// 4. F = postMergeFixups(J)
// 5. s2 = stampChanges({ ...J 的同步資訊, base: J.content }, F.content)：整理改了的地方照常蓋戳記；
//    計數器一律「跟目前的合計比」（A2、A28），所以救回來、恢復的紀錄不會重複加
// 6. 救回來的上層紀錄改用固定的復活戳記（revivalStamp）：兩台各自做同一次救回時戳記一模一樣，
//    彼此的「這一輩子」相同，救回之後兩邊各自的修改都還能照欄位合併（見 merge.ts「只用最新這一輩子」）
// 7. 提示：整理的提示＋重複完成（A14）
// 結果的 deviceId、saveNo、retired、formatVersion 是這台自己的（合併結果的是佔位或聯集）。
// 這裡不改任何東西；結果要怎麼裝進畫面、什麼時候寫檔，由呼叫端照 A1 做（session.ts 的 sync、install）。
// 純 TypeScript，手機和電腦共用。

import { deepEqual } from './canonical.ts';
import { stampChanges } from './diff.ts';
import type { StampResult } from './diff.ts';
import { postMergeFixups } from './fixups.ts';
import type { FixupResult } from './fixups.ts';
import { SYNC_META_KEY } from './format.ts';
import { formatHlc, parseHlc } from './hlc.ts';
import type { Hlc, HlcClock } from './hlc.ts';
import { syncContentOf } from './index.ts';
import { joinDocs } from './merge.ts';
import type { DroppedRecord, JoinResult } from './merge.ts';
import { toSharedMeta } from './metaIo.ts';
import type { CloudDoc, RecordKey, StampKey, SyncMetaLocal } from './model.ts';
import { detectDuplicateCompletions, originResolver } from './notices.ts';
import type { DuplicateOptions, SyncNotice } from './notices.ts';

/**
 * 被刪掉的紀錄救回來時用的復活戳記：只由刪除時間決定，所以每台算出來都一樣。
 * 是緊接在刪除時間後面的 HLC（裝置代號後面加一個 '0'，字串比較剛好大一點點，
 * 中間不會有任何真正的裝置發出的值），一定比刪除時間新、又比之後真正的修改舊。
 * 裝置代號已經是最長（32 個字）時改用「計數器加 1、裝置代號空白」。
 */
export function revivalStamp(deletedAt: Hlc): Hlc {
  const parts = parseHlc(deletedAt);
  if (!parts) throw new TypeError(`不是 HLC：${deletedAt}`);
  if (parts.deviceId.length < 32) return `${deletedAt}0`;
  return formatHlc({ ms: parts.ms, counter: parts.counter + 1, deviceId: '' });
}

export interface ApplySyncInput {
  /** 這台目前的同步資訊（SyncSession 的 head） */
  meta: SyncMetaLocal;
  /** 這台最新的資料（可以含只屬於這台的欄位和 _sync，都會略過） */
  data: object;
  /** 雲端上同一組資料的檔案（已解密；格式太新、時鐘離譜、不同資料組的要先擋掉，見 notices.ts） */
  remotes: readonly CloudDoc[];
  /** 這台的時鐘（SyncSession 的 clock） */
  clock: HlcClock;
  /** 判斷重複完成時用的時區（只給測試用） */
  duplicateOptions?: DuplicateOptions;
}

export interface ApplySyncResult {
  /** 合併、整理後的資料內容（不含只屬於這台的欄位；裝進畫面時用 index.ts 的 withLocalOnly 補回） */
  content: Record<string, unknown>;
  /** 新的同步資訊（base 是 content） */
  meta: SyncMetaLocal;
  notices: SyncNotice[];
  /**
   * 和開始時（這台的同步資訊＋最新資料）比，內容或同步資訊有沒有不同。
   * false：什麼都不用做（不用裝進畫面、不用寫檔、不用上傳）。
   */
  changed: boolean;
  /** 各步驟的結果（測試、除錯用） */
  steps: { local: StampResult; joined: JoinResult; fixups: FixupResult; stamped: StampResult };
}

/** 救回來的紀錄：s2 蓋的戳記全部換成固定的復活戳記 */
function withRevivalStamps(meta: SyncMetaLocal, revived: readonly DroppedRecord[]): SyncMetaLocal {
  let stamps: Record<RecordKey, Record<StampKey, Hlc>> | null = null;
  for (const item of revived) {
    const own = meta.stamps[item.key];
    if (!own) continue;
    const at = revivalStamp(item.deletedAt);
    stamps ??= { ...meta.stamps };
    stamps[item.key] = Object.fromEntries(Object.keys(own).map((k) => [k, at]));
  }
  return stamps ? { ...meta, stamps } : meta;
}

/** 一次同步的計算（見檔案開頭）。會讓 clock 前進；傳入的物件一律不改 */
export function applySync(input: ApplySyncInput): ApplySyncResult {
  const { meta, data, remotes, clock } = input;
  const local = stampChanges(meta, data, clock);
  for (const doc of remotes) clock.observe(doc[SYNC_META_KEY].clock);

  const localDoc = { ...local.meta.base, [SYNC_META_KEY]: toSharedMeta(local.meta) } as CloudDoc;
  const joined = joinDocs([localDoc, ...remotes]);
  const fixups = postMergeFixups(joined.content, joined.dropped, joined.meta);

  const { retired: _union, ...shared } = joined.meta;
  const own: SyncMetaLocal = {
    ...shared,
    formatVersion: meta.formatVersion,
    deviceId: meta.deviceId,
    saveNo: meta.saveNo,
    base: joined.content,
  };
  if (meta.retired !== undefined) own.retired = meta.retired;
  const stamped = stampChanges(own, fixups.content, clock);
  const result = withRevivalStamps(stamped.meta, fixups.revived);

  const originOf = originResolver([meta, ...remotes.map((doc) => doc[SYNC_META_KEY])]);
  const notices = [...fixups.notices, ...detectDuplicateCompletions(fixups.content, result, originOf, input.duplicateOptions)];

  const changed = !deepEqual(toSharedMeta(result), toSharedMeta(meta)) || !deepEqual(fixups.content, syncContentOf(data));
  return { content: fixups.content, meta: result, notices, changed, steps: { local, joined, fixups, stamped } };
}
