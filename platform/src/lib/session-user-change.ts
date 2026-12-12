'use client';

/**
 * Has this browser's sign-in changed under a mounted portal shell (in ANOTHER tab)?
 *  - 'same'            → the user + context the shell mounted with (or that again, after a round trip);
 *  - 'signed-out'      → no stored user any more (signed out in another tab of this browser);
 *  - 'switched'        → a DIFFERENT user / role is stored now (someone signed in on this browser in another tab);
 *  - 'client-switched' → same user, but a Gifsy operator assumed / exited a client in another tab — CONFIRMED against
 *                         the server (the page's real tenant vs the session's current one), never from the hint alone;
 *  - 'outlet-switched' → same partner login, but the active outlet was switched in another tab.
 * Owner decision 2026-12-12: no keep-alive — <SessionChangeGate/> replaces shell + page with a plain notice
 * (components/auth/session-changed-notice.tsx).
 *
 * This tab's OWN changes never count: logout / SessionExpiryGuard.onDead mark the tab as leaving (lib/session-leaving);
 * the brand and outlet hints are followed through OTHER tabs' `storage` events only (they never fire in the tab that
 * wrote), so a same-tab assume / exit / outlet pick — or a same-tab cleanup of a stale hint — is not a switch.
 * bfcache: a page restored from the back-forward cache (`pageshow` persisted) clears a stale leaving mark and
 * re-checks everything against live storage.
 *
 * Call ONLY from inside RequireAuth (client-only, after the user is stored), so what is captured on the first render
 * is the admitted sign-in.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getStoredUser, PORTAL_ROLES } from './auth-client';

/** Partner logins (PORTAL_ROLES.partner; read defensively — some callers mock auth-client partially). */
function isPartnerRole(role: string | undefined): boolean {
  const partner = (PORTAL_ROLES as Partial<typeof PORTAL_ROLES> | undefined)?.partner ?? ['SSS', 'WHOLESALER', 'SUB_STOCKIST'];
  return !!role && partner.includes(role);
}
import { isSessionLeaving, clearSessionLeaving } from './session-leaving';
import { getPageIdentity } from './page-identity';
import { BACKGROUND_HEADER } from './client-medium';

export type SessionUserStatus = 'same' | 'signed-out' | 'switched' | 'client-switched' | 'outlet-switched';

export interface SessionUserChange {
  status: SessionUserStatus;
  /** 'switched' only: the name of the user now stored (null when unknown). Never the OLD user's. */
  otherUserName: string | null;
  /** 'client-switched' only: the client (brand display name) this page was showing, and the one now active. */
  fromBrand: string | null;
  toBrand: string | null;
  /** 'outlet-switched' only: the outlet this page was showing (null when unknown). */
  fromOutlet: string | null;
}

/** Same-tab writers dispatch this (lib/admin-session notifyAdminSessionChanged); other tabs fire `storage`. */
const SAME_TAB_EVENT = 'admin-session-change';
/** localStorage key of the operator's assumed-brand hint (lib/auth-client ASSUMED_BRAND_KEY — OperatorBanner). */
export const ASSUMED_BRAND_STORAGE_KEY = 'assumedBrand';
/** localStorage key the partner outlet switcher writes (a partner id, or `own`) whenever the active outlet changes. */
export const ACTIVE_PARTNER_STORAGE_KEY = 'activePartnerKey';
/** Wait before the one retry of a failed tenant check. */
export const BRAND_CHECK_RETRY_MS = 1_000;

/** The outlet THIS page belongs to (page-identity: `own` or a partner id), or null when not known yet. */
function pageOutlet(): string | null {
  const p = getPageIdentity().partner;
  return p && p.trim() ? p.trim() : null;
}

/** Server render / hydration: storage is unknowable there — report 'same'. */
const SERVER = '\u0000server';
/** This tab is signing itself out (logout / onDead) — not a change to report. */
const LEAVING = '\u0000leaving';

function userKey(): string {
  if (isSessionLeaving()) return LEAVING;
  const u = getStoredUser();
  return u && u.role ? `${u.id ?? ''}|${u.role}` : '';
}

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function subscribe(onChange: () => void): () => void {
  const onPageShow = (e: PageTransitionEvent) => {
    if (!e.persisted) return;
    clearSessionLeaving(); // a page restored from bfcache never really left
    onChange();
  };
  window.addEventListener('storage', onChange);
  window.addEventListener(SAME_TAB_EVENT, onChange);
  window.addEventListener('pageshow', onPageShow);
  return () => {
    window.removeEventListener('storage', onChange);
    window.removeEventListener(SAME_TAB_EVENT, onChange);
    window.removeEventListener('pageshow', onPageShow);
  };
}

/**
 * The session's CURRENT tenant (JWT clientId) — /api/auth/me is a read, so it carries no expected-identity check.
 * undefined = could not tell (network / not ok).
 */
async function currentSessionTenant(): Promise<string | null | undefined> {
  try {
    const res = await fetch('/api/auth/me', {
      credentials: 'same-origin',
      headers: { Accept: 'application/json', [BACKGROUND_HEADER]: '1' },
    });
    if (!res.ok) return undefined;
    const j = (await res.json()) as { data?: { clientId?: unknown }; clientId?: unknown } | null;
    const cid = j?.data?.clientId ?? j?.clientId;
    return typeof cid === 'string' && cid.trim() ? cid.trim() : null;
  } catch {
    return undefined;
  }
}

export function useSessionUserChange(): SessionUserChange {
  const current = useSyncExternalStore(subscribe, userKey, () => SERVER);
  const [mounted] = useState(() => {
    if (typeof window === 'undefined') return { user: SERVER, brand: null, outletAtMount: null, outletName: null, partner: false };
    const u = getStoredUser();
    return {
      user: userKey(),
      brand: read(ASSUMED_BRAND_STORAGE_KEY),
      outletAtMount: pageOutlet(),
      outletName: (u?.outletName || u?.businessName || '').trim() || null,
      partner: isPartnerRole(u?.role),
    };
  });
  // When the page's own outlet is not known yet, the FIRST value seen in storage becomes the baseline (two tabs
  // mounting at once must never raise a false notice).
  const adoptedOutlet = useRef<string | null>(null);
  const [brand, setBrand] = useState<{ changed: boolean; to: string | null }>({ changed: false, to: null });
  const [outletChanged, setOutletChanged] = useState(false);

  useEffect(() => {
    let seq = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const checkBrand = () => {
      const now = read(ASSUMED_BRAND_STORAGE_KEY);
      const mine = ++seq;
      if (retryTimer) clearTimeout(retryTimer);
      if (now === mounted.brand) {
        setBrand({ changed: false, to: now }); // back to where this page was → no longer switched
        return;
      }
      // A different hint. Only a REAL tenant change counts: compare the page's server-rendered tenant with the
      // session's current one. The hint alone is never trusted: if the check fails it is retried once (~1 s); if it
      // still fails, nothing changes — a truly stale tab's writes are refused by the server's identity check anyway.
      const pageTenant = getPageIdentity().tenant;
      if (!pageTenant) return;
      const attempt = (retriesLeft: number) => {
        void currentSessionTenant().then((live) => {
          if (mine !== seq) return; // a newer event superseded this check
          if (live === undefined) {
            if (retriesLeft > 0) retryTimer = setTimeout(() => attempt(retriesLeft - 1), BRAND_CHECK_RETRY_MS);
            return;
          }
          setBrand({ changed: live !== pageTenant, to: now });
        });
      };
      attempt(1);
    };
    const checkOutlet = () => {
      if (!mounted.partner) return;
      const now = read(ACTIVE_PARTNER_STORAGE_KEY);
      if (now === null) return; // key removed (sign-out clears it) — the user check covers that
      // Baseline: the page's OWN outlet (follows an in-tab switch via notePageOutletSwitched), else the first value seen.
      const baseline = pageOutlet() ?? adoptedOutlet.current;
      if (baseline === null) {
        adoptedOutlet.current = now;
        return;
      }
      setOutletChanged(now !== baseline);
    };
    const onStorage = (e: StorageEvent) => {
      if (isSessionLeaving()) return;
      if (e.key === ASSUMED_BRAND_STORAGE_KEY || e.key === null) checkBrand(); // null = storage.clear()
      if (e.key === ACTIVE_PARTNER_STORAGE_KEY || e.key === null) checkOutlet();
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      if (read(ASSUMED_BRAND_STORAGE_KEY) !== mounted.brand) checkBrand();
      checkOutlet();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      seq++;
      if (retryTimer) clearTimeout(retryTimer);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [mounted]);

  let status: SessionUserStatus = 'same';
  // Nothing stored when the shell mounted (only possible outside RequireAuth, e.g. a test) → nothing to compare.
  if (current !== SERVER && current !== LEAVING && mounted.user !== SERVER && mounted.user !== LEAVING && mounted.user !== '') {
    if (!current) status = 'signed-out';
    else if (current !== mounted.user) status = 'switched';
    else if (brand.changed) status = 'client-switched';
    else if (outletChanged) status = 'outlet-switched';
  }
  const otherUserName = status === 'switched' ? getStoredUser()?.name?.trim() || null : null;
  return {
    status,
    otherUserName,
    fromBrand: status === 'client-switched' ? mounted.brand : null,
    toBrand: status === 'client-switched' ? brand.to : null,
    // The stored outlet name describes the outlet this page MOUNTED with; after an in-tab switch it is unknown here.
    fromOutlet: status === 'outlet-switched' && pageOutlet() === mounted.outletAtMount ? mounted.outletName : null,
  };
}
