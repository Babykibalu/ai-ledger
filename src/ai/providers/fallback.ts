/**
 * 离线/无 Key 兜底解析器：纯规则，保证没有任何 API Key 时也能完整体验。
 * - 账单 OCR（微信/支付宝/银行/Apple Pay 通知）：提取实付金额、商户、时间、支付方式
 * - 退款 / 转账还卡 / 收入 / AA / 报销 / 个人借还关键词识别
 * - 语音一句话多笔拆单：「猫粮120，打车28」
 * - 商户规则（merchant_rules）命中
 * - 本地统计问答（有 D1 时可调用 assistantTools 真查跨月/商户/借还/报销）
 */
import { DEFAULT_CATEGORIES } from '../../../shared/categories';
import type { DebtDirection, TransactionType } from '../../../shared/types';
import {
  dedupeAssistantLinks,
  executeAssistantTool,
  previewToolLabel,
} from '../assistantTools';
import { guessCategory } from '../classify';
import type { AIProvider, AssistantLinkItem, ChatContext, ChatResult, ParseContext, ParsedTransaction } from '../interface';
import { MAX_AMOUNT_CENTS } from '../normalize';
import { categoryName, formatReimbursePoolText } from '../prompts';
import { addDaysIso, currentYear, shiftMonth } from '../../utils/time';
import { cleanMerchantName, parseDateTime } from '../sanitize';

// ───────────────────────── 关键词 ─────────────────────────
const REFUND_RE = /退款|已退款|退回|退货|退费/;
const REIMBURSE_INCOME_RE = /报销到账|报销收款|收到报销|报销款|报销已打|报销入账/;
const REIMBURSE_RE = /可报销|待报销|要报销|公司报销|发票报销|出差报销|走报销|申请报销|出差|公费|公司垫付/;
const INCOME_RE = /已收款|收款成功|已收钱|已存入|入账|到账|工资|奖金|报销到账|报销收款|收到报销|报销款|收到|收入|红包收/;
const TRANSFER_RE = /信用卡还款|还信用卡|还款|还花呗|还白条|转账|转给|转入|转出|提现|充值到|余额宝/;
const AA_RE = /(?<![a-z])aa(?![a-z])|aa制|平摊|均摊|分摊|人均|垫付/i;
const OCR_HINT_RE =
  /支付成功|交易成功|付款成功|商户全称|收款方|支付时间|创建时间|交易时间|实付|付款方式|支付方式|当前状态|账单详情|apple pay|[¥￥]/i;

const NON_PERSONAL_DEBT_RE =
  /信用卡|花呗|白条|车贷|房贷|贷款|分期|账单|银行|招行|工行|建行|农行|中行|交行|浦发|中信|民生|广发|兴业|平安|光大|借呗|微粒贷|网商|公司|报销|水电|房租/;

const DEBT_SUBCATEGORY: Record<DebtDirection, string> = {
  lend: '借出',
  repay: '收到还款',
  borrow: '借入',
  return: '归还借款',
};

// ───────────────────────── 金额 ─────────────────────────
const EXCLUDE_LINE_RE = /原价|优惠|立减|折扣|满减|券|抵扣|划线|积分|应付|订单金额|商品金额|总价|省了|已省|返现|运费|手续费率/;
const STRONG_LABELS: Array<[RegExp, number]> = [
  [/实付金额|实付款|实际支付|实际付款|实付|实收金额|实收/, 100],
  [/支付金额|付款金额|交易金额|消费金额|扣款金额|退款金额|收款金额|到账金额|转账金额|还款金额/, 90],
  [/合计|总计/, 60],
];
const NUM_RE = /([-+])?\s*([¥￥])?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?\s*(元)?/g;

interface AmountHit {
  cents: number;
  score: number;
  lineIndex: number;
  sign: string;
}

function numbersInLine(line: string, strongCtx: boolean): Array<{ cents: number; sign: string; marked: boolean; index: number }> {
  const out: Array<{ cents: number; sign: string; marked: boolean; index: number }> = [];
  NUM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUM_RE.exec(line))) {
    const [full, sign = '', yen, intPart = '', dec, yuanMark] = m;
    const after = line.slice(m.index + full.length, m.index + full.length + 1);
    const prev2 = line.slice(Math.max(0, m.index - 2), m.index);
    if (/[年月日号:：/%折时分秒点]/.test(after)) continue;
    if (!yen && /\d[:：/]$/.test(prev2)) continue;
    if (!yen && !yuanMark && !dec && !strongCtx) continue;
    if (!dec && !yen && intPart.replace(/,/g, '').length >= 6) continue; // 疑似编号
    const cents = Math.round(Number(intPart.replace(/,/g, '') + (dec ?? '')) * 100);
    if (!(cents > 0) || cents > MAX_AMOUNT_CENTS) continue;
    out.push({ cents, sign: sign.trim(), marked: !!(yen || yuanMark), index: m.index });
  }
  return out;
}

export function extractAmount(lines: string[]): AmountHit | undefined {
  let best: AmountHit | undefined;
  const consider = (h: AmountHit) => {
    if (!best || h.score > best.score) best = h;
  };
  lines.forEach((line, i) => {
    const strong = STRONG_LABELS.find(([re]) => re.test(line));
    if (strong) {
      const [re, score] = strong;
      const tail = line.slice((re.exec(line)?.index ?? 0));
      let nums = numbersInLine(tail, true);
      if (!nums.length && i + 1 < lines.length) nums = numbersInLine(lines[i + 1] ?? '', true);
      const n = nums[0];
      if (n) consider({ cents: n.cents, score, lineIndex: i, sign: n.sign });
      return;
    }
    if (EXCLUDE_LINE_RE.test(line)) return;
    // 账单详情页大号金额：「-25.00」「+100.00」
    if (/^\s*[-+]\s*[¥￥]?\s*\d[\d,]*\.\d{2}\s*$/.test(line)) {
      const n = numbersInLine(line, true)[0];
      if (n) consider({ cents: n.cents, score: 85, lineIndex: i, sign: n.sign });
      return;
    }
    if (/^\s*[¥￥]\s*\d[\d,]*(\.\d{1,2})?\s*$/.test(line)) {
      const n = numbersInLine(line, true)[0];
      if (n) consider({ cents: n.cents, score: 70, lineIndex: i, sign: n.sign });
      return;
    }
    const nums = numbersInLine(line, false);
    if (!nums.length) return;
    const pay = /支付了?|消费了?|付款了?|花费|扣款|刷卡|收款|到账|退款/.test(line);
    for (const n of nums) {
      consider({ cents: n.cents, score: pay && n.marked ? 75 : n.marked ? 40 : 20, lineIndex: i, sign: n.sign });
    }
  });
  return best;
}

// ───────────────────────── 商户 / 时间 / 支付方式 ─────────────────────────
const MERCHANT_LABELS: Array<[string, number]> = [
  ['商户全称', 100],
  ['收款方全称', 95],
  ['商户名称', 90],
  ['收款方', 90],
  ['收款人', 85],
  ['交易对方', 85],
  ['对方户名', 80],
  ['商家', 70],
  ['商户', 70],
  ['店铺', 65],
  ['商品说明', 50],
  ['商品', 45],
];
const ANY_LABEL_RE =
  /^(商户全称|收款方全称|商户名称|收款方|收款人|交易对方|对方户名|商家|商户|店铺|商品说明|商品|支付方式|付款方式|支付时间|创建时间|交易时间|付款时间|当前状态|交易状态|备注|账单分类|标签|计入收支)/;
const STATUS_RE =
  /^(支付成功|交易成功|付款成功|已支付|已完成|完成|当前状态|账单详情|全部账单|返回|微信支付|支付宝|交易状态|对此订单有疑问|查看|更多|联系商家|申请电子发票|账单服务)/;

function labelValue(lines: string[], i: number, label: string): string {
  const line = lines[i] ?? '';
  const v = line.slice(label.length).replace(/^[\s:：]+/, '').trim();
  if (v) return v;
  const next = (lines[i + 1] ?? '').trim();
  if (next && !ANY_LABEL_RE.test(next) && !/^[-+]?[¥￥]?\d/.test(next)) return next;
  return '';
}

export function extractMerchant(lines: string[], text: string, amountLine: number | undefined): { merchant: string; score: number } {
  let best = { merchant: '', score: 0 };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    for (const [label, score] of MERCHANT_LABELS) {
      if (line.startsWith(label) && score > best.score) {
        const rawV = labelValue(lines, i, label);
        const v = rawV.replace(/\s+(?:实付金额|实付款|实付|支付金额|付款金额|金额|消费|付款)[:：\s¥￥\d].*$/, '').trim();
        if (v) best = { merchant: v, score };
        break;
      }
    }
  }
  if (best.score) return best;
  const patterns: RegExp[] = [
    /在\s*([^\s，,。;；¥￥]{2,30}?)\s*(?:使用\s*apple\s*pay\s*)?(?:消费|支付|付款|刷卡)/i,
    /(?:付款给|支付给|转账给|向)\s*([^\s，,。;；¥￥]{2,30})/,
    /([^\s，,。;；¥￥]{2,30}?)\s*(?:扣款|扣费)/,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]) return { merchant: m[1], score: 60 };
  }
  const isPlain = (l: string) =>
    !!l && !STATUS_RE.test(l) && !ANY_LABEL_RE.test(l) && !/\d{2,}/.test(l) && /[\u4e00-\u9fa5a-zA-Z]{2,}/.test(l) && l.length <= 30;
  if (amountLine !== undefined) {
    const prev = lines[amountLine - 1];
    if (prev && isPlain(prev)) return { merchant: prev, score: 40 };
  }
  const first = lines.find(isPlain);
  return first ? { merchant: first, score: 20 } : { merchant: '', score: 0 };
}

const TIME_LABEL_RE = /^(支付时间|创建时间|交易时间|付款时间|退款时间|到账时间|转账时间|消费时间|下单时间)/;
const DT_IN_TEXT_RE =
  /(\d{4}\s*[年\-/.]\s*\d{1,2}\s*[月\-/.]\s*\d{1,2}\s*[日号]?(?:\s*\d{1,2}\s*[:：]\s*\d{2}(?:\s*[:：]\s*\d{2})?)?|\d{1,2}\s*月\s*\d{1,2}\s*[日号]\s*\d{1,2}\s*[:：]\s*\d{2}(?:\s*[:：]\s*\d{2})?)/;

export function extractOccurredAt(lines: string[], text: string, capturedAt: string): string | null {
  for (let i = 0; i < lines.length; i++) {
    const m = TIME_LABEL_RE.exec(lines[i] ?? '');
    if (m) {
      const v = labelValue(lines, i, m[1] ?? '');
      const dt = v ? parseDateTime(v, capturedAt) : null;
      if (dt) return dt;
    }
  }
  const m = DT_IN_TEXT_RE.exec(text);
  return m?.[1] ? parseDateTime(m[1], capturedAt) : null;
}

const PAYMENT_KEYWORDS = ['花呗', '余额宝', '零钱通', '零钱', '信用卡', '储蓄卡', '借记卡', 'Apple Pay', '云闪付', '京东支付', '白条', '数字人民币'];

export function extractPayment(lines: string[], text: string): string {
  for (let i = 0; i < lines.length; i++) {
    const m = /^(支付方式|付款方式|付款卡|支付卡|卡片名称|卡片)/.exec(lines[i] ?? '');
    if (m) {
      const v = labelValue(lines, i, m[1] ?? '')
        .replace(/[(（][^)）]*[)）]/g, '')
        .replace(/尾号\*+/g, '')
        .trim();
      if (v) return v.slice(0, 30);
    }
  }
  const lower = text.toLowerCase();
  const kw = PAYMENT_KEYWORDS.find((k) => lower.includes(k.toLowerCase()));
  if (kw) return kw;
  if (/支付宝|alipay/i.test(text)) return '支付宝';
  if (/微信|wechat/i.test(text)) return '微信支付';
  return '其他';
}

function detectType(text: string, sign: string): TransactionType {
  if (REFUND_RE.test(text)) return 'refund';
  if (/已收款|收款成功|已收钱|已存入|到账|工资|收到/.test(text)) return 'income';
  if (TRANSFER_RE.test(text)) return 'transfer';
  if (sign === '+' || INCOME_RE.test(text)) return 'income';
  return 'expense';
}

function aaRemark(text: string): string {
  const m = /(\d+|[两三四五六七八九十])\s*(?:个)?人\s*(?:aa|AA|平摊|均摊|分摊)?/.exec(text);
  return m ? `${m[1]}人AA` : 'AA 待收';
}

// ───────────────────────── 个人借还识别 ─────────────────────────
function cleanDebtPerson(raw: string): string {
  const cleaned = raw
    .replace(/^(今天|昨天|前天|刚才|刚刚|我|用微信|用支付宝|微信|支付宝)+/, '')
    .replace(/(那边|那里|那儿|那|的钱|钱|款|了)+$/, '')
    .trim()
    .slice(0, 20);
  if (!cleaned || NON_PERSONAL_DEBT_RE.test(cleaned)) return '';
  if (/^(我|自己|他|她|它|钱|账|款|借|还)$/.test(cleaned)) return '';
  return cleaned;
}

export interface ExplicitDebtMatch {
  person: string;
  direction: DebtDirection;
  amountCents: number;
  remark: string;
}

/** 识别单句明确个人借还指令（如“借给小明500”“小红还我200”“向老王借300”“还给张三150”） */
export function matchExplicitDebt(seg: string): ExplicitDebtMatch | null {
  const s = seg.trim();
  if (!s || NON_PERSONAL_DEBT_RE.test(s)) return null;
  const amt = findVoiceAmount(s);
  if (!amt) return null;

  const head = s.slice(0, amt.start).trim();
  const patterns: Array<[DebtDirection, RegExp]> = [
    ['lend', /(?:借给|借出给|转借给|借出)\s*([^\s，,。！？?!¥￥]{1,16}?)(?:了)?$/],
    ['lend', /(?:借了)\s*([^\s，,。！？?!¥￥]{1,16})$/],
    ['repay', /([^\s，,。！？?!¥￥]{1,16}?)\s*(?:还我|还给我|还了我|归还我|把钱还我|还钱给我|还账了?|还款)$/],
    ['repay', /收到\s*([^\s，,。！？?!¥￥]{1,16}?)\s*(?:还的|还款|归还)$/],
    ['borrow', /(?:向|找|跟|从)\s*([^\s，,。！？?!¥￥]{1,16}?)\s*借(?:了|入)?$/],
    ['borrow', /借入\s*([^\s，,。！？?!¥￥]{1,16})$/],
    ['return', /(?:还给|归还给|归还|还了)\s*([^\s，,。！？?!¥￥]{1,16})$/],
  ];

  for (const [direction, re] of patterns) {
    const m = re.exec(head);
    if (!m?.[1]) continue;
    const person = cleanDebtPerson(m[1]);
    if (!person) continue;
    return {
      person,
      direction,
      amountCents: amt.cents,
      remark: s.slice(0, 120),
    };
  }
  return null;
}

// ───────────────────────── OCR 模式 ─────────────────────────
export function parseOcr(ctx: ParseContext): ParsedTransaction[] {
  const lines = ctx.text.split('\n').map((l) => l.trim()).filter(Boolean);
  const amount = extractAmount(lines);
  if (!amount) return [];
  const { merchant: rawMerchant, score: merchantScore } = extractMerchant(lines, ctx.text, amount.lineIndex);
  const occurredAt = extractOccurredAt(lines, ctx.text, ctx.capturedAt) ?? ctx.capturedAt;
  const type = detectType(ctx.text, amount.sign);
  const merchant = cleanMerchantName(rawMerchant);
  const isAA = AA_RE.test(ctx.text);
  const isReimbursable = type === 'expense' && (REIMBURSE_RE.test(ctx.text) || (/报销/.test(ctx.text) && !REIMBURSE_INCOME_RE.test(ctx.text)));

  let guess = guessCategory(merchant, ctx.text, occurredAt, ctx.rules);
  if (type === 'transfer' && !guess.ruleId) guess = { category: 'other', subcategory: '其他', confidence: 0.85 };
  if (type === 'income' && !guess.ruleId && guess.confidence < 0.85) guess = { category: 'other', subcategory: '其他', confidence: 0.8 };

  const amountConf = amount.score >= 85 ? 0.95 : amount.score >= 60 ? 0.8 : amount.score >= 40 ? 0.65 : 0.5;
  const merchantConf = merchantScore >= 60 ? 0.95 : merchantScore >= 40 ? 0.8 : 0.6;
  return [
    {
      amountCents: amount.cents,
      type,
      category: guess.category,
      subcategory: guess.subcategory,
      merchant,
      payment: extractPayment(lines, ctx.text),
      occurredAt,
      remark: isAA ? aaRemark(ctx.text) : '',
      confidence: Math.min(amountConf, merchantConf, guess.confidence),
      isAA,
      isReimbursable,
    },
  ];
}

// ───────────────────────── 语音模式 ─────────────────────────
const CN_DIGITS: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };

export function parseChineseNumber(s: string): number {
  let total = 0;
  let section = 0;
  let num = 0;
  let lastUnit = 1;
  for (const ch of s) {
    if (ch in CN_DIGITS) {
      num = CN_DIGITS[ch] ?? 0;
    } else if (ch === '万') {
      section = (section + num) * 10000;
      total += section;
      section = 0;
      num = 0;
      lastUnit = 10000;
    } else if (ch in CN_UNITS) {
      const u = CN_UNITS[ch] ?? 1;
      section += (num || (u === 10 ? 1 : 0)) * u;
      num = 0;
      lastUnit = u;
    } else return Number.NaN;
  }
  // 「一百二」= 120：末尾数字按上一单位的 1/10 计
  if (num && lastUnit >= 100 && !/零/.test(s.slice(-2))) num *= lastUnit / 10;
  return total + section + num;
}

interface VoiceAmount {
  cents: number;
  start: number;
  end: number;
}

function findVoiceAmount(seg: string): VoiceAmount | undefined {
  // 「3块5」
  let m = /(\d+)\s*块\s*(\d)(?![\d.])/.exec(seg);
  if (m) return { cents: Number(m[1]) * 100 + Number(m[2]) * 10, start: m.index, end: m.index + m[0].length };
  // 中文数字 + 块/元
  m = /([零一二两三四五六七八九十百千万]+)\s*(?:块钱|块|元)(?:\s*([一二三四五六七八九])(?:毛|角)?)?/.exec(seg);
  if (m) {
    const v = parseChineseNumber(m[1] ?? '');
    if (Number.isFinite(v) && v > 0) {
      const jiao = m[2] ? (CN_DIGITS[m[2]] ?? 0) : 0;
      return { cents: Math.round(v * 100) + jiao * 10, start: m.index, end: m.index + m[0].length };
    }
  }
  const all = [...seg.matchAll(/([¥￥])?\s*(\d+(?:\.\d{1,2})?)\s*(块钱|块|元|rmb)?/gi)];
  if (!all.length) return undefined;
  const pick = all.find((x) => x[1] || x[3]) ?? all[all.length - 1]!;
  const cents = Math.round(Number(pick[2]) * 100);
  if (!(cents > 0) || cents > MAX_AMOUNT_CENTS) return undefined;
  return { cents, start: pick.index ?? 0, end: (pick.index ?? 0) + pick[0].length };
}

const LEAD_FILLER_RE = /^(今天|昨天|前天|刚才|刚刚|早上|上午|中午|下午|晚上|我|又|给|在|去|用|一共|共|总共|还有|然后|另外)+/;
const TRAIL_FILLER_RE = /(花了|付了|用了|一共|总共|共计|共|花|付|了|是|大概|左右|钱)+$/;

function cleanVoiceDesc(s: string): string {
  let d = s
    .replace(/(?<![a-z])aa制?(?![a-z])/gi, '')
    .replace(/可报销|待报销|要报销|走报销|申请报销|公司报销|发票报销|出差报销/g, '')
    .replace(/[，,。.!！?？\s]+/g, '');
  d = d.replace(/花了|付了/g, '');
  for (let i = 0; i < 3; i++) d = d.replace(LEAD_FILLER_RE, '').replace(TRAIL_FILLER_RE, '');
  return d.slice(0, 30);
}

export function parseVoice(ctx: ParseContext): ParsedTransaction[] {
  const text = ctx.text.replace(/\n/g, '，');
  const segments = text
    .split(/[，,。；;、！!？?\n]+|还有|然后|另外/)
    .map((s) => s.trim())
    .filter(Boolean);
  const dayShift = /前天/.test(text) ? -2 : /昨天|昨晚/.test(text) ? -1 : 0;
  const occurredAt = dayShift ? addDaysIso(ctx.capturedAt, dayShift) : ctx.capturedAt;
  const out: ParsedTransaction[] = [];
  let pending = '';
  for (const seg of segments) {
    const amt = findVoiceAmount(seg);
    if (!amt) {
      pending = pending ? `${pending}，${seg}` : seg;
      continue;
    }
    const rest = seg.slice(0, amt.start) + seg.slice(amt.end);
    const full = pending ? `${pending}，${seg}` : seg;
    const desc = cleanVoiceDesc(`${pending}${rest}`);
    pending = '';
    out.push(buildVoiceItem(ctx, amt.cents, desc, full, occurredAt));
  }
  // 尾部无金额的补充说明（如「…，大家AA」「…，可报销」）并入最后一笔
  if (pending && out.length) {
    const last = out[out.length - 1]!;
    let handled = false;
    if (AA_RE.test(pending)) {
      last.isAA = true;
      last.remark = aaRemark(pending);
      handled = true;
    }
    if (last.type === 'expense' && (REIMBURSE_RE.test(pending) || (/报销/.test(pending) && !REIMBURSE_INCOME_RE.test(pending)))) {
      last.isReimbursable = true;
      handled = true;
    }
    if (!handled && !last.remark) last.remark = pending.slice(0, 100);
  }
  return out;
}

function buildVoiceItem(ctx: ParseContext, cents: number, desc: string, segText: string, occurredAt: string): ParsedTransaction {
  const debt = matchExplicitDebt(segText);
  if (debt) {
    return {
      amountCents: debt.amountCents,
      type: 'transfer',
      category: 'loan_transfer',
      subcategory: DEBT_SUBCATEGORY[debt.direction],
      merchant: debt.person,
      payment: extractPayment([], segText),
      occurredAt,
      remark: debt.remark,
      confidence: 0.95,
      isAA: false,
      isReimbursable: false,
      debtDirection: debt.direction,
      debtPerson: debt.person,
    };
  }

  let type: TransactionType = 'expense';
  if (REFUND_RE.test(segText)) type = 'refund';
  else if (/工资|奖金|报销到账|报销收款|收到报销|报销款|报销入账|收到|收入|到账|红包收/.test(segText)) type = 'income';
  else if (/还信用卡|信用卡还款|还款|还花呗|还白条|转账|转给|提现|存入/.test(segText)) type = 'transfer';

  let guess = guessCategory(desc, segText, occurredAt, ctx.rules);
  if (type === 'transfer' && !guess.ruleId) guess = { category: 'other', subcategory: '其他', confidence: 0.85 };
  if (type === 'income' && !guess.ruleId && guess.confidence < 0.85) guess = { category: 'other', subcategory: '其他', confidence: 0.8 };
  const isAA = AA_RE.test(segText);
  const isReimbursable = type === 'expense' && (REIMBURSE_RE.test(segText) || (/报销/.test(segText) && !REIMBURSE_INCOME_RE.test(segText)));
  const merchant = cleanMerchantName(desc || (guess.subcategory && guess.subcategory !== '未分类' ? guess.subcategory : '语音记账'));
  return {
    amountCents: cents,
    type,
    category: guess.category,
    subcategory: guess.subcategory,
    merchant,
    payment: extractPayment([], segText),
    occurredAt,
    remark: isAA ? aaRemark(segText) : '',
    confidence: Math.min(0.9, guess.confidence),
    isAA,
    isReimbursable,
  };
}

export function isVoiceLike(ctx: ParseContext): boolean {
  if (ctx.source === 'shortcut_voice') return true;
  if (ctx.source === 'shortcut_ocr' || ctx.source === 'shortcut_applepay') return false;
  if (OCR_HINT_RE.test(ctx.text)) return false;
  return ctx.text.length <= 120 && ctx.text.split('\n').length <= 3;
}

// ───────────────────────── 本地统计问答 & 增强查账 ─────────────────────────
function y(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`;
}

function fmtYuanNum(v: unknown): string {
  return `¥${Number(v ?? 0).toFixed(2)}`;
}

export function localChatReply(ctx: ChatContext): string {
  const s = ctx.stats;
  const q = ctx.message;
  const cats = s.categories.slice(0, 3).map((c) => `${categoryName(c.category, ctx.customCategories)} ${y(c.amountCents)}`);
  const remaining = s.budgetCents - s.expenseCents;
  const parts: string[] = [];

  if (/预算|还能花|剩多少|超支/.test(q)) {
    parts.push(
      s.budgetCents > 0
        ? remaining >= 0
          ? `${s.month} 预算 ${y(s.budgetCents)}，已花 ${y(s.expenseCents)}（${(s.budgetUsedRatio * 100).toFixed(0)}%），还可以花 ${y(remaining)}。`
          : `${s.month} 已超支 ${y(-remaining)}（预算 ${y(s.budgetCents)}，已花 ${y(s.expenseCents)}），建议控制非必要开销。`
        : `还没有设置月预算，本月已花 ${y(s.expenseCents)}。`,
    );
  }
  if (/订阅|会员|续费|自动扣/.test(q)) {
    parts.push(
      s.subscriptions.length
        ? `识别到 ${s.subscriptions.length} 个周期扣款：` +
            s.subscriptions.map((x) => `${x.merchant} ${y(x.amountCents)}/${x.periodDays}天（${x.daysUntilNext} 天后）`).join('；') + '。'
        : '暂时没有识别到周期性订阅扣款。',
    );
  }
  if (/商户|哪家|店|在哪/.test(q)) {
    parts.push(
      s.topMerchants.length
        ? '花钱最多的商户：' + s.topMerchants.slice(0, 3).map((m) => `${m.merchant} ${y(m.amountCents)}（${m.count}笔）`).join('、') + '。'
        : '本月还没有支出记录。',
    );
  }
  if (/分类|哪类|哪方面|最多|主要/.test(q) && !parts.length) {
    parts.push(cats.length ? `本月支出前三：${cats.join('、')}。` : '本月还没有支出记录。');
  }
  if (/上月|上个月|对比|环比/.test(q)) {
    const diff = s.expenseCents - s.prevMonthExpenseCents;
    parts.push(`上月支出 ${y(s.prevMonthExpenseCents)}，本月 ${y(s.expenseCents)}，${diff >= 0 ? '多' : '少'}花了 ${y(Math.abs(diff))}。`);
  }
  if (/审核|确认|待处理/.test(q)) parts.push(`目前有 ${s.needsReviewCount} 笔账单待审核确认。`);
  if (/aa|AA|垫付|待收|借还|欠款|欠我|我欠/.test(q)) {
    const d = s.debtSummary;
    const debtMsg = d && (d.receivableCents > 0 || d.payableCents > 0)
      ? `借还往来：待收回 ${y(d.receivableCents)}，待归还 ${y(d.payableCents)}（${d.activePeopleCount} 人未结清）。`
      : '';
    parts.push(`${debtMsg}${s.aaPendingCents > 0 ? `本月 AA 待收 ${y(s.aaPendingCents)}。` : (!debtMsg ? '当前没有未结清的借还或 AA 待收记录。' : '')}`);
  }
  if (/银行卡|账户|工行|建行|招行|微信|支付宝/.test(q) && s.payments?.length) {
    const topP = s.payments.filter((p) => p.expenseCents > 0).slice(0, 5);
    if (topP.length) {
      parts.push('各账户支出：' + topP.map((p) => `${p.payment} ${y(p.expenseCents)}（${p.count}笔）`).join('、') + '。');
    }
  }
  if (/报销/.test(q)) parts.push(`${formatReimbursePoolText(s)}。`);

  if (!parts.length) {
    parts.push(`${s.month} 支出 ${y(s.expenseCents)}，收入 ${y(s.incomeCents)}，结余 ${y(s.balanceCents)}。`);
    if (cats.length) parts.push(`支出前三：${cats.join('、')}。`);
    if (s.budgetCents > 0) parts.push(remaining >= 0 ? `预算还剩 ${y(remaining)}。` : `已超预算 ${y(-remaining)}。`);
    if (s.needsReviewCount) parts.push(`有 ${s.needsReviewCount} 笔待审核。`);
  }
  return parts.join('\n') + '\n（本地离线分析，配置 AI Key 后可获得更智能的回答）';
}

function detectCategoryFromQuestion(q: string, ctx: ChatContext): string | undefined {
  const allCats = [...DEFAULT_CATEGORIES, ...ctx.customCategories];
  for (const c of allCats) {
    if (q.includes(c.name) || q.includes(c.name.slice(0, 2))) return c.id;
  }
  if (/吃饭|餐饮|外卖|咖啡|奶茶|零食|买菜/.test(q)) return 'food';
  if (/打车|地铁|交通|通勤|高铁|机票|公交/.test(q)) return 'transport';
  if (/猫粮|狗粮|宠物/.test(q)) return 'pet';
  if (/衣服|鞋子|服饰/.test(q)) return 'clothing';
  if (/网购|购物|超市|日用/.test(q)) return 'shopping';
  if (/房租|水电|燃气|物业/.test(q)) return 'housing';
  if (/看病|买药|医疗|体检|健身/.test(q)) return 'medical';
  if (/电影|游戏|旅游|娱乐/.test(q)) return 'entertainment';
  if (/红包|礼物|请客|人情/.test(q)) return 'social';
  if (/chatgpt|claude|gemini|cursor|ai支出|ai 支出/i.test(q)) return 'ai';
  return undefined;
}

function extractKeywordFromQuestion(q: string): string | undefined {
  const knownBrands = [
    '瑞幸', '星巴克', '霸王茶姬', '喜茶', '蜜雪', '美团', '饿了么', '滴滴', '高德',
    '山姆', '盒马', '淘宝', '天猫', '京东', '拼多多', '优衣库', '麦当劳', '肯德基',
    '海底捞', '罗森', '全家', '苹果', 'apple', 'icloud', 'steam', 'chatgpt', 'claude', 'cursor',
  ];
  const lower = q.toLowerCase();
  for (const b of knownBrands) {
    if (lower.includes(b)) return b;
  }
  const m =
    /(?:在|买|吃|喝|去|查(?:一下|查)?)\s*([^\s，,。！？?的多少花了消费支出今年去年本月上月]{2,10}?)(?:花了|花掉|消费|支出|一共|总共|多少|账单|明细|记录)/.exec(q);
  if (m?.[1] && !/^(这月|本月|上月|今年|去年|一共|总共|什么|哪|最大|多少)$/.test(m[1])) {
    return m[1].trim();
  }
  return undefined;
}

function extractPeriodsFromQuestion(q: string, defaultMonth: string): {
  month?: string;
  year?: string;
  comparePair?: [string, string];
} {
  const ymMatches = [...q.matchAll(/\b(20\d{2})[-年/.](0?[1-9]|1[0-2])月?\b/g)].map(
    (m) => `${m[1]}-${String(Number(m[2])).padStart(2, '0')}`,
  );
  const baseYear = defaultMonth.slice(0, 4);
  if (ymMatches.length >= 2) return { comparePair: [ymMatches[0]!, ymMatches[1]!] };

  const cnMonths = [...q.matchAll(/(?<!\d)(1[0-2]|[1-9])月/g)].map((m) => `${baseYear}-${String(Number(m[1])).padStart(2, '0')}`);
  if (cnMonths.length >= 2) return { comparePair: [cnMonths[0]!, cnMonths[1]!] };

  const yearMatches = [...q.matchAll(/\b(20\d{2})\s*年/g)].map((m) => m[1]!);
  if (yearMatches.length >= 2) return { comparePair: [yearMatches[0]!, yearMatches[1]!] };

  if (/去年.*今年|今年.*去年|同比/.test(q)) {
    const curY = currentYear();
    return { comparePair: [String(Number(curY) - 1), curY] };
  }
  if (/上个?月.*(?:本|这)个?月|(?:本|这)个?月.*上个?月|环比|对比/.test(q)) {
    return { comparePair: [shiftMonth(defaultMonth, -1), defaultMonth] };
  }
  if (ymMatches.length === 1) return { month: ymMatches[0] };
  if (/上个?月/.test(q)) return { month: shiftMonth(defaultMonth, -1) };
  if (cnMonths.length === 1) return { month: cnMonths[0] };
  if (yearMatches.length === 1) return { year: yearMatches[0] };
  if (/今年|全年|整年|这一年/.test(q)) return { year: baseYear };
  if (/去年/.test(q)) return { year: String(Number(baseYear) - 1) };
  return {};
}

async function dbEnhancedLocalChat(ctx: ChatContext): Promise<ChatResult> {
  const db = ctx.db!;
  const q = ctx.message;
  const links: AssistantLinkItem[] = [];
  const parts: string[] = [];

  const periods = extractPeriodsFromQuestion(q, ctx.month);
  const keyword = extractKeywordFromQuestion(q);
  const category = detectCategoryFromQuestion(q, ctx);
  const excludeReimbursable = /不含报销|剔除报销|个人自付|自付/.test(q);

  // 1) 周期对比
  if (periods.comparePair) {
    const args = { periodA: periods.comparePair[0], periodB: periods.comparePair[1], excludeReimbursable };
    ctx.callbacks?.onTool?.(previewToolLabel('compare_periods', args, ctx.customCategories));
    const res = await executeAssistantTool(db, 'compare_periods', args, ctx.customCategories);
    links.push(...res.links);
    const d = res.data as {
      periodA?: { period: string; expenseYuan: number; incomeYuan: number };
      periodB?: { period: string; expenseYuan: number; incomeYuan: number };
      expenseDiffYuan?: number;
      expenseChangePct?: number | null;
      topCategoryChanges?: Array<{ category: string; diffYuan: number }>;
    };
    if (d.periodA && d.periodB) {
      const diff = Number(d.expenseDiffYuan ?? 0);
      const pct = d.expenseChangePct != null ? `（${diff >= 0 ? '+' : ''}${d.expenseChangePct}%）` : '';
      parts.push(
        `${d.periodA.period} 支出 ${fmtYuanNum(d.periodA.expenseYuan)}，${d.periodB.period} 支出 ${fmtYuanNum(d.periodB.expenseYuan)}，${diff >= 0 ? '多花' : '少花'} ${fmtYuanNum(Math.abs(diff))}${pct}。`,
      );
      if (d.topCategoryChanges?.length) {
        const topDiffs = d.topCategoryChanges
          .slice(0, 3)
          .map((c) => `${c.category} ${c.diffYuan >= 0 ? '+' : '-'}${fmtYuanNum(Math.abs(c.diffYuan))}`)
          .join('、');
        parts.push(`变动最大分类：${topDiffs}。`);
      }
    }
  }

  // 2) 报销 / 借还 / 订阅 / 固定账单与分期专项账本
  const askRecurring = /固定账单|固定支出|每月固定|分期|还有几期|剩余.*期|自动入账|定期扣款|(?:房租|房贷).*(?:固定|自动|下次|每月)|(?:固定|自动|下次).*(?:房租|房贷)/.test(q);
  const askReimb = /报销/.test(q);
  const askDebts = /借还|欠款|欠我|我欠|谁欠/.test(q);
  const askSubs = /订阅|会员|续费/.test(q);
  if (askReimb || askDebts || askSubs || askRecurring) {
    const hits = [askReimb, askDebts, askSubs, askRecurring].filter(Boolean).length;
    const scope =
      hits > 1
        ? 'all'
        : askRecurring
          ? 'recurring'
          : askDebts
            ? 'debts'
            : askReimb
              ? 'reimburse'
              : 'subscriptions';
    ctx.callbacks?.onTool?.(previewToolLabel('query_special_ledgers', { scope }, ctx.customCategories));
    const res = await executeAssistantTool(db, 'query_special_ledgers', { scope }, ctx.customCategories);
    links.push(...res.links);
    const data = res.data as {
      reimbursePool?: { expenseYuan: number; payoutYuan: number; balanceYuan: number; status: string };
      debts?: { receivableYuan: number; payableYuan: number; activePeopleCount: number; people: Array<{ person: string; netYuan: number; relation: string }> };
      subscriptions?: Array<{ merchant: string; amountYuan: number; periodDays: number; daysUntilNext: number }>;
      recurring?: {
        unavailable?: boolean;
        message?: string;
        activeCount?: number;
        installmentsCount?: number;
        estimatedMonthlyExpenseYuan?: number;
        estimatedMonthlyIncomeYuan?: number;
        items?: Array<{
          name: string;
          type: string;
          amountYuan: number;
          frequencyLabel: string;
          nextRunDate: string;
          remainingInstallments?: number;
          totalInstallments?: number;
        }>;
      };
    };
    if (askReimb && data.reimbursePool) {
      const rp = data.reimbursePool;
      parts.push(
        `报销池：累计垫付 ${fmtYuanNum(rp.expenseYuan)}，已到账 ${fmtYuanNum(rp.payoutYuan)}，当前${rp.status} ${fmtYuanNum(Math.abs(rp.balanceYuan))}。`,
      );
    }
    if (askDebts && data.debts) {
      const dbInfo = data.debts;
      if (dbInfo.activePeopleCount === 0) {
        parts.push('当前没有未结清的借还往来。');
      } else {
        const peopleText = dbInfo.people
          .filter((p) => p.netYuan !== 0)
          .slice(0, 5)
          .map((p) => `${p.person}（${p.relation} ${fmtYuanNum(Math.abs(p.netYuan))}）`)
          .join('、');
        parts.push(
          `借还总览：待收回 ${fmtYuanNum(dbInfo.receivableYuan)}，待归还 ${fmtYuanNum(dbInfo.payableYuan)}；未结清：${peopleText}。`,
        );
      }
    }
    if (askSubs && data.subscriptions) {
      parts.push(
        data.subscriptions.length
          ? `周期订阅（${data.subscriptions.length}项）：` +
              data.subscriptions.map((s) => `${s.merchant} ${fmtYuanNum(s.amountYuan)}/${s.periodDays}天（${s.daysUntilNext}天后）`).join('；') + '。'
          : '暂无识别到的周期性订阅扣款。',
      );
    }
    if (askRecurring && data.recurring) {
      const rec = data.recurring;
      if (rec.unavailable) {
        parts.push(rec.message ?? '暂未查询到固定账单数据。');
      } else if (!rec.items?.length) {
        parts.push('当前没有启用中的固定账单或分期计划，可在「设置 → 固定账单与分期」中添加。');
      } else {
        const incPart =
          Number(rec.estimatedMonthlyIncomeYuan ?? 0) > 0
            ? `，月均固定收入 ${fmtYuanNum(rec.estimatedMonthlyIncomeYuan)}`
            : '';
        parts.push(
          `启用中固定账单/分期共 ${rec.activeCount ?? rec.items.length} 项，估算月均固定支出 ${fmtYuanNum(rec.estimatedMonthlyExpenseYuan)}${incPart}。`,
        );
        const detailText = rec.items
          .slice(0, 6)
          .map((r) => {
            const inst =
              r.remainingInstallments != null
                ? `，剩余 ${r.remainingInstallments}${r.totalInstallments != null ? `/${r.totalInstallments}` : ''} 期`
                : '';
            return `${r.name} ${fmtYuanNum(r.amountYuan)}/${r.frequencyLabel}（下次 ${r.nextRunDate}${inst}）`;
          })
          .join('；');
        parts.push(`明细：${detailText}。`);
      }
    }
  }

  // 2.5) 资产账户余额 / 净资产 / 分类月预算
  const askAccounts = /净资产|总资产|总负债|银行卡余额|账户余额|各卡还剩|卡里还有|余额还有|余额多少|信用卡账单|额度/.test(q);
  const askCatBudgets =
    /分类预算|子预算|各项预算/.test(q) ||
    (Boolean(category) && /预算|还能花|超支|剩多少/.test(q));
  if (askAccounts || askCatBudgets) {
    const scope = askAccounts && askCatBudgets ? 'all' : askAccounts ? 'accounts' : 'budgets';
    const targetMonth = periods.month ?? ctx.month;
    const args = { scope, month: targetMonth, excludeReimbursable };
    ctx.callbacks?.onTool?.(previewToolLabel('query_accounts_and_budgets', args, ctx.customCategories));
    const res = await executeAssistantTool(db, 'query_accounts_and_budgets', args, ctx.customCategories);
    links.push(...res.links);
    const data = res.data as {
      accounts?: {
        unavailable?: boolean;
        message?: string;
        totalAssetsYuan?: number;
        totalLiabilitiesYuan?: number;
        netWorthYuan?: number;
        items?: Array<{ name: string; balanceYuan: number; kind: string }>;
      };
      budgets?: {
        unavailable?: boolean;
        message?: string;
        month?: string;
        items?: Array<{
          categoryId: string;
          category: string;
          budgetYuan: number;
          spentYuan: number;
          remainingYuan: number;
          usedPct: number;
          overBudget: boolean;
        }>;
      };
    };

    if (askAccounts && data.accounts) {
      if (data.accounts.unavailable) {
        parts.push(data.accounts.message ?? '暂未查询到资产账户数据。');
      } else if (!data.accounts.items?.length) {
        parts.push('当前尚未登记资产账户，可在「设置 → 资产账户管理」一键同步历史银行卡。');
      } else {
        const net = Number(data.accounts.netWorthYuan ?? 0);
        const assets = Number(data.accounts.totalAssetsYuan ?? 0);
        const liab = Number(data.accounts.totalLiabilitiesYuan ?? 0);
        const topAccs = data.accounts.items
          .slice(0, 6)
          .map((a) => `${a.name} ${a.balanceYuan < 0 ? '-' : ''}${fmtYuanNum(Math.abs(a.balanceYuan))}`)
          .join('、');
        parts.push(
          `当前净资产 ${net < 0 ? '-' : ''}${fmtYuanNum(Math.abs(net))}（总资产 ${fmtYuanNum(assets)}，总负债 ${fmtYuanNum(liab)}）。各账户余额：${topAccs}。`,
        );
      }
    }

    if (askCatBudgets && data.budgets) {
      if (data.budgets.unavailable) {
        parts.push(data.budgets.message ?? '暂未查询到分类预算数据。');
      } else {
        const bItems = data.budgets.items ?? [];
        const targetItem = category ? bItems.find((b) => b.categoryId === category) : undefined;
        if (category && targetItem) {
          parts.push(
            targetItem.overBudget
              ? `${targetMonth} ${targetItem.category}预算 ${fmtYuanNum(targetItem.budgetYuan)}，已花 ${fmtYuanNum(targetItem.spentYuan)}（${targetItem.usedPct}%），已超支 ${fmtYuanNum(Math.abs(targetItem.remainingYuan))}。`
              : `${targetMonth} ${targetItem.category}预算 ${fmtYuanNum(targetItem.budgetYuan)}，已花 ${fmtYuanNum(targetItem.spentYuan)}（${targetItem.usedPct}%），剩余 ${fmtYuanNum(targetItem.remainingYuan)}。`,
          );
        } else if (category && !targetItem) {
          const catSpent = ctx.stats.categories.find((c) => c.category === category)?.amountCents ?? 0;
          parts.push(
            `尚未给「${categoryName(category, ctx.customCategories)}」设置单独的分类月预算（${targetMonth} 已花 ${y(catSpent)}），可在「设置 → 分类月预算」中添加。`,
          );
        } else if (!bItems.length) {
          parts.push('当前尚未设置分类月预算，可在「设置 → 分类月预算」按大类配置预算上限。');
        } else {
          const lines = bItems
            .slice(0, 6)
            .map((b) =>
              b.overBudget
                ? `${b.category} 已花 ${fmtYuanNum(b.spentYuan)}/${fmtYuanNum(b.budgetYuan)}（超支 ${fmtYuanNum(Math.abs(b.remainingYuan))}）`
                : `${b.category} 已花 ${fmtYuanNum(b.spentYuan)}/${fmtYuanNum(b.budgetYuan)}（剩 ${fmtYuanNum(b.remainingYuan)}）`,
            )
            .join('；');
          parts.push(`${targetMonth} 分类预算进度：${lines}。`);
        }
      }
    }
  }

  // 3) 跨月 / 整年 / 关键词 / 分类精确查账
  const needTxQuery =
    !periods.comparePair &&
    !askAccounts &&
    !askCatBudgets &&
    !askRecurring &&
    (Boolean(keyword) || Boolean(periods.year) || (Boolean(periods.month) && periods.month !== ctx.month) || (Boolean(category) && /多少|一共|花了|明细|统计|最大/.test(q)) || /最大一笔|最贵|大额/.test(q));
  if (needTxQuery) {
    const args: Record<string, unknown> = {
      ...(periods.month ? { month: periods.month } : periods.year ? { year: periods.year } : !keyword ? { month: ctx.month } : {}),
      ...(keyword ? { keyword } : {}),
      ...(category && !keyword ? { category } : {}),
      type: /收入|工资|入账/.test(q) ? 'income' : 'spending',
      excludeReimbursable,
      sortBy: /最大|最贵|大额/.test(q) ? 'amount' : 'date',
      limit: 5,
    };
    ctx.callbacks?.onTool?.(previewToolLabel('query_transactions', args, ctx.customCategories));
    const res = await executeAssistantTool(db, 'query_transactions', args, ctx.customCategories);
    links.push(...res.links);
    const d = res.data as {
      period: string;
      count: number;
      totalYuan: number;
      maxAmountYuan: number;
      samples: Array<{ date: string; merchant: string; amountYuan: number }>;
    };
    const scopeText = [d.period, keyword ? `「${keyword}」` : category ? categoryName(category, ctx.customCategories) : ''].filter(Boolean).join(' ');
    if (d.count === 0) {
      parts.push(`${scopeText} 暂未查到相关记录。`);
    } else {
      const sampleText = d.samples
        .slice(0, 3)
        .map((s) => `${s.date.slice(5, 10)} ${s.merchant} ${fmtYuanNum(s.amountYuan)}`)
        .join('；');
      parts.push(`${scopeText} 共 ${d.count} 笔，合计 ${fmtYuanNum(d.totalYuan)}（单笔最高 ${fmtYuanNum(d.maxAmountYuan)}）。代表流水：${sampleText}。`);
    }
  }

  if (!parts.length) {
    const fallbackText = localChatReply(ctx);
    ctx.callbacks?.onChunk?.(fallbackText);
    return { reply: fallbackText, links: [] };
  }
  const reply = parts.join('\n') + '\n（本地 D1 精准查询，配置 AI Key 后可获得深度分析建议）';
  ctx.callbacks?.onChunk?.(reply);
  return { reply, links: dedupeAssistantLinks(links) };
}

export class FallbackProvider implements AIProvider {
  readonly id = 'fallback' as const;

  async parseTransactions(ctx: ParseContext): Promise<ParsedTransaction[]> {
    if (!ctx.text.trim()) return [];
    const lineCount = ctx.text.trim().split('\n').length;
    if (
      lineCount <= 2 &&
      !/支付成功|交易成功|付款成功|商户全称|收款方|账单详情|apple pay/i.test(ctx.text) &&
      matchExplicitDebt(ctx.text)
    ) {
      return parseVoice(ctx);
    }
    if (isVoiceLike(ctx)) {
      const v = parseVoice(ctx);
      if (v.length) return v;
      return parseOcr(ctx);
    }
    const o = parseOcr(ctx);
    return o.length ? o : parseVoice(ctx);
  }

  async chatAssistantRich(ctx: ChatContext): Promise<ChatResult> {
    if (ctx.db) return dbEnhancedLocalChat(ctx);
    const reply = localChatReply(ctx);
    ctx.callbacks?.onChunk?.(reply);
    return { reply, links: [] };
  }

  async chatAssistant(ctx: ChatContext): Promise<string> {
    return (await this.chatAssistantRich(ctx)).reply;
  }
}
