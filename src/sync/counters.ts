// 同步核心：計數器（抽卡券 lotteryTickets、每個任務的完成次數 completionCount）。
// 設計見手機同步設計第 3 節、第 1 階段計畫修訂 A2、A13。
//
// 計數器的值 = 起始值 b + 各裝置自己那一格的累計增減。每台只改自己那一格（[累計, 最後一次改的 HLC]），
// 合併時每格取比較新的，再相加，所以兩台各自加減不會重複算或漏算。
// - 存檔時看到數字變了：這台的格子加上「這次的值 − 計數器目前的值」（A2：一律跟目前的合計比，
//   被刪掉又還原的紀錄也一樣，所以「兩台都刪了、之後再還原」也會回到還原的值）
// - 紀錄被刪除：加上「0 − 目前的值」（歸零），之後被救回來時完成次數和留下來的完成紀錄對得上（第 1 階段計畫草稿 S1-4）
// - 同步不限制最小值（A13）：值可以是負的（欠券）；畫面要不要顯示成 0 由畫面決定
// - 值不是有限數字的欄位（不該發生）當成沒有這個計數器值，不改計數器；
//   例外：上次存檔是數字、這次欄位整個不見了（整份還原帶回還沒完成過的舊版本），畫面當成 0，計數器也歸零（diff.ts）
// 純 TypeScript，手機和電腦共用。

import type { Hlc } from './hlc.ts';
import { counterKey, counterTotal } from './model.ts';
import type { CounterKey, CounterState, DeviceId, RecordKey } from './model.ts';
import { SETTINGS } from './schema.ts';
import type { CollectionDef } from './schema.ts';

export { counterTotal };

/** 這種紀錄有哪些計數器欄位（def 是 null 時是頂層設定） */
export const counterFieldsOf = (def: CollectionDef | null): readonly string[] => (def ? def.counters : SETTINGS.counters);

/** 計數器欄位的值：有限的數字才算，其他（沒有這個欄位、字串、NaN）回傳 null */
export const counterValue = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * 在這台裝置的格子加上 delta（delta 是 0 時原樣回傳同一個物件）。
 * 不修改傳入的 state；沒有計數器時建立一個（沒有起始值 b，當成 0）。
 */
export function applyCounterDelta(state: CounterState | undefined, deviceId: DeviceId, delta: number, at: Hlc): CounterState {
  if (delta === 0 && state) return state;
  const prev = state?.c[deviceId]?.[0] ?? 0;
  const next: CounterState = { c: { ...(state?.c ?? {}), [deviceId]: [prev + delta, at] } };
  if (state?.b !== undefined) next.b = state.b;
  return next;
}

/** 把計數器設成 value 要加的差額（A2：跟目前的合計比；沒有計數器時合計是 0） */
export const counterDeltaTo = (state: CounterState | undefined, value: number): number => value - counterTotal(state);

/**
 * 紀錄的計數器欄位換成計數器目前的值（只換同步資訊裡有的計數器；沒有要換時回傳同一個物件）。
 * 組回資料內容（materialize）時用：合併後畫面看到的完成次數、券數就是各裝置加總的結果。
 * @param def 紀錄的集合；null 是頂層設定
 */
export function applyCounterTotals(
  def: CollectionDef | null,
  key: RecordKey,
  record: unknown,
  counters: Readonly<Record<CounterKey, CounterState>>,
): unknown {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return record;
  let out: Record<string, unknown> | null = null;
  for (const field of counterFieldsOf(def)) {
    const state = counters[counterKey(key, field)];
    if (state === undefined) continue;
    const total = counterTotal(state);
    if ((record as Record<string, unknown>)[field] === total) continue;
    out ??= { ...(record as Record<string, unknown>) };
    out[field] = total;
  }
  return out ?? record;
}

/** 某台裝置在計數器裡的格子（沒有時是 0） */
export const cellValue = (state: CounterState | undefined, deviceId: DeviceId): number => state?.c[deviceId]?.[0] ?? 0;
