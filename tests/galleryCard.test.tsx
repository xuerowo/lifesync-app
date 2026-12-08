// 設定頁的「雲端圖庫」卡片（src/components/Settings/GalleryCard.tsx、src/domain/galleryText.ts，手機版第 5 階段 WP11）：
// 狀態的白話說法、手機的「下載全部圖片」（Wi-Fi、行動數據都能用；沒網路、空間不夠、進度、停止）和自動下載的開關（預設關）。
// 畫面固定在 tests/__snapshots__/gallery-card.html。內容都是編的測試資料。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GalleryCardView } from '../src/components/Settings/GalleryCard.tsx';
import { AUTO_DOWNLOAD_ALL_KEY, readAutoDownloadAll } from '../src/platform/galleryAutoDownload.ts';
import type { GalleryCardViewProps } from '../src/components/Settings/GalleryCard.tsx';
import { AUTO_DOWNLOAD_ALL_STORAGE_KEY, DOWNLOAD_ALL_SPACE_MARGIN_BYTES } from '../src/platform/gallerySync.ts';
import type { GalleryDownloadAllStatus, GallerySyncStatus } from '../src/platform/galleryTypes.ts';
import { approxSizeText, downloadAllStatusLine, downloadMissingFirstLabel, galleryStatusLines, sizeText } from '../src/domain/galleryText.ts';

const MB = 1024 * 1024;
const now = new Date(2026, 10, 25, 9, 30).getTime();

const dl = (patch: Partial<GalleryDownloadAllStatus> = {}): GalleryDownloadAllStatus => ({
  state: 'idle',
  remaining: 0,
  remainingBytes: 0,
  reason: null,
  ...patch,
});

const status = (patch: Partial<GallerySyncStatus> = {}): GallerySyncStatus => ({
  state: 'idle',
  pendingUploads: 0,
  missingLocal: 0,
  missingEverywhere: 0,
  unsafe: 0,
  tooLarge: 0,
  decryptFailed: 0,
  lastPassAt: now - 5 * 60_000,
  lastError: null,
  downloadAll: dl(),
  ...patch,
});

const view = (props: Partial<GalleryCardViewProps>) =>
  renderToStaticMarkup(
    <GalleryCardView
      platform="phone"
      status={status()}
      autoDownloadAll={false}
      onToggleAutoDownloadAll={() => {}}
      onDownloadAll={() => {}}
      onStopDownloadAll={() => {}}
      now={now}
      {...props}
    />,
  );

const textOf = (html: string) => html.replace(/<[^>]*>/g, ' ');
const texts = (s: GallerySyncStatus, platform: 'phone' | 'desktop' = 'phone') => galleryStatusLines(s, platform, now).map((l) => l.text);

describe('圖庫狀態的白話說法', () => {
  it('還有幾張等著上傳、這台少了幾張（手機附大約大小）', () => {
    const s = status({ pendingUploads: 3, missingLocal: 12, downloadAll: dl({ remaining: 12, remainingBytes: 34.5 * MB }) });
    expect(texts(s)).toContain('還有 3 張等著上傳');
    expect(texts(s)).toContain('這台少了 12 張（約 34.5\u00a0MB），要看的時候會自動下載');
    // 電腦不知道大小，背景會自動下載
    expect(texts({ ...s, downloadAll: null }, 'desktop')).toContain('這台少了 12 張，會在背景自動下載');
  });

  it('有問題的圖片：兩邊都沒有、檔名有問題、太大、解不開', () => {
    const lines = texts(status({ missingEverywhere: 2, unsafe: 1, tooLarge: 1, decryptFailed: 4 }));
    expect(lines).toContain('有 2 張資料用到的圖片，這台和雲端都沒有（等另一台同步上來）');
    expect(lines).toContain('有 1 張圖片的檔名有問題（例如結尾是點或空白），不能同步');
    expect(lines).toContain('有 1 張圖片太大，這台處理不了');
    expect(lines).toContain('有 4 張圖片解不開（主密碼不同或檔案壞了）');
    expect(texts(status({ tooLarge: 1 }), 'desktop')).toContain('有 1 張圖片太大，這台處理不了');
  });

  it('都好了、還沒檢查過、正在同步、連不上、帳號密碼不對', () => {
    expect(texts(status())).toEqual(['資料用到的圖片都同步好了。', '上次檢查：今天 09:25']);
    expect(texts(status({ lastPassAt: null }))).toEqual(['還沒檢查過圖庫，下次同步成功後會自動檢查。']);
    expect(texts(status({ state: 'running' }))[0]).toBe('正在同步圖庫……');
    expect(texts(status({ state: 'backoff', lastError: { code: 'NETWORK', message: 'x' } }))).toContain('上次連不上雲端（或雲端太忙），圖片還沒同步完，等一下會自動再試。');
    const auth = texts(status({ state: 'stopped', lastError: { code: 'AUTH_FAILED', message: 'HTTP 401' } }));
    expect(auth.join('\n')).toContain('使用者名稱或應用程式密碼不對，圖庫同步停了');
    expect(auth.join('\n')).toContain('「雲端設定」');
    expect(texts(status({ lastPassAt: new Date(2026, 10, 20, 8, 5).getTime() }))).toContain('上次檢查：2026/11/20 08:05');
    // 月、日補 0，和其他地方的日期寫法一樣（用詞規範）
    expect(texts(status({ lastPassAt: new Date(2026, 0, 5, 14, 3).getTime() }))).toContain('上次檢查：2026/01/05 14:03');
  });

  it('大小的說法', () => {
    expect(sizeText(0)).toBe('0\u00a0MB');
    expect(sizeText(1000)).toBe('不到 0.1\u00a0MB');
    expect(sizeText(3.44 * MB)).toBe('3.4\u00a0MB');
    expect(sizeText(264.4 * MB)).toBe('264\u00a0MB');
    expect(sizeText(1.25 * 1024 * MB)).toBe('1.3\u00a0GB');
    // \u300c\u7d04\u300d\u53ea\u52a0\u5728\u6709\u6578\u5b57\u7684\u6642\u5019\uff1a\u5f88\u5c0f\u7684\u4e0d\u6703\u8b8a\u6210\u300c\u7d04 \u4e0d\u5230 0.1 MB\u300d\uff08D18 \u8a62\u554f\u7684\u6309\u9215\u4e0a\u770b\u5230\u904e\uff09
    expect(approxSizeText(3.44 * MB)).toBe('\u7d04 3.4\u00a0MB');
    expect(approxSizeText(1000)).toBe('\u4e0d\u5230 0.1\u00a0MB');
    expect(downloadMissingFirstLabel(2, 1000)).toBe('\u5148\u4e0b\u8f09\u7f3a\u7684 2 \u5f35\uff08\u4e0d\u5230 0.1\u00a0MB\uff09');
  });
});

describe('手機的「下載全部圖片」', () => {
  it('沒有「用行動數據」這種拒絕或暫停：只剩沒網路、空間不夠、App 在背景，而且文字裡完全不提 Wi-Fi、流量', () => {
    const states: Array<GalleryDownloadAllStatus['state']> = ['refused', 'paused'];
    const reasons: Array<GalleryDownloadAllStatus['reason']> = ['offline', 'noSpace', 'paused', null];
    for (const state of states) {
      for (const reason of reasons) {
        const text = downloadAllStatusLine(dl({ state, reason, remaining: 5, remainingBytes: 10 * MB }))?.text ?? '';
        expect(text).not.toContain('Wi-Fi');
        expect(text).not.toContain('流量');
        expect(text).not.toContain('行動數據');
      }
    }
    expect(downloadAllStatusLine(dl({ state: 'refused', reason: 'offline' }))?.text).toBe('現在連不上網路或雲端，沒辦法下載。連上之後再按一次。');
  });

  it('空間不夠：說要多少、另外留 200 MB', () => {
    expect(DOWNLOAD_ALL_SPACE_MARGIN_BYTES).toBe(200 * MB);
    const line = downloadAllStatusLine(dl({ state: 'refused', reason: 'noSpace', remaining: 50, remainingBytes: 264 * MB }));
    expect(line?.text).toContain('這台的空間不夠：還要下載約 264\u00a0MB，另外要留 200\u00a0MB 給系統自己用。');
  });

  it('下載中：顯示剩幾張和「停止下載」；不在下載時顯示「還有 N 張、約 X MB」', () => {
    const running = view({ status: status({ missingLocal: 4, downloadAll: dl({ state: 'running', remaining: 4, remainingBytes: 8 * MB }) }) });
    expect(textOf(running)).toContain('正在下載全部圖片：還剩 4 張（約 8\u00a0MB）');
    expect(running).toContain('停止下載');
    expect(running).not.toContain('還有 4 張、約');

    const idle = view({ status: status({ missingLocal: 4, downloadAll: dl({ remaining: 4, remainingBytes: 8 * MB }) }) });
    expect(idle).toContain('還有 4 張、約 8\u00a0MB');
    expect(idle).toContain('下載全部圖片');
    const button = idle.slice(idle.lastIndexOf('<button', idle.indexOf('下載全部圖片')), idle.indexOf('下載全部圖片'));
    expect(button).not.toContain('disabled=""');

    // 都有了：按鈕停用
    const none = view({});
    const noneButton = none.slice(none.lastIndexOf('<button', none.indexOf('下載全部圖片')), none.indexOf('下載全部圖片'));
    expect(noneButton).toContain('disabled=""');
    expect(none).toContain('這台已經有資料用到的全部圖片。');
  });

  it('自動下載的開關：預設關，和協調者讀同一個 localStorage 位置', () => {
    expect(AUTO_DOWNLOAD_ALL_KEY).toBe(AUTO_DOWNLOAD_ALL_STORAGE_KEY);
    // 位置沒有換：以前打開過「連上 Wi-Fi 時自動下載」的人，現在照樣是開著的（只是不再看 Wi-Fi）
    expect(AUTO_DOWNLOAD_ALL_KEY).toBe('lifesync.gallery.autoDownloadAll');
    expect(readAutoDownloadAll()).toBe(false);
    const html = view({});
    expect(html).toContain('自動下載全部圖片');
    expect(html).not.toContain('Wi-Fi');
    expect(html).toMatch(/<input type="checkbox"(?![^>]*checked)[^>]*>/);
    expect(view({ autoDownloadAll: true })).toMatch(/<input type="checkbox"[^>]*checked=""/);
  });

  it('電腦版沒有「下載全部圖片」和開關', () => {
    const html = view({ platform: 'desktop', status: status({ downloadAll: null, missingLocal: 2 }) });
    expect(html).not.toContain('下載全部圖片');
    expect(html).not.toContain('自動下載全部圖片');
    expect(html).toContain('背景自動下載');
  });
});

describe('畫面（tests/__snapshots__/gallery-card.html）', () => {
  it('手機、電腦的各種狀態', async () => {
    const cards = [
      view({ status: null }),
      view({}),
      view({ status: status({ pendingUploads: 3, missingLocal: 12, missingEverywhere: 1, decryptFailed: 1, downloadAll: dl({ remaining: 12, remainingBytes: 34.5 * MB }) }) }),
      view({ status: status({ state: 'running', missingLocal: 4, downloadAll: dl({ state: 'running', remaining: 4, remainingBytes: 8 * MB }) }), autoDownloadAll: true }),
      view({ status: status({ missingLocal: 5, downloadAll: dl({ state: 'refused', reason: 'offline', remaining: 5, remainingBytes: 10 * MB }) }) }),
      view({ status: status({ missingLocal: 50, downloadAll: dl({ state: 'refused', reason: 'noSpace', remaining: 50, remainingBytes: 264 * MB }) }) }),
      view({ status: status({ state: 'stopped', lastError: { code: 'AUTH_FAILED', message: 'HTTP 401' } }) }),
      view({ platform: 'desktop', status: status({ downloadAll: null, pendingUploads: 1, missingLocal: 2 }) }),
      view({ platform: 'desktop', status: null }),
    ];
    await expect(cards.join('\n\n')).toMatchFileSnapshot('./__snapshots__/gallery-card.html');
  });
});
