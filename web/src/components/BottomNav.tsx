import { BookOpen, ChartPie, Plus, Settings, Sparkles } from 'lucide-react';

const leftTabs = [
  ['ledger', '明细', BookOpen],
  ['stats', '统计', ChartPie],
] as const;

const rightTabs = [
  ['assistant', 'AI', Sparkles],
  ['settings', '设置', Settings],
] as const;

export type TabId = 'ledger' | 'stats' | 'assistant' | 'settings';

interface Props {
  active: TabId;
  onChange: (tab: TabId) => void;
  onOpenQuickAdd: () => void;
  reviewCount?: number;
  offlineCount?: number;
}

export function BottomNav({ active, onChange, onOpenQuickAdd, reviewCount = 0, offlineCount = 0 }: Props) {
  function renderTab([id, label, Icon]: readonly [TabId, string, typeof BookOpen]) {
    const isCurrent = active === id;
    const count = id === 'ledger' ? reviewCount : id === 'settings' ? offlineCount : 0;
    return <button key={id} type="button" onClick={() => onChange(id)}
      aria-current={isCurrent ? 'page' : undefined}
      className={'group relative flex flex-col items-center justify-center gap-0.5 rounded-full py-1.5 text-[11px] font-medium transition-colors ' +
        (isCurrent
          ? 'bg-[var(--accent-soft)] font-semibold text-accent'
          : 'text-muted hover:bg-[var(--card-soft)] hover:text-ink')}>
      <span className="relative">
        <Icon size={19} strokeWidth={isCurrent ? 2.3 : 1.8} aria-hidden="true" />
        {count > 0 && <span className="absolute -top-1.5 -right-2.5 min-w-4 rounded-full bg-[var(--danger)] px-1 text-center text-[10px] font-semibold leading-4 text-white ring-2 ring-card">
          <span className="sr-only">{id === 'ledger' ? '待审核' : '待同步'}</span>
          {count > 99 ? '99+' : count}
        </span>}
      </span>
      <span>{label}</span>
    </button>;
  }

  return <nav className="floating-dock-wrap" aria-label="主导航">
    <div className="floating-dock grid grid-cols-5 items-center gap-1">
      {leftTabs.map(renderTab)}
      <div className="flex justify-center">
        <button type="button" aria-label="快速记一笔" onClick={onOpenQuickAdd}
          className="grid size-12 place-items-center rounded-full bg-accent text-white shadow-lg transition-transform hover:scale-105 active:scale-95">
          <Plus size={22} strokeWidth={2.5} aria-hidden="true" />
        </button>
      </div>
      {rightTabs.map(renderTab)}
    </div>
  </nav>;
}
