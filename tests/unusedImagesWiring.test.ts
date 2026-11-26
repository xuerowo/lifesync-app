// 「清掉沒用到的圖片」接到 main.ts 的小零件（electron/unusedImagesWiring.ts）：確認視窗預設取消、沙盒自動回答只在沙盒生效、
// 沙盒的資源回收筒替身、讀資料檔和雲端設定、IPC 註冊。整條接線（main.ts 註冊、新同步打開時回 NEW_SYNC_ENABLED）
// 在 tests/mainOffInert.test.ts、tests/mainOnWiring.test.ts、tests/mainUnusedImages.test.ts。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CleanupConfigError } from '../electron/legacyCleanupWiring.ts';
import {
  SANDBOX_RECENT_MS_ENV,
  SANDBOX_TRASH_DIR_ENV,
  SANDBOX_UNUSED_IMAGES_DIALOG_ENV,
  buildUnusedImagesDialogOptions,
  moveToSandboxTrash,
  readDiskImageRefs,
  sandboxRecentMs,
  sandboxTrashDir,
  sandboxUnusedImagesDialogAnswer,
  setupUnusedImagesHandlers,
  unusedImagesDialogConfirmed,
  userCloudConnectionOrNull,
} from '../electron/unusedImagesWiring.ts';
import type { UnusedImages } from '../electron/unusedImagesMain.ts';
import { UNUSED_IMAGES_IPC, UNUSED_IMAGES_RECENT_MS } from '../src/shared/unusedImages.ts';
import type { UnusedImagesConfirmSummary } from '../src/shared/unusedImages.ts';

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-unused-wiring-'));
  file = path.join(dir, 'lifesync-data.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const MB = 1024 * 1024;
const SUMMARY: UnusedImagesConfirmSummary = { count: 5, totalBytes: 3 * MB, bothCount: 2, localOnlyCount: 1, cloudOnlyCount: 2, cloudChecked: true };

describe('最後確認的視窗', () => {
  it('「取消」是預設（Enter、Esc 都是取消），只有按「刪除」（1）才刪', () => {
    const options = buildUnusedImagesDialogOptions(SUMMARY);
    expect(options).toMatchObject({ type: 'warning', defaultId: 0, cancelId: 0, noLink: true, buttons: ['取消', '刪除'] });
    expect(unusedImagesDialogConfirmed(1)).toBe(true);
    for (const r of [0, 2, -1, '1', undefined, null, true]) expect(unusedImagesDialogConfirmed(r)).toBe(false);
  });

  it('寫清楚：幾張、多大、本機進資源回收筒救得回來、雲端刪了就沒有、以前上傳的備份還原會缺圖', () => {
    const options = buildUnusedImagesDialogOptions(SUMMARY);
    expect(options.message).toBe('要刪掉 5 張沒用到的圖片（大約 3.0 MB）嗎？');
    expect(options.detail).toContain('這台電腦的 3 張：放進資源回收筒，救得回來。');
    expect(options.detail).toContain('雲端的 4 張：刪了就沒有了，救不回來。');
    expect(options.detail).toContain('以前按「上傳到雲端」存在雲端的整份備份，可能還用到這些圖片');
    expect(options.detail).toContain('缺圖');
  });

  it('雲端沒有設定時：寫明只清這台電腦，不提雲端的張數', () => {
    const options = buildUnusedImagesDialogOptions({ ...SUMMARY, bothCount: 0, cloudOnlyCount: 0, localOnlyCount: 5, cloudChecked: false });
    expect(options.detail).toContain('雲端沒有設定，這次只清這台電腦。');
    expect(options.detail).toContain('這台電腦的 5 張');
    expect(options.detail).not.toContain('刪了就沒有了');
  });
});

describe('沙盒用的環境變數：只在沙盒裡生效', () => {
  it('自動回答：沙盒裡值是 confirm 或 cancel 才有', () => {
    expect(sandboxUnusedImagesDialogAnswer({ [SANDBOX_UNUSED_IMAGES_DIALOG_ENV]: 'confirm' }, true)).toBe(true);
    expect(sandboxUnusedImagesDialogAnswer({ [SANDBOX_UNUSED_IMAGES_DIALOG_ENV]: 'cancel' }, true)).toBe(false);
    expect(sandboxUnusedImagesDialogAnswer({ [SANDBOX_UNUSED_IMAGES_DIALOG_ENV]: 'yes' }, true)).toBeNull();
    expect(sandboxUnusedImagesDialogAnswer({}, true)).toBeNull();
    // 安裝版（沒有 LIFESYNC_DATA_DIR）一律跳視窗
    expect(sandboxUnusedImagesDialogAnswer({ [SANDBOX_UNUSED_IMAGES_DIALOG_ENV]: 'confirm' }, false)).toBeNull();
    // 清理舊版雲端檔案的環境變數對這個功能沒有作用
    expect(sandboxUnusedImagesDialogAnswer({ LIFESYNC_SANDBOX_CLEANUP_DIALOG: 'confirm' }, true)).toBeNull();
  });

  it('資源回收筒替身：只有沙盒、有設、而且在沙盒資料夾裡面（不是它自己）才用', () => {
    const sandbox = path.join(dir, 'sandbox');
    const inside = path.join(sandbox, 'trash');
    expect(sandboxTrashDir({ [SANDBOX_TRASH_DIR_ENV]: inside }, sandbox)).toBe(inside);
    expect(sandboxTrashDir({ [SANDBOX_TRASH_DIR_ENV]: inside }, null)).toBeNull();
    expect(sandboxTrashDir({}, sandbox)).toBeNull();
    expect(sandboxTrashDir({ [SANDBOX_TRASH_DIR_ENV]: '' }, sandbox)).toBeNull();
    expect(sandboxTrashDir({ [SANDBOX_TRASH_DIR_ENV]: sandbox }, sandbox)).toBeNull();
    expect(sandboxTrashDir({ [SANDBOX_TRASH_DIR_ENV]: path.join(sandbox, '..', 'elsewhere') }, sandbox)).toBeNull();
    expect(sandboxTrashDir({ [SANDBOX_TRASH_DIR_ENV]: dir }, sandbox)).toBeNull();
    expect(sandboxTrashDir({ [SANDBOX_TRASH_DIR_ENV]: `${inside}\0x` }, sandbox)).toBeNull();
  });

  it('縮短「剛加入」的保護時間：只有沙盒、0 到 10 分鐘的整數才有；安裝版、加長、亂填都照常 10 分鐘', () => {
    expect(sandboxRecentMs({ [SANDBOX_RECENT_MS_ENV]: '0' }, true)).toBe(0);
    expect(sandboxRecentMs({ [SANDBOX_RECENT_MS_ENV]: '1500' }, true)).toBe(1500);
    expect(sandboxRecentMs({ [SANDBOX_RECENT_MS_ENV]: String(UNUSED_IMAGES_RECENT_MS) }, true)).toBe(UNUSED_IMAGES_RECENT_MS);
    expect(sandboxRecentMs({ [SANDBOX_RECENT_MS_ENV]: '0' }, false)).toBeUndefined();
    for (const bad of [String(UNUSED_IMAGES_RECENT_MS + 1), '-1', '1.5', 'abc', '', '1e3', '99999999999']) {
      expect(sandboxRecentMs({ [SANDBOX_RECENT_MS_ENV]: bad }, true), bad).toBeUndefined();
    }
    expect(sandboxRecentMs({}, true)).toBeUndefined();
  });

  it('moveToSandboxTrash：把檔案移進資料夾（同名加編號），不是刪除', async () => {
    const trash = path.join(dir, 'trash');
    const move = moveToSandboxTrash(trash);
    fs.writeFileSync(path.join(dir, 'a.png'), 'A1');
    await move(path.join(dir, 'a.png'));
    fs.writeFileSync(path.join(dir, 'a.png'), 'A2');
    await move(path.join(dir, 'a.png'));
    expect(fs.readFileSync(path.join(trash, 'a.png'), 'utf-8')).toBe('A1');
    expect(fs.readFileSync(path.join(trash, '1-a.png'), 'utf-8')).toBe('A2');
    expect(fs.existsSync(path.join(dir, 'a.png'))).toBe(false);
    await expect(move(path.join(dir, 'missing.png'))).rejects.toThrow();
  });
});

describe('讀資料檔', () => {
  it('readDiskImageRefs：卡池和抽卡紀錄裡的圖片路徑（只讀，不改檔）；沒有檔案、壞掉、不是物件時 null', () => {
    expect(readDiskImageRefs(file)).toBeNull();
    const content = JSON.stringify({
      lotteryPrizes: { N: [{ type: 'image', content: 'gallery\\a.png' }] },
      rewardHistory: [{ prize: { type: 'image', content: 'gallery\\pending.png' }, claimed: false }],
    });
    fs.writeFileSync(file, `\u{FEFF}${content}`);
    expect(readDiskImageRefs(file)).toEqual(expect.arrayContaining(['gallery\\a.png', 'gallery\\pending.png']));
    expect(fs.readFileSync(file, 'utf-8')).toBe(`\u{FEFF}${content}`);
    fs.writeFileSync(file, '{ broken');
    expect(readDiskImageRefs(file)).toBeNull();
    fs.writeFileSync(file, '[1,2]');
    expect(readDiskImageRefs(file)).toBeNull();
    fs.writeFileSync(file, '{}');
    expect(readDiskImageRefs(file)).toEqual([]);
  });

  it('userCloudConnectionOrNull：填齊時回設定；三個都空白（或沒有 cloudConfig）才是 null＝只清本機', () => {
    fs.writeFileSync(file, JSON.stringify({ cloudConfig: { url: ' https://dav.example.test/ ', username: ' u ', password: 'ENC' } }));
    expect(userCloudConnectionOrNull(file, (s) => `plain-${s}`)).toEqual({ url: 'https://dav.example.test/', username: 'u', password: 'plain-ENC' });
    fs.writeFileSync(file, JSON.stringify({ cloudConfig: { url: '', username: ' ', password: '' } }));
    expect(userCloudConnectionOrNull(file, (s) => s)).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ cloudConfig: {} }));
    expect(userCloudConnectionOrNull(file, (s) => s)).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ lotteryPrizes: {} }));
    expect(userCloudConnectionOrNull(file, (s) => s)).toBeNull();
  });

  it('userCloudConnectionOrNull：只填一部分、密碼解不開、解出空字串、資料檔讀不到或壞掉：一律拒絕（CLOUD_CONFIG_INVALID），不當成沒設定', () => {
    const refused = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        expect(error).toBeInstanceOf(CleanupConfigError);
        return (error as CleanupConfigError).code;
      }
      return 'no error';
    };
    const decrypt = (s: string) => s;
    const write = (cloudConfig: unknown) => fs.writeFileSync(file, JSON.stringify({ cloudConfig }));
    write({ url: 'https://x.test/', username: '', password: '' });
    expect(refused(() => userCloudConnectionOrNull(file, decrypt))).toBe('CLOUD_CONFIG_INVALID');
    write({ url: '', username: 'u', password: '' });
    expect(refused(() => userCloudConnectionOrNull(file, decrypt))).toBe('CLOUD_CONFIG_INVALID');
    write({ url: '', username: '', password: 'p' });
    expect(refused(() => userCloudConnectionOrNull(file, decrypt))).toBe('CLOUD_CONFIG_INVALID');
    write({ url: 'https://x.test/', username: 'u', password: 'p' });
    expect(refused(() => userCloudConnectionOrNull(file, () => { throw new Error('bad'); }))).toBe('CLOUD_CONFIG_INVALID');
    expect(refused(() => userCloudConnectionOrNull(file, () => ''))).toBe('CLOUD_CONFIG_INVALID');
    write({ url: 5, username: '', password: '' });
    expect(refused(() => userCloudConnectionOrNull(file, decrypt))).toBe('CLOUD_CONFIG_INVALID');
    fs.writeFileSync(file, '{ broken');
    expect(refused(() => userCloudConnectionOrNull(file, decrypt))).toBe('CLOUD_CONFIG_INVALID');
    fs.writeFileSync(file, '[1]');
    expect(refused(() => userCloudConnectionOrNull(file, decrypt))).toBe('CLOUD_CONFIG_INVALID');
    fs.unlinkSync(file);
    expect(refused(() => userCloudConnectionOrNull(file, decrypt))).toBe('CLOUD_CONFIG_INVALID');
  });
});

describe('setupUnusedImagesHandlers', () => {
  type Handler = (event: unknown, ...args: unknown[]) => unknown;
  const register = (options: { enabled?: boolean; autoAnswer?: boolean | null; response?: number } = {}) => {
    const handlers = new Map<string, Handler>();
    const seen: { token: unknown; refs: unknown; answer: boolean }[] = [];
    const unused = {
      plan: vi.fn(async () => ({ ok: false as const, code: 'X', error: 'x' })),
      execute: vi.fn(async (token: unknown, refs: unknown, confirm: (s: UnusedImagesConfirmSummary) => boolean | Promise<boolean>) => {
        seen.push({ token, refs, answer: await confirm(SUMMARY) });
        return { ok: true as const, status: 'cancelled' as const, deleted: [], deletedLocal: 0, deletedCloud: 0, skipped: [], failed: [] };
      }),
    } as unknown as UnusedImages;
    const showDialog = vi.fn(async () => ({ response: options.response ?? 0 }));
    const log = vi.fn();
    setupUnusedImagesHandlers({ handle: (channel: string, fn: Handler) => void handlers.set(channel, fn) } as never, {
      unused,
      enabled: options.enabled ?? false,
      showDialog,
      autoAnswer: options.autoAnswer ?? null,
      log,
    });
    return { handlers, seen, showDialog, log, unused };
  };

  it('註冊兩個頻道；plan 把 refs 交給主程序，execute 從 { token, refs } 取值，跳視窗問', async () => {
    const r = register({ response: 1 });
    expect([...r.handlers.keys()].sort()).toEqual([UNUSED_IMAGES_IPC.execute, UNUSED_IMAGES_IPC.plan].sort());
    await r.handlers.get(UNUSED_IMAGES_IPC.plan)!({}, { refs: ['gallery\\a.png'] });
    expect(r.unused.plan).toHaveBeenCalledWith(['gallery\\a.png']);
    await r.handlers.get(UNUSED_IMAGES_IPC.execute)!({}, { token: 'tok', refs: ['r'] });
    expect(r.seen).toEqual([{ token: 'tok', refs: ['r'], answer: true }]);
    expect(r.showDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultId: 0, cancelId: 0, buttons: ['取消', '刪除'] }));
    // 格式不對的請求：交給主程序驗證（它會回 INVALID_ARGUMENT）
    await r.handlers.get(UNUSED_IMAGES_IPC.execute)!({}, 'tok');
    expect(r.seen[1]).toMatchObject({ token: undefined, refs: undefined });
    await r.handlers.get(UNUSED_IMAGES_IPC.plan)!({}, null);
    expect(r.unused.plan).toHaveBeenLastCalledWith(undefined);
  });

  it('視窗按取消（預設）就回 false', async () => {
    const r = register({ response: 0 });
    await r.handlers.get(UNUSED_IMAGES_IPC.execute)!({}, { token: 'tok', refs: [] });
    expect(r.seen[0].answer).toBe(false);
  });

  it('沙盒自動回答：不跳視窗，記下視窗的文字', async () => {
    const r = register({ autoAnswer: true });
    await r.handlers.get(UNUSED_IMAGES_IPC.execute)!({}, { token: 'tok', refs: [] });
    expect(r.showDialog).not.toHaveBeenCalled();
    expect(r.seen[0].answer).toBe(true);
    expect(r.log.mock.calls[0][0]).toContain('沙盒自動回答最後確認（刪除）');
    expect(r.log.mock.calls[0][0]).toContain('5 張沒用到的圖片');
  });

  it('新同步打開（enabled）：兩個頻道都回 NEW_SYNC_ENABLED，不呼叫主程序、不跳視窗', async () => {
    const r = register({ enabled: true, autoAnswer: true });
    for (const channel of Object.values(UNUSED_IMAGES_IPC)) {
      expect(await r.handlers.get(channel)!({}, { token: 'tok', refs: [] })).toMatchObject({ ok: false, code: 'NEW_SYNC_ENABLED' });
    }
    expect(r.unused.plan).not.toHaveBeenCalled();
    expect(r.unused.execute).not.toHaveBeenCalled();
    expect(r.showDialog).not.toHaveBeenCalled();
  });
});
