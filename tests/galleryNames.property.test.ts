import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import path from 'node:path';
import {
  cleanContentHashStem,
  contentHashName,
  GALLERY_IMAGE_EXTENSIONS,
  galleryCloudName,
  galleryNameFromCloud,
  galleryNameOf,
  galleryRef,
  isSafeGalleryName,
  lastPathSegment,
  matchCloudName,
  MAX_GALLERY_NAME_BYTES,
  parseContentHashName,
  utf8ByteLength,
} from '../src/shared/galleryNames.ts';
import { normalizeSyncDavPath } from '../src/shared/syncDav.ts';
import { galleryFilePath, galleryTempPath } from '../src/sync/cloudLayout.ts';
import { resolveDevServerImagePath, resolveImageReadPath, resolveInsideDir, toSafeLocalName } from '../electron/galleryFiles.ts';

// 圖庫檔名、雲端檔名、讀圖路徑的屬性測試。
// 修過的 bug：同名圖片互相蓋掉、還原時檔名沒整理、開發伺服器能讀資料夾以外的圖片、雲端檔名撞名。

/** 容易出事的字：跳脫字元、各種空白、點、斜線、Windows 禁字、控制字元、組合字、emoji、落單的代理字元 */
const trickyChar = fc.constantFrom(
  '%', '#', '?', '~', ' ', '\u3000', '\u00a0', '\t', '.', '/', '\\', ':', '*', '<', '"', '|',
  '\u0000', '\u001f', '\u007f', '\u0085', '\u0301', '\u2028', '\u2029', 'é', '中', '😀', '\ud800', 'A', 'F', '7', 'E', '2', '0',
);
const trickyStringArb = fc.array(fc.oneof(trickyChar, fc.string({ unit: 'binary', minLength: 1, maxLength: 1 })), { maxLength: 80 }).map((cs) => cs.join(''));
/** Windows 裝置名稱（大小寫隨機、含 ¹²³）加上點、空白、U+2028 和任意的後半段（修過的 bug：'con.png' 產生的新檔名不安全） */
const deviceNameArb = fc
  .tuple(
    fc.constantFrom('con', 'prn', 'aux', 'nul', 'com1', 'com9', 'com¹', 'lpt3', 'lpt²', 'com0'),
    fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
    fc.constantFrom('', ' ', '  ', '.', '_'),
    fc.constantFrom('.', '.', '..', '. '),
    fc.oneof(fc.constantFrom('png', 'v2', '', ' x', 'a'.repeat(45)), trickyStringArb),
  )
  .map(([dev, upper, before, dot, tail]) => Array.from(dev, (c, i) => (upper[i] ? c.toUpperCase() : c)).join('') + before + dot + tail);
const nameArb = fc.oneof(
  trickyStringArb,
  deviceNameArb,
  fc.string({ unit: 'binary', maxLength: 120 }),
  fc.constantFrom('CON', 'con.png', 'COM1.jpg', 'lpt¹', 'a.download.tmp', '中'.repeat(66) + '.p', 'a'.repeat(201)),
);
const safeNameArb = nameArb.filter(isSafeGalleryName);
const hashArb = fc.stringMatching(/^[0-9a-fA-F]{64}$/);
const extArb = fc.constantFrom(...GALLERY_IMAGE_EXTENSIONS, '.JPG', 'png', '.WebP');

describe('雲端檔名（D5）', () => {
  it('安全的圖庫檔名換成雲端檔名再換回來不變；雲端路徑一定過得了新同步的路徑檢查', () => {
    fc.assert(
      fc.property(safeNameArb, (name) => {
        const cloud = galleryCloudName(name);
        expect(galleryNameFromCloud(cloud)).toBe(name);
        const file = galleryFilePath(cloud);
        const temp = galleryTempPath(cloud, '0123456789ab');
        expect(normalizeSyncDavPath(file)).toBe(file);
        expect(normalizeSyncDavPath(temp)).toBe(temp);
      }),
      { numRuns: 500 },
    );
  });

  it('認得的雲端檔名只有一種寫法：換回來再換一次要一模一樣（兩個雲端檔不會對到同一張圖）', () => {
    const cloudArb = fc.array(fc.oneof(trickyChar, fc.constantFrom('~25', '~7E', '~7e', '~20', '~E3~80~80', '~41', '~')), { maxLength: 30 }).map((cs) => cs.join(''));
    fc.assert(
      fc.property(cloudArb, (cloud) => {
        const name = galleryNameFromCloud(cloud);
        if (name !== null) {
          expect(isSafeGalleryName(name)).toBe(true);
          expect(galleryCloudName(name)).toBe(cloud);
        }
      }),
      { numRuns: 1000 },
    );
  });

  it('matchCloudName 只會回傳雲端真的有的檔名；有一模一樣的就用它', () => {
    fc.assert(
      fc.property(safeNameArb, fc.array(safeNameArb, { maxLength: 6 }), fc.boolean(), (name, others, includeExact) => {
        const clouds = others.map(galleryCloudName);
        if (includeExact) clouds.push(galleryCloudName(name));
        const hit = matchCloudName(name, clouds);
        if (hit !== null) expect(clouds).toContain(hit);
        if (includeExact) expect(hit).toBe(galleryCloudName(name));
      }),
    );
  });
});

describe('內容雜湊檔名（D4，修過：兩台各加一張同名、內容不同的圖會互相蓋掉）', () => {
  it('任何原檔名產生的新檔名都安全、認得回來、雲端檔名不用跳脫', () => {
    fc.assert(
      fc.property(nameArb, hashArb, extArb, (stem, hash, ext) => {
        const name = contentHashName(stem, hash, ext);
        expect(isSafeGalleryName(name)).toBe(true);
        expect(utf8ByteLength(name)).toBeLessThanOrEqual(MAX_GALLERY_NAME_BYTES);
        expect(parseContentHashName(name)).toEqual({ stem: cleanContentHashStem(stem), hash16: hash.slice(0, 16).toLowerCase(), ext: ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}` });
        expect(galleryCloudName(name)).toBe(name);
      }),
      { numRuns: 500 },
    );
  });

  it('內容不同（雜湊前 16 碼不同）就一定是不同的檔名', () => {
    fc.assert(
      fc.property(nameArb, hashArb, hashArb, extArb, (stem, h1, h2, ext) => {
        fc.pre(h1.slice(0, 16).toLowerCase() !== h2.slice(0, 16).toLowerCase());
        expect(contentHashName(stem, h1, ext)).not.toBe(contentHashName(stem, h2, ext));
      }),
    );
  });

  it('整理原檔名是冪等的', () => {
    fc.assert(fc.property(nameArb, (stem) => {
      const once = cleanContentHashStem(stem);
      expect(cleanContentHashStem(once)).toBe(once);
    }));
  });
});

describe('資料裡的路徑', () => {
  it('galleryRef 和 galleryNameOf 互為反函式', () => {
    fc.assert(fc.property(safeNameArb, (name) => {
      expect(galleryNameOf(galleryRef(name))).toBe(name);
    }));
  });

  it('lastPathSegment 不含分隔符號，而且是路徑最後一個非空的段', () => {
    fc.assert(fc.property(nameArb, (p) => {
      const seg = lastPathSegment(p);
      expect(/[\\/]/.test(seg)).toBe(false);
      expect(seg).toBe(p.split(/[\\/]/).filter((s) => s !== '').at(-1) ?? '');
    }));
  });

  it('舊的下載檢查（toSafeLocalName）和 isSafeGalleryName 對任何名稱的答案一致（只差 200 位元組上限）', () => {
    fc.assert(fc.property(nameArb, (name) => {
      const old = toSafeLocalName(`${name}.e2ee`) === name;
      expect(isSafeGalleryName(name)).toBe(old && utf8ByteLength(name) <= MAX_GALLERY_NAME_BYTES);
    }), { numRuns: 500 });
  });
});

describe('寫檔、讀圖不能跑出資料夾（修過：開發伺服器能讀任意位置的圖片、還原時檔名沒整理）', () => {
  const dataDir = path.resolve('C:/LifeSyncTest/data');
  const inside = (root: string, target: string) => {
    const r = path.resolve(root) + path.sep;
    return process.platform === 'win32' ? target.toLowerCase().startsWith(r.toLowerCase()) : target.startsWith(r);
  };
  const segment = fc.oneof(nameArb, fc.constantFrom('..', '.', '', 'gallery', 'C:', 'D:', '\\\\server', 'a.png', '..\\..', '../x.png', 'C:x.png'));
  const pathArb = fc.array(segment, { maxLength: 6 }).chain((segs) => fc.constantFrom('/', '\\').map((sep) => segs.join(sep)));
  const imagePathArb = fc.tuple(pathArb, fc.constantFrom('.png', '.JPG', '.svg', '.txt', '')).map(([p, ext]) => p + ext);

  it('toSafeLocalName 放行的名稱，接在資料夾後面一定就在資料夾正下方', () => {
    fc.assert(fc.property(nameArb, (raw) => {
      const name = toSafeLocalName(raw);
      if (name === null) return;
      const target = resolveInsideDir(dataDir, name);
      expect(target).not.toBeNull();
      expect(path.dirname(target as string)).toBe(dataDir);
    }), { numRuns: 500 });
  });

  it('相對路徑的讀圖一定在資料資料夾裡；開發伺服器（沒有資料時）讀的一定在資料資料夾裡', () => {
    fc.assert(fc.property(imagePathArb, (p) => {
      const read = resolveImageReadPath(dataDir, p);
      if (read !== null && !path.isAbsolute(p)) expect(inside(dataDir, read)).toBe(true);
      const dev = resolveDevServerImagePath(dataDir, p, null);
      if (dev !== null) expect(inside(dataDir, dev)).toBe(true);
    }), { numRuns: 1000 });
  });
});
