// 電腦版（electron/storage.ts，真的檔案、暫存資料夾）和手機版（src/platform/phoneStorage.ts，記憶體裡的假外掛）
// 跑同一套案例：兩邊的存檔、備份、快照、還原規則必須一樣（第 2 階段計畫 D1）。
// 兩邊本來就不同的地方（電腦版的同步存檔、密碼加密、Windows 改名重試；手機版的第一次打開、舊暫存檔、外掛錯誤碼）
// 分別在 tests/storage.test.ts、tests/platformData.test.ts 測。最後一段是手機版的「任何一步被中斷」測試。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createStorage } from '../electron/storage.ts';
import { createPhoneStorage } from '../src/platform/phoneStorage.ts';
import type { PhoneStorage } from '../src/platform/phoneStorage.ts';
import { createDefaultData, normalizeData } from '../src/shared/defaultData.ts';
import { stringifyDataFile } from '../src/sync/size.ts';
import { SYNC_FORMAT_VERSION } from '../src/sync/format.ts';
import { createFakeFilesPlugin } from './fakeFilesPlugin.ts';
import type { FakeFilesPlugin } from './fakeFilesPlugin.ts';

const DATA = 'lifesync-data.json';

/**
 * 一種存檔層加上直接看、改它的檔案的方法。
 * 路徑一律用「資料資料夾裡的相對路徑」（例如 backups/x.json），各自換成自己的寫法。
 */
interface Driver {
  make(options?: { maxDailyBackups?: number; maxSnapshots?: number }): PhoneStorage;
  write(rel: string, text: string, mtimeMs?: number): void;
  read(rel: string): string | undefined;
  /** 某一層資料夾裡的檔名，排好序；'' 是資料資料夾本身 */
  names(dir: string): string[];
  /** 存檔層回傳的路徑（快照、還原用了哪一份、壞檔保留在哪）長什麼樣子 */
  pathOf(rel: string): string;
  cleanup(): void;
}

let clock: Date;
const now = () => clock;

const desktopDriver = (): Driver => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-contract-'));
  const full = (rel: string) => path.join(dir, ...rel.split('/'));
  return {
    // 電腦版沒有 saveSync 以外的差別；這套案例只用兩邊都有的功能（型別檢查也確定它有手機版的每個功能）
    make: (options = {}) => createStorage({ dataDir: dir, now, retryDelayMs: 1, ...options }) satisfies PhoneStorage,
    write(rel, text, mtimeMs) {
      fs.mkdirSync(path.dirname(full(rel)), { recursive: true });
      fs.writeFileSync(full(rel), text, 'utf-8');
      if (mtimeMs !== undefined) fs.utimesSync(full(rel), new Date(mtimeMs), new Date(mtimeMs));
    },
    read: (rel) => (fs.existsSync(full(rel)) ? fs.readFileSync(full(rel), 'utf-8') : undefined),
    names: (d) => {
      const p = d === '' ? dir : full(d);
      return fs.existsSync(p) ? fs.readdirSync(p).filter((n) => fs.statSync(path.join(p, n)).isFile()).sort() : [];
    },
    pathOf: full,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
};

const phoneDriver = (): Driver => {
  const files = createFakeFilesPlugin();
  return {
    make: (options = {}) => createPhoneStorage({ files, initialData: createDefaultData, now, ...options }),
    write: (rel, text, mtimeMs) => files.put(rel, text, { modifiedMs: mtimeMs }),
    read: (rel) => files.get(rel),
    names: (d) => files.names(d),
    pathOf: (rel) => rel,
    cleanup: () => {},
  };
};

const json = (value: unknown) => JSON.stringify(value, null, 2);
const day = (d: number, h = 12) => new Date(2026, 10, d, h, 0, 0).getTime();

describe.each([
  ['電腦版', desktopDriver],
  ['手機版', phoneDriver],
])('存檔規則（%s）', (_label, makeDriver) => {
  let d: Driver;
  const readJson = (rel: string) => JSON.parse(d.read(rel)!);
  const backups = () => d.names('backups');

  beforeEach(() => {
    clock = new Date(2026, 10, 20, 9, 30, 0);
    d = makeDriver();
  });
  afterEach(() => d.cleanup());

  describe('讀檔', () => {
    it('沒有資料檔也沒有備份：新的資料，可以存檔', async () => {
      const storage = d.make();
      const res = await storage.load();
      expect(res).toEqual({ status: 'new', data: createDefaultData(), secretsUnavailable: [] });
      await storage.save({ ...createDefaultData(), majorTasks: [{ id: 'm1' }] });
      expect(readJson(DATA).majorTasks).toEqual([{ id: 'm1' }]);
    });

    it('讀到的資料經過 normalizeData，也去掉 BOM', async () => {
      const raw = { majorTasks: [{ id: 'x' }], extra: 1 };
      d.write(DATA, String.fromCharCode(0xfeff) + JSON.stringify(raw));
      expect(await d.make().load()).toEqual({ status: 'ok', data: normalizeData(raw), secretsUnavailable: [] });
    });

    it('內容壞掉 → PARSE_ERROR；不是物件 → INVALID_FORMAT；之後存檔一律 SAVE_BLOCKED，原檔不變', async () => {
      d.write(DATA, '{"broken": ');
      const storage = d.make();
      expect(await storage.load()).toMatchObject({ status: 'error', code: 'PARSE_ERROR' });
      const blocked = await storage.save(createDefaultData()).catch((e: unknown) => e);
      expect(blocked).toMatchObject({ code: 'SAVE_BLOCKED' });
      expect((blocked as Error).message).toContain('上次讀檔失敗');
      expect(d.read(DATA)).toBe('{"broken": ');
      expect(d.names('')).toEqual([DATA]);

      d.write(DATA, '[1,2]');
      expect(await d.make().load()).toMatchObject({ status: 'error', code: 'INVALID_FORMAT' });
    });

    it('還沒讀檔就存檔會被擋下', async () => {
      await expect(d.make().save(createDefaultData())).rejects.toMatchObject({ code: 'SAVE_BLOCKED' });
      expect(d.read(DATA)).toBeUndefined();
    });

    it('讀檔失敗後重新讀到好的檔案，就可以存檔', async () => {
      d.write(DATA, 'oops');
      const storage = d.make();
      expect((await storage.load()).status).toBe('error');
      d.write(DATA, json({ lotteryTickets: 1 }));
      expect((await storage.load()).status).toBe('ok');
      await storage.save({ ...createDefaultData(), lotteryTickets: 2 });
      expect(readJson(DATA).lotteryTickets).toBe(2);
    });

    it('資料檔不見、備份資料夾裡只有不是程式建立的 .json → 當成新的', async () => {
      d.write('backups/my-notes.json', '{}');
      expect((await d.make().load()).status).toBe('new');
    });

    it('資料檔不見但有程式建立的備份 → MISSING_WITH_BACKUPS、存檔被擋下', async () => {
      d.write('backups/my-notes.json', '{}');
      d.write('backups/lifesync-data-2026-11-19.json', json({ lotteryTickets: 3 }));
      const storage = d.make();
      expect(await storage.load()).toMatchObject({ status: 'error', code: 'MISSING_WITH_BACKUPS' });
      await expect(storage.save(createDefaultData())).rejects.toMatchObject({ code: 'SAVE_BLOCKED' });
      expect(d.read(DATA)).toBeUndefined();
    });
  });

  describe('存檔', () => {
    it('連續存檔依序完成，最後一次的內容留下；不修改傳入的物件', async () => {
      d.write(DATA, json(createDefaultData()));
      const storage = d.make();
      await storage.load();
      const inputs = Array.from({ length: 6 }, (_, i) => ({ ...createDefaultData(), lotteryTickets: i }));
      const before = JSON.stringify(inputs);
      await Promise.all(inputs.map((input) => storage.save(input)));
      expect(readJson(DATA).lotteryTickets).toBe(5);
      expect(JSON.stringify(inputs)).toBe(before);
      expect([...d.names(''), ...backups()].filter((n) => n.endsWith('.tmp'))).toEqual([]);
    });

    it('沒有 _sync 的資料：寫出縮排 2 的 JSON，和以前一模一樣', async () => {
      d.write(DATA, json({ lotteryTickets: 1 }));
      const storage = d.make();
      const res = await storage.load();
      if (res.status === 'error') throw new Error('讀檔失敗');
      const next = { ...res.data, lotteryTickets: 2 };
      await storage.save(next);
      expect(d.read(DATA)).toBe(json(next));
    });

    it('不是物件的資料 → INVALID_DATA', async () => {
      const storage = d.make();
      await storage.load();
      await expect(storage.save(null)).rejects.toMatchObject({ code: 'INVALID_DATA' });
    });
  });

  describe('每日備份', () => {
    it('每天第一次存檔前備份原檔；同一天不重複；隔天備份的是前一天最後的內容', async () => {
      d.write(DATA, json({ lotteryTickets: 1 }));
      const storage = d.make();
      await storage.load();
      await storage.save({ ...createDefaultData(), lotteryTickets: 2 });
      await storage.save({ ...createDefaultData(), lotteryTickets: 3 });
      expect(backups()).toEqual(['lifesync-data-2026-11-20.json']);
      expect(readJson('backups/lifesync-data-2026-11-20.json').lotteryTickets).toBe(1);

      clock = new Date(2026, 10, 21, 0, 5, 0);
      await storage.save({ ...createDefaultData(), lotteryTickets: 4 });
      expect(readJson('backups/lifesync-data-2026-11-21.json').lotteryTickets).toBe(3);
      expect(readJson(DATA).lotteryTickets).toBe(4);
    });

    it('預設保留 10 份，刪掉的是最舊的', async () => {
      d.write(DATA, json({ lotteryTickets: 0 }));
      const storage = d.make();
      await storage.load();
      for (let n = 1; n <= 12; n++) {
        clock = new Date(2026, 0, n, 12, 0, 0);
        await storage.save({ ...createDefaultData(), lotteryTickets: n });
      }
      const names = backups();
      expect(names).toHaveLength(10);
      expect(names[0]).toBe('lifesync-data-2026-01-03.json');
      expect(names[9]).toBe('lifesync-data-2026-01-12.json');
      expect(readJson('backups/lifesync-data-2026-01-12.json').lotteryTickets).toBe(11);
    });
  });

  describe('快照', () => {
    it('預設保留 10 份、獨立計數，不會擠掉每日備份；回傳快照的位置', async () => {
      d.write(DATA, json({ lotteryTickets: 1 }));
      const storage = d.make();
      await storage.load();
      await storage.save({ ...createDefaultData(), lotteryTickets: 2 });
      const made: (string | null)[] = [];
      for (let i = 0; i < 12; i++) {
        clock = new Date(2026, 10, 20, 10, 0, i);
        made.push(await storage.snapshot('before-sync-join'));
      }
      expect(made[0]).toBe(d.pathOf('backups/snapshot-20261120-100000-before-sync-join.json'));
      const names = backups();
      const snaps = names.filter((n) => n.startsWith('snapshot-'));
      expect(snaps).toHaveLength(10);
      expect(snaps[0]).toBe('snapshot-20261120-100002-before-sync-join.json');
      expect(names).toContain('lifesync-data-2026-11-20.json');
      expect(readJson('backups/snapshot-20261120-100011-before-sync-join.json').lotteryTickets).toBe(2);
    });

    it('同一秒內不互相覆蓋（-2、-3），只留 2 份時刪掉第 1 份；原因的特殊字元被換掉', async () => {
      d.write(DATA, json({ lotteryTickets: 1 }));
      const storage = d.make({ maxSnapshots: 2 });
      await storage.load();
      expect(await storage.snapshot('a/b')).toBe(d.pathOf('backups/snapshot-20261120-093000-a_b.json'));
      expect(await storage.snapshot('a/b')).toBe(d.pathOf('backups/snapshot-20261120-093000-a_b-2.json'));
      expect(await storage.snapshot('a/b')).toBe(d.pathOf('backups/snapshot-20261120-093000-a_b-3.json'));
      expect(backups()).toEqual(['snapshot-20261120-093000-a_b-2.json', 'snapshot-20261120-093000-a_b-3.json']);
      expect(await storage.snapshot('x-2')).toBe(d.pathOf('backups/snapshot-20261120-093000-x_2.json'));
    });

    it('啟用新同步前的快照（before-enable-new-sync）不會被之後的 10 份快照擠掉；第三份啟用前快照拍好後，最舊的那份才照常輪替', async () => {
      d.write(DATA, json({ lotteryTickets: 1 }));
      const storage = d.make();
      await storage.load();
      const first = await storage.snapshotCurrent('before-enable-new-sync', { ...createDefaultData(), lotteryTickets: 5 });
      expect(first).toBe(d.pathOf('backups/snapshot-20261120-093000-before-enable-new-sync.json'));
      for (let i = 0; i < 12; i++) {
        clock = new Date(2026, 10, 20, 10, 0, i);
        await storage.snapshot('before-cloud-restore');
      }
      let snaps = backups().filter((n) => n.startsWith('snapshot-'));
      expect(snaps).toContain('snapshot-20261120-093000-before-enable-new-sync.json');
      expect(snaps.filter((n) => n.includes('before-cloud-restore'))).toHaveLength(10);
      expect(readJson('backups/snapshot-20261120-093000-before-enable-new-sync.json').lotteryTickets).toBe(5);

      clock = new Date(2026, 10, 21, 9, 0, 0);
      await storage.snapshot('before-enable-new-sync');
      clock = new Date(2026, 10, 22, 9, 0, 0);
      await storage.snapshot('before-enable-new-sync');
      snaps = backups().filter((n) => n.startsWith('snapshot-'));
      // 最新兩份啟用前快照留著；最舊的那份和一般快照一起算 10 份（它最舊，被刪掉）
      expect(snaps).toContain('snapshot-20261121-090000-before-enable-new-sync.json');
      expect(snaps).toContain('snapshot-20261122-090000-before-enable-new-sync.json');
      expect(snaps).not.toContain('snapshot-20261120-093000-before-enable-new-sync.json');
      expect(snaps).toHaveLength(12);
    });

    it('沒有資料檔時回傳 null', async () => {
      expect(await d.make().snapshot('x')).toBeNull();
    });

    it('上次讀檔失敗而且資料檔還是壞的 → SNAPSHOT_BLOCKED，舊快照不會被擠掉；檔案修好後照常拍', async () => {
      d.write('backups/snapshot-20261119-120000-import.json', json({ lotteryTickets: 7 }));
      d.write(DATA, '{ broken');
      const storage = d.make({ maxSnapshots: 1 });
      expect((await storage.load()).status).toBe('error');
      await expect(storage.snapshot('x')).rejects.toMatchObject({ code: 'SNAPSHOT_BLOCKED' });
      await expect(storage.snapshotCurrent('x')).rejects.toMatchObject({ code: 'SNAPSHOT_BLOCKED' });
      expect(backups()).toEqual(['snapshot-20261119-120000-import.json']);

      d.write(DATA, json({ lotteryTickets: 3 }));
      const snap = await storage.snapshot('x');
      expect(snap).toBe(d.pathOf('backups/snapshot-20261120-093000-x.json'));
      expect(readJson('backups/snapshot-20261120-093000-x.json').lotteryTickets).toBe(3);
    });

    it('snapshotCurrent：先存好傳入的資料再拍；沒傳資料時只拍現有檔案；讀檔失敗時丟 SAVE_BLOCKED、不拍', async () => {
      d.write(DATA, json({ lotteryTickets: 1 }));
      const storage = d.make();
      await storage.load();
      await storage.snapshotCurrent('before-cloud-restore', { ...createDefaultData(), lotteryTickets: 7 });
      expect(readJson('backups/snapshot-20261120-093000-before-cloud-restore.json').lotteryTickets).toBe(7);
      expect(readJson(DATA).lotteryTickets).toBe(7);
      clock = new Date(2026, 10, 20, 9, 31, 0);
      await storage.snapshotCurrent('x');
      expect(readJson('backups/snapshot-20261120-093100-x.json').lotteryTickets).toBe(7);

      d.write(DATA, '{ broken');
      await storage.load();
      const before = backups();
      await expect(storage.snapshotCurrent('x', { lotteryTickets: 9 })).rejects.toMatchObject({ code: 'SAVE_BLOCKED' });
      expect(backups()).toEqual(before);
    });
  });

  describe('_sync', () => {
    const X0 = { formatVersion: 1, deviceId: 'disk', clock: 'c0' };
    const X1 = { formatVersion: 1, deviceId: 'disk', clock: 'c1' };
    const plain = (patch: Record<string, unknown> = {}) => ({ ...createDefaultData(), ...patch });

    it('要存的內容沒有 _sync：資料檔上的原封不動帶過去；自己有就用自己的；_sync 寫成一行（A34）', async () => {
      d.write(DATA, json({ lotteryTickets: 1, _sync: X0 }));
      const storage = d.make();
      await storage.load();
      await storage.save(plain({ lotteryTickets: 2 }));
      expect(readJson(DATA)).toMatchObject({ lotteryTickets: 2, _sync: X0 });
      // 寫出的文字就是 stringifyDataFile 的結果（密碼都是空的，兩邊寫出來一樣）
      expect(d.read(DATA)).toBe(stringifyDataFile({ ...plain({ lotteryTickets: 2 }), _sync: X0 }));
      expect(d.read(DATA)).toContain(`"_sync": ${JSON.stringify(X0)}\n}`);

      await storage.save({ ...plain({ lotteryTickets: 3 }), _sync: X1 });
      expect(readJson(DATA)._sync).toEqual(X1);
      await storage.save(plain({ lotteryTickets: 4 }));
      expect(readJson(DATA)).toMatchObject({ lotteryTickets: 4, _sync: X1 });
      // 覆蓋前快照也帶著
      const snap = await storage.snapshotCurrent('x', plain({ lotteryTickets: 5 }));
      expect(snap).not.toBeNull();
      expect(readJson('backups/snapshot-20261120-093000-x.json')._sync).toEqual(X1);
    });

    it('排在前面的存檔換了 _sync：後面沒有 _sync 的存檔帶的是換過的那份', async () => {
      d.write(DATA, json({ _sync: X0 }));
      const storage = d.make();
      await storage.load();
      await Promise.all([storage.save({ ...plain({ lotteryTickets: 1 }), _sync: X1 }), storage.save(plain({ lotteryTickets: 2 }))]);
      expect(readJson(DATA)).toMatchObject({ lotteryTickets: 2, _sync: X1 });
    });

    it('重新讀到沒有 _sync 的檔案後就不再補', async () => {
      d.write(DATA, json({ _sync: X0 }));
      const storage = d.make();
      await storage.load();
      d.write(DATA, json({ lotteryTickets: 1 }));
      await storage.load();
      await storage.save(plain({ lotteryTickets: 2 }));
      expect(readJson(DATA)).not.toHaveProperty('_sync');
    });

    it('格式比這版新：照常讀進來，但存檔、帶資料的覆蓋前快照都被 FORMAT_TOO_NEW 擋下，原檔一個字都不變', async () => {
      d.write(DATA, json({ lotteryTickets: 3, _sync: { formatVersion: SYNC_FORMAT_VERSION + 1, future: true } }));
      const original = d.read(DATA);
      const storage = d.make();
      const res = await storage.load();
      expect(res.status).toBe('ok');
      expect(res.status === 'ok' && res.data.lotteryTickets).toBe(3);
      await expect(storage.save(plain({ lotteryTickets: 4 }))).rejects.toMatchObject({ code: 'FORMAT_TOO_NEW' });
      await expect(storage.save({ ...plain(), _sync: X0 })).rejects.toMatchObject({ code: 'FORMAT_TOO_NEW' });
      await expect(storage.snapshotCurrent('x', plain())).rejects.toMatchObject({ code: 'FORMAT_TOO_NEW' });
      expect(d.read(DATA)).toBe(original);
      expect(backups()).toEqual([]);
      // 只拍現有檔案的快照照常可以拍
      expect(await storage.snapshotCurrent('x')).not.toBeNull();
      // 認不得的 _sync（沒有版本號）也擋下
      d.write(DATA, json({ _sync: { deviceId: 'x' } }));
      await storage.load();
      await expect(storage.save(plain())).rejects.toMatchObject({ code: 'FORMAT_TOO_NEW' });
    });

    it('同一台、存檔號碼比資料檔上小的晚到存檔：不寫，當作被取代（A67）', async () => {
      const S = (saveNo: number, deviceId = 'disk') => ({ formatVersion: 1, deviceId, saveNo, clock: `c${saveNo}` });
      d.write(DATA, json({ lotteryTickets: 1, _sync: S(5) }));
      const storage = d.make();
      await storage.load();
      expect(await storage.save({ ...plain({ lotteryTickets: 7 }), _sync: S(7) })).toEqual({ success: true });
      expect(await storage.save({ ...plain({ lotteryTickets: 6 }), _sync: S(6) })).toEqual({ success: true, superseded: true });
      expect(readJson(DATA)).toMatchObject({ lotteryTickets: 7, _sync: S(7) });
      // 被取代的存檔不算資料檔上的 _sync：之後沒帶 _sync 的存檔帶的還是 7
      await storage.save(plain({ lotteryTickets: 8 }));
      expect(readJson(DATA)).toMatchObject({ lotteryTickets: 8, _sync: S(7) });
      // 換了裝置代號（換代號後的第一次寫入）照常寫
      await storage.save({ ...plain({ lotteryTickets: 9 }), _sync: S(3, 'other') });
      expect(readJson(DATA)).toMatchObject({ lotteryTickets: 9, _sync: S(3, 'other') });
    });
  });

  describe('從自動備份還原', () => {
    it('保留壞檔（改名，不刪）並用最新一份讀得出來的備份還原；之後可以存檔', async () => {
      d.write('backups/lifesync-data-2026-11-18.json', json({ lotteryTickets: 18 }), day(18));
      d.write('backups/lifesync-data-2026-11-19.json', json({ lotteryTickets: 19 }), day(19));
      d.write('backups/snapshot-20261120-080000-x.json', '{ broken', day(20));
      d.write(DATA, 'garbage');
      const storage = d.make();
      expect((await storage.load()).status).toBe('error');

      const res = await storage.restoreLatestBackup();
      expect(res).toMatchObject({
        status: 'ok',
        restoredFrom: d.pathOf('backups/lifesync-data-2026-11-19.json'),
        restoredFromTime: new Date(day(19)).toISOString(),
        preservedAs: d.pathOf('lifesync-data.corrupt-20261120-093000.json'),
      });
      expect(res.status === 'ok' && res.data.lotteryTickets).toBe(19);
      expect(d.read('lifesync-data.corrupt-20261120-093000.json')).toBe('garbage');
      expect(readJson(DATA).lotteryTickets).toBe(19);
      // 備份本身不變
      expect(readJson('backups/lifesync-data-2026-11-19.json').lotteryTickets).toBe(19);
      await storage.save({ ...createDefaultData(), lotteryTickets: 20 });
      expect(readJson(DATA).lotteryTickets).toBe(20);
    });

    it('preferSyncMeta：有帶 _sync 的備份就挑其中最新的；沒給選項或都沒有 _sync 時挑最新的', async () => {
      d.write('backups/snapshot-20261118-080000-before-sync-join.json', json({ lotteryTickets: 18, _sync: { formatVersion: 1 } }), day(18));
      d.write('backups/lifesync-data-2026-11-19.json', json({ lotteryTickets: 19 }), day(19));
      d.write(DATA, 'garbage');
      const preferring = d.make();
      await preferring.load();
      expect((await preferring.restoreLatestBackup({ preferSyncMeta: true })).restoredFrom).toBe(
        d.pathOf('backups/snapshot-20261118-080000-before-sync-join.json'),
      );

      d.write(DATA, 'garbage');
      const plain = d.make();
      await plain.load();
      expect((await plain.restoreLatestBackup()).restoredFrom).toBe(d.pathOf('backups/lifesync-data-2026-11-19.json'));
    });

    it('同一秒內還原兩次，兩份壞檔都保留；資料檔不見時也能還原（沒有壞檔可保留）', async () => {
      d.write('backups/lifesync-data-2026-11-19.json', json({ lotteryTickets: 3 }), day(19));
      d.write('lifesync-data.corrupt-20261120-093000.json', 'old garbage');
      d.write(DATA, 'new garbage');
      const storage = d.make();
      await storage.load();
      const res = await storage.restoreLatestBackup();
      expect(res.preservedAs).toBe(d.pathOf('lifesync-data.corrupt-20261120-093000-2.json'));
      expect(d.read('lifesync-data.corrupt-20261120-093000.json')).toBe('old garbage');
      expect(d.read('lifesync-data.corrupt-20261120-093000-2.json')).toBe('new garbage');

      const missing = makeDriver();
      try {
        missing.write('backups/snapshot-20261119-120000-import.json', json({ lotteryTickets: 7 }), day(19));
        const s = missing.make();
        expect((await s.load()).status).toBe('error');
        const r = await s.restoreLatestBackup();
        expect(r).toMatchObject({ status: 'ok', preservedAs: null });
        expect(r.status === 'ok' && r.data.lotteryTickets).toBe(7);
      } finally {
        missing.cleanup();
      }
    });

    it('資料讀得好好的（或還沒讀）時不允許還原；沒有可用備份 → NO_BACKUP，原檔不動', async () => {
      d.write('backups/lifesync-data-2026-11-19.json', json({ lotteryTickets: 3 }));
      d.write(DATA, json({ lotteryTickets: 9 }));
      expect(await d.make().restoreLatestBackup()).toMatchObject({ status: 'error', code: 'RESTORE_NOT_ALLOWED' });
      const storage = d.make();
      await storage.load();
      expect(await storage.restoreLatestBackup()).toMatchObject({ status: 'error', code: 'RESTORE_NOT_ALLOWED' });
      expect(d.names('').filter((n) => n.includes('.corrupt-'))).toEqual([]);

      d.write('backups/lifesync-data-2026-11-19.json', '{ broken');
      d.write(DATA, 'garbage');
      const broken = d.make();
      await broken.load();
      expect(await broken.restoreLatestBackup()).toMatchObject({ status: 'error', code: 'NO_BACKUP' });
      expect(d.read(DATA)).toBe('garbage');
      await expect(broken.save(createDefaultData())).rejects.toMatchObject({ code: 'SAVE_BLOCKED' });
    });
  });
});

// ---- 手機版：任何一步被中斷（App 被殺、沒電）都不會弄丟資料 ----

describe('手機版存檔層：在任何一步被中斷', () => {
  beforeEach(() => {
    clock = new Date(2026, 10, 20, 9, 30, 0);
  });

  /**
   * 用 crashAfter(0)、crashAfter(1)…依序在每一步中斷 scenario，重新打開後交給 check 檢查，
   * 直到 scenario 一路做完沒被中斷為止。回傳總共試了幾種中斷點。
   */
  const everyCrashPoint = async (
    setup: (files: FakeFilesPlugin) => void,
    scenario: (storage: PhoneStorage) => Promise<unknown>,
    check: (reopened: FakeFilesPlugin, finished: boolean) => Promise<void>,
  ): Promise<number> => {
    for (let n = 0; n < 50; n++) {
      const files = createFakeFilesPlugin();
      setup(files);
      files.crashAfter(n);
      const storage = createPhoneStorage({ files, initialData: createDefaultData, now });
      await scenario(storage).catch(() => {});
      await check(files.reopen(), !files.crashed);
      if (!files.crashed) return n + 1;
    }
    throw new Error('scenario 一直沒做完');
  };
  const open = (files: FakeFilesPlugin) => createPhoneStorage({ files, initialData: createDefaultData, now });
  const ticketsIn = (text: string | undefined) => (text === undefined ? undefined : JSON.parse(text).lotteryTickets);

  it('存檔（含當天第一次的每日備份、刪掉最舊的備份）：資料檔不是舊的就是新的，換成新的之前一定已有舊的備份', async () => {
    const points = await everyCrashPoint(
      (files) => {
        files.put(DATA, json({ lotteryTickets: 1 }));
        for (let i = 1; i <= 10; i++) files.put(`backups/lifesync-data-2026-11-${String(i).padStart(2, '0')}.json`, json({ lotteryTickets: 0 }));
      },
      async (storage) => {
        await storage.load();
        await storage.save({ ...createDefaultData(), lotteryTickets: 2 });
      },
      async (files, finished) => {
        const res = await open(files).load();
        expect(res.status).toBe('ok');
        const tickets = res.status === 'ok' ? res.data.lotteryTickets : undefined;
        expect([1, 2]).toContain(tickets);
        if (tickets === 2) expect(ticketsIn(files.get('backups/lifesync-data-2026-11-20.json'))).toBe(1);
        if (finished) {
          expect(tickets).toBe(2);
          expect(files.names('backups')).toHaveLength(10);
        }
      },
    );
    // 複製每日備份、刪最舊的一份、寫資料檔
    expect(points).toBe(4);
  });

  it('從備份還原：壞檔一定還在（原位或改名保留），重新打開後一定能再還原或已經還原好', async () => {
    const points = await everyCrashPoint(
      (files) => {
        files.put('backups/lifesync-data-2026-11-19.json', json({ lotteryTickets: 19 }));
        files.put(DATA, 'garbage');
      },
      async (storage) => {
        await storage.load();
        await storage.restoreLatestBackup();
      },
      async (files) => {
        const kept = [DATA, ...files.names('').filter((n) => n.includes('.corrupt-'))].map((n) => files.get(n));
        expect(kept).toContain('garbage');
        const storage = open(files);
        let res = await storage.load();
        if (res.status === 'error') {
          expect(['PARSE_ERROR', 'MISSING_WITH_BACKUPS']).toContain(res.code);
          res = await storage.restoreLatestBackup();
        }
        expect(res.status === 'ok' && res.data.lotteryTickets).toBe(19);
        expect(files.names('').filter((n) => n.includes('.corrupt-')).map((n) => files.get(n))).toEqual(['garbage']);
      },
    );
    // 壞檔改名、複製備份
    expect(points).toBe(3);
  });

  it('拍快照（含刪掉最舊的快照）：資料檔不受影響，快照最多多出一份', async () => {
    const points = await everyCrashPoint(
      (files) => {
        files.put(DATA, json({ lotteryTickets: 5 }));
        for (let i = 0; i < 10; i++) files.put(`backups/snapshot-20261119-12000${i}-import.json`, json({ lotteryTickets: i }));
      },
      async (storage) => {
        await storage.load();
        await storage.snapshot('before-sync-join');
      },
      async (files, finished) => {
        expect(ticketsIn(files.get(DATA))).toBe(5);
        const snaps = files.names('backups');
        expect(snaps.length).toBeGreaterThanOrEqual(10);
        expect(snaps.length).toBeLessThanOrEqual(11);
        if (finished) {
          expect(snaps).toHaveLength(10);
          expect(ticketsIn(files.get('backups/snapshot-20261120-093000-before-sync-join.json'))).toBe(5);
        }
      },
    );
    expect(points).toBe(3);
  });

  it('第一次打開（寫初始資料）、救回第 0 階段的暫存檔：中斷後重新打開都能正常讀到', async () => {
    await everyCrashPoint(
      () => {},
      (storage) => storage.load(),
      async (files) => {
        expect(['ok', 'new']).toContain((await open(files).load()).status);
      },
    );
    await everyCrashPoint(
      (files) => files.put('lifesync-data.json.tmp', json({ lotteryTickets: 11 })),
      (storage) => storage.load(),
      async (files) => {
        const res = await open(files).load();
        expect(res.status === 'ok' && res.data.lotteryTickets).toBe(11);
      },
    );
  });
});
