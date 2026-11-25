// 清掉舊版雲端檔案（第 6 階段 S8）的格式。純規則（哪些檔可以刪、什麼時候可以刪）由 WP3 加在這個檔；
// 主程序那一側在 electron/legacyCleanupMain.ts。不 import 任何 Node 或瀏覽器專用的東西。
//
// 可以刪的只有三種「檔案」，永遠不刪資料夾（WebDAV 刪資料夾會連裡面全部刪掉）：
//   /lifesync_backup_e2ee.dat、/lifesync_backup_e2ee.prev-YYYYMMDD-HHMMSSZ.dat、/gallery/<名稱>.e2ee
// 順序：圖庫檔 → 舊版本 → 最後才刪 /lifesync_backup_e2ee.dat。

import { galleryCloudName } from './galleryNames.ts';
import { galleryCopyComplete } from './newSyncSetting.ts';
import type { ActivationRecord } from './newSyncSetting.ts';
import { LEGACY_GALLERY_DIR, normalizeLegacyGalleryPath } from './syncDav.ts';
import { GALLERY_ENCRYPTED_EXT, deviceFileName, galleryFilePath, parseSavepointFileName } from '../sync/cloudLayout.ts';
import { isSyncableGalleryName } from '../sync/galleryPlan.ts';
import { isDataSetId, isDeviceId } from '../sync/model.ts';

export const LEGACY_CLEANUP_IPC = {
  plan: 'legacy-cleanup-plan',
  execute: 'legacy-cleanup-execute',
} as const;

/** 啟用新同步後要等多久才能清（S8：硬性規定 7 天） */
export const LEGACY_CLEANUP_WAIT_MS = 7 * 24 * 60 * 60 * 1000;

/** 計畫用的權杖多久失效 */
export const LEGACY_CLEANUP_TOKEN_TTL_MS = 10 * 60 * 1000;

export type LegacyCleanupKind = 'gallery' | 'oldVersion' | 'mainBackup';

/** 還不能清的原因（可以有好幾個） */
export type LegacyCleanupBlocker =
  /** 啟用還不到 7 天 */
  | 'tooSoon'
  /** 舊圖庫還沒複製完，或有失敗、大小不合的（用戶選了不複製舊圖庫時不算） */
  | 'galleryCopyIncomplete'
  /** 雲端上找不到這台的裝置檔，或資料組代號和本機不同 */
  | 'deviceFileMissing'
  /** 這組資料一個存檔點都沒有 */
  | 'noSavepoint'
  /** 新同步沒開 */
  | 'newSyncOff';

export interface LegacyCleanupItem {
  /** 雲端上的完整路徑（例如 /gallery/abc.e2ee） */
  path: string;
  kind: LegacyCleanupKind;
  size: number;
}

/** 列出來但不刪的檔，和原因 */
export interface LegacyCleanupKept {
  path: string;
  reason:
    /** 新圖庫裡沒有同名的檔 */
    | 'notInNewGallery'
    /** 新圖庫裡的大小不對（加密後應該一樣大） */
    | 'sizeMismatch'
    /** 啟用時用戶選了「分開保留」：新圖庫裡同名的那張是另一個檔（大小不一樣），舊的這張不刪 */
    | 'keptSeparately'
    /** 名稱不安全，不碰 */
    | 'unsafeName'
    /** 不是這三種檔 */
    | 'notTarget';
}

export interface CleanupPlan {
  /** 可以清時才有權杖（單次使用，10 分鐘內有效，綁定 items 的路徑） */
  token: string | null;
  blockers: LegacyCleanupBlocker[];
  /** 依刪除順序排好（圖庫檔 → 舊版本 → 主備份） */
  items: LegacyCleanupItem[];
  kept: LegacyCleanupKept[];
  totalBytes: number;
  /** 啟用的時間和最早可以清的時間（毫秒），給畫面顯示 */
  enabledAt: number | null;
  earliestAt: number | null;
  /**
   * 啟用時用戶選了「不複製舊圖庫，繼續下一步」（activation.galleryCopy.status 'skipped'）。
   * 這時不擋清理，但舊圖庫照樣一個一個核對：沒有確認複製到新圖庫（而且大小一樣）的都留著，畫面要說明為什麼
   */
  galleryCopySkipped: boolean;
}

export type CleanupPlanResult =
  | { ok: true; plan: CleanupPlan }
  | { ok: false; code: string; error: string };

/** 主程序的確認視窗要顯示的內容（權杖裡那份計畫的檔案數、總大小、每一種各幾個） */
export interface CleanupConfirmSummary {
  count: number;
  totalBytes: number;
  byKind: Record<LegacyCleanupKind, number>;
}

/** 算出要刪的檔案的檔案數、總大小、每一種各幾個（畫面和主程序的確認視窗共用） */
export function summarizeCleanupItems(items: readonly Pick<LegacyCleanupItem, 'kind' | 'size'>[]): CleanupConfirmSummary {
  const byKind: Record<LegacyCleanupKind, number> = { gallery: 0, oldVersion: 0, mainBackup: 0 };
  let totalBytes = 0;
  for (const item of items) {
    byKind[item.kind] += 1;
    totalBytes += item.size;
  }
  return { count: items.length, totalBytes, byKind };
}

/** IPC legacy-cleanup-execute 的請求 */
export type CleanupExecuteRequest = { token: string };

export type CleanupResult =
  | {
      ok: true;
      /** cancelled＝用戶在主程序的確認視窗按了取消，什麼都沒刪 */
      status: 'done' | 'partial' | 'cancelled';
      deleted: string[];
      /** 刪之前重新檢查發現不對、所以沒刪的 */
      skipped: { path: string; reason: string }[];
      failed: { path: string; code: string; error: string }[];
    }
  | { ok: false; code: 'TOKEN_INVALID' | 'TOKEN_EXPIRED' | 'NEW_SYNC_DISABLED' | 'BUSY' | string; error: string };

// ---------------------------------------------------------------------------
// 純規則（WP3）：哪些路徑可以刪、什麼時候可以刪、這次要刪哪些。
// ---------------------------------------------------------------------------

/** 舊版的主備份檔名（電腦版「上傳到雲端」放在根目錄的那一份） */
export const LEGACY_BACKUP_FILE_NAME = 'lifesync_backup_e2ee.dat';
/** 主備份的路徑 */
export const LEGACY_BACKUP_PATH = `/${LEGACY_BACKUP_FILE_NAME}`;

/**
 * 舊版的檔名規則：和 electron/cloudVersions.ts 的 parseVersionName(LEGACY_BACKUP_FILE_NAME, 名稱) 完全相同
 * （這個檔不能 import 主程序的檔案，那邊又用了 Node 的 path；tests/legacyCleanup.test.ts 拿兩邊的結果對照）。
 * 例：'lifesync_backup_e2ee.prev-20261120-014112Z.dat'、'lifesync_backup_e2ee.prev-20261120-014112Z-2.dat'
 */
const LEGACY_VERSION_RE = /^lifesync_backup_e2ee\.prev-(\d{8}-\d{6})Z(?:-(\d+))?\.dat$/;

/** 是不是舊版的檔名（只看檔名，不含資料夾）；是的話回傳排序用的時間和序號 */
export function parseLegacyVersionName(name: string): { stamp: string; n: number } | null {
  const m = LEGACY_VERSION_RE.exec(name);
  return m ? { stamp: m[1], n: m[2] ? Number(m[2]) : 1 } : null;
}

// 有些伺服器會多解一次 %XX：刪檔不能挽回，所以舊圖庫檔名裡只要有「% 加兩個十六進位字」就不刪，
// 免得伺服器把它當成另一個檔名、刪錯檔（複製舊圖庫時這種檔名可以讀；刪的規則比讀嚴）
const PERCENT_ESCAPE = /%[0-9A-Fa-f]{2}/;

/**
 * 舊圖庫裡的一個檔名（含 .e2ee）可不可以刪；可以時回傳圖庫檔名（去掉 .e2ee），不可以時回傳 null：
 * - 一定以 .e2ee 結尾（大小寫要完全相同）
 * - 去掉 .e2ee 之後是複製舊圖庫時會複製的名稱（src/sync/galleryPlan.ts 的 isSyncableGalleryName）
 * - '/gallery/<檔名>' 過得了 normalizeLegacyGalleryPath（只有一層、沒有斜線、?、控制字元…）
 * - 沒有 %XX（見上面 PERCENT_ESCAPE）
 */
function legacyGalleryNameOf(fileName: string): string | null {
  if (!fileName.endsWith(GALLERY_ENCRYPTED_EXT)) return null;
  const name = fileName.slice(0, -GALLERY_ENCRYPTED_EXT.length);
  if (!isSyncableGalleryName(name)) return null;
  if (normalizeLegacyGalleryPath(LEGACY_GALLERY_DIR + fileName) !== LEGACY_GALLERY_DIR + fileName) return null;
  if (PERCENT_ESCAPE.test(fileName)) return null;
  return name;
}

/**
 * 這個路徑是不是清理可以刪的檔。只有三種，大小寫要完全相同，不做任何解碼或合併：
 * - '/lifesync_backup_e2ee.dat'
 * - '/lifesync_backup_e2ee.prev-YYYYMMDD-HHMMSSZ.dat'（同一秒的加 -2、-3…，規則見 parseLegacyVersionName）
 * - '/gallery/<一層檔名>.e2ee'（規則見 legacyGalleryNameOf）
 * 資料夾的寫法（結尾有 /）、/LifeSync/ 底下的任何東西、有 .. 或多層的，一律 false。
 * 注意：這裡只看路徑；「它是檔案、不是資料夾」要看雲端列出來的結果（buildCleanupPlan、刪之前再查一次）。
 */
export function isLegacyCleanupTarget(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 1024) return false;
  if (path === LEGACY_BACKUP_PATH) return true;
  if (path.startsWith(LEGACY_GALLERY_DIR)) return legacyGalleryNameOf(path.slice(LEGACY_GALLERY_DIR.length)) !== null;
  if (!path.startsWith('/')) return false;
  return parseLegacyVersionName(path.slice(1)) !== null;
}

/**
 * 舊圖庫的一個檔（'/gallery/<name>.e2ee'）複製到新圖庫後的路徑；不是可以刪的舊圖庫檔時回傳 null。
 * copyLegacyGallery（src/platform/legacyGalleryCopy.ts）把它複製成 '/LifeSync/gallery/<galleryCloudName(name)>.e2ee'：
 * 名稱裡的 % # ? ~ 和前後空白會換成 ~XX，所以新舊檔名不一定一樣，要照這個換過再比對。
 */
export function newGalleryPathFor(legacyPath: string): string | null {
  if (!legacyPath.startsWith(LEGACY_GALLERY_DIR)) return null;
  const name = legacyGalleryNameOf(legacyPath.slice(LEGACY_GALLERY_DIR.length));
  return name === null ? null : galleryFilePath(galleryCloudName(name));
}

/** 雲端列出來的一個項目（名稱是解碼過的檔名或資料夾名，不含路徑） */
export interface CleanupListEntry {
  name: string;
  isDir: boolean;
  /** 位元組數；資料夾或伺服器沒給時 null */
  size: number | null;
  /** 伺服器給的 ETag（沒給時 null 或沒有這欄）；大小不明的檔刪之前用它確認沒被改過 */
  etag?: string | null;
  /** 伺服器給的最後修改時間（毫秒；沒給時 null 或沒有這欄）；沒有 ETag 時用它 */
  lastModified?: number | null;
}

/** buildCleanupPlan 要的資料（主程序 electron/legacyCleanupMain.ts 從雲端和本機讀來的） */
export interface CleanupPlanInput {
  /** 新同步現在有沒有開（開關檔的 enabled） */
  newSyncEnabled: boolean;
  /** 最近一次打開新同步的時間（開關檔的 enabledAt） */
  enabledAt: number | null;
  /** 啟用的進度（開關檔的 activation） */
  activation: ActivationRecord | null;
  /** 這台的裝置代號 */
  deviceId: string;
  /** 本機資料的 _sync.dataSetId；沒有或格式不對時 null */
  localDataSetId: string | null;
  /** 雲端上這台的裝置檔（/LifeSync/sync/<deviceId>.lsync）明文檔頭裡的資料組代號；沒有或讀不懂時 null */
  deviceFileDataSetId: string | null;
  /** 讀過明文檔頭的存檔點（檔名 → 檔頭裡的資料組代號）；沒讀的不用列 */
  savepointHeaders: readonly { name: string; dataSetId: string }[];
  /** 各資料夾的清單；資料夾不存在時 null */
  listings: {
    /** 根目錄 / */
    root: readonly CleanupListEntry[];
    /** /gallery/ */
    legacyGallery: readonly CleanupListEntry[] | null;
    /** /LifeSync/gallery/ */
    newGallery: readonly CleanupListEntry[] | null;
    /** /LifeSync/sync/ */
    sync: readonly CleanupListEntry[] | null;
    /** /LifeSync/savepoints/ */
    savepoints: readonly CleanupListEntry[] | null;
  };
}

const isKnownSize = (size: unknown): size is number => typeof size === 'number' && Number.isSafeInteger(size) && size >= 0;

/** 同一個名稱只留第一個（伺服器重複列出時）；名稱不是字串或是空的略過 */
function uniqueByName(entries: readonly CleanupListEntry[] | null): CleanupListEntry[] {
  const seen = new Set<string>();
  const out: CleanupListEntry[] = [];
  for (const entry of entries ?? []) {
    if (typeof entry?.name !== 'string' || entry.name === '' || seen.has(entry.name)) continue;
    seen.add(entry.name);
    out.push(entry);
  }
  return out;
}

/** 存檔點清單裡認得的檔名（不是資料夾、符合 parseSavepointFileName），新的在前、這台的先 */
export function savepointNamesToCheck(entries: readonly CleanupListEntry[] | null, deviceId: string): string[] {
  const parsed = uniqueByName(entries)
    .filter((e) => !e.isDir)
    .map((e) => parseSavepointFileName(e.name))
    .filter((s): s is NonNullable<typeof s> => s !== null);
  const newestFirst = (a: (typeof parsed)[number], b: (typeof parsed)[number]) =>
    a.time !== b.time ? b.time - a.time : a.name < b.name ? 1 : a.name > b.name ? -1 : 0;
  const own = parsed.filter((s) => s.deviceId === deviceId).sort(newestFirst);
  const others = parsed.filter((s) => s.deviceId !== deviceId).sort(newestFirst);
  return [...own, ...others].map((s) => s.name);
}

/** 還不能清的原因（S8 的硬性條件） */
export function cleanupBlockers(input: CleanupPlanInput, now: number): LegacyCleanupBlocker[] {
  const blockers: LegacyCleanupBlocker[] = [];
  if (input.newSyncEnabled !== true) blockers.push('newSyncOff');

  // 1. 啟用滿 7 天（沒有時間、或這台電腦的時間不對，都算還沒滿）
  const { enabledAt } = input;
  if (!isKnownSize(enabledAt) || !Number.isFinite(now) || now < enabledAt + LEGACY_CLEANUP_WAIT_MS) blockers.push('tooSoon');

  // 2. 舊圖庫複製完：done 或 nothingToCopy，沒有失敗、沒有大小不合；
  //    或用戶選了不複製舊圖庫（skipped，例如伺服器不給大小時）。skipped 不擋和圖庫無關的根目錄 .dat、舊版本；
  //    舊圖庫的檔照樣在 buildCleanupPlan 一個一個核對，沒確認複製到 /LifeSync/gallery/ 的都留著。
  //    新圖庫本來就有、大小不一樣的，用戶選了「分開保留」也算複製完（那幾張的大小對不上，照樣留著）
  const copy = input.activation?.galleryCopy;
  const copyOk = !!copy && (copy.status === 'skipped' || galleryCopyComplete(copy));
  if (!copyOk) blockers.push('galleryCopyIncomplete');

  // 3. 雲端上有這台的裝置檔，而且檔頭的資料組代號和本機相同
  const local = isDataSetId(input.localDataSetId) ? input.localDataSetId : null;
  const deviceFile = isDeviceId(input.deviceId) ? deviceFileName(input.deviceId) : null;
  const hasDeviceFile = deviceFile !== null && uniqueByName(input.listings.sync).some((e) => !e.isDir && e.name === deviceFile);
  if (local === null || !hasDeviceFile || input.deviceFileDataSetId !== local) blockers.push('deviceFileMissing');

  // 4. 這組資料至少有一個存檔點（手動、自動都算）。存檔點的檔名不含資料組代號，要看讀過的檔頭
  const listed = new Set(savepointNamesToCheck(input.listings.savepoints, input.deviceId));
  const hasSavepoint = local !== null && input.savepointHeaders.some((h) => listed.has(h.name) && h.dataSetId === local);
  if (!hasSavepoint) blockers.push('noSavepoint');
  return blockers;
}

/**
 * 這次要刪哪些、留哪些（token 一律是 null，由主程序在可以清時發）：
 * - 根目錄：'/lifesync_backup_e2ee.dat' 和它的舊版（是檔案才算）。名稱以 lifesync_backup_e2ee 開頭的其他東西列成 notTarget；
 *   根目錄的其他東西（含 /LifeSync/、/gallery/ 資料夾本身）不列，也不碰
 * - /gallery/：每個項目都列。可以刪的條件：是檔案、名稱可以刪（isLegacyCleanupTarget）、
 *   /LifeSync/gallery/ 有複製過去的那個檔（newGalleryPathFor）、兩邊都有大小而且一樣大（加密的內容原樣複製）
 * - 順序：圖庫檔（照名稱）→ 舊版（舊的先）→ 主備份
 * 還不能清（blockers 不是空的）時照樣列出 items，讓畫面顯示「會刪哪些」。
 * 用戶選了不複製舊圖庫（galleryCopySkipped）時規則一樣：舊圖庫只刪確認複製過去的，伺服器不給大小時就全部留著。
 */
export function buildCleanupPlan(input: CleanupPlanInput, now: number): CleanupPlan {
  const blockers = cleanupBlockers(input, now);
  const gallery: LegacyCleanupItem[] = [];
  const kept: LegacyCleanupKept[] = [];

  // 新圖庫的正式檔：檔名 → 大小
  const newGallery = new Map<string, number | null>();
  for (const e of uniqueByName(input.listings.newGallery)) {
    if (!e.isDir) newGallery.set(e.name, e.size);
  }

  // 啟用時選了分開保留的（圖庫檔名，不含 .e2ee）
  const keptSeparately = new Set(input.activation?.galleryCopy?.keptSeparately ?? []);

  // 舊圖庫
  for (const e of uniqueByName(input.listings.legacyGallery)) {
    const path = LEGACY_GALLERY_DIR + e.name;
    if (e.isDir || !e.name.endsWith(GALLERY_ENCRYPTED_EXT)) {
      kept.push({ path: e.isDir ? `${path}/` : path, reason: 'notTarget' });
      continue;
    }
    const newPath = isLegacyCleanupTarget(path) ? newGalleryPathFor(path) : null;
    if (newPath === null) {
      kept.push({ path, reason: 'unsafeName' });
      continue;
    }
    const newName = newPath.slice(newPath.lastIndexOf('/') + 1);
    if (!newGallery.has(newName)) {
      kept.push({ path, reason: 'notInNewGallery' });
      continue;
    }
    const newSize = newGallery.get(newName);
    // 任一邊沒給大小也算對不上：沒辦法確定新圖庫那份是完整的
    if (!isKnownSize(e.size) || !isKnownSize(newSize) || newSize !== e.size) {
      kept.push({ path, reason: keptSeparately.has(e.name.slice(0, -GALLERY_ENCRYPTED_EXT.length)) ? 'keptSeparately' : 'sizeMismatch' });
      continue;
    }
    gallery.push({ path, kind: 'gallery', size: e.size });
  }
  gallery.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // 根目錄
  const versions: { item: LegacyCleanupItem; stamp: string; n: number }[] = [];
  const main: LegacyCleanupItem[] = [];
  for (const e of uniqueByName(input.listings.root)) {
    if (!e.name.startsWith('lifesync_backup_e2ee')) continue;
    const path = `/${e.name}`;
    if (e.isDir || !isLegacyCleanupTarget(path)) {
      kept.push({ path: e.isDir ? `${path}/` : path, reason: 'notTarget' });
      continue;
    }
    // 大小不明時記 0（畫面的總大小少算一點；刪之前會再查一次是不是檔案）
    const size = isKnownSize(e.size) ? e.size : 0;
    const version = parseLegacyVersionName(e.name);
    if (version) versions.push({ item: { path, kind: 'oldVersion', size }, stamp: version.stamp, n: version.n });
    else main.push({ path, kind: 'mainBackup', size });
  }
  versions.sort((a, b) => (a.stamp === b.stamp ? a.n - b.n : a.stamp < b.stamp ? -1 : 1));

  const items = [...gallery, ...versions.map((v) => v.item), ...main];
  const enabledAt = isKnownSize(input.enabledAt) ? input.enabledAt : null;
  return {
    token: null,
    blockers,
    items,
    kept,
    totalBytes: items.reduce((sum, i) => sum + i.size, 0),
    enabledAt,
    earliestAt: enabledAt === null ? null : enabledAt + LEGACY_CLEANUP_WAIT_MS,
    galleryCopySkipped: input.activation?.galleryCopy?.status === 'skipped',
  };
}
