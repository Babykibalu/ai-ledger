import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownWideNarrow, Clock } from 'lucide-react';
import type { CustomCategory, TransactionDTO } from '@shared/types';
import { resolveCategory } from '@shared/categories';
import { listTransactions } from '../api/client';
import { Sheet } from './EditSheet';
import { MoneyDisplay } from './MoneyDisplay';
import { dateKey, formatMoney as money } from '../utils/format';
import { resolveTransactionIcon } from '../utils/icons';

export interface CategoryDetailSheetProps {
  categoryId: string;
  kind?: 'expense' | 'income';
  periodMode: 'month' | 'year';
  periodValue: string;
  customCategories: readonly CustomCategory[];
  excludeReimbursable: boolean;
  onExcludeReimbursableChange: (value: boolean) => void;
  refreshKey: number;
  onSelectTransaction?: (tx: TransactionDTO) => void;
  onClose: () => void;
  onToast: (message: string) => void;
}

type SortBy = 'time' | 'amount';

function formatPeriodTitle(mode: 'month' | 'year', value: string): string {
  if (mode === 'year') return `${value} 年`;
  const [y, m] = value.split('-');
  return `${y} 年 ${Number(m)} 月`;
}

function formatClock(iso: string): string {
  const match = /T(\d{2}:\d{2})/.exec(iso);
  return match ? match[1]! : '';
}

export function CategoryDetailSheet({
  categoryId,
  kind = 'expense',
  periodMode,
  periodValue,
  customCategories,
  excludeReimbursable,
  onExcludeReimbursableChange,
  refreshKey,
  onSelectTransaction,
  onClose,
  onToast,
}: CategoryDetailSheetProps) {
  const isIncome = kind === 'income';
  const cat = resolveCategory(categoryId, customCategories);
  const [items, setItems] = useState<TransactionDTO[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [sortBy, setSortBy] = useState<SortBy>('time');
  const [subFilter, setSubFilter] = useState('');
  const [retry, setRetry] = useState(0);
  const version = useRef(0);
  const toast = useRef(onToast);
  useEffect(() => { toast.current = onToast; }, [onToast]);

  async function fetchPage(offset: number, reqId: number) {
    setLoading(true);
    setFailed(false);
    try {
      const data = await listTransactions({
        ...(periodMode === 'month' ? { month: periodValue } : { year: periodValue }),
        category: categoryId,
        ...(isIncome
          ? { type: 'income' as const }
          : { spendingOnly: true, excludeReimbursable: excludeReimbursable || undefined }),
        limit: 200,
        offset,
      });
      if (reqId !== version.current) return;
      setItems(old => offset ? old.concat(data.items) : data.items);
      setTotal(data.total);
    } catch {
      if (reqId === version.current) {
        setFailed(true);
        toast.current('分类明细加载失败，请重试');
      }
    } finally {
      if (reqId === version.current) setLoading(false);
    }
  }

  useEffect(() => {
    const reqId = ++version.current;
    setItems([]);
    setTotal(0);
    setSubFilter('');
    void fetchPage(0, reqId);
    return () => { version.current++; };
  }, [categoryId, isIncome, periodMode, periodValue, excludeReimbursable, refreshKey, retry]);

  const subcategories = useMemo(() => {
    const map = new Map<string, { label: string; cents: number; count: number }>();
    for (const tx of items) {
      const key = tx.subcategory.trim() || '未分细项';
      const cur = map.get(key) ?? { label: key, cents: 0, count: 0 };
      cur.cents += tx.type === 'refund' ? -tx.amountCents : tx.amountCents;
      cur.count += 1;
      map.set(key, cur);
    }
    return [...map.values()].sort((a, b) => b.cents - a.cents || b.count - a.count);
  }, [items]);

  const visibleItems = useMemo(() => {
    const filtered = subFilter
      ? items.filter(tx => (tx.subcategory.trim() || '未分细项') === subFilter)
      : items;
    if (sortBy === 'amount') {
      return [...filtered].sort((a, b) => b.amountCents - a.amountCents || b.occurredAt.localeCompare(a.occurredAt));
    }
    return filtered;
  }, [items, subFilter, sortBy]);

  const statsSummary = useMemo(() => {
    let expenseCents = 0;
    let expenseCount = 0;
    let refundCents = 0;
    let refundCount = 0;
    let reimbursableCount = 0;
    for (const tx of visibleItems) {
      if (tx.type === 'refund') {
        refundCents += tx.amountCents;
        refundCount += 1;
      } else {
        expenseCents += tx.amountCents;
        expenseCount += 1;
        if (tx.isReimbursable) reimbursableCount += 1;
      }
    }
    return {
      netCents: expenseCents - refundCents,
      expenseCount,
      refundCents,
      refundCount,
      reimbursableCount,
    };
  }, [visibleItems]);

  return <Sheet title={`${cat.icon} ${cat.name} · ${isIncome ? '收入明细' : '支出明细'}`} busy={false} onClose={onClose}>
    <div className="space-y-3 text-sm">
      <div className="inset-surface space-y-2.5 p-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-[11px] text-muted">
              {formatPeriodTitle(periodMode, periodValue)}
              {' · '}
              {subFilter
                ? `「${subFilter}」${isIncome ? '收入' : '净支出'}`
                : isIncome
                  ? '分类总收入'
                  : (excludeReimbursable ? '个人自付净支出' : '分类净支出')}
            </div>
            <MoneyDisplay
              cents={statsSummary.netCents}
              prefix={isIncome ? '+' : ''}
              className={'mt-0.5 text-xl font-bold ' + (isIncome ? 'text-[var(--positive)]' : 'text-ink')}
            />
          </div>
          {!isIncome && <button type="button" aria-pressed={excludeReimbursable}
            onClick={() => onExcludeReimbursableChange(!excludeReimbursable)}
            className={'shrink-0 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ' +
              (excludeReimbursable
                ? 'border-accent bg-accent text-white'
                : 'border-line bg-card text-muted hover:border-accent hover:text-ink')}>
            {excludeReimbursable ? '已剔除可报销' : '剔除可报销'}
          </button>}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          <span>
            {statsSummary.expenseCount} 笔{isIncome ? '收入' : '消费'}
            {!isIncome && statsSummary.refundCount > 0 ? ` · 含 ${statsSummary.refundCount} 笔退款 −${money(statsSummary.refundCents)}` : ''}
            {!isIncome && !excludeReimbursable && statsSummary.reimbursableCount > 0 ? ` · 含 ${statsSummary.reimbursableCount} 笔可报销` : ''}
          </span>
          <div className="inline-flex items-center gap-1 rounded-full border border-line bg-card p-0.5 text-[11px]">
            <button type="button" aria-pressed={sortBy === 'time'}
              onClick={() => setSortBy('time')}
              className={'inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium transition-colors ' +
                (sortBy === 'time' ? 'bg-accent text-white' : 'text-muted hover:text-ink')}>
              <Clock size={11} aria-hidden="true" />
              <span>按时间</span>
            </button>
            <button type="button" aria-pressed={sortBy === 'amount'}
              onClick={() => setSortBy('amount')}
              className={'inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium transition-colors ' +
                (sortBy === 'amount' ? 'bg-accent text-white' : 'text-muted hover:text-ink')}>
              <ArrowDownWideNarrow size={11} aria-hidden="true" />
              <span>按金额</span>
            </button>
          </div>
        </div>

        {subcategories.length >= 2 && <div className="flex gap-1.5 overflow-x-auto pt-0.5" role="group" aria-label="按子细项筛选">
          <button type="button" aria-pressed={!subFilter} onClick={() => setSubFilter('')}
            className={'shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ' +
              (!subFilter ? 'border-accent bg-accent text-white' : 'border-line bg-card text-muted hover:text-ink')}>
            全部（{items.length}）
          </button>
          {subcategories.map(sub => {
            const active = subFilter === sub.label;
            return <button key={sub.label} type="button" aria-pressed={active}
              onClick={() => setSubFilter(old => old === sub.label ? '' : sub.label)}
              className={'shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ' +
                (active ? 'border-accent bg-accent text-white' : 'border-line bg-card text-muted hover:text-ink')}>
              {sub.label} · {money(sub.cents)}
            </button>;
          })}
        </div>}
      </div>

      <div>
        {loading && !items.length ? (
          <p className="py-10 text-center text-xs text-muted" role="status">正在加载明细…</p>
        ) : failed ? (
          <div className="space-y-3 py-8 text-center">
            <p className="text-xs text-muted">加载明细失败</p>
            <button type="button" className="btn-secondary text-xs" onClick={() => setRetry(n => n + 1)}>重试</button>
          </div>
        ) : visibleItems.length === 0 ? (
          <p className="py-10 text-center text-xs text-muted">
            {isIncome
              ? '该周期下暂无收入记录'
              : excludeReimbursable ? '剔除可报销后，该项目暂无自付消费记录' : '该周期下暂无消费记录'}
          </p>
        ) : (
          <div className="ledger-divider rounded-2xl border border-line bg-card">
            {visibleItems.map(tx => {
              const icon = resolveTransactionIcon(tx, cat.icon);
              const isPositive = isIncome || tx.type === 'refund';
              const isRefund = tx.type === 'refund';
              const clock = formatClock(tx.occurredAt);
              const dayStr = periodMode === 'month' ? dateKey(tx.occurredAt).slice(5) : dateKey(tx.occurredAt);
              const showPayment = tx.payment && tx.payment !== '其他';
              const content = <>
                <span className="flex size-9 shrink-0 items-center justify-center rounded-2xl text-base"
                  style={{ backgroundColor: `${cat.color}18`, border: `1px solid ${cat.color}24` }}
                  aria-hidden="true">{icon}</span>
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="flex items-center gap-1.5">
                    <strong className="truncate text-sm font-medium text-ink">
                      {tx.merchant || tx.subcategory || cat.name}
                    </strong>
                    {tx.isReimbursable && <span className="shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-300">
                      可报销
                    </span>}
                    {isRefund && <span className="shrink-0 rounded-md bg-[var(--positive-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--positive)]">
                      退款
                    </span>}
                  </span>
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
                    <span>{dayStr}{clock ? ` ${clock}` : ''}</span>
                    {tx.subcategory && <span>{tx.subcategory}</span>}
                    {showPayment && <span className="rounded-md bg-[var(--card-soft)] px-1.5 py-0.5">{tx.payment}</span>}
                    {tx.remark && tx.remark !== tx.merchant && <span className="truncate">{tx.remark}</span>}
                  </span>
                </span>
                <MoneyDisplay
                  cents={tx.amountCents}
                  currency={tx.currency}
                  prefix={isPositive ? '+' : '−'}
                  className={'shrink-0 text-sm font-semibold ' + (isPositive ? 'text-[var(--positive)]' : 'text-ink')}
                  decimalClassName="text-[0.76em] font-medium opacity-70"
                />
              </>;
              return onSelectTransaction ? <button key={tx.id} type="button"
                onClick={() => onSelectTransaction(tx)}
                className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--card-soft)]/70">
                {content}
              </button> : <div key={tx.id} className="flex items-center gap-3 px-3.5 py-2.5">{content}</div>;
            })}
          </div>
        )}

        {!loading && items.length < total && <button type="button"
          className="btn-secondary mt-3 w-full text-xs"
          onClick={() => void fetchPage(items.length, version.current)}>
          加载更多（已显示 {items.length} / {total} 笔）
        </button>}
      </div>
    </div>
  </Sheet>;
}
