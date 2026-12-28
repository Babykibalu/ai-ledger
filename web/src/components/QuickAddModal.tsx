import { useCallback, useEffect, useRef, useState, type ChangeEvent, type CSSProperties } from 'react';
import {
  ArrowRight, CalendarClock, Camera, Check, CreditCard, Delete, Keyboard, MessageSquareText, ReceiptText, Tag, X,
} from 'lucide-react';
import {
  getCategoriesForType, getDefaultCategoryForType, getSubcategories, resolveCategory,
} from '@shared/categories';
import type {
  CreateTransactionInput, CustomCategory, IngestResponse, TransactionType,
} from '@shared/types';
import { ApiRequestError, createReimbursePayout, createTransaction, ingestText } from '../api/client';
import { addBankCard, BASE_PAYMENTS, isBankPayment, loadBankCards } from '../utils/bankCards';
import {
  centsToYuan, formatMoney, fromDateTimeLocalValue, parseAmount, toDateTimeLocalValue, uuid,
} from '../utils/format';
import {
  getPreferredPaymentForCategory, loadLastPayment, loadQuickTemplates, recordQuickTemplate,
  saveLastPayment, type QuickTemplate,
} from '../utils/quickTemplates';
import { CategoryIcon } from './CategoryIcon';
import { field, primary, Sheet, types } from './EditSheet';

export interface QuickAddModalProps {
  customCategories?: readonly CustomCategory[];
  isOnline?: boolean;
  onEnqueueOffline: (input: CreateTransactionInput) => unknown;
  onClose: () => void;
  onChanged: () => void;
  onToast?: (message: string) => void;
}

type QuickAddTab = 'manual' | 'ai';
type ToolbarPanel = 'type' | 'time' | 'payment' | 'toAccount' | 'details' | null;

const TAB_STORAGE_KEY = 'ai_ledger_quick_add_tab';
const REIMB_HINT_RE = /可报销|待报销|要报销|走报销|公司垫付|公费|报销/;
const NOT_REIMB_RE = /不可报销|不能报销|不报销|无法报销|自费/;

const sources = {
  shortcut_ocr: '截图 OCR',
  shortcut_voice: '语音口述',
  shortcut_applepay: 'Apple Pay',
};
const statuses = {
  created: '已入账',
  duplicate: '重复',
  needs_review: '待审核',
  skipped: '已跳过',
  error: '失败',
};

function loadSavedTab(isOnline: boolean): QuickAddTab {
  if (!isOnline) return 'manual';
  try {
    const saved = localStorage.getItem(TAB_STORAGE_KEY);
    if (saved === 'ai') return 'ai';
  } catch {}
  return 'manual';
}

function saveTabPreference(tab: QuickAddTab) {
  try {
    localStorage.setItem(TAB_STORAGE_KEY, tab);
  } catch {}
}

interface ExprEval {
  cents: number | null;
  hasOperator: boolean;
  pendingOp: boolean;
}

/** 纯整数分求值（支持连续 + / -），彻底规避浮点误差 */
function evaluateAmountExpr(raw: string): ExprEval {
  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned) return { cents: null, hasOperator: false, pendingOp: false };

  const pendingOp = /[+-]$/.test(cleaned);
  const body = pendingOp ? cleaned.slice(0, -1) : cleaned;
  if (!body) return { cents: null, hasOperator: true, pendingOp };

  const hasOperator = /[+-]/.test(cleaned.slice(1));
  const tokenRe = /([+-]?)(\d+(?:\.\d{0,2})?|\.\d{1,2})/g;
  let total = 0;
  let consumed = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(body)) !== null) {
    if (match.index !== consumed) return { cents: null, hasOperator, pendingOp };
    consumed = tokenRe.lastIndex;
    const sign = match[1] === '-' ? -1 : 1;
    const numStr = match[2]!.startsWith('.') ? '0' + match[2]! : match[2]!;
    const cents = parseAmount(numStr);
    if (cents === null) return { cents: null, hasOperator, pendingOp };
    total += sign * cents;
  }

  if (consumed !== body.length || !Number.isSafeInteger(total)) {
    return { cents: null, hasOperator, pendingOp };
  }
  return { cents: total, hasOperator, pendingOp };
}

function formatCompactYuan(cents: number): string {
  const raw = centsToYuan(cents);
  return raw.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

function formatShortDatePill(localVal: string): string {
  const datePart = localVal.slice(0, 10);
  const timePart = localVal.slice(11, 16);
  const today = toDateTimeLocalValue().slice(0, 10);
  if (datePart === today) return timePart ? `今天 ${timePart}` : '今天';
  const y = new Date();
  y.setDate(y.getDate() - 1);
  if (datePart === toDateTimeLocalValue(y).slice(0, 10)) return timePart ? `昨天 ${timePart}` : '昨天';
  return `${datePart.slice(5)}${timePart ? ' ' + timePart : ''}`;
}

interface CompressedScreenshot {
  base64: string;
  previewUrl: string;
  sizeKb: number;
  width: number;
  height: number;
}

/** 浏览器本地用 canvas 将图片等比压缩至最长边 <= 1280px 的 JPEG */
async function compressImageToJpeg(file: File, maxEdge = 1280): Promise<CompressedScreenshot> {
  const imgUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('图片读取失败，请换一张截图重试'));
      el.src = imgUrl;
    });

    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持画布压缩');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    let dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    let base64 = dataUrl.split(',')[1] ?? '';
    if (base64.length > 3_400_000) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.65);
      base64 = dataUrl.split(',')[1] ?? '';
    }
    if (!base64) throw new Error('图片压缩失败，请重试');
    return {
      base64,
      previewUrl: dataUrl,
      sizeKb: Math.max(1, Math.round((base64.length * 3) / 4 / 1024)),
      width,
      height,
    };
  } finally {
    URL.revokeObjectURL(imgUrl);
  }
}

export function QuickAddModal({
  customCategories = [],
  isOnline = navigator.onLine,
  onEnqueueOffline,
  onClose,
  onChanged,
  onToast,
}: QuickAddModalProps) {
  const [tab, setTab] = useState<QuickAddTab>(() => loadSavedTab(isOnline));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  // ─── 手动极速记账状态 ───
  const [expr, setExpr] = useState('');
  const [txType, setTxType] = useState<TransactionType>('expense');
  const [category, setCategory] = useState('food');
  const [sub, setSub] = useState('');
  const [payment, setPayment] = useState(() => loadLastPayment());
  const [toAccount, setToAccount] = useState('');
  const [bankCards, setBankCards] = useState<string[]>(() => loadBankCards());
  const [newCard, setNewCard] = useState('');
  const [occurredAtLocal, setOccurredAtLocal] = useState(() => toDateTimeLocalValue());
  const [merchantText, setMerchantText] = useState('');
  const [remarkText, setRemarkText] = useState('');
  const [reimbursable, setReimbursable] = useState(false);
  const [aa, setAA] = useState(false);
  const [aaSettled, setAASettled] = useState(false);
  const [templates] = useState<QuickTemplate[]>(() => loadQuickTemplates());
  const [openPanel, setOpenPanel] = useState<ToolbarPanel>(null);
  const [keypadVisible, setKeypadVisible] = useState(true);
  const [amountError, setAmountError] = useState('');
  const reimbManualRef = useRef(false);
  const paymentManualRef = useRef(false);
  const blurTimerRef = useRef<number>(0);
  const remarkInputRef = useRef<HTMLInputElement>(null);

  // ─── AI 解析状态 ───
  const [source, setSource] = useState<keyof typeof sources>('shortcut_ocr');
  const [text, setText] = useState('');
  const [screenshot, setScreenshot] = useState<CompressedScreenshot | null>(null);
  const [compressing, setCompressing] = useState(false);
  const [result, setResult] = useState<(IngestResponse & { preview: boolean })>();
  const imageInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOnline) setTab('manual');
  }, [isOnline]);

  useEffect(() => () => window.clearTimeout(blurTimerRef.current), []);

  const evaluated = evaluateAmountExpr(expr);
  const showEquals = evaluated.hasOperator && !evaluated.pendingOp;
  const categories = getCategoriesForType(txType, customCategories);
  const subs = getSubcategories(category, customCategories);
  const currentCat = resolveCategory(category, customCategories);
  const autoName = sub || currentCat.name;
  const bankSelected = isBankPayment(payment);
  const isReimbursePayoutSelection = txType === 'income' && category === 'reimburse'
    && sub !== 'AA 收款' && sub !== '闲置二手';

  function switchTab(next: QuickAddTab) {
    setTab(next);
    saveTabPreference(next);
    setMessage('');
    setAmountError('');
  }

  function handleTypeChange(nextType: TransactionType) {
    setTxType(nextType);
    if (nextType !== 'expense') setReimbursable(false);
    const nextList = getCategoriesForType(nextType, customCategories);
    if (!nextList.some(c => c.id === category)) {
      setCategory(getDefaultCategoryForType(nextType));
      setSub('');
    }
    setOpenPanel(null);
  }

  function applyTemplate(tpl: QuickTemplate) {
    setTxType(tpl.type);
    setCategory(tpl.category);
    setSub(tpl.subcategory);
    setPayment(tpl.payment);
    setReimbursable(tpl.type === 'expense' && tpl.isReimbursable);
    paymentManualRef.current = true;
    reimbManualRef.current = true;
    setOpenPanel(null);
    restoreKeypad();
  }

  function shiftPresetDay(daysAgo: number) {
    const target = new Date();
    target.setDate(target.getDate() - daysAgo);
    const timePart = occurredAtLocal.includes('T')
      ? occurredAtLocal.slice(11, 16)
      : toDateTimeLocalValue(target).slice(11, 16);
    setOccurredAtLocal(`${toDateTimeLocalValue(target).slice(0, 10)}T${timePart}`);
  }

  function handleAddCard() {
    const trimmed = newCard.trim();
    if (!trimmed) return;
    setBankCards(addBankCard(trimmed));
    paymentManualRef.current = true;
    setPayment(trimmed);
    setNewCard('');
    restoreKeypad();
  }

  function handleInputFocus() {
    window.clearTimeout(blurTimerRef.current);
    setKeypadVisible(false);
  }

  function handleInputBlur() {
    window.clearTimeout(blurTimerRef.current);
    blurTimerRef.current = window.setTimeout(() => {
      const active = document.activeElement;
      if (!active || !['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) {
        setKeypadVisible(true);
      }
    }, 120);
  }

  function restoreKeypad() {
    window.clearTimeout(blurTimerRef.current);
    const active = document.activeElement as HTMLElement | null;
    if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) {
      active.blur();
    }
    setKeypadVisible(true);
  }

  function togglePanel(panel: Exclude<ToolbarPanel, null>) {
    setOpenPanel(prev => {
      const next = prev === panel ? null : panel;
      if (next === 'details') {
        window.setTimeout(() => remarkInputRef.current?.focus(), 40);
      } else if (next === null) {
        restoreKeypad();
      }
      return next;
    });
  }

  async function runAction(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try { await action(); }
    catch (e) { setMessage(e instanceof Error ? e.message : '操作失败，请重试'); }
    finally { setBusy(false); }
  }

  const commitManual = useCallback(async () => {
    const resultEval = evaluateAmountExpr(expr);
    if (resultEval.cents === null || resultEval.cents <= 0) {
      setAmountError('请输入大于 0 的金额');
      return;
    }
    setAmountError('');
    const amountCents = resultEval.cents;
    const occurredAt = fromDateTimeLocalValue(occurredAtLocal);
    const remark = remarkText.trim();
    const merchant = merchantText.trim() || sub || remark || currentCat.name;
    const finalPayment = payment.trim() || '微信支付';
    const finalReimb = txType === 'expense' && reimbursable;

    saveLastPayment(finalPayment, category);
    recordQuickTemplate({
      type: txType,
      category,
      subcategory: sub,
      payment: finalPayment,
      isReimbursable: finalReimb,
    });

    await runAction(async () => {
      if (isReimbursePayoutSelection) {
        if (!isOnline) {
          throw new Error('报销到账需联网写入独立报销池，请恢复网络后再登记');
        }
        const payoutRemark = remark
          || (merchant && merchant !== '报销收款' && merchant !== '公司报销' ? merchant : '')
          || '报销到账';
        await createReimbursePayout({
          amountCents,
          currency: 'CNY',
          receivedAt: occurredAt,
          payment: finalPayment,
          remark: payoutRemark,
        });
        onChanged();
        onClose();
        onToast?.('已自动记入独立报销池（不计入月收入）');
        return;
      }

      const input: CreateTransactionInput = {
        id: uuid(),
        amountCents,
        merchant,
        type: txType,
        category,
        subcategory: sub,
        payment: finalPayment,
        toAccount: txType === 'transfer' ? toAccount.trim() : '',
        occurredAt,
        remark,
        isAA: aa,
        aaSettled: aa && aaSettled,
        isReimbursable: finalReimb,
        source: 'manual',
      };

      let offline = !isOnline;
      if (!offline) {
        try { await createTransaction(input); }
        catch (e) {
          if (!(e instanceof ApiRequestError && e.isNetworkError)) throw e;
          offline = true;
        }
      }
      if (offline) await onEnqueueOffline(input);
      else onChanged();
      onClose();
      onToast?.(offline ? '已暂存到离线队列，联网后自动同步' : '已记入账本');
    });
  }, [
    expr, occurredAtLocal, remarkText, merchantText, sub, currentCat.name, payment, toAccount, txType,
    reimbursable, category, isReimbursePayoutSelection, isOnline, aa, aaSettled,
    onChanged, onClose, onToast, onEnqueueOffline, busy,
  ]);

  const pressKeypad = useCallback((key: string) => {
    if (busy) return;
    setAmountError('');
    setMessage('');

    if (key === 'C') {
      setExpr('');
      return;
    }
    if (key === '⌫') {
      setExpr(prev => prev.slice(0, -1));
      return;
    }
    if (key === '=') {
      const res = evaluateAmountExpr(expr);
      if (res.cents === null || res.cents <= 0) {
        setAmountError('计算结果需大于 0');
        return;
      }
      setExpr(formatCompactYuan(res.cents));
      return;
    }
    if (key === 'SUBMIT') {
      if (showEquals) {
        const res = evaluateAmountExpr(expr);
        if (res.cents === null || res.cents <= 0) {
          setAmountError('计算结果需大于 0');
          return;
        }
        setExpr(formatCompactYuan(res.cents));
      } else {
        void commitManual();
      }
      return;
    }
    if (key === '+' || key === '-') {
      setExpr(prev => {
        if (!prev) return prev;
        if (/[+-]$/.test(prev)) return prev.slice(0, -1) + key;
        if (prev.endsWith('.')) return prev.slice(0, -1) + key;
        return prev + key;
      });
      return;
    }
    if (key === '.') {
      setExpr(prev => {
        const seg = prev.split(/[+-]/).pop() ?? '';
        if (seg.includes('.')) return prev;
        if (!seg) return prev + '0.';
        return prev + '.';
      });
      return;
    }
    if (/^[0-9]$/.test(key)) {
      setExpr(prev => {
        const seg = prev.split(/[+-]/).pop() ?? '';
        if (/\.\d{2}$/.test(seg)) return prev;
        if (!seg.includes('.') && seg.length >= 8) return prev;
        if (seg === '0') return prev.slice(0, -1) + key;
        return prev + key;
      });
    }
  }, [busy, expr, showEquals, commitManual]);

  // 桌面端键盘直录支持（未聚焦文本输入框时）
  useEffect(() => {
    if (tab !== 'manual' || !keypadVisible) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const active = document.activeElement;
      if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) return;
      if (/^[0-9.+-]$/.test(e.key)) {
        e.preventDefault();
        pressKeypad(e.key);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        pressKeypad('⌫');
      } else if (e.key === '=') {
        e.preventDefault();
        pressKeypad('=');
      } else if (e.key === 'Enter') {
        e.preventDefault();
        pressKeypad('SUBMIT');
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tab, keypadVisible, pressKeypad]);

  async function handleSelectImage(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setCompressing(true);
    setMessage('');
    setResult(undefined);
    try {
      const compressed = await compressImageToJpeg(file, 1280);
      setScreenshot(compressed);
      setSource('shortcut_ocr');
    } catch (err) {
      setMessage(err instanceof Error ? err.message : '截图处理失败，请重试');
    } finally {
      setCompressing(false);
    }
  }

  function parseAI(dryRun: boolean) {
    return runAction(async () => {
      setResult(undefined);
      const response = await ingestText({
        text: text.trim() || undefined,
        imageBase64: screenshot?.base64,
        imageMimeType: screenshot ? 'image/jpeg' : undefined,
        source: screenshot ? 'shortcut_ocr' : source,
        dryRun,
      });
      setResult({ ...response, preview: dryRun });
      if (!dryRun) {
        onChanged();
        if (screenshot) setScreenshot(null);
      }
    });
  }

  const amountTone = txType === 'income' || txType === 'refund'
    ? 'text-[var(--positive)]'
    : txType === 'transfer' ? 'text-muted' : 'text-ink';
  const detailsBadge = merchantText.trim() || remarkText.trim() || (aa ? 'AA分摊' : '');

  return <Sheet title="记一笔" onClose={onClose} busy={busy} compact>
    <div className="shrink-0 px-4 pb-2">
      <div className="segmented grid-cols-2" role="tablist" aria-label="记账方式">
        {([['manual', '手动记一笔'], ['ai', 'AI 智能解析']] as const).map(([id, label]) =>
          <button key={id} type="button" role="tab" disabled={busy} aria-selected={tab === id}
            className="segmented-item !py-1.5" onClick={() => switchTab(id)}>
            {label}
          </button>)}
      </div>
    </div>

    {tab === 'manual' ? <>
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain px-4 pb-2.5 text-sm">
        {templates.length > 0 && <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5" data-no-sheet-drag>
          <span className="shrink-0 text-[11px] font-medium text-muted">常用</span>
          {templates.slice(0, 6).map(tpl => {
            const cat = resolveCategory(tpl.category, customCategories);
            const active = txType === tpl.type && category === tpl.category
              && sub === tpl.subcategory && payment === tpl.payment && reimbursable === tpl.isReimbursable;
            return <button key={tpl.key} type="button" onClick={() => applyTemplate(tpl)}
              className={'inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ' +
                (active
                  ? 'border-accent bg-[var(--accent-soft)] text-accent'
                  : 'border-line bg-[var(--card-soft)] text-ink hover:border-accent')}>
              <CategoryIcon categoryId={cat.id} color={cat.color} emoji={cat.icon} size="xs" />
              <span>{tpl.subcategory || cat.name}</span>
              {tpl.isReimbursable && <span className="rounded bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-700 dark:text-amber-300">报</span>}
            </button>;
          })}
        </div>}

        <button type="button" onClick={restoreKeypad}
          aria-label="金额显示区，点击唤起数字键盘"
          className={'inset-surface flex w-full flex-col items-center justify-center rounded-2xl border px-4 py-2.5 text-center transition-colors ' +
            (amountError ? 'border-[var(--danger)]/60' : keypadVisible ? 'border-accent/35' : 'border-line')}>
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted">
            <span>{types[txType]}金额</span>
            <span>·</span>
            <span className="inline-flex items-center gap-1">
              <CategoryIcon categoryId={currentCat.id} color={currentCat.color} emoji={currentCat.icon} size="xs" />
              <span>{sub || currentCat.name}</span>
            </span>
            {txType === 'transfer' && toAccount && <span className="text-accent">({payment} → {toAccount})</span>}
          </div>
          <div className={'num-display mt-0.5 flex max-w-full items-baseline justify-center gap-1 text-[32px] font-bold leading-tight ' + amountTone}>
            <span className="text-lg font-medium opacity-70">¥</span>
            <span className={'truncate ' + (!expr ? 'opacity-30' : '')}>{expr || '0.00'}</span>
          </div>
          {evaluated.hasOperator && evaluated.cents !== null && <div className={'num-inline mt-0.5 text-xs font-semibold ' +
            (evaluated.cents > 0 ? 'text-accent' : 'text-[var(--danger)]')}>
            = {formatMoney(evaluated.cents)}
          </div>}
          {amountError && <p role="alert" className="mt-0.5 text-xs font-medium text-[var(--danger)]">{amountError}</p>}
        </button>

        {txType === 'refund' && <p className="rounded-xl border border-line bg-[var(--accent-soft)] px-3 py-1.5 text-[11px] text-ink">
          小技巧：点明细里的原消费，底部点「记录这笔的退款」可自动带入金额与商户。
        </p>}

        {isReimbursePayoutSelection && <p className="rounded-xl border border-accent/35 bg-[var(--accent-soft)] px-3 py-1.5 text-[11px] text-ink">
          已识别为报销到账：保存后将自动写入「独立报销池」，不计入月/年收入。
        </p>}

        <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="选择分类">
          {categories.map(c => {
            const active = category === c.id;
            return <button key={c.id} type="button" aria-pressed={active}
              onClick={() => {
                setCategory(c.id);
                setSub('');
                if (!paymentManualRef.current) {
                  const preferred = getPreferredPaymentForCategory(c.id);
                  if (preferred) setPayment(preferred);
                }
                restoreKeypad();
              }}
              className={'flex flex-col items-center justify-center gap-1 rounded-2xl border px-1 py-2 text-center transition-colors ' +
                (active
                  ? 'border-accent bg-[var(--accent-soft)] text-accent shadow-xs'
                  : 'border-line bg-[var(--card-soft)]/70 text-ink hover:border-[var(--border-strong)]')}>
              <CategoryIcon categoryId={c.id} color={c.color} emoji={c.icon} size="sm" />
              <span className={'w-full truncate text-[11px] ' + (active ? 'font-semibold' : 'font-medium')}>
                {c.name}
              </span>
            </button>;
          })}
        </div>

        {subs.length > 0 && <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5"
          role="group" aria-label="快捷细项" data-no-sheet-drag>
          {subs.map(s => {
            const active = sub === s;
            return <button key={s} type="button" aria-pressed={active}
              onClick={() => setSub(active ? '' : s)}
              className={'shrink-0 rounded-full border px-3 py-1 text-xs font-medium transition-colors ' +
                (active
                  ? 'border-accent bg-accent text-white'
                  : 'border-line bg-[var(--card-soft)] text-ink hover:border-[var(--border-strong)]')}>
              {s}
            </button>;
          })}
        </div>}

        {openPanel === 'type' && <div className="inset-surface space-y-2 border border-line p-2.5">
          <div className="segmented grid-cols-4" role="group" aria-label="交易类型">
            {(Object.entries(types) as [TransactionType, string][]).map(([id, name]) =>
              <button key={id} type="button" className="segmented-item !py-1.5 text-xs"
                aria-pressed={txType === id} onClick={() => handleTypeChange(id)}>
                {name}
              </button>)}
          </div>
        </div>}

        {openPanel === 'time' && <div className="inset-surface space-y-2 border border-line p-3">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-xs font-medium text-muted">日期与时间</span>
            <div className="flex items-center gap-1">
              {([['今天', 0], ['昨天', 1], ['前天', 2]] as const).map(([label, daysAgo]) => {
                const d = new Date();
                d.setDate(d.getDate() - daysAgo);
                const active = occurredAtLocal.slice(0, 10) === toDateTimeLocalValue(d).slice(0, 10);
                return <button key={label} type="button" onClick={() => shiftPresetDay(daysAgo)}
                  className={'rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ' +
                    (active
                      ? 'border-accent bg-[var(--accent-soft)] text-accent'
                      : 'border-line bg-card text-muted hover:text-ink')}>
                  {label}
                </button>;
              })}
              <button type="button" onClick={() => setOccurredAtLocal(toDateTimeLocalValue())}
                className="rounded-full border border-line bg-card px-2.5 py-0.5 text-[11px] font-medium text-muted hover:text-ink">
                此刻
              </button>
            </div>
          </div>
          <div className="min-w-0 overflow-hidden rounded-xl border border-line bg-card">
            <input type="datetime-local" aria-label="选择日期与时间"
              className="num-inline block min-h-[42px] w-full min-w-0 max-w-full appearance-none bg-transparent px-3 py-1.5 text-left text-ink outline-none"
              value={occurredAtLocal}
              onFocus={handleInputFocus}
              onBlur={handleInputBlur}
              onChange={e => setOccurredAtLocal(e.target.value)} />
          </div>
        </div>}

        {openPanel === 'payment' && <div className="inset-surface space-y-2.5 border border-line p-3">
          <div className="flex flex-wrap gap-1.5">
            {BASE_PAYMENTS.map(p => {
              const active = p === '银行卡' ? bankSelected : payment === p;
              return <button key={p} type="button" aria-pressed={active}
                onClick={() => {
                  paymentManualRef.current = true;
                  setPayment(p);
                  if (p !== '银行卡') setOpenPanel(null);
                }}
                className={'rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ' +
                  (active
                    ? 'border-accent bg-accent text-white'
                    : 'border-line bg-card text-ink hover:border-[var(--border-strong)]')}>
                <span translate={p === 'Apple Pay' ? 'no' : undefined}>
                  {p === '银行卡' && bankSelected && payment !== '银行卡' ? `银行卡：${payment}` : p}
                </span>
              </button>;
            })}
          </div>
          {bankSelected && <div className="space-y-2 border-t border-line pt-2">
            <div className="flex flex-wrap gap-1.5">
              {bankCards.map(card => {
                const active = payment === card;
                return <button key={card} type="button" aria-pressed={active}
                  onClick={() => {
                    paymentManualRef.current = true;
                    setPayment(active ? '银行卡' : card);
                    if (!active) setOpenPanel(null);
                  }}
                  className={'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
                    (active
                      ? 'border-accent bg-accent text-white'
                      : 'border-line bg-card text-ink hover:border-[var(--border-strong)]')}>
                  <CreditCard size={12} aria-hidden="true" />
                  <span>{card}</span>
                </button>;
              })}
            </div>
            <div className="flex items-center gap-2">
              <label htmlFor="quick-new-card" className="sr-only">添加新银行卡</label>
              <input id="quick-new-card" type="text" autoComplete="off" spellCheck={false}
                value={newCard} onChange={e => setNewCard(e.target.value)}
                onFocus={handleInputFocus} onBlur={handleInputBlur}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddCard(); } }}
                placeholder="新增卡片，如招行工资卡…"
                className="min-w-0 flex-1 rounded-xl border border-line bg-card px-3 py-1.5 text-xs text-ink placeholder:text-muted" />
              <button type="button" disabled={!newCard.trim()} onClick={handleAddCard}
                className="btn-primary shrink-0 !rounded-xl !px-3 !py-1.5 text-xs">
                添加
              </button>
            </div>
          </div>}
        </div>}

        {openPanel === 'toAccount' && <div className="inset-surface space-y-2 border border-line p-3">
          <div className="flex items-center justify-between text-xs font-medium text-muted">
            <span>选择转入目标账户（{payment} → {toAccount || '未选'}）</span>
            {toAccount && <button type="button" className="text-accent hover:underline"
              onClick={() => setToAccount('')}>清除</button>}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {[...BASE_PAYMENTS.filter(p => p !== '银行卡'), ...bankCards].map(acc => {
              const active = toAccount === acc;
              return <button key={acc} type="button" aria-pressed={active}
                onClick={() => { setToAccount(active ? '' : acc); setOpenPanel(null); }}
                className={'rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ' +
                  (active
                    ? 'border-accent bg-accent text-white'
                    : 'border-line bg-card text-ink hover:border-[var(--border-strong)]')}>
                {acc}
              </button>;
            })}
          </div>
        </div>}

        {openPanel === 'details' && <div className="inset-surface space-y-2.5 border border-line p-3">
          <div className="space-y-1">
            <label htmlFor="quick-remark" className="block text-[11px] font-medium text-muted">备注（填「可报销」将自动点亮）</label>
            <input ref={remarkInputRef} id="quick-remark" className={field + ' !bg-card !py-2 text-sm'}
              autoComplete="off" placeholder="补充说明、同行人或优惠…"
              value={remarkText} onFocus={handleInputFocus} onBlur={handleInputBlur}
              onChange={e => {
                const next = e.target.value;
                setRemarkText(next);
                if (txType === 'expense' && !reimbManualRef.current
                  && REIMB_HINT_RE.test(next) && !NOT_REIMB_RE.test(next)) {
                  setReimbursable(true);
                }
              }} />
          </div>
          <div className="space-y-1">
            <label htmlFor="quick-merchant" className="block text-[11px] font-medium text-muted">商户或事项（选填）</label>
            <input id="quick-merchant" className={field + ' !bg-card !py-2 text-sm'}
              autoComplete="off" placeholder={`留空自动记为「${autoName}」…`}
              value={merchantText} onFocus={handleInputFocus} onBlur={handleInputBlur}
              onChange={e => setMerchantText(e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-2 pt-0.5">
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-line bg-card px-3 py-1.5 text-xs font-medium">
              <span>AA 分摊</span>
              <input role="switch" type="checkbox" className="ios-switch" checked={aa}
                onChange={e => setAA(e.target.checked)} />
            </label>
            {aa && <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-line bg-card px-3 py-1.5 text-xs font-medium">
              <span>对方已结清</span>
              <input role="switch" type="checkbox" className="ios-switch" checked={aaSettled}
                onChange={e => setAASettled(e.target.checked)} />
            </label>}
          </div>
        </div>}

        {message && <p role="status" aria-live="polite" className="text-center text-xs font-medium text-[var(--danger)]">{message}</p>}
      </div>

      <div className="shrink-0">
        <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto border-t border-line bg-card px-4 py-2" data-no-sheet-drag>
          <button type="button" aria-expanded={openPanel === 'type'} onClick={() => togglePanel('type')}
            className={'inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
              (openPanel === 'type' || txType !== 'expense'
                ? 'border-accent bg-[var(--accent-soft)] text-accent'
                : 'border-line bg-[var(--card-soft)] text-ink')}>
            <Tag size={12} aria-hidden="true" />
            <span>{types[txType]}</span>
          </button>

          <button type="button" aria-expanded={openPanel === 'time'} onClick={() => togglePanel('time')}
            className={'inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
              (openPanel === 'time'
                ? 'border-accent bg-[var(--accent-soft)] text-accent'
                : 'border-line bg-[var(--card-soft)] text-ink')}>
            <CalendarClock size={12} aria-hidden="true" />
            <span className="num-inline">{formatShortDatePill(occurredAtLocal)}</span>
          </button>

          <button type="button" aria-expanded={openPanel === 'payment'} onClick={() => togglePanel('payment')}
            className={'inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
              (openPanel === 'payment'
                ? 'border-accent bg-[var(--accent-soft)] text-accent'
                : 'border-line bg-[var(--card-soft)] text-ink')}>
            <CreditCard size={12} aria-hidden="true" />
            <span className="max-w-[96px] truncate" translate={payment === 'Apple Pay' ? 'no' : undefined}>
              {txType === 'transfer' ? `出:${payment}` : payment}
            </span>
          </button>

          {txType === 'transfer' && <button type="button" aria-expanded={openPanel === 'toAccount'}
            onClick={() => togglePanel('toAccount')}
            className={'inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
              (openPanel === 'toAccount' || toAccount
                ? 'border-accent bg-[var(--accent-soft)] text-accent'
                : 'border-line bg-[var(--card-soft)] text-muted hover:text-ink')}>
            <ArrowRight size={12} aria-hidden="true" />
            <span className="max-w-[96px] truncate">{toAccount ? `入:${toAccount}` : '转入账户'}</span>
          </button>}

          {txType === 'expense' && <button type="button" aria-pressed={reimbursable}
            onClick={() => {
              reimbManualRef.current = true;
              setReimbursable(v => !v);
            }}
            style={reimbursable ? ({ '--switch-on': '#d97706' } as CSSProperties) : undefined}
            className={'inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
              (reimbursable
                ? 'border-amber-500/60 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                : 'border-line bg-[var(--card-soft)] text-muted hover:text-ink')}>
            {reimbursable ? <Check size={12} aria-hidden="true" /> : <ReceiptText size={12} aria-hidden="true" />}
            <span>可报销</span>
          </button>}

          <button type="button" aria-expanded={openPanel === 'details'} onClick={() => togglePanel('details')}
            className={'inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
              (openPanel === 'details' || detailsBadge
                ? 'border-accent bg-[var(--accent-soft)] text-accent'
                : 'border-line bg-[var(--card-soft)] text-muted hover:text-ink')}>
            <MessageSquareText size={12} aria-hidden="true" />
            <span className="max-w-[90px] truncate">{detailsBadge || '备注/商户'}</span>
          </button>
        </div>

        {keypadVisible ? <div className="keypad-surface px-3 pt-2 pb-[calc(var(--safe-bottom)+10px)]" data-no-sheet-drag>
          <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="数字算账键盘">
            {['7', '8', '9'].map(k => (
              <button key={k} type="button" disabled={busy} className="keypad-key" onClick={() => pressKeypad(k)}>{k}</button>
            ))}
            <button type="button" disabled={busy} aria-label="退格" className="keypad-key keypad-key-op"
              onClick={() => pressKeypad('⌫')}>
              <Delete size={19} aria-hidden="true" />
            </button>

            {['4', '5', '6'].map(k => (
              <button key={k} type="button" disabled={busy} className="keypad-key" onClick={() => pressKeypad(k)}>{k}</button>
            ))}
            <button type="button" disabled={busy} aria-label="加" className="keypad-key keypad-key-op"
              onClick={() => pressKeypad('+')}>+</button>

            {['1', '2', '3'].map(k => (
              <button key={k} type="button" disabled={busy} className="keypad-key" onClick={() => pressKeypad(k)}>{k}</button>
            ))}
            <button type="button" disabled={busy} aria-label="减" className="keypad-key keypad-key-op"
              onClick={() => pressKeypad('-')}>−</button>

            <button type="button" disabled={busy} aria-label="清空金额" className="keypad-key keypad-key-op !text-base"
              onClick={() => pressKeypad('C')}>C</button>
            <button type="button" disabled={busy} className="keypad-key" onClick={() => pressKeypad('0')}>0</button>
            <button type="button" disabled={busy} aria-label="小数点" className="keypad-key"
              onClick={() => pressKeypad('.')}>.</button>
            <button type="button" disabled={busy}
              className="keypad-key keypad-key-submit"
              onClick={() => pressKeypad('SUBMIT')}>
              {busy ? '保存中…' : showEquals ? '=' : '确认记账'}
            </button>
          </div>
        </div> : <div className="flex items-center gap-2 border-t border-line bg-card px-4 pt-2 pb-[calc(var(--safe-bottom)+10px)]">
          <button type="button" className="btn-secondary inline-flex shrink-0 items-center gap-1.5 !py-2.5 text-xs"
            onClick={restoreKeypad}>
            <Keyboard size={14} aria-hidden="true" />
            <span>数字键盘</span>
          </button>
          <button type="button" disabled={busy} className="btn-primary flex-1 !py-2.5 text-sm"
            onClick={() => pressKeypad('SUBMIT')}>
            {busy ? '保存中…' : showEquals ? `计算 (${evaluated.cents ? formatMoney(evaluated.cents) : '='})` : '确认记账'}
          </button>
        </div>}
      </div>
    </> : <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-1 pb-[calc(var(--safe-bottom)+24px)]">
      <fieldset disabled={busy || compressing} className="space-y-3.5 text-sm">
        {!isOnline && <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-ink">
          当前处于离线模式，AI 解析需要连接云端；建议切回「手动记一笔」暂存到本地，恢复网络后自动同步。
        </p>}

        <input ref={imageInputRef} type="file" accept="image/*" className="sr-only"
          aria-label="选择支付截图或拍照识账" onChange={e => void handleSelectImage(e)} />

        {screenshot ? <div className="inset-surface flex items-center gap-3 border border-accent/35 p-2.5">
          <img src={screenshot.previewUrl} alt="待识别账单截图预览"
            className="size-16 shrink-0 rounded-xl border border-line object-cover" />
          <div className="min-w-0 flex-1 space-y-0.5 text-xs">
            <strong className="block truncate font-semibold text-ink">支付截图已压缩就绪</strong>
            <p className="text-muted">JPEG · {screenshot.width}×{screenshot.height} · {screenshot.sizeKb} KB</p>
            <button type="button" className="font-medium text-accent hover:underline"
              onClick={() => imageInputRef.current?.click()}>更换截图</button>
          </div>
          <button type="button" aria-label="移除截图" className="btn-icon !size-8 shrink-0"
            onClick={() => { setScreenshot(null); setResult(undefined); }}>
            <X size={15} aria-hidden="true" />
          </button>
        </div> : <button type="button" onClick={() => imageInputRef.current?.click()}
          className="inset-surface flex w-full items-center justify-center gap-2 rounded-2xl border border-dashed border-accent/45 px-4 py-3 text-xs font-semibold text-accent transition-colors hover:border-accent hover:bg-[var(--accent-soft)]/60">
          <Camera size={16} aria-hidden="true" />
          <span>{compressing ? '正在压缩截图…' : '选截图 / 拍照识账（多模态直传 AI）'}</span>
        </button>}

        <div className="segmented grid-cols-3" role="group" aria-label="文本来源">
          {(Object.entries(sources) as [keyof typeof sources, string][]).map(([id, label]) =>
            <button key={id} type="button" className="segmented-item !py-1.5 text-xs"
              aria-pressed={source === id} onClick={() => { setSource(id); setResult(undefined); }}>
              <span translate={id === 'shortcut_applepay' ? 'no' : undefined}>{label}</span>
            </button>)}
        </div>

        <div className="space-y-1.5">
          <label htmlFor="ingest-text" className="block text-xs font-medium text-muted">
            {screenshot ? '补充说明（选填，例如「可报销」「AA 分摊」）' : '账单文本'}
          </label>
          <textarea id="ingest-text" name="ingestText" rows={screenshot ? 2 : 4} autoComplete="off"
            className={field + ' resize-y'}
            placeholder={screenshot ? '可补充说明备注或直接点击下方解析…' : '粘贴支付截图 OCR 文本、消费通知或口述内容…'}
            value={text} onChange={e => { setText(e.target.value); setResult(undefined); }} />
        </div>

        {!screenshot && <div className="flex flex-wrap gap-2 text-xs">
          <button type="button" className="btn-secondary !rounded-full !px-3 !py-1.5 text-xs"
            onClick={() => { setSource('shortcut_ocr'); setText('支付成功\n瑞幸咖啡\n¥ 15.90\n微信支付'); setResult(undefined); }}>
            填入截图示例
          </button>
          <button type="button" className="btn-secondary !rounded-full !px-3 !py-1.5 text-xs"
            onClick={() => { setSource('shortcut_voice'); setText('今天早上坐地铁花了4元，中午吃面花了22元'); setResult(undefined); }}>
            填入语音示例
          </button>
        </div>}

        <div className="grid grid-cols-2 gap-2.5">
          <button type="button" disabled={!text.trim() && !screenshot} className="btn-secondary" onClick={() => void parseAI(true)}>
            预览解析
          </button>
          <button type="button" disabled={!text.trim() && !screenshot} className={primary} onClick={() => void parseAI(false)}>
            {busy ? (screenshot ? '识图入账中…' : '解析中…') : '解析并入账'}
          </button>
        </div>

        {busy && <p role="status" className="text-xs text-muted">
          {screenshot ? '正在用视觉模型识别支付截图…' : '正在解析账单文本…'}
        </p>}

        {result && <section aria-live="polite" className="inset-surface space-y-2.5 border border-line p-3.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <strong className="text-sm font-semibold">{result.preview ? '解析预览（尚未入账）' : '已处理结果'}</strong>
            {result.aiRemaining != null && <span className="text-muted">今日剩余 {result.aiRemaining} 次</span>}
          </div>
          <p className="text-muted">{result.summary}</p>
          <div className="divide-y divide-line rounded-xl bg-card px-3">
            {result.results.map(({ transaction: t, status, message: itemMsg }, i) => {
              const cat = t ? resolveCategory(t.category, customCategories) : null;
              return <div key={i} className="flex items-center justify-between gap-2 py-2.5">
                <div className="min-w-0 flex-1">
                  <strong className="block truncate text-sm font-medium">{t?.merchant || itemMsg || '未识别商户'}</strong>
                  <span className="text-muted">
                    {result.preview && status === 'created' ? '可入账' : statuses[status]}
                    {cat ? ` / ${cat.name}` : ''}{t?.subcategory ? ` / ${t.subcategory}` : ''}
                  </span>
                </div>
                {t && <b className="shrink-0 text-sm font-semibold">{formatMoney(t.amountCents, t.currency)}</b>}
              </div>;
            })}
          </div>
        </section>}

        {message && <p role="status" aria-live="polite" className="text-center text-xs font-medium text-accent">{message}</p>}
      </fieldset>
    </div>}
  </Sheet>;
}

export default QuickAddModal;
