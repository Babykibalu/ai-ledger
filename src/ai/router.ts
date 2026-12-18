/**
 * AI 调度器：按 settings.aiProvider / env.AI_PROVIDER 选择提供方，
 * auto 顺序 gemini → openai → fallback；额度超限或 API 失败平滑降级 fallback 并标记待审核。
 */
import type { AIProviderId, AppSettings } from '../../shared/types';
import { DEFAULT_GEMINI_MODEL, DEFAULT_OPENAI_BASE_URL, DEFAULT_OPENAI_MODEL, type Env } from '../env';
import { consumeAiQuota, getAiUsage } from '../middleware/rateLimit';
import { findMatchingRule } from './classify';
import { REVIEW_CONFIDENCE_THRESHOLD, type AIProvider, type ChatContext, type ParseContext, type ParsedTransaction } from './interface';
import { FallbackProvider } from './providers/fallback';
import { GeminiProvider } from './providers/gemini';
import { OpenAIProvider } from './providers/openai';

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
}

export function createProvider(id: 'gemini' | 'openai', env: Env): AIProvider | null {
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
export function candidateProviders(pref: AIProviderId, env: Env): AIProvider[] {
  const order: Array<'gemini' | 'openai'> =
    pref === 'fallback' ? [] : pref === 'openai' ? ['openai', 'gemini'] : ['gemini', 'openai'];
  return order.map((id) => createProvider(id, env)).filter((p): p is AIProvider => p !== null);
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

export async function routeParse(env: Env, settings: AppSettings, ctx: ParseContext): Promise<ParseOutcome> {
  const candidates = candidateProviders(resolvePreference(settings, env), env);
  if (!candidates.length) {
    const items = await fallback.parseTransactions(ctx);
    return { items: finalizeItems(items, ctx, false), provider: 'fallback', degraded: false, aiRemaining: (await getAiUsage(env)).remaining };
  }
  const quota = await consumeAiQuota(env);
  if (!quota.allowed) {
    const items = await fallback.parseTransactions(ctx);
    return {
      items: finalizeItems(items, ctx, true),
      provider: 'fallback',
      degraded: true,
      message: '今日 AI 额度已用完，已使用本地规则解析',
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
    message: 'AI 服务暂不可用，已使用本地规则解析',
    aiRemaining: quota.remaining,
  };
}

export async function routeChat(env: Env, settings: AppSettings, ctx: ChatContext): Promise<ChatOutcome> {
  const candidates = candidateProviders(resolvePreference(settings, env), env);
  if (!candidates.length) {
    return { reply: await fallback.chatAssistant(ctx), provider: 'fallback', degraded: false, aiRemaining: (await getAiUsage(env)).remaining };
  }
  const quota = await consumeAiQuota(env);
  if (!quota.allowed) {
    const reply = `（今日 AI 额度已用完）\n${await fallback.chatAssistant(ctx)}`;
    return { reply, provider: 'fallback', degraded: true, aiRemaining: 0 };
  }
  for (const p of candidates) {
    try {
      const reply = await p.chatAssistant(ctx);
      if (reply) return { reply, provider: p.id, degraded: false, aiRemaining: quota.remaining };
    } catch (e) {
      console.warn(`[ai] chat ${p.id} failed:`, e instanceof Error ? e.message : e);
    }
  }
  return { reply: await fallback.chatAssistant(ctx), provider: 'fallback', degraded: true, aiRemaining: quota.remaining };
}
