// src/platform/backupZipPlugin.ts 和原生端（android/.../backup/）要對得上：錯誤代號、zip 的上限和固定名稱。
// zip 本身的讀寫由 android/app/src/test/.../backup/BackupZipTest.kt 測。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { backupZipErrorCode } from '../src/platform/backupZipPlugin.ts';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  DATA_ENTRY,
  GALLERY_ENTRY_PREFIX,
  MANIFEST_ENTRY,
  MAX_DATA_BYTES,
  MAX_IMAGE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_ZIP_ENTRIES,
} from '../src/shared/backupZip.ts';

const backupDir = path.resolve(import.meta.dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'lifesync', 'app', 'backup');
// 換行一律換成 \n（core.autocrlf 打開時 Git 取出來的是 CRLF）
const read = (p: string) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const zipStreams = read(path.join(backupDir, 'ZipStreams.kt'));
const rules = read(path.join(backupDir, 'BackupRules.kt'));
const pluginTypes = read(path.resolve(import.meta.dirname, '..', 'src', 'platform', 'backupZipPlugin.ts'));

describe('LifeSyncBackup 外掛和 Kotlin 一致', () => {
  it('Kotlin 的 BackupErrorCode 每一個都是 TypeScript 認得的代號，反過來也是', () => {
    const block = zipStreams.slice(zipStreams.indexOf('object BackupErrorCode'), zipStreams.indexOf('class BackupZipException'));
    const kotlinCodes = [...block.matchAll(/const val (\w+) = "(\w+)"/g)].map((m) => {
      expect(m[1]).toBe(m[2]);
      return m[2];
    });
    expect(kotlinCodes.length).toBe(12);
    for (const code of kotlinCodes) expect(backupZipErrorCode({ code })).toBe(code);
    const tsCodes = [...pluginTypes.slice(pluginTypes.indexOf('BACKUP_ZIP_ERROR_CODES')).matchAll(/^ {2}'(\w+)',$/gm)].map((m) => m[1]);
    expect(new Set(tsCodes)).toEqual(new Set(kotlinCodes));
    expect(backupZipErrorCode({ code: 'NEW_SYNC_DISABLED' })).toBeUndefined();
    expect(backupZipErrorCode(new Error('x'))).toBeUndefined();
    expect(backupZipErrorCode(null)).toBeUndefined();
  });

  it('固定名稱和上限和 src/shared/backupZip.ts 相同', () => {
    const str = (name: string) => rules.match(new RegExp(`const val ${name} = "([^"]*)"`))?.[1];
    const num = (name: string) => {
      const m = rules.match(new RegExp(`const val ${name} = ([^\\n]+)`));
      if (!m) throw new Error(`${name} not found`);
      const expr = m[1].replace(/L\b/g, '').replace(/0x([0-9a-f]+)/gi, (_, h: string) => String(parseInt(h, 16)));
      return expr.split('*').reduce((a, b) => a * Number(b.trim()), 1);
    };
    expect(str('BACKUP_FORMAT')).toBe(BACKUP_FORMAT);
    expect(str('MANIFEST_ENTRY')).toBe(MANIFEST_ENTRY);
    expect(str('DATA_ENTRY')).toBe(DATA_ENTRY);
    expect(str('GALLERY_ENTRY_PREFIX')).toBe(GALLERY_ENTRY_PREFIX);
    expect(num('BACKUP_VERSION')).toBe(BACKUP_VERSION);
    expect(num('MAX_DATA_BYTES')).toBe(MAX_DATA_BYTES);
    expect(num('MAX_IMAGE_BYTES')).toBe(MAX_IMAGE_BYTES);
    expect(num('MAX_MANIFEST_BYTES')).toBe(MAX_MANIFEST_BYTES);
    expect(num('MAX_ZIP_ENTRIES')).toBe(MAX_ZIP_ENTRIES);
  });
});
