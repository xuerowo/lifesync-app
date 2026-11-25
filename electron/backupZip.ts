// 完整備份 zip（電腦版，手機版第 5 階段 WP3，第 5 階段計畫 D15～D17）：匯出、讀出資料、解出圖庫。
// zip 本身的讀寫在 electron/zipArchive.ts；要放什麼、怎麼認項目的規則在 src/shared/backupZip.ts（手機的 Kotlin 照同一份規則）。
// 還沒接到主程序（WP8 才接，而且只在新同步打開時用）；這裡的函式不碰 Electron，可以直接用暫存資料夾測試。
//
// 匯出：manifest.json、lifesync-data.json（和資料夾備份逐字相同）、圖庫裡每一張圖片 gallery/<檔名>。
//   名稱不安全或超過 256 MB 的圖片放不進去（讀的那邊會拒絕），列在 skipped 裡。
//   資料用到、但圖庫裡沒有的圖片張數記在 manifest 的 missingReferencedImages。
// 讀：先只讀 manifest 和資料並檢查（readBackupZip，什麼都不改），用戶確認、整份還原開始之後才解圖庫（extractBackupGallery）。
// 解圖庫預設不覆蓋（新同步打開時一律這樣，D17）：本機已經有同名的，內容一樣就略過，不一樣就保留本機的、記成衝突。

import fs from 'fs/promises';
import type { Stats } from 'fs';
import { constants as fsConstants } from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  DATA_ENTRY,
  MANIFEST_ENTRY,
  MAX_DATA_BYTES,
  MAX_IMAGE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_ZIP_BYTES,
  backupDataJson,
  classifyEntryName,
  createManifest,
  detectBackupLayout,
  galleryEntryName,
  parseManifest,
} from '../src/shared/backupZip.ts';
import type { BackupCreatedBy, BackupManifest, BackupManifestImage } from '../src/shared/backupZip.ts';
import { isSafeGalleryName, referencedGalleryNames } from '../src/shared/galleryNames.ts';
import { isImportableData } from '../src/shared/cloudSecrets.ts';
import { describeFileError } from '../src/shared/errorMessages.ts';
import type { BackupReadProblems, FullBackupErrorCode, FullBackupProgress } from '../src/platform/fullBackupTypes.ts';
import type { GalleryError } from '../src/types/electronApi.ts';
import { DOWNLOAD_TMP_EXT, pushError, resolveInsideDir, sha256File } from './galleryFiles.ts';
import { ZipError, digestFile, openZip, writeAll, writeZip } from './zipArchive.ts';
import type { ZipEntry, ZipErrorCode, ZipReader, ZipWriteEntry } from './zipArchive.ts';
import { nodeError } from './nodeError.ts';

// ── 錯誤 ───────────────────────────────────────────────────────────────────

/**
 * 完整備份 zip 的錯誤。code 是給畫面用的大分類（FullBackupErrorCode），
 * detail 是比較細的原因（zipArchive 的 ZipErrorCode、manifest 的錯誤代號，或 'DATA_MISMATCH' 之類），方便查問題。
 */
export class BackupZipError extends Error {
  readonly code: FullBackupErrorCode;
  readonly detail: string;
  constructor(code: FullBackupErrorCode, message: string, detail: string = code) {
    super(message);
    this.name = 'BackupZipError';
    this.code = code;
    this.detail = detail;
  }
}

const ZIP_CODE_MAP: Record<ZipErrorCode, FullBackupErrorCode> = {
  TOO_MANY_ENTRIES: 'TOO_LARGE',
  TOO_LARGE: 'TOO_LARGE',
  BAD_NAME: 'UNKNOWN',
  CHANGED: 'FILE_ERROR',
  CANCELLED: 'CANCELLED',
  NOT_ZIP: 'NOT_BACKUP',
  TRUNCATED: 'CORRUPT',
  CORRUPT: 'CORRUPT',
  ZIP64: 'TOO_LARGE',
  MULTI_DISK: 'CORRUPT',
  ENCRYPTED: 'CORRUPT',
  UNSUPPORTED_METHOD: 'CORRUPT',
  BAD_NAME_ENCODING: 'NOT_UTF8',
  ENTRY_TOO_LARGE: 'TOO_LARGE',
  SIZE_MISMATCH: 'CORRUPT',
  CRC_MISMATCH: 'CORRUPT',
};

/** 把任何錯誤換成 BackupZipError */
function toBackupZipError(error: unknown, action: 'export-backup' | 'restore-backup'): BackupZipError {
  if (error instanceof BackupZipError) return error;
  if (error instanceof ZipError) return new BackupZipError(ZIP_CODE_MAP[error.code], error.message, error.code);
  const code = nodeError(error)?.code;
  if (code === 'ENOSPC') return new BackupZipError('NO_SPACE', '磁碟空間不夠', code);
  return new BackupZipError('FILE_ERROR', describeFileError(error, { action }), code ?? 'FILE_ERROR');
}

/** 不是 LifeSync 備份時的說明（資料夾備份用的 NOT_LIFESYNC_BACKUP_MESSAGE 講的是資料夾，這裡是 zip） */
export const NOT_BACKUP_ZIP_MESSAGE = '這個 zip 不是 LifeSync 的完整備份（裡面找不到 LifeSync 的資料），可能選錯了檔案。';

const isCancel = (error: unknown) => error instanceof ZipError && error.code === 'CANCELLED';
const sha256 = (data: Uint8Array) => crypto.createHash('sha256').update(data).digest('hex');

// ── 進度 ───────────────────────────────────────────────────────────────────

/** 至少多這麼多位元組才再報一次進度（避免一張大圖報幾百次） */
const PROGRESS_STEP_BYTES = 1024 * 1024;

function progressReporter(
  phase: FullBackupProgress['phase'],
  total: number,
  bytesTotal: number,
  onProgress: ((p: FullBackupProgress) => void) | undefined,
) {
  const state: FullBackupProgress = { phase, done: 0, total, bytesDone: 0, bytesTotal };
  let lastReported = -1;
  const report = (force: boolean) => {
    if (!onProgress) return;
    if (!force && state.bytesDone - lastReported < PROGRESS_STEP_BYTES) return;
    lastReported = state.bytesDone;
    onProgress({ ...state });
  };
  return {
    start: () => report(true),
    addBytes(n: number) {
      state.bytesDone = Math.min(state.bytesTotal, state.bytesDone + n);
      report(false);
    },
    doneOne() {
      state.done = Math.min(state.total, state.done + 1);
      report(true);
    },
    finish() {
      state.done = state.total;
      state.bytesDone = state.bytesTotal;
      report(true);
    },
  };
}

// ── 匯出 ───────────────────────────────────────────────────────────────────

export interface ExportBackupZipOptions {
  /** 目前的資料（還沒拿掉密碼；backupDataJson 會拿掉，和資料夾備份一樣） */
  data: unknown;
  /** 圖庫資料夾（不存在就當沒有圖片） */
  galleryDir: string;
  /** 存成的 zip（存檔對話框選的；先寫 targetPath + '.partial'） */
  targetPath: string;
  /**
   * 進度：phase 'export'；done/total 是寫好幾張圖片；
   * bytesTotal 是圖片合計大小的兩倍（先讀一遍算 SHA-256 和 CRC，再讀一遍寫進 zip），bytesDone 兩遍一起算。
   */
  onProgress?: (p: FullBackupProgress) => void;
  signal?: AbortSignal;
  /** 匯出時間（manifest 的 createdAt 和 zip 檔頭的時間；預設現在） */
  now?: Date;
  createdBy?: BackupCreatedBy;
}

export interface ExportBackupZipResult {
  path: string;
  fileName: string;
  /** zip 的大小 */
  bytes: number;
  imageCount: number;
  manifest: BackupManifest;
  /** 圖庫裡有、但放不進備份的檔案（名稱不安全、超過 256 MB） */
  skipped: GalleryError[];
}

/**
 * 匯出完整備份 zip。項目順序：manifest.json、lifesync-data.json、gallery/<檔名>（照檔名排序）。
 * 失敗丟 BackupZipError（取消是 CANCELLED）；不管成功失敗都不會留下 .partial。
 */
export async function exportBackupZip(options: ExportBackupZipOptions): Promise<ExportBackupZipResult> {
  const { data, galleryDir, targetPath, onProgress, signal, createdBy = 'desktop' } = options;
  const now = options.now ?? new Date();
  try {
    // 1. 資料
    const dataBytes = Buffer.from(backupDataJson(data), 'utf8');
    if (dataBytes.length > MAX_DATA_BYTES) {
      throw new BackupZipError('TOO_LARGE', `資料太大（${(dataBytes.length / 1024 ** 2).toFixed(1)} MB），完整備份最多 64 MB`, 'DATA_TOO_LARGE');
    }

    // 2. 圖庫裡的檔案（只要一般檔案；照檔名排序，兩次匯出的順序一樣）
    let names: string[] = [];
    try {
      const dirents = await fs.readdir(galleryDir, { withFileTypes: true });
      names = dirents.filter((d) => d.isFile()).map((d) => d.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch (error) {
      if (nodeError(error).code !== 'ENOENT') throw error;
    }
    const skipped: GalleryError[] = [];
    const candidates: Array<{ name: string; file: string; size: number }> = [];
    for (const name of names) {
      const file = isSafeGalleryName(name) ? resolveInsideDir(galleryDir, name) : null;
      if (!file) {
        skipped.push({ name, reason: '檔名不能放進備份' });
        continue;
      }
      const { size } = await fs.stat(file);
      if (size > MAX_IMAGE_BYTES) {
        skipped.push({ name, reason: '超過 256 MB，不能放進備份' });
        continue;
      }
      candidates.push({ name, file, size });
    }

    // 3. 事先算每張的 SHA-256 和 CRC（寫 manifest 和 zip 檔頭要用，所以不必用「資料描述」）
    const imageBytes = candidates.reduce((sum, c) => sum + c.size, 0);
    const progress = progressReporter('export', candidates.length, imageBytes * 2, onProgress);
    progress.start();
    const gallery: BackupManifestImage[] = [];
    const imageEntries: ZipWriteEntry[] = [];
    for (const c of candidates) {
      const digest = await digestFile(c.file, { signal, onBytes: (n) => progress.addBytes(n) });
      gallery.push({ name: c.name, bytes: digest.size, sha256: digest.sha256 });
      imageEntries.push({ name: galleryEntryName(c.name), file: c.file, size: digest.size, crc32: digest.crc32 });
    }

    // 4. manifest
    const included = new Set(gallery.map((g) => g.name));
    const manifest = createManifest({
      createdAt: now.toISOString(),
      createdBy,
      data: { bytes: dataBytes.length, sha256: sha256(dataBytes) },
      gallery,
      missingReferencedImages: referencedGalleryNames(data).filter((n) => !included.has(n)).length,
    });
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');

    // 5. 寫 zip
    const sizes = [manifestBytes.length, dataBytes.length, ...gallery.map((g) => g.bytes)];
    const written = new Array<number>(sizes.length).fill(0);
    const { bytes } = await writeZip(
      targetPath,
      [
        { name: MANIFEST_ENTRY, data: manifestBytes, method: 'deflate' },
        { name: DATA_ENTRY, data: dataBytes, method: 'deflate' },
        ...imageEntries,
      ],
      {
        date: now,
        signal,
        onProgress: ({ index, bytes: n }) => {
          if (index < 2) return; // manifest 和資料不算在圖片進度裡
          written[index] += n;
          progress.addBytes(n);
          if (written[index] === sizes[index]) progress.doneOne();
        },
      },
    );
    progress.finish();
    return { path: targetPath, fileName: path.basename(targetPath), bytes, imageCount: gallery.length, manifest, skipped };
  } catch (error) {
    throw toBackupZipError(error, 'export-backup');
  }
}

// ── 讀（共用）──────────────────────────────────────────────────────────────

interface PlannedImage {
  name: string;
  entry: ZipEntry;
  /** manifest 寫的 SHA-256；沒有 manifest 的舊資料夾備份是 null（只靠 zip 的 CRC） */
  sha256: string | null;
}

interface Inspection {
  manifest: BackupManifest | null;
  root: string;
  dataEntry: ZipEntry;
  images: PlannedImage[];
  /** 不認得、名稱不安全、或 manifest 裡沒列的項目 */
  ignored: number;
  /** 一定解不出來的圖片：manifest 列了但 zip 裡沒有、大小和 manifest 不符、超過 256 MB */
  bad: GalleryError[];
}

const layoutError = (code: 'NOT_BACKUP' | 'AMBIGUOUS' | 'NO_DATA') => {
  if (code === 'AMBIGUOUS') return new BackupZipError('NOT_BACKUP', 'zip 裡有好幾份 LifeSync 資料，不知道要還原哪一份；請只壓縮一份備份', code);
  if (code === 'NO_DATA') return new BackupZipError('CORRUPT', '備份裡找不到資料檔（lifesync-data.json），檔案不完整', code);
  return new BackupZipError('NOT_BACKUP', NOT_BACKUP_ZIP_MESSAGE, code);
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/** 看 zip 的內容：是哪一種備份、manifest 對不對、哪些圖片要解。只讀 manifest，不讀資料和圖片 */
async function inspectZip(reader: ZipReader, signal?: AbortSignal): Promise<Inspection> {
  const layout = detectBackupLayout(reader.entries.map((e) => e.name));
  if (!layout.ok) throw layoutError(layout.code);

  let manifest: BackupManifest | null = null;
  if (layout.hasManifest) {
    const entry = reader.entries.find((e) => e.name === MANIFEST_ENTRY) as ZipEntry;
    const buf = await reader.readBuffer(entry, { maxBytes: MAX_MANIFEST_BYTES, signal });
    let text: string;
    try {
      text = utf8Decoder.decode(buf);
    } catch {
      throw new BackupZipError('CORRUPT', 'manifest.json 不是正確的 JSON', 'NOT_JSON');
    }
    const parsed = parseManifest(text);
    if (!parsed.ok) {
      const code: FullBackupErrorCode = parsed.code === 'NOT_BACKUP' ? 'NOT_BACKUP' : parsed.code === 'TOO_NEW' ? 'TOO_NEW' : 'CORRUPT';
      throw new BackupZipError(code, parsed.message, parsed.code);
    }
    manifest = parsed.manifest;
  }
  const listed = new Map((manifest?.gallery ?? []).map((g) => [g.name, g]));

  let dataEntry: ZipEntry | null = null;
  const images: PlannedImage[] = [];
  const bad: GalleryError[] = [];
  const found = new Set<string>();
  let ignored = 0;
  for (const entry of reader.entries) {
    const kind = classifyEntryName(entry.name, layout.root);
    if (kind.kind === 'data') dataEntry = entry;
    else if (kind.kind === 'manifest' || kind.kind === 'directory') continue;
    else if (kind.kind === 'ignored') ignored++;
    else if (manifest) {
      const m = listed.get(kind.name);
      if (!m) {
        ignored++; // 有 manifest 時只解 manifest 列的（沒列的沒有 SHA-256 可以核對）
        continue;
      }
      found.add(kind.name);
      if (entry.size !== m.bytes) bad.push({ name: kind.name, reason: '大小和備份清單不符' });
      else images.push({ name: kind.name, entry, sha256: m.sha256 });
    } else if (entry.size > MAX_IMAGE_BYTES) {
      bad.push({ name: kind.name, reason: '超過 256 MB' });
    } else {
      images.push({ name: kind.name, entry, sha256: null });
    }
  }
  if (!dataEntry) throw layoutError('NO_DATA'); // detectBackupLayout 說有，這裡一定找得到；保險
  for (const g of manifest?.gallery ?? []) {
    if (!found.has(g.name)) bad.push({ name: g.name, reason: '備份清單有、zip 裡卻沒有這張' });
  }
  if (dataEntry.size > MAX_DATA_BYTES) {
    throw new BackupZipError('TOO_LARGE', '備份裡的資料超過 64 MB，LifeSync 不能還原', 'DATA_TOO_LARGE');
  }
  if (manifest && dataEntry.size !== manifest.data.bytes) {
    throw new BackupZipError('CORRUPT', '備份裡的資料和備份清單對不上（檔案壞了或被改過）', 'DATA_MISMATCH');
  }
  const totalDeclared = images.reduce((sum, i) => sum + i.entry.size, dataEntry.size);
  if (totalDeclared > MAX_ZIP_BYTES) {
    throw new BackupZipError('TOO_LARGE', '備份解開後超過 4 GB，LifeSync 不支援', 'TOTAL_TOO_LARGE');
  }
  return { manifest, root: layout.root, dataEntry, images, ignored, bad };
}

// ── 讀資料 ─────────────────────────────────────────────────────────────────

export interface ReadBackupZipResult {
  /** 沒有 manifest 的舊資料夾備份是 null */
  manifest: BackupManifest | null;
  /** 資料在 zip 裡的位置：'' 是最上層，'某資料夾/' 是往下一層（Windows 壓縮的舊資料夾備份） */
  root: string;
  /** lifesync-data.json 的原文 */
  dataJson: string;
  /** JSON.parse 過、確認是 LifeSync 資料的內容 */
  data: Record<string, unknown>;
  /** 之後 extractBackupGallery 會試著解的圖片 */
  images: Array<{ name: string; bytes: number }>;
  imageCount: number;
  /** images 合計幾個位元組 */
  totalBytes: number;
  problems: BackupReadProblems;
}

/**
 * 還原第一步：打開 zip、檢查 manifest、讀出資料並核對（有 manifest 時大小和 SHA-256 都要相符）。什麼都不改。
 * 不合格丟 BackupZipError：不是備份 NOT_BACKUP、版本太新 TOO_NEW、壞了或被改過 CORRUPT、太大 TOO_LARGE、檔名不是 UTF-8 NOT_UTF8。
 */
export async function readBackupZip(zipPath: string, { signal }: { signal?: AbortSignal } = {}): Promise<ReadBackupZipResult> {
  let reader: ZipReader | null = null;
  try {
    reader = await openZip(zipPath);
    const plan = await inspectZip(reader, signal);
    const buf = await reader.readBuffer(plan.dataEntry, { maxBytes: MAX_DATA_BYTES, signal });
    if (plan.manifest && sha256(buf) !== plan.manifest.data.sha256) {
      throw new BackupZipError('CORRUPT', '備份裡的資料和備份清單對不上（檔案壞了或被改過）', 'DATA_MISMATCH');
    }
    let dataJson: string;
    let data: unknown;
    try {
      dataJson = utf8Decoder.decode(buf);
      data = JSON.parse(dataJson);
    } catch {
      throw new BackupZipError('NOT_BACKUP', NOT_BACKUP_ZIP_MESSAGE, 'DATA_NOT_JSON');
    }
    if (!isImportableData(data)) throw new BackupZipError('NOT_BACKUP', NOT_BACKUP_ZIP_MESSAGE, 'NOT_LIFESYNC_DATA');
    const images = plan.images.map((i) => ({ name: i.name, bytes: i.entry.size }));
    return {
      manifest: plan.manifest,
      root: plan.root,
      dataJson,
      data,
      images,
      imageCount: images.length,
      totalBytes: images.reduce((sum, i) => sum + i.bytes, 0),
      problems: { ignoredEntries: plan.ignored, badImages: plan.bad.length },
    };
  } catch (error) {
    throw toBackupZipError(error, 'restore-backup');
  } finally {
    await reader?.close().catch(() => {});
  }
}

// ── 解圖庫 ─────────────────────────────────────────────────────────────────

export interface ExtractBackupGalleryOptions {
  /** 本機已經有同名但內容不同的圖片時要不要換掉；預設 false（新同步打開時一律 false，D17） */
  overwrite?: boolean;
  signal?: AbortSignal;
  /** 進度：phase 'restoreGallery'；done/total 是處理完幾張，bytes 是圖片大小 */
  onProgress?: (p: FullBackupProgress) => void;
}

export interface ExtractBackupGalleryResult {
  /** 新寫進圖庫的張數（overwrite 時也包括換掉的） */
  written: number;
  /** 本機已經有、內容相同，略過的張數 */
  skippedSame: number;
  /** 本機已經有同名、但內容不同的（保留本機的） */
  conflicts: string[];
  /** 讀不出來、SHA-256 不符、zip 裡沒有、太大，沒解出來的張數 */
  failed: number;
  /** zip 裡不認得或名稱不安全、略過的項目數 */
  ignored: number;
  /** 被取消（取消前做完的照樣留著） */
  aborted: boolean;
  /** 失敗的前幾筆原因（最多 20 筆） */
  errors: GalleryError[];
}

const statOrNull = async (p: string): Promise<Stats | null> => {
  try {
    return await fs.stat(p);
  } catch (error) {
    if (nodeError(error).code === 'ENOENT') return null;
    throw error;
  }
};

/** 把一張圖片解到圖庫資料夾裡的暫存檔（'.download.tmp' 結尾，清單和同步都不會把它當圖片），邊解邊算 SHA-256 */
async function extractToTemp(
  reader: ZipReader,
  image: PlannedImage,
  galleryDir: string,
  signal: AbortSignal | undefined,
  onBytes: (n: number) => void,
): Promise<{ tmp: string; sha256: string }> {
  const tmp = path.join(galleryDir, `.zip-restore-${crypto.randomBytes(8).toString('hex')}${DOWNLOAD_TMP_EXT}`);
  const handle = await fs.open(tmp, 'wx');
  const hash = crypto.createHash('sha256');
  let pos = 0;
  try {
    await reader.stream(
      image.entry,
      async (chunk) => {
        hash.update(chunk);
        await writeAll(handle, chunk, pos);
        pos += chunk.length;
        onBytes(chunk.length);
      },
      { maxBytes: MAX_IMAGE_BYTES, signal },
    );
    await handle.close();
    return { tmp, sha256: hash.digest('hex') };
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * 還原的圖庫部分：把 zip 裡的圖片解進 galleryDir（不存在會建立）。
 * - 名稱一律再用 isSafeGalleryName + resolveInsideDir 檢查，只會寫在 galleryDir 正下方。
 * - 先解到暫存檔、核對 CRC（和 manifest 的 SHA-256），再 copyFile(暫存, 正式, COPYFILE_EXCL)：絕不蓋掉已經有的檔案。
 * - 本機已經有同名的（overwrite false）：內容相同 → skippedSame；不同 → 保留本機的，名稱記進 conflicts。
 * - 一張壞了（CRC、SHA-256、大小不符）就丟掉那張、failed + 1，繼續下一張。
 * zip 整個打不開、或 manifest 不合格時丟 BackupZipError；磁碟滿了丟 NO_SPACE；取消回 aborted: true。
 */
export async function extractBackupGallery(
  zipPath: string,
  galleryDir: string,
  { overwrite = false, signal, onProgress }: ExtractBackupGalleryOptions = {},
): Promise<ExtractBackupGalleryResult> {
  const result: ExtractBackupGalleryResult = { written: 0, skippedSame: 0, conflicts: [], failed: 0, ignored: 0, aborted: false, errors: [] };
  let reader: ZipReader | null = null;
  try {
    reader = await openZip(zipPath);
    const plan = await inspectZip(reader, signal);
    result.ignored = plan.ignored;
    for (const b of plan.bad) {
      result.failed++;
      pushError(result.errors, b.name, b.reason);
    }
    await fs.mkdir(galleryDir, { recursive: true });

    const progress = progressReporter('restoreGallery', plan.images.length, plan.images.reduce((s, i) => s + i.entry.size, 0), onProgress);
    progress.start();
    for (const image of plan.images) {
      if (signal?.aborted) {
        result.aborted = true;
        break;
      }
      let counted = 0;
      const onBytes = (n: number) => {
        counted += n;
        progress.addBytes(n);
      };
      const conflict = () => result.conflicts.push(image.name);
      try {
        const finalPath = isSafeGalleryName(image.name) ? resolveInsideDir(galleryDir, image.name) : null;
        if (!finalPath) throw new Error('檔名不安全');
        const local = await statOrNull(finalPath);

        if (local && !overwrite) {
          // 本機已經有：只比對，不寫
          if (!local.isFile() || local.size !== image.entry.size) conflict();
          else if (image.sha256) {
            if ((await sha256File(finalPath)) === image.sha256) result.skippedSame++;
            else conflict();
          } else {
            // 沒有 manifest：要解出來才知道內容
            const t = await extractToTemp(reader, image, galleryDir, signal, onBytes);
            try {
              if ((await sha256File(finalPath)) === t.sha256) result.skippedSame++;
              else conflict();
            } finally {
              await fs.rm(t.tmp, { force: true });
            }
          }
        } else {
          const t = await extractToTemp(reader, image, galleryDir, signal, onBytes);
          try {
            if (image.sha256 && t.sha256 !== image.sha256) {
              result.failed++;
              pushError(result.errors, image.name, 'SHA-256 和備份清單不符（檔案壞了或被改過）');
            } else if (local && overwrite) {
              if (local.isFile() && local.size === image.entry.size && (await sha256File(finalPath)) === t.sha256) result.skippedSame++;
              else {
                await fs.copyFile(t.tmp, finalPath);
                result.written++;
              }
            } else {
              try {
                await fs.copyFile(t.tmp, finalPath, fsConstants.COPYFILE_EXCL);
                result.written++;
              } catch (error) {
                if (nodeError(error).code !== 'EEXIST') throw error;
                // 剛剛還沒有、現在有了（或 Windows 上大小寫不同的同名檔）：一樣不蓋掉
                if ((await sha256File(finalPath)) === t.sha256) result.skippedSame++;
                else conflict();
              }
            }
          } finally {
            await fs.rm(t.tmp, { force: true });
          }
        }
      } catch (error) {
        if (isCancel(error)) {
          result.aborted = true;
          break;
        }
        if (nodeError(error)?.code === 'ENOSPC') throw error;
        result.failed++;
        pushError(result.errors, image.name, nodeError(error)?.message || String(error));
      }
      progress.addBytes(image.entry.size - counted); // 沒解出來的（例如只比對）也算做完
      progress.doneOne();
    }
    if (!result.aborted) progress.finish();
    return result;
  } catch (error) {
    throw toBackupZipError(error, 'restore-backup');
  } finally {
    await reader?.close().catch(() => {});
  }
}
