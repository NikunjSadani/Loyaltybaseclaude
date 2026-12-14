/// <reference types="vitest/globals" />
/**
 * Sales layout with the REAL RequireAuth.
 *  - Post-reload state (user STORED on mount — what RequireAuth's full page load after /auth/me produces): the role
 *    nav matches the stored role, the scratch-landing check runs and answers, the page renders.
 *  - Fresh browser (no stored user): RequireAuth stores the user and does a FULL page load — the layout is never left
 *    half-initialised (the landing check that ran with no user is thrown away with the page).
 * Run: npx vitest run src/app/sales/__tests__/layout-post-reload.test.tsx
 */
import React from 'react';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/sales/dashboard' }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('@/components/notifications/notification-bell', () => ({ NotificationBell: () => null }));
vi.mock('@/components/layout/nav-bottom', () => ({
  NavBottom: ({ items }: { items: { label: string }[] }) => <nav data-testid="bottom-nav">{items.map((i) => i.label).join(',')}</nav>,
}));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/lib/auth-actions', () => ({ assumeTenantAction: vi.fn(), exitTenantAction: vi.fn(), logoutAction: vi.fn() }));
vi.mock('@/lib/pwa/push', () => ({ unsubscribeFromPush: vi.fn() }));

import SalesLayout from '../layout';
import { __resetRequireAuthForTests } from '@/components/auth/require-auth';
import { clearSessionCache } from '@/lib/session-cache';

// Default network for every case; each case starts from it (mockReset + default) so an override can't leak.
const defaultFetch = (url: unknown) => {
  const u = String(url);
  const json = (data: unknown) => {
    const body = JSON.stringify({ success: true, data });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(JSON.parse(body)), text: () => Promise.resolve(body) });
  };
  if (u === '/api/scratch/landing') return json({ scratchCards: false, scratchOnly: false });
  if (u === '/api/auth/me') return json({ role: 'SALES_ASM', user: { id: 's1', name: 'Asha Manager', phone: '9' } });
  return json({ name: 'Asha Manager', employeeCode: 'E9', features: {} });
};
const fetchMock = vi.fn(defaultFetch);
const calls = (u: string) => fetchMock.mock.calls.filter((c) => String(c[0]) === u).length;
const locationReplace = vi.fn();
const locationReload = vi.fn();
let originalLocation: Location;

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(defaultFetch);
  locationReplace.mockReset();
  locationReload.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  clearSessionCache();
  __resetRequireAuthForTests();
  vi.stubGlobal('fetch', fetchMock);
  originalLocation = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true, writable: true,
    value: { pathname: '/sales/dashboard', search: '', hash: '', href: 'http://localhost/sales/dashboard', replace: locationReplace, reload: locationReload },
  });
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: originalLocation });
  vi.unstubAllGlobals();
});

const page = () => <SalesLayout><div data-testid="page">sales page</div></SalesLayout>;
const store = (role: string) =>
  localStorage.setItem('user', JSON.stringify({ id: 's1', name: 'Asha Manager', role, phone: '9' }));

describe('Sales layout — post-reload (user stored on mount)', () => {
  it('a manager (SALES_ASM) gets the Team nav and the page; landing checked once; no /auth/me', async () => {
    store('SALES_ASM');
    render(page());
    expect(await screen.findByTestId('page')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('bottom-nav').textContent).toBe('Dashboard,KYC,Team,Ranks,Support'));
    expect(calls('/api/scratch/landing')).toBe(1);
    expect(calls('/api/auth/me')).toBe(0);
    expect(await screen.findByText('Asha Manager')).toBeInTheDocument();
  });

  it('a field rep (SALES_ISR) gets the Outlets nav', async () => {
    store('SALES_ISR');
    render(page());
    expect(await screen.findByTestId('page')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('bottom-nav').textContent).toBe('Dashboard,KYC,Outlets,Ranks,Support'));
  });
});

const dropUser = (u: object | null) => act(() => {
  if (u) localStorage.setItem('user', JSON.stringify(u));
  else localStorage.removeItem('user');
  window.dispatchEvent(new StorageEvent('storage', { key: 'user' }));
});
function Form() {
  const [v, setV] = React.useState('');
  return <input aria-label="note" value={v} onChange={(e) => setV(e.target.value)} />;
}

describe('Sales layout — R5: another tab signs out → the notice replaces shell + page', () => {
  it('signed out: notice only — no name, no nav, no page; "Sign in" goes to login with next', async () => {
    store('SALES_ASM');
    render(<SalesLayout><Form /></SalesLayout>);
    expect(await screen.findByText('Asha Manager')).toBeInTheDocument();
    dropUser(null);
    expect(screen.getByRole('heading', { name: "You've been signed out" })).toBeInTheDocument();
    expect(screen.queryByLabelText('note')).not.toBeInTheDocument();
    expect(screen.queryByText('Asha Manager')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
    // Same user back → the notice stays ("Reload"): no stale sales state is ever shown again in place.
    dropUser({ id: 's1', name: 'Asha Manager', role: 'SALES_ASM', phone: '9' });
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
  });
});

describe('Sales layout — fresh browser (no stored user)', () => {
  it('stores the user from /auth/me and does a FULL page load; the page is never rendered in place', async () => {
    render(page());
    await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
    expect(JSON.parse(localStorage.getItem('user') ?? 'null')).toMatchObject({ role: 'SALES_ASM' });
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(calls('/api/auth/me')).toBe(1);
  });

  it('MINOR #10: while checking — neutral outline only: no name, no nav, no /api/sales/me or landing read', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(page());
    expect(screen.getByTestId('sales-shell-loading')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading…');
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
    expect(screen.queryByText('Asha Manager')).not.toBeInTheDocument();
    expect(calls('/api/sales/me')).toBe(0);
    expect(calls('/api/scratch/landing')).toBe(0);
  });

  it('MINOR #10: the check fails → error screen with NO name or nav above it', async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' }));
    render(page());
    expect(await screen.findByTestId('require-auth-error')).toBeInTheDocument();
    expect(screen.queryByTestId('bottom-nav')).not.toBeInTheDocument();
    expect(screen.queryByText('Asha Manager')).not.toBeInTheDocument();
  });
});
