import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2, ChevronLeft, ChevronRight, CreditCard, HandCoins, Plus, ReceiptText, Search, Sparkles, Wallet, X,
} from 'lucide-react';
import type {
  CreateTransactionInput, CustomCategory, DebtDirection, DebtRecordDTO, DebtSummaryResponse,
  ReimbursePayoutDTO, ReimburseSummaryResponse, StatsResponse, TransactionDTO, TransactionType,
} from '@shared/types';
import { resolveCategory } from '@shared/categories';
import { deleteTransaction, getDebtSummary, getReimburseSummary, getStats, listTransactions, updateTransaction } from '../api/client';
import { BudgetRing } from '../components/BudgetRing';
import { CategoryIcon } from '../components/CategoryIcon';
import { DEBT_DIRECTION_META, DebtRecordSheet } from '../components/DebtRecordSheet';
import { EditSheet } from '../components/EditSheet';
import { MoneyDisplay } from '../components/MoneyDisplay';
import { ReimbursePayoutSheet } from '../components/ReimbursePayoutSheet';
import { SwipeTxRow } from '../components/SwipeTxRow';
import { addMonths, dateKey, formatMoney as money, groupByDate } from '../utils/format';
import { seedQuickTemplatesFromTransactions } from '../utils/quickTemplates';

type OfflineQueueItem = CreateTransactionInput & { id: string };
type LedgerFilter = TransactionType | '' | 'reimbursable' | 'debts';
type ReimburseSubTab = 'expenses' | 'payouts';
type DebtSubTab = 'people' | 'records';

export interface LedgerPageProps {
  month: string;
  onMonthChange: (month: string) => void;
  customCategories: readonly CustomCategory[];
  budgetCents: number;
  offlineQueue: readonly OfflineQueueItem[] | number;
  isOnline: boolean;
  syncing: boolean;
  onSyncNow: () => void;
  excludeReimbursable: boolean;
  onExcludeReimbursableChange: (value: boolean) => void;
  paymentFilter: string;
  onClearPaymentFilter: () => void;
  categoryFilter?: string;
  onClearCategoryFilter?: () => void;
  searchFilter?: string;
  onClearSearchFilter?: () => void;
  onOpenQuickAdd: () => void;
  onSelectTransaction: (tx: TransactionDTO) => void;
  refreshKey: number;
  onDataChanged: () => void;
  onToast: (message: string) => void;
}

const filterOptions: Array<{ key: LedgerFilter; label: string }> = [
  { key: '', label: '全部' },
  { key: 'reimbursable', label: '报销' },
  { key: 'debts', label: '借还' },
  { key: 'expense', label: '支出' },
  { key: 'income', label: '收入' },
  { key: 'refund', label: '退款' },
  { key: 'transfer', label: '转账' },
];

function formatMonthTitle(month: string): string {
  const [y, m] = month.split('-');
  return `${y} 年 ${Number(m)} 月`;
}

function formatClock(iso: string): string {
  const match = /T(\d{2}:\d{2})/.exec(iso);
  return match ? match[1]! : '';
}

function LedgerListSkeleton({ groups = 2 }: { groups?: number }) {
  const rowCounts = groups === 1 ? [2] : [3, 2];
  return <div role="status" aria-label="正在加载流水" className="space-y-4">
    <span className="sr-only">正在加载流水…</span>
    {rowCounts.map((count, gIdx) => <div key={gIdx} className="space-y-1.5">
      <div className="flex items-center justify-between px-1.5">
        <div className="skeleton h-3.5 w-16 rounded-md" />
        <div className="skeleton h-3 w-20 rounded-md" />
      </div>
      <div className="card ledger-divider !p-0 overflow-hidden">
        {Array.from({ length: count }, (_, rIdx) => (
          <div key={rIdx} className="flex items-center gap-3 px-4 py-3">
            <div className="skeleton size-10 shrink-0 rounded-2xl" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="skeleton h-3.5 rounded-md" style={{ width: rIdx % 2 === 0 ? '54%' : '42%' }} />
              <div className="skeleton h-3 rounded-md" style={{ width: rIdx % 2 === 0 ? '36%' : '48%' }} />
            </div>
            <div className="flex shrink-0 flex-col items-end space-y-1.5">
              <div className="skeleton h-4 w-16 rounded-md" />
              <div className="skeleton h-2.5 w-9 rounded-md" />
            </div>
          </div>
        ))}
      </div>
    </div>)}
  </div>;
}

export function LedgerPage(props: LedgerPageProps) {
  const { month, onMonthChange, customCategories, budgetCents: budget, offlineQueue,
    isOnline, syncing, excludeReimbursable, onExcludeReimbursableChange,
    paymentFilter, onClearPaymentFilter, categoryFilter = '', onClearCategoryFilter,
    searchFilter = '', onClearSearchFilter, refreshKey, onToast } = props;
  const pendingItems = typeof offlineQueue === 'number' ? [] : offlineQueue;
  const pending = typeof offlineQueue === 'number' ? offlineQueue : offlineQueue.length;
  const [stats, setStats] = useState<StatsResponse>();
  const [reviews, setReviews] = useState<TransactionDTO[]>([]);
  const [reimbursePool, setReimbursePool] = useState<ReimburseSummaryResponse>({
    expenseCents: 0, expenseCount: 0, payoutCents: 0, payoutCount: 0, balanceCents: 0, payouts: [],
  });
  const [reimburseTab, setReimburseTab] = useState<ReimburseSubTab>('expenses');
  const [payoutSheetOpen, setPayoutSheetOpen] = useState(false);
  const [editingPayout, setEditingPayout] = useState<ReimbursePayoutDTO>();
  const [debtData, setDebtData] = useState<DebtSummaryResponse>({
    receivableCents: 0, payableCents: 0, activePeopleCount: 0, people: [], records: [],
  });
  const [aaPendingTxs, setAaPendingTxs] = useState<TransactionDTO[]>([]);
  const [debtTab, setDebtTab] = useState<DebtSubTab>('people');
  const [debtSheetState, setDebtSheetState] = useState<{
    open: boolean;
    record?: DebtRecordDTO;
    presetPerson?: string;
    presetDirection?: DebtDirection;
    suggestedAmountCents?: number;
  }>({ open: false });
  const [saving, setSaving] = useState('');
  const [openSwipeId, setOpenSwipeId] = useState<string | null>(null);
  const [refundingTx, setRefundingTx] = useState<TransactionDTO>();
  const [q, setQ] = useState(searchFilter);
  const [type, setType] = useState<LedgerFilter>('');
  const [items, setItems] = useState<TransactionDTO[]>([]);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  const toast = useRef(onToast);
  useEffect(() => { toast.current = onToast; }, [onToast]);

  useEffect(() => {
    if ((paymentFilter || categoryFilter || searchFilter) && (type === 'reimbursable' || type === 'debts')) {
      setType('');
    }
  }, [paymentFilter, categoryFilter, searchFilter, type]);

  useEffect(() => {
    if (searchFilter) {
      setQ(searchFilter);
    }
  }, [searchFilter]);

  useEffect(() => {
    let active = true;
    if (!isOnline) return;
    getStats(month, excludeReimbursable).then(data => { if (active) setStats(data); })
      .catch(() => { if (active) toast.current('预算数据加载失败，请稍后重试'); });
    listTransactions({ needsReview: true, limit: 20 }).then(data => {
      if (active) setReviews(data.items);
    }).catch(() => { if (active) toast.current('待审核流水加载失败'); });
    getReimburseSummary().then(data => {
      if (active) setReimbursePool(data);
    }).catch(() => {});
    getDebtSummary().then(data => {
      if (active) setDebtData(data);
    }).catch(() => {});
    listTransactions({ isAA: true, limit: 100 }).then(data => {
      if (active) setAaPendingTxs(data.items.filter(tx => tx.isAA && !tx.aaSettled));
    }).catch(() => {});
    return () => { active = false; };
  }, [month, excludeReimbursable, refreshKey, isOnline, retry]);

  const version = useRef(0);
  async function load(offset: number, request: number) {
    if (type === 'debts') {
      setBusy(false);
      return;
    }
    setBusy(true);
    setFailed(false);
    try {
      const data = type === 'reimbursable'
        ? await listTransactions({ reimbursable: 'all', q: q.trim() || undefined, limit: 100, offset })
        : await listTransactions({
            month,
            type: type || undefined,
            category: categoryFilter || undefined,
            payment: paymentFilter || undefined,
            excludeReimbursable: excludeReimbursable || undefined,
            q: q.trim() || undefined,
            limit: 30,
            offset,
          });
      if (request !== version.current) return;
      setItems(old => offset ? old.concat(data.items) : data.items);
      setTotal(data.total);
      if (offset === 0 && !type && !q.trim() && !paymentFilter && !categoryFilter) {
        seedQuickTemplatesFromTransactions(data.items);
      }
    } catch {
      if (request === version.current) {
        setFailed(true);
        toast.current('流水加载失败，请检查网络后重试');
      }
    } finally {
      if (request === version.current) setBusy(false);
    }
  }

  useEffect(() => {
    const request = ++version.current;
    setOpenSwipeId(null);
    setItems([]);
    setTotal(0);
    setFailed(false);
    setBusy(isOnline && type !== 'debts');
    const timer = window.setTimeout(() => {
      if (isOnline && type !== 'debts') void load(0, request);
    }, q ? 250 : 0);
    return () => { version.current++; window.clearTimeout(timer); };
  }, [month, type, categoryFilter, paymentFilter, excludeReimbursable, q, refreshKey, retry, isOnline]);

  async function settleAA(tx: TransactionDTO) {
    setSaving(tx.id);
    try {
      await updateTransaction(tx.id, { aaSettled: true });
      setAaPendingTxs(old => old.filter(item => item.id !== tx.id));
      props.onDataChanged();
      onToast(`已将「${tx.merchant || '该笔 AA'}」标为已结清`);
    } catch {
      onToast('操作失败，请检查网络后重试');
    } finally {
      setSaving('');
    }
  }

  async function confirmCategory(id: string, category: string) {
    setSaving(id);
    try {
      await updateTransaction(id, { category });
      setReviews(old => old.filter(tx => tx.id !== id));
      setRetry(n => n + 1);
      props.onDataChanged();
      onToast('已确认分类并记住该商户');
    } catch {
      onToast('确认失败，请检查网络后重试');
    } finally {
      setSaving('');
    }
  }

  async function quickToggleReimbursable(tx: TransactionDTO) {
    if (!isOnline || saving) return;
    const next = !tx.isReimbursable;
    setSaving(tx.id);
    try {
      await updateTransaction(tx.id, { isReimbursable: next });
      setItems(old => old.map(item => item.id === tx.id ? { ...item, isReimbursable: next } : item));
      props.onDataChanged();
      onToast(next ? '已标记为可报销（计入报销池）' : '已取消可报销标记');
    } catch {
      onToast('操作失败，请检查网络后重试');
    } finally {
      setSaving('');
    }
  }

  async function quickDeleteTx(tx: TransactionDTO) {
    if (!isOnline || saving) return;
    setSaving(tx.id);
    try {
      await deleteTransaction(tx.id);
      setItems(old => old.filter(item => item.id !== tx.id));
      setReviews(old => old.filter(item => item.id !== tx.id));
      props.onDataChanged();
      onToast(`已删除「${tx.merchant || '该笔流水'}」`);
    } catch {
      onToast('删除失败，请检查网络后重试');
    } finally {
      setSaving('');
    }
  }

  const summary = stats?.month === month ? stats : undefined;
  const expense = summary?.expenseCents ?? 0;
  const show = (value: number) => summary ? money(value) : '—';
  const budgetRatio = budget > 0 ? expense / budget : 0;
  const overBudget = budget > 0 && expense > budget;
  const hasFilter = Boolean(q.trim() || type || paymentFilter || categoryFilter);

  function renderRow(tx: TransactionDTO, swipeable = false) {
    const cat = resolveCategory(tx.category, customCategories);
    const clock = formatClock(tx.occurredAt);
    const amountColor = tx.type === 'income' || tx.type === 'refund'
      ? 'text-[var(--positive)]'
      : tx.type === 'transfer' ? 'text-muted' : 'text-ink';
    const prefix = tx.type === 'expense' ? '−' : tx.type === 'transfer' ? '' : '+';
    const showPayment = tx.payment && tx.payment !== '其他';
    const paymentLabel = tx.type === 'transfer' && tx.toAccount
      ? `${tx.payment} → ${tx.toAccount}`
      : tx.payment;

    const inner = <div className="flex items-center gap-2 pr-3 transition-colors hover:bg-[var(--card-soft)]/70">
      <button type="button"
        className="flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 pr-1 text-left"
        onClick={() => props.onSelectTransaction(tx)}>
        <CategoryIcon categoryId={tx.category} color={cat.color} emoji={cat.icon} tx={tx} size="md" />
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex items-center gap-1.5">
            <strong className="truncate text-[15px] font-medium text-ink">
              {tx.merchant || tx.remark || cat.name}
            </strong>
            {tx.isReimbursable && <span className="shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-300">
              可报销
            </span>}
            {tx.isAA && <span className="shrink-0 rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-accent">
              {tx.aaSettled ? 'AA 已结' : 'AA 待收'}
            </span>}
          </span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
            <span className="truncate">{tx.subcategory ? `${cat.name} / ${tx.subcategory}` : cat.name}</span>
            {showPayment && <span className="rounded-md bg-[var(--card-soft)] px-1.5 py-0.5 text-[11px]">{paymentLabel}</span>}
            {tx.remark && tx.remark !== tx.merchant && <span className="truncate">{tx.remark}</span>}
          </span>
        </span>
        <span className="shrink-0 text-right">
          <MoneyDisplay cents={tx.amountCents} currency={tx.currency} prefix={prefix}
            className={'text-[15px] font-semibold ' + amountColor}
            decimalClassName="text-[0.76em] font-medium opacity-70" />
          {clock && <small className="block text-[11px] text-muted">{clock}</small>}
        </span>
      </button>
    </div>;

    if (!swipeable || !isOnline) return inner;
    return <SwipeTxRow
      id={tx.id}
      isOpen={openSwipeId === tx.id}
      onOpenChange={setOpenSwipeId}
      disabled={Boolean(saving)}
      canToggleReimbursable={tx.type === 'expense'}
      isReimbursable={tx.isReimbursable}
      canRefund={tx.type === 'expense'}
      onToggleReimbursable={() => void quickToggleReimbursable(tx)}
      onRefund={() => setRefundingTx(tx)}
      onDelete={() => void quickDeleteTx(tx)}>
      {inner}
    </SwipeTxRow>;
  }

  return <div className="space-y-4 text-sm">
    <header className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        <button type="button" className="btn-icon" aria-label="上个月"
          onClick={() => onMonthChange(addMonths(month, -1))}>
          <ChevronLeft size={17} aria-hidden="true" />
        </button>
        <h1 className="min-w-[116px] text-center text-xl font-semibold tracking-tight">
          {formatMonthTitle(month)}
        </h1>
        <button type="button" className="btn-icon" aria-label="下个月"
          onClick={() => onMonthChange(addMonths(month, 1))}>
          <ChevronRight size={17} aria-hidden="true" />
        </button>
      </div>
      <button type="button"
        className="inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-3.5 py-1.5 text-xs font-semibold text-accent shadow-card transition-colors hover:border-accent"
        onClick={() => props.onOpenQuickAdd()}>
        <Sparkles size={13} aria-hidden="true" />
        <span>AI 记一笔</span>
      </button>
    </header>

    {(!isOnline || pending > 0 || syncing) && <div role="status" aria-live="polite"
      className="card flex items-center justify-between gap-3 !py-3">
      <div className="flex min-w-0 items-center gap-2 text-xs font-medium">
        <span className={'size-2 shrink-0 rounded-full ' + (isOnline ? 'bg-amber-500' : 'bg-[var(--danger)]')} aria-hidden="true" />
        <span className="truncate">
          {isOnline
            ? `有 ${pending} 笔离线记录等待同步`
            : pending > 0
              ? `离线模式 · 已本地暂存 ${pending} 笔，连网后同步`
              : '离线模式 · 可直接点下方 + 记账并暂存本地'}
        </span>
      </div>
      <button type="button" className="shrink-0 text-xs font-semibold text-accent hover:underline"
        disabled={syncing} onClick={() => props.onSyncNow()}>
        {syncing ? (isOnline ? '同步中…' : '连线中…') : (isOnline ? '立即同步' : '重新连线')}
      </button>
    </div>}

    {!isOnline && pendingItems.length > 0 && <div className="space-y-1.5">
      <div className="section-kicker flex items-center justify-between">
        <span>本地待同步（离线记账）</span>
        <span>{pendingItems.length} 笔</span>
      </div>
      <section className="card ledger-divider !p-0 overflow-hidden" aria-label="本地离线暂存流水">
        {pendingItems.map(item => {
          const cat = resolveCategory(item.category, customCategories);
          return <div key={item.id} className="flex items-center gap-3 px-4 py-3">
            <CategoryIcon categoryId={item.category} color={cat.color} emoji={cat.icon} size="sm" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <strong className="truncate text-sm font-medium">{item.merchant || cat.name}</strong>
                {item.isReimbursable && <span className="shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-600">可报销</span>}
                <span className="shrink-0 rounded-md bg-[var(--card-soft)] px-1.5 py-0.5 text-[10px] text-muted">待同步</span>
              </div>
              <p className="truncate text-xs text-muted">
                {item.subcategory ? `${cat.name} / ${item.subcategory}` : cat.name}
                {item.payment ? ` · ${item.payment}` : ''}
              </p>
            </div>
            <MoneyDisplay cents={item.amountCents} currency={item.currency ?? 'CNY'}
              prefix={(item.type ?? 'expense') === 'expense' ? '−' : '+'}
              className="shrink-0 text-sm font-semibold" />
          </div>;
        })}
      </section>
    </div>}

    <section className="statement-card space-y-4" aria-label="本月账单概览">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium" style={{ color: 'var(--statement-sub)' }}>
              {excludeReimbursable ? '本月个人自付' : '本月净支出'}
            </span>
            {summary && <span className="rounded-full px-2 py-0.5 text-[11px] font-semibold"
              style={{ background: 'var(--statement-pill-bg)', color: 'var(--statement-pill-text)' }}>
              {summary.expenseCount} 笔
            </span>}
            <button type="button"
              aria-pressed={excludeReimbursable}
              onClick={() => onExcludeReimbursableChange(!excludeReimbursable)}
              className="rounded-full px-2 py-0.5 text-[11px] font-semibold transition-opacity hover:opacity-90"
              style={{
                background: excludeReimbursable ? 'var(--accent)' : 'var(--statement-pill-bg)',
                color: excludeReimbursable ? '#fff' : 'var(--statement-pill-text)',
              }}>
              {excludeReimbursable ? '已剔除可报销' : '仅看自付'}
            </button>
          </div>
          {summary ? <MoneyDisplay cents={expense} className="text-[38px] font-bold leading-none sm:text-[42px]" />
            : isOnline
              ? <div className="skeleton h-10 w-44 rounded-xl" aria-hidden="true" />
              : <strong className="num-display block text-[38px] font-bold leading-none">—</strong>}
          {!summary && isOnline ? <div className="skeleton h-3.5 w-48 rounded-md" aria-hidden="true" /> : <p className="text-xs" style={{ color: 'var(--statement-sub)' }}>
            {budget > 0
              ? overBudget
                ? `月预算 ${money(budget)}，已超支 ${show(expense - budget)}`
                : `月预算 ${money(budget)}，剩余 ${show(budget - expense)}`
              : '未设置月预算，可在设置页配置'}
            {excludeReimbursable && (summary?.reimbursableExpenseCents ?? 0) > 0
              ? ` · 不含可报销 ${money(summary!.reimbursableExpenseCents)}`
              : ''}
          </p>}
        </div>

        {budget > 0 && <BudgetRing ratio={budgetRatio} over={overBudget} size={76} />}
      </div>

      <div className="statement-divider grid grid-cols-4 gap-2 border-t pt-3.5">
        {[
          ['日均', summary?.avgDailyExpenseCents ?? 0],
          ['单均', summary?.avgPerTxCents ?? 0],
          ['收入', summary?.incomeCents ?? 0],
          ['结余', summary?.balanceCents ?? 0],
        ].map(([label, value]) => <div key={String(label)} className="min-w-0">
          <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>{label}</small>
          {!summary && isOnline
            ? <div className="skeleton mt-1.5 h-3.5 w-14 rounded-md" aria-hidden="true" />
            : <b className="num-inline mt-0.5 block truncate text-xs font-semibold sm:text-[13px]">{show(Number(value))}</b>}
        </div>)}
      </div>
    </section>

    {reviews.length > 0 && <div className="space-y-2">
      <div className="section-kicker flex items-center justify-between">
        <span>待确认分类（全部月份）</span>
        <span className="text-[var(--danger)]">{reviews.length} 笔</span>
      </div>
      <section className="card ledger-divider !p-0 overflow-hidden" aria-label="待审核流水">
        {reviews.map(tx => <div key={tx.id} className="pb-3">
          {renderRow(tx)}
          <div className="flex flex-wrap gap-1.5 px-4">
            {[...new Set([tx.category, 'food', 'transport', 'shopping', 'sub'])]
              .filter(id => id && id !== 'other')
              .slice(0, 4)
              .map(id => <button key={id} type="button" disabled={!isOnline || !!saving}
                className="rounded-full border border-line bg-[var(--accent-soft)] px-3 py-1 text-xs font-medium text-accent transition-colors hover:border-accent"
                onClick={() => confirmCategory(tx.id, id)}>
                确认为{resolveCategory(id, customCategories).name}
              </button>)}
          </div>
        </div>)}
      </section>
    </div>}

    <div className="space-y-2">
      <div className="relative">
        <Search size={15} aria-hidden="true"
          className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
        <input type="search" name="q" autoComplete="off" spellCheck={false}
          aria-label="搜索流水" placeholder="搜索商户、备注或细项…" value={q}
          onChange={e => setQ(e.target.value)}
          className="w-full rounded-full border border-line bg-card py-2 pl-9 pr-9 text-sm shadow-card transition-colors focus:border-accent" />
        {q && <button type="button" aria-label="清空搜索"
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1 text-muted hover:bg-[var(--card-soft)] hover:text-ink"
          onClick={() => { setQ(''); onClearSearchFilter?.(); }}>
          <X size={14} aria-hidden="true" />
        </button>}
      </div>

      <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5" role="group" aria-label="按流水类型筛选">
        {filterOptions.map(({ key, label }) => {
          const active = type === key;
          const isReimb = key === 'reimbursable';
          const isDebts = key === 'debts';
          const hasReimbPending = isReimb && reimbursePool.balanceCents > 0;
          const hasReimbSurplus = isReimb && reimbursePool.balanceCents < 0;
          const hasDebtReceivable = isDebts && (debtData.receivableCents > 0 || aaPendingTxs.length > 0);
          const hasDebtPayable = isDebts && !hasDebtReceivable && debtData.payableCents > 0;
          const badgeText = hasReimbPending ? '待报' : hasReimbSurplus ? '盈余'
            : hasDebtReceivable ? '待收' : hasDebtPayable ? '待还' : '';
          return <button key={key} type="button" aria-pressed={active} onClick={() => setType(key)}
            className={'inline-flex shrink-0 items-center gap-1 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ' +
              (active
                ? 'border-accent bg-accent text-white'
                : (hasReimbPending || hasDebtReceivable)
                  ? 'border-amber-500/45 bg-amber-500/10 text-ink hover:border-amber-500'
                  : hasReimbSurplus
                    ? 'border-[var(--positive)]/40 bg-[var(--positive-soft)] text-ink'
                    : hasDebtPayable
                      ? 'border-[var(--danger)]/40 bg-[var(--danger-soft)] text-ink'
                      : 'border-line bg-card text-muted hover:border-[var(--border-strong)] hover:text-ink')}>
            <span>{label}</span>
            {badgeText && <span className={'rounded-full px-1.5 text-[10px] font-semibold ' +
              (active
                ? 'bg-white/20 text-white'
                : (hasReimbPending || hasDebtReceivable)
                  ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                  : hasDebtPayable
                    ? 'bg-[var(--danger)]/15 text-[var(--danger)]'
                    : 'bg-[var(--positive)]/15 text-[var(--positive)]')}>
              {badgeText}
            </span>}
          </button>;
        })}
      </div>

      {excludeReimbursable && type !== 'reimbursable' && type !== 'debts' && <div className="flex items-center justify-between gap-2 rounded-2xl border border-line bg-[var(--card-soft)] px-3.5 py-2 text-xs">
        <span className="font-medium text-muted">流水列表已隐藏可报销垫付（仅看个人自付）</span>
        <button type="button" className="shrink-0 font-semibold text-accent hover:underline"
          onClick={() => onExcludeReimbursableChange(false)}>
          显示全部
        </button>
      </div>}

      {categoryFilter && type !== 'reimbursable' && type !== 'debts' && (() => {
        const cat = resolveCategory(categoryFilter, customCategories);
        return <div className="flex items-center justify-between gap-2 rounded-2xl border border-accent/35 bg-[var(--accent-soft)] px-3.5 py-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-ink">
            <CategoryIcon categoryId={cat.id} color={cat.color} emoji={cat.icon} size="xs" />
            <span>当前仅显示分类「{cat.name}」流水</span>
          </span>
          <button type="button" className="inline-flex items-center gap-0.5 font-semibold text-accent hover:underline"
            onClick={() => onClearCategoryFilter?.()}>
            <span>清除</span>
            <X size={13} aria-hidden="true" />
          </button>
        </div>;
      })()}

      {paymentFilter && type !== 'reimbursable' && type !== 'debts' && <div className="flex items-center justify-between gap-2 rounded-2xl border border-accent/35 bg-[var(--accent-soft)] px-3.5 py-2 text-xs">
        <span className="inline-flex items-center gap-1.5 font-medium text-ink">
          <CreditCard size={14} className="text-accent" aria-hidden="true" />
          <span>当前仅显示账户「{paymentFilter}」流水</span>
        </span>
        <button type="button" className="inline-flex items-center gap-0.5 font-semibold text-accent hover:underline"
          onClick={onClearPaymentFilter}>
          <span>清除</span>
          <X size={13} aria-hidden="true" />
        </button>
      </div>}

      {type === 'debts' && <div className="space-y-2.5">
        <section className="card space-y-3 border-accent/30 bg-[var(--accent-soft)]/50 !py-3.5" aria-label="借还与AA往来总账">
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="grid size-9 shrink-0 place-items-center rounded-2xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
                <HandCoins size={17} />
              </span>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-ink">借还 / AA 独立往来账本</div>
                <p className="text-[11px] text-muted">
                  {debtData.activePeopleCount > 0
                    ? `共 ${debtData.activePeopleCount} 位未结清 · 支持分次还款`
                    : '记录朋友借钱、代付或 AA，不冲乱消费分类'}
                </p>
              </div>
            </div>
            <button type="button" disabled={!isOnline}
              onClick={() => setDebtSheetState({ open: true, presetDirection: 'lend' })}
              className="btn-primary inline-flex shrink-0 items-center gap-1 !rounded-full !px-3.5 !py-2 text-xs font-semibold">
              <Plus size={14} aria-hidden="true" />
              <span>记借还</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2 border-t border-line/70 pt-2.5 text-xs">
            <div className="rounded-xl bg-card/80 px-3 py-2">
              <div className="text-[11px] text-muted">待收回（别人欠我）</div>
              <b className="num-inline mt-0.5 block text-sm font-semibold text-amber-700 dark:text-amber-300">
                {money(debtData.receivableCents)}
              </b>
            </div>
            <div className="rounded-xl bg-card/80 px-3 py-2">
              <div className="text-[11px] text-muted">待归还（我欠别人）</div>
              <b className="num-inline mt-0.5 block text-sm font-semibold text-[var(--danger)]">
                {money(debtData.payableCents)}
              </b>
            </div>
          </div>
        </section>

        <div className="segmented grid-cols-2" role="tablist" aria-label="借还明细切换">
          <button type="button" role="tab" aria-selected={debtTab === 'people'}
            className="segmented-item !py-1.5 text-xs" onClick={() => setDebtTab('people')}>
            按人汇总（{debtData.people.length}）
          </button>
          <button type="button" role="tab" aria-selected={debtTab === 'records'}
            className="segmented-item !py-1.5 text-xs" onClick={() => setDebtTab('records')}>
            往来流水（{debtData.records.length}）
          </button>
        </div>
      </div>}

      {type === 'reimbursable' && (() => {
        const { expenseCents, expenseCount, payoutCents, payoutCount, balanceCents } = reimbursePool;
        const isPending = balanceCents > 0;
        const isSurplus = balanceCents < 0;
        return <div className="space-y-2.5">
          <section className={'card space-y-3 !py-3.5 ' +
            (isPending
              ? 'border-amber-500/35 bg-amber-500/8'
              : 'border-[var(--positive)]/35 bg-[var(--positive-soft)]')}
            aria-label="报销池总账">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className={'grid size-9 shrink-0 place-items-center rounded-2xl ' +
                  (isPending
                    ? 'bg-amber-500/15 text-amber-600 dark:text-amber-300'
                    : 'bg-[var(--positive)]/15 text-[var(--positive)]')} aria-hidden="true">
                  <ReceiptText size={17} />
                </span>
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-ink">
                    {isPending ? '尚待报销余额' : isSurplus ? '多报盈余（含补贴/漏记）' : '报销池已结平'}
                  </div>
                  <MoneyDisplay
                    cents={Math.abs(balanceCents)}
                    prefix={isSurplus ? '+' : ''}
                    className={'mt-0.5 text-xl font-bold ' + (isPending ? 'text-ink' : 'text-[var(--positive)]')}
                  />
                </div>
              </div>
              <button type="button" disabled={!isOnline}
                onClick={() => { setEditingPayout(undefined); setPayoutSheetOpen(true); }}
                className="btn-primary inline-flex shrink-0 items-center gap-1 !rounded-full !px-3.5 !py-2 text-xs font-semibold">
                <Plus size={14} aria-hidden="true" />
                <span>登记到账</span>
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2 border-t border-line/70 pt-2.5 text-xs">
              <div className="rounded-xl bg-card/75 px-3 py-2">
                <div className="text-[11px] text-muted">累计垫付（{expenseCount} 笔）</div>
                <b className="num-inline mt-0.5 block text-sm font-semibold text-ink">{money(expenseCents)}</b>
              </div>
              <div className="rounded-xl bg-card/75 px-3 py-2">
                <div className="text-[11px] text-muted">累计到账（{payoutCount} 笔）</div>
                <b className="num-inline mt-0.5 block text-sm font-semibold text-[var(--positive)]">{money(payoutCents)}</b>
              </div>
            </div>

            <p className="text-[11px] text-muted">
              独立报销池总账核算：累计垫付 − 累计到账，不计入月/年收入，也不冲减消费。
            </p>
          </section>

          <div className="segmented grid-cols-2" role="tablist" aria-label="报销池明细切换">
            <button type="button" role="tab" aria-selected={reimburseTab === 'expenses'}
              className="segmented-item !py-1.5 text-xs" onClick={() => setReimburseTab('expenses')}>
              垫付消费（{expenseCount}）
            </button>
            <button type="button" role="tab" aria-selected={reimburseTab === 'payouts'}
              className="segmented-item !py-1.5 text-xs" onClick={() => setReimburseTab('payouts')}>
              到账记录（{payoutCount}）
            </button>
          </div>
        </div>;
      })()}
    </div>

    {type === 'debts' ? (() => {
      const keyword = q.trim().toLowerCase();
      const filteredPeople = keyword
        ? debtData.people.filter(p => p.person.toLowerCase().includes(keyword))
        : debtData.people;
      const filteredRecords = keyword
        ? debtData.records.filter(r =>
            r.person.toLowerCase().includes(keyword) ||
            r.remark.toLowerCase().includes(keyword) ||
            r.payment.toLowerCase().includes(keyword))
        : debtData.records;
      return <div className="space-y-4">
        {debtTab === 'people' ? (filteredPeople.length > 0 ? <section className="card ledger-divider !p-0 overflow-hidden" aria-label="按人借还汇总">
          {filteredPeople.map(p => {
            const owesMe = p.netCents > 0;
            const iOwe = p.netCents < 0;
            return <div key={p.person} className="flex items-center gap-3 px-4 py-3">
              <span className={'grid size-10 shrink-0 place-items-center rounded-2xl text-sm font-bold ' +
                (owesMe ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  : iOwe ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                    : 'bg-[var(--positive-soft)] text-[var(--positive)]')}>
                {p.person.slice(0, 1)}
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <strong className="truncate text-[15px] font-semibold text-ink">{p.person}</strong>
                  <span className="text-[11px] text-muted">{p.count} 笔</span>
                </div>
                <p className="text-xs text-muted">
                  {owesMe ? '对方欠我' : iOwe ? '我欠对方' : '已结清'}
                  {' · '}最近 {dateKey(p.lastAt)}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <MoneyDisplay cents={Math.abs(p.netCents)}
                  className={'text-sm font-bold ' +
                    (owesMe ? 'text-amber-700 dark:text-amber-300'
                      : iOwe ? 'text-[var(--danger)]' : 'text-[var(--positive)]')} />
                {p.netCents !== 0 && isOnline && <button type="button"
                  onClick={() => setDebtSheetState({
                    open: true,
                    presetPerson: p.person,
                    presetDirection: owesMe ? 'repay' : 'return',
                    suggestedAmountCents: Math.abs(p.netCents),
                  })}
                  className="rounded-full border border-accent/40 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-accent hover:border-accent">
                  {owesMe ? '记还款' : '记归还'}
                </button>}
              </div>
            </div>;
          })}
        </section> : <div className="card space-y-3 py-8 text-center">
          <p className="text-muted">
            {!isOnline ? '当前处于离线状态，联网后可查看借还往来'
              : keyword ? '没有找到符合条件的往来对象' : '还没有登记过借还 / AA 往来'}
          </p>
          {isOnline && !keyword && <button type="button" className="btn-primary"
            onClick={() => setDebtSheetState({ open: true, presetDirection: 'lend' })}>
            记第一笔借还
          </button>}
        </div>) : (filteredRecords.length > 0 ? <section className="card ledger-divider !p-0 overflow-hidden" aria-label="借还往来流水">
          {filteredRecords.map(rec => {
            const isOut = rec.direction === 'lend' || rec.direction === 'return';
            return <button key={rec.id} type="button"
              onClick={() => setDebtSheetState({ open: true, record: rec })}
              className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--card-soft)]/70">
              <span className={'grid size-10 shrink-0 place-items-center rounded-2xl text-xs font-bold ' +
                (isOut ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300' : 'bg-[var(--positive-soft)] text-[var(--positive)]')}>
                {rec.direction === 'lend' ? '借出' : rec.direction === 'repay' ? '收回' : rec.direction === 'borrow' ? '借入' : '归还'}
              </span>
              <span className="min-w-0 flex-1 space-y-0.5">
                <strong className="block truncate text-[15px] font-medium text-ink">
                  {rec.person} · {DEBT_DIRECTION_META[rec.direction].short}
                </strong>
                <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
                  <span>{dateKey(rec.occurredAt)}</span>
                  {rec.payment && <span className="rounded-md bg-[var(--card-soft)] px-1.5 py-0.5 text-[11px]">{rec.payment}</span>}
                  {rec.remark && <span className="truncate">{rec.remark}</span>}
                </span>
              </span>
              <span className="shrink-0 text-right">
                <MoneyDisplay cents={rec.amountCents} currency={rec.currency}
                  prefix={rec.direction === 'repay' || rec.direction === 'borrow' ? '+' : '−'}
                  className={'text-[15px] font-semibold ' + (isOut ? 'text-ink' : 'text-[var(--positive)]')}
                  decimalClassName="text-[0.76em] font-medium opacity-70" />
                {formatClock(rec.occurredAt) && <small className="block text-[11px] text-muted">{formatClock(rec.occurredAt)}</small>}
              </span>
            </button>;
          })}
        </section> : <div className="card space-y-3 py-8 text-center">
          <p className="text-muted">{keyword ? '没有找到符合条件的借还流水' : '暂无借还流水记录'}</p>
        </div>)}

        {aaPendingTxs.length > 0 && <div className="space-y-1.5">
          <div className="section-kicker flex items-center justify-between">
            <span>账单中标记的 AA 分摊待收</span>
            <span>{aaPendingTxs.length} 笔</span>
          </div>
          <section className="card ledger-divider !p-0 overflow-hidden" aria-label="AA待收流水">
            {aaPendingTxs.map(tx => <div key={tx.id} className="flex items-center gap-2 pr-3">
              <div className="min-w-0 flex-1">{renderRow(tx)}</div>
              <button type="button" disabled={!isOnline || saving === tx.id}
                onClick={() => void settleAA(tx)}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--positive)]/35 bg-[var(--positive-soft)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--positive)]">
                <CheckCircle2 size={12} aria-hidden="true" />
                <span>{saving === tx.id ? '处理中' : '已结清'}</span>
              </button>
            </div>)}
          </section>
        </div>}
      </div>;
    })() : type === 'reimbursable' && reimburseTab === 'payouts' ? (() => {
      const keyword = q.trim().toLowerCase();
      const filteredPayouts = keyword
        ? reimbursePool.payouts.filter(p =>
            p.remark.toLowerCase().includes(keyword) ||
            p.payment.toLowerCase().includes(keyword) ||
            p.receivedAt.includes(keyword))
        : reimbursePool.payouts;
      if (!filteredPayouts.length) {
        return <div className="card space-y-3 py-8 text-center">
          <p className="text-muted">
            {!isOnline ? '当前处于离线状态，联网后可查看报销到账记录'
              : keyword ? '没有找到符合条件的到账记录' : '还没有登记过报销到账'}
          </p>
          {isOnline && !keyword && <button type="button" className="btn-primary"
            onClick={() => { setEditingPayout(undefined); setPayoutSheetOpen(true); }}>
            登记第一笔报销到账
          </button>}
        </div>;
      }
      return <section className="card ledger-divider !p-0 overflow-hidden" aria-label="报销到账记录">
        {filteredPayouts.map(payout => <button key={payout.id} type="button"
          onClick={() => { setEditingPayout(payout); setPayoutSheetOpen(true); }}
          className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--card-soft)]/70">
          <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-[var(--positive-soft)] text-[var(--positive)]" aria-hidden="true">
            <Wallet size={18} />
          </span>
          <span className="min-w-0 flex-1 space-y-0.5">
            <strong className="block truncate text-[15px] font-medium text-ink">
              {payout.remark || '统一报销到账'}
            </strong>
            <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
              <span>{dateKey(payout.receivedAt)}</span>
              {payout.payment && <span className="rounded-md bg-[var(--card-soft)] px-1.5 py-0.5 text-[11px]">{payout.payment}</span>}
            </span>
          </span>
          <span className="shrink-0 text-right">
            <MoneyDisplay cents={payout.amountCents} currency={payout.currency} prefix="+"
              className="text-[15px] font-semibold text-[var(--positive)]"
              decimalClassName="text-[0.76em] font-medium opacity-70" />
            {formatClock(payout.receivedAt) && <small className="block text-[11px] text-muted">{formatClock(payout.receivedAt)}</small>}
          </span>
        </button>)}
      </section>;
    })() : <>
    <div className="space-y-4">
      {groupByDate(items).map(group => {
        const dayExpense = group.items.reduce((sum, tx) =>
          sum + (tx.type === 'expense' ? tx.amountCents : tx.type === 'refund' ? -tx.amountCents : 0), 0);
        const dayIncome = group.items.reduce((sum, tx) => sum + (tx.type === 'income' ? tx.amountCents : 0), 0);
        return <section className="list-section space-y-1.5" key={group.date}>
          <div className="section-kicker flex items-baseline justify-between gap-2">
            <h2 className="font-sans text-xs font-semibold text-muted">{group.label}</h2>
            <div className="num-inline flex items-center gap-3 text-xs font-medium text-muted">
              {dayIncome > 0 && <span className="text-[var(--positive)]">收 {money(dayIncome)}</span>}
              {dayExpense > 0 && <span>支 {money(dayExpense)}</span>}
            </div>
          </div>
          <div className="card ledger-divider !p-0 overflow-hidden">
            {group.items.map(tx => <div key={tx.id}>{renderRow(tx, true)}</div>)}
          </div>
        </section>;
      })}
    </div>

    {busy ? <LedgerListSkeleton groups={items.length > 0 ? 1 : 2} />
      : failed ? <div className="card space-y-3 text-center">
        <p className="text-muted">流水列表未能加载</p>
        <button type="button" className="btn-secondary" onClick={() => load(items.length, version.current)}>
          重新加载
        </button>
      </div>
      : items.length < total ? <button type="button" className="btn-secondary w-full"
        onClick={() => load(items.length, version.current)}>
        加载更多（已显示 {items.length} / {total} 笔）
      </button>
      : !items.length && <div className="card space-y-3 py-8 text-center">
        <p className="text-muted">
          {!isOnline ? '当前处于离线状态，联网后可查看历史流水' : hasFilter ? '没有找到符合条件的流水' : '这个月还没有记账记录'}
        </p>
        {hasFilter ? <button type="button" className="btn-secondary" onClick={() => { setQ(''); setType(''); onClearPaymentFilter(); onClearCategoryFilter?.(); onClearSearchFilter?.(); }}>
          清除筛选条件
        </button> : <button type="button" className="btn-primary" onClick={() => props.onOpenQuickAdd()}>
          记下第一笔
        </button>}
      </div>}
    </>}

    {payoutSheetOpen && <ReimbursePayoutSheet
      payout={editingPayout}
      pendingBalanceCents={reimbursePool.balanceCents}
      onClose={() => { setPayoutSheetOpen(false); setEditingPayout(undefined); }}
      onChanged={() => { setRetry(n => n + 1); props.onDataChanged(); }}
      onToast={onToast}
    />}

    {debtSheetState.open && <DebtRecordSheet
      record={debtSheetState.record}
      presetPerson={debtSheetState.presetPerson}
      presetDirection={debtSheetState.presetDirection}
      suggestedAmountCents={debtSheetState.suggestedAmountCents}
      knownPeople={debtData.people.map(p => p.person)}
      onClose={() => setDebtSheetState({ open: false })}
      onChanged={() => { setRetry(n => n + 1); props.onDataChanged(); }}
      onToast={onToast}
    />}

    {refundingTx && <EditSheet
      transaction={refundingTx}
      customCategories={customCategories}
      isOnline={isOnline}
      initialRefundMode
      onClose={() => setRefundingTx(undefined)}
      onChanged={() => { setRetry(n => n + 1); props.onDataChanged(); }}
      onToast={onToast}
    />}
  </div>;
}

export default LedgerPage;
