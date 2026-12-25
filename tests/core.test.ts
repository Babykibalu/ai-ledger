import { describe, expect, it } from 'vitest';
import { FallbackProvider } from '../src/ai/providers/fallback';
import type { ParseContext } from '../src/ai/interface';
import {
  cleanMerchantName,
  computeDedupKey,
  normalizeOccurredAt,
  sanitizeText,
} from '../src/ai/sanitize';
import {
  signSessionToken,
  timingSafeEqual,
  verifySessionToken,
} from '../src/middleware/auth';
import { detectSubscriptions } from '../src/services/subscriptions';
import { finalizeItems } from '../src/ai/router';
import { formatReimbursePoolText } from '../src/ai/prompts';
import { mentionsReimbursable } from '../src/services/ledger';
import { isReimbursePayoutItem } from '../src/routes/ingest';
import { aggregateDebtPeople } from '../src/db/debts';
import app from '../src/index';
import type { Env } from '../src/env';
import type { StatsResponse } from '../shared/types';

const BASE_CTX: Omit<ParseContext, 'text' | 'source'> = {
  capturedAt: '2026-12-17T16:30:00+08:00',
  timezone: 'Asia/Shanghai',
  rules: [],
  customCategories: [],
};

describe('sanitize & dedup', () => {
  it('redacts sensitive lines (order id, balance, card numbers) while preserving payment info', () => {
    const raw = [
      '微信支付',
      '瑞幸咖啡（人民广场店）',
      '实付金额 ￥19.90',
      '可用余额 8842.15',
      '银行卡 6222021234567890123 尾号 4821',
      '交易单号 4200002145202612179988776655',
      '付款方式 余额宝',
    ].join('\n');

    const cleaned = sanitizeText(raw);
    expect(cleaned).toContain('瑞幸咖啡');
    expect(cleaned).toContain('19.90');
    expect(cleaned).toContain('余额宝');
    expect(cleaned).not.toContain('8842.15');
    expect(cleaned).not.toContain('6222021234567890123');
    expect(cleaned).not.toContain('4821');
    expect(cleaned).not.toContain('4200002145202612179988776655');
  });

  it('produces identical dedup_key for normalized merchant within the same minute', async () => {
    expect(cleanMerchantName('收款方：瑞幸咖啡（徐家汇店）')).toBe('瑞幸咖啡');
    const k1 = await computeDedupKey(1990, '瑞幸咖啡（徐家汇店）', '2026-12-17T16:30:12+08:00');
    const k2 = await computeDedupKey(1990, '瑞幸咖啡', '2026-12-17T16:30:58+08:00');
    const k3 = await computeDedupKey(1990, '瑞幸咖啡', '2026-12-17T16:31:01+08:00');
    expect(k1).toHaveLength(40);
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(await computeDedupKey(1990, '瑞幸咖啡', '2026-12-17T08:30:59Z')).toBe(k1);
    expect(await computeDedupKey(1991, '瑞幸咖啡', BASE_CTX.capturedAt)).not.toBe(k1);
    expect(normalizeOccurredAt('2026-12-17 09:05:00', BASE_CTX.capturedAt)).toBe(
      '2026-12-17T09:05:00+08:00',
    );
  });
});

describe('FallbackProvider offline parsing', () => {
  const provider = new FallbackProvider();

  it('extracts actual paid amount from WeChat OCR with discount', async () => {
    const text = sanitizeText(
      ['微信支付', '收款方 瑞幸咖啡', '商品原价 ￥32.00', '优惠 -￥12.10', '实付 ￥19.90'].join('\n'),
    );
    const items = await provider.parseTransactions({
      ...BASE_CTX,
      source: 'shortcut_ocr',
      text,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.amountCents).toBe(1990);
    expect(items[0]!.type).toBe('expense');
    expect(items[0]!.category).toBe('food');
    expect(items[0]!.payment).toContain('微信');
    expect(finalizeItems(items, { ...BASE_CTX, source: 'shortcut_ocr', text }, true)[0].needsReview).toBe(true);
  });

  it('recognizes refund and internal transfer correctly', async () => {
    const refundItems = await provider.parseTransactions({
      ...BASE_CTX,
      source: 'shortcut_ocr',
      text: '支付宝\n淘宝退款成功\n退款金额 ￥89.00',
    });
    expect(refundItems[0]!.type).toBe('refund');
    expect(refundItems[0]!.amountCents).toBe(8900);

    const transferItems = await provider.parseTransactions({
      ...BASE_CTX,
      source: 'shortcut_ocr',
      text: '招商银行信用卡还款\n金额 ￥3500.00',
    });
    expect(transferItems[0]!.type).toBe('transfer');
    expect(transferItems[0]!.amountCents).toBe(350000);
  });

  it('splits multi-item voice text and flags AA split', async () => {
    const items = await provider.parseTransactions({
      ...BASE_CTX,
      source: 'shortcut_voice',
      text: '买猫粮120，打车28，晚饭AA 80',
    });
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(items.map((x) => x.amountCents)).toEqual([12000, 2800, 8000]);
    expect(items[0]!.category).toBe('pet');
    expect(items[1]!.category).toBe('transport');
    expect(items[2]!.isAA).toBe(true);
  });

  it('applies private merchant_rules memory', async () => {
    const items = await provider.parseTransactions({
      ...BASE_CTX,
      source: 'shortcut_ocr',
      text: '微信支付\n付款给 楼下老王\n￥35.00',
      rules: [
        {
          id: 1,
          merchantPattern: '楼下老王',
          category: 'food',
          subcategory: '水果',
          hitCount: 3,
          updatedAt: '2026-12-10T10:00:00+08:00',
        },
      ],
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.category).toBe('food');
    expect(items[0]!.subcategory).toBe('水果');
  });
});

describe('detectSubscriptions', () => {
  it('detects monthly recurring subscriptions and ignores non-recurring charges', () => {
    const now = new Date('2026-12-17T12:00:00+08:00');
    const alerts = detectSubscriptions(
      [
        { merchant: 'Apple iCloud+', amountCents: 2100, occurredAt: '2026-10-14T09:00:00+08:00', type: 'expense' },
        { merchant: 'Apple iCloud+', amountCents: 2100, occurredAt: '2026-11-14T09:00:00+08:00', type: 'expense' },
        { merchant: 'Apple iCloud+', amountCents: 2100, occurredAt: '2026-12-14T09:00:00+08:00', type: 'expense' },
        { merchant: '瑞幸咖啡', amountCents: 1990, occurredAt: '2026-12-16T09:00:00+08:00', type: 'expense' },
      ],
      now,
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.merchant).toBe('Apple iCloud+');
    expect(alerts[0]!.periodDays).toBe(30);
    expect(alerts[0]!.amountCents).toBe(2100);
    expect(alerts[0]!.daysUntilNext).toBeGreaterThan(20);
  });
});

describe('auth HMAC session tokens & timingSafeEqual', () => {
  it('signs, verifies, rejects expired or tampered tokens', async () => {
    expect(timingSafeEqual('secret-abc', 'secret-abc')).toBe(true);
    expect(timingSafeEqual('secret-abc', 'secret-abd')).toBe(false);
    expect(timingSafeEqual('short', 'longer')).toBe(false);

    const secret = 'test-secret-key';
    const now = 1_700_000_000_000;
    const token = await signSessionToken(secret, now, 60_000);

    expect(await verifySessionToken(secret, token, now + 10_000)).toBe(true);
    expect(await verifySessionToken(secret, token, now + 70_000)).toBe(false);
    expect(await verifySessionToken(secret, token, now + 60_000)).toBe(false);
    expect(await verifySessionToken('wrong-secret', token, now + 10_000)).toBe(false);
    expect(await verifySessionToken(secret, `${token}x`, now + 10_000)).toBe(false);
  });
});

it('脱敏跨行交易单号和括号中的银行卡尾号', () => {
  expect(sanitizeText('交易单号\nWX1234567890\n银行卡（8899）\n实付 ¥15.20')).toBe('银行卡（****）\n实付 ¥15.20');
});

it('中文金额和尾句 AA 只作用于对应交易', async () => {
  const items = await new FallbackProvider().parseTransactions({
    ...BASE_CTX, source: 'shortcut_voice', text: '早餐3块5，打车二十八元，大家AA',
  });
  expect(items.map(t => [t.amountCents, t.isAA])).toEqual([[350, false], [2800, true]]);
});

it('正确区分可报销支出与报销到账收入', async () => {
  const provider = new FallbackProvider();
  const expenseItems = await provider.parseTransactions({
    ...BASE_CTX, source: 'shortcut_voice', text: '打车去机场 68 可报销',
  });
  expect(expenseItems).toHaveLength(1);
  expect(expenseItems[0]!.type).toBe('expense');
  expect(expenseItems[0]!.amountCents).toBe(6800);
  expect(expenseItems[0]!.isReimbursable).toBe(true);

  const trailItems = await provider.parseTransactions({
    ...BASE_CTX, source: 'shortcut_voice', text: '打车 45，可报销',
  });
  expect(trailItems[0]!.type).toBe('expense');
  expect(trailItems[0]!.isReimbursable).toBe(true);

  const incomeItems = await provider.parseTransactions({
    ...BASE_CTX, source: 'shortcut_voice', text: '收到报销款 500',
  });
  expect(incomeItems[0]!.type).toBe('income');
  expect(incomeItems[0]!.isReimbursable).toBe(false);
});

it('报销池总账文案正确区分尚待报销、已结平与多报盈余', async () => {
  const baseStats = {
    month: '2026-12',
    expenseCents: 100000,
    incomeCents: 200000,
    balanceCents: 100000,
    expenseCount: 10,
    avgDailyExpenseCents: 5000,
    avgPerTxCents: 10000,
    elapsedDays: 20,
    budgetCents: 300000,
    budgetUsedRatio: 0.33,
    prevMonthExpenseCents: 80000,
    thisWeekExpenseCents: 20000,
    prevWeekExpenseCents: 25000,
    thisWeekLabel: '12/21–12/27',
    prevWeekLabel: '12/14–12/20',
    weekly: [],
    needsReviewCount: 0,
    aaPendingCents: 0,
    reimbursePendingCents: 130000,
    reimbursePendingCount: 5,
    reimbursePool: {
      expenseCents: 250000,
      expenseCount: 5,
      payoutCents: 120000,
      payoutCount: 1,
      balanceCents: 130000,
    },
    reimbursableExpenseCents: 250000,
    debtSummary: {
      receivableCents: 0,
      payableCents: 0,
      activePeopleCount: 0,
    },
    categories: [],
    payments: [],
    topExpenses: [],
    daily: [],
    topMerchants: [],
    subscriptions: [],
  } satisfies StatsResponse;

  expect(formatReimbursePoolText(baseStats)).toContain('尚待报销 ¥1300.00');

  const surplusStats: StatsResponse = {
    ...baseStats,
    reimbursePendingCents: 0,
    reimbursePool: {
      expenseCents: 80000,
      expenseCount: 3,
      payoutCents: 100000,
      payoutCount: 1,
      balanceCents: -20000,
    },
  };
  expect(formatReimbursePoolText(surplusStats)).toContain('多报盈余 +¥200.00');

  const reply = await new FallbackProvider().chatAssistant({
    message: '我现在报销情况怎么样？',
    month: '2026-12',
    history: [],
    stats: surplusStats,
    recent: [],
    customCategories: [],
  });
  expect(reply).toContain('多报盈余 +¥200.00');
});

it('自动识别备注可报销并正确分流报销到账到独立报销池', () => {
  expect(mentionsReimbursable('高速费，可报销')).toBe(true);
  expect(mentionsReimbursable('报销')).toBe(true);
  expect(mentionsReimbursable('不可报销')).toBe(false);
  expect(mentionsReimbursable('自费聚餐不报销')).toBe(false);

  expect(isReimbursePayoutItem({
    type: 'income', category: 'reimburse', subcategory: '', merchant: '报销', remark: '',
  })).toBe(true);
  expect(isReimbursePayoutItem({
    type: 'income', category: 'reimburse', subcategory: '公司报销', merchant: '报销到账', remark: '',
  })).toBe(true);
  expect(isReimbursePayoutItem({
    type: 'income', category: 'reimburse', subcategory: 'AA 收款', merchant: '朋友转账', remark: 'AA',
  })).toBe(false);
  expect(isReimbursePayoutItem({
    type: 'expense', category: 'transport', subcategory: '打车', merchant: '可报销', remark: '可报销',
  })).toBe(false);
});

it('识别年付并排除过期记录与退款', () => {
  const charges = [2025, 2026].map(year => ({
    merchant: '云盘', amountCents: 12000, occurredAt: year + '-03-02T12:00:00+08:00',
  }));
  const now = new Date(charges[1].occurredAt);
  expect(detectSubscriptions(charges, now)).toMatchObject([{ periodDays: 365, daysUntilNext: 365 }]);
  expect(detectSubscriptions(charges, new Date('2028-01-01'))).toEqual([]);
  expect(detectSubscriptions([charges[0], { ...charges[1], type: 'refund' }], now)).toEqual([]);
});

it('按人独立核算借还往来余额并按未结清优先排序', () => {
  const mk = (
    id: string,
    person: string,
    direction: 'lend' | 'repay' | 'borrow' | 'return',
    amountCents: number,
    occurredAt: string,
  ) => ({
    id,
    person,
    direction,
    amountCents,
    currency: 'CNY',
    occurredAt,
    payment: '微信支付',
    remark: '',
    createdAt: occurredAt,
    updatedAt: occurredAt,
  });

  const { summary, people } = aggregateDebtPeople([
    mk('1', '小明', 'lend', 100000, '2026-12-01T10:00:00+08:00'),
    mk('2', '小明', 'repay', 40000, '2026-12-05T10:00:00+08:00'),
    mk('3', '小红', 'borrow', 30000, '2026-12-02T10:00:00+08:00'),
    mk('4', '小红', 'return', 10000, '2026-12-06T10:00:00+08:00'),
    mk('5', '小王', 'lend', 50000, '2026-12-10T10:00:00+08:00'),
    mk('6', '小王', 'repay', 50000, '2026-12-11T10:00:00+08:00'),
  ]);

  expect(summary).toEqual({
    receivableCents: 60000,
    payableCents: 20000,
    activePeopleCount: 2,
  });
  expect(people.map(p => [p.person, p.netCents])).toEqual([
    ['小明', 60000],
    ['小红', -20000],
    ['小王', 0],
  ]);
});

it('未知 API 返回 404，静态回落保留 robots 头', async () => {
  const env = { ASSETS: { fetch: () => Response.json({ spa: true }) } } as unknown as Env;
  const missing = await app.request('/api/transactions/x/unknown', {}, env);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  const spa = await app.request('/dashboard', {}, env);
  expect(await spa.json()).toEqual({ spa: true });
  expect(spa.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
});
