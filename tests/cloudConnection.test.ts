// electron/cloudConnection.ts：從資料檔讀用戶的雲端設定（「清掉沒用到的圖片」用）。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CleanupConfigError, readUserCloudConnection } from '../electron/cloudConnection.ts';

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-cloud-connection-'));
  file = path.join(dir, 'lifesync-data.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('readUserCloudConnection', () => {
  it('讀網址、使用者名稱（去掉前後空白），應用程式密碼用 decrypt 解開；不讀主密碼', () => {
    fs.writeFileSync(file, `\uFEFF${JSON.stringify({ cloudConfig: { url: ' https://dav.example.test/ ', username: ' u ', password: 'ENC', masterPassword: 'secret' } })}`);
    const decrypt = vi.fn((s: string) => `plain-${s}`);
    expect(readUserCloudConnection(file, decrypt)).toEqual({ url: 'https://dav.example.test/', username: 'u', password: 'plain-ENC' });
    expect(decrypt).toHaveBeenCalledWith('ENC');
  });

  it('沒有資料檔、欄位沒填、解不開、解出空字串：CLOUD_CONFIG_MISSING', () => {
    const decrypt = (s: string) => s;
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        expect(error).toBeInstanceOf(CleanupConfigError);
        return (error as CleanupConfigError).code;
      }
      return 'no error';
    };
    expect(code(() => readUserCloudConnection(file, decrypt))).toBe('CLOUD_CONFIG_MISSING');
    fs.writeFileSync(file, JSON.stringify({ cloudConfig: { url: 'https://x.test/', username: '', password: 'p' } }));
    expect(code(() => readUserCloudConnection(file, decrypt))).toBe('CLOUD_CONFIG_MISSING');
    fs.writeFileSync(file, JSON.stringify({ cloudConfig: { url: 'https://x.test/', username: 'u', password: 'p' } }));
    expect(code(() => readUserCloudConnection(file, () => { throw new Error('bad'); }))).toBe('CLOUD_CONFIG_MISSING');
    expect(code(() => readUserCloudConnection(file, () => ''))).toBe('CLOUD_CONFIG_MISSING');
    fs.writeFileSync(file, '{ broken');
    expect(code(() => readUserCloudConnection(file, decrypt))).toBe('CLOUD_CONFIG_MISSING');
  });
});
