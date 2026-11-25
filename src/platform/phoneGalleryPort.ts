// 手機版的本機圖庫操作（GalleryLocalPort，src/platform/galleryTypes.ts；手機版第 5 階段 WP9，第 5 階段計畫 D3、D9、D12、D13）。
//
// 圖片內容一律不經過畫面，只在 App 的私有資料夾裡、由原生外掛處理：
// - 清單、大小、SHA-256、網路和空間：LifeSyncGallery 外掛（galleryStorePlugin.ts）
// - 上傳：GalleryCrypto 把 DATA 'gallery/<name>' 加密成 CACHE 'gallery-sync/<亂數>.e2ee'
//         → WebDav 的 putFromFile 傳到雲端 → 刪掉暫存檔
// - 下載：WebDav 的 getToFile 存成 CACHE 'gallery-sync/<亂數>.e2ee' → GalleryCrypto 解密成 DATA 'gallery/<name>'
//         （overwrite: false，本機已經有就不動）→ 刪掉暫存檔
// - 暫存檔不管成功失敗都會刪（finally）；萬一 App 剛好被關掉，LifeSyncGallery 載入時會清掉 10 分鐘以上的。
//
// 雲端路徑的保護（第 5 階段計畫修訂 C8）：這裡直接叫 WebDav 外掛、不經過 phoneSyncTransport.ts，
// 所以送出任何請求之前自己檢查：normalizeSyncDavPath（只准 /LifeSync/ 底下）、checkGalleryWrite（圖庫的寫入規則），
// 再加上「一定是 /LifeSync/gallery/ 正下方一層、parseGalleryDirName 認得的檔名、和本機的名字對得上」
// （規則同電腦版主程序 electron/syncGalleryMain.ts）。不通過時外掛一次都不會被呼叫。
// - 上傳到正式檔（伺服器不支援 MOVE 時的備援）前先 stat：雲端已經有就回 ALREADY_EXISTS、不蓋掉；
//   唯一例外是內容雜湊名、雲端檔比應有的小、而且本機內容的 SHA-256 開頭真的和名字裡的一樣（傳到一半的修補，C5、C7）。
// - 下載只准正式檔；雲端名字可以和本機名字只差大小寫或 NFC（D6），存檔用資料要的名字。
//
// 失敗一律用回傳值（{ ok: false, code, message }），不丟錯。
//
// 另外給畫面用的：
// - pickGalleryImages()：開相片挑選器把圖片加進圖庫，回傳每一張的圖庫名稱和資料裡要存的寫法（galleryRef）
// - connectPhoneGallerySource()：手機開機時接上畫面顯示圖庫圖片的來源（galleryImages.ts 的 setPhoneGallerySource）
//
// 這個檔只在 Android App 裡載入（gallerySyncInstance.ts、phoneSync.ts 都用動態載入）；電腦版和瀏覽器不會載入。

import { GalleryCrypto } from './galleryCryptoPlugin.ts';
import type { GalleryCryptoPlugin } from './galleryCryptoPlugin.ts';
import { setPhoneGallerySource } from './galleryImages.ts';
import type { PhoneGallerySource } from './galleryImages.ts';
import { GALLERY_SCRATCH_DIR, LifeSyncGallery, galleryStoreErrorCode } from './galleryStorePlugin.ts';
import type { GalleryImageType, GalleryStoreErrorCode, LifeSyncGalleryPlugin } from './galleryStorePlugin.ts';
import type { GalleryCloudAccess, GalleryErrorCode, GalleryFailure, GalleryLocalPort, GalleryResult } from './galleryTypes.ts';
import { fromPluginError } from './phoneSyncTransport.ts';
import { WebDav } from './webdavPlugin.ts';
import type { WebDavPlugin, WebDavRequest } from './webdavPlugin.ts';
import { encryptedSize, galleryRef, parseContentHashName } from '../shared/galleryNames.ts';
import { checkGalleryWrite, normalizeSyncDavPath, resolveSyncDavUrl } from '../shared/syncDav.ts';
import { GALLERY_DIR as CLOUD_GALLERY_DIR, parseGalleryDirName } from '../sync/cloudLayout.ts';
import type { GalleryDirEntry } from '../sync/cloudLayout.ts';
import { isSyncableGalleryName } from '../sync/galleryPlan.ts';

/** filesDir 底下的圖庫資料夾（和 GalleryCrypto、WebDav 外掛的 DATA 路徑一樣寫法） */
const GALLERY_DATA_PREFIX = 'gallery/';

/** 這個檔用到的外掛功能（測試換成 tests/fakePhoneGalleryPlugins.ts 的假外掛） */
export interface PhoneGalleryPlugins {
  gallery: Pick<LifeSyncGalleryPlugin, 'list' | 'uriFor' | 'hash' | 'environment' | 'discardTemp'>;
  crypto: Pick<GalleryCryptoPlugin, 'encryptFile' | 'decryptFile'>;
  webdav: Pick<WebDavPlugin, 'stat' | 'putFromFile' | 'getToFile'>;
  /** 暫存檔名用的亂數（16 碼小寫十六進位）；預設用 crypto.getRandomValues */
  randomHex?: () => string;
}

const defaultPlugins = (): PhoneGalleryPlugins => ({ gallery: LifeSyncGallery, crypto: GalleryCrypto, webdav: WebDav });

/** 處理過程中的失敗（最後轉成 GalleryFailure） */
class GalleryProblem extends Error {
  readonly code: GalleryErrorCode;
  constructor(code: GalleryErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const fail = (code: GalleryErrorCode, message: string): never => {
  throw new GalleryProblem(code, message);
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const rawMessageOf = (error: unknown): string => {
  if (isRecord(error) || error instanceof Error) {
    const m = (error as { message?: unknown }).message;
    if (typeof m === 'string' && m) return m;
  }
  return String(error);
};

/** 外掛 reject 的錯誤代號（Capacitor 的錯誤物件有 code；沒有時是空字串） */
const rawCodeOf = (error: unknown): string => {
  const code = isRecord(error) || error instanceof Error ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : '';
};

/** 不認得的代號：保留原本的代號在訊息裡，方便查（例如外掛沒登記時 Capacitor 的 UNIMPLEMENTED） */
const unknownProblem = (error: unknown): GalleryProblem => {
  const raw = rawCodeOf(error);
  return new GalleryProblem('UNKNOWN', raw && raw !== 'UNKNOWN' ? `${raw}: ${rawMessageOf(error)}` : rawMessageOf(error));
};

/** LifeSyncGallery 外掛的錯誤 → 圖庫的錯誤代號 */
function fromGalleryStoreError(error: unknown): GalleryProblem {
  if (error instanceof GalleryProblem) return error;
  const code = galleryStoreErrorCode(error);
  const message = rawMessageOf(error);
  switch (code) {
    case 'UNSAFE_NAME':
      return new GalleryProblem('UNSAFE_NAME', message);
    case 'NOT_FOUND':
      return new GalleryProblem('NOT_FOUND_LOCAL', message);
    case 'TOO_LARGE':
      return new GalleryProblem('TOO_LARGE', message);
    case 'NO_SPACE':
      return new GalleryProblem('NO_SPACE', message);
    case 'FILE_ERROR':
    case 'READ_FAILED':
      return new GalleryProblem('FILE_ERROR', message);
    case 'INVALID_ARGUMENT':
      return new GalleryProblem('INVALID_ARGUMENT', message);
    default:
      return unknownProblem(error);
  }
}

/**
 * GalleryCrypto 外掛的錯誤 → 圖庫的錯誤代號。
 * step：encrypt（來源是本機圖庫的圖、目的地是暫存檔）或 decrypt（來源是下載的暫存檔、目的地是本機圖庫）
 */
function fromGalleryCryptoError(error: unknown, step: 'encrypt' | 'decrypt'): GalleryProblem {
  if (error instanceof GalleryProblem) return error;
  const message = rawMessageOf(error);
  switch (rawCodeOf(error)) {
    case 'NOT_FOUND':
      // 加密：本機圖庫沒有這張；解密：剛下載的暫存檔不見了（照理不會）
      return new GalleryProblem(step === 'encrypt' ? 'NOT_FOUND_LOCAL' : 'FILE_ERROR', message);
    case 'ALREADY_EXISTS':
      // 解密：本機已經有同名的檔（下載一律不覆蓋）；加密：暫存檔名撞到（亂數，照理不會）
      return new GalleryProblem(step === 'decrypt' ? 'ALREADY_EXISTS_LOCAL' : 'FILE_ERROR', message);
    case 'BAD_FORMAT':
    case 'DECRYPT_FAILED':
      // 加密不會有這兩個；解密時太短或解不開都當作「主密碼不同或檔案壞了」
      return new GalleryProblem('DECRYPT_FAILED', message);
    case 'TOO_LARGE':
      return new GalleryProblem('TOO_LARGE', message);
    case 'FILE_ERROR':
      return new GalleryProblem('FILE_ERROR', message);
    case 'INVALID_ARGUMENT':
      return new GalleryProblem('INVALID_ARGUMENT', message);
    default:
      return unknownProblem(error);
  }
}

/** WebDav 外掛的錯誤 → 圖庫的錯誤代號（照 phoneSyncTransport.ts，代號就是 SyncDavErrorCode） */
const fromWebDavError = (error: unknown): GalleryProblem => {
  if (error instanceof GalleryProblem) return error;
  const e = fromPluginError(error);
  return new GalleryProblem(e.code, e.message);
};

/** 執行一步；外掛的錯誤用 convert 換成 GalleryProblem */
async function step<T>(fn: () => Promise<T>, convert: (error: unknown) => GalleryProblem): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw convert(error);
  }
}

/** 最外層：GalleryProblem 轉成回傳值；其他意外的錯誤算 UNKNOWN */
async function run<T extends object>(fn: () => Promise<T>): Promise<GalleryResult<T>> {
  try {
    return { ok: true, ...(await fn()) } as GalleryResult<T>;
  } catch (error) {
    const problem = error instanceof GalleryProblem ? error : unknownProblem(error);
    return { ok: false, code: problem.code, message: problem.message } satisfies GalleryFailure;
  }
}

/** 本機圖庫的名字：能同步的（isSafeGalleryName，結尾不是點或空白，C3） */
function checkLocalName(name: unknown): string {
  if (!isSyncableGalleryName(name)) return fail('UNSAFE_NAME', `Not a safe gallery file name: ${String(name)}`);
  return name;
}

/** NFC、小寫（同 matchCloudName、電腦版主程序；下載時雲端名字只差這些也可以，D6） */
const looseKey = (s: string): string => s.normalize('NFC').toLowerCase();

/**
 * 雲端路徑的檢查（C8），全部在送出請求之前：
 * 1. normalizeSyncDavPath：只准 /LifeSync/ 底下、格式乾淨，而且和傳進來的一字不差
 * 2. checkGalleryWrite：圖庫的寫入規則（PUT、GET 本來就准，照樣檢查一次，規則以後改了這裡也跟著擋）
 * 3. 一定是 /LifeSync/gallery/ 正下方一層、parseGalleryDirName 認得的檔名（正式檔或暫存檔）
 */
function checkRemotePath(remotePath: unknown, op: 'put' | 'get'): { path: string; entry: Exclude<GalleryDirEntry, { kind: 'ignored' }> } {
  const normalized = normalizeSyncDavPath(remotePath);
  if (normalized === null || normalized !== remotePath) {
    return fail('PATH_NOT_ALLOWED', `Remote path must be inside /LifeSync/: ${String(remotePath)}`);
  }
  const refusal = checkGalleryWrite(op, normalized, null, false);
  if (refusal) return fail('PATH_NOT_ALLOWED', refusal);
  if (!normalized.startsWith(CLOUD_GALLERY_DIR)) return fail('UNSAFE_NAME', `Remote path must be inside ${CLOUD_GALLERY_DIR}`);
  const fileName = normalized.slice(CLOUD_GALLERY_DIR.length);
  if (fileName === '' || fileName.includes('/')) return fail('UNSAFE_NAME', `Remote path must be exactly one file under ${CLOUD_GALLERY_DIR}`);
  const entry = parseGalleryDirName(fileName);
  if (entry.kind === 'ignored') return fail('UNSAFE_NAME', `Not a gallery file name: ${fileName}`);
  return { path: normalized, entry };
}

/** 連線資料、主密碼 → WebDav 外掛的請求（網址不能用時 INVALID_ARGUMENT） */
function requestFor(access: unknown, path: string): { request: WebDavRequest; masterPassword: string } {
  if (!isRecord(access) || !isRecord(access.connection) || typeof access.connection.url !== 'string') {
    return fail('INVALID_ARGUMENT', 'access must have a connection with a url');
  }
  if (typeof access.masterPassword !== 'string' || access.masterPassword === '') {
    return fail('INVALID_ARGUMENT', 'access must have a master password');
  }
  const { connection, masterPassword } = access as unknown as GalleryCloudAccess; // 上面已檢查用得到的欄位
  const url = resolveSyncDavUrl(connection.url, path);
  if (!url) return fail('INVALID_ARGUMENT', 'url must be an absolute http(s) URL without a username, password, query or #fragment');
  return {
    request: {
      url,
      ...(connection.username !== undefined ? { username: connection.username } : {}),
      ...(connection.password !== undefined ? { password: connection.password } : {}),
    },
    masterPassword,
  };
}

/** 16 碼小寫十六進位的亂數 */
function defaultRandomHex(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 位元組數：0 以上的安全整數；不是時 null */
const sizeOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** 手機版的圖庫操作（預設用真的外掛；只在 Android App 裡呼叫） */
export function createPhoneGalleryPort(plugins: PhoneGalleryPlugins = defaultPlugins()): GalleryLocalPort {
  const { gallery, crypto, webdav } = plugins;
  const randomHex = plugins.randomHex ?? defaultRandomHex;

  /** 同步暫存區裡一個新的暫存檔位置 */
  const newScratchPath = (): string => {
    const hex = randomHex();
    if (!/^[0-9a-f]{16}$/.test(hex)) return fail('UNKNOWN', 'randomHex must return 16 lowercase hex digits');
    return `${GALLERY_SCRATCH_DIR}/${hex}.e2ee`;
  };

  /** 刪掉暫存檔；刪不掉只記下來（LifeSyncGallery 載入時會清舊的暫存檔），不影響結果 */
  const discardScratch = async (path: string): Promise<void> => {
    try {
      await gallery.discardTemp({ directory: 'CACHE', path });
    } catch (error) {
      console.error('[phoneGalleryPort] 刪不掉暫存檔:', path, rawMessageOf(error));
    }
  };

  /** 雲端的這個檔多大；不存在時 undefined（大小不知道時 null） */
  const remoteSize = async (request: WebDavRequest): Promise<number | null | undefined> => {
    try {
      const result = await webdav.stat(request);
      return sizeOrNull(isRecord(result) && isRecord(result.item) ? result.item.size : null);
    } catch (error) {
      const problem = fromWebDavError(error);
      if (problem.code === 'NOT_FOUND') return undefined;
      throw problem;
    }
  };

  return {
    platform: 'phone',

    list: () =>
      run(async () => {
        const result = await step(() => gallery.list(), fromGalleryStoreError);
        if (!isRecord(result) || !Array.isArray(result.files)) return fail('UNKNOWN', 'LifeSyncGallery.list returned no files');
        const files = [];
        for (const f of result.files as unknown[]) {
          if (!isRecord(f) || !isSyncableGalleryName(f.name)) continue;
          const size = sizeOrNull(f.size);
          if (size !== null) files.push({ name: f.name, size });
        }
        return { files };
      }),

    stat: (name) =>
      run(async () => {
        const checked = checkLocalName(name);
        const result = await step(() => gallery.uriFor({ name: checked }), fromGalleryStoreError);
        if (!isRecord(result) || typeof result.exists !== 'boolean') return fail('UNKNOWN', 'LifeSyncGallery.uriFor returned an unexpected value');
        return { exists: result.exists, size: result.exists ? sizeOrNull(result.size) : null };
      }),

    hash: (name) =>
      run(async () => {
        const checked = checkLocalName(name);
        const result = await step(() => gallery.hash({ name: checked }), fromGalleryStoreError);
        const sha256 = isRecord(result) ? result.sha256 : undefined;
        if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return fail('UNKNOWN', 'LifeSyncGallery.hash returned an unexpected value');
        return { sha256 };
      }),

    upload: (requestIn) =>
      run(async () => {
        const name = checkLocalName(requestIn?.name);
        const { path: remotePath, entry } = checkRemotePath(requestIn?.remotePath, 'put');
        // 雲端檔名一定是本機檔案自己的名字（C12；同電腦版主程序）
        if (entry.name !== name) return fail('UNSAFE_NAME', `Remote path ${remotePath} is not for ${name}`);
        const { request, masterPassword } = requestFor(requestIn?.access, remotePath);

        if (entry.kind === 'final') {
          // 直接上傳正式檔（伺服器不支援 MOVE 時）：雲端已經有就不蓋掉，只有傳到一半的內容雜湊名檔可以補（C7）
          const existing = await remoteSize(request);
          if (existing !== undefined) {
            const hashName = parseContentHashName(name);
            let truncated = false;
            if (hashName !== null && existing !== null) {
              const own = await step(() => gallery.hash({ name }), fromGalleryStoreError);
              const ownSize = isRecord(own) ? sizeOrNull(own.size) : null;
              truncated =
                isRecord(own) &&
                typeof own.sha256 === 'string' &&
                own.sha256.toLowerCase().startsWith(hashName.hash16) &&
                ownSize !== null &&
                existing < encryptedSize(ownSize);
            }
            if (!truncated) return fail('ALREADY_EXISTS', `${remotePath} already exists in the cloud; not replacing it`);
          }
        }

        const scratch = newScratchPath();
        try {
          const encrypted = await step(
            () =>
              crypto.encryptFile({
                source: { directory: 'DATA', path: GALLERY_DATA_PREFIX + name },
                target: { directory: 'CACHE', path: scratch },
                password: masterPassword,
                overwrite: false,
              }),
            (e) => fromGalleryCryptoError(e, 'encrypt'),
          );
          const encryptedBytes = sizeOrNull(isRecord(encrypted) ? encrypted.bytes : null);
          if (encryptedBytes === null) return fail('UNKNOWN', 'GalleryCrypto.encryptFile returned an unexpected value');
          const put = await step(
            () => webdav.putFromFile({ ...request, directory: 'CACHE', path: scratch, contentType: 'application/octet-stream' }),
            fromWebDavError,
          );
          const sent = sizeOrNull(isRecord(put) ? put.bytes : null);
          if (sent !== null && sent !== encryptedBytes) {
            return fail('BAD_RESPONSE', `Uploaded ${sent} bytes but the encrypted file has ${encryptedBytes}`);
          }
          return { encryptedBytes };
        } finally {
          await discardScratch(scratch);
        }
      }),

    download: (requestIn) =>
      run(async () => {
        const name = checkLocalName(requestIn?.name);
        const { path: remotePath, entry } = checkRemotePath(requestIn?.remotePath, 'get');
        if (entry.kind !== 'final') return fail('UNSAFE_NAME', `Can only download finished gallery files, not ${remotePath}`);
        // D6：雲端的名字可以只差大小寫或 NFC，存檔用資料要的名字
        if (looseKey(entry.name) !== looseKey(name)) return fail('UNSAFE_NAME', `Remote path ${remotePath} is not for ${name}`);
        const { request, masterPassword } = requestFor(requestIn?.access, remotePath);
        const maxBytes = requestIn?.maxBytes;
        if (maxBytes !== undefined && (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
          return fail('INVALID_ARGUMENT', 'maxBytes must be a non-negative integer');
        }

        // 本機已經有就不下載（下載一律不覆蓋；解密時 overwrite: false 會再擋一次）
        const local = await step(() => gallery.uriFor({ name }), fromGalleryStoreError);
        if (isRecord(local) && local.exists === true) return fail('ALREADY_EXISTS_LOCAL', `${name} is already in the gallery`);

        // 有上限時先看雲端檔多大，太大就不浪費流量下載
        if (maxBytes !== undefined) {
          const size = await remoteSize(request);
          if (size === undefined) return fail('NOT_FOUND', `${remotePath} is not in the cloud`);
          if (size !== null && size > maxBytes) return fail('TOO_LARGE', `${remotePath} is ${size} bytes, more than ${maxBytes}`);
        }

        const scratch = newScratchPath();
        try {
          const got = await step(() => webdav.getToFile({ ...request, directory: 'CACHE', path: scratch }), fromWebDavError);
          const gotBytes = sizeOrNull(isRecord(got) ? got.bytes : null);
          if (maxBytes !== undefined && gotBytes !== null && gotBytes > maxBytes) {
            return fail('TOO_LARGE', `${remotePath} is ${gotBytes} bytes, more than ${maxBytes}`);
          }
          const decrypted = await step(
            () =>
              crypto.decryptFile({
                source: { directory: 'CACHE', path: scratch },
                target: { directory: 'DATA', path: GALLERY_DATA_PREFIX + name },
                password: masterPassword,
                overwrite: false,
              }),
            (e) => fromGalleryCryptoError(e, 'decrypt'),
          );
          const size = sizeOrNull(isRecord(decrypted) ? decrypted.bytes : null);
          if (size === null) return fail('UNKNOWN', 'GalleryCrypto.decryptFile returned an unexpected value');
          return { size };
        } finally {
          await discardScratch(scratch);
        }
      }),

    environment: () =>
      run(async () => {
        const env = await step(() => gallery.environment(), fromGalleryStoreError);
        if (!isRecord(env)) return fail('UNKNOWN', 'LifeSyncGallery.environment returned an unexpected value');
        const connected = env.connected === true;
        return {
          connected,
          // 沒連上就談不上不計流量
          unmetered: connected && env.unmetered === true,
          freeBytes: typeof env.freeBytes === 'number' && Number.isFinite(env.freeBytes) && env.freeBytes >= 0 ? env.freeBytes : null,
        };
      }),
  };
}

// ── 加圖片（相片挑選器，D13）────────────────────────────────────────────────────

/** 挑選器加進圖庫的一張 */
export interface PickedGalleryImage {
  ok: true;
  /** 圖庫檔名 */
  name: string;
  /** 資料裡要存的寫法（galleryRef(name)，'gallery\<name>'） */
  ref: string;
  /** 相簿給的顯示名稱；沒有時 null */
  sourceName: string | null;
  type: GalleryImageType;
  /** 有沒有轉成 JPEG（HEIC／HEIF／AVIF） */
  converted: boolean;
  /** 圖庫本來就有同一張（同名同大小），沒有寫新檔 */
  reused: boolean;
}

/** 加不進去的一張 */
export interface PickedGalleryFailure {
  ok: false;
  code: GalleryStoreErrorCode;
  message: string;
  sourceName: string | null;
}

export type PickGalleryImagesResult =
  | {
      ok: true;
      /** 用戶沒選就關掉挑選器 */
      cancelled: boolean;
      /** 照選的順序，每張一筆 */
      items: (PickedGalleryImage | PickedGalleryFailure)[];
      /** 加進去（或本來就有）的圖庫檔名，照選的順序、不重複 */
      names: string[];
    }
  /** 整個挑選器開不起來（例如 BUSY 已經開著、NOT_AVAILABLE 沒有畫面） */
  | { ok: false; code: GalleryStoreErrorCode; message: string };

/**
 * 開相片挑選器選圖片、加進圖庫（每張串流寫入、算 SHA-256、存成內容雜湊名）。
 * 不丟錯；每張的錯誤放在 items 裡。圖庫同步之後會自己把資料用到的新圖上傳。
 */
export async function pickGalleryImages(
  options: { max?: number } = {},
  plugin: Pick<LifeSyncGalleryPlugin, 'pickImages'> = LifeSyncGallery,
): Promise<PickGalleryImagesResult> {
  let result: unknown;
  try {
    result = await plugin.pickImages(options.max !== undefined ? { max: options.max } : {});
  } catch (error) {
    return { ok: false, code: galleryStoreErrorCode(error) ?? 'UNKNOWN', message: rawMessageOf(error) };
  }
  if (!isRecord(result) || !Array.isArray(result.items)) {
    return { ok: false, code: 'UNKNOWN', message: 'LifeSyncGallery.pickImages returned an unexpected value' };
  }
  const items: (PickedGalleryImage | PickedGalleryFailure)[] = [];
  const names: string[] = [];
  for (const raw of result.items as unknown[]) {
    const item = isRecord(raw) ? raw : {};
    const sourceName = typeof item.sourceName === 'string' ? item.sourceName : null;
    if (item.ok === true && isSyncableGalleryName(item.name)) {
      items.push({
        ok: true,
        name: item.name,
        ref: galleryRef(item.name),
        sourceName,
        type: item.type as GalleryImageType,
        converted: item.converted === true,
        reused: item.reused === true,
      });
      if (!names.includes(item.name)) names.push(item.name);
    } else if (item.ok === true) {
      // 外掛照理只會給安全的名字；萬一不是，不讓它進資料
      items.push({ ok: false, code: 'UNSAFE_NAME', message: `Unsafe gallery name: ${String(item.name)}`, sourceName });
    } else {
      items.push({
        ok: false,
        code: galleryStoreErrorCode(item) ?? 'UNKNOWN',
        message: typeof item.message === 'string' ? item.message : 'Could not add this image',
        sourceName,
      });
    }
  }
  return { ok: true, cancelled: result.cancelled === true, items, names };
}

// ── 畫面顯示圖庫圖片的來源（D12）────────────────────────────────────────────────

/** LifeSyncGallery.uriFor → galleryImages.ts 要的形狀（不存在時 size 是 0） */
export function phoneGallerySource(plugin: Pick<LifeSyncGalleryPlugin, 'uriFor'> = LifeSyncGallery): PhoneGallerySource {
  return {
    async uriFor(name) {
      const r = await plugin.uriFor({ name });
      return { exists: r.exists === true, size: r.exists === true ? (sizeOrNull(r.size) ?? 0) : 0, uri: r.uri };
    },
  };
}

/** 手機開機時呼叫一次（phoneSync.ts 的 createPhoneSync）：畫面從此能顯示本機圖庫的圖 */
export function connectPhoneGallerySource(
  set: (source: PhoneGallerySource | null) => void = setPhoneGallerySource,
  plugin: Pick<LifeSyncGalleryPlugin, 'uriFor'> = LifeSyncGallery,
): void {
  set(phoneGallerySource(plugin));
}
