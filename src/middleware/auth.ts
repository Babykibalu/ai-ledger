import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv, AuthKind, Env } from '../env';
import { apiError } from '../utils/http';

/** Session 有效期：30 天 */
export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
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

/** 校验凭证：快捷指令长期 Bearer 或 PWA Session，返回鉴权方式；无效返回 null */
export async function resolveAuth(env: Env, authorization: string | undefined | null): Promise<AuthKind | null> {
  const token = extractBearer(authorization);
  if (!token) return null;
  if (env.API_BEARER_TOKEN && timingSafeEqual(token, env.API_BEARER_TOKEN)) return 'bearer';
  if (env.APP_ACCESS_PIN && token.startsWith(`${SESSION_PREFIX}.`)) {
    if (await verifySessionToken(sessionSecret(env), token)) return 'session';
  }
  return null;
}

export async function checkAuthenticated(c: Context<AppEnv>): Promise<boolean> {
  return (await resolveAuth(c.env, c.req.header('Authorization'))) !== null;
}

/** App 鉴权中间件：接受 Session 或 Bearer 任一 */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const kind = await resolveAuth(c.env, c.req.header('Authorization'));
  if (!kind) return apiError(c, 401, '未登录或令牌无效', 'UNAUTHORIZED');
  c.set('authKind', kind);
  await next();
};
