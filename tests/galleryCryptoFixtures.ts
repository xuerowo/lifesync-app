// 產生「電腦版加密、Android 解密」的相容性測試檔（Android 的 GalleryCrypto 外掛要能解開電腦版做的加密檔）。
//   node tests/galleryCryptoFixtures.ts
// 輸出到 android/app/src/test/resources/gallery-crypto/：
// - 用 electron/galleryCrypto.ts（電腦版上傳圖庫用的程式）和 src/utils/crypto.ts（資料檔、雲端備份）加密的檔案
// - fixtures.json：每個檔案的測試密碼、原始內容的 SHA-256
// 內容全是這裡產生的假資料（一張小小的合成 PNG 和隨機位元組），密碼也是只給這些測試檔用的測試值。
// 每次執行 salt、iv 都是新的，所以加密檔會變；原始內容（.png、.bin）固定不變。
// android-made.png.e2ee 是在 Android 模擬器上用外掛加密後拉回來的（反方向的測試檔），這個腳本不會動它。
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { encryptBuffer } from '../electron/galleryCrypto.ts';
import { encryptData } from '../src/utils/crypto.ts';

export const FIXTURE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'android', 'app', 'src', 'test', 'resources', 'gallery-crypto');

/** 只給測試檔用的密碼（不是任何人的真實密碼） */
export const FIXTURE_PASSWORD = 'fixture-only-test-password';
/** 中文、emoji、重音字母：確認兩邊都用 UTF-8 把密碼轉成位元組 */
export const FIXTURE_UNICODE_PASSWORD = '測試用密碼-fixture-🔐-é';

export interface FixtureEntry {
  /** 加密檔 */
  file: string;
  /** 原始內容的檔案（空內容時是 null） */
  plain: string | null;
  password: string;
  /** 原始內容的 SHA-256（十六進位） */
  sha256: string;
  /** 誰做的加密檔 */
  madeBy: 'electron/galleryCrypto.ts' | 'src/utils/crypto.ts' | 'android GalleryCrypto plugin';
}

const sha256 = (data: Uint8Array) => crypto.createHash('sha256').update(data).digest('hex');

/** 一張 32×32 的合成 PNG（漸層），不需要任何圖片套件 */
export function syntheticPng(size = 32): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // 每個顏色 8 位元
  header[9] = 2; // RGB
  const rows: Buffer[] = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 3);
    for (let x = 0; x < size; x++) {
      row[1 + x * 3] = Math.round((x / (size - 1)) * 255);
      row[2 + x * 3] = Math.round((y / (size - 1)) * 255);
      row[3 + x * 3] = 160;
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 固定的「隨機」位元組（每次產生都一樣，原始內容檔才不會一直變） */
export function fixedBytes(length: number): Buffer {
  const out = Buffer.alloc(length);
  let block = Buffer.from('lifesync gallery crypto fixture');
  for (let offset = 0; offset < length; offset += block.length) {
    block = crypto.createHash('sha256').update(block).digest();
    block.copy(out, offset, 0, Math.min(block.length, length - offset));
  }
  return out;
}

async function main() {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const write = (name: string, data: Uint8Array) => fs.writeFileSync(path.join(FIXTURE_DIR, name), data);

  const png = syntheticPng();
  const bytes = fixedBytes(3000);
  const json = JSON.stringify({ synthetic: true, note: '合成的測試資料', items: [1, 2, 3] });
  write('synthetic.png', png);
  write('fixed.bin', bytes);
  write('data.json', Buffer.from(json, 'utf8'));

  const entries: FixtureEntry[] = [];
  const add = async (file: string, plain: string | null, content: Uint8Array, password: string, madeBy: FixtureEntry['madeBy']) => {
    const encrypted = madeBy === 'src/utils/crypto.ts'
      ? new Uint8Array(await encryptData(Buffer.from(content).toString('utf8'), password))
      : await encryptBuffer(content, password);
    write(file, encrypted);
    entries.push({ file, plain, password, sha256: sha256(content), madeBy });
  };
  await add('desktop-synthetic.png.e2ee', 'synthetic.png', png, FIXTURE_PASSWORD, 'electron/galleryCrypto.ts');
  await add('desktop-fixed.bin.e2ee', 'fixed.bin', bytes, FIXTURE_PASSWORD, 'electron/galleryCrypto.ts');
  await add('desktop-unicode-password.bin.e2ee', 'fixed.bin', bytes, FIXTURE_UNICODE_PASSWORD, 'electron/galleryCrypto.ts');
  await add('desktop-empty.e2ee', null, Buffer.alloc(0), FIXTURE_PASSWORD, 'electron/galleryCrypto.ts');
  await add('desktop-data.json.e2ee', 'data.json', Buffer.from(json, 'utf8'), FIXTURE_UNICODE_PASSWORD, 'src/utils/crypto.ts');

  // 保留之前從模擬器拉回來的 Android 加密檔的紀錄
  const manifestPath = path.join(FIXTURE_DIR, 'fixtures.json');
  const previous: FixtureEntry[] = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : [];
  entries.push(...previous.filter((e) => e.madeBy === 'android GalleryCrypto plugin'));
  fs.writeFileSync(manifestPath, JSON.stringify(entries, null, 2) + '\n');
  console.log(`已寫入 ${entries.length} 筆到 ${FIXTURE_DIR}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
