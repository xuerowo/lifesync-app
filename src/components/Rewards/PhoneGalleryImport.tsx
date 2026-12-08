// 手機的獎勵庫：從相簿加圖片進卡池（手機版第 5 階段，第 5 階段計畫的 D8、D13，WP10）。
// 只在 Android App 裡出現（卡池設定 PoolConfig 用 detectPlatform() === 'capacitor' 判斷）；電腦版照舊是「從資料夾加入圖片」。
// - PhoneGalleryImportCard：選稀有度、打卡池名稱（預設「相簿 2026-11-25」）、按「從相簿選圖片」開系統的相片挑選器，
//   選好的圖片存進手機的圖庫（檔名是內容雜湊名），建立一個圖庫卡池（content = 'gallery\<檔名>' 的清單、folderPath = 卡池名稱）。
//   不改 rewardFolderPath（那是電腦版資料夾路徑的欄位）。
// 文字和計算在 src/domain/galleryImport.ts。

import { useState } from 'react';
import { ChevronDown, ImageIcon, Plus, RotateCw } from 'lucide-react';
import { useAppData } from '../../contexts/useAppData.ts';
import { RARITY_NAMES } from '../../constants/index.tsx';
import { RARITIES } from '../../domain/lottery.ts';
import {
  checkGalleryPoolName, defaultGalleryPoolName, galleryPickerFailureText, planGalleryImport,
} from '../../domain/galleryImport.ts';
import type { GalleryPickOutcome } from '../../domain/galleryImport.ts';
import { currentGallerySync } from '../../platform/gallerySyncInstance.ts';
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
