// 圖庫同步的規劃（src/sync/galleryPlan.ts）：純計算，不連雲端。
import { describe, expect, it } from 'vitest';
import { STALE_TEMP_MS, isSyncableGalleryName, planGallery } from '../src/sync/galleryPlan.ts';
import type { GalleryPlanCloudItem } from '../src/sync/galleryPlan.ts';

const ME = 'aaaaaaaaaaaa';
const OTHER = 'bbbbbbbbbbbb';
const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const HASH16 = '0123456789abcdef';

const file = (name: string, size: number | null = 100, lastModified: number | null = NOW): GalleryPlanCloudItem => ({ name, isDir: false, size, lastModified });

describe('planGallery', () => {
  it('只看資料用到的：這台有雲端沒有 → 上傳；雲端有這台沒有 → 下載；都沒有 → 等另一台；沒用到的本機檔不上傳', () => {
    const plan = planGallery({
      referenced: ['up.png', 'down.png', 'nowhere.png', 'both.png', 'up.png'],
      local: [
        { name: 'up.png', size: 10 },
        { name: 'both.png', size: 20 },
        { name: 'unused.png', size: 30 },
      ],
      cloud: [file('down.png.e2ee', 144), file('both.png.e2ee', 64), file('unused-cloud.png.e2ee'), { name: 'sub', isDir: true, size: null, lastModified: null }],
      deviceId: ME,
      now: NOW,
    });
    expect(plan.uploads).toEqual([{ name: 'up.png', localName: 'up.png', localSize: 10, cloudName: 'up.png', expectedCloudSize: 54 }]);
    expect(plan.downloads).toEqual([{ name: 'down.png', cloudName: 'down.png', cloudSize: 144 }]);
    expect(plan.missingEverywhere).toEqual(['nowhere.png']);
    expect(plan.unsafeNames).toEqual([]);
    expect(plan.truncatedHashFinals).toEqual([]);
    expect([...plan.finals.keys()].sort()).toEqual(['both.png', 'down.png', 'unused-cloud.png']);
  });

  it('不安全的名稱（含結尾是 . 或空白，C3）不上傳也不下載，列在 unsafeNames', () => {
    const plan = planGallery({
      referenced: ['a.', 'b ', 'c　', 'CON.png', 'x:y.png', 'ok.png'],
      local: [{ name: 'a.', size: 1 }, { name: 'b ', size: 1 }, { name: 'ok.png', size: 1 }],
      cloud: [file('a..e2ee'), file('b~20.e2ee')],
      deviceId: ME,
      now: NOW,
    });
    expect(plan.unsafeNames).toEqual(['a.', 'b ', 'c　', 'CON.png', 'x:y.png']);
    expect(plan.uploads.map((u) => u.name)).toEqual(['ok.png']);
    expect(plan.downloads).toEqual([]);
    expect(isSyncableGalleryName('a.')).toBe(false);
    expect(isSyncableGalleryName('a b.png')).toBe(true);
  });

  it('雲端檔名照 D5 跳脫；D6：一模一樣的優先，否則 NFC＋小寫剛好一個才算，下載存成資料要的名字', () => {
    const plan = planGallery({
      referenced: ['50% #1.png', 'Cat.JPG', 'é.png', 'dup.png'],
      local: [],
      cloud: [file('50~25 ~231.png.e2ee'), file('cat.jpg.e2ee'), file('é.png.e2ee'), file('DUP.png.e2ee'), file('Dup.PNG.e2ee')],
      deviceId: ME,
      now: NOW,
    });
    expect(plan.downloads).toEqual([
      { name: '50% #1.png', cloudName: '50~25 ~231.png', cloudSize: 100 },
      { name: 'Cat.JPG', cloudName: 'cat.jpg', cloudSize: 100 },
      { name: 'é.png', cloudName: 'é.png', cloudSize: 100 },
    ]);
    // 'dup.png' 對到兩個：不猜
    expect(plan.missingEverywhere).toEqual(['dup.png']);
  });

  it('本機檔名只差大小寫時算有；上傳用本機的寫法當雲端檔名', () => {
    const plan = planGallery({ referenced: ['Cat.JPG'], local: [{ name: 'cat.jpg', size: 5 }], cloud: [], deviceId: ME, now: NOW });
    expect(plan.uploads).toEqual([{ name: 'Cat.JPG', localName: 'cat.jpg', localSize: 5, cloudName: 'cat.jpg', expectedCloudSize: 49 }]);
  });

  it('暫存檔：只有這台的、超過 10 分鐘的才刪；別台的、太新的、不知道時間的都不碰', () => {
    const old = NOW - STALE_TEMP_MS - 1;
    const plan = planGallery({
      referenced: [],
      local: [],
      cloud: [
        file(`a.png.e2ee.${ME}.tmp`, 10, old),
        file(`b.png.e2ee.${ME}.tmp`, 10, NOW - STALE_TEMP_MS),
        file(`c.png.e2ee.${OTHER}.tmp`, 10, old),
        file(`d.png.e2ee.${ME}.tmp`, 10, null),
        file(`e.png.e2ee.${ME.toUpperCase()}.tmp`, 10, old),
      ],
      deviceId: ME,
      now: NOW,
    });
    expect(plan.staleTemps).toEqual([{ path: `/LifeSync/gallery/a.png.e2ee.${ME}.tmp`, cloudName: 'a.png', lastModified: old }]);
  });

  it('內容雜湊名的正式檔比應有的小 → truncatedHashFinals；一樣大、舊名字、只差大小寫的都不算', () => {
    const hashName = `IMG-${HASH16}.png`;
    const plan = planGallery({
      referenced: [hashName, 'old.png', `ok-${HASH16}.png`, `Case-${HASH16}.png`],
      local: [
        { name: hashName, size: 100 },
        { name: 'old.png', size: 100 },
        { name: `ok-${HASH16}.png`, size: 100 },
        { name: `Case-${HASH16}.png`, size: 100 },
      ],
      cloud: [file(`${hashName}.e2ee`, 50), file('old.png.e2ee', 50), file(`ok-${HASH16}.png.e2ee`, 144), file(`case-${HASH16}.png.e2ee`, 50)],
      deviceId: ME,
      now: NOW,
    });
    expect(plan.truncatedHashFinals).toEqual([
      { name: hashName, localName: hashName, cloudName: hashName, cloudSize: 50, expectedSize: 144, hash16: HASH16 },
    ]);
    expect(plan.uploads).toEqual([]);
  });

  it('同樣的輸入一定得到同樣的結果；壞掉的本機項目（大小不對、名稱不安全）不算', () => {
    const input = {
      referenced: ['a.png', 'b.png'],
      local: [
        { name: 'a.png', size: -1 },
        { name: 'b.png', size: 1.5 },
        { name: 'x/y.png', size: 1 },
      ],
      cloud: [],
      deviceId: ME,
      now: NOW,
    };
    expect(planGallery(input)).toEqual(planGallery(input));
    expect(planGallery(input).missingEverywhere).toEqual(['a.png', 'b.png']);
  });
});
