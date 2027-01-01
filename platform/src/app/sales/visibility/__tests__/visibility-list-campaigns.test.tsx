/// <reference types="vitest/globals" />
/**
 * VLC — Sales Visibility list on a visibility CAMPAIGNS tenant (VISIBILITY-CAMPAIGNS-DESIGN.md "Scope + capture").
 *
 * Campaigns are ADDITIVE (owner 2027-01-01): standing outlets (`campaign: null`) stay in the list; campaign outlets are
 * added, grouped under their campaign card.
 *
 * VLC1: campaign outlets grouped by campaign, each group under its campaign card (name, months, outlet count, instructions)
 * VLC2: standing outlets stay listed after the campaign groups (plain heading, no card); no "not in a campaign" banner
 * VLC2b: a campaigns tenant whose list is standing-only → the plain list of before (no heading, no cards)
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
  outlets: [
    row({ outletId: 's1', outletCode: 'S1', outletName: 'Standing Store', campaign: null }),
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

  it('VLC2: standing outlets stay listed after the campaign groups; no "not in a campaign" banner', async () => {
    getSalesEligible.mockResolvedValue({ success: true, data: CAMPAIGN_RESP });
    render(<SalesVisibilityPage />);
    const standing = await screen.findByTestId('campaign-section-standing');
    expect(within(standing).getByText('Standing outlets')).toBeInTheDocument();
    expect(within(standing).getByText('Standing Store')).toBeInTheDocument();
    expect(within(standing).queryByText(/campaign/i)).toBeNull();
    // Campaign groups first, standing last.
    const b = screen.getByTestId('campaign-section-cb');
    expect(b.compareDocumentPosition(standing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // A standing outlet is capturable like any other.
    const rowEl = within(standing).getByText('Standing Store').closest('div.flex.items-center.gap-3') as HTMLElement;
    expect(within(rowEl).getByRole('button', { name: /^capture$/i })).toBeInTheDocument();
    expect(screen.queryByTestId('not-in-campaign-banner')).toBeNull();
    expect(screen.queryByText(/not in a campaign/i)).toBeNull();
  });

  it('VLC2b: campaigns on but only standing outlets this month → the plain list of before', async () => {
    const standingOnly = {
      windowKey: '2027-01-P1', window: { startDay: 1, endDay: 31 }, levelAllowed: true, members: [],
      outlets: [row({ outletId: 's1', outletName: 'Standing Store', campaign: null })],
    };
    getSalesEligible.mockResolvedValue({ success: true, data: standingOnly });
    render(<SalesVisibilityPage />);
    expect(await screen.findByText('Standing Store')).toBeInTheDocument();
    expect(screen.queryByTestId(/^campaign-section-/)).toBeNull();
    expect(screen.queryByText('Standing outlets')).toBeNull();
    expect(screen.queryByText(/campaign/i)).toBeNull();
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

  it('VLC6: TWO STREAMS — one outlet in the standing section AND under its campaign, each with its own status + button', async () => {
    const twoStreams = {
      windowKey: '2027-01-P1', window: { startDay: 1, endDay: 31 }, levelAllowed: true, members: [],
      outlets: [
        // Standing stream: already captured (waiting) → no button.
        row({ outletId: 'd1', outletCode: 'D1', outletName: 'Dual Store', campaign: null, campaignId: null, rowKey: 'd1',
          captureId: 'cap-s', status: 'SUBMITTED', currentVersion: 1, windowState: 'awaiting' }),
        // Campaign stream of the SAME outlet: still due → Capture.
        row({ outletId: 'd1', outletCode: 'D1', outletName: 'Dual Store', campaign: CAMP_A, campaignId: 'ca', rowKey: 'd1:ca' }),
      ],
    };
    getSalesEligible.mockResolvedValue({ success: true, data: twoStreams });
    render(<SalesVisibilityPage />);
    const campaignSec = await screen.findByTestId('campaign-section-ca');
    const standingSec = screen.getByTestId('campaign-section-standing');
    // Never de-duplicated by outletId: the outlet shows in BOTH sections, each row keyed by its stream.
    const campRow = within(campaignSec).getByTestId('vis-row-d1:ca');
    const standRow = within(standingSec).getByTestId('vis-row-d1');
    expect(within(campRow).getByText('Dual Store')).toBeInTheDocument();
    expect(within(standRow).getByText('Dual Store')).toBeInTheDocument();
    expect(within(campaignSec).getByText(/January 2027 · 1 outlet$/)).toBeInTheDocument();
    // Own status per stream.
    expect(within(standRow).getByText(/waiting for review/i)).toBeInTheDocument();
    expect(within(standRow).queryByRole('button', { name: /capture/i })).toBeNull();
    expect(within(campRow).getByRole('button', { name: /^capture$/i })).toBeInTheDocument();
    // Only the campaign stream is due.
    expect(screen.getByTestId('visibility-due-badge')).toHaveTextContent('1 due');
  });

  it('VLC7: TWO STREAMS — Capture on the campaign row opens the sheet for THAT stream (form asked with its campaignId)', async () => {
    const { visibilityApi } = await import('@/lib/visibility');
    const getSalesForm = visibilityApi.getSalesForm as unknown as ReturnType<typeof vi.fn>;
    getSalesForm.mockClear();
    const twoStreams = {
      windowKey: '2027-01-P1', window: { startDay: 1, endDay: 31 }, levelAllowed: true, members: [],
      outlets: [
        row({ outletId: 'd1', outletCode: 'D1', outletName: 'Dual Store', campaign: null, campaignId: null, rowKey: 'd1' }),
        row({ outletId: 'd1', outletCode: 'D1', outletName: 'Dual Store', campaign: CAMP_A, campaignId: 'ca', rowKey: 'd1:ca' }),
      ],
    };
    getSalesEligible.mockResolvedValue({ success: true, data: twoStreams });
    render(<SalesVisibilityPage />);
    const campRow = await screen.findByTestId('vis-row-d1:ca');
    fireEvent.click(within(campRow).getByRole('button', { name: /^capture$/i }));
    expect(await screen.findByTestId('sheet-campaign-name')).toHaveTextContent('Campaign: Alpha campaign');
    expect(getSalesForm).toHaveBeenLastCalledWith('d1', 'ca');
    // Close, then the STANDING row of the same outlet → the tenant stream (no campaignId).
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(within(screen.getByTestId('vis-row-d1')).getByRole('button', { name: /^capture$/i }));
    await screen.findByText('Visibility Capture');
    expect(screen.queryByTestId('sheet-campaign-name')).toBeNull();
    expect(getSalesForm.mock.calls[getSalesForm.mock.calls.length - 1]).toEqual(['d1']);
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
    expect(screen.queryByText('Standing outlets')).toBeNull();
    expect(screen.queryByText(/Campaign/)).toBeNull();
  });
});
