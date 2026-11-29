/// <reference types="vitest/globals" />
/**
 * /admin/credits-payouts/payout — "Generate & Download": the payout-download summary's `invoiceGstFlags` (§14-3, TDS
 * invoices raised when paid that will be issued WITHOUT GST) is shown as its own alert; absent → nothing extra.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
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
vi.mock('@/lib/download', () => ({ downloadBlob: vi.fn() }));

import { useAdminSession } from '@/lib/admin-session';
import PayoutDownloadPage from '../page';

const EMPTY_SUMMARY = {
  downloadId: 'd1', downloadCode: 'PD-1', period: '2026-10', createdAt: '2026-11-16T00:00:00.000Z',
  reversalHeld: { count: 0, paise: 0, entries: [] },
  tdsCreditApplied: { count: 0, paise: 0, lines: [] },
};

let summaryData: Record<string, unknown> = EMPTY_SUMMARY;
const summaryCalls: string[] = [];

function install() {
  const json = (payload: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => payload, blob: async () => new Blob() });
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/admin/credits/payout-downloads' && init?.method === 'POST') {
      return Promise.resolve({ ok: true, status: 200, headers: new Headers(), blob: async () => new Blob(), json: async () => ({}) });
    }
    if (url.includes('/latest-summary') || url.endsWith('/summary')) {
      summaryCalls.push(url);
      return json({ success: true, data: summaryData });
    }
    if (url.includes('/reversals')) {
      return json({ success: true, data: { reversals: [], pagination: { page: 1, limit: 50, total: 0, pages: 1 } } });
    }
    return json({ success: true, data: [] });
  }) as unknown as typeof fetch;
}

describe('Payout download — TDS invoices that will be issued without GST', () => {
  beforeEach(() => {
    vi.mocked(useAdminSession).mockReturnValue({
      role: 'GIFSY_ADMIN', clientId: 'gifsy', name: 'Test Admin', userId: '', canManageSchemes: true,
    } as ReturnType<typeof useAdminSession>);
    summaryData = EMPTY_SUMMARY;
    summaryCalls.length = 0;
    install();
  });

  it('shows the flagged outlets from the summary as an alert', async () => {
    summaryData = {
      ...EMPTY_SUMMARY,
      invoiceGstFlags: [
        { outletCode: 'BJ7', reason: "TDS invoice (raised when paid) will be issued without GST — the outlet has no GSTIN of its own and its PAN (…234F) does not match the PAN inside its group's GSTIN (…999Z) — correct the PAN, or give the outlet its own GSTIN" },
        { outletCode: 'BJ8', reason: 'TDS invoice (raised when paid) will be issued without GST — the outlet has no GSTIN of its own and its parent–child group has no valid GSTIN to invoice on' },
      ],
    };
    render(<PayoutDownloadPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Generate & Download/ }));
    const box = await screen.findByTestId('invoice-gst-flags');
    expect(box).toHaveAttribute('role', 'alert');
    expect(box).toHaveTextContent("2 outlets' TDS invoices (raised when paid) will be issued without GST — the group GSTIN couldn't be used:");
    expect(box).toHaveTextContent('BJ7');
    expect(box).toHaveTextContent('The outlet has no GSTIN of its own and its PAN (…234F) does not match');
    expect(box).not.toHaveTextContent(/BJ\d+\s*—\s*TDS invoice/);
    expect(box).toHaveTextContent('before the UTR results are applied');
  });

  it('no invoiceGstFlags key → no alert', async () => {
    render(<PayoutDownloadPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Generate & Download/ }));
    await waitFor(() => expect(summaryCalls).toHaveLength(1));
    expect(screen.queryByTestId('invoice-gst-flags')).toBeNull();
  });
});
