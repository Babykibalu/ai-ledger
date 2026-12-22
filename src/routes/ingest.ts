import { Hono } from 'hono';
import type { IngestItemResult, IngestResponse, TransactionDTO, TransactionSource } from '../../shared/types';
import type { ParseContext } from '../ai/interface';
import { categoryName } from '../ai/prompts';
import { routeParse } from '../ai/router';
import { computeDedupKey, normalizeOccurredAt, sanitizeText } from '../ai/sanitize';
import { bumpRuleHits, listRules } from '../db/rules';
import { getSettings } from '../db/settings';
import { getTransactionByDedupKey, insertTransaction, type NewTransaction } from '../db/transactions';
import type { AppEnv } from '../env';
import { requireAuth } from '../middleware/auth';
import { TX_SOURCES } from '../services/ledger';
import { HttpError, formatYuan, readJsonObject } from '../utils/http';
import { nowIso } from '../utils/time';

export const ingestRoutes = new Hono<AppEnv>();

const MAX_TEXT = 6000;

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
