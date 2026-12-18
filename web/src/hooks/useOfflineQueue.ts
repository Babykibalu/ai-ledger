import { useCallback, useEffect, useRef, useState } from 'react';
import type { CreateTransactionInput } from '@shared/types';
import { getToken, syncTransactions } from '../api/client';
import { uuid } from '../utils/format';

const KEY = 'ai_ledger_offline_queue';
type Item = CreateTransactionInput & { id: string };

function readQueue(): Item[] {
  const data = JSON.parse(localStorage.getItem(KEY) ?? '[]');
  if (!Array.isArray(data)) throw new Error('离线数据格式异常');
  return data;
}

type SyncSummary = { created: number; duplicate: number; failed: number };

export function useOfflineQueue(authenticated = !!getToken(), onSynced?: (result: SyncSummary) => void) {
  const [queue, setQueue] = useState<Item[]>(() => {
    try { return readQueue(); } catch { return []; }
  });
  const [isOnline, setOnline] = useState(navigator.onLine);
  const [syncing, setSyncing] = useState(false);
  const busy = useRef(false);

  const update = useCallback((change: (items: Item[]) => Item[]) => {
    const next = change(readQueue());
    localStorage.setItem(KEY, JSON.stringify(next));
    setQueue(next);
  }, []);

  function enqueue(input: CreateTransactionInput) {
    const item: Item = { ...input, id: uuid(), source: 'offline_sync',
      occurredAt: input.occurredAt ?? new Date().toISOString() };
    update(items => [...items, item]);
    return item;
  }

  const removeItem = (id: string) => update(items => items.filter(item => item.id !== id));

  const syncNow = useCallback(async () => {
    const summary = { created: 0, duplicate: 0, failed: 0 };
    if (busy.current || !navigator.onLine || !authenticated || !getToken()) return summary;
    busy.current = true;
    setSyncing(true);
    try {
      const pending = readQueue();
      for (let i = 0; i < pending.length; i += 200) {
        const batch = pending.slice(i, i + 200);
        const { results } = await syncTransactions(batch);
        const done = new Set<string>();
        batch.forEach(({ id }, index) => {
          const status = results[index]?.status;
          if (status === 'created' || status === 'duplicate') {
            done.add(id);
            summary[status]++;
          } else summary.failed++;
        });
        update(items => items.filter(item => !done.has(item.id)));
      }
    } finally {
      busy.current = false;
      setSyncing(false);
      if (summary.created || summary.duplicate || summary.failed) onSynced?.(summary);
    }
    return summary;
  }, [authenticated, update, onSynced]);

  useEffect(() => {
    const online = () => {
      setOnline(true);
      void syncNow().catch(() => { /* 保留队列，供手动重试 */ });
    };
    const offline = () => setOnline(false);
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    if (navigator.onLine) online();
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
    };
  }, [syncNow]);

  return { queue, isOnline, syncing, enqueue, syncNow, removeItem };
}
