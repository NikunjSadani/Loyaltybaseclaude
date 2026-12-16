/// <reference types="vitest/globals" />
/**
 * CPP — Credits upload period picker (owner 2026-12-16, all tenants).
 *
 * The page used to force last month. It now offers last month (default) + earlier months the server still accepts
 * (`assertWithinUploadWindow`: any prior month while today's day ≤ monthCutoffDay), capped at 3 months back.
 *  - CPP1 options for a fixed "today" (window open / closed / January year-wrap) — pure helper
 *  - CPP2 page: default last month, no notice; older month → amber notice; template built for the chosen month
 *  - CPP3 page: the chosen month drives the preview request, the save payload and the confirm button text; the
 *         picker is locked once a file is loaded and freed by Upload Again
 *  - CPP4 page: window closed → no picker (last month only, "Upload window closed")
 * Only Date is faked (timers stay real so waitFor works).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as XLSX from 'xlsx';
import type { CreditField } from '@/types';
import type { TemplateOutlet } from '@/lib/credits-payouts-template';
import { uploadablePeriods } from '@/lib/credits-upload-period';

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

const CP = { monthCutoffDay: 28, safetyCapPoints: 50000, safetyCapInr: 100000, fourEyesEnabled: false, notifyEmails: [] as string[] };
vi.mock('@/lib/gifsy-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/gifsy-settings')>();
  return { ...actual, getGifsySettings: vi.fn(() => ({ creditsPayouts: CP })) };
});

const templateSpy = vi.fn((..._a: unknown[]) => new ArrayBuffer(8));
vi.mock('@/lib/credits-payouts-template', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/credits-payouts-template')>();
  return { ...actual, generateCreditTemplate: (...a: unknown[]) => templateSpy(...a) };
});
const downloadSpy = vi.fn();
vi.mock('@/lib/download', () => ({ downloadBlob: (...a: unknown[]) => downloadSpy(...a) }));

import CreditsPayoutsUploadPage from '../page';

const FIELDS: CreditField[] = [{
  id: 'f1', name: 'Monthly Bonus', isActive: true, isSeparatePayout: false,
  outletTypeAwards: { WHOLESALER: 'POINTS' }, createdAt: '2026-01-01T00:00:00.000Z', order: 1,
} as CreditField];
const OUTLETS: TemplateOutlet[] = [{ id: 'BJ1', name: 'Shop One', type: 'WHOLESALER', typeLabel: 'Wholesaler' }];

function makeFile(): File {
  const aoa = [['Credits & Payouts'], ['Outlet ID', 'Outlet Name', 'Monthly Bonus', 'Monthly Bonus Narration'], ['BJ1', 'Shop One', 150, 'Oct bonus']];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Upload');
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  const file = new File([buf], 'credits.xlsx');
  Object.defineProperty(file, 'arrayBuffer', { value: async () => buf });
  return file;
}

let previewBodies: { period?: string }[] = [];
let saveBodies: { period: string }[] = [];

function installFetch() {
  previewBodies = [];
  saveBodies = [];
  const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body } as unknown as Response);
  global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/credits/fields')) return ok({ success: true, data: FIELDS });
    if (url.includes('/eligible-outlets')) return ok({ success: true, data: OUTLETS });
    if (url.includes('/upload-preview')) {
      const b = JSON.parse(String(init?.body));
      previewBodies.push(b);
      return ok({ success: true, data: {
        deductionsEnabled: false, priorDeductions: [], ackCategories: [],
        outlets: b.outletCodes.map((c: string) => ({ outletCode: c, found: true, linked: true, walletId: 'W', partnerId: 'P', balance: 0, heldOpeningBalance: null, ready: true, reason: null, code: null })),
      } });
    }
    if (url.endsWith('/credits/batches') && init?.method === 'POST') {
      saveBodies.push(JSON.parse(String(init.body)));
      return ok({ success: true, data: { id: 'b1', batchCode: 'CB-2026-10-001', totalOutlets: 1, totalPoints: 150, totalPayoutPaise: 0 } });
    }
    if (url.endsWith('/confirm')) return ok({ success: true, data: { pointsCredited: 1, pointsCreditedTotal: 150, payoutEntriesCreated: 0, skipped: [] } });
    return Promise.resolve({ ok: false, status: 404, json: async () => ({ success: false }) } as unknown as Response);
  }) as unknown as typeof fetch;
}

/** Fixed "today" — Date only, so waitFor's real timers still run. */
function setToday(iso: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

const select = () => screen.getByTestId('credits-period-select') as HTMLSelectElement;

describe('CPP1 — uploadablePeriods (server rule: any prior month while day ≤ cutoff)', () => {
  it('window open: last month first (default), then two earlier months', () => {
    expect(uploadablePeriods(28, new Date(2026, 11, 16))).toEqual(['2026-11', '2026-10', '2026-09']);
  });
  it('on the cutoff day the window is still open', () => {
    expect(uploadablePeriods(28, new Date(2026, 11, 28))).toEqual(['2026-11', '2026-10', '2026-09']);
  });
  it('after the cutoff: last month only (every prior month is refused by the server)', () => {
    expect(uploadablePeriods(28, new Date(2026, 11, 29))).toEqual(['2026-11']);
  });
  it('January wraps the year', () => {
    expect(uploadablePeriods(28, new Date(2027, 0, 10))).toEqual(['2026-12', '2026-11', '2026-10']);
  });
});

describe('CPP — page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    CP.monthCutoffDay = 28;
    installFetch();
    setToday('2026-12-16T10:00:00+05:30');
  });
  afterEach(() => vi.useRealTimers());

  it('CPP2: default = last month, no notice; picking October shows the amber notice and builds the October template', async () => {
    render(<CreditsPayoutsUploadPage />);
    const s = select();
    expect([...s.options].map((o) => o.value)).toEqual(['2026-11', '2026-10', '2026-09']);
    expect(s.value).toBe('2026-11');
    expect(screen.queryByTestId('credits-older-period')).toBeNull();

    fireEvent.change(s, { target: { value: '2026-10' } });
    expect(screen.getByTestId('credits-older-period')).toHaveTextContent(
      "You're uploading credits for October 2026 — not last month. Credits, statements, invoices and TDS will be recorded for October 2026.",
    );
    expect(await screen.findByText(/Template includes 1 active field for October 2026\./)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Download Template/ }));
    expect(templateSpy).toHaveBeenCalledWith(FIELDS, '2026-10', OUTLETS);
    expect(downloadSpy.mock.calls[0][1]).toBe('credits-payouts-2026-10-template.xlsx');

    // Back to last month → notice gone.
    fireEvent.change(select(), { target: { value: '2026-11' } });
    expect(screen.queryByTestId('credits-older-period')).toBeNull();
  });

  it('CPP3: October drives preview + save payload + confirm text; picker locked after upload, freed by Upload Again', async () => {
    const { container } = render(<CreditsPayoutsUploadPage />);
    fireEvent.change(select(), { target: { value: '2026-10' } });
    await waitFor(() => expect(container.querySelector('input[type="file"]')).not.toBeNull());
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [makeFile()] } });

    const btn = await screen.findByRole('button', { name: 'Confirm & Credit for October 2026' }, { timeout: 15000 });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 15000 });
    expect(previewBodies.at(-1)?.period).toBe('2026-10');
    // Locked: no picker while a file is loaded; the month is still shown, with the notice.
    expect(screen.queryByTestId('credits-period-select')).toBeNull();
    expect(screen.getByTestId('credits-period-label')).toHaveTextContent('October 2026');
    expect(screen.getByTestId('credits-older-period')).toBeInTheDocument();

    fireEvent.click(btn);
    expect(await screen.findByText(/Credits confirmed/, {}, { timeout: 15000 })).toBeInTheDocument();
    expect(saveBodies).toHaveLength(1);
    expect(saveBodies[0].period).toBe('2026-10');
    expect(screen.getByText(/^Batch:/).textContent).toBe('Batch: CB-2026-10-001 · recorded for October 2026');

    fireEvent.click(screen.getByRole('button', { name: /New Upload/ }));
    expect(select().value).toBe('2026-10'); // freed again, keeps the chosen month
  });

  it('CPP4: window closed (cutoff 5) → no picker, last month only, "Upload window closed"', () => {
    CP.monthCutoffDay = 5;
    render(<CreditsPayoutsUploadPage />);
    expect(screen.queryByTestId('credits-period-select')).toBeNull();
    expect(screen.getByTestId('credits-period-label')).toHaveTextContent('November 2026');
    expect(screen.getByText('Upload window closed')).toBeInTheDocument();
  });
});
