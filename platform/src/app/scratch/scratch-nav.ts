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
import { House, LayoutDashboard, Share2, Ticket, ListChecks, Settings, Link2, FileSpreadsheet, BadgeCheck, Banknote, MoreHorizontal, Store, Network, History, UserCheck, FolderDown, LogIn } from 'lucide-react';
import type { NavItem } from '@/components/layout/nav-bottom';
import { filterNavByMe, type ScratchMe, type ScratchNavKey, type ScratchViewerKind } from '@/lib/scratch/me';

export const SCRATCH_SALES_ROLES = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'];
/**
 * ZTMSE phase 1 (owner 2026-12-10): the zonal admin login — a ZNM-like viewer of its zone that gives / takes back
 * cards in it. Gets Home, Summary, Allocate, Transactions, Unclaimed (view only), Reports and Card history; NEVER
 * Redeem, Approvals, Payments, Setup or the head-office pages. /me (kind SALES + nav) refines it like any sales user.
 */
export const SCRATCH_ZONAL_ROLE = 'ZONAL_ADMIN';

/** Owner 2026-12-07 — the "Approver access" screen (which MIS users may approve). Not a prefix of /scratch/approvals. */
export const SCRATCH_APPROVERS_PATH = '/scratch/approvers';

/** Owner 2026-12-09 — "Login history" (who signed in when, active days per month). HO + Gifsy only. */
export const SCRATCH_LOGIN_HISTORY_PATH = '/scratch/login-history';

/**
 * `roles` = the coarse role gate (before /scratch/me answers, and the backend's own role sets); `navKey` = the
 * per-user refinement from GET /scratch/me (`nav[navKey]` — e.g. no Allocate for a rep with nobody below them).
 * `grantRoles` = roles that get the item ONLY with a per-person grant /me must confirm (hidden for them if /me failed).
 */
export type ScratchNavItem = NavItem & { roles: 'all' | string[]; navKey?: ScratchNavKey; grantRoles?: string[] };

// Path constants live in the hook-free ./scratch-paths (server redirect pages import them); re-exported here.
import { SCRATCH_HOME_PATH, SCRATCH_DASHBOARD_PATH, SCRATCH_SETUP_HOME, SCRATCH_OUTLETS_PATH, ADMIN_HIERARCHY_PATH, ADMIN_HIERARCHY_FROM_SCRATCH, ADMIN_DOWNLOADS_FROM_SCRATCH } from './scratch-paths';
export { SCRATCH_HOME_PATH, SCRATCH_DASHBOARD_PATH, SCRATCH_SETUP_HOME, SCRATCH_OUTLETS_PATH, ADMIN_HIERARCHY_PATH, ADMIN_HIERARCHY_FROM_SCRATCH, ADMIN_DOWNLOADS_FROM_SCRATCH };

export const SCRATCH_NAV: ScratchNavItem[] = [
  // Home: every role, no navKey (/me has no `home` key — filterNavByMe keeps it). Always first + always on the phone bar.
  { href: SCRATCH_HOME_PATH, label: 'Home', icon: House, roles: 'all' },
  { href: '/scratch/redeem', label: 'Redeem', icon: Ticket, roles: SCRATCH_SALES_ROLES, navKey: 'redeem' },
  { href: SCRATCH_DASHBOARD_PATH, label: 'Summary', icon: LayoutDashboard, roles: 'all', navKey: 'dashboard' },
  { href: '/scratch/allocate', label: 'Allocate', icon: Share2, roles: [...SCRATCH_SALES_ROLES, SCRATCH_ZONAL_ROLE, 'CLIENT_ADMIN', 'GIFSY_ADMIN'], navKey: 'allocate' },
  { href: '/scratch/transactions', label: 'Transactions', icon: ListChecks, roles: 'all', navKey: 'transactions' },
  // 1b B4 — every reader (SALES team-scoped; MIS view only — no resend).
  { href: '/scratch/unclaimed', label: 'Unclaimed', icon: Link2, roles: 'all', navKey: 'unclaimed' },
  // 1b B3 — the history Excel. /me narrows it to the roles that may download (HO / Gifsy / MIS / ZNM / NSM — OQ-19).
  { href: '/scratch/reports', label: 'Reports', icon: FileSpreadsheet, roles: 'all', navKey: 'reports' },
  // Card history (old app CardHistory.tsx; owner-approved): HO, Gifsy, MIS and sales MANAGERS — not SALES_ISR (old app:
  // not isr / vsr). /me `nav.cardHistory` hides it from a manager rung with nobody below them (no dead-end item; the
  // page + API still refuse them plainly). Own path — no other item's href is a prefix of it (highlight rule).
  {
    href: '/scratch/card-history',
    label: 'Card history',
    icon: History,
    roles: ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', SCRATCH_ZONAL_ROLE, 'CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER'],
    navKey: 'cardHistory',
  },
  // 1b B1 — HO + Gifsy, and an MIS user head office allowed to approve (owner 2026-12-07 "MIS user + approve right"):
  // /me `nav.approvals` is true for HO / Gifsy and for a granted MIS only, so an ungranted MIS never sees it (nor when
  // /me failed — grantRoles). The API re-checks the grant on every call.
  {
    href: '/scratch/approvals',
    label: 'Approvals',
    icon: BadgeCheck,
    roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN', 'MIS_USER'],
    navKey: 'approvals',
    grantRoles: ['MIS_USER'],
  },
  // Owner 2026-12-07 — "Approver access": head office (or Gifsy) chooses which MIS users may approve ("Can approve
  // scratch cards"). HO + Gifsy only (exact role gate, no navKey). Not a prefix of /scratch/approvals (highlight rule).
  { href: SCRATCH_APPROVERS_PATH, label: 'Approver access', icon: UserCheck, roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] },
  // Owner 2026-12-07 — head office maintains the campaign outlet list itself. CLIENT_ADMIN only (Gifsy reaches the same
  // page under Setup → Outlets). Own path, not under /scratch/setup (highlight rule — see scratch-paths.ts). Exact role
  // gate (the API: GIFSY_ADMIN + CLIENT_ADMIN, own tenant only), so no navKey.
  { href: SCRATCH_OUTLETS_PATH, label: 'Outlet list', icon: Store, roles: ['CLIENT_ADMIN'] },
  // Owner 2026-12-07 — the shared Employee Hierarchy admin page (outside /scratch). HO + Gifsy only (not MIS / SALES):
  // the hierarchy APIs are GIFSY_ADMIN + CLIENT_ADMIN. A scratch-only tenant's CLIENT_ADMIN gets it without the loyalty
  // menus (admin layout + lib/scratch-landing.tsx). `?from=scratch`: a CLIENT_ADMIN of a mixed tenant (scratch cards on,
  // not scratch-only) lands in the full admin — the admin layout then shows "← Back to scratch cards" on this page.
  { href: ADMIN_HIERARCHY_FROM_SCRATCH, label: 'Employee hierarchy', icon: Network, roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] },
  // Owner 2026-12-09 — "Login history": last sign-in, sign-ins and active days per person of the brand. Head office +
  // Gifsy only (exact role gate, no navKey — the API: CLIENT_ADMIN + assumed GIFSY_ADMIN); not MIS, not sales. Ranks after
  // the most-used screens, so it sits under "More" on the phone bar.
  { href: SCRATCH_LOGIN_HISTORY_PATH, label: 'Login history', icon: LogIn, roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] },
  // 1b B2 — prize payments: Gifsy only (exact role gate, no navKey).
  { href: '/scratch/payments', label: 'Payments', icon: Banknote, roles: ['GIFSY_ADMIN'] },
  { href: '/scratch/setup', label: 'Setup', icon: Settings, roles: ['GIFSY_ADMIN'], navKey: 'setup' },
  // 2026-12-08 — the shared Downloads page (outside /scratch): the bulk-allocation result and the payment-apply result
  // land there. CLIENT_ADMIN + GIFSY_ADMIN only — the roles that can really open it from every scratch tenant:
  //  - /admin is RequireAuth'd to PORTAL_ROLES.admin, so SALES_* would be refused (and they make no background files).
  //  - a scratch-only tenant's staff are sent back to /scratch/home from every /admin page except SCRATCH_ONLY_ADMIN_PAGES
  //    (lib/scratch-landing.tsx), which allows Downloads for CLIENT_ADMIN only — so MIS_USER would bounce there (and
  //    makes no background files in the portal). GIFSY_ADMIN is exempt from that redirect.
  // No navKey (/scratch/me has none for it — exact role gate). `?from=scratch`: on a mixed tenant the admin layout then
  // shows "← Back to scratch cards" (lib/scratch-landing.tsx showMixedScratchBackLink).
  { href: ADMIN_DOWNLOADS_FROM_SCRATCH, label: 'Downloads', icon: FolderDown, roles: ['CLIENT_ADMIN', 'GIFSY_ADMIN'] },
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
  // Approvals first for an MIS user head office allowed to approve (the only work they do); others never have it.
  MIS: ['/scratch/approvals', SCRATCH_DASHBOARD_PATH, '/scratch/transactions', '/scratch/unclaimed', '/scratch/reports'],
};

/** The viewer kind for a role (the same split as the backend's /scratch/me `kind` — the zonal admin reads as SALES). Pure. */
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
  return filterNavByMe(roleNav, me, role);
}

/** The Home tiles: the user's menu minus Home itself, the role's most-used first. Pure. */
export function scratchHomeTiles(role: string, me: ScratchMe | null): ScratchNavItem[] {
  const items = scratchNavFor(role, me).filter((i) => i.href !== SCRATCH_HOME_PATH);
  const rank = rankIn(items, me?.kind ?? scratchKindOf(role));
  return [...items].sort((a, b) => rank(a) - rank(b));
}
