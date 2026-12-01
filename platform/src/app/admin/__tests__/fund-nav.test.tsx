/// <reference types="vitest/globals" />
/**
 * Admin nav — "Fund Reconciliation" (FUND-RECONCILIATION-DESIGN.md). Top-level item shown to GIFSY_ADMIN,
 * GIFSY_STAFF (B4/C1 — a staff member without payouts:read lands on AccessDenied, RBAC Option-X keeps nav visible)
 * and CLIENT_ADMIN (same roles as admin/fund/layout.tsx); hidden from MIS_USER.
 * Run: npx vitest run src/app/admin/__tests__/fund-nav.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/dashboard',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

const featuresRef: { current: Record<string, unknown> } = { current: {} };
vi.mock('@/lib/tenant-features', async (orig) => {
  const actual = await orig<typeof import('@/lib/tenant-features')>();
  return {
    ...actual,
    useTenantFeatures: () => ({ features: actual.normalizeFeatures(featuresRef.current), loading: false }),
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
vi.mock('@/lib/use-assumed-context', () => ({ useAssumedContext: () => ({ brand: 'Bajaj', assumed: true, ready: true }) }));
vi.mock('@/lib/auth-client', () => ({
  logout: vi.fn(),
  PORTAL_ROLES: { admin: ['GIFSY_ADMIN', 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_STAFF'] },
  getStoredUser: () => ({ role: roleRef.current }),
}));
vi.mock('@/components/operator/operator-banner', () => ({ OperatorBanner: () => null }));
vi.mock('@/components/layout/site-footer', () => ({ SiteFooter: () => null }));
vi.mock('@/components/rbac/admin-route-guard', () => ({
  AdminRouteGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/auth/require-auth', () => ({
  RequireAuth: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

// Scratch-card landing check (design §7.3 M1): a flag-less tenant (Deoleo/Bajaj) answers false/false — the
// success path, under which this layout must behave exactly as before. The landing itself is covered by
// layout-scratch-landing / admin-layout-scratch-landing tests.
vi.mock('@/lib/scratch-landing', async (orig) => ({
  ...(await orig<typeof import('@/lib/scratch-landing')>()),
  useScratchLanding: () => ({ status: 'ready', scratchCards: false, scratchOnly: false, redirectToScratch: false, retry: () => {} }),
}));

import AdminLayout from '../layout';

const fundLink = () => screen.queryByRole('link', { name: /Fund Reconciliation/ });

beforeEach(() => {
  featuresRef.current = { walletModule: true };
  roleRef.current = 'CLIENT_ADMIN';
});

describe('Admin nav — Fund Reconciliation', () => {
  it.each([['CLIENT_ADMIN'], ['GIFSY_ADMIN'], ['GIFSY_STAFF']])('shown to %s (no feature flag needed)', (role) => {
    roleRef.current = role;
    featuresRef.current = {};
    render(<AdminLayout><div /></AdminLayout>);
    expect(fundLink()).toHaveAttribute('href', '/admin/fund');
  });

  it.each([['MIS_USER']])('hidden from %s', (role) => {
    roleRef.current = role;
    render(<AdminLayout><div /></AdminLayout>);
    expect(fundLink()).not.toBeInTheDocument();
  });
});
