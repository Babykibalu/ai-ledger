import type { Context } from 'hono';
import type { AppEnv } from '../env';

export interface LoginLockStatus {
  locked: boolean;
  retryAfterSec: number;
  failCount: number;
}

/** 根据累计失败次数计算阶梯锁定时长（秒） */
export function lockSecondsForFailures(failCount: number): number {
  if (failCount >= 15) return 60 * 60; // >=15 次锁 60 分钟
  if (failCount >= 12) return 15 * 60; // >=12 次锁 15 分钟
  if (failCount >= 8) return 5 * 60;   // >=8 次锁 5 分钟
  if (failCount >= 5) return 60;       // >=5 次锁 1 分钟
  return 0;
}

/** 提取客户端 IP（优先 Cloudflare 标准头，兜底 X-Forwarded-For） */
export function getClientIp(c: Context<AppEnv>): string {
  const cfIp = c.req.header('CF-Connecting-IP')?.trim();
  if (cfIp) return cfIp.slice(0, 64);
  const xff = c.req.header('X-Forwarded-For')?.split(',')[0]?.trim();
  if (xff) return xff.slice(0, 64);
  return 'unknown';
}

/** 检查 IP 当前是否处于锁定窗口；缺表或异常时降级放行，不阻断服务 */
export async function checkLoginLock(
  db: D1Database | undefined,
  ip: string,
  nowMs: number = Date.now(),
): Promise<LoginLockStatus> {
  if (!db) return { locked: false, retryAfterSec: 0, failCount: 0 };
  try {
    const row = await db
      .prepare('SELECT fail_count, locked_until FROM auth_attempts WHERE ip = ?')
      .bind(ip)
      .first<{ fail_count: number; locked_until: string | null }>();
    if (!row) return { locked: false, retryAfterSec: 0, failCount: 0 };
    if (row.locked_until) {
      const untilMs = Date.parse(row.locked_until);
      if (Number.isFinite(untilMs) && untilMs > nowMs) {
        return {
          locked: true,
          retryAfterSec: Math.max(1, Math.ceil((untilMs - nowMs) / 1000)),
          failCount: row.fail_count,
        };
      }
    }
    return { locked: false, retryAfterSec: 0, failCount: row.fail_count };
  } catch {
    return { locked: false, retryAfterSec: 0, failCount: 0 };
  }
}

/** 原子递增失败次数并按阶梯写入锁定截止时间；缺表时降级不抛错 */
export async function recordLoginFailure(
  db: D1Database | undefined,
  ip: string,
  nowMs: number = Date.now(),
): Promise<LoginLockStatus> {
  if (!db) return { locked: false, retryAfterSec: 0, failCount: 0 };
  try {
    const nowIso = new Date(nowMs).toISOString();
    const row = await db
      .prepare(
        `INSERT INTO auth_attempts (ip, fail_count, locked_until, updated_at)
         VALUES (?1, 1, NULL, ?2)
         ON CONFLICT(ip) DO UPDATE SET fail_count = fail_count + 1, updated_at = ?2
         RETURNING fail_count`,
      )
      .bind(ip, nowIso)
      .first<{ fail_count: number }>();

    const failCount = row?.fail_count ?? 1;
    const retryAfterSec = lockSecondsForFailures(failCount);
    if (retryAfterSec > 0) {
      const lockedUntil = new Date(nowMs + retryAfterSec * 1000).toISOString();
      await db
        .prepare('UPDATE auth_attempts SET locked_until = ?, updated_at = ? WHERE ip = ?')
        .bind(lockedUntil, nowIso, ip)
        .run();
      return { locked: true, retryAfterSec, failCount };
    }
    return { locked: false, retryAfterSec: 0, failCount };
  } catch {
    return { locked: false, retryAfterSec: 0, failCount: 0 };
  }
}

/** 登录成功后清空该 IP 失败计数；缺表时静默降级 */
export async function clearLoginFailures(db: D1Database | undefined, ip: string): Promise<void> {
  if (!db) return;
  try {
    await db.prepare('DELETE FROM auth_attempts WHERE ip = ?').bind(ip).run();
  } catch {
    // 缺表或瞬时异常不阻断正常登录
  }
}
