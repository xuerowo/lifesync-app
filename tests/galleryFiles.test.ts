import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsPromises from 'fs/promises';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import {
  toSafeLocalName, resolveInsideDir, pushError, MAX_ERROR_DETAILS,
  resolveImageReadPath, hasImageExtension, IMAGE_EXTENSIONS, copyImageIntoGallery, sha256File,
  resolveDevServerImagePath, collectReferencedImageLocations, copyImageIntoGalleryByContent, placeFileExclusive,
} from '../electron/galleryFiles.ts';
import { contentHashName } from '../src/shared/galleryNames.ts';
import type { GalleryError } from '../src/types/electronApi.ts';

describe('toSafeLocalName', () => {
  it('正常名稱只去掉結尾的 .e2ee', () => {
    expect(toSafeLocalName('photo.png.e2ee')).toBe('photo.png');
    expect(toSafeLocalName('我的 圖片 (1).jpg.e2ee')).toBe('我的 圖片 (1).jpg');
  });

  it('只去掉「結尾」的 .e2ee，不是第一個出現的', () => {
    expect(toSafeLocalName('a.e2ee.e2ee')).toBe('a.e2ee');
    expect(toSafeLocalName('x.e2ee.png.e2ee')).toBe('x.e2ee.png');
  });

  it('沒有 .e2ee 結尾時原樣回傳', () => {
    expect(toSafeLocalName('plain.png')).toBe('plain.png');
  });

  it('名稱中間有連續的點仍視為正常檔名', () => {
    expect(toSafeLocalName('wow...png.e2ee')).toBe('wow...png');
  });

  it('拒絕含路徑分隔符號的名稱（含 %5C 解碼後的反斜線）', () => {
    expect(toSafeLocalName('..\\..\\evil.png.e2ee')).toBeNull();
    expect(toSafeLocalName('..%5Cevil.png.e2ee'.replace('%5C', '\\'))).toBeNull();
    expect(toSafeLocalName(decodeURIComponent('..%5C..%5Cstartup.bat.e2ee'))).toBeNull();
    expect(toSafeLocalName('../evil.png.e2ee')).toBeNull();
    expect(toSafeLocalName('sub/evil.png.e2ee')).toBeNull();
    expect(toSafeLocalName('C:\\Windows\\evil.png.e2ee')).toBeNull();
  });

  it('拒絕空字串、. 與 ..', () => {
    expect(toSafeLocalName('')).toBeNull();
    expect(toSafeLocalName('.e2ee')).toBeNull();
    expect(toSafeLocalName('..e2ee')).toBeNull(); // 去掉 .e2ee 後變成 '.'
    expect(toSafeLocalName('...e2ee')).toBeNull(); // 去掉 .e2ee 後變成 '..'
    expect(toSafeLocalName('.')).toBeNull();
    expect(toSafeLocalName('..')).toBeNull();
  });

  it('拒絕 Windows 保留字元與控制字元', () => {
    for (const ch of ['<', '>', ':', '"', '|', '?', '*']) {
      expect(toSafeLocalName(`a${ch}b.png.e2ee`)).toBeNull();
    }
    expect(toSafeLocalName('C:evil.png.e2ee')).toBeNull();
    expect(toSafeLocalName('a\u0000b.png.e2ee')).toBeNull();
    expect(toSafeLocalName('a\nb.png.e2ee')).toBeNull();
    expect(toSafeLocalName('a\u001fb.png.e2ee')).toBeNull();
  });

  it('拒絕 Windows 保留裝置名稱與下載暫存檔名稱', () => {
    expect(toSafeLocalName('CON.e2ee')).toBeNull();
    expect(toSafeLocalName('nul.png.e2ee')).toBeNull();
    expect(toSafeLocalName('com1.jpg.e2ee')).toBeNull();
    expect(toSafeLocalName('a.png.download.tmp.e2ee')).toBeNull();
    // 只是開頭相同的正常名稱不受影響
    expect(toSafeLocalName('console.png.e2ee')).toBe('console.png');
  });

  it('非字串回傳 null', () => {
    expect(toSafeLocalName(undefined)).toBeNull();
    expect(toSafeLocalName(null)).toBeNull();
    expect(toSafeLocalName(123)).toBeNull();
  });
});

describe('resolveInsideDir', () => {
  const dir = path.resolve('some', 'gallery');

  it('正常檔名得到資料夾正下方的路徑', () => {
    expect(resolveInsideDir(dir, 'a.png')).toBe(path.join(dir, 'a.png'));
  });

  it('會跳出資料夾或落在子資料夾的名稱回傳 null', () => {
    expect(resolveInsideDir(dir, '../a.png')).toBeNull();
    expect(resolveInsideDir(dir, 'sub/a.png')).toBeNull();
    expect(resolveInsideDir(dir, '..')).toBeNull();
    expect(resolveInsideDir(dir, '.')).toBeNull();
    expect(resolveInsideDir(dir, path.resolve('elsewhere', 'a.png'))).toBeNull();
  });
});

describe('pushError', () => {
  it(`最多只保留 ${MAX_ERROR_DETAILS} 筆`, () => {
    const errors: GalleryError[] = [];
    for (let i = 0; i < 30; i++) pushError(errors, `f${i}`, 'x');
    expect(errors).toHaveLength(MAX_ERROR_DETAILS);
    expect(errors[0]).toEqual({ name: 'f0', reason: 'x' });
  });
});

describe('resolveDevServerImagePath：開發伺服器只讀資料資料夾與卡池用到的圖片', () => {
  const dataDir = path.resolve('some', 'data');
  const poolDir = path.resolve('pictures', '卡池A');
  const goneDir = path.resolve('pictures', '已刪除的卡池');
  const data = {
    rewardFolderPath: path.resolve('pictures', '正在輸入的資料夾'),
    lotteryPrizes: {
      R: [
        { id: 'p1', type: 'image-pool', folderPath: poolDir, content: [path.join(poolDir, 'a.png')] },
        { id: 't1', type: 'text', content: path.resolve('elsewhere', 'not-an-image-prize.png') },
      ],
      SR: [{ id: 'p2', type: 'image-pool', folderPath: 'relative-folder', content: ['gallery/b.png'] }],
    },
    rewardHistory: [
      { id: 'h1', prize: { type: 'image', content: path.join(goneDir, 'old.png') } },
      { id: 'h2', prize: { type: 'text', content: path.resolve('elsewhere', 'text.png') } },
    ],
  };

  it('資料資料夾（含圖庫）裡的圖片：相對、絕對路徑都可以，沒有資料時也可以', () => {
    expect(resolveDevServerImagePath(dataDir, 'gallery/a.png', null)).toBe(path.join(dataDir, 'gallery', 'a.png'));
    expect(resolveDevServerImagePath(dataDir, path.join(dataDir, 'gallery', 'a.png'), null)).toBe(path.join(dataDir, 'gallery', 'a.png'));
  });

  it('卡池資料夾、圖庫同步區填的資料夾裡的圖片可以讀', () => {
    expect(resolveDevServerImagePath(dataDir, path.join(poolDir, 'a.png'), data)).toBe(path.join(poolDir, 'a.png'));
    expect(resolveDevServerImagePath(dataDir, path.join(poolDir, 'sub', 'c.jpg'), data)).not.toBeNull();
    expect(resolveDevServerImagePath(dataDir, path.join(data.rewardFolderPath, 'x.webp'), data)).not.toBeNull();
  });

  it('抽獎紀錄裡的圖片（卡池已刪除）只允許那一張，同資料夾的其他圖片不行', () => {
    expect(resolveDevServerImagePath(dataDir, path.join(goneDir, 'old.png'), data)).toBe(path.join(goneDir, 'old.png'));
    expect(resolveDevServerImagePath(dataDir, path.join(goneDir, 'other.png'), data)).toBeNull();
  });

  it('其他位置的圖片一律拒絕（包括文字獎品、文字紀錄剛好像路徑的內容）', () => {
    expect(resolveDevServerImagePath(dataDir, path.resolve('Users', 'me', 'Desktop', 'secret.png'), data)).toBeNull();
    expect(resolveDevServerImagePath(dataDir, path.resolve('elsewhere', 'not-an-image-prize.png'), data)).toBeNull();
    expect(resolveDevServerImagePath(dataDir, path.resolve('elsewhere', 'text.png'), data)).toBeNull();
    expect(resolveDevServerImagePath(dataDir, path.join(poolDir, 'a.png'), null)).toBeNull();
    // 卡池資料夾本身的上一層、名字很像的資料夾都不算在裡面
    expect(resolveDevServerImagePath(dataDir, path.resolve('pictures', 'x.png'), data)).toBeNull();
    expect(resolveDevServerImagePath(dataDir, path.resolve('pictures', '卡池A2', 'x.png'), data)).toBeNull();
    expect(resolveDevServerImagePath(dataDir, `${poolDir}${path.sep}..${path.sep}x.png`, data)).toBeNull();
  });

  it('仍然只讀圖片副檔名，相對路徑仍不能跳出資料資料夾', () => {
    expect(resolveDevServerImagePath(dataDir, path.join(poolDir, 'notes.txt'), data)).toBeNull();
    expect(resolveDevServerImagePath(dataDir, '../a.png', data)).toBeNull();
  });

  it.runIf(process.platform === 'win32')('Windows 上路徑不分大小寫', () => {
    expect(resolveDevServerImagePath(dataDir, path.join(poolDir.toUpperCase(), 'A.PNG'), data)).not.toBeNull();
    expect(resolveDevServerImagePath(dataDir, path.join(goneDir, 'OLD.png'), data)).not.toBeNull();
  });

  it('collectReferencedImageLocations 只收絕對路徑，資料格式不對時回傳空清單', () => {
    const { dirs, files } = collectReferencedImageLocations(data);
    expect(dirs).toEqual([data.rewardFolderPath, poolDir]);
    expect(files).toEqual([path.join(poolDir, 'a.png'), path.join(goneDir, 'old.png')]);
    expect(collectReferencedImageLocations(null)).toEqual({ dirs: [], files: [] });
    expect(collectReferencedImageLocations({ lotteryPrizes: { R: 'x' }, rewardHistory: 'y' })).toEqual({ dirs: [], files: [] });
  });
});

describe('resolveImageReadPath', () => {
  const dataDir = path.resolve('some', 'data');

  it('圖庫的相對路徑以資料資料夾為基準', () => {
    expect(resolveImageReadPath(dataDir, path.join('gallery', 'a.png'))).toBe(path.join(dataDir, 'gallery', 'a.png'));
    expect(resolveImageReadPath(dataDir, 'gallery/b.JPG')).toBe(path.join(dataDir, 'gallery', 'b.JPG'));
    expect(resolveImageReadPath(dataDir, 'c.webp')).toBe(path.join(dataDir, 'c.webp'));
  });

  it('相對路徑不能跳出資料資料夾', () => {
    expect(resolveImageReadPath(dataDir, '../a.png')).toBeNull();
    expect(resolveImageReadPath(dataDir, 'gallery/../../a.png')).toBeNull();
    expect(resolveImageReadPath(dataDir, '..\\..\\Windows\\a.png')).toBeNull();
  });

  it('資料夾內以「..」開頭的檔名仍可讀', () => {
    expect(resolveImageReadPath(dataDir, '..a.png')).toBe(path.join(dataDir, '..a.png'));
  });

  it('絕對路徑只要是圖片檔就允許（舊卡池直接指向原始資料夾）', () => {
    const abs = path.resolve('pictures', '原圖', 'x.jpeg');
    expect(resolveImageReadPath(dataDir, abs)).toBe(abs);
    for (const ext of IMAGE_EXTENSIONS) {
      expect(resolveImageReadPath(dataDir, path.resolve('p', `x${ext.toUpperCase()}`))).not.toBeNull();
    }
  });

  it('不是圖片副檔名一律拒絕', () => {
    expect(resolveImageReadPath(dataDir, 'lifesync-data.json')).toBeNull();
    expect(resolveImageReadPath(dataDir, path.join(dataDir, 'lifesync-data.json'))).toBeNull();
    expect(resolveImageReadPath(dataDir, path.resolve('Windows', 'win.ini'))).toBeNull();
    expect(resolveImageReadPath(dataDir, path.resolve('p', 'a.png.exe'))).toBeNull();
    expect(resolveImageReadPath(dataDir, path.resolve('p', 'png'))).toBeNull();
  });

  it('空值、非字串與含 NUL 字元的路徑拒絕', () => {
    expect(resolveImageReadPath(dataDir, '')).toBeNull();
    expect(resolveImageReadPath(dataDir, undefined)).toBeNull();
    expect(resolveImageReadPath(dataDir, 42)).toBeNull();
    expect(resolveImageReadPath(dataDir, 'a\u0000.png')).toBeNull();
  });

  it.runIf(process.platform === 'win32')('Windows 的「磁碟機相對路徑」（C:a.png）不會落到資料資料夾外', () => {
    const other = dataDir.startsWith('C:') ? 'Z:a.png' : 'C:a.png';
    expect(resolveImageReadPath(dataDir, other)).toBeNull();
  });
});

describe('hasImageExtension', () => {
  it('不分大小寫判斷圖片副檔名', () => {
    expect(hasImageExtension('a.PNG')).toBe(true);
    expect(hasImageExtension('a.svg')).toBe(true);
    expect(hasImageExtension('a.txt')).toBe(false);
    expect(hasImageExtension('a')).toBe(false);
    expect(hasImageExtension(null)).toBe(false);
  });
});

describe('copyImageIntoGallery', () => {
  let root: string;
  let gallery: string;
  let source: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-gallery-test-'));
    gallery = path.join(root, 'gallery');
    source = path.join(root, 'source');
    fs.mkdirSync(gallery);
    fs.mkdirSync(source);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const write = (dir: string, name: string, content: string | Buffer) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, content);
    return p;
  };
  const hash8 = (content: string | Buffer) => crypto.createHash('sha256').update(content).digest('hex').slice(0, 8);

  it('只複製圖片檔：其他副檔名一律拒絕，圖庫裡不會多出檔案', async () => {
    for (const name of ['evil.exe', 'data.json', 'notes.txt', 'noext', 'photo.png.exe', 'archive.png.zip']) {
      const src = write(source, name, 'X');
      await expect(copyImageIntoGallery(src, gallery)).rejects.toMatchObject({ code: 'NOT_IMAGE' });
    }
    // @ts-expect-error 故意傳壞資料：沒有路徑
    await expect(copyImageIntoGallery(undefined, gallery)).rejects.toMatchObject({ code: 'NOT_IMAGE' });
    expect(fs.readdirSync(gallery)).toEqual([]);
  });

  it('圖片副檔名不分大小寫都可以複製', async () => {
    const src = write(source, 'CAT.JPEG', 'AAA');
    expect((await copyImageIntoGallery(src, gallery)).name).toBe('CAT.JPEG');
  });

  it('圖庫裡沒有同名檔案時直接複製', async () => {
    const src = write(source, 'cat.png', 'AAA');
    const result = await copyImageIntoGallery(src, gallery);
    expect(result).toEqual({ name: 'cat.png', targetPath: path.join(gallery, 'cat.png'), reused: false });
    expect(fs.readFileSync(path.join(gallery, 'cat.png'), 'utf8')).toBe('AAA');
  });

  it('同名且內容相同時直接沿用，不再複製', async () => {
    write(gallery, 'cat.png', 'AAA');
    const before = fs.statSync(path.join(gallery, 'cat.png')).mtimeMs;
    const src = write(source, 'cat.png', 'AAA');
    const result = await copyImageIntoGallery(src, gallery);
    expect(result.name).toBe('cat.png');
    expect(result.reused).toBe(true);
    expect(fs.readdirSync(gallery)).toEqual(['cat.png']);
    expect(fs.statSync(path.join(gallery, 'cat.png')).mtimeMs).toBe(before);
  });

  it('同名、大小相同但內容不同時改名，原檔不被蓋掉', async () => {
    write(gallery, 'cat.png', 'AAA');
    const src = write(source, 'cat.png', 'BBB');
    const result = await copyImageIntoGallery(src, gallery);
    const expected = `cat-${hash8('BBB')}.png`;
    expect(result).toEqual({ name: expected, targetPath: path.join(gallery, expected), reused: false });
    expect(fs.readFileSync(path.join(gallery, 'cat.png'), 'utf8')).toBe('AAA');
    expect(fs.readFileSync(path.join(gallery, expected), 'utf8')).toBe('BBB');
  });

  it('同名但大小不同時改名', async () => {
    write(gallery, 'cat.png', 'AAA');
    const src = write(source, 'cat.png', 'BBBBBB');
    const result = await copyImageIntoGallery(src, gallery);
    expect(result.name).toBe(`cat-${hash8('BBBBBB')}.png`);
    expect(fs.readFileSync(path.join(gallery, 'cat.png'), 'utf8')).toBe('AAA');
  });

  it('改名後的名稱已存在且內容相同時沿用（同一張圖再加入一次）', async () => {
    write(gallery, 'cat.png', 'AAA');
    const src = write(source, 'cat.png', 'BBB');
    const first = await copyImageIntoGallery(src, gallery);
    const second = await copyImageIntoGallery(src, gallery);
    expect(second).toEqual({ ...first, reused: true });
    expect(fs.readdirSync(gallery).sort()).toEqual(['cat.png', first.name].sort());
  });

  it('改名後的名稱也被不同內容占用時，再加上序號', async () => {
    write(gallery, 'cat.png', 'AAA');
    write(gallery, `cat-${hash8('BBB')}.png`, 'CCC');
    const src = write(source, 'cat.png', 'BBB');
    const result = await copyImageIntoGallery(src, gallery);
    expect(result.name).toBe(`cat-${hash8('BBB')}-2.png`);
    expect(fs.readFileSync(path.join(gallery, result.name), 'utf8')).toBe('BBB');
    expect(fs.readFileSync(path.join(gallery, `cat-${hash8('BBB')}.png`), 'utf8')).toBe('CCC');
  });

  it('來源就是圖庫裡的那個檔案時直接沿用', async () => {
    const inGallery = write(gallery, 'cat.png', 'AAA');
    const result = await copyImageIntoGallery(inGallery, gallery);
    expect(result).toEqual({ name: 'cat.png', targetPath: inGallery, reused: true });
    expect(fs.readFileSync(inGallery, 'utf8')).toBe('AAA');
  });

  it('沒有副檔名或含多個點的檔名也能正確改名', async () => {
    write(gallery, 'photo.final.jpg', 'AAA');
    const src = write(source, 'photo.final.jpg', 'BBB');
    expect((await copyImageIntoGallery(src, gallery)).name).toBe(`photo.final-${hash8('BBB')}.jpg`);
  });

  it('來源不存在時丟出錯誤', async () => {
    await expect(copyImageIntoGallery(path.join(source, 'none.png'), gallery)).rejects.toThrow();
    expect(fs.readdirSync(gallery)).toEqual([]);
  });
});

describe('copyImageIntoGalleryByContent（新同步打開時用內容雜湊命名，D4、D14）', () => {
  let root: string;
  let gallery: string;
  let source: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-gallery-hash-test-'));
    gallery = path.join(root, 'gallery');
    source = path.join(root, 'source');
    fs.mkdirSync(gallery);
    fs.mkdirSync(source);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const write = (dir: string, name: string, content: string | Buffer) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, content);
    return p;
  };
  const sha = (content: string | Buffer) => crypto.createHash('sha256').update(content).digest('hex');

  it('檔名是 <原檔名>-<SHA-256 前 16 碼><小寫副檔名>，內容和原圖一樣，不留暫存檔', async () => {
    const content = crypto.randomBytes(70_000);
    const src = write(source, 'IMG_20261125.JPG', content);
    const result = await copyImageIntoGalleryByContent(src, gallery);
    const expected = `IMG_20261125-${sha(content).slice(0, 16)}.jpg`;
    expect(result).toEqual({ name: expected, targetPath: path.join(gallery, expected), reused: false });
    expect(result.name).toBe(contentHashName('IMG_20261125', sha(content), '.JPG'));
    expect(Buffer.compare(fs.readFileSync(result.targetPath), content)).toBe(0);
    expect(fs.readdirSync(gallery)).toEqual([expected]);
  });

  it('原檔名照 D4 整理（特殊字元換底線、去掉前後的點和空白、空的用 image）', async () => {
    expect((await copyImageIntoGalleryByContent(write(source, ' a#b%c~d .png', 'A'), gallery)).name).toBe(`a_b_c_d-${sha('A').slice(0, 16)}.png`);
    expect((await copyImageIntoGalleryByContent(write(source, '...png', 'B'), gallery)).name).toBe(`image-${sha('B').slice(0, 16)}.png`);
  });

  it('原檔名第一個點之前是 Windows 裝置名稱（con.png.jpg）：加得進圖庫，名稱前面多一個 _（以前會丟「產生的圖庫檔名不安全」）', async () => {
    const result = await copyImageIntoGalleryByContent(write(source, 'con.png.jpg', 'C'), gallery);
    expect(result.name).toBe(`_con.png-${sha('C').slice(0, 16)}.jpg`);
    expect(fs.readdirSync(gallery)).toEqual([result.name]);
  });

  it('同一張圖再加一次：沿用，不再複製', async () => {
    const src = write(source, 'cat.png', 'AAA');
    const first = await copyImageIntoGalleryByContent(src, gallery);
    const before = fs.statSync(first.targetPath).mtimeMs;
    const second = await copyImageIntoGalleryByContent(src, gallery);
    expect(second).toEqual({ ...first, reused: true });
    expect(fs.statSync(first.targetPath).mtimeMs).toBe(before);
    expect(fs.readdirSync(gallery)).toEqual([first.name]);
  });

  it('同名不同內容的兩張圖得到兩個名字，都不被蓋掉', async () => {
    const a = await copyImageIntoGalleryByContent(write(source, 'cat.png', 'AAA'), gallery);
    fs.mkdirSync(path.join(source, 'other'));
    const b = await copyImageIntoGalleryByContent(write(path.join(source, 'other'), 'cat.png', 'BBB'), gallery);
    expect(a.name).not.toBe(b.name);
    expect(fs.readFileSync(a.targetPath, 'utf8')).toBe('AAA');
    expect(fs.readFileSync(b.targetPath, 'utf8')).toBe('BBB');
  });

  it('圖庫裡同名但大小不同（那個檔壞了）：不覆蓋，丟 NAME_CONFLICT', async () => {
    const name = contentHashName('cat', sha('AAA'), '.png');
    write(gallery, name, 'A');
    await expect(copyImageIntoGalleryByContent(write(source, 'cat.png', 'AAA'), gallery)).rejects.toMatchObject({ code: 'NAME_CONFLICT' });
    expect(fs.readFileSync(path.join(gallery, name), 'utf8')).toBe('A');
    expect(fs.readdirSync(gallery)).toEqual([name]);
  });

  it('只收圖片副檔名；來源不存在時丟錯；都不留暫存檔', async () => {
    for (const name of ['evil.exe', 'data.json', 'noext', 'photo.png.exe']) {
      await expect(copyImageIntoGalleryByContent(write(source, name, 'X'), gallery)).rejects.toMatchObject({ code: 'NOT_IMAGE' });
    }
    // @ts-expect-error 故意傳壞資料：沒有路徑
    await expect(copyImageIntoGalleryByContent(undefined, gallery)).rejects.toMatchObject({ code: 'NOT_IMAGE' });
    await expect(copyImageIntoGalleryByContent(path.join(source, 'none.png'), gallery)).rejects.toThrow();
    expect(fs.readdirSync(gallery)).toEqual([]);
  });
});

describe('placeFileExclusive', () => {
  it('正式檔不存在才放，存在時回 false 而且不改它', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-place-test-'));
    try {
      const tmp = path.join(dir, 'a.tmp');
      fs.writeFileSync(tmp, 'new');
      expect(await placeFileExclusive(tmp, path.join(dir, 'a.png'))).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'a.png'), 'utf8')).toBe('new');
      fs.writeFileSync(path.join(dir, 'b.png'), 'old');
      expect(await placeFileExclusive(tmp, path.join(dir, 'b.png'))).toBe(false);
      expect(fs.readFileSync(path.join(dir, 'b.png'), 'utf8')).toBe('old');
      // 暫存檔由呼叫端刪；刪了也不影響已經放好的正式檔
      fs.rmSync(tmp);
      expect(fs.readFileSync(path.join(dir, 'a.png'), 'utf8')).toBe('new');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('磁碟不支援硬連結時改用「已存在就失敗」的複製，照樣不覆蓋', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-place-test-'));
    const link = vi.spyOn(fsPromises, 'link').mockRejectedValue(Object.assign(new Error('no links'), { code: 'EPERM' }));
    try {
      const tmp = path.join(dir, 'a.tmp');
      fs.writeFileSync(tmp, 'new');
      expect(await placeFileExclusive(tmp, path.join(dir, 'a.png'))).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'a.png'), 'utf8')).toBe('new');
      fs.writeFileSync(path.join(dir, 'b.png'), 'old');
      expect(await placeFileExclusive(tmp, path.join(dir, 'b.png'))).toBe(false);
      expect(fs.readFileSync(path.join(dir, 'b.png'), 'utf8')).toBe('old');
      expect(link).toHaveBeenCalledTimes(2);
    } finally {
      link.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sha256File', () => {
  it('與一次讀完計算的結果相同', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-hash-test-'));
    try {
      const content = Buffer.alloc(300 * 1024, 7);
      const p = path.join(dir, 'big.bin');
      fs.writeFileSync(p, content);
      expect(await sha256File(p)).toBe(crypto.createHash('sha256').update(content).digest('hex'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});