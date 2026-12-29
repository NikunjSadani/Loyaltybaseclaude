/**
 * The menu of the /wheel staff portal, for the side menu and the phone bottom bar. Add a screen by adding a line here;
 * `roles` limits it (for example ['GIFSY_ADMIN'] for setup). The backend re-checks every call. The phone bar has room for
 * five entries.
 */
import { BarChart3, ClipboardCheck, Home, Settings } from 'lucide-react';
import type { NavItem } from '@/components/layout/nav-bottom';
import { WHEEL_CLAIMS_PATH, WHEEL_HOME_PATH, WHEEL_RESULTS_PATH } from './wheel-paths';

const WHEEL_NAV: (NavItem & { roles: 'all' | readonly string[] })[] = [
  { href: WHEEL_HOME_PATH, label: 'Home', icon: Home, roles: 'all' },
  { href: WHEEL_RESULTS_PATH, label: 'Results', icon: BarChart3, roles: 'all' },
  { href: WHEEL_CLAIMS_PATH, label: 'Claims', icon: ClipboardCheck, roles: ['GIFSY_ADMIN'] },
  { href: '/wheel/setup', label: 'Setup', icon: Settings, roles: ['GIFSY_ADMIN'] },
];

export const wheelNavFor = (role: string): NavItem[] =>
  WHEEL_NAV.filter((n) => n.roles === 'all' || n.roles.includes(role)).map(({ href, label, icon }) => ({ href, label, icon }));
