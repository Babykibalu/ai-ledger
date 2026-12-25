import type { TransactionDTO, TransactionType } from '@shared/types';

const LAST_PAYMENT_KEY = 'ai_ledger_last_payment';
const CAT_PAYMENTS_KEY = 'ai_ledger_cat_payments';
const TEMPLATES_KEY = 'ai_ledger_quick_templates';
const EXCLUDE_REIMB_KEY = 'ai_ledger_exclude_reimb';

export interface QuickTemplate {
  key: string;
  type: TransactionType;
  category: string;
  subcategory: string;
  payment: string;
  isReimbursable: boolean;
  count: number;
  lastUsedAt: number;
}

export function loadExcludeReimbursable(): boolean {
  try {
    return localStorage.getItem(EXCLUDE_REIMB_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveExcludeReimbursable(value: boolean): void {
  try {
    localStorage.setItem(EXCLUDE_REIMB_KEY, value ? '1' : '0');
  } catch {}
}

export function loadLastPayment(): string {
  try {
    const saved = localStorage.getItem(LAST_PAYMENT_KEY)?.trim();
    return saved || '微信支付';
  } catch {
    return '微信支付';
  }
}

export function getPreferredPaymentForCategory(category: string): string | null {
  try {
    const raw = localStorage.getItem(CAT_PAYMENTS_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, string>;
    const val = map?.[category]?.trim();
    return val || null;
  } catch {
    return null;
  }
}

export function saveLastPayment(payment: string, category?: string): void {
  const clean = payment.trim();
  if (!clean || clean === '其他') return;
  try {
    localStorage.setItem(LAST_PAYMENT_KEY, clean);
    if (category) {
      const raw = localStorage.getItem(CAT_PAYMENTS_KEY);
      const map = (raw ? JSON.parse(raw) : {}) as Record<string, string>;
      map[category] = clean;
      localStorage.setItem(CAT_PAYMENTS_KEY, JSON.stringify(map));
    }
  } catch {}
}

function templateKey(t: Pick<QuickTemplate, 'type' | 'category' | 'subcategory' | 'payment' | 'isReimbursable'>): string {
  return [t.type, t.category, t.subcategory, t.payment, t.isReimbursable ? '1' : '0'].join('|');
}

function sortAndTrim(list: QuickTemplate[]): QuickTemplate[] {
  return [...list]
    .sort((a, b) => b.count - a.count || b.lastUsedAt - a.lastUsedAt)
    .slice(0, 8);
}

export function loadQuickTemplates(): QuickTemplate[] {
  try {
    const raw = localStorage.getItem(TEMPLATES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return sortAndTrim(
      parsed.filter((item): item is QuickTemplate =>
        Boolean(item && typeof item === 'object' && typeof item.category === 'string' && typeof item.payment === 'string'),
      ),
    );
  } catch {
    return [];
  }
}

export function recordQuickTemplate(input: {
  type: TransactionType;
  category: string;
  subcategory: string;
  payment: string;
  isReimbursable: boolean;
}): QuickTemplate[] {
  if (input.type !== 'expense') return loadQuickTemplates();
  const payment = input.payment.trim() || '微信支付';
  const subcategory = input.subcategory.trim();
  const key = templateKey({
    type: input.type,
    category: input.category,
    subcategory,
    payment,
    isReimbursable: input.isReimbursable,
  });
  const list = loadQuickTemplates();
  const now = Date.now();
  const existing = list.find(item => item.key === key);
  if (existing) {
    existing.count += 1;
    existing.lastUsedAt = now;
  } else {
    list.push({
      key,
      type: input.type,
      category: input.category,
      subcategory,
      payment,
      isReimbursable: input.isReimbursable,
      count: 1,
      lastUsedAt: now,
    });
  }
  const next = sortAndTrim(list);
  try {
    localStorage.setItem(TEMPLATES_KEY, JSON.stringify(next));
  } catch {}
  return next;
}

/** 首次进入或本地无模板时，从近期真实账单自动提炼高频快捷模板与默认支付方式 */
export function seedQuickTemplatesFromTransactions(txs: readonly TransactionDTO[]): void {
  if (!txs.length) return;
  const expenses = txs.filter(t => t.type === 'expense' && t.payment && t.payment !== '其他');
  if (!expenses.length) return;

  try {
    if (!localStorage.getItem(LAST_PAYMENT_KEY) && expenses[0]?.payment) {
      localStorage.setItem(LAST_PAYMENT_KEY, expenses[0].payment);
    }
    if (!localStorage.getItem(CAT_PAYMENTS_KEY)) {
      const catMap: Record<string, string> = {};
      for (const tx of expenses) {
        if (!catMap[tx.category]) catMap[tx.category] = tx.payment;
      }
      localStorage.setItem(CAT_PAYMENTS_KEY, JSON.stringify(catMap));
    }
    if (loadQuickTemplates().length > 0) return;

    const buckets = new Map<string, QuickTemplate>();
    for (const tx of expenses.slice(0, 60)) {
      const key = templateKey({
        type: 'expense',
        category: tx.category,
        subcategory: tx.subcategory || '',
        payment: tx.payment,
        isReimbursable: tx.isReimbursable,
      });
      const ts = Date.parse(tx.occurredAt) || Date.now();
      const prev = buckets.get(key);
      if (prev) {
        prev.count += 1;
        prev.lastUsedAt = Math.max(prev.lastUsedAt, ts);
      } else {
        buckets.set(key, {
          key,
          type: 'expense',
          category: tx.category,
          subcategory: tx.subcategory || '',
          payment: tx.payment,
          isReimbursable: tx.isReimbursable,
          count: 1,
          lastUsedAt: ts,
        });
      }
    }
    const seeded = sortAndTrim([...buckets.values()]);
    if (seeded.length) localStorage.setItem(TEMPLATES_KEY, JSON.stringify(seeded));
  } catch {}
}
