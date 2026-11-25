// 完整備份 zip 的格式規則（手機版第 5 階段，第 5 階段計畫 D15）。
// 電腦（electron/zipArchive.ts、electron/backupZip.ts）和手機畫面共用；手機的 Kotlin（LifeSyncBackup）照同一份規則另外寫。
//
// zip 裡的東西，依這個順序：
//   manifest.json          這份備份的說明（BackupManifest）
//   lifesync-data.json     資料，內容和舊的資料夾備份一模一樣（backupDataJson）
//   gallery/<圖庫檔名>     圖庫裡「每一張」圖片（不只資料用到的）
// 圖片不壓縮（STORED），JSON 壓縮（DEFLATE）；檔名一律 UTF-8（旗標第 11 位元）；不用 zip64，超過 4 GB 不做。
// 不放進去的：這台的同步身分檔、密碼、_sync、backups/、本機存檔點、localStorage。備份**沒有加密**（和資料夾備份一樣）。
//
// 讀的時候只認 manifest.json、lifesync-data.json、gallery/<安全的檔名>，其他的略過並計數；
// 沒有 manifest.json 的 zip（Windows「傳送到壓縮資料夾」壓的舊資料夾備份）也接受：資料在最上層或往下一層的資料夾裡，
// 旁邊的 gallery/ 就是圖庫（detectBackupLayout）。

import { toOutgoingData } from './cloudSecrets.ts';
import { isSafeGalleryName } from './galleryNames.ts';

/** manifest.json 的 format */
export const BACKUP_FORMAT = 'lifesync-full-backup';
/** 這個版本寫的 manifest 版本；讀到比這個新的一律拒絕 */
export const BACKUP_VERSION = 1;

export const MANIFEST_ENTRY = 'manifest.json';
export const DATA_ENTRY = 'lifesync-data.json';
export const GALLERY_ENTRY_PREFIX = 'gallery/';

/** 資料（lifesync-data.json）解壓後最多幾個位元組 */
export const MAX_DATA_BYTES = 64 * 1024 * 1024;
/** 一張圖片最多幾個位元組 */
export const MAX_IMAGE_BYTES = 256 * 1024 * 1024;
/** manifest.json 最多幾個位元組（一萬張圖片的清單約 1.5 MB，留很多餘裕） */
export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
/** 不用 zip64 時，整個 zip 和每個項目的大小上限（4 GB − 1） */
export const MAX_ZIP_BYTES = 0xffffffff;
/** 不用 zip64 時，zip 最多幾個項目 */
export const MAX_ZIP_ENTRIES = 0xffff;

/** 這份備份是哪一邊匯出的 */
export type BackupCreatedBy = 'desktop' | 'phone';

/** manifest.json 裡一張圖片 */
export interface BackupManifestImage {
  /** 圖庫檔名（zip 裡是 gallery/<name>） */
  name: string;
  bytes: number;
  /** 內容的 SHA-256（64 碼小寫十六進位） */
  sha256: string;
}

/** manifest.json 的內容 */
export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  /** 匯出的時間（ISO 8601） */
  createdAt: string;
  createdBy: BackupCreatedBy;
  /** lifesync-data.json 的大小和 SHA-256（讀的時候一定要相符） */
  data: { bytes: number; sha256: string };
  /** 放進去的圖片（每張讀出來時再核對 SHA-256，不符就丟掉那張、算失敗） */
  gallery: BackupManifestImage[];
  /** 資料用到、但匯出時這台沒有的圖片有幾張（手機沒下載完就匯出時，D18） */
  missingReferencedImages: number;
}

/** 照固定的欄位順序組 manifest（兩邊寫出來的樣子一樣，方便比對） */
export function createManifest(input: Omit<BackupManifest, 'format' | 'version'>): BackupManifest {
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: input.createdAt,
    createdBy: input.createdBy,
    data: { bytes: input.data.bytes, sha256: input.data.sha256 },
    gallery: input.gallery.map((g) => ({ name: g.name, bytes: g.bytes, sha256: g.sha256 })),
    missingReferencedImages: input.missingReferencedImages,
  };
}

/** zip 裡 lifesync-data.json 的內容：和舊的資料夾備份（electron/main.ts 的 export-full-backup）逐字相同 */
export function backupDataJson(data: unknown): string {
  return JSON.stringify(toOutgoingData(data), null, 2);
}

/** parseManifest 失敗的原因 */
export type ManifestErrorCode =
  /** 不是 JSON */
  | 'NOT_JSON'
  /** format 不是 lifesync-full-backup（不是 LifeSync 的備份） */
  | 'NOT_BACKUP'
  /** 版本比這個程式新（要先更新 App） */
  | 'TOO_NEW'
  /** 欄位缺少或不對（檔案壞了或被改過） */
  | 'BAD_MANIFEST';

export type ParseManifestResult = { ok: true; manifest: BackupManifest } | { ok: false; code: ManifestErrorCode; message: string };

const SHA256_RE = /^[0-9a-f]{64}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isSize = (v: unknown, max: number): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= max;
const isSha = (v: unknown): v is string => typeof v === 'string' && SHA256_RE.test(v);

/**
 * 讀 manifest.json（文字或已經 JSON.parse 過的值）並檢查：
 * - format 一定要是 'lifesync-full-backup'（不是就 NOT_BACKUP）
 * - version 是比 1 大的整數就 TOO_NEW（先檢查這個，新版的其他欄位可能不一樣）；不是 1 也不是更大的整數算 BAD_MANIFEST
 * - createdAt 看得懂的時間、createdBy 'desktop' 或 'phone'
 * - data.bytes 0～64 MB、data.sha256 64 碼小寫十六進位
 * - gallery 每一筆：name 安全（isSafeGalleryName）、不重複，bytes 0～256 MB，sha256 同上
 * - missingReferencedImages 0 以上的整數
 * 多出來的欄位不管（同一版裡以後加的欄位不影響舊程式）。回傳的 manifest 只有上面這些欄位。
 */
export function parseManifest(input: unknown): ParseManifestResult {
  let value = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch {
      return { ok: false, code: 'NOT_JSON', message: 'manifest.json 不是正確的 JSON' };
    }
  }
  const bad = (why: string): ParseManifestResult => ({ ok: false, code: 'BAD_MANIFEST', message: `manifest.json 不正確：${why}` });
  if (!isRecord(value) || value.format !== BACKUP_FORMAT) {
    return { ok: false, code: 'NOT_BACKUP', message: '這不是 LifeSync 的完整備份' };
  }
  const { version } = value;
  if (Number.isSafeInteger(version) && (version as number) > BACKUP_VERSION) {
    return { ok: false, code: 'TOO_NEW', message: `這份備份是比較新的版本（第 ${String(version)} 版）做的，請先更新 LifeSync` };
  }
  if (version !== BACKUP_VERSION) return bad('version');
  if (typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) return bad('createdAt');
  if (value.createdBy !== 'desktop' && value.createdBy !== 'phone') return bad('createdBy');
  const data = value.data;
  if (!isRecord(data) || !isSize(data.bytes, MAX_DATA_BYTES) || !isSha(data.sha256)) return bad('data');
  if (!Array.isArray(value.gallery) || value.gallery.length > MAX_ZIP_ENTRIES) return bad('gallery');
  const seen = new Set<string>();
  const gallery: BackupManifestImage[] = [];
  for (const g of value.gallery as unknown[]) {
    if (!isRecord(g) || !isSafeGalleryName(g.name) || seen.has(g.name) || !isSize(g.bytes, MAX_IMAGE_BYTES) || !isSha(g.sha256)) {
      return bad('gallery');
    }
    seen.add(g.name);
    gallery.push({ name: g.name, bytes: g.bytes, sha256: g.sha256 });
  }
  if (!Number.isSafeInteger(value.missingReferencedImages) || (value.missingReferencedImages as number) < 0) {
    return bad('missingReferencedImages');
  }
  return {
    ok: true,
    manifest: createManifest({
      createdAt: value.createdAt,
      createdBy: value.createdBy,
      data: { bytes: data.bytes, sha256: data.sha256 },
      gallery,
      missingReferencedImages: value.missingReferencedImages as number,
    }),
  };
}

// ── zip 裡的項目名稱 ──────────────────────────────────────────────────────────

/** 圖庫檔名 → zip 裡的項目名稱 'gallery/<name>'；名稱不安全時丟 RangeError */
export function galleryEntryName(name: string): string {
  if (!isSafeGalleryName(name)) throw new RangeError(`不能當圖庫檔名：${name}`);
  return GALLERY_ENTRY_PREFIX + name;
}

/** zip 項目名稱能不能看（不能有 '\'、控制字元、'..' 或 '.' 段、空的段（資料夾結尾的 '/' 除外）、不能以 '/' 或磁碟機開頭） */
function isPlainEntryName(entry: string): boolean {
  if (entry === '' || entry.includes('\\') || entry.startsWith('/') || /^[A-Za-z]:/.test(entry)) return false;
  // eslint-disable-next-line no-control-regex -- 就是要擋控制字元
  if (/[\u0000-\u001f\u007f]/.test(entry)) return false;
  const segments = (entry.endsWith('/') ? entry.slice(0, -1) : entry).split('/');
  return segments.every((s) => s !== '' && s !== '.' && s !== '..');
}

/** classifyEntryName 的結果 */
export type BackupEntryKind =
  | { kind: 'manifest' }
  | { kind: 'data' }
  | { kind: 'gallery'; name: string }
  /** 資料夾項目（名稱以 '/' 結尾），不算略過 */
  | { kind: 'directory' }
  /** 不認得或不安全，略過並計數（problems.ignoredEntries） */
  | { kind: 'ignored' };

/**
 * zip 裡的一個項目是什麼。
 * @param root detectBackupLayout 找到的位置：'' 是最上層，'某資料夾/' 是往下一層（沒有 manifest 的舊資料夾備份）
 */
export function classifyEntryName(entry: string, root = ''): BackupEntryKind {
  if (!isPlainEntryName(entry)) return { kind: 'ignored' };
  if (entry.endsWith('/')) return { kind: 'directory' };
  if (!entry.startsWith(root)) return { kind: 'ignored' };
  const rest = entry.slice(root.length);
  if (rest === MANIFEST_ENTRY && root === '') return { kind: 'manifest' };
  if (rest === DATA_ENTRY) return { kind: 'data' };
  if (rest.startsWith(GALLERY_ENTRY_PREFIX)) {
    const name = rest.slice(GALLERY_ENTRY_PREFIX.length);
    if (isSafeGalleryName(name)) return { kind: 'gallery', name };
  }
  return { kind: 'ignored' };
}

/** detectBackupLayout 的結果 */
export type BackupLayout =
  /** 我們匯出的 zip：manifest.json 和 lifesync-data.json 在最上層 */
  | { ok: true; hasManifest: true; root: '' }
  /** 沒有 manifest 的舊資料夾備份：root 是 lifesync-data.json 所在的位置（'' 或 '某資料夾/'） */
  | { ok: true; hasManifest: false; root: string }
  /** NOT_BACKUP：找不到 lifesync-data.json；AMBIGUOUS：往下一層有好幾個；NO_DATA：有 manifest 但沒有資料 */
  | { ok: false; code: 'NOT_BACKUP' | 'AMBIGUOUS' | 'NO_DATA' };

/**
 * 看 zip 裡所有項目名稱，決定是哪一種備份、資料在哪。
 * - 最上層有 manifest.json：一定要有最上層的 lifesync-data.json（否則 NO_DATA）
 * - 沒有 manifest.json：最上層的 lifesync-data.json；沒有的話找剛好一個「某資料夾/lifesync-data.json」
 * 名稱不能看的項目（見 isPlainEntryName）不算數。
 */
export function detectBackupLayout(entries: readonly string[]): BackupLayout {
  const plain = entries.filter(isPlainEntryName);
  if (plain.includes(MANIFEST_ENTRY)) {
    return plain.includes(DATA_ENTRY) ? { ok: true, hasManifest: true, root: '' } : { ok: false, code: 'NO_DATA' };
  }
  if (plain.includes(DATA_ENTRY)) return { ok: true, hasManifest: false, root: '' };
  const roots = new Set<string>();
  for (const e of plain) {
    const parts = e.split('/');
    if (parts.length === 2 && parts[1] === DATA_ENTRY) roots.add(`${parts[0]}/`);
  }
  if (roots.size === 0) return { ok: false, code: 'NOT_BACKUP' };
  if (roots.size > 1) return { ok: false, code: 'AMBIGUOUS' };
  return { ok: true, hasManifest: false, root: [...roots][0] };
}

// ── 檔名 ───────────────────────────────────────────────────────────────────

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/**
 * 匯出的 zip 檔名：'LifeSync_Backup_YYYYMMDD_HHMMSS.zip'（這台的當地時間，和舊的資料夾備份名稱一樣的寫法）
 */
export function backupZipFileName(date: Date): string {
  if (!Number.isFinite(date.getTime())) throw new RangeError('時間不正確');
  return (
    `LifeSync_Backup_${pad(date.getFullYear(), 4)}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.zip`
  );
}
