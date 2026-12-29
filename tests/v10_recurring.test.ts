import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { FullBackupPayload, RecurringRuleDTO, RunRecurringResponse } from '../shared/types';
import { exportFullBackup, importFullBackup, validateBackupPayload } from '../src/db/backup';
import type { RecurringRuleRow } from '../src/db/recurring';
import type { AppEnv, Env } from '../src/env';
import workerEntry from '../src/index';
import { recurringRoutes } from '../src/routes/recurring';
import {
  MAX_CATCHUP_PER_RULE,
  buildRecurringDedupKey,
  computeInitialNextRunDate,
  computeNextRunDate,
  runDueRecurringRules,
} from '../src/services/recurring';
import { HttpError, apiError } from '../src/utils/http';

interface StoredTx {
  id: string;
  amount_cents: number;
  type: string;
  category: string;
  merchant: string;
  payment: string;
  to_account: string;
  occurred_at: string;
  remark: string;
  source: string;
  dedup_key: string;
}

function createRecurringMockDb(seedRules: RecurringRuleRow[] = []) {
  const rules = new Map<string, RecurringRuleRow>(seedRules.map((r) => [r.id, { ...r }]));
  const transactions = new Map<string, StoredTx>();
  const dedupKeys = new Set<string>();

  const execStmt = (sql: string, params: unknown[]) => {
    const s = sql.trim().replace(/\s+/g, ' ');
    if (s.startsWith('SELECT key, value FROM settings')) {
      return {
        results: [
          { key: 'currency', value: '"CNY"' },
          { key: 'custom_categories', value: '[]' },
        ],
        meta: { changes: 0 },
      };
    }
    if (s.startsWith('SELECT * FROM recurring_rules WHERE active = 1 AND next_run_date <= ?')) {
      const today = String(params[0]);
      const due = [...rules.values()]
        .filter((r) => r.active === 1 && r.next_run_date <= today)
        .sort((a, b) => a.next_run_date.localeCompare(b.next_run_date));
      return { results: due, meta: { changes: 0 } };
    }
    if (s.startsWith('SELECT * FROM recurring_rules ORDER BY')) {
      return { results: [...rules.values()], meta: { changes: 0 } };
    }
    if (s.startsWith('SELECT * FROM recurring_rules WHERE id = ?')) {
      const r = rules.get(String(params[0]));
      return { results: r ? [r] : [], meta: { changes: 0 } };
    }
    if (s.startsWith('INSERT INTO recurring_rules')) {
      const row: RecurringRuleRow = {
        id: String(params[0]),
        name: String(params[1]),
        type: params[2] as RecurringRuleRow['type'],
        amount_cents: Number(params[3]),
        currency: String(params[4]),
        category: String(params[5]),
        subcategory: String(params[6]),
        merchant: String(params[7]),
        payment: String(params[8]),
        to_account: String(params[9]),
        remark: String(params[10]),
        is_reimbursable: Number(params[11]),
        frequency: params[12] as RecurringRuleRow['frequency'],
        day_of_month: Number(params[13]),
        day_of_week: Number(params[14]),
        month_of_year: Number(params[15]),
        next_run_date: String(params[16]),
        remaining_installments: params[17] as number | null,
        total_installments: params[18] as number | null,
        active: Number(params[19]),
        last_run_date: null,
        created_at: String(params[20]),
        updated_at: String(params[20]),
      };
      rules.set(row.id, row);
      return { results: [row], meta: { changes: 1 } };
    }
    if (s.startsWith('INSERT OR IGNORE INTO recurring_rules')) {
      const id = String(params[0]);
      if (rules.has(id)) return { results: [], meta: { changes: 0 } };
      const row: RecurringRuleRow = {
        id,
        name: String(params[1]),
        type: params[2] as RecurringRuleRow['type'],
        amount_cents: Number(params[3]),
        currency: String(params[4]),
        category: String(params[5]),
        subcategory: String(params[6]),
        merchant: String(params[7]),
        payment: String(params[8]),
        to_account: String(params[9]),
        remark: String(params[10]),
        is_reimbursable: Number(params[11]),
        frequency: params[12] as RecurringRuleRow['frequency'],
        day_of_month: Number(params[13]),
        day_of_week: Number(params[14]),
        month_of_year: Number(params[15]),
        next_run_date: String(params[16]),
        remaining_installments: params[17] as number | null,
        total_installments: params[18] as number | null,
        active: Number(params[19]),
        last_run_date: params[20] as string | null,
        created_at: String(params[21]),
        updated_at: String(params[22]),
      };
      rules.set(id, row);
      return { results: [row], meta: { changes: 1 } };
    }
    if (s.startsWith('UPDATE recurring_rules SET next_run_date = ?1')) {
      const id = String(params[5]);
      const existing = rules.get(id);
      if (!existing) return { results: [], meta: { changes: 0 } };
      existing.next_run_date = String(params[0]);
      existing.remaining_installments = params[1] as number | null;
      existing.active = Number(params[2]);
      existing.last_run_date = params[3] as string | null;
      existing.updated_at = String(params[4]);
      return { results: [existing], meta: { changes: 1 } };
    }
    if (s.startsWith('UPDATE recurring_rules SET ')) {
      const id = String(params[params.length - 1]);
      const existing = rules.get(id);
      if (!existing) return { results: [], meta: { changes: 0 } };
      const setClause = s.slice('UPDATE recurring_rules SET '.length, s.indexOf(' WHERE id = ?'));
      const cols = setClause.split(',').map((p) => p.trim().split('=')[0]!.trim());
      cols.forEach((col, i) => {
        (existing as unknown as Record<string, unknown>)[col] = params[i];
      });
      return { results: [existing], meta: { changes: 1 } };
    }
    if (s.startsWith('DELETE FROM recurring_rules WHERE id = ?')) {
      const ok = rules.delete(String(params[0]));
      return { results: [], meta: { changes: ok ? 1 : 0 } };
    }
    if (s.startsWith('INSERT OR IGNORE INTO transactions')) {
      const id = String(params[0]);
      const dedupKey = String(params[12]);
      if (transactions.has(id) || dedupKeys.has(dedupKey)) {
        return { results: [], meta: { changes: 0 } };
      }
      transactions.set(id, {
        id,
        amount_cents: Number(params[1]),
        type: String(params[3]),
        category: String(params[4]),
        merchant: String(params[6]),
        payment: String(params[7]),
        to_account: String(params[8]),
        occurred_at: String(params[9]),
        remark: String(params[10]),
        source: 'recurring',
        dedup_key: dedupKey,
      });
      dedupKeys.add(dedupKey);
      return { results: [], meta: { changes: 1 } };
    }
    if (s.startsWith('SELECT ')) {
      return { results: [], meta: { changes: 0 } };
    }
    throw new Error(`Unexpected SQL in v10 mock DB: ${s}`);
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

  return { db, rules, transactions, dedupKeys };
}

function makeRuleRow(overrides: Partial<RecurringRuleRow> = {}): RecurringRuleRow {
  return {
    id: 'rec_rent',
    name: '房租',
    type: 'expense',
    amount_cents: 350000,
    currency: 'CNY',
    category: 'housing',
    subcategory: '房租房贷',
    merchant: '房东',
    payment: '招行储蓄卡',
    to_account: '',
    remark: '月付房租',
    is_reimbursable: 0,
    frequency: 'monthly',
    day_of_month: 31,
    day_of_week: 1,
    month_of_year: 1,
    next_run_date: '2026-01-31',
    remaining_installments: null,
    total_installments: null,
    active: 1,
    last_run_date: null,
    created_at: '2026-01-01T00:00:00+08:00',
    updated_at: '2026-01-01T00:00:00+08:00',
    ...overrides,
  };
}

describe('v1.0: recurring schedule date calculation', () => {
  it('clamps month-end dates in Feb (non-leap & leap) and recovers on 31-day months', () => {
    expect(computeNextRunDate('2026-01-31', 'monthly', 31, 1, 1)).toBe('2026-02-28');
    expect(computeNextRunDate('2026-02-28', 'monthly', 31, 1, 1)).toBe('2026-03-31');
    expect(computeNextRunDate('2026-03-31', 'monthly', 31, 1, 1)).toBe('2026-04-30');
    expect(computeNextRunDate('2028-01-31', 'monthly', 31, 1, 1)).toBe('2028-02-29');
    expect(computeNextRunDate('2028-02-29', 'monthly', 31, 1, 1)).toBe('2028-03-31');
    expect(computeNextRunDate('2026-12-15', 'monthly', 15, 1, 1)).toBe('2027-01-15');
  });

  it('advances weekly and yearly schedules accurately including leap day', () => {
    // 2026-12-28 是周一 (dayOfWeek=1)
    expect(computeNextRunDate('2026-12-28', 'weekly', 1, 1, 1)).toBe('2027-01-04');
    expect(computeNextRunDate('2026-12-28', 'weekly', 1, 5, 1)).toBe('2027-01-01');
    // 年付 2 月 29 日在平年回落至 28 日
    expect(computeNextRunDate('2028-02-29', 'yearly', 29, 1, 2)).toBe('2029-02-28');
    expect(computeNextRunDate('2031-02-28', 'yearly', 29, 1, 2)).toBe('2032-02-29');

    expect(computeInitialNextRunDate('2026-02-10', 'monthly', 31, 1, 1)).toBe('2026-02-28');
    expect(computeInitialNextRunDate('2026-02-10', 'monthly', 5, 1, 1)).toBe('2026-03-05');
  });
});

describe('v1.0: runDueRecurringRules execution, installments, catchup & idempotency', () => {
  it('executes installments, appends installment label, auto-deactivates on completion, and deduplicates cleanly', async () => {
    const { db, rules, transactions, dedupKeys } = createRecurringMockDb([
      makeRuleRow({
        id: 'rec_phone',
        name: 'iPhone 分期',
        amount_cents: 80000,
        category: 'shopping',
        merchant: 'Apple Store',
        remark: '24期免息',
        day_of_month: 15,
        next_run_date: '2026-01-15',
        remaining_installments: 2,
        total_installments: 12,
      }),
    ]);

    // 预置 2026-01-15 的 dedup_key 模拟首期已入账，验证幂等跳过 + 自动推进补追第二期并归零停用
    dedupKeys.add(buildRecurringDedupKey('rec_phone', '2026-01-15'));

    const res = await runDueRecurringRules(db, '2026-03-01');
    expect(res.ok).toBe(true);
    expect(res.checked).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.created).toBe(1);

    const createdTx = [...transactions.values()][0]!;
    expect(createdTx.source).toBe('recurring');
    expect(createdTx.occurred_at).toBe('2026-02-15T08:10:00+08:00');
    expect(createdTx.dedup_key).toBe('recurring:rec_phone:2026-02-15');
    expect(createdTx.remark).toBe('24期免息（第 12/12 期）');

    const updatedRule = rules.get('rec_phone')!;
    expect(updatedRule.remaining_installments).toBe(0);
    expect(updatedRule.active).toBe(0);
    expect(updatedRule.last_run_date).toBe('2026-02-15');
    expect(updatedRule.next_run_date).toBe('2026-03-15');

    // 再次执行应不再触发
    const res2 = await runDueRecurringRules(db, '2026-04-01');
    expect(res2).toEqual({ ok: true, checked: 0, created: 0, skipped: 0, createdIds: [] });
  });

  it('caps catch-up per rule at MAX_CATCHUP_PER_RULE (12)', async () => {
    const { db, rules } = createRecurringMockDb([
      makeRuleRow({
        id: 'rec_weekly',
        name: '周定投',
        type: 'transfer',
        category: 'wealth_transfer',
        to_account: '余额宝',
        frequency: 'weekly',
        day_of_week: 1,
        next_run_date: '2025-01-06',
      }),
    ]);

    const res = await runDueRecurringRules(db, '2026-12-28');
    expect(res.created).toBe(MAX_CATCHUP_PER_RULE);
    expect(rules.get('rec_weekly')?.active).toBe(1);
  });

  it('serves /api/recurring CRUD, /run-due and Worker scheduled hook', async () => {
    const { db } = createRecurringMockDb();
    const app = new Hono<AppEnv>();
    app.onError((err, c) => (err instanceof HttpError ? apiError(c, err.status, err.message, err.code) : apiError(c, 500, 'err')));
    app.route('/api/recurring', recurringRoutes);
    const env = { DB: db, API_BEARER_TOKEN: 'test-token-32chars-1234567890abcd' } as unknown as Env;
    const auth = { Authorization: 'Bearer test-token-32chars-1234567890abcd', 'Content-Type': 'application/json' };

    const createRes = await app.request(
      '/api/recurring',
      {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          name: 'iCloud+ 会员',
          amountCents: 2100,
          category: 'sub',
          subcategory: '云存储',
          frequency: 'monthly',
          dayOfMonth: 1,
          nextRunDate: '2026-01-01',
          totalInstallments: 1,
        }),
      },
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as RecurringRuleDTO;
    expect(created.remainingInstallments).toBe(1);
    expect(created.merchant).toBe('iCloud+ 会员');

    const runRes = await app.request('/api/recurring/run-due', { method: 'POST', headers: auth }, env);
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as RunRecurringResponse;
    expect(runBody.created).toBe(1);

    const listRes = await app.request('/api/recurring', { headers: auth }, env);
    const listed = (await listRes.json()) as { items: RecurringRuleDTO[] };
    expect(listed.items[0]?.active).toBe(false);

    // 验证 Worker 默认导出具备 scheduled(event, env, ctx) 入口
    const tasks: Promise<unknown>[] = [];
    await workerEntry.scheduled(
      {} as ScheduledEvent,
      env,
      { waitUntil: (p: Promise<unknown>) => tasks.push(p) } as unknown as ExecutionContext,
    );
    await Promise.all(tasks);

    const delRes = await app.request(`/api/recurring/${created.id}`, { method: 'DELETE', headers: auth }, env);
    expect(delRes.status).toBe(200);
  });
});

describe('v1.0: backward-compatible backup with recurringRules', () => {
  it('validates legacy backup without recurringRules and exports/imports recurringRules idempotently', async () => {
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
    expect(validateBackupPayload(legacy).recurringRules).toEqual([]);

    const { db } = createRecurringMockDb();
    const backupWithRecurring: FullBackupPayload = {
      ...legacy,
      data: {
        ...legacy.data,
        recurringRules: [
          {
            id: 'rec_gym',
            name: '健身月卡',
            type: 'expense',
            amountCents: 19900,
            currency: 'CNY',
            category: 'medical',
            subcategory: '健身',
            merchant: '乐刻健身',
            payment: '微信支付',
            toAccount: '',
            remark: '自动扣费',
            isReimbursable: false,
            frequency: 'monthly',
            dayOfMonth: 10,
            dayOfWeek: 1,
            monthOfYear: 1,
            nextRunDate: '2027-01-10',
            remainingInstallments: null,
            totalInstallments: null,
            active: true,
            lastRunDate: '2026-12-10',
            createdAt: '2026-06-10T00:00:00+08:00',
            updatedAt: '2026-12-10T00:00:00+08:00',
          },
        ],
      },
    };

    const first = await importFullBackup(db, backupWithRecurring);
    expect(first.imported.recurringRules).toBe(1);
    expect(first.skipped.recurringRules).toBe(0);

    const second = await importFullBackup(db, backupWithRecurring);
    expect(second.imported.recurringRules).toBe(0);
    expect(second.skipped.recurringRules).toBe(1);

    const exported = await exportFullBackup(db);
    expect(exported.data.recurringRules).toHaveLength(1);
    expect(exported.data.recurringRules?.[0]?.name).toBe('健身月卡');
  });
});
