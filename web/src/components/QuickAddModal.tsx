import { useState } from 'react';
import { resolveCategory } from '@shared/categories';
import type { CreateTransactionInput, CustomCategory, IngestResponse } from '@shared/types';
import { ApiRequestError, createReimbursePayout, createTransaction, ingest } from '../api/client';
import { formatMoney, fromDateTimeLocalValue, toDateTimeLocalValue, uuid } from '../utils/format';
import { EntryForm, field, primary, Sheet } from './EditSheet';

export interface QuickAddModalProps {
  customCategories?: readonly CustomCategory[];
  isOnline?: boolean;
  onEnqueueOffline: (input: CreateTransactionInput) => unknown;
  onClose: () => void;
  onChanged: () => void;
  onToast?: (message: string) => void;
}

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

export function QuickAddModal({ customCategories, isOnline = navigator.onLine, onEnqueueOffline, onClose, onChanged, onToast }: QuickAddModalProps) {
  const [manual, setManual] = useState(!isOnline);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [source, setSource] = useState<keyof typeof sources>('shortcut_ocr');
  const [text, setText] = useState('');
  const [result, setResult] = useState<(IngestResponse & { preview: boolean })>();
  const [version, reset] = useState(0);

  async function submit(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try { await action(); }
    catch (e) { setMessage(e instanceof Error ? e.message : '操作失败，请重试'); }
    finally { setBusy(false); }
  }

  function save(data: CreateTransactionInput) {
    return submit(async () => {
      const occurredAt = data.occurredAt || fromDateTimeLocalValue(toDateTimeLocalValue());
      const isReimbursePayout = data.type === 'income'
        && data.category === 'reimburse'
        && data.subcategory !== 'AA 收款'
        && data.subcategory !== '闲置二手';
      if (isReimbursePayout) {
        if (!isOnline) {
          throw new Error('报销到账需联网写入独立报销池，请恢复网络后再登记');
        }
        const payoutRemark = data.remark?.trim()
          || (data.merchant && data.merchant !== '报销收款' && data.merchant !== '公司报销' ? data.merchant : '')
          || '报销到账';
        await createReimbursePayout({
          amountCents: data.amountCents,
          currency: data.currency,
          receivedAt: occurredAt,
          payment: data.payment,
          remark: payoutRemark,
        });
        onChanged();
        reset(v => v + 1);
        onClose();
        onToast?.('已自动记入独立报销池（不计入月收入）');
        return;
      }

      const input = {
        ...data,
        id: uuid(),
        occurredAt,
        source: 'manual' as const,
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
      reset(v => v + 1);
      onClose();
      onToast?.(offline ? '已暂存到离线队列，联网后自动同步' : '已记入账本');
    });
  }

  function parse(dryRun: boolean) {
    return submit(async () => {
      setResult(undefined);
      const response = await ingest({ source, text: text.trim(), dryRun });
      setResult({ ...response, preview: dryRun });
      if (!dryRun) onChanged();
    });
  }

  return <Sheet title="记一笔" onClose={onClose} busy={busy}>
    <div className="segmented grid-cols-2" role="tablist" aria-label="记账方式">
      {['AI 智能解析', '手动记一笔'].map((label, i) =>
        <button key={label} type="button" role="tab" disabled={busy} aria-selected={manual === !!i}
          className="segmented-item" onClick={() => { setManual(!!i); setMessage(''); }}>
          {label}
        </button>)}
    </div>

    <div hidden={!manual}>
      <EntryForm key={version} customCategories={customCategories} busy={busy} onSave={save} />
    </div>

    {!manual && <fieldset disabled={busy} className="space-y-3.5 text-sm">
      {!isOnline && <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-ink">
        当前处于离线模式，AI 解析需要连接云端；建议先切到「手动记一笔」暂存到本地，恢复网络后自动同步。
      </p>}
      <div className="segmented grid-cols-3" role="group" aria-label="文本来源">
        {(Object.entries(sources) as [keyof typeof sources, string][]).map(([id, label]) =>
          <button key={id} type="button" className="segmented-item !py-1.5 text-xs"
            aria-pressed={source === id} onClick={() => { setSource(id); setResult(undefined); }}>
            <span translate={id === 'shortcut_applepay' ? 'no' : undefined}>{label}</span>
          </button>)}
      </div>

      <div className="space-y-1.5">
        <label htmlFor="ingest-text" className="block text-xs font-medium text-muted">账单文本</label>
        <textarea id="ingest-text" name="ingestText" rows={4} autoComplete="off"
          className={field + ' resize-y'}
          placeholder="粘贴支付截图 OCR 文本、消费通知或口述内容…"
          value={text} onChange={e => { setText(e.target.value); setResult(undefined); }} />
      </div>

      <div className="flex flex-wrap gap-2 text-xs">
        <button type="button" className="btn-secondary !rounded-full !px-3 !py-1.5 text-xs"
          onClick={() => { setSource('shortcut_ocr'); setText('支付成功\n瑞幸咖啡\n¥ 15.90\n微信支付'); setResult(undefined); }}>
          填入截图示例
        </button>
        <button type="button" className="btn-secondary !rounded-full !px-3 !py-1.5 text-xs"
          onClick={() => { setSource('shortcut_voice'); setText('今天早上坐地铁花了4元，中午吃面花了22元'); setResult(undefined); }}>
          填入语音示例
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        <button type="button" disabled={!text.trim()} className="btn-secondary" onClick={() => void parse(true)}>
          预览解析
        </button>
        <button type="button" disabled={!text.trim()} className={primary} onClick={() => void parse(false)}>
          {busy ? '解析中…' : '解析并入账'}
        </button>
      </div>

      {busy && <p role="status" className="text-xs text-muted">正在解析账单文本…</p>}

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
    </fieldset>}

    {message && <p role="status" aria-live="polite" className="text-center text-xs font-medium text-accent">{message}</p>}
  </Sheet>;
}

export default QuickAddModal;
