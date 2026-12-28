import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { commitBillImportRows, parseBillImportRows } from '../services/billImport';
import { readJsonObject } from '../utils/http';

export const importRoutes = new Hono<AppEnv>();

importRoutes.post('/parse', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  return c.json(await parseBillImportRows(c.env, body.rows));
});

importRoutes.post('/commit', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  return c.json(await commitBillImportRows(c.env.DB, body.items));
});
