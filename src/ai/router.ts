/**
 * AI 调度器：按 settings.aiProvider / env.AI_PROVIDER 选择提供方，
 * auto 顺序 gemini → openai → fallback；
 * - 纯文本高置信命中私有 merchant_rules 或规范 Apple Pay 单笔本地短路直出（不扣每日 AI 额度）
 * - 额度超限或 API 失败平滑降级 fallback 并标记待审核
 * - 提供 routeClassifyBatch 供 CSV 账单导入批量分类（每批 25 个唯一商户）
 */
import type { CategoryDef } from '../../shared/categories';
import type { AIProviderId, AppSettings, TransactionType } from '../../shared/types';
import { DEFAULT_GEMINI_MODEL, DEFAULT_OPENAI_BASE_URL, DEFAULT_OPENAI_MODEL, type Env } from '../env';
import { consumeAiQuota, getAiUsage } from '../middleware/rateLimit';
import { nowIso } from '../utils/time';
import { findMatchingRule, guessCategory } from './classify';
import {
  REVIEW_CONFIDENCE_THRESHOLD,
  type AIProvider,
  type AssistantLinkItem,
  type ChatContext,
  type ParseContext,
  type ParsedTransaction,
} from './interface';
import { FallbackProvider } from './providers/fallback';
import { GeminiProvider, type BatchClassifyPayloadItem } from './providers/gemini';
import { OpenAIProvider } from './providers/openai';
import { normalizeMerchantKey } from './sanitize';

const PROVIDER_IDS: readonly AIProviderId[] = ['auto', 'gemini', 'openai', 'fallback'];

export interface RoutedItem extends ParsedTransaction {
  needsReview: boolean;
  ruleId?: number;
}

export interface ParseOutcome {
  items: RoutedItem[];
  provider: AIProviderId;
  /** 本应使用 AI 但被降级（超限/失败） */
  degraded: boolean;
  message?: string;
  aiRemaining: number;
}

export interface ChatOutcome {
  reply: string;
  provider: AIProviderId;
  degraded: boolean;
  aiRemaining: number;
  links: AssistantLinkItem[];
}

export interface BatchClassifyInput {
  merchant: string;
  remark?: string;
  rawCategory?: string;
  type: TransactionType;
  amountCents: number;
}

export function createProvider(id: 'gemini' | 'openai', env: Env): GeminiProvider | OpenAIProvider | null {
  if (id === 'gemini' && env.GEMINI_API_KEY) {
    return new GeminiProvider({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL });
  }
  if (id === 'openai' && env.OPENAI_API_KEY) {
    return new OpenAIProvider({
      apiKey: env.OPENAI_API_KEY,
      model: env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
      baseUrl: env.OPENAI_BASE_URL || DEFAULT_OPENAI_BASE_URL,
    });
  }
  return null;
}

/** 用户设置优先（非 auto 时），否则取部署变量 */
export function resolvePreference(settings: Pick<AppSettings, 'aiProvider'>, env: Pick<Env, 'AI_PROVIDER'>): AIProviderId {
  if (settings.aiProvider && settings.aiProvider !== 'auto') return settings.aiProvider;
  const e = (env.AI_PROVIDER ?? 'auto').toLowerCase() as AIProviderId;
  return PROVIDER_IDS.includes(e) ? e : 'auto';
}

/** 返回按优先级排列、且已配置 Key 的远程提供方 */
export function candidateProviders(pref: AIProviderId, env: Env): Array<GeminiProvider | OpenAIProvider> {
  const order: Array<'gemini' | 'openai'> =
    pref === 'fallback' ? [] : pref === 'openai' ? ['openai', 'gemini'] : ['gemini', 'openai'];
  return order.map((id) => createProvider(id, env)).filter((p): p is GeminiProvider | OpenAIProvider => p !== null);
}

/** 用户规则是最高优先级的私有记忆：命中即覆盖 AI 分类 */
export function finalizeItems(items: ParsedTransaction[], ctx: ParseContext, degraded: boolean): RoutedItem[] {
  return items.map((it) => {
    const rule = findMatchingRule(it.merchant, ctx.rules);
    const out: RoutedItem = { ...it, needsReview: false };
    if (rule && it.type !== 'transfer') {
      out.category = rule.category;
      out.subcategory = rule.subcategory;
      out.confidence = Math.max(out.confidence, 0.95);
      out.ruleId = rule.id;
    }
    out.needsReview = degraded || out.confidence < REVIEW_CONFIDENCE_THRESHOLD;
    return out;
  });
}

const fallback = new FallbackProvider();

/**
 * 纯文本本地短路：对规范 Apple Pay 单笔、明确单笔借还或高置信命中私有 merchant_rules 的输入，
 * 直接本地出结果而不消耗每日 50 次远程 AI 额度。
 */
export async function tryLocalShortCircuit(ctx: ParseContext): Promise<RoutedItem[] | null> {
  if (ctx.imageBase64 || !ctx.text.trim()) return null;
  if (ctx.hint?.includes('force_ai')) return null;

  const items = await fallback.parseTransactions(ctx);
  if (items.length !== 1) return null;
  const item = items[0]!;
  if (item.amountCents <= 0 || !item.merchant || item.merchant === '未知商户') return null;

  // 1) 明确单句个人借还（无多段逗号拆单）
  if (item.debtDirection && item.debtPerson && item.confidence >= 0.9 && !/[，,；;。]/.test(ctx.text.trim())) {
    return finalizeItems(items, ctx, false);
  }

  // 2) 规范 Apple Pay 钱包交易自动化单笔
  if (ctx.source === 'shortcut_applepay' && item.confidence >= 0.8) {
    return finalizeItems(items, ctx, false);
  }

  // 3) 高置信命中用户私有 merchant_rules（避免误吞多笔语音拆单）
  const rule = findMatchingRule(item.merchant, ctx.rules);
  if (rule && item.confidence >= 0.8) {
    const multiAmtCount = (ctx.text.match(/\d+(?:\.\d{1,2})?\s*(?:块钱|块|元)/g) ?? []).length;
    if (ctx.source !== 'shortcut_voice' || multiAmtCount <= 1) {
      return finalizeItems(items, ctx, false);
    }
  }

  return null;
}

export async function routeParse(env: Env, settings: AppSettings, ctx: ParseContext): Promise<ParseOutcome> {
  const shortCircuited = await tryLocalShortCircuit(ctx);
  if (shortCircuited) {
    return {
      items: shortCircuited,
      provider: 'fallback',
      degraded: false,
      aiRemaining: (await getAiUsage(env)).remaining,
    };
  }

  const candidates = candidateProviders(resolvePreference(settings, env), env);
  if (!candidates.length) {
    const items = await fallback.parseTransactions(ctx);
    return {
      items: finalizeItems(items, ctx, false),
      provider: 'fallback',
      degraded: false,
      ...(ctx.imageBase64 && !items.length ? { message: '未配置 AI 密钥，无法直接识图，请配置 Gemini 或 OpenAI 密钥' } : {}),
      aiRemaining: (await getAiUsage(env)).remaining,
    };
  }
  const quota = await consumeAiQuota(env);
  if (!quota.allowed) {
    const items = await fallback.parseTransactions(ctx);
    return {
      items: finalizeItems(items, ctx, true),
      provider: 'fallback',
      degraded: true,
      message: ctx.imageBase64 && !items.length ? '今日 AI 额度已用完，无法识图' : '今日 AI 额度已用完，已使用本地规则解析',
      aiRemaining: 0,
    };
  }
  const errors: string[] = [];
  for (const p of candidates) {
    try {
      const items = await p.parseTransactions(ctx);
      return { items: finalizeItems(items, ctx, false), provider: p.id, degraded: false, aiRemaining: quota.remaining };
    } catch (e) {
      errors.push(`${p.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  console.warn('[ai] all providers failed, fallback:', errors.join(' | '));
  const items = await fallback.parseTransactions(ctx);
  return {
    items: finalizeItems(items, ctx, true),
    provider: 'fallback',
    degraded: true,
    message: ctx.imageBase64 && !items.length ? 'AI 识图服务暂不可用，请稍后重试' : 'AI 服务暂不可用，已使用本地规则解析',
    aiRemaining: quota.remaining,
  };
}

function localClassifyFallback(
  item: BatchClassifyInput,
  now: string,
): { category: string; subcategory: string } {
  const full = `${item.merchant} ${item.rawCategory ?? ''} ${item.remark ?? ''}`;
  const g = guessCategory(item.merchant, full, now, []);
  if (g.category !== 'other') return { category: g.category, subcategory: g.subcategory };
  if (item.type === 'income') return { category: 'other_income', subcategory: '其他' };
  if (item.type === 'transfer') return { category: 'other_transfer', subcategory: '内部划转' };
  return { category: 'other', subcategory: '未分类' };
}

/**
 * CSV 批量导入分类调度器：每批最多 25 个唯一商户合并调一次 LLM，无 Key/超额/失败平稳回退本地规则。
 */
export async function routeClassifyBatch(
  env: Env,
  settings: AppSettings,
  items: BatchClassifyInput[],
  customCategories: readonly CategoryDef[],
): Promise<{
  results: Map<string, { category: string; subcategory: string }>;
  provider: AIProviderId;
  aiRemaining: number;
}> {
  const results = new Map<string, { category: string; subcategory: string }>();
  const now = nowIso();
  if (!items.length) {
    return { results, provider: 'fallback', aiRemaining: (await getAiUsage(env)).remaining };
  }

  // 按归一化商户去重，同时保留原始商户列表供写回 Map
  const uniqueMap = new Map<string, { sample: BatchClassifyInput; rawMerchants: Set<string> }>();
  for (const it of items) {
    const norm = normalizeMerchantKey(it.merchant) || it.merchant.trim();
    if (!norm) continue;
    const entry = uniqueMap.get(norm);
    if (entry) {
      entry.rawMerchants.add(it.merchant);
    } else {
      uniqueMap.set(norm, { sample: it, rawMerchants: new Set([it.merchant]) });
    }
  }

  const uniqueKeys = [...uniqueMap.keys()];
  const candidates = candidateProviders(resolvePreference(settings, env), env);
  let usedProvider: AIProviderId = 'fallback';
  let aiRemaining = (await getAiUsage(env)).remaining;

  const setResult = (normKey: string, val: { category: string; subcategory: string }) => {
    const entry = uniqueMap.get(normKey);
    if (entry) {
      for (const rawM of entry.rawMerchants) results.set(rawM, val);
    }
    if (!results.has(normKey)) results.set(normKey, val);
  };

  const BATCH_SIZE = 25;
  for (let i = 0; i < uniqueKeys.length; i += BATCH_SIZE) {
    const chunkKeys = uniqueKeys.slice(i, i + BATCH_SIZE);
    let classified: Map<string, { category: string; subcategory: string }> | null = null;

    if (candidates.length) {
      const quota = await consumeAiQuota(env);
      aiRemaining = quota.remaining;
      if (quota.allowed) {
        const payload: BatchClassifyPayloadItem[] = chunkKeys.map((k) => {
          const s = uniqueMap.get(k)!.sample;
          return {
            key: k,
            merchant: s.merchant,
            ...(s.remark ? { remark: s.remark.slice(0, 60) } : {}),
            ...(s.rawCategory ? { rawCategory: s.rawCategory.slice(0, 30) } : {}),
            type: s.type,
            amountYuan: Math.round(s.amountCents) / 100,
          };
        });
        for (const p of candidates) {
          try {
            classified = await p.classifyBatch(payload, customCategories);
            usedProvider = p.id;
            break;
          } catch (e) {
            console.warn(`[ai] classifyBatch ${p.id} failed:`, e instanceof Error ? e.message : e);
          }
        }
      }
    }

    for (const k of chunkKeys) {
      const hit = classified?.get(k);
      if (hit) {
        setResult(k, hit);
      } else {
        setResult(k, localClassifyFallback(uniqueMap.get(k)!.sample, now));
      }
    }
  }

  return { results, provider: usedProvider, aiRemaining };
}

export async function routeChat(env: Env, settings: AppSettings, ctx: ChatContext): Promise<ChatOutcome> {
  const candidates = candidateProviders(resolvePreference(settings, env), env);
  if (!candidates.length) {
    const res = await fallback.chatAssistantRich(ctx);
    return {
      reply: res.reply,
      links: res.links,
      provider: 'fallback',
      degraded: false,
      aiRemaining: (await getAiUsage(env)).remaining,
    };
  }
  const quota = await consumeAiQuota(env);
  if (!quota.allowed) {
    const prefix = '（今日 AI 额度已用完）\n';
    ctx.callbacks?.onChunk?.(prefix);
    const res = await fallback.chatAssistantRich(ctx);
    return {
      reply: `${prefix}${res.reply}`,
      links: res.links,
      provider: 'fallback',
      degraded: true,
      aiRemaining: 0,
    };
  }

  for (const p of candidates) {
    let emitted = false;
    const wrappedCtx: ChatContext = ctx.callbacks
      ? {
          ...ctx,
          callbacks: {
            onTool: ctx.callbacks.onTool,
            onChunk: ctx.callbacks.onChunk
              ? (chunk) => {
                  emitted = true;
                  ctx.callbacks!.onChunk!(chunk);
                }
              : undefined,
          },
        }
      : ctx;
    try {
      const res = await p.chatAssistantRich(wrappedCtx);
      if (res.reply) {
        return {
          reply: res.reply,
          links: res.links,
          provider: p.id,
          degraded: false,
          aiRemaining: quota.remaining,
        };
      }
    } catch (e) {
      console.warn(`[ai] chat ${p.id} failed:`, e instanceof Error ? e.message : e);
      if (emitted) break;
    }
  }

  const fb = await fallback.chatAssistantRich(ctx);
  return {
    reply: fb.reply,
    links: fb.links,
    provider: 'fallback',
    degraded: true,
    aiRemaining: quota.remaining,
  };
}
