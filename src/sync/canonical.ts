// 同步核心：比對內容用的標準 JSON（canonical JSON）與深度相等。
//
// 規則和 JSON.stringify 一樣（存檔、上傳時資料就是這樣變成文字的），只差在物件的鍵一律排序：
// - 物件裡值是 undefined（或函式、symbol）的鍵當成沒有這個鍵；陣列裡的這種值寫成 null
// - 不是有限的數字（NaN、Infinity）寫成 null；-0 寫成 0
// - 有 toJSON 的物件（例如 Date）先換成 toJSON 的結果
// - 陣列保留原本的順序
// 所以「兩個值 canonicalJson 相同」＝「存檔後讀回來會一模一樣」，不受鍵的先後影響。
// 純 TypeScript，不依賴 Node、Electron 或瀏覽器專用功能（手機和電腦共用）。

/** 頂層的值無法寫成 JSON（undefined、函式、symbol）時，canonicalJson 回傳這個（合法 JSON 不會是空字串） */
export const ABSENT_JSON = '';

const ABSENT = Symbol('absent');

/** 照 JSON.stringify 的規則，把一個值換成「寫成 JSON 後的樣子」；寫不出來時回傳 ABSENT */
function prepare(value: unknown): unknown {
  let v = value;
  if (v !== null && typeof v === 'object' && typeof (v as { toJSON?: unknown }).toJSON === 'function') {
    v = (v as { toJSON: () => unknown }).toJSON();
  }
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return ABSENT;
  if (typeof v === 'number' && !Number.isFinite(v)) return null;
  if (typeof v === 'bigint') throw new TypeError('canonicalJson: BigInt 不能寫成 JSON');
  // new String()、new Number()、new Boolean() 和 JSON.stringify 一樣當成原始值
  if (v instanceof String || v instanceof Number || v instanceof Boolean) return prepare(v.valueOf());
  return v;
}

function write(value: unknown, stack: Set<object>): string | typeof ABSENT {
  const v = prepare(value);
  if (v === ABSENT) return ABSENT;
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (stack.has(v)) throw new TypeError('canonicalJson: 資料裡有循環參考');
  stack.add(v);
  let out: string;
  if (Array.isArray(v)) {
    out = `[${v.map((item) => {
      const s = write(item, stack);
      return s === ABSENT ? 'null' : s;
    }).join(',')}]`;
  } else {
    const parts: string[] = [];
    for (const key of Object.keys(v).sort()) {
      const s = write((v as Record<string, unknown>)[key], stack);
      if (s !== ABSENT) parts.push(`${JSON.stringify(key)}:${s}`);
    }
    out = `{${parts.join(',')}}`;
  }
  stack.delete(v);
  return out;
}

/**
 * 標準 JSON：鍵排序、undefined 當成沒有、陣列照原順序。
 * 頂層的值寫不成 JSON（undefined 等）時回傳 ABSENT_JSON（空字串）。
 */
export function canonicalJson(value: unknown): string {
  const s = write(value, new Set());
  return s === ABSENT ? ABSENT_JSON : s;
}

/** 物件裡實際會寫進 JSON 的鍵與值 */
function presentEntries(obj: object): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const key of Object.keys(obj)) {
    const v = prepare((obj as Record<string, unknown>)[key]);
    if (v !== ABSENT) out.set(key, v);
  }
  return out;
}

/** 兩個「已經 prepare 過」的值是否相等 */
function equalPrepared(x: unknown, y: unknown): boolean {
  if (x === y) return true;
  if (x === ABSENT || y === ABSENT) return false;
  // 0 和 -0 寫成 JSON 都是 0，=== 已經當成相等；其他原始值不同就是不同
  if (x === null || y === null || typeof x !== 'object' || typeof y !== 'object') return false;
  const xArr = Array.isArray(x);
  if (xArr !== Array.isArray(y)) return false;
  if (xArr) {
    const xa = x as unknown[];
    const ya = y as unknown[];
    if (xa.length !== ya.length) return false;
    for (let i = 0; i < xa.length; i++) {
      // 陣列裡寫不出來的值寫成 null
      const xi = prepare(xa[i]);
      const yi = prepare(ya[i]);
      if (!equalPrepared(xi === ABSENT ? null : xi, yi === ABSENT ? null : yi)) return false;
    }
    return true;
  }
  const xe = presentEntries(x);
  const ye = presentEntries(y);
  if (xe.size !== ye.size) return false;
  for (const [key, xv] of xe) {
    if (!ye.has(key) || !equalPrepared(xv, ye.get(key))) return false;
  }
  return true;
}
/**
 * 深度相等，結果和「canonicalJson 相同」一致（但不必真的組出字串）。
 * 用在判斷一個欄位、一筆紀錄有沒有變；undefined 和「沒有這個鍵」相等，鍵的先後不影響。
 * 不處理循環參考（資料檔本來就是 JSON，不會有）。
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  return equalPrepared(prepare(a), prepare(b));
}

