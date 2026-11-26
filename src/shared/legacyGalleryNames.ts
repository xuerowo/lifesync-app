// 舊版雲端檔案的名稱規則（純字串判斷，不 import 任何 Node 或瀏覽器專用的東西）。
// 舊版指「上傳到雲端」放在雲端根目錄的檔案：
//   /lifesync_backup_e2ee.dat、/lifesync_backup_e2ee.prev-YYYYMMDD-HHMMSSZ.dat、/gallery/<名稱>.e2ee
// 「清掉沒用到的圖片」（src/shared/unusedImages.ts）靠這裡的 isLegacyCloudFile 判斷哪些檔是舊圖庫的圖片。

import { LEGACY_GALLERY_DIR, normalizeLegacyGalleryPath } from './syncDav.ts';
import { GALLERY_ENCRYPTED_EXT } from '../sync/cloudLayout.ts';
import { isSyncableGalleryName } from '../sync/galleryPlan.ts';

/** 舊版的主備份檔名（電腦版「上傳到雲端」放在根目錄的那一份） */
export const LEGACY_BACKUP_FILE_NAME = 'lifesync_backup_e2ee.dat';
/** 主備份的路徑 */
export const LEGACY_BACKUP_PATH = `/${LEGACY_BACKUP_FILE_NAME}`;

/**
 * 舊版的檔名規則：和 electron/cloudVersions.ts 的 parseVersionName(LEGACY_BACKUP_FILE_NAME, 名稱) 完全相同
 * （這個檔不能 import 主程序的檔案，那邊又用了 Node 的 path；tests/legacyGalleryNames.test.ts 拿兩邊的結果對照）。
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
 * 這個路徑是不是舊版雲端檔案。只有三種，大小寫要完全相同，不做任何解碼或合併：
 * - '/lifesync_backup_e2ee.dat'
 * - '/lifesync_backup_e2ee.prev-YYYYMMDD-HHMMSSZ.dat'（同一秒的加 -2、-3…，規則見 parseLegacyVersionName）
 * - '/gallery/<一層檔名>.e2ee'（規則見 legacyGalleryNameOf）
 * 資料夾的寫法（結尾有 /）、/LifeSync/ 底下的任何東西、有 .. 或多層的，一律 false。
 * 注意：這裡只看路徑；「它是檔案、不是資料夾」要看雲端列出來的結果。
 */
export function isLegacyCloudFile(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 1024) return false;
  if (path === LEGACY_BACKUP_PATH) return true;
  if (path.startsWith(LEGACY_GALLERY_DIR)) return legacyGalleryNameOf(path.slice(LEGACY_GALLERY_DIR.length)) !== null;
  if (!path.startsWith('/')) return false;
  return parseLegacyVersionName(path.slice(1)) !== null;
}
