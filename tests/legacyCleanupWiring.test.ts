// 第 6 階段 WP8：electron/legacyCleanupWiring.ts（清掉舊版雲端檔案接到 main.ts 的部分）。
// 整條接線（main.ts 註冊、主程序視窗、真的刪）在 tests/mainOnFromSetting.test.ts；這裡測各個小零件。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CleanupConfigError,
  SANDBOX_CLEANUP_DIALOG_ENV,
  buildCleanupDialogOptions,
  cleanupDialogConfirmed,
  readDataFileSyncMeta,
  readUserCloudConnection,
  sandboxDialogAnswer,
  setupLegacyCleanupHandlers,
} from '../electron/legacyCleanupWiring.ts';
import { createLegacyCleanup } from '../electron/legacyCleanupMain.ts';
import type { LegacyCleanup } from '../electron/legacyCleanupMain.ts';
import { LEGACY_CLEANUP_IPC } from '../src/shared/legacyCleanup.ts';
import type { CleanupConfirmSummary } from '../src/shared/legacyCleanup.ts';

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-cleanup-wiring-'));
  file = path.join(dir, 'lifesync-data.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const SUMMARY: CleanupConfirmSummary = { count: 3, totalBytes: 3 * 1024 * 1024, byKind: { gallery: 1, oldVersion: 1, mainBackup: 1 } };

describe('readUserCloudConnection', () => {
  it('讀網址、使用者名稱（去掉前後空白），應用程式密碼用 decrypt 解開；不讀主密碼', () => {
    fs.writeFileSync(file, `\uFEFF${JSON.stringify({ cloudConfig: { url: ' https://dav.example.test/ ', username: ' u ', password: 'ENC', masterPassword: 'secret' } })}`);
    const decrypt = vi.fn((s: string) => `plain-${s}`);
    expect(readUserCloudConnection(file, decrypt)).toEqual({ url: 'https://dav.example.test/', username: 'u', password: 'plain-ENC' });
    expect(decrypt).toHaveBeenCalledWith('ENC');
  });

  it('沒有資料檔、欄位沒填、解不開、解出空字串：CLOUD_CONFIG_MISSING', () => {
    const decrypt = (s: string) => s;
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        expect(error).toBeInstanceOf(CleanupConfigError);
        return (error as CleanupConfigError).code;
      }
      return 'no error';
    };
    expect(code(() => readUserCloudConnection(file, decrypt))).toBe('CLOUD_CONFIG_MISSING');
    fs.writeFileSync(file, JSON.stringify({ cloudConfig: { url: 'https://x.test/', username: '', password: 'p' } }));
    expect(code(() => readUserCloudConnection(file, decrypt))).toBe('CLOUD_CONFIG_MISSING');
    fs.writeFileSync(file, JSON.stringify({ cloudConfig: { url: 'https://x.test/', username: 'u', password: 'p' } }));
    expect(code(() => readUserCloudConnection(file, () => { throw new Error('bad'); }))).toBe('CLOUD_CONFIG_MISSING');
    expect(code(() => readUserCloudConnection(file, () => ''))).toBe('CLOUD_CONFIG_MISSING');
    fs.writeFileSync(file, '{ broken');
    expect(code(() => readUserCloudConnection(file, decrypt))).toBe('CLOUD_CONFIG_MISSING');
  });

  it('getConfig 丟 CleanupConfigError 時，plan 回那個代號（不丟到畫面）', async () => {
    const cleanup = createLegacyCleanup({
      getConfig: () => readUserCloudConnection(file, (s) => s) && null,
      readLocalSync: () => null,
      mode: 'loopback-only',
    });
    expect(await cleanup.plan()).toMatchObject({ ok: false, code: 'CLOUD_CONFIG_MISSING' });
  });
});

describe('readDataFileSyncMeta', () => {
  it('回 _sync（只讀，不改檔）；沒有、讀不到時 null', () => {
    expect(readDataFileSyncMeta(file)).toBeNull();
    const content = JSON.stringify({ _sync: { dataSetId: '0123456789abcdef' } });
    fs.writeFileSync(file, content);
    expect(readDataFileSyncMeta(file)).toEqual({ dataSetId: '0123456789abcdef' });
    expect(fs.readFileSync(file, 'utf-8')).toBe(content);
    fs.writeFileSync(file, JSON.stringify({ _sync: [1] }));
    expect(readDataFileSyncMeta(file)).toBeNull();
  });
});

describe('最後確認的視窗', () => {
  it('「取消」是預設（Enter、Esc 都是取消），只有按「刪除」（1）才刪', () => {
    const options = buildCleanupDialogOptions(SUMMARY);
    expect(options).toMatchObject({ type: 'warning', defaultId: 0, cancelId: 0, noLink: true, buttons: ['取消', '刪除'] });
    expect(options.message).toContain('3 個舊版檔案（共 3.0 MB）');
    expect(options.detail).toContain('不能復原');
    expect(cleanupDialogConfirmed(1)).toBe(true);
    for (const r of [0, 2, -1, '1', undefined]) expect(cleanupDialogConfirmed(r)).toBe(false);
  });

  it('沙盒自動回答：只有沙盒裡、值是 confirm 或 cancel 時才有', () => {
    expect(sandboxDialogAnswer({ [SANDBOX_CLEANUP_DIALOG_ENV]: 'confirm' }, true)).toBe(true);
    expect(sandboxDialogAnswer({ [SANDBOX_CLEANUP_DIALOG_ENV]: 'cancel' }, true)).toBe(false);
    expect(sandboxDialogAnswer({ [SANDBOX_CLEANUP_DIALOG_ENV]: 'yes' }, true)).toBeNull();
    expect(sandboxDialogAnswer({}, true)).toBeNull();
    // 安裝版（不是沙盒）一律跳視窗
    expect(sandboxDialogAnswer({ [SANDBOX_CLEANUP_DIALOG_ENV]: 'confirm' }, false)).toBeNull();
  });
});

describe('setupLegacyCleanupHandlers', () => {
  type Handler = (event: unknown, ...args: unknown[]) => unknown;
  const register = (autoAnswer: boolean | null, response = 0) => {
    const handlers = new Map<string, Handler>();
    const seen: { token: unknown; answer: boolean }[] = [];
    const cleanup: LegacyCleanup = {
      plan: vi.fn(async () => ({ ok: false as const, code: 'X', error: 'x' })),
      execute: vi.fn(async (token: unknown, confirm: (s: CleanupConfirmSummary) => boolean | Promise<boolean>) => {
        seen.push({ token, answer: await confirm(SUMMARY) });
        return { ok: true as const, status: 'cancelled' as const, deleted: [], skipped: [], failed: [] };
      }),
    } as unknown as LegacyCleanup;
    const showDialog = vi.fn(async () => ({ response }));
    const log = vi.fn();
    setupLegacyCleanupHandlers({ handle: (channel: string, fn: Handler) => void handlers.set(channel, fn) } as never, { cleanup, showDialog, autoAnswer, log });
    return { handlers, seen, showDialog, log, cleanup };
  };

  it('註冊兩個頻道；execute 從 { token } 取權杖，跳視窗問', async () => {
    const r = register(null, 1);
    expect([...r.handlers.keys()].sort()).toEqual([LEGACY_CLEANUP_IPC.execute, LEGACY_CLEANUP_IPC.plan].sort());
    await r.handlers.get(LEGACY_CLEANUP_IPC.execute)!({}, { token: 'tok' });
    expect(r.seen).toEqual([{ token: 'tok', answer: true }]);
    expect(r.showDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultId: 0, cancelId: 0 }));
    // 格式不對的請求：權杖是 undefined（legacyCleanupMain 回 TOKEN_INVALID）
    await r.handlers.get(LEGACY_CLEANUP_IPC.execute)!({}, 'tok');
    expect(r.seen[1].token).toBeUndefined();
  });

  it('沙盒自動回答：不跳視窗，記下視窗的文字', async () => {
    const r = register(true);
    await r.handlers.get(LEGACY_CLEANUP_IPC.execute)!({}, { token: 'tok' });
    expect(r.showDialog).not.toHaveBeenCalled();
    expect(r.seen).toEqual([{ token: 'tok', answer: true }]);
    expect(r.log.mock.calls[0][0]).toContain('沙盒自動回答最後確認（刪除）');
    expect(r.log.mock.calls[0][0]).toContain('3 個舊版檔案');
  });
});
