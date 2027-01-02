'use client';

/**
 * /scratch — the scratch-card staff portal shell (SCRATCH-CARD-MODULE-DESIGN §7.1, owner D25-1).
 *
 * Gate: PORTAL_ROLES.scratch (sales roles + CLIENT_ADMIN + MIS_USER + GIFSY_ADMIN — no GIFSY_STAFF, OQ-4), the same
 * list as the edge proxy's ROLE_ROUTES['/scratch']. The backend re-checks every call (roles, tenant, module flag).
 *
 * The shell reads GET /api/scratch/landing for EVERY role (incl. GIFSY_ADMIN) and only shows the portal when the
 * tenant has `scratchCards` on — a tenant without it (e.g. someone typing /scratch on Deoleo) gets a clear
 * "not switched on" screen instead of an empty portal whose calls all 404. A failed read shows the Retry screen
 * (fail closed, as in the admin / sales layouts).
 *
 * Nav (scratch-nav.ts): Home (the tile landing page) + Summary (the figures dashboard) + Transactions for all; Allocate
 * for SALES / HO / GIFSY; Redeem for SALES; Setup for GIFSY_ADMIN. MIS_USER is read-only (OQ-10) — no action screens —
 * except Approvals when head office allowed that MIS user to approve (owner 2026-12-07; /me `nav.approvals`, hidden
 * on the failed-/me fallback). The role label comes from lib/scratch/me.ts scratchRoleLabel (one label everywhere).
 * Phase 1b entries (Approvals, Payments, Reports, Unclaimed) are added with their pages.
 * WP-W7: once the module is on, the shell loads GET /api/scratch/me and keeps only the items it says apply (e.g. no
 * Allocate for a rep with nobody below them). The menu stays empty until /me answers (no flash of a wrong item); if
 * /me fails, the role-based menu is shown WITH a loud banner + Retry (the backend still refuses anything not allowed).
 * The /me answer is shared with the pages through ScratchMeContext; it is re-read in the background after setup
 * changes and on window focus (throttled) — a failed re-read keeps the old data and shows the amber "may be out of
 * date" banner (never silent).
 *
 * Routes: the landing page is the tile Home `/scratch/home` (SCRATCH_HOME_PATH); the figures dashboard ("Summary") is
 * `/scratch/dashboard`; `/scratch` and `/scratch/setup` are server redirects (to Home / campaigns) so the nav
 * highlight is right on every sub-page — see scratch-nav.ts.
 *
 * Restyle (D24): scratch-theme.css styles everything under the `.scratch-theme` wrapper to look like the old app
 * (brand = the old primary; tinted neutrals; old header / cards / buttons / tabs) — no edits to components/ui/*.
 * Campaign (owner item 4, SCRATCH-OLD-VS-NEW-UI §1): ONE campaign choice for the whole portal, in the header like the
 * old app's CampaignToggle (ScratchCampaignSwitch — `?c=` + remembered); pages under WithScratchCampaign follow it and
 * hide their own picker. One campaign → its name as plain text; none → nothing.
 * Phones (UI/UX audit): the Sidebar (and its user + Sign out) is desktop-only, so the header shows who is signed in
 * and a Sign out button below the lg breakpoint. The phone bottom bar holds at most 5 entries (audit 2026-12-02):
 * the role's 4 most-used + "More" → /scratch/more (scratch-nav.ts mobileNavSplit); the shared NavBottom is unchanged.
 */

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Loader2, Info, AlertTriangle, LogOut } from 'lucide-react';
import { NavBottom } from '@/components/layout/nav-bottom';
import type { NavItem } from '@/components/layout/nav-bottom';
import { Sidebar } from '@/components/layout/sidebar';
import { SiteFooter } from '@/components/layout/site-footer';
import { RequireAuth } from '@/components/auth/require-auth';
import { SessionChangeGate } from '@/components/auth/session-changed-notice';
import { PORTAL_ROLES, getAssumedBrand, getRoleHome, getStoredUser, logout } from '@/lib/auth-client';
import { BrandWordmark } from '@/components/scratch/BrandWordmark';
import { useClientConfig } from '@/lib/platform/client-config-context';
import { appDisplayName } from '@/lib/platform/app-display-name';
import { useScratchLanding, ScratchLandingFailed } from '@/lib/scratch-landing';
import { NothingSwitchedOn, WHEEL_PORTAL_PATH, WheelRedirecting, WheelTileContext } from '@/lib/wheel-landing';
import { filterNavByMe, ScratchMeContext, scratchRoleLabel, useLoadScratchMe } from '@/lib/scratch/me';
import { mobileNavSplit, SCRATCH_NAV as NAV } from './scratch-nav';
import { ScratchMoreNavContext } from './_components/scratch-more-nav';
import { ScratchClientPicker, useUnassumedGifsy } from './_components/scratch-client-picker';
import { ScratchCampaignSwitch, ScratchHeaderCampaignContext } from './_components/scratch-campaign-switch';
// D24 restyle — the old app's look, scoped to the `.scratch-theme` wrapper below (see the file header).
import './scratch-theme.css';


export default function ScratchLayout({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuth allowedRoles={PORTAL_ROLES.scratch} outline={(content) => <ScratchShellLoading>{content}</ScratchShellLoading>}>
      {/* Another tab of this browser signed out / signed in as someone else → a plain notice REPLACES shell + page. */}
      <SessionChangeGate>
        <ScratchShell>{children}</ScratchShell>
      </SessionChangeGate>
    </RequireAuth>
  );
}

/**
 * Neutral outline while the signed-in user is resolved (and around RequireAuth's error card): the shell's frame — a
 * sidebar column on large screens and a plain header bar — with no names, no role and no menu items.
 */
function ScratchShellLoading({ children }: { children: React.ReactNode }) {
  return (
    <div className="scratch-theme min-h-screen flex" data-testid="scratch-shell-loading">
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

function ScratchShell({ children }: { children: React.ReactNode }) {
  const clientConfig = useClientConfig();
  const hostClientName = appDisplayName(clientConfig.branding);
  // Every role needs the tenant flag here (GIFSY_ADMIN included) — no exemptions.
  const landing = useScratchLanding({ exemptRoles: [] });
  // Stored user is client-only: read after mount so SSR and hydration render the same thing.
  const [user, setUser] = useState<{ role?: string; name?: string } | null>(null);
  // A Gifsy admin working inside a brand on the shared app host (e.g. uat-app) gets the HOST's config ("LoyaltyBase");
  // the brand they assumed is the one they are working in — show its name, as the tenant's own host does.
  const [assumedBrand, setAssumedBrand] = useState<string | null>(null);
  useEffect(() => {
    const u = getStoredUser();
    setUser(u);
    setAssumedBrand(u?.role?.startsWith('GIFSY_') ? getAssumedBrand()?.trim() || null : null);
  }, []);
  const clientName = assumedBrand ?? hostClientName;

  const role = user?.role ?? '';
  const portalOpen = landing.status === 'ready' && landing.scratchCards;
  const me = useLoadScratchMe(portalOpen);
  const roleNav = NAV.filter((n) => n.roles === 'all' || n.roles.includes(role));
  // /me pending → no menu yet; /me failed → the role menu (with the banner below); /me ready → only what applies.
  // (A grant-only item — Approvals for an MIS user — stays hidden on the failed-/me fallback: filterNavByMe's role arg.)
  const navItems = !portalOpen || !role || me.status === 'loading' ? [] : filterNavByMe(roleNav, me.status === 'ready' ? me.me : null, role);
  const nav: NavItem[] = navItems.map(({ href, label, icon }) => ({ href, label, icon }));
  // Phone bar: at most 5 entries — the role's 4 most-used + "More" (/scratch/more lists the rest). Desktop: everything.
  const mobile = mobileNavSplit(nav, role);

  // The header campaign switch — only once the portal is open and /me has answered.
  const headerCampaigns = portalOpen && me.status === 'ready' ? me.me.campaigns : null;

  // One shared label (lib/scratch/me.ts): an MIS user head office allowed to approve shows "MIS (view + approvals)".
  const roleLabel = scratchRoleLabel(role, me.status === 'ready' ? me.me : null);

  // A Gifsy operator who has not chosen a client: scratch cards always belong to one client, so show the client picker
  // (switch in, then reload this same page) instead of the landing read's "Unknown client: gifsy" failure card. Only
  // when the server confirms "not assumed"; everyone else (and an assumed operator) is unchanged. A landing answer
  // that did arrive (ready) is trusted over the picker.
  const unassumedGifsy = useUnassumedGifsy(role);

  // Spin the Wheel (SPIN-WHEEL-MODULE-PLAN §14.6) — only for a client WITHOUT scratch cards. A zonal admin signs in to
  // this portal, so it is the one that sends them on: wheel on → /wheel, nothing on → a screen with sign-out (the usual
  // card's "home page" link would lead straight back here). A wheel-only client's other staff also go to /wheel.
  const scratchOff = landing.status === 'ready' && !landing.scratchCards;
  const wheelOn = landing.status === 'ready' && landing.spinWheel === true;
  const zonal = role === 'ZONAL_ADMIN';
  const goToWheel = scratchOff && wheelOn && (zonal || (landing.redirectToWheel === true && !!role && role !== 'GIFSY_ADMIN'));
  const router = useRouter();
  useEffect(() => {
    if (goToWheel) router.replace(WHEEL_PORTAL_PATH);
  }, [goToWheel, router]);

  let body: React.ReactNode;
  if (unassumedGifsy === 'yes' && landing.status !== 'ready') {
    body = <ScratchClientPicker />;
  } else if (unassumedGifsy === 'checking' && landing.status !== 'ready') {
    body = (
      <div className="px-4 py-16 text-center text-sm text-gray-500" role="status">
        <Loader2 className="w-4 h-4 animate-spin inline mr-2" aria-hidden="true" />
        Loading scratch cards…
      </div>
    );
  } else if (landing.status === 'failed') {
    body = <ScratchLandingFailed onRetry={landing.retry} detail={landing.error} />;
  } else if (landing.status === 'pending') {
    body = (
      <div className="px-4 py-16 text-center text-sm text-gray-500" role="status">
        <Loader2 className="w-4 h-4 animate-spin inline mr-2" aria-hidden="true" />
        Loading scratch cards…
      </div>
    );
  } else if (goToWheel) {
    body = <WheelRedirecting />;
  } else if (scratchOff && zonal) {
    body = <NothingSwitchedOn clientName={clientName} />;
  } else if (!landing.scratchCards) {
    body = (
      <div className="flex items-center justify-center px-4 py-16">
        <div role="alert" className="max-w-md w-full bg-white border border-gray-200 rounded-2xl p-6 text-center">
          <Info className="w-6 h-6 text-gray-400 mx-auto mb-3" aria-hidden="true" />
          <h2 className="text-base font-semibold text-gray-900">Scratch cards are not switched on for {clientName}</h2>
          <p className="text-sm text-gray-600 mt-2">
            If you expected to see scratch cards here, please contact your Gifsy account manager.
          </p>
          <Link
            href={getRoleHome(role)}
            className="st-btn-outline inline-block mt-5 px-4 py-2 text-sm font-medium border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50"
          >
            Go to your home page
          </Link>
        </div>
      </div>
    );
  } else {
    body = (
      <ScratchMeContext.Provider value={me}>
        {me.status === 'error' && (
          <div
            role="alert"
            data-testid="scratch-me-failed"
            className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <div className="flex-1">
              Couldn&apos;t load your scratch-card profile ({me.message}). The menu shows every screen your role can open — some may
              not apply to you.
            </div>
            <button
              type="button"
              onClick={me.retry}
              className="px-3 py-1 text-xs font-medium border border-amber-300 rounded-md hover:bg-amber-100"
            >
              Retry
            </button>
          </div>
        )}
        {me.status === 'ready' && me.refreshError && (
          <div
            role="alert"
            data-testid="scratch-me-stale"
            className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <div className="flex-1">
              Couldn&apos;t refresh your campaigns ({me.refreshError}). What you see may be out of date — recent setup
              changes may not show yet.
            </div>
            <button
              type="button"
              onClick={() => void me.refresh?.()}
              className="px-3 py-1 text-xs font-medium border border-amber-300 rounded-md hover:bg-amber-100"
            >
              Retry
            </button>
          </div>
        )}
        <ScratchHeaderCampaignContext.Provider value={headerCampaigns !== null}>
          <ScratchMoreNavContext.Provider value={{ more: mobile.more, all: nav }}>
            <WheelTileContext.Provider value={wheelOn}>{children}</WheelTileContext.Provider>
          </ScratchMoreNavContext.Provider>
        </ScratchHeaderCampaignContext.Provider>
      </ScratchMeContext.Provider>
    );
  }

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
        {/* data-scratch-header: fields that scroll themselves to the top (the Redeem outlet search) stop below it. */}
        <header className="sticky top-0 z-30" data-scratch-header="">
          <div aria-hidden="true" style={{ height: 'env(safe-area-inset-top)', backgroundColor: 'var(--brand-primary)' }} />
          <div className="st-header border-b border-gray-200 px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 min-w-0">
            <div className="min-w-0">
              <p className="st-brand-ink text-base font-bold leading-tight truncate">Scratch cards</p>
              {/* Below lg the side menu (with its logo) is hidden, so the colour wordmark takes the name's place here.
                  Same rule as the side menu: never the host's logo while working inside an assumed brand. */}
              <BrandWordmark
                src={assumedBrand ? undefined : clientConfig.branding.wordmarkColorUrl}
                alt={clientName}
                className="mt-1 h-6 w-auto max-w-full object-contain object-left lg:hidden"
                fallback={<p className="text-xs text-gray-500 leading-tight truncate lg:hidden">{clientName}</p>}
              />
              <p className="hidden lg:block text-xs text-gray-500 leading-tight truncate">{clientName}</p>
            </div>
            {headerCampaigns && headerCampaigns.length > 0 && (
              <div data-testid="scratch-header-campaign" className="order-last w-full min-w-0 sm:order-none sm:w-auto sm:flex-1">
                <ScratchCampaignSwitch campaigns={headerCampaigns} />
              </div>
            )}
            <div className="lg:hidden flex items-center gap-2 min-w-0" data-testid="scratch-header-account">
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
      {/* Phone bottom nav — mobile only (F-b): the Sidebar is `hidden lg:flex`, so at lg+ the side menu is the nav and
          this wrapper hides the fixed bar (display:none hides its fixed child too). Shared NavBottom left untouched. */}
      {nav.length > 0 && (
        <div className="lg:hidden" data-testid="scratch-bottom-nav-mobile">
          <NavBottom items={mobile.bar} />
        </div>
      )}
    </div>
  );
}
