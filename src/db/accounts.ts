/**
 * accounts 表数据访问层及全表复式实时余额聚合。
 * 实时余额公式：
 *   initial_balance_cents
 *   + income + refund + transferIn(to_account=name) + reimburse_payouts + debtIn(repay/borrow)
 *   - expense - transferOut(payment=name) - debtOut(lend/return)
 */
import type {
  AccountDTO,
  AccountKind,
  AccountsSummaryResponse,
  CreateAccountInput,
  UpdateAccountInput,
} from '../../shared/types';
import { MAX_AMOUNT_CENTS } from '../ai/normalize';
import { HttpError } from '../utils/http';
import { nowIso, sqliteToIso } from '../utils/time';

export const ACCOUNT_KINDS: readonly AccountKind[] = ['ewallet', 'debit', 'credit', 'cash', 'investment'];

export interface AccountRow {
  id: string;
  name: string;
  kind: AccountKind;
  initial_balance_cents: number;
  credit_limit_cents: number;
  billing_day: number | null;
  repayment_day: number | null;
  icon: string;
  color: string;
  include_in_net_worth: number;
  sort_order: number;
  archived: number;
  created_at: string;
  updated_at: string;
}

export interface AccountFlowAgg {
  name: string;
  delta_cents: number;
  tx_count?: number;
}

const CREDIT_RE = /信用卡|花呗|白条|信用|credit|visa|mastercard|amex|贷记卡/i;
const EWALLET_RE = /微信|支付宝|零钱|云闪付|美团支付|抖音支付|paypal/i;
const INVEST_RE = /余额宝|零钱通|基金|股票|理财|证券|定期|存单|理财通/i;
const CASH_RE = /现金|cash/i;

export function inferAccountKind(name: string): AccountKind {
  const n = name.trim();
  if (CREDIT_RE.test(n)) return 'credit';
  if (INVEST_RE.test(n)) return 'investment';
  if (EWALLET_RE.test(n)) return 'ewallet';
  if (CASH_RE.test(n)) return 'cash';
  return 'debit';
}

export function defaultAccountVisual(kind: AccountKind): { icon: string; color: string } {
  switch (kind) {
    case 'ewallet':
      return { icon: '💬', color: '#1677FF' };
    case 'credit':
      return { icon: '💳', color: '#FF3B30' };
    case 'cash':
      return { icon: '💵', color: '#34C759' };
    case 'investment':
      return { icon: '📈', color: '#F59E0B' };
    case 'debit':
    default:
      return { icon: '🏦', color: '#007AFF' };
  }
}

export function accountRowToDTO(r: AccountRow, deltaCents = 0, txCount = 0): AccountDTO {
  const initialBalanceCents = Number(r.initial_balance_cents ?? 0);
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    initialBalanceCents,
    balanceCents: initialBalanceCents + deltaCents,
    creditLimitCents: Number(r.credit_limit_cents ?? 0),
    billingDay: r.billing_day === null || r.billing_day === undefined ? null : Number(r.billing_day),
    repaymentDay: r.repayment_day === null || r.repayment_day === undefined ? null : Number(r.repayment_day),
    icon: r.icon || defaultAccountVisual(r.kind).icon,
    color: r.color || defaultAccountVisual(r.kind).color,
    includeInNetWorth: Number(r.include_in_net_worth ?? 1) === 1,
    sortOrder: Number(r.sort_order ?? 0),
    archived: Number(r.archived ?? 0) === 1,
    txCount,
    createdAt: sqliteToIso(r.created_at),
    updatedAt: sqliteToIso(r.updated_at),
  };
}

/** 纯函数聚合各账户余额及总资产/总负债/净资产（便于单测） */
export function computeAccountsSummaryFromAggs(
  rows: readonly AccountRow[],
  flowGroups: ReadonlyArray<readonly AccountFlowAgg[]>,
): AccountsSummaryResponse {
  const deltaByName = new Map<string, number>();
  const txCountByName = new Map<string, number>();

  for (const group of flowGroups) {
    for (const f of group) {
      const key = String(f.name ?? '').trim();
      if (!key) continue;
      deltaByName.set(key, (deltaByName.get(key) ?? 0) + Number(f.delta_cents ?? 0));
      if (f.tx_count !== undefined) {
        txCountByName.set(key, (txCountByName.get(key) ?? 0) + Number(f.tx_count ?? 0));
      }
    }
  }

  const items: AccountDTO[] = rows.map((r) => {
    const key = r.name.trim();
    return accountRowToDTO(r, deltaByName.get(key) ?? 0, txCountByName.get(key) ?? 0);
  });

  let totalAssetsCents = 0;
  let totalLiabilitiesCents = 0;
  for (const acc of items) {
    if (acc.archived || !acc.includeInNetWorth) continue;
    if (acc.balanceCents >= 0) totalAssetsCents += acc.balanceCents;
    else totalLiabilitiesCents += -acc.balanceCents;
  }

  return {
    items,
    totalAssetsCents,
    totalLiabilitiesCents,
    netWorthCents: totalAssetsCents - totalLiabilitiesCents,
  };
}

/** 用单次 db.batch 纯 SQL 全表聚合所有账户实时余额与净资产 */
export async function getAccountsSummary(db: D1Database): Promise<AccountsSummaryResponse> {
  const [accRes, txPayRes, txInRes, reimbRes, debtRes] = await db.batch<AccountRow | AccountFlowAgg>([
    db.prepare('SELECT * FROM accounts ORDER BY archived ASC, sort_order ASC, created_at ASC'),
    db.prepare(
      `SELECT TRIM(payment) AS name,
         COALESCE(SUM(CASE
           WHEN type IN ('income', 'refund') THEN amount_cents
           WHEN type IN ('expense', 'transfer') THEN -amount_cents
           ELSE 0
         END), 0) AS delta_cents,
         COUNT(*) AS tx_count
       FROM transactions
       WHERE TRIM(payment) != ''
       GROUP BY TRIM(payment)`,
    ),
    db.prepare(
      `SELECT TRIM(to_account) AS name,
         COALESCE(SUM(amount_cents), 0) AS delta_cents,
         COUNT(*) AS tx_count
       FROM transactions
       WHERE type = 'transfer' AND TRIM(to_account) != ''
       GROUP BY TRIM(to_account)`,
    ),
    db.prepare(
      `SELECT TRIM(payment) AS name,
         COALESCE(SUM(amount_cents), 0) AS delta_cents
       FROM reimburse_payouts
       WHERE TRIM(payment) != ''
       GROUP BY TRIM(payment)`,
    ),
    db.prepare(
      `SELECT TRIM(payment) AS name,
         COALESCE(SUM(CASE WHEN direction IN ('repay', 'borrow') THEN amount_cents ELSE -amount_cents END), 0) AS delta_cents
       FROM debt_records
       WHERE TRIM(payment) != ''
       GROUP BY TRIM(payment)`,
    ),
  ]);

  return computeAccountsSummaryFromAggs(
    (accRes?.results ?? []) as AccountRow[],
    [
      (txPayRes?.results ?? []) as AccountFlowAgg[],
      (txInRes?.results ?? []) as AccountFlowAgg[],
      (reimbRes?.results ?? []) as AccountFlowAgg[],
      (debtRes?.results ?? []) as AccountFlowAgg[],
    ],
  );
}

function parseName(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, '账户名称必填', 'INVALID_ACCOUNT');
  return v.trim().slice(0, 30);
}

function parseKind(v: unknown, fallbackName: string): AccountKind {
  if (v === undefined) return inferAccountKind(fallbackName);
  if (!ACCOUNT_KINDS.includes(v as AccountKind)) {
    throw new HttpError(400, `kind 只能是 ${ACCOUNT_KINDS.join('/')}`, 'INVALID_ACCOUNT');
  }
  return v as AccountKind;
}

function parseSignedCents(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < -MAX_AMOUNT_CENTS || v > MAX_AMOUNT_CENTS) {
    throw new HttpError(400, `${field} 必须是整数（分）`, 'INVALID_ACCOUNT');
  }
  return v;
}

function parseNonNegCents(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > MAX_AMOUNT_CENTS) {
    throw new HttpError(400, `${field} 必须是非负整数（分）`, 'INVALID_ACCOUNT');
  }
  return v;
}

function parseDayOfMonth(v: unknown, field: string): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 31) {
    throw new HttpError(400, `${field} 必须是 1~31 的整数或 null`, 'INVALID_ACCOUNT');
  }
  return v;
}

function parseColor(v: unknown, fallback: string): string {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v !== 'string' || !/^#[0-9a-fA-F]{3,8}$/.test(v.trim())) {
    throw new HttpError(400, 'color 必须是十六进制色值', 'INVALID_ACCOUNT');
  }
  return v.trim();
}

function parseIcon(v: unknown, fallback: string): string {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v !== 'string') throw new HttpError(400, 'icon 必须是字符串', 'INVALID_ACCOUNT');
  return v.trim().slice(0, 8) || fallback;
}

function parseBool(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') throw new HttpError(400, `${field} 必须是布尔值`, 'INVALID_ACCOUNT');
  return v;
}

export async function createAccount(db: D1Database, raw: CreateAccountInput & Record<string, unknown>): Promise<AccountDTO> {
  const name = parseName(raw.name);
  const existing = await db.prepare('SELECT id FROM accounts WHERE name = ?').bind(name).first<{ id: string }>();
  if (existing) throw new HttpError(409, `账户「${name}」已存在`, 'DUPLICATE_ACCOUNT');

  const kind = parseKind(raw.kind, name);
  const visual = defaultAccountVisual(kind);
  const initialBalanceCents = raw.initialBalanceCents === undefined ? 0 : parseSignedCents(raw.initialBalanceCents, 'initialBalanceCents');
  const creditLimitCents = raw.creditLimitCents === undefined ? 0 : parseNonNegCents(raw.creditLimitCents, 'creditLimitCents');
  const billingDay = parseDayOfMonth(raw.billingDay, 'billingDay');
  const repaymentDay = parseDayOfMonth(raw.repaymentDay, 'repaymentDay');
  const icon = parseIcon(raw.icon, visual.icon);
  const color = parseColor(raw.color, visual.color);
  const includeInNetWorth = raw.includeInNetWorth === undefined ? true : parseBool(raw.includeInNetWorth, 'includeInNetWorth');

  const maxSortRow = await db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM accounts').first<{ m: number }>();
  const sortOrder = Number(maxSortRow?.m ?? 0) + 1;
  const id = `acc_${crypto.randomUUID().slice(0, 12)}`;
  const now = nowIso();

  await db
    .prepare(
      `INSERT INTO accounts (
         id, name, kind, initial_balance_cents, credit_limit_cents, billing_day, repayment_day,
         icon, color, include_in_net_worth, sort_order, archived, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 0, ?12, ?12)`,
    )
    .bind(
      id,
      name,
      kind,
      initialBalanceCents,
      creditLimitCents,
      billingDay,
      repaymentDay,
      icon,
      color,
      includeInNetWorth ? 1 : 0,
      sortOrder,
      now,
    )
    .run();

  const summary = await getAccountsSummary(db);
  const created = summary.items.find((a) => a.id === id);
  if (!created) throw new Error('账户创建失败');
  return created;
}

export async function updateAccount(
  db: D1Database,
  id: string,
  raw: UpdateAccountInput & Record<string, unknown>,
): Promise<AccountDTO | null> {
  const existing = await db.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first<AccountRow>();
  if (!existing) return null;

  const sets: string[] = [];
  const values: unknown[] = [];

  if (raw.name !== undefined) {
    const name = parseName(raw.name);
    if (name !== existing.name) {
      const dup = await db.prepare('SELECT id FROM accounts WHERE name = ? AND id != ?').bind(name, id).first<{ id: string }>();
      if (dup) throw new HttpError(409, `账户「${name}」已存在`, 'DUPLICATE_ACCOUNT');
    }
    sets.push('name = ?');
    values.push(name);
  }
  if (raw.kind !== undefined) {
    const kind = parseKind(raw.kind, existing.name);
    sets.push('kind = ?');
    values.push(kind);
  }
  if (raw.initialBalanceCents !== undefined) {
    sets.push('initial_balance_cents = ?');
    values.push(parseSignedCents(raw.initialBalanceCents, 'initialBalanceCents'));
  }
  if (raw.creditLimitCents !== undefined) {
    sets.push('credit_limit_cents = ?');
    values.push(parseNonNegCents(raw.creditLimitCents, 'creditLimitCents'));
  }
  if (raw.billingDay !== undefined) {
    sets.push('billing_day = ?');
    values.push(parseDayOfMonth(raw.billingDay, 'billingDay'));
  }
  if (raw.repaymentDay !== undefined) {
    sets.push('repayment_day = ?');
    values.push(parseDayOfMonth(raw.repaymentDay, 'repaymentDay'));
  }
  if (raw.icon !== undefined) {
    sets.push('icon = ?');
    values.push(parseIcon(raw.icon, existing.icon));
  }
  if (raw.color !== undefined) {
    sets.push('color = ?');
    values.push(parseColor(raw.color, existing.color));
  }
  if (raw.includeInNetWorth !== undefined) {
    sets.push('include_in_net_worth = ?');
    values.push(parseBool(raw.includeInNetWorth, 'includeInNetWorth') ? 1 : 0);
  }
  if (raw.sortOrder !== undefined) {
    if (typeof raw.sortOrder !== 'number' || !Number.isInteger(raw.sortOrder) || raw.sortOrder < -1000 || raw.sortOrder > 10000) {
      throw new HttpError(400, 'sortOrder 必须是整数', 'INVALID_ACCOUNT');
    }
    sets.push('sort_order = ?');
    values.push(raw.sortOrder);
  }
  if (raw.archived !== undefined) {
    sets.push('archived = ?');
    values.push(parseBool(raw.archived, 'archived') ? 1 : 0);
  }

  sets.push('updated_at = ?');
  values.push(nowIso());

  await db
    .prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values, id)
    .run();

  const summary = await getAccountsSummary(db);
  return summary.items.find((a) => a.id === id) ?? null;
}

export async function deleteAccount(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM accounts WHERE id = ?').bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

/** 扫描历史 transactions.payment 与 to_account，自动补建未登记的账户（智能推断类型） */
export async function syncAccountsFromHistory(db: D1Database): Promise<{ created: number; items: AccountDTO[] }> {
  const [existingRes, histRes] = await db.batch<{ name: string; sort_order?: number }>([
    db.prepare('SELECT name, sort_order FROM accounts'),
    db.prepare(
      `SELECT name FROM (
         SELECT TRIM(payment) AS name FROM transactions WHERE TRIM(payment) != ''
         UNION
         SELECT TRIM(to_account) AS name FROM transactions WHERE TRIM(to_account) != ''
       ) WHERE name != '其他'
       ORDER BY name ASC`,
    ),
  ]);

  const existingNames = new Set((existingRes?.results ?? []).map((r) => r.name.trim()));
  let nextSort = (existingRes?.results ?? []).reduce((m, r) => Math.max(m, Number(r.sort_order ?? 0)), 0) + 1;
  const candidates = (histRes?.results ?? [])
    .map((r) => r.name.trim().slice(0, 30))
    .filter((n) => n && !existingNames.has(n));

  let created = 0;
  if (candidates.length) {
    const now = nowIso();
    const stmts = candidates.map((name) => {
      const kind = inferAccountKind(name);
      const visual = defaultAccountVisual(kind);
      const id = `acc_${crypto.randomUUID().slice(0, 12)}`;
      const sort = nextSort++;
      return db
        .prepare(
          `INSERT OR IGNORE INTO accounts (
             id, name, kind, initial_balance_cents, credit_limit_cents, billing_day, repayment_day,
             icon, color, include_in_net_worth, sort_order, archived, created_at, updated_at
           ) VALUES (?1, ?2, ?3, 0, 0, NULL, NULL, ?4, ?5, 1, ?6, 0, ?7, ?7)`,
        )
        .bind(id, name, kind, visual.icon, visual.color, sort, now);
    });
    const results = await db.batch(stmts);
    for (const r of results) {
      if ((r.meta?.changes ?? 0) > 0) created += 1;
    }
  }

  const summary = await getAccountsSummary(db);
  return { created, items: summary.items };
}
