// src/platform/galleryStorePlugin.ts 的型別和常數要和原生端 GalleryStorePlugin.kt、GalleryStore.kt、GalleryImport.kt 一致。
// 原生端的行為由 android/app/src/test/.../gallery/ 的 JVM 測試測。
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  GALLERY_DATA_DIR,
  GALLERY_IMPORT_MAX_BYTES,
  GALLERY_PICK_MAX,
  GALLERY_SCRATCH_DIR,
  galleryStoreErrorCode,
} from '../src/platform/galleryStorePlugin.ts';

const root = path.resolve(import.meta.dirname, '..');
const galleryDir = path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'lifesync', 'app', 'gallery');
// 換行一律當成 LF：Windows 上 Git 可能把檔案取出成 CRLF
const read = (file: string) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const store = read(path.join(galleryDir, 'GalleryStore.kt'));
const importer = read(path.join(galleryDir, 'GalleryImport.kt'));
const plugin = read(path.join(galleryDir, 'GalleryStorePlugin.kt'));
const types = read(path.join(root, 'src', 'platform', 'galleryStorePlugin.ts'));

describe('LifeSyncGallery 外掛的型別和 Kotlin 一致', () => {
  it('錯誤代號相同', () => {
    const block = store.match(/object GalleryStoreErrorCode \{([\s\S]*?)\n\}/)?.[1] ?? '';
    const kotlinCodes = [...block.matchAll(/const val ([A-Z_]+) = "\1"/g)].map((m) => m[1]).sort();
    const tsCodes = [...(types.match(/export type GalleryStoreErrorCode =([\s\S]*?);/)?.[1] ?? '').matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]).sort();
    expect(kotlinCodes).toEqual(tsCodes);
    expect(kotlinCodes.length).toBeGreaterThan(10);
  });

  it('外掛名稱、上限、資料夾名稱相同', () => {
    expect(plugin).toContain('@CapacitorPlugin(name = "LifeSyncGallery")');
    expect(types).toContain("registerPlugin<LifeSyncGalleryPlugin>('LifeSyncGallery')");
    expect(plugin).toContain(`const val MAX_PICK = ${GALLERY_PICK_MAX}\n`);
    expect(GALLERY_IMPORT_MAX_BYTES).toBe(32 * 1024 * 1024);
    expect(importer).toContain('const val MAX_IMPORT_BYTES = 32L * 1024 * 1024');
    expect(store).toContain(`const val GALLERY_DIR = "${GALLERY_DATA_DIR}"`);
    expect(store).toContain(`const val SCRATCH_DIR = "${GALLERY_SCRATCH_DIR}"`);
  });

  it('importFromCache 只有測試版能用', () => {
    expect(plugin).toMatch(/fun importFromCache\(call: PluginCall\) \{\s+if \(BuildConfig\.FLAVOR != "dev"\)/);
  });

  it('清單有 ACCESS_NETWORK_STATE，沒有要儲存空間權限（相片挑選器不用）', () => {
    const manifest = read(path.join(root, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'));
    expect(manifest).toContain('<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />');
    expect(manifest).not.toMatch(/READ_MEDIA_IMAGES|READ_EXTERNAL_STORAGE/);
  });

  it('galleryStoreErrorCode 只認得這個外掛的代號', () => {
    expect(galleryStoreErrorCode({ code: 'TOO_LARGE' })).toBe('TOO_LARGE');
    expect(galleryStoreErrorCode({ code: 'AUTH_FAILED' })).toBeUndefined();
    expect(galleryStoreErrorCode(new Error('x'))).toBeUndefined();
    expect(galleryStoreErrorCode(null)).toBeUndefined();
  });
});
