/**
 * reimburse_payouts 表数据访问层及报销池总账聚合。
 * 报销到账独立存放，不计入月/年收入，也不冲减月/年支出。
 */
import type { ReimbursePayoutDTO, ReimbursePoolSummary } from '../../shared/types';
import { nowIso } from '../utils/time';

export interface ReimbursePayoutRow {
  id: string;
  amount_cents: number;
  currency: string;
  received_at: string;
  payment: string;
  remark: string;
  created_at: string;
  updated_at: string;
}

export type NewReimbursePayout = Omit<ReimbursePayoutDTO, 'createdAt' | 'updatedAt'>;

export function payoutRowToDTO(r: ReimbursePayoutRow): ReimbursePayoutDTO {
  return {
    id: r.id,
    amountCents: r.amount_cents,
    currency: r.currency,
    receivedAt: r.received_at,
    payment: r.payment,
    remark: r.remark,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function getReimbursePoolSummary(db: D1Database): Promise<ReimbursePoolSummary> {
  const [expRes, payRes] = await db.batch<Record<string, unknown>>([
    db.prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS expense_cents, COUNT(*) AS expense_count
       FROM transactions WHERE type = 'expense' AND is_reimbursable = 1`,
    ),
    db.prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS payout_cents, COUNT(*) AS payout_count
       FROM reimburse_payouts`,
    ),
  ]);
  const e = (expRes?.results?.[0] ?? {}) as { expense_cents?: number; expense_count?: number };
  const p = (payRes?.results?.[0] ?? {}) as { payout_cents?: number; payout_count?: number };
  const expenseCents = Number(e.expense_cents ?? 0);
  const expenseCount = Number(e.expense_count ?? 0);
  const payoutCents = Number(p.payout_cents ?? 0);
  const payoutCount = Number(p.payout_count ?? 0);
  return {
    expenseCents,
    expenseCount,
    payoutCents,
    payoutCount,
    balanceCents: expenseCents - payoutCents,
  };
}

export async function listReimbursePayouts(db: D1Database, limit = 200): Promise<ReimbursePayoutDTO[]> {
  const { results } = await db
    .prepare('SELECT * FROM reimburse_payouts ORDER BY received_at DESC, created_at DESC LIMIT ?')
    .bind(limit)
    .all<ReimbursePayoutRow>();
  return results.map(payoutRowToDTO);
}

export async function getReimbursePayout(db: D1Database, id: string): Promise<ReimbursePayoutDTO | null> {
  const r = await db.prepare('SELECT * FROM reimburse_payouts WHERE id = ?').bind(id).first<ReimbursePayoutRow>();
  return r ? payoutRowToDTO(r) : null;
}

/** 快捷指令/AI 解析入库幂等检查：同金额 + 同分钟视为重复到账 */
export async function findDuplicateReimbursePayout(
  db: D1Database,
  amountCents: number,
  receivedAt: string,
): Promise<ReimbursePayoutDTO | null> {
  const minutePrefix = receivedAt.slice(0, 16);
  const r = await db
    .prepare('SELECT * FROM reimburse_payouts WHERE amount_cents = ? AND substr(received_at, 1, 16) = ? LIMIT 1')
    .bind(amountCents, minutePrefix)
    .first<ReimbursePayoutRow>();
  return r ? payoutRowToDTO(r) : null;
}

export async function insertReimbursePayout(db: D1Database, p: NewReimbursePayout): Promise<ReimbursePayoutDTO> {
  const now = nowIso();
  const row = await db
    .prepare(
      `INSERT INTO reimburse_payouts (id, amount_cents, currency, received_at, payment, remark, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
       RETURNING *`,
    )
    .bind(p.id, p.amountCents, p.currency, p.receivedAt, p.payment, p.remark, now)
    .first<ReimbursePayoutRow>();
  if (!row) throw new Error('报销到账记录写入失败');
  return payoutRowToDTO(row);
}

const UPDATE_COLUMNS: Record<string, string> = {
  amountCents: 'amount_cents',
  currency: 'currency',
  receivedAt: 'received_at',
  payment: 'payment',
  remark: 'remark',
};

export async function updateReimbursePayout(
  db: D1Database,
  id: string,
  patch: Partial<NewReimbursePayout>,
): Promise<ReimbursePayoutDTO | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [k, col] of Object.entries(UPDATE_COLUMNS)) {
    const v = (patch as Record<string, unknown>)[k];
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    values.push(v);
  }
  sets.push('updated_at = ?');
  values.push(nowIso());
  const row = await db
    .prepare(`UPDATE reimburse_payouts SET ${sets.join(', ')} WHERE id = ? RETURNING *`)
    .bind(...values, id)
    .first<ReimbursePayoutRow>();
  return row ? payoutRowToDTO(row) : null;
}

export async function deleteReimbursePayout(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM reimburse_payouts WHERE id = ?').bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}
