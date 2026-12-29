import { useCallback, useEffect, useState } from 'react';
import { api, UnauthorizedError } from './api';
import type { Run, RunEvent } from './types';

type Listener = (event: RunEvent) => void;

/** Loads the run list once, then keeps it live from the server's SSE stream. */
export function useLiveRuns(enabled: boolean) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [unauthorized, setUnauthorized] = useState(false);
  const [listeners] = useState(() => new Set<Listener>());

  const reload = useCallback(async () => {
    try {
      setRuns((await api.runs()).runs);
      setUnauthorized(false);
    } catch (err) {
      if (err instanceof UnauthorizedError) setUnauthorized(true);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void reload();
    const source = new EventSource('/api/stream');
    source.addEventListener('run', (e) => {
      const { run } = JSON.parse((e as MessageEvent<string>).data) as { run: Run };
      setRuns((prev) => {
        const rest = prev.filter((r) => r.id !== run.id);
        return [run, ...rest].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      });
    });
    source.addEventListener('event', (e) => {
      const { event } = JSON.parse((e as MessageEvent<string>).data) as { event: RunEvent };
      for (const listener of listeners) listener(event);
    });
    source.onerror = () => void reload();
    return () => source.close();
  }, [enabled, reload, listeners]);

  const subscribe = useCallback(
    (listener: Listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    [listeners],
  );

  return { runs, unauthorized, reload, subscribe };
}
