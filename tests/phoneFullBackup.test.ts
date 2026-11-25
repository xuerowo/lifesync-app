// 手機版的完整備份 zip（src/platform/phoneFullBackup.ts，手機版第 5 階段 WP9）對假的 LifeSyncBackup 外掛
// （tests/fakePhoneGalleryPlugins.ts）：匯出、讀取（資料一定要是 LifeSync 的、manifest 再檢查一次）、解圖庫、
// NOT_OPEN（App 被關掉重開後要重選）、錯誤代號和給用戶看的訊息、進度事件只轉這一件的階段而且做完一定取消聽。
import { describe, expect, it, vi } from 'vitest';
import { createPhoneFullBackup } from '../src/platform/phoneFullBackup.ts';
import type { FullBackupProgress } from '../src/platform/fullBackupTypes.ts';
import { backupDataJson, createManifest } from '../src/shared/backupZip.ts';
import { createFakeLifeSyncBackup, pluginReject } from './fakePhoneGalleryPlugins.ts';

const dataJson = backupDataJson({ subTasks: [], lotteryTickets: 3 });
const manifest = createManifest({
  createdAt: '2026-11-25T01:30:00.000Z',
  createdBy: 'desktop',
  data: { bytes: dataJson.length, sha256: 'a'.repeat(64) },
  gallery: [{ name: 'a.png', bytes: 10, sha256: 'b'.repeat(64) }],
  missingReferencedImages: 0,
});
const opened = (over: Record<string, unknown> = {}) => ({
  token: 'tok-1',
  dataJson,
  manifest,
  imageCount: 1,
  totalBytes: 10,
  problems: { ignoredEntries: 2, badImages: 1 },
  ...over,
});

const setup = () => {
  const plugin = createFakeLifeSyncBackup();
  return { plugin, port: createPhoneFullBackup(plugin) };
};

describe('匯出', () => {
  it('照傳 dataJson、檔名、缺的張數；回傳外掛的結果（含沒放進去的張數）', async () => {
    const { plugin, port } = setup();
    plugin.script.exportZip = { fileName: 'my.zip', imageCount: 4, totalBytes: 999, missingReferencedImages: 2, skippedImages: 1 };
    const r = await port.exportZip({ dataJson, suggestedName: 'LifeSync_Backup_20261125_093000.zip', missingReferencedImages: 2 });
    expect(r).toEqual({ ok: true, fileName: 'my.zip', imageCount: 4, totalBytes: 999, missingReferencedImages: 2, skippedImages: 1 });
    expect(plugin.calls[0]).toEqual({
      method: 'exportZip',
      options: { dataJson: `<${dataJson.length} chars>`, suggestedName: 'LifeSync_Backup_20261125_093000.zip', missingReferencedImages: 2 },
    });
  });

  it('用戶取消、空間不夠、另一件在做：對應的代號和中文說明', async () => {
    const { plugin, port } = setup();
    const req = { dataJson, suggestedName: 'x.zip', missingReferencedImages: 0 };
    plugin.script.exportZip = pluginReject('CANCELLED', 'Cancelled');
    expect(await port.exportZip(req)).toEqual({ ok: false, code: 'CANCELLED', message: '已取消。' });
    plugin.script.exportZip = pluginReject('NO_SPACE', 'ENOSPC');
    expect(await port.exportZip(req)).toMatchObject({ ok: false, code: 'NO_SPACE', message: expect.stringContaining('空間不夠') });
    plugin.script.exportZip = pluginReject('BUSY', 'Another backup task is running');
    expect(await port.exportZip(req)).toMatchObject({ ok: false, code: 'BUSY', message: expect.stringContaining('還在進行') });
  });

  it('讀寫失敗、沒預料到的錯誤（含外掛沒登記、參數不對）：附上原因', async () => {
    const { plugin, port } = setup();
    const req = { dataJson, suggestedName: 'x.zip', missingReferencedImages: 0 };
    plugin.script.exportZip = pluginReject('FILE_ERROR', 'Could not open the document');
    expect(await port.exportZip(req)).toMatchObject({ ok: false, code: 'FILE_ERROR', message: expect.stringContaining('Could not open the document') });
    plugin.script.exportZip = pluginReject('UNIMPLEMENTED', 'not implemented');
    expect(await port.exportZip(req)).toMatchObject({ ok: false, code: 'UNKNOWN', message: expect.stringContaining('UNIMPLEMENTED') });
    plugin.script.exportZip = pluginReject('INVALID_ARGUMENT', 'suggestedName is not a file name');
    expect(await port.exportZip(req)).toMatchObject({ ok: false, code: 'UNKNOWN', message: expect.stringContaining('suggestedName') });
  });

  it('進度：只轉匯出階段的事件；做完（成功或失敗）都取消聽；沒給 onProgress 就不聽', async () => {
    const { plugin, port } = setup();
    const p = (phase: FullBackupProgress['phase'], done: number): FullBackupProgress => ({ phase, done, total: 2, bytesDone: done, bytesTotal: 2 });
    plugin.progress.exportZip = [p('export', 1), p('read', 1), p('export', 2)];
    const seen: FullBackupProgress[] = [];
    await port.exportZip({ dataJson, suggestedName: 'x.zip', missingReferencedImages: 0 }, (e) => seen.push(e));
    expect(seen).toEqual([p('export', 1), p('export', 2)]);
    expect(plugin.listenerCount()).toBe(0);
    plugin.script.exportZip = pluginReject('CANCELLED');
    await port.exportZip({ dataJson, suggestedName: 'x.zip', missingReferencedImages: 0 }, () => {});
    expect(plugin.listenerCount()).toBe(0);
    const addListener = vi.spyOn(plugin, 'addListener');
    await port.exportZip({ dataJson, suggestedName: 'x.zip', missingReferencedImages: 0 });
    expect(addListener).not.toHaveBeenCalled();
  });
});

describe('還原第一步：選 zip、讀出資料、檢查', () => {
  it('LifeSync 的資料：回 token、資料原文、manifest、張數和問題', async () => {
    const { plugin, port } = setup();
    plugin.script.openZip = opened();
    expect(await port.openZip()).toEqual({
      ok: true,
      token: 'tok-1',
      dataJson,
      manifest,
      imageCount: 1,
      totalBytes: 10,
      problems: { ignoredEntries: 2, badImages: 1 },
    });
    expect(plugin.discarded).toEqual([]);
  });

  it('開頭有 BOM 也接受（去掉後回傳，同電腦版）；沒有 manifest 的舊資料夾備份 manifest 是 null', async () => {
    const { plugin, port } = setup();
    plugin.script.openZip = opened({ dataJson: '﻿' + dataJson, manifest: null });
    expect(await port.openZip()).toMatchObject({ ok: true, dataJson, manifest: null });
  });

  it.each([
    ['不是 JSON', '{not json'],
    ['不是 LifeSync 的資料', JSON.stringify({ name: 'my-app', version: '1.0.0' })],
    ['空物件', '{}'],
    ['陣列', '[]'],
  ])('資料%s：NOT_BACKUP，而且放掉 token', async (_why, bad) => {
    const { plugin, port } = setup();
    plugin.script.openZip = opened({ dataJson: bad });
    const r = await port.openZip();
    expect(r).toMatchObject({ ok: false, code: 'NOT_BACKUP', message: expect.stringContaining('不是 LifeSync 的完整備份') });
    expect(plugin.discarded).toEqual(['tok-1']);
  });

  it('manifest 用同一套規則再看一次：版本太新 TOO_NEW、欄位壞了 CORRUPT，都放掉 token', async () => {
    const { plugin, port } = setup();
    plugin.script.openZip = opened({ manifest: { ...manifest, version: 2 } });
    expect(await port.openZip()).toMatchObject({ ok: false, code: 'TOO_NEW' });
    plugin.script.openZip = opened({ manifest: { ...manifest, data: { bytes: -1, sha256: 'x' } } });
    expect(await port.openZip()).toMatchObject({ ok: false, code: 'CORRUPT' });
    expect(plugin.discarded).toEqual(['tok-1', 'tok-1']);
  });

  it('外掛回的錯誤照代號轉：CORRUPT、NOT_UTF8、CANCELLED、BUSY', async () => {
    const { plugin, port } = setup();
    for (const code of ['CORRUPT', 'NOT_UTF8', 'CANCELLED', 'BUSY', 'TOO_LARGE', 'TOO_NEW', 'NOT_BACKUP'] as const) {
      plugin.script.openZip = pluginReject(code);
      expect(await port.openZip()).toMatchObject({ ok: false, code });
    }
    expect(plugin.discarded).toEqual([]);
  });

  it('進度只轉讀取階段', async () => {
    const { plugin, port } = setup();
    plugin.script.openZip = opened();
    plugin.progress.openZip = [
      { phase: 'read', done: 0, total: 0, bytesDone: 5, bytesTotal: 10 },
      { phase: 'restoreGallery', done: 1, total: 1, bytesDone: 1, bytesTotal: 1 },
    ];
    const seen = vi.fn();
    await port.openZip(seen);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen.mock.calls[0][0]).toMatchObject({ phase: 'read', bytesDone: 5 });
    expect(plugin.listenerCount()).toBe(0);
  });
});

describe('解圖庫、放掉、取消', () => {
  it('解圖庫：回加了幾張、相同略過、衝突的名字、失敗張數', async () => {
    const { plugin, port } = setup();
    plugin.script.restoreGallery = { added: 3, skippedSame: 1, conflicts: ['a.png'], failed: 1 };
    expect(await port.restoreGallery('tok-1')).toEqual({ ok: true, added: 3, skippedSame: 1, conflicts: ['a.png'], failed: 1 });
    expect(plugin.calls.at(-1)).toEqual({ method: 'restoreGallery', options: { token: 'tok-1' } });
  });

  it('NOT_OPEN（App 被系統關掉重開，token 沒了）：請用戶重新選檔', async () => {
    const { plugin, port } = setup();
    plugin.script.restoreGallery = pluginReject('NOT_OPEN', 'No open backup for this token');
    expect(await port.restoreGallery('tok-old')).toEqual({
      ok: false,
      code: 'NOT_OPEN',
      message: '剛才選的備份檔已經關掉了（App 可能被系統關掉過），請重新選一次備份檔。',
    });
  });

  it('解圖庫中途取消：CANCELLED；cancel()、discard() 不丟錯', async () => {
    const { plugin, port } = setup();
    plugin.script.restoreGallery = pluginReject('CANCELLED');
    expect(await port.restoreGallery('tok-1')).toMatchObject({ ok: false, code: 'CANCELLED' });
    await port.cancel();
    await port.discard('tok-1');
    expect(plugin.calls.slice(-2).map((c) => c.method)).toEqual(['cancel', 'discard']);
    plugin.cancel = async () => {
      throw pluginReject('UNIMPLEMENTED');
    };
    plugin.discard = async () => {
      throw pluginReject('UNIMPLEMENTED');
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(port.cancel()).resolves.toBeUndefined();
    await expect(port.discard('tok-1')).resolves.toBeUndefined();
    errors.mockRestore();
  });

  it('platform 是 phone', () => {
    expect(setup().port.platform).toBe('phone');
  });
});
