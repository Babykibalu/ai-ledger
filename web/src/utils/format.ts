import type { TransactionDTO } from '@shared/types';

const pad = (n: number) => String(n).padStart(2, '0');

/** 输入不合法、精度超过分或超出安全整数时返回 null。 */
export function parseAmount(value: string): number | null {
  const match = /^([+-]?)(\d+)(?:\.(\d{0,2}))?$/.exec(value.trim());
  if (!match) return null;
  const cents = Number(match[2] + (match[3] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) return null;
  return match[1] === '-' && cents ? -cents : cents;
}

export const yuanToCents = parseAmount;

export function centsToYuan(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new RangeError('金额必须为整数分');
  const digits = String(Math.abs(cents)).padStart(3, '0');
  return (cents < 0 ? '-' : '') + digits.slice(0, -2) + '.' + digits.slice(-2);
}

export function formatMoney(cents: number, currency = 'CNY'): string {
  const [whole, fraction] = centsToYuan(Math.abs(cents)).split('.');
  const symbol = new Intl.NumberFormat('zh-CN', { style: 'currency', currency })
    .formatToParts(0).find(part => part.type === 'currency')?.value ?? currency;
  return (cents < 0 ? '-' : '') + symbol + Number(whole).toLocaleString('zh-CN') + '.' + fraction;
}

export function currentMonth(date = new Date()): string {
  return String(date.getFullYear()).padStart(4, '0') + '-' + pad(date.getMonth() + 1);
}

export function addMonths(month: string, delta: number): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !Number.isInteger(delta)) {
    throw new RangeError('月份或偏移量无效');
  }
  const index = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + delta;
  if (index < 0 || index >= 120000) throw new RangeError('月份超出范围');
  return String(Math.floor(index / 12)).padStart(4, '0') + '-' + pad(index % 12 + 1);
}

// ISO 时间按设备本地日历分组，纯日期字符串保持原日，避免 UTC 午夜偏移。
export function dateKey(value: Date | string): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = typeof value === 'string' ? new Date(value) : value;
  return currentMonth(date) + '-' + pad(date.getDate());
}

/** 转为 <input type="datetime-local"> 使用的本地 YYYY-MM-DDTHH:mm */
export function toDateTimeLocalValue(value?: Date | string): string {
  const d = value ? (typeof value === 'string' ? new Date(value) : value) : new Date();
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  return `${String(safe.getFullYear()).padStart(4, '0')}-${pad(safe.getMonth() + 1)}-${pad(safe.getDate())}T${pad(safe.getHours())}:${pad(safe.getMinutes())}`;
}

/** 把 datetime-local 值转成带本机时区偏移的 ISO 字符串（如 2026-12-22T15:30:00+08:00） */
export function fromDateTimeLocalValue(localValue: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(localValue.trim());
  const d = m
    ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0))
    : new Date();
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  const offsetMin = -safe.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const tz = `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`;
  return `${String(safe.getFullYear()).padStart(4, '0')}-${pad(safe.getMonth() + 1)}-${pad(safe.getDate())}T${pad(safe.getHours())}:${pad(safe.getMinutes())}:${pad(safe.getSeconds())}${tz}`;
}

export function formatRelativeDate(value: Date | string, now = new Date()): string {
  const key = dateKey(value);
  if (key === dateKey(now)) return '今天';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (key === dateKey(yesterday)) return '昨天';
  return key.slice(5, 7) + '月' + key.slice(8) + '日';
}

export function groupByDate<T extends Pick<TransactionDTO, 'occurredAt'>>(items: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = dateKey(item.occurredAt);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return Array.from(groups, ([date, items]) => ({ date, label: formatRelativeDate(date), items }))
    .sort((a, b) => b.date.localeCompare(a.date));
}

export function uuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return crypto.randomUUID();
  // getRandomValues 在非安全上下文也可用。
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
