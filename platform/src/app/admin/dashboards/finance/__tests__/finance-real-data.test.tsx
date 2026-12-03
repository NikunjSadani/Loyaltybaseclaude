/// <reference types="vitest/globals" />
/**
 * Admin Finance Dashboard — REAL data wiring.
 *
 * Every number on the page is wired to GET /api/admin/dashboard/finance. These
 * tests prove:
 *  - RD1: a points-liability ₹ value renders from the fetched payload
 *  - RD2: the breakage % renders
 *  - RD3: a TDS outstanding ₹ value renders (194R tenant + 194C platform labelled)
 *  - RD4: a fund balance ₹ value renders
 *  - RD5: NO fabricated fallback — when the fetch rejects, an error state shows and
 *         the real payload numbers are NOT in the document.
 *  - FM*: the ONE page Month picker (owner 2026-12-02) — header, default the current IST month, ?month= / session
 *         restore, refetch on change, breakage follows the month ("All time" = lifetime), TDS = the FY of the month
 *         ("FY 2026-27"), liability + fund tagged as snapshots, loading + error on a month refetch.
 *  (The RD tests' fixture is the OLDER API shape — no monthFilter / breakage.month — and must keep rendering.)
 */

import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import FinanceDashboardPage from '../page';
import { dashboardProgramStorageKey } from '@/lib/dashboard-program';
import { dashboardMonthStorageKey } from '@/lib/dashboard-month';
import { currentIstMonth, monthLabel, monthOptions } from '@/lib/visibility-report';

const PAYLOAD = {
  scope: { tenant: 'Deoleo', generatedAt: '2026-06-27T08:30:00.000Z', fy: '2025-26' },
  liability: {
    redeemablePoints: 50_000,
    lockedPoints: 12_000,
    conversionRate: 10,
    redeemableRupees: 5_000,
    lockedRupees: 1_200,
  },
  breakage: {
    period: '2026-06',
    expiredPoints: 2_000,
    issuedPoints: 40_000,
    breakagePct: 5,
    expiredRupees: 200,
  },
  tds: {
    fy: '2025-26',
    sec194R: { liabilityRupees: 10_000, depositedRupees: 4_000, outstandingRupees: 6_000 },
    sec194C: { liabilityRupees: 25_000, depositedRupees: 5_000, outstandingRupees: 20_000 },
  },
  fund: {
    receivedRupees: 100_000,
    adjustmentsRupees: -1_000,
    committedRupees: 8_000,
    paidRupees: 70_000,
    returnedRupees: 1_000,
    balanceRupees: 22_000,
    lowBalance: false,
    thresholdRupees: null,
    hasSettings: true,
  },
};

function mockFetchOk() {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve(PAYLOAD),
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('Admin Finance Dashboard — real data', () => {
  it('RD1: renders a points-liability ₹ value from the payload', async () => {
    mockFetchOk();
    render(<FinanceDashboardPage />);
    // redeemable ₹5,000 (appears on the stat card and the detail block)
    expect((await screen.findAllByText('₹5,000.00')).length).toBeGreaterThan(0);
    // locked points line is unique to the detail block
    expect(await screen.findByText('12,000 points')).toBeInTheDocument();
  });

  it('owner D2: liability split — owed by negative wallets is named next to the liability; nothing extra when none (Deoleo)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ...PAYLOAD, liability: { ...PAYLOAD.liability, owedPoints: 2_986, owedWallets: 2 } }),
    }));
    render(<FinanceDashboardPage />);
    expect(
      await screen.findByText(/Liability counts positive balances only — 2,986 pts owed by 2 wallets with a negative balance are not included\./),
    ).toBeInTheDocument();
  });

  it('owner D2: no negative wallets → the liability card reads exactly as before', async () => {
    mockFetchOk();
    render(<FinanceDashboardPage />);
    expect(await screen.findByText('50,000 pts redeemable')).toBeInTheDocument();
    expect(screen.queryByText(/Liability counts positive balances only/)).toBeNull();
  });

  it('RD2: renders the breakage %', async () => {
    mockFetchOk();
    render(<FinanceDashboardPage />);
    // breakage 5.0% renders (stat card + breakage panel)
    expect((await screen.findAllByText('5.0%')).length).toBeGreaterThan(0);
    expect(await screen.findByText('2,000 expired / 40,000 issued')).toBeInTheDocument();
  });

  it('RD3: renders a TDS outstanding value, with 194R tenant + 194C platform labelled', async () => {
    mockFetchOk();
    render(<FinanceDashboardPage />);
    // 194C outstanding ₹20,000 (unique value)
    expect(await screen.findByText('₹20,000.00')).toBeInTheDocument();
    // both sections present and labelled
    expect(await screen.findByText('Section 194R')).toBeInTheDocument();
    expect(await screen.findByText('Section 194C')).toBeInTheDocument();
    expect(await screen.findByText('Tenant')).toBeInTheDocument();
    expect(await screen.findByText('Platform')).toBeInTheDocument();
  });

  it('RD3b: the 194R tile shows the imported-payouts note only when the API sends it', async () => {
    mockFetchOk();
    const { unmount } = render(<FinanceDashboardPage />);
    await screen.findByText('Section 194R');
    expect(screen.queryByTestId('finance-tds-imported-note')).not.toBeInTheDocument();
    unmount();

    const withNote = {
      ...PAYLOAD,
      tds: {
        ...PAYLOAD.tds,
        sec194R: { ...PAYLOAD.tds.sec194R, importedPayoutsNote: 'Includes imported (vendor) payouts paid on/after 1 Apr 2026' },
      },
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(withNote) }));
    render(<FinanceDashboardPage />);
    expect(await screen.findByTestId('finance-tds-imported-note')).toHaveTextContent(
      'Includes imported (vendor) payouts paid on/after 1 Apr 2026 — liability only, nothing was withheld.',
    );
  });

  it('B5a: the 194R tile notes scratch prizes with TDS method not yet recorded only when the API sends them (> 0)', async () => {
    mockFetchOk();
    const { unmount } = render(<FinanceDashboardPage />);
    await screen.findByText('Section 194R');
    expect(screen.queryByTestId('finance-tds-method-pending-note')).not.toBeInTheDocument();
    unmount();

    const withPending = {
      ...PAYLOAD,
      tds: {
        ...PAYLOAD.tds,
        sec194R: {
          ...PAYLOAD.tds.sec194R,
          methodPendingRupees: 25000,
          methodPendingNote: 'Includes ₹25,000.00 scratch prizes across 2 retailers (TDS method not yet recorded).',
        },
      },
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(withPending) }));
    render(<FinanceDashboardPage />);
    expect(await screen.findByTestId('finance-tds-method-pending-note')).toHaveTextContent(
      'Includes ₹25,000.00 scratch prizes across 2 retailers (TDS method not yet recorded). Counted in the 194R figures above — TDS is due only once a retailer passes the yearly 194R threshold.',
    );
  });

  it('RD4: renders a fund balance value', async () => {
    mockFetchOk();
    render(<FinanceDashboardPage />);
    // balance ₹22,000 is unique to the fund block (and the headline card)
    expect((await screen.findAllByText('₹22,000.00')).length).toBeGreaterThan(0);
    expect(await screen.findByText('Advance received')).toBeInTheDocument();
    expect(screen.getByText('Fund balance')).toBeInTheDocument();
    expect(screen.getByText('₹8,000.00 committed, not yet paid')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /open fund reconciliation/i })).toHaveAttribute('href', '/admin/fund');
    expect(screen.queryByTestId('finance-fund-low')).not.toBeInTheDocument();
  });

  function mockFund(fund: unknown) {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ ...PAYLOAD, fund }) }));
  }

  it('RD4b (B1/C5): fund === null (caller may not see the fund) → no fund card, no fund stat, rest renders', async () => {
    mockFund(null);
    render(<FinanceDashboardPage />);
    expect(await screen.findByText('Section 194R')).toBeInTheDocument();
    expect(screen.queryByTestId('finance-fund-card')).not.toBeInTheDocument();
    expect(screen.queryByText('Fund balance')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /open fund reconciliation/i })).not.toBeInTheDocument();
  });

  it('RD4c: noClientContext → "Open a client first", no ₹ fund figures', async () => {
    mockFund({ ...PAYLOAD.fund, balanceRupees: 0, hasSettings: false, noClientContext: true });
    render(<FinanceDashboardPage />);
    expect(await screen.findByTestId('finance-fund-no-client')).toHaveTextContent(/Open a client first/);
    expect(screen.queryByText('Fund balance')).not.toBeInTheDocument();
    expect(screen.queryByText('Advance received')).not.toBeInTheDocument();
  });

  it('RD4d: hasSettings=false → "Not set up", no ₹ fund figures', async () => {
    mockFund({ ...PAYLOAD.fund, hasSettings: false, noClientContext: false });
    render(<FinanceDashboardPage />);
    expect(await screen.findByTestId('finance-fund-not-set-up')).toHaveTextContent(/Not set up/);
    expect(screen.queryByText('Fund balance')).not.toBeInTheDocument();
    expect(screen.queryByText('₹22,000.00')).not.toBeInTheDocument();
  });

  it('RD5: on fetch failure shows an error state and NO real payload numbers', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);

    render(<FinanceDashboardPage />);

    // explicit error state appears
    expect(await screen.findByTestId('finance-dashboard-error')).toBeInTheDocument();

    // no real data leaked into the error view
    expect(screen.queryByText('₹5,000.00')).not.toBeInTheDocument();
    expect(screen.queryByText('₹20,000.00')).not.toBeInTheDocument();
    expect(screen.queryByText('5.0%')).not.toBeInTheDocument();
    expect(screen.queryByText('₹22,000.00')).not.toBeInTheDocument();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });
});

/* ─── FM*: the ONE page Month picker (owner 2026-12-02) ───────────────────────────────────── */

const CUR = currentIstMonth();
const PREV = monthOptions(2)[1].value;
const MONTH_KEY = dashboardMonthStorageKey(dashboardProgramStorageKey('bajaj', 'u1'));
const monthOf = (u: string) => new URL(u, 'http://x').searchParams.get('month') ?? CUR;
/** "2026-27" for any month of Apr 2026 – Mar 2027 (the API's FY label). */
function fyOf(m: string): string {
  const y = Number(m.slice(0, 4));
  const start = Number(m.slice(5, 7)) >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

function mockFinanceByMonth(opts: { fail?: (m: string) => boolean; hold?: (m: string) => Promise<void> | null } = {}) {
  const fn = vi.fn(async (url: string) => {
    const u = String(url);
    if (u.startsWith('/api/auth/me')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 'u1', clientId: 'bajaj' } }) };
    }
    const m = monthOf(u);
    const wait = opts.hold?.(m);
    if (wait) await wait;
    if (opts.fail?.(m)) return { ok: false, status: 400, json: async () => ({}) };
    const fy = fyOf(m === 'all' ? CUR : m);
    return {
      ok: true, status: 200,
      json: async () => ({
        success: true,
        data: {
          ...PAYLOAD,
          scope: { ...PAYLOAD.scope, fy },
          monthFilter: { month: m, currentMonth: CUR },
          breakage: {
            ...PAYLOAD.breakage,
            month: m,
            period: m === 'all' ? 'All time' : `Long ${m}`,
            expiredPoints: m === PREV ? 777 : PAYLOAD.breakage.expiredPoints,
          },
          tds: { ...PAYLOAD.tds, fy },
        },
      }),
    };
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}
const finUrls = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/admin/dashboard/finance'));

describe('Admin Finance Dashboard — page month', () => {
  afterEach(() => {
    try { window.sessionStorage.clear(); } catch { /* ignore */ }
    window.history.replaceState(null, '', '/');
  });

  it('FM1: the Month picker is in the header; default = current IST month; breakage + TDS say their period; snapshots tagged', async () => {
    const fn = mockFinanceByMonth();
    render(<FinanceDashboardPage />);
    await screen.findByTestId('finance-dashboard');
    expect((screen.getByTestId('finance-month-filter') as HTMLSelectElement).value).toBe(CUR);
    expect(finUrls(fn)).toEqual([`/api/admin/dashboard/finance?month=${CUR}`]);
    expect(screen.getByTestId('finance-breakage-title')).toHaveTextContent(`Breakage · ${monthLabel(CUR)}`);
    expect(screen.getByText(`Breakage · ${monthLabel(CUR)}`, { selector: 'p' })).toBeInTheDocument(); // stat card
    expect(screen.getByTestId('finance-breakage-period')).toHaveTextContent(`Points issued and expired in ${monthLabel(CUR)}`);
    expect(screen.getByTestId('finance-tds-title')).toHaveTextContent(`TDS Position · FY ${fyOf(CUR)}`);
    expect(screen.getByText(new RegExp(`Figures for the financial year of ${monthLabel(CUR)}`))).toBeInTheDocument();
    for (const id of ['redeemable', 'locked', 'liability', 'fund-balance', 'fund']) {
      expect(screen.getByTestId(`snapshot-tag-${id}`)).toHaveTextContent('As of today — not affected by the month');
    }
    expect(screen.queryByTestId('finance-program-filter')).not.toBeInTheDocument(); // no Program filter here
  });

  it('FM2: changing the month refetches; All time → month=all, breakage "All time" (lifetime), TDS = current FY', async () => {
    const fn = mockFinanceByMonth();
    render(<FinanceDashboardPage />);
    await screen.findByTestId('finance-dashboard');
    fireEvent.change(screen.getByTestId('finance-month-filter'), { target: { value: PREV } });
    await waitFor(() => expect(finUrls(fn)).toContain(`/api/admin/dashboard/finance?month=${PREV}`));
    await waitFor(() => expect(screen.getByTestId('finance-breakage-title')).toHaveTextContent(`Breakage · ${monthLabel(PREV)}`));
    expect(screen.getByText('777 expired / 40,000 issued')).toBeInTheDocument();
    expect(screen.getByTestId('finance-tds-title')).toHaveTextContent(`FY ${fyOf(PREV)}`);
    expect(new URLSearchParams(window.location.search).get('month')).toBe(PREV);

    fireEvent.change(screen.getByTestId('finance-month-filter'), { target: { value: 'all' } });
    await waitFor(() => expect(finUrls(fn)).toContain('/api/admin/dashboard/finance?month=all'));
    await waitFor(() => expect(screen.getByTestId('finance-breakage-title')).toHaveTextContent('Breakage · All time'));
    expect(screen.getByTestId('finance-breakage-period')).toHaveTextContent('Lifetime — every point ever issued');
    expect(screen.getByTestId('finance-tds-title')).toHaveTextContent(`TDS Position · FY ${fyOf(CUR)}`);
    expect(screen.getByText(/the current financial year \(All time is picked\)/)).toBeInTheDocument();
  });

  it('FM3: ?month= in the URL is used on the first fetch', async () => {
    window.history.replaceState(null, '', `/admin/dashboards/finance?month=${PREV}`);
    const fn = mockFinanceByMonth();
    render(<FinanceDashboardPage />);
    await screen.findByTestId('finance-dashboard');
    expect(finUrls(fn)).toEqual([`/api/admin/dashboard/finance?month=${PREV}`]);
  });

  it('FM4: a month picked on another dashboard (sessionStorage) is restored', async () => {
    window.sessionStorage.setItem(MONTH_KEY, 'all');
    const fn = mockFinanceByMonth();
    render(<FinanceDashboardPage />);
    await waitFor(() => expect(finUrls(fn)).toContain('/api/admin/dashboard/finance?month=all'));
    await waitFor(() => expect(screen.getByTestId('finance-breakage-title')).toHaveTextContent('All time'));
    expect((screen.getByTestId('finance-month-filter') as HTMLSelectElement).value).toBe('all');
  });

  it('FM5: loading shows the picker; a refetch keeps the old labels + "Updating…"; a failed month refetch → error, no numbers, picker usable', async () => {
    let release: (() => void) | null = null;
    const fn = mockFinanceByMonth({
      hold: (m) => (m === PREV ? new Promise<void>((r) => { release = r; }) : null),
      fail: (m) => m === 'all',
    });
    render(<FinanceDashboardPage />);
    expect(screen.getByTestId('finance-dashboard-loading')).toBeInTheDocument();
    expect(screen.getByTestId('finance-month-filter')).toBeInTheDocument();
    await screen.findByTestId('finance-dashboard');
    fireEvent.change(screen.getByTestId('finance-month-filter'), { target: { value: PREV } });
    expect(await screen.findByTestId('finance-dashboard-refetching')).toHaveTextContent('Updating…');
    expect(screen.getByTestId('finance-breakage-title')).toHaveTextContent(monthLabel(CUR)); // not relabelled early
    release!();
    await waitFor(() => expect(screen.getByTestId('finance-breakage-title')).toHaveTextContent(monthLabel(PREV)));
    expect(screen.queryByTestId('finance-dashboard-refetching')).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId('finance-month-filter'), { target: { value: 'all' } });
    expect(await screen.findByTestId('finance-dashboard-error')).toBeInTheDocument();
    expect(screen.queryByText('₹22,000.00')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('finance-month-filter'), { target: { value: CUR } });
    expect(await screen.findByTestId('finance-dashboard')).toBeInTheDocument();
    expect(finUrls(fn).filter((u) => u === `/api/admin/dashboard/finance?month=${CUR}`)).toHaveLength(2);
  });
});
