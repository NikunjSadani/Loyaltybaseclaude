'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useState, useMemo, useEffect } from 'react';
import {
  LayoutDashboard,
  FileCheck,
  Users,
  Tag,
  Eye,
  CreditCard,
  BarChart2,
  FileBarChart2,
  Settings,
  ChevronLeft,
  ChevronRight,
  LogOut,
  ChevronDown,
  Wallet,
  Building2,
  Megaphone,
  TicketCheck,
  Ticket,
  Target,
  Gift,
  BadgeCheck,
  Banknote,
  ShoppingBag,
  TrendingUp,
  Coins,
  Landmark,
  Smartphone,
  BookOpen,
  MessageSquare,
  Truck,
  Store,
  Send,
  Calculator,
  BadgePercent,
  FileSpreadsheet,
  FolderDown,
  PiggyBank,
  HandCoins,
  LoaderPinwheel,
  Flag,
  ClipboardCheck,
} from 'lucide-react';
import { useVisibilityCampaignNav } from '@/lib/visibility-campaigns-access';
import { hasCampaignAuditFor, isCampaignsOnFor, VISIBILITY_CAMPAIGNS_ROUTE } from '@/lib/visibility-campaigns-gate';
import { VISIBILITY_AUDIT_ROUTE } from '@/lib/visibility-audit';
import { useClientConfig } from '@/lib/platform/client-config-context';
import { appDisplayName } from '@/lib/platform/app-display-name';
import { useTenantFeatures, ADMIN_FEATURES_URL } from '@/lib/tenant-features';
import { useGifsySettings } from '@/lib/gifsy-settings';
import { useTodayLabel } from '@/lib/use-today-label';
import { useAdminSession, adminRoleLabel } from '@/lib/admin-session';
import { useOffPortalNavVisible } from '@/lib/off-portal-payments';
import { RequireAuth } from '@/components/auth/require-auth';
import { SessionChangeGate } from '@/components/auth/session-changed-notice';
import { logout, PORTAL_ROLES, getStoredUser } from '@/lib/auth-client';
import { useAssumedContext } from '@/lib/use-assumed-context';
import { OperatorBanner } from '@/components/operator/operator-banner';
import { SiteFooter } from '@/components/layout/site-footer';
import { AdminRouteGuard } from '@/components/rbac/admin-route-guard';
import { DownloadsNavBadge } from '@/components/exports/downloads-nav-badge';
import { NotificationBell } from '@/components/notifications/notification-bell';
import {
  useScratchLanding,
  ScratchLandingFailed,
  ScratchLandingPending,
  ScratchRedirecting,
  BackToScratchCards,
  ScratchOnlyAdminPageContext,
  scratchOnlyAdminPage,
  showMixedScratchBackLink,
  SCRATCH_PORTAL_HOME,
} from '@/lib/scratch-landing';
import { BackToWheel, WHEEL_PORTAL_PATH, WheelOnlyAdminPageContext, WheelRedirecting } from '@/lib/wheel-landing';

// All possible nav items — feature flags control which are visible
const ALL_NAV_ITEMS = [
  { href: '/admin/dashboard', label: 'Overview', icon: LayoutDashboard, featureFlag: null },
  // Scratch cards portal link (owner 2026-12-07) — ONLY for a GIFSY_ADMIN assumed into a tenant whose `scratchCards`
  // flag is on. The flag comes from the features read this layout ALREADY makes (/admin/settings/features answers for
  // the JWT tenant = the assumed one) — no extra request. Not assumed / flag off / read failed → no item. GIFSY_STAFF is
  // left out on purpose: the /scratch portal refuses GIFSY_STAFF (PORTAL_ROLES.scratch, OQ-4), so it would be a dead link.
  { href: SCRATCH_PORTAL_HOME, label: 'Scratch cards', icon: Ticket, featureFlag: 'scratchCards' as const, gifsyScratchLink: true },
  // Spin the Wheel portal link (SPIN-WHEEL-MODULE-PLAN §9 P5) — only when the client's `spinWheel` switch is on, read from
  // answers this layout already has: the landing check for CLIENT_ADMIN / MIS_USER, the features read for an assumed
  // GIFSY_ADMIN (who makes no landing request). Never GIFSY_STAFF: /wheel refuses them.
  { href: WHEEL_PORTAL_PATH, label: 'Spin the Wheel', icon: LoaderPinwheel, featureFlag: null, wheelLink: true },
  {
    href: '/admin/dashboards',
    label: 'Dashboards',
    icon: BarChart2,
    featureFlag: null,
    children: [
      { href: '/admin/dashboards/kyc',            label: 'KYC Dashboard'       },
      { href: '/admin/dashboards/program-health', label: 'Program Health'      },
      { href: '/admin/dashboards/operations',     label: 'Operations'          },
      { href: '/admin/dashboards/finance',        label: 'Finance & Liability' },
    ],
  },
  {
    href: '/admin/kyc',
    label: 'KYC Management',
    icon: FileCheck,
    featureFlag: 'kycApprovalFlow' as const,
    children: [
      { href: '/admin/kyc',            label: 'KYC Submissions'  },
      // NOTE(P3): mark gifsyOnly:true once real roles are wired — KYC approval is Gifsy-operated.
      // Left visible for now so the DEMO surfaces it (gifsyOnly links are hidden in demo mode).
      { href: '/admin/kyc/approvals',  label: 'KYC Approvals' },
    ],
  },
  {
    href: '/admin/users',
    label: 'User Management',
    icon: Users,
    featureFlag: null,
    children: [
      // NOTE: list the more-specific child paths FIRST. The header-title resolver below
      // matches a child via `startsWith(child.href + '/')`, and '/admin/users' is a prefix
      // of '/admin/users/outlets' — putting User Accounts last keeps the outlets page's
      // title correct while still exact-matching '/admin/users' for itself.
      { href: '/admin/users/outlets', label: 'Outlet Management'   },
      // Owner Groups (parent multi-outlet management) — usable by GIFSY_ADMIN AND
      // CLIENT_ADMIN (create/list/ungroup are partners:manage_outlets), so NOT gifsyOnly.
      // Listed before the bare '/admin/users' so the header-title resolver's
      // startsWith(child.href + '/') match stays correct.
      { href: '/admin/users/parents', label: 'Owner Groups'        },
      { href: '/admin/hierarchy',     label: 'Employee Hierarchy'  },
      { href: '/admin/users',         label: 'User Accounts'       },
    ],
  },
  { href: '/admin/schemes',  label: 'Scheme Management',icon: Tag,          featureFlag: null, gifsyOnly: true  },
  // Outlet Wallet — GIFSY-only points wallet viewer + manual credit/debit adjust (money-adjacent).
  // Page guarded to GIFSY_ADMIN via admin/outlet-wallet/layout.tsx; nav hidden for CLIENT_ADMIN.
  { href: '/admin/outlet-wallet', label: 'Outlet Wallet', icon: Wallet, featureFlag: null, gifsyOnly: true },
  // Tenant read-only scheme coverage reports (D2/D26). Shown to tenant admins
  // (CLIENT_ADMIN / MIS_USER) only — GIFSY manages + reports from /admin/schemes.
  { href: '/admin/scheme-reports', label: 'Scheme Reports', icon: FileBarChart2, featureFlag: null, tenantReportOnly: true },
  // Visibility (POSM) capture management is GIFSY-only (config / form / approve-reject queue).
  { href: '/admin/visibility', label: 'Visibility (POSM)', icon: Eye, featureFlag: null, gifsyOnly: true },
  // Tenant read-only POSM month report + Excel — CLIENT_ADMIN only (the backend report/tenant[/outlets] routes are
  // @Roles('CLIENT_ADMIN'); a MIS_USER would get a 403), so the item is hidden from MIS_USER.
  { href: '/admin/visibility-reports', label: 'Visibility Reports', icon: FileBarChart2, featureFlag: null, tenantReportOnly: true },
  // Visibility campaigns (VISIBILITY-CAMPAIGNS-DESIGN.md "Screens"). Campaigns: only while the tenant's switch is on.
  // Audit: while on OR after a switch-off when the tenant has campaign history (owner 2027-01-02). Campaigns: CLIENT_ADMIN. Audit: CLIENT_ADMIN + an MIS_USER holding a Visibility Auditor grant. Gifsy works from
  // /admin/visibility, so neither item shows for Gifsy roles (see useVisibilityCampaignNav).
  { href: VISIBILITY_CAMPAIGNS_ROUTE, label: 'Visibility Campaigns', icon: Flag, featureFlag: null, visibilityCampaignNav: 'campaigns' as const },
  { href: VISIBILITY_AUDIT_ROUTE, label: 'Visibility Audit', icon: ClipboardCheck, featureFlag: null, visibilityCampaignNav: 'audit' as const },
  {
    href: '/admin/invoices',
    label: 'Visibility Invoices',
    icon: FileCheck,
    featureFlag: 'visibilityInvoiceModule' as const,
    children: [
      { href: '/admin/invoices',        label: 'Invoice List'    },
      { href: '/admin/invoices/upload', label: 'Upload Payouts'  },
    ],
  },
  {
    // Q1: payout management is GIFSY-only — hidden from CLIENT_ADMIN nav (and the pages are
    // guarded to GIFSY_ADMIN via admin/payouts/layout.tsx). MIS dropped from the backend too.
    href: '/admin/payouts',
    label: 'Redemption Payouts',
    icon: CreditCard,
    featureFlag: 'walletModule' as const,
    gifsyOnly: true,
    children: [
      { href: '/admin/payouts',      label: 'Payout Batches'  },
    ],
  },
  // Fund reconciliation — the client's prepaid advance vs voucher / payout spend (FUND-RECONCILIATION-DESIGN.md).
  // fundAdmin: GIFSY_ADMIN / GIFSY_STAFF (assumed; writes need payouts:manage_fund) + CLIENT_ADMIN (read-only) — the
  // same roles as the admin/fund/layout.tsx guard. Replaces the retired "Fund Management" child of Redemption Payouts.
  { href: '/admin/fund', label: 'Fund Reconciliation', icon: PiggyBank, featureFlag: null, fundAdmin: true },
  // Off-portal payments register — payments made outside the portal (bank / UPI / gift). offPortalAdmin: GIFSY_ADMIN
  // (assumed; uploads + voids) + CLIENT_ADMIN (read-only, PII masked) — the same roles as the backend read routes and the
  // admin/off-portal-payments/layout.tsx guard (GIFSY_STAFF is refused by the API, so the item is hidden from them).
  { href: '/admin/off-portal-payments', label: 'Off-portal Payments', icon: HandCoins, featureFlag: null, offPortalAdmin: true },
  { href: '/admin/gifts',    label: 'Gift Catalogue',  icon: Gift,          featureFlag: 'walletModule' as const },
  { href: '/admin/gift-catalogue', label: 'Gift Master Catalogue', icon: ShoppingBag, featureFlag: null, gifsyAdminOnly: true },
  { href: process.env.NEXT_PUBLIC_EXCEL_TARGETS_ONLY === 'true' ? '/admin/targets/upload' : '/admin/targets', label: 'Targets', icon: Target, featureFlag: null },
  { href: '/admin/sales',    label: 'Sales Data',       icon: TrendingUp,    featureFlag: null },
  {
    href: '/admin/credits-payouts',
    label: 'Credits & Payouts',
    icon: Coins,
    featureFlag: null,
    children: [
      { href: '/admin/credits-payouts/upload',   label: 'Upload Credits'    },
      { href: '/admin/credits-payouts/status',   label: 'Payout Status'     },
      // Payments Report — date-ranged payout payments across all streams. Visible to
      // CLIENT_ADMIN too (own tenant; backend pins scope), so NOT gifsyOnly.
      { href: '/admin/credits-payouts/payments', label: 'Payments Report'   },
      { href: '/admin/credits-payouts/payout',   label: 'Payout Download', gifsyOnly: true },
      { href: '/admin/credits-payouts/fields',   label: 'Field Configuration' },
    ],
  },
  {
    // Points Compute Engine (configurable points calculation → preview/export or in-portal direct credit).
    // gifsyAdminOnly for now — Gifsy drives the rollout + enables it per tenant; surfacing the nav to a
    // CLIENT_ADMIN once their tenant's pointsEngine.enabled is on is the tracked follow-up (that flag lives
    // in program_settings, not the clients.features blob the nav's featureFlag reads).
    href: '/admin/points-engine/rules',
    label: 'Points Engine',
    icon: Calculator,
    featureFlag: null,
    gifsyAdminOnly: true,
    children: [
      { href: '/admin/points-engine/rules',    label: 'Rules'    },
      { href: '/admin/points-engine/compute',  label: 'Compute'  },
      { href: '/admin/points-engine/settings', label: 'Settings' },
    ],
  },
  {
    href: '/admin/tds',
    label: 'TDS & Invoicing',
    icon: Landmark,
    featureFlag: null,
    children: [
      // List more-specific paths before '/admin/tds' so the header-title resolver
      // (startsWith(child.href + '/')) resolves each page correctly.
      { href: '/admin/tds-config',         label: 'TDS Treatment'       }, // section+methodology; tenant read-only
      { href: '/admin/tds-payouts',        label: 'Payout Report'       }, // role-scoped (own tenant for CLIENT_ADMIN)
      { href: '/admin/tds-recovery',       label: 'Recovery / Attribution' }, // role-scoped (own recovery liability)
      { href: '/admin/tds-rcm',            label: 'RCM (Unregistered)', gifsyOnly: true },
      { href: '/admin/gst-reimbursements', label: 'GST Reimbursements', gifsyOnly: true },
      { href: '/admin/tds',                label: 'TDS Ledger (194R/194C)' }, // existing 194R/194C compute+export
    ],
  },
  { href: '/admin/tickets',  label: 'Tickets',          icon: TicketCheck,   featureFlag: null },
  { href: '/admin/banners',  label: 'Banners',          icon: Megaphone,     featureFlag: null },
  // This month's offers — per-tenant partner-dashboard offer tiles. Tenant feature `offerTiles`
  // (default OFF → dormant everywhere) AND GIFSY_ADMIN (assumed) + CLIENT_ADMIN only (same two
  // roles as the BE @Roles + the admin/offers/layout.tsx guard).
  { href: '/admin/offers', label: "This Month's Offers", icon: BadgePercent, featureFlag: 'offerTiles' as const, offersAdmin: true },
  // Sales Import (DMS invoice-line file → importer-owned KPI achievements). Tenant feature `salesImport` (default
  // OFF → dormant everywhere, Deoleo unchanged) AND GIFSY_ADMIN (assumed) / GIFSY_STAFF (assumed, targets:*) /
  // CLIENT_ADMIN — matching the admin/sales-import/layout.tsx guard. See SALES-IMPORT-PIPELINE-PLAN §11 F-2.
  { href: '/admin/sales-import', label: 'Sales Import', icon: FileSpreadsheet, featureFlag: 'salesImport' as const, salesImportAdmin: true },
  { href: '/admin/reports',  label: 'Reports',          icon: FileBarChart2, featureFlag: null },
  // Downloads — the caller's background report files (DOWNLOADS-PAGE.md). Shown to every admin role:
  // any of them can request at least one report, and the API scopes the list to the caller's own.
  { href: '/admin/downloads', label: 'Downloads',       icon: FolderDown,    featureFlag: null },
  { href: '/admin/app-adoption', label: 'App Adoption', icon: Smartphone,    featureFlag: null },
  // Help & Guides — internal operating guides for the Gifsy ops team. gifsyOnly: shown to
  // GIFSY_ADMIN + GIFSY_STAFF (canManageSchemes), hidden from CLIENT_ADMIN / MIS_USER; the
  // pages are also role-guarded via admin/guides/layout.tsx.
  { href: '/admin/guides', label: 'Help & Guides', icon: BookOpen, featureFlag: null, gifsyOnly: true },
  // WhatsApp Broadcasts — Gifsy-OWNER console (bulk WhatsApp campaigns for the assumed
  // tenant). gifsyAdminOnly: shown to GIFSY_ADMIN only (hidden from CLIENT_ADMIN / MIS_USER
  // AND GIFSY_STAFF); the pages are role-guarded to ['GIFSY_ADMIN'] via
  // admin/whatsapp-broadcasts/layout.tsx, so nav visibility and the route guard agree.
  { href: '/admin/whatsapp-broadcasts', label: 'WhatsApp Broadcasts', icon: MessageSquare, featureFlag: null, gifsyAdminOnly: true },
  { href: '/admin/gift-orders', label: 'Gift Dispatch', icon: Truck, featureFlag: null, gifsyAdminOnly: true },
  // Wave-2 vendor management — GIFSY_ADMIN only (grants, policies, logins, suspend/reactivate).
  // gifsyAdminOnly matches the ['GIFSY_ADMIN'] route guard in admin/vendors/layout.tsx.
  { href: '/admin/vendors', label: 'Vendors', icon: Store, featureFlag: null, gifsyAdminOnly: true },
  // Wave-2 Gift Disbursal report — GIFSY_ADMIN (all tenants/vendors) + CLIENT_ADMIN (own tenant).
  // giftDisbursal flag gates the nav to exactly those two roles (hidden from GIFSY_STAFF + MIS_USER),
  // matching the ['GIFSY_ADMIN','CLIENT_ADMIN'] route guard in admin/gift-disbursal/layout.tsx.
  { href: '/admin/gift-disbursal', label: 'Gift Disbursal', icon: FileBarChart2, featureFlag: null, giftDisbursal: true },
  // Delivery-status report (SMS + transactional WhatsApp + OTP) — GIFSY_ADMIN (all tenants / assumed)
  // + CLIENT_ADMIN (own tenant). deliveryReport flag gates the nav to exactly those two roles,
  // matching the ['GIFSY_ADMIN','CLIENT_ADMIN'] route guard in admin/notification-delivery/layout.tsx.
  { href: '/admin/notification-delivery', label: 'Delivery Status', icon: Send, featureFlag: null, deliveryReport: true },
  { href: '/admin/settings', label: 'Settings',         icon: Settings,      featureFlag: null },
];

/**
 * Admin portal shell. The WHOLE shell (sidebar, header, role-gated nav, feature/landing reads) renders inside
 * RequireAuth — like the scratch portal — so nothing is drawn, and no role-dependent read starts, until the REAL
 * signed-in user is STORED. A bookmarked /admin page opened in a fresh browser (live cookie, empty storage) shows a
 * neutral shell outline while RequireAuth resolves the user via GET /api/auth/me, stores it and reloads the page —
 * never a placeholder or demo identity in the header (owner-approved platform-wide fix, 2026-12-10).
 */
export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuth allowedRoles={PORTAL_ROLES.admin} outline={(content) => <AdminShellLoading>{content}</AdminShellLoading>}>
      {/* Another tab of this browser signed out / signed in as someone else → a plain notice REPLACES shell + page. */}
      <SessionChangeGate>
        <AdminShell>{children}</AdminShell>
      </SessionChangeGate>
    </RequireAuth>
  );
}

/**
 * Neutral shell OUTLINE while the signed-in user is being resolved (and around RequireAuth's error card) — same frame
 * as the real shell (dark sidebar, white header) so a hard load doesn't flash a blank page, but no name, no role, no
 * menu items. (The scratch-only admin page has no sidebar, but that needs the user's role + tenant flags — unknown
 * here — so the outline always draws it.)
 */
function AdminShellLoading({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-screen bg-gray-50 overflow-hidden" data-testid="admin-shell-loading">
      {/* Below md the outline drops its sidebar so the status / error card fits a 360 px screen. */}
      <aside className="hidden md:block w-64 flex-shrink-0 bg-[#1A1A2E] print:hidden" aria-hidden="true">
        <div className="flex items-center gap-2 px-4 py-4 border-b border-slate-700">
          <div className="w-8 h-8 rounded-lg bg-slate-700/60" />
          <div className="h-3 w-24 rounded bg-slate-700/60" />
        </div>
        <div className="px-4 py-3 space-y-3">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="h-3 rounded bg-slate-700/40" />
          ))}
        </div>
      </aside>
      <div className="flex-1 flex flex-col min-w-0">
        <header className="bg-white border-b border-gray-200 px-6 py-3 h-[61px] flex items-center print:hidden" aria-hidden="true">
          <div className="h-4 w-40 rounded bg-gray-100" />
        </header>
        <main className="flex-1 overflow-y-auto p-4 sm:p-6 text-gray-700">{children}</main>
      </div>
    </div>
  );
}

function AdminShell({ children }: { children: React.ReactNode }) {
  const pathname     = usePathname();
  const router       = useRouter();
  const clientConfig = useClientConfig();
  // Feature gating is DB-sourced via the authenticated tenant-config endpoint
  // (§A-DOMAIN "P5"), NOT the in-code registry. Branding still comes from clientConfig.
  // /admin/settings/features (flags only) — readable by an assumed GIFSY_STAFF without tenancy:read.
  const { features, failure: featuresFailure, retry: retryFeatures } = useTenantFeatures(ADMIN_FEATURES_URL);
  const adminSession = useAdminSession();
  // Master Visibility switch (per-tenant, default OFF). Lives in GifsySettings, NOT ClientConfig
  // features — so it is gated here directly rather than via the featureFlag map below.
  // useGifsySettings is hydration-safe (useSyncExternalStore): SSR + the hydration render both use
  // DEFAULT_SETTINGS (Visibility OFF); the cached/server value applies in the re-render right after
  // hydration — the same post-mount tick in which the role-gated items (adminSession) appear.
  const gifsySettings = useGifsySettings();
  const visibilityEnabled = gifsySettings.visibilityEnabled === true;
  // Visibility campaigns switch (dormant by default — every tenant without it gets exactly the previous menu).
  // The Audit entry also stays after a switch-off when the tenant has campaign history (owner 2027-01-02).
  const campaignNav = useVisibilityCampaignNav(
    adminSession.role,
    isCampaignsOnFor(gifsySettings),
    hasCampaignAuditFor(gifsySettings),
  );
  const todayLabel = useTodayLabel();
  // Off-portal payments register nav (B7): GIFSY_ADMIN always; CLIENT_ADMIN only when the client has entries.
  const offPortalNavVisible = useOffPortalNavVisible(adminSession.role);

  // RBAC Option-X (P5 UI/UX audit M2): a GIFSY_STAFF reaches the admin shell ONLY while assumed
  // into a granted brand. An un-assumed staff who lands on /admin/* has no coherent state here
  // (owner nav they can't use, backend-403'd widgets) → bounce them to their /gifsy launchpad.
  // `assumed` is optimistic (localStorage hint) then reconciled to server truth, so an actually-
  // assumed staff is never bounced. Non-staff roles are unaffected.
  // `ready` gate: during the hydration render `assumed` is the server default (false) — deciding
  // on it would bounce an ASSUMED staff on every hard refresh. Wait for the client hint.
  const { assumed, ready: assumedReady } = useAssumedContext();
  useEffect(() => {
    if (!assumedReady) return;
    if (getStoredUser()?.role === 'GIFSY_STAFF' && !assumed) {
      router.replace('/gifsy');
    }
  }, [assumed, assumedReady, router]);

  // Scratch-card landing (design §7.3 M1, owner D25-1 + OQ-16). A scratch-only tenant's staff go to /scratch/home
  // and never see these menus; GIFSY_ADMIN / GIFSY_STAFF are exempt (no request — owner Lane B #1). Fail closed: the
  // menus AND the page stay hidden until the answer (Lane B #3), and a failed check shows a Retry screen. Flag-less
  // tenants answer false/false → unchanged menus + page.
  const landing = useScratchLanding();
  // Owner 2026-12-07: a scratch-only tenant's CLIENT_ADMIN may still open the Employee Hierarchy and Downloads pages (SCRATCH_ONLY_ADMIN_PAGES) —
  // shown without the loyalty sidebar, with a "Back to scratch cards" link. Consulted ONLY when the answer says
  // scratch-only, so every other tenant (Deoleo, Bajaj, …) and Gifsy get exactly the previous behaviour.
  const scratchOnlyPage =
    landing.status === 'ready' && landing.redirectToScratch ? scratchOnlyAdminPage(pathname, getStoredUser()?.role) : null;
  const mustRedirectToScratch = landing.redirectToScratch && !scratchOnlyPage;
  // Mixed tenant (scratch cards on, not scratch-only) CLIENT_ADMIN / MIS who opened the hierarchy or Downloads page from the scratch
  // menu (`?from=scratch`): offer the way back. The query is read after mount (hydration-safe) on every path change.
  const [search, setSearch] = useState('');
  useEffect(() => {
    setSearch(typeof window !== 'undefined' ? window.location.search : '');
  }, [pathname]);
  const mixedBackLink = !scratchOnlyPage && showMixedScratchBackLink({ pathname, search, landing });
  useEffect(() => {
    if (mustRedirectToScratch) router.replace(SCRATCH_PORTAL_HOME);
  }, [mustRedirectToScratch, router]);
  // Wheel-only client (SPIN-WHEEL-MODULE-PLAN §14.6): the same rule with /wheel — its CLIENT_ADMIN may still open the same
  // two /admin pages, without the loyalty menus and with a way back to the wheel portal.
  const wheelOnly = landing.redirectToWheel === true;
  const wheelOnlyPage = wheelOnly ? scratchOnlyAdminPage(pathname, getStoredUser()?.role) : null;
  const mustRedirectToWheel = wheelOnly && !wheelOnlyPage;
  useEffect(() => {
    if (mustRedirectToWheel) router.replace(WHEEL_PORTAL_PATH);
  }, [mustRedirectToWheel, router]);
  const onlyPage = scratchOnlyPage ?? wheelOnlyPage;
  // Scratch-only / wheel-only staff never get the loyalty menus — on the allowed page either.
  const menusAllowed = landing.status === 'ready' && !landing.redirectToScratch && !wheelOnly;
  const landingSpinWheel = landing.status === 'ready' && landing.spinWheel === true;

  function handleLogout() {
    if (typeof window !== 'undefined') {
      localStorage.removeItem('admin_role_demo');
    }
    logout(); // clears token + user, redirects to /auth/login
  }
  const [collapsed, setCollapsed] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);

  // Filter nav items by feature flags AND role
  const navItems = useMemo(
    () =>
      !menusAllowed ? [] : ALL_NAV_ITEMS.filter((item) => {
        // Scratch cards link — GIFSY_ADMIN while assumed only (the featureFlag check below needs scratchCards on).
        if ((item as { gifsyScratchLink?: boolean }).gifsyScratchLink && !(adminSession.role === 'GIFSY_ADMIN' && assumed)) return false;
        // Spin the Wheel link — see the item's comment for where each role's answer comes from.
        if ((item as { wheelLink?: boolean }).wheelLink) {
          if (adminSession.role === 'GIFSY_ADMIN') return assumed && features.spinWheel === true;
          return (adminSession.role === 'CLIENT_ADMIN' || adminSession.role === 'MIS_USER') && landingSpinWheel;
        }
        // gifsyOnly items (e.g. Scheme Management) are hidden from CLIENT_ADMIN
        if ((item as { gifsyOnly?: boolean }).gifsyOnly && !adminSession.canManageSchemes) return false;
        // gifsyAdminOnly items (WhatsApp Broadcasts) are owner-only — hidden from GIFSY_STAFF
        // too, so nav visibility matches the GIFSY_ADMIN-only route guard (no shown-but-blocked gap).
        if ((item as { gifsyAdminOnly?: boolean }).gifsyAdminOnly && adminSession.role !== 'GIFSY_ADMIN') return false;
        // giftDisbursal items are shown to GIFSY_ADMIN (all tenants) + CLIENT_ADMIN (own tenant)
        // only — hidden from GIFSY_STAFF + MIS_USER — matching the gift-disbursal route guard.
        if ((item as { giftDisbursal?: boolean }).giftDisbursal
          && adminSession.role !== 'GIFSY_ADMIN' && adminSession.role !== 'CLIENT_ADMIN') return false;
        // deliveryReport items (Delivery Status) — same two roles as giftDisbursal: GIFSY_ADMIN
        // (all tenants / assumed) + CLIENT_ADMIN (own tenant); hidden from GIFSY_STAFF + MIS_USER.
        if ((item as { deliveryReport?: boolean }).deliveryReport
          && adminSession.role !== 'GIFSY_ADMIN' && adminSession.role !== 'CLIENT_ADMIN') return false;
        // offersAdmin items (This Month's Offers) — same two roles; also gated on featureFlag below.
        if ((item as { offersAdmin?: boolean }).offersAdmin
          && adminSession.role !== 'GIFSY_ADMIN' && adminSession.role !== 'CLIENT_ADMIN') return false;
        // fundAdmin items (Fund Reconciliation) — GIFSY_ADMIN, GIFSY_STAFF and CLIENT_ADMIN (hidden from MIS_USER).
        // A staff member without payouts:read keeps the item (RBAC Option-X: nav stays visible) and lands on the
        // AdminRouteGuard's AccessDenied ('/admin/fund' → payouts:read in route-permissions.ts).
        if ((item as { fundAdmin?: boolean }).fundAdmin
          && adminSession.role !== 'GIFSY_ADMIN' && adminSession.role !== 'GIFSY_STAFF'
          && adminSession.role !== 'CLIENT_ADMIN') return false;
        // offPortalAdmin items (Off-portal Payments) — GIFSY_ADMIN + CLIENT_ADMIN only (hidden from GIFSY_STAFF + MIS_USER).
        // B7: a CLIENT_ADMIN sees it only once the client has entries (fail-open on a failed presence read).
        if ((item as { offPortalAdmin?: boolean }).offPortalAdmin && !offPortalNavVisible) return false;
        // salesImportAdmin items (Sales Import) — GIFSY_ADMIN, GIFSY_STAFF (owner 2026-11-25: Project Manager uploads +
        // applies; AdminRouteGuard checks targets:read, the backend re-checks each action) and CLIENT_ADMIN; also gated
        // on the tenant featureFlag below.
        if ((item as { salesImportAdmin?: boolean }).salesImportAdmin
          && adminSession.role !== 'GIFSY_ADMIN' && adminSession.role !== 'GIFSY_STAFF'
          && adminSession.role !== 'CLIENT_ADMIN') return false;
        // tenantReportOnly items (Scheme Reports) are hidden from GIFSY_ADMIN, who
        // gets the full management + report surface under Scheme Management instead.
        if ((item as { tenantReportOnly?: boolean }).tenantReportOnly && adminSession.canManageSchemes) return false;
        // Master Visibility switch gates the Visibility Approval page AND (ANDed with its own
        // featureFlag) the Visibility Invoices group — both hidden when Visibility is OFF.
        // Visibility campaigns entries — switch + role (+ the MIS auditor grant), see useVisibilityCampaignNav.
        const vcNav = (item as { visibilityCampaignNav?: 'campaigns' | 'audit' }).visibilityCampaignNav;
        if (vcNav) return campaignNav[vcNav];
        if (item.href === '/admin/visibility') return visibilityEnabled;
        if (item.href === '/admin/visibility-reports') return visibilityEnabled && adminSession.role === 'CLIENT_ADMIN';
        if (item.href === '/admin/invoices' && !visibilityEnabled) return false;
        if (!item.featureFlag) return true;
        return !!(features as unknown as Record<string, boolean>)[item.featureFlag];
      }),
    [menusAllowed, features, adminSession.canManageSchemes, adminSession.role, visibilityEnabled, offPortalNavVisible, assumed, landingSpinWheel, campaignNav.campaigns, campaignNav.audit],
  );

  // Auto-expand the parent whose child matches the current path. Scans ALL_NAV_ITEMS (not the
  // filtered navItems): the filter depends on client-only state (role, Visibility switch) that is
  // still the SSR default when this initial state is computed during hydration, so a role- or
  // Visibility-gated group (e.g. Visibility Invoices, Redemption Payouts) would otherwise never
  // auto-expand. Expanding a group that ends up hidden is harmless.
  const getInitialExpanded = (): string | null => {
    for (const item of ALL_NAV_ITEMS) {
      if (item.children) {
        if (item.children.some((c) => pathname === c.href || pathname.startsWith(c.href + '/'))) {
          return item.href;
        }
      }
    }
    return null;
  };
  const [expandedItem, setExpandedItem] = useState<string | null>(getInitialExpanded);

  // A nav item is "active" if the current path matches it OR any of its children
  const isActive = (href: string, children?: { href: string }[]) => {
    if (children) {
      return children.some((c) => pathname === c.href || pathname.startsWith(c.href + '/'));
    }
    return pathname === href || pathname.startsWith(href + '/');
  };

  return (
    <div className="flex flex-col h-screen bg-gray-50 overflow-hidden print:h-auto print:overflow-visible print:block">
      {/* Operator-context banner — shown when a GIFSY operator is working in a brand (A2/#51) */}
      <div className="print:hidden">
        <OperatorBanner />
      </div>
      <div className="flex flex-1 min-h-0 overflow-hidden print:overflow-visible print:min-h-0 print:block">
      {/* Sidebar — not rendered at all on the few /admin pages a scratch-only or wheel-only user may open (no loyalty menus). */}
      {!onlyPage && (
      <aside
        className={`flex flex-col bg-[#1A1A2E] text-slate-200 transition-all duration-300 ${
          collapsed ? 'w-16' : 'w-64'
        } flex-shrink-0 print:hidden`}
      >
        {/* Logo */}
        <div className="flex items-center justify-between px-4 py-4 border-b border-slate-700">
          {!collapsed && (
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-[var(--brand-primary)] flex items-center justify-center">
                <Wallet className="w-4 h-4 text-white" />
              </div>
              <div>
                <div className="text-sm font-bold text-white">LoyaltyBase</div>
                <div className="text-xs text-slate-400">Admin Portal</div>
              </div>
            </div>
          )}
          {collapsed && (
            <div className="w-8 h-8 rounded-lg bg-[var(--brand-primary)] flex items-center justify-center mx-auto">
              <Wallet className="w-4 h-4 text-white" />
            </div>
          )}
          <button
            onClick={() => setCollapsed(!collapsed)}
            className="p-1 rounded hover:bg-slate-700 text-slate-400 hover:text-white transition-colors"
          >
            {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
          </button>
        </div>

        {/* Client badge */}
        {!collapsed && (
          <div className="px-4 py-3 border-b border-slate-700">
            <div className="flex items-center gap-2 bg-[#16213E] rounded-lg px-3 py-2">
              <Building2 className="w-4 h-4 text-[var(--brand-primary)]" />
              <div>
                <div className="text-xs font-semibold text-white">{appDisplayName(clientConfig.branding)}</div>
                <div className="text-xs text-slate-400">
                  {adminRoleLabel(adminSession.role)}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Nav items */}
        <nav className="flex-1 overflow-y-auto py-4 space-y-1 px-2">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = isActive(item.href, item.children);
            const hasChildren = item.children && item.children.length > 0;

            return (
              <div key={item.href}>
                {hasChildren ? (
                  <>
                    <button
                      onClick={() =>
                        setExpandedItem(expandedItem === item.href ? null : item.href)
                      }
                      className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all ${
                        active
                          ? 'bg-[var(--brand-primary)] text-white'
                          : 'text-slate-300 hover:bg-[#16213E] hover:text-white'
                      }`}
                    >
                      <Icon className="w-4 h-4 flex-shrink-0" />
                      {!collapsed && (
                        <>
                          <span className="flex-1 text-left">{item.label}</span>
                          <ChevronDown
                            className={`w-3 h-3 transition-transform ${
                              expandedItem === item.href ? 'rotate-180' : ''
                            }`}
                          />
                        </>
                      )}
                    </button>
                    {!collapsed && expandedItem === item.href && (
                      <div className="ml-7 mt-1 space-y-1">
                        {item.children!
                          .filter((child) => !(child as { gifsyOnly?: boolean }).gifsyOnly || adminSession.canManageSchemes)
                          .map((child) => (
                          <Link
                            key={child.href}
                            href={child.href}
                            className={`block px-3 py-2 rounded-lg text-xs font-medium transition-all ${
                              pathname === child.href
                                ? 'bg-[var(--brand-primary)]/20 text-[#22c55e]'
                                : 'text-slate-400 hover:text-white hover:bg-[#16213E]'
                            }`}
                          >
                            {child.label}
                          </Link>
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  <Link
                    href={item.href}
                    className={`relative flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all ${
                      active
                        ? 'bg-[var(--brand-primary)] text-white'
                        : 'text-slate-300 hover:bg-[#16213E] hover:text-white'
                    }`}
                    title={collapsed ? item.label : undefined}
                  >
                    <Icon className="w-4 h-4 flex-shrink-0" />
                    {!collapsed && <span>{item.label}</span>}
                    {item.href === '/admin/downloads' && <DownloadsNavBadge collapsed={collapsed} />}
                  </Link>
                )}
              </div>
            );
          })}
        </nav>

        {/* Footer */}
        <div className="border-t border-slate-700 p-3 space-y-1">
          <button
            onClick={handleLogout}
            className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm text-slate-400 hover:text-white hover:bg-[#16213E] transition-all"
            title={collapsed ? 'Logout' : undefined}
          >
            <LogOut className="w-4 h-4 flex-shrink-0" />
            {!collapsed && <span>Logout</span>}
          </button>
        </div>
      </aside>
      )}

      {/* Main content */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden print:overflow-visible print:block">
        {/* Header */}
        <header className="bg-white border-b border-gray-200 px-6 py-3 flex items-center justify-between flex-shrink-0 z-10 print:hidden">
          <div>
            <h1 className="text-lg font-semibold text-gray-900">
              {(() => {
                if (onlyPage) return onlyPage.label;
                for (const n of navItems) {
                  if (n.children) {
                    const child = n.children.find((c) => pathname === c.href || pathname.startsWith(c.href + '/'));
                    if (child) return child.label;
                  }
                  if (isActive(n.href)) return n.label;
                }
                return 'Admin Portal';
              })()}
            </h1>
            {/* Client-only date (hydration-safe): a non-breaking space holds the line's height
                during SSR/hydration so the header never shifts when the date fills in. */}
            <p className="text-xs text-gray-500" data-testid="admin-header-date">
              {todayLabel ?? ' '}
            </p>
          </div>

          <div className="flex items-center gap-3">
            {/* In-app bell (shared notifications module). Admin rows today: support-ticket
                assign / escalate / client-remarks events (SUPPORT-TICKETS.md). */}
            <NotificationBell tone="light" fallbackUrl={scratchOnlyPage ? SCRATCH_PORTAL_HOME : wheelOnlyPage ? WHEEL_PORTAL_PATH : '/admin/dashboard'} />

            {/* User menu */}
            <div className="relative">
              <button
                onClick={() => { setUserMenuOpen(!userMenuOpen); }}
                className="flex items-center gap-2 px-3 py-2 rounded-lg hover:bg-gray-100 transition-colors"
              >
                <div className="w-7 h-7 rounded-full bg-[var(--brand-primary)] flex items-center justify-center text-white text-xs font-bold">
                  {adminSession.name
                    .split(' ')
                    .map((w) => w[0])
                    .filter(Boolean)
                    .slice(0, 2)
                    .join('')
                    .toUpperCase() || 'A'}
                </div>
                <div className="text-left hidden sm:block">
                  <div className="text-xs font-semibold text-gray-800">{adminSession.name}</div>
                  <div className="text-xs text-gray-500">
                    {adminRoleLabel(adminSession.role)}
                  </div>
                </div>
                <ChevronDown className="w-3 h-3 text-gray-400" />
              </button>
              {userMenuOpen && (
                <div className="absolute right-0 top-11 w-44 bg-white rounded-xl shadow-lg border border-gray-200 z-50 py-1">
                  <a href="#" className="block px-4 py-2 text-xs text-gray-700 hover:bg-gray-50">Profile Settings</a>
                  <a href="#" className="block px-4 py-2 text-xs text-gray-700 hover:bg-gray-50">Change Password</a>
                  <hr className="my-1 border-gray-100" />
                  <button onClick={handleLogout} className="block w-full text-left px-4 py-2 text-xs text-red-600 hover:bg-red-50">Sign Out</button>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Page content */}
        <main className="flex-1 overflow-y-auto p-6 print:overflow-visible print:p-0">
          {/* No silent fallback (owner rule): when the flags read FAILS (network / 5xx) the nav is built from
              defaults, so say so. A 403 (a role that may not read the flags, e.g. MIS_USER) stays quiet. */}
          {/* Not on the scratch-only / wheel-only page: it has no loyalty menu for this banner to talk about. */}
          {featuresFailure === 'unavailable' && !onlyPage && (
            <div
              role="alert"
              data-testid="admin-features-error"
              className="mb-4 flex items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900 print:hidden"
            >
              <span>Couldn&apos;t load this client&apos;s settings — some menu items may be missing.</span>
              <button
                type="button"
                onClick={retryFeatures}
                className="ml-auto rounded-md border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium hover:bg-amber-100"
              >
                Retry
              </button>
            </div>
          )}
          {landing.status === 'failed' ? (
            <ScratchLandingFailed onRetry={landing.retry} detail={landing.error} />
          ) : landing.status === 'pending' ? (
            /* Lane B #3: no page until the landing check answers (no loyalty flash for a scratch-only user). */
            <ScratchLandingPending />
          ) : mustRedirectToScratch ? (
            <ScratchRedirecting />
          ) : mustRedirectToWheel ? (
            <WheelRedirecting />
          ) : (
            /* RBAC Option-X P6: a GIFSY_STAFF landing on a route their role lacks sees a
               clear AccessDenied message instead of a raw 403. INERT for every other role. */
            <>
              {(scratchOnlyPage || mixedBackLink) && <BackToScratchCards />}
              {wheelOnlyPage && <BackToWheel />}
              <ScratchOnlyAdminPageContext.Provider value={!!scratchOnlyPage}>
                <WheelOnlyAdminPageContext.Provider value={!!wheelOnlyPage}>
                  <AdminRouteGuard>{children}</AdminRouteGuard>
                </WheelOnlyAdminPageContext.Provider>
              </ScratchOnlyAdminPageContext.Provider>
            </>
          )}
          <SiteFooter />
        </main>
      </div>
      </div>
    </div>
  );
}
