// 新同步的裝置身分檔（electron/syncIdentity.ts）：開關、建立、存檔號碼先寫進檔案、原子寫入、壞檔處理、IPC。
// 一律在系統暫存資料夾裡的新資料夾測，不碰真實的 userData。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSyncIdentityStore,
  getSyncIdentityForIpc,
  isNewSyncEnabled,
  newSyncConfigSource,
  NewSyncDisabledError,
  setupSyncIdentityHandlers,
  updateIdentityForIpc,
  SYNC_IDENTITY_FILE_NAME,
} from '../electron/syncIdentity.ts';
import { parseSyncIdentity } from '../src/shared/syncIdentity.ts';

let dir: string;
const fileIn = (d: string) => path.join(d, SYNC_IDENTITY_FILE_NAME);
const readFile = () => JSON.parse(fs.readFileSync(fileIn(dir), 'utf8'));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-sync-identity-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('階段 1 的開關', () => {
  it('同時有 LIFESYNC_DATA_DIR 和 LIFESYNC_NEW_SYNC=1 才算打開', () => {
    expect(isNewSyncEnabled({})).toBe(false);
    expect(isNewSyncEnabled({ LIFESYNC_NEW_SYNC: '1' })).toBe(false);
    expect(isNewSyncEnabled({ LIFESYNC_DATA_DIR: 'C:\\Temp\\sb' })).toBe(false);
    expect(isNewSyncEnabled({ LIFESYNC_DATA_DIR: '', LIFESYNC_NEW_SYNC: '1' })).toBe(false);
    expect(isNewSyncEnabled({ LIFESYNC_DATA_DIR: 'C:\\Temp\\sb', LIFESYNC_NEW_SYNC: 'true' })).toBe(false);
    expect(isNewSyncEnabled({ LIFESYNC_DATA_DIR: 'C:\\Temp\\sb', LIFESYNC_NEW_SYNC: '0' })).toBe(false);
    expect(isNewSyncEnabled({ LIFESYNC_DATA_DIR: 'C:\\Temp\\sb', LIFESYNC_NEW_SYNC: '1' })).toBe(true);
  });

  it('第 6 階段（S3）：測試開關 × 開關檔 × 沙盒 的每一種組合，以及用哪份雲端設定', () => {
    const envs = {
      installed: {},
      installedWithFlag: { LIFESYNC_NEW_SYNC: '1' },
      sandbox: { LIFESYNC_DATA_DIR: 'C:\\Temp\\sb' },
      sandboxNewSync: { LIFESYNC_DATA_DIR: 'C:\\Temp\\sb', LIFESYNC_NEW_SYNC: '1' },
    } as const;
    const settings = {
      none: undefined,
      missingOrCorrupt: null,
      off: { enabled: false },
      on: { enabled: true },
    } as const;
    // [env, setting] → [打開了嗎, 雲端設定來源]
    const expected: Record<keyof typeof envs, Record<keyof typeof settings, [boolean, 'test' | 'user' | null]>> = {
      installed: { none: [false, null], missingOrCorrupt: [false, null], off: [false, null], on: [true, 'user'] },
      // 安裝版就算有人設了 LIFESYNC_NEW_SYNC 也不算測試開關（要同時是沙盒）
      installedWithFlag: { none: [false, null], missingOrCorrupt: [false, null], off: [false, null], on: [true, 'user'] },
      sandbox: { none: [false, null], missingOrCorrupt: [false, null], off: [false, null], on: [true, 'user'] },
      // 測試開關優先：開關檔怎麼寫都用測試用設定
      sandboxNewSync: { none: [true, 'test'], missingOrCorrupt: [true, 'test'], off: [true, 'test'], on: [true, 'test'] },
    };
    for (const [envName, env] of Object.entries(envs) as [keyof typeof envs, NodeJS.ProcessEnv][]) {
      for (const [settingName, setting] of Object.entries(settings) as [keyof typeof settings, { enabled: boolean } | null | undefined][]) {
        const [enabled, source] = expected[envName][settingName];
        expect(isNewSyncEnabled(env, setting), `${envName} × ${settingName}`).toBe(enabled);
        expect(newSyncConfigSource(env, setting), `${envName} × ${settingName}`).toBe(source);
      }
    }
    // 只有 enabled === true 才算（壞掉的值不會被當成打開）
    expect(isNewSyncEnabled({}, { enabled: 'true' } as unknown as { enabled: boolean })).toBe(false);
    expect(newSyncConfigSource({}, { enabled: 1 } as unknown as { enabled: boolean })).toBeNull();
  });

  it('沒打開：每個方法都丟 NEW_SYNC_DISABLED，身分檔永遠不會被建立，資料夾也不會被建立', () => {
    const missingDir = path.join(dir, 'not-created');
    const store = createSyncIdentityStore({ dir: missingDir, enabled: false });
    expect(store.enabled).toBe(false);
    for (const call of [() => store.load(), () => store.get(), () => store.bumpSaveNumber(), () => store.update({ lastUploadedHash: 'h' }), () => store.rotate()]) {
      expect(call).toThrow(NewSyncDisabledError);
    }
    expect(fs.existsSync(missingDir)).toBe(false);
  });

  it('沒打開時 IPC sync-identity-get 照樣註冊，但只回 NEW_SYNC_DISABLED、不碰檔案', async () => {
    const handlers = new Map<string, () => unknown>();
    const store = createSyncIdentityStore({ dir, enabled: false });
    setupSyncIdentityHandlers({ handle: (channel: string, fn: () => unknown) => handlers.set(channel, fn) } as never, store);
    expect([...handlers.keys()]).toEqual(['sync-identity-get']);
    expect(await handlers.get('sync-identity-get')!()).toMatchObject({ ok: false, code: 'NEW_SYNC_DISABLED' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('沒打開時也不會讀既有的身分檔（例如之前開過）', () => {
    fs.writeFileSync(fileIn(dir), 'whatever');
    const read = vi.spyOn(fs, 'readFileSync');
    expect(getSyncIdentityForIpc(createSyncIdentityStore({ dir, enabled: false }))).toMatchObject({ ok: false });
    expect(read).not.toHaveBeenCalled();
    expect(fs.readFileSync(fileIn(dir), 'utf8')).toBe('whatever');
  });
});

describe('打開時', () => {
  it('第一次用時建立：新的 12 位十六進位 deviceId、存檔號碼 0', () => {
    const store = createSyncIdentityStore({ dir, enabled: true });
    expect(fs.existsSync(fileIn(dir))).toBe(false);
    const { identity, status } = store.load();
    expect(status).toBe('created');
    expect(identity).toEqual({
      v: 1,
      deviceId: expect.stringMatching(/^[0-9a-f]{12}$/),
      newSyncEnabled: true,
      saveNumber: 0,
      lastCommittedClock: null,
      lastUploadedHash: null,
    });
    expect(readFile()).toEqual(identity);
    // 再開一次（重新啟動）：讀到同一份
    const again = createSyncIdentityStore({ dir, enabled: true }).load();
    expect(again).toEqual({ identity, status: 'existing' });
  });

  it('IPC sync-identity-get 回傳身分', () => {
    const store = createSyncIdentityStore({ dir, enabled: true, randomDeviceId: () => 'aaaaaaaaaaaa' });
    expect(getSyncIdentityForIpc(store)).toEqual({ ok: true, identity: expect.objectContaining({ deviceId: 'aaaaaaaaaaaa' }) });
  });

  it('bumpSaveNumber：加一並寫進檔案後才回傳；重新啟動後號碼還在', () => {
    const store = createSyncIdentityStore({ dir, enabled: true });
    expect(store.bumpSaveNumber()).toBe(1);
    expect(readFile().saveNumber).toBe(1);
    expect(store.bumpSaveNumber()).toBe(2);
    expect(readFile().saveNumber).toBe(2);
    const restarted = createSyncIdentityStore({ dir, enabled: true });
    expect(restarted.bumpSaveNumber()).toBe(3);
    expect(readFile().saveNumber).toBe(3);
  });

  it('bumpSaveNumber 先 fsync 暫存檔、再改名蓋掉正式檔（回傳時已經寫進磁碟）', () => {
    const store = createSyncIdentityStore({ dir, enabled: true });
    store.load();
    const order: string[] = [];
    const fsync = vi.spyOn(fs, 'fsyncSync');
    fsync.mockImplementation(() => {
      order.push('fsync');
    });
    const rename = vi.spyOn(fs, 'renameSync');
    rename.mockImplementation((from, to) => {
      order.push(`rename ${path.basename(String(from))} -> ${path.basename(String(to))}`);
      fs.copyFileSync(from, to);
      fs.rmSync(from);
    });
    store.bumpSaveNumber();
    expect(order[0]).toBe('fsync');
    expect(order[1]).toMatch(new RegExp(`^rename ${SYNC_IDENTITY_FILE_NAME.replace(/\./g, '\\.')}\\.\\d+\\.\\d+\\.tmp -> ${SYNC_IDENTITY_FILE_NAME.replace(/\./g, '\\.')}$`));
  });

  it('原子寫入：寫到一半失敗時正式檔維持原樣、號碼不變、不留暫存檔；之後再試號碼接著原本的', () => {
    const store = createSyncIdentityStore({ dir, enabled: true });
    expect(store.bumpSaveNumber()).toBe(1);
    const before = fs.readFileSync(fileIn(dir), 'utf8');

    const fsync = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    expect(() => store.bumpSaveNumber()).toThrow('disk full');
    fsync.mockRestore();
    expect(fs.readFileSync(fileIn(dir), 'utf8')).toBe(before);
    expect(fs.readdirSync(dir)).toEqual([SYNC_IDENTITY_FILE_NAME]);
    expect(store.get().saveNumber).toBe(1);

    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('not allowed'), { code: 'EXDEV' });
    });
    expect(() => store.bumpSaveNumber()).toThrow('not allowed');
    rename.mockRestore();
    expect(fs.readFileSync(fileIn(dir), 'utf8')).toBe(before);
    expect(fs.readdirSync(dir)).toEqual([SYNC_IDENTITY_FILE_NAME]);

    expect(store.bumpSaveNumber()).toBe(2);
  });

  it('改名暫時被鎖住（防毒軟體等）：重試後成功', () => {
    const store = createSyncIdentityStore({ dir, enabled: true, retryDelayMs: 1 });
    store.load();
    const real = fs.renameSync;
    let failures = 2;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (failures-- > 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      real(from, to);
    });
    expect(store.bumpSaveNumber()).toBe(1);
    expect(readFile().saveNumber).toBe(1);
  });

  it('上次中途當掉留下的暫存檔：開檔時清掉，正式檔照讀', () => {
    const store = createSyncIdentityStore({ dir, enabled: true, randomDeviceId: () => 'bbbbbbbbbbbb' });
    store.bumpSaveNumber();
    fs.writeFileSync(path.join(dir, `${SYNC_IDENTITY_FILE_NAME}.1234.7.tmp`), '{"half":');
    const reopened = createSyncIdentityStore({ dir, enabled: true });
    expect(reopened.load()).toMatchObject({ status: 'existing', identity: { deviceId: 'bbbbbbbbbbbb', saveNumber: 1 } });
    expect(fs.readdirSync(dir)).toEqual([SYNC_IDENTITY_FILE_NAME]);
  });

  it('身分檔壞掉或格式不對：改名保留，用新的 deviceId 重建（之後開檔會因為對不上而換身分，不會共用舊的）', () => {
    const ids = ['cccccccccccc', 'dddddddddddd'];
    for (const bad of ['{"v":1,', '[]', JSON.stringify({ v: 2, deviceId: 'eeeeeeeeeeee' }), JSON.stringify({ v: 1, deviceId: 'XYZ' })]) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      fs.writeFileSync(fileIn(dir), bad);
      const store = createSyncIdentityStore({ dir, enabled: true, randomDeviceId: () => ids[0], now: () => new Date('2026-11-24T12:34:56.789Z') });
      const result = store.load();
      expect(result.status).toBe('replaced-corrupt');
      expect(result.identity).toMatchObject({ deviceId: ids[0], saveNumber: 0 });
      expect(result.preservedAs).toBe(`${fileIn(dir)}.corrupt-20261124T123456Z`);
      expect(fs.readFileSync(result.preservedAs!, 'utf8')).toBe(bad);
      expect(readFile().deviceId).toBe(ids[0]);
    }
  });

  it('update：只改同步引擎的欄位，立刻寫入；格式不對時拒絕', () => {
    const store = createSyncIdentityStore({ dir, enabled: true });
    const updated = store.update({ lastCommittedClock: '0001700000000000:0000:aaaaaaaaaaaa', lastUploadedHash: 'sha256:abc', serverOffsetMs: -1500 });
    expect(readFile()).toEqual(updated);
    expect(updated).toMatchObject({ lastCommittedClock: '0001700000000000:0000:aaaaaaaaaaaa', lastUploadedHash: 'sha256:abc', serverOffsetMs: -1500 });
    expect(() => store.update({ serverOffsetMs: Number.NaN })).toThrow();
    expect(readFile()).toEqual(updated);
    expect(store.update({ lastUploadedHash: null }).lastUploadedHash).toBeNull();
    // 放棄的資料組代號（A49）：rotate 之後還留著
    expect(store.update({ abandonedDataSets: ['0123456789abcdef'] }).abandonedDataSets).toEqual(['0123456789abcdef']);
    expect(() => store.update({ abandonedDataSets: ['not-a-set'] })).toThrow();
    expect(store.rotate().identity.abandonedDataSets).toEqual(['0123456789abcdef']);
    expect(updateIdentityForIpc(store, { abandonedDataSets: ['fedcba9876543210'] })).toMatchObject({ ok: true, identity: { abandonedDataSets: ['fedcba9876543210'] } });
  });

  it('rotate：換新的 deviceId，存檔號碼照常往上、清掉 lastUploadedHash', () => {
    const ids = ['111111111111', '111111111111', '222222222222'];
    const store = createSyncIdentityStore({ dir, enabled: true, randomDeviceId: () => ids.shift()! });
    store.bumpSaveNumber();
    store.update({ lastUploadedHash: 'h' });
    const { identity, previousDeviceId } = store.rotate();
    expect(previousDeviceId).toBe('111111111111');
    expect(identity).toMatchObject({ deviceId: '222222222222', saveNumber: 1, lastUploadedHash: null });
    expect(readFile()).toEqual(identity);
    expect(store.bumpSaveNumber()).toBe(2);
  });

  it('parseSyncIdentity 檢查每個欄位', () => {
    const good = { v: 1, deviceId: '0123456789ab', newSyncEnabled: true, saveNumber: 3, lastCommittedClock: null, lastUploadedHash: null };
    expect(parseSyncIdentity(good)).toEqual(good);
    expect(parseSyncIdentity({ ...good, serverOffsetMs: 10 })).toEqual({ ...good, serverOffsetMs: 10 });
    expect(parseSyncIdentity({ ...good, abandonedDataSets: ['0123456789abcdef'] })).toEqual({ ...good, abandonedDataSets: ['0123456789abcdef'] });
    expect(parseSyncIdentity({ ...good, extra: 'dropped' })).toEqual(good);
    for (const bad of [
      { ...good, v: 2 },
      { ...good, deviceId: '0123456789AB' },
      { ...good, deviceId: '0123456789a' },
      { ...good, newSyncEnabled: 'yes' },
      { ...good, saveNumber: -1 },
      { ...good, saveNumber: 1.5 },
      { ...good, lastCommittedClock: 5 },
      { ...good, lastUploadedHash: undefined },
      { ...good, serverOffsetMs: Infinity },
      { ...good, abandonedDataSets: 'x' },
      { ...good, abandonedDataSets: ['0123456789ABCDEF'] },
      null,
      'x',
    ]) {
      expect(parseSyncIdentity(bad)).toBeNull();
    }
  });
});
