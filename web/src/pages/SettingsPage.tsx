import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Check, Copy, CreditCard, Database, Download, FileSpreadsheet, RotateCcw, Upload } from 'lucide-react';
import type { AppSettings, AuthStatusResponse, CreateTransactionInput, MerchantRuleDTO, UpdateSettingsInput } from '@shared/types';
import { deleteRule, downloadFullBackup, importFullBackup, listRules, updateSettings } from '../api/client';
import { BillImportSheet } from '../components/BillImportSheet';
import { CORE_THEMES, EXTRA_SKINS, type useTheme } from '../hooks/useTheme';
import { addBankCard, loadBankCards, removeBankCard, resetBankCards } from '../utils/bankCards';
import { centsToYuan, formatMoney, parseAmount } from '../utils/format';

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

export function SettingsPage({ settings, providers, themeState, offlineQueue, isOnline, syncing,
  onSettingsChange, onDataChanged, onSyncNow, onRemoveOfflineItem, onLogout, onToast }: SettingsPageProps) {
  const { theme, skin, customAccent, setTheme, setSkin, setCustomAccent } = themeState;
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
    return () => { active = false; };
  }, [retry, isOnline]);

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
      </section>
    </div>

    <div className="space-y-2">
      <h2 className="section-kicker font-sans">账本与支付账户</h2>
      <form className={panel} onSubmit={event => {
        event.preventDefault();
        const monthlyBudgetCents = parseAmount(budget);
        if (monthlyBudgetCents === null || monthlyBudgetCents < 0) return onToast('请输入非负金额，最多两位小数');
        void save({ monthlyBudgetCents }, '月预算已保存');
      }}>
        <div className="space-y-1.5">
          <label htmlFor="monthly-budget" className="block text-xs font-medium text-muted">每月预算上限（{settings.currency}）</label>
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
  </div>;
}

export default SettingsPage;
