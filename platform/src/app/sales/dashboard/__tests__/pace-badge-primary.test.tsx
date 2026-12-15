/**
 * The Target Achievement pace badge must read off the PRIMARY metric (owner):
 *   - text = "{remaining} {unit} to go · N days left" (not "On pace · % elapsed")
 *   - colour reflects how the PRIMARY KPI is pacing (red when behind), NOT the
 *     all-KPI average (which a 273%-achieved secondary KPI skews green).
 *
 * Primary "Monthly" 70/150 Litre (47%, behind) + secondary "Consistency" 273%.
 * Expect: "80 Litre to go", red badge. System date pinned to 25 Jun 2026.
 *
 * Run: npx vitest run src/app/sales/dashboard/__tests__/pace-badge-primary.test.tsx
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));
vi.mock('@/lib/task-config', () => ({
  fetchTaskConfig: () => Promise.resolve({ customTaskItems: [], customTaskLabel: 'Reminders' }),
  fetchTaskConfigResult: () => Promise.resolve({ config: { customTaskItems: [], customTaskLabel: 'Reminders' }, ok: true }),
}));
vi.mock('@/lib/banner', () => ({
  fetchBanners: () => Promise.resolve({ banners: [] }),
  fetchBannersResult: () => Promise.resolve({ banners: [], popups: [], ok: true }),
  fetchSalesBannersResult: () => Promise.resolve({ banners: [], ok: true }),
  SALES_BANNERS_TTL_MS: 60_000,
  getActiveSalesBanners: () => [],
  getBgStyle: () => ({}),
  safeCtaUrl: (u?: string) => (u && /^https?:\/\//.test(u) ? u : null),
}));
vi.mock('@/lib/schemes', () => ({
  schemeApi: { listSalesEligible: () => Promise.resolve({ success: true, data: { schemes: [] } }) },
}));

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import SalesDashboardPage from '../page';

const TARGETS = {
  success: true,
  data: {
    period: '2026-06', outletCount: 3, trend: [],
    kpis: [
      { code: 'MONTH', name: 'Monthly', unit: 'Litre', isPrimary: true,  target: 150, achieved: 70, pace: 0.47 },
      { code: 'CONS',  name: 'Consistency', unit: 'Litre', isPrimary: false, target: 11, achieved: 30, pace: 2.73 },
    ],
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  localStorage.setItem('loyaltybase_sales_role', 'SO');
  vi.useFakeTimers({ toFake: ['Date'] });           // fake Date only — leave promises/timers real
  vi.setSystemTime(new Date('2026-06-25T00:00:00Z')); // 5 days left in June, 83% elapsed
  fetchMock.mockImplementation((url: string) => {
    if (typeof url === 'string' && url.includes('/api/sales/targets')) {
      return Promise.resolve({ json: () => Promise.resolve(TARGETS) });
    }
    if (typeof url === 'string' && url.includes('/api/sales/outlets')) {
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { outlets: [] } }) });
    }
    return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { submissions: [] } }) });
  });
});

afterEach(() => { vi.useRealTimers(); });

describe('Target Achievement card — population + excluded targets (owner 2026-12-15)', () => {
  it('states targets on outlets that are not KYC-approved + active, per KPI', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/targets')) {
        return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { ...TARGETS.data,
          excluded: [{ code: 'MONTH', name: 'Monthly', unit: 'INR', rollup: 'SUM', target: 30000, outlets: 3, sales: 500, salesOutlets: 1,
            reasons: { 'KYC not approved': 2, 'outlet inactive': 1 } }] } }) });
      }
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { submissions: [], outlets: [] } }) });
    });
    render(<SalesDashboardPage />);
    expect(await screen.findByTestId('target-card-excluded-MONTH')).toHaveTextContent(
      'Monthly · Not counted: ₹30,000 target + ₹500 sales at 3 outlets — KYC not approved (2), outlet inactive (1)');    // The 6-month trend card below states the same population.
    expect(screen.getByTestId('trend-population')).toHaveTextContent(
      "KYC-approved, active outlets · based on each outlet's current KYC/active status");
    // …and states this month's excluded figures for the charted (primary) KPI.
    expect(screen.getByTestId('trend-excluded')).toHaveTextContent('This month · Not counted: ₹30,000 target + ₹500 sales at 3 outlets');
  });

  it('all targets excluded → the card says so (never a silent "no targets uploaded")', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/targets')) {
        return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
          period: null, outletCount: 0, kpis: [], trend: [],
          excluded: [{ code: 'MONTH', name: 'Monthly', unit: 'Litre', rollup: 'SUM', target: 150, outlets: 2, reasons: { 'KYC not approved': 2 } }] } }) });
      }
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { submissions: [], outlets: [] } }) });
    });
    render(<SalesDashboardPage />);
    expect(await screen.findByTestId('target-card-all-excluded')).toHaveTextContent('No targets on KYC-approved, active outlets yet.');
    expect(screen.getByTestId('target-card-excluded-MONTH')).toHaveTextContent(
      'Monthly · Not counted: 150 Litre target at 2 outlets — KYC not approved (2)');
    // The trend card explains instead of drawing an empty chart.
    expect(screen.getByTestId('trend-all-excluded')).toHaveTextContent('Nothing to chart yet — no KYC-approved, active outlets carry this KPI.');
    expect(screen.queryByText('No targets have been uploaded for your outlets yet.')).not.toBeInTheDocument();
  });
});

describe('Target Achievement pace badge — primary-metric driven', () => {
  it('shows "{remaining} {unit} to go" for the PRIMARY KPI, coloured red when behind', async () => {
    render(<SalesDashboardPage />);
    const badge = await screen.findByText(/80 Litre to go/);   // 150 - 70 = 80, primary unit
    expect(badge.textContent).toMatch(/80 Litre to go · 5 days left/);
    // Owner 2026-12-15: the card's population is KYC-approved AND active outlets — and it says so.
    expect(screen.getByTestId('target-card-population')).toHaveTextContent('Across 3 KYC-approved, active outlets');
    // Exactly ONE "to go" for the primary KPI on the screen (audit #2): the badge, not a second tile line.
    expect(screen.queryByTestId('sales-kpi-status-MONTH')).not.toBeInTheDocument();
    expect(screen.getAllByText(/80 Litre to go/)).toHaveLength(1);
    // 360 px: the row wraps (figures drop below the name) instead of truncating the KPI name (audit #5).
    expect(screen.getByTestId('sales-kpi-row-MONTH').className).toContain('flex-wrap');
    expect(screen.getByText('Monthly').className).not.toContain('truncate');
    expect(screen.getByTestId('sales-kpi-status-CONS').textContent).toBe('✓ Achieved · +19 Litre over');
    expect(screen.getByText('70/150 Litre · 46%')).toBeInTheDocument(); // 46.67% floored, never rounded up
    // A met KPI shows its EXACT values (owner #3): 30/11 Litre.
    expect(screen.getByText('30/11 Litre · 272%')).toBeInTheDocument();
    // Coloured by the PRIMARY KPI's pace (47% vs 83% elapsed → behind → red),
    // NOT the all-KPI average (which the 273% secondary would push green.)
    const box = badge.closest('div')!;
    expect(box.className).toContain('text-red-600');
    expect(box.className).toContain('bg-red-50');
    // The old "On pace / % elapsed" phrasing is gone.
    expect(screen.queryByText(/On pace/)).not.toBeInTheDocument();
    expect(screen.queryByText(/elapsed/)).not.toBeInTheDocument();
  });

  it('audit #2/#3: untargeted sales shown apart; a primary with NO sales data → "No sales yet", never a full "to go" / "target met"', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/targets')) {
        return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
          period: '2026-06', outletCount: 3, trend: [],
          kpis: [
            { code: 'MONTH', name: 'Monthly', unit: 'Litre', isPrimary: true, target: 150, achieved: null, pace: null },
            { code: 'SALES', name: 'Sales', unit: 'INR', isPrimary: false, target: 1000, achieved: 500, pace: 0.5, untargetedAchieved: 2300 },
          ],
        } }) });
      }
      if (url.includes('/api/sales/outlets')) return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { outlets: [] } }) });
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { submissions: [] } }) });
    });
    render(<SalesDashboardPage />);
    // round-10 F6: the pace line gives only the days left — the primary's ROW says "No sales yet · target X" once.
    const noSales = await screen.findByText(/^5 days left$/);
    expect(screen.queryByText(/No sales yet · 5 days left/)).not.toBeInTheDocument();
    // re-audit #7: neutral / pending style, never green or red.
    expect(noSales.closest('div')!.className).toContain('text-gray-600');
    expect(screen.queryByText(/150 Litre to go|target met/)).not.toBeInTheDocument();
    // round-3 #2: no sales → neutral grey row, no red "0%".
    const row = screen.getByText('No sales yet · target 150 Litre'); // round-8 #6: the shared pair line
    expect(row.className).toContain('text-gray-500');
    expect(row.className).not.toMatch(/red/);
    expect(screen.getByTestId('sales-kpi-untargeted-SALES').textContent).toBe('+₹2,300 from outlets without a target');
  });

  it('round-6 #8/#9: a MET primary badge states the surplus; a no-data row has no empty bar', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/targets')) {
        return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
          period: '2026-06', outletCount: 3, trend: [],
          kpis: [
            { code: 'MONTH', name: 'Monthly', unit: 'Litre', isPrimary: true, target: 150, achieved: 175.5, pace: 1.17 },
            { code: 'GAP', name: 'Gap', unit: 'INR', isPrimary: false, target: 100, achieved: null, pace: null },
          ],
        } }) });
      }
      if (url.includes('/api/sales/outlets')) return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { outlets: [] } }) });
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { submissions: [] } }) });
    });
    render(<SalesDashboardPage />);
    expect(await screen.findByText('Monthly: ✓ Achieved · +25.5 Litre over 🎉')).toBeInTheDocument();
    const gapRow = screen.getByTestId('sales-kpi-row-GAP').parentElement as HTMLElement;
    expect(gapRow.querySelector('[class~="h-1.5"]')).toBeNull();
  });

  it('a flagged primary WITHOUT a target is never the badge KPI — never "target met 🎉" with nothing to meet (audit #8)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/sales/targets')) {
        return Promise.resolve({ json: () => Promise.resolve({ success: true, data: {
          period: '2026-06', outletCount: 3, trend: [],
          kpis: [
            { code: 'GATE', name: 'Gate', unit: 'INR', isPrimary: true, target: 0, achieved: 2755, pace: null },
            { code: 'MONTH', name: 'Monthly', unit: 'Litre', isPrimary: false, target: 150, achieved: 70, pace: 0.47 },
          ],
        } }) });
      }
      if (url.includes('/api/sales/outlets')) return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { outlets: [] } }) });
      return Promise.resolve({ json: () => Promise.resolve({ success: true, data: { submissions: [] } }) });
    });
    render(<SalesDashboardPage />);
    expect((await screen.findByText(/80 Litre to go/)).textContent).toMatch(/80 Litre to go · 5 days left/);
    expect(screen.queryByText(/target met/)).not.toBeInTheDocument();
    // re-audit #4 + round-10 F7: the target-less Gate row is the neutral "₹2,755 so far" like every screen —
    // never "₹2,755 /—" or "₹2,755/₹0 · 0%" in red.
    const gate = screen.getByTestId('sales-kpi-row-GATE');
    expect(gate.textContent).toContain('₹2,755 so far');
    expect(gate.textContent).not.toContain('/—');
    expect(gate.textContent).not.toMatch(/0%|₹0/);
  });
});
