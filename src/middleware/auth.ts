import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv, AuthKind, Env } from '../env';
import { apiError } from '../utils/http';

/** Session 有效期：30 天 */
export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
export const SESSION_TTL_SEC = Math.floor(SESSION_TTL_MS / 1000);
export const SESSION_COOKIE_NAME = 'ai_ledger_session';

const SESSION_PREFIX = 's1';
const encoder = new TextEncoder();

/** 常量时间字符串比较（长度不同也会完整遍历，避免时序侧信道） */
export function timingSafeEqual(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function b64urlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Session 签名密钥材料：派生自 PIN + Bearer（任一轮换都会让旧 Session 失效） */
export function sessionSecret(env: Pick<Env, 'APP_ACCESS_PIN' | 'API_BEARER_TOKEN'>): string {
  return `ai-ledger/session/v1|${env.APP_ACCESS_PIN ?? ''}|${env.API_BEARER_TOKEN ?? ''}`;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  // 先 SHA-256 拉伸为定长密钥，再导入为 HMAC-SHA256
  const raw = await crypto.subtle.digest('SHA-256', encoder.encode(secret));
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function signSessionToken(
  secret: string,
  nowMs: number = Date.now(),
  ttlMs: number = SESSION_TTL_MS,
): Promise<string> {
  const payload = b64urlEncode(encoder.encode(JSON.stringify({ iat: nowMs, exp: nowMs + ttlMs })));
  const data = `${SESSION_PREFIX}.${payload}`;
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(data)));
  return `${data}.${b64urlEncode(sig)}`;
}

export async function verifySessionToken(secret: string, token: string, nowMs: number = Date.now()): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== SESSION_PREFIX) return false;
  const [prefix, payload, sig] = parts as [string, string, string];
  try {
    const ok = await crypto.subtle.verify(
      'HMAC',
      await hmacKey(secret),
      b64urlDecode(sig),
      encoder.encode(`${prefix}.${payload}`),
    );
    if (!ok) return false;
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(payload))) as { iat?: unknown; exp?: unknown };
    return typeof claims.exp === 'number' && claims.exp > nowMs;
  } catch {
    return false;
  }
}

export function extractBearer(header: string | undefined | null): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m?.[1]?.trim() || null;
}

export function extractSessionCookie(cookieHeader: string | undefined | null): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

export function isHttpsRequest(c: Context<AppEnv>): boolean {
  const proto = c.req.header('X-Forwarded-Proto')?.split(',')[0]?.trim().toLowerCase();
  if (proto === 'https') return true;
  if (proto === 'http') return false;
  return c.req.url.startsWith('https://');
}

export function buildSessionCookie(token: string, isHttps: boolean): string {
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}${isHttps ? '; Secure' : ''}`;
}

export function clearSessionCookie(isHttps: boolean): string {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${isHttps ? '; Secure' : ''}`;
}

/** 校验凭证：支持 Authorization Bearer（快捷指令长期令牌或 PWA Session）与 HttpOnly Session Cookie */
export async function resolveAuth(
  env: Env,
  authorization: string | undefined | null,
  cookieHeader?: string | undefined | null,
): Promise<AuthKind | null> {
  const bearerToken = extractBearer(authorization);
  if (bearerToken) {
    if (env.API_BEARER_TOKEN && timingSafeEqual(bearerToken, env.API_BEARER_TOKEN)) return 'bearer';
    if (env.APP_ACCESS_PIN && bearerToken.startsWith(`${SESSION_PREFIX}.`)) {
      if (await verifySessionToken(sessionSecret(env), bearerToken)) return 'session';
    }
  }

  const cookieToken = extractSessionCookie(cookieHeader);
  if (cookieToken && env.APP_ACCESS_PIN && cookieToken.startsWith(`${SESSION_PREFIX}.`)) {
    if (await verifySessionToken(sessionSecret(env), cookieToken)) return 'session';
  }

  return null;
}

export async function checkAuthenticated(c: Context<AppEnv>): Promise<boolean> {
  return (await resolveAuth(c.env, c.req.header('Authorization'), c.req.header('Cookie'))) !== null;
}

/** App 鉴权中间件：接受 Session（Header 或 HttpOnly Cookie）或 Bearer 任一 */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const kind = await resolveAuth(c.env, c.req.header('Authorization'), c.req.header('Cookie'));
  if (!kind) return apiError(c, 401, '未登录或令牌无效', 'UNAUTHORIZED');
  c.set('authKind', kind);
  await next();
};
