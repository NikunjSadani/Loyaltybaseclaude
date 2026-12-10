/// <reference types="vitest/globals" />
/**
 * Admin Program Health Dashboard — REAL data wiring.
 *
 * The page is 100% wired to GET /api/admin/dashboard/program-health. These tests prove:
 *  - RD1: the HERO primary-KPI achievement % renders from the fetched payload
 *  - RD2: the participation rate renders from the payload
 *  - RD3: a points-economy value renders from the payload
 *  - RD4: on fetch rejection an error state shows and NO fabricated numbers appear
 */

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import ProgramHealthPage from '../page';

// recharts' ResponsiveContainer measures 0×0 in jsdom and warns; stub it to a plain div
// so the chart children mount without noise. The page's data assertions don't depend on
// the SVG rendering.
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
      <div style={{ width: 600, height: 220 }}>{children}</div>
    ),
  };
});

const PAYLOAD = {
  scope: { tenant: 'Deoleo', generatedAt: '2026-06-27T08:30:00.000Z', period: '2026-06' },
  activation: {
    registered: 1000,
    kycApproved: 734,
    firstEarn: 600,
    firstRedeem: 220,
    medianTimeToActivateDays: 4.5,
  },
  participation: {
    addressable: 1000,
    activeEarnersThisMonth: 420,
    activeRatePct: 42.0,
    trend: [
      { month: '2026-01', activeEarners: 100 },
      { month: '2026-02', activeEarners: 180 },
      { month: '2026-03', activeEarners: 250 },
      { month: '2026-04', activeEarners: 320 },
      { month: '2026-05', activeEarners: 390 },
      { month: '2026-06', activeEarners: 420 },
    ],
  },
  pointsEconomy: {
    issued: 1250000,
    redeemed: 480000,
    outstandingLiabilityPoints: 3400000,
    outstandingLiabilityRupees: 340000,
    breakagePct: 3.2,
    expiringIn30dPoints: 95000,
  },
  targetAchievement: {
    period: '2026-06',
    primary: {
      kpiCode: 'VOL',
      kpiName: 'Volume',
      unit: 'cases',
      target: 20000,
      achieved: 14500,
      pct: 72.5,
      isPrimary: true,
    },
    kpis: [
      { kpiCode: 'VOL', kpiName: 'Volume', unit: 'cases', target: 20000, achieved: 14500, pct: 72.5, isPrimary: true },
      { kpiCode: 'NEW', kpiName: 'New Outlets', unit: '', target: 0, achieved: 30, pct: null, isPrimary: false },
    ],
  },
  redemptions: {
    period: '2026-06',
    byMode: [
      { mode: 'UPI', count: 120, points: 60000, valueRupees: 6000 },
      { mode: 'GIFT_CARD', count: 40, points: 20000, valueRupees: 2000 },
    ],
    fulfilment: [
      { status: 'DELIVERED', count: 130 },
      { status: 'PENDING', count: 30 },
    ],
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

describe('Admin Program Health Dashboard — real data', () => {
  it('round-6 #1: a KPI with NO sales data → neutral "No sales yet", no % (never 0%)', async () => {
    const noData = JSON.parse(JSON.stringify(PAYLOAD));
    noData.targetAchievement.primary = { ...noData.targetAchievement.primary, achieved: null, pct: null };
    noData.targetAchievement.kpis[0] = { ...noData.targetAchievement.kpis[0], achieved: null, pct: null };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(noData) }));
    render(<ProgramHealthPage />);
    expect(await screen.findByTestId('primary-kpi-no-sales')).toHaveTextContent('No sales yet');
    expect(await screen.findByTestId('primary-kpi-pct')).toHaveTextContent('—');
    expect(screen.getByTestId('ph-kpi-achieved-VOL')).toHaveTextContent('No sales yet');
  });

  it('round-10 F5: NO target (sum 0) + no data → "—", never "No sales yet"', async () => {
    const noTgt = JSON.parse(JSON.stringify(PAYLOAD));
    noTgt.targetAchievement.primary = { ...noTgt.targetAchievement.primary, target: 0, achieved: null, pct: null };
    noTgt.targetAchievement.kpis[0] = { ...noTgt.targetAchievement.kpis[0], target: 0, achieved: null, pct: null };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(noTgt) }));
    render(<ProgramHealthPage />);
    expect(await screen.findByTestId('primary-kpi-no-target')).toHaveTextContent('—');
    expect(screen.queryByTestId('primary-kpi-no-sales')).not.toBeInTheDocument();
    expect(screen.getByTestId('ph-kpi-achieved-VOL').textContent).toBe('—');
  });

  it('RD1: renders the HERO primary-KPI achievement % from the payload', async () => {
    mockFetchOk();
    render(<ProgramHealthPage />);
    // the primary KPI % is unique to the hero big stat
    const pct = await screen.findByTestId('primary-kpi-pct');
    // Round-5 sweep: the shared floored whole % (72.5 → 72%), same as every sales / partner screen.
    expect(pct).toHaveTextContent('72%');
    expect(pct.textContent).not.toContain('72.5');
    // achieved / target proves the rollup numbers came from the payload
    expect(await screen.findByTestId('primary-kpi-achieved')).toHaveTextContent('14,500');
  });

  it('RD2: renders the participation rate from the payload', async () => {
    mockFetchOk();
    render(<ProgramHealthPage />);
    const rate = await screen.findByTestId('participation-rate');
    expect(rate).toHaveTextContent('42.0%');
    expect(await screen.findByText('420 / 1,000 active earners')).toBeInTheDocument();
  });

  it('RD3: renders a points-economy value from the payload', async () => {
    mockFetchOk();
    render(<ProgramHealthPage />);
    // breakage % is unique to the points-economy section
    expect(await screen.findByText('3.2%')).toBeInTheDocument();
    // issued points
    expect(await screen.findByText(/12,50,000/)).toBeInTheDocument();
  });

  describe('Redeemed card = NET + breakdown (owner 2026-12-09)', () => {
    async function renderWith(pe: Record<string, unknown>) {
      const p = JSON.parse(JSON.stringify(PAYLOAD));
      p.pointsEconomy = { ...p.pointsEconomy, ...pe };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(p) }));
      render(<ProgramHealthPage />);
      return screen.findByTestId('pe-redeemed');
    }

    it('net big number + "deducted − refunded (9 failed orders)" sub-line, Indian formatting', async () => {
      const card = await renderWith({
        redeemed: 415275, redeemedGross: 463476, refunded: 48201, refundedOrders: 9, refundedOrdersByStatus: { FAILED: 9 },
      });
      expect(card).toHaveTextContent('4,15,275');
      expect(card).toHaveTextContent('4,63,476 deducted − 48,201 refunded (9 failed orders)');
      expect(card).not.toHaveTextContent('REDEEM points');
    });

    it('one refunded order → singular wording', async () => {
      const one = await renderWith({
        redeemed: 900, redeemedGross: 1000, refunded: 100, refundedOrders: 1, refundedOrdersByStatus: { CANCELLED: 1 },
      });
      expect(one).toHaveTextContent('1,000 deducted − 100 refunded (1 cancelled order)');
    });

    it('mixed statuses list each one; an unknown status reads "other"', async () => {
      const card = await renderWith({
        redeemed: 700, redeemedGross: 1000, refunded: 300, refundedOrders: 4,
        refundedOrdersByStatus: { CANCELLED: 1, FAILED: 2, UNKNOWN: 1 },
      });
      expect(card).toHaveTextContent('1,000 deducted − 300 refunded (4 orders: 2 failed, 1 cancelled, 1 other)');
    });

    it('refunds the API could not net are said out loud, never hidden (audit fix 2026-12-09)', async () => {
      const card = await renderWith({
        redeemed: 900, redeemedGross: 1000, refunded: 100, refundedOrders: 1, refundedOrdersByStatus: { FAILED: 1 },
        refundsNotNetted: { count: 2, points: 85 },
      });
      expect(card).toHaveTextContent(
        '1,000 deducted − 100 refunded (1 failed order) · 85 more refunded (2 refunds) not subtracted — no matching deduction record',
      );
    });

    it('zero not-netted refunds → no "not subtracted" part', async () => {
      const zero = await renderWith({
        redeemed: 500, redeemedGross: 500, refunded: 0, refundedOrders: 0, refundedOrdersByStatus: {}, refundsNotNetted: { count: 0, points: 0 },
      });
      expect(zero).toHaveTextContent('points deducted for redemptions');
      expect(zero).not.toHaveTextContent('not subtracted');
    });

    it('no refunds → no refund part; an older API (no breakdown) keeps the old sub', async () => {
      const none = await renderWith({ redeemed: 500, redeemedGross: 500, refunded: 0, refundedOrders: 0, refundedOrdersByStatus: {} });
      expect(none).toHaveTextContent('points deducted for redemptions');
      expect(none).not.toHaveTextContent('refunded');
    });

    it('older API payload (no breakdown fields) → "REDEEM points"', async () => {
      const old = await renderWith({});
      expect(old).toHaveTextContent('4,80,000');
      expect(old).toHaveTextContent('REDEEM points');
    });
  });

  it('RD4: on fetch failure shows an error state and NO fabricated numbers', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);

    render(<ProgramHealthPage />);

    expect(await screen.findByTestId('program-health-error')).toBeInTheDocument();

    // none of the real payload literals should be present (we never received them) and
    // there must be no fabricated fallback numbers either.
    expect(screen.queryByTestId('primary-kpi-pct')).not.toBeInTheDocument();
    expect(screen.queryByText('72.5%')).not.toBeInTheDocument();
    expect(screen.queryByText('42.0%')).not.toBeInTheDocument();
    expect(screen.queryByTestId('participation-rate')).not.toBeInTheDocument();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });
});
