import { describe, it, expect } from 'vitest';
import {
  CONTENT_HASH_STEM_MAX_CHARS,
  ENCRYPTED_OVERHEAD_BYTES,
  MAX_GALLERY_NAME_BYTES,
  cleanContentHashStem,
  contentHashName,
  encryptedSize,
  galleryCloudName,
  galleryNameFromCloud,
  galleryNameOf,
  galleryRef,
  isAbsoluteImagePath,
  isSafeGalleryName,
  lastPathSegment,
  matchCloudName,
  parseContentHashName,
  referencedGalleryNames,
  utf8ByteLength,
} from '../src/shared/galleryNames.ts';
import { toSafeLocalName } from '../electron/galleryFiles.ts';
import { IMAGE_EXTENSIONS } from '../electron/galleryFiles.ts';
import { GALLERY_IMAGE_EXTENSIONS } from '../src/shared/galleryNames.ts';
import { encryptBuffer, SALT_LENGTH, IV_LENGTH, TAG_LENGTH } from '../electron/galleryCrypto.ts';
import { encryptData } from '../src/utils/crypto.ts';

const HASH = '0123456789abcdef'.repeat(4);

/** 規則容易出錯的名稱（舊的「下載圖庫」和新的檢查要給一樣的答案） */
const TRICKY_NAMES = [
  'cat.jpg',
  '我的 圖片 (1).jpg',
  '貓咪.PNG',
  ' 前面有空白.png',
  '後面有空白.png ',
  '\u3000全形空白.png',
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
  'a\u0085b.png', // C1 控制字元：舊規則沒擋，照舊允許
  'a.png.download.tmp',
  'a.e2ee',
  'x.e2ee.png',
  '😀.png',
  'é.png', // e + 組合重音（NFD）
  'é.png', // 組合好的（NFC）
  '',
  '中'.repeat(66) + '.p', // 66×3+2 = 200 位元組
  '中'.repeat(67), // 201 位元組
  'a'.repeat(200),
  'a'.repeat(201),
];

describe('lastPathSegment（D20）', () => {
  it('兩種斜線都認得，結尾的分隔符號不算', () => {
    expect(lastPathSegment('gallery\\cat.jpg')).toBe('cat.jpg');
    expect(lastPathSegment('gallery/cat.jpg')).toBe('cat.jpg');
    expect(lastPathSegment('D:\\圖片/貓\\')).toBe('貓');
    expect(lastPathSegment('C:/a/b//')).toBe('b');
    expect(lastPathSegment('\\\\server\\share\\x.png')).toBe('x.png');
    expect(lastPathSegment('cat.jpg')).toBe('cat.jpg');
    expect(lastPathSegment('')).toBe('');
    expect(lastPathSegment('/\\/')).toBe('');
  });
});

describe('isSafeGalleryName', () => {
  it('和舊的「下載圖庫」（toSafeLocalName，去掉 .e2ee）結果相同，另外限制 200 位元組', () => {
    for (const name of TRICKY_NAMES) {
      const old = toSafeLocalName(`${name}.e2ee`) === name;
      const expected = old && utf8ByteLength(name) <= MAX_GALLERY_NAME_BYTES;
      expect(isSafeGalleryName(name), JSON.stringify(name)).toBe(expected);
    }
  });

  it('清單裡兩種答案都有（測試本身有意義）', () => {
    const results = TRICKY_NAMES.map((n) => isSafeGalleryName(n));
    expect(results.filter(Boolean).length).toBeGreaterThan(15);
    expect(results.filter((r) => !r).length).toBeGreaterThan(15);
  });

  it('幾個代表性的答案', () => {
    for (const ok of ['cat.jpg', '#1.png', '100%.png', '~tilde~.png', ' 前面有空白.png', 'trailing.', 'console.png', '中'.repeat(66) + '.p']) {
      expect(isSafeGalleryName(ok), ok).toBe(true);
    }
    for (const bad of ['', '.', '..', 'CON', 'con.png', 'a/b.png', 'a\\b.png', 'a?b.png', 'a.png.download.tmp', '中'.repeat(67), 'a'.repeat(201)]) {
      expect(isSafeGalleryName(bad), bad).toBe(false);
    }
    expect(isSafeGalleryName(undefined)).toBe(false);
    expect(isSafeGalleryName(5)).toBe(false);
  });

  it('utf8ByteLength 和 TextEncoder 一樣', () => {
    for (const s of [...TRICKY_NAMES, '\ud800', 'a\udc00b', '😀\ud83d']) {
      expect(utf8ByteLength(s), JSON.stringify(s)).toBe(new TextEncoder().encode(s).length);
    }
  });
});

describe('資料裡的路徑', () => {
  it('galleryNameOf 只認 gallery\\ 或 gallery/ 底下一層', () => {
    expect(galleryNameOf('gallery\\cat.jpg')).toBe('cat.jpg');
    expect(galleryNameOf('gallery/cat.jpg')).toBe('cat.jpg');
    expect(galleryNameOf('gallery\\CON.png')).toBe('CON.png'); // 不檢查安全，交給 isSafeGalleryName
    for (const no of ['gallery\\', 'gallery/', 'gallery\\a\\b.png', 'gallery/a/b.png', 'Gallery\\a.png', 'C:\\pics\\a.png', '/gallery/a.png', 'a.png', 'xgallery\\a.png', '', null, 5]) {
      expect(galleryNameOf(no), String(no)).toBeNull();
    }
  });

  it('galleryRef 用反斜線，不安全時丟錯', () => {
    expect(galleryRef('cat.jpg')).toBe('gallery\\cat.jpg');
    expect(galleryNameOf(galleryRef('我的 圖片.png'))).toBe('我的 圖片.png');
    expect(() => galleryRef('a/b.png')).toThrow(RangeError);
    expect(() => galleryRef('CON')).toThrow(RangeError);
  });

  it('isAbsoluteImagePath', () => {
    for (const abs of ['C:\\pics\\a.png', 'c:/pics/a.png', 'D:a.png', '\\\\server\\share\\a.png', '\\a.png', '/home/a.png']) {
      expect(isAbsoluteImagePath(abs), abs).toBe(true);
    }
    for (const rel of ['gallery\\a.png', 'gallery/a.png', 'a.png', '', null, 5]) {
      expect(isAbsoluteImagePath(rel), String(rel)).toBe(false);
    }
  });
});

describe('內容雜湊檔名（D4）', () => {
  it('基本樣子', () => {
    expect(contentHashName('IMG_20261125', HASH, '.JPG')).toBe('IMG_20261125-0123456789abcdef.jpg');
    expect(contentHashName('cat', HASH.toUpperCase(), 'png')).toBe('cat-0123456789abcdef.png');
    expect(contentHashName('x', HASH, '.jpeg')).toBe('x-0123456789abcdef.jpeg');
  });

  it('整理原檔名：換掉特殊字元、去掉前後空白和點、最多 40 字、空的用 image', () => {
    expect(cleanContentHashStem('a<b>c:d"e/f\\g|h?i*j%k#l~m')).toBe('a_b_c_d_e_f_g_h_i_j_k_l_m');
    expect(cleanContentHashStem('a\u0000b\u001fc\u007fd\u0085e')).toBe('a_b_c_d_e');
    expect(cleanContentHashStem('  . 前後 .. ')).toBe('前後');
    expect(cleanContentHashStem('\u3000全形\u3000')).toBe('全形');
    expect(cleanContentHashStem('')).toBe('image');
    expect(cleanContentHashStem(' ... ')).toBe('image');
    expect(cleanContentHashStem('中'.repeat(50))).toBe('中'.repeat(40));
    expect(cleanContentHashStem('😀'.repeat(41))).toBe('😀'.repeat(40)); // 以字元算，不切半個表情
    expect(cleanContentHashStem('a'.repeat(39) + ' b')).toBe('a'.repeat(39)); // 切完再去一次結尾空白
    expect(cleanContentHashStem('e\u0301')).toBe('é'); // NFC
    expect(Array.from(cleanContentHashStem('x'.repeat(100))).length).toBe(CONTENT_HASH_STEM_MAX_CHARS);
  });

  it('產生的名稱都安全，而且認得回來', () => {
    for (const stem of ['IMG_1', '我的 圖片', '..', 'CON', 'a/b', '%#~', ' ', '中'.repeat(60), '😀'.repeat(50), 'x.download']) {
      for (const ext of GALLERY_IMAGE_EXTENSIONS) {
        const name = contentHashName(stem, HASH, ext);
        expect(isSafeGalleryName(name), name).toBe(true);
        expect(parseContentHashName(name), name).toEqual({ stem: cleanContentHashStem(stem), hash16: HASH.slice(0, 16), ext });
        // 雲端檔名不用跳脫（新名稱沒有 % # ? ~，也沒有前後空白）
        expect(galleryCloudName(name)).toBe(name);
      }
    }
  });

  it('副檔名清單和電腦版的 IMAGE_EXTENSIONS 相同', () => {
    expect([...GALLERY_IMAGE_EXTENSIONS]).toEqual(IMAGE_EXTENSIONS);
  });

  it('雜湊或副檔名不對時丟錯', () => {
    expect(() => contentHashName('a', HASH.slice(1), '.png')).toThrow(RangeError);
    expect(() => contentHashName('a', 'z'.repeat(64), '.png')).toThrow(RangeError);
    expect(() => contentHashName('a', HASH, '.heic')).toThrow(RangeError);
    expect(() => contentHashName('a', HASH, '')).toThrow(RangeError);
  });

  it('原檔名中間有 U+2028、U+2029 也認得回來（以前認不得，傳到一半的圖補不回來）', () => {
    for (const code of [0x2028, 0x2029]) {
      const stem = `a${String.fromCharCode(code)}b`;
      expect(parseContentHashName(contentHashName(stem, HASH, '.png'))).toEqual({ stem, hash16: HASH.slice(0, 16), ext: '.png' });
    }
  });

  it('parseContentHashName 只認我們產生得出來的', () => {
    for (const no of [
      'cat.jpg',
      'cat-0123456789abcde.jpg', // 15 碼
      'cat-0123456789ABCDEF.jpg', // 大寫
      'cat-0123456789abcdef.JPG', // 副檔名大寫
      'cat-0123456789abcdef.heic',
      '-0123456789abcdef.jpg', // 沒有原檔名
      ' cat-0123456789abcdef.jpg', // 原檔名沒整理過
      'a%b-0123456789abcdef.jpg',
      'cat-12345678.jpg', // 電腦版舊的同名改名（8 碼）
      `${'a'.repeat(41)}-0123456789abcdef.jpg`,
    ]) {
      expect(parseContentHashName(no), no).toBeNull();
    }
  });
});

describe('雲端檔名（D5）', () => {
  it('跳脫 % # ? ~ 和前後空白，其他照舊', () => {
    expect(galleryCloudName('cat.jpg')).toBe('cat.jpg');
    expect(galleryCloudName('我的 圖片 (1).jpg')).toBe('我的 圖片 (1).jpg');
    expect(galleryCloudName('100%.png')).toBe('100~25.png');
    expect(galleryCloudName('#1.png')).toBe('~231.png');
    expect(galleryCloudName('~.png')).toBe('~7E.png');
    expect(galleryCloudName(' a b ')).toBe('~20a b~20');
    expect(galleryCloudName('\u3000全形.png')).toBe('~E3~80~80全形.png');
    expect(galleryCloudName('   ')).toBe('~20~20~20');
    expect(() => galleryCloudName('a?b')).toThrow(RangeError); // 不安全的名稱
    expect(() => galleryCloudName('')).toThrow(RangeError);
  });

  it('換得回來，而且換出來的不含 % # ?、前後沒有空白', () => {
    const safe = TRICKY_NAMES.filter((n) => isSafeGalleryName(n));
    for (const name of safe) {
      const cloud = galleryCloudName(name);
      expect(galleryNameFromCloud(cloud), name).toBe(name);
      expect(/[%#?]/.test(cloud), cloud).toBe(false);
      expect(cloud.trim(), cloud).toBe(cloud);
    }
  });

  it('不同的名稱換出不同的雲端檔名（不會撞名）', () => {
    const safe = TRICKY_NAMES.filter((n) => isSafeGalleryName(n));
    const clouds = safe.map(galleryCloudName);
    expect(new Set(clouds).size).toBe(safe.length);
  });

  it('只認 galleryCloudName 寫得出來的寫法', () => {
    for (const no of ['', 'a~41.png', 'a~7e.png', 'a~7.png', 'a~', 'a%25.png', 'a#b.png', ' a.png', 'a~FF.png', 'CON', 'a~2Fb.png', 'a~3Fb.png']) {
      expect(galleryNameFromCloud(no), no).toBeNull();
    }
    expect(galleryNameFromCloud('a~7Eb~25.png')).toBe('a~b%.png');
  });
});

describe('matchCloudName（D6）', () => {
  it('一模一樣的優先', () => {
    expect(matchCloudName('Cat.JPG', ['cat.jpg', 'Cat.JPG'])).toBe('Cat.JPG');
    expect(matchCloudName('100%.png', ['100~25.png'])).toBe('100~25.png');
  });

  it('否則找 NFC、小寫後相同的，只有一個才算', () => {
    expect(matchCloudName('Cat.JPG', ['cat.jpg', 'dog.jpg'])).toBe('cat.jpg');
    expect(matchCloudName('cat.jpg', ['CAT.JPG', 'Cat.jpg'])).toBeNull();
    expect(matchCloudName('é.png', ['é.png'])).toBe('é.png'); // NFD 對 NFC
    expect(matchCloudName('100%.PNG', ['100~25.png'])).toBe('100~25.png');
  });

  it('沒有、或名稱不安全時 null', () => {
    expect(matchCloudName('cat.jpg', [])).toBeNull();
    expect(matchCloudName('cat.jpg', ['dog.jpg', 'x~41.png'])).toBeNull();
    expect(matchCloudName('CON', ['CON'])).toBeNull();
    // 不是我們寫法的雲端檔名不拿來比
    expect(matchCloudName('a%.png', ['a%.png'])).toBeNull();
  });
});

describe('referencedGalleryNames（D2）', () => {
  it('卡池的單張圖片、圖庫、抽卡紀錄的圖片', () => {
    const data = {
      lotteryPrizes: {
        N: [
          { id: '1', type: 'text', content: 'gallery\\not-an-image.png' },
          { id: '2', type: 'image', content: 'gallery\\single.png' },
        ],
        R: [{ id: '3', type: 'image-pool', content: ['gallery\\p1.jpg', 'gallery/p2.jpg', 'C:\\pics\\abs.jpg', 'gallery\\single.png'], folderPath: 'D:/pics' }],
        SR: [null, 5, { type: 'image-pool', content: 'not-array' }, { type: 'image', content: 7 }],
        SSR: 'broken',
      },
      rewardHistory: [
        { prize: { type: 'image', content: 'gallery\\drawn.webp' } },
        { prize: { type: 'image', content: '\\\\server\\a.png' } },
        { prize: { type: 'text', content: 'gallery\\x.png' } },
        { prize: null },
        null,
      ],
    };
    expect(referencedGalleryNames(data)).toEqual(['single.png', 'p1.jpg', 'p2.jpg', 'drawn.webp']);
  });

  it('不安全的名稱照樣列出（由呼叫端分出 unsafe）', () => {
    expect(referencedGalleryNames({ lotteryPrizes: { N: [{ type: 'image', content: 'gallery\\CON.png' }] } })).toEqual(['CON.png']);
  });

  it('格式不對的資料不丟錯', () => {
    for (const bad of [null, undefined, 5, 'x', [], {}, { lotteryPrizes: null, rewardHistory: {} }]) {
      expect(referencedGalleryNames(bad)).toEqual([]);
    }
  });
});

describe('加密後的大小', () => {
  it('encryptedSize = n + 44，和實際的加密格式一致（電腦主程序和畫面兩種加密）', async () => {
    expect(ENCRYPTED_OVERHEAD_BYTES).toBe(SALT_LENGTH + IV_LENGTH + TAG_LENGTH);
    expect(encryptedSize(0)).toBe(44);
    expect(encryptedSize(1000)).toBe(1044);
    for (const n of [0, 1, 17, 1000]) {
      const plain = new Uint8Array(n).fill(7);
      expect((await encryptBuffer(plain, 'pw')).length).toBe(encryptedSize(n));
      expect((await encryptData(plain, 'pw')).byteLength).toBe(encryptedSize(n));
    }
  });

  it('大小不對時丟錯', () => {
    expect(() => encryptedSize(-1)).toThrow(RangeError);
    expect(() => encryptedSize(1.5)).toThrow(RangeError);
    expect(() => encryptedSize(Number.NaN)).toThrow(RangeError);
  });
});
