import { Hono } from 'hono';
import type { AppEnv } from './env';
import { authRoutes } from './routes/auth';
import { ingestRoutes } from './routes/ingest';
import { transactionRoutes } from './routes/transactions';
import { accountRoutes } from './routes/account';
import { reportRoutes } from './routes/reports';
import { reimbursementRoutes } from './routes/reimbursements';
import { debtRoutes } from './routes/debts';
import { apiError, HttpError } from './utils/http';

const app = new Hono<AppEnv>();

app.use('*', async (c, next) => {
  await next();
  c.header('X-Robots-Tag', 'noindex, nofollow');
});

app.onError((err, c) => {
  if (err instanceof HttpError) return apiError(c, err.status, err.message, err.code);
  console.error('Worker request failed', err);
  return apiError(c, 500, '服务暂不可用', 'INTERNAL_ERROR');
});

app.get('/health', (c) => c.json({ ok: true }));
app.get('/robots.txt', (c) => c.text('User-agent: *\nDisallow: /'));
app.route('/api/auth', authRoutes);
app.route('/api/ingest', ingestRoutes);
app.route('/api/transactions', transactionRoutes);
app.route('/api/reimbursements', reimbursementRoutes);
app.route('/api/debts', debtRoutes);
app.route('/api', accountRoutes);
app.route('/api', reportRoutes);

app.notFound((c) => {
  if (c.req.path === '/api' || c.req.path.startsWith('/api/')) {
    return apiError(c, 404, '接口不存在', 'NOT_FOUND');
  }
  return c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.text('Not Found', 404);
});

export default app;
