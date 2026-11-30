/**
 * Regression (WS2 — show targets for ALL outlets): the sales roster must render
 * each outlet's real target/achieved numbers regardless of KYC status. Previously
 * the table gated per-row cells on `kycStatus === APPROVED`, showing a "–" dash for
 * every non-approved outlet. That gate is removed.
 *
 * HOWEVER the aggregate "Team Total" row stays APPROVED-only, so it intentionally
 * will NOT equal the sum of the visible rows — a footnote explains this.
 *
 * Run: npx vitest run src/app/sales/outlets/__tests__/all-outlets-targets.test.tsx
 */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
vi.mock('@/lib/sales-role', () => ({
  getRole: () => 'SO',
  hasTeamView: (role: string) => role !== 'XSR',
  childRoleLabelFor: () => 'XSR',
}));
vi.mock('@/lib/gifsy-settings', () => ({ getGifsySettings: () => ({ paceAmberThreshold: 10 }) }));
vi.mock('@/lib/visibility-upload', () => ({
  fetchOutletVisibilityStatuses: () => Promise.resolve({}),
  VISIBILITY_ELIGIBLE_OUTLET_TYPES: [] as string[],
}));

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import OutletsPage from '../page';

// One APPROVED outlet, one NOT_STARTED outlet — both have real target rows.
const OUTLETS = {
  success: true,
  data: {
    outlets: [
      {
        id: 'o-approved', kycId: 'kyc-123', outletCode: 'OUT-001', name: 'Verma Traders',
        location: 'Mumbai', beat: 'B1', district: 'D', state: 'MH', type: 'SSS', kycStatus: 'APPROVED',
      },
      {
        id: 'o-fresh', kycId: '', outletCode: 'OUT-002', name: 'Patel Kirana',
        location: 'Mumbai', beat: 'B1', district: 'D', state: 'MH', type: 'SSS', kycStatus: 'NOT_STARTED',
      },
    ],
  },
};

const TARGETS = {
  success: true,
  data: {
    kpiColumns: [{ code: 'PRIMARY', name: 'Primary', unit: 'cs', isPrimary: true }],
    rows: [
      { outletCode: 'OUT-001', kpis: { PRIMARY: { target: 100, achieved: 90, pace: null } } },
      { outletCode: 'OUT-002', kpis: { PRIMARY: { target: 50, achieved: 25, pace: null } } },
    ],
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  localStorage.setItem('token', 't');
  // Force the TABLE view (width >= 768): the per-row gate + Team Total row live in
  // the table render. jsdom default (1024) already renders the table, but be explicit.
  Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
  fetchMock.mockImplementation((url: string) => {
    if (typeof url === 'string' && url.includes('/api/sales/outlets')) {
      return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
    }
    return Promise.resolve({ json: () => Promise.resolve(TARGETS) });
  });
});

describe('Sales outlets — targets visible for ALL outlets (WS2)', () => {
  it('renders real target/achieved numbers for a NON-APPROVED (NOT_STARTED) outlet row', async () => {
    render(<OutletsPage />);
    // Wait for the non-approved outlet's row to appear.
    const nameCell = await screen.findByText('Patel Kirana');
    const row = nameCell.closest('tr');
    expect(row).not.toBeNull();
    // Its real KPI numbers must render (achieved 25 / target 50 → 50%), NOT a "–".
    const cells = within(row as HTMLElement);
    expect(cells.getByText('25')).toBeInTheDocument();
    expect(cells.getByText(/\/50/)).toBeInTheDocument();
    expect(cells.getByText('50%')).toBeInTheDocument();
  });

  it('still renders the APPROVED outlet numbers', async () => {
    render(<OutletsPage />);
    const nameCell = await screen.findByText('Verma Traders');
    const row = nameCell.closest('tr');
    const cells = within(row as HTMLElement);
    expect(cells.getByText('90')).toBeInTheDocument();
    expect(cells.getByText(/\/100/)).toBeInTheDocument();
  });

  it('keeps the Team Total APPROVED-only (does not include the non-approved outlet)', async () => {
    render(<OutletsPage />);
    const totalLabel = await screen.findByText('Team Total');
    const row = totalLabel.closest('tr');
    expect(row).not.toBeNull();
    const cells = within(row as HTMLElement);
    // Only the approved outlet (90/100) is summed — the NOT_STARTED 25/50 is excluded.
    // If the non-approved were counted the totals would be 115/150.
    expect(cells.getByText('90')).toBeInTheDocument();
    expect(cells.getByText(/\/100/)).toBeInTheDocument();
    expect(row?.textContent).toContain('1 approved outlets');
  });

  it('display rules (owner 2026-11-27): target up / achievement down, floored %, "to go" / "✓ Achieved"', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
        kpiColumns: [{ code: 'TOT', name: 'Total', unit: 'INR', isPrimary: true }],
        rows: [
          { outletCode: 'OUT-001', kpis: { TOT: { target: 66782.04, achieved: 65999.1, pace: null } } },
          { outletCode: 'OUT-002', kpis: { TOT: { target: 100, achieved: 250.9, pace: null } } },
        ],
      } }) });
    });
    render(<OutletsPage />);
    const row1 = within((await screen.findByText('Verma Traders')).closest('tr') as HTMLElement);
    expect(row1.getByText('₹65,999', { exact: false })).toBeInTheDocument();
    expect(row1.getByText('/₹66,783')).toBeInTheDocument();
    expect(row1.getAllByText('98%').length).toBeGreaterThan(0); // KPI cell (+ the row's overall % pill)
    expect(row1.queryByText('99%')).not.toBeInTheDocument();
    expect(row1.getByText('₹783 to go')).toBeInTheDocument();
    const row2 = within((await screen.findByText('Patel Kirana')).closest('tr') as HTMLElement);
    expect(row2.getByText('✓ Achieved · +₹150 over')).toBeInTheDocument();
    // A met KPI shows its EXACT figures (owner #3) → ₹250.9 /₹100; the short row never shows decimals.
    expect(row2.getByText('₹250.9', { exact: false })).toBeInTheDocument();
    expect(((await screen.findByText('Verma Traders')).closest('tr') as HTMLElement).textContent).not.toMatch(/\d\.\d/);
  });

  it('audit #2/#6/#7: team total targeted-only (+X apart); overall % never 100 while a KPI is short; no-target cell "—"', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/outlets')) {
        return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { outlets: [
          { ...OUTLETS.data.outlets[0] },
          { ...OUTLETS.data.outlets[1], id: 'o-2', outletCode: 'OUT-003', name: 'Shah Stores', kycStatus: 'APPROVED' },
        ] } }) });
      }
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
        kpiColumns: [
          { code: 'GATE', name: 'Gate', unit: 'INR', isPrimary: true },
          { code: 'SALES', name: 'Sales', unit: 'INR', isPrimary: false },
          { code: 'LINES', name: 'Lines', unit: 'lines', isPrimary: false },
        ],
        rows: [
          // Verma: primary GATE has no target → overall = mean(SALES 150%, LINES 60%) = 105 → capped 99.
          { outletCode: 'OUT-001', kpis: {
            GATE: { target: null, achieved: 400, pace: null },
            SALES: { target: 1000, achieved: 1500, pace: null },
            LINES: { target: 10, achieved: 6, pace: null },
          } },
          // Shah: no SALES target, ₹2,000 sales → kept OUT of the team "vs target" total, shown apart.
          { outletCode: 'OUT-003', kpis: { SALES: { target: null, achieved: 2000, pace: null } } },
        ],
      } }) });
    });
    render(<OutletsPage />);
    const row = (await screen.findByText('Verma Traders')).closest('tr') as HTMLElement;
    expect(row.textContent).toContain('99%');
    expect(row.textContent).not.toMatch(/105%|100%/);
    const noTgt = within(row).getAllByTestId('ach-cell-no-target')[0];
    expect(noTgt.textContent).toBe('₹400 so far'); // staging B1: never "₹400 /—"
    expect(noTgt.textContent).not.toMatch(/%/);
    const total = (await screen.findByText('Team Total')).closest('tr') as HTMLElement;
    expect(total.textContent).toContain('₹1,500/₹1,000');
    expect(within(total).getByTestId('team-total-untargeted-SALES').textContent).toBe('+₹2,000 from outlets without a target');
  });

  it('re-audit #4: CARDS view + Team Total — a no-target KPI shows "—", never a red 0% pill', async () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 375 });
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
          kpiColumns: [
            { code: 'SALES', name: 'Sales', unit: 'INR', isPrimary: true },
            { code: 'GATE', name: 'Gate', unit: 'INR', isPrimary: false },
          ],
          rows: [{ outletCode: 'OUT-001', kpis: {
            SALES: { target: null, achieved: 900, pace: null },
            GATE: { target: null, achieved: 400, pace: null },
          } }],
      } }) });
    });
    render(<OutletsPage />);
    const tile = await screen.findAllByTestId('kpi-tile-figures-GATE');
    expect(tile[0].textContent).toBe('₹400 so far'); // staging B1
    expect(screen.queryByTestId('kpi-tile-pct-GATE')).not.toBeInTheDocument();
    const primary = screen.getAllByTestId('kpi-primary-row')[0];
    expect(primary.textContent).toContain('₹900 so far'); // staging B1 (primary row, no target)
    expect(primary.textContent).not.toMatch(/%/);
  });

  it('re-audit #4: Team Total for a KPI no outlet has a target → "—", no 0% pill', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
          kpiColumns: [
            { code: 'SALES', name: 'Sales', unit: 'INR', isPrimary: true },
            { code: 'GATE', name: 'Gate', unit: 'INR', isPrimary: false },
          ],
          rows: [{ outletCode: 'OUT-001', kpis: {
            SALES: { target: null, achieved: 900, pace: null },
            GATE: { target: null, achieved: 400, pace: null },
          } }],
      } }) });
    });
    render(<OutletsPage />);
    const total = (await screen.findByText('Team Total')).closest('tr') as HTMLElement;
    expect(within(total).queryByTestId('team-total-pct-GATE')).not.toBeInTheDocument();
    expect(total.textContent).toContain('₹400 so far'); // staging A3/B1: never "₹400/—" or "—/—"
    expect(total.textContent).not.toMatch(/\/—/);
    expect(total.textContent).not.toMatch(/0%/);
  });

  it('staging A1/A3: no target AND no data → a single "—" on the card tile and the Team Total, never "No sales yet · target —" / "—/—"', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
        kpiColumns: [
          { code: 'SALES', name: 'Sales', unit: 'INR', isPrimary: true },
          { code: 'GATE', name: 'Gate', unit: 'INR', isPrimary: false },
        ],
        rows: [{ outletCode: 'OUT-001', kpis: { SALES: { target: 1000, achieved: 500, pace: 0.5 }, GATE: { target: null, achieved: null, pace: null } } }],
      } }) });
    });
    const { unmount } = render(<OutletsPage />);
    const total = (await screen.findByText('Team Total')).closest('tr') as HTMLElement;
    expect(total.textContent).not.toMatch(/—\/—|target —/);
    unmount();
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 375 });
    render(<OutletsPage />);
    const tile = await screen.findAllByTestId('kpi-tile-figures-GATE');
    expect(tile[0].textContent).toBe('—');
    expect(document.body.textContent).not.toMatch(/target —/);
  });

  it('round-3 #2: a targeted KPI with NO sales data → neutral cell, no red pill (table)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
        kpiColumns: [{ code: 'SALES', name: 'Sales', unit: 'INR', isPrimary: true }],
        rows: [{ outletCode: 'OUT-001', kpis: { SALES: { target: 1000, achieved: null, pace: null } } }],
      } }) });
    });
    render(<OutletsPage />);
    const row = (await screen.findByText('Verma Traders')).closest('tr') as HTMLElement;
    const cell = within(row).getAllByText(/^No sales yet/)[0].closest('td') as HTMLElement;
    expect(cell.className).not.toMatch(/rose|red/);
    expect(cell.textContent).not.toMatch(/%/);
  });

  it('round-4 #4: Team Total OUTLET_COUNT met check uses the snapped rule (5.1899999… of 5.19 = met)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
        kpiColumns: [{ code: 'CNT', name: 'Hit', unit: 'outlets', isPrimary: true, rollup: 'OUTLET_COUNT' }],
        rows: [{ outletCode: 'OUT-001', kpis: { CNT: { target: 5.19, achieved: 2.07 + 3.12, pace: null } } }],
      } }) });
    });
    render(<OutletsPage />);
    const total = (await screen.findByText('Team Total')).closest('tr') as HTMLElement;
    expect(total.textContent).toContain('1/1 outlets');
    expect(total.textContent).toContain('100%');
  });

  it('round-5 #2: overall % badge → "—" (neutral) when the outlet has no sales data; never 0%', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
        kpiColumns: [{ code: 'SALES', name: 'Sales', unit: 'INR', isPrimary: true }],
        rows: [{ outletCode: 'OUT-001', kpis: { SALES: { target: 1000, achieved: null, pace: null } } }],
      } }) });
    });
    render(<OutletsPage />);
    const row = (await screen.findByText('Verma Traders')).closest('tr') as HTMLElement;
    // staging B2: "No sales yet" said ONCE per row — in the KPI cell; the overall pill is not shown without a score.
    expect(within(row).queryByTestId('outlet-overall-pct')).not.toBeInTheDocument();
    expect(within(row).getAllByText(/No sales yet/)).toHaveLength(1);
    expect(within(row).getByText('No sales yet · target ₹1,000')).toBeInTheDocument();
  });

  it('round-6 #4/#9: no sales data → Team Total has no % pill; card primary row has no empty bar', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
        kpiColumns: [{ code: 'SALES', name: 'Sales', unit: 'INR', isPrimary: true }],
        rows: [{ outletCode: 'OUT-001', kpis: { SALES: { target: 1000, achieved: null, pace: null } } }],
      } }) });
    });
    const { unmount } = render(<OutletsPage />);
    const total = (await screen.findByText('Team Total')).closest('tr') as HTMLElement;
    expect(within(total).queryByTestId('team-total-pct-SALES')).not.toBeInTheDocument();
    // round-9 #3: the shared pair line — never "— / ₹1,000".
    expect(within(total).getByText('No sales yet · target ₹1,000')).toBeInTheDocument();
    expect(total.textContent).not.toMatch(/—\s*\//);
    unmount();
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 375 });
    render(<OutletsPage />);
    const primary = (await screen.findAllByTestId('kpi-primary-row'))[0].parentElement as HTMLElement;
    expect(primary.querySelector('[class~="h-1.5"]')).toBeNull();
  });

  it('shows a footnote explaining the total counts approved & active outlets only', async () => {
    render(<OutletsPage />);
    await waitFor(() => {
      expect(screen.getByText(/Team Total reflects approved & active outlets only\./i)).toBeInTheDocument();
    });
  });
});
