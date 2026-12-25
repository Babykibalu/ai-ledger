import { Hono } from 'hono';
import type { DebtDirection } from '../../shared/types';
import { MAX_AMOUNT_CENTS } from '../ai/normalize';
import { normalizeOccurredAt } from '../ai/sanitize';
import {
  deleteDebtRecord,
  getDebtRecord,
  getDebtSummary,
  insertDebtRecord,
  updateDebtRecord,
  type NewDebtRecord,
} from '../db/debts';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { HttpError, apiError, readJsonObject } from '../utils/http';
import { nowIso } from '../utils/time';

export const debtRoutes = new Hono<AppEnv>();

const VALID_DIRECTIONS: readonly DebtDirection[] = ['lend', 'repay', 'borrow', 'return'];

function parseAmountCents(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0 || v > MAX_AMOUNT_CENTS) {
    throw new HttpError(400, 'amountCents 必须是正整数（分）', 'INVALID_AMOUNT');
  }
  return v;
}

function parseDirection(v: unknown): DebtDirection {
  if (!VALID_DIRECTIONS.includes(v as DebtDirection)) {
    throw new HttpError(400, `direction 只能是 ${VALID_DIRECTIONS.join('/')}`, 'INVALID_DIRECTION');
  }
  return v as DebtDirection;
}

function parseStr(v: unknown, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new HttpError(400, '字段类型应为字符串', 'INVALID_FIELD');
  return v.trim().slice(0, max);
}

debtRoutes.get('/', requireAuth, async (c) => {
  const limit = Math.min(500, Math.max(1, Number.parseInt(c.req.query('limit') ?? '300', 10) || 300));
  return c.json(await getDebtSummary(c.env.DB, limit));
});

debtRoutes.post('/records', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const person = parseStr(body.person, 30);
  if (!person) throw new HttpError(400, '往来对象姓名必填', 'INVALID_PERSON');
  const direction = parseDirection(body.direction);
  const amountCents = parseAmountCents(body.amountCents);
  const currency = (parseStr(body.currency, 3) || 'CNY').toUpperCase();
  const occurredAt = normalizeOccurredAt(typeof body.occurredAt === 'string' ? body.occurredAt : undefined, nowIso());
  const payment = parseStr(body.payment, 30) || '微信支付';
  const remark = parseStr(body.remark, 200) ?? '';
  const created = await insertDebtRecord(c.env.DB, {
    id: crypto.randomUUID(),
    person,
    direction,
    amountCents,
    currency,
    occurredAt,
    payment,
    remark,
  });
  return c.json(created, 201);
});

debtRoutes.patch('/records/:id', requireAuth, async (c) => {
  const id = c.req.param('id');
  const existing = await getDebtRecord(c.env.DB, id);
  if (!existing) return apiError(c, 404, '借还记录不存在', 'NOT_FOUND');
  const body = await readJsonObject(c);
  const patch: Partial<NewDebtRecord> = {};
  if (body.person !== undefined) {
    const person = parseStr(body.person, 30);
    if (!person) throw new HttpError(400, '往来对象姓名不能为空', 'INVALID_PERSON');
    patch.person = person;
  }
  if (body.direction !== undefined) patch.direction = parseDirection(body.direction);
  if (body.amountCents !== undefined) patch.amountCents = parseAmountCents(body.amountCents);
  if (body.currency !== undefined) patch.currency = (parseStr(body.currency, 3) || 'CNY').toUpperCase();
  if (body.occurredAt !== undefined) {
    if (typeof body.occurredAt !== 'string') throw new HttpError(400, 'occurredAt 必须是字符串', 'INVALID_FIELD');
    patch.occurredAt = normalizeOccurredAt(body.occurredAt, nowIso());
  }
  if (body.payment !== undefined) patch.payment = parseStr(body.payment, 30) || '微信支付';
  if (body.remark !== undefined) patch.remark = parseStr(body.remark, 200) ?? '';
  const updated = await updateDebtRecord(c.env.DB, id, patch);
  return updated ? c.json(updated) : apiError(c, 404, '借还记录不存在', 'NOT_FOUND');
});

debtRoutes.delete('/records/:id', requireAuth, async (c) => {
  const ok = await deleteDebtRecord(c.env.DB, c.req.param('id'));
  return ok ? c.json({ ok: true as const }) : apiError(c, 404, '借还记录不存在', 'NOT_FOUND');
});
