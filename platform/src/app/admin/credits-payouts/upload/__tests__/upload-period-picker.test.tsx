/// <reference types="vitest/globals" />
/**
 * CPP — Credits upload period picker (owner 2026-12-16, all tenants) + its audit fixes.
 *
 * The page used to force last month. It now offers last month (default) + earlier months the server still accepts
 * (`assertWithinUploadWindow`: any prior month while today's IST day ≤ monthCutoffDay; manual uploads ≤ 3 months back).
 *  - CPP1  pure helpers: options for a fixed IST "today" (open / closed / January wrap / IST month boundary), FY
 *  - CPP2  default last month, no notice; older month → amber notice (accurate wording) in a live region; template for it
 *  - CPP3  the chosen month drives preview + save + confirm text; picker locked once a file is loaded; Upload Again
 *          resets it to LAST month
 *  - CPP4  window closed → no picker
 *  - CPP5  the file's own month (title row) differs from the picked one → hard block naming both months
 *  - CPP6  a file with no recognisable month → explicit "I confirm this file is for <Month>" tick before Confirm
 *  - CPP7  previous-FY month (March picked in April) → second amber line
 *  - CPP8  an outlet already invoiced for the month → red list, Confirm off (owner decision: block second batches)
 *  - CPP9  the picker waits for the tenant's real cutoff (settings refresh) before offering older months
 * Only Date is faked (timers stay real so waitFor works).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as XLSX from 'xlsx';
import type { CreditField } from '@/types';
import type { TemplateOutlet } from '@/lib/credits-payouts-template';
import { uploadablePeriods, previousMonth, fyOf, currentFy } from '@/lib/credits-upload-period';
import { readTemplateMonth } from '@/lib/credits-payouts-parser';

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
/** Resolves the page's settings refresh (CPP9 holds it open to see the "not yet fresh" state). */
let releaseRefresh: () => void = () => {};
vi.mock('@/lib/gifsy-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/gifsy-settings')>();
  return {
    ...actual,
    getGifsySettings: vi.fn(() => ({ creditsPayouts: CP })),
    refreshGifsySettings: vi.fn(() => new Promise<void>((res) => { releaseRefresh = res; })),
  };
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
  outletTypeAwards: { WHOLESALER: 'POINTS', SSS: 'PAYOUT' }, createdAt: '2026-01-01T00:00:00.000Z', order: 1,
} as CreditField];
const OUTLETS: TemplateOutlet[] = [
  { id: 'BJ1', name: 'Shop One', type: 'WHOLESALER', typeLabel: 'Wholesaler' },
  { id: 'SS1', name: 'Stockist One', type: 'SSS', typeLabel: 'Super Stockist' },
];

function makeFile(title: string, outletId = 'BJ1'): File {
  const aoa = [[title], ['Outlet ID', 'Outlet Name', 'Monthly Bonus', 'Monthly Bonus Narration'], [outletId, 'Shop', 150, 'bonus']];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Upload');
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  const file = new File([buf], 'credits.xlsx');
  Object.defineProperty(file, 'arrayBuffer', { value: async () => buf });
  return file;
}

let previewBodies: Record<string, unknown>[] = [];
let saveBodies: { period: string }[] = [];
let invoiceConflicts: { outletCode: string; invoiceNumber: string; reason?: string }[] = [];
let priorCredits: Record<string, unknown>[] = [];
let confirmBodies: Record<string, unknown>[] = [];
/** Priors the mock returns once a batch is saved (CPP11 — an old server that doesn't exclude the saved batch). */
let afterSavePriors: Record<string, unknown>[] = [];
/** When set, /confirm answers with this refusal instead of success. */
let confirmRefusal: Record<string, unknown> | null = null;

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
        deductionsEnabled: false, priorDeductions: [], priorCredits: saveBodies.length > 0 ? [...priorCredits, ...afterSavePriors] : priorCredits, invoiceConflicts, ackCategories: ['SKIPPED', 'ROUNDED', 'NOT_APPLIED', 'BELOW_ZERO', 'REPEAT_DEDUCTION', 'REPEAT_CREDIT', 'OFF_PORTAL_DUPLICATE'],
        outlets: b.outletCodes.map((c: string) => ({ outletCode: c, found: true, linked: true, walletId: 'W', partnerId: 'P', balance: 0, heldOpeningBalance: null, ready: true, reason: null, code: null })),
      } });
    }
    if (url.endsWith('/credits/batches') && init?.method === 'POST') {
      saveBodies.push(JSON.parse(String(init.body)));
      return ok({ success: true, data: { id: 'b1', batchCode: 'CB-2026-10-001', totalOutlets: 1, totalPoints: 150, totalPayoutPaise: 0 } });
    }
    if (url.endsWith('/confirm')) confirmBodies.push(JSON.parse(String(init?.body)));
    if (url.endsWith('/confirm') && confirmRefusal) return Promise.resolve({ ok: false, status: 400, json: async () => confirmRefusal } as unknown as Response);
    if (url.endsWith('/confirm')) return ok({ success: true, data: { pointsCredited: 1, pointsCreditedTotal: 150, payoutEntriesCreated: 0, skipped: [] } });
    return Promise.resolve({ ok: false, status: 404, json: async () => ({ success: false }) } as unknown as Response);
  }) as unknown as typeof fetch;
}

/** Fixed "today" — Date only, so waitFor's real timers still run. */
function setToday(iso: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

/** Render, let the settings refresh finish (→ older months offered), return the select. */
async function renderPage() {
  const utils = render(<CreditsPayoutsUploadPage />);
  releaseRefresh();
  const select = (await screen.findByTestId('credits-period-select')) as HTMLSelectElement;
  return { ...utils, select };
}

async function upload(container: HTMLElement, file: File) {
  await waitFor(() => expect(container.querySelector('input[type="file"]')).not.toBeNull());
  fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
}

describe('CPP1 — pure helpers (IST, the server clock)', () => {
  it('window open: last month first (default), then two earlier months; on the cutoff day still open', () => {
    expect(uploadablePeriods(28, new Date('2026-12-16T10:00:00+05:30'))).toEqual(['2026-11', '2026-10', '2026-09']);
    expect(uploadablePeriods(28, new Date('2026-12-28T23:00:00+05:30'))).toEqual(['2026-11', '2026-10', '2026-09']);
  });
  it('after the cutoff (IST day 29): last month only', () => {
    expect(uploadablePeriods(28, new Date('2026-12-29T00:30:00+05:30'))).toEqual(['2026-11']);
  });
  it('January wraps the year', () => {
    expect(uploadablePeriods(28, new Date('2027-01-10T10:00:00+05:30'))).toEqual(['2026-12', '2026-11', '2026-10']);
  });
  it('IST month boundary: 30 Nov 20:00 UTC is 1 Dec 01:30 IST → last month = November (not October)', () => {
    expect(previousMonth(new Date('2026-11-30T20:00:00Z'))).toBe('2026-11');
  });
  it('FY helpers + the title-row month reader (short / "Sept" / long / none)', () => {
    expect(fyOf('2027-03')).toBe('2026-27');
    expect(fyOf('2027-04')).toBe('2027-28');
    expect(currentFy(new Date('2027-04-10T10:00:00+05:30'))).toBe('2027-28');
    expect(readTemplateMonth('Credits & Payouts Data — Oct 2026')).toBe('2026-10');
    expect(readTemplateMonth('Credits & Payouts Data — Sept 2026')).toBe('2026-09');
    expect(readTemplateMonth('Credits & Payouts Data - November 2026')).toBe('2026-11');
    expect(readTemplateMonth('Credits & Payouts')).toBeNull();
    expect(readTemplateMonth(undefined)).toBeNull();
  });
});

describe('CPP — page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    CP.monthCutoffDay = 28;
    invoiceConflicts = [];
    priorCredits = [];
    confirmBodies = [];
    afterSavePriors = [];
    confirmRefusal = null;
    installFetch();
    setToday('2026-12-16T10:00:00+05:30');
  });
  afterEach(() => vi.useRealTimers());

  it('CPP2: default = last month, no notice; October → accurate amber notice in a live region + October template', async () => {
    const { select } = await renderPage();
    expect([...select.options].map((o) => o.value)).toEqual(['2026-11', '2026-10', '2026-09']);
    expect(select.value).toBe('2026-11');
    const live = screen.getByTestId('credits-older-period-live');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live).toBeEmptyDOMElement(); // mounted empty, filled on change

    fireEvent.change(select, { target: { value: '2026-10' } });
    expect(screen.getByTestId('credits-older-month')).toHaveTextContent(
      "You're uploading credits for October 2026 — not last month. Payout entries, invoices and TDS will be recorded for October 2026; wallet points are credited today.",
    );
    expect(screen.queryByTestId('credits-older-fy')).toBeNull(); // Oct 2026 is this FY
    expect(await screen.findByText(/Template includes 1 active field for October 2026\./)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Download Template/ }));
    expect(templateSpy).toHaveBeenCalledWith(FIELDS, '2026-10', OUTLETS);
    expect(downloadSpy.mock.calls[0][1]).toBe('credits-payouts-2026-10-template.xlsx');

    fireEvent.change(select, { target: { value: '2026-11' } });
    expect(live).toBeEmptyDOMElement();
  });

  it('CPP3: October drives preview + save + confirm text; locked after upload; Upload Again resets to last month', async () => {
    const { container, select } = await renderPage();
    fireEvent.change(select, { target: { value: '2026-10' } });
    await upload(container, makeFile('Credits & Payouts Data — Oct 2026'));

    const btn = await screen.findByRole('button', { name: 'Confirm & Credit for October 2026' }, { timeout: 15000 });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 15000 });
    expect(previewBodies.at(-1)).toMatchObject({
      period: '2026-10', creditLines: [{ outletCode: 'BJ1', fieldId: 'f1' }], payoutLines: [],
    });
    // Points-only file → the notice says exactly that.
    expect(screen.getByTestId('credits-older-month')).toHaveTextContent(
      "The batch is recorded for October 2026; wallet points are credited today (the passbook shows today's date).",
    );
    expect(screen.queryByTestId('credits-period-select')).toBeNull();
    expect(screen.getByTestId('credits-period-label')).toHaveTextContent('October 2026');
    expect(screen.queryByTestId('credits-month-unknown')).toBeNull(); // the title says October

    fireEvent.click(btn);
    expect(await screen.findByText(/Credits confirmed/, {}, { timeout: 15000 })).toBeInTheDocument();
    expect(saveBodies).toHaveLength(1);
    expect(saveBodies[0].period).toBe('2026-10');
    expect(screen.getByText(/^Batch:/).textContent).toBe('Batch: CB-2026-10-001 · recorded for October 2026');

    fireEvent.click(screen.getByRole('button', { name: /New Upload/ }));
    expect(((await screen.findByTestId('credits-period-select')) as HTMLSelectElement).value).toBe('2026-11');
    expect(screen.getByTestId('credits-older-period-live')).toBeEmptyDOMElement();
  });

  it('CPP4: window closed (cutoff 5) → no picker, last month only, "Upload window closed"', async () => {
    CP.monthCutoffDay = 5;
    render(<CreditsPayoutsUploadPage />);
    releaseRefresh();
    await waitFor(() => expect(screen.getByTestId('credits-period-label')).toHaveTextContent('November 2026'));
    expect(screen.queryByTestId('credits-period-select')).toBeNull();
    expect(screen.getByText('Upload window closed')).toBeInTheDocument();
  });

  it('CPP5: the November template uploaded with October picked → hard block naming both months; nothing saved', async () => {
    const { container, select } = await renderPage();
    fireEvent.change(select, { target: { value: '2026-10' } });
    await upload(container, makeFile('Credits & Payouts Data — Nov 2026'));
    expect(await screen.findByTestId('credits-month-mismatch', {}, { timeout: 15000 })).toHaveTextContent(
      'This file is the November 2026 template but you picked October 2026 — pick November or use the October template.',
    );
    const btn = screen.getByRole('button', { name: /Confirm & Credit for October 2026/ });
    await waitFor(() => expect(screen.getByTestId('credits-confirm-blocked')).toHaveTextContent(
      'Confirm is disabled: This file is the November 2026 template but you picked October 2026 — pick November or use the October template.',
    ));
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(saveBodies).toHaveLength(0);
  });

  it('CPP6: a file with no month in its title → Confirm needs "I confirm this file is for October 2026"', async () => {
    const { container, select } = await renderPage();
    fireEvent.change(select, { target: { value: '2026-10' } });
    await upload(container, makeFile('Credits & Payouts'));
    const btn = await screen.findByRole('button', { name: /Confirm & Credit for October 2026/ }, { timeout: 15000 });
    await waitFor(() => expect(screen.getByTestId('credits-confirm-blocked')).toHaveTextContent(
      'Tick "I confirm this file is for October 2026" to continue',
    ), { timeout: 15000 });
    expect(btn).toBeDisabled();
    fireEvent.click(screen.getByLabelText('I confirm this file is for October 2026'));
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    await waitFor(() => expect(saveBodies).toHaveLength(1));
    expect(saveBodies[0].period).toBe('2026-10');
  });

  it('CPP7: March uploaded in April (default month, last FY) → "This month is in FY 2026-27 — TDS returns … may already be filed"', async () => {
    vi.setSystemTime(new Date('2027-04-10T10:00:00+05:30'));
    const { select } = await renderPage();
    expect(select.value).toBe('2027-03');
    expect(screen.getByTestId('credits-older-fy')).toHaveTextContent(
      'This month is in FY 2026-27 — TDS returns for that year may already be filed.',
    );
    expect(screen.queryByTestId('credits-older-month')).toBeNull(); // March IS last month
  });

  it('CPP8: an outlet already invoiced for October → red list and Confirm off (no tick overrides it)', async () => {
    invoiceConflicts = [{ outletCode: 'SS1', invoiceNumber: 'SB-SS1-2026-10-1', reason: 'FAILED' }];
    const { container, select } = await renderPage();
    fireEvent.change(select, { target: { value: '2026-10' } });
    await upload(container, makeFile('Credits & Payouts Data — Oct 2026', 'SS1'));
    expect(await screen.findByTestId('credits-invoice-conflicts', {}, { timeout: 15000 })).toHaveTextContent(
      "This outlet already has an October 2026 invoice; a second batch for that month can't be invoiced. Remove these rows or contact Gifsy.",
    );
    expect(screen.getByTestId('credits-invoice-conflict')).toHaveTextContent(
      'SS1 · invoice SB-SS1-2026-10-1 — its payout failed and is re-banked in the next payout file — cancel it first to re-upload',
    );
    expect(previewBodies.at(-1)).toMatchObject({ outletCodes: [], payoutLines: [{ outletCode: 'SS1', fieldId: 'f1' }] });
    expect(screen.getByRole('button', { name: /Confirm & Credit for October 2026/ })).toBeDisabled();
    // Payout-only file → the notice names only what a payout records.
    expect(screen.getByTestId('credits-older-month')).toHaveTextContent('Payout entries, invoices and TDS will be recorded for October 2026.');
  });

  it('CPP9: older months appear only after the settings refresh (the real cutoff), never from a stale default', async () => {
    render(<CreditsPayoutsUploadPage />);
    expect(screen.queryByTestId('credits-period-select')).toBeNull();
    expect(screen.getByTestId('credits-period-label')).toHaveTextContent('November 2026');
    releaseRefresh();
    expect(await screen.findByTestId('credits-period-select')).toBeInTheDocument();
  });
  it('CPP10: a row already credited for October in another batch → REPEAT_CREDIT box; Confirm needs its tick; keys sent', async () => {
    priorCredits = [{ outletCode: 'BJ1', fieldId: 'f1', fieldName: 'Monthly Bonus', batchId: 'b0', batchCode: 'CB-2026-10-001', status: 'CONFIRMED', awardType: 'POINTS', amount: 150 }];
    const { container, select } = await renderPage();
    fireEvent.change(select, { target: { value: '2026-10' } });
    await upload(container, makeFile('Credits & Payouts Data — Oct 2026'));
    const block = await screen.findByTestId('ack-block-REPEAT_CREDIT', {}, { timeout: 15000 });
    expect(block).toHaveTextContent("1 row was already credited or paid for October 2026 — check this isn't a repeat");
    expect(block).toHaveTextContent('Already credited 150 pts in batch CB-2026-10-001.');
    const btn = screen.getByRole('button', { name: /Confirm & Credit for October 2026/ });
    expect(btn).toBeDisabled();
    fireEvent.click(screen.getByLabelText('I understand 1 row may credit or pay October 2026 a second time'));
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    await waitFor(() => expect(confirmBodies).toHaveLength(1));
    expect(confirmBodies[0]).toMatchObject({ acknowledged: ['REPEAT_CREDIT'], ackItems: { REPEAT_CREDIT: ['BJ1|f1|b0|150'] } });
  });
  it('CPP11 (money audit): the re-check after save sends excludeBatchId and never lists the saved batch as its own repeat', async () => {
    // Even if the server still returned the saved batch, the screen filters it out (belt and braces).
    afterSavePriors = [{ outletCode: 'BJ1', fieldId: 'f1', fieldName: 'Monthly Bonus', batchId: 'b1', batchCode: 'CB-2026-10-001', status: 'PENDING_CONFIRM', awardType: 'POINTS', amount: 150 }];
    confirmRefusal = { success: false, error: 'Deductions are switched off for this client — remove the negative rows or ask Gifsy.' };
    const { container, select } = await renderPage();
    fireEvent.change(select, { target: { value: '2026-10' } });
    await upload(container, makeFile('Credits & Payouts Data — Oct 2026'));
    const btn = await screen.findByRole('button', { name: 'Confirm & Credit for October 2026' }, { timeout: 15000 });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 15000 });
    expect(previewBodies[0]).not.toHaveProperty('excludeBatchId');
    fireEvent.click(btn);
    // Saved, confirm refused → the check re-runs with the saved batch excluded.
    await waitFor(() => expect(previewBodies.length).toBeGreaterThan(1), { timeout: 15000 });
    expect(previewBodies.at(-1)).toMatchObject({ excludeBatchId: 'b1', period: '2026-10' });
    await screen.findByRole('button', { name: /Retry confirm for CB-2026-10-001/ });
    expect(screen.queryByTestId('ack-block-REPEAT_CREDIT')).toBeNull();
  });
});
