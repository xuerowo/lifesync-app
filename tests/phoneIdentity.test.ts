// 手機版的裝置身分檔（src/platform/phoneIdentity.ts）：對照 tests/syncIdentity.test.ts（電腦版）——建立、存檔號碼先寫進檔案、
// 寫入失敗時不變、壞檔改名保留後重建、update、rotate，另外加上手機版才有的：非同步呼叫一次只做一件、只碰 root 'identity'、
// 讀檔出錯（不是沒有檔）時不重建。檔案外掛一律用記憶體裡的假外掛（tests/fakeDurableFilesPlugin.ts），內容都是編的測試資料。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeFilesPlugin } from './fakeDurableFilesPlugin.ts';
import type { FakeFilesPlugin } from './fakeDurableFilesPlugin.ts';
import {
  createPhoneIdentityApi,
  createPhoneIdentityStore,
  IDENTITY_ROOT,
  newDeviceId,
  recordCommittedWrite,
  SYNC_IDENTITY_FILE_NAME,
} from '../src/platform/phoneIdentity.ts';

const FILE = SYNC_IDENTITY_FILE_NAME;
const readFile = (files: FakeFilesPlugin) => JSON.parse(files.text('identity', FILE)!);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('手機版身分檔', () => {
  it('放在 root identity 的 lifesync-sync-device.json（和資料檔分開，備份帶不走）', () => {
    expect(IDENTITY_ROOT).toBe('identity');
    expect(FILE).toBe('lifesync-sync-device.json');
    expect(createPhoneIdentityStore({ files: createFakeFilesPlugin() }).file).toBe(FILE);
  });

  it('第一次用時建立：新的 12 位十六進位 deviceId、存檔號碼 0；重新啟動後讀到同一份', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files });
    expect(files.roots.identity.size).toBe(0);
    const { identity, status } = await store.load();
    expect(status).toBe('created');
    expect(identity).toEqual({
      v: 1,
      deviceId: expect.stringMatching(/^[0-9a-f]{12}$/),
      newSyncEnabled: true,
      saveNumber: 0,
      lastCommittedClock: null,
      lastUploadedHash: null,
    });
    expect(readFile(files)).toEqual(identity);
    // 格式和電腦版一樣（縮排兩格、結尾換行）
    expect(files.text('identity', FILE)).toBe(JSON.stringify(identity, null, 2) + '\n');
    const again = await createPhoneIdentityStore({ files }).load();
    expect(again).toEqual({ identity, status: 'existing' });
    // 從頭到尾只碰 root identity
    expect(files.calls.every((c) => c.root === 'identity')).toBe(true);
    expect(files.roots.data.size).toBe(0);
  });

  it('newDeviceId：12 位小寫十六進位，每次不同', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newDeviceId()));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{12}$/);
  });

  it('get：還沒 load 時先 load；之後不再讀檔', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files, randomDeviceId: () => 'aaaaaaaaaaaa' });
    expect((await store.get()).deviceId).toBe('aaaaaaaaaaaa');
    const reads = files.calls.filter((c) => c.method === 'readText').length;
    await store.get();
    expect(files.calls.filter((c) => c.method === 'readText').length).toBe(reads);
  });

  it('bumpSaveNumber：加一並寫進檔案後才回傳；重新啟動後號碼還在', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files });
    expect(await store.bumpSaveNumber()).toBe(1);
    expect(readFile(files).saveNumber).toBe(1);
    expect(await store.bumpSaveNumber()).toBe(2);
    expect(readFile(files).saveNumber).toBe(2);
    const restarted = createPhoneIdentityStore({ files });
    expect(await restarted.bumpSaveNumber()).toBe(3);
    expect(readFile(files).saveNumber).toBe(3);
  });

  it('bumpSaveNumber 等身分檔真的寫完才回傳（寫入停住時號碼還沒交出去）', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files });
    await store.load();
    const held = files.holdWrites();
    let settled = false;
    const bump = store.bumpSaveNumber().then((n) => {
      settled = true;
      return n;
    });
    await vi.waitFor(() => expect(held.waiting).toBe(1));
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    expect(readFile(files).saveNumber).toBe(0);
    held.release();
    expect(await bump).toBe(1);
    expect(readFile(files).saveNumber).toBe(1);
  });

  it('同時要很多個號碼：一次只寫一個，號碼不重複、不跳號，檔案裡的號碼不會倒退', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files });
    const seen: number[] = [];
    const realWrite = files.writeText.bind(files);
    vi.spyOn(files, 'writeText').mockImplementation(async (options) => {
      await new Promise((r) => setTimeout(r, Math.random() * 5));
      await realWrite(options);
      seen.push(JSON.parse(options.text).saveNumber);
    });
    const numbers = await Promise.all([
      store.bumpSaveNumber(),
      store.bumpSaveNumber(),
      store.update({ lastUploadedHash: 'h' }),
      store.bumpSaveNumber(),
      store.bumpSaveNumber(),
      store.bumpSaveNumber(),
    ]);
    expect([numbers[0], numbers[1], numbers[3], numbers[4], numbers[5]]).toEqual([1, 2, 3, 4, 5]);
    expect(files.maxConcurrentWrites).toBe(1);
    // 第一次是 load 建立的 0；之後一路往上（update 那次維持 2）
    expect(seen).toEqual([0, 1, 2, 2, 3, 4, 5]);
    expect(readFile(files)).toMatchObject({ saveNumber: 5, lastUploadedHash: 'h' });
  });

  it('寫不進去（磁碟滿、讀寫錯誤）：丟錯、檔案和號碼都不變；之後再試號碼接著原本的', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files });
    expect(await store.bumpSaveNumber()).toBe(1);
    const before = files.text('identity', FILE);
    for (const code of ['NO_SPACE', 'IO_ERROR'] as const) {
      files.failNext('writeText', code);
      await expect(store.bumpSaveNumber()).rejects.toMatchObject({ code });
      expect(files.text('identity', FILE)).toBe(before);
      expect((await store.get()).saveNumber).toBe(1);
    }
    files.failNext('writeText', 'NO_SPACE');
    await expect(store.update({ lastUploadedHash: 'x' })).rejects.toMatchObject({ code: 'NO_SPACE' });
    files.failNext('writeText', 'NO_SPACE');
    await expect(store.rotate()).rejects.toMatchObject({ code: 'NO_SPACE' });
    expect((await store.get()).lastUploadedHash).toBeNull();
    expect(files.text('identity', FILE)).toBe(before);
    expect(await store.bumpSaveNumber()).toBe(2);
  });

  it('第一次建立時寫不進去：丟錯；下次再試照樣建立', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files, randomDeviceId: () => 'abcabcabcabc' });
    files.failNext('writeText', 'NO_SPACE');
    await expect(store.load()).rejects.toMatchObject({ code: 'NO_SPACE' });
    expect(files.roots.identity.size).toBe(0);
    expect(await store.load()).toMatchObject({ status: 'created', identity: { deviceId: 'abcabcabcabc' } });
  });

  it('讀檔出錯（不是沒有這個檔）：丟錯，不重建、不改名，身分檔原封不動', async () => {
    const files = createFakeFilesPlugin();
    await createPhoneIdentityStore({ files, randomDeviceId: () => 'bbbbbbbbbbbb' }).bumpSaveNumber();
    const before = files.text('identity', FILE);
    files.failNext('readText', 'IO_ERROR');
    const store = createPhoneIdentityStore({ files, randomDeviceId: () => 'cccccccccccc' });
    await expect(store.load()).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(files.text('identity', FILE)).toBe(before);
    expect([...files.roots.identity.keys()]).toEqual([FILE]);
    // 下次讀得到就照常
    expect(await store.load()).toMatchObject({ status: 'existing', identity: { deviceId: 'bbbbbbbbbbbb', saveNumber: 1 } });
  });

  it('開頭有 BOM 也讀得懂', async () => {
    const files = createFakeFilesPlugin();
    const good = { v: 1, deviceId: '0123456789ab', newSyncEnabled: true, saveNumber: 7, lastCommittedClock: null, lastUploadedHash: null };
    files.put('identity', FILE, String.fromCharCode(0xfeff) + JSON.stringify(good));
    expect(await createPhoneIdentityStore({ files }).load()).toEqual({ identity: good, status: 'existing' });
  });

  it('身分檔壞掉或格式不對：改名保留，用新的 deviceId 重建（之後開檔會因為對不上而換身分，不會共用舊的）', async () => {
    for (const bad of ['{"v":1,', '[]', '', JSON.stringify({ v: 2, deviceId: 'eeeeeeeeeeee' }), JSON.stringify({ v: 1, deviceId: 'XYZ' })]) {
      const files = createFakeFilesPlugin();
      files.put('identity', FILE, bad);
      const store = createPhoneIdentityStore({ files, randomDeviceId: () => 'cccccccccccc', now: () => new Date('2026-11-24T12:34:56.789Z') });
      const result = await store.load();
      expect(result.status).toBe('replaced-corrupt');
      expect(result.identity).toMatchObject({ deviceId: 'cccccccccccc', saveNumber: 0 });
      expect(result.preservedAs).toBe(`${FILE}.corrupt-20261124T123456Z`);
      expect(files.text('identity', result.preservedAs!)).toBe(bad);
      expect(readFile(files).deviceId).toBe('cccccccccccc');
    }
  });

  it('同一秒又壞一次：外掛不准蓋掉先前保留的檔，改用下一個名字，兩份都留著', async () => {
    const files = createFakeFilesPlugin();
    const now = () => new Date('2026-11-24T12:34:56.000Z');
    files.put('identity', FILE, 'first broken');
    expect((await createPhoneIdentityStore({ files, now }).load()).preservedAs).toBe(`${FILE}.corrupt-20261124T123456Z`);
    files.put('identity', FILE, 'second broken');
    expect((await createPhoneIdentityStore({ files, now }).load()).preservedAs).toBe(`${FILE}.corrupt-20261124T123456Z-2`);
    expect(files.text('identity', `${FILE}.corrupt-20261124T123456Z`)).toBe('first broken');
    expect(files.text('identity', `${FILE}.corrupt-20261124T123456Z-2`)).toBe('second broken');
  });

  it('壞檔改名失敗（不是名字被用掉）：丟錯，壞檔還在原位，沒有建新的', async () => {
    const files = createFakeFilesPlugin();
    files.put('identity', FILE, 'broken');
    files.failNext('rename', 'IO_ERROR');
    await expect(createPhoneIdentityStore({ files }).load()).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(files.text('identity', FILE)).toBe('broken');
    expect(files.roots.identity.size).toBe(1);
  });

  it('update：只改同步引擎的欄位，立刻寫入；格式不對時拒絕，檔案不變', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files });
    const updated = await store.update({ lastCommittedClock: '0001700000000000:0000:aaaaaaaaaaaa', lastUploadedHash: 'sha256:abc', serverOffsetMs: -1500 });
    expect(readFile(files)).toEqual(updated);
    expect(updated).toMatchObject({ lastCommittedClock: '0001700000000000:0000:aaaaaaaaaaaa', lastUploadedHash: 'sha256:abc', serverOffsetMs: -1500 });
    await expect(store.update({ serverOffsetMs: Number.NaN })).rejects.toThrow(TypeError);
    expect(readFile(files)).toEqual(updated);
    expect((await store.update({ lastUploadedHash: null })).lastUploadedHash).toBeNull();
    // 放棄的資料組代號（A49）：rotate 之後還留著
    expect((await store.update({ abandonedDataSets: ['0123456789abcdef'] })).abandonedDataSets).toEqual(['0123456789abcdef']);
    await expect(store.update({ abandonedDataSets: ['not-a-set'] })).rejects.toThrow();
    expect((await store.rotate()).identity.abandonedDataSets).toEqual(['0123456789abcdef']);
  });

  it('rotate：換新的 deviceId，存檔號碼照常往上、清掉 lastUploadedHash；隨機抽到一樣的就重抽', async () => {
    const ids = ['111111111111', '111111111111', '222222222222'];
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files, randomDeviceId: () => ids.shift()! });
    await store.bumpSaveNumber();
    await store.update({ lastUploadedHash: 'h' });
    const { identity, previousDeviceId } = await store.rotate();
    expect(previousDeviceId).toBe('111111111111');
    expect(identity).toMatchObject({ deviceId: '222222222222', saveNumber: 1, lastUploadedHash: null });
    expect(readFile(files)).toEqual(identity);
    expect(await store.bumpSaveNumber()).toBe(2);
  });

  it('rotate 指定新代號：格式不對、或和現在一樣時丟 RangeError，身分檔不變', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files, randomDeviceId: () => '0a0a0a0a0a0a' });
    await store.load();
    const before = files.text('identity', FILE);
    for (const bad of ['not-an-id', '0A0A0A0A0A0A', '0a0a0a0a0a0a', '']) {
      await expect(store.rotate(bad)).rejects.toThrow(RangeError);
    }
    expect(files.text('identity', FILE)).toBe(before);
    expect(await store.rotate('00aa11bb22cc')).toMatchObject({ previousDeviceId: '0a0a0a0a0a0a', identity: { deviceId: '00aa11bb22cc' } });
  });
});

describe('和電腦版 IPC 相同格式的 API（給 phoneSyncApi 用）', () => {
  it('取得、加存檔號碼、更新（不准改 lastCommittedClock）、換代號；失敗時回 IDENTITY_ERROR 不丟錯', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files, randomDeviceId: () => 'aaaaaaaaaaaa' });
    const api = createPhoneIdentityApi(store);
    expect(await api.syncIdentityGet()).toEqual({ ok: true, identity: expect.objectContaining({ deviceId: 'aaaaaaaaaaaa' }) });
    expect(await api.syncIdentityBump()).toEqual({ ok: true, saveNumber: 1 });

    const updated = await api.syncIdentityUpdate({ lastUploadedHash: 'abc', lastCommittedClock: 'forged', serverOffsetMs: 12 } as never);
    expect(updated).toMatchObject({ ok: true, identity: { lastUploadedHash: 'abc', lastCommittedClock: null, serverOffsetMs: 12 } });
    expect(await api.syncIdentityUpdate({ serverOffsetMs: 'x' } as never)).toMatchObject({ ok: false, code: 'IDENTITY_ERROR' });
    expect(await api.syncIdentityUpdate({ abandonedDataSets: ['fedcba9876543210'] })).toMatchObject({ ok: true, identity: { abandonedDataSets: ['fedcba9876543210'] } });

    expect(await api.syncIdentityRotate('not-an-id')).toMatchObject({ ok: false, code: 'IDENTITY_ERROR' });
    expect(await api.syncIdentityRotate('aaaaaaaaaaaa')).toMatchObject({ ok: false, code: 'IDENTITY_ERROR' });
    expect((await store.get()).deviceId).toBe('aaaaaaaaaaaa');
    expect(await api.syncIdentityRotate('00aa11bb22cc')).toMatchObject({
      ok: true,
      previousDeviceId: 'aaaaaaaaaaaa',
      identity: { deviceId: '00aa11bb22cc', saveNumber: 1, lastUploadedHash: null },
    });
    expect(await api.syncIdentityRotate(undefined)).toMatchObject({ ok: true, previousDeviceId: '00aa11bb22cc' });

    files.failNext('writeText', 'NO_SPACE');
    expect(await api.syncIdentityBump()).toMatchObject({ ok: false, code: 'IDENTITY_ERROR', error: expect.stringContaining('NO_SPACE') });
  });

  it('讀不到身分檔時 syncIdentityGet 回 IDENTITY_ERROR', async () => {
    const files = createFakeFilesPlugin();
    files.failNext('readText', 'IO_ERROR');
    expect(await createPhoneIdentityApi(createPhoneIdentityStore({ files })).syncIdentityGet()).toMatchObject({ ok: false, code: 'IDENTITY_ERROR' });
  });

  it('手機沒有關窗前的同步存檔：syncIdentityBumpSync 一律回失敗，不碰檔案', () => {
    const files = createFakeFilesPlugin();
    expect(createPhoneIdentityApi(createPhoneIdentityStore({ files })).syncIdentityBumpSync()).toMatchObject({ ok: false, code: 'IDENTITY_ERROR' });
    expect(files.calls).toEqual([]);
  });

  it('lastCommittedClock 只在帶 _sync 的內容寫成功、沒被取代時記下', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneIdentityStore({ files });
    expect(await recordCommittedWrite(store, { notes: [] }, { success: true })).toBe(false);
    expect(await recordCommittedWrite(store, { _sync: { clock: 'c1' } }, { success: true, superseded: true })).toBe(false);
    expect(await recordCommittedWrite(store, { _sync: { clock: 'c1' } }, { success: false })).toBe(false);
    expect(await recordCommittedWrite(store, null, { success: true })).toBe(false);
    expect(await recordCommittedWrite(store, { _sync: { clock: 5 } }, { success: true })).toBe(false);
    expect((await store.get()).lastCommittedClock).toBeNull();
    expect(await recordCommittedWrite(store, { _sync: { clock: 'c2' } }, { success: true })).toBe(true);
    expect((await store.get()).lastCommittedClock).toBe('c2');
    expect(readFile(files).lastCommittedClock).toBe('c2');
    // 記不下來：只警告，回 false
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    files.failNext('writeText', 'NO_SPACE');
    expect(await recordCommittedWrite(store, { _sync: { clock: 'c3' } }, { success: true })).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect((await store.get()).lastCommittedClock).toBe('c2');
  });
});
