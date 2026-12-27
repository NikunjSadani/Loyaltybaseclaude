'use client';

/**
 * Scratch-card landing check (design §5.0 / §7.3 "M1", owner D25-1 + OQ-16).
 *
 * The admin and sales layouts ask `GET /api/scratch/landing` → `{ scratchCards, scratchOnly }` for the signed-in
 * user's tenant. A **scratch-only** tenant's staff (anyone but GIFSY_ADMIN / GIFSY_STAFF) are sent to `/scratch/home` and
 * never see the loyalty menus. The shared `/api/admin/settings/features` read is NOT used: it 403s for MIS_USER.
 *
 * Fail CLOSED (OQ-16 — for every tenant, Deoleo/Bajaj included): while the answer is unknown the layouts hide their
 * menus AND the page content (owner 2026-11-30 Lane B #3 — no loyalty-page flash for a scratch-only user; everyone
 * waits for one quick request and sees `ScratchLandingPending`); after one try + two automatic retries a
 * "Couldn't load your workspace — Retry" screen replaces the page.
 * A reply that is not exactly two booleans counts as a failure — never as a guessed "not scratch-only".
 *
 * Tenants without the flags get `false / false` → the layouts behave exactly as before once the call returns.
 *
 * Spin the Wheel (SPIN-WHEEL-MODULE-PLAN §14.6): the same reply may carry `spinWheel` + `spinOnly`. They are read
 * leniently (missing = false, lib/wheel-landing.tsx), so an older API still counts as a good answer. A wheel-only
 * tenant's staff are sent to /wheel (`redirectToWheel`).
 */

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle } from 'lucide-react';
import { api } from '@/lib/api-client';
import { getStoredUser, logout } from '@/lib/auth-client';
import { parseWheelLanding, type WheelLandingFlags } from '@/lib/wheel-landing';
// Plain path constants (no hooks) — safe from any module.
import {
  ADMIN_DOWNLOADS_PATH,
  ADMIN_HIERARCHY_PATH,
  ADMIN_PAGES_FROM_SCRATCH,
  FROM_SCRATCH_PARAM,
  FROM_SCRATCH_VALUE,
} from '@/app/scratch/scratch-paths';

export const SCRATCH_LANDING_URL = '/api/scratch/landing';
/**
 * Where a scratch-only tenant's staff land: the tile Home (owner 2026-12-07 — replaces the dashboard, which stays at
 * /scratch/dashboard as "Summary"). Kept in step with scratch-nav.ts SCRATCH_HOME_PATH (a test pins both).
 */
export const SCRATCH_PORTAL_HOME = '/scratch/home';
/** Pauses before the two automatic retries (then the Retry screen). */
export const SCRATCH_LANDING_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];
/**
 * Operators work across brands and are never redirected by the admin/sales layouts — they need no landing read.
 * ZONAL_ADMIN (ZTMSE phase 1, 2026-12-10) is deliberately NOT exempt and needs no special case here: its only portal is
 * /scratch (PORTAL_ROLES.scratch, proxy ROLE_ROUTES), it signs in straight to SCRATCH_PORTAL_HOME
 * (auth-client SCRATCH_PORTAL_ONLY_HOME — a test pins the two equal) and never renders the admin / sales layouts; the
 * /scratch shell reads the landing flags for everyone (exemptRoles []), so a brand without scratch cards still shows
 * its "not available" state to a zonal admin.
 */
export const SCRATCH_LANDING_EXEMPT_ROLES: readonly string[] = ['GIFSY_ADMIN', 'GIFSY_STAFF'];

/**
 * The /admin pages a scratch-only tenant's staff may still open (owner 2026-12-07), by role. Everything else under
 * /admin still sends them to /scratch/home. Such a page is shown WITHOUT the loyalty menus, with a "Back to scratch
 * cards" link (admin/layout.tsx). Only CLIENT_ADMIN: the Employee Hierarchy page (its APIs are GIFSY_ADMIN +
 * CLIENT_ADMIN — sales_org:*) and Downloads (2026-12-08 — the bulk-allocation result lands there; its API lists only
 * the caller's own files in their brand and re-checks each report's roles). Only consulted when the landing answer says
 * scratch-only, so it changes nothing for any other tenant.
 */
export { ADMIN_DOWNLOADS_PATH };
export const SCRATCH_ONLY_ADMIN_PAGES: readonly { href: string; label: string; roles: readonly string[] }[] = [
  { href: ADMIN_HIERARCHY_PATH, label: 'Employee Hierarchy', roles: ['CLIENT_ADMIN'] },
  { href: ADMIN_DOWNLOADS_PATH, label: 'Downloads', roles: ['CLIENT_ADMIN'] },
];

/** The allowed /admin page (exact path or a sub-path) for this role on a scratch-only tenant, else null. Pure. */
export function scratchOnlyAdminPage(
  pathname: string | null | undefined,
  role: string | null | undefined,
): { href: string; label: string } | null {
  if (!pathname || !role) return null;
  const hit = SCRATCH_ONLY_ADMIN_PAGES.find(
    (p) => p.roles.includes(role) && (pathname === p.href || pathname.startsWith(p.href + '/')),
  );
  return hit ? { href: hit.href, label: hit.label } : null;
}

/**
 * True only while the admin layout renders the one /admin page a scratch-only user may open (no loyalty menus). The page
 * uses it to send its own "back" arrow to the scratch portal instead of /admin/dashboard. Default false ⇒ every other
 * tenant / role / page is unchanged.
 */
export const ScratchOnlyAdminPageContext = createContext(false);
export const useScratchOnlyAdminPage = () => useContext(ScratchOnlyAdminPageContext);

/**
 * Mixed tenant (scratch cards on, NOT scratch-only): the scratch menu opens the hierarchy and Downloads pages with
 * `?from=scratch` (ADMIN_PAGES_FROM_SCRATCH); the admin layout then shows "← Back to scratch cards" there. Only for a
 * non-exempt role whose landing answer says `scratchCards` (so a flag-less tenant such as Deoleo never sees it,
 * whatever the URL says). Pure.
 */
export function showMixedScratchBackLink(opts: {
  pathname: string | null | undefined;
  search: string;
  landing: { status: string; scratchCards?: boolean; redirectToScratch: boolean };
}): boolean {
  const { pathname, search, landing } = opts;
  if (landing.status !== 'ready' || landing.redirectToScratch || landing.scratchCards !== true) return false;
  if (!pathname || !ADMIN_PAGES_FROM_SCRATCH.some((p) => pathname === p || pathname.startsWith(p + '/'))) return false;
  try {
    return new URLSearchParams(search).get(FROM_SCRATCH_PARAM) === FROM_SCRATCH_VALUE;
  } catch {
    return false;
  }
}

export interface ScratchLandingFlags {
  scratchCards: boolean;
  scratchOnly: boolean;
}

export type ScratchLandingState =
  | { status: 'pending'; redirectToScratch: false; redirectToWheel: false }
  | ({ status: 'ready'; redirectToScratch: boolean; redirectToWheel: boolean } & ScratchLandingFlags & WheelLandingFlags)
  | { status: 'failed'; redirectToScratch: false; redirectToWheel: false; error: string };

const PENDING: ScratchLandingState = { status: 'pending', redirectToScratch: false, redirectToWheel: false };

/** Strict: exactly two booleans, else null (unknown). Pure. */
export function parseScratchLanding(raw: unknown): ScratchLandingFlags | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.scratchCards !== 'boolean' || typeof r.scratchOnly !== 'boolean') return null;
  return { scratchCards: r.scratchCards, scratchOnly: r.scratchOnly };
}

/**
 * Read the landing flags once per mount (layouts persist across in-portal navigation).
 * `exemptRoles` (default GIFSY_ADMIN + GIFSY_STAFF): roles that are never redirected, so no request is made and the
 * state is `ready` (false/false) at once. The /scratch shell passes `[]` because it needs `scratchCards` for everyone.
 */
export function useScratchLanding(
  opts: { exemptRoles?: readonly string[] } = {},
): ScratchLandingState & { retry: () => void } {
  const [state, setState] = useState<ScratchLandingState>(PENDING);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  const exemptKey = (opts.exemptRoles ?? SCRATCH_LANDING_EXEMPT_ROLES).join(',');

  useEffect(() => {
    const role = getStoredUser()?.role;
    // No stored user yet: nothing to decide (menus stay hidden). The check runs once per mount and does NOT re-run when a
    // user is stored later — RequireAuth relies on that: when it resolves a live cookie via /auth/me it stores the user
    // and does a FULL page load, so this layout mounts again with the user present (or it sends the user to sign in).
    if (!role) return;
    if (exemptKey && exemptKey.split(',').includes(role)) {
      setState({
        status: 'ready', scratchCards: false, scratchOnly: false, redirectToScratch: false,
        spinWheel: false, spinOnly: false, redirectToWheel: false,
      });
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setState(PENDING);

    const tryOnce = async (n: number) => {
      const res = await api.get<unknown>(SCRATCH_LANDING_URL, { background: true });
      if (cancelled) return;
      const flags = res.success ? parseScratchLanding(res.data) : null;
      if (flags) {
        const wheel = parseWheelLanding(res.success ? res.data : null);
        setState({
          status: 'ready',
          ...flags,
          ...wheel,
          redirectToScratch: flags.scratchOnly,
          // Never both: the console refuses the two "only" switches together, and scratch-only wins as on the API.
          redirectToWheel: wheel.spinOnly && !flags.scratchOnly,
        });
        return;
      }
      if (n < SCRATCH_LANDING_RETRY_DELAYS_MS.length) {
        timer = setTimeout(() => void tryOnce(n + 1), SCRATCH_LANDING_RETRY_DELAYS_MS[n]);
        return;
      }
      setState({
        status: 'failed',
        redirectToScratch: false,
        redirectToWheel: false,
        error: res.success ? 'The server sent an unexpected reply' : res.error || 'Network error',
      });
    };
    void tryOnce(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [attempt, exemptKey]);

  return { ...state, retry };
}

/** The fail-closed screen shown instead of the menus + page when the landing check could not be completed. */
export function ScratchLandingFailed({ onRetry, detail }: { onRetry: () => void; detail?: string }) {
  return (
    <div className="flex items-center justify-center px-4 py-16" data-testid="scratch-landing-failed">
      <div role="alert" className="max-w-md w-full bg-white border border-amber-200 rounded-2xl p-6 text-center">
        <AlertTriangle className="w-6 h-6 text-amber-500 mx-auto mb-3" aria-hidden="true" />
        <h2 className="text-base font-semibold text-gray-900">Couldn&apos;t load your workspace</h2>
        <p className="text-sm text-gray-600 mt-2">
          We couldn&apos;t check which screens to show you. Please try again.
        </p>
        {detail && <p className="text-xs text-gray-400 mt-2">{detail}</p>}
        <div className="mt-5 flex items-center justify-center gap-2">
          <button
            type="button"
            onClick={onRetry}
            className="px-4 py-2 text-sm font-semibold bg-[var(--brand-primary)] text-white rounded-lg hover:opacity-90"
          >
            Retry
          </button>
          <button
            type="button"
            onClick={() => void logout()}
            className="px-4 py-2 text-sm font-medium border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50"
          >
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}

/** Shown in place of the page while the landing check has not answered yet (never the page underneath). */
export function ScratchLandingPending() {
  return (
    <div className="px-4 py-16 text-center text-sm text-gray-500" role="status" data-testid="scratch-landing-pending">
      Loading…
    </div>
  );
}

/** The way back to the portal on the /admin page a scratch-only user may open (SCRATCH_ONLY_ADMIN_PAGES). */
export function BackToScratchCards() {
  return (
    <div className="mb-4 print:hidden">
      <Link
        href={SCRATCH_PORTAL_HOME}
        data-testid="back-to-scratch"
        className="inline-flex items-center gap-1 text-sm font-medium text-[var(--brand-primary)] hover:underline"
      >
        ← Back to scratch cards
      </Link>
    </div>
  );
}

/** Shown while a scratch-only user is being sent to /scratch/home (never the loyalty page underneath). */
export function ScratchRedirecting() {
  return (
    <div className="px-4 py-16 text-center text-sm text-gray-500" role="status" data-testid="scratch-redirecting">
      Opening scratch cards…
    </div>
  );
}
