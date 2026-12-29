/**
 * 全库 JSON 备份导出与幂等合并导入（不覆盖已有冲突记录）。
 * 涵盖业务表：transactions / reimburse_payouts / debt_records / merchant_rules / settings。
 */
import { resolveCategory } from '../../shared/categories';
import type {
  AIProviderId,
  AccountKind,
  BackupAccountEntry,
  BackupImportCounts,
  BackupImportResponse,
  BackupSettingEntry,
  CategoryBudgetDTO,
  DebtDirection,
  DebtRecordDTO,
  FullBackupPayload,
  MerchantRuleDTO,
  RecurringFrequency,
  RecurringRuleDTO,
  ReimbursePayoutDTO,
  ThemeId,
  TransactionDTO,
  TransactionSource,
  TransactionType,
} from '../../shared/types';
import { MAX_AMOUNT_CENTS, clamp01 } from '../ai/normalize';
import { normalizeMerchantKey, parseDateTime } from '../ai/sanitize';
import { TX_SOURCES, TX_TYPES } from '../services/ledger';
import { HttpError } from '../utils/http';
import { nowIso, sqliteToIso } from '../utils/time';
import { ACCOUNT_KINDS, defaultAccountVisual, type AccountRow } from './accounts';
import { budgetRowToDTO, type CategoryBudgetRow } from './budgets';
import { debtRowToDTO, type DebtRecordRow } from './debts';
import {
  RECURRING_FREQUENCIES,
  RECURRING_TYPES,
  isValidYmd,
  recurringRowToDTO,
  type RecurringRuleRow,
  type RecurringRuleType,
} from './recurring';
import { payoutRowToDTO, type ReimbursePayoutRow } from './reimbursements';
import { rowToDTO, type TransactionRow } from './transactions';

interface RuleRow {
  id: number;
  merchant_pattern: string;
  category: string;
  subcategory: string;
  hit_count: number;
  updated_at: string;
}

interface SettingRow {
  key: string;
  value: string;
  updated_at: string;
}

export interface ValidatedBackupData {
  transactions: TransactionDTO[];
  reimbursePayouts: ReimbursePayoutDTO[];
  debtRecords: DebtRecordDTO[];
  merchantRules: Array<Omit<MerchantRuleDTO, 'id'>>;
  settings: Array<{ key: string; value: string; updatedAt: string }>;
  accounts: BackupAccountEntry[];
  categoryBudgets: CategoryBudgetDTO[];
  recurringRules: RecurringRuleDTO[];
}

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_CAT_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const SAFE_SETTING_KEY_RE = /^[a-z0-9_]{1,64}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const VALID_DIRECTIONS: readonly DebtDirection[] = ['lend', 'repay', 'borrow', 'return'];
const VALID_THEMES: readonly ThemeId[] = ['apple', 'fintech', 'cream'];
const VALID_PROVIDERS: readonly AIProviderId[] = ['auto', 'gemini', 'openai', 'fallback'];

const MAX_TRANSACTIONS = 20_000;
const MAX_PAYOUTS = 5_000;
const MAX_DEBTS = 10_000;
const MAX_RULES = 2_000;
const MAX_SETTINGS = 100;
const MAX_ACCOUNTS = 200;
const MAX_BUDGETS = 200;
const MAX_RECURRING = 500;
const BATCH_CHUNK_SIZE = 100;

function invalid(msg: string): never {
  throw new HttpError(400, msg, 'INVALID_BACKUP');
}

function asObject(v: unknown, label: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) invalid(`${label} 必须是对象`);
  return v as Record<string, unknown>;
}

function asArray(v: unknown, label: string, max: number): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) invalid(`${label} 必须是数组`);
  if (v.length > max) invalid(`${label} 超过单次导入上限（${max} 条）`);
  return v;
}

function reqId(v: unknown, label: string): string {
  if (typeof v !== 'string' || !SAFE_ID_RE.test(v.trim())) invalid(`${label} 缺少合法 id`);
  return v.trim();
}

function reqAmount(v: unknown, label: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0 || v > MAX_AMOUNT_CENTS) {
    invalid(`${label} amountCents 非法`);
  }
  return v;
}

function optCurrency(v: unknown, label: string): string {
  if (v === undefined || v === null || v === '') return 'CNY';
  if (typeof v !== 'string') invalid(`${label} currency 非法`);
  const code = v.trim().toUpperCase();
  if (!CURRENCY_RE.test(code)) invalid(`${label} currency 必须是 3 位大写币种`);
  return code;
}

function reqDateTime(v: unknown, label: string, fallbackNow: string): string {
  if (typeof v !== 'string' || !v.trim()) invalid(`${label} 缺少时间字段`);
  const parsed = parseDateTime(v, fallbackNow);
  if (!parsed) invalid(`${label} 时间格式非法`);
  return parsed;
}

function optDateTime(v: unknown, fallbackNow: string): string {
  if (typeof v !== 'string' || !v.trim()) return fallbackNow;
  const iso = sqliteToIso(v.trim());
  return parseDateTime(iso, fallbackNow) ?? fallbackNow;
}

function optStr(v: unknown, max: number, label: string, dflt = ''): string {
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'string') invalid(`${label} 必须是字符串`);
  return v.trim().slice(0, max);
}

function optBool(v: unknown, label: string, dflt = false): boolean {
  if (v === undefined) return dflt;
  if (typeof v !== 'boolean') invalid(`${label} 必须是布尔值`);
  return v;
}

function validateSettingEntry(raw: unknown, idx: number, fallbackNow: string): { key: string; value: string; updatedAt: string } {
  const label = `settings[${idx}]`;
  const o = asObject(raw, label);
  if (typeof o.key !== 'string' || !SAFE_SETTING_KEY_RE.test(o.key.trim())) {
    invalid(`${label} key 非法`);
  }
  const key = o.key.trim();
  if (typeof o.value !== 'string' || o.value.length > 20_000) {
    invalid(`${label} value 非法`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(o.value);
  } catch {
    invalid(`${label} value 不是合法 JSON`);
  }
  if (key === 'theme' && !VALID_THEMES.includes(parsed as ThemeId)) invalid(`${label} theme 非法`);
  if (
    key === 'monthly_budget_cents' &&
    (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 0 || parsed > MAX_AMOUNT_CENTS)
  ) {
    invalid(`${label} monthly_budget_cents 非法`);
  }
  if (key === 'currency' && (typeof parsed !== 'string' || !CURRENCY_RE.test(parsed))) {
    invalid(`${label} currency 非法`);
  }
  if (key === 'ai_provider' && !VALID_PROVIDERS.includes(parsed as AIProviderId)) {
    invalid(`${label} ai_provider 非法`);
  }
  if (key === 'custom_categories' && !Array.isArray(parsed)) {
    invalid(`${label} custom_categories 必须是数组`);
  }
  return {
    key,
    value: o.value,
    updatedAt: optDateTime(o.updatedAt, fallbackNow),
  };
}

/** 校验并规范化导入备份数据（纯函数，便于单测） */
export function validateBackupPayload(raw: unknown, now: string = nowIso()): ValidatedBackupData {
  const root = asObject(raw, '备份文件');
  if (root.format !== 'ai-ledger-backup') invalid('不支持的备份格式（format 必须为 ai-ledger-backup）');
  if (root.version !== 1) invalid('不支持的备份版本（仅支持 version=1）');
  const data = asObject(root.data, 'data');

  const rawTxs = asArray(data.transactions, 'data.transactions', MAX_TRANSACTIONS);
  const rawPayouts = asArray(data.reimbursePayouts, 'data.reimbursePayouts', MAX_PAYOUTS);
  const rawDebts = asArray(data.debtRecords, 'data.debtRecords', MAX_DEBTS);
  const rawRules = asArray(data.merchantRules, 'data.merchantRules', MAX_RULES);
  const rawSettings = asArray(data.settings, 'data.settings', MAX_SETTINGS);
  const rawAccounts = asArray(data.accounts, 'data.accounts', MAX_ACCOUNTS);
  const rawBudgets = asArray(data.categoryBudgets, 'data.categoryBudgets', MAX_BUDGETS);
  const rawRecurring = asArray(data.recurringRules, 'data.recurringRules', MAX_RECURRING);

  const transactions: TransactionDTO[] = rawTxs.map((item, idx) => {
    const label = `transactions[${idx}]`;
    const o = asObject(item, label);
    const id = reqId(o.id, label);
    const amountCents = reqAmount(o.amountCents, label);
    const currency = optCurrency(o.currency, label);
    if (!TX_TYPES.includes(o.type as TransactionType)) invalid(`${label} type 非法`);
    const type = o.type as TransactionType;
    const rawCat = typeof o.category === 'string' ? o.category.trim() : '';
    if (!rawCat) invalid(`${label} 缺少 category`);
    const category = SAFE_CAT_ID_RE.test(rawCat) ? rawCat : resolveCategory(rawCat).id;
    const merchant = optStr(o.merchant, 60, `${label}.merchant`);
    if (!merchant) invalid(`${label} 缺少 merchant`);
    const occurredAt = reqDateTime(o.occurredAt, `${label}.occurredAt`, now);
    const rawSource = o.source === undefined ? 'manual' : o.source;
    if (!TX_SOURCES.includes(rawSource as TransactionSource)) invalid(`${label} source 非法`);
    let dedupKey: string | null = null;
    if (o.dedupKey !== undefined && o.dedupKey !== null) {
      if (typeof o.dedupKey !== 'string') invalid(`${label}.dedupKey 必须是字符串或 null`);
      dedupKey = o.dedupKey.trim().slice(0, 80) || null;
    }
    return {
      id,
      amountCents,
      currency,
      type,
      category,
      subcategory: optStr(o.subcategory, 30, `${label}.subcategory`),
      merchant,
      payment: optStr(o.payment, 30, `${label}.payment`, '其他') || '其他',
      toAccount: type === 'transfer' ? optStr(o.toAccount, 30, `${label}.toAccount`) : '',
      occurredAt,
      remark: optStr(o.remark, 200, `${label}.remark`),
      source: rawSource as TransactionSource,
      confidence: clamp01(o.confidence, 1),
      needsReview: optBool(o.needsReview, `${label}.needsReview`),
      isAA: optBool(o.isAA, `${label}.isAA`),
      aaSettled: optBool(o.aaSettled, `${label}.aaSettled`),
      isReimbursable: type === 'expense' ? optBool(o.isReimbursable, `${label}.isReimbursable`) : false,
      reimburseSettled: optBool(o.reimburseSettled, `${label}.reimburseSettled`),
      dedupKey,
      rawSummary: optStr(o.rawSummary, 500, `${label}.rawSummary`),
      createdAt: optDateTime(o.createdAt, now),
      updatedAt: optDateTime(o.updatedAt, now),
    };
  });

  const reimbursePayouts: ReimbursePayoutDTO[] = rawPayouts.map((item, idx) => {
    const label = `reimbursePayouts[${idx}]`;
    const o = asObject(item, label);
    return {
      id: reqId(o.id, label),
      amountCents: reqAmount(o.amountCents, label),
      currency: optCurrency(o.currency, label),
      receivedAt: reqDateTime(o.receivedAt, `${label}.receivedAt`, now),
      payment: optStr(o.payment, 30, `${label}.payment`),
      remark: optStr(o.remark, 200, `${label}.remark`),
      createdAt: optDateTime(o.createdAt, now),
      updatedAt: optDateTime(o.updatedAt, now),
    };
  });

  const debtRecords: DebtRecordDTO[] = rawDebts.map((item, idx) => {
    const label = `debtRecords[${idx}]`;
    const o = asObject(item, label);
    const person = optStr(o.person, 30, `${label}.person`);
    if (!person) invalid(`${label} 缺少 person`);
    if (!VALID_DIRECTIONS.includes(o.direction as DebtDirection)) invalid(`${label} direction 非法`);
    return {
      id: reqId(o.id, label),
      person,
      direction: o.direction as DebtDirection,
      amountCents: reqAmount(o.amountCents, label),
      currency: optCurrency(o.currency, label),
      occurredAt: reqDateTime(o.occurredAt, `${label}.occurredAt`, now),
      payment: optStr(o.payment, 30, `${label}.payment`),
      remark: optStr(o.remark, 200, `${label}.remark`),
      createdAt: optDateTime(o.createdAt, now),
      updatedAt: optDateTime(o.updatedAt, now),
    };
  });

  const merchantRules: Array<Omit<MerchantRuleDTO, 'id'>> = rawRules.map((item, idx) => {
    const label = `merchantRules[${idx}]`;
    const o = asObject(item, label);
    if (typeof o.merchantPattern !== 'string' || !o.merchantPattern.trim()) {
      invalid(`${label} 缺少 merchantPattern`);
    }
    const merchantPattern = normalizeMerchantKey(o.merchantPattern);
    if (merchantPattern.length < 2) invalid(`${label} merchantPattern 过短`);
    const rawCat = typeof o.category === 'string' ? o.category.trim() : '';
    if (!rawCat) invalid(`${label} 缺少 category`);
    const category = SAFE_CAT_ID_RE.test(rawCat) ? rawCat : resolveCategory(rawCat).id;
    const hitCount =
      o.hitCount === undefined
        ? 1
        : typeof o.hitCount === 'number' && Number.isInteger(o.hitCount) && o.hitCount >= 1 && o.hitCount <= 1_000_000
          ? o.hitCount
          : invalid(`${label} hitCount 非法`);
    return {
      merchantPattern,
      category,
      subcategory: optStr(o.subcategory, 30, `${label}.subcategory`),
      hitCount,
      updatedAt: optDateTime(o.updatedAt, now),
    };
  });

  const settings = rawSettings.map((item, idx) => validateSettingEntry(item, idx, now));

  const accounts: BackupAccountEntry[] = rawAccounts.map((item, idx) => {
    const label = `accounts[${idx}]`;
    const o = asObject(item, label);
    const id = reqId(o.id, label);
    const name = optStr(o.name, 30, `${label}.name`);
    if (!name) invalid(`${label} 缺少 name`);
    const kind: AccountKind =
      o.kind === undefined ? 'debit' : ACCOUNT_KINDS.includes(o.kind as AccountKind) ? (o.kind as AccountKind) : invalid(`${label} kind 非法`);
    const initialBalanceCents =
      o.initialBalanceCents === undefined
        ? 0
        : typeof o.initialBalanceCents === 'number' &&
            Number.isInteger(o.initialBalanceCents) &&
            o.initialBalanceCents >= -MAX_AMOUNT_CENTS &&
            o.initialBalanceCents <= MAX_AMOUNT_CENTS
          ? o.initialBalanceCents
          : invalid(`${label} initialBalanceCents 非法`);
    const creditLimitCents =
      o.creditLimitCents === undefined
        ? 0
        : typeof o.creditLimitCents === 'number' &&
            Number.isInteger(o.creditLimitCents) &&
            o.creditLimitCents >= 0 &&
            o.creditLimitCents <= MAX_AMOUNT_CENTS
          ? o.creditLimitCents
          : invalid(`${label} creditLimitCents 非法`);
    const parseDay = (v: unknown, f: string): number | null => {
      if (v === undefined || v === null) return null;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 31) invalid(`${label}.${f} 非法`);
      return v;
    };
    const visual = defaultAccountVisual(kind);
    const color =
      typeof o.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(o.color.trim()) ? o.color.trim() : visual.color;
    const sortOrder =
      o.sortOrder === undefined
        ? idx
        : typeof o.sortOrder === 'number' && Number.isInteger(o.sortOrder) && o.sortOrder >= -1000 && o.sortOrder <= 10000
          ? o.sortOrder
          : invalid(`${label} sortOrder 非法`);
    return {
      id,
      name,
      kind,
      initialBalanceCents,
      creditLimitCents,
      billingDay: parseDay(o.billingDay, 'billingDay'),
      repaymentDay: parseDay(o.repaymentDay, 'repaymentDay'),
      icon: optStr(o.icon, 8, `${label}.icon`, visual.icon) || visual.icon,
      color,
      includeInNetWorth: optBool(o.includeInNetWorth, `${label}.includeInNetWorth`, true),
      sortOrder,
      archived: optBool(o.archived, `${label}.archived`, false),
      createdAt: optDateTime(o.createdAt, now),
      updatedAt: optDateTime(o.updatedAt, now),
    };
  });

  const categoryBudgets: CategoryBudgetDTO[] = rawBudgets.map((item, idx) => {
    const label = `categoryBudgets[${idx}]`;
    const o = asObject(item, label);
    const categoryId = typeof o.categoryId === 'string' ? o.categoryId.trim() : '';
    if (!categoryId || !SAFE_CAT_ID_RE.test(categoryId)) invalid(`${label} categoryId 非法`);
    if (
      typeof o.monthlyBudgetCents !== 'number' ||
      !Number.isInteger(o.monthlyBudgetCents) ||
      o.monthlyBudgetCents < 0 ||
      o.monthlyBudgetCents > MAX_AMOUNT_CENTS
    ) {
      invalid(`${label} monthlyBudgetCents 非法`);
    }
    return {
      categoryId,
      monthlyBudgetCents: o.monthlyBudgetCents,
      updatedAt: optDateTime(o.updatedAt, now),
    };
  });

  const recurringRules: RecurringRuleDTO[] = rawRecurring.map((item, idx) => {
    const label = `recurringRules[${idx}]`;
    const o = asObject(item, label);
    const id = reqId(o.id, label);
    const name = optStr(o.name, 40, `${label}.name`);
    if (!name) invalid(`${label} 缺少 name`);
    const type: RecurringRuleType =
      o.type === undefined
        ? 'expense'
        : RECURRING_TYPES.includes(o.type as RecurringRuleType)
          ? (o.type as RecurringRuleType)
          : invalid(`${label} type 非法`);
    const amountCents = reqAmount(o.amountCents, label);
    const currency = optCurrency(o.currency, label);
    const rawCat = typeof o.category === 'string' ? o.category.trim() : '';
    if (!rawCat) invalid(`${label} 缺少 category`);
    const category = SAFE_CAT_ID_RE.test(rawCat) ? rawCat : resolveCategory(rawCat).id;
    const merchant = optStr(o.merchant, 60, `${label}.merchant`, name) || name;
    const frequency: RecurringFrequency =
      o.frequency === undefined
        ? 'monthly'
        : RECURRING_FREQUENCIES.includes(o.frequency as RecurringFrequency)
          ? (o.frequency as RecurringFrequency)
          : invalid(`${label} frequency 非法`);
    const parseIntOpt = (v: unknown, min: number, max: number, dflt: number, field: string) => {
      if (v === undefined) return dflt;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) invalid(`${label}.${field} 非法`);
      return v;
    };
    const parseNullableInt = (v: unknown, min: number, max: number, field: string): number | null => {
      if (v === undefined || v === null) return null;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) invalid(`${label}.${field} 非法`);
      return v;
    };
    if (!isValidYmd(o.nextRunDate)) invalid(`${label}.nextRunDate 必须是 YYYY-MM-DD`);
    const lastRunDate =
      o.lastRunDate === undefined || o.lastRunDate === null
        ? null
        : isValidYmd(o.lastRunDate)
          ? o.lastRunDate
          : invalid(`${label}.lastRunDate 非法`);
    return {
      id,
      name,
      type,
      amountCents,
      currency,
      category,
      subcategory: optStr(o.subcategory, 30, `${label}.subcategory`),
      merchant,
      payment: optStr(o.payment, 30, `${label}.payment`, '微信支付') || '微信支付',
      toAccount: type === 'transfer' ? optStr(o.toAccount, 30, `${label}.toAccount`) : '',
      remark: optStr(o.remark, 200, `${label}.remark`),
      isReimbursable: type === 'expense' ? optBool(o.isReimbursable, `${label}.isReimbursable`, false) : false,
      frequency,
      dayOfMonth: parseIntOpt(o.dayOfMonth, 1, 31, 1, 'dayOfMonth'),
      dayOfWeek: parseIntOpt(o.dayOfWeek, 1, 7, 1, 'dayOfWeek'),
      monthOfYear: parseIntOpt(o.monthOfYear, 1, 12, 1, 'monthOfYear'),
      nextRunDate: o.nextRunDate,
      remainingInstallments: parseNullableInt(o.remainingInstallments, 0, 360, 'remainingInstallments'),
      totalInstallments: parseNullableInt(o.totalInstallments, 1, 360, 'totalInstallments'),
      active: optBool(o.active, `${label}.active`, true),
      lastRunDate,
      createdAt: optDateTime(o.createdAt, now),
      updatedAt: optDateTime(o.updatedAt, now),
    };
  });

  return { transactions, reimbursePayouts, debtRecords, merchantRules, settings, accounts, categoryBudgets, recurringRules };
}

/** 导出全库业务表为结构化 JSON */
export async function exportFullBackup(db: D1Database): Promise<FullBackupPayload> {
  const [txRes, payRes, debtRes, ruleRes, setRes] = await db.batch<
    TransactionRow | ReimbursePayoutRow | DebtRecordRow | RuleRow | SettingRow
  >([
    db.prepare('SELECT * FROM transactions ORDER BY occurred_at ASC, created_at ASC'),
    db.prepare('SELECT * FROM reimburse_payouts ORDER BY received_at ASC, created_at ASC'),
    db.prepare('SELECT * FROM debt_records ORDER BY occurred_at ASC, created_at ASC'),
    db.prepare('SELECT * FROM merchant_rules ORDER BY id ASC'),
    db.prepare('SELECT key, value, updated_at FROM settings ORDER BY key ASC'),
  ]);

  const transactions = ((txRes?.results ?? []) as TransactionRow[]).map(rowToDTO);
  const reimbursePayouts = ((payRes?.results ?? []) as ReimbursePayoutRow[]).map(payoutRowToDTO);
  const debtRecords = ((debtRes?.results ?? []) as DebtRecordRow[]).map(debtRowToDTO);
  const merchantRules: MerchantRuleDTO[] = ((ruleRes?.results ?? []) as RuleRow[]).map((r) => ({
    id: Number(r.id),
    merchantPattern: r.merchant_pattern,
    category: r.category,
    subcategory: r.subcategory,
    hitCount: Number(r.hit_count),
    updatedAt: sqliteToIso(r.updated_at),
  }));
  const settings: BackupSettingEntry[] = ((setRes?.results ?? []) as SettingRow[]).map((r) => ({
    key: r.key,
    value: r.value,
    updatedAt: sqliteToIso(r.updated_at),
  }));

  let accounts: BackupAccountEntry[] = [];
  let categoryBudgets: CategoryBudgetDTO[] = [];
  try {
    const [accRes, budRes] = await db.batch<AccountRow | CategoryBudgetRow>([
      db.prepare('SELECT * FROM accounts ORDER BY sort_order ASC, created_at ASC'),
      db.prepare('SELECT category_id, monthly_budget_cents, updated_at FROM category_budgets ORDER BY category_id ASC'),
    ]);
    accounts = ((accRes?.results ?? []) as AccountRow[]).map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      initialBalanceCents: Number(r.initial_balance_cents ?? 0),
      creditLimitCents: Number(r.credit_limit_cents ?? 0),
      billingDay: r.billing_day === null || r.billing_day === undefined ? null : Number(r.billing_day),
      repaymentDay: r.repayment_day === null || r.repayment_day === undefined ? null : Number(r.repayment_day),
      icon: r.icon,
      color: r.color,
      includeInNetWorth: Number(r.include_in_net_worth ?? 1) === 1,
      sortOrder: Number(r.sort_order ?? 0),
      archived: Number(r.archived ?? 0) === 1,
      createdAt: sqliteToIso(r.created_at),
      updatedAt: sqliteToIso(r.updated_at),
    }));
    categoryBudgets = ((budRes?.results ?? []) as CategoryBudgetRow[]).map(budgetRowToDTO);
  } catch {
    /* 兼容尚未执行 0007 迁移的旧库或旧测试夹具 */
  }

  let recurringRules: RecurringRuleDTO[] = [];
  try {
    const recRes = await db
      .prepare('SELECT * FROM recurring_rules ORDER BY active DESC, next_run_date ASC, created_at ASC')
      .all<RecurringRuleRow>();
    recurringRules = (recRes?.results ?? []).map(recurringRowToDTO);
  } catch {
    /* 兼容尚未执行 0008 迁移的旧库或旧测试夹具 */
  }

  return {
    format: 'ai-ledger-backup',
    version: 1,
    exportedAt: nowIso(),
    data: {
      transactions,
      reimbursePayouts,
      debtRecords,
      merchantRules,
      settings,
      ...(accounts.length ? { accounts } : {}),
      ...(categoryBudgets.length ? { categoryBudgets } : {}),
      ...(recurringRules.length ? { recurringRules } : {}),
    },
  };
}

async function runChunkedInsertOrIgnore(
  db: D1Database,
  stmts: D1PreparedStatement[],
): Promise<{ imported: number; skipped: number }> {
  let imported = 0;
  let skipped = 0;
  for (let i = 0; i < stmts.length; i += BATCH_CHUNK_SIZE) {
    const chunk = stmts.slice(i, i + BATCH_CHUNK_SIZE);
    const results = await db.batch(chunk);
    for (const r of results) {
      if ((r.meta?.changes ?? 0) > 0) imported += 1;
      else skipped += 1;
    }
  }
  return { imported, skipped };
}

/** 校验并幂等合并导入备份（INSERT OR IGNORE，不覆写已有冲突记录） */
export async function importFullBackup(db: D1Database, raw: unknown): Promise<BackupImportResponse> {
  const valid = validateBackupPayload(raw);

  const txStmts = valid.transactions.map((t) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO transactions (
           id, amount_cents, currency, type, category, subcategory, merchant, payment, occurred_at,
           remark, source, confidence, needs_review, is_aa, aa_settled, is_reimbursable, reimburse_settled,
           dedup_key, raw_summary, created_at, updated_at, to_account
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)`,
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
        t.createdAt,
        t.updatedAt,
        t.toAccount ?? '',
      ),
  );

  const payoutStmts = valid.reimbursePayouts.map((p) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO reimburse_payouts (
           id, amount_cents, currency, received_at, payment, remark, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      )
      .bind(p.id, p.amountCents, p.currency, p.receivedAt, p.payment, p.remark, p.createdAt, p.updatedAt),
  );

  const debtStmts = valid.debtRecords.map((d) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO debt_records (
           id, person, direction, amount_cents, currency, occurred_at, payment, remark, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      )
      .bind(d.id, d.person, d.direction, d.amountCents, d.currency, d.occurredAt, d.payment, d.remark, d.createdAt, d.updatedAt),
  );

  const ruleStmts = valid.merchantRules.map((r) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO merchant_rules (
           merchant_pattern, category, subcategory, hit_count, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5)`,
      )
      .bind(r.merchantPattern, r.category, r.subcategory, r.hitCount, r.updatedAt),
  );

  const settingStmts = valid.settings.map((s) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)`,
      )
      .bind(s.key, s.value, s.updatedAt),
  );

  const accountStmts = valid.accounts.map((a) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO accounts (
           id, name, kind, initial_balance_cents, credit_limit_cents, billing_day, repayment_day,
           icon, color, include_in_net_worth, sort_order, archived, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
      )
      .bind(
        a.id,
        a.name,
        a.kind,
        a.initialBalanceCents,
        a.creditLimitCents,
        a.billingDay,
        a.repaymentDay,
        a.icon,
        a.color,
        a.includeInNetWorth ? 1 : 0,
        a.sortOrder,
        a.archived ? 1 : 0,
        a.createdAt,
        a.updatedAt,
      ),
  );

  const budgetStmts = valid.categoryBudgets.map((b) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO category_budgets (category_id, monthly_budget_cents, updated_at) VALUES (?1, ?2, ?3)`,
      )
      .bind(b.categoryId, b.monthlyBudgetCents, b.updatedAt),
  );

  const recurringStmts = valid.recurringRules.map((r) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO recurring_rules (
           id, name, type, amount_cents, currency, category, subcategory, merchant, payment, to_account,
           remark, is_reimbursable, frequency, day_of_month, day_of_week, month_of_year, next_run_date,
           remaining_installments, total_installments, active, last_run_date, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)`,
      )
      .bind(
        r.id,
        r.name,
        r.type,
        r.amountCents,
        r.currency,
        r.category,
        r.subcategory,
        r.merchant,
        r.payment,
        r.toAccount ?? '',
        r.remark,
        r.isReimbursable ? 1 : 0,
        r.frequency,
        r.dayOfMonth,
        r.dayOfWeek,
        r.monthOfYear,
        r.nextRunDate,
        r.remainingInstallments,
        r.totalInstallments,
        r.active ? 1 : 0,
        r.lastRunDate,
        r.createdAt,
        r.updatedAt,
      ),
  );

  const txRes = await runChunkedInsertOrIgnore(db, txStmts);
  const payRes = await runChunkedInsertOrIgnore(db, payoutStmts);
  const debtRes = await runChunkedInsertOrIgnore(db, debtStmts);
  const ruleRes = await runChunkedInsertOrIgnore(db, ruleStmts);
  const setRes = await runChunkedInsertOrIgnore(db, settingStmts);
  const accRes = accountStmts.length ? await runChunkedInsertOrIgnore(db, accountStmts) : null;
  const budRes = budgetStmts.length ? await runChunkedInsertOrIgnore(db, budgetStmts) : null;
  const recRes = recurringStmts.length ? await runChunkedInsertOrIgnore(db, recurringStmts) : null;

  const imported: BackupImportCounts = {
    transactions: txRes.imported,
    reimbursePayouts: payRes.imported,
    debtRecords: debtRes.imported,
    merchantRules: ruleRes.imported,
    settings: setRes.imported,
    ...(accRes ? { accounts: accRes.imported } : {}),
    ...(budRes ? { categoryBudgets: budRes.imported } : {}),
    ...(recRes ? { recurringRules: recRes.imported } : {}),
  };
  const skipped: BackupImportCounts = {
    transactions: txRes.skipped,
    reimbursePayouts: payRes.skipped,
    debtRecords: debtRes.skipped,
    merchantRules: ruleRes.skipped,
    settings: setRes.skipped,
    ...(accRes ? { accounts: accRes.skipped } : {}),
    ...(budRes ? { categoryBudgets: budRes.skipped } : {}),
    ...(recRes ? { recurringRules: recRes.skipped } : {}),
  };

  return { ok: true, imported, skipped };
}
