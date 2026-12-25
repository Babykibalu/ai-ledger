/**
 * 中文记账提示词与结构化输出 Schema。
 */
import { DEFAULT_CATEGORIES } from '../../shared/categories';
import type { CustomCategory, MerchantRuleDTO, StatsResponse, TransactionDTO } from '../../shared/types';
import type { ChatContext, ParseContext } from './interface';

const TYPE_NAMES: Record<string, string> = { expense: '支出', income: '收入', transfer: '转账', refund: '退款' };

function allCategories(custom: CustomCategory[]) {
  return [...DEFAULT_CATEGORIES, ...custom];
}

export function categoryIds(custom: CustomCategory[]): string[] {
  return allCategories(custom).map((c) => c.id);
}

export function categoryName(id: string, custom: CustomCategory[] = []): string {
  return allCategories(custom).find((c) => c.id === id)?.name ?? id;
}

function categoryDictionary(custom: CustomCategory[]): string {
  return allCategories(custom)
    .map((c) => `- ${c.id}（${c.name}）：${c.subcategories.join('、')}`)
    .join('\n');
}

function rulesMemory(rules: MerchantRuleDTO[]): string {
  if (!rules.length) return '（暂无）';
  return rules
    .slice(0, 80)
    .map((r) => `- 商户含「${r.merchantPattern}」→ ${r.category}/${r.subcategory || '-'}`)
    .join('\n');
}

export function buildParseSystemPrompt(ctx: ParseContext): string {
  return `你是一个严谨的中文个人记账解析引擎。用户会给你一段文本：可能是微信/支付宝/银行 App 账单截图的 OCR 结果、Apple Pay 扣款通知，或一句语音转写。你的任务是把其中真实发生的资金流水提取为结构化 JSON。

【金额规则（最重要）】
1. 只取用户「实际支付/实付/实收」的金额，单位：元，输出到 amountYuan（正数）。
2. 忽略「原价、应付、订单金额、商品金额、优惠、立减、满减、折扣、红包抵扣、券、积分、余额」等非实付数字。
3. 金额前的正负号不代表 type，只代表方向，amountYuan 永远为正数。

【类型 type】
- expense：普通消费支出。
- income：收入（工资、收款、收到转账/红包、报销到账等）。
- refund：退款/退货退回的钱。
- transfer：自己账户间的内部转账、信用卡还款/还卡、提现、充值、余额宝转入转出等（不计入消费）。

【AA 分摊】出现 AA、平摊、均摊、分摊、人均、帮人垫付等，isAA=true；amountYuan 仍为用户本次实际付出的金额，remark 中注明分摊信息（如“4人AA”）。

【可报销】出现「可报销、待报销、要报销、出差、公司垫付、开发票报销、走报销」等表示后续可找公司/单位报销的支出时，type 仍为 expense，isReimbursable=true；注意区分「收到报销款/报销到账」属于 income，isReimbursable=false。

【多笔拆单】一句话中包含多笔（如“猫粮120，打车28”），必须拆成多条 transactions，每条一笔，merchant 用简短的商品/商户名（如“猫粮”“打车”）。一张账单截图通常只有一笔。

【分类】category 只能取以下 id 之一，subcategory 尽量取对应列表中的值：
${categoryDictionary(ctx.customCategories)}
无法判断时 category=other，subcategory=未分类，并降低 confidence。

【用户私有记忆（商户 → 分类，优先级最高，命中必须遵守）】
${rulesMemory(ctx.rules)}

【其他字段】
- merchant：商户/收款方简称，去掉“(XX店)”等分店后缀；未知填“未知商户”。
- payment：支付方式，如 微信支付/支付宝/花呗/信用卡/储蓄卡/Apple Pay/零钱；未知填“其他”。
- occurredAt：交易时间，格式 YYYY-MM-DDTHH:mm:ss+08:00；文本中没有时间就填空字符串 ""（系统会用触发时间 ${ctx.capturedAt}）。“昨天/前天”请基于触发时间推算。
- remark：简短备注，可为空字符串。
- confidence：0~1，你对金额与分类整体正确的把握。
- 绝不编造：文本里没有任何交易就返回 {"transactions": []}。
- 只输出 JSON，不要任何解释。`;
}

export function buildParseUserPrompt(ctx: ParseContext): string {
  return [
    `来源：${ctx.source}`,
    `触发时间：${ctx.capturedAt}（时区 ${ctx.timezone}）`,
    ctx.hint ? `提示：${ctx.hint}` : '',
    '文本：',
    '"""',
    ctx.text,
    '"""',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 通用 JSON Schema（OpenAI strict 模式要求：全部字段 required + additionalProperties:false） */
export function buildTransactionJsonSchema(custom: CustomCategory[]): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['transactions'],
    properties: {
      transactions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['amountYuan', 'type', 'category', 'subcategory', 'merchant', 'payment', 'occurredAt', 'remark', 'isAA', 'isReimbursable', 'confidence'],
          properties: {
            amountYuan: { type: 'number', description: '实付金额（元，正数）' },
            type: { type: 'string', enum: ['expense', 'income', 'transfer', 'refund'] },
            category: { type: 'string', enum: categoryIds(custom) },
            subcategory: { type: 'string' },
            merchant: { type: 'string' },
            payment: { type: 'string' },
            occurredAt: { type: 'string', description: 'YYYY-MM-DDTHH:mm:ss+08:00 或空字符串' },
            remark: { type: 'string' },
            isAA: { type: 'boolean' },
            isReimbursable: { type: 'boolean' },
            confidence: { type: 'number' },
          },
        },
      },
    },
  };
}

/** 转换为 Gemini responseSchema（OpenAPI 子集：类型大写，不支持 additionalProperties） */
export function toGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === 'additionalProperties') continue;
    if (k === 'type' && typeof v === 'string') out.type = v.toUpperCase();
    else if (k === 'properties' && v && typeof v === 'object') {
      out.properties = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, toGeminiSchema(pv)]));
    } else if (k === 'items') out.items = toGeminiSchema(v);
    else out[k] = v;
  }
  return out;
}

function yuan(cents: number): string {
  return `¥${(cents / 100).toFixed(2)}`;
}

export function formatReimbursePoolText(stats: StatsResponse): string {
  const pool = stats.reimbursePool;
  if (!pool) {
    return `待报销 ${yuan(stats.reimbursePendingCents)}（${stats.reimbursePendingCount}笔）`;
  }
  const status = pool.balanceCents > 0
    ? `尚待报销 ${yuan(pool.balanceCents)}`
    : pool.balanceCents < 0
      ? `多报盈余 +${yuan(-pool.balanceCents)}（已收回高于已记垫付）`
      : '已结平';
  return `报销池（独立总账）：累计垫付 ${yuan(pool.expenseCents)}（${pool.expenseCount}笔），累计到账 ${yuan(pool.payoutCents)}（${pool.payoutCount}笔），当前${status}`;
}

export function buildChatSystemPrompt(): string {
  return `你是用户的私人记账助理「小账」。根据提供的账本数据，用简洁、友好的中文回答用户关于消费、预算、分类、订阅、省钱建议等问题。
要求：
- 数字必须来自给定数据，不要编造；金额用 ¥ 并保留两位小数。
- 回答控制在 200 字以内，必要时用简短列表。
- 涉及建议时给出 1~3 条具体可执行的建议。`;
}

export function buildChatContextText(stats: StatsResponse, recent: TransactionDTO[], custom: CustomCategory[]): string {
  const lines: string[] = [];
  lines.push(`【${stats.month} 月度汇总】`);
  lines.push(`支出 ${yuan(stats.expenseCents)}，收入 ${yuan(stats.incomeCents)}，结余 ${yuan(stats.balanceCents)}`);
  lines.push(`预算 ${yuan(stats.budgetCents)}，已用 ${(stats.budgetUsedRatio * 100).toFixed(1)}%；上月支出 ${yuan(stats.prevMonthExpenseCents)}`);
  lines.push(`待审核 ${stats.needsReviewCount} 笔；AA 待收 ${yuan(stats.aaPendingCents)}；${formatReimbursePoolText(stats)}`);
  if (stats.debtSummary && (stats.debtSummary.receivableCents > 0 || stats.debtSummary.payableCents > 0)) {
    lines.push(`借还往来：待收回（别人欠我）${yuan(stats.debtSummary.receivableCents)}，待归还（我欠别人）${yuan(stats.debtSummary.payableCents)}（${stats.debtSummary.activePeopleCount}位未结清）`);
  }
  if (stats.payments?.length) {
    lines.push('支付账户支出：' + stats.payments.filter((p) => p.expenseCents > 0).slice(0, 6).map((p) => `${p.payment} ${yuan(p.expenseCents)}(${p.count}笔)`).join('；'));
  }
  if (stats.categories.length) {
    lines.push('分类支出：' + stats.categories.map((c) => `${categoryName(c.category, custom)} ${yuan(c.amountCents)}(${c.count}笔)`).join('；'));
  }
  if (stats.topMerchants.length) {
    lines.push('高频商户：' + stats.topMerchants.map((m) => `${m.merchant} ${yuan(m.amountCents)}(${m.count}笔)`).join('；'));
  }
  if (stats.subscriptions.length) {
    lines.push('周期订阅：' + stats.subscriptions.map((s) => `${s.merchant} ${yuan(s.amountCents)}/${s.periodDays}天，下次 ${s.nextChargeAt.slice(0, 10)}`).join('；'));
  }
  lines.push('');
  lines.push(`【最近 ${recent.length} 笔流水】`);
  for (const t of recent) {
    lines.push(
      `${t.occurredAt.slice(5, 16).replace('T', ' ')} ${TYPE_NAMES[t.type] ?? t.type} ${yuan(t.amountCents)} ${categoryName(t.category, custom)}/${t.subcategory} ${t.merchant}${t.isAA ? ' [AA]' : ''}${t.isReimbursable ? ' [可报销]' : ''}`,
    );
  }
  return lines.join('\n');
}

export function buildChatUserPrompt(ctx: ChatContext): string {
  return `${buildChatContextText(ctx.stats, ctx.recent, ctx.customCategories)}\n\n【用户问题】\n${ctx.message}`;
}
