/// <reference types="vitest/globals" />
/**
 * Gifsy layout with the REAL RequireAuth.
 *  - Post-reload state (user STORED on mount): GIFSY_STAFF gets the brand-picker launchpad and NONE of the owner nav;
 *    GIFSY_ADMIN gets the full console nav + the page.
 *  - Fresh browser (no stored user): RequireAuth stores the user and does a FULL page load (the layout's once-per-mount
 *    role read then sees the real role) — the owner-only page is never rendered in place.
 * Run: npx vitest run src/app/gifsy/__tests__/layout-post-reload.test.tsx
 */
import React from 'react';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/gifsy' }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('@/components/operator/brand-switcher', () => ({
  BrandSwitcher: ({ variant }: { variant?: string }) => <div data-testid={`brand-switcher-${variant ?? 'menu'}`} />,
}));
vi.mock('@/components/operator/operator-banner', () => ({ OperatorBanner: () => null }));
vi.mock('@/components/exports/downloads-nav-badge', () => ({ DownloadsNavBadge: () => null }));
vi.mock('@/lib/auth-actions', () => ({ assumeTenantAction: vi.fn(), exitTenantAction: vi.fn(), logoutAction: vi.fn() }));
vi.mock('@/lib/pwa/push', () => ({ unsubscribeFromPush: vi.fn() }));

import GifsyLayout from '../layout';
import { __resetRequireAuthForTests } from '@/components/auth/require-auth';

// Default network for every case; each case starts from it (mockReset + default) so an override can't leak.
const defaultFetch = async (url: unknown) => {
  if (String(url) === '/api/auth/me') {
    return { ok: true, status: 200, json: async () => ({ success: true, data: { role: 'GIFSY_STAFF', user: { id: 'st1', name: 'Staff One', phone: '9' } } }) };
  }
  return { ok: false, status: 404, json: async () => ({}) };
};
const fetchMock = vi.fn(defaultFetch);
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
  __resetRequireAuthForTests();
  vi.stubGlobal('fetch', fetchMock);
  originalLocation = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true, writable: true,
    value: { pathname: '/gifsy', search: '', hash: '', href: 'http://localhost/gifsy', replace: locationReplace, reload: locationReload },
  });
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: originalLocation });
  vi.unstubAllGlobals();
});

const page = () => <GifsyLayout><div data-testid="page">owner console</div></GifsyLayout>;
const store = (role: string) => localStorage.setItem('user', JSON.stringify({ id: 'x', name: 'N', role, phone: '9' }));

describe('Gifsy layout — post-reload (user stored on mount)', () => {
  it('GIFSY_STAFF → launchpad only: no owner nav, no owner page', async () => {
    store('GIFSY_STAFF');
    render(page());
    expect(await screen.findByTestId('brand-switcher-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Clients/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Platform Users/ })).not.toBeInTheDocument();
    expect(screen.getByText('Staff Console')).toBeInTheDocument();
  });

  it('GIFSY_ADMIN → full console nav + the page', async () => {
    store('GIFSY_ADMIN');
    render(page());
    expect(await screen.findByTestId('page')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Clients/ })).toBeInTheDocument();
    expect(screen.queryByTestId('brand-switcher-panel')).not.toBeInTheDocument();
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

describe('Gifsy layout — R5: another tab signs in as someone else → dark notice replaces the console', () => {
  it('owner console → a GIFSY_STAFF signs in elsewhere: notice (dark) only — no owner nav, label, switcher or page', async () => {
    store('GIFSY_ADMIN');
    render(<GifsyLayout><Form /></GifsyLayout>);
    expect(screen.getByRole('link', { name: /Clients/ })).toBeInTheDocument();
    dropUser({ id: 'st9', name: 'Staff Nine', role: 'GIFSY_STAFF', phone: '9' });
    expect(screen.getByRole('heading', { name: 'Someone else is signed in' })).toBeInTheDocument();
    expect(screen.getByTestId('session-changed-notice').className).toMatch(/bg-gray-950/);
    expect(screen.queryByRole('link', { name: /Clients/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Platform Admin')).not.toBeInTheDocument();
    expect(screen.queryByTestId('brand-switcher-menu')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('note')).not.toBeInTheDocument();
  });
});

describe('Gifsy layout — fresh browser (no stored user)', () => {
  it('stores the user and does a FULL page load; the owner page is never rendered in place', async () => {
    render(page());
    await waitFor(() => expect(locationReload).toHaveBeenCalledTimes(1));
    expect(JSON.parse(localStorage.getItem('user') ?? 'null')).toMatchObject({ role: 'GIFSY_STAFF' });
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(screen.queryByTestId('brand-switcher-panel')).not.toBeInTheDocument();
  });

  it('MINOR #10: while checking — neutral outline: no owner nav, no "Platform Admin", no brand switcher', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}) as never);
    render(page());
    expect(screen.getByTestId('gifsy-shell-loading')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading…');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText('Platform Admin')).not.toBeInTheDocument();
    expect(screen.queryByText('Staff Console')).not.toBeInTheDocument();
    expect(screen.queryByTestId('brand-switcher-menu')).not.toBeInTheDocument();
  });

  it('MINOR #10: the check fails → error screen with NO owner nav or labels around it', async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    render(page());
    expect(await screen.findByTestId('require-auth-error')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Clients/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Platform Admin')).not.toBeInTheDocument();
    expect(screen.queryByTestId('brand-switcher-menu')).not.toBeInTheDocument();
  });
});
