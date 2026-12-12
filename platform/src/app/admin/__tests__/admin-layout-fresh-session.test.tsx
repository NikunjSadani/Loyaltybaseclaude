/// <reference types="vitest/globals" />
/**
 * Bookmarked /admin page opened in a NEW browser: valid `token` cookie, EMPTY localStorage.
 * Before the fix the shell drew its sidebar + header OUTSIDE RequireAuth with the demo persona "Rahul Agarwal,
 * Client Admin" while RequireAuth bounced through /auth/login. Now the whole shell sits inside RequireAuth, which
 * resolves the user via ONE GET /api/auth/me, stores it and does a FULL page load; until then only a neutral shell
 * outline (no name, no role, no menu items) is shown. After the reload the shell mounts with the real user.
 * REAL: RequireAuth, admin-session, auth-client storage, return-to. Mocked: router, fetch, unrelated network hooks.
 * Run: npx vitest run src/app/admin/__tests__/admin-layout-fresh-session.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot, type Root } from 'react-dom/client';

const replace = vi.fn();
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/tickets',
  useRouter: () => ({ replace, push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
vi.mock('@/lib/auth-actions', () => ({
  assumeTenantAction: vi.fn(), exitTenantAction: vi.fn(), logoutAction: vi.fn(),
}));
vi.mock('@/lib/pwa/push', () => ({ unsubscribeFromPush: vi.fn() }));

type Reply = { success: true; data: unknown } | { success: false; error: string; status?: number };
const get = vi.fn<(url: string, opts?: unknown) => Promise<Reply>>();
vi.mock('@/lib/api-client', () => ({
  api: { get: (url: string, opts?: unknown) => get(url, opts), put: vi.fn(), post: vi.fn() },
}));

vi.mock('@/lib/tenant-features', async (orig) => {
  const actual = await orig<typeof import('@/lib/tenant-features')>();
  return { ...actual, useTenantFeatures: () => ({ features: actual.normalizeFeatures({}), loading: false }) };
});
vi.mock('@/lib/gifsy-settings', () => ({ useGifsySettings: () => ({ visibilityEnabled: false }) }));
vi.mock('@/lib/use-assumed-context', () => ({ useAssumedContext: () => ({ brand: null, assumed: false, ready: true }) }));
vi.mock('@/lib/off-portal-payments', () => ({ useOffPortalNavVisible: () => false }));
vi.mock('@/components/operator/operator-banner', () => ({ OperatorBanner: () => <div data-testid="operator-banner">Working in Bajaj</div> }));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/components/exports/downloads-nav-badge', () => ({ DownloadsNavBadge: () => null }));
vi.mock('@/components/notifications/notification-bell', () => ({ NotificationBell: () => <button data-testid="notification-bell">bell</button> }));
vi.mock('@/components/rbac/admin-route-guard', () => ({
  AdminRouteGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/lib/scratch-landing', async (orig) => ({
  ...(await orig<typeof import('@/lib/scratch-landing')>()),
  useScratchLanding: () => ({ status: 'ready', scratchCards: false, scratchOnly: false, redirectToScratch: false, retry: () => {} }),
}));

import AdminLayout from '../layout';
import { __resetRequireAuthForTests } from '@/components/auth/require-auth';

const DEMO_NAMES = ['Rahul Agarwal', 'Gifsy Platform Admin'];
const locationReplace = vi.fn();
const locationReload = vi.fn();
let originalLocation: Location;
const meFetch = vi.fn();
const meCalls = () => meFetch.mock.calls.filter(([u]) => u === '/api/auth/me').length;
const okMe = (role: string, name: string) =>
  ({ ok: true, status: 200, json: async () => ({ success: true, data: { role, user: { id: 'u42', name, phone: '9' } } }) });

/** Records every text the document ever showed, so a one-frame flash of the demo persona is caught too. */
function watchText() {
  const seen: string[] = [];
  const snap = () => seen.push(document.body.textContent ?? '');
  const obs = new MutationObserver(snap);
  obs.observe(document.body, { childList: true, subtree: true, characterData: true });
  return { seen, snap, stop: () => obs.disconnect() };
}

beforeEach(() => {
  replace.mockReset();
  get.mockReset();
  get.mockImplementation(() => new Promise<Reply>(() => {}));
  meFetch.mockReset();
  locationReplace.mockReset();
  locationReload.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  __resetRequireAuthForTests();
  originalLocation = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: { pathname: '/admin/tickets', search: '?ticket=t1', hash: '', href: 'http://localhost/admin/tickets?ticket=t1', replace: locationReplace, reload: locationReload },
  });
  vi.stubGlobal('fetch', meFetch);
});

let root: Root | null = null;
afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: originalLocation });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Admin shell — fresh browser (cookie, empty storage)', () => {
  it('before the reload: only the neutral outline — no name, no role, no nav; one /auth/me; user stored; full reload', async () => {
    let answer: (r: unknown) => void = () => {};
    meFetch.mockImplementation((url: string) =>
      url === '/api/auth/me' ? new Promise((res) => { answer = res; }) : new Promise(() => {}),
    );
    const w = watchText();
    render(<AdminLayout><div>tickets page</div></AdminLayout>);
    w.snap();

    expect(screen.getByTestId('admin-shell-loading')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading…');
    expect(screen.queryByRole('link')).not.toBeInTheDocument(); // no nav items
    expect(screen.queryByText('Logout')).not.toBeInTheDocument();
    expect(screen.queryByText('Client Admin')).not.toBeInTheDocument();
    expect(screen.queryByText('tickets page')).not.toBeInTheDocument();

    await act(async () => { answer(okMe('CLIENT_ADMIN', 'Priya Real')); });

    // Same page → a real reload (location.replace to the same URL could be a no-op fragment navigation).
    await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
    expect(locationReplace).not.toHaveBeenCalled();
    expect(meCalls()).toBe(1);
    expect(JSON.parse(localStorage.getItem('user') ?? 'null')).toMatchObject({ id: 'u42', name: 'Priya Real', role: 'CLIENT_ADMIN' });
    // Never admitted in place: the shell + page stay unmounted until the browser reloads.
    expect(screen.queryByText('tickets page')).not.toBeInTheDocument();
    expect(screen.queryByText('Priya Real')).not.toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();

    w.snap();
    w.stop();
    for (const text of w.seen) for (const demo of DEMO_NAMES) expect(text).not.toContain(demo);
  });

  it('after the reload (user stored on mount): real name + page, no /auth/me, no demo name ever', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'u42', name: 'Priya Real', role: 'CLIENT_ADMIN', phone: '9' }));
    const w = watchText();
    render(<AdminLayout><div>tickets page</div></AdminLayout>);
    expect(await screen.findByText('tickets page')).toBeInTheDocument();
    expect(screen.getByText('Priya Real')).toBeInTheDocument();
    expect(screen.getAllByText('Client Admin').length).toBeGreaterThan(0);
    expect(meCalls()).toBe(0);
    w.stop();
    for (const text of w.seen) for (const demo of DEMO_NAMES) expect(text).not.toContain(demo);
  });

  it('after the reload a GIFSY_ADMIN gets the operator nav from the FIRST shell render (no CLIENT_ADMIN pass)', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'g1', name: 'Ops Owner', role: 'GIFSY_ADMIN', phone: '9' }));
    const w = watchText();
    render(<AdminLayout><div>tickets page</div></AdminLayout>);
    expect(await screen.findByText('tickets page')).toBeInTheDocument();
    expect(screen.getByText('Ops Owner')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Scheme Management/ })).toBeInTheDocument();
    w.stop();
    for (const text of w.seen) expect(text).not.toContain('Scheme Reports'); // the CLIENT_ADMIN-only item never flashed
  });

  it('/auth/me 401 and the refresh 401 → login with ?next=; no shell, no demo identity', async () => {
    meFetch.mockImplementation(async () => ({ ok: false, status: 401, json: async () => ({}) }));
    render(<AdminLayout><div>tickets page</div></AdminLayout>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/auth/login?next=%2Fadmin%2Ftickets%3Fticket%3Dt1'));
    expect(screen.queryByText('tickets page')).not.toBeInTheDocument();
    expect(screen.queryByText('Logout')).not.toBeInTheDocument();
    for (const demo of DEMO_NAMES) expect(document.body.textContent).not.toContain(demo);
    expect(meCalls()).toBe(1);
    expect(locationReload).not.toHaveBeenCalled();
  });

  describe('R5: another tab of this browser signs out / signs in as someone else → the notice REPLACES shell + page', () => {
    function Form() {
      const [v, setV] = React.useState('');
      return <input aria-label="note" value={v} onChange={(e) => setV(e.target.value)} />;
    }
    const OWNER = { id: 'g1', name: 'Ops Owner', role: 'GIFSY_ADMIN', phone: '9' };
    const setUser = (u: object | null) => act(() => {
      if (u) localStorage.setItem('user', JSON.stringify(u));
      else localStorage.removeItem('user');
      window.dispatchEvent(new StorageEvent('storage', { key: 'user' }));
    });

    it('signed out: no shell, no page, no old identity, no CLIENT_ADMIN flash — just the notice', async () => {
      localStorage.setItem('user', JSON.stringify(OWNER));
      render(<AdminLayout><Form /></AdminLayout>);
      expect(await screen.findByText('Ops Owner')).toBeInTheDocument();
      const w = watchText();
      setUser(null);
      w.snap();
      w.stop();
      expect(screen.getByRole('heading', { name: "You've been signed out" })).toBeInTheDocument();
      expect(screen.queryByLabelText('note')).not.toBeInTheDocument();
      expect(screen.queryByText('Ops Owner')).not.toBeInTheDocument();
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
      expect(screen.queryByTestId('operator-banner')).not.toBeInTheDocument();
      expect(screen.queryByTestId('notification-bell')).not.toBeInTheDocument();
      for (const text of w.seen) {
        expect(text).not.toContain('Client Admin');
        expect(text).not.toContain('Scheme Reports');
      }
    });

    it('someone else signed in: the notice names them; same user back → "Reload" (page not remounted)', async () => {
      localStorage.setItem('user', JSON.stringify(OWNER));
      render(<AdminLayout><Form /></AdminLayout>);
      expect(await screen.findByText('Ops Owner')).toBeInTheDocument();
      setUser({ id: 'c9', name: 'Other Admin', role: 'CLIENT_ADMIN', phone: '8' });
      expect(screen.getByTestId('session-changed-card')).toHaveTextContent('Other Admin signed in on this browser in another tab');
      expect(screen.getByRole('button', { name: 'Continue as Other Admin' })).toBeInTheDocument();
      expect(screen.queryByText('Client Admin')).not.toBeInTheDocument();
      setUser(OWNER);
      expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
      expect(screen.queryByLabelText('note')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
      expect(locationReload).toHaveBeenCalledTimes(1);
    });
  });

  it('SSR + hydration: the server HTML has no identity and hydrates with no mismatch', async () => {
    meFetch.mockImplementation(() => new Promise(() => {}));
    const el = <AdminLayout><div>tickets page</div></AdminLayout>;
    const html = renderToString(el);
    for (const demo of DEMO_NAMES) expect(html).not.toContain(demo);
    expect(html).not.toContain('Client Admin');
    expect(html).toContain('admin-shell-loading');

    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);
    const errors: unknown[] = [];
    const consoleErr = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a); });
    await act(async () => {
      root = hydrateRoot(container, el, { onRecoverableError: (e) => { errors.push(e); } });
    });
    consoleErr.mockRestore();
    expect(errors).toEqual([]);
    container.remove();
  });

  it('demo mode ON (local demo build) + a stored real user → the real user still wins in the shell', async () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true');
    localStorage.setItem('admin_role_demo', 'GIFSY_ADMIN');
    localStorage.setItem('user', JSON.stringify({ id: 'u1', name: 'Real Admin', role: 'CLIENT_ADMIN', phone: '9' }));
    render(<AdminLayout><div>tickets page</div></AdminLayout>);
    expect(await screen.findByText('tickets page')).toBeInTheDocument();
    expect(screen.getByText('Real Admin')).toBeInTheDocument();
    expect(meCalls()).toBe(0);
  });
});
