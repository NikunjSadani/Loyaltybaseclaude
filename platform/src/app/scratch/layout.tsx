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
 * Nav (Phase 1a pages): Dashboard + Transactions for all; Allocate for SALES / HO / GIFSY; Redeem for SALES;
 * Setup for GIFSY_ADMIN. MIS_USER is read-only (OQ-10) — Dashboard + Transactions only. Phase 1b entries (Approvals,
 * Payments, Reports, Unclaimed) are added with their pages. Per-user refinements (e.g. Allocate only for a SALES user
 * with a downline, Redeem only while holding cards) need GET /api/scratch/me — the pages own that (WP-W7).
 *
 * Restyle (D24) hooks onto the `.scratch-theme` wrapper — no edits to components/ui/*.
 */

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { LayoutDashboard, Share2, Ticket, ListChecks, Settings, Loader2, Info } from 'lucide-react';
import { NavBottom } from '@/components/layout/nav-bottom';
import type { NavItem } from '@/components/layout/nav-bottom';
import { Sidebar } from '@/components/layout/sidebar';
import { SiteFooter } from '@/components/layout/site-footer';
import { RequireAuth } from '@/components/auth/require-auth';
import { PORTAL_ROLES, getRoleHome, getStoredUser, logout } from '@/lib/auth-client';
import { useClientConfig } from '@/lib/platform/client-config-context';
import { appDisplayName } from '@/lib/platform/app-display-name';
import { useScratchLanding, ScratchLandingFailed } from '@/lib/scratch-landing';

const SALES_ROLES = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'];

type ScratchNavItem = NavItem & { roles: 'all' | string[] };

const NAV: ScratchNavItem[] = [
  { href: '/scratch', label: 'Dashboard', icon: LayoutDashboard, roles: 'all' },
  { href: '/scratch/allocate', label: 'Allocate', icon: Share2, roles: [...SALES_ROLES, 'CLIENT_ADMIN', 'GIFSY_ADMIN'] },
  { href: '/scratch/redeem', label: 'Redeem', icon: Ticket, roles: SALES_ROLES },
  { href: '/scratch/transactions', label: 'Transactions', icon: ListChecks, roles: 'all' },
  { href: '/scratch/setup/campaigns', label: 'Setup', icon: Settings, roles: ['GIFSY_ADMIN'] },
];

const ROLE_LABEL: Record<string, string> = {
  CLIENT_ADMIN: 'Head office',
  MIS_USER: 'MIS (view only)',
  GIFSY_ADMIN: 'Gifsy admin',
};

export default function ScratchLayout({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuth allowedRoles={PORTAL_ROLES.scratch}>
      <ScratchShell>{children}</ScratchShell>
    </RequireAuth>
  );
}

function ScratchShell({ children }: { children: React.ReactNode }) {
  const clientConfig = useClientConfig();
  const clientName = appDisplayName(clientConfig.branding);
  // Every role needs the tenant flag here (GIFSY_ADMIN included) — no exemptions.
  const landing = useScratchLanding({ exemptRoles: [] });
  // Stored user is client-only: read after mount so SSR and hydration render the same thing.
  const [user, setUser] = useState<{ role?: string; name?: string } | null>(null);
  useEffect(() => {
    setUser(getStoredUser());
  }, []);

  const role = user?.role ?? '';
  const portalOpen = landing.status === 'ready' && landing.scratchCards;
  const nav: NavItem[] = portalOpen && role
    ? NAV.filter((n) => n.roles === 'all' || n.roles.includes(role)).map(({ href, label, icon }) => ({ href, label, icon }))
    : [];

  let body: React.ReactNode;
  if (landing.status === 'failed') {
    body = <ScratchLandingFailed onRetry={landing.retry} detail={landing.error} />;
  } else if (landing.status === 'pending') {
    body = (
      <div className="px-4 py-16 text-center text-sm text-gray-500" role="status">
        <Loader2 className="w-4 h-4 animate-spin inline mr-2" aria-hidden="true" />
        Loading scratch cards…
      </div>
    );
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
            className="inline-block mt-5 px-4 py-2 text-sm font-medium border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50"
          >
            Go to your home page
          </Link>
        </div>
      </div>
    );
  } else {
    body = children;
  }

  const roleLabel = ROLE_LABEL[role] ?? (SALES_ROLES.includes(role) ? 'Sales' : '');

  return (
    <div className="scratch-theme min-h-screen flex bg-gray-50">
      <Sidebar
        sections={[{ items: nav }]}
        onLogout={() => void logout()}
        userName={user?.name ?? ''}
        userRole={roleLabel}
        logoLabel={clientName}
        wordmarkWhiteUrl={clientConfig.branding.wordmarkWhiteUrl}
      />
      <div className="flex-1 flex flex-col min-h-screen min-w-0">
        <header className="sticky top-0 z-30">
          <div aria-hidden="true" style={{ height: 'env(safe-area-inset-top)', backgroundColor: 'var(--brand-primary)' }} />
          <div className="bg-white border-b border-gray-200 px-4 py-3 flex items-center justify-between gap-3 min-w-0">
            <div className="min-w-0">
              <p className="text-sm font-bold text-gray-900 leading-tight truncate">Scratch cards</p>
              <p className="text-xs text-gray-400 leading-tight truncate">{clientName}</p>
            </div>
          </div>
        </header>
        <main className="flex-1 pb-24 px-4 py-5 max-w-5xl mx-auto w-full">
          {body}
          <SiteFooter />
        </main>
      </div>
      {nav.length > 0 && <NavBottom items={nav} />}
    </div>
  );
}
