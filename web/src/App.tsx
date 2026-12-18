import { useCallback, useEffect, useState } from 'react';
import type { AppSettings, AuthStatusResponse, TransactionDTO } from '@shared/types';
import { getAuthStatus, getSettings, listTransactions, setToken, setUnauthorizedHandler } from './api/client';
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
  const [auth, setAuth] = useState<AuthStatusResponse>();
  const [settings, setSettings] = useState<AppSettings>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const logout = useCallback(() => {
    setToken(null);
    setSettings(undefined);
    setFailed(false);
    setAuth(prev => ({
      authenticated: false, pinConfigured: prev?.pinConfigured ?? true,
      providers: prev?.providers ?? { gemini: false, openai: false },
    }));
  }, []);

  useEffect(() => setUnauthorizedHandler(logout), [logout]);
  useEffect(() => {
    if (auth && !auth.authenticated) return;
    let active = true;
    const load = auth ? getSettings() : getAuthStatus();
    load.then(data => {
      if (!active) return;
      if ('authenticated' in data) setAuth(data);
      else {
        themeState.setTheme(data.theme);
        setSettings(data);
      }
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [auth, attempt, themeState.setTheme]);

  if (auth && !auth.authenticated) return <AuthGate pinConfigured={auth.pinConfigured}
    onSuccess={() => { setFailed(false); setAuth({ ...auth, authenticated: true }); }} />;
  if (failed) return <main className="app-shell flex min-h-dvh items-center justify-center">
    <section className="card w-full max-w-sm space-y-4 text-center">
      <h1 className="text-lg font-semibold">无法连接账本服务</h1>
      <p className="text-sm text-muted">请检查网络连接或本地服务状态后重试。</p>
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
  return <Dashboard settings={settings} onSettingsChange={setSettings} providers={auth.providers}
    themeState={themeState} onLogout={logout} />;
}

function Dashboard(props: Pick<SettingsPageProps,
  'settings' | 'onSettingsChange' | 'providers' | 'themeState' | 'onLogout'>) {
  const initial = readUrlState();
  const [tab, setTab] = useState<TabId>(initial.tab);
  const [month, setMonth] = useState(initial.month);
  const [refreshKey, setRefreshKey] = useState(0);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [editingTx, setEditingTx] = useState<TransactionDTO>();
  const [toast, setToast] = useState('');
  const [reviewCount, setReviewCount] = useState(0);
  const refresh = useCallback(() => setRefreshKey(n => n + 1), []);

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
  const offline = useOfflineQueue(true, synced);

  useEffect(() => {
    let active = true;
    listTransactions({ needsReview: true, limit: 1 }).then(data => {
      if (active) setReviewCount(data.total);
    }).catch(() => { if (active) setToast('待审核数量加载失败，请稍后刷新'); });
    return () => { active = false; };
  }, [refreshKey, offline.isOnline]);

  const queueProps = {
    offlineQueue: offline.queue, isOnline: offline.isOnline, syncing: offline.syncing,
    onSyncNow: () => void offline.syncNow().catch(() => setToast('同步失败，请检查网络后重试')),
  };
  const common = { month, onMonthChange: setMonth, onToast: setToast };
  const { customCategories, monthlyBudgetCents } = props.settings;
  return <>
    <a href="#main-content" className="skip-link">跳到主要内容</a>
    <main id="main-content" tabIndex={-1} className="app-shell outline-none">
      {tab === 'ledger' && <LedgerPage {...common} {...queueProps} customCategories={customCategories}
        budgetCents={monthlyBudgetCents} refreshKey={refreshKey} onDataChanged={refresh}
        onOpenQuickAdd={() => setQuickAddOpen(true)} onSelectTransaction={setEditingTx} />}
      {tab === 'stats' && <StatsPage {...common} customCategories={customCategories} refreshKey={refreshKey} />}
      {tab === 'assistant' && <AssistantPage {...common} />}
      {tab === 'settings' && <SettingsPage {...props} {...queueProps}
        onRemoveOfflineItem={offline.removeItem} onToast={setToast} />}
    </main>
    <BottomNav active={tab} onChange={setTab} onOpenQuickAdd={() => setQuickAddOpen(true)}
      reviewCount={reviewCount} offlineCount={offline.queue.length} />
    {quickAddOpen && <QuickAddModal customCategories={customCategories} onEnqueueOffline={offline.enqueue}
      onClose={() => setQuickAddOpen(false)} onChanged={refresh} />}
    {editingTx && <EditSheet transaction={editingTx} customCategories={customCategories}
      onClose={() => setEditingTx(undefined)} onChanged={refresh} />}
    {toast && <Toast message={toast} onClose={() => setToast('')} />}
  </>;
}
