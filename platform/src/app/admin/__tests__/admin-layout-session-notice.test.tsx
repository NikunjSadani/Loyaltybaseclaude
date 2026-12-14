/// <reference types="vitest/globals" />
/**
 * R5 #3: when another tab changes the stored user, the session-changed NOTICE must win — the admin shell's own
 * identity-driven reactions must never act first, not even for a single render:
 *   - the scratch-only redirect (a page allowed for the OLD role but not the new one → router.replace('/scratch/home'));
 *   - AdminRouteGuard's AccessDenied (a GIFSY_STAFF without the route's permission);
 *   - the un-assumed GIFSY_STAFF bounce to /gifsy.
 * REAL: RequireAuth, SessionChangeGate, admin-session, AdminRouteGuard. Permissions + landing are driven per test.
 * Run: npx vitest run src/app/admin/__tests__/admin-layout-session-notice.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';

const replace = vi.fn();
const pathRef = { current: '/admin/hierarchy' };
vi.mock('next/navigation', () => ({
  usePathname: () => pathRef.current,
  useRouter: () => ({ replace, push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
vi.mock('@/lib/auth-actions', () => ({ assumeTenantAction: vi.fn(), exitTenantAction: vi.fn(), logoutAction: vi.fn() }));
vi.mock('@/lib/pwa/push', () => ({ unsubscribeFromPush: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api: { get: vi.fn(() => new Promise(() => {})), put: vi.fn(), post: vi.fn() } }));
vi.mock('@/lib/tenant-features', async (orig) => {
  const actual = await orig<typeof import('@/lib/tenant-features')>();
  return { ...actual, useTenantFeatures: () => ({ features: actual.normalizeFeatures({}), loading: false }) };
});
vi.mock('@/lib/gifsy-settings', () => ({ useGifsySettings: () => ({ visibilityEnabled: false }) }));
vi.mock('@/lib/use-assumed-context', () => ({ useAssumedContext: () => ({ brand: null, assumed: false, ready: true }) }));
vi.mock('@/lib/off-portal-payments', () => ({ useOffPortalNavVisible: () => false }));
vi.mock('@/components/operator/operator-banner', () => ({ OperatorBanner: () => null }));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/components/exports/downloads-nav-badge', () => ({ DownloadsNavBadge: () => null }));
vi.mock('@/components/notifications/notification-bell', () => ({ NotificationBell: () => null }));
vi.mock('@/components/rbac/access-denied', () => ({
  AccessDenied: () => <p>ACCESS-DENIED</p>,
  PermissionsLoadError: () => <p>PERMISSIONS-ERROR</p>,
}));
// Permissions follow the LIVE stored user: a GIFSY_STAFF has none (so a gated route would show AccessDenied).
vi.mock('@/lib/use-permissions', async () => {
  const { getStoredUser } = await import('@/lib/auth-client');
  return {
    usePermissions: () => ({
      has: () => getStoredUser()?.role !== 'GIFSY_STAFF',
      ready: true,
      error: false,
      retry: () => {},
    }),
  };
});
// Landing answer per test: a scratch-only tenant (only CLIENT_ADMIN may open the hierarchy page there) or a plain one.
const scratchOnlyRef = { current: true };
vi.mock('@/lib/scratch-landing', async (orig) => ({
  ...(await orig<typeof import('@/lib/scratch-landing')>()),
  useScratchLanding: () => ({
    status: 'ready', scratchCards: scratchOnlyRef.current, scratchOnly: scratchOnlyRef.current,
    redirectToScratch: scratchOnlyRef.current, retry: () => {},
  }),
}));

import AdminLayout from '../layout';
import { __resetRequireAuthForTests } from '@/components/auth/require-auth';

const setUser = (u: object | null) => act(() => {
  if (u) localStorage.setItem('user', JSON.stringify(u));
  else localStorage.removeItem('user');
  window.dispatchEvent(new StorageEvent('storage', { key: 'user' }));
});

/** Records every text the document ever showed, so a one-render flash is caught too. */
function watchText() {
  const seen: string[] = [];
  const obs = new MutationObserver(() => seen.push(document.body.textContent ?? ''));
  obs.observe(document.body, { childList: true, subtree: true, characterData: true });
  return { seen, stop: () => obs.disconnect() };
}

beforeEach(() => {
  replace.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  __resetRequireAuthForTests();
});

describe('Admin shell — the session-changed notice wins over the shell\'s own reactions', () => {
  it('scratch-only tenant: CLIENT_ADMIN on the allowed hierarchy page → MIS_USER signs in elsewhere → notice, NO /scratch redirect', () => {
    pathRef.current = '/admin/hierarchy';
    scratchOnlyRef.current = true;
    localStorage.setItem('user', JSON.stringify({ id: 'c1', name: 'Client One', role: 'CLIENT_ADMIN', phone: '9' }));
    render(<AdminLayout><p>hierarchy page</p></AdminLayout>);
    expect(screen.getByText('hierarchy page')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
    setUser({ id: 'm1', name: 'Mis User', role: 'MIS_USER', phone: '8' });
    expect(screen.getByRole('heading', { name: 'Someone else is signed in' })).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled(); // the scratch-only redirect never ran for the new role
    expect(screen.queryByText('hierarchy page')).not.toBeInTheDocument();
  });

  it('AccessDenied never shows first: GIFSY_ADMIN on a gated page → GIFSY_STAFF signs in elsewhere → notice only', () => {
    pathRef.current = '/admin/fund';
    scratchOnlyRef.current = false;
    localStorage.setItem('user', JSON.stringify({ id: 'g1', name: 'Owner', role: 'GIFSY_ADMIN', phone: '9' }));
    render(<AdminLayout><p>fund page</p></AdminLayout>);
    expect(screen.getByText('fund page')).toBeInTheDocument();
    const w = watchText();
    setUser({ id: 's1', name: 'Staff One', role: 'GIFSY_STAFF', phone: '8' });
    w.stop();
    expect(screen.getByRole('heading', { name: 'Someone else is signed in' })).toBeInTheDocument();
    for (const text of w.seen) expect(text).not.toContain('ACCESS-DENIED');
    expect(screen.queryByText('ACCESS-DENIED')).not.toBeInTheDocument();
    expect(replace).not.toHaveBeenCalledWith('/gifsy'); // the un-assumed staff bounce never ran either
  });
});
