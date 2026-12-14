'use client';

import { useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  LayoutGrid, Users, Settings, Building2,
  LogOut, Globe, ShoppingBag,
  ShieldCheck, UserCog, Landmark, FolderDown, Ticket, Hourglass,
} from 'lucide-react';
import { RequireAuth } from '@/components/auth/require-auth';
import { SessionChangeGate } from '@/components/auth/session-changed-notice';
import { logout, PORTAL_ROLES, getStoredUser } from '@/lib/auth-client';
import { BrandSwitcher } from '@/components/operator/brand-switcher';
import { OperatorBanner } from '@/components/operator/operator-banner';
import { DownloadsNavBadge } from '@/components/exports/downloads-nav-badge';

const NAV = [
  { href: '/gifsy',               label: 'Overview',       icon: LayoutGrid  },
  { href: '/gifsy/clients',       label: 'Clients',        icon: Building2   },
  { href: '/gifsy/outlet-types',  label: 'Outlet Types',   icon: ShoppingBag },
  { href: '/gifsy/users',         label: 'Platform Users', icon: Users       },
  { href: '/gifsy/roles',         label: 'Roles',          icon: ShieldCheck },
  { href: '/gifsy/staff',         label: 'Staff',          icon: UserCog     },
  { href: '/gifsy/tds-statutory', label: 'TDS Statutory',  icon: Landmark    },
  // Held opening balances — vendor-migration closing balances parked until the outlet's wallet exists.
  { href: '/gifsy/held-opening-balances', label: 'Held Balances', icon: Hourglass },
  // Notification templates are per client: Clients → <client> → Notifications (moved 2026-11-28;
  // /gifsy/notification-templates now shows a "moved" note with a link per client).
  // Voucher Dispersal — platform-level Gifsy-owner tool (buy Hubble vouchers + WhatsApp them for an
  // uploaded list). Not tenant-scoped; owner-only like the rest of this nav (GIFSY_STAFF gets no nav),
  // and the pages are also guarded to ['GIFSY_ADMIN'] via gifsy/voucher-dispersal/layout.tsx.
  { href: '/gifsy/voucher-dispersal', label: 'Voucher Dispersal', icon: Ticket },
  { href: '/gifsy/downloads',     label: 'Downloads',      icon: FolderDown  },
  { href: '/gifsy/settings',      label: 'Settings',       icon: Settings    },
];

/**
 * The GIFSY_STAFF launchpad: a limited operator has no all-brands view — their entire
 * /gifsy surface is picking one granted brand to assume. The <BrandSwitcher panel>
 * renders the single / multiple / zero-brand cases.
 */
function StaffLaunchpad() {
  return (
    <div className="max-w-lg mx-auto space-y-6">
      <div>
        <h1 className="text-xl font-bold text-white">Choose a brand</h1>
        <p className="text-sm text-white/50 mt-0.5">
          Pick one of your assigned brands to start working in it.
        </p>
      </div>
      <BrandSwitcher variant="panel" />
    </div>
  );
}

/**
 * The whole console shell (sidebar nav, "Platform Admin"/"Staff Console" label, brand switcher) renders INSIDE
 * RequireAuth, so nothing role-dependent is drawn until the signed-in user is stored — a GIFSY_STAFF never sees the
 * owner nav while the session is checked or when the check fails. Meanwhile: a neutral outline (no items, no labels).
 */
export default function GifsyLayout({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuth allowedRoles={PORTAL_ROLES.gifsy} outline={(content) => <GifsyShellLoading>{content}</GifsyShellLoading>}>
      {/* Another tab of this browser signed out / signed in as someone else → a plain (dark) notice REPLACES shell +
          page — the role latched below can never outlive the sign-in it was read from. */}
      <SessionChangeGate tone="dark">
        <GifsyShell>{children}</GifsyShell>
      </SessionChangeGate>
    </RequireAuth>
  );
}

/** Neutral outline of the console while the user is resolved: no nav items, no role labels. */
function GifsyShellLoading({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex bg-gray-950 text-white" data-testid="gifsy-shell-loading">
      {/* Below md the outline drops its sidebar so the status / error card fits a 360 px screen. */}
      <aside className="hidden md:block w-56 shrink-0 border-r border-white/10" aria-hidden="true">
        <div className="px-5 py-5 flex items-center gap-2.5 border-b border-white/10">
          <div className="w-8 h-8 rounded-lg bg-white/10" />
          <div className="h-3 w-20 rounded bg-white/10" />
        </div>
        <div className="px-5 py-4 space-y-3">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="h-3 rounded bg-white/5" />
          ))}
        </div>
      </aside>
      <main className="flex-1 overflow-y-auto px-4 sm:px-6 py-6">
        {children}
      </main>
    </div>
  );
}

function GifsyShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  // Auth is an httpOnly cookie (AF-6); the NON-sensitive stored user carries the role. This shell only mounts INSIDE
  // RequireAuth — on the client, after the user is stored (never during SSR / hydration) — so the role is read on the
  // FIRST render: a GIFSY_STAFF never sees one frame of the owner nav or the owner-only children.
  const [role] = useState<string | null>(() => getStoredUser()?.role ?? null);
  const isStaff = role === 'GIFSY_STAFF';

  // Staff get NONE of the owner-only console nav — their only action here is picking a
  // brand to assume. The owner (GIFSY_ADMIN) keeps the full nav unchanged.
  const nav = isStaff ? [] : NAV;

  return (
    <div className="min-h-screen flex flex-col bg-gray-950 text-white">
      <OperatorBanner />
      <div className="flex flex-1 min-h-0">

      {/* Sidebar */}
      <aside className="w-56 shrink-0 flex flex-col border-r border-white/10">
        {/* Logo */}
        <div className="px-5 py-5 flex items-center gap-2.5 border-b border-white/10">
          <div className="w-8 h-8 rounded-lg bg-[var(--brand-primary)] flex items-center justify-center font-bold text-sm">G</div>
          <div>
            <p className="text-sm font-bold leading-none">Gifsy</p>
            <p className="text-[10px] text-white/40 mt-0.5">{isStaff ? 'Staff Console' : 'Platform Admin'}</p>
          </div>
        </div>

        {/* Nav */}
        <nav className="flex-1 px-3 py-4 space-y-0.5">
          {nav.map(({ href, label, icon: Icon }) => {
            const active = href === '/gifsy'
              ? pathname === '/gifsy'
              : pathname.startsWith(href);
            return (
              <Link key={href} href={href}
                className={`flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition-colors ${
                  active
                    ? 'bg-white/10 text-white font-medium'
                    : 'text-white/50 hover:text-white hover:bg-white/5'
                }`}>
                <Icon className="w-4 h-4 shrink-0" />
                {label}
                {href === '/gifsy/downloads' && <DownloadsNavBadge tone="gifsy" />}
              </Link>
            );
          })}
        </nav>

        {/* Footer */}
        <div className="px-3 py-4 border-t border-white/10 space-y-2">
          {/* Operator-context switcher — "Work in brand ▾" (A2/#51). Owner only: a staff
              uses the launchpad panel in the main area, so the footer menu is redundant. */}
          {!isStaff && <BrandSwitcher />}
          {!isStaff && (
            <Link href="/" target="_blank"
              className="flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm text-white/40 hover:text-white hover:bg-white/5 transition-colors">
              <Globe className="w-4 h-4" />
              Platform Home
            </Link>
          )}
          <button onClick={() => { void logout(); }} className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm text-white/40 hover:text-red-400 hover:bg-red-500/10 transition-colors">
            <LogOut className="w-4 h-4" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* Main content */}
      <main className="flex-1 overflow-auto bg-gray-950">
        <div className="max-w-6xl mx-auto px-6 py-6">
          {/* A GIFSY_STAFF only ever sees the brand-picker launchpad in /gifsy — never
              the owner-only console pages (which 403 for them anyway). */}
          {isStaff ? <StaffLaunchpad /> : children}
        </div>
      </main>
      </div>
    </div>
  );
}
