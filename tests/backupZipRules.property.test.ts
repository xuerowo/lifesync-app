import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { classifyEntryName, DATA_ENTRY, detectBackupLayout, galleryEntryName, MANIFEST_ENTRY } from '../src/shared/backupZip.ts';
import { isSafeGalleryName } from '../src/shared/galleryNames.ts';

// 完整備份 zip 的項目名稱屬性測試。修過的 bug：PowerShell 5.1 壓的 zip 用反斜線當分隔（讀取時先換成 '/'），
// 還原時檔名沒整理。這裡檢查：不管 zip 裡的名稱多奇怪，被當成資料或圖片的項目都不可能寫到別的地方。

const segment = fc.oneof(
  fc.constantFrom('..', '.', '', 'gallery', 'lifesync-data.json', 'manifest.json', 'C:', 'backup', 'a.png', 'CON', '%2e%2e'),
  fc.string({ unit: 'binary', maxLength: 10 }),
);
/** zip 讀取時已經把 '\' 換成 '/'（electron/zipArchive.ts），所以這裡用 '/' 接起來，也混一些沒換掉的 '\' */
const randomEntryArb = fc
  .tuple(fc.array(segment, { minLength: 1, maxLength: 5 }), fc.constantFrom('/', '\\'), fc.boolean())
  .map(([segs, sep, dir]) => segs.join(sep) + (dir ? '/' : ''));
const ROOTS = ['', 'backup/', 'LifeSync_Backup_20261201/'];
/** 圖片檔名：常見的、Windows 不准的、裝置名稱、任意字串 */
const imageNameArb = fc.oneof(
  fc.constantFrom('a.png', 'cat.jpg', '貓.webp', 'CON', 'con.png', 'a:b.png', '..', '.', ' x.png', 'a.png.download.tmp', 'x%2f.png'),
  segment,
);
/**
 * 差一點就是資料或圖片的名稱：對的位置（root）或錯的前面一段，接 gallery/ 和可疑的檔名，或接資料檔名。
 * 回傳 [名稱, 這次用的 root]
 */
const nearMissArb = fc.constantFrom(...ROOTS).chain((root) =>
  fc
    .tuple(
      fc.oneof({ weight: 4, arbitrary: fc.constant(root) }, { weight: 1, arbitrary: fc.constantFrom('../', '/', 'C:/', './', `${root}../`, `${root}a/`) }),
      fc.oneof(
        { weight: 3, arbitrary: fc.tuple(fc.constantFrom('gallery/', 'gallery/', 'Gallery/', 'gallery//', 'gallery\\'), imageNameArb).map(([g, n]) => g + n) },
        { weight: 1, arbitrary: fc.tuple(imageNameArb, imageNameArb).map(([a, b]) => `gallery/${a}/${b}`) },
        { weight: 2, arbitrary: fc.constantFrom(DATA_ENTRY, DATA_ENTRY, MANIFEST_ENTRY, `${DATA_ENTRY}/`, `./${DATA_ENTRY}`) },
      ),
    )
    .map(([prefix, rest]) => [prefix + rest, root] as const),
);
const entryAndRootArb = fc.oneof(fc.tuple(randomEntryArb, fc.constantFrom(...ROOTS)), nearMissArb);

describe('classifyEntryName', () => {
  it('被當成圖片的，名稱一定是安全的圖庫檔名；被當成資料或圖片的，路徑裡沒有 . 或 .. 段、不是絕對路徑', () => {
    const hits = { manifest: 0, data: 0, gallery: 0, directory: 0, ignored: 0 };
    fc.assert(
      fc.property(entryAndRootArb, ([entry, root]) => {
        const k = classifyEntryName(entry, root);
        hits[k.kind] += 1;
        if (k.kind === 'ignored' || k.kind === 'directory') return;
        expect(entry.startsWith(root)).toBe(true);
        expect(entry.includes('\\')).toBe(false);
        expect(/^([A-Za-z]:|\/)/.test(entry)).toBe(false);
        expect(entry.split('/').some((s) => s === '.' || s === '..' || s === '')).toBe(false);
        if (k.kind === 'gallery') {
          expect(isSafeGalleryName(k.name)).toBe(true);
          expect(entry).toBe(`${root}gallery/${k.name}`);
        }
        if (k.kind === 'data') expect(entry).toBe(`${root}${DATA_ENTRY}`);
        if (k.kind === 'manifest') expect(entry).toBe(MANIFEST_ENTRY);
      }),
      { numRuns: 2000 },
    );
    // 測試本身有意義：真的有不少輸入被認成資料和圖片，不是幾乎全部被略過
    expect(hits.gallery, JSON.stringify(hits)).toBeGreaterThan(40);
    expect(hits.data, JSON.stringify(hits)).toBeGreaterThan(40);
  });

  it('匯出時寫的圖片項目名稱，讀回來一定認得是同一張圖', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', minLength: 1, maxLength: 30 }).filter(isSafeGalleryName), (name) => {
        expect(classifyEntryName(galleryEntryName(name))).toEqual({ kind: 'gallery', name });
      }),
      { numRuns: 500 },
    );
  });
});

describe('detectBackupLayout', () => {
  it('找到的資料位置一定是最上層或往下剛好一層的普通資料夾，而且那裡真的有資料檔', () => {
    fc.assert(
      fc.property(fc.array(entryAndRootArb.map(([e]) => e), { maxLength: 8 }), fc.boolean(), fc.option(fc.constantFrom('backup', 'a', '..', 'C:'), { nil: undefined }), (entries, withData, folder) => {
        const list = [...entries];
        if (withData) list.push(folder ? `${folder}/${DATA_ENTRY}` : DATA_ENTRY);
        const layout = detectBackupLayout(list);
        if (!layout.ok) return;
        expect(list).toContain(`${layout.root}${DATA_ENTRY}`);
        if (layout.root !== '') {
          expect(layout.root.endsWith('/')).toBe(true);
          const name = layout.root.slice(0, -1);
          expect(name.includes('/') || name.includes('\\') || name === '.' || name === '..' || /^[A-Za-z]:/.test(name)).toBe(false);
        }
        expect(classifyEntryName(`${layout.root}${DATA_ENTRY}`, layout.root)).toEqual({ kind: 'data' });
      }),
      { numRuns: 1000 },
    );
  });
});
