// 圖庫同步的規劃（手機版第 5 階段，第 5 階段計畫 D2、D3、D5、D6、第 2 節第 4 步）。
// 純計算：不連雲端、不讀檔，給一樣的輸入一定得到一樣的結果。實際去做的是 src/platform/gallerySync.ts。
//
// 輸入：
// - referenced：資料用到的圖庫檔名（src/shared/galleryNames.ts 的 referencedGalleryNames）
// - local：這台圖庫資料夾裡的檔案（GalleryLocalPort.list）
// - cloud：雲端 /LifeSync/gallery/ 列出來的項目（PROPFIND Depth 1，用 parseGalleryDirName 分類）
// - deviceId、now：這台的裝置代號和現在時間（判斷哪些暫存檔是這台留下、放太久的）
//
// 輸出（全部只看「資料用到的」，沒用到的本機檔不上傳，也不會刪任何本機檔）：
// - uploads：這台有、雲端沒有 → 上傳
// - downloads：雲端有、這台沒有 → 下載（什麼時候下載由協調者決定）
// - missingEverywhere：兩邊都沒有（等另一台同步）
// - unsafeNames：名稱不能同步（isSafeGalleryName 不過，或結尾是 '.' 或空白，見第 5 階段計畫修訂 C3）
// - staleTemps：這台留下、超過 10 分鐘的上傳暫存檔 → 刪掉（別台的暫存檔一律不碰）
// - truncatedHashFinals：雲端的內容雜湊名正式檔比應有的小（之前直接 PUT 時傳到一半斷了）；
//   只有在「伺服器不支援 MOVE、改成直接 PUT」的備援做法裡才可以重傳蓋掉（D3 的例外、C5）

import { encryptedSize, galleryCloudName, isSafeGalleryName, matchCloudName, parseContentHashName } from '../shared/galleryNames.ts';
import { GALLERY_DIR, parseGalleryDirName } from './cloudLayout.ts';

/** 這台的上傳暫存檔放超過這麼久（毫秒）就當成沒傳完、可以刪掉 */
export const STALE_TEMP_MS = 10 * 60 * 1000;

/** 本機圖庫裡的一個檔案（同 src/platform/galleryTypes.ts 的 GalleryLocalFile） */
export interface GalleryPlanLocalFile {
  name: string;
  size: number;
}

/** 雲端 /LifeSync/gallery/ 列出來的一個項目（SyncTransport.list 的 items，只用到這幾個欄位） */
export interface GalleryPlanCloudItem {
  /** 檔名（已解碼），例如 'cat.jpg.e2ee' */
  name: string;
  isDir: boolean;
  /** 位元組數；伺服器沒給時 null */
  size: number | null;
  /** 最後修改時間（毫秒）；伺服器沒給時 null */
  lastModified: number | null;
}

export interface GalleryPlanInput {
  referenced: readonly string[];
  local: readonly GalleryPlanLocalFile[];
  cloud: readonly GalleryPlanCloudItem[];
  deviceId: string;
  now: number;
}

/** 雲端上的一個正式檔 */
export interface GalleryCloudFinal {
  /** 雲端檔名（不含 .e2ee） */
  cloudName: string;
  /** 換回來的圖庫檔名 */
  name: string;
  /** 加密後的位元組數；伺服器沒給時 null */
  size: number | null;
}

export interface PlannedUpload {
  /** 資料用的圖庫檔名 */
  name: string;
  /** 本機實際的檔名（通常和 name 一樣；只差大小寫或 NFC 時是本機的寫法） */
  localName: string;
  localSize: number;
  /**
   * 要上傳成的雲端檔名：照本機實際的檔名算（galleryCloudName(localName)），雲端和本機的名字一致；
   * 資料寫法不同的另一台照 D6（NFC＋小寫比對）找得到，下載後存成它資料裡的寫法
   */
  cloudName: string;
  /** 上傳完雲端應該是幾個位元組（localSize + 44） */
  expectedCloudSize: number;
}

export interface PlannedDownload {
  /** 資料用的圖庫檔名（下載後存成這個名字，D6） */
  name: string;
  /** 要下載的雲端檔名（可能只差大小寫或 NFC） */
  cloudName: string;
  /** 雲端的加密大小；伺服器沒給時 null */
  cloudSize: number | null;
}

export interface TruncatedHashFinal {
  name: string;
  localName: string;
  cloudName: string;
  /** 雲端現在的大小 */
  cloudSize: number;
  /** 應該是的大小（本機大小 + 44） */
  expectedSize: number;
  /** 檔名裡的內容雜湊（16 碼小寫）；重傳前要確認本機檔的 SHA-256 開頭真的是這個 */
  hash16: string;
}

export interface StaleTemp {
  /** 暫存檔的完整雲端路徑（/LifeSync/gallery/<cloudName>.e2ee.<deviceId>.tmp） */
  path: string;
  cloudName: string;
  lastModified: number;
}

export interface GalleryPlan {
  uploads: PlannedUpload[];
  downloads: PlannedDownload[];
  missingEverywhere: string[];
  unsafeNames: string[];
  staleTemps: StaleTemp[];
  truncatedHashFinals: TruncatedHashFinal[];
  /** 雲端的正式檔（雲端檔名 → 內容），給協調者之後找檔用 */
  finals: Map<string, GalleryCloudFinal>;
}

const TRAILING_DOT_OR_SPACE = /[.\s]$/u;

/**
 * 能不能拿來同步：isSafeGalleryName 要過，而且最後一個字不是 '.' 或空白。
 * 舊規則允許結尾是 '.' 或空白的名字，但 Windows 存檔時會默默去掉，清單上的名字就對不上資料，會一直重下載（C3）。
 */
export function isSyncableGalleryName(name: unknown): name is string {
  return isSafeGalleryName(name) && !TRAILING_DOT_OR_SPACE.test(name);
}

/** 雲端清單 → 正式檔（雲端檔名 → 內容）和暫存檔；資料夾和認不得的檔名不算 */
export function indexGalleryListing(cloud: readonly GalleryPlanCloudItem[]): {
  finals: Map<string, GalleryCloudFinal>;
  temps: { fileName: string; cloudName: string; deviceId: string; lastModified: number | null }[];
} {
  const finals = new Map<string, GalleryCloudFinal>();
  const temps: { fileName: string; cloudName: string; deviceId: string; lastModified: number | null }[] = [];
  for (const item of cloud) {
    if (item.isDir) continue;
    const entry = parseGalleryDirName(item.name);
    if (entry.kind === 'final') finals.set(entry.cloudName, { cloudName: entry.cloudName, name: entry.name, size: item.size });
    else if (entry.kind === 'temp') temps.push({ fileName: item.name, cloudName: entry.cloudName, deviceId: entry.deviceId, lastModified: item.lastModified });
  }
  return { finals, temps };
}

const looseKey = (s: string): string => s.normalize('NFC').toLowerCase();

/** 本機檔名清單裡找 name：一模一樣的優先；否則轉 NFC、小寫後剛好一個相同的 */
function findLocal(name: string, exact: Map<string, GalleryPlanLocalFile>, loose: Map<string, GalleryPlanLocalFile[]>): GalleryPlanLocalFile | null {
  const hit = exact.get(name);
  if (hit) return hit;
  const candidates = loose.get(looseKey(name));
  return candidates && candidates.length === 1 ? candidates[0] : null;
}

/** 規劃一輪圖庫同步（見檔案開頭） */
export function planGallery(input: GalleryPlanInput): GalleryPlan {
  const { finals, temps } = indexGalleryListing(input.cloud);
  const cloudNames = [...finals.keys()];

  const exact = new Map<string, GalleryPlanLocalFile>();
  const loose = new Map<string, GalleryPlanLocalFile[]>();
  for (const file of input.local) {
    if (!isSafeGalleryName(file.name) || !Number.isSafeInteger(file.size) || file.size < 0) continue;
    exact.set(file.name, file);
    const key = looseKey(file.name);
    loose.set(key, [...(loose.get(key) ?? []), file]);
  }

  const plan: GalleryPlan = {
    uploads: [],
    downloads: [],
    missingEverywhere: [],
    unsafeNames: [],
    staleTemps: [],
    truncatedHashFinals: [],
    finals,
  };

  const seen = new Set<string>();
  for (const name of input.referenced) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (!isSyncableGalleryName(name)) {
      plan.unsafeNames.push(name);
      continue;
    }
    const local = findLocal(name, exact, loose);
    const cloudName = matchCloudName(name, cloudNames);
    if (local && cloudName === null) {
      plan.uploads.push({
        name,
        localName: local.name,
        localSize: local.size,
        cloudName: galleryCloudName(local.name),
        expectedCloudSize: encryptedSize(local.size),
      });
    } else if (!local && cloudName !== null) {
      plan.downloads.push({ name, cloudName, cloudSize: finals.get(cloudName)?.size ?? null });
    } else if (!local) {
      plan.missingEverywhere.push(name);
    } else if (cloudName !== null) {
      // 兩邊都有：只檢查「一模一樣的雲端檔名、內容雜湊名、比應有的小」這一種（之前直接 PUT 傳到一半）
      const final = finals.get(cloudName);
      const hashName = parseContentHashName(local.name);
      const expectedSize = encryptedSize(local.size);
      if (final && cloudName === galleryCloudName(local.name) && hashName && final.size !== null && final.size < expectedSize) {
        plan.truncatedHashFinals.push({
          name,
          localName: local.name,
          cloudName,
          cloudSize: final.size,
          expectedSize,
          hash16: hashName.hash16,
        });
      }
    }
  }

  for (const temp of temps) {
    if (temp.deviceId !== input.deviceId || temp.lastModified === null) continue;
    if (input.now - temp.lastModified <= STALE_TEMP_MS) continue;
    plan.staleTemps.push({ path: `${GALLERY_DIR}${temp.fileName}`, cloudName: temp.cloudName, lastModified: temp.lastModified });
  }
  return plan;
}
