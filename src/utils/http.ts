import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { ApiError } from '../../shared/types';

/** 业务异常：由 app.onError 统一转换为 ApiError JSON */
export class HttpError extends Error {
  constructor(
    public status: ContentfulStatusCode,
    message: string,
    public code?: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function apiError(c: Context, status: ContentfulStatusCode, error: string, code?: string) {
  const body: ApiError = { ok: false, error, ...(code ? { code } : {}) };
  return c.json(body, status);
}

/** 读取 JSON 请求体；非法 JSON 或非对象抛 400 */
export async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new HttpError(400, '请求体必须是合法 JSON', 'INVALID_JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '请求体必须是 JSON 对象', 'INVALID_BODY');
  }
  return body as Record<string, unknown>;
}

export function formatYuan(cents: number): string {
  return (cents / 100).toFixed(2);
}
