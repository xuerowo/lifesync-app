import { describe, it, expect, vi } from 'vitest';
import { createGallerySyncInstance } from '../src/platform/gallerySyncInstance.ts';
import type { GallerySyncInstanceDeps } from '../src/platform/gallerySyncInstance.ts';
import type { GalleryLocalPort, GallerySync } from '../src/platform/galleryTypes.ts';
import type { SyncController } from '../src/platform/desktopSync.ts';
import { createDesktopGalleryPort } from '../src/platform/desktopGalleryPort.ts';
import { createPhoneGalleryPort } from '../src/platform/phoneGalleryPort.ts';
import { createDesktopFullBackup } from '../src/platform/desktopFullBackup.ts';
import { createPhoneFullBackup } from '../src/platform/phoneFullBackup.ts';

const fakeController = {} as SyncController;
const fakePort = { platform: 'desktop' } as GalleryLocalPort;
const fakeSync = { getStatus: () => null } as unknown as GallerySync;

const deps = (over: Partial<GallerySyncInstanceDeps> = {}): GallerySyncInstanceDeps => ({
  getController: vi.fn(async () => fakeController),
  platform: () => 'electron',
  loadPort: vi.fn(async () => fakePort),
  createSync: vi.fn(async () => fakeSync),
  ...over,
});

describe('圖庫同步只有一個（gallerySyncInstance）', () => {
  it('新同步沒打開（沒有控制器）→ null，也不載入圖庫的程式', async () => {
    const d = deps({ getController: vi.fn(async () => null) });
    const inst = createGallerySyncInstance(d);
    expect(await inst.get()).toBeNull();
    expect(inst.current()).toBeNull();
    expect(d.loadPort).not.toHaveBeenCalled();
    expect(d.createSync).not.toHaveBeenCalled();
  });

  it('這個平台沒有圖庫操作 → null', async () => {
    const d = deps({ loadPort: vi.fn(async () => null) });
    const inst = createGallerySyncInstance(d);
    expect(await inst.get()).toBeNull();
    expect(d.createSync).not.toHaveBeenCalled();
  });

  it('建好之後都回同一個；current() 不會觸發建立', async () => {
    const d = deps();
    const inst = createGallerySyncInstance(d);
    expect(inst.current()).toBeNull();
    expect(d.getController).not.toHaveBeenCalled();
    const [a, b] = await Promise.all([inst.get(), inst.get()]);
    expect(a).toBe(fakeSync);
    expect(b).toBe(fakeSync);
    expect(inst.current()).toBe(fakeSync);
    expect(d.getController).toHaveBeenCalledTimes(1);
    expect(d.loadPort).toHaveBeenCalledWith('electron');
    expect(d.createSync).toHaveBeenCalledWith(fakeController, fakePort);
  });

  it('建立失敗 → null（不丟錯）', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const inst = createGallerySyncInstance(deps({ createSync: vi.fn(async () => { throw new Error('boom'); }) }));
    expect(await inst.get()).toBeNull();
    expect(inst.current()).toBeNull();
    error.mockRestore();
  });

  it('手機的實作還沒做好、回 null（第 5 階段 WP9 才接上）', () => {
    expect(createPhoneGalleryPort()).toBeNull();
    expect(createPhoneFullBackup()).toBeNull();
  });

  it('電腦的實作在沒有 electronAPI（不在 Electron 裡）時回 null', () => {
    expect(createDesktopGalleryPort()).toBeNull();
    expect(createDesktopFullBackup()).toBeNull();
  });
});
