import type { BillImportPlatform, BillImportRawRow, TransactionType } from '@shared/types';
import { parseAmount } from './format';

export interface BillCsvParseResult {
  platform: BillImportPlatform;
  rows: BillImportRawRow[];
  skippedCount: number;
  encoding: 'utf-8' | 'gb18030';
}

const CLOSED_STATUS_RE = /关闭|失败|撤销|未付款|待付款|已取消|已作废/;
const REFUND_HINT_RE = /退款|退货/;
const LONG_ID_RE = /\b\d{12,}\b/g;
const CARD_TAIL_RE = /(?:\(\s*(?:尾号)?\d{4,}\s*\)|（\s*(?:尾号)?\d{4,}\s*）|(?:尾号|卡号)[\s:：]*\d{4,})/g;
const PHONE_RE = /\b1[3-9]\d{9}\b/g;

function decodeBillBytes(buffer: ArrayBuffer): { text: string; encoding: 'utf-8' | 'gb18030' } {
  const bytes = new Uint8Array(buffer);
  const hasUtf8Bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  if (hasUtf8Bom) {
    return { text: new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, ''), encoding: 'utf-8' };
  }
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
    if (/交易时间|交易创建时间|微信支付|支付宝|收\/支/.test(utf8)) {
      return { text: utf8, encoding: 'utf-8' };
    }
  } catch {
    // 非 UTF-8，回退至 GB18030 / GBK（支付宝默认导出编码）
  }
  for (const label of ['gb18030', 'gbk'] as const) {
    try {
      const decoded = new TextDecoder(label).decode(bytes).replace(/^\uFEFF/, '');
      if (/交易时间|交易创建时间|支付宝|微信支付|收\/支/.test(decoded)) {
        return { text: decoded, encoding: 'gb18030' };
      }
    } catch {
      // 浏览器不支持该编码名时继续尝试下一个
    }
  }
  return { text: new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, ''), encoding: 'utf-8' };
}

/** 兼容 RFC-4180 引号、逗号与支付宝尾部制表符的 CSV 解析器 */
function parseCsvMatrix(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some(Boolean)) rows.push(row);
  }
  return rows;
}

function sanitizeText(raw: string): string {
  const clean = raw
    .replace(CARD_TAIL_RE, '')
    .replace(LONG_ID_RE, '')
    .replace(PHONE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || clean === '/' || clean === '-' || clean === '无') return '';
  return clean.slice(0, 80);
}

function normalizePayment(raw: string, platform: BillImportPlatform): string {
  const clean = raw
    .replace(CARD_TAIL_RE, '')
    .replace(/&.*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || clean === '/' || clean === '-') {
    return platform === 'wechat' ? '微信支付' : '支付宝';
  }
  if (/^(零钱|微信零钱)$/.test(clean)) return '微信支付';
  if (/^(账户余额|余额|支付宝余额)$/.test(clean)) return '支付宝';
  if (/零钱通/.test(clean)) return '零钱通';
  if (/余额宝/.test(clean)) return '余额宝';
  if (/花呗/.test(clean)) return '花呗';
  return clean.slice(0, 32);
}

function parseBillDateTime(raw: string): string | null {
  const clean = raw.trim().replace(/\//g, '-');
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(clean);
  if (!m) return null;
  const pad = (n: string | undefined) => String(Number(n ?? 0)).padStart(2, '0');
  const y = m[1]!;
  const mo = pad(m[2]);
  const d = pad(m[3]);
  const hh = pad(m[4]);
  const mm = pad(m[5]);
  const ss = pad(m[6]);
  return `${y}-${mo}-${d}T${hh}:${mm}:${ss}+08:00`;
}

function parseBillAmountCents(raw: string): number | null {
  const clean = raw
    .replace(/[¥￥,，\s]/g, '')
    .replace(/^[+-]/, '');
  const cents = parseAmount(clean);
  return cents !== null && cents > 0 ? cents : null;
}

function findColumnIndex(headers: readonly string[], candidates: readonly string[]): number {
  for (const cand of candidates) {
    const exact = headers.findIndex(h => h === cand);
    if (exact >= 0) return exact;
  }
  for (const cand of candidates) {
    const fuzzy = headers.findIndex(h => h.includes(cand));
    if (fuzzy >= 0) return fuzzy;
  }
  return -1;
}

/**
 * 浏览器本地解析微信支付 / 支付宝 CSV 账单：
 * - 自动识别 UTF-8 与 GB18030/GBK；
 * - 跳过元数据头、汇总尾、交易关闭及「不计收支」行；
 * - 剥离交易单号、商家单号、对方账号与银行卡尾号，隐私不离机。
 */
export async function parseBillCsvFile(file: File): Promise<BillCsvParseResult> {
  const buffer = await file.arrayBuffer();
  const { text, encoding } = decodeBillBytes(buffer);
  const matrix = parseCsvMatrix(text);
  if (!matrix.length) {
    throw new Error('文件内容为空，请确认选择的是微信或支付宝导出的 CSV 账单');
  }

  let headerRowIdx = -1;
  let platform: BillImportPlatform | null = null;
  const previewText = matrix.slice(0, 20).map(r => r.join(',')).join('\n');

  for (let i = 0; i < Math.min(matrix.length, 40); i++) {
    const cols = matrix[i]!.map(c => c.replace(/\s+/g, ''));
    const hasTime = cols.some(c => c === '交易时间' || c === '交易创建时间' || c === '付款时间');
    const hasDirOrAmt = cols.some(c => c.includes('收/支') || c.includes('金额'));
    if (!hasTime || !hasDirOrAmt) continue;
    headerRowIdx = i;
    if (cols.some(c => c === '交易分类' || c === '商品说明' || c === '收/付款方式' || c === '交易订单号' || c === '交易创建时间')) {
      platform = 'alipay';
    } else if (cols.some(c => c === '交易类型' || c === '当前状态' || c === '支付方式' || c === '交易单号')) {
      platform = 'wechat';
    } else if (/支付宝/.test(previewText)) {
      platform = 'alipay';
    } else {
      platform = 'wechat';
    }
    break;
  }

  if (headerRowIdx < 0 || !platform) {
    throw new Error('未识别到微信或支付宝账单表头，请确认上传的是官方导出的 CSV 文件');
  }

  const headers = matrix[headerRowIdx]!.map(c => c.replace(/\s+/g, ''));
  const idxTime = findColumnIndex(headers, ['交易时间', '付款时间', '交易创建时间']);
  const idxDir = findColumnIndex(headers, ['收/支']);
  const idxAmount = findColumnIndex(headers, ['金额(元)', '金额（元）', '金额']);
  const idxMerchant = findColumnIndex(headers, ['交易对方']);
  const idxProduct = findColumnIndex(headers, ['商品说明', '商品名称', '商品']);
  const idxCategory = findColumnIndex(headers, ['交易分类', '交易类型', '类型']);
  const idxPayment = findColumnIndex(headers, ['支付方式', '收/付款方式']);
  const idxStatus = findColumnIndex(headers, ['当前状态', '交易状态']);
  const idxRemark = findColumnIndex(headers, ['备注']);

  if (idxTime < 0 || idxAmount < 0 || idxDir < 0) {
    throw new Error('账单缺少必要列（交易时间 / 收/支 / 金额），无法解析');
  }

  const rows: BillImportRawRow[] = [];
  let skippedCount = 0;

  for (let i = headerRowIdx + 1; i < matrix.length; i++) {
    const cols = matrix[i]!;
    const rawTime = cols[idxTime] ?? '';
    const occurredAt = parseBillDateTime(rawTime);
    if (!occurredAt) {
      skippedCount++;
      continue;
    }

    const status = idxStatus >= 0 ? (cols[idxStatus] ?? '') : '';
    if (status && CLOSED_STATUS_RE.test(status)) {
      skippedCount++;
      continue;
    }

    const dir = (cols[idxDir] ?? '').trim();
    const rawCategory = idxCategory >= 0 ? sanitizeText(cols[idxCategory] ?? '') : '';
    const product = idxProduct >= 0 ? sanitizeText(cols[idxProduct] ?? '') : '';
    const isRefund = REFUND_HINT_RE.test(status) || REFUND_HINT_RE.test(rawCategory) || REFUND_HINT_RE.test(product);

    let type: TransactionType;
    if (dir === '支出') {
      type = 'expense';
    } else if (dir === '收入') {
      type = isRefund ? 'refund' : 'income';
    } else {
      // 「不计收支」「/」「其他」等内部划转/关闭行默认跳过
      skippedCount++;
      continue;
    }

    const amountCents = parseBillAmountCents(cols[idxAmount] ?? '');
    if (!amountCents) {
      skippedCount++;
      continue;
    }

    const merchantClean = idxMerchant >= 0 ? sanitizeText(cols[idxMerchant] ?? '') : '';
    const merchant = merchantClean || product || rawCategory || (platform === 'wechat' ? '微信商户' : '支付宝商户');
    const remarkRaw = idxRemark >= 0 ? sanitizeText(cols[idxRemark] ?? '') : '';
    const remarkParts: string[] = [];
    if (product && product !== merchant) remarkParts.push(product);
    if (remarkRaw && remarkRaw !== merchant && remarkRaw !== product) remarkParts.push(remarkRaw);
    const remark = remarkParts.join(' · ').slice(0, 120) || undefined;
    const payment = normalizePayment(idxPayment >= 0 ? (cols[idxPayment] ?? '') : '', platform);

    rows.push({
      occurredAt,
      type,
      amountCents,
      merchant,
      payment,
      remark,
      rawCategory: rawCategory || undefined,
      platform,
    });
  }

  return { platform, rows, skippedCount, encoding };
}
