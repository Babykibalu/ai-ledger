import { Hono } from 'hono';
import type { AuthStatusResponse, LoginResponse } from '../../shared/types';
import type { AppEnv } from '../env';
import { checkAuthenticated, sessionSecret, signSessionToken, timingSafeEqual } from '../middleware/auth';
import { checkLoginLock, clearLoginFailures, getClientIp, recordLoginFailure } from '../middleware/authRateLimit';
import { readJsonObject } from '../utils/http';

export const authRoutes = new Hono<AppEnv>();

authRoutes.get('/status', async (c) => {
  const authenticated = await checkAuthenticated(c);
  const body: AuthStatusResponse = {
    authenticated,
    pinConfigured: !!c.env.APP_ACCESS_PIN,
    providers: authenticated
      ? { gemini: !!c.env.GEMINI_API_KEY, openai: !!c.env.OPENAI_API_KEY }
      : { gemini: false, openai: false },
  };
  return c.json(body);
});

authRoutes.post('/login', async (c) => {
  const ip = getClientIp(c);
  const lock = await checkLoginLock(c.env.DB, ip);
  if (lock.locked) {
    c.header('Retry-After', String(lock.retryAfterSec));
    const msg = `尝试次数过多，请 ${lock.retryAfterSec} 秒后再试`;
    return c.json(
      { ok: false, error: msg, message: msg, code: 'TOO_MANY_ATTEMPTS', retryAfterSec: lock.retryAfterSec },
      429,
    );
  }

  const body = await readJsonObject(c);
  const pin = typeof body.pin === 'string' ? body.pin.trim() : '';
  if (!c.env.APP_ACCESS_PIN) {
    return c.json({ ok: false, error: '服务端未配置 PIN', message: '服务端未配置 PIN', code: 'PIN_NOT_CONFIGURED' }, 500);
  }
  if (!pin || !timingSafeEqual(pin, c.env.APP_ACCESS_PIN)) {
    const fail = await recordLoginFailure(c.env.DB, ip);
    // 防爆破：失败固定延迟 + 阶梯锁定
    await new Promise((r) => setTimeout(r, 400));
    if (fail.locked) {
      c.header('Retry-After', String(fail.retryAfterSec));
      const msg = `PIN 连续错误过多，请 ${fail.retryAfterSec} 秒后再试`;
      return c.json(
        { ok: false, error: msg, message: msg, code: 'TOO_MANY_ATTEMPTS', retryAfterSec: fail.retryAfterSec },
        429,
      );
    }
    return c.json({ ok: false, error: 'PIN 错误', message: 'PIN 错误', code: 'INVALID_PIN' }, 401);
  }

  await clearLoginFailures(c.env.DB, ip);
  const res: LoginResponse = { ok: true, token: await signSessionToken(sessionSecret(c.env)) };
  return c.json(res);
});
