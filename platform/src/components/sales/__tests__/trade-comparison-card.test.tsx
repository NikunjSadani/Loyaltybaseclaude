/**
 * TradeComparisonCard — renders the 3-bucket comparison from a stubbed trade-comparison response.
 *
 * TC1: renders the KPI name, the Monthly-sale ₹ values, and the Target-met pct per bucket.
 * TC2: current & lastMonth show the achieved/withTarget ratio; last3Months shows ONLY the pct.
 * TC3: the three column headers render (Current / Last month / Last 3 months).
 * TC4: program + team-member options come from the reused team-view filterOptions/members.
 * TC5: a failed refetch after a type change clears stale data + shows the error (no wrong bucket).
 * TC6: the KPI dropdown lists the response's KPIs and defaults to the primary ('' value).
 * TC7: changing the KPI refetches with ?kpi= and reformats the values by that KPI's unit.
 * TC8: the card header reads "Trend Comparison".
 *
 * Run: npx vitest run src/components/sales/__tests__/trade-comparison-card.test.tsx
 */
import React from 'react';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { TradeComparisonCard } from '../trade-comparison-card';

const TEAM_VIEW = {
  success: true,
  data: {
    mode: 'OVERVIEW',
    member: null,
    kpis: [],
    summary: { outlets: 0, kycDone: 0, kycPending: 0, avgScore: null },
    members: [
      { id: 'm1', name: 'Asha Rao', roleLabel: 'SO', employeeCode: 'E1', mobile: '9', teamSize: 2, outlets: 5, kycDone: 3, kycPending: 2, kpiPercents: {}, score: null },
    ],
    filterOptions: { outletTypes: [], programs: ['Gold', 'Silver'], kpis: [] },
  },
};

const KPI_LIST = [
  { code: 'PRIMARY', label: 'Primary Sales', unit: 'INR' },
  { code: 'VOL', label: 'Volume', unit: 'Litre' },
];

const COMPARISON = {
  success: true,
  data: {
    outletType: 'SSS', program: null, kpiCode: 'PRIMARY', kpiName: 'Primary Sales', kpiUnit: 'INR',
    kpis: KPI_LIST,
    buckets: {
      current:     { monthlySale: 120000, monthlyTarget: 200000, targetMet: { achieved: 8, withTarget: 10, pct: 80 } },
      lastMonth:   { monthlySale: 90000,  monthlyTarget: 160000, targetMet: { achieved: 6, withTarget: 10, pct: 60 } },
      last3Months: { monthlySale: 100000, monthlyTarget: 180000, targetMet: { achieved: null, withTarget: null, pct: 70 } },
    },
  },
};

// A second response for the non-INR (Litre) KPI — the backend echoes kpiUnit so the FE formats by it.
const COMPARISON_VOL = {
  success: true,
  data: {
    outletType: 'SSS', program: null, kpiCode: 'VOL', kpiName: 'Volume', kpiUnit: 'Litre',
    kpis: KPI_LIST,
    buckets: {
      current:     { monthlySale: 500, monthlyTarget: 800, targetMet: { achieved: 2, withTarget: 4, pct: 50 } },
      lastMonth:   { monthlySale: 400, monthlyTarget: 700, targetMet: { achieved: 1, withTarget: 4, pct: 25 } },
      last3Months: { monthlySale: 450, monthlyTarget: 750, targetMet: { achieved: null, withTarget: null, pct: 40 } },
    },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation((url: string) => {
    if (typeof url === 'string' && url.includes('/api/sales/team-view')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
    }
    if (typeof url === 'string' && url.includes('/api/sales/trade-comparison')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(COMPARISON) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
  });
});

describe('TradeComparisonCard', () => {
  it('TC1: renders the KPI name, ₹ monthly sales, and target-met pct', async () => {
    render(<TradeComparisonCard outletType="SSS" />);
    await waitFor(() => expect(screen.getAllByText('Primary Sales').length).toBeGreaterThan(0));
    expect(await screen.findByText('₹1,20,000')).toBeInTheDocument();  // current — full Indian grouping on this CARD (round-4 #5)
    expect(await screen.findByText('₹90,000')).toBeInTheDocument();   // last month
    expect(await screen.findByText('₹1,00,000')).toBeInTheDocument();    // last 3 months avg
    expect(await screen.findByText('80%')).toBeInTheDocument();
    expect(await screen.findByText('60%')).toBeInTheDocument();
    expect(await screen.findByText('70%')).toBeInTheDocument();
  });

  it('TC2: shows achieved/withTarget for current & last month, pct-only for last 3 months', async () => {
    render(<TradeComparisonCard outletType="SSS" />);
    await waitFor(() => expect(screen.getAllByText('Primary Sales').length).toBeGreaterThan(0));
    expect(await screen.findByText('8/10')).toBeInTheDocument();  // current ratio
    expect(await screen.findByText('6/10')).toBeInTheDocument();  // last-month ratio
    // last3Months carries null achieved/withTarget → no ratio rendered, only the 70% pct.
    expect(screen.queryByText('7/10')).not.toBeInTheDocument();
  });

  it('round-3 #6 / round-4 #5: the "+X no target" line hides only when it DISPLAYS as 0 (₹1.7 → "+₹1", ₹0.7 hidden)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/team-view')) return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      if (url.includes('/api/sales/trade-comparison')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...COMPARISON, data: { ...COMPARISON.data, buckets: {
          current:     { ...COMPARISON.data.buckets.current, monthlySaleUntargeted: 1.7 },
          lastMonth:   { ...COMPARISON.data.buckets.lastMonth, monthlySaleUntargeted: 0.7 },
          last3Months: { ...COMPARISON.data.buckets.last3Months, monthlySaleUntargeted: 0 },
        } } }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });
    render(<TradeComparisonCard outletType="SSS" />);
    expect((await screen.findByTestId('trade-untargeted-current')).textContent).toBe('+₹1 no target');
    expect(screen.queryByTestId('trade-untargeted-lastMonth')).not.toBeInTheDocument();
    expect(screen.queryByTestId('trade-untargeted-last3Months')).not.toBeInTheDocument();
  });

  it('round-5 #7: an exactly-met month shows the met PAIR (equal exact figures); target 0 → "—"', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/team-view')) return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      if (url.includes('/api/sales/trade-comparison')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...COMPARISON, data: { ...COMPARISON.data, buckets: {
          current:     { ...COMPARISON.data.buckets.current, monthlySale: 66782.04, monthlyTarget: 66782.04 },
          lastMonth:   { ...COMPARISON.data.buckets.lastMonth, monthlySale: 500, monthlyTarget: 0 },
          last3Months: COMPARISON.data.buckets.last3Months,
        } } }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });
    render(<TradeComparisonCard outletType="SSS" />);
    expect((await screen.findAllByText('₹66,782.04')).length).toBe(2); // achievement AND target, exact
    expect(screen.queryByText('₹66,783')).not.toBeInTheDocument();
    expect(screen.queryByText('₹0')).not.toBeInTheDocument();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });

  it('round-6 #6: targets but no achievement imported → "No sales yet" (not "—" / "0/10")', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/team-view')) return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      if (url.includes('/api/sales/trade-comparison')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...COMPARISON, data: { ...COMPARISON.data, buckets: {
          ...COMPARISON.data.buckets,
          current: { ...COMPARISON.data.buckets.current, targetMet: { achieved: null, withTarget: 10, pct: null } },
        } } }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });
    render(<TradeComparisonCard outletType="SSS" />);
    expect(await screen.findByTestId('trade-no-sales')).toHaveTextContent('No sales yet');
    expect(screen.queryByText('0/10')).not.toBeInTheDocument();
  });

  it('round-7 #2: a bucket with no sale data → "No sales yet" (never ₹0)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/team-view')) return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      if (url.includes('/api/sales/trade-comparison')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...COMPARISON, data: { ...COMPARISON.data, buckets: {
          ...COMPARISON.data.buckets,
          lastMonth: { ...COMPARISON.data.buckets.lastMonth, monthlySale: null },
        } } }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });
    render(<TradeComparisonCard outletType="SSS" />);
    expect(await screen.findByTestId('trade-sale-no-data-lastMonth')).toHaveTextContent('No sales yet');
  });

  it('round-8 #1: only TARGETS (no sales yet anywhere) → the card still shows, with "No sales yet" next to the target', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/team-view')) return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      if (url.includes('/api/sales/trade-comparison')) {
        const nb = { monthlySale: null, monthlySaleUntargeted: 0, monthlyTarget: 200000, targetMet: { achieved: null, withTarget: 10, pct: null } };
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...COMPARISON, data: { ...COMPARISON.data, buckets: {
          current: nb, lastMonth: nb, last3Months: { ...nb, targetMet: { achieved: null, withTarget: null, pct: null } },
        } } }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });
    render(<TradeComparisonCard outletType="SSS" />);
    expect(await screen.findByTestId('trade-sale-no-data-current')).toHaveTextContent('No sales yet');
    expect(screen.getAllByText('₹2,00,000').length).toBeGreaterThan(0);
  });

  it('round-9 #6: the pct-only 3-month bucket with the API no-data signal → "No sales yet" (not "—")', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/team-view')) return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      if (url.includes('/api/sales/trade-comparison')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...COMPARISON, data: { ...COMPARISON.data, buckets: {
          ...COMPARISON.data.buckets,
          last3Months: { ...COMPARISON.data.buckets.last3Months, monthlySale: null,
            targetMet: { achieved: null, withTarget: null, pct: null, noData: true } },
        } } }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });
    render(<TradeComparisonCard outletType="SSS" />);
    // round-10 F6: said ONCE per column — the 3-month Achievement cell says "No sales yet", so its WoA cell is "—".
    expect(await screen.findByTestId('trade-sale-no-data-last3Months')).toHaveTextContent('No sales yet');
    expect(screen.queryAllByTestId('trade-no-sales')).toHaveLength(0);
    expect(screen.getByTestId('trade-no-sales-dash').textContent).toBe('—');
  });

  it('staging A2: a column with NO target and no data → "—" (never "No sales yet" next to a "—" target)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/team-view')) return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      if (url.includes('/api/sales/trade-comparison')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...COMPARISON, data: { ...COMPARISON.data, buckets: {
          ...COMPARISON.data.buckets,
          lastMonth: { monthlySale: null, monthlySaleUntargeted: 0, monthlyTarget: 0, targetMet: { achieved: null, withTarget: 0, pct: null } },
        } } }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });
    render(<TradeComparisonCard outletType="SSS" />);
    expect((await screen.findByTestId('trade-sale-empty-lastMonth')).textContent).toBe('—');
    expect(screen.queryByTestId('trade-sale-no-data-lastMonth')).not.toBeInTheDocument();
  });

  it('TC3: renders the three column headers', async () => {
    render(<TradeComparisonCard outletType="SSS" />);
    expect(await screen.findByText('Current')).toBeInTheDocument();
    expect(await screen.findByText('Last month')).toBeInTheDocument();
    expect(await screen.findByText('3-mo avg')).toBeInTheDocument();
    expect(screen.queryByText('Last 3 months')).not.toBeInTheDocument(); // read as a 3-month TOTAL (owner 2026-12-16)
    expect(screen.queryByTestId('trade-3mo-note')).not.toBeInTheDocument(); // older payload (no months) → no note
    // Row label is now the selected KPI's name (default = primary). It may also appear as a
    // dropdown option, so allow multiple matches.
    expect((await screen.findAllByText('Primary Sales')).length).toBeGreaterThan(0);
    // 2026-12-21: labelled by what it is (outlets meeting target ÷ outlets with a target) — distinct from the outlet
    // page's "% achievement" (achieved ÷ target); its meaning is a VISIBLE helper line (no hover-only title).
    const width = await screen.findByTestId('trade-width-label');
    expect(width).toHaveTextContent('% of outlets achieving');
    expect(screen.getByTestId('trade-width-help')).toHaveTextContent('share of outlets that met their target');
    expect(width.getAttribute('title')).toBeNull();
    expect(screen.queryByText('% achievement')).not.toBeInTheDocument();
  });

  it('owner 2026-12-16 (BSC): columns name their months; the 3-mo avg footnote says it is a per-month average incl. this month and names the month left out', async () => {
    // Staging shape: Oct + Dec targeted, NO November target → "Last month" has no target ("—") while the
    // 3-month column shows a figure (the average of Oct + Dec only — never a total, never Nov counted as 0).
    const BSC = {
      success: true,
      data: {
        ...COMPARISON.data,
        buckets: {
          current:     { month: '2026-12', monthlySale: 150000, monthlyTarget: 180000, targetMet: { achieved: 3, withTarget: 6, pct: 50 } },
          lastMonth:   { month: '2026-11', monthlySale: null, monthlyTarget: 0, targetMet: { achieved: 0, withTarget: 0, pct: null } },
          last3Months: { months: ['2026-10', '2026-11', '2026-12'], averagedMonths: ['2026-10', '2026-12'],
            targetedMonths: ['2026-10', '2026-12'],
            monthlySale: 160000, monthlyTarget: 186982, targetMet: { achieved: null, withTarget: null, pct: 55 } },
        },
      },
    };
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/team-view')) return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      if (url.includes('/api/sales/trade-comparison')) return Promise.resolve({ ok: true, json: () => Promise.resolve(BSC) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });
    render(<TradeComparisonCard outletType="BSC" />);
    expect((await screen.findByTestId('trade-col-current')).textContent).toBe('CurrentDec');
    expect(screen.getByTestId('trade-col-lastMonth').textContent).toBe('Last monthNov');
    expect(screen.getByTestId('trade-col-last3Months').textContent).toBe('3-mo avgOct–Dec');
    expect(screen.getByTestId('trade-3mo-note').textContent).toBe(
      // Audit 2026-12-16: the left-out month carries ITS OWN reason (Nov had no target uploaded).
      '3-mo avg = average per month over Oct–Dec (includes this month) · only Oct, Dec counted (Nov: no target)',
    );
  });

  it('TC4: program + member filter options come from team-view', async () => {
    render(<TradeComparisonCard outletType="SSS" />);
    const programSelect = await screen.findByLabelText('Program');
    await waitFor(() => expect(within(programSelect).getByRole('option', { name: 'Gold' })).toBeInTheDocument());
    expect(await within(programSelect).findByRole('option', { name: 'Silver' })).toBeInTheDocument();
    const memberSelect = await screen.findByLabelText('Team member');
    expect(await within(memberSelect).findByRole('option', { name: /Asha Rao/ })).toBeInTheDocument();
  });

  it('TC5: a failed refetch after a type change clears stale data and shows the error (no wrong bucket)', async () => {
    const { rerender } = render(<TradeComparisonCard outletType="SSS" />);
    // First load succeeds — RLP numbers on screen (compact ₹).
    expect(await screen.findByText('₹1,20,000')).toBeInTheDocument();

    // Backend now errors for the comparison; switch the outlet type → refetch.
    fetchMock.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/sales/trade-comparison')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: false, error: 'boom' }) });
      }
      if (typeof url === 'string' && url.includes('/api/sales/team-view')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });
    rerender(<TradeComparisonCard outletType="WHOLESALER" />);

    // The error state shows and the previous (RLP) numbers are GONE — never shown under the new type.
    expect(await screen.findByText(/Couldn.t load the comparison/i)).toBeInTheDocument();
    expect(screen.queryByText('₹1,20,000')).not.toBeInTheDocument();
    expect(screen.queryByText('₹90,000')).not.toBeInTheDocument();
  });

  it('TC6: the KPI dropdown lists the response KPIs and defaults to the primary', async () => {
    render(<TradeComparisonCard outletType="SSS" />);
    const kpiSelect = (await screen.findByLabelText('KPI')) as HTMLSelectElement;
    await waitFor(() => expect(within(kpiSelect).getByRole('option', { name: 'Volume' })).toBeInTheDocument());
    expect(await within(kpiSelect).findByRole('option', { name: 'Primary KPI' })).toBeInTheDocument();
    expect(await within(kpiSelect).findByRole('option', { name: 'Primary Sales' })).toBeInTheDocument();
    // Default selection is the primary (the '' value → the backend's primary default).
    expect(kpiSelect.value).toBe('');
  });

  it('TC7: changing the KPI refetches with ?kpi= and reformats by that KPI unit', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/sales/team-view')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      }
      if (typeof url === 'string' && url.includes('/api/sales/trade-comparison')) {
        const body = url.includes('kpi=VOL') ? COMPARISON_VOL : COMPARISON;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });

    render(<TradeComparisonCard outletType="SSS" />);
    expect(await screen.findByText('₹1,20,000')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('KPI'), { target: { value: 'VOL' } });

    // Refetch for VOL: values reformatted with the Litre unit suffix (no ₹).
    expect(await screen.findByText('500 Litre')).toBeInTheDocument();
    expect(await screen.findByText('400 Litre')).toBeInTheDocument();
    expect(await screen.findByText('450 Litre')).toBeInTheDocument();
    // The request carried ?kpi=VOL, and the old ₹ figure is gone.
    expect(fetchMock.mock.calls.some(([u]) => typeof u === 'string' && u.includes('kpi=VOL'))).toBe(true);
    expect(screen.queryByText('₹1,20,000')).not.toBeInTheDocument();
  });

  it('TC8: the card header reads "Trend Comparison"', async () => {
    render(<TradeComparisonCard outletType="SSS" />);
    expect(await screen.findByText('Trend Comparison')).toBeInTheDocument();
  });

  it('owner 2026-12-15: states its population; states this month\'s excluded target; shows returns (toward zero)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/team-view')) return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      if (url.includes('/api/sales/trade-comparison')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...COMPARISON, data: { ...COMPARISON.data, buckets: {
          current:     { ...COMPARISON.data.buckets.current, monthlySaleUntargeted: -1500.9, excludedTarget: 30000, excludedOutlets: 3,
            excludedSales: 500, excludedSalesOutlets: 1, excludedReasons: { 'KYC not approved': 3 } },
          lastMonth:   COMPARISON.data.buckets.lastMonth,
          last3Months: COMPARISON.data.buckets.last3Months,
        } } }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });
    render(<TradeComparisonCard outletType="SSS" />);
    expect(await screen.findByTestId('trade-population')).toHaveTextContent(
      "KYC-approved, active outlets · based on each outlet's current KYC/active status");
    expect(await screen.findByTestId('trade-excluded')).toHaveTextContent(
      'This month · Not counted: ₹30,000 target + ₹500 sales at 3 outlets — KYC not approved (3)');
    // A return is never shown larger than it is: -1,500.9 → -₹1,500.
    expect(screen.getByTestId('trade-untargeted-current').textContent).toBe('-₹1,500 returns no target');
  });

  it('owner 2026-12-15: an OUTLET_COUNT KPI\'s note reads in outlets (kpiRollup), never an amount', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/team-view')) return Promise.resolve({ ok: true, json: () => Promise.resolve(TEAM_VIEW) });
      if (url.includes('/api/sales/trade-comparison')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...COMPARISON, data: { ...COMPARISON.data, kpiRollup: 'OUTLET_COUNT', buckets: {
          ...COMPARISON.data.buckets,
          current: { ...COMPARISON.data.buckets.current, excludedTarget: 4000, excludedOutlets: 2, excludedReasons: { 'outlet inactive': 2 } },
        } } }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    });
    render(<TradeComparisonCard outletType="SSS" />);
    const note = await screen.findByTestId('trade-excluded');
    expect(note).toHaveTextContent('This month · Not counted: 2 outlets with a target — outlet inactive (2)');
    expect(note).not.toHaveTextContent('₹');
  });

  it('TC9: renders the Achievement and Target rows with ₹ values', async () => {
    render(<TradeComparisonCard outletType="SSS" />);
    expect(await screen.findByText('Achievement')).toBeInTheDocument();
    expect(await screen.findByText('Target')).toBeInTheDocument();
    // Target values (distinct from the achievement figures) — current ₹2,00,000 / last mo ₹1,60,000 / 3-mo ₹1,80,000.
    expect(await screen.findByText('₹2,00,000')).toBeInTheDocument();
    expect(await screen.findByText('₹1,60,000')).toBeInTheDocument();
    expect(await screen.findByText('₹1,80,000')).toBeInTheDocument();
  });
});
