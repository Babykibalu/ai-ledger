/**
 * 固定周期 / 分期账单执行引擎（供 Workers Cron scheduled 与 POST /api/recurring/run-due 共用）。
 * 幂等保证：每条规则每个到期日期使用确定性 dedup_key = "recurring:${rule.id}:${runDate}"，
 * 配合 INSERT OR IGNORE 绝不产生重复流水；支持单次补追最多 12 期。
 */
import type { RunRecurringResponse } from '../../shared/types';
import {
  advanceRecurringRuleState,
  computeInitialNextRunDate,
  computeNextRunDate,
  listDueRecurringRules,
} from '../db/recurring';
import { nowIso, shanghaiDay } from '../utils/time';

export { computeInitialNextRunDate, computeNextRunDate };

export const MAX_CATCHUP_PER_RULE = 12;

export function buildRecurringDedupKey(ruleId: string, runDate: string): string {
  return `recurring:${ruleId}:${runDate}`;
}

export function formatRecurringRemark(
  baseRemark: string,
  remainingInstallments: number | null,
  totalInstallments: number | null,
): string {
  const trimmed = baseRemark.trim();
  if (remainingInstallments !== null && totalInstallments !== null && totalInstallments > 0) {
    const currentNo = Math.min(totalInstallments, Math.max(1, totalInstallments - remainingInstallments + 1));
    const suffix = `（第 ${currentNo}/${totalInstallments} 期）`;
    return (trimmed ? `${trimmed}${suffix}` : `固定分期${suffix}`).slice(0, 200);
  }
  return (trimmed || '固定账单自动入账').slice(0, 200);
}

/** 扫描并执行所有到期固定账单/分期规则，返回执行统计 */
export async function runDueRecurringRules(
  db: D1Database,
  todayShanghai: string = shanghaiDay(),
): Promise<RunRecurringResponse> {
  const dueRules = await listDueRecurringRules(db, todayShanghai);
  let created = 0;
  let skipped = 0;
  const createdIds: string[] = [];

  for (const rule of dueRules) {
    let runDate = rule.nextRunDate;
    let remaining = rule.remainingInstallments;
    const total = rule.totalInstallments;
    let active = rule.active;
    let lastRunDate = rule.lastRunDate;
    let steps = 0;

    while (active && runDate <= todayShanghai && steps < MAX_CATCHUP_PER_RULE) {
      if (remaining !== null && remaining <= 0) {
        active = false;
        break;
      }

      const txId = crypto.randomUUID();
      const dedupKey = buildRecurringDedupKey(rule.id, runDate);
      const occurredAt = `${runDate}T08:10:00+08:00`;
      const remark = formatRecurringRemark(rule.remark, remaining, total);
      const toAccount = rule.type === 'transfer' ? (rule.toAccount ?? '') : '';
      const isReimbursable = rule.type === 'expense' && rule.isReimbursable ? 1 : 0;
      const rawSummary = `[recurring] ${rule.name}`.slice(0, 300);
      const now = nowIso();

      const res = await db
        .prepare(
          `INSERT OR IGNORE INTO transactions (
             id, amount_cents, currency, type, category, subcategory, merchant, payment, to_account, occurred_at,
             remark, source, confidence, needs_review, is_aa, aa_settled, is_reimbursable, reimburse_settled,
             dedup_key, raw_summary, created_at, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'recurring', 1.0, 0, 0, 0, ?12, 0, ?13, ?14, ?15, ?15)`,
        )
        .bind(
          txId,
          rule.amountCents,
          rule.currency || 'CNY',
          rule.type,
          rule.category,
          rule.subcategory,
          rule.merchant,
          rule.payment,
          toAccount,
          occurredAt,
          remark,
          isReimbursable,
          dedupKey,
          rawSummary,
          now,
        )
        .run();

      if ((res.meta?.changes ?? 0) > 0) {
        created += 1;
        createdIds.push(txId);
      } else {
        skipped += 1;
      }

      lastRunDate = runDate;
      runDate = computeNextRunDate(runDate, rule.frequency, rule.dayOfMonth, rule.dayOfWeek, rule.monthOfYear);
      if (remaining !== null) {
        remaining = Math.max(0, remaining - 1);
        if (remaining === 0) active = false;
      }
      steps += 1;
    }

    await advanceRecurringRuleState(db, rule.id, {
      nextRunDate: runDate,
      remainingInstallments: remaining,
      active,
      lastRunDate,
    });
  }

  return {
    ok: true,
    checked: dueRules.length,
    created,
    skipped,
    createdIds,
  };
}
