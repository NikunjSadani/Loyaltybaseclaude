/**
 * My Team — ₹-line badge (tenant flag `teamBadgeSalesVsTarget`, owner 2026-12-22, Bajaj).
 *
 * SB1: badgeBasis SALES_VS_TARGET → each member badge = the server's ₹ sales ÷ ₹ target (Manoj: 30,77,012 / 65,30,958
 *      → 47%), NOT the KPI average (21%); colour thresholds unchanged.
 * SB2: no ₹ target → badge "—"; target but no sales → "No sales yet".
 * SB3: sort labels become Lowest / Highest achievement (₹ sales vs target); Lowest = server order; Highest = badge
 *      descending, no-% members last, ties stable — the order always matches the badges.
 * SB4: no badgeBasis (Deoleo / flag OFF) → badge = KPI average, today's sort labels, no "Highest"; a stale
 *      sort=HIGHEST_PCT in the URL falls back to the server order.
 * SB5: sortTeamMembers HIGHEST_PCT unit rules.
 */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';

const replace = vi.fn();
let currentSearch = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace, back: vi.fn() }),
  usePathname: () => '/sales/team',
  useSearchParams: () => new URLSearchParams(currentSearch),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

import { TeamViewScreen } from '../team-view-screen';
import { sortTeamMembers, teamSortOptions, parseTeamSort, isTeamSortOffered, salesBadgeLabel } from '@/lib/sales-team';

const KPIS = [
  { code: 'TOTAL', label: 'Total', unit: 'INR', rollup: 'SUM' as const },
  { code: 'LINES', label: 'Lines', unit: 'Lines', rollup: 'SUM' as const },
];
const money = (achieved: number | null, target: number | null) =>
  ({ achieved, target, untargeted: 0, outletsWithTarget: 3, outletsAtTarget: achieved === null ? null : 1, excludedTarget: 0, excludedOutlets: 0 });
const member = (
  id: string, name: string, total: unknown, score: number | null,
  salesPct?: number | null, salesPctStatus?: 'OK' | 'NO_TARGET' | 'NO_DATA',
) => ({
  id, name, roleLabel: 'ASM', employeeCode: id.toUpperCase(), mobile: '', teamSize: 2,
  outlets: 5, kycDone: 5, kycPending: 0,
  kpiPercents: { TOTAL: score, LINES: null }, kpiStatuses: { TOTAL: 'OK', LINES: 'NO_TARGET' },
  score, scoreStatus: score === null ? 'NO_TARGET' : 'OK', total,
  ...(salesPct !== undefined ? { salesPct, salesPctStatus } : {}),
});

// SERVER order for a SALES_VS_TARGET tenant: badge ascending, then No sales yet, then no ₹ target.
const SALES = {
  mode: 'OVERVIEW' as const,
  kpis: KPIS,
  moneyKpi: { code: 'TOTAL', label: 'Total', unit: 'INR', rollup: 'SUM' as const },
  badgeBasis: 'SALES_VS_TARGET' as const,
  // Server team pair 50,00,000 / 1,00,00,000 → salesPct 50 (the tile); avgScore 30 is the KPI-average tile (flag OFF).
  summary: { outlets: 20, kycDone: 20, kycPending: 0, avgScore: 30, total: money(5000000, 10000000), salesPct: 50, salesPctStatus: 'OK' as const },
  members: [
    member('p', 'Priya', money(1000, 10000), 90, 10, 'OK'),
    member('m', 'Manoj Sharma', money(3077012, 6530958), 21, 47, 'OK'),
    member('r', 'Ravi', money(5000, 10000), 70, 50, 'OK'),
    member('s', 'Sunil', money(5000, 10000), 5, 50, 'OK'),          // tie with Ravi → stable
    member('n', 'Neha', money(null, 10000), 40, null, 'NO_DATA'),  // target, no sales yet
    member('z', 'Zoya', money(2000, null), 60, null, 'NO_TARGET'), // no ₹ target → "—", last
  ],
  filterOptions: { outletTypes: [], programs: [], kpis: KPIS },
};
const { badgeBasis: _drop, ...DEOLEO_BASE } = SALES;
const { salesPct: _sp, salesPctStatus: _ss, ...DEOLEO_SUMMARY } = SALES.summary;
const DEOLEO = { ...DEOLEO_BASE, summary: DEOLEO_SUMMARY, members: SALES.members.map(({ salesPct: _a, salesPctStatus: _b, ...m }: any) => m) };

function stub(data: unknown) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data }) })));
}
const NAME_RE = /^(Priya|Manoj Sharma|Ravi|Sunil|Neha|Zoya)$/;
const names = () => screen.getAllByText(NAME_RE).map((n) => n.textContent);
/** The badge right next to a member's name. */
const badgeOf = (name: string) => screen.getByText(name).nextElementSibling as HTMLElement;

describe('My Team — ₹-line badge (teamBadgeSalesVsTarget)', () => {
  beforeEach(() => { currentSearch = ''; replace.mockClear(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('SB1: Manoj badge = 47% (₹30,77,012 of ₹65,30,958), not the KPI average 21%; same colour rules', async () => {
    stub(SALES);
    render(<TeamViewScreen />);
    await screen.findByText('Manoj Sharma');
    expect(screen.getByTestId('team-money-m')).toHaveTextContent('₹30,77,012 of ₹65,30,958 sales · ₹34,53,946 to go');
    const b = badgeOf('Manoj Sharma');
    expect(b).toHaveTextContent(/^₹47%$/); // tiny visible "₹" prefix sets it apart from the KPI chips
    expect(b).toHaveAttribute('aria-label', '₹ sales vs target: 47%');
    expect(b).toHaveAttribute('title', '₹ sales vs target: 47%');
    expect(screen.getByRole('img', { name: '₹ sales vs target: 47%' })).toBe(b);
    expect(b.className).toMatch(/text-red-600/); // < 60 → red, as today
    expect(badgeOf('Ravi')).toHaveTextContent(/^₹50%$/);
    // The KPI grid chips still show the per-KPI %s.
    expect(screen.getByTestId('team-kpi-chip-m-TOTAL')).toHaveTextContent('21%');
  });

  it('SB2: no ₹ target → "—"; a target with no sales yet → "No sales yet"', async () => {
    stub(SALES);
    render(<TeamViewScreen />);
    await screen.findByText('Zoya');
    expect(badgeOf('Zoya')).toHaveTextContent(/^₹—$/);
    expect(badgeOf('Zoya')).toHaveAttribute('aria-label', 'No ₹ target');
    expect(badgeOf('Neha')).toHaveTextContent(/^No sales yet$/); // no "₹" before the words
    expect(badgeOf('Neha')).toHaveAttribute('aria-label', '₹ sales vs target: No sales yet');
    expect(document.body.textContent).not.toMatch(/Infinity|NaN/);
  });

  it('SB3: sort labels = Lowest / Highest achievement; Lowest = server order; Highest = badge desc, no-% last, ties stable', async () => {
    stub(SALES);
    render(<TeamViewScreen />);
    await screen.findByText('Manoj Sharma');
    const select = screen.getByLabelText('Sort team members') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([
      'Lowest achievement (₹ sales vs target)', 'Highest achievement (₹ sales vs target)', 'Most to go', 'Closest to target',
    ]);
    expect(names()).toEqual(['Priya', 'Manoj Sharma', 'Ravi', 'Sunil', 'Neha', 'Zoya']);
    fireEvent.change(select, { target: { value: 'HIGHEST_PCT' } });
    expect(names()).toEqual(['Ravi', 'Sunil', 'Manoj Sharma', 'Priya', 'Neha', 'Zoya']);
    // The order matches the badges shown.
    expect(names().map((n) => badgeOf(n!).textContent)).toEqual(['₹50%', '₹50%', '₹47%', '₹10%', 'No sales yet', '₹—']);
    expect(replace).toHaveBeenLastCalledWith('/sales/team?sort=HIGHEST_PCT', { scroll: false });
  });

  it('SB4: Deoleo / flag OFF (no badgeBasis) → KPI-average badge, today\'s labels, no Highest; stale HIGHEST_PCT → server order', async () => {
    currentSearch = 'sort=HIGHEST_PCT';
    stub(DEOLEO);
    render(<TeamViewScreen />);
    await screen.findByText('Manoj Sharma');
    expect(badgeOf('Manoj Sharma')).toHaveTextContent(/^21%$/);
    expect(badgeOf('Zoya')).toHaveTextContent(/^60%$/);
    expect(badgeOf('Manoj Sharma')).not.toHaveAttribute('aria-label'); // no ₹-badge markup when the flag is OFF
    expect(screen.queryByTestId('team-sales-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('team-badge-fallback-note')).not.toBeInTheDocument();
    const select = screen.getByLabelText('Sort team members') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Lowest score (avg of all KPIs)', 'Most to go', 'Closest to target']);
    expect(select.value).toBe('LOWEST_PCT');
    expect(names()).toEqual(['Priya', 'Manoj Sharma', 'Ravi', 'Sunil', 'Neha', 'Zoya']); // the server order, untouched
  });

  it('SB6: flag ON → 4th tile "₹ achieved" (full name in aria-label + title) = the server team %; no ₹ target → "—"', async () => {
    stub(SALES);
    const { unmount } = render(<TeamViewScreen />);
    await screen.findByText('Manoj Sharma');
    const tile = screen.getByTestId('team-tile-team-achievement');
    expect(tile.querySelector('[data-testid="team-tile-value"]')).toHaveTextContent(/^50%$/);
    expect(tile).toHaveTextContent('₹ achieved');
    expect(tile).toHaveAttribute('title', 'Team achievement (₹ sales vs target)');
    expect(tile).toHaveAttribute('aria-label', 'Team achievement (₹ sales vs target): 50%');
    expect(screen.queryByTestId('team-tile-Avg Score')).not.toBeInTheDocument();
    unmount();
    stub({ ...SALES, summary: { ...SALES.summary, total: money(2000, null), salesPct: null, salesPctStatus: 'NO_TARGET' } });
    render(<TeamViewScreen />);
    await screen.findByText('Manoj Sharma');
    const t2 = screen.getByTestId('team-tile-team-achievement');
    expect(t2.querySelector('[data-testid="team-tile-value"]')).toHaveTextContent(/^—$/);
  });

  it('SB7: Deoleo / flag OFF → 4th tile is today\'s "Avg Score" (KPI average), no title/aria-label on any tile', async () => {
    stub(DEOLEO);
    render(<TeamViewScreen />);
    await screen.findByText('Manoj Sharma');
    const tile = screen.getByTestId('team-tile-Avg Score');
    expect(tile.querySelector('[data-testid="team-tile-value"]')).toHaveTextContent(/^30%$/);
    for (const id of ['Outlets', 'KYC Done', 'KYC Pending', 'Avg Score']) {
      const t = screen.getByTestId(`team-tile-${id}`);
      expect(t).not.toHaveAttribute('title');
      expect(t).not.toHaveAttribute('aria-label');
      expect(t).not.toHaveAttribute('role');
    }
    expect(screen.queryByTestId('team-tile-team-achievement')).not.toBeInTheDocument();
  });

  it('SB8: flag ON but this filter has no ₹ line (KPI_AVERAGE) → KPI-average badge + a visible note', async () => {
    stub({ ...DEOLEO, badgeFallback: 'KPI_AVERAGE' });
    render(<TeamViewScreen />);
    await screen.findByText('Manoj Sharma');
    expect(screen.getByTestId('team-badge-fallback-note')).toHaveTextContent('Badge shows KPI average — no ₹ target for this filter');
    expect(badgeOf('Manoj Sharma')).toHaveTextContent(/^21%$/);
  });

  it('SB9: flag ON, a different ₹ KPI for this filter (OTHER_RUPEE_KPI) → named in the tile title and the badge label', async () => {
    stub({ ...SALES, badgeFallback: 'OTHER_RUPEE_KPI', moneyKpi: { code: 'SEC', label: 'Secondary', unit: 'INR', rollup: 'SUM' } });
    render(<TeamViewScreen />);
    await screen.findByText('Manoj Sharma');
    expect(screen.getByTestId('team-tile-team-achievement')).toHaveAttribute('title', 'Team achievement (₹ sales vs target) — Secondary');
    expect(badgeOf('Manoj Sharma')).toHaveAttribute('aria-label', '₹ Secondary sales vs target: 47%');
    expect(screen.queryByTestId('team-badge-fallback-note')).not.toBeInTheDocument();
  });

  it('SB10: a sort the view does not offer is dropped from drill-down links; offered sorts are carried as before', async () => {
    const SINGLE = {
      mode: 'SINGLE' as const,
      member: null,
      summary: { outlets: 5, kycDone: 5, kycPending: 0, avgTargetPct: 33, avgTargetStatus: 'OK' as const, total: money(1000, 10000) },
      members: [{
        id: 'm', name: 'Manoj Sharma', employeeCode: 'M', mobile: '', role: 'ASM', roleLabel: 'ASM', teamSize: 2,
        outlets: 5, kycDone: 5, kycPending: 0, outletsAchieved: 1, outletsWithTarget: 3, achievedPct: 33, achievedStatus: 'OK',
        total: money(1000, 10000),
      }],
      filterOptions: { outletTypes: [], programs: [], kpis: KPIS },
      kpiCode: 'TOTAL',
      moneyKpi: { code: 'TOTAL', label: 'Total', unit: 'INR', rollup: 'SUM' as const },
    };
    currentSearch = 'kpi=TOTAL&sort=HIGHEST_PCT';
    stub(SINGLE);
    const { unmount } = render(<TeamViewScreen />);
    await screen.findByText('Manoj Sharma');
    expect(screen.getByText('Manoj Sharma').closest('a')).toHaveAttribute('href', '/sales/team/m?kpi=TOTAL');
    unmount();
    currentSearch = 'kpi=TOTAL&sort=MOST_TO_GO';
    stub(SINGLE);
    render(<TeamViewScreen />);
    await screen.findByText('Manoj Sharma');
    expect(screen.getByText('Manoj Sharma').closest('a')).toHaveAttribute('href', '/sales/team/m?kpi=TOTAL&sort=MOST_TO_GO');
  });

  it('SB5: sortTeamMembers HIGHEST_PCT + option helpers + salesBadgeLabel', () => {
    expect(salesBadgeLabel(47, 'OK')).toBe('₹ sales vs target: 47%');
    expect(salesBadgeLabel(null, 'NO_TARGET')).toBe('No ₹ target');
    expect(salesBadgeLabel(null, 'NO_DATA')).toBe('₹ sales vs target: No sales yet');
    const rows: { id: string; p: number | null; total?: null }[] = [
      { id: 'a', p: 10 }, { id: 'b', p: null }, { id: 'c', p: 47 }, { id: 'd', p: 47 }, { id: 'e', p: 0 },
    ];
    expect(sortTeamMembers(rows, 'HIGHEST_PCT', (r) => r.p).map((r) => r.id)).toEqual(['c', 'd', 'a', 'e', 'b']);
    expect(sortTeamMembers(rows, 'HIGHEST_PCT').map((r) => r.id)).toEqual(['a', 'b', 'c', 'd', 'e']); // no getter → server order
    expect(parseTeamSort('HIGHEST_PCT')).toBe('HIGHEST_PCT');
    expect(isTeamSortOffered('HIGHEST_PCT', 'OVERVIEW', 'SALES_VS_TARGET')).toBe(true);
    expect(isTeamSortOffered('HIGHEST_PCT', 'OVERVIEW')).toBe(false);
    expect(isTeamSortOffered('HIGHEST_PCT', 'SINGLE', 'SALES_VS_TARGET')).toBe(false);
    expect(teamSortOptions('SINGLE', 'SALES_VS_TARGET')[0].label).toBe('Lowest % (outlets at target)');
  });
});
