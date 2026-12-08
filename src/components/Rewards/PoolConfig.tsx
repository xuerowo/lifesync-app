import { useState, useRef, useCallback } from 'react';
import { motion } from 'framer-motion';
import IpcImage from '../Shared/IpcImage.tsx';
import EditableContent from '../Shared/EditableContent.tsx';
import MoreActionsButton from '../Shared/MoreActionsButton.tsx';
import { Percent, CheckCircle2, Zap, ImageIcon, Search, ChevronDown, Plus, Trash2, RotateCw, ArrowUp } from 'lucide-react';
import { useAppData } from '../../contexts/useAppData.ts';
import { RARITY_STYLES, RARITY_NAMES } from '../../constants/index.tsx';
import { useOutsideTap } from '../../hooks/useOutsideTap.ts';
import { RARITIES, movePoolPrize, prizeKeys, removePoolPrize, updatePoolPrize } from '../../domain/lottery.ts';
import { toNonNegativeNumber } from '../../domain/inputs.ts';
import { PhoneGalleryImportCard } from './PhoneGalleryImport.tsx';
import { detectPlatform } from '../../platform/detect.ts';
import { lastPathSegment } from '../../shared/galleryNames.ts';
import { focusCardTextField } from '../../utils/cardFocus.ts';
import type { ImagePoolPrize, Rarity } from '../../types/data.ts';
import type { ScanFolderResult } from '../../types/electronApi.ts';

interface PoolConfigProps {
  /** 正在掃描資料夾（加入卡池的按鈕顯示「掃描中」） */
  isScanning: boolean;
  setIsScanning: (scanning: boolean) => void;
  /** 圖庫預覽要不要模糊 */
  blurImages: boolean;
  setBlurImages: (blur: boolean) => void;
}

/** 抽卡大廳的「卡池設定」：機率分布、加入圖片、各稀有度的獎品 */
const PoolConfig = ({ isScanning, setIsScanning, blurImages, setBlurImages }: PoolConfigProps) => {
  const { data, updateData } = useAppData();
  // Android App：「從資料夾加入圖片」換成「從相簿加入圖片」，展開的卡池缺的圖自動下載（第 5 階段計畫 D8、D13）
  const onPhone = detectPlatform() === 'capacitor';

  const [expandedImagePools, setExpandedImagePools] = useState<Record<string, boolean>>({});

  // 手指點按時，獎品卡片右上角的「⋯」打開的選單（同時只開一張；值是 `稀有度:卡片 key`）。
  // 有滑鼠時用不到：選單照舊是滑鼠移到卡片上才出現
  const [openPrizeMenu, setOpenPrizeMenu] = useState<string | null>(null);
  // 選單裡「移到其他稀有度」有沒有展開
  const [prizeMoveOpen, setPrizeMoveOpen] = useState(false);
  const prizeMenuRef = useRef<HTMLDivElement>(null);
  const closePrizeMenu = useCallback(() => { setOpenPrizeMenu(null); setPrizeMoveOpen(false); }, []);
  useOutsideTap(prizeMenuRef, openPrizeMenu !== null, closePrizeMenu);

  const scanRewardFolder = async (folderPath: string, targetRarity: Rarity = 'R') => {
    if (!folderPath || !folderPath.trim()) { alert('請輸入資料夾路徑'); return; }
    setIsScanning(true);
    try {
      let result: ScanFolderResult;
      if (window.electronAPI) {
        result = await window.electronAPI.scanFolder(folderPath.trim());
      } else {
        const response = await fetch('/api/rewards/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folderPath: folderPath.trim() }) });
        const body: unknown = await response.json();
        // 和原本的 JS 一樣不檢查回應的格式：server.ts 失敗（非 2xx）時回 { error }，成功時回 ScanFolderResult 的成功格式
        if (!response.ok) throw new Error((body as { error?: string }).error);
        result = body as ScanFolderResult;
      }

      if (result.success) {
        let finalImages = Array.isArray(result.images) ? result.images.map(img => img.path) : [];
        if (finalImages.length === 0) {
          // 不建立空卡池：空卡池抽不到任何東西
          alert('這個資料夾裡沒有圖片，未加入卡池。');
          return;
        }

        const scannedCount = finalImages.length;
        let failedCount = 0;

        // 如果在 Electron 環境，進行同步下載到 app 資料夾
        if (window.electronAPI) {
          const syncResult = await window.electronAPI.syncImages(finalImages);
          if (syncResult.success) {
            // 以主程序實際複製成功的圖片為準，而不是掃描到的張數
            finalImages = Array.isArray(syncResult.images) ? syncResult.images.map(img => img.path) : [];
            failedCount = Math.max(0, scannedCount - finalImages.length);
            if (finalImages.length === 0) {
              alert(`圖片全部複製失敗（共 ${scannedCount} 張），未加入卡池。`);
              return;
            }
          } else {
            console.error('同步圖片失敗:', syncResult.error);
            // 失敗時仍保留原始路徑作為備援，或視情況報錯
          }
        }

        const imagePoolPrize: ImagePoolPrize = { id: crypto.randomUUID(), type: 'image-pool', content: finalImages, folderPath: folderPath.trim() };
        updateData(prev => ({ ...prev, rewardFolderPath: folderPath.trim(), lotteryPrizes: { ...prev.lotteryPrizes, [targetRarity]: [...prev.lotteryPrizes[targetRarity], imagePoolPrize] } }));
        if (failedCount > 0) {
          alert(`已加入 ${targetRarity} 級卡池，但有部分圖片複製失敗：成功 ${finalImages.length} 張，失敗 ${failedCount} 張。`);
        } else {
          alert(`已把 ${finalImages.length} 張圖片加入 ${targetRarity} 級卡池。`);
        }
      } else { alert(`掃描失敗：${result.error}`); }
    } catch (error) {
      // 這裡丟出來的都是 Error（fetch、JSON 解析、上面自己丟的、主程序呼叫失敗），as 只是型別上的說法
      alert(`掃描失敗：${(error as Error).message}`);
    } finally { setIsScanning(false); }
  };

  return (
    <div className="space-y-8 max-md:space-y-6 animate-in slide-up">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-white/60 backdrop-blur-xl rounded-[40px] max-md:rounded-3xl p-8 max-md:p-5 border border-white shadow-xl">
          <div className="flex justify-between items-center mb-6 max-md:flex-wrap max-md:gap-3">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-sky-100 rounded-xl text-sky-500"><Percent className="w-5 h-5" /></div>
              <h3 className="text-xl font-black text-sky-900">機率分布</h3>
            </div>
            {(() => {
              const total = Object.values(data.lotteryProbability).reduce((a, b) => a + b, 0);
              return (
                <motion.div
                  layout
                  initial={{ opacity: 0, x: 10 }}
                  animate={{ opacity: 1, x: 0 }}
                  className={`flex items-center gap-2 px-4 py-2 rounded-2xl font-black text-[10px] border transition-colors duration-500 ${
                    total === 100 ? 'bg-emerald-50 text-emerald-600 border-emerald-100' :
                    total > 100 ? 'bg-rose-50 text-rose-500 border-rose-100' :
                    'bg-amber-50 text-amber-600 border-amber-100'
                  }`}
                >
                  {total === 100 ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Zap className="w-3.5 h-3.5 animate-pulse" />}
                  目前總和：{total}%
                  {total !== 100 && <span className="opacity-60">（總和要剛好 100%）</span>}
                </motion.div>
              );
            })()}
          </div>
          <div className="h-16 w-full bg-gray-900/5 rounded-[2rem] p-1.5 mb-4 shadow-inner border border-white/60 flex overflow-hidden">
            <div className="flex-grow flex rounded-[1.6rem] overflow-hidden shadow-2xl relative">
              <div className="absolute inset-0 z-10 pointer-events-none bg-gradient-to-b from-white/30 via-white/5 to-black/10" />
              {RARITIES.map(r => {
                const style = RARITY_STYLES[r];
                const prob = data.lotteryProbability[r];
                if (prob <= 0) return null;
                // 手機寬度：太窄的一段（不到 10%，360px 寬時不到約 27px）放不下「SSR」這類字，會蓋到隔壁，就不寫字；
                // 各稀有度的數字在下面的格子裡都看得到
                const labelClass = prob < 10 ? 'max-md:hidden' : '';
                return (<div key={r} className={`h-full transition-all duration-1000 flex items-center justify-center relative group bg-gradient-to-r ${style.gradient} border-r border-white/30 last:border-r-0`} style={{ width: `${prob}%` }}>{(r === 'UR' || r === 'SSR') && (<div className="absolute inset-0 animate-pulse bg-white/20 mix-blend-overlay" />)}<div className={`relative z-20 flex flex-col items-center -gap-1 pointer-events-none ${labelClass}`}><span className="text-[10px] font-black text-white drop-shadow-[0_2px_4px_rgba(0,0,0,0.3)]">{r}</span><span className="text-[7px] font-black text-white/90 drop-shadow-sm">{prob}%</span></div><div className="absolute inset-0 bg-white/30 opacity-0 group-hover:opacity-100 transition-opacity z-30" /></div>);
              })}
            </div>
          </div>
          <p className="text-xs font-bold text-sky-500 mb-6">
            稀有度由低到高：{(['N', 'R', 'SR', 'SSR', 'UR'] satisfies Rarity[]).map(r => `${r} ${RARITY_NAMES[r]}`).join('、')}
          </p>
          <div className="grid grid-cols-3 sm:grid-cols-5 gap-4">
            {RARITIES.map(r => (
              <div key={r} className={`relative group p-4 rounded-3xl border-2 transition-all ${RARITY_STYLES[r].lightBg} ${RARITY_STYLES[r].border} hover:bg-white`}><div className="flex justify-between items-start mb-2"><span className={`text-xs font-black ${RARITY_STYLES[r].color}`}>{r}</span>{RARITY_STYLES[r].icon}</div><div className="flex items-baseline gap-1"><input type="number" min="0" aria-label={`${r}（${RARITY_NAMES[r]}）的機率`} value={data.lotteryProbability[r]} onChange={(e) => updateData(prev => ({ ...prev, lotteryProbability: { ...prev.lotteryProbability, [r]: toNonNegativeNumber(e.target.value) } }))} className={`w-full bg-transparent text-2xl font-black ${RARITY_STYLES[r].color} outline-none`} /><span className="text-xs font-bold text-gray-400">%</span></div></div>
            ))}
          </div>
        </div>
        {onPhone ? <PhoneGalleryImportCard /> : (
        <div className="bg-sky-900/5 backdrop-blur-xl rounded-[40px] max-md:rounded-3xl p-8 max-md:p-5 border border-white/50 shadow-xl flex flex-col justify-between">
          <div><div className="flex items-center gap-3 mb-6"><div className="p-2 bg-sky-100 rounded-xl text-sky-500"><ImageIcon className="w-5 h-5" /></div><h3 className="text-xl font-black text-sky-900">從資料夾加入圖片</h3></div><div className="space-y-4"><div className="relative"><input type="text" value={data.rewardFolderPath} onChange={(e) => updateData(prev => ({ ...prev, rewardFolderPath: e.target.value }))} placeholder="資料夾路徑" aria-label="圖片資料夾路徑" className="w-full bg-white p-4 pl-10 rounded-2xl text-sm font-bold text-sky-800 outline-none border-2 border-transparent focus:border-sky-300 shadow-sm" /><Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" /></div><div className="relative flex-grow"><select id="targetRarity" aria-label="加入哪個稀有度的卡池" className="w-full appearance-none bg-white p-4 rounded-2xl text-sm font-black text-sky-800 outline-none border-2 border-transparent focus:border-sky-300 cursor-pointer"><option value="N">N 級卡池</option><option value="R">R 級卡池</option><option value="SR">SR 級卡池</option><option value="SSR">SSR 級卡池</option><option value="UR">UR 級卡池</option></select><ChevronDown className="absolute right-4 top-1/2 -translate-y-1/2 w-4 h-4 text-sky-400 pointer-events-none" /></div></div></div>
          <button onClick={() => { const targetRarity = (document.getElementById('targetRarity') as HTMLSelectElement).value as Rarity; /* 上面「加入哪個稀有度的卡池」的下拉選單，一定在畫面上；選項只有五種稀有度 */ scanRewardFolder(data.rewardFolderPath, targetRarity); }} disabled={isScanning} className={`group relative w-full mt-6 py-4 rounded-[1.5rem] font-black transition-all hover:-translate-y-2 hover:scale-[1.02] active:scale-95 flex items-center justify-center gap-2 overflow-hidden shadow-xl ${isScanning ? 'bg-slate-400/20 text-slate-400 cursor-wait' : 'bg-slate-900/10 backdrop-blur-md border border-slate-900/20 text-slate-900 hover:bg-slate-900/20'}`}>{!isScanning && (<div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/30 to-transparent -translate-x-full group-hover:animate-shine pointer-events-none" />)}{isScanning ? <RotateCw className="w-5 h-5 animate-spin" /> : <Plus className="w-5 h-5 group-hover:rotate-90 transition-transform duration-500" />}{isScanning ? '掃描中……' : '加入卡池'}</button>
        </div>
        )}
      </div>
      <div className="space-y-8 max-md:space-y-6">
        {RARITIES.map((rarity, idx) => {
          const prizes = data.lotteryPrizes[rarity];
          const keys = prizeKeys(prizes);
          const style = RARITY_STYLES[rarity];
          return (
            <div key={rarity} className={`bg-white/40 backdrop-blur-md rounded-[40px] max-md:rounded-3xl border-2 ${style.border} shadow-xl relative`} style={{ zIndex: 10 - idx }}>
              <div className={`p-6 max-md:px-5 max-md:py-4 bg-gradient-to-r ${style.gradient} relative overflow-hidden flex justify-between items-center rounded-t-[38px] max-md:rounded-t-[22px]`}><div className="absolute top-0 right-0 w-64 h-64 bg-white/10 rounded-full blur-3xl -translate-y-1/2 translate-x-1/3" /><div className="relative z-10 flex items-center gap-4"><div className="p-2 bg-white/20 backdrop-blur-sm rounded-xl text-white">{style.icon}</div><h3 className="text-3xl font-black text-white italic tracking-tighter">{rarity}</h3><span className="px-3 py-1 bg-white/20 rounded-full text-xs font-bold text-white backdrop-blur-sm border border-white/30">{prizes.length} 個獎品</span></div><button onClick={() => { updateData(prev => ({ ...prev, lotteryPrizes: { ...prev.lotteryPrizes, [rarity]: [...prev.lotteryPrizes[rarity], { id: crypto.randomUUID(), type: 'text', content: '' }] } })); }} className="group relative z-10 p-3 bg-white/20 hover:bg-white text-white hover:text-sky-600 rounded-2xl transition-all backdrop-blur-sm shadow-xl border border-white/30 hover:scale-110 active:scale-90" title="新增文字獎品"><Plus className="w-6 h-6 group-hover:rotate-90 transition-transform duration-500" /></button></div>
              <div className="p-6 max-md:p-4">
                {prizes.length === 0 ? (<div className={`py-12 text-center border-2 border-dashed ${style.border} rounded-3xl bg-white/30`}><p className={`${style.color} font-bold text-sm opacity-60`}>還沒有獎品</p></div>) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 max-md:gap-3">
                    {prizes.map((prize, pIdx) => {
                      const menuId = `${rarity}:${keys[pIdx]}`;
                      const menuOpen = openPrizeMenu === menuId;
                      return (
                      <div key={keys[pIdx]} onMouseDown={prize.type === 'text' ? focusCardTextField : undefined} className={`group bg-white hover:bg-sky-50 p-4 no-hover:pr-12 rounded-3xl border border-sky-100 shadow-sm hover:shadow-md transition-all duration-200 relative hover:z-20 flex flex-col h-auto ${prize.type === 'text' ? 'cursor-text' : ''} ${menuOpen ? 'z-20' : ''}`}>{/* 文字獎品：點卡片上的空白也能直接打字，見 utils/cardFocus.ts */}
                        <div className="flex items-start gap-4"><span className={`flex-shrink-0 w-8 h-8 flex items-center justify-center rounded-2xl text-xs font-black ${style.lightBg} ${style.color}`}>{pIdx + 1}</span><div className="flex-grow min-w-0 pt-1">
                          {prize.type === 'text' ? (
                            <EditableContent
                              initialValue={prize.content}
                              onSave={(newVal) => {
                                updateData(prev => ({
                                  ...prev,
                                  // 只改這一張卡片的獎品（見 domain/lottery.ts 的 findPrizeIndex）
                                  lotteryPrizes: updatePoolPrize(prev.lotteryPrizes, rarity, prize, pIdx, p => (p.type === 'text' ? { ...p, content: newVal } : p))
                                }));
                              }}
                              className="w-full bg-transparent font-bold text-gray-700 outline-none focus:text-sky-600 transition-colors border-b border-transparent focus:border-sky-200 pb-1 resize-none overflow-hidden block break-words whitespace-pre-wrap min-h-[1.5em]"
                              placeholder="請輸入獎勵內容"
                            />
                          ) : (
                            <div className="flex items-center gap-3">{prize.type === 'image-pool' ? (<div className="flex items-center gap-3 w-full"><div className="w-10 h-10 rounded-xl bg-amber-100 flex items-center justify-center text-amber-500"><ImageIcon className="w-5 h-5" /></div><div className="min-w-0"><div className="flex items-center gap-2"><span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 text-[9px] font-black">圖庫</span><p className="font-bold text-gray-700 break-all text-sm">{prize.folderPath && lastPathSegment(prize.folderPath)}</p></div><p className="text-[10px] font-bold text-amber-500 uppercase tracking-wider">{prize.content.length} 張圖片</p></div></div>) : (<div className="flex items-center gap-3"><div className="w-10 h-10 rounded-xl bg-sky-100 flex items-center justify-center text-sky-500"><ImageIcon className="w-5 h-5" /></div><span className="font-bold text-gray-700 break-all text-sm">{lastPathSegment(prize.content)}</span></div>)}</div>
                          )}
                        </div></div>
                        {/* 有滑鼠：滑鼠移到卡片上才出現右上角的小工具列（和原本一樣）。
                            手指點按：右上角固定有「⋯」，點了在下面打開有文字的選單；點選單以外的地方就收起。
                            contents 這層不產生任何方框，只是讓「點選單以外的地方」的判斷把「⋯」和選單算在一起 */}
                        <div ref={menuOpen ? prizeMenuRef : undefined} className="contents">
                        <MoreActionsButton
                          open={menuOpen}
                          onToggle={() => { setPrizeMoveOpen(false); setOpenPrizeMenu(menuOpen ? null : menuId); }}
                          className="absolute top-2.5 right-2 z-30"
                        />
                        <div data-open={menuOpen} className="absolute top-2 right-2 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity bg-white/80 backdrop-blur-sm p-1 rounded-xl shadow-sm z-30 pointer-events-none group-hover:pointer-events-auto no-hover:top-12 no-hover:flex-col no-hover:gap-0.5 no-hover:min-w-[10.5rem] no-hover:p-1.5 no-hover:bg-white no-hover:border no-hover:border-sky-100 no-hover:shadow-xl no-hover:rounded-2xl no-hover:data-[open=true]:opacity-100 no-hover:data-[open=true]:pointer-events-auto">
                          {prize.type === 'image-pool' && (<button onClick={() => { setExpandedImagePools(prev => ({ ...prev, [prize.id]: !prev[prize.id] })); closePrizeMenu(); }} title={expandedImagePools[prize.id] ? '收合圖片' : '展開圖片'} aria-label={expandedImagePools[prize.id] ? '收合圖片' : '展開圖片'} className="p-2 text-sky-400 hover:bg-sky-50 rounded-lg no-hover:flex no-hover:items-center no-hover:gap-2 no-hover:px-3 no-hover:py-2.5 no-hover:text-sm no-hover:font-bold no-hover:text-sky-600 no-hover:active:bg-sky-50">{expandedImagePools[prize.id] ? <ChevronDown className="w-4 h-4" /> : <ImageIcon className="w-4 h-4" />}<span className="hidden no-hover:inline">{expandedImagePools[prize.id] ? '收合圖片' : '展開圖片'}</span></button>)}
                          <div className="relative group/move"><button onClick={() => setPrizeMoveOpen(v => !v)} aria-expanded={menuOpen ? prizeMoveOpen : undefined} title="移到其他稀有度" aria-label="移到其他稀有度" className="p-2 text-gray-400 hover:bg-gray-100 rounded-lg no-hover:w-full no-hover:flex no-hover:items-center no-hover:gap-2 no-hover:px-3 no-hover:py-2.5 no-hover:text-sm no-hover:font-bold no-hover:text-sky-600 no-hover:active:bg-sky-50"><ArrowUp className="w-4 h-4 rotate-45" /><span className="hidden no-hover:inline">移到其他稀有度</span></button><div className={`absolute right-0 top-full w-32 bg-white rounded-xl shadow-xl border border-gray-100 overflow-hidden hidden group-hover/move:block z-50 pt-1 no-hover:static no-hover:w-full no-hover:shadow-none no-hover:border-0 no-hover:pt-0 no-hover:pl-6 ${menuOpen && prizeMoveOpen ? 'no-hover:block' : ''}`}>{RARITIES.filter(r => r !== rarity).map(r => (<button key={r} onClick={() => { updateData(prev => ({ ...prev, lotteryPrizes: movePoolPrize(prev.lotteryPrizes, rarity, r, prize, pIdx) })); closePrizeMenu(); }} className="w-full text-left px-4 py-2 text-xs font-bold text-gray-600 hover:bg-sky-50 hover:text-sky-600 no-hover:py-2.5 no-hover:text-sm no-hover:rounded-xl no-hover:active:bg-sky-50">移到 {r}</button>))}</div></div>
                          <button onClick={() => { closePrizeMenu(); if(confirm('確定要刪除這個獎品嗎？刪除後無法復原，已抽到的紀錄不受影響。')) updateData(prev => ({ ...prev, lotteryPrizes: removePoolPrize(prev.lotteryPrizes, rarity, prize, pIdx) })) }} title="刪除獎品" aria-label="刪除獎品" className="p-2 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded-lg no-hover:flex no-hover:items-center no-hover:gap-2 no-hover:px-3 no-hover:py-2.5 no-hover:text-sm no-hover:font-bold no-hover:text-rose-500 no-hover:active:bg-rose-50"><Trash2 className="w-4 h-4" /><span className="hidden no-hover:inline">刪除獎品</span></button>
                        </div>
                        </div>
                        {prize.type === 'image-pool' && expandedImagePools[prize.id] && (
                          <div className="mt-4 p-4 bg-gray-50/80 rounded-2xl border border-gray-100 animate-in slide-down">
                            <div className="flex justify-between items-center mb-3">
                              <span className="text-xs font-black text-gray-400 uppercase">預覽</span>
                              <button onClick={() => setBlurImages(!blurImages)} className="text-xs font-bold text-sky-500">{blurImages ? '顯示' : '隱藏'}</button>
                            </div>
                            <div className="grid grid-cols-5 gap-2 max-h-60 overflow-y-auto pr-2 custom-scrollbar">
                              {prize.content.map((imgPath, imgIdx) => (
                                <div key={imgIdx} className="aspect-square rounded-xl overflow-hidden bg-white border border-gray-200 relative group/img">
                                  <IpcImage
                                    src={imgPath}
                                    tinyPlaceholder="narrow"
                                    className={`w-full h-full object-cover transition-all duration-500 ${blurImages ? 'blur-md scale-110' : 'blur-0 scale-100'}`}
                                  />
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default PoolConfig;
