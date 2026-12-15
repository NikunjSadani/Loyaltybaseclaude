'use server';

/**
 * Server actions that manage the httpOnly auth cookies (AF-6).
 *
 * The access token lives ONLY in an httpOnly `token` cookie (set at login). It is
 * never readable by JS, so operations that must CHANGE the active token — the
 * GIFSY operator assuming/exiting a tenant context, and logout — cannot run on the
 * client. They run here, server-side, where `cookies()` can be mutated.
 *
 * assume-tenant calls the backend directly (server→server) with the operator's
 * current cookie token as the Bearer, then swaps the cookie to the new
 * tenant-scoped token, stashing the home token in a second httpOnly cookie so exit
 * can restore it without a re-login.
 */

import { cookies, headers } from 'next/headers';
import { jwtVerify } from 'jose';
import { resolveClientConfig } from '@/lib/platform/tenant-resolution';
import { refreshIfStale } from '@/lib/platform/tenant-routing-cache';
import {
  REFRESH_MAX_AGE,
  accessCookieMaxAge,
  refreshTokensViaBackend,
  clientHintsFrom,
  internalSecretHeaders,
  sessionCookieOptions as cookieOptions,
} from '@/lib/auth-refresh';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

/**
 * GIFSY operator enters a tenant's context. Exchanges the current (home) token for
 * a tenant-scoped GIFSY_ADMIN token and swaps the httpOnly cookie. The home token is
 * stashed ONCE (a second assume keeps the original home) so exit restores it.
 */
export async function assumeTenantAction(
  clientId: string,
): Promise<{ success: boolean; brandName?: string; error?: string }> {
  const cookieStore = await cookies();
  const token = cookieStore.get('token')?.value;
  if (!token) return { success: false, error: 'Not authenticated' };

  try {
    const res = await fetch(`${API_URL}/v1/auth/assume-tenant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(await noFirstUseIfJustRotated()) },
      body: JSON.stringify({ clientId }),
      signal: AbortSignal.timeout(12_000),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      return { success: false, error: body?.error ?? 'Could not switch brand context' };
    }
    const newToken: string | undefined = body?.data?.accessToken;
    const newRefresh: string | undefined = body?.data?.refreshToken;
    const brandName: string = body?.data?.brandName ?? '';
    if (!newToken) return { success: false, error: 'Could not switch brand context' };

    // Stash the home (operator) session ONCE — both token AND refresh token — so Exit
    // restores the exact home session and refresh works in either context.
    if (!cookieStore.get('home_token')) {
      // Stash home_token at the 30d REFRESH_MAX_AGE (NOT the access token's own ~60m exp): the
      // access token is now short-lived, so a maxAge of accessCookieMaxAge(token) would drop the
      // home_token cookie after ~60m of assumed work — then Exit's `if (home)` restore block would
      // be skipped, stranding the operator on the assumed tenant token under platform chrome. The
      // stashed VALUE may be an expired access token, but that's fine: on Exit it is restored
      // alongside home_refresh_token, and the proxy's page-nav silent refresh exchanges the home
      // refresh token for a fresh home session on the next navigation. Matches its sibling below.
      cookieStore.set('home_token', token, cookieOptions(REFRESH_MAX_AGE));
      const homeRefresh = cookieStore.get('refresh_token')?.value;
      if (homeRefresh) cookieStore.set('home_refresh_token', homeRefresh, cookieOptions(REFRESH_MAX_AGE));
    }
    cookieStore.set('token', newToken, cookieOptions(accessCookieMaxAge(newToken)));
    if (newRefresh) cookieStore.set('refresh_token', newRefresh, cookieOptions(REFRESH_MAX_AGE));
    return { success: true, brandName };
  } catch {
    return { success: false, error: 'Network error switching brand context' };
  }
}

/**
 * Exit the assumed-tenant context and land back in the home (platform) session.
 *
 * FAST PATH (unchanged): restore the stashed home session if the `home_token` cookie is
 * present — no backend round-trip, preserves the original home session's continuity.
 *
 * ROBUST FALLBACK (the #51 strand fix): if the stash is GONE (>30d of assumed work, a
 * multi-tab drop, a pre-stash assume), the old cookie-swap silently no-opped and left the
 * operator stranded on the assumed token under platform chrome. Instead, ask the backend to
 * mint a fresh UN-ASSUMED home session from the operator's real identity — independent of any
 * cookie stash. LAST RESORT: if even that fails, CLEAR the session so the next navigation
 * bounces to a clean (un-assumed) login — never leave the operator stranded on the assumed token.
 */
export async function exitTenantAction(): Promise<{ success: boolean }> {
  const cookieStore = await cookies();

  // ── FAST PATH: stash present → restore it (pre-existing behavior). ──
  const home = cookieStore.get('home_token')?.value;
  if (home) {
    cookieStore.set('token', home, cookieOptions(accessCookieMaxAge(home)));
    const homeRefresh = cookieStore.get('home_refresh_token')?.value;
    if (homeRefresh) {
      cookieStore.set('refresh_token', homeRefresh, cookieOptions(REFRESH_MAX_AGE));
    } else {
      // No home refresh stashed → the live `refresh_token` is still the ASSUMED tenant's. Leaving
      // it lets the proxy's silent-refresh roll the assumed scope forward and re-drop the operator
      // into the tenant (banner returns). Drop it so the restored home access token stands alone.
      cookieStore.delete('refresh_token');
    }
    cookieStore.delete('home_token');
    cookieStore.delete('home_refresh_token');
    return { success: true };
  }

  // ── ROBUST FALLBACK: no stash → authoritative backend exit (stash-independent). ──
  const token = cookieStore.get('token')?.value;
  if (token) {
    try {
      const res = await fetch(`${API_URL}/v1/auth/exit-tenant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(await noFirstUseIfJustRotated()) },
        signal: AbortSignal.timeout(12_000),
      });
      if (res.ok) {
        const body = await res.json().catch(() => null);
        const newToken: string | undefined = body?.data?.accessToken;
        const newRefresh: string | undefined = body?.data?.refreshToken;
        if (newToken) {
          cookieStore.set('token', newToken, cookieOptions(accessCookieMaxAge(newToken)));
          if (newRefresh) {
            cookieStore.set('refresh_token', newRefresh, cookieOptions(REFRESH_MAX_AGE));
          } else {
            cookieStore.delete('refresh_token'); // never leave the assumed refresh behind
          }
          cookieStore.delete('home_token');
          cookieStore.delete('home_refresh_token');
          return { success: true };
        }
        // 200 but no token — unexpected; fall through to the transient path (keep cookies, retryable).
      } else if (res.status === 401 || res.status === 403) {
        // The assumed token is DEFINITIVELY invalid (expired/revoked) → clear so the next nav lands
        // on a clean un-assumed login. Not stranded: the assumed session is already dead.
        cookieStore.delete('token');
        cookieStore.delete('refresh_token');
        cookieStore.delete('home_token');
        cookieStore.delete('home_refresh_token');
        return { success: false };
      }
      // else 5xx / other status → transient; fall through (keep cookies, retryable).
    } catch {
      // network error / timeout → transient; fall through (keep cookies, retryable).
    }

    // ── TRANSIENT failure: leave the session INTACT so a blip doesn't evict a healthy session. The
    // operator stays (still assumed) and can retry Exit, rather than being force-logged-out. ──
    return { success: false };
  }

  // ── No token at all → nothing to preserve; clear any residual stash. ──
  cookieStore.delete('token');
  cookieStore.delete('refresh_token');
  cookieStore.delete('home_token');
  cookieStore.delete('home_refresh_token');
  return { success: false };
}

/**
 * Silently refresh an expired access token using the (single-use, rotating) httpOnly
 * refresh-token cookie. SessionExpiryGuard reaches it through the POST /auth/session-refresh route
 * handler (app/auth/session-refresh/route.ts), which maps the result to a real HTTP status
 * (200 / 401 / 503) — so a normal session-expiry doesn't interrupt the user. On success the new access +
 * refresh cookies are set and `{ ok: true }` is returned; the caller retries the request.
 * On failure the cookies are LEFT INTACT: with the backend returning the successor tokens on a
 * contended/just-rotated refresh (multi-tab), deleting the refresh cookie here would strand the
 * other tabs on a session that is actually still alive. A genuinely dead session simply keeps
 * 401ing and SessionExpiryGuard bounces to login; logoutAction still clears cookies on real logout.
 */
export async function refreshSession(): Promise<{ ok: boolean; transient?: boolean }> {
  // B1 — no DOUBLE rotation. This action is a POST through the proxy; when the access cookie had
  // expired, the proxy already rotated the pair in THIS request (its Set-Cookie rides this
  // response and Next merges it into cookies()). It marks the forwarded request with
  // x-session-refreshed (an internal header the proxy strips from client input), so reuse that
  // pair instead of exchanging the just-issued refresh token again.
  const requestHeaders = await headers();
  const cookieStore = await cookies();
  const refreshToken = cookieStore.get('refresh_token')?.value;

  // F5 — never trust the marker alone (a matcher-excluded path would not strip a forged one).
  // Also require PROOF the proxy rotated in this request: the refresh cookie we now see (cookies()
  // includes the proxy's merged Set-Cookie) must DIFFER from the one the browser actually sent
  // (the forwarded `cookie` request header is the original). A forged marker fails this check and
  // falls through to the normal exchange.
  if (
    requestHeaders.get(SESSION_REFRESHED_HEADER) === '1' &&
    refreshToken &&
    refreshToken !== readCookie(requestHeaders.get('cookie'), 'refresh_token')
  ) {
    return { ok: true };
  }

  if (!refreshToken) return { ok: false };

  const outcome = await refreshTokensViaBackend(refreshToken, clientHintsFrom(requestHeaders)); // S-H1a
  if (outcome.kind !== 'ok') {
    // Do NOT delete the refresh cookie here: on a transient failure the session is still alive.
    // Leave the cookies intact — a truly dead session keeps 401ing and SessionExpiryGuard bounces
    // to login. `transient` lets the guard avoid a login bounce on a blip.
    return outcome.kind === 'transient' ? { ok: false, transient: true } : { ok: false };
  }
  cookieStore.set('token', outcome.accessToken, cookieOptions(accessCookieMaxAge(outcome.accessToken)));
  if (outcome.refreshToken) cookieStore.set('refresh_token', outcome.refreshToken, cookieOptions(REFRESH_MAX_AGE));
  return { ok: true };
}

/** Mirror of proxy.ts SESSION_REFRESHED_HEADER (proxy.ts can't be imported into a server action). */
const SESSION_REFRESHED_HEADER = 'x-session-refreshed';

/**
 * Did the proxy rotate the session in THIS very request? (marker set by the proxy AND proof: the refresh
 * cookie we now see differs from the one the browser sent — a forged marker fails the proof.)
 */
async function proxyRotatedThisRequest(): Promise<boolean> {
  const requestHeaders = await headers();
  if (requestHeaders.get(SESSION_REFRESHED_HEADER) !== '1') return false;
  const merged = (await cookies()).get('refresh_token')?.value;
  return !!merged && merged !== readCookie(requestHeaders.get('cookie'), 'refresh_token');
}

/**
 * M1 — a backend call this server action makes with the access token the proxy minted in THIS request
 * must not count as the browser "using" that session: the browser may never receive the new cookies (the
 * response can still be lost). Flag it so the API's first-use mark skips it.
 */
async function noFirstUseIfJustRotated(): Promise<Record<string, string>> {
  return (await proxyRotatedThisRequest()) ? { 'x-gifsy-no-first-use': '1', ...internalSecretHeaders() } : {};
}

/** Value of one cookie in a raw `Cookie:` header (the ORIGINAL request cookies). */
function readCookie(cookieHeader: string | null, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/**
 * Server-truth source for the operator banner: read the httpOnly token cookie, verify
 * it, and return the brand the operator is actually working in (or null at platform
 * level). Because this reads the REAL cookie token — not a client localStorage hint —
 * the banner can never desync from the active session (the AF-6 replacement for the
 * old client-side token-decode self-heal).
 */
/**
 * `session` (additive — existing callers read only `brandName`) says WHY: `assumed` (token verified, assumed — even if
 * the brand's display name is empty), `unassumed-gifsy` (token verified, a GIFSY_ADMIN / GIFSY_STAFF NOT assumed —
 * the only positive "no client chosen" answer), `not-gifsy` (verified, any other role), `none` (no token cookie) or
 * `invalid` (token did not verify — expired, bad signature). Only `unassumed-gifsy` may drive the scratch client picker.
 */
export type AssumedSessionState = 'assumed' | 'unassumed-gifsy' | 'not-gifsy' | 'none' | 'invalid';

export async function getAssumedContext(): Promise<{ brandName: string | null; session?: AssumedSessionState }> {
  const cookieStore = await cookies();
  const token = cookieStore.get('token')?.value;
  if (!token) return { brandName: null, session: 'none' };
  try {
    const secret = new TextEncoder().encode(process.env.JWT_SECRET ?? '');
    const { payload } = await jwtVerify(token, secret);
    if (payload.assumed !== true) {
      const gifsy = payload.role === 'GIFSY_ADMIN' || payload.role === 'GIFSY_STAFF';
      return { brandName: null, session: gifsy ? 'unassumed-gifsy' : 'not-gifsy' };
    }
    const clientId = (payload.clientId as string) ?? '';
    // §A-DOMAIN Phase 2: DB-aware display name (non-blocking cache warm; resolveClientConfig
    // overlays any non-empty DB branding over the registry, falling back to it).
    void refreshIfStale();
    const cfg = resolveClientConfig(clientId);
    return { brandName: cfg?.branding.displayName ?? clientId ?? null, session: 'assumed' };
  } catch {
    return { brandName: null, session: 'invalid' };
  }
}

/** Clear the auth cookies on logout (the token is httpOnly so only the server can). */
export async function logoutAction(): Promise<{ success: boolean }> {
  const cookieStore = await cookies();
  cookieStore.delete('token');
  cookieStore.delete('refresh_token');
  cookieStore.delete('home_token');
  cookieStore.delete('home_refresh_token');
  // Wave 3 — also drop the active-outlet selection so a shared device / the next login
  // starts in its OWN outlet context (never a previous user's selected sibling).
  cookieStore.delete('active_partner_id');
  return { success: true };
}
