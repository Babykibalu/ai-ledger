import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Check, CheckSquare, FileSpreadsheet, Sparkles, Square, Upload } from 'lucide-react';
import { getCategoriesForType, resolveCategory } from '@shared/categories';
import type {
  BillImportPlatform, BillImportPreviewRow, CustomCategory,
} from '@shared/types';
import { commitBillImport, parseBillImport } from '../api/client';
import { parseBillCsvFile } from '../utils/billCsvParser';
import { dateKey } from '../utils/format';
import { Sheet } from './EditSheet';
import { MoneyDisplay } from './MoneyDisplay';

export interface BillImportSheetProps {
  customCategories?: readonly CustomCategory[];
  onClose: () => void;
  onImported: () => void;
  onToast: (message: string) => void;
}

type FilterMode = 'all' | 'fresh' | 'duplicate';

const CHUNK_SIZE = 280;

export function BillImportSheet({
  customCategories = [],
  onClose,
  onImported,
  onToast,
}: BillImportSheetProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<'select' | 'parsing' | 'preview'>('select');
  const [busy, setBusy] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [error, setError] = useState('');
  const [fileName, setFileName] = useState('');
  const [platform, setPlatform] = useState<BillImportPlatform>('wechat');
  const [skippedCsvRows, setSkippedCsvRows] = useState(0);
  const [items, setItems] = useState<BillImportPreviewRow[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<number>>(new Set());
  const [stats, setStats] = useState({ total: 0, duplicateCount: 0, ruleMatchedCount: 0, aiClassifiedCount: 0 });
  const [filter, setFilter] = useState<FilterMode>('all');

  async function handlePickFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setError('');
    setFileName(file.name);
    setStep('parsing');
    setBusy(true);
    setProgressText('正在本地解码并脱敏 CSV 账单…');

    try {
      const parsed = await parseBillCsvFile(file);
      if (!parsed.rows.length) {
        throw new Error(`未解析出可导入的有效收支记录（已跳过 ${parsed.skippedCount} 行元数据/不计收支/已关闭交易）`);
      }
      setPlatform(parsed.platform);
      setSkippedCsvRows(parsed.skippedCount);

      const allPreview: BillImportPreviewRow[] = [];
      const aggStats = { total: 0, duplicateCount: 0, ruleMatchedCount: 0, aiClassifiedCount: 0 };
      const totalChunks = Math.ceil(parsed.rows.length / CHUNK_SIZE);

      for (let c = 0; c < totalChunks; c++) {
        const slice = parsed.rows.slice(c * CHUNK_SIZE, (c + 1) * CHUNK_SIZE);
        setProgressText(
          totalChunks > 1
            ? `AI 批量分类与去重检测中（第 ${c + 1}/${totalChunks} 批，共 ${parsed.rows.length} 笔）…`
            : `AI 批量分类与去重检测中（共 ${parsed.rows.length} 笔）…`,
        );
        const res = await parseBillImport(slice);
        const offset = c * CHUNK_SIZE;
        for (const item of res.items) {
          allPreview.push({ ...item, rowIndex: offset + item.rowIndex });
        }
        aggStats.total += res.stats.total;
        aggStats.duplicateCount += res.stats.duplicateCount;
        aggStats.ruleMatchedCount += res.stats.ruleMatchedCount;
        aggStats.aiClassifiedCount += res.stats.aiClassifiedCount;
      }

      const initialSelected = new Set<number>();
      for (const row of allPreview) {
        if (!row.isDuplicate) initialSelected.add(row.rowIndex);
      }

      setItems(allPreview);
      setSelectedKeys(initialSelected);
      setStats(aggStats);
      setFilter('all');
      setStep('preview');
    } catch (err) {
      setStep('select');
      setError(err instanceof Error ? err.message : '账单解析失败，请检查文件格式或网络后重试');
    } finally {
      setBusy(false);
      setProgressText('');
    }
  }

  function toggleRow(rowIndex: number) {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      if (next.has(rowIndex)) next.delete(rowIndex);
      else next.add(rowIndex);
      return next;
    });
  }

  function selectAllNonDuplicates() {
    setSelectedKeys(new Set(items.filter(r => !r.isDuplicate).map(r => r.rowIndex)));
  }

  function clearSelection() {
    setSelectedKeys(new Set());
  }

  function updateRowCategory(rowIndex: number, nextCatId: string) {
    setItems(prev => prev.map(row => row.rowIndex === rowIndex
      ? { ...row, category: nextCatId, subcategory: '' }
      : row));
  }

  async function handleCommit() {
    if (busy || selectedKeys.size === 0) return;
    const chosen = items.filter(r => selectedKeys.has(r.rowIndex));
    setBusy(true);
    setError('');
    try {
      let imported = 0;
      let skipped = 0;
      for (let i = 0; i < chosen.length; i += CHUNK_SIZE) {
        const res = await commitBillImport(chosen.slice(i, i + CHUNK_SIZE));
        imported += res.imported;
        skipped += res.skipped;
      }
      onImported();
      onToast(`账单导入完成：新增 ${imported} 笔${skipped > 0 ? `，跳过重复 ${skipped} 笔` : ''}`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  }

  const visibleItems = useMemo(() => {
    if (filter === 'fresh') return items.filter(r => !r.isDuplicate);
    if (filter === 'duplicate') return items.filter(r => r.isDuplicate);
    return items;
  }, [items, filter]);

  const freshCount = items.length - stats.duplicateCount;
  const platformName = platform === 'wechat' ? '微信支付' : '支付宝';

  return <Sheet title="导入微信 / 支付宝账单" onClose={onClose} busy={busy} compact>
    <input ref={fileInputRef} type="file" accept=".csv,.txt,text/csv,text/plain"
      className="sr-only" aria-label="选择微信或支付宝 CSV 账单文件"
      onChange={e => void handlePickFile(e)} />

    {step === 'select' && <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 pt-1 pb-[calc(var(--safe-bottom)+24px)] text-sm">
      <button type="button" disabled={busy} onClick={() => fileInputRef.current?.click()}
        className="inset-surface flex w-full flex-col items-center gap-2.5 rounded-2xl border border-dashed border-accent/45 px-5 py-7 text-center transition-colors hover:border-accent hover:bg-[var(--accent-soft)]/50">
        <span className="grid size-12 place-items-center rounded-2xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
          <Upload size={22} />
        </span>
        <div className="space-y-1">
          <strong className="block text-base font-semibold text-ink">选择官方导出的 CSV 账单文件</strong>
          <p className="text-xs text-muted">自动识别微信 / 支付宝与 UTF-8 / GBK 编码</p>
        </div>
        <div className="flex flex-wrap justify-center gap-1.5 pt-1 text-[11px]">
          <span className="rounded-full border border-line bg-card px-2.5 py-0.5 text-muted">本地脱敏单号与卡尾号</span>
          <span className="rounded-full border border-line bg-card px-2.5 py-0.5 text-muted">AI 批量分类</span>
          <span className="rounded-full border border-line bg-card px-2.5 py-0.5 text-muted">±3 分钟智能去重</span>
        </div>
      </button>

      <div className="inset-surface space-y-2 border border-line p-3.5 text-xs text-muted">
        <div className="flex items-center gap-1.5 font-semibold text-ink">
          <FileSpreadsheet size={14} className="text-accent" aria-hidden="true" />
          <span>如何导出账单 CSV？</span>
        </div>
        <p>
          <strong className="text-ink">微信：</strong>我 → 服务 → 钱包 → 账单 → 常见问题 → 下载账单 → 用于个人对账（解压得到 CSV）
        </p>
        <p>
          <strong className="text-ink">支付宝：</strong>我的 → 账单 → 右上角「…」→ 开具交易流水证明 → 用于个人对账
        </p>
      </div>

      {error && <p role="alert" className="rounded-xl border border-[var(--danger)]/35 bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--danger)]">
        {error}
      </p>}
    </div>}

    {step === 'parsing' && <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center">
      <div className="size-9 animate-spin rounded-full border-2 border-line border-t-accent" aria-hidden="true" />
      <strong className="text-sm font-semibold text-ink">{fileName}</strong>
      <p role="status" className="text-xs text-muted">{progressText || '正在解析账单…'}</p>
    </div>}

    {step === 'preview' && <>
      <div className="shrink-0 space-y-2.5 border-b border-line px-4 pb-3 text-xs">
        <div className="inset-surface space-y-1.5 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
              <Sparkles size={13} className="text-accent" aria-hidden="true" />
              <span>{platformName}账单 · 共 {stats.total} 笔</span>
            </span>
            <span className="font-semibold text-accent">已勾选 {selectedKeys.size} 笔</span>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted">
            <span>新账单 {freshCount} 笔</span>
            {stats.duplicateCount > 0 && <span className="text-amber-600 dark:text-amber-300">疑似重复 {stats.duplicateCount} 笔（默认跳过）</span>}
            {stats.ruleMatchedCount > 0 && <span>规则命中 {stats.ruleMatchedCount}</span>}
            {stats.aiClassifiedCount > 0 && <span>AI 分类 {stats.aiClassifiedCount}</span>}
            {skippedCsvRows > 0 && <span>已过滤无效/不计收支 {skippedCsvRows} 行</span>}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1" role="group" aria-label="筛选预览账单">
            {([
              ['all', `全部 (${items.length})`],
              ['fresh', `新账单 (${freshCount})`],
              ['duplicate', `重复 (${stats.duplicateCount})`],
            ] as const).map(([id, label]) => (
              <button key={id} type="button" aria-pressed={filter === id}
                onClick={() => setFilter(id)}
                className={'rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ' +
                  (filter === id
                    ? 'border-accent bg-accent text-white'
                    : 'border-line bg-[var(--card-soft)] text-muted hover:text-ink')}>
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 text-[11px]">
            <button type="button" className="font-semibold text-accent hover:underline"
              onClick={selectAllNonDuplicates}>全选非重复</button>
            <button type="button" className="text-muted hover:text-ink"
              onClick={clearSelection}>全不选</button>
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-2">
        {!visibleItems.length ? (
          <p className="py-10 text-center text-xs text-muted">当前筛选下没有账单记录</p>
        ) : (
          <div className="ledger-divider rounded-2xl border border-line bg-card">
            {visibleItems.map(row => {
              const checked = selectedKeys.has(row.rowIndex);
              const cat = resolveCategory(row.category, customCategories);
              const catOptions = getCategoriesForType(row.type, customCategories);
              const isPositive = row.type === 'income' || row.type === 'refund';
              return <div key={row.rowIndex}
                className={'flex items-start gap-2.5 px-3 py-2.5 transition-colors ' +
                  (checked ? '' : 'opacity-60')}>
                <button type="button" aria-pressed={checked} aria-label={checked ? '取消勾选' : '勾选导入'}
                  onClick={() => toggleRow(row.rowIndex)}
                  className="mt-1 shrink-0 text-accent">
                  {checked
                    ? <CheckSquare size={18} aria-hidden="true" />
                    : <Square size={18} className="text-muted" aria-hidden="true" />}
                </button>

                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <strong className="truncate text-sm font-medium text-ink">{row.merchant}</strong>
                        {row.isDuplicate && <span className="shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                          {row.duplicateReason || '疑似重复'}
                        </span>}
                        {!row.isDuplicate && row.ruleMatched && <span className="shrink-0 rounded-md bg-[var(--positive-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--positive)]">
                          规则
                        </span>}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-muted">
                        <span className="num-inline">{dateKey(row.occurredAt)} {row.occurredAt.slice(11, 16)}</span>
                        <span>{row.payment}</span>
                        {row.remark && <span className="max-w-[160px] truncate">{row.remark}</span>}
                      </div>
                    </div>
                    <MoneyDisplay cents={row.amountCents} prefix={isPositive ? '+' : '−'}
                      className={'shrink-0 text-sm font-semibold ' + (isPositive ? 'text-[var(--positive)]' : 'text-ink')}
                      decimalClassName="text-[0.76em] font-medium opacity-70" />
                  </div>

                  <div className="flex items-center gap-2">
                    <label className="sr-only" htmlFor={`import-cat-${row.rowIndex}`}>修改分类</label>
                    <select id={`import-cat-${row.rowIndex}`}
                      value={cat.id}
                      onChange={e => updateRowCategory(row.rowIndex, e.target.value)}
                      className="rounded-lg border border-line bg-[var(--card-soft)] px-2 py-1 text-xs font-medium text-ink">
                      {catOptions.map(c => (
                        <option key={c.id} value={c.id}>{c.icon} {c.name}</option>
                      ))}
                    </select>
                    {row.subcategory && <span className="truncate text-[11px] text-muted">{row.subcategory}</span>}
                  </div>
                </div>
              </div>;
            })}
          </div>
        )}
      </div>

      <div className="shrink-0 space-y-2 border-t border-line bg-card px-4 pt-2.5 pb-[calc(var(--safe-bottom)+14px)]">
        {error && <p role="alert" className="text-center text-xs font-medium text-[var(--danger)]">{error}</p>}
        <div className="grid grid-cols-3 gap-2">
          <button type="button" disabled={busy} className="btn-secondary !py-2.5 text-xs"
            onClick={() => { setStep('select'); setError(''); }}>
            重选文件
          </button>
          <button type="button" disabled={busy || selectedKeys.size === 0}
            className="btn-primary col-span-2 inline-flex items-center justify-center gap-1.5 !py-2.5 text-sm"
            onClick={() => void handleCommit()}>
            <Check size={15} aria-hidden="true" />
            <span>{busy ? '导入中…' : `确认导入 ${selectedKeys.size} 笔`}</span>
          </button>
        </div>
      </div>
    </>}
  </Sheet>;
}

export default BillImportSheet;
