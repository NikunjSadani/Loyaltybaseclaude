/// <reference types="vitest/globals" />
/**
 * KSI — Sales KYC detail: outlet code, Store Information (GST/PAN) and the ledger quick action.
 *
 * Rewritten 2026-12-05 on a fetch mock of the real GET /api/kyc/:id response (replaces the
 * quarantined mock-era gst-pan-store-info / outlet-code-kyc-detail / outlet-quick-actions specs,
 * which asserted the retired in-page "Kumar General Store" fixture).
 *
 * KSI1 (was S9/S10): outlet code is rendered in the page header, monospace
 * KSI2 (was S11/S12): outlet code is inside the Store Information section, non-empty
 * KSI3 (was T1/T2):   GST and PAN are shown in Store Information
 * KSI4 (was AD1):     ledger quick action shows the tenant-configured label ("Wallet")
 * KSI5 (was AD2):     ledger quick action falls back to "View Points Ledger" with no custom label
 */

import React, { Suspense, act } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';
import type { GifsySettings } from '@/types';
import { DEFAULT_SETTINGS } from '@/lib/gifsy-settings';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
// XSR leaf → no manager-only reportee row/fetch.
vi.mock('@/lib/sales-role', () => ({ getRole: () => 'XSR', hasTeamView: () => false }));

// Settings are server-sourced; pin them per test (salesApp.ledgerLabel drives KSI4/KSI5).
let mockSettings: GifsySettings = DEFAULT_SETTINGS;
vi.mock('@/lib/gifsy-settings', async (importOriginal) => {
  const actual = await importOriginal() as typeof import('@/lib/gifsy-settings');
  return { ...actual, useGifsySettings: () => mockSettings };
});

import SalesKYCDetailPage from '../page';

const KYC_ID = 'kyc-ksi-1';
const OUTLET_CODE = 'OUT-2026-042';
const GST = '27AAPFU0939F1ZV';
const PAN = 'AAPFU0939F';

const SUBMISSION = {
  id: KYC_ID,
  status: 'APPROVED',
  submittedAt: '2026-06-01T00:00:00.000Z',
  rejectionReason: null,
  user: { id: 'u1', name: 'Rep Anil', phone: '9000000003', role: 'XSR' },
  partner: {
    id: 'p1',
    businessName: 'Sharma Provision Store',
    ownerName: 'Ramesh Sharma',
    gstNumber: GST,
    panNumber: PAN,
    outlets: [{
      id: 'o1', name: 'Sharma Provision Store', outletCode: OUTLET_CODE, phone: '7766554433',
      addressLine1: '4 Station Rd', city: 'Pune', state: 'Maharashtra', pincode: '411001',
    }],
  },
  documents: [],
  statusHistory: [],
};

/** Route the real detail endpoint; every other page fetch (targets, trend…) gets an empty failure. */
function stubFetch() {
  vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
    if (String(url).startsWith(`/api/kyc/${KYC_ID}`)) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: { submission: SUBMISSION } }),
      });
    }
    return Promise.resolve({ ok: false, json: () => Promise.resolve({ success: false }) });
  }));
}

// use(params) suspends → render under Suspense inside an awaited act().
async function renderPage() {
  stubFetch();
  const params = Promise.resolve({ id: KYC_ID });
  await act(async () => {
    render(
      <Suspense fallback={<div>Loading…</div>}>
        <SalesKYCDetailPage params={params} />
      </Suspense>,
    );
    await params;
  });
}

async function openStoreInfo() {
  fireEvent.click(await screen.findByText(/store information/i));
}

beforeEach(() => { mockSettings = DEFAULT_SETTINGS; });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('KSI — sales KYC detail store info + quick actions', () => {
  it('KSI1: outlet code is rendered in the page header in monospace', async () => {
    await renderPage();
    const code = await screen.findByTestId('kyc-header-outlet-code');
    expect(code).toHaveTextContent(OUTLET_CODE);
    expect(code.className).toMatch(/font-mono/);
  });

  it('KSI2: outlet code is present (non-empty) inside the Store Information section', async () => {
    await renderPage();
    await openStoreInfo();
    const code = await screen.findByTestId('kyc-store-outlet-code');
    expect(code).toHaveTextContent(OUTLET_CODE);
  });

  it('KSI3: GST and PAN are shown in the Store Information section', async () => {
    await renderPage();
    await openStoreInfo();
    expect(await screen.findByTestId('kyc-store-gst')).toHaveTextContent(GST);
    expect(await screen.findByTestId('kyc-store-pan')).toHaveTextContent(PAN);
  });

  it('KSI4: ledger quick action shows the tenant-configured label "Wallet"', async () => {
    mockSettings = { ...DEFAULT_SETTINGS, salesApp: { ...DEFAULT_SETTINGS.salesApp, ledgerLabel: 'Wallet' } };
    await renderPage();
    const link = await screen.findByRole('link', { name: /Wallet/ });
    expect(link).toHaveAttribute('href', `/sales/kyc/${KYC_ID}/ledger`);
    expect(screen.queryByText('View Points Ledger')).not.toBeInTheDocument();
  });

  it('KSI5: ledger quick action falls back to "View Points Ledger" when no custom label is set', async () => {
    mockSettings = { ...DEFAULT_SETTINGS, salesApp: { ...DEFAULT_SETTINGS.salesApp, ledgerLabel: undefined } };
    await renderPage();
    const link = await screen.findByRole('link', { name: /View Points Ledger/ });
    expect(link).toHaveAttribute('href', `/sales/kyc/${KYC_ID}/ledger`);
    expect(screen.queryByText('Wallet')).not.toBeInTheDocument();
  });
});
