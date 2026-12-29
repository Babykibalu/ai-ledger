import { Hono } from 'hono';
import type { AppEnv, Env } from './env';
import { authRoutes } from './routes/auth';
import { accountsRoutes } from './routes/accounts';
import { backupRoutes } from './routes/backup';
import { budgetRoutes } from './routes/budgets';
import { importRoutes } from './routes/import';
import { ingestRoutes } from './routes/ingest';
import { recurringRoutes } from './routes/recurring';
import { transactionRoutes } from './routes/transactions';
import { accountRoutes } from './routes/account';
import { reportRoutes } from './routes/reports';
import { reimbursementRoutes } from './routes/reimbursements';
import { debtRoutes } from './routes/debts';
import { runDueRecurringRules } from './services/recurring';
import { apiError, HttpError } from './utils/http';

const app = new Hono<AppEnv>();

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

app.use('*', async (c, next) => {
  await next();
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  c.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
});

app.onError((err, c) => {
  if (err instanceof HttpError) return apiError(c, err.status, err.message, err.code);
  console.error('Worker request failed', err);
  return apiError(c, 500, '服务暂不可用', 'INTERNAL_ERROR');
});

app.get('/health', (c) => c.json({ ok: true }));
app.get('/robots.txt', (c) => c.text('User-agent: *\nDisallow: /'));
app.route('/api/auth', authRoutes);
app.route('/api/accounts', accountsRoutes);
app.route('/api/budgets', budgetRoutes);
app.route('/api/backup', backupRoutes);
app.route('/api/import', importRoutes);
app.route('/api/ingest', ingestRoutes);
app.route('/api/recurring', recurringRoutes);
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

export { app };

export default {
  fetch: app.fetch,
  request: app.request.bind(app),
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runDueRecurringRules(env.DB).catch((err) => {
        console.error('Worker scheduled recurring run failed', err);
      }),
    );
  },
};
