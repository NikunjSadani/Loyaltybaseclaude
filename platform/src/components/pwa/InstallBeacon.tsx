'use client';

// -----------------------------------------------------------------------------
// InstallBeacon — PWA install telemetry. SHIPPED DISABLED.
//
// Side-effect-only client component the root layout mounts (alongside
// PushSubscriptionManager). INERT (renders null, no fetch) unless
// NEXT_PUBLIC_PWA_INSTALL_ENABLED === 'true' OR the tenant is Bajaj.
//
// When enabled, it reports — until ONE report succeeds per browser session — that
// the app is running as an INSTALLED PWA, so the admin "App Adoption" page can count
// home-screen installs. It tries when EITHER:
//   • the app is in standalone display mode (re-launched from the home screen) — on
//     mount, on every route change, and whenever the page becomes visible again, OR
//   • the browser fires `appinstalled` (just installed this session).
//
// Why (fixed 2026-12-30): auth is cookie-based. A user who opened the installed app on the
// login screen (or with an expired session) fired the beacon there and got a 401 — but the old
// code wrote the once-per-session sessionStorage flag BEFORE the POST. Login then does a FULL
// page reload (auth/login/page.tsx `window.location.href = …`), which re-mounts this component,
// but the flag survived in sessionStorage, so it never retried and the install was lost. Now:
//   • the session is marked "sent" ONLY after a successful (res.ok) response;
//   • no attempt is made where nobody is signed in (/auth/…, the public /sc/… microsite);
//   • one attempt in flight at a time (no duplicate POSTs);
//   • as a safety net it also retries on client-side route changes and when the page becomes
//     visible again (e.g. a session refreshed in the background).
// (The server also counts anyone it sees using the installed app — api/src/push/installed-users.ts.)
//
// Standalone detection covers both the standard display-mode media query and the
// legacy iOS Safari `navigator.standalone` flag. Platform is derived from the UA.
//
// Best-effort throughout: never throws, never blocks render. Flag read INSIDE the
// effect so Next still inlines it while staying test-stubbable; SSR-safe.
// -----------------------------------------------------------------------------
import { useCallback, useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { authHeader } from '@/lib/api-client';
import { BACKGROUND_HEADER, isStandaloneDisplay } from '@/lib/client-medium';

const BEACON_SENT_KEY = 'pwa-install-beacon-sent';

/**
 * Routes with no signed-in user, where a POST could only 401:
 *   • sign-in (/auth, /auth/* — platform/src/app/auth/login), and
 *   • the PUBLIC scratch-card microsite (/sc, /sc/* — proxy.ts SCRATCH_PUBLIC_PAGE_PREFIX: outlets are not users and
 *     never have a session).
 */
export function isSignedOutRoute(pathname: string | null | undefined): boolean {
  const p = pathname ?? '';
  return p === '/auth' || p.startsWith('/auth/') || p === '/sc' || p.startsWith('/sc/');
}

type InstallPlatform = 'ANDROID' | 'IOS' | 'DESKTOP' | 'OTHER';

function detectPlatform(ua: string): InstallPlatform {
  if (/Android/i.test(ua)) return 'ANDROID';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'IOS';
  if (/Windows|Macintosh|Linux|CrOS/i.test(ua)) return 'DESKTOP';
  return 'OTHER';
}

// "Installed app" detection is shared with the Usage Report's X-Client-Medium tagging
// (one definition): standard display-mode match OR the legacy iOS Safari standalone flag.
const isStandalone = isStandaloneDisplay;

function alreadySent(): boolean {
  try {
    return sessionStorage.getItem(BEACON_SENT_KEY) === '1';
  } catch {
    return false; // storage blocked — the in-memory guard below still prevents repeats in this tab
  }
}

function markSent(): void {
  try {
    sessionStorage.setItem(BEACON_SENT_KEY, '1');
  } catch {
    /* storage blocked — the in-memory guard covers this tab */
  }
}

export default function InstallBeacon({ tenantSlug }: { tenantSlug?: string }) {
  const pathname = usePathname();
  const pathRef = useRef<string | null>(pathname); // latest route, for the visibility / appinstalled listeners
  const inFlight = useRef(false);
  const sentHere = useRef(false); // in-memory twin of the sessionStorage flag (storage may be blocked)

  // Gate: the global flag OR the tenant being Bajaj. Other tenants stay flag-only (OFF) → byte-identical.
  const enabled = useCallback(() => {
    const bajaj = (tenantSlug ?? '').trim().toLowerCase() === 'bajaj';
    return process.env.NEXT_PUBLIC_PWA_INSTALL_ENABLED === 'true' || bajaj;
  }, [tenantSlug]);

  /** One best-effort attempt. `force` = the appinstalled event (installed right now, standalone or not). */
  const attempt = useCallback(
    (force = false) => {
      try {
        if (typeof window === 'undefined' || !enabled()) return;
        if (sentHere.current || alreadySent()) return;
        if (inFlight.current) return;
        if (isSignedOutRoute(pathRef.current)) return;
        if (!force && !isStandalone()) return;
        inFlight.current = true;
        const ua = navigator.userAgent ?? '';
        void fetch('/api/push/installed', {
          method: 'POST',
          // Automatic telemetry → background (X-Background: 1): never counted as activity by the Usage Report.
          headers: { 'Content-Type': 'application/json', ...authHeader(), [BACKGROUND_HEADER]: '1' },
          body: JSON.stringify({
            platform: detectPlatform(ua),
            userAgent: ua.slice(0, 512),
          }),
        })
          .then((res) => {
            // Only a SUCCESSFUL report closes the session; a 401 (not signed in yet) / 5xx leaves it open for a retry.
            if (res && res.ok) {
              sentHere.current = true;
              markSent();
            }
          })
          .catch(() => {
            /* best-effort telemetry — swallow network/backend errors (retried on the next route change / focus) */
          })
          .finally(() => {
            inFlight.current = false;
          });
      } catch {
        inFlight.current = false;
        /* never throw from a side-effect-only telemetry component */
      }
    },
    [enabled],
  );

  // Mount (incl. the full reload after login) + every client-side route change (safety net).
  useEffect(() => {
    pathRef.current = pathname;
    attempt();
  }, [attempt, pathname]);

  // Page visible again (app brought back to the foreground) + just installed.
  useEffect(() => {
    if (typeof window === 'undefined' || !enabled()) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') attempt();
    };
    const onInstalled = () => attempt(true);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, [attempt, enabled]);

  // Side-effect only.
  return null;
}
