import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight, ChevronLeft, ChevronRight, Search, SendHorizontal, Sparkles, Square, Trash2,
} from 'lucide-react';
import type {
  AssistantChatRequest, AssistantChatResponse, AssistantLink,
} from '@shared/types';
import { streamAssistantChat } from '../api/client';
import { addMonths } from '../utils/format';

export interface AssistantPageProps {
  month: string;
  onMonthChange: (month: string) => void;
  onNavigateToLedger?: (link: AssistantLink) => void;
  onToast: (message: string) => void;
}

interface ChatItem {
  role: 'user' | 'assistant';
  content: string;
  links?: AssistantLink[];
}

const starterPrompts = [
  { title: '跨月对比', text: '对比本月和上月支出，哪些分类涨得最多？' },
  { title: '年度溯源', text: '今年在餐饮和咖啡上总共花了多少钱？' },
  { title: '报销与借还', text: '目前待报销余额、借还欠款和即将续费的订阅有哪些？' },
  { title: '大额体检', text: '本月最大几笔消费花哪儿了，预算进度如何？' },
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

function renderInlineMarkdown(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*\n]+?\*\*|`[^`\n]+?`|\*(?!\s)[^*\n]+?(?<!\s)\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={key++} className="font-semibold text-ink">{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={key++} className="rounded bg-card px-1 py-0.5 font-mono text-xs">{token.slice(1, -1)}</code>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

function AssistantMarkdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*•]\s+/, ''));
        i++;
      }
      blocks.push(
        <ul key={key++} className="list-disc space-y-1 pl-4">
          {items.map((item, idx) => <li key={idx}>{renderInlineMarkdown(item)}</li>)}
        </ul>,
      );
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+[.)]\s+/, ''));
        i++;
      }
      blocks.push(
        <ol key={key++} className="list-decimal space-y-1 pl-4">
          {items.map((item, idx) => <li key={idx}>{renderInlineMarkdown(item)}</li>)}
        </ol>,
      );
      continue;
    }
    const heading = line.match(/^\s*#{1,4}\s+(.*)$/);
    if (heading) {
      blocks.push(<p key={key++} className="font-semibold text-ink">{renderInlineMarkdown(heading[1]!)}</p>);
      i++;
      continue;
    }
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^\s*([-*•]|\d+[.)]|#{1,4})\s+/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    blocks.push(
      <p key={key++}>
        {paraLines.map((pLine, idx) => (
          <span key={idx}>
            {idx > 0 && <br />}
            {renderInlineMarkdown(pLine)}
          </span>
        ))}
      </p>,
    );
  }
  return <div className="space-y-1.5">{blocks}</div>;
}

export function AssistantPage({ month, onMonthChange, onNavigateToLedger, onToast }: AssistantPageProps) {
  const [messages, setMessages] = useState<ChatItem[]>([]);
  const [last, setLast] = useState<AssistantChatResponse>();
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [pendingUser, setPendingUser] = useState('');
  const [streamReply, setStreamReply] = useState('');
  const [toolStatus, setToolStatus] = useState('');
  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const generation = useRef(0);

  useEffect(() => () => {
    generation.current++;
    abortRef.current?.abort();
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, pendingUser, streamReply, toolStatus]);

  function stopStreaming() {
    abortRef.current?.abort();
    abortRef.current = null;
  }

  function clearConversation() {
    generation.current++;
    stopStreaming();
    setMessages([]);
    setPendingUser('');
    setStreamReply('');
    setToolStatus('');
    setStreaming(false);
  }

  async function send(text: string, fromInput = false) {
    const message = text.trim();
    if (!message || streaming) return;

    const token = ++generation.current;
    const controller = new AbortController();
    abortRef.current = controller;

    const apiHistory: NonNullable<AssistantChatRequest['history']> = messages.map(m => ({
      role: m.role,
      content: m.content,
    }));

    setStreaming(true);
    setPendingUser(message);
    setStreamReply('');
    setToolStatus('正在理解你的问题…');
    if (fromInput) setDraft('');

    let accumulated = '';

    try {
      const response = await streamAssistantChat(
        { message, month, history: apiHistory },
        {
          onTool: label => {
            if (token !== generation.current) return;
            setToolStatus(label || '正在查询账本…');
          },
          onChunk: chunk => {
            if (token !== generation.current) return;
            setToolStatus('');
            accumulated += chunk;
            setStreamReply(accumulated);
          },
          onDone: res => {
            if (token !== generation.current) return;
            setLast(res);
          },
        },
        controller.signal,
      );

      if (token !== generation.current) return;
      setLast(response);
      const finalReply = response.reply || accumulated || '暂无回复，请稍后重试。';
      setMessages(prev => [
        ...prev,
        { role: 'user', content: message },
        { role: 'assistant', content: finalReply, links: response.links },
      ]);
    } catch (error) {
      if (token !== generation.current) return;
      const aborted = error instanceof Error && error.name === 'AbortError';
      if (aborted) {
        if (accumulated.trim()) {
          setMessages(prev => [
            ...prev,
            { role: 'user', content: message },
            { role: 'assistant', content: accumulated + '\n\n*（已停止生成）*' },
          ]);
        } else if (fromInput) {
          setDraft(message);
        }
      } else {
        if (fromInput) setDraft(message);
        onToast(error instanceof Error ? error.message : '发送失败，请检查网络后重试');
      }
    } finally {
      if (token === generation.current) {
        abortRef.current = null;
        setStreaming(false);
        setPendingUser('');
        setStreamReply('');
        setToolStatus('');
      }
    }
  }

  const providerLabel = last?.provider ? (providerNames[last.provider] ?? last.provider) : '就绪';
  const hasConversation = messages.length > 0 || Boolean(pendingUser);

  return <div className="flex min-h-[calc(100dvh-var(--nav-height)-var(--safe-top)-44px)] flex-col text-sm">
    <header className="flex items-center justify-between gap-2 pb-3">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight"><span translate="no">AI</span> 财务管家</h1>
        <p className="text-xs text-muted">
          引擎 <span translate="no">{providerLabel}</span> · 支持跨月查账 · 剩余 {last?.aiRemaining ?? '—'} 次
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button type="button" className="btn-icon !size-8" aria-label="上个月"
          disabled={month === '0000-01'} onClick={() => onMonthChange(addMonths(month, -1))}>
          <ChevronLeft size={15} aria-hidden="true" />
        </button>
        <span className="min-w-[78px] text-center text-xs font-semibold">{formatMonthLabel(month)}</span>
        <button type="button" className="btn-icon !size-8" aria-label="下个月"
          disabled={month === '9999-12'} onClick={() => onMonthChange(addMonths(month, 1))}>
          <ChevronRight size={15} aria-hidden="true" />
        </button>
        {hasConversation && <button type="button" aria-label="清空对话"
          className="btn-icon !size-8 text-muted hover:text-ink"
          onClick={clearConversation}>
          <Trash2 size={14} aria-hidden="true" />
        </button>}
      </div>
    </header>

    <div role="log" aria-live="polite" aria-label="财务对话记录" className="flex-1 space-y-3.5 pb-6">
      {!hasConversation ? <section className="statement-card space-y-4">
        <div className="flex items-center gap-2.5">
          <span className="grid size-9 shrink-0 place-items-center rounded-2xl bg-[var(--accent-soft)] text-accent" aria-hidden="true">
            <Sparkles size={17} />
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-ink">真查账 · 跨月对比 · 报销与借还洞察</h2>
            <p className="text-xs text-muted">默认聚焦 {formatMonthLabel(month)}，也可直接问全年、某商户或上月对比</p>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2.5" role="group" aria-label="快捷提问">
          {starterPrompts.map(item => <button key={item.title} type="button" disabled={streaming}
            onClick={() => void send(item.text)}
            className="inset-surface space-y-1 border border-line p-3 text-left transition-colors hover:border-accent">
            <strong className="block text-xs font-semibold text-accent">{item.title}</strong>
            <span className="block text-xs leading-relaxed text-ink">{item.text}</span>
          </button>)}
        </div>
      </section> : <>
        {messages.map((item, i) => (
          <div key={i} className={'space-y-2 ' + (item.role === 'user' ? 'flex flex-col items-end' : '')}>
            <div className={'w-fit max-w-[88%] rounded-2xl px-4 py-3 leading-relaxed [overflow-wrap:anywhere] ' +
              (item.role === 'user'
                ? 'whitespace-pre-wrap rounded-br-sm bg-accent text-white shadow-xs'
                : 'card rounded-bl-sm !p-3.5 text-ink')}>
              {item.role === 'assistant' ? <AssistantMarkdown text={item.content} /> : item.content}
            </div>
            {item.role === 'assistant' && item.links && item.links.length > 0 && onNavigateToLedger && (
              <div className="flex flex-wrap gap-1.5 pl-1" role="group" aria-label="查看关联明细">
                {item.links.map((link, lIdx) => (
                  <button key={lIdx} type="button"
                    onClick={() => onNavigateToLedger(link)}
                    className="inline-flex items-center gap-1 rounded-full border border-accent/35 bg-[var(--accent-soft)] px-3 py-1 text-xs font-medium text-accent transition-colors hover:border-accent hover:bg-accent hover:text-white">
                    <span>{link.label}</span>
                    <ArrowUpRight size={12} aria-hidden="true" />
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}

        {pendingUser && <div className="flex flex-col items-end">
          <div className="w-fit max-w-[88%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-accent px-4 py-3 leading-relaxed text-white shadow-xs [overflow-wrap:anywhere]">
            {pendingUser}
          </div>
        </div>}

        {streaming && <div className="space-y-2">
          {toolStatus && <div role="status"
            className="inline-flex items-center gap-2 rounded-full border border-accent/30 bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-medium text-accent">
            <Search size={12} className="animate-pulse" aria-hidden="true" />
            <span>{toolStatus}</span>
          </div>}
          {streamReply && <div className="card w-fit max-w-[88%] rounded-2xl rounded-bl-sm !p-3.5 leading-relaxed text-ink [overflow-wrap:anywhere]">
            <AssistantMarkdown text={streamReply} />
            <span className="ml-1 inline-block h-3.5 w-1.5 animate-pulse rounded-xs bg-accent align-middle" aria-hidden="true" />
          </div>}
        </div>}

        {!streaming && <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pt-1" role="group" aria-label="继续提问">
          {starterPrompts.map(item => <button key={item.title} type="button"
            onClick={() => void send(item.text)}
            className="shrink-0 rounded-full border border-line bg-card px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:border-accent hover:text-accent">
            {item.title}：{item.text.slice(0, 12)}…
          </button>)}
        </div>}
      </>}
      <div ref={bottomRef} />
    </div>

    <form
      className="sticky bottom-[calc(var(--nav-height)+6px)] z-10 mt-auto flex items-center gap-2 rounded-full border border-[var(--border-strong)] p-1.5 shadow-lg"
      style={{
        background: 'var(--nav-bg)',
        WebkitBackdropFilter: 'var(--nav-blur)',
        backdropFilter: 'var(--nav-blur)',
      }}
      onSubmit={event => { event.preventDefault(); void send(draft, true); }}>
      <label htmlFor="assistant-prompt" className="sr-only">输入账单问题</label>
      <input id="assistant-prompt" name="prompt" autoComplete="off"
        className="min-w-0 flex-1 rounded-full bg-transparent px-3.5 py-2 text-sm text-ink placeholder:text-muted focus:outline-none"
        placeholder={`问问 ${formatMonthLabel(month)} 或跨月账单、商户、借还…`}
        value={draft} disabled={streaming}
        onChange={e => setDraft(e.target.value)} />
      {streaming ? <button type="button" aria-label="停止生成" onClick={stopStreaming}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--danger)]/40 bg-[var(--danger-soft)] px-3.5 py-2 text-xs font-semibold text-[var(--danger)]">
        <Square size={12} fill="currentColor" aria-hidden="true" />
        <span>停止</span>
      </button> : <button type="submit" aria-label="发送问题"
        className="btn-primary inline-flex shrink-0 items-center gap-1.5 !rounded-full !px-4 !py-2 text-sm"
        disabled={!draft.trim()}>
        <SendHorizontal size={15} aria-hidden="true" />
        <span>发送</span>
      </button>}
    </form>
  </div>;
}

export default AssistantPage;
