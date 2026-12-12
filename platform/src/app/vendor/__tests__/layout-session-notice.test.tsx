/// <reference types="vitest/globals" />
/**
 * Vendor portal — R5: another tab of this browser signs out / signs in as someone else → the notice REPLACES the
 * vendor shell + page. Run: npx vitest run src/app/vendor/__tests__/layout-session-notice.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';

vi.mock('next/navigation', () => ({ usePathname: () => '/vendor/orders', useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
const outlineSeen: { current: ((c: React.ReactNode) => React.ReactNode) | undefined } = { current: undefined };
vi.mock('@/components/auth/require-auth', () => ({
  RequireAuth: ({ children, outline }: { children: React.ReactNode; outline?: (c: React.ReactNode) => React.ReactNode }) => {
    outlineSeen.current = outline;
    return <>{children}</>;
  },
}));
vi.mock('@/lib/auth-actions', () => ({ assumeTenantAction: vi.fn(), exitTenantAction: vi.fn(), logoutAction: vi.fn() }));
vi.mock('@/lib/pwa/push', () => ({ unsubscribeFromPush: vi.fn() }));
vi.mock('@/lib/api-client', () => ({
  api: { get: vi.fn(async () => ({ success: true, data: { vendor: { id: 'vd1', name: 'Acme Gifts', status: 'ACTIVE' }, clients: [] } })) },
}));
vi.mock('@/components/layout/sidebar', () => ({ Sidebar: ({ userName }: { userName?: string }) => <aside>{userName}</aside> }));
vi.mock('@/components/layout/nav-bottom', () => ({ NavBottom: () => <nav data-testid="vendor-nav" /> }));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));

import VendorLayout from '../layout';

const setUser = (u: object | null) => act(() => {
  if (u) localStorage.setItem('user', JSON.stringify(u));
  else localStorage.removeItem('user');
  window.dispatchEvent(new StorageEvent('storage', { key: 'user' }));
});

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('user', JSON.stringify({ id: 'v1', name: 'Vendor One', role: 'VENDOR', phone: '9' }));
});

describe('Vendor layout — session-changed notice', () => {
  it('signed out elsewhere → notice replaces shell + page', async () => {
    render(<VendorLayout><p>orders page</p></VendorLayout>);
    expect(await screen.findByText('orders page')).toBeInTheDocument();
    setUser(null);
    expect(screen.getByRole('heading', { name: "You've been signed out" })).toBeInTheDocument();
    expect(screen.queryByText('orders page')).not.toBeInTheDocument();
    expect(screen.queryByTestId('vendor-nav')).not.toBeInTheDocument();
  });

  it('someone else signed in elsewhere → "Someone else is signed in"', async () => {
    render(<VendorLayout><p>orders page</p></VendorLayout>);
    expect(await screen.findByText('orders page')).toBeInTheDocument();
    setUser({ id: 'v2', name: 'Vendor Two', role: 'VENDOR', phone: '8' });
    expect(screen.getByRole('button', { name: 'Continue as Vendor Two' })).toBeInTheDocument();
    expect(screen.queryByText('orders page')).not.toBeInTheDocument();
  });
});

describe('Vendor layout — R6 #7: RequireAuth gets a neutral outline', () => {
  it('the outline wraps the status with no vendor name or menu', () => {
    render(<VendorLayout><p>orders page</p></VendorLayout>);
    expect(typeof outlineSeen.current).toBe('function');
    const { container } = render(<>{outlineSeen.current!(<p>checking</p>)}</>);
    expect(container.querySelector('[data-testid="vendor-shell-loading"]')).not.toBeNull();
    expect(container.textContent).toBe('checking');
  });
});
