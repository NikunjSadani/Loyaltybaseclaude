/// <reference types="vitest/globals" />
/**
 * Same-store growth section (Overview) — request wiring, compare toggle, honest states, bridge, breakdown, export.
 * Months are computed relative to `new Date()` (never a hardcoded future date).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import { SameStoreGrowthSection, normaliseSameStore, sharePctOf, SAME_STORE_URL, SAME_STORE_EXPORT_URL } from '../SameStoreGrowthSection';
import { buildBridgeRows } from '../SameStoreBridgeChart';
import { currentIstMonth } from '@/lib/visibility-report';
// Outlet-type display labels: test double (empty map = no overrides ⇒ every existing case stays Deoleo-identical).
vi.mock('@/lib/platform/use-outlet-type-labels', async () =>
  (await import('@/lib/platform/__tests__/outlet-type-labels-test-double')).outletTypeLabelsModule);
import { BAJAJ_OVERRIDES, resetOutletTypeOverrides, setOutletTypeOverrides } from '@/lib/platform/__tests__/outlet-type-labels-test-double';

// recharts' ResponsiveContainer measures 0×0 in jsdom — stub it so the chart mounts quietly.
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div style={{ width: 600, height: 220 }}>{children}</div>,
  };
});

const CUR = currentIstMonth();

const DATA = {
  hasData: true,
  hasKpi: true,
  comparable: true,
  reason: null,
  periods: {
    current: { label: 'November 2026', months: ['2026-11'], readLabel: 'November 2026', shortLabel: 'Nov' },
    previous: { label: 'October 2026', months: ['2026-10'], readLabel: 'October 2026', shortLabel: 'Oct' },
  },
  newOutletCutoff: null,
  newlyOnboarded: null,
  restarted: null,
  asOf: '2026-11-30T00:00:00.000Z',
  kpi: { code: 'SAMT', label: 'Sales', unit: 'INR' },
  definitions: {
    sameStore: 'Same-store = outlets that billed in BOTH periods.',
    flat: 'Flat = within ±2%.',
    growing: 'Growing = up by more than 2%.',
    declining: 'Declining = down by more than 2%.',
    previousTotal: 'Every counted outlet in October 2026.',
    currentTotal: 'Every counted outlet in November 2026.',
    sameStoreChange: 'The change at same stores.',
    new: 'Started billing: an outlet active in November 2026 but not in October 2026.',
    lost: 'A live outlet active in October 2026 but not in November 2026.',
    deactivated: 'A removed outlet active in October 2026 but not in November 2026.',
  },
  totals: { previous: 1_000_000, current: 1_150_000 },
  sameStore: { outlets: 120, previous: 900_000, current: 990_000, growthPct: 10 },
  new: { outlets: 15, value: 160_000 },
  lost: { outlets: 9, value: 60_000 },
  deactivated: { outlets: 4, value: 40_000 },
  notes: [],
  breakdownNotes: ['Outlets that moved type between periods are counted under their type today.'],
  bridge: [
    { key: 'PREVIOUS_TOTAL', label: 'October 2026 total', value: 1_000_000, definitionKey: 'previousTotal', shareOfCurrentPct: 87 },
    { key: 'DEACTIVATED', label: 'Deactivated outlets (4)', value: -40_000, definitionKey: 'deactivated', shareOfCurrentPct: 3.5 },
    { key: 'LOST', label: 'Lost outlets (9)', value: -60_000, definitionKey: 'lost', shareOfCurrentPct: 5.2 },
    { key: 'SAME_STORE_CHANGE', label: 'Same-store change', value: 90_000, definitionKey: 'sameStoreChange', shareOfCurrentPct: 7.8 },
    { key: 'NEW', label: 'Started billing (15)', value: 160_000, definitionKey: 'new', shareOfCurrentPct: 13.9 },
    { key: 'CURRENT_TOTAL', label: 'November 2026 total', value: 1_150_000, definitionKey: 'currentTotal', shareOfCurrentPct: 100 },
  ],
  distribution: { growing: 60, flat: 30, declining: 30 },
  breakdown: {
    outletType: [
      { key: 'RETAIL', label: 'RETAIL', sameStoreOutlets: 100, previous: 700_000, current: 800_000, growthPct: 14.2857, newOutlets: 10, lostOutlets: 5, deactivatedOutlets: 3 },
      { key: 'WHOLESALE', label: 'WHOLESALE', sameStoreOutlets: 20, previous: 200_000, current: 190_000, growthPct: -5, newOutlets: 5, lostOutlets: 4, deactivatedOutlets: 1 },
    ],
    program: [{ key: 'Gold', label: 'Gold', sameStoreOutlets: 120, previous: 900_000, current: 990_000, growthPct: 10, newOutlets: 15, lostOutlets: 9, deactivatedOutlets: 4 }],
    manager: [{ key: 'm1', label: 'Asha ASM', sameStoreOutlets: 70, previous: 500_000, current: 450_000, growthPct: -10, newOutlets: 3, lostOutlets: 2, deactivatedOutlets: 0 }],
  },
};

type Resp = { ok: boolean; status: number; json: () => Promise<unknown> };
const okJson = (data: unknown): Resp => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });

function mockFetch(handler: (url: string) => Resp | Promise<Resp>) {
  const fn = vi.fn(async (url: string) => handler(String(url)));
  vi.stubGlobal('fetch', fn);
  return fn;
}
const calls = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith(SAME_STORE_URL));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetOutletTypeOverrides();
});

describe('SameStoreGrowthSection', () => {
  it('SS1: the request carries every page filter + compare (MoM default); header, headline and as-of render', async () => {
    const fn = mockFetch(() => okJson(DATA));
    render(<SameStoreGrowthSection program="Gold" month="2026-11" outletType="RETAIL" managerId="m1" managerName="Asha ASM" />);
    expect(await screen.findByTestId('same-store-title')).toHaveTextContent('Same-store growth — November 2026 vs October 2026');
    expect(calls(fn)).toEqual([`${SAME_STORE_URL}?compare=MOM&month=2026-11&program=Gold&outletType=RETAIL&managerId=m1`]);
    expect(screen.getByTestId('same-store-growth-pct')).toHaveTextContent('+10.0%');
    expect(screen.getByTestId('same-store-growth-pct')).toHaveAttribute('data-dir', 'up');
    expect(screen.getByTestId('same-store-outlets')).toHaveTextContent('120 outlets billed in both periods');
    expect(screen.getByTestId('same-store-overall-pct')).toHaveTextContent('+15.0%'); // computed from totals
    expect(screen.getByTestId('same-store-totals')).toHaveTextContent('₹11,50,000');
    expect(screen.getByTestId('same-store-subtitle')).toHaveTextContent('Data as of');
    expect(screen.getByRole('button', { name: 'Month on month' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('same-store-download-for')).toHaveTextContent('Program: Gold');
    expect(screen.getByTestId('same-store-download-for')).toHaveTextContent('Manager: Asha ASM (and team)');
  });

  it('SS2: the compare toggle refetches with QOQ / YOY; the old numbers stay dimmed under their labels with "Updating…"', async () => {
    let release: (() => void) | null = null;
    const fn = mockFetch(async (u) => {
      if (u.includes('compare=QOQ')) await new Promise<void>((r) => { release = r; });
      if (u.includes('compare=QOQ')) {
        return okJson({ ...DATA, periods: { current: { label: 'Q3 FY27', months: [] }, previous: { label: 'Q2 FY27', months: [] } } });
      }
      return okJson(DATA);
    });
    render(<SameStoreGrowthSection program="" month={CUR} />);
    await screen.findByTestId('same-store-growth-pct');
    fireEvent.click(screen.getByRole('button', { name: 'Quarter on quarter' }));
    expect(await screen.findByTestId('same-store-refetching')).toHaveTextContent('Updating…');
    // Still the MoM numbers → still the MoM labels (never relabelled before the new data lands).
    expect(screen.getByTestId('same-store-title')).toHaveTextContent('November 2026 vs October 2026');
    expect(screen.getByTestId('same-store-download')).toBeDisabled();
    release!();
    await waitFor(() => expect(screen.getByTestId('same-store-title')).toHaveTextContent('Same-store growth — Q3 FY27 vs Q2 FY27'));
    expect(screen.queryByTestId('same-store-refetching')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Year on year' }));
    await waitFor(() => expect(calls(fn)).toContain(`${SAME_STORE_URL}?compare=YOY&month=${CUR}`));
    expect(calls(fn)).toContain(`${SAME_STORE_URL}?compare=QOQ&month=${CUR}`);
    expect(screen.getByRole('button', { name: 'Year on year' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('SS3: hasData false → only "No sales data for this client yet" (no toggle, numbers or download)', async () => {
    mockFetch(() => okJson({ hasData: false, hasKpi: true, comparable: true, reason: null }));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    expect(await screen.findByTestId('same-store-no-data')).toHaveTextContent('No sales data for this client yet');
    expect(screen.queryByTestId('same-store-compare')).not.toBeInTheDocument();
    expect(screen.queryByTestId('same-store-headline')).not.toBeInTheDocument();
    expect(screen.queryByTestId('same-store-download')).not.toBeInTheDocument();
  });

  it('SS4: comparable false → the reason, no numbers; the toggle stays so another comparison can be picked', async () => {
    mockFetch(() => okJson({ ...DATA, comparable: false, reason: 'Sales data starts in October 2026, so there is no previous year to compare.' }));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    expect(await screen.findByTestId('same-store-not-comparable')).toHaveTextContent('no previous year to compare');
    expect(screen.queryByTestId('same-store-headline')).not.toBeInTheDocument();
    expect(screen.queryByTestId('same-store-bridge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('same-store-download')).not.toBeInTheDocument();
    expect(screen.getByTestId('same-store-compare')).toBeInTheDocument();
  });

  it('SS4b: NO_KPI (hasKpi false, comparable false) → the reason (NOT "No sales data"), toggle kept — even when hasData is true or false', async () => {
    const reason = 'No KPI is enabled for this client, so sales growth can’t be measured.';
    for (const hasData of [true, false]) {
      mockFetch(() => okJson({ hasData, hasKpi: false, comparable: false, reasonCode: 'NO_KPI', reason, kpi: null }));
      const { unmount } = render(<SameStoreGrowthSection program="" month={CUR} />);
      expect(await screen.findByTestId('same-store-not-comparable')).toHaveTextContent(reason);
      expect(screen.queryByTestId('same-store-no-data')).not.toBeInTheDocument();
      expect(screen.getByTestId('same-store-compare')).toBeInTheDocument();
      expect(screen.queryByTestId('same-store-headline')).not.toBeInTheDocument();
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it('SS4c: growthPct null (previous ≤ 0) → "—" with the signed ₹ change, in the headline and in rows', async () => {
    mockFetch(() => okJson({
      ...DATA,
      sameStore: { outlets: 2, previous: -5_000, current: 12_000, change: 17_000, growthPct: null },
      breakdown: {
        ...DATA.breakdown,
        outletType: [{ key: 'RETAIL', label: 'RETAIL', sameStoreOutlets: 2, previous: 0, current: 3_000, change: 3_000, growthPct: null, newOutlets: 0, lostOutlets: 0, deactivatedOutlets: 0 }],
      },
    }));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    const pct = await screen.findByTestId('same-store-growth-pct');
    expect(pct).toHaveTextContent('—');
    expect(pct).toHaveTextContent('(+₹17,000)');
    expect(pct).not.toHaveTextContent('%');
    expect(pct).toHaveAttribute('data-dir', 'up');
    const row = within(screen.getByTestId('same-store-breakdown')).getByRole('rowheader', { name: 'RETAIL' }).closest('tr')!;
    expect(row).toHaveTextContent('—');
    expect(row).toHaveTextContent('(+₹3,000)');
  });

  it('SS4d: a growth that rounds to 0.0% keeps the real sign of the change; exactly 0 → "no change"', async () => {
    mockFetch(() => okJson({
      ...DATA,
      sameStore: { outlets: 120, previous: 900_000, current: 900_010, change: 10, growthPct: 0.0011 },
      totals: { previous: 1_000_000, current: 999_990, change: -10, growthPct: -0.001 },
      breakdown: {
        ...DATA.breakdown,
        outletType: [{ key: 'RETAIL', label: 'RETAIL', sameStoreOutlets: 1, previous: 500, current: 500, change: 0, growthPct: 0, newOutlets: 0, lostOutlets: 0, deactivatedOutlets: 0 }],
      },
    }));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    const ss = await screen.findByTestId('same-store-growth-pct');
    expect(ss).toHaveTextContent('▲ +0.0%');
    expect(ss).toHaveAttribute('data-dir', 'up');
    expect(screen.getByTestId('same-store-overall-pct')).toHaveTextContent('▼ −0.0%');
    expect(screen.getByTestId('same-store-overall-pct')).toHaveAttribute('data-dir', 'down');
    const row = within(screen.getByTestId('same-store-breakdown')).getByRole('rowheader', { name: 'RETAIL' }).closest('tr')!;
    expect(row).toHaveTextContent('no change');
  });

  it('SS5: bridge — every step with its exact ₹ (Indian grouping) and sign', async () => {
    mockFetch(() => okJson(DATA));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    const list = await screen.findByTestId('same-store-bridge-list');
    expect(within(list).getByTestId('same-store-bridge-PREVIOUS_TOTAL')).toHaveTextContent('October 2026 total: ₹10,00,000');
    expect(within(list).getByTestId('same-store-bridge-LOST')).toHaveTextContent('Lost outlets (9): −₹60,000');
    expect(within(list).getByTestId('same-store-bridge-DEACTIVATED')).toHaveTextContent('Deactivated outlets (4): −₹40,000');
    // Order: previous → deactivated → lost → same-store change → new → current.
    expect(within(list).getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))).toEqual([
      'same-store-bridge-PREVIOUS_TOTAL', 'same-store-bridge-DEACTIVATED', 'same-store-bridge-LOST',
      'same-store-bridge-SAME_STORE_CHANGE', 'same-store-bridge-NEW', 'same-store-bridge-CURRENT_TOTAL',
    ]);
    expect(within(list).getByTestId('same-store-bridge-SAME_STORE_CHANGE')).toHaveTextContent('Same-store change: +₹90,000');
    expect(within(list).getByTestId('same-store-bridge-NEW')).toHaveTextContent('Started billing (15): +₹1,60,000');
    expect(within(list).getByTestId('same-store-bridge-CURRENT_TOTAL')).toHaveTextContent('November 2026 total: ₹11,50,000');
  });

  it('SS5b: buildBridgeRows — running totals; a decrease sits at the lower end; unsigned "lost" is still a decrease', () => {
    const d = normaliseSameStore({ ...DATA, bridge: DATA.bridge.map((s) => (s.key === 'LOST' ? { ...s, value: 60_000 } : s)) })!;
    const rows = buildBridgeRows(d.bridge, 'INR');
    expect(rows.map((r) => [r.key, r.base, r.size, r.dir])).toEqual([
      ['PREVIOUS_TOTAL', 0, 1_000_000, 'total'],
      ['DEACTIVATED', 960_000, 40_000, 'down'],
      ['LOST', 900_000, 60_000, 'down'],
      ['SAME_STORE_CHANGE', 900_000, 90_000, 'up'],
      ['NEW', 990_000, 160_000, 'up'],
      ['CURRENT_TOTAL', 0, 1_150_000, 'total'],
    ]);
    // No bridge from the API → derived from the headline figures (same identity).
    const derived = buildBridgeRows(normaliseSameStore({ ...DATA, bridge: undefined })!.bridge, 'INR');
    expect(derived.map((r) => r.display)).toEqual(['₹10,00,000', '−₹40,000', '−₹60,000', '+₹90,000', '+₹1,60,000', '₹11,50,000']);
  });

  it('SS6: distribution counts + shares, and New / Lost / Deactivated', async () => {
    mockFetch(() => okJson(DATA));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    expect(await screen.findByTestId('same-store-dist-growing')).toHaveTextContent('60 outlets');
    expect(screen.getByTestId('same-store-dist-growing')).toHaveTextContent('50% of same-store');
    expect(screen.getByTestId('same-store-dist-flat')).toHaveTextContent('Flat (±2%)');
    expect(screen.getByTestId('same-store-dist-declining')).toHaveTextContent('25% of same-store');
    expect(screen.getByTestId('same-store-dist-new')).toHaveTextContent('Started billing');
    expect(screen.getByTestId('same-store-dist-new')).toHaveTextContent('15 outlets');
    expect(screen.getByTestId('same-store-dist-lost-sub')).toHaveTextContent('₹60,000 in October 2026 (still live)');
    expect(screen.getByTestId('same-store-dist-lost')).toHaveTextContent('9 outlets');
    expect(screen.getByTestId('same-store-dist-deactivated')).toHaveTextContent('4 outlets');
    expect(screen.getByTestId('same-store-dist-deactivated')).toHaveTextContent('₹40,000');
  });

  it('SS7: breakdown switches Outlet type → Program → Manager', async () => {
    mockFetch(() => okJson(DATA));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    const table = await screen.findByTestId('same-store-breakdown');
    expect(within(table).getAllByTestId('same-store-breakdown-row')).toHaveLength(2);
    expect(within(table).getByRole('columnheader', { name: 'Outlet type' })).toBeInTheDocument();
    const retail = within(table).getByRole('rowheader', { name: 'RETAIL' }).closest('tr')!;
    expect(retail).toHaveTextContent('100');
    expect(retail).toHaveTextContent('₹8,00,000');
    expect(retail).toHaveTextContent('+14.3%');
    expect(within(table).getByRole('columnheader', { name: 'Deactivated' })).toBeInTheDocument();
    const cells = within(retail).getAllByRole('cell').map((c) => c.textContent);
    expect(cells.slice(-3)).toEqual(['10', '5', '3']); // Started billing, Lost, Deactivated
    expect(within(table).getByRole('columnheader', { name: 'Started billing' })).toBeInTheDocument();
    expect(within(table).queryByRole('columnheader', { name: 'Newly onboarded' })).not.toBeInTheDocument();
    expect(screen.getByTestId('same-store-breakdown-notes')).toHaveTextContent('counted under their type today');
    const select = screen.getByRole('combobox', { name: 'Break down by' });
    fireEvent.change(select, { target: { value: 'program' } });
    expect(within(table).getByRole('columnheader', { name: 'Program' })).toBeInTheDocument();
    expect(within(table).getByRole('rowheader', { name: 'Gold' })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'manager' } });
    const mgr = within(table).getByRole('rowheader', { name: 'Asha ASM' }).closest('tr')!;
    expect(mgr).toHaveTextContent('−10.0%');
  });

  it('SS8: error → alert with Retry (no numbers); Retry refetches and recovers', async () => {
    let fail = true;
    const fn = mockFetch(() => (fail ? { ok: false, status: 500, json: async () => ({ error: 'Database timeout' }) } : okJson(DATA)));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    expect(await screen.findByTestId('same-store-error')).toHaveTextContent('Couldn\'t load same-store growth — Database timeout');
    expect(screen.queryByTestId('same-store-headline')).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByTestId('same-store-retry'));
    expect(await screen.findByTestId('same-store-headline')).toBeInTheDocument();
    expect(calls(fn)).toHaveLength(2);
  });

  it('SS9: a failed refetch for a new selection never leaves the old numbers on screen', async () => {
    mockFetch((u) => (u.includes('outletType=WHOLESALE') ? { ok: false, status: 500, json: async () => ({}) } : okJson(DATA)));
    const { rerender } = render(<SameStoreGrowthSection program="" month={CUR} />);
    await screen.findByTestId('same-store-headline');
    rerender(<SameStoreGrowthSection program="" month={CUR} outletType="WHOLESALE" />);
    expect(await screen.findByTestId('same-store-error')).toBeInTheDocument();
    expect(screen.queryByTestId('same-store-headline')).not.toBeInTheDocument();
  });

  it('SS10: an older API (404, or a body without hasData) → the section is hidden, no crash', async () => {
    mockFetch(() => ({ ok: false, status: 404, json: async () => ({}) }));
    const { unmount } = render(<SameStoreGrowthSection program="" month={CUR} />);
    await waitFor(() => expect(screen.queryByTestId('same-store-growth')).not.toBeInTheDocument());
    unmount();
    mockFetch(() => okJson({ something: 'else' }));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    await waitFor(() => expect(screen.queryByTestId('same-store-growth')).not.toBeInTheDocument());
  });

  it('SS11: "How this is calculated" shows the definitions; Download uses the export URL with the same params', async () => {
    const fn = mockFetch((u) => (u.startsWith(SAME_STORE_EXPORT_URL) ? { ok: false, status: 400, json: async () => ({ error: 'Unknown export' }) } as Resp : okJson(DATA)));
    render(<SameStoreGrowthSection program="Gold" month="2026-11" outletType="RETAIL" />);
    const defs = await screen.findByTestId('same-store-definitions');
    expect(within(defs).getByText('How this is calculated')).toBeInTheDocument();
    expect(defs).toHaveTextContent('Same-store = outlets that billed in BOTH periods.');
    fireEvent.click(screen.getByRole('button', { name: /Download outlet list \(Excel\)/ }));
    await waitFor(() => expect(fn.mock.calls.map((c) => String(c[0]))).toContain(
      `${SAME_STORE_EXPORT_URL}?compare=MOM&month=2026-11&program=Gold&outletType=RETAIL`,
    ));
  });

  it('SS13b: an older API without kycScope → no approved-only claim', async () => {
    mockFetch(() => okJson({ ...DATA }));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    expect(await screen.findByTestId('same-store-title')).toBeInTheDocument();
    expect(screen.queryByTestId('same-store-kyc-note')).not.toBeInTheDocument();
  });

  it('SS13: outlets left out of the figures are called out (never silently dropped); a like-for-like partial month says so', async () => {
    mockFetch(() => okJson({
      ...DATA,
      kycScope: 'APPROVED',
      periods: {
        current: { label: 'December 2026 (to day 5)', months: ['2026-12'], partial: { month: '2026-12', toDay: 5 } },
        previous: { label: 'November 2026 (to day 5)', months: ['2026-11'], partial: { month: '2026-11', toDay: 5 } },
      },
      notes: ['December is in progress: both periods are read up to day 5.'],
      notCounted: {
        notInOutletMaster: { outlets: 3, previous: 10, current: 20 },
        outsideKpiScope: { outlets: 0, previous: 0, current: 0 },
        notInDayData: { outlets: 2, previous: 4_000, current: 1_000 },
        kycNotApproved: { outlets: 1_290, previous: 50_000, current: 40_000 },
        netNegative: { outlets: 1, previous: 0, current: 0 }, // removed from the contract — must not be shown
      },
    }));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    const note = await screen.findByTestId('same-store-not-counted');
    expect(note).toHaveTextContent('3 outlet codes in the sales data are not in the outlet list');
    expect(note).toHaveTextContent('December is in progress: both periods are read up to day 5.');
    expect(screen.getByTestId('same-store-not-counted-notInDayData')).toHaveTextContent('2 removed outlets are not in the day-by-day data');
    // Owner 2026-12-09: approved-KYC outlets only — the scope note + the excluded count.
    expect(screen.getByTestId('same-store-kyc-note')).toHaveTextContent('Approved-KYC outlets only');
    expect(screen.getByTestId('same-store-not-counted-kycNotApproved')).toHaveTextContent(
      '1,290 outlets with KYC not yet approved have sales in either period and are not counted (removed outlets included)',
    );
    expect(note).not.toHaveTextContent('returns above sales');
    expect(screen.queryByTestId('same-store-not-counted-netNegative')).not.toBeInTheDocument();
    expect(screen.queryByTestId('same-store-not-counted-outsideKpiScope')).not.toBeInTheDocument();
    expect(screen.getByTestId('same-store-partial')).toHaveTextContent('up to day 5 in both periods');
  });

  it('SS12: waits for the page program / month to be ready before fetching', async () => {
    const fn = mockFetch(() => okJson(DATA));
    const { rerender } = render(<SameStoreGrowthSection program="" month={CUR} programReady={false} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls(fn)).toHaveLength(0);
    rerender(<SameStoreGrowthSection program="" month={CUR} programReady />);
    await waitFor(() => expect(calls(fn)).toHaveLength(1));
  });
  it('SS14: every bridge step + direction card shows its backend definition on hover, keyboard focus and tap (Escape closes)', async () => {
    mockFetch(() => okJson(DATA));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    const lost = await screen.findByTestId('same-store-bridge-LOST-def');
    const tip = screen.getByTestId('same-store-bridge-LOST-def-tip');
    expect(tip).toHaveAttribute('role', 'tooltip');
    expect(lost).toHaveAttribute('aria-describedby', tip.id); // read with the control even while hidden
    expect(tip).toHaveTextContent('A live outlet active in October 2026 but not in November 2026.');
    expect(tip).not.toBeVisible();
    // hover
    fireEvent.mouseEnter(lost.parentElement!);
    expect(tip).toBeVisible();
    fireEvent.mouseLeave(lost.parentElement!);
    expect(tip).not.toBeVisible();
    // keyboard focus → Escape
    fireEvent.focus(lost);
    expect(tip).toBeVisible();
    fireEvent.keyDown(lost, { key: 'Escape' });
    expect(tip).not.toBeVisible();
    // tap pins it open (survives blur / mouse leave) until tapped again
    fireEvent.click(lost);
    fireEvent.blur(lost);
    fireEvent.mouseLeave(lost.parentElement!);
    expect(tip).toBeVisible();
    fireEvent.click(lost);
    expect(tip).not.toBeVisible();
    // every step + card is a button with a definition
    for (const k of ['PREVIOUS_TOTAL', 'DEACTIVATED', 'SAME_STORE_CHANGE', 'NEW', 'CURRENT_TOTAL']) {
      expect(screen.getByTestId(`same-store-bridge-${k}-def`).tagName).toBe('BUTTON');
    }
    const card = screen.getByTestId('same-store-dist-new-def');
    fireEvent.focus(card);
    expect(screen.getByTestId('same-store-dist-new-def-tip')).toBeVisible();
    expect(screen.getByTestId('same-store-dist-new-def-tip')).toHaveTextContent('Started billing: an outlet active in November 2026 but not in October 2026.');
    for (const k of ['growing', 'flat', 'declining', 'lost', 'deactivated']) {
      expect(screen.getByTestId(`same-store-dist-${k}-def`)).toHaveAccessibleDescription();
    }
  });

  it('SS15: each step shows its share of the CURRENT period sales; the current total = 100%; total ≤ 0 → "—"', async () => {
    mockFetch(() => okJson(DATA));
    const { unmount } = render(<SameStoreGrowthSection program="" month={CUR} />);
    expect(await screen.findByTestId('same-store-bridge-LOST-share')).toHaveTextContent('· 5.2% of Nov sales');
    expect(screen.getByTestId('same-store-bridge-CURRENT_TOTAL-share')).toHaveTextContent('· 100.0% of Nov sales');
    expect(screen.getByTestId('same-store-bridge-PREVIOUS_TOTAL')).toHaveTextContent('October 2026 total: ₹10,00,000 · 87.0% of Nov sales');
    unmount();
    vi.unstubAllGlobals();
    // A current total ≤ 0 → no share (the backend sends null).
    mockFetch(() => okJson({
      ...DATA,
      totals: { previous: 100, current: -50 },
      bridge: DATA.bridge.map((b) => ({ ...b, shareOfCurrentPct: null })),
    }));
    const r2 = render(<SameStoreGrowthSection program="" month={CUR} />);
    const share = await screen.findByTestId('same-store-bridge-LOST-share');
    expect(share).toHaveTextContent('—');
    expect(share).not.toHaveTextContent('%');
    expect(share).toHaveTextContent('no share');
    r2.unmount();
    vi.unstubAllGlobals();
    // An API that sends no share → the same rule on screen (|value| ÷ current, 1 dp).
    mockFetch(() => okJson({ ...DATA, bridge: DATA.bridge.map(({ shareOfCurrentPct: _s, ...b }) => b) }));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    expect(await screen.findByTestId('same-store-bridge-NEW-share')).toHaveTextContent('13.9% of Nov sales');
    expect(sharePctOf(-3_797_625, 1_898_812.5)).toBe(200);
    expect(sharePctOf(5, 0)).toBeNull();
  });

  it('SS16: with a new-outlet cut-off — Newly onboarded / Restarted cards, bridge steps and breakdown columns', async () => {
    mockFetch(() => okJson({
      ...DATA,
      newOutletCutoff: '2026-05-01',
      newlyOnboarded: { outlets: 6, value: 100_000 },
      restarted: { outlets: 9, value: 60_000, noApprovalDate: 2 },
      definitions: {
        ...DATA.definitions,
        newlyOnboarded: 'Started billing AND KYC first approved on or after 1 May 2026.',
        restarted: 'Started billing but KYC approved before 1 May 2026 (2 outlets with no approval date).',
      },
      bridge: [
        ...DATA.bridge.slice(0, 4),
        { key: 'NEW_ONBOARDED', label: 'Newly onboarded (6)', value: 100_000, definitionKey: 'newlyOnboarded', shareOfCurrentPct: 8.7 },
        { key: 'RESTARTED', label: 'Restarted outlets (9)', value: 60_000, definitionKey: 'restarted', shareOfCurrentPct: 5.2 },
        DATA.bridge[5],
      ],
      breakdown: {
        ...DATA.breakdown,
        outletType: [{ ...DATA.breakdown.outletType[0], newlyOnboardedOutlets: 4, restartedOutlets: 6 }],
      },
    }));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    expect(await screen.findByTestId('same-store-dist-newlyOnboarded')).toHaveTextContent('Newly onboarded');
    expect(screen.getByTestId('same-store-dist-newlyOnboarded')).toHaveTextContent('6 outlets');
    expect(screen.getByTestId('same-store-dist-restarted')).toHaveTextContent('9 outlets');
    expect(screen.getByTestId('same-store-dist-restarted-sub')).toHaveTextContent('₹60,000 in November 2026 · 2 with no approval date');
    expect(screen.queryByTestId('same-store-dist-new')).not.toBeInTheDocument();
    fireEvent.mouseEnter(screen.getByTestId('same-store-dist-restarted-def').parentElement!);
    expect(screen.getByTestId('same-store-dist-restarted-def-tip')).toBeVisible();
    expect(screen.getByTestId('same-store-dist-restarted-def-tip')).toHaveTextContent('before 1 May 2026');
    const list = screen.getByTestId('same-store-bridge-list');
    expect(within(list).getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))).toEqual([
      'same-store-bridge-PREVIOUS_TOTAL', 'same-store-bridge-DEACTIVATED', 'same-store-bridge-LOST',
      'same-store-bridge-SAME_STORE_CHANGE', 'same-store-bridge-NEW_ONBOARDED', 'same-store-bridge-RESTARTED', 'same-store-bridge-CURRENT_TOTAL',
    ]);
    expect(within(list).getByTestId('same-store-bridge-NEW_ONBOARDED')).toHaveTextContent('Newly onboarded (6): +₹1,00,000 · 8.7% of Nov sales');
    expect(screen.getByTestId('same-store-bridge-NEW_ONBOARDED-def')).toHaveAccessibleDescription('Started billing AND KYC first approved on or after 1 May 2026.');
    const table = screen.getByTestId('same-store-breakdown');
    expect(within(table).getByRole('columnheader', { name: 'Newly onboarded' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Restarted' })).toBeInTheDocument();
    expect(within(table).queryByRole('columnheader', { name: 'Started billing' })).not.toBeInTheDocument();
    const retail = within(table).getByRole('rowheader', { name: 'RETAIL' }).closest('tr')!;
    expect(within(retail).getAllByRole('cell').map((c) => c.textContent).slice(-4)).toEqual(['4', '6', '5', '3']);
  });

  it('SS17: a half-sent split (cut-off without the parts) is never shown — one "Started billing" card', async () => {
    mockFetch(() => okJson({ ...DATA, newOutletCutoff: '2026-05-01', newlyOnboarded: null, restarted: null }));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    expect(await screen.findByTestId('same-store-dist-new')).toHaveTextContent('Started billing');
    expect(screen.queryByTestId('same-store-dist-newlyOnboarded')).not.toBeInTheDocument();
  });

  it('SS18: month in progress — subtitles say "in 1–5 Nov 2026" (not the whole month), shares say "of 1–5 Dec sales"', async () => {
    mockFetch(() => okJson({
      ...DATA,
      periods: {
        current: { label: 'December 2026', months: ['2026-12'], partial: { month: '2026-12', toDay: 5 }, readLabel: '1–5 Dec 2026', shortLabel: '1–5 Dec' },
        previous: { label: 'November 2026', months: ['2026-11'], partial: { month: '2026-11', toDay: 5 }, readLabel: '1–5 Nov 2026', shortLabel: '1–5 Nov' },
      },
      definitions: { ...DATA.definitions, period: 'December 2026 is still in progress, so both periods are read only up to the same day: 1–5 Nov 2026 vs 1–5 Dec 2026.' },
    }));
    render(<SameStoreGrowthSection program="" month={CUR} />);
    expect(await screen.findByTestId('same-store-dist-lost-sub')).toHaveTextContent('₹60,000 in 1–5 Nov 2026 (still live)');
    expect(screen.getByTestId('same-store-dist-lost-sub')).not.toHaveTextContent('November 2026 (');
    expect(screen.getByTestId('same-store-dist-deactivated-sub')).toHaveTextContent('₹40,000 in 1–5 Nov 2026 (removed from the program)');
    expect(screen.getByTestId('same-store-dist-new-sub')).toHaveTextContent('in 1–5 Dec 2026');
    expect(screen.getByTestId('same-store-bridge-LOST-share')).toHaveTextContent('5.2% of 1–5 Dec sales');
    expect(screen.getByTestId('same-store-partial')).toHaveTextContent('(1–5 Nov 2026 vs 1–5 Dec 2026)');
    expect(screen.getByTestId('same-store-definitions')).toHaveTextContent('1–5 Nov 2026 vs 1–5 Dec 2026');
  });
});

describe('SameStoreGrowthSection — tenant outlet-type labels (owner 2026-12-16)', () => {
  const TYPED = {
    ...DATA,
    breakdown: {
      ...DATA.breakdown,
      outletType: [
        { ...DATA.breakdown.outletType[0], key: 'SSS', label: 'SSS' },
        { ...DATA.breakdown.outletType[1], key: 'WHOLESALER', label: 'WHOLESALER' },
        { ...DATA.breakdown.outletType[1], key: '', label: 'No outlet type' },
      ],
    },
  };

  it('SS-OTL1 (Bajaj): breakdown rows + the "For:" filter text show RLP / BSC; "No outlet type" untouched', async () => {
    setOutletTypeOverrides(BAJAJ_OVERRIDES);
    mockFetch(() => okJson(TYPED));
    render(<SameStoreGrowthSection program="" month={CUR} outletType="WHOLESALER" />);
    const table = await screen.findByTestId('same-store-breakdown');
    expect(within(table).getByRole('rowheader', { name: 'RLP' })).toBeInTheDocument();
    expect(within(table).getByRole('rowheader', { name: 'BSC' })).toBeInTheDocument();
    expect(within(table).getByRole('rowheader', { name: 'No outlet type' })).toBeInTheDocument();
    expect(screen.getByTestId('same-store-download-for')).toHaveTextContent('Outlet type: BSC');
  });

  it('SS-OTL2 (no overrides): the API labels + raw code, unchanged', async () => {
    mockFetch(() => okJson(TYPED));
    render(<SameStoreGrowthSection program="" month={CUR} outletType="WHOLESALER" />);
    const table = await screen.findByTestId('same-store-breakdown');
    expect(within(table).getByRole('rowheader', { name: 'SSS' })).toBeInTheDocument();
    expect(within(table).getByRole('rowheader', { name: 'WHOLESALER' })).toBeInTheDocument();
    expect(screen.getByTestId('same-store-download-for')).toHaveTextContent('Outlet type: WHOLESALER');
  });
});
