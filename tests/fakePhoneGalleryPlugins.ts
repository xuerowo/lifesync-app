// 測試用：在 Node 裡模仿手機版圖庫、備份用到的 Android 外掛（手機版第 5 階段 WP9）。
// - 手機的私有資料夾：記憶體裡的兩個 Map（DATA = filesDir、CACHE = cacheDir），key 是相對路徑（'gallery/a.png'）
// - LifeSyncGallery（galleryStorePlugin.ts）：list、uriFor、hash、pickImages（照劇本）、environment（可以改）、discardTemp、cleanTemps；
//   名稱規則照 Kotlin：不安全的名字 UNSAFE_NAME；discardTemp 只准刪 CACHE 'gallery-sync/<一段>' 或 DATA 的暫存檔名
// - GalleryCrypto（galleryCryptoPlugin.ts）：真的加解密（electron/galleryCrypto.ts，和 Kotlin 同一個格式，大小 = 原圖 + 44）；
//   來源不存在 NOT_FOUND、目的地已有而且沒有 overwrite ALREADY_EXISTS、太短 BAD_FORMAT、解不開 DECRYPT_FAILED、太大 TOO_LARGE
// - WebDav 的檔案操作（webdavPlugin.ts 的 stat、putFromFile、getToFile）：真的連本機假雲端（scripts/mock-webdav.ts），
//   底下用 tests/fakeWebDavPlugin.ts（同 Kotlin 的錯誤代號）；putFromFile 讀假資料夾的檔、getToFile 收完整才寫進假資料夾
// - LifeSyncBackup（backupZipPlugin.ts）：照劇本回傳或 reject，呼叫時送出劇本裡的進度事件
// 每個假外掛都記下呼叫（不含密碼），測「路徑不對時一次都沒被呼叫」「暫存檔一定刪掉」用。
import crypto from 'crypto';
import { decryptBuffer, encryptBuffer } from '../electron/galleryCrypto.ts';
import type { BackupZipExportResult, BackupZipOpenResult, BackupZipRestoreResult, LifeSyncBackupPlugin } from '../src/platform/backupZipPlugin.ts';
import type { FullBackupProgress } from '../src/platform/fullBackupTypes.ts';
import type { GalleryCryptoFile, GalleryCryptoPlugin, GalleryCryptoRequest } from '../src/platform/galleryCryptoPlugin.ts';
import type { GalleryEnvironment, GalleryImportResult, GalleryTempFile, LifeSyncGalleryPlugin } from '../src/platform/galleryStorePlugin.ts';
import type { WebDavLocalFile, WebDavPlugin } from '../src/platform/webdavPlugin.ts';
import { isSafeGalleryName } from '../src/shared/galleryNames.ts';
import { createFakeWebDavPlugin } from './fakeWebDavPlugin.ts';
import type { FakeWebDavPlugin } from './fakeWebDavPlugin.ts';

/** Capacitor 的 reject：錯誤物件帶 code */
export const pluginReject = (code: string, message = code) => Object.assign(new Error(message), { code });

export interface FakeCall {
  method: string;
  /** 參數，去掉 password */
  options: Record<string, unknown>;
}

const strip = (options: unknown): Record<string, unknown> => {
  const { password: _p, ...rest } = (options ?? {}) as Record<string, unknown>;
  return rest;
};

// ── 手機的私有資料夾 ─────────────────────────────────────────────────────────

export interface FakePhoneFiles {
  /** filesDir：'gallery/<name>' */
  data: Map<string, Uint8Array>;
  /** cacheDir：'gallery-sync/<name>' */
  cache: Map<string, Uint8Array>;
}

export const createFakePhoneFiles = (): FakePhoneFiles => ({ data: new Map(), cache: new Map() });

/** 路徑要是乾淨的相對路徑（同 Kotlin 的檢查：不能跑出資料夾） */
function mapOf(files: FakePhoneFiles, file: { directory?: string; path: string }): Map<string, Uint8Array> {
  const p = file.path;
  if (typeof p !== 'string' || p === '' || p.startsWith('/') || p.split('/').some((s) => s === '' || s === '.' || s === '..') || p.includes('\\')) {
    throw pluginReject('INVALID_ARGUMENT', `Bad path: ${String(p)}`);
  }
  const dir = file.directory ?? 'DATA';
  if (dir === 'DATA') return files.data;
  if (dir === 'CACHE') return files.cache;
  throw pluginReject('INVALID_ARGUMENT', `Bad directory: ${dir}`);
}

const GALLERY = 'gallery/';
const SCRATCH = 'gallery-sync/';
const sha256hex = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
/** Kotlin GalleryStore.isTempName */
const isTempName = (n: string) => /^\.import-[0-9a-f]{16}\.tmp$/.test(n) || /^.+\.[0-9a-f]{12}\.tmp$/.test(n) || n.endsWith('.part') || n.endsWith('.download.tmp');

// ── LifeSyncGallery ──────────────────────────────────────────────────────────

export type FakeLifeSyncGallery = LifeSyncGalleryPlugin & {
  calls: FakeCall[];
  /** environment() 回傳的值；設成 Error 時 reject */
  env: GalleryEnvironment | Error;
  /** pickImages() 的劇本；Error 時 reject */
  pick: GalleryImportResult | Error;
};

export function createFakeLifeSyncGallery(files: FakePhoneFiles): FakeLifeSyncGallery {
  const calls: FakeCall[] = [];
  const checkName = (name: unknown): string => {
    if (!isSafeGalleryName(name) || isTempName(name)) throw pluginReject('UNSAFE_NAME', 'Unsafe gallery name');
    return name;
  };
  const fake: FakeLifeSyncGallery = {
    calls,
    env: { connected: true, unmetered: true, transport: 'wifi', freeBytes: 10 * 1024 ** 3 },
    pick: { cancelled: true, items: [] },
    async list() {
      calls.push({ method: 'list', options: {} });
      const out = [];
      let skipped = 0;
      for (const [p, b] of files.data) {
        if (!p.startsWith(GALLERY)) continue;
        const name = p.slice(GALLERY.length);
        if (name.includes('/') || isTempName(name)) continue;
        if (!isSafeGalleryName(name) || /[.\s]$/u.test(name)) {
          skipped++;
          continue;
        }
        out.push({ name, size: b.byteLength, modifiedMs: 0 });
      }
      out.sort((a, b) => (a.name < b.name ? -1 : 1));
      return { files: out, skipped };
    },
    async uriFor(options) {
      calls.push({ method: 'uriFor', options: strip(options) });
      const name = checkName(options?.name);
      const b = files.data.get(GALLERY + name);
      const uri = `file:///data/user/0/com.lifesync.app/files/gallery/${encodeURIComponent(name)}`;
      return b ? { exists: true, size: b.byteLength, modifiedMs: 0, uri } : { exists: false, size: null, modifiedMs: null, uri };
    },
    async hash(options) {
      calls.push({ method: 'hash', options: strip(options) });
      const name = checkName(options?.name);
      const b = files.data.get(GALLERY + name);
      if (!b) throw pluginReject('NOT_FOUND', 'Not in the gallery');
      return { sha256: sha256hex(b), size: b.byteLength };
    },
    async pickImages(options) {
      calls.push({ method: 'pickImages', options: strip(options) });
      if (fake.pick instanceof Error) throw fake.pick;
      return fake.pick;
    },
    async importFromCache(options) {
      calls.push({ method: 'importFromCache', options: strip(options) });
      throw pluginReject('NOT_AVAILABLE');
    },
    async environment() {
      calls.push({ method: 'environment', options: {} });
      if (fake.env instanceof Error) throw fake.env;
      return fake.env;
    },
    async discardTemp(options: GalleryTempFile) {
      calls.push({ method: 'discardTemp', options: strip(options) });
      const { directory, path } = options;
      if (directory === 'CACHE') {
        const name = path.startsWith(SCRATCH) ? path.slice(SCRATCH.length) : '';
        if (!name || name.includes('/') || name === '.' || name === '..') throw pluginReject('INVALID_ARGUMENT', 'CACHE path must be gallery-sync/<name>');
        return { existed: files.cache.delete(path) };
      }
      if (directory === 'DATA') {
        const name = path.startsWith(GALLERY) ? path.slice(GALLERY.length) : '';
        if (!name || name.includes('/') || !isTempName(name)) throw pluginReject('INVALID_ARGUMENT', 'DATA path must be gallery/<temporary file>');
        return { existed: files.data.delete(path) };
      }
      throw pluginReject('INVALID_ARGUMENT', "directory must be 'DATA' or 'CACHE'");
    },
    async cleanTemps(options) {
      calls.push({ method: 'cleanTemps', options: strip(options) });
      let deleted = 0;
      for (const p of [...files.cache.keys()]) if (p.startsWith(SCRATCH) && files.cache.delete(p)) deleted++;
      return { deleted };
    },
    async addListener() {
      return { remove: async () => {} };
    },
  };
  return fake;
}

// ── GalleryCrypto ────────────────────────────────────────────────────────────

export type FakeGalleryCrypto = GalleryCryptoPlugin & {
  calls: FakeCall[];
  /** 超過這個大小回 TOO_LARGE（模仿手機記憶體上限） */
  maxBytes: number;
  /** 測試用：寫出目的地之前叫一次（例如模擬同時有別人寫了同名檔） */
  beforeWrite: ((target: GalleryCryptoFile) => void) | null;
};

export function createFakeGalleryCrypto(files: FakePhoneFiles): FakeGalleryCrypto {
  const calls: FakeCall[] = [];
  const op = async (method: 'encryptFile' | 'decryptFile', options: GalleryCryptoRequest) => {
    calls.push({ method, options: strip(options) });
    if (!options || typeof options.password !== 'string' || options.password === '') throw pluginReject('INVALID_ARGUMENT', 'Missing password');
    const from = mapOf(files, options.source);
    const to = mapOf(files, options.target);
    const src = from.get(options.source.path);
    if (!src) throw pluginReject('NOT_FOUND', 'Source file not found');
    if (src.byteLength > fake.maxBytes) throw pluginReject('TOO_LARGE', 'File is too large to process on this device');
    if (!options.overwrite && to.has(options.target.path)) throw pluginReject('ALREADY_EXISTS', 'Target file already exists');
    let out: Uint8Array;
    if (method === 'encryptFile') {
      out = new Uint8Array(await encryptBuffer(src, options.password));
    } else {
      if (src.byteLength < 44) throw pluginReject('BAD_FORMAT', 'Too short');
      try {
        out = new Uint8Array(await decryptBuffer(src, options.password));
      } catch {
        throw pluginReject('DECRYPT_FAILED', 'Could not decrypt');
      }
    }
    fake.beforeWrite?.(options.target);
    // 同 Kotlin 的 writeAtomically：寫好暫存檔後再看一次目的地
    if (!options.overwrite && to.has(options.target.path)) throw pluginReject('ALREADY_EXISTS', 'Target file already exists');
    to.set(options.target.path, out);
    return { bytes: out.byteLength, timings: { kdfMs: 0, cipherMs: 0, readMs: 0, writeMs: 0, totalMs: 0 } };
  };
  const fake: FakeGalleryCrypto = {
    calls,
    maxBytes: 48 * 1024 * 1024,
    beforeWrite: null,
    encryptFile: (options) => op('encryptFile', options),
    decryptFile: (options) => op('decryptFile', options),
  };
  return fake;
}

// ── WebDav 的檔案操作 ─────────────────────────────────────────────────────────

export type FakePhoneWebDav = Pick<WebDavPlugin, 'stat' | 'putFromFile' | 'getToFile'> & {
  calls: FakeCall[];
  inner: FakeWebDavPlugin;
  /** 下一次呼叫這個方法時改成 reject 這個代號（只一次） */
  failNext: Map<'stat' | 'putFromFile' | 'getToFile', string>;
  /** 測試用：getToFile 收完、寫進資料夾之前叫一次 */
  beforeGetWrite: (() => void) | null;
};

export function createFakePhoneWebDav(files: FakePhoneFiles, inner: FakeWebDavPlugin = createFakeWebDavPlugin()): FakePhoneWebDav {
  const calls: FakeCall[] = [];
  const injected = (method: 'stat' | 'putFromFile' | 'getToFile') => {
    const code = fake.failNext.get(method);
    if (code) {
      fake.failNext.delete(method);
      throw pluginReject(code, `Injected ${code}`);
    }
  };
  const fake: FakePhoneWebDav = {
    calls,
    inner,
    failNext: new Map(),
    beforeGetWrite: null,
    async stat(options) {
      calls.push({ method: 'stat', options: strip(options) });
      injected('stat');
      return inner.stat(options);
    },
    async putFromFile(options) {
      calls.push({ method: 'putFromFile', options: strip(options) });
      injected('putFromFile');
      const local = mapOf(files, options as WebDavLocalFile).get(options.path);
      if (!local) throw pluginReject('FILE_ERROR', `Local file not found: ${options.path}`);
      const { path: _p, directory: _d, ...request } = options;
      return inner.putText({ ...request, data: Buffer.from(local).toString('base64'), encoding: 'base64' });
    },
    async getToFile(options) {
      calls.push({ method: 'getToFile', options: strip(options) });
      injected('getToFile');
      const target = mapOf(files, options as WebDavLocalFile);
      const { path, directory: _d, ...request } = options;
      const got = await inner.getText({ ...request, encoding: 'base64', maxBytes: 32 * 1024 * 1024 });
      const bytes = new Uint8Array(Buffer.from(got.data, 'base64'));
      fake.beforeGetWrite?.();
      // 同 Kotlin：完整收到才放到正式檔名（失敗時不留東西）
      target.set(path, bytes);
      return { status: got.status, serverDate: got.serverDate, serverTime: got.serverTime, bytes: bytes.byteLength, etag: got.etag, lastModified: got.lastModified };
    },
  };
  return fake;
}

/** 一台假手機：資料夾 + 三個外掛 */
export function createFakePhone(inner?: FakeWebDavPlugin) {
  const files = createFakePhoneFiles();
  return {
    files,
    gallery: createFakeLifeSyncGallery(files),
    crypto: createFakeGalleryCrypto(files),
    webdav: createFakePhoneWebDav(files, inner),
  };
}

// ── LifeSyncBackup ───────────────────────────────────────────────────────────

type BackupMethod = 'exportZip' | 'openZip' | 'restoreGallery';

export type FakeLifeSyncBackup = LifeSyncBackupPlugin & {
  calls: FakeCall[];
  /** 每個方法的劇本：成功的回傳值，或 reject 用的 Error */
  script: {
    exportZip: BackupZipExportResult | Error;
    openZip: BackupZipOpenResult | Error;
    restoreGallery: BackupZipRestoreResult | Error;
  };
  /** 呼叫期間送出的進度事件 */
  progress: Partial<Record<BackupMethod, FullBackupProgress[]>>;
  /** 現在還在聽進度的監聽者數量 */
  listenerCount: () => number;
  discarded: string[];
};

export function createFakeLifeSyncBackup(): FakeLifeSyncBackup {
  const calls: FakeCall[] = [];
  const listeners = new Set<(p: FullBackupProgress) => void>();
  const play = async <M extends BackupMethod>(method: M, options: unknown): Promise<FakeLifeSyncBackup['script'][M]> => {
    calls.push({ method, options: strip(options) });
    for (const p of fake.progress[method] ?? []) for (const l of [...listeners]) l(p);
    const r = fake.script[method];
    if (r instanceof Error) throw r;
    return r;
  };
  const fake: FakeLifeSyncBackup = {
    calls,
    script: {
      exportZip: { fileName: 'LifeSync_Backup_20261125_093000.zip', imageCount: 2, totalBytes: 1234, missingReferencedImages: 0, skippedImages: 0 },
      openZip: pluginReject('CANCELLED', 'Cancelled'),
      restoreGallery: { added: 0, skippedSame: 0, conflicts: [], failed: 0 },
    },
    progress: {},
    listenerCount: () => listeners.size,
    discarded: [],
    exportZip: (options) => play('exportZip', { ...options, dataJson: `<${options.dataJson.length} chars>` }) as Promise<BackupZipExportResult>,
    openZip: () => play('openZip', {}) as Promise<BackupZipOpenResult>,
    restoreGallery: (options) => play('restoreGallery', options) as Promise<BackupZipRestoreResult>,
    async discard(options) {
      calls.push({ method: 'discard', options: strip(options) });
      fake.discarded.push(options.token);
    },
    async cancel() {
      calls.push({ method: 'cancel', options: {} });
      return { cancelled: true };
    },
    async addListener(_event, listener) {
      listeners.add(listener);
      return { remove: async () => void listeners.delete(listener) };
    },
  };
  return fake;
}
