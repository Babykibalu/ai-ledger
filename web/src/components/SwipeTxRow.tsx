import { useEffect, useRef, useState, type ReactNode, type TouchEvent } from 'react';
import { ReceiptText, RotateCcw, Trash2 } from 'lucide-react';

export interface SwipeTxRowProps {
  id: string;
  isOpen: boolean;
  onOpenChange: (id: string | null) => void;
  disabled?: boolean;
  canToggleReimbursable?: boolean;
  isReimbursable?: boolean;
  canRefund?: boolean;
  onToggleReimbursable?: () => void;
  onRefund?: () => void;
  onDelete?: () => void;
  children: ReactNode;
}

const ACTION_BTN_WIDTH = 62;
const ACTION_TRAY_PAD = 12;

export function SwipeTxRow({
  id,
  isOpen,
  onOpenChange,
  disabled = false,
  canToggleReimbursable = false,
  isReimbursable = false,
  canRefund = false,
  onToggleReimbursable,
  onRefund,
  onDelete,
  children,
}: SwipeTxRowProps) {
  const actionCount =
    (canToggleReimbursable && onToggleReimbursable ? 1 : 0) +
    (canRefund && onRefund ? 1 : 0) +
    (onDelete ? 1 : 0);
  const maxReveal = actionCount > 0 ? actionCount * ACTION_BTN_WIDTH + ACTION_TRAY_PAD : 0;

  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const touchRef = useRef<{
    startX: number;
    startY: number;
    baseOffset: number;
    locked: 'h' | 'v' | null;
    startTime: number;
    lastOffset: number;
  } | null>(null);

  useEffect(() => {
    setOffset(isOpen ? -maxReveal : 0);
    if (!isOpen) setConfirmDelete(false);
  }, [isOpen, maxReveal]);

  if (actionCount === 0) return <>{children}</>;

  function handleTouchStart(e: TouchEvent<HTMLDivElement>) {
    if (disabled || e.touches.length !== 1) return;
    const t = e.touches[0]!;
    touchRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      baseOffset: isOpen ? -maxReveal : 0,
      locked: null,
      startTime: Date.now(),
      lastOffset: isOpen ? -maxReveal : 0,
    };
  }

  function handleTouchMove(e: TouchEvent<HTMLDivElement>) {
    const st = touchRef.current;
    if (!st || e.touches.length !== 1) return;
    const t = e.touches[0]!;
    const dx = t.clientX - st.startX;
    const dy = t.clientY - st.startY;

    if (!st.locked) {
      if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) {
        st.locked = 'v';
        return;
      }
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        st.locked = 'h';
        setDragging(true);
      } else {
        return;
      }
    }

    if (st.locked !== 'h') return;
    let next = st.baseOffset + dx;
    if (next > 0) next = next * 0.2;
    if (next < -maxReveal) next = -maxReveal + (next + maxReveal) * 0.25;
    st.lastOffset = next;
    setOffset(next);
  }

  function handleTouchEnd() {
    const st = touchRef.current;
    touchRef.current = null;
    if (!st || st.locked !== 'h') {
      setDragging(false);
      return;
    }
    setDragging(false);
    const elapsed = Math.max(1, Date.now() - st.startTime);
    const delta = st.lastOffset - st.baseOffset;
    const velocity = delta / elapsed;

    const shouldOpen =
      st.lastOffset < -maxReveal * 0.42 || (velocity < -0.45 && st.lastOffset < -24);
    if (shouldOpen) {
      setOffset(-maxReveal);
      onOpenChange(id);
    } else {
      setOffset(0);
      setConfirmDelete(false);
      if (isOpen) onOpenChange(null);
    }
  }

  function handleForegroundClickCapture(e: React.MouseEvent) {
    if (isOpen || Math.abs(offset) > 8) {
      e.preventDefault();
      e.stopPropagation();
      setOffset(0);
      setConfirmDelete(false);
      onOpenChange(null);
    }
  }

  return <div className="swipe-row" data-no-sheet-drag>
    <div className="swipe-row-actions" aria-hidden={!isOpen}>
      {canToggleReimbursable && onToggleReimbursable && (
        <button type="button" disabled={disabled}
          onClick={() => {
            onOpenChange(null);
            onToggleReimbursable();
          }}
          className={'swipe-action-btn ' +
            (isReimbursable
              ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
              : 'bg-amber-500 text-white')}>
          <ReceiptText size={15} aria-hidden="true" />
          <span>{isReimbursable ? '取消报' : '可报销'}</span>
        </button>
      )}
      {canRefund && onRefund && (
        <button type="button" disabled={disabled}
          onClick={() => {
            onOpenChange(null);
            onRefund();
          }}
          className="swipe-action-btn bg-accent text-white">
          <RotateCcw size={15} aria-hidden="true" />
          <span>退款</span>
        </button>
      )}
      {onDelete && (
        <button type="button" disabled={disabled}
          onClick={() => {
            if (!confirmDelete) {
              setConfirmDelete(true);
              return;
            }
            onOpenChange(null);
            setConfirmDelete(false);
            onDelete();
          }}
          className={'swipe-action-btn ' +
            (confirmDelete ? 'bg-[var(--danger)] text-white ring-2 ring-white/60' : 'bg-[var(--danger)] text-white')}>
          <Trash2 size={15} aria-hidden="true" />
          <span>{confirmDelete ? '确认删' : '删除'}</span>
        </button>
      )}
    </div>

    <div
      className="swipe-row-foreground"
      style={{
        transform: `translateX(${offset}px)`,
        transition: dragging ? 'none' : 'transform 0.24s cubic-bezier(0.32, 0.72, 0, 1)',
      }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
      onClickCapture={handleForegroundClickCapture}>
      {children}
    </div>
  </div>;
}

export default SwipeTxRow;
