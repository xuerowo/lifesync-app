// 設定頁「本機完整備份」在新同步打開時（手機一律是）的按鈕：匯出、還原完整備份 zip（手機版第 5 階段 WP11）。
// 流程在 fullBackupFlow.ts（還原照 D17 的順序；匯出前說清楚 zip 沒有加密；手機缺圖片時先問，D18）。
// 電腦另外有一個小連結「還原以前的資料夾備份」（以前匯出的資料夾，一樣照 D17、不蓋掉圖庫裡的圖）。
// 做的期間：按鈕停用、下面顯示正在做什麼和進度，可以按「取消」；做完用 alert 告訴用戶結果。
// 新同步沒打開的電腦版不會用到這個檔（設定頁照舊用資料夾備份）。

import { useEffect, useRef, useState } from 'react';
import { FileArchive, Upload, X } from 'lucide-react';
import { loadFullBackupPort, loadPhoneGalleryNames } from '../../platform/fullBackupInstance.ts';
import { currentGallerySync, getGallerySync } from '../../platform/gallerySyncInstance.ts';
import type { FullBackupProgress } from '../../platform/fullBackupTypes.ts';
import type { DesktopSync } from '../../platform/desktopSync.ts';
import { referencedGalleryNames } from '../../shared/galleryNames.ts';
import type { SyncTextDevice } from '../../domain/newSyncText.ts';
import {
  STILL_MISSING_AFTER_DOWNLOAD_TEXT,
  downloadMissingFirstLabel,
  exportAnywayLabel,
  missingImagesPromptText,
  sizeText,
} from '../../domain/galleryText.ts';
import { runFolderRestore, runZipExport, runZipRestore } from './fullBackupFlow.ts';
import type { FlowDevice, MissingImagesChoice, MissingImagesInfo } from './fullBackupFlow.ts';

/** 正在做的事（畫面上的說明） */
type BackupStep = 'export' | 'download' | 'open' | 'sync' | 'gallery' | 'data' | 'read';

const STEP_TEXT: Record<BackupStep, string> = {
  export: '正在匯出完整備份……',
  download: '正在下載缺的圖片……（進度在下面的「雲端圖庫」）',
  open: '正在讀備份檔、檢查內容……（還沒改任何東西）',
  read: '正在讀備份資料夾……（還沒改任何東西）',
  sync: '正在先和雲端同步、把目前的資料備份一份……',
  gallery: '正在把備份裡的圖片放回去……',
  data: '正在換上備份裡的資料……',
};

/** 這幾步可以按「取消」（同步和換資料的那一下不行） */
const CANCELLABLE: ReadonlySet<BackupStep> = new Set<BackupStep>(['export', 'download', 'open', 'gallery']);
// （以前的資料夾讀資料很快，不給取消；放圖片時和原本一樣也可以按進度面板的「中斷」）

function progressText(p: FullBackupProgress | null): string | null {
  if (!p) return null;
  const bytes = p.bytesTotal > 0 ? `（${sizeText(p.bytesDone)} / ${sizeText(p.bytesTotal)}）` : '';
  if (p.total > 0) return `${p.phase === 'read' ? '已經檢查' : '已經做完'} ${p.done} / ${p.total} 張圖片${bytes}`;
  return bytes ? `已經處理${bytes}` : null;
}

export interface BackupZipActionsProps {
  device: FlowDevice;
  syncDevice: SyncTextDevice;
  /** 同步控制器（手機上還沒建好時 null） */
  sync: DesktopSync | null;
  /** 同步模式是 active（已經加入雲端的資料） */
  syncActive: boolean;
  /** 畫面上目前的資料 */
  data: unknown;
  /** 其他動作正在做（設定頁的 isSyncing） */
  busy: boolean;
  setBusy: (busy: boolean) => void;
  /** 電腦版「還原以前的資料夾備份」的進度（走原本的進度面板）清掉用 */
  clearProgress?: () => void;
}

const cardButton =
  'p-6 md:p-8 rounded-3xl md:rounded-[40px] bg-white/60 border-2 border-white transition-all group shadow-sm disabled:opacity-50 text-sky-950';

const promptButton =
  'px-4 py-2.5 rounded-2xl bg-white border-2 border-sky-300 text-sky-700 text-[13px] md:text-sm font-black hover:bg-sky-50 transition-colors text-left';

export interface MissingImagesPromptProps {
  /** 資料用到、這支手機沒有的圖片張數 */
  missing: number;
  /** 其中雲端有、可以先下載的張數 */
  downloadable: number;
  downloadableBytes: number;
  /** 已經下載過一次，還是有缺 */
  afterDownload: boolean;
  onChoose: (choice: MissingImagesChoice) => void;
}

/** 手機匯出前缺圖片時的詢問（D18）：先下載缺的、照樣匯出，或取消 */
export const MissingImagesPrompt = ({ missing, downloadable, downloadableBytes, afterDownload, onChoose }: MissingImagesPromptProps) => (
  <div role="dialog" aria-label="有圖片這支手機還沒有" className="p-4 md:p-5 rounded-2xl bg-amber-50 border-2 border-amber-200 space-y-3 text-left">
    <p className="text-[13px] md:text-sm font-bold text-amber-800 whitespace-pre-line break-words">
      {afterDownload ? STILL_MISSING_AFTER_DOWNLOAD_TEXT : missingImagesPromptText(missing, downloadable)}
    </p>
    <div className="flex flex-col gap-2">
      {downloadable > 0 && (
        <button type="button" onClick={() => onChoose('download')} className={promptButton}>
          {downloadMissingFirstLabel(downloadable, downloadableBytes)}
        </button>
      )}
      <button type="button" onClick={() => onChoose('export')} className={promptButton}>
        {exportAnywayLabel(missing)}
      </button>
      <button type="button" onClick={() => onChoose('cancel')} className="text-[13px] md:text-sm font-black text-amber-700 underline self-start">
        取消，不匯出
      </button>
    </div>
  </div>
);

/** 正在做哪一步和進度；可以取消的步驟有「取消」鈕 */
export const BackupStepStatus = ({ step, detail, onCancel }: { step: BackupStep; detail: string | null; onCancel: () => void }) => (
  <div role="status" className="p-4 rounded-2xl bg-sky-50 border border-sky-200 flex flex-wrap items-center gap-3 text-left max-md:flex-col max-md:items-stretch">
    <div className="flex-1 min-w-0 space-y-1">
      <p className="text-[13px] md:text-sm font-black text-sky-900 break-words">{STEP_TEXT[step]}</p>
      {detail && <p className="text-[12px] md:text-xs font-bold text-sky-600">{detail}</p>}
    </div>
    {CANCELLABLE.has(step) && (
      <button
        type="button"
        onClick={onCancel}
        className="px-4 py-2 rounded-2xl bg-white border-2 border-rose-200 text-rose-600 text-[13px] md:text-sm font-black inline-flex items-center justify-center gap-1"
      >
        <X className="w-4 h-4" /> 取消
      </button>
    )}
  </div>
);

const BackupZipActions = ({ device, syncDevice, sync, syncActive, data, busy, setBusy, clearProgress }: BackupZipActionsProps) => {
  const [step, setStep] = useState<BackupStep | null>(null);
  const [progress, setProgress] = useState<FullBackupProgress | null>(null);
  const [prompt, setPrompt] = useState<{ info: MissingImagesInfo; afterDownload: boolean } | null>(null);
  const answer = useRef<((choice: MissingImagesChoice) => void) | null>(null);
  /** 正在做的是 zip 還是以前的資料夾（取消的方法不同） */
  const kind = useRef<'zip' | 'folder'>('zip');
  const dataRef = useRef(data);
  dataRef.current = data;

  // 離開設定頁時還在等選擇：當成取消
  useEffect(() => () => answer.current?.('cancel'), []);

  const markGalleryChanged = () => {
    const g = currentGallerySync();
    if (g) g.markChanged();
    else void getGallerySync().then((later) => later?.markChanged());
  };

  /** 做一件事：期間按鈕停用、顯示步驟；做完 alert 結果 */
  const run = async (what: 'zip' | 'folder', work: () => Promise<string | null>) => {
    if (busy || step) return;
    kind.current = what;
    setBusy(true);
    setStep(null);
    setProgress(null);
    let message: string | null;
    try {
      message = await work();
    } catch (error) {
      message = `發生了沒預料到的錯誤：${error instanceof Error ? error.message : String(error)}`;
    } finally {
      setStep(null);
      setProgress(null);
      setPrompt(null);
      answer.current = null;
      setBusy(false);
      clearProgress?.();
    }
    if (message) alert(message);
  };

  const onStep = (s: BackupStep) => {
    setStep(s);
    setProgress(null);
  };

  const handleExport = () =>
    run('zip', async () =>
      runZipExport({
        port: await loadFullBackupPort(),
        data: dataRef.current,
        device,
        confirm: (message) => confirm(message),
        onProgress: setProgress,
        onStep,
        ...(device === 'phone'
          ? {
              countMissing: async (): Promise<MissingImagesInfo> => {
                const refs = referencedGalleryNames(dataRef.current);
                const [local, gallery] = await Promise.all([loadPhoneGalleryNames(), getGallerySync()]);
                const st = gallery?.getStatus() ?? null;
                const missing = local ? refs.filter((n) => !local.has(n)).length : st ? st.missingLocal + st.missingEverywhere : 0;
                const dl = st?.downloadAll ?? null;
                const downloadable = Math.min(missing, dl?.remaining ?? 0);
                return { missing, downloadable, downloadableBytes: downloadable > 0 && dl ? dl.remainingBytes : 0 };
              },
              chooseMissing: (info: MissingImagesInfo, afterDownload: boolean) =>
                new Promise<MissingImagesChoice>((resolve) => {
                  setStep(null);
                  answer.current = resolve;
                  setPrompt({ info, afterDownload });
                }),
              downloadMissing: async () => {
                const gallery = await getGallerySync();
                return gallery ? gallery.downloadAll() : null;
              },
            }
          : {}),
      }),
    );

  const handleRestore = () =>
    run('zip', async () =>
      runZipRestore({
        port: await loadFullBackupPort(),
        sync,
        syncActive,
        device,
        syncDevice,
        confirm: (message) => confirm(message),
        markGalleryChanged,
        onProgress: setProgress,
        onStep,
      }),
    );

  const handleFolderRestore = () =>
    run('folder', async () => {
      if (!window.electronAPI || !sync) return null;
      return runFolderRestore({
        api: window.electronAPI,
        sync,
        syncDevice,
        confirm: (message) => confirm(message),
        markGalleryChanged,
        onStep,
      });
    });

  const choose = (choice: MissingImagesChoice) => {
    const resolve = answer.current;
    answer.current = null;
    setPrompt(null);
    resolve?.(choice);
  };

  const handleCancel = async () => {
    if (step === 'download') {
      (await getGallerySync())?.stopDownloadAll();
      return;
    }
    if (kind.current === 'folder') {
      // 電腦版資料夾還原：和原本的「中斷」一樣
      await window.electronAPI?.cancelCloudSync?.();
      return;
    }
    await (await loadFullBackupPort())?.cancel();
  };

  const working = busy || step !== null || prompt !== null;
  const detail = progressText(progress);

  return (
    <div className="space-y-4 md:space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 md:gap-8 text-sky-950">
        <button type="button" disabled={working} onClick={() => void handleExport()} className={`${cardButton} hover:border-sky-400`}>
          <FileArchive className="w-10 h-10 md:w-12 md:h-12 mx-auto mb-4 text-sky-500 group-hover:scale-110 transition-transform" />
          <h3 className="text-[16px] md:text-lg font-black text-sky-900 mb-2">匯出完整備份</h3>
          <p className="text-[12px] md:text-xs font-bold text-sky-600">所有資料和圖庫圖片存成一個 zip 檔（沒有加密）</p>
        </button>
        <button type="button" disabled={working} onClick={() => void handleRestore()} className={`${cardButton} hover:border-emerald-400`}>
          <Upload className="w-10 h-10 md:w-12 md:h-12 mx-auto mb-4 text-emerald-400 group-hover:scale-110 transition-transform" />
          <h3 className="text-[16px] md:text-lg font-black text-sky-900 mb-2">還原完整備份</h3>
          <p className="text-[12px] md:text-xs font-bold text-sky-600">選之前匯出的 zip 檔來還原</p>
        </button>
      </div>

      {prompt && (
        <MissingImagesPrompt
          missing={prompt.info.missing}
          downloadable={prompt.info.downloadable}
          downloadableBytes={prompt.info.downloadableBytes}
          afterDownload={prompt.afterDownload}
          onChoose={choose}
        />
      )}

      {step && <BackupStepStatus step={step} detail={detail} onCancel={() => void handleCancel()} />}

      {device === 'computer' && (
        <button
          type="button"
          disabled={working}
          onClick={() => void handleFolderRestore()}
          className="text-[10px] md:text-xs font-black text-sky-400 hover:text-sky-600 underline disabled:opacity-50"
        >
          還原以前的資料夾備份
        </button>
      )}
    </div>
  );
};

export default BackupZipActions;
