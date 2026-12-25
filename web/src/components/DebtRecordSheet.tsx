import { useRef, useState } from 'react';
import { CreditCard } from 'lucide-react';
import type { DebtDirection, DebtRecordDTO } from '@shared/types';
import { createDebtRecord, deleteDebtRecord, updateDebtRecord } from '../api/client';
import { addBankCard, BASE_PAYMENTS, isBankPayment, loadBankCards } from '../utils/bankCards';
import { centsToYuan, formatMoney, fromDateTimeLocalValue, parseAmount, toDateTimeLocalValue } from '../utils/format';
import { loadLastPayment } from '../utils/quickTemplates';
import { field, primary, Sheet } from './EditSheet';

export const DEBT_DIRECTION_META: Record<DebtDirection, { label: string; short: string; hint: string }> = {
  lend: { label: '我借出 / AA垫付', short: '借出/垫付', hint: '对方欠你钱，增加待收回余额' },
  repay: { label: '对方还我 / AA收款', short: '对方还我', hint: '减少对方的待收回余额' },
  borrow: { label: '我向对方借入', short: '我借入', hint: '你欠对方钱，增加待归还余额' },
  return: { label: '我还给对方', short: '我还对方', hint: '减少你的待归还余额' },
};

export interface DebtRecordSheetProps {
  record?: DebtRecordDTO;
  presetPerson?: string;
  presetDirection?: DebtDirection;
  suggestedAmountCents?: number;
  knownPeople?: readonly string[];
  onClose: () => void;
  onChanged: () => void;
  onToast: (message: string) => void;
}

export function DebtRecordSheet({
  record,
  presetPerson = '',
  presetDirection = 'lend',
  suggestedAmountCents = 0,
  knownPeople = [],
  onClose,
  onChanged,
  onToast,
}: DebtRecordSheetProps) {
  const [person, setPerson] = useState(record?.person ?? presetPerson);
  const [direction, setDirection] = useState<DebtDirection>(record?.direction ?? presetDirection);
  const [amountText, setAmountText] = useState(() => (record ? centsToYuan(record.amountCents) : ''));
  const [occurredAtLocal, setOccurredAtLocal] = useState(() => toDateTimeLocalValue(record?.occurredAt));
  const [payment, setPayment] = useState(() => record?.payment || loadLastPayment());
  const [bankCards, setBankCards] = useState<string[]>(() => loadBankCards());
  const [newCard, setNewCard] = useState('');
  const [remark, setRemark] = useState(record?.remark ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const personRef = useRef<HTMLInputElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);

  const bankSelected = isBankPayment(payment);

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
    setPayment(trimmed);
    setNewCard('');
  }

  async function handleSubmit() {
    if (busy) return;
    const trimmedPerson = person.trim();
    if (!trimmedPerson) {
      setError('请填写往来对象（如朋友昵称或姓名）');
      personRef.current?.focus();
      return;
    }
    const amountCents = parseAmount(amountText);
    if (!amountCents || amountCents <= 0) {
      setError('请输入大于 0 的金额，最多两位小数');
      amountRef.current?.focus();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const payload = {
        person: trimmedPerson,
        direction,
        amountCents,
        occurredAt: fromDateTimeLocalValue(occurredAtLocal),
        payment: payment.trim() || '微信支付',
        remark: remark.trim(),
      };
      if (record) {
        await updateDebtRecord(record.id, payload);
        onToast('借还记录已更新');
      } else {
        await createDebtRecord(payload);
        onToast(`已记录「${trimmedPerson}」${DEBT_DIRECTION_META[direction].short} ${formatMoney(amountCents)}`);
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
    if (busy || !record) return;
    setBusy(true);
    setError('');
    try {
      await deleteDebtRecord(record.id);
      onChanged();
      onClose();
      onToast('已删除该笔借还记录');
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败，请检查网络后重试');
    } finally {
      setBusy(false);
    }
  }

  return <Sheet title={record ? '编辑借还记录' : '记一笔借还 / AA'} busy={busy} onClose={onClose}>
    <p className="rounded-xl border border-line bg-[var(--card-soft)] px-3 py-2 text-xs leading-relaxed text-muted">
      独立借还账本核算，支持分次还款、自动算清每人欠款余额，不会冲乱你的消费分类或收入统计。
    </p>

    <form className="space-y-3.5 text-sm" onSubmit={e => { e.preventDefault(); void handleSubmit(); }}>
      <fieldset disabled={busy} className="space-y-3.5">
        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-muted">往来方向</span>
          <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="往来方向">
            {(['lend', 'repay', 'borrow', 'return'] as DebtDirection[]).map(dir => {
              const active = direction === dir;
              return <button key={dir} type="button" aria-pressed={active}
                onClick={() => setDirection(dir)}
                className={'rounded-xl border px-3 py-2 text-left text-xs font-medium transition-colors ' +
                  (active
                    ? 'border-accent bg-accent text-white'
                    : 'border-line bg-[var(--card-soft)] text-ink hover:border-[var(--border-strong)]')}>
                {DEBT_DIRECTION_META[dir].label}
              </button>;
            })}
          </div>
          <p className="text-[11px] text-muted">{DEBT_DIRECTION_META[direction].hint}</p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="debt-person" className="block text-xs font-medium text-muted">往来对象</label>
          <input ref={personRef} id="debt-person" className={field} autoComplete="off" required
            placeholder="例如：朋友小明、同事小王…" value={person} onChange={e => setPerson(e.target.value)} />
          {knownPeople.length > 0 && <div className="flex flex-wrap gap-1.5 pt-0.5">
            {knownPeople.slice(0, 8).map(name => <button key={name} type="button"
              onClick={() => setPerson(name)}
              className={'rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ' +
                (person.trim() === name
                  ? 'border-accent bg-[var(--accent-soft)] text-accent'
                  : 'border-line bg-[var(--card-soft)] text-muted hover:text-ink')}>
              {name}
            </button>)}
          </div>}
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="debt-amount" className="block text-xs font-medium text-muted">金额（元）</label>
            {!record && suggestedAmountCents > 0 && <button type="button"
              className="text-xs font-medium text-accent hover:underline"
              onClick={() => setAmountText(centsToYuan(suggestedAmountCents))}>
              填入当前余额 {formatMoney(suggestedAmountCents)}
            </button>}
          </div>
          <input ref={amountRef} id="debt-amount" className={field + ' num-display text-xl font-semibold'}
            inputMode="decimal" autoComplete="off" spellCheck={false} required placeholder="0.00…"
            value={amountText} onChange={e => setAmountText(e.target.value)} />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="debt-time" className="block text-xs font-medium text-muted">日期与时间</label>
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
            <input id="debt-time" type="datetime-local" required
              className="num-inline block min-h-[44px] w-full min-w-0 max-w-full appearance-none bg-transparent px-3.5 py-2 text-left text-ink outline-none"
              value={occurredAtLocal} onChange={e => setOccurredAtLocal(e.target.value)} />
          </div>
        </div>

        <div className="space-y-2">
          <span className="block text-xs font-medium text-muted">
            账户{bankSelected && payment !== '银行卡' ? `（当前：${payment}）` : ''}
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
              <label htmlFor="debt-new-card" className="sr-only">添加新银行卡</label>
              <input id="debt-new-card" type="text" autoComplete="off" spellCheck={false}
                value={newCard} onChange={e => setNewCard(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddCard(); } }}
                placeholder="新增卡片…"
                className="min-w-0 flex-1 rounded-xl border border-line bg-card px-3 py-1.5 text-xs text-ink placeholder:text-muted" />
              <button type="button" disabled={!newCard.trim()} onClick={handleAddCard}
                className="btn-primary shrink-0 !rounded-xl !px-3 !py-1.5 text-xs">
                添加
              </button>
            </div>
          </div>}
        </div>

        <div className="space-y-1.5">
          <label htmlFor="debt-remark" className="block text-xs font-medium text-muted">备注（选填）</label>
          <input id="debt-remark" className={field} autoComplete="off"
            value={remark} onChange={e => setRemark(e.target.value)}
            placeholder="例如：周五聚餐AA、第一笔还款…" />
        </div>

        {error && <p className="text-xs font-medium text-[var(--danger)]" role="alert">{error}</p>}

        <button type="submit" className={primary}>
          {busy ? '保存中…' : record ? '保存修改' : '确认记录'}
        </button>
      </fieldset>
    </form>

    {record && (confirmDelete ? <div className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs">
      <span className="font-medium text-[var(--danger)]">删除后往来余额将自动重算，确认删除？</span>
      <div className="flex shrink-0 items-center gap-2">
        <button type="button" disabled={busy} className="rounded-lg bg-card px-2.5 py-1.5 font-medium text-ink"
          onClick={() => setConfirmDelete(false)}>取消</button>
        <button type="button" disabled={busy} className="rounded-lg bg-[var(--danger)] px-2.5 py-1.5 font-semibold text-white"
          onClick={() => void handleDelete()}>{busy ? '删除中…' : '确认删除'}</button>
      </div>
    </div> : <button type="button" disabled={busy}
      className="w-full rounded-xl py-2.5 text-sm font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger-soft)]"
      onClick={() => setConfirmDelete(true)}>删除这笔借还记录</button>)}
  </Sheet>;
}

export default DebtRecordSheet;
