/**
 * recurring_rules 表数据访问层（CRUD + 到期查询与推进持久化）。
 */
import { resolveCategory } from '../../shared/categories';
import type {
  CreateRecurringRuleInput,
  CustomCategory,
  RecurringFrequency,
  RecurringRuleDTO,
  UpdateRecurringRuleInput,
} from '../../shared/types';
import { MAX_AMOUNT_CENTS } from '../ai/normalize';
import { cleanMerchantName } from '../ai/sanitize';
import { HttpError } from '../utils/http';
import { nowIso, shanghaiDay, sqliteToIso } from '../utils/time';

export type RecurringRuleType = 'expense' | 'income' | 'transfer';

export const RECURRING_TYPES: readonly RecurringRuleType[] = ['expense', 'income', 'transfer'];
export const RECURRING_FREQUENCIES: readonly RecurringFrequency[] = ['monthly', 'weekly', 'yearly'];

export interface RecurringRuleRow {
  id: string;
  name: string;
  type: RecurringRuleType;
  amount_cents: number;
  currency: string;
  category: string;
  subcategory: string;
  merchant: string;
  payment: string;
  to_account: string;
  remark: string;
  is_reimbursable: number;
  frequency: RecurringFrequency;
  day_of_month: number;
  day_of_week: number;
  month_of_year: number;
  next_run_date: string;
  remaining_installments: number | null;
  total_installments: number | null;
  active: number;
  last_run_date: string | null;
  created_at: string;
  updated_at: string;
}

export function recurringRowToDTO(r: RecurringRuleRow): RecurringRuleDTO {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    amountCents: Number(r.amount_cents),
    currency: r.currency || 'CNY',
    category: r.category,
    subcategory: r.subcategory ?? '',
    merchant: r.merchant,
    payment: r.payment || '微信支付',
    toAccount: r.to_account ?? '',
    remark: r.remark ?? '',
    isReimbursable: Number(r.is_reimbursable ?? 0) === 1,
    frequency: r.frequency,
    dayOfMonth: Number(r.day_of_month ?? 1),
    dayOfWeek: Number(r.day_of_week ?? 1),
    monthOfYear: Number(r.month_of_year ?? 1),
    nextRunDate: r.next_run_date,
    remainingInstallments:
      r.remaining_installments === null || r.remaining_installments === undefined
        ? null
        : Number(r.remaining_installments),
    totalInstallments:
      r.total_installments === null || r.total_installments === undefined
        ? null
        : Number(r.total_installments),
    active: Number(r.active ?? 1) === 1,
    lastRunDate: r.last_run_date ?? null,
    createdAt: sqliteToIso(r.created_at),
    updatedAt: sqliteToIso(r.updated_at),
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function daysInYearMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function isValidYmd(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number) as [number, number, number];
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  return d <= daysInYearMonth(y, m);
}

/** 推进到下一期执行日期（YYYY-MM-DD）：月度月末自动回落、周度按 1..7、年度含闰年回落 */
export function computeNextRunDate(
  currentRunDate: string,
  frequency: RecurringFrequency,
  dayOfMonth: number,
  dayOfWeek: number,
  monthOfYear: number,
): string {
  const [y, m, d] = currentRunDate.split('-').map(Number) as [number, number, number];
  if (frequency === 'weekly') {
    const targetDow = Math.min(7, Math.max(1, dayOfWeek));
    const curDow = ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1; // 周一=1..周日=7
    const delta = ((targetDow - curDow + 7) % 7) || 7;
    const next = new Date(Date.UTC(y, m - 1, d + delta));
    return `${String(next.getUTCFullYear()).padStart(4, '0')}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`;
  }
  if (frequency === 'yearly') {
    const nextYear = y + 1;
    const targetMonth = Math.min(12, Math.max(1, monthOfYear));
    const maxDay = daysInYearMonth(nextYear, targetMonth);
    const targetDay = Math.min(maxDay, Math.max(1, dayOfMonth));
    return `${String(nextYear).padStart(4, '0')}-${pad2(targetMonth)}-${pad2(targetDay)}`;
  }
  // monthly
  const nextYear = m === 12 ? y + 1 : y;
  const nextMonth = m === 12 ? 1 : m + 1;
  const maxDay = daysInYearMonth(nextYear, nextMonth);
  const targetDay = Math.min(maxDay, Math.max(1, dayOfMonth));
  return `${String(nextYear).padStart(4, '0')}-${pad2(nextMonth)}-${pad2(targetDay)}`;
}

/** 根据今天日期推算新规则的首次执行日期（YYYY-MM-DD） */
export function computeInitialNextRunDate(
  todayYmd: string,
  frequency: RecurringFrequency,
  dayOfMonth: number,
  dayOfWeek: number,
  monthOfYear: number,
): string {
  const [y, m, d] = todayYmd.split('-').map(Number) as [number, number, number];
  if (frequency === 'weekly') {
    const targetDow = Math.min(7, Math.max(1, dayOfWeek));
    const curDow = ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1;
    const delta = (targetDow - curDow + 7) % 7;
    const next = new Date(Date.UTC(y, m - 1, d + delta));
    return `${String(next.getUTCFullYear()).padStart(4, '0')}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`;
  }
  if (frequency === 'yearly') {
    const targetMonth = Math.min(12, Math.max(1, monthOfYear));
    const curMax = daysInYearMonth(y, targetMonth);
    const candidate = `${String(y).padStart(4, '0')}-${pad2(targetMonth)}-${pad2(Math.min(curMax, Math.max(1, dayOfMonth)))}`;
    if (candidate >= todayYmd) return candidate;
    const nextYear = y + 1;
    const nextMax = daysInYearMonth(nextYear, targetMonth);
    return `${String(nextYear).padStart(4, '0')}-${pad2(targetMonth)}-${pad2(Math.min(nextMax, Math.max(1, dayOfMonth)))}`;
  }
  // monthly
  const curMax = daysInYearMonth(y, m);
  const candidate = `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(Math.min(curMax, Math.max(1, dayOfMonth)))}`;
  if (candidate >= todayYmd) return candidate;
  return computeNextRunDate(candidate, 'monthly', dayOfMonth, dayOfWeek, monthOfYear);
}

function invalid(msg: string): never {
  throw new HttpError(400, msg, 'INVALID_RECURRING');
}

function parseIntRange(v: unknown, min: number, max: number, field: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    invalid(`${field} 必须是 ${min}~${max} 之间的整数`);
  }
  return v;
}

function parseOptionalInstallments(v: unknown, min: number, max: number, field: string): number | null {
  if (v === null || v === undefined || v === '') return null;
  return parseIntRange(v, min, max, field);
}

export async function listRecurringRules(db: D1Database): Promise<RecurringRuleDTO[]> {
  const { results } = await db
    .prepare('SELECT * FROM recurring_rules ORDER BY active DESC, next_run_date ASC, created_at DESC')
    .all<RecurringRuleRow>();
  return results.map(recurringRowToDTO);
}

export async function listDueRecurringRules(db: D1Database, todayYmd: string): Promise<RecurringRuleDTO[]> {
  const { results } = await db
    .prepare('SELECT * FROM recurring_rules WHERE active = 1 AND next_run_date <= ? ORDER BY next_run_date ASC, created_at ASC')
    .bind(todayYmd)
    .all<RecurringRuleRow>();
  return results.map(recurringRowToDTO);
}

export async function getRecurringRule(db: D1Database, id: string): Promise<RecurringRuleDTO | null> {
  const row = await db.prepare('SELECT * FROM recurring_rules WHERE id = ?').bind(id).first<RecurringRuleRow>();
  return row ? recurringRowToDTO(row) : null;
}

export async function createRecurringRule(
  db: D1Database,
  raw: CreateRecurringRuleInput & Record<string, unknown>,
  currency: string,
  customCategories: readonly CustomCategory[],
): Promise<RecurringRuleDTO> {
  if (typeof raw.name !== 'string' || !raw.name.trim()) invalid('规则名称必填');
  const name = raw.name.trim().slice(0, 40);
  const type: RecurringRuleType =
    raw.type === undefined
      ? 'expense'
      : RECURRING_TYPES.includes(raw.type as RecurringRuleType)
        ? (raw.type as RecurringRuleType)
        : invalid(`type 只能是 ${RECURRING_TYPES.join('/')}`);
  const amountCents = parseIntRange(raw.amountCents, 1, MAX_AMOUNT_CENTS, 'amountCents');
  if (typeof raw.category !== 'string' || !raw.category.trim()) invalid('category 必填');
  const category = resolveCategory(raw.category.trim(), customCategories).id;
  const subcategory = typeof raw.subcategory === 'string' ? raw.subcategory.trim().slice(0, 30) : '';
  const merchantRaw = typeof raw.merchant === 'string' && raw.merchant.trim() ? raw.merchant : name;
  const merchant = cleanMerchantName(merchantRaw);
  const payment = typeof raw.payment === 'string' && raw.payment.trim() ? raw.payment.trim().slice(0, 30) : '微信支付';
  const toAccount = type === 'transfer' && typeof raw.toAccount === 'string' ? raw.toAccount.trim().slice(0, 30) : '';
  const remark = typeof raw.remark === 'string' ? raw.remark.trim().slice(0, 200) : '';
  const isReimbursable = type === 'expense' && raw.isReimbursable === true;

  const frequency: RecurringFrequency =
    raw.frequency === undefined
      ? 'monthly'
      : RECURRING_FREQUENCIES.includes(raw.frequency as RecurringFrequency)
        ? (raw.frequency as RecurringFrequency)
        : invalid(`frequency 只能是 ${RECURRING_FREQUENCIES.join('/')}`);
  const dayOfMonth = raw.dayOfMonth === undefined ? 1 : parseIntRange(raw.dayOfMonth, 1, 31, 'dayOfMonth');
  const dayOfWeek = raw.dayOfWeek === undefined ? 1 : parseIntRange(raw.dayOfWeek, 1, 7, 'dayOfWeek');
  const monthOfYear = raw.monthOfYear === undefined ? 1 : parseIntRange(raw.monthOfYear, 1, 12, 'monthOfYear');

  let nextRunDate: string;
  if (raw.nextRunDate !== undefined && raw.nextRunDate !== '') {
    if (!isValidYmd(raw.nextRunDate)) invalid('nextRunDate 必须是合法的 YYYY-MM-DD 日期');
    nextRunDate = raw.nextRunDate;
  } else {
    nextRunDate = computeInitialNextRunDate(shanghaiDay(), frequency, dayOfMonth, dayOfWeek, monthOfYear);
  }

  const totalInstallments = parseOptionalInstallments(raw.totalInstallments, 1, 360, 'totalInstallments');
  let remainingInstallments = parseOptionalInstallments(raw.remainingInstallments, 0, 360, 'remainingInstallments');
  if (totalInstallments !== null && remainingInstallments === null) {
    remainingInstallments = totalInstallments;
  }
  if (totalInstallments !== null && remainingInstallments !== null && remainingInstallments > totalInstallments) {
    invalid('remainingInstallments 不能大于 totalInstallments');
  }
  const active = raw.active === undefined ? true : typeof raw.active === 'boolean' ? raw.active : invalid('active 必须是布尔值');

  const id = `rec_${crypto.randomUUID().slice(0, 12)}`;
  const now = nowIso();
  const row = await db
    .prepare(
      `INSERT INTO recurring_rules (
         id, name, type, amount_cents, currency, category, subcategory, merchant, payment, to_account,
         remark, is_reimbursable, frequency, day_of_month, day_of_week, month_of_year, next_run_date,
         remaining_installments, total_installments, active, last_run_date, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, NULL, ?21, ?21)
       RETURNING *`,
    )
    .bind(
      id,
      name,
      type,
      amountCents,
      currency,
      category,
      subcategory,
      merchant,
      payment,
      toAccount,
      remark,
      isReimbursable ? 1 : 0,
      frequency,
      dayOfMonth,
      dayOfWeek,
      monthOfYear,
      nextRunDate,
      remainingInstallments,
      totalInstallments,
      active ? 1 : 0,
      now,
    )
    .first<RecurringRuleRow>();
  if (!row) throw new Error('固定账单规则创建失败');
  return recurringRowToDTO(row);
}

export async function updateRecurringRule(
  db: D1Database,
  id: string,
  raw: UpdateRecurringRuleInput & Record<string, unknown>,
  customCategories: readonly CustomCategory[],
): Promise<RecurringRuleDTO | null> {
  const existing = await db.prepare('SELECT * FROM recurring_rules WHERE id = ?').bind(id).first<RecurringRuleRow>();
  if (!existing) return null;

  const sets: string[] = [];
  const values: unknown[] = [];

  const nextType: RecurringRuleType =
    raw.type !== undefined
      ? RECURRING_TYPES.includes(raw.type as RecurringRuleType)
        ? (raw.type as RecurringRuleType)
        : invalid(`type 只能是 ${RECURRING_TYPES.join('/')}`)
      : existing.type;

  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string' || !raw.name.trim()) invalid('规则名称不能为空');
    sets.push('name = ?');
    values.push(raw.name.trim().slice(0, 40));
  }
  if (raw.type !== undefined) {
    sets.push('type = ?');
    values.push(nextType);
    if (nextType !== 'transfer') {
      sets.push('to_account = ?');
      values.push('');
    }
    if (nextType !== 'expense') {
      sets.push('is_reimbursable = ?');
      values.push(0);
    }
  }
  if (raw.amountCents !== undefined) {
    sets.push('amount_cents = ?');
    values.push(parseIntRange(raw.amountCents, 1, MAX_AMOUNT_CENTS, 'amountCents'));
  }
  if (raw.category !== undefined) {
    if (typeof raw.category !== 'string' || !raw.category.trim()) invalid('category 不能为空');
    sets.push('category = ?');
    values.push(resolveCategory(raw.category.trim(), customCategories).id);
  }
  if (raw.subcategory !== undefined) {
    if (typeof raw.subcategory !== 'string') invalid('subcategory 必须是字符串');
    sets.push('subcategory = ?');
    values.push(raw.subcategory.trim().slice(0, 30));
  }
  if (raw.merchant !== undefined) {
    if (typeof raw.merchant !== 'string' || !raw.merchant.trim()) invalid('merchant 不能为空');
    sets.push('merchant = ?');
    values.push(cleanMerchantName(raw.merchant));
  }
  if (raw.payment !== undefined) {
    if (typeof raw.payment !== 'string') invalid('payment 必须是字符串');
    sets.push('payment = ?');
    values.push(raw.payment.trim().slice(0, 30) || '微信支付');
  }
  if (raw.toAccount !== undefined && nextType === 'transfer') {
    if (typeof raw.toAccount !== 'string') invalid('toAccount 必须是字符串');
    sets.push('to_account = ?');
    values.push(raw.toAccount.trim().slice(0, 30));
  }
  if (raw.remark !== undefined) {
    if (typeof raw.remark !== 'string') invalid('remark 必须是字符串');
    sets.push('remark = ?');
    values.push(raw.remark.trim().slice(0, 200));
  }
  if (raw.isReimbursable !== undefined && nextType === 'expense') {
    if (typeof raw.isReimbursable !== 'boolean') invalid('isReimbursable 必须是布尔值');
    sets.push('is_reimbursable = ?');
    values.push(raw.isReimbursable ? 1 : 0);
  }
  if (raw.frequency !== undefined) {
    if (!RECURRING_FREQUENCIES.includes(raw.frequency as RecurringFrequency)) {
      invalid(`frequency 只能是 ${RECURRING_FREQUENCIES.join('/')}`);
    }
    sets.push('frequency = ?');
    values.push(raw.frequency);
  }
  if (raw.dayOfMonth !== undefined) {
    sets.push('day_of_month = ?');
    values.push(parseIntRange(raw.dayOfMonth, 1, 31, 'dayOfMonth'));
  }
  if (raw.dayOfWeek !== undefined) {
    sets.push('day_of_week = ?');
    values.push(parseIntRange(raw.dayOfWeek, 1, 7, 'dayOfWeek'));
  }
  if (raw.monthOfYear !== undefined) {
    sets.push('month_of_year = ?');
    values.push(parseIntRange(raw.monthOfYear, 1, 12, 'monthOfYear'));
  }
  if (raw.nextRunDate !== undefined) {
    if (!isValidYmd(raw.nextRunDate)) invalid('nextRunDate 必须是合法的 YYYY-MM-DD 日期');
    sets.push('next_run_date = ?');
    values.push(raw.nextRunDate);
  }
  if (raw.totalInstallments !== undefined) {
    sets.push('total_installments = ?');
    values.push(parseOptionalInstallments(raw.totalInstallments, 1, 360, 'totalInstallments'));
  }
  if (raw.remainingInstallments !== undefined) {
    sets.push('remaining_installments = ?');
    values.push(parseOptionalInstallments(raw.remainingInstallments, 0, 360, 'remainingInstallments'));
  }
  if (raw.active !== undefined) {
    if (typeof raw.active !== 'boolean') invalid('active 必须是布尔值');
    sets.push('active = ?');
    values.push(raw.active ? 1 : 0);
  }

  sets.push('updated_at = ?');
  values.push(nowIso());

  const row = await db
    .prepare(`UPDATE recurring_rules SET ${sets.join(', ')} WHERE id = ? RETURNING *`)
    .bind(...values, id)
    .first<RecurringRuleRow>();
  return row ? recurringRowToDTO(row) : null;
}

export async function advanceRecurringRuleState(
  db: D1Database,
  id: string,
  state: {
    nextRunDate: string;
    remainingInstallments: number | null;
    active: boolean;
    lastRunDate: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `UPDATE recurring_rules
       SET next_run_date = ?1, remaining_installments = ?2, active = ?3, last_run_date = ?4, updated_at = ?5
       WHERE id = ?6`,
    )
    .bind(
      state.nextRunDate,
      state.remainingInstallments,
      state.active ? 1 : 0,
      state.lastRunDate,
      nowIso(),
      id,
    )
    .run();
}

export async function deleteRecurringRule(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM recurring_rules WHERE id = ?').bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}
