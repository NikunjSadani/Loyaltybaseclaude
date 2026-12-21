/// <reference types="vitest/globals" />
/**
 * Monthly billing progress card (Overview).
 *  - BP1: data state — title, subtitle (as-of), headline, pace line, buckets with Indian/compact ₹
 *  - (BP2/BP3 superseded by BP14 — no KPI hides the card — and BP13 — no sales for the month)
 *  - BP4: empty (no outlets with a target) → honest empty state + no-target line
 *  - BP5: first request carries the current IST month and NO program / outletType / managerId
 *  - BP6: bucket click → drill-down fetch with the right params + paging + exact ₹ formatting
 *  - BP7: behind-pace / no-target open their lists; Download Excel hits the export URL
 *  - BP8: fetch failure → error state, no numbers
 *  - BP9: Indian number formatting helpers
 *  - BP10 (N1): "N outlets aren't covered by the <KPI> target" → NOT_COVERED list
 *  - BP11 (N7/N8): target rows outside the live roster line; KYC-pending + "outlets with a target" copy
 *  - BP12 (F1): a selected program shows "· Program: X" in the subtitle
 *  - BP13 (F2): no sales for the month → "No sales uploaded for <Month> yet" instead of buckets / pace
 *  - BP14 (F3): no enabled KPI → the card is hidden
 *  - BP15 (F4): drill-down error → no range line, Retry, paging keeps the last total, Download stays on
 *  - BP16 (F5): behind-pace caption; past month → "missed target"; future month → empty state
 *  - BP17 (F7): phone columns (Program / Type / ASM hidden below sm), units + manager in the modal
 *  - BP18 (F8): colours — distinct light-grey Not started, green Achieved, blue ramp with ≥ 3:1 contrast
 *  - BP19 (F9): each bucket's aria-label carries the same ₹ figures the tile shows
 *  - BP20 (N3): totals % floors below 100 (never a misleading 100.0%)
 *  - BP36 (owner 2026-12-12): whole rupees on every tile — the met "Achieved" bucket never shows paise decimals
 *  - BP27–BP31: the card follows the PAGE month (no Month select of its own); All time → the current month +
 *    MonthlyCardNote; waits for the page month; a failed month refetch shows no stale numbers
 *  - BP32–BP35 (owner 2026-12-04): Outlet type / Manager live in the PAGE filter bar (BillingScopeFilters, props in,
 *    option lists out via onFilterOptions); no KPI → empty lists; last-known lists kept across a failed refetch
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import {
  BillingProgressCard, BillingScopeFilters, BUCKET_COLORS, EMPTY_BILLING_FILTER_OPTIONS, fmtBillingAmount, fmtBillingExact, fmtBillingPair,
  monthWords, pctOf, shiftMonth, type BillingFilterOptions, type BillingProgressData,
} from '../BillingProgressCard';
import { BILLING_COMPARISON_URL, type BillingComparisonData } from '../BillingComparison';
import { useDashboardProgram, dashboardProgramStorageKey } from '@/lib/dashboard-program';

const DASHBOARD_PROGRAM_STORAGE_KEY = dashboardProgramStorageKey('bajaj', 'u1');
import { formatISTDate, istMonthKey } from '@/lib/ist-date';
import { __resetPermissionsForTests } from '@/lib/use-permissions';
import { canDownloadTargetVsSales } from '@/lib/target-vs-sales';
import { monthLabel } from '@/lib/visibility-report';
// Outlet-type display labels: test double (empty map = no overrides ⇒ every existing case stays Deoleo-identical).
vi.mock('@/lib/platform/use-outlet-type-labels', async () =>
  (await import('@/lib/platform/__tests__/outlet-type-labels-test-double')).outletTypeLabelsModule);
import { resetOutletTypeOverrides, setOutletTypeOverrides } from '@/lib/platform/__tests__/outlet-type-labels-test-double';

/**
 * The Overview page owns the month (useDashboardMonth); the card takes it as a prop. `page-month` stands in for the
 * page's Month picker so the tests can change it.
 */
function Harness({
  initialMonth, monthReady = true, onOptions,
}: { initialMonth?: string; monthReady?: boolean; onOptions?: (o: BillingFilterOptions) => void } = {}) {
  const programState = useDashboardProgram();
  const [month, setMonth] = React.useState(initialMonth ?? CUR_MONTH);
  // The Outlet type / Manager selects live in the PAGE's filter bar (owner 2026-12-04) — mirrored here.
  const [outletType, setOutletType] = React.useState('');
  const [managerId, setManagerId] = React.useState('');
  const [opts, setOpts] = React.useState<BillingFilterOptions>(EMPTY_BILLING_FILTER_OPTIONS);
  const report = React.useCallback((o: BillingFilterOptions) => { setOpts(o); onOptions?.(o); }, [onOptions]);
  return (
    <>
      <input data-testid="page-month" value={month} onChange={(e) => setMonth(e.target.value)} />
      <div data-testid="page-filter-bar">
        <BillingScopeFilters
          options={opts}
          outletType={outletType}
          managerId={managerId}
          onOutletTypeChange={setOutletType}
          onManagerChange={setManagerId}
        />
      </div>
      <BillingProgressCard
        programState={programState}
        month={month}
        monthReady={monthReady}
        outletType={outletType}
        managerId={managerId}
        onFilterOptions={report}
      />
    </>
  );
}

const CUR_MONTH = istMonthKey(new Date());

function payload(over: Partial<BillingProgressData> = {}): BillingProgressData {
  return {
    month: CUR_MONTH,
    kpi: { code: 'SAMT', label: 'Sales', unit: 'INR' },
    asOf: '2026-11-16',
    monthStatus: 'CURRENT',
    daysElapsed: 16,
    daysInMonth: 30,
    pacePct: 53,
    paceAsOf: '2026-11-16',
    outletsInScope: 300,
    outletsKycNotApproved: 1290,
    kycScope: 'APPROVED',
    outletsWithoutTarget: 42,
    outletsNotCovered: 0,
    targetsOutsideRoster: 0,
    totals: { targetSum: 12_345_678, achievedSum: 5_432_100 },
    behindPace: { count: 180, targetSum: 8_000_000, achievedSum: 2_000_000 },
    buckets: [
      { key: 'NOT_STARTED', label: 'Not started', count: 120, pctOfOutlets: 40, targetSum: 1_234_567, achievedSum: 0 },
      { key: 'P0_20', label: 'Under 20%', count: 30, pctOfOutlets: 10, targetSum: 900_000, achievedSum: 90_000 },
      { key: 'P20_40', label: '20–39%', count: 30, pctOfOutlets: 10, targetSum: 900_000, achievedSum: 270_000 },
      { key: 'P40_60', label: '40–59%', count: 30, pctOfOutlets: 10, targetSum: 900_000, achievedSum: 450_000 },
      { key: 'P60_80', label: '60–79%', count: 30, pctOfOutlets: 10, targetSum: 900_000, achievedSum: 630_000 },
      { key: 'P80_100', label: '80–99%', count: 30, pctOfOutlets: 10, targetSum: 900_000, achievedSum: 810_000 },
      { key: 'ACHIEVED', label: 'Achieved (100%+)', count: 30, pctOfOutlets: 10, targetSum: 900_000, achievedSum: 950_000 },
    ],
    availablePrograms: ['Gold', 'Silver'],
    availableOutletTypes: ['RETAIL', 'WHOLESALE'],
    availableManagers: [
      { id: 'm1', name: 'Asha ASM', levelCode: 'ASM', levelName: 'Area Sales Manager' },
      { id: 'm2', name: 'Sunil SO', levelCode: 'SO', levelName: 'Sales Officer' },
    ],
    ...over,
  };
}

function rowsPage(page: number, total = 60) {
  return {
    kycNotApprovedInList: 7,
    rows: Array.from({ length: 2 }, (_, i) => ({
      outletCode: `OUT-${page}-${i}`,
      outletName: `Shop ${page}-${i}`,
      program: 'Gold',
      outletType: 'RETAIL',
      soName: 'Sunil SO',
      asmName: null,
      target: 1_234_567.4,
      achieved: 0,
      pct: 0,
    })),
    total,
    page,
    pageSize: 25,
  };
}

/** The comparison endpoint's body for a tenant WITHOUT day-level sales (the default — the card's own tests). */
function noDayData(): BillingComparisonData {
  return {
    month: CUR_MONTH, kpi: null, reason: 'NO_DAY_LEVEL_DATA', monthDataReason: null,
    message: 'This program has no day-by-day sales data, so month-to-date comparisons are not available.',
    compareDay: null, current: { mtd: null, outlets: 0 },
    lastMonth: { available: false, availableFrom: null, reason: null, message: null, month: shiftMonth(CUR_MONTH, -1), compareDay: null, mtd: null, deltaPct: null },
    threeMonthAvg: { available: false, availableFrom: null, reason: null, message: null, months: [], compareDays: [], avgMtd: null, deltaPct: null },
    slowerThanUsual: { count: 0, thresholdPct: 80 },
  };
}
/** A day-data tenant's comparison body. */
function withDayData(): BillingComparisonData {
  return {
    ...noDayData(),
    kpi: { code: 'SAMT', label: 'Sales', unit: 'INR' }, reason: null, message: null, compareDay: 16,
    current: { mtd: 5_432_100, outlets: 300 },
    lastMonth: { available: true, availableFrom: null, reason: null, message: null, month: shiftMonth(CUR_MONTH, -1), compareDay: 16, mtd: 4_830_000, deltaPct: 12.5 },
    slowerThanUsual: { count: 0, thresholdPct: 80 },
  };
}

/** Routes fetches by URL; `summary` decides the billing-progress body, `comparison` the comparison body. */
function mockFetch(
  summary: () => unknown,
  opts: { failSummary?: boolean; failOutlets?: () => boolean; comparison?: () => unknown } = {},
) {
  const fn = vi.fn(async (url: string) => {
    const u = String(url);
    if (u.startsWith('/api/auth/me')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 'u1', clientId: 'bajaj' } }) };
    }
    if (u.startsWith(BILLING_COMPARISON_URL)) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: (opts.comparison ?? noDayData)() }) };
    }
    if (u.startsWith('/api/admin/reports/target-vs-sales?')) {
      return { ok: true, status: 202, json: async () => ({ success: true, data: { exportRequestId: 'tvs1', message: 'Queued for you.' } }) };
    }
    if (u.startsWith('/api/admin/dashboard/billing-progress/outlets/export')) {
      return { ok: true, status: 202, json: async () => ({ success: true, data: { exportRequestId: 'x1', message: 'Queued for you.' } }) };
    }
    if (u.startsWith('/api/admin/dashboard/billing-progress/outlets')) {
      if (opts.failOutlets?.()) return { ok: false, status: 500, json: async () => ({ message: 'List exploded' }) };
      const page = Number(new URL(u, 'http://x').searchParams.get('page') ?? '1');
      return { ok: true, status: 200, json: async () => ({ success: true, data: rowsPage(page) }) };
    }
    if (u.startsWith('/api/admin/dashboard/billing-progress')) {
      if (opts.failSummary) return { ok: false, status: 500, json: async () => ({ message: 'Server exploded' }) };
      return { ok: true, status: 200, json: async () => ({ success: true, data: summary() }) };
    }
    throw new Error(`unexpected ${u}`);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

const calls = (fn: ReturnType<typeof vi.fn>, prefix: string) =>
  fn.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith(prefix));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetOutletTypeOverrides();
  try { window.sessionStorage.clear(); } catch { /* ignore */ }
  window.history.replaceState(null, '', '/');
});

describe('BillingProgressCard', () => {
  it('BP1: renders title, as-of subtitle, headline, pace and buckets', async () => {
    mockFetch(() => payload());
    render(<Harness />);
    expect(await screen.findByText(`Monthly billing progress — ${monthWords(CUR_MONTH)}`)).toBeInTheDocument();
    expect(await screen.findByTestId('billing-progress-subtitle')).toHaveTextContent(
      "Against each outlet's Sales target · Data as of 16 Nov 2026",
    );
    expect(await screen.findByTestId('billing-outlets-in-scope')).toHaveTextContent('300');
    expect(await screen.findByTestId('billing-totals')).toHaveTextContent('₹54,32,100 of ₹1,23,45,678 (44%)');
    expect(await screen.findByTestId('billing-pace')).toHaveTextContent(
      'Day 16 of 30 (53% of month) · 180 outlets behind pace',
    );
    expect(await screen.findByTestId('billing-pace-caption')).toHaveTextContent(
      'Behind pace = billed less than 53% of target by 16 Nov 2026',
    );
    const ns = await screen.findByTestId('billing-bucket-NOT_STARTED');
    expect(ns).toHaveTextContent('Not started');
    expect(ns).toHaveTextContent('120 outlets');
    expect(ns).toHaveTextContent('40% of outlets');
    expect(ns).toHaveTextContent('Target ₹12,34,567 · Billed ₹0');
    // A met bucket (ACHIEVED: ₹9,50,000 billed vs ₹9,00,000 target) — whole rupees like every tile (BP36).
    expect(await screen.findByTestId('billing-bucket-ACHIEVED')).toHaveTextContent('Target ₹9,00,000 · Billed ₹9,50,000');
    expect(ns).toHaveAttribute('aria-label', expect.stringContaining('Not started: 120 outlets'));
    // Owner 2026-12-09: approved-KYC outlets only; the excluded count is shown (never silent).
    expect(await screen.findByTestId('billing-kyc-note')).toHaveTextContent(
      'Approved-KYC outlets only · 1,290 outlets with KYC not yet approved are not counted',
    );
    expect(screen.getByTestId('billing-progress-card')).not.toHaveTextContent('KYC is still pending');
    expect(await screen.findByTestId('billing-totals-label')).toHaveTextContent('Billed vs target (outlets with a target)');
    expect(await screen.findByTestId('billing-no-target')).toHaveTextContent(
      '42 active approved outlets have no Sales target this month',
    );
    // No program dropdown on the card (it follows the page-level filter); managers grouped by level.
    expect(screen.queryByTestId('billing-program-filter')).not.toBeInTheDocument();
    const mgr = await screen.findByTestId('billing-manager');
    expect(mgr.querySelector('optgroup[label="Area Sales Manager"]')).not.toBeNull();
  });

  it('BP14 (F3): no enabled KPI at all → the whole card is hidden', async () => {
    const fn = mockFetch(() => payload({ kpi: null, outletsInScope: 0, outletsWithoutTarget: 0 }));
    render(<Harness />);
    await waitFor(() => expect(calls(fn, '/api/admin/dashboard/billing-progress?').length).toBe(1));
    await waitFor(() => expect(screen.queryByTestId('billing-progress-card')).not.toBeInTheDocument());
    expect(screen.queryByTestId('billing-totals')).not.toBeInTheDocument();
  });

  it('BP13 (F2): asOf null → "No sales uploaded for <Month> yet" replaces buckets + pace; target + side lines stay', async () => {
    mockFetch(() => payload({
      asOf: null, daysElapsed: null, pacePct: null, paceAsOf: null,
      outletsNotCovered: 3,
      totals: { targetSum: 12_345_678, achievedSum: 0 },
      behindPace: { count: 0, targetSum: 0, achievedSum: 0 },
    }));
    render(<Harness />);
    expect(await screen.findByTestId('billing-no-sales')).toHaveTextContent(`No sales uploaded for ${monthWords(CUR_MONTH)} yet`);
    expect(await screen.findByTestId('billing-target-total')).toHaveTextContent('₹1,23,45,678');
    expect(screen.queryByTestId('billing-bucket-NOT_STARTED')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-pace')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-behind-pace')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-totals')).not.toBeInTheDocument(); // no fake "₹0 billed"
    expect(await screen.findByTestId('billing-no-target')).toHaveTextContent('42 active approved outlets have no Sales target');
    expect(await screen.findByTestId('billing-not-covered')).toHaveTextContent("3 outlets aren't covered by the Sales target");
    expect(screen.getByTestId('billing-progress-subtitle')).not.toHaveTextContent('Data as of');
  });

  it('BP4: no outlet with a target → honest empty state + no-target line', async () => {
    mockFetch(() => payload({
      outletsInScope: 0,
      outletsWithoutTarget: 5,
      totals: { targetSum: 0, achievedSum: 0 },
      behindPace: { count: 0, targetSum: 0, achievedSum: 0 },
      buckets: payload().buckets.map((b) => ({ ...b, count: 0, pctOfOutlets: 0, targetSum: 0, achievedSum: 0 })),
    }));
    render(<Harness />);
    // Audit 2026-12-09: the empty state says it is about APPROVED outlets.
    expect(await screen.findByTestId('billing-progress-empty')).toHaveTextContent(
      `No outlets with approved KYC have a Sales target for ${monthWords(CUR_MONTH)} with these filters.`,
    );
    expect(await screen.findByTestId('billing-no-target')).toHaveTextContent('5 active approved outlets have no Sales target this month');
    expect(screen.getByTestId('billing-kyc-note')).toHaveTextContent('1,290 outlets with KYC not yet approved are not counted');
    expect(screen.queryByTestId('billing-totals')).not.toBeInTheDocument();
  });

  it('BP4b: an older API without kycScope → no approved-only claim anywhere on the card', async () => {
    const { kycScope: _k, outletsKycNotApproved: _n, ...older } = payload();
    mockFetch(() => ({ ...older, outletsInScope: 0, outletsWithoutTarget: 0 }));
    render(<Harness />);
    expect(await screen.findByTestId('billing-progress-empty')).toHaveTextContent(
      `No outlets have a Sales target for ${monthWords(CUR_MONTH)} with these filters.`,
    );
    expect(screen.getByTestId('billing-no-target')).toHaveTextContent('Every active outlet has a Sales target this month');
    expect(screen.queryByTestId('billing-kyc-note')).not.toBeInTheDocument();
  });

  it('BP5: first request = current IST month, no other filters; changing filters refetches', async () => {
    const fn = mockFetch(() => payload());
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    const first = calls(fn, '/api/admin/dashboard/billing-progress?')[0];
    expect(first).toBe(`/api/admin/dashboard/billing-progress?month=${CUR_MONTH}`);

    const prev = shiftMonth(CUR_MONTH, -1);
    fireEvent.change(await screen.findByTestId('page-month'), { target: { value: prev } });
    await waitFor(() =>
      expect(calls(fn, '/api/admin/dashboard/billing-progress?').some((u) => u.includes(`month=${prev}`))).toBe(true),
    );
    fireEvent.change(await screen.findByTestId('billing-manager'), { target: { value: 'm1' } });
    await waitFor(() =>
      expect(calls(fn, '/api/admin/dashboard/billing-progress?').some((u) => u.includes('managerId=m1'))).toBe(true),
    );
  });

  it('BP5b: follows the page-level program (stored selection) — no dropdown of its own', async () => {
    window.sessionStorage.setItem(DASHBOARD_PROGRAM_STORAGE_KEY, 'Gold');
    const fn = mockFetch(() => payload());
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    await waitFor(() =>
      expect(calls(fn, '/api/admin/dashboard/billing-progress?')).toContain(
        `/api/admin/dashboard/billing-progress?month=${CUR_MONTH}&program=Gold`,
      ),
    );
    fireEvent.click(await screen.findByTestId('billing-bucket-NOT_STARTED'));
    await waitFor(() =>
      expect(calls(fn, '/api/admin/dashboard/billing-progress/outlets?').some((u) => u.includes('program=Gold'))).toBe(true),
    );
  });

  it('BP6: bucket click → drill-down with the right params, paging and exact ₹', async () => {
    const fn = mockFetch(() => payload());
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('billing-bucket-NOT_STARTED'));
    expect(await screen.findByTestId('billing-drilldown')).toBeInTheDocument();
    expect(await screen.findByText(`Not started — ${monthWords(CUR_MONTH)}`)).toBeInTheDocument();
    expect(await screen.findByText('Shop 1-0')).toBeInTheDocument();
    expect((await screen.findAllByText('₹12,34,567')).length).toBeGreaterThan(0);
    expect(await screen.findByTestId('billing-drilldown-count')).toHaveTextContent('Showing 1–25 of 60 outlets');
    // Bucket-accurate (audit 2026-12-09): how many not-approved outlets would have been in THIS list.
    expect(screen.getByTestId('billing-drilldown-kyc-note')).toHaveTextContent(
      'Approved-KYC outlets only · 7 outlets with KYC not yet approved would have been in this list and are not shown',
    );

    const first = calls(fn, '/api/admin/dashboard/billing-progress/outlets?')[0];
    const sp = new URL(first, 'http://x').searchParams;
    expect(sp.get('month')).toBe(CUR_MONTH);
    expect(sp.get('bucket')).toBe('NOT_STARTED');
    expect(sp.get('page')).toBe('1');
    expect(sp.get('pageSize')).toBe('25');
    expect(sp.has('program')).toBe(false);

    fireEvent.click(await screen.findByTestId('billing-drilldown-next'));
    expect(await screen.findByText('Shop 2-0')).toBeInTheDocument();
    expect(calls(fn, '/api/admin/dashboard/billing-progress/outlets?').some((u) => u.includes('page=2'))).toBe(true);
    expect(await screen.findByTestId('billing-drilldown-count')).toHaveTextContent('Showing 26–50 of 60 outlets');
  });

  it('BP7: behind-pace opens its list; Download Excel calls the export endpoint', async () => {
    const fn = mockFetch(() => payload());
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('billing-behind-pace'));
    expect(await screen.findByText(`Behind pace — ${monthWords(CUR_MONTH)}`)).toBeInTheDocument();
    await waitFor(() =>
      expect(calls(fn, '/api/admin/dashboard/billing-progress/outlets?').some((u) => u.includes('bucket=BEHIND_PACE'))).toBe(true),
    );
    await screen.findByText('Shop 1-0');
    fireEvent.click(await screen.findByTestId('billing-download-excel'));
    await waitFor(() => expect(calls(fn, '/api/admin/dashboard/billing-progress/outlets/export').length).toBe(1));
    const exp = new URL(calls(fn, '/api/admin/dashboard/billing-progress/outlets/export')[0], 'http://x').searchParams;
    expect(exp.get('bucket')).toBe('BEHIND_PACE');
    expect(exp.get('month')).toBe(CUR_MONTH);
    expect(await screen.findByTestId('download-queued')).toHaveTextContent('Queued for you.');
  });

  it('BP7b: no-target line opens the NO_TARGET list', async () => {
    const fn = mockFetch(() => payload());
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('billing-no-target'));
    expect(await screen.findByText(`No Sales target — ${monthWords(CUR_MONTH)}`)).toBeInTheDocument();
    await waitFor(() =>
      expect(calls(fn, '/api/admin/dashboard/billing-progress/outlets?').some((u) => u.includes('bucket=NO_TARGET'))).toBe(true),
    );
  });

  it('BP10 (N1): not-covered line opens the NOT_COVERED list', async () => {
    const fn = mockFetch(() => payload({ outletsNotCovered: 7 }));
    render(<Harness />);
    const line = await screen.findByTestId('billing-not-covered');
    expect(line).toHaveTextContent("7 outlets aren't covered by the Sales target");
    fireEvent.click(line);
    await waitFor(() =>
      expect(calls(fn, '/api/admin/dashboard/billing-progress/outlets?').some((u) => u.includes('bucket=NOT_COVERED'))).toBe(true),
    );
  });

  it('BP10b: no not-covered line when every outlet is covered', async () => {
    mockFetch(() => payload());
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    expect(screen.queryByTestId('billing-not-covered')).not.toBeInTheDocument();
  });

  it('BP11 (N7): target rows outside the live roster → an honest line (tenant-wide under filters)', async () => {
    mockFetch(() => payload({ targetsOutsideRoster: 4 }));
    render(<Harness />);
    expect(await screen.findByTestId('billing-outside-roster')).toHaveTextContent(
      '4 target rows for this month belong to outlets that aren\'t in the live roster (deleted, parked or not interested) and aren\'t counted here.',
    );
    fireEvent.change(await screen.findByTestId('billing-outlet-type'), { target: { value: 'RETAIL' } });
    await waitFor(() => expect(screen.getByTestId('billing-outside-roster')).toHaveTextContent('(tenant-wide)'));
  });

  it('BP12 (F1): a selected program shows "· Program: X" in the subtitle', async () => {
    window.sessionStorage.setItem(DASHBOARD_PROGRAM_STORAGE_KEY, 'Gold');
    mockFetch(() => payload());
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('billing-progress-subtitle')).toHaveTextContent('· Program: Gold'));
    expect(screen.getByTestId('billing-progress-subtitle')).toHaveTextContent(
      "Against each outlet's Sales target · Program: Gold · Data as of 16 Nov 2026",
    );
  });

  it('BP15 (F4): drill-down error → no range line, Retry, last total kept for paging, Download stays enabled', async () => {
    let fail = false;
    const fn = mockFetch(() => payload(), { failOutlets: () => fail });
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('billing-bucket-NOT_STARTED'));
    expect(await screen.findByTestId('billing-drilldown-count')).toHaveTextContent('Showing 1–25 of 60 outlets');
    fail = true;
    fireEvent.click(await screen.findByTestId('billing-drilldown-next'));
    expect(await screen.findByTestId('billing-drilldown-error')).toHaveTextContent('List exploded');
    expect(screen.queryByTestId('billing-drilldown-count')).not.toBeInTheDocument();
    // Paging still knows there are 3 pages; Download is not tied to the (failed) list.
    expect(await screen.findByText('Page 2 of 3')).toBeInTheDocument();
    expect(screen.getByTestId('billing-download-excel')).not.toBeDisabled();
    fail = false;
    fireEvent.click(await screen.findByTestId('billing-drilldown-retry'));
    expect(await screen.findByText('Shop 2-0')).toBeInTheDocument();
    expect(await screen.findByTestId('billing-drilldown-count')).toHaveTextContent('Showing 26–50 of 60 outlets');
    expect(calls(fn, '/api/admin/dashboard/billing-progress/outlets?').filter((u) => u.includes('page=2')).length).toBe(2);
  });

  it('BP15b (F4): the range line follows the page the server returned, not the one requested', async () => {
    const fn = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/auth/me')) return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 'u1', clientId: 'bajaj' } }) };
      if (u.startsWith('/api/admin/dashboard/billing-progress/outlets')) {
        // The server clamps / returns page 1 whatever was asked.
        return { ok: true, status: 200, json: async () => ({ success: true, data: { ...rowsPage(1), page: 1 } }) };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, data: payload() }) };
    });
    vi.stubGlobal('fetch', fn);
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('billing-bucket-NOT_STARTED'));
    await screen.findByText('Shop 1-0');
    fireEvent.click(await screen.findByTestId('billing-drilldown-next'));
    await waitFor(() => expect(calls(fn, '/api/admin/dashboard/billing-progress/outlets?').some((u) => u.includes('page=2'))).toBe(true));
    await waitFor(() => expect(screen.getByTestId('billing-drilldown-count')).toHaveTextContent('Showing 1–25 of 60 outlets'));
  });

  it('BP16 (F5): past month → "missed target" wording and list title', async () => {
    const past = shiftMonth(CUR_MONTH, -1);
    const fn = mockFetch(() => payload({ month: past, monthStatus: 'PAST', daysElapsed: 30, pacePct: 100, paceAsOf: `${past}-30` }));
    render(<Harness />);
    expect(await screen.findByTestId('billing-pace')).toHaveTextContent('Full month · 180 outlets missed target');
    expect(screen.queryByTestId('billing-pace-caption')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('billing-behind-pace'));
    expect(await screen.findByText(`Missed target — ${monthWords(past)}`)).toBeInTheDocument();
    await waitFor(() =>
      expect(calls(fn, '/api/admin/dashboard/billing-progress/outlets?').some((u) => u.includes('bucket=BEHIND_PACE'))).toBe(true),
    );
  });

  it('D4: past month whose data stops early → "Data up to <date>" + behind pace, not "Full month · missed target"', async () => {
    const past = shiftMonth(CUR_MONTH, -1);
    const fn = mockFetch(() => payload({
      month: past, monthStatus: 'PAST', fullMonth: false, asOf: `${past}-10`,
      daysElapsed: 10, pacePct: 33, paceAsOf: `${past}-10`,
    }));
    render(<Harness />);
    const pace = await screen.findByTestId('billing-pace');
    expect(pace).toHaveTextContent(`Data up to ${formatISTDate(`${past}-10`)} (33% of month) · 180 outlets behind pace`);
    expect(pace).not.toHaveTextContent('Full month');
    expect(await screen.findByTestId('billing-pace-caption')).toHaveTextContent(
      `Behind pace = billed less than 33% of target by ${formatISTDate(`${past}-10`)}`,
    );
    fireEvent.click(await screen.findByTestId('billing-behind-pace'));
    expect(await screen.findByText(`Behind pace — ${monthWords(past)}`)).toBeInTheDocument();
    await waitFor(() => expect(calls(fn, '/api/admin/dashboard/billing-progress/outlets?').length).toBe(1));
  });

  it('D6: a no-KPI tenant never flashes "Couldn\'t load" while refetching (card stays hidden)', async () => {
    let fail = false;
    const fn = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/auth/me')) return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 'u1', clientId: 'bajaj' } }) };
      if (fail) return { ok: false, status: 500, json: async () => ({ message: 'boom' }) };
      return { ok: true, status: 200, json: async () => ({ success: true, data: payload({ kpi: null }) }) };
    });
    vi.stubGlobal('fetch', fn);
    function Two() {
      const ps = useDashboardProgram();
      return (
        <>
          <button type="button" data-testid="go" onClick={() => ps.setProgram('Gold')}>go</button>
          <BillingProgressCard programState={ps} month={CUR_MONTH} />
        </>
      );
    }
    render(<Two />);
    await waitFor(() => expect(calls(fn, '/api/admin/dashboard/billing-progress?').length).toBe(1));
    await waitFor(() => expect(screen.queryByTestId('billing-progress-card')).not.toBeInTheDocument());
    fail = true;
    fireEvent.click(screen.getByTestId('go'));
    await waitFor(() => expect(calls(fn, '/api/admin/dashboard/billing-progress?').length).toBe(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('billing-progress-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-progress-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-progress-loading')).not.toBeInTheDocument();
  });

  it('D7: NOT_COVERED rows show the REAL stored values with a "not counted" note', async () => {
    const fn = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/auth/me')) return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 'u1', clientId: 'bajaj' } }) };
      if (u.startsWith('/api/admin/dashboard/billing-progress/outlets')) {
        return {
          ok: true, status: 200,
          json: async () => ({ success: true, data: { rows: [{
            outletCode: 'S1', outletName: 'Silver Shop', program: 'Silver', outletType: 'RETAIL', soName: null, asmName: null,
            target: 300_000, achieved: 120_000, pct: null, note: 'Not counted — outside this target’s scope',
          }], total: 1, page: 1, pageSize: 25 } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, data: payload({ outletsNotCovered: 1 }) }) };
    });
    vi.stubGlobal('fetch', fn);
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('billing-not-covered'));
    expect(await screen.findByText('Silver Shop')).toBeInTheDocument();
    expect(await screen.findByText('₹3,00,000')).toBeInTheDocument();
    expect(await screen.findByText('₹1,20,000')).toBeInTheDocument();
    expect(await screen.findByTestId('billing-row-note-S1')).toHaveTextContent('Not counted — outside this target’s scope');
  });

  it('D9: a disabled zero-count bucket does not invite "Show outlets"', async () => {
    mockFetch(() => payload({
      buckets: payload().buckets.map((b) => (b.key === 'P60_80' ? { ...b, count: 0, pctOfOutlets: 0, targetSum: 0, achievedSum: 0 } : b)),
    }));
    render(<Harness />);
    const zero = await screen.findByTestId('billing-bucket-P60_80');
    expect(zero).toBeDisabled();
    expect(zero.getAttribute('aria-label')).not.toMatch(/Show outlets/);
    expect(await screen.findByTestId('billing-bucket-P0_20')).toHaveAttribute('aria-label', expect.stringMatching(/Show outlets$/));
  });

  it('BP16b (F5): future month → empty state, no pace and no buckets', async () => {
    const next = shiftMonth(CUR_MONTH, 1);
    mockFetch(() => payload({ month: next, monthStatus: 'FUTURE', asOf: null, daysElapsed: null, pacePct: null, paceAsOf: null }));
    render(<Harness />);
    expect(await screen.findByTestId('billing-future-month')).toHaveTextContent(`${monthWords(next)} hasn't started yet`);
    expect(screen.queryByTestId('billing-pace')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-bucket-NOT_STARTED')).not.toBeInTheDocument();
  });

  it('BP17 (F7): phone layout — key columns first, Program / Type / ASM hidden below sm; units + manager shown', async () => {
    mockFetch(() => payload());
    render(<Harness />);
    fireEvent.change(await screen.findByTestId('billing-manager'), { target: { value: 'm1' } });
    await screen.findByTestId('billing-totals');
    fireEvent.click(await screen.findByTestId('billing-bucket-NOT_STARTED'));
    await screen.findByText('Shop 1-0');
    const heads = (await screen.findAllByRole('columnheader')).map((h) => h.textContent?.trim());
    expect(heads.slice(0, 4)).toEqual(['Outlet', '%', 'Billed (₹)', 'Target (₹)']);
    for (const name of ['Program', 'Type', 'ASM']) {
      const th = screen.getByRole('columnheader', { name });
      expect(th.className).toContain('hidden');
      expect(th.className).toContain('sm:table-cell');
    }
    expect(screen.getByRole('columnheader', { name: 'SO' }).className).not.toContain('hidden');
    expect(await screen.findByText(/Manager: Asha ASM/)).toBeInTheDocument();
  });

  it('BP18 (F8): colours — light-grey Not started (with border/pattern), green Achieved, readable blue ramp', () => {
    const lum = (hex: string) => {
      const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const contrastVsWhite = (hex: string) => 1.05 / (lum(hex) + 0.05);
    const ns = BUCKET_COLORS.NOT_STARTED;
    expect(lum(ns)).toBeGreaterThan(0.6); // light grey
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(ns.slice(i, i + 2), 16));
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(16); // grey, not a hue
    const ach = BUCKET_COLORS.ACHIEVED;
    const [ar, ag, ab] = [1, 3, 5].map((i) => parseInt(ach.slice(i, i + 2), 16));
    expect(ag).toBeGreaterThan(ar);
    expect(ag).toBeGreaterThan(ab); // green
    const ramp = (['P0_20', 'P20_40', 'P40_60', 'P60_80', 'P80_100'] as const).map((k) => BUCKET_COLORS[k]);
    for (const c of ramp) {
      expect(contrastVsWhite(c)).toBeGreaterThanOrEqual(3); // WCAG non-text contrast, incl. the old faint 1–20% swatch
      const [cr, , cb] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
      expect(cb).toBeGreaterThan(cr); // blue
    }
    for (let i = 1; i < ramp.length; i++) expect(lum(ramp[i])).toBeLessThan(lum(ramp[i - 1])); // ordered ramp
    // D9: neighbours are visibly different (≥ 1.25:1 between adjacent steps — incl. 60–79% vs 80–99%).
    const ratio = (a: string, b: string) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    for (let i = 1; i < ramp.length; i++) expect(ratio(ramp[i], ramp[i - 1])).toBeGreaterThanOrEqual(1.25);
  });

  it('BP18b (F8): the Not started swatch carries a border so the light grey reads on white', async () => {
    mockFetch(() => payload());
    render(<Harness />);
    const sw = await screen.findByTestId('billing-swatch-NOT_STARTED');
    expect(sw.getAttribute('style') ?? '').toMatch(/border/);
  });

  it('BP19 (F9): each bucket aria-label carries the rupee figures the tile shows', async () => {
    mockFetch(() => payload());
    render(<Harness />);
    const ns = await screen.findByTestId('billing-bucket-NOT_STARTED');
    expect(ns).toHaveAttribute('aria-label', expect.stringContaining('target ₹12,34,567'));
    expect(ns).toHaveAttribute('aria-label', expect.stringContaining('billed ₹0'));
    expect(await screen.findByTestId('billing-bucket-ACHIEVED')).toHaveAttribute(
      'aria-label', expect.stringContaining('target ₹9,00,000, billed ₹9,50,000'),
    );
  });

  it('BP20 (N3): totals % floors below 100 — never shows 100.0% for an unmet total', () => {
    // Round-5 sweep: the shared floored, snapped WHOLE % (same as every sales / partner screen).
    expect(pctOf(99_960, 100_000)).toBe('99%');
    expect(pctOf(100_000, 100_000)).toBe('100%');
    expect(pctOf(250, 100)).toBe('250%');
    expect(pctOf(2.07 + 3.12, 5.19)).toBe('100%');
    expect(pctOf(5, 0)).toBe('—');
  });

  it('BP36 (owner 2026-12-12): fractional-rupee sums show WHOLE rupees on every tile — incl. the met "Achieved" bucket and a met headline', async () => {
    const base = payload();
    mockFetch(() => payload({
      totals: { targetSum: 233_569_506.4, achievedSum: 69_245_181.7 },
      buckets: base.buckets.map((b) => {
        if (b.key === 'ACHIEVED') return { ...b, targetSum: 14_177_610.05, achievedSum: 15_000_000.67 };
        if (b.key === 'P80_100') return { ...b, targetSum: 900_000.25, achievedSum: 810_000.75 };
        return b;
      }),
    }));
    render(<Harness />);
    const ach = await screen.findByTestId('billing-bucket-ACHIEVED');
    expect(ach).toHaveTextContent('Target ₹1,41,77,610 · Billed ₹1,50,00,000');
    expect(ach.textContent).not.toMatch(/\.\d{2}/);
    // Staging 2026-12-14: the met tile's screen-reader label + tooltips said ₹1,41,77,611 (target rounded UP) beside
    // the displayed ₹1,41,77,610 — they now carry the SAME figures as the tile.
    expect(ach).toHaveAttribute('aria-label', expect.stringContaining('target ₹1,41,77,610, billed ₹1,50,00,000'));
    expect(ach.getAttribute('aria-label')).not.toContain('1,41,77,611');
    expect(within(ach).getByText('₹1,41,77,610')).toHaveAttribute('title', '₹1,41,77,610');
    expect(within(ach).getByText('₹1,50,00,000')).toHaveAttribute('title', '₹1,50,00,000');
    // Short bucket: label = displayed (target ↑, billed ↓).
    expect(screen.getByTestId('billing-bucket-P80_100')).toHaveAttribute(
      'aria-label', expect.stringContaining('target ₹9,00,001, billed ₹8,10,000'),
    );
    // A short bucket keeps the shared rule: billed ↓, target ↑ — still whole rupees.
    expect(screen.getByTestId('billing-bucket-P80_100')).toHaveTextContent('Target ₹9,00,001 · Billed ₹8,10,000');
    // The headline is the same style (short: billed ↓ / target ↑).
    expect(screen.getByTestId('billing-totals')).toHaveTextContent('₹6,92,45,181 of ₹23,35,69,507');
    expect(screen.getByTestId('billing-progress-card').textContent).not.toMatch(/₹[\d,]+\.\d/);
  });

  it('BP36b: fmtBillingPair — a met pair rounds BOTH down (never reads as short, never paise); short keeps ↓ / ↑', () => {
    expect(fmtBillingPair(15_000_000.67, 14_177_610.05, 'INR')).toEqual({ achieved: '₹1,50,00,000', target: '₹1,41,77,610' });
    // Exactly met with paise → equal whole figures.
    expect(fmtBillingPair(66782.04, 66782.04, 'INR')).toEqual({ achieved: '₹66,782', target: '₹66,782' });
    expect(fmtBillingPair(65999.1, 66782.04, 'INR')).toEqual({ achieved: '₹65,999', target: '₹66,783' });
    // Volume units keep their 1-dp precision + suffix; no target / no sales keep their words.
    expect(fmtBillingPair(12.57, 12.51, 'cases')).toEqual({ achieved: '12.5 cases', target: '12.5 cases' });
    expect(fmtBillingPair(5, 0, 'INR')).toEqual({ achieved: '₹5', target: '—' });
    expect(fmtBillingPair(null, 100, 'INR')).toEqual({ achieved: 'No sales yet', target: '₹100' });
  });

  it('BP8: fetch failure → error, no numbers', async () => {
    mockFetch(() => payload(), { failSummary: true });
    render(<Harness />);
    expect(await screen.findByTestId('billing-progress-error')).toHaveTextContent('Server exploded');
    expect(screen.queryByTestId('billing-totals')).not.toBeInTheDocument();
  });

  it('BP21 (C7/C8): day-data tenant → the comparison renders INSIDE the card, directly under the headline totals', async () => {
    const fn = mockFetch(() => payload(), { comparison: withDayData });
    render(<Harness />);
    const lm = await screen.findByTestId('billing-vs-last-month');
    expect(lm).toHaveTextContent('▲ +12.5%');
    const card = screen.getByTestId('billing-progress-card');
    const cmp = screen.getByTestId('billing-comparison');
    expect(card).toContainElement(cmp);
    // Order: totals → comparison → pace → bucket list.
    const totals = screen.getByTestId('billing-totals');
    const follows = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(totals, cmp)).toBe(true);
    expect(follows(cmp, screen.getByTestId('billing-pace'))).toBe(true);
    expect(follows(cmp, screen.getByTestId('billing-bucket-NOT_STARTED'))).toBe(true);
    const req = new URL(calls(fn, BILLING_COMPARISON_URL)[0], 'http://x');
    expect(req.searchParams.get('month')).toBe(CUR_MONTH);
  });

  it('BP22 (C7): NO_DAY_LEVEL_DATA tenant → no comparison at all (no line, no loading, no alert)', async () => {
    const fn = mockFetch(() => payload());
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    await waitFor(() => expect(calls(fn, BILLING_COMPARISON_URL).length).toBe(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('billing-comparison')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-comparison-loading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-comparison-error')).not.toBeInTheDocument();
  });

  it('BP23 (C7): a normal card render has no error alert anywhere (the comparison endpoint is mocked on its own)', async () => {
    mockFetch(() => payload());
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
  });

  it('BP9: formatting helpers (Indian grouping, compact L/Cr, non-INR ≤ 2 dp)', () => {
    expect(fmtBillingExact(1_234_567.4, 'INR')).toBe('₹12,34,567');
    // Round-5 sweep: full figures on this card; achievements ↓ / targets ↑ at the unit's precision (volume 1 dp).
    expect(fmtBillingAmount(12_345_678, 'INR')).toBe('₹1,23,45,678');
    expect(fmtBillingAmount(580_000, 'INR')).toBe('₹5,80,000');
    expect(fmtBillingAmount(1234.567, 'cases')).toBe('1,234.5 cases');
    expect(fmtBillingAmount(1234.51, 'cases', 'target')).toBe('1,234.6 cases');
    expect(fmtBillingExact(1234.567, 'cases')).toBe('1,234.5');
    // The helper keeps the shared met-pair rule when given the paired figure (exact); the CARD's pairs use
    // fmtBillingPair instead (whole rupees, BP36b).
    expect(fmtBillingAmount(66782.04, 'INR', 'achieved', 66782.04)).toBe('₹66,782.04');
    expect(fmtBillingAmount(66782.04, 'INR', 'target', 66782.04)).toBe('₹66,782.04');
    expect(fmtBillingAmount(66782.04, 'INR', 'target', 65999.1)).toBe('₹66,783');
    expect(monthWords('2026-01')).toBe('January 2026');
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
  });
});

/* ─── BP21–BP24: "Download Target vs Sales (Excel)" (2026-11-23) ───────────────────────────── */

function signInAs(role: string) {
  window.localStorage.setItem('user', JSON.stringify({ id: 'u1', clientId: 'bajaj', role, name: 'Tester' }));
}

describe('BillingProgressCard — Target vs Sales download', () => {
  afterEach(() => {
    window.localStorage.removeItem('user');
    __resetPermissionsForTests();
  });

  it('BP21: an admin sees the button; it downloads the CURRENT month + filters and says which', async () => {
    signInAs('CLIENT_ADMIN');
    window.sessionStorage.setItem(DASHBOARD_PROGRAM_STORAGE_KEY, 'Gold');
    const fn = mockFetch(() => payload());
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    const prev = shiftMonth(CUR_MONTH, -1);
    fireEvent.change(await screen.findByTestId('page-month'), { target: { value: prev } });
    fireEvent.change(await screen.findByTestId('billing-outlet-type'), { target: { value: 'RETAIL' } });
    fireEvent.change(await screen.findByTestId('billing-manager'), { target: { value: 'm1' } });

    const btn = await screen.findByTestId('billing-tvs-download');
    expect(btn).toHaveTextContent('Download Target vs Sales (Excel)');
    const forText = `${monthWords(prev)} · Program: Gold · Outlet type: RETAIL · Manager: Asha ASM (and team)`;
    expect(screen.getByTestId('billing-tvs-download-for')).toHaveTextContent(`For: ${forText}`);
    expect(btn).toHaveAttribute('title', `Target vs Sales report for: ${forText}`);

    fireEvent.click(btn);
    await waitFor(() => expect(calls(fn, '/api/admin/reports/target-vs-sales?').length).toBe(1));
    expect(calls(fn, '/api/admin/reports/target-vs-sales?')[0]).toBe(
      `/api/admin/reports/target-vs-sales?fromMonth=${prev}&toMonth=${prev}&format=xlsx&program=Gold&outletType=RETAIL&managerId=m1&kycScope=APPROVED`,
    );
  });

  it('BP21b (staging 2026-12-21): renamed type → the "For:" line + tooltip say the tenant label; the request keeps the CODE', async () => {
    signInAs('CLIENT_ADMIN');
    setOutletTypeOverrides([['RETAIL', 'RLP']]);
    try {
      const fn = mockFetch(() => payload());
      render(<Harness />);
      await screen.findByTestId('billing-totals');
      fireEvent.change(await screen.findByTestId('billing-outlet-type'), { target: { value: 'RETAIL' } });
      const btn = await screen.findByTestId('billing-tvs-download');
      await waitFor(() => expect(screen.getByTestId('billing-tvs-download-for')).toHaveTextContent('Outlet type: RLP'));
      expect(screen.getByTestId('billing-tvs-download-for')).not.toHaveTextContent('RETAIL');
      expect(btn.getAttribute('title')).toContain('Outlet type: RLP');
      fireEvent.click(btn);
      await waitFor(() => expect(calls(fn, '/api/admin/reports/target-vs-sales?').length).toBe(1));
      expect(calls(fn, '/api/admin/reports/target-vs-sales?')[0]).toContain('outletType=RETAIL');
    } finally {
      resetOutletTypeOverrides();
    }
  });

  it('BP22: no filters → only the month is sent ("All programmes · All outlet types · Everyone")', async () => {
    signInAs('GIFSY_ADMIN');
    const fn = mockFetch(() => payload());
    render(<Harness />);
    const btn = await screen.findByTestId('billing-tvs-download');
    expect(screen.getByTestId('billing-tvs-download-for')).toHaveTextContent(
      `For: ${monthWords(CUR_MONTH)} · All programs · All outlet types · Everyone`,
    );
    fireEvent.click(btn);
    await waitFor(() => expect(calls(fn, '/api/admin/reports/target-vs-sales?').length).toBe(1));
    expect(calls(fn, '/api/admin/reports/target-vs-sales?')[0]).toBe(
      `/api/admin/reports/target-vs-sales?fromMonth=${CUR_MONTH}&toMonth=${CUR_MONTH}&format=xlsx&kycScope=APPROVED`,
    );
  });

  it('BP23: an open bucket list offers that bucket too; non-band lists (behind pace) do not', async () => {
    signInAs('CLIENT_ADMIN');
    const fn = mockFetch(() => payload());
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('billing-bucket-P20_40'));
    const bucketBtn = await screen.findByTestId('billing-tvs-download-bucket');
    expect(bucketBtn).toHaveTextContent('Download Target vs Sales for this bucket (Excel)');
    expect(screen.getByTestId('billing-tvs-download-bucket-for')).toHaveTextContent('Billing bucket: 20–39%');
    fireEvent.click(bucketBtn);
    await waitFor(() => expect(calls(fn, '/api/admin/reports/target-vs-sales?').length).toBe(1));
    expect(calls(fn, '/api/admin/reports/target-vs-sales?')[0]).toBe(
      `/api/admin/reports/target-vs-sales?fromMonth=${CUR_MONTH}&toMonth=${CUR_MONTH}&format=xlsx&bucket=P20_40&kycScope=APPROVED`,
    );
  });

  it.each([
    ['billing-behind-pace', 'Behind pace'],
    ['billing-no-target', 'No Sales target'],
    ['billing-not-covered', 'Not covered by the Sales target'],
  ])('BP23b: the %s list has no Target vs Sales button and SAYS why; its button reads "Download outlet list (Excel)"', async (testId) => {
    signInAs('CLIENT_ADMIN');
    mockFetch(() => payload({ outletsNotCovered: 7 }));
    render(<Harness />);
    fireEvent.click(await screen.findByTestId(testId));
    await screen.findByTestId('billing-drilldown');
    expect(screen.queryByTestId('billing-tvs-download-bucket')).not.toBeInTheDocument();
    expect(screen.getByTestId('billing-tvs-not-for-list')).toHaveTextContent(
      'A Target vs Sales file isn’t available for this list — “Download outlet list (Excel)” gives these outlets; the Target vs Sales file can only be filtered by a progress bucket.',
    );
    expect(screen.getByTestId('billing-download-excel')).toHaveTextContent('Download outlet list (Excel)');
  });

  it('BP23c: a bucket list shows no "not available" line', async () => {
    signInAs('CLIENT_ADMIN');
    mockFetch(() => payload());
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('billing-bucket-P20_40'));
    await screen.findByTestId('billing-tvs-download-bucket');
    expect(screen.queryByTestId('billing-tvs-not-for-list')).not.toBeInTheDocument();
  });

  it('BP25: the card-level button explains why the file rows can differ from the card counts', async () => {
    signInAs('CLIENT_ADMIN');
    mockFetch(() => payload());
    render(<Harness />);
    expect(await screen.findByTestId('billing-tvs-download-note')).toHaveTextContent(
      'The file also lists outlets that are not on the live outlet list (marked as such), and leaves out live outlets with no target and no sales — so its rows can differ from the outlet counts on this card.',
    );
  });

  it('BP26: the Target vs Sales button is disabled while the card refetches, and re-enabled after', async () => {
    signInAs('CLIENT_ADMIN');
    let release: (() => void) | null = null;
    let hold = false;
    const base = mockFetch(() => payload());
    const inner = base.getMockImplementation()!;
    base.mockImplementation(async (url: string) => {
      if (hold && String(url).startsWith('/api/admin/dashboard/billing-progress?')) {
        await new Promise<void>((r) => { release = r; });
      }
      return inner(url);
    });
    render(<Harness />);
    const btn = await screen.findByTestId('billing-tvs-download');
    expect(btn).toBeEnabled();
    hold = true;
    fireEvent.change(await screen.findByTestId('page-month'), { target: { value: shiftMonth(CUR_MONTH, -1) } });
    expect(await screen.findByTestId('billing-progress-refetching')).toBeInTheDocument();
    expect(screen.getByTestId('billing-tvs-download')).toBeDisabled();
    hold = false;
    release!();
    await waitFor(() => expect(screen.queryByTestId('billing-progress-refetching')).not.toBeInTheDocument());
    expect(screen.getByTestId('billing-tvs-download')).toBeEnabled();
  });

  it.each(['MIS_USER', 'SALES_ASM'])('BP24: %s (cannot download the report) never sees the button', async (role) => {
    signInAs(role);
    mockFetch(() => payload());
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    expect(screen.queryByTestId('billing-tvs-download')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('billing-bucket-P20_40'));
    await screen.findByTestId('billing-drilldown');
    expect(screen.queryByTestId('billing-tvs-download-bucket')).not.toBeInTheDocument();
  });

  it('BP24b: permission rule — admins yes; Gifsy staff only with targets:read; everyone else no', () => {
    expect(canDownloadTargetVsSales('CLIENT_ADMIN')).toBe(true);
    expect(canDownloadTargetVsSales('GIFSY_ADMIN')).toBe(true);
    expect(canDownloadTargetVsSales('GIFSY_STAFF', ['targets:read'])).toBe(true);
    expect(canDownloadTargetVsSales('GIFSY_STAFF', ['reports:read'])).toBe(false);
    expect(canDownloadTargetVsSales('MIS_USER', ['targets:read'])).toBe(false);
    expect(canDownloadTargetVsSales(null)).toBe(false);
  });
});

/* ─── BP27–BP30: the card follows the PAGE month (owner 2026-12-02) ─────────────────────────── */

describe('BillingProgressCard — page month', () => {
  it('BP27: the card has NO Month select of its own (the page picker drives it)', async () => {
    mockFetch(() => payload());
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    expect(screen.queryByTestId('billing-month')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Month' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-monthly-note')).not.toBeInTheDocument();
  });

  it('BP28: a picked past month is requested for the card, the comparison and the drill-down', async () => {
    const prev = shiftMonth(CUR_MONTH, -1);
    const fn = mockFetch(() => payload({ month: prev, monthStatus: 'PAST', daysElapsed: 30, pacePct: 100, paceAsOf: `${prev}-28` }));
    render(<Harness initialMonth={prev} />);
    expect(await screen.findByText(`Monthly billing progress — ${monthWords(prev)}`)).toBeInTheDocument();
    expect(calls(fn, '/api/admin/dashboard/billing-progress?')).toEqual([`/api/admin/dashboard/billing-progress?month=${prev}`]);
    await waitFor(() => expect(calls(fn, BILLING_COMPARISON_URL).length).toBeGreaterThan(0));
    expect(new URL(calls(fn, BILLING_COMPARISON_URL)[0], 'http://x').searchParams.get('month')).toBe(prev);
    fireEvent.click(await screen.findByTestId('billing-bucket-NOT_STARTED'));
    await waitFor(() => expect(calls(fn, '/api/admin/dashboard/billing-progress/outlets?').length).toBe(1));
    expect(new URL(calls(fn, '/api/admin/dashboard/billing-progress/outlets?')[0], 'http://x').searchParams.get('month')).toBe(prev);
  });

  it('BP29: All time → the card asks for the CURRENT month (never "all") and says it is monthly', async () => {
    const fn = mockFetch(() => payload());
    render(<Harness initialMonth="all" />);
    expect(await screen.findByTestId('billing-monthly-note')).toHaveTextContent(
      `Showing ${monthLabel(CUR_MONTH)} — this card is monthly, so it has no “All time” view.`,
    );
    await screen.findByTestId('billing-totals');
    const reqs = calls(fn, '/api/admin/dashboard/billing-progress?');
    expect(reqs).toEqual([`/api/admin/dashboard/billing-progress?month=${CUR_MONTH}`]);
    expect(calls(fn, '/api/admin/dashboard/billing-progress').some((u) => u.includes('month=all'))).toBe(false);
    expect(screen.getByText(`Monthly billing progress — ${monthWords(CUR_MONTH)}`)).toBeInTheDocument();

    // Back to a real month: the note goes, the card refetches for it.
    const prev = shiftMonth(CUR_MONTH, -1);
    fireEvent.change(screen.getByTestId('page-month'), { target: { value: prev } });
    await waitFor(() => expect(calls(fn, '/api/admin/dashboard/billing-progress?')).toContain(`/api/admin/dashboard/billing-progress?month=${prev}`));
    expect(screen.queryByTestId('billing-monthly-note')).not.toBeInTheDocument();
  });

  it('BP29b: current month → All time needs no refetch (same month shown) but the note appears', async () => {
    const fn = mockFetch(() => payload());
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    fireEvent.change(screen.getByTestId('page-month'), { target: { value: 'all' } });
    expect(await screen.findByTestId('billing-monthly-note')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls(fn, '/api/admin/dashboard/billing-progress?')).toHaveLength(1);
  });

  it('BP30: waits for the page month to be read (monthReady=false → no request yet)', async () => {
    const fn = mockFetch(() => payload());
    const { rerender } = render(<Harness monthReady={false} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls(fn, '/api/admin/dashboard/billing-progress')).toHaveLength(0);
    rerender(<Harness monthReady />);
    await waitFor(() => expect(calls(fn, '/api/admin/dashboard/billing-progress?')).toHaveLength(1));
  });

  it('BP32: Outlet type / Manager render OUTSIDE the card (page filter bar) with a "(billing progress + same-store growth)" hint; changing them refetches with the param', async () => {
    const fn = mockFetch(() => payload());
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    const bar = screen.getByTestId('page-filter-bar');
    const card = screen.getByTestId('billing-progress-card');
    const ot = await screen.findByTestId('billing-outlet-type');
    const mgr = await screen.findByTestId('billing-manager');
    expect(bar).toContainElement(ot);
    expect(bar).toContainElement(mgr);
    expect(card).not.toContainElement(ot);
    expect(card).not.toContainElement(mgr);
    expect(screen.getByRole('combobox', { name: 'Outlet type (billing progress + same-store growth)' })).toBe(ot);
    expect(screen.getByRole('combobox', { name: 'Manager (billing progress + same-store growth)' })).toBe(mgr);
    expect(ot).toHaveDisplayValue('All outlet types');
    expect(mgr).toHaveDisplayValue('Everyone');
    expect(mgr.querySelector('optgroup[label="Sales Officer"]')).not.toBeNull();

    fireEvent.change(ot, { target: { value: 'WHOLESALE' } });
    await waitFor(() =>
      expect(calls(fn, '/api/admin/dashboard/billing-progress?').some((u) => u.includes('outletType=WHOLESALE'))).toBe(true),
    );
    fireEvent.change(mgr, { target: { value: 'm2' } });
    await waitFor(() =>
      expect(calls(fn, '/api/admin/dashboard/billing-progress?')).toContain(
        `/api/admin/dashboard/billing-progress?month=${CUR_MONTH}&outletType=WHOLESALE&managerId=m2`,
      ),
    );
  });

  it('BP33: no enabled KPI → the card reports EMPTY option lists (no dead selects in the bar)', async () => {
    const reported: BillingFilterOptions[] = [];
    const fn = mockFetch(() => payload({ kpi: null }));
    render(<Harness onOptions={(o) => reported.push(o)} />);
    await waitFor(() => expect(calls(fn, '/api/admin/dashboard/billing-progress?').length).toBe(1));
    await waitFor(() => expect(screen.queryByTestId('billing-progress-card')).not.toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('billing-outlet-type')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-manager')).not.toBeInTheDocument();
    expect(reported.at(-1)).toEqual({ outletTypes: [], managers: [] });
  });

  it('BP34: a select shows only when its list is non-empty', async () => {
    mockFetch(() => payload({ availableManagers: [] }));
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    expect(await screen.findByTestId('billing-outlet-type')).toBeInTheDocument();
    expect(screen.queryByTestId('billing-manager')).not.toBeInTheDocument();
  });

  it('BP35: the last-known option lists stay across a failed refetch', async () => {
    let fail = false;
    const base = mockFetch(() => payload());
    const inner = base.getMockImplementation()!;
    base.mockImplementation(async (url: string) => {
      if (fail && String(url).startsWith('/api/admin/dashboard/billing-progress?')) {
        return { ok: false, status: 500, json: async () => ({ message: 'boom' }) };
      }
      return inner(url);
    });
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    fail = true;
    fireEvent.change(await screen.findByTestId('billing-outlet-type'), { target: { value: 'RETAIL' } });
    expect(await screen.findByTestId('billing-progress-error')).toBeInTheDocument();
    expect(screen.getByTestId('billing-outlet-type')).toHaveValue('RETAIL');
    expect(screen.getByTestId('billing-manager')).toBeInTheDocument();
    // The person can switch back.
    fail = false;
    fireEvent.change(screen.getByTestId('billing-outlet-type'), { target: { value: '' } });
    expect(await screen.findByTestId('billing-totals')).toBeInTheDocument();
  });

  it('BP31: a failed refetch for a new month never leaves the old month\'s numbers on screen', async () => {
    let fail = false;
    const base = mockFetch(() => payload());
    const inner = base.getMockImplementation()!;
    base.mockImplementation(async (url: string) => {
      if (fail && String(url).startsWith('/api/admin/dashboard/billing-progress?')) {
        return { ok: false, status: 400, json: async () => ({ message: 'Month is in the future' }) };
      }
      return inner(url);
    });
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    fail = true;
    fireEvent.change(screen.getByTestId('page-month'), { target: { value: shiftMonth(CUR_MONTH, -2) } });
    expect(await screen.findByTestId('billing-progress-error')).toHaveTextContent('Month is in the future');
    expect(screen.queryByTestId('billing-totals')).not.toBeInTheDocument();
  });
});

describe('BillingProgressCard — tenant outlet-type labels (owner 2026-12-16)', () => {
  async function openWithType(code: string) {
    mockFetch(() => payload());
    render(<Harness />);
    await screen.findByTestId('billing-totals');
    const ot = await screen.findByTestId('billing-outlet-type');
    fireEvent.change(ot, { target: { value: code } });
    await waitFor(() => expect(ot).toHaveValue(code));
    fireEvent.click(await screen.findByTestId('billing-bucket-NOT_STARTED'));
    await screen.findByText('Shop 1-0');
    return ot;
  }

  it('BP-OTL1 (renamed types): select option, drill-down filter line and the Type cell show the tenant label', async () => {
    setOutletTypeOverrides([['WHOLESALE', 'BSC'], ['RETAIL', 'RLP']]);
    const ot = await openWithType('WHOLESALE');
    expect(ot).toHaveDisplayValue('BSC');
    const dd = screen.getByTestId('billing-drilldown');
    // The filter line is the drill-down modal's description (rendered in the modal header).
    expect(screen.getAllByText(/Outlet type: BSC/).length).toBeGreaterThan(0);
    expect(within(dd).getAllByText('RLP').length).toBeGreaterThan(0);
    expect(within(dd).queryByText('RETAIL')).toBeNull();
  });

  it('BP-OTL2 (no overrides): the raw codes, unchanged', async () => {
    const ot = await openWithType('WHOLESALE');
    expect(ot).toHaveDisplayValue('WHOLESALE');
    const dd = screen.getByTestId('billing-drilldown');
    expect(screen.getAllByText(/Outlet type: WHOLESALE/).length).toBeGreaterThan(0);
    expect(within(dd).getAllByText('RETAIL').length).toBeGreaterThan(0);
  });
});
