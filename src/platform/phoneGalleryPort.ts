// 手機版的本機圖庫操作（GalleryLocalPort，src/platform/galleryTypes.ts）。
// 第 5 階段 WP9 才接上 GalleryCrypto、WebDav 和 LifeSyncGallery 外掛；在那之前一律回 null（圖庫同步不會啟動）。

import type { GalleryLocalPort } from './galleryTypes.ts';

/** 手機版的圖庫操作；還沒做好時回 null */
export function createPhoneGalleryPort(): GalleryLocalPort | null {
  return null;
}