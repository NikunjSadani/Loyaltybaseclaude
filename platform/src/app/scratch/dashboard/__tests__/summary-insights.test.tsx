/// <reference types="vitest/globals" />
/**
 * Summary insights (owner 2026-12-09): rates with counts ("62% — 310 of 500", "—" with no base), the people table
 * (HO: top people; manager: direct reports; rep: none), the zone table (HO only), sortable columns, the two charts with
 * text alternatives + empty states, and the club chart NOT drawn when the server hides the tier (clubs: null).
 * Run: npx vitest run src/app/scratch/dashboard/__tests__/summary-insights.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => <a href={href} {...p}>{children}</a>,
}));
// ResponsiveContainer measures 0×0 in jsdom — a fixed-size div lets the bars mount without noise.
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>();
  return { ...actual, ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div style={{ width: 600, height: 220 }}>{children}</div> };
});

import Page from '../page';
import { OVER_100_NOTE, periodLabel, shortClub, sortRows, shortDay } from '../_components/summary-insights';
import { ScratchMeContext, type ScratchMe, type ScratchMeState } from '@/lib/scratch/me';
import { pctLabel, rateLabel, type ScratchDashboard, type ScratchInsights, type ScratchRateFigures } from '@/lib/scratch/reports';

const c1 = { id: 'camp1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE' as const, live: true, closedReason: null, clubs: [] };
const meOf = (over: Partial<ScratchMe> = {}): ScratchMe => ({
  role: 'CLIENT_ADMIN', kind: 'HO', readOnly: false, seesAmounts: true, canExport: true, sales: null, campaigns: [c1],
  nav: { dashboard: true, allocate: true, redeem: false, transactions: true, setup: false, unclaimed: true, reports: false, approvals: true, cardHistory: true },
  ...over,
});
const rate = (count: number, of: number) => ({ count, of, pct: of > 0 ? Math.round((count / of) * 1000) / 10 : null });
const figs = (received: number, redeemed: number, scratched: number): ScratchRateFigures => ({
  received, redeemed, scratched, redeemedRate: rate(redeemed, received), scratchedRate: rate(scratched, redeemed),
});
const person = (id: string, name: string, f: ScratchRateFigures, over: Record<string, unknown> = {}) => ({
  salesUserId: id, name, employeeCode: `E-${id}`, levelCode: 'ASM', levelName: 'ASM', removed: false, inactive: false, ...f, ...over,
});

const hoInsights = (over: Partial<ScratchInsights> = {}): ScratchInsights => ({
  basis: 'BRAND',
  scope: figs(500, 310, 200),
  people: { level: 'TOP', rows: [person('n1', 'Neha North', figs(300, 200, 150)), person('s1', 'Sam South', figs(200, 110, 50)), person('z0', 'Zero Zed', figs(0, 0, 0))] },
  zones: {
    zoneLevelLabel: 'ZH',
    rows: [
      { zoneKey: 'z1', zoneLabel: 'North · ZH1', redeemed: 200, scratched: 150, scratchedRate: rate(150, 200) },
      { zoneKey: 'UNZONED', zoneLabel: 'No zone', redeemed: 4, scratched: 0, scratchedRate: rate(0, 4) },
    ],
  },
  daily: { days: [{ day: '2026-12-08', cards: 0, redemptions: 0 }, { day: '2026-12-09', cards: 12, redemptions: 4 }], capped: false, maxDays: 90, from: '2026-12-08', to: '2026-12-09' },
  clubs: [{ id: 'club1', name: 'Gold', allocated: 300, redeemed: 200, scratched: 150 }, { id: 'club2', name: 'Elite', allocated: 200, redeemed: 110, scratched: 50 }],
  ...over,
});

const dash = (insights: ScratchInsights | undefined, over: Partial<ScratchDashboard> = {}): ScratchDashboard => ({
  campaign: { ...c1, startsAt: '', endsAt: '' },
  kind: 'HO',
  scope: 'all',
  seesAmounts: true,
  clubs: [],
  redemptions: { total: 0, pendingLinks: 0, byProgress: [] },
  messages: null,
  notInList: { redemptions: 0, outlets: 0 },
  zones: null,
  removedHolders: { total: 0, byClub: [], rows: [] },
  needsAttention: { selfDealing: null },
  insights,
  ...over,
});

const json = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });
let payload: ScratchDashboard;
const page = (state: ScratchMeState) => (
  <ScratchMeContext.Provider value={{ ...state, retry: vi.fn() }}>
    <Page />
  </ScratchMeContext.Provider>
);
const salesMe = (levelCode: string) =>
  meOf({ role: 'SALES_ASM', kind: 'SALES', seesAmounts: false, canExport: false, sales: { salesUserId: 'me', name: 'Me', employeeCode: 'E', levelCode, levelName: levelCode, hasTeam: levelCode !== 'XSR', teamSize: 2 } as ScratchMe['sales'] });

beforeEach(() => {
  payload = dash(hoInsights());
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/dashboard')) return json(payload);
    throw new Error(`unexpected ${url}`);
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('labels', () => {
  it('rate with counts; "—" when there is nothing to divide by', () => {
    expect(rateLabel(rate(310, 500))).toBe('62% — 310 of 500');
    expect(rateLabel(rate(2, 3))).toBe('66.7% — 2 of 3');
    expect(rateLabel(rate(0, 0))).toBe('— (none yet)');
    expect(pctLabel(rate(0, 0))).toBe('—');
    expect(shortDay('2026-12-09')).toBe('9 Dec');
    expect(periodLabel('2026-09-01', '2026-11-29')).toBe('1 Sep – 29 Nov 2026');
    expect(periodLabel('2025-12-20', '2026-01-05')).toBe('20 Dec 2025 – 5 Jan 2026');
    // phone width: long club names are cut on the axis (full name stays in the tooltip + table)
    expect(shortClub('Gold')).toBe('Gold');
    expect(shortClub('Platinum Plus')).toBe('Platinum…');
  });
  it('sorting puts "—" last in both directions', () => {
    const rows = [
      { key: 'a', label: 'A', sub: '', tag: null, f: figs(10, 5, 1) },
      { key: 'b', label: 'B', sub: '', tag: null, f: figs(0, 0, 0) },
      { key: 'c', label: 'C', sub: '', tag: null, f: figs(10, 9, 1) },
    ];
    expect(sortRows(rows, 'redeemedPct', 'desc').map((r) => r.key)).toEqual(['c', 'a', 'b']);
    expect(sortRows(rows, 'redeemedPct', 'asc').map((r) => r.key)).toEqual(['a', 'c', 'b']);
    // pinned rows stay at the end in their own order, whatever the sort
    const withPinned = [{ key: 'p', label: 'P', sub: '', tag: null, f: figs(99, 99, 99), pinned: true }, ...rows];
    expect(sortRows(withPinned, 'received', 'desc').map((r) => r.key).at(-1)).toBe('p');
    expect(sortRows(withPinned, 'label', 'asc').map((r) => r.key).at(-1)).toBe('p');
  });
});

describe('/scratch/dashboard — summary insights', () => {
  it('HO: rates with counts, top-person table, zone table, both charts with captions + table fallback', async () => {
    render(page({ status: 'ready', me: meOf() }));
    expect(await screen.findByTestId('redeemed-rate')).toHaveTextContent('62% — 310 of 500');
    expect(screen.getByTestId('scratched-rate')).toHaveTextContent('64.5% — 200 of 310');
    expect(screen.getByText(/cards allocated out of the campaign pool/)).toBeInTheDocument();

    const people = screen.getByTestId('people-rates');
    expect(within(people).getByText('By person')).toBeInTheDocument();
    expect(screen.getByTestId('people-rates-row-n1')).toHaveTextContent('Neha North');
    expect(screen.getByTestId('people-rates-row-n1')).toHaveTextContent('66.7%');
    // zero-division shown as "—", never 0 % or NaN
    expect(screen.getByTestId('people-rates-row-z0')).toHaveTextContent('—');
    expect(screen.getByTestId('people-rates-row-z0')).not.toHaveTextContent(/NaN|Infinity/);

    const zones = screen.getByTestId('zone-rates');
    expect(zones).toHaveTextContent('North · ZH1');
    expect(zones).toHaveTextContent('No zone');
    expect(zones).toHaveTextContent('under each ZH');
    expect(screen.getByTestId('zone-rates-row-z1')).toHaveTextContent('75%');
    // stored zone only: no received / redeemed % columns, and the note says so
    const zoneHeads = within(zones).getAllByRole('columnheader').map((h) => h.textContent);
    expect(zoneHeads).toEqual(['Zone', 'Redeemed', 'Scratched', 'Scratched %']);
    expect(screen.getByTestId('zone-rates-note')).toHaveTextContent(
      'Zones are counted from the zone recorded when each redemption was made — the same as the Zones list.',
    );

    expect(screen.getByTestId('daily-caption')).toHaveTextContent('12 cards redeemed over 2 days; busiest day 9 Dec with 12.');
    expect(screen.getByTestId('clubs-caption')).toHaveTextContent('Across 2 clubs: 500 allocated, 310 redeemed, 200 scratched.');
    expect(screen.getByRole('table', { name: 'Cards by club' })).toHaveTextContent('Elite');
    expect(screen.getByRole('table', { name: 'Redemptions per day' })).toHaveTextContent('9 Dec');
  });

  it('sortable columns: click a header to sort; aria-sort follows', async () => {
    render(page({ status: 'ready', me: meOf() }));
    const people = await screen.findByTestId('people-rates');
    const order = () => within(people).getAllByRole('row').slice(1).map((r) => r.getAttribute('data-testid'));
    expect(order()).toEqual(['people-rates-row-n1', 'people-rates-row-s1', 'people-rates-row-z0']); // received, high → low
    const btn = within(people).getByRole('button', { name: /Person/ });
    fireEvent.click(btn);
    expect(btn.closest('th')).toHaveAttribute('aria-sort', 'ascending');
    expect(order()).toEqual(['people-rates-row-n1', 'people-rates-row-s1', 'people-rates-row-z0']);
    fireEvent.click(btn);
    expect(order()).toEqual(['people-rates-row-z0', 'people-rates-row-s1', 'people-rates-row-n1']);
    fireEvent.click(within(people).getByRole('button', { name: /Scratched %/ }));
    expect(order()).toEqual(['people-rates-row-n1', 'people-rates-row-s1', 'people-rates-row-z0']); // 75 %, 45.5 %, —
  });

  it('manager: direct-reports table (removed person tagged), no zone table', async () => {
    payload = dash(
      hoInsights({
        basis: 'TEAM',
        people: { level: 'DIRECT', rows: [person('x', 'Xavi', figs(10, 6, 4)), person('r', 'Ravi', figs(4, 3, 3), { removed: true })] },
        zones: null,
      }),
      { kind: 'SALES', scope: 'team' },
    );
    render(page({ status: 'ready', me: salesMe('ASM') }));
    const people = await screen.findByTestId('people-rates');
    expect(people).toHaveTextContent('Your direct reports');
    expect(screen.getByTestId('people-rates-row-r')).toHaveTextContent('(removed)');
    expect(screen.getByTestId('people-rates-row-r')).not.toHaveTextContent('own cards only');
    expect(screen.queryByTestId('zone-rates')).not.toBeInTheDocument();
    expect(screen.getByText(/cards that reached you and your team/)).toBeInTheDocument();
  });

  it('vacant manager with own cards: its live reports + one "(removed) — own cards only" row', async () => {
    payload = dash(
      hoInsights({
        basis: 'TEAM',
        people: {
          level: 'DIRECT',
          rows: [
            person('x', 'Xavi', figs(4, 2, 1)),
            person('y', 'Yash', figs(2, 0, 0)),
            person('asm', 'Old ASM', figs(4, 4, 3), { removed: true, ownOnly: true }),
          ],
        },
        zones: null,
      }),
      { kind: 'SALES', scope: 'team' },
    );
    render(page({ status: 'ready', me: salesMe('ZNM') }));
    const own = await screen.findByTestId('people-rates-row-asm-own');
    expect(own).toHaveTextContent('Old ASM(removed) — own cards only');
    expect(own).toHaveTextContent('100%');
    expect(screen.getByTestId('people-rates-row-x')).toBeInTheDocument();
  });

  it('rep: own rates only — no people table, no zone table', async () => {
    payload = dash(hoInsights({ basis: 'SELF', scope: figs(10, 6, 4), people: null, zones: null }), { kind: 'SALES', scope: 'team' });
    render(page({ status: 'ready', me: salesMe('XSR') }));
    expect(await screen.findByTestId('redeemed-rate')).toHaveTextContent('60% — 6 of 10');
    expect(screen.getByText(/cards you received/)).toBeInTheDocument();
    expect(screen.queryByTestId('people-rates')).not.toBeInTheDocument();
    expect(screen.queryByTestId('zone-rates')).not.toBeInTheDocument();
    expect(screen.getByTestId('clubs-chart')).toBeInTheDocument();
  });

  it('tier hidden (clubs: null): the club chart is not drawn at all; the day chart still is', async () => {
    payload = dash(hoInsights({ basis: 'SELF', people: null, zones: null, clubs: null }), { kind: 'SALES', scope: 'team' });
    render(page({ status: 'ready', me: salesMe('XSR') }));
    expect(await screen.findByTestId('daily-chart')).toBeInTheDocument();
    expect(screen.queryByTestId('clubs-chart')).not.toBeInTheDocument();
    expect(screen.queryByText('Allocated, redeemed and scratched by club')).not.toBeInTheDocument();
  });

  it('empty states: no redemptions yet, no cards allocated yet, rates show "—"', async () => {
    payload = dash(
      hoInsights({
        scope: figs(0, 0, 0),
        people: { level: 'TOP', rows: [] },
        zones: { zoneLevelLabel: 'ZNM', rows: [] },
        daily: { days: [{ day: '2026-12-09', cards: 0, redemptions: 0 }], capped: false, maxDays: 90, from: '2026-12-09', to: '2026-12-09' },
        clubs: [{ id: 'club1', name: 'Gold', allocated: 0, redeemed: 0, scratched: 0 }],
      }),
    );
    render(page({ status: 'ready', me: meOf() }));
    expect(await screen.findByTestId('daily-empty')).toHaveTextContent('No redemptions yet.');
    expect(screen.getByTestId('clubs-empty')).toHaveTextContent('No cards allocated yet.');
    expect(screen.getByTestId('redeemed-rate')).toHaveTextContent('— (none yet)');
    expect(screen.getByTestId('zone-rates')).toHaveTextContent('No redemptions in any zone yet.');
  });

  it('older server (no insights): nothing new is drawn and the page still works', async () => {
    payload = dash(undefined);
    render(page({ status: 'ready', me: meOf() }));
    expect(await screen.findByTestId('attention')).toBeInTheDocument();
    expect(screen.queryByTestId('summary-insights')).not.toBeInTheDocument();
  });

  it('capped / ended campaign: the period is always shown; "in this period" when the campaign has redemptions outside it', async () => {
    payload = dash(
      hoInsights({
        daily: { days: [{ day: '2026-11-29', cards: 0, redemptions: 0 }], capped: true, maxDays: 90, from: '2026-09-01', to: '2026-11-29' },
      }),
    );
    render(page({ status: 'ready', me: meOf() }));
    expect(await screen.findByTestId('daily-period')).toHaveTextContent('Last 90 days of the campaign: 1 Sep – 29 Nov 2026.');
    // scope.redeemed (all time) is 310 > 0 ⇒ not "yet"
    expect(screen.getByTestId('daily-empty')).toHaveTextContent('No redemptions in this period.');
  });

  it('ended campaign (not capped): "Whole campaign"; still running: "Campaign so far"', async () => {
    const { unmount } = render(page({ status: 'ready', me: meOf() }));
    expect(await screen.findByTestId('daily-period')).toHaveTextContent('Whole campaign: 8 Dec – 9 Dec 2026.');
    unmount();
    payload = dash(hoInsights({ daily: { ...hoInsights().daily, running: true } }));
    render(page({ status: 'ready', me: meOf() }));
    expect(await screen.findByTestId('daily-period')).toHaveTextContent('Campaign so far: 8 Dec – 9 Dec 2026.');
    expect(screen.getByTestId('daily-period')).not.toHaveTextContent('Whole campaign');
  });

  it('own-card rows ("You — own cards", removed manager own) and "No zone" stay last whatever the sort', async () => {
    payload = dash(
      hoInsights({
        basis: 'TEAM',
        people: {
          level: 'DIRECT',
          rows: [
            person('a', 'Anil', figs(30, 0, 0)),
            person('b', 'Bina', figs(30, 5, 1)),
            person('old', 'Old ASM', figs(4, 4, 3), { removed: true, ownOnly: true }),
            person('me', 'Me', figs(40, 10, 5), { ownOnly: true, self: true }),
          ],
        },
      }),
      { kind: 'SALES', scope: 'team' },
    );
    render(page({ status: 'ready', me: salesMe('ASM') }));
    const people = await screen.findByTestId('people-rates');
    const order = () => within(people).getAllByRole('row').slice(1).map((r) => r.getAttribute('data-testid'));
    const tail = ['people-rates-row-old-own', 'people-rates-row-you-own'];
    expect(order().slice(-2)).toEqual(tail);
    expect(screen.getByTestId('people-rates-row-you-own')).toHaveTextContent('You — own cards');
    for (const name of [/Person/, /Cards received/, /Redeemed %/, /Scratched$/]) {
      const btn = within(people).getByRole('button', { name });
      fireEvent.click(btn);
      expect(order().slice(-2)).toEqual(tail);
      fireEvent.click(btn);
      expect(order().slice(-2)).toEqual(tail);
    }
    const zones = screen.getByTestId('zone-rates');
    const zoneOrder = () => within(zones).getAllByRole('row').slice(1).map((r) => r.getAttribute('data-testid'));
    for (const name of [/Zone/, /Redeemed/, /Scratched %/]) {
      fireEvent.click(within(zones).getByRole('button', { name }));
      expect(zoneOrder().at(-1)).toBe('zone-rates-row-UNZONED');
      fireEvent.click(within(zones).getByRole('button', { name }));
      expect(zoneOrder().at(-1)).toBe('zone-rates-row-UNZONED');
    }
  });

  it('Redeemed % over 100 % is shown as the real figure, marked ⚠ with an explanation + one note under the table', async () => {
    payload = dash(
      hoInsights({
        people: { level: 'TOP', rows: [person('m1', 'Moved Team', figs(10, 12, 6)), person('s1', 'Sam South', figs(200, 110, 50))] },
      }),
    );
    render(page({ status: 'ready', me: meOf() }));
    const row = await screen.findByTestId('people-rates-row-m1');
    expect(row).toHaveTextContent('120% ⚠');
    const mark = within(row).getByTestId('over-100');
    expect(mark).toHaveAttribute('title', OVER_100_NOTE);
    expect(mark).toHaveTextContent(OVER_100_NOTE); // spoken (sr-only) text
    expect(screen.getByTestId('people-rates-over-100-note')).toHaveTextContent(OVER_100_NOTE);
    expect(within(screen.getByTestId('people-rates-row-s1')).queryByTestId('over-100')).not.toBeInTheDocument();
  });

  it('no over-100 note when no row is over 100 %', async () => {
    render(page({ status: 'ready', me: meOf() }));
    await screen.findByTestId('people-rates');
    expect(screen.queryByTestId('people-rates-over-100-note')).not.toBeInTheDocument();
    expect(screen.queryByTestId('over-100')).not.toBeInTheDocument();
  });

  it('HO with an empty sales team: "No one in the sales team yet." (never the manager wording)', async () => {
    payload = dash(hoInsights({ people: { level: 'TOP', rows: [] } }));
    render(page({ status: 'ready', me: meOf() }));
    const people = await screen.findByTestId('people-rates');
    expect(people).toHaveTextContent('No one in the sales team yet.');
    expect(people).not.toHaveTextContent('No one below you yet.');
  });
});

// ── ZTMSE phase 1 (owner 2026-12-10): the zonal admin ───────────────────────────────────────────────────────────────
describe('zonal admin (ZTMSE) rows', () => {
  const zonalMe = (zone: 'OK' | 'NO_ZONE' = 'OK') =>
    meOf({
      role: 'ZONAL_ADMIN', kind: 'SALES', seesAmounts: false, canExport: true,
      nav: { dashboard: true, allocate: true, redeem: false, transactions: true, setup: false, unclaimed: true, reports: true, approvals: false, cardHistory: zone === 'OK' },
      sales: {
        salesUserId: 't1', name: 'Tara', employeeCode: 'T1', levelCode: 'ZONAL', levelName: 'ZTMSE', hasTeam: zone === 'OK', teamSize: 3,
        zonal: zone === 'OK'
          ? { znmId: 'z1', zoneStatus: 'OK', label: 'ZTMSE', znm: { id: 'z1', name: 'Zeb', employeeCode: 'Z9', removed: false } }
          : { znmId: null, zoneStatus: 'NO_ZONE', label: 'ZTMSE', znm: null },
      },
    });

  it("its own Summary: zone line, the ZNM's reports + \"<ZNM> — own cards\" + \"You — own cards\"", async () => {
    payload = dash(
      hoInsights({
        basis: 'TEAM',
        scope: figs(70, 6, 0),
        people: {
          level: 'DIRECT',
          rows: [
            person('a1', 'Asha', figs(10, 6, 0)),
            person('z1', 'Zeb', figs(40, 0, 0), { levelCode: 'ZNM', levelName: 'ZNM', ownOnly: true, zoneHead: true }),
            person('t1', 'Tara', figs(20, 0, 0), { levelCode: 'ZONAL', levelName: 'ZTMSE', ownOnly: true, self: true }),
          ],
        },
        zones: null,
      }),
      { kind: 'SALES', scope: 'team' },
    );
    render(page({ status: 'ready', me: zonalMe() }));
    const people = await screen.findByTestId('people-rates');
    expect(people).toHaveTextContent('Your zone — reporting to Zeb');
    expect(screen.getByText(/Your zone: Zeb \(Z9\)/)).toBeInTheDocument();
    const head = screen.getByTestId('people-rates-row-z1-own');
    expect(head).toHaveTextContent('Zeb — own cards');
    expect(head).not.toHaveTextContent('(removed)');
    expect(screen.getByTestId('people-rates-row-you-own')).toHaveTextContent('You — own cards');
  });

  it('an NSM table: a LIVE ZTMSE row says "own cards only", never "(removed)"', async () => {
    payload = dash(
      hoInsights({
        basis: 'TEAM',
        people: { level: 'DIRECT', rows: [person('z1', 'Zeb', figs(50, 6, 0)), person('t1', 'Tara', figs(20, 0, 0), { levelCode: 'ZONAL', levelName: 'ZTMSE', ownOnly: true })] },
        zones: null,
      }),
      { kind: 'SALES', scope: 'team' },
    );
    render(page({ status: 'ready', me: salesMe('NSM') }));
    const row = await screen.findByTestId('people-rates-row-t1-own');
    expect(row).toHaveTextContent('own cards only');
    expect(row).toHaveTextContent('ZTMSE');
    expect(row).not.toHaveTextContent('(removed)');
  });

  it('no zone: told loudly to ask head office', async () => {
    payload = dash(hoInsights({ basis: 'SELF', scope: figs(0, 0, 0), people: null, zones: null }), { kind: 'SALES', scope: 'team' });
    render(page({ status: 'ready', me: zonalMe('NO_ZONE') }));
    expect(await screen.findByText(/Zone not set — ask head office to pick your ZNM/)).toBeInTheDocument();
    expect(screen.queryByTestId('people-rates')).not.toBeInTheDocument();
  });
});
