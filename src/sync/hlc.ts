// 同步核心：混合邏輯時鐘（HLC，Hybrid Logical Clock）。
//
// HLC＝實際時間（毫秒）＋計數器＋裝置代號。同一台裝置發出的值一定越來越大（電腦時間往回調也一樣），
// 收到別台的值之後發出的值一定比它大，所以「誰的改動比較新」在所有裝置上算出來都一樣。
// 照第 1 階段計畫修訂 A3：標準 HLC，看到比自己大的值一律採用（不設「太超前就不採用」）；
// 超前得離譜（一年以上）的檔案由呼叫端用 isAbsurdlyFuture 擋下來、不合併。
//
// 字串格式（可以直接用字串比大小排序）：
//   <毫秒：9 位 36 進位>-<計數器：4 位 36 進位>-<裝置代號>
//   例：'mhx3k2ab0-0000-a1b2c3d4e5f6'
// - 36 進位只用 0-9a-z，ASCII 順序和數值順序相同；前兩段固定寬度，所以字串順序＝（毫秒, 計數器, 裝置代號）的順序
// - 毫秒 9 位最大約到西元 5188 年；計數器 4 位最大 1,679,615，用完時毫秒加 1、計數器歸零（仍然只增不減）
// - 裝置代號只能用 0-9a-z（最多 32 個字）；ZERO_HLC 的裝置代號是空字串，比任何真正的值都小
// 純 TypeScript，手機和電腦共用。

/** HLC 的字串形式（見檔案開頭） */
export type Hlc = string;

export interface HlcParts {
  /** 實際時間（毫秒，Unix epoch 起算） */
  ms: number;
  /** 同一毫秒內的計數器 */
  counter: number;
  /** 發出這個值的裝置 */
  deviceId: string;
}

const MS_WIDTH = 9;
const COUNTER_WIDTH = 4;

/** 毫秒欄位能表示的最大值 */
export const MAX_HLC_MS = 36 ** MS_WIDTH - 1;
/** 計數器能表示的最大值 */
export const MAX_HLC_COUNTER = 36 ** COUNTER_WIDTH - 1;

/** 比任何真正發出的值都小的 HLC（「預設值的戳記是 0」） */
export const ZERO_HLC: Hlc = `${'0'.repeat(MS_WIDTH)}-${'0'.repeat(COUNTER_WIDTH)}-`;

/** 一年（毫秒）：對方的時鐘比本機超前這麼多，就當成時鐘壞了，整個檔案擋下來 */
export const ABSURD_FUTURE_MS = 365 * 24 * 60 * 60 * 1000;

const DEVICE_RE = /^[0-9a-z]{0,32}$/;
const HLC_RE = /^([0-9a-z]{9})-([0-9a-z]{4})-([0-9a-z]{0,32})$/;

const pad = (n: number, width: number) => n.toString(36).padStart(width, '0');

/** 是不是格式正確的 HLC 字串 */
export function isHlc(value: unknown): value is Hlc {
  return typeof value === 'string' && HLC_RE.test(value);
}

/** 拆開 HLC；格式不對時回傳 null */
export function parseHlc(value: unknown): HlcParts | null {
  if (typeof value !== 'string') return null;
  const m = HLC_RE.exec(value);
  if (!m) return null;
  return { ms: parseInt(m[1], 36), counter: parseInt(m[2], 36), deviceId: m[3] };
}

/** 組成 HLC 字串；超出範圍或裝置代號不合規則時丟 RangeError */
export function formatHlc(parts: HlcParts): Hlc {
  const { ms, counter, deviceId } = parts;
  if (!Number.isInteger(ms) || ms < 0 || ms > MAX_HLC_MS) throw new RangeError(`HLC 毫秒超出範圍：${ms}`);
  if (!Number.isInteger(counter) || counter < 0 || counter > MAX_HLC_COUNTER) {
    throw new RangeError(`HLC 計數器超出範圍：${counter}`);
  }
  if (typeof deviceId !== 'string' || !DEVICE_RE.test(deviceId)) throw new RangeError(`HLC 裝置代號不合規則：${deviceId}`);
  return `${pad(ms, MS_WIDTH)}-${pad(counter, COUNTER_WIDTH)}-${deviceId}`;
}

/**
 * 比較兩個 HLC：a 較舊回傳負數、相同回傳 0、a 較新回傳正數。
 * 就是字串比較（照 UTF-16 碼位，不是 localeCompare），所以和陣列 .sort() 的預設順序一致。
 */
export function compareHlc(a: Hlc, b: Hlc): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 兩個 HLC 裡比較新的那個 */
export function maxHlc(a: Hlc, b: Hlc): Hlc {
  return a >= b ? a : b;
}

/** 發出這個 HLC 的裝置；格式不對時丟 TypeError */
export function hlcDevice(value: Hlc): string {
  const parts = parseHlc(value);
  if (!parts) throw new TypeError(`不是 HLC：${value}`);
  return parts.deviceId;
}

/** HLC 的實際時間部分（毫秒）；格式不對時丟 TypeError */
export function hlcMs(value: Hlc): number {
  const parts = parseHlc(value);
  if (!parts) throw new TypeError(`不是 HLC：${value}`);
  return parts.ms;
}

/**
 * 對方的 HLC 是否比本機時間超前得離譜（預設一年以上）。是的話，呼叫端應該擋下整個檔案並提示，不合併。
 * 格式不對的值也回傳 true（一樣擋下）。
 */
export function isAbsurdlyFuture(remote: Hlc, localNowMs: number, limitMs: number = ABSURD_FUTURE_MS): boolean {
  const parts = parseHlc(remote);
  if (!parts) return true;
  return parts.ms - localNowMs > limitMs;
}

export interface HlcClock {
  readonly deviceId: string;
  /** 本機發生一次改動（例如一次存檔）：發出一個比之前所有值（含收到的）都大的新值 */
  tick(): Hlc;
  /** 收到別台的值：時鐘一律前進到看過的最大值，回傳一個比 remote 和之前所有值都大的新值；格式不對時丟 TypeError */
  observe(remote: Hlc): Hlc;
  /** 目前的值（最後一次發出的；還沒發出過時是起始值），不前進 */
  current(): Hlc;
}

export interface CreateClockOptions {
  /** 這台裝置的代號（0-9a-z，1～32 個字） */
  deviceId: string;
  /** 讀實際時間（毫秒）；預設 Date.now */
  now?: () => number;
  /** 上次存下來的時鐘值（例如資料檔 _sync.clock），從這裡接著走；裡面的裝置代號不重要 */
  last?: Hlc | null;
}

/** 建立這台裝置的 HLC 時鐘（標準 HLC：發出的值嚴格遞增；收到的值一律採用最大的） */
export function createClock(options: CreateClockOptions): HlcClock {
  const { deviceId } = options;
  if (typeof deviceId !== 'string' || deviceId === '' || !DEVICE_RE.test(deviceId)) {
    throw new RangeError(`HLC 裝置代號不合規則：${deviceId}`);
  }
  const now = options.now ?? Date.now;
  let l = 0;
  let c = 0;
  if (options.last != null) {
    const parts = parseHlc(options.last);
    if (!parts) throw new TypeError(`起始時鐘不是 HLC：${options.last}`);
    l = parts.ms;
    c = parts.counter;
  }

  /** 實際時間；讀到怪值（NaN、負數）時當成 0，讓時鐘只靠計數器前進 */
  const physical = (): number => {
    const t = Math.floor(Number(now()));
    if (!Number.isFinite(t) || t < 0) return 0;
    return Math.min(t, MAX_HLC_MS);
  };

  /** 設定新的（毫秒, 計數器）；計數器用完時毫秒加 1、計數器歸零 */
  const set = (ms: number, counter: number) => {
    if (counter > MAX_HLC_COUNTER) {
      ms += 1;
      counter = 0;
    }
    if (ms > MAX_HLC_MS) throw new RangeError('HLC 時鐘已經到最大值');
    l = ms;
    c = counter;
  };

  const emit = () => formatHlc({ ms: l, counter: c, deviceId });

  return {
    deviceId,
    tick() {
      const pt = physical();
      if (pt > l) set(pt, 0);
      else set(l, c + 1);
      return emit();
    },
    observe(remote: Hlc) {
      const r = parseHlc(remote);
      if (!r) throw new TypeError(`收到的值不是 HLC：${remote}`);
      const pt = physical();
      const next = Math.max(l, r.ms, pt);
      if (next === l && next === r.ms) set(next, Math.max(c, r.counter) + 1);
      else if (next === l) set(next, c + 1);
      else if (next === r.ms) set(next, r.counter + 1);
      else set(next, 0);
      return emit();
    },
    current: emit,
  };
}
