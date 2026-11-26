// 「清掉沒用到的圖片」的純規則（src/shared/unusedImages.ts）：
// 哪些算「有在用」（大小寫、NFC/NFD、絕對路徑、待領取的抽卡紀錄）、10 分鐘保護、失敗就不刪、雲端路徑、兩邊都有／只在一邊。
import { describe, expect, it } from 'vitest';
import { referencedGalleryNames } from '../src/shared/galleryNames.ts';
import {
  UNUSED_IMAGES_EMPTY_REFS_GALLERY_MIN,
  UNUSED_IMAGES_MAX_REFS,
  UNUSED_IMAGES_MAX_REF_LENGTH,
  UNUSED_IMAGES_RECENT_MS,
  cloudNameToGalleryName,
  estimatedPlainSize,
  imageReferencesOf,
  isNameInUse,
  isRecentlyChanged,
  isUnusedImageCloudTarget,
  parseRefs,
  planRefusalCode,
  protectionKeysOf,
  summarizeUnusedItems,
  unusedImageCloudPath,
} from '../src/shared/unusedImages.ts';

const inUse = (name: string, refs: string[]) => isNameInUse(name, protectionKeysOf(refs));

describe('imageReferencesOf：資料裡每一個圖片路徑', () => {
  const data = {
    lotteryPrizes: {
      N: [{ id: 'a', type: 'text', content: 'gallery\\not-an-image.txt' }, { id: 'b', type: 'image', content: 'gallery\\one.png' }],
      R: [{ id: 'c', type: 'image-pool', content: ['gallery\\p1.jpg', 'D:\\old\\folder\\p2.jpg', 42], folderPath: 'D:\\old' }],
      SR: 'broken',
      SSR: [null, 5, { type: 'image', content: 7 }],
    },
    rewardHistory: [
      { id: 'h1', prize: { type: 'image', content: 'gallery\\claimed.png' }, claimed: true },
      { id: 'h2', prize: { type: 'image', content: 'gallery\\pending.png' }, claimed: false },
      { id: 'h3', prize: { type: 'text', content: 'gallery\\text-prize.png' }, claimed: true },
      null,
    ],
  };

  it('卡池的單張和圖庫、抽卡紀錄（含待領取）都收；文字獎品和壞掉的資料不收', () => {
    const refs = imageReferencesOf(data);
    expect(refs).toEqual(expect.arrayContaining(['gallery\\one.png', 'gallery\\p1.jpg', 'D:\\old\\folder\\p2.jpg', 'gallery\\claimed.png', 'gallery\\pending.png']));
    expect(refs).not.toContain('gallery\\not-an-image.txt');
    expect(refs).not.toContain('gallery\\text-prize.png');
    expect(new Set(refs).size).toBe(refs.length);
  });

  it('referencedGalleryNames 認得的一定都在（兩邊對照）', () => {
    const refs = imageReferencesOf(data);
    for (const name of referencedGalleryNames(data)) expect(refs).toContain(`gallery\\${name}`);
  });

  it('不是物件、欄位缺漏時回空陣列，不丟錯', () => {
    expect(imageReferencesOf(null)).toEqual([]);
    expect(imageReferencesOf('x')).toEqual([]);
    expect(imageReferencesOf({})).toEqual([]);
    expect(imageReferencesOf({ lotteryPrizes: 3, rewardHistory: 'x' })).toEqual([]);
  });
});

describe('有沒有在用（保守）', () => {
  it('gallery\\X、gallery/X 都算；大小寫不分', () => {
    expect(inUse('Cat.JPG', ['gallery\\cat.jpg'])).toBe(true);
    expect(inUse('cat.jpg', ['gallery/CAT.JPG'])).toBe(true);
    expect(inUse('dog.jpg', ['gallery\\cat.jpg'])).toBe(false);
  });

  it('絕對路徑、子資料夾的寫法：只看最後一段檔名', () => {
    expect(inUse('pool.png', ['D:\\圖片\\卡池\\pool.png'])).toBe(true);
    expect(inUse('pool.png', ['/home/me/img/pool.png'])).toBe(true);
    expect(inUse('pool.png', ['\\\\server\\share\\pool.png'])).toBe(true);
    expect(inUse('pool.png', ['gallery\\sub\\pool.png'])).toBe(true);
  });

  it('NFC 和 NFD 不分（é 一個字 vs e 加組合符號）', () => {
    const nfc = 'caf\u00e9.png';
    const nfd = 'cafe\u0301.png';
    expect(nfc).not.toBe(nfd);
    expect(inUse(nfc, [`gallery\\${nfd}`])).toBe(true);
    expect(inUse(nfd, [`gallery\\${nfc}`])).toBe(true);
  });

  it('網址編碼過的、結尾多了點或空白的寫法也算同一張', () => {
    expect(inUse('my pic.png', ['gallery\\my%20pic.png'])).toBe(true);
    expect(inUse('壞%掉.png', ['gallery\\壞%掉.png'])).toBe(true);
    expect(inUse('a.png', ['gallery\\a.png '])).toBe(true); // Windows 存檔時會去掉結尾的空白和點，所以當成同一張
    expect(inUse('a.png ', ['gallery\\a.png'])).toBe(true);
  });

  it('壞掉的參考（空字串、只有斜線）不會讓所有圖都變成有在用', () => {
    expect(inUse('a.png', ['', '\\', '/', 'gallery\\'])).toBe(false);
  });
});

describe('10 分鐘保護', () => {
  const NOW = 10_000_000_000;
  const old = NOW - 3 * UNUSED_IMAGES_RECENT_MS;
  it('三個時間取最晚的：任何一個在 10 分鐘內就算最近', () => {
    expect(isRecentlyChanged({ mtimeMs: old, birthtimeMs: old, ctimeMs: old }, NOW)).toBe(false);
    expect(isRecentlyChanged({ mtimeMs: NOW - 60_000, birthtimeMs: old, ctimeMs: old }, NOW)).toBe(true);
    expect(isRecentlyChanged({ mtimeMs: old, birthtimeMs: NOW - 60_000, ctimeMs: old }, NOW)).toBe(true);
    expect(isRecentlyChanged({ mtimeMs: old, birthtimeMs: old, ctimeMs: NOW - 60_000 }, NOW)).toBe(true);
  });

  it('剛好 10 分鐘就不算最近；時間讀不出來時當成最近', () => {
    expect(isRecentlyChanged({ mtimeMs: NOW - UNUSED_IMAGES_RECENT_MS, birthtimeMs: 0, ctimeMs: 0 }, NOW)).toBe(false);
    expect(isRecentlyChanged({ mtimeMs: NOW - UNUSED_IMAGES_RECENT_MS + 1, birthtimeMs: 0, ctimeMs: 0 }, NOW)).toBe(true);
    expect(isRecentlyChanged({ mtimeMs: Number.NaN, birthtimeMs: old, ctimeMs: old }, NOW)).toBe(true);
  });
});

describe('失敗就不刪', () => {
  const ok = { loadStatus: 'ok' as const, diskReadable: true, referenceCount: 3, galleryCount: 50 };
  it('一切正常時可以產生計畫', () => {
    expect(planRefusalCode(ok)).toBeNull();
  });

  it('資料檔讀不出來、讀檔狀態是錯誤、讀到預設空資料（new）、還沒讀過：都不行', () => {
    expect(planRefusalCode({ ...ok, diskReadable: false })).toBe('DATA_UNREADABLE');
    expect(planRefusalCode({ ...ok, loadStatus: 'error' })).toBe('DATA_LOAD_ERROR');
    expect(planRefusalCode({ ...ok, loadStatus: 'new' })).toBe('DATA_NEW');
    expect(planRefusalCode({ ...ok, loadStatus: null })).toBe('DATA_UNREADABLE');
    expect(planRefusalCode({ ...ok, loadStatus: undefined })).toBe('DATA_UNREADABLE');
  });

  it('一張圖都沒用到、但圖庫有 20 張以上：不行；19 張或有用到就可以', () => {
    expect(planRefusalCode({ ...ok, referenceCount: 0, galleryCount: UNUSED_IMAGES_EMPTY_REFS_GALLERY_MIN })).toBe('NO_REFERENCES');
    expect(planRefusalCode({ ...ok, referenceCount: 0, galleryCount: UNUSED_IMAGES_EMPTY_REFS_GALLERY_MIN - 1 })).toBeNull();
    expect(planRefusalCode({ ...ok, referenceCount: 1, galleryCount: 500 })).toBeNull();
  });
});

describe('雲端路徑', () => {
  it('只准 /gallery/<一層安全名稱>.e2ee', () => {
    expect(isUnusedImageCloudTarget('/gallery/cat.jpg.e2ee')).toBe(true);
    expect(isUnusedImageCloudTarget(unusedImageCloudPath('貓 咪.PNG'))).toBe(true);
    for (const bad of [
      '/gallery/',
      '/gallery',
      '/gallery/sub/cat.jpg.e2ee',
      '/gallery/cat.jpg',
      '/gallery/cat.jpg.e2ee/',
      '/gallery/x%41.jpg.e2ee',
      '/gallery/notes.txt.e2ee',
      '/gallery/lifesync_backup_e2ee.dat',
      '/gallery/lifesync_backup_e2ee.dat.e2ee',
      '/gallery/a.prev-20261101-000000Z.png.e2ee',
      '/lifesync_backup_e2ee.dat',
      '/lifesync_backup_e2ee.prev-20261101-000000Z.dat',
      '/LifeSync/gallery/cat.jpg.e2ee',
      '/LifeSync/sync/aaaaaaaaaaaa.lsync',
      '/gallery/../LifeSync/x.png.e2ee',
      '/gallery/con.png.e2ee',
      '/gallery/a?b.png.e2ee',
      '/Gallery/cat.jpg.e2ee',
      '',
      null,
      42,
    ]) {
      expect(isUnusedImageCloudTarget(bad), String(bad)).toBe(false);
    }
  });

  it('雲端清單的檔名 → 圖庫檔名；不能刪的寫法是 null', () => {
    expect(cloudNameToGalleryName('cat.jpg.e2ee')).toBe('cat.jpg');
    expect(cloudNameToGalleryName('cat.jpg')).toBeNull();
    expect(cloudNameToGalleryName('lifesync_backup_e2ee.dat')).toBeNull();
    expect(cloudNameToGalleryName('x%41.jpg.e2ee')).toBeNull();
  });

  it('雲端大小 → 原圖大小：扣掉 44；沒給大小時 0', () => {
    expect(estimatedPlainSize(144)).toBe(100);
    expect(estimatedPlainSize(10)).toBe(0);
    expect(estimatedPlainSize(null)).toBe(0);
  });
});

describe('統計：兩邊都有、只在本機、只在雲端', () => {
  it('分開算張數，大小加總', () => {
    const items = [
      { where: 'both' as const, size: 100 },
      { where: 'both' as const, size: 50 },
      { where: 'local' as const, size: 10 },
      { where: 'cloud' as const, size: 5 },
    ];
    expect(summarizeUnusedItems(items, true)).toEqual({ count: 4, totalBytes: 165, bothCount: 2, localOnlyCount: 1, cloudOnlyCount: 1, cloudChecked: true });
    expect(summarizeUnusedItems([], false)).toMatchObject({ count: 0, totalBytes: 0, cloudChecked: false });
  });
});

describe('輸入驗證', () => {
  it('parseRefs：陣列、長度上限、字串長度上限、不含 \\0', () => {
    expect(parseRefs([])).toEqual([]);
    expect(parseRefs(['gallery\\a.png'])).toEqual(['gallery\\a.png']);
    expect(parseRefs('x')).toBeNull();
    expect(parseRefs(undefined)).toBeNull();
    expect(parseRefs({ length: 1 })).toBeNull();
    expect(parseRefs([1])).toBeNull();
    expect(parseRefs(['a\0b'])).toBeNull();
    expect(parseRefs(['x'.repeat(UNUSED_IMAGES_MAX_REF_LENGTH)])).not.toBeNull();
    expect(parseRefs(['x'.repeat(UNUSED_IMAGES_MAX_REF_LENGTH + 1)])).toBeNull();
    expect(parseRefs(new Array(UNUSED_IMAGES_MAX_REFS + 1).fill('a'))).toBeNull();
  });
});
