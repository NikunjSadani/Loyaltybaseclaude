/**
 * My-Team MONEY LINE + sort + team totals (owner-approved 2026-12-15, platform-wide).
 * Population everywhere: KYC-approved, ACTIVE outlets (the % and the ₹ count the same set).
 *
 * TM-M1: "<KPI>: N of M outlets at target" + "achieved of target sales · to go" + an accessible bar.
 * TM-M2: ₹ met + every targeted outlet met → "✓ Achieved"; ₹ met but outlets short → "✓ Total met · N outlets still short".
 * TM-M3: no sales → the card says "Target ₹X" only (its % chip states "No sales yet" — once per card);
 *        no counted target but targets on excluded outlets → stated, never "no target set".
 * TM-M4: a non-INR KPI uses its unit; an OUTLET_COUNT KPI reads in outlets (never a summed amount).
 * TM-M5: the team-total strip shows the SERVER total + the "each outlet counts once" hint + population label.
 * TM-M6: Sort — own row, default = server order, money orders (short → met-but-short → met → none), URL-persisted.
 * TM-M7: per-KPI team totals — collapsed on My Team, open on a drill-down.
 * TM-M8: an older payload (no money fields) renders as before.
 * TM-M9: negative untargeted sales (returns) are shown, not dropped.
 */
import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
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
import { sortTeamMembers, toGoOf, teamFilterQuery, parseTeamSort } from '@/lib/sales-team';

const KPIS = [
  { code: 'TOTAL', label: 'Total', unit: 'INR', rollup: 'SUM' as const },
  { code: 'LINES', label: 'Lines', unit: 'Lines', rollup: 'SUM' as const },
];
const money = (achieved: number | null, target: number | null, extra: Record<string, unknown> = {}) =>
  ({ achieved, target, untargeted: 0, outletsWithTarget: 0, outletsAtTarget: 0, excludedTarget: 0, excludedOutlets: 0, ...extra });
const member = (id: string, name: string, total: unknown, score: number | null) => ({
  id, name, roleLabel: 'ISR', employeeCode: id.toUpperCase(), mobile: '', teamSize: 0,
  outlets: 5, kycDone: 5, kycPending: 0,
  kpiPercents: { TOTAL: score, LINES: null }, score, total,
});

// Server order (lowest score first): A(10) B(20) C(30) F(35) D(40) E(null)
const OVERVIEW = {
  mode: 'OVERVIEW' as const,
  kpis: KPIS,
  moneyKpi: { code: 'TOTAL', label: 'Total', unit: 'INR', rollup: 'SUM' as const },
  summary: {
    outlets: 25, kycDone: 25, kycPending: 0, avgScore: 25,
    // The SERVER team total (unique outlets) — deliberately NOT the sum of the rows below.
    total: money(300000, 900000, { outletsWithTarget: 25, outletsAtTarget: 9 }),
    kpiValues: {
      TOTAL: money(300000, 900000, { outletsWithTarget: 25, outletsAtTarget: 9 }),
      LINES: money(42, null),
    },
  },
  members: [
    member('a', 'Asha', money(120000, 400000, { outletsWithTarget: 10, outletsAtTarget: 3 }), 10), // ₹2,80,000 to go
    member('b', 'Bala', money(95000, 100000, { outletsWithTarget: 4, outletsAtTarget: 3 }), 20),   // ₹5,000 to go
    member('c', 'Chetan', money(210000, 200000, { outletsWithTarget: 4, outletsAtTarget: 4 }), 30), // fully met
    member('f', 'Farah', money(110000, 100000, { outletsWithTarget: 5, outletsAtTarget: 3 }), 35),  // ₹ met, 2 outlets short
    member('d', 'Divya', money(null, 150000, { outletsWithTarget: 6, outletsAtTarget: null }), 40), // no sales yet
    member('e', 'Esha', money(5000, null, { excludedTarget: 50000, excludedOutlets: 2, excludedSales: 500, excludedSalesOutlets: 1,
      excludedReasons: { 'outlet inactive': 1, 'KYC not approved': 1 } } as never), null),                // no counted target
  ],
  filterOptions: { outletTypes: [], programs: [], kpis: KPIS },
};

function stub(data: unknown) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data }) })));
}
const names = () => screen.getAllByText(/^(Asha|Bala|Chetan|Farah|Divya|Esha)$/).map((n) => n.textContent);

describe('My Team — money line, sort, team totals', () => {
  beforeEach(() => { currentSearch = ''; replace.mockClear(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('TM-M1: outlets-at-target line + "achieved of target sales · to go" + an accessible progress bar', async () => {
    stub(OVERVIEW);
    render(<TeamViewScreen />);
    const line = await screen.findByTestId('team-money-a');
    expect(screen.getByTestId('team-money-a-outlets')).toHaveTextContent('Total: 3 of 10 outlets at target');
    expect(line).toHaveTextContent('₹1,20,000 of ₹4,00,000 sales · ₹2,80,000 to go');
    const bar = within(line).getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '30');
    expect(bar).toHaveAttribute('aria-label', 'Total: ₹1,20,000 of ₹4,00,000 sales · ₹2,80,000 to go');
  });

  it('TM-M2: fully met → ✓ Achieved; ₹ met but outlets short → "✓ Total met · 2 outlets still short"', async () => {
    stub(OVERVIEW);
    render(<TeamViewScreen />);
    const c = await screen.findByTestId('team-money-c');
    expect(c).toHaveTextContent('✓ Achieved · +₹10,000 over');
    expect(c).not.toHaveTextContent('to go');
    expect(within(c).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
    const f = screen.getByTestId('team-money-f');
    expect(f).toHaveTextContent('₹1,10,000 of ₹1,00,000 sales · ✓ Total met · 2 outlets still short');
    expect(f).not.toHaveTextContent('✓ Achieved');
    expect(f).toHaveAttribute('data-status', 'metButShort');
  });

  it('TM-M3: no sales → "Target ₹X" only (chip already says No sales yet); excluded targets are stated, never "no target"', async () => {
    stub(OVERVIEW);
    render(<TeamViewScreen />);
    const d = await screen.findByTestId('team-money-d');
    expect(d).toHaveTextContent('Target ₹1,50,000');
    expect(d).not.toHaveTextContent('No sales yet');
    expect(within(d).queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByTestId('team-money-d-outlets')).toHaveTextContent('Total: 6 outlets with a target');
    const e = screen.getByTestId('team-money-e');
    // Target AND sales at excluded outlets, one compact line, grouped by reason (never per outlet).
    expect(e).toHaveTextContent('Not counted: ₹50,000 target + ₹500 sales at 2 outlets — KYC not approved (1), outlet inactive (1)');
    expect(e).not.toHaveTextContent('no target set');
    expect(within(e).queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('TM-M3b: SINGLE row with no sales — the badge says "No sales yet" ONCE; the money line says only "Target"', async () => {
    stub({
      mode: 'SINGLE', member: null, kpiCode: 'TOTAL',
      moneyKpi: { code: 'TOTAL', label: 'Total', unit: 'INR', rollup: 'SUM' },
      summary: { outlets: 5, kycDone: 5, kycPending: 0, avgTargetPct: null, avgTargetStatus: 'NO_DATA', total: money(null, 50000, { outletsWithTarget: 2, outletsAtTarget: null }) },
      members: [{
        id: 'a', name: 'Asha', employeeCode: 'A', mobile: '', role: 'ISR', roleLabel: 'ISR', teamSize: 0,
        outlets: 5, kycDone: 5, kycPending: 0, outletsAchieved: null, outletsWithTarget: 2, achievedPct: null, achievedStatus: 'NO_DATA',
        total: money(null, 50000, { outletsWithTarget: 2, outletsAtTarget: null }),
      }],
      filterOptions: { outletTypes: [], programs: [], kpis: KPIS },
    });
    render(<TeamViewScreen />);
    await screen.findByText('Asha');
    const row = screen.getByTestId('team-money-a').closest('a')!;
    expect(within(row).getAllByText(/No sales yet/)).toHaveLength(1);
    expect(screen.getByTestId('team-money-a')).toHaveTextContent('Target ₹50,000');
  });

  it('TM-M4: a non-INR money KPI uses its unit (SINGLE mode); returns at untargeted outlets are not dropped', async () => {
    stub({
      mode: 'SINGLE', member: null, kpiCode: 'LINES',
      moneyKpi: { code: 'LINES', label: 'Lines', unit: 'Lines', rollup: 'SUM' },
      summary: { outlets: 5, kycDone: 5, kycPending: 0, avgTargetPct: 40, total: money(4, 10, { untargeted: 3, outletsWithTarget: 5, outletsAtTarget: 2 }) },
      members: [{
        id: 'a', name: 'Asha', employeeCode: 'A', mobile: '', role: 'ISR', roleLabel: 'ISR', teamSize: 0,
        outlets: 5, kycDone: 5, kycPending: 0, outletsAchieved: 2, outletsWithTarget: 5, achievedPct: 40,
        total: money(4, 10, { outletsWithTarget: 5, outletsAtTarget: 2 }),
      }],
      filterOptions: { outletTypes: [], programs: [], kpis: KPIS },
    });
    render(<TeamViewScreen />);
    expect(await screen.findByTestId('team-money-a')).toHaveTextContent('4 of 10 Lines · 6 Lines to go');
    // The row's meta labels its % with the counts (the strip states the team's own).
    expect(within(screen.getByTestId('team-money-a').closest('a')!).getByText('2 of 5 outlets at target')).toBeInTheDocument();
    expect(screen.getByTestId('team-total-outlets')).toHaveTextContent('2 of 5 outlets at target');
    expect(screen.getByTestId('team-total-untargeted')).toHaveTextContent('+3 Lines at outlets with no target');
  });

  it('TM-M4b: an OUTLET_COUNT money KPI reads in outlets — never a summed ₹, no "sales"', async () => {
    stub({
      mode: 'SINGLE', member: null, kpiCode: 'FB',
      moneyKpi: { code: 'FB', label: 'Focus Brand', unit: 'INR', rollup: 'OUTLET_COUNT' },
      summary: { outlets: 10, kycDone: 10, kycPending: 0, avgTargetPct: 30, total: money(3, 10, { outletsWithTarget: 10, outletsAtTarget: 3, excludedTarget: 2, excludedOutlets: 2 }) },
      members: [{
        id: 'a', name: 'Asha', employeeCode: 'A', mobile: '', role: 'ISR', roleLabel: 'ISR', teamSize: 0,
        outlets: 10, kycDone: 10, kycPending: 0, outletsAchieved: 3, outletsWithTarget: 10, achievedPct: 30,
        total: money(3, 10, { outletsWithTarget: 10, outletsAtTarget: 3 }),
      }],
      filterOptions: { outletTypes: [], programs: [], kpis: KPIS },
    });
    render(<TeamViewScreen />);
    const line = await screen.findByTestId('team-money-a');
    expect(line).toHaveTextContent('3 of 10 outlets · 7 outlets to go');
    expect(line).not.toHaveTextContent('₹');
    expect(line).not.toHaveTextContent('sales');
    expect(screen.getByTestId('team-total-excluded')).toHaveTextContent('Not counted: 2 outlets with a target — not KYC-approved and active');
  });

  it('TM-M5: the team-total strip — server total, population label, outlets line, "counts once" hint', async () => {
    stub(OVERVIEW);
    render(<TeamViewScreen />);
    const strip = await screen.findByTestId('team-total-strip');
    expect(strip).toHaveTextContent('Team Total · KYC-approved, active outlets');
    expect(screen.getByTestId('team-total-outlets')).toHaveTextContent('9 of 25 outlets at target');
    expect(screen.getByTestId('team-total')).toHaveTextContent('₹3,00,000 of ₹9,00,000 sales · ₹6,00,000 to go');
    expect(screen.getByTestId('team-total-hint')).toHaveTextContent('Each outlet counts once, including outlets held by you');
  });

  it('TM-M6: sort — own row; default = server order; Most to go / Closest reorder the whole list; URL-persisted', async () => {
    stub(OVERVIEW);
    render(<TeamViewScreen />);
    await screen.findByText('Asha');
    expect(screen.getByTestId('team-sort-row')).toBeInTheDocument();
    expect(names()).toEqual(['Asha', 'Bala', 'Chetan', 'Farah', 'Divya', 'Esha']);
    const sortPill = screen.getByLabelText('Sort team members');
    expect(sortPill).toHaveDisplayValue('Lowest score (avg of all KPIs)');
    fireEvent.change(sortPill, { target: { value: 'MOST_TO_GO' } });
    // short by gap (2.8L, 1.5L, 5K) → ₹ met but outlets short → fully met → no target
    expect(names()).toEqual(['Asha', 'Divya', 'Bala', 'Farah', 'Chetan', 'Esha']);
    expect(replace).toHaveBeenLastCalledWith('/sales/team?sort=MOST_TO_GO', { scroll: false });
    // Drill-down links carry it.
    expect(screen.getByText('Asha').closest('a')).toHaveAttribute('href', '/sales/team/a/outlets?sort=MOST_TO_GO');
    fireEvent.change(sortPill, { target: { value: 'CLOSEST' } });
    expect(names()).toEqual(['Bala', 'Divya', 'Asha', 'Farah', 'Chetan', 'Esha']);
    fireEvent.change(sortPill, { target: { value: 'LOWEST_PCT' } });
    expect(names()).toEqual(['Asha', 'Bala', 'Chetan', 'Farah', 'Divya', 'Esha']);
    expect(replace).toHaveBeenLastCalledWith('/sales/team', { scroll: false });
  });

  it('TM-M6b: the sort is read back from the URL (Back / refresh keep it)', async () => {
    currentSearch = 'sort=CLOSEST';
    stub(OVERVIEW);
    render(<TeamViewScreen />);
    await screen.findByText('Asha');
    expect(names()).toEqual(['Bala', 'Divya', 'Asha', 'Farah', 'Chetan', 'Esha']);
  });

  it('TM-M6c: no member has a target for the money KPI → no sort control, server order (stale URL sort ignored)', async () => {
    currentSearch = 'sort=MOST_TO_GO';
    stub({ ...OVERVIEW, members: OVERVIEW.members.map((m) => ({ ...m, total: money(1000, null) })) });
    render(<TeamViewScreen />);
    await screen.findByText('Asha');
    expect(screen.queryByTestId('team-sort-row')).not.toBeInTheDocument();
    expect(names()).toEqual(['Asha', 'Bala', 'Chetan', 'Farah', 'Divya', 'Esha']);
  });

  it('TM-M6d: SINGLE mode labels the default sort as the KPI %', async () => {
    stub({
      mode: 'SINGLE', member: null, kpiCode: 'TOTAL',
      moneyKpi: { code: 'TOTAL', label: 'Total', unit: 'INR', rollup: 'SUM' },
      summary: { outlets: 5, kycDone: 5, kycPending: 0, avgTargetPct: 40 },
      members: [{
        id: 'a', name: 'Asha', employeeCode: 'A', mobile: '', role: 'ISR', roleLabel: 'ISR', teamSize: 0,
        outlets: 5, kycDone: 5, kycPending: 0, outletsAchieved: 2, outletsWithTarget: 5, achievedPct: 40,
        total: money(10, 20, { outletsWithTarget: 5, outletsAtTarget: 2 }),
      }],
      filterOptions: { outletTypes: [], programs: [], kpis: KPIS },
    });
    render(<TeamViewScreen />);
    expect(await screen.findByLabelText('Sort team members')).toHaveDisplayValue('Lowest % (outlets at target)');
  });

  it('TM-M7: per-KPI team totals — collapsed on My Team, open on a drill-down; no-target KPI reads "so far"', async () => {
    stub(OVERVIEW);
    const { unmount } = render(<TeamViewScreen />);
    const det = await screen.findByTestId('team-kpi-breakdown');
    expect(det).not.toHaveAttribute('open');
    expect(det).toHaveTextContent('KYC-approved, active outlets');
    expect(screen.getByTestId('team-kpi-money-TOTAL')).toHaveTextContent('9 of 25 outlets at target');
    expect(screen.getByTestId('team-kpi-money-TOTAL')).toHaveTextContent('₹3,00,000 of ₹9,00,000 sales · ₹6,00,000 to go');
    expect(screen.getByTestId('team-kpi-total-LINES')).toHaveTextContent('42 Lines so far · no target set');
    unmount();
    stub({ ...OVERVIEW, member: { id: 'so-1', name: 'SO One', roleLabel: 'SO' } });
    render(<TeamViewScreen memberId="so-1" />);
    expect(await screen.findByTestId('team-kpi-breakdown')).toHaveAttribute('open');
    expect(screen.getByTestId('team-total-hint')).toHaveTextContent('including outlets held by this manager');
  });

  it('TM-M8: an older payload (no money fields) renders as before — no strip, no sort, no money line', async () => {
    const { moneyKpi: _m, ...legacy } = OVERVIEW;
    stub({
      ...legacy,
      summary: { outlets: 25, kycDone: 25, kycPending: 0, avgScore: 25 },
      members: legacy.members.map(({ total: _t, ...rest }) => rest),
    });
    render(<TeamViewScreen />);
    await screen.findByText('Asha');
    expect(screen.queryByTestId('team-total-strip')).not.toBeInTheDocument();
    expect(screen.queryByTestId('team-kpi-breakdown')).not.toBeInTheDocument();
    expect(screen.queryByTestId('team-sort-row')).not.toBeInTheDocument();
    expect(screen.queryByTestId('team-money-a')).not.toBeInTheDocument();
  });

  it('TM-M9: negative untargeted sales (returns) are shown honestly', async () => {
    // -1,500.9 → "-₹1,500": a return is rounded TOWARD zero, never shown larger than it is.
    stub({ ...OVERVIEW, summary: { ...OVERVIEW.summary, total: money(300000, 900000, { untargeted: -1500.9, outletsWithTarget: 25, outletsAtTarget: 9 }) } });
    render(<TeamViewScreen />);
    expect(await screen.findByTestId('team-total-untargeted')).toHaveTextContent('-₹1,500 (returns) at outlets with no target');
    expect(screen.getByTestId('team-total-untargeted')).not.toHaveTextContent('1,501');
  });

  it('team total with NO counted target but sales: "so far · no target set" — or the excluded note instead', async () => {
    stub({ ...OVERVIEW, summary: { ...OVERVIEW.summary, total: money(5000, null) } });
    const { unmount } = render(<TeamViewScreen />);
    expect(await screen.findByTestId('team-total-no-target')).toHaveTextContent('₹5,000 so far · no target set');
    unmount();
    stub({ ...OVERVIEW, summary: { ...OVERVIEW.summary, total: money(5000, null, { excludedTarget: 70000, excludedOutlets: 3 }) } });
    render(<TeamViewScreen />);
    const nt = await screen.findByTestId('team-total-no-target');
    expect(nt).toHaveTextContent('₹5,000 so far');
    expect(nt).not.toHaveTextContent('no target set');
    expect(nt).toHaveTextContent('Not counted: ₹70,000 target at 3 outlets — not KYC-approved and active');
  });

  it('sales-only at excluded outlets (no excluded target) are stated too — and "no target set" stays true', async () => {
    stub({ ...OVERVIEW, summary: { ...OVERVIEW.summary, total: money(5000, null, {
      excludedSales: 800, excludedSalesOutlets: 1, excludedReasons: { 'owner account inactive': 1 } } as never) } });
    render(<TeamViewScreen />);
    const nt = await screen.findByTestId('team-total-no-target');
    expect(nt).toHaveTextContent('₹5,000 so far · no target set');
    expect(nt).toHaveTextContent('Not counted: ₹800 sales at 1 outlet — owner account inactive (1)');
  });
});

describe('sortTeamMembers / toGoOf / URL (pure)', () => {
  const t = (achieved: number | null, target: number | null, w?: number, at?: number | null) =>
    ({ total: { achieved, target, untargeted: 0, outletsWithTarget: w, outletsAtTarget: at } });
  it('classifies short / metShort / met / none (met within float noise only)', () => {
    expect(toGoOf(t(50, 100).total)).toEqual({ kind: 'short', gap: 50 });
    expect(toGoOf(t(null, 100).total)).toEqual({ kind: 'short', gap: 100 });
    expect(toGoOf(t(100, 100).total)).toEqual({ kind: 'met' });
    expect(toGoOf(t(120, 100, 5, 3).total)).toEqual({ kind: 'metShort', outletsShort: 2 });
    expect(toGoOf(t(120, 100, 5, 5).total)).toEqual({ kind: 'met' });
    expect(toGoOf(t(99.995, 100).total)).toEqual({ kind: 'short', gap: expect.closeTo(0.005, 6) });
    expect(toGoOf(t(5, null).total)).toEqual({ kind: 'none' });
    expect(toGoOf(undefined)).toEqual({ kind: 'none' });
  });
  it('LOWEST_PCT returns the input order untouched; ties keep server order', () => {
    const list = [t(0, 10), t(0, 10), t(5, null)];
    expect(sortTeamMembers(list, 'LOWEST_PCT')).toBe(list);
    const [x, y] = list;
    expect(sortTeamMembers(list, 'MOST_TO_GO').slice(0, 2)).toEqual([x, y]);
  });
  it('sort round-trips through the URL; unknown values fall back to the default', () => {
    expect(teamFilterQuery({ sort: 'CLOSEST' })).toBe('?sort=CLOSEST');
    expect(teamFilterQuery({ sort: 'LOWEST_PCT' })).toBe('');
    expect(parseTeamSort('MOST_TO_GO')).toBe('MOST_TO_GO');
    expect(parseTeamSort('junk')).toBe('LOWEST_PCT');
    expect(parseTeamSort(null)).toBe('LOWEST_PCT');
  });
});
