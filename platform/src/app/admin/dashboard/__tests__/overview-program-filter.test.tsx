/// <reference types="vitest/globals" />
/**
 * Admin Overview — program filter, page month + billing card wiring.
 *  - OV1: no program chosen → kpis requested with NO program param (month always); tiles render; no program dropdown
 *    for 1 program; billing card hidden when the tenant has no enabled KPI (F3)
 *  - OV2: 2+ programs → dropdown; choosing one refetches kpis AND billing progress with `program`
 *  - OV3: notProgramScoped → "Tenant-wide — not split by program" note on that tile only when a program is selected
 *  - OV4: kpis fetch failure → visible error (no fabricated numbers)
 *  - OV5: a stored program from another dashboard is used on first load
 *  - OV6 (F1): with a program active the filter stays visible even when /kpis failed
 *  - OV-M*: the ONE page Month picker (owner 2026-12-02) — always shown, default current IST month, ?month= /
 *    session restore, refetch on change (incl. All time), snapshot tags, Payout Summary (Completed = SUCCESS,
 *    Failed = FAILED + REVERSED for the month, Pending = today's queue), visibility sub-lines follow the month
 *    (MonthlyCardNote under All time), the old per-card pickers are gone, loading / error on a month refetch.
 * Months are computed relative to `new Date()`.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import DashboardPage from '../page';
import { dashboardProgramStorageKey } from '@/lib/dashboard-program';
import { dashboardMonthStorageKey } from '@/lib/dashboard-month';
import { currentIstMonth, monthLabel, monthOptions } from '@/lib/visibility-report';

const DASHBOARD_PROGRAM_STORAGE_KEY = dashboardProgramStorageKey('bajaj', 'u1');
const MONTH_KEY = dashboardMonthStorageKey(DASHBOARD_PROGRAM_STORAGE_KEY);
const CUR = currentIstMonth();
const PREV = monthOptions(2)[1].value;
const KPIS_BASE = '/api/admin/dashboard/kpis';
const SAME_STORE_BASE = '/api/admin/dashboard/same-store-growth';
const kpisUrl = (month = CUR, program?: string) =>
  `${KPIS_BASE}?${program ? `program=${encodeURIComponent(program)}&` : ''}month=${month}`;

const KPIS = {
  activePartners: 4321,
  pendingKyc: 12,
  pendingVisibility: 7,
  totalRedeemablePoints: 25_000_000,
  payoutSummary: { SUCCESS: { count: 3, amountPaise: 30_000_000 } },
};

const BILLING = {
  month: CUR,
  kpi: null as null | { code: string; label: string; unit: string },
  asOf: null,
  daysElapsed: 1,
  daysInMonth: 30,
  pacePct: 3,
  outletsInScope: 0,
  outletsWithoutTarget: 0,
  totals: { targetSum: 0, achievedSum: 0 },
  behindPace: { count: 0, targetSum: 0, achievedSum: 0 },
  buckets: [],
  availablePrograms: [] as string[],
  availableOutletTypes: [],
  availableManagers: [],
};

const monthOf = (u: string) => new URL(u, 'http://x').searchParams.get('month') ?? CUR;

function mockFetch(
  kpis: Record<string, unknown> | ((month: string) => Record<string, unknown>),
  opts: {
    failKpis?: boolean | ((month: string) => boolean);
    billingPrograms?: string[];
    billingKpi?: boolean;
    billingOutletTypes?: string[];
    billingManagers?: { id: string; name: string; levelCode: string; levelName: string }[];
  } = {},
) {
  const fn = vi.fn(async (url: string) => {
    const u = String(url);
    if (u.startsWith('/api/auth/me')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 'u1', clientId: 'bajaj' } }) };
    }
    if (u.startsWith(KPIS_BASE)) {
      const m = monthOf(u);
      const fail = typeof opts.failKpis === 'function' ? opts.failKpis(m) : opts.failKpis;
      if (fail) return { ok: false, status: 500, json: async () => ({}) };
      const body = typeof kpis === 'function' ? kpis(m) : kpis;
      return {
        ok: true, status: 200,
        json: async () => ({ success: true, data: { monthFilter: { month: m, currentMonth: CUR }, ...body } }),
      };
    }
    if (u.startsWith(SAME_STORE_BASE)) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { hasData: false, hasKpi: true, comparable: true, reason: null } }) };
    }
    if (u.startsWith('/api/admin/dashboard/billing-progress/comparison')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { reason: 'NO_DAY_LEVEL_DATA', kpi: null } }) };
    }
    if (u.startsWith('/api/admin/dashboard/billing-progress')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          success: true,
          data: {
            ...BILLING,
            month: monthOf(u),
            kpi: opts.billingKpi ? { code: 'SAMT', label: 'Sales', unit: 'INR' } : null,
            availablePrograms: opts.billingPrograms ?? [],
            availableOutletTypes: opts.billingOutletTypes ?? [],
            availableManagers: opts.billingManagers ?? [],
          },
        }),
      };
    }
    throw new Error(`unexpected ${u}`);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

const urls = (fn: ReturnType<typeof vi.fn>, prefix: string) =>
  fn.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith(prefix));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  try { window.sessionStorage.clear(); } catch { /* ignore */ }
  window.history.replaceState(null, '', '/');
});

describe('Admin Overview — program filter', () => {
  it('OV1: no program → kpis with no program param (month = current), tiles as today, no dropdown for a single program', async () => {
    const fn = mockFetch({ ...KPIS, availablePrograms: ['Only'], notProgramScoped: [] });
    render(<DashboardPage />);
    expect(await screen.findByText('4,321')).toBeInTheDocument();
    expect(await screen.findByText('₹2.50 Cr')).toBeInTheDocument();
    expect(await screen.findByText('₹3.0L')).toBeInTheDocument();
    expect(urls(fn, KPIS_BASE)).toEqual([kpisUrl()]);
    expect(screen.queryByTestId('overview-program-filter')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tenant-wide-note')).not.toBeInTheDocument();
    // F3: the tenant has no enabled KPI (billing kpi null) → the billing card is hidden entirely
    await waitFor(() => expect(urls(fn, '/api/admin/dashboard/billing-progress').length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.queryByTestId('billing-progress-card')).not.toBeInTheDocument());
  });

  it('OV-KYC: approved-KYC note with the excluded count on the key metrics + payout summary; Pending KYC says it is not limited', async () => {
    mockFetch({ ...KPIS, availablePrograms: ['Only'], notProgramScoped: [], kycScope: 'APPROVED', notKycScoped: ['pendingKyc'], kycNotApprovedOutlets: 1290 });
    render(<DashboardPage />);
    expect(await screen.findByTestId('kpis-kyc-note')).toHaveTextContent(
      'Approved-KYC outlets only · 1,290 outlets with KYC not yet approved are not counted · Pending KYC shows every pending submission.',
    );
    expect(screen.getByTestId('payout-kyc-note')).toHaveTextContent('Approved-KYC outlets only');
    expect(screen.getByTestId('kpi-not-kyc-scoped-pendingKyc')).toHaveTextContent('Every pending submission — not limited to approved outlets');
    expect(screen.queryByTestId('kpi-kyc-scoped-pendingKyc')).not.toBeInTheDocument();
    // Every scoped tile carries the note (owner 2026-12-09: approved only everywhere but Pending KYC).
    for (const k of ['activePartners', 'pendingVisibility', 'totalRedeemablePoints']) {
      expect(screen.getByTestId(`kpi-kyc-scoped-${k}`)).toHaveTextContent('Approved-KYC outlets only');
    }
    for (const k of ['completed', 'pending', 'failed']) {
      expect(screen.getByTestId(`payout-kyc-scoped-${k}`)).toHaveTextContent('Approved-KYC outlets only');
    }
  });

  it('OV-KYC2: an older API without kycScope shows no approved-only claim', async () => {
    mockFetch({ ...KPIS, availablePrograms: ['Only'], notProgramScoped: [] });
    render(<DashboardPage />);
    expect(await screen.findByText('4,321')).toBeInTheDocument();
    expect(screen.queryByTestId('kpis-kyc-note')).not.toBeInTheDocument();
    expect(screen.queryByTestId('payout-kyc-note')).not.toBeInTheDocument();
    expect(screen.queryByTestId('kpi-kyc-scoped-activePartners')).not.toBeInTheDocument();
    expect(screen.queryByTestId('payout-kyc-scoped-pending')).not.toBeInTheDocument();
  });

  it('OV1b: older API without availablePrograms still renders today\'s tiles', async () => {
    mockFetch(KPIS);
    render(<DashboardPage />);
    expect(await screen.findByText('4,321')).toBeInTheDocument();
    expect(screen.queryByTestId('overview-program-filter')).not.toBeInTheDocument();
  });

  it('OV2: choosing a program refetches kpis and billing progress with `program`', async () => {
    const fn = mockFetch(
      { ...KPIS, availablePrograms: ['Gold', 'Silver'], notProgramScoped: [] },
      { billingPrograms: ['Gold', 'Silver'] },
    );
    render(<DashboardPage />);
    const select = await screen.findByTestId('overview-program-filter');
    fireEvent.change(select, { target: { value: 'Silver' } });
    await waitFor(() => expect(urls(fn, KPIS_BASE)).toContain(kpisUrl(CUR, 'Silver')));
    await waitFor(() =>
      expect(urls(fn, '/api/admin/dashboard/billing-progress?').some((u) => u.includes('program=Silver'))).toBe(true),
    );
    expect(window.sessionStorage.getItem(DASHBOARD_PROGRAM_STORAGE_KEY)).toBe('Silver');
    expect(await screen.findByText('4,321')).toBeInTheDocument();
    // ONE program dropdown on the page — the billing card follows it.
    expect(screen.getAllByRole('combobox', { name: 'Program' })).toHaveLength(1);
    expect(screen.queryByTestId('billing-program-filter')).not.toBeInTheDocument();
  });

  it('OV3: notProgramScoped shows the tenant-wide note only with a program selected', async () => {
    mockFetch({ ...KPIS, availablePrograms: ['Gold', 'Silver'], notProgramScoped: ['totalRedeemablePoints'] });
    render(<DashboardPage />);
    await screen.findByText('4,321');
    expect(screen.queryByTestId('tenant-wide-note')).not.toBeInTheDocument();
    fireEvent.change(await screen.findByTestId('overview-program-filter'), { target: { value: 'Gold' } });
    const notes = await screen.findAllByTestId('tenant-wide-note');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toHaveTextContent('Tenant-wide — not split by program');
  });

  it('OV4: kpis failure → visible error, values stay "—"', async () => {
    mockFetch(KPIS, { failKpis: true });
    render(<DashboardPage />);
    expect(await screen.findByTestId('overview-kpis-error')).toHaveTextContent('Couldn\'t load key metrics');
    expect(screen.queryByText('4,321')).not.toBeInTheDocument();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    // The month picker stays usable on the error state.
    expect(screen.getByTestId('overview-month-filter')).toBeInTheDocument();
  });

  it('OV6: with a program active the filter stays visible even when /kpis failed', async () => {
    window.sessionStorage.setItem(DASHBOARD_PROGRAM_STORAGE_KEY, 'Gold');
    mockFetch(KPIS, { failKpis: true, billingPrograms: ['Gold', 'Silver'] });
    render(<DashboardPage />);
    expect(await screen.findByTestId('overview-kpis-error')).toBeInTheDocument();
    const select = (await screen.findByTestId('overview-program-filter')) as HTMLSelectElement;
    expect(select.value).toBe('Gold');
    fireEvent.change(select, { target: { value: '' } }); // the person can always get back to All programs
    await waitFor(() => expect(window.location.search).toBe(''));
  });

  it('D1 OV7: the first kpis fetch starts while /api/auth/me is still pending', async () => {
    window.sessionStorage.setItem(DASHBOARD_PROGRAM_STORAGE_KEY, 'Gold');
    const fn = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.startsWith('/api/auth/me')) return new Promise(() => {}); // never answers
      if (u.startsWith(KPIS_BASE)) return { ok: true, status: 200, json: async () => ({ success: true, data: KPIS }) };
      return { ok: true, status: 200, json: async () => ({ success: true, data: BILLING }) };
    });
    vi.stubGlobal('fetch', fn);
    render(<DashboardPage />);
    expect(await screen.findByText('4,321')).toBeInTheDocument();
    expect(urls(fn, KPIS_BASE)[0]).toBe(kpisUrl());
  });

  it('D1 OV8: nothing stored → exactly one kpis fetch and no /api/auth/me call', async () => {
    const fn = mockFetch({ ...KPIS, availablePrograms: ['Gold', 'Silver'], notProgramScoped: [] });
    render(<DashboardPage />);
    await screen.findByText('4,321');
    await new Promise((r) => setTimeout(r, 30));
    expect(urls(fn, KPIS_BASE)).toEqual([kpisUrl()]);
    expect(urls(fn, '/api/auth/me')).toEqual([]);
  });

  it('OV5: a program chosen on another dashboard is used on first load', async () => {
    window.sessionStorage.setItem(DASHBOARD_PROGRAM_STORAGE_KEY, 'Gold');
    const fn = mockFetch({ ...KPIS, availablePrograms: ['Gold', 'Silver'], notProgramScoped: [] }, { billingPrograms: ['Gold', 'Silver'] });
    render(<DashboardPage />);
    await screen.findByText('4,321');
    await waitFor(() => expect(urls(fn, KPIS_BASE)).toContain(kpisUrl(CUR, 'Gold')));
    expect(((await screen.findByTestId('overview-program-filter')) as HTMLSelectElement).value).toBe('Gold');
  });

  it('OV-VIS: the tile = every capture still waiting (all months) with the month share; waiting on reps apart', async () => {
    mockFetch((m) => ({
      ...KPIS,
      pendingVisibility: 10,
      visibility: {
        month: m === 'all' ? CUR : m, waiting: 7, waitingAllMonths: 10, waitingEarlierMonths: 3,
        needsRetake: 2, rejected: 1, waitingOnReps: 3, closedNotApproved: 4,
      },
    }));
    render(<DashboardPage />);
    expect(await screen.findByTestId('kpi-visibility-retake')).toHaveTextContent(`Waiting on reps (window still open), ${monthLabel(CUR)}: 3`);
    expect(screen.getByTestId('kpi-visibility-waiting')).toHaveTextContent(
      `Waiting for review, all months · 3 from earlier months · 7 from ${monthLabel(CUR)}`,
    );
    expect(screen.getByTestId('kpi-visibility-closed')).toHaveTextContent(`Not approved — window closed, ${monthLabel(CUR)}: 4`);
    // The month split sits under its own month heading (the "as of today" tag belongs to the big number only).
    expect(screen.getByTestId('kpi-visibility-month-heading')).toHaveTextContent(`${monthLabel(CUR)} split`);
    // The old per-card visibility month select is gone — the page picker drives it.
    expect(screen.queryByLabelText('Visibility approvals month')).not.toBeInTheDocument();
    expect(screen.queryByTestId('kpi-visibility-monthly-note')).not.toBeInTheDocument();
  });

  it('OV-VIS2: AMOUNT_UPLOAD / visibility off (visibility null) → the tile is exactly as before', async () => {
    mockFetch({ ...KPIS, visibility: null });
    render(<DashboardPage />);
    expect(await screen.findByText('4,321')).toBeInTheDocument();
    expect(screen.queryByTestId('kpi-visibility-month')).not.toBeInTheDocument();
  });
});

const OUTLET_TYPES = ['RETAIL', 'WHOLESALE'];
const MANAGERS = [
  { id: 'm1', name: 'Asha ASM', levelCode: 'ASM', levelName: 'Area Sales Manager' },
  { id: 'm2', name: 'Sunil SO', levelCode: 'SO', levelName: 'Sales Officer' },
];
const BILLING_URL = '/api/admin/dashboard/billing-progress?';

describe('Admin Overview — ONE filter bar + layout (owner 2026-12-04, option A)', () => {
  const full = () => mockFetch(
    { ...KPIS, availablePrograms: ['Gold', 'Silver'], notProgramScoped: [] },
    { billingKpi: true, billingPrograms: ['Gold', 'Silver'], billingOutletTypes: OUTLET_TYPES, billingManagers: MANAGERS },
  );

  it('OV-F1: the filter bar holds Program, Month, Outlet type and Manager together (none inside the billing card)', async () => {
    full();
    render(<DashboardPage />);
    const bar = await screen.findByTestId('overview-filter-bar');
    const ot = await screen.findByTestId('billing-outlet-type');
    const mgr = await screen.findByTestId('billing-manager');
    const prog = await screen.findByTestId('overview-program-filter');
    const month = screen.getByTestId('overview-month-filter');
    for (const el of [prog, month, ot, mgr]) expect(bar).toContainElement(el);
    const card = await screen.findByTestId('billing-progress-card');
    expect(card).not.toContainElement(ot);
    expect(card).not.toContainElement(mgr);
    // The scope hint is visible before choosing; managers stay grouped by level; defaults as before.
    expect(screen.getByRole('combobox', { name: 'Outlet type (billing progress + same-store growth)' })).toBe(ot);
    expect(screen.getByRole('combobox', { name: 'Manager (billing progress + same-store growth)' })).toBe(mgr);
    expect(ot).toHaveDisplayValue('All outlet types');
    expect(mgr).toHaveDisplayValue('Everyone');
    expect(mgr.querySelector('optgroup[label="Area Sales Manager"]')).not.toBeNull();
  });

  it('OV-F2: Outlet type / Manager refetch ONLY billing progress with the param (kpis unchanged)', async () => {
    const fn = full();
    render(<DashboardPage />);
    await screen.findByText('4,321');
    const kpiCalls = urls(fn, KPIS_BASE).length;
    fireEvent.change(await screen.findByTestId('billing-outlet-type'), { target: { value: 'RETAIL' } });
    await waitFor(() => expect(urls(fn, BILLING_URL).some((u) => u.includes('outletType=RETAIL'))).toBe(true));
    fireEvent.change(screen.getByTestId('billing-manager'), { target: { value: 'm1' } });
    await waitFor(() => expect(urls(fn, BILLING_URL)).toContain(`${BILLING_URL}month=${CUR}&outletType=RETAIL&managerId=m1`));
    await new Promise((r) => setTimeout(r, 20));
    expect(urls(fn, KPIS_BASE)).toHaveLength(kpiCalls);
    expect(urls(fn, KPIS_BASE).some((u) => u.includes('outletType') || u.includes('managerId'))).toBe(false);
  });

  it('OV-F3: scope notes on Key metrics + Payout summary only while Outlet type or Manager is set', async () => {
    full();
    render(<DashboardPage />);
    await screen.findByText('4,321');
    const ot = await screen.findByTestId('billing-outlet-type');
    expect(screen.queryByTestId('kpis-filter-scope-note')).not.toBeInTheDocument();
    expect(screen.queryByTestId('payout-filter-scope-note')).not.toBeInTheDocument();

    fireEvent.change(ot, { target: { value: 'RETAIL' } });
    const text = 'Whole client — the Outlet type / Manager filters apply to Monthly billing progress and Same-store growth only';
    expect(await screen.findByTestId('kpis-filter-scope-note')).toHaveTextContent(text);
    expect(screen.getByTestId('payout-filter-scope-note')).toHaveTextContent(text);
    expect(screen.getByTestId('overview-kpis')).toContainElement(screen.getByTestId('kpis-filter-scope-note'));
    expect(screen.getByTestId('payout-summary')).toContainElement(screen.getByTestId('payout-filter-scope-note'));

    fireEvent.change(ot, { target: { value: '' } });
    await waitFor(() => expect(screen.queryByTestId('kpis-filter-scope-note')).not.toBeInTheDocument());
    expect(screen.queryByTestId('payout-filter-scope-note')).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId('billing-manager'), { target: { value: 'm2' } });
    expect(await screen.findByTestId('kpis-filter-scope-note')).toBeInTheDocument();
    expect(screen.getByTestId('payout-filter-scope-note')).toBeInTheDocument();

    // A program alone is a whole-page filter → no scope note.
    fireEvent.change(screen.getByTestId('billing-manager'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('overview-program-filter'), { target: { value: 'Gold' } });
    await waitFor(() => expect(screen.queryByTestId('kpis-filter-scope-note')).not.toBeInTheDocument());
    expect(screen.queryByTestId('payout-filter-scope-note')).not.toBeInTheDocument();

    // Program + outlet type → the tiles follow the program, so the note names it instead of "Whole client" (audit).
    fireEvent.change(await screen.findByTestId('billing-outlet-type'), { target: { value: 'RETAIL' } });
    expect(await screen.findByTestId('kpis-filter-scope-note')).toHaveTextContent(
      'All outlet types and managers in Gold — the Outlet type / Manager filters apply to Monthly billing progress and Same-store growth only',
    );
  });

  it('OV-F4: order — filter bar, then billing progress, then Key metrics, then Payout summary (last)', async () => {
    full();
    render(<DashboardPage />);
    await screen.findByText('4,321');
    const card = await screen.findByTestId('billing-progress-card');
    const bar = screen.getByTestId('overview-filter-bar');
    const kpis = screen.getByTestId('overview-kpis');
    const payout = screen.getByTestId('payout-summary');
    const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(before(bar, card)).toBe(true);
    expect(before(card, kpis)).toBe(true);
    expect(before(kpis, payout)).toBe(true);
    // Key metrics: the four tiles in ONE compact strip (one row on xl).
    const strip = screen.getByTestId('kpi-tile-activePartners').parentElement!;
    expect(strip.className).toContain('xl:grid-cols-4');
    for (const key of ['pendingKyc', 'pendingVisibility', 'totalRedeemablePoints']) {
      expect(strip).toContainElement(screen.getByTestId(`kpi-tile-${key}`));
    }
  });

  it('OV-F5: no enabled KPI (billing card hidden) → no Outlet type / Manager selects in the bar', async () => {
    const fn = mockFetch(
      { ...KPIS, availablePrograms: ['Gold', 'Silver'] },
      { billingKpi: false, billingOutletTypes: OUTLET_TYPES, billingManagers: MANAGERS },
    );
    render(<DashboardPage />);
    await screen.findByText('4,321');
    await waitFor(() => expect(urls(fn, BILLING_URL).length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.queryByTestId('billing-progress-card')).not.toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('billing-outlet-type')).not.toBeInTheDocument();
    expect(screen.queryByTestId('billing-manager')).not.toBeInTheDocument();
    // Program + Month stay in the bar.
    const bar = screen.getByTestId('overview-filter-bar');
    expect(bar).toContainElement(screen.getByTestId('overview-month-filter'));
    expect(bar).toContainElement(await screen.findByTestId('overview-program-filter'));
  });

  it('OV-SS1: Same-store growth sits right after billing progress and follows Program, Month, Outlet type and Manager', async () => {
    const fn = full();
    render(<DashboardPage />);
    await screen.findByText('4,321');
    const card = await screen.findByTestId('billing-progress-card');
    const ss = await screen.findByTestId('same-store-growth');
    const kpis = screen.getByTestId('overview-kpis');
    const following = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(following(card, ss)).toBe(true);
    expect(following(ss, kpis)).toBe(true);
    expect(await screen.findByTestId('same-store-no-data')).toHaveTextContent('No sales data for this client yet');
    expect(urls(fn, SAME_STORE_BASE)[0]).toBe(`${SAME_STORE_BASE}?compare=MOM&month=${CUR}`);

    fireEvent.change(screen.getByTestId('overview-program-filter'), { target: { value: 'Gold' } });
    fireEvent.change(await screen.findByTestId('billing-outlet-type'), { target: { value: 'RETAIL' } });
    fireEvent.change(screen.getByTestId('billing-manager'), { target: { value: 'm1' } });
    fireEvent.change(screen.getByTestId('overview-month-filter'), { target: { value: PREV } });
    await waitFor(() => expect(urls(fn, SAME_STORE_BASE)).toContain(
      `${SAME_STORE_BASE}?compare=MOM&month=${PREV}&program=Gold&outletType=RETAIL&managerId=m1`,
    ));
  });

  it('OV-SS2: All time → the same-store section is anchored on the current month and says so', async () => {
    const fn = full();
    render(<DashboardPage />);
    await screen.findByText('4,321');
    fireEvent.change(screen.getByTestId('overview-month-filter'), { target: { value: 'all' } });
    expect(await screen.findByTestId('same-store-monthly-note')).toHaveTextContent(`Showing ${monthLabel(CUR)}`);
    expect(urls(fn, SAME_STORE_BASE).some((u) => u.includes('month=all'))).toBe(false);
  });
});

describe('Admin Overview — page month', () => {
  it('OV-M1: the Month picker shows ALWAYS (even with the program filter hidden); default = current IST month; ONE snapshot tag on the Key metrics strip + Pending payouts', async () => {
    mockFetch({ ...KPIS, availablePrograms: ['Only'] });
    render(<DashboardPage />);
    await screen.findByText('4,321');
    expect(screen.queryByTestId('overview-program-filter')).not.toBeInTheDocument();
    const picker = screen.getByTestId('overview-month-filter') as HTMLSelectElement;
    expect(picker.value).toBe(CUR);
    expect(screen.getByRole('combobox', { name: 'Month' })).toBe(picker);
    expect(screen.getByRole('option', { name: 'All time' })).toBeInTheDocument();
    // ONE tag at the strip heading (replaces the four per-tile tags) + the Pending payouts tile's own tag.
    for (const key of ['kpis', 'pendingPayouts']) {
      expect(screen.getByTestId(`snapshot-tag-${key}`)).toHaveTextContent('As of today — not affected by the month');
    }
    expect(screen.getByTestId('overview-kpis')).toContainElement(screen.getByTestId('snapshot-tag-kpis'));
    for (const key of ['activePartners', 'pendingKyc', 'pendingVisibility', 'totalRedeemablePoints']) {
      expect(screen.queryByTestId(`snapshot-tag-${key}`)).not.toBeInTheDocument();
      expect(screen.getByTestId(`kpi-tile-${key}`)).not.toHaveTextContent('As of today');
    }
    expect(screen.getAllByText('As of today — not affected by the month')).toHaveLength(2);
    // Completed / Failed are NOT snapshots.
    expect(screen.getByTestId('payout-tile-completed')).not.toHaveTextContent('As of today');
    expect(screen.getByTestId('payout-tile-failed')).not.toHaveTextContent('As of today');
    // ONE month control on the page (no per-card pickers).
    expect(screen.getAllByRole('combobox', { name: 'Month' })).toHaveLength(1);
  });

  it('OV-M2: changing the month refetches kpis + billing with it; All time sends month=all to kpis and the current month to billing', async () => {
    const fn = mockFetch(KPIS, { billingKpi: true });
    render(<DashboardPage />);
    await screen.findByText('4,321');
    await waitFor(() => expect(urls(fn, '/api/admin/dashboard/billing-progress?')).toContain(`/api/admin/dashboard/billing-progress?month=${CUR}`));

    fireEvent.change(screen.getByTestId('overview-month-filter'), { target: { value: PREV } });
    await waitFor(() => expect(urls(fn, KPIS_BASE)).toContain(kpisUrl(PREV)));
    await waitFor(() => expect(urls(fn, '/api/admin/dashboard/billing-progress?')).toContain(`/api/admin/dashboard/billing-progress?month=${PREV}`));
    expect(new URLSearchParams(window.location.search).get('month')).toBe(PREV);
    await waitFor(() => expect(screen.getByTestId('payout-summary-title')).toHaveTextContent(`Payout Summary · ${monthLabel(PREV)}`));

    fireEvent.change(screen.getByTestId('overview-month-filter'), { target: { value: 'all' } });
    await waitFor(() => expect(urls(fn, KPIS_BASE)).toContain(kpisUrl('all')));
    await waitFor(() => expect(screen.getByTestId('payout-summary-title')).toHaveTextContent('Payout Summary · All time'));
    expect(screen.getByTestId('payout-summary-subtitle')).toHaveTextContent('payouts raised at any time');
    // Billing never gets "all": it shows the current month and says it is monthly.
    expect(urls(fn, '/api/admin/dashboard/billing-progress').some((u) => u.includes('month=all'))).toBe(false);
    await waitFor(() => expect(urls(fn, '/api/admin/dashboard/billing-progress?').filter((u) => u === `/api/admin/dashboard/billing-progress?month=${CUR}`).length).toBe(2));
    expect(await screen.findByTestId('billing-monthly-note')).toHaveTextContent(`Showing ${monthLabel(CUR)}`);
    // The billing card has no Month select of its own any more.
    expect(screen.queryByTestId('billing-month')).not.toBeInTheDocument();
  });

  it('OV-M3: ?month= in the URL is used on the first fetch', async () => {
    window.history.replaceState(null, '', `/admin/dashboard?month=${PREV}`);
    const fn = mockFetch(KPIS);
    render(<DashboardPage />);
    await screen.findByText('4,321');
    expect(urls(fn, KPIS_BASE)).toEqual([kpisUrl(PREV)]);
    expect((screen.getByTestId('overview-month-filter') as HTMLSelectElement).value).toBe(PREV);
  });

  it('OV-M4: a month picked on another dashboard (sessionStorage) is restored and refetched', async () => {
    window.sessionStorage.setItem(MONTH_KEY, 'all');
    const fn = mockFetch(KPIS);
    render(<DashboardPage />);
    await waitFor(() => expect(urls(fn, KPIS_BASE)).toContain(kpisUrl('all')));
    await waitFor(() => expect((screen.getByTestId('overview-month-filter') as HTMLSelectElement).value).toBe('all'));
    await waitFor(() => expect(screen.getByTestId('payout-summary-title')).toHaveTextContent('Payout Summary · All time'));
    expect(new URLSearchParams(window.location.search).get('month')).toBe('all');
  });

  it('OV-M5: an invalid ?month= is not applied silently — current month + a visible notice', async () => {
    window.history.replaceState(null, '', '/admin/dashboard?month=2099-01');
    const fn = mockFetch(KPIS);
    render(<DashboardPage />);
    await screen.findByText('4,321');
    expect(urls(fn, KPIS_BASE)).toEqual([kpisUrl()]);
    expect(screen.getByTestId('month-picker-dropped')).toHaveTextContent('Month “2099-01” can\'t be shown');
  });

  it('OV-M6: Payout Summary — Completed = SUCCESS (not PAID/COMPLETED), Failed = FAILED + REVERSED, Pending = today\'s queue', async () => {
    mockFetch({
      ...KPIS,
      payoutSummary: {
        SUCCESS:  { count: 5, amountPaise: 50_000_000 },
        PAID:     { count: 99, amountPaise: 990_000_000 }, // not a PayoutStatus — must be ignored
        FAILED:   { count: 2, amountPaise: 10_000_000 },
        REVERSED: { count: 1, amountPaise: 5_000_000 },
        PENDING:  { count: 40, amountPaise: 400_000_000 }, // the month's cohort — NOT today's queue
      },
      pendingPayouts: { count: 8, amountPaise: 20_000_000 },
    });
    render(<DashboardPage />);
    const completed = await screen.findByTestId('payout-tile-completed');
    await waitFor(() => expect(completed).toHaveTextContent('₹5.0L'));
    expect(completed).toHaveTextContent('5 txns');
    expect(screen.getByTestId('payout-tile-failed')).toHaveTextContent('₹1.5L');
    expect(screen.getByTestId('payout-tile-failed')).toHaveTextContent('3 txns');
    expect(screen.getByTestId('payout-tile-pending')).toHaveTextContent('₹2.0L');
    expect(screen.getByTestId('payout-tile-pending')).toHaveTextContent('8 txns');
    expect(screen.getByTestId('payout-summary-title')).toHaveTextContent(`Payout Summary · ${monthLabel(CUR)}`);
    expect(screen.getByTestId('payout-summary-subtitle')).toHaveTextContent(`payouts raised in ${monthLabel(CUR)} · pending = today's queue`);
  });

  it('OV-M7: visibility sub-lines follow the month; under All time they show the current month with the monthly note', async () => {
    mockFetch((m) => ({
      ...KPIS,
      pendingVisibility: 10,
      visibility: { month: m === 'all' ? CUR : m, waiting: m === PREV ? 2 : 7, waitingEarlierMonths: 3, needsRetake: 1, waitingOnReps: 1 },
    }));
    render(<DashboardPage />);
    await screen.findByTestId('kpi-visibility-waiting');
    fireEvent.change(screen.getByTestId('overview-month-filter'), { target: { value: PREV } });
    await waitFor(() => expect(screen.getByTestId('kpi-visibility-waiting')).toHaveTextContent(`2 from ${monthLabel(PREV)}`));
    expect(screen.queryByTestId('kpi-visibility-monthly-note')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('overview-month-filter'), { target: { value: 'all' } });
    expect(await screen.findByTestId('kpi-visibility-monthly-note')).toHaveTextContent(
      `Showing ${monthLabel(CUR)} — this card is monthly`,
    );
    expect(screen.getByTestId('kpi-visibility-waiting')).toHaveTextContent(`7 from ${monthLabel(CUR)}`);
    // The big numbers are still snapshots (the ONE strip tag).
    expect(screen.getByTestId('snapshot-tag-kpis')).toBeInTheDocument();
  });

  it('OV-M8: while a month refetch runs the old numbers keep THEIR label + "Updating…"; a failed refetch shows an error, no numbers', async () => {
    let release: (() => void) | null = null;
    const fn = mockFetch(KPIS, { failKpis: (m) => m === 'all' });
    const inner = fn.getMockImplementation()!;
    fn.mockImplementation(async (url: string) => {
      if (String(url).startsWith(KPIS_BASE) && monthOf(String(url)) === PREV) {
        await new Promise<void>((r) => { release = r; });
      }
      return inner(url);
    });
    render(<DashboardPage />);
    await screen.findByText('4,321');
    fireEvent.change(screen.getByTestId('overview-month-filter'), { target: { value: PREV } });
    expect(await screen.findByTestId('overview-refetching')).toHaveTextContent('Updating…');
    // Not yet relabelled as PREV — these are still the current month's numbers.
    expect(screen.getByTestId('payout-summary-title')).toHaveTextContent(`Payout Summary · ${monthLabel(CUR)}`);
    release!();
    await waitFor(() => expect(screen.queryByTestId('overview-refetching')).not.toBeInTheDocument());
    expect(screen.getByTestId('payout-summary-title')).toHaveTextContent(`Payout Summary · ${monthLabel(PREV)}`);

    fireEvent.change(screen.getByTestId('overview-month-filter'), { target: { value: 'all' } });
    expect(await screen.findByTestId('overview-kpis-error')).toBeInTheDocument();
    expect(screen.queryByText('4,321')).not.toBeInTheDocument();
    // The payout tiles never show fabricated zeros without data — a dash, not "₹0.0L / 0 txns".
    for (const k of ['completed', 'pending', 'failed']) {
      const tile = screen.getByTestId(`payout-tile-${k}`);
      expect(tile).not.toHaveTextContent('₹0.0L');
      expect(tile).not.toHaveTextContent('0 txns');
      expect(tile).toHaveTextContent('—');
    }
  });
});
