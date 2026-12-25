import { Hono } from 'hono';
import type { ReimburseSummaryResponse } from '../../shared/types';
import { MAX_AMOUNT_CENTS } from '../ai/normalize';
import { normalizeOccurredAt } from '../ai/sanitize';
import {
  deleteReimbursePayout,
  getReimbursePayout,
  getReimbursePoolSummary,
  insertReimbursePayout,
  listReimbursePayouts,
  updateReimbursePayout,
  type NewReimbursePayout,
} from '../db/reimbursements';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { HttpError, apiError, readJsonObject } from '../utils/http';
import { nowIso } from '../utils/time';

export const reimbursementRoutes = new Hono<AppEnv>();

function parseAmountCents(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0 || v > MAX_AMOUNT_CENTS) {
    throw new HttpError(400, 'amountCents 必须是正整数（分）', 'INVALID_AMOUNT');
  }
  return v;
}

function parseStr(v: unknown, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new HttpError(400, '字段类型应为字符串', 'INVALID_FIELD');
  return v.trim().slice(0, max);
}

reimbursementRoutes.get('/', requireAuth, async (c) => {
  const limit = Math.min(500, Math.max(1, Number.parseInt(c.req.query('limit') ?? '200', 10) || 200));
  const [summary, payouts] = await Promise.all([
    getReimbursePoolSummary(c.env.DB),
    listReimbursePayouts(c.env.DB, limit),
  ]);
  const res: ReimburseSummaryResponse = { ...summary, payouts };
  return c.json(res);
});

reimbursementRoutes.post('/payouts', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const amountCents = parseAmountCents(body.amountCents);
  const currency = (parseStr(body.currency, 3) || 'CNY').toUpperCase();
  const receivedAt = normalizeOccurredAt(typeof body.receivedAt === 'string' ? body.receivedAt : undefined, nowIso());
  const payment = parseStr(body.payment, 30) || '银行卡';
  const remark = parseStr(body.remark, 200) ?? '';
  const created = await insertReimbursePayout(c.env.DB, {
    id: crypto.randomUUID(),
    amountCents,
    currency,
    receivedAt,
    payment,
    remark,
  });
  return c.json(created, 201);
});

reimbursementRoutes.patch('/payouts/:id', requireAuth, async (c) => {
  const id = c.req.param('id');
  const existing = await getReimbursePayout(c.env.DB, id);
  if (!existing) return apiError(c, 404, '报销到账记录不存在', 'NOT_FOUND');
  const body = await readJsonObject(c);
  const patch: Partial<NewReimbursePayout> = {};
  if (body.amountCents !== undefined) patch.amountCents = parseAmountCents(body.amountCents);
  if (body.currency !== undefined) patch.currency = (parseStr(body.currency, 3) || 'CNY').toUpperCase();
  if (body.receivedAt !== undefined) {
    if (typeof body.receivedAt !== 'string') throw new HttpError(400, 'receivedAt 必须是字符串', 'INVALID_FIELD');
    patch.receivedAt = normalizeOccurredAt(body.receivedAt, nowIso());
  }
  if (body.payment !== undefined) patch.payment = parseStr(body.payment, 30) || '银行卡';
  if (body.remark !== undefined) patch.remark = parseStr(body.remark, 200) ?? '';
  const updated = await updateReimbursePayout(c.env.DB, id, patch);
  return updated ? c.json(updated) : apiError(c, 404, '报销到账记录不存在', 'NOT_FOUND');
});

reimbursementRoutes.delete('/payouts/:id', requireAuth, async (c) => {
  const ok = await deleteReimbursePayout(c.env.DB, c.req.param('id'));
  return ok ? c.json({ ok: true as const }) : apiError(c, 404, '报销到账记录不存在', 'NOT_FOUND');
});
