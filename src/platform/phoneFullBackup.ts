// 手機版的完整備份 zip（FullBackupPort，src/platform/fullBackupTypes.ts；手機版第 5 階段 WP9，第 5 階段計畫 D15～D18）。
// 包住 LifeSyncBackup 外掛（backupZipPlugin.ts）：
// - exportZip：系統的「建立文件」畫面選位置，直接寫進那份文件；missingReferencedImages 照傳（寫進 manifest，D18）
// - openZip：系統的「開啟文件」畫面選 zip，外掛讀一遍、檢查整個檔案，回傳 token 和資料。
//   外掛不管資料是不是 LifeSync 的（第 5 階段計畫修訂 C13），所以這裡自己 JSON.parse + isImportableData，
//   不是的話放掉 token、回 NOT_BACKUP；manifest 也用 parseManifest 再看一次。
// - restoreGallery：解圖庫，一律不覆蓋（D17）；NOT_OPEN = token 沒了（App 被系統關掉重開），請用戶重新選檔。
// - 進度：有給 onProgress 時才聽外掛的 progress 事件，只轉給這一件事的階段，做完一定取消聽。
// 失敗一律用回傳值（{ ok: false, code, message }），message 是給用戶看的中文。
// 這個檔只在 Android App 裡載入（動態載入）；電腦版和瀏覽器不會載入。

import { LifeSyncBackup, backupZipErrorCode } from './backupZipPlugin.ts';
import type { LifeSyncBackupPlugin } from './backupZipPlugin.ts';
import type {
  FullBackupErrorCode,
  FullBackupExportResult,
  FullBackupFailure,
  FullBackupOpenResult,
  FullBackupPort,
  FullBackupProgress,
  GalleryRestoreResult,
} from './fullBackupTypes.ts';
import { parseManifest } from '../shared/backupZip.ts';
import { isImportableData } from '../shared/cloudSecrets.ts';

/** 這個檔用到的外掛功能（測試換成 tests/fakePhoneGalleryPlugins.ts 的假外掛） */
export type PhoneBackupPlugin = Pick<LifeSyncBackupPlugin, 'exportZip' | 'openZip' | 'restoreGallery' | 'discard' | 'cancel' | 'addListener'>;

/** 每個錯誤代號給用戶看的說明 */
const MESSAGES: Record<FullBackupErrorCode, string> = {
  CANCELLED: '已取消。',
  NEW_SYNC_DISABLED: '新同步沒有打開。',
  NOT_BACKUP: '這個檔案不是 LifeSync 的完整備份（裡面找不到 LifeSync 的資料），可能選錯了檔案。',
  TOO_NEW: '這份備份是比較新的 LifeSync 做的，請先更新 App 再還原。',
  CORRUPT: '這個備份檔壞了或被改過（可能沒有下載完整），沒有做任何改變。',
  TOO_LARGE: '這個備份檔太大，這台處理不了。',
  NOT_UTF8: '這個 zip 裡的檔名看不懂（不是 UTF-8），可能是用舊的壓縮工具做的。',
  NO_SPACE: '這台的空間不夠，請先清出一些空間再試。',
  FILE_ERROR: '讀寫檔案失敗。',
  BUSY: '另一件備份或還原還在進行，請等它做完再試。',
  NOT_OPEN: '剛才選的備份檔已經關掉了（App 可能被系統關掉過），請重新選一次備份檔。',
  UNKNOWN: '發生了沒預料到的錯誤。',
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const rawMessageOf = (error: unknown): string => {
  const m = isRecord(error) || error instanceof Error ? (error as { message?: unknown }).message : undefined;
  return typeof m === 'string' && m ? m : String(error);
};

const failure = (code: FullBackupErrorCode, detail?: string): FullBackupFailure => ({
  ok: false,
  code,
  // 讀寫失敗、沒預料到的錯誤附上外掛的原因（英文），方便回報問題
  message: detail && (code === 'FILE_ERROR' || code === 'UNKNOWN') ? `${MESSAGES[code]}（${detail}）` : MESSAGES[code],
});

/** 外掛 reject 的錯誤 → 失敗結果（INVALID_ARGUMENT 是程式的問題，和不認得的代號一樣算 UNKNOWN） */
function failureOf(error: unknown): FullBackupFailure {
  const code = backupZipErrorCode(error);
  if (code === undefined || code === 'INVALID_ARGUMENT') {
    const raw = isRecord(error) || error instanceof Error ? (error as { code?: unknown }).code : undefined;
    const detail = rawMessageOf(error);
    return failure('UNKNOWN', typeof raw === 'string' && raw && raw !== 'UNKNOWN' ? `${raw}: ${detail}` : detail);
  }
  return failure(code, rawMessageOf(error));
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0);

/** 開頭的 BOM（U+FEFF）去掉（同電腦版：TextDecoder 預設會去掉） */
const stripBom = (s: string): string => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);

/** 手機版的完整備份 zip（預設用真的外掛；只在 Android App 裡呼叫） */
export function createPhoneFullBackup(plugin: PhoneBackupPlugin = LifeSyncBackup): FullBackupPort {
  /** 做 fn 的期間把 phase 的進度轉給 onProgress；聽不到事件也照做（只是沒有進度） */
  const withProgress = async <T>(
    phase: FullBackupProgress['phase'],
    onProgress: ((p: FullBackupProgress) => void) | undefined,
    fn: () => Promise<T>,
  ): Promise<T> => {
    let handle: { remove: () => Promise<void> } | null = null;
    if (onProgress) {
      try {
        handle = await plugin.addListener('progress', (p) => {
          if (!isRecord(p) || p.phase !== phase) return;
          try {
            onProgress(p);
          } catch (e) {
            console.error('[phoneFullBackup] 進度回呼出錯:', e);
          }
        });
      } catch (e) {
        console.error('[phoneFullBackup] 聽不到進度事件:', rawMessageOf(e));
      }
    }
    try {
      return await fn();
    } finally {
      if (handle) await handle.remove().catch(() => {});
    }
  };

  /** 放掉 token；失敗只記下來（token 本來就只在記憶體裡，App 關掉就沒了） */
  const release = async (token: string): Promise<void> => {
    try {
      await plugin.discard({ token });
    } catch (e) {
      console.error('[phoneFullBackup] 放不掉備份檔:', rawMessageOf(e));
    }
  };

  return {
    platform: 'phone',

    async exportZip(request, onProgress): Promise<FullBackupExportResult> {
      try {
        const r = await withProgress('export', onProgress, () =>
          plugin.exportZip({
            dataJson: request.dataJson,
            suggestedName: request.suggestedName,
            missingReferencedImages: request.missingReferencedImages,
          }),
        );
        if (!isRecord(r) || typeof r.fileName !== 'string') return failure('UNKNOWN', 'LifeSyncBackup.exportZip returned an unexpected value');
        return {
          ok: true,
          fileName: r.fileName,
          imageCount: count(r.imageCount),
          totalBytes: count(r.totalBytes),
          missingReferencedImages: count(r.missingReferencedImages),
          skippedImages: count(r.skippedImages),
        };
      } catch (error) {
        return failureOf(error);
      }
    },

    async openZip(onProgress): Promise<FullBackupOpenResult> {
      let opened;
      try {
        opened = await withProgress('read', onProgress, () => plugin.openZip());
      } catch (error) {
        return failureOf(error);
      }
      if (!isRecord(opened) || typeof opened.token !== 'string' || typeof opened.dataJson !== 'string') {
        if (isRecord(opened) && typeof opened.token === 'string') await release(opened.token);
        return failure('UNKNOWN', 'LifeSyncBackup.openZip returned an unexpected value');
      }
      const { token } = opened;
      // 外掛只檢查 zip 本身；資料是不是 LifeSync 的要在這裡看（C13）
      const dataJson = stripBom(opened.dataJson);
      let data: unknown;
      try {
        data = JSON.parse(dataJson);
      } catch {
        await release(token);
        return failure('NOT_BACKUP');
      }
      if (!isImportableData(data)) {
        await release(token);
        return failure('NOT_BACKUP');
      }
      // manifest 外掛已經檢查過；用同一套規則再看一次（兩邊規則不一致時寧可拒絕）
      let manifest = null;
      if (opened.manifest !== null && opened.manifest !== undefined) {
        const parsed = parseManifest(opened.manifest);
        if (!parsed.ok) {
          await release(token);
          return failure(parsed.code === 'NOT_BACKUP' ? 'NOT_BACKUP' : parsed.code === 'TOO_NEW' ? 'TOO_NEW' : 'CORRUPT');
        }
        manifest = parsed.manifest;
      }
      const problems: Record<string, unknown> = isRecord(opened.problems) ? opened.problems : {};
      return {
        ok: true,
        token,
        dataJson,
        manifest,
        imageCount: count(opened.imageCount),
        totalBytes: count(opened.totalBytes),
        problems: { ignoredEntries: count(problems.ignoredEntries), badImages: count(problems.badImages) },
      };
    },

    async restoreGallery(token, onProgress): Promise<GalleryRestoreResult> {
      try {
        const r = await withProgress('restoreGallery', onProgress, () => plugin.restoreGallery({ token }));
        if (!isRecord(r)) return failure('UNKNOWN', 'LifeSyncBackup.restoreGallery returned an unexpected value');
        return {
          ok: true,
          added: count(r.added),
          skippedSame: count(r.skippedSame),
          conflicts: Array.isArray(r.conflicts) ? r.conflicts.filter((c): c is string => typeof c === 'string') : [],
          failed: count(r.failed),
        };
      } catch (error) {
        return failureOf(error);
      }
    },

    discard: (token) => release(token),

    async cancel() {
      try {
        await plugin.cancel();
      } catch (e) {
        console.error('[phoneFullBackup] 取消失敗:', rawMessageOf(e));
      }
    },
  };
}
