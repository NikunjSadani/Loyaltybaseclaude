/// <reference types="vitest/globals" />
/**
 * VCP — /admin/visibility-campaigns route.
 *
 * VCP1: the route guard admits CLIENT_ADMIN + GIFSY_ADMIN only (MIS_USER / GIFSY_STAFF / sales bounced by RequireAuth).
 * VCP2: switch OFF (Bajaj) → the page shows only the "not turned on" note; no campaign request.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect } from 'vitest';

const requireAuth = vi.hoisted(() => vi.fn());
vi.mock('@/components/auth/require-auth', () => ({
  RequireAuth: (p: { allowedRoles: string[]; children: React.ReactNode }) => { requireAuth(p.allowedRoles); return <>{p.children}</>; },
}));
vi.mock('@/lib/gifsy-settings', () => ({
  useGifsySettings: () => ({ visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL', visibilityConfig: { outletScope: [], frequencyPerMonth: 1, allowedSalesLevels: [], geoFence: { enabled: false, radiusMeters: 50 } } }),
  useGifsySettingsReady: () => true,
}));
const list = vi.hoisted(() => vi.fn());
vi.mock('@/lib/visibility-campaigns', async () => {
  const actual = await vi.importActual<typeof import('@/lib/visibility-campaigns')>('@/lib/visibility-campaigns');
  return { ...actual, visibilityCampaignsApi: { ...actual.visibilityCampaignsApi, list } };
});

import Layout from '../layout';
import Page from '../page';

describe('VCP — /admin/visibility-campaigns', () => {
  it('VCP1: guarded to CLIENT_ADMIN + GIFSY_ADMIN', () => {
    render(<Layout><div>child</div></Layout>);
    expect(requireAuth).toHaveBeenCalledWith(['CLIENT_ADMIN', 'GIFSY_ADMIN']);
  });

  it('VCP2: switch off → only the note, nothing fetched', () => {
    render(<Page />);
    expect(screen.getByRole('heading', { name: /visibility campaigns/i })).toBeInTheDocument();
    expect(screen.getByTestId('campaigns-off')).toHaveTextContent('Visibility campaigns are not turned on for this client.');
    expect(list).not.toHaveBeenCalled();
  });
});
