// 設定頁的「雲端圖庫」（手機版第 5 階段 WP11，第 5 階段計畫 D9、D10）。
// 手機一律有，是獨立的一張卡片；電腦只在自動同步打開時有（那時舊的「上傳圖庫／下載圖庫」不顯示）：
// 安裝版電腦用 embedded，放在「雲端」卡片裡面當一個小區塊（不再是獨立的卡片）；沙盒（測試）照舊是獨立的卡片。自動同步沒打開的電腦版不會用到這個檔。
// - 狀態用白話一句一句寫（src/domain/galleryText.ts）：還有幾張等著上傳、這台少了幾張、有問題的圖片
// - 手機：「下載全部圖片」（只在 Wi-Fi 等不計流量的網路；空間不夠、用行動數據時說原因；有進度、可以停止）
//   和「連上 Wi-Fi 時自動下載全部圖片」的開關（存在 localStorage，預設關）
// 圖庫同步（GallerySync）用 getGallerySync() 拿；還沒建好時顯示「還沒開始」，建好後自動換成狀態。

import { useEffect, useState, useSyncExternalStore } from 'react';
import { Image as ImageIcon, Download, Square } from 'lucide-react';
import { currentGallerySync, getGallerySync } from '../../platform/gallerySyncInstance.ts';
import type { GallerySync, GallerySyncStatus } from '../../platform/galleryTypes.ts';
import { readAutoDownloadAll, writeAutoDownloadAll } from '../../platform/galleryAutoDownload.ts';
import {
  AUTO_DOWNLOAD_ALL_HINT,
  AUTO_DOWNLOAD_ALL_LABEL,
  DOWNLOAD_ALL_LABEL,
  GALLERY_CARD_HINT,
  GALLERY_CARD_TITLE,
  GALLERY_NOT_READY_TEXT,
  STOP_DOWNLOAD_ALL_LABEL,
  downloadAllRemainingText,
  downloadAllStatusLine,
  galleryStatusLines,
} from '../../domain/galleryText.ts';
import type { GalleryLine, GalleryTextPlatform } from '../../domain/galleryText.ts';

const LINE_CLASS: Record<GalleryLine['tone'], string> = {
  ok: 'text-emerald-700',
  info: 'text-sky-800',
  warning: 'text-amber-700',
  error: 'text-rose-600',
};

const BOX_CLASS: Record<GalleryLine['tone'], string> = {
  ok: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  info: 'bg-sky-50 border-sky-200 text-sky-800',
  warning: 'bg-amber-50 border-amber-200 text-amber-800',
  error: 'bg-rose-50 border-rose-200 text-rose-700',
};

const buttonClass =
  'px-4 py-2.5 rounded-2xl bg-white border-2 border-sky-300 text-sky-700 text-[13px] md:text-sm font-black hover:bg-sky-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center justify-center gap-2';

export interface GalleryCardViewProps {
  platform: GalleryTextPlatform;
  /** 圖庫同步的狀態；還沒建好時 null */
  status: GallerySyncStatus | null;
  autoDownloadAll: boolean;
  onToggleAutoDownloadAll: (on: boolean) => void;
  onDownloadAll: () => void;
  onStopDownloadAll: () => void;
  /** 其他動作（完整備份等）正在做 */
  disabled?: boolean;
  now?: number;
  /** 放在別的卡片裡面（沒有自己的外框和大標題）；電腦版「雲端」卡片用 */
  embedded?: boolean;
}

/** 卡片本身（只看傳進來的狀態，測試直接畫這個） */
export function GalleryCardView({
  platform,
  status,
  autoDownloadAll,
  onToggleAutoDownloadAll,
  onDownloadAll,
  onStopDownloadAll,
  disabled = false,
  now,
  embedded = false,
}: GalleryCardViewProps) {
  const lines = status ? galleryStatusLines(status, platform, now) : [{ tone: 'info' as const, text: GALLERY_NOT_READY_TEXT }];
  const downloadAll = platform === 'phone' ? status?.downloadAll ?? null : null;
  const downloadLine = downloadAll ? downloadAllStatusLine(downloadAll) : null;
  const running = downloadAll?.state === 'running';

  return (
    <div className={embedded ? 'text-sky-950 space-y-3' : 'bg-white/40 backdrop-blur-xl rounded-3xl md:rounded-[48px] p-6 md:p-12 border border-white/60 shadow-xl text-sky-950 space-y-5'}>
      <div className="space-y-2">
        {embedded ? (
          <h3 className="text-base md:text-lg font-black text-sky-900 flex items-center gap-2">
            <ImageIcon className="w-5 h-5 text-sky-500" /> {GALLERY_CARD_TITLE}
          </h3>
        ) : (
          <h2 className="text-xl md:text-2xl font-black text-sky-900 flex items-center gap-3">
            <ImageIcon className="w-6 h-6 md:w-8 md:h-8 text-sky-500" /> {GALLERY_CARD_TITLE}
          </h2>
        )}
        <p className="text-[12px] md:text-xs font-bold text-sky-700 leading-relaxed">{GALLERY_CARD_HINT[platform]}</p>
      </div>

      <div role="status" className="p-4 md:p-5 rounded-2xl bg-white/70 border border-sky-100 space-y-1.5 text-[13px] md:text-sm font-bold">
        {lines.map((line) => (
          <p key={line.text} className={`break-words ${LINE_CLASS[line.tone]}`}>
            {line.text}
          </p>
        ))}
      </div>

      {downloadAll && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3 max-md:flex-col max-md:items-stretch">
            {running ? (
              <button type="button" onClick={onStopDownloadAll} className={buttonClass}>
                <Square className="w-4 h-4" /> {STOP_DOWNLOAD_ALL_LABEL}
              </button>
            ) : (
              <button type="button" onClick={onDownloadAll} disabled={disabled || downloadAll.remaining === 0} className={buttonClass}>
                <Download className="w-4 h-4" /> {DOWNLOAD_ALL_LABEL}
              </button>
            )}
            {!running && <span className="text-[13px] md:text-sm font-bold text-sky-700 max-md:text-center">{downloadAllRemainingText(downloadAll)}</span>}
          </div>
          {downloadLine && (
            <p role="status" className={`p-3 rounded-2xl border text-[13px] md:text-sm font-bold whitespace-pre-line break-words ${BOX_CLASS[downloadLine.tone]}`}>
              {downloadLine.text}
            </p>
          )}
        </div>
      )}

      {platform === 'phone' && (
        <label className="flex items-start gap-3 p-3 rounded-2xl bg-white/70 border border-sky-100 cursor-pointer">
          <input
            type="checkbox"
            checked={autoDownloadAll}
            onChange={(e) => onToggleAutoDownloadAll(e.target.checked)}
            className="mt-0.5 w-5 h-5 shrink-0 accent-sky-500"
          />
          <span className="space-y-1">
            <span className="block text-[14px] md:text-sm font-black text-sky-900">{AUTO_DOWNLOAD_ALL_LABEL}</span>
            <span className="block text-[12px] md:text-xs font-bold text-sky-600 leading-relaxed">{AUTO_DOWNLOAD_ALL_HINT}</span>
          </span>
        </label>
      )}
    </div>
  );
}

const noSubscribe = () => () => {};
const nullStatus = () => null;

/** 設定頁用的卡片：自己拿圖庫同步、聽狀態 */
const GalleryCard = ({ platform, disabled = false, embedded = false }: { platform: GalleryTextPlatform; disabled?: boolean; embedded?: boolean }) => {
  const [gallery, setGallery] = useState<GallerySync | null>(() => currentGallerySync());
  const [autoDownloadAll, setAutoDownloadAll] = useState(readAutoDownloadAll);

  useEffect(() => {
    if (gallery) return;
    let alive = true;
    void getGallerySync().then((g) => {
      if (alive && g) setGallery(g);
    });
    return () => {
      alive = false;
    };
  }, [gallery]);

  const status = useSyncExternalStore<GallerySyncStatus | null>(
    gallery ? (listener) => gallery.subscribe(listener) : noSubscribe,
    gallery ? () => gallery.getStatus() : nullStatus,
    gallery ? () => gallery.getStatus() : nullStatus,
  );

  return (
    <GalleryCardView
      platform={platform}
      status={status}
      disabled={disabled}
      embedded={embedded}
      autoDownloadAll={autoDownloadAll}
      onToggleAutoDownloadAll={(on) => {
        writeAutoDownloadAll(on);
        setAutoDownloadAll(on);
      }}
      onDownloadAll={() => void gallery?.downloadAll()}
      onStopDownloadAll={() => gallery?.stopDownloadAll()}
    />
  );
};

export default GalleryCard;
