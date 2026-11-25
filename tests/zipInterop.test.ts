// 完整備份 zip 的兩邊互通（第 5 階段計畫 WP12、§5「interop both ways」）：
// 電腦（electron/backupZip.ts）做的 zip 手機（Kotlin 的 BackupZip.kt）讀得懂，反過來也一樣。
//
// 三個檔案：
// - android/app/src/test/resources/backup-zip/interop-spec.json：兩邊共用的「要放什麼」（資料、圖庫檔名、大小、內容的算法）。
//   由這個測試的 SPEC 產生；dataJson 是 backupDataJson(data) 的結果，Kotlin 匯出時直接用它（和畫面傳給外掛的一樣）。
// - android/app/src/test/resources/backup-zip/desktop-made.zip：電腦版照 spec 做的 zip，Kotlin 的 BackupZipInteropTest.kt 讀它。
// - tests/fixtures/backup-zip/phone-made.zip：Kotlin 照 spec 做的 zip（BackupZipInteropTest.kt 產生），這個測試讀它。
// 這個測試也會照 spec 重做一次電腦版的 zip，和存起來的 desktop-made.zip 比（時間欄位以外都要一樣），
// 確定存起來的檔案還是現在的程式做的。規則改了要重新產生：
//   UPDATE_BACKUP_ZIP_FIXTURE=1 npx vitest run tests/zipInterop.test.ts       （spec 和 desktop-made.zip）
//   npm run android:test（BackupZipInteropTest 會把 Kotlin 新做的放在 android/app/build/backup-zip-interop/phone-made.zip，
//   和存起來的不一樣時測試失敗並說明；確認沒問題後把它複製到 tests/fixtures/backup-zip/）
// 名稱刻意包含中文、空白、#、%、~，還有一個空檔案。只在系統暫存資料夾裡做事。

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { exportBackupZip, extractBackupGallery, readBackupZip } from '../electron/backupZip.ts';
import { backupDataJson, parseManifest } from '../src/shared/backupZip.ts';
import { isSafeGalleryName, referencedGalleryNames } from '../src/shared/galleryNames.ts';
import { makeTempDir, parseZipRaw, sha256Hex } from './backupZipFixtures.ts';
import type { RawParsedEntry } from './backupZipFixtures.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const ANDROID_RES = path.join(ROOT, 'android', 'app', 'src', 'test', 'resources', 'backup-zip');
const SPEC_FILE = path.join(ANDROID_RES, 'interop-spec.json');
const DESKTOP_MADE = path.join(ANDROID_RES, 'desktop-made.zip');
const PHONE_MADE = path.join(ROOT, 'tests', 'fixtures', 'backup-zip', 'phone-made.zip');
const UPDATE = process.env.UPDATE_BACKUP_ZIP_FIXTURE === '1';

interface SpecImage {
  name: string;
  bytes: number;
  /** 內容的算法：第 i 個位元組 = (seed * 131 + i * 7 + (i >> 8)) & 0xff（Kotlin 用同一個式子） */
  seed: number;
}

interface InteropSpec {
  createdAt: string;
  createdAtMs: number;
  data: Record<string, unknown>;
  dataJson: string;
  images: SpecImage[];
  /** 資料用到、但圖庫沒有的張數（電腦版匯出時自己算；Kotlin 匯出時照這個數字給，和畫面一樣） */
  missingReferencedImages: number;
}

const CREATED_AT = '2026-11-25T01:30:00.000Z';
const IMAGES: SpecImage[] = [
  { name: '貓咪 照片-0123456789abcdef.png', bytes: 70_001, seed: 1 },
  { name: '#1 第一張.jpg', bytes: 2_048, seed: 2 },
  { name: '100%.gif', bytes: 333, seed: 3 },
  { name: '~tilde~.webp', bytes: 1_000, seed: 4 },
  { name: 'a%23b ~7E.png', bytes: 17, seed: 5 },
  { name: '空的.png', bytes: 0, seed: 6 },
];

const DATA: Record<string, unknown> = {
  version: 1,
  lotteryTickets: 3,
  notes: [{ id: 'n1', title: '互通測試 ✍️', content: '「引號」\n換行\t和 \\ 反斜線 #%~', createdAt: CREATED_AT, updatedAt: CREATED_AT }],
  lotteryPrizes: {
    N: [{ id: 'p1', type: 'image-pool', folderPath: '相簿 2026-11-25', content: IMAGES.map((i) => `gallery\\${i.name}`) }],
    R: [{ id: 'p2', type: 'image', content: 'gallery\\只在資料裡.png' }],
  },
  // 有密碼的雲端設定：備份裡要拿掉（backupDataJson → toOutgoingData）
  cloudConfig: { url: 'https://dav.example.test/', username: 'me', password: 'secret-pass', masterPassword: 'secret-master', enabled: true },
};

function buildSpec(): InteropSpec {
  const have = new Set(IMAGES.map((i) => i.name));
  const missing = referencedGalleryNames(DATA).filter((n) => !have.has(n)).length;
  return { createdAt: CREATED_AT, createdAtMs: Date.parse(CREATED_AT), data: DATA, dataJson: backupDataJson(DATA), images: IMAGES, missingReferencedImages: missing };
}

function imageBytes(image: Pick<SpecImage, 'bytes' | 'seed'>): Buffer {
  const out = Buffer.alloc(image.bytes);
  for (let i = 0; i < image.bytes; i++) out[i] = (image.seed * 131 + i * 7 + (i >> 8)) & 0xff;
  return out;
}

const specText = (spec: InteropSpec) => JSON.stringify(spec, null, 2) + '\n';

let tmp: string;
beforeEach(async () => {
  tmp = await makeTempDir('zip-interop');
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

/** 照 spec 用電腦版的程式做一個 zip */
async function makeDesktopZip(spec: InteropSpec): Promise<string> {
  const gallery = path.join(tmp, 'src-gallery');
  await fs.mkdir(gallery, { recursive: true });
  for (const img of spec.images) await fs.writeFile(path.join(gallery, img.name), imageBytes(img));
  const target = path.join(tmp, 'desktop-made.zip');
  await exportBackupZip({ data: spec.data, galleryDir: gallery, targetPath: target, now: new Date(spec.createdAt), createdBy: 'desktop' });
  return target;
}

/** 時間欄位以外的每個欄位（DOS 時間跟著電腦的時區，不比） */
const withoutTimes = (entries: RawParsedEntry[]) =>
  entries.map(({ dosTime: _t, dosDate: _d, data, ...rest }) => ({ ...rest, sha256: sha256Hex(data), bytes: data.length }));

/** D15 的格式：順序、壓縮方式、UTF-8 旗標、沒有資料描述 */
function expectD15Layout(entries: RawParsedEntry[], spec: InteropSpec) {
  const sortedNames = spec.images.map((i) => i.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  expect(entries.map((e) => e.name)).toEqual(['manifest.json', 'lifesync-data.json', ...sortedNames.map((n) => `gallery/${n}`)]);
  for (const e of entries) {
    expect(e.flags & 0x0800, `${e.name} 要有 UTF-8 旗標`).toBe(0x0800);
    expect(e.flags & 0x0008, `${e.name} 不能有資料描述`).toBe(0);
    expect(e.local.flags).toBe(e.flags);
    expect(e.local.crc32).toBe(e.crc32);
    expect(e.local.size).toBe(e.size);
    expect(e.local.name).toBe(e.name);
    expect(e.method).toBe(e.name.endsWith('.json') ? 8 : 0);
  }
}

describe('互通用的 spec', () => {
  it('spec 檔是現在的程式算出來的（dataJson = backupDataJson(data)，名稱都能進備份）', async () => {
    const spec = buildSpec();
    for (const img of spec.images) expect(isSafeGalleryName(img.name), img.name).toBe(true);
    expect(spec.dataJson).not.toContain('secret-pass');
    expect(spec.dataJson).not.toContain('secret-master');
    if (UPDATE) {
      await fs.mkdir(ANDROID_RES, { recursive: true });
      await fs.writeFile(SPEC_FILE, specText(spec), 'utf8');
    }
    // 比內容不比文字（Git 在 Windows 上可能把換行改成 CRLF）
    expect(JSON.parse(await fs.readFile(SPEC_FILE, 'utf8')), '規則改了：UPDATE_BACKUP_ZIP_FIXTURE=1 重新產生').toEqual(JSON.parse(specText(spec)));
  });
});

describe('電腦版做的 zip（給 Kotlin 讀）', () => {
  it('存起來的 desktop-made.zip 和現在的程式照 spec 做出來的一樣（時間欄位以外）', async () => {
    const spec = buildSpec();
    const made = await makeDesktopZip(spec);
    if (UPDATE) await fs.copyFile(made, DESKTOP_MADE);
    const fresh = parseZipRaw(await fs.readFile(made));
    const saved = parseZipRaw(await fs.readFile(DESKTOP_MADE));
    expectD15Layout(saved.entries, spec);
    expect(withoutTimes(saved.entries)).toEqual(withoutTimes(fresh.entries));
    const manifest = JSON.parse(saved.entries[0].data.toString('utf8'));
    expect(manifest.createdBy).toBe('desktop');
    expect(manifest.missingReferencedImages).toBe(spec.missingReferencedImages);
    expect(saved.entries[1].data.toString('utf8')).toBe(spec.dataJson);
  });
});

describe('Kotlin 做的 zip（tests/fixtures/backup-zip/phone-made.zip）', () => {
  it('格式照 D15：順序、DEFLATE／STORED、UTF-8 旗標、沒有資料描述；manifest 是手機做的', async () => {
    const spec = buildSpec();
    const { entries } = parseZipRaw(await fs.readFile(PHONE_MADE));
    expectD15Layout(entries, spec);
    const parsed = parseManifest(JSON.parse(entries[0].data.toString('utf8')));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(spec.missingReferencedImages).toBe(1);
    expect(parsed.manifest).toMatchObject({ createdAt: spec.createdAt, createdBy: 'phone', missingReferencedImages: spec.missingReferencedImages });
    expect(entries[1].data.toString('utf8')).toBe(spec.dataJson);
  });

  it('電腦版讀得懂、解得出來：資料逐字相同、每張圖（含空檔案）內容相同、沒有略過或失敗', async () => {
    const spec = buildSpec();
    const read = await readBackupZip(PHONE_MADE);
    expect(read.dataJson).toBe(spec.dataJson);
    expect(read.manifest?.createdBy).toBe('phone');
    expect(read.problems).toEqual({ ignoredEntries: 0, badImages: 0 });
    expect(read.images.map((i) => i.name).sort()).toEqual(spec.images.map((i) => i.name).sort());
    const gallery = path.join(tmp, 'restored');
    const result = await extractBackupGallery(PHONE_MADE, gallery, { overwrite: false });
    expect(result).toMatchObject({ written: spec.images.length, skippedSame: 0, conflicts: [], failed: 0, ignored: 0, aborted: false });
    for (const img of spec.images) {
      const got = await fs.readFile(path.join(gallery, img.name));
      expect(sha256Hex(got), img.name).toBe(sha256Hex(imageBytes(img)));
    }
    // 再解一次：都一樣，全部略過（不覆蓋）
    const again = await extractBackupGallery(PHONE_MADE, gallery, { overwrite: false });
    expect(again).toMatchObject({ written: 0, skippedSame: spec.images.length, conflicts: [], failed: 0 });
  });

  it('兩邊做的 zip 內容相同：資料、圖片逐位元組相同，manifest 只有 createdBy 不一樣', async () => {
    const phone = parseZipRaw(await fs.readFile(PHONE_MADE)).entries;
    const desktop = parseZipRaw(await fs.readFile(DESKTOP_MADE)).entries;
    expect(phone.map((e) => e.name)).toEqual(desktop.map((e) => e.name));
    for (let i = 1; i < phone.length; i++) {
      expect(phone[i].data.equals(desktop[i].data), phone[i].name).toBe(true);
      expect(phone[i].crc32).toBe(desktop[i].crc32);
    }
    const phoneManifest = phone[0].data.toString('utf8');
    const desktopManifest = desktop[0].data.toString('utf8');
    expect(phoneManifest.replace('"createdBy": "phone"', '"createdBy": "desktop"')).toBe(desktopManifest);
  });
});

// 存起來的檔案本身要在（被 .gitignore 擋掉、或忘了加進去時這裡先失敗）
describe('互通的檔案都在專案裡', () => {
  it.each([SPEC_FILE, DESKTOP_MADE, PHONE_MADE])('%s', (file) => {
    expect(fsSync.existsSync(file)).toBe(true);
  });
});
