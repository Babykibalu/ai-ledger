import type { PasskeyCredentialDTO } from '../../shared/types';
import { HttpError } from '../utils/http';
import { sqliteToIso } from '../utils/time';

export const WEBAUTHN_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function b64urlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(input: string): Uint8Array {
  if (typeof input !== 'string' || !input) {
    throw new HttpError(400, '无效的 Base64URL 编码', 'INVALID_WEBAUTHN_DATA');
  }
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  let bin: string;
  try {
    bin = atob(normalized + pad);
  } catch {
    throw new HttpError(400, '无效的 Base64URL 编码', 'INVALID_WEBAUTHN_DATA');
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** 根据请求 URL 与本地开发代理 Origin 计算期望的 WebAuthn RP ID 与 Origin */
export function resolveRpContext(reqUrl: string, originHeader?: string | null): { rpId: string; expectedOrigin: string } {
  const url = new URL(reqUrl);
  const isLocalHost = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (isLocalHost && originHeader) {
    try {
      const originUrl = new URL(originHeader);
      if (originUrl.protocol === 'http:' && (originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1')) {
        return { rpId: originUrl.hostname, expectedOrigin: originUrl.origin };
      }
    } catch {
      // ignore invalid origin header
    }
  }
  return { rpId: url.hostname, expectedOrigin: url.origin };
}

/**
 * 将 ECDSA ASN.1 DER 签名转换为 Web Crypto 所需的固定长度 IEEE P1363 原始签名（r || s）。
 * ES256（P-256）对应 componentSize = 32，输出 64 字节。
 */
export function derToP1363(der: Uint8Array, componentSize: number = 32): Uint8Array {
  if (der.length < 8 || der[0] !== 0x30) {
    throw new HttpError(400, '无效的 ECDSA DER 签名格式', 'INVALID_SIGNATURE');
  }
  let offset = 1;
  let seqLen = der[offset++]!;
  if (seqLen & 0x80) {
    const lenBytes = seqLen & 0x7f;
    if (lenBytes === 0 || lenBytes > 2 || offset + lenBytes > der.length) {
      throw new HttpError(400, '无效的 ECDSA DER 长度', 'INVALID_SIGNATURE');
    }
    seqLen = 0;
    for (let i = 0; i < lenBytes; i++) seqLen = (seqLen << 8) | der[offset++]!;
  }
  if (offset + seqLen !== der.length) {
    throw new HttpError(400, '无效的 ECDSA DER 签名边界', 'INVALID_SIGNATURE');
  }

  const readInt = (): Uint8Array => {
    if (offset >= der.length || der[offset++] !== 0x02) {
      throw new HttpError(400, '无效的 ECDSA DER 整数标签', 'INVALID_SIGNATURE');
    }
    if (offset >= der.length) throw new HttpError(400, 'ECDSA DER 签名截断', 'INVALID_SIGNATURE');
    const len = der[offset++]!;
    if (len === 0 || offset + len > der.length) {
      throw new HttpError(400, '无效的 ECDSA DER 整数长度', 'INVALID_SIGNATURE');
    }
    let slice = der.subarray(offset, offset + len);
    offset += len;
    // 去除 ASN.1 符号位填充前导 0x00
    while (slice.length > componentSize && slice[0] === 0x00) {
      slice = slice.subarray(1);
    }
    if (slice.length > componentSize) {
      throw new HttpError(400, 'ECDSA 签名分量超出曲线位宽', 'INVALID_SIGNATURE');
    }
    const padded = new Uint8Array(componentSize);
    padded.set(slice, componentSize - slice.length);
    return padded;
  };

  const r = readInt();
  const s = readInt();
  if (offset !== der.length) {
    throw new HttpError(400, 'ECDSA DER 签名存在多余尾部字节', 'INVALID_SIGNATURE');
  }
  return concatBytes(r, s);
}

/** 最小化 CBOR 解码器（零依赖，用于解析 attestationObject 与 COSE 公钥） */
export function decodeCbor(bytes: Uint8Array, startOffset: number = 0): { value: unknown; nextOffset: number } {
  let offset = startOffset;

  function readUint(addl: number): number {
    if (addl < 24) return addl;
    if (addl === 24) {
      if (offset + 1 > bytes.length) throw new Error('CBOR truncated');
      return bytes[offset++]!;
    }
    if (addl === 25) {
      if (offset + 2 > bytes.length) throw new Error('CBOR truncated');
      const v = (bytes[offset]! << 8) | bytes[offset + 1]!;
      offset += 2;
      return v;
    }
    if (addl === 26) {
      if (offset + 4 > bytes.length) throw new Error('CBOR truncated');
      const v =
        ((bytes[offset]! << 24) >>> 0) +
        (bytes[offset + 1]! << 16) +
        (bytes[offset + 2]! << 8) +
        bytes[offset + 3]!;
      offset += 4;
      return v;
    }
    throw new Error(`Unsupported CBOR length info: ${addl}`);
  }

  function readItem(): unknown {
    if (offset >= bytes.length) throw new Error('CBOR unexpected EOF');
    const initial = bytes[offset++]!;
    const major = initial >> 5;
    const addl = initial & 0x1f;

    switch (major) {
      case 0: // unsigned int
        return readUint(addl);
      case 1: // negative int
        return -1 - readUint(addl);
      case 2: { // byte string
        const len = readUint(addl);
        if (offset + len > bytes.length) throw new Error('CBOR bytes truncated');
        const out = bytes.slice(offset, offset + len);
        offset += len;
        return out;
      }
      case 3: { // text string
        const len = readUint(addl);
        if (offset + len > bytes.length) throw new Error('CBOR text truncated');
        const out = decoder.decode(bytes.subarray(offset, offset + len));
        offset += len;
        return out;
      }
      case 4: { // array
        const len = readUint(addl);
        const arr: unknown[] = [];
        for (let i = 0; i < len; i++) arr.push(readItem());
        return arr;
      }
      case 5: { // map
        const len = readUint(addl);
        const map = new Map<unknown, unknown>();
        for (let i = 0; i < len; i++) {
          const k = readItem();
          const v = readItem();
          map.set(k, v);
        }
        return map;
      }
      case 6: // tag
        readUint(addl);
        return readItem();
      case 7: // simple / float
        if (addl === 20) return false;
        if (addl === 21) return true;
        if (addl === 22) return null;
        if (addl === 23) return undefined;
        throw new Error(`Unsupported CBOR simple value: ${addl}`);
      default:
        throw new Error(`Unsupported CBOR major type: ${major}`);
    }
  }

  const value = readItem();
  return { value, nextOffset: offset };
}

export interface ParsedAuthData {
  rpIdHash: Uint8Array;
  flags: number;
  userPresent: boolean;
  userVerified: boolean;
  hasAttestedCredentialData: boolean;
  signCount: number;
  credentialId?: Uint8Array;
  cosePublicKey?: Map<unknown, unknown>;
}

export function parseAuthenticatorData(authData: Uint8Array): ParsedAuthData {
  if (authData.length < 37) {
    throw new HttpError(400, 'authenticatorData 长度不足', 'INVALID_AUTH_DATA');
  }
  const rpIdHash = authData.subarray(0, 32);
  const flags = authData[32]!;
  const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const signCount = view.getUint32(33, false);
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  const hasAttestedCredentialData = (flags & 0x40) !== 0;

  let credentialId: Uint8Array | undefined;
  let cosePublicKey: Map<unknown, unknown> | undefined;

  if (hasAttestedCredentialData) {
    if (authData.length < 55) {
      throw new HttpError(400, 'attestedCredentialData 长度不足', 'INVALID_AUTH_DATA');
    }
    const credIdLen = view.getUint16(53, false);
    const credIdEnd = 55 + credIdLen;
    if (credIdLen === 0 || credIdEnd > authData.length) {
      throw new HttpError(400, '凭证 ID 长度异常', 'INVALID_AUTH_DATA');
    }
    credentialId = authData.slice(55, credIdEnd);
    if (credIdEnd < authData.length) {
      try {
        const decoded = decodeCbor(authData, credIdEnd);
        if (decoded.value instanceof Map) {
          cosePublicKey = decoded.value;
        }
      } catch {
        // 允许回退至 SPKI publicKey 路径
      }
    }
  }

  return {
    rpIdHash,
    flags,
    userPresent,
    userVerified,
    hasAttestedCredentialData,
    signCount,
    credentialId,
    cosePublicKey,
  };
}

function coseMapToJwk(coseKey: Map<unknown, unknown>): { jwk: JsonWebKey; algorithm: number } {
  const kty = coseKey.get(1);
  const alg = coseKey.get(3);

  // ES256 (EC2 / P-256)
  if (kty === 2 && (alg === -7 || alg === undefined)) {
    const crv = coseKey.get(-1);
    const x = coseKey.get(-2);
    const y = coseKey.get(-3);
    if (crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array)) {
      throw new HttpError(400, '不支持的 EC COSE 公钥参数', 'UNSUPPORTED_KEY');
    }
    return {
      algorithm: -7,
      jwk: { kty: 'EC', crv: 'P-256', x: b64urlEncode(x), y: b64urlEncode(y), ext: true },
    };
  }

  // RS256 (RSA)
  if (kty === 3 && (alg === -257 || alg === undefined)) {
    const n = coseKey.get(-1);
    const e = coseKey.get(-2);
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array)) {
      throw new HttpError(400, '不支持的 RSA COSE 公钥参数', 'UNSUPPORTED_KEY');
    }
    return {
      algorithm: -257,
      jwk: { kty: 'RSA', n: b64urlEncode(n), e: b64urlEncode(e), ext: true },
    };
  }

  throw new HttpError(400, `暂不支持的通行密钥算法 (${String(alg)})`, 'UNSUPPORTED_ALG');
}

export async function spkiToJwk(spkiBytes: Uint8Array, algorithm: number): Promise<{ jwk: JsonWebKey; algorithm: number }> {
  const spkiBuf = toArrayBuffer(spkiBytes);
  if (algorithm === -7) {
    const key = await crypto.subtle.importKey('spki', spkiBuf, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
    const jwk = (await crypto.subtle.exportKey('jwk', key)) as JsonWebKey;
    return { jwk, algorithm: -7 };
  }
  if (algorithm === -257) {
    const key = await crypto.subtle.importKey(
      'spki',
      spkiBuf,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      true,
      ['verify'],
    );
    const jwk = (await crypto.subtle.exportKey('jwk', key)) as JsonWebKey;
    return { jwk, algorithm: -257 };
  }
  throw new HttpError(400, `暂不支持的通行密钥算法 (${algorithm})`, 'UNSUPPORTED_ALG');
}

export async function importVerifyKeyFromJwk(jwk: JsonWebKey, algorithm: number): Promise<CryptoKey> {
  if (algorithm === -7) {
    return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  }
  if (algorithm === -257) {
    return crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  }
  throw new HttpError(400, `暂不支持的通行密钥算法 (${algorithm})`, 'UNSUPPORTED_ALG');
}

export async function verifyWebAuthnSignature(
  jwk: JsonWebKey,
  algorithm: number,
  authDataBytes: Uint8Array,
  clientDataBytes: Uint8Array,
  signatureBytes: Uint8Array,
): Promise<boolean> {
  const clientDataHash = new Uint8Array(await crypto.subtle.digest('SHA-256', toArrayBuffer(clientDataBytes)));
  const signedData = concatBytes(authDataBytes, clientDataHash);
  const key = await importVerifyKeyFromJwk(jwk, algorithm);

  if (algorithm === -7) {
    const rawSig = derToP1363(signatureBytes, 32);
    return crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      toArrayBuffer(rawSig),
      toArrayBuffer(signedData),
    );
  }
  if (algorithm === -257) {
    return crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      toArrayBuffer(signatureBytes),
      toArrayBuffer(signedData),
    );
  }
  return false;
}

// ==================== D1 数据访问（带缺表安全降级） ====================

interface CredentialRow {
  id: string;
  public_key_jwk: string;
  algorithm: number;
  counter: number;
  device_name: string;
  transports: string;
  created_at: string;
  last_used_at: string | null;
}

function rowToDto(row: CredentialRow): PasskeyCredentialDTO {
  return {
    id: row.id,
    deviceName: row.device_name,
    createdAt: sqliteToIso(row.created_at),
    lastUsedAt: row.last_used_at ? sqliteToIso(row.last_used_at) : null,
  };
}

export function parseTransports(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function hasPasskeys(db: D1Database | undefined): Promise<boolean> {
  if (!db) return false;
  try {
    const row = await db.prepare('SELECT id FROM webauthn_credentials LIMIT 1').first<{ id: string }>();
    return Boolean(row?.id);
  } catch {
    return false;
  }
}

export async function listPasskeyRows(db: D1Database | undefined): Promise<CredentialRow[]> {
  if (!db) return [];
  try {
    const res = await db
      .prepare(
        'SELECT id, public_key_jwk, algorithm, counter, device_name, transports, created_at, last_used_at FROM webauthn_credentials ORDER BY created_at DESC',
      )
      .all<CredentialRow>();
    return res.results ?? [];
  } catch {
    return [];
  }
}

export async function listPasskeyCredentials(db: D1Database | undefined): Promise<PasskeyCredentialDTO[]> {
  return (await listPasskeyRows(db)).map(rowToDto);
}

export async function getPasskeyRow(db: D1Database | undefined, id: string): Promise<CredentialRow | null> {
  if (!db) return null;
  try {
    const row = await db
      .prepare(
        'SELECT id, public_key_jwk, algorithm, counter, device_name, transports, created_at, last_used_at FROM webauthn_credentials WHERE id = ?',
      )
      .bind(id)
      .first<CredentialRow>();
    return row ?? null;
  } catch {
    return null;
  }
}

export async function deletePasskeyCredential(db: D1Database | undefined, id: string): Promise<boolean> {
  if (!db) return false;
  try {
    const res = await db.prepare('DELETE FROM webauthn_credentials WHERE id = ?').bind(id).run();
    return (res.meta?.changes ?? 0) > 0;
  } catch {
    return false;
  }
}

export async function createWebAuthnChallenge(
  db: D1Database,
  kind: 'register' | 'login',
  nowMs: number = Date.now(),
): Promise<string> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const challenge = b64urlEncode(bytes);
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + WEBAUTHN_CHALLENGE_TTL_MS).toISOString();

  try {
    await db.prepare('DELETE FROM webauthn_challenges WHERE expires_at <= ?').bind(nowIso).run();
    await db
      .prepare('INSERT INTO webauthn_challenges (challenge, kind, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .bind(challenge, kind, expiresAt, nowIso)
      .run();
    return challenge;
  } catch {
    throw new HttpError(503, '数据库尚未升级至 v1.0（缺少通行密钥表），请先执行迁移', 'PASSKEY_TABLE_MISSING');
  }
}

export async function consumeWebAuthnChallenge(
  db: D1Database,
  challenge: string,
  kind: 'register' | 'login',
  nowMs: number = Date.now(),
): Promise<boolean> {
  const nowIso = new Date(nowMs).toISOString();
  try {
    const res = await db
      .prepare('DELETE FROM webauthn_challenges WHERE challenge = ? AND kind = ? AND expires_at > ?')
      .bind(challenge, kind, nowIso)
      .run();
    return (res.meta?.changes ?? 0) > 0;
  } catch {
    return false;
  }
}

// ==================== 注册与登录全流程校验 ====================

export interface VerifyRegistrationInput {
  id: string;
  deviceName?: string;
  clientDataJSON: string;
  attestationObject?: string;
  authenticatorData?: string;
  publicKey?: string;
  publicKeyAlgorithm?: number;
  transports?: string[];
}

export async function verifyAndSavePasskeyRegistration(
  db: D1Database,
  input: VerifyRegistrationInput,
  rpId: string,
  expectedOrigin: string,
  nowMs: number = Date.now(),
): Promise<PasskeyCredentialDTO> {
  const clientDataBytes = b64urlDecode(input.clientDataJSON);
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown };
  try {
    clientData = JSON.parse(decoder.decode(clientDataBytes)) as { type?: unknown; challenge?: unknown; origin?: unknown };
  } catch {
    throw new HttpError(400, 'clientDataJSON 格式非法', 'INVALID_CLIENT_DATA');
  }

  if (clientData.type !== 'webauthn.create') {
    throw new HttpError(400, 'WebAuthn 注册类型不匹配', 'INVALID_CLIENT_DATA');
  }
  if (clientData.origin !== expectedOrigin) {
    throw new HttpError(400, 'Origin 校验失败，请在当前域名下绑定通行密钥', 'ORIGIN_MISMATCH');
  }
  if (typeof clientData.challenge !== 'string' || !(await consumeWebAuthnChallenge(db, clientData.challenge, 'register', nowMs))) {
    throw new HttpError(400, '注册挑战已过期或无效，请重试', 'CHALLENGE_INVALID');
  }

  // 解析 authenticatorData（优先直接传入，其次从 attestationObject CBOR 解包）
  let authDataBytes: Uint8Array | null = null;
  if (input.authenticatorData) {
    authDataBytes = b64urlDecode(input.authenticatorData);
  } else if (input.attestationObject) {
    const attBytes = b64urlDecode(input.attestationObject);
    let attObj: unknown;
    try {
      attObj = decodeCbor(attBytes).value;
    } catch {
      throw new HttpError(400, 'attestationObject CBOR 解析失败', 'INVALID_ATTESTATION');
    }
    if (attObj instanceof Map) {
      const rawAuthData = attObj.get('authData');
      if (rawAuthData instanceof Uint8Array) authDataBytes = rawAuthData;
    }
  }
  if (!authDataBytes) {
    throw new HttpError(400, '缺少 authenticatorData 或 attestationObject', 'MISSING_AUTH_DATA');
  }

  const parsedAuth = parseAuthenticatorData(authDataBytes);
  const expectedRpHash = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(rpId)));
  if (!bytesEqual(parsedAuth.rpIdHash, expectedRpHash)) {
    throw new HttpError(400, 'RP ID 校验失败', 'RP_ID_MISMATCH');
  }
  if (!parsedAuth.userPresent) {
    throw new HttpError(400, '未检测到用户存在确认（UP）', 'USER_NOT_PRESENT');
  }

  // 凭证 ID：优先取 attestedCredentialData 中的真实字节
  const credId = parsedAuth.credentialId ? b64urlEncode(parsedAuth.credentialId) : input.id.trim();
  if (!credId) throw new HttpError(400, '缺少通行密钥凭证 ID', 'INVALID_CREDENTIAL_ID');

  // 公钥提取：优先浏览器 SPKI，缺失时回退 COSE 公钥
  let keyInfo: { jwk: JsonWebKey; algorithm: number };
  if (input.publicKey) {
    const alg = typeof input.publicKeyAlgorithm === 'number' ? input.publicKeyAlgorithm : -7;
    keyInfo = await spkiToJwk(b64urlDecode(input.publicKey), alg);
  } else if (parsedAuth.cosePublicKey) {
    keyInfo = coseMapToJwk(parsedAuth.cosePublicKey);
  } else {
    throw new HttpError(400, '无法提取通行密钥公钥，请升级浏览器后重试', 'MISSING_PUBLIC_KEY');
  }

  // 验证导出的 JWK 可正常用于验签导入
  await importVerifyKeyFromJwk(keyInfo.jwk, keyInfo.algorithm);

  const deviceName = (input.deviceName ?? '').trim().slice(0, 40) || '生物识别设备';
  const transports = Array.isArray(input.transports)
    ? input.transports.filter((t): t is string => typeof t === 'string').slice(0, 8)
    : [];
  const nowIso = new Date(nowMs).toISOString();

  await db
    .prepare(
      `INSERT INTO webauthn_credentials
       (id, public_key_jwk, algorithm, counter, device_name, transports, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .bind(
      credId,
      JSON.stringify(keyInfo.jwk),
      keyInfo.algorithm,
      parsedAuth.signCount,
      deviceName,
      JSON.stringify(transports),
      nowIso,
    )
    .run();

  return {
    id: credId,
    deviceName,
    createdAt: nowIso,
    lastUsedAt: null,
  };
}

export interface VerifyLoginInput {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}

export async function verifyPasskeyLogin(
  db: D1Database,
  input: VerifyLoginInput,
  rpId: string,
  expectedOrigin: string,
  nowMs: number = Date.now(),
): Promise<{ credentialId: string; deviceName: string }> {
  const cred = await getPasskeyRow(db, input.id.trim());
  if (!cred) {
    throw new HttpError(401, '未找到对应的通行密钥凭证', 'PASSKEY_NOT_FOUND');
  }

  const clientDataBytes = b64urlDecode(input.clientDataJSON);
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown };
  try {
    clientData = JSON.parse(decoder.decode(clientDataBytes)) as { type?: unknown; challenge?: unknown; origin?: unknown };
  } catch {
    throw new HttpError(400, 'clientDataJSON 格式非法', 'INVALID_CLIENT_DATA');
  }

  if (clientData.type !== 'webauthn.get') {
    throw new HttpError(401, 'WebAuthn 登录类型不匹配', 'INVALID_CLIENT_DATA');
  }
  if (clientData.origin !== expectedOrigin) {
    throw new HttpError(401, 'Origin 校验失败', 'ORIGIN_MISMATCH');
  }
  if (typeof clientData.challenge !== 'string' || !(await consumeWebAuthnChallenge(db, clientData.challenge, 'login', nowMs))) {
    throw new HttpError(401, '登录挑战已过期或无效，请重新验证', 'CHALLENGE_INVALID');
  }

  const authDataBytes = b64urlDecode(input.authenticatorData);
  const parsedAuth = parseAuthenticatorData(authDataBytes);
  const expectedRpHash = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(rpId)));
  if (!bytesEqual(parsedAuth.rpIdHash, expectedRpHash)) {
    throw new HttpError(401, 'RP ID 校验失败', 'RP_ID_MISMATCH');
  }
  if (!parsedAuth.userPresent) {
    throw new HttpError(401, '未检测到用户存在确认（UP）', 'USER_NOT_PRESENT');
  }

  // signCount 单调递增检查（兼容 iOS/iCloud Passkey 始终为 0 的情况）
  if ((cred.counter > 0 || parsedAuth.signCount > 0) && parsedAuth.signCount <= cred.counter) {
    throw new HttpError(401, '通行密钥计数器异常，已拒绝本次登录', 'SIGN_COUNT_REPLAY');
  }

  let jwk: JsonWebKey;
  try {
    jwk = JSON.parse(cred.public_key_jwk) as JsonWebKey;
  } catch {
    throw new HttpError(500, '服务端存储的公钥格式损坏', 'CORRUPT_CREDENTIAL');
  }

  const sigBytes = b64urlDecode(input.signature);
  const verified = await verifyWebAuthnSignature(jwk, cred.algorithm, authDataBytes, clientDataBytes, sigBytes);
  if (!verified) {
    throw new HttpError(401, '通行密钥签名校验失败', 'INVALID_SIGNATURE');
  }

  const nowIso = new Date(nowMs).toISOString();
  await db
    .prepare('UPDATE webauthn_credentials SET counter = ?, last_used_at = ? WHERE id = ?')
    .bind(parsedAuth.signCount, nowIso, cred.id)
    .run();

  return { credentialId: cred.id, deviceName: cred.device_name };
}
