/// <reference types="vitest/globals" />
/**
 * VDL — the Tasks / outlet-card deep link into the Visibility list on a CAMPAIGNS tenant (two capture streams).
 *
 * VDL1: ?outletId=X&campaignId=C → opens the CAMPAIGN row of X (not its standing row); the sheet asks for
 *       getSalesForm(X, C)
 * VDL2: ?outletId=X alone → opens the STANDING row of X; the sheet asks for getSalesForm(X) (no campaignId)
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('@/lib/location-required', () => ({ isLocationRequired: () => false }));
vi.mock('@/lib/use-location-setting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-location-setting')>()),
  useLocationSetting: () => ({ lastKnown: false, gateEnabled: false, requireForForm: false, captureHold: false, settingsNote: false }),
}));
vi.mock('@/lib/platform/use-outlet-type-labels', async () =>
  (await import('@/lib/platform/__tests__/outlet-type-labels-test-double')).outletTypeLabelsModule);

vi.mock('@/lib/gifsy-settings', () => ({
  useGifsySettings: () => ({ visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL', visibilityConfig: { campaigns: true } }),
  useGifsySettingsReady: () => true,
}));
const search = vi.hoisted(() => ({ qs: '' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(search.qs),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

const getSalesEligible = vi.fn();
const getSalesForm = vi.fn(() => new Promise(() => undefined));
vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    getSalesEligible: () => getSalesEligible(),
    getSalesForm: (...a: unknown[]) => (getSalesForm as unknown as (...x: unknown[]) => unknown)(...a),
    submitCapture: vi.fn(),
    resubmitCapture: vi.fn(),
    getOutletStatus: vi.fn(),
    getFenceDistance: vi.fn(),
    getSalesCapturePhotos: vi.fn(),
    uploadMedia: vi.fn(),
  },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
}));

import SalesVisibilityPage from '../page';

const row = (over: Record<string, unknown>) => ({
  outletCode: 'D1', zone: null, state: null, outletType: null, captureId: null, status: null, currentVersion: null,
  rejectionReason: null, windowState: 'due', canCapture: true, ...over,
});
const CAMP = { id: 'ca', name: 'Alpha campaign', startMonth: '2027-01', endMonth: '2027-01', instructions: null, sampleImages: [] };

// Both streams of the SAME outlet are due — the deep link alone decides which row opens.
const TWO_STREAMS = {
  windowKey: '2027-01-P1', window: { startDay: 1, endDay: 31 }, levelAllowed: true, members: [],
  outlets: [
    row({ outletId: 'd1', outletName: 'Dual Store', campaign: null, campaignId: null, rowKey: 'd1' }),
    row({ outletId: 'd1', outletName: 'Dual Store', campaign: CAMP, campaignId: 'ca', rowKey: 'd1:ca' }),
  ],
};

beforeEach(() => {
  getSalesEligible.mockReset();
  getSalesForm.mockClear();
  getSalesEligible.mockResolvedValue({ success: true, data: TWO_STREAMS });
});

describe('VDL — deep link opens the right capture stream', () => {
  it('VDL1: ?outletId=d1&campaignId=ca → the CAMPAIGN row; form asked with the campaignId', async () => {
    search.qs = 'outletId=d1&campaignId=ca';
    render(<SalesVisibilityPage />);
    expect(await screen.findByTestId('sheet-campaign-name')).toHaveTextContent('Campaign: Alpha campaign');
    expect(getSalesForm).toHaveBeenCalledWith('d1', 'ca');
    expect(getSalesForm.mock.calls.every((c: unknown[]) => c[1] === 'ca')).toBe(true);
  });

  it('VDL2: ?outletId=d1 alone → the STANDING row; form asked without a campaignId', async () => {
    search.qs = 'outletId=d1';
    render(<SalesVisibilityPage />);
    expect(await screen.findByText('Visibility Capture')).toBeInTheDocument();
    expect(screen.queryByTestId('sheet-campaign-name')).toBeNull();
    expect(getSalesForm).toHaveBeenCalled();
    expect(getSalesForm.mock.calls.every((c: unknown[]) => c.length === 1 && c[0] === 'd1')).toBe(true);
  });
});
