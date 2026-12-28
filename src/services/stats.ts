import type {
  AppSettings,
  MonthlyTotalItem,
  ReimbursePoolSummary,
  StatsResponse,
  SubscriptionAlert,
  WeeklyTotalItem,
  YearlyStatsResponse,
} from '../../shared/types';
import {
  dailyInRange,
  monthAggregates,
  monthHeadlineCents,
  needsReviewCount,
  recurringExpenseCandidatesSince,
  unsettledReimburseCount,
  yearAggregates,
  yearHeadlineCents,
} from '../db/transactions';
import { getReimbursePoolSummary } from '../db/reimbursements';
import { getDebtPoolSummary } from '../db/debts';
import { computeCategoryBudgetProgress, listCategoryBudgets } from '../db/budgets';
import { getSettings } from '../db/settings';
import {
  DAY_MS,
  elapsedDaysInMonth,
  elapsedDaysInYear,
  recentWeekRanges,
  shiftMonth,
  toShanghaiIso,
} from '../utils/time';
import { SUBSCRIPTION_LOOKBACK_DAYS, detectSubscriptions } from './subscriptions';

/** 按报销池余额与未结清标记计算待报销笔数：池已结平/盈余时归零，有余额时优先取未结清笔数 */
export function resolveReimbursePendingCount(pool: ReimbursePoolSummary, unsettledCount: number): number {
  if (pool.balanceCents <= 0) return 0;
  return unsettledCount > 0 ? unsettledCount : pool.expenseCount;
}

export async function computeSubscriptions(db: D1Database, now: Date = new Date()): Promise<SubscriptionAlert[]> {
  const since = toShanghaiIso(new Date(now.getTime() - SUBSCRIPTION_LOOKBACK_DAYS * DAY_MS));
  return detectSubscriptions(await recurringExpenseCandidatesSince(db, since), now);
}

export async function computeStats(
  db: D1Database,
  month: string,
  settings?: AppSettings,
  now: Date = new Date(),
  excludeReimbursable = false,
): Promise<StatsResponse> {
  const s = settings ?? (await getSettings(db));
  const weekWindows = recentWeekRanges(8, now);
  const weekSpanStart = weekWindows[0]!.start;
  const weekSpanEnd = weekWindows[weekWindows.length - 1]!.end;
  const [agg, prev, review, subs, weekDays, reimbursePool, unsettledReimb, debtSummary, rawCategoryBudgets] = await Promise.all([
    monthAggregates(db, month, excludeReimbursable),
    monthHeadlineCents(db, shiftMonth(month, -1), excludeReimbursable),
    needsReviewCount(db),
    computeSubscriptions(db, now),
    dailyInRange(db, weekSpanStart, weekSpanEnd, excludeReimbursable),
    getReimbursePoolSummary(db),
    unsettledReimburseCount(db),
    getDebtPoolSummary(db),
    listCategoryBudgets(db).catch(() => []),
  ]);
  const weekly: WeeklyTotalItem[] = weekWindows.map((w) => {
    let expenseCents = 0;
    let incomeCents = 0;
    let count = 0;
    for (const d of weekDays) {
      if (d.day >= w.weekStart && d.day < w.nextWeekStart) {
        expenseCents += d.expenseCents;
        incomeCents += d.incomeCents;
        count += d.count;
      }
    }
    return { label: w.label, weekStart: w.weekStart, expenseCents, incomeCents, count };
  });
  const thisWeek = weekly[weekly.length - 1]!;
  const prevWeek = weekly[weekly.length - 2]!;
  const elapsedDays = elapsedDaysInMonth(month, now);
  const budget = s.monthlyBudgetCents;
  return {
    month,
    expenseCents: agg.expenseCents,
    incomeCents: agg.incomeCents,
    balanceCents: agg.incomeCents - agg.expenseCents,
    expenseCount: agg.expenseCount,
    incomeCount: agg.incomeCount,
    avgDailyExpenseCents: elapsedDays > 0 ? Math.round(agg.expenseCents / elapsedDays) : 0,
    avgPerTxCents: agg.expenseCount > 0 ? Math.round(agg.expenseCents / agg.expenseCount) : 0,
    elapsedDays,
    budgetCents: budget,
    budgetUsedRatio: budget > 0 ? Math.round((agg.expenseCents / budget) * 10000) / 10000 : 0,
    prevMonthExpenseCents: prev.expenseCents,
    prevMonthIncomeCents: prev.incomeCents,
    thisWeekExpenseCents: thisWeek.expenseCents,
    prevWeekExpenseCents: prevWeek.expenseCents,
    thisWeekLabel: thisWeek.label,
    prevWeekLabel: prevWeek.label,
    weekly,
    needsReviewCount: review,
    aaPendingCents: agg.aaPendingCents,
    reimbursePendingCents: Math.max(0, reimbursePool.balanceCents),
    reimbursePendingCount: resolveReimbursePendingCount(reimbursePool, unsettledReimb),
    reimbursePool,
    reimbursableExpenseCents: agg.reimbursableExpenseCents,
    excludeReimbursable,
    debtSummary,
    categories: agg.categories,
    incomeCategories: agg.incomeCategories,
    payments: agg.payments,
    daily: agg.daily,
    topMerchants: agg.topMerchants,
    topExpenses: agg.topExpenses,
    subscriptions: subs,
    categoryBudgets: computeCategoryBudgetProgress(rawCategoryBudgets, agg.categories),
  };
}

export async function computeYearlyStats(
  db: D1Database,
  year: string,
  settings?: AppSettings,
  now: Date = new Date(),
  excludeReimbursable = false,
): Promise<YearlyStatsResponse> {
  const s = settings ?? (await getSettings(db));
  const prevYear = String(Number(year) - 1).padStart(4, '0');
  const [agg, prev, reimbursePool, unsettledReimb, debtSummary] = await Promise.all([
    yearAggregates(db, year, excludeReimbursable),
    yearHeadlineCents(db, prevYear, excludeReimbursable),
    getReimbursePoolSummary(db),
    unsettledReimburseCount(db),
    getDebtPoolSummary(db),
  ]);
  const byMonth = new Map(agg.monthly.map((m) => [m.month, m]));
  const monthly: MonthlyTotalItem[] = Array.from({ length: 12 }, (_, idx) => {
    const key = `${year}-${String(idx + 1).padStart(2, '0')}`;
    return byMonth.get(key) ?? { month: key, expenseCents: 0, incomeCents: 0, count: 0, incomeCount: 0 };
  });
  const activeMonths = monthly.filter((m) => m.expenseCents > 0).length;
  const elapsedDays = elapsedDaysInYear(year, now);
  const budgetCents = s.monthlyBudgetCents * 12;
  return {
    year,
    expenseCents: agg.expenseCents,
    incomeCents: agg.incomeCents,
    balanceCents: agg.incomeCents - agg.expenseCents,
    expenseCount: agg.expenseCount,
    incomeCount: agg.incomeCount,
    avgMonthlyExpenseCents: activeMonths > 0 ? Math.round(agg.expenseCents / activeMonths) : 0,
    avgDailyExpenseCents: elapsedDays > 0 ? Math.round(agg.expenseCents / elapsedDays) : 0,
    avgPerTxCents: agg.expenseCount > 0 ? Math.round(agg.expenseCents / agg.expenseCount) : 0,
    elapsedDays,
    activeMonths,
    budgetCents,
    budgetUsedRatio: budgetCents > 0 ? Math.round((agg.expenseCents / budgetCents) * 10000) / 10000 : 0,
    prevYearExpenseCents: prev.expenseCents,
    prevYearIncomeCents: prev.incomeCents,
    aaPendingCents: agg.aaPendingCents,
    reimbursePendingCents: Math.max(0, reimbursePool.balanceCents),
    reimbursePendingCount: resolveReimbursePendingCount(reimbursePool, unsettledReimb),
    reimbursePool,
    reimbursableExpenseCents: agg.reimbursableExpenseCents,
    excludeReimbursable,
    debtSummary,
    categories: agg.categories,
    incomeCategories: agg.incomeCategories,
    payments: agg.payments,
    monthly,
    topMerchants: agg.topMerchants,
  };
}
