/**
 * 行動準則的扣券（純函式）：記一次違反、撤銷一筆違反紀錄。
 * 規則見決策紀錄「行動準則扣券」：券一律照實扣（不夠就欠券），紀錄記下實際扣掉的張數，撤銷時照這個數加回去；
 * 刪掉準則時紀錄留著、不退券。
 */

import { ticketsAfterDeduction } from './tasks.ts';
import type { LifeSyncData, Rule, RuleViolation, UtcIsoString } from '../types/data.ts';

/** 準則沒設扣幾張時的張數 */
export const DEFAULT_RULE_PENALTY = 1;

/** 這條準則違反一次扣幾張（0 以上的整數）。沒設或值不合理時是 DEFAULT_RULE_PENALTY */
export function rulePenaltyTickets(rule: Pick<Rule, 'penaltyTickets'> | null | undefined): number {
  const raw = rule?.penaltyTickets;
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : DEFAULT_RULE_PENALTY;
}

/** 這筆違反紀錄當時扣掉的張數（撤銷時加回的張數）；沒有或不合理時是 0 */
export function violationTickets(violation: Pick<RuleViolation, 'penaltyTickets'> | null | undefined): number {
  const raw = violation?.penaltyTickets;
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
}

type RuleData = Pick<LifeSyncData, 'ruleViolations' | 'lotteryTickets'>;

/** 記一次違反 rule：新的紀錄放最前面，扣掉這條準則設定的張數（0 張時只記紀錄） */
export function recordRuleViolation(
  data: RuleData,
  { rule, id, at }: { rule: Pick<Rule, 'id' | 'content' | 'penaltyTickets'>; id: string; at: UtcIsoString },
): { changes: Pick<LifeSyncData, 'ruleViolations' | 'lotteryTickets'>; ticketsDeducted: number } {
  const ticketsDeducted = rulePenaltyTickets(rule);
  const violation: RuleViolation = {
    id,
    ruleId: rule.id,
    ruleContent: typeof rule.content === 'string' ? rule.content : '',
    violatedAt: at,
    penaltyTickets: ticketsDeducted,
  };
  return {
    ticketsDeducted,
    changes: {
      ruleViolations: [violation, ...data.ruleViolations],
      lotteryTickets: ticketsAfterDeduction(data.lotteryTickets, ticketsDeducted),
    },
  };
}

/** 撤銷違反紀錄 id：刪掉這筆，加回當時扣掉的張數。找不到時回傳 null */
export function undoRuleViolation(
  data: RuleData,
  id: string,
): { changes: Pick<LifeSyncData, 'ruleViolations' | 'lotteryTickets'>; ticketsReturned: number } | null {
  const violation = data.ruleViolations.find((v) => v?.id === id);
  if (!violation) return null;
  const ticketsReturned = violationTickets(violation);
  return {
    ticketsReturned,
    changes: {
      ruleViolations: data.ruleViolations.filter((v) => v?.id !== id),
      lotteryTickets: (data.lotteryTickets || 0) + ticketsReturned,
    },
  };
}

/**
 * 畫面上列出的違反紀錄：照 violatedAt 新的在前（同一時間比 id）。
 * 同步合併後陣列的先後不一定照時間（一台離線連記幾筆、另一台晚一點記一筆），所以顯示前要重排。
 * 不是物件、或 id 不是文字的項目（匯入的壞資料）略過，免得畫面出錯；資料本身不動。
 */
export function violationsNewestFirst(violations: readonly unknown[]): RuleViolation[] {
  const key = (v: RuleViolation) => (typeof v.violatedAt === 'string' ? v.violatedAt : '');
  return violations
    .filter((v): v is RuleViolation => typeof v === 'object' && v !== null && typeof (v as { id?: unknown }).id === 'string')
    .sort((a, b) => key(b).localeCompare(key(a)) || b.id.localeCompare(a.id));
}

/** 每條準則（ruleId）被記了幾次違反 */
export function violationCountByRule(violations: readonly (RuleViolation | null | undefined)[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const v of violations) {
    if (typeof v?.ruleId !== 'string') continue;
    counts.set(v.ruleId, (counts.get(v.ruleId) ?? 0) + 1);
  }
  return counts;
}
