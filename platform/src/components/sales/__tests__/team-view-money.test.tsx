/**
 * My-Team MONEY LINE + sort + team totals (owner-approved 2026-12-15, platform-wide).
 *
 * TM-M1: each member shows "<KPI>: N of M outlets at target" + "achieved of target sales · to go" for the money
 *        KPI (both over the SAME KYC-approved outlets — owner "Same outlets + label both") + an accessible bar.
 * TM-M2: a met target reads "✓ Achieved" (never a negative "to go").
 * TM-M3: no target → no money line (no fabricated ₹0); no sales → "No sales yet · target …", no bar.
 * TM-M4: a non-INR KPI uses its unit.
 * TM-M5: the team-total strip renders the SERVER total (not a sum of the rows).
 * TM-M6: Sort — default keeps the server order; "Most to go" / "Closest to target" reorder the WHOLE list
 *        (short by gap, then met, then no target).
 * TM-M7: per-KPI team breakdown, open on a drill-down; no-target KPI → "so far · no target set".
 * TM-M8: a payload without the new fields (older API) renders exactly as before — no strip, no sort pill.
 */
import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/sales/team',
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

import { TeamViewScreen } from '../team-view-screen';
import { sortTeamMembers, toGoOf } from '@/lib/sales-team';

const KPIS = [
  { code: 'TOTAL', label: 'Total', unit: 'INR' },
  { code: 'LINES', label: 'Lines', unit: 'Lines' },
];
const member = (id: string, name: string, total: unknown, score: number | null) => ({
  id, name, roleLabel: 'ISR', employeeCode: id.toUpperCase(), mobile: '', teamSize: 0,
  outlets: 5, kycDone: 5, kycPending: 0,
  kpiPercents: { TOTAL: score, LINES: null }, score, total,
});

// Server order (lowest score first): A(10) B(20) C(30) D(40) E(null)
const OVERVIEW = {
  mode: 'OVERVIEW' as const,
  kpis: KPIS,
  moneyKpi: { code: 'TOTAL', label: 'Total', unit: 'INR' },
  summary: {
    outlets: 25, kycDone: 25, kycPending: 0, avgScore: 25,
    // The SERVER team total (unique outlets) — deliberately NOT the sum of the rows below.
    total: { achieved: 300000, target: 900000, untargeted: 0, outletsWithTarget: 25, outletsAtTarget: 9 },
    kpiValues: {
      TOTAL: { achieved: 300000, target: 900000, untargeted: 0, outletsWithTarget: 25, outletsAtTarget: 9 },
      LINES: { achieved: 42, target: null, untargeted: 0 },
    },
  },
  members: [
    member('a', 'Asha', { achieved: 120000, target: 400000, untargeted: 0, outletsWithTarget: 10, outletsAtTarget: 3 }, 10),   // 2,80,000 to go
    member('b', 'Bala', { achieved: 95000, target: 100000, untargeted: 0 }, 20),    // 5,000 to go
    member('c', 'Chetan', { achieved: 210000, target: 200000, untargeted: 0 }, 30), // met
    member('d', 'Divya', { achieved: null, target: 150000, untargeted: 0, outletsWithTarget: 6, outletsAtTarget: null }, 40),    // no sales yet → 1,50,000
    member('e', 'Esha', { achieved: 5000, target: null, untargeted: 0 }, null),     // no target
  ],
  filterOptions: { outletTypes: [], programs: [], kpis: KPIS },
};

function stub(data: unknown) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data }) })));
}
const names = () => screen.getAllByText(/^(Asha|Bala|Chetan|Divya|Esha)$/).map((n) => n.textContent);

describe('My Team — money line, sort, team totals', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('TM-M1: achieved of target · to go + an accessible progress bar', async () => {
    stub(OVERVIEW);
    render(<TeamViewScreen />);
    const line = await screen.findByTestId('team-money-a');
    expect(line).toHaveTextContent('₹1,20,000 of ₹4,00,000 sales · ₹2,80,000 to go');
    // The counts behind the Total %, over the same KYC-approved outlets.
    expect(screen.getByTestId('team-money-a-outlets')).toHaveTextContent('Total: 3 of 10 outlets at target');
    const bar = within(line).getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '30');
    expect(bar).toHaveAttribute('aria-label', 'Total: ₹1,20,000 of ₹4,00,000 sales · ₹2,80,000 to go');
  });

  it('TM-M2: a met target reads ✓ Achieved (no negative to-go), bar capped at 100', async () => {
    stub(OVERVIEW);
    render(<TeamViewScreen />);
    const line = await screen.findByTestId('team-money-c');
    expect(line).toHaveTextContent('✓ Achieved · +₹10,000 over');
    expect(line).not.toHaveTextContent('to go');
    expect(within(line).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
  });

  it('TM-M3: no target → no money line; no sales → "No sales yet · target", no bar', async () => {
    stub(OVERVIEW);
    render(<TeamViewScreen />);
    await screen.findByText('Esha');
    expect(screen.queryByTestId('team-money-e')).not.toBeInTheDocument();
    const d = screen.getByTestId('team-money-d');
    expect(d).toHaveTextContent('No sales yet · target ₹1,50,000');
    expect(within(d).queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByTestId('team-money-d-outlets')).toHaveTextContent('Total: 6 outlets with a target');
    // An older payload without counts → no outlets line (never "undefined of …").
    expect(screen.queryByTestId('team-money-b-outlets')).not.toBeInTheDocument();
  });

  it('TM-M4: a non-INR money KPI uses its unit (SINGLE mode, selected KPI)', async () => {
    stub({
      mode: 'SINGLE', member: null, kpiCode: 'LINES',
      moneyKpi: { code: 'LINES', label: 'Lines', unit: 'Lines' },
      summary: { outlets: 5, kycDone: 5, kycPending: 0, avgTargetPct: 40, total: { achieved: 4, target: 10, untargeted: 3 } },
      members: [{
        id: 'a', name: 'Asha', employeeCode: 'A', mobile: '', role: 'ISR', roleLabel: 'ISR', teamSize: 0,
        outlets: 5, kycDone: 5, kycPending: 0, outletsAchieved: 2, outletsWithTarget: 5, achievedPct: 40,
        total: { achieved: 4, target: 10, untargeted: 0 },
      }],
      filterOptions: { outletTypes: [], programs: [], kpis: KPIS },
    });
    render(<TeamViewScreen />);
    expect(await screen.findByTestId('team-money-a')).toHaveTextContent('4 of 10 Lines · 6 Lines to go');
    // Sales at outlets with no target are stated apart, never folded in.
    expect(screen.getByTestId('team-total-untargeted')).toHaveTextContent('+3 Lines at outlets with no target');
  });

  it('TM-M5: the team-total strip shows the SERVER total, not the sum of the rows', async () => {
    stub(OVERVIEW);
    render(<TeamViewScreen />);
    const strip = await screen.findByTestId('team-total-strip');
    expect(strip).toHaveTextContent('Team Total · KYC-approved outlets');
    expect(screen.getByTestId('team-total-outlets')).toHaveTextContent('9 of 25 outlets at target');
    expect(screen.getByTestId('team-total')).toHaveTextContent('₹3,00,000 of ₹9,00,000 sales · ₹6,00,000 to go');
  });

  it('TM-M6: sort — default = server order; Most to go / Closest to target reorder the whole list', async () => {
    stub(OVERVIEW);
    render(<TeamViewScreen />);
    await screen.findByText('Asha');
    expect(names()).toEqual(['Asha', 'Bala', 'Chetan', 'Divya', 'Esha']);
    const sortPill = screen.getByDisplayValue('Sort: Lowest %');
    fireEvent.change(sortPill, { target: { value: 'MOST_TO_GO' } });
    expect(names()).toEqual(['Asha', 'Divya', 'Bala', 'Chetan', 'Esha']); // 2.8L, 1.5L, 5K, met, no target
    fireEvent.change(sortPill, { target: { value: 'CLOSEST' } });
    expect(names()).toEqual(['Bala', 'Divya', 'Asha', 'Chetan', 'Esha']); // 5K, 1.5L, 2.8L, met, no target
    fireEvent.change(sortPill, { target: { value: 'LOWEST_PCT' } });
    expect(names()).toEqual(['Asha', 'Bala', 'Chetan', 'Divya', 'Esha']);
  });

  it('TM-M7: per-KPI team totals — collapsed on My Team, open on a drill-down; no-target KPI reads "so far"', async () => {
    stub(OVERVIEW);
    const { unmount } = render(<TeamViewScreen />);
    const det = await screen.findByTestId('team-kpi-breakdown');
    expect(det).not.toHaveAttribute('open');
    expect(det).toHaveTextContent('KYC-approved outlets');
    expect(screen.getByTestId('team-kpi-money-TOTAL')).toHaveTextContent('9 of 25 outlets at target');
    expect(screen.getByTestId('team-kpi-money-TOTAL')).toHaveTextContent('₹3,00,000 of ₹9,00,000 sales · ₹6,00,000 to go');
    expect(screen.getByTestId('team-kpi-total-LINES')).toHaveTextContent('42 Lines so far · no target set');
    unmount();
    stub({ ...OVERVIEW, member: { id: 'so-1', name: 'SO One', roleLabel: 'SO' } });
    render(<TeamViewScreen memberId="so-1" />);
    expect(await screen.findByTestId('team-kpi-breakdown')).toHaveAttribute('open');
  });

  it('TM-M8: an older payload (no money fields) renders as before — no strip, no sort pill, no money line', async () => {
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
    expect(screen.queryByDisplayValue('Sort: Lowest %')).not.toBeInTheDocument();
    expect(screen.queryByTestId('team-money-a')).not.toBeInTheDocument();
  });

  it('team total with NO target but sales → a neutral "so far · no target set" strip (never ₹0 target)', async () => {
    stub({ ...OVERVIEW, summary: { ...OVERVIEW.summary, total: { achieved: 5000, target: null, untargeted: 0 } } });
    render(<TeamViewScreen />);
    expect(await screen.findByTestId('team-total-no-target')).toHaveTextContent('₹5,000 so far · no target set');
  });
});

describe('sortTeamMembers / toGoOf (pure)', () => {
  const t = (achieved: number | null, target: number | null) => ({ total: { achieved, target, untargeted: 0 } });
  it('classifies short / met / none (met within float noise only)', () => {
    expect(toGoOf(t(50, 100).total)).toEqual({ kind: 'short', gap: 50 });
    expect(toGoOf(t(null, 100).total)).toEqual({ kind: 'short', gap: 100 });
    expect(toGoOf(t(100, 100).total)).toEqual({ kind: 'met' });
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
});
