import { Hono } from 'hono';
import type { CreateRecurringRuleInput, UpdateRecurringRuleInput } from '../../shared/types';
import {
  createRecurringRule,
  deleteRecurringRule,
  listRecurringRules,
  updateRecurringRule,
} from '../db/recurring';
import { getSettings } from '../db/settings';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { runDueRecurringRules } from '../services/recurring';
import { apiError, readJsonObject } from '../utils/http';

export const recurringRoutes = new Hono<AppEnv>();

recurringRoutes.get('/', requireAuth, async (c) => {
  return c.json({ items: await listRecurringRules(c.env.DB) });
});

recurringRoutes.post('/run-due', requireAuth, async (c) => {
  return c.json(await runDueRecurringRules(c.env.DB));
});

recurringRoutes.post('/', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const settings = await getSettings(c.env.DB);
  const created = await createRecurringRule(
    c.env.DB,
    body as unknown as CreateRecurringRuleInput & Record<string, unknown>,
    settings.currency,
    settings.customCategories,
  );
  return c.json(created, 201);
});

recurringRoutes.patch('/:id', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const settings = await getSettings(c.env.DB);
  const updated = await updateRecurringRule(
    c.env.DB,
    c.req.param('id'),
    body as unknown as UpdateRecurringRuleInput & Record<string, unknown>,
    settings.customCategories,
  );
  return updated ? c.json(updated) : apiError(c, 404, '固定账单规则不存在', 'NOT_FOUND');
});

recurringRoutes.delete('/:id', requireAuth, async (c) => {
  const ok = await deleteRecurringRule(c.env.DB, c.req.param('id'));
  return ok ? c.json({ ok: true as const }) : apiError(c, 404, '固定账单规则不存在', 'NOT_FOUND');
});
