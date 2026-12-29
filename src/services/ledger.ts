/**
 * 交易输入校验 / 规范化（手动创建、离线同步、PATCH 共用）。
 */
import { resolveCategory } from '../../shared/categories';
import type {
  CreateTransactionInput,
  CustomCategory,
  TransactionSource,
  TransactionType,
  UpdateTransactionInput,
} from '../../shared/types';
import { MAX_AMOUNT_CENTS, clamp01 } from '../ai/normalize';
import { cleanMerchantName, computeDedupKey, normalizeOccurredAt } from '../ai/sanitize';
import type { NewTransaction } from '../db/transactions';
import { HttpError } from '../utils/http';
import { nowIso } from '../utils/time';

export const TX_TYPES: readonly TransactionType[] = ['expense', 'income', 'transfer', 'refund'];
export const TX_SOURCES: readonly TransactionSource[] = [
  'shortcut_ocr',
  'shortcut_applepay',
  'shortcut_voice',
  'manual',
  'offline_sync',
  'csv_import',
  'web_ai',
  'recurring',
];

const UUIDISH_RE = /^[A-Za-z0-9_-]{8,64}$/;
const REIMB_HINT_RE = /可报销|待报销|要报销|走报销|公司垫付|公费|报销/;
const NOT_REIMB_RE = /不可报销|不能报销|不报销|无法报销|自费/;

export function mentionsReimbursable(text: string): boolean {
  return REIMB_HINT_RE.test(text) && !NOT_REIMB_RE.test(text);
}

function str(v: unknown, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new HttpError(400, '字段类型应为字符串', 'INVALID_FIELD');
  return v.trim().slice(0, max);
}

function bool(v: unknown, name: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw new HttpError(400, `${name} 必须是布尔值`, 'INVALID_FIELD');
  return v;
}

function amount(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0 || v > MAX_AMOUNT_CENTS) {
    throw new HttpError(400, 'amountCents 必须是正整数（分）', 'INVALID_AMOUNT');
  }
  return v;
}

function txType(v: unknown): TransactionType | undefined {
  if (v === undefined) return undefined;
  if (!TX_TYPES.includes(v as TransactionType)) throw new HttpError(400, `type 只能是 ${TX_TYPES.join('/')}`, 'INVALID_TYPE');
  return v as TransactionType;
}

function txSource(v: unknown): TransactionSource | undefined {
  if (v === undefined) return undefined;
  if (!TX_SOURCES.includes(v as TransactionSource)) throw new HttpError(400, 'source 非法', 'INVALID_SOURCE');
  return v as TransactionSource;
}

function category(v: unknown, custom: CustomCategory[]): string {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, 'category 必填', 'INVALID_CATEGORY');
  return resolveCategory(v.trim(), custom).id;
}

export async function normalizeCreateInput(
  raw: unknown,
  custom: CustomCategory[],
  defaultSource: TransactionSource,
): Promise<NewTransaction> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, '交易数据必须是对象', 'INVALID_BODY');
  const i = raw as CreateTransactionInput & Record<string, unknown>;
  const id = str(i.id, 64);
  if (id !== undefined && !UUIDISH_RE.test(id)) throw new HttpError(400, 'id 格式非法', 'INVALID_ID');
  if (typeof i.merchant !== 'string' || !i.merchant.trim()) throw new HttpError(400, 'merchant 必填', 'INVALID_MERCHANT');
  const amountCents = amount(i.amountCents);
  const merchant = cleanMerchantName(i.merchant);
  const occurredAt = normalizeOccurredAt(i.occurredAt, nowIso());
  let dedupKey: string | null;
  if (i.dedupKey === null) dedupKey = null;
  else if (typeof i.dedupKey === 'string' && i.dedupKey.trim()) dedupKey = i.dedupKey.trim().slice(0, 80);
  else dedupKey = await computeDedupKey(amountCents, merchant, occurredAt);
  const resolvedType = txType(i.type) ?? 'expense';
  const resolvedRemark = str(i.remark, 200) ?? '';
  const explicitReimb = bool(i.isReimbursable, 'isReimbursable');
  const autoReimb = resolvedType === 'expense' && explicitReimb === undefined
    && mentionsReimbursable(`${merchant} ${resolvedRemark}`);
  return {
    id: id || crypto.randomUUID(),
    amountCents,
    currency: (str(i.currency, 3) || 'CNY').toUpperCase(),
    type: resolvedType,
    category: category(i.category, custom),
    subcategory: str(i.subcategory, 30) ?? '',
    merchant,
    payment: str(i.payment, 30) || '其他',
    toAccount: resolvedType === 'transfer' ? (str(i.toAccount, 30) ?? '') : '',
    occurredAt,
    remark: resolvedRemark,
    source: txSource(i.source) ?? defaultSource,
    confidence: clamp01(i.confidence, 1),
    needsReview: bool(i.needsReview, 'needsReview') ?? false,
    isAA: bool(i.isAA, 'isAA') ?? false,
    aaSettled: bool(i.aaSettled, 'aaSettled') ?? false,
    isReimbursable: resolvedType === 'expense' ? (explicitReimb ?? autoReimb) : false,
    reimburseSettled: bool(i.reimburseSettled, 'reimburseSettled') ?? false,
    dedupKey,
    rawSummary: str(i.rawSummary, 500) ?? '',
  };
}

export function normalizeUpdateInput(raw: Record<string, unknown>, custom: CustomCategory[]): Partial<NewTransaction> {
  const i = raw as UpdateTransactionInput & Record<string, unknown>;
  const out: Partial<NewTransaction> = {};
  if (i.amountCents !== undefined) out.amountCents = amount(i.amountCents);
  if (i.currency !== undefined) out.currency = (str(i.currency, 3) || 'CNY').toUpperCase();
  if (i.type !== undefined) out.type = txType(i.type);
  if (i.category !== undefined) out.category = category(i.category, custom);
  if (i.subcategory !== undefined) out.subcategory = str(i.subcategory, 30) ?? '';
  if (i.merchant !== undefined) {
    if (typeof i.merchant !== 'string' || !i.merchant.trim()) throw new HttpError(400, 'merchant 不能为空', 'INVALID_MERCHANT');
    out.merchant = cleanMerchantName(i.merchant);
  }
  if (i.payment !== undefined) out.payment = str(i.payment, 30) || '其他';
  if (i.toAccount !== undefined) out.toAccount = str(i.toAccount, 30) ?? '';
  if (out.type !== undefined && out.type !== 'transfer') out.toAccount = '';
  if (i.occurredAt !== undefined) {
    if (typeof i.occurredAt !== 'string') throw new HttpError(400, 'occurredAt 必须是字符串', 'INVALID_FIELD');
    out.occurredAt = normalizeOccurredAt(i.occurredAt, nowIso());
  }
  if (i.remark !== undefined) out.remark = str(i.remark, 200) ?? '';
  if (i.source !== undefined) out.source = txSource(i.source);
  if (i.confidence !== undefined) out.confidence = clamp01(i.confidence, 1);
  if (i.needsReview !== undefined) out.needsReview = bool(i.needsReview, 'needsReview');
  if (i.isAA !== undefined) out.isAA = bool(i.isAA, 'isAA');
  if (i.aaSettled !== undefined) out.aaSettled = bool(i.aaSettled, 'aaSettled');
  if (i.isReimbursable !== undefined) out.isReimbursable = bool(i.isReimbursable, 'isReimbursable');
  if (i.reimburseSettled !== undefined) out.reimburseSettled = bool(i.reimburseSettled, 'reimburseSettled');
  if (i.dedupKey !== undefined) out.dedupKey = i.dedupKey === null ? null : (str(i.dedupKey, 80) ?? null);
  if (i.rawSummary !== undefined) out.rawSummary = str(i.rawSummary, 500) ?? '';
  return out;
}
