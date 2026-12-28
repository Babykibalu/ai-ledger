import { Hono } from 'hono';
import type { CreateAccountInput, UpdateAccountInput } from '../../shared/types';
import {
  createAccount,
  deleteAccount,
  getAccountsSummary,
  syncAccountsFromHistory,
  updateAccount,
} from '../db/accounts';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { apiError, readJsonObject } from '../utils/http';

export const accountsRoutes = new Hono<AppEnv>();

accountsRoutes.get('/', requireAuth, async (c) => {
  return c.json(await getAccountsSummary(c.env.DB));
});

accountsRoutes.post('/sync-from-history', requireAuth, async (c) => {
  return c.json(await syncAccountsFromHistory(c.env.DB));
});

accountsRoutes.post('/', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const created = await createAccount(c.env.DB, body as unknown as CreateAccountInput & Record<string, unknown>);
  return c.json(created, 201);
});

accountsRoutes.patch('/:id', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const updated = await updateAccount(
    c.env.DB,
    c.req.param('id'),
    body as unknown as UpdateAccountInput & Record<string, unknown>,
  );
  return updated ? c.json(updated) : apiError(c, 404, '账户不存在', 'NOT_FOUND');
});

accountsRoutes.delete('/:id', requireAuth, async (c) => {
  const ok = await deleteAccount(c.env.DB, c.req.param('id'));
  return ok ? c.json({ ok: true as const }) : apiError(c, 404, '账户不存在', 'NOT_FOUND');
});
