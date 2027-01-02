/// <reference types="vitest/globals" />
/**
 * Admin User Accounts page — "Auditor" badge (Visibility campaigns, VISIBILITY-CAMPAIGNS-DESIGN.md "Auditor role").
 *
 * AUD1: campaigns tenant + head office → MIS users with a LIVE grant get the badge (a turned-off grant does not)
 * AUD2: switch off (Bajaj and every other tenant) → no grants request, no badge
 * AUD3: an MIS viewer (cannot read grants) → no grants request
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';

const env = vi.hoisted(() => ({ role: 'CLIENT_ADMIN', campaigns: true, config: null as Record<string, unknown> | null }));
vi.mock('@/lib/admin-session', () => ({ useAdminSession: () => ({ role: env.role, name: 'HO', userId: 'self', canManageSchemes: false }) }));
vi.mock('@/lib/platform/client-config-context', () => ({
  useClientConfig: () => ({ branding: { displayName: 'Deoleo' } }),
}));
vi.mock('@/lib/auth-client', () => ({ getAssumedBrand: () => null }));
vi.mock('@/lib/use-permissions', () => ({
  STAFF_ROLE: 'GIFSY_STAFF',
  usePermissions: () => ({ role: env.role, permissions: [], ready: true, error: false, has: () => true, retry: () => {} }),
}));
vi.mock('@/lib/gifsy-settings', () => ({
  useGifsySettings: () => ({
    visibilityEnabled: true,
    visibilityCaptureMode: 'PHOTO_APPROVAL',
    visibilityConfig: env.config ?? (env.campaigns ? { campaigns: true } : {}),
  }),
  useGifsySettingsReady: () => true,
}));

import AdminUsersPage from '../page';

const USERS = [
  { id: 'm1', name: 'Mira', email: null, phone: '9000000001', role: 'MIS_USER', status: 'ACTIVE', outletCode: null, additionalOutletCount: 0 },
  { id: 'm2', name: 'Mo', email: null, phone: '9000000002', role: 'MIS_USER', status: 'ACTIVE', outletCode: null, additionalOutletCount: 0 },
  { id: 'a1', name: 'Head', email: null, phone: '9000000003', role: 'CLIENT_ADMIN', status: 'ACTIVE', outletCode: null, additionalOutletCount: 0 },
];
const GRANTS = {
  grants: [
    { userId: 'm1', active: true, revokedAt: null },
    { userId: 'm2', active: false, revokedAt: '2026-12-30T00:00:00Z' },
    { userId: 'a1', active: true, revokedAt: null }, // never a badge on a non-MIS row
  ],
  eligibleUsers: [],
};

function installFetch(grantsFail = false) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    calls.push(url);
    if (grantsFail && url.startsWith('/api/visibility/audit/grants')) {
      return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ success: false, error: 'Server error' }) });
    }
    const body = url.startsWith('/api/admin/users')
      ? { success: true, data: { users: USERS, pagination: { page: 1, limit: 20, total: USERS.length, pages: 1, hasNextPage: false, hasPrevPage: false } } }
      : url.startsWith('/api/visibility/audit/grants')
        ? { success: true, data: GRANTS }
        : { success: true, data: {} };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  }));
  return { calls };
}

beforeEach(() => { env.role = 'CLIENT_ADMIN'; env.campaigns = true; env.config = null; });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('User Accounts — Visibility Auditor badge', () => {
  it('AUD1: campaigns tenant + head office → badge on MIS users with a live grant only', async () => {
    const { calls } = installFetch();
    render(<AdminUsersPage />);
    expect(await screen.findByTestId('auditor-badge-m1')).toHaveTextContent('Auditor');
    expect(screen.queryByTestId('auditor-badge-m2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('auditor-badge-a1')).not.toBeInTheDocument();
    expect(calls.filter((u) => u.startsWith('/api/visibility/audit/grants'))).toHaveLength(1);
  });

  it('AUD2: switch off (Bajaj) → no grants request, no badge', async () => {
    env.campaigns = false;
    const { calls } = installFetch();
    render(<AdminUsersPage />);
    await screen.findByText('Mira');
    expect(screen.queryByTestId('auditor-badge-m1')).not.toBeInTheDocument();
    expect(calls.some((u) => u.startsWith('/api/visibility/audit'))).toBe(false);
  });

  it('AUD3: an MIS viewer → no grants request', async () => {
    env.role = 'MIS_USER';
    const { calls } = installFetch();
    render(<AdminUsersPage />);
    await screen.findByText('Mira');
    expect(calls.some((u) => u.startsWith('/api/visibility/audit'))).toBe(false);
    expect(screen.queryByTestId('auditor-badge-error')).not.toBeInTheDocument();
  });

  it('AUD4: campaigns tenant + the grants read fails → a visible notice, not silently no badges', async () => {
    const { calls } = installFetch(true);
    render(<AdminUsersPage />);
    expect(await screen.findByTestId('auditor-badge-error')).toHaveTextContent("Couldn't load Visibility Auditor badges");
    expect(screen.queryByTestId('auditor-badge-m1')).not.toBeInTheDocument();
    expect(calls.filter((u) => u.startsWith('/api/visibility/audit/grants'))).toHaveLength(1);
  });

  it('AUD5: switch off (Bajaj) → never the grants notice', async () => {
    env.campaigns = false;
    installFetch(true);
    render(<AdminUsersPage />);
    await screen.findByText('Mira');
    expect(screen.queryByTestId('auditor-badge-error')).not.toBeInTheDocument();
  });

  // Owner 2027-01-02: auditors keep reviewing after a switch-off — the badge follows campaign history too.
  it.each([
    ['campaignHistory marker', { campaignHistory: true }],
    ['recorded campaignPeriods', { campaignPeriods: [{ fromMonth: '2026-11', toMonth: '2026-12' }] }],
  ])('AUD6: switched OFF with %s → badge still shown', async (_l, cfg) => {
    env.config = cfg;
    const { calls } = installFetch();
    render(<AdminUsersPage />);
    expect(await screen.findByTestId('auditor-badge-m1')).toHaveTextContent('Auditor');
    expect(calls.filter((u) => u.startsWith('/api/visibility/audit/grants'))).toHaveLength(1);
  });

  it('AUD7: empty campaignPeriods / non-true marker → no grants request', async () => {
    env.config = { campaignHistory: 'yes', campaignPeriods: [] };
    const { calls } = installFetch();
    render(<AdminUsersPage />);
    await screen.findByText('Mira');
    expect(calls.some((u) => u.startsWith('/api/visibility/audit'))).toBe(false);
  });
});
