/// <reference types="vitest/globals" />
/**
 * /scratch staff portal shell (design §7.1, owner D25-1).
 *   - RequireAuth with PORTAL_ROLES.scratch (sales + CLIENT_ADMIN + MIS_USER + GIFSY_ADMIN; no GIFSY_STAFF — OQ-4);
 *   - nav per role (Phase 1a): Home + Summary (the old dashboard) + Transactions for all; Allocate for SALES / HO / GIFSY; Redeem for SALES;
 *     Setup for GIFSY_ADMIN; MIS_USER read-only (no action screens — OQ-10); Home always on the phone bar;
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
import { render, screen, act, fireEvent, within } from '@testing-library/react';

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
const outlineSeen: { current: ((c: React.ReactNode) => React.ReactNode) | undefined } = { current: undefined };
vi.mock('@/components/auth/require-auth', () => ({
  RequireAuth: ({ children, allowedRoles, outline }: { children: React.ReactNode; allowedRoles?: string[]; outline?: (c: React.ReactNode) => React.ReactNode }) => {
    allowedRolesSeen.push(allowedRoles ?? []);
    outlineSeen.current = outline;
    return <>{children}</>;
  },
}));
vi.mock('@/lib/auth-client', async (orig) => {
  const actual = await orig<typeof import('@/lib/auth-client')>();
  return { ...actual, logout: vi.fn(), getStoredUser: () => ({ role: roleRef.current, name: 'Asha Rao' }) };
});
const wordmarkColorRef: { current: string | undefined } = { current: undefined };
vi.mock('@/lib/platform/client-config-context', () => ({
  useClientConfig: () => ({ slug: 'pladis', branding: { appName: 'Pladis Rewards', wordmarkWhiteUrl: undefined, wordmarkColorUrl: wordmarkColorRef.current } }),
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
const ALL_NAV = { dashboard: true, allocate: true, redeem: true, transactions: true, unclaimed: true, reports: true, setup: true, approvals: true, cardHistory: true };
/** /api/scratch/me (fetched with global fetch via lib/fund `call`): a nav object, 'fail' or 'pending'. */
const meRef: { current: Record<string, boolean> | 'fail' | 'pending' } = { current: ALL_NAV };
/** Campaigns in the /me answer (header campaign switch tests). */
const campaignsRef: { current: unknown[] } = { current: [] };
const lbCamp = (id: string, name: string) => ({
  id, name, code: id.toUpperCase(), startsAt: '', endsAt: '', liveState: 'LIVE', live: true, closedReason: null, clubs: [],
});
const fetchMock = vi.fn(async (url: string) => {
  if (url !== '/api/scratch/me') throw new Error(`unexpected fetch ${url}`);
  if (meRef.current === 'pending') return new Promise(() => {});
  if (meRef.current === 'fail') return { ok: false, status: 502, json: async () => ({ success: false, error: 'Bad Gateway' }) };
  return { ok: true, status: 200, json: async () => ({ success: true, data: { role: roleRef.current, nav: meRef.current, campaigns: campaignsRef.current } }) };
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
  campaignsRef.current = [];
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
    // Home is first in the menu and ALWAYS on the phone bar (owner 2026-12-07); the old dashboard is "Summary".
    // + Card history (sales managers, HO, Gifsy, MIS — not SALES_ISR): ranks after the most-used, so it sits under More on a phone.
    ['SALES_SO', 'Home,Redeem,Summary,Allocate,Transactions,Unclaimed,Reports,Card history', 'Home,Redeem,Summary,Allocate,More'],
    ['SALES_ISR', 'Home,Redeem,Summary,Allocate,Transactions,Unclaimed,Reports', 'Home,Redeem,Summary,Allocate,More'],
    // Owner 2026-12-07: + Outlet list (CLIENT_ADMIN only) and Employee hierarchy (CLIENT_ADMIN + GIFSY_ADMIN → /admin/hierarchy).
    // + Approvers (owner 2026-12-07 — HO + Gifsy choose which MIS users may approve).
    // + Downloads (2026-12-08 — /admin/downloads?from=scratch): CLIENT_ADMIN + GIFSY_ADMIN only (MIS / SALES cannot open it).
    // + Login history (owner 2026-12-09 — HO + Gifsy only; under More on a phone).
    ['CLIENT_ADMIN', 'Home,Summary,Allocate,Transactions,Unclaimed,Reports,Card history,Approvals,Approver access,Outlet list,Employee hierarchy,Login history,Downloads', 'Home,Summary,Transactions,Approvals,More'],
    // MIS (ALL_NAV here = /me says approvals:true, i.e. head office allowed this MIS user to approve): + Approvals, which
    // ranks first for them; the bar keeps Home + the 3 most-used + More.
    ['MIS_USER', 'Home,Summary,Transactions,Unclaimed,Reports,Card history,Approvals', 'Home,Summary,Transactions,Approvals,More'],
    ['GIFSY_ADMIN', 'Home,Summary,Allocate,Transactions,Unclaimed,Reports,Card history,Approvals,Approver access,Employee hierarchy,Login history,Payments,Setup,Downloads', 'Home,Summary,Transactions,Approvals,More'],
  ])('%s sees nav: %s (phone bar: %s)', async (role, nav, bar) => {
    roleRef.current = role;
    render(page());
    await flush();
    expect(screen.getByTestId('sidebar').textContent).toBe(nav);
    expect(screen.getByTestId('bottom-nav').textContent).toBe(bar);
    expect(screen.getByTestId('bottom-nav').textContent!.split(',').length).toBeLessThanOrEqual(5);
    expect(screen.getByTestId('bottom-nav').textContent!.split(',')[0]).toBe('Home');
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
      ['Unclaimed', '/scratch/unclaimed'],
      ['Reports', '/scratch/reports'],
      ['Card history', '/scratch/card-history'],
      ['Approver access', '/scratch/approvers'],
      ['Outlet list', '/scratch/outlets'],
      ['Employee hierarchy', '/admin/hierarchy?from=scratch'],
      ['Login history', '/scratch/login-history'],
      ['Downloads', '/admin/downloads?from=scratch'],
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
    expect(screen.getByTestId('sidebar').textContent).toBe('Home,Redeem,Summary,Transactions,Unclaimed');
    expect(screen.getByTestId('bottom-nav').textContent).toBe('Home,Redeem,Summary,Transactions,Unclaimed');
  });

  it('/me can only narrow the role menu, never widen it (MIS with a bogus allocate:true still gets no Allocate)', async () => {
    roleRef.current = 'MIS_USER';
    meRef.current = { ...ALL_NAV, approvals: false };
    render(page());
    await flush();
    expect(screen.getByTestId('sidebar').textContent).toBe('Home,Summary,Transactions,Unclaimed,Reports,Card history');
  });

  it('an MIS user WITHOUT the approve right never sees Approvals — also when /me fails (grant-only item)', async () => {
    roleRef.current = 'MIS_USER';
    meRef.current = 'fail';
    render(page());
    await flush();
    expect(screen.getByTestId('scratch-me-failed')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar').textContent).toBe('Home,Summary,Transactions,Unclaimed,Reports,Card history');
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
    expect(screen.getByTestId('sidebar').textContent).toBe('Home,Redeem,Summary,Allocate,Transactions,Unclaimed,Reports');
    meRef.current = { ...ALL_NAV, allocate: false };
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
    await flush();
    expect(screen.queryByTestId('scratch-me-failed')).not.toBeInTheDocument();
    expect(screen.getByTestId('sidebar').textContent).toBe('Home,Redeem,Summary,Transactions,Unclaimed,Reports');
  });

  it('window focus (after 30 s) re-reads /me in the background: the menu updates; a failed re-read keeps the page + a loud "may be out of date" banner', async () => {
    roleRef.current = 'SALES_ISR';
    render(page());
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('sidebar').textContent).toBe('Home,Redeem,Summary,Allocate,Transactions,Unclaimed,Reports');
    // within 30 s of the last read: focus does nothing
    act(() => { window.dispatchEvent(new Event('focus')); });
    await flush(); // also moves the clock 10 s
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    meRef.current = { ...ALL_NAV, allocate: false };
    act(() => { window.dispatchEvent(new Event('focus')); });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('sidebar').textContent).toBe('Home,Redeem,Summary,Transactions,Unclaimed,Reports');
    expect(screen.getByTestId('page')).toBeInTheDocument();
    // a failed background re-read: old menu + page stay, loud banner with Retry
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    meRef.current = 'fail';
    act(() => { window.dispatchEvent(new Event('focus')); });
    await flush();
    expect(screen.getByTestId('scratch-me-stale')).toHaveTextContent(/Couldn.t refresh your campaigns \(Bad Gateway\)\. What you see may be out of date/);
    expect(screen.queryByTestId('scratch-me-failed')).not.toBeInTheDocument();
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar').textContent).toBe('Home,Redeem,Summary,Transactions,Unclaimed,Reports');
    meRef.current = ALL_NAV;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flush();
    expect(screen.queryByTestId('scratch-me-stale')).not.toBeInTheDocument();
    expect(screen.getByTestId('sidebar').textContent).toBe('Home,Redeem,Summary,Allocate,Transactions,Unclaimed,Reports');
  });

  it('nav links (Lane B #5 + 2026-12-07): Home is /scratch/home, Summary is /scratch/dashboard, Setup is the /scratch/setup section', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    render(page());
    await flush();
    expect(screen.getByTestId('sidebar').getAttribute('data-hrefs')).toBe(
      '/scratch/home,/scratch/dashboard,/scratch/allocate,/scratch/transactions,/scratch/unclaimed,/scratch/reports,/scratch/card-history,/scratch/approvals,/scratch/approvers,/admin/hierarchy?from=scratch,/scratch/login-history,/scratch/payments,/scratch/setup,/admin/downloads?from=scratch',
    );
  });

  it.each(['SALES_HO', 'SALES_SO', 'SALES_ISR', 'MIS_USER'])('Downloads is NOT in the menu or the phone bar for %s', async (role) => {
    roleRef.current = role;
    render(page());
    await flush();
    expect(screen.getByTestId('sidebar').getAttribute('data-hrefs')).not.toContain('/admin/downloads');
    expect(screen.getByTestId('sidebar').textContent).not.toContain('Downloads');
    expect(screen.getByTestId('bottom-nav').textContent).not.toContain('Downloads');
  });

  it.each([
    ['/scratch/home', 'Home'],
    ['/scratch/dashboard', 'Summary'],
    ['/scratch/allocate', 'Allocate'],
    ['/scratch/redeem', 'Redeem'],
    ['/scratch/transactions', 'Transactions'],
    ['/scratch/unclaimed', 'Unclaimed'],
    ['/scratch/reports', 'Reports'],
    ['/scratch/card-history', 'Card history'],
    ['/scratch/approvals', 'Approvals'],
    ['/scratch/approvers', 'Approver access'],
    ['/scratch/login-history', 'Login history'],
    ['/scratch/payments', 'Payments'],
    ['/scratch/setup/campaigns', 'Setup'],
    ['/scratch/setup/campaigns/c1', 'Setup'],
    ['/scratch/setup/outlets', 'Setup'],
    ['/scratch/setup/clubs/c1', 'Setup'],
    ['/scratch/setup/templates/c1', 'Setup'],
    // Owner 2026-12-07: the client admin's Outlet list has its own path, so it never lights up together with Setup.
    ['/scratch/outlets', 'Outlet list'],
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

  it('phone header: the colour wordmark when uploaded, the name when it fails to load', async () => {
    wordmarkColorRef.current = '/api/public/branding-assets?key=pladis.png';
    try {
      render(page());
      await flush();
      const img = within(document.querySelector('header')!).getByRole('img', { name: 'Pladis Rewards' });
      expect(img).toHaveAttribute('src', '/api/public/branding-assets?key=pladis.png');
      expect(img.className).toContain('lg:hidden');
      fireEvent.error(img);
      expect(within(document.querySelector('header')!).queryByRole('img')).toBeNull();
      expect(screen.getAllByText('Pladis Rewards', { selector: 'header p' })).toHaveLength(2);
    } finally {
      wordmarkColorRef.current = undefined;
    }
  });

  it('never shows the host wordmark while a Gifsy admin works inside another brand', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    wordmarkColorRef.current = '/host-logo.png';
    localStorage.setItem('assumedBrand', 'Pladis India');
    try {
      render(page());
      await flush();
      expect(within(document.querySelector('header')!).queryByRole('img')).toBeNull();
    } finally {
      localStorage.removeItem('assumedBrand');
      wordmarkColorRef.current = undefined;
    }
  });

  it('a Gifsy admin working inside a brand on the shared host sees the ASSUMED brand name, not the host brand', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    localStorage.setItem('assumedBrand', 'Pladis India');
    try {
      render(page());
      await flush();
      expect(screen.getByTestId('sidebar').getAttribute('data-logo')).toBe('Pladis India');
      expect(screen.getAllByText('Pladis India', { selector: 'header p' })).toHaveLength(2); // phone + desktop line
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
  it('header campaign switch (owner item 4): none → nothing; one → plain name; many → one choice for the portal', async () => {
    const { unmount } = render(page());
    await flush();
    expect(screen.queryByTestId('scratch-header-campaign')).toBeNull();
    unmount();

    campaignsRef.current = [lbCamp('a', 'Diwali')];
    const second = render(page());
    await flush();
    expect(screen.getByTestId('scratch-header-campaign').textContent).toBe('Campaign: Diwali');
    expect(screen.queryByRole('combobox', { name: 'Campaign' })).toBeNull();
    second.unmount();

    campaignsRef.current = [lbCamp('a', 'Diwali'), lbCamp('b', 'Holi')];
    render(page());
    await flush();
    const header = screen.getByTestId('scratch-header-campaign');
    expect(header.className.split(/\s+/)).toEqual(expect.arrayContaining(['order-last', 'w-full'])); // own row on phones
    fireEvent.click(screen.getByRole('button', { name: 'Holi' }));
    expect(new URLSearchParams(window.location.search).get('c')).toBe('b');
    expect(localStorage.getItem('scratch.portal.campaign')).toBe('b');
    expect(screen.getByRole('button', { name: 'Holi' })).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('/scratch layout — R5: another tab of this browser signs in as someone else', () => {
  it('the notice REPLACES the shell + page (names the new user; "Continue as" reloads)', async () => {
    render(page());
    await flush();
    expect(screen.getByTestId('page')).toBeInTheDocument();
    act(() => {
      roleRef.current = 'CLIENT_ADMIN'; // the stored user is now a different sign-in
      window.dispatchEvent(new StorageEvent('storage', { key: 'user' }));
    });
    expect(screen.getByRole('heading', { name: 'Someone else is signed in' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue as Asha Rao' })).toBeInTheDocument();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
  });
});

describe('/scratch layout — R6 #7: RequireAuth gets a neutral outline', () => {
  it('the outline wraps the status with no name, role or menu', async () => {
    render(page());
    await flush();
    expect(typeof outlineSeen.current).toBe('function');
    const { container } = render(<>{outlineSeen.current!(<p>checking</p>)}</>);
    expect(container.querySelector('[data-testid="scratch-shell-loading"]')).not.toBeNull();
    expect(container.textContent).toBe('checking');
  });
});
