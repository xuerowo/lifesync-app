// 把舊的雲端圖庫（根目錄的 /gallery/，舊的「上傳圖庫」放的）複製到新同步的 /LifeSync/gallery/
// （手機版第 5 階段，第 5 階段計畫 D19）。第 5 階段只做好、測好，只能從沙盒的除錯掛鉤呼叫；第 6 階段才接到畫面。
//
// 規則：
// - 根目錄的 /gallery/ 只讀：只用列清單（PROPFIND）、下載（GET）、當 COPY 的來源，絕不寫、不搬、不刪。
//   這些動作經過 transport 的 legacyGallery（只有電腦版有，WP1 做在 src/shared/syncDav.ts 的 normalizeLegacyGalleryPath 檢查後面）。
// - 先確認主密碼：下載根目錄最小的 .e2ee，用 src/utils/crypto.ts 解開；解不開就回 passwordMismatch，什麼都不複製
//   （新、舊圖庫要用同一個主密碼，不然手機解不開）。
// - 每張雲端還沒有的（雲端檔名照 D5 跳脫）：伺服器 COPY（Overwrite: F；412 = 已經有了）。
//   伺服器不支援 COPY（UNSUPPORTED_METHOD）→ 下載密文 → PUT 暫存檔 → MOVE（Overwrite: F）；
//   也不支援 MOVE → 正式檔不存在（NOT_FOUND）才直接 PUT。
// - 做完再列一次清單，比對大小。再跑一次不會多複製（已經有的都略過）；可以中途取消；會回報進度。
//
// 另外 probeGallery(transport)（第 6 階段用）：用 *.probe.tmp 試伺服器會不會照 Overwrite: F 拒絕蓋掉、PROPFIND 有沒有給大小。

import { galleryCloudName, isSafeGalleryName } from '../shared/galleryNames.ts';
import { GALLERY_DIR, GALLERY_ENCRYPTED_EXT, LIFESYNC_DIR, galleryFilePath, galleryTempPath } from '../sync/cloudLayout.ts';
import { isDeviceId } from '../sync/model.ts';
import { decryptData } from '../utils/crypto.ts';
import { SyncTransportError } from './syncTransport.ts';
import type { SyncTransport } from './syncTransport.ts';

// ── transport 要多提供的舊圖庫動作（WP1 做；這裡只認這個介面）──────────────────────

/** 舊圖庫 /gallery/ 裡的一個項目 */
export interface LegacyGalleryEntry {
  /** 檔名（已解碼），例如 'cat.jpg.e2ee' */
  name: string;
  isDir: boolean;
  size: number | null;
  lastModified: number | null;
}

/**
 * 根目錄 /gallery/ 的唯讀動作（只有電腦版的 transport 有）。失敗時和其他動作一樣丟 SyncTransportError。
 * name 一律是 /gallery/ 底下的一個檔名（list 回來的 name 原樣，例如 'cat.jpg.e2ee'）。
 */
export interface LegacyGalleryOps {
  /** PROPFIND /gallery/（Depth 1，不含資料夾本身）；資料夾不存在時 NOT_FOUND */
  list(): Promise<{ items: LegacyGalleryEntry[] }>;
  /** GET /gallery/<name>；超過 maxBytes 時 TOO_LARGE */
  get(name: string, options?: { maxBytes?: number }): Promise<{ data: Uint8Array; size: number }>;
  /**
   * 伺服器端 COPY /gallery/<name> → /LifeSync/gallery/<destCloudName>.e2ee，一律 Overwrite: F。
   * destCloudName 是雲端檔名（galleryCloudName 的結果，不含 .e2ee）。目的地已存在 PRECONDITION_FAILED，不支援 UNSUPPORTED_METHOD
   */
  copyTo(name: string, destCloudName: string): Promise<unknown>;
}

/** 有（或沒有）舊圖庫動作的 transport */
export type LegacyCapableTransport = SyncTransport & { legacyGallery?: LegacyGalleryOps };

// ── copyLegacyGallery ────────────────────────────────────────────────────────

/** 下載密文（備援做法）的上限：圖片最大 256 MB 再多留一點 */
export const LEGACY_MAX_GET_BYTES = 300 * 1024 * 1024;
/** 確認主密碼最多試幾個檔（最小的那個壞了時再試下一個） */
const PASSWORD_CHECK_CANDIDATES = 3;

export interface LegacyCopyProgress {
  phase: 'checking' | 'copying' | 'verifying';
  /** 已經處理幾張 */
  done: number;
  total: number;
  /** 正在處理的圖庫檔名 */
  current: string | null;
}

export interface LegacyCopyOptions {
  transport: LegacyCapableTransport;
  masterPassword: string;
  /** 這台的裝置代號（備援做法的暫存檔名用） */
  deviceId: string;
  onProgress?: (p: LegacyCopyProgress) => void;
  /** 取消（AbortSignal 也可以）：處理完手上那張就停 */
  signal?: { readonly aborted: boolean };
}

export interface LegacyCopyResult {
  /**
   * done 做完了（看 failed、sizeMismatch）；nothingToCopy 舊圖庫是空的或不存在；passwordMismatch 主密碼解不開舊圖庫，什麼都沒複製；
   * cancelled 中途取消（已經複製的留著，再跑一次會接著做）；unsupported 這個 transport 沒有舊圖庫動作（手機）；failed 連不上等
   */
  status: 'done' | 'nothingToCopy' | 'passwordMismatch' | 'cancelled' | 'unsupported' | 'failed';
  /** 舊圖庫裡名稱安全的 .e2ee 張數 */
  total: number;
  copied: number;
  /** 新圖庫已經有、不必複製的 */
  already: number;
  failed: number;
  /** 舊圖庫裡名稱不安全、略過的 */
  skippedUnsafe: number;
  /** 做完比對大小，新舊不一樣的（圖庫檔名） */
  sizeMismatch: string[];
  /** 用了哪種做法（還沒複製任何一張時 null） */
  method: 'copy' | 'fallback' | null;
  errors: { name: string; code: string; message: string }[];
}

const codeOf = (e: unknown): string | null => (e instanceof SyncTransportError ? e.code : null);
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function mkcolOk(transport: SyncTransport, path: string): Promise<void> {
  try {
    await transport.mkcol(path);
  } catch (e) {
    if (codeOf(e) !== 'ALREADY_EXISTS') throw e;
  }
}

/** /LifeSync/gallery/ 不存在時建起來（上一層也不存在時先建上一層） */
async function ensureGalleryDir(transport: SyncTransport): Promise<void> {
  try {
    await mkcolOk(transport, GALLERY_DIR);
  } catch (e) {
    if (codeOf(e) !== 'CONFLICT') throw e;
    await mkcolOk(transport, LIFESYNC_DIR);
    await mkcolOk(transport, GALLERY_DIR);
  }
}

/** 列 /LifeSync/gallery/ 的正式檔：雲端檔名（不含 .e2ee）→ 大小；資料夾不存在時 null */
async function listNewGallery(transport: SyncTransport): Promise<Map<string, number | null> | null> {
  let items;
  try {
    items = (await transport.list(GALLERY_DIR)).items;
  } catch (e) {
    if (codeOf(e) === 'NOT_FOUND') return null;
    throw e;
  }
  const finals = new Map<string, number | null>();
  for (const item of items) {
    if (!item.isDir && item.name.endsWith(GALLERY_ENCRYPTED_EXT)) finals.set(item.name.slice(0, -GALLERY_ENCRYPTED_EXT.length), item.size);
  }
  return finals;
}

const existsSize = async (transport: SyncTransport, path: string): Promise<number | null | undefined> => {
  try {
    return (await transport.stat(path)).item.size;
  } catch (e) {
    if (codeOf(e) === 'NOT_FOUND') return undefined;
    throw e;
  }
};

interface LegacyFile {
  /** 舊圖庫的檔名（含 .e2ee） */
  remoteName: string;
  /** 圖庫檔名 */
  name: string;
  cloudName: string;
  size: number | null;
}

/** 把舊的雲端圖庫複製到新同步的圖庫（見檔案開頭） */
export async function copyLegacyGallery(options: LegacyCopyOptions): Promise<LegacyCopyResult> {
  const { transport, masterPassword, deviceId, onProgress, signal } = options;
  const result: LegacyCopyResult = {
    status: 'done',
    total: 0,
    copied: 0,
    already: 0,
    failed: 0,
    skippedUnsafe: 0,
    sizeMismatch: [],
    method: null,
    errors: [],
  };
  const legacy = transport.legacyGallery;
  if (!legacy) return { ...result, status: 'unsupported' };
  if (!isDeviceId(deviceId)) throw new RangeError(`裝置代號不合規則：${deviceId}`);
  const fail = (e: unknown): LegacyCopyResult => ({ ...result, status: 'failed', errors: [...result.errors, { name: '', code: codeOf(e) ?? 'UNKNOWN', message: messageOf(e) }] });

  // 1. 兩邊的清單
  let rootItems: LegacyGalleryEntry[];
  let dest: Map<string, number | null> | null;
  try {
    try {
      rootItems = (await legacy.list()).items;
    } catch (e) {
      if (codeOf(e) !== 'NOT_FOUND') throw e;
      rootItems = [];
    }
    dest = await listNewGallery(transport);
  } catch (e) {
    return fail(e);
  }
  const files: LegacyFile[] = [];
  for (const item of rootItems) {
    if (item.isDir || !item.name.endsWith(GALLERY_ENCRYPTED_EXT)) continue;
    const name = item.name.slice(0, -GALLERY_ENCRYPTED_EXT.length);
    if (!isSafeGalleryName(name)) {
      result.skippedUnsafe += 1;
      continue;
    }
    files.push({ remoteName: item.name, name, cloudName: galleryCloudName(name), size: item.size });
  }
  result.total = files.length;
  if (files.length === 0) return { ...result, status: 'nothingToCopy' };

  // 2. 主密碼對不對（最小的檔先試；那個壞了再試下一個，全部解不開才算密碼不對）
  onProgress?.({ phase: 'checking', done: 0, total: files.length, current: null });
  const candidates = [...files]
    .filter((f) => f.size === null || f.size >= 44)
    .sort((a, b) => (a.size ?? Number.MAX_SAFE_INTEGER) - (b.size ?? Number.MAX_SAFE_INTEGER))
    .slice(0, PASSWORD_CHECK_CANDIDATES);
  let passwordOk = false;
  for (const f of candidates) {
    let data: Uint8Array;
    try {
      data = (await legacy.get(f.remoteName, { maxBytes: LEGACY_MAX_GET_BYTES })).data;
    } catch (e) {
      return fail(e);
    }
    try {
      await decryptData(data, masterPassword);
      passwordOk = true;
      break;
    } catch {
      // 這個解不開：試下一個
    }
  }
  if (!passwordOk) return { ...result, status: 'passwordMismatch' };

  // 3. 一張張複製
  let copyUnsupported = false;
  let moveUnsupported = false;
  let dirReady = dest !== null;
  const ensureDir = async () => {
    if (dirReady) return;
    await ensureGalleryDir(transport);
    dirReady = true;
  };

  /** 備援：下載密文 → PUT 暫存檔 → MOVE（不支援時正式檔不存在才直接 PUT）；回傳 true＝複製了，false＝已經有了 */
  const fallbackCopy = async (f: LegacyFile): Promise<boolean> => {
    const final = galleryFilePath(f.cloudName);
    const { data } = await legacy.get(f.remoteName, { maxBytes: LEGACY_MAX_GET_BYTES });
    if (moveUnsupported) {
      if ((await existsSize(transport, final)) !== undefined) return false;
      await transport.put(final, data);
      return true;
    }
    const temp = galleryTempPath(f.cloudName, deviceId);
    const dropTemp = async () => {
      try {
        await transport.delete(temp);
      } catch (e) {
        if (codeOf(e) !== 'NOT_FOUND') throw e;
      }
    };
    await transport.put(temp, data);
    // 伺服器可能不理 Overwrite: F：MOVE 前一定先看正式檔在不在
    if ((await existsSize(transport, final)) !== undefined) {
      await dropTemp();
      return false;
    }
    try {
      await transport.move(temp, final, { overwrite: false });
      return true;
    } catch (e) {
      const code = codeOf(e);
      if (code === 'PRECONDITION_FAILED') {
        await dropTemp();
        return false;
      }
      if (code !== 'UNSUPPORTED_METHOD') throw e;
      moveUnsupported = true;
      await dropTemp();
      if ((await existsSize(transport, final)) !== undefined) return false;
      await transport.put(final, data);
      return true;
    }
  };

  let done = 0;
  const copiedNames = new Set<string>();
  for (const f of files) {
    if (signal?.aborted) return { ...result, status: 'cancelled' };
    onProgress?.({ phase: 'copying', done, total: files.length, current: f.name });
    if (dest?.has(f.cloudName)) {
      result.already += 1;
    } else {
      try {
        await ensureDir();
        let copied: boolean;
        if (!copyUnsupported) {
          try {
            await legacy.copyTo(f.remoteName, f.cloudName);
            copied = true;
            result.method ??= 'copy';
          } catch (e) {
            const code = codeOf(e);
            if (code === 'PRECONDITION_FAILED') copied = false;
            else if (code === 'UNSUPPORTED_METHOD') {
              copyUnsupported = true;
              copied = await fallbackCopy(f);
              if (copied) result.method = 'fallback';
            } else throw e;
          }
        } else {
          copied = await fallbackCopy(f);
          if (copied) result.method = 'fallback';
        }
        if (copied) {
          result.copied += 1;
          copiedNames.add(f.name);
        } else result.already += 1;
      } catch (e) {
        result.failed += 1;
        result.errors.push({ name: f.name, code: codeOf(e) ?? 'UNKNOWN', message: messageOf(e) });
        // 連不上了：後面的也不會成功，先停（再跑一次會接著做）
        const code = codeOf(e);
        if (code === 'NETWORK' || code === 'TIMEOUT' || code === 'AUTH_FAILED') return { ...result, status: 'failed' };
      }
    }
    done += 1;
  }

  // 4. 再列一次，比對大小（加密的內容原樣搬過去，大小要一模一樣）
  onProgress?.({ phase: 'verifying', done, total: files.length, current: null });
  let after: Map<string, number | null> | null;
  try {
    after = await listNewGallery(transport);
  } catch (e) {
    return fail(e);
  }
  for (const f of files) {
    const size = after?.get(f.cloudName);
    if (size === undefined) {
      if (copiedNames.has(f.name)) result.sizeMismatch.push(f.name);
      continue;
    }
    if (size !== null && f.size !== null && size !== f.size) result.sizeMismatch.push(f.name);
  }
  return result;
}

// ── probeGallery ─────────────────────────────────────────────────────────────

/** keepsExisting：照 Overwrite: F 回 412、沒蓋掉；overwrote：蓋掉了（伺服器不理 Overwrite: F）；unsupported：不支援；error：其他錯誤 */
export type GalleryProbeVerdict = 'keepsExisting' | 'overwrote' | 'unsupported' | 'error';

export interface GalleryProbeResult {
  /** 圖庫同步可以放心用這個伺服器（有給大小，而且 MOVE、COPY 不會蓋掉已有的檔） */
  ok: boolean;
  /** PROPFIND 有給 getcontentlength（而且是對的） */
  reportsSize: boolean;
  move: GalleryProbeVerdict;
  copy: GalleryProbeVerdict;
  problems: string[];
}

const randomTag = (): string => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * 試試伺服器（第 6 階段接上 Koofr 前用）：在 /LifeSync/gallery/ 放兩個 *.probe.tmp，
 * 用 Overwrite: F 把 A MOVE／COPY 到 B，要回 412 而且 B 沒變；PROPFIND 要給對的大小。做完刪掉兩個探測檔。
 * @param options.tag 探測檔名的前綴（預設隨機 12 碼）
 */
export async function probeGallery(transport: SyncTransport, options: { tag?: string } = {}): Promise<GalleryProbeResult> {
  const tag = options.tag ?? randomTag();
  if (!/^[0-9a-z-]{1,40}$/.test(tag)) throw new RangeError(`探測檔名前綴不合規則：${tag}`);
  const a = `${GALLERY_DIR}${tag}-a.probe.tmp`;
  const b = `${GALLERY_DIR}${tag}-b.probe.tmp`;
  const bytesA = new TextEncoder().encode(`LifeSync gallery probe A ${tag}`);
  const bytesB = new TextEncoder().encode(`LifeSync gallery probe B ${tag} (should stay)`);
  const result: GalleryProbeResult = { ok: false, reportsSize: false, move: 'error', copy: 'error', problems: [] };

  const tryNoOverwrite = async (op: 'move' | 'copy'): Promise<GalleryProbeVerdict> => {
    await transport.put(a, bytesA);
    await transport.put(b, bytesB);
    try {
      await transport[op](a, b, { overwrite: false });
    } catch (e) {
      const code = codeOf(e);
      if (code === 'UNSUPPORTED_METHOD') return 'unsupported';
      if (code !== 'PRECONDITION_FAILED') {
        result.problems.push(`${op.toUpperCase()}：${code ?? 'UNKNOWN'} ${messageOf(e)}`);
        return 'error';
      }
    }
    const now = (await transport.get(b)).data;
    if (!sameBytes(now, bytesB)) {
      result.problems.push(`${op.toUpperCase()} 用 Overwrite: F 還是蓋掉了已有的檔`);
      return 'overwrote';
    }
    return 'keepsExisting';
  };

  try {
    await ensureGalleryDir(transport);
    await transport.put(a, bytesA);
    const size = (await transport.stat(a)).item.size;
    result.reportsSize = size === bytesA.length;
    if (!result.reportsSize) result.problems.push(`PROPFIND 的大小不對（${size ?? '沒給'}，應該是 ${bytesA.length}）`);
    result.move = await tryNoOverwrite('move');
    result.copy = await tryNoOverwrite('copy');
  } catch (e) {
    result.problems.push(`${codeOf(e) ?? 'UNKNOWN'} ${messageOf(e)}`);
  } finally {
    for (const p of [a, b]) {
      try {
        await transport.delete(p);
      } catch (e) {
        if (codeOf(e) !== 'NOT_FOUND') result.problems.push(`刪不掉探測檔 ${p}：${messageOf(e)}`);
      }
    }
  }
  const safe = (v: GalleryProbeVerdict) => v === 'keepsExisting' || v === 'unsupported';
  result.ok = result.reportsSize && safe(result.move) && safe(result.copy) && result.problems.length === 0;
  return result;
}
