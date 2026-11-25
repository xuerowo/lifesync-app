import { describe, expect, it, vi } from 'vitest';
import { detectPlatform } from '../src/platform/detect.ts';
import { createBrowserBackend, createElectronBackend } from '../src/platform/appData.ts';
import { createPhoneBackend, isTestAppId, serializeForPhone } from '../src/platform/capacitorData.ts';
import { createPhoneStorage, DATA_FILE_NAME, LEGACY_TEMP_FILE_NAME } from '../src/platform/phoneStorage.ts';
import type { PhoneStorageOptions } from '../src/platform/phoneStorage.ts';
import { createSampleData } from '../src/platform/sampleData.ts';
import { createDefaultData, normalizeData } from '../src/shared/defaultData.ts';
import { stringifyDataFile } from '../src/sync/size.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import type { ElectronAPI } from '../src/types/electronApi.ts';
import { createFakeFilesPlugin } from './fakeFilesPlugin.ts';
import type { FakeFilesPlugin } from './fakeFilesPlugin.ts';

// 手機存檔層和電腦版共通的規則（每日備份、快照、還原、_sync…）在 tests/storageContract.test.ts；
// 這裡只測手機才有的部分，檔案操作用記憶體裡的假外掛（tests/fakeFilesPlugin.ts）

const withData = (patch: Partial<LifeSyncData>): LifeSyncData => ({ ...createDefaultData(), ...patch });

describe('detectPlatform', () => {
  it('有 electronAPI 就是電腦版，不管 Capacitor 怎麼說', () => {
    expect(detectPlatform({ electronAPI: {} }, () => true)).toBe('electron');
  });
  it('沒有 electronAPI、Capacitor 說是原生 App 時是手機', () => {
    expect(detectPlatform({}, () => true)).toBe('capacitor');
  });
  it('其他情況是瀏覽器模式', () => {
    expect(detectPlatform({}, () => false)).toBe('browser');
    expect(detectPlatform(undefined, () => false)).toBe('browser');
  });
});

describe('createElectronBackend（行為和搬家前相同）', () => {
  const api = (overrides: Partial<Pick<ElectronAPI, 'getData' | 'saveData'>>) =>
    ({ getData: vi.fn(), saveData: vi.fn(), ...overrides }) as unknown as Pick<ElectronAPI, 'getData' | 'saveData'>;

  it('讀檔成功：帶回資料和解不開的密碼欄位', async () => {
    const data = createDefaultData();
    const backend = createElectronBackend(api({ getData: async () => ({ status: 'ok', data, secretsUnavailable: ['password'] }) }));
    expect(await backend.load()).toEqual({ ok: true, data, secretsUnavailable: ['password'] });
  });
  it('讀檔失敗：帶回 code、error、dataFile', async () => {
    const backend = createElectronBackend(api({ getData: async () => ({ status: 'error', code: 'PARSE_ERROR', error: 'bad', dataFile: 'x.json' }) }));
    expect(await backend.load()).toEqual({ ok: false, code: 'PARSE_ERROR', error: 'bad', dataFile: 'x.json' });
  });
  it('主程序丟錯時是 LOAD_FAILED', async () => {
    const backend = createElectronBackend(api({ getData: async () => { throw new Error('ipc down'); } }));
    expect(await backend.load()).toEqual({ ok: false, code: 'LOAD_FAILED', error: 'ipc down' });
  });
  it('存檔被擋下時丟出帶 code 的錯誤', async () => {
    const backend = createElectronBackend(api({ saveData: async () => ({ success: false, code: 'SAVE_BLOCKED', error: '擋下' }) }));
    await expect(backend.save(createDefaultData())).rejects.toMatchObject({ code: 'SAVE_BLOCKED', message: '擋下' });
  });
});

describe('createBrowserBackend（行為和搬家前相同）', () => {
  const jsonResponse = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  it('讀到的內容經過 normalizeData', async () => {
    const backend = createBrowserBackend(async () => jsonResponse(200, { lotteryTickets: 3 }));
    const result = await backend.load();
    expect(result).toEqual({ ok: true, data: normalizeData({ lotteryTickets: 3 }), secretsUnavailable: [] });
  });
  it('伺服器回報讀檔失敗時帶上它的 code', async () => {
    const backend = createBrowserBackend(async () => jsonResponse(500, { error: '讀取資料失敗（PARSE_ERROR）', code: 'PARSE_ERROR' }));
    expect(await backend.load()).toEqual({ ok: false, code: 'PARSE_ERROR', error: '讀取資料失敗（PARSE_ERROR）' });
  });
  it('存檔用 POST 送出 JSON', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { success: true }));
    const data = createDefaultData();
    await createBrowserBackend(fetchImpl as unknown as typeof fetch).save(data);
    expect(fetchImpl).toHaveBeenCalledWith('/api/data', expect.objectContaining({ method: 'POST', body: JSON.stringify(data) }));
  });
  it('連不到伺服器時是 SERVER_UNREACHABLE；被擋下時帶 SAVE_BLOCKED', async () => {
    await expect(createBrowserBackend(async () => { throw new Error('offline'); }).save(createDefaultData()))
      .rejects.toMatchObject({ code: 'SERVER_UNREACHABLE' });
    await expect(createBrowserBackend(async () => jsonResponse(409, { error: 'no', code: 'SAVE_BLOCKED' })).save(createDefaultData()))
      .rejects.toMatchObject({ code: 'SAVE_BLOCKED', message: 'no' });
  });
});

const phone = (files: FakeFilesPlugin, options: Partial<PhoneStorageOptions> = {}) =>
  createPhoneStorage({ files, initialData: createDefaultData, now: () => new Date(2026, 10, 24, 8, 5, 9), ...options });
/** 改動檔案的呼叫 */
const mutations = (files: FakeFilesPlugin) => files.calls.filter((c) => /^(writeText|writeBase64|copy|rename|delete) /.test(c));
const ticketsOf = (files: FakeFilesPlugin, path = DATA_FILE_NAME) => JSON.parse(files.get(path)!).lotteryTickets;

describe('手機存檔層（createPhoneStorage）：手機才有的規則', () => {
  it('第一次打開：用初始資料，並馬上直接寫成資料檔（原子寫入由外掛負責，不另外寫暫存檔）', async () => {
    const files = createFakeFilesPlugin();
    const initial = withData({ lotteryTickets: 7 });
    const res = await phone(files, { initialData: () => initial }).load();
    expect(res).toEqual({ status: 'new', data: normalizeData(initial), secretsUnavailable: [] });
    expect(mutations(files)).toEqual([`writeText data:${DATA_FILE_NAME}`]);
    expect(ticketsOf(files)).toBe(7);
  });

  it('第一次存檔失敗也能照常使用（下次修改再存）；產生初始資料失敗時改用空白資料', async () => {
    const files = createFakeFilesPlugin();
    files.fail('writeText', 'NO_SPACE');
    expect((await phone(files).load()).status).toBe('new');
    expect(files.has(DATA_FILE_NAME)).toBe(false);

    const res = await phone(createFakeFilesPlugin(), { initialData: () => { throw new Error('boom'); } }).load();
    expect(res).toEqual({ status: 'new', data: createDefaultData(), secretsUnavailable: [] });
  });

  it('讀資料檔失敗（不是「不存在」）→ READ_ERROR，不當成沒有資料去建新的', async () => {
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, JSON.stringify(withData({ lotteryTickets: 1 })));
    files.fail('readText', 'IO_ERROR');
    const storage = phone(files);
    expect(await storage.load()).toMatchObject({ status: 'error', code: 'READ_ERROR' });
    await expect(storage.save(createDefaultData())).rejects.toMatchObject({ code: 'SAVE_BLOCKED' });
    expect(mutations(files)).toEqual([]);
  });

  it('沒有資料檔、又讀不到備份資料夾 → READ_ERROR，不建新的（備份裡可能有使用者的資料）', async () => {
    const files = createFakeFilesPlugin();
    files.fail('list', 'IO_ERROR');
    expect(await phone(files).load()).toMatchObject({ status: 'error', code: 'READ_ERROR' });
    expect(mutations(files)).toEqual([]);
  });

  it('存檔：雲端密碼存成空字串，畫面上的資料不被改動', async () => {
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, JSON.stringify(createDefaultData()));
    const storage = phone(files);
    await storage.load();
    const data = withData({ lotteryTickets: 9, cloudConfig: { ...createDefaultData().cloudConfig, url: 'http://10.0.2.2:1900', password: 'p', masterPassword: 'm' } });
    await storage.save(data);
    expect(JSON.parse(files.get(DATA_FILE_NAME)!).cloudConfig).toMatchObject({ url: 'http://10.0.2.2:1900', password: '', masterPassword: '' });
    expect(data.cloudConfig.password).toBe('p');
    // 快照裡也沒有密碼
    await storage.snapshotCurrent('x', data);
    expect(files.get('backups/snapshot-20261124-080509-x.json')).not.toContain('"p"');
  });

  it('寫入失敗：空間不足是 ENOSPC（存檔失敗提示認得），其他是 WRITE_FAILED；原檔不變，之後的存檔不受影響', async () => {
    const original = JSON.stringify(withData({ lotteryTickets: 1 }));
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, original);
    const storage = phone(files);
    await storage.load();
    files.fail('writeText', 'NO_SPACE', { once: true });
    await expect(storage.save(withData({ lotteryTickets: 5 }))).rejects.toMatchObject({ code: 'ENOSPC' });
    files.fail('writeText', 'IO_ERROR', { once: true });
    await expect(storage.save(withData({ lotteryTickets: 5 }))).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    expect(files.get(DATA_FILE_NAME)).toBe(original);
    await storage.save(withData({ lotteryTickets: 6 }));
    expect(ticketsOf(files)).toBe(6);
  });

  it('寫入失敗的存檔，不算資料檔上的 _sync', async () => {
    const X0 = { formatVersion: 1, deviceId: 'phone', clock: 'c0' };
    const X1 = { formatVersion: 1, deviceId: 'phone', clock: 'c1' };
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, JSON.stringify({ ...createDefaultData(), _sync: X0 }));
    const storage = phone(files);
    await storage.load();
    files.fail('writeText', 'IO_ERROR', { once: true });
    await expect(storage.save({ ...createDefaultData(), _sync: X1 })).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    await storage.save(withData({ lotteryTickets: 5 }));
    expect(JSON.parse(files.get(DATA_FILE_NAME)!)).toMatchObject({ lotteryTickets: 5, _sync: X0 });
  });

  it('每日備份：同一天只檢查一次；備份失敗不阻擋存檔，下一次存檔再試', async () => {
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, JSON.stringify(withData({ lotteryTickets: 1 })));
    const storage = phone(files);
    await storage.load();
    files.fail('copy', 'IO_ERROR', { once: true });
    await storage.save(withData({ lotteryTickets: 2 }));
    expect(ticketsOf(files)).toBe(2);
    expect(files.names('backups')).toEqual([]);
    await storage.save(withData({ lotteryTickets: 3 }));
    expect(ticketsOf(files, 'backups/lifesync-data-2026-11-24.json')).toBe(2);
    files.calls.length = 0;
    await storage.save(withData({ lotteryTickets: 4 }));
    expect(files.calls).toEqual([`writeText data:${DATA_FILE_NAME}`]);
  });

  it('只剩完整的第 0 階段暫存檔（上次改名時被中斷）：改回正式檔名並讀它', async () => {
    const files = createFakeFilesPlugin();
    files.put(LEGACY_TEMP_FILE_NAME, JSON.stringify(withData({ lotteryTickets: 11 })));
    const initialData = vi.fn(() => createSampleData());
    const res = await phone(files, { initialData }).load();
    expect(res.status === 'ok' && res.data.lotteryTickets).toBe(11);
    expect(initialData).not.toHaveBeenCalled();
    expect(files.names('')).toEqual([DATA_FILE_NAME]);
  });

  it('只剩寫到一半的暫存檔：改名保留（不刪），當成第一次打開', async () => {
    const files = createFakeFilesPlugin();
    files.put(LEGACY_TEMP_FILE_NAME, '{"half": ');
    expect((await phone(files).load()).status).toBe('new');
    expect(files.get('lifesync-data.corrupt-20261124-080509.json')).toBe('{"half": ');
    expect(files.has(DATA_FILE_NAME)).toBe(true);
    expect(files.has(LEGACY_TEMP_FILE_NAME)).toBe(false);
  });

  it('資料檔和暫存檔都在時讀資料檔，暫存檔不動', async () => {
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, JSON.stringify(withData({ lotteryTickets: 1 })));
    files.put(LEGACY_TEMP_FILE_NAME, '{"half": ');
    const res = await phone(files).load();
    expect(res.status === 'ok' && res.data.lotteryTickets).toBe(1);
    expect(files.get(LEGACY_TEMP_FILE_NAME)).toBe('{"half": ');
  });

  it('還原時複製備份失敗：丟出 RESTORE_FAILED；壞檔已改名保留，重新打開後可以再還原', async () => {
    const files = createFakeFilesPlugin();
    files.put('backups/lifesync-data-2026-11-23.json', JSON.stringify(withData({ lotteryTickets: 23 })));
    files.put(DATA_FILE_NAME, 'garbage');
    const storage = phone(files);
    await storage.load();
    files.fail('copy', 'IO_ERROR', { once: true });
    await expect(storage.restoreLatestBackup()).rejects.toMatchObject({ code: 'RESTORE_FAILED' });
    expect(files.get('lifesync-data.corrupt-20261124-080509.json')).toBe('garbage');

    const again = phone(files.reopen());
    expect(await again.load()).toMatchObject({ status: 'error', code: 'MISSING_WITH_BACKUPS' });
    expect(await again.restoreLatestBackup()).toMatchObject({ status: 'ok', preservedAs: null, restoredFrom: 'backups/lifesync-data-2026-11-23.json' });
  });

  it('還原時列不出備份資料夾：丟出 RESTORE_FAILED，不動任何檔案', async () => {
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, 'garbage');
    const storage = phone(files);
    await storage.load();
    files.fail('list', 'IO_ERROR');
    await expect(storage.restoreLatestBackup()).rejects.toMatchObject({ code: 'RESTORE_FAILED' });
    expect(mutations(files)).toEqual([]);
  });

  it('回傳的位置都是 App 資料夾裡的相對路徑', () => {
    const storage = phone(createFakeFilesPlugin());
    expect(storage.dataFile).toBe('lifesync-data.json');
    expect(storage.backupDir).toBe('backups');
  });
});

describe('createPhoneBackend（畫面用的讀檔、存檔）', () => {
  it('讀檔成功時帶回資料；讀檔失敗時帶 code、error 和資料檔的位置', async () => {
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, JSON.stringify({ lotteryTickets: 4 }));
    expect(await createPhoneBackend(phone(files)).load()).toEqual({ ok: true, data: normalizeData({ lotteryTickets: 4 }), secretsUnavailable: [] });

    files.put(DATA_FILE_NAME, '{"broken": ');
    expect(await createPhoneBackend(phone(files)).load()).toMatchObject({ ok: false, code: 'PARSE_ERROR', dataFile: DATA_FILE_NAME });
  });

  it('存檔失敗時丟出帶 code 的錯誤（SAVE_BLOCKED、FORMAT_TOO_NEW 時畫面不自動重試）', async () => {
    const files = createFakeFilesPlugin();
    files.put(DATA_FILE_NAME, JSON.stringify({ _sync: { formatVersion: 99 } }));
    const backend = createPhoneBackend(phone(files));
    await expect(backend.save(createDefaultData())).rejects.toMatchObject({ code: 'SAVE_BLOCKED' });
    expect((await backend.load()).ok).toBe(true);
    await expect(backend.save(createDefaultData())).rejects.toMatchObject({ code: 'FORMAT_TOO_NEW' });
  });
});

describe('serializeForPhone', () => {
  it('沒有 cloudConfig 物件時原樣輸出；不是物件時丟出 INVALID_DATA', () => {
    const data = { lotteryTickets: 1 } as unknown as LifeSyncData;
    expect(JSON.parse(serializeForPhone(data))).toEqual({ lotteryTickets: 1 });
    expect(() => serializeForPhone(null as unknown as LifeSyncData)).toThrow(expect.objectContaining({ code: 'INVALID_DATA' }));
  });
  it('_sync 寫成一行（A34），和電腦版的資料檔寫法相同', () => {
    const data = { ...createDefaultData(), _sync: { formatVersion: 1, deviceId: 'phone' } } as LifeSyncData;
    expect(serializeForPhone(data)).toBe(stringifyDataFile(data as unknown as Record<string, unknown>));
  });
});

describe('isTestAppId', () => {
  it('只有 .test 結尾的 App 代號是測試版', () => {
    expect(isTestAppId('com.lifesync.app.test')).toBe(true);
    expect(isTestAppId('com.lifesync.app')).toBe(false);
    expect(isTestAppId(undefined)).toBe(false);
  });
});

describe('createSampleData', () => {
  const now = new Date(2026, 10, 24, 12, 0, 0);
  const sample = createSampleData(now);

  it('已經是 normalizeData 整理過的格式', () => {
    expect(normalizeData(sample)).toEqual(sample);
  });

  it('每種任務類型、歷史、文字獎品、筆記、準則都有', () => {
    const types = new Set([...sample.subTasks, ...sample.archivedSubTasks].map((t) => t.type));
    expect(types).toEqual(new Set(['precise', 'daily', 'weekly', 'infinite']));
    expect(sample.majorTasks.length).toBeGreaterThanOrEqual(3);
    expect(sample.taskHistory.length).toBeGreaterThan(0);
    expect(sample.rewardHistory.length).toBeGreaterThan(0);
    expect(sample.notes.length).toBeGreaterThan(0);
    expect(sample.rules.length).toBeGreaterThan(0);
    for (const rarity of ['N', 'R', 'SR', 'SSR', 'UR'] as const) {
      expect(sample.lotteryPrizes[rarity].length).toBeGreaterThan(0);
      expect(sample.lotteryPrizes[rarity].every((p) => p.type === 'text')).toBe(true);
    }
  });

  it('所有 id 都以 sample- 開頭，而且不重複；沒有雲端設定', () => {
    const ids = [
      ...Object.values(sample.goals).flat(), ...sample.majorTasks, ...sample.subTasks, ...sample.archivedTasks,
      ...sample.archivedSubTasks, ...sample.taskHistory, ...sample.rewardHistory, ...sample.archivedGoals,
      ...sample.achievements, ...sample.notes, ...sample.rules, ...sample.pomodoroHistory,
      ...Object.values(sample.lotteryPrizes).flat(),
    ].map((item) => item.id);
    expect(ids.every((id) => typeof id === 'string' && id.startsWith('sample-'))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(sample.cloudConfig).toEqual(createDefaultData().cloudConfig);
  });

  it('完成紀錄指向存在的任務、時間都在「現在」之前', () => {
    const taskIds = new Set([...sample.subTasks, ...sample.archivedSubTasks].map((t) => t.id));
    for (const record of sample.taskHistory) {
      expect(taskIds.has(record.taskId!)).toBe(true);
      expect(new Date(record.completedAt!).getTime()).toBeLessThan(now.getTime());
    }
  });

  it('每次呼叫都是新的物件', () => {
    const a = createSampleData(now);
    a.notes.push({ id: 'x' });
    expect(createSampleData(now).notes).toHaveLength(sample.notes.length);
  });
});
