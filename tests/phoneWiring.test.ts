// 手機版第 5 階段 WP9 的接線：
// - 電腦版和瀏覽器永遠不載入手機的圖庫、備份程式（phoneGalleryPort.ts、phoneFullBackup.ts 和它們用的外掛型別檔）：
//   原始碼裡除了手機專用的檔，沒有人用一般 import 載入它們；getGallerySync() 在電腦、瀏覽器也不會動態載入
// - Android App：getGallerySync() 載入 phoneGalleryPort.ts，建出 platform 'phone' 的 port
// - 手機開機（createPhoneSync）時接上畫面顯示圖庫圖片的來源
// - MainActivity.java 登記了 LifeSyncGallery、LifeSyncBackup 兩個外掛（在 super.onCreate 之前）
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');

/** src 和 electron 底下所有 .ts／.tsx（相對路徑，用 / 分隔） */
function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (/\.tsx?$/.test(e.name)) out.push(rel);
    }
  };
  walk('src');
  walk('electron');
  return out;
}

/** 只在手機上載入的檔（它們互相 import 沒關係） */
const PHONE_ONLY = new Set([
  'src/platform/phoneGalleryPort.ts',
  'src/platform/phoneFullBackup.ts',
  'src/platform/phoneSync.ts',
  'src/platform/phoneSyncApi.ts',
  'src/platform/phoneSyncTransport.ts',
]);
const PHONE_MODULES = ['phoneGalleryPort', 'phoneFullBackup', 'galleryStorePlugin', 'backupZipPlugin', 'galleryCryptoPlugin'];

describe('電腦版和瀏覽器不載入手機的圖庫、備份程式', () => {
  it('除了手機專用的檔，沒有人用一般 import 載入它們（import type 編譯後就不見了，可以）', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      if (PHONE_ONLY.has(file)) continue;
      const text = read(file);
      for (const m of text.matchAll(/^import\s+(?!type\s)[^;]*?from\s+'([^']+)'/gms)) {
        if (PHONE_MODULES.some((name) => m[1].endsWith(`/${name}.ts`) || m[1].endsWith(`/${name}`))) offenders.push(`${file} → ${m[1]}`);
      }
      // 也不准用 export … from 轉出去
      for (const m of text.matchAll(/^export\s+(?!type\s)[^;]*?from\s+'([^']+)'/gms)) {
        if (PHONE_MODULES.some((name) => m[1].endsWith(`/${name}.ts`))) offenders.push(`${file} → ${m[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  describe('getGallerySync() 依平台動態載入', () => {
    afterEach(() => {
      vi.doUnmock('../src/platform/detect.ts');
      vi.doUnmock('../src/platform/desktopSync.ts');
      vi.doUnmock('../src/platform/phoneGalleryPort.ts');
      vi.doUnmock('../src/platform/phoneFullBackup.ts');
      vi.doUnmock('../src/platform/gallerySync.ts');
      vi.resetModules();
    });

    async function fresh(platform: 'electron' | 'browser' | 'capacitor') {
      vi.resetModules();
      const loaded = { phonePort: false, phoneBackup: false, created: [] as string[] };
      vi.doMock('../src/platform/detect.ts', () => ({ detectPlatform: () => platform }));
      vi.doMock('../src/platform/desktopSync.ts', () => ({ getDesktopSync: async () => ({ fake: 'controller' }) }));
      vi.doMock('../src/platform/phoneGalleryPort.ts', async (importOriginal) => {
        loaded.phonePort = true;
        return importOriginal();
      });
      vi.doMock('../src/platform/phoneFullBackup.ts', () => {
        loaded.phoneBackup = true;
        return {};
      });
      vi.doMock('../src/platform/gallerySync.ts', () => ({
        createGallerySync: ({ port }: { port: { platform: string } }) => {
          loaded.created.push(port.platform);
          return { attachToController: () => () => {} };
        },
      }));
      const mod = await import('../src/platform/gallerySyncInstance.ts');
      return { mod, loaded };
    }

    it('電腦版：載入電腦版的 port（WP8 前是 null），從來不載入手機的', async () => {
      const { mod, loaded } = await fresh('electron');
      expect(await mod.getGallerySync()).toBeNull();
      expect(loaded).toEqual({ phonePort: false, phoneBackup: false, created: [] });
    });

    it('瀏覽器模式：沒有圖庫同步，也不載入手機的', async () => {
      const { mod, loaded } = await fresh('browser');
      expect(await mod.getGallerySync()).toBeNull();
      expect(loaded).toEqual({ phonePort: false, phoneBackup: false, created: [] });
    });

    it('Android App：載入 phoneGalleryPort.ts，建出手機的圖庫同步', async () => {
      const { mod, loaded } = await fresh('capacitor');
      expect(await mod.getGallerySync()).not.toBeNull();
      expect(loaded.phonePort).toBe(true);
      expect(loaded.created).toEqual(['phone']);
    });
  });
});

describe('手機開機時接上圖庫圖片的顯示', () => {
  // 重新載入模組時 Capacitor 會警告外掛登記了兩次（測試才有），不用印出來
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.doUnmock('../src/platform/phoneGalleryPort.ts');
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('createPhoneSync() 呼叫 connectPhoneGallerySource 一次（控制器建不建得起來都一樣）', async () => {
    vi.resetModules();
    const connect = vi.fn();
    vi.doMock('../src/platform/phoneGalleryPort.ts', () => ({ connectPhoneGallerySource: connect }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { createPhoneSync } = await import('../src/platform/phoneSync.ts');
    await createPhoneSync();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    errors.mockRestore();
  });

  it('預設接到 galleryImages.ts 的 setPhoneGallerySource，來源包住 LifeSyncGallery.uriFor', async () => {
    vi.resetModules();
    const set = vi.fn();
    vi.doMock('../src/platform/galleryImages.ts', () => ({ setPhoneGallerySource: set }));
    const { connectPhoneGallerySource } = await import('../src/platform/phoneGalleryPort.ts');
    const uriFor = vi.fn(async () => ({ exists: true, size: 3, modifiedMs: 0, uri: 'file:///x/gallery/a.png' }));
    connectPhoneGallerySource(undefined, { uriFor });
    expect(set).toHaveBeenCalledTimes(1);
    const source = set.mock.calls[0][0] as { uriFor: (name: string) => Promise<unknown> };
    expect(await source.uriFor('a.png')).toEqual({ exists: true, size: 3, uri: 'file:///x/gallery/a.png' });
    expect(uriFor).toHaveBeenCalledWith({ name: 'a.png' });
    vi.doUnmock('../src/platform/galleryImages.ts');
  });
});

describe('MainActivity.java 登記兩個新外掛', () => {
  it('LifeSyncGallery（GalleryStorePlugin）、LifeSyncBackup（BackupZipPlugin）都在 super.onCreate 之前登記', () => {
    const java = read('android/app/src/main/java/com/lifesync/app/MainActivity.java');
    expect(java).toContain('import com.lifesync.app.gallery.GalleryStorePlugin;');
    expect(java).toContain('import com.lifesync.app.backup.BackupZipPlugin;');
    const superAt = java.indexOf('super.onCreate(savedInstanceState);');
    for (const cls of ['GalleryStorePlugin', 'BackupZipPlugin']) {
      const at = java.indexOf(`registerPlugin(${cls}.class);`);
      expect(at, cls).toBeGreaterThan(0);
      expect(at, cls).toBeLessThan(superAt);
    }
    // Kotlin 那邊的外掛名稱和 TS 的 registerPlugin 名稱對得上
    expect(read('android/app/src/main/java/com/lifesync/app/gallery/GalleryStorePlugin.kt')).toContain('@CapacitorPlugin(name = "LifeSyncGallery")');
    expect(read('android/app/src/main/java/com/lifesync/app/backup/BackupZipPlugin.kt')).toContain('@CapacitorPlugin(name = "LifeSyncBackup")');
    expect(read('src/platform/galleryStorePlugin.ts')).toContain("registerPlugin<LifeSyncGalleryPlugin>('LifeSyncGallery')");
    expect(read('src/platform/backupZipPlugin.ts')).toContain("registerPlugin<LifeSyncBackupPlugin>('LifeSyncBackup')");
  });
});
