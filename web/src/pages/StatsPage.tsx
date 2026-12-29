import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CalendarSync, ChevronLeft, ChevronRight, CreditCard, Download, Landmark, TrendingUp } from 'lucide-react';
import type {
  AccountsSummaryResponse,
  CategoryBreakdownItem,
  CategoryBudgetProgress,
  CustomCategory,
  DebtPoolSummary,
  LargeExpenseItem,
  PaymentBreakdownItem,
  RecurringRuleDTO,
  ReimbursePoolSummary,
  StatsResponse,
  SubscriptionAlert,
  TopMerchantItem,
  TransactionDTO,
  YearlyStatsResponse,
} from '@shared/types';
import { resolveCategory } from '@shared/categories';
import { exportCsv, exportYearCsv, getAccountsSummary, getStats, getSubscriptions, getYearlyStats, listRecurringRules } from '../api/client';
import { AccountsSheet } from '../components/AccountsSheet';
import { BudgetRing } from '../components/BudgetRing';
import { CategoryDetailSheet } from '../components/CategoryDetailSheet';
import { CategoryIcon } from '../components/CategoryIcon';
import { MoneyDisplay } from '../components/MoneyDisplay';
import { RecurringSheet } from '../components/RecurringSheet';
import { TrendBarChart, TrendLineChart, type TrendPoint } from '../components/TrendLineChart';
import { addMonths, dateKey, formatMoney as money } from '../utils/format';

export interface StatsPageProps {
  month: string;
  onMonthChange: (month: string) => void;
  customCategories: readonly CustomCategory[];
  excludeReimbursable: boolean;
  onExcludeReimbursableChange: (value: boolean) => void;
  onInspectPayment?: (payment: string) => void;
  onSelectTransaction?: (tx: TransactionDTO) => void;
  refreshKey: number;
  onToast: (message: string) => void;
}

type ReportMode = 'month' | 'year';
type FlowMode = 'expense' | 'income';
type StatsSection = 'overview' | 'trend' | 'breakdown';
type MonthChartView = 'dailyLine' | 'weeklyLine' | 'dailyBar';
type YearChartView = 'line' | 'bar';

interface RatioMeta {
  text: string;
  direction: 'up' | 'down' | 'flat';
}

function calcRatio(current: number, previous: number, emptyLabel: string, zeroBothLabel = '均无支出'): RatioMeta {
  if (previous <= 0) {
    if (current <= 0) return { text: zeroBothLabel, direction: 'flat' };
    return { text: emptyLabel, direction: 'flat' };
  }
  const delta = current - previous;
  const pct = (100 * delta / previous).toFixed(1);
  if (delta > 0) return { text: `↑ +${pct}%`, direction: 'up' };
  if (delta < 0) return { text: `↓ ${pct}%`, direction: 'down' };
  return { text: '持平 0.0%', direction: 'flat' };
}

function ratioBadgeStyle(direction: RatioMeta['direction'], positiveWhenUp = false): string {
  if (direction === 'up') {
    return positiveWhenUp
      ? 'bg-[var(--positive-soft)] text-[var(--positive)]'
      : 'bg-[var(--danger-soft)] text-[var(--danger)]';
  }
  if (direction === 'down') {
    return positiveWhenUp
      ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
      : 'bg-[var(--positive-soft)] text-[var(--positive)]';
  }
  return 'bg-card text-muted border border-line';
}

function formatMonthLabel(month: string): string {
  const [y, m] = month.split('-');
  return `${y} 年 ${Number(m)} 月`;
}

function padDailyPoints(stats: StatsResponse, flowMode: FlowMode = 'expense'): TrendPoint[] {
  const byDay = new Map(stats.daily.map(d => [d.day, d]));
  const [y, m] = stats.month.split('-').map(Number) as [number, number];
  const totalDaysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const maxDataDay = stats.daily.reduce((mx, d) => Math.max(mx, Number(d.day.slice(8, 10))), 0);
  const count = Math.max(stats.elapsedDays, maxDataDay, Math.min(totalDaysInMonth, 1));
  const limit = Math.min(totalDaysInMonth, count);
  return Array.from({ length: limit }, (_, idx) => {
    const dayNum = idx + 1;
    const dd = String(dayNum).padStart(2, '0');
    const key = `${stats.month}-${dd}`;
    const row = byDay.get(key);
    return {
      key,
      axisLabel: `${dayNum}日`,
      detailLabel: `${stats.month.slice(5)}-${dd}`,
      valueCents: flowMode === 'income' ? (row?.incomeCents ?? 0) : (row?.expenseCents ?? 0),
      subText: flowMode === 'income'
        ? (row?.expenseCents ? `支出 ${money(row.expenseCents)}` : undefined)
        : (row?.incomeCents ? `收入 ${money(row.incomeCents)}` : undefined),
    };
  });
}

function CompareBar({ current, previous, currentLabel, previousLabel }: {
  current: number; previous: number; currentLabel: string; previousLabel: string;
}) {
  const peak = Math.max(1, current, previous);
  const curW = current > 0 ? Math.max(8, (current / peak) * 100) : 0;
  const prevW = previous > 0 ? Math.max(8, (previous / peak) * 100) : 0;
  return <div className="space-y-1.5 pt-1 text-[11px] text-muted">
    <div className="space-y-1">
      <div className="flex justify-between gap-1">
        <span className="truncate">{currentLabel}</span>
        <span className="num-inline font-medium text-ink">{money(current)}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-card">
        <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: curW + '%' }} />
      </div>
    </div>
    <div className="space-y-1">
      <div className="flex justify-between gap-1">
        <span className="truncate">{previousLabel}</span>
        <span className="num-inline">{money(previous)}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-card">
        <div className="h-full rounded-full bg-muted/40 transition-[width] duration-300" style={{ width: prevW + '%' }} />
      </div>
    </div>
  </div>;
}

function CategoryDonut({
  categories,
  customCategories,
  selected,
  onSelect,
  onInspect,
  title,
  totalLabel = '分类合计',
  emptyText = '暂无正支出记录',
}: {
  categories: readonly CategoryBreakdownItem[];
  customCategories: readonly CustomCategory[];
  selected: string;
  onSelect: (id: string) => void;
  onInspect: (id: string) => void;
  title: string;
  totalLabel?: string;
  emptyText?: string;
}) {
  const total = categories.reduce((sum, item) => sum + Math.max(0, item.amountCents), 0);
  let offset = 0;
  const slices = categories.map(item => {
    const share = total ? Math.max(0, item.amountCents) / total * 100 : 0;
    const start = offset;
    offset += share;
    return { ...item, ...resolveCategory(item.category, customCategories), share, start };
  });
  const focus = slices.find(item => item.category === selected);
  const count = slices.reduce((sum, item) => sum + item.count, 0);

  return <section className="card space-y-4">
    <div className="flex items-center justify-between gap-2">
      <h2 className="text-base font-semibold">{title}</h2>
      {slices.length > 0 && <span className="text-[11px] text-muted">点项目看明细</span>}
    </div>
    {total > 0 ? <div className="relative mx-auto size-44">
      <svg viewBox="0 0 120 120" className="size-full -rotate-90" aria-hidden="true">
        {slices.filter(item => item.share > 0).map(item =>
          <circle key={item.category} cx="60" cy="60" r="46" fill="none" pathLength="100"
            stroke={item.color} strokeWidth={focus === item ? 17 : 12}
            strokeDasharray={item.share + ' 100'} strokeDashoffset={-item.start}
            opacity={!focus || focus === item ? 1 : 0.25} className="cursor-pointer transition-[stroke-width,opacity] duration-150"
            onClick={() => {
              if (selected === item.category) onInspect(item.category);
              else onSelect(item.category);
            }}>
            <title>{item.name} {item.share.toFixed(1)}%</title>
          </circle>)}
      </svg>
      <div aria-live="polite" className="pointer-events-none absolute inset-9 grid content-center text-center">
        <span className="truncate text-[11px] text-muted">{focus?.name ?? totalLabel}</span>
        <MoneyDisplay cents={focus?.amountCents ?? total} className="mt-0.5 justify-center text-base font-semibold" />
        <small className="text-[11px] text-muted">{focus ? `${focus.count} 笔 · 再点看明细` : `${count} 笔`}</small>
      </div>
    </div> : <p className="text-muted">{emptyText}</p>}

    <div className="space-y-1.5">
      {slices.map(item => <button key={item.category} type="button"
        className="block w-full space-y-1.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--card-soft)]"
        onClick={() => onInspect(item.category)}>
        <div className="flex items-center gap-2">
          <CategoryIcon categoryId={item.category} color={item.color} emoji={item.icon} size="xs" />
          <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
          <span className="shrink-0 text-xs text-muted">{item.count} 笔</span>
          <span className="num-inline w-11 shrink-0 text-right text-xs text-muted">{item.share.toFixed(1)}%</span>
          <b className="num-inline min-w-[70px] shrink-0 text-right font-semibold">{money(item.amountCents)}</b>
          <ChevronRight size={14} className="shrink-0 text-muted" aria-hidden="true" />
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-[var(--card-soft)]">
          <div className="h-full rounded-full transition-[width] duration-300"
            style={{ width: Math.max(2, item.share) + '%', background: item.color }} />
        </div>
      </button>)}
    </div>
  </section>;
}

function NetWorthStripCard({
  accounts,
  onOpen,
}: {
  accounts?: AccountsSummaryResponse;
  onOpen: () => void;
}) {
  const activeCount = (accounts?.items ?? []).filter(a => !a.archived).length;
  return <button type="button" onClick={onOpen}
    className="card flex w-full items-center justify-between gap-3 !py-3 text-left transition-colors hover:border-accent/50">
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="grid size-9 shrink-0 place-items-center rounded-2xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
        <Landmark size={17} />
      </span>
      <div className="min-w-0 space-y-0.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
          <span>云端净资产</span>
          {activeCount > 0 && <span className="rounded-md bg-[var(--card-soft)] px-1.5 py-0.5 text-[10px] font-medium text-muted">
            {activeCount} 个账户
          </span>}
        </div>
        <div className="truncate text-[11px] text-muted">
          {accounts && activeCount > 0
            ? `总资产 ${money(accounts.totalAssetsCents)} · 负债 ${money(accounts.totalLiabilitiesCents)}`
            : '点此同步历史流水账户，实时掌握各卡余额'}
        </div>
      </div>
    </div>
    <div className="flex shrink-0 items-center gap-1.5">
      {accounts && activeCount > 0
        ? <MoneyDisplay cents={accounts.netWorthCents}
            className={'text-sm font-bold ' + (accounts.netWorthCents < 0 ? 'text-[var(--danger)]' : 'text-ink')}
            decimalClassName="text-[0.76em] font-medium opacity-70" />
        : <span className="text-xs font-semibold text-accent">去开启</span>}
      <ChevronRight size={15} className="text-muted" aria-hidden="true" />
    </div>
  </button>;
}

function CategoryBudgetsCard({
  budgets,
  customCategories,
  onInspect,
}: {
  budgets?: readonly CategoryBudgetProgress[];
  customCategories: readonly CustomCategory[];
  onInspect: (categoryId: string) => void;
}) {
  if (!budgets || budgets.length === 0) return null;
  return <section className="card space-y-3" aria-label="分类子预算进度">
    <div className="flex items-center justify-between gap-2">
      <h2 className="text-base font-semibold">分类子预算</h2>
      <span className="text-[11px] text-muted">共 {budgets.length} 项 · 点分类查明细</span>
    </div>
    <div className="space-y-2.5">
      {budgets.map(item => {
        const cat = resolveCategory(item.categoryId, customCategories);
        const pct = Math.min(100, Math.max(0, item.ratio * 100));
        const warn = !item.overBudget && item.ratio >= 0.85;
        const barColor = item.overBudget ? 'var(--danger)' : warn ? '#f59e0b' : cat.color;
        return <button key={item.categoryId} type="button"
          onClick={() => onInspect(item.categoryId)}
          className="block w-full space-y-1.5 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-[var(--card-soft)]">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-2">
              <CategoryIcon categoryId={cat.id} color={cat.color} emoji={cat.icon} size="xs" />
              <strong className="truncate text-xs font-semibold text-ink">{cat.name}</strong>
              {item.overBudget && <span className="shrink-0 rounded-full bg-[var(--danger-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--danger)]">
                超支 {money(item.spentCents - item.monthlyBudgetCents)}
              </span>}
            </span>
            <span className="num-inline shrink-0 text-xs">
              <b className={item.overBudget ? 'font-semibold text-[var(--danger)]' : 'font-semibold text-ink'}>
                {money(item.spentCents)}
              </b>
              <span className="text-muted"> / {money(item.monthlyBudgetCents)}</span>
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-[var(--card-soft)]">
            <div className="h-full rounded-full transition-[width] duration-300"
              style={{ width: `${Math.max(item.spentCents > 0 ? 3 : 0, pct)}%`, backgroundColor: barColor }} />
          </div>
        </button>;
      })}
    </div>
  </section>;
}

function RecurringStripCard({
  rules,
  onOpen,
}: {
  rules: readonly RecurringRuleDTO[];
  onOpen: () => void;
}) {
  const active = rules.filter(r => r.active);
  const estMonthly = active.reduce((sum, r) => {
    if (r.type !== 'expense') return sum;
    if (r.frequency === 'monthly') return sum + r.amountCents;
    if (r.frequency === 'weekly') return sum + Math.round((r.amountCents * 52) / 12);
    return sum + Math.round(r.amountCents / 12);
  }, 0);
  return <button type="button" onClick={onOpen}
    className="card flex w-full items-center justify-between gap-3 !py-3 text-left transition-colors hover:border-accent/50">
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="grid size-9 shrink-0 place-items-center rounded-2xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
        <CalendarSync size={17} />
      </span>
      <div className="min-w-0 space-y-0.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
          <span>固定账单与分期</span>
          {active.length > 0 && <span className="rounded-md bg-[var(--card-soft)] px-1.5 py-0.5 text-[10px] font-medium text-muted">
            {active.length} 条启用
          </span>}
        </div>
        <div className="truncate text-[11px] text-muted">
          {active.length > 0
            ? `月均固定支出估算 ${money(estMonthly)} · 到期自动记账`
            : '设置房租、订阅会员或分期免息，每日自动入账'}
        </div>
      </div>
    </div>
    <div className="flex shrink-0 items-center gap-1 text-xs font-semibold text-accent">
      <span>管理</span>
      <ChevronRight size={15} className="text-muted" aria-hidden="true" />
    </div>
  </button>;
}

function ReimbursePoolCard({ pool }: { pool?: ReimbursePoolSummary }) {
  if (!pool || (pool.expenseCount === 0 && pool.payoutCount === 0)) return null;
  const isPending = pool.balanceCents > 0;
  const isSurplus = pool.balanceCents < 0;
  return <section className={'card flex items-center justify-between gap-3 !py-3 ' +
    (isPending ? 'border-amber-500/35 bg-amber-500/8' : 'border-[var(--positive)]/30 bg-[var(--positive-soft)]')}
    aria-label="报销池总账状态">
    <div className="min-w-0 space-y-0.5">
      <div className="text-xs font-semibold text-ink">
        报销池总账（{isPending ? '尚待报销' : isSurplus ? '多报盈余' : '已结平'}）
      </div>
      <div className="text-[11px] text-muted">
        累计垫付 {money(pool.expenseCents)} · 已到账 {money(pool.payoutCents)}（不计入月/年收支）
      </div>
    </div>
    <b className={'num-inline shrink-0 text-sm font-bold ' + (isPending ? 'text-amber-700 dark:text-amber-300' : 'text-[var(--positive)]')}>
      {isSurplus ? `+${money(-pool.balanceCents)}` : money(Math.max(0, pool.balanceCents))}
    </b>
  </section>;
}

function DebtPoolCard({ debt }: { debt?: DebtPoolSummary }) {
  if (!debt || (debt.receivableCents === 0 && debt.payableCents === 0)) return null;
  return <section className="card flex items-center justify-between gap-3 border-accent/30 bg-[var(--accent-soft)]/50 !py-3"
    aria-label="借还往来总账">
    <div className="min-w-0 space-y-0.5">
      <div className="text-xs font-semibold text-ink">
        借还 / AA 独立往来（{debt.activePeopleCount} 位未结清）
      </div>
      <div className="text-[11px] text-muted">
        待收回 {money(debt.receivableCents)} · 待归还 {money(debt.payableCents)}（不计入月/年收支）
      </div>
    </div>
    <div className="shrink-0 text-right">
      {debt.receivableCents > 0 && <b className="num-inline block text-xs font-bold text-amber-700 dark:text-amber-300">
        待收 {money(debt.receivableCents)}
      </b>}
      {debt.payableCents > 0 && <b className="num-inline block text-xs font-bold text-[var(--danger)]">
        待还 {money(debt.payableCents)}
      </b>}
    </div>
  </section>;
}

const PAYMENT_PALETTE = ['#2563EB', '#0EA5E9', '#10B981', '#F59E0B', '#8B5CF6', '#EC4899', '#64748B'];

function PaymentBreakdownCard({
  title,
  items,
  flowMode = 'expense',
  onInspectPayment,
}: {
  title: string;
  items: readonly PaymentBreakdownItem[];
  flowMode?: FlowMode;
  onInspectPayment?: (payment: string) => void;
}) {
  const isIncome = flowMode === 'income';
  const rows = items
    .map(p => ({
      payment: p.payment,
      amountCents: isIncome ? p.incomeCents : p.expenseCents,
      count: isIncome ? (p.incomeCount ?? 0) : p.count,
    }))
    .filter(p => p.amountCents > 0)
    .sort((a, b) => b.amountCents - a.amountCents);
  const total = rows.reduce((sum, p) => sum + p.amountCents, 0);
  if (!rows.length) return null;
  return <section className="card space-y-3">
    <div className="flex items-center justify-between gap-2">
      <h2 className="flex items-center gap-1.5 text-base font-semibold">
        <CreditCard size={16} className="text-accent" aria-hidden="true" />
        <span>{title}</span>
      </h2>
      {onInspectPayment && <span className="text-[11px] text-muted">点账户看明细</span>}
    </div>
    <div className="space-y-2">
      {rows.map((item, idx) => {
        const share = total > 0 ? (item.amountCents / total) * 100 : 0;
        const color = PAYMENT_PALETTE[idx % PAYMENT_PALETTE.length]!;
        const inner = <>
          <div className="flex items-center gap-2">
            <span className="size-2.5 shrink-0 rounded-full" style={{ background: color }} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate font-medium">{item.payment}</span>
            {item.count > 0 && <span className="shrink-0 text-xs text-muted">{item.count} 笔</span>}
            <span className="num-inline w-11 shrink-0 text-right text-xs text-muted">{share.toFixed(1)}%</span>
            <b className="num-inline min-w-[70px] shrink-0 text-right font-semibold">{money(item.amountCents)}</b>
            {onInspectPayment && <ChevronRight size={14} className="shrink-0 text-muted" aria-hidden="true" />}
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-[var(--card-soft)]">
            <div className="h-full rounded-full transition-[width] duration-300"
              style={{ width: Math.max(2, share) + '%', background: color }} />
          </div>
        </>;
        return onInspectPayment ? <button key={item.payment} type="button"
          onClick={() => onInspectPayment(item.payment)}
          className="block w-full space-y-1.5 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-[var(--card-soft)]">
          {inner}
        </button> : <div key={item.payment} className="space-y-1.5 px-1 py-1">{inner}</div>;
      })}
    </div>
  </section>;
}

function ForecastAndAnomalyCard({
  stats,
  customCategories,
}: {
  stats: StatsResponse;
  customCategories: readonly CustomCategory[];
}) {
  const [y, m] = stats.month.split('-').map(Number) as [number, number];
  const totalDays = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const showForecast = stats.elapsedDays > 0 && stats.elapsedDays < totalDays && stats.expenseCents > 0;
  const projectedCents = showForecast ? Math.round((stats.expenseCents / stats.elapsedDays) * totalDays) : 0;
  const threshold = Math.max(20000, Math.round(stats.avgPerTxCents * 2.5));
  const anomalies: LargeExpenseItem[] = (stats.topExpenses ?? []).filter(item => item.amountCents >= threshold);

  if (!showForecast && !anomalies.length) return null;

  return <section className="card space-y-3" aria-label="月末消费预测与大额提醒">
    {showForecast && <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <TrendingUp size={15} className="text-accent" aria-hidden="true" />
          <span>月末消费预测</span>
        </h2>
        {stats.budgetCents > 0 && <span className={'num-inline rounded-full px-2 py-0.5 text-[11px] font-semibold ' +
          (projectedCents > stats.budgetCents
            ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
            : 'bg-[var(--positive-soft)] text-[var(--positive)]')}>
          {projectedCents > stats.budgetCents
            ? `预计超支 ${money(projectedCents - stats.budgetCents)}`
            : `预计结余 ${money(stats.budgetCents - projectedCents)}`}
        </span>}
      </div>
      <div className="inset-surface flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
        <span className="text-muted">
          已过 {stats.elapsedDays}/{totalDays} 天 · 日均 {money(stats.avgDailyExpenseCents)}
        </span>
        <span className="shrink-0 font-medium text-ink">
          预计月底 <b className="num-inline text-sm font-bold">{money(projectedCents)}</b>
        </span>
      </div>
    </div>}

    {anomalies.length > 0 && <div className={'space-y-2 ' + (showForecast ? 'border-t border-line pt-3' : '')}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <AlertTriangle size={14} className="text-amber-500" aria-hidden="true" />
          <span>大额支出提醒</span>
        </h3>
        <span className="text-[11px] text-muted">高于单均 2.5 倍</span>
      </div>
      <div className="ledger-divider">
        {anomalies.map(item => {
          const cat = resolveCategory(item.category, customCategories);
          const ratio = stats.avgPerTxCents > 0 ? (item.amountCents / stats.avgPerTxCents).toFixed(1) : null;
          return <div key={item.id} className="flex items-center gap-2.5 py-2 first:pt-0 last:pb-0">
            <CategoryIcon categoryId={item.category} color={cat.color} emoji={cat.icon} size="sm" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <strong className="truncate text-xs font-semibold text-ink">{item.merchant || cat.name}</strong>
                {ratio && <span className="shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                  单均 {ratio}x
                </span>}
              </div>
              <div className="text-[11px] text-muted">
                {dateKey(item.occurredAt)} · {cat.name}{item.payment ? ` · ${item.payment}` : ''}
              </div>
            </div>
            <b className="num-inline shrink-0 text-sm font-semibold text-ink">{money(item.amountCents)}</b>
          </div>;
        })}
      </div>
    </div>}
  </section>;
}

function TopMerchantsCard({ title, items }: { title: string; items: readonly TopMerchantItem[] }) {
  const merchants = [...items].sort((a, b) => b.amountCents - a.amountCents || b.count - a.count);
  return <section className="card space-y-3">
    <h2 className="text-base font-semibold">{title}</h2>
    {!merchants.length && <p className="text-muted">暂无商户消费记录</p>}
    <div className="ledger-divider">
      {merchants.map((item, index) => <div key={item.merchant + '-' + index} className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0">
        <span className={'num-inline grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold ' +
          (index < 3 ? 'bg-[var(--accent-soft)] text-accent' : 'bg-[var(--card-soft)] text-muted')}>
          {index + 1}
        </span>
        <span className="min-w-0 flex-1 truncate font-medium">{item.merchant || '未命名商户'}</span>
        <span className="shrink-0 text-xs text-muted">{item.count} 笔</span>
        <b className="num-inline shrink-0 font-semibold">{money(item.amountCents)}</b>
      </div>)}
    </div>
  </section>;
}

export function StatsPage({
  month,
  onMonthChange,
  customCategories,
  excludeReimbursable,
  onExcludeReimbursableChange,
  onInspectPayment,
  onSelectTransaction,
  refreshKey,
  onToast,
}: StatsPageProps) {
  const [mode, setMode] = useState<ReportMode>('month');
  const [flowMode, setFlowMode] = useState<FlowMode>('expense');
  const [section, setSection] = useState<StatsSection>('overview');
  const [monthChartView, setMonthChartView] = useState<MonthChartView>('dailyLine');
  const [yearChartView, setYearChartView] = useState<YearChartView>('line');
  const [year, setYear] = useState(() => month.slice(0, 4));
  const [stats, setStats] = useState<StatsResponse>();
  const [yearly, setYearly] = useState<YearlyStatsResponse>();
  const [accounts, setAccounts] = useState<AccountsSummaryResponse>();
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [recurringRules, setRecurringRules] = useState<RecurringRuleDTO[]>([]);
  const [recurringOpen, setRecurringOpen] = useState(false);
  const [alerts, setAlerts] = useState<SubscriptionAlert[]>([]);
  const [selected, setSelected] = useState('');
  const [detailCategory, setDetailCategory] = useState('');
  const [exporting, setExporting] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const toast = useRef(onToast);
  useEffect(() => { toast.current = onToast; }, [onToast]);

  useEffect(() => {
    setYear(month.slice(0, 4));
  }, [month]);

  useEffect(() => {
    let active = true;
    getAccountsSummary().then(data => { if (active) setAccounts(data); }).catch(() => {});
    listRecurringRules().then(({ items }) => { if (active) setRecurringRules(items); }).catch(() => {});
    return () => { active = false; };
  }, [refreshKey, retry]);

  useEffect(() => {
    let active = true;
    setSelected('');
    setFailed(false);
    if (mode === 'month') {
      setStats(undefined);
      setAlerts([]);
      getStats(month, excludeReimbursable).then(data => { if (active) setStats(data); }).catch(() => {
        if (active) {
          setFailed(true);
          toast.current('月度统计加载失败，请重试');
        }
      });
      getSubscriptions().then(data => { if (active) setAlerts(data.items); })
        .catch(() => { if (active) toast.current('订阅提醒暂未同步，已显示月度统计'); });
    } else {
      setYearly(undefined);
      getYearlyStats(year, excludeReimbursable).then(data => { if (active) setYearly(data); }).catch(() => {
        if (active) {
          setFailed(true);
          toast.current('年度统计加载失败，请重试');
        }
      });
    }
    return () => { active = false; };
  }, [mode, month, year, excludeReimbursable, refreshKey, retry]);

  async function download() {
    setExporting(true);
    try {
      if (mode === 'year') await exportYearCsv(year);
      else await exportCsv(month);
    } catch {
      onToast('CSV 导出失败，请检查网络后重试');
    } finally {
      setExporting(false);
    }
  }

  const shiftYear = (delta: number) => setYear(old => String(Math.max(1970, Number(old) + delta)).padStart(4, '0'));
  const toggleCategory = (id: string) => setSelected(old => old === id ? '' : id);

  const topBar = <header className="space-y-3">
    <div className="flex items-center justify-between gap-3">
      <h1 className="text-xl font-semibold tracking-tight">财务报表</h1>
      <div className="segmented min-w-[152px] grid-cols-2" role="tablist" aria-label="报表周期">
        {([['month', '月报表'], ['year', '年报表']] as const).map(([key, label]) =>
          <button key={key} type="button" role="tab" aria-selected={mode === key}
            className="segmented-item !py-1.5" onClick={() => setMode(key)}>
            {label}
          </button>)}
      </div>
    </div>

    <div className="flex items-center justify-between gap-2">
      {mode === 'month' ? <div className="flex items-center gap-2">
        <button type="button" className="btn-icon" aria-label="上个月"
          onClick={() => onMonthChange(addMonths(month, -1))}>
          <ChevronLeft size={17} aria-hidden="true" />
        </button>
        <span className="min-w-[104px] text-center text-base font-semibold">{formatMonthLabel(month)}</span>
        <button type="button" className="btn-icon" aria-label="下个月"
          onClick={() => onMonthChange(addMonths(month, 1))}>
          <ChevronRight size={17} aria-hidden="true" />
        </button>
      </div> : <div className="flex items-center gap-2">
        <button type="button" className="btn-icon" aria-label="上一年" onClick={() => shiftYear(-1)}>
          <ChevronLeft size={17} aria-hidden="true" />
        </button>
        <span className="min-w-[78px] text-center text-base font-semibold">{year} 年</span>
        <button type="button" className="btn-icon" aria-label="下一年" onClick={() => shiftYear(1)}>
          <ChevronRight size={17} aria-hidden="true" />
        </button>
      </div>}

      <div className="flex items-center gap-1.5">
        {flowMode === 'expense' && <button type="button" aria-pressed={excludeReimbursable}
          onClick={() => onExcludeReimbursableChange(!excludeReimbursable)}
          className={'rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ' +
            (excludeReimbursable
              ? 'border-accent bg-accent text-white'
              : 'border-line bg-card text-muted hover:border-accent hover:text-ink')}>
          {excludeReimbursable ? '个人自付' : '含可报销'}
        </button>}
        <button type="button" className="btn-secondary inline-flex items-center gap-1.5 !rounded-full !px-3 !py-1.5 text-xs font-medium"
          disabled={exporting} onClick={download}>
          <Download size={13} aria-hidden="true" />
          <span>{exporting ? '导出中…' : 'CSV'}</span>
        </button>
      </div>
    </div>

    <div className="segmented grid-cols-2" role="tablist" aria-label="收支维度切换">
      {([['expense', '支出统计'], ['income', '收入统计']] as const).map(([key, label]) =>
        <button key={key} type="button" role="tab" aria-selected={flowMode === key}
          className="segmented-item !py-1.5 text-xs"
          onClick={() => { setFlowMode(key); setSelected(''); setDetailCategory(''); }}>
          {label}
        </button>)}
    </div>

    <div className="segmented grid-cols-3" role="tablist" aria-label="报表分栏">
      {([['overview', '概览'], ['trend', '趋势'], ['breakdown', '构成']] as const).map(([key, label]) =>
        <button key={key} type="button" role="tab" aria-selected={section === key}
          className="segmented-item !py-1.5 text-xs"
          onClick={() => setSection(key)}>
          {label}
        </button>)}
    </div>
  </header>;

  if (mode === 'year') {
    if (!yearly || yearly.year !== year) return <div className="space-y-4">
      {topBar}
      {failed ? <div className="card space-y-3 text-center">
        <p className="text-muted">年度统计未能加载</p>
        <button type="button" className="btn-secondary" onClick={() => setRetry(n => n + 1)}>重新加载</button>
      </div> : <p className="py-8 text-center text-xs text-muted" role="status">正在汇总年报…</p>}
    </div>;

    const isIncome = flowMode === 'income';
    const yearTotalCents = isIncome ? yearly.incomeCents : yearly.expenseCents;
    const yearIncomeCount = yearly.incomeCount ?? yearly.monthly.reduce((sum, m) => sum + (m.incomeCount ?? 0), 0);
    const yearActiveIncomeMonths = yearly.monthly.filter(m => m.incomeCents > 0).length;
    const avgMonthlyIncomeCents = yearActiveIncomeMonths > 0 ? Math.round(yearly.incomeCents / yearActiveIncomeMonths) : 0;
    const avgPerIncomeCents = yearIncomeCount > 0 ? Math.round(yearly.incomeCents / yearIncomeCount) : 0;
    const yoy = isIncome
      ? calcRatio(yearly.incomeCents, yearly.prevYearIncomeCents ?? 0, '去年无收入', '均无收入')
      : calcRatio(yearly.expenseCents, yearly.prevYearExpenseCents, '去年无正支出');
    const getMonthVal = (m: typeof yearly.monthly[number]) => isIncome ? m.incomeCents : m.expenseCents;
    const yearPoints: TrendPoint[] = yearly.monthly.map((m, idx) => ({
      key: m.month,
      axisLabel: `${idx + 1}月`,
      detailLabel: `${year} 年 ${idx + 1} 月`,
      valueCents: getMonthVal(m),
      subText: isIncome
        ? ((m.incomeCount ?? 0) > 0 ? `${m.incomeCount} 笔入账` : m.incomeCents > 0 ? '有收入' : '无收入')
        : (m.count > 0 ? `${m.count} 笔` : '无消费'),
    }));

    return <div className="space-y-4 text-sm">
      {topBar}
      {section === 'overview' && <>
        <section className="statement-card space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium" style={{ color: 'var(--statement-sub)' }}>
                  {isIncome
                    ? `${year} 年总收入`
                    : `${year} 年${excludeReimbursable ? '个人自付' : '总支出'}`}
                </span>
                <span className="rounded-full px-2 py-0.5 text-[11px] font-semibold"
                  style={{ background: 'var(--statement-pill-bg)', color: 'var(--statement-pill-text)' }}>
                  同比 {yoy.text}
                </span>
              </div>
              <MoneyDisplay cents={yearTotalCents} className="text-[38px] font-bold leading-none sm:text-[42px]" />
              <p className="text-xs" style={{ color: 'var(--statement-sub)' }}>
                {isIncome
                  ? `共 ${yearIncomeCount} 笔入账 · 全年支出 ${money(yearly.expenseCents)}`
                  : <>
                    共 {yearly.expenseCount} 笔消费
                    {yearly.budgetCents > 0 ? `，年度预算 ${money(yearly.budgetCents)}` : ''}
                    {excludeReimbursable && yearly.reimbursableExpenseCents > 0
                      ? ` · 已剔除可报销 ${money(yearly.reimbursableExpenseCents)}`
                      : ''}
                  </>}
              </p>
            </div>
            {!isIncome && yearly.budgetCents > 0 && <BudgetRing ratio={yearly.budgetUsedRatio} over={yearly.budgetUsedRatio > 1} size={76} />}
          </div>

          {isIncome ? <div className="statement-divider grid grid-cols-2 gap-3 border-t pt-3.5 sm:grid-cols-4">
            <div>
              <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>月均收入</small>
              <b className="num-inline mt-0.5 block text-sm font-semibold">{money(avgMonthlyIncomeCents)}</b>
              <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>
                {yearActiveIncomeMonths > 0 ? `有收入 ${yearActiveIncomeMonths} 月` : '暂无收入'}
              </small>
            </div>
            <div>
              <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>笔均收入</small>
              <b className="num-inline mt-0.5 block text-sm font-semibold">{money(avgPerIncomeCents)}</b>
              <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>每笔平均</small>
            </div>
            <div>
              <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>全年支出</small>
              <b className="num-inline mt-0.5 block text-sm font-semibold">{money(yearly.expenseCents)}</b>
              <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>{yearly.expenseCount} 笔</small>
            </div>
            <div>
              <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>全年结余</small>
              <b className="num-inline mt-0.5 block text-sm font-semibold">{money(yearly.balanceCents)}</b>
              <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>收支差额</small>
            </div>
          </div> : <div className="statement-divider grid grid-cols-2 gap-3 border-t pt-3.5 sm:grid-cols-4">
            <div>
              <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>日均支出</small>
              <b className="num-inline mt-0.5 block text-sm font-semibold">{money(yearly.avgDailyExpenseCents)}</b>
              <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>
                {yearly.elapsedDays > 0 ? `已过 ${yearly.elapsedDays} 天` : '暂无天数'}
              </small>
            </div>
            <div>
              <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>单均支出</small>
              <b className="num-inline mt-0.5 block text-sm font-semibold">{money(yearly.avgPerTxCents)}</b>
              <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>每笔平均</small>
            </div>
            <div>
              <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>月均支出</small>
              <b className="num-inline mt-0.5 block text-sm font-semibold">{money(yearly.avgMonthlyExpenseCents)}</b>
              <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>
                {yearly.activeMonths > 0 ? `有消费 ${yearly.activeMonths} 月` : '暂无消费'}
              </small>
            </div>
            <div>
              <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>全年结余</small>
              <b className="num-inline mt-0.5 block text-sm font-semibold">{money(yearly.balanceCents)}</b>
              <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>收 {money(yearly.incomeCents)}</small>
            </div>
          </div>}
        </section>

        <NetWorthStripCard accounts={accounts} onOpen={() => setAccountsOpen(true)} />
        <RecurringStripCard rules={recurringRules} onOpen={() => setRecurringOpen(true)} />
      </>}

      {section === 'trend' && <>
        <section className="card space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold">年度同比与均值</h2>
            <span className={'num-inline rounded-full px-2 py-0.5 text-[11px] font-semibold ' + ratioBadgeStyle(yoy.direction, isIncome)}>
              同比 {yoy.text}
            </span>
          </div>
          <CompareBar
            current={yearTotalCents}
            previous={isIncome ? (yearly.prevYearIncomeCents ?? 0) : yearly.prevYearExpenseCents}
            currentLabel={`${year} 年`}
            previousLabel={`${Number(year) - 1} 年`}
          />
        </section>

        <section className="card space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold">1–12 月{isIncome ? '收入' : '支出'}趋势</h2>
            <div className="segmented grid-cols-2" role="group" aria-label="年报图表样式">
              {([['line', '折线图'], ['bar', '柱状图']] as const).map(([key, label]) =>
                <button key={key} type="button" className="segmented-item !px-3 !py-1 text-xs"
                  aria-pressed={yearChartView === key} onClick={() => setYearChartView(key)}>
                  {label}
                </button>)}
            </div>
          </div>
          {yearTotalCents > 0 ? <>
            {yearChartView === 'line' ? <TrendLineChart
              points={yearPoints}
              avgCents={isIncome ? avgMonthlyIncomeCents : yearly.avgMonthlyExpenseCents}
              avgLabel="月均"
              actionLabel="查看当月"
              onAction={pt => { onMonthChange(pt.key); setMode('month'); }}
              ariaLabel={`${year}年各月${isIncome ? '收入' : '支出'}折线图`}
            /> : <TrendBarChart
              points={yearPoints}
              actionLabel="查看当月"
              onAction={pt => { onMonthChange(pt.key); setMode('month'); }}
              ariaLabel={`${year}年各月${isIncome ? '收入' : '支出'}柱状图`}
            />}
            <div className="ledger-divider pt-1">
              {yearly.monthly.filter(m => isIncome ? m.incomeCents > 0 : (m.expenseCents > 0 || m.incomeCents > 0)).map(item => {
                const mNum = Number(item.month.slice(5));
                return <button key={item.month} type="button"
                  className="flex w-full items-center justify-between rounded-xl px-1.5 py-2.5 text-left transition-colors hover:bg-[var(--card-soft)]"
                  onClick={() => { onMonthChange(item.month); setMode('month'); }}>
                  <span className="font-medium">
                    {mNum} 月 <small className="ml-1 text-muted">{isIncome ? `${item.incomeCount ?? 0} 笔` : `${item.count} 笔`}</small>
                  </span>
                  <span className="flex items-center gap-2.5">
                    {isIncome
                      ? <>
                        {item.expenseCents > 0 && <small className="text-muted">支 {money(item.expenseCents)}</small>}
                        <b className="num-inline font-semibold text-[var(--positive)]">+{money(item.incomeCents)}</b>
                      </>
                      : <>
                        {item.incomeCents > 0 && <small className="text-[var(--positive)]">收 {money(item.incomeCents)}</small>}
                        <b className="num-inline font-semibold">{money(item.expenseCents)}</b>
                      </>}
                    <ChevronRight size={15} className="text-muted" aria-hidden="true" />
                  </span>
                </button>;
              })}
            </div>
          </> : <p className="text-muted">{year} 年暂无{isIncome ? '收入' : '消费'}记录</p>}
        </section>
      </>}

      {section === 'breakdown' && <>
        <CategoryDonut
          title={isIncome ? '年度收入来源构成' : '年度支出构成'}
          totalLabel={isIncome ? '收入合计' : '分类合计'}
          emptyText={isIncome ? '暂无收入记录' : '暂无正支出记录'}
          categories={isIncome ? (yearly.incomeCategories ?? []) : yearly.categories}
          customCategories={customCategories}
          selected={selected}
          onSelect={toggleCategory}
          onInspect={setDetailCategory}
        />
        <PaymentBreakdownCard
          title={isIncome ? '年度入账账户与银行卡' : '年度账户与银行卡支出'}
          flowMode={flowMode}
          items={yearly.payments ?? []}
        />
        {!isIncome && <TopMerchantsCard title="年度高频商户" items={yearly.topMerchants} />}
        <ReimbursePoolCard pool={yearly.reimbursePool} />
        <DebtPoolCard debt={yearly.debtSummary} />
        {!isIncome && yearly.aaPendingCents > 0 && <div className="card flex items-center justify-between !py-3">
          <span className="text-xs text-muted">AA 待结金额</span>
          <b className="num-inline text-sm font-semibold">{money(yearly.aaPendingCents)}</b>
        </div>}
      </>}

      {detailCategory && <CategoryDetailSheet
        categoryId={detailCategory}
        kind={flowMode}
        periodMode="year"
        periodValue={year}
        customCategories={customCategories}
        excludeReimbursable={excludeReimbursable}
        onExcludeReimbursableChange={onExcludeReimbursableChange}
        refreshKey={refreshKey}
        onSelectTransaction={onSelectTransaction}
        onClose={() => setDetailCategory('')}
        onToast={onToast}
      />}
      {accountsOpen && <AccountsSheet
        onClose={() => setAccountsOpen(false)}
        onChanged={() => setRetry(n => n + 1)}
        onToast={onToast}
      />}
      {recurringOpen && <RecurringSheet
        customCategories={customCategories}
        onClose={() => setRecurringOpen(false)}
        onChanged={() => setRetry(n => n + 1)}
        onToast={onToast}
      />}
    </div>;
  }

  if (!stats || stats.month !== month) return <div className="space-y-4">
    {topBar}
    {failed ? <div className="card space-y-3 text-center">
      <p className="text-muted">月度统计未能加载</p>
      <button type="button" className="btn-secondary" onClick={() => setRetry(n => n + 1)}>重新加载</button>
    </div> : <p className="py-8 text-center text-xs text-muted" role="status">正在加载统计…</p>}
  </div>;

  const isIncome = flowMode === 'income';
  const monthIncomeCount = stats.incomeCount ?? (stats.incomeCategories ?? []).reduce((s, c) => s + c.count, 0);
  const avgDailyIncomeCents = stats.elapsedDays > 0 ? Math.round(stats.incomeCents / stats.elapsedDays) : 0;
  const avgPerIncomeCents = monthIncomeCount > 0 ? Math.round(stats.incomeCents / monthIncomeCount) : 0;
  const thisWeekIncomeCents = stats.weekly[stats.weekly.length - 1]?.incomeCents ?? 0;
  const prevWeekIncomeCents = stats.weekly[stats.weekly.length - 2]?.incomeCents ?? 0;
  const mom = isIncome
    ? calcRatio(stats.incomeCents, stats.prevMonthIncomeCents ?? 0, '上月无收入', '均无收入')
    : calcRatio(stats.expenseCents, stats.prevMonthExpenseCents, '上月无支出');
  const wow = isIncome
    ? calcRatio(thisWeekIncomeCents, prevWeekIncomeCents, '上周无收入', '均无收入')
    : calcRatio(stats.thisWeekExpenseCents, stats.prevWeekExpenseCents, '上周无支出');
  const dailyPoints = padDailyPoints(stats, flowMode);
  const weeklyPoints: TrendPoint[] = stats.weekly.map((w, i) => ({
    key: w.weekStart,
    axisLabel: i === stats.weekly.length - 1 ? '本周' : w.weekStart.slice(5),
    detailLabel: w.label,
    valueCents: isIncome ? w.incomeCents : w.expenseCents,
    subText: isIncome
      ? (w.incomeCents > 0 ? `支出 ${money(w.expenseCents)}` : '无收入')
      : (w.count > 0 ? `${w.count} 笔` : '无消费'),
  }));
  const weeklyAvg = stats.weekly.length
    ? Math.round(stats.weekly.reduce((sum, w) => sum + (isIncome ? w.incomeCents : w.expenseCents), 0) / stats.weekly.length)
    : 0;
  const subscriptions = new Map<string, SubscriptionAlert>();
  for (const item of [...stats.subscriptions, ...alerts]) {
    subscriptions.set(JSON.stringify([item.merchant, item.amountCents, item.periodDays]), item);
  }
  const upcoming = [...subscriptions.entries()].sort((a, b) => a[1].daysUntilNext - b[1].daysUntilNext);

  return <div className="space-y-4 text-sm">
    {topBar}

    {section === 'overview' && <>
      <section className="statement-card space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: 'var(--statement-sub)' }}>
                {isIncome ? '本月收入' : (excludeReimbursable ? '本月个人自付' : '本月支出')}
              </span>
              <span className="rounded-full px-2 py-0.5 text-[11px] font-semibold"
                style={{ background: 'var(--statement-pill-bg)', color: 'var(--statement-pill-text)' }}>
                {isIncome ? monthIncomeCount : stats.expenseCount} 笔
              </span>
            </div>
            <MoneyDisplay cents={isIncome ? stats.incomeCents : stats.expenseCents} className="text-[38px] font-bold leading-none sm:text-[42px]" />
            <p className="text-xs" style={{ color: 'var(--statement-sub)' }}>
              {isIncome
                ? `本月支出 ${money(stats.expenseCents)} · 结余 ${money(stats.balanceCents)}`
                : <>
                  {stats.budgetCents > 0
                    ? `月预算 ${money(stats.budgetCents)}，已用 ${(stats.budgetUsedRatio * 100).toFixed(1)}%`
                    : '未设置月预算'}
                  {excludeReimbursable && stats.reimbursableExpenseCents > 0
                    ? ` · 已剔除可报销 ${money(stats.reimbursableExpenseCents)}`
                    : ''}
                </>}
            </p>
          </div>
          {!isIncome && stats.budgetCents > 0 && <BudgetRing ratio={stats.budgetUsedRatio} over={stats.budgetUsedRatio > 1} size={76} />}
        </div>

        {isIncome ? <div className="statement-divider grid grid-cols-2 gap-3 border-t pt-3.5 sm:grid-cols-4">
          <div>
            <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>日均收入</small>
            <b className="num-inline mt-0.5 block text-sm font-semibold">{money(avgDailyIncomeCents)}</b>
            <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>
              {stats.elapsedDays > 0 ? `已过 ${stats.elapsedDays} 天` : '暂无天数'}
            </small>
          </div>
          <div>
            <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>笔均收入</small>
            <b className="num-inline mt-0.5 block text-sm font-semibold">{money(avgPerIncomeCents)}</b>
            <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>每笔平均</small>
          </div>
          <div>
            <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>本月支出</small>
            <b className="num-inline mt-0.5 block text-sm font-semibold">{money(stats.expenseCents)}</b>
          </div>
          <div>
            <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>本月结余</small>
            <b className="num-inline mt-0.5 block text-sm font-semibold">{money(stats.balanceCents)}</b>
          </div>
        </div> : <div className="statement-divider grid grid-cols-2 gap-3 border-t pt-3.5 sm:grid-cols-4">
          <div>
            <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>日均支出</small>
            <b className="num-inline mt-0.5 block text-sm font-semibold">{money(stats.avgDailyExpenseCents)}</b>
            <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>
              {stats.elapsedDays > 0 ? `已过 ${stats.elapsedDays} 天` : '暂无天数'}
            </small>
          </div>
          <div>
            <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>单均支出</small>
            <b className="num-inline mt-0.5 block text-sm font-semibold">{money(stats.avgPerTxCents)}</b>
            <small className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>每笔平均</small>
          </div>
          <div>
            <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>本月收入</small>
            <b className="num-inline mt-0.5 block text-sm font-semibold">{money(stats.incomeCents)}</b>
          </div>
          <div>
            <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>本月结余</small>
            <b className="num-inline mt-0.5 block text-sm font-semibold">{money(stats.balanceCents)}</b>
          </div>
        </div>}
      </section>

      <NetWorthStripCard accounts={accounts} onOpen={() => setAccountsOpen(true)} />
      {!isIncome && <CategoryBudgetsCard budgets={stats.categoryBudgets} customCategories={customCategories} onInspect={setDetailCategory} />}
      {!isIncome && <ForecastAndAnomalyCard stats={stats} customCategories={customCategories} />}
      {recurringRules.length > 0 && <RecurringStripCard rules={recurringRules} onOpen={() => setRecurringOpen(true)} />}
    </>}

    {section === 'trend' && <>
      <section className="card space-y-3">
        <h2 className="text-base font-semibold">{isIncome ? '收入周环比与月环比' : '周环比与月环比'}</h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="inset-surface space-y-2 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-ink">周环比</span>
              <span className={'num-inline rounded-full px-2 py-0.5 text-[11px] font-semibold ' + ratioBadgeStyle(wow.direction, isIncome)}>
                {wow.text}
              </span>
            </div>
            <CompareBar
              current={isIncome ? thisWeekIncomeCents : stats.thisWeekExpenseCents}
              previous={isIncome ? prevWeekIncomeCents : stats.prevWeekExpenseCents}
              currentLabel={`本周 (${stats.thisWeekLabel})`}
              previousLabel={`上周 (${stats.prevWeekLabel})`}
            />
          </div>
          <div className="inset-surface space-y-2 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-ink">月环比</span>
              <span className={'num-inline rounded-full px-2 py-0.5 text-[11px] font-semibold ' + ratioBadgeStyle(mom.direction, isIncome)}>
                {mom.text}
              </span>
            </div>
            <CompareBar
              current={isIncome ? stats.incomeCents : stats.expenseCents}
              previous={isIncome ? (stats.prevMonthIncomeCents ?? 0) : stats.prevMonthExpenseCents}
              currentLabel={`本月 (${stats.month})`}
              previousLabel="上月"
            />
          </div>
        </div>
      </section>

      <section className="card space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold">{isIncome ? '收入趋势' : '消费趋势'}</h2>
          <div className="segmented grid-cols-3" role="group" aria-label="趋势图表视图">
            {([
              ['dailyLine', '按日折线'],
              ['weeklyLine', '近8周'],
              ['dailyBar', '柱状图'],
            ] as const).map(([key, label]) =>
              <button key={key} type="button" className="segmented-item !px-2.5 !py-1 text-xs"
                aria-pressed={monthChartView === key} onClick={() => setMonthChartView(key)}>
                {label}
              </button>)}
          </div>
        </div>

        {monthChartView === 'dailyLine' && <TrendLineChart
          points={dailyPoints}
          avgCents={isIncome ? avgDailyIncomeCents : stats.avgDailyExpenseCents}
          avgLabel="日均"
          ariaLabel={`${month}每日${isIncome ? '收入' : '消费'}折线图`}
        />}

        {monthChartView === 'weeklyLine' && <TrendLineChart
          points={weeklyPoints}
          avgCents={weeklyAvg}
          avgLabel="周均"
          ariaLabel={`近8周${isIncome ? '收入' : '消费'}折线图`}
        />}

        {monthChartView === 'dailyBar' && (dailyPoints.some(d => d.valueCents > 0) ? <TrendBarChart
          points={dailyPoints}
          ariaLabel={`${month}每日${isIncome ? '收入' : '消费'}柱状图`}
        /> : <p className="text-muted">暂无{isIncome ? '收入' : '消费'}记录</p>)}
      </section>
    </>}

    {section === 'breakdown' && <>
      <CategoryDonut
        title={isIncome ? '收入来源构成' : '支出构成'}
        totalLabel={isIncome ? '收入合计' : '分类合计'}
        emptyText={isIncome ? '暂无收入记录' : '暂无正支出记录'}
        categories={isIncome ? (stats.incomeCategories ?? []) : stats.categories}
        customCategories={customCategories}
        selected={selected}
        onSelect={toggleCategory}
        onInspect={setDetailCategory}
      />
      <PaymentBreakdownCard
        title={isIncome ? '本月入账账户与银行卡' : '本月账户与银行卡支出'}
        flowMode={flowMode}
        items={stats.payments ?? []}
        onInspectPayment={onInspectPayment}
      />
      {!isIncome && <TopMerchantsCard title="高频商户" items={stats.topMerchants} />}
      <ReimbursePoolCard pool={stats.reimbursePool} />
      <DebtPoolCard debt={stats.debtSummary} />
      <RecurringStripCard rules={recurringRules} onOpen={() => setRecurringOpen(true)} />
      {!isIncome && stats.aaPendingCents > 0 && <div className="card flex items-center justify-between !py-3">
        <span className="text-xs text-muted">AA 待结金额</span>
        <b className="num-inline text-sm font-semibold">{money(stats.aaPendingCents)}</b>
      </div>}
      {!isIncome && <section className="card space-y-3">
        <h2 className="text-base font-semibold">订阅续费雷达</h2>
        {!upcoming.length && <p className="text-muted">暂未检测到周期性订阅扣款</p>}
        <div className="ledger-divider">
          {upcoming.map(([key, item]) => <div key={key} className="space-y-1 py-2.5 first:pt-0 last:pb-0">
            <div className="flex justify-between gap-2">
              <strong className="truncate font-medium">{item.merchant}</strong>
              <b className="num-inline shrink-0 font-semibold">{money(item.amountCents)}</b>
            </div>
            <div className="flex flex-wrap justify-between gap-2 text-xs text-muted">
              <span>每 {item.periodDays} 天周期，下次 {dateKey(item.nextChargeAt)}</span>
              <strong className="font-semibold text-accent">
                {item.daysUntilNext < 0 ? `已过 ${-item.daysUntilNext} 天`
                  : item.daysUntilNext === 0 ? '今天扣款' : `还有 ${item.daysUntilNext} 天`}
              </strong>
            </div>
          </div>)}
        </div>
      </section>}
    </>}

    {detailCategory && <CategoryDetailSheet
      categoryId={detailCategory}
      kind={flowMode}
      periodMode="month"
      periodValue={month}
      customCategories={customCategories}
      excludeReimbursable={excludeReimbursable}
      onExcludeReimbursableChange={onExcludeReimbursableChange}
      refreshKey={refreshKey}
      onSelectTransaction={onSelectTransaction}
      onClose={() => setDetailCategory('')}
      onToast={onToast}
    />}
    {accountsOpen && <AccountsSheet
      onClose={() => setAccountsOpen(false)}
      onChanged={() => setRetry(n => n + 1)}
      onToast={onToast}
    />}
    {recurringOpen && <RecurringSheet
      customCategories={customCategories}
      onClose={() => setRecurringOpen(false)}
      onChanged={() => setRetry(n => n + 1)}
      onToast={onToast}
    />}
  </div>;
}

export default StatsPage;
