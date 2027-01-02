/** Wheel setup — loading, saving and drafts. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Failure, Result } from './setup-api';

/**
 * One record on screen (a campaign or an outlet). Every write and reload goes through one lock, so a double click, or two
 * forms saved at once, can never send the same version twice. A write gets the newest copy we hold, and its reply becomes
 * the new copy.
 */
export interface RecordStore<T> {
  data: T;
  busy: boolean;
  /** Null = something is already being saved; nothing was sent. */
  write<R extends T>(fn: (latest: T) => Promise<Result<R>>): Promise<Result<R> | null>;
  reload(): Promise<Result<T> | null>;
}

export function useRecord<T>(initial: T, fetchLatest: (known: T) => Promise<Result<T>>): RecordStore<T> {
  const [data, setData] = useState(initial);
  const [busy, setBusy] = useState(false);
  const latest = useRef(initial);
  const running = useRef(false);

  const write = async <R extends T>(fn: (latest: T) => Promise<Result<R>>): Promise<Result<R> | null> => {
    if (running.current) return null;
    running.current = true;
    setBusy(true);
    try {
      const r = await fn(latest.current);
      if (r.ok) {
        latest.current = r.data;
        setData(r.data);
      }
      return r;
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { data, busy, write, reload: () => write(fetchLatest) };
}

export type Load<T> = { status: 'loading' } | { status: 'error'; failure: Failure } | { status: 'ready'; data: T };

/** Loads when `key` changes or on `retry`. A reply to an earlier key or attempt is dropped. */
export function useFetch<T>(key: string, fetcher: () => Promise<Result<T>>): { load: Load<T>; retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<{ key: string; load: Load<T> } | null>(null);
  const fetcherRef = useRef(fetcher);
  useEffect(() => {
    fetcherRef.current = fetcher;
  });
  const full = `${attempt} ${key}`;
  useEffect(() => {
    let current = true;
    void fetcherRef.current().then((r) => {
      if (current) setAnswer({ key: full, load: r.ok ? { status: 'ready', data: r.data } : { status: 'error', failure: r.failure } });
    });
    return () => {
      current = false;
    };
  }, [full]);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  return { load: answer?.key === full ? answer.load : { status: 'loading' }, retry };
}

/** Keeps the last answer on screen while the same list is read again. `scope` = which list and page it is. */
export function useKept<T>(load: Load<T>, scope: string): { load: Load<T>; refreshing: boolean } {
  const [last, setLast] = useState<{ scope: string; data: T } | null>(null);
  if (load.status === 'ready' && (last?.data !== load.data || last.scope !== scope)) setLast({ scope, data: load.data });
  return load.status === 'loading' && last?.scope === scope ? { load: { status: 'ready', data: last.data }, refreshing: true } : { load, refreshing: false };
}

/** One lock for a button that is not tied to a record. */
export function useBusy(): { busy: boolean; run: <T>(fn: () => Promise<T>) => Promise<T | null> } {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const run = async <T>(fn: () => Promise<T>): Promise<T | null> => {
    if (running.current) return null;
    running.current = true;
    setBusy(true);
    try {
      return await fn();
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { busy, run };
}

/**
 * What is typed, kept apart from what is saved. Only the fields a person touched are held, each with the saved value it was
 * typed over: after a reload the untouched fields show the new saved values, the typed ones stay, and `overtaken` lists the
 * typed fields that someone else has changed in the meantime.
 */
export interface Draft<V extends Record<string, string>> {
  values: V;
  set(name: keyof V & string, value: string): void;
  changed: ReadonlySet<keyof V & string>;
  overtaken: (keyof V & string)[];
  dirty: boolean;
  reset(): void;
  /** `sent` was saved: forget it, but keep anything typed while it was being saved. */
  settle(sent: V): void;
}

export function useDraft<V extends Record<string, string>>(saved: V): Draft<V> {
  const [typed, setTyped] = useState<Record<string, { value: string; over: string }>>({});
  const live = Object.entries(typed).filter(([name, t]) => t.value !== (saved[name] ?? ''));
  return {
    values: { ...saved, ...Object.fromEntries(live.map(([name, t]) => [name, t.value])) },
    set: (name, value) =>
      setTyped((t) => {
        const { [name]: old, ...rest } = t;
        // Typed back to what is saved = not touched, so a later reload shows the newest value here too.
        return value === (saved[name] ?? '') ? rest : { ...rest, [name]: { value, over: old?.over ?? saved[name] ?? '' } };
      }),
    changed: new Set(live.map(([name]) => name)),
    overtaken: live.filter(([name, t]) => t.over !== (saved[name] ?? '')).map(([name]) => name),
    dirty: live.length > 0,
    reset: () => setTyped({}),
    settle: (sent) =>
      setTyped((t) => Object.fromEntries(Object.entries(t).flatMap(([name, x]) => (x.value === sent[name] ? [] : [[name, { value: x.value, over: sent[name] ?? '' }]])))),
  };
}
