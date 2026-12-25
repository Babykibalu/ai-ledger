import { useRef, useState } from 'react';
import { CreditCard } from 'lucide-react';
import type { ReimbursePayoutDTO } from '@shared/types';
import { createReimbursePayout, deleteReimbursePayout, updateReimbursePayout } from '../api/client';
import { addBankCard, BASE_PAYMENTS, isBankPayment, loadBankCards } from '../utils/bankCards';
import { centsToYuan, formatMoney, fromDateTimeLocalValue, parseAmount, toDateTimeLocalValue } from '../utils/format';
import { field, primary, Sheet } from './EditSheet';

export interface ReimbursePayoutSheetProps {
  payout?: ReimbursePayoutDTO;
  /** 当前待报销余额（仅作快捷填入提示，不限制金额上限） */
  pendingBalanceCents?: number;
  onClose: () => void;
  onChanged: () => void;
  onToast: (message: string) => void;
}

export function ReimbursePayoutSheet({
  payout,
  pendingBalanceCents = 0,
  onClose,
  onChanged,
  onToast,
}: ReimbursePayoutSheetProps) {
  const [amountText, setAmountText] = useState(() => (payout ? centsToYuan(payout.amountCents) : ''));
  const [receivedAtLocal, setReceivedAtLocal] = useState(() => toDateTimeLocalValue(payout?.receivedAt));
  const [payment, setPayment] = useState(payout?.payment || '银行卡');
  const [bankCards, setBankCards] = useState<string[]>(() => loadBankCards());
  const [newCard, setNewCard] = useState('');
  const [remark, setRemark] = useState(payout?.remark ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const amountRef = useRef<HTMLInputElement>(null);

  const bankSelected = isBankPayment(payment);

  function shiftPresetDay(daysAgo: number) {
    const target = new Date();
    target.setDate(target.getDate() - daysAgo);
    const timePart = receivedAtLocal.includes('T')
      ? receivedAtLocal.slice(11, 16)
      : toDateTimeLocalValue(target).slice(11, 16);
    setReceivedAtLocal(`${toDateTimeLocalValue(target).slice(0, 10)}T${timePart}`);
  }

  function handleAddCard() {
    const trimmed = newCard.trim();
    if (!trimmed) return;
    setBankCards(addBankCard(trimmed));
    setPayment(trimmed);
    setNewCard('');
  }

  async function handleSubmit() {
    if (busy) return;
    const amountCents = parseAmount(amountText);
    if (!amountCents || amountCents <= 0) {
      setError('请输入大于 0 的到账金额，最多两位小数');
      amountRef.current?.focus();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const payload = {
        amountCents,
        receivedAt: fromDateTimeLocalValue(receivedAtLocal),
        payment: payment.trim() || '银行卡',
        remark: remark.trim(),
      };
      if (payout) {
        await updateReimbursePayout(payout.id, payload);
        onToast('报销到账记录已更新');
      } else {
        await createReimbursePayout(payload);
        onToast(`已登记报销到账 ${formatMoney(amountCents)}`);
      }
      onChanged();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请检查网络后重试');
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (busy || !payout) return;
    setBusy(true);
    setError('');
    try {
      await deleteReimbursePayout(payout.id);
      onChanged();
      onClose();
      onToast('已删除该笔报销到账记录');
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败，请检查网络后重试');
    } finally {
      setBusy(false);
    }
  }

  return <Sheet title={payout ? '编辑报销到账' : '登记报销到账'} busy={busy} onClose={onClose}>
    <p className="rounded-xl border border-line bg-[var(--card-soft)] px-3 py-2 text-xs leading-relaxed text-muted">
      直接填写公司实际打款金额即可（可高于当前累计垫付，系统会自动计算待报余额或多报盈余）；此记录独立核算，不计入月/年收入或冲减消费。
    </p>

    <form className="space-y-3.5 text-sm" onSubmit={e => { e.preventDefault(); void handleSubmit(); }}>
      <fieldset disabled={busy} className="space-y-3.5">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="payout-amount" className="block text-xs font-medium text-muted">实际到账金额（元）</label>
            {!payout && pendingBalanceCents > 0 && <button type="button"
              className="text-xs font-medium text-accent hover:underline"
              onClick={() => setAmountText(centsToYuan(pendingBalanceCents))}>
              填入尚待报销 {formatMoney(pendingBalanceCents)}
            </button>}
          </div>
          <input ref={amountRef} id="payout-amount" className={field + ' num-display text-xl font-semibold'}
            inputMode="decimal" autoComplete="off" spellCheck={false} required placeholder="0.00…"
            value={amountText} onChange={e => setAmountText(e.target.value)} />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="payout-time" className="block text-xs font-medium text-muted">到账日期与时间</label>
            <div className="flex items-center gap-1">
              {([['今天', 0], ['昨天', 1], ['前天', 2]] as const).map(([label, daysAgo]) => {
                const d = new Date();
                d.setDate(d.getDate() - daysAgo);
                const active = receivedAtLocal.slice(0, 10) === toDateTimeLocalValue(d).slice(0, 10);
                return <button key={label} type="button" onClick={() => shiftPresetDay(daysAgo)}
                  className={'rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ' +
                    (active
                      ? 'border-accent bg-[var(--accent-soft)] text-accent'
                      : 'border-line bg-[var(--card-soft)] text-muted hover:text-ink')}>
                  {label}
                </button>;
              })}
              <button type="button" onClick={() => setReceivedAtLocal(toDateTimeLocalValue())}
                className="rounded-full border border-line bg-[var(--card-soft)] px-2.5 py-0.5 text-[11px] font-medium text-muted transition-colors hover:text-ink">
                此刻
              </button>
            </div>
          </div>
          <div className="min-w-0 overflow-hidden rounded-xl border border-line bg-[var(--card-soft)] transition-colors focus-within:border-accent">
            <input id="payout-time" type="datetime-local" required
              className="num-inline block min-h-[44px] w-full min-w-0 max-w-full appearance-none bg-transparent px-3.5 py-2 text-left text-ink outline-none"
              value={receivedAtLocal} onChange={e => setReceivedAtLocal(e.target.value)} />
          </div>
        </div>

        <div className="space-y-2">
          <span className="block text-xs font-medium text-muted">
            收款方式{bankSelected && payment !== '银行卡' ? `（当前：${payment}）` : ''}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {BASE_PAYMENTS.map(p => {
              const active = p === '银行卡' ? bankSelected : payment === p;
              return <button key={p} type="button" aria-pressed={active}
                onClick={() => setPayment(p)}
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
            <div className="text-xs font-medium text-muted">选择收款银行卡，或新增常用卡</div>
            <div className="flex flex-wrap gap-1.5">
              {bankCards.map(card => {
                const active = payment === card;
                return <button key={card} type="button" aria-pressed={active}
                  onClick={() => setPayment(active ? '银行卡' : card)}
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
              <label htmlFor="payout-new-card" className="sr-only">添加新银行卡</label>
              <input id="payout-new-card" type="text" autoComplete="off" spellCheck={false}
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

        <div className="space-y-1.5">
          <label htmlFor="payout-remark" className="block text-xs font-medium text-muted">备注（选填）</label>
          <input id="payout-remark" className={field} autoComplete="off"
            value={remark} onChange={e => setRemark(e.target.value)}
            placeholder="例如：12月第一批统一报销、含出差补贴…" />
        </div>

        {error && <p className="text-xs font-medium text-[var(--danger)]" role="alert">{error}</p>}

        <button type="submit" className={primary}>
          {busy ? '保存中…' : payout ? '保存修改' : '确认登记到账'}
        </button>
      </fieldset>
    </form>

    {payout && (confirmDelete ? <div className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs">
      <span className="font-medium text-[var(--danger)]">删除后报销池余额将自动重算，确认删除？</span>
      <div className="flex shrink-0 items-center gap-2">
        <button type="button" disabled={busy} className="rounded-lg bg-card px-2.5 py-1.5 font-medium text-ink"
          onClick={() => setConfirmDelete(false)}>取消</button>
        <button type="button" disabled={busy} className="rounded-lg bg-[var(--danger)] px-2.5 py-1.5 font-semibold text-white"
          onClick={() => void handleDelete()}>{busy ? '删除中…' : '确认删除'}</button>
      </div>
    </div> : <button type="button" disabled={busy}
      className="w-full rounded-xl py-2.5 text-sm font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger-soft)]"
      onClick={() => setConfirmDelete(true)}>删除这笔到账记录</button>)}
  </Sheet>;
}

export default ReimbursePayoutSheet;
