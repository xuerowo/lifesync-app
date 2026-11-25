// 電腦版圖庫同步在主程序這一側（IPC sync-gallery，第 5 階段計畫 D3、D11）。畫面用 src/platform/desktopGalleryPort.ts 呼叫。
//
// 一次處理一張圖：list（圖庫清單）、stat（大小）、hash（SHA-256）、upload（加密後 PUT）、download（GET 後解密存檔）。
// 圖片內容不經過畫面；雲端的列清單、MOVE、刪暫存檔照樣由畫面經 sync-dav 做。
//
// 規則：
// - 新同步沒打開（electron/syncIdentity.ts 的 isNewSyncEnabled）時什麼都不做，回 NEW_SYNC_DISABLED，連圖庫資料夾都不碰。
// - 連雲端一律經過 electron/syncDavHandlers.ts 的 performSyncDav（只准 /LifeSync/ 底下、主機檢查、沙盒只准本機）。
// - 雲端路徑只准 /LifeSync/gallery/ 底下一層，而且要是 cloudLayout.ts 的 parseGalleryDirName 認得的檔名，
//   檔名換回來還要和 name 對得上（上傳完全相同；下載照 D6 只差大小寫或 NFC 也可以）。
// - 圖庫檔名用 isSafeGalleryName 檢查，再用 resolveInsideDir 確認在圖庫資料夾正下方；
//   結尾是 '.' 或空白的也拒絕（Windows 會默默去掉，名字對不上，第 5 階段計畫修訂 C3）。
// - 下載絕不覆蓋：先寫暫存檔，再用「已存在就失敗」的方式放到正式檔名（galleryFiles.ts 的 placeFileExclusive）。
// - 連線資料和主密碼每次都由畫面帶來，這裡不記住。
// - 不丟錯，一律回 { ok: false, code, message }（src/platform/galleryTypes.ts 的 GalleryResult）。
// 這個檔案刻意不 import electron（只用型別），讓它能直接在 Node（Vitest）中測試；main.ts 用 setupSyncGalleryHandlers 註冊 IPC。
import fs from 'fs/promises';
import type { Dirent } from 'fs';
import crypto from 'crypto';
import { decryptBuffer, encryptBuffer } from './galleryCrypto.ts';
import { galleryTempName, placeFileExclusive, resolveInsideDir, sha256File } from './galleryFiles.ts';
import { nodeError } from './nodeError.ts';
import { performSyncDav } from './syncDavHandlers.ts';
import type { GuardMode } from './guardedWebdav.ts';
import { encryptedSize, isSafeGalleryName, parseContentHashName } from '../src/shared/galleryNames.ts';
import { normalizeSyncDavPath } from '../src/shared/syncDav.ts';
import type { SyncDavRequest, SyncDavResponse } from '../src/shared/syncDav.ts';
import { GALLERY_DIR as CLOUD_GALLERY_DIR, parseGalleryDirName } from '../src/sync/cloudLayout.ts';
import type { GalleryDirEntry } from '../src/sync/cloudLayout.ts';
import type { GalleryCloudAccess, GalleryErrorCode, GalleryFailure, GalleryLocalFile } from '../src/platform/galleryTypes.ts';
import { SYNC_GALLERY_CHANNEL } from '../src/shared/syncGalleryIpc.ts';
import type { SyncGalleryOp, SyncGalleryResponse } from '../src/shared/syncGalleryIpc.ts';
import type { IpcMain } from 'electron';

/** 一張圖最大幾個位元組（上傳時看本機檔，下載時看雲端加密檔減 44）；和完整備份的單張上限相同（D15） */
export const MAX_GALLERY_IMAGE_BYTES = 256 * 1024 * 1024;

/** 下載沒指定 maxBytes 時，雲端檔最大幾個位元組（指定了也不能超過這個） */
export const DEFAULT_MAX_DOWNLOAD_BYTES = encryptedSize(MAX_GALLERY_IMAGE_BYTES);

/** 圖片上傳、下載一個請求最久等多久（毫秒）。同步資料用的 60 秒對幾十 MB 的圖太短 */
export const GALLERY_TIMEOUT_MS = 5 * 60_000;

const OPS: ReadonlySet<SyncGalleryOp> = new Set(['list', 'stat', 'hash', 'upload', 'download']);

export interface SyncGalleryOptions {
  /** 新同步有沒有開；沒開時一律回 NEW_SYNC_DISABLED */
  enabled: boolean;
  /** 本機圖庫資料夾（main.ts 的 GALLERY_DIR） */
  galleryDir: string;
  /** 連雲端的限制，傳給 performSyncDav（預設照 LIFESYNC_DATA_DIR 決定，沙盒只准連本機） */
  mode?: GuardMode;
  /** 每個雲端請求最久等多久（預設 GALLERY_TIMEOUT_MS） */
  timeoutMs?: number;
  /** 這台的裝置代號；有給時，上傳的暫存檔一定要是這台的（'.<deviceId>.tmp'） */
  deviceId?: string;
  /** 測試用：換掉連雲端的方式（預設是 performSyncDav） */
  syncDav?: (request: SyncDavRequest) => Promise<SyncDavResponse>;
}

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

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Node 的檔案錯誤 → 錯誤代號 */
function fileFailure(error: unknown): GalleryFailure {
  const e = nodeError(error);
  const code: GalleryErrorCode = e.code === 'ENOSPC' ? 'NO_SPACE' : 'FILE_ERROR';
  return { ok: false, code, message: e.message ?? String(error) };
}

/** 能不能當圖庫檔名：isSafeGalleryName，加上結尾不能是 '.' 或空白（C3） */
export function isSyncableGalleryName(name: unknown): name is string {
  return isSafeGalleryName(name) && !/[.\s]$/u.test(name);
}

/** 檢查圖庫檔名，回傳圖庫裡的完整路徑 */
function localPathOf(galleryDir: string, name: unknown): { name: string; filePath: string } {
  if (!isSyncableGalleryName(name)) return fail('UNSAFE_NAME', `Not a safe gallery file name: ${String(name)}`);
  const filePath = resolveInsideDir(galleryDir, name);
  if (!filePath) return fail('UNSAFE_NAME', `Gallery file name escapes the gallery folder: ${name}`);
  return { name, filePath };
}

/** 雲端路徑：一定要是 /LifeSync/gallery/ 底下一層、parseGalleryDirName 認得的檔名 */
function remoteEntryOf(remotePath: unknown): { path: string; entry: Exclude<GalleryDirEntry, { kind: 'ignored' }> } {
  if (typeof remotePath !== 'string' || !remotePath.startsWith(CLOUD_GALLERY_DIR)) {
    return fail('UNSAFE_NAME', `Remote path must be inside ${CLOUD_GALLERY_DIR}`);
  }
  const fileName = remotePath.slice(CLOUD_GALLERY_DIR.length);
  if (fileName === '' || fileName.includes('/') || normalizeSyncDavPath(remotePath) !== remotePath) {
    return fail('UNSAFE_NAME', `Remote path must be exactly one file under ${CLOUD_GALLERY_DIR}`);
  }
  const entry = parseGalleryDirName(fileName);
  if (entry.kind === 'ignored') return fail('UNSAFE_NAME', `Not a gallery file name: ${fileName}`);
  return { path: remotePath, entry };
}

/** 連線資料和主密碼（格式由 performSyncDav 再檢查一次） */
function accessOf(access: unknown): GalleryCloudAccess {
  if (!isPlainObject(access) || !isPlainObject(access.connection) || typeof access.connection.url !== 'string') {
    return fail('INVALID_ARGUMENT', 'access must have a connection with a url');
  }
  if (typeof access.masterPassword !== 'string' || access.masterPassword === '') {
    return fail('INVALID_ARGUMENT', 'access must have a master password');
  }
  return access as unknown as GalleryCloudAccess; // 上面已檢查用得到的欄位
}

/** 比對檔名時用的寫法：NFC、小寫（同 src/shared/galleryNames.ts 的 matchCloudName） */
const looseKey = (s: string): string => s.normalize('NFC').toLowerCase();

/** 本機檔的狀態；沒有時回 null，不是一般檔案（資料夾、捷徑）時算 FILE_ERROR */
async function localFileSize(filePath: string, name: string): Promise<number | null> {
  try {
    const st = await fs.lstat(filePath);
    if (!st.isFile()) return fail('FILE_ERROR', `Not a regular file in the gallery: ${name}`);
    return st.size;
  } catch (error) {
    if (nodeError(error).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * 執行一個 sync-gallery 請求；不會丟錯，失敗時回傳 { ok: false, code, message }。
 * 請求和回傳的格式見 src/shared/syncGalleryIpc.ts。
 */
export async function performSyncGallery(request: unknown, options: SyncGalleryOptions): Promise<SyncGalleryResponse> {
  if (!options.enabled) {
    return { ok: false, code: 'NEW_SYNC_DISABLED', message: 'New sync is turned off' };
  }
  try {
    if (!isPlainObject(request) || typeof request.op !== 'string' || !OPS.has(request.op as SyncGalleryOp)) {
      return fail('INVALID_ARGUMENT', 'Unknown sync-gallery operation');
    }
    switch (request.op as SyncGalleryOp) {
      case 'list':
        return await listGallery(options.galleryDir);
      case 'stat': {
        const { name, filePath } = localPathOf(options.galleryDir, request.name);
        const size = await localFileSize(filePath, name);
        return { ok: true, exists: size !== null, size };
      }
      case 'hash': {
        const { name, filePath } = localPathOf(options.galleryDir, request.name);
        if ((await localFileSize(filePath, name)) === null) return fail('NOT_FOUND_LOCAL', `Not in the gallery: ${name}`);
        return { ok: true, sha256: await sha256File(filePath) };
      }
      case 'upload':
        return await upload(request, options);
      case 'download':
        return await download(request, options);
    }
    return fail('INVALID_ARGUMENT', 'Unknown sync-gallery operation');
  } catch (error) {
    if (error instanceof GalleryProblem) return { ok: false, code: error.code, message: error.message };
    return fileFailure(error);
  }
}

export interface SyncGalleryHandlerOptions {
  enabled: boolean;
  galleryDir: string;
  /** 這台現在的裝置代號（只在新同步打開、要上傳時才問；身分檔可能已經換過代號，所以每次都問） */
  getDeviceId: () => string;
  /** 每個請求之前要等的事（main.ts：啟動時清掉上次留下的暫存檔） */
  beforeEach?: () => Promise<void>;
}

/** 在 main.ts 註冊 IPC sync-gallery（新同步沒開時也註冊，只回 NEW_SYNC_DISABLED，不問裝置代號、不碰任何檔案） */
export function setupSyncGalleryHandlers(ipcMain: Pick<IpcMain, 'handle'>, options: SyncGalleryHandlerOptions): void {
  ipcMain.handle(SYNC_GALLERY_CHANNEL, (_event, request: unknown) => handleSyncGalleryRequest(request, options));
}

/** 一個 sync-gallery 請求（setupSyncGalleryHandlers 用；拆出來方便測試） */
export async function handleSyncGalleryRequest(request: unknown, options: SyncGalleryHandlerOptions): Promise<SyncGalleryResponse> {
  if (!options.enabled) return performSyncGallery(request, { enabled: false, galleryDir: options.galleryDir });
  let deviceId: string | undefined;
  if (isPlainObject(request) && request.op === 'upload') {
    try {
      deviceId = options.getDeviceId();
    } catch (error) {
      return { ok: false, code: 'FILE_ERROR', message: `Could not read this device's sync identity: ${nodeError(error).message ?? String(error)}` };
    }
  }
  await options.beforeEach?.();
  return performSyncGallery(request, { enabled: true, galleryDir: options.galleryDir, deviceId });
}

/** 圖庫裡的檔案：只列一般檔案、名稱能同步的（暫存檔、不安全的名稱、資料夾都不列）；資料夾還沒建時是空的 */
async function listGallery(galleryDir: string): Promise<SyncGalleryResponse<'list'>> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(galleryDir, { withFileTypes: true });
  } catch (error) {
    if (nodeError(error).code === 'ENOENT') return { ok: true, files: [] };
    throw error;
  }
  const files: GalleryLocalFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isSyncableGalleryName(entry.name)) continue;
    const filePath = resolveInsideDir(galleryDir, entry.name);
    if (!filePath) continue;
    try {
      const st = await fs.lstat(filePath);
      if (st.isFile()) files.push({ name: entry.name, size: st.size });
    } catch (error) {
      // 列的時候剛好被刪掉：當作沒有
      if (nodeError(error).code !== 'ENOENT') throw error;
    }
  }
  return { ok: true, files };
}

/** 連雲端：預設走 performSyncDav（新同步一定已經打開，才會走到這裡） */
function davOf(options: SyncGalleryOptions): (request: SyncDavRequest) => Promise<SyncDavResponse> {
  return (
    options.syncDav ??
    ((request) => performSyncDav(request, { enabled: true, mode: options.mode, timeoutMs: options.timeoutMs ?? GALLERY_TIMEOUT_MS }))
  );
}

/** sync-dav 失敗 → GalleryProblem（錯誤代號照用） */
function davFailed(response: Extract<SyncDavResponse, { ok: false }>): never {
  throw new GalleryProblem(response.error.code, response.error.message);
}

/**
 * 上傳：讀本機檔 → 加密 → PUT 到 remotePath。
 * - 暫存檔（'<cloudName>.e2ee.<deviceId>.tmp'）：直接 PUT，畫面之後自己 stat、MOVE（D3）
 * - 正式檔（'<cloudName>.e2ee'，伺服器不支援 MOVE 時的直接上傳）：先 stat，雲端沒有才 PUT；
 *   唯一的例外是內容雜湊名的檔案比應有的小（上次傳到一半），而且本機內容的雜湊確實和檔名對得上，才可以重傳蓋掉（D3、C5）。
 *   其他情況回 ALREADY_EXISTS，不蓋掉。
 */
async function upload(request: Record<string, unknown>, options: SyncGalleryOptions): Promise<SyncGalleryResponse<'upload'>> {
  const { name, filePath } = localPathOf(options.galleryDir, request.name);
  const { path: remotePath, entry } = remoteEntryOf(request.remotePath);
  if (entry.name !== name) return fail('UNSAFE_NAME', `Remote path ${remotePath} is not for ${name}`);
  if (entry.kind === 'temp' && options.deviceId !== undefined && entry.deviceId !== options.deviceId) {
    return fail('UNSAFE_NAME', `Remote temp file ${remotePath} belongs to another device`);
  }
  const access = accessOf(request.access);

  const size = await localFileSize(filePath, name);
  if (size === null) return fail('NOT_FOUND_LOCAL', `Not in the gallery: ${name}`);
  if (size > MAX_GALLERY_IMAGE_BYTES) return fail('TOO_LARGE', `${name} is ${size} bytes, more than ${MAX_GALLERY_IMAGE_BYTES}`);
  const plain = await fs.readFile(filePath);
  if (plain.byteLength > MAX_GALLERY_IMAGE_BYTES) return fail('TOO_LARGE', `${name} is more than ${MAX_GALLERY_IMAGE_BYTES} bytes`);

  const dav = davOf(options);
  if (entry.kind === 'final') {
    // performSyncDav 的回傳型別包含所有動作；stat 請求回的一定是 stat 的格式
    const stat = (await dav({ op: 'stat', path: remotePath, connection: access.connection })) as SyncDavResponse<'stat'>;
    if (stat.ok) {
      const hashName = parseContentHashName(name);
      const ownHash = crypto.createHash('sha256').update(plain).digest('hex');
      const truncated =
        hashName !== null &&
        ownHash.startsWith(hashName.hash16) &&
        stat.item.size !== null &&
        stat.item.size < encryptedSize(plain.byteLength);
      if (!truncated) return fail('ALREADY_EXISTS', `${remotePath} already exists in the cloud; not replacing it`);
    } else if (stat.error.code !== 'NOT_FOUND') {
      davFailed(stat);
    }
  }

  const encrypted = await encryptBuffer(plain, access.masterPassword);
  const put = await dav({
    op: 'put',
    path: remotePath,
    data: encrypted,
    contentType: 'application/octet-stream',
    connection: access.connection,
  });
  if (!put.ok) davFailed(put);
  return { ok: true, encryptedBytes: encrypted.byteLength };
}

/** maxBytes：沒給用預設；給了要是 0 以上的整數，超過預設上限時以預設上限為準 */
function maxBytesOf(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_DOWNLOAD_BYTES;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return fail('INVALID_ARGUMENT', 'maxBytes must be a non-negative integer');
  }
  return Math.min(value, DEFAULT_MAX_DOWNLOAD_BYTES);
}

/**
 * 下載：GET 正式檔 → 解密 → 寫成圖庫裡的暫存檔 → 用「已存在就失敗」的方式放到 name → 刪暫存檔。
 * 本機已經有 name 時一律回 ALREADY_EXISTS_LOCAL（下載前先看一次，放進去時再擋一次），絕不覆蓋。
 * 解不開時回 DECRYPT_FAILED，圖庫裡什麼都不會多。
 */
async function download(request: Record<string, unknown>, options: SyncGalleryOptions): Promise<SyncGalleryResponse<'download'>> {
  const { name, filePath } = localPathOf(options.galleryDir, request.name);
  const { path: remotePath, entry } = remoteEntryOf(request.remotePath);
  if (entry.kind !== 'final') return fail('UNSAFE_NAME', `Can only download finished gallery files, not ${remotePath}`);
  // D6：雲端的名字可以只差大小寫或 NFC，存檔時用資料要的名字
  if (looseKey(entry.name) !== looseKey(name)) return fail('UNSAFE_NAME', `Remote path ${remotePath} is not for ${name}`);
  const access = accessOf(request.access);
  const maxBytes = maxBytesOf(request.maxBytes);

  if ((await localFileSize(filePath, name)) !== null) return fail('ALREADY_EXISTS_LOCAL', `${name} is already in the gallery`);

  // get 請求回的一定是 get 的格式
  const got = (await davOf(options)({ op: 'get', path: remotePath, maxBytes, connection: access.connection })) as SyncDavResponse<'get'>;
  if (!got.ok) davFailed(got);

  let plain: Buffer;
  try {
    plain = await decryptBuffer(got.data, access.masterPassword);
  } catch {
    return fail('DECRYPT_FAILED', `Could not decrypt ${remotePath} (different master password or a damaged file)`);
  }

  await fs.mkdir(options.galleryDir, { recursive: true });
  const tempPath = resolveInsideDir(options.galleryDir, galleryTempName('download'));
  if (!tempPath) return fail('FILE_ERROR', 'Gallery folder path is not usable');
  try {
    const handle = await fs.open(tempPath, 'wx');
    try {
      await handle.writeFile(plain);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!(await placeFileExclusive(tempPath, filePath))) {
      return fail('ALREADY_EXISTS_LOCAL', `${name} appeared in the gallery while downloading; kept the existing file`);
    }
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
  return { ok: true, size: plain.byteLength };
}
