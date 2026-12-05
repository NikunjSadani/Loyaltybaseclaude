/// <reference types="vitest/globals" />
/**
 * Admin Outlet Wallet — month-range statement + "Download statement" (owner-approved 2026-12-05).
 *
 *   AS1 the passbook = the admin statement route for the DEFAULT period (the outlet's first..last
 *       active month, read from the two ends of …/transactions), outlet code URL-encoded
 *   AS2 Apply a new From/To → refetch the statement with exactly that from/to; old rows never shown
 *   AS3 Download → Excel builds the shared StatementDoc from the ADMIN route (encoded code) and saves
 *       wallet-statement-<code>-<from>_<to>.xlsx
 *   AS4 a pre-KYC outlet (no wallet): no passbook-range fetch, the backend's empty statement →
 *       "No transactions for this period", Download disabled, the no-wallet banner unchanged
 *   AS5 a failed statement load is a visible error (never an empty list) and Retry refetches
 *   AS6 switching outlets drops the picked range — the new outlet opens on its own default period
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

const CODE = 'OUT/1 A';            // needs URL-encoding
const ENC  = encodeURIComponent(CODE);
const CODE_B = 'OUTB';
const PRE  = 'PRE1';               // pre-KYC: no wallet

function row(id: string, at: Date, description: string, points = 100) {
  return {
    id, date: at.toISOString(), transactionType: 'CREDIT_POINTS_EARNED', description,
    narration: null, fieldName: null, points, balanceBefore: 0, balanceAfter: points,
    referenceType: null, referenceId: null,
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

type Body = unknown;
let statementResponder: (url: URL) => { ok: boolean; body: Body };
let payoutsResponder: (code: string) => { ok: boolean; body: Body };

const PAYOUT_AT = daysAgo(200); // older than any points row → extends the default range
const PAYOUT_M  = istMonthKey(PAYOUT_AT);
function payout(id: string, at: Date, kpiLabel: string, status: 'PAID' | 'PENDING' | 'FAILED' = 'PAID') {
  return {
    id, period: istMonthKey(at), kpiLabel, achievedPct: 100, payoutAmountPaise: 50_000,
    uploadedAt: at.toISOString(), paidAt: status === 'PAID' ? at.toISOString() : undefined,
    utr: status === 'PAID' ? `UTR-${id}` : undefined, status,
  };
}
const okPayouts = (payouts: unknown[]) => ({ ok: true, body: { success: true, data: { payouts } } });
const fetchMock = vi.fn();

function json(body: Body, ok = true) {
  return Promise.resolve({ ok, status: ok ? 200 : 500, json: async () => body } as Response);
}

function installFetch() {
  fetchMock.mockImplementation((input: string) => {
    const url = new URL(input, 'http://localhost');
    const p = url.pathname;
    if (p === '/api/admin/outlets/ids') {
      return json({ success: true, data: { outlets: [CODE, CODE_B, PRE].map((outletId) => ({ outletId, isActive: true, kycStatus: 'X' })) } });
    }
    const m = /^\/api\/wallet\/admin\/outlet\/(.+)\/(summary|transactions|statement|payouts)$/.exec(input.split('?')[0]);
    if (!m) return json({ success: false, error: 'unexpected' }, false);
    const code = decodeURIComponent(m[1]);
    if (m[2] === 'summary') return json({ success: true, data: summary(code, code !== PRE) });
    if (m[2] === 'payouts') { const r = payoutsResponder(code); return json(r.body, r.ok); }
    if (m[2] === 'transactions') {
      const page = Number(url.searchParams.get('page'));
      const rows = page === 1 ? [{ date: NEWEST.toISOString() }] : [{ date: OLDEST.toISOString() }];
      return json({ success: true, data: { transactions: rows, pagination: { page, limit: 1, total: 3, pages: 3 } } });
    }
    const r = statementResponder(url);
    return json(r.body, r.ok);
  });
}

const statementCalls = () =>
  fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/statement?'));

function okStatement(rows: ReturnType<typeof row>[], extra: Record<string, unknown> = {}) {
  return { ok: true, body: { success: true, data: { openingBalance: 0, closingBalance: 100, currentBalance: 100, rows, ...extra } } };
}

async function pickOutlet(code: string) {
  const select = await screen.findByRole('combobox', { name: 'Outlet' });
  await waitFor(() => expect(within(select).getByRole('option', { name: code })).toBeInTheDocument());
  fireEvent.change(select, { target: { value: code } });
}

beforeEach(() => {
  fetchMock.mockReset();
  downloadBlob.mockReset();
  statementToXlsxBlob.mockClear();
  statementResponder = () => okStatement([row('r1', NEWEST, 'Newest credit'), row('r0', OLDEST, 'Oldest credit')]);
  payoutsResponder = () => okPayouts([]);
  installFetch();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('Admin Outlet Wallet — month-range statement', () => {
  it('AS1: loads the passbook from the admin statement route for the default activity range (encoded code)', async () => {
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    expect(await screen.findByText('Newest credit')).toBeInTheDocument();
    expect(screen.getByText('Oldest credit')).toBeInTheDocument();
    expect(statementCalls()).toEqual([`/api/wallet/admin/outlet/${ENC}/statement?from=${OLDEST_M}&to=${NEWEST_M}`]);
    expect(screen.getByTestId('admin-passbook-count')).toHaveTextContent('2 entries');
    // The existing summary + adjust features are still there.
    expect(screen.getByTestId('admin-available-to-redeem')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Adjust balance' })).toBeEnabled();
  });

  it('AS2: applying a From/To month refetches the statement for exactly that range', async () => {
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText('Newest credit');

    statementResponder = () => okStatement([row('r9', NEWEST, 'Only this month')]);
    fireEvent.click(screen.getByTestId('period-picker-btn'));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: NEWEST_M } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: NEWEST_M } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    expect(await screen.findByText('Only this month')).toBeInTheDocument();
    expect(screen.queryByText('Oldest credit')).toBeNull();
    expect(statementCalls().at(-1)).toBe(`/api/wallet/admin/outlet/${ENC}/statement?from=${NEWEST_M}&to=${NEWEST_M}`);
  });

  it('AS2b: an inverted range cannot be applied', async () => {
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText('Newest credit');
    fireEvent.click(screen.getByTestId('period-picker-btn'));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: NEWEST_M } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: OLDEST_M } });
    if (NEWEST_M !== OLDEST_M) expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  });

  it('AS3: Download → Excel builds the doc from the admin route and names the file by outlet + range', async () => {
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText('Newest credit');

    statementResponder = () => okStatement([row('r1', NEWEST, 'Newest credit')], { outletCode: CODE, outletName: 'Shop From API' });
    const before = statementCalls().length;
    fireEvent.click(screen.getByTestId('statement-download-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Excel (.xlsx)' }));

    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(statementCalls().slice(before)).toEqual([`/api/wallet/admin/outlet/${ENC}/statement?from=${OLDEST_M}&to=${NEWEST_M}`]);
    const doc = statementToXlsxBlob.mock.calls[0][0] as { outletCode: string; outletName: string; lines: unknown[]; closingBalance: number };
    expect(doc.outletCode).toBe(CODE);
    expect(doc.outletName).toBe('Shop From API');
    expect(doc.lines).toHaveLength(1);
    expect(doc.closingBalance).toBe(100);
    expect(downloadBlob.mock.calls[0][1]).toBe(`wallet-statement-OUT-1-A-${OLDEST_M}_${NEWEST_M}.xlsx`);
  });

  it('AS3b: a statement for a DIFFERENT outlet is refused (no mixed-outlet file)', async () => {
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText('Newest credit');
    statementResponder = () => okStatement([row('r1', NEWEST, 'x')], { outletCode: 'SOMEONE-ELSE' });
    fireEvent.click(screen.getByTestId('statement-download-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'PDF' }));
    expect(await screen.findByText("Couldn't download. Try again.")).toBeInTheDocument();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('AS4: a pre-KYC outlet shows the empty statement, Download disabled, no passbook-range fetch', async () => {
    statementResponder = () => okStatement([], { openingBalance: 0, closingBalance: 0, currentBalance: 0 });
    render(<OutletWalletPage />);
    await pickOutlet(PRE);
    expect(await screen.findByText('No transactions for this period.')).toBeInTheDocument();
    expect(screen.getByText('This outlet has no wallet yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Adjust balance' })).toBeDisabled();
    expect(screen.getByTestId('statement-download-btn')).toBeDisabled();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/transactions'))).toBe(false);
    expect(statementCalls()).toEqual([`/api/wallet/admin/outlet/${PRE}/statement?from=${CURRENT_M}&to=${CURRENT_M}`]);
  });

  it('AS5: a failed statement load is shown as an error (not an empty list) and Retry refetches', async () => {
    statementResponder = () => ({ ok: false, body: { success: false, error: 'Statement service down' } });
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    expect(await screen.findByText('Statement service down')).toBeInTheDocument();
    expect(screen.queryByText('No transactions for this period.')).toBeNull();
    expect(screen.getByTestId('statement-download-btn')).toBeDisabled();

    statementResponder = () => okStatement([row('r1', NEWEST, 'Back again')]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Back again')).toBeInTheDocument();
  });

  it('AS7: ₹ payouts from the admin route extend the default range, show on screen (card + rows) and are IN the download', async () => {
    payoutsResponder = (code) => okPayouts(code === CODE
      ? [payout('p1', PAYOUT_AT, 'Visibility Payout'), payout('pf', NEWEST, 'Failed One', 'FAILED')]
      : []);
    render(<OutletWalletPage />);
    await pickOutlet(CODE);

    // Combined list: points rows + the PAID payout; the FAILED one is excluded (partner/sales rule).
    expect(await screen.findByText(/Visibility Payout ·/)).toBeInTheDocument();
    expect(screen.getByText('Newest credit')).toBeInTheDocument();
    expect(screen.queryByText(/Failed One/)).toBeNull();
    expect(screen.getByTestId('payout-summary')).toBeInTheDocument();
    expect(screen.getByTestId('admin-passbook-count')).toHaveTextContent('3 entries');
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toContain(`/api/wallet/admin/outlet/${ENC}/payouts`);
    // Default period = first..last month across points AND payouts.
    expect(statementCalls().at(-1)).toBe(`/api/wallet/admin/outlet/${ENC}/statement?from=${PAYOUT_M}&to=${NEWEST_M}`);

    fireEvent.click(screen.getByTestId('statement-download-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Excel (.xlsx)' }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    const doc = statementToXlsxBlob.mock.calls[0][0] as { lines: { kind: string; description: string; amountInr?: number; utr?: string }[] };
    const payoutLines = doc.lines.filter((l) => l.kind === 'payout');
    expect(payoutLines).toHaveLength(1);
    expect(payoutLines[0].description).toMatch(/^Visibility Payout · /);
    expect(payoutLines[0].amountInr).toBe(500);
    expect(payoutLines[0].utr).toBe('UTR-p1');
    expect(doc.lines.filter((l) => l.kind === 'points')).toHaveLength(2);
    // Oldest first in the file: the payout (200 days ago) leads.
    expect(doc.lines[0].kind).toBe('payout');
    expect(downloadBlob.mock.calls[0][1]).toBe(`wallet-statement-OUT-1-A-${PAYOUT_M}_${NEWEST_M}.xlsx`);
  });

  it('AS7b: a payout outside the picked range is neither listed nor downloaded', async () => {
    payoutsResponder = () => okPayouts([payout('p1', PAYOUT_AT, 'Old Payout')]);
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText(/Old Payout ·/);
    statementResponder = () => okStatement([row('r9', NEWEST, 'Only this month')]);
    fireEvent.click(screen.getByTestId('period-picker-btn'));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: NEWEST_M } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: NEWEST_M } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(await screen.findByText('Only this month')).toBeInTheDocument();
    expect(screen.queryByText(/Old Payout ·/)).toBeNull();

    fireEvent.click(screen.getByTestId('statement-download-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Excel (.xlsx)' }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    const doc = statementToXlsxBlob.mock.calls[0][0] as { lines: { kind: string }[] };
    expect(doc.lines.map((l) => l.kind)).toEqual(['points']);
  });

  it('AS8: a payouts load failure is LOUD — alert shown, points still listed, download refused (never a points-only file)', async () => {
    payoutsResponder = () => ({ ok: false, body: { success: false, error: 'payout service down' } });
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    expect(await screen.findByTestId('admin-payouts-error')).toHaveTextContent(/Couldn't load this outlet's ₹ payouts/);
    expect(screen.getByTestId('admin-payouts-error')).toHaveTextContent('payout service down');
    expect(await screen.findByText('Newest credit')).toBeInTheDocument();
    expect(screen.getByTestId('statement-download-btn')).toBeDisabled();

    // Retry → payouts load → the alert goes and the download is available again.
    payoutsResponder = () => okPayouts([payout('p1', NEWEST, 'Recovered Payout')]);
    fireEvent.click(within(screen.getByTestId('admin-payouts-error')).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/Recovered Payout ·/)).toBeInTheDocument();
    expect(screen.queryByTestId('admin-payouts-error')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('statement-download-btn')).toBeEnabled());
  });

  it('AS6: switching outlets drops the picked range — the new outlet opens on its own default period', async () => {
    // Payouts dated NEWEST so they don't move the default range asserted below.
    payoutsResponder = (code) => okPayouts([payout(`p-${code}`, NEWEST, code === CODE_B ? 'B Payout' : 'A Payout')]);
    render(<OutletWalletPage />);
    await pickOutlet(CODE);
    await screen.findByText('Newest credit');
    fireEvent.click(screen.getByTestId('period-picker-btn'));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: NEWEST_M } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: NEWEST_M } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(statementCalls().at(-1)).toContain(`from=${NEWEST_M}&to=${NEWEST_M}`));

    statementResponder = (url) => okStatement(url.pathname.includes(CODE_B) ? [row('b1', NEWEST, 'Outlet B row')] : [row('a1', NEWEST, 'Outlet A row')]);
    await pickOutlet(CODE_B);
    expect(await screen.findByText('Outlet B row')).toBeInTheDocument();
    expect(screen.queryByText('Newest credit')).toBeNull();
    // Payouts are per outlet: B's own, never A's.
    expect(await screen.findByText(/B Payout ·/)).toBeInTheDocument();
    expect(screen.queryByText(/A Payout ·/)).toBeNull();
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toContain(`/api/wallet/admin/outlet/${CODE_B}/payouts`);
    expect(statementCalls().at(-1)).toBe(`/api/wallet/admin/outlet/${CODE_B}/statement?from=${OLDEST_M}&to=${NEWEST_M}`);

    // Back to A: its earlier pick is NOT restored — every outlet switch opens on the default period.
    await pickOutlet(CODE);
    expect(await screen.findByText('Outlet A row')).toBeInTheDocument();
    expect(statementCalls().at(-1)).toBe(`/api/wallet/admin/outlet/${ENC}/statement?from=${OLDEST_M}&to=${NEWEST_M}`);
  });
});
