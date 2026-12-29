import { useEffect, useState, type CSSProperties } from 'react';
import { ArrowLeft, ArrowRight, CalendarSync, Play, Plus } from 'lucide-react';
import {
  getCategoriesForType, getDefaultCategoryForType, getSubcategories, resolveCategory,
} from '@shared/categories';
import type {
  CreateRecurringRuleInput, CustomCategory, RecurringFrequency, RecurringRuleDTO,
  UpdateRecurringRuleInput,
} from '@shared/types';
import {
  createRecurringRule, deleteRecurringRule, listRecurringRules, runDueRecurringRules,
  updateRecurringRule,
} from '../api/client';
import { BASE_PAYMENTS, loadBankCards } from '../utils/bankCards';
import { centsToYuan, dateKey, formatMoney as money, parseAmount } from '../utils/format';
import { loadLastPayment } from '../utils/quickTemplates';
import { CategoryIcon } from './CategoryIcon';
import { field, primary, Sheet } from './EditSheet';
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

const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;

function formatScheduleText(rule: RecurringRuleDTO): string {
  if (rule.frequency === 'weekly') {
    const label = WEEKDAY_LABELS[Math.max(0, Math.min(6, (rule.dayOfWeek || 1) - 1))] ?? '周一';
    return `每${label}`;
  }
  if (rule.frequency === 'yearly') {
    return `每年 ${rule.monthOfYear} 月 ${rule.dayOfMonth} 日`;
  }
  return `每月 ${rule.dayOfMonth} 号`;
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

export function RecurringSheet({
  customCategories = [],
  onClose,
  onChanged,
  onToast,
}: RecurringSheetProps) {
  const [rules, setRules] = useState<RecurringRuleDTO[]>([]);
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
  const [category, setCategory] = useState('housing');
  const [subcategory, setSubcategory] = useState('');
  const [merchant, setMerchant] = useState('');
  const [payment, setPayment] = useState(() => loadLastPayment());
  const [toAccount, setToAccount] = useState('');
  const [remark, setRemark] = useState('');
  const [isReimbursable, setIsReimbursable] = useState(false);
  const [frequency, setFrequency] = useState<RecurringFrequency>('monthly');
  const [dayOfMonth, setDayOfMonth] = useState('1');
  const [dayOfWeek, setDayOfWeek] = useState(1);
  const [monthOfYear, setMonthOfYear] = useState('1');
  const [nextRunDate, setNextRunDate] = useState(() => dateKey(new Date()));
  const [hasInstallments, setHasInstallments] = useState(false);
  const [totalInstallments, setTotalInstallments] = useState('12');
  const [remainingInstallments, setRemainingInstallments] = useState('12');
  const [active, setActive] = useState(true);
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
  }, []);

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
    setDayOfMonth(String(today.getDate()));
    setDayOfWeek(today.getDay() === 0 ? 7 : today.getDay());
    setMonthOfYear(String(today.getMonth() + 1));
    setNextRunDate(dateKey(today));
    setHasInstallments(false);
    setTotalInstallments('12');
    setRemainingInstallments('12');
    setActive(true);
    setConfirmDelete(false);
    setError('');
  }

  function openEditForm(rule: RecurringRuleDTO) {
    setEditing(rule);
    setName(rule.name);
    setTxType(rule.type);
    setAmountText(centsToYuan(rule.amountCents));
    setCategory(rule.category);
    setSubcategory(rule.subcategory);
    setMerchant(rule.merchant);
    setPayment(rule.payment || '微信支付');
    setToAccount(rule.toAccount ?? '');
    setRemark(rule.remark);
    setIsReimbursable(rule.isReimbursable);
    setFrequency(rule.frequency);
    setDayOfMonth(String(rule.dayOfMonth || 1));
    setDayOfWeek(rule.dayOfWeek || 1);
    setMonthOfYear(String(rule.monthOfYear || 1));
    setNextRunDate(rule.nextRunDate || dateKey(new Date()));
    const inst = rule.totalInstallments !== null && rule.totalInstallments > 0;
    setHasInstallments(inst);
    setTotalInstallments(inst ? String(rule.totalInstallments) : '12');
    setRemainingInstallments(rule.remainingInstallments !== null ? String(rule.remainingInstallments) : '12');
    setActive(rule.active);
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
      setError('请填写固定账单名称');
      return;
    }
    const amountCents = parseAmount(amountText);
    if (!amountCents || amountCents <= 0) {
      setError('请输入大于 0 的金额，最多两位小数');
      return;
    }
    const dom = Math.max(1, Math.min(31, Math.floor(Number(dayOfMonth) || 1)));
    const moy = Math.max(1, Math.min(12, Math.floor(Number(monthOfYear) || 1)));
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
  const allAccounts = [...BASE_PAYMENTS.filter(p => p !== '银行卡'), ...bankCards];
  const activeCount = rules.filter(r => r.active).length;
  const estMonthly = estimateMonthlyCents(rules);

  return <Sheet
    title={editing === 'new' ? '新增固定账单 / 分期' : editing ? `编辑：${editing.name}` : '固定账单与分期'}
    busy={busy || running}
    onClose={onClose}>
    {editing ? <form className="space-y-3.5 text-sm" onSubmit={e => { e.preventDefault(); void handleSaveForm(); }}>
      <fieldset disabled={busy} className="space-y-3.5">
        <div className="space-y-1.5">
          <label htmlFor="rec-name" className="block text-xs font-medium text-muted">规则名称</label>
          <input id="rec-name" className={field} autoComplete="off" required
            placeholder="如：房租、iCloud+、手机 12 期免息、工资…"
            value={name} onChange={e => setName(e.target.value)} />
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="col-span-2 segmented grid-cols-3" role="group" aria-label="类型">
            {(['expense', 'income', 'transfer'] as const).map(id => (
              <button key={id} type="button" className="segmented-item !py-1.5 text-xs"
                aria-pressed={txType === id} onClick={() => handleTypeChange(id)}>
                {TX_TYPE_LABELS[id]}
              </button>
            ))}
          </div>

          <div className="col-span-2 space-y-1.5">
            <label htmlFor="rec-amount" className="block text-xs font-medium text-muted">每期金额（元）</label>
            <input id="rec-amount" className={field + ' num-display text-lg font-semibold'}
              inputMode="decimal" autoComplete="off" spellCheck={false} required
              placeholder="0.00" value={amountText} onChange={e => setAmountText(e.target.value)} />
          </div>
        </div>

        <div className="inset-surface space-y-2.5 border border-line p-3">
          <div className="segmented grid-cols-3" role="group" aria-label="重复周期">
            {(['monthly', 'weekly', 'yearly'] as const).map(f => (
              <button key={f} type="button" className="segmented-item !py-1 text-xs"
                aria-pressed={frequency === f} onClick={() => setFrequency(f)}>
                {FREQ_LABELS[f]}
              </button>
            ))}
          </div>

          {frequency === 'monthly' && (
            <div className="flex items-center justify-between gap-2 text-xs">
              <label htmlFor="rec-dom" className="font-medium text-muted">每月扣款 / 入账日（1–31）</label>
              <input id="rec-dom" type="number" min={1} max={31} value={dayOfMonth}
                onChange={e => setDayOfMonth(e.target.value)}
                className="num-inline w-20 rounded-xl border border-line bg-card px-2.5 py-1.5 text-center text-sm text-ink" />
            </div>
          )}

          {frequency === 'weekly' && (
            <div className="flex flex-wrap gap-1">
              {WEEKDAY_LABELS.map((label, idx) => {
                const day = idx + 1;
                return <button key={label} type="button" aria-pressed={dayOfWeek === day}
                  onClick={() => setDayOfWeek(day)}
                  className={'rounded-full border px-2.5 py-1 text-xs font-medium ' +
                    (dayOfWeek === day
                      ? 'border-accent bg-accent text-white'
                      : 'border-line bg-card text-ink')}>
                  {label}
                </button>;
              })}
            </div>
          )}

          {frequency === 'yearly' && (
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="space-y-1">
                <label htmlFor="rec-moy" className="block text-muted">月份（1–12）</label>
                <input id="rec-moy" type="number" min={1} max={12} value={monthOfYear}
                  onChange={e => setMonthOfYear(e.target.value)}
                  className="num-inline w-full rounded-xl border border-line bg-card px-2.5 py-1.5 text-sm text-ink" />
              </div>
              <div className="space-y-1">
                <label htmlFor="rec-ydom" className="block text-muted">日期（1–31）</label>
                <input id="rec-ydom" type="number" min={1} max={31} value={dayOfMonth}
                  onChange={e => setDayOfMonth(e.target.value)}
                  className="num-inline w-full rounded-xl border border-line bg-card px-2.5 py-1.5 text-sm text-ink" />
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-line pt-2 text-xs">
            <label htmlFor="rec-next-date" className="font-medium text-muted">下次执行日期</label>
            <input id="rec-next-date" type="date" value={nextRunDate}
              onChange={e => setNextRunDate(e.target.value)}
              className="num-inline rounded-xl border border-line bg-card px-2.5 py-1.5 text-xs text-ink" />
          </div>
        </div>

        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-muted">分类</span>
          <div className="flex flex-wrap gap-1.5">
            {categories.map(c => {
              const isSelected = category === c.id;
              return <button key={c.id} type="button" aria-pressed={isSelected}
                onClick={() => { setCategory(c.id); setSubcategory(''); }}
                className={'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
                  (isSelected
                    ? 'border-accent bg-accent text-white'
                    : 'border-line bg-[var(--card-soft)] text-ink')}>
                <CategoryIcon categoryId={c.id} color={isSelected ? '#ffffff' : c.color} emoji={c.icon} size="xs" />
                <span>{c.name}</span>
              </button>;
            })}
          </div>
          {subs.length > 0 && <div className="no-scrollbar flex gap-1.5 overflow-x-auto pt-1">
            {subs.map(s => (
              <button key={s} type="button" aria-pressed={subcategory === s}
                onClick={() => setSubcategory(subcategory === s ? '' : s)}
                className={'shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ' +
                  (subcategory === s ? 'border-accent bg-accent text-white' : 'border-line bg-[var(--card-soft)] text-muted')}>
                {s}
              </button>
            ))}
          </div>}
        </div>

        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-muted">{txType === 'transfer' ? '转出账户' : '账户 / 支付方式'}</span>
          <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5">
            {allAccounts.map(acc => (
              <button key={acc} type="button" aria-pressed={payment === acc}
                onClick={() => setPayment(acc)}
                className={'shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium ' +
                  (payment === acc ? 'border-accent bg-accent text-white' : 'border-line bg-[var(--card-soft)] text-ink')}>
                {acc}
              </button>
            ))}
          </div>
        </div>

        {txType === 'transfer' && <div className="space-y-1.5">
          <span className="flex items-center gap-1 text-xs font-medium text-muted">
            <ArrowRight size={12} className="text-accent" aria-hidden="true" />
            <span>转入账户</span>
          </span>
          <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5">
            {allAccounts.map(acc => (
              <button key={acc} type="button" aria-pressed={toAccount === acc}
                onClick={() => setToAccount(toAccount === acc ? '' : acc)}
                className={'shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium ' +
                  (toAccount === acc ? 'border-accent bg-accent text-white' : 'border-line bg-[var(--card-soft)] text-ink')}>
                {acc}
              </button>
            ))}
          </div>
        </div>}

        <div className="grid grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <label htmlFor="rec-merchant" className="block text-xs font-medium text-muted">商户（选填）</label>
            <input id="rec-merchant" className={field + ' !py-2'} autoComplete="off"
              placeholder="默认同规则名" value={merchant} onChange={e => setMerchant(e.target.value)} />
          </div>
          <div className="space-y-1">
            <label htmlFor="rec-remark" className="block text-xs font-medium text-muted">备注（选填）</label>
            <input id="rec-remark" className={field + ' !py-2'} autoComplete="off"
              placeholder="自动写入流水" value={remark} onChange={e => setRemark(e.target.value)} />
          </div>
        </div>

        <div className="inset-surface space-y-2.5 border border-line p-3 text-xs">
          <label className="flex cursor-pointer items-center justify-between gap-2 font-medium">
            <span>分期账单（扣完自动停用）</span>
            <input role="switch" type="checkbox" className="ios-switch" checked={hasInstallments}
              onChange={e => setHasInstallments(e.target.checked)} />
          </label>
          {hasInstallments && <div className="grid grid-cols-2 gap-2 pt-1">
            <div className="space-y-1">
              <label htmlFor="rec-inst-total" className="block text-muted">总期数</label>
              <input id="rec-inst-total" type="number" min={1} max={360} value={totalInstallments}
                onChange={e => {
                  setTotalInstallments(e.target.value);
                  if (editing === 'new') setRemainingInstallments(e.target.value);
                }}
                className="num-inline w-full rounded-xl border border-line bg-card px-2.5 py-1.5 text-sm text-ink" />
            </div>
            <div className="space-y-1">
              <label htmlFor="rec-inst-rem" className="block text-muted">剩余期数</label>
              <input id="rec-inst-rem" type="number" min={0} max={360} value={remainingInstallments}
                onChange={e => setRemainingInstallments(e.target.value)}
                className="num-inline w-full rounded-xl border border-line bg-card px-2.5 py-1.5 text-sm text-ink" />
            </div>
          </div>}
        </div>

        <div className="flex flex-wrap gap-2">
          {txType === 'expense' && <label className="inset-surface inline-flex cursor-pointer items-center gap-2 border border-line px-3 py-2 text-xs font-medium">
            <span>可报销</span>
            <input role="switch" type="checkbox" className="ios-switch"
              style={{ '--switch-on': '#d97706' } as CSSProperties}
              checked={isReimbursable} onChange={e => setIsReimbursable(e.target.checked)} />
          </label>}
          <label className="inset-surface inline-flex cursor-pointer items-center gap-2 border border-line px-3 py-2 text-xs font-medium">
            <span>启用自动入账</span>
            <input role="switch" type="checkbox" className="ios-switch" checked={active}
              onChange={e => setActive(e.target.checked)} />
          </label>
        </div>

        {error && <p role="alert" className="text-xs font-medium text-[var(--danger)]">{error}</p>}

        <div className="grid grid-cols-3 gap-2 pt-1">
          <button type="button" className="btn-secondary inline-flex items-center justify-center gap-1"
            onClick={() => { setEditing(null); setError(''); }}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>返回</span>
          </button>
          <button type="submit" className={primary + ' col-span-2'}>
            {busy ? '保存中…' : editing === 'new' ? '确认新增' : '保存修改'}
          </button>
        </div>

        {editing !== 'new' && (confirmDelete ? <div className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs">
          <span className="font-medium text-[var(--danger)]">仅删除规则，不影响已入账流水。确认删除？</span>
          <div className="flex shrink-0 gap-2">
            <button type="button" className="rounded-lg bg-card px-2.5 py-1 font-medium text-ink"
              onClick={() => setConfirmDelete(false)}>取消</button>
            <button type="button" className="rounded-lg bg-[var(--danger)] px-2.5 py-1 font-semibold text-white"
              onClick={() => void handleDelete(editing)}>确认删除</button>
          </div>
        </div> : <button type="button" disabled={busy}
          className="w-full rounded-xl py-2 text-xs font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)]"
          onClick={() => setConfirmDelete(true)}>删除该固定账单</button>)}
      </fieldset>
    </form> : <div className="space-y-4 text-sm">
      <section className="statement-card space-y-3 !p-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <span className="text-xs font-medium" style={{ color: 'var(--statement-sub)' }}>
              月均固定支出估算（{activeCount} 条启用中）
            </span>
            <MoneyDisplay cents={estMonthly} className="mt-0.5 text-[28px] font-bold leading-tight" />
          </div>
          <button type="button" onClick={openNewForm}
            className="btn-primary inline-flex shrink-0 items-center gap-1 !rounded-full !px-3 !py-1.5 text-xs">
            <Plus size={13} aria-hidden="true" />
            <span>新增</span>
          </button>
        </div>
        <div className="flex items-center justify-between gap-2 border-t pt-2.5 text-xs"
          style={{ borderColor: 'var(--statement-divider)' }}>
          <span style={{ color: 'var(--statement-sub)' }}>每日 08:10 Cron 自动入账，也可手动触发</span>
          <button type="button" disabled={running || loading} onClick={() => void handleRunDue()}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/40 bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-semibold text-accent hover:border-accent">
            <Play size={11} aria-hidden="true" />
            <span>{running ? '执行中…' : '执行到期入账'}</span>
          </button>
        </div>
      </section>

      {error && <p role="alert" className="text-xs font-medium text-[var(--danger)]">{error}</p>}

      {loading && !rules.length ? <div className="space-y-2">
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
      </div> : rules.length === 0 ? <div className="inset-surface space-y-3 p-6 text-center text-xs">
        <span className="mx-auto grid size-11 place-items-center rounded-2xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
          <CalendarSync size={20} />
        </span>
        <p className="text-muted">配置房租、会员订阅、工资或分期账单后，系统会按期自动记账并递减分期期数。</p>
        <button type="button" className="btn-primary !py-2 text-xs" onClick={openNewForm}>
          新增第一条固定账单
        </button>
      </div> : <div className="ledger-divider rounded-2xl border border-line bg-card">
        {rules.map(rule => {
          const cat = resolveCategory(rule.category, customCategories);
          const isPositive = rule.type === 'income';
          const hasInst = rule.totalInstallments !== null && rule.totalInstallments > 0;
          return <div key={rule.id}
            className={'flex items-center gap-2 px-3 py-3 transition-opacity ' + (rule.active ? '' : 'opacity-60')}>
            <button type="button" onClick={() => openEditForm(rule)}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
              <CategoryIcon categoryId={rule.category} color={cat.color} emoji={cat.icon} size="sm" />
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <strong className="truncate text-sm font-semibold text-ink">{rule.name}</strong>
                  {hasInst && <span className="shrink-0 rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                    {rule.remainingInstallments === 0
                      ? '已完结'
                      : `剩余 ${rule.remainingInstallments ?? 0}/${rule.totalInstallments} 期`}
                  </span>}
                  {rule.isReimbursable && <span className="shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                    可报销
                  </span>}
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
          </div>;
        })}
      </div>}
    </div>}
  </Sheet>;
}

export default RecurringSheet;
