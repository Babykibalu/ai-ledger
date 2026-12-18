import { Hono } from 'hono';
import type { AuthStatusResponse, LoginResponse } from '../../shared/types';
import type { AppEnv } from '../env';
import { checkAuthenticated, sessionSecret, signSessionToken, timingSafeEqual } from '../middleware/auth';
import { readJsonObject } from '../utils/http';

export const authRoutes = new Hono<AppEnv>();

authRoutes.get('/status', async (c) => {
  const body: AuthStatusResponse = {
    authenticated: await checkAuthenticated(c),
    pinConfigured: !!c.env.APP_ACCESS_PIN,
    providers: { gemini: !!c.env.GEMINI_API_KEY, openai: !!c.env.OPENAI_API_KEY },
  };
  return c.json(body);
});

authRoutes.post('/login', async (c) => {
  const body = await readJsonObject(c);
  const pin = typeof body.pin === 'string' ? body.pin.trim() : '';
  if (!c.env.APP_ACCESS_PIN) {
    return c.json({ ok: false, error: '服务端未配置 PIN', message: '服务端未配置 PIN', code: 'PIN_NOT_CONFIGURED' }, 500);
  }
  if (!pin || !timingSafeEqual(pin, c.env.APP_ACCESS_PIN)) {
    // 轻量防爆破：失败固定延迟
    await new Promise((r) => setTimeout(r, 400));
    return c.json({ ok: false, error: 'PIN 错误', message: 'PIN 错误', code: 'INVALID_PIN' }, 401);
  }
  const res: LoginResponse = { ok: true, token: await signSessionToken(sessionSecret(c.env)) };
  return c.json(res);
});
