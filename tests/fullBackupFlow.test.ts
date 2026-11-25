// 設定頁的完整備份流程（src/components/Settings/fullBackupFlow.ts，手機版第 5 階段 WP11，第 5 階段計畫 D15～D18）：
// - 還原照 D17 的順序：選檔 → 檢查 → 確認 → 整份還原第一步（要先同步成功）→ 放回圖片（不蓋掉）→ 換上資料 → 圖庫有變化；
//   前面任何一步失敗或取消，資料都不變；選好的 zip 最後一定 discard
// - 手機在加入雲端資料之前不還原（stage2 B17）
// - 匯出前說 zip 沒有加密；手機缺圖片時先問（先下載缺的／照樣匯出，D18）；用行動數據時「先下載」被拒絕
// - 電腦版新同步打開時的資料夾還原也照 D17 的順序（讀資料 → 確認 → 第一步 → 放圖片 → 換資料）
// 用假的 port、假的同步控制器、假的主程序，只看呼叫順序和給用戶的訊息。內容都是編的測試資料。
import { describe, expect, it } from 'vitest';
import { runFolderRestore, runZipExport, runZipRestore } from '../src/components/Settings/fullBackupFlow.ts';
import type { FolderRestoreDeps, MissingImagesChoice, ZipExportDeps, ZipRestoreDeps } from '../src/components/Settings/fullBackupFlow.ts';
import type {
  FullBackupExportResult,
  FullBackupFailure,
  FullBackupOpenResult,
  FullBackupPort,
  GalleryRestoreResult,
} from '../src/platform/fullBackupTypes.ts';
import type { GalleryDownloadAllStatus } from '../src/platform/galleryTypes.ts';
import type { WholeRestoreBegin } from '../src/platform/desktopSync.ts';
import { RESTORE_NEEDS_SYNC, RESTORE_NEEDS_SYNC_MESSAGE } from '../src/sync/engine.ts';
import { backupDataJson } from '../src/shared/backupZip.ts';
import { downloadMissingFirstLabel, exportAnywayLabel, missingImagesPromptText } from '../src/domain/galleryText.ts';
import type { ReadFullBackupDataResult, RestoreFullBackupGalleryResult } from '../src/types/electronApi.ts';

const DATA = { majorTasks: [{ id: 'm1', title: '讀書' }], lotteryPrizes: {} };
const fail = (code: FullBackupFailure['code'], message = `${code} 的說明`): FullBackupFailure => ({ ok: false, code, message });

const opened = (patch: Partial<Extract<FullBackupOpenResult, { ok: true }>> = {}): FullBackupOpenResult => ({
  ok: true,
  token: 'tok-1',
  dataJson: JSON.stringify(DATA),
  manifest: {
    format: 'lifesync-full-backup',
    version: 1,
    createdAt: '2026-11-25T01:30:00.000Z',
    createdBy: 'desktop',
    data: { bytes: 10, sha256: 'a'.repeat(64) },
    gallery: [],
    missingReferencedImages: 0,
  },
  imageCount: 3,
  totalBytes: 3 * 1024 * 1024,
  problems: { ignoredEntries: 0, badImages: 0 },
  ...patch,
});

const restored = (patch: Partial<Extract<GalleryRestoreResult, { ok: true }>> = {}): GalleryRestoreResult => ({
  ok: true,
  added: 2,
  skippedSame: 1,
  conflicts: [],
  failed: 0,
  ...patch,
});

/** 假的完整備份 port：記下每個呼叫 */
function fakePort(
  log: string[],
  over: { open?: FullBackupOpenResult; gallery?: GalleryRestoreResult; exported?: FullBackupExportResult } = {},
): FullBackupPort & { exportRequests: unknown[] } {
  const exportRequests: unknown[] = [];
  return {
    platform: 'phone',
    exportRequests,
    async exportZip(request) {
      log.push('exportZip');
      exportRequests.push(request);
      return over.exported ?? { ok: true, fileName: 'LifeSync_Backup_20261125_093000.zip', imageCount: 5, totalBytes: 2 * 1024 * 1024, missingReferencedImages: 0, skippedImages: 0 };
    },
    async openZip() {
      log.push('openZip');
      return over.open ?? opened();
    },
    async restoreGallery(token) {
      log.push(`restoreGallery:${token}`);
      return over.gallery ?? restored();
    },
    async discard(token) {
      log.push(`discard:${token}`);
    },
    async cancel() {
      log.push('cancel');
    },
  };
}

function fakeSync(log: string[], begin: WholeRestoreBegin = { ok: true, snapshotPath: 'backups/snapshot-1.json' }) {
  return {
    finished: [] as unknown[],
    async beginWholeRestore(reason: string) {
      log.push(`begin:${reason}`);
      return begin;
    },
    async finishWholeRestore(content: unknown) {
      log.push('finish');
      this.finished.push(content);
    },
  };
}

function restoreDeps(log: string[], over: Partial<ZipRestoreDeps> & { confirmAnswer?: boolean } = {}) {
  const confirms: string[] = [];
  const deps: ZipRestoreDeps = {
    port: fakePort(log),
    sync: fakeSync(log),
    syncActive: true,
    device: 'phone',
    syncDevice: 'phoneUser',
    confirm: (message) => {
      log.push('confirm');
      confirms.push(message);
      return over.confirmAnswer ?? true;
    },
    markGalleryChanged: () => log.push('markChanged'),
    ...over,
  };
  return { deps, confirms };
}

describe('還原完整備份 zip（D17）', () => {
  it('順序：選檔 → 確認 → 先同步 → 放回圖片 → 換上資料 → 圖庫有變化 → 放掉檔案', async () => {
    const log: string[] = [];
    const sync = fakeSync(log);
    const { deps, confirms } = restoreDeps(log, { sync });
    const message = await runZipRestore(deps);
    expect(log).toEqual(['openZip', 'confirm', 'begin:before-backup-restore', 'restoreGallery:tok-1', 'finish', 'markChanged', 'discard:tok-1']);
    expect(sync.finished).toEqual([DATA]);
    expect(message).toContain('完整備份還原成功！');
    expect(message).toContain('新加進這支手機 2 張');
    expect(message).toContain('1 張這支手機裡已經有、內容一樣，略過');
    expect(message).toContain('原本的資料已經在手機上另外備份了一份。');
    // 確認文字：不蓋掉、這份備份是什麼、兩台一起回到這份資料
    expect(confirms[0]).toContain('已經有同名的圖片一律保留原本的，不會被蓋掉');
    expect(confirms[0]).toContain('在電腦上匯出，有 3 張圖片（約 3\u00a0MB）');
    expect(confirms[0]).toContain('另一台裝置同步時也會跟著回到這份資料');
    expect(confirms[0]).not.toContain('新同步已經打開');
  });

  it('同名不同內容保留原本的，訊息列出檔名；失敗的張數也說', async () => {
    const log: string[] = [];
    const port = fakePort(log, { gallery: restored({ added: 1, skippedSame: 0, conflicts: ['Cat.png', '貓 #2.jpg'], failed: 2 }) });
    const message = await runZipRestore(restoreDeps(log, { port, device: 'computer', syncDevice: 'sandbox' }).deps);
    expect(message).toContain('完整備份還原成功，但有 2 張圖片沒有放回去。');
    expect(message).toContain('有 2 張圖片圖庫裡已經有同名、但內容不一樣的，保留了原本的（沒有換成備份裡的）：\n・Cat.png\n・貓 #2.jpg');
    expect(message).toContain('有 2 張圖片沒有放回去（讀不出來或內容壞了）');
    expect(message).toContain('會補上這次沒放進去的圖片');
    expect(message).toContain('原本的資料已備份到：\nbackups/snapshot-1.json');
    expect(message).not.toContain('蓋掉');
  });

  it('沒同步成功（例如沒網路）：什麼都不改，說要先同步；檔案照樣放掉', async () => {
    const log: string[] = [];
    const sync = fakeSync(log, { ok: false, error: RESTORE_NEEDS_SYNC_MESSAGE, code: RESTORE_NEEDS_SYNC });
    const message = await runZipRestore(restoreDeps(log, { sync }).deps);
    expect(message).toBe(RESTORE_NEEDS_SYNC_MESSAGE);
    expect(log).toEqual(['openZip', 'confirm', 'begin:before-backup-restore', 'discard:tok-1']);
    expect(sync.finished).toEqual([]);
  });

  it('快照失敗：說沒辦法先備份，什麼都不改', async () => {
    const log: string[] = [];
    const sync = fakeSync(log, { ok: false, error: 'ENOSPC: no space left on device', code: 'ENOSPC' });
    const message = await runZipRestore(restoreDeps(log, { sync }).deps);
    expect(message).toContain('沒辦法先備份目前的資料');
    expect(log).not.toContain('finish');
    expect(log.at(-1)).toBe('discard:tok-1');
  });

  it('確認時按取消：不同步、不放圖片，檔案放掉', async () => {
    const log: string[] = [];
    expect(await runZipRestore(restoreDeps(log, { confirmAnswer: false }).deps)).toBeNull();
    expect(log).toEqual(['openZip', 'confirm', 'discard:tok-1']);
  });

  it('放圖片時取消：資料不換，說明已經放進去的圖片留著、原本的沒被蓋掉', async () => {
    const log: string[] = [];
    const port = fakePort(log, { gallery: fail('CANCELLED', '已取消。') });
    const message = await runZipRestore(restoreDeps(log, { port }).deps);
    expect(message).toBe('還原已取消。目前的資料沒有變動。已經放進這支手機的圖片會留著（原本就有的圖片都沒有被蓋掉）。');
    expect(log).toEqual(['openZip', 'confirm', 'begin:before-backup-restore', 'restoreGallery:tok-1', 'discard:tok-1']);
  });

  it('NOT_OPEN（App 被系統關掉過）：放圖片時請用戶重新選；選檔時也一樣', async () => {
    const log: string[] = [];
    const port = fakePort(log, { gallery: fail('NOT_OPEN') });
    const message = await runZipRestore(restoreDeps(log, { port }).deps);
    expect(message).toContain('請再按一次「還原完整備份」、重新選一次備份檔');
    expect(message).toContain('目前的資料沒有變動');
    expect(log).not.toContain('finish');
    expect(log.at(-1)).toBe('discard:tok-1');

    const log2: string[] = [];
    const port2 = fakePort(log2, { open: fail('NOT_OPEN', '剛才選的備份檔已經關掉了（App 可能被系統關掉過），請重新選一次備份檔。') });
    const message2 = await runZipRestore(restoreDeps(log2, { port: port2 }).deps);
    expect(message2).toContain('請重新選一次備份檔');
    expect(log2).toEqual(['openZip']);
  });

  it('選檔時按返回：不說話、什麼都不做；檔案壞了：說明原因', async () => {
    const log: string[] = [];
    expect(await runZipRestore(restoreDeps(log, { port: fakePort(log, { open: fail('CANCELLED') }) }).deps)).toBeNull();
    expect(log).toEqual(['openZip']);
    const message = await runZipRestore(restoreDeps([], { port: fakePort([], { open: fail('CORRUPT', '這個備份檔壞了或被改過') }) }).deps);
    expect(message).toBe('沒辦法還原這份備份：這個備份檔壞了或被改過\n\n目前的資料沒有變動。');
  });

  it('資料不是 LifeSync 的：不問、不改，檔案放掉', async () => {
    const log: string[] = [];
    const port = fakePort(log, { open: opened({ dataJson: '{"hello":1}' }) });
    const message = await runZipRestore(restoreDeps(log, { port }).deps);
    expect(message).toContain('目前的資料沒有變動');
    expect(log).toEqual(['openZip', 'discard:tok-1']);
  });

  it('手機還沒加入雲端的資料（或同步控制器還沒建好）：連選檔都不開，說要先同步（B17）', async () => {
    for (const over of [{ syncActive: false }, { sync: null }] as Array<Partial<ZipRestoreDeps>>) {
      const log: string[] = [];
      expect(await runZipRestore(restoreDeps(log, over).deps)).toBe(RESTORE_NEEDS_SYNC_MESSAGE);
      expect(log).toEqual([]);
    }
  });

  it('換資料時出錯：說出錯了，檔案照樣放掉', async () => {
    const log: string[] = [];
    const sync = fakeSync(log);
    sync.finishWholeRestore = async () => {
      log.push('finish');
      throw new Error('資料還沒讀完');
    };
    const message = await runZipRestore(restoreDeps(log, { sync }).deps);
    expect(message).toBe('還原時發生錯誤：資料還沒讀完');
    expect(log).not.toContain('markChanged');
    expect(log.at(-1)).toBe('discard:tok-1');
  });

  it('沒有說明檔的 zip（壓縮的舊資料夾備份）、有壞圖片、匯出時少圖片：確認文字都說', async () => {
    const { deps, confirms } = restoreDeps([], {
      port: fakePort([], { open: opened({ manifest: null, imageCount: 0, totalBytes: 0, problems: { ignoredEntries: 2, badImages: 1 } }) }),
    });
    const message = await runZipRestore(deps);
    expect(confirms[0]).toContain('這份備份沒有說明檔（可能是把以前的備份資料夾壓縮成的 zip），沒有圖片。');
    expect(confirms[0]).toContain('其中 1 張圖片壞了（內容對不上），不會還原。');
    expect(message).toContain('備份檔裡有 2 個不認得的檔案，略過了');

    const withMissing = restoreDeps([], {
      port: fakePort([], { open: opened({ manifest: { ...(opened() as { manifest: NonNullable<Extract<FullBackupOpenResult, { ok: true }>['manifest']> }).manifest, createdBy: 'phone', missingReferencedImages: 4 } }) }),
    });
    await runZipRestore(withMissing.deps);
    expect(withMissing.confirms[0]).toContain('在手機上匯出');
    expect(withMissing.confirms[0]).toContain('匯出時有 4 張資料用到的圖片不在那台上');
  });
});

// ── 匯出 ──────────────────────────────────────────────────────────────────

const dlStatus = (patch: Partial<GalleryDownloadAllStatus>): GalleryDownloadAllStatus => ({
  state: 'done',
  remaining: 0,
  remainingBytes: 0,
  reason: null,
  ...patch,
});

function exportDeps(log: string[], over: Partial<ZipExportDeps> & { confirmAnswer?: boolean } = {}) {
  const confirms: string[] = [];
  const port = fakePort(log);
  const deps: ZipExportDeps = {
    port,
    data: DATA,
    device: 'phone',
    now: () => new Date(2026, 10, 25, 9, 30, 0),
    confirm: (message) => {
      log.push('confirm');
      confirms.push(message);
      return over.confirmAnswer ?? true;
    },
    ...over,
  };
  return { deps, confirms, port };
}

describe('匯出完整備份 zip', () => {
  it('先說 zip 沒有加密（拿到檔案的人都看得到，例如雲端硬碟）；按取消就不匯出', async () => {
    const log: string[] = [];
    const { deps, confirms } = exportDeps(log, { confirmAnswer: false });
    expect(await runZipExport(deps)).toBeNull();
    expect(log).toEqual(['confirm']);
    expect(confirms[0]).toContain('這個 zip 檔沒有加密');
    expect(confirms[0]).toContain('拿到這個檔案的人都看得到裡面的資料和圖片');
    expect(confirms[0]).toContain('雲端硬碟');
  });

  it('電腦：不問缺圖片（主程序自己算），檔名和資料照格式', async () => {
    const log: string[] = [];
    const { deps, port } = exportDeps(log, { device: 'computer' });
    const message = await runZipExport(deps);
    expect(log).toEqual(['confirm', 'exportZip']);
    expect(port.exportRequests[0]).toEqual({
      dataJson: backupDataJson(DATA),
      suggestedName: 'LifeSync_Backup_20261125_093000.zip',
      missingReferencedImages: 0,
    });
    expect(message).toContain('完整備份匯出成功！');
    expect(message).toContain('檔名：LifeSync_Backup_20261125_093000.zip');
    expect(message).toContain('沒有加密');
  });

  it('手機沒有缺圖片：直接匯出', async () => {
    const log: string[] = [];
    const chosen: unknown[] = [];
    const { deps, port } = exportDeps(log, {
      countMissing: async () => ({ missing: 0, downloadable: 0, downloadableBytes: 0 }),
      chooseMissing: async (info) => {
        chosen.push(info);
        return 'export';
      },
    });
    await runZipExport(deps);
    expect(chosen).toEqual([]);
    expect(port.exportRequests[0]).toMatchObject({ missingReferencedImages: 0 });
  });

  it('手機缺 3 張（雲端有 2 張）：問；選「照樣匯出」時 manifest 記 3 張', async () => {
    const log: string[] = [];
    const chosen: Array<[unknown, boolean]> = [];
    const { deps, port } = exportDeps(log, {
      countMissing: async () => ({ missing: 3, downloadable: 2, downloadableBytes: 3.4 * 1024 * 1024 }),
      chooseMissing: async (info, after) => {
        chosen.push([info, after]);
        return 'export';
      },
      downloadMissing: async () => {
        log.push('download');
        return dlStatus({});
      },
    });
    const message = await runZipExport(deps);
    expect(chosen).toEqual([[{ missing: 3, downloadable: 2, downloadableBytes: 3.4 * 1024 * 1024 }, false]]);
    expect(log).toEqual(['confirm', 'exportZip']);
    expect(port.exportRequests[0]).toMatchObject({ missingReferencedImages: 3 });
    expect(message).toContain('完整備份匯出成功！');
  });

  it('D18 的兩個按鈕和說明', () => {
    expect(downloadMissingFirstLabel(2, 3.4 * 1024 * 1024)).toBe('先下載缺的 2 張（約 3.4\u00a0MB，只在 Wi-Fi）');
    expect(exportAnywayLabel(3)).toBe('照樣匯出（備份裡少 3 張）');
    expect(missingImagesPromptText(3, 2)).toContain('其中 2 張可以先從雲端下載');
    expect(missingImagesPromptText(3, 0)).toContain('現在沒辦法先下載');
  });

  it('選「先下載」、用的是行動數據：不下載也不匯出，白話說只在 Wi-Fi', async () => {
    const log: string[] = [];
    const { deps } = exportDeps(log, {
      countMissing: async () => ({ missing: 2, downloadable: 2, downloadableBytes: 1024 }),
      chooseMissing: async () => 'download',
      downloadMissing: async () => {
        log.push('download');
        return dlStatus({ state: 'refused', reason: 'metered', remaining: 2, remainingBytes: 1024 });
      },
    });
    const message = await runZipExport(deps);
    expect(log).toEqual(['confirm', 'download']);
    expect(message).toContain('現在用的是行動數據');
    expect(message).toContain('只在連上 Wi-Fi 時才能用');
    expect(message).toContain('沒有匯出。');
  });

  it('選「先下載」、下載完都有了：接著匯出，manifest 記 0 張', async () => {
    const log: string[] = [];
    let downloaded = false;
    const { deps, port } = exportDeps(log, {
      countMissing: async () => (downloaded ? { missing: 0, downloadable: 0, downloadableBytes: 0 } : { missing: 2, downloadable: 2, downloadableBytes: 1024 }),
      chooseMissing: async () => 'download',
      downloadMissing: async () => {
        log.push('download');
        downloaded = true;
        return dlStatus({});
      },
    });
    await runZipExport(deps);
    expect(log).toEqual(['confirm', 'download', 'exportZip']);
    expect(port.exportRequests[0]).toMatchObject({ missingReferencedImages: 0 });
  });

  it('下載完還是有缺的（雲端也沒有）：再問一次（說剛下載過），可以照樣匯出', async () => {
    const log: string[] = [];
    const answers: MissingImagesChoice[] = ['download', 'export'];
    const afterFlags: boolean[] = [];
    const { deps, port } = exportDeps(log, {
      countMissing: async () => ({ missing: 1, downloadable: afterFlags.length === 0 ? 1 : 0, downloadableBytes: 10 }),
      chooseMissing: async (_info, after) => {
        afterFlags.push(after);
        return answers.shift()!;
      },
      downloadMissing: async () => dlStatus({}),
    });
    await runZipExport(deps);
    expect(afterFlags).toEqual([false, true]);
    expect(port.exportRequests[0]).toMatchObject({ missingReferencedImages: 1 });
  });

  it('下載時按停止、或選取消：不匯出', async () => {
    const stopped = exportDeps([], {
      countMissing: async () => ({ missing: 1, downloadable: 1, downloadableBytes: 10 }),
      chooseMissing: async () => 'download',
      downloadMissing: async () => dlStatus({ state: 'idle' }),
    });
    expect(await runZipExport(stopped.deps)).toContain('已經停止下載，沒有匯出');
    expect(stopped.port.exportRequests).toEqual([]);

    const cancelled = exportDeps([], {
      countMissing: async () => ({ missing: 1, downloadable: 1, downloadableBytes: 10 }),
      chooseMissing: async () => 'cancel',
    });
    expect(await runZipExport(cancelled.deps)).toBeNull();
    expect(cancelled.port.exportRequests).toEqual([]);
  });

  it('匯出時按取消：不說話；其他失敗說原因；少圖片、略過的檔案寫在成功訊息裡', async () => {
    const cancelled = exportDeps([], { device: 'computer' });
    cancelled.deps.port = fakePort([], { exported: fail('CANCELLED') });
    expect(await runZipExport(cancelled.deps)).toBeNull();

    const failed = exportDeps([], { device: 'computer' });
    failed.deps.port = fakePort([], { exported: fail('NO_SPACE', '磁碟空間不夠') });
    expect(await runZipExport(failed.deps)).toBe('匯出失敗：磁碟空間不夠');

    const partial = exportDeps([], { device: 'phone' });
    partial.deps.port = fakePort([], {
      exported: { ok: true, fileName: 'a.zip', imageCount: 1, totalBytes: 100, missingReferencedImages: 2, skippedImages: 1 },
    });
    const message = await runZipExport(partial.deps);
    expect(message).toContain('資料用到的圖片裡有 2 張這支手機沒有，備份裡少了這幾張。');
    expect(message).toContain('圖庫裡有 1 個檔案的名稱有問題或太大');
  });
});

// ── 電腦版（新同步打開）的資料夾還原 ────────────────────────────────────────

function folderDeps(
  log: string[],
  over: { read?: ReadFullBackupDataResult; gallery?: RestoreFullBackupGalleryResult; begin?: WholeRestoreBegin; dir?: string | null; confirmAnswer?: boolean } = {},
) {
  const confirms: string[] = [];
  const sync = fakeSync(log, over.begin);
  const deps: FolderRestoreDeps = {
    api: {
      selectDirectory: async () => {
        log.push('select');
        return over.dir === undefined ? 'D:\\backup\\LifeSync_Backup_20261125_093000' : over.dir;
      },
      readFullBackupData: async (dir) => {
        log.push(`read:${dir}`);
        return over.read ?? { success: true, data: DATA, imageCount: 4 };
      },
      restoreFullBackupGallery: async (dir) => {
        log.push(`gallery:${dir}`);
        return (
          over.gallery ?? {
            success: true,
            aborted: false,
            gallery: { found: true, total: 4, copied: 2, failed: 0, errors: [], listError: null, skippedSame: 1, conflicts: ['x.png'] },
          }
        );
      },
    },
    sync,
    syncDevice: 'sandbox',
    confirm: (message) => {
      log.push('confirm');
      confirms.push(message);
      return over.confirmAnswer ?? true;
    },
    markGalleryChanged: () => log.push('markChanged'),
  };
  return { deps, confirms, sync };
}

describe('還原以前的資料夾備份（電腦版新同步打開，D17）', () => {
  const DIR = 'D:\\backup\\LifeSync_Backup_20261125_093000';

  it('順序：選資料夾 → 只讀資料 → 確認 → 先同步 → 放圖片（不蓋掉）→ 換上資料 → 圖庫有變化', async () => {
    const log: string[] = [];
    const { deps, confirms, sync } = folderDeps(log);
    const message = await runFolderRestore(deps);
    expect(log).toEqual(['select', `read:${DIR}`, 'confirm', 'begin:before-backup-restore', `gallery:${DIR}`, 'finish', 'markChanged']);
    expect(sync.finished).toEqual([DATA]);
    expect(confirms[0]).toContain('這個備份資料夾裡有 4 張圖片。');
    expect(confirms[0]).toContain('不會被蓋掉');
    expect(confirms[0]).toContain('新同步已經打開');
    expect(message).toContain('新加進圖庫 2 張，1 張圖庫裡已經有、內容一樣，略過');
    expect(message).toContain('・x.png');
    expect(message).not.toContain('已被蓋掉');
    expect(message).toContain('原本的資料已備份到：\nbackups/snapshot-1.json');
  });

  it('沒同步成功（Z3/Z4）：圖片和資料都沒動', async () => {
    const log: string[] = [];
    const { deps } = folderDeps(log, { begin: { ok: false, error: RESTORE_NEEDS_SYNC_MESSAGE, code: RESTORE_NEEDS_SYNC } });
    expect(await runFolderRestore(deps)).toBe(RESTORE_NEEDS_SYNC_MESSAGE);
    expect(log).toEqual(['select', `read:${DIR}`, 'confirm', 'begin:before-backup-restore']);
  });

  it('讀資料失敗、不是 LifeSync 的資料、沒選資料夾、按取消：什麼都不做', async () => {
    const readFail = folderDeps([], { read: { success: false, error: '找不到 lifesync-data.json' } });
    expect(await runFolderRestore(readFail.deps)).toBe('還原失敗：找不到 lifesync-data.json\n\n目前的資料沒有變動。');
    expect(readFail.confirms).toEqual([]);

    const notOurs = folderDeps([], { read: { success: true, data: { hello: 1 }, imageCount: 0 } });
    expect(await runFolderRestore(notOurs.deps)).toContain('不是 LifeSync 的資料');
    expect(notOurs.confirms).toEqual([]);

    const log: string[] = [];
    expect(await runFolderRestore(folderDeps(log, { dir: null }).deps)).toBeNull();
    expect(log).toEqual(['select']);

    const log2: string[] = [];
    expect(await runFolderRestore(folderDeps(log2, { confirmAnswer: false }).deps)).toBeNull();
    expect(log2).toEqual(['select', `read:${DIR}`, 'confirm']);
  });

  it('放圖片時按「中斷」：資料不換，已經放進去的圖留著、原本的沒被蓋掉', async () => {
    const log: string[] = [];
    const { deps } = folderDeps(log, {
      gallery: { success: true, aborted: true, gallery: { found: true, total: 4, copied: 1, failed: 0, errors: [], listError: null, skippedSame: 0, conflicts: [] } },
    });
    const message = await runFolderRestore(deps);
    expect(message).toBe('還原已中斷。目前的資料沒有變動，但已經複製過來的 1 張圖庫圖片會留著（原本就有的圖片都沒有被蓋掉）。');
    expect(log).not.toContain('finish');
  });
});
