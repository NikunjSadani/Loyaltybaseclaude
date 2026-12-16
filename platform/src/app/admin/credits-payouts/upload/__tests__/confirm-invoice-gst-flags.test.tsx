/// <reference types="vitest/globals" />
/**
 * CIGF — Credits upload, batch confirm: `invoiceGstFlags` (§14-3) on the confirm response is shown on the done screen
 * as its own alert (invoiced without GST / skipped). Absent → the done screen is exactly as before.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import * as XLSX from 'xlsx';
import type { CreditField } from '@/types';
import type { TemplateOutlet } from '@/lib/credits-payouts-template';
import { templateTitle } from '@/lib/credits-payouts-template';
import { previousMonth } from '@/lib/credits-upload-period';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/admin/credits-payouts/upload',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/admin-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/admin-session')>();
  return { ...actual, useAdminSession: vi.fn(() => ({ role: 'CLIENT_ADMIN', clientId: 'bajaj', name: 'Admin', userId: 'u1' })) };
});
const CP = { monthCutoffDay: 31, safetyCapPoints: 50000, safetyCapInr: 100000, fourEyesEnabled: false, notifyEmails: [] };
vi.mock('@/lib/gifsy-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/gifsy-settings')>();
  return { ...actual, getGifsySettings: vi.fn(() => ({ creditsPayouts: CP, creditUploadNegativeDeductions: false })) };
});

import CreditsPayoutsUploadPage from '../page';

const FIELDS: CreditField[] = ['Target Achievement', 'Display Bonus'].map((name, i) => ({
  id: `f${i}`, name, isActive: true, isSeparatePayout: false,
  outletTypeAwards: { WHOLESALER: 'POINTS', SSS: 'PAYOUT' },
  createdAt: '2026-01-01T00:00:00.000Z', order: i + 1,
}));
const OUTLETS: TemplateOutlet[] = [{ id: 'BJ1', name: 'One', type: 'WHOLESALER' }];

function makeFile(rows: (string | number)[][]): File {
  const headers = ['Outlet ID', 'Outlet Name', ...FIELDS.map((f) => f.name), ...FIELDS.map((f) => `${f.name} Narration`)];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[templateTitle(previousMonth())], headers, ...rows]), 'Upload');
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  const file = new File([buf], 'c.xlsx');
  Object.defineProperty(file, 'arrayBuffer', { value: async () => buf });
  return file;
}

let confirmData: Record<string, unknown> = {};

function installFetch() {
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const ok = (body: unknown, status = 200) =>
      Promise.resolve({ ok: status < 300, status, json: async () => body } as unknown as Response);
    if (url.includes('/credits/fields')) return ok({ success: true, data: FIELDS });
    if (url.includes('/eligible-outlets')) return ok({ success: true, data: OUTLETS });
    if (url.includes('/upload-preview')) {
      return ok({ success: true, data: {
        deductionsEnabled: false, priorDeductions: [], ackCategories: [],
        outlets: [{ outletCode: 'BJ1', found: true, linked: true, walletId: 'W1', partnerId: 'P1', balance: 100, heldOpeningBalance: null, ready: true, reason: null, code: null }],
      } });
    }
    if (url.endsWith('/credits/batches') && init?.method === 'POST') {
      return ok({ success: true, data: { id: 'b1', batchCode: 'CB-1', totalOutlets: 1, totalPoints: 70, totalPayoutPaise: 0 } });
    }
    if (url.endsWith('/confirm')) return ok({ success: true, data: confirmData });
    return ok({ success: false, error: `unmocked ${url}` }, 404);
  }) as unknown as typeof fetch;
}

async function uploadAndConfirm() {
  const utils = render(<CreditsPayoutsUploadPage />);
  await waitFor(() => expect(utils.container.querySelector('input[type="file"]')).not.toBeNull());
  await screen.findByText(/Template includes 2 active fields/);
  fireEvent.change(utils.container.querySelector('input[type="file"]') as HTMLInputElement, {
    target: { files: [makeFile([['BJ1', 'One', 30, 40, '', '']])] },
  });
  await screen.findByText('OK Rows');
  const btn = () => screen.getByRole('button', { name: /Confirm & Credit/ });
  await waitFor(() => expect(btn()).toBeEnabled());
  fireEvent.click(btn());
  await screen.findByText(/^Credits confirmed/);
}

const PAN_REASON =
  "the outlet has no GSTIN of its own and its PAN (…234F) does not match the PAN inside its group's GSTIN (…999Z) — correct the PAN, or give the outlet its own GSTIN";

describe('CIGF — batch confirm: invoice GST flags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installFetch();
  });

  it('CIGF1: lists invoiced-without-GST and linked-to-an-existing-invoice outlets in their own alert', async () => {
    confirmData = {
      pointsCredited: 2, pointsCreditedTotal: 70, payoutEntriesCreated: 0, skipped: [],
      invoiceGstFlags: [
        { outletCode: 'BJ1', reason: `Invoiced without GST — ${PAN_REASON}`, invoiceNumber: 'TGSL-VIS-BJ1-1' },
        { outletCode: 'BJ2', reason: `Linked to this month's existing invoice issued without GST — ${PAN_REASON}` },
      ],
    };
    await uploadAndConfirm();
    const box = await screen.findByTestId('invoice-gst-flags');
    expect(box).toHaveAttribute('role', 'alert');
    const group = screen.getByTestId('invoice-gst-flags-group-gstin');
    expect(group).toHaveTextContent("1 outlet was invoiced without GST — the group GSTIN couldn't be used:");
    expect(group).toHaveTextContent('BJ1');
    expect(group).not.toHaveTextContent('BJ2');
    const linked = screen.getByTestId('invoice-gst-flags-linked');
    expect(linked).toHaveTextContent("1 outlet was linked to this month's existing invoice, which was issued without GST:");
    expect(linked).toHaveTextContent('BJ2');
    expect(linked).not.toHaveTextContent('Linked to this month');
    expect(box).toHaveTextContent('(…234F)');
  });

  it('CIGF2: no invoiceGstFlags key → done screen unchanged, no alert', async () => {
    confirmData = { pointsCredited: 2, pointsCreditedTotal: 70, payoutEntriesCreated: 0, skipped: [] };
    await uploadAndConfirm();
    expect(screen.getByText('Credits confirmed successfully')).toBeInTheDocument();
    expect(screen.queryByTestId('invoice-gst-flags')).toBeNull();
  });
});
