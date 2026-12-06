// 圖庫檔名規則：Kotlin（android/.../gallery/GalleryNames.kt）要和 src/shared/galleryNames.ts 給一模一樣的答案（第 5 階段計畫修訂 C2、C3）。
// 做法：這個測試用 TS 算出每個難搞名稱的答案，和 android/app/src/test/resources/gallery-names/cases.json 比對；
// Kotlin 的 GalleryNamesTest.kt 拿同一份檔案檢查 Kotlin。TS 規則改了，這裡會先失敗：
// 用 `UPDATE_GALLERY_NAME_FIXTURE=1 npx vitest run tests/galleryNamesKotlinParity.test.ts` 重新產生，再跑 npm run android:test。
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { cleanContentHashStem, contentHashName, isSafeGalleryName, utf8ByteLength } from '../src/shared/galleryNames.ts';

const FIXTURE = path.resolve(import.meta.dirname, '..', 'android', 'app', 'src', 'test', 'resources', 'gallery-names', 'cases.json');
const HASH = '0123456789abcdef'.repeat(4);

/** 和 tests/galleryNames.test.ts 的 TRICKY_NAMES 相同 */
const TRICKY_NAMES = [
  'cat.jpg',
  '我的 圖片 (1).jpg',
  '貓咪.PNG',
  ' 前面有空白.png',
  '後面有空白.png ',
  '　全形空白.png',
  'a b c.gif',
  '#1.png',
  '100%.png',
  '%E4%B8%AD.png',
  '~tilde~.png',
  'a~41.png',
  '..',
  '.',
  '...',
  '..png',
  '.hidden.png',
  'trailing.',
  'trailing dot..',
  'wow...png',
  'CON',
  'con.png',
  'Nul.txt.jpg',
  'COM1.jpg',
  'com¹.png',
  'LPT9',
  'console.png',
  'aux_1.png',
  'a/b.png',
  'a\\b.png',
  'C:evil.png',
  'a:b.png',
  'a<b>.png',
  'a"b.png',
  'a|b.png',
  'a?b.png',
  'a*b.png',
  'a\u0000b.png',
  'a\nb.png',
  'a\u001fb.png',
  'a\u007fb.png',
  'a\u0085b.png',
  'a.png.download.tmp',
  'a.e2ee',
  'x.e2ee.png',
  '😀.png',
  'é.png',
  'é.png',
  '',
  '中'.repeat(66) + '.p',
  '中'.repeat(67),
  'a'.repeat(200),
  'a'.repeat(201),
];

/** Kotlin 手寫規則容易和 JS 正規表示式不同的地方，另外多測幾個 */
const EXTRA_NAMES = [
  'con.',
  'CON. x',
  'con ',
  'lpt¹.txt',
  'com0',
  'comX.png',
  'cKon.png', // Kelvin 符號：JS 的 /i 不會把它當 K
  'ſcon.png',
  'nul..x',
  'a ',
  'a﻿',
  'a​', // 零寬空白不是 \s
  'a ',
  'a\u0085',
  'x.part',
  '\ud800.png', // 落單的代理字元
  'a\udc00b',
  '😀'.repeat(50) + '.png',
];

/** 只拿來測整理原檔名（cleanContentHashStem） */
const STEMS = [
  'a<b>c:d"e/f\\g|h?i*j%k#l~m',
  'a\u0000b\u001fc\u007fd\u0085e\u009ff',
  '  . 前後 .. ',
  '　全形　',
  '',
  ' ... ',
  '中'.repeat(50),
  '😀'.repeat(41),
  'a'.repeat(39) + ' b',
  'a'.repeat(39) + '.b',
  'é',
  'x'.repeat(100),
  'IMG_1',
  '我的 圖片',
  'CON',
  'a/b',
  '%#~',
  ' ',
  'x.download',
  '        ﻿x\t\n\u000b\f\r',
  '​x​',
  'a\ud800b',
  '😀'.repeat(39) + ' 😀',
  // 第一個點之前是 Windows 裝置名稱：要加 '_'（不然新檔名不安全）；加了超過 40 字要再切；U+2028 讓它不算裝置名稱
  'con.png',
  'AUX.v2',
  'com1.edit',
  'lpt¹.x',
  'nul.' + 'a'.repeat(40),
  'con.a b',
  'con.' + 'a'.repeat(40) + ' b',
];

const HASH_NAME_CASES: Array<[string, string, string]> = [
  ['IMG_20261125', HASH, '.JPG'],
  ['cat', HASH.toUpperCase(), 'png'],
  ['x', HASH, '.jpeg'],
  ['x', HASH, '.Svg'],
  ['x', HASH, 'webp'],
  ['x', HASH, '.bmp'],
  ['x', HASH, '.gif'],
  ['a', HASH.slice(1), '.png'],
  ['a', 'z'.repeat(64), '.png'],
  ['a', HASH, '.heic'],
  ['a', HASH, ''],
  ['a', HASH, '.'],
  ['a', HASH + '0', '.png'],
];

/** C3：最後一個字是 '.' 或空白（JS 的 \s）的名稱不能同步 */
const endsWithDotOrSpace = (name: string): boolean => /[.\s]$/.test(name);

function tryHashName(stem: string, hash: string, ext: string): string | null {
  try {
    return contentHashName(stem, hash, ext);
  } catch {
    return null;
  }
}

function buildCases() {
  const names = [...TRICKY_NAMES, ...EXTRA_NAMES].map((input) => {
    const safe = isSafeGalleryName(input);
    return {
      input,
      safe,
      syncable: safe && !endsWithDotOrSpace(input),
      utf8Bytes: utf8ByteLength(input),
      cleanStem: cleanContentHashStem(input),
      hashName: contentHashName(input, HASH, '.jpg'),
    };
  });
  const stems = STEMS.map((input) => ({ input, clean: cleanContentHashStem(input) }));
  const hashNames = HASH_NAME_CASES.map(([stem, hash, ext]) => ({ stem, hash, ext, result: tryHashName(stem, hash, ext) }));
  return { hash: HASH, names, stems, hashNames };
}

describe('圖庫檔名規則：Kotlin 用的比對檔和 TS 的答案相同', () => {
  it('cases.json 是用目前的 TS 規則產生的', () => {
    const cases = buildCases();
    if (process.env.UPDATE_GALLERY_NAME_FIXTURE === '1') {
      fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
      fs.writeFileSync(FIXTURE, JSON.stringify(cases, null, 2) + '\n', 'utf8');
    }
    const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
    expect(fixture).toEqual(cases);
  });

  it('比對檔有意義：兩種答案都有，丟錯的情況也有', () => {
    const { names, hashNames } = buildCases();
    expect(names.filter((n) => n.safe).length).toBeGreaterThan(20);
    expect(names.filter((n) => !n.safe).length).toBeGreaterThan(20);
    expect(names.filter((n) => n.safe && !n.syncable).length).toBeGreaterThan(3);
    expect(hashNames.filter((h) => h.result === null).length).toBeGreaterThan(3);
  });
});
