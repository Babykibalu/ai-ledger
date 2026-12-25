import { Hono } from 'hono';
import type { IngestItemResult, ListTransactionsResponse, TransactionType } from '../../shared/types';
import { upsertRule } from '../db/rules';
import { getSettings } from '../db/settings';
import {
  deleteTransaction,
  getTransaction,
  insertTransaction,
  listTransactions,
  updateTransaction,
} from '../db/transactions';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { normalizeCreateInput, normalizeUpdateInput, TX_TYPES } from '../services/ledger';
import { HttpError, apiError, readJsonObject } from '../utils/http';
import { isValidMonth, isValidYear } from '../utils/time';

export const transactionRoutes = new Hono<AppEnv>();

transactionRoutes.get('/', requireAuth, async (c) => {
  const q = c.req.query();
  if (q.month && !isValidMonth(q.month)) throw new HttpError(400, 'month 格式应为 YYYY-MM', 'INVALID_MONTH');
  if (q.year && !isValidYear(q.year)) throw new HttpError(400, 'year 格式应为 YYYY', 'INVALID_YEAR');
  if (q.type && !TX_TYPES.includes(q.type as TransactionType)) throw new HttpError(400, 'type 非法', 'INVALID_TYPE');
  const limit = Math.min(500, Math.max(1, Number.parseInt(q.limit ?? '50', 10) || 50));
  const offset = Math.max(0, Number.parseInt(q.offset ?? '0', 10) || 0);
  const needsReview = q.needsReview === 'true' || q.needsReview === '1' ? true : q.needsReview === 'false' || q.needsReview === '0' ? false : undefined;
  const isAA = q.isAA === 'true' || q.isAA === '1' ? true : q.isAA === 'false' || q.isAA === '0' ? false : undefined;
  const reimbursable = q.reimbursable === 'pending' || q.reimbursable === 'settled' || q.reimbursable === 'all' ? q.reimbursable : undefined;
  const excludeReimbursable = q.excludeReimbursable === 'true' || q.excludeReimbursable === '1' ? true : undefined;
  const spendingOnly = q.spendingOnly === 'true' || q.spendingOnly === '1' ? true : undefined;
  const res: ListTransactionsResponse = await listTransactions(c.env.DB, {
    month: q.month || undefined,
    year: q.year || undefined,
    type: (q.type as TransactionType) || undefined,
    category: q.category || undefined,
    payment: q.payment?.trim().slice(0, 30) || undefined,
    needsReview,
    isAA,
    reimbursable,
    excludeReimbursable,
    spendingOnly,
    q: q.q?.trim().slice(0, 50) || undefined,
    limit,
    offset,
  });
  return c.json(res);
});

transactionRoutes.post('/', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const settings = await getSettings(c.env.DB);
  const tx = await normalizeCreateInput(body, settings.customCategories, 'manual');
  const r = await insertTransaction(c.env.DB, tx);
  return c.json(r.transaction, r.status === 'created' ? 201 : 200);
});

transactionRoutes.post('/sync', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  if (!Array.isArray(body.items)) throw new HttpError(400, 'items 必须是数组', 'INVALID_ITEMS');
  if (body.items.length > 200) throw new HttpError(400, '单次最多同步 200 条', 'TOO_MANY_ITEMS');
  const settings = await getSettings(c.env.DB);
  const results: IngestItemResult[] = [];
  for (const item of body.items) {
    try {
      const tx = await normalizeCreateInput(item, settings.customCategories, 'offline_sync');
      const r = await insertTransaction(c.env.DB, tx);
      results.push({ status: r.status, transaction: r.transaction });
    } catch (e) {
      results.push({ status: 'error', message: e instanceof HttpError ? e.message : '同步失败' });
    }
  }
  return c.json({ results });
});

transactionRoutes.get('/:id', requireAuth, async (c) => {
  const t = await getTransaction(c.env.DB, c.req.param('id'));
  return t ? c.json(t) : apiError(c, 404, '账单不存在', 'NOT_FOUND');
});

transactionRoutes.patch('/:id', requireAuth, async (c) => {
  const id = c.req.param('id');
  const existing = await getTransaction(c.env.DB, id);
  if (!existing) return apiError(c, 404, '账单不存在', 'NOT_FOUND');
  const body = await readJsonObject(c);
  const settings = await getSettings(c.env.DB);
  const patch = normalizeUpdateInput(body, settings.customCategories);
  const categoryTouched = patch.category !== undefined || patch.subcategory !== undefined;
  if (categoryTouched) {
    patch.needsReview = false;
    patch.confidence = 1;
    const subcategory = patch.subcategory ?? (patch.category && patch.category !== existing.category ? '' : existing.subcategory);
    patch.subcategory = subcategory;
  }
  const updated = await updateTransaction(c.env.DB, id, patch);
  if (updated && categoryTouched) {
    await upsertRule(c.env.DB, updated.merchant, updated.category, updated.subcategory);
  }
  return updated ? c.json(updated) : apiError(c, 404, '账单不存在', 'NOT_FOUND');
});

transactionRoutes.delete('/:id', requireAuth, async (c) => {
  const ok = await deleteTransaction(c.env.DB, c.req.param('id'));
  return ok ? c.json({ ok: true as const }) : apiError(c, 404, '账单不存在', 'NOT_FOUND');
});
