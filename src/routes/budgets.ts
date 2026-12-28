import { Hono } from 'hono';
import { deleteCategoryBudget, listCategoryBudgets, upsertCategoryBudget } from '../db/budgets';
import { getSettings } from '../db/settings';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { apiError, readJsonObject } from '../utils/http';

export const budgetRoutes = new Hono<AppEnv>();

budgetRoutes.get('/', requireAuth, async (c) => {
  return c.json({ items: await listCategoryBudgets(c.env.DB) });
});

budgetRoutes.put('/:categoryId', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const settings = await getSettings(c.env.DB);
  const saved = await upsertCategoryBudget(
    c.env.DB,
    c.req.param('categoryId'),
    body.monthlyBudgetCents,
    settings.customCategories,
  );
  return c.json(saved);
});

budgetRoutes.delete('/:categoryId', requireAuth, async (c) => {
  const ok = await deleteCategoryBudget(c.env.DB, c.req.param('categoryId'));
  return ok ? c.json({ ok: true as const }) : apiError(c, 404, '该分类预算不存在', 'NOT_FOUND');
});
