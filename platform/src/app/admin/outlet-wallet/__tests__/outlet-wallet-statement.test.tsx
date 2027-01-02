/// <reference types="vitest/globals" />
/**
 * Admin Outlet Wallet — month-range statement + "Download statement" (owner-approved 2026-12-05).
 * Same model as the partner wallet / sales ledger: the on-screen list = the outlet's FULL statement
 * (loaded ONCE, no range — uncapped) + its ₹ payouts, filtered CLIENT-SIDE to the picked months;
 * the download fetches exactly the picked range at click time.
 *
 *   AS1  one unranged statement load per outlet (encoded code), no …/transactions requests; the
 *        default period = first..last active month
 *   AS2  Apply a From/To filters client-side — no refetch; out-of-range rows hidden
 *   AS2b an inverted range cannot be applied
 *   AS3  Download → Excel fetches the picked range from the ADMIN route and names the file by outlet + range
 *   AS3b a statement for a DIFFERENT outlet is refused
 *   AS3c a non-primary outlet (2nd in the list) downloads its own statement
 *   AS4  pre-KYC: the empty statement → "No transactions for this period", Download disabled
 *   AS5  a failed statement load is a visible error and Retry reloads
 *   AS6  switching outlets drops the picked range; payouts are per outlet
 *   AS7  payouts extend the default range, show on screen (card + rows) and are IN the download
 *   AS7b a payout outside the picked range is neither listed nor downloaded
 *   AS8  a payouts failure is LOUD (alert + Retry), points still listed, download refused
 *   AS9  payouts 403 → permission message, NO Retry, download disabled, points still listed
 *   AS10 payouts fail on the reload after an Adjust while an older set exists → banner AND disabled
 *        download agree; the wallet section stays mounted (no "Loading wallet…" swap)
 *   AS11 a manual CREDIT / DEBIT posts exactly the reviewed amount, direction and partner, after Confirm
 *
 * Dates are computed relative to `new Date()` (never hardcoded).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { istMonthKey } from '@/lib/ist-date';

const downloadBlob = vi.fn();
vi.mock('@/lib/download', () => ({ downloadBlob: (...a: unknown[]) => downloadBlob(...a) }));
const statementToXlsxBlob = vi.fn((...a: unknown[]) => { void a; return new Blob(['x']); });
vi.mock('@/lib/wallet-statement/statement-xlsx', () => ({
  statementToXlsxBlob: (...a: unknown[]) => statementToXlsxBlob(...a),
}));
vi.mock('@/lib/wallet-statement/statement-pdf', () => ({
  statementToPdfBlob: vi.fn(async () => new Blob(['p'])),
}));
vi.mock('@/lib/admin-session', () => ({
  useAdminSession: () => ({ name: 'Test Admin' }),
}));
// A plain <select> stand-in for the searchable outlet picker.
vi.mock('@/components/ui/searchable-select', () => ({
  SearchableSelect: ({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: string[] }) => (
    <select aria-label="Outlet" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">—</option>
      {options.map((o) => <option key={o} value={o}>{o}</option>)}
    </select>
  ),
}));

import OutletWalletPage from '../page';

/* ── Fixtures (relative to now) ─────────────────────────────────────────────── */

const now = new Date();
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
const NEWEST = daysAgo(1);
const OLDEST = daysAgo(100);
const NEWEST_M = istMonthKey(NEWEST);
const OLDEST_M = istMonthKey(OLDEST);
const CURRENT_M = istMonthKey(now);
const PAYOUT_AT = daysAgo(200); // older than any points row → extends the default range
const PAYOUT_M  = istMonthKey(PAYOUT_AT);

const CODE   = 'OUT/1 A';          // needs URL-encoding
const ENC    = encodeURIComponent(CODE);
const CODE_B = 'OUTB';
const PRE    = 'PRE1';             // pre-KYC: no wallet

type Row = ReturnType<typeof row>;
function row(id: string, at: Date, description: string, points = 100) {
  return {
    id, date: at.toISOString(), transactionType: 'CREDIT_POINTS_EARNED', description,
    narration: null, fieldName: null, points, balanceBefore: 0, balanceAfter: points,
    referenceType: null, referenceId: null,
  };
}

function payout(id: string, at: Date, kpiLabel: string, status: 'PAID' | 'PENDING' | 'FAILED' = 'PAID') {
  return {
    id, period: istMonthKey(at), kpiLabel, achievedPct: 100, payoutAmountPaise: 50_000,
    uploadedAt: at.toISOString(), paidAt: status === 'PAID' ? at.toISOString() : undefined,
    utr: status === 'PAID' ? `UTR-${id}` : undefined, status,
  };
}

function summary(code: string, hasWallet: boolean) {
  return {
    outlet: { outletCode: code, name: `Shop ${code}`, ownerName: 'Owner' },
    partnerId: hasWallet ? `p-${code}` : null,
    hasWallet,
    wallet: {
      earnedPoints: 100, lockedPoints: 0, redeemablePoints: 100, redeemedPoints: 0, expiredPoints: 0,
      lifetimeEarned: 100, lifetimeRedeemed: 0, lifetimeExpired: 0, currency: 'PTS', conversionRate: 1,
    },
  };
}

type Reply = { status: number; body: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });

/** The statement route: no range → every row (oldest first, like the backend); ?from&to → that range. */
function statementOf(rows: Row[], extra: Record<string, unknown> = {}) {
  return (url: URL): Reply => {
    const from = url.searchParams.get('from');
    const to   = url.searchParams.get('to');
    const inRange = from && to ? rows.filter((r) => { const k = istMonthKey(new Date(r.date)); return k >= from && k <= to; }) : rows;
    return ok({ success: true, data: { openingBalance: 0, closingBalance: 100, currentBalance: 100, rows: inRange, ...extra } });
  };
}
const okPayouts = (payouts: unknown[]): Reply => ok({ success: true, data: { payouts } });

let statementResponder: (url: URL, code: string) => Reply;
let payoutsResponder: (code: string) => Reply;
const fetchMock = vi.fn();

function reply(r: Reply) {
  return Promise.resolve({ ok: r.status < 400, status: r.status, json: async () => r.body } as Response);
}

function installFetch() {
  fetchMock.mockImplementation((input: string) => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname === '/api/admin/outlets/ids') {
      return reply(ok({ success: true, data: { outlets: [CODE, CODE_B, PRE].map((outletId) => ({ outletId, isActive: true, kycStatus: 'X' })) } }));
    }
    if (url.pathname === '/api/wallet/adjust') return reply(ok({ success: true, data: { newBalance: 150 } }));
    const m = /^\/api\/wallet\/admin\/outlet\/(.+)\/(summary|statement|payouts)$/.exec(input.split('?')[0]);
    if (!m) return reply({ status: 404, body: { success: false, error: `unexpected ${input}` } });
    const code = decodeURIComponent(m[1]);
    if (m[2] === 'summary') return reply(ok({ success: true, data: summary(code, code !== PRE) }));
    if (m[2] === 'payouts') return reply(payoutsResponder(code));
    return reply(statementResponder(url, code));
  });
}

const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));
const statementLoads = () => urls().filter((u) => /\/statement$/.test(u));
const statementRangeCalls = () => urls().filter((u) => u.includes('/statement?'));

async function pickOutlet(code: string) {
  const select = await screen.findByRole('combobox', { name: 'Outlet' });
  await waitFor(() => expect(within(select).getByRole('option', { name: code })).toBeInTheDocument());
  fireEvent.change(select, { target: { value: code } });
}

function applyRange(from: string, to: string) {
  fireEvent.click(screen.getByTestId('period-picker-btn'));
  fireEvent.change(screen.getByLabelText('From'), { target: { value: from } });
  fireEvent.change(screen.getByLabelText('To'), { target: { value: to } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
}

async function downloadExcel() {
  await waitFor(() => expect(screen.getByTestId('statement-download-btn')).toBeEnabled());
  fireEvent.click(screen.getByTestId('statement-download-btn'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Excel (.xlsx)' }));
  await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
  return statementToXlsxBlob.mock.calls[0][0] as {
    outletCode: string; outletName: string; closingBalance: number;
    lines: { kind: string; description: string; amountInr?: number; utr?: string }[];
  };
}

const BASE_ROWS = [row('r0', OLDEST, 'Oldest credit'), row('r1', NEWEST, 'Newest credit')];

beforeEach(() => {
  fetchMock.mockReset();
  downloadBlob.mockReset();
  statementToXlsxBlob.mockClear();
  statementResponder = statementOf(BASE_ROWS);
  payoutsResponder = () => okPayouts([]);
  installFetch();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('Admin Outlet Wallet — month-range statement', () => {
  it('AS1: one unranged statement load (encoded code), no …/transactions requests, default = whole activity range', async () => {
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    expect(await screen.findByText('Newest credit')).toBeInTheDocument();
    expect(screen.getByText('Oldest credit')).toBeInTheDocument();
    expect(statementLoads()).toEqual([`/api/wallet/admin/outlet/${ENC}/statement`]);
    expect(statementRangeCalls()).toEqual([]);
    expect(urls().some((u) => u.includes('/transactions'))).toBe(false);
    expect(screen.getByTestId('period-picker-btn').textContent).toContain(OLDEST_M.slice(0, 4));
    expect(screen.getByTestId('admin-passbook-count')).toHaveTextContent('2 entries');
    // The existing summary + adjust features are still there.
    expect(screen.getByTestId('admin-available-to-redeem')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Adjust balance' })).toBeEnabled();
  });

  it('AS2: applying a From/To month filters client-side — no refetch', async () => {
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText('Oldest credit');
    const before = urls().length;
    applyRange(NEWEST_M, NEWEST_M);
    await waitFor(() => expect(screen.queryByText('Oldest credit')).toBeNull());
    expect(screen.getByText('Newest credit')).toBeInTheDocument();
    expect(screen.getByTestId('admin-passbook-count')).toHaveTextContent('1 entries');
    expect(urls().length).toBe(before);
  });

  it('AS2b: an inverted range cannot be applied', async () => {
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText('Newest credit');
    fireEvent.click(screen.getByTestId('period-picker-btn'));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: NEWEST_M } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: OLDEST_M } });
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  });

  it('AS3: Download → Excel fetches the picked range from the admin route and names the file by outlet + range', async () => {
    statementResponder = statementOf(BASE_ROWS, { outletCode: CODE, outletName: 'Shop From API' });
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText('Newest credit');
    const doc = await downloadExcel();
    expect(statementRangeCalls()).toEqual([`/api/wallet/admin/outlet/${ENC}/statement?from=${OLDEST_M}&to=${NEWEST_M}`]);
    expect(doc.outletCode).toBe(CODE);
    expect(doc.outletName).toBe('Shop From API');
    expect(doc.lines).toHaveLength(2);
    expect(downloadBlob.mock.calls[0][1]).toBe(`wallet-statement-OUT-1-A-${OLDEST_M}_${NEWEST_M}.xlsx`);
  });

  it('AS3b: a statement for a DIFFERENT outlet is refused (no mixed-outlet file)', async () => {
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText('Newest credit');
    statementResponder = statementOf(BASE_ROWS, { outletCode: 'SOMEONE-ELSE' });
    fireEvent.click(screen.getByTestId('statement-download-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'PDF' }));
    expect(await screen.findByText("Couldn't download. Try again.")).toBeInTheDocument();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('AS3c: a non-primary outlet (2nd in the list) downloads its OWN statement', async () => {
    statementResponder = (url, code) => statementOf(
      [row(`${code}-1`, NEWEST, `${code} credit`)],
      { outletCode: code, outletName: `Shop ${code}` },
    )(url);
    render(<OutletWalletPage />);
    await pickOutlet(CODE_B);
    await screen.findByText(`${CODE_B} credit`);
    const doc = await downloadExcel();
    expect(statementRangeCalls()).toEqual([`/api/wallet/admin/outlet/${CODE_B}/statement?from=${NEWEST_M}&to=${NEWEST_M}`]);
    expect(doc.outletCode).toBe(CODE_B);
    expect(doc.outletName).toBe(`Shop ${CODE_B}`);
    expect(downloadBlob.mock.calls[0][1]).toBe(`wallet-statement-${CODE_B}-${NEWEST_M}_${NEWEST_M}.xlsx`);
  });

  it('AS4: a pre-KYC outlet shows the empty statement on the current month, Download disabled', async () => {
    statementResponder = statementOf([]);
    render(<OutletWalletPage />);
    await pickOutlet(PRE);
    expect(await screen.findByText('No transactions for this period.')).toBeInTheDocument();
    expect(screen.getByText('This outlet has no wallet yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Adjust balance' })).toBeDisabled();
    expect(screen.getByTestId('statement-download-btn')).toBeDisabled();
    expect(statementLoads()).toEqual([`/api/wallet/admin/outlet/${PRE}/statement`]);
    expect(screen.getByTestId('period-picker-btn').textContent).toContain(CURRENT_M.slice(0, 4));
  });

  it('AS5: a failed statement load is shown as an error (not an empty list) and Retry reloads', async () => {
    statementResponder = () => ({ status: 500, body: { success: false, error: 'Statement service down' } });
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    expect(await screen.findByText('Statement service down')).toBeInTheDocument();
    expect(screen.queryByText('No transactions for this period.')).toBeNull();
    expect(screen.getByTestId('statement-download-btn')).toBeDisabled();

    statementResponder = statementOf([row('r1', NEWEST, 'Back again')]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Back again')).toBeInTheDocument();
  });

  it('AS6: switching outlets drops the picked range; payouts are per outlet (never the previous outlet\'s)', async () => {
    payoutsResponder = (code) => okPayouts([payout(`p-${code}`, NEWEST, code === CODE_B ? 'B Payout' : 'A Payout')]);
    statementResponder = (url, code) => statementOf(
      code === CODE_B ? [row('b0', OLDEST, 'Outlet B old'), row('b1', NEWEST, 'Outlet B row')]
        : [row('a0', OLDEST, 'Outlet A old'), row('a1', NEWEST, 'Outlet A row')],
    )(url);
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText('Outlet A old');
    applyRange(NEWEST_M, NEWEST_M);
    await waitFor(() => expect(screen.queryByText('Outlet A old')).toBeNull());

    await pickOutlet(CODE_B);
    expect(await screen.findByText('Outlet B old')).toBeInTheDocument();     // full default range again
    expect(screen.queryByText('Outlet A row')).toBeNull();
    expect(await screen.findByText(/B Payout ·/)).toBeInTheDocument();
    expect(screen.queryByText(/A Payout ·/)).toBeNull();
    expect(urls()).toContain(`/api/wallet/admin/outlet/${CODE_B}/payouts`);

    // Back to A: its earlier pick is NOT restored.
    await pickOutlet(CODE);
    expect(await screen.findByText('Outlet A old')).toBeInTheDocument();
  });

  it('AS7: ₹ payouts extend the default range, show on screen (card + rows) and are IN the download', async () => {
    payoutsResponder = (code) => okPayouts(code === CODE
      ? [payout('p1', PAYOUT_AT, 'Visibility Payout'), payout('pf', NEWEST, 'Failed One', 'FAILED')]
      : []);
    render(<OutletWalletPage />);
    await pickOutlet(CODE);

    expect(await screen.findByText(/Visibility Payout ·/)).toBeInTheDocument();
    expect(screen.getByText('Newest credit')).toBeInTheDocument();
    expect(screen.queryByText(/Failed One/)).toBeNull();
    expect(screen.getByTestId('payout-summary')).toBeInTheDocument();
    expect(screen.getByTestId('admin-passbook-count')).toHaveTextContent('3 entries');
    expect(urls()).toContain(`/api/wallet/admin/outlet/${ENC}/payouts`);

    const doc = await downloadExcel();
    // Default period = first..last month across points AND payouts.
    expect(statementRangeCalls()).toEqual([`/api/wallet/admin/outlet/${ENC}/statement?from=${PAYOUT_M}&to=${NEWEST_M}`]);
    const payoutLines = doc.lines.filter((l) => l.kind === 'payout');
    expect(payoutLines).toHaveLength(1);
    expect(payoutLines[0].description).toMatch(/^Visibility Payout · /);
    expect(payoutLines[0].amountInr).toBe(500);
    expect(payoutLines[0].utr).toBe('UTR-p1');
    expect(doc.lines.filter((l) => l.kind === 'points')).toHaveLength(2);
    expect(doc.lines[0].kind).toBe('payout'); // oldest first
    expect(downloadBlob.mock.calls[0][1]).toBe(`wallet-statement-OUT-1-A-${PAYOUT_M}_${NEWEST_M}.xlsx`);
  });

  it('AS7b: a payout outside the picked range is neither listed nor downloaded', async () => {
    payoutsResponder = () => okPayouts([payout('p1', PAYOUT_AT, 'Old Payout')]);
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText(/Old Payout ·/);
    applyRange(NEWEST_M, NEWEST_M);
    await waitFor(() => expect(screen.queryByText(/Old Payout ·/)).toBeNull());
    const doc = await downloadExcel();
    expect(doc.lines.map((l) => l.kind)).toEqual(['points']);
  });

  it('AS8: a payouts load failure is LOUD — alert + Retry, points still listed, download refused', async () => {
    payoutsResponder = () => ({ status: 500, body: { success: false, error: 'payout service down' } });
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    const alert = await screen.findByTestId('admin-payouts-error');
    expect(alert).toHaveTextContent(/Couldn't load this outlet's ₹ payouts/);
    expect(alert).toHaveTextContent('payout service down');
    expect(await screen.findByText('Newest credit')).toBeInTheDocument();
    expect(screen.getByTestId('statement-download-btn')).toBeDisabled();

    payoutsResponder = () => okPayouts([payout('p1', NEWEST, 'Recovered Payout')]);
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/Recovered Payout ·/)).toBeInTheDocument();
    expect(screen.queryByTestId('admin-payouts-error')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('statement-download-btn')).toBeEnabled());
  });

  it('AS9: payouts 403 → permission message, NO Retry, download disabled, points still listed', async () => {
    payoutsResponder = () => ({ status: 403, body: { success: false, error: 'Forbidden' } });
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    const alert = await screen.findByTestId('admin-payouts-error');
    expect(alert).toHaveTextContent("You don't have permission to see this outlet's ₹ payouts, so the full statement can't be downloaded.");
    expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(await screen.findByText('Newest credit')).toBeInTheDocument();
    expect(screen.getByTestId('statement-download-btn')).toBeDisabled();
  });

  it('AS10: payouts fail on the post-Adjust reload while an older set exists → banner and disabled download agree; section stays mounted', async () => {
    payoutsResponder = () => okPayouts([payout('p1', NEWEST, 'First Payout')]);
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText(/First Payout ·/);
    await waitFor(() => expect(screen.getByTestId('statement-download-btn')).toBeEnabled());
    const passbook = screen.getByTestId('admin-passbook');

    payoutsResponder = () => ({ status: 500, body: { success: false, error: 'flaky' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adjust balance' }));
    fireEvent.change(screen.getByLabelText('Amount (whole points)'), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'goodwill' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & submit' }));

    expect(await screen.findByTestId('admin-payouts-error')).toBeInTheDocument();
    expect(screen.getByTestId('statement-download-btn')).toBeDisabled();
    expect(screen.queryByText(/First Payout ·/)).toBeNull(); // list says "points only" — and is
    expect(screen.getByText('Newest credit')).toBeInTheDocument();
    expect(screen.getByTestId('admin-passbook')).toBe(passbook);  // never unmounted
    expect(screen.queryByText('Loading wallet…')).toBeNull();
    // One statement reload for the adjust (no double fetch).
    expect(statementLoads()).toHaveLength(2);
  });

  // Fails if submitAdjust (../page.tsx) sends another amount / direction / partner than the one reviewed on screen —
  // e.g. `amount: amountNum`, `type: adjType` or `partnerId: summary.partnerId` changed — or sends before the confirm.
  it.each([
    { direction: 'CREDIT', pick: null, amount: '50', sent: 50, review: /^Credit 50 points to Shop OUTB \(OUTB\)\?$/ },
    { direction: 'DEBIT', pick: 'Debit (remove points)', amount: '35', sent: 35, review: /^Debit 35 points from Shop OUTB \(OUTB\)\?$/ },
  ])('AS11: a manual $direction sends exactly the reviewed amount, direction and partner — once, only after Confirm', async ({ direction, pick, amount, sent, review }) => {
    const adjustCalls = () => fetchMock.mock.calls.filter((c) => String(c[0]) === '/api/wallet/adjust');
    render(<OutletWalletPage />);
    await pickOutlet(CODE_B);
    await screen.findByText('Newest credit');
    fireEvent.click(screen.getByRole('button', { name: 'Adjust balance' }));
    const dialog = screen.getByRole('dialog');
    if (pick) fireEvent.click(within(dialog).getByRole('button', { name: pick })); // Credit is the default
    fireEvent.change(screen.getByLabelText('Amount (whole points)'), { target: { value: amount } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: '  stock return  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    // What the admin reads before confirming = what is sent.
    expect(within(dialog).getByText((_t, el) => el?.tagName === 'P' && review.test(el.textContent ?? ''))).toBeInTheDocument();
    expect(adjustCalls()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Confirm & submit' }));
    expect(await within(dialog).findByText(/Balance adjusted/)).toBeInTheDocument();
    expect(adjustCalls()).toHaveLength(1);
    const init = adjustCalls()[0][1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      partnerId: `p-${CODE_B}`, amount: sent, type: direction, reason: 'stock return', approvedBy: 'Test Admin',
    });
  });
});
