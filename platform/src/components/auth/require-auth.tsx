'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { getStoredUser, getRoleHome, PORTAL_ROLES, storedUserFromAuthMe, type StoredUser } from '@/lib/auth-client';
import { loginUrlWithNext } from '@/lib/return-to';
import { BACKGROUND_HEADER } from '@/lib/client-medium';
import { refreshSessionShared } from '@/lib/session-refresh';
import { probeStorage, storageProblemOf, STORAGE_MESSAGES } from '@/lib/storage-probe';

/**
 * Client-side route guard. Renders its children only when (a) a signed-in user is STORED and
 * (b) — when `allowedRoles` is given — that user's role is admitted by this portal.
 * Otherwise it redirects: no session → /auth/login?next=<where they were going>; wrong role → the user's OWN home
 * (keeping the session, so it's an authz bounce, not a logout). Wrap each portal layout's SHELL with it and pass that
 * portal's roles (gap #41 — a role must not load another portal).
 *
 * Auth is an httpOnly `token` cookie (AF-6) — not JS-readable — so this guard checks the
 * NON-sensitive stored `user` for presence/role. The real enforcement is the edge proxy +
 * backend; a guard that passes here without a valid cookie still gets bounced on the first 401.
 *
 * Once admitted, the guard does not re-check on its own: a later sign-out / sign-in in ANOTHER tab is reported by the
 * shell's <SessionChangeGate> (components/auth/session-changed-notice.tsx), which replaces shell + page with a plain
 * notice. (Without the latch, a re-run of the check — e.g. a nested guard whose roles change — would silently re-check
 * /auth/me and navigate, pre-empting that notice.)
 * A guard that mounts on the client with a stored, admitted user (every nested section layout, every client-side
 * navigation) renders its children on the FIRST render — no one-commit "Loading…" flash. Only the hydration render
 * (which must match the server HTML) goes through the fallback.
 *
 * A browser with a live cookie but NO stored user (a bookmark opened in a new browser / profile, cleared site
 * storage) is resolved without a trip through the sign-in page:
 *   1. GET /api/auth/me — request AND body read inside one 10 s deadline; one resolution in flight per page.
 *   2. A 401 → ONE silent refresh through lib/session-refresh (the SAME single-flight exchange, Web Lock and
 *      cross-tab stamp SessionExpiryGuard uses), then /auth/me once more. Only a definite "no session" (401 again,
 *      or the refresh says 401) sends the user to sign in, with `?next=` (safe return path).
 *   3. A user → STORED exactly as the login page stores it (storedUserFromAuthMe → localStorage `user`), read back to
 *      prove it stuck, then a FULL page load: location.reload() when the destination is this page (a fragment-only
 *      replace would not reload), location.replace() otherwise (a partner → the outlet picker, as after sign-in).
 *   4. Failures get a plain screen (focus moves to its heading): network → "check your connection"; timeout → "taking
 *      too long"; 5xx / unreadable reply / refresh error → "the server is having trouble"; other 4xx → "your sign-in
 *      could not be confirmed"; storage blocked / not kept → a storage screen (no sign-in link: it cannot help).
 *      A once-only reload flag stops a reload loop.
 * `outline` (optional) wraps BOTH the checking status and the error card in the portal's neutral shell outline, so the
 * look does not jump; default: the bare status / card.
 */

export const AUTH_ME_TIMEOUT_MS = 10_000;
/** After this long still checking, the status line adds "Still checking your sign-in…" + a sign-in link. */
export const SLOW_CHECK_MS = 8_000;
const AUTH_ME_URL = '/api/auth/me';
/** The partner outlet picker — where every partner sign-in lands first (login page getRoleDashboard). */
const PARTNER_PICKER_PATH = '/partner/select';
/** Once-only flag: set just before our reload, cleared by the next load that finds a stored user. Still set after a
 *  resolve with no stored user → this browser is not keeping the user → storage screen (never a reload loop). */
export const RELOAD_FLAG_KEY = 'require-auth:reloaded';

type ErrorReason = 'timeout' | 'unavailable' | 'server' | 'unconfirmed' | 'storage' | 'storage-full' | 'bounce';
/** A wrong-role redirect that has not happened after this long gets a "Go to my home" card. */
export const BOUNCE_FALLBACK_MS = 8_000;
type SessionOutcome =
  | { kind: 'user'; user: StoredUser }
  | { kind: 'signed-out' }
  | { kind: 'error'; reason: ErrorReason };
type MeAnswer = SessionOutcome | { kind: 'unauthorized' };

/** Run `work` (request + body read) under ONE deadline: the abort signal cancels the request, and the race settles the
 *  call even when a body stream ignores the abort. */
async function withDeadline<T>(work: (signal?: AbortSignal) => Promise<T>): Promise<T | 'timeout'> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      controller?.abort();
      resolve('timeout');
    }, AUTH_ME_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work(controller?.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function askAuthMe(): Promise<MeAnswer> {
  type MeBody = { data?: { role?: string; user?: Parameters<typeof storedUserFromAuthMe>[0]['user'] } } | null;
  const answer = await withDeadline(async (signal): Promise<MeAnswer> => {
    let res: Response;
    try {
      res = await fetch(AUTH_ME_URL, {
        credentials: 'same-origin',
        headers: { Accept: 'application/json', [BACKGROUND_HEADER]: '1' },
        ...(signal ? { signal } : {}),
      });
    } catch {
      return signal?.aborted ? { kind: 'error', reason: 'timeout' } : { kind: 'error', reason: 'unavailable' };
    }
    if (res.status === 401) return { kind: 'unauthorized' };
    // The API answers an inactive / revoked login with 401 (jwt.strategy). Any OTHER 4xx is a session we cannot
    // confirm; a 5xx is the server having trouble (not the user's connection).
    if (res.status >= 400 && res.status < 500) return { kind: 'error', reason: 'unconfirmed' };
    if (!res.ok) return { kind: 'error', reason: 'server' };
    let body: MeBody;
    try {
      body = (await res.json()) as MeBody;
    } catch {
      return signal?.aborted ? { kind: 'error', reason: 'timeout' } : { kind: 'error', reason: 'server' };
    }
    const data = body?.data;
    const role = data?.role;
    // A 2xx without a role is not a session we can use — same reading as the login page (it shows its form).
    if (!data || !role) return { kind: 'signed-out' };
    return { kind: 'user', user: storedUserFromAuthMe({ ...data, role }) };
  });
  return answer === 'timeout' ? { kind: 'error', reason: 'timeout' } : answer;
}

async function resolveSessionOnce(): Promise<SessionOutcome> {
  const first = await askAuthMe();
  if (first.kind !== 'unauthorized') return first;
  const refreshed = await refreshSessionShared(window.fetch.bind(window));
  if (refreshed === 'dead') return { kind: 'signed-out' };
  // 'unavailable' = network failure / timeout / 503 on the refresh (can't tell which) → the neutral "taking too long";
  // 'error' = any other refresh status (a server fault).
  if (refreshed === 'unavailable') return { kind: 'error', reason: 'timeout' };
  if (refreshed !== 'ok') return { kind: 'error', reason: 'server' };
  const second = await askAuthMe();
  return second.kind === 'unauthorized' ? { kind: 'signed-out' } : second;
}

// One resolution at a time for the whole page: React StrictMode double-runs effects in dev, and nested guards can
// mount together. Cleared once it settles, so a later Retry makes a fresh call.
let inflight: Promise<SessionOutcome> | null = null;
function resolveSession(): Promise<SessionOutcome> {
  if (!inflight) {
    inflight = resolveSessionOnce()
      .catch((): SessionOutcome => ({ kind: 'error', reason: 'server' }))
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** Test-only: forget an in-flight resolution (module state survives between test cases). */
export function __resetRequireAuthForTests(): void {
  inflight = null;
}

/** null when localStorage AND sessionStorage are usable; otherwise what is wrong (blocked / full). */
function storageProblem(): 'storage' | 'storage-full' | null {
  const p = probeStorage();
  if (p) return p === 'full' ? 'storage-full' : 'storage';
  try {
    void window.sessionStorage.length;
    return null;
  } catch {
    return 'storage';
  }
}
function reloadFlagSet(): boolean {
  try {
    return window.sessionStorage.getItem(RELOAD_FLAG_KEY) !== null;
  } catch {
    return false;
  }
}
function setReloadFlag(on: boolean): void {
  try {
    if (on) window.sessionStorage.setItem(RELOAD_FLAG_KEY, '1');
    else window.sessionStorage.removeItem(RELOAD_FLAG_KEY);
  } catch {
    /* blocked — storageUsable() already routed this browser to the storage screen */
  }
}

/** Store the user like the login page; null when it reads back (same id + role), else the storage problem. Never
 *  overwrites a stored user. */
function storeAndVerify(user: StoredUser): 'storage' | 'storage-full' | null {
  const existing = getStoredUser();
  if (existing) return existing.role ? null : 'storage';
  try {
    window.localStorage.setItem('user', JSON.stringify(user));
  } catch (err) {
    return storageProblemOf(err) === 'full' ? 'storage-full' : 'storage';
  }
  const back = getStoredUser();
  return back && back.role === user.role && back.id === user.id ? null : 'storage';
}

function currentPath(): string {
  return `${window.location.pathname}${window.location.search}`;
}

/** Full page load to `target` (path + query). Same page → reload() (keeps the #fragment; a replace to the same URL
 *  plus a fragment is only a fragment navigation and would NOT reload). Another page → replace(). */
function fullLoad(target: string): void {
  if (target === currentPath()) window.location.reload();
  else window.location.replace(target);
}

function roleAdmitted(role: string | undefined, rolesKey: string): boolean {
  if (!rolesKey) return true;
  return !!role && rolesKey.split(',').includes(role);
}

// false during the server render AND the hydration render, true for any render after that (React uses the server
// snapshot while hydrating). Lets a guard that mounts on the client admit a stored user synchronously, while the
// hydration render still matches the server HTML.
const noopSubscribe = () => () => {};
function useIsClientRender(): boolean {
  return useSyncExternalStore(noopSubscribe, () => true, () => false);
}

// ── Status line shown while checking ─────────────────────────────────────────────────────────────

const SlowCheckContext = createContext<{ slow: boolean; statusRef: React.RefObject<HTMLDivElement | null> | null }>({
  slow: false,
  statusRef: null,
});

const BUTTON = 'inline-flex items-center justify-center min-h-11 px-4 text-sm font-medium rounded-lg';

/**
 * "Loading…" status for a RequireAuth fallback; after SLOW_CHECK_MS adds "Still checking your sign-in…" and a
 * "Sign in again" button-link (keeps `?next=`). Text colour is INHERITED so it reads on light and dark shells alike.
 */
export function AuthCheckStatus({ className = '' }: { className?: string }) {
  const { slow, statusRef } = useContext(SlowCheckContext);
  const loginHref = typeof window !== 'undefined' ? loginUrlWithNext(currentPath()) : '/auth/login';
  return (
    <div
      ref={statusRef}
      tabIndex={-1}
      role="status"
      aria-live="polite"
      className={`text-sm outline-none ${className}`}
      data-testid="require-auth-loading"
    >
      <p>Loading…</p>
      {slow && (
        <div className="mt-2" data-testid="require-auth-slow">
          <p>Still checking your sign-in…</p>
          <a href={loginHref} className={`${BUTTON} mt-2 border border-current`}>
            Sign in again
          </a>
        </div>
      )}
    </div>
  );
}

const ERROR_COPY: Record<ErrorReason, string> = {
  unavailable: 'We could not reach the server. Please check your connection and try again.',
  timeout: 'This is taking too long. Check your connection and try again.',
  server: 'The server is having trouble right now. Please try again in a moment.',
  unconfirmed: 'Your sign-in could not be confirmed. Please sign in again.',
  // One storage copy everywhere (lib/storage-probe — also the login page).
  storage: STORAGE_MESSAGES.blocked,
  'storage-full': STORAGE_MESSAGES.full,
  // Not a failure: the redirect home is just slow — offer the button, no failure wording.
  bounce: '',
};

/** Headings that say what the screen IS (default: "We couldn't check your sign-in"). */
const HEADINGS: Partial<Record<ErrorReason, string>> = {
  storage: 'Your browser is blocking sign-in',
  'storage-full': "Your browser's storage is full",
  bounce: 'Taking you to your home page…',
};

export function RequireAuth({
  children,
  allowedRoles,
  outline,
}: {
  children: React.ReactNode;
  allowedRoles?: string[];
  /** Wraps the checking status AND the error card in the portal's neutral outline. Default: no outline. */
  outline?: (content: React.ReactNode) => React.ReactNode;
}) {
  const router = useRouter();
  // The effect reads the router through a ref: it must re-run only when the roles or a Retry change — never because a
  // router object identity changed (that would re-check the session on every render of the loading / error screen).
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router; // declared before the check effect, so it is current when that runs
  }, [router]);

  // Stable dep so an inline array prop doesn't churn the effect.
  const rolesKey = allowedRoles ? allowedRoles.join(',') : '';

  // Client mount with a stored user (nested layouts, client navigation): decide on the FIRST render — admit at once,
  // or render nothing while the wrong-role redirect runs. Latched by useState, so it never flips back.
  const isClient = useIsClientRender();
  const [initial] = useState<'admit' | 'bounce' | 'check'>(() => {
    if (!isClient) return 'check';
    const stored = getStoredUser();
    if (!stored) return 'check';
    return roleAdmitted(stored.role, rolesKey) ? 'admit' : 'bounce';
  });

  const [phase, setPhase] = useState<'checking' | 'ready' | 'bouncing' | 'error'>(
    initial === 'admit' ? 'ready' : initial === 'bounce' ? 'bouncing' : 'checking',
  );
  const [reason, setReason] = useState<ErrorReason>('unavailable');
  const [attempt, setAttempt] = useState(0);
  const [errorSeq, setErrorSeq] = useState(0);
  const [slow, setSlow] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const [bounceHome, setBounceHome] = useState<string | null>(null);
  // Once admitted, stay admitted (see the effect) — a ref, so the effect can read it synchronously.
  const admittedRef = useRef(initial === 'admit');

  useEffect(() => {
    let cancelled = false;
    const fail = (r: ErrorReason) => {
      setReason(r);
      setPhase('error');
      setErrorSeq((n) => n + 1);
    };

    const stored = getStoredUser();
    if (stored) {
      setReloadFlag(false);
      if (!roleAdmitted(stored.role, rolesKey)) {
        const home = getRoleHome(stored.role);
        setBounceHome(home);
        setPhase('bouncing');
        routerRef.current.replace(home);
        return;
      }
      admittedRef.current = true;
      setPhase('ready');
      return;
    }

    // Once admitted, stay admitted: a user removed later (another tab signed out) is reported by the shell's
    // <SessionChangeGate> notice — never pre-empted by a silent re-check + navigation here.
    if (admittedRef.current) return;
    setPhase('checking');
    const blocked = storageProblem();
    if (blocked) {
      fail(blocked);
      return;
    }
    setSlow(false);
    const slowTimer = setTimeout(() => {
      if (!cancelled) setSlow(true);
    }, SLOW_CHECK_MS);

    void resolveSession().then((outcome) => {
      clearTimeout(slowTimer);
      if (cancelled) return;
      setSlow(false);
      if (outcome.kind === 'signed-out') {
        setReloadFlag(false);
        // Keep where the user was going (same-origin relative path only — see lib/return-to).
        routerRef.current.replace(loginUrlWithNext(currentPath()));
        return;
      }
      if (outcome.kind === 'error') {
        fail(outcome.reason);
        return;
      }
      // A live session. We already reloaded once for it and the stored user is gone again → this browser won't keep
      // it. Clear the flag so a deliberate Retry may try one more store + reload.
      if (reloadFlagSet()) {
        setReloadFlag(false);
        fail('storage');
        return;
      }
      const notKept = storeAndVerify(outcome.user);
      if (notKept) {
        fail(notKept);
        return;
      }
      // Full page load with the user stored — every layout mounts fresh (role menus, landing checks, …).
      // Partner logins start at the outlet picker, as after sign-in (return-to never deep-links a partner).
      const isPartner = PORTAL_ROLES.partner.includes(outcome.user.role);
      const target = isPartner && !window.location.pathname.startsWith(PARTNER_PICKER_PATH) ? PARTNER_PICKER_PATH : currentPath();
      setReloadFlag(true);
      fullLoad(target);
      // Stay on the status while the browser navigates.
    });
    return () => {
      cancelled = true;
      clearTimeout(slowTimer);
    };
  }, [rolesKey, attempt]);

  // Move focus to the error heading whenever an error (first one or after Retry) is shown — the heading is what a
  // screen reader announces (no role="alert" on top, which would announce it twice).
  useEffect(() => {
    if (phase === 'error') headingRef.current?.focus();
  }, [phase, errorSeq]);

  // After Retry the button is gone: keep focus meaningful by moving it to the status line.
  useEffect(() => {
    if (phase === 'checking' && attempt > 0) statusRef.current?.focus();
  }, [phase, attempt]);

  // A wrong-role redirect that never lands (router stuck, offline) must not leave a "Loading…" forever.
  useEffect(() => {
    if (phase !== 'bouncing') return;
    const t = setTimeout(() => {
      setReason('bounce');
      setPhase('error');
      setErrorSeq((n) => n + 1);
    }, BOUNCE_FALLBACK_MS);
    return () => clearTimeout(t);
  }, [phase]);

  const retry = useCallback(() => {
    setPhase('checking');
    setAttempt((n) => n + 1);
  }, []);

  const frame = (content: React.ReactNode) => (outline ? outline(content) : content);

  if (phase === 'ready') return <>{children}</>;
  if (phase === 'error') {
    const loginHref = typeof window !== 'undefined' ? loginUrlWithNext(currentPath()) : '/auth/login';
    return (
      <>
        {frame(
          <div className="flex items-center justify-center px-4 py-16">
            <div data-testid="require-auth-error" className="max-w-md w-full bg-white border border-amber-200 rounded-2xl p-6 text-center">
              <h2 ref={headingRef} tabIndex={-1} className="text-base font-semibold text-gray-900 outline-none">
                {HEADINGS[reason] ?? "We couldn't check your sign-in"}
              </h2>
              {ERROR_COPY[reason] && <p className="text-sm text-gray-600 mt-2">{ERROR_COPY[reason]}</p>}
              <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                {reason === 'bounce' ? (
                  <button
                    type="button"
                    onClick={() => window.location.assign(bounceHome ?? getRoleHome(getStoredUser()?.role))}
                    className={`${BUTTON} bg-[var(--brand-primary)] text-white hover:opacity-90`}
                  >
                    Go to my home
                  </button>
                ) : (
                  <button type="button" onClick={retry} className={`${BUTTON} bg-[var(--brand-primary)] text-white hover:opacity-90`}>
                    Retry
                  </button>
                )}
                {/* Signing in cannot help a browser that won't store data — no dead-end link on that screen. */}
                {reason !== 'storage' && reason !== 'storage-full' && reason !== 'bounce' && (
                  <a href={loginHref} className={`${BUTTON} border border-gray-300 text-gray-700 hover:bg-gray-50`}>
                    Sign in again
                  </a>
                )}
              </div>
            </div>
          </div>,
        )}
      </>
    );
  }
  return (
    <SlowCheckContext.Provider value={{ slow, statusRef }}>
      {frame(<AuthCheckStatus className={outline ? '' : 'px-4 py-16 text-center'} />)}
    </SlowCheckContext.Provider>
  );
}
