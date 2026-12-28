import { useEffect, useState, type CSSProperties } from 'react';
import {
  Archive, ArrowLeft, Banknote, CreditCard, Landmark, Plus, RefreshCw, TrendingUp, Wallet,
} from 'lucide-react';
import type {
  AccountDTO, AccountKind, AccountsSummaryResponse, CreateAccountInput, UpdateAccountInput,
} from '@shared/types';
import {
  createAccount, deleteAccount, getAccountsSummary, syncAccountsFromHistory, updateAccount,
} from '../api/client';
import { centsToYuan, formatMoney as money, parseAmount } from '../utils/format';
import { field, primary, Sheet } from './EditSheet';
import { MoneyDisplay } from './MoneyDisplay';

export interface AccountsSheetProps {
  onClose: () => void;
  onChanged?: () => void;
  onToast: (message: string) => void;
}

const ACCOUNT_KIND_META: Record<AccountKind, { label: string; color: string; Icon: typeof Wallet }> = {
  ewallet: { label: '电子钱包', color: '#10B981', Icon: Wallet },
  debit: { label: '储蓄卡', color: '#0A66E6', Icon: Landmark },
  credit: { label: '信用卡', color: '#F59E0B', Icon: CreditCard },
  cash: { label: '现金', color: '#64748B', Icon: Banknote },
  investment: { label: '理财投资', color: '#8B5CF6', Icon: TrendingUp },
};

const COLOR_SWATCHES = ['#0A66E6', '#10B981', '#F59E0B', '#EC4899', '#8B5CF6', '#0EA5E9', '#64748B'] as const;

export function AccountsSheet({ onClose, onChanged, onToast }: AccountsSheetProps) {
  const [data, setData] = useState<AccountsSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');
  const [showArchived, setShowArchived] = useState(false);

  // 表单视图：null = 列表页，'new' = 新建，AccountDTO = 编辑
  const [editing, setEditing] = useState<AccountDTO | 'new' | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<AccountKind>('debit');
  const [initialBalance, setInitialBalance] = useState('0');
  const [creditLimit, setCreditLimit] = useState('');
  const [billingDay, setBillingDay] = useState('');
  const [repaymentDay, setRepaymentDay] = useState('');
  const [color, setColor] = useState<string>(COLOR_SWATCHES[0]);
  const [includeInNetWorth, setIncludeInNetWorth] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function refreshList() {
    setLoading(true);
    setError('');
    try {
      const summary = await getAccountsSummary();
      setData(summary);
    } catch (e) {
      setError(e instanceof Error ? e.message : '账户列表加载失败');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refreshList();
  }, []);

  function openNewForm() {
    setEditing('new');
    setName('');
    setKind('debit');
    setInitialBalance('0');
    setCreditLimit('');
    setBillingDay('');
    setRepaymentDay('');
    setColor(ACCOUNT_KIND_META.debit.color);
    setIncludeInNetWorth(true);
    setConfirmDelete(false);
    setError('');
  }

  function openEditForm(acc: AccountDTO) {
    setEditing(acc);
    setName(acc.name);
    setKind(acc.kind);
    setInitialBalance(centsToYuan(acc.initialBalanceCents));
    setCreditLimit(acc.creditLimitCents > 0 ? centsToYuan(acc.creditLimitCents) : '');
    setBillingDay(acc.billingDay ? String(acc.billingDay) : '');
    setRepaymentDay(acc.repaymentDay ? String(acc.repaymentDay) : '');
    setColor(acc.color || ACCOUNT_KIND_META[acc.kind].color);
    setIncludeInNetWorth(acc.includeInNetWorth);
    setConfirmDelete(false);
    setError('');
  }

  async function handleSyncHistory() {
    if (syncing || busy) return;
    setSyncing(true);
    setError('');
    try {
      const res = await syncAccountsFromHistory();
      await refreshList();
      onChanged?.();
      onToast(res.created > 0 ? `已从历史流水自动补全 ${res.created} 个账户` : '历史流水中的账户均已同步');
    } catch (e) {
      onToast(e instanceof Error ? e.message : '同步历史账户失败');
    } finally {
      setSyncing(false);
    }
  }

  async function handleSaveForm() {
    if (busy || !editing) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError('请输入账户名称');
      return;
    }
    const initCents = initialBalance.trim() === '' ? 0 : parseAmount(initialBalance.trim());
    if (initCents === null) {
      setError('期初余额格式无效（支持正负数，最多两位小数）');
      return;
    }
    const limitCents = kind === 'credit' && creditLimit.trim()
      ? parseAmount(creditLimit.trim())
      : 0;
    if (limitCents === null || limitCents < 0) {
      setError('信用额度需为非负数字');
      return;
    }
    const parseDay = (raw: string) => {
      if (!raw.trim()) return null;
      const n = Number(raw.trim());
      return Number.isInteger(n) && n >= 1 && n <= 31 ? n : NaN;
    };
    const bDay = kind === 'credit' ? parseDay(billingDay) : null;
    const rDay = kind === 'credit' ? parseDay(repaymentDay) : null;
    if (Number.isNaN(bDay) || Number.isNaN(rDay)) {
      setError('账单日与还款日需为 1–31 之间的整数');
      return;
    }

    setBusy(true);
    setError('');
    try {
      if (editing === 'new') {
        const input: CreateAccountInput = {
          name: trimmed,
          kind,
          initialBalanceCents: initCents,
          creditLimitCents: limitCents,
          billingDay: bDay,
          repaymentDay: rDay,
          color,
          includeInNetWorth,
        };
        await createAccount(input);
        onToast(`已添加账户「${trimmed}」`);
      } else {
        const input: UpdateAccountInput = {
          name: trimmed,
          kind,
          initialBalanceCents: initCents,
          creditLimitCents: limitCents,
          billingDay: bDay,
          repaymentDay: rDay,
          color,
          includeInNetWorth,
        };
        await updateAccount(editing.id, input);
        onToast(`已更新账户「${trimmed}」`);
      }
      setEditing(null);
      await refreshList();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存账户失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleArchive(acc: AccountDTO) {
    if (busy) return;
    setBusy(true);
    try {
      await updateAccount(acc.id, { archived: !acc.archived });
      setEditing(null);
      await refreshList();
      onChanged?.();
      onToast(acc.archived ? `已恢复账户「${acc.name}」` : `已归档账户「${acc.name}」`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(acc: AccountDTO) {
    if (busy) return;
    setBusy(true);
    try {
      await deleteAccount(acc.id);
      setEditing(null);
      await refreshList();
      onChanged?.();
      onToast(`已删除账户「${acc.name}」`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败');
    } finally {
      setBusy(false);
    }
  }

  const activeItems = (data?.items ?? []).filter(a => !a.archived);
  const archivedItems = (data?.items ?? []).filter(a => a.archived);

  return <Sheet
    title={editing === 'new' ? '新增资产账户' : editing ? `编辑：${editing.name}` : '云端资产账户'}
    busy={busy || syncing}
    onClose={onClose}>
    {editing ? <form className="space-y-3.5 text-sm" onSubmit={e => { e.preventDefault(); void handleSaveForm(); }}>
      <fieldset disabled={busy} className="space-y-3.5">
        <div className="space-y-1.5">
          <label htmlFor="acc-name" className="block text-xs font-medium text-muted">账户名称</label>
          <input id="acc-name" className={field} autoComplete="off" required
            placeholder="如：招行工资卡、微信支付、招行信用卡…"
            value={name} onChange={e => setName(e.target.value)} />
        </div>

        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-muted">账户类型</span>
          <div className="flex flex-wrap gap-1.5">
            {(Object.entries(ACCOUNT_KIND_META) as [AccountKind, typeof ACCOUNT_KIND_META[AccountKind]][]).map(([id, meta]) => {
              const active = kind === id;
              const Icon = meta.Icon;
              return <button key={id} type="button" aria-pressed={active}
                onClick={() => { setKind(id); if (editing === 'new') setColor(meta.color); }}
                className={'inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ' +
                  (active
                    ? 'border-accent bg-accent text-white'
                    : 'border-line bg-[var(--card-soft)] text-ink hover:border-[var(--border-strong)]')}>
                <Icon size={13} aria-hidden="true" />
                <span>{meta.label}</span>
              </button>;
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="acc-init" className="block text-xs font-medium text-muted">
            期初余额（元，信用卡欠款可填负数）
          </label>
          <input id="acc-init" className={field + ' num-display text-lg font-semibold'}
            inputMode="decimal" autoComplete="off" spellCheck={false}
            placeholder="0.00" value={initialBalance} onChange={e => setInitialBalance(e.target.value)} />
        </div>

        {kind === 'credit' && <div className="inset-surface grid grid-cols-3 gap-2.5 border border-line p-3">
          <div className="col-span-3 space-y-1">
            <label htmlFor="acc-limit" className="block text-xs font-medium text-muted">信用额度（元，选填）</label>
            <input id="acc-limit" className={field + ' !bg-card num-inline'} inputMode="decimal"
              placeholder="如：50000" value={creditLimit} onChange={e => setCreditLimit(e.target.value)} />
          </div>
          <div className="col-span-3 grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label htmlFor="acc-bill-day" className="block text-xs font-medium text-muted">账单日（1–31）</label>
              <input id="acc-bill-day" className={field + ' !bg-card num-inline'} inputMode="numeric"
                placeholder="如：15" value={billingDay} onChange={e => setBillingDay(e.target.value)} />
            </div>
            <div className="space-y-1">
              <label htmlFor="acc-repay-day" className="block text-xs font-medium text-muted">还款日（1–31）</label>
              <input id="acc-repay-day" className={field + ' !bg-card num-inline'} inputMode="numeric"
                placeholder="如：5" value={repaymentDay} onChange={e => setRepaymentDay(e.target.value)} />
            </div>
          </div>
        </div>}

        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-muted">卡片配色</span>
          <div className="flex flex-wrap gap-2">
            {COLOR_SWATCHES.map(c => (
              <button key={c} type="button" aria-label={`选择颜色 ${c}`} aria-pressed={color === c}
                onClick={() => setColor(c)}
                className={'size-7 rounded-full border-2 transition-transform ' +
                  (color === c ? 'scale-110 border-ink' : 'border-transparent')}
                style={{ backgroundColor: c }} />
            ))}
          </div>
        </div>

        <label className="inset-surface flex cursor-pointer items-center justify-between gap-3 border border-line px-3.5 py-2.5 text-xs font-medium">
          <span>计入总净资产核算</span>
          <input role="switch" type="checkbox" className="ios-switch" checked={includeInNetWorth}
            onChange={e => setIncludeInNetWorth(e.target.checked)} />
        </label>

        {error && <p role="alert" className="text-xs font-medium text-[var(--danger)]">{error}</p>}

        <div className="grid grid-cols-3 gap-2 pt-1">
          <button type="button" className="btn-secondary inline-flex items-center justify-center gap-1"
            onClick={() => { setEditing(null); setError(''); }}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>返回</span>
          </button>
          <button type="submit" className={primary + ' col-span-2'}>
            {busy ? '保存中…' : editing === 'new' ? '确认添加' : '保存修改'}
          </button>
        </div>

        {editing !== 'new' && <div className="space-y-2 border-t border-line pt-3">
          <button type="button" disabled={busy}
            className="btn-secondary inline-flex w-full items-center justify-center gap-1.5 text-xs"
            onClick={() => void handleToggleArchive(editing)}>
            <Archive size={13} aria-hidden="true" />
            <span>{editing.archived ? '取消归档（恢复显示）' : '归档此账户（保留历史记录）'}</span>
          </button>

          {confirmDelete ? <div className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs">
            <span className="font-medium text-[var(--danger)]">仅移除账户配置，不影响历史流水。确认删除？</span>
            <div className="flex shrink-0 gap-2">
              <button type="button" className="rounded-lg bg-card px-2.5 py-1 font-medium text-ink"
                onClick={() => setConfirmDelete(false)}>取消</button>
              <button type="button" className="rounded-lg bg-[var(--danger)] px-2.5 py-1 font-semibold text-white"
                onClick={() => void handleDelete(editing)}>确认删除</button>
            </div>
          </div> : <button type="button" disabled={busy}
            className="w-full rounded-xl py-2 text-xs font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)]"
            onClick={() => setConfirmDelete(true)}>删除账户</button>}
        </div>}
      </fieldset>
    </form> : <div className="space-y-4 text-sm">
      <section className="statement-card space-y-3 !p-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <span className="text-xs font-medium" style={{ color: 'var(--statement-sub)' }}>净资产总览</span>
            {loading && !data ? <div className="skeleton mt-1.5 h-8 w-36 rounded-lg" />
              : <MoneyDisplay cents={data?.netWorthCents ?? 0} className="mt-0.5 text-[30px] font-bold leading-tight" />}
          </div>
          <button type="button" onClick={openNewForm}
            className="btn-primary inline-flex shrink-0 items-center gap-1 !rounded-full !px-3 !py-1.5 text-xs">
            <Plus size={13} aria-hidden="true" />
            <span>新增</span>
          </button>
        </div>

        <div className="statement-divider grid grid-cols-2 gap-3 border-t pt-3 text-xs">
          <div>
            <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>总资产</small>
            <b className="num-inline mt-0.5 block text-sm font-semibold text-[var(--positive)]">
              {data ? money(data.totalAssetsCents) : '—'}
            </b>
          </div>
          <div>
            <small className="block text-[11px]" style={{ color: 'var(--statement-sub)' }}>总负债</small>
            <b className="num-inline mt-0.5 block text-sm font-semibold text-[var(--danger)]">
              {data ? money(data.totalLiabilitiesCents) : '—'}
            </b>
          </div>
        </div>
      </section>

      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-muted">我的账户（{activeItems.length}）</span>
        <button type="button" disabled={syncing || loading} onClick={() => void handleSyncHistory()}
          className="inline-flex items-center gap-1 rounded-full border border-line bg-[var(--card-soft)] px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:border-accent">
          <RefreshCw size={12} className={syncing ? 'animate-spin' : ''} aria-hidden="true" />
          <span>{syncing ? '同步中…' : '从历史流水同步'}</span>
        </button>
      </div>

      {error && <p role="alert" className="text-xs font-medium text-[var(--danger)]">{error}</p>}

      {loading && !data ? <div className="space-y-2">
        {[0, 1, 2].map(i => (
          <div key={i} className="inset-surface flex items-center gap-3 p-3">
            <div className="skeleton size-10 rounded-2xl" />
            <div className="flex-1 space-y-1.5">
              <div className="skeleton h-3.5 w-24 rounded" />
              <div className="skeleton h-3 w-36 rounded" />
            </div>
            <div className="skeleton h-4 w-16 rounded" />
          </div>
        ))}
      </div> : activeItems.length === 0 ? <div className="inset-surface space-y-3 p-6 text-center text-xs">
        <p className="text-muted">还没有云端资产账户，可一键从历史账单自动发现，或手动添加。</p>
        <div className="flex justify-center gap-2">
          <button type="button" className="btn-secondary !py-2 text-xs" onClick={() => void handleSyncHistory()}>
            从历史流水同步
          </button>
          <button type="button" className="btn-primary !py-2 text-xs" onClick={openNewForm}>
            新增第一个账户
          </button>
        </div>
      </div> : <div className="ledger-divider rounded-2xl border border-line bg-card">
        {activeItems.map(acc => {
          const meta = ACCOUNT_KIND_META[acc.kind] ?? ACCOUNT_KIND_META.debit;
          const Icon = meta.Icon;
          const tint = acc.color || meta.color;
          const usedCredit = acc.kind === 'credit' && acc.balanceCents < 0 ? -acc.balanceCents : 0;
          const limitRatio = acc.kind === 'credit' && acc.creditLimitCents > 0
            ? Math.min(100, (usedCredit / acc.creditLimitCents) * 100)
            : 0;
          return <button key={acc.id} type="button" onClick={() => openEditForm(acc)}
            className="block w-full space-y-2 px-3.5 py-3 text-left transition-colors hover:bg-[var(--card-soft)]/70">
            <div className="flex items-center gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-2xl"
                style={{ backgroundColor: `${tint}18`, color: tint, border: `1px solid ${tint}2c` } as CSSProperties}
                aria-hidden="true">
                <Icon size={18} />
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <strong className="truncate text-sm font-semibold text-ink">{acc.name}</strong>
                  <span className="shrink-0 rounded-md bg-[var(--card-soft)] px-1.5 py-0.5 text-[10px] text-muted">
                    {meta.label}
                  </span>
                  {!acc.includeInNetWorth && <span className="shrink-0 rounded-md bg-[var(--card-soft)] px-1.5 py-0.5 text-[10px] text-muted">不计净资产</span>}
                </div>
                <div className="flex flex-wrap gap-x-2 text-[11px] text-muted">
                  {acc.txCount !== undefined && <span>{acc.txCount} 笔关联流水</span>}
                  {acc.kind === 'credit' && acc.creditLimitCents > 0 && <span>额度 {money(acc.creditLimitCents)}</span>}
                  {acc.kind === 'credit' && acc.billingDay && <span>账单日 {acc.billingDay} 号</span>}
                  {acc.kind === 'credit' && acc.repaymentDay && <span>还款日 {acc.repaymentDay} 号</span>}
                </div>
              </div>
              <MoneyDisplay cents={acc.balanceCents}
                className={'shrink-0 text-sm font-semibold ' +
                  (acc.balanceCents < 0 ? 'text-[var(--danger)]' : 'text-ink')}
                decimalClassName="text-[0.76em] font-medium opacity-70" />
            </div>
            {acc.kind === 'credit' && acc.creditLimitCents > 0 && (
              <div className="space-y-1 pl-[52px]">
                <div className="h-1.5 overflow-hidden rounded-full bg-[var(--card-soft)]">
                  <div className="h-full rounded-full transition-[width] duration-300"
                    style={{
                      width: `${Math.max(usedCredit > 0 ? 3 : 0, limitRatio)}%`,
                      backgroundColor: limitRatio > 85 ? 'var(--danger)' : tint,
                    }} />
                </div>
              </div>
            )}
          </button>;
        })}
      </div>}

      {archivedItems.length > 0 && <div className="space-y-2">
        <button type="button" className="text-xs font-medium text-muted hover:text-ink"
          onClick={() => setShowArchived(v => !v)}>
          {showArchived ? '隐藏' : '查看'}已归档账户（{archivedItems.length}）
        </button>
        {showArchived && <div className="ledger-divider rounded-2xl border border-line bg-card opacity-75">
          {archivedItems.map(acc => (
            <button key={acc.id} type="button" onClick={() => openEditForm(acc)}
              className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs hover:bg-[var(--card-soft)]">
              <span className="truncate font-medium">{acc.name}（已归档）</span>
              <span className="num-inline font-semibold">{money(acc.balanceCents)}</span>
            </button>
          ))}
        </div>}
      </div>}
    </div>}
  </Sheet>;
}

export default AccountsSheet;
