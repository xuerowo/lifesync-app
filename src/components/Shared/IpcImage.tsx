import React, { useState, useEffect, useRef } from 'react';
import type { ImgHTMLAttributes, MouseEvent, SyntheticEvent } from 'react';
import { CloudOff, Download, ImageOff, Lock, Monitor, WifiOff } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ElectronAPI } from '../../types/electronApi.ts';
import { galleryNameOf, isSafeGalleryName } from '../../shared/galleryNames.ts';
import {
  ensureGalleryImage, galleryImageEnv, useGalleryImage, watchGalleryPasses,
} from '../../platform/galleryImages.ts';
import type { AutoDownload } from '../../platform/galleryImages.ts';
import type { GallerySync } from '../../platform/galleryTypes.ts';
import {
  IMAGE_PLACEHOLDER_TEXT, imagePlaceholderText, imageProblemFromEnsure, isRetryableImageProblem,
} from '../../domain/imagePlaceholderText.ts';
import type { ImageProblem } from '../../domain/imagePlaceholderText.ts';

type IpcImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  /** 圖片路徑（圖庫圖片是相對於資料資料夾的 'gallery\檔名'）；沒有時顯示「載入失敗」 */
  src?: string | null;
  /**
   * 本機沒有這張圖庫圖片時（新同步打開、手機）要不要自動下載：
   * 'always'（預設）一律下載；'unmetered' 只在 Wi-Fi 等不計流量的網路才自動下載，用行動數據時顯示「點一下下載」
   * （卡池預覽的整片小圖用這個）。電腦新同步沒打開時沒有作用。
   */
  autoDownload?: AutoDownload;
  /**
   * 放在很小的格子裡（例如 48 px 的縮圖）：圖片顯示不出來的原因改成一個圖示，整句話放在 title 和 aria-label
   * （手機字體放大時，「這張圖片只在電腦上」在小格子裡會擠成一行兩個字）。
   * 'always'：格子永遠很小（抽卡紀錄的縮圖）；'narrow'：只有畫面窄（768 px 以下，手機）時才很小（卡池預覽的整片小圖）。
   * 不給時和原本一樣顯示整句。「載入失敗」不受影響（電腦新同步沒打開時只會看到它，畫面不變）。
   */
  tinyPlaceholder?: 'always' | 'narrow';
};

/** 哪一個 src 載入的結果 */
interface LoadedImage {
  src: string | null;
  imageSrc: string | null;
  error: boolean;
}

/** 讀取中的樣子（三個平台相同） */
const LoadingBox = ({ className }: { className?: string }) => (
  <div className={`animate-pulse bg-sky-50 flex items-center justify-center ${className}`}>
    <div className="w-4 h-4 border-2 border-sky-200 border-t-sky-500 rounded-full animate-spin" />
  </div>
);

/** 原本的「載入失敗」（電腦新同步沒打開時只會看到這個） */
const FailedBox = ({ className }: { className?: string }) => (
  <div className={`bg-slate-100 flex items-center justify-center text-slate-400 text-[10px] font-bold ${className}`}>
    載入失敗
  </div>
);

/** 小格子裡代替那句話的圖示（依顯示的那句話選） */
const PLACEHOLDER_ICONS: Partial<Record<string, LucideIcon>> = {
  [IMAGE_PLACEHOLDER_TEXT.desktopOnly]: Monitor,
  [IMAGE_PLACEHOLDER_TEXT.offline]: WifiOff,
  [IMAGE_PLACEHOLDER_TEXT.notInCloud]: CloudOff,
  [IMAGE_PLACEHOLDER_TEXT.tooLarge]: ImageOff,
  [IMAGE_PLACEHOLDER_TEXT.decryptFailed]: Lock,
  [IMAGE_PLACEHOLDER_TEXT.tapToDownload]: Download,
};

/** 原因的內容：一般是整句話；小格子是圖示（'narrow' 時畫面寬就照舊顯示整句） */
const ProblemContent = ({ text, tiny }: { text: string; tiny?: 'always' | 'narrow' }) => {
  const Icon = tiny ? (PLACEHOLDER_ICONS[text] ?? ImageOff) : null;
  if (!Icon) return <>{text}</>;
  if (tiny === 'always') return <Icon className="w-5 h-5 shrink-0" />;
  return (
    <>
      <Icon className="w-5 h-5 shrink-0 md:hidden" />
      <span className="max-md:hidden">{text}</span>
    </>
  );
};

/** 圖片顯示不出來的原因（新同步打開、手機才會用到；字比較長，置中、可以換行） */
const ProblemBox = ({ className, text, onDownload, tiny }: { className?: string; text: string; onDownload?: () => void; tiny?: 'always' | 'narrow' }) => {
  if (text === IMAGE_PLACEHOLDER_TEXT.failed && !onDownload) return <FailedBox className={className} />;
  // 小格子只看得到圖示：整句話給長按、滑鼠移上去（title）和讀螢幕軟體（aria-label）
  const label = tiny ? { title: text, 'aria-label': text } : {};
  if (onDownload) {
    return (
      <button
        type="button"
        {...label}
        className={`bg-slate-100 flex items-center justify-center text-center p-1 leading-tight text-sky-600 text-[10px] font-bold ${className}`}
        onClick={(e: MouseEvent) => {
          // 卡片本身點了會放大圖片，這裡只下載
          e.stopPropagation();
          onDownload();
        }}
      >
        <ProblemContent text={text} tiny={tiny} />
      </button>
    );
  }
  return (
    <div
      {...(tiny ? { role: 'img', ...label } : {})}
      className={`bg-slate-100 flex items-center justify-center text-center p-1 leading-tight break-words text-slate-400 text-[10px] font-bold ${className}`}
    >
      <ProblemContent text={text} tiny={tiny} />
    </div>
  );
};

/** 新同步打開時，讀不到的圖庫圖片請圖庫同步下載的進度（哪一個 src、第幾次試） */
interface Recovery {
  src: string;
  /** 第幾次試（重試、點一下下載時加一） */
  attempt: number;
  /** pending 等著開始；downloading 下載中；failed 下載不了；done 下載好、已經再讀過一次 */
  phase: 'pending' | 'downloading' | 'failed' | 'done';
  /** 下載不了的原因（pending 的背景重試時保留上一次的，畫面照舊顯示） */
  problem: ImageProblem | null;
  mode: AutoDownload;
  /** 背景重試：不顯示載入中，維持原本的字 */
  quiet: boolean;
}

/**
 * 電腦版：用 Electron IPC 讀成 Base64 顯示。
 * 新同步沒打開（圖庫同步是 null）時和原本完全一樣：每個 src 只呼叫一次 readImageBase64，讀不到顯示「載入失敗」。
 * 新同步打開時，讀不到的圖庫圖片先請圖庫同步下載（ensureLocal），下載好再讀一次；
 * 下載不了時顯示原因，圖庫同步每做完一輪再試一次。
 */
const ElectronImage = ({ src, api, className, alt = "", autoDownload = 'always', tinyPlaceholder, ...props }: IpcImageProps & { api: ElectronAPI }) => {
  // 只記住「哪一個 src 載入的結果」；其他狀態都在畫面重繪時直接算出來，
  // 不在 effect 裡同步改狀態（React 規則不建議這樣做，會多重畫一次）
  const [loaded, setLoaded] = useState<LoadedImage>({ src: null, imageSrc: null, error: false });
  const [recovery, setRecovery] = useState<Recovery | null>(null);

  useEffect(() => {
    if (!src) return;

    let isMounted = true;
    const loadImage = async () => {
      try {
        const base64 = await api.readImageBase64(src);
        if (isMounted) {
          setLoaded({ src, imageSrc: base64 || null, error: !base64 });
        }
      } catch (err) {
        console.error('[IpcImage] Error loading image:', err);
        if (isMounted) {
          setLoaded({ src, imageSrc: null, error: true });
        }
      }
    };

    loadImage();
    return () => { isMounted = false; };
  }, [src, api]);

  // ── 新同步打開時：讀不到的圖庫圖片請圖庫同步下載（沒打開時圖庫同步是 null，什麼都不做）──
  // 下載要好幾秒，途中畫面狀態會變（下載中），不能用 effect 的清除函式取消；改成記住「還在不在、還是不是這個 src」
  const latestSrc = useRef(src);
  const mounted = useRef(false);
  useEffect(() => {
    latestSrc.current = src;
  });
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // 已經開始過的那一次（StrictMode 會把 effect 跑兩次，同一次只做一遍）
  const started = useRef<string | null>(null);

  const name = src ? galleryNameOf(src) : null;
  const recoverable = !!src && name !== null && isSafeGalleryName(name);
  const failedNow = !!src && loaded.src === src && loaded.error;
  const current = recovery?.src === src ? recovery : null;
  const shouldStart = failedNow && recoverable && (!current || current.phase === 'pending');
  const attempt = current?.attempt ?? 0;
  const mode: AutoDownload = current?.phase === 'pending' ? current.mode : autoDownload;
  const quiet = current?.phase === 'pending' ? current.quiet : false;

  useEffect(() => {
    if (!shouldStart || !src || !name) return;
    const token = `${attempt}\u0000${src}`;
    if (started.current === token) return;
    started.current = token;
    const stillHere = () => mounted.current && latestSrc.current === src;
    void (async () => {
      const env = galleryImageEnv();
      const sync: GallerySync | null = env.currentSync() ?? (await env.getSync());
      if (!sync || !stillHere()) return;
      if (!quiet) setRecovery({ src, attempt, phase: 'downloading', problem: null, mode, quiet });
      const result = await ensureGalleryImage(sync, name, mode);
      if (!stillHere()) return;
      if (!result.ok) {
        setRecovery({ src, attempt, phase: 'failed', problem: imageProblemFromEnsure(result.reason), mode, quiet: false });
        return;
      }
      let base64: string | null = null;
      try {
        base64 = await api.readImageBase64(src);
      } catch (err) {
        console.error('[IpcImage] Error loading image:', err);
      }
      if (!stillHere()) return;
      setLoaded({ src, imageSrc: base64 || null, error: !base64 });
      setRecovery({ src, attempt, phase: 'done', problem: null, mode, quiet: false });
    })();
  }, [shouldStart, src, name, api, attempt, mode, quiet]);

  // 下載不了、過一陣子可能自己好的（沒網路、雲端還沒有）：圖庫同步每做完一輪再試（不閃載入中）
  const waiting = current?.phase === 'failed' && current.problem !== null && isRetryableImageProblem(current.problem);
  useEffect(() => {
    if (!waiting || !src) return;
    const sync = galleryImageEnv().currentSync();
    if (!sync) return;
    return watchGalleryPasses(sync, () => {
      setRecovery((r) => (r && r.src === src && r.phase === 'failed'
        ? { ...r, attempt: r.attempt + 1, phase: 'pending', mode: autoDownload, quiet: true }
        : r));
    });
  }, [waiting, src, autoDownload]);

  let imageSrc: string | null = null;
  let loading = false;
  let error = false;
  if (!src) {
    // 沒有圖片路徑：顯示「載入失敗」
  } else if (loaded.src !== src) {
    // 這個 src 還沒載入完成
    loading = true;
  } else {
    imageSrc = loaded.imageSrc;
    error = loaded.error;
  }

  if (error && src && recoverable) {
    if (!current) {
      // 已經知道有圖庫同步（新同步打開）：直接顯示下載中，不先閃一下「載入失敗」
      if (galleryImageEnv().currentSync()) loading = true;
    } else if (current.phase === 'downloading' || (current.phase === 'pending' && !(current.quiet && current.problem))) {
      loading = true;
    } else if ((current.phase === 'failed' || current.phase === 'pending') && current.problem) {
      const problem = current.problem;
      const tap = problem === 'tapToDownload' && current.phase === 'failed'
        ? () => setRecovery({ src, attempt: current.attempt + 1, phase: 'pending', problem: null, mode: 'always', quiet: false })
        : undefined;
      return <ProblemBox className={className} text={imagePlaceholderText(problem, 'desktop')} onDownload={tap} tiny={tinyPlaceholder} />;
    }
  }

  if (loading) {
    return <LoadingBox className={className} />;
  }

  if (error || !imageSrc) {
    return <FailedBox className={className} />;
  }

  return (
    <img
      src={imageSrc}
      className={className}
      alt={alt}
      {...props}
    />
  );
};

/**
 * 手機版：圖庫圖片直接讀 App 資料夾裡的檔（src/platform/galleryImages.ts），本機沒有時請圖庫同步下載。
 * 顯示不出來時寫原因（「這張圖片只在電腦上」「連上網路後會自動下載」等，D12）。
 */
const PhoneImage = ({ src, className, alt = "", autoDownload = 'always', tinyPlaceholder, onError, ...props }: IpcImageProps) => {
  const view = useGalleryImage(src, { autoDownload });
  // <img> 讀檔失敗（檔案壞了）的網址
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);

  if (view.kind === 'loading') return <LoadingBox className={className} />;
  if (view.kind === 'problem') return <ProblemBox className={className} text={view.text} onDownload={view.download} tiny={tinyPlaceholder} />;
  if (view.url === brokenUrl) return <FailedBox className={className} />;
  return (
    <img
      src={view.url}
      className={className}
      alt={alt}
      {...props}
      onError={(e: SyntheticEvent<HTMLImageElement>) => {
        setBrokenUrl(view.url);
        onError?.(e);
      }}
    />
  );
};

/** 瀏覽器模式（開發用）：改向開發伺服器要圖片 */
const BrowserImage = ({ src, className, alt = "", autoDownload, tinyPlaceholder, ...props }: IpcImageProps) => {
  void autoDownload; // 瀏覽器模式沒有圖庫同步
  void tinyPlaceholder; // 瀏覽器模式只會有「載入失敗」
  if (!src) return <FailedBox className={className} />;
  return (
    <img
      src={`/api/rewards/image?imagePath=${encodeURIComponent(src)}`}
      className={className}
      alt={alt}
      {...props}
    />
  );
};

/**
 * 顯示一張獎品圖片。
 * - 電腦版：經 Electron IPC 讀成 Base64（新同步沒打開時和原本完全一樣）
 * - 手機版：讀 App 資料夾裡的圖庫檔，本機沒有時下載
 * - 瀏覽器模式（開發用）：向開發伺服器要
 */
const IpcImage = (props: IpcImageProps) => {
  const api = window.electronAPI;
  if (api) return <ElectronImage {...props} api={api} />;
  if (galleryImageEnv().platform() === 'capacitor') return <PhoneImage {...props} />;
  return <BrowserImage {...props} />;
};

export default IpcImage;
