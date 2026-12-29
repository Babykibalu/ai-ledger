import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { AppEnv, Env } from '../src/env';
import {
  buildSessionCookie,
  clearSessionCookie,
  extractSessionCookie,
  resolveAuth,
  SESSION_COOKIE_NAME,
  sessionSecret,
  signSessionToken,
} from '../src/middleware/auth';
import {
  b64urlEncode,
  derToP1363,
  verifyAndSavePasskeyRegistration,
  verifyPasskeyLogin,
} from '../src/middleware/webauthn';
import { authRoutes } from '../src/routes/auth';
import { apiError, HttpError } from '../src/utils/http';

/** 将 Web Crypto 生成的 64 字节 P1363 ECDSA 签名编码回 ASN.1 DER（用于模拟真实浏览器/iOS 验证器） */
function p1363ToDer(sig: Uint8Array): Uint8Array {
  const encodeInt = (bytes: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0x00) i++;
    let body = bytes.subarray(i);
    if ((body[0]! & 0x80) !== 0) {
      const prefixed = new Uint8Array(body.length + 1);
      prefixed[0] = 0x00;
      prefixed.set(body, 1);
      body = prefixed;
    }
    const out = new Uint8Array(2 + body.length);
    out[0] = 0x02;
    out[1] = body.length;
    out.set(body, 2);
    return out;
  };
  const r = encodeInt(sig.subarray(0, 32));
  const s = encodeInt(sig.subarray(32, 64));
  const out = new Uint8Array(2 + r.length + s.length);
  out[0] = 0x30;
  out[1] = r.length + s.length;
  out.set(r, 2);
  out.set(s, 2 + r.length);
  return out;
}

/** 构造模拟的 authenticatorData（含 rpIdHash、flags、signCount 与可选 attestedCredentialData） */
async function buildAuthData(rpId: string, flags: number, signCount: number, credId?: Uint8Array): Promise<Uint8Array> {
  const rpIdHash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rpId)));
  const baseLen = credId ? 55 + credId.length : 37;
  const buf = new Uint8Array(baseLen);
  buf.set(rpIdHash, 0);
  buf[32] = flags;
  const view = new DataView(buf.buffer);
  view.setUint32(33, signCount, false);
  if (credId) {
    // 37..52 为 16 字节 AAGUID（全 0）
    view.setUint16(53, credId.length, false);
    buf.set(credId, 55);
  }
  return buf;
}

/** 轻量内存 D1 模拟器：支持 webauthn_credentials / webauthn_challenges / auth_attempts */
function createInMemoryAuthDb() {
  const credentials = new Map<string, Record<string, unknown>>();
  const challenges = new Map<string, { challenge: string; kind: string; expires_at: string; created_at: string }>();
  const attempts = new Map<string, { ip: string; fail_count: number; locked_until: string | null; updated_at: string }>();

  const exec = (sql: string, params: unknown[]) => {
    const s = sql.trim().replace(/\s+/g, ' ');
    if (s.startsWith('SELECT id FROM webauthn_credentials LIMIT 1')) {
      const first = [...credentials.values()][0];
      return { results: first ? [{ id: first.id }] : [], meta: { changes: 0 } };
    }
    if (s.startsWith('SELECT id, public_key_jwk') && s.includes('WHERE id = ?')) {
      const row = credentials.get(String(params[0]));
      return { results: row ? [row] : [], meta: { changes: 0 } };
    }
    if (s.startsWith('SELECT id, public_key_jwk')) {
      return { results: [...credentials.values()], meta: { changes: 0 } };
    }
    if (s.startsWith('INSERT INTO webauthn_credentials')) {
      const id = String(params[0]);
      credentials.set(id, {
        id,
        public_key_jwk: String(params[1]),
        algorithm: Number(params[2]),
        counter: Number(params[3]),
        device_name: String(params[4]),
        transports: String(params[5]),
        created_at: String(params[6]),
        last_used_at: null,
      });
      return { results: [], meta: { changes: 1 } };
    }
    if (s.startsWith('UPDATE webauthn_credentials SET counter = ?')) {
      const id = String(params[2]);
      const row = credentials.get(id);
      if (row) {
        row.counter = Number(params[0]);
        row.last_used_at = String(params[1]);
        return { results: [], meta: { changes: 1 } };
      }
      return { results: [], meta: { changes: 0 } };
    }
    if (s.startsWith('DELETE FROM webauthn_credentials WHERE id = ?')) {
      const deleted = credentials.delete(String(params[0]));
      return { results: [], meta: { changes: deleted ? 1 : 0 } };
    }
    if (s.startsWith('DELETE FROM webauthn_challenges WHERE expires_at <=')) {
      const cutoff = String(params[0]);
      let count = 0;
      for (const [k, v] of challenges.entries()) {
        if (v.expires_at <= cutoff) {
          challenges.delete(k);
          count++;
        }
      }
      return { results: [], meta: { changes: count } };
    }
    if (s.startsWith('INSERT INTO webauthn_challenges')) {
      const ch = String(params[0]);
      challenges.set(ch, {
        challenge: ch,
        kind: String(params[1]),
        expires_at: String(params[2]),
        created_at: String(params[3]),
      });
      return { results: [], meta: { changes: 1 } };
    }
    if (s.startsWith('DELETE FROM webauthn_challenges WHERE challenge = ?')) {
      const ch = String(params[0]);
      const kind = String(params[1]);
      const nowIso = String(params[2]);
      const row = challenges.get(ch);
      if (row && row.kind === kind && row.expires_at > nowIso) {
        challenges.delete(ch);
        return { results: [], meta: { changes: 1 } };
      }
      return { results: [], meta: { changes: 0 } };
    }
    if (s.startsWith('SELECT fail_count, locked_until FROM auth_attempts')) {
      const row = attempts.get(String(params[0]));
      return { results: row ? [row] : [], meta: { changes: 0 } };
    }
    if (s.startsWith('INSERT INTO auth_attempts')) {
      const ip = String(params[0]);
      const nowIso = String(params[1]);
      const cur = attempts.get(ip);
      const nextCount = (cur?.fail_count ?? 0) + 1;
      attempts.set(ip, { ip, fail_count: nextCount, locked_until: cur?.locked_until ?? null, updated_at: nowIso });
      return { results: [{ fail_count: nextCount }], meta: { changes: 1 } };
    }
    if (s.startsWith('UPDATE auth_attempts SET locked_until')) {
      const ip = String(params[2]);
      const cur = attempts.get(ip);
      if (cur) cur.locked_until = String(params[0]);
      return { results: [], meta: { changes: 1 } };
    }
    if (s.startsWith('DELETE FROM auth_attempts WHERE ip = ?')) {
      attempts.delete(String(params[0]));
      return { results: [], meta: { changes: 1 } };
    }
    throw new Error(`Unexpected SQL: ${s}`);
  };

  const db = {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          bound = args;
          return stmt;
        },
        async first<T = Record<string, unknown>>() {
          const { results } = exec(sql, bound);
          return (results[0] as T | undefined) ?? null;
        },
        async all<T = Record<string, unknown>>() {
          const { results } = exec(sql, bound);
          return { results: results as T[], success: true };
        },
        async run() {
          const { meta } = exec(sql, bound);
          return { success: true, meta };
        },
      };
      return stmt;
    },
  };

  return { db: db as unknown as D1Database, credentials, challenges, attempts };
}

function createTestEnv(db: D1Database): Env {
  return {
    DB: db,
    APP_ACCESS_PIN: '654321',
    API_BEARER_TOKEN: 'test-bearer-token-32chars-abcdef',
    GEMINI_API_KEY: 'fake-gemini-key',
  };
}

describe('v1.0 HttpOnly Cookie 鉴权与 WebAuthn Passkey', () => {
  it('derToP1363 正确转换含前导零与短分量的 ECDSA ASN.1 DER 签名并拒绝畸形数据', () => {
    const rawR = new Uint8Array(32).fill(0xab);
    rawR[0] = 0x80; // 最高位为 1，DER 编码会补前导 0x00
    const rawS = new Uint8Array(32).fill(0xcd);
    rawS[0] = 0x00;
    rawS[1] = 0x00; // 短整数，DER 会省去前导 0
    const p1363 = new Uint8Array(64);
    p1363.set(rawR, 0);
    p1363.set(rawS, 32);

    const der = p1363ToDer(p1363);
    const decoded = derToP1363(der, 32);
    expect(decoded.length).toBe(64);
    expect([...decoded]).toEqual([...p1363]);

    expect(() => derToP1363(new Uint8Array([0x31, 0x00]))).toThrow();
    expect(() => derToP1363(der.subarray(0, der.length - 1))).toThrow();
  });

  it('resolveAuth 同时支持 HttpOnly Cookie 与 Bearer，并正确生成/清除 Cookie 头', async () => {
    const { db } = createInMemoryAuthDb();
    const env = createTestEnv(db);
    const token = await signSessionToken(sessionSecret(env));

    const cookieHeader = buildSessionCookie(token, true);
    expect(cookieHeader).toContain(`${SESSION_COOKIE_NAME}=${token}`);
    expect(cookieHeader).toContain('HttpOnly');
    expect(cookieHeader).toContain('SameSite=Lax');
    expect(cookieHeader).toContain('Secure');

    const localCookie = buildSessionCookie(token, false);
    expect(localCookie).not.toContain('Secure');

    const cleared = clearSessionCookie(true);
    expect(cleared).toContain('Max-Age=0');
    expect(cleared).toContain('Secure');

    expect(extractSessionCookie(`foo=bar; ${SESSION_COOKIE_NAME}=${token}; theme=apple`)).toBe(token);
    expect(await resolveAuth(env, undefined, `${SESSION_COOKIE_NAME}=${token}`)).toBe('session');
    expect(await resolveAuth(env, `Bearer ${env.API_BEARER_TOKEN}`, undefined)).toBe('bearer');
    expect(await resolveAuth(env, undefined, `${SESSION_COOKIE_NAME}=s1.invalid.sig`)).toBeNull();
  });

  it('完整 ES256 Passkey 注册、Challenge 一次性防重放、ECDSA 验签登录与 signCount 检查', async () => {
    const { db, challenges } = createInMemoryAuthDb();
    const rpId = 'bill.example.com';
    const origin = 'https://bill.example.com';

    // 生成真实 P-256 密钥对模拟 iPhone FaceID 硬件密钥
    const keyPair = (await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;
    const spki = new Uint8Array((await crypto.subtle.exportKey('spki', keyPair.publicKey)) as ArrayBuffer);
    const credIdBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const credId = b64urlEncode(credIdBytes);

    // 1. 注册验证
    const regChallenge = 'reg-challenge-unique-001';
    challenges.set(regChallenge, {
      challenge: regChallenge,
      kind: 'register',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      created_at: new Date().toISOString(),
    });
    const regClientData = b64urlEncode(
      new TextEncoder().encode(JSON.stringify({ type: 'webauthn.create', challenge: regChallenge, origin })),
    );
    const regAuthData = await buildAuthData(rpId, 0x45, 1, credIdBytes); // UP + UV + AT

    const created = await verifyAndSavePasskeyRegistration(
      db,
      {
        id: credId,
        deviceName: '我的 iPhone 16 Pro',
        clientDataJSON: regClientData,
        authenticatorData: b64urlEncode(regAuthData),
        publicKey: b64urlEncode(spki),
        publicKeyAlgorithm: -7,
        transports: ['internal'],
      },
      rpId,
      origin,
    );
    expect(created.id).toBe(credId);
    expect(created.deviceName).toBe('我的 iPhone 16 Pro');

    // Challenge 已被消费，重放必须失败
    await expect(
      verifyAndSavePasskeyRegistration(
        db,
        {
          id: credId,
          clientDataJSON: regClientData,
          authenticatorData: b64urlEncode(regAuthData),
          publicKey: b64urlEncode(spki),
          publicKeyAlgorithm: -7,
        },
        rpId,
        origin,
      ),
    ).rejects.toThrow(/挑战已过期或无效/);

    // 2. 登录验签（signCount = 2 > 1）
    const loginChallenge = 'login-challenge-unique-002';
    challenges.set(loginChallenge, {
      challenge: loginChallenge,
      kind: 'login',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      created_at: new Date().toISOString(),
    });
    const loginClientBytes = new TextEncoder().encode(
      JSON.stringify({ type: 'webauthn.get', challenge: loginChallenge, origin }),
    );
    const loginAuthData = await buildAuthData(rpId, 0x05, 2); // UP + UV
    const clientHash = new Uint8Array(await crypto.subtle.digest('SHA-256', loginClientBytes));
    const signedPayload = new Uint8Array(loginAuthData.length + clientHash.length);
    signedPayload.set(loginAuthData, 0);
    signedPayload.set(clientHash, loginAuthData.length);

    const p1363Sig = new Uint8Array(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, signedPayload),
    );
    const derSig = p1363ToDer(p1363Sig);

    const loginRes = await verifyPasskeyLogin(
      db,
      {
        id: credId,
        clientDataJSON: b64urlEncode(loginClientBytes),
        authenticatorData: b64urlEncode(loginAuthData),
        signature: b64urlEncode(derSig),
      },
      rpId,
      origin,
    );
    expect(loginRes.credentialId).toBe(credId);

    // 3. signCount 回退（<= 2）必须拒绝
    const replayChallenge = 'login-challenge-unique-003';
    challenges.set(replayChallenge, {
      challenge: replayChallenge,
      kind: 'login',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      created_at: new Date().toISOString(),
    });
    const replayClientBytes = new TextEncoder().encode(
      JSON.stringify({ type: 'webauthn.get', challenge: replayChallenge, origin }),
    );
    const replayAuthData = await buildAuthData(rpId, 0x05, 2); // 与已存 counter 相同 -> 拒绝
    const replayHash = new Uint8Array(await crypto.subtle.digest('SHA-256', replayClientBytes));
    const replaySigned = new Uint8Array(replayAuthData.length + replayHash.length);
    replaySigned.set(replayAuthData, 0);
    replaySigned.set(replayHash, replayAuthData.length);
    const replayDerSig = p1363ToDer(
      new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, replaySigned)),
    );

    await expect(
      verifyPasskeyLogin(
        db,
        {
          id: credId,
          clientDataJSON: b64urlEncode(replayClientBytes),
          authenticatorData: b64urlEncode(replayAuthData),
          signature: b64urlEncode(replayDerSig),
        },
        rpId,
        origin,
      ),
    ).rejects.toThrow(/计数器异常/);
  });

  it('authRoutes 完整链路：PIN 登录签发 HttpOnly Cookie、Cookie 访问受保护接口与 logout 清除', async () => {
    const { db } = createInMemoryAuthDb();
    const env = createTestEnv(db);
    const app = new Hono<AppEnv>();
    app.onError((err, c) => (err instanceof HttpError ? apiError(c, err.status, err.message, err.code) : apiError(c, 500, 'err')));
    app.route('/api/auth', authRoutes);

    // 1. 未登录 status 不泄露 providers 且返回 passkeysConfigured=false
    const st0 = await app.request('https://bill.example.com/api/auth/status', {}, env);
    expect(st0.status).toBe(200);
    expect(await st0.json()).toEqual({
      authenticated: false,
      pinConfigured: true,
      passkeysConfigured: false,
      providers: { gemini: false, openai: false },
    });

    // 2. PIN 登录签发 HttpOnly Secure Cookie
    const loginResp = await app.request(
      'https://bill.example.com/api/auth/login',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '654321' }) },
      env,
    );
    expect(loginResp.status).toBe(200);
    const setCookie = loginResp.headers.get('Set-Cookie') ?? '';
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');

    const cookiePair = setCookie.split(';')[0]!;

    // 3. 仅携带 Cookie（不带 Authorization）可正常通过鉴权
    const st1 = await app.request('https://bill.example.com/api/auth/status', { headers: { Cookie: cookiePair } }, env);
    expect(await st1.json()).toEqual({
      authenticated: true,
      pinConfigured: true,
      passkeysConfigured: false,
      providers: { gemini: true, openai: false },
    });

    const listResp = await app.request('https://bill.example.com/api/auth/passkeys', { headers: { Cookie: cookiePair } }, env);
    expect(listResp.status).toBe(200);
    expect(await listResp.json()).toEqual({ items: [] });

    // 4. logout 清除 Cookie
    const outResp = await app.request('https://bill.example.com/api/auth/logout', { method: 'POST' }, env);
    expect(outResp.status).toBe(200);
    expect(outResp.headers.get('Set-Cookie')).toContain('Max-Age=0');
  });
});
