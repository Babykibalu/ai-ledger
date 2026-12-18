const STORAGE_KEY = 'ai_ledger_bank_cards';

export const BASE_PAYMENTS = ['微信支付', '支付宝', 'Apple Pay', '银行卡', '现金'] as const;
const NON_BANK_PAYMENTS = new Set(['微信支付', '支付宝', 'Apple Pay', '现金']);

export const DEFAULT_BANK_CARDS: readonly string[] = [
  '招商银行',
  '工商银行',
  '建设银行',
  '农业银行',
  '中国银行',
  '交通银行',
  '招行信用卡',
  '工行信用卡',
];

export function loadBankCards(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [...DEFAULT_BANK_CARDS];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const cleaned = parsed.map(x => String(x).trim()).filter(Boolean);
      if (cleaned.length > 0) return Array.from(new Set(cleaned));
    }
  } catch { /* ignore */ }
  return [...DEFAULT_BANK_CARDS];
}

export function saveBankCards(cards: readonly string[]): string[] {
  const unique = Array.from(new Set(cards.map(c => c.trim()).filter(Boolean)));
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(unique)); } catch { /* ignore */ }
  return unique;
}

export function addBankCard(name: string): string[] {
  const trimmed = name.trim();
  const current = loadBankCards();
  if (!trimmed) return current;
  return saveBankCards([trimmed, ...current]);
}

export function removeBankCard(name: string): string[] {
  return saveBankCards(loadBankCards().filter(c => c !== name));
}

export function resetBankCards(): string[] {
  return saveBankCards(DEFAULT_BANK_CARDS);
}

export function isBankPayment(payment: string): boolean {
  const p = payment.trim();
  return p === '银行卡' || (p.length > 0 && !NON_BANK_PAYMENTS.has(p));
}
