/**
 * 可插拔 AI 引擎统一接口。新增提供方只需实现 AIProvider 并在 router.ts 注册。
 */
import type {
  AIProviderId,
  AssistantLink,
  CustomCategory,
  DebtDirection,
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
  /** 识别到明确个人借还意图时填写 */
  debtDirection?: DebtDirection;
  debtPerson?: string;
}

export interface ParseContext {
  /** 已脱敏文本（多模态识图时可为空） */
  text: string;
  /** 可选：压缩后的账单截图纯 base64 内容 */
  imageBase64?: string;
  /** 可选：图片 MIME，如 image/jpeg、image/png、image/webp */
  imageMimeType?: string;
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

export type AssistantLinkItem = AssistantLink;

export interface AssistantChatCallbacks {
  onTool?: (label: string) => void;
  onChunk?: (text: string) => void;
}

export interface ChatContext {
  message: string;
  month: string;
  history: ChatMessage[];
  stats: StatsResponse;
  recent: TransactionDTO[];
  customCategories: CustomCategory[];
  /** 可选：传入 D1 以启用 Function Calling 真查账工具 */
  db?: D1Database;
  /** 可选：SSE 流式事件回调 */
  callbacks?: AssistantChatCallbacks;
}

export interface ChatResult {
  reply: string;
  links: AssistantLinkItem[];
}

export interface AIProvider {
  readonly id: AIProviderId;
  parseTransactions(ctx: ParseContext): Promise<ParsedTransaction[]>;
  chatAssistant(ctx: ChatContext): Promise<string>;
  chatAssistantRich?(ctx: ChatContext): Promise<ChatResult>;
}

/** 低于该置信度自动标记待审核 */
export const REVIEW_CONFIDENCE_THRESHOLD = 0.75;
