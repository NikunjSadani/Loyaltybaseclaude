/// <reference types="vitest/globals" />
/**
 * Admin layout — scratch-card landing (design §7.3 M1, owner D25-1 + OQ-16). Uses the REAL useScratchLanding hook;
 * only the network (api-client) and session hooks are mocked.
 *   - flag-less tenant (Deoleo/Bajaj): "Loading…" until GET /api/scratch/landing answers false/false, then exactly
 *     the same menus + page (Lane B #3: the page is hidden until the answer — no loyalty flash);
 *   - scratch-only tenant: CLIENT_ADMIN / MIS_USER → router.replace('/scratch/dashboard'), never the loyalty menus or page;
 *   - GIFSY_ADMIN / GIFSY_STAFF: exempt (owner Lane B #1) — no landing request, page + full menus at once;
 *   - landing read keeps failing → "Couldn't load your workspace — Retry" screen, no menus, no page (everyone).
 * Run: npx vitest run src/app/admin/__tests__/admin-layout-scratch-landing.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

const replaceSpy = vi.fn();
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/dashboard',
  useRouter: () => ({ replace: replaceSpy, push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a), put: vi.fn() } }));
const featuresEndpoints: string[] = [];
vi.mock('@/lib/tenant-features', async (orig) => {
  const actual = await orig<typeof import('@/lib/tenant-features')>();
  return {
    ...actual,
    useTenantFeatures: (endpoint: string) => {
      featuresEndpoints.push(endpoint);
      return { features: actual.normalizeFeatures({}), loading: false };
    },
  };
});
const roleRef = { current: 'CLIENT_ADMIN' };
vi.mock('@/lib/admin-session', () => ({
  useAdminSession: () => ({
    role: roleRef.current, clientId: 't', name: 'Test', userId: 'u',
    canManageSchemes: roleRef.current === 'GIFSY_ADMIN' || roleRef.current === 'GIFSY_STAFF',
  }),
  adminRoleLabel: (r: string) => r,
}));
vi.mock('@/lib/gifsy-settings', () => ({ useGifsySettings: () => ({ visibilityEnabled: false }) }));
vi.mock('@/lib/off-portal-payments', () => ({ useOffPortalNavVisible: () => false }));
vi.mock('@/lib/use-assumed-context', () => ({ useAssumedContext: () => ({ brand: 'Pladis', assumed: true, ready: true }) }));
vi.mock('@/lib/auth-client', () => ({
  logout: vi.fn(),
  PORTAL_ROLES: { admin: ['GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_STAFF'] },
  getStoredUser: () => ({ role: roleRef.current }),
}));
vi.mock('@/components/operator/operator-banner', () => ({ OperatorBanner: () => null }));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/components/exports/downloads-nav-badge', () => ({ DownloadsNavBadge: () => null }));
vi.mock('@/components/notifications/notification-bell', () => ({ NotificationBell: () => null }));
vi.mock('@/components/rbac/admin-route-guard', () => ({
  AdminRouteGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/auth/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import AdminLayout from '../layout';

const ok = (data: unknown) => Promise.resolve({ success: true, data });
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
const page = () => <AdminLayout><div data-testid="page">loyalty page</div></AdminLayout>;
const landingCalls = () => apiGet.mock.calls.filter((c) => c[0] === '/api/scratch/landing').length;

beforeEach(() => {
  vi.useFakeTimers();
  apiGet.mockReset();
  replaceSpy.mockClear();
  featuresEndpoints.length = 0;
  roleRef.current = 'CLIENT_ADMIN';
});
afterEach(() => { vi.useRealTimers(); });

describe('Admin layout — scratch landing', () => {
  it('flag-less tenant (Deoleo/Bajaj): menus AND page hidden only until the answer, then the usual menus + page, no redirect', async () => {
    apiGet.mockImplementation(() => ok({ scratchCards: false, scratchOnly: false }));
    render(page());
    // before the answer (Lane B #3): shell + "Loading…", no menu, no page content
    expect(screen.queryByRole('link', { name: 'Overview' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(screen.getByTestId('scratch-landing-pending')).toBeInTheDocument();
    await flush();
    expect(screen.queryByTestId('scratch-landing-pending')).not.toBeInTheDocument();
    for (const label of ['Overview', 'Tickets', 'Banners', 'Reports', 'Downloads', 'Settings']) {
      expect(screen.getByRole('link', { name: label })).toBeInTheDocument();
    }
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(screen.queryByTestId('scratch-landing-failed')).not.toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(landingCalls()).toBe(1);
    // no "Scratch cards" menu entry, ever (owner — Phase 2)
    expect(screen.queryByText(/scratch/i)).not.toBeInTheDocument();
  });

  it('mixed tenant (scratchCards on, not scratch-only): usual menus, NO "Scratch cards" entry, no redirect', async () => {
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: false }));
    render(page());
    await flush();
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.queryByText(/scratch/i)).not.toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('while the answer is outstanding the page never renders (a slow request shows only "Loading…")', async () => {
    apiGet.mockImplementation(() => new Promise(() => {})); // never answers
    render(page());
    await flush();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Overview' })).not.toBeInTheDocument();
    expect(screen.getByTestId('scratch-landing-pending')).toBeInTheDocument();
  });

  it.each(['CLIENT_ADMIN', 'MIS_USER'])('scratch-only tenant, %s → /scratch/dashboard; never the loyalty menus or page', async (role) => {
    roleRef.current = role;
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
    render(page());
    // never a flash of the loyalty page before the answer either
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    await flush();
    expect(replaceSpy).toHaveBeenCalledWith('/scratch/dashboard');
    expect(screen.queryByRole('link', { name: 'Overview' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(screen.getByTestId('scratch-redirecting')).toBeInTheDocument();
    // MIS reads the scratch landing endpoint (the shared features read 403s for MIS and is not what decides this)
    expect(landingCalls()).toBe(1);
  });

  it.each(['GIFSY_ADMIN', 'GIFSY_STAFF'])('%s is exempt (owner Lane B #1): no landing request, page + full menus at once, no redirect', async (role) => {
    roleRef.current = role;
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
    render(page());
    // no waiting on any request: the page and menus are there right after mount, even for a scratch-only tenant
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.queryByTestId('scratch-landing-pending')).not.toBeInTheDocument();
    await flush();
    expect(landingCalls()).toBe(0);
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalledWith('/scratch/dashboard');
    expect(replaceSpy).not.toHaveBeenCalledWith('/scratch');
  });

  it('landing read keeps failing (any tenant) → Retry screen instead of menus + page; Retry recovers', async () => {
    apiGet.mockImplementation(() => Promise.resolve({ success: false, error: 'Bad Gateway', status: 502 }));
    render(page());
    await flush();
    expect(landingCalls()).toBe(3); // 1 try + 2 automatic retries
    expect(screen.getByTestId('scratch-landing-failed')).toHaveTextContent("Couldn't load your workspace");
    expect(screen.queryByRole('link', { name: 'Overview' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();

    apiGet.mockImplementation(() => ok({ scratchCards: false, scratchOnly: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flush();
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.getByTestId('page')).toBeInTheDocument();
  });

  it('the shared features read is unchanged (same endpoint as before)', async () => {
    apiGet.mockImplementation(() => ok({ scratchCards: false, scratchOnly: false }));
    render(page());
    await flush();
    expect(new Set(featuresEndpoints)).toEqual(new Set(['/api/admin/settings/features']));
  });
});
