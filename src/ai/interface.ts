/**
 * 可插拔 AI 引擎统一接口。新增提供方只需实现 AIProvider 并在 router.ts 注册。
 */
import type {
  AIProviderId,
  CustomCategory,
  MerchantRuleDTO,
  StatsResponse,
  TransactionDTO,
  TransactionSource,
  TransactionType,
} from '../../shared/types';

/** 解析结果规范类型（已经过 normalize，金额为分，时间为 +08:00） */
export interface ParsedTransaction {
  amountCents: number;
  type: TransactionType;
  category: string;
  subcategory: string;
  merchant: string;
  payment: string;
  occurredAt: string;
  remark: string;
  /** 0~1 */
  confidence: number;
  isAA: boolean;
  isReimbursable: boolean;
}

export interface ParseContext {
  /** 已脱敏文本 */
  text: string;
  source: TransactionSource;
  /** 触发时间（+08:00），无法识别交易时间时使用 */
  capturedAt: string;
  timezone: string;
  hint?: string;
  rules: MerchantRuleDTO[];
  customCategories: CustomCategory[];
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatContext {
  message: string;
  month: string;
  history: ChatMessage[];
  stats: StatsResponse;
  recent: TransactionDTO[];
  customCategories: CustomCategory[];
}

export interface AIProvider {
  readonly id: AIProviderId;
  parseTransactions(ctx: ParseContext): Promise<ParsedTransaction[]>;
  chatAssistant(ctx: ChatContext): Promise<string>;
}

/** 低于该置信度自动标记待审核 */
export const REVIEW_CONFIDENCE_THRESHOLD = 0.75;
