import { useEffect, useRef, useState } from 'react';
import { commitCountDraft, sanitizeCountDraft } from '../../domain/inputs.ts';

interface CountInputProps {
  /** 目前存著的數字 */
  value: number;
  /** 最小值（預設 1） */
  min?: number;
  /** 打完（離開欄位或按 Enter）而且數字有改時呼叫，參數是新的數字和這個欄位 */
  onCommit: (next: number, input: HTMLInputElement) => void;
  className?: string;
  ariaLabel: string;
}

/**
 * 整數欄位（成就的條件次數、行動準則違反一次扣幾張）：打字時只改欄位裡的草稿，離開欄位或按 Enter 才存。
 *
 * 成就卡片照條件次數排序，每打一個字就存的話，卡片會在打字途中跳來跳去
 * （例如把 30 改成 50：清空那一下變 0 跳到最前面、打 5 又跳一次），還可能因為卡片被搬動而失去游標。
 * 按 Esc 放棄這次修改。清空或比最小值小會退回原本的數字。
 *
 * 保留數字欄位（type="number"）：注音輸入法開著時，數字欄位會直接收數字，文字欄位會變成注音符號。
 * 但數字欄位在有游標時，滑鼠滾輪滾過去會偷偷改掉數字，所以把滾輪改成照常捲動頁面。
 * 上下方向鍵加減 1（不低於最小值）；數字以外的字元（e、-、小數點）打不進去。
 */
export default function CountInput({ value, min = 1, onCommit, className, ariaLabel }: CountInputProps) {
  const [draft, setDraft] = useState<string | null>(null); // null = 沒在編輯，直接顯示目前的次數
  const cancelRef = useRef(false);
  const startValueRef = useRef(value); // 開始編輯時的次數：沒改就不存，避免蓋掉編輯途中從別處來的新值
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return undefined;
    const onWheel = (e: WheelEvent) => {
      if (document.activeElement !== el) return;
      e.preventDefault();
      const scroller = el.closest('.app-scroll');
      if (scroller) scroller.scrollBy({ top: e.deltaY, left: e.deltaX });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const step = (delta: number) => {
    setDraft((d) => {
      // 沒有草稿（null）時和原本的 parseInt(null) 一樣得到 NaN，改用目前的次數
      const current = parseInt(d ?? '', 10);
      const base = Number.isFinite(current) ? current : value;
      return String(Math.max(min, Math.min(999999, base + delta)));
    });
  };

  return (
    <input
      ref={inputRef}
      type="number"
      min={min}
      className={className}
      aria-label={ariaLabel}
      value={draft ?? String(value ?? '')}
      onFocus={() => {
        cancelRef.current = false;
        startValueRef.current = value;
        setDraft(String(value ?? ''));
      }}
      onChange={(e) => {
        // 數字欄位裡有不合法的內容時，瀏覽器回報空字串；這時不要把草稿清空，免得已經打的數字全不見
        if (e.target.validity?.badInput) return;
        setDraft(sanitizeCountDraft(e.target.value));
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return; // 輸入法組字中的 Enter／Esc 交給輸入法
        // 數字欄位本來也收 e、+、-、小數點；只要整數，其他單一字元一律擋掉
        if (e.key.length === 1 && !/\d/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); return; }
        if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
        else if (e.key === 'Escape') { e.preventDefault(); cancelRef.current = true; e.currentTarget.blur(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); step(1); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); step(-1); }
      }}
      onBlur={(e) => {
        const cancelled = cancelRef.current;
        cancelRef.current = false;
        const el = e.currentTarget;
        if (draft !== null && !cancelled) {
          const next = commitCountDraft(draft, startValueRef.current, min);
          if (next !== startValueRef.current) onCommit(next, el);
        }
        setDraft(null);
      }}
    />
  );
}
