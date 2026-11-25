import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import { BackupZipError, exportBackupZip, extractBackupGallery, readBackupZip } from '../electron/backupZip.ts';
import type { FullBackupErrorCode } from '../src/platform/fullBackupTypes.ts';
import { MAX_DATA_BYTES, backupDataJson } from '../src/shared/backupZip.ts';
import { toOutgoingData } from '../src/shared/cloudSecrets.ts';
import { buildZip, fakeImage, makeTempDir, parseZipRaw, sampleData, sha256Hex, windowsFolderZip, writeImages } from './backupZipFixtures.ts';
import type { RawEntry } from './backupZipFixtures.ts';

// 測試只在系統暫存資料夾內操作，不碰真實資料
let root: string;
let srcGallery: string;
let destGallery: string;
beforeEach(async () => {
  root = await makeTempDir('backup-zip-test');
  srcGallery = path.join(root, 'src', 'gallery');
  destGallery = path.join(root, 'dest', 'gallery');
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const IMAGES: Record<string, Buffer> = {
  'cat.jpg': fakeImage('cat', 3000),
  '我的 圖片 #1.png': fakeImage('chinese', 2500),
  '100% ~好~.gif': fakeImage('odd', 10),
  'IMG_20261125-0123456789abcdef.jpg': fakeImage('hash', 4096),
  'empty.png': Buffer.alloc(0),
};
const NOW = new Date('2026-11-25T01:30:00.000Z');

const expectBackupError = async (p: Promise<unknown>, code: FullBackupErrorCode, detail?: string) => {
  const error = await p.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(BackupZipError);
  expect((error as BackupZipError).code).toBe(code);
  if (detail) expect((error as BackupZipError).detail).toBe(detail);
  return error as BackupZipError;
};

/** 匯出一份備份（圖庫是 IMAGES） */
async function exportSample(data: unknown = sampleData(Object.keys(IMAGES))) {
  await writeImages(srcGallery, IMAGES);
  const targetPath = path.join(root, 'LifeSync_Backup_20261125_093000.zip');
  const result = await exportBackupZip({ data, galleryDir: srcGallery, targetPath, now: NOW });
  return { ...result, targetPath, buf: await fs.readFile(targetPath) };
}

const writeZipFile = async (buf: Buffer, name = 'made.zip') => {
  const p = path.join(root, name);
  await fs.writeFile(p, buf);
  return p;
};

const listDir = async (dir: string) => (await fs.readdir(dir).catch(() => [] as string[])).sort();

describe('exportBackupZip', () => {
  it('項目順序、壓縮方式、manifest 內容', async () => {
    const { buf, manifest, imageCount, bytes, skipped, fileName } = await exportSample();
    expect(fileName).toBe('LifeSync_Backup_20261125_093000.zip');
    expect(bytes).toBe(buf.length);
    expect(skipped).toEqual([]);
    const { entries } = parseZipRaw(buf);
    const sortedImages = Object.keys(IMAGES).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(entries.map((e) => e.name)).toEqual(['manifest.json', 'lifesync-data.json', ...sortedImages.map((n) => `gallery/${n}`)]);
    expect(entries.map((e) => e.method)).toEqual([8, 8, ...sortedImages.map(() => 0)]);
    for (const e of entries) expect(e.flags).toBe(0x0800);

    expect(imageCount).toBe(5);
    expect(JSON.parse(entries[0].data.toString('utf8'))).toEqual(manifest);
    expect(manifest).toEqual({
      format: 'lifesync-full-backup',
      version: 1,
      createdAt: '2026-11-25T01:30:00.000Z',
      createdBy: 'desktop',
      data: { bytes: entries[1].data.length, sha256: sha256Hex(entries[1].data) },
      gallery: sortedImages.map((name) => ({ name, bytes: IMAGES[name].length, sha256: sha256Hex(IMAGES[name]) })),
      // sampleData 還用到 gallery\只在資料裡.png（圖庫裡沒有）；C:\ 的絕對路徑不算
      missingReferencedImages: 1,
    });
    // manifest 的欄位順序固定（兩邊寫出來一樣）
    expect(Object.keys(JSON.parse(entries[0].data.toString('utf8')))).toEqual([
      'format', 'version', 'createdAt', 'createdBy', 'data', 'gallery', 'missingReferencedImages',
    ]);
    for (const e of entries.slice(2)) expect(e.data.equals(IMAGES[e.name.slice('gallery/'.length)])).toBe(true);
  });

  it('lifesync-data.json 和舊的資料夾備份（main.ts 的 export-full-backup）逐字相同；沒有密碼、沒有 _sync', async () => {
    const data = sampleData(Object.keys(IMAGES));
    const { buf } = await exportSample(data);
    const inZip = parseZipRaw(buf).entries[1].data;
    // 資料夾備份是 fs.writeFile(…, JSON.stringify(toOutgoingData(data), null, 2), 'utf-8')
    const main = await fs.readFile(path.join(import.meta.dirname, '..', 'electron', 'main.ts'), 'utf-8');
    expect(main).toContain("fs.writeFile(path.join(partialDir, 'lifesync-data.json'), JSON.stringify(toOutgoingData(data), null, 2), 'utf-8')");
    const folderFile = path.join(root, 'folder-backup.json');
    await fs.writeFile(folderFile, JSON.stringify(toOutgoingData(data), null, 2), 'utf-8');
    expect(inZip.equals(await fs.readFile(folderFile))).toBe(true);
    expect(inZip.toString('utf8')).toBe(backupDataJson(data));
    const text = inZip.toString('utf8');
    expect(text).not.toContain('secret-pass');
    expect(text).not.toContain('secret-master');
    expect(text).not.toContain('_sync');
    expect(text).toContain('寫日記 ✍️');
  });

  it('圖庫不存在：只有 manifest 和資料', async () => {
    const targetPath = path.join(root, 'b.zip');
    const r = await exportBackupZip({ data: sampleData(), galleryDir: path.join(root, 'nope'), targetPath, now: NOW });
    expect(r.imageCount).toBe(0);
    expect(parseZipRaw(await fs.readFile(targetPath)).entries.map((e) => e.name)).toEqual(['manifest.json', 'lifesync-data.json']);
  });

  it('名稱不安全的檔案（下載暫存檔、太長）不放進去、列在 skipped；子資料夾不管', async () => {
    await writeImages(srcGallery, { 'ok.png': fakeImage('ok'), 'x.png.download.tmp': fakeImage('tmp'), [`${'長'.repeat(67)}.png`]: fakeImage('long') });
    await fs.mkdir(path.join(srcGallery, 'sub'));
    const targetPath = path.join(root, 'c.zip');
    const r = await exportBackupZip({ data: sampleData(), galleryDir: srcGallery, targetPath, now: NOW });
    expect(r.imageCount).toBe(1);
    expect(r.skipped.map((s) => s.name).sort()).toEqual([`${'長'.repeat(67)}.png`, 'x.png.download.tmp'].sort());
    expect(parseZipRaw(await fs.readFile(targetPath)).entries.map((e) => e.name)).toEqual(['manifest.json', 'lifesync-data.json', 'gallery/ok.png']);
  });

  it('資料超過 64 MB：TOO_LARGE，什麼都不寫', async () => {
    const targetPath = path.join(root, 'd.zip');
    await expectBackupError(exportBackupZip({ data: { tasks: ['x'.repeat(MAX_DATA_BYTES)] }, galleryDir: srcGallery, targetPath }), 'TOO_LARGE', 'DATA_TOO_LARGE');
    expect(await listDir(root)).toEqual([]);
  });

  it('取消：CANCELLED，.partial 和 zip 都不留', async () => {
    await writeImages(srcGallery, { 'a.png': fakeImage('a', 3 * 1024 * 1024), 'b.png': fakeImage('b', 3 * 1024 * 1024) });
    const targetPath = path.join(root, 'e.zip');
    const ac = new AbortController();
    let sawWrite = false;
    const p = exportBackupZip({
      data: sampleData(),
      galleryDir: srcGallery,
      targetPath,
      signal: ac.signal,
      onProgress: (pr) => {
        // 事先計算做完、開始寫圖片之後才取消（確定 .partial 已經開了）
        if (pr.bytesDone > 6 * 1024 * 1024) {
          sawWrite = true;
          ac.abort();
        }
      },
    });
    await expectBackupError(p, 'CANCELLED');
    expect(sawWrite).toBe(true);
    expect(await listDir(root)).toEqual(['src']);
  });

  it('進度：bytesTotal 是圖片的兩倍，最後 done = total', async () => {
    const seen: Array<{ done: number; bytesDone: number }> = [];
    await writeImages(srcGallery, IMAGES);
    await exportBackupZip({ data: sampleData(), galleryDir: srcGallery, targetPath: path.join(root, 'f.zip'), onProgress: (p) => seen.push(p) });
    const total = Object.values(IMAGES).reduce((s, b) => s + b.length, 0);
    expect(seen.at(-1)).toEqual({ phase: 'export', done: 5, total: 5, bytesDone: total * 2, bytesTotal: total * 2 });
  });
});

describe('readBackupZip + extractBackupGallery：來回', () => {
  it('匯出 → 讀 → 解到空的圖庫，每張都一樣', async () => {
    const data = sampleData(Object.keys(IMAGES));
    const { targetPath, manifest } = await exportSample(data);
    const read = await readBackupZip(targetPath);
    expect(read.manifest).toEqual(manifest);
    expect(read.root).toBe('');
    expect(read.dataJson).toBe(backupDataJson(data));
    expect(read.data).toEqual(JSON.parse(backupDataJson(data)));
    expect(read.imageCount).toBe(5);
    expect(read.totalBytes).toBe(Object.values(IMAGES).reduce((s, b) => s + b.length, 0));
    expect(read.problems).toEqual({ ignoredEntries: 0, badImages: 0 });

    const progress: number[] = [];
    const r = await extractBackupGallery(targetPath, destGallery, { onProgress: (p) => progress.push(p.done) });
    expect(r).toEqual({ written: 5, skippedSame: 0, conflicts: [], failed: 0, ignored: 0, aborted: false, errors: [] });
    expect(progress.at(-1)).toBe(5);
    expect(await listDir(destGallery)).toEqual(Object.keys(IMAGES).sort());
    for (const [name, content] of Object.entries(IMAGES)) expect((await fs.readFile(path.join(destGallery, name))).equals(content)).toBe(true);
    // 再解一次：全部內容相同、略過
    expect(await extractBackupGallery(targetPath, destGallery)).toMatchObject({ written: 0, skippedSame: 5, conflicts: [] });
  });

  it('衝突：本機同名不同內容 → 保留本機的、列出來；overwrite: true 才換掉', async () => {
    const { targetPath } = await exportSample();
    await writeImages(destGallery, { 'cat.jpg': fakeImage('local cat', 3000), '我的 圖片 #1.png': IMAGES['我的 圖片 #1.png'], 'mine.png': fakeImage('mine') });
    const r = await extractBackupGallery(targetPath, destGallery);
    expect(r).toMatchObject({ written: 3, skippedSame: 1, conflicts: ['cat.jpg'], failed: 0 });
    expect((await fs.readFile(path.join(destGallery, 'cat.jpg'))).equals(fakeImage('local cat', 3000))).toBe(true);
    expect((await fs.readFile(path.join(destGallery, 'mine.png'))).equals(fakeImage('mine'))).toBe(true);
    expect(await listDir(destGallery)).toEqual([...Object.keys(IMAGES), 'mine.png'].sort()); // 沒有暫存檔留下

    const o = await extractBackupGallery(targetPath, destGallery, { overwrite: true });
    expect(o).toMatchObject({ written: 1, skippedSame: 4, conflicts: [] });
    expect((await fs.readFile(path.join(destGallery, 'cat.jpg'))).equals(IMAGES['cat.jpg'])).toBe(true);
  });

  it('解圖庫取消：aborted，暫存檔不留，已解的留著', async () => {
    await writeImages(srcGallery, { 'a.png': fakeImage('a', 2 * 1024 * 1024), 'b.png': fakeImage('b', 2 * 1024 * 1024) });
    const targetPath = path.join(root, 'g.zip');
    await exportBackupZip({ data: sampleData(), galleryDir: srcGallery, targetPath });
    const ac = new AbortController();
    const r = await extractBackupGallery(targetPath, destGallery, { signal: ac.signal, onProgress: (p) => { if (p.bytesDone > 3 * 1024 * 1024) ac.abort(); } });
    expect(r.aborted).toBe(true);
    expect(await listDir(destGallery)).toEqual(['a.png']);
  });

  it('大檔：40 MB 的圖片匯出再解回來，SHA-256 相同', async () => {
    const big = fakeImage('big', 40 * 1024 * 1024);
    await writeImages(srcGallery, { 'big.png': big });
    const targetPath = path.join(root, 'big.zip');
    const r = await exportBackupZip({ data: sampleData(['big.png']), galleryDir: srcGallery, targetPath });
    expect(r.manifest.gallery).toEqual([{ name: 'big.png', bytes: big.length, sha256: sha256Hex(big) }]);
    expect((await readBackupZip(targetPath)).totalBytes).toBe(big.length);
    expect(await extractBackupGallery(targetPath, destGallery)).toMatchObject({ written: 1, failed: 0 });
    expect(sha256Hex(await fs.readFile(path.join(destGallery, 'big.png')))).toBe(sha256Hex(big));
  }, 60_000);
});

describe('沒有 manifest 的舊資料夾備份', () => {
  const dataJson = backupDataJson(sampleData(['a.png', '貓.png']));
  const imgs = { 'a.png': fakeImage('a'), '貓.png': fakeImage('cat') };

  it('Windows「傳送到壓縮資料夾」：外面多一層資料夾、資料描述、DEFLATE', async () => {
    const zipPath = await writeZipFile(windowsFolderZip('LifeSync_Backup_20261125_093000', dataJson, imgs));
    const read = await readBackupZip(zipPath);
    expect(read).toMatchObject({ manifest: null, root: 'LifeSync_Backup_20261125_093000/', dataJson, imageCount: 2, problems: { ignoredEntries: 0, badImages: 0 } });
    expect(await extractBackupGallery(zipPath, destGallery)).toMatchObject({ written: 2, failed: 0, ignored: 0 });
    expect((await fs.readFile(path.join(destGallery, '貓.png'))).equals(imgs['貓.png'])).toBe(true);
  });

  it('Windows PowerShell 5.1 的 Compress-Archive：項目名稱用反斜線（f\\gallery\\x.png）也讀得進來', async () => {
    const folder = 'LifeSync_Backup_20261125_093000';
    const zipPath = await writeZipFile(buildZip([
      { name: `${folder}\\`, flags: 0x0800 },
      { name: `${folder}\\gallery\\`, flags: 0x0800 },
      { name: `${folder}\\gallery\\a.png`, data: imgs['a.png'], method: 8 },
      { name: `${folder}\\gallery\\貓.png`, data: imgs['貓.png'], method: 8 },
      { name: `${folder}\\lifesync-data.json`, data: Buffer.from(dataJson), method: 8 },
    ]));
    const read = await readBackupZip(zipPath);
    expect(read).toMatchObject({ manifest: null, root: `${folder}/`, dataJson, imageCount: 2, problems: { ignoredEntries: 0, badImages: 0 } });
    expect(await extractBackupGallery(zipPath, destGallery)).toMatchObject({ written: 2, failed: 0, ignored: 0 });
    expect((await fs.readFile(path.join(destGallery, '貓.png'))).equals(imgs['貓.png'])).toBe(true);
    expect(await listDir(destGallery)).toEqual(['a.png', '貓.png']);
  });

  it('反斜線換成 / 之後才檢查：..\\x、\\abs、C:\\x、空的段都還是被擋下；反斜線和 / 寫同一個名稱算重複', async () => {
    const evil = fakeImage('evil');
    const zipPath = await writeZipFile(buildZip([
      { name: 'lifesync-data.json', data: Buffer.from(dataJson) },
      { name: '..\\evil1.png', data: evil },
      { name: 'gallery\\..\\evil2.png', data: evil },
      { name: '\\evil3.png', data: evil },
      { name: 'C:\\evil4.png', data: evil },
      { name: 'gallery\\\\evil5.png', data: evil },
      { name: 'gallery\\sub\\evil6.png', data: evil },
      { name: 'gallery\\ok.png', data: fakeImage('ok') },
    ]));
    const read = await readBackupZip(zipPath);
    expect(read.images.map((i) => i.name)).toEqual(['ok.png']);
    expect(read.problems.ignoredEntries).toBe(6);
    expect(await extractBackupGallery(zipPath, destGallery)).toMatchObject({ written: 1, ignored: 6, failed: 0 });
    expect(await listDir(destGallery)).toEqual(['ok.png']);
    expect(await listDir(root)).toEqual(['dest', 'made.zip']);
    const dup = await writeZipFile(buildZip([
      { name: 'lifesync-data.json', data: Buffer.from(dataJson) },
      { name: 'gallery/a.png', data: imgs['a.png'] },
      { name: 'gallery\\a.png', data: imgs['a.png'] },
    ]), 'dup.zip');
    await expect(readBackupZip(dup)).rejects.toMatchObject({ code: 'CORRUPT' });
  });

  it('直接壓資料夾裡面的東西（資料在最上層）；本機同名：內容相同略過、不同算衝突', async () => {
    const zipPath = await writeZipFile(buildZip([
      { name: 'lifesync-data.json', data: Buffer.from(dataJson), method: 8 },
      { name: 'gallery/a.png', data: imgs['a.png'], method: 8 },
      { name: 'gallery/貓.png', data: imgs['貓.png'] },
      { name: 'Thumbs.db', data: Buffer.from('x') },
    ]));
    expect((await readBackupZip(zipPath)).problems).toEqual({ ignoredEntries: 1, badImages: 0 });
    await writeImages(destGallery, { 'a.png': imgs['a.png'], '貓.png': fakeImage('other cat') });
    expect(await extractBackupGallery(zipPath, destGallery)).toMatchObject({ written: 0, skippedSame: 1, conflicts: ['貓.png'], ignored: 1 });
    expect(await listDir(destGallery)).toEqual(['a.png', '貓.png']);
  });

  it('好幾份資料：NOT_BACKUP（AMBIGUOUS）；不是 LifeSync 的 JSON：NOT_BACKUP', async () => {
    const two = await writeZipFile(buildZip([{ name: 'a/lifesync-data.json', data: Buffer.from(dataJson) }, { name: 'b/lifesync-data.json', data: Buffer.from(dataJson) }]));
    await expectBackupError(readBackupZip(two), 'NOT_BACKUP', 'AMBIGUOUS');
    const other = await writeZipFile(buildZip([{ name: 'lifesync-data.json', data: Buffer.from('{"hello":1}') }]), 'o.zip');
    await expectBackupError(readBackupZip(other), 'NOT_BACKUP', 'NOT_LIFESYNC_DATA');
    const notJson = await writeZipFile(buildZip([{ name: 'lifesync-data.json', data: Buffer.from('{oops') }]), 'n.zip');
    await expectBackupError(readBackupZip(notJson), 'NOT_BACKUP', 'DATA_NOT_JSON');
    const none = await writeZipFile(buildZip([{ name: 'readme.txt', data: Buffer.from('hi') }]), 'r.zip');
    await expectBackupError(readBackupZip(none), 'NOT_BACKUP', 'NOT_BACKUP');
    const notZip = await writeZipFile(Buffer.from('just some text, definitely not a zip file'), 't.zip');
    await expectBackupError(readBackupZip(notZip), 'NOT_BACKUP', 'NOT_ZIP');
  });
});

describe('惡意或壞掉的 zip', () => {
  const dataJson = backupDataJson(sampleData());

  it('路徑跳脫：../、gallery/../../、絕對路徑、反斜線、磁碟機都略過，不會寫到圖庫外面', async () => {
    const evil = fakeImage('evil');
    const zipPath = await writeZipFile(buildZip([
      { name: 'lifesync-data.json', data: Buffer.from(dataJson) },
      { name: '../evil.png', data: evil },
      { name: 'gallery/../../evil2.png', data: evil },
      { name: 'gallery/../evil3.png', data: evil },
      { name: '/evil4.png', data: evil },
      { name: 'gallery\\..\\..\\evil5.png', data: evil },
      { name: 'C:/evil6.png', data: evil },
      { name: 'gallery/sub/evil7.png', data: evil },
      { name: 'gallery/CON.png', data: evil },
      { name: 'gallery/ok.png', data: fakeImage('ok') },
    ]));
    const read = await readBackupZip(zipPath);
    expect(read.images.map((i) => i.name)).toEqual(['ok.png']);
    expect(read.problems.ignoredEntries).toBe(8);
    const r = await extractBackupGallery(zipPath, destGallery);
    expect(r).toMatchObject({ written: 1, ignored: 8, failed: 0 });
    expect(await listDir(destGallery)).toEqual(['ok.png']);
    expect(await listDir(path.dirname(destGallery))).toEqual(['gallery']);
    expect(await listDir(root)).toEqual(['dest', 'made.zip']);
  });

  it('zip 炸彈：圖片宣稱很小、實際解很大 → 那張失敗、不留檔；資料宣稱超過 64 MB → TOO_LARGE', async () => {
    const zipPath = await writeZipFile(buildZip([
      { name: 'lifesync-data.json', data: Buffer.from(dataJson) },
      { name: 'gallery/bomb.png', data: Buffer.alloc(30 * 1024 * 1024), method: 8, size: 1000, crc32: 0 },
      { name: 'gallery/ok.png', data: fakeImage('ok') },
    ]));
    const r = await extractBackupGallery(zipPath, destGallery);
    expect(r).toMatchObject({ written: 1, failed: 1 });
    expect(r.errors[0].name).toBe('bomb.png');
    expect(await listDir(destGallery)).toEqual(['ok.png']);

    const bigData = await writeZipFile(buildZip([{ name: 'lifesync-data.json', data: Buffer.from(dataJson), method: 8, size: MAX_DATA_BYTES + 1 }]), 'big.zip');
    await expectBackupError(readBackupZip(bigData), 'TOO_LARGE', 'DATA_TOO_LARGE');
  });

  it('被截斷：CORRUPT（TRUNCATED），什麼都不改', async () => {
    const { buf } = await exportSample();
    const cut = await writeZipFile(buf.subarray(0, buf.length - 100));
    await expectBackupError(readBackupZip(cut), 'CORRUPT', 'TRUNCATED');
    await expectBackupError(extractBackupGallery(cut, destGallery), 'CORRUPT', 'TRUNCATED');
    expect(await listDir(destGallery)).toEqual([]);
  });

  it('圖片內容被改一個位元組：那張失敗（CRC），其他照解', async () => {
    const { buf } = await exportSample();
    const cat = parseZipRaw(buf).entries.find((e) => e.name === 'gallery/cat.jpg')!;
    const edited = Buffer.from(buf);
    edited[cat.localOffset + 30 + Buffer.byteLength(cat.name) + 10] ^= 0xff;
    const zipPath = await writeZipFile(edited);
    await readBackupZip(zipPath); // 讀資料時還看不出來（圖片解的時候才核對）
    const r = await extractBackupGallery(zipPath, destGallery);
    expect(r).toMatchObject({ written: 4, failed: 1 });
    expect(r.errors[0].name).toBe('cat.jpg');
    expect(await listDir(destGallery)).toEqual(Object.keys(IMAGES).filter((n) => n !== 'cat.jpg').sort());
  });

  it('重新壓過、CRC 對但 SHA-256 和 manifest 不符：那張失敗', async () => {
    const { buf } = await exportSample();
    const entries = parseZipRaw(buf).entries.map((e): RawEntry => ({ name: e.name, data: e.name === 'gallery/cat.jpg' ? fakeImage('swapped', 3000) : e.data, method: e.method }));
    const r = await extractBackupGallery(await writeZipFile(buildZip(entries)), destGallery);
    expect(r).toMatchObject({ written: 4, failed: 1 });
    expect(r.errors[0].reason).toContain('SHA-256');
  });

  it('資料被改：CRC 不符 → CORRUPT；重新壓過（CRC 對、SHA-256 不對）→ CORRUPT（DATA_MISMATCH）', async () => {
    const { buf } = await exportSample();
    const raw = parseZipRaw(buf).entries;
    const swap = (data: Buffer, crc32?: number) => buildZip(raw.map((e): RawEntry => (e.name === 'lifesync-data.json' ? { name: e.name, data, method: 8, crc32 } : { name: e.name, data: e.data, method: e.method })));
    const original = raw[1].data;
    const sameLength = Buffer.from(original.toString('utf8').replace('寫日記', '寫週記'));
    expect(sameLength.length).toBe(original.length);
    await expectBackupError(readBackupZip(await writeZipFile(swap(sameLength), 'a.zip')), 'CORRUPT', 'DATA_MISMATCH');
    await expectBackupError(readBackupZip(await writeZipFile(swap(sameLength, 12345), 'b.zip')), 'CORRUPT', 'CRC_MISMATCH');
    await expectBackupError(readBackupZip(await writeZipFile(swap(Buffer.concat([original, Buffer.from(' ')])), 'c.zip')), 'CORRUPT', 'DATA_MISMATCH');
  });

  it('manifest 版本比 1 新：TOO_NEW；format 不對：NOT_BACKUP；欄位壞了：CORRUPT；有 manifest 沒資料：CORRUPT', async () => {
    const { buf, manifest } = await exportSample();
    const raw = parseZipRaw(buf).entries;
    const withManifest = (m: unknown, dropData = false) =>
      buildZip(raw.filter((e) => !(dropData && e.name === 'lifesync-data.json')).map((e): RawEntry => ({ name: e.name, data: e.name === 'manifest.json' ? Buffer.from(JSON.stringify(m)) : e.data, method: e.method })));
    await expectBackupError(readBackupZip(await writeZipFile(withManifest({ ...manifest, version: 2 }), 'v2.zip')), 'TOO_NEW', 'TOO_NEW');
    await expectBackupError(extractBackupGallery(await writeZipFile(withManifest({ ...manifest, version: 2 }), 'v2b.zip'), destGallery), 'TOO_NEW');
    await expectBackupError(readBackupZip(await writeZipFile(withManifest({ ...manifest, format: 'other' }), 'f.zip')), 'NOT_BACKUP', 'NOT_BACKUP');
    await expectBackupError(readBackupZip(await writeZipFile(withManifest({ ...manifest, data: { bytes: 1 } }), 'b.zip')), 'CORRUPT', 'BAD_MANIFEST');
    await expectBackupError(readBackupZip(await writeZipFile(withManifest(manifest, true), 'n.zip')), 'CORRUPT', 'NO_DATA');
    expect(await listDir(destGallery)).toEqual([]);
  });

  it('manifest 列了但 zip 裡沒有、zip 裡有但 manifest 沒列', async () => {
    const { buf } = await exportSample();
    const raw = parseZipRaw(buf).entries;
    const entries = raw.filter((e) => e.name !== 'gallery/cat.jpg').map((e): RawEntry => ({ name: e.name, data: e.data, method: e.method }));
    entries.push({ name: 'gallery/extra.png', data: fakeImage('extra') });
    const zipPath = await writeZipFile(buildZip(entries));
    expect((await readBackupZip(zipPath)).problems).toEqual({ ignoredEntries: 1, badImages: 1 });
    const r = await extractBackupGallery(zipPath, destGallery);
    expect(r).toMatchObject({ written: 4, failed: 1, ignored: 1 });
    expect(await listDir(destGallery)).not.toContain('extra.png');
  });

  it('檔名不是 UTF-8：NOT_UTF8；加密：CORRUPT（ENCRYPTED）；zip64：TOO_LARGE', async () => {
    const big5Folder = Buffer.concat([Buffer.from([0xb3, 0xc6, 0xa5, 0xf7]), Buffer.from('/lifesync-data.json')]); // 「備份」的 Big5
    await expectBackupError(readBackupZip(await writeZipFile(buildZip([{ name: big5Folder, flags: 0, data: Buffer.from(dataJson) }]), 'big5.zip')), 'NOT_UTF8', 'BAD_NAME_ENCODING');
    await expectBackupError(readBackupZip(await writeZipFile(buildZip([{ name: 'lifesync-data.json', flags: 0x0801, data: Buffer.from(dataJson) }]), 'enc.zip')), 'CORRUPT', 'ENCRYPTED');
    await expectBackupError(readBackupZip(await writeZipFile(buildZip([{ name: 'lifesync-data.json', data: Buffer.from(dataJson) }], { zip64Locator: true }), 'z64.zip')), 'TOO_LARGE', 'ZIP64');
  });
});
