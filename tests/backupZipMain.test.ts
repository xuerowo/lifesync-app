// 電腦版完整備份 zip 的主程序 IPC（electron/backupZipMain.ts）：對話框、token、進度、取消、新同步沒開時不做事。
// zip 本身的格式另外在 tests/backupZip.test.ts 測；這裡只測接在外面的這一層。測試只在系統暫存資料夾裡做事。
import fs from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackupZipMain, safeSuggestedName } from '../electron/backupZipMain.ts';
import type { BackupZipDialogs, BackupZipMain } from '../electron/backupZipMain.ts';
import { backupDataJson } from '../src/shared/backupZip.ts';
import type { BackupZipProgressEvent } from '../src/shared/backupZipIpc.ts';
import { fakeImage, makeTempDir, sampleData, writeImages } from './backupZipFixtures.ts';

let tmp: string;
let galleryDir: string;
let savePath: string | null;
let openPath: string | null;
let dialogs: BackupZipDialogs & { chooseSavePath: ReturnType<typeof vi.fn>; chooseOpenPath: ReturnType<typeof vi.fn> };
let main: BackupZipMain;
let events: BackupZipProgressEvent[];
const send = (event: BackupZipProgressEvent) => events.push(event);

const NOW = new Date(2026, 10, 25, 9, 30, 0);

beforeEach(async () => {
  tmp = await makeTempDir('backup-zip-main');
  galleryDir = path.join(tmp, 'gallery');
  await writeImages(galleryDir, { 'a.png': fakeImage('a'), 'b.png': fakeImage('b', 3000) });
  savePath = path.join(tmp, 'out.zip');
  openPath = savePath;
  dialogs = {
    chooseSavePath: vi.fn(async () => savePath),
    chooseOpenPath: vi.fn(async () => openPath),
  };
  main = createBackupZipMain({ enabled: true, galleryDir, dialogs, now: () => NOW });
  events = [];
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const dataJson = backupDataJson(sampleData(['a.png', 'b.png', 'missing.png']));

async function exportOnce(): Promise<void> {
  const result = await main.exportZip({ requestId: 'e', dataJson, suggestedName: 'x.zip' }, send);
  expect(result.ok).toBe(true);
}

describe('新同步沒開', () => {
  it('每個動作都回 NEW_SYNC_DISABLED，不開對話框、不寫檔', async () => {
    const off = createBackupZipMain({ enabled: false, galleryDir, dialogs });
    const results = [
      await off.exportZip({ requestId: 'e', dataJson, suggestedName: 'x.zip' }, send),
      await off.openZip({ requestId: 'o' }, send),
      await off.restoreGallery({ requestId: 'g', token: 't' }, send),
      await off.discard('t'),
      await off.cancel(),
    ];
    for (const r of results) expect(r).toMatchObject({ ok: false, code: 'NEW_SYNC_DISABLED' });
    expect(dialogs.chooseSavePath).not.toHaveBeenCalled();
    expect(dialogs.chooseOpenPath).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(existsSync(savePath!)).toBe(false);
  });
});

describe('匯出', () => {
  it('寫出 zip，資料和畫面給的 dataJson 逐字相同；manifest 自己算缺幾張', async () => {
    const result = await main.exportZip({ requestId: 'e1', dataJson, suggestedName: 'LifeSync_Backup_20261125_093000.zip' }, send);
    expect(result).toMatchObject({ ok: true, fileName: 'out.zip', path: savePath, imageCount: 2, missingReferencedImages: 2, skipped: [] });
    expect(dialogs.chooseSavePath).toHaveBeenCalledWith('LifeSync_Backup_20261125_093000.zip');
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.requestId === 'e1' && e.progress.phase === 'export')).toBe(true);
    expect(existsSync(`${savePath}.partial`)).toBe(false);

    openPath = savePath;
    const opened = await main.openZip({ requestId: 'o1' }, send);
    expect(opened.ok && opened.dataJson).toBe(dataJson);
  });

  it('對話框按取消：CANCELLED，不寫檔', async () => {
    savePath = null;
    expect(await main.exportZip({ requestId: 'e', dataJson, suggestedName: 'x.zip' }, send)).toMatchObject({ ok: false, code: 'CANCELLED' });
  });

  it('用戶打的檔名沒有 .zip 時補上；補上後的檔名已經有檔案就不蓋掉', async () => {
    savePath = path.join(tmp, 'mine');
    const result = await main.exportZip({ requestId: 'e', dataJson, suggestedName: 'x.zip' }, send);
    expect(result).toMatchObject({ ok: true, path: path.join(tmp, 'mine.zip') });
    const again = await main.exportZip({ requestId: 'e', dataJson, suggestedName: 'x.zip' }, send);
    expect(again).toMatchObject({ ok: false, code: 'FILE_ERROR', detail: 'EEXIST' });
  });

  it('dataJson 不是 JSON、請求格式不對：不開對話框', async () => {
    expect(await main.exportZip({ requestId: 'e', dataJson: '{oops', suggestedName: 'x.zip' }, send)).toMatchObject({ ok: false });
    expect(await main.exportZip({ dataJson, suggestedName: 'x.zip' }, send)).toMatchObject({ ok: false });
    expect(await main.exportZip(null, send)).toMatchObject({ ok: false });
    expect(dialogs.chooseSavePath).not.toHaveBeenCalled();
  });

  it('取消：CANCELLED，不留下 .partial 也不留下 zip', async () => {
    const result = await main.exportZip({ requestId: 'e', dataJson, suggestedName: 'x.zip' }, () => void main.cancel());
    expect(result).toMatchObject({ ok: false, code: 'CANCELLED' });
    expect(existsSync(savePath!)).toBe(false);
    expect(existsSync(`${savePath}.partial`)).toBe(false);
  });

  it('預設檔名：單純的 .zip 檔名照用，其他用現在時間產生', () => {
    expect(safeSuggestedName('LifeSync_Backup_20261125_093000.zip', NOW)).toBe('LifeSync_Backup_20261125_093000.zip');
    for (const bad of ['..\\evil.zip', 'a/b.zip', 'C:\\x.zip', 'x.txt', '', ' x.zip', '.zip', 42, null]) {
      expect(safeSuggestedName(bad, NOW)).toBe('LifeSync_Backup_20261125_093000.zip');
    }
  });
});

describe('讀出資料、解圖庫', () => {
  it('解圖庫一律不覆蓋：相同略過、不同保留本機的、沒有的補回來', async () => {
    await exportOnce();
    await fs.writeFile(path.join(galleryDir, 'a.png'), 'changed');
    await fs.rm(path.join(galleryDir, 'b.png'));
    const opened = await main.openZip({ requestId: 'o' }, send);
    expect(opened).toMatchObject({ ok: true, imageCount: 2, problems: { ignoredEntries: 0, badImages: 0 } });
    if (!opened.ok) return;
    expect(opened.manifest?.missingReferencedImages).toBe(2);
    events = [];
    const restored = await main.restoreGallery({ requestId: 'g', token: opened.token }, send);
    expect(restored).toEqual({ ok: true, added: 1, skippedSame: 0, conflicts: ['a.png'], failed: 0, ignored: 0, errors: [] });
    expect(await fs.readFile(path.join(galleryDir, 'a.png'), 'utf-8')).toBe('changed');
    expect(await fs.readFile(path.join(galleryDir, 'b.png'))).toEqual(fakeImage('b', 3000));
    expect(events.every((e) => e.requestId === 'g' && e.progress.phase === 'restoreGallery')).toBe(true);
    // 再解一次：全部都相同或衝突，什麼都不寫
    const again = await main.restoreGallery({ requestId: 'g2', token: opened.token }, send);
    expect(again).toMatchObject({ ok: true, added: 0, skippedSame: 1, conflicts: ['a.png'] });
  });

  it('讀完之後 zip 被改過：不解', async () => {
    await exportOnce();
    const opened = await main.openZip({ requestId: 'o' }, send);
    if (!opened.ok) throw new Error('open failed');
    await fs.appendFile(savePath!, 'x');
    expect(await main.restoreGallery({ requestId: 'g', token: opened.token }, send)).toMatchObject({ ok: false, code: 'FILE_ERROR', detail: 'CHANGED' });
  });

  it('不認得的 token、放掉之後的 token：不解', async () => {
    await exportOnce();
    expect(await main.restoreGallery({ requestId: 'g', token: 'nope' }, send)).toMatchObject({ ok: false, detail: 'UNKNOWN_TOKEN' });
    const opened = await main.openZip({ requestId: 'o' }, send);
    if (!opened.ok) throw new Error('open failed');
    expect(await main.discard(opened.token)).toEqual({ ok: true });
    expect(await main.restoreGallery({ requestId: 'g', token: opened.token }, send)).toMatchObject({ ok: false, detail: 'UNKNOWN_TOKEN' });
  });

  it('解到一半取消：CANCELLED', async () => {
    await exportOnce();
    await fs.rm(galleryDir, { recursive: true });
    const opened = await main.openZip({ requestId: 'o' }, send);
    if (!opened.ok) throw new Error('open failed');
    const result = await main.restoreGallery({ requestId: 'g', token: opened.token }, () => void main.cancel());
    expect(result).toMatchObject({ ok: false, code: 'CANCELLED' });
  });

  it('不是 zip、不是 LifeSync 的備份：回錯誤代號，不改任何東西', async () => {
    openPath = path.join(tmp, 'not.zip');
    await fs.writeFile(openPath, 'hello');
    expect(await main.openZip({ requestId: 'o' }, send)).toMatchObject({ ok: false, code: 'NOT_BACKUP' });
    openPath = null;
    expect(await main.openZip({ requestId: 'o' }, send)).toMatchObject({ ok: false, code: 'CANCELLED' });
  });

  it('beforeGalleryWrite 在解圖庫之前先做完', async () => {
    const order: string[] = [];
    main = createBackupZipMain({
      enabled: true,
      galleryDir,
      dialogs,
      beforeGalleryWrite: async () => void order.push('before'),
    });
    await exportOnce();
    const opened = await main.openZip({ requestId: 'o' }, send);
    if (!opened.ok) throw new Error('open failed');
    await main.restoreGallery({ requestId: 'g', token: opened.token }, (e) => order.push(e.progress.phase));
    expect(order[0]).toBe('before');
  });
});
