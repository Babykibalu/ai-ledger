/**
 * 周期订阅识别（纯函数）：按商户分组，识别 ~30 天 / ~365 天周期、金额波动 ≤15% 的扣款。
 */
import type { SubscriptionAlert } from '../../shared/types';
import { normalizeMerchantKey } from '../ai/sanitize';
import { DAY_MS, toShanghaiIso } from '../utils/time';

export const SUBSCRIPTION_LOOKBACK_DAYS = 800;

export interface ChargeLike {
  merchant: string;
  amountCents: number;
  occurredAt: string;
  type?: string;
}

const PERIODS: Array<{ days: number; min: number; max: number }> = [
  { days: 7, min: 6, max: 8 },
  { days: 30, min: 26, max: 35 },
  { days: 365, min: 350, max: 380 },
];
const MAX_AMOUNT_DRIFT = 0.15;

function median(nums: number[]): number {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function detectSubscriptions(charges: ChargeLike[], now: Date = new Date()): SubscriptionAlert[] {
  const groups = new Map<string, Array<{ merchant: string; amountCents: number; t: number; iso: string }>>();
  for (const c of charges) {
    if (c.type && c.type !== 'expense') continue;
    const t = Date.parse(c.occurredAt);
    if (!Number.isFinite(t) || c.amountCents <= 0) continue;
    const key = normalizeMerchantKey(c.merchant);
    if (!key || key === normalizeMerchantKey('未知商户')) continue;
    const arr = groups.get(key) ?? [];
    arr.push({ merchant: c.merchant, amountCents: c.amountCents, t, iso: c.occurredAt });
    groups.set(key, arr);
  }

  const alerts: SubscriptionAlert[] = [];
  for (const list of groups.values()) {
    list.sort((a, b) => a.t - b.t);
    const latest = list[list.length - 1]!;
    // 只保留与最近一次金额接近（≤15%）的扣款，过滤同商户的零散消费
    const similar = list.filter((x) => Math.abs(x.amountCents - latest.amountCents) / latest.amountCents <= MAX_AMOUNT_DRIFT);
    // 同一天多次只算一次
    const series: typeof similar = [];
    for (const x of similar) {
      const prev = series[series.length - 1];
      if (prev && x.t - prev.t < DAY_MS) continue;
      series.push(x);
    }
    if (series.length < 2) continue;

    const intervals = series.slice(1).map((x, i) => (x.t - series[i]!.t) / DAY_MS);
    const period = PERIODS.find((p) => intervals.every((d) => d >= p.min && d <= p.max));
    if (!period || period.days === 7) continue; // 只报月/年订阅
    const amounts = series.map((x) => x.amountCents);
    const med = median(amounts);
    if (amounts.some((a) => Math.abs(a - med) / med > MAX_AMOUNT_DRIFT)) continue;

    const last = series[series.length - 1]!;
    const avgInterval = intervals.reduce((s, d) => s + d, 0) / intervals.length;
    const stepDays = period.days === 365 ? 365 : Math.round(avgInterval);
    const next = last.t + stepDays * DAY_MS;
    // 已经超过一个半周期没扣款，视为已取消
    if (now.getTime() - last.t > period.days * 1.5 * DAY_MS) continue;
    alerts.push({
      merchant: last.merchant,
      amountCents: last.amountCents,
      periodDays: period.days,
      lastChargedAt: last.iso,
      nextChargeAt: toShanghaiIso(new Date(next)),
      daysUntilNext: Math.ceil((next - now.getTime()) / DAY_MS),
    });
  }
  return alerts.sort((a, b) => a.daysUntilNext - b.daysUntilNext);
}
