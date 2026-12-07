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
 */

import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { api } from '@/lib/api-client';
import { getStoredUser, logout } from '@/lib/auth-client';

export const SCRATCH_LANDING_URL = '/api/scratch/landing';
/**
 * Where a scratch-only tenant's staff land: the tile Home (owner 2026-12-07 — replaces the dashboard, which stays at
 * /scratch/dashboard as "Summary"). Kept in step with scratch-nav.ts SCRATCH_HOME_PATH (a test pins both).
 */
export const SCRATCH_PORTAL_HOME = '/scratch/home';
/** Pauses before the two automatic retries (then the Retry screen). */
export const SCRATCH_LANDING_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];
/** Operators work across brands and are never redirected by the admin/sales layouts — they need no landing read. */
export const SCRATCH_LANDING_EXEMPT_ROLES: readonly string[] = ['GIFSY_ADMIN', 'GIFSY_STAFF'];

export interface ScratchLandingFlags {
  scratchCards: boolean;
  scratchOnly: boolean;
}

export type ScratchLandingState =
  | { status: 'pending'; redirectToScratch: false }
  | ({ status: 'ready'; redirectToScratch: boolean } & ScratchLandingFlags)
  | { status: 'failed'; redirectToScratch: false; error: string };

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
  const [state, setState] = useState<ScratchLandingState>({ status: 'pending', redirectToScratch: false });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  const exemptKey = (opts.exemptRoles ?? SCRATCH_LANDING_EXEMPT_ROLES).join(',');

  useEffect(() => {
    const role = getStoredUser()?.role;
    // No session in this browser: RequireAuth sends the user to sign-in; nothing to decide (menus stay hidden).
    if (!role) return;
    if (exemptKey && exemptKey.split(',').includes(role)) {
      setState({ status: 'ready', scratchCards: false, scratchOnly: false, redirectToScratch: false });
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setState({ status: 'pending', redirectToScratch: false });

    const tryOnce = async (n: number) => {
      const res = await api.get<unknown>(SCRATCH_LANDING_URL, { background: true });
      if (cancelled) return;
      const flags = res.success ? parseScratchLanding(res.data) : null;
      if (flags) {
        setState({ status: 'ready', ...flags, redirectToScratch: flags.scratchOnly });
        return;
      }
      if (n < SCRATCH_LANDING_RETRY_DELAYS_MS.length) {
        timer = setTimeout(() => void tryOnce(n + 1), SCRATCH_LANDING_RETRY_DELAYS_MS[n]);
        return;
      }
      setState({
        status: 'failed',
        redirectToScratch: false,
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

/** Shown while a scratch-only user is being sent to /scratch/home (never the loyalty page underneath). */
export function ScratchRedirecting() {
  return (
    <div className="px-4 py-16 text-center text-sm text-gray-500" role="status" data-testid="scratch-redirecting">
      Opening scratch cards…
    </div>
  );
}
