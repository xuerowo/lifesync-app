// 電腦版和 Android 的圖庫加密檔互通（手機同步設計第 8 節「加密」）。
// 測試檔在 android/app/src/test/resources/gallery-crypto/（tests/galleryCryptoFixtures.ts 產生），
// Android 那一邊的測試是 android/app/src/test/java/com/lifesync/app/gallery/GalleryCryptoTest.kt，讀的是同一批檔案。
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { decryptBuffer, IV_LENGTH, SALT_LENGTH, TAG_LENGTH } from '../electron/galleryCrypto.ts';
import { FIXTURE_DIR, fixedBytes, syntheticPng, type FixtureEntry } from './galleryCryptoFixtures.ts';

const sha256 = (data: Uint8Array) => crypto.createHash('sha256').update(data).digest('hex');
const read = (name: string) => fs.readFileSync(path.join(FIXTURE_DIR, name));
const fixtures: FixtureEntry[] = JSON.parse(read('fixtures.json').toString('utf8'));

describe('圖庫加密檔：電腦版和 Android 互通', () => {
  it('測試檔齊全：電腦版做的、Android 外掛做的都有，也有非 ASCII 的密碼', () => {
    const madeBy = new Set(fixtures.map((f) => f.madeBy));
    expect(madeBy).toEqual(new Set(['electron/galleryCrypto.ts', 'src/utils/crypto.ts', 'android GalleryCrypto plugin']));
    expect(fixtures.some((f) => /[^\x20-\x7e]/.test(f.password))).toBe(true);
    // 測試檔要小（公開的儲存庫）
    for (const f of fixtures) expect(read(f.file).length).toBeLessThan(16 * 1024);
  });

  it.each(fixtures.map((f) => [f.file, f] as const))('%s 用電腦版的 decryptBuffer 解得開，內容正確', async (_name, fixture) => {
    const encrypted = read(fixture.file);
    const plain = await decryptBuffer(encrypted, fixture.password);
    expect(sha256(plain)).toBe(fixture.sha256);
    if (fixture.plain) expect(plain.equals(read(fixture.plain))).toBe(true);
    expect(encrypted.length).toBe(SALT_LENGTH + IV_LENGTH + plain.length + TAG_LENGTH);
  });

  it('Android 做的加密檔：主密碼錯誤時電腦版解不開', async () => {
    const android = fixtures.find((f) => f.madeBy === 'android GalleryCrypto plugin');
    expect(android).toBeDefined();
    await expect(decryptBuffer(read(android!.file), android!.password + 'x')).rejects.toThrow();
  });

  it('原始內容可以重新產生（重跑產生腳本時 Android 做的那份仍然對得上）', () => {
    expect(syntheticPng().equals(read('synthetic.png'))).toBe(true);
    expect(fixedBytes(3000).equals(read('fixed.bin'))).toBe(true);
  });
});
