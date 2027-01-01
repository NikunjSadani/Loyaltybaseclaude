/// <reference types="vitest/globals" />
/**
 * VLC — Sales Visibility list on a visibility CAMPAIGNS tenant (VISIBILITY-CAMPAIGNS-DESIGN.md "Scope + capture").
 *
 * VLC1: outlets grouped by campaign, each group under its campaign card (name, months, outlet count, instructions)
 * VLC2: "N outlets in your team are not in a campaign this month" banner (loud, never silent)
 * VLC3: a held capture (SUBMITTED + hold on the server) reads "waiting" for the rep — no capture button
 * VLC4: a rejected campaign capture shows its reason + Recapture
 * VLC5: no campaign keys from the server (switch off — the Bajaj payload) → no cards, no banner, the plain list of before
 */

import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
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
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

const getSalesEligible = vi.fn();
vi.mock('@/lib/visibility', () => ({
  visibilityApi: {
    getSalesEligible: () => getSalesEligible(),
    getSalesForm: vi.fn(() => new Promise(() => undefined)),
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
  outletCode: 'X', zone: null, state: null, outletType: null, captureId: null, status: null, currentVersion: null,
  rejectionReason: null, windowState: 'due', canCapture: true, ...over,
});
const CAMP_A = { id: 'ca', name: 'Alpha campaign', startMonth: '2027-01', endMonth: '2027-01', instructions: 'Shoot the chiller.', sampleImages: [] };
const CAMP_B = { id: 'cb', name: 'Beta campaign', startMonth: '2027-01', endMonth: '2027-02', instructions: null, sampleImages: [] };

const CAMPAIGN_RESP = {
  windowKey: '2027-01-P1', window: { startDay: 1, endDay: 31 }, levelAllowed: true, members: [],
  notInCampaign: 3,
  outlets: [
    row({ outletId: 'b1', outletCode: 'B1', outletName: 'Beta Store', campaign: CAMP_B }),
    row({ outletId: 'a1', outletCode: 'A1', outletName: 'Alpha Store', campaign: CAMP_A }),
    row({ outletId: 'a2', outletCode: 'A2', outletName: 'Held Store', campaign: CAMP_A, captureId: 'cap-h', status: 'SUBMITTED', currentVersion: 1, windowState: 'awaiting' }),
    row({ outletId: 'a3', outletCode: 'A3', outletName: 'Rejected Store', campaign: CAMP_A, captureId: 'cap-r', status: 'REJECTED', currentVersion: 1, windowState: 'rejected', rejectionReason: 'Blurry', rejectionReasonText: 'The chiller is not visible' }),
  ],
};

beforeEach(() => { getSalesEligible.mockReset(); });

describe('VLC — campaign list', () => {
  it('VLC1: groups outlets under each campaign card', async () => {
    getSalesEligible.mockResolvedValue({ success: true, data: CAMPAIGN_RESP });
    render(<SalesVisibilityPage />);
    const a = await screen.findByTestId('campaign-section-ca');
    const b = screen.getByTestId('campaign-section-cb');
    // Alphabetical by campaign name.
    expect(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(a).getByText('Alpha campaign')).toBeInTheDocument();
    expect(within(a).getByText(/January 2027 · 3 outlets/)).toBeInTheDocument();
    expect(within(a).getByText('Alpha Store')).toBeInTheDocument();
    expect(within(a).queryByText('Beta Store')).toBeNull();
    expect(within(b).getByText('Beta Store')).toBeInTheDocument();
    expect(within(b).getByText(/January 2027 – February 2027 · 1 outlet$/)).toBeInTheDocument();
    // Instructions fold behind a toggle in the list.
    const toggle = within(a).getByRole('button', { name: /show instructions/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(within(a).getByText('Shoot the chiller.')).toBeVisible();
  });

  it('VLC2: shows how many team outlets are not in a campaign', async () => {
    getSalesEligible.mockResolvedValue({ success: true, data: CAMPAIGN_RESP });
    render(<SalesVisibilityPage />);
    expect((await screen.findByTestId('not-in-campaign-banner')).textContent).toContain(
      '3 outlets in your team are not in a campaign this month.',
    );
  });

  it('VLC3: a held capture is still "waiting" for the rep (no capture button)', async () => {
    getSalesEligible.mockResolvedValue({ success: true, data: CAMPAIGN_RESP });
    render(<SalesVisibilityPage />);
    const held = (await screen.findByText('Held Store')).closest('div.flex.items-center.gap-3') as HTMLElement;
    expect(within(held).getByText(/waiting for review/i)).toBeInTheDocument();
    expect(within(held).queryByRole('button', { name: /capture/i })).toBeNull();
  });

  it('VLC4: a rejected campaign capture shows the reason and offers Recapture', async () => {
    getSalesEligible.mockResolvedValue({ success: true, data: CAMPAIGN_RESP });
    render(<SalesVisibilityPage />);
    const rej = (await screen.findByText('Rejected Store')).closest('div.flex.items-center.gap-3') as HTMLElement;
    expect(within(rej).getByText(/The chiller is not visible/)).toBeInTheDocument();
    expect(within(rej).getByRole('button', { name: /recapture/i })).toBeInTheDocument();
  });

  it('VLC5: the server sends no campaign keys (switch off — the Bajaj payload) → plain list, no cards, no banner', async () => {
    const plain = {
      windowKey: '2027-01-P1', window: { startDay: 1, endDay: 31 }, levelAllowed: true, members: [],
      outlets: [row({ outletId: 'p1', outletName: 'Plain Store' })],
    };
    getSalesEligible.mockResolvedValue({ success: true, data: plain });
    render(<SalesVisibilityPage />);
    expect(await screen.findByText('Plain Store')).toBeInTheDocument();
    expect(screen.queryByTestId(/^campaign-section-/)).toBeNull();
    expect(screen.queryByTestId('not-in-campaign-banner')).toBeNull();
    expect(screen.queryByText(/Campaign/)).toBeNull();
  });
});
