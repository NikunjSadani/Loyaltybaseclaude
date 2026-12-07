/**
 * /scratch portal nav (Phase 1a pages). Kept out of layout.tsx because a Next layout file may only export its
 * component + route config.
 *
 * Highlight rule (components/layout/sidebar.tsx + nav-bottom.tsx): an item is active on an exact match or on any path
 * under `href + '/'`. So no href may be a prefix of another item's section (owner 2026-11-30 Lane B #5): the tile Home
 * lives at `/scratch/home` and the Summary (the old dashboard) at `/scratch/dashboard` (a bare `/scratch` would light
 * up on every page), and Setup points at the `/scratch/setup` section root (which redirects to campaigns) so it stays
 * lit on outlets / clubs / templates too.
 *
 * Home (owner 2026-12-07 "best of both worlds"): `/scratch/home` is the landing for every role — big tiles, one per
 * screen the user has (same role gate + /me filtering as the menu), ordered by the role's most-used screens. The
 * old dashboard stays at `/scratch/dashboard`, labelled "Summary" in the menu (one label: the layout maps each item's
 * single `label`; the Home tile itself says "My summary" for SALES).
 */
import { House, LayoutDashboard, Share2, Ticket, ListChecks, Settings, Link2, FileSpreadsheet, BadgeCheck, Banknote, MoreHorizontal } from 'lucide-react';
import type { NavItem } from '@/components/layout/nav-bottom';
import { filterNavByMe, type ScratchMe, type ScratchNavKey, type ScratchViewerKind } from '@/lib/scratch/me';

export const SCRATCH_SALES_ROLES = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'];

/**
 * `roles` = the coarse role gate (before /scratch/me answers, and the backend's own role sets); `navKey` = the
 * per-user refinement from GET /scratch/me (`nav[navKey]` — e.g. no Allocate for a rep with nobody below them).
 */
export type ScratchNavItem = NavItem & { roles: 'all' | string[]; navKey?: ScratchNavKey };

// Path constants live in the hook-free ./scratch-paths (server redirect pages import them); re-exported here.
import { SCRATCH_HOME_PATH, SCRATCH_DASHBOARD_PATH, SCRATCH_SETUP_HOME } from './scratch-paths';
export { SCRATCH_HOME_PATH, SCRATCH_DASHBOARD_PATH, SCRATCH_SETUP_HOME };

export const SCRATCH_NAV: ScratchNavItem[] = [
  // Home: every role, no navKey (/me has no `home` key — filterNavByMe keeps it). Always first + always on the phone bar.
  { href: SCRATCH_HOME_PATH, label: 'Home', icon: House, roles: 'all' },
  { href: '/scratch/redeem', label: 'Redeem', icon: Ticket, roles: SCRATCH_SALES_ROLES, navKey: 'redeem' },
  { href: SCRATCH_DASHBOARD_PATH, label: 'Summary', icon: LayoutDashboard, roles: 'all', navKey: 'dashboard' },
  { href: '/scratch/allocate', label: 'Allocate', icon: Share2, roles: [...SCRATCH_SALES_ROLES, 'CLIENT_ADMIN', 'GIFSY_ADMIN'], navKey: 'allocate' },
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

/**
 * Each role's most-used screens, most used first. Used twice: the order of the Home tiles, and which screens the
 * phone bar keeps (the bar keeps Home + the first 3 the user actually has, shown in menu order).
 */
export const SCRATCH_ROLE_PRIORITY: Record<ScratchViewerKind, string[]> = {
  SALES: ['/scratch/redeem', '/scratch/allocate', SCRATCH_DASHBOARD_PATH, '/scratch/transactions', '/scratch/unclaimed', '/scratch/reports'],
  HO: ['/scratch/approvals', SCRATCH_DASHBOARD_PATH, '/scratch/transactions', '/scratch/unclaimed', '/scratch/allocate', '/scratch/reports'],
  GIFSY: [SCRATCH_DASHBOARD_PATH, '/scratch/transactions', '/scratch/approvals', '/scratch/payments', '/scratch/setup', '/scratch/unclaimed'],
  MIS: [SCRATCH_DASHBOARD_PATH, '/scratch/transactions', '/scratch/unclaimed', '/scratch/reports'],
};

/** The viewer kind for a role (the same split as the backend's /scratch/me `kind`). Pure. */
export const scratchKindOf = (role: string): ScratchViewerKind =>
  role === 'CLIENT_ADMIN' ? 'HO' : role === 'GIFSY_ADMIN' ? 'GIFSY' : role === 'MIS_USER' ? 'MIS' : 'SALES';

/** Rank of an item in the role's priority list; Home always first, unknown items after, in menu order. Pure. */
function rankIn<T extends NavItem>(items: T[], kind: ScratchViewerKind): (i: T) => number {
  const order = SCRATCH_ROLE_PRIORITY[kind];
  return (i: T) => {
    if (i.href === SCRATCH_HOME_PATH) return -1;
    const r = order.indexOf(i.href);
    return r < 0 ? order.length + items.indexOf(i) : r;
  };
}

/**
 * Split the user's (already filtered) menu for a phone: ≤ 5 entries ⇒ all on the bar; more ⇒ Home + the role's 3
 * most-used (shown in menu order) + "More", and `more` = the rest in menu order. Home is always on the bar. Pure.
 */
export function mobileNavSplit<T extends NavItem>(items: T[], role: string): { bar: NavItem[]; more: T[] } {
  if (items.length <= SCRATCH_BOTTOM_BAR_MAX) return { bar: items, more: [] };
  const rank = rankIn(items, scratchKindOf(role));
  const keep = new Set([...items].sort((a, b) => rank(a) - rank(b)).slice(0, SCRATCH_BOTTOM_BAR_MAX - 1));
  return { bar: [...items.filter((i) => keep.has(i)), SCRATCH_MORE_ITEM], more: items.filter((i) => !keep.has(i)) };
}

/**
 * The menu a user gets — the SAME steps as the /scratch layout: the role gate, then /scratch/me's per-user `nav`
 * (`me` null = /me failed → the role menu; the backend still refuses anything not allowed). Pure.
 */
export function scratchNavFor(role: string, me: ScratchMe | null): ScratchNavItem[] {
  const roleNav = SCRATCH_NAV.filter((n) => n.roles === 'all' || n.roles.includes(role));
  return filterNavByMe(roleNav, me);
}

/** The Home tiles: the user's menu minus Home itself, the role's most-used first. Pure. */
export function scratchHomeTiles(role: string, me: ScratchMe | null): ScratchNavItem[] {
  const items = scratchNavFor(role, me).filter((i) => i.href !== SCRATCH_HOME_PATH);
  const rank = rankIn(items, me?.kind ?? scratchKindOf(role));
  return [...items].sort((a, b) => rank(a) - rank(b));
}
