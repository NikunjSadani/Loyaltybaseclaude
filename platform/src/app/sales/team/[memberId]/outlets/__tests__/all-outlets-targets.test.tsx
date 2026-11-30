/**
 * Regression (WS2 — show targets for ALL outlets): a manager's member-outlets
 * roster must render each outlet's real target/achieved numbers regardless of KYC
 * status. Previously the table gated per-row cells on `kycStatus === APPROVED`,
 * nulling the numbers and rendering a "–" dash for every non-approved outlet. That
 * gate is removed. This page has no Team Total row, so there is no footnote here.
 *
 * Run: npx vitest run "src/app/sales/team/[memberId]/outlets/__tests__/all-outlets-targets.test.tsx"
 */
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useParams: () => ({ memberId: 'm-1' }),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import MemberOutletsPage from '../page';

const MEMBER = { success: true, data: { member: { name: 'Rita Sen', role: 'SO', roleLabel: 'SO', territory: 'West' } } };

const OUTLETS = {
  success: true,
  data: {
    outlets: [
      {
        id: 'o-approved', kycId: 'kyc-1', outletCode: 'OUT-001', name: 'Verma Traders',
        location: 'Mumbai', type: 'SSS', kycStatus: 'APPROVED', beat: 'B1',
      },
      {
        id: 'o-fresh', kycId: '', outletCode: 'OUT-002', name: 'Patel Kirana',
        location: 'Mumbai', type: 'SSS', kycStatus: 'NOT_STARTED', beat: 'B1',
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
  // Force the TABLE view (width >= 768): the per-row gate lives in the table render.
  Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
  fetchMock.mockImplementation((url: string) => {
    if (typeof url === 'string' && url.includes('/outlet-targets')) {
      return Promise.resolve({ json: () => Promise.resolve(TARGETS) });
    }
    if (typeof url === 'string' && url.includes('/outlets')) {
      return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
    }
    return Promise.resolve({ json: () => Promise.resolve(MEMBER) });
  });
});

describe('Member outlets — targets visible for ALL outlets (WS2)', () => {
  it('renders real target/achieved numbers for a NON-APPROVED (NOT_STARTED) outlet row', async () => {
    render(<MemberOutletsPage />);
    const nameCell = await screen.findByText('Patel Kirana');
    const row = nameCell.closest('tr');
    expect(row).not.toBeNull();
    const cells = within(row as HTMLElement);
    // Real KPI numbers must render (achieved 25 / target 50 → 50%), NOT a "–".
    expect(cells.getByText('25')).toBeInTheDocument();
    expect(cells.getByText(/\/50/)).toBeInTheDocument();
    expect(cells.getByText('50%')).toBeInTheDocument();
  });

  it('display rules (owner 2026-11-27): target up / achievement down, floored %, "to go" / "✓ Achieved"', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/outlet-targets')) {
        return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
          kpiColumns: [{ code: 'TOT', name: 'Total', unit: 'INR', isPrimary: true }],
          rows: [
            { outletCode: 'OUT-001', kpis: { TOT: { target: 66782.04, achieved: 65999.1, pace: null } } },
            { outletCode: 'OUT-002', kpis: { TOT: { target: 100, achieved: 250.9, pace: null } } },
          ],
        } }) });
      }
      if (url.includes('/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve(MEMBER) });
    });
    render(<MemberOutletsPage />);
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

  it('audit #6/#7: overall % never 100 while a KPI is short; a no-target cell shows "—", no red 0% pill', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/outlet-targets')) {
        return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
          kpiColumns: [
            { code: 'GATE', name: 'Gate', unit: 'INR', isPrimary: true },
            { code: 'SALES', name: 'Sales', unit: 'INR', isPrimary: false },
            { code: 'LINES', name: 'Lines', unit: 'lines', isPrimary: false },
          ],
          rows: [{ outletCode: 'OUT-001', kpis: {
            GATE: { target: null, achieved: 400, pace: null },
            SALES: { target: 1000, achieved: 1500, pace: null },
            LINES: { target: 10, achieved: 6, pace: null },
          } }],
        } }) });
      }
      if (url.includes('/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve(MEMBER) });
    });
    render(<MemberOutletsPage />);
    const row = (await screen.findByText('Verma Traders')).closest('tr') as HTMLElement;
    expect(row.textContent).toContain('99%');
    expect(row.textContent).not.toMatch(/105%|100%/);
    const noTgt = within(row).getByTestId('ach-cell-no-target');
    expect(noTgt.textContent).toBe('₹400 so far'); // staging B1
  });

  it('re-audit #4: CARDS view — a no-target KPI shows "—", never a red 0% pill', async () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 375 });
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/outlet-targets')) return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
          kpiColumns: [
            { code: 'SALES', name: 'Sales', unit: 'INR', isPrimary: true },
            { code: 'GATE', name: 'Gate', unit: 'INR', isPrimary: false },
          ],
          rows: [{ outletCode: 'OUT-001', kpis: {
            SALES: { target: null, achieved: 900, pace: null },
            GATE: { target: null, achieved: 400, pace: null },
          } }],
      } }) });
      if (url.includes('/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve(MEMBER) });
    });
    render(<MemberOutletsPage />);
    const tile = await screen.findAllByTestId('kpi-tile-figures-GATE');
    expect(tile[0].textContent).toBe('₹400 so far'); // staging B1
    expect(screen.queryByTestId('kpi-tile-pct-GATE')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('kpi-primary-row')[0].textContent).not.toMatch(/%/);
  });

  it('round-5 #2: overall % badge → "—" when there is no sales data', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/outlet-targets')) return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
        kpiColumns: [{ code: 'SALES', name: 'Sales', unit: 'INR', isPrimary: true }],
        rows: [{ outletCode: 'OUT-001', kpis: { SALES: { target: 1000, achieved: null, pace: null } } }],
      } }) });
      if (url.includes('/outlets')) return Promise.resolve({ json: () => Promise.resolve(OUTLETS) });
      return Promise.resolve({ json: () => Promise.resolve(MEMBER) });
    });
    render(<MemberOutletsPage />);
    const row = (await screen.findByText('Verma Traders')).closest('tr') as HTMLElement;
    // staging B2: said ONCE per row (the KPI cell) — no "No sales yet" pill.
    expect(within(row).queryByTestId('outlet-overall-pct')).not.toBeInTheDocument();
    expect(within(row).getAllByText(/No sales yet/)).toHaveLength(1);
  });

  it('still renders the APPROVED outlet numbers', async () => {
    render(<MemberOutletsPage />);
    const nameCell = await screen.findByText('Verma Traders');
    const row = nameCell.closest('tr');
    const cells = within(row as HTMLElement);
    expect(cells.getByText('90')).toBeInTheDocument();
    expect(cells.getByText(/\/100/)).toBeInTheDocument();
  });
});
