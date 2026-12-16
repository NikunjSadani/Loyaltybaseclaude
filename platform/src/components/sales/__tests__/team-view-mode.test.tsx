/**
 * TeamViewScreen — OVERVIEW (default) vs SINGLE KPI rendering.
 *
 * MV1: default (no kpi in URL) renders the all-KPI OVERVIEW grid + the score badge, "—" for null.
 * MV2: the backend's ascending order is preserved as returned.
 * MV3: choosing a specific KPI renders the compact SINGLE row (single % badge, no grid).
 * MV4: the KPI Pill lists "Overview" first, then the individual KPIs; default selection = Overview.
 * MV5: the request sends kpi=OVERVIEW when none is selected.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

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
import { OVERVIEW_KPI } from '@/lib/sales-team';

const KPIS = [
  { code: 'PRIMARY_SALES', label: 'Primary Sales' },
  { code: 'SECONDARY_SALES', label: 'Secondary Sales' },
];

const OVERVIEW_PAYLOAD = {
  mode: 'OVERVIEW' as const,
  member: null,
  kpis: KPIS,
  summary: { outlets: 30, kycDone: 20, kycPending: 10, avgScore: 55 },
  members: [
    // Deliberately ascending by score — must render as returned (worst first).
    {
      id: 'm-low', name: 'Zoe Low', roleLabel: 'ISR', employeeCode: 'E-001', mobile: '9000000001',
      teamSize: 0, outlets: 10, kycDone: 6, kycPending: 4,
      kpiPercents: { PRIMARY_SALES: 40, SECONDARY_SALES: null }, score: 40,
    },
    {
      id: 'm-high', name: 'Amy High', roleLabel: 'ISR', employeeCode: 'E-002', mobile: '9000000002',
      teamSize: 0, outlets: 20, kycDone: 14, kycPending: 6,
      kpiPercents: { PRIMARY_SALES: 90, SECONDARY_SALES: 110 }, score: 100,
    },
  ],
  filterOptions: { outletTypes: [], programs: [], kpis: KPIS },
};

const SINGLE_PAYLOAD = {
  mode: 'SINGLE' as const,
  member: null,
  summary: { outlets: 30, kycDone: 20, kycPending: 10, avgTargetPct: 72 },
  members: [
    {
      id: 'm-1', name: 'Zoe Low', employeeCode: 'E-001', mobile: '9000000001', role: 'ISR', roleLabel: 'ISR',
      teamSize: 0, outlets: 10, kycDone: 6, kycPending: 4,
      outletsAchieved: 2, outletsWithTarget: 5, achievedPct: 40,
    },
  ],
  filterOptions: { outletTypes: [], programs: [], kpis: KPIS },
  kpiCode: 'PRIMARY_SALES',
};

/** Stub fetch and capture every requested URL. */
function stubFetch(data: unknown) {
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    urls.push(typeof input === 'string' ? input : input.toString());
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data }) });
  }));
  return urls;
}

describe('TeamViewScreen — OVERVIEW vs SINGLE', () => {
  beforeEach(() => { currentSearch = ''; replace.mockClear(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('MV1: default renders the all-KPI grid + score badge, "—" for a null KPI', async () => {
    stubFetch(OVERVIEW_PAYLOAD);
    render(<TeamViewScreen />);

    expect(await screen.findByText('Zoe Low')).toBeInTheDocument();
    expect((await screen.findAllByText('Primary Sales')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('Secondary Sales')).length).toBeGreaterThan(0);
    // Score badge (40%) + a per-KPI value; null KPI shows an em dash.
    expect((await screen.findAllByText('40%')).length).toBeGreaterThan(0);
    expect(await screen.findByText('—')).toBeInTheDocument(); // Zoe's SECONDARY_SALES is null
    // 4th summary card is "Avg Score" in overview.
    expect(await screen.findByText('Avg Score')).toBeInTheDocument();
    expect(await screen.findByText('55%')).toBeInTheDocument();
    expect(screen.queryByText('Avg Target')).not.toBeInTheDocument();
  });

  it('MV2: ascending order is preserved as returned', async () => {
    stubFetch(OVERVIEW_PAYLOAD);
    render(<TeamViewScreen />);

    await screen.findByText('Zoe Low');
    const names = screen.getAllByText(/Low|High/).map((n) => n.textContent);
    expect(names).toEqual(['Zoe Low', 'Amy High']); // worst-first, unsorted by the component
  });

  it('MV3: choosing a specific KPI renders the compact SINGLE row (single %, no grid)', async () => {
    currentSearch = 'kpi=PRIMARY_SALES';
    stubFetch(SINGLE_PAYLOAD);
    render(<TeamViewScreen />);

    expect(await screen.findByText('Zoe Low')).toBeInTheDocument();
    expect(await screen.findByText('40%')).toBeInTheDocument();
    expect(await screen.findByText('2 of 5 outlets at target')).toBeInTheDocument();
    // The all-KPI grid is absent → the only "Secondary Sales" text is the Pill <option>,
    // never a rendered grid cell (a <span>).
    const secondaryMatches = screen.queryAllByText('Secondary Sales');
    expect(secondaryMatches.every((el) => el.tagName === 'OPTION')).toBe(true);
    // 4th card is "Avg Target" in single mode.
    expect(await screen.findByText('Avg Target')).toBeInTheDocument();
    expect(await screen.findByText('72%')).toBeInTheDocument();
  });

  it('round-6 #6: targets but no achievement imported → "No sales yet", never "0 of 5 outlets at target"', async () => {
    currentSearch = 'kpi=PRIMARY_SALES';
    stubFetch({ ...SINGLE_PAYLOAD, members: [{ ...SINGLE_PAYLOAD.members[0], outletsAchieved: null, achievedPct: null }] });
    render(<TeamViewScreen />);
    expect(await screen.findByTestId('team-member-no-sales')).toHaveTextContent('No sales yet');
    expect(screen.queryByText(/outlets at target/)).not.toBeInTheDocument();
  });

  it('round-9 #2: OVERVIEW — a null KPI / score / average says "No sales yet" for NO_DATA and "—" for NO_TARGET', async () => {
    stubFetch({
      ...OVERVIEW_PAYLOAD,
      summary: { ...OVERVIEW_PAYLOAD.summary, avgScore: null, avgScoreStatus: 'NO_DATA' },
      members: [
        { ...OVERVIEW_PAYLOAD.members[0], kpiPercents: { PRIMARY_SALES: null, SECONDARY_SALES: null },
          kpiStatuses: { PRIMARY_SALES: 'NO_DATA', SECONDARY_SALES: 'NO_TARGET' }, score: null, scoreStatus: 'NO_DATA' },
        { ...OVERVIEW_PAYLOAD.members[1], kpiPercents: { PRIMARY_SALES: null, SECONDARY_SALES: null },
          kpiStatuses: { PRIMARY_SALES: 'NO_TARGET', SECONDARY_SALES: 'NO_TARGET' }, score: null, scoreStatus: 'NO_TARGET' },
      ],
    });
    render(<TeamViewScreen />);
    expect((await screen.findByTestId('team-kpi-chip-m-low-PRIMARY_SALES')).textContent).toBe('No sales yet');
    expect(screen.getByTestId('team-kpi-chip-m-low-SECONDARY_SALES').textContent).toBe('—');
    expect(screen.getByTestId('team-kpi-chip-m-high-PRIMARY_SALES').textContent).toBe('—');
    // Score badges: Zoe (targets, no data) → "No sales yet"; Amy (no targets) → "—". Never a red 0%.
    const zoe = screen.getByText('Zoe Low').parentElement as HTMLElement;
    const amy = screen.getByText('Amy High').parentElement as HTMLElement;
    expect(zoe.textContent).toContain('No sales yet');
    expect(amy.textContent).not.toContain('No sales yet');
    expect(amy.textContent).toContain('—');
    expect(document.body.textContent).not.toMatch(/0%/);
    // Avg Score card follows its status.
    const avg = screen.getByText('Avg Score').parentElement as HTMLElement;
    expect(avg.textContent).toContain('No sales yet');
  });

  it('round-9 #2/#7: SINGLE — NO_DATA badge says "No sales yet" once (no repeat in the meta line); avg follows status', async () => {
    currentSearch = 'kpi=PRIMARY_SALES';
    stubFetch({ ...SINGLE_PAYLOAD,
      summary: { ...SINGLE_PAYLOAD.summary, avgTargetPct: null, avgTargetStatus: 'NO_TARGET' },
      members: [{ ...SINGLE_PAYLOAD.members[0], outletsAchieved: null, achievedPct: null, achievedStatus: 'NO_DATA' }] });
    render(<TeamViewScreen />);
    const name = await screen.findByText('Zoe Low');
    expect((name.parentElement as HTMLElement).textContent).toContain('No sales yet');
    expect(screen.queryByTestId('team-member-no-sales')).not.toBeInTheDocument();
    expect(screen.getAllByText('No sales yet')).toHaveLength(1);
    const avg = screen.getByText('Avg Target').parentElement as HTMLElement;
    expect(avg.textContent).toContain('—');
    expect(avg.textContent).not.toContain('No sales yet');
  });

  it('owner 2026-12-16 (375 px): a NO_DATA Avg Target tile is a compact "—" + small "No sales yet" caption (never the phrase at value size)', async () => {
    currentSearch = 'kpi=PRIMARY_SALES';
    stubFetch({ ...SINGLE_PAYLOAD, summary: { ...SINGLE_PAYLOAD.summary, avgTargetPct: null, avgTargetStatus: 'NO_DATA' } });
    render(<TeamViewScreen />);
    await screen.findByText('Zoe Low');
    const tile = screen.getByTestId('team-tile-Avg Target');
    const value = tile.querySelector('[data-testid="team-tile-value"]') as HTMLElement;
    expect(value.textContent).toBe('—');
    expect(value.className).toContain('whitespace-nowrap');
    expect((tile.querySelector('[data-testid="team-tile-caption"]') as HTMLElement).textContent).toBe('No sales yet');
  });

  it('owner 2026-12-16: OVERVIEW Avg Score NO_DATA → "—" value + caption; a real % has no caption', async () => {
    stubFetch({ ...OVERVIEW_PAYLOAD, summary: { ...OVERVIEW_PAYLOAD.summary, avgScore: null, avgScoreStatus: 'NO_DATA' } });
    const { unmount } = render(<TeamViewScreen />);
    await screen.findByText('Zoe Low');
    const tile = screen.getByTestId('team-tile-Avg Score');
    expect(tile.querySelector('[data-testid="team-tile-value"]')!.textContent).toBe('—');
    expect(tile.querySelector('[data-testid="team-tile-caption"]')!.textContent).toBe('No sales yet');
    unmount();
    stubFetch(OVERVIEW_PAYLOAD);
    render(<TeamViewScreen />);
    await screen.findByText('55%');
    expect(screen.getByTestId('team-tile-Avg Score').querySelector('[data-testid="team-tile-caption"]')).toBeNull();
  });

  it('owner 2026-12-16 #3: EVERY OVERVIEW card is a link — incl. a member with no score, no outlets and no KPI data', async () => {
    stubFetch({
      ...OVERVIEW_PAYLOAD,
      members: [
        ...OVERVIEW_PAYLOAD.members,
        { id: 'm-empty', name: 'ALKESH NAGORE', roleLabel: 'ISR', employeeCode: 'E-003', mobile: null,
          teamSize: 0, outlets: 0, kycDone: 0, kycPending: 0,
          kpiPercents: { PRIMARY_SALES: null, SECONDARY_SALES: null },
          kpiStatuses: { PRIMARY_SALES: 'NO_TARGET', SECONDARY_SALES: 'NO_TARGET' }, score: null, scoreStatus: 'NO_TARGET', total: null },
        { id: 'm-mgr', name: 'Mgr NoScore', roleLabel: 'SO', employeeCode: 'E-004', mobile: null,
          teamSize: 2, outlets: 0, kycDone: 0, kycPending: 0,
          kpiPercents: {}, score: null, scoreStatus: 'NO_TARGET', total: null },
      ],
    });
    render(<TeamViewScreen />);
    for (const [name, href] of [
      ['Zoe Low', '/sales/team/m-low/outlets'],
      ['Amy High', '/sales/team/m-high/outlets'],
      ['ALKESH NAGORE', '/sales/team/m-empty/outlets'],
      ['Mgr NoScore', '/sales/team/m-mgr'],
    ] as const) {
      const link = (await screen.findByText(name)).closest('a');
      expect(link, name).not.toBeNull();
      expect(link!.getAttribute('href')).toBe(href);
    }
  });

  it('MV4: KPI Pill lists Overview first; default selection = Overview', async () => {
    stubFetch(OVERVIEW_PAYLOAD);
    render(<TeamViewScreen />);

    await screen.findByText('Zoe Low');
    const overviewOpt = await screen.findByRole('option', { name: 'Overview' }) as HTMLOptionElement;
    const select = overviewOpt.closest('select') as HTMLSelectElement;
    expect(select.value).toBe(OVERVIEW_KPI);
    const optionValues = Array.from(select.options).map((o) => o.value);
    expect(optionValues[0]).toBe(OVERVIEW_KPI);
    expect(optionValues).toContain('PRIMARY_SALES');
  });

  it('MV5: the request sends kpi=OVERVIEW when none is selected', async () => {
    const urls = stubFetch(OVERVIEW_PAYLOAD);
    render(<TeamViewScreen />);
    await screen.findByText('Zoe Low');
    expect(urls.some((u) => u.includes(`kpi=${OVERVIEW_KPI}`))).toBe(true);
  });
});
