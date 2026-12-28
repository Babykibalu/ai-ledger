import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type {
  BillImportCommitResponse,
  BillImportParseResponse,
  BillImportRawRow,
  UndoLatestResponse,
} from '../shared/types';
import { computeDedupKey } from '../src/ai/sanitize';
import type { AppEnv, Env } from '../src/env';
import { importRoutes } from '../src/routes/import';
import {
  parseUndoWindowMinutes,
  transactionRoutes,
  undoLatestTransaction,
} from '../src/routes/transactions';
import {
  FUZZY_DEDUP_WINDOW_MS,
  commitBillImportRows,
  detectImportDuplicate,
  parseBillImportRows,
} from '../src/services/billImport';
import { HttpError, apiError } from '../src/utils/http';
import { toShanghaiIso } from '../src/utils/time';

interface MockTxRow {
  id: string;
  amount_cents: number;
  currency: string;
  type: 'expense' | 'income' | 'transfer' | 'refund';
  category: string;
  subcategory: string;
  merchant: string;
  payment: string;
  occurred_at: string;
  remark: string;
  source: string;
  confidence: number;
  needs_review: number;
  is_aa: number;
  aa_settled: number;
  is_reimbursable: number;
  reimburse_settled: number;
  dedup_key: string | null;
  raw_summary: string;
  created_at: string;
  updated_at: string;
}

interface MockRuleRow {
  id: number;
  merchant_pattern: string;
  category: string;
  subcategory: string;
  hit_count: number;
  updated_at: string;
}

function createV05MockDb(seed?: { transactions?: MockTxRow[]; rules?: MockRuleRow[] }) {
  const transactions = new Map<string, MockTxRow>();
  const dedupKeys = new Set<string>();
  for (const tx of seed?.transactions ?? []) {
    transactions.set(tx.id, tx);
    if (tx.dedup_key) dedupKeys.add(tx.dedup_key);
  }
  const rules: MockRuleRow[] = [...(seed?.rules ?? [])];

  const execStmt = (sql: string, params: unknown[]) => {
    const s = sql.trim().replace(/\s+/g, ' ');
    if (s.startsWith('SELECT * FROM transactions ORDER BY created_at DESC LIMIT 1')) {
      const sorted = [...transactions.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
      return { results: sorted.slice(0, 1), meta: { changes: 0 } };
    }
    if (s.startsWith('DELETE FROM transactions WHERE id = ?')) {
      const id = String(params[0]);
      const existed = transactions.delete(id);
      return { results: [], meta: { changes: existed ? 1 : 0 } };
    }
    if (s.startsWith('SELECT key, value FROM settings')) {
      return {
        results: [
          { key: 'theme', value: '"apple"' },
          { key: 'monthly_budget_cents', value: '400000' },
          { key: 'currency', value: '"CNY"' },
          { key: 'ai_provider', value: '"fallback"' },
          { key: 'custom_categories', value: '[]' },
        ],
        meta: { changes: 0 },
      };
    }
    if (s.startsWith('SELECT * FROM merchant_rules')) {
      return { results: rules, meta: { changes: 0 } };
    }
    if (s.startsWith('SELECT count FROM ai_usage_daily')) {
      return { results: [{ count: 3 }], meta: { changes: 0 } };
    }
    if (s.startsWith('SELECT amount_cents, type, occurred_at, dedup_key FROM transactions WHERE occurred_at >= ?1 AND occurred_at <= ?2')) {
      const start = String(params[0]);
      const end = String(params[1]);
      const matched = [...transactions.values()]
        .filter((t) => t.occurred_at >= start && t.occurred_at <= end)
        .map((t) => ({
          amount_cents: t.amount_cents,
          type: t.type,
          occurred_at: t.occurred_at,
          dedup_key: t.dedup_key,
        }));
      return { results: matched, meta: { changes: 0 } };
    }
    if (s.startsWith('INSERT OR IGNORE INTO transactions')) {
      const id = String(params[0]);
      const dedupKey = params[11] === null ? null : String(params[11]);
      if (transactions.has(id) || (dedupKey && dedupKeys.has(dedupKey))) {
        return { results: [], meta: { changes: 0 } };
      }
      transactions.set(id, {
        id,
        amount_cents: Number(params[1]),
        currency: String(params[2]),
        type: params[3] as MockTxRow['type'],
        category: String(params[4]),
        subcategory: String(params[5]),
        merchant: String(params[6]),
        payment: String(params[7]),
        occurred_at: String(params[8]),
        remark: String(params[9]),
        source: 'csv_import',
        confidence: 1.0,
        needs_review: 0,
        is_aa: 0,
        aa_settled: 0,
        is_reimbursable: Number(params[10]),
        reimburse_settled: 0,
        dedup_key: dedupKey,
        raw_summary: String(params[12]),
        created_at: String(params[13]),
        updated_at: String(params[13]),
      });
      if (dedupKey) dedupKeys.add(dedupKey);
      return { results: [], meta: { changes: 1 } };
    }
    throw new Error(`Unexpected SQL in v05 mock DB: ${s}`);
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

  return { db, transactions };
}

function makeTxRow(overrides: Partial<MockTxRow> = {}): MockTxRow {
  return {
    id: 'tx-1',
    amount_cents: 2800,
    currency: 'CNY',
    type: 'expense',
    category: 'food',
    subcategory: '午餐',
    merchant: '瑞幸咖啡',
    payment: '微信支付',
    occurred_at: '2026-12-28T12:00:00+08:00',
    remark: '',
    source: 'shortcut_ocr',
    confidence: 1,
    needs_review: 0,
    is_aa: 0,
    aa_settled: 0,
    is_reimbursable: 0,
    reimburse_settled: 0,
    dedup_key: 'dk-1',
    raw_summary: '',
    created_at: '2026-12-28T12:00:00+08:00',
    updated_at: '2026-12-28T12:00:00+08:00',
    ...overrides,
  };
}

describe('v0.5: DELETE /api/transactions/latest undo window', () => {
  it('validates windowMinutes strictly in 1..30 range', () => {
    expect(parseUndoWindowMinutes(undefined)).toBe(10);
    expect(parseUndoWindowMinutes('')).toBe(10);
    expect(parseUndoWindowMinutes('1')).toBe(1);
    expect(parseUndoWindowMinutes('30')).toBe(30);
    expect(() => parseUndoWindowMinutes('0')).toThrow(HttpError);
    expect(() => parseUndoWindowMinutes('31')).toThrow(HttpError);
    expect(() => parseUndoWindowMinutes('abc')).toThrow(HttpError);
  });

  it('deletes the most recently created transaction within window and rejects expired ones', async () => {
    const now = new Date('2026-12-28T12:15:00+08:00');
    const { db, transactions } = createV05MockDb({
      transactions: [
        makeTxRow({ id: 'old-tx', merchant: '旧账单', created_at: '2026-12-28T11:00:00+08:00' }),
        makeTxRow({ id: 'recent-tx', merchant: '霸王茶姬', amount_cents: 1990, created_at: '2026-12-28T12:08:00+08:00' }),
      ],
    });

    const okRes = await undoLatestTransaction(db, 10, now);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.data.deleted.id).toBe('recent-tx');
      expect(okRes.data.summary).toBe('已撤销：霸王茶姬 ¥19.90');
    }
    expect(transactions.has('recent-tx')).toBe(false);
    expect(transactions.has('old-tx')).toBe(true);

    // 剩余的 old-tx 超过 10 分钟窗口，应拒绝撤销
    const expired = await undoLatestTransaction(db, 10, now);
    expect(expired.ok).toBe(false);
    if (!expired.ok) {
      expect(expired.code).toBe('UNDO_WINDOW_EXPIRED');
    }
  });

  it('matches DELETE /latest before DELETE /:id via HTTP route', async () => {
    const recentCreated = toShanghaiIso(new Date(Date.now() - 2 * 60_000));
    const { db, transactions } = createV05MockDb({
      transactions: [makeTxRow({ id: 'real-uuid-1', merchant: '肯德基', amount_cents: 4500, created_at: recentCreated })],
    });

    const app = new Hono<AppEnv>();
    app.onError((err, c) => (err instanceof HttpError ? apiError(c, err.status, err.message, err.code) : apiError(c, 500, 'err')));
    app.route('/api/transactions', transactionRoutes);

    const env = { DB: db, API_BEARER_TOKEN: 'test-token-32chars-1234567890abcd' } as unknown as Env;
    const auth = { Authorization: 'Bearer test-token-32chars-1234567890abcd' };

    const unauth = await app.request('/api/transactions/latest', { method: 'DELETE' }, env);
    expect(unauth.status).toBe(401);

    const res = await app.request('/api/transactions/latest?windowMinutes=10', { method: 'DELETE', headers: auth }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as UndoLatestResponse;
    expect(body.ok).toBe(true);
    expect(body.deleted.id).toBe('real-uuid-1');
    expect(body.summary).toContain('肯德基');
    expect(transactions.size).toBe(0);

    // 再次撤销应返回 404
    const emptyRes = await app.request('/api/transactions/latest', { method: 'DELETE', headers: auth }, env);
    expect(emptyRes.status).toBe(404);
  });
});

describe('v0.5: CSV bill import dedup, classification & commit', () => {
  it('detects exact dedupKey, ±3min same-amount same-type fuzzy dup, and in-batch dup', () => {
    const baseMs = Date.parse('2026-12-28T12:00:00+08:00');
    const existingKeys = new Set(['exact-key']);
    const existingFingerprints = [
      { amountCents: 3200, type: 'expense' as const, occurredAtMs: baseMs, dedupKey: 'other-key' },
    ];
    const batchSeen = new Set<string>();

    // 1. 精确 dedupKey 命中
    expect(
      detectImportDuplicate(
        { amountCents: 1000, type: 'expense', occurredAtMs: baseMs, dedupKey: 'exact-key' },
        existingKeys,
        existingFingerprints,
        batchSeen,
      ),
    ).toEqual({ isDuplicate: true, duplicateReason: '账本已有相同流水' });

    // 2. ±3 分钟内同额同类型（即使商户名/dedupKey 不同）命中模糊去重
    expect(
      detectImportDuplicate(
        { amountCents: 3200, type: 'expense', occurredAtMs: baseMs + FUZZY_DEDUP_WINDOW_MS, dedupKey: 'fuzzy-key-1' },
        existingKeys,
        existingFingerprints,
        batchSeen,
      ),
    ).toEqual({ isDuplicate: true, duplicateReason: '账本 3 分钟内有同额同类型记录' });

    // 3. 超出 3 分钟（+181 秒）或类型不同，不算重复
    expect(
      detectImportDuplicate(
        { amountCents: 3200, type: 'expense', occurredAtMs: baseMs + FUZZY_DEDUP_WINDOW_MS + 1000, dedupKey: 'outside-window' },
        existingKeys,
        existingFingerprints,
        batchSeen,
      ).isDuplicate,
    ).toBe(false);
    expect(
      detectImportDuplicate(
        { amountCents: 3200, type: 'refund', occurredAtMs: baseMs, dedupKey: 'diff-type' },
        existingKeys,
        existingFingerprints,
        batchSeen,
      ).isDuplicate,
    ).toBe(false);

    // 4. 批内重复（同 dedupKey 第二次出现）
    expect(
      detectImportDuplicate(
        { amountCents: 3200, type: 'expense', occurredAtMs: baseMs + FUZZY_DEDUP_WINDOW_MS + 1000, dedupKey: 'outside-window' },
        existingKeys,
        existingFingerprints,
        batchSeen,
      ),
    ).toEqual({ isDuplicate: true, duplicateReason: '导入文件内重复' });
  });

  it('parses CSV rows with merchant_rules priority, ±3min fuzzy dedup, and commits idempotently via routes', async () => {
    const existingDedup = await computeDedupKey(1990, '瑞幸咖啡', '2026-12-20T09:00:00+08:00');
    const { db, transactions } = createV05MockDb({
      transactions: [
        makeTxRow({
          id: 'existing-1',
          merchant: '瑞幸咖啡',
          amount_cents: 1990,
          occurred_at: '2026-12-20T09:00:00+08:00',
          dedup_key: existingDedup,
        }),
        makeTxRow({
          id: 'existing-2',
          merchant: '滴滴出行',
          amount_cents: 4200,
          occurred_at: '2026-12-20T18:00:00+08:00',
          dedup_key: 'dk-existing-2',
        }),
      ],
      rules: [
        {
          id: 1,
          merchant_pattern: '楼下老王',
          category: 'food',
          subcategory: '水果零食',
          hit_count: 5,
          updated_at: '2026-12-10T10:00:00+08:00',
        },
      ],
    });

    const rows: BillImportRawRow[] = [
      // 命中用户私有规则
      {
        occurredAt: '2026-12-21T10:30:00+08:00',
        type: 'expense',
        amountCents: 3500,
        merchant: '楼下老王（新天地店）',
        payment: '微信零钱',
        remark: '买水果 可报销',
        platform: 'wechat',
      },
      // 账本 ±3 分钟同额同类型模糊重复（商户名不同但 2 分钟内同额）
      {
        occurredAt: '2026-12-20T18:02:00+08:00',
        type: 'expense',
        amountCents: 4200,
        merchant: '高德打车订单',
        payment: '支付宝',
        platform: 'alipay',
      },
      // 未知商户（无 Key 时平滑回落 other）
      {
        occurredAt: '2026-12-21T15:00:00+08:00',
        type: 'expense',
        amountCents: 8800,
        merchant: '神秘手作工坊',
        payment: '微信支付',
        platform: 'wechat',
      },
    ];

    const env = { DB: db, API_BEARER_TOKEN: 'test-token-32chars-1234567890abcd' } as unknown as Env;
    const parsed = await parseBillImportRows(env, rows);
    expect(parsed.stats.total).toBe(3);
    expect(parsed.stats.ruleMatchedCount).toBe(1);
    expect(parsed.stats.duplicateCount).toBe(1);
    expect(parsed.items[0]).toMatchObject({
      category: 'food',
      subcategory: '水果零食',
      ruleMatched: true,
      isDuplicate: false,
    });
    expect(parsed.items[1]).toMatchObject({
      isDuplicate: true,
      duplicateReason: '账本 3 分钟内有同额同类型记录',
    });
    expect(parsed.items[2]!.category).toBe('other');

    // 通过 HTTP 路由提交非重复项
    const app = new Hono<AppEnv>();
    app.onError((err, c) => (err instanceof HttpError ? apiError(c, err.status, err.message, err.code) : apiError(c, 500, 'err')));
    app.route('/api/import', importRoutes);

    const auth = { Authorization: 'Bearer test-token-32chars-1234567890abcd', 'Content-Type': 'application/json' };
    const toCommit = parsed.items.filter((i) => !i.isDuplicate);
    const res1 = await app.request(
      '/api/import/commit',
      { method: 'POST', headers: auth, body: JSON.stringify({ items: toCommit }) },
      env,
    );
    expect(res1.status).toBe(200);
    expect((await res1.json()) as BillImportCommitResponse).toEqual({ ok: true, imported: 2, skipped: 0 });

    // 验证 source='csv_import' 及备注触发可报销
    const inserted = [...transactions.values()].filter((t) => t.source === 'csv_import');
    expect(inserted).toHaveLength(2);
    expect(inserted.find((t) => t.merchant === '楼下老王')?.is_reimbursable).toBe(1);

    // 重复提交完全幂等跳过
    const res2 = await commitBillImportRows(db, toCommit);
    expect(res2).toEqual({ ok: true, imported: 0, skipped: 2 });

    // 超过 300 条上限抛 400
    const tooMany = Array.from({ length: 301 }, () => rows[0]);
    const overRes = await app.request(
      '/api/import/parse',
      { method: 'POST', headers: auth, body: JSON.stringify({ rows: tooMany }) },
      env,
    );
    expect(overRes.status).toBe(400);

    // 路由 /parse 返回完整 BillImportParseResponse
    const parseHttpRes = await app.request(
      '/api/import/parse',
      { method: 'POST', headers: auth, body: JSON.stringify({ rows: [rows[0]] }) },
      env,
    );
    expect(parseHttpRes.status).toBe(200);
    const parseHttpBody = (await parseHttpRes.json()) as BillImportParseResponse;
    expect(parseHttpBody.items).toHaveLength(1);
    expect(parseHttpBody.items[0]!.isDuplicate).toBe(true);
  });
});
