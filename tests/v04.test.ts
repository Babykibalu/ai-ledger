import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { DEFAULT_CATEGORY_ID, resolveCategory } from '../shared/categories';
import type { FullBackupPayload } from '../shared/types';
import { exportFullBackup, importFullBackup, validateBackupPayload } from '../src/db/backup';
import { buildDebtSummaryFromAggRows, getDebtSummary } from '../src/db/debts';
import { recurringExpenseCandidatesSince } from '../src/db/transactions';
import type { AppEnv, Env } from '../src/env';
import { backupRoutes } from '../src/routes/backup';
import { resolveReimbursePendingCount } from '../src/services/stats';
import { HttpError, apiError } from '../src/utils/http';

/** 轻量内存 D1 模拟器：支持全库备份导出、INSERT OR IGNORE 幂等合并及指定 SQL 断言 */
function createInMemoryBackupDb() {
  const transactions = new Map<string, Record<string, unknown>>();
  const txDedupKeys = new Set<string>();
  const reimbursePayouts = new Map<string, Record<string, unknown>>();
  const debtRecords = new Map<string, Record<string, unknown>>();
  const merchantRules = new Map<string, Record<string, unknown>>();
  const settings = new Map<string, Record<string, unknown>>();
  let ruleSeq = 1;

  const execStmt = (sql: string, params: unknown[]) => {
    const s = sql.trim().replace(/\s+/g, ' ');
    if (s.startsWith('SELECT * FROM transactions')) {
      return { results: [...transactions.values()], meta: { changes: 0 } };
    }
    if (s.startsWith('SELECT * FROM reimburse_payouts')) {
      return { results: [...reimbursePayouts.values()], meta: { changes: 0 } };
    }
    if (s.startsWith('SELECT * FROM debt_records')) {
      return { results: [...debtRecords.values()], meta: { changes: 0 } };
    }
    if (s.startsWith('SELECT * FROM merchant_rules')) {
      return { results: [...merchantRules.values()], meta: { changes: 0 } };
    }
    if (s.startsWith('SELECT key, value, updated_at FROM settings')) {
      return { results: [...settings.values()], meta: { changes: 0 } };
    }
    if (s.startsWith('INSERT OR IGNORE INTO transactions')) {
      const id = String(params[0]);
      const dedupKey = params[17] === null ? null : String(params[17]);
      if (transactions.has(id) || (dedupKey && txDedupKeys.has(dedupKey))) {
        return { results: [], meta: { changes: 0 } };
      }
      transactions.set(id, {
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
        dedup_key: dedupKey,
        raw_summary: params[18],
        created_at: params[19],
        updated_at: params[20],
      });
      if (dedupKey) txDedupKeys.add(dedupKey);
      return { results: [], meta: { changes: 1 } };
    }
    if (s.startsWith('INSERT OR IGNORE INTO reimburse_payouts')) {
      const id = String(params[0]);
      if (reimbursePayouts.has(id)) return { results: [], meta: { changes: 0 } };
      reimbursePayouts.set(id, {
        id,
        amount_cents: params[1],
        currency: params[2],
        received_at: params[3],
        payment: params[4],
        remark: params[5],
        created_at: params[6],
        updated_at: params[7],
      });
      return { results: [], meta: { changes: 1 } };
    }
    if (s.startsWith('INSERT OR IGNORE INTO debt_records')) {
      const id = String(params[0]);
      if (debtRecords.has(id)) return { results: [], meta: { changes: 0 } };
      debtRecords.set(id, {
        id,
        person: params[1],
        direction: params[2],
        amount_cents: params[3],
        currency: params[4],
        occurred_at: params[5],
        payment: params[6],
        remark: params[7],
        created_at: params[8],
        updated_at: params[9],
      });
      return { results: [], meta: { changes: 1 } };
    }
    if (s.startsWith('INSERT OR IGNORE INTO merchant_rules')) {
      const pattern = String(params[0]);
      if (merchantRules.has(pattern)) return { results: [], meta: { changes: 0 } };
      merchantRules.set(pattern, {
        id: ruleSeq++,
        merchant_pattern: pattern,
        category: params[1],
        subcategory: params[2],
        hit_count: params[3],
        updated_at: params[4],
      });
      return { results: [], meta: { changes: 1 } };
    }
    if (s.startsWith('INSERT OR IGNORE INTO settings')) {
      const key = String(params[0]);
      if (settings.has(key)) return { results: [], meta: { changes: 0 } };
      settings.set(key, { key, value: params[1], updated_at: params[2] });
      return { results: [], meta: { changes: 1 } };
    }
    throw new Error(`Unexpected SQL in mock D1: ${s}`);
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

  return { db, stores: { transactions, reimbursePayouts, debtRecords, merchantRules, settings } };
}

describe('v0.4 hardening: resolveCategory fallback', () => {
  it('falls back to EXPENSE_CATEGORIES "other" instead of "other_transfer"', () => {
    const unknown = resolveCategory('non_existent_category_id');
    expect(unknown.id).toBe(DEFAULT_CATEGORY_ID);
    expect(unknown.id).toBe('other');
    expect(unknown.name).toBe('其他/待认领');
    expect(unknown.kind).toBe('expense');

    expect(resolveCategory('').id).toBe('other');
    expect(resolveCategory('food').id).toBe('food');
    expect(resolveCategory('工资薪金').id).toBe('salary');
    expect(resolveCategory('credit_repay').id).toBe('credit_repay');
    expect(
      resolveCategory('coffee_vip', [{ id: 'coffee_vip', name: '精品咖啡', icon: '☕', color: '#111111', subcategories: [] }]).id,
    ).toBe('coffee_vip');
  });
});

describe('v0.4 hardening: debt full SQL aggregation (no 300-row truncation)', () => {
  it('computes net balances and sorting accurately from full GROUP BY rows', () => {
    const { summary, people } = buildDebtSummaryFromAggRows([
      { person: '已结清老张', lend_cents: 50000, repay_cents: 50000, borrow_cents: 0, return_cents: 0, cnt: 4, last_at: '2026-12-20T10:00:00+08:00' },
      { person: '小王', lend_cents: 20000, repay_cents: 5000, borrow_cents: 0, return_cents: 0, cnt: 2, last_at: '2026-12-10T10:00:00+08:00' },
      { person: '小李', lend_cents: 0, repay_cents: 0, borrow_cents: 80000, return_cents: 20000, cnt: 3, last_at: '2026-12-15T10:00:00+08:00' },
    ]);

    expect(summary).toEqual({
      receivableCents: 15000,
      payableCents: 60000,
      activePeopleCount: 2,
    });
    expect(people.map((p) => [p.person, p.netCents])).toEqual([
      ['小李', -60000],
      ['小王', 15000],
      ['已结清老张', 0],
    ]);
  });

  it('uses SQL GROUP BY for people/summary independently of LIMIT on records', async () => {
    const capturedSql: string[] = [];
    const fakeDb = {
      prepare: (sql: string) => {
        capturedSql.push(sql);
        const stmt = {
          sql,
          params: [] as unknown[],
          bind: (...p: unknown[]) => ({ ...stmt, params: p }),
        };
        return stmt;
      },
      batch: async (stmts: Array<{ sql: string; params: unknown[] }>) => {
        expect(stmts).toHaveLength(2);
        expect(stmts[0]!.sql).toMatch(/GROUP BY/i);
        expect(stmts[0]!.sql).not.toMatch(/LIMIT/i);
        expect(stmts[1]!.sql).toMatch(/LIMIT \?/i);
        expect(stmts[1]!.params).toEqual([300]);
        return [
          {
            results: [
              // 模拟全库 350 笔历史流水聚合出的真实净余额（超出 300 笔明细截断）
              { person: '大客户', lend_cents: 350000, repay_cents: 100000, borrow_cents: 0, return_cents: 0, cnt: 350, last_at: '2026-12-28T10:00:00+08:00' },
            ],
          },
          {
            results: [
              {
                id: 'd-latest',
                person: '大客户',
                direction: 'lend',
                amount_cents: 1000,
                currency: 'CNY',
                occurred_at: '2026-12-28T10:00:00+08:00',
                payment: '微信支付',
                remark: '',
                created_at: '2026-12-28T10:00:00+08:00',
                updated_at: '2026-12-28T10:00:00+08:00',
              },
            ],
          },
        ];
      },
    } as unknown as D1Database;

    const res = await getDebtSummary(fakeDb, 300);
    expect(capturedSql).toHaveLength(2);
    expect(res.receivableCents).toBe(250000);
    expect(res.people[0]!.count).toBe(350);
    expect(res.records).toHaveLength(1);
  });
});

describe('v0.4 hardening: subscription SQL pre-filter & reimbursePendingCount', () => {
  it('queries only merchants with COUNT(*) >= 2 in recurringExpenseCandidatesSince', async () => {
    let seenSql = '';
    let seenParams: unknown[] = [];
    const fakeDb = {
      prepare: (sql: string) => {
        seenSql = sql;
        return {
          bind: (...p: unknown[]) => {
            seenParams = p;
            return {
              all: async () => ({
                results: [
                  { merchant: 'Apple iCloud+', amount_cents: 2100, occurred_at: '2026-11-14T09:00:00+08:00', type: 'expense' },
                  { merchant: 'Apple iCloud+', amount_cents: 2100, occurred_at: '2026-12-14T09:00:00+08:00', type: 'expense' },
                ],
              }),
            };
          },
        };
      },
    } as unknown as D1Database;

    const rows = await recurringExpenseCandidatesSince(fakeDb, '2024-10-01T00:00:00+08:00');
    expect(seenSql).toMatch(/HAVING COUNT\(\*\)\s*>=\s*2/i);
    expect(seenSql).not.toMatch(/SELECT \*/i);
    expect(seenParams).toEqual(['2024-10-01T00:00:00+08:00']);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.amountCents).toBe(2100);
  });

  it('computes reimbursePendingCount consistently with pool balance and unsettled count', () => {
    // 池已结平或盈余：待报销笔数归 0
    expect(
      resolveReimbursePendingCount(
        { expenseCents: 10000, expenseCount: 4, payoutCents: 10000, payoutCount: 1, balanceCents: 0 },
        4,
      ),
    ).toBe(0);
    expect(
      resolveReimbursePendingCount(
        { expenseCents: 10000, expenseCount: 4, payoutCents: 12000, payoutCount: 1, balanceCents: -2000 },
        2,
      ),
    ).toBe(0);
    // 池有余额且存在未结清记录：优先返回未结清笔数
    expect(
      resolveReimbursePendingCount(
        { expenseCents: 10000, expenseCount: 5, payoutCents: 4000, payoutCount: 1, balanceCents: 6000 },
        2,
      ),
    ).toBe(2);
    // 池有余额但单笔已全标 settled：兜底返回池垫付笔数避免有额无笔
    expect(
      resolveReimbursePendingCount(
        { expenseCents: 10000, expenseCount: 3, payoutCents: 4000, payoutCount: 1, balanceCents: 6000 },
        0,
      ),
    ).toBe(3);
  });
});

describe('v0.4 hardening: full JSON backup validation, idempotent merge & routes', () => {
  const sampleBackup: FullBackupPayload = {
    format: 'ai-ledger-backup',
    version: 1,
    exportedAt: '2026-12-28T12:00:00+08:00',
    data: {
      transactions: [
        {
          id: 'tx-001',
          amountCents: 3500,
          currency: 'CNY',
          type: 'expense',
          category: 'food',
          subcategory: '午餐',
          merchant: '老乡鸡',
          payment: '微信支付',
          occurredAt: '2026-12-20T12:15:00+08:00',
          remark: '工作餐',
          source: 'manual',
          confidence: 1,
          needsReview: false,
          isAA: false,
          aaSettled: false,
          isReimbursable: true,
          reimburseSettled: false,
          dedupKey: 'dedup-tx-001',
          rawSummary: '',
          createdAt: '2026-12-20T12:15:00+08:00',
          updatedAt: '2026-12-20T12:15:00+08:00',
        },
      ],
      reimbursePayouts: [
        {
          id: 'pay-001',
          amountCents: 3500,
          currency: 'CNY',
          receivedAt: '2026-12-25T10:00:00+08:00',
          payment: '银行卡',
          remark: '12月报销',
          createdAt: '2026-12-25T10:00:00+08:00',
          updatedAt: '2026-12-25T10:00:00+08:00',
        },
      ],
      debtRecords: [
        {
          id: 'debt-001',
          person: '小明',
          direction: 'lend',
          amountCents: 5000,
          currency: 'CNY',
          occurredAt: '2026-12-22T18:00:00+08:00',
          payment: '支付宝',
          remark: '聚餐垫付',
          createdAt: '2026-12-22T18:00:00+08:00',
          updatedAt: '2026-12-22T18:00:00+08:00',
        },
      ],
      merchantRules: [
        {
          id: 99,
          merchantPattern: '老乡鸡',
          category: 'food',
          subcategory: '午餐',
          hitCount: 3,
          updatedAt: '2026-12-20T12:15:00+08:00',
        },
      ],
      settings: [
        { key: 'theme', value: '"fintech"', updatedAt: '2026-12-20T12:15:00+08:00' },
        { key: 'monthly_budget_cents', value: '500000', updatedAt: '2026-12-20T12:15:00+08:00' },
      ],
    },
  };

  it('rejects malformed backup payloads strictly', () => {
    expect(() => validateBackupPayload(null)).toThrow(HttpError);
    expect(() => validateBackupPayload({ format: 'wrong', version: 1, data: {} })).toThrow(HttpError);
    expect(() => validateBackupPayload({ format: 'ai-ledger-backup', version: 2, data: {} })).toThrow(HttpError);
    expect(() =>
      validateBackupPayload({
        ...sampleBackup,
        data: { ...sampleBackup.data, transactions: [{ ...sampleBackup.data.transactions[0], amountCents: -100 }] },
      }),
    ).toThrow(HttpError);
    expect(() =>
      validateBackupPayload({
        ...sampleBackup,
        data: { ...sampleBackup.data, settings: [{ key: 'theme', value: '"unknown-theme"' }] },
      }),
    ).toThrow(HttpError);
    expect(() =>
      validateBackupPayload({
        ...sampleBackup,
        data: { ...sampleBackup.data, settings: [{ key: 'theme', value: '{broken-json' }] },
      }),
    ).toThrow(HttpError);
  });

  it('performs idempotent INSERT OR IGNORE merge without overwriting existing data', async () => {
    const { db, stores } = createInMemoryBackupDb();
    // 预设一条用户已有设置，导入时绝不能被覆写
    stores.settings.set('theme', { key: 'theme', value: '"cream"', updated_at: '2026-12-28T00:00:00+08:00' });

    const first = await importFullBackup(db, sampleBackup);
    expect(first).toEqual({
      ok: true,
      imported: { transactions: 1, reimbursePayouts: 1, debtRecords: 1, merchantRules: 1, settings: 1 },
      skipped: { transactions: 0, reimbursePayouts: 0, debtRecords: 0, merchantRules: 0, settings: 1 },
    });
    expect(stores.settings.get('theme')?.value).toBe('"cream"');

    // 重复导入同一份备份：全部幂等跳过
    const second = await importFullBackup(db, sampleBackup);
    expect(second).toEqual({
      ok: true,
      imported: { transactions: 0, reimbursePayouts: 0, debtRecords: 0, merchantRules: 0, settings: 0 },
      skipped: { transactions: 1, reimbursePayouts: 1, debtRecords: 1, merchantRules: 1, settings: 2 },
    });

    // 全库导出结构完整
    const exported = await exportFullBackup(db);
    expect(exported.format).toBe('ai-ledger-backup');
    expect(exported.version).toBe(1);
    expect(exported.data.transactions).toHaveLength(1);
    expect(exported.data.reimbursePayouts).toHaveLength(1);
    expect(exported.data.debtRecords).toHaveLength(1);
    expect(exported.data.merchantRules).toHaveLength(1);
    expect(exported.data.settings).toHaveLength(2);
  });

  it('serves GET / and POST /import through backupRoutes with auth and download headers', async () => {
    const { db } = createInMemoryBackupDb();
    const testApp = new Hono<AppEnv>();
    testApp.onError((err, c) => {
      if (err instanceof HttpError) return apiError(c, err.status, err.message, err.code);
      return apiError(c, 500, 'err', 'INTERNAL_ERROR');
    });
    testApp.route('/api/backup', backupRoutes);

    const env = { DB: db, API_BEARER_TOKEN: 'test-token-32chars-1234567890abcd' } as unknown as Env;
    const authHeaders = { Authorization: 'Bearer test-token-32chars-1234567890abcd' };

    const unauth = await testApp.request('/api/backup', {}, env);
    expect(unauth.status).toBe(401);

    const impRes = await testApp.request(
      '/api/backup/import',
      { method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(sampleBackup) },
      env,
    );
    expect(impRes.status).toBe(200);
    expect(await impRes.json()).toMatchObject({
      ok: true,
      imported: { transactions: 1, reimbursePayouts: 1, debtRecords: 1, merchantRules: 1, settings: 2 },
    });

    const expRes = await testApp.request('/api/backup', { headers: authHeaders }, env);
    expect(expRes.status).toBe(200);
    expect(expRes.headers.get('Content-Disposition')).toMatch(/^attachment; filename="ai-ledger-backup-\d{4}-\d{2}-\d{2}\.json"$/);
    const downloaded = (await expRes.json()) as FullBackupPayload;
    expect(downloaded.data.transactions[0]?.id).toBe('tx-001');
  });
  it('skips dedupKey conflicts even with a different transaction id and preserves custom category ids', async () => {
    const { db } = createInMemoryBackupDb();
    await importFullBackup(db, sampleBackup);

    const payloadWithConflictAndCustom: FullBackupPayload = {
      format: 'ai-ledger-backup',
      version: 1,
      exportedAt: '2026-12-28T13:00:00+08:00',
      data: {
        transactions: [
          { ...sampleBackup.data.transactions[0]!, id: 'tx-diff-id-same-dedup', dedupKey: 'dedup-tx-001' },
          {
            ...sampleBackup.data.transactions[0]!,
            id: 'tx-custom-cat',
            category: 'coffee_vip',
            dedupKey: 'dedup-tx-custom',
          },
        ],
        reimbursePayouts: [],
        debtRecords: [],
        merchantRules: [],
        settings: [
          {
            key: 'custom_categories',
            value: JSON.stringify([{ id: 'coffee_vip', name: '精品咖啡', icon: '☕', color: '#6b4226', subcategories: [] }]),
          },
        ],
      },
    };

    const res = await importFullBackup(db, payloadWithConflictAndCustom);
    expect(res).toEqual({
      ok: true,
      imported: { transactions: 1, reimbursePayouts: 0, debtRecords: 0, merchantRules: 0, settings: 1 },
      skipped: { transactions: 1, reimbursePayouts: 0, debtRecords: 0, merchantRules: 0, settings: 0 },
    });

    const exported = await exportFullBackup(db);
    expect(exported.data.transactions.find((t) => t.id === 'tx-custom-cat')?.category).toBe('coffee_vip');
  });
});
