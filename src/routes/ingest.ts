import { Hono } from 'hono';
import type { IngestItemResult, IngestResponse, TransactionDTO, TransactionSource } from '../../shared/types';
import type { ParseContext } from '../ai/interface';
import { categoryName } from '../ai/prompts';
import { routeParse } from '../ai/router';
import { computeDedupKey, normalizeOccurredAt, sanitizeText } from '../ai/sanitize';
import { bumpRuleHits, listRules } from '../db/rules';
import { findDuplicateReimbursePayout, insertReimbursePayout } from '../db/reimbursements';
import { getSettings } from '../db/settings';
import { getTransactionByDedupKey, insertTransaction, type NewTransaction } from '../db/transactions';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { TX_SOURCES } from '../services/ledger';
import { HttpError, formatYuan, readJsonObject } from '../utils/http';
import { nowIso } from '../utils/time';

export const ingestRoutes = new Hono<AppEnv>();

const MAX_TEXT = 6000;
const REIMBURSE_PAYOUT_RE = /报销到账|报销收款|收到报销|报销款|报销入账|报销已打|公司报销|报销/;
const NON_REIMB_SUBCATS = new Set(['AA 收款', '闲置二手']);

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

ingestRoutes.post('/', requireAuth, async (c) => {
  const body = await readJsonObject(c);
  if (typeof body.text !== 'string' || !body.text.trim()) throw new HttpError(400, 'text 必填', 'INVALID_TEXT');
  const source: TransactionSource = TX_SOURCES.includes(body.source as TransactionSource)
    ? (body.source as TransactionSource)
    : 'shortcut_ocr';
  const dryRun = body.dryRun === true;
  const capturedAt = normalizeOccurredAt(typeof body.capturedAt === 'string' ? body.capturedAt : undefined, nowIso());
  const text = sanitizeText(body.text.slice(0, MAX_TEXT));

  const [settings, rules] = await Promise.all([getSettings(c.env.DB), listRules(c.env.DB)]);
  const ctx: ParseContext = {
    text,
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
  for (const it of outcome.items) {
    // 报销到账自动归入独立报销池（reimburse_payouts），不混入月/年收入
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
        rawSummary: text.slice(0, 300),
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
      rawSummary: text.slice(0, 300),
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
    } catch (e) {
      results.push({ status: 'error', provider: outcome.provider, message: '入库失败' });
    }
  }
  if (ruleHits.length) await bumpRuleHits(c.env.DB, ruleHits);

  if (!results.length) {
    results.push({ status: 'skipped', provider: outcome.provider, message: '未识别到账单金额' });
  }
  const res: IngestResponse = {
    ok: results.some((r) => r.status !== 'error' && r.status !== 'skipped'),
    results,
    summary: buildSummary(results, dryRun, settings.customCategories, outcome.message),
    aiRemaining: outcome.aiRemaining,
  };
  return c.json(res);
});

const TYPE_LABEL: Record<string, string> = { expense: '', income: '收入', transfer: '转账', refund: '退款' };

function describe(t: TransactionDTO, custom: Parameters<typeof categoryName>[1]): string {
  if (t.type === 'income' && t.category === 'reimburse' && t.subcategory === '独立报销池') {
    return `报销池到账 ${t.merchant} ¥${formatYuan(t.amountCents)}（不计入月收入）`;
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
    parts.push(err ? `记账失败：${err.message ?? '未知错误'}` : '没有识别到账单金额，请手动记一笔');
  }
  if (degradeMsg && created.length) parts.push(degradeMsg);
  return parts.join('。') + '。';
}
