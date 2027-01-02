/// <reference types="vitest/globals" />
/**
 * Admin layout — scratch-card access additions (owner 2026-12-07). Uses the REAL useScratchLanding hook + the real
 * scratchOnlyAdminPage rule; only the network (api-client), the features read and the session hooks are mocked.
 *   1. GIFSY_ADMIN assumed into a tenant with `scratchCards` on → a "Scratch cards" item linking to /scratch/home. The
 *      flag comes from the features read the layout already makes — NO landing request for Gifsy, ever. Not assumed,
 *      GIFSY_STAFF, flag off or features read failed → no item.
 *   2. Scratch-only tenant's CLIENT_ADMIN may open /admin/hierarchy (only that page): no loyalty sidebar, a "Back to
 *      scratch cards" link; every other /admin page (and MIS_USER on hierarchy) still goes to /scratch/home.
 *   No-op proof for a Deoleo-like tenant (flags off): same requests, same menu, same page, no back link, no redirect.
 * Run: npx vitest run src/app/admin/__tests__/admin-layout-scratch-access.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, within } from '@testing-library/react';

const replaceSpy = vi.fn();
const pathRef = { current: '/admin/dashboard' };
vi.mock('next/navigation', () => ({
  usePathname: () => pathRef.current,
  useRouter: () => ({ replace: replaceSpy, push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a), put: vi.fn() } }));
const featuresEndpoints: string[] = [];
const featuresRef: { current: Record<string, unknown> | null } = { current: {} }; // null = the read failed
vi.mock('@/lib/tenant-features', async (orig) => {
  const actual = await orig<typeof import('@/lib/tenant-features')>();
  return {
    ...actual,
    useTenantFeatures: (endpoint: string) => {
      featuresEndpoints.push(endpoint);
      return featuresRef.current === null
        ? { features: actual.normalizeFeatures({}), loading: false, error: true, failure: 'unavailable', retry: vi.fn() }
        : { features: actual.normalizeFeatures(featuresRef.current), loading: false, retry: vi.fn() };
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
const assumedRef = { current: true };
vi.mock('@/lib/use-assumed-context', () => ({
  useAssumedContext: () => ({ brand: assumedRef.current ? 'Brand' : null, assumed: assumedRef.current, ready: true }),
}));
vi.mock('@/lib/auth-client', () => ({
  logout: vi.fn(),
  PORTAL_ROLES: { admin: ['GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_STAFF'] },
  getStoredUser: () => ({ role: roleRef.current }),
}));
vi.mock('@/components/operator/operator-banner', () => ({ OperatorBanner: () => null }));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/components/exports/downloads-nav-badge', () => ({ DownloadsNavBadge: () => null }));
vi.mock('@/components/notifications/notification-bell', () => ({
  NotificationBell: ({ fallbackUrl }: { fallbackUrl: string }) => <span data-testid="bell" data-fallback={fallbackUrl} />,
}));
vi.mock('@/components/rbac/admin-route-guard', () => ({
  AdminRouteGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/auth/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import AdminLayout from '../layout';
import { ADMIN_DOWNLOADS_PATH, scratchOnlyAdminPage, showMixedScratchBackLink, useScratchOnlyAdminPage } from '@/lib/scratch-landing';
import { DOWNLOADS_PAGE_HREF } from '@/lib/exports/download';

/** A page that reports what the layout told it (the hierarchy page's ← arrow reads the same context). */
function Probe() {
  return <div data-testid="page" data-scratch-only={String(useScratchOnlyAdminPage())}>admin page</div>;
}

const ok = (data: unknown) => Promise.resolve({ success: true, data });
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
const page = () => <AdminLayout><Probe /></AdminLayout>;
const landingCalls = () => apiGet.mock.calls.filter((c) => c[0] === '/api/scratch/landing').length;
/** The sidebar's labels in order (null when the sidebar is not rendered). */
const sidebarLabels = (container: HTMLElement) => {
  const aside = container.querySelector('aside');
  return aside ? within(aside).queryAllByRole('link').map((a) => a.textContent).concat(
    within(aside).queryAllByRole('button').map((b) => b.textContent),
  ) : null;
};

beforeEach(() => {
  vi.useFakeTimers();
  apiGet.mockReset();
  replaceSpy.mockClear();
  featuresEndpoints.length = 0;
  featuresRef.current = {};
  roleRef.current = 'CLIENT_ADMIN';
  assumedRef.current = true;
  pathRef.current = '/admin/dashboard';
  window.history.replaceState(null, '', '/');
});
afterEach(() => { vi.useRealTimers(); });

describe('scratchOnlyAdminPage (pure)', () => {
  it('only CLIENT_ADMIN, only /admin/hierarchy (exact or sub-path)', () => {
    expect(scratchOnlyAdminPage('/admin/hierarchy', 'CLIENT_ADMIN')).toEqual({ href: '/admin/hierarchy', label: 'Employee Hierarchy' });
    expect(scratchOnlyAdminPage('/admin/hierarchy/x', 'CLIENT_ADMIN')).not.toBeNull();
    expect(scratchOnlyAdminPage('/admin/hierarchyx', 'CLIENT_ADMIN')).toBeNull();
    expect(scratchOnlyAdminPage('/admin/users', 'CLIENT_ADMIN')).toBeNull();
    expect(scratchOnlyAdminPage('/admin/hierarchy', 'MIS_USER')).toBeNull();
    expect(scratchOnlyAdminPage('/admin/hierarchy', 'SALES_ISR')).toBeNull();
    expect(scratchOnlyAdminPage('/admin/hierarchy', undefined)).toBeNull();
    expect(scratchOnlyAdminPage(null, 'CLIENT_ADMIN')).toBeNull();
  });

  it('Downloads (2026-12-08): CLIENT_ADMIN only, exact or sub-path; the scratch screens link to the same path', () => {
    expect(scratchOnlyAdminPage('/admin/downloads', 'CLIENT_ADMIN')).toEqual({ href: '/admin/downloads', label: 'Downloads' });
    expect(scratchOnlyAdminPage('/admin/downloads/x', 'CLIENT_ADMIN')).not.toBeNull();
    expect(scratchOnlyAdminPage('/admin/downloadsx', 'CLIENT_ADMIN')).toBeNull();
    expect(scratchOnlyAdminPage('/admin/downloads', 'MIS_USER')).toBeNull();
    expect(scratchOnlyAdminPage('/admin/downloads', 'SALES_ASM')).toBeNull();
    expect(DOWNLOADS_PAGE_HREF).toBe(ADMIN_DOWNLOADS_PATH);
  });
});

describe('Scratch-only CLIENT_ADMIN → Employee Hierarchy only', () => {
  it('/admin/hierarchy opens: page shown, NO loyalty sidebar, a "Back to scratch cards" link, no redirect', async () => {
    pathRef.current = '/admin/hierarchy';
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
    const { container } = render(page());
    expect(screen.queryByTestId('page')).not.toBeInTheDocument(); // still fail-closed until the answer
    await flush();
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(container.querySelector('aside')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Overview' })).not.toBeInTheDocument();
    expect(screen.getByTestId('back-to-scratch')).toHaveAttribute('href', '/scratch/home');
    expect(screen.getByTestId('back-to-scratch')).toHaveTextContent('Back to scratch cards');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Employee Hierarchy');
    expect(screen.queryByTestId('scratch-redirecting')).not.toBeInTheDocument();
    expect(landingCalls()).toBe(1);
  });

  it.each(['/admin/dashboard', '/admin/users', '/admin/settings', '/admin/hierarchyx'])(
    '%s still goes to /scratch/home (no page, no menus)',
    async (path) => {
      pathRef.current = path;
      apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
      render(page());
      await flush();
      expect(replaceSpy).toHaveBeenCalledWith('/scratch/home');
      expect(screen.queryByTestId('page')).not.toBeInTheDocument();
      expect(screen.getByTestId('scratch-redirecting')).toBeInTheDocument();
      expect(screen.queryByTestId('back-to-scratch')).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Overview' })).not.toBeInTheDocument();
    },
  );

  it('/admin/downloads opens the same way (no loyalty sidebar, "Back to scratch cards", title "Downloads")', async () => {
    pathRef.current = '/admin/downloads';
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
    const { container } = render(page());
    await flush();
    expect(screen.getByTestId('page')).toHaveAttribute('data-scratch-only', 'true');
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(container.querySelector('aside')).toBeNull();
    expect(screen.getByTestId('back-to-scratch')).toHaveAttribute('href', '/scratch/home');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Downloads');
    expect(screen.getByTestId('bell')).toHaveAttribute('data-fallback', '/scratch/home');
  });

  it('MIS_USER on /admin/downloads is still sent to /scratch/home (client admin only)', async () => {
    roleRef.current = 'MIS_USER';
    pathRef.current = '/admin/downloads';
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
    render(page());
    await flush();
    expect(replaceSpy).toHaveBeenCalledWith('/scratch/home');
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
  });

  it('MIS_USER on /admin/hierarchy is still sent to /scratch/home (client admin only)', async () => {
    roleRef.current = 'MIS_USER';
    pathRef.current = '/admin/hierarchy';
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
    render(page());
    await flush();
    expect(replaceSpy).toHaveBeenCalledWith('/scratch/home');
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
  });

  it('leaving the hierarchy page for another /admin page (layout stays mounted) redirects then', async () => {
    pathRef.current = '/admin/hierarchy';
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
    const { rerender } = render(page());
    await flush();
    expect(replaceSpy).not.toHaveBeenCalled();
    pathRef.current = '/admin/dashboard';
    rerender(page());
    await flush();
    expect(replaceSpy).toHaveBeenCalledWith('/scratch/home');
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
  });
});

describe('Deoleo-like tenant (no scratch flags) — unchanged', () => {
  it.each(['/admin/hierarchy', '/admin/dashboard', '/admin/downloads'])('CLIENT_ADMIN on %s: usual sidebar + page, no back link, no redirect, one landing read', async (path) => {
    pathRef.current = path;
    apiGet.mockImplementation(() => ok({ scratchCards: false, scratchOnly: false }));
    const { container } = render(page());
    await flush();
    expect(container.querySelector('aside')).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(screen.queryByTestId('back-to-scratch')).not.toBeInTheDocument();
    expect(screen.queryByText(/scratch/i)).not.toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(landingCalls()).toBe(1);
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(new Set(featuresEndpoints)).toEqual(new Set(['/api/admin/settings/features']));
  });

  it('GIFSY_ADMIN assumed into it: no landing request, no "Scratch cards" item; menu = the scratch-tenant menu minus only that item', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    featuresRef.current = { scratchCards: true };
    const scratch = render(page());
    await flush();
    const withLink = sidebarLabels(scratch.container)!;
    scratch.unmount();

    featuresRef.current = {}; // Deoleo-like: no scratch flags
    const deoleo = render(page());
    await flush();
    const plain = sidebarLabels(deoleo.container)!;
    expect(plain).not.toContain('Scratch cards');
    expect(withLink).toContain('Scratch cards');
    expect(withLink.filter((l) => l !== 'Scratch cards')).toEqual(plain);
    expect(screen.queryByText(/scratch/i)).not.toBeInTheDocument();
    expect(apiGet).not.toHaveBeenCalled(); // no new request for Gifsy, in either tenant
    expect(new Set(featuresEndpoints)).toEqual(new Set(['/api/admin/settings/features']));
  });
});

describe('Gifsy admin → "Scratch cards" link', () => {
  it('assumed into a tenant with scratchCards on → item links to /scratch/home; page + menus at once, no landing request', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    featuresRef.current = { scratchCards: true, scratchOnly: true };
    render(page());
    // never blocked: page + menus right after mount
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument();
    await flush();
    expect(screen.getByRole('link', { name: 'Scratch cards' })).toHaveAttribute('href', '/scratch/home');
    expect(landingCalls()).toBe(0);
    expect(apiGet).not.toHaveBeenCalled();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('mixed tenant (scratchCards on, not scratch-only) assumed → item shown too', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    featuresRef.current = { scratchCards: true };
    render(page());
    await flush();
    expect(screen.getByRole('link', { name: 'Scratch cards' })).toBeInTheDocument();
  });

  it('NOT assumed → no item and no request (even if the platform tenant had the flag)', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    assumedRef.current = false;
    featuresRef.current = { scratchCards: true };
    render(page());
    await flush();
    expect(screen.queryByRole('link', { name: 'Scratch cards' })).not.toBeInTheDocument();
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('features read failed → no item (the existing settings banner is the only notice; no new error)', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    featuresRef.current = null;
    render(page());
    await flush();
    expect(screen.queryByRole('link', { name: 'Scratch cards' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument();
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('GIFSY_STAFF assumed → no item (the /scratch portal refuses GIFSY_STAFF — no dead link)', async () => {
    roleRef.current = 'GIFSY_STAFF';
    featuresRef.current = { scratchCards: true };
    render(page());
    await flush();
    expect(screen.queryByRole('link', { name: 'Scratch cards' })).not.toBeInTheDocument();
  });

  it('CLIENT_ADMIN of a mixed tenant (scratchCards on) → no item (Gifsy only)', async () => {
    featuresRef.current = { scratchCards: true };
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: false }));
    render(page());
    await flush();
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Scratch cards' })).not.toBeInTheDocument();
  });
});

describe('Scratch-only hierarchy page — arrow, bell, banner (audit fixes)', () => {
  it('scratch-only: the page is told (its ← arrow goes to /scratch/home), the bell falls back to /scratch/home, no "menu items may be missing" banner', async () => {
    pathRef.current = '/admin/hierarchy';
    featuresRef.current = null; // the features read failed
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
    render(page());
    await flush();
    expect(screen.getByTestId('page')).toHaveAttribute('data-scratch-only', 'true');
    expect(screen.getByTestId('bell')).toHaveAttribute('data-fallback', '/scratch/home');
    expect(screen.queryByTestId('admin-features-error')).not.toBeInTheDocument();
  });

  it.each([
    ['Deoleo-like CLIENT_ADMIN', 'CLIENT_ADMIN', { scratchCards: false, scratchOnly: false }],
    ['mixed-tenant CLIENT_ADMIN', 'CLIENT_ADMIN', { scratchCards: true, scratchOnly: false }],
    ['MIS_USER of a Deoleo-like tenant', 'MIS_USER', { scratchCards: false, scratchOnly: false }],
  ])('no-op for %s on /admin/hierarchy: page not told, bell → /admin/dashboard, the banner still shows on a failed read', async (_n, role, flags) => {
    roleRef.current = role;
    pathRef.current = '/admin/hierarchy';
    featuresRef.current = null;
    apiGet.mockImplementation(() => ok(flags));
    render(page());
    await flush();
    expect(screen.getByTestId('page')).toHaveAttribute('data-scratch-only', 'false');
    expect(screen.getByTestId('bell')).toHaveAttribute('data-fallback', '/admin/dashboard');
    expect(screen.getByTestId('admin-features-error')).toBeInTheDocument();
    expect(screen.queryByTestId('back-to-scratch')).not.toBeInTheDocument();
  });

  it('no-op for Gifsy (exempt): page not told, bell → /admin/dashboard', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    pathRef.current = '/admin/hierarchy';
    render(page());
    await flush();
    expect(screen.getByTestId('page')).toHaveAttribute('data-scratch-only', 'false');
    expect(screen.getByTestId('bell')).toHaveAttribute('data-fallback', '/admin/dashboard');
  });
});

describe('Spin the Wheel in the admin portal', () => {
  const WHEEL_ONLY = { scratchCards: false, scratchOnly: false, spinWheel: true, spinOnly: true };
  const wheelLink = () => screen.queryByRole('link', { name: 'Spin the Wheel' });

  it.each(['CLIENT_ADMIN', 'MIS_USER'])('%s, wheel on: the usual menu plus one "Spin the Wheel" item', async (role) => {
    roleRef.current = role;
    apiGet.mockImplementation(() => ok({ scratchCards: false, scratchOnly: false }));
    const off = render(page());
    await flush();
    const plain = sidebarLabels(off.container)!;
    expect(plain).not.toContain('Spin the Wheel');
    off.unmount();
    apiGet.mockImplementation(() => ok({ scratchCards: false, scratchOnly: false, spinWheel: true, spinOnly: false }));
    const on = render(page());
    await flush();
    expect(wheelLink()).toHaveAttribute('href', '/wheel');
    expect(sidebarLabels(on.container)!.filter((l) => l !== 'Spin the Wheel')).toEqual(plain);
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it.each([
    // [role, assumed, switch, shown]
    ['GIFSY_ADMIN', true, true, true],
    ['GIFSY_ADMIN', true, false, false],
    ['GIFSY_ADMIN', false, true, false],
    ['GIFSY_STAFF', true, true, false],
  ])('%s (assumed: %s, wheel: %s) → item shown: %s; no landing request', async (role, assumed, spinWheel, shown) => {
    roleRef.current = role;
    assumedRef.current = assumed;
    featuresRef.current = { spinWheel };
    render(page());
    await flush();
    expect(wheelLink() !== null).toBe(shown);
    expect(apiGet).not.toHaveBeenCalled();
  });

  it.each([['CLIENT_ADMIN', '/admin/dashboard'], ['MIS_USER', '/admin/dashboard'], ['MIS_USER', '/admin/hierarchy']])(
    'wheel-only client, %s on %s → /wheel; no menus, no page', async (role, path) => {
      roleRef.current = role;
      pathRef.current = path;
      apiGet.mockImplementation(() => ok(WHEEL_ONLY));
      render(page());
      await flush();
      expect(replaceSpy.mock.calls).toEqual([['/wheel']]);
      expect(screen.queryByTestId('page')).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Overview' })).not.toBeInTheDocument();
      expect(screen.getByTestId('wheel-redirecting')).toBeInTheDocument();
    });

  it.each(['/admin/hierarchy', '/admin/downloads'])('wheel-only CLIENT_ADMIN on %s: page without the sidebar, way back to /wheel', async (path) => {
    pathRef.current = path;
    featuresRef.current = null; // a failed features read says nothing here: there is no menu
    apiGet.mockImplementation(() => ok(WHEEL_ONLY));
    const { container } = render(page());
    await flush();
    expect(screen.getByTestId('page')).toHaveAttribute('data-scratch-only', 'false');
    expect(container.querySelector('aside')).toBeNull();
    expect(screen.getByTestId('back-to-wheel')).toHaveAttribute('href', '/wheel');
    expect(screen.getByTestId('bell')).toHaveAttribute('data-fallback', '/wheel');
    expect(screen.queryByText(/scratch/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-features-error')).not.toBeInTheDocument();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('scratch-only + wheel → still /scratch/home only', async () => {
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true, spinWheel: true, spinOnly: false }));
    render(page());
    await flush();
    expect(replaceSpy.mock.calls).toEqual([['/scratch/home']]);
  });
});

describe('Mixed tenant (scratch cards on, not scratch-only) — way back from the scratch menu', () => {
  it('CLIENT_ADMIN arriving at /admin/hierarchy?from=scratch: full admin menus AND "← Back to scratch cards"', async () => {
    pathRef.current = '/admin/hierarchy';
    window.history.replaceState(null, '', '/admin/hierarchy?from=scratch');
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: false }));
    const { container } = render(page());
    await flush();
    expect(container.querySelector('aside')).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.getByTestId('back-to-scratch')).toHaveAttribute('href', '/scratch/home');
    expect(screen.getByTestId('page')).toHaveAttribute('data-scratch-only', 'false');
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('same tenant without ?from=scratch (opened from the admin menu) → no back link', async () => {
    pathRef.current = '/admin/hierarchy';
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: false }));
    render(page());
    await flush();
    expect(screen.queryByTestId('back-to-scratch')).not.toBeInTheDocument();
  });

  it('Deoleo-like tenant with a typed ?from=scratch → still no back link (needs scratchCards on)', async () => {
    pathRef.current = '/admin/hierarchy';
    window.history.replaceState(null, '', '/admin/hierarchy?from=scratch');
    apiGet.mockImplementation(() => ok({ scratchCards: false, scratchOnly: false }));
    render(page());
    await flush();
    expect(screen.queryByTestId('back-to-scratch')).not.toBeInTheDocument();
    expect(screen.queryByText(/scratch/i)).not.toBeInTheDocument();
  });

  it('Gifsy with ?from=scratch → no back link (it has the "Scratch cards" menu item instead)', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    pathRef.current = '/admin/hierarchy';
    window.history.replaceState(null, '', '/admin/hierarchy?from=scratch');
    featuresRef.current = { scratchCards: true };
    render(page());
    await flush();
    expect(screen.queryByTestId('back-to-scratch')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Scratch cards' })).toBeInTheDocument();
  });

  it('showMixedScratchBackLink (pure): only hierarchy + downloads, only from=scratch, only scratchCards on and not redirected', () => {
    const ready = { status: 'ready', scratchCards: true, redirectToScratch: false };
    expect(showMixedScratchBackLink({ pathname: '/admin/hierarchy', search: '?from=scratch', landing: ready })).toBe(true);
    // 2026-12-08: the scratch menu's Downloads item opens /admin/downloads?from=scratch — same way back.
    expect(showMixedScratchBackLink({ pathname: '/admin/downloads', search: '?from=scratch', landing: ready })).toBe(true);
    expect(showMixedScratchBackLink({ pathname: '/admin/downloads', search: '', landing: ready })).toBe(false);
    expect(showMixedScratchBackLink({ pathname: '/admin/downloads', search: '?from=scratch', landing: { ...ready, scratchCards: false } })).toBe(false);
    expect(showMixedScratchBackLink({ pathname: '/admin/downloadsx', search: '?from=scratch', landing: ready })).toBe(false);
    expect(showMixedScratchBackLink({ pathname: '/admin/users', search: '?from=scratch', landing: ready })).toBe(false);
    expect(showMixedScratchBackLink({ pathname: '/admin/hierarchy', search: '', landing: ready })).toBe(false);
    expect(showMixedScratchBackLink({ pathname: '/admin/hierarchy', search: '?from=scratch', landing: { ...ready, scratchCards: false } })).toBe(false);
    expect(showMixedScratchBackLink({ pathname: '/admin/hierarchy', search: '?from=scratch', landing: { status: 'pending', redirectToScratch: false } })).toBe(false);
  });
});
