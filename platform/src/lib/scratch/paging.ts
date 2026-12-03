/**
 * Scratch screens — list paging helpers (audit 2026-12-02): a "latest request wins" guard so a slow, older reply can
 * never overwrite a newer list, and an id-deduplicating append for "Show more" (a row that moved between pages is
 * never shown twice).
 */
import { useCallback, useEffect, useRef } from 'react';

/** `existing` + the rows of `incoming` whose key is not already shown (order kept). Pure. */
export function appendUnique<T>(existing: T[], incoming: T[], key: (row: T) => string): T[] {
  const seen = new Set(existing.map(key));
  const out = existing.slice();
  for (const row of incoming) {
    const k = key(row);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(row);
  }
  return out;
}

export interface LatestRequest {
  /** Pass to fetch — the previous request is aborted when a newer one starts. */
  signal: AbortSignal;
  /** false once a newer request has started (drop this reply). */
  isLatest: () => boolean;
}

/**
 * `begin()` starts a request: aborts the one before it and returns its signal + an `isLatest()` check. Every list load
 * and "Show more" goes through the same guard, so only the newest reply is ever applied. Aborts on unmount.
 */
export function useLatestRequest(): () => LatestRequest {
  const seq = useRef(0);
  const ctrl = useRef<AbortController | null>(null);
  useEffect(() => () => ctrl.current?.abort(), []);
  return useCallback(() => {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    const id = ++seq.current;
    return { signal: c.signal, isLatest: () => id === seq.current };
  }, []);
}
