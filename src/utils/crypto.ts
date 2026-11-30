/**
 * 端到端加密 (E2EE) 工具模組
 * 使用 Web Crypto API (AES-GCM) 進行本地加解密
 */

const ITERATIONS = 100000;
const ALGO = 'AES-GCM';

/** decryptData、decryptBytes 解不開時，丟出的錯誤所帶的 code */
export const DECRYPT_FAILED = 'DECRYPT_FAILED';

/**
 * 從密碼與鹽值衍生加密金鑰（PBKDF2 十萬次，故意很慢）
 * （不寫回傳型別：主程序也會 import 這個檔（經過 src/sync/cloudFile.ts），那邊沒有瀏覽器的 CryptoKey 型別，讓 TypeScript 自己推）
 */
async function deriveKeyUncached(password: string, salt: Uint8Array<ArrayBuffer>) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveBits', 'deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt,
      iterations: ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: ALGO, length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

type DerivedKey = Awaited<ReturnType<typeof deriveKeyUncached>>;

/**
 * 算過的金鑰（同一個密碼＋鹽值算出來的一定一樣，記住就不必再算十萬次）。
 * 同步每次都要解開雲端檔、再加密自己的檔，手機上每算一次要零點幾秒。
 * 用鹽值當索引、另外記密碼：密碼不同時重算並換掉。最多記 KEY_CACHE_LIMIT 把，最久沒用的先丟
 * （列存檔點時一次會解二十幾個各有 salt 的檔，上限要比這多，才不會把這台正在用的那把擠掉）。
 * 金鑰不可匯出（extractable: false），只存在這個程式的記憶體裡。
 */
const KEY_CACHE_LIMIT = 64;
const keyCache = new Map<string, { password: string; key: Promise<DerivedKey> }>();

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

function deriveKey(password: string, salt: Uint8Array<ArrayBuffer>): Promise<DerivedKey> {
  const id = hexOf(salt);
  const hit = keyCache.get(id);
  if (hit && hit.password === password) {
    keyCache.delete(id);
    keyCache.set(id, hit);
    return hit.key;
  }
  const key = deriveKeyUncached(password, salt);
  const entry = { password, key };
  keyCache.delete(id);
  keyCache.set(id, entry);
  while (keyCache.size > KEY_CACHE_LIMIT) keyCache.delete(keyCache.keys().next().value as string);
  // 算失敗的不留著
  key.catch(() => {
    if (keyCache.get(id) === entry) keyCache.delete(id);
  });
  return key;
}

/**
 * 同步檔重複用的鹽值（每個密碼一個，程式重開才換）：加密時用同一把金鑰，就不必每次重算。
 * 每次加密的 IV 仍是新的亂數（AES-GCM 同一把金鑰配隨機 96 位元 IV，用上億次都安全），
 * 鹽值只是讓同一個密碼在不同地方算出不同金鑰，不需要每次都換。
 */
let reusableSalt: { password: string; salt: Uint8Array<ArrayBuffer> } | null = null;

function saltFor(password: string, reuse: boolean): Uint8Array<ArrayBuffer> {
  if (!reuse) return crypto.getRandomValues(new Uint8Array(16));
  if (!reusableSalt || reusableSalt.password !== password) {
    reusableSalt = { password, salt: crypto.getRandomValues(new Uint8Array(16)) };
  }
  return reusableSalt.salt;
}

/** 測試用：清掉記住的金鑰和鹽值 */
export function clearKeyCacheForTest(): void {
  keyCache.clear();
  reusableSalt = null;
}

/**
 * 加密數據
 * @param data - 要加密的數據
 * @param password - 用戶主密碼
 * @param options.reuseSalt - true：沿用這個密碼上次的鹽值（同步檔用，省下重算金鑰的時間）；預設每次新的
 * @returns 包含 [鹽(16位) + IV(12位) + 加密數據] 的 ArrayBuffer
 */
export async function encryptData(
  data: string | Uint8Array<ArrayBuffer>,
  password: string,
  options: { reuseSalt?: boolean } = {},
): Promise<ArrayBuffer> {
  const enc = new TextEncoder();
  const encodedData = typeof data === 'string' ? enc.encode(data) : data;
  
  const salt = saltFor(password, options.reuseSalt === true);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);

  const encrypted = await crypto.subtle.encrypt(
    { name: ALGO, iv: iv },
    key,
    encodedData
  );

  // 合併鹽、IV 與加密數據
  const result = new Uint8Array(salt.length + iv.length + encrypted.byteLength);
  result.set(salt, 0);
  result.set(iv, salt.length);
  result.set(new Uint8Array(encrypted), salt.length + iv.length);
  
  return result.buffer;
}

/**
 * 解密成原始位元組（decryptData 是再轉成字串）
 * @param encryptedBuffer - 包含 [鹽 + IV + 加密數據] 的 ArrayBuffer（或雲端下載回來的 Uint8Array）
 * @param password - 用戶主密碼
 */
export async function decryptBytes(encryptedBuffer: ArrayBuffer | Uint8Array, password: string): Promise<Uint8Array<ArrayBuffer>> {
  const fullData = new Uint8Array(encryptedBuffer);
  const salt = fullData.slice(0, 16);
  const iv = fullData.slice(16, 28);
  const data = fullData.slice(28);

  const key = await deriveKey(password, salt);

  try {
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: ALGO, iv: iv },
      key,
      data
    ));
  } catch (e) {
    // 帶上錯誤碼，讓畫面自己決定怎麼說明（訊息本身已經以「解密失敗」開頭，畫面不要再加一次）
    throw Object.assign(new Error('解密失敗，可能是主密碼錯誤或資料損壞'), { code: DECRYPT_FAILED, cause: e });
  }
}

/**
 * 解密數據
 * @param encryptedBuffer - 包含 [鹽 + IV + 加密數據] 的 ArrayBuffer（或雲端下載回來的 Uint8Array）
 * @param password - 用戶主密碼
 * @returns 解密後的字串
 */
export async function decryptData(encryptedBuffer: ArrayBuffer | Uint8Array, password: string): Promise<string> {
  return new TextDecoder().decode(await decryptBytes(encryptedBuffer, password));
}
