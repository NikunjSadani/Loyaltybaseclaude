/// <reference types="vitest/globals" />
/**
 * /scratch/payments (WP-B2): Gifsy sees totals incl. the loud "approved, no UPI — unpayable" list; Create file POSTs
 * and downloads the new file; the bank-result preview lists every refused row incl. the two-export double-pay warning
 * and Apply sends the SAME file + the preview's fileSha256; "Send now" re-drives an unsent message; the UPI correction
 * shows the blocking payment file and needs a reason before any call; other roles see a plain note.
 * Run: npx vitest run src/app/scratch/payments/__tests__/payments-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/scratch/payments',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
const downloads: { blob: Blob; name: string }[] = [];
vi.mock('@/lib/download', () => ({ downloadBlob: (blob: Blob, name: string) => downloads.push({ blob, name }) }));

import Page from '../page';
import { ScratchMeContext, type ScratchMe } from '@/lib/scratch/me';
import type { PaymentsOverview } from '@/lib/scratch/payments';

const campaign = { id: 'camp1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'ENDED' as const, live: false, closedReason: 'Campaign ended.', clubs: [{ id: 'club1', name: 'Gold', sortOrder: 1 }] };
const meOf = (over: Partial<ScratchMe>): ScratchMe =>
  ({
    role: 'GIFSY_ADMIN', kind: 'GIFSY', readOnly: false, seesAmounts: true, canExport: true, sales: null, campaigns: [campaign],
    nav: { dashboard: true, allocate: true, redeem: false, transactions: true, setup: true, unclaimed: true, reports: true, approvals: true, cardHistory: true },
    ...over,
  }) as ScratchMe;

const tile = (cards: number, amountPaise: number) => ({ cards, amountPaise });
const overview = (over: Partial<PaymentsOverview> = {}): PaymentsOverview => ({
  campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' },
  totals: {
    eligible: tile(3, 15000), eligibleReExport: tile(1, 5000), unpayable: tile(1, 7000), pendingApproval: tile(2, 2000), rejected: tile(0, 0),
    exported: tile(2, 9000), paid: tile(4, 20000), failed: tile(1, 5000),
  },
  clubs: [{ clubId: 'club1', name: 'Gold', eligible: tile(3, 15000), unpayable: tile(1, 7000) }],
  unpayableNote: 'Approved, no UPI — unpayable: 1 card (₹70.00). The outlet has not given a UPI ID yet.',
  unpayable: [{ cardId: 'u1', cardNumber: 'PL-NOUPI001', ref: 'SC-DIW-000009', outletId: 'o9', outletCode: '9009', outletName: 'Gupta', amountPaise: 7000, outletProgress: 'OPENED', wasFailed: false }],
  unpayableTruncated: false,
  failed: [],
  failedTruncated: false,
  exports: [{ id: 'e1', code: 'PAY-DIW-1', status: 'OPEN', cardCount: 2, totalPaise: 9000, open: 2, openPaise: 9000, paid: 0, failed: 0, createdAt: '2026-12-01T05:00:00.000Z', createdBy: 'Gifsy (Ops)' }],
  paidAfterCredited: [],
  ...over,
});

const json = (data: unknown, ok = true, status = 200) => ({ ok, status, headers: new Headers(), json: async () => (ok ? { success: true, data } : { success: false, error: data }) });
/** POST …/import/confirm ⇒ 202: the apply was queued and runs in the background. */
const started = (importId: string) =>
  json({ importId, exportRequestId: `x-${importId}`, message: 'Applying in the background — the result report will be on Downloads.', background: true }, true, 202);
const progressOf = (over: Record<string, unknown> = {}) => ({
  importId: 'i1', exportRequestId: 'x-i1', fileName: 'bank.xlsx', status: 'RUNNING', state: 'RUNNING', finished: false,
  partsTotal: null, partsDone: 0, partsFailed: 0, rowsInFile: 3, applied: 0, error: null, result: null, ...over,
});
const blobRes = (name: string) => ({ ok: true, status: 200, headers: new Headers({ 'content-disposition': `attachment; filename="${name}"` }), blob: async () => new Blob(['x']) });
let fetchMock: ReturnType<typeof vi.fn>;
let routes: Record<string, () => unknown>;

const mount = (me: ScratchMe) =>
  render(
    <ScratchMeContext.Provider value={{ status: 'ready', me, retry: () => undefined } as never}>
      <Page />
    </ScratchMeContext.Provider>,
  );

beforeEach(() => {
  downloads.length = 0;
  routes = {
    'GET /api/scratch/campaigns/camp1/payouts': () => json(overview()),
    'GET /api/scratch/campaigns/camp1/messages/unsent': () => json({ items: [], truncated: false }),
  };
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    const h = routes[key];
    if (!h) throw new Error(`unexpected fetch ${key}`);
    return h();
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('/scratch/payments', () => {
  it('HO / MIS: a plain note, no payment calls', async () => {
    mount(meOf({ role: 'CLIENT_ADMIN', kind: 'HO' }));
    expect(await screen.findByText(/Prize payments are handled by Gifsy/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Gifsy: totals, the loud unpayable list and the open payment file', async () => {
    mount(meOf({}));
    expect(await screen.findByTestId('unpayable')).toHaveTextContent(/Approved, no UPI — unpayable: 1 card/);
    expect(screen.getByTestId('unpayable')).toHaveTextContent(/9009 · Gupta — SC-DIW-000009 · PL-NOUPI001 · ₹70\.00/);
    expect(screen.getByLabelText('Payment totals')).toHaveTextContent(/Ready to pay3 cards₹150\.00 · 1 failed earlier/);
    expect(screen.getByTestId('export-PAY-DIW-1')).toHaveTextContent(/Open/);
    expect(screen.getByText(/1 file is waiting for the bank result \(PAY-DIW-1: 2 cards\)/)).toBeInTheDocument();
  });

  it('Create file: POSTs the filters, downloads the new file and shows the message', async () => {
    routes['POST /api/scratch/campaigns/camp1/payouts/exports'] = () =>
      json({ export: { id: 'e2', code: 'PAY-DIW-2', cardCount: 3, totalPaise: 15000, reExported: 1, fileName: 'f.xlsx' }, unpayable: { cards: 0, amountPaise: 0, note: '' }, remainingEligible: 0, message: 'PAY-DIW-2 created: 3 cards (₹150.00).' }, true, 201);
    routes['GET /api/scratch/payouts/exports/e2.xlsx'] = () => blobRes('scratch-payout-PAY-DIW-2.xlsx');
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Most cards in this file'), { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: /Create file \(3 cards\)/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create the file' }));
    expect(await screen.findByText(/PAY-DIW-2 created: 3 cards/)).toBeInTheDocument();
    const post = fetchMock.mock.calls.find((c) => c[1]?.method === 'POST')!;
    expect(JSON.parse(post[1].body as string)).toEqual({ maxRows: 50 });
    expect(downloads.map((d) => d.name)).toEqual(['scratch-payout-PAY-DIW-2.xlsx']);
  });

  it('import: preview lists every refused row incl. the two-export warning; Apply sends the same file + fileSha256', async () => {
    const sha = 'a'.repeat(64);
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = () =>
      json({
        campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, fileName: 'bank.xlsx', fileSha256: sha, rowsInFile: 3, blankRows: 0, alreadyImported: null,
        counts: { paid: 1, failed: 0, returned: 0, paidPaise: 5000, failedPaise: 0, returnedPaise: 0, alreadyDone: 0, refused: 2, twoExports: 1, noStatus: 0, paidAfterCredited: 0 },
        toApply: [{ rowNumber: 2, action: 'PAY', cardNumber: 'PL-1', ref: 'SC-1', exportCode: 'PAY-DIW-2', amountPaise: 5000, utr: 'U1', paidDay: '2026-12-01', reason: null, paidAfterCredited: false, notes: [] }],
        toApplyTruncated: false,
        skipped: [
          { rowNumber: 3, cardNumber: 'PL-2', ref: 'SC-2', status: 'PAID', kind: 'REFUSED', code: 'TWO_EXPORTS', reason: 'card is in two unreconciled exports (PAY-DIW-1 marked failed, PAY-DIW-2 open) — check the bank did not pay twice' },
          { rowNumber: 4, cardNumber: 'PL-3', ref: 'SC-3', status: 'PAID', kind: 'REFUSED', reason: 'The amount in the file (₹5.00) is not this card’s amount (₹50.00)' },
        ],
        noStatus: [],
        tdsNotes: ['194R recording is not switched on yet'],
      });
    routes['POST /api/scratch/campaigns/camp1/payouts/import/confirm'] = () => started('i1');
    routes['GET /api/scratch/campaigns/camp1/payouts/imports/i1/progress'] = () =>
      json(progressOf({ state: 'DONE', finished: true, status: 'READY', partsTotal: 1, partsDone: 1, applied: 1, result: { paid: 1, paidPaise: 5000, failed: 0, failedPaise: 0, refused: 2, alreadyDone: 0, noStatus: 0, twoExports: 1, tdsNotes: ['194R: 1 card recorded'], parts: [{ part: 1, redemptions: 1, rows: 1, applied: 1, ok: true, error: null, rowNumbers: [] }], message: 'Applied: 1 card paid (₹50.00).' } }));
    mount(meOf({}));
    const input = await screen.findByLabelText('Upload bank result Excel');
    const file = new File(['bytes'], 'bank.xlsx');
    fireEvent.change(input, { target: { files: [file] } });
    const preview = await screen.findByTestId('payments-preview');
    expect(preview).toHaveTextContent(/1 card may have been paid twice/);
    expect(preview).toHaveTextContent(/card is in two unreconciled exports \(PAY-DIW-1 marked failed, PAY-DIW-2 open\) — check the bank did not pay twice/);
    expect(preview).toHaveTextContent(/is not this card’s amount/);
    expect(preview).toHaveTextContent(/194R recording is not switched on yet/);
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 result' }));
    const result = await screen.findByTestId('payments-result');
    expect(result).toHaveTextContent(/Applied: 1 card paid/);
    expect(result).toHaveTextContent(/Paid: 1 \(₹50\.00\)/);
    expect(result).toHaveTextContent(/194R: 1 card recorded/);
    expect(result).toHaveTextContent(/2 rows were refused — the reasons are in the result report on Downloads/);
    const panel = screen.getByTestId('payments-progress');
    expect(panel).toHaveTextContent(/The result file is applied — bank\.xlsx/);
    expect(panel).toHaveTextContent('Applying in the background — the result report will be on Downloads.');
    expect(screen.getByRole('link', { name: 'Downloads' })).toHaveAttribute('href', '/admin/downloads');
    expect(screen.queryByTestId('payments-preview')).toBeNull();
    const confirm = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/import/confirm'))!;
    const form = confirm[1].body as FormData;
    expect(form.get('fileSha256')).toBe(sha);
    expect((form.get('file') as File).name).toBe('bank.xlsx');
    // Finished ⇒ the totals were re-read.
    await waitFor(() => expect(fetchMock.mock.calls.filter((c) => c[0] === '/api/scratch/campaigns/camp1/payouts').length).toBeGreaterThanOrEqual(2));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByTestId('payments-progress')).toBeNull();
  });

  it.each([
    ['the network drops (no reply)', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the proxy times out (Cloudflare 524, HTML body)', () => ({ ok: false, status: 524, headers: new Headers(), json: async () => { throw new SyntaxError('html'); } })],
  ])('import: connection cut while starting the apply (%s) ⇒ "if it started, its progress shows", never "Nothing was applied"', async (_label, cut) => {
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = () =>
      json({
        campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, fileName: 'bank.xlsx', fileSha256: 'c'.repeat(64), rowsInFile: 1, blankRows: 0, alreadyImported: null,
        counts: { paid: 1, failed: 0, returned: 0, paidPaise: 5000, failedPaise: 0, returnedPaise: 0, alreadyDone: 0, refused: 0, twoExports: 0, noStatus: 0, paidAfterCredited: 0 },
        toApply: [{ rowNumber: 2, action: 'PAY', cardNumber: 'PL-1', ref: 'SC-1', exportCode: 'PAY-DIW-2', amountPaise: 5000, utr: 'U1', paidDay: '2026-12-01', reason: null, paidAfterCredited: false, notes: [] }],
        toApplyTruncated: false, skipped: [], noStatus: [], tdsNotes: [],
      });
    routes['POST /api/scratch/campaigns/camp1/payouts/import/confirm'] = cut as () => unknown;
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'bank.xlsx')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 1 result' }));
    expect(
      await screen.findByText(
        'The connection was cut while starting the apply. If it started, its progress shows on this page; if it did not, upload the same file again — rows already applied show as “already done”.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Nothing was applied/)).toBeNull();
    // The stale preview is gone (start again from the upload); totals were re-read.
    expect(screen.queryByTestId('payments-preview')).toBeNull();
    await waitFor(() => expect(fetchMock.mock.calls.filter((c) => c[0] === '/api/scratch/campaigns/camp1/payouts').length).toBeGreaterThanOrEqual(2));
  });

  it('import in parts: corrections listed loudly in the preview; a part that was not saved is shown with its rows + "upload the same file again"', async () => {
    const sha = 'b'.repeat(64);
    const corr = { rowNumber: 5, action: 'CORRECT', cardNumber: 'PL-9', ref: 'SC-9', exportCode: 'PAY-DIW-1', amountPaise: 5000, utr: 'LATE1', paidDay: '2026-12-01', reason: 'bank confirmed', paidAfterCredited: false, notes: ['Correction: was FAILED in PAY-DIW-1 (timeout), now PAID — reason: bank confirmed'] };
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = () =>
      json({
        campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, fileName: 'big.xlsx', fileSha256: sha, rowsInFile: 1200, blankRows: 0, maxRows: 100000,
        alreadyImported: { importId: 'i1', at: '', by: 'Gifsy (Ops)', applied: 700, text: 'This file was uploaded before (first on 01/12/2026 by Gifsy (Ops); 700 cards updated from it so far). Rows applied then show as “already done”; applying it again applies only the rows that were not applied yet.' },
        counts: { paid: 500, failed: 0, returned: 0, corrected: 1, paidPaise: 250000, failedPaise: 0, returnedPaise: 0, correctedPaise: 5000, alreadyDone: 700, refused: 0, twoExports: 0, noStatus: 0, paidAfterCredited: 0 },
        parts: 1, partSize: 500,
        toApply: [corr], toApplyTruncated: true, corrections: [corr], skipped: [], skippedTotal: 0, skippedTruncated: false, noStatus: [], noStatusTruncated: false, tdsNotes: [],
      });
    routes['POST /api/scratch/campaigns/camp1/payouts/import/confirm'] = () => started('i1');
    routes['GET /api/scratch/campaigns/camp1/payouts/imports/i1/progress'] = () =>
      json(progressOf({
        fileName: 'big.xlsx', state: 'STOPPED', status: 'READY', finished: true, partsTotal: 2, partsDone: 1, partsFailed: 1, rowsInFile: 1200, applied: 300,
        result: {
          paid: 300, failed: 0, returned: 0, corrected: 1, paidPaise: 150000, failedPaise: 0, returnedPaise: 0, correctedPaise: 5000,
          alreadyDone: 700, refused: 0, twoExports: 0, noStatus: 0, notApplied: 200, creditedQueued: 0, reconciled: [], paidAfterCredited: [], tdsNotes: [], voidedOutsideFlagged: 0,
          parts: [
            { part: 1, redemptions: 150, rows: 300, applied: 300, ok: true, error: null, rowNumbers: [] },
            { part: 2, redemptions: 100, rows: 200, applied: 0, ok: false, error: 'the database did not accept it', rowNumbers: [702, 703] },
          ],
          partsFailed: 1,
          partsNote: '1 part of 2 could not be saved — 200 rows were NOT applied (listed with the reason). Parts already applied stay applied. Upload the same file again to apply the rest — rows already applied show as “already done”.',
          message: 'This file was uploaded before — rows applied then show as “already done”. Applied now: 300 cards paid (₹1,500.00).',
        },
      }));
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'big.xlsx')] } });
    const preview = await screen.findByTestId('payments-preview');
    expect(preview).toHaveTextContent(/This file was uploaded before .*only the rows that were not applied yet/);
    expect(screen.getByTestId('payments-corrections')).toHaveTextContent(/1 card marked failed earlier will be marked PAID — check each one before applying.*Row 5 · PL-9 · ₹50\.00 · UTR LATE1: Correction: was FAILED in PAY-DIW-1 \(timeout\), now PAID — reason: bank confirmed/);
    expect(preview).toHaveTextContent(/Of the paid, corrections \(failed → paid\): 1 \(₹50\.00\)/);
    expect(screen.getByText(/Up to 50,000 rows per file — split a bigger result into smaller files/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Apply 500 results' }));
    const result = await screen.findByTestId('payments-result');
    expect(screen.getAllByRole('alert').some((a) => /1 part of 2 could not be saved — 200 rows were NOT applied.*Upload the same file again/.test(a.textContent ?? ''))).toBe(true);
    expect(screen.getByTestId('payments-progress')).toHaveTextContent(/The apply stopped part-way — big\.xlsx/);
    expect(screen.getByTestId('parts-failed')).toHaveTextContent(/1 part could not be saved — its rows were NOT applied/);
    const parts = screen.getByRole('table', { name: 'Parts of this file' });
    expect(parts).toHaveTextContent(/1 of 2300300Saved/);
    expect(parts).toHaveTextContent(/2 of 22000Not saved — the database did not accept it\. Rows 702, 703 were not applied\./);
    expect(result).toHaveTextContent(/Not applied \(part not saved\): 200/);
    expect(result).toHaveTextContent(/Of the paid, corrections \(failed → paid\): 1 \(₹50\.00\)/);
  });

  it('a file with nothing left to apply cannot be applied (button says so)', async () => {
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = () =>
      json({
        campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, fileName: 'x.xlsx', fileSha256: 'c'.repeat(64), rowsInFile: 2, blankRows: 0,
        alreadyImported: { importId: 'i1', at: '', by: 'G', applied: 2, text: 'This file was uploaded before.' },
        counts: { paid: 0, failed: 0, returned: 0, paidPaise: 0, failedPaise: 0, returnedPaise: 0, alreadyDone: 2, refused: 0, twoExports: 0, noStatus: 0, paidAfterCredited: 0 },
        toApply: [], toApplyTruncated: false, skipped: [], noStatus: [], tdsNotes: [],
      });
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'x.xlsx')] } });
    await screen.findByTestId('payments-preview');
    expect(screen.getByRole('button', { name: 'Nothing to apply' })).toBeDisabled();
  });

  it('194R (B5b): status totals, the loud "voided outside scratch" alert and the per-card list', async () => {
    const zero = tile(0, 0);
    routes['GET /api/scratch/campaigns/camp1/payouts'] = () =>
      json(
        overview({
          tds194R: {
            counts: { NOT_PAID: tile(5, 9000), RECORDED: tile(3, 15000), VOIDED: tile(1, 2000), ALREADY_VOIDED: zero, VOIDED_OUTSIDE: tile(1, 5000), PAID_NOT_RECORDED: zero, LIVE_NOT_PAID: zero },
            voidedOutsideNote: '194R row voided outside scratch: 1',
            cards: [
              { cardId: 'c1', cardNumber: 'PL-OUT1', ref: 'SC-DIW-000001', outletCode: '1001', amountPaise: 5000, status: 'VOIDED_OUTSIDE', text: '194R row voided outside scratch — the card is still paid', recordedAt: null, voidedAt: null, registerVoidReason: 'entered twice' },
              { cardId: 'c2', cardNumber: 'PL-REC1', ref: 'SC-DIW-000002', outletCode: '1002', amountPaise: 5000, status: 'RECORDED', text: 'Recorded in Off-portal payments (TDS method not yet recorded)', recordedAt: null, voidedAt: null, registerVoidReason: null },
            ],
            cardsTruncated: false,
          },
        }),
      );
    mount(meOf({}));
    const sec = await screen.findByLabelText('194R in Off-portal payments');
    expect(screen.getAllByRole('alert').some((a) => /194R row voided outside scratch: 1 — these cards are still paid/.test(a.textContent ?? ''))).toBe(true);
    expect(screen.getByLabelText('194R status totals')).toHaveTextContent(/Voided outside scratch: 1 card \(₹50\.00\).*Recorded: 3 cards \(₹150\.00\).*Voided: 1 card.*Not yet paid: 5 cards/);
    expect(sec).toHaveTextContent(/PL-OUT1 · SC-DIW-000001.*194R row voided outside scratch — the card is still paid \(entered twice\)/);
    // Q11 (owner 2026-12-03): the narration hint next to every "voided outside scratch" card (only those).
    expect(sec).toHaveTextContent('If you re-add this prize in Off-portal payments, start the narration with SCRATCH PL-OUT1 so scratch can find it later.');
    expect(sec.textContent).not.toMatch(/SCRATCH PL-REC1/);
    expect(sec).toHaveTextContent(/PL-REC1.*Recorded in Off-portal payments \(TDS method not yet recorded\)/);
  });

  // ── owner decisions 2026-12-03 ────────────────────────────────────────────────────────────────────────────────────

  it('Q3 + Q5: every RETURNED row listed whole; the "Paid on" dates box (per FY / day + warnings) sits right above Apply', async () => {
    const ret = { rowNumber: 7, action: 'RETURN', cardNumber: 'PL-7', ref: 'SC-7', exportCode: 'PAY-DIW-1', amountPaise: 5000, utr: 'UTR000007', paidDay: null, reason: 'account closed', paidAfterCredited: false, notes: [] };
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = () =>
      json({
        campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, fileName: 'bank.xlsx', fileSha256: 'd'.repeat(64), rowsInFile: 3, blankRows: 0, alreadyImported: null,
        counts: { paid: 2, failed: 0, returned: 1, paidPaise: 6000, failedPaise: 0, returnedPaise: 5000, alreadyDone: 0, refused: 0, twoExports: 0, noStatus: 0, paidAfterCredited: 0 },
        toApply: [ret], toApplyTruncated: false, returns: [ret], skipped: [], noStatus: [], tdsNotes: [],
        dates: {
          byDay: [{ day: '2026-03-30', cards: 1, amountPaise: 1000 }, { day: '2026-12-09', cards: 1, amountPaise: 5000 }],
          byFy: [{ fy: '2025-26', cards: 1, amountPaise: 1000 }, { fy: '2026-27', cards: 1, amountPaise: 5000 }],
          warnings: [
            { rowNumber: 2, cardNumber: 'PL-2', paidDay: '2026-03-30', exportCode: 'PAY-DIW-1', kind: 'BEFORE_FILE', text: 'Row 2 · PL-2: paid on 2026-03-30, before payment file PAY-DIW-1 was created (2026-12-01).' },
            { rowNumber: 3, cardNumber: 'PL-3', paidDay: '2026-12-09', exportCode: 'PAY-DIW-1', kind: 'FUTURE', text: 'Row 3 · PL-3: paid on 2026-12-09 is in the future (today is 2026-12-03).' },
          ],
        },
      });
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'bank.xlsx')] } });
    await screen.findByTestId('payments-preview');
    expect(screen.getByTestId('payments-returns')).toHaveTextContent(/1 card paid earlier came back from the bank \(RETURNED\).*Row 7 · PL-7 · ₹50\.00 · PAY-DIW-1 · returned UTR UTR000007: account closed/);
    const box = screen.getByTestId('payments-dates');
    expect(box).toHaveAttribute('role', 'alert');
    expect(box).toHaveTextContent(/“Paid on” dates in this file — check before applying: 2 cards with a date to check/);
    expect(box).toHaveTextContent(/Row 2 · PL-2: paid on 2026-03-30, before payment file PAY-DIW-1 was created/);
    expect(box).toHaveTextContent(/Row 3 · PL-3: paid on 2026-12-09 is in the future/);
    expect(box).toHaveTextContent(/FY 2025-26: 1 card \(₹10\.00\) · FY 2026-27: 1 card \(₹50\.00\)/);
    expect(box).toHaveTextContent(/30\/03\/2026: 1 card/);
    // Prominent: directly above the Apply button (nothing between the box and the button row).
    const apply = screen.getByRole('button', { name: 'Apply 3 results' });
    expect(box.nextElementSibling).toBe(apply.parentElement);
    expect(apply).toBeEnabled(); // a warning never blocks
  });

  it('Q6 + Q10: a part not saved names its problem card + every row; the error report download; the voided-outside check failure is loud', async () => {
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = () =>
      json({
        campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, fileName: 'bank.xlsx', fileSha256: 'e'.repeat(64), rowsInFile: 2, blankRows: 0, alreadyImported: null,
        counts: { paid: 2, failed: 0, returned: 0, paidPaise: 3000, failedPaise: 0, returnedPaise: 0, alreadyDone: 0, refused: 0, twoExports: 0, noStatus: 0, paidAfterCredited: 0 },
        toApply: [], toApplyTruncated: false, skipped: [], noStatus: [], tdsNotes: [],
      });
    routes['POST /api/scratch/campaigns/camp1/payouts/import/confirm'] = () => started('i1');
    routes['GET /api/scratch/campaigns/camp1/payouts/imports/i1/progress'] = () =>
      json(progressOf({
        state: 'STOPPED', status: 'READY', finished: true, partsTotal: 1, partsDone: 0, partsFailed: 1, rowsInFile: 2, applied: 0,
        result: {
          paid: 0, failed: 0, returned: 0, paidPaise: 0, failedPaise: 0, returnedPaise: 0,
          alreadyDone: 0, refused: 0, twoExports: 0, noStatus: 0, notApplied: 2, creditedQueued: 0, reconciled: [], paidAfterCredited: [], tdsNotes: [],
          voidedOutsideError: 'The 194R voided-outside check could not run — db hiccup. Open Payments to re-check.',
          parts: [{ part: 1, redemptions: 2, rows: 2, applied: 0, ok: false, error: '194R could not be recorded', rowNumbers: [2, 3], problems: [{ rowNumber: 3, cardNumber: 'PL-AMB', reason: '194R: Outlet ID "Amb1" matches 2 portal outlets.' }] }],
          partsFailed: 1, partsNote: '1 part of 1 could not be saved — 2 rows were NOT applied (listed with the reason).',
          message: 'Applied: 0 cards paid (₹0.00).',
        },
      }));
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'bank.xlsx')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 2 results' }));
    await screen.findByTestId('payments-result');
    expect(screen.getAllByRole('alert').some((a) => a.textContent === 'The 194R voided-outside check could not run — db hiccup. Open Payments to re-check.')).toBe(true);
    const parts = screen.getByRole('table', { name: 'Parts of this file' });
    expect(parts).toHaveTextContent(/Fix row 3 · card PL-AMB: 194R: Outlet ID "Amb1" matches 2 portal outlets\..*Rows 2, 3 were not applied\./);
    // The row-by-row error report is the result report on Downloads now (no in-page workbook for the result).
    expect(screen.queryByRole('button', { name: /Download error report/ })).toBeNull();
    expect(screen.getByTestId('payments-progress')).toHaveTextContent(/The full result report — every applied and not-applied row with the reason — is on Downloads/);
  });

  // ── background apply (Downloads pipeline) ─────────────────────────────────────────────────────────────────────────

  const smallPreview = () =>
    json({
      campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, fileName: 'bank.xlsx', fileSha256: 'f'.repeat(64), rowsInFile: 1, blankRows: 0, alreadyImported: null,
      counts: { paid: 1, failed: 0, returned: 0, paidPaise: 5000, failedPaise: 0, returnedPaise: 0, alreadyDone: 0, refused: 0, twoExports: 0, noStatus: 0, paidAfterCredited: 0 },
      toApply: [], toApplyTruncated: false, skipped: [], noStatus: [], tdsNotes: [],
    });
  const progressCalls = () => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/progress')).length;

  describe('with fake timers', () => {
    beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
    afterEach(() => vi.useRealTimers());

    it('live progress every 3 s: parts saved + cards updated, failed parts loud, a failed poll is quiet and retried; finished ⇒ summary, totals re-read, polling stops', async () => {
      const seq: (() => unknown)[] = [
        () => json(progressOf({ state: 'QUEUED', status: 'QUEUED' })),
        () => json(progressOf({ partsTotal: 12, partsDone: 3, applied: 1500, rowsInFile: 6000 })),
        () => json({ message: 'boom' }, false, 500),
        () => json(progressOf({ partsTotal: 12, partsDone: 5, partsFailed: 1, applied: 2500, rowsInFile: 6000 })),
        () => json(progressOf({ state: 'DONE', status: 'READY', finished: true, partsTotal: 12, partsDone: 11, partsFailed: 1, applied: 5500, rowsInFile: 6000, result: { paid: 5500, paidPaise: 100, message: 'Applied: 5,500 cards paid.' } })),
      ];
      routes['POST /api/scratch/campaigns/camp1/payouts/import'] = smallPreview;
      routes['POST /api/scratch/campaigns/camp1/payouts/import/confirm'] = () => started('i1');
      routes['GET /api/scratch/campaigns/camp1/payouts/imports/i1/progress'] = () => (seq.shift() ?? (() => { throw new Error('polled after finished'); }))();
      mount(meOf({}));
      fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'bank.xlsx')] } });
      fireEvent.click(await screen.findByRole('button', { name: 'Apply 1 result' }));
      const panel = await screen.findByTestId('payments-progress');
      expect(panel).toHaveTextContent(/Applying in the background — bank\.xlsx/);
      expect(await screen.findByText('Waiting to start…')).toBeInTheDocument();
      expect(panel).toHaveTextContent(/You can leave this page — the apply keeps running\. When it finishes, the full result report — every applied and not-applied row with the reason — will be on Downloads/);

      await vi.advanceTimersByTimeAsync(3000);
      expect(await screen.findByTestId('progress-text')).toHaveTextContent('3 of 12 parts saved · 1,500 cards updated · 6,000 rows in the file');
      expect(screen.getByRole('progressbar', { name: 'Parts done' })).toHaveAttribute('aria-valuenow', '25');

      await vi.advanceTimersByTimeAsync(3000);
      expect(await screen.findByText(/Couldn’t refresh the progress — trying again/)).toBeInTheDocument();
      expect(screen.getByTestId('progress-text')).toHaveTextContent('3 of 12 parts saved'); // last good progress stays

      await vi.advanceTimersByTimeAsync(3000);
      expect(await screen.findByTestId('parts-failed')).toHaveTextContent(/1 part could not be saved — its rows were NOT applied/);
      expect(screen.queryByText(/Couldn’t refresh the progress/)).toBeNull();

      const overviewsBefore = fetchMock.mock.calls.filter((c) => c[0] === '/api/scratch/campaigns/camp1/payouts').length;
      await vi.advanceTimersByTimeAsync(3000);
      expect(await screen.findByTestId('payments-result')).toHaveTextContent('Applied: 5,500 cards paid.');
      await waitFor(() => expect(fetchMock.mock.calls.filter((c) => c[0] === '/api/scratch/campaigns/camp1/payouts').length).toBe(overviewsBefore + 1));
      const polls = progressCalls();
      expect(polls).toBe(5);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(progressCalls()).toBe(polls); // stopped
    });

    it('page reload re-attaches to a running import (overview activeImport): progress shown, Apply disabled with a note; polling stops on unmount', async () => {
      routes['GET /api/scratch/campaigns/camp1/payouts'] = () =>
        json(overview({ activeImport: { importId: 'i7', exportRequestId: 'x7', fileName: 'other.xlsx', createdAt: '2026-12-03T05:00:00.000Z' } }));
      routes['GET /api/scratch/campaigns/camp1/payouts/imports/i7/progress'] = () => json(progressOf({ importId: 'i7', fileName: 'other.xlsx', partsTotal: 4, partsDone: 1, applied: 500 }));
      routes['POST /api/scratch/campaigns/camp1/payouts/import'] = smallPreview;
      const view = mount(meOf({}));
      const panel = await screen.findByTestId('payments-progress');
      expect(panel).toHaveTextContent(/Applying in the background — other\.xlsx/);
      expect(await screen.findByTestId('progress-text')).toHaveTextContent('1 of 4 parts saved · 500 cards updated');
      fireEvent.change(screen.getByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'bank.xlsx')] } });
      expect(await screen.findByRole('button', { name: 'Apply 1 result' })).toBeDisabled();
      expect(screen.getByTestId('apply-blocked')).toHaveTextContent(/A result file is already being applied for this campaign — wait for it to finish/);
      await vi.advanceTimersByTimeAsync(3000);
      const polls = progressCalls();
      expect(polls).toBeGreaterThanOrEqual(2);
      view.unmount();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(progressCalls()).toBe(polls);
    });
  });

  it('a second Apply while one runs elsewhere: the 409 message is shown as written', async () => {
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = smallPreview;
    routes['POST /api/scratch/campaigns/camp1/payouts/import/confirm'] = () =>
      json('A payment result import is already running for this campaign — wait for it to finish, then upload again.', false, 409);
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'bank.xlsx')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 1 result' }));
    expect(await screen.findByText('A payment result import is already running for this campaign — wait for it to finish, then upload again.')).toBeInTheDocument();
    expect(screen.getByTestId('payments-preview')).toBeInTheDocument(); // the preview stays
    expect(screen.queryByTestId('payments-progress')).toBeNull();
  });

  it('a 503 with the server’s own message is shown as written (not as a cut connection)', async () => {
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = smallPreview;
    routes['POST /api/scratch/campaigns/camp1/payouts/import/confirm'] = () => json('Background files are switched off right now — try again later.', false, 503);
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'bank.xlsx')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 1 result' }));
    expect(await screen.findByText('Background files are switched off right now — try again later.')).toBeInTheDocument();
    expect(screen.queryByText(/The connection was cut/)).toBeNull();
  });

  it('FAILED / NOT_STARTED: the error is shown loudly as written', async () => {
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = smallPreview;
    routes['POST /api/scratch/campaigns/camp1/payouts/import/confirm'] = () => started('i1');
    routes['GET /api/scratch/campaigns/camp1/payouts/imports/i1/progress'] = () =>
      json(progressOf({ state: 'NOT_STARTED', status: 'FAILED', finished: true, error: 'The file could not be read in the background — nothing was changed. Upload it again.' }));
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'bank.xlsx')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 1 result' }));
    const err = await screen.findByTestId('progress-error');
    expect(err).toHaveAttribute('role', 'alert');
    expect(err).toHaveTextContent('The file could not be read in the background — nothing was changed. Upload it again.');
    expect(screen.getByTestId('payments-progress')).toHaveTextContent(/The apply did not finish — bank\.xlsx/);
    expect(screen.queryByTestId('payments-result')).toBeNull();
  });

  it('audit 2026-12-03 (C): an apply that ended early after saved parts keeps "k of N parts saved" and never says "nothing was applied"', async () => {
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = smallPreview;
    routes['POST /api/scratch/campaigns/camp1/payouts/import/confirm'] = () => started('i1');
    routes['GET /api/scratch/campaigns/camp1/payouts/imports/i1/progress'] = () =>
      json(progressOf({ state: 'RUNNING', status: 'FAILED', finished: true, issue: 'INTERRUPTED', partsTotal: 4, partsDone: 2, applied: 900, error: 'A payment result import is already running — nothing from your file was applied.' }));
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'bank.xlsx')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 1 result' }));
    expect(await screen.findByTestId('progress-text')).toHaveTextContent('2 of 4 parts saved · 900 cards updated');
    const panel = screen.getByTestId('payments-progress');
    expect(panel).toHaveTextContent(/The apply was interrupted part-way — bank\.xlsx/);
    expect(panel).not.toHaveTextContent(/nothing/i);
    expect(screen.getByTestId('progress-error')).toHaveTextContent(/they stay applied/);
  });

  it('audit 2026-12-03 (C): DONE but the report file failed ⇒ "All parts applied; the report file could not be written" with the summary', async () => {
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = smallPreview;
    routes['POST /api/scratch/campaigns/camp1/payouts/import/confirm'] = () => started('i1');
    routes['GET /api/scratch/campaigns/camp1/payouts/imports/i1/progress'] = () =>
      json(progressOf({
        state: 'DONE', status: 'FAILED', finished: true, partsTotal: 1, partsDone: 1, applied: 1,
        error: 'All parts applied; the report file could not be written — open Payments for the summary.',
        result: { paid: 1, paidPaise: 5000, failed: 0, failedPaise: 0, refused: 0, alreadyDone: 0, noStatus: 0, parts: [], message: 'Applied: 1 card paid (₹50.00).' },
      }));
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'bank.xlsx')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 1 result' }));
    expect(await screen.findByTestId('progress-error')).toHaveTextContent('All parts applied; the report file could not be written — open Payments for the summary.');
    expect(screen.getByTestId('payments-progress')).toHaveTextContent(/The result file is applied — bank\.xlsx/);
    expect(screen.getByTestId('progress-text')).toHaveTextContent('1 of 1 part saved · 1 card updated');
    expect(screen.getByTestId('payments-result')).toBeInTheDocument();
  });

  it('audit 2026-12-03 (D): the overview\'s "did not start" apply is shown loudly as written', async () => {
    routes['GET /api/scratch/campaigns/camp1/payouts'] = () =>
      json(overview({ applyIssue: { kind: 'DID_NOT_START', importId: 'i9', restartable: false, fileName: 'late.xlsx', text: 'This apply did not start within 60 minutes of confirming — nothing was applied. Upload the file again.' } }));
    mount(meOf({}));
    const b = await screen.findByTestId('apply-issue');
    expect(b).toHaveAttribute('role', 'alert');
    expect(b).toHaveTextContent('late.xlsx: This apply did not start within 60 minutes of confirming — nothing was applied. Upload the file again.');
  });

  it('50,000-row preview: capped lists say "Showing the first 500 of N — the full list is in the result report after you apply"', async () => {
    const row = (i: number, action: string) => ({ rowNumber: i, action, cardNumber: `PL-${i}`, ref: `SC-${i}`, exportCode: 'PAY-DIW-1', amountPaise: 100, utr: `U${i}`, paidDay: null, reason: 'r', paidAfterCredited: false, notes: [] });
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = () =>
      json({
        campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, fileName: 'huge.xlsx', fileSha256: 'g'.repeat(64), rowsInFile: 50000, blankRows: 0, alreadyImported: null, maxRows: 50000,
        counts: { paid: 40000, failed: 0, returned: 1200, corrected: 900, paidPaise: 1, failedPaise: 0, returnedPaise: 1, correctedPaise: 1, alreadyDone: 0, refused: 2000, twoExports: 0, noStatus: 800, paidAfterCredited: 0 },
        toApply: [], toApplyTruncated: true,
        corrections: [row(2, 'CORRECT'), row(3, 'CORRECT')], correctionsTruncated: true,
        returns: [row(4, 'RETURN')], returnsTruncated: true,
        skipped: [{ rowNumber: 9, cardNumber: 'PL-9', status: 'PAID', kind: 'REFUSED', reason: 'bad' }], skippedTotal: 2000, skippedTruncated: true,
        noStatus: [{ rowNumber: 10, cardNumber: 'PL-10' }], noStatusTruncated: true, tdsNotes: [],
      });
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'huge.xlsx')] } });
    await screen.findByTestId('payments-preview');
    const tail = '— the full list is in the result report after you apply (the counts are complete).';
    expect(screen.getByTestId('payments-corrections')).toHaveTextContent(`900 cards marked failed earlier will be marked PAID`);
    expect(screen.getByTestId('payments-corrections')).toHaveTextContent(`Showing the first 2 of 900 ${tail}`);
    expect(screen.getByTestId('payments-returns')).toHaveTextContent(/1,200 cards paid earlier came back from the bank/);
    expect(screen.getByTestId('payments-returns')).toHaveTextContent(`Showing the first 1 of 1,200 ${tail}`);
    expect(screen.getByTestId('skipped-cap')).toHaveTextContent(`Showing the first 1 of 2,000 ${tail}`);
    expect(screen.getByTestId('no-status-cap')).toHaveTextContent(`Showing the first 1 of 800 ${tail}`);
    expect(screen.getByRole('button', { name: 'Apply 41,200 results' })).toBeEnabled();
  });

  it('Q9: approved cards with no amount are listed in red with their card numbers (not in "Ready to pay")', async () => {
    routes['GET /api/scratch/campaigns/camp1/payouts'] = () =>
      json(
        overview({
          totals: { ...overview().totals, noAmount: tile(1, 0) },
          noAmountNote: 'Approved but no amount — cannot be paid: 1 card.',
          noAmount: [{ cardId: 'n1', cardNumber: 'PL-NOAMT1', ref: 'SC-DIW-000011', outletCode: '1011', outletName: null }],
          noAmountTruncated: false,
        }),
      );
    mount(meOf({}));
    const box = await screen.findByTestId('no-amount');
    expect(box).toHaveAttribute('role', 'alert');
    expect(box).toHaveTextContent(/Approved but no amount — cannot be paid: 1 card\..*PL-NOAMT1 — SC-DIW-000011 · 1011/);
  });

  it('Send now: lists the unsent message and re-drives it; the outcome is shown', async () => {
    let list = [{ messageId: 'm1', redemptionId: 'r1', ref: 'SC-DIW-000001', outletCode: '1001', outletName: null, phoneMasked: '••••1234', kind: 'CREDITED', status: 'NOT_CONFIGURED', error: 'template not set', createdAt: '', attempts: 1, mayHaveGoneOut: false }];
    routes['GET /api/scratch/campaigns/camp1/messages/unsent'] = () => json({ items: list, truncated: false });
    routes['POST /api/scratch/campaigns/camp1/messages/m1/send-now'] = () => {
      list = [];
      return json({ outcome: { id: 'm2', kind: 'CREDITED', channel: 'WHATSAPP', status: 'SENT', error: null }, message: 'The "credited" WhatsApp was sent to the outlet.' });
    };
    mount(meOf({}));
    expect(await screen.findByTestId('unsent-m1')).toHaveTextContent(/“Credited” message — SC-DIW-000001 · 1001/);
    fireEvent.click(screen.getByRole('button', { name: 'Send now SC-DIW-000001 CREDITED' }));
    expect(await screen.findByText(/SC-DIW-000001: The "credited" WhatsApp was sent/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('unsent-m1')).not.toBeInTheDocument());
  });

  it('UPI correction: shows the blocking payment file; when allowed, a reason is required before any call', async () => {
    routes['GET /api/scratch/campaigns/camp1/payouts/outlets?code=1001'] = () =>
      json({ outlet: { id: 'o1', outletCode: '1001', name: 'Sharma', upiId: 'old@upi', upiCaptureMethod: 'MANUAL', upiCapturedAt: null, lastCorrection: null }, cards: { EXPORTED: 1 }, blockingExports: ['PAY-DIW-1'], canCorrect: false, blockedReason: 'In payment file PAY-DIW-1 — import its result first.' });
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Outlet ID'), { target: { value: '1001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find outlet' }));
    expect(await screen.findByText('In payment file PAY-DIW-1 — import its result first.')).toBeInTheDocument();
    expect(screen.queryByLabelText('New UPI ID')).not.toBeInTheDocument();

    routes['GET /api/scratch/campaigns/camp1/payouts/outlets?code=1001'] = () =>
      json({ outlet: { id: 'o1', outletCode: '1001', name: 'Sharma', upiId: 'old@upi', upiCaptureMethod: 'MANUAL', upiCapturedAt: null, lastCorrection: null }, cards: { FAILED: 1 }, blockingExports: [], canCorrect: true, blockedReason: null });
    routes['POST /api/scratch/campaigns/camp1/outlets/o1/upi-correction'] = () =>
      json({ outletId: 'o1', outletCode: '1001', previousUpiId: 'old@upi', upiId: 'new@okhdfc', redemptionsRefreshed: 1, message: 'UPI ID of outlet 1001 changed from old@upi to new@okhdfc.' });
    fireEvent.click(screen.getByRole('button', { name: 'Find outlet' }));
    fireEvent.change(await screen.findByLabelText('New UPI ID'), { target: { value: 'new@okhdfc' } });
    fireEvent.change(screen.getByLabelText('New UPI ID again'), { target: { value: 'new@okhdfc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save new UPI ID' }));
    expect(await screen.findByText(/Write the reason \(at least 5 characters\)/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('upi-correction'))).toBe(false);
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'outlet typed it wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save new UPI ID' }));
    expect(await screen.findByText(/changed from old@upi to new@okhdfc/)).toBeInTheDocument();
    const post = fetchMock.mock.calls.find((c) => String(c[0]).includes('upi-correction'))!;
    expect(JSON.parse(post[1].body as string)).toEqual({ newUpiId: 'new@okhdfc', reason: 'outlet typed it wrong' });
  });

  // ── UI audit 2026-12-04 ──────────────────────────────────────────────────────────────────────────────────────────

  const overviewCalls = () => fetchMock.mock.calls.filter((c) => c[0] === '/api/scratch/campaigns/camp1/payouts').length;
  const createPosts = () => fetchMock.mock.calls.filter((c) => c[0] === '/api/scratch/campaigns/camp1/payouts/exports').length;

  it('Create file asks first: the confirm shows the club’s cards + ₹ total; Cancel creates nothing', async () => {
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Club'), { target: { value: 'club1' } });
    fireEvent.click(screen.getByRole('button', { name: /Create file \(3 cards\)/ }));
    const dlg = await screen.findByTestId('create-confirm');
    expect(dlg).toHaveTextContent('3 cards from Gold, total ₹150.00.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('create-confirm')).toBeNull());
    expect(createPosts()).toBe(0);
    expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'POST')).toBe(false);
  });

  it('Create file with a cap below the ready count: "Up to N cards" and no made-up total', async () => {
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Most cards in this file'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: /Create file \(3 cards\)/ }));
    const dlg = await screen.findByTestId('create-confirm');
    expect(dlg).toHaveTextContent(/Up to 2 cards from all clubs \(of 3 cards ready, ₹150\.00 in all\)\. The file’s total depends on which cards are taken/);
  });

  it.each([
    ['the network drops (no reply)', () => Promise.reject(new TypeError('Failed to fetch')), /no reply from the server/],
    ['the server fails (500)', () => json('Internal server error', false, 500), /Internal server error/],
  ])('Create file: %s ⇒ "MAY have been created", the list is reloaded, never "No payment file was created"', async (_l, fail, why) => {
    routes['POST /api/scratch/campaigns/camp1/payouts/exports'] = fail as () => unknown;
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: /Create file \(3 cards\)/ }));
    const before = overviewCalls();
    fireEvent.click(await screen.findByRole('button', { name: 'Create the file' }));
    const msg = await screen.findByText(/We could not confirm whether the payment file was created/);
    expect(msg).toHaveTextContent(why);
    expect(msg).toHaveTextContent(/It MAY have been created — the payment files list below is being reloaded\. Check it before trying again/);
    expect(screen.queryByText(/No payment file was created/)).toBeNull();
    await waitFor(() => expect(overviewCalls()).toBeGreaterThan(before));
  });

  it('Create file: a 4xx refusal ⇒ "No payment file was created: <reason>"', async () => {
    routes['POST /api/scratch/campaigns/camp1/payouts/exports'] = () => json('No card is ready to pay for this club.', false, 400);
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: /Create file \(3 cards\)/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create the file' }));
    expect(await screen.findByText('No payment file was created: No card is ready to pay for this club.')).toBeInTheDocument();
    expect(screen.queryByText(/MAY have been created/)).toBeNull();
  });

  it('capped preview: the not-applied download says "first N of M", the file has a PARTIAL sheet, the page sentence agrees', async () => {
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = () =>
      json({
        campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, fileName: 'huge.xlsx', fileSha256: 'h'.repeat(64), rowsInFile: 5000, blankRows: 0, alreadyImported: null,
        counts: { paid: 100, failed: 0, returned: 0, paidPaise: 1, failedPaise: 0, returnedPaise: 0, alreadyDone: 0, refused: 2000, twoExports: 0, noStatus: 800, paidAfterCredited: 0 },
        toApply: [], toApplyTruncated: true,
        skipped: [{ rowNumber: 9, cardNumber: 'PL-9', status: 'PAID', kind: 'REFUSED', reason: 'bad' }], skippedTotal: 2000, skippedTruncated: true,
        noStatus: [{ rowNumber: 10, cardNumber: 'PL-10' }], noStatusTruncated: true, tdsNotes: [],
      });
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'huge.xlsx')] } });
    const btn = await screen.findByRole('button', { name: 'Download first 2 of 2,800 rows not applied' });
    expect(screen.queryByRole('button', { name: 'Download rows not applied' })).toBeNull();
    expect(screen.getByTestId('not-applied-partial')).toHaveTextContent(
      'This download has only the 2 rows listed here, not all 2,800 rows not applied. The full list — every row not applied, with the reason — is in the result report on Downloads after you apply.',
    );
    // The old "(in “Download rows not applied”)" claim is gone.
    expect(screen.getByTestId('no-status-cap')).toHaveTextContent(/^Rows with no status: Showing the first 1 of 800/);
    fireEvent.click(btn);
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0].name).toBe('scratch-payments-not-applied-PARTIAL.xlsx');
    const XLSX = await import('xlsx');
    const buf = await new Promise<ArrayBuffer>((res) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result as ArrayBuffer);
      fr.readAsArrayBuffer(downloads[0].blob);
    });
    const wb = XLSX.read(buf, { type: 'array' });
    expect(wb.SheetNames[0]).toBe('PARTIAL - read me');
    const note = XLSX.utils.sheet_to_json<string[]>(wb.Sheets['PARTIAL - read me'], { header: 1 });
    expect(String(note[1][0])).toMatch(/^PARTIAL LIST: this file has only the first 2 of 2,800 rows not applied .*result report on Downloads after you apply\./);
  });

  it('an uncapped preview keeps the plain "Download rows not applied" label and no PARTIAL note', async () => {
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = () =>
      json({
        campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, fileName: 'b.xlsx', fileSha256: 'i'.repeat(64), rowsInFile: 2, blankRows: 0, alreadyImported: null,
        counts: { paid: 1, failed: 0, returned: 0, paidPaise: 1, failedPaise: 0, returnedPaise: 0, alreadyDone: 0, refused: 1, twoExports: 0, noStatus: 0, paidAfterCredited: 0 },
        toApply: [], toApplyTruncated: false, skipped: [{ rowNumber: 3, cardNumber: 'PL-3', status: 'PAID', kind: 'REFUSED', reason: 'bad' }], noStatus: [], tdsNotes: [],
      });
    mount(meOf({}));
    fireEvent.change(await screen.findByLabelText('Upload bank result Excel'), { target: { files: [new File(['b'], 'b.xlsx')] } });
    expect(await screen.findByRole('button', { name: 'Download rows not applied' })).toBeInTheDocument();
    expect(screen.queryByTestId('not-applied-partial')).toBeNull();
  });

  it('the upload control shows a keyboard focus ring and looks disabled while the file is being checked', async () => {
    let release: (v: unknown) => void = () => undefined;
    routes['POST /api/scratch/campaigns/camp1/payouts/import'] = () => new Promise((res) => (release = res));
    mount(meOf({}));
    const input = await screen.findByLabelText('Upload bank result Excel');
    const label = screen.getByTestId('upload-label');
    expect(label.className).toMatch(/focus-within:outline-2/);
    fireEvent.change(input, { target: { files: [new File(['b'], 'b.xlsx')] } });
    expect(await screen.findByText('Checking the file…')).toBeInTheDocument();
    expect(input).toBeDisabled();
    expect(label).toHaveAttribute('aria-disabled', 'true');
    expect(label.querySelector('span')!.className).toMatch(/cursor-not-allowed/);
    release(json({ campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, fileName: 'b.xlsx', fileSha256: 'j'.repeat(64), rowsInFile: 0, blankRows: 0, alreadyImported: null, counts: { paid: 0, failed: 0, returned: 0, paidPaise: 0, failedPaise: 0, returnedPaise: 0, alreadyDone: 0, refused: 0, twoExports: 0, noStatus: 0, paidAfterCredited: 0 }, toApply: [], toApplyTruncated: false, skipped: [], noStatus: [], tdsNotes: [] }));
    await waitFor(() => expect(input).not.toBeDisabled());
  });

  const unsentItem = (over: Record<string, unknown> = {}) => ({
    messageId: 'm1', redemptionId: 'r1', ref: 'SC-DIW-000001', outletCode: '1001', outletName: null, phoneMasked: '••••1234', kind: 'APPROVED',
    status: 'NEVER_SENT', error: null, createdAt: '', attempts: 1, mayHaveGoneOut: true, ...over,
  });

  it('Send now on a message that may already have gone out asks first; "Don’t send" sends nothing; the status is in plain words', async () => {
    routes['GET /api/scratch/campaigns/camp1/messages/unsent'] = () => json({ items: [unsentItem()], truncated: false });
    routes['POST /api/scratch/campaigns/camp1/messages/m1/send-now'] = () =>
      json({ outcome: { id: 'm2', kind: 'APPROVED', channel: 'WHATSAPP', status: 'SENT', error: null }, message: 'The "approved" WhatsApp was sent.' });
    mount(meOf({}));
    expect(await screen.findByTestId('unsent-status-m1')).toHaveTextContent(/^Never sent$/);
    expect(screen.getByTestId('unsent-m1')).not.toHaveTextContent('NEVER_SENT');
    fireEvent.click(screen.getByRole('button', { name: 'Send now SC-DIW-000001 APPROVED' }));
    expect(await screen.findByTestId('resend-confirm')).toHaveTextContent(/This message may already have reached the outlet .*Send again anyway\?/);
    fireEvent.click(screen.getByRole('button', { name: 'Don’t send' }));
    await waitFor(() => expect(screen.queryByTestId('resend-confirm')).toBeNull());
    expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith('/send-now'))).toBe(false);
    fireEvent.click(await screen.findByRole('button', { name: 'Send now SC-DIW-000001 APPROVED' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send again anyway' }));
    expect(await screen.findByText(/SC-DIW-000001: The "approved" WhatsApp was sent/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/send-now'))).toHaveLength(1);
  });

  it('Send now: no reply ⇒ "It MAY have gone out", never a plain retry prompt', async () => {
    routes['GET /api/scratch/campaigns/camp1/messages/unsent'] = () => json({ items: [unsentItem({ mayHaveGoneOut: false, status: 'FAILED', error: 'Number blocked' })], truncated: false });
    routes['POST /api/scratch/campaigns/camp1/messages/m1/send-now'] = () => Promise.reject(new TypeError('Failed to fetch'));
    mount(meOf({}));
    expect(await screen.findByTestId('unsent-status-m1')).toHaveTextContent('Failed — Number blocked');
    fireEvent.click(screen.getByRole('button', { name: 'Send now SC-DIW-000001 APPROVED' }));
    expect(await screen.findByText(/SC-DIW-000001: we could not confirm whether the message was sent \(no reply from the server\)\. It MAY have gone out/)).toBeInTheDocument();
  });
});
