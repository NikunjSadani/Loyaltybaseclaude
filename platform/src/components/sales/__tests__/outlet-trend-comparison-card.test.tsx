/// <reference types="vitest/globals" />
/**
 * OutletTrendComparisonCard — the Bajaj single-outlet "Trend Comparison" card that REPLACES the
 * historical Target-vs-Achievement graph on the outlet-detail page.
 *
 * OT1: buckets derived correctly from a chronological trend series (pure deriveOutletTrendBuckets).
 * OT2: null % when a month has no target (target 0 → pct null).
 * OT3: renders the three column headers + the Achievement / Target / % achievement rows with
 *      the ₹ values and the per-bucket percentages.
 * OT4: the % achievement cells are colour-coded (≥100 emerald, ≥80 amber, …).
 * OT5: the card self-hides (renders null) when the outlet has no target this month.
 * OT6: empty state when the outlet has a target but no trend history.
 * OT7: the KPI dropdown lists the outlet-targets KPI columns and defaults to the primary ('').
 *
 * Run: npx vitest run src/components/sales/__tests__/outlet-trend-comparison-card.test.tsx
 */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { OutletTrendComparisonCard, deriveOutletTrendBuckets } from '../OutletTrendComparisonCard';

// A 6-month chronological series (oldest → newest). Pcts: 50/60/70/80/90/110.
const TREND = [
  { month: '2026-04', target: 100000, achieved: 50000 },
  { month: '2026-05', target: 100000, achieved: 60000 },
  { month: '2026-06', target: 100000, achieved: 70000 },
  { month: '2026-07', target: 100000, achieved: 80000 },
  { month: '2026-08', target: 200000, achieved: 180000 },
  { month: '2026-09', target: 200000, achieved: 220000 },
];

const TARGET_TREND_RESPONSE = {
  success: true,
  data: { kpiCode: 'PRIMARY', kpiName: 'Primary Sales', unit: 'INR', rollup: 'SUM', trend: TREND },
};

// outlet-targets: a row for OUT1 with a target this month → the card's show/hide gate passes.
const OUTLET_TARGETS = {
  success: true,
  data: {
    kpiColumns: [
      { code: 'PRIMARY', name: 'Primary Sales', unit: 'INR', isPrimary: true },
      { code: 'VOL', name: 'Volume', unit: 'Litre', isPrimary: false },
    ],
    rows: [{ outletCode: 'OUT1', kpis: { PRIMARY: { target: 200000, achieved: 220000, pace: null } } }],
  },
};

function mockOk(body: unknown) {
  return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation((url: string) => {
    if (typeof url === 'string' && url.includes('/api/sales/outlet-targets')) return mockOk(OUTLET_TARGETS);
    if (typeof url === 'string' && url.includes('/api/sales/target-trend')) return mockOk(TARGET_TREND_RESPONSE);
    return mockOk({ success: true, data: {} });
  });
});

describe('audit 2026-12-16 — the outlet card\'s 3-mo footnote gives a per-month reason', () => {
  const withTrend = (trend: unknown[]) => fetchMock.mockImplementation((url: string) => {
    if (url.includes('/api/sales/outlet-targets')) return mockOk(OUTLET_TARGETS);
    if (url.includes('/api/sales/target-trend')) return mockOk({ success: true, data: { kpiCode: 'PRIMARY', kpiName: 'Primary Sales', unit: 'INR', rollup: 'SUM', trend } });
    return mockOk({ success: true, data: {} });
  });

  it('a month with no target + the current month with a target but no sales yet → each says why', async () => {
    withTrend([
      { month: '2026-07', target: 100, achieved: 80 },
      { month: '2026-08', target: 0, achieved: 50 },
      { month: '2026-09', target: 100, achieved: null },
    ]);
    render(<OutletTrendComparisonCard outletCode="OUT1" />);
    expect((await screen.findByTestId('otc-3mo-note')).textContent).toBe(
      '3-mo avg = average per month over Jul–Sep (includes this month) · only Jul counted (Aug: no target; Sep: no sales against target yet)',
    );
  });

  it('no sales against a target anywhere → no "counted" claim next to "No sales yet"', async () => {
    withTrend([
      { month: '2026-07', target: 100, achieved: null },
      { month: '2026-08', target: 0, achieved: null },
      { month: '2026-09', target: 100, achieved: null },
    ]);
    render(<OutletTrendComparisonCard outletCode="OUT1" />);
    const note = (await screen.findByTestId('otc-3mo-note')).textContent;
    expect(note).toBe('3-mo avg = average per month over Jul–Sep (includes this month) · no sales yet — target averaged over Jul, Sep (Aug: no target)');
    expect(note).not.toContain('counted');
  });
});

describe('round-7 #6 — OutletTrendComparisonCard cell', () => {
  it('target present + no data → "No sales yet" (not "—")', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/outlet-targets')) return mockOk(OUTLET_TARGETS);
      if (url.includes('/api/sales/target-trend')) return mockOk({ success: true, data: { kpiCode: 'PRIMARY', kpiName: 'Primary Sales', unit: 'INR', rollup: 'SUM', trend: [
        { month: '2026-08', target: 100, achieved: 80 },
        { month: '2026-09', target: 100, achieved: null },
      ] } });
      return mockOk({ success: true, data: {} });
    });
    render(<OutletTrendComparisonCard outletCode="OUT1" />);
    expect(await screen.findByTestId('otc-no-sales-current')).toHaveTextContent('No sales yet');
  });
});

describe('deriveOutletTrendBuckets', () => {
  it('round-5 #6: a month with NO sales data (achieved null) is "—", never a 0 / 0%', () => {
    const b = deriveOutletTrendBuckets([
      { month: '2026-01', target: 100, achieved: 80 },
      { month: '2026-02', target: 100, achieved: null },
    ] as never);
    expect(b.current).toEqual({ achieved: null, target: 100, pct: null });
    expect(b.last3Months.achieved).toBe(80); // mean over months WITH data only
    expect(b.last3Months.target).toBe(100);
  });
  it('round-6 #5: 3-month achievement + target averaged over the SAME months (target AND data)', () => {
    const b = deriveOutletTrendBuckets([
      { month: '2026-01', target: 100, achieved: 80 },
      { month: '2026-02', target: 300, achieved: null },  // no data → excluded from BOTH means
      { month: '2026-03', target: 0, achieved: 50 },      // no target → excluded from BOTH means
    ] as never);
    expect(b.last3Months).toMatchObject({ achieved: 80, target: 100 });
    const none = deriveOutletTrendBuckets([{ month: '2026-01', target: 100, achieved: null }] as never);
    // round-9 #5: no month has both → the target falls back to the TARGETED months' mean ("No sales yet · target X").
    expect(none.last3Months).toMatchObject({ achieved: null, target: 100, pct: null });
    const twoTargeted = deriveOutletTrendBuckets([
      { month: '2026-01', target: 100, achieved: null },
      { month: '2026-02', target: 300, achieved: null },
      { month: '2026-03', target: 0, achieved: null },
    ] as never);
    expect(twoTargeted.last3Months).toMatchObject({ achieved: null, target: 200, pct: null });
    const noTarget = deriveOutletTrendBuckets([{ month: '2026-01', target: 0, achieved: null }] as never);
    expect(noTarget.last3Months).toMatchObject({ achieved: null, target: null, pct: null });
  });

  it('round-10 F1: the 3-month % is the SHOWN pair floored % — never a mean of monthly %s', () => {
    // (2000/1000, 5/10): avg 1002.5 / avg 505 = 198.5% → met, 198 (a mean of 200% and 50% would say 125).
    const met = deriveOutletTrendBuckets([
      { month: '2026-01', target: 1000, achieved: 2000 },
      { month: '2026-02', target: 10, achieved: 5 },
    ] as never);
    expect(met.last3Months).toMatchObject({ achieved: 1002.5, target: 505, pct: 198 });
    // (0/1000, 300/100): avg 150 / avg 550 = 27.27% → 27 (a mean of 0% and 300% would say 150).
    const short = deriveOutletTrendBuckets([
      { month: '2026-01', target: 1000, achieved: 0 },
      { month: '2026-02', target: 100, achieved: 300 },
    ] as never);
    expect(short.last3Months).toMatchObject({ achieved: 150, target: 550, pct: 27 });
    // No month with both → no pair, no %.
    expect(deriveOutletTrendBuckets([{ month: '2026-01', target: 100, achieved: null }] as never).last3Months.pct).toBeNull();
  });

  it('re-audit sweep: the 3-month % is FLOORED, never 100 while the pair is short', () => {
    const b = deriveOutletTrendBuckets([
      { month: '2026-01', target: 100, achieved: 100 },
      { month: '2026-02', target: 100, achieved: 100 },
      { month: '2026-03', target: 100, achieved: 99.9 },
    ] as never);
    expect(b.current.pct).toBe(99);
    expect(b.last3Months.pct).toBe(99); // pair 99.97/100 → 99, never rounded to 100
  });

  it('OT1: current = last month, lastMonth = second-to-last, last3Months = mean of last 3', () => {
    const b = deriveOutletTrendBuckets(TREND);
    expect(b.current).toEqual({ achieved: 220000, target: 200000, pct: 110 });
    expect(b.lastMonth).toEqual({ achieved: 180000, target: 200000, pct: 90 });
    // mean achieved (80k+180k+220k)/3 = 160000; mean target (100k+200k+200k)/3 = 166666.67;
    // round-10 F1: the % is the pair's own floored % on the EXACT averages — 160000 / 166666.67 = 96% (round-11:
    // float-noise tolerance only), never a mean of monthly %s (93).
    expect(b.last3Months.achieved).toBe(160000);
    expect(Math.round(b.last3Months.target as number)).toBe(166667);
    expect(b.last3Months.pct).toBe(96);
  });

  it('OT2: a month with no target yields a null % (and is excluded from the 3-month mean pct)', () => {
    const series = [
      { month: '2026-07', target: 0, achieved: 5000 },      // no target → pct null
      { month: '2026-08', target: 100000, achieved: 80000 }, // 80%
      { month: '2026-09', target: 100000, achieved: 90000 }, // 90%
    ];
    const b = deriveOutletTrendBuckets(series);
    expect(b.current.pct).toBe(90);
    expect(b.lastMonth.pct).toBe(80);
    // last3 pcts = [null, 80, 90] → mean of non-null = 85.
    expect(b.last3Months.pct).toBe(85);
  });

  it('OT1b: empty series → all-null buckets', () => {
    const b = deriveOutletTrendBuckets([]);
    expect(b.current).toEqual({ achieved: null, target: null, pct: null });
    expect(b.lastMonth).toEqual({ achieved: null, target: null, pct: null });
    expect(b.last3Months).toEqual({ achieved: null, target: null, pct: null });
  });
});

describe('OutletTrendComparisonCard', () => {
  it('OT3: renders the headers, the three rows, the ₹ values and the per-bucket pcts', async () => {
    render(<OutletTrendComparisonCard outletCode="OUT1" />);
    expect(await screen.findByText('Achievement')).toBeInTheDocument();

    // Column headers
    // Each header names its month(s) (owner 2026-12-16); the 3-month column is a per-month AVERAGE ("3-mo avg").
    expect((await screen.findByTestId('otc-col-current')).textContent).toBe('CurrentSep');
    expect(screen.getByTestId('otc-col-lastMonth').textContent).toBe('Last monthAug');
    expect(screen.getByTestId('otc-col-last3Months').textContent).toBe('3-mo avgJul–Sep');
    expect(screen.queryByText('Last 3 months')).not.toBeInTheDocument();
    // All three months had a target + sales → the note states the span only (nothing left out).
    expect(screen.getByTestId('otc-3mo-note').textContent).toBe('3-mo avg = average per month over Jul–Sep (includes this month)');
    // Rows
    expect(await screen.findByText('Target')).toBeInTheDocument();
    expect(await screen.findByText('% achievement')).toBeInTheDocument();

    // round-5 #6: standard full figures. Achievement: current ₹2,20,000 (met → exact), last month ₹1,80,000,
    // 3-mo mean ₹1,60,000 (rounded down).
    expect(await screen.findByText('₹2,20,000')).toBeInTheDocument();
    expect(await screen.findByText('₹1,80,000')).toBeInTheDocument();
    expect(await screen.findByText('₹1,60,000')).toBeInTheDocument();
    // Target: current ₹2,00,000 (also last month), 3-mo mean 1,66,666.67 rounded UP → ₹1,66,667.
    expect((await screen.findAllByText('₹2,00,000')).length).toBeGreaterThanOrEqual(1);
    expect(await screen.findByText('₹1,66,667')).toBeInTheDocument();
    // Percentages
    expect(await screen.findByText('110%')).toBeInTheDocument();
    expect(await screen.findByText('90%')).toBeInTheDocument();
    expect(await screen.findByText('96%')).toBeInTheDocument(); // the pair's % (round-10 F1)
  });

  it('OT4: the % cells are colour-coded by band', async () => {
    render(<OutletTrendComparisonCard outletCode="OUT1" />);
    expect(await screen.findByText('110%')).toBeInTheDocument();
    expect((await screen.findByText('110%')).className).toMatch(/text-emerald-600/); // ≥100
    expect((await screen.findByText('90%')).className).toMatch(/text-amber-600/);     // ≥80
    expect((await screen.findByText('96%')).className).toMatch(/text-amber-600/);     // ≥80
  });

  it('OT5: self-hides when the outlet has no target this month', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/sales/outlet-targets')) {
        return mockOk({ success: true, data: { kpiColumns: [{ code: 'PRIMARY', name: 'Primary Sales', unit: 'INR', isPrimary: true }], rows: [] } });
      }
      if (typeof url === 'string' && url.includes('/api/sales/target-trend')) return mockOk(TARGET_TREND_RESPONSE);
      return mockOk({ success: true, data: {} });
    });
    const { container } = render(<OutletTrendComparisonCard outletCode="OUT1" />);
    // No gating row ever present → the card never renders.
    await waitFor(() => expect(screen.queryByTestId('outlet-trend-comparison-card')).not.toBeInTheDocument());
    expect(container.querySelector('[data-testid="outlet-trend-comparison-card"]')).toBeNull();
  });

  it('OT6: empty state when the outlet has a target but no trend history', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/sales/outlet-targets')) return mockOk(OUTLET_TARGETS);
      if (typeof url === 'string' && url.includes('/api/sales/target-trend')) {
        return mockOk({ success: true, data: { kpiCode: 'PRIMARY', kpiName: 'Primary Sales', unit: 'INR', rollup: 'SUM', trend: [] } });
      }
      return mockOk({ success: true, data: {} });
    });
    render(<OutletTrendComparisonCard outletCode="OUT1" />);
    expect(await screen.findByText(/No target history yet for this outlet/i)).toBeInTheDocument();
  });

  it('OT7: the KPI dropdown lists the outlet-targets KPI columns and defaults to the primary', async () => {
    render(<OutletTrendComparisonCard outletCode="OUT1" />);
    const kpiSelect = (await screen.findByLabelText('KPI')) as HTMLSelectElement;
    await waitFor(() => expect(within(kpiSelect).getByRole('option', { name: 'Volume' })).toBeInTheDocument());
    expect(await within(kpiSelect).findByRole('option', { name: 'Primary KPI' })).toBeInTheDocument();
    expect(await within(kpiSelect).findByRole('option', { name: 'Primary Sales' })).toBeInTheDocument();
    expect(kpiSelect.value).toBe('');
  });
});
