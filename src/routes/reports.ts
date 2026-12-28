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

function parseChatBody(body: Record<string, unknown>): {
  month: string;
  message: string;
  history: ChatMessage[];
} {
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
  return { month, message, history };
}

reportRoutes.post('/assistant/chat', requireAuth, async (c) => {
  const { month, message, history } = parseChatBody(await readJsonObject(c));
  const db = c.env.DB;
  const settings = await getSettings(db);
  const [stats, recent] = await Promise.all([
    computeStats(db, month, settings),
    listTransactions(db, { month, offset: 0, limit: 30 }),
  ]);
  const { reply, provider, aiRemaining, links } = await routeChat(c.env, settings, {
    message,
    month,
    history,
    stats,
    recent: recent.items,
    customCategories: settings.customCategories,
    db,
  });
  return c.json({ reply, provider, aiRemaining, ...(links.length ? { links } : {}) });
});

reportRoutes.post('/assistant/chat/stream', requireAuth, async (c) => {
  const { month, message, history } = parseChatBody(await readJsonObject(c));
  const db = c.env.DB;
  const env = c.env;
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // 流已被客户端中止
        }
      };

      try {
        const settings = await getSettings(db);
        const [stats, recent] = await Promise.all([
          computeStats(db, month, settings),
          listTransactions(db, { month, offset: 0, limit: 30 }),
        ]);
        const { reply, provider, aiRemaining, links } = await routeChat(env, settings, {
          message,
          month,
          history,
          stats,
          recent: recent.items,
          customCategories: settings.customCategories,
          db,
          callbacks: {
            onTool: (label) => send('tool', { label }),
            onChunk: (text) => {
              if (text) send('chunk', { text });
            },
          },
        });
        send('done', { reply, provider, aiRemaining, ...(links.length ? { links } : {}) });
      } catch (e) {
        const msg = e instanceof Error ? e.message : '分析失败，请稍后重试';
        send('error', { error: msg, message: msg });
      } finally {
        close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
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
