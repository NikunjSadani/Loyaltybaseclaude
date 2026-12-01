/**
 * /scratch portal nav (Phase 1a pages). Kept out of layout.tsx because a Next layout file may only export its
 * component + route config.
 *
 * Highlight rule (components/layout/sidebar.tsx + nav-bottom.tsx): an item is active on an exact match or on any path
 * under `href + '/'`. So no href may be a prefix of another item's section (owner 2026-11-30 Lane B #5): the dashboard
 * lives at `/scratch/dashboard` (a bare `/scratch` would light up on every page), and Setup points at the
 * `/scratch/setup` section root (which redirects to campaigns) so it stays lit on outlets / clubs / templates too.
 */
import { LayoutDashboard, Share2, Ticket, ListChecks, Settings } from 'lucide-react';
import type { NavItem } from '@/components/layout/nav-bottom';
import type { ScratchNavKey } from '@/lib/scratch/me';

export const SCRATCH_SALES_ROLES = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'];

/**
 * `roles` = the coarse role gate (before /scratch/me answers, and the backend's own role sets); `navKey` = the
 * per-user refinement from GET /scratch/me (`nav[navKey]` — e.g. no Allocate for a rep with nobody below them).
 */
export type ScratchNavItem = NavItem & { roles: 'all' | string[]; navKey: ScratchNavKey };

export const SCRATCH_DASHBOARD_PATH = '/scratch/dashboard';
export const SCRATCH_SETUP_HOME = '/scratch/setup/campaigns';

export const SCRATCH_NAV: ScratchNavItem[] = [
  { href: SCRATCH_DASHBOARD_PATH, label: 'Dashboard', icon: LayoutDashboard, roles: 'all', navKey: 'dashboard' },
  { href: '/scratch/allocate', label: 'Allocate', icon: Share2, roles: [...SCRATCH_SALES_ROLES, 'CLIENT_ADMIN', 'GIFSY_ADMIN'], navKey: 'allocate' },
  { href: '/scratch/redeem', label: 'Redeem', icon: Ticket, roles: SCRATCH_SALES_ROLES, navKey: 'redeem' },
  { href: '/scratch/transactions', label: 'Transactions', icon: ListChecks, roles: 'all', navKey: 'transactions' },
  { href: '/scratch/setup', label: 'Setup', icon: Settings, roles: ['GIFSY_ADMIN'], navKey: 'setup' },
];
