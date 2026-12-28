import { Hono } from 'hono';
import { exportFullBackup, importFullBackup } from '../db/backup';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { readJsonObject } from '../utils/http';
import { shanghaiDay } from '../utils/time';

export const backupRoutes = new Hono<AppEnv>();

backupRoutes.get('/', requireAuth, async (c) => {
  const payload = await exportFullBackup(c.env.DB);
  const filename = `ai-ledger-backup-${shanghaiDay()}.json`;
  return c.body(JSON.stringify(payload, null, 2), 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
  });
});

backupRoutes.post('/import', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const res = await importFullBackup(c.env.DB, body);
  return c.json(res, 200);
});
