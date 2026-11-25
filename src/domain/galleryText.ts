// 設定頁「雲端圖庫」卡片和完整備份匯出前提示的白話文字（手機版第 5 階段 WP11，第 5 階段計畫 D9、D18）。
// 卡片顯示圖庫同步（src/platform/gallerySync.ts）的狀態：還有幾張等著上傳、這台少了幾張、有問題的圖片。
// 手機另外有「下載全部圖片」（只在 Wi-Fi 等不計流量的網路）和「連上 Wi-Fi 時自動下載全部圖片」的開關（預設關）。

import type { GalleryDownloadAllStatus, GallerySyncStatus } from '../platform/galleryTypes.ts';
import { IMAGE_PLACEHOLDER_TEXT } from './imagePlaceholderText.ts';

export type GalleryTextPlatform = 'desktop' | 'phone';

export type GalleryTone = 'ok' | 'info' | 'warning' | 'error';

export interface GalleryLine {
  tone: GalleryTone;
  text: string;
}

const MB = 1024 * 1024;
/** 不換行空白 */
const NBSP = '\u00a0';

/** 位元組 → 「3.4 MB」「1.2 GB」這種說法（很小時說「不到 0.1 MB」）。數字和單位中間是不換行空白，窄螢幕上才不會把「MB」單獨擠到下一行 */
export function sizeText(bytes: number): string {
  const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (n === 0) return `0${NBSP}MB`;
  if (n < 0.1 * MB) return `不到 0.1${NBSP}MB`;
  if (n >= 1024 * MB) return `${Math.round((n / (1024 * MB)) * 10) / 10}${NBSP}GB`;
  if (n >= 100 * MB) return `${Math.round(n / MB)}${NBSP}MB`;
  return `${Math.round((n / MB) * 10) / 10}${NBSP}MB`;
}

/** 「約 3.4 MB」；很小時只說「不到 0.1 MB」（不會變成「約 不到 0.1 MB」） */
export function approxSizeText(bytes: number): string {
  const s = sizeText(bytes);
  return s.startsWith('不到') ? s : `約 ${s}`;
}

/** 「下載全部圖片」要多留給手機用的空間（和 gallerySync.ts 的 DOWNLOAD_ALL_SPACE_MARGIN_BYTES 一樣） */
const SPACE_MARGIN_TEXT = `200${NBSP}MB`;

export const GALLERY_CARD_TITLE = '雲端圖庫';

export const GALLERY_CARD_HINT: Record<GalleryTextPlatform, string> = {
  phone:
    '抽卡獎品用到的圖片會自動加密後放到雲端，電腦和手機互相補上對方缺的圖片；不會刪掉或蓋掉任何一張已經有的圖片。' +
    '手機上缺的圖片要看的時候才下載，也可以在 Wi-Fi 下一次全部下載。',
  desktop:
    '抽卡獎品用到的圖片會自動加密後放到雲端，電腦和手機互相補上對方缺的圖片；不會刪掉或蓋掉任何一張已經有的圖片。' +
    '這台缺的圖片會在背景自動下載，一次一張。',
};

/** 圖庫同步還沒建好（新同步還在準備、雲端還沒設定好） */
export const GALLERY_NOT_READY_TEXT = '圖庫同步還沒開始：要先設定好雲端、同步成功一次，才會開始同步圖片。';

/** 「這台」的說法 */
const here = (platform: GalleryTextPlatform) => (platform === 'phone' ? '這支手機' : '這台電腦');

/** 上次檢查的時間（今天只寫時間，其他天寫日期） */
export function lastPassText(at: number, now: number = Date.now()): string {
  const d = new Date(at);
  const today = new Date(now);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return sameDay ? `今天 ${hm}` : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** 圖庫同步上次的錯誤 → 白話（帳號密碼、雲端滿了有專門的說法，其他的當成暫時連不上） */
function lastErrorText(error: NonNullable<GallerySyncStatus['lastError']>, platform: GalleryTextPlatform): string {
  switch (error.code) {
    case 'AUTH_FAILED':
      return platform === 'phone'
        ? '雲端的使用者名稱或應用程式密碼不對，圖庫同步停了。請到上面的「雲端設定」改好，同步成功後會自動繼續。'
        : '雲端的使用者名稱或應用程式密碼不對，圖庫同步停了。改好雲端設定、同步成功後會自動繼續。';
    case 'INSUFFICIENT_STORAGE':
      return '雲端的空間滿了，圖片傳不上去。請到雲端硬碟的網站清出一些空間，之後會自動再試。';
    case 'NETWORK':
    case 'TIMEOUT':
    case 'TLS_ERROR':
    case 'RATE_LIMITED':
    case 'SERVER_ERROR':
      return '上次連不上雲端（或雲端太忙），圖片還沒同步完，等一下會自動再試。';
    default:
      return `上次圖庫同步沒有做完，之後會再試。（技術細節：${error.code}：${error.message}）`;
  }
}

/**
 * 卡片上的狀態，一行一句（最重要的放前面）：
 * 正在做什麼、還有幾張等著上傳、這台少了幾張（手機附大約大小）、有問題的圖片、上次的錯誤、都好了。
 */
export function galleryStatusLines(status: GallerySyncStatus, platform: GalleryTextPlatform, now: number = Date.now()): GalleryLine[] {
  const lines: GalleryLine[] = [];
  const stopped = status.state === 'stopped';
  if (status.state === 'running') lines.push({ tone: 'info', text: '正在同步圖庫……' });
  if (status.state === 'disabled') {
    lines.push({
      tone: 'info',
      text: platform === 'phone' ? '圖庫同步暫時沒在運作（App 在背景、或雲端同步還沒成功），回到 App、同步成功後會繼續。' : GALLERY_NOT_READY_TEXT,
    });
  }

  if (status.pendingUploads > 0) lines.push({ tone: 'info', text: `還有 ${status.pendingUploads} 張等著上傳` });
  if (status.missingLocal > 0) {
    const bytes = status.downloadAll?.remainingBytes ?? 0;
    const size = platform === 'phone' && bytes > 0 ? `（${approxSizeText(bytes)}）` : '';
    const how = platform === 'phone' ? '，要看的時候會自動下載' : '，會在背景自動下載';
    lines.push({ tone: 'info', text: `這台少了 ${status.missingLocal} 張${size}${how}` });
  }
  if (status.missingEverywhere > 0) {
    lines.push({ tone: 'warning', text: `有 ${status.missingEverywhere} 張資料用到的圖片，${here(platform)}和雲端都沒有（等另一台同步上來）` });
  }
  if (status.unsafe > 0) {
    lines.push({ tone: 'warning', text: `有 ${status.unsafe} 張圖片的檔名有問題（例如結尾是點或空白），不能同步` });
  }
  if (status.tooLarge > 0) {
    lines.push({
      tone: 'warning',
      text: platform === 'phone' ? `有 ${status.tooLarge} 張圖片太大，手機開不了` : `有 ${status.tooLarge} 張圖片太大，這台處理不了`,
    });
  }
  if (status.decryptFailed > 0) {
    lines.push({ tone: 'error', text: `有 ${status.decryptFailed} 張圖片${IMAGE_PLACEHOLDER_TEXT.decryptFailed}` });
  }
  if (status.lastError && (stopped || status.state === 'backoff' || status.lastError.code === 'INSUFFICIENT_STORAGE')) {
    lines.push({ tone: stopped ? 'error' : 'warning', text: lastErrorText(status.lastError, platform) });
  } else if (status.state === 'backoff') {
    lines.push({ tone: 'warning', text: '上次連不上雲端，等一下會自動再試。' });
  }

  const nothingToDo =
    status.pendingUploads === 0 &&
    status.missingLocal === 0 &&
    status.missingEverywhere === 0 &&
    status.unsafe === 0 &&
    status.tooLarge === 0 &&
    status.decryptFailed === 0;
  if (status.state === 'idle' && nothingToDo) {
    lines.push(
      status.lastPassAt === null
        ? { tone: 'info', text: '還沒檢查過圖庫，下次同步成功後會自動檢查。' }
        : { tone: 'ok', text: '資料用到的圖片都同步好了。' },
    );
  }
  if (status.lastPassAt !== null) lines.push({ tone: 'info', text: `上次檢查：${lastPassText(status.lastPassAt, now)}` });
  return lines;
}

// ── 手機的「下載全部圖片」（D9）────────────────────────────────────────────

export const DOWNLOAD_ALL_LABEL = '下載全部圖片';
export const STOP_DOWNLOAD_ALL_LABEL = '停止下載';

/** 按鈕旁邊的「還有 N 張、約 X MB」 */
export function downloadAllRemainingText(d: GalleryDownloadAllStatus): string {
  if (d.remaining === 0) return '這支手機已經有資料用到的全部圖片。';
  return `還有 ${d.remaining} 張、${approxSizeText(d.remainingBytes)}`;
}

/** 下載全部的進度或結果（沒什麼要說時 null） */
export function downloadAllStatusLine(d: GalleryDownloadAllStatus): GalleryLine | null {
  switch (d.state) {
    case 'running':
      return { tone: 'info', text: `正在下載全部圖片：還剩 ${d.remaining} 張（${approxSizeText(d.remainingBytes)}）。可以先去用別的功能，切到背景會先停下。` };
    case 'done':
      return { tone: 'ok', text: '全部圖片都下載好了。' };
    case 'refused':
    case 'paused':
      return { tone: d.state === 'refused' ? 'warning' : 'info', text: downloadAllReasonText(d) };
    case 'idle':
    default:
      return null;
  }
}

/** 拒絕或停下的原因 */
function downloadAllReasonText(d: GalleryDownloadAllStatus): string {
  const resume = '之後再按一次「下載全部圖片」，會從還沒下載的繼續。';
  switch (d.reason) {
    case 'metered':
      return d.state === 'refused'
        ? '現在用的是行動數據，為了不用掉你的流量，「下載全部圖片」只在連上 Wi-Fi 時才能用。請連上 Wi-Fi 再按一次。'
        : `換成行動數據了，為了不用掉你的流量，下載先停下來。連上 Wi-Fi 後${resume}`;
    case 'noSpace':
      return (
        `手機的空間不夠：還要下載${approxSizeText(d.remainingBytes)}，另外要留 ${SPACE_MARGIN_TEXT} 給手機自己用。` +
        `請先清出一些空間（例如刪掉不用的 App 或影片），${d.state === 'refused' ? '再按一次。' : resume}`
      );
    case 'offline':
      return d.state === 'refused'
        ? '現在連不上網路或雲端，沒辦法下載。連上之後再按一次。'
        : `網路斷了，下載先停下來。${resume}`;
    case 'paused':
      return d.state === 'refused' ? 'App 在背景，沒有開始下載。' : 'App 切到背景，下載先停下來；回到 App 時會自動繼續。';
    default:
      return resume;
  }
}

export const AUTO_DOWNLOAD_ALL_LABEL = '連上 Wi-Fi 時自動下載全部圖片';
export const AUTO_DOWNLOAD_ALL_HINT = '預設關閉。打開後，每次同步完、而且連著 Wi-Fi 時，會自動把這支手機缺的圖片都下載下來（用行動數據時不會）。';

// ── 手機匯出完整備份時，資料用到的圖片這支手機還沒有（D18）──────────────────

/** 「先下載缺的 N 張（約 X MB，只在 Wi-Fi）」 */
export const downloadMissingFirstLabel = (count: number, bytes: number): string =>
  `先下載缺的 ${count} 張（${approxSizeText(bytes)}，只在 Wi-Fi）`;

/** 「照樣匯出（備份裡少 N 張）」 */
export const exportAnywayLabel = (missing: number): string => `照樣匯出（備份裡少 ${missing} 張）`;

/** 提示的說明 */
export function missingImagesPromptText(missing: number, downloadable: number): string {
  const head = `資料用到的圖片裡，有 ${missing} 張這支手機還沒有，直接匯出的話備份裡會少這 ${missing} 張。`;
  if (downloadable <= 0) return `${head}\n這些圖片雲端上目前也沒有（等另一台同步上來），現在沒辦法先下載。`;
  if (downloadable < missing) return `${head}\n其中 ${downloadable} 張可以先從雲端下載，其他的雲端上目前也沒有。`;
  return `${head}\n可以先從雲端把它們下載下來再匯出。`;
}

/** 先下載之後還是有缺的（例如有幾張雲端也沒有、或下載失敗） */
export const STILL_MISSING_AFTER_DOWNLOAD_TEXT = '已經下載完能下載的圖片，但還是有圖片這支手機沒有。要照樣匯出嗎？';
