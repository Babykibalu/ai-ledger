import { Hono } from 'hono';
import type { AuthStatusResponse, LoginResponse } from '../../shared/types';
import type { AppEnv } from '../env';
import {
  buildSessionCookie,
  checkAuthenticated,
  clearSessionCookie,
  isHttpsRequest,
  requireAuth,
  sessionSecret,
  signSessionToken,
  timingSafeEqual,
} from '../middleware/auth';
import { checkLoginLock, clearLoginFailures, getClientIp, recordLoginFailure } from '../middleware/authRateLimit';
import {
  b64urlEncode,
  createWebAuthnChallenge,
  deletePasskeyCredential,
  hasPasskeys,
  listPasskeyCredentials,
  listPasskeyRows,
  parseTransports,
  resolveRpContext,
  verifyAndSavePasskeyRegistration,
  verifyPasskeyLogin,
} from '../middleware/webauthn';
import { apiError, HttpError, readJsonObject } from '../utils/http';

export const authRoutes = new Hono<AppEnv>();

const OWNER_USER_ID = b64urlEncode(new TextEncoder().encode('ai-ledger-owner'));

authRoutes.get('/status', async (c) => {
  const [authenticated, passkeysConfigured] = await Promise.all([
    checkAuthenticated(c),
    hasPasskeys(c.env.DB),
  ]);
  const body: AuthStatusResponse = {
    authenticated,
    pinConfigured: !!c.env.APP_ACCESS_PIN,
    passkeysConfigured,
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
  const token = await signSessionToken(sessionSecret(c.env));
  c.header('Set-Cookie', buildSessionCookie(token, isHttpsRequest(c)));
  const res: LoginResponse = { ok: true, token };
  return c.json(res);
});

authRoutes.post('/logout', (c) => {
  c.header('Set-Cookie', clearSessionCookie(isHttpsRequest(c)));
  return c.json({ ok: true as const });
});

authRoutes.get('/passkeys', requireAuth, async (c) => {
  const items = await listPasskeyCredentials(c.env.DB);
  return c.json({ items });
});

authRoutes.delete('/passkeys/:id', requireAuth, async (c) => {
  const id = c.req.param('id').trim();
  if (!id) return apiError(c, 400, '通行密钥编号无效', 'INVALID_ID');
  const ok = await deletePasskeyCredential(c.env.DB, id);
  return ok ? c.json({ ok: true as const }) : apiError(c, 404, '通行密钥不存在', 'NOT_FOUND');
});

authRoutes.post('/passkey/register/options', requireAuth, async (c) => {
  const { rpId } = resolveRpContext(c.req.url, c.req.header('Origin'));
  const [challenge, existing] = await Promise.all([
    createWebAuthnChallenge(c.env.DB, 'register'),
    listPasskeyRows(c.env.DB),
  ]);
  return c.json({
    challenge,
    rp: { name: 'AI 记账', id: rpId },
    user: {
      id: OWNER_USER_ID,
      name: 'owner@ai-ledger',
      displayName: '账本主人',
    },
    pubKeyCredParams: [
      { type: 'public-key', alg: -7 },
      { type: 'public-key', alg: -257 },
    ],
    timeout: 60_000,
    attestation: 'none',
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'required',
    },
    excludeCredentials: existing.map((row) => ({
      type: 'public-key',
      id: row.id,
      transports: parseTransports(row.transports),
    })),
  });
});

authRoutes.post('/passkey/register/verify', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const response = body.response && typeof body.response === 'object'
    ? (body.response as Record<string, unknown>)
    : null;
  if (!response || typeof body.id !== 'string' || typeof response.clientDataJSON !== 'string') {
    throw new HttpError(400, '缺少通行密钥注册参数', 'INVALID_WEBAUTHN_BODY');
  }
  const { rpId, expectedOrigin } = resolveRpContext(c.req.url, c.req.header('Origin'));
  const created = await verifyAndSavePasskeyRegistration(
    c.env.DB,
    {
      id: body.id,
      deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
      clientDataJSON: response.clientDataJSON,
      attestationObject: typeof response.attestationObject === 'string' ? response.attestationObject : undefined,
      authenticatorData: typeof response.authenticatorData === 'string' ? response.authenticatorData : undefined,
      publicKey: typeof response.publicKey === 'string' ? response.publicKey : undefined,
      publicKeyAlgorithm: typeof response.publicKeyAlgorithm === 'number' ? response.publicKeyAlgorithm : undefined,
      transports: Array.isArray(response.transports)
        ? response.transports.filter((t): t is string => typeof t === 'string')
        : undefined,
    },
    rpId,
    expectedOrigin,
  );
  return c.json(created, 201);
});

authRoutes.post('/passkey/login/options', async (c) => {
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

  const existing = await listPasskeyRows(c.env.DB);
  if (!existing.length) {
    return apiError(c, 404, '尚未绑定通行密钥，请先用 PIN 解锁并在设置中绑定', 'NO_PASSKEYS');
  }

  const { rpId } = resolveRpContext(c.req.url, c.req.header('Origin'));
  const challenge = await createWebAuthnChallenge(c.env.DB, 'login');
  return c.json({
    challenge,
    rpId,
    timeout: 60_000,
    userVerification: 'required',
    allowCredentials: existing.map((row) => ({
      type: 'public-key',
      id: row.id,
      transports: parseTransports(row.transports),
    })),
  });
});

authRoutes.post('/passkey/login/verify', async (c) => {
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

  if (!c.env.APP_ACCESS_PIN) {
    return c.json({ ok: false, error: '服务端未配置 PIN', message: '服务端未配置 PIN', code: 'PIN_NOT_CONFIGURED' }, 500);
  }

  const body = await readJsonObject(c);
  const response = body.response && typeof body.response === 'object'
    ? (body.response as Record<string, unknown>)
    : null;
  if (
    !response ||
    typeof body.id !== 'string' ||
    typeof response.clientDataJSON !== 'string' ||
    typeof response.authenticatorData !== 'string' ||
    typeof response.signature !== 'string'
  ) {
    throw new HttpError(400, '缺少通行密钥登录参数', 'INVALID_WEBAUTHN_BODY');
  }

  const { rpId, expectedOrigin } = resolveRpContext(c.req.url, c.req.header('Origin'));
  try {
    await verifyPasskeyLogin(
      c.env.DB,
      {
        id: body.id,
        clientDataJSON: response.clientDataJSON,
        authenticatorData: response.authenticatorData,
        signature: response.signature,
      },
      rpId,
      expectedOrigin,
    );
  } catch (err) {
    const fail = await recordLoginFailure(c.env.DB, ip);
    await new Promise((r) => setTimeout(r, 400));
    if (fail.locked) {
      c.header('Retry-After', String(fail.retryAfterSec));
      const msg = `验证失败次数过多，请 ${fail.retryAfterSec} 秒后再试`;
      return c.json(
        { ok: false, error: msg, message: msg, code: 'TOO_MANY_ATTEMPTS', retryAfterSec: fail.retryAfterSec },
        429,
      );
    }
    if (err instanceof HttpError) {
      return c.json({ ok: false, error: err.message, message: err.message, code: err.code }, err.status);
    }
    return c.json({ ok: false, error: '通行密钥验证失败', message: '通行密钥验证失败', code: 'PASSKEY_VERIFY_FAILED' }, 401);
  }

  await clearLoginFailures(c.env.DB, ip);
  const token = await signSessionToken(sessionSecret(c.env));
  c.header('Set-Cookie', buildSessionCookie(token, isHttpsRequest(c)));
  const res: LoginResponse = { ok: true, token };
  return c.json(res);
});
