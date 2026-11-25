// 圖片顯示不出來時，圖片位置上的提示文字（手機版第 5 階段，第 5 階段計畫的 D8、D12）。
// IpcImage（src/components/Shared/IpcImage.tsx）依圖庫同步的結果或錯誤代號選一句。
// 電腦版新同步沒打開時一律是原本的「載入失敗」，不會用到這裡其他的字。

import type { GalleryEnsureResult, GalleryErrorCode } from '../platform/galleryTypes.ts';

/** 圖片位置上會出現的字（D12 的五句、D8 的「點一下下載」，加上原本的「載入失敗」） */
export const IMAGE_PLACEHOLDER_TEXT = {
  /** 資料裡是電腦上的絕對路徑（C:\…、\\server\…、/…），這種圖片不同步 */
  desktopOnly: '這張圖片只在電腦上',
  /** 沒有網路、雲端暫時連不上 */
  offline: '連上網路後會自動下載',
  /** 這台和雲端都沒有（另一台還沒上傳） */
  notInCloud: '雲端上還沒有這張圖片（等另一台同步）',
  /** 太大，手機記憶體處理不了 */
  tooLarge: '這張圖片太大，手機開不了',
  /** 解密失敗 */
  decryptFailed: '解不開（主密碼不同或檔案壞了）',
  /** 用行動數據時，卡池預覽不自動下載，要點一下才下載 */
  tapToDownload: '點一下下載',
  /** 其他原因（原本就有的字） */
  failed: '載入失敗',
} as const;

/** 圖片顯示不出來的原因 */
export type ImageProblem = keyof typeof IMAGE_PLACEHOLDER_TEXT;

/** 圖庫同步「要一張圖」的結果（ensureLocal 失敗時的 reason）→ 原因 */
export function imageProblemFromEnsure(reason: Extract<GalleryEnsureResult, { ok: false }>['reason']): ImageProblem {
  switch (reason) {
    case 'offline':
      return 'offline';
    case 'notInCloud':
      return 'notInCloud';
    case 'tooLarge':
      return 'tooLarge';
    case 'decryptFailed':
      return 'decryptFailed';
    case 'metered':
      return 'tapToDownload';
    // 名稱不安全、圖庫同步沒開、其他錯誤：沒有更清楚的說法，照原本顯示「載入失敗」
    case 'unsafe':
    case 'disabled':
    case 'error':
    default:
      return 'failed';
  }
}

/** 圖庫的錯誤代號（GalleryErrorCode，含雲端的 SyncDavErrorCode）→ 原因 */
export function imageProblemFromErrorCode(code: GalleryErrorCode): ImageProblem {
  switch (code) {
    // 網路、雲端暫時忙：等連上再自動下載
    case 'NETWORK':
    case 'TIMEOUT':
    case 'TLS_ERROR':
    case 'RATE_LIMITED':
    case 'SERVER_ERROR':
      return 'offline';
    case 'NOT_FOUND':
      return 'notInCloud';
    case 'TOO_LARGE':
      return 'tooLarge';
    case 'DECRYPT_FAILED':
      return 'decryptFailed';
    default:
      return 'failed';
  }
}

/**
 * 原因 → 要顯示的字。
 * 電腦上（platform 'desktop'）只有網路、雲端還沒有、解不開這三種有專門的說法；
 * 「只在電腦上」「手機開不了」是手機才有的情況，在電腦上一律顯示「載入失敗」。
 */
export function imagePlaceholderText(problem: ImageProblem, platform: 'desktop' | 'phone' = 'phone'): string {
  if (platform === 'desktop' && (problem === 'desktopOnly' || problem === 'tooLarge')) return IMAGE_PLACEHOLDER_TEXT.failed;
  return IMAGE_PLACEHOLDER_TEXT[problem];
}

/** 這種原因過一陣子可能自己好（網路恢復、另一台上傳了），圖庫同步每做完一輪要再試一次 */
export function isRetryableImageProblem(problem: ImageProblem): boolean {
  return problem === 'offline' || problem === 'notInCloud' || problem === 'tapToDownload' || problem === 'failed';
}
