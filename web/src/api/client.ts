import type {
  ApiError, AppSettings, AssistantChatRequest, AssistantChatResponse, AuthStatusResponse,
  BackupImportResponse, CreateDebtRecordInput, CreateReimbursePayoutInput, CreateTransactionInput,
  DebtRecordDTO, DebtSummaryResponse, IngestItemResult, IngestRequest, IngestResponse,
  ListTransactionsQuery, ListTransactionsResponse, LoginRequest, LoginResponse,
  MerchantRuleDTO, ReimbursePayoutDTO, ReimburseSummaryResponse, StatsResponse, SubscriptionAlert,
  TransactionDTO, UpdateDebtRecordInput, UpdateReimbursePayoutInput, UpdateSettingsInput,
  UpdateTransactionInput, YearlyStatsResponse,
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

export const ingest = (req: IngestRequest) => request<IngestResponse>('/ingest', 'POST', req, false, 35_000);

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
export const getSettings = (timeoutMs = 6500) =>
  request<AppSettings>('/settings', 'GET', undefined, false, timeoutMs);
export const updateSettings = (input: UpdateSettingsInput) =>
  request<AppSettings>('/settings', 'PUT', input);
export const chatAssistant = (req: AssistantChatRequest) =>
  request<AssistantChatResponse>('/assistant/chat', 'POST', req, false, 35_000);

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
