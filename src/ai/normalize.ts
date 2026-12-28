/**
 * 把 LLM 的原始 JSON 输出校验并规范化为 ParsedTransaction[]。
 * 任何字段非法都会被修正或丢弃，绝不信任模型输出。
 */
import { resolveCategory } from '../../shared/categories';
import type { DebtDirection, TransactionType } from '../../shared/types';
import type { ParseContext, ParsedTransaction } from './interface';
import { cleanMerchantName, normalizeOccurredAt } from './sanitize';

const TYPES: readonly TransactionType[] = ['expense', 'income', 'transfer', 'refund'];
const DEBT_DIRS: readonly DebtDirection[] = ['lend', 'repay', 'borrow', 'return'];
export const MAX_AMOUNT_CENTS = 100_000_000_00; // 1 亿元

function toNumber(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return Number(v.replace(/[¥￥,\s元]/g, ''));
  return Number.NaN;
}

export function clamp01(n: unknown, dflt: number): number {
  const v = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(v)) return dflt;
  return Math.min(1, Math.max(0, v));
}

export function yuanToCents(yuan: number): number {
  return Math.round(Math.abs(yuan) * 100);
}

export function coerceParsedOutput(raw: unknown, ctx: ParseContext): ParsedTransaction[] {
  let list: unknown = raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    list = (raw as Record<string, unknown>).transactions;
  }
  if (!Array.isArray(list)) throw new Error('AI 输出缺少 transactions 数组');
  const out: ParsedTransaction[] = [];
  for (const it of list.slice(0, 20)) {
    if (!it || typeof it !== 'object') continue;
    const o = it as Record<string, unknown>;
    let cents = Number.NaN;
    if (o.amountYuan !== undefined) cents = yuanToCents(toNumber(o.amountYuan));
    else if (o.amountCents !== undefined) cents = Math.round(Math.abs(toNumber(o.amountCents)));
    if (!Number.isFinite(cents) || cents <= 0 || cents > MAX_AMOUNT_CENTS) continue;
    const type = TYPES.includes(o.type as TransactionType) ? (o.type as TransactionType) : 'expense';
    const cat = resolveCategory(typeof o.category === 'string' ? o.category : '', ctx.customCategories);
    const sub = typeof o.subcategory === 'string' ? o.subcategory.trim().slice(0, 30) : '';
    const rawDebtDir = typeof o.debtDirection === 'string' ? o.debtDirection.trim() : '';
    const rawDebtPerson = typeof o.debtPerson === 'string' ? o.debtPerson.trim().slice(0, 24) : '';
    const debtDirection = DEBT_DIRS.includes(rawDebtDir as DebtDirection) ? (rawDebtDir as DebtDirection) : undefined;
    const item: ParsedTransaction = {
      amountCents: cents,
      type,
      category: cat.id,
      subcategory: sub || (cat.subcategories[0] ?? ''),
      merchant: cleanMerchantName(o.merchant),
      payment: typeof o.payment === 'string' && o.payment.trim() ? o.payment.trim().slice(0, 30) : '其他',
      occurredAt: normalizeOccurredAt(o.occurredAt, ctx.capturedAt),
      remark: typeof o.remark === 'string' ? o.remark.trim().slice(0, 200) : '',
      confidence: clamp01(o.confidence, 0.7),
      isAA: o.isAA === true,
      isReimbursable: type === 'expense' && o.isReimbursable === true,
    };
    if (debtDirection && rawDebtPerson) {
      item.debtDirection = debtDirection;
      item.debtPerson = rawDebtPerson;
    }
    out.push(item);
  }
  return out;
}

/** 从模型文本中提取 JSON（容忍 ```json 包裹） */
export function parseJsonLoose(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
    if (fence?.[1]) return JSON.parse(fence[1]);
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
    throw new Error('AI 输出不是合法 JSON');
  }
}
