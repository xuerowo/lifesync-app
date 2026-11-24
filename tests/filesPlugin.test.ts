// src/platform/filesPlugin.ts 的路徑規則要和原生端 DurableFiles.kt 一致（畫面端的假外掛、事先檢查都靠它）。
// Kotlin 端的同一組情況由 android/app/src/test/.../files/DurableFilesTest.kt 測。
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  FILES_MAX_SEGMENTS,
  FILES_PATH_SEGMENT,
  FILES_RESERVED_TOP_LEVEL,
  FILES_TEMP_NAME,
  filesErrorCode,
  isValidFilesPath,
} from '../src/platform/filesPlugin.ts';

const filesDir = path.resolve(import.meta.dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'lifesync', 'app', 'files');
const durableFiles = fs.readFileSync(path.join(filesDir, 'DurableFiles.kt'), 'utf8');
const filesPlugin = fs.readFileSync(path.join(filesDir, 'FilesPlugin.kt'), 'utf8');
const pluginTypes = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'platform', 'filesPlugin.ts'), 'utf8');

/** Kotlin 字串常值（只處理這裡用到的 \\ 跳脫） */
const kotlinRegex = (name: string): string => {
  const match = durableFiles.match(new RegExp(`val ${name} = Regex\\("((?:[^"\\\\]|\\\\.)*)"\\)`));
  if (!match) throw new Error(`Regex ${name} not found in DurableFiles.kt`);
  return match[1].replace(/\\\\/g, '\\');
};

describe('LifeSyncFiles 的路徑規則和 DurableFiles.kt 一致', () => {
  it('段數、每段的格式、暫存檔名、保留名稱、錯誤代號都相同', () => {
    expect(kotlinRegex('SEGMENT')).toBe(FILES_PATH_SEGMENT.source);
    expect(kotlinRegex('TEMP_FILE')).toBe(FILES_TEMP_NAME.source);
    expect(durableFiles).toMatch(new RegExp(`const val MAX_SEGMENTS = ${FILES_MAX_SEGMENTS}\\b`));
    expect(filesPlugin).toContain(`const val SECURE_DIR = "${FILES_RESERVED_TOP_LEVEL.identity[0]}"`);
    expect(filesPlugin).toContain('reservedTopLevel = setOf(SECURE_DIR)');
    expect(filesPlugin).toContain('@CapacitorPlugin(name = "LifeSyncFiles")');
    const kotlinCodes = [...durableFiles.matchAll(/const val ([A-Z_]+) = "\1"/g)].map((m) => m[1]).sort();
    const tsCodes = [...(pluginTypes.match(/export type FilesErrorCode =([\s\S]*?);/)?.[1] ?? '').matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]).sort();
    expect(kotlinCodes).toEqual(tsCodes);
    expect(kotlinCodes.length).toBeGreaterThan(4);
  });

  it('接受一般的檔名與 3 段以內的路徑', () => {
    for (const p of ['lifesync-data.json', 'backups/lifesync-data.2026-11-25.json', 'a/b/c', 'x'.repeat(128), 'A.b_c-d', '9', 'x.lsw-1.tmpx', 'secured/x']) {
      expect(isValidFilesPath('identity', p), p).toBe(true);
    }
    expect(isValidFilesPath('data', 'secure/x')).toBe(true);
  });

  it('拒絕奇怪的名稱、跑出資料夾的路徑、暫存檔名、保留資料夾', () => {
    const bad = [
      '', '/', '/abs.json', 'a//b.json', 'a/', './a.json', '../a.json', 'a/../b.json', '..', '.',
      '.hidden', '-dash.json', '_under.json', 'a b.json', 'a\\b.json', 'C:x.json', 'a:b', '資料.json', 'a\u0000.json',
      'a/b/c/d.json', 'x'.repeat(129), 'x.json.lsw-12.tmp', 'dir/y.lsw-0.tmp', 'secure/cloud.json', 'secure',
    ];
    for (const p of bad) expect(isValidFilesPath('identity', p), JSON.stringify(p)).toBe(false);
    expect(isValidFilesPath('data', '', true)).toBe(true);
  });

  it('filesErrorCode 只認得這個外掛的代號', () => {
    expect(filesErrorCode({ code: 'NO_SPACE', message: 'x' })).toBe('NO_SPACE');
    expect(filesErrorCode({ code: 'AUTH_FAILED' })).toBeUndefined();
    expect(filesErrorCode(new Error('x'))).toBeUndefined();
    expect(filesErrorCode(null)).toBeUndefined();
  });
});
