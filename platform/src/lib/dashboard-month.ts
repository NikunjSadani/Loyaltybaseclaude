'use client';

/**
 * useDashboardMonth — the ONE month selection shared by the admin Overview and the KYC / Program Health /
 * Operations / Finance dashboards (owner decision 2026-12-02). The equivalent of `useDashboardProgram`
 * (src/lib/dashboard-program.ts) for the month:
 *
 *  - Values: `YYYY-MM` (an IST calendar month — never a future one) or `all` (All time).
 *  - DEFAULT = the current IST month (nothing in the URL, nothing stored).
 *  - `?month=` in the URL WINS (shareable links). Changing the month rewrites that param in place
 *    (history.replaceState), so a reload / copied link keeps the month.
 *  - The choice PERSISTS across the dashboards for the browser session (sessionStorage, every access in try/catch),
 *    keyed by the TENANT clientId + user id (the same GET /api/auth/me lookup the program filter uses, hard-capped at
 *    2 s, never blocking a page). Picking Nov 2026 on one page means the others open on Nov 2026.
 *  - A month restored from storage is written into `?month=` so the address bar says what the screen shows.
 *  - A malformed / future month in the URL or storage is NOT applied silently: the page falls back to the current
 *    month and `droppedMonth` holds the rejected value so the picker says so out loud.
 *  - `ready` = the URL has been read; pages wait for it before their first fetch (no wasted default-month request).
 *
 * Every dashboard endpoint takes the same `month=YYYY-MM | all` param (api dashboard-month.ts); `withMonthParam`
 * appends it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveDashboardProgramKey } from './dashboard-program';
import { currentIstMonth, monthLabel, monthOptions } from './visibility-report';

export const ALL_TIME = 'all';
export const MONTH_URL_PARAM = 'month';
/** Prefix only — the real key is per tenant + user (`dashboardMonthStorageKey`). */
export const DASHBOARD_MONTH_STORAGE_KEY = 'gifsy.adminDashboards.month';
/** How many months the picker offers: the current IST month + the 24 before it (25 months, newest first). */
export const DASHBOARD_MONTHS_BACK = 25;

// Years 2000–2999 only (the API rejects anything else — a 2-digit year would be read as 19xx).
const MONTH_RE = /^(2\d{3})-(0[1-9]|1[0-2])$/;

/** sessionStorage key for one tenant + one user, from the program filter's key (`…program:<clientId>:<userId>`). */
export function dashboardMonthStorageKey(programKey: string): string {
  const parts = programKey.split(':');
  return `${DASHBOARD_MONTH_STORAGE_KEY}:${parts.slice(1).join(':')}`;
}

/** A usable selection: `all`, or a `YYYY-MM` month that is not after the current IST month. */
export function isValidDashboardMonth(v: string, now: Date = new Date()): boolean {
  if (v === ALL_TIME) return true;
  return MONTH_RE.test(v) && v <= currentIstMonth(now);
}

/** "Dec 2026" / "All time". */
export function dashboardMonthLabel(v: string): string {
  return v === ALL_TIME ? 'All time' : monthLabel(v);
}

/** Picker options: All time, then the current IST month and the 24 months before it (newest first). */
export function dashboardMonthOptions(now: Date = new Date()): Array<{ value: string; label: string }> {
  return [{ value: ALL_TIME, label: 'All time' }, ...monthOptions(DASHBOARD_MONTHS_BACK, now)];
}

/** Append `month=<value>` (every dashboard endpoint accepts `YYYY-MM | all`). */
export function withMonthParam(base: string, month: string, param = MONTH_URL_PARAM): string {
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}${param}=${encodeURIComponent(month)}`;
}

/**
 * The month an inherently MONTHLY card shows: the picked month, or — under All time — the current IST month
 * (the card says so). Pass the response's `monthFilter.currentMonth` when available (the server's clock).
 */
export function effectiveDashboardMonth(month: string, currentMonth?: string | null): string {
  return month === ALL_TIME ? currentMonth || currentIstMonth() : month;
}

function readUrlMonth(): string | null {
  try {
    const sp = new URLSearchParams(window.location.search);
    if (!sp.has(MONTH_URL_PARAM)) return null;
    return (sp.get(MONTH_URL_PARAM) ?? '').trim().toLowerCase();
  } catch {
    return null;
  }
}

function hasStoredMonths(): boolean {
  try {
    const s = window.sessionStorage;
    for (let i = 0; i < s.length; i++) if ((s.key(i) ?? '').startsWith(`${DASHBOARD_MONTH_STORAGE_KEY}:`)) return true;
  } catch { /* storage unavailable */ }
  return false;
}

function readStoredMonth(key: string | null): string {
  if (!key) return '';
  try {
    return (window.sessionStorage.getItem(key) ?? '').trim();
  } catch {
    return '';
  }
}

function storeMonth(key: string | null, m: string): void {
  if (!key) return; // session unknown → never write under a guessed key
  try {
    window.sessionStorage.setItem(key, m);
  } catch {
    /* storage unavailable — the choice just won't persist */
  }
}

/** Keep `?month=` in step with the selection (only touches the URL when it would actually change). */
function writeUrlMonth(m: string): void {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.get(MONTH_URL_PARAM) === m) return;
    url.searchParams.set(MONTH_URL_PARAM, m);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    /* non-browser / locked-down history — selection still works in memory */
  }
}

export interface DashboardMonthState {
  /** `YYYY-MM` or `all`. */
  month: string;
  /** false until the URL has been read (pages wait for it before fetching). */
  ready: boolean;
  setMonth: (m: string) => void;
  /** A month from a link / storage that could not be used (malformed or in the future); null otherwise. */
  droppedMonth: string | null;
  dismissDropped: () => void;
}

export function useDashboardMonth(): DashboardMonthState {
  const [month, setMonthState] = useState<string>(() => currentIstMonth());
  const [ready, setReady] = useState(false);
  const [droppedMonth, setDroppedMonth] = useState<string | null>(null);
  const keyPromiseRef = useRef<Promise<string | null> | null>(null);
  const monthRef = useRef<string>(month);
  const touchedRef = useRef(false);
  const aliveRef = useRef(true);

  const lookupKey = useCallback((): Promise<string | null> => {
    if (!keyPromiseRef.current) {
      keyPromiseRef.current = resolveDashboardProgramKey().then((k) => (k ? dashboardMonthStorageKey(k) : null));
    }
    return keyPromiseRef.current;
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    const raw = readUrlMonth();
    let fromUrl: string | null = null;
    if (raw !== null && raw !== '') {
      if (isValidDashboardMonth(raw)) fromUrl = raw;
      else setDroppedMonth(raw);
    }
    const current = currentIstMonth();
    const initial = fromUrl ?? current;
    monthRef.current = initial;
    setMonthState(initial);
    if (fromUrl === null && raw) writeUrlMonth(current); // never leave a rejected value in the address bar
    setReady(true);
    // Look the session up only when it can matter: a link to persist, or something stored to restore.
    if (fromUrl === null && !hasStoredMonths()) return () => { aliveRef.current = false; };
    void lookupKey().then((key) => {
      if (!aliveRef.current) return;
      if (fromUrl !== null || touchedRef.current) {
        storeMonth(key, monthRef.current);
        return;
      }
      const restored = readStoredMonth(key);
      if (!restored) return;
      if (!isValidDashboardMonth(restored)) {
        setDroppedMonth(restored);
        return;
      }
      if (restored === monthRef.current) {
        writeUrlMonth(restored);
        return;
      }
      monthRef.current = restored;
      setMonthState(restored); // the page refetches with it
      writeUrlMonth(restored);
    });
    return () => { aliveRef.current = false; };
  }, [lookupKey]);

  const setMonth = useCallback((m: string) => {
    const next = (m ?? '').trim().toLowerCase();
    if (!isValidDashboardMonth(next)) return; // the picker only offers valid values
    touchedRef.current = true;
    monthRef.current = next;
    setDroppedMonth(null);
    setMonthState(next);
    writeUrlMonth(next);
    void lookupKey().then((key) => storeMonth(key, monthRef.current));
  }, [lookupKey]);

  const dismissDropped = useCallback(() => setDroppedMonth(null), []);

  return { month, ready, setMonth, droppedMonth, dismissDropped };
}
