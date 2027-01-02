/// <reference types="vitest/globals" />
/**
 * Admin nav — Visibility campaigns entries (VISIBILITY-CAMPAIGNS-DESIGN.md "Screens").
 *   /admin/visibility-campaigns → CLIENT_ADMIN only;
 *   /admin/visibility-audit     → CLIENT_ADMIN + an MIS_USER with a live Visibility Auditor grant;
 * both ONLY when the tenant's campaigns switch is on (visibility on + photo approval + visibilityConfig.campaigns).
 * Switch off (Bajaj / Deoleo today) → neither entry and no auditor self-check: the nav of before.
 * The MIS grant is the server's own answer — GET /api/visibility/audit/me `{ canAudit }` (the same gate as every audit
 * route); a failed read keeps the entry (the page shows the real answer).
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
vi.mock('@/lib/tenant-features', async (orig) => {
  const actual = await orig<typeof import('@/lib/tenant-features')>();
  return { ...actual, useTenantFeatures: () => ({ features: actual.normalizeFeatures({}), loading: false }) };
});

const roleRef = vi.hoisted(() => ({ current: 'CLIENT_ADMIN' }));
vi.mock('@/lib/admin-session', () => ({
  useAdminSession: () => ({
    role: roleRef.current, clientId: 't', name: 'Test', userId: 'u',
    canManageSchemes: roleRef.current === 'GIFSY_ADMIN' || roleRef.current === 'GIFSY_STAFF',
  }),
  adminRoleLabel: (r: string) => r,
}));
const settingsRef = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('@/lib/gifsy-settings', () => ({ useGifsySettings: () => settingsRef.current }));
vi.mock('@/lib/use-assumed-context', () => ({ useAssumedContext: () => ({ brand: 'Deoleo', assumed: true, ready: true }) }));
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
vi.mock('@/lib/scratch-landing', async (orig) => ({
  ...(await orig<typeof import('@/lib/scratch-landing')>()),
  useScratchLanding: () => ({ status: 'ready', scratchCards: false, scratchOnly: false, redirectToScratch: false, retry: () => {} }),
}));

// The auditor self-check (GET /api/visibility/audit/me) — answered here; every other cached read passes through.
const CAN_AUDIT = { success: true, data: { canAudit: true, role: 'MIS_USER' } };
const probe = vi.hoisted(() => ({ calls: 0, result: {} as Record<string, unknown> }));
vi.mock('@/lib/session-cache', async (orig) => {
  const actual = await orig<typeof import('@/lib/session-cache')>();
  return {
    ...actual,
    getCached: (key: string, loader: () => Promise<unknown>, opts?: unknown) => {
      if (key === '/api/visibility/audit/me') { probe.calls++; return Promise.resolve(probe.result); }
      return (actual.getCached as (k: string, l: () => Promise<unknown>, o?: unknown) => Promise<unknown>)(key, loader, opts);
    },
  };
});

import AdminLayout from '../layout';

const campaignsLink = () => screen.queryByRole('link', { name: /Visibility Campaigns/ });
const auditLink = () => screen.queryByRole('link', { name: /Visibility Audit/ });
const ON = { visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL', visibilityConfig: { outletScope: [], frequencyPerMonth: 1, allowedSalesLevels: [], geoFence: { enabled: false, radiusMeters: 50 }, campaigns: true } };
const OFF = { ...ON, visibilityConfig: { ...ON.visibilityConfig, campaigns: undefined } };

beforeEach(() => {
  roleRef.current = 'CLIENT_ADMIN';
  settingsRef.current = ON;
  probe.calls = 0;
  probe.result = CAN_AUDIT;
});

describe('Admin nav — Visibility campaigns', () => {
  it('CLIENT_ADMIN, switch on → both entries, linking to the design routes (no probe)', async () => {
    render(<AdminLayout><div /></AdminLayout>);
    expect(await screen.findByRole('link', { name: /Visibility Campaigns/ })).toHaveAttribute('href', '/admin/visibility-campaigns');
    expect(auditLink()).toHaveAttribute('href', '/admin/visibility-audit');
    expect(probe.calls).toBe(0);
  });

  it.each([
    ['switch off', OFF],
    ['visibility off', { ...ON, visibilityEnabled: false }],
    ['amount-upload mode', { ...ON, visibilityCaptureMode: 'AMOUNT_UPLOAD' }],
  ])('%s → neither entry, no probe (parity)', (_label, s) => {
    settingsRef.current = s;
    roleRef.current = 'CLIENT_ADMIN';
    render(<AdminLayout><div /></AdminLayout>);
    expect(campaignsLink()).toBeNull();
    expect(auditLink()).toBeNull();
    roleRef.current = 'MIS_USER';
    render(<AdminLayout><div /></AdminLayout>);
    expect(auditLink()).toBeNull();
    expect(probe.calls).toBe(0);
  });

  it('MIS_USER with a grant → Audit only', async () => {
    roleRef.current = 'MIS_USER';
    render(<AdminLayout><div /></AdminLayout>);
    expect(await screen.findByRole('link', { name: /Visibility Audit/ })).toHaveAttribute('href', '/admin/visibility-audit');
    expect(campaignsLink()).toBeNull();
    expect(probe.calls).toBe(1);
  });

  it('MIS_USER without a grant (canAudit false) → neither entry', async () => {
    roleRef.current = 'MIS_USER';
    probe.result = {
      success: true,
      data: { canAudit: false, role: 'MIS_USER', reason: 'You do not have Visibility Auditor access for this client.' },
    };
    render(<AdminLayout><div /></AdminLayout>);
    await screen.findByRole('link', { name: /Overview/ });
    await Promise.resolve();
    expect(probe.calls).toBe(1);
    expect(auditLink()).toBeNull();
    expect(campaignsLink()).toBeNull();
  });

  it('MIS_USER, self-check fails (network / 5xx) → Audit kept (the page shows the real answer)', async () => {
    roleRef.current = 'MIS_USER';
    probe.result = { success: false, status: 502, error: 'Bad Gateway' };
    render(<AdminLayout><div /></AdminLayout>);
    expect(await screen.findByRole('link', { name: /Visibility Audit/ })).toBeInTheDocument();
  });

  it.each([['GIFSY_ADMIN'], ['GIFSY_STAFF']])('%s → neither entry (Gifsy works from /admin/visibility)', (role) => {
    roleRef.current = role;
    render(<AdminLayout><div /></AdminLayout>);
    expect(campaignsLink()).toBeNull();
    expect(auditLink()).toBeNull();
    expect(probe.calls).toBe(0);
  });
});

// Owner 2027-01-02: after a switch-off the client's auditors + head office KEEP reviewing — the Audit entry stays
// when the tenant has campaign history (campaignHistory marker OR recorded campaignPeriods); Campaigns (management)
// stays switch-gated.
describe('Admin nav — switched OFF with campaign history', () => {
  const HISTORY_MARKER = { ...OFF, visibilityConfig: { ...OFF.visibilityConfig, campaignHistory: true } };
  const HISTORY_PERIODS = { ...OFF, visibilityConfig: { ...OFF.visibilityConfig, campaignPeriods: [{ fromMonth: '2026-11', toMonth: '2026-12' }] } };

  it.each([
    ['campaignHistory marker', HISTORY_MARKER],
    ['recorded campaignPeriods', HISTORY_PERIODS],
  ])('CLIENT_ADMIN, %s → Audit only (no Campaigns entry), no probe', async (_l, s) => {
    settingsRef.current = s;
    render(<AdminLayout><div /></AdminLayout>);
    expect(await screen.findByRole('link', { name: /Visibility Audit/ })).toHaveAttribute('href', '/admin/visibility-audit');
    expect(campaignsLink()).toBeNull();
    expect(probe.calls).toBe(0);
  });

  it('MIS_USER with a grant, campaignHistory marker → Audit (self-check runs)', async () => {
    settingsRef.current = HISTORY_MARKER;
    roleRef.current = 'MIS_USER';
    render(<AdminLayout><div /></AdminLayout>);
    expect(await screen.findByRole('link', { name: /Visibility Audit/ })).toBeInTheDocument();
    expect(campaignsLink()).toBeNull();
    expect(probe.calls).toBe(1);
  });

  it.each([
    ['visibility off', { ...HISTORY_MARKER, visibilityEnabled: false }],
    ['amount-upload mode', { ...HISTORY_MARKER, visibilityCaptureMode: 'AMOUNT_UPLOAD' }],
    ['campaignHistory not strictly true', { ...OFF, visibilityConfig: { ...OFF.visibilityConfig, campaignHistory: 'yes' } }],
    ['empty campaignPeriods', { ...OFF, visibilityConfig: { ...OFF.visibilityConfig, campaignPeriods: [] } }],
  ])('%s → neither entry, no probe', (_l, s) => {
    settingsRef.current = s;
    render(<AdminLayout><div /></AdminLayout>);
    expect(auditLink()).toBeNull();
    expect(campaignsLink()).toBeNull();
    roleRef.current = 'MIS_USER';
    render(<AdminLayout><div /></AdminLayout>);
    expect(auditLink()).toBeNull();
    expect(probe.calls).toBe(0);
  });

  it('GIFSY_ADMIN with history → still neither entry', () => {
    settingsRef.current = HISTORY_MARKER;
    roleRef.current = 'GIFSY_ADMIN';
    render(<AdminLayout><div /></AdminLayout>);
    expect(auditLink()).toBeNull();
    expect(campaignsLink()).toBeNull();
  });
});
