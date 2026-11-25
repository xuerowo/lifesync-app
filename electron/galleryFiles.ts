import path from 'path';
import fs from 'fs/promises';
import { createReadStream, constants as fsConstants } from 'fs';
import type { Stats } from 'fs';
import crypto from 'crypto';
import type { GalleryError } from '../src/types/electronApi.ts';
import { nodeError } from './nodeError.ts';
import { contentHashName, isSafeGalleryName, normalizeImageExtension } from '../src/shared/galleryNames.ts';

/** 雲端加密檔的副檔名 */
export const ENCRYPTED_EXT = '.e2ee';

/** 下載中的暫存檔副檔名；寫完才改成正式檔名，避免中斷時留下半截檔 */
export const DOWNLOAD_TMP_EXT = '.download.tmp';

/** 回傳給畫面的錯誤明細最多幾筆 */
export const MAX_ERROR_DETAILS = 20;

// Windows 不允許出現在檔名中的字元，以及控制字元（0x00-0x1F、0x7F）
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/;

// Windows 保留的裝置名稱（CON、NUL、COM1…），不論有沒有副檔名都不能當檔名
const RESERVED_DEVICE_NAMES = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * 把雲端上的檔名（例如 `photo.png.e2ee`）轉成可以安全寫進圖庫的本地檔名。
 *
 * - 只去掉「結尾」的 `.e2ee`：`a.e2ee.e2ee` → `a.e2ee`
 * - 名稱不安全時回傳 null：空字串、`.`、`..`、含 `/` 或 `\`、
 *   含 Windows 不允許的字元 `<>:"|?*`、含控制字元、Windows 保留裝置名稱、
 *   或是下載暫存檔的名稱
 *
 * @param remoteBasename 雲端檔名（已由 webdav 套件解碼）
 */
export function toSafeLocalName(remoteBasename: unknown): string | null {
  if (typeof remoteBasename !== 'string') return null;

  const name = remoteBasename.endsWith(ENCRYPTED_EXT)
    ? remoteBasename.slice(0, -ENCRYPTED_EXT.length)
    : remoteBasename;

  if (name === '' || name === '.' || name === '..') return null;
  if (name.includes('/') || name.includes('\\')) return null;
  if (FORBIDDEN_CHARS.test(name)) return null;
  if (RESERVED_DEVICE_NAMES.test(name)) return null;
  if (name.endsWith(DOWNLOAD_TMP_EXT)) return null;

  return name;
}

/**
 * 把檔名接在資料夾後面，並確認結果就在該資料夾「正下方」。
 * 不是的話回傳 null（多一層防護，避免檔案寫到資料夾以外）。
 *
 */
export function resolveInsideDir(dir: string, name: string): string | null {
  const root = path.resolve(dir);
  const target = path.resolve(root, name);
  if (path.dirname(target) !== root) return null;
  if (target === root) return null;
  return target;
}

/** 允許讀取的圖片副檔名（與掃描卡池資料夾時篩選的格式相同） */
export const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'];

/** 檔名（或路徑）的副檔名是不是允許的圖片格式，不分大小寫 */
export function hasImageExtension(filePath: unknown): boolean {
  if (typeof filePath !== 'string') return false;
  return IMAGE_EXTENSIONS.includes(path.extname(filePath).toLowerCase());
}

/**
 * 決定「讀圖片」功能實際要讀哪個檔案；不允許讀的就回傳 null。
 *
 * - 一律只讀圖片副檔名的檔案（不論相對或絕對路徑）。
 * - 相對路徑（例如圖庫的 `gallery\a.png`）以資料資料夾為基準，
 *   解析後必須仍在資料資料夾裡面，不能用 `..` 跳出去。
 * - 絕對路徑（舊卡池直接指向原始資料夾的圖片）照常允許。
 *
 * @param dataDir 資料資料夾
 * @param filePath 畫面傳來的路徑
 * @returns 要讀取的絕對路徑
 */
export function resolveImageReadPath(dataDir: string, filePath: unknown): string | null {
  if (typeof filePath !== 'string' || filePath === '' || filePath.includes('\0')) return null;
  if (!hasImageExtension(filePath)) return null;

  if (path.isAbsolute(filePath)) return path.resolve(filePath);

  const root = path.resolve(dataDir);
  const target = path.resolve(root, filePath);
  const rel = path.relative(root, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return target;
}

/** 還沒確認格式的資料：欄位都是 unknown，用之前要先檢查 */
type LooseRecord = Record<string, unknown>;

/** target 是不是在 root 資料夾裡面（不含 root 本身）；Windows 上不分大小寫 */
function isInsideDir(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const samePath = (a: string, b: string) =>
  process.platform === 'win32'
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);

const absoluteString = (v: unknown): v is string => typeof v === 'string' && v !== '' && !v.includes('\0') && path.isAbsolute(v);

/**
 * 目前的資料裡，有哪些「資料資料夾以外」的圖片位置是程式自己在用的。
 * - 資料夾：圖庫同步區填的 rewardFolderPath，以及每個圖庫卡池（image-pool）的 folderPath
 * - 單一檔案：卡池裡的圖片路徑，和抽獎紀錄（rewardHistory）裡的圖片路徑
 *   （卡池刪掉後，舊的抽獎紀錄仍指向原本的圖片）
 * 只收絕對路徑；相對路徑一律以資料資料夾為基準，另外處理。
 *
 * @param data 目前的資料。可能是畫面剛存進來、還沒經過 normalizeData 的內容，所以每一層都先檢查
 */
export function collectReferencedImageLocations(data: unknown): { dirs: string[]; files: string[] } {
  const dirs: string[] = [];
  const files: string[] = [];
  if (!data || typeof data !== 'object') return { dirs, files };
  const loose = data as LooseRecord; // 已確認是物件；下面每個欄位都先檢查型別才用

  if (absoluteString(loose.rewardFolderPath)) dirs.push(loose.rewardFolderPath);

  const prizes = loose.lotteryPrizes && typeof loose.lotteryPrizes === 'object' ? loose.lotteryPrizes : {};
  for (const list of Object.values(prizes)) {
    if (!Array.isArray(list)) continue;
    for (const prize of list as Array<LooseRecord | null | undefined>) { // 陣列內容不確定，每筆都用 ?. 讀
      if (prize?.type !== 'image-pool') continue;
      if (absoluteString(prize.folderPath)) dirs.push(prize.folderPath);
      if (Array.isArray(prize.content)) {
        for (const p of prize.content) if (absoluteString(p)) files.push(p);
      }
    }
  }

  if (Array.isArray(loose.rewardHistory)) {
    for (const record of loose.rewardHistory as Array<{ prize?: LooseRecord | null } | null | undefined>) { // 同上，每筆都用 ?. 讀
      if (record?.prize?.type === 'image' && absoluteString(record.prize.content)) files.push(record.prize.content);
    }
  }
  return { dirs, files };
}

/**
 * 開發伺服器（瀏覽器模式的 server.ts）讀圖片時，實際要讀哪個檔案；不允許的回傳 null。
 *
 * 比 resolveImageReadPath 嚴格：除了只讀圖片檔，絕對路徑還必須在
 * 資料資料夾（含圖庫）裡，或是目前資料裡卡池用到的資料夾／圖片（見 collectReferencedImageLocations）。
 * 這樣瀏覽器模式的獎品圖片照常顯示，但不能拿它讀電腦上任意位置的圖片。
 *
 * Electron 的讀圖功能（read-image-base64）不用這個：安裝版的抽獎紀錄裡有指向原始資料夾的絕對路徑，必須照常能讀。
 *
 * @param dataDir 資料資料夾
 * @param filePath 畫面傳來的路徑
 * @param data 伺服器目前的資料（還沒讀成功時傳 null，只允許資料資料夾）
 */
export function resolveDevServerImagePath(dataDir: string, filePath: unknown, data: unknown): string | null {
  const target = resolveImageReadPath(dataDir, filePath);
  if (!target) return null;
  if (isInsideDir(dataDir, target)) return target;

  const { dirs, files } = collectReferencedImageLocations(data);
  if (dirs.some((dir) => isInsideDir(dir, target))) return target;
  if (files.some((file) => samePath(file, target))) return target;
  return null;
}

/** 計算檔案內容的 sha256（十六進位字串），用串流讀取以免大檔吃光記憶體 */
export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 同名檔案的內容不同、改用的檔名最多試幾次 */
const MAX_NAME_ATTEMPTS = 100;

/**
 * 把一張圖片複製進圖庫，且不蓋掉圖庫裡原有的同名圖片。
 *
 * 1. 圖庫裡沒有同名檔案：直接複製。
 * 2. 有同名檔案而且內容相同（先比大小，再比 sha256）：直接沿用，不再複製。
 * 3. 有同名檔案但內容不同：改用 `<原檔名>-<內容 sha256 前 8 碼><副檔名>`；
 *    該名稱也存在時，內容相同就沿用，不同就再加上 `-2`、`-3`…（幾乎不會發生）。
 *
 * 複製時使用「目標已存在就失敗」的模式，所以絕不會覆寫圖庫裡的檔案。
 * 副檔名不是圖片（IMAGE_EXTENSIONS）的檔案一律拒絕，丟出 code 為 NOT_IMAGE 的錯誤。
 *
 * @param sourcePath 原始圖片的路徑
 * @param galleryDir 圖庫資料夾（需已存在）
 * @returns name 是圖庫裡實際使用的檔名；reused 表示沿用了內容相同的既有檔案
 */
export async function copyImageIntoGallery(
  sourcePath: string,
  galleryDir: string,
): Promise<{ name: string; targetPath: string; reused: boolean }> {
  // 只複製圖片檔（和讀圖片、掃描卡池資料夾用同一份副檔名清單）：
  // 畫面傳來的路徑不一定是掃描結果，不能讓任意檔案（例如 .exe、.json）被複製進圖庫
  if (!hasImageExtension(sourcePath) || sourcePath.includes('\0')) {
    throw Object.assign(new Error(`不是允許的圖片格式，不加入圖庫：${sourcePath}`), { code: 'NOT_IMAGE' });
  }
  const baseName = path.basename(sourcePath);
  const ext = path.extname(baseName);
  const stem = baseName.slice(0, baseName.length - ext.length);

  let sourceStat: Stats | null = null;
  let sourceHash: string | null = null;
  const getSourceHash = async (): Promise<string> => (sourceHash ??= await sha256File(sourcePath));

  const hasSameContent = async (targetPath: string) => {
    sourceStat ??= await fs.stat(sourcePath);
    const targetStat = await fs.stat(targetPath);
    if (!targetStat.isFile() || targetStat.size !== sourceStat.size) return false;
    return (await sha256File(targetPath)) === (await getSourceHash());
  };

  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt++) {
    let name = baseName;
    if (attempt > 0) {
      const shortHash = (await getSourceHash()).slice(0, 8);
      name = attempt === 1 ? `${stem}-${shortHash}${ext}` : `${stem}-${shortHash}-${attempt}${ext}`;
    }
    const targetPath = path.join(galleryDir, name);

    try {
      await fs.copyFile(sourcePath, targetPath, fsConstants.COPYFILE_EXCL);
      return { name, targetPath, reused: false };
    } catch (error) {
      if (nodeError(error).code !== 'EEXIST') throw error;
    }

    if (await hasSameContent(targetPath)) {
      return { name, targetPath, reused: true };
    }
  }
  throw new Error(`圖庫裡同名的檔案太多，無法加入 ${baseName}`);
}

// ── 新同步用：不覆蓋地放進圖庫（第 5 階段計畫 D3、D4、D11、D14）─────────────

/**
 * 圖庫裡的暫存檔名：'.<用途>-<16 碼亂數>.download.tmp'。
 * 一律以 DOWNLOAD_TMP_EXT 結尾，所以舊的上傳圖庫（cloudManager.ts）、isSafeGalleryName、新同步的清單都會略過它；
 * 名字很短，和原檔名無關，不會因為原檔名太長而超過路徑長度。
 */
export function galleryTempName(purpose: 'import' | 'download'): string {
  return `.${purpose}-${crypto.randomBytes(8).toString('hex')}${DOWNLOAD_TMP_EXT}`;
}

/**
 * 新同步和完整備份 zip 在圖庫裡用的暫存檔名：galleryTempName 的 '.import-…'、'.download-…'，
 * 和 electron/backupZip.ts 解 zip 用的 '.zip-restore-…'（都是 16 碼小寫十六進位）。
 */
const GALLERY_TEMP_RE = /^\.(?:import|download|zip-restore)-[0-9a-f]{16}\.download\.tmp$/;

/**
 * 清掉圖庫裡上次當機或被強制結束時留下的暫存檔（第 5 階段計畫修訂 C7、C9）。
 * 只在程式啟動、還沒有任何圖庫動作時呼叫（main.ts，新同步打開時）：那時這些暫存檔一定沒人在用。
 * 只刪名字完全符合上面樣式的一般檔案，其他檔案一概不碰。圖庫資料夾不存在時什麼都不做。不丟錯，回傳刪了幾個。
 */
export async function removeLeftoverGalleryTemps(galleryDir: string): Promise<number> {
  let names: string[];
  try {
    const entries = await fs.readdir(galleryDir, { withFileTypes: true });
    names = entries.filter((entry) => entry.isFile() && GALLERY_TEMP_RE.test(entry.name)).map((entry) => entry.name);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const filePath = resolveInsideDir(galleryDir, name);
    if (!filePath) continue;
    try {
      await fs.rm(filePath);
      removed++;
    } catch (error) {
      console.warn('[gallery] 清不掉上次留下的暫存檔:', name, nodeError(error).message);
    }
  }
  return removed;
}

// 不支援硬連結的磁碟（FAT、部分網路磁碟）會回這些；這時改用「已存在就失敗」的複製
const NO_HARD_LINK_CODES = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV', 'EINVAL', 'EISDIR', 'EMLINK']);

/**
 * 把寫好的暫存檔放到正式檔名，正式檔已經存在就不放（絕不覆蓋），回傳 false。
 * 先試硬連結（一步到位，當機也不會留下寫一半的正式檔）；磁碟不支援時改用 copyFile(..., COPYFILE_EXCL)。
 * 不管成功與否都不刪暫存檔，由呼叫端在 finally 刪。
 */
export async function placeFileExclusive(tempPath: string, finalPath: string): Promise<boolean> {
  try {
    await fs.link(tempPath, finalPath);
    return true;
  } catch (error) {
    const code = nodeError(error).code ?? '';
    if (code === 'EEXIST') return false;
    if (!NO_HARD_LINK_CODES.has(code)) throw error;
  }
  try {
    await fs.copyFile(tempPath, finalPath, fsConstants.COPYFILE_EXCL);
    return true;
  } catch (error) {
    if (nodeError(error).code === 'EEXIST') return false;
    throw error;
  }
}

/** 把檔案內容確實寫到磁碟上（放到正式檔名之前做，斷電也不會留下空的正式檔） */
async function fsyncFile(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * 新同步打開時把一張圖片放進圖庫（D4、D14）：檔名用內容雜湊 '<整理過的原檔名>-<SHA-256 前 16 碼><小寫副檔名>'
 * （src/shared/galleryNames.ts 的 contentHashName），所以同一張圖不管從哪台加，名字都一樣。
 *
 * 1. 先把原圖複製成圖庫裡的暫存檔，雜湊算的是暫存檔（真的會放進圖庫的內容；複製途中原圖被改也不會對不上）
 * 2. 圖庫裡已經有同名檔案而且大小一樣：沿用（reused: true），暫存檔刪掉
 * 3. 同名但大小不一樣（幾乎不可能，除非那個檔壞了）：不覆蓋，丟出 code 為 NAME_CONFLICT 的錯誤
 * 4. 沒有：放到正式檔名（placeFileExclusive，絕不覆蓋）
 *
 * 新同步沒打開時照舊用 copyImageIntoGallery（保留原檔名），這個函式不改它。
 * 副檔名不是圖片的一律拒絕，丟出 code 為 NOT_IMAGE 的錯誤（同 copyImageIntoGallery）。
 *
 * @param sourcePath 原始圖片的路徑
 * @param galleryDir 圖庫資料夾（需已存在）
 * @returns 回傳格式和 copyImageIntoGallery 相同，sync-images 可以直接換用
 */
export async function copyImageIntoGalleryByContent(
  sourcePath: string,
  galleryDir: string,
): Promise<{ name: string; targetPath: string; reused: boolean }> {
  if (!hasImageExtension(sourcePath) || sourcePath.includes('\0')) {
    throw Object.assign(new Error(`不是允許的圖片格式，不加入圖庫：${sourcePath}`), { code: 'NOT_IMAGE' });
  }
  const baseName = path.basename(sourcePath);
  const rawExt = path.extname(baseName);
  const ext = normalizeImageExtension(rawExt);
  if (!ext) throw Object.assign(new Error(`不是允許的圖片格式，不加入圖庫：${sourcePath}`), { code: 'NOT_IMAGE' });
  const stem = baseName.slice(0, baseName.length - rawExt.length);

  const tempPath = resolveInsideDir(galleryDir, galleryTempName('import'));
  if (!tempPath) throw new Error(`圖庫資料夾不正確：${galleryDir}`);
  try {
    await fs.copyFile(sourcePath, tempPath, fsConstants.COPYFILE_EXCL);
    await fsyncFile(tempPath);
    const size = (await fs.stat(tempPath)).size;
    const name = contentHashName(stem, await sha256File(tempPath), ext);
    const targetPath = resolveInsideDir(galleryDir, name);
    // contentHashName 產生的名字一定安全；這裡再擋一次，萬一規則改了也不會寫到圖庫以外
    if (!targetPath || !isSafeGalleryName(name)) throw new Error(`產生的圖庫檔名不安全：${name}`);

    const sameSizeExisting = async (): Promise<boolean> => {
      const existing = await fs.lstat(targetPath);
      if (existing.isFile() && existing.size === size) return true;
      throw Object.assign(new Error(`圖庫裡已經有同名但內容不同的檔案，不覆蓋：${name}`), { code: 'NAME_CONFLICT' });
    };

    try {
      if (await sameSizeExisting()) return { name, targetPath, reused: true };
    } catch (error) {
      if (nodeError(error).code !== 'ENOENT') throw error;
    }
    if (await placeFileExclusive(tempPath, targetPath)) return { name, targetPath, reused: false };
    // 剛好有別的動作同時放了同名檔：照第 2、3 步判斷
    await sameSizeExisting();
    return { name, targetPath, reused: true };
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

/**
 * 記錄一筆失敗明細（最多 MAX_ERROR_DETAILS 筆）
 */
export function pushError(errors: GalleryError[], name: string, reason: string): void {
  if (errors.length < MAX_ERROR_DETAILS) {
    errors.push({ name, reason });
  }
}
