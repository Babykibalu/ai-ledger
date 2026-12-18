/**
 * 紧凑环形预算表盘（Apple Card / 现代财富仪器风格）。
 */
export function BudgetRing({
  ratio,
  over = false,
  size = 76,
  label = '已用',
}: {
  /** 0..1+ */
  ratio: number;
  over?: boolean;
  size?: number;
  label?: string;
}) {
  const pct = Math.max(0, Math.min(100, ratio * 100));
  const stroke = over ? 'var(--danger)' : 'var(--statement-ring-fill)';
  const displayPct = ratio * 100 >= 100 ? `${Math.round(ratio * 100)}%` : `${(ratio * 100).toFixed(1)}%`;

  return <div className="relative shrink-0" style={{ width: size, height: size }}
    role="progressbar" aria-label="预算使用比例"
    aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
    <svg viewBox="0 0 80 80" className="size-full -rotate-90" aria-hidden="true">
      <circle cx="40" cy="40" r="32" fill="none" stroke="var(--statement-ring-track)" strokeWidth="7" />
      <circle cx="40" cy="40" r="32" fill="none" pathLength="100"
        stroke={stroke} strokeWidth="7" strokeLinecap="round"
        strokeDasharray={`${Math.max(pct > 0 ? 3 : 0, pct)} 100`}
        className="transition-[stroke-dasharray] duration-300" />
    </svg>
    <div className="pointer-events-none absolute inset-0 grid place-content-center text-center leading-tight">
      <strong className={'num-inline text-xs font-semibold ' + (over ? 'text-[var(--danger)]' : '')}>
        {displayPct}
      </strong>
      <span className="text-[10px]" style={{ color: 'var(--statement-sub)' }}>{over ? '超支' : label}</span>
    </div>
  </div>;
}

export default BudgetRing;
