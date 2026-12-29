import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type TouchEvent } from 'react';
import { ArrowLeft, ArrowRight, CreditCard, RotateCcw, X } from 'lucide-react';
import { getCategoriesForType, getDefaultCategoryForType, getSubcategories, resolveCategory } from '@shared/categories';
import type { CreateTransactionInput, CustomCategory, TransactionDTO, TransactionType } from '@shared/types';
import { ApiRequestError, createTransaction, deleteTransaction, updateTransaction } from '../api/client';
import { addBankCard, BASE_PAYMENTS, isBankPayment, loadBankCards } from '../utils/bankCards';
import { centsToYuan, formatMoney, fromDateTimeLocalValue, parseAmount, toDateTimeLocalValue, uuid } from '../utils/format';
import {
  getPreferredPaymentForCategory,
  loadLastPayment,
  loadQuickTemplates,
  recordQuickTemplate,
  saveLastPayment,
  type QuickTemplate,
} from '../utils/quickTemplates';
import { CategoryIcon } from './CategoryIcon';

export const types: Record<TransactionType, string> = {
  expense: '支出',
  income: '收入',
  transfer: '转账',
  refund: '退款',
};
export const field = 'block w-full min-w-0 rounded-xl border border-line bg-[var(--card-soft)] px-3.5 py-2.5 text-ink placeholder:text-muted transition-colors focus:border-accent';
export const primary = 'btn-primary w-full';

export function Sheet({ title, onClose, busy, compact = false, children }: {
  title: string; onClose: () => void; busy: boolean; compact?: boolean; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [closing, setClosing] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const closeTimer = useRef<number>(0);
  const dragState = useRef<{
    active: boolean;
    fromHandle: boolean;
    startX: number;
    startY: number;
    startTime: number;
    lastY: number;
  }>({ active: false, fromHandle: false, startX: 0, startY: 0, startTime: 0, lastY: 0 });

  const requestClose = useCallback(() => {
    if (busy || closing) return;
    const reduced = typeof window !== 'undefined'
      && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      onClose();
      return;
    }
    setClosing(true);
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      onClose();
    }, 200);
  }, [busy, closing, onClose]);

  useEffect(() => {
    const dialog = ref.current!;
    if (!dialog.open) dialog.showModal();
    return () => {
      window.clearTimeout(closeTimer.current);
      if (dialog.open) dialog.close();
    };
  }, []);

  function beginDrag(e: TouchEvent, fromHandle: boolean) {
    if (busy || closing || e.touches.length !== 1) return;
    const target = e.target as HTMLElement | null;
    if (!fromHandle && target?.closest('input, textarea, select, [data-no-sheet-drag]')) return;
    const dialog = ref.current;
    if (!fromHandle && dialog && dialog.scrollTop > 0) return;
    const touch = e.touches[0]!;
    dragState.current = {
      active: fromHandle,
      fromHandle,
      startX: touch.clientX,
      startY: touch.clientY,
      startTime: Date.now(),
      lastY: 0,
    };
    if (fromHandle) setDragging(true);
  }

  function moveDrag(e: TouchEvent) {
    if (busy || closing || e.touches.length !== 1) return;
    const st = dragState.current;
    if (!st.startTime) return;
    const touch = e.touches[0]!;
    const dx = touch.clientX - st.startX;
    const dy = touch.clientY - st.startY;

    if (!st.active) {
      const dialog = ref.current;
      if (dialog && dialog.scrollTop > 0) {
        st.startTime = 0;
        return;
      }
      if (dy > 14 && dy > Math.abs(dx) * 1.45) {
        st.active = true;
        st.startY = touch.clientY;
        setDragging(true);
      } else if (dy < -8 || Math.abs(dx) > 14) {
        st.startTime = 0;
        return;
      } else {
        return;
      }
    }

    const offset = Math.max(0, touch.clientY - st.startY);
    st.lastY = offset;
    setDragY(offset);
  }

  function endDrag() {
    const st = dragState.current;
    if (!st.startTime) return;
    const wasActive = st.active;
    const offset = st.lastY;
    const elapsed = Math.max(1, Date.now() - st.startTime);
    const velocity = offset / elapsed;
    st.active = false;
    st.startTime = 0;
    st.lastY = 0;
    setDragging(false);

    if (wasActive && (offset > 92 || (offset > 36 && velocity > 0.55))) {
      requestClose();
    } else if (offset > 0) {
      setDragY(0);
    }
  }

  const dialogStyle: CSSProperties = closing
    ? ({ '--sheet-drag-y': `${dragY}px` } as CSSProperties)
    : dragY > 0 || dragging
      ? {
          transform: `translateY(${dragY}px)`,
          transition: dragging ? 'none' : 'transform 0.26s cubic-bezier(0.32, 0.72, 0, 1)',
        }
      : { transition: 'transform 0.26s cubic-bezier(0.32, 0.72, 0, 1)' };

  return <dialog ref={ref} aria-label={title}
    data-closing={closing ? 'true' : undefined}
    style={dialogStyle}
    onCancel={e => { e.preventDefault(); requestClose(); }}
    onClick={e => { if (e.target === e.currentTarget) requestClose(); }}
    onTouchStart={e => beginDrag(e, false)}
    onTouchMove={moveDrag}
    onTouchEnd={endDrag}
    onTouchCancel={endDrag}
    className={'sheet-dialog fixed inset-x-0 bottom-0 top-auto mx-auto w-full max-w-[min(100vw,440px)] overscroll-contain rounded-t-[28px] border-t border-line bg-card text-ink shadow-2xl ' +
      (compact ? 'max-h-[95dvh] overflow-hidden ' : 'max-h-[92dvh] overflow-x-hidden overflow-y-auto ') +
      (closing ? 'animate-drawer-out' : 'animate-drawer')}>
    <div className={compact ? 'flex max-h-[95dvh] w-full min-w-0 max-w-full flex-col overflow-x-hidden' : 'w-full min-w-0 max-w-full space-y-4 overflow-x-hidden px-5 pt-3 pb-[calc(var(--safe-bottom)+24px)]'}>
      <div
        className={compact ? 'shrink-0 touch-none px-5 pt-2.5 pb-2' : 'touch-none'}
        onTouchStart={e => { e.stopPropagation(); beginDrag(e, true); }}
        onTouchMove={e => { e.stopPropagation(); moveDrag(e); }}
        onTouchEnd={e => { e.stopPropagation(); endDrag(); }}
        onTouchCancel={e => { e.stopPropagation(); endDrag(); }}>
        <div className="mx-auto mb-2.5 h-1.5 w-10 rounded-full bg-[var(--bar-track)]" aria-hidden="true" />
        <header className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
          <button type="button" disabled={busy || closing} aria-label="关闭弹窗"
            className="btn-icon !size-8" onClick={requestClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
      </div>
      {children}
    </div>
  </dialog>;
}

export function EntryForm({ transaction: t, customCategories = [], busy, onSave }: {
  transaction?: TransactionDTO; customCategories?: readonly CustomCategory[];
  busy: boolean; onSave: (input: CreateTransactionInput) => Promise<void>;
}) {
  const [txType, setTxType] = useState<TransactionType>(t?.type ?? 'expense');
  const [category, setCategory] = useState(t?.category ?? 'food');
  const [sub, setSub] = useState(t?.subcategory ?? '');
  const [payment, setPayment] = useState(() => t?.payment || loadLastPayment());
  const [toAccount, setToAccount] = useState(() => t?.toAccount ?? '');
  const [bankCards, setBankCards] = useState<string[]>(() => loadBankCards());
  const [newCard, setNewCard] = useState('');
  const [occurredAtLocal, setOccurredAtLocal] = useState(() => toDateTimeLocalValue(t?.occurredAt));
  const [aa, setAA] = useState(t?.isAA ?? false);
  const [reimbursable, setReimbursable] = useState(t?.isReimbursable ?? false);
  const [remarkText, setRemarkText] = useState(t?.remark ?? '');
  const [error, setError] = useState('');
  const [templates] = useState<QuickTemplate[]>(() => (t ? [] : loadQuickTemplates()));
  const amountRef = useRef<HTMLInputElement>(null);
  const reimbManualRef = useRef(false);
  const paymentManualRef = useRef(Boolean(t));

  const REIMB_HINT_RE = /可报销|待报销|要报销|走报销|公司垫付|公费|报销/;
  const NOT_REIMB_RE = /不可报销|不能报销|不报销|无法报销|自费/;
  const isReimbursePayoutSelection = !t && txType === 'income' && category === 'reimburse'
    && sub !== 'AA 收款' && sub !== '闲置二手';

  const categories = getCategoriesForType(txType, customCategories);
  const subs = getSubcategories(category, customCategories);
  const currentCat = resolveCategory(category, customCategories);
  const autoName = sub || currentCat.name;
  const bankSelected = isBankPayment(payment);
  const categoryHeading: Record<TransactionType, string> = {
    expense: '支出分类',
    income: '收入来源分类',
    transfer: '转账类型（不计入收支）',
    refund: '退款冲销分类（抵扣原消费支出）',
  };

  function handleTypeChange(nextType: TransactionType) {
    setTxType(nextType);
    if (nextType !== 'expense') {
      setReimbursable(false);
    }
    const nextList = getCategoriesForType(nextType, customCategories);
    if (!nextList.some(c => c.id === category)) {
      setCategory(getDefaultCategoryForType(nextType));
      setSub('');
    }
  }

  function handleAddCard() {
    const trimmed = newCard.trim();
    if (!trimmed) return;
    setBankCards(addBankCard(trimmed));
    paymentManualRef.current = true;
    setPayment(trimmed);
    setNewCard('');
  }

  function applyTemplate(tpl: QuickTemplate) {
    setTxType(tpl.type);
    setCategory(tpl.category);
    setSub(tpl.subcategory);
    setPayment(tpl.payment);
    setReimbursable(tpl.type === 'expense' && tpl.isReimbursable);
    paymentManualRef.current = true;
    reimbManualRef.current = true;
    amountRef.current?.focus();
  }

  function shiftPresetDay(daysAgo: number) {
    const target = new Date();
    target.setDate(target.getDate() - daysAgo);
    const timePart = occurredAtLocal.includes('T') ? occurredAtLocal.slice(11, 16) : toDateTimeLocalValue(target).slice(11, 16);
    const datePart = toDateTimeLocalValue(target).slice(0, 10);
    setOccurredAtLocal(`${datePart}T${timePart}`);
  }

  return <form onSubmit={async e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const value = (key: string) => String(data.get(key) ?? '').trim();
    const amountCents = parseAmount(value('amount'));
    if (!amountCents || amountCents <= 0) {
      setError('请输入大于 0 的金额，最多两位小数');
      amountRef.current?.focus();
      return;
    }
    const remark = value('remark');
    const merchant = value('merchant') || sub || remark || currentCat.name;
    const finalPayment = payment.trim() || '微信支付';
    const finalReimb = txType === 'expense' && reimbursable;
    setError('');
    saveLastPayment(finalPayment, category);
    if (!t) {
      recordQuickTemplate({
        type: txType,
        category,
        subcategory: sub,
        payment: finalPayment,
        isReimbursable: finalReimb,
      });
    }
    await onSave({
      amountCents,
      merchant,
      type: txType,
      category,
      subcategory: sub,
      payment: finalPayment,
      toAccount: txType === 'transfer' ? toAccount.trim() : '',
      occurredAt: fromDateTimeLocalValue(occurredAtLocal),
      remark,
      isAA: aa,
      aaSettled: aa && data.has('settled'),
      isReimbursable: finalReimb,
    });
  }}>
    <fieldset disabled={busy} className="grid min-w-0 grid-cols-2 gap-3.5 text-sm">
      {!t && templates.length > 0 && <div className="col-span-2 space-y-1.5">
        <span className="block text-xs font-medium text-muted">常用一键填（点选后直接输金额）</span>
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {templates.slice(0, 6).map(tpl => {
            const cat = resolveCategory(tpl.category, customCategories);
            const active = txType === tpl.type && category === tpl.category
              && sub === tpl.subcategory && payment === tpl.payment && reimbursable === tpl.isReimbursable;
            return <button key={tpl.key} type="button" onClick={() => applyTemplate(tpl)}
              className={'inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
                (active
                  ? 'border-accent bg-[var(--accent-soft)] text-accent'
                  : 'border-line bg-[var(--card-soft)] text-ink hover:border-accent')}>
              <CategoryIcon categoryId={cat.id} color={cat.color} emoji={cat.icon} size="xs" />
              <span>{tpl.subcategory || cat.name}</span>
              <span className="text-[10px] text-muted">· {tpl.payment}</span>
              {tpl.isReimbursable && <span className="rounded bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-700 dark:text-amber-300">报</span>}
            </button>;
          })}
        </div>
      </div>}

      <div className="col-span-2 space-y-1.5">
        <label htmlFor="entry-amount" className="block text-xs font-medium text-muted">金额（元）</label>
        <input ref={amountRef} id="entry-amount" className={field + ' num-display text-xl font-semibold'}
          name="amount" inputMode="decimal" autoComplete="off" spellCheck={false} required
          placeholder="0.00…" defaultValue={t && centsToYuan(t.amountCents)}
          aria-invalid={Boolean(error)} aria-describedby={error ? 'entry-amount-error' : undefined} />
        {error && <p id="entry-amount-error" className="text-xs font-medium text-[var(--danger)]" role="alert">{error}</p>}
      </div>

      <div className="segmented col-span-2 grid-cols-4" role="group" aria-label="交易类型">
        {(Object.entries(types) as [TransactionType, string][]).map(([id, name]) =>
          <button key={id} type="button" className="segmented-item"
            aria-pressed={txType === id} onClick={() => handleTypeChange(id)}>
            {name}
          </button>)}
      </div>

      {!t && txType === 'refund' && <p className="col-span-2 rounded-xl border border-line bg-[var(--accent-soft)] px-3 py-2 text-xs text-ink">
        小技巧：直接点明细里的原消费，底部点「记录这笔的退款」可自动带入金额、分类和商户。
      </p>}

      <div className="col-span-2 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="entry-time" className="block text-xs font-medium text-muted">日期与时间</label>
          <div className="flex items-center gap-1">
            {([['今天', 0], ['昨天', 1], ['前天', 2]] as const).map(([label, daysAgo]) => {
              const d = new Date();
              d.setDate(d.getDate() - daysAgo);
              const active = occurredAtLocal.slice(0, 10) === toDateTimeLocalValue(d).slice(0, 10);
              return <button key={label} type="button" onClick={() => shiftPresetDay(daysAgo)}
                className={'rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ' +
                  (active
                    ? 'border-accent bg-[var(--accent-soft)] text-accent'
                    : 'border-line bg-[var(--card-soft)] text-muted hover:text-ink')}>
                {label}
              </button>;
            })}
            <button type="button" onClick={() => setOccurredAtLocal(toDateTimeLocalValue())}
              className="rounded-full border border-line bg-[var(--card-soft)] px-2.5 py-0.5 text-[11px] font-medium text-muted transition-colors hover:text-ink">
              此刻
            </button>
          </div>
        </div>
        <div className="min-w-0 overflow-hidden rounded-xl border border-line bg-[var(--card-soft)] transition-colors focus-within:border-accent">
          <input id="entry-time" name="occurredAt" type="datetime-local" required
            className="num-inline block min-h-[44px] w-full min-w-0 max-w-full appearance-none bg-transparent px-3.5 py-2 text-left text-ink outline-none"
            value={occurredAtLocal}
            onChange={e => setOccurredAtLocal(e.target.value)} />
        </div>
      </div>

      <div className="col-span-2 space-y-2">
        <span className="block text-xs font-medium text-muted">{categoryHeading[txType]}</span>
        <div className="flex flex-wrap gap-1.5">
          {categories.map(c => {
            const active = category === c.id;
            return <button key={c.id} type="button" aria-pressed={active}
              onClick={() => {
                setCategory(c.id);
                setSub('');
                if (!t && !paymentManualRef.current) {
                  const preferred = getPreferredPaymentForCategory(c.id);
                  if (preferred) setPayment(preferred);
                }
              }}
              className={'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
                (active
                  ? 'border-accent bg-accent text-white'
                  : 'border-line bg-[var(--card-soft)] text-ink hover:border-[var(--border-strong)]')}>
              <CategoryIcon categoryId={c.id} color={active ? '#ffffff' : c.color} emoji={c.icon} size="xs" />
              <span>{c.name}</span>
            </button>;
          })}
        </div>
      </div>

      {isReimbursePayoutSelection && <p className="col-span-2 rounded-xl border border-accent/35 bg-[var(--accent-soft)] px-3 py-2 text-xs text-ink">
        已识别为报销到账：保存后将自动存入「独立报销池」，不计入月/年收入。
      </p>}

      {subs.length > 0 && <div className="col-span-2 space-y-2">
        <span className="block text-xs font-medium text-muted">快捷细项（点选后可免填商户）</span>
        <div className="flex flex-wrap gap-1.5">
          {subs.map(s => {
            const active = sub === s;
            return <button key={s} type="button" aria-pressed={active}
              onClick={() => setSub(active ? '' : s)}
              className={'rounded-full border px-3 py-1 text-xs font-medium transition-colors ' +
                (active
                  ? 'border-accent bg-accent text-white'
                  : 'border-line bg-[var(--card-soft)] text-ink hover:border-[var(--border-strong)]')}>
              {s}
            </button>;
          })}
        </div>
      </div>}

      <div className="col-span-2 space-y-2">
        <span className="block text-xs font-medium text-muted">
          {txType === 'transfer' ? '转出账户' : '支付方式'}{bankSelected && payment !== '银行卡' ? `（当前：${payment}）` : ''}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {BASE_PAYMENTS.map(p => {
            const active = p === '银行卡' ? bankSelected : payment === p;
            return <button key={p} type="button" aria-pressed={active}
              onClick={() => { paymentManualRef.current = true; setPayment(p); }}
              className={'rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ' +
                (active
                  ? 'border-accent bg-accent text-white'
                  : 'border-line bg-[var(--card-soft)] text-ink hover:border-[var(--border-strong)]')}>
              <span translate={p === 'Apple Pay' ? 'no' : undefined}>
                {p === '银行卡' && bankSelected && payment !== '银行卡' ? `银行卡：${payment}` : p}
              </span>
            </button>;
          })}
        </div>

        {bankSelected && <div className="inset-surface space-y-2.5 border border-line p-3">
          <div className="text-xs font-medium text-muted">选择具体银行卡，或新增常用卡</div>
          <div className="flex flex-wrap gap-1.5">
            {bankCards.map(card => {
              const active = payment === card;
              return <button key={card} type="button" aria-pressed={active}
                onClick={() => { paymentManualRef.current = true; setPayment(active ? '银行卡' : card); }}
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
            <label htmlFor="sheet-new-card" className="sr-only">添加新银行卡</label>
            <input id="sheet-new-card" name="newBankCard" type="text" autoComplete="off" spellCheck={false}
              value={newCard} onChange={e => setNewCard(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddCard(); } }}
              placeholder="新增卡片，如招行工资卡…"
              className="min-w-0 flex-1 rounded-xl border border-line bg-card px-3 py-1.5 text-xs text-ink placeholder:text-muted" />
            <button type="button" disabled={!newCard.trim()} onClick={handleAddCard}
              className="btn-primary shrink-0 !rounded-xl !px-3 !py-1.5 text-xs">
              添加银行卡
            </button>
          </div>
        </div>}
      </div>

      {txType === 'transfer' && <div className="col-span-2 space-y-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-muted">
          <ArrowRight size={13} className="text-accent" aria-hidden="true" />
          <span>转入账户（双向转账目标{toAccount ? `：${toAccount}` : '，选填'}）</span>
        </span>
        <div className="flex flex-wrap gap-1.5">
          {[...BASE_PAYMENTS.filter(p => p !== '银行卡'), ...bankCards].map(acc => {
            const active = toAccount === acc;
            return <button key={acc} type="button" aria-pressed={active}
              onClick={() => setToAccount(active ? '' : acc)}
              className={'rounded-full border px-3 py-1 text-xs font-medium transition-colors ' +
                (active
                  ? 'border-accent bg-accent text-white'
                  : 'border-line bg-[var(--card-soft)] text-ink hover:border-[var(--border-strong)]')}>
              {acc}
            </button>;
          })}
        </div>
      </div>}

      <div className="col-span-2 space-y-1.5">
        <label htmlFor="entry-merchant" className="block text-xs font-medium text-muted">商户或事项（选填）</label>
        <input id="entry-merchant" className={field} name="merchant" autoComplete="off"
          placeholder={`留空自动记为「${autoName}」…`} defaultValue={t?.merchant} />
      </div>

      <div className="col-span-2 space-y-1.5">
        <label htmlFor="entry-remark" className="block text-xs font-medium text-muted">备注（选填）</label>
        <input id="entry-remark" className={field} name="remark" autoComplete="off"
          placeholder="可补充同行人、优惠等说明（填「可报销」将自动打开开关）…" value={remarkText}
          onChange={e => {
            const next = e.target.value;
            setRemarkText(next);
            if (txType === 'expense' && !reimbManualRef.current
              && REIMB_HINT_RE.test(next) && !NOT_REIMB_RE.test(next)) {
              setReimbursable(true);
            }
          }} />
      </div>

      <div className="col-span-2 flex flex-wrap gap-2">
        {txType === 'expense' && <label className={'inset-surface inline-flex cursor-pointer items-center gap-2.5 border px-3.5 py-2 text-xs font-medium transition-colors ' +
          (reimbursable ? 'border-amber-500/60 bg-amber-500/12 text-ink' : 'border-line')}>
          <span>可报销（计入报销池）</span>
          <input role="switch" type="checkbox" className="ios-switch"
            style={{ '--switch-on': '#d97706' } as CSSProperties}
            checked={reimbursable}
            onChange={e => {
              reimbManualRef.current = true;
              setReimbursable(e.target.checked);
            }} />
        </label>}
        <label className="inset-surface inline-flex cursor-pointer items-center gap-2.5 border border-line px-3.5 py-2 text-xs font-medium">
          <span>AA 分摊</span>
          <input role="switch" type="checkbox" className="ios-switch" checked={aa} onChange={e => setAA(e.target.checked)} />
        </label>
        {aa && <label className="inset-surface inline-flex cursor-pointer items-center gap-2.5 border border-line px-3.5 py-2 text-xs font-medium">
          <span>对方已结清</span>
          <input role="switch" type="checkbox" className="ios-switch" name="settled" defaultChecked={t?.aaSettled} />
        </label>}
      </div>

      {t && <p className="col-span-2 text-xs text-muted">保存修改后，系统会自动学习商户分类并清除待审核状态。</p>}
      <button type="submit" className={primary + ' col-span-2'}>
        {busy ? '保存中…' : t ? '保存修改' : '记入账本'}
      </button>
    </fieldset>
  </form>;
}

export interface EditSheetProps {
  transaction: TransactionDTO;
  customCategories?: readonly CustomCategory[];
  isOnline?: boolean;
  initialRefundMode?: boolean;
  onEnqueueOffline?: (input: CreateTransactionInput) => unknown;
  onClose: () => void;
  onChanged: () => void;
  onToast?: (message: string) => void;
}

export function EditSheet({ transaction, customCategories = [], isOnline = navigator.onLine, initialRefundMode = false, onEnqueueOffline, onClose, onChanged, onToast }: EditSheetProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [refundMode, setRefundMode] = useState(initialRefundMode && transaction.type === 'expense');
  const [refundAmount, setRefundAmount] = useState(() => centsToYuan(transaction.amountCents));
  const [refundTime, setRefundTime] = useState(() => toDateTimeLocalValue());
  const [refundPayment, setRefundPayment] = useState(transaction.payment || '微信支付');
  const [refundRemark, setRefundRemark] = useState('原消费退款');

  const origCat = resolveCategory(transaction.category, customCategories);

  async function commit(input?: CreateTransactionInput) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (input) await updateTransaction(transaction.id, input);
      else await deleteTransaction(transaction.id);
      onChanged();
      onClose();
      onToast?.(input ? '修改已保存' : '已删除该笔流水');
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  }

  async function submitRefund() {
    if (busy) return;
    const cents = parseAmount(refundAmount);
    if (!cents || cents <= 0) {
      setError('请输入大于 0 的退款金额，最多两位小数');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const input: CreateTransactionInput = {
        id: uuid(),
        amountCents: cents,
        currency: transaction.currency,
        type: 'refund',
        category: transaction.category,
        subcategory: transaction.subcategory,
        merchant: transaction.merchant,
        payment: refundPayment.trim() || transaction.payment || '微信支付',
        occurredAt: fromDateTimeLocalValue(refundTime),
        remark: refundRemark.trim() || '原消费退款',
        source: 'manual',
      };
      let offline = !isOnline;
      if (!offline) {
        try {
          await createTransaction(input);
        } catch (e) {
          if (!(e instanceof ApiRequestError && e.isNetworkError) || !onEnqueueOffline) throw e;
          offline = true;
        }
      }
      if (offline && onEnqueueOffline) {
        await onEnqueueOffline(input);
      } else {
        onChanged();
      }
      onClose();
      onToast?.(offline
        ? `退款 ${formatMoney(cents, transaction.currency)} 已暂存离线队列`
        : `已记录退款 ${formatMoney(cents, transaction.currency)}（抵扣${origCat.name}）`);
    } catch (e) {
      setError(e instanceof Error ? e.message : '记录退款失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  }

  function shiftRefundDay(daysAgo: number) {
    const target = new Date();
    target.setDate(target.getDate() - daysAgo);
    const timePart = refundTime.includes('T') ? refundTime.slice(11, 16) : toDateTimeLocalValue(target).slice(11, 16);
    setRefundTime(`${toDateTimeLocalValue(target).slice(0, 10)}T${timePart}`);
  }

  return <Sheet title={refundMode ? '记录原消费退款' : '编辑流水'} busy={busy} onClose={onClose}>
    {refundMode ? <form className="space-y-4 text-sm" onSubmit={e => { e.preventDefault(); void submitRefund(); }}>
      <div className="inset-surface flex items-center justify-between gap-3 border border-line p-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <CategoryIcon categoryId={transaction.category} color={origCat.color} emoji={origCat.icon} tx={transaction} size="sm" />
          <div className="min-w-0">
            <div className="text-[11px] text-muted">原消费记录（将自动冲销对应分类）</div>
            <strong className="mt-0.5 block truncate text-sm font-semibold text-ink">
              {transaction.merchant || origCat.name}
            </strong>
            <div className="text-xs text-muted">
              {origCat.name}{transaction.subcategory ? ` / ${transaction.subcategory}` : ''} · {transaction.occurredAt.slice(0, 10)}
            </div>
          </div>
        </div>
        <b className="num-inline shrink-0 text-sm font-semibold text-ink">
          {formatMoney(transaction.amountCents, transaction.currency)}
        </b>
      </div>

      <fieldset disabled={busy} className="space-y-3.5">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="refund-amount" className="block text-xs font-medium text-muted">退款金额（元，部分退款可直接修改）</label>
            {refundAmount !== centsToYuan(transaction.amountCents) && <button type="button"
              className="text-xs font-medium text-accent hover:underline"
              onClick={() => setRefundAmount(centsToYuan(transaction.amountCents))}>
              恢复全额
            </button>}
          </div>
          <input id="refund-amount" className={field + ' num-display text-xl font-semibold'}
            inputMode="decimal" autoComplete="off" spellCheck={false} required
            value={refundAmount} onChange={e => setRefundAmount(e.target.value)} />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="refund-time" className="block text-xs font-medium text-muted">退款日期与时间</label>
            <div className="flex items-center gap-1">
              {([['今天', 0], ['昨天', 1]] as const).map(([label, daysAgo]) => {
                const d = new Date();
                d.setDate(d.getDate() - daysAgo);
                const active = refundTime.slice(0, 10) === toDateTimeLocalValue(d).slice(0, 10);
                return <button key={label} type="button" onClick={() => shiftRefundDay(daysAgo)}
                  className={'rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ' +
                    (active
                      ? 'border-accent bg-[var(--accent-soft)] text-accent'
                      : 'border-line bg-[var(--card-soft)] text-muted hover:text-ink')}>
                  {label}
                </button>;
              })}
              <button type="button" onClick={() => setRefundTime(toDateTimeLocalValue())}
                className="rounded-full border border-line bg-[var(--card-soft)] px-2.5 py-0.5 text-[11px] font-medium text-muted transition-colors hover:text-ink">
                此刻
              </button>
            </div>
          </div>
          <div className="min-w-0 overflow-hidden rounded-xl border border-line bg-[var(--card-soft)] transition-colors focus-within:border-accent">
            <input id="refund-time" type="datetime-local" required
              className="num-inline block min-h-[44px] w-full min-w-0 max-w-full appearance-none bg-transparent px-3.5 py-2 text-left text-ink outline-none"
              value={refundTime} onChange={e => setRefundTime(e.target.value)} />
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="refund-payment" className="block text-xs font-medium text-muted">退回账户</label>
          <input id="refund-payment" className={field} autoComplete="off"
            value={refundPayment} onChange={e => setRefundPayment(e.target.value)} />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="refund-remark" className="block text-xs font-medium text-muted">备注（选填）</label>
          <input id="refund-remark" className={field} autoComplete="off"
            value={refundRemark} onChange={e => setRefundRemark(e.target.value)}
            placeholder="例如：尺码不合退货、部分退款…" />
        </div>

        {error && <p className="text-xs font-medium text-[var(--danger)]" role="alert">{error}</p>}

        <div className="grid grid-cols-3 gap-2.5 pt-1">
          <button type="button" className="btn-secondary inline-flex items-center justify-center gap-1"
            onClick={() => { setRefundMode(false); setError(''); }}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>返回</span>
          </button>
          <button type="submit" className={primary + ' col-span-2'}>
            {busy ? '记录中…' : '确认记录退款'}
          </button>
        </div>
      </fieldset>
    </form> : <>
      <EntryForm key={transaction.id} transaction={transaction} customCategories={customCategories}
        busy={busy} onSave={commit} />
      {error && <p className="text-xs font-medium text-[var(--danger)]" role="alert">{error}</p>}
      {transaction.type === 'expense' && <button type="button" disabled={busy}
        className="btn-secondary inline-flex w-full items-center justify-center gap-1.5 text-sm font-medium text-accent"
        onClick={() => {
          setError('');
          setConfirmDelete(false);
          setRefundAmount(centsToYuan(transaction.amountCents));
          setRefundTime(toDateTimeLocalValue());
          setRefundPayment(transaction.payment || '微信支付');
          setRefundRemark('原消费退款');
          setRefundMode(true);
        }}>
        <RotateCcw size={15} aria-hidden="true" />
        <span>记录这笔的退款（全额 / 部分）</span>
      </button>}
      {confirmDelete ? <div className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs">
        <span className="font-medium text-[var(--danger)]">删除后无法恢复，确认撤销这笔？</span>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" disabled={busy} className="rounded-lg bg-card px-2.5 py-1.5 font-medium text-ink"
            onClick={() => setConfirmDelete(false)}>取消</button>
          <button type="button" disabled={busy} className="rounded-lg bg-[var(--danger)] px-2.5 py-1.5 font-semibold text-white"
            onClick={() => void commit()}>{busy ? '删除中…' : '确认删除'}</button>
        </div>
      </div> : <button type="button" disabled={busy}
        className="w-full rounded-xl py-2.5 text-sm font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger-soft)]"
        onClick={() => setConfirmDelete(true)}>撤销并删除这笔</button>}
    </>}
  </Sheet>;
}

export default EditSheet;
