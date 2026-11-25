// 電腦版新同步的開關檔（electron/newSyncSetting.ts，第 6 階段 S1–S3）：
// 嚴格的讀法（壞掉＝關、不改寫）、原子寫入、合併啟用紀錄不掉其他步驟，以及四個 IPC 的行為（寫完才重新啟動、開著要關先同步）。
// 一律在系統暫存資料夾裡的新資料夾測，不碰真實的 userData；內容都是編的測試資料。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNewSyncSettingStore,
  dataFileHasSyncMeta,
  parseActivationPatch,
  parseNewSyncSetting,
  setupNewSyncSettingHandlers,
} from '../electron/newSyncSetting.ts';
import type { NewSyncSettingHandlerOptions } from '../electron/newSyncSetting.ts';
import { NEW_SYNC_IPC, NEW_SYNC_SETTING_FILE_NAME, activationTargetOf, sameActivationTarget } from '../src/shared/newSyncSetting.ts';
import type { ActivationRecord, NewSyncSetting } from '../src/shared/newSyncSetting.ts';

let dir: string;
const fileIn = (d: string) => path.join(d, NEW_SYNC_SETTING_FILE_NAME);
const readFile = () => JSON.parse(fs.readFileSync(fileIn(dir), 'utf8'));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-new-sync-setting-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const fullActivation: ActivationRecord = {
  probe: {
    at: 1,
    ok: true,
    detail: '可以用',
    result: { mkcol: true, put: true, propfind: true, copy: false, move: null, delete: true, errors: [{ op: 'copy', code: 'UNSUPPORTED_METHOD', message: '501' }] },
    support: { copy: false },
  },
  firstSync: { at: 2, ok: true },
  galleryProbe: { at: 3, ok: true, result: { ok: true, reportsSize: true, move: 'keepsExisting', copy: 'overwrote', problems: [] } },
  galleryCopy: {
    at: 4,
    ok: true,
    status: 'done',
    total: 3,
    copied: 2,
    already: 1,
    failed: 0,
    sizeMismatch: [],
    existingDiffers: ['dog.png'],
    keptSeparately: ['dog.png'],
    overwroteServer: true,
  },
  savepoint: { at: 5, ok: true, name: '啟用新同步' },
  completedAt: 6,
};

const good: NewSyncSetting = { v: 1, enabled: true, enabledAt: 1000, disabledAt: null, activation: fullActivation };

describe('開關檔的格式（嚴格）', () => {
  it('完整、合格的內容原樣接受；空的 activation 也可以', () => {
    expect(parseNewSyncSetting(good)).toEqual(good);
    const withTarget = {
      ...good,
      activation: {
        ...fullActivation,
        target: { url: 'https://new.example.test/dav', username: 'a' },
        reset: { at: 7, detail: 'targetChanged' as const, from: { url: 'https://old.example.test/dav', username: 'a' } },
      },
    };
    expect(parseNewSyncSetting(withTarget)).toEqual(withTarget);
    expect(parseNewSyncSetting({ v: 1, enabled: false, enabledAt: null, disabledAt: 5, activation: {} })).toEqual({
      v: 1,
      enabled: false,
      enabledAt: null,
      disabledAt: 5,
      activation: {},
    });
  });

  it('版本不對、型別不對、少欄位、多欄位、不認得的步驟一律算壞掉', () => {
    const bad: unknown[] = [
      null,
      'on',
      [],
      { ...good, v: 2 },
      { ...good, v: '1' },
      { ...good, enabled: 'true' },
      { ...good, enabled: 1 },
      { ...good, enabledAt: '2026-11-25' },
      { ...good, enabledAt: -1 },
      { ...good, enabledAt: Number.NaN },
      { ...good, disabledAt: undefined },
      { v: 1, enabled: true, enabledAt: null, disabledAt: null },
      { ...good, extra: true },
      { ...good, activation: null },
      { ...good, activation: { cleanup: { at: 1, ok: true } } },
      { ...good, activation: { firstSync: { at: 1 } } },
      { ...good, activation: { firstSync: { at: 1, ok: true, extra: 1 } } },
      { ...good, activation: { firstSync: { at: 1, ok: 'yes' } } },
      { ...good, activation: { galleryCopy: { at: 1, ok: true, status: 'halfway' } } },
      { ...good, activation: { galleryCopy: { at: 1, ok: true, status: 'done', copied: -1 } } },
      { ...good, activation: { galleryCopy: { at: 1, ok: true, status: 'done', sizeMismatch: [1] } } },
      { ...good, activation: { galleryCopy: { at: 1, ok: true, status: 'done', existingDiffers: 'dog.png' } } },
      { ...good, activation: { galleryCopy: { at: 1, ok: true, status: 'done', keptSeparately: [null] } } },
      { ...good, activation: { target: { url: 'https://x.test', username: 'a', password: 'p' } } },
      { ...good, activation: { target: { url: 'https://x.test' } } },
      { ...good, activation: { reset: { at: 1, detail: 'whatever' } } },
      { ...good, activation: { reset: { at: 1, detail: 'targetChanged', from: { url: 1, username: 'a' } } } },
      { ...good, activation: { galleryProbe: { at: 1, ok: true, result: { ok: true, reportsSize: true, move: 'maybe', copy: 'error', problems: [] } } } },
      { ...good, activation: { probe: { at: 1, ok: true, result: { mkcol: true } } } },
      { ...good, activation: { probe: { at: 1, ok: true, support: { copy: 'no' } } } },
      { ...good, activation: { completedAt: 'now' } },
    ];
    for (const raw of bad) expect(parseNewSyncSetting(raw), JSON.stringify(raw)).toBeNull();
  });

  it('啟用紀錄的部分內容：每個出現的步驟都要完全合格，回傳的是複本', () => {
    const patch = { firstSync: { at: 9, ok: false, detail: 'OFFLINE' } };
    const parsed = parseActivationPatch(patch);
    expect(parsed).toEqual(patch);
    expect(parsed).not.toBe(patch);
    expect(parsed?.firstSync).not.toBe(patch.firstSync);
    expect(parseActivationPatch({})).toEqual({});
    expect(parseActivationPatch({ firstSync: null })).toBeNull();
    expect(parseActivationPatch({ firstSync: { at: 9, ok: false }, nope: 1 })).toBeNull();
    expect(parseActivationPatch(Object.create({ firstSync: { at: 1, ok: true } }))).toBeNull();
  });
});

describe('讀開關檔', () => {
  it('沒有檔＝關（不是壞掉），也不建立任何檔案或資料夾', () => {
    const missing = path.join(dir, 'not-created');
    const warn = vi.fn();
    const store = createNewSyncSettingStore({ dir: missing, warn });
    expect(store.read()).toEqual({ setting: null, corrupt: false });
    expect(fs.existsSync(missing)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('讀得懂就照用（開頭有 BOM 也可以）', () => {
    fs.writeFileSync(fileIn(dir), '﻿' + JSON.stringify(good));
    expect(createNewSyncSettingStore({ dir }).read()).toEqual({ setting: good, corrupt: false });
  });

  it('壞掉（不是 JSON、版本不對）：當成關、記一行警告，檔案一個位元組都不改', () => {
    for (const text of ['{not json', JSON.stringify({ ...good, v: 99 }), '']) {
      fs.writeFileSync(fileIn(dir), text);
      const warn = vi.fn();
      const store = createNewSyncSettingStore({ dir, warn });
      expect(store.read()).toEqual({ setting: null, corrupt: true });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(fileIn(dir), 'utf8')).toBe(text);
      expect(fs.readdirSync(dir)).toEqual([NEW_SYNC_SETTING_FILE_NAME]);
    }
  });
});

describe('寫開關檔', () => {
  it('原子寫入：暫存檔寫完才改名；不留下暫存檔；格式不對時不寫', () => {
    const store = createNewSyncSettingStore({ dir });
    const renames: Array<[string, string]> = [];
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      renames.push([String(from), String(to)]);
      // 改名的那一刻，正式檔還沒出現，暫存檔已經是完整的內容
      expect(fs.existsSync(fileIn(dir))).toBe(false);
      expect(JSON.parse(fs.readFileSync(from, 'utf8'))).toEqual(good);
      return realRename(from, to);
    });
    store.write(good);
    expect(renames).toHaveLength(1);
    expect(renames[0][1]).toBe(fileIn(dir));
    expect(readFile()).toEqual(good);
    expect(fs.readdirSync(dir)).toEqual([NEW_SYNC_SETTING_FILE_NAME]);
    expect(() => store.write({ ...good, enabled: 'yes' } as unknown as NewSyncSetting)).toThrow(TypeError);
    expect(readFile()).toEqual(good);
  });

  it('寫到一半失敗（改名失敗）：舊檔不變，暫存檔清掉', () => {
    const store = createNewSyncSettingStore({ dir, retryDelayMs: 0 });
    store.write(good);
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    expect(() => store.write({ ...good, enabled: false })).toThrow('disk full');
    vi.restoreAllMocks();
    expect(readFile()).toEqual(good);
    expect(fs.readdirSync(dir)).toEqual([NEW_SYNC_SETTING_FILE_NAME]);
  });

  it('打開記 enabledAt、關掉記 disabledAt；activation 關了再開都保留', () => {
    let now = 1000;
    const store = createNewSyncSettingStore({ dir, now: () => now });
    expect(store.setEnabled(true)).toEqual({ v: 1, enabled: true, enabledAt: 1000, disabledAt: null, activation: {} });
    store.mergeActivation({ firstSync: { at: 1100, ok: true } });
    now = 2000;
    expect(store.setEnabled(false)).toEqual({ v: 1, enabled: false, enabledAt: 1000, disabledAt: 2000, activation: { firstSync: { at: 1100, ok: true } } });
    now = 3000;
    expect(store.setEnabled(true)).toEqual({ v: 1, enabled: true, enabledAt: 3000, disabledAt: 2000, activation: { firstSync: { at: 1100, ok: true } } });
    expect(readFile()).toEqual(store.read().setting);
  });

  it('F14 第 1 點：關著時打開（OFF→ON）一定拿掉上次的 probe（要重新檢查雲端）；開著時再按打開不動', () => {
    let now = 1000;
    const store = createNewSyncSettingStore({ dir, now: () => now });
    store.write({ ...good, enabled: false, disabledAt: 900 });
    now = 2000;
    const { probe: _probe, ...withoutProbe } = fullActivation;
    expect(store.setEnabled(true)).toEqual({ v: 1, enabled: true, enabledAt: 2000, disabledAt: 900, activation: withoutProbe });
    expect(readFile()).toEqual(store.read().setting);
    // 已經開著（例如重送一次）：什麼都不拿掉
    store.mergeActivation({ probe: fullActivation.probe });
    now = 3000;
    expect(store.setEnabled(true).activation).toEqual(fullActivation);
    // 關掉時也不拿掉
    expect(store.setEnabled(false).activation).toEqual(fullActivation);
  });

  it('原本的檔壞掉時，用戶按開關：壞檔改名保留，再寫新的', () => {
    fs.writeFileSync(fileIn(dir), '{broken');
    const store = createNewSyncSettingStore({ dir, now: () => Date.UTC(2026, 10, 25, 1, 2, 3), warn: () => {} });
    expect(store.setEnabled(true)).toMatchObject({ enabled: true, activation: {} });
    const kept = fs.readdirSync(dir).filter((n) => n.includes('.corrupt-'));
    expect(kept).toEqual([`${NEW_SYNC_SETTING_FILE_NAME}.corrupt-20261125T010203Z`]);
    expect(fs.readFileSync(path.join(dir, kept[0]), 'utf8')).toBe('{broken');
  });
});

describe('合併啟用紀錄', () => {
  it('patch 裡有的步驟整個換掉，沒有的保留；enabled、時間不動', () => {
    const store = createNewSyncSettingStore({ dir });
    store.write(good);
    const merged = store.mergeActivation({ firstSync: { at: 50, ok: false, detail: 'OFFLINE' }, completedAt: 60 });
    expect(merged).toEqual({ ...fullActivation, firstSync: { at: 50, ok: false, detail: 'OFFLINE' }, completedAt: 60 });
    expect(readFile()).toEqual({ ...good, activation: merged });
    // 空的 patch：什麼都不掉
    expect(store.mergeActivation({})).toEqual(merged);
  });

  it('F14 第 1 點：patch 的雲端（target）和紀錄的不一樣 → 之前的步驟全部拿掉、留下 reset；一樣或紀錄沒有雲端時照常合併', () => {
    const store = createNewSyncSettingStore({ dir, now: () => 7777 });
    const oldTarget = { url: 'https://old.example.test/dav', username: 'a' };
    const newTarget = { url: 'https://new.example.test/dav', username: 'a' };
    // 紀錄還沒有雲端（舊版）：記上，步驟留著
    store.write(good);
    expect(store.mergeActivation({ target: oldTarget })).toEqual({ ...fullActivation, target: oldTarget });
    // 同一個雲端：照常合併
    expect(store.mergeActivation({ target: oldTarget, firstSync: { at: 8, ok: true } })).toEqual({ ...fullActivation, target: oldTarget, firstSync: { at: 8, ok: true } });
    // 換了雲端
    const probe = { at: 9, ok: true, detail: 'ok' };
    const reset = store.mergeActivation({ target: newTarget, probe });
    expect(reset).toEqual({ target: newTarget, probe, reset: { at: 7777, detail: 'targetChanged', from: oldTarget } });
    expect(readFile()).toEqual({ ...good, activation: reset });
    // 之後的合併保留 reset
    expect(store.mergeActivation({ firstSync: { at: 10, ok: true } })).toEqual({ ...reset, firstSync: { at: 10, ok: true } });
  });

  it('雲端整理成可以比較的樣子：大小寫、結尾斜線、空白、網址裡的帳號密碼都去掉', () => {
    expect(activationTargetOf('  HTTPS://User:Secret@Dav.Example.TEST:443/Remote.php/DAV/// ', ' bob ')).toEqual({
      url: 'https://dav.example.test/Remote.php/DAV',
      username: 'bob',
    });
    expect(JSON.stringify(activationTargetOf('https://u:pw@x.test/', 'u'))).not.toContain('pw');
    expect(activationTargetOf('not a url//', 'x')).toEqual({ url: 'not a url', username: 'x' });
    expect(sameActivationTarget(activationTargetOf('https://x.test/dav/', 'a'), activationTargetOf('https://X.test/dav', 'a '))).toBe(true);
    expect(sameActivationTarget(activationTargetOf('https://x.test/dav', 'a'), activationTargetOf('https://x.test/dav', 'b'))).toBe(false);
    expect(sameActivationTarget(undefined, activationTargetOf('https://x.test/dav', 'a'))).toBe(false);
  });

  it('還沒有開關檔（沙盒 --new-sync）：建一個 enabled: false 的檔放紀錄', () => {
    const store = createNewSyncSettingStore({ dir });
    expect(store.mergeActivation({ firstSync: { at: 1, ok: true } })).toEqual({ firstSync: { at: 1, ok: true } });
    expect(readFile()).toEqual({ v: 1, enabled: false, enabledAt: null, disabledAt: null, activation: { firstSync: { at: 1, ok: true } } });
  });

  it('開關檔壞掉：丟錯，不改寫', () => {
    fs.writeFileSync(fileIn(dir), '{broken');
    const store = createNewSyncSettingStore({ dir, warn: () => {} });
    expect(() => store.mergeActivation({ firstSync: { at: 1, ok: true } })).toThrow(/will not be rewritten/);
    expect(fs.readFileSync(fileIn(dir), 'utf8')).toBe('{broken');
  });
});

describe('本機資料檔有沒有 _sync（只讀）', () => {
  it('有 _sync 物件才算；沒有檔、壞檔、_sync 不是物件都算沒有', async () => {
    const file = path.join(dir, 'lifesync-data.json');
    expect(await dataFileHasSyncMeta(file)).toBe(false);
    fs.writeFileSync(file, '{oops');
    expect(await dataFileHasSyncMeta(file)).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ majorTasks: [], _sync: 'x' }));
    expect(await dataFileHasSyncMeta(file)).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ majorTasks: [] }));
    expect(await dataFileHasSyncMeta(file)).toBe(false);
    const withSync = JSON.stringify({ majorTasks: [], _sync: { v: 1, dataSetId: 'd' } });
    fs.writeFileSync(file, withSync);
    const before = fs.statSync(file).mtimeMs;
    expect(await dataFileHasSyncMeta(file)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(withSync);
    expect(fs.statSync(file).mtimeMs).toBe(before);
  });
});

// ── IPC ──

function setup(overrides: Partial<NewSyncSettingHandlerOptions> & { active: boolean }, env: NodeJS.ProcessEnv = {}) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const order: string[] = [];
  const store = createNewSyncSettingStore({ dir, now: () => 5000, warn: () => {} });
  const realSetEnabled = store.setEnabled;
  store.setEnabled = (enabled) => {
    order.push(`write:${enabled}`);
    return realSetEnabled(enabled);
  };
  const preflight = vi.fn(async () => ({ ok: true as const, lifeSyncExists: false, hasDeviceFiles: false, localHasSync: false }));
  const options: NewSyncSettingHandlerOptions = {
    store,
    configSource: null,
    env,
    preflight,
    relaunch: vi.fn(() => order.push('relaunch')),
    schedule: (fn) => fn(),
    ...overrides,
  };
  setupNewSyncSettingHandlers({ handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, fn) } as never, options);
  const call = async (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args);
  return { handlers, call, order, options, preflight };
}

describe('開關的 IPC', () => {
  it('四個一定註冊；關著時 get 只讀（不建立檔案）、activation-record 回 NEW_SYNC_DISABLED 不寫', async () => {
    const { handlers, call } = setup({ active: false });
    expect([...handlers.keys()].sort()).toEqual(Object.values(NEW_SYNC_IPC).sort());
    expect(await call(NEW_SYNC_IPC.settingGet)).toEqual({ active: false, configSource: null, setting: null, corrupt: false });
    expect(await call(NEW_SYNC_IPC.activationRecord, { firstSync: { at: 1, ok: true } })).toMatchObject({ ok: false, code: 'NEW_SYNC_DISABLED' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('get 回報壞掉的檔（corrupt: true）；開著時帶 configSource', async () => {
    fs.writeFileSync(fileIn(dir), '{broken');
    expect(await setup({ active: false }).call(NEW_SYNC_IPC.settingGet)).toEqual({ active: false, configSource: null, setting: null, corrupt: true });
    fs.writeFileSync(fileIn(dir), JSON.stringify(good));
    expect(await setup({ active: true, configSource: 'user' }).call(NEW_SYNC_IPC.settingGet)).toEqual({
      active: true,
      configSource: 'user',
      setting: good,
      corrupt: false,
    });
  });

  it('set：請求格式不對回 BAD_REQUEST，不寫、不重新啟動', async () => {
    const { call, options } = setup({ active: false });
    for (const request of [undefined, null, true, {}, { enabled: 'true' }, { enabled: true, extra: 1 }, [true]]) {
      expect(await call(NEW_SYNC_IPC.settingSet, request), JSON.stringify(request)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(options.relaunch).not.toHaveBeenCalled();
  });

  it('set 關→開：寫好開關檔（enabledAt）才重新啟動；不做關窗前同步', async () => {
    const syncBeforeDisable = vi.fn(async () => {});
    const { call, order } = setup({ active: false, syncBeforeDisable });
    expect(await call(NEW_SYNC_IPC.settingSet, { enabled: true })).toEqual({ ok: true, relaunching: true });
    expect(order).toEqual(['write:true', 'relaunch']);
    expect(syncBeforeDisable).not.toHaveBeenCalled();
    expect(readFile()).toEqual({ v: 1, enabled: true, enabledAt: 5000, disabledAt: null, activation: {} });
  });

  it('set 開→關：先做關窗前同步，再寫開關檔（disabledAt，activation 保留），最後重新啟動', async () => {
    fs.writeFileSync(fileIn(dir), JSON.stringify(good));
    const { call, order } = setup({
      active: true,
      configSource: 'user',
      syncBeforeDisable: async () => {
        order.push('sync');
      },
    });
    expect(await call(NEW_SYNC_IPC.settingSet, { enabled: false })).toEqual({ ok: true, relaunching: true });
    expect(order).toEqual(['sync', 'write:false', 'relaunch']);
    expect(readFile()).toEqual({ ...good, enabled: false, disabledAt: 5000 });
  });

  it('set 開→關時同步失敗也照樣關', async () => {
    fs.writeFileSync(fileIn(dir), JSON.stringify(good));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { call, order } = setup({
      active: true,
      configSource: 'user',
      syncBeforeDisable: async () => {
        throw new Error('offline');
      },
    });
    expect(await call(NEW_SYNC_IPC.settingSet, { enabled: false })).toEqual({ ok: true, relaunching: true });
    expect(order).toEqual(['write:false', 'relaunch']);
  });

  it('set 開→關：同步完了開關檔卻寫不進去：回 WRITE_FAILED、不重新啟動，關窗前同步改回平常的樣子（cancelSyncBeforeDisable）', async () => {
    fs.writeFileSync(fileIn(dir), JSON.stringify(good));
    const { call, order, options } = setup({
      active: true,
      configSource: 'user',
      syncBeforeDisable: async () => {
        order.push('sync');
      },
      cancelSyncBeforeDisable: () => {
        order.push('cancelPresync');
      },
    });
    vi.spyOn(fs, 'openSync').mockImplementation(() => {
      throw Object.assign(new Error('read-only'), { code: 'EROFS' });
    });
    expect(await call(NEW_SYNC_IPC.settingSet, { enabled: false })).toMatchObject({ ok: false, code: 'WRITE_FAILED' });
    expect(order).toEqual(['sync', 'write:false', 'cancelPresync']);
    expect(options.relaunch).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(readFile()).toEqual(good);
  });

  it('set 關→開寫不進去：沒做關窗前同步，也不用改回去', async () => {
    const cancelSyncBeforeDisable = vi.fn();
    const { call } = setup({ active: false, syncBeforeDisable: vi.fn(async () => {}), cancelSyncBeforeDisable });
    vi.spyOn(fs, 'openSync').mockImplementation(() => {
      throw Object.assign(new Error('read-only'), { code: 'EROFS' });
    });
    expect(await call(NEW_SYNC_IPC.settingSet, { enabled: true })).toMatchObject({ ok: false, code: 'WRITE_FAILED' });
    expect(cancelSyncBeforeDisable).not.toHaveBeenCalled();
  });

  it('set 寫不進去：回 WRITE_FAILED，不重新啟動', async () => {
    const { call, options } = setup({ active: false });
    vi.spyOn(fs, 'openSync').mockImplementation(() => {
      throw Object.assign(new Error('read-only'), { code: 'EROFS' });
    });
    expect(await call(NEW_SYNC_IPC.settingSet, { enabled: true })).toMatchObject({ ok: false, code: 'WRITE_FAILED' });
    expect(options.relaunch).not.toHaveBeenCalled();
  });

  it('set 和檔案裡一樣：不寫；這次啟動的狀態已經是那樣就不重新啟動', async () => {
    const { call, order } = setup({ active: false });
    expect(await call(NEW_SYNC_IPC.settingSet, { enabled: false })).toEqual({ ok: true, relaunching: false });
    expect(order).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([]);
    // 壞掉的檔＝關：要關時不碰它
    fs.writeFileSync(fileIn(dir), '{broken');
    expect(await setup({ active: false }).call(NEW_SYNC_IPC.settingSet, { enabled: false })).toEqual({ ok: true, relaunching: false });
    expect(fs.readFileSync(fileIn(dir), 'utf8')).toBe('{broken');
    // 上次寫好了、卻沒重新啟動（這次還是關著）：再按一次就重新啟動，不重寫
    fs.writeFileSync(fileIn(dir), JSON.stringify(good));
    const again = setup({ active: false });
    expect(await again.call(NEW_SYNC_IPC.settingSet, { enabled: true })).toEqual({ ok: true, relaunching: true });
    expect(again.order).toEqual(['relaunch']);
    expect(readFile()).toEqual(good);
  });

  it('沙盒 --new-sync（測試開關）開著時改開關檔：下次啟動一樣是開的，不同步、不重新啟動', async () => {
    const env = { LIFESYNC_DATA_DIR: dir, LIFESYNC_NEW_SYNC: '1' };
    const syncBeforeDisable = vi.fn(async () => {});
    const on = setup({ active: true, configSource: 'test', syncBeforeDisable }, env);
    expect(await on.call(NEW_SYNC_IPC.settingSet, { enabled: true })).toEqual({ ok: true, relaunching: false });
    expect(await on.call(NEW_SYNC_IPC.settingSet, { enabled: false })).toEqual({ ok: true, relaunching: false });
    expect(syncBeforeDisable).not.toHaveBeenCalled();
    expect(on.order).toEqual(['write:true', 'write:false']);
  });

  it('activation-record（開著）：合併、不掉其他步驟；格式不對回 BAD_REQUEST；檔壞掉回 WRITE_FAILED', async () => {
    fs.writeFileSync(fileIn(dir), JSON.stringify(good));
    const { call } = setup({ active: true, configSource: 'user' });
    const result = await call(NEW_SYNC_IPC.activationRecord, { savepoint: { at: 77, ok: true, name: '啟用新同步' } });
    expect(result).toEqual({ ok: true, activation: { ...fullActivation, savepoint: { at: 77, ok: true, name: '啟用新同步' } } });
    expect(await call(NEW_SYNC_IPC.activationRecord, { savepoint: { at: 'x', ok: true } })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(await call(NEW_SYNC_IPC.activationRecord, 'probe')).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(readFile().activation.savepoint).toEqual({ at: 77, ok: true, name: '啟用新同步' });
    fs.writeFileSync(fileIn(dir), '{broken');
    expect(await call(NEW_SYNC_IPC.activationRecord, { firstSync: { at: 1, ok: true } })).toMatchObject({ ok: false, code: 'WRITE_FAILED' });
    expect(fs.readFileSync(fileIn(dir), 'utf8')).toBe('{broken');
  });

  it('preflight 原樣轉給檢查函式（關著也可以用）', async () => {
    const { call, preflight } = setup({ active: false });
    const config = { type: 'webdav', url: 'http://127.0.0.1:1/', username: 'u', password: 'p', masterPassword: 'm', enabled: true };
    expect(await call(NEW_SYNC_IPC.preflight, config)).toMatchObject({ ok: true });
    expect(preflight).toHaveBeenCalledWith(config);
  });
});
