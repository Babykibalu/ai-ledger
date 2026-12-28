import { useCallback, useSyncExternalStore } from 'react';

export type IconStyle = 'vector' | 'emoji';

const STORAGE_KEY = 'ai_ledger_icon_style';
const listeners = new Set<() => void>();
let storageBound = false;

function normalizeIconStyle(raw: string | null | undefined): IconStyle {
  return raw === 'emoji' ? 'emoji' : 'vector';
}

function notify() {
  for (const listener of listeners) listener();
}

function bindStorageEvent() {
  if (storageBound || typeof window === 'undefined') return;
  storageBound = true;
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY) notify();
  });
}

export function loadIconStyle(): IconStyle {
  try {
    return normalizeIconStyle(localStorage.getItem(STORAGE_KEY));
  } catch {
    return 'vector';
  }
}

export function saveIconStyle(style: IconStyle): void {
  const next = normalizeIconStyle(style);
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // 忽略无痕模式或配额异常
  }
  notify();
}

function subscribe(listener: () => void): () => void {
  bindStorageEvent();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useIconStyle(): [IconStyle, (next: IconStyle) => void] {
  const style = useSyncExternalStore<IconStyle>(subscribe, loadIconStyle, () => 'vector');
  const setStyle = useCallback((next: IconStyle) => saveIconStyle(next), []);
  return [style, setStyle];
}
