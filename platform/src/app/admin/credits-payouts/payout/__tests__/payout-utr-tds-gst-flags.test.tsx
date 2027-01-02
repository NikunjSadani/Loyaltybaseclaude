/// <reference types="vitest/globals" />
/**
 * /admin/credits-payouts/payout — UTR apply: `tdsRaisedOnPaid.gstFlags` (§14-3) is shown as its own alert;
 * absent → nothing extra (the "194C TDS raised" note is unchanged).
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/admin/credits-payouts/payout',
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/lib/admin-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/admin-session')>();
  return { ...actual, useAdminSession: vi.fn() };
});

import { useAdminSession } from '@/lib/admin-session';
import PayoutDownloadPage from '../page';

const DOWNLOAD = {
  id: 'd1', downloadCode: 'PD-2026-06-001', period: '2026-06', groupType: 'STANDARD', status: 'PARTIALLY_PAID',
  downloadedAt: '2026-06-26T00:00:00.000Z', totalAmountPaise: 1000000, _count: { entries: 1 },
};
const PREVIEW = {
  headerError: null, problemRows: [] as unknown[], problemRowCount: 0, problemRowsTruncated: false, hasErrors: false,
  canProceed: true, summary: { total: 1, ok: 1, skipped: 0, errors: 0, paidCount: 1, failedCount: 0 },
};

function mockFetch(applyData: Record<string, unknown>) {
  const json = (payload: unknown) => Promise.resolve({ ok: true, json: async () => payload, blob: async () => new Blob() });
  global.fetch = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/reversals')) return json({ success: true, data: { reversals: [], pagination: null } });
    if (url.includes('/fields')) return json({ success: true, data: [] });
    // An API without the background apply (2027-01-01) → the synchronous fallback (the job flow: payout-utr-apply-job.test.tsx).
    if (url.includes('/utr-apply-jobs')) {
      return Promise.resolve({ ok: false, status: 404, json: async () => ({ success: false, error: 'Cannot POST /v1/admin/credits/payout-downloads/d1/utr-apply-jobs' }) });
    }
    if (url.includes('/utr?apply=true')) return json({ success: true, data: applyData });
    if (url.includes('/utr')) return json({ success: true, data: { parseResult: PREVIEW } });
    if (url.includes('/payout-downloads')) return json({ success: true, data: [DOWNLOAD] });
    return json({ success: true, data: [] });
  }) as unknown as typeof fetch;
}

async function driveToApply(container: HTMLElement) {
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'd1' } });
  const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(fileInput, { target: { files: [new File([new Uint8Array([1])], 'utr.xlsx')] } });
  fireEvent.click(await screen.findByText('Apply UTR Results'));
}

describe('Payout UTR apply — TDS invoices without GST (group GSTIN unusable)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useAdminSession).mockReturnValue({
      role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Test Admin', userId: '', canManageSchemes: true,
    } as ReturnType<typeof useAdminSession>);
  });

  it('shows the flagged outlets as an alert', async () => {
    mockFetch({
      paidCount: 1, failedCount: 0, skippedCount: 0,
      tdsRaisedOnPaid: {
        invoices: 1, recoveryRows: 0,
        gstFlags: [{ outletCode: 'BJ7', reason: "TDS invoice issued without GST — the outlet has no GSTIN of its own and its PAN (…234F) does not match the PAN inside its group's GSTIN (…999Z) — correct the PAN, or give the outlet its own GSTIN" }],
      },
    });
    const { container } = render(<PayoutDownloadPage />);
    await driveToApply(container);
    const box = await screen.findByTestId('invoice-gst-flags');
    expect(box).toHaveAttribute('role', 'alert');
    expect(box).toHaveTextContent("1 outlet got its TDS invoice without GST — the group GSTIN couldn't be used:");
    expect(box).toHaveTextContent('BJ7');
    expect(box).toHaveTextContent('(…234F)');
    expect((await screen.findByTestId('utr-tds-raised-on-paid')).textContent)
      .toBe('194C TDS raised on payment: 1 TDS invoice, 0 recovery rows');
  });

  it('shows no alert when tdsRaisedOnPaid has no gstFlags', async () => {
    mockFetch({ paidCount: 3, failedCount: 0, skippedCount: 0, tdsRaisedOnPaid: { invoices: 2, recoveryRows: 1 } });
    const { container } = render(<PayoutDownloadPage />);
    await driveToApply(container);
    await screen.findByTestId('utr-tds-raised-on-paid');
    expect(screen.queryByTestId('invoice-gst-flags')).toBeNull();
  });
});
