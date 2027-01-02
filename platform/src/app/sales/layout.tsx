'use client';

import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import { useRouter, usePathname } from 'next/navigation';
import { LayoutDashboard, ClipboardList, MapPin, User, Users, HeadphonesIcon, Trophy, LoaderPinwheel } from 'lucide-react';
import { NavBottom } from '@/components/layout/nav-bottom';
import type { NavItem } from '@/components/layout/nav-bottom';
import { SiteFooter } from '@/components/layout/site-footer';
import {
  type SalesRole,
  getRole,
  hasTeamView,
} from '@/lib/sales-role';
import { RequireAuth } from '@/components/auth/require-auth';
import { SessionChangeGate } from '@/components/auth/session-changed-notice';
import { PORTAL_ROLES, getStoredUser } from '@/lib/auth-client';
import {
  useScratchLanding,
  ScratchLandingFailed,
  ScratchLandingPending,
  ScratchRedirecting,
  SCRATCH_PORTAL_HOME,
} from '@/lib/scratch-landing';
import { WHEEL_PORTAL_PATH, WheelRedirecting } from '@/lib/wheel-landing';
import { useClientConfig } from '@/lib/platform/client-config-context';
import { appDisplayName } from '@/lib/platform/app-display-name';
import { NotificationBell } from '@/components/notifications/notification-bell';
import { SalesFeaturesContext } from '@/lib/sales-features-context';
import { normalizeFeatures } from '@/lib/tenant-features';
import { getSalesMe } from '@/lib/cached-reads';
import { usePrefetchOnce } from '@/lib/navigation/prefetch-once';
import type { FeatureFlags } from '@/lib/platform/client-config';

const BASE_NAV: NavItem[] = [
  { href: '/sales/dashboard',   label: 'Dashboard', icon: LayoutDashboard },
  { href: '/sales/kyc',         label: 'KYC',       icon: ClipboardList },
  { href: '/sales/outlets',     label: 'Outlets',   icon: MapPin },
  { href: '/sales/leaderboard', label: 'Ranks',     icon: Trophy },
  { href: '/sales/support',     label: 'Support',   icon: HeadphonesIcon },
];

const TEAM_NAV: NavItem = { href: '/sales/team', label: 'Team', icon: Users };
/** Added only when the client's Spin the Wheel switch is on (SPIN-WHEEL-MODULE-PLAN §9 P5). */
const WHEEL_NAV: NavItem = { href: WHEEL_PORTAL_PATH, label: 'Spin the Wheel', icon: LoaderPinwheel };
const SESSION_PREFETCH = ['/sales/profile', '/sales/tasks'] as const;

// Notifications hidden until P7 notification worker (#21)

/**
 * The whole sales shell (header name / employee ID, role-based bottom nav, the landing check) renders INSIDE
 * RequireAuth, so nothing identity- or role-dependent is drawn — and no /api/sales/me or landing read starts — until
 * the signed-in user is stored. Meanwhile: a neutral header bar + "Loading…" (no name, no nav).
 */
export default function SalesLayout({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuth allowedRoles={PORTAL_ROLES.sales} outline={(content) => <SalesShellLoading>{content}</SalesShellLoading>}>
      {/* Another tab of this browser signed out / signed in as someone else → a plain notice REPLACES shell + page
          (no stale name, role nav, features or landing state can survive). */}
      <SessionChangeGate>
        <SalesShell>{children}</SalesShell>
      </SessionChangeGate>
    </RequireAuth>
  );
}

/** Neutral outline while the user is resolved: the navy header bar with no name and no nav. */
function SalesShellLoading({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex flex-col bg-gray-50" data-testid="sales-shell-loading">
      <header
        className="sticky top-0 z-30 bg-[#1A1A2E] px-4 pb-3"
        style={{ paddingTop: 'calc(env(safe-area-inset-top) + 0.75rem)' }}
        aria-hidden="true"
      >
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-white/10" />
          <div className="h-3 w-28 rounded bg-white/10" />
        </div>
      </header>
      <main className="flex-1 px-4 py-5 text-gray-700">
        {children}
      </main>
    </div>
  );
}

function SalesShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const clientConfig = useClientConfig();
  // Client-only (this shell mounts inside RequireAuth, after the user is stored) → the real role on the FIRST render.
  const [role, setRoleState] = useState<SalesRole>(() => getRole());
  // REAL identity from the backend sales record (name + employee ID) — the demo
  // personas and role switcher have been retired.
  const [userName, setUserName] = useState('');
  const [empId, setEmpId] = useState('');
  // Tenant flags from the SAME /api/sales/me response (no extra request) — published to sales pages via
  // SalesFeaturesContext (e.g. Profile's "Help & videos" entry). null until it resolves → every flag reads OFF.
  const [features, setFeatures] = useState<FeatureFlags | null>(null);

  // Re-read on every screen change THROUGH the 60 s cache: at most one /api/sales/me a minute, and the features
  // published to every sales page (SalesFeaturesContext) are never more than ~60 s behind an admin toggle.
  const pathname = usePathname();
  useEffect(() => {
    setRoleState(getRole());
    // Session-cached (lib/cached-reads.ts, 60 s): shared with every page's useTenantFeatures('/api/sales/me').
    getSalesMe<{ name?: string; employeeCode?: string; features?: unknown }>()
      .then((res) => {
        if (res?.success && res.data) {
          setUserName(res.data.name ?? getStoredUser()?.name ?? '');
          setEmpId(res.data.employeeCode ?? '');
          setFeatures(normalizeFeatures(res.data.features));
        } else {
          // A failed re-read keeps what is already on screen.
          setUserName((prev) => prev || (getStoredUser()?.name ?? ''));
        }
      })
      .catch(() => setUserName((prev) => prev || (getStoredUser()?.name ?? '')));
  }, [pathname]);

  // For manager roles swap "Outlets" for "Team" (managers work through people, not direct outlets)
  const navItems: NavItem[] = hasTeamView(role)
    ? [BASE_NAV[0], BASE_NAV[1], TEAM_NAV, BASE_NAV[3], BASE_NAV[4]]
    : BASE_NAV;
  // BASE_NAV[3] = Leaderboard, BASE_NAV[4] = Support (same for both field & manager roles)

  // Header Profile link + the dashboard's Tasks shortcut: warmed ONCE per session (the bottom-nav tabs are warmed by
  // NavBottom itself). Replaces <Link>'s per-navigation auto prefetch — see components/navigation/no-prefetch-link.tsx.
  usePrefetchOnce(SESSION_PREFETCH);

  // Scratch-card landing (design §7.3 M1, owner D25-1 + OQ-16). A scratch-only tenant's sales staff go to
  // /scratch/home and never see this nav or page. Fail closed: the nav AND the page stay hidden until the answer
  // (Lane B #3), and a failed check shows a Retry screen. Flag-less tenants answer false/false → the usual nav + page.
  const landing = useScratchLanding();
  useEffect(() => {
    if (landing.redirectToScratch) router.replace(SCRATCH_PORTAL_HOME);
  }, [landing.redirectToScratch, router]);
  // Wheel-only client: the same, to /wheel (SPIN-WHEEL-MODULE-PLAN §14.6).
  const redirectToWheel = landing.redirectToWheel === true;
  useEffect(() => {
    if (redirectToWheel) router.replace(WHEEL_PORTAL_PATH);
  }, [redirectToWheel, router]);
  const navAllowed = landing.status === 'ready' && !landing.redirectToScratch && !redirectToWheel;
  const wheelOn = landing.status === 'ready' && landing.spinWheel === true;

  return (
    <div className="min-h-screen flex flex-col bg-gray-50">
      {/* Top header — pad the top by the iOS safe-area inset so the content clears
          the translucent status bar on an installed PWA (viewport-fit=cover +
          apple-mobile-web-app-status-bar-style=black-translucent). The navy bg fills
          the inset. Mirrors the bottom nav's safe-area-inset-bottom handling. */}
      <header
        className="sticky top-0 z-30 bg-[#1A1A2E] text-white px-4 pb-3"
        style={{ paddingTop: 'calc(env(safe-area-inset-top) + 0.75rem)' }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            {clientConfig.branding.wordmarkWhiteUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={clientConfig.branding.wordmarkWhiteUrl}
                alt={appDisplayName(clientConfig.branding)}
                className="h-7 w-auto shrink-0"
              />
            ) : (
              <div className="w-8 h-8 bg-[var(--brand-primary)] rounded-lg flex items-center justify-center shrink-0">
                <svg viewBox="0 0 40 40" className="w-5 h-5 fill-white">
                  <path d="M20 4L36 12v16L20 36 4 28V12L20 4z" />
                </svg>
              </div>
            )}
            <div className="min-w-0">
              <p className="text-white font-semibold text-sm leading-tight truncate">{userName}</p>
              <p className="text-white/50 text-xs">{empId || ' '}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {/* Notification bell (real feed — Phase 1) */}
            <NotificationBell tone="dark" fallbackUrl="/sales/dashboard" />
            <Link
              href="/sales/profile"
              prefetch={false}
              className="flex items-center gap-2 pl-2 pr-3 py-1.5 rounded-full hover:bg-white/10 transition-colors"
            >
              <div className="w-7 h-7 bg-[var(--brand-primary)] rounded-full flex items-center justify-center">
                <User className="h-4 w-4 text-white" />
              </div>
            </Link>
          </div>
        </div>
      </header>

      {/* Main content */}
      <main className="flex-1 pb-20 px-4 py-5">
        {landing.status === 'failed' ? (
          <ScratchLandingFailed onRetry={landing.retry} detail={landing.error} />
        ) : landing.status === 'pending' ? (
          /* Lane B #3: no page until the landing check answers (no loyalty flash for a scratch-only user). */
          <ScratchLandingPending />
        ) : landing.redirectToScratch ? (
          <ScratchRedirecting />
        ) : redirectToWheel ? (
          <WheelRedirecting />
        ) : (
          <SalesFeaturesContext.Provider value={features}>{children}</SalesFeaturesContext.Provider>
        )}
        <SiteFooter />
      </main>

      {/* Mobile bottom nav — only once the scratch landing check says this user belongs here */}
      {navAllowed && <NavBottom items={wheelOn ? [...navItems, WHEEL_NAV] : navItems} />}

    </div>
  );
}
