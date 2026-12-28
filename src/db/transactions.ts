/**
 * transactions 表数据访问层。DB snake_case ↔ DTO camelCase，0/1 ↔ boolean。
 */
import type {
  CategoryBreakdownItem,
  DailyTotalItem,
  LargeExpenseItem,
  ListTransactionsQuery,
  MonthlyTotalItem,
  PaymentBreakdownItem,
  TopMerchantItem,
  TransactionDTO,
  TransactionSource,
  TransactionType,
} from '../../shared/types';
import { monthRange, nowIso, yearRange } from '../utils/time';

export interface TransactionRow {
  id: string;
  amount_cents: number;
  currency: string;
  type: TransactionType;
  category: string;
  subcategory: string;
  merchant: string;
  payment: string;
  to_account?: string;
  occurred_at: string;
  remark: string;
  source: TransactionSource;
  confidence: number;
  needs_review: number;
  is_aa: number;
  aa_settled: number;
  is_reimbursable: number;
  reimburse_settled: number;
  dedup_key: string | null;
  raw_summary: string;
  created_at: string;
  updated_at: string;
}

/** 完整的待插入记录（已校验/规范化） */
export type NewTransaction = Omit<TransactionDTO, 'createdAt' | 'updatedAt'>;

export function rowToDTO(r: TransactionRow): TransactionDTO {
  return {
    id: r.id,
    amountCents: r.amount_cents,
    currency: r.currency,
    type: r.type,
    category: r.category,
    subcategory: r.subcategory,
    merchant: r.merchant,
    payment: r.payment,
    toAccount: r.to_account ?? '',
    occurredAt: r.occurred_at,
    remark: r.remark,
    source: r.source,
    confidence: r.confidence,
    needsReview: r.needs_review === 1,
    isAA: r.is_aa === 1,
    aaSettled: r.aa_settled === 1,
    isReimbursable: r.is_reimbursable === 1,
    reimburseSettled: r.reimburse_settled === 1,
    dedupKey: r.dedup_key,
    rawSummary: r.raw_summary,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function getTransaction(db: D1Database, id: string): Promise<TransactionDTO | null> {
  const r = await db.prepare('SELECT * FROM transactions WHERE id = ?').bind(id).first<TransactionRow>();
  return r ? rowToDTO(r) : null;
}

export async function getTransactionByDedupKey(db: D1Database, key: string): Promise<TransactionDTO | null> {
  const r = await db.prepare('SELECT * FROM transactions WHERE dedup_key = ?').bind(key).first<TransactionRow>();
  return r ? rowToDTO(r) : null;
}

/** 幂等插入：id 或 dedup_key 冲突时返回已有记录 */
export async function insertTransaction(
  db: D1Database,
  t: NewTransaction,
): Promise<{ status: 'created' | 'duplicate'; transaction: TransactionDTO }> {
  const now = nowIso();
  const row = await db
    .prepare(
      `INSERT INTO transactions (id, amount_cents, currency, type, category, subcategory, merchant, payment, to_account, occurred_at,
        remark, source, confidence, needs_review, is_aa, aa_settled, is_reimbursable, reimburse_settled, dedup_key, raw_summary, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?21)
       ON CONFLICT DO NOTHING
       RETURNING *`,
    )
    .bind(
      t.id,
      t.amountCents,
      t.currency,
      t.type,
      t.category,
      t.subcategory,
      t.merchant,
      t.payment,
      t.toAccount ?? '',
      t.occurredAt,
      t.remark,
      t.source,
      t.confidence,
      t.needsReview ? 1 : 0,
      t.isAA ? 1 : 0,
      t.aaSettled ? 1 : 0,
      t.isReimbursable ? 1 : 0,
      t.reimburseSettled ? 1 : 0,
      t.dedupKey,
      t.rawSummary,
      now,
    )
    .first<TransactionRow>();
  if (row) return { status: 'created', transaction: rowToDTO(row) };
  const existing = (await getTransaction(db, t.id)) ?? (t.dedupKey ? await getTransactionByDedupKey(db, t.dedupKey) : null);
  if (!existing) throw new Error('插入失败且未找到冲突记录');
  return { status: 'duplicate', transaction: existing };
}

const UPDATE_COLUMNS: Record<string, string> = {
  amountCents: 'amount_cents',
  currency: 'currency',
  type: 'type',
  category: 'category',
  subcategory: 'subcategory',
  merchant: 'merchant',
  payment: 'payment',
  toAccount: 'to_account',
  occurredAt: 'occurred_at',
  remark: 'remark',
  source: 'source',
  confidence: 'confidence',
  needsReview: 'needs_review',
  isAA: 'is_aa',
  aaSettled: 'aa_settled',
  isReimbursable: 'is_reimbursable',
  reimburseSettled: 'reimburse_settled',
  dedupKey: 'dedup_key',
  rawSummary: 'raw_summary',
};

export async function updateTransaction(
  db: D1Database,
  id: string,
  patch: Partial<NewTransaction>,
): Promise<TransactionDTO | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [k, col] of Object.entries(UPDATE_COLUMNS)) {
    const v = (patch as Record<string, unknown>)[k];
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    values.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
  }
  sets.push('updated_at = ?');
  values.push(nowIso());
  const row = await db
    .prepare(`UPDATE transactions SET ${sets.join(', ')} WHERE id = ? RETURNING *`)
    .bind(...values, id)
    .first<TransactionRow>();
  return row ? rowToDTO(row) : null;
}

export async function deleteTransaction(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM transactions WHERE id = ?').bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

export interface NormalizedListQuery extends ListTransactionsQuery {
  limit: number;
  offset: number;
}

export async function listTransactions(
  db: D1Database,
  q: NormalizedListQuery,
): Promise<{ items: TransactionDTO[]; total: number }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.month) {
    const { start, end } = monthRange(q.month);
    where.push('occurred_at >= ? AND occurred_at < ?');
    params.push(start, end);
  } else if (q.year) {
    const { start, end } = yearRange(q.year);
    where.push('occurred_at >= ? AND occurred_at < ?');
    params.push(start, end);
  }
  if (q.spendingOnly) {
    where.push("type IN ('expense', 'refund')");
  } else if (q.type) {
    where.push('type = ?');
    params.push(q.type);
  }
  if (q.category) {
    where.push('category = ?');
    params.push(q.category);
  }
  if (q.payment) {
    where.push('payment = ?');
    params.push(q.payment);
  }
  if (q.needsReview !== undefined) {
    where.push('needs_review = ?');
    params.push(q.needsReview ? 1 : 0);
  }
  if (q.isAA !== undefined) {
    where.push('is_aa = ?');
    params.push(q.isAA ? 1 : 0);
  }
  if (q.reimbursable === 'pending') {
    where.push('is_reimbursable = 1 AND reimburse_settled = 0');
  } else if (q.reimbursable === 'settled') {
    where.push('is_reimbursable = 1 AND reimburse_settled = 1');
  } else if (q.reimbursable === 'all') {
    where.push('is_reimbursable = 1');
  }
  if (q.excludeReimbursable) {
    where.push('is_reimbursable = 0');
  }
  if (q.q) {
    where.push("(merchant LIKE ? ESCAPE '\\' OR remark LIKE ? ESCAPE '\\' OR subcategory LIKE ? ESCAPE '\\')");
    const like = `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    params.push(like, like, like);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [countRes, listRes] = await db.batch<{ total?: number } & Partial<TransactionRow>>([
    db.prepare(`SELECT COUNT(*) AS total FROM transactions ${w}`).bind(...params),
    db
      .prepare(`SELECT * FROM transactions ${w} ORDER BY occurred_at DESC, created_at DESC LIMIT ? OFFSET ?`)
      .bind(...params, q.limit, q.offset),
  ]);
  const total = Number((countRes?.results?.[0] as { total?: number } | undefined)?.total ?? 0);
  const items = ((listRes?.results ?? []) as TransactionRow[]).map(rowToDTO);
  return { items, total };
}

export async function recentTransactions(db: D1Database, limit: number): Promise<TransactionDTO[]> {
  const { results } = await db
    .prepare('SELECT * FROM transactions ORDER BY occurred_at DESC, created_at DESC LIMIT ?')
    .bind(limit)
    .all<TransactionRow>();
  return results.map(rowToDTO);
}

export async function transactionsInRange(db: D1Database, start: string, end: string): Promise<TransactionDTO[]> {
  const { results } = await db
    .prepare('SELECT * FROM transactions WHERE occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at ASC')
    .bind(start, end)
    .all<TransactionRow>();
  return results.map(rowToDTO);
}

export async function expensesSince(db: D1Database, since: string): Promise<TransactionDTO[]> {
  const { results } = await db
    .prepare("SELECT * FROM transactions WHERE type = 'expense' AND occurred_at >= ? ORDER BY occurred_at ASC")
    .bind(since)
    .all<TransactionRow>();
  return results.map(rowToDTO);
}

export interface RecurringExpenseCandidate {
  merchant: string;
  amountCents: number;
  occurredAt: string;
  type: TransactionType;
}

/** 仅拉取近 since 起出现 >=2 次的商户的支出精简列，供订阅检测使用，避免全量扫表 */
export async function recurringExpenseCandidatesSince(
  db: D1Database,
  since: string,
): Promise<RecurringExpenseCandidate[]> {
  const { results } = await db
    .prepare(
      `SELECT merchant, amount_cents, occurred_at, type
       FROM transactions
       WHERE type = 'expense'
         AND occurred_at >= ?1
         AND amount_cents > 0
         AND LOWER(TRIM(merchant)) IN (
           SELECT LOWER(TRIM(merchant))
           FROM transactions
           WHERE type = 'expense' AND occurred_at >= ?1 AND amount_cents > 0
           GROUP BY LOWER(TRIM(merchant))
           HAVING COUNT(*) >= 2
         )
       ORDER BY occurred_at ASC`,
    )
    .bind(since)
    .all<{ merchant: string; amount_cents: number; occurred_at: string; type: TransactionType }>();
  return results.map((r) => ({
    merchant: r.merchant,
    amountCents: Number(r.amount_cents),
    occurredAt: r.occurred_at,
    type: r.type,
  }));
}

export interface MonthAggregates {
  expenseCents: number;
  incomeCents: number;
  expenseCount: number;
  incomeCount: number;
  aaPendingCents: number;
  reimbursePendingCents: number;
  reimbursePendingCount: number;
  reimbursableExpenseCents: number;
  categories: CategoryBreakdownItem[];
  incomeCategories: CategoryBreakdownItem[];
  payments: PaymentBreakdownItem[];
  daily: DailyTotalItem[];
  topMerchants: TopMerchantItem[];
  topExpenses: LargeExpenseItem[];
}

/**
 * 月度聚合：支出 = expense − refund（退款冲减对应分类），transfer 不计入收支。
 * excludeReimbursable=true 时仅统计个人自付支出（剔除 is_reimbursable=1 的消费）。
 */
export async function monthAggregates(
  db: D1Database,
  month: string,
  excludeReimbursable = false,
): Promise<MonthAggregates> {
  const { start, end } = monthRange(month);
  const range = 'occurred_at >= ?1 AND occurred_at < ?2';
  const expCond = excludeReimbursable ? "type = 'expense' AND is_reimbursable = 0" : "type = 'expense'";
  const catScope = excludeReimbursable
    ? "((type = 'expense' AND is_reimbursable = 0) OR type = 'refund')"
    : "type IN ('expense','refund')";
  const [totals, cats, incCats, payments, daily, merchants, topExp] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN ${expCond} THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END), 0) AS expense,
           COALESCE(SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END), 0) AS income,
           COALESCE(SUM(CASE WHEN ${expCond} THEN 1 ELSE 0 END), 0) AS expense_count,
           COALESCE(SUM(CASE WHEN type = 'income' THEN 1 ELSE 0 END), 0) AS income_count,
           COALESCE(SUM(CASE WHEN type = 'expense' AND is_aa = 1 AND aa_settled = 0 THEN amount_cents ELSE 0 END), 0) AS aa_pending,
           COALESCE(SUM(CASE WHEN type = 'expense' AND is_reimbursable = 1 AND reimburse_settled = 0 THEN amount_cents ELSE 0 END), 0) AS reimburse_pending,
           COALESCE(SUM(CASE WHEN type = 'expense' AND is_reimbursable = 1 AND reimburse_settled = 0 THEN 1 ELSE 0 END), 0) AS reimburse_pending_count,
           COALESCE(SUM(CASE WHEN type = 'expense' AND is_reimbursable = 1 THEN amount_cents ELSE 0 END), 0) AS reimbursable_expense
         FROM transactions WHERE ${range}`,
      )
      .bind(start, end),
    db
      .prepare(
        `SELECT category,
           SUM(CASE WHEN ${expCond} THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END) AS amount,
           SUM(CASE WHEN ${expCond} THEN 1 ELSE 0 END) AS cnt
         FROM transactions WHERE ${range} AND ${catScope}
         GROUP BY category HAVING amount > 0 ORDER BY amount DESC`,
      )
      .bind(start, end),
    db
      .prepare(
        `SELECT category, SUM(amount_cents) AS amount, COUNT(*) AS cnt
         FROM transactions WHERE ${range} AND type = 'income'
         GROUP BY category HAVING amount > 0 ORDER BY amount DESC`,
      )
      .bind(start, end),
    db
      .prepare(
        `SELECT COALESCE(NULLIF(TRIM(payment), ''), '其他') AS payment,
           SUM(CASE WHEN ${expCond} THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END) AS expense,
           SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END) AS income,
           SUM(CASE WHEN ${expCond} THEN 1 ELSE 0 END) AS cnt,
           SUM(CASE WHEN type = 'income' THEN 1 ELSE 0 END) AS income_cnt
         FROM transactions WHERE ${range} AND type IN ('expense','refund','income')
         GROUP BY COALESCE(NULLIF(TRIM(payment), ''), '其他')
         HAVING expense > 0 OR income > 0
         ORDER BY expense DESC, income DESC`,
      )
      .bind(start, end),
    db
      .prepare(
        `SELECT substr(occurred_at, 1, 10) AS day,
           SUM(CASE WHEN ${expCond} THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END) AS expense,
           SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END) AS income
         FROM transactions WHERE ${range} GROUP BY day ORDER BY day ASC`,
      )
      .bind(start, end),
    db
      .prepare(
        `SELECT merchant, SUM(amount_cents) AS amount, COUNT(*) AS cnt
         FROM transactions WHERE ${range} AND ${expCond}
         GROUP BY merchant ORDER BY amount DESC LIMIT 5`,
      )
      .bind(start, end),
    db
      .prepare(
        `SELECT id, merchant, category, subcategory, payment, amount_cents, occurred_at, is_reimbursable
         FROM transactions WHERE ${range} AND ${expCond}
         ORDER BY amount_cents DESC, occurred_at DESC LIMIT 3`,
      )
      .bind(start, end),
  ]);
  const t = (totals?.results?.[0] ?? {}) as {
    expense?: number;
    income?: number;
    expense_count?: number;
    income_count?: number;
    aa_pending?: number;
    reimburse_pending?: number;
    reimburse_pending_count?: number;
    reimbursable_expense?: number;
  };
  return {
    expenseCents: Math.max(0, Number(t.expense ?? 0)),
    incomeCents: Number(t.income ?? 0),
    expenseCount: Number(t.expense_count ?? 0),
    incomeCount: Number(t.income_count ?? 0),
    aaPendingCents: Number(t.aa_pending ?? 0),
    reimbursePendingCents: Number(t.reimburse_pending ?? 0),
    reimbursePendingCount: Number(t.reimburse_pending_count ?? 0),
    reimbursableExpenseCents: Number(t.reimbursable_expense ?? 0),
    categories: (cats?.results ?? []).map((r) => ({
      category: String(r.category),
      amountCents: Number(r.amount),
      count: Number(r.cnt),
    })),
    incomeCategories: (incCats?.results ?? []).map((r) => ({
      category: String(r.category),
      amountCents: Number(r.amount),
      count: Number(r.cnt),
    })),
    payments: (payments?.results ?? []).map((r) => ({
      payment: String(r.payment),
      expenseCents: Math.max(0, Number(r.expense)),
      incomeCents: Number(r.income),
      count: Number(r.cnt),
      incomeCount: Number(r.income_cnt ?? 0),
    })),
    daily: (daily?.results ?? []).map((r) => ({
      day: String(r.day),
      expenseCents: Math.max(0, Number(r.expense)),
      incomeCents: Number(r.income),
    })),
    topMerchants: (merchants?.results ?? []).map((r) => ({
      merchant: String(r.merchant),
      amountCents: Number(r.amount),
      count: Number(r.cnt),
    })),
    topExpenses: (topExp?.results ?? []).map((r) => ({
      id: String(r.id),
      merchant: String(r.merchant),
      category: String(r.category),
      subcategory: String(r.subcategory ?? ''),
      payment: String(r.payment ?? ''),
      amountCents: Number(r.amount_cents),
      occurredAt: String(r.occurred_at),
      isReimbursable: Number(r.is_reimbursable ?? 0) === 1,
    })),
  };
}

export async function monthHeadlineCents(
  db: D1Database,
  month: string,
  excludeReimbursable = false,
): Promise<{ expenseCents: number; incomeCents: number }> {
  const { start, end } = monthRange(month);
  const expCond = excludeReimbursable ? "type = 'expense' AND is_reimbursable = 0" : "type = 'expense'";
  const r = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN ${expCond} THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END), 0) AS expense,
         COALESCE(SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END), 0) AS income
       FROM transactions WHERE occurred_at >= ? AND occurred_at < ?`,
    )
    .bind(start, end)
    .first<{ expense: number; income: number }>();
  return {
    expenseCents: Math.max(0, Number(r?.expense ?? 0)),
    incomeCents: Number(r?.income ?? 0),
  };
}

export async function monthExpenseCents(
  db: D1Database,
  month: string,
  excludeReimbursable = false,
): Promise<number> {
  return (await monthHeadlineCents(db, month, excludeReimbursable)).expenseCents;
}

export interface YearAggregates {
  expenseCents: number;
  incomeCents: number;
  expenseCount: number;
  incomeCount: number;
  aaPendingCents: number;
  reimbursePendingCents: number;
  reimbursePendingCount: number;
  reimbursableExpenseCents: number;
  categories: CategoryBreakdownItem[];
  incomeCategories: CategoryBreakdownItem[];
  payments: PaymentBreakdownItem[];
  monthly: MonthlyTotalItem[];
  topMerchants: TopMerchantItem[];
}

/**
 * 年度聚合：支出 = expense − refund，transfer 不计入收支，按 YYYY-MM 聚合 1~12 月。
 */
export async function yearAggregates(
  db: D1Database,
  year: string,
  excludeReimbursable = false,
): Promise<YearAggregates> {
  const { start, end } = yearRange(year);
  const range = 'occurred_at >= ?1 AND occurred_at < ?2';
  const expCond = excludeReimbursable ? "type = 'expense' AND is_reimbursable = 0" : "type = 'expense'";
  const catScope = excludeReimbursable
    ? "((type = 'expense' AND is_reimbursable = 0) OR type = 'refund')"
    : "type IN ('expense','refund')";
  const [totals, cats, incCats, payments, monthly, merchants] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN ${expCond} THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END), 0) AS expense,
           COALESCE(SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END), 0) AS income,
           COALESCE(SUM(CASE WHEN ${expCond} THEN 1 ELSE 0 END), 0) AS expense_count,
           COALESCE(SUM(CASE WHEN type = 'income' THEN 1 ELSE 0 END), 0) AS income_count,
           COALESCE(SUM(CASE WHEN type = 'expense' AND is_aa = 1 AND aa_settled = 0 THEN amount_cents ELSE 0 END), 0) AS aa_pending,
           COALESCE(SUM(CASE WHEN type = 'expense' AND is_reimbursable = 1 AND reimburse_settled = 0 THEN amount_cents ELSE 0 END), 0) AS reimburse_pending,
           COALESCE(SUM(CASE WHEN type = 'expense' AND is_reimbursable = 1 AND reimburse_settled = 0 THEN 1 ELSE 0 END), 0) AS reimburse_pending_count,
           COALESCE(SUM(CASE WHEN type = 'expense' AND is_reimbursable = 1 THEN amount_cents ELSE 0 END), 0) AS reimbursable_expense
         FROM transactions WHERE ${range}`,
      )
      .bind(start, end),
    db
      .prepare(
        `SELECT category,
           SUM(CASE WHEN ${expCond} THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END) AS amount,
           SUM(CASE WHEN ${expCond} THEN 1 ELSE 0 END) AS cnt
         FROM transactions WHERE ${range} AND ${catScope}
         GROUP BY category HAVING amount > 0 ORDER BY amount DESC`,
      )
      .bind(start, end),
    db
      .prepare(
        `SELECT category, SUM(amount_cents) AS amount, COUNT(*) AS cnt
         FROM transactions WHERE ${range} AND type = 'income'
         GROUP BY category HAVING amount > 0 ORDER BY amount DESC`,
      )
      .bind(start, end),
    db
      .prepare(
        `SELECT COALESCE(NULLIF(TRIM(payment), ''), '其他') AS payment,
           SUM(CASE WHEN ${expCond} THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END) AS expense,
           SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END) AS income,
           SUM(CASE WHEN ${expCond} THEN 1 ELSE 0 END) AS cnt,
           SUM(CASE WHEN type = 'income' THEN 1 ELSE 0 END) AS income_cnt
         FROM transactions WHERE ${range} AND type IN ('expense','refund','income')
         GROUP BY COALESCE(NULLIF(TRIM(payment), ''), '其他')
         HAVING expense > 0 OR income > 0
         ORDER BY expense DESC, income DESC`,
      )
      .bind(start, end),
    db
      .prepare(
        `SELECT substr(occurred_at, 1, 7) AS month,
           SUM(CASE WHEN ${expCond} THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END) AS expense,
           SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END) AS income,
           SUM(CASE WHEN ${expCond} THEN 1 ELSE 0 END) AS cnt,
           SUM(CASE WHEN type = 'income' THEN 1 ELSE 0 END) AS income_cnt
         FROM transactions WHERE ${range} GROUP BY month ORDER BY month ASC`,
      )
      .bind(start, end),
    db
      .prepare(
        `SELECT merchant, SUM(amount_cents) AS amount, COUNT(*) AS cnt
         FROM transactions WHERE ${range} AND ${expCond}
         GROUP BY merchant ORDER BY amount DESC LIMIT 8`,
      )
      .bind(start, end),
  ]);
  const t = (totals?.results?.[0] ?? {}) as {
    expense?: number;
    income?: number;
    expense_count?: number;
    income_count?: number;
    aa_pending?: number;
    reimburse_pending?: number;
    reimburse_pending_count?: number;
    reimbursable_expense?: number;
  };
  return {
    expenseCents: Math.max(0, Number(t.expense ?? 0)),
    incomeCents: Number(t.income ?? 0),
    expenseCount: Number(t.expense_count ?? 0),
    incomeCount: Number(t.income_count ?? 0),
    aaPendingCents: Number(t.aa_pending ?? 0),
    reimbursePendingCents: Number(t.reimburse_pending ?? 0),
    reimbursePendingCount: Number(t.reimburse_pending_count ?? 0),
    reimbursableExpenseCents: Number(t.reimbursable_expense ?? 0),
    categories: (cats?.results ?? []).map((r) => ({
      category: String(r.category),
      amountCents: Number(r.amount),
      count: Number(r.cnt),
    })),
    incomeCategories: (incCats?.results ?? []).map((r) => ({
      category: String(r.category),
      amountCents: Number(r.amount),
      count: Number(r.cnt),
    })),
    payments: (payments?.results ?? []).map((r) => ({
      payment: String(r.payment),
      expenseCents: Math.max(0, Number(r.expense)),
      incomeCents: Number(r.income),
      count: Number(r.cnt),
      incomeCount: Number(r.income_cnt ?? 0),
    })),
    monthly: (monthly?.results ?? []).map((r) => ({
      month: String(r.month),
      expenseCents: Math.max(0, Number(r.expense)),
      incomeCents: Number(r.income),
      count: Number(r.cnt),
      incomeCount: Number(r.income_cnt ?? 0),
    })),
    topMerchants: (merchants?.results ?? []).map((r) => ({
      merchant: String(r.merchant),
      amountCents: Number(r.amount),
      count: Number(r.cnt),
    })),
  };
}

export async function yearHeadlineCents(
  db: D1Database,
  year: string,
  excludeReimbursable = false,
): Promise<{ expenseCents: number; incomeCents: number }> {
  const { start, end } = yearRange(year);
  const expCond = excludeReimbursable ? "type = 'expense' AND is_reimbursable = 0" : "type = 'expense'";
  const r = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN ${expCond} THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END), 0) AS expense,
         COALESCE(SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END), 0) AS income
       FROM transactions WHERE occurred_at >= ? AND occurred_at < ?`,
    )
    .bind(start, end)
    .first<{ expense: number; income: number }>();
  return {
    expenseCents: Math.max(0, Number(r?.expense ?? 0)),
    incomeCents: Number(r?.income ?? 0),
  };
}

export async function yearExpenseCents(
  db: D1Database,
  year: string,
  excludeReimbursable = false,
): Promise<number> {
  return (await yearHeadlineCents(db, year, excludeReimbursable)).expenseCents;
}

export async function dailyInRange(
  db: D1Database,
  start: string,
  end: string,
  excludeReimbursable = false,
): Promise<Array<{ day: string; expenseCents: number; incomeCents: number; count: number }>> {
  const expCond = excludeReimbursable ? "type = 'expense' AND is_reimbursable = 0" : "type = 'expense'";
  const { results } = await db
    .prepare(
      `SELECT substr(occurred_at, 1, 10) AS day,
         SUM(CASE WHEN ${expCond} THEN amount_cents WHEN type = 'refund' THEN -amount_cents ELSE 0 END) AS expense,
         SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END) AS income,
         SUM(CASE WHEN ${expCond} THEN 1 ELSE 0 END) AS cnt
       FROM transactions WHERE occurred_at >= ?1 AND occurred_at < ?2
       GROUP BY day ORDER BY day ASC`,
    )
    .bind(start, end)
    .all<Record<string, unknown>>();
  return results.map((r) => ({
    day: String(r.day),
    expenseCents: Math.max(0, Number(r.expense)),
    incomeCents: Number(r.income),
    count: Number(r.cnt),
  }));
}

export async function needsReviewCount(db: D1Database): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE needs_review = 1').first<{ n: number }>();
  return Number(r?.n ?? 0);
}

/** 全账本尚未标记结清的可报销支出笔数（利用 idx_transactions_reimbursable 索引） */
export async function unsettledReimburseCount(db: D1Database): Promise<number> {
  const r = await db
    .prepare("SELECT COUNT(*) AS n FROM transactions WHERE type = 'expense' AND is_reimbursable = 1 AND reimburse_settled = 0")
    .first<{ n: number }>();
  return Number(r?.n ?? 0);
}
