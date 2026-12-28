import { useCallback, useId, useRef, useState, type KeyboardEvent, type PointerEvent, type TouchEvent } from 'react';
import { ChevronRight } from 'lucide-react';
import { formatMoney as money } from '../utils/format';

export interface TrendPoint {
  key: string;
  /** X 轴短标签 */
  axisLabel: string;
  /** 选中态展示的完整标签 */
  detailLabel: string;
  valueCents: number;
  subText?: string;
}

export interface TrendLineChartProps {
  points: readonly TrendPoint[];
  /** 可选均线（分） */
  avgCents?: number;
  avgLabel?: string;
  /** 点击选中点的操作按钮文案（例如「查看当月」） */
  actionLabel?: string;
  onAction?: (point: TrendPoint) => void;
  ariaLabel: string;
}

function compactYuan(cents: number): string {
  const yuan = cents / 100;
  if (yuan >= 10000) return '¥' + (yuan / 10000).toFixed(1) + 'w';
  if (yuan >= 1000) return '¥' + (yuan / 1000).toFixed(1) + 'k';
  return '¥' + (Number.isInteger(yuan) ? String(yuan) : yuan.toFixed(0));
}

/** Fritsch-Carlson 单调三次贝塞尔路径：平滑且不越过极值、不跌破 0 轴 */
function buildSmoothPath(coords: ReadonlyArray<{ x: number; y: number }>): string {
  if (!coords.length) return '';
  if (coords.length === 1) return `M ${coords[0]!.x.toFixed(1)} ${coords[0]!.y.toFixed(1)}`;
  const n = coords.length;
  const dx: number[] = [];
  const dy: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(coords[i + 1]!.x - coords[i]!.x);
    dy.push(coords[i + 1]!.y - coords[i]!.y);
    slope.push(dx[i]! === 0 ? 0 : dy[i]! / dx[i]!);
  }
  const tangents = new Array<number>(n).fill(0);
  tangents[0] = slope[0]!;
  tangents[n - 1] = slope[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    tangents[i] = slope[i - 1]! * slope[i]! <= 0 ? 0 : (slope[i - 1]! + slope[i]!) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = tangents[i]! / slope[i]!;
      const b = tangents[i + 1]! / slope[i]!;
      const sumSq = a * a + b * b;
      if (sumSq > 9) {
        const t = 3 / Math.sqrt(sumSq);
        tangents[i] = t * a * slope[i]!;
        tangents[i + 1] = t * b * slope[i]!;
      }
    }
  }

  let d = `M ${coords[0]!.x.toFixed(1)} ${coords[0]!.y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = coords[i]!;
    const p1 = coords[i + 1]!;
    const h = dx[i]! / 3;
    const cp1x = p0.x + h;
    const cp1y = p0.y + tangents[i]! * h;
    const cp2x = p1.x - h;
    const cp2y = p1.y - tangents[i + 1]! * h;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

export function TrendLineChart({
  points,
  avgCents,
  avgLabel = '均值',
  actionLabel,
  onAction,
  ariaLabel,
}: TrendLineChartProps) {
  const gradId = useId();
  const defaultIdx = (() => {
    let lastNonZero = -1;
    for (let i = points.length - 1; i >= 0; i--) {
      if (points[i]!.valueCents > 0) { lastNonZero = i; break; }
    }
    return lastNonZero >= 0 ? lastNonZero : Math.max(0, points.length - 1);
  })();
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);
  const touchOrigin = useRef<{ x: number; y: number; locked: boolean } | null>(null);
  const lastIdxRef = useRef<number | null>(null);

  const width = 360;
  const height = 168;
  const padL = 44;
  const padR = 14;
  const padT = 18;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const selectByClientX = useCallback((clientX: number, haptic = false) => {
    const svg = svgRef.current;
    if (!svg || !points.length) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((clientX - rect.left) / rect.width) * width;
    const ratio = Math.max(0, Math.min(1, (svgX - padL) / plotW));
    const idx = points.length <= 1 ? 0 : Math.round(ratio * (points.length - 1));
    if (idx !== lastIdxRef.current) {
      lastIdxRef.current = idx;
      setSelectedIdx(idx);
      if (haptic) {
        try { navigator.vibrate?.(5); } catch {}
      }
    }
  }, [points.length, plotW]);

  if (!points.length) return <p className="text-muted">暂无趋势数据</p>;

  const activeIdx = selectedIdx !== null && selectedIdx < points.length ? selectedIdx : defaultIdx;
  const active = points[activeIdx]!;

  function handleTouchStart(e: TouchEvent<SVGSVGElement>) {
    if (e.touches.length !== 1) return;
    const t = e.touches[0]!;
    touchOrigin.current = { x: t.clientX, y: t.clientY, locked: false };
    setScrubbing(true);
    selectByClientX(t.clientX, false);
  }

  function handleTouchMove(e: TouchEvent<SVGSVGElement>) {
    if (e.touches.length !== 1 || !touchOrigin.current) return;
    const t = e.touches[0]!;
    const dx = Math.abs(t.clientX - touchOrigin.current.x);
    const dy = Math.abs(t.clientY - touchOrigin.current.y);
    if (!touchOrigin.current.locked) {
      if (dy > dx && dy > 10) {
        touchOrigin.current = null;
        setScrubbing(false);
        return;
      }
      if (dx >= 6) touchOrigin.current.locked = true;
    }
    if (touchOrigin.current.locked || dx >= dy) {
      selectByClientX(t.clientX, true);
    }
  }

  function handleTouchEnd() {
    touchOrigin.current = null;
    setScrubbing(false);
  }

  function handlePointerMove(e: PointerEvent<SVGSVGElement>) {
    if (e.pointerType === 'touch') return;
    if (e.buttons === 1) {
      setScrubbing(true);
      selectByClientX(e.clientX, false);
    }
  }

  const rawMax = Math.max(100, ...points.map(p => p.valueCents), avgCents ?? 0);
  const maxVal = rawMax * 1.14;
  const xAt = (i: number) => points.length === 1 ? padL + plotW / 2 : padL + (i / (points.length - 1)) * plotW;
  const yAt = (v: number) => padT + plotH - (Math.max(0, v) / maxVal) * plotH;

  const coords = points.map((p, i) => ({ x: xAt(i), y: yAt(p.valueCents) }));
  const linePath = buildSmoothPath(coords);
  const baseY = padT + plotH;
  const areaPath = coords.length > 1
    ? `${linePath} L ${coords[coords.length - 1]!.x.toFixed(1)} ${baseY.toFixed(1)} L ${coords[0]!.x.toFixed(1)} ${baseY.toFixed(1)} Z`
    : '';

  const avgY = avgCents && avgCents > 0 ? yAt(avgCents) : null;
  const activeCoord = coords[activeIdx]!;
  const labelStride = points.length <= 8 ? 1 : points.length <= 12 ? 2 : Math.ceil(points.length / 6);

  function handlePointKey(index: number, e: KeyboardEvent<SVGGElement>) {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setSelectedIdx(Math.min(points.length - 1, index + 1));
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setSelectedIdx(Math.max(0, index - 1));
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setSelectedIdx(index);
      if (onAction) onAction(points[index]!);
    }
  }

  return <div className="space-y-3">
    <div aria-live="polite"
      className={'inset-surface flex items-center justify-between gap-2 border px-3.5 py-2.5 text-xs transition-colors ' +
        (scrubbing ? 'border-accent/45 bg-[var(--accent-soft)]' : 'border-transparent')}>
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-medium text-muted">{active.detailLabel}</span>
        <b className="num-inline truncate text-sm font-semibold text-ink">{money(active.valueCents)}</b>
        {active.subText && <span className="truncate text-muted">{active.subText}</span>}
      </div>
      {actionLabel && onAction ? <button type="button"
        className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-line bg-card px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:border-accent"
        onClick={() => onAction(active)}>
        <span>{actionLabel}</span>
        <ChevronRight size={13} aria-hidden="true" />
      </button> : <span className="shrink-0 text-[10px] text-muted">{scrubbing ? '滑动查数中' : '按住滑动查数'}</span>}
    </div>

    <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`}
      className="h-auto w-full touch-pan-y select-none overflow-visible"
      role="img" aria-label={ariaLabel}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
      onPointerMove={handlePointerMove}
      onPointerUp={() => setScrubbing(false)}
      onPointerLeave={() => setScrubbing(false)}>
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.24" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
        </linearGradient>
      </defs>

      {[0, 0.5, 1].map(ratio => {
        const val = Math.round(rawMax * ratio);
        const y = yAt(val);
        return <g key={ratio}>
          <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="var(--border)"
            strokeDasharray={ratio === 0 ? undefined : '3 3'} strokeWidth="1" />
          <text x={padL - 7} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--muted)">
            {compactYuan(val)}
          </text>
        </g>;
      })}

      {areaPath && <path d={areaPath} fill={`url(#${gradId})`} />}

      {avgY !== null && <g>
        <line x1={padL} y1={avgY} x2={width - padR} y2={avgY} stroke="var(--accent)"
          strokeOpacity="0.55" strokeDasharray="4 4" strokeWidth="1.2" />
        <text x={width - padR} y={Math.max(padT + 9, avgY - 4)} textAnchor="end"
          fontSize="10" fill="var(--accent)" fontWeight="600">
          {avgLabel} {money(avgCents!)}
        </text>
      </g>}

      {coords.length > 1 && <path d={linePath} fill="none" stroke="var(--accent)"
        strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />}

      <line x1={activeCoord.x} y1={padT} x2={activeCoord.x} y2={baseY}
        stroke="var(--accent)" strokeOpacity={scrubbing ? '0.62' : '0.32'}
        strokeDasharray={scrubbing ? undefined : '2 3'} strokeWidth={scrubbing ? '1.5' : '1.2'} />

      {coords.map((pt, i) => {
        const item = points[i]!;
        const isSelected = i === activeIdx;
        const hasValue = item.valueCents > 0;
        const showDot = isSelected || hasValue || points.length <= 12;
        const stepW = points.length > 1 ? plotW / (points.length - 1) : plotW;
        return <g key={item.key} className="cursor-pointer outline-none"
          tabIndex={0} role="button"
          aria-label={`${item.detailLabel} ${money(item.valueCents)}`}
          onClick={() => setSelectedIdx(i)}
          onMouseEnter={() => setSelectedIdx(i)}
          onFocus={() => setSelectedIdx(i)}
          onKeyDown={e => handlePointKey(i, e)}>
          <rect x={pt.x - stepW / 2} y={padT} width={stepW} height={plotH + padB} fill="transparent" />
          {isSelected && <circle cx={pt.x} cy={pt.y} r={scrubbing ? 9 : 7} fill="var(--accent)" fillOpacity={scrubbing ? '0.24' : '0.16'} />}
          {showDot && <circle cx={pt.x} cy={pt.y} r={isSelected ? 4.5 : hasValue ? 2.6 : 1.8}
            fill={isSelected || hasValue ? 'var(--accent)' : 'var(--card)'}
            stroke="var(--accent)" strokeWidth={isSelected ? 2 : 1.4} />}
          {(i % labelStride === 0 || i === points.length - 1) && <text
            x={pt.x} y={height - 6} textAnchor="middle" fontSize="10"
            fill={isSelected ? 'var(--accent)' : 'var(--muted)'}
            fontWeight={isSelected ? '700' : '400'}>
            {item.axisLabel}
          </text>}
        </g>;
      })}
    </svg>
  </div>;
}

export interface TrendBarChartProps {
  points: readonly TrendPoint[];
  actionLabel?: string;
  onAction?: (point: TrendPoint) => void;
  ariaLabel: string;
}

/** 支持移动端手指滑动跟指查数（Touch Scrubbing）的柱状图组件 */
export function TrendBarChart({
  points,
  actionLabel,
  onAction,
  ariaLabel,
}: TrendBarChartProps) {
  const defaultIdx = (() => {
    let best = 0;
    for (let i = 0; i < points.length; i++) {
      if (points[i]!.valueCents >= points[best]!.valueCents) best = i;
    }
    return best;
  })();
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);
  const touchOrigin = useRef<{ x: number; y: number; locked: boolean } | null>(null);
  const lastIdxRef = useRef<number | null>(null);

  const selectByClientX = useCallback((clientX: number, haptic = false) => {
    const track = trackRef.current;
    if (!track || !points.length) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(0.9999, (clientX - rect.left) / rect.width));
    const idx = Math.floor(ratio * points.length);
    if (idx !== lastIdxRef.current) {
      lastIdxRef.current = idx;
      setSelectedIdx(idx);
      if (haptic) {
        try { navigator.vibrate?.(5); } catch {}
      }
    }
  }, [points.length]);

  if (!points.length) return <p className="text-muted">暂无柱状数据</p>;

  const activeIdx = selectedIdx !== null && selectedIdx < points.length ? selectedIdx : defaultIdx;
  const active = points[activeIdx]!;
  const peak = Math.max(1, ...points.map(p => p.valueCents));
  const labelStride = points.length <= 12 ? 1 : Math.ceil(points.length / 6);

  return <div className="space-y-3">
    <div aria-live="polite"
      className={'inset-surface flex items-center justify-between gap-2 border px-3.5 py-2.5 text-xs transition-colors ' +
        (scrubbing ? 'border-accent/45 bg-[var(--accent-soft)]' : 'border-transparent')}>
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-medium text-muted">{active.detailLabel}</span>
        <b className="num-inline truncate text-sm font-semibold text-ink">{money(active.valueCents)}</b>
        {active.subText && <span className="truncate text-muted">{active.subText}</span>}
      </div>
      {actionLabel && onAction ? <button type="button"
        className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-line bg-card px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:border-accent"
        onClick={() => onAction(active)}>
        <span>{actionLabel}</span>
        <ChevronRight size={13} aria-hidden="true" />
      </button> : <span className="shrink-0 text-[10px] text-muted">{scrubbing ? '滑动查数中' : '按住滑动查数'}</span>}
    </div>

    <div ref={trackRef} role="img" aria-label={ariaLabel}
      className="flex h-40 touch-pan-y select-none gap-1 pt-2"
      onTouchStart={e => {
        if (e.touches.length !== 1) return;
        const t = e.touches[0]!;
        touchOrigin.current = { x: t.clientX, y: t.clientY, locked: false };
        setScrubbing(true);
        selectByClientX(t.clientX, false);
      }}
      onTouchMove={e => {
        if (e.touches.length !== 1 || !touchOrigin.current) return;
        const t = e.touches[0]!;
        const dx = Math.abs(t.clientX - touchOrigin.current.x);
        const dy = Math.abs(t.clientY - touchOrigin.current.y);
        if (!touchOrigin.current.locked) {
          if (dy > dx && dy > 10) {
            touchOrigin.current = null;
            setScrubbing(false);
            return;
          }
          if (dx >= 6) touchOrigin.current.locked = true;
        }
        if (touchOrigin.current.locked || dx >= dy) {
          selectByClientX(t.clientX, true);
        }
      }}
      onTouchEnd={() => { touchOrigin.current = null; setScrubbing(false); }}
      onTouchCancel={() => { touchOrigin.current = null; setScrubbing(false); }}
      onPointerMove={e => {
        if (e.pointerType !== 'touch' && e.buttons === 1) {
          setScrubbing(true);
          selectByClientX(e.clientX, false);
        }
      }}
      onPointerUp={() => setScrubbing(false)}
      onPointerLeave={() => setScrubbing(false)}>
      {points.map((item, idx) => {
        const isSelected = idx === activeIdx;
        const pct = item.valueCents > 0 ? Math.max(5, (item.valueCents / peak) * 100) : 2;
        return <button key={item.key} type="button"
          onClick={() => setSelectedIdx(idx)}
          onMouseEnter={() => setSelectedIdx(idx)}
          onFocus={() => setSelectedIdx(idx)}
          aria-label={`${item.detailLabel} ${money(item.valueCents)}`}
          className="flex min-w-0 flex-1 flex-col justify-end text-left">
          <div className="flex flex-1 items-end border-b border-line pb-0.5">
            <div className={'w-full rounded-t transition-[height,background-color,opacity] duration-150 ' +
              (item.valueCents > 0
                ? (isSelected ? 'bg-accent opacity-100' : 'bg-accent/55 hover:bg-accent/80')
                : (isSelected ? 'bg-accent/40' : 'bg-line/40'))}
              style={{ height: pct + '%' }} />
          </div>
          <small className={'mt-1 block h-4 truncate text-center text-[10px] ' +
            (isSelected ? 'font-bold text-accent' : 'text-muted')}>
            {idx % labelStride === 0 || idx === points.length - 1 ? item.axisLabel : ''}
          </small>
        </button>;
      })}
    </div>
  </div>;
}

export default TrendLineChart;
