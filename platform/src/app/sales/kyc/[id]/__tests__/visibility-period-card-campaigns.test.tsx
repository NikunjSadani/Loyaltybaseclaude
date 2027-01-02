/// <reference types="vitest/globals" />
/**
 * VPCC — Sales outlet-detail "Visibility — this period" card on a visibility CAMPAIGNS tenant (two capture streams).
 *
 * VPCC1: standing outlet also in a live campaign → a "Standing" section AND a campaign section, each with its own
 *        windows + Capture button (the campaign's link carries &campaignId=); the campaign status is read with its id
 * VPCC2: campaign-only outlet (standing call: not in scope) → NO standing section / refusal, only the campaign section
 * VPCC3: a campaign stream whose status read fails → its section SAYS so (never silently dropped)
 * VPCC4: `campaigns: []` (campaigns tenant, no live campaign) → the single card of before (no section headings)
 */

import React, { Suspense, act } from 'react';
import { render, screen, within } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';
import type { GifsySettings } from '@/types';
import { DEFAULT_SETTINGS } from '@/lib/gifsy-settings';
import type { OutletStatusResponse } from '@/lib/visibility-types';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('@/lib/sales-role', () => ({ getRole: () => 'XSR', hasTeamView: () => false }));

let mockSettings: GifsySettings = DEFAULT_SETTINGS;
vi.mock('@/lib/gifsy-settings', async (importOriginal) => {
  const actual = await importOriginal() as typeof import('@/lib/gifsy-settings');
  return { ...actual, useGifsySettings: () => mockSettings };
});

const getOutletStatus = vi.fn();
vi.mock('@/lib/visibility', () => ({
  visibilityApi: { getOutletStatus: (id: string, campaignId?: string) => getOutletStatus(id, campaignId) },
  mediaViewUrl: (k: string) => `/api/visibility/captures/media?key=${k}`,
}));

import SalesKYCDetailPage from '../page';

const SUBMISSION = {
  id: 'KYC42',
  status: 'APPROVED',
  submittedAt: '2026-05-01T00:00:00.000Z',
  rejectionReason: null,
  user: { id: 'u1', name: 'Anil XSR', phone: '9900000011', role: 'SALES_XSR' },
  partner: {
    id: 'p1', businessName: 'Mehta Distributors', ownerName: 'Mehta',
    address: '12 Market Rd', city: 'Pune', state: 'Maharashtra',
    outlets: [{ id: 'OUT9', name: 'Mehta Distributors', outletCode: 'W123', phone: '9900000011',
      city: 'Pune', state: 'Maharashtra', pincode: '411001', outletType: { code: 'SSS' } }],
  },
  documents: [],
  statusHistory: [],
};

const CAMPAIGN = { id: 'C1', name: 'Olive Jan push', startMonth: '2026-07', endMonth: '2026-07', instructions: null, sampleImages: [] };

function status(over: Partial<OutletStatusResponse>): OutletStatusResponse {
  return {
    outlet: { outletId: 'OUT9', outletCode: 'W123', outletName: 'Mehta Distributors', outletType: { code: 'SSS', name: 'SSS' } },
    inScope: true,
    notInScopeReason: null,
    canCapture: true,
    windows: [
      { windowKey: '2026-07-P1', startDay: 1, endDay: 31, closed: false, captureId: null, status: null, currentVersion: null, rejectionReason: null, state: 'due' },
    ],
    ...over,
  };
}

async function renderPage() {
  const params = Promise.resolve({ id: 'KYC42' });
  await act(async () => {
    render(
      <Suspense fallback={<div>Loading…</div>}>
        <SalesKYCDetailPage params={params} />
      </Suspense>,
    );
    await params;
  });
}

beforeEach(() => {
  mockSettings = { ...DEFAULT_SETTINGS, visibilityEnabled: true, visibilityCaptureMode: 'PHOTO_APPROVAL' };
  getOutletStatus.mockReset();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ success: true, data: { submission: SUBMISSION } }),
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('VPCC — outlet visibility card, campaigns tenant (two streams)', () => {
  it('VPCC1: standing + campaign → one section per stream, each with its own Capture link', async () => {
    getOutletStatus.mockImplementation((_id: string, cid?: string) => Promise.resolve({
      success: true,
      data: cid
        ? status({ campaignId: 'C1', campaign: CAMPAIGN, campaigns: [CAMPAIGN],
            windows: [{ windowKey: '2026-07-P1', startDay: 1, endDay: 31, closed: false, captureId: 'k9', status: 'REJECTED', currentVersion: 1, rejectionReason: null, rejectionReasonText: 'Wrong shelf', state: 'rejected' }] })
        : status({ campaignId: null, campaign: null, campaigns: [CAMPAIGN],
            windows: [{ windowKey: '2026-07-P1', startDay: 1, endDay: 31, closed: false, captureId: 's1', status: 'APPROVED', currentVersion: 1, rejectionReason: null, state: 'approved' }] }),
    }));
    await renderPage();
    const standing = await screen.findByTestId('visibility-stream-standing');
    const camp = await screen.findByTestId('visibility-stream-C1');
    expect(within(standing).getByTestId('visibility-stream-label-standing')).toHaveTextContent('Standing');
    expect(within(camp).getByTestId('visibility-stream-label-C1')).toHaveTextContent('Olive Jan push');
    // Standing is approved → no capture button there; the campaign stream is sent back → its own button + reason.
    expect(within(standing).queryByTestId('visibility-capture-cta')).toBeNull();
    expect(within(camp).getByTestId('visibility-reason-2026-07-P1-C1')).toHaveTextContent('Rejected: Wrong shelf');
    expect(within(camp).getByTestId('visibility-capture-cta-C1').closest('a'))
      .toHaveAttribute('href', '/sales/visibility?outletId=OUT9&campaignId=C1');
    expect(getOutletStatus).toHaveBeenCalledWith('OUT9', undefined);
    expect(getOutletStatus).toHaveBeenCalledWith('OUT9', 'C1');
    expect(screen.getAllByTestId('visibility-period-card')).toHaveLength(1);
  });

  it('VPCC2: campaign-only outlet → no standing section / refusal, only the campaign section', async () => {
    getOutletStatus.mockImplementation((_id: string, cid?: string) => Promise.resolve({
      success: true,
      data: cid
        ? status({ campaignId: 'C1', campaign: CAMPAIGN, campaigns: [CAMPAIGN] })
        : status({ inScope: false, canCapture: false, windows: [], campaignId: null, campaign: null, campaigns: [CAMPAIGN],
            notInScopeReason: 'This outlet is captured under the campaign "Olive Jan push".' }),
    }));
    await renderPage();
    const camp = await screen.findByTestId('visibility-stream-C1');
    expect(screen.queryByTestId('visibility-stream-standing')).toBeNull();
    expect(screen.queryByTestId('visibility-not-in-scope')).toBeNull();
    expect(screen.queryByText(/captured under the campaign/)).toBeNull();
    expect(within(camp).getByTestId('visibility-capture-cta-C1').closest('a'))
      .toHaveAttribute('href', '/sales/visibility?outletId=OUT9&campaignId=C1');
  });

  it('VPCC3: a failed campaign status read is said in its section', async () => {
    getOutletStatus.mockImplementation((_id: string, cid?: string) => cid
      ? Promise.resolve({ success: false, error: 'boom' })
      : Promise.resolve({ success: true, data: status({ campaignId: null, campaign: null, campaigns: [CAMPAIGN] }) }));
    await renderPage();
    expect(await screen.findByTestId('visibility-stream-error-C1')).toHaveTextContent("Couldn't load this campaign's visibility status");
    expect(screen.getByTestId('visibility-stream-standing')).toBeInTheDocument();
    expect(screen.getByTestId('visibility-capture-cta').closest('a')).toHaveAttribute('href', '/sales/visibility?outletId=OUT9');
  });

  it('VPCC4: campaigns tenant with no live campaign → the single card of before', async () => {
    getOutletStatus.mockResolvedValue({ success: true, data: status({ campaignId: null, campaign: null, campaigns: [] }) });
    await renderPage();
    const cta = await screen.findByTestId('visibility-capture-cta');
    expect(cta.closest('a')).toHaveAttribute('href', '/sales/visibility?outletId=OUT9');
    expect(screen.queryByTestId('visibility-stream-standing')).toBeNull();
    expect(getOutletStatus).toHaveBeenCalledTimes(1);
  });
});
