import type {
  AccountDTO, AccountsSummaryResponse, ApiError, AppSettings, AssistantChatRequest,
  AssistantChatResponse, AuthStatusResponse, BackupImportResponse, BillImportCommitResponse,
  BillImportParseResponse, BillImportPreviewRow, BillImportRawRow, CategoryBudgetDTO,
  CreateAccountInput, CreateDebtRecordInput, CreateReimbursePayoutInput, CreateTransactionInput,
  DebtRecordDTO, DebtSummaryResponse, IngestItemResult, IngestRequest, IngestResponse,
  ListTransactionsQuery, ListTransactionsResponse, LoginRequest, LoginResponse,
  MerchantRuleDTO, ReimbursePayoutDTO, ReimburseSummaryResponse, StatsResponse, SubscriptionAlert,
  TransactionDTO, UndoLatestResponse, UpdateAccountInput, UpdateDebtRecordInput,
  UpdateReimbursePayoutInput, UpdateSettingsInput, UpdateTransactionInput, YearlyStatsResponse,
} from '@shared/types';
import { clearAllApiCache, readCachedApi, writeCachedApi } from '../offline/idbCache';

const TOKEN_KEY = 'ai_ledger_token';
const SETTINGS_CACHE_KEY = 'ai_ledger_cached_settings';
const PROVIDERS_CACHE_KEY = 'ai_ledger_cached_providers';
const CACHEABLE_READ_PREFIXES = [
  '/transactions',
  '/stats',
  '/reimbursements',
  '/debts',
  '/settings',
  '/rules',
  '/subscriptions',
  '/accounts',
  '/budgets',
];

function isCacheableRead(path: string, method: string, download: boolean): boolean {
  if (method !== 'GET' || download) return false;
  const pathname = path.split('?')[0] ?? path;
  return CACHEABLE_READ_PREFIXES.some(
    prefix => pathname === prefix || pathname.startsWith(prefix + '/'),
  );
}

export const DEFAULT_OFFLINE_SETTINGS: AppSettings = {
  theme: 'apple',
  monthlyBudgetCents: 0,
  currency: 'CNY',
  aiProvider: 'auto',
  customCategories: [],
};

export const getToken = () => localStorage.getItem(TOKEN_KEY);

export function setToken(token: string | null) {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(SETTINGS_CACHE_KEY);
    localStorage.removeItem(PROVIDERS_CACHE_KEY);
    void clearAllApiCache();
  }
}

export function loadCachedSettings(): AppSettings | null {
  try {
    const raw = localStorage.getItem(SETTINGS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      ...DEFAULT_OFFLINE_SETTINGS,
      ...parsed,
      customCategories: Array.isArray(parsed.customCategories) ? parsed.customCategories : [],
    };
  } catch {
    return null;
  }
}

export function saveCachedSettings(settings: AppSettings) {
  try { localStorage.setItem(SETTINGS_CACHE_KEY, JSON.stringify(settings)); } catch {}
}

export function loadCachedProviders(): AuthStatusResponse['providers'] | null {
  try {
    const raw = localStorage.getItem(PROVIDERS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AuthStatusResponse['providers']>;
    return { gemini: Boolean(parsed?.gemini), openai: Boolean(parsed?.openai) };
  } catch {
    return null;
  }
}

export function saveCachedProviders(providers: AuthStatusResponse['providers']) {
  try { localStorage.setItem(PROVIDERS_CACHE_KEY, JSON.stringify(providers)); } catch {}
}

let unauthorized: (() => void) | undefined;

export function setUnauthorizedHandler(handler?: () => void) {
  unauthorized = handler;
  return () => {
    if (unauthorized === handler) unauthorized = undefined;
  };
}

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly isNetworkError = false,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

const networkError = () => new ApiRequestError('网络连接失败，请检查网络后重试', 0, undefined, true);

async function request<T>(
  path: string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE' = 'GET',
  data?: unknown,
  download = false,
  timeoutMs = 12_000,
): Promise<T> {
  const token = getToken();
  const cacheable = Boolean(token) && isCacheableRead(path, method, download);

  async function tryOfflineFallback(): Promise<T | null> {
    if (!cacheable) return null;
    return readCachedApi<T>(path);
  }

  if (!navigator.onLine) {
    const cached = await tryOfflineFallback();
    if (cached !== null) return cached;
    throw networkError();
  }
  const headers = new Headers();
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (data !== undefined) headers.set('Content-Type', 'application/json');
  const body = JSON.stringify(data);
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch('/api' + path, { method, headers, body, cache: 'no-store', signal: controller.signal });
  } catch {
    const cached = await tryOfflineFallback();
    if (cached !== null) return cached;
    throw networkError();
  } finally {
    window.clearTimeout(timer);
  }

  if (!response.ok) {
    if (response.status === 401 && getToken() === token) {
      setToken(null);
      unauthorized?.();
    }
    if (response.status >= 500) {
      const cached = await tryOfflineFallback();
      if (cached !== null) return cached;
    }
    const error: Partial<ApiError & { message: string }> | null = await response.json().catch(() => null);
    throw new ApiRequestError(error?.error || error?.message || '请求失败 (' + response.status + ')',
      response.status, error?.code);
  }

  try {
    const result = (download ? await response.blob() : await response.json()) as T;
    if (cacheable) void writeCachedApi(path, result);
    return result;
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiRequestError('服务器返回格式异常', response.status);
    const cached = await tryOfflineFallback();
    if (cached !== null) return cached;
    throw networkError();
  }
}

export const getAuthStatus = (timeoutMs = 6500) =>
  request<AuthStatusResponse>('/auth/status', 'GET', undefined, false, timeoutMs);

export async function login(pin: string) {
  const result = await request<LoginResponse>('/auth/login', 'POST', { pin } satisfies LoginRequest, false, 8000);
  if (result.ok && result.token) setToken(result.token);
  return result;
}

export const ingest = (req: IngestRequest) =>
  request<IngestResponse>('/ingest', 'POST', req, false, req.imageBase64 ? 45_000 : 35_000);

export const ingestText = ingest;

export function listTransactions(query: ListTransactionsQuery = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return request<ListTransactionsResponse>('/transactions' + (params.size ? '?' + params : ''));
}

const transactionPath = (id: string) => '/transactions/' + encodeURIComponent(id);
const monthQuery = (month: string) => '?month=' + encodeURIComponent(month);
const yearQuery = (year: string) => '?year=' + encodeURIComponent(year);

export const createTransaction = (input: CreateTransactionInput) =>
  request<TransactionDTO>('/transactions', 'POST', input, false, 6500);
export const syncTransactions = (items: readonly CreateTransactionInput[]) =>
  request<{ results: IngestItemResult[] }>('/transactions/sync', 'POST', { items }, false, 10_000);
export const getTransaction = (id: string) => request<TransactionDTO>(transactionPath(id));
export const updateTransaction = (id: string, input: UpdateTransactionInput) =>
  request<TransactionDTO>(transactionPath(id), 'PATCH', input);
export const deleteTransaction = (id: string) =>
  request<{ ok: true }>(transactionPath(id), 'DELETE');
export const undoLatestTransaction = (windowMinutes?: number): Promise<UndoLatestResponse> =>
  request<UndoLatestResponse>(
    '/transactions/latest' + (windowMinutes !== undefined ? '?windowMinutes=' + encodeURIComponent(String(windowMinutes)) : ''),
    'DELETE',
    undefined,
    false,
    10_000,
  );
export const getStats = (month: string, excludeReimbursable = false) =>
  request<StatsResponse>('/stats' + monthQuery(month) + (excludeReimbursable ? '&excludeReimbursable=1' : ''));
export const getYearlyStats = (year: string, excludeReimbursable = false) =>
  request<YearlyStatsResponse>('/stats/year' + yearQuery(year) + (excludeReimbursable ? '&excludeReimbursable=1' : ''));
export const getSubscriptions = () => request<{ items: SubscriptionAlert[] }>('/subscriptions');
export const getReimburseSummary = () => request<ReimburseSummaryResponse>('/reimbursements');
export const createReimbursePayout = (input: CreateReimbursePayoutInput) =>
  request<ReimbursePayoutDTO>('/reimbursements/payouts', 'POST', input);
export const updateReimbursePayout = (id: string, input: UpdateReimbursePayoutInput) =>
  request<ReimbursePayoutDTO>('/reimbursements/payouts/' + encodeURIComponent(id), 'PATCH', input);
export const deleteReimbursePayout = (id: string) =>
  request<{ ok: true }>('/reimbursements/payouts/' + encodeURIComponent(id), 'DELETE');
export const getDebtSummary = () => request<DebtSummaryResponse>('/debts');
export const createDebtRecord = (input: CreateDebtRecordInput) =>
  request<DebtRecordDTO>('/debts/records', 'POST', input);
export const updateDebtRecord = (id: string, input: UpdateDebtRecordInput) =>
  request<DebtRecordDTO>('/debts/records/' + encodeURIComponent(id), 'PATCH', input);
export const deleteDebtRecord = (id: string) =>
  request<{ ok: true }>('/debts/records/' + encodeURIComponent(id), 'DELETE');
export const listRules = () => request<{ items: MerchantRuleDTO[] }>('/rules');
export const deleteRule = (id: number) => request<{ ok: true }>('/rules/' + id, 'DELETE');
export const getAccountsSummary = (): Promise<AccountsSummaryResponse> =>
  request<AccountsSummaryResponse>('/accounts');
export const createAccount = (input: CreateAccountInput): Promise<AccountDTO> =>
  request<AccountDTO>('/accounts', 'POST', input);
export const updateAccount = (id: string, input: UpdateAccountInput): Promise<AccountDTO> =>
  request<AccountDTO>('/accounts/' + encodeURIComponent(id), 'PATCH', input);
export const deleteAccount = (id: string): Promise<{ ok: true }> =>
  request<{ ok: true }>('/accounts/' + encodeURIComponent(id), 'DELETE');
export const syncAccountsFromHistory = (): Promise<{ created: number; items: AccountDTO[] }> =>
  request<{ created: number; items: AccountDTO[] }>('/accounts/sync-from-history', 'POST');
export const listCategoryBudgets = (): Promise<{ items: CategoryBudgetDTO[] }> =>
  request<{ items: CategoryBudgetDTO[] }>('/budgets');
export const upsertCategoryBudget = (categoryId: string, monthlyBudgetCents: number): Promise<CategoryBudgetDTO> =>
  request<CategoryBudgetDTO>('/budgets/' + encodeURIComponent(categoryId), 'PUT', { monthlyBudgetCents });
export const deleteCategoryBudget = (categoryId: string): Promise<{ ok: true }> =>
  request<{ ok: true }>('/budgets/' + encodeURIComponent(categoryId), 'DELETE');
export const getSettings = (timeoutMs = 6500) =>
  request<AppSettings>('/settings', 'GET', undefined, false, timeoutMs);
export const updateSettings = (input: UpdateSettingsInput) =>
  request<AppSettings>('/settings', 'PUT', input);
export const chatAssistant = (req: AssistantChatRequest) =>
  request<AssistantChatResponse>('/assistant/chat', 'POST', req, false, 35_000);

export interface StreamAssistantHandlers {
  onTool?: (label: string) => void;
  onChunk?: (text: string) => void;
  onDone?: (res: AssistantChatResponse) => void;
}

function parseSseData(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export async function streamAssistantChat(
  req: AssistantChatRequest,
  handlers?: StreamAssistantHandlers,
  signal?: AbortSignal,
): Promise<AssistantChatResponse> {
  if (!navigator.onLine) throw networkError();

  const token = getToken();
  const headers = new Headers({
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  });
  if (token) headers.set('Authorization', 'Bearer ' + token);

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      throw new DOMException('请求已取消', 'AbortError');
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = window.setTimeout(() => controller.abort(), 60_000);

  let response: Response;
  try {
    response = await fetch('/api/assistant/chat/stream', {
      method: 'POST',
      headers,
      body: JSON.stringify(req),
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw networkError();
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }

  if (!response.ok) {
    if (response.status === 401 && getToken() === token) {
      setToken(null);
      unauthorized?.();
    }
    if (response.status === 404) {
      const fallback = await chatAssistant(req);
      if (fallback.reply) handlers?.onChunk?.(fallback.reply);
      handlers?.onDone?.(fallback);
      return fallback;
    }
    const error: Partial<ApiError & { message: string }> | null = await response.json().catch(() => null);
    throw new ApiRequestError(
      error?.error || error?.message || '请求失败 (' + response.status + ')',
      response.status,
      error?.code,
    );
  }

  const contentType = response.headers.get('Content-Type') ?? '';
  if (!contentType.includes('text/event-stream') || !response.body) {
    try {
      const result = (await response.json()) as AssistantChatResponse;
      if (result.reply) handlers?.onChunk?.(result.reply);
      handlers?.onDone?.(result);
      return result;
    } catch (error) {
      if (error instanceof SyntaxError) throw new ApiRequestError('服务器返回格式异常', response.status);
      throw networkError();
    }
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let accumulated = '';
  let finalResult: AssistantChatResponse | null = null;

  const processFrame = (frame: string) => {
    const trimmed = frame.trim();
    if (!trimmed) return;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (!dataLines.length) return;
    const rawData = dataLines.join('\n');
    const parsed = parseSseData(rawData);
    const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const kind = eventName !== 'message' ? eventName : (typeof obj?.type === 'string' ? obj.type : 'message');

    if (kind === 'tool') {
      const label = typeof parsed === 'string'
        ? parsed
        : String(obj?.label ?? obj?.message ?? obj?.tool ?? obj?.name ?? '正在查询账本…');
      handlers?.onTool?.(label);
    } else if (kind === 'chunk') {
      const text = typeof parsed === 'string'
        ? parsed
        : String(obj?.text ?? obj?.delta ?? obj?.content ?? obj?.chunk ?? '');
      if (text) {
        accumulated += text;
        handlers?.onChunk?.(text);
      }
    } else if (kind === 'done') {
      const res: AssistantChatResponse = {
        reply: typeof obj?.reply === 'string' ? obj.reply : accumulated,
        provider: (typeof obj?.provider === 'string' ? obj.provider : 'fallback') as AssistantChatResponse['provider'],
        aiRemaining: typeof obj?.aiRemaining === 'number' ? obj.aiRemaining : 0,
        ...(Array.isArray(obj?.links) ? { links: obj.links as AssistantChatResponse['links'] } : {}),
      };
      finalResult = res;
      handlers?.onDone?.(res);
    } else if (kind === 'error') {
      const msg = typeof parsed === 'string'
        ? parsed
        : String(obj?.error ?? obj?.message ?? 'AI 管家回复中断');
      const code = typeof obj?.code === 'string' ? obj.code : undefined;
      throw new ApiRequestError(msg, response.status, code);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: true });
        let sepIndex = buffer.search(/\r?\n\r?\n/);
        while (sepIndex !== -1) {
          const frame = buffer.slice(0, sepIndex);
          const sepMatch = buffer.slice(sepIndex).match(/^\r?\n\r?\n/);
          buffer = buffer.slice(sepIndex + (sepMatch ? sepMatch[0].length : 2));
          processFrame(frame);
          sepIndex = buffer.search(/\r?\n\r?\n/);
        }
      }
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) processFrame(buffer);
        break;
      }
    }
  } catch (err) {
    if (err instanceof ApiRequestError || signal?.aborted) throw err;
    throw networkError();
  } finally {
    reader.releaseLock();
  }

  if (finalResult) return finalResult;
  if (accumulated) {
    const synthesized: AssistantChatResponse = {
      reply: accumulated,
      provider: 'fallback',
      aiRemaining: 0,
    };
    handlers?.onDone?.(synthesized);
    return synthesized;
  }
  throw new ApiRequestError('服务器未返回完整回复', response.status);
}

export const parseBillImport = (rows: readonly BillImportRawRow[]): Promise<BillImportParseResponse> =>
  request<BillImportParseResponse>('/import/parse', 'POST', { rows }, false, 45_000);

export const commitBillImport = (items: readonly BillImportPreviewRow[]): Promise<BillImportCommitResponse> =>
  request<BillImportCommitResponse>('/import/commit', 'POST', { items }, false, 30_000);

async function downloadBlob(path: string, filename: string, timeoutMs = 12_000): Promise<void> {
  const blob = await request<Blob>(path, 'GET', undefined, true, timeoutMs);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

export const exportCsv = (month: string) =>
  downloadBlob('/export' + monthQuery(month), 'ai-ledger-' + month + '.csv');

export const exportYearCsv = (year: string) =>
  downloadBlob('/export' + yearQuery(year), 'ai-ledger-' + year + '.csv');

export const downloadFullBackup = (): Promise<void> =>
  downloadBlob('/backup', 'ai-ledger-backup-' + new Date().toISOString().slice(0, 10) + '.json', 30_000);

export const importFullBackup = (payload: unknown): Promise<BackupImportResponse> =>
  request<BackupImportResponse>('/backup/import', 'POST', payload, false, 60_000);
