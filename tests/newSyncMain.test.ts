// 新同步在主程序這一側（第 9 部分）：關窗前同步、測試用雲端設定、本機存檔點、身分檔的新 IPC、存檔後記下 lastCommittedClock。
// 重點是「沒開時（安裝版）完全不註冊、不讀寫任何檔案、關窗照舊」（A11、A19）。
// 一律在系統暫存資料夾裡的新資料夾測，不碰真實的 userData；內容都是編的測試資料。
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOSE_FORCE_AFTER_MS,
  CLOSE_SYNC_TIMEOUT_MS,
  SAVEPOINT_DIR_NAME,
  SYNC_REQUEST_CLOSE_CHANNEL,
  SYNC_TEST_CONFIG_ENV,
  createSavepointFileStore,
  handleSavepointRequest,
  readSyncTestConfig,
  setupCloseSync,
  setupNewSyncMainHandlers,
} from '../electron/newSyncMain.ts';
import type { CloseSyncWindow } from '../electron/newSyncMain.ts';
import {
  createSyncIdentityStore,
  recordCommittedWrite,
  rotateIdentityForIpc,
  setupSyncIdentityHandlers,
  SYNC_IDENTITY_FILE_NAME,
  updateIdentityForIpc,
} from '../electron/syncIdentity.ts';
import { createStorage } from '../electron/storage.ts';
import { savepointFileName } from '../src/sync/cloudLayout.ts';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-newsync-main-'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 關窗前同步 ──

class FakeWindow extends EventEmitter {
  hidden = false;
  closed = 0;
  destroyed = false;
  sent: string[] = [];
  contentsCrashed = false;
  webContents = {
    send: (channel: string) => {
      this.sent.push(channel);
    },
    isDestroyed: () => this.destroyed,
    isCrashed: () => this.contentsCrashed,
  };
  hide() {
    this.hidden = true;
  }
  close() {
    this.closed += 1;
    // 真的 BrowserWindow.close() 會再發一次 close 事件
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    this.emit('close', event);
    if (!event.prevented) this.destroyed = true;
  }
  destroy() {
    this.destroyed = true;
  }
  isDestroyed() {
    return this.destroyed;
  }
  /** 用戶按 X：回傳有沒有被攔下 */
  userClose(): boolean {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    this.emit('close', event);
    if (!event.prevented) this.destroyed = true;
    return event.prevented;
  }
}

const fakeIpc = () => {
  const ipc = new EventEmitter();
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  return {
    ipc,
    handlers,
    on: vi.fn((channel: string, fn: (...args: unknown[]) => void) => ipc.on(channel, fn)),
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      // 和真的 ipcMain.handle 一樣：同一個頻道登記兩次會丟錯
      if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
      handlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  };
};

describe('關窗前同步（A11）', () => {
  it('沒開時什麼都不註冊：關窗不被攔、不藏視窗、不送訊息', () => {
    const win = new FakeWindow();
    const fake = fakeIpc();
    const { on } = fake;
    expect(setupCloseSync(win as unknown as CloseSyncWindow, fake as never, { enabled: false })).toBeNull();
    expect(win.listenerCount('close')).toBe(0);
    expect(win.listenerCount('query-session-end')).toBe(0);
    expect(on).not.toHaveBeenCalled();
    // 畫面的 window.close() 也照舊：沒有 sync-request-close 的處理程序（畫面那邊也不會改道）
    expect(fake.handle).not.toHaveBeenCalled();
    expect(fake.removeHandler).not.toHaveBeenCalled();
    expect(fake.handlers.size).toBe(0);
    expect(win.userClose()).toBe(false);
    expect(win.hidden).toBe(false);
    expect(win.sent).toEqual([]);
  });

  it('畫面自己呼叫 window.close()（sync-request-close）：和按 X 一樣先藏視窗、同步，做完才關（A59）', () => {
    vi.useFakeTimers();
    const win = new FakeWindow();
    const fake = fakeIpc();
    const handle = setupCloseSync(win as unknown as CloseSyncWindow, fake as never, { enabled: true })!;
    const requestClose = fake.handlers.get(SYNC_REQUEST_CLOSE_CHANNEL)!;
    expect(requestClose).toBeTypeOf('function');
    // 別的視窗送來的不理，畫面會自己照原本的方式關
    expect(requestClose({ sender: {} })).toBe(false);
    expect(win.hidden).toBe(false);

    expect(requestClose({ sender: win.webContents })).toBe(true);
    expect(win.hidden).toBe(true);
    expect(win.sent).toEqual(['sync-before-close']);
    expect(handle.phase).toBe('syncing');
    expect(win.destroyed).toBe(false);
    // 等待期間再要求一次：不重複送
    expect(requestClose({ sender: win.webContents })).toBe(true);
    expect(win.sent).toEqual(['sync-before-close']);
    fake.ipc.emit('sync-close-ready', { sender: win.webContents });
    expect(win.destroyed).toBe(true);
    // 已經關了：回 false
    expect(requestClose({ sender: win.webContents })).toBe(false);
  });

  it('畫面要求關窗後一直沒回：一樣等滿上限就關、卡住就強制關；Windows 登出關機時不等', () => {
    vi.useFakeTimers();
    const win = new FakeWindow();
    const realClose = win.close.bind(win);
    let stuck = false;
    win.close = () => {
      if (stuck) {
        win.closed += 1;
        return;
      }
      realClose();
    };
    const fake = fakeIpc();
    setupCloseSync(win as unknown as CloseSyncWindow, fake as never, { enabled: true });
    expect(fake.handlers.get(SYNC_REQUEST_CLOSE_CHANNEL)!({ sender: win.webContents })).toBe(true);
    stuck = true;
    vi.advanceTimersByTime(CLOSE_SYNC_TIMEOUT_MS);
    expect(win.destroyed).toBe(false);
    vi.advanceTimersByTime(CLOSE_FORCE_AFTER_MS);
    expect(win.destroyed).toBe(true);

    const b = new FakeWindow();
    const fb = fakeIpc();
    setupCloseSync(b as unknown as CloseSyncWindow, fb as never, { enabled: true });
    b.emit('session-end');
    expect(fb.handlers.get(SYNC_REQUEST_CLOSE_CHANNEL)!({ sender: b.webContents })).toBe(true);
    expect(b.sent).toEqual([]);
    expect(b.destroyed).toBe(true);
  });

  it('再建一次視窗（重新登記）不會因為同一個頻道登記兩次而出錯，改由新視窗處理', () => {
    const fake = fakeIpc();
    const a = new FakeWindow();
    const b = new FakeWindow();
    setupCloseSync(a as unknown as CloseSyncWindow, fake as never, { enabled: true });
    expect(() => setupCloseSync(b as unknown as CloseSyncWindow, fake as never, { enabled: true })).not.toThrow();
    const requestClose = fake.handlers.get(SYNC_REQUEST_CLOSE_CHANNEL)!;
    expect(requestClose({ sender: a.webContents })).toBe(false);
    expect(requestClose({ sender: b.webContents })).toBe(true);
    expect(b.hidden).toBe(true);
  });

  it('打開時：先藏視窗、請畫面同步；畫面回報做完就真的關', () => {
    vi.useFakeTimers();
    const win = new FakeWindow();
    const { ipc, on, ...rest } = fakeIpc();
    const handle = setupCloseSync(win as unknown as CloseSyncWindow, { on, ...rest } as never, { enabled: true })!;
    expect(win.userClose()).toBe(true);
    expect(win.hidden).toBe(true);
    expect(win.sent).toEqual(['sync-before-close']);
    expect(handle.phase).toBe('syncing');
    // 等待期間再按一次 X：不重複送
    expect(win.userClose()).toBe(true);
    expect(win.sent).toEqual(['sync-before-close']);
    // 別的視窗送來的不算
    ipc.emit('sync-close-ready', { sender: {} });
    expect(win.closed).toBe(0);
    ipc.emit('sync-close-ready', { sender: win.webContents });
    expect(win.closed).toBe(1);
    expect(win.destroyed).toBe(true);
    expect(handle.phase).toBe('closing');
  });

  it('畫面一直沒回：等滿上限就關；連關都關不掉（畫面卡住）就再過一段時間強制關', () => {
    vi.useFakeTimers();
    const win = new FakeWindow();
    // 模擬卡住：close() 什麼都沒發生
    win.close = () => {
      win.closed += 1;
    };
    setupCloseSync(win as unknown as CloseSyncWindow, fakeIpc() as never, { enabled: true });
    win.userClose();
    vi.advanceTimersByTime(CLOSE_SYNC_TIMEOUT_MS - 1);
    expect(win.closed).toBe(0);
    vi.advanceTimersByTime(1);
    expect(win.closed).toBe(1);
    expect(win.destroyed).toBe(false);
    vi.advanceTimersByTime(CLOSE_FORCE_AFTER_MS);
    expect(win.destroyed).toBe(true);
    expect(CLOSE_SYNC_TIMEOUT_MS).toBeGreaterThanOrEqual(3000);
    expect(CLOSE_SYNC_TIMEOUT_MS).toBeLessThanOrEqual(5000);
  });

  it('Windows 登出、關機時不攔；畫面已經當掉時直接關', () => {
    const a = new FakeWindow();
    setupCloseSync(a as unknown as CloseSyncWindow, fakeIpc() as never, { enabled: true });
    a.emit('query-session-end');
    expect(a.userClose()).toBe(false);
    expect(a.sent).toEqual([]);

    const b = new FakeWindow();
    b.contentsCrashed = true;
    setupCloseSync(b as unknown as CloseSyncWindow, fakeIpc() as never, { enabled: true });
    b.userClose();
    expect(b.sent).toEqual([]);
    expect(b.closed).toBe(1);
    expect(b.destroyed).toBe(true);
  });
});

// ── 測試用雲端設定 ──

describe('沙盒的測試用雲端設定', () => {
  const write = (value: unknown) => {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify(value));
    return { [SYNC_TEST_CONFIG_ENV]: file };
  };
  const good = { url: 'http://127.0.0.1:8765/', username: 'u', password: 'p', masterPassword: 'test-master' };

  it('沒開時不讀檔，回 NEW_SYNC_DISABLED', () => {
    const read = vi.spyOn(fs, 'readFileSync');
    expect(readSyncTestConfig(write(good), false)).toMatchObject({ ok: false, code: 'NEW_SYNC_DISABLED' });
    expect(read).not.toHaveBeenCalled();
  });

  it('打開時讀得到設定；沒設環境變數、壞檔、不是本機的網址、沒有主密碼都拒絕', () => {
    expect(readSyncTestConfig(write(good), true)).toEqual({ ok: true, config: good });
    expect(readSyncTestConfig(write({ ...good, url: 'http://localhost:9000/dav' }), true)).toMatchObject({ ok: true });
    expect(readSyncTestConfig({}, true)).toMatchObject({ ok: false, code: 'NO_TEST_CONFIG' });
    fs.writeFileSync(path.join(dir, 'bad.json'), '{');
    expect(readSyncTestConfig({ [SYNC_TEST_CONFIG_ENV]: path.join(dir, 'bad.json') }, true)).toMatchObject({ ok: false, code: 'BAD_TEST_CONFIG' });
    for (const url of ['https://app.koofr.net/dav/Koofr', 'http://192.168.1.5:8765/', 'ftp://127.0.0.1/', '']) {
      expect(readSyncTestConfig(write({ ...good, url }), true)).toMatchObject({ ok: false, code: 'BAD_TEST_CONFIG' });
    }
    expect(readSyncTestConfig(write({ ...good, masterPassword: '' }), true)).toMatchObject({ ok: false, code: 'BAD_TEST_CONFIG' });
  });

  it('沒開時不註冊任何 IPC，也不建立存檔點資料夾', () => {
    const handle = vi.fn();
    expect(setupNewSyncMainHandlers({ handle } as never, { enabled: false, env: {}, dataDir: dir })).toBe(false);
    expect(handle).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(setupNewSyncMainHandlers({ handle } as never, { enabled: true, env: {}, dataDir: dir })).toBe(true);
    expect(handle.mock.calls.map((c) => c[0])).toEqual(['sync-test-config-get', 'sync-savepoint-local']);
  });
});

// ── 本機存檔點資料夾 ──

describe('本機存檔點資料夾', () => {
  const name1 = savepointFileName('a1b2c3d4e5f6', new Date('2026-11-20T01:02:03Z'), 'manual');
  const name2 = savepointFileName('a1b2c3d4e5f6', new Date('2026-11-21T01:02:03Z'), 'auto');

  it('寫入、列出（含等待上傳記號）、讀回、改記號、刪除', () => {
    const store = createSavepointFileStore(path.join(dir, SAVEPOINT_DIR_NAME));
    expect(store.list()).toEqual([]);
    store.write(name1, new Uint8Array([1, 2, 3]), true);
    store.write(name2, new Uint8Array([4]), false);
    expect(store.list().sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: name1, pending: true },
      { name: name2, pending: false },
    ]);
    expect([...store.read(name1)!]).toEqual([1, 2, 3]);
    store.setPending(name1, false);
    expect(store.list().find((e) => e.name === name1)!.pending).toBe(false);
    store.delete(name1);
    store.delete(name1);
    expect(store.read(name1)).toBeNull();
    expect(store.list().map((e) => e.name)).toEqual([name2]);
    // 資料夾裡只有存檔點本身（沒有留下暫存檔）
    expect(fs.readdirSync(store.dir)).toEqual([name2]);
  });

  it('等待刪除：本機那份刪掉、留記號（list 標 deleting），delete 再把記號清掉', () => {
    const store = createSavepointFileStore(path.join(dir, SAVEPOINT_DIR_NAME));
    store.write(name1, new Uint8Array([1]), true);
    store.write(name2, new Uint8Array([2]), false);
    expect(handleSavepointRequest(store, { op: 'markDeleting', name: name1 })).toEqual({ ok: true });
    // 只在雲端的（本機沒有那份）也可以記
    const cloudOnly = savepointFileName('0f0f0f0f0f0f', new Date('2026-11-22T01:02:03Z'), 'manual');
    store.markDeleting(cloudOnly);
    expect(store.read(name1)).toBeNull();
    expect(store.list().sort((a, b) => a.name.localeCompare(b.name))).toEqual(
      [
        { name: name1, pending: false, deleting: true },
        { name: name2, pending: false },
        { name: cloudOnly, pending: false, deleting: true },
      ].sort((a, b) => a.name.localeCompare(b.name)),
    );
    store.delete(name1);
    store.delete(cloudOnly);
    expect(fs.readdirSync(store.dir)).toEqual([name2]);
  });

  it('不是存檔點檔名（例如想跳出資料夾）一律拒絕', () => {
    const store = createSavepointFileStore(path.join(dir, SAVEPOINT_DIR_NAME));
    for (const bad of ['..\\lifesync-data.json', '../x.lsync', 'lifesync-data.json', '', 42]) {
      expect(handleSavepointRequest(store, { op: 'write', name: bad, bytes: new Uint8Array([1]), pending: false })).toMatchObject({ ok: false, code: 'BAD_NAME' });
      expect(handleSavepointRequest(store, { op: 'delete', name: bad })).toMatchObject({ ok: false });
      expect(handleSavepointRequest(store, { op: 'markDeleting', name: bad })).toMatchObject({ ok: false, code: 'BAD_NAME' });
    }
    expect(handleSavepointRequest(store, { op: 'write', name: name1, bytes: 'not bytes', pending: false })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(handleSavepointRequest(store, { op: 'nope' })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

// ── 身分檔的新 IPC ──

describe('身分檔的新 IPC', () => {
  const register = (enabled: boolean) => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const listeners = new Map<string, (...args: unknown[]) => unknown>();
    const store = createSyncIdentityStore({ dir, enabled });
    setupSyncIdentityHandlers(
      { handle: (c: string, fn: (...args: unknown[]) => unknown) => handlers.set(c, fn), on: (c: string, fn: (...args: unknown[]) => unknown) => listeners.set(c, fn) } as never,
      store,
    );
    return { handlers, listeners, store };
  };

  it('沒開時只有 sync-identity-get（和改版前一樣）', () => {
    const { handlers, listeners } = register(false);
    expect([...handlers.keys()]).toEqual(['sync-identity-get']);
    expect([...listeners.keys()]).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('打開時：加存檔號碼（含同步版本）、更新、換代號', async () => {
    const { handlers, listeners, store } = register(true);
    expect([...handlers.keys()].sort()).toEqual(['sync-identity-bump', 'sync-identity-get', 'sync-identity-rotate', 'sync-identity-update']);
    expect(await handlers.get('sync-identity-bump')!()).toEqual({ ok: true, saveNumber: 1 });
    const event: { returnValue?: unknown } = {};
    listeners.get('sync-identity-bump-sync')!(event);
    expect(event.returnValue).toEqual({ ok: true, saveNumber: 2 });
    expect(JSON.parse(fs.readFileSync(path.join(dir, SYNC_IDENTITY_FILE_NAME), 'utf8')).saveNumber).toBe(2);

    // 畫面不能改 lastCommittedClock；格式不對的值回 IDENTITY_ERROR
    const updated = updateIdentityForIpc(store, { lastUploadedHash: 'abc', lastCommittedClock: 'forged', serverOffsetMs: 12 });
    expect(updated).toMatchObject({ ok: true, identity: { lastUploadedHash: 'abc', lastCommittedClock: null, serverOffsetMs: 12 } });
    expect(updateIdentityForIpc(store, { serverOffsetMs: 'x' })).toMatchObject({ ok: false, code: 'IDENTITY_ERROR' });

    // 換成指定的新代號（開檔時決定的）；格式不對或和現在一樣時不換
    const before = store.get().deviceId;
    expect(rotateIdentityForIpc(store, 'not-an-id')).toMatchObject({ ok: false, code: 'IDENTITY_ERROR' });
    expect(rotateIdentityForIpc(store, before)).toMatchObject({ ok: false, code: 'IDENTITY_ERROR' });
    expect(store.get().deviceId).toBe(before);
    const rotated = await handlers.get('sync-identity-rotate')!({}, '00aa11bb22cc');
    expect(rotated).toMatchObject({ ok: true, previousDeviceId: before, identity: { deviceId: '00aa11bb22cc', saveNumber: 2, lastUploadedHash: null } });
    // 不給代號時隨機產生
    expect(rotateIdentityForIpc(store, undefined)).toMatchObject({ ok: true, previousDeviceId: '00aa11bb22cc' });
  });

  it('lastCommittedClock 只在帶 _sync 的內容寫成功、沒被取代時記下', () => {
    const off = createSyncIdentityStore({ dir: path.join(dir, 'off'), enabled: false });
    expect(recordCommittedWrite(off, { _sync: { clock: 'c1' } }, { success: true })).toBe(false);
    expect(fs.existsSync(path.join(dir, 'off'))).toBe(false);

    const store = createSyncIdentityStore({ dir, enabled: true });
    expect(recordCommittedWrite(store, { notes: [] }, { success: true })).toBe(false);
    expect(recordCommittedWrite(store, { _sync: { clock: 'c1' } }, { success: true, superseded: true })).toBe(false);
    expect(recordCommittedWrite(store, { _sync: { clock: 'c1' } }, { success: false })).toBe(false);
    expect(store.get().lastCommittedClock).toBeNull();
    expect(recordCommittedWrite(store, { _sync: { clock: 'c2' } }, { success: true })).toBe(true);
    expect(store.get().lastCommittedClock).toBe('c2');
  });
});

// ── 資料檔的寫法（A34） ──

describe('資料檔的寫法', () => {
  it('沒有 _sync 時一個位元組都不變（和 JSON.stringify 縮排兩格相同）；有 _sync 時寫成最後一行', async () => {
    const storage = createStorage({ dataDir: dir });
    await storage.load();
    const plain = { notes: [{ id: 'n1', title: '測試' }], lotteryTickets: 3, cloudConfig: { url: '', password: '', masterPassword: '' } };
    await storage.save(plain);
    expect(fs.readFileSync(storage.dataFile, 'utf8')).toBe(JSON.stringify(plain, null, 2));

    const withSync = { ...plain, _sync: { formatVersion: 1, clock: 'x', base: { notes: [] } } };
    await storage.save(withSync);
    const text = fs.readFileSync(storage.dataFile, 'utf8');
    expect(JSON.parse(text)).toEqual(withSync);
    const lines = text.split('\n');
    expect(lines[lines.length - 2]).toBe(`  "_sync": ${JSON.stringify(withSync._sync)}`);
  });
});

// ── 第 6 階段：關掉新同步、重新啟動之前的同步；用戶自己打開時沒有測試用設定 ──

describe('關掉新同步之前的同步（syncBeforeQuit）', () => {
  it('請畫面存檔、同步，但不藏、不關視窗；畫面回報後，接下來的關窗直接關、不再同步一次', async () => {
    vi.useFakeTimers();
    const win = new FakeWindow();
    const fake = fakeIpc();
    const handle = setupCloseSync(win as unknown as CloseSyncWindow, fake as never, { enabled: true })!;
    const done = handle.syncBeforeQuit();
    expect(win.sent).toEqual(['sync-before-close']);
    expect(win.hidden).toBe(false);
    expect(handle.phase).toBe('syncing');
    // 等的時候用戶按 X：先擋下（不重複送）
    expect(win.userClose()).toBe(true);
    expect(win.sent).toEqual(['sync-before-close']);
    // 別的視窗送來的不算
    fake.ipc.emit('sync-close-ready', { sender: {} });
    expect(handle.phase).toBe('syncing');
    fake.ipc.emit('sync-close-ready', { sender: win.webContents });
    await done;
    expect(handle.phase).toBe('presynced');
    expect(win.destroyed).toBe(false);
    expect(win.closed).toBe(0);
    // 再做一次：什麼都不送
    await handle.syncBeforeQuit();
    expect(win.sent).toEqual(['sync-before-close']);
    // app.quit() 關窗：直接關，不再送 sync-before-close
    expect(win.userClose()).toBe(false);
    expect(win.destroyed).toBe(true);
    expect(win.sent).toEqual(['sync-before-close']);
  });

  it('畫面一直沒回：等滿上限就繼續；關窗卡住時照樣強制關', async () => {
    vi.useFakeTimers();
    const win = new FakeWindow();
    const fake = fakeIpc();
    const handle = setupCloseSync(win as unknown as CloseSyncWindow, fake as never, { enabled: true })!;
    const done = handle.syncBeforeQuit();
    vi.advanceTimersByTime(CLOSE_SYNC_TIMEOUT_MS);
    await done;
    expect(handle.phase).toBe('presynced');
    // 晚到的回報不會把視窗關掉
    fake.ipc.emit('sync-close-ready', { sender: win.webContents });
    expect(win.destroyed).toBe(false);
    // 關窗事件放行了，但視窗沒真的關（卡住）：過一段時間強制關
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    win.emit('close', event);
    expect(event.prevented).toBe(false);
    expect(win.destroyed).toBe(false);
    vi.advanceTimersByTime(CLOSE_FORCE_AFTER_MS);
    expect(win.destroyed).toBe(true);
  });

  it('做完之後沒關成（cancelPresync，例如開關檔寫不進去）：回到平常的樣子，之後關窗照樣先藏視窗、同步再關', async () => {
    vi.useFakeTimers();
    const win = new FakeWindow();
    const fake = fakeIpc();
    const handle = setupCloseSync(win as unknown as CloseSyncWindow, fake as never, { enabled: true })!;
    const done = handle.syncBeforeQuit();
    fake.ipc.emit('sync-close-ready', { sender: win.webContents });
    await done;
    expect(handle.phase).toBe('presynced');
    handle.cancelPresync();
    expect(handle.phase).toBe('open');
    // 之後用戶按 X：擋下來、藏視窗、再送一次 sync-before-close，畫面回報後才關
    expect(win.userClose()).toBe(true);
    expect(win.hidden).toBe(true);
    expect(win.sent).toEqual(['sync-before-close', 'sync-before-close']);
    expect(win.destroyed).toBe(false);
    fake.ipc.emit('sync-close-ready', { sender: win.webContents });
    expect(handle.phase).toBe('closing');
    expect(win.closed).toBeGreaterThan(0);
    // 已經在關的時候不會被改回去
    handle.cancelPresync();
    expect(handle.phase).toBe('closing');
  });

  it('畫面已經當掉：不送訊息，直接算做完', async () => {
    const win = new FakeWindow();
    win.contentsCrashed = true;
    const handle = setupCloseSync(win as unknown as CloseSyncWindow, fakeIpc() as never, { enabled: true })!;
    await handle.syncBeforeQuit();
    expect(win.sent).toEqual([]);
    expect(handle.phase).toBe('presynced');
  });
});

describe('雲端設定來源是 user（用戶在設定頁打開的）', () => {
  it('sync-test-config-get 回 USER_CONFIG，不讀測試用設定檔', () => {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:8765/', username: 'u', password: 'p', masterPassword: 'm' }));
    const env = { [SYNC_TEST_CONFIG_ENV]: file };
    const read = vi.spyOn(fs, 'readFileSync');
    expect(readSyncTestConfig(env, true, 'user')).toMatchObject({ ok: false, code: 'USER_CONFIG' });
    expect(read).not.toHaveBeenCalled();
    expect(readSyncTestConfig(env, false, 'user')).toMatchObject({ ok: false, code: 'NEW_SYNC_DISABLED' });
    expect(readSyncTestConfig(env, true, 'test')).toMatchObject({ ok: true });

    const handle = vi.fn();
    expect(setupNewSyncMainHandlers({ handle } as never, { enabled: true, env, dataDir: dir, configSource: 'user' })).toBe(true);
    const get = handle.mock.calls.find(([channel]) => channel === 'sync-test-config-get')![1] as () => unknown;
    expect(get()).toMatchObject({ ok: false, code: 'USER_CONFIG' });
  });
});
