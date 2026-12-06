// 圖庫圖片的名稱規則（手機版第 5 階段，第 5 階段計畫的 D2～D6、D20）。
// 電腦主程序、畫面、手機畫面共用，所以不用 Node 的 path（UTF-8 長度也自己算）。
//
// 幾種「名稱」不要搞混：
// - 圖庫檔名（name）：圖庫資料夾裡的檔名，例如 'cat.jpg'、'IMG_1-0123456789abcdef.jpg'。
// - 資料裡的路徑（ref）：資料存的是 'gallery\檔名'（反斜線，電腦版一直這樣存）；也認得 'gallery/檔名'。
// - 雲端檔名（cloudName）：圖庫檔名把 % # ? ~ 和前後空白換成 ~XX 之後的樣子（D5），
//   雲端上的正式檔是 '/LifeSync/gallery/<cloudName>.e2ee'（src/sync/cloudLayout.ts）。

// ── 路徑的最後一段（D20）────────────────────────────────────────────────────────

/**
 * 路徑的最後一段：'/' 和 '\' 都當分隔符號，結尾多出來的分隔符號不算。
 * 'gallery\cat.jpg' → 'cat.jpg'；'D:/圖片/貓/' → '貓'；'cat.jpg' → 'cat.jpg'；'' 或全是分隔符號 → ''。
 */
export function lastPathSegment(p: string): string {
  const parts = p.split(/[\\/]/);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i] !== '') return parts[i];
  }
  return '';
}

// ── 圖庫檔名安不安全 ─────────────────────────────────────────────────────────────

/** 圖庫檔名最多幾個位元組（UTF-8） */
export const MAX_GALLERY_NAME_BYTES = 200;

/** 下載中的暫存檔副檔名（和 electron/galleryFiles.ts 的 DOWNLOAD_TMP_EXT 相同） */
const DOWNLOAD_TMP_EXT = '.download.tmp';

// 以下兩條和 electron/galleryFiles.ts 的 toSafeLocalName 完全相同（tests/galleryNames.test.ts 比對兩邊結果）。
// Windows 不允許出現在檔名中的字元，以及控制字元（0x00-0x1F、0x7F）
// eslint-disable-next-line no-control-regex -- 就是要擋控制字元
const FORBIDDEN_NAME_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/;
// Windows 保留的裝置名稱（CON、NUL、COM1…），不論有沒有副檔名都不能當檔名
const RESERVED_DEVICE_NAMES = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** 字串用 UTF-8 存要幾個位元組（落單的代理字元照 TextEncoder 的做法算成 3 個位元組的替代字元） */
export function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

/**
 * 能不能當圖庫檔名（寫進圖庫資料夾、上傳、下載都先用這個檢查）。
 * 規則和舊的「下載圖庫」（electron/galleryFiles.ts 的 toSafeLocalName）去掉 .e2ee 之後完全相同，另外限制長度：
 * - 不可以是空字串、'.'、'..'
 * - 不可以有 '/'、'\'、Windows 不允許的 < > : " | ? *、控制字元（0x00-0x1F、0x7F）
 * - 不可以是 Windows 保留的裝置名稱（CON、NUL、COM1、LPT¹… 不分大小寫，有沒有副檔名都算）
 * - 不可以以 '.download.tmp' 結尾（下載中的暫存檔）
 * - UTF-8 最多 200 個位元組
 * 注意：和 toSafeLocalName 一樣允許 # % ~、空白、結尾的 '.'（Windows 存檔時會自動去掉結尾的 '.' 和空白，見交接說明）。
 */
export function isSafeGalleryName(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  if (name === '' || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\')) return false;
  if (FORBIDDEN_NAME_CHARS.test(name)) return false;
  if (RESERVED_DEVICE_NAMES.test(name)) return false;
  if (name.endsWith(DOWNLOAD_TMP_EXT)) return false;
  return utf8ByteLength(name) <= MAX_GALLERY_NAME_BYTES;
}

// ── 資料裡的路徑 ───────────────────────────────────────────────────────────────

const GALLERY_REF_RE = /^gallery[\\/]([^\\/]+)$/;

/**
 * 資料裡的路徑是圖庫圖片時，回傳圖庫檔名：'gallery\cat.jpg'、'gallery/cat.jpg' → 'cat.jpg'。
 * 不是圖庫圖片（絕對路徑、子資料夾、'Gallery\'、空檔名…）時回傳 null。
 * 只看形狀、不檢查安不安全：拿到的名稱要再用 isSafeGalleryName 檢查（同步時不安全的會列成 unsafe）。
 */
export function galleryNameOf(ref: unknown): string | null {
  if (typeof ref !== 'string') return null;
  const m = GALLERY_REF_RE.exec(ref);
  return m ? m[1] : null;
}

/** 圖庫檔名 → 資料裡要存的路徑 'gallery\<檔名>'（反斜線，和電腦版一樣）；名稱不安全時丟 RangeError */
export function galleryRef(name: string): string {
  if (!isSafeGalleryName(name)) throw new RangeError(`不能當圖庫檔名：${name}`);
  return `gallery\\${name}`;
}

/**
 * 是不是指向電腦上某個位置的絕對路徑（舊卡池直接指向原始資料夾的圖片）：
 * 'C:\…'、'C:/…'、'C:…'（磁碟機開頭）、'\\server\…' 和 '\…'、'/…'。這種路徑不同步，手機上顯示「這張圖片只在電腦上」。
 */
export function isAbsoluteImagePath(p: unknown): boolean {
  if (typeof p !== 'string' || p === '') return false;
  return /^[A-Za-z]:/.test(p) || p.startsWith('/') || p.startsWith('\\');
}

// ── 用內容雜湊命名的新圖片（D4）────────────────────────────────────────────────

/** 圖庫接受的圖片副檔名（和 electron/galleryFiles.ts 的 IMAGE_EXTENSIONS 相同，小寫） */
export const GALLERY_IMAGE_EXTENSIONS: readonly string[] = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'];

/** 新檔名裡原檔名（不含副檔名）最多留幾個字（以字元算，不會把一個字切成兩半） */
export const CONTENT_HASH_STEM_MAX_CHARS = 40;
/** 新檔名裡內容雜湊（SHA-256 十六進位）留前幾碼 */
export const CONTENT_HASH_LENGTH = 16;
/** 原檔名整理完是空的時候用的名字 */
const EMPTY_STEM = 'image';

// 換成底線的字元：Windows 不允許的 < > : " / \ | ? *、網址裡有特別意思的 % #、雲端檔名的跳脫字元 ~，以及控制字元（C0、DEL、C1）
// eslint-disable-next-line no-control-regex -- 就是要換掉控制字元
const STEM_REPLACE_RE = /[<>:"/\\|?*%#~\u0000-\u001f\u007f-\u009f]/g;
// 前後的空白和點（\s 含全形空白等 Unicode 空白）
const STEM_TRIM_RE = /^[\s.]+|[\s.]+$/g;

/**
 * 整理新圖片檔名的原檔名部分（D4）：
 * 1. 轉成 NFC（組合好的字元，例如「é」不拆成兩個）
 * 2. < > : " / \ | ? * % # ~ 和控制字元換成 '_'
 * 3. 去掉前後的空白和 '.'
 * 4. 只留前 40 個字（以字元算），再去一次前後的空白和 '.'
 * 5. 第一個 '.' 之前是 Windows 保留的裝置名稱（例如 'con.png'）時前面加 '_'，超過 40 字就再切一次：
 *    新檔名 'con.png-<雜湊>.jpg' 的第一個 '.' 之前一樣是 'con'，會被 isSafeGalleryName 擋掉（加不進圖庫、同步不到別台）。
 *    沒有 '.' 的（'con'）不用加，'con-<雜湊>.jpg' 本來就安全
 * 6. 結果是空的就用 'image'
 * 同一個結果再整理一次不會變（parseContentHashName 靠這點認出我們產生的檔名）。
 * 規則和 Kotlin 的 GalleryNames.cleanStem 相同。
 */
export function cleanContentHashStem(stem: string): string {
  let s = stem.normalize('NFC').replace(STEM_REPLACE_RE, '_').replace(STEM_TRIM_RE, '');
  const limit = (t: string) => {
    const chars = Array.from(t);
    return chars.length > CONTENT_HASH_STEM_MAX_CHARS ? chars.slice(0, CONTENT_HASH_STEM_MAX_CHARS).join('').replace(STEM_TRIM_RE, '') : t;
  };
  s = limit(s);
  if (s.includes('.') && RESERVED_DEVICE_NAMES.test(s)) s = limit(`_${s}`);
  return s === '' ? EMPTY_STEM : s;
}

/** 副檔名（可以有或沒有前面的 '.'，不分大小寫）→ 小寫、有 '.' 的圖庫副檔名；不是圖片副檔名時回傳 null */
export function normalizeImageExtension(ext: string): string | null {
  const e = (ext.startsWith('.') ? ext : `.${ext}`).toLowerCase();
  return GALLERY_IMAGE_EXTENSIONS.includes(e) ? e : null;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

/**
 * 新圖片的圖庫檔名：'<整理過的原檔名>-<SHA-256 前 16 碼><小寫副檔名>'，例如 'IMG_20261125-0123456789abcdef.jpg'。
 * 手機加的圖片一律用這個；電腦只在新同步打開時用（D4、D14）。
 * @param stem 原檔名去掉副檔名（例如 'IMG_20261125'）
 * @param sha256hex 圖片內容的 SHA-256（64 碼十六進位，大小寫都可以）
 * @param ext 副檔名（'.JPG'、'png' 都可以），必須是 GALLERY_IMAGE_EXTENSIONS 之一
 * 雜湊或副檔名不對時丟 RangeError。
 */
export function contentHashName(stem: string, sha256hex: string, ext: string): string {
  if (!SHA256_HEX_RE.test(sha256hex)) throw new RangeError(`不是 SHA-256 十六進位：${sha256hex}`);
  const e = normalizeImageExtension(ext);
  if (!e) throw new RangeError(`不是圖庫接受的圖片副檔名：${ext}`);
  return `${cleanContentHashStem(stem)}-${sha256hex.slice(0, CONTENT_HASH_LENGTH).toLowerCase()}${e}`;
}

/** parseContentHashName 的結果 */
export interface ContentHashName {
  /** 整理過的原檔名部分 */
  stem: string;
  /** SHA-256 前 16 碼（小寫） */
  hash16: string;
  /** 小寫副檔名，含 '.' */
  ext: string;
}

// s 旗標：原檔名部分可能有 U+2028、U+2029（整理時不會換掉），沒有的話 . 配對不到，認不出是內容雜湊名
const CONTENT_HASH_NAME_RE = /^(.+)-([0-9a-f]{16})(\.(?:jpg|jpeg|png|gif|webp|bmp|svg))$/s;

/**
 * 認出 contentHashName 產生的檔名；不是的話回傳 null。
 * 原檔名部分必須是整理過的樣子（再整理一次不會變），雜湊必須是小寫 16 碼，副檔名必須是小寫。
 * 注意：舊圖片剛好叫 'xxx-<16 碼小寫十六進位>.png' 時也會被認成這種（電腦版舊的同名改名只加 8 碼，不會撞）。
 */
export function parseContentHashName(name: string): ContentHashName | null {
  const m = CONTENT_HASH_NAME_RE.exec(name);
  if (!m) return null;
  const [, stem, hash16, ext] = m;
  if (cleanContentHashStem(stem) !== stem) return null;
  return { stem, hash16, ext };
}

// ── 雲端檔名（D5）─────────────────────────────────────────────────────────────

/** 雲端檔名的跳脫字元 */
const ESCAPE = '~';
// 一定要跳脫的字元：新同步的路徑檢查（src/shared/syncDav.ts 的 normalizeSyncDavPath）不准 % ? #，~ 是跳脫字元本身
const ALWAYS_ESCAPE = new Set(['%', '#', '?', ESCAPE]);

/** 一個字（code point）→ '~XX~XX…'（UTF-8 每個位元組一組，大寫十六進位） */
function escapeChar(ch: string): string {
  // encodeURIComponent 會把字轉成 UTF-8 的 %XX；ASCII 的英數字和 -_.!~*'() 不會轉，那些自己處理
  const cp = ch.codePointAt(0) as number;
  if (cp < 0x80) return ESCAPE + cp.toString(16).toUpperCase().padStart(2, '0');
  return encodeURIComponent(ch).replace(/%/g, ESCAPE);
}

/**
 * 圖庫檔名 → 雲端檔名：% # ? ~ 和開頭、結尾的空白（String.prototype.trim 會去掉的那些，含全形空白）
 * 換成 '~XX'（UTF-8 十六進位、大寫；'~' → '~7E'，' ' → '~20'），其他字照舊。
 * 這樣換出來的雲端檔名加上 '.e2ee' 一定過得了新同步的路徑檢查，不用放寬它（D5、A10）。
 * 換回來用 galleryNameFromCloud。名稱不安全（isSafeGalleryName）時丟 RangeError。
 */
export function galleryCloudName(name: string): string {
  if (!isSafeGalleryName(name)) throw new RangeError(`不能當圖庫檔名：${name}`);
  const chars = Array.from(name);
  const lead = chars.findIndex((ch) => ch.trim() !== '');
  // 名稱全是空白時（舊規則允許），每個字都算開頭的空白，全部跳脫
  const first = lead === -1 ? chars.length : lead;
  let last = chars.length - 1;
  while (last >= first && chars[last].trim() === '') last--;
  return chars
    .map((ch, i) => (i < first || i > last || ALWAYS_ESCAPE.has(ch) ? escapeChar(ch) : ch))
    .join('');
}

/**
 * 雲端檔名 → 圖庫檔名（galleryCloudName 的反向）。
 * 只認 galleryCloudName 產生得出來的寫法（換回去再換一次要一模一樣，例如 '~7e' 小寫、'~41' 都不認），
 * 所以兩個不同的雲端檔名不會換成同一個圖庫檔名。認不得或換出來不安全時回傳 null。
 */
export function galleryNameFromCloud(cloudName: string): string | null {
  if (cloudName === '') return null;
  let name: string;
  try {
    // 先把 ~XX 換成 %XX 再用 decodeURIComponent 解 UTF-8；原本的 % 在雲端檔名裡一定是跳脫過的，出現就不是我們的
    if (cloudName.includes('%')) return null;
    if (/~(?![0-9A-F]{2})/.test(cloudName)) return null;
    name = decodeURIComponent(cloudName.replace(/~/g, '%'));
  } catch {
    return null;
  }
  if (!isSafeGalleryName(name)) return null;
  return galleryCloudName(name) === cloudName ? name : null;
}

/** 比對雲端檔名時用的寫法：NFC、小寫 */
const looseKey = (s: string): string => s.normalize('NFC').toLowerCase();

/**
 * 資料要的圖庫檔名 name，在雲端是哪個檔（D6）：
 * 1. 有一模一樣的（galleryCloudName(name)）就用它
 * 2. 否則找換回圖庫檔名後、轉 NFC 和小寫相同的；剛好一個才用（例如 'Cat.JPG' 找到 'cat.jpg'）
 * 都沒有、或第 2 步有好幾個時回傳 null。下載時存成 name（資料要的名字），不是雲端的寫法。
 * @param cloudNames 雲端正式檔的雲端檔名（parseGalleryDirName 的 final 的 cloudName，不含 .e2ee）
 * @returns 要下載的雲端檔名
 */
export function matchCloudName(name: string, cloudNames: readonly string[]): string | null {
  if (!isSafeGalleryName(name)) return null;
  const exact = galleryCloudName(name);
  if (cloudNames.includes(exact)) return exact;
  const key = looseKey(name);
  const found = new Set<string>();
  for (const cloudName of cloudNames) {
    const decoded = galleryNameFromCloud(cloudName);
    if (decoded !== null && looseKey(decoded) === key) found.add(cloudName);
  }
  return found.size === 1 ? [...found][0] : null;
}

// ── 資料用到哪些圖庫圖片（D2）──────────────────────────────────────────────────

type LooseRecord = Record<string, unknown>;

/**
 * 資料用到的圖庫檔名（不重複，照第一次出現的順序）：
 * - 卡池（lotteryPrizes 每個稀有度的清單）裡的單張圖片（type 'image' 的 content）和圖庫（type 'image-pool' 的 content 陣列）
 * - 抽卡紀錄（rewardHistory）裡的圖片（prize.type 'image' 的 content）
 * 只收 'gallery\<檔名>' 或 'gallery/<檔名>'；絕對路徑和其他形狀的不收。
 * 不檢查安不安全（同 galleryNameOf），呼叫端再用 isSafeGalleryName 分出不安全的。
 * @param data 目前的資料；格式不確定（可能是舊檔或壞掉的），每一層都先檢查
 */
export function referencedGalleryNames(data: unknown): string[] {
  const names = new Set<string>();
  const add = (ref: unknown) => {
    const name = galleryNameOf(ref);
    if (name !== null) names.add(name);
  };
  if (!data || typeof data !== 'object') return [];
  const loose = data as LooseRecord; // 已確認是物件；下面每個欄位都先檢查型別才用

  const pools = loose.lotteryPrizes;
  if (pools && typeof pools === 'object') {
    for (const list of Object.values(pools as LooseRecord)) {
      if (!Array.isArray(list)) continue;
      for (const prize of list as Array<LooseRecord | null | undefined>) { // 陣列內容不確定，每筆都用 ?. 讀
        if (prize?.type === 'image') add(prize.content);
        else if (prize?.type === 'image-pool' && Array.isArray(prize.content)) prize.content.forEach(add);
      }
    }
  }

  if (Array.isArray(loose.rewardHistory)) {
    for (const record of loose.rewardHistory as Array<{ prize?: LooseRecord | null } | null | undefined>) {
      if (record?.prize?.type === 'image') add(record.prize.content);
    }
  }
  return [...names];
}

// ── 加密後的大小 ──────────────────────────────────────────────────────────────

/**
 * 圖片加密後多幾個位元組：salt 16 + iv 12 + AES-GCM 驗證碼 16 = 44（AES-GCM 的密文和原文一樣長）。
 * 格式見 electron/galleryCrypto.ts、android/.../gallery/GalleryCrypto.kt、src/utils/crypto.ts（三邊相同）。
 */
export const ENCRYPTED_OVERHEAD_BYTES = 44;

/** 原圖 n 個位元組，雲端上的 .e2ee 應該是幾個位元組（上傳完用來檢查有沒有傳完整，D3） */
export function encryptedSize(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`大小不正確：${n}`);
  return n + ENCRYPTED_OVERHEAD_BYTES;
}
