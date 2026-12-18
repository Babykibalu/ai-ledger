import { useEffect, useRef } from 'react';
import { CircleCheck, Info, TriangleAlert, CircleX } from 'lucide-react';

const styles = {
  success: [CircleCheck, 'text-emerald-300'],
  info: [Info, 'text-sky-300'],
  warning: [TriangleAlert, 'text-amber-300'],
  error: [CircleX, 'text-rose-300'],
} as const;
export type ToastType = keyof typeof styles;

export function Toast({ message, type = 'info', onClose, duration = 3200 }: {
  message: string; type?: ToastType; onClose?: () => void; duration?: number;
}) {
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; }, [onClose]);
  useEffect(() => {
    if (duration <= 0) return;
    const timer = window.setTimeout(() => close.current?.(), duration);
    return () => window.clearTimeout(timer);
  }, [message, type, duration]);
  const [Icon, color] = styles[type];
  return <div className="pointer-events-none fixed inset-x-0 top-[calc(var(--safe-top)+12px)] z-[100] flex justify-center px-4"
    role={type === 'error' ? 'alert' : 'status'} aria-live="polite">
    <div className="animate-banner pointer-events-auto flex max-w-sm items-center gap-3 rounded-2xl border border-white/10 bg-[#111827]/92 px-4 py-3 text-sm font-medium text-white shadow-xl backdrop-blur-xl">
      <Icon size={18} className={'shrink-0 ' + color} aria-hidden="true" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {onClose && <button type="button" aria-label="关闭通知"
        className="rounded-lg px-1.5 py-0.5 text-lg leading-none text-white/70 transition-colors hover:bg-white/10 hover:text-white"
        onClick={onClose}>×</button>}
    </div>
  </div>;
}
