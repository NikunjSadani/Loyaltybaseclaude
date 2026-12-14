/// <reference types="vitest/globals" />
/**
 * Partner layout with the REAL RequireAuth.
 *  - Post-reload state (user STORED on mount): the header shows the stored outlet, the page renders, no /auth/me.
 *  - Fresh browser (no stored user): RequireAuth stores the user and does a FULL page load of the outlet picker
 *    (as after sign-in) — the page is never rendered in place, so the layout is never stuck blank.
 * Run: npx vitest run src/app/partner/__tests__/layout-post-reload.test.tsx
 */
import React from 'react';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/active-partner-actions', () => ({ setActivePartner: vi.fn().mockResolvedValue({ success: true }) }));
vi.mock('@/components/layout/nav-bottom', () => ({ NavBottom: () => null }));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/components/notifications/notification-bell', () => ({ NotificationBell: () => null }));
vi.mock('@/components/layout/sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/lib/platform/client-config-context', () => ({ useClientConfig: () => ({ branding: { displayName: 'Brand' } }) }));
vi.mock('@/lib/auth-actions', () => ({ assumeTenantAction: vi.fn(), exitTenantAction: vi.fn(), logoutAction: vi.fn() }));
vi.mock('@/lib/pwa/push', () => ({ unsubscribeFromPush: vi.fn() }));

import PartnerLayout from '../layout';
import { __resetRequireAuthForTests } from '@/components/auth/require-auth';

// Default network for every case; each case starts from it (mockReset + default) so an override can't leak.
const defaultFetch = (url: unknown) => {
  if (String(url) === '/api/auth/me') {
    return Promise.resolve({
      ok: true, status: 200,
      json: async () => ({ success: true, data: { role: 'WHOLESALER', user: { id: 'p1', name: 'VIKRAM SINGH', phone: '9', businessName: 'Kumar Traders', outletName: 'Kumar GS' } } }),
    });
  }
  return new Promise(() => {}); // /partner/me etc. stay pending
};
const fetchMock = vi.fn(defaultFetch);
const meCalls = () => fetchMock.mock.calls.filter((c) => String(c[0]) === '/api/auth/me').length;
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
    value: { pathname: '/partner/dashboard', search: '', hash: '', href: 'http://localhost/partner/dashboard', replace: locationReplace, reload: locationReload },
  });
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, writable: true, value: originalLocation });
  vi.unstubAllGlobals();
});

const page = () => <PartnerLayout><div data-testid="page">partner page</div></PartnerLayout>;

describe('Partner layout — post-reload (user stored on mount)', () => {
  it('renders the page with the stored outlet in the header; no /auth/me', async () => {
    localStorage.setItem('user', JSON.stringify({
      id: 'p1', name: 'VIKRAM SINGH', role: 'WHOLESALER', phone: '9', businessName: 'Kumar Traders', outletName: 'Kumar GS',
    }));
    const { container } = render(page());
    expect(await screen.findByTestId('page')).toBeInTheDocument();
    await waitFor(() => expect(container.querySelector('header p.font-bold')?.textContent).toBe('Kumar GS'));
    expect(meCalls()).toBe(0);
    expect(locationReplace).not.toHaveBeenCalled();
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

describe('Partner layout — R5: someone else signs in on this shared phone (another tab)', () => {
  it('switched: notice names the new user; no outlet / owner names; "Continue as" + "Sign out"', async () => {
    localStorage.setItem('user', JSON.stringify({
      id: 'p1', name: 'VIKRAM SINGH', role: 'WHOLESALER', phone: '9', businessName: 'Kumar Traders', outletName: 'Kumar GS',
    }));
    render(<PartnerLayout><Form /></PartnerLayout>);
    expect(await screen.findByLabelText('note')).toBeInTheDocument();
    dropUser({ id: 'p2', name: 'RAVI', role: 'SSS', phone: '8' });
    expect(screen.getByRole('heading', { name: 'Someone else is signed in' })).toBeInTheDocument();
    expect(screen.getByTestId('session-changed-card')).toHaveTextContent('RAVI signed in on this browser in another tab, so this page was closed.');
    expect(screen.getByRole('button', { name: 'Continue as RAVI' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
    expect(screen.queryByText('Kumar GS')).not.toBeInTheDocument();
    expect(screen.queryByText('VIKRAM SINGH')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('note')).not.toBeInTheDocument();
  });
});

describe('Partner layout — fresh browser (no stored user)', () => {
  it('stores the user and does a FULL page load of the outlet picker; the page is never rendered in place', async () => {
    render(page());
    await waitFor(() => expect(locationReplace).toHaveBeenCalledWith('/partner/select'));
    expect(JSON.parse(localStorage.getItem('user') ?? 'null')).toMatchObject({
      role: 'WHOLESALER', businessName: 'Kumar Traders', outletName: 'Kumar GS',
    });
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(meCalls()).toBe(1);
    expect(locationReload).not.toHaveBeenCalled();
  });

  it('MINOR #10: while checking — neutral outline: no outlet / owner names, no /partner/me read', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(page());
    expect(screen.getByTestId('partner-shell-loading')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading…');
    expect(screen.queryByText('Kumar GS')).not.toBeInTheDocument();
    expect(screen.queryByText('My Account')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes('/partner/me'))).toHaveLength(0);
  });
});
