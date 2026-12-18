/**
 * 时间工具：全系统统一以 Asia/Shanghai（固定 +08:00，无夏令时）存储与展示。
 * 存储格式：YYYY-MM-DDTHH:mm:ss+08:00 —— 同格式字符串可直接按字典序比较。
 */
export const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;
export const DAY_MS = 24 * 3600 * 1000;

export function toShanghaiIso(d: Date): string {
  return new Date(d.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 19) + '+08:00';
}

export function nowIso(): string {
  return toShanghaiIso(new Date());
}

/** Asia/Shanghai 当天 YYYY-MM-DD */
export function shanghaiDay(d: Date = new Date()): string {
  return toShanghaiIso(d).slice(0, 10);
}

/** Asia/Shanghai 当月 YYYY-MM */
export function currentMonth(d: Date = new Date()): string {
  return toShanghaiIso(d).slice(0, 7);
}

/** Asia/Shanghai 当年 YYYY */
export function currentYear(d: Date = new Date()): string {
  return toShanghaiIso(d).slice(0, 4);
}

export function isValidMonth(m: unknown): m is string {
  return typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
}

export function isValidYear(y: unknown): y is string {
  return typeof y === 'string' && /^\d{4}$/.test(y);
}

export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + delta;
  const ny = Math.floor(idx / 12);
  const nm = (idx % 12) + 1;
  return `${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}`;
}

/** 月份区间 [start, end)，均为 +08:00 规范串 */
export function monthRange(month: string): { start: string; end: string } {
  return {
    start: `${month}-01T00:00:00+08:00`,
    end: `${shiftMonth(month, 1)}-01T00:00:00+08:00`,
  };
}

/** 年份区间 [start, end)，均为 +08:00 规范串 */
export function yearRange(year: string): { start: string; end: string } {
  const nextYear = String(Number(year) + 1).padStart(4, '0');
  return {
    start: `${year}-01-01T00:00:00+08:00`,
    end: `${nextYear}-01-01T00:00:00+08:00`,
  };
}

export function daysInMonth(month: string): number {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 某月已过去的天数（历史月取全月天数，当月取至今日天数，未来月为 0） */
export function elapsedDaysInMonth(month: string, now: Date = new Date()): number {
  const cur = currentMonth(now);
  if (month < cur) return daysInMonth(month);
  if (month > cur) return 0;
  return Number(shanghaiDay(now).slice(8, 10));
}

/** 某年已过去的天数（历史年 365/366，当年取至今日天数，未来年为 0） */
export function elapsedDaysInYear(year: string, now: Date = new Date()): number {
  const cur = currentYear(now);
  const y = Number(year);
  const isLeap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  if (year < cur) return isLeap ? 366 : 365;
  if (year > cur) return 0;
  const startMs = Date.parse(`${year}-01-01T00:00:00+08:00`);
  const todayMs = Date.parse(`${shanghaiDay(now)}T00:00:00+08:00`);
  return Math.max(1, Math.floor((todayMs - startMs) / DAY_MS) + 1);
}

export interface WeekWindow {
  weekStart: string;
  nextWeekStart: string;
  start: string;
  end: string;
  label: string;
}

/** 最近 N 个自然周（周一至周日，按时间升序；末尾为本周） */
export function recentWeekRanges(count: number = 8, now: Date = new Date()): WeekWindow[] {
  const todayDay = shanghaiDay(now);
  const [y, m, d] = todayDay.split('-').map(Number) as [number, number, number];
  const dow = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // 周一=0 .. 周日=6
  const thisMondayMs = Date.parse(`${todayDay}T00:00:00+08:00`) - dow * DAY_MS;
  const result: WeekWindow[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const startMs = thisMondayMs - i * 7 * DAY_MS;
    const endMs = startMs + 7 * DAY_MS;
    const sundayMs = endMs - DAY_MS;
    const weekStart = shanghaiDay(new Date(startMs));
    const nextWeekStart = shanghaiDay(new Date(endMs));
    const sundayDay = shanghaiDay(new Date(sundayMs));
    result.push({
      weekStart,
      nextWeekStart,
      start: `${weekStart}T00:00:00+08:00`,
      end: `${nextWeekStart}T00:00:00+08:00`,
      label: `${weekStart.slice(5).replace('-', '/')}–${sundayDay.slice(5).replace('-', '/')}`,
    });
  }
  return result;
}

export function addDaysIso(iso: string, days: number): string {
  return toShanghaiIso(new Date(Date.parse(iso) + days * DAY_MS));
}

/** SQLite datetime('now')（UTC，无偏移）→ ISO；已是 ISO 则原样返回 */
export function sqliteToIso(v: string | null | undefined): string {
  if (!v) return '';
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v)) {
    return toShanghaiIso(new Date(v.replace(' ', 'T') + 'Z'));
  }
  return v;
}
