/**
 * 微信 / 支付宝 CSV 账单智能导入服务：
 * - parseBillImportRows：私有商户规则 → 本地关键词/平台类目 → 唯一未知商户批量 AI 分类；
 *   同时执行精确 dedup_key + ±3 分钟同金额同类型模糊去重 + 批内去重。
 * - commitBillImportRows：严格校验后使用 db.batch 分块 INSERT OR IGNORE 幂等入库（source='csv_import'）。
 */
import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  TRANSFER_CATEGORIES,
  getDefaultCategoryForType,
  resolveCategory,
} from '../../shared/categories';
import type {
  AIProviderId,
  BillImportCommitResponse,
  BillImportParseResponse,
  BillImportPlatform,
  BillImportPreviewRow,
  BillImportRawRow,
  CustomCategory,
  TransactionType,
} from '../../shared/types';
import { findMatchingRule, guessCategory } from '../ai/classify';
import { MAX_AMOUNT_CENTS } from '../ai/normalize';
import { routeClassifyBatch, type BatchClassifyInput } from '../ai/router';
import { cleanMerchantName, computeDedupKey, normalizeMerchantKey, parseDateTime } from '../ai/sanitize';
import { listRules } from '../db/rules';
import { getSettings } from '../db/settings';
import type { Env } from '../env';
import { getAiUsage } from '../middleware/rateLimit';
import { HttpError } from '../utils/http';
import { nowIso, toShanghaiIso } from '../utils/time';
import { TX_TYPES, mentionsReimbursable } from './ledger';

export const MAX_IMPORT_ROWS = 300;
export const FUZZY_DEDUP_WINDOW_MS = 3 * 60 * 1000;
const COMMIT_BATCH_CHUNK_SIZE = 100;
const PLATFORMS: readonly BillImportPlatform[] = ['wechat', 'alipay'];

const EXPENSE_IDS = new Set(EXPENSE_CATEGORIES.map((c) => c.id));
const INCOME_IDS = new Set(INCOME_CATEGORIES.map((c) => c.id));
const TRANSFER_IDS = new Set(TRANSFER_CATEGORIES.map((c) => c.id));

/** 微信 / 支付宝导出常见原始分类映射 */
const RAW_CATEGORY_MAP: Array<[RegExp, string, string]> = [
  [/餐饮|美食|外卖|茶饮|咖啡/, 'food', ''],
  [/交通|出行|打车|地铁|公交|火车|机票|停车|加油/, 'transport', ''],
  [/服饰|装扮|美容美发|衣物|鞋包/, 'clothing', ''],
  [/日用|百货|购物|数码|电器|家居|家电|护肤|美妆/, 'shopping', ''],
  [/宠物|母婴|亲子|教育|培训/, 'pet', ''],
  [/通讯|充值|缴费|话费|宽带|会员|订阅/, 'sub', ''],
  [/住房|房租|物业|水电|燃气|居家/, 'housing', ''],
  [/文教娱乐|休闲|娱乐|运动|健身|旅游|酒店|电影/, 'entertainment', ''],
  [/医疗|健康|看病|药品/, 'medical', ''],
  [/人情|红包|亲友|礼物|捐赠/, 'social', ''],
  [/工资|薪金|奖金/, 'salary', '基本工资'],
  [/理财|收益|利息|分红/, 'invest_income', '利息'],
  [/信用卡还款|还款/, 'credit_repay', '其他还款'],
  [/余额宝|零钱通|基金|理财存取/, 'wealth_transfer', '余额宝'],
  [/提现|转卡|银行卡互转/, 'bank_transfer', '储蓄卡互转'],
];

export interface ExistingTxFingerprint {
  amountCents: number;
  type: TransactionType;
  occurredAtMs: number;
  dedupKey: string | null;
}

export interface NormalizedImportRow extends BillImportRawRow {
  rowIndex: number;
  occurredAtMs: number;
  dedupKey: string;
}

function invalid(msg: string): never {
  throw new HttpError(400, msg, 'INVALID_IMPORT');
}

function categoryMatchesType(categoryId: string, type: TransactionType, custom: readonly CustomCategory[]): boolean {
  if (type === 'income') return INCOME_IDS.has(categoryId);
  if (type === 'transfer') return TRANSFER_IDS.has(categoryId);
  return EXPENSE_IDS.has(categoryId) || custom.some((c) => c.id === categoryId);
}

function mapRawCategory(rawCategory: string | undefined, type: TransactionType, custom: readonly CustomCategory[]): {
  category: string;
  subcategory: string;
} | null {
  if (!rawCategory || !rawCategory.trim()) return null;
  const trimmed = rawCategory.trim();
  const direct = resolveCategory(trimmed, custom);
  if (direct.id !== 'other' && categoryMatchesType(direct.id, type, custom)) {
    return { category: direct.id, subcategory: '' };
  }
  for (const [re, cat, sub] of RAW_CATEGORY_MAP) {
    if (re.test(trimmed) && categoryMatchesType(cat, type, custom)) {
      return { category: cat, subcategory: sub };
    }
  }
  return null;
}

function normalizeRawRow(raw: unknown, rowIndex: number, fallbackNow: string): BillImportRawRow {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(`第 ${rowIndex + 1} 行数据必须是对象`);
  const o = raw as Record<string, unknown>;
  if (!PLATFORMS.includes(o.platform as BillImportPlatform)) {
    invalid(`第 ${rowIndex + 1} 行 platform 只能是 wechat 或 alipay`);
  }
  const platform = o.platform as BillImportPlatform;
  if (!TX_TYPES.includes(o.type as TransactionType)) {
    invalid(`第 ${rowIndex + 1} 行 type 非法`);
  }
  const type = o.type as TransactionType;
  if (
    typeof o.amountCents !== 'number' ||
    !Number.isInteger(o.amountCents) ||
    o.amountCents <= 0 ||
    o.amountCents > MAX_AMOUNT_CENTS
  ) {
    invalid(`第 ${rowIndex + 1} 行 amountCents 必须是正整数（分）`);
  }
  if (typeof o.occurredAt !== 'string' || !o.occurredAt.trim()) {
    invalid(`第 ${rowIndex + 1} 行缺少 occurredAt`);
  }
  const occurredAt = parseDateTime(o.occurredAt, fallbackNow);
  if (!occurredAt) invalid(`第 ${rowIndex + 1} 行 occurredAt 时间格式非法`);
  if (typeof o.merchant !== 'string' || !o.merchant.trim()) {
    invalid(`第 ${rowIndex + 1} 行缺少 merchant`);
  }
  const merchant = cleanMerchantName(o.merchant);
  const defaultPayment = platform === 'wechat' ? '微信支付' : '支付宝';
  const payment =
    typeof o.payment === 'string' && o.payment.trim() ? o.payment.trim().slice(0, 30) : defaultPayment;
  const remark = typeof o.remark === 'string' ? o.remark.trim().slice(0, 200) : undefined;
  const rawCategory = typeof o.rawCategory === 'string' ? o.rawCategory.trim().slice(0, 40) : undefined;

  return {
    occurredAt,
    type,
    amountCents: o.amountCents,
    merchant,
    payment,
    ...(remark ? { remark } : {}),
    ...(rawCategory ? { rawCategory } : {}),
    platform,
  };
}

/**
 * 纯函数去重检测：
 * 1) 账本精确 dedup_key；
 * 2) 账本 ±3 分钟内同金额同类型模糊匹配；
 * 3) 本次导入批内重复（精确 dedup_key 重复）。
 */
export function detectImportDuplicate(
  row: Pick<NormalizedImportRow, 'amountCents' | 'type' | 'occurredAtMs' | 'dedupKey'>,
  existingDedupKeys: ReadonlySet<string>,
  existingFingerprints: readonly ExistingTxFingerprint[],
  seenBatchDedupKeys: Set<string>,
): { isDuplicate: boolean; duplicateReason?: string } {
  if (existingDedupKeys.has(row.dedupKey)) {
    return { isDuplicate: true, duplicateReason: '账本已有相同流水' };
  }
  for (const ex of existingFingerprints) {
    if (
      ex.amountCents === row.amountCents &&
      ex.type === row.type &&
      Math.abs(ex.occurredAtMs - row.occurredAtMs) <= FUZZY_DEDUP_WINDOW_MS
    ) {
      return { isDuplicate: true, duplicateReason: '账本 3 分钟内有同额同类型记录' };
    }
  }
  if (seenBatchDedupKeys.has(row.dedupKey)) {
    return { isDuplicate: true, duplicateReason: '导入文件内重复' };
  }
  seenBatchDedupKeys.add(row.dedupKey);
  return { isDuplicate: false };
}

/** POST /api/import/parse 核心实现 */
export async function parseBillImportRows(env: Env, rawRows: unknown): Promise<BillImportParseResponse> {
  if (!Array.isArray(rawRows)) invalid('rows 必须是数组');
  if (rawRows.length > MAX_IMPORT_ROWS) invalid(`单次最多解析 ${MAX_IMPORT_ROWS} 条账单`);
  if (rawRows.length === 0) {
    const usage = await getAiUsage(env);
    return {
      items: [],
      provider: 'fallback',
      aiRemaining: usage.remaining,
      stats: { total: 0, duplicateCount: 0, ruleMatchedCount: 0, aiClassifiedCount: 0 },
    };
  }

  const fallbackNow = nowIso();
  const normalized: NormalizedImportRow[] = [];
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < rawRows.length; i++) {
    const base = normalizeRawRow(rawRows[i], i, fallbackNow);
    const occurredAtMs = Date.parse(base.occurredAt);
    if (occurredAtMs < minMs) minMs = occurredAtMs;
    if (occurredAtMs > maxMs) maxMs = occurredAtMs;
    const dedupKey = await computeDedupKey(base.amountCents, base.merchant, base.occurredAt);
    normalized.push({ ...base, rowIndex: i, occurredAtMs, dedupKey });
  }

  const rangeStart = toShanghaiIso(new Date(minMs - FUZZY_DEDUP_WINDOW_MS));
  const rangeEnd = toShanghaiIso(new Date(maxMs + FUZZY_DEDUP_WINDOW_MS));

  const [settings, rules, existingRes] = await Promise.all([
    getSettings(env.DB),
    listRules(env.DB),
    env.DB
      .prepare(
        `SELECT amount_cents, type, occurred_at, dedup_key
         FROM transactions
         WHERE occurred_at >= ?1 AND occurred_at <= ?2`,
      )
      .bind(rangeStart, rangeEnd)
      .all<{ amount_cents: number; type: TransactionType; occurred_at: string; dedup_key: string | null }>(),
  ]);

  const existingDedupKeys = new Set<string>();
  const existingFingerprints: ExistingTxFingerprint[] = [];
  for (const r of existingRes.results) {
    if (r.dedup_key) existingDedupKeys.add(r.dedup_key);
    const ms = Date.parse(r.occurred_at);
    if (Number.isFinite(ms)) {
      existingFingerprints.push({
        amountCents: Number(r.amount_cents),
        type: r.type,
        occurredAtMs: ms,
        dedupKey: r.dedup_key,
      });
    }
  }

  const custom = settings.customCategories;
  const seenBatchDedupKeys = new Set<string>();

  type DraftRow = {
    row: NormalizedImportRow;
    category: string;
    subcategory: string;
    ruleMatched: boolean;
    needsAi: boolean;
    isDuplicate: boolean;
    duplicateReason?: string;
  };

  const drafts: DraftRow[] = [];
  const unknownMap = new Map<string, BatchClassifyInput>();
  let ruleMatchedCount = 0;
  let duplicateCount = 0;

  for (const row of normalized) {
    const dup = detectImportDuplicate(row, existingDedupKeys, existingFingerprints, seenBatchDedupKeys);
    if (dup.isDuplicate) duplicateCount += 1;

    // 1. 私有商户规则优先
    const rule = findMatchingRule(row.merchant, rules);
    if (rule && categoryMatchesType(rule.category, row.type, custom)) {
      ruleMatchedCount += 1;
      drafts.push({
        row,
        category: rule.category,
        subcategory: rule.subcategory,
        ruleMatched: true,
        needsAi: false,
        isDuplicate: dup.isDuplicate,
        duplicateReason: dup.duplicateReason,
      });
      continue;
    }

    // 2. 本地关键词分类器
    const fullText = [row.merchant, row.rawCategory ?? '', row.remark ?? ''].filter(Boolean).join(' ');
    const guess = guessCategory(row.merchant, fullText, row.occurredAt, []);
    if (guess.category !== 'other' && categoryMatchesType(guess.category, row.type, custom)) {
      drafts.push({
        row,
        category: guess.category,
        subcategory: guess.subcategory,
        ruleMatched: false,
        needsAi: false,
        isDuplicate: dup.isDuplicate,
        duplicateReason: dup.duplicateReason,
      });
      continue;
    }

    // 3. 平台原始分类直映
    const byRawCat = mapRawCategory(row.rawCategory, row.type, custom);
    if (byRawCat) {
      drafts.push({
        row,
        category: byRawCat.category,
        subcategory: byRawCat.subcategory,
        ruleMatched: false,
        needsAi: false,
        isDuplicate: dup.isDuplicate,
        duplicateReason: dup.duplicateReason,
      });
      continue;
    }

    // 4. 待批量 AI 分类（按 归一化商户 去重）
    const merchantKey = normalizeMerchantKey(row.merchant) || row.merchant;
    if (!unknownMap.has(merchantKey)) {
      unknownMap.set(merchantKey, {
        merchant: row.merchant,
        remark: row.remark,
        rawCategory: row.rawCategory,
        type: row.type,
        amountCents: row.amountCents,
      });
    }
    drafts.push({
      row,
      category: row.type === 'expense' || row.type === 'refund' ? 'other' : getDefaultCategoryForType(row.type),
      subcategory: row.type === 'expense' || row.type === 'refund' ? '未分类' : '',
      ruleMatched: false,
      needsAi: true,
      isDuplicate: dup.isDuplicate,
      duplicateReason: dup.duplicateReason,
    });
  }

  let provider: AIProviderId = 'fallback';
  let aiRemaining: number;
  let aiClassifiedCount = 0;

  if (unknownMap.size > 0) {
    const batchOut = await routeClassifyBatch(env, settings, [...unknownMap.values()], custom);
    provider = batchOut.provider;
    aiRemaining = batchOut.aiRemaining;
    for (const d of drafts) {
      if (!d.needsAi) continue;
      const hit =
        batchOut.results.get(d.row.merchant) ??
        batchOut.results.get(normalizeMerchantKey(d.row.merchant));
      if (hit && hit.category) {
        const resolved = resolveCategory(hit.category, custom);
        if (categoryMatchesType(resolved.id, d.row.type, custom)) {
          d.category = resolved.id;
          d.subcategory = (hit.subcategory ?? '').trim().slice(0, 30);
          if (provider !== 'fallback') aiClassifiedCount += 1;
        }
      }
    }
  } else {
    aiRemaining = (await getAiUsage(env)).remaining;
  }

  const items: BillImportPreviewRow[] = drafts.map((d) => ({
    occurredAt: d.row.occurredAt,
    type: d.row.type,
    amountCents: d.row.amountCents,
    merchant: d.row.merchant,
    payment: d.row.payment,
    ...(d.row.remark ? { remark: d.row.remark } : {}),
    ...(d.row.rawCategory ? { rawCategory: d.row.rawCategory } : {}),
    platform: d.row.platform,
    rowIndex: d.row.rowIndex,
    category: d.category,
    subcategory: d.subcategory,
    isDuplicate: d.isDuplicate,
    ...(d.duplicateReason ? { duplicateReason: d.duplicateReason } : {}),
    ...(d.ruleMatched ? { ruleMatched: true } : {}),
    dedupKey: d.row.dedupKey,
  }));

  return {
    items,
    provider,
    aiRemaining,
    stats: {
      total: items.length,
      duplicateCount,
      ruleMatchedCount,
      aiClassifiedCount,
    },
  };
}

/** POST /api/import/commit 核心实现：分块 INSERT OR IGNORE 幂等入库 */
export async function commitBillImportRows(db: D1Database, rawItems: unknown): Promise<BillImportCommitResponse> {
  if (!Array.isArray(rawItems)) invalid('items 必须是数组');
  if (rawItems.length > MAX_IMPORT_ROWS) invalid(`单次最多导入 ${MAX_IMPORT_ROWS} 条账单`);
  if (rawItems.length === 0) return { ok: true, imported: 0, skipped: 0 };

  const settings = await getSettings(db);
  const now = nowIso();
  const stmts: D1PreparedStatement[] = [];

  for (let i = 0; i < rawItems.length; i++) {
    const base = normalizeRawRow(rawItems[i], i, now);
    const o = rawItems[i] as Record<string, unknown>;
    const rawCat = typeof o.category === 'string' && o.category.trim() ? o.category.trim() : getDefaultCategoryForType(base.type);
    const resolvedCat = resolveCategory(rawCat, settings.customCategories);
    const category = categoryMatchesType(resolvedCat.id, base.type, settings.customCategories)
      ? resolvedCat.id
      : base.type === 'expense' || base.type === 'refund'
        ? 'other'
        : getDefaultCategoryForType(base.type);
    const subcategory = typeof o.subcategory === 'string' ? o.subcategory.trim().slice(0, 30) : '';
    const dedupKey =
      typeof o.dedupKey === 'string' && o.dedupKey.trim()
        ? o.dedupKey.trim().slice(0, 80)
        : await computeDedupKey(base.amountCents, base.merchant, base.occurredAt);
    const remark = base.remark ?? '';
    const isReimbursable = base.type === 'expense' && mentionsReimbursable(`${base.merchant} ${remark}`);
    const rawSummary = `[${base.platform}] ${base.merchant}${base.rawCategory ? ` (${base.rawCategory})` : ''}`.slice(0, 300);

    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO transactions (
             id, amount_cents, currency, type, category, subcategory, merchant, payment, occurred_at,
             remark, source, confidence, needs_review, is_aa, aa_settled, is_reimbursable, reimburse_settled,
             dedup_key, raw_summary, created_at, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'csv_import', 1.0, 0, 0, 0, ?11, 0, ?12, ?13, ?14, ?14)`,
        )
        .bind(
          crypto.randomUUID(),
          base.amountCents,
          settings.currency,
          base.type,
          category,
          subcategory,
          base.merchant,
          base.payment,
          base.occurredAt,
          remark,
          isReimbursable ? 1 : 0,
          dedupKey,
          rawSummary,
          now,
        ),
    );
  }

  let imported = 0;
  let skipped = 0;
  for (let i = 0; i < stmts.length; i += COMMIT_BATCH_CHUNK_SIZE) {
    const chunk = stmts.slice(i, i + COMMIT_BATCH_CHUNK_SIZE);
    const results = await db.batch(chunk);
    for (const r of results) {
      if ((r.meta?.changes ?? 0) > 0) imported += 1;
      else skipped += 1;
    }
  }

  return { ok: true, imported, skipped };
}
