// 「清掉沒用到的圖片」的格式和純規則。主程序那一側在 electron/unusedImagesMain.ts、electron/unusedImagesWiring.ts。
// 只有「電腦版、新同步（自動同步）關著」時才有這個功能：舊的「上傳圖庫」會把本機每一張圖都傳上去，
// 所以只刪雲端的話下次又被傳回來，本機和雲端要一起清。新同步打開時這個功能一律不動作（NEW_SYNC_ENABLED）。
// 不 import 任何 Node 或瀏覽器專用的東西。
//
// 判斷「有沒有在用」要保守：只要像同一張就保留（見 protectionKeysOf、isNameInUse）。

import { GALLERY_IMAGE_EXTENSIONS, isSafeGalleryName, lastPathSegment, referencedGalleryNames } from './galleryNames.ts';
import { isLegacyCleanupTarget } from './legacyCleanup.ts';

export const UNUSED_IMAGES_IPC = {
  plan: 'unused-images-plan',
  execute: 'unused-images-execute',
} as const;

/** 本機檔最近 10 分鐘內有新增或變動過的，先保留、不列入 */
export const UNUSED_IMAGES_RECENT_MS = 10 * 60 * 1000;
/** 計畫用的權杖多久失效 */
export const UNUSED_IMAGES_TOKEN_TTL_MS = 10 * 60 * 1000;
/** 卡池和抽卡紀錄一張圖都沒用到、但圖庫有這麼多張（含）以上時，不產生計畫（八成是資料沒讀對） */
export const UNUSED_IMAGES_EMPTY_REFS_GALLERY_MIN = 20;
/** 畫面最多顯示幾張縮圖 */
export const UNUSED_IMAGES_THUMB_LIMIT = 24;
/** IPC 輸入的上限 */
export const UNUSED_IMAGES_MAX_REFS = 50000;
export const UNUSED_IMAGES_MAX_REF_LENGTH = 4096;
export const UNUSED_IMAGES_MAX_TOKEN_LENGTH = 256;
/** 加密後多出來的位元組數（同 src/shared/galleryNames.ts 的 ENCRYPTED_OVERHEAD_BYTES）；用來由雲端大小估原圖大小 */
const CLOUD_OVERHEAD_BYTES = 44;

/** 雲端圖庫檔的副檔名（舊的上傳圖庫放在 /gallery/<名稱>.e2ee） */
export const UNUSED_IMAGES_CLOUD_EXT = '.e2ee';

// ── IPC 的格式 ────────────────────────────────────────────────────────────────

/** 畫面送來的「目前資料用到的圖片」（卡池、抽卡紀錄裡每一個圖片路徑；包含還沒存檔的修改） */
export interface UnusedImagesPlanRequest {
  refs: string[];
}

export interface UnusedImagesExecuteRequest {
  token: string;
  refs: string[];
}

/** both＝這台電腦和雲端都有；local＝只在這台電腦；cloud＝只在雲端 */
export type UnusedImageWhere = 'both' | 'local' | 'cloud';

export interface UnusedImageItem {
  /** 圖庫檔名（雲端上是 <name>.e2ee） */
  name: string;
  where: UnusedImageWhere;
  /** 原圖大約幾個位元組（有本機檔用本機的大小，只在雲端時由雲端大小扣掉加密多出來的部分） */
  size: number;
}

export interface UnusedImagesPlan {
  /** 有東西可以清時才有權杖（只能用一次、10 分鐘內有效） */
  token: string | null;
  /** checked＝雲端也查過了；notConfigured＝雲端設定沒填齊，這次只清這台電腦 */
  cloud: 'checked' | 'notConfigured';
  items: UnusedImageItem[];
  totalBytes: number;
  bothCount: number;
  localOnlyCount: number;
  cloudOnlyCount: number;
  /** 剛加入（10 分鐘內）所以先保留、沒列入的張數 */
  recentKeptCount: number;
  /** 雲端上檔名特殊（例如有 %XX）、規則略過不處理的圖片檔數；沒查雲端時 0 */
  cloudSkippedCount: number;
}

export type UnusedImagesPlanResult = { ok: true; plan: UnusedImagesPlan } | { ok: false; code: string; error: string };

/** 主程序的確認視窗要顯示的內容 */
export interface UnusedImagesConfirmSummary {
  count: number;
  totalBytes: number;
  bothCount: number;
  localOnlyCount: number;
  cloudOnlyCount: number;
  cloudChecked: boolean;
}

export type UnusedImagesResult =
  | {
      ok: true;
      /** cancelled＝在主程序的確認視窗按了取消，什麼都沒刪 */
      status: 'done' | 'partial' | 'cancelled';
      /** 這張圖要刪的地方都處理完了的檔名 */
      deleted: string[];
      /** 實際從這台電腦放進資源回收筒的張數、從雲端刪掉的張數 */
      deletedLocal: number;
      deletedCloud: number;
      /** detail：技術細節（例如資源回收筒給的錯誤訊息），沒有時不寫 */
      skipped: { name: string; reason: string; detail?: string }[];
      /** localTrashed：雲端刪除失敗時，這張在這台電腦的那份已經先放進資源回收筒了 */
      failed: { name: string; code: string; error: string; localTrashed?: boolean }[];
    }
  | { ok: false; code: string; error: string };

/** 錯誤代號 */
export const UNUSED_IMAGES_CODES = {
  newSyncEnabled: 'NEW_SYNC_ENABLED',
  invalidArgument: 'INVALID_ARGUMENT',
  busy: 'BUSY',
  tokenInvalid: 'TOKEN_INVALID',
  tokenExpired: 'TOKEN_EXPIRED',
  dataUnreadable: 'DATA_UNREADABLE',
  dataLoadError: 'DATA_LOAD_ERROR',
  dataNew: 'DATA_NEW',
  noReferences: 'NO_REFERENCES',
  galleryUnreadable: 'GALLERY_UNREADABLE',
  cloudConfigInvalid: 'CLOUD_CONFIG_INVALID',
} as const;

/** 刪之前重新檢查、決定不刪的原因（UnusedImagesResult 的 skipped[].reason） */
export const UNUSED_IMAGES_SKIP_REASONS = {
  alreadyGone: 'alreadyGone',
  nowInUse: 'nowInUse',
  recentlyChanged: 'recentlyChanged',
  changedSincePlan: 'changedSincePlan',
  notAFile: 'notAFile',
  trashFailed: 'trashFailed',
} as const;

// ── 資料裡的圖片引用 ────────────────────────────────────────────────────────────

type Loose = Record<string, unknown>;

/**
 * 資料用到的每一個圖片路徑（原樣，不重複）：卡池（lotteryPrizes）裡 type 'image' 的 content、'image-pool' 的 content 陣列，
 * 和抽卡紀錄（rewardHistory，含待領取）裡獎品是圖片的 content。路徑長什麼樣都收（'gallery\x.png'、絕對路徑…），
 * 之後只用最後一段檔名比對。格式不確定（舊檔、壞掉的）時每一層都先檢查。
 */
export function imageReferencesOf(data: unknown): string[] {
  const refs = new Set<string>();
  const addContent = (content: unknown) => {
    if (typeof content === 'string') refs.add(content);
    else if (Array.isArray(content)) for (const c of content) if (typeof c === 'string') refs.add(c);
  };
  const addPrize = (prize: unknown) => {
    if (!prize || typeof prize !== 'object') return;
    const p = prize as Loose;
    if (p.type === 'image' || p.type === 'image-pool') addContent(p.content);
  };
  if (!data || typeof data !== 'object') return [];
  const loose = data as Loose;
  const pools = loose.lotteryPrizes;
  if (pools && typeof pools === 'object') {
    for (const list of Object.values(pools as Loose)) if (Array.isArray(list)) list.forEach(addPrize);
  }
  if (Array.isArray(loose.rewardHistory)) {
    for (const record of loose.rewardHistory) {
      if (record && typeof record === 'object') addPrize((record as Loose).prize);
    }
  }
  // 和 referencedGalleryNames 對照用：它認得的圖庫路徑一定也在上面（tests/unusedImages.test.ts 檢查）
  for (const name of referencedGalleryNames(data)) refs.add(`gallery\\${name}`);
  return [...refs];
}

// ── 有沒有在用（保守）─────────────────────────────────────────────────────────

const normalizeKey = (s: string): string => s.normalize('NFC').toLowerCase();
const stripTrailingDotsSpaces = (s: string): string => s.replace(/[ .]+$/, '');

/** 一個檔名（或路徑最後一段）會拿來比對的幾種寫法：NFC＋小寫、網址解碼過的、去掉結尾的點和空白（Windows 存檔時會去掉） */
function keysOfName(name: string): string[] {
  const keys = new Set<string>();
  const add = (s: string) => {
    if (s === '') return;
    keys.add(normalizeKey(s));
    const trimmed = stripTrailingDotsSpaces(s);
    if (trimmed !== '') keys.add(normalizeKey(trimmed));
  };
  add(name);
  try {
    add(decodeURIComponent(name));
  } catch {
    // 不是網址編碼，略過
  }
  return [...keys];
}

/** 資料的引用 → 「有在用」的比對用字串。每個路徑只看最後一段檔名（不管路徑長什麼樣） */
export function protectionKeysOf(refs: readonly string[]): Set<string> {
  const keys = new Set<string>();
  for (const ref of refs) {
    if (typeof ref !== 'string') continue;
    for (const key of keysOfName(lastPathSegment(ref))) keys.add(key);
  }
  return keys;
}

/** 這個圖庫檔名有沒有在用：任何一種寫法對得上就算在用（大小寫、NFC/NFD 都不分） */
export function isNameInUse(name: string, keys: ReadonlySet<string>): boolean {
  return keysOfName(name).some((key) => keys.has(key));
}

// ── 剛加入的保護 ──────────────────────────────────────────────────────────────

/**
 * 本機檔最近有沒有新增或變動過：mtimeMs、birthtimeMs、ctimeMs 取最晚的，在 now 的 10 分鐘內就是「最近」。
 * 時間讀不出來（不是有限的數字）時一律當成最近（寧可留著）。
 */
export function isRecentlyChanged(times: { mtimeMs: number; birthtimeMs: number; ctimeMs: number }, now: number, windowMs = UNUSED_IMAGES_RECENT_MS): boolean {
  const values = [times.mtimeMs, times.birthtimeMs, times.ctimeMs];
  if (!values.every((v) => typeof v === 'number' && Number.isFinite(v))) return true;
  return now - Math.max(...values) < windowMs;
}

// ── 失敗就不刪 ────────────────────────────────────────────────────────────────

export interface PlanGuardInput {
  /** 主程序讀資料檔的狀態（storage 的 lastLoadStatus）；還沒讀過是 null */
  loadStatus: 'ok' | 'new' | 'error' | null | undefined;
  /** 磁碟上的資料檔讀得出來嗎 */
  diskReadable: boolean;
  /** 畫面送來的和磁碟上的合起來，一共幾個圖片引用 */
  referenceCount: number;
  /** 這台電腦和雲端合起來有幾張（不同名字的）圖 */
  galleryCount: number;
}

/**
 * 產生計畫前的把關：回傳不能產生計畫的原因代號，可以時 null。
 * 資料讀不出來、讀檔狀態是錯誤、讀到的是預設空資料，或卡池和抽卡紀錄一張圖都沒用到但圖庫有 20 張以上，都不能清。
 */
export function planRefusalCode(input: PlanGuardInput): string | null {
  if (input.loadStatus === 'error') return UNUSED_IMAGES_CODES.dataLoadError;
  if (input.loadStatus === 'new') return UNUSED_IMAGES_CODES.dataNew;
  if (input.loadStatus !== 'ok') return UNUSED_IMAGES_CODES.dataUnreadable;
  if (!input.diskReadable) return UNUSED_IMAGES_CODES.dataUnreadable;
  if (input.referenceCount === 0 && input.galleryCount >= UNUSED_IMAGES_EMPTY_REFS_GALLERY_MIN) return UNUSED_IMAGES_CODES.noReferences;
  return null;
}

// ── 雲端路徑 ──────────────────────────────────────────────────────────────────

/** 圖庫檔名有沒有圖片的副檔名（不分大小寫） */
export function hasGalleryImageExtension(name: string): boolean {
  const lower = name.toLowerCase();
  return GALLERY_IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** 圖庫檔名 → 雲端路徑 '/gallery/<名稱>.e2ee' */
export const unusedImageCloudPath = (name: string): string => `/gallery/${name}${UNUSED_IMAGES_CLOUD_EXT}`;

/**
 * 這個雲端路徑能不能刪：只有 '/gallery/<一層名稱>.e2ee'，名稱是安全的圖庫檔名、有圖片副檔名、沒有 %XX（有些伺服器會多解一次，會刪錯檔）。
 * 主備份 lifesync_backup_e2ee.dat、舊版 .prev-、資料夾（結尾是 /）、/LifeSync/ 底下的任何東西一律不行。
 */
export function isUnusedImageCloudTarget(path: unknown): path is string {
  if (typeof path !== 'string' || !path.startsWith('/gallery/') || path.endsWith('/')) return false;
  if (!isLegacyCleanupTarget(path)) return false;
  const file = path.slice('/gallery/'.length);
  if (file.includes('lifesync_backup_e2ee') || file.includes('.prev-')) return false;
  const name = file.slice(0, -UNUSED_IMAGES_CLOUD_EXT.length);
  return isSafeGalleryName(name) && hasGalleryImageExtension(name);
}

/** 雲端清單的一個檔名（含 .e2ee）→ 圖庫檔名；不能刪的寫法回 null */
export function cloudNameToGalleryName(fileName: string): string | null {
  const path = `/gallery/${fileName}`;
  return isUnusedImageCloudTarget(path) ? fileName.slice(0, -UNUSED_IMAGES_CLOUD_EXT.length) : null;
}

/** 雲端檔大小 → 原圖大約多大（扣掉加密多出來的 44 位元組）；沒給大小時 0 */
export const estimatedPlainSize = (cloudSize: number | null): number =>
  typeof cloudSize === 'number' && Number.isFinite(cloudSize) ? Math.max(0, cloudSize - CLOUD_OVERHEAD_BYTES) : 0;

// ── 統計 ──────────────────────────────────────────────────────────────────────

export function summarizeUnusedItems(items: readonly Pick<UnusedImageItem, 'where' | 'size'>[], cloudChecked: boolean): UnusedImagesConfirmSummary {
  let totalBytes = 0;
  let bothCount = 0;
  let localOnlyCount = 0;
  let cloudOnlyCount = 0;
  for (const item of items) {
    totalBytes += item.size;
    if (item.where === 'both') bothCount += 1;
    else if (item.where === 'local') localOnlyCount += 1;
    else cloudOnlyCount += 1;
  }
  return { count: items.length, totalBytes, bothCount, localOnlyCount, cloudOnlyCount, cloudChecked };
}

// ── 輸入驗證（主程序、畫面都用）───────────────────────────────────────────────

/** 字串型別、長度上限、不含 \0 */
export function isPlainSafeString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && !value.includes('\0');
}

/** 驗證畫面送來的引用清單：必須是陣列、不超過上限、每個都是不含 \0 的字串；不合格回 null */
export function parseRefs(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > UNUSED_IMAGES_MAX_REFS) return null;
  for (const ref of value) if (!isPlainSafeString(ref, UNUSED_IMAGES_MAX_REF_LENGTH)) return null;
  return value as string[];
}
