/// <reference types="vitest/globals" />
/**
 * /scratch staff portal shell (design §7.1, owner D25-1).
 *   - RequireAuth with PORTAL_ROLES.scratch (sales + CLIENT_ADMIN + MIS_USER + GIFSY_ADMIN; no GIFSY_STAFF — OQ-4);
 *   - nav per role (Phase 1a): Dashboard + Transactions for all; Allocate for SALES / HO / GIFSY; Redeem for SALES;
 *     Setup for GIFSY_ADMIN; MIS_USER read-only (Dashboard + Transactions only — OQ-10);
 *   - client branding (tenant name / wordmark) in the shell;
 *   - the tenant must have scratchCards ON (landing read, for every role incl. GIFSY_ADMIN) — otherwise a clear
 *     "not switched on" screen, never an empty portal; a failed read → Retry screen (fail closed);
 *   - WP-W7: GET /api/scratch/me refines the menu per user (e.g. no Allocate for a rep with nobody below); no menu
 *     until it answers; a failed /me → the role menu + a loud banner with Retry; /me is re-read on window focus
 *     (throttled 30 s) and a failed background re-read shows a loud "may be out of date" banner.
 * Run: npx vitest run src/app/scratch/__tests__/scratch-layout.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  usePathname: () => '/scratch',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
const apiGet = vi.fn();
vi.mock('@/lib/api-client', () => ({ api: { get: (...a: unknown[]) => apiGet(...a) } }));
const roleRef = { current: 'SALES_SO' };
const allowedRolesSeen: string[][] = [];
vi.mock('@/components/auth/require-auth', () => ({
  RequireAuth: ({ children, allowedRoles }: { children: React.ReactNode; allowedRoles?: string[] }) => {
    allowedRolesSeen.push(allowedRoles ?? []);
    return <>{children}</>;
  },
}));
vi.mock('@/lib/auth-client', async (orig) => {
  const actual = await orig<typeof import('@/lib/auth-client')>();
  return { ...actual, logout: vi.fn(), getStoredUser: () => ({ role: roleRef.current, name: 'Asha Rao' }) };
});
vi.mock('@/lib/platform/client-config-context', () => ({
  useClientConfig: () => ({ slug: 'pladis', branding: { appName: 'Pladis Rewards', wordmarkWhiteUrl: undefined } }),
}));
vi.mock('@/lib/platform/app-display-name', () => ({ appDisplayName: (b: { appName?: string }) => b.appName ?? 'App' }));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/components/layout/nav-bottom', () => ({
  NavBottom: ({ items }: { items: { label: string }[] }) => <nav data-testid="bottom-nav">{items.map((i) => i.label).join(',')}</nav>,
}));
vi.mock('@/components/layout/sidebar', () => ({
  Sidebar: ({ sections, logoLabel, userName }: { sections: { items: { label: string; href: string }[] }[]; logoLabel?: string; userName?: string }) => (
    <aside
      data-testid="sidebar"
      data-logo={logoLabel}
      data-user={userName}
      data-hrefs={sections.flatMap((s) => s.items).map((i) => i.href).join(',')}
    >
      {sections.flatMap((s) => s.items).map((i) => i.label).join(',')}
    </aside>
  ),
}));

import ScratchLayout from '../layout';
import { SCRATCH_NAV } from '../scratch-nav';
import { PORTAL_ROLES } from '@/lib/auth-client';

const ok = (data: unknown) => Promise.resolve({ success: true, data });
const ALL_NAV = { dashboard: true, allocate: true, redeem: true, transactions: true, unclaimed: true, reports: true, setup: true };
/** /api/scratch/me (fetched with global fetch via lib/fund `call`): a nav object, 'fail' or 'pending'. */
const meRef: { current: Record<string, boolean> | 'fail' | 'pending' } = { current: ALL_NAV };
const fetchMock = vi.fn(async (url: string) => {
  if (url !== '/api/scratch/me') throw new Error(`unexpected fetch ${url}`);
  if (meRef.current === 'pending') return new Promise(() => {});
  if (meRef.current === 'fail') return { ok: false, status: 502, json: async () => ({ success: false, error: 'Bad Gateway' }) };
  return { ok: true, status: 200, json: async () => ({ success: true, data: { role: roleRef.current, nav: meRef.current, campaigns: [] } }) };
});
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
const page = () => <ScratchLayout><div data-testid="page">scratch page</div></ScratchLayout>;

beforeEach(() => {
  vi.useFakeTimers();
  apiGet.mockReset();
  apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
  roleRef.current = 'SALES_SO';
  allowedRolesSeen.length = 0;
  meRef.current = ALL_NAV;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('/scratch layout', () => {
  it('guards with PORTAL_ROLES.scratch (no GIFSY_STAFF)', async () => {
    render(page());
    await flush();
    expect(allowedRolesSeen[0]).toEqual(PORTAL_ROLES.scratch);
    expect(allowedRolesSeen[0]).not.toContain('GIFSY_STAFF');
  });

  it.each([
    // [role, desktop side menu (everything), phone bottom bar (≤ 5: the role's 4 most-used + More)]
    ['SALES_SO', 'Dashboard,Allocate,Redeem,Transactions,Unclaimed,Reports', 'Dashboard,Allocate,Redeem,Transactions,More'],
    ['SALES_ISR', 'Dashboard,Allocate,Redeem,Transactions,Unclaimed,Reports', 'Dashboard,Allocate,Redeem,Transactions,More'],
    ['CLIENT_ADMIN', 'Dashboard,Allocate,Transactions,Unclaimed,Reports,Approvals', 'Dashboard,Transactions,Unclaimed,Approvals,More'],
    ['MIS_USER', 'Dashboard,Transactions,Unclaimed,Reports', 'Dashboard,Transactions,Unclaimed,Reports'],
    ['GIFSY_ADMIN', 'Dashboard,Allocate,Transactions,Unclaimed,Reports,Approvals,Payments,Setup', 'Dashboard,Transactions,Approvals,Payments,More'],
  ])('%s sees nav: %s (phone bar: %s)', async (role, nav, bar) => {
    roleRef.current = role;
    render(page());
    await flush();
    expect(screen.getByTestId('sidebar').textContent).toBe(nav);
    expect(screen.getByTestId('bottom-nav').textContent).toBe(bar);
    expect(screen.getByTestId('bottom-nav').textContent!.split(',').length).toBeLessThanOrEqual(5);
    expect(screen.getByTestId('page')).toBeInTheDocument();
  });

  it('phone "More" page lists exactly the entries that did not fit on the bar (HO)', async () => {
    roleRef.current = 'CLIENT_ADMIN';
    const { ScratchMoreMenu } = await import('../_components/scratch-more-nav');
    render(
      <ScratchLayout>
        <ScratchMoreMenu />
      </ScratchLayout>,
    );
    await flush();
    const list = screen.getByRole('list', { name: 'More screens' });
    expect(Array.from(list.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Allocate', '/scratch/allocate'],
      ['Reports', '/scratch/reports'],
    ]);
  });

  it('the phone bottom nav is mobile-only: wrapped in lg:hidden (the Sidebar is hidden lg:flex), so desktop shows only the side menu', async () => {
    roleRef.current = 'SALES_SO';
    render(page());
    await flush();
    const wrapper = screen.getByTestId('bottom-nav').parentElement!;
    expect(wrapper).toHaveAttribute('data-testid', 'scratch-bottom-nav-mobile');
    expect(wrapper.className.split(/\s+/)).toContain('lg:hidden');
  });

  it('/scratch/me refines the menu: a rep with nobody below gets no Allocate; no Excel rung ⇒ no Reports (OQ-19)', async () => {
    roleRef.current = 'SALES_ISR';
    meRef.current = { ...ALL_NAV, allocate: false, setup: false, reports: false };
    render(page());
    await flush();
    expect(fetchMock).toHaveBeenCalledWith('/api/scratch/me');
    expect(screen.getByTestId('sidebar').textContent).toBe('Dashboard,Redeem,Transactions,Unclaimed');
    expect(screen.getByTestId('bottom-nav').textContent).toBe('Dashboard,Redeem,Transactions,Unclaimed');
  });

  it('/me can only narrow the role menu, never widen it (MIS with a bogus allocate:true still gets no Allocate)', async () => {
    roleRef.current = 'MIS_USER';
    meRef.current = ALL_NAV;
    render(page());
    await flush();
    expect(screen.getByTestId('sidebar').textContent).toBe('Dashboard,Transactions,Unclaimed,Reports');
  });

  it('/me not answered yet → no menu items (no flash of a wrong item), page still shown', async () => {
    meRef.current = 'pending';
    render(page());
    await flush();
    expect(screen.getByTestId('sidebar').textContent).toBe('');
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
    expect(screen.getByTestId('page')).toBeInTheDocument();
  });

  it('/me fails → the role menu + a loud banner with Retry; Retry recovers', async () => {
    roleRef.current = 'SALES_ISR';
    meRef.current = 'fail';
    render(page());
    await flush();
    expect(screen.getByTestId('scratch-me-failed')).toHaveTextContent(/Couldn.t load your scratch-card profile \(Bad Gateway\)/);
    expect(screen.getByTestId('sidebar').textContent).toBe('Dashboard,Allocate,Redeem,Transactions,Unclaimed,Reports');
    meRef.current = { ...ALL_NAV, allocate: false };
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
    await flush();
    expect(screen.queryByTestId('scratch-me-failed')).not.toBeInTheDocument();
    expect(screen.getByTestId('sidebar').textContent).toBe('Dashboard,Redeem,Transactions,Unclaimed,Reports');
  });

  it('window focus (after 30 s) re-reads /me in the background: the menu updates; a failed re-read keeps the page + a loud "may be out of date" banner', async () => {
    roleRef.current = 'SALES_ISR';
    render(page());
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('sidebar').textContent).toBe('Dashboard,Allocate,Redeem,Transactions,Unclaimed,Reports');
    // within 30 s of the last read: focus does nothing
    act(() => { window.dispatchEvent(new Event('focus')); });
    await flush(); // also moves the clock 10 s
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    meRef.current = { ...ALL_NAV, allocate: false };
    act(() => { window.dispatchEvent(new Event('focus')); });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('sidebar').textContent).toBe('Dashboard,Redeem,Transactions,Unclaimed,Reports');
    expect(screen.getByTestId('page')).toBeInTheDocument();
    // a failed background re-read: old menu + page stay, loud banner with Retry
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    meRef.current = 'fail';
    act(() => { window.dispatchEvent(new Event('focus')); });
    await flush();
    expect(screen.getByTestId('scratch-me-stale')).toHaveTextContent(/Couldn.t refresh your campaigns \(Bad Gateway\)\. What you see may be out of date/);
    expect(screen.queryByTestId('scratch-me-failed')).not.toBeInTheDocument();
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar').textContent).toBe('Dashboard,Redeem,Transactions,Unclaimed,Reports');
    meRef.current = ALL_NAV;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flush();
    expect(screen.queryByTestId('scratch-me-stale')).not.toBeInTheDocument();
    expect(screen.getByTestId('sidebar').textContent).toBe('Dashboard,Allocate,Redeem,Transactions,Unclaimed,Reports');
  });

  it('nav links (Lane B #5): Dashboard is /scratch/dashboard, Setup is the /scratch/setup section', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    render(page());
    await flush();
    expect(screen.getByTestId('sidebar').getAttribute('data-hrefs')).toBe(
      '/scratch/dashboard,/scratch/allocate,/scratch/transactions,/scratch/unclaimed,/scratch/reports,/scratch/approvals,/scratch/payments,/scratch/setup',
    );
  });

  it.each([
    ['/scratch/dashboard', 'Dashboard'],
    ['/scratch/allocate', 'Allocate'],
    ['/scratch/redeem', 'Redeem'],
    ['/scratch/transactions', 'Transactions'],
    ['/scratch/unclaimed', 'Unclaimed'],
    ['/scratch/reports', 'Reports'],
    ['/scratch/approvals', 'Approvals'],
    ['/scratch/payments', 'Payments'],
    ['/scratch/setup/campaigns', 'Setup'],
    ['/scratch/setup/campaigns/c1', 'Setup'],
    ['/scratch/setup/outlets', 'Setup'],
    ['/scratch/setup/clubs/c1', 'Setup'],
    ['/scratch/setup/templates/c1', 'Setup'],
  ])('on %s exactly one item is highlighted: %s (the Sidebar / NavBottom rule)', (path, label) => {
    // Same rule as components/layout/sidebar.tsx + nav-bottom.tsx: exact match or `href + '/'` prefix.
    const active = SCRATCH_NAV.filter((n) => path === n.href || path.startsWith(n.href + '/')).map((n) => n.label);
    expect(active).toEqual([label]);
  });

  it('shows the client branding and the user', async () => {
    render(page());
    await flush();
    expect(screen.getByTestId('sidebar').getAttribute('data-logo')).toBe('Pladis Rewards');
    expect(screen.getByTestId('sidebar').getAttribute('data-user')).toBe('Asha Rao');
  });

  it('a Gifsy admin working inside a brand on the shared host sees the ASSUMED brand name, not the host brand', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    localStorage.setItem('assumedBrand', 'Pladis India');
    try {
      render(page());
      await flush();
      expect(screen.getByTestId('sidebar').getAttribute('data-logo')).toBe('Pladis India');
      expect(screen.getByText('Pladis India', { selector: 'header p' })).toBeInTheDocument();
      expect(screen.queryByText('Pladis Rewards')).not.toBeInTheDocument();
    } finally {
      localStorage.removeItem('assumedBrand');
    }
  });

  it('a stray assumed-brand hint never renames the portal for a non-Gifsy user', async () => {
    roleRef.current = 'CLIENT_ADMIN';
    localStorage.setItem('assumedBrand', 'Other Brand');
    try {
      render(page());
      await flush();
      expect(screen.getByTestId('sidebar').getAttribute('data-logo')).toBe('Pladis Rewards');
    } finally {
      localStorage.removeItem('assumedBrand');
    }
  });

  it('phones: the header shows the user and a Sign out button (the Sidebar is desktop-only)', async () => {
    const { logout } = await import('@/lib/auth-client');
    render(page());
    await flush();
    const account = screen.getByTestId('scratch-header-account');
    expect(account.className.split(/\s+/)).toContain('lg:hidden');
    expect(account).toHaveTextContent('Asha Rao');
    expect(account).toHaveTextContent('Sales');
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(logout).toHaveBeenCalled();
  });

  it('reads the landing flags for GIFSY_ADMIN too (needs scratchCards to know the brand has the module)', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    render(page());
    await flush();
    expect(apiGet).toHaveBeenCalledWith('/api/scratch/landing', { background: true });
  });

  it('before the answer: no nav, no page', () => {
    apiGet.mockImplementation(() => new Promise(() => {}));
    render(page());
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
  });

  it('tenant WITHOUT scratch cards (e.g. Deoleo typing /scratch) → clear "not switched on" screen, no nav, no page', async () => {
    roleRef.current = 'CLIENT_ADMIN';
    apiGet.mockImplementation(() => ok({ scratchCards: false, scratchOnly: false }));
    render(page());
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Scratch cards are not switched on for Pladis Rewards');
    expect(screen.getByRole('link', { name: /Go to your home page/ })).toHaveAttribute('href', '/admin/dashboard');
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled(); // no /me read for a tenant without the module
  });

  it('landing read fails → Retry screen (fail closed); Retry recovers', async () => {
    apiGet.mockImplementation(() => Promise.resolve({ success: false, error: 'Bad Gateway', status: 502 }));
    render(page());
    await flush();
    expect(screen.getByTestId('scratch-landing-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flush();
    expect(screen.getByTestId('page')).toBeInTheDocument();
  });
});
