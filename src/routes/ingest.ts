import { Hono } from 'hono';
import type { DebtDirection, IngestItemResult, IngestResponse, TransactionDTO, TransactionSource } from '../../shared/types';
import type { ParseContext } from '../ai/interface';
import { categoryName } from '../ai/prompts';
import { matchExplicitDebt } from '../ai/providers/fallback';
import { routeParse } from '../ai/router';
import { computeDedupKey, normalizeOccurredAt, sanitizeText } from '../ai/sanitize';
import { debtRowToDTO, insertDebtRecord, type DebtRecordRow } from '../db/debts';
import { bumpRuleHits, listRules } from '../db/rules';
import { findDuplicateReimbursePayout, insertReimbursePayout } from '../db/reimbursements';
import { getSettings } from '../db/settings';
import {
  getTransactionByDedupKey,
  insertTransaction,
  monthExpenseCents,
  type NewTransaction,
} from '../db/transactions';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { TX_SOURCES } from '../services/ledger';
import { HttpError, formatYuan, readJsonObject } from '../utils/http';
import { currentMonth, nowIso } from '../utils/time';

export const ingestRoutes = new Hono<AppEnv>();

const MAX_TEXT = 6000;
const MAX_IMAGE_BASE64 = 4 * 1024 * 1024; // 4MB base64 上限
const LARGE_EXPENSE_CENTS = 50_000; // ¥500 大额提醒阈值
const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/gif',
]);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const REIMBURSE_PAYOUT_RE = /报销到账|报销收款|收到报销|报销款|报销入账|报销已打|公司报销|报销/;
const NON_REIMB_SUBCATS = new Set(['AA 收款', '闲置二手']);

const DEBT_SUB_LABEL: Record<DebtDirection, string> = {
  lend: '借出',
  repay: '收到还款',
  borrow: '借入',
  return: '归还借款',
};

const DEBT_ACTION_TEXT: Record<DebtDirection, (person: string) => string> = {
  lend: (p) => `借给 ${p}`,
  repay: (p) => `${p} 还款`,
  borrow: (p) => `向 ${p} 借款`,
  return: (p) => `归还 ${p}`,
};

export function isReimbursePayoutItem(item: {
  type: string;
  category: string;
  subcategory: string;
  merchant: string;
  remark: string;
}): boolean {
  if (item.type !== 'income') return false;
  if (NON_REIMB_SUBCATS.has(item.subcategory)) return false;
  if (item.category === 'reimburse') return true;
  return REIMBURSE_PAYOUT_RE.test(`${item.merchant} ${item.remark}`);
}

export function detectDebtIntent(
  item: {
    amountCents: number;
    debtDirection?: DebtDirection;
    debtPerson?: string;
    merchant: string;
    remark: string;
  },
  rawText: string,
  singleItem: boolean,
): { person: string; direction: DebtDirection; remark: string } | null {
  if (item.debtDirection && item.debtPerson?.trim()) {
    return {
      person: item.debtPerson.trim().slice(0, 24),
      direction: item.debtDirection,
      remark: item.remark || `${DEBT_ACTION_TEXT[item.debtDirection](item.debtPerson.trim())}`,
    };
  }
  if (singleItem && rawText.trim()) {
    const m = matchExplicitDebt(rawText);
    if (m && m.amountCents === item.amountCents) {
      return {
        person: m.person,
        direction: m.direction,
        remark: item.remark || m.remark,
      };
    }
  }
  return null;
}

function normalizeImageInput(
  rawBase64: unknown,
  rawMime: unknown,
): { imageBase64?: string; imageMimeType?: string } {
  if (rawBase64 === undefined || rawBase64 === null || rawBase64 === '') return {};
  if (typeof rawBase64 !== 'string') throw new HttpError(400, 'imageBase64 必须是字符串', 'INVALID_IMAGE');

  let b64 = rawBase64.trim();
  let mime = typeof rawMime === 'string' ? rawMime.trim().toLowerCase() : '';
  const dataUri = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(b64);
  if (dataUri) {
    if (!mime) mime = dataUri[1]!.toLowerCase();
    b64 = dataUri[2]!;
  }
  b64 = b64.replace(/\s+/g, '');
  if (!b64) return {};
  if (b64.length > MAX_IMAGE_BASE64) {
    throw new HttpError(400, '图片过大，请压缩后再上传（上限 4MB base64）', 'IMAGE_TOO_LARGE');
  }
  if (!BASE64_RE.test(b64)) {
    throw new HttpError(400, 'imageBase64 编码格式非法', 'INVALID_IMAGE');
  }
  if (!mime) mime = 'image/jpeg';
  if (mime === 'image/jpg') mime = 'image/jpeg';
  if (!ALLOWED_IMAGE_MIMES.has(mime)) {
    throw new HttpError(400, '不支持的图片格式，请上传 JPEG/PNG/WebP/HEIC 图片', 'INVALID_IMAGE_TYPE');
  }
  return { imageBase64: b64, imageMimeType: mime };
}

async function findDuplicateDebtRecord(
  db: D1Database,
  person: string,
  direction: DebtDirection,
  amountCents: number,
  occurredAt: string,
) {
  const minutePrefix = occurredAt.slice(0, 16);
  const row = await db
    .prepare(
      `SELECT * FROM debt_records
       WHERE TRIM(person) = TRIM(?) AND direction = ? AND amount_cents = ? AND substr(occurred_at, 1, 16) = ?
       LIMIT 1`,
    )
    .bind(person, direction, amountCents, minutePrefix)
    .first<DebtRecordRow>();
  return row ? debtRowToDTO(row) : null;
}

ingestRoutes.post('/', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  const rawText = typeof body.text === 'string' ? body.text : '';
  const { imageBase64, imageMimeType } = normalizeImageInput(body.imageBase64, body.imageMimeType);
  if (!rawText.trim() && !imageBase64) {
    throw new HttpError(400, 'text 或 imageBase64 至少填写一项', 'INVALID_TEXT');
  }

  const source: TransactionSource = TX_SOURCES.includes(body.source as TransactionSource)
    ? (body.source as TransactionSource)
    : 'shortcut_ocr';
  const dryRun = body.dryRun === true;
  const capturedAt = normalizeOccurredAt(typeof body.capturedAt === 'string' ? body.capturedAt : undefined, nowIso());
  const text = rawText.trim() ? sanitizeText(rawText.slice(0, MAX_TEXT)) : '';

  const [settings, rules] = await Promise.all([getSettings(c.env.DB), listRules(c.env.DB)]);
  const ctx: ParseContext = {
    text,
    ...(imageBase64 ? { imageBase64, imageMimeType } : {}),
    source,
    capturedAt,
    timezone: typeof body.timezone === 'string' && body.timezone ? body.timezone : 'Asia/Shanghai',
    hint: typeof body.hint === 'string' ? sanitizeText(body.hint.slice(0, 200)) : undefined,
    rules,
    customCategories: settings.customCategories,
  };
  const outcome = await routeParse(c.env, settings, ctx);

  const results: IngestItemResult[] = [];
  const ruleHits: number[] = [];
  const singleItem = outcome.items.length === 1;

  for (const it of outcome.items) {
    // 1) 明确个人借还自动归入独立借还账本（debt_records），不混入月/年收支
    const debt = detectDebtIntent(it, text, singleItem);
    if (debt) {
      const debtRemark = debt.remark.slice(0, 200);
      const previewTx: TransactionDTO = {
        id: crypto.randomUUID(),
        amountCents: it.amountCents,
        currency: settings.currency,
        type: 'transfer',
        category: 'loan_transfer',
        subcategory: DEBT_SUB_LABEL[debt.direction],
        merchant: debt.person,
        payment: it.payment || '微信支付',
        occurredAt: it.occurredAt,
        remark: debtRemark,
        source,
        confidence: Math.round(it.confidence * 100) / 100,
        needsReview: false,
        isAA: false,
        aaSettled: false,
        isReimbursable: false,
        reimburseSettled: false,
        dedupKey: null,
        rawSummary: (text || '[截图识账]').slice(0, 300),
        createdAt: '',
        updatedAt: '',
      };
      if (dryRun) {
        const dup = await findDuplicateDebtRecord(c.env.DB, debt.person, debt.direction, it.amountCents, it.occurredAt);
        results.push(
          dup
            ? { status: 'duplicate', transaction: { ...previewTx, id: dup.id }, provider: outcome.provider, message: '已存在相同借还记录' }
            : { status: 'created', transaction: previewTx, provider: outcome.provider, message: '预览：将自动记入借还账本（不计入月收支）' },
        );
        continue;
      }
      try {
        const dup = await findDuplicateDebtRecord(c.env.DB, debt.person, debt.direction, it.amountCents, it.occurredAt);
        if (dup) {
          results.push({ status: 'duplicate', transaction: { ...previewTx, id: dup.id }, provider: outcome.provider, message: '重复借还记录，已忽略' });
        } else {
          const saved = await insertDebtRecord(c.env.DB, {
            id: previewTx.id,
            person: debt.person,
            direction: debt.direction,
            amountCents: it.amountCents,
            currency: settings.currency,
            occurredAt: it.occurredAt,
            payment: previewTx.payment,
            remark: debtRemark,
          });
          results.push({
            status: 'created',
            transaction: { ...previewTx, id: saved.id, createdAt: saved.createdAt, updatedAt: saved.updatedAt },
            provider: outcome.provider,
            message: '已自动记入借还账本（不计入月收支）',
          });
        }
      } catch {
        results.push({ status: 'error', provider: outcome.provider, message: '借还记录入库失败' });
      }
      continue;
    }

    // 2) 报销到账自动归入独立报销池（reimburse_payouts），不混入月/年收入
    if (isReimbursePayoutItem(it)) {
      const payoutRemark = it.remark || it.merchant || '报销到账';
      const previewTx: TransactionDTO = {
        id: crypto.randomUUID(),
        amountCents: it.amountCents,
        currency: settings.currency,
        type: 'income',
        category: 'reimburse',
        subcategory: '独立报销池',
        merchant: payoutRemark,
        payment: it.payment,
        occurredAt: it.occurredAt,
        remark: payoutRemark,
        source,
        confidence: Math.round(it.confidence * 100) / 100,
        needsReview: false,
        isAA: false,
        aaSettled: false,
        isReimbursable: false,
        reimburseSettled: false,
        dedupKey: null,
        rawSummary: (text || '[截图识账]').slice(0, 300),
        createdAt: '',
        updatedAt: '',
      };
      if (dryRun) {
        const dup = await findDuplicateReimbursePayout(c.env.DB, it.amountCents, it.occurredAt);
        results.push(
          dup
            ? { status: 'duplicate', transaction: { ...previewTx, id: dup.id }, provider: outcome.provider, message: '已存在相同报销到账记录' }
            : { status: 'created', transaction: previewTx, provider: outcome.provider, message: '预览：将自动记入独立报销池（不计入月收入）' },
        );
        continue;
      }
      try {
        const dup = await findDuplicateReimbursePayout(c.env.DB, it.amountCents, it.occurredAt);
        if (dup) {
          results.push({ status: 'duplicate', transaction: { ...previewTx, id: dup.id }, provider: outcome.provider, message: '重复报销到账，已忽略' });
        } else {
          const saved = await insertReimbursePayout(c.env.DB, {
            id: previewTx.id,
            amountCents: it.amountCents,
            currency: settings.currency,
            receivedAt: it.occurredAt,
            payment: it.payment || '银行卡',
            remark: payoutRemark,
          });
          results.push({
            status: 'created',
            transaction: { ...previewTx, id: saved.id, createdAt: saved.createdAt, updatedAt: saved.updatedAt },
            provider: outcome.provider,
            message: '已自动记入独立报销池（不计入月收入）',
          });
        }
      } catch {
        results.push({ status: 'error', provider: outcome.provider, message: '报销到账入库失败' });
      }
      continue;
    }

    // 3) 常规收支流水写入 transactions
    const dedupKey = await computeDedupKey(it.amountCents, it.merchant, it.occurredAt);
    const tx: NewTransaction = {
      id: crypto.randomUUID(),
      amountCents: it.amountCents,
      currency: settings.currency,
      type: it.type,
      category: it.category,
      subcategory: it.subcategory,
      merchant: it.merchant,
      payment: it.payment,
      occurredAt: it.occurredAt,
      remark: it.remark,
      source,
      confidence: Math.round(it.confidence * 100) / 100,
      needsReview: it.needsReview,
      isAA: it.isAA,
      aaSettled: false,
      isReimbursable: it.isReimbursable,
      reimburseSettled: false,
      dedupKey,
      rawSummary: (text || '[截图识账]').slice(0, 300),
    };
    if (dryRun) {
      const existing = await getTransactionByDedupKey(c.env.DB, dedupKey);
      results.push(
        existing
          ? { status: 'duplicate', transaction: existing, provider: outcome.provider, message: '已存在相同账单' }
          : {
              status: tx.needsReview ? 'needs_review' : 'created',
              transaction: { ...tx, createdAt: '', updatedAt: '' },
              provider: outcome.provider,
              message: '预览（dryRun，未入库）',
            },
      );
      continue;
    }
    try {
      const r = await insertTransaction(c.env.DB, tx);
      if (r.status === 'duplicate') {
        results.push({ status: 'duplicate', transaction: r.transaction, provider: outcome.provider, message: '重复账单，已忽略' });
      } else {
        if (it.ruleId) ruleHits.push(it.ruleId);
        results.push({
          status: r.transaction.needsReview ? 'needs_review' : 'created',
          transaction: r.transaction,
          provider: outcome.provider,
          ...(outcome.message ? { message: outcome.message } : {}),
        });
      }
    } catch {
      results.push({ status: 'error', provider: outcome.provider, message: '入库失败' });
    }
  }
  if (ruleHits.length) await bumpRuleHits(c.env.DB, ruleHits);

  if (!results.length) {
    results.push({ status: 'skipped', provider: outcome.provider, message: outcome.message ?? '未识别到账单金额' });
  }

  // 新支出入库后追加简洁的预算预警与大额消费提示
  let budgetHint: string | undefined;
  if (!dryRun) {
    const createdExpenses = results.filter(
      (r) => (r.status === 'created' || r.status === 'needs_review') && r.transaction?.type === 'expense',
    );
    if (createdExpenses.length) {
      const hints: string[] = [];
      if (createdExpenses.some((r) => (r.transaction?.amountCents ?? 0) >= LARGE_EXPENSE_CENTS)) {
        hints.push('⚠️大额消费');
      }
      if (settings.monthlyBudgetCents > 0) {
        try {
          const spentCents = await monthExpenseCents(c.env.DB, currentMonth());
          const remain = settings.monthlyBudgetCents - spentCents;
          hints.push(
            remain >= 0
              ? `本月剩余预算 ¥${formatYuan(remain)}`
              : `本月已超预算 ¥${formatYuan(-remain)}`,
          );
        } catch {
          // 统计查询异常不影响主记账回执
        }
      }
      if (hints.length) budgetHint = hints.join('，');
    }
  }

  const res: IngestResponse = {
    ok: results.some((r) => r.status !== 'error' && r.status !== 'skipped'),
    results,
    summary: buildSummary(results, dryRun, settings.customCategories, outcome.message, budgetHint),
    aiRemaining: outcome.aiRemaining,
  };
  return c.json(res);
});

const TYPE_LABEL: Record<string, string> = { expense: '', income: '收入', transfer: '转账', refund: '退款' };

function describe(t: TransactionDTO, custom: Parameters<typeof categoryName>[1]): string {
  if (t.type === 'income' && t.category === 'reimburse' && t.subcategory === '独立报销池') {
    return `报销池到账 ${t.merchant} ¥${formatYuan(t.amountCents)}（不计入月收入）`;
  }
  if (t.type === 'transfer' && t.category === 'loan_transfer' && Object.values(DEBT_SUB_LABEL).includes(t.subcategory)) {
    return `借还账本·${t.subcategory} ${t.merchant} ¥${formatYuan(t.amountCents)}（不计入月收支）`;
  }
  const label = TYPE_LABEL[t.type] ? `${TYPE_LABEL[t.type]} ` : '';
  const tags = [t.isAA ? 'AA' : '', t.isReimbursable ? '可报销' : ''].filter(Boolean).join('·');
  return `${label}${t.merchant} ¥${formatYuan(t.amountCents)}（${categoryName(t.category, custom)}${tags ? `·${tags}` : ''}）`;
}

/** 给快捷指令朗读/弹窗的简短中文 */
export function buildSummary(
  results: IngestItemResult[],
  dryRun: boolean,
  custom: Parameters<typeof categoryName>[1],
  degradeMsg?: string,
  budgetHint?: string,
): string {
  const created = results.filter((r) => (r.status === 'created' || r.status === 'needs_review') && r.transaction);
  const dup = results.filter((r) => r.status === 'duplicate' && r.transaction);
  const parts: string[] = [];
  if (created.length) {
    parts.push(`${dryRun ? '识别到' : '已记账'}：${created.map((r) => describe(r.transaction!, custom)).join('；')}`);
    const review = created.filter((r) => r.status === 'needs_review').length;
    if (review) parts.push(`${review} 笔待确认`);
  }
  if (dup.length) parts.push(`重复账单已忽略：${dup.map((r) => describe(r.transaction!, custom)).join('；')}`);
  if (!created.length && !dup.length) {
    const err = results.find((r) => r.status === 'error');
    const skip = results.find((r) => r.status === 'skipped');
    parts.push(
      err
        ? `记账失败：${err.message ?? '未知错误'}`
        : skip?.message && skip.message !== '未识别到账单金额'
          ? skip.message
          : '没有识别到账单金额，请手动记一笔',
    );
  }
  if (budgetHint && created.length) parts.push(budgetHint);
  if (degradeMsg && created.length) parts.push(degradeMsg);
  return parts.join('。') + '。';
}
