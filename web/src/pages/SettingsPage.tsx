import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  CalendarSync, Check, ChevronRight, Copy, CreditCard, Database, Download, FileSpreadsheet,
  Landmark, Pencil, Plus, RotateCcw, ScanFace, Tags, Trash2, Upload,
} from 'lucide-react';
import { EXPENSE_CATEGORIES } from '@shared/categories';
import type {
  AccountsSummaryResponse, AppSettings, AuthStatusResponse, CategoryBudgetDTO,
  CreateTransactionInput, CustomCategory, MerchantRuleDTO, PasskeyCredentialDTO,
  RecurringRuleDTO, UpdateSettingsInput,
} from '@shared/types';
import {
  deleteCategoryBudget, deletePasskey, deleteRule, downloadFullBackup, getAccountsSummary,
  importFullBackup, isPasskeySupported, listCategoryBudgets, listPasskeys, listRecurringRules,
  listRules, registerPasskey, updateSettings, upsertCategoryBudget,
} from '../api/client';
import { AccountsSheet } from '../components/AccountsSheet';
import { BillImportSheet } from '../components/BillImportSheet';
import { CategoryIcon } from '../components/CategoryIcon';
import { RecurringSheet } from '../components/RecurringSheet';
import { CORE_THEMES, EXTRA_SKINS, type useTheme } from '../hooks/useTheme';
import { addBankCard, loadBankCards, removeBankCard, resetBankCards } from '../utils/bankCards';
import { centsToYuan, formatMoney, parseAmount } from '../utils/format';
import { useIconStyle } from '../utils/iconStyle';

export interface SettingsPageProps {
  settings: AppSettings;
  providers: AuthStatusResponse['providers'];
  themeState: Pick<ReturnType<typeof useTheme>, 'theme' | 'skin' | 'customAccent' | 'setTheme' | 'setSkin' | 'setCustomAccent'>;
  offlineQueue: readonly (CreateTransactionInput & { id: string })[];
  isOnline: boolean;
  syncing: boolean;
  onSettingsChange: (settings: AppSettings) => void;
  onDataChanged?: () => void;
  onSyncNow: () => void;
  onRemoveOfflineItem: (id: string) => void;
  onLogout: () => void;
  onToast: (message: string) => void;
}

const themeMeta = {
  apple: {
    bg: '#f2f4f8', card: '#ffffff', ink: '#0c1322', accent: '#0a66e6',
    tagline: '冷白纯纸 · 蓝宝石环', dots: false,
  },
  fintech: {
    bg: '#070b11', card: '#101a28', ink: '#eef4fb', accent: '#2dd4bf',
    tagline: '黑曜石屏 · 等宽终端', dots: false,
  },
  cream: {
    bg: '#f7f1e3', card: '#fffdf7', ink: '#2a1f16', accent: '#a64b24',
    tagline: '点阵纸感 · 衬线手账', dots: true,
  },
} as const;

const panel = 'card space-y-4';
const row = 'flex flex-wrap items-center justify-between gap-2.5';
const CUSTOM_CAT_COLORS = ['#FF9500', '#0A66E6', '#6366F1', '#EC4899', '#10B981', '#F59E0B', '#EF4444', '#8B5CF6'] as const;
const CUSTOM_CAT_EMOJIS = ['🏷️', '☕', '🎯', '✈️', '📚', '🏋️', '🎸', '🪴', '🧴', '🎁', '🔧', '💼'] as const;
const KIND_LABELS: Record<'expense' | 'income' | 'transfer', string> = {
  expense: '支出',
  income: '收入',
  transfer: '转账',
};

export function SettingsPage({ settings, providers, themeState, offlineQueue, isOnline, syncing,
  onSettingsChange, onDataChanged, onSyncNow, onRemoveOfflineItem, onLogout, onToast }: SettingsPageProps) {
  const { theme, skin, customAccent, setTheme, setSkin, setCustomAccent } = themeState;
  const [iconStyle, setIconStyle] = useIconStyle();
  const [budget, setBudget] = useState(() => centsToYuan(settings.monthlyBudgetCents));
  const [saving, setSaving] = useState(false);
  const [rules, setRules] = useState<MerchantRuleDTO[]>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [deleting, setDeleting] = useState<number>();
  const [confirmRuleId, setConfirmRuleId] = useState<number | null>(null);
  const [confirmOfflineId, setConfirmOfflineId] = useState<string | null>(null);
  const [confirmResetCards, setConfirmResetCards] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [bankCards, setBankCards] = useState<string[]>(() => loadBankCards());
  const [newCard, setNewCard] = useState('');
  const [accountsSummary, setAccountsSummary] = useState<AccountsSummaryResponse>();
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [recurringRules, setRecurringRules] = useState<RecurringRuleDTO[]>([]);
  const [recurringOpen, setRecurringOpen] = useState(false);
  const [passkeys, setPasskeys] = useState<PasskeyCredentialDTO[]>([]);
  const [passkeyName, setPasskeyName] = useState('');
  const [bindingPasskey, setBindingPasskey] = useState(false);
  const [confirmPasskeyId, setConfirmPasskeyId] = useState<string | null>(null);
  const passkeySupported = isPasskeySupported();
  const [catBudgets, setCatBudgets] = useState<CategoryBudgetDTO[]>([]);
  const [budgetCatId, setBudgetCatId] = useState<string>(EXPENSE_CATEGORIES[0]!.id);
  const [catBudgetInput, setCatBudgetInput] = useState('');
  const [savingCatBudget, setSavingCatBudget] = useState(false);
  const [catFormOpen, setCatFormOpen] = useState(false);
  const [editingCatId, setEditingCatId] = useState<string | null>(null);
  const [catName, setCatName] = useState('');
  const [catKind, setCatKind] = useState<'expense' | 'income' | 'transfer'>('expense');
  const [catIcon, setCatIcon] = useState<string>(CUSTOM_CAT_EMOJIS[0]);
  const [catColor, setCatColor] = useState<string>(CUSTOM_CAT_COLORS[0]);
  const [catSubsInput, setCatSubsInput] = useState('');
  const [backingUp, setBackingUp] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [pendingBackup, setPendingBackup] = useState<{
    fileName: string;
    payload: unknown;
    summaryText: string;
  } | null>(null);
  const [lastImportSummary, setLastImportSummary] = useState('');
  const [billImportOpen, setBillImportOpen] = useState(false);
  const backupInputRef = useRef<HTMLInputElement>(null);
  const endpoint = window.location.origin + '/api/ingest';

  useEffect(() => setBudget(centsToYuan(settings.monthlyBudgetCents)), [settings.monthlyBudgetCents]);
  useEffect(() => {
    if (!isOnline) return;
    let active = true;
    setFailed(false);
    listRules().then(({ items }) => { if (active) setRules(items); })
      .catch(() => { if (active) setFailed(true); });
    getAccountsSummary().then(data => { if (active) setAccountsSummary(data); }).catch(() => {});
    listCategoryBudgets().then(({ items }) => { if (active) setCatBudgets(items); }).catch(() => {});
    listRecurringRules().then(({ items }) => { if (active) setRecurringRules(items); }).catch(() => {});
    listPasskeys().then(({ items }) => { if (active) setPasskeys(items); }).catch(() => {});
    return () => { active = false; };
  }, [retry, isOnline]);

  useEffect(() => {
    const existing = catBudgets.find(b => b.categoryId === budgetCatId);
    setCatBudgetInput(existing ? centsToYuan(existing.monthlyBudgetCents) : '');
  }, [budgetCatId, catBudgets]);

  async function save(input: UpdateSettingsInput, doneToast = '设置已保存') {
    setSaving(true);
    if (input.theme) {
      setTheme(input.theme);
      setSkin('default');
    }
    try {
      const updated = await updateSettings(input);
      onSettingsChange(updated);
      onToast(doneToast);
    } catch (error) {
      if (input.theme) {
        setTheme(theme);
        setSkin(skin);
      }
      onToast(error instanceof Error ? error.message : '设置保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  async function removeRule(id: number) {
    setDeleting(id);
    try {
      await deleteRule(id);
      setRules(items => items?.filter(rule => rule.id !== id));
      setConfirmRuleId(null);
      onToast('商户规则已删除');
    } catch (error) {
      onToast(error instanceof Error ? error.message : '删除失败，请重试');
    } finally {
      setDeleting(undefined);
    }
  }

  async function handleSaveCategoryBudget() {
    if (savingCatBudget || !isOnline) return;
    const cents = parseAmount(catBudgetInput);
    if (cents === null || cents <= 0) {
      onToast('请输入大于 0 的分类月预算金额');
      return;
    }
    setSavingCatBudget(true);
    try {
      const updated = await upsertCategoryBudget(budgetCatId, cents);
      setCatBudgets(prev => [...prev.filter(b => b.categoryId !== budgetCatId), updated]);
      onDataChanged?.();
      onToast('分类月预算已保存');
    } catch (error) {
      onToast(error instanceof Error ? error.message : '保存分类预算失败');
    } finally {
      setSavingCatBudget(false);
    }
  }

  async function handleRemoveCategoryBudget(categoryId: string) {
    if (savingCatBudget || !isOnline) return;
    setSavingCatBudget(true);
    try {
      await deleteCategoryBudget(categoryId);
      setCatBudgets(prev => prev.filter(b => b.categoryId !== categoryId));
      onDataChanged?.();
      onToast('已清除该分类月预算');
    } catch (error) {
      onToast(error instanceof Error ? error.message : '清除分类预算失败');
    } finally {
      setSavingCatBudget(false);
    }
  }

  function openNewCustomCategory() {
    setEditingCatId(null);
    setCatName('');
    setCatKind('expense');
    setCatIcon(CUSTOM_CAT_EMOJIS[0]);
    setCatColor(CUSTOM_CAT_COLORS[0]);
    setCatSubsInput('');
    setCatFormOpen(true);
  }

  function openEditCustomCategory(cat: CustomCategory) {
    setEditingCatId(cat.id);
    setCatName(cat.name);
    setCatKind(cat.kind ?? 'expense');
    setCatIcon(cat.icon || CUSTOM_CAT_EMOJIS[0]);
    setCatColor(cat.color || CUSTOM_CAT_COLORS[0]);
    setCatSubsInput(cat.subcategories.join('、'));
    setCatFormOpen(true);
  }

  async function handleSaveCustomCategory() {
    const trimmed = catName.trim();
    if (!trimmed) {
      onToast('请填写自定义分类名称');
      return;
    }
    const subcategories = Array.from(new Set(
      catSubsInput.split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean),
    )).slice(0, 12);
    const id = editingCatId ?? `custom_${Date.now().toString(36)}`;
    const nextItem: CustomCategory = {
      id,
      name: trimmed.slice(0, 16),
      icon: catIcon.trim() || '🏷️',
      color: catColor,
      kind: catKind,
      subcategories,
    };
    const nextList = editingCatId
      ? settings.customCategories.map(c => c.id === editingCatId ? nextItem : c)
      : [...settings.customCategories, nextItem];
    await save({ customCategories: nextList }, editingCatId ? '已更新自定义分类' : '已新增自定义分类');
    setCatFormOpen(false);
    setEditingCatId(null);
    onDataChanged?.();
  }

  async function handleDeleteCustomCategory(id: string) {
    const nextList = settings.customCategories.filter(c => c.id !== id);
    await save({ customCategories: nextList }, '已删除自定义分类');
    onDataChanged?.();
  }

  const expenseCategoriesForBudget = [
    ...EXPENSE_CATEGORIES,
    ...settings.customCategories.filter(c => !c.kind || c.kind === 'expense'),
  ];
  const activeAccountsCount = (accountsSummary?.items ?? []).filter(a => !a.archived).length;

  async function handleBindPasskey() {
    if (bindingPasskey || !isOnline || !passkeySupported) return;
    setBindingPasskey(true);
    try {
      const cred = await registerPasskey(passkeyName.trim() || undefined);
      setPasskeys(prev => [cred, ...prev.filter(p => p.id !== cred.id)]);
      setPasskeyName('');
      onToast(`已绑定生物识别设备「${cred.deviceName}」`);
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'NotAllowedError' || name === 'AbortError') {
        onToast('已取消绑定通行密钥');
      } else {
        onToast(error instanceof Error ? error.message : '绑定失败，请重试');
      }
    } finally {
      setBindingPasskey(false);
    }
  }

  async function handleDeletePasskey(id: string) {
    if (bindingPasskey || !isOnline) return;
    setBindingPasskey(true);
    try {
      await deletePasskey(id);
      setPasskeys(prev => prev.filter(p => p.id !== id));
      setConfirmPasskeyId(null);
      onToast('已移除该通行密钥');
    } catch (error) {
      onToast(error instanceof Error ? error.message : '移除失败，请重试');
    } finally {
      setBindingPasskey(false);
    }
  }

  const activeRecurringCount = recurringRules.filter(r => r.active).length;

  async function copyEndpoint() {
    try {
      await navigator.clipboard.writeText(endpoint);
      onToast('接口地址已复制到剪贴板');
    } catch {
      onToast('无法自动复制，请长按上方地址手动复制');
    }
  }

  async function handleExportBackup() {
    if (backingUp || restoring) return;
    setBackingUp(true);
    try {
      await downloadFullBackup();
      onToast('全库 JSON 备份已导出');
    } catch (error) {
      onToast(error instanceof Error ? error.message : '全库备份导出失败，请检查网络后重试');
    } finally {
      setBackingUp(false);
    }
  }

  async function handleSelectBackupFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const rawText = await file.text();
      const parsed: unknown = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        onToast('备份文件格式无效：需为全库 JSON 对象');
        return;
      }
      const obj = parsed as Record<string, unknown>;
      const dataNode = (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data))
        ? obj.data as Record<string, unknown>
        : obj;
      const countOf = (key: string) => Array.isArray(dataNode[key]) ? (dataNode[key] as unknown[]).length : 0;
      const parts: string[] = [];
      const txCount = countOf('transactions');
      const reimbCount = countOf('reimbursePayouts') || countOf('reimburse_payouts');
      const debtCount = countOf('debtRecords') || countOf('debt_records');
      const ruleCount = countOf('merchantRules') || countOf('merchant_rules');
      if (txCount > 0) parts.push(`流水 ${txCount} 笔`);
      if (reimbCount > 0) parts.push(`报销到账 ${reimbCount} 笔`);
      if (debtCount > 0) parts.push(`借还 ${debtCount} 笔`);
      if (ruleCount > 0) parts.push(`规则 ${ruleCount} 条`);
      setPendingBackup({
        fileName: file.name,
        payload: parsed,
        summaryText: parts.length ? parts.join(' · ') : '已读取 JSON 备份内容',
      });
      setLastImportSummary('');
    } catch {
      onToast('无法解析 JSON 文件，请确认选择的是有效的全库备份文件');
    }
  }

  async function handleConfirmImport() {
    if (!pendingBackup || restoring) return;
    setRestoring(true);
    try {
      const res = await importFullBackup(pendingBackup.payload);
      const imp = res.imported;
      const skip = res.skipped;
      const totalImported = imp.transactions + imp.reimbursePayouts + imp.debtRecords + imp.merchantRules + imp.settings;
      const totalSkipped = skip.transactions + skip.reimbursePayouts + skip.debtRecords + skip.merchantRules + skip.settings;
      const detail = `新增 ${totalImported} 项（流水 ${imp.transactions}、报销 ${imp.reimbursePayouts}、借还 ${imp.debtRecords}、规则 ${imp.merchantRules}、设置 ${imp.settings}），跳过重复 ${totalSkipped} 项`;
      setLastImportSummary(detail);
      setPendingBackup(null);
      setRetry(n => n + 1);
      onToast(`全库导入完成：新增 ${totalImported} 项，跳过重复 ${totalSkipped} 项`);
    } catch (error) {
      onToast(error instanceof Error ? error.message : '导入失败，请检查备份格式或网络后重试');
    } finally {
      setRestoring(false);
    }
  }

  return <div className="space-y-5 text-sm">
    <header className="space-y-0.5">
      <h1 className="text-xl font-semibold tracking-tight">偏好设置</h1>
      <p className="text-xs text-muted">主题材质、预算、银行卡、AI 引擎与离线同步</p>
    </header>

    <div className="space-y-2">
      <h2 className="section-kicker font-sans">外观与材质</h2>
      <section className={panel}>
        <div className="grid grid-cols-3 gap-2.5" role="group" aria-label="核心主题">
          {CORE_THEMES.map(({ id, name }) => {
            const meta = themeMeta[id];
            const active = theme === id && skin === 'default';
            return <button key={id} type="button" disabled={saving} aria-pressed={theme === id}
              onClick={() => void save({ theme: id }, `已切换为${name}`)}
              className={'relative rounded-2xl border p-2 text-left text-xs transition-colors ' +
                (theme === id
                  ? 'border-accent bg-[var(--accent-soft)] text-ink'
                  : 'border-line bg-card text-muted hover:border-[var(--border-strong)] hover:text-ink')}>
              <span className="mb-2 block rounded-xl border border-black/10 p-2"
                style={{
                  backgroundColor: meta.bg,
                  backgroundImage: meta.dots ? 'radial-gradient(rgba(116,86,56,0.28) 1px, transparent 1px)' : undefined,
                  backgroundSize: meta.dots ? '8px 8px' : undefined,
                }} aria-hidden="true">
                <span className="flex items-center justify-between rounded-lg p-1.5" style={{ background: meta.card }}>
                  <span className="space-y-1">
                    <span className="block h-2 w-8 rounded-full" style={{ background: meta.ink, opacity: 0.85 }} />
                    <span className="block h-1 w-5 rounded-full" style={{ background: meta.ink, opacity: 0.3 }} />
                  </span>
                  <span className="size-4 rounded-full border-2" style={{ borderColor: meta.accent }} />
                </span>
              </span>
              <span className="flex items-center justify-between gap-1 font-semibold text-ink">
                <span className="truncate">{name}</span>
                {active && <Check size={13} className="shrink-0 text-accent" aria-hidden="true" />}
              </span>
              <span className="mt-0.5 block truncate text-[10px] text-muted">{meta.tagline}</span>
            </button>;
          })}
        </div>

        <div className="space-y-2">
          <h3 className="font-sans text-xs font-medium text-muted">更多个性皮肤</h3>
          <div className="flex flex-wrap gap-2" role="group" aria-label="个性皮肤">
            {EXTRA_SKINS.map(({ id, color, name }) => <button key={id} type="button" disabled={saving}
              aria-pressed={skin === id} onClick={() => setSkin(id)}
              className={'inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ' +
                (skin === id
                  ? 'border-accent bg-[var(--accent-soft)] text-accent'
                  : 'border-line bg-card text-ink hover:border-[var(--border-strong)]')}>
              <span className="size-2.5 rounded-full" style={{ background: color ?? themeMeta[theme].accent }} aria-hidden="true" />
              <span>{id === 'default' ? '跟随主题' : name}</span>
            </button>)}
          </div>
        </div>

        <div className={row + ' border-t border-line pt-3'}>
          <label htmlFor="custom-accent" className="flex items-center gap-3 text-xs font-medium text-ink">
            <span>自定义强调色</span>
            <input id="custom-accent" name="customAccent" type="color"
              className="h-8 w-10 cursor-pointer rounded-lg border border-line bg-transparent p-0.5"
              value={customAccent?.replace(/^#(.)(.)(.)$/, '#$1$1$2$2$3$3') ??
                EXTRA_SKINS.find(item => item.id === skin)?.color ?? themeMeta[theme].accent}
              onChange={e => setCustomAccent(e.target.value)} />
          </label>
          <button type="button" className="btn-secondary !py-1.5 text-xs" disabled={!customAccent}
            onClick={() => setCustomAccent(null)}>恢复默认色</button>
        </div>

        <div className="space-y-2 border-t border-line pt-3">
          <div className={row}>
            <div className="space-y-0.5">
              <span className="block text-xs font-medium text-ink">分类图标风格</span>
              <span className="block text-[11px] text-muted">全局实时生效于明细、报表与记一笔</span>
            </div>
            <div className="flex items-center gap-1.5">
              <CategoryIcon categoryId="food" color="#FF9500" emoji="🍜" size="xs" />
              <CategoryIcon categoryId="transport" color="#007AFF" emoji="🚇" size="xs" />
              <CategoryIcon categoryId="ai" color="#6366F1" emoji="🤖" size="xs" />
            </div>
          </div>
          <div className="segmented grid-cols-2" role="group" aria-label="图标风格">
            {([['vector', '极简矢量'], ['emoji', '经典 Emoji']] as const).map(([id, label]) => (
              <button key={id} type="button" className="segmented-item !py-1.5 text-xs"
                aria-pressed={iconStyle === id}
                onClick={() => { setIconStyle(id); onToast(`已切换为${label}图标`); }}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </section>
    </div>

    <div className="space-y-2">
      <h2 className="section-kicker font-sans">账本与支付账户</h2>
      <button type="button" disabled={!isOnline} onClick={() => setAccountsOpen(true)}
        className="card flex w-full items-center justify-between gap-3 text-left transition-colors hover:border-accent/50 disabled:opacity-60">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
            <Landmark size={18} />
          </span>
          <div className="min-w-0 space-y-0.5">
            <strong className="block text-sm font-semibold text-ink">资产账户管理</strong>
            <p className="truncate text-xs text-muted">
              {!isOnline
                ? '离线模式下暂不可编辑云端账户'
                : accountsSummary && activeAccountsCount > 0
                  ? `净资产 ${formatMoney(accountsSummary.netWorthCents)} · 共 ${activeAccountsCount} 个活跃账户`
                  : '同步储蓄卡、信用卡与电子钱包，自动追踪余额与净资产'}
            </p>
          </div>
        </div>
        <ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
      </button>

      <button type="button" disabled={!isOnline} onClick={() => setRecurringOpen(true)}
        className="card flex w-full items-center justify-between gap-3 text-left transition-colors hover:border-accent/50 disabled:opacity-60">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
            <CalendarSync size={18} />
          </span>
          <div className="min-w-0 space-y-0.5">
            <strong className="block text-sm font-semibold text-ink">固定账单与分期</strong>
            <p className="truncate text-xs text-muted">
              {!isOnline
                ? '离线模式下暂不可管理固定账单'
                : activeRecurringCount > 0
                  ? `${activeRecurringCount} 条自动入账规则运行中（每日 Cron 自动记账）`
                  : '设置房租、会员订阅与分期账单，到期自动入账'}
            </p>
          </div>
        </div>
        <ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
      </button>

      <form className={panel} onSubmit={event => {
        event.preventDefault();
        const monthlyBudgetCents = parseAmount(budget);
        if (monthlyBudgetCents === null || monthlyBudgetCents < 0) return onToast('请输入非负金额，最多两位小数');
        void save({ monthlyBudgetCents }, '月预算已保存');
      }}>
        <div className="space-y-1.5">
          <label htmlFor="monthly-budget" className="block text-xs font-medium text-muted">每月总预算上限（{settings.currency}）</label>
          <div className="flex items-center gap-2">
            <input id="monthly-budget" name="monthlyBudget" autoComplete="off" spellCheck={false}
              className="num-inline min-w-0 flex-1 rounded-xl border border-line bg-[var(--card-soft)] px-3.5 py-2.5 text-sm font-medium text-ink"
              inputMode="decimal" placeholder="例如 4000.00…" disabled={saving}
              value={budget} onChange={e => setBudget(e.target.value)} />
            <button type="submit" className="btn-primary shrink-0 !py-2.5 text-sm" disabled={saving}>
              {saving ? '保存中…' : '保存预算'}
            </button>
          </div>
        </div>
      </form>

      <section className={panel}>
        <div className={row}>
          <h3 className="font-sans text-sm font-semibold">分类月预算</h3>
          <span className="text-xs text-muted">已设 {catBudgets.length} 项</span>
        </div>

        <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {expenseCategoriesForBudget.map(cat => {
            const active = budgetCatId === cat.id;
            const hasSet = catBudgets.some(b => b.categoryId === cat.id);
            return <button key={cat.id} type="button" aria-pressed={active}
              onClick={() => setBudgetCatId(cat.id)}
              className={'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
                (active
                  ? 'border-accent bg-accent text-white'
                  : hasSet
                    ? 'border-accent/45 bg-[var(--accent-soft)] text-accent'
                    : 'border-line bg-[var(--card-soft)] text-ink')}>
              <CategoryIcon categoryId={cat.id} color={active ? '#ffffff' : cat.color} emoji={cat.icon} size="xs" />
              <span>{cat.name}</span>
            </button>;
          })}
        </div>

        <div className="flex items-center gap-2">
          <label htmlFor="cat-budget-input" className="sr-only">分类月预算金额</label>
          <input id="cat-budget-input" inputMode="decimal" autoComplete="off" spellCheck={false}
            disabled={!isOnline || savingCatBudget}
            placeholder="输入该分类每月上限（元）…"
            value={catBudgetInput} onChange={e => setCatBudgetInput(e.target.value)}
            className="num-inline min-w-0 flex-1 rounded-xl border border-line bg-[var(--card-soft)] px-3.5 py-2 text-sm text-ink placeholder:text-muted" />
          <button type="button" disabled={!isOnline || savingCatBudget || !catBudgetInput.trim()}
            onClick={() => void handleSaveCategoryBudget()}
            className="btn-primary shrink-0 !py-2 text-xs">
            {savingCatBudget ? '保存中…' : '设为预算'}
          </button>
        </div>

        {catBudgets.length > 0 && <div className="ledger-divider">
          {catBudgets.map(item => {
            const cat = expenseCategoriesForBudget.find(c => c.id === item.categoryId);
            return <div key={item.categoryId} className={row + ' py-2 first:pt-0 last:pb-0'}>
              <span className="inline-flex min-w-0 items-center gap-2">
                <CategoryIcon categoryId={item.categoryId} color={cat?.color} emoji={cat?.icon ?? '📦'} size="xs" />
                <strong className="truncate text-xs font-semibold text-ink">{cat?.name ?? item.categoryId}</strong>
              </span>
              <div className="flex items-center gap-2">
                <span className="num-inline text-xs font-semibold text-ink">{formatMoney(item.monthlyBudgetCents)}/月</span>
                <button type="button" disabled={!isOnline || savingCatBudget}
                  onClick={() => void handleRemoveCategoryBudget(item.categoryId)}
                  className="rounded-lg px-2 py-0.5 text-xs font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)]">
                  清除
                </button>
              </div>
            </div>;
          })}
        </div>}
      </section>

      <section className={panel}>
        <div className={row}>
          <div className="flex items-center gap-1.5">
            <Tags size={15} className="text-accent" aria-hidden="true" />
            <h3 className="font-sans text-sm font-semibold">自定义分类管理</h3>
          </div>
          <button type="button" disabled={saving || !isOnline} onClick={openNewCustomCategory}
            className="inline-flex items-center gap-1 rounded-full border border-accent/40 bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-semibold text-accent hover:border-accent">
            <Plus size={12} aria-hidden="true" />
            <span>新增分类</span>
          </button>
        </div>

        {catFormOpen && <div className="inset-surface space-y-3 border border-accent/35 p-3 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <div className="col-span-2 space-y-1">
              <label htmlFor="custom-cat-name" className="block font-medium text-muted">分类名称</label>
              <input id="custom-cat-name" autoComplete="off" value={catName} onChange={e => setCatName(e.target.value)}
                placeholder="如：摄影器材、房贷基金、副业收入…"
                className="w-full rounded-xl border border-line bg-card px-3 py-2 text-sm text-ink" />
            </div>
            <div className="col-span-2 space-y-1">
              <span className="block font-medium text-muted">适用类型</span>
              <div className="segmented grid-cols-3">
                {(['expense', 'income', 'transfer'] as const).map(k => (
                  <button key={k} type="button" aria-pressed={catKind === k}
                    onClick={() => setCatKind(k)} className="segmented-item !py-1 text-xs">
                    {KIND_LABELS[k]}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <span className="block font-medium text-muted">图标（可点选或输入 Emoji）</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {CUSTOM_CAT_EMOJIS.map(em => (
                <button key={em} type="button" onClick={() => setCatIcon(em)}
                  className={'grid size-8 place-items-center rounded-xl border text-base ' +
                    (catIcon === em ? 'border-accent bg-[var(--accent-soft)]' : 'border-line bg-card')}>
                  {em}
                </button>
              ))}
              <input aria-label="自定义 Emoji" value={catIcon} onChange={e => setCatIcon(e.target.value)}
                className="w-12 rounded-xl border border-line bg-card px-2 py-1 text-center text-sm" />
            </div>
          </div>

          <div className="space-y-1">
            <span className="block font-medium text-muted">主题配色</span>
            <div className="flex flex-wrap gap-2">
              {CUSTOM_CAT_COLORS.map(c => (
                <button key={c} type="button" aria-label={`配色 ${c}`} onClick={() => setCatColor(c)}
                  className={'size-6 rounded-full border-2 ' + (catColor === c ? 'scale-110 border-ink' : 'border-transparent')}
                  style={{ backgroundColor: c }} />
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="custom-cat-subs" className="block font-medium text-muted">快捷细项标签（顿号或逗号分隔，选填）</label>
            <input id="custom-cat-subs" autoComplete="off" value={catSubsInput}
              onChange={e => setCatSubsInput(e.target.value)}
              placeholder="如：镜头、胶卷、修图软件"
              className="w-full rounded-xl border border-line bg-card px-3 py-2 text-sm text-ink" />
          </div>

          <div className="flex items-center justify-end gap-2">
            <button type="button" className="btn-secondary !py-1.5 text-xs"
              onClick={() => { setCatFormOpen(false); setEditingCatId(null); }}>取消</button>
            <button type="button" disabled={saving || !catName.trim()} className="btn-primary !py-1.5 text-xs"
              onClick={() => void handleSaveCustomCategory()}>
              {saving ? '保存中…' : editingCatId ? '保存修改' : '确认新增'}
            </button>
          </div>
        </div>}

        {settings.customCategories.length === 0 ? (
          <p className="text-xs text-muted">暂无自定义分类，可按你的记账习惯扩展专属分类与细项。</p>
        ) : (
          <div className="ledger-divider">
            {settings.customCategories.map(cat => (
              <div key={cat.id} className={row + ' py-2.5 first:pt-0 last:pb-0'}>
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <CategoryIcon categoryId={cat.id} color={cat.color} emoji={cat.icon} size="sm" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <strong className="truncate text-sm font-medium text-ink">{cat.name}</strong>
                      <span className="rounded-md bg-[var(--card-soft)] px-1.5 py-0.5 text-[10px] text-muted">
                        {KIND_LABELS[cat.kind ?? 'expense']}
                      </span>
                    </div>
                    {cat.subcategories.length > 0 && (
                      <p className="truncate text-[11px] text-muted">{cat.subcategories.join(' · ')}</p>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button type="button" aria-label={`编辑 ${cat.name}`} disabled={saving}
                    onClick={() => openEditCustomCategory(cat)}
                    className="rounded-lg p-1.5 text-muted hover:bg-[var(--card-soft)] hover:text-ink">
                    <Pencil size={13} aria-hidden="true" />
                  </button>
                  <button type="button" aria-label={`删除 ${cat.name}`} disabled={saving}
                    onClick={() => void handleDeleteCustomCategory(cat.id)}
                    className="rounded-lg p-1.5 text-[var(--danger)] hover:bg-[var(--danger-soft)]">
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className={panel}>
        <div className={row}>
          <h3 className="font-sans text-sm font-semibold">我的银行卡</h3>
          {confirmResetCards ? <div className="flex items-center gap-2 text-xs">
            <button type="button" className="text-muted hover:text-ink" onClick={() => setConfirmResetCards(false)}>取消</button>
            <button type="button" className="font-semibold text-[var(--danger)]" onClick={() => {
              setBankCards(resetBankCards());
              setConfirmResetCards(false);
              onToast('已恢复默认银行卡列表');
            }}>确认恢复</button>
          </div> : <button type="button"
            className="inline-flex items-center gap-1 text-xs text-muted transition-colors hover:text-ink"
            onClick={() => setConfirmResetCards(true)}>
            <RotateCcw size={12} aria-hidden="true" />
            <span>恢复默认</span>
          </button>}
        </div>
        <div className="flex flex-wrap gap-2">
          {bankCards.map(card => <span key={card}
            className="inline-flex items-center gap-1.5 rounded-full border border-line bg-[var(--card-soft)] px-3 py-1.5 text-xs font-medium">
            <CreditCard size={13} className="text-muted" aria-hidden="true" />
            <span>{card}</span>
            <button type="button" aria-label={`移除 ${card}`}
              className="ml-0.5 rounded-full px-1 text-muted transition-colors hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
              onClick={() => { setBankCards(removeBankCard(card)); onToast(`已移除「${card}」`); }}>×</button>
          </span>)}
        </div>
        <form className="flex items-center gap-2" onSubmit={e => {
          e.preventDefault();
          const name = newCard.trim();
          if (!name) return;
          setBankCards(addBankCard(name));
          setNewCard('');
          onToast(`已添加「${name}」`);
        }}>
          <label htmlFor="new-bank-card" className="sr-only">添加银行卡名称</label>
          <input id="new-bank-card" name="bankCard" autoComplete="off" spellCheck={false}
            className="min-w-0 flex-1 rounded-xl border border-line bg-[var(--card-soft)] px-3.5 py-2.5 text-sm text-ink placeholder:text-muted"
            value={newCard} onChange={e => setNewCard(e.target.value)}
            placeholder="如：招行信用卡、工行工资卡…" />
          <button type="submit" className="btn-primary shrink-0 !py-2.5 text-sm" disabled={!newCard.trim()}>添加银行卡</button>
        </form>
      </section>
    </div>

    <div className="space-y-2">
      <h2 className="section-kicker font-sans">智能识别与同步</h2>
      <section className={panel}>
        <div className="flex items-start gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
            <ScanFace size={16} />
          </span>
          <div className="min-w-0 space-y-0.5">
            <h3 className="font-sans text-sm font-semibold">面容 ID / 通行密钥（<span translate="no">Passkey</span>）</h3>
            <p className="text-xs leading-relaxed text-muted">
              绑定本机面容 ID 或触控 ID 后，下次打开账本可一键无感解锁，6 位 PIN 仍可随时兜底。
            </p>
          </div>
        </div>

        {!passkeySupported ? (
          <p className="text-xs text-muted">当前浏览器暂不支持 WebAuthn 通行密钥，请在 iPhone Safari 或现代浏览器中使用。</p>
        ) : (
          <>
            <form className="flex items-center gap-2" onSubmit={e => { e.preventDefault(); void handleBindPasskey(); }}>
              <label htmlFor="passkey-device-name" className="sr-only">设备备注名称</label>
              <input id="passkey-device-name" autoComplete="off" spellCheck={false}
                disabled={!isOnline || bindingPasskey}
                value={passkeyName} onChange={e => setPasskeyName(e.target.value)}
                placeholder="设备备注，如：我的 iPhone…"
                className="min-w-0 flex-1 rounded-xl border border-line bg-[var(--card-soft)] px-3.5 py-2 text-sm text-ink placeholder:text-muted" />
              <button type="submit" disabled={!isOnline || bindingPasskey}
                className="btn-primary shrink-0 !py-2 text-xs">
                {bindingPasskey ? '绑定中…' : '绑定当前设备'}
              </button>
            </form>

            {passkeys.length > 0 && <div className="ledger-divider">
              {passkeys.map(cred => (
                <div key={cred.id} className={row + ' py-2 first:pt-0 last:pb-0'}>
                  <div className="min-w-0 flex-1">
                    <strong className="block truncate text-xs font-semibold text-ink">{cred.deviceName}</strong>
                    <p className="text-[11px] text-muted">
                      绑定于 {cred.createdAt.slice(0, 10)}
                      {cred.lastUsedAt ? ` · 最近使用 ${cred.lastUsedAt.slice(0, 10)}` : ''}
                    </p>
                  </div>
                  {confirmPasskeyId === cred.id ? <div className="flex items-center gap-2 text-xs">
                    <button type="button" className="text-muted hover:text-ink"
                      onClick={() => setConfirmPasskeyId(null)}>取消</button>
                    <button type="button" disabled={bindingPasskey}
                      className="rounded-lg bg-[var(--danger-soft)] px-2.5 py-1 font-semibold text-[var(--danger)]"
                      onClick={() => void handleDeletePasskey(cred.id)}>确认移除</button>
                  </div> : <button type="button" disabled={bindingPasskey || !isOnline}
                    className="rounded-lg px-2 py-1 text-xs font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)]"
                    onClick={() => setConfirmPasskeyId(cred.id)}>移除</button>}
                </div>
              ))}
            </div>}
          </>
        )}
      </section>

      <section className={panel}>
        <h3 className="font-sans text-sm font-semibold"><span translate="no">AI</span> 引擎偏好</h3>
        <div className="segmented grid-cols-4" role="group" aria-label="AI 引擎偏好">
          {(['auto', 'gemini', 'openai', 'fallback'] as const).map(aiProvider =>
            <button key={aiProvider} type="button" className="segmented-item" disabled={saving}
              aria-pressed={settings.aiProvider === aiProvider}
              onClick={() => void save({ aiProvider }, '已更新 AI 引擎偏好')}>
              <span translate={aiProvider === 'gemini' || aiProvider === 'openai' ? 'no' : undefined}>
                {{ auto: '自动', gemini: 'Gemini', openai: 'OpenAI', fallback: '本地规则' }[aiProvider]}
              </span>
            </button>)}
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          {(['gemini', 'openai'] as const).map(id => <span key={id}
            className="inline-flex items-center gap-1.5 rounded-full border border-line bg-[var(--card-soft)] px-3 py-1.5">
            <span className={'size-2 rounded-full ' + (providers[id] ? 'bg-[var(--positive)]' : 'bg-muted/40')} aria-hidden="true" />
            <span translate="no" className="font-medium">{id === 'gemini' ? 'Gemini' : 'OpenAI'}</span>
            <span className="text-muted">{providers[id] ? '密钥已配置' : '未配置密钥'}</span>
          </span>)}
        </div>
      </section>

      <section className={panel}>
        <h3 className="font-sans text-sm font-semibold">私有商户记忆规则</h3>
        {!isOnline ? <p className="text-xs text-muted">离线模式下暂不加载云端商户规则，连网后可查看与管理。</p>
          : failed ? <div className="space-y-2">
          <p className="text-xs text-muted">商户规则未能加载</p>
          <button type="button" className="btn-secondary text-xs" onClick={() => setRetry(n => n + 1)}>重新加载</button>
        </div>
          : !rules ? <p className="text-xs text-muted" role="status">正在加载规则…</p>
          : !rules.length ? <p className="text-xs text-muted">修改任意流水的分类后，系统会自动记住该商户规则。</p>
          : <div className="ledger-divider">
            {rules.map(rule => <div className={row + ' py-2.5 first:pt-0 last:pb-0'} key={rule.id}>
              <div className="min-w-0 flex-1">
                <strong className="block truncate font-medium">{rule.merchantPattern}</strong>
                <p className="text-xs text-muted">
                  {settings.customCategories.find(c => c.id === rule.category)?.name ?? rule.category}
                  {rule.subcategory ? ` / ${rule.subcategory}` : ''}
                  <span className="ml-2">命中 {rule.hitCount} 次</span>
                </p>
              </div>
              {confirmRuleId === rule.id ? <div className="flex items-center gap-2 text-xs">
                <button type="button" className="text-muted hover:text-ink" onClick={() => setConfirmRuleId(null)}>取消</button>
                <button type="button" disabled={deleting !== undefined}
                  className="rounded-lg bg-[var(--danger-soft)] px-2.5 py-1 font-semibold text-[var(--danger)]"
                  onClick={() => void removeRule(rule.id)}>
                  {deleting === rule.id ? '删除中…' : '确认删除'}
                </button>
              </div> : <button type="button" disabled={deleting !== undefined}
                className="rounded-lg px-2.5 py-1 text-xs font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger-soft)]"
                onClick={() => setConfirmRuleId(rule.id)}>删除</button>}
            </div>)}
          </div>}
      </section>

      <section className={panel}>
        <h3 className="font-sans text-sm font-semibold">离线同步队列</h3>
        <div className={row}>
          <div className="flex items-center gap-2 text-xs font-medium">
            <span className={'size-2 rounded-full ' + (isOnline ? 'bg-[var(--positive)]' : 'bg-amber-500')} aria-hidden="true" />
            <span>{isOnline ? '网络在线' : '当前离线'}，待同步 {offlineQueue.length} 笔</span>
          </div>
          <button type="button" className="btn-primary !py-2 text-xs"
            disabled={syncing || (isOnline && !offlineQueue.length)}
            onClick={() => onSyncNow()}>
            {syncing ? (isOnline ? '同步中…' : '连线中…') : (isOnline ? '立即同步' : '重连并同步')}
          </button>
        </div>
        {offlineQueue.length > 0 && <div className="ledger-divider">
          {offlineQueue.map(item => <div key={item.id} className={row + ' py-2 first:pt-0 last:pb-0'}>
            <span className="min-w-0 flex-1 truncate font-medium">{item.merchant || item.category}</span>
            <span className="num-inline shrink-0 font-semibold">{formatMoney(item.amountCents, item.currency ?? settings.currency)}</span>
            {confirmOfflineId === item.id ? <div className="flex items-center gap-2 text-xs">
              <button type="button" className="text-muted hover:text-ink" onClick={() => setConfirmOfflineId(null)}>取消</button>
              <button type="button" disabled={syncing}
                className="rounded-lg bg-[var(--danger-soft)] px-2 py-1 font-semibold text-[var(--danger)]"
                onClick={() => { onRemoveOfflineItem(item.id); setConfirmOfflineId(null); }}>确认移除</button>
            </div> : <button type="button" disabled={syncing}
              className="rounded-lg px-2 py-1 text-xs font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)]"
              onClick={() => setConfirmOfflineId(item.id)}>移除</button>}
          </div>)}
        </div>}
      </section>

      <section className={panel}>
        <div className="flex items-start gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
            <FileSpreadsheet size={16} />
          </span>
          <div className="min-w-0 space-y-0.5">
            <h3 className="font-sans text-sm font-semibold">微信 / 支付宝账单智能导入（CSV）</h3>
            <p className="text-xs leading-relaxed text-muted">
              自动识别 UTF-8 / GBK 编码，本地脱敏交易单号与卡尾号，AI 批量分类并按 ±3 分钟自动去重。
            </p>
          </div>
        </div>
        <button type="button" className="btn-primary inline-flex w-full items-center justify-center gap-1.5 !py-2.5 text-xs font-semibold"
          disabled={!isOnline} onClick={() => setBillImportOpen(true)}>
          <Upload size={14} aria-hidden="true" />
          <span>{isOnline ? '选择微信 / 支付宝 CSV 导入' : '离线模式下暂不可用'}</span>
        </button>
      </section>

      <section className={panel}>
        <div className="flex items-start gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
            <Database size={16} />
          </span>
          <div className="min-w-0 space-y-0.5">
            <h3 className="font-sans text-sm font-semibold">全库备份与恢复（JSON）</h3>
            <p className="text-xs leading-relaxed text-muted">
              完整打包流水、报销池、借还账本、商户规则与设置；恢复默认幂等合并，不覆盖已有记录。
            </p>
          </div>
        </div>

        <input ref={backupInputRef} type="file" accept=".json,application/json" className="sr-only"
          aria-label="选择全库 JSON 备份文件" onChange={e => void handleSelectBackupFile(e)} />

        <div className="grid grid-cols-2 gap-2.5">
          <button type="button" className="btn-secondary inline-flex items-center justify-center gap-1.5 !py-2.5 text-xs font-semibold"
            disabled={!isOnline || backingUp || restoring} onClick={() => void handleExportBackup()}>
            <Download size={14} aria-hidden="true" />
            <span>{backingUp ? '导出中…' : '导出全库 JSON'}</span>
          </button>
          <button type="button" className="btn-primary inline-flex items-center justify-center gap-1.5 !py-2.5 text-xs font-semibold"
            disabled={!isOnline || backingUp || restoring} onClick={() => backupInputRef.current?.click()}>
            <Upload size={14} aria-hidden="true" />
            <span>{restoring ? '导入中…' : '选择 JSON 导入'}</span>
          </button>
        </div>

        {!isOnline && <p className="text-xs text-muted">离线模式下暂不可导出或恢复云端全库备份。</p>}

        {pendingBackup && <div className="inset-surface space-y-2.5 border border-accent/35 p-3 text-xs">
          <div className="space-y-0.5">
            <strong className="block truncate font-semibold text-ink">待导入：{pendingBackup.fileName}</strong>
            <p className="text-muted">{pendingBackup.summaryText}</p>
          </div>
          <div className="flex items-center justify-end gap-2">
            <button type="button" disabled={restoring} className="btn-secondary !py-1.5 text-xs"
              onClick={() => setPendingBackup(null)}>取消</button>
            <button type="button" disabled={restoring} className="btn-primary !py-1.5 text-xs"
              onClick={() => void handleConfirmImport()}>
              {restoring ? '合并导入中…' : '确认合并导入'}
            </button>
          </div>
        </div>}

        {lastImportSummary && <p role="status" aria-live="polite"
          className="rounded-xl border border-[var(--positive)]/30 bg-[var(--positive-soft)] px-3 py-2 text-xs font-medium text-[var(--positive)]">
          {lastImportSummary}
        </p>}
      </section>

      <section className={panel}>
        <h3 className="font-sans text-sm font-semibold"><span translate="no">iPhone</span> 快捷指令接口</h3>
        <div className="inset-surface flex items-center justify-between gap-2 p-3">
          <code translate="no" className="min-w-0 flex-1 select-all break-all text-xs text-ink">{endpoint}</code>
          <button type="button" className="btn-secondary inline-flex shrink-0 items-center gap-1.5 !py-1.5 text-xs"
            onClick={() => void copyEndpoint()}>
            <Copy size={13} aria-hidden="true" />
            <span>复制地址</span>
          </button>
        </div>
      </section>
    </div>

    {confirmLogout ? <section className="card flex flex-wrap items-center justify-between gap-3 border-[var(--danger)]/30">
      <span className="text-sm font-medium">确认退出当前设备？下次进入需重新输入 PIN。</span>
      <div className="flex items-center gap-2">
        <button type="button" className="btn-secondary !py-2 text-xs" onClick={() => setConfirmLogout(false)}>取消</button>
        <button type="button" className="rounded-xl bg-[var(--danger)] px-4 py-2 text-xs font-semibold text-white"
          onClick={() => onLogout()}>确认退出</button>
      </div>
    </section> : <button type="button"
      className="card w-full text-center font-semibold text-[var(--danger)] transition-colors hover:bg-[var(--danger-soft)]"
      onClick={() => setConfirmLogout(true)}>退出登录</button>}

    {billImportOpen && <BillImportSheet
      customCategories={settings.customCategories}
      onClose={() => setBillImportOpen(false)}
      onImported={() => { onDataChanged?.(); setRetry(n => n + 1); }}
      onToast={onToast}
    />}

    {accountsOpen && <AccountsSheet
      onClose={() => setAccountsOpen(false)}
      onChanged={() => { onDataChanged?.(); setRetry(n => n + 1); }}
      onToast={onToast}
    />}

    {recurringOpen && <RecurringSheet
      customCategories={settings.customCategories}
      onClose={() => setRecurringOpen(false)}
      onChanged={() => { onDataChanged?.(); setRetry(n => n + 1); }}
      onToast={onToast}
    />}
  </div>;
}

export default SettingsPage;
