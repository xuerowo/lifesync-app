import { motion, AnimatePresence } from 'framer-motion';
import { ListChecks, Plus, ArrowUp, ArrowDown, Trash2, AlertTriangle } from 'lucide-react';
import { useAppData } from '../../contexts/useAppData.ts';
import { deleteRuleMessage, recordViolationMessage } from '../../domain/confirmations.ts';
import { rulePenaltyTickets, violationCountByRule } from '../../domain/rules.ts';
import CountInput from '../Shared/CountInput.tsx';
import RuleViolationLog from './RuleViolationLog.tsx';
import type { Rule } from '../../types/data.ts';

const RulesView = () => {
  const { data, updateData, violateRule } = useAppData();
  const violationCounts = violationCountByRule(data.ruleViolations);

  const addRule = () => {
    const newRule: Rule = {
      id: crypto.randomUUID(),
      content: '',
      createdAt: new Date().toISOString()
    };
    updateData(prev => ({ ...prev, rules: [...prev.rules, newRule] }));
  };

  const deleteRule = (id: string) => {
    // 內容是空的準則沒有東西會遺失，直接刪；有內容的先確認
    const message = deleteRuleMessage(data.rules.find(r => r.id === id), violationCounts.get(id) ?? 0);
    if (message && !confirm(message)) return;
    updateData(prev => ({ ...prev, rules: prev.rules.filter(r => r.id !== id) }));
  };

  const moveRule = (index: number, direction: number) => {
    const newRules = [...data.rules];
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= newRules.length) return;
    [newRules[index], newRules[targetIndex]] = [newRules[targetIndex], newRules[index]];
    updateData(prev => ({ ...prev, rules: newRules }));
  };

  return (
    <div className="space-y-8 max-md:space-y-6 animate-in fade-in">
      <div className="flex justify-between items-center px-2 max-sm:flex-col max-sm:items-start max-sm:gap-4">
        <div className="flex items-center gap-4 max-md:gap-3">
          <div className="w-12 h-12 max-md:w-10 max-md:h-10 bg-sky-400/20 rounded-2xl flex items-center justify-center text-sky-500">
            <ListChecks className="w-7 h-7 max-md:w-6 max-md:h-6" />
          </div>
          <div>
            <h2 className="text-3xl max-md:text-2xl font-black text-sky-900">行動準則</h2>
            <p className="text-[10px] font-black text-sky-600 uppercase tracking-widest">寫下想遵守的準則，違反時記一次、扣抽卡券</p>
          </div>
        </div>
        <button
          onClick={addRule}
          className="group relative px-6 py-3.5 max-sm:w-full max-sm:justify-center max-md:py-3 bg-white/40 backdrop-blur-md border border-white/60 text-sky-600 rounded-2xl hover:bg-white/60 hover:-translate-y-2 hover:scale-[1.05] active:scale-95 transition-all duration-300 flex items-center gap-2 font-black text-sm shadow-sm overflow-hidden"
        >
          <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/30 to-transparent -translate-x-full group-hover:animate-shine pointer-events-none" />
          <Plus className="w-5 h-5 group-hover:rotate-90 transition-transform duration-500" />
          <span className="relative">新增準則</span>
        </button>
      </div>

      <div className="space-y-4">
        <AnimatePresence mode="popLayout">
          {data.rules.map((rule, idx) => (
            <motion.div
              key={rule.id}
              layout
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, scale: 0.95 }}
              transition={{ layout: { type: "spring", stiffness: 300, damping: 30 } }}
              className="group relative flex items-center max-md:flex-wrap bg-white/40 backdrop-blur-xl pl-6 pr-2 py-5 max-md:pl-4 max-md:pr-3 max-md:py-4 rounded-[32px] max-md:rounded-3xl border border-white/60 shadow-xl hover:bg-white/60"
            >
              <div className="flex-shrink-0 w-10 h-10 max-md:w-8 max-md:h-8 rounded-2xl max-md:rounded-xl bg-sky-500/10 flex items-center justify-center text-sky-600 font-black text-lg max-md:text-base mr-5 max-md:mr-3 border border-sky-500/20">
                {idx + 1}
              </div>
            <div className="flex-grow min-w-0 max-md:basis-[calc(100%-2.75rem)]">
              <textarea
                className="w-full bg-transparent font-bold text-sky-900 outline-none focus:text-sky-600 text-lg max-md:text-base resize-none overflow-hidden leading-relaxed block break-words whitespace-pre-wrap"
                placeholder="請輸入準則內容"
                value={rule.content}
                rows={1}
                ref={(el) => {
                  if (el) {
                    el.style.height = 'auto';
                    el.style.height = el.scrollHeight + 'px';
                  }
                }}
                onChange={(e) => {
                  updateData(prev => ({
                    ...prev,
                    rules: prev.rules.map(r => r.id === rule.id ? { ...r, content: e.target.value } : r)
                  }));
                  e.target.style.height = 'auto';
                  e.target.style.height = e.target.scrollHeight + 'px';
                }}
              />
              <div className="mt-2 flex items-center gap-x-3 gap-y-2 flex-wrap text-xs font-black text-sky-500">
                <label className="flex items-center gap-1.5">
                  違反一次扣
                  <CountInput
                    className="w-12 bg-white/80 rounded-lg px-1.5 py-0.5 text-center text-sm font-black text-rose-500 outline-none border border-sky-100 focus:border-rose-300"
                    ariaLabel="違反一次扣幾張抽卡券"
                    min={0}
                    value={rulePenaltyTickets(rule)}
                    onCommit={n => updateData(prev => ({ ...prev, rules: prev.rules.map(r => r.id === rule.id ? { ...r, penaltyTickets: n } : r) }))}
                  />
                  張
                </label>
                {(violationCounts.get(rule.id) ?? 0) > 0 && (
                  <span className="text-sky-400">已違反 {violationCounts.get(rule.id)} 次</span>
                )}
                <button
                  type="button"
                  onClick={() => { if (confirm(recordViolationMessage(rule, data.lotteryTickets))) violateRule(rule.id); }}
                  disabled={!rule.content?.trim()}
                  title={rule.content?.trim() ? undefined : '先寫下準則內容'}
                  className="touch-target flex items-center gap-1 px-3 py-1.5 rounded-xl text-rose-500 bg-rose-50/80 hover:bg-rose-100 border border-rose-200 disabled:opacity-40 disabled:hover:bg-rose-50/80 transition-colors"
                >
                  <AlertTriangle className="w-3.5 h-3.5" />
                  記一次違反
                </button>
              </div>
            </div>
            {/* 上移、下移、刪除：滑鼠移到這列才出現；手指點按時一直顯示。手機寬度時排到文字下面靠右，文字才有整列寬 */}
            <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 no-hover:opacity-100 transition-opacity ml-4 max-md:ml-auto max-md:mt-2 bg-white/40 backdrop-blur-md rounded-2xl p-1 border border-white/40">
              <button onClick={() => moveRule(idx, -1)} className="touch-target p-2 text-sky-300 hover:text-sky-500 hover:bg-sky-50 rounded-xl transition-all" title="上移" aria-label="上移">
                <ArrowUp className="w-4 h-4" />
              </button>
              <button onClick={() => moveRule(idx, 1)} className="touch-target p-2 text-sky-300 hover:text-sky-500 hover:bg-sky-50 rounded-xl transition-all" title="下移" aria-label="下移">
                <ArrowDown className="w-4 h-4" />
              </button>
              <button onClick={() => deleteRule(rule.id)} className="touch-target p-2 text-sky-200 hover:text-red-400 hover:bg-red-50 rounded-xl transition-all" title="刪除準則" aria-label="刪除準則">
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
            </motion.div>
          ))}
        </AnimatePresence>

        {data.rules.length === 0 && (
          <div className="py-20 text-center bg-white/20 rounded-[48px] border-4 border-dashed border-white/60">
            <ListChecks className="w-16 h-16 text-sky-100 mx-auto mb-6" />
            <p className="text-sky-300 font-black text-xl">還沒有任何行動準則</p>
            <p className="text-sky-200 font-bold text-sm mt-2">按右上角的「新增準則」，寫下第一條吧！</p>
          </div>
        )}
      </div>

      <RuleViolationLog />
    </div>
  );
};

export default RulesView;