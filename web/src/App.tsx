import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSettings, AssistantLink, AuthStatusResponse, TransactionDTO } from '@shared/types';
import {
  ApiRequestError,
  DEFAULT_OFFLINE_SETTINGS,
  getAuthStatus,
  getSettings,
  getToken,
  listTransactions,
  loadCachedProviders,
  loadCachedSettings,
  logoutServer,
  saveCachedProviders,
  saveCachedSettings,
  setToken,
  setUnauthorizedHandler,
} from './api/client';
import { AuthGate } from './components/AuthGate';
import { BottomNav, type TabId } from './components/BottomNav';
import { EditSheet } from './components/EditSheet';
import { QuickAddModal } from './components/QuickAddModal';
import { Toast } from './components/Toast';
import { useOfflineQueue } from './hooks/useOfflineQueue';
import { useTheme } from './hooks/useTheme';
import { AssistantPage } from './pages/AssistantPage';
import { LedgerPage } from './pages/LedgerPage';
import { SettingsPage, type SettingsPageProps } from './pages/SettingsPage';
import { StatsPage } from './pages/StatsPage';
import { currentMonth } from './utils/format';
import { loadExcludeReimbursable, saveExcludeReimbursable } from './utils/quickTemplates';

const VALID_TABS = new Set<TabId>(['ledger', 'stats', 'assistant', 'settings']);
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function readUrlState(): { tab: TabId; month: string } {
  const params = new URLSearchParams(window.location.search);
  const rawTab = params.get('tab') as TabId | null;
  const rawMonth = params.get('month');
  return {
    tab: rawTab && VALID_TABS.has(rawTab) ? rawTab : 'ledger',
    month: rawMonth && MONTH_RE.test(rawMonth) ? rawMonth : currentMonth(),
  };
}

function writeUrlState(tab: TabId, month: string) {
  const url = new URL(window.location.href);
  url.searchParams.set('tab', tab);
  url.searchParams.set('month', month);
  window.history.replaceState(null, '', url.pathname + '?' + url.searchParams.toString());
}

export default function App() {
  const themeState = useTheme();
  const themeRef = useRef(themeState.theme);
  themeRef.current = themeState.theme;
  const [auth, setAuth] = useState<AuthStatusResponse>();
  const [settings, setSettings] = useState<AppSettings>();
  const [serverOffline, setServerOffline] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const logout = useCallback(() => {
    setToken(null);
    void logoutServer().catch(() => {});
    setSettings(undefined);
    setServerOffline(false);
    setFailed(false);
    setAuth(prev => ({
      authenticated: false,
      pinConfigured: prev?.pinConfigured ?? true,
      passkeysConfigured: prev?.passkeysConfigured ?? false,
      providers: prev?.providers ?? { gemini: false, openai: false },
    }));
  }, []);

  const handleSettingsChange = useCallback((next: AppSettings) => {
    saveCachedSettings(next);
    setSettings(next);
  }, []);

  useEffect(() => setUnauthorizedHandler(logout), [logout]);
  useEffect(() => {
    if (auth && !auth.authenticated) return;
    if (auth && settings) return;
    let active = true;
    const load = auth ? getSettings() : getAuthStatus();
    load.then(data => {
      if (!active) return;
      setServerOffline(false);
      if ('authenticated' in data) {
        saveCachedProviders(data.providers);
        setAuth(data);
      } else {
        saveCachedSettings(data);
        themeState.setTheme(data.theme);
        setSettings(data);
      }
    }).catch((err: unknown) => {
      if (!active) return;
      const isNet = err instanceof ApiRequestError && err.isNetworkError;
      if (isNet && getToken()) {
        // 已在本机解锁且无法访问云端（如未开 VPN）：直接进入本地离线记账模式
        const cachedSettings = loadCachedSettings() ?? { ...DEFAULT_OFFLINE_SETTINGS, theme: themeRef.current };
        const cachedProviders = loadCachedProviders() ?? { gemini: false, openai: false };
        setServerOffline(true);
        setAuth(prev => prev ?? { authenticated: true, pinConfigured: true, providers: cachedProviders });
        setSettings(prev => prev ?? cachedSettings);
        return;
      }
      setFailed(true);
    });
    return () => { active = false; };
  }, [auth, settings, attempt, themeState.setTheme]);

  const reconnectCloud = useCallback(async () => {
    const status = await getAuthStatus(6500);
    if (!status.authenticated) {
      setServerOffline(false);
      setAuth(status);
      return false;
    }
    saveCachedProviders(status.providers);
    const nextSettings = await getSettings(6500);
    saveCachedSettings(nextSettings);
    themeState.setTheme(nextSettings.theme);
    setAuth(status);
    setSettings(nextSettings);
    setServerOffline(false);
    return true;
  }, [themeState.setTheme]);

  if (auth && !auth.authenticated) return <AuthGate pinConfigured={auth.pinConfigured}
    passkeysConfigured={auth.passkeysConfigured}
    onSuccess={() => { setFailed(false); setServerOffline(false); setAuth({ ...auth, authenticated: true }); }} />;
  if (failed) return <main className="app-shell flex min-h-dvh items-center justify-center">
    <section className="card w-full max-w-sm space-y-4 text-center">
      <h1 className="text-lg font-semibold">无法连接账本服务</h1>
      <p className="text-sm text-muted">首次解锁需连接云端校验 PIN，请检查网络或代理后重试。</p>
      <button type="button" className="btn-primary w-full"
        onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>重新连接</button>
    </section>
  </main>;
  if (!auth || !settings) return <main className="app-shell flex min-h-dvh items-center justify-center" role="status">
    <div className="space-y-2 text-center">
      <div className="mx-auto size-8 rounded-full border-2 border-line border-t-accent animate-spin" aria-hidden="true" />
      <p className="text-sm text-muted">正在加载账本…</p>
    </div>
  </main>;
  return <Dashboard settings={settings} onSettingsChange={handleSettingsChange} providers={auth.providers}
    themeState={themeState} onLogout={logout} serverOffline={serverOffline} onReconnectCloud={reconnectCloud} />;
}

function Dashboard(props: Pick<SettingsPageProps,
  'settings' | 'onSettingsChange' | 'providers' | 'themeState' | 'onLogout'> & {
  serverOffline: boolean;
  onReconnectCloud: () => Promise<boolean>;
}) {
  const initial = readUrlState();
  const [tab, setTab] = useState<TabId>(initial.tab);
  const [month, setMonth] = useState(initial.month);
  const [excludeReimbursable, setExcludeReimbursable] = useState<boolean>(() => loadExcludeReimbursable());
  const [paymentFilter, setPaymentFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [searchFilter, setSearchFilter] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [editingTx, setEditingTx] = useState<TransactionDTO>();
  const [toast, setToast] = useState('');
  const [reviewCount, setReviewCount] = useState(0);
  const [reconnecting, setReconnecting] = useState(false);
  const refresh = useCallback(() => setRefreshKey(n => n + 1), []);
  const handleExcludeReimbursableChange = useCallback((next: boolean) => {
    saveExcludeReimbursable(next);
    setExcludeReimbursable(next);
  }, []);
  const handleInspectPayment = useCallback((payment: string) => {
    setPaymentFilter(payment);
    setCategoryFilter('');
    setSearchFilter('');
    setTab('ledger');
  }, []);
  const handleNavigateToLedger = useCallback((link: AssistantLink) => {
    if (link.month && MONTH_RE.test(link.month)) setMonth(link.month);
    setPaymentFilter('');
    setCategoryFilter(link.category ?? '');
    setSearchFilter(link.search ?? '');
    setTab('ledger');
  }, []);

  useEffect(() => {
    writeUrlState(tab, month);
  }, [tab, month]);

  useEffect(() => {
    const onPop = () => {
      const next = readUrlState();
      setTab(next.tab);
      setMonth(next.month);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const synced = useCallback(({ created, duplicate, failed }: Record<string, number>) => {
    if (created || duplicate) refresh();
    setToast(`离线同步完成，新增 ${created} 笔，跳过重复 ${duplicate} 笔` +
      (failed ? `，失败 ${failed} 笔，可在设置页重试` : ''));
  }, [refresh]);
  const offline = useOfflineQueue(!props.serverOffline, synced);
  const effectiveOnline = offline.isOnline && !props.serverOffline;

  const retryOnline = useCallback(async (silent = false) => {
    if (reconnecting) return;
    setReconnecting(true);
    try {
      const ok = await props.onReconnectCloud();
      if (ok) {
        refresh();
        if (!silent) setToast('已重新连上云端，正在同步离线记录');
        void offline.syncNow().catch(() => {});
      }
    } catch {
      if (!silent) setToast('仍未连上云端，可继续离线记账，联网后自动同步');
    } finally {
      setReconnecting(false);
    }
  }, [reconnecting, props.onReconnectCloud, refresh, offline.syncNow]);

  useEffect(() => {
    if (!props.serverOffline) return;
    const onWake = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void retryOnline(true);
      }
    };
    window.addEventListener('online', onWake);
    document.addEventListener('visibilitychange', onWake);
    return () => {
      window.removeEventListener('online', onWake);
      document.removeEventListener('visibilitychange', onWake);
    };
  }, [props.serverOffline, retryOnline]);

  useEffect(() => {
    if (!effectiveOnline) return;
    let active = true;
    listTransactions({ needsReview: true, limit: 1 }).then(data => {
      if (active) setReviewCount(data.total);
    }).catch(() => { if (active) setToast('待审核数量加载失败，请稍后刷新'); });
    return () => { active = false; };
  }, [refreshKey, effectiveOnline]);

  const queueProps = {
    offlineQueue: offline.queue, isOnline: effectiveOnline, syncing: offline.syncing || reconnecting,
    onSyncNow: () => {
      if (props.serverOffline) {
        void retryOnline(false);
        return;
      }
      void offline.syncNow().catch(() => setToast('同步失败，请检查网络后重试'));
    },
  };
  const common = { month, onMonthChange: setMonth, onToast: setToast };
  const { customCategories, monthlyBudgetCents } = props.settings;
  return <>
    <a href="#main-content" className="skip-link">跳到主要内容</a>
    <main id="main-content" tabIndex={-1} className="app-shell outline-none">
      {tab === 'ledger' && <LedgerPage {...common} {...queueProps} customCategories={customCategories}
        budgetCents={monthlyBudgetCents} refreshKey={refreshKey} onDataChanged={refresh}
        excludeReimbursable={excludeReimbursable} onExcludeReimbursableChange={handleExcludeReimbursableChange}
        paymentFilter={paymentFilter} onClearPaymentFilter={() => setPaymentFilter('')}
        categoryFilter={categoryFilter} onClearCategoryFilter={() => setCategoryFilter('')}
        searchFilter={searchFilter} onClearSearchFilter={() => setSearchFilter('')}
        onOpenQuickAdd={() => setQuickAddOpen(true)} onSelectTransaction={setEditingTx} />}
      {tab === 'stats' && <StatsPage {...common} customCategories={customCategories} refreshKey={refreshKey}
        excludeReimbursable={excludeReimbursable} onExcludeReimbursableChange={handleExcludeReimbursableChange}
        onInspectPayment={handleInspectPayment} onSelectTransaction={setEditingTx} />}
      {tab === 'assistant' && <AssistantPage {...common} onNavigateToLedger={handleNavigateToLedger} />}
      {tab === 'settings' && <SettingsPage {...props} {...queueProps}
        onDataChanged={refresh} onRemoveOfflineItem={offline.removeItem} onToast={setToast} />}
    </main>
    <BottomNav active={tab} onChange={setTab} onOpenQuickAdd={() => setQuickAddOpen(true)}
      reviewCount={reviewCount} offlineCount={offline.queue.length} />
    {quickAddOpen && <QuickAddModal customCategories={customCategories} isOnline={effectiveOnline}
      onEnqueueOffline={offline.enqueue} onClose={() => setQuickAddOpen(false)} onChanged={refresh} onToast={setToast} />}
    {editingTx && <EditSheet transaction={editingTx} customCategories={customCategories} isOnline={effectiveOnline}
      onEnqueueOffline={offline.enqueue} onClose={() => setEditingTx(undefined)} onChanged={refresh} onToast={setToast} />}
    {toast && <Toast message={toast} onClose={() => setToast('')} />}
  </>;
}
