/// <reference types="vitest/globals" />
/**
 * PDV2 — partnerDashboardV2 (Bajaj trade partner dashboard).
 *
 * Flag ON  → trend chart hidden, "to go" banner shown, this-month-vs-last-month
 *            comparison card present, wholesaler hero shows ENLARGED points (text-4xl).
 * Flag OFF → everything exactly as today (chart shown, no comparison card, no banner,
 *            points stay text-base).
 *
 * The flag is read from the SINGLE /partner/me identity source (usePartnerIdentity →
 * normalized `features.partnerDashboardV2`) — NOT a second hook. The identity hook is
 * mocked here (it does its own fetch in prod), so the page must not fetch /partner/me
 * itself; the no-duplicate-fetch test asserts exactly that.
 *
 * Comparison card unit + title come from the trend response (authoritative even when the
 * partner has history but no current-month target → primary null). Pure month-comparison
 * math is unit-tested at the bottom.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

vi.mock('@/components/charts/achievement-chart', () => ({
  AchievementChart: () => <div data-testid="achievement-chart" />,
}));

vi.mock('@/lib/banner', () => ({
  fetchBanners:             () => Promise.resolve({ banners: [], popups: [] }),
  saveBanners:              () => undefined,
  savePopups:               () => undefined,
  loadBanners:              () => [],
  getActiveBanners:         () => [],
  getActiveBannersFromList: () => [],
  getActivePopup:           () => null,
  shouldShowPopup:          () => false,
  markPopupSeen:            () => undefined,
  getBgStyle:               () => ({}),
  safeCtaUrl: (u?: string) => (u && /^https?:\/\//.test(u) ? u : null),
  toEmbedUrl:               (u: string) => u,
}));

vi.mock('@/app/partner/schemes/portal-api', () => ({
  loadPortalSchemes: () => Promise.resolve([]),
  statusOf:          () => 'NOT_ENROLLED',
}));

// Single identity source — set per-test via the shared ref. features.partnerDashboardV2
// is the ONLY flag source now (no second useTenantFeatures hook).
const identityRef: { current: unknown } = { current: null };
vi.mock('@/lib/partner-identity', () => ({
  usePartnerIdentity: () => identityRef.current,
}));

import { istMonthKey } from '@/lib/ist-date';
import PartnerDashboardPage, { computeMonthComparison, previousMonthKey } from '../page';

// Date-relative month keys (IST) — the merged Performance card derives its months the same
// way, so position-based (computeMonthComparison) and key-based (per-month target) rows align.
const CUR  = istMonthKey(new Date());
const PREV = previousMonthKey();

/** A resolved identity with the given outletType + v2 flag (features normalized upstream). */
function identity(outletType: string, v2: boolean) {
  return {
    businessName: 'Test Firm', outletName: 'Test Outlet', ownerName: 'Owner',
    partnerCode: 'P-1', outletType, hasPointsActivity: true,
    hasPayoutActivity: false, loyaltyEnabled: true,
    features: { partnerDashboardV2: v2 },
    activePartnerId: null, operableOutlets: [], groupOverviewAvailable: false,
    groupParent: null, activeSelectorInvalid: false, loading: false,
  };
}

type Kpi = { code: string; name: string; target: number; achieved: number | null; unit: string };
type TrendResp = { kpiName: string | null; unit: string | null; trend: Array<{ month: string; target: number | null; achieved: number | null }> };

/** Fetch stub: targets + wallet + trend. NOTE: it intentionally has NO /partner/me branch —
 *  if the page ever fetches it, that is the duplicate-fetch regression we guard against. */
function stubFetch(opts: { kpi: Kpi | null; walletPts: number; trend: TrendResp }) {
  return vi.fn((url: string) => {
    if (url.includes('/api/partner/targets/trend')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: opts.trend }) });
    }
    if (url.includes('/api/partner/targets')) {
      const outlets = opts.kpi
        ? [{ outletCode: 'WS-1', outletName: 'Outlet 1', outletType: 'WHOLESALER',
             kpis: [{ ...opts.kpi, pace: null, isPrimary: true }] }]
        : [];
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { period: '2026-10', outlets } }) });
    }
    if (url.includes('/api/wallet/points-credited')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { month: PREV, points: 0 } }) });
    }
    if (url.includes('/api/auth/me')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { user: { channelPartner: { wallets: [{ redeemablePoints: opts.walletPts }] } } } }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ banners: [], popups: [] }) });
  });
}

const CASES_TREND: TrendResp = {
  kpiName: 'Secondary Volume', unit: 'cases',
  trend: [
    { month: PREV, target: 1000, achieved: 800 },   // last month
    { month: CUR,  target: 1000, achieved: 1000 },  // this month
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
  identityRef.current = null;
});

describe('PDV2 — partnerDashboardV2 ON', () => {
  it('hides the chart, shows the merged Performance card + to-go banner, enlarges points, and does NOT re-fetch /partner/me', async () => {
    identityRef.current = identity('WHOLESALER', true);
    const fetchMock = stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: 400, unit: 'cases' }, walletPts: 500, trend: CASES_TREND });
    vi.stubGlobal('fetch', fetchMock);
    render(<PartnerDashboardPage />);

    // The single merged Performance card replaces the chart in v2 (its content is covered in
    // performance-card.test.tsx; here we only assert the v2 GATING).
    expect(await screen.findByText('Performance')).toBeInTheDocument();

    // Trend chart hidden.
    expect(screen.queryByTestId('achievement-chart')).not.toBeInTheDocument();
    expect(screen.queryByText('Target vs. Achievement')).not.toBeInTheDocument();

    // To-go banner from the hero's primary KPI (800 − 400 = 400 cases). Exact text so it
    // can't be confused with the OFF-mode chart footer ("… to go · N days left").
    // (The Target Achievement card's tile now carries the same "to go" line — owner 2026-11-27 — so ≥ 1.)
    expect((await screen.findAllByText('400 cases to go')).length).toBeGreaterThan(0);

    // Enlarged wallet points (500 → the points <p> carries text-3xl).
    expect((await screen.findByText('500')).className).toContain('text-3xl');

    // SINGLE identity source — the page must NOT fetch /partner/me itself (the hook is mocked).
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/api/partner/me'))).toBe(false);
  });
});

describe('PDV2 — partnerDashboardV2 OFF (byte-identical to today)', () => {
  it('shows the trend chart, no Performance card, no to-go banner, points stay text-base', async () => {
    identityRef.current = identity('WHOLESALER', false);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: 400, unit: 'cases' }, walletPts: 500, trend: CASES_TREND }));
    render(<PartnerDashboardPage />);

    expect(await screen.findByTestId('achievement-chart')).toBeInTheDocument();

    // No merged Performance card, no hero to-go banner (the chart's own footer still reads
    // "… to go · N days left" as today — that is a DIFFERENT, non-exact string).
    expect(screen.queryByText('Performance')).not.toBeInTheDocument();
    expect(screen.queryByText('400 cases to go')).not.toBeInTheDocument();

    // Points stay small.
    const ptsEl = await screen.findByText('500');
    expect(ptsEl.className).toContain('text-base');
    expect(ptsEl.className).not.toContain('text-4xl');
  });
});

describe('PDV2 — to-go banner uses the SAME exact remaining>0 condition in all heroes (Finding 3)', () => {
  // 996/1000 rounds to 100% (isMet), but raw remaining is 4 → every hero must still show "4 to go".
  const boundaryTrend: TrendResp = { kpiName: 'Secondary Volume', unit: 'cases', trend: [{ month: CUR, target: 1000, achieved: 996 }] };

  it.each([
    ['WHOLESALER'],
    ['SSS'],        // RetailerHero
    ['SSS_TOT'],    // MTHero
  ])('%s hero shows "4 cases to go" at the 996/1000 rounding boundary', async (outletType) => {
    identityRef.current = identity(outletType, true);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 1000, achieved: 996, unit: 'cases' }, walletPts: 100, trend: boundaryTrend }));
    render(<PartnerDashboardPage />);

    expect((await screen.findAllByText('4 cases to go')).length).toBeGreaterThan(0);
  });
});

describe('re-audit 2026-11-28 — heroes / chart badge', () => {
  it('#8 flag OFF (Deoleo): the SSS hero keeps its original "<n> remaining" line', async () => {
    identityRef.current = identity('SSS', false);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: 400, unit: 'cases' }, walletPts: 0, trend: CASES_TREND }));
    render(<PartnerDashboardPage />);
    expect((await screen.findByTestId('hero-remaining')).textContent).toBe('400 cases remaining');
  });

  it('#8 flag ON: no "remaining" line — the amount is stated once, in the to-go pill', async () => {
    identityRef.current = identity('SSS', true);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: 400, unit: 'cases' }, walletPts: 0, trend: CASES_TREND }));
    render(<PartnerDashboardPage />);
    expect((await screen.findAllByText('400 cases to go')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('hero-remaining')).not.toBeInTheDocument();
  });

  it('#5 MT hero (SSS_TOT): no sales data → no full-target "to go" pill', async () => {
    identityRef.current = identity('SSS_TOT', true);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: null, unit: 'cases' }, walletPts: 0, trend: CASES_TREND }));
    render(<PartnerDashboardPage />);
    // (the v2 Target Achievement card now shows the same pair line — round-8 #6)
    expect((await screen.findAllByText(/No sales yet · target 800 cases/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/800 cases to go/)).not.toBeInTheDocument();
  });

  it('round-3 #2/#4 + round-9 #3/#7: no sales data → hero states "No sales yet · target X" ONCE, no big "—", neutral badge', async () => {
    identityRef.current = identity('SSS', true);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: null, unit: 'cases' }, walletPts: 0, trend: CASES_TREND }));
    const { container } = render(<PartnerDashboardPage />);
    const hero = await screen.findByTestId('hero-no-sales');
    expect(hero.textContent).toBe('No sales yet · target 800 cases');
    // No big "—" figure and no "of X" line in the hero any more.
    expect(container.querySelector('p.text-3xl')).toBeNull();
    expect(screen.queryByText(/^of 800 cases$/)).not.toBeInTheDocument();
    expect(container.innerHTML).not.toMatch(/bg-red-400\/25/);
  });

  it('round-5 #4: no sales data → the hero shows NO big %, no days-left pill and no bar', async () => {
    identityRef.current = identity('SSS', true);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: null, unit: 'cases' }, walletPts: 0, trend: CASES_TREND }));
    render(<PartnerDashboardPage />);
    const noSales = await screen.findByTestId('hero-no-sales');
    const hero = noSales.closest('a') as HTMLElement;
    expect(hero.textContent).not.toMatch(/%|days? left|Last day/);
    expect(hero.querySelector('[class~="h-2"][class~="rounded-full"]')).toBeNull();
  });

  it('round-5 #4: MT rows with no sales data show no %, no pill, no bar', async () => {
    identityRef.current = identity('SSS_TOT', false);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: null, unit: 'cases' }, walletPts: 0, trend: CASES_TREND }));
    render(<PartnerDashboardPage />);
    const line = await screen.findByText(/No sales yet · target 800 cases/);
    const row = line.parentElement as HTMLElement;
    expect(row.textContent).not.toMatch(/%|d left|Last day/);
  });

  it('round-3 #2: MT rows with no sales data are neutral — never a red "critical" badge', async () => {
    identityRef.current = identity('SSS_TOT', false);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: null, unit: 'cases' }, walletPts: 0, trend: CASES_TREND }));
    const { container } = render(<PartnerDashboardPage />);
    // (the v2 Target Achievement card now shows the same pair line — round-8 #6)
    expect((await screen.findAllByText(/No sales yet · target 800 cases/)).length).toBeGreaterThan(0);
    expect(container.innerHTML).not.toMatch(/bg-red-400\/25/);
  });

  it('round-6 #8: a MET primary states the surplus — "✓ Achieved · +200 cases over 🎉"', async () => {
    identityRef.current = identity('SSS', false);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: 1000, unit: 'cases' }, walletPts: 0, trend: CASES_TREND }));
    render(<PartnerDashboardPage />);
    expect((await screen.findByTestId('hero-achieved')).textContent).toBe('✓ Achieved · +200 cases over 🎉');
  });

  it('round-7 #5: a MET MT row shows the exact pair + "✓ Achieved · +X over"', async () => {
    identityRef.current = identity('SSS_TOT', false);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: 1000, unit: 'cases' }, walletPts: 0, trend: CASES_TREND }));
    render(<PartnerDashboardPage />);
    expect((await screen.findByTestId('mt-achieved-SV')).textContent).toBe('✓ Achieved · +200 cases over');
    expect(screen.getByText('1,000 of 800 cases')).toBeInTheDocument();
  });

  it('#7 flag OFF chart badge: "No sales yet" uses the neutral style, never green (the chart card has no KPI row, so its badge says it once)', async () => {
    identityRef.current = identity('WHOLESALER', false);
    vi.stubGlobal('fetch', stubFetch({ kpi: { code: 'SV', name: 'Secondary Volume', target: 800, achieved: null, unit: 'cases' }, walletPts: 0, trend: CASES_TREND }));
    render(<PartnerDashboardPage />);
    const badge = (await screen.findByText(/No sales yet · \d+ days? left/)).closest('div')!;
    expect(badge.className).toContain('text-gray-600');
    expect(badge.className).not.toContain('emerald');
  });
});

describe('PDV2 — computeMonthComparison (pure math)', () => {
  it('current vs last month with delta + %-change', () => {
    const cmp = computeMonthComparison([
      { month: '2026-09', target: 1000, achieved: 800 },
      { month: '2026-10', target: 1000, achieved: 1000 },
    ]);
    expect(cmp).toEqual({ current: 1000, previous: 800, delta: 200, pctChange: 25 });
  });

  it('negative change rounds the %-drop', () => {
    const cmp = computeMonthComparison([
      { month: '2026-09', target: 1000, achieved: 1000 },
      { month: '2026-10', target: 1000, achieved: 750 },
    ]);
    expect(cmp).toEqual({ current: 750, previous: 1000, delta: -250, pctChange: -25 });
  });

  it('no previous month → previous/delta/pctChange null (no NaN)', () => {
    const cmp = computeMonthComparison([{ month: '2026-10', target: 1000, achieved: 500 }]);
    expect(cmp).toEqual({ current: 500, previous: null, delta: null, pctChange: null });
  });

  it('previous month zero → delta kept, pctChange null (no Infinity)', () => {
    const cmp = computeMonthComparison([
      { month: '2026-09', target: 1000, achieved: 0 },
      { month: '2026-10', target: 1000, achieved: 300 },
    ]);
    expect(cmp).toEqual({ current: 300, previous: 0, delta: 300, pctChange: null });
  });

  it('round-5 #5: null achieved stays null ("No sales yet"), never coerced to 0; empty series → current null', () => {
    expect(computeMonthComparison([]).current).toBeNull();
    const cmp = computeMonthComparison([
      { month: '2026-09', target: 1000, achieved: null },
      { month: '2026-10', target: 1000, achieved: null },
    ]);
    expect(cmp).toEqual({ current: null, previous: null, delta: null, pctChange: null });
  });
});
