// 電腦版的本機圖庫操作（GalleryLocalPort，src/platform/galleryTypes.ts）。
// 第 5 階段 WP8 才接上主程序的 sync-gallery IPC；在那之前一律回 null（圖庫同步不會啟動，電腦版行為不變）。

import type { GalleryLocalPort } from './galleryTypes.ts';

/** 電腦版的圖庫操作；還沒做好（或新同步沒打開）時回 null */
export function createDesktopGalleryPort(): GalleryLocalPort | null {
  return null;
}