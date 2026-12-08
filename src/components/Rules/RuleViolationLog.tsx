import { useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, History, Undo2 } from 'lucide-react';
import { useAppData } from '../../contexts/useAppData.ts';
import { undoViolationMessage } from '../../domain/confirmations.ts';
import { clampPage, formatPageRange, getTotalPages } from '../../domain/pagination.ts';
import { violationsNewestFirst, violationTickets } from '../../domain/rules.ts';
import { ITEMS_PER_PAGE } from '../../constants/index.tsx';
import { formatDisplayDateTime } from '../../utils/displayFormat.ts';

/** 行動準則下方的「違反紀錄」：預設收起，新的在前，可以撤銷其中一筆（加回當時扣掉的券） */
const RuleViolationLog = () => {
  const { data, undoRuleViolation } = useAppData();
  const [open, setOpen] = useState(false);
  const [pageState, setPage] = useState(1);
  const violations = violationsNewestFirst(data.ruleViolations);
  if (violations.length === 0) return null;

  const ruleIds = new Set(data.rules.map((r) => r.id));
  const totalPages = getTotalPages(violations.length, ITEMS_PER_PAGE);
  const page = clampPage(pageState, violations.length, ITEMS_PER_PAGE);
  const shown = violations.slice((page - 1) * ITEMS_PER_PAGE, page * ITEMS_PER_PAGE);

  return (
    <section className="bg-white/30 backdrop-blur-xl rounded-[32px] max-md:rounded-3xl border border-white/60 shadow-sm">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center justify-between gap-3 px-6 py-4 max-md:px-4 min-h-[44px] text-left"
      >
        <span className="flex items-center gap-2 font-black text-sky-900">
          <History className="w-5 h-5 text-sky-500" />
          違反紀錄（{violations.length}）
        </span>
        <ChevronDown className={`w-5 h-5 text-sky-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="px-4 pb-4 max-md:px-3 space-y-2">
          {shown.map((v) => {
            const tickets = violationTickets(v);
            const deleted = !v.ruleId || !ruleIds.has(v.ruleId);
            return (
              <div key={v.id} className="flex items-center gap-3 max-md:flex-wrap bg-white/50 rounded-2xl px-4 py-3 border border-white/60">
                <span className="text-xs font-bold text-sky-500 whitespace-nowrap tabular-nums">{formatDisplayDateTime(v.violatedAt)}</span>
                <span className="flex-1 min-w-0 font-bold text-sky-900 break-words max-md:basis-full max-md:order-first">
                  {(typeof v.ruleContent === 'string' && v.ruleContent.trim()) || '（沒有內容的準則）'}
                  {deleted && <span className="ml-2 text-xs font-bold text-sky-400">（準則已刪除）</span>}
                </span>
                <span className={`text-xs font-black whitespace-nowrap ${tickets > 0 ? 'text-rose-500' : 'text-sky-400'}`}>
                  {tickets > 0 ? `扣掉 ${tickets} 張` : '沒有扣券'}
                </span>
                <button
                  type="button"
                  onClick={() => { if (confirm(undoViolationMessage(v))) undoRuleViolation(v.id); }}
                  className="touch-target ml-auto flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-black text-sky-600 bg-white/70 hover:bg-white border border-sky-100 transition-colors"
                >
                  <Undo2 className="w-3.5 h-3.5" />
                  撤銷
                </button>
              </div>
            );
          })}
          {totalPages > 1 && (
            <div className="flex items-center justify-between gap-3 pt-2 max-sm:flex-col">
              <span className="text-xs font-bold text-sky-400">{formatPageRange(page, violations.length, ITEMS_PER_PAGE)}</span>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setPage(Math.max(1, page - 1))}
                  disabled={page === 1}
                  title="上一頁"
                  aria-label="上一頁"
                  className="touch-target p-2 rounded-xl bg-white/60 hover:bg-white disabled:opacity-30 text-sky-600 border border-white"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <span className="text-sm font-black text-sky-800 tabular-nums">{page} / {totalPages}</span>
                <button
                  type="button"
                  onClick={() => setPage(Math.min(totalPages, page + 1))}
                  disabled={page >= totalPages}
                  title="下一頁"
                  aria-label="下一頁"
                  className="touch-target p-2 rounded-xl bg-white/60 hover:bg-white disabled:opacity-30 text-sky-600 border border-white"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};

export default RuleViolationLog;
