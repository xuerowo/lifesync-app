// src/domain/galleryImport.ts：手機從相簿加圖片進卡池的純函式（手機版第 5 階段 WP10）。
import { describe, expect, it } from 'vitest';
import {
  GALLERY_IMPORT_FAILURE_TEXT, GALLERY_POOL_NAME_MAX_CHARS, GALLERY_POOL_NAME_TEXT, approxMegabytes, checkGalleryPoolName,
  defaultGalleryPoolName, failureGroupLine, galleryImportFailureText, galleryImportSummaryText, galleryPickerFailureText,
  missingPoolImages, planGalleryImport, poolDownloadButtonText, poolDownloadBytes, poolDownloadProgressText,
} from '../src/domain/galleryImport.ts';
import type { GalleryPickOutcome } from '../src/domain/galleryImport.ts';
import type { GalleryStoreErrorCode } from '../src/platform/galleryStorePlugin.ts';

describe('卡池名稱', () => {
  it('預設是「相簿 YYYY-MM-DD」（當地日期、補零）', () => {
    expect(defaultGalleryPoolName(new Date(2026, 10, 25, 23, 59))).toBe('相簿 2026-11-25');
    expect(defaultGalleryPoolName(new Date(2027, 0, 3, 0, 0))).toBe('相簿 2027-01-03');
  });

  it('預設名稱本身合格', () => {
    expect(checkGalleryPoolName(defaultGalleryPoolName(new Date(2026, 10, 25)))).toEqual({ ok: true, name: '相簿 2026-11-25' });
  });

  it('前後空白去掉', () => {
    expect(checkGalleryPoolName('  旅行 ')).toEqual({ ok: true, name: '旅行' });
  });

  it.each(['旅行/日本', '旅行\\日本', '/', 'a\\'])('有斜線不准：%s', (name) => {
    expect(checkGalleryPoolName(name)).toEqual({ ok: false, message: GALLERY_POOL_NAME_TEXT.slash });
  });

  it('空的不准', () => {
    expect(checkGalleryPoolName('   ')).toEqual({ ok: false, message: GALLERY_POOL_NAME_TEXT.empty });
  });

  it('太長不准（算字，不算位元組）', () => {
    expect(checkGalleryPoolName('貓'.repeat(GALLERY_POOL_NAME_MAX_CHARS)).ok).toBe(true);
    expect(checkGalleryPoolName('貓'.repeat(GALLERY_POOL_NAME_MAX_CHARS + 1))).toEqual({ ok: false, message: GALLERY_POOL_NAME_TEXT.tooLong });
  });
});

describe('加不進來的原因', () => {
  it('每個外掛的錯誤代號都有白話原因，而且彼此不同', () => {
    const codes: GalleryStoreErrorCode[] = [
      'INVALID_ARGUMENT', 'UNSAFE_NAME', 'NOT_FOUND', 'TOO_LARGE', 'UNSUPPORTED_TYPE', 'CONVERT_UNSUPPORTED', 'CONVERT_FAILED',
      'NAME_CONFLICT', 'READ_FAILED', 'NO_SPACE', 'FILE_ERROR', 'BUSY', 'NOT_AVAILABLE', 'UNKNOWN',
    ];
    const texts = codes.map(galleryImportFailureText);
    expect(new Set(texts).size).toBe(codes.length);
    for (const t of texts) expect(t).not.toMatch(/[A-Z]{3,}_/);
  });

  it('簡報要求的幾種', () => {
    expect(galleryImportFailureText('TOO_LARGE')).toBe('太大了（一張最多 32 MB）');
    expect(galleryImportFailureText('NO_SPACE')).toBe('手機空間不夠');
    expect(galleryImportFailureText('CONVERT_UNSUPPORTED')).toContain('Android 9');
  });

  it('認不得的代號 → 不明原因', () => {
    expect(galleryImportFailureText('WHATEVER')).toBe(GALLERY_IMPORT_FAILURE_TEXT.UNKNOWN);
  });

  it('整個挑選器打不開', () => {
    expect(galleryPickerFailureText('BUSY')).toBe('選圖片的畫面已經開著，請先把它關掉。');
    expect(galleryPickerFailureText('NOT_AVAILABLE')).toBe('這支手機打不開選圖片的畫面。');
    expect(galleryPickerFailureText('UNKNOWN')).toBe('打不開選圖片的畫面，請再試一次。');
  });
});

describe('挑選器結果 → 卡池', () => {
  const opts = { id: 'p1', poolName: '相簿 2026-11-25', rarity: 'SR' as const };

  it('沒選就關掉 → null', () => {
    expect(planGalleryImport({ cancelled: true, items: [] }, opts)).toBeNull();
    expect(planGalleryImport({ cancelled: false, items: [] }, opts)).toBeNull();
  });

  it('全部成功：一個圖庫卡池，content 照選的順序、不重複，folderPath 是卡池名稱', () => {
    const plan = planGalleryImport(
      {
        cancelled: false,
        items: [
          { ok: true, ref: 'gallery\\b-1111111111111111.png', sourceName: 'b.png' },
          { ok: true, ref: 'gallery\\a-2222222222222222.jpg', sourceName: 'a.heic' },
          { ok: true, ref: 'gallery\\b-1111111111111111.png', sourceName: 'b.png' },
        ],
      },
      opts,
    )!;
    expect(plan.prize).toEqual({
      id: 'p1',
      type: 'image-pool',
      content: ['gallery\\b-1111111111111111.png', 'gallery\\a-2222222222222222.jpg'],
      folderPath: '相簿 2026-11-25',
    });
    expect(plan.added).toBe(2);
    expect(plan.failed).toBe(0);
    expect(galleryImportSummaryText(plan)).toBe('加了 2 張到 SR 級卡池「相簿 2026-11-25」。');
  });

  it('有幾張沒加進來：同一種原因放一行，沒有名稱的算張數', () => {
    const outcome: GalleryPickOutcome = {
      cancelled: false,
      items: [
        { ok: true, ref: 'gallery\\a.png', sourceName: 'a.png' },
        { ok: false, code: 'TOO_LARGE', sourceName: 'big1.png' },
        { ok: false, code: 'NO_SPACE', sourceName: null },
        { ok: false, code: 'TOO_LARGE', sourceName: 'big2.png' },
        { ok: false, code: 'TOO_LARGE', sourceName: null },
      ],
    };
    const plan = planGalleryImport(outcome, opts)!;
    expect(plan.added).toBe(1);
    expect(plan.failed).toBe(4);
    expect(plan.failures).toEqual([
      { reason: '太大了（一張最多 32 MB）', count: 3, names: ['big1.png', 'big2.png'] },
      { reason: '手機空間不夠', count: 1, names: [] },
    ]);
    expect(galleryImportSummaryText(plan)).toBe(
      [
        '加了 1 張到 SR 級卡池「相簿 2026-11-25」；4 張沒加進來：',
        '太大了（一張最多 32 MB）：big1.png、big2.png、另外 1 張',
        '手機空間不夠：1 張',
      ].join('\n'),
    );
  });

  it('全部沒加進來：不建立卡池', () => {
    const plan = planGalleryImport({ cancelled: false, items: [{ ok: false, code: 'READ_FAILED', sourceName: 'x.jpg' }] }, opts)!;
    expect(plan.prize).toBeNull();
    expect(plan.added).toBe(0);
    expect(plan.headline).toBe('沒有加進任何圖片，卡池沒有建立：');
  });

  it('名稱太多時只列前 5 個', () => {
    const names = Array.from({ length: 7 }, (_, i) => `p${i}.jpg`);
    expect(failureGroupLine({ reason: '手機空間不夠', count: 7, names })).toBe('手機空間不夠：p0.jpg、p1.jpg、p2.jpg、p3.jpg、p4.jpg、另外 2 張');
  });
});

describe('展開卡池時下載缺的圖', () => {
  it('缺的圖：只算圖庫圖片、能同步的名字，不重複、照卡池的順序', () => {
    const content = ['gallery\\b.png', 'gallery/a.png', 'C:\\old\\c.png', 'gallery\\b.png', 'gallery\\have.png', 'gallery\\bad.', 'x.png', 42];
    expect(missingPoolImages(content, new Set(['have.png']))).toEqual(['b.png', 'a.png']);
  });

  it('大約大小：加密檔減 44 位元組再加總；有一張不知道就是 null', () => {
    const sizes = new Map<string, number | null>([['a', 1044], ['b', 2044], ['c', null]]);
    expect(poolDownloadBytes(['a', 'b'], sizes)).toBe(3000);
    expect(poolDownloadBytes(['a', 'c'], sizes)).toBeNull();
    expect(poolDownloadBytes(['a', 'zzz'], sizes)).toBeNull();
    expect(poolDownloadBytes([], sizes)).toBe(0);
  });

  it('MB 的寫法', () => {
    expect(approxMegabytes(1000)).toBe('0.1');
    expect(approxMegabytes(4.5 * 1024 * 1024)).toBe('4.5');
    expect(approxMegabytes(123.4 * 1024 * 1024)).toBe('123');
  });

  it('按鈕上的字', () => {
    expect(poolDownloadButtonText(3, 4.5 * 1024 * 1024)).toBe('下載這個卡池的 3 張（約 4.5 MB）');
    expect(poolDownloadButtonText(3, null)).toBe('下載這個卡池的 3 張');
    expect(poolDownloadButtonText(3, 0)).toBe('下載這個卡池的 3 張');
    expect(poolDownloadProgressText(1, 3)).toBe('下載中……（1/3）');
  });
});
