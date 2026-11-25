// 整個 App 只有一個圖庫同步（GallerySync，src/platform/galleryTypes.ts），在這裡建立、拿取。
// - 新同步沒打開（getDesktopSync() 是 null，電腦安裝版預設如此）→ 永遠是 null，圖庫的程式一個都不載入。
// - 有控制器時，依平台動態載入 desktopGalleryPort.ts 或 phoneGalleryPort.ts；port 是 null（還沒做好）→ null。
// - 協調者是 gallerySync.ts（也是動態載入）；建好就接上控制器（資料同步成功後跑一輪），手機另外接上 App 的 pause／resume。
// 畫面的 IpcImage 等地方之後用 currentGallerySync()（不用等）判斷有沒有圖庫同步；沒有時照原本的方式顯示。

import { detectPlatform } from './detect.ts';
import type { PlatformKind } from './detect.ts';
import type { SyncController } from './desktopSync.ts';
import type { GalleryAppEventSource } from './gallerySync.ts';
import type { GalleryLocalPort, GallerySync } from './galleryTypes.ts';

/** 建立圖庫同步要用到的東西（測試時換成假的） */
export interface GallerySyncInstanceDeps {
  /** 新同步的控制器；沒開時 null */
  getController: () => Promise<SyncController | null>;
  platform: () => PlatformKind;
  /** 這個平台的本機圖庫操作；不支援或還沒做好時 null */
  loadPort: (platform: PlatformKind) => Promise<GalleryLocalPort | null>;
  /** 建立協調者 */
  createSync: (controller: SyncController, port: GalleryLocalPort) => Promise<GallerySync | null>;
}

export interface GallerySyncInstance {
  /** 圖庫同步（沒有時 null）；第一次呼叫時建立，之後都回同一個 */
  get(): Promise<GallerySync | null>;
  /** 已經建立好的圖庫同步；還沒建立完或沒有時 null（不會觸發建立） */
  current(): GallerySync | null;
}

export function createGallerySyncInstance(deps: GallerySyncInstanceDeps): GallerySyncInstance {
  let shared: Promise<GallerySync | null> | null = null;
  let ready: GallerySync | null = null;
  const build = async (): Promise<GallerySync | null> => {
    const controller = await deps.getController();
    if (!controller) return null;
    const port = await deps.loadPort(deps.platform());
    if (!port) return null;
    return deps.createSync(controller, port);
  };
  return {
    get() {
      shared ??= build()
        .then((sync) => (ready = sync))
        // 圖庫同步建不起來不影響其他功能（資料同步、顯示圖片照舊）
        .catch((e: unknown) => {
          console.error('[gallerySync] 建立失敗:', e);
          return null;
        });
      return shared;
    },
    current: () => ready,
  };
}

const defaultDeps: GallerySyncInstanceDeps = {
  getController: () => import('./desktopSync.ts').then((m) => m.getDesktopSync()),
  platform: () => detectPlatform(),
  async loadPort(platform) {
    if (platform === 'capacitor') return (await import('./phoneGalleryPort.ts')).createPhoneGalleryPort();
    if (platform === 'electron') return (await import('./desktopGalleryPort.ts')).createDesktopGalleryPort();
    // 瀏覽器模式（開發用）沒有圖庫同步
    return null;
  },
  async createSync(controller, port) {
    const { createGallerySync } = await import('./gallerySync.ts');
    const lifecycle = port.platform === 'phone' ? await capacitorLifecycle() : null;
    const sync = createGallerySync({ controller, port, lifecycle });
    sync.attachToController();
    return sync;
  },
};

/** 手機 App 的 pause／resume（只在手機動態載入 @capacitor/app；接不上時不接，只是進背景時不會提早停） */
async function capacitorLifecycle(): Promise<{ onPause: GalleryAppEventSource; onResume: GalleryAppEventSource } | null> {
  try {
    const { App } = await import('@capacitor/app');
    const source =
      (event: 'pause' | 'resume'): GalleryAppEventSource =>
      (listener) => {
        let removed = false;
        let remove: (() => Promise<void>) | null = null;
        (event === 'pause' ? App.addListener('pause', listener) : App.addListener('resume', listener)).then(
          (h) => {
            if (removed) void h.remove();
            else remove = () => h.remove();
          },
          (e: unknown) => console.error(`[gallerySync] 接不上 App 的 ${event} 事件:`, e),
        );
        return () => {
          removed = true;
          if (remove) void remove();
        };
      };
    return { onPause: source('pause'), onResume: source('resume') };
  } catch (e) {
    console.error('[gallerySync] 載入不了 @capacitor/app:', e);
    return null;
  }
}

const instance = createGallerySyncInstance(defaultDeps);

/** 圖庫同步（新同步沒打開、或這個平台還沒有時是 null）；第一次呼叫時建立 */
export const getGallerySync = (): Promise<GallerySync | null> => instance.get();

/** 已經建立好的圖庫同步；還沒建立完或沒有時 null（不會觸發建立） */
export const currentGallerySync = (): GallerySync | null => instance.current();
