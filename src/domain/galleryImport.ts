// 手機從相簿加圖片進卡池（手機版第 5 階段，第 5 階段計畫的 D8、D13，WP10）。
// 純函式：卡池名稱的預設值和檢查、挑選器結果 → 一個圖庫卡池獎品、每種失敗的白話原因、加完的摘要，
// 以及展開卡池時「下載這個卡池的 N 張（約 X MB）」要用的計算。畫面在 src/components/Rewards/PhoneGalleryImport.tsx。

import type { GalleryStoreErrorCode } from '../platform/galleryStorePlugin.ts';
import { ENCRYPTED_OVERHEAD_BYTES, galleryNameOf } from '../shared/galleryNames.ts';
import { isSyncableGalleryName } from '../sync/galleryPlan.ts';
import type { ImagePoolPrize, Rarity } from '../types/data.ts';

// ── 卡池名稱 ───────────────────────────────────────────────────────────────────

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 預設的卡池名稱：「相簿 2026-11-25」（這台的當地日期） */
export function defaultGalleryPoolName(now: Date): string {
  return `相簿 ${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** 卡池名稱最多幾個字（太長的名字卡片上排不下） */
export const GALLERY_POOL_NAME_MAX_CHARS = 60;

export const GALLERY_POOL_NAME_TEXT = {
  empty: '請輸入卡池名稱',
  slash: '卡池名稱不能有斜線（/ 或 \\），請拿掉後再選圖片',
  tooLong: `卡池名稱太長了，最多 ${GALLERY_POOL_NAME_MAX_CHARS} 個字`,
} as const;

export type GalleryPoolNameCheck = { ok: true; name: string } | { ok: false; message: string };

/**
 * 檢查用戶打的卡池名稱（前後空白去掉）。
 * 不准斜線：卡池名稱存在 folderPath，畫面只顯示最後一個斜線後面的部分（lastPathSegment），有斜線會被切掉。
 */
export function checkGalleryPoolName(input: string): GalleryPoolNameCheck {
  const name = input.trim();
  if (name === '') return { ok: false, message: GALLERY_POOL_NAME_TEXT.empty };
  if (/[\\/]/.test(name)) return { ok: false, message: GALLERY_POOL_NAME_TEXT.slash };
  if ([...name].length > GALLERY_POOL_NAME_MAX_CHARS) return { ok: false, message: GALLERY_POOL_NAME_TEXT.tooLong };
  return { ok: true, name };
}

// ── 加不進來的原因 ─────────────────────────────────────────────────────────────

/** 一張圖片加不進來的原因（LifeSyncGallery 外掛的錯誤代號 → 白話） */
export const GALLERY_IMPORT_FAILURE_TEXT: Record<GalleryStoreErrorCode, string> = {
  TOO_LARGE: '太大了（一張最多 32 MB）',
  UNSUPPORTED_TYPE: '不是支援的圖片格式（可以用 JPG、PNG、GIF、WEBP、BMP、HEIC）',
  CONVERT_UNSUPPORTED: 'HEIC、AVIF 照片要 Android 9 以上才能加',
  CONVERT_FAILED: '照片轉檔失敗（檔案可能壞了，或這支手機打不開這種格式）',
  NAME_CONFLICT: '圖庫裡已經有一張同名但內容不同的圖片',
  READ_FAILED: '讀不到這張照片（可能被刪掉了，或雲端相簿還沒下載到手機）',
  NO_SPACE: '手機空間不夠',
  UNSAFE_NAME: '檔名有問題',
  FILE_ERROR: '存到手機時出了問題',
  INVALID_ARGUMENT: '程式出了問題',
  NOT_FOUND: '找不到這張照片',
  BUSY: '選圖片的畫面已經開著',
  NOT_AVAILABLE: '這支手機不能用這個功能',
  UNKNOWN: '不明原因',
};

export function galleryImportFailureText(code: string): string {
  return (GALLERY_IMPORT_FAILURE_TEXT as Record<string, string>)[code] ?? GALLERY_IMPORT_FAILURE_TEXT.UNKNOWN;
}

/** 整個選圖片的畫面打不開時的說明 */
export function galleryPickerFailureText(code: string): string {
  if (code === 'BUSY') return '選圖片的畫面已經開著，請先把它關掉。';
  if (code === 'NOT_AVAILABLE') return '這支手機打不開選圖片的畫面。';
  return '打不開選圖片的畫面，請再試一次。';
}

// ── 挑選器結果 → 卡池 ───────────────────────────────────────────────────────────

/** 挑選器的結果（src/platform/phoneGalleryPort.ts 的 pickGalleryImages 成功時的形狀） */
export interface GalleryPickOutcome {
  cancelled: boolean;
  items: ReadonlyArray<
    | { ok: true; ref: string; sourceName: string | null }
    | { ok: false; code: string; sourceName: string | null }
  >;
}

/** 一種原因的失敗 */
export interface GalleryImportFailureGroup {
  reason: string;
  count: number;
  /** 照片原本的名稱（相簿給的；沒有名稱的不列） */
  names: string[];
}

export interface GalleryImportPlan {
  /** 新的圖庫卡池；一張都沒加進來時是 null（不建立空卡池） */
  prize: ImagePoolPrize | null;
  /** 加進卡池的張數（同一張選兩次算一張） */
  added: number;
  /** 沒加進來的張數 */
  failed: number;
  failures: GalleryImportFailureGroup[];
  /** 摘要第一行 */
  headline: string;
  /** 每種原因一行 */
  details: string[];
}

/** 一行最多列幾個名稱 */
const MAX_NAMES_PER_LINE = 5;

/** 「太大了（一張最多 32 MB）：a.jpg、b.jpg」；沒有名稱的、太多的用「另外 N 張」 */
export function failureGroupLine(group: GalleryImportFailureGroup): string {
  const shown = group.names.slice(0, MAX_NAMES_PER_LINE);
  const others = group.count - shown.length;
  const parts = [...shown];
  if (others > 0) parts.push(shown.length > 0 ? `另外 ${others} 張` : `${others} 張`);
  return `${group.reason}：${parts.join('、')}`;
}

/**
 * 挑選器的結果 → 要加的圖庫卡池和給用戶看的摘要。
 * 用戶沒選就關掉（沒有任何一張）時回 null：什麼都不做、也不用說什麼。
 * 卡池的 content 是加進來的圖庫路徑（'gallery\<檔名>'，照選的順序、不重複），folderPath 是卡池名稱。
 */
export function planGalleryImport(
  outcome: GalleryPickOutcome,
  options: { id: string; poolName: string; rarity: Rarity },
): GalleryImportPlan | null {
  if (outcome.items.length === 0) return null;
  const refs: string[] = [];
  const groups = new Map<string, GalleryImportFailureGroup>();
  let failed = 0;
  for (const item of outcome.items) {
    if (item.ok) {
      if (!refs.includes(item.ref)) refs.push(item.ref);
      continue;
    }
    failed += 1;
    const reason = galleryImportFailureText(item.code);
    let group = groups.get(reason);
    if (!group) {
      group = { reason, count: 0, names: [] };
      groups.set(reason, group);
    }
    group.count += 1;
    if (item.sourceName) group.names.push(item.sourceName);
  }
  const failures = [...groups.values()];
  const added = refs.length;
  const where = `${options.rarity} 級卡池「${options.poolName}」`;
  let headline: string;
  if (added > 0 && failed === 0) headline = `加了 ${added} 張到 ${where}。`;
  else if (added > 0) headline = `加了 ${added} 張到 ${where}；${failed} 張沒加進來：`;
  else headline = '沒有加進任何圖片，卡池沒有建立：';
  return {
    prize: added > 0 ? { id: options.id, type: 'image-pool', content: refs, folderPath: options.poolName } : null,
    added,
    failed,
    failures,
    headline,
    details: failures.map(failureGroupLine),
  };
}

/** 摘要整段（一行一句） */
export function galleryImportSummaryText(plan: GalleryImportPlan): string {
  return [plan.headline, ...plan.details].join('\n');
}

// ── 展開卡池時下載缺的圖 ───────────────────────────────────────────────────────

/** 卡池裡這台還沒有的圖（圖庫檔名，照卡池的順序、不重複；不是圖庫圖片、名稱不能同步的不算） */
export function missingPoolImages(content: readonly unknown[], localNames: ReadonlySet<string>): string[] {
  const missing: string[] = [];
  for (const ref of content) {
    const name = galleryNameOf(ref);
    if (name === null || !isSyncableGalleryName(name) || localNames.has(name) || missing.includes(name)) continue;
    missing.push(name);
  }
  return missing;
}

/**
 * 缺的圖大約幾個位元組：雲端加密檔的大小減掉加密多出來的 44 位元組，加總。
 * 有任何一張不知道大小（還沒比對過雲端清單）就回 null，按鈕上不寫大小。
 */
export function poolDownloadBytes(missing: readonly string[], cloudSizes: ReadonlyMap<string, number | null>): number | null {
  let total = 0;
  for (const name of missing) {
    const size = cloudSizes.get(name);
    if (typeof size !== 'number' || !Number.isFinite(size)) return null;
    total += Math.max(0, size - ENCRYPTED_OVERHEAD_BYTES);
  }
  return total;
}

/** 位元組 → 「約 X MB」裡的 X（不到 0.1 寫 0.1；10 以下一位小數；以上取整數） */
export function approxMegabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb < 0.1) return '0.1';
  if (mb < 10) return mb.toFixed(1);
  return String(Math.round(mb));
}

/** 「下載這個卡池的 N 張（約 X MB）」；不知道大小時不寫括號 */
export function poolDownloadButtonText(count: number, bytes: number | null): string {
  const base = `下載這個卡池的 ${count} 張`;
  return bytes !== null && bytes > 0 ? `${base}（約 ${approxMegabytes(bytes)} MB）` : base;
}

/** 下載中按鈕上的字 */
export function poolDownloadProgressText(done: number, total: number): string {
  return `下載中……（${done}/${total}）`;
}

/** 用行動數據時，按鈕旁的說明 */
export const POOL_DOWNLOAD_NOTE = '現在用行動數據，卡池的圖片不會自動下載。';
