import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { deleteRule, listRules } from '../db/rules';
import { getSettings, updateSettings } from '../db/settings';
import { requireAuth } from '../middleware/auth';
import { apiError, readJsonObject } from '../utils/http';

export const accountRoutes = new Hono<AppEnv>();

accountRoutes.get('/rules', requireAuth, async (c) => c.json({ items: await listRules(c.env.DB) }));

accountRoutes.delete('/rules/:id', requireAuth, async (c) => {
  const id = c.req.param('id');
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
    return apiError(c, 400, '规则编号无效', 'INVALID_ID');
  }
  return await deleteRule(c.env.DB, Number(id))
    ? c.json({ ok: true })
    : apiError(c, 404, '规则不存在', 'NOT_FOUND');
});

accountRoutes.get('/settings', requireAuth, async (c) => c.json(await getSettings(c.env.DB)));
accountRoutes.put('/settings', requireAuth, async (c) => {
  const input = await readJsonObject(c);
  return c.json(await updateSettings(c.env.DB, input));
});
