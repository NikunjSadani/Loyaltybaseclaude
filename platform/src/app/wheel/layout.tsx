'use client';

/**
 * /wheel — the Spin the Wheel staff portal shell (SPIN-WHEEL-MODULE-PLAN §9 P3, §14.6), styled like the scratch shell.
 *
 * Gate: PORTAL_ROLES.wheel, the same list as the edge proxy's ROLE_ROUTES['/wheel'] (sales roles, CLIENT_ADMIN, MIS_USER,
 * GIFSY_ADMIN, ZONAL_ADMIN — no GIFSY_STAFF). The backend re-checks every call.
 *
 * Every role reads GET /api/scratch/landing (the one landing endpoint) and the portal opens only when the client has
 * `spinWheel` on. A failed read shows the Retry screen (fail closed, as in the other shells).
 *
 * Menu: wheel-nav.ts, for both the side menu and the phone bottom bar (which replaces it below lg, as in /scratch).
 */

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Info, Loader2, LogOut } from 'lucide-react';
import { NavBottom } from '@/components/layout/nav-bottom';
import { Sidebar } from '@/components/layout/sidebar';
import { SiteFooter } from '@/components/layout/site-footer';
import { RequireAuth } from '@/components/auth/require-auth';
import { SessionChangeGate } from '@/components/auth/session-changed-notice';
import { PORTAL_ROLES, getAssumedBrand, getRoleHome, getStoredUser, logout } from '@/lib/auth-client';
import { BrandWordmark } from '@/components/scratch/BrandWordmark';
import { useClientConfig } from '@/lib/platform/client-config-context';
import { appDisplayName } from '@/lib/platform/app-display-name';
import { SCRATCH_PORTAL_HOME, ScratchLandingFailed, useScratchLanding } from '@/lib/scratch-landing';
import { NothingSwitchedOn } from '@/lib/wheel-landing';
import { scratchRoleLabel } from '@/lib/scratch/me';
import { useUnassumedGifsy } from '../scratch/_components/scratch-client-picker';
import { wheelNavFor } from './wheel-nav';
// The old app's look, scoped to the `.scratch-theme` wrapper below.
import '../scratch/scratch-theme.css';

export default function WheelLayout({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuth allowedRoles={PORTAL_ROLES.wheel} outline={(content) => <WheelShellLoading>{content}</WheelShellLoading>}>
      {/* Another tab of this browser signed out / signed in as someone else → a plain notice REPLACES shell + page. */}
      <SessionChangeGate>
        <WheelShell>{children}</WheelShell>
      </SessionChangeGate>
    </RequireAuth>
  );
}

/** Neutral outline while the signed-in user is resolved: the shell's frame with no names, no role and no menu items. */
function WheelShellLoading({ children }: { children: React.ReactNode }) {
  return (
    <div className="scratch-theme min-h-screen flex" data-testid="wheel-shell-loading">
      <aside className="hidden lg:block w-60 shrink-0 bg-[#1A1A2E]" aria-hidden="true" />
      <div className="flex-1 flex flex-col min-h-screen min-w-0">
        <header className="bg-white border-b border-gray-200 px-4 py-3" aria-hidden="true">
          <div className="h-3 w-32 rounded bg-gray-100" />
        </header>
        <main className="flex-1 overflow-y-auto px-4 sm:px-6 py-6 text-gray-700">{children}</main>
      </div>
    </div>
  );
}

function WheelLoading() {
  return (
    <div className="px-4 py-16 text-center text-sm text-gray-500" role="status">
      <Loader2 className="w-4 h-4 animate-spin inline mr-2" aria-hidden="true" />
      Loading Spin the Wheel…
    </div>
  );
}

/** A plain message with one way on. */
function Notice({ title, text, href, linkText }: { title: string; text: string; href: string; linkText: string }) {
  return (
    <div className="flex items-center justify-center px-4 py-16">
      <div role="alert" className="max-w-md w-full bg-white border border-gray-200 rounded-2xl p-6 text-center">
        <Info className="w-6 h-6 text-gray-400 mx-auto mb-3" aria-hidden="true" />
        <h2 className="text-base font-semibold text-gray-900">{title}</h2>
        <p className="text-sm text-gray-600 mt-2">{text}</p>
        <Link
          href={href}
          className="st-btn-outline inline-block mt-5 px-4 py-2 text-sm font-medium border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50"
        >
          {linkText}
        </Link>
      </div>
    </div>
  );
}

function WheelShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const clientConfig = useClientConfig();
  // Every role needs the client's switch here (GIFSY_ADMIN included) — no exemptions.
  const landing = useScratchLanding({ exemptRoles: [] });
  // Stored user is client-only: read after mount so SSR and hydration render the same thing.
  const [user, setUser] = useState<{ role?: string; name?: string } | null>(null);
  // A Gifsy admin working inside a brand on the shared app host sees that brand's name, not the host's.
  const [assumedBrand, setAssumedBrand] = useState<string | null>(null);
  useEffect(() => {
    const u = getStoredUser();
    setUser(u);
    setAssumedBrand(u?.role?.startsWith('GIFSY_') ? getAssumedBrand()?.trim() || null : null);
  }, []);
  const clientName = assumedBrand ?? appDisplayName(clientConfig.branding);
  const role = user?.role ?? '';
  const gifsy = role === 'GIFSY_ADMIN';
  const zonal = role === 'ZONAL_ADMIN';
  const unassumedGifsy = useUnassumedGifsy(role);

  const ready = landing.status === 'ready';
  const wheelOn = ready && landing.spinWheel;
  // A zonal admin's only other portal is scratch cards.
  const zonalToScratch = ready && !landing.spinWheel && zonal && landing.scratchCards;
  useEffect(() => {
    if (zonalToScratch) router.replace(SCRATCH_PORTAL_HOME);
  }, [zonalToScratch, router]);

  // The way back to the user's other portal, when there is one.
  const back: { href: string; label: string } | null =
    !wheelOn || !role
      ? null
      : gifsy
        ? { href: getRoleHome(role), label: '← Back to admin' }
        : landing.scratchOnly || (zonal && landing.scratchCards)
          ? { href: SCRATCH_PORTAL_HOME, label: '← Back to scratch cards' }
          : landing.spinOnly || zonal
            ? null
            : { href: getRoleHome(role), label: '← Back to main menu' };

  let body: React.ReactNode;
  if (unassumedGifsy === 'yes' && landing.status !== 'ready') {
    body = (
      <Notice
        title="Choose a client first"
        text="Spin the Wheel always belongs to one client. Open the client in the Gifsy console, switch into it, then come back here."
        href="/gifsy/clients"
        linkText="Go to clients"
      />
    );
  } else if (unassumedGifsy === 'checking' && landing.status !== 'ready') {
    body = <WheelLoading />;
  } else if (landing.status === 'failed') {
    body = <ScratchLandingFailed onRetry={landing.retry} detail={landing.error} />;
  } else if (landing.status === 'pending' || !role || zonalToScratch) {
    body = <WheelLoading />;
  } else if (!landing.spinWheel && (zonal || (landing.redirectToWheel && !gifsy))) {
    // No other portal to send them to: a "home" link would lead straight back here.
    body = <NothingSwitchedOn clientName={clientName} />;
  } else if (!landing.spinWheel) {
    body = (
      <Notice
        title={`Spin the Wheel is not switched on for ${clientName}`}
        text="If you expected to see Spin the Wheel here, please contact your Gifsy account manager."
        href={getRoleHome(role)}
        linkText="Go to your home page"
      />
    );
  } else {
    body = (
      <>
        {back && (
          <div className="mb-4 print:hidden">
            <Link
              href={back.href}
              data-testid="wheel-back"
              className="inline-flex items-center gap-1 text-sm font-medium text-[var(--brand-primary)] hover:underline"
            >
              {back.label}
            </Link>
          </div>
        )}
        {children}
      </>
    );
  }

  const roleLabel = scratchRoleLabel(role, null);
  const nav = wheelOn ? wheelNavFor(role) : [];

  return (
    <div className="scratch-theme min-h-screen flex">
      <Sidebar
        sections={[{ items: nav }]}
        onLogout={() => void logout()}
        userName={user?.name ?? ''}
        userRole={roleLabel}
        logoLabel={clientName}
        // The host's wordmark belongs to the host's brand — not shown while working inside an assumed brand.
        wordmarkWhiteUrl={assumedBrand ? undefined : clientConfig.branding.wordmarkWhiteUrl}
      />
      <div className="flex-1 flex flex-col min-h-screen min-w-0">
        <header className="sticky top-0 z-30">
          <div aria-hidden="true" style={{ height: 'env(safe-area-inset-top)', backgroundColor: 'var(--brand-primary)' }} />
          <div className="st-header border-b border-gray-200 px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 min-w-0">
            <div className="min-w-0">
              <p className="st-brand-ink text-base font-bold leading-tight truncate">Spin the Wheel</p>
              <BrandWordmark
                src={assumedBrand ? undefined : clientConfig.branding.wordmarkColorUrl}
                alt={clientName}
                className="mt-1 h-6 w-auto max-w-full object-contain object-left lg:hidden"
                fallback={<p className="text-xs text-gray-500 leading-tight truncate lg:hidden">{clientName}</p>}
              />
              <p className="hidden lg:block text-xs text-gray-500 leading-tight truncate">{clientName}</p>
            </div>
            {/* Below lg the side menu (with its user + sign out) is hidden. */}
            <div className="lg:hidden flex items-center gap-2 min-w-0">
              {user?.name && (
                <p className="st-account-pill min-w-0 text-right leading-tight">
                  <span className="block text-xs font-medium text-gray-800 truncate">{user.name}</span>
                  {roleLabel && <span className="block text-[11px] text-gray-500 truncate">{roleLabel}</span>}
                </p>
              )}
              <button
                type="button"
                onClick={() => void logout()}
                className="st-btn-outline shrink-0 inline-flex items-center gap-1 min-h-11 px-3 text-sm font-medium border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50"
              >
                <LogOut className="w-4 h-4" aria-hidden="true" />
                Sign out
              </button>
            </div>
          </div>
        </header>
        <main className="flex-1 pb-24 lg:pb-8 px-4 sm:px-6 py-6 max-w-7xl mx-auto w-full">
          {body}
          <SiteFooter />
        </main>
      </div>
      {nav.length > 0 && (
        <div className="lg:hidden" data-testid="wheel-bottom-nav">
          <NavBottom items={nav} />
        </div>
      )}
    </div>
  );
}
