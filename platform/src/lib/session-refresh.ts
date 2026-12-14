/**
 * The ONE session-refresh exchange shared by SessionExpiryGuard (silent refresh on an /api 401) and RequireAuth
 * (one silent refresh before sending a cookie-but-no-stored-user visitor to sign-in).
 *
 *  - POST /auth/session-refresh (route handler) with the `x-session-refresh: 1` CSRF header; reads a REAL status:
 *    200 ok · 401 dead · 503 / network / timeout → "unavailable" · any other status → "error".
 *  - Single-flight per tab (one exchange in flight, every caller shares it) and across tabs: a Web Lock serialises
 *    exchanges, and a tab that waited skips its own exchange when another tab refreshed < CROSS_TAB_FRESH_MS ago
 *    (shared cookie jar) — the `gifsy:session-refreshed-at` stamp.
 *  - Bounded by REFRESH_EXCHANGE_TIMEOUT_MS so a stuck request can't hold the lock forever.
 *
 * Callers decide what an outcome MEANS (the guard shows its banner / redirects; RequireAuth shows its screens) —
 * this module only performs the exchange. Extracted unchanged from SessionExpiryGuard (2026-12-11).
 */

export const SESSION_REFRESH_PATH = '/auth/session-refresh';
/**
 * Per-attempt timeout for the refresh exchange (H4 / H-A b). It must cover the WHOLE path — browser → route
 * handler → API (the Next→API leg gives up at 5 s, and the API never commits later than 4 s after it received
 * the call) — with margin, so the browser never gives up on a rotation that is still able to commit.
 */
export const REFRESH_EXCHANGE_TIMEOUT_MS = 10_000;
/** Another tab's refresh newer than this is reused instead of refreshing again (M4). */
export const CROSS_TAB_FRESH_MS = 5_000;
export const CROSS_TAB_KEY = 'gifsy:session-refreshed-at';
export const SESSION_REFRESH_LOCK_NAME = 'gifsy-session-refresh';

export type RefreshOutcome = 'ok' | 'dead' | 'unavailable' | 'error';

function safeLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** M-3 — AbortSignal.timeout is missing on older Safari: fall back to an AbortController + timer. */
export function timeoutSignal(ms: number): AbortSignal | undefined {
  const AS = typeof AbortSignal !== 'undefined' ? (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }) : undefined;
  if (AS && typeof AS.timeout === 'function') return AS.timeout(ms);
  if (typeof AbortController === 'undefined') return undefined;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

/** One refresh exchange against the route handler (bounded by REFRESH_EXCHANGE_TIMEOUT_MS). */
async function exchangeOnce(fetchImpl: typeof fetch): Promise<RefreshOutcome> {
  // M4 — another tab refreshed moments ago: the cookie jar is shared, nothing to do.
  let stamp = 0;
  try {
    stamp = Number(safeLocalStorage()?.getItem(CROSS_TAB_KEY) ?? 0);
  } catch {
    stamp = 0;
  }
  if (stamp && Date.now() - stamp < CROSS_TAB_FRESH_MS) return 'ok';
  try {
    const res = await fetchImpl(SESSION_REFRESH_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-session-refresh': '1' },
      signal: timeoutSignal(REFRESH_EXCHANGE_TIMEOUT_MS),
    });
    if (res.status === 200) {
      try {
        safeLocalStorage()?.setItem(CROSS_TAB_KEY, String(Date.now()));
      } catch {
        /* storage full / blocked — the lock still serialises */
      }
      return 'ok';
    }
    if (res.status === 401) return 'dead';
    return res.status === 503 ? 'unavailable' : 'error';
  } catch {
    return 'unavailable'; // network failure / timeout — never proof the session is gone
  }
}

let inflight: Promise<RefreshOutcome> | null = null;

/**
 * Run (or join) the tab's single refresh exchange, serialised across tabs with a Web Lock when available.
 * `fetchImpl` lets SessionExpiryGuard pass its UNPATCHED fetch; the first caller's fetch is used for a shared exchange.
 */
export function refreshSessionShared(fetchImpl: typeof fetch): Promise<RefreshOutcome> {
  if (!inflight) {
    const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
    const run = locks?.request
      ? locks.request(SESSION_REFRESH_LOCK_NAME, () => exchangeOnce(fetchImpl))
      : exchangeOnce(fetchImpl);
    inflight = Promise.resolve(run as Promise<RefreshOutcome>)
      .catch(() => 'unavailable' as const)
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** Test-only: forget an in-flight exchange. */
export function __resetSessionRefreshForTests(): void {
  inflight = null;
}
