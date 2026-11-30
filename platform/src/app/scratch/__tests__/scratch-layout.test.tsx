/// <reference types="vitest/globals" />
/**
 * /scratch staff portal shell (design §7.1, owner D25-1).
 *   - RequireAuth with PORTAL_ROLES.scratch (sales + CLIENT_ADMIN + MIS_USER + GIFSY_ADMIN; no GIFSY_STAFF — OQ-4);
 *   - nav per role (Phase 1a): Dashboard + Transactions for all; Allocate for SALES / HO / GIFSY; Redeem for SALES;
 *     Setup for GIFSY_ADMIN; MIS_USER read-only (Dashboard + Transactions only — OQ-10);
 *   - client branding (tenant name / wordmark) in the shell;
 *   - the tenant must have scratchCards ON (landing read, for every role incl. GIFSY_ADMIN) — otherwise a clear
 *     "not switched on" screen, never an empty portal; a failed read → Retry screen (fail closed).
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
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
const page = () => <ScratchLayout><div data-testid="page">scratch page</div></ScratchLayout>;

beforeEach(() => {
  vi.useFakeTimers();
  apiGet.mockReset();
  apiGet.mockImplementation(() => ok({ scratchCards: true, scratchOnly: true }));
  roleRef.current = 'SALES_SO';
  allowedRolesSeen.length = 0;
});
afterEach(() => { vi.useRealTimers(); });

describe('/scratch layout', () => {
  it('guards with PORTAL_ROLES.scratch (no GIFSY_STAFF)', async () => {
    render(page());
    await flush();
    expect(allowedRolesSeen[0]).toEqual(PORTAL_ROLES.scratch);
    expect(allowedRolesSeen[0]).not.toContain('GIFSY_STAFF');
  });

  it.each([
    ['SALES_SO', 'Dashboard,Allocate,Redeem,Transactions'],
    ['SALES_ISR', 'Dashboard,Allocate,Redeem,Transactions'],
    ['CLIENT_ADMIN', 'Dashboard,Allocate,Transactions'],
    ['MIS_USER', 'Dashboard,Transactions'],
    ['GIFSY_ADMIN', 'Dashboard,Allocate,Transactions,Setup'],
  ])('%s sees nav: %s', async (role, nav) => {
    roleRef.current = role;
    render(page());
    await flush();
    expect(screen.getByTestId('sidebar').textContent).toBe(nav);
    expect(screen.getByTestId('bottom-nav').textContent).toBe(nav);
    expect(screen.getByTestId('page')).toBeInTheDocument();
  });

  it('nav links (Lane B #5): Dashboard is /scratch/dashboard, Setup is the /scratch/setup section', async () => {
    roleRef.current = 'GIFSY_ADMIN';
    render(page());
    await flush();
    expect(screen.getByTestId('sidebar').getAttribute('data-hrefs')).toBe(
      '/scratch/dashboard,/scratch/allocate,/scratch/transactions,/scratch/setup',
    );
  });

  it.each([
    ['/scratch/dashboard', 'Dashboard'],
    ['/scratch/allocate', 'Allocate'],
    ['/scratch/redeem', 'Redeem'],
    ['/scratch/transactions', 'Transactions'],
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
