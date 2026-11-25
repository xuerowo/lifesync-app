// 還原完整備份時，把備份資料夾裡的 gallery\ 圖片複製回圖庫（electron/main.ts 的 import-full-backup）。
// 獨立成一個檔案，才能不開 Electron、直接用暫存資料夾測試（tests/backupGallery.test.ts）。
//
// 以前整段包在一個 try 裡，只要一張出錯（例如備份裡有子資料夾、檔案被鎖住），
// 就當成「備份裡沒有圖庫」、後面的圖片全部不複製，畫面卻說圖片都已複製。現在：
// - 備份裡沒有 gallery 資料夾：正常，不算錯（只匯出資料檔的舊備份、或沒有圖片時）。
// - 只複製檔案，子資料夾略過（匯出時只會放檔案；圖庫本身也沒有子資料夾）。
// - 一張失敗就記下來，繼續複製下一張；最後回報複製了幾張、失敗幾張和前幾筆原因。
//
// overwrite（預設 true，和以前一樣同名的直接蓋掉）：
// 新同步打開時 main.ts 傳 false（第 5 階段計畫 D17）：圖庫裡已經有同名的絕不蓋掉——
// 內容相同就略過（skippedSame），不同就保留本機的、名稱記進 conflicts。
// 新加的圖片先複製成圖庫裡的暫存檔，再用「已存在就失敗」的方式放到正式檔名，中途當掉也不會留下寫一半的圖。

import fs from 'fs/promises';
import path from 'path';
import { galleryTempName, placeFileExclusive, pushError, resolveInsideDir, sha256File } from './galleryFiles.ts';
import { nodeError } from './nodeError.ts';
import { describeFileError } from '../src/shared/errorMessages.ts';
import type { BackupGalleryRestore, CloudProgress } from '../src/types/electronApi.ts';

export interface RestoreBackupGalleryOptions {
  /** 每張複製前呼叫；回傳 true 就停下來（使用者按了取消） */
  shouldAbort?: () => boolean;
  /** 每張開始複製時呼叫，用來更新畫面上的進度 */
  onProgress?: (progress: CloudProgress) => void;
  /** 圖庫裡已經有同名的要不要蓋掉；預設 true（新同步沒打開時照舊）。false 時回傳值多 skippedSame、conflicts */
  overwrite?: boolean;
}

/** 不覆蓋時，一張圖片的處理結果 */
type KeepResult = 'copied' | 'same' | 'conflict';

/** 不覆蓋地放一張：沒有就放進去；已經有就比對內容（不寫） */
async function copyWithoutOverwrite(srcFile: string, destDir: string, name: string): Promise<KeepResult> {
  const finalPath = resolveInsideDir(destDir, name);
  if (!finalPath) throw new Error(`檔名不能放進圖庫：${name}`);

  const compareExisting = async (): Promise<KeepResult> => {
    const [local, source] = await Promise.all([fs.lstat(finalPath), fs.stat(srcFile)]);
    if (!local.isFile() || local.size !== source.size) return 'conflict';
    return (await sha256File(finalPath)) === (await sha256File(srcFile)) ? 'same' : 'conflict';
  };

  try {
    await fs.lstat(finalPath);
    return await compareExisting();
  } catch (error) {
    if (nodeError(error).code !== 'ENOENT') throw error;
  }

  const tempPath = resolveInsideDir(destDir, galleryTempName('import'));
  if (!tempPath) throw new Error(`圖庫資料夾不正確：${destDir}`);
  try {
    await fs.copyFile(srcFile, tempPath);
    if (await placeFileExclusive(tempPath, finalPath)) return 'copied';
    // 剛剛還沒有、現在有了（或 Windows 上只差大小寫的同名檔）：一樣不蓋掉
    return await compareExisting();
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

/**
 * 把 srcDir（備份裡的 gallery 資料夾）裡的檔案複製到 destDir（圖庫）。
 * overwrite true（預設）時同名的會被蓋掉；false 時絕不蓋掉（見檔案開頭）。
 * destDir 要先建立好。這個函式不會丟出錯誤：所有問題都寫在回傳值裡。
 */
export async function restoreBackupGallery(
  srcDir: string,
  destDir: string,
  { shouldAbort = () => false, onProgress, overwrite = true }: RestoreBackupGalleryOptions = {},
): Promise<BackupGalleryRestore & { aborted: boolean }> {
  const result: BackupGalleryRestore & { aborted: boolean } = {
    found: true, total: 0, copied: 0, failed: 0, errors: [], listError: null, aborted: false,
  };
  // 不覆蓋時才有這兩個欄位（新同步沒打開時回傳格式和以前完全一樣）
  const kept = overwrite ? null : { skippedSame: 0, conflicts: [] as string[] };
  if (kept) Object.assign(result, kept);

  let files: string[];
  try {
    const entries = await fs.readdir(srcDir, { withFileTypes: true });
    files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch (error) {
    const { code } = nodeError(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // 備份裡沒有圖庫資料夾：沒有圖片要複製，不算錯
      result.found = false;
      return result;
    }
    // 資料夾在，但讀不到（例如沒有權限）：一張都沒辦法複製，要讓使用者知道
    result.listError = describeFileError(error);
    return result;
  }

  result.total = files.length;
  for (let i = 0; i < files.length; i++) {
    if (shouldAbort()) {
      result.aborted = true;
      break;
    }
    const file = files[i];
    onProgress?.({ current: i + 1, total: files.length, message: `正在還原圖庫：${file}` });
    try {
      if (!kept) {
        await fs.copyFile(path.join(srcDir, file), path.join(destDir, file));
        result.copied++;
      } else {
        const outcome = await copyWithoutOverwrite(path.join(srcDir, file), destDir, file);
        if (outcome === 'copied') result.copied++;
        else if (outcome === 'same') kept.skippedSame++;
        else kept.conflicts.push(file);
        Object.assign(result, kept);
      }
    } catch (error) {
      result.failed++;
      pushError(result.errors, file, nodeError(error)?.message || String(error));
    }
  }
  return result;
}
