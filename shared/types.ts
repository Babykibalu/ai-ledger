/**
 * AI Ledger 前后端共享契约（第 1 期冻结）。
 * 零依赖、纯类型；金额一律以「分」(integer cents) 传输。
 * 时间一律为 ISO 8601 字符串（带时区偏移，如 2026-01-02T12:30:00+08:00）。
 */

export type ThemeId = 'apple' | 'fintech' | 'cream';
export type TransactionType = 'expense' | 'income' | 'transfer' | 'refund';
export type TransactionSource =
  | 'shortcut_ocr'
  | 'shortcut_applepay'
  | 'shortcut_voice'
  | 'manual'
  | 'offline_sync'
  | 'csv_import'
  | 'web_ai'
  | 'recurring';
export type AIProviderId = 'auto' | 'gemini' | 'openai' | 'fallback';

/** 交易记录（API 返回形态；布尔值已由数据库 0/1 转换） */
export interface TransactionDTO {
  id: string;
  amountCents: number;
  currency: string;
  type: TransactionType;
  /** 大类 id，如 food / transport，或自定义分类 id */
  category: string;
  subcategory: string;
  merchant: string;
  payment: string;
  /** 双向转账目标账户（非转账为空串） */
  toAccount?: string;
  occurredAt: string;
  remark: string;
  source: TransactionSource;
  /** 0~1，AI 分类置信度 */
  confidence: number;
  needsReview: boolean;
  isAA: boolean;
  aaSettled: boolean;
  isReimbursable: boolean;
  reimburseSettled: boolean;
  dedupKey: string | null;
  rawSummary: string;
  createdAt: string;
  updatedAt: string;
}

/** 手动 / 离线同步创建交易 */
export interface CreateTransactionInput {
  /** 可选，离线同步时由客户端生成 UUID 以保证幂等 */
  id?: string;
  amountCents: number;
  currency?: string;
  type?: TransactionType;
  category: string;
  subcategory?: string;
  merchant: string;
  payment?: string;
  /** 双向转账目标账户（非转账为空串） */
  toAccount?: string;
  occurredAt?: string;
  remark?: string;
  source?: TransactionSource;
  confidence?: number;
  needsReview?: boolean;
  isAA?: boolean;
  aaSettled?: boolean;
  isReimbursable?: boolean;
  reimburseSettled?: boolean;
  dedupKey?: string | null;
  rawSummary?: string;
}

export type UpdateTransactionInput = Partial<Omit<CreateTransactionInput, 'id'>>;

/** 快捷指令 / Web 多模态入口：POST /api/ingest */
export interface IngestRequest {
  /** OCR 全文 / Apple Pay 通知文本 / 语音转写文本（传 imageBase64 时可为空） */
  text?: string;
  /** 压缩后的图片纯 Base64（不含 data: 前缀） */
  imageBase64?: string;
  /** 图片 MIME 类型，如 image/jpeg、image/png、image/webp */
  imageMimeType?: string;
  source?: TransactionSource;
  /** 快捷指令触发时间，缺省取服务器当前时间 */
  capturedAt?: string;
  /** 客户端时区，如 Asia/Shanghai，默认 Asia/Shanghai */
  timezone?: string;
  /** 为 true 时只解析不入库 */
  dryRun?: boolean;
  /** 额外提示（如当前所处的支付 App） */
  hint?: string;
}

export interface IngestItemResult {
  status: 'created' | 'duplicate' | 'needs_review' | 'skipped' | 'error';
  transaction?: TransactionDTO;
  /** 实际使用的解析方式 */
  provider?: AIProviderId;
  message?: string;
}

export interface IngestResponse {
  ok: boolean;
  results: IngestItemResult[];
  /** 给快捷指令直接朗读/弹出的简短中文提示 */
  summary: string;
  /** 当日 AI 剩余次数 */
  aiRemaining?: number;
}

export interface CategoryBreakdownItem {
  category: string;
  amountCents: number;
  count: number;
}

export interface DailyTotalItem {
  /** YYYY-MM-DD */
  day: string;
  expenseCents: number;
  incomeCents: number;
}

export interface MonthlyTotalItem {
  /** YYYY-MM */
  month: string;
  expenseCents: number;
  incomeCents: number;
  count: number;
  incomeCount?: number;
}

export interface WeeklyTotalItem {
  /** 周一起止展示标签，如 12/14–12/20 */
  label: string;
  /** 周一日期 YYYY-MM-DD */
  weekStart: string;
  expenseCents: number;
  incomeCents: number;
  count: number;
}

export interface TopMerchantItem {
  merchant: string;
  amountCents: number;
  count: number;
}

export interface PaymentBreakdownItem {
  payment: string;
  expenseCents: number;
  incomeCents: number;
  count: number;
  incomeCount?: number;
}

export interface LargeExpenseItem {
  id: string;
  merchant: string;
  category: string;
  subcategory: string;
  payment: string;
  amountCents: number;
  occurredAt: string;
  isReimbursable: boolean;
}

/** 借还 / AA 往来方向 */
export type DebtDirection = 'lend' | 'repay' | 'borrow' | 'return';

export interface DebtRecordDTO {
  id: string;
  person: string;
  direction: DebtDirection;
  amountCents: number;
  currency: string;
  occurredAt: string;
  payment: string;
  remark: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDebtRecordInput {
  person: string;
  direction: DebtDirection;
  amountCents: number;
  currency?: string;
  occurredAt?: string;
  payment?: string;
  remark?: string;
}

export type UpdateDebtRecordInput = Partial<CreateDebtRecordInput>;

export interface DebtPersonSummary {
  person: string;
  /** >0 对方欠我，<0 我欠对方，0 已结清 */
  netCents: number;
  lendCents: number;
  repayCents: number;
  borrowCents: number;
  returnCents: number;
  count: number;
  lastAt: string;
}

export interface DebtPoolSummary {
  /** 待收回总额（别人欠我） */
  receivableCents: number;
  /** 待归还总额（我欠别人） */
  payableCents: number;
  /** 未结清往来对象数 */
  activePeopleCount: number;
}

/** GET /api/debts */
export interface DebtSummaryResponse extends DebtPoolSummary {
  people: DebtPersonSummary[];
  records: DebtRecordDTO[];
}

/** 报销到账记录（独立报销池，不计入月/年收支） */
export interface ReimbursePayoutDTO {
  id: string;
  amountCents: number;
  currency: string;
  receivedAt: string;
  payment: string;
  remark: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateReimbursePayoutInput {
  amountCents: number;
  currency?: string;
  receivedAt?: string;
  payment?: string;
  remark?: string;
}

export type UpdateReimbursePayoutInput = Partial<CreateReimbursePayoutInput>;

/** 报销池总账汇总 */
export interface ReimbursePoolSummary {
  /** 累计可报销垫付（分） */
  expenseCents: number;
  /** 累计可报销笔数 */
  expenseCount: number;
  /** 累计已报销到账（分） */
  payoutCents: number;
  /** 累计到账笔数 */
  payoutCount: number;
  /** 差额 = expenseCents - payoutCents：>0 尚待报销，0 已结平，<0 多报盈余 */
  balanceCents: number;
}

/** GET /api/reimbursements */
export interface ReimburseSummaryResponse extends ReimbursePoolSummary {
  payouts: ReimbursePayoutDTO[];
}

/** GET /api/stats?month=YYYY-MM */
export interface StatsResponse {
  month: string;
  expenseCents: number;
  incomeCents: number;
  balanceCents: number;
  expenseCount: number;
  incomeCount?: number;
  avgDailyExpenseCents: number;
  avgPerTxCents: number;
  elapsedDays: number;
  budgetCents: number;
  budgetUsedRatio: number;
  prevMonthExpenseCents: number;
  prevMonthIncomeCents?: number;
  thisWeekExpenseCents: number;
  prevWeekExpenseCents: number;
  thisWeekLabel: string;
  prevWeekLabel: string;
  weekly: WeeklyTotalItem[];
  needsReviewCount: number;
  aaPendingCents: number;
  reimbursePendingCents: number;
  reimbursePendingCount: number;
  reimbursePool: ReimbursePoolSummary;
  /** 当月可报销消费总额（分），用于个人自付切换提示 */
  reimbursableExpenseCents: number;
  /** 是否已剔除可报销支出 */
  excludeReimbursable?: boolean;
  debtSummary: DebtPoolSummary;
  categories: CategoryBreakdownItem[];
  incomeCategories?: CategoryBreakdownItem[];
  payments: PaymentBreakdownItem[];
  daily: DailyTotalItem[];
  topMerchants: TopMerchantItem[];
  topExpenses: LargeExpenseItem[];
  subscriptions: SubscriptionAlert[];
  categoryBudgets?: CategoryBudgetProgress[];
}

/** GET /api/stats/year?year=YYYY */
export interface YearlyStatsResponse {
  year: string;
  expenseCents: number;
  incomeCents: number;
  balanceCents: number;
  expenseCount: number;
  incomeCount?: number;
  avgMonthlyExpenseCents: number;
  avgDailyExpenseCents: number;
  avgPerTxCents: number;
  elapsedDays: number;
  activeMonths: number;
  budgetCents: number;
  budgetUsedRatio: number;
  prevYearExpenseCents: number;
  prevYearIncomeCents?: number;
  aaPendingCents: number;
  reimbursePendingCents: number;
  reimbursePendingCount: number;
  reimbursePool: ReimbursePoolSummary;
  /** 当年可报销消费总额（分） */
  reimbursableExpenseCents: number;
  /** 是否已剔除可报销支出 */
  excludeReimbursable?: boolean;
  debtSummary: DebtPoolSummary;
  categories: CategoryBreakdownItem[];
  incomeCategories?: CategoryBreakdownItem[];
  payments: PaymentBreakdownItem[];
  monthly: MonthlyTotalItem[];
  topMerchants: TopMerchantItem[];
}

/** 订阅（周期性支出）提醒 */
export interface SubscriptionAlert {
  merchant: string;
  amountCents: number;
  /** 周期天数，如 30 / 365 */
  periodDays: number;
  lastChargedAt: string;
  nextChargeAt: string;
  daysUntilNext: number;
}

export interface AssistantChatRequest {
  message: string;
  /** 分析的月份 YYYY-MM，缺省当月 */
  month?: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export interface AssistantLink {
  label: string;
  month?: string;
  category?: string;
  search?: string;
}

export interface AssistantChatResponse {
  reply: string;
  provider: AIProviderId;
  aiRemaining: number;
  links?: AssistantLink[];
}

/** DELETE /api/transactions/latest 返回结构 */
export interface UndoLatestResponse {
  ok: true;
  deleted: TransactionDTO;
  summary: string;
}

export type BillImportPlatform = 'wechat' | 'alipay';

export interface BillImportRawRow {
  occurredAt: string;
  type: TransactionType;
  amountCents: number;
  merchant: string;
  payment: string;
  remark?: string;
  rawCategory?: string;
  platform: BillImportPlatform;
}

export interface BillImportPreviewRow extends BillImportRawRow {
  rowIndex: number;
  category: string;
  subcategory: string;
  isDuplicate: boolean;
  duplicateReason?: string;
  ruleMatched?: boolean;
  dedupKey: string;
}

export interface BillImportParseResponse {
  items: BillImportPreviewRow[];
  provider: AIProviderId;
  aiRemaining: number;
  stats: {
    total: number;
    duplicateCount: number;
    ruleMatchedCount: number;
    aiClassifiedCount: number;
  };
}

export interface BillImportCommitResponse {
  ok: true;
  imported: number;
  skipped: number;
}

export interface MerchantRuleDTO {
  id: number;
  merchantPattern: string;
  category: string;
  subcategory: string;
  hitCount: number;
  updatedAt: string;
}

export interface CustomCategory {
  id: string;
  name: string;
  icon: string;
  color: string;
  subcategories: string[];
  kind?: 'expense' | 'income' | 'transfer';
}

export type AccountKind = 'ewallet' | 'debit' | 'credit' | 'cash' | 'investment';

export interface AccountDTO {
  id: string;
  name: string;
  kind: AccountKind;
  initialBalanceCents: number;
  balanceCents: number;
  creditLimitCents: number;
  billingDay: number | null;
  repaymentDay: number | null;
  icon: string;
  color: string;
  includeInNetWorth: boolean;
  sortOrder: number;
  archived: boolean;
  txCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAccountInput {
  name: string;
  kind?: AccountKind;
  initialBalanceCents?: number;
  creditLimitCents?: number;
  billingDay?: number | null;
  repaymentDay?: number | null;
  icon?: string;
  color?: string;
  includeInNetWorth?: boolean;
}

export interface UpdateAccountInput extends Partial<CreateAccountInput> {
  sortOrder?: number;
  archived?: boolean;
}

export interface AccountsSummaryResponse {
  items: AccountDTO[];
  totalAssetsCents: number;
  totalLiabilitiesCents: number;
  netWorthCents: number;
}

export interface CategoryBudgetDTO {
  categoryId: string;
  monthlyBudgetCents: number;
  updatedAt: string;
}

export interface CategoryBudgetProgress {
  categoryId: string;
  monthlyBudgetCents: number;
  spentCents: number;
  ratio: number;
  overBudget: boolean;
}

export interface AppSettings {
  theme: ThemeId;
  monthlyBudgetCents: number;
  currency: string;
  aiProvider: AIProviderId;
  customCategories: CustomCategory[];
}

export type UpdateSettingsInput = Partial<AppSettings>;

/** GET /api/auth/status */
export interface AuthStatusResponse {
  authenticated: boolean;
  /** 服务端是否已配置 PIN */
  pinConfigured: boolean;
  /** 是否已绑定生物识别通行密钥（Passkey） */
  passkeysConfigured?: boolean;
  /** 可用的 AI 提供方（取决于是否配置密钥） */
  providers: { gemini: boolean; openai: boolean };
}

export interface PasskeyCredentialDTO {
  id: string;
  deviceName: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export type RecurringFrequency = 'monthly' | 'weekly' | 'yearly';

export interface RecurringRuleDTO {
  id: string;
  name: string;
  type: 'expense' | 'income' | 'transfer';
  amountCents: number;
  currency: string;
  category: string;
  subcategory: string;
  merchant: string;
  payment: string;
  toAccount?: string;
  remark: string;
  isReimbursable: boolean;
  frequency: RecurringFrequency;
  dayOfMonth: number;
  dayOfWeek: number;
  monthOfYear: number;
  nextRunDate: string;
  remainingInstallments: number | null;
  totalInstallments: number | null;
  active: boolean;
  lastRunDate: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRecurringRuleInput {
  name: string;
  type?: 'expense' | 'income' | 'transfer';
  amountCents: number;
  category: string;
  subcategory?: string;
  merchant?: string;
  payment?: string;
  toAccount?: string;
  remark?: string;
  isReimbursable?: boolean;
  frequency?: RecurringFrequency;
  dayOfMonth?: number;
  dayOfWeek?: number;
  monthOfYear?: number;
  nextRunDate?: string;
  totalInstallments?: number | null;
  remainingInstallments?: number | null;
  active?: boolean;
}

export interface UpdateRecurringRuleInput extends Partial<CreateRecurringRuleInput> {}

export interface RunRecurringResponse {
  ok: true;
  checked: number;
  created: number;
  skipped: number;
  createdIds: string[];
}

/** POST /api/auth/login */
export interface LoginRequest {
  pin: string;
}

export interface LoginResponse {
  ok: boolean;
  /** 会话令牌，前端以 Authorization: Bearer 携带 */
  token?: string;
  message?: string;
}

/** GET /api/transactions 查询参数 */
export interface ListTransactionsQuery {
  month?: string;
  year?: string;
  type?: TransactionType;
  category?: string;
  payment?: string;
  needsReview?: boolean;
  isAA?: boolean;
  reimbursable?: 'pending' | 'settled' | 'all';
  excludeReimbursable?: boolean;
  spendingOnly?: boolean;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ListTransactionsResponse {
  items: TransactionDTO[];
  total: number;
}

/** 全库 JSON 备份中的设置项 */
export interface BackupSettingEntry {
  key: string;
  value: string;
  updatedAt?: string;
}

/** GET /api/backup 导出结构（v1，向后兼容旧版无 accounts/categoryBudgets 备份） */
export type BackupAccountEntry = Omit<AccountDTO, 'balanceCents' | 'txCount'>;

export interface FullBackupPayload {
  format: 'ai-ledger-backup';
  version: 1;
  exportedAt: string;
  data: {
    transactions: TransactionDTO[];
    reimbursePayouts: ReimbursePayoutDTO[];
    debtRecords: DebtRecordDTO[];
    merchantRules: MerchantRuleDTO[];
    settings: BackupSettingEntry[];
    accounts?: BackupAccountEntry[];
    categoryBudgets?: CategoryBudgetDTO[];
    recurringRules?: RecurringRuleDTO[];
  };
}

export interface BackupImportCounts {
  transactions: number;
  reimbursePayouts: number;
  debtRecords: number;
  merchantRules: number;
  settings: number;
  accounts?: number;
  categoryBudgets?: number;
  recurringRules?: number;
}

/** POST /api/backup/import 返回结构 */
export interface BackupImportResponse {
  ok: true;
  imported: BackupImportCounts;
  skipped: BackupImportCounts;
}

/** 统一错误响应 */
export interface ApiError {
  ok: false;
  error: string;
  code?: string;
}
