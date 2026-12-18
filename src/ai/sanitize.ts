/**
 * 隐私脱敏 + 规范化工具（纯函数，可单测）。
 * - 剔除/脱敏：银行卡号、卡尾号、余额行、交易/商户单号
 * - 商户名清洗与归一化 key（用于去重和规则匹配）
 * - occurredAt 统一规范到 +08:00
 * - dedup_key = sha1(amountCents|normalizedMerchant|occurredAt 精确到分钟)
 */
import { nowIso, toShanghaiIso, DAY_MS } from '../utils/time';

const ORDER_LABEL_RE = /(交易单号|商户单号|商家订单号|订单号|订单编号|流水号|交易号|账单号|凭证号|参考号|支付单号|退款单号|转账单号)/;
const BALANCE_RE = /((可用|账户|卡内|当前|零钱|剩余)?余额(?!宝)|可用额度|剩余额度|信用额度)/;
const CARD_RE = /(?<![\d.])\d(?:[ -]?\d){12,18}(?![\d.])/g;
const LONG_ID_LINE_RE = /^[\sA-Za-z0-9_-]{16,}$/;

function digitCount(s: string): number {
  return (s.match(/\d/g) ?? []).length;
}

/** 隐私脱敏：返回可安全发送给 AI / 存入 raw_summary 的文本 */
export function sanitizeText(text: string): string {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let skipNextIfValue = false;
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line) continue;
    if (skipNextIfValue) {
      skipNextIfValue = false;
      // 上一行是单独的「订单号」「余额」标签，本行是其值
      if (digitCount(line) >= 1 && !/[\u4e00-\u9fa5]{2,}/.test(line.replace(/元/g, ''))) continue;
    }
    if (ORDER_LABEL_RE.test(line)) {
      if (digitCount(line) < 6) skipNextIfValue = true;
      continue;
    }
    if (BALANCE_RE.test(line)) {
      if (digitCount(line) > 0) continue;
      if (line.length <= 6) {
        skipNextIfValue = true;
        continue;
      }
      // 如「付款方式 账户余额」：保留
    }
    if (LONG_ID_LINE_RE.test(line) && digitCount(line) >= 12) continue;
    line = line
      .replace(CARD_RE, '[卡号已隐藏]')
      .replace(/尾号\s*[:：]?\s*\d{3,4}/g, '尾号****')
      .replace(/([(（])\s*\d{4}\s*([)）])/g, '$1****$2');
    out.push(line);
  }
  return out.join('\n').trim();
}

const BRANCH_SUFFIX_RE = /\s*[（(][^（()）]{0,20}(店|分店|门店|旗舰店|专卖店|专营店|校区|分公司|营业部|广场)[)）]\s*$/;

/** 展示用商户名：去空白、去分店后缀、去常见前缀 */
export function cleanMerchantName(name: unknown): string {
  let s = typeof name === 'string' ? name : '';
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/^(商户全称|收款方全称|收款方|商户名称|商户|交易对方|商品说明|商品)[:：\s]*/, '');
  s = s.replace(/^(付款给|支付给|转账给|向)\s*/, '');
  s = s.replace(BRANCH_SUFFIX_RE, '').trim();
  if (s.length > 60) s = s.slice(0, 60);
  return s || '未知商户';
}

/** 归一化 key：NFKC（全角→半角）+ 小写 + 去空白/标点/符号 */
export function normalizeMerchantKey(name: string): string {
  return cleanMerchantName(name)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function buildLocal(y: number, mo: number, d: number, h: number, mi: number, s: number): string | null {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${pad2(mo)}-${pad2(d)}T${pad2(h)}:${pad2(mi)}:${pad2(s)}+08:00`;
}

const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
export const LOCAL_DT_RE =
  /(?:(\d{4})\s*[年\-/.]\s*)?(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?(?:\s*(?:T|\s)?\s*(\d{1,2})\s*[:：时点]\s*(\d{1,2})(?:\s*[:：分]\s*(\d{1,2}))?)?/;
const TIME_ONLY_RE = /^(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?$/;

/** 从任意文本中解析出 +08:00 时间；解析不到返回 null */
export function parseDateTime(input: string, fallbackIso: string): string | null {
  const s = input.trim();
  if (!s) return null;
  if (ISO_OFFSET_RE.test(s)) {
    let iso = s.replace(' ', 'T');
    iso = iso.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    const t = Date.parse(iso);
    return Number.isNaN(t) ? null : toShanghaiIso(new Date(t));
  }
  const fbYear = Number(fallbackIso.slice(0, 4));
  const tm = TIME_ONLY_RE.exec(s);
  if (tm) {
    return buildLocal(
      fbYear,
      Number(fallbackIso.slice(5, 7)),
      Number(fallbackIso.slice(8, 10)),
      Number(tm[1]),
      Number(tm[2]),
      Number(tm[3] ?? 0),
    );
  }
  const m = LOCAL_DT_RE.exec(s);
  if (!m) return null;
  const hasYear = !!m[1];
  const y = hasYear ? Number(m[1]) : fbYear;
  const hasTime = m[4] !== undefined;
  let out = buildLocal(
    y,
    Number(m[2]),
    Number(m[3]),
    hasTime ? Number(m[4]) : 12,
    hasTime ? Number(m[5]) : 0,
    hasTime ? Number(m[6] ?? 0) : 0,
  );
  // 无年份且落在「未来」超过 1 天：视为去年（如 1 月初处理 12 月底的截图）
  if (out && !hasYear && Date.parse(out) - Date.parse(fallbackIso) > DAY_MS) {
    out = buildLocal(y - 1, Number(m[2]), Number(m[3]), hasTime ? Number(m[4]) : 12, hasTime ? Number(m[5]) : 0, hasTime ? Number(m[6] ?? 0) : 0);
  }
  return out;
}

/** occurredAt 规范化：统一输出 YYYY-MM-DDTHH:mm:ss+08:00；非法/缺失取 fallback */
export function normalizeOccurredAt(input: unknown, fallbackIso?: string): string {
  const fb = fallbackIso ?? nowIso();
  if (typeof input !== 'string' || !input.trim()) return fb;
  return parseDateTime(input, fb) ?? fb;
}

export async function sha1Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** dedup_key：sha1(amountCents|normalizedMerchant|occurredAt 精确到分钟) */
export async function computeDedupKey(amountCents: number, merchant: string, occurredAt: string): Promise<string> {
  const minute = normalizeOccurredAt(occurredAt).slice(0, 16);
  return sha1Hex(`${Math.round(amountCents)}|${normalizeMerchantKey(merchant)}|${minute}`);
}
