import { Hono } from 'hono';
import type { ChatMessage } from '../ai/interface';
import { routeChat } from '../ai/router';
import { sanitizeText } from '../ai/sanitize';
import { getSettings } from '../db/settings';
import { listTransactions, transactionsInRange } from '../db/transactions';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { computeStats, computeSubscriptions, computeYearlyStats } from '../services/stats';
import { HttpError, readJsonObject } from '../utils/http';
import { currentMonth, currentYear, isValidMonth, isValidYear, monthRange, yearRange } from '../utils/time';

export const reportRoutes = new Hono<AppEnv>();

function checkedMonth(value: unknown = currentMonth()) {
  if (!isValidMonth(value)) throw new HttpError(400, 'month 格式应为 YYYY-MM', 'INVALID_MONTH');
  return value;
}

function checkedYear(value: unknown = currentYear()) {
  if (!isValidYear(value)) throw new HttpError(400, 'year 格式应为 YYYY', 'INVALID_YEAR');
  return value;
}

function parseBoolQuery(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

reportRoutes.get('/stats', requireAuth, async (c) =>
  c.json(await computeStats(
    c.env.DB,
    checkedMonth(c.req.query('month')),
    undefined,
    new Date(),
    parseBoolQuery(c.req.query('excludeReimbursable')),
  )));

reportRoutes.get('/stats/year', requireAuth, async (c) =>
  c.json(await computeYearlyStats(
    c.env.DB,
    checkedYear(c.req.query('year')),
    undefined,
    new Date(),
    parseBoolQuery(c.req.query('excludeReimbursable')),
  )));

reportRoutes.get('/subscriptions', requireAuth, async (c) =>
  c.json({ items: await computeSubscriptions(c.env.DB) }));

function chatText(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, '消息不能为空', 'INVALID_MESSAGE');
  return sanitizeText(value.slice(0, 4000));
}

reportRoutes.post('/assistant/chat', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const month = checkedMonth(body.month);
  const message = chatText(body.message);
  if (body.history !== undefined && !Array.isArray(body.history)) {
    throw new HttpError(400, 'history 必须是数组', 'INVALID_HISTORY');
  }
  const history: ChatMessage[] = (body.history ?? []).slice(-12).map((item) => {
    if (item?.role !== 'user' && item?.role !== 'assistant') {
      throw new HttpError(400, '历史消息角色无效', 'INVALID_HISTORY');
    }
    return { role: item.role, content: chatText(item.content) };
  });
  const db = c.env.DB;
  const settings = await getSettings(db);
  const [stats, recent] = await Promise.all([
    computeStats(db, month, settings),
    listTransactions(db, { month, offset: 0, limit: 30 }),
  ]);
  const { reply, provider, aiRemaining } = await routeChat(c.env, settings, {
    message, month, history, stats, recent: recent.items, customCategories: settings.customCategories,
  });
  return c.json({ reply, provider, aiRemaining });
});

function csvCell(value: string | number) {
  // 防止表格软件将用户输入解释为公式。
  const s = String(value).replace(/^(?=\s*[=+@-])/, "'");
  return '"' + s.replace(/"/g, '""') + '"';
}

reportRoutes.get('/export', requireAuth, async (c) => {
  const yearParam = c.req.query('year');
  const label = yearParam !== undefined ? checkedYear(yearParam) : checkedMonth(c.req.query('month'));
  const { start, end } = yearParam !== undefined ? yearRange(label) : monthRange(label);
  const items = await transactionsInRange(c.env.DB, start, end);
  const rows = items.map((t) => [
    t.occurredAt, t.type, t.amountCents, t.currency, t.category, t.subcategory,
    t.merchant, t.payment, t.remark, t.source, +t.needsReview, +t.isAA, +t.aaSettled, +t.isReimbursable, +t.reimburseSettled,
  ].map(csvCell).join(','));
  rows.unshift('时间,类型,金额(分),币种,分类,子分类,商户,支付方式,备注,来源,待审核,AA,已结清,可报销,已报销');
  return c.body('\uFEFF' + rows.join('\r\n') + '\r\n', 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="ledger-' + label + '.csv"',
  });
});
