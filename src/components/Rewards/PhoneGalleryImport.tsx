// 手機的獎勵庫：從相簿加圖片進卡池、展開卡池時下載缺的圖（手機版第 5 階段，第 5 階段計畫的 D8、D13，WP10）。
// 只在 Android App 裡出現（RewardsView 用 detectPlatform() === 'capacitor' 判斷）；電腦版照舊是「從資料夾加入圖片」。
// - PhoneGalleryImportCard：選稀有度、打卡池名稱（預設「相簿 2026-11-25」）、按「從相簿選圖片」開系統的相片挑選器，
//   選好的圖片存進手機的圖庫（檔名是內容雜湊名），建立一個圖庫卡池（content = 'gallery\<檔名>' 的清單、folderPath = 卡池名稱）。
//   不改 rewardFolderPath（那是電腦版資料夾路徑的欄位）。
// - PoolDownloadButton：卡池預覽在行動數據時不自動下載（IpcImage autoDownload 'unmetered'），
//   這裡給一個「下載這個卡池的 N 張（約 X MB）」一次下載這個卡池缺的圖。
// 文字和計算在 src/domain/galleryImport.ts。

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Download, ImageIcon, Plus, RotateCw } from 'lucide-react';
import { useAppData } from '../../contexts/useAppData.ts';
import { RARITY_NAMES } from '../../constants/index.tsx';
import { RARITIES } from '../../domain/lottery.ts';
import {
  POOL_DOWNLOAD_NOTE, checkGalleryPoolName, defaultGalleryPoolName, galleryPickerFailureText, missingPoolImages,
  planGalleryImport, poolDownloadButtonText, poolDownloadBytes, poolDownloadProgressText,
} from '../../domain/galleryImport.ts';
import type { GalleryPickOutcome } from '../../domain/galleryImport.ts';
import { downloadGalleryImage, watchGalleryPasses } from '../../platform/galleryImages.ts';
import { currentGallerySync, getGallerySync } from '../../platform/gallerySyncInstance.ts';
import type { GallerySync } from '../../platform/galleryTypes.ts';
import type { Rarity } from '../../types/data.ts';

// ── 從相簿加圖片 ───────────────────────────────────────────────────────────────

/** 加圖片用到的外部功能（測試時換成假的） */
export interface PhoneGalleryImportDeps {
  /** 開相片挑選器（phoneGalleryPort.ts 的 pickGalleryImages） */
  pick: () => Promise<({ ok: true } & GalleryPickOutcome) | { ok: false; code: string; message: string }>;
  /** 告訴圖庫同步有新圖片（排一輪上傳）；圖庫同步還沒建好時什麼都不做 */
  markChanged: () => void;
  now: () => Date;
  newId: () => string;
}

const defaultImportDeps: PhoneGalleryImportDeps = {
  // 動態載入：電腦版不會載入手機外掛的程式
  pick: async () => (await import('../../platform/phoneGalleryPort.ts')).pickGalleryImages(),
  markChanged: () => currentGallerySync()?.markChanged(),
  now: () => new Date(),
  newId: () => crypto.randomUUID(),
};

interface ImportSummary {
  tone: 'ok' | 'warn';
  headline: string;
  details: string[];
}

export function PhoneGalleryImportCard({ deps = defaultImportDeps }: { deps?: PhoneGalleryImportDeps }) {
  const { updateData } = useAppData();
  const [rarity, setRarity] = useState<Rarity>('N');
  // null = 用戶還沒改過，顯示今天的預設名稱（隔天打開也會是新的日期）
  const [poolNameInput, setPoolNameInput] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const poolName = poolNameInput ?? defaultGalleryPoolName(deps.now());
  const nameCheck = checkGalleryPoolName(poolName);
  // 打字時只先提醒斜線；空白等按下按鈕才說
  const liveError = !nameCheck.ok && /[\\/]/.test(poolName) ? nameCheck.message : null;
  const [submitError, setSubmitError] = useState<string | null>(null);
  const nameError = liveError ?? submitError;

  const pickImages = async () => {
    if (busy) return;
    if (!nameCheck.ok) {
      setSubmitError(nameCheck.message);
      return;
    }
    setSubmitError(null);
    setBusy(true);
    try {
      let result: Awaited<ReturnType<PhoneGalleryImportDeps['pick']>>;
      try {
        result = await deps.pick();
      } catch (e) {
        console.error('[PhoneGalleryImport] 開不了相片挑選器:', e);
        result = { ok: false, code: 'UNKNOWN', message: e instanceof Error ? e.message : String(e) };
      }
      if (!result.ok) {
        setSummary({ tone: 'warn', headline: galleryPickerFailureText(result.code), details: [] });
        return;
      }
      const plan = planGalleryImport(result, { id: deps.newId(), poolName: nameCheck.name, rarity });
      if (!plan) {
        // 沒選就關掉：什麼都不做
        setSummary(null);
        return;
      }
      const prize = plan.prize;
      if (prize) {
        updateData(prev => ({ ...prev, lotteryPrizes: { ...prev.lotteryPrizes, [rarity]: [...prev.lotteryPrizes[rarity], prize] } }));
        deps.markChanged();
        // 下一批又用當天的預設名稱
        setPoolNameInput(null);
      }
      setSummary({ tone: plan.failed > 0 ? 'warn' : 'ok', headline: plan.headline, details: plan.details });
    } finally {
      setBusy(false);
    }
  };

  return (
    // 外框和電腦版「從資料夾加入圖片」相同（Android 平板寬度時也和旁邊的卡片一致）
    <div className="bg-sky-900/5 backdrop-blur-xl rounded-[40px] max-md:rounded-3xl p-8 max-md:p-5 border border-white/50 shadow-xl flex flex-col justify-between">
      <div>
        <div className="flex items-center gap-3 mb-4">
          <div className="p-2 bg-sky-100 rounded-xl text-sky-500"><ImageIcon className="w-5 h-5" /></div>
          <h3 className="text-[18px] font-black text-sky-900">從相簿加入圖片</h3>
        </div>
        <div className="space-y-3">
          <label className="block">
            <span className="block mb-1 ml-1 text-[12px] font-black text-sky-700">卡池名稱</span>
            <input
              type="text"
              value={poolName}
              onChange={(e) => { setPoolNameInput(e.target.value); setSubmitError(null); }}
              aria-label="卡池名稱"
              aria-invalid={nameError ? true : undefined}
              className={`w-full bg-white px-4 py-3 rounded-2xl text-[14px] font-bold text-sky-800 outline-none border-2 shadow-sm ${nameError ? 'border-rose-300' : 'border-transparent focus:border-sky-300'}`}
            />
          </label>
          {nameError && <p className="ml-1 text-[12px] font-bold text-rose-500">{nameError}</p>}
          <label className="block">
            <span className="block mb-1 ml-1 text-[12px] font-black text-sky-700">加到哪個稀有度</span>
            <span className="relative block">
              <select
                value={rarity}
                onChange={(e) => setRarity(e.target.value as Rarity)}
                aria-label="加入哪個稀有度的卡池"
                className="w-full appearance-none bg-white px-4 py-3 rounded-2xl text-[14px] font-black text-sky-800 outline-none border-2 border-transparent focus:border-sky-300"
              >
                {[...RARITIES].reverse().map(r => <option key={r} value={r}>{r} 級卡池（{RARITY_NAMES[r]}）</option>)}
              </select>
              <ChevronDown className="absolute right-4 top-1/2 -translate-y-1/2 w-4 h-4 text-sky-400 pointer-events-none" />
            </span>
          </label>
        </div>
      </div>
      <div className="mt-5">
        <button
          onClick={() => void pickImages()}
          disabled={busy}
          className={`w-full py-3.5 rounded-2xl text-[15px] font-black flex items-center justify-center gap-2 shadow-xl transition-colors ${busy ? 'bg-slate-400/20 text-slate-400' : 'bg-slate-900/10 border border-slate-900/20 text-slate-900 active:bg-slate-900/20'}`}
        >
          {busy ? <RotateCw className="w-5 h-5 animate-spin" /> : <Plus className="w-5 h-5" />}
          {busy ? '選圖片中……' : '從相簿選圖片'}
        </button>
        <p className="mt-2 ml-1 text-[12px] font-bold text-sky-600">一次最多選 50 張，一張最多 32 MB。</p>
        {summary && (
          <div role="status" className={`mt-3 p-3 rounded-2xl border text-[12px] font-bold leading-relaxed ${summary.tone === 'ok' ? 'bg-emerald-50/80 border-emerald-200 text-emerald-700' : 'bg-amber-50/80 border-amber-200 text-amber-700'}`}>
            <p>{summary.headline}</p>
            {summary.details.length > 0 && (
              <ul className="mt-1 space-y-0.5">
                {summary.details.map((line, i) => <li key={i}>・{line}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── 展開卡池時下載缺的圖 ───────────────────────────────────────────────────────

/** 下載按鈕用到的外部功能（測試時換成假的） */
export interface PoolDownloadDeps {
  /** 圖庫同步（沒有時 null：沒辦法下載，不顯示按鈕） */
  getSync: () => Promise<GallerySync | null>;
  /** 網路狀態；讀不到時 null（當成用行動數據） */
  environment: () => Promise<{ connected: boolean; unmetered: boolean } | null>;
  /** 這支手機圖庫裡有的檔名；讀不到時 null（不顯示按鈕） */
  localNames: () => Promise<ReadonlySet<string> | null>;
  /** 一律下載一張（畫面上的這張圖會跟著顯示出來） */
  download: (name: string) => Promise<void>;
}

const defaultPoolDownloadDeps: PoolDownloadDeps = {
  getSync: async () => currentGallerySync() ?? (await getGallerySync()),
  async environment() {
    try {
      const { LifeSyncGallery } = await import('../../platform/galleryStorePlugin.ts');
      const env = await LifeSyncGallery.environment();
      return { connected: env.connected === true, unmetered: env.connected === true && env.unmetered === true };
    } catch (e) {
      console.error('[PoolDownload] 讀不到網路狀態:', e);
      return null;
    }
  },
  async localNames() {
    try {
      const { LifeSyncGallery } = await import('../../platform/galleryStorePlugin.ts');
      const { files } = await LifeSyncGallery.list();
      return new Set(files.map(f => f.name));
    } catch (e) {
      console.error('[PoolDownload] 讀不到手機的圖庫:', e);
      return null;
    }
  },
  download: downloadGalleryImage,
};

/**
 * 雲端上每張圖的加密檔大小（圖庫同步上一輪比對出來、這台還沒有的那些）。
 * 只有協調者（gallerySync.ts）有 lastPlan；拿不到時是空的，按鈕上就不寫大小。
 */
function cloudSizesOf(sync: GallerySync): Map<string, number | null> {
  const sizes = new Map<string, number | null>();
  const lastPlan = (sync as { lastPlan?: () => { downloads?: ReadonlyArray<{ name: string; cloudSize: number | null }> } | null }).lastPlan;
  if (typeof lastPlan !== 'function') return sizes;
  try {
    for (const d of lastPlan.call(sync)?.downloads ?? []) sizes.set(d.name, d.cloudSize);
  } catch {
    // 拿不到就不寫大小
  }
  return sizes;
}

type PoolDownloadState =
  | { kind: 'hidden' }
  | { kind: 'ready'; missing: string[]; bytes: number | null }
  | { kind: 'downloading'; done: number; total: number };

/** 同時下載幾張（和圖庫同步的下載數一樣） */
const POOL_DOWNLOAD_CONCURRENCY = 2;

/**
 * 展開的卡池預覽上方：用行動數據、而且這個卡池有圖片還沒下載時，顯示「下載這個卡池的 N 張（約 X MB）」。
 * Wi-Fi（會自動下載）、沒網路、沒有圖庫同步、全部都有了的時候什麼都不顯示。
 */
export function PoolDownloadButton({ content, deps = defaultPoolDownloadDeps }: { content: readonly string[]; deps?: PoolDownloadDeps }) {
  const [state, setState] = useState<PoolDownloadState>({ kind: 'hidden' });
  const [refresh, setRefresh] = useState(0);
  const downloading = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const contentKey = content.join('\n');

  useEffect(() => {
    let cancelled = false;
    let unwatch: (() => void) | null = null;
    void (async () => {
      const sync = await deps.getSync();
      if (cancelled) return;
      if (!sync) { setState({ kind: 'hidden' }); return; }
      // 圖庫同步每做完一輪（可能背景下載了幾張、網路變了）再看一次
      unwatch = watchGalleryPasses(sync, () => setRefresh(n => n + 1));
      const env = await deps.environment();
      if (cancelled || downloading.current) return;
      // 讀不到網路狀態時當成用行動數據（和圖庫同步一樣保守）；沒網路、Wi-Fi 都不顯示
      if (env && (!env.connected || env.unmetered)) { setState({ kind: 'hidden' }); return; }
      const local = await deps.localNames();
      if (cancelled || downloading.current) return;
      const missing = local ? missingPoolImages(contentKey === '' ? [] : contentKey.split('\n'), local) : [];
      setState(missing.length > 0 ? { kind: 'ready', missing, bytes: poolDownloadBytes(missing, cloudSizesOf(sync)) } : { kind: 'hidden' });
    })();
    return () => {
      cancelled = true;
      unwatch?.();
    };
  }, [contentKey, deps, refresh]);

  const downloadAll = async (missing: readonly string[]) => {
    if (downloading.current) return;
    downloading.current = true;
    let done = 0;
    setState({ kind: 'downloading', done, total: missing.length });
    const queue = [...missing];
    const worker = async () => {
      for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
        try {
          await deps.download(name);
        } catch (e) {
          console.error('[PoolDownload] 下載失敗:', e);
        }
        done += 1;
        if (mounted.current) setState({ kind: 'downloading', done, total: missing.length });
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(POOL_DOWNLOAD_CONCURRENCY, missing.length) }, worker));
    } finally {
      downloading.current = false;
      // 再看一次還缺幾張（下載不了的會留在按鈕上）
      if (mounted.current) setRefresh(n => n + 1);
    }
  };

  if (state.kind === 'hidden') return null;
  return (
    <div className="mb-3 flex flex-col gap-1.5">
      <p className="text-[12px] font-bold text-gray-500">{POOL_DOWNLOAD_NOTE}</p>
      <button
        onClick={() => { if (state.kind === 'ready') void downloadAll(state.missing); }}
        disabled={state.kind === 'downloading'}
        className="w-full flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl bg-sky-500 text-white text-[13px] font-black shadow-sm active:bg-sky-600 disabled:bg-sky-300"
      >
        {state.kind === 'downloading' ? <RotateCw className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
        {state.kind === 'downloading' ? poolDownloadProgressText(state.done, state.total) : poolDownloadButtonText(state.missing.length, state.bytes)}
      </button>
    </div>
  );
}
