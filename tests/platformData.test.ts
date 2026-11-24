import { describe, expect, it, vi } from 'vitest';
import { detectPlatform } from '../src/platform/detect.ts';
import { createBrowserBackend, createElectronBackend } from '../src/platform/appData.ts';
import {
  DATA_FILE_NAME,
  TEMP_FILE_NAME,
  createCapacitorDataStore,
  isTestAppId,
  serializeForPhone,
} from '../src/platform/capacitorData.ts';
import type { DataFiles } from '../src/platform/capacitorData.ts';
import { createSampleData } from '../src/platform/sampleData.ts';
import { createDefaultData, normalizeData } from '../src/shared/defaultData.ts';
import type { LifeSyncData } from '../src/types/data.ts';
import type { ElectronAPI } from '../src/types/electronApi.ts';

// ---- 記憶體裡的假檔案（代替 @capacitor/filesystem） ----

interface FakeFiles extends DataFiles {
  store: Map<string, string>;
  calls: string[];
}

const fakeFiles = (initial: Record<string, string> = {}, failures: { list?: boolean; write?: boolean; rename?: boolean } = {}): FakeFiles => {
  const store = new Map(Object.entries(initial));
  const calls: string[] = [];
  return {
    store,
    calls,
    async list() {
      calls.push('list');
      if (failures.list) throw new Error('list failed');
      return [...store.keys()];
    },
    async read(name) {
      calls.push(`read ${name}`);
      const text = store.get(name);
      if (text === undefined) throw new Error(`File does not exist: ${name}`);
      return text;
    },
    async write(name, text) {
      calls.push(`write ${name}`);
      if (failures.write) throw new Error('disk full');
      store.set(name, text);
    },
    async rename(from, to) {
      calls.push(`rename ${from} -> ${to}`);
      if (failures.rename) throw new Error('rename failed');
      const text = store.get(from);
      if (text === undefined) throw new Error(`File does not exist: ${from}`);
      store.delete(from);
      store.set(to, text);
    },
  };
};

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

describe('createCapacitorDataStore', () => {
  it('第一次打開：用初始資料，並馬上寫成資料檔（先寫暫存檔再改名）', async () => {
    const files = fakeFiles();
    const initial = withData({ lotteryTickets: 7 });
    const store = createCapacitorDataStore({ files, initialData: () => initial });
    const result = await store.load();
    expect(result).toEqual({ ok: true, data: normalizeData(initial), secretsUnavailable: [] });
    expect(files.calls).toEqual(['list', `write ${TEMP_FILE_NAME}`, `rename ${TEMP_FILE_NAME} -> ${DATA_FILE_NAME}`]);
    expect(JSON.parse(files.store.get(DATA_FILE_NAME)!).lotteryTickets).toBe(7);
    expect(files.store.has(TEMP_FILE_NAME)).toBe(false);
  });

  it('第一次存檔失敗也能照常使用（下次修改再存）', async () => {
    const files = fakeFiles({}, { write: true });
    const store = createCapacitorDataStore({ files, initialData: () => createDefaultData() });
    expect((await store.load()).ok).toBe(true);
    expect(files.store.size).toBe(0);
  });

  it('產生初始資料失敗時改用空白資料', async () => {
    const files = fakeFiles();
    const store = createCapacitorDataStore({ files, initialData: () => { throw new Error('boom'); } });
    const result = await store.load();
    expect(result).toEqual({ ok: true, data: createDefaultData(), secretsUnavailable: [] });
  });

  it('讀到的資料經過 normalizeData（也去掉 BOM）', async () => {
    const raw = { lotteryTickets: '4', notes: 'not-an-array' };
    const files = fakeFiles({ [DATA_FILE_NAME]: `\uFEFF${JSON.stringify(raw)}` });
    const store = createCapacitorDataStore({ files, initialData: () => createSampleData() });
    expect(await store.load()).toEqual({ ok: true, data: normalizeData(raw), secretsUnavailable: [] });
  });

  it('資料檔壞掉：回報 PARSE_ERROR，不覆蓋原檔，存檔一律被擋下', async () => {
    const files = fakeFiles({ [DATA_FILE_NAME]: '{"broken": ' });
    const store = createCapacitorDataStore({ files, initialData: () => createSampleData() });
    const result = await store.load();
    expect(result).toMatchObject({ ok: false, code: 'PARSE_ERROR', dataFile: DATA_FILE_NAME });
    await expect(store.save(createDefaultData())).rejects.toMatchObject({ code: 'SAVE_BLOCKED' });
    expect(files.store.get(DATA_FILE_NAME)).toBe('{"broken": ');
    expect(files.calls.some((c) => c.startsWith('write'))).toBe(false);
  });

  it('內容不是物件時回報 INVALID_FORMAT', async () => {
    const store = createCapacitorDataStore({ files: fakeFiles({ [DATA_FILE_NAME]: '[1,2]' }), initialData: createDefaultData });
    expect(await store.load()).toMatchObject({ ok: false, code: 'INVALID_FORMAT' });
  });

  it('讀不到資料夾時回報 READ_ERROR，不當成「沒有資料」去建新的', async () => {
    const files = fakeFiles({}, { list: true });
    const store = createCapacitorDataStore({ files, initialData: () => createSampleData() });
    expect(await store.load()).toMatchObject({ ok: false, code: 'READ_ERROR' });
    expect(files.store.size).toBe(0);
    await expect(store.save(createDefaultData())).rejects.toMatchObject({ code: 'SAVE_BLOCKED' });
  });

  it('還沒讀檔就存檔會被擋下', async () => {
    const store = createCapacitorDataStore({ files: fakeFiles(), initialData: createDefaultData });
    await expect(store.save(createDefaultData())).rejects.toMatchObject({ code: 'SAVE_BLOCKED' });
  });

  it('讀檔失敗後重試成功，就可以存檔', async () => {
    const files = fakeFiles({ [DATA_FILE_NAME]: 'oops' });
    const store = createCapacitorDataStore({ files, initialData: createDefaultData });
    expect((await store.load()).ok).toBe(false);
    files.store.set(DATA_FILE_NAME, JSON.stringify(createDefaultData()));
    expect((await store.load()).ok).toBe(true);
    await store.save(withData({ lotteryTickets: 2 }));
    expect(JSON.parse(files.store.get(DATA_FILE_NAME)!).lotteryTickets).toBe(2);
  });

  it('存檔：先寫暫存檔再改名；雲端密碼不寫進檔案', async () => {
    const files = fakeFiles({ [DATA_FILE_NAME]: JSON.stringify(createDefaultData()) });
    const store = createCapacitorDataStore({ files, initialData: createDefaultData });
    await store.load();
    files.calls.length = 0;
    const data = withData({ lotteryTickets: 9, cloudConfig: { ...createDefaultData().cloudConfig, url: 'http://10.0.2.2:1900', password: 'p', masterPassword: 'm' } });
    await store.save(data);
    expect(files.calls).toEqual([`write ${TEMP_FILE_NAME}`, `rename ${TEMP_FILE_NAME} -> ${DATA_FILE_NAME}`]);
    const saved = JSON.parse(files.store.get(DATA_FILE_NAME)!);
    expect(saved.lotteryTickets).toBe(9);
    expect(saved.cloudConfig).toMatchObject({ url: 'http://10.0.2.2:1900', password: '', masterPassword: '' });
    // 畫面上的資料不被改動
    expect(data.cloudConfig.password).toBe('p');
  });

  it('寫暫存檔或改名失敗：原本的資料檔不變，丟出 WRITE_FAILED', async () => {
    const original = JSON.stringify(withData({ lotteryTickets: 1 }));
    for (const failure of [{ write: true }, { rename: true }]) {
      const files = fakeFiles({ [DATA_FILE_NAME]: original }, failure);
      const store = createCapacitorDataStore({ files, initialData: createDefaultData });
      await store.load();
      await expect(store.save(withData({ lotteryTickets: 5 }))).rejects.toMatchObject({ code: 'WRITE_FAILED' });
      expect(files.store.get(DATA_FILE_NAME)).toBe(original);
    }
  });

  it('連續存檔依序完成，最後一次的內容留在檔案裡', async () => {
    const files = fakeFiles({ [DATA_FILE_NAME]: JSON.stringify(createDefaultData()) });
    const store = createCapacitorDataStore({ files, initialData: createDefaultData });
    await store.load();
    await Promise.all([1, 2, 3].map((n) => store.save(withData({ lotteryTickets: n }))));
    expect(JSON.parse(files.store.get(DATA_FILE_NAME)!).lotteryTickets).toBe(3);
  });

  it('只剩完整的暫存檔（上次改名時被中斷）：改回正式檔名並讀它', async () => {
    const files = fakeFiles({ [TEMP_FILE_NAME]: JSON.stringify(withData({ lotteryTickets: 11 })) });
    const initialData = vi.fn(() => createSampleData());
    const store = createCapacitorDataStore({ files, initialData });
    const result = await store.load();
    expect(result.ok && result.data.lotteryTickets).toBe(11);
    expect(initialData).not.toHaveBeenCalled();
    expect(files.store.has(DATA_FILE_NAME)).toBe(true);
    expect(files.store.has(TEMP_FILE_NAME)).toBe(false);
  });

  it('只剩寫到一半的暫存檔：改名保留（不刪），當成第一次打開', async () => {
    const files = fakeFiles({ [TEMP_FILE_NAME]: '{"half": ' });
    const store = createCapacitorDataStore({ files, initialData: createDefaultData, now: () => new Date(2026, 10, 24, 8, 5, 9) });
    expect((await store.load()).ok).toBe(true);
    expect(files.store.get('lifesync-data.corrupt-20261124-080509.json')).toBe('{"half": ');
    expect(files.store.has(DATA_FILE_NAME)).toBe(true);
  });

  it('資料檔和暫存檔都在時讀資料檔（暫存檔是沒改名成功的舊嘗試）', async () => {
    const files = fakeFiles({
      [DATA_FILE_NAME]: JSON.stringify(withData({ lotteryTickets: 1 })),
      [TEMP_FILE_NAME]: '{"half": ',
    });
    const store = createCapacitorDataStore({ files, initialData: createDefaultData });
    const result = await store.load();
    expect(result.ok && result.data.lotteryTickets).toBe(1);
  });
});

describe('createCapacitorDataStore：_sync 的格式版本保護與原封不動帶過去', () => {
  const X0 = { formatVersion: 1, deviceId: 'phone', clock: 'c0' };
  const X1 = { formatVersion: 1, deviceId: 'phone', clock: 'c1' };
  const savedJson = (files: FakeFiles) => JSON.parse(files.store.get(DATA_FILE_NAME)!);
  // 沒有 _sync 的畫面資料
  const plain = (patch: Partial<LifeSyncData> = {}) => withData(patch);
  const synced = (sync: unknown, patch: Partial<LifeSyncData> = {}) => ({ ...withData(patch), _sync: sync }) as LifeSyncData;

  it('格式比這版新：照常讀進來，但存檔被 FORMAT_TOO_NEW 擋下，原檔不變', async () => {
    const original = JSON.stringify({ ...withData({ lotteryTickets: 3 }), _sync: { formatVersion: 2 } });
    const files = fakeFiles({ [DATA_FILE_NAME]: original });
    const store = createCapacitorDataStore({ files, initialData: createDefaultData });
    const result = await store.load();
    expect(result.ok && result.data.lotteryTickets).toBe(3);
    await expect(store.save(plain({ lotteryTickets: 4 }))).rejects.toMatchObject({ code: 'FORMAT_TOO_NEW' });
    await expect(store.save(synced({ formatVersion: 1 }))).rejects.toMatchObject({ code: 'FORMAT_TOO_NEW' });
    expect(files.store.get(DATA_FILE_NAME)).toBe(original);
    expect(files.calls.some((c) => c.startsWith('write'))).toBe(false);
  });

  it('沒有 _sync 的資料：寫出的內容和以前完全相同', async () => {
    const files = fakeFiles({ [DATA_FILE_NAME]: JSON.stringify(createDefaultData()) });
    const store = createCapacitorDataStore({ files, initialData: createDefaultData });
    await store.load();
    const data = plain({ lotteryTickets: 2 });
    await store.save(data);
    expect(files.store.get(DATA_FILE_NAME)).toBe(serializeForPhone(data));
    expect(files.store.get(DATA_FILE_NAME)).not.toContain('_sync');
  });

  it('要存的內容沒有 _sync：資料檔上的 _sync 原封不動保留；自己有 _sync 時用它的', async () => {
    const files = fakeFiles({ [DATA_FILE_NAME]: JSON.stringify(synced(X0)) });
    const store = createCapacitorDataStore({ files, initialData: createDefaultData });
    await store.load();
    await store.save(plain({ lotteryTickets: 2 }));
    expect(savedJson(files)).toMatchObject({ lotteryTickets: 2, _sync: X0 });
    expect(files.store.get(DATA_FILE_NAME)).toBe(serializeForPhone(synced(X0, { lotteryTickets: 2 })));
    await store.save(synced(X1, { lotteryTickets: 3 }));
    expect(savedJson(files)._sync).toEqual(X1);
    await store.save(plain({ lotteryTickets: 4 }));
    expect(savedJson(files)).toMatchObject({ lotteryTickets: 4, _sync: X1 });
  });

  it('排在前面的存檔換了 _sync：後面沒有 _sync 的存檔帶的是換過的那份', async () => {
    const files = fakeFiles({ [DATA_FILE_NAME]: JSON.stringify(synced(X0)) });
    const store = createCapacitorDataStore({ files, initialData: createDefaultData });
    await store.load();
    await Promise.all([store.save(synced(X1, { lotteryTickets: 1 })), store.save(plain({ lotteryTickets: 2 }))]);
    expect(savedJson(files)).toMatchObject({ lotteryTickets: 2, _sync: X1 });
  });

  it('寫入失敗的存檔，不算資料檔上的 _sync', async () => {
    const files = fakeFiles({ [DATA_FILE_NAME]: JSON.stringify(synced(X0)) });
    const store = createCapacitorDataStore({ files, initialData: createDefaultData });
    await store.load();
    const realRename = files.rename;
    files.rename = async () => { throw new Error('rename failed'); };
    await expect(store.save(synced(X1))).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    files.rename = realRename;
    await store.save(plain({ lotteryTickets: 5 }));
    expect(savedJson(files)).toMatchObject({ lotteryTickets: 5, _sync: X0 });
  });
});

describe('serializeForPhone', () => {
  it('沒有 cloudConfig 物件時原樣輸出；不是物件時丟出 INVALID_DATA', () => {
    const data = { lotteryTickets: 1 } as unknown as LifeSyncData;
    expect(JSON.parse(serializeForPhone(data))).toEqual({ lotteryTickets: 1 });
    expect(() => serializeForPhone(null as unknown as LifeSyncData)).toThrow(expect.objectContaining({ code: 'INVALID_DATA' }));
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
