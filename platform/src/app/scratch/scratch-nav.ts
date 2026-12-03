/**
 * /scratch portal nav (Phase 1a pages). Kept out of layout.tsx because a Next layout file may only export its
 * component + route config.
 *
 * Highlight rule (components/layout/sidebar.tsx + nav-bottom.tsx): an item is active on an exact match or on any path
 * under `href + '/'`. So no href may be a prefix of another item's section (owner 2026-11-30 Lane B #5): the dashboard
 * lives at `/scratch/dashboard` (a bare `/scratch` would light up on every page), and Setup points at the
 * `/scratch/setup` section root (which redirects to campaigns) so it stays lit on outlets / clubs / templates too.
 */
import { LayoutDashboard, Share2, Ticket, ListChecks, Settings, Link2, FileSpreadsheet, BadgeCheck, Banknote, MoreHorizontal } from 'lucide-react';
import type { NavItem } from '@/components/layout/nav-bottom';
import type { ScratchNavKey } from '@/lib/scratch/me';

export const SCRATCH_SALES_ROLES = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'];

/**
 * `roles` = the coarse role gate (before /scratch/me answers, and the backend's own role sets); `navKey` = the
 * per-user refinement from GET /scratch/me (`nav[navKey]` — e.g. no Allocate for a rep with nobody below them).
 */
export type ScratchNavItem = NavItem & { roles: 'all' | string[]; navKey?: ScratchNavKey };

export const SCRATCH_DASHBOARD_PATH = '/scratch/dashboard';
export const SCRATCH_SETUP_HOME = '/scratch/setup/campaigns';

export const SCRATCH_NAV: ScratchNavItem[] = [
  { href: SCRATCH_DASHBOARD_PATH, label: 'Dashboard', icon: LayoutDashboard, roles: 'all', navKey: 'dashboard' },
  { href: '/scratch/allocate', label: 'Allocate', icon: Share2, roles: [...SCRATCH_SALES_ROLES, 'CLIENT_ADMIN', 'GIFSY_ADMIN'], navKey: 'allocate' },
  { href: '/scratch/redeem', label: 'Redeem', icon: Ticket, roles: SCRATCH_SALES_ROLES, navKey: 'redeem' },
  { href: '/scratch/transactions', label: 'Transactions', icon: ListChecks, roles: 'all', navKey: 'transactions' },
  // 1b B4 — every reader (SALES team-scoped; MIS view only — no resend).
  { href: '/scratch/unclaimed', label: 'Unclaimed', icon: Link2, roles: 'all', navKey: 'unclaimed' },
  // 1b B3 — the history Excel. /me narrows it to the roles that may download (HO / Gifsy / MIS / ZNM / NSM — OQ-19).
  { href: '/scratch/reports', label: 'Reports', icon: FileSpreadsheet, roles: 'all', navKey: 'reports' },
  // 1b B1 — HO + Gifsy only (the role gate is exact: no per-user refinement, so no navKey — filterNavByMe keeps it).
  { href: '/scratch/approvals', label: 'Approvals', icon: BadgeCheck, roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] },
  // 1b B2 — prize payments: Gifsy only (exact role gate, no navKey).
  { href: '/scratch/payments', label: 'Payments', icon: Banknote, roles: ['GIFSY_ADMIN'] },
  { href: '/scratch/setup', label: 'Setup', icon: Settings, roles: ['GIFSY_ADMIN'], navKey: 'setup' },
];

// ── Phone bottom bar (audit 2026-12-02): at most SCRATCH_BOTTOM_BAR_MAX entries ───────────────────────────────────
// The shared NavBottom is left untouched: when a role has more than 5 screens, the bar shows that role's 4 most-used
// (in menu order) + "More", and /scratch/more lists the rest. The desktop side menu always shows everything.

export const SCRATCH_MORE_PATH = '/scratch/more';
export const SCRATCH_BOTTOM_BAR_MAX = 5;
export const SCRATCH_MORE_ITEM: NavItem = { href: SCRATCH_MORE_PATH, label: 'More', icon: MoreHorizontal };

/** Each role's most-used screens, most used first (the bar keeps the first 4 that the user actually has). */
const MOBILE_PRIORITY: Record<'SALES' | 'HO' | 'GIFSY' | 'MIS', string[]> = {
  SALES: ['/scratch/redeem', '/scratch/allocate', SCRATCH_DASHBOARD_PATH, '/scratch/transactions', '/scratch/unclaimed', '/scratch/reports'],
  HO: [SCRATCH_DASHBOARD_PATH, '/scratch/approvals', '/scratch/transactions', '/scratch/unclaimed', '/scratch/allocate', '/scratch/reports'],
  GIFSY: [SCRATCH_DASHBOARD_PATH, '/scratch/transactions', '/scratch/approvals', '/scratch/payments', '/scratch/setup', '/scratch/unclaimed'],
  MIS: [SCRATCH_DASHBOARD_PATH, '/scratch/transactions', '/scratch/unclaimed', '/scratch/reports'],
};

const groupOf = (role: string): keyof typeof MOBILE_PRIORITY =>
  role === 'CLIENT_ADMIN' ? 'HO' : role === 'GIFSY_ADMIN' ? 'GIFSY' : role === 'MIS_USER' ? 'MIS' : 'SALES';

/**
 * Split the user's (already filtered) menu for a phone: ≤ 5 entries ⇒ all on the bar; more ⇒ the role's 4 most-used
 * (shown in menu order) + "More", and `more` = the rest in menu order. Pure.
 */
export function mobileNavSplit<T extends NavItem>(items: T[], role: string): { bar: NavItem[]; more: T[] } {
  if (items.length <= SCRATCH_BOTTOM_BAR_MAX) return { bar: items, more: [] };
  const order = MOBILE_PRIORITY[groupOf(role)];
  const rank = (i: T) => {
    const r = order.indexOf(i.href);
    return r < 0 ? order.length + items.indexOf(i) : r;
  };
  const keep = new Set([...items].sort((a, b) => rank(a) - rank(b)).slice(0, SCRATCH_BOTTOM_BAR_MAX - 1));
  return { bar: [...items.filter((i) => keep.has(i)), SCRATCH_MORE_ITEM], more: items.filter((i) => !keep.has(i)) };
}
