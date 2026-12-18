import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, SendHorizontal, Sparkles, Trash2 } from 'lucide-react';
import type { AssistantChatRequest, AssistantChatResponse } from '@shared/types';
import { chatAssistant } from '../api/client';
import { addMonths } from '../utils/format';

export interface AssistantPageProps {
  month: string;
  onMonthChange: (month: string) => void;
  onToast: (message: string) => void;
}

const starterPrompts = [
  { title: '月度体检', text: '本月总支出和预算进度如何？' },
  { title: '餐饮盘点', text: '餐饮咖啡花了多少？' },
  { title: '大额溯源', text: '最大一笔消费花哪儿了？' },
  { title: '订阅检查', text: '有哪些即将扣款的订阅？' },
];

const providerNames: Record<string, string> = {
  gemini: 'Gemini',
  openai: 'OpenAI',
  fallback: '本地规则',
  auto: '自动',
};

function formatMonthLabel(month: string): string {
  const [y, m] = month.split('-');
  return `${y} 年 ${Number(m)} 月`;
}

export function AssistantPage(props: AssistantPageProps) {
  return <Conversation key={props.month} {...props} />;
}

function Conversation({ month, onMonthChange, onToast }: AssistantPageProps) {
  const [history, setHistory] = useState<NonNullable<AssistantChatRequest['history']>>([]);
  const [last, setLast] = useState<AssistantChatResponse>();
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState('');
  const log = useRef<HTMLDivElement>(null);
  const generation = useRef(0);

  useEffect(() => () => { generation.current++; }, []);
  useEffect(() => {
    const node = log.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [history, pending]);

  async function send(text: string, fromInput = false) {
    const message = text.trim();
    if (!message || pending) return;
    const token = ++generation.current;
    setPending(message);
    if (fromInput) setDraft('');
    try {
      const response = await chatAssistant({ message, month, history });
      if (token !== generation.current) return;
      setLast(response);
      setHistory([...history, { role: 'user', content: message },
        { role: 'assistant', content: response.reply }]);
    } catch (error) {
      if (token !== generation.current) return;
      if (fromInput) setDraft(message);
      onToast(error instanceof Error ? error.message : '发送失败，请检查网络后重试');
    } finally {
      if (token === generation.current) setPending('');
    }
  }

  const messages = pending ? [...history, { role: 'user', content: pending }] : history;
  const providerLabel = last?.provider ? (providerNames[last.provider] ?? last.provider) : '就绪';

  return <div className="space-y-4 text-sm">
    <header className="flex items-center justify-between gap-2">
      <div>
        <h1 className="text-xl font-semibold tracking-tight"><span translate="no">AI</span> 财务管家</h1>
        <p className="text-xs text-muted">
          引擎 <span translate="no">{providerLabel}</span>，今日剩余 {last?.aiRemaining ?? '—'} 次
        </p>
      </div>
      <div className="flex items-center gap-1.5">
        <button type="button" className="btn-icon" aria-label="上个月"
          disabled={month === '0000-01'} onClick={() => onMonthChange(addMonths(month, -1))}>
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span className="min-w-[88px] text-center text-xs font-semibold">{formatMonthLabel(month)}</span>
        <button type="button" className="btn-icon" aria-label="下个月"
          disabled={month === '9999-12'} onClick={() => onMonthChange(addMonths(month, 1))}>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
    </header>

    <section className="statement-card space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="grid size-7 place-items-center rounded-full bg-[var(--accent-soft)] text-accent" aria-hidden="true">
            <Sparkles size={14} />
          </span>
          <h2 className="text-sm font-semibold">{formatMonthLabel(month)} 账单分析</h2>
        </div>
        <button type="button" disabled={!messages.length}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-muted transition-colors hover:bg-[var(--card-soft)] hover:text-ink"
          onClick={() => {
            generation.current++;
            setHistory([]);
            setPending('');
          }}>
          <Trash2 size={13} aria-hidden="true" />
          <span>清空</span>
        </button>
      </div>

      <div ref={log} role="log" aria-live="polite" aria-label="财务对话记录"
        className="max-h-[46dvh] space-y-3 overflow-y-auto pr-1">
        {!messages.length ? <div className="grid grid-cols-2 gap-2.5 pt-1" role="group" aria-label="快捷提问">
          {starterPrompts.map(item => <button key={item.title} type="button" disabled={!!pending}
            onClick={() => void send(item.text)}
            className="inset-surface space-y-1 border border-line p-3 text-left transition-colors hover:border-accent">
            <strong className="block text-xs font-semibold text-accent">{item.title}</strong>
            <span className="block text-xs leading-relaxed text-ink">{item.text}</span>
          </button>)}
        </div> : <>
          {messages.map(({ role, content }, i) => <div key={i}
            className={'w-fit max-w-[88%] whitespace-pre-wrap rounded-2xl px-4 py-3 leading-relaxed [overflow-wrap:anywhere] ' +
              (role === 'user'
                ? 'ml-auto rounded-br-sm bg-accent text-white'
                : 'rounded-bl-sm bg-[var(--card-soft)] text-ink')}>
            {content}
          </div>)}
          {pending && <p className="text-xs text-muted" role="status">正在结合本月账单分析…</p>}
        </>}
      </div>
    </section>

    {messages.length > 0 && <div className="flex flex-wrap gap-1.5" role="group" aria-label="继续提问">
      {starterPrompts.map(item => <button key={item.title} type="button" disabled={!!pending}
        onClick={() => void send(item.text)}
        className="rounded-full border border-line bg-card px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:border-accent hover:text-accent">
        {item.text}
      </button>)}
    </div>}

    <form className="card sticky bottom-[calc(var(--nav-height)+4px)] flex items-center gap-2 !rounded-full !p-2"
      onSubmit={event => { event.preventDefault(); void send(draft, true); }}>
      <label htmlFor="assistant-prompt" className="sr-only">输入账单问题</label>
      <input id="assistant-prompt" name="prompt" autoComplete="off"
        className="min-w-0 flex-1 rounded-full bg-transparent px-3.5 py-2 text-sm text-ink placeholder:text-muted focus:outline-none"
        placeholder="问问这月的收支、预算或某类消费…" value={draft} disabled={!!pending}
        onChange={e => setDraft(e.target.value)} />
      <button type="submit" aria-label="发送问题"
        className="btn-primary inline-flex shrink-0 items-center gap-1.5 !rounded-full !px-4 !py-2 text-sm"
        disabled={!!pending || !draft.trim()}>
        <SendHorizontal size={15} aria-hidden="true" />
        <span>发送</span>
      </button>
    </form>
  </div>;
}

export default AssistantPage;
