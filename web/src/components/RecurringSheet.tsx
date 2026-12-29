import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import {
  ArrowLeft, ArrowRight, CalendarSync, ChevronDown, ChevronUp, Play, Plus, SlidersHorizontal,
} from 'lucide-react';
import {
  getCategoriesForType, getDefaultCategoryForType, getSubcategories, resolveCategory,
} from '@shared/categories';
import type {
  CreateRecurringRuleInput, CustomCategory, RecurringFrequency, RecurringRuleDTO,
  UpdateRecurringRuleInput,
} from '@shared/types';
import {
  createRecurringRule, deleteRecurringRule, getAccountsSummary, listRecurringRules,
  runDueRecurringRules, updateRecurringRule,
} from '../api/client';
import { BASE_PAYMENTS, loadBankCards } from '../utils/bankCards';
import { centsToYuan, dateKey, parseAmount } from '../utils/format';
import { loadLastPayment } from '../utils/quickTemplates';
import { CategoryIcon } from './CategoryIcon';
import { Sheet } from './EditSheet';
import { MoneyDisplay } from './MoneyDisplay';

export interface RecurringSheetProps {
  customCategories?: readonly CustomCategory[];
  onClose: () => void;
  onChanged?: () => void;
  onToast: (message: string) => void;
}

type RecurringTxType = 'expense' | 'income' | 'transfer';

const TX_TYPE_LABELS: Record<RecurringTxType, string> = {
  expense: '支出',
  income: '收入',
  transfer: '转账',
};

const FREQ_LABELS: Record<RecurringFrequency, string> = {
  monthly: '每月',
  weekly: '每周',
  yearly: '每年',
};

const WEEKDAY_SHORT = ['一', '二', '三', '四', '五', '六', '日'] as const;
const WEEKDAY_FULL = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;
const QUICK_DAYS = [
  { day: 1, label: '1号' },
  { day: 5, label: '5号' },
  { day: 10, label: '10号' },
  { day: 15, label: '15号' },
  { day: 20, label: '20号' },
  { day: 25, label: '25号' },
  { day: 31, label: '月底' },
] as const;
const QUICK_INSTALLMENTS = [3, 6, 12, 24] as const;

interface RecurringPreset {
  label: string;
  name: string;
  type: RecurringTxType;
  category: string;
  subcategory: string;
  frequency: RecurringFrequency;
  installments?: number;
}

const PRESETS: readonly RecurringPreset[] = [
  { label: '🏠 房租', name: '房租', type: 'expense', category: 'housing', subcategory: '房租房贷', frequency: 'monthly' },
  { label: '🔁 会员订阅', name: '会员订阅', type: 'expense', category: 'sub', subcategory: '软件订阅', frequency: 'monthly' },
  { label: '📶 话费宽带', name: '话费宽带', type: 'expense', category: 'sub', subcategory: '话费网费', frequency: 'monthly' },
  { label: '💳 分期账单', name: '分期还款', type: 'expense', category: 'shopping', subcategory: '数码电器', frequency: 'monthly', installments: 12 },
  { label: '💰 发工资', name: '工资', type: 'income', category: 'salary', subcategory: '基本工资', frequency: 'monthly' },
];

function formatScheduleText(rule: RecurringRuleDTO): string {
  if (rule.frequency === 'weekly') {
    const label = WEEKDAY_FULL[Math.max(0, Math.min(6, (rule.dayOfWeek || 1) - 1))] ?? '周一';
    return `每${label}`;
  }
  if (rule.frequency === 'yearly') {
    return `每年 ${rule.monthOfYear}月${rule.dayOfMonth}日`;
  }
  return rule.dayOfMonth >= 31 ? '每月月底' : `每月 ${rule.dayOfMonth} 号`;
}

function estimateMonthlyCents(rules: readonly RecurringRuleDTO[]): number {
  let sum = 0;
  for (const r of rules) {
    if (!r.active || r.type !== 'expense') continue;
    if (r.frequency === 'monthly') sum += r.amountCents;
    else if (r.frequency === 'weekly') sum += Math.round((r.amountCents * 52) / 12);
    else if (r.frequency === 'yearly') sum += Math.round(r.amountCents / 12);
  }
  return sum;
}

const mobileInput =
  'block w-full min-w-0 max-w-full rounded-xl border border-line bg-[var(--card-soft)] px-3.5 py-2.5 text-base text-ink placeholder:text-muted transition-colors focus:border-accent';

export function RecurringSheet({
  customCategories = [],
  onClose,
  onChanged,
  onToast,
}: RecurringSheetProps) {
  const [rules, setRules] = useState<RecurringRuleDTO[]>([]);
  const [cloudAccounts, setCloudAccounts] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [bankCards] = useState<string[]>(() => loadBankCards());

  // null = 列表视图，'new' = 新建，RecurringRuleDTO = 编辑
  const [editing, setEditing] = useState<RecurringRuleDTO | 'new' | null>(null);
  const [name, setName] = useState('');
  const [txType, setTxType] = useState<RecurringTxType>('expense');
  const [amountText, setAmountText] = useState('');
  const [category, setCategory] = useState('sub');
  const [subcategory, setSubcategory] = useState('');
  const [merchant, setMerchant] = useState('');
  const [payment, setPayment] = useState(() => loadLastPayment());
  const [toAccount, setToAccount] = useState('');
  const [remark, setRemark] = useState('');
  const [isReimbursable, setIsReimbursable] = useState(false);
  const [frequency, setFrequency] = useState<RecurringFrequency>('monthly');
  const [dayOfMonth, setDayOfMonth] = useState(1);
  const [dayOfWeek, setDayOfWeek] = useState(1);
  const [monthOfYear, setMonthOfYear] = useState(1);
  const [nextRunDate, setNextRunDate] = useState(() => dateKey(new Date()));
  const [hasInstallments, setHasInstallments] = useState(false);
  const [totalInstallments, setTotalInstallments] = useState('12');
  const [remainingInstallments, setRemainingInstallments] = useState('12');
  const [active, setActive] = useState(true);
  const [showMore, setShowMore] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function refreshList() {
    setLoading(true);
    setError('');
    try {
      const { items } = await listRecurringRules();
      setRules(items);
    } catch (e) {
      setError(e instanceof Error ? e.message : '固定账单加载失败');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refreshList();
    getAccountsSummary()
      .then(res => setCloudAccounts(res.items.filter(a => !a.archived).map(a => a.name)))
      .catch(() => {});
  }, []);

  const allAccounts = useMemo(() => {
    const merged = [
      ...cloudAccounts,
      ...BASE_PAYMENTS.filter(p => p !== '银行卡'),
      ...bankCards,
    ];
    return Array.from(new Set(merged.filter(Boolean)));
  }, [cloudAccounts, bankCards]);

  function openNewForm() {
    const today = new Date();
    setEditing('new');
    setName('');
    setTxType('expense');
    setAmountText('');
    setCategory('sub');
    setSubcategory('');
    setMerchant('');
    setPayment(loadLastPayment());
    setToAccount('');
    setRemark('');
    setIsReimbursable(false);
    setFrequency('monthly');
    setDayOfMonth(today.getDate());
    setDayOfWeek(today.getDay() === 0 ? 7 : today.getDay());
    setMonthOfYear(today.getMonth() + 1);
    setNextRunDate(dateKey(today));
    setHasInstallments(false);
    setTotalInstallments('12');
    setRemainingInstallments('12');
    setActive(true);
    setShowMore(false);
    setConfirmDelete(false);
    setError('');
  }

  function applyPreset(preset: RecurringPreset) {
    setName(preset.name);
    setTxType(preset.type);
    setCategory(preset.category);
    setSubcategory(preset.subcategory);
    setFrequency(preset.frequency);
    if (preset.type !== 'expense') setIsReimbursable(false);
    if (preset.installments) {
      setHasInstallments(true);
      setTotalInstallments(String(preset.installments));
      setRemainingInstallments(String(preset.installments));
    } else {
      setHasInstallments(false);
    }
    setError('');
  }

  function openEditForm(rule: RecurringRuleDTO) {
    setEditing(rule);
    setName(rule.name);
    setTxType(rule.type);
    setAmountText(centsToYuan(rule.amountCents));
    setCategory(rule.category);
    setSubcategory(rule.subcategory);
    setMerchant(rule.merchant === rule.name ? '' : rule.merchant);
    setPayment(rule.payment || '微信支付');
    setToAccount(rule.toAccount ?? '');
    setRemark(rule.remark);
    setIsReimbursable(rule.isReimbursable);
    setFrequency(rule.frequency);
    setDayOfMonth(Math.max(1, Math.min(31, rule.dayOfMonth || 1)));
    setDayOfWeek(Math.max(1, Math.min(7, rule.dayOfWeek || 1)));
    setMonthOfYear(Math.max(1, Math.min(12, rule.monthOfYear || 1)));
    setNextRunDate(rule.nextRunDate || dateKey(new Date()));
    const inst = rule.totalInstallments !== null && rule.totalInstallments > 0;
    setHasInstallments(inst);
    setTotalInstallments(inst ? String(rule.totalInstallments) : '12');
    setRemainingInstallments(rule.remainingInstallments !== null ? String(rule.remainingInstallments) : '12');
    setActive(rule.active);
    setShowMore(Boolean(rule.remark || rule.isReimbursable || !rule.active));
    setConfirmDelete(false);
    setError('');
  }

  function handleTypeChange(next: RecurringTxType) {
    setTxType(next);
    if (next !== 'expense') setIsReimbursable(false);
    const list = getCategoriesForType(next, customCategories);
    if (!list.some(c => c.id === category)) {
      setCategory(getDefaultCategoryForType(next));
      setSubcategory('');
    }
  }

  async function handleRunDue() {
    if (running || busy) return;
    setRunning(true);
    setError('');
    try {
      const res = await runDueRecurringRules();
      await refreshList();
      if (res.created > 0) onChanged?.();
      onToast(
        res.created > 0
          ? `到期自动入账完成：新生成 ${res.created} 笔流水${res.skipped > 0 ? `，跳过重复 ${res.skipped} 笔` : ''}`
          : `已检查 ${res.checked} 条规则，暂无到期需入账项目`,
      );
    } catch (e) {
      onToast(e instanceof Error ? e.message : '执行到期入账失败');
    } finally {
      setRunning(false);
    }
  }

  async function handleToggleActive(rule: RecurringRuleDTO) {
    if (busy) return;
    const nextActive = !rule.active;
    setBusy(true);
    try {
      const updated = await updateRecurringRule(rule.id, { active: nextActive });
      setRules(prev => prev.map(r => r.id === rule.id ? updated : r));
      onChanged?.();
      onToast(nextActive ? `已启用「${rule.name}」` : `已暂停「${rule.name}」`);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '切换状态失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveForm() {
    if (busy || !editing) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('请填写规则名称（如房租、iCloud+）');
      return;
    }
    const amountCents = parseAmount(amountText);
    if (!amountCents || amountCents <= 0) {
      setError('请输入大于 0 的金额，最多两位小数');
      return;
    }
    const dom = Math.max(1, Math.min(31, dayOfMonth));
    const moy = Math.max(1, Math.min(12, monthOfYear));
    let totalInst: number | null = null;
    let remInst: number | null = null;
    if (hasInstallments) {
      const t = Math.floor(Number(totalInstallments));
      const r = Math.floor(Number(remainingInstallments));
      if (!Number.isFinite(t) || t < 1 || t > 360) {
        setError('分期总期数需为 1–360 的整数');
        return;
      }
      if (!Number.isFinite(r) || r < 0 || r > t) {
        setError('剩余期数需在 0 到总期数之间');
        return;
      }
      totalInst = t;
      remInst = r;
    }

    setBusy(true);
    setError('');
    try {
      const payload: CreateRecurringRuleInput = {
        name: trimmedName,
        type: txType,
        amountCents,
        category,
        subcategory,
        merchant: merchant.trim() || trimmedName,
        payment: payment.trim() || '微信支付',
        toAccount: txType === 'transfer' ? toAccount.trim() : '',
        remark: remark.trim(),
        isReimbursable: txType === 'expense' && isReimbursable,
        frequency,
        dayOfMonth: dom,
        dayOfWeek,
        monthOfYear: moy,
        nextRunDate: /^\d{4}-\d{2}-\d{2}$/.test(nextRunDate) ? nextRunDate : undefined,
        totalInstallments: totalInst,
        remainingInstallments: remInst,
        active,
      };
      if (editing === 'new') {
        await createRecurringRule(payload);
        onToast(`已新增固定账单「${trimmedName}」`);
      } else {
        await updateRecurringRule(editing.id, payload as UpdateRecurringRuleInput);
        onToast(`已更新固定账单「${trimmedName}」`);
      }
      setEditing(null);
      await refreshList();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(rule: RecurringRuleDTO) {
    if (busy) return;
    setBusy(true);
    try {
      await deleteRecurringRule(rule.id);
      setEditing(null);
      await refreshList();
      onChanged?.();
      onToast(`已删除固定账单「${rule.name}」`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败');
    } finally {
      setBusy(false);
    }
  }

  const categories = getCategoriesForType(txType, customCategories);
  const subs = getSubcategories(category, customCategories);
  const activeCount = rules.filter(r => r.active).length;
  const estMonthly = estimateMonthlyCents(rules);
  const moreSummary = [
    `下次 ${nextRunDate}`,
    isReimbursable ? '可报销' : '',
    active ? '自动入账' : '已暂停',
  ].filter(Boolean).join(' · ');

  return <Sheet
    compact
    title={editing === 'new' ? '新增固定账单' : editing ? `编辑：${editing.name}` : '固定账单与分期'}
    busy={busy || running}
    onClose={onClose}>
    {editing ? (
      <form
        className="flex min-h-0 w-full min-w-0 max-w-full flex-1 flex-col overflow-hidden text-sm"
        onSubmit={e => { e.preventDefault(); void handleSaveForm(); }}>
        <div className="min-h-0 w-full min-w-0 max-w-full flex-1 space-y-3.5 overflow-x-hidden overflow-y-auto overscroll-contain px-4 pt-1 pb-4">
          {editing === 'new' && (
            <div className="no-scrollbar flex w-full min-w-0 max-w-full gap-1.5 overflow-x-auto pb-0.5" data-no-sheet-drag>
              {PRESETS.map(p => (
                <button key={p.label} type="button" disabled={busy}
                  onClick={() => applyPreset(p)}
                  className="shrink-0 rounded-full border border-line bg-[var(--card-soft)] px-3 py-1.5 text-xs font-medium text-ink transition-colors active:scale-95">
                  {p.label}
                </button>
              ))}
            </div>
          )}

          {/* 顶部核心卡：类型 + 大金额 + 名称 */}
          <div className="inset-surface space-y-3 border border-line p-3.5">
            <div className="segmented grid-cols-3" role="group" aria-label="交易类型">
              {(['expense', 'income', 'transfer'] as const).map(id => (
                <button key={id} type="button" disabled={busy}
                  className="segmented-item !py-1.5 text-xs"
                  aria-pressed={txType === id} onClick={() => handleTypeChange(id)}>
                  {TX_TYPE_LABELS[id]}
                </button>
              ))}
            </div>

            <div className="flex items-baseline gap-1.5 border-b border-line pb-2">
              <span className="text-xl font-semibold text-muted" aria-hidden="true">¥</span>
              <input id="rec-amount" type="text" inputMode="decimal" autoComplete="off" spellCheck={false}
                required disabled={busy}
                placeholder="0.00"
                value={amountText}
                onChange={e => setAmountText(e.target.value)}
                aria-label="每期金额（元）"
                className="num-display w-full min-w-0 bg-transparent text-[30px] font-bold leading-tight text-ink placeholder:text-muted/40 focus:outline-none" />
            </div>

            <input id="rec-name" type="text" autoComplete="off" required disabled={busy}
              placeholder="规则名称，如：房租、iCloud+、手机分期…"
              value={name} onChange={e => setName(e.target.value)}
              aria-label="规则名称"
              className="block w-full min-w-0 bg-transparent py-0.5 text-base font-medium text-ink placeholder:text-muted focus:outline-none" />
          </div>

          {/* 周期与扣款日（零键盘点选） */}
          <div className="inset-surface space-y-3 border border-line p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-muted">自动入账周期</span>
              <div className="segmented grid-cols-3 !p-0.5" role="group" aria-label="重复周期">
                {(['monthly', 'weekly', 'yearly'] as const).map(f => (
                  <button key={f} type="button" disabled={busy}
                    className="segmented-item !px-2.5 !py-1 text-xs"
                    aria-pressed={frequency === f} onClick={() => setFrequency(f)}>
                    {FREQ_LABELS[f]}
                  </button>
                ))}
              </div>
            </div>

            {frequency === 'monthly' && (
              <div className="space-y-2.5">
                <div className="no-scrollbar flex w-full min-w-0 max-w-full gap-1.5 overflow-x-auto pb-0.5" data-no-sheet-drag>
                  {QUICK_DAYS.map(q => (
                    <button key={q.day} type="button" disabled={busy} aria-pressed={dayOfMonth === q.day}
                      onClick={() => setDayOfMonth(q.day)}
                      className={'shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ' +
                        (dayOfMonth === q.day
                          ? 'border-accent bg-accent text-white'
                          : 'border-line bg-card text-ink')}>
                      {q.label}
                    </button>
                  ))}
                </div>
                <label className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted">
                  <span className="shrink-0">精确扣款 / 入账日</span>
                  <select aria-label="每月扣款日" disabled={busy} value={dayOfMonth}
                    onChange={e => setDayOfMonth(Number(e.target.value))}
                    className="min-w-0 max-w-[58%] rounded-xl border border-line bg-card px-2.5 py-1.5 text-base font-medium text-ink">
                    {Array.from({ length: 31 }, (_, i) => i + 1).map(d => (
                      <option key={d} value={d}>{d === 31 ? '31 号（月末）' : `每月 ${d} 号`}</option>
                    ))}
                  </select>
                </label>
              </div>
            )}

            {frequency === 'weekly' && (
              <div className="grid grid-cols-7 gap-1.5">
                {WEEKDAY_SHORT.map((label, idx) => {
                  const day = idx + 1;
                  return (
                    <button key={label} type="button" disabled={busy} aria-pressed={dayOfWeek === day}
                      onClick={() => setDayOfWeek(day)}
                      className={'grid aspect-square place-items-center rounded-full border text-xs font-semibold transition-colors ' +
                        (dayOfWeek === day
                          ? 'border-accent bg-accent text-white'
                          : 'border-line bg-card text-ink')}>
                      {label}
                    </button>
                  );
                })}
              </div>
            )}

            {frequency === 'yearly' && (
              <div className="grid grid-cols-2 gap-2.5">
                <select aria-label="每年月份" disabled={busy} value={monthOfYear}
                  onChange={e => setMonthOfYear(Number(e.target.value))}
                  className="w-full rounded-xl border border-line bg-card px-3 py-2 text-base font-medium text-ink">
                  {Array.from({ length: 12 }, (_, i) => i + 1).map(m => (
                    <option key={m} value={m}>每年 {m} 月</option>
                  ))}
                </select>
                <select aria-label="每年日期" disabled={busy} value={dayOfMonth}
                  onChange={e => setDayOfMonth(Number(e.target.value))}
                  className="w-full rounded-xl border border-line bg-card px-3 py-2 text-base font-medium text-ink">
                  {Array.from({ length: 31 }, (_, i) => i + 1).map(d => (
                    <option key={d} value={d}>{d} 日</option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* 分类 4 列图标网格 */}
          <div className="space-y-2">
            <span className="block text-xs font-semibold text-muted">分类</span>
            <div className="grid grid-cols-4 gap-1.5">
              {categories.map(c => {
                const selected = category === c.id;
                return (
                  <button key={c.id} type="button" disabled={busy} aria-pressed={selected}
                    onClick={() => { setCategory(c.id); setSubcategory(''); }}
                    className={'flex flex-col items-center gap-1 rounded-2xl border px-1 py-2 text-[11px] font-medium transition-colors ' +
                      (selected
                        ? 'border-accent bg-[var(--accent-soft)] text-accent'
                        : 'border-line bg-[var(--card-soft)] text-ink')}>
                    <CategoryIcon categoryId={c.id} color={c.color} emoji={c.icon} size="sm" />
                    <span className="w-full truncate text-center leading-tight">{c.name}</span>
                  </button>
                );
              })}
            </div>
            {subs.length > 0 && (
              <div className="no-scrollbar flex w-full min-w-0 max-w-full gap-1.5 overflow-x-auto pt-0.5" data-no-sheet-drag>
                {subs.map(s => (
                  <button key={s} type="button" disabled={busy} aria-pressed={subcategory === s}
                    onClick={() => setSubcategory(subcategory === s ? '' : s)}
                    className={'shrink-0 rounded-full border px-3 py-1 text-xs font-medium ' +
                      (subcategory === s
                        ? 'border-accent bg-accent text-white'
                        : 'border-line bg-[var(--card-soft)] text-muted')}>
                    {s}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 支付账户（横向单行可滑） */}
          <div className="space-y-1.5">
            <span className="block text-xs font-semibold text-muted">
              {txType === 'transfer' ? '转出账户' : '扣款 / 入账账户'}
            </span>
            <div className="no-scrollbar flex w-full min-w-0 max-w-full gap-1.5 overflow-x-auto pb-0.5" data-no-sheet-drag>
              {allAccounts.map(acc => (
                <button key={acc} type="button" disabled={busy} aria-pressed={payment === acc}
                  onClick={() => setPayment(acc)}
                  className={'shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium ' +
                    (payment === acc
                      ? 'border-accent bg-accent text-white'
                      : 'border-line bg-[var(--card-soft)] text-ink')}>
                  {acc}
                </button>
              ))}
            </div>
          </div>

          {txType === 'transfer' && (
            <div className="space-y-1.5">
              <span className="flex items-center gap-1 text-xs font-semibold text-muted">
                <ArrowRight size={12} className="text-accent" aria-hidden="true" />
                <span>转入账户</span>
              </span>
              <div className="no-scrollbar flex w-full min-w-0 max-w-full gap-1.5 overflow-x-auto pb-0.5" data-no-sheet-drag>
                {allAccounts.map(acc => (
                  <button key={acc} type="button" disabled={busy} aria-pressed={toAccount === acc}
                    onClick={() => setToAccount(toAccount === acc ? '' : acc)}
                    className={'shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium ' +
                      (toAccount === acc
                        ? 'border-accent bg-accent text-white'
                        : 'border-line bg-[var(--card-soft)] text-ink')}>
                    {acc}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 分期开关（默认精简一行） */}
          <div className="inset-surface space-y-2.5 border border-line p-3.5">
            <label className="flex cursor-pointer items-center justify-between gap-2 text-xs font-semibold">
              <span>分期账单（扣完自动停用）</span>
              <input role="switch" type="checkbox" className="ios-switch" disabled={busy}
                checked={hasInstallments} onChange={e => setHasInstallments(e.target.checked)} />
            </label>
            {hasInstallments && (
              <div className="space-y-2.5 pt-1">
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_INSTALLMENTS.map(n => (
                    <button key={n} type="button" disabled={busy}
                      aria-pressed={totalInstallments === String(n)}
                      onClick={() => {
                        setTotalInstallments(String(n));
                        if (editing === 'new') setRemainingInstallments(String(n));
                      }}
                      className={'rounded-full border px-3 py-1 text-xs font-medium ' +
                        (totalInstallments === String(n)
                          ? 'border-accent bg-accent text-white'
                          : 'border-line bg-card text-ink')}>
                      {n} 期
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label htmlFor="rec-inst-total" className="block text-xs text-muted">总期数</label>
                    <input id="rec-inst-total" type="text" inputMode="numeric" disabled={busy}
                      value={totalInstallments}
                      onChange={e => {
                        const v = e.target.value.replace(/\D/g, '');
                        setTotalInstallments(v);
                        if (editing === 'new') setRemainingInstallments(v);
                      }}
                      className="num-inline block w-full min-w-0 rounded-xl border border-line bg-card px-3 py-2 text-base text-ink" />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="rec-inst-rem" className="block text-xs text-muted">剩余期数</label>
                    <input id="rec-inst-rem" type="text" inputMode="numeric" disabled={busy}
                      value={remainingInstallments}
                      onChange={e => setRemainingInstallments(e.target.value.replace(/\D/g, ''))}
                      className="num-inline block w-full min-w-0 rounded-xl border border-line bg-card px-3 py-2 text-base text-ink" />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* 更多设置（折叠面板：不挤占首屏） */}
          <div className="inset-surface border border-line">
            <button type="button" onClick={() => setShowMore(v => !v)}
              aria-expanded={showMore}
              className="flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left text-xs">
              <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                <SlidersHorizontal size={13} className="text-muted" aria-hidden="true" />
                <span>更多设置</span>
              </span>
              <span className="flex min-w-0 items-center gap-1 text-muted">
                <span className="truncate">{moreSummary}</span>
                {showMore ? <ChevronUp size={14} className="shrink-0" /> : <ChevronDown size={14} className="shrink-0" />}
              </span>
            </button>
            {showMore && (
              <div className="space-y-3 border-t border-line px-3.5 py-3">
                <div className="space-y-1">
                  <label htmlFor="rec-next-date" className="block text-xs font-medium text-muted">下次自动执行日期</label>
                  <input id="rec-next-date" type="date" disabled={busy} value={nextRunDate}
                    onChange={e => setNextRunDate(e.target.value)}
                    className={mobileInput + ' num-inline appearance-none'} />
                </div>

                <div className="space-y-1">
                  <label htmlFor="rec-merchant" className="block text-xs font-medium text-muted">商户名称（留空默认同规则名）</label>
                  <input id="rec-merchant" type="text" autoComplete="off" disabled={busy}
                    placeholder="如：链家、Apple、招商银行"
                    value={merchant} onChange={e => setMerchant(e.target.value)}
                    className={mobileInput} />
                </div>

                <div className="space-y-1">
                  <label htmlFor="rec-remark" className="block text-xs font-medium text-muted">自动写入备注（选填）</label>
                  <input id="rec-remark" type="text" autoComplete="off" disabled={busy}
                    placeholder="每期自动附带的说明"
                    value={remark} onChange={e => setRemark(e.target.value)}
                    className={mobileInput} />
                </div>

                {txType === 'expense' && (
                  <label className="flex cursor-pointer items-center justify-between gap-2 pt-0.5 text-xs font-medium">
                    <span>标记为可报销（计入报销池）</span>
                    <input role="switch" type="checkbox" className="ios-switch" disabled={busy}
                      style={{ '--switch-on': '#d97706' } as CSSProperties}
                      checked={isReimbursable} onChange={e => setIsReimbursable(e.target.checked)} />
                  </label>
                )}

                <label className="flex cursor-pointer items-center justify-between gap-2 text-xs font-medium">
                  <span>启用自动入账</span>
                  <input role="switch" type="checkbox" className="ios-switch" disabled={busy}
                    checked={active} onChange={e => setActive(e.target.checked)} />
                </label>
              </div>
            )}
          </div>

          {editing !== 'new' && (confirmDelete ? (
            <div className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs">
              <span className="font-medium text-[var(--danger)]">仅删规则，不影响已入账流水。确认？</span>
              <div className="flex shrink-0 gap-2">
                <button type="button" className="rounded-lg bg-card px-2.5 py-1 font-medium text-ink"
                  onClick={() => setConfirmDelete(false)}>取消</button>
                <button type="button" className="rounded-lg bg-[var(--danger)] px-2.5 py-1 font-semibold text-white"
                  onClick={() => void handleDelete(editing)}>确认删除</button>
              </div>
            </div>
          ) : (
            <button type="button" disabled={busy}
              className="w-full rounded-xl py-2.5 text-xs font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)]"
              onClick={() => setConfirmDelete(true)}>
              删除该固定账单
            </button>
          ))}
        </div>

        {/* 底部吸底固定操作栏（单手拇指随时可点） */}
        <div className="shrink-0 space-y-2 border-t border-line bg-card px-4 pt-3 pb-[calc(var(--safe-bottom)+12px)]">
          {error && <p role="alert" className="text-center text-xs font-medium text-[var(--danger)]">{error}</p>}
          <div className="grid grid-cols-3 gap-2">
            <button type="button" disabled={busy}
              className="btn-secondary inline-flex items-center justify-center gap-1 !py-3 text-sm"
              onClick={() => { setEditing(null); setError(''); }}>
              <ArrowLeft size={15} aria-hidden="true" />
              <span>返回</span>
            </button>
            <button type="submit" disabled={busy}
              className="btn-primary col-span-2 !py-3 text-sm font-semibold">
              {busy ? '保存中…' : editing === 'new' ? '确认新增' : '保存修改'}
            </button>
          </div>
        </div>
      </form>
    ) : (
      <div className="flex min-h-0 w-full min-w-0 max-w-full flex-1 flex-col overflow-hidden text-sm">
        <div className="min-h-0 w-full min-w-0 max-w-full flex-1 space-y-3.5 overflow-x-hidden overflow-y-auto overscroll-contain px-4 pt-1 pb-4">
          <section className="statement-card space-y-3 !p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <span className="text-xs font-medium" style={{ color: 'var(--statement-sub)' }}>
                  月均固定支出估算（{activeCount} 条启用中）
                </span>
                <MoneyDisplay cents={estMonthly} className="mt-0.5 text-[28px] font-bold leading-tight" />
              </div>
              <button type="button" disabled={running || loading} onClick={() => void handleRunDue()}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/40 bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-semibold text-accent hover:border-accent">
                <Play size={11} aria-hidden="true" />
                <span>{running ? '执行中…' : '执行到期'}</span>
              </button>
            </div>
            <p className="border-t pt-2 text-[11px]" style={{ borderColor: 'var(--statement-divider)', color: 'var(--statement-sub)' }}>
              每日 08:10 自动检查到期账单并幂等入账，不会重复记账
            </p>
          </section>

          {error && <p role="alert" className="text-xs font-medium text-[var(--danger)]">{error}</p>}

          {loading && !rules.length ? (
            <div className="space-y-2">
              {[0, 1].map(i => (
                <div key={i} className="inset-surface flex items-center gap-3 p-3">
                  <div className="skeleton size-10 rounded-2xl" />
                  <div className="flex-1 space-y-1.5">
                    <div className="skeleton h-3.5 w-28 rounded" />
                    <div className="skeleton h-3 w-40 rounded" />
                  </div>
                  <div className="skeleton h-6 w-11 rounded-full" />
                </div>
              ))}
            </div>
          ) : rules.length === 0 ? (
            <div className="inset-surface space-y-2.5 p-6 text-center text-xs">
              <span className="mx-auto grid size-11 place-items-center rounded-2xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
                <CalendarSync size={20} />
              </span>
              <p className="text-muted">配置房租、会员订阅、工资或分期账单后，系统会按期自动记账并递减分期期数。</p>
            </div>
          ) : (
            <div className="ledger-divider rounded-2xl border border-line bg-card">
              {rules.map(rule => {
                const cat = resolveCategory(rule.category, customCategories);
                const isPositive = rule.type === 'income';
                const hasInst = rule.totalInstallments !== null && rule.totalInstallments > 0;
                return (
                  <div key={rule.id}
                    className={'flex items-center gap-2 px-3 py-3 transition-opacity ' + (rule.active ? '' : 'opacity-60')}>
                    <button type="button" onClick={() => openEditForm(rule)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                      <CategoryIcon categoryId={rule.category} color={cat.color} emoji={cat.icon} size="sm" />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <strong className="truncate text-sm font-semibold text-ink">{rule.name}</strong>
                          {hasInst && (
                            <span className="shrink-0 rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                              {rule.remainingInstallments === 0
                                ? '已完结'
                                : `剩 ${rule.remainingInstallments ?? 0}/${rule.totalInstallments} 期`}
                            </span>
                          )}
                          {rule.isReimbursable && (
                            <span className="shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                              可报销
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-x-2 text-[11px] text-muted">
                          <span>{formatScheduleText(rule)}</span>
                          <span className="num-inline">下次 {rule.nextRunDate}</span>
                          <span>{rule.type === 'transfer' && rule.toAccount ? `${rule.payment} → ${rule.toAccount}` : rule.payment}</span>
                        </div>
                      </div>
                      <MoneyDisplay cents={rule.amountCents} currency={rule.currency}
                        prefix={rule.type === 'expense' ? '−' : isPositive ? '+' : ''}
                        className={'shrink-0 text-sm font-semibold ' +
                          (isPositive ? 'text-[var(--positive)]' : rule.type === 'transfer' ? 'text-muted' : 'text-ink')}
                        decimalClassName="text-[0.76em] font-medium opacity-70" />
                    </button>
                    <input role="switch" type="checkbox" className="ios-switch shrink-0"
                      aria-label={rule.active ? `暂停 ${rule.name}` : `启用 ${rule.name}`}
                      disabled={busy}
                      checked={rule.active}
                      onChange={() => void handleToggleActive(rule)} />
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 列表底栏吸底新增按钮 */}
        <div className="shrink-0 border-t border-line bg-card px-4 pt-3 pb-[calc(var(--safe-bottom)+12px)]">
          <button type="button" onClick={openNewForm}
            className="btn-primary inline-flex w-full items-center justify-center gap-1.5 !py-3 text-sm font-semibold">
            <Plus size={16} aria-hidden="true" />
            <span>新增固定账单 / 分期</span>
          </button>
        </div>
      </div>
    )}
  </Sheet>;
}

export default RecurringSheet;
