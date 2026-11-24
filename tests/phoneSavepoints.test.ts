// 手機版的本機存檔點資料夾（src/platform/phoneSavepoints.ts）：對照 tests/newSyncMain.test.ts「本機存檔點資料夾」（電腦版），
// 另外驗手機版才有的：記號「先放」的順序、位元組經過 base64 原樣來回、只碰 root data 的 sync-savepoints/、
// 外掛失敗時的錯誤代號。檔案外掛一律用記憶體裡的假外掛（tests/fakeDurableFilesPlugin.ts），內容都是編的測試資料。
import { describe, expect, it } from 'vitest';
import { createFakeFilesPlugin } from './fakeDurableFilesPlugin.ts';
import type { FakeFilesPlugin } from './fakeDurableFilesPlugin.ts';
import { base64ToBytes, bytesToBase64 } from '../src/platform/base64.ts';
import { createPhoneSavepointStore, handlePhoneSavepointRequest, SAVEPOINT_DIR_NAME } from '../src/platform/phoneSavepoints.ts';
import { savepointFileName } from '../src/sync/cloudLayout.ts';
import { createMemorySavepointStore } from '../src/sync/savepoints.ts';

const name1 = savepointFileName('a1b2c3d4e5f6', new Date('2026-11-20T01:02:03Z'), 'manual');
const name2 = savepointFileName('a1b2c3d4e5f6', new Date('2026-11-21T01:02:03Z'), 'auto');
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
/** 資料夾裡實際有哪些檔 */
const filesIn = (files: FakeFilesPlugin) => [...files.roots.data.keys()].sort();
const at = (name: string) => `${SAVEPOINT_DIR_NAME}/${name}`;
/** 改變檔案的呼叫（寫、刪），依先後順序 */
const mutations = (files: FakeFilesPlugin) =>
  files.calls.filter((c) => c.method === 'writeText' || c.method === 'writeBase64' || c.method === 'delete').map((c) => `${c.method} ${c.target}`);

describe('手機版本機存檔點資料夾', () => {
  it('放在 root data 的 sync-savepoints/（同電腦版的資料夾名稱）', () => {
    expect(SAVEPOINT_DIR_NAME).toBe('sync-savepoints');
    expect(createPhoneSavepointStore({ files: createFakeFilesPlugin() }).dir).toBe('sync-savepoints');
  });

  it('寫入、列出（含等待上傳記號）、讀回、改記號、刪除', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    expect(await store.list()).toEqual([]);
    await store.write(name1, new Uint8Array([1, 2, 3]), true);
    await store.write(name2, new Uint8Array([4]), false);
    expect((await store.list()).sort(byName)).toEqual([
      { name: name1, pending: true },
      { name: name2, pending: false },
    ]);
    expect([...(await store.read(name1))!]).toEqual([1, 2, 3]);
    await store.setPending(name1, false);
    expect((await store.list()).find((e) => e.name === name1)!.pending).toBe(false);
    await store.setPending(name1, true);
    expect((await store.list()).find((e) => e.name === name1)!.pending).toBe(true);
    await store.delete(name1);
    await store.delete(name1);
    expect(await store.read(name1)).toBeNull();
    expect((await store.list()).map((e) => e.name)).toEqual([name2]);
    // 資料夾裡只有存檔點本身（記號都清掉了）；從頭到尾只碰 root data
    expect(filesIn(files)).toEqual([at(name2)]);
    expect(files.calls.every((c) => c.root === 'data')).toBe(true);
    expect(files.roots.identity.size).toBe(0);
  });

  it('已經上傳的存檔點重寫成「等待上傳」、或反過來：記號跟著變', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    await store.write(name1, new Uint8Array([1]), false);
    await store.write(name1, new Uint8Array([2]), true);
    expect(await store.list()).toEqual([{ name: name1, pending: true }]);
    await store.write(name1, new Uint8Array([3]), false);
    expect(await store.list()).toEqual([{ name: name1, pending: false }]);
    expect([...(await store.read(name1))!]).toEqual([3]);
  });

  it('只替還在的存檔點放「等待上傳」記號', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    await store.setPending(name1, true);
    expect(filesIn(files)).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  it('等待刪除：本機那份刪掉、留記號（list 標 deleting），delete 再把記號清掉', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    await store.write(name1, new Uint8Array([1]), true);
    await store.write(name2, new Uint8Array([2]), false);
    expect(await handlePhoneSavepointRequest(store, { op: 'markDeleting', name: name1 })).toEqual({ ok: true });
    // 只在雲端的（本機沒有那份）也可以記
    const cloudOnly = savepointFileName('0f0f0f0f0f0f', new Date('2026-11-22T01:02:03Z'), 'manual');
    await store.markDeleting(cloudOnly);
    expect(await store.read(name1)).toBeNull();
    expect((await store.list()).sort(byName)).toEqual(
      [
        { name: name1, pending: false, deleting: true },
        { name: name2, pending: false },
        { name: cloudOnly, pending: false, deleting: true },
      ].sort(byName),
    );
    await store.delete(name1);
    await store.delete(cloudOnly);
    expect(filesIn(files)).toEqual([at(name2)]);
  });

  it('記號一律先放：寫入時「等待上傳」記號在內容之前，等待刪除的記號在刪除之前', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    await store.write(name1, new Uint8Array([1]), true);
    expect(mutations(files)).toEqual([`writeText ${at(name1)}.pending`, `writeBase64 ${at(name1)}`]);
    files.calls.length = 0;
    await store.write(name1, new Uint8Array([1]), false);
    // 不是等待上傳：內容寫好之後才拿掉記號（寫到一半當掉時，下次頂多多傳一次）
    expect(mutations(files)).toEqual([`writeBase64 ${at(name1)}`, `delete ${at(name1)}.pending`]);
    files.calls.length = 0;
    await store.markDeleting(name1);
    expect(mutations(files)).toEqual([`writeText ${at(name1)}.delete`, `delete ${at(name1)}`, `delete ${at(name1)}.pending`]);
  });

  it('當掉的情況：記號放了、內容沒寫成 → 不會列出半份；等待刪除的記號放了、檔案還在 → 當成等待刪除', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    files.failNext('writeBase64', 'NO_SPACE');
    await expect(store.write(name1, new Uint8Array([1]), true)).rejects.toMatchObject({ code: 'NO_SPACE' });
    expect(await store.list()).toEqual([]);

    await store.write(name2, new Uint8Array([2]), false);
    files.failNext('delete', 'IO_ERROR');
    await expect(store.markDeleting(name2)).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(files.roots.data.has(at(name2))).toBe(true);
    expect(await store.list()).toEqual([{ name: name2, pending: false, deleting: true }]);
  });

  it('寫入失敗（不是等待上傳）：原本的內容和記號都不變', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    await store.write(name1, new Uint8Array([7]), true);
    files.failNext('writeBase64', 'NO_SPACE');
    await expect(store.write(name1, new Uint8Array([8]), false)).rejects.toMatchObject({ code: 'NO_SPACE' });
    expect([...(await store.read(name1))!]).toEqual([7]);
    expect(await store.list()).toEqual([{ name: name1, pending: true }]);
  });

  it('位元組經過 base64 原樣來回（0～255 每個值、空的、比較大的）', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    const all = new Uint8Array(256).map((_, i) => i);
    const big = new Uint8Array(300_000).map((_, i) => (i * 31 + 7) % 256);
    for (const bytes of [all, new Uint8Array(0), big]) {
      await store.write(name1, bytes, false);
      expect(Buffer.from((await store.read(name1))!).equals(Buffer.from(bytes))).toBe(true);
    }
    // base64 的寫法和 Node 的相同（外掛那一側用 Android 的 Base64 解）
    expect(bytesToBase64(big)).toBe(Buffer.from(big).toString('base64'));
    expect(Buffer.from(base64ToBytes(Buffer.from(all).toString('base64'))).equals(Buffer.from(all))).toBe(true);
    expect(() => base64ToBytes('not base64!')).toThrow(TypeError);
  });

  it('讀檔出錯（不是沒有這個檔）：照丟，不當成沒有', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    await store.write(name1, new Uint8Array([1]), false);
    files.failNext('readBase64', 'IO_ERROR');
    await expect(store.read(name1)).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(await handlePhoneSavepointRequest(store, { op: 'read', name: name1 })).toEqual({ ok: true, bytes: new Uint8Array([1]) });
  });

  it('資料夾裡的其他檔（不是存檔點檔名的、孤立的記號）不列出', async () => {
    const files = createFakeFilesPlugin();
    files.put('data', at('notes.txt'), 'x');
    files.put('data', at(`${name2}.pending`), '');
    files.put('data', at('garbage.lsync.delete'), '');
    files.put('data', 'lifesync-data.json', '{}');
    expect(await createPhoneSavepointStore({ files }).list()).toEqual([]);
  });

  it('不是存檔點檔名（例如想跳出資料夾）一律拒絕，外掛一次都沒被呼叫', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    for (const bad of ['..\\lifesync-data.json', '../x.lsync', 'lifesync-data.json', '', 42, `${name1}.pending`, `../${name1}`]) {
      expect(await handlePhoneSavepointRequest(store, { op: 'write', name: bad, bytes: new Uint8Array([1]), pending: false })).toMatchObject({ ok: false, code: 'BAD_NAME' });
      expect(await handlePhoneSavepointRequest(store, { op: 'read', name: bad })).toMatchObject({ ok: false, code: 'BAD_NAME' });
      expect(await handlePhoneSavepointRequest(store, { op: 'setPending', name: bad, pending: true })).toMatchObject({ ok: false, code: 'BAD_NAME' });
      expect(await handlePhoneSavepointRequest(store, { op: 'delete', name: bad })).toMatchObject({ ok: false, code: 'BAD_NAME' });
      expect(await handlePhoneSavepointRequest(store, { op: 'markDeleting', name: bad })).toMatchObject({ ok: false, code: 'BAD_NAME' });
    }
    expect(await handlePhoneSavepointRequest(store, { op: 'write', name: name1, bytes: 'not bytes', pending: false })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(await handlePhoneSavepointRequest(store, { op: 'nope' })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(await handlePhoneSavepointRequest(store, null)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(files.calls).toEqual([]);
  });

  it('IPC 格式：list、read、write、setPending、delete；外掛的錯誤代號原樣傳回', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    expect(await handlePhoneSavepointRequest(store, { op: 'write', name: name1, bytes: new Uint8Array([5, 6]), pending: true })).toEqual({ ok: true });
    expect(await handlePhoneSavepointRequest(store, { op: 'list' })).toEqual({ ok: true, entries: [{ name: name1, pending: true }] });
    expect(await handlePhoneSavepointRequest(store, { op: 'read', name: name1 })).toEqual({ ok: true, bytes: new Uint8Array([5, 6]) });
    expect(await handlePhoneSavepointRequest(store, { op: 'read', name: name2 })).toEqual({ ok: true, bytes: null });
    expect(await handlePhoneSavepointRequest(store, { op: 'setPending', name: name1, pending: false })).toEqual({ ok: true });
    files.failNext('list', 'IO_ERROR');
    expect(await handlePhoneSavepointRequest(store, { op: 'list' })).toMatchObject({ ok: false, code: 'IO_ERROR' });
    files.failNext('writeBase64', 'NO_SPACE');
    expect(await handlePhoneSavepointRequest(store, { op: 'write', name: name2, bytes: new Uint8Array([1]), pending: false })).toMatchObject({ ok: false, code: 'NO_SPACE' });
    expect(await handlePhoneSavepointRequest(store, { op: 'delete', name: name1 })).toEqual({ ok: true });
    expect(filesIn(files)).toEqual([]);
  });

  it('同時下很多個動作：照呼叫的順序一次做一件，結果和記憶體版（createMemorySavepointStore）相同', async () => {
    const files = createFakeFilesPlugin();
    const store = createPhoneSavepointStore({ files });
    const memory = createMemorySavepointStore();
    const script: [string, string, ...unknown[]][] = [
      ['write', name1, new Uint8Array([1]), true],
      ['write', name2, new Uint8Array([2]), false],
      ['setPending', name1, false],
      ['markDeleting', name2],
      ['write', name1, new Uint8Array([3]), true],
    ];
    await Promise.all(script.map(([op, ...args]) => (store as unknown as Record<string, (...a: unknown[]) => Promise<void>>)[op](...args)));
    for (const [op, ...args] of script) await (memory as unknown as Record<string, (...a: unknown[]) => unknown>)[op](...args);
    expect((await store.list()).sort(byName)).toEqual([...(await memory.list())].sort(byName));
    expect(files.maxConcurrentWrites).toBe(1);
    expect([...(await store.read(name1))!]).toEqual([3]);
  });
});
