// 同步核心：清單裡每筆紀錄的位置鍵（fractional index，分數索引）。
//
// 為什麼要：合併後各清單要排成同一個順序（第 1 階段計畫草稿 S1-6）。每筆紀錄有一個位置鍵字串，
// 清單照（位置鍵, 該清單的同分規則, 紀錄鍵）排序。要把紀錄插到兩筆之間，就產生一個介於兩者之間的新鍵，
// 其他紀錄的鍵都不用改。
//
// 鍵的格式（和常見的 fractional-indexing 演算法相同的設計，自己實作）：
//   <整數部分><小數部分>，字元只用 base-62：0-9A-Za-z（ASCII 順序＝數值順序，所以直接用字串比大小）
// - 整數部分的第一個字元決定長度：'a'..'z' 分別是 2..27 個字元（'a0' 是 0，往上加），
//   'Z'..'A' 分別是 2..27 個字元（'Zz' 是 -1，往下減）。所以一直加在最後或最前面，鍵只會以對數速度變長
//   （例如歷史紀錄一直加在最前面）
// - 小數部分不能以 '0' 結尾（不然兩個鍵之間可能找不到新鍵）
// - 'A000…0'（A 後面 26 個 0）本身保留不用（在它後面加小數部分可以）
// 純 TypeScript，手機和電腦共用。

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = DIGITS.length;
const ZERO_KEY = 'a0';
const SMALLEST_INTEGER = `A${'0'.repeat(26)}`;

const digitValue = (ch: string): number => DIGITS.indexOf(ch);

/** 整數部分的長度（含開頭字元）；開頭字元不合規則時回傳 0 */
function integerLength(head: string): number {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2;
  if (head >= 'A' && head <= 'Z') return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2;
  return 0;
}

/** 是不是合法的位置鍵 */
export function isPositionKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length === 0) return false;
  const len = integerLength(key[0]);
  if (len === 0 || key.length < len) return false;
  for (let i = 1; i < key.length; i++) if (digitValue(key[i]) < 0) return false;
  if (key === SMALLEST_INTEGER) return false;
  return key.length === len || key[key.length - 1] !== '0';
}

function assertKey(key: string): void {
  if (!isPositionKey(key)) throw new RangeError(`不是合法的位置鍵：${key}`);
}

const integerPart = (key: string): string => key.slice(0, integerLength(key[0]));

/** 小數部分 a（'' 代表 0）與 b（null 代表 1）之間的小數，a < b */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    // 共同的開頭照抄（a 比較短時補 0 比）
    let n = 0;
    while ((a[n] ?? '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const da = a ? digitValue(a[0]) : 0;
  const db = b !== null ? digitValue(b[0]) : BASE;
  if (db - da > 1) return DIGITS[Math.round((da + db) / 2)];
  // 第一位相鄰
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[da] + midpoint(a.slice(1), null);
}

/** 整數部分加 1；已經是最大時回傳 null */
function incrementInteger(x: string): string | null {
  const head = x[0];
  const digs = x.slice(1).split('');
  let carry = true;
  for (let i = digs.length - 1; carry && i >= 0; i--) {
    const d = digitValue(digs[i]) + 1;
    if (d === BASE) digs[i] = '0';
    else {
      digs[i] = DIGITS[d];
      carry = false;
    }
  }
  if (!carry) return head + digs.join('');
  if (head === 'Z') return `a${DIGITS[0]}`;
  if (head === 'z') return null;
  const h = String.fromCharCode(head.charCodeAt(0) + 1);
  if (h > 'a') digs.push('0');
  else digs.pop();
  return h + digs.join('');
}

/** 整數部分減 1；已經是最小時回傳 null */
function decrementInteger(x: string): string | null {
  const head = x[0];
  const digs = x.slice(1).split('');
  let borrow = true;
  for (let i = digs.length - 1; borrow && i >= 0; i--) {
    const d = digitValue(digs[i]) - 1;
    if (d === -1) digs[i] = DIGITS[BASE - 1];
    else {
      digs[i] = DIGITS[d];
      borrow = false;
    }
  }
  if (!borrow) return head + digs.join('');
  if (head === 'a') return `Z${DIGITS[BASE - 1]}`;
  if (head === 'A') return null;
  const h = String.fromCharCode(head.charCodeAt(0) - 1);
  if (h < 'Z') digs.push(DIGITS[BASE - 1]);
  else digs.pop();
  return h + digs.join('');
}

/**
 * 介於 a 和 b 之間的新位置鍵（a < 結果 < b）。
 * - a 是 null：放在 b 前面；b 是 null：放在 a 後面；兩個都是 null：第一個鍵 'a0'
 * - a 和 b 相同（同一個位置被兩台裝置各插了一筆）：中間沒有空間，回傳同一個鍵 a，
 *   順序交給清單的同分規則決定（結果固定，不會每次不同）
 * - a > b 或鍵不合法：丟 RangeError
 */
export function keyBetween(a: string | null, b: string | null): string {
  if (a !== null) assertKey(a);
  if (b !== null) assertKey(b);
  if (a !== null && b !== null) {
    if (a === b) return a;
    if (a > b) throw new RangeError(`位置鍵順序反了：${a} > ${b}`);
  }
  if (a === null) {
    if (b === null) return ZERO_KEY;
    const ib = integerPart(b);
    const fb = b.slice(ib.length);
    if (ib === SMALLEST_INTEGER) return ib + midpoint('', fb);
    if (ib < b) return ib;
    const res = decrementInteger(ib);
    if (res === null) throw new RangeError('位置鍵已經到最小值');
    // 'A000…0' 本身保留不用，改用它後面的小數
    return res === SMALLEST_INTEGER ? res + midpoint('', null) : res;
  }
  if (b === null) {
    const ia = integerPart(a);
    const fa = a.slice(ia.length);
    const i = incrementInteger(ia);
    return i === null ? ia + midpoint(fa, null) : i;
  }
  const ia = integerPart(a);
  const fa = a.slice(ia.length);
  const ib = integerPart(b);
  const fb = b.slice(ib.length);
  if (ia === ib) return ia + midpoint(fa, fb);
  const i = incrementInteger(ia);
  if (i === null) throw new RangeError('位置鍵已經到最大值');
  if (i < b) return i;
  return ia + midpoint(fa, null);
}

/**
 * a 和 b 之間 n 個遞增的新位置鍵（規則同 keyBetween；a、b 不同時每個都嚴格介於兩者之間）。
 * 中間插入時用對半切，鍵不會一個比一個長。
 */
export function keysBetween(a: string | null, b: string | null, n: number): string[] {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`數量不合法：${n}`);
  if (n === 0) return [];
  if (n === 1) return [keyBetween(a, b)];
  if (a !== null && a === b) return Array.from({ length: n }, () => a);
  if (b === null) {
    const out: string[] = [];
    let prev = a;
    for (let i = 0; i < n; i++) out.push((prev = keyBetween(prev, null)));
    return out;
  }
  if (a === null) {
    const out: string[] = [];
    let next: string = b;
    for (let i = 0; i < n; i++) out.push((next = keyBetween(null, next)));
    return out.reverse();
  }
  const mid = Math.floor(n / 2);
  const c = keyBetween(a, b);
  return [...keysBetween(a, c, mid), c, ...keysBetween(c, b, n - mid - 1)];
}

/** 比較兩個位置鍵（字串比較，照 UTF-16 碼位；不能用 localeCompare） */
export function comparePositionKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 位置鍵相同時用的同分規則（例如歷史紀錄「新的在前」）：a 該排在 b 前面回傳負數。
 * 回傳 0 時再用紀錄鍵比（字串比較），所以排序結果一定固定。
 */
export type TieBreak = (recordKeyA: string, recordKeyB: string) => number;

/**
 * 清單排序用的比較函式：（位置鍵, 同分規則, 紀錄鍵）。合併後重組清單和 assignPositions 都用它，順序才會一致。
 * @param posOf 紀錄鍵 → 位置鍵
 */
export function positionComparator(posOf: (recordKey: string) => string, tieBreak?: TieBreak): (a: string, b: string) => number {
  return (a, b) => {
    if (a === b) return 0;
    const byPos = comparePositionKeys(posOf(a), posOf(b));
    if (byPos !== 0) return byPos;
    const byTie = tieBreak ? tieBreak(a, b) : 0;
    if (byTie !== 0) return byTie;
    return a < b ? -1 : 1;
  };
}

export interface AssignPositionsResult {
  /** nextOrder 裡每筆紀錄的位置鍵（沒變的沿用原本的） */
  positions: Record<string, string>;
  /** 新給或換了位置鍵的紀錄（照 nextOrder 的順序） */
  changed: string[];
}

/**
 * 依清單現在的順序決定每筆紀錄的位置鍵，盡量不改舊的鍵（只有改了的紀錄要蓋新戳記）。
 *
 * 做法：在 nextOrder 裡找「已經照排序規則排好」的最長一串（最長遞增子序列），這些紀錄沿用原本的鍵；
 * 其餘的（新紀錄、被移動的、原本沒有或不合法的鍵）在前後兩個沿用者之間產生新鍵。
 * 「排好」用和合併後重組清單相同的規則判斷（positionComparator：位置鍵, 同分規則, 紀錄鍵），
 * 所以位置鍵相同、但順序符合同分規則的紀錄算排好，不會每次存檔都被換鍵（第 1 階段計畫修訂 A16）；
 * 結果照同一個規則排序，一定得到 nextOrder 的順序。
 *
 * @param prevPos 紀錄鍵 → 原本的位置鍵（例如 _sync.pos）；不在裡面或不合法的當成沒有
 * @param nextOrder 清單現在的順序（紀錄鍵，不能重複）
 * @param tieBreak 位置鍵相同時的同分規則（要和重組清單時用的相同）
 */
export function assignPositions(
  prevPos: Readonly<Record<string, string | undefined>>,
  nextOrder: readonly string[],
  tieBreak?: TieBreak,
): AssignPositionsResult {
  const n = nextOrder.length;
  if (new Set(nextOrder).size !== n) throw new RangeError('assignPositions: nextOrder 裡有重複的紀錄鍵');
  const prev: (string | null)[] = nextOrder.map((rk) => {
    const key = Object.prototype.hasOwnProperty.call(prevPos, rk) ? prevPos[rk] : undefined;
    return isPositionKey(key) ? key : null;
  });
  const prevOf = new Map<string, string>();
  nextOrder.forEach((rk, i) => {
    if (prev[i] !== null) prevOf.set(rk, prev[i] as string);
  });
  const cmp = positionComparator((rk) => prevOf.get(rk) as string, tieBreak);
  const byIndex = (i: number, j: number) => cmp(nextOrder[i], nextOrder[j]);

  // 最長遞增子序列（O(n log n)）：tails[k] 是長度 k+1 的遞增串裡，結尾最小的那個的索引
  const tails: number[] = [];
  const before: number[] = new Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (prev[i] === null) continue;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (byIndex(tails[mid], i) < 0) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) before[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const kept = new Array<boolean>(n).fill(false);
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = before[i]) kept[i] = true;

  const result: (string | null)[] = nextOrder.map((_, i) => (kept[i] ? prev[i] : null));
  let i = 0;
  let lower: string | null = null;
  while (i < n) {
    if (kept[i]) {
      lower = result[i];
      i++;
      continue;
    }
    // i..j-1 是一段要給新鍵的紀錄，j 是下一個沿用者（或 n）
    let j = i;
    while (j < n && !kept[j]) j++;
    // 前後兩個沿用者的鍵相同時中間放不下：把後面那個也改成要給新鍵，直到後面的鍵比較大或到結尾
    while (j < n && lower !== null && (result[j] as string) <= lower) {
      kept[j] = false;
      result[j] = null;
      j++;
      while (j < n && !kept[j]) j++;
    }
    const upper = j < n ? result[j] : null;
    const fresh = keysBetween(lower, upper, j - i);
    for (let k = i; k < j; k++) result[k] = fresh[k - i];
    lower = result[j - 1];
    i = j;
  }

  const positions: Record<string, string> = {};
  const changed: string[] = [];
  nextOrder.forEach((rk, k) => {
    positions[rk] = result[k] as string;
    if (result[k] !== prev[k]) changed.push(rk);
  });
  return { positions, changed };
}
