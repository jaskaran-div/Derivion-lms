"use client";

import { useCallback, useRef, useState } from "react";

/**
 * Tracks which async actions are running, so their buttons can show a spinner and ignore repeat clicks.
 *
 *   const { run, isBusy } = useBusy();
 *   const remove = (id: string) => run(`delete:${id}`, async () => { await api.delete(id); });
 *   <LoadingButton loading={isBusy(`delete:${id}`)} onClick={() => remove(id)}>Delete</LoadingButton>
 *
 * A key that is already running is not started again: a double click (even within the same frame,
 * before React re-renders the disabled button) sends one request. `isBusy()` with no key is true while
 * anything is running. Errors propagate to the caller, which keeps its own toast/handling.
 */
export function useBusy() {
  const running = useRef(new Set<string>());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  const run = useCallback(async <T,>(key: string, action: () => Promise<T>): Promise<T | undefined> => {
    if (running.current.has(key)) return undefined;
    running.current.add(key);
    setBusyKeys(new Set(running.current));
    try {
      return await action();
    } finally {
      running.current.delete(key);
      setBusyKeys(new Set(running.current));
    }
  }, []);

  const isBusy = useCallback((key?: string) => (key === undefined ? busyKeys.size > 0 : busyKeys.has(key)), [busyKeys]);

  return { run, isBusy };
}
