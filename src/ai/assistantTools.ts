/**
 * AI 财务管家只读 D1 查询工具集（Function Calling 共用）。
 * 严禁执行任何写操作，所有查询均为参数化 SELECT。
 */
import { findCategoryByName, resolveCategory, type CategoryDef } from '../../shared/categories';
import type { CustomCategory, TransactionType } from '../../shared/types';
import { getDebtSummary } from '../db/debts';
import { getReimbursePoolSummary, listReimbursePayouts } from '../db/reimbursements';
import { monthAggregates, yearAggregates } from '../db/transactions';
import { computeSubscriptions } from '../services/stats';
import { currentMonth, isValidMonth, isValidYear, monthRange, shiftMonth, yearRange } from '../utils/time';
import type { AssistantLinkItem } from './interface';
import { categoryName } from './prompts';

export type AssistantToolName =
  | 'query_transactions'
  | 'compare_periods'
  | 'query_special_ledgers'
  | 'query_accounts_and_budgets';

export interface ToolExecutionResult {
  toolLabel: string;
  data: Record<string, unknown>;
  links: AssistantLinkItem[];
}

function yuan(cents: number): number {
  return Math.round(cents) / 100;
}

function cleanStr(v: unknown, max = 60): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().slice(0, max);
  return s || undefined;
}

function cleanBool(v: unknown): boolean {
  return v === true || v === 'true' || v === 1;
}

function resolveOptionalCategory(raw: string | undefined, custom: readonly CategoryDef[]): string | undefined {
  if (!raw) return undefined;
  const found = findCategoryByName(raw, custom);
  if (found) return found.id;
  return undefined;
}

export function dedupeAssistantLinks(links: readonly AssistantLinkItem[]): AssistantLinkItem[] {
  const seen = new Set<string>();
  const out: AssistantLinkItem[] = [];
  for (const l of links) {
    if (!l.label.trim()) continue;
    const key = `${l.month ?? ''}|${l.category ?? ''}|${l.search ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      label: l.label.slice(0, 28),
      ...(l.month ? { month: l.month } : {}),
      ...(l.category ? { category: l.category } : {}),
      ...(l.search ? { search: l.search } : {}),
    });
    if (out.length >= 4) break;
  }
  return out;
}

/** 根据日期范围参数解析 [start, end) 区间与展示标签 */
function resolveTimeWindow(args: Record<string, unknown>): {
  start?: string;
  end?: string;
  label: string;
  linkMonth?: string;
} {
  const month = cleanStr(args.month, 10);
  if (month && isValidMonth(month)) {
    const { start, end } = monthRange(month);
    return { start, end, label: month, linkMonth: month };
  }
  const year = cleanStr(args.year, 6);
  if (year && isValidYear(year)) {
    const { start, end } = yearRange(year);
    return { start, end, label: `${year}年` };
  }
  const startMonth = cleanStr(args.startMonth, 10);
  const endMonth = cleanStr(args.endMonth, 10);
  if (startMonth && isValidMonth(startMonth) && endMonth && isValidMonth(endMonth)) {
    const [a, b] = startMonth <= endMonth ? [startMonth, endMonth] : [endMonth, startMonth];
    return {
      start: `${a}-01T00:00:00+08:00`,
      end: `${shiftMonth(b, 1)}-01T00:00:00+08:00`,
      label: a === b ? a : `${a}~${b}`,
      linkMonth: b,
    };
  }
  if (startMonth && isValidMonth(startMonth)) {
    return { start: `${startMonth}-01T00:00:00+08:00`, label: `${startMonth}起`, linkMonth: startMonth };
  }
  if (endMonth && isValidMonth(endMonth)) {
    return { end: `${shiftMonth(endMonth, 1)}-01T00:00:00+08:00`, label: `截至${endMonth}`, linkMonth: endMonth };
  }
  return { label: '全部时间' };
}

interface QueryTxAggRow {
  cnt: number;
  raw_total_cents: number;
  net_expense_cents: number;
  income_cents: number;
  max_cents: number;
}

interface QueryTxSampleRow {
  occurred_at: string;
  type: TransactionType;
  amount_cents: number;
  category: string;
  subcategory: string;
  merchant: string;
  payment: string;
  remark: string;
  is_aa: number;
  is_reimbursable: number;
}

async function runQueryTransactions(
  db: D1Database,
  args: Record<string, unknown>,
  custom: CustomCategory[],
): Promise<ToolExecutionResult> {
  const window = resolveTimeWindow(args);
  const keyword = cleanStr(args.keyword, 40);
  const rawCat = cleanStr(args.category, 40);
  const category = resolveOptionalCategory(rawCat, custom);
  const subcategory = cleanStr(args.subcategory, 30);
  const rawType = cleanStr(args.type, 16);
  const type = rawType && ['expense', 'income', 'transfer', 'refund', 'spending'].includes(rawType) ? rawType : undefined;
  const excludeReimbursable = cleanBool(args.excludeReimbursable);
  const minAmountYuan = typeof args.minAmountYuan === 'number' && Number.isFinite(args.minAmountYuan) && args.minAmountYuan > 0
    ? args.minAmountYuan
    : undefined;
  const sortBy = args.sortBy === 'amount' ? 'amount' : 'date';
  const limitRaw = typeof args.limit === 'number' ? Math.round(args.limit) : 10;
  const limit = Math.min(20, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 10));

  const where: string[] = [];
  const params: unknown[] = [];
  if (window.start) {
    where.push('occurred_at >= ?');
    params.push(window.start);
  }
  if (window.end) {
    where.push('occurred_at < ?');
    params.push(window.end);
  }
  if (type === 'spending') {
    where.push("type IN ('expense', 'refund')");
  } else if (type) {
    where.push('type = ?');
    params.push(type);
  }
  if (category) {
    where.push('category = ?');
    params.push(category);
  }
  if (subcategory) {
    where.push('subcategory = ?');
    params.push(subcategory);
  }
  if (excludeReimbursable) {
    where.push('is_reimbursable = 0');
  }
  if (minAmountYuan !== undefined) {
    where.push('amount_cents >= ?');
    params.push(Math.round(minAmountYuan * 100));
  }
  if (keyword) {
    const like = `%${keyword.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    where.push("(merchant LIKE ? ESCAPE '\\' OR remark LIKE ? ESCAPE '\\' OR subcategory LIKE ? ESCAPE '\\')");
    params.push(like, like, like);
  }

  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const orderBy = sortBy === 'amount'
    ? 'ORDER BY amount_cents DESC, occurred_at DESC'
    : 'ORDER BY occurred_at DESC, created_at DESC';

  const [aggRes, sampleRes] = await db.batch<QueryTxAggRow | QueryTxSampleRow>([
    db
      .prepare(
        `SELECT
           COUNT(*) AS cnt,
           COALESCE(SUM(amount_cents), 0) AS raw_total_cents,
           COALESCE(SUM(CASE WHEN type = 'expense' THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END), 0) AS net_expense_cents,
           COALESCE(SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END), 0) AS income_cents,
           COALESCE(MAX(amount_cents), 0) AS max_cents
         FROM transactions ${w}`,
      )
      .bind(...params),
    db
      .prepare(
        `SELECT occurred_at, type, amount_cents, category, subcategory, merchant, payment, remark, is_aa, is_reimbursable
         FROM transactions ${w} ${orderBy} LIMIT ?`,
      )
      .bind(...params, limit),
  ]);

  const agg = (aggRes?.results?.[0] ?? {}) as Partial<QueryTxAggRow>;
  const count = Number(agg.cnt ?? 0);
  const netExpenseCents = Math.max(0, Number(agg.net_expense_cents ?? 0));
  const incomeCents = Number(agg.income_cents ?? 0);
  const rawTotalCents = Number(agg.raw_total_cents ?? 0);
  const maxCents = Number(agg.max_cents ?? 0);
  const totalCents =
    type === 'income' ? incomeCents : type === 'expense' || type === 'spending' ? netExpenseCents : rawTotalCents;

  const samples = ((sampleRes?.results ?? []) as QueryTxSampleRow[]).map((r) => ({
    date: r.occurred_at.slice(0, 16).replace('T', ' '),
    type: r.type,
    amountYuan: yuan(r.amount_cents),
    category: categoryName(r.category, custom),
    subcategory: r.subcategory,
    merchant: r.merchant,
    payment: r.payment,
    ...(r.remark ? { remark: r.remark } : {}),
    ...(r.is_aa === 1 ? { isAA: true } : {}),
    ...(r.is_reimbursable === 1 ? { isReimbursable: true } : {}),
  }));

  const catLabel = category ? categoryName(category, custom) : '';
  const descParts = [window.label, catLabel, keyword ? `「${keyword}」` : ''].filter(Boolean);
  const toolLabel = `🔍 正在查询 ${descParts.join(' ')} 明细…`;

  const linkMonth = window.linkMonth ?? (samples[0]?.date ? samples[0].date.slice(0, 7) : undefined);
  const links: AssistantLinkItem[] = [];
  if (count > 0 && (linkMonth || category || keyword)) {
    const labelTarget = keyword || catLabel || window.label;
    links.push({
      label: `查看${labelTarget}明细`,
      ...(linkMonth ? { month: linkMonth } : {}),
      ...(category ? { category } : {}),
      ...(keyword ? { search: keyword } : {}),
    });
  }

  return {
    toolLabel,
    data: {
      period: window.label,
      ...(category ? { category: catLabel, categoryId: category } : {}),
      ...(keyword ? { keyword } : {}),
      ...(type ? { type } : {}),
      excludeReimbursable,
      count,
      totalCents,
      totalYuan: yuan(totalCents),
      netExpenseYuan: yuan(netExpenseCents),
      incomeYuan: yuan(incomeCents),
      maxAmountYuan: yuan(maxCents),
      samples,
    },
    links,
  };
}

async function runComparePeriods(
  db: D1Database,
  args: Record<string, unknown>,
  custom: CustomCategory[],
): Promise<ToolExecutionResult> {
  const periodA = cleanStr(args.periodA, 10) ?? '';
  const periodB = cleanStr(args.periodB, 10) ?? '';
  const excludeReimbursable = cleanBool(args.excludeReimbursable);

  const loadPeriod = async (p: string) => {
    if (isValidMonth(p)) {
      const a = await monthAggregates(db, p, excludeReimbursable);
      return {
        period: p,
        kind: 'month' as const,
        expenseCents: a.expenseCents,
        incomeCents: a.incomeCents,
        expenseCount: a.expenseCount,
        categories: a.categories,
      };
    }
    if (isValidYear(p)) {
      const a = await yearAggregates(db, p, excludeReimbursable);
      return {
        period: p,
        kind: 'year' as const,
        expenseCents: a.expenseCents,
        incomeCents: a.incomeCents,
        expenseCount: a.expenseCount,
        categories: a.categories,
      };
    }
    return null;
  };

  const [a, b] = await Promise.all([loadPeriod(periodA), loadPeriod(periodB)]);
  if (!a || !b) {
    return {
      toolLabel: '📊 对比周期参数格式有误…',
      data: { error: 'periodA 和 periodB 必须是 YYYY-MM（月）或 YYYY（年）格式' },
      links: [],
    };
  }

  const mapA = new Map(a.categories.map((c) => [c.category, c.amountCents]));
  const mapB = new Map(b.categories.map((c) => [c.category, c.amountCents]));
  const allCatIds = new Set([...mapA.keys(), ...mapB.keys()]);
  const categoryDiffs = [...allCatIds]
    .map((id) => {
      const centsA = mapA.get(id) ?? 0;
      const centsB = mapB.get(id) ?? 0;
      const diffCents = centsB - centsA;
      return {
        category: categoryName(id, custom),
        categoryId: id,
        periodAYuan: yuan(centsA),
        periodBYuan: yuan(centsB),
        diffYuan: yuan(diffCents),
      };
    })
    .sort((x, y) => Math.abs(y.diffYuan) - Math.abs(x.diffYuan))
    .slice(0, 6);

  const expenseDiffCents = b.expenseCents - a.expenseCents;
  const incomeDiffCents = b.incomeCents - a.incomeCents;
  const expenseChangePct = a.expenseCents > 0 ? Math.round((expenseDiffCents / a.expenseCents) * 1000) / 10 : null;

  const links: AssistantLinkItem[] = [];
  if (a.kind === 'month') links.push({ label: `查看 ${a.period} 账单`, month: a.period });
  if (b.kind === 'month') links.push({ label: `查看 ${b.period} 账单`, month: b.period });

  return {
    toolLabel: `📊 正在对比 ${periodA} 与 ${periodB} 收支变化…`,
    data: {
      excludeReimbursable,
      periodA: { period: a.period, expenseYuan: yuan(a.expenseCents), incomeYuan: yuan(a.incomeCents), expenseCount: a.expenseCount },
      periodB: { period: b.period, expenseYuan: yuan(b.expenseCents), incomeYuan: yuan(b.incomeCents), expenseCount: b.expenseCount },
      expenseDiffYuan: yuan(expenseDiffCents),
      expenseChangePct,
      incomeDiffYuan: yuan(incomeDiffCents),
      topCategoryChanges: categoryDiffs,
    },
    links,
  };
}

interface RecurringRuleSqlRow {
  id: string;
  name: string;
  type: string;
  amount_cents: number;
  category: string;
  subcategory: string;
  merchant: string;
  payment: string;
  frequency: 'monthly' | 'weekly' | 'yearly';
  next_run_date: string;
  remaining_installments: number | null;
  total_installments: number | null;
  active: number;
  last_run_date: string | null;
}

const FREQ_LABELS: Record<string, string> = {
  monthly: '每月',
  weekly: '每周',
  yearly: '每年',
};

function toMonthlyEquivalentCents(amountCents: number, frequency: string): number {
  if (frequency === 'weekly') return Math.round((amountCents * 52) / 12);
  if (frequency === 'yearly') return Math.round(amountCents / 12);
  return amountCents;
}

async function runQuerySpecialLedgers(
  db: D1Database,
  args: Record<string, unknown>,
  custom: CustomCategory[],
): Promise<ToolExecutionResult> {
  const scopeRaw = cleanStr(args.scope, 20);
  const scope =
    scopeRaw && ['all', 'reimburse', 'debts', 'subscriptions', 'recurring'].includes(scopeRaw) ? scopeRaw : 'all';

  const needReimb = scope === 'all' || scope === 'reimburse';
  const needDebt = scope === 'all' || scope === 'debts';
  const needSub = scope === 'all' || scope === 'subscriptions';
  const needRecurring = scope === 'all' || scope === 'recurring';

  const [reimbPool, payouts, debts, subs, recurringResult] = await Promise.all([
    needReimb ? getReimbursePoolSummary(db) : Promise.resolve(null),
    needReimb ? listReimbursePayouts(db, 10) : Promise.resolve(null),
    needDebt ? getDebtSummary(db, 30) : Promise.resolve(null),
    needSub ? computeSubscriptions(db) : Promise.resolve(null),
    needRecurring
      ? db
          .prepare(
            `SELECT id, name, type, amount_cents, category, subcategory, merchant, payment,
                    frequency, next_run_date, remaining_installments, total_installments, active, last_run_date
             FROM recurring_rules
             WHERE active = 1
             ORDER BY next_run_date ASC, amount_cents DESC`,
          )
          .all<RecurringRuleSqlRow>()
          .then((r) => ({ ok: true as const, rows: r.results ?? [] }))
          .catch(() => ({ ok: false as const, rows: [] as RecurringRuleSqlRow[] }))
      : Promise.resolve(null),
  ]);

  const data: Record<string, unknown> = { scope };
  if (reimbPool) {
    data.reimbursePool = {
      expenseYuan: yuan(reimbPool.expenseCents),
      expenseCount: reimbPool.expenseCount,
      payoutYuan: yuan(reimbPool.payoutCents),
      payoutCount: reimbPool.payoutCount,
      balanceYuan: yuan(reimbPool.balanceCents),
      status: reimbPool.balanceCents > 0 ? '尚待报销' : reimbPool.balanceCents < 0 ? '多报盈余' : '已结平',
      recentPayouts: (payouts ?? []).slice(0, 5).map((p) => ({
        date: p.receivedAt.slice(0, 10),
        amountYuan: yuan(p.amountCents),
        payment: p.payment,
        remark: p.remark,
      })),
    };
  }
  if (debts) {
    data.debts = {
      receivableYuan: yuan(debts.receivableCents),
      payableYuan: yuan(debts.payableCents),
      activePeopleCount: debts.activePeopleCount,
      people: debts.people.slice(0, 15).map((p) => ({
        person: p.person,
        netYuan: yuan(p.netCents),
        relation: p.netCents > 0 ? '对方欠我' : p.netCents < 0 ? '我欠对方' : '已结清',
        count: p.count,
        lastAt: p.lastAt.slice(0, 10),
      })),
    };
  }
  if (subs) {
    data.subscriptions = subs.map((s) => ({
      merchant: s.merchant,
      amountYuan: yuan(s.amountCents),
      periodDays: s.periodDays,
      nextChargeDate: s.nextChargeAt.slice(0, 10),
      daysUntilNext: s.daysUntilNext,
    }));
  }
  if (recurringResult) {
    if (!recurringResult.ok) {
      data.recurring = { unavailable: true, message: '固定账单表尚未初始化' };
    } else {
      let estimatedMonthlyExpenseCents = 0;
      let estimatedMonthlyIncomeCents = 0;
      let installmentsCount = 0;
      const items = recurringResult.rows.map((r) => {
        const amt = Number(r.amount_cents ?? 0);
        const monthlyEq = toMonthlyEquivalentCents(amt, r.frequency);
        if (r.type === 'expense') estimatedMonthlyExpenseCents += monthlyEq;
        else if (r.type === 'income') estimatedMonthlyIncomeCents += monthlyEq;
        const remaining = r.remaining_installments != null ? Number(r.remaining_installments) : null;
        const total = r.total_installments != null ? Number(r.total_installments) : null;
        if (remaining != null) installmentsCount += 1;
        return {
          name: r.name,
          type: r.type,
          amountYuan: yuan(amt),
          category: categoryName(r.category, custom),
          subcategory: r.subcategory,
          merchant: r.merchant,
          payment: r.payment,
          frequency: r.frequency,
          frequencyLabel: FREQ_LABELS[r.frequency] ?? r.frequency,
          nextRunDate: r.next_run_date,
          ...(remaining != null ? { remainingInstallments: remaining } : {}),
          ...(total != null ? { totalInstallments: total } : {}),
          ...(r.last_run_date ? { lastRunDate: r.last_run_date } : {}),
        };
      });
      data.recurring = {
        activeCount: items.length,
        installmentsCount,
        estimatedMonthlyExpenseCents,
        estimatedMonthlyExpenseYuan: yuan(estimatedMonthlyExpenseCents),
        estimatedMonthlyIncomeYuan: yuan(estimatedMonthlyIncomeCents),
        items,
      };
    }
  }

  const scopeLabel =
    scope === 'reimburse'
      ? '报销池'
      : scope === 'debts'
        ? '借还账本'
        : scope === 'subscriptions'
          ? '周期订阅'
          : scope === 'recurring'
            ? '固定账单与分期计划'
            : '报销池、借还、订阅与固定账单';

  return {
    toolLabel: `📒 正在查询${scopeLabel}…`,
    data,
    links: [],
  };
}

interface AccountSqlRow {
  id: string;
  name: string;
  kind: string;
  initial_balance_cents: number;
  credit_limit_cents: number;
  billing_day: number | null;
  repayment_day: number | null;
  include_in_net_worth: number;
  archived: number;
}

interface CategoryBudgetSqlRow {
  category_id: string;
  monthly_budget_cents: number;
}

async function runQueryAccountsAndBudgets(
  db: D1Database,
  args: Record<string, unknown>,
  custom: CustomCategory[],
): Promise<ToolExecutionResult> {
  const scopeRaw = cleanStr(args.scope, 20);
  const scope = scopeRaw && ['all', 'accounts', 'budgets'].includes(scopeRaw) ? scopeRaw : 'all';
  const rawMonth = cleanStr(args.month, 10);
  const month = rawMonth && isValidMonth(rawMonth) ? rawMonth : currentMonth();
  const excludeReimbursable = cleanBool(args.excludeReimbursable);

  const needAccounts = scope === 'all' || scope === 'accounts';
  const needBudgets = scope === 'all' || scope === 'budgets';

  const data: Record<string, unknown> = { scope, month, excludeReimbursable };
  const links: AssistantLinkItem[] = [];

  if (needAccounts) {
    try {
      const accRes = await db
        .prepare(
          `SELECT id, name, kind, initial_balance_cents, credit_limit_cents, billing_day, repayment_day, include_in_net_worth, archived
           FROM accounts
           WHERE archived = 0
           ORDER BY sort_order ASC, created_at ASC`,
        )
        .all<AccountSqlRow>();
      const accounts = accRes.results ?? [];

      const deltaByName = new Map<string, number>();
      const addDelta = (rawName: string | null | undefined, cents: number) => {
        const key = String(rawName ?? '').trim();
        if (!key || !Number.isFinite(cents)) return;
        deltaByName.set(key, (deltaByName.get(key) ?? 0) + cents);
      };

      const [txPaymentRes, txTransferInRes, reimbRes, debtRes] = await Promise.all([
        db
          .prepare(
            `SELECT TRIM(payment) AS name,
               COALESCE(SUM(CASE
                 WHEN type IN ('income', 'refund') THEN amount_cents
                 WHEN type IN ('expense', 'transfer') THEN -amount_cents
                 ELSE 0
               END), 0) AS delta_cents
             FROM transactions
             WHERE TRIM(payment) <> ''
             GROUP BY TRIM(payment)`,
          )
          .all<{ name: string; delta_cents: number }>(),
        db
          .prepare(
            `SELECT TRIM(to_account) AS name,
               COALESCE(SUM(amount_cents), 0) AS delta_cents
             FROM transactions
             WHERE type = 'transfer' AND TRIM(to_account) <> ''
             GROUP BY TRIM(to_account)`,
          )
          .all<{ name: string; delta_cents: number }>()
          .catch(() => ({ results: [] as Array<{ name: string; delta_cents: number }> })),
        db
          .prepare(
            `SELECT TRIM(payment) AS name, COALESCE(SUM(amount_cents), 0) AS delta_cents
             FROM reimburse_payouts
             WHERE TRIM(payment) <> ''
             GROUP BY TRIM(payment)`,
          )
          .all<{ name: string; delta_cents: number }>()
          .catch(() => ({ results: [] as Array<{ name: string; delta_cents: number }> })),
        db
          .prepare(
            `SELECT TRIM(payment) AS name,
               COALESCE(SUM(CASE
                 WHEN direction IN ('repay', 'borrow') THEN amount_cents
                 WHEN direction IN ('lend', 'return') THEN -amount_cents
                 ELSE 0
               END), 0) AS delta_cents
             FROM debt_records
             WHERE TRIM(payment) <> ''
             GROUP BY TRIM(payment)`,
          )
          .all<{ name: string; delta_cents: number }>()
          .catch(() => ({ results: [] as Array<{ name: string; delta_cents: number }> })),
      ]);

      for (const r of txPaymentRes.results ?? []) addDelta(r.name, Number(r.delta_cents ?? 0));
      for (const r of txTransferInRes.results ?? []) addDelta(r.name, Number(r.delta_cents ?? 0));
      for (const r of reimbRes.results ?? []) addDelta(r.name, Number(r.delta_cents ?? 0));
      for (const r of debtRes.results ?? []) addDelta(r.name, Number(r.delta_cents ?? 0));

      let totalAssetsCents = 0;
      let totalLiabilitiesCents = 0;
      const items = accounts.map((a) => {
        const balanceCents = Number(a.initial_balance_cents ?? 0) + (deltaByName.get(a.name.trim()) ?? 0);
        const includeInNetWorth = a.include_in_net_worth === 1;
        if (includeInNetWorth) {
          if (balanceCents >= 0) totalAssetsCents += balanceCents;
          else totalLiabilitiesCents += -balanceCents;
        }
        return {
          name: a.name,
          kind: a.kind,
          balanceCents,
          balanceYuan: yuan(balanceCents),
          ...(Number(a.credit_limit_cents ?? 0) > 0 ? { creditLimitYuan: yuan(Number(a.credit_limit_cents)) } : {}),
          ...(a.billing_day != null ? { billingDay: a.billing_day } : {}),
          ...(a.repayment_day != null ? { repaymentDay: a.repayment_day } : {}),
          includeInNetWorth,
        };
      });

      const netWorthCents = totalAssetsCents - totalLiabilitiesCents;
      data.accounts = {
        totalAssetsCents,
        totalAssetsYuan: yuan(totalAssetsCents),
        totalLiabilitiesCents,
        totalLiabilitiesYuan: yuan(totalLiabilitiesCents),
        netWorthCents,
        netWorthYuan: yuan(netWorthCents),
        count: items.length,
        items,
      };
    } catch {
      data.accounts = { unavailable: true, message: '资产账户表尚未初始化，请先应用数据库迁移或前往设置同步账户' };
    }
  }

  if (needBudgets) {
    try {
      const [budgetRes, agg] = await Promise.all([
        db
          .prepare(
            `SELECT category_id, monthly_budget_cents
             FROM category_budgets
             WHERE monthly_budget_cents > 0
             ORDER BY monthly_budget_cents DESC`,
          )
          .all<CategoryBudgetSqlRow>(),
        monthAggregates(db, month, excludeReimbursable),
      ]);
      const spentMap = new Map(agg.categories.map((c) => [c.category, c.amountCents]));
      const items = (budgetRes.results ?? [])
        .map((b) => {
          const budgetCents = Number(b.monthly_budget_cents ?? 0);
          const spentCents = spentMap.get(b.category_id) ?? 0;
          const remainingCents = budgetCents - spentCents;
          const usedPct = budgetCents > 0 ? Math.round((spentCents / budgetCents) * 1000) / 10 : 0;
          const overBudget = spentCents > budgetCents;
          return {
            categoryId: b.category_id,
            category: categoryName(b.category_id, custom),
            budgetCents,
            budgetYuan: yuan(budgetCents),
            spentCents,
            spentYuan: yuan(spentCents),
            remainingCents,
            remainingYuan: yuan(remainingCents),
            usedPct,
            overBudget,
          };
        })
        .sort((x, y) => y.usedPct - x.usedPct);

      data.budgets = {
        month,
        excludeReimbursable,
        count: items.length,
        overBudgetCount: items.filter((i) => i.overBudget).length,
        items,
      };

      const topWatch = items.find((i) => i.overBudget) ?? items[0];
      if (topWatch && topWatch.spentCents > 0) {
        links.push({
          label: topWatch.overBudget ? `查看${topWatch.category}超支明细` : `查看${topWatch.category}明细`,
          month,
          category: topWatch.categoryId,
        });
      }
    } catch {
      data.budgets = { unavailable: true, month, message: '分类预算表尚未初始化' };
    }
  }

  const toolLabel =
    scope === 'accounts'
      ? '🔍 正在查询账户余额与净资产…'
      : scope === 'budgets'
        ? `🔍 正在查询 ${month} 分类预算进度…`
        : '🔍 正在查询账户余额与分类预算…';

  return { toolLabel, data, links };
}

export function previewToolLabel(name: string, args: Record<string, unknown>, custom: CustomCategory[]): string {
  if (name === 'query_transactions') {
    const window = resolveTimeWindow(args);
    const keyword = cleanStr(args.keyword, 30);
    const cat = resolveOptionalCategory(cleanStr(args.category, 30), custom);
    const parts = [window.label, cat ? categoryName(cat, custom) : '', keyword ? `「${keyword}」` : ''].filter(Boolean);
    return `🔍 正在查询 ${parts.join(' ')} 明细…`;
  }
  if (name === 'compare_periods') {
    const a = cleanStr(args.periodA, 10) ?? '';
    const b = cleanStr(args.periodB, 10) ?? '';
    return a && b ? `📊 正在对比 ${a} 与 ${b} 收支…` : '📊 正在对比历史周期收支…';
  }
  if (name === 'query_special_ledgers') {
    const s = cleanStr(args.scope, 20);
    if (s === 'reimburse') return '📒 正在查询独立报销池…';
    if (s === 'debts') return '📒 正在查询借还往来账本…';
    if (s === 'subscriptions') return '📒 正在查询周期订阅账单…';
    if (s === 'recurring') return '📒 正在查询固定账单与分期计划…';
    return '📒 正在查询报销池、借还、订阅与固定账单…';
  }
  if (name === 'query_accounts_and_budgets') {
    const s = cleanStr(args.scope, 20);
    if (s === 'accounts') return '🔍 正在查询账户余额与净资产…';
    if (s === 'budgets') return '🔍 正在查询分类预算进度…';
    return '🔍 正在查询账户余额与分类预算…';
  }
  return '🔍 正在查询账本数据…';
}

export async function executeAssistantTool(
  db: D1Database,
  name: string,
  args: Record<string, unknown>,
  custom: CustomCategory[],
): Promise<ToolExecutionResult> {
  if (name === 'query_transactions') return runQueryTransactions(db, args, custom);
  if (name === 'compare_periods') return runComparePeriods(db, args, custom);
  if (name === 'query_special_ledgers') return runQuerySpecialLedgers(db, args, custom);
  if (name === 'query_accounts_and_budgets') return runQueryAccountsAndBudgets(db, args, custom);
  return {
    toolLabel: '🔍 未知查询工具',
    data: { error: `不支持的工具：${name}` },
    links: [],
  };
}

interface RawToolSpec {
  name: AssistantToolName;
  description: string;
  parameters: Record<string, unknown>;
}

function rawToolSpecs(custom: CustomCategory[]): RawToolSpec[] {
  const sampleCats = ['food', 'transport', 'ai', 'clothing', 'shopping', 'pet', 'sub', 'housing', 'entertainment', 'medical', 'social', 'other', ...custom.map((c) => c.id)];
  return [
    {
      name: 'query_transactions',
      description:
        '精确查询 D1 账本流水汇总（总金额、笔数、单笔最大金额）与明细样本。支持跨月、整年、按商户/备注关键词、分类、子分类、收支类型、最低金额及剔除可报销筛选。',
      parameters: {
        type: 'object',
        properties: {
          month: { type: 'string', description: '单月筛选，格式 YYYY-MM，如 2026-11' },
          year: { type: 'string', description: '整年筛选，格式 YYYY，如 2026' },
          startMonth: { type: 'string', description: '起始月份 YYYY-MM（含），用于跨月范围查询' },
          endMonth: { type: 'string', description: '结束月份 YYYY-MM（含），用于跨月范围查询' },
          keyword: { type: 'string', description: '商户名、备注或子分类关键词，如 瑞幸、外卖、打车' },
          category: { type: 'string', description: `分类 id 或中文名，如 ${sampleCats.slice(0, 8).join('/')}` },
          subcategory: { type: 'string', description: '子分类名称，如 咖啡奶茶、打车、外卖' },
          type: { type: 'string', enum: ['expense', 'income', 'transfer', 'refund', 'spending'], description: '交易类型；spending 表示净支出（支出减退款）' },
          minAmountYuan: { type: 'number', description: '最低单笔金额（元）' },
          excludeReimbursable: { type: 'boolean', description: '是否剔除可报销垫付（仅看个人自付）' },
          sortBy: { type: 'string', enum: ['date', 'amount'], description: '样本排序方式：date（时间倒序）或 amount（金额降序）' },
          limit: { type: 'integer', description: '返回样本条数，1~20，默认 10' },
        },
      },
    },
    {
      name: 'compare_periods',
      description: '精确对比两个月份（YYYY-MM）或两个年份（YYYY）的总支出、总收入差额、涨跌幅及主要分类变动。',
      parameters: {
        type: 'object',
        required: ['periodA', 'periodB'],
        properties: {
          periodA: { type: 'string', description: '基准期（较早），格式 YYYY-MM 或 YYYY' },
          periodB: { type: 'string', description: '对比期（较晚），格式 YYYY-MM 或 YYYY' },
          excludeReimbursable: { type: 'boolean', description: '是否剔除可报销支出' },
        },
      },
    },
    {
      name: 'query_special_ledgers',
      description: '查询独立报销池总账与近期打款、借还往来按人净余额明细、周期性订阅扣款提醒，以及启用中的固定账单与分期自动入账计划（含月均固定支出估算、下次入账日期与剩余分期期数）。',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['all', 'reimburse', 'debts', 'subscriptions', 'recurring'],
            description: '查询范围：all（全部）、reimburse（报销池）、debts（借还按人明细）、subscriptions（周期订阅）、recurring（固定账单与分期计划）',
          },
        },
      },
    },
    {
      name: 'query_accounts_and_budgets',
      description: '查询各资产账户（银行卡/微信/支付宝/信用卡等）实时余额、总资产、总负债与净资产，以及指定月份各分类月预算的已用金额、剩余/超支状态。',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['all', 'accounts', 'budgets'],
            description: '查询范围：all（账户+分类预算）、accounts（仅账户与净资产）、budgets（仅分类预算进度）',
          },
          month: { type: 'string', description: '查询分类预算的月份，格式 YYYY-MM，默认当月' },
          excludeReimbursable: { type: 'boolean', description: '计算分类预算已用支出时是否剔除可报销垫付' },
        },
      },
    },
  ];
}

function toGeminiToolSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toGeminiToolSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === 'type' && typeof v === 'string') out.type = v.toUpperCase();
    else if (k === 'properties' && v && typeof v === 'object') {
      out.properties = Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, toGeminiToolSchema(pv)]),
      );
    } else if (k === 'items') out.items = toGeminiToolSchema(v);
    else out[k] = v;
  }
  return out;
}

export function getOpenAITools(custom: CustomCategory[]): Array<Record<string, unknown>> {
  return rawToolSpecs(custom).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

export function getGeminiTools(custom: CustomCategory[]): Array<Record<string, unknown>> {
  return [
    {
      functionDeclarations: rawToolSpecs(custom).map((t) => ({
        name: t.name,
        description: t.description,
        parameters: toGeminiToolSchema(t.parameters),
      })),
    },
  ];
}

export { resolveCategory };
