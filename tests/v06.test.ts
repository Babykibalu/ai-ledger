import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { getCategoriesForType } from '../shared/categories';
import type {
  AccountsSummaryResponse,
  CustomCategory,
  FullBackupPayload,
} from '../shared/types';
import {
  computeAccountsSummaryFromAggs,
  inferAccountKind,
  type AccountRow,
} from '../src/db/accounts';
import { exportFullBackup, importFullBackup, validateBackupPayload } from '../src/db/backup';
import { computeCategoryBudgetProgress } from '../src/db/budgets';
import type { AppEnv, Env } from '../src/env';
import { accountsRoutes } from '../src/routes/accounts';
import { budgetRoutes } from '../src/routes/budgets';
import { normalizeCreateInput, normalizeUpdateInput } from '../src/services/ledger';
import { HttpError, apiError } from '../src/utils/http';

function makeAccountRow(overrides: Partial<AccountRow>): AccountRow {
  return {
    id: 'acc_1',
    name: '微信支付',
    kind: 'ewallet',
    initial_balance_cents: 0,
    credit_limit_cents: 0,
    billing_day: null,
    repayment_day: null,
    icon: '💬',
    color: '#07C160',
    include_in_net_worth: 1,
    sort_order: 1,
    archived: 0,
    created_at: '2026-12-01T00:00:00+08:00',
    updated_at: '2026-12-01T00:00:00+08:00',
    ...overrides,
  };
}

describe('v0.6: account balance double-entry & net worth calculation', () => {
  it('infers account kind accurately from account name', () => {
    expect(inferAccountKind('招行信用卡')).toBe('credit');
    expect(inferAccountKind('蚂蚁花呗')).toBe('credit');
    expect(inferAccountKind('微信支付')).toBe('ewallet');
    expect(inferAccountKind('余额宝')).toBe('investment');
    expect(inferAccountKind('现金钱包')).toBe('cash');
    expect(inferAccountKind('工行工资卡')).toBe('debit');
  });

  it('computes real-time balances with transfers, payouts, debts, and net-worth exclusions', () => {
    const accounts: AccountRow[] = [
      makeAccountRow({ id: 'acc_debit', name: '招行储蓄卡', kind: 'debit', initial_balance_cents: 100000 }),
      makeAccountRow({ id: 'acc_credit', name: '招行信用卡', kind: 'credit', initial_balance_cents: -20000, credit_limit_cents: 500000, billing_day: 5, repayment_day: 23 }),
      makeAccountRow({ id: 'acc_excluded', name: '公积金账户', kind: 'investment', initial_balance_cents: 900000, include_in_net_worth: 0 }),
      makeAccountRow({ id: 'acc_archived', name: '旧银行卡', kind: 'debit', initial_balance_cents: 50000, archived: 1 }),
    ];

    // 储蓄卡：期初 1000 + 工资 5000 - 转出还信用卡 300 - 借出 200 + 报销到账 150 = 5650 元 (565000 分)
    // 信用卡：期初 -200 - 消费 400 + 退款 50 + 转入还款 300 = -250 元 (-25000 分)
    const txPaymentFlows = [
      { name: '招行储蓄卡', delta_cents: 500000 - 30000, tx_count: 2 },
      { name: '招行信用卡', delta_cents: -40000 + 5000, tx_count: 2 },
    ];
    const txTransferInFlows = [
      { name: '招行信用卡', delta_cents: 30000, tx_count: 1 },
    ];
    const reimburseFlows = [
      { name: '招行储蓄卡', delta_cents: 15000 },
    ];
    const debtFlows = [
      { name: '招行储蓄卡', delta_cents: -20000 },
    ];

    const summary = computeAccountsSummaryFromAggs(accounts, [
      txPaymentFlows,
      txTransferInFlows,
      reimburseFlows,
      debtFlows,
    ]);

    const debit = summary.items.find((a) => a.id === 'acc_debit')!;
    const credit = summary.items.find((a) => a.id === 'acc_credit')!;
    expect(debit.balanceCents).toBe(565000);
    expect(debit.txCount).toBe(2);
    expect(credit.balanceCents).toBe(-25000);
    expect(credit.txCount).toBe(3);

    // 公积金（include_in_net_worth=0）和旧银行卡（archived=1）不计入总资产与净资产
    expect(summary.totalAssetsCents).toBe(565000);
    expect(summary.totalLiabilitiesCents).toBe(25000);
    expect(summary.netWorthCents).toBe(540000);
  });

  it('supports /api/accounts CRUD & sync-from-history', async () => {
    const accounts = new Map<string, AccountRow>([
      ['acc_wechat', makeAccountRow({ id: 'acc_wechat', name: '微信支付', sort_order: 1 })],
    ]);
    const historyNames = ['微信支付', '招行信用卡', '工行工资卡', '其他'];

    const execStmt = (sql: string, params: unknown[]) => {
      const s = sql.trim().replace(/\s+/g, ' ');
      if (s.startsWith('SELECT * FROM accounts ORDER BY')) {
        return { results: [...accounts.values()], meta: { changes: 0 } };
      }
      if (s.startsWith('SELECT id FROM accounts WHERE name = ?')) {
        const found = [...accounts.values()].find((a) => a.name === params[0]);
        return { results: found ? [{ id: found.id }] : [], meta: { changes: 0 } };
      }
      if (s.startsWith('SELECT COALESCE(MAX(sort_order), 0)')) {
        return { results: [{ m: accounts.size }], meta: { changes: 0 } };
      }
      if (s.startsWith('SELECT name, sort_order FROM accounts')) {
        return { results: [...accounts.values()].map((a) => ({ name: a.name, sort_order: a.sort_order })), meta: { changes: 0 } };
      }
      if (s.startsWith('SELECT name FROM ( SELECT TRIM(payment)')) {
        return {
          results: historyNames.filter((n) => n !== '其他').map((name) => ({ name })),
          meta: { changes: 0 },
        };
      }
      if (s.startsWith('INSERT INTO accounts') || s.startsWith('INSERT OR IGNORE INTO accounts')) {
        const name = String(params[1]);
        if ([...accounts.values()].some((a) => a.name === name)) {
          return { results: [], meta: { changes: 0 } };
        }
        const isSync = s.startsWith('INSERT OR IGNORE');
        const row: AccountRow = isSync
          ? {
              id: String(params[0]),
              name,
              kind: params[2] as AccountRow['kind'],
              initial_balance_cents: 0,
              credit_limit_cents: 0,
              billing_day: null,
              repayment_day: null,
              icon: String(params[3]),
              color: String(params[4]),
              include_in_net_worth: 1,
              sort_order: Number(params[5]),
              archived: 0,
              created_at: String(params[6]),
              updated_at: String(params[6]),
            }
          : {
              id: String(params[0]),
              name,
              kind: params[2] as AccountRow['kind'],
              initial_balance_cents: Number(params[3]),
              credit_limit_cents: Number(params[4]),
              billing_day: params[5] as number | null,
              repayment_day: params[6] as number | null,
              icon: String(params[7]),
              color: String(params[8]),
              include_in_net_worth: Number(params[9]),
              sort_order: Number(params[10]),
              archived: 0,
              created_at: String(params[11]),
              updated_at: String(params[11]),
            };
        accounts.set(row.id, row);
        return { results: [], meta: { changes: 1 } };
      }
      if (s.startsWith('SELECT TRIM(payment) AS name') || s.startsWith('SELECT TRIM(to_account) AS name')) {
        return { results: [], meta: { changes: 0 } };
      }
      if (s.startsWith('DELETE FROM accounts WHERE id = ?')) {
        const ok = accounts.delete(String(params[0]));
        return { results: [], meta: { changes: ok ? 1 : 0 } };
      }
      throw new Error(`Unexpected SQL: ${s}`);
    };

    const makeStmt = (sql: string, params: unknown[] = []) => ({
      sql,
      params,
      bind: (...next: unknown[]) => makeStmt(sql, next),
      all: async () => execStmt(sql, params),
      first: async () => execStmt(sql, params).results[0] ?? null,
      run: async () => execStmt(sql, params),
    });

    const db = {
      prepare: (sql: string) => makeStmt(sql),
      batch: async (stmts: Array<{ sql: string; params: unknown[] }>) => stmts.map((st) => execStmt(st.sql, st.params)),
    } as unknown as D1Database;

    const app = new Hono<AppEnv>();
    app.onError((err, c) => (err instanceof HttpError ? apiError(c, err.status, err.message, err.code) : apiError(c, 500, 'err')));
    app.route('/api/accounts', accountsRoutes);
    const env = { DB: db, API_BEARER_TOKEN: 'test-token-32chars-1234567890abcd' } as unknown as Env;
    const auth = { Authorization: 'Bearer test-token-32chars-1234567890abcd', 'Content-Type': 'application/json' };

    const syncRes = await app.request('/api/accounts/sync-from-history', { method: 'POST', headers: auth }, env);
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as { created: number; items: AccountsSummaryResponse['items'] };
    expect(syncBody.created).toBe(2);
    expect(syncBody.items.find((a) => a.name === '招行信用卡')?.kind).toBe('credit');
    expect(syncBody.items.find((a) => a.name === '工行工资卡')?.kind).toBe('debit');

    // 同名创建返回 409
    const dupRes = await app.request(
      '/api/accounts',
      { method: 'POST', headers: auth, body: JSON.stringify({ name: '招行信用卡' }) },
      env,
    );
    expect(dupRes.status).toBe(409);

    // 正常创建并返回 201
    const createRes = await app.request(
      '/api/accounts',
      {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ name: '零钱通', kind: 'investment', initialBalanceCents: 250000 }),
      },
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; balanceCents: number };
    expect(created.balanceCents).toBe(250000);
  });
});

describe('v0.6: category budgets progress & routes', () => {
  it('computes ratios, overBudget flags, sorting, and respects filtered categories (excludeReimbursable)', () => {
    const budgets = [
      { categoryId: 'food', monthlyBudgetCents: 100000, updatedAt: '2026-12-01T00:00:00+08:00' },
      { categoryId: 'transport', monthlyBudgetCents: 50000, updatedAt: '2026-12-01T00:00:00+08:00' },
      { categoryId: 'shopping', monthlyBudgetCents: 0, updatedAt: '2026-12-01T00:00:00+08:00' },
    ];

    // 含可报销：交通 600 元（超支 120%），餐饮 800 元（80%）
    const allProg = computeCategoryBudgetProgress(budgets, [
      { category: 'food', amountCents: 80000, count: 10 },
      { category: 'transport', amountCents: 60000, count: 5 },
    ]);
    expect(allProg).toEqual([
      { categoryId: 'transport', monthlyBudgetCents: 50000, spentCents: 60000, ratio: 1.2, overBudget: true },
      { categoryId: 'food', monthlyBudgetCents: 100000, spentCents: 80000, ratio: 0.8, overBudget: false },
    ]);

    // 剔除可报销后：交通仅剩 200 元（40%，不再超支）
    const selfPaidProg = computeCategoryBudgetProgress(budgets, [
      { category: 'food', amountCents: 80000, count: 10 },
      { category: 'transport', amountCents: 20000, count: 2 },
    ]);
    expect(selfPaidProg[0]!.categoryId).toBe('food');
    expect(selfPaidProg[1]).toMatchObject({ categoryId: 'transport', ratio: 0.4, overBudget: false });
  });

  it('validates categoryId and persists category budgets via /api/budgets', async () => {
    const store = new Map<string, { category_id: string; monthly_budget_cents: number; updated_at: string }>();
    const makeStmt = (sql: string, params: unknown[] = []) => ({
      bind: (...next: unknown[]) => makeStmt(sql, next),
      all: async () => {
        if (sql.includes('FROM settings')) return { results: [] };
        return { results: [...store.values()] };
      },
      first: async () => {
        if (sql.includes('INSERT INTO category_budgets')) {
          const row = {
            category_id: String(params[0]),
            monthly_budget_cents: Number(params[1]),
            updated_at: String(params[2]),
          };
          store.set(row.category_id, row);
          return row;
        }
        return null;
      },
      run: async () => {
        if (sql.includes('DELETE FROM category_budgets')) {
          const ok = store.delete(String(params[0]));
          return { meta: { changes: ok ? 1 : 0 } };
        }
        return { meta: { changes: 0 } };
      },
    });
    const db = { prepare: (sql: string) => makeStmt(sql) } as unknown as D1Database;

    const app = new Hono<AppEnv>();
    app.onError((err, c) => (err instanceof HttpError ? apiError(c, err.status, err.message, err.code) : apiError(c, 500, 'err')));
    app.route('/api/budgets', budgetRoutes);
    const env = { DB: db, API_BEARER_TOKEN: 'test-token-32chars-1234567890abcd' } as unknown as Env;
    const auth = { Authorization: 'Bearer test-token-32chars-1234567890abcd', 'Content-Type': 'application/json' };

    const badRes = await app.request(
      '/api/budgets/not_a_real_cat',
      { method: 'PUT', headers: auth, body: JSON.stringify({ monthlyBudgetCents: 50000 }) },
      env,
    );
    expect(badRes.status).toBe(400);

    const putRes = await app.request(
      '/api/budgets/food',
      { method: 'PUT', headers: auth, body: JSON.stringify({ monthlyBudgetCents: 150000 }) },
      env,
    );
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toMatchObject({ categoryId: 'food', monthlyBudgetCents: 150000 });

    const listRes = await app.request('/api/budgets', { headers: auth }, env);
    expect((await listRes.json()) as { items: unknown[] }).toMatchObject({
      items: [{ categoryId: 'food', monthlyBudgetCents: 150000 }],
    });

    const delRes = await app.request('/api/budgets/food', { method: 'DELETE', headers: auth }, env);
    expect(delRes.status).toBe(200);
  });
});

describe('v0.6: custom categories kind filtering & transfer toAccount', () => {
  it('filters custom categories by kind and defaults omitted kind to expense', () => {
    const extra: CustomCategory[] = [
      { id: 'c_coffee', name: '手冲咖啡', icon: '☕', color: '#8B5A2B', subcategories: ['豆子'] },
      { id: 'c_hobby', name: '摄影器材', icon: '📷', color: '#333333', subcategories: [], kind: 'expense' },
      { id: 'c_dividend', name: '股息收入', icon: '💵', color: '#10B981', subcategories: [], kind: 'income' },
      { id: 'c_broker', name: '银证转账', icon: '🔁', color: '#0EA5E9', subcategories: [], kind: 'transfer' },
    ];

    const expenseIds = getCategoriesForType('expense', extra).map((c) => c.id);
    const incomeIds = getCategoriesForType('income', extra).map((c) => c.id);
    const transferIds = getCategoriesForType('transfer', extra).map((c) => c.id);

    expect(expenseIds).toContain('c_coffee');
    expect(expenseIds).toContain('c_hobby');
    expect(expenseIds).not.toContain('c_dividend');
    expect(expenseIds).not.toContain('c_broker');

    expect(incomeIds).toContain('c_dividend');
    expect(incomeIds).not.toContain('c_coffee');

    expect(transferIds).toContain('c_broker');
    expect(transferIds).not.toContain('c_coffee');
  });

  it('preserves toAccount on transfer and clears it for non-transfer', async () => {
    const transferTx = await normalizeCreateInput(
      {
        amountCents: 300000,
        type: 'transfer',
        category: 'credit_repay',
        merchant: '还招行信用卡',
        payment: '招行储蓄卡',
        toAccount: '招行信用卡',
      },
      [],
      'manual',
    );
    expect(transferTx.toAccount).toBe('招行信用卡');

    const expenseTx = await normalizeCreateInput(
      {
        amountCents: 2000,
        type: 'expense',
        category: 'food',
        merchant: '瑞幸',
        payment: '微信支付',
        toAccount: '不应该保留',
      },
      [],
      'manual',
    );
    expect(expenseTx.toAccount).toBe('');

    const patchToExpense = normalizeUpdateInput({ type: 'expense', toAccount: '招行信用卡' }, []);
    expect(patchToExpense.toAccount).toBe('');
  });
});

describe('v0.6: backward-compatible full backup with accounts & categoryBudgets', () => {
  it('accepts legacy backups without accounts/categoryBudgets and exports/imports new fields idempotently', async () => {
    // 1. 旧版备份不含 accounts / categoryBudgets
    const legacy: FullBackupPayload = {
      format: 'ai-ledger-backup',
      version: 1,
      exportedAt: '2026-12-20T00:00:00+08:00',
      data: {
        transactions: [],
        reimbursePayouts: [],
        debtRecords: [],
        merchantRules: [],
        settings: [],
      },
    };
    const validLegacy = validateBackupPayload(legacy);
    expect(validLegacy.accounts).toEqual([]);
    expect(validLegacy.categoryBudgets).toEqual([]);

    // 2. 新版备份包含 accounts、categoryBudgets 与 transfer.toAccount
    const txs = new Map<string, Record<string, unknown>>();
    const accs = new Map<string, AccountRow>();
    const buds = new Map<string, { category_id: string; monthly_budget_cents: number; updated_at: string }>();

    const execStmt = (sql: string, params: unknown[]) => {
      const s = sql.trim().replace(/\s+/g, ' ');
      if (s.startsWith('SELECT * FROM transactions')) return { results: [...txs.values()], meta: { changes: 0 } };
      if (s.startsWith('SELECT * FROM accounts')) return { results: [...accs.values()], meta: { changes: 0 } };
      if (s.startsWith('SELECT category_id, monthly_budget_cents')) return { results: [...buds.values()], meta: { changes: 0 } };
      if (s.startsWith('SELECT ')) return { results: [], meta: { changes: 0 } };
      if (s.startsWith('INSERT OR IGNORE INTO transactions')) {
        const id = String(params[0]);
        if (txs.has(id)) return { results: [], meta: { changes: 0 } };
        txs.set(id, {
          id,
          amount_cents: params[1],
          currency: params[2],
          type: params[3],
          category: params[4],
          subcategory: params[5],
          merchant: params[6],
          payment: params[7],
          occurred_at: params[8],
          remark: params[9],
          source: params[10],
          confidence: params[11],
          needs_review: params[12],
          is_aa: params[13],
          aa_settled: params[14],
          is_reimbursable: params[15],
          reimburse_settled: params[16],
          dedup_key: params[17],
          raw_summary: params[18],
          created_at: params[19],
          updated_at: params[20],
          to_account: params[21],
        });
        return { results: [], meta: { changes: 1 } };
      }
      if (s.startsWith('INSERT OR IGNORE INTO accounts')) {
        const id = String(params[0]);
        const name = String(params[1]);
        if (accs.has(id) || [...accs.values()].some((a) => a.name === name)) return { results: [], meta: { changes: 0 } };
        accs.set(id, {
          id,
          name,
          kind: params[2] as AccountRow['kind'],
          initial_balance_cents: Number(params[3]),
          credit_limit_cents: Number(params[4]),
          billing_day: params[5] as number | null,
          repayment_day: params[6] as number | null,
          icon: String(params[7]),
          color: String(params[8]),
          include_in_net_worth: Number(params[9]),
          sort_order: Number(params[10]),
          archived: Number(params[11]),
          created_at: String(params[12]),
          updated_at: String(params[13]),
        });
        return { results: [], meta: { changes: 1 } };
      }
      if (s.startsWith('INSERT OR IGNORE INTO category_budgets')) {
        const cid = String(params[0]);
        if (buds.has(cid)) return { results: [], meta: { changes: 0 } };
        buds.set(cid, {
          category_id: cid,
          monthly_budget_cents: Number(params[1]),
          updated_at: String(params[2]),
        });
        return { results: [], meta: { changes: 1 } };
      }
      return { results: [], meta: { changes: 0 } };
    };

    const makeStmt = (sql: string, params: unknown[] = []) => ({
      sql,
      params,
      bind: (...next: unknown[]) => makeStmt(sql, next),
    });
    const db = {
      prepare: (sql: string) => makeStmt(sql),
      batch: async (stmts: Array<{ sql: string; params: unknown[] }>) => stmts.map((st) => execStmt(st.sql, st.params)),
    } as unknown as D1Database;

    const v06Backup: FullBackupPayload = {
      format: 'ai-ledger-backup',
      version: 1,
      exportedAt: '2026-12-28T12:00:00+08:00',
      data: {
        transactions: [
          {
            id: 'tx-transfer-1',
            amountCents: 100000,
            currency: 'CNY',
            type: 'transfer',
            category: 'credit_repay',
            subcategory: '招行还款',
            merchant: '信用卡还款',
            payment: '招行储蓄卡',
            toAccount: '招行信用卡',
            occurredAt: '2026-12-28T10:00:00+08:00',
            remark: '',
            source: 'manual',
            confidence: 1,
            needsReview: false,
            isAA: false,
            aaSettled: false,
            isReimbursable: false,
            reimburseSettled: false,
            dedupKey: 'dk-tr-1',
            rawSummary: '',
            createdAt: '2026-12-28T10:00:00+08:00',
            updatedAt: '2026-12-28T10:00:00+08:00',
          },
        ],
        reimbursePayouts: [],
        debtRecords: [],
        merchantRules: [],
        settings: [],
        accounts: [
          {
            id: 'acc_cmb_credit',
            name: '招行信用卡',
            kind: 'credit',
            initialBalanceCents: -50000,
            creditLimitCents: 500000,
            billingDay: 5,
            repaymentDay: 23,
            icon: '💳',
            color: '#FF3B30',
            includeInNetWorth: true,
            sortOrder: 10,
            archived: false,
            createdAt: '2026-12-01T00:00:00+08:00',
            updatedAt: '2026-12-01T00:00:00+08:00',
          },
        ],
        categoryBudgets: [
          { categoryId: 'food', monthlyBudgetCents: 150000, updatedAt: '2026-12-01T00:00:00+08:00' },
        ],
      },
    };

    const first = await importFullBackup(db, v06Backup);
    expect(first.imported).toMatchObject({ transactions: 1, accounts: 1, categoryBudgets: 1 });
    expect(first.skipped).toMatchObject({ transactions: 0, accounts: 0, categoryBudgets: 0 });

    const second = await importFullBackup(db, v06Backup);
    expect(second.imported).toMatchObject({ transactions: 0, accounts: 0, categoryBudgets: 0 });
    expect(second.skipped).toMatchObject({ transactions: 1, accounts: 1, categoryBudgets: 1 });

    const exported = await exportFullBackup(db);
    expect(exported.data.transactions[0]?.toAccount).toBe('招行信用卡');
    expect(exported.data.accounts?.[0]?.name).toBe('招行信用卡');
    expect(exported.data.categoryBudgets?.[0]?.categoryId).toBe('food');
  });
});
