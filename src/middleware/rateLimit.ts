import { DEFAULT_DAILY_AI_LIMIT, type Env } from '../env';
import { nowIso, shanghaiDay } from '../utils/time';

export interface AiQuotaStatus {
  allowed: boolean;
  used: number;
  limit: number;
  remaining: number;
}

export function getDailyLimit(env: Pick<Env, 'DAILY_AI_LIMIT'>): number {
  const n = Number.parseInt(env.DAILY_AI_LIMIT ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DAILY_AI_LIMIT;
}

function status(used: number, limit: number, allowed: boolean): AiQuotaStatus {
  return { allowed, used, limit, remaining: Math.max(0, limit - used) };
}

/** 只读查询当日用量 */
export async function getAiUsage(env: Env, day: string = shanghaiDay()): Promise<AiQuotaStatus> {
  const limit = getDailyLimit(env);
  const row = await env.DB.prepare('SELECT count FROM ai_usage_daily WHERE day = ?').bind(day).first<{ count: number }>();
  const used = row?.count ?? 0;
  return status(used, limit, used < limit);
}

/**
 * 原子占用一次 AI 额度：UPSERT 带条件递增（count < limit 才 +1），
 * 无返回行即说明已达上限。单条语句，无竞态。
 */
export async function consumeAiQuota(env: Env, day: string = shanghaiDay()): Promise<AiQuotaStatus> {
  const limit = getDailyLimit(env);
  if (limit <= 0) return status(0, limit, false);
  const now = nowIso();
  const row = await env.DB.prepare(
    `INSERT INTO ai_usage_daily (day, count, updated_at) VALUES (?1, 1, ?3)
     ON CONFLICT(day) DO UPDATE SET count = count + 1, updated_at = ?3 WHERE ai_usage_daily.count < ?2
     RETURNING count`,
  )
    .bind(day, limit, now)
    .first<{ count: number }>();
  if (!row) {
    const cur = await getAiUsage(env, day);
    return status(cur.used, limit, false);
  }
  return status(row.count, limit, true);
}
