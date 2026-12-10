/**
 * Summary insights (owner 2026-12-09) — pure: rates (zero-division ⇒ null "—"), downline totals that match the
 * Allocate tree's computeBalances, top-level rows (manager = direct reports, HO = top of the brand, loops counted once),
 * zone rows, and the IST per-day series (90-day cap, missing days filled).
 */
import { computeBalances, HopAggregate } from '../allocation/allocation.rules';
import {
  dailySeries,
  dailyWindow,
  figureReader,
  InsightPerson,
  istDay,
  personRows,
  rateOf,
  scratchedTotals,
  topLevelIds,
  withRates,
  zonalTopRows,
  zoneRows,
} from './summary-insights';

// N (top) → Z → A → X (live) + R (REMOVED). Cards: pool→N→Z→A→X ×10, pool→N→Z→A→R ×4 (club k1).
const EDGES = [
  { id: 'N', reportingToId: null, deletedAt: null, isActive: true },
  { id: 'Z', reportingToId: 'N', deletedAt: null, isActive: true },
  { id: 'A', reportingToId: 'Z', deletedAt: null, isActive: true },
  { id: 'X', reportingToId: 'A', deletedAt: null, isActive: true },
  { id: 'R', reportingToId: 'A', deletedAt: new Date(), isActive: false },
];
const person = (id: string, reportingToId: string | null, level: number, removed = false): InsightPerson => ({
  id, name: `P-${id}`, employeeCode: `E-${id}`, reportingToId, isActive: !removed, removed, levelCode: null, levelName: null, level,
});
const PEOPLE = [person('N', null, 1), person('Z', 'N', 2), person('A', 'Z', 3), person('X', 'A', 4), person('R', 'A', 4, true)];
const chain = (path: (string | null)[], count: number, clubId = 'k1'): HopAggregate[] =>
  path.slice(1).map((to, i) => ({ clubId, kind: 'ALLOCATE' as const, from: path[i], to, count }));
const HOPS = [...chain([null, 'N', 'Z', 'A', 'X'], 10), ...chain([null, 'N', 'Z', 'A', 'R'], 4)];
const REDEEMED = [
  { salesUserId: 'X', clubId: 'k1', count: 6 },
  { salesUserId: 'R', clubId: 'k1', count: 3 },
];
const SCRATCHED = [
  { salesUserId: 'X', clubId: 'k1', count: 4 },
  { salesUserId: 'R', clubId: 'k1', count: 3 },
];
const balances = computeBalances({ hops: HOPS, held: [{ salesUserId: 'X', clubId: 'k1', count: 4 }, { salesUserId: 'R', clubId: 'k1', count: 1 }], redeemed: REDEEMED, edges: EDGES });
const fig = figureReader(balances, scratchedTotals(EDGES, SCRATCHED), SCRATCHED);

describe('rates', () => {
  it('count ÷ of, 1 decimal; nothing to divide by ⇒ pct null (shown as "—", never 0 % / NaN)', () => {
    expect(rateOf(310, 500)).toEqual({ count: 310, of: 500, pct: 62 });
    expect(rateOf(2, 3)).toEqual({ count: 2, of: 3, pct: 66.7 });
    expect(rateOf(0, 0)).toEqual({ count: 0, of: 0, pct: null });
    expect(withRates({ received: 0, redeemed: 0, scratched: 0 })).toMatchObject({ redeemedRate: { pct: null }, scratchedRate: { pct: null } });
    expect(withRates({ received: 10, redeemed: 0, scratched: 0 })).toMatchObject({ redeemedRate: { pct: 0 }, scratchedRate: { pct: null } });
  });
});

describe('downline totals — the Allocate tree figures', () => {
  it('person = received (tree Allocated) + selfRedeemed+teamRedeemed (tree Redeemed) + scratched rolled up the same way', () => {
    // Exactly the tree's figures: Allocated = received, Redeemed = selfRedeemed + teamRedeemed.
    for (const id of ['N', 'Z', 'A', 'X', 'R']) {
      const b = balances.get(id)!.get('k1')!;
      expect(fig.person(id)).toMatchObject({ received: b.received, redeemed: b.selfRedeemed + b.teamRedeemed });
    }
    expect(fig.person('A')).toEqual({ received: 14, redeemed: 9, scratched: 7 }); // removed R included
    expect(fig.person('X')).toEqual({ received: 10, redeemed: 6, scratched: 4 });
    expect(fig.person('R')).toEqual({ received: 4, redeemed: 3, scratched: 3 });
    expect(fig.person('nobody')).toEqual({ received: 0, redeemed: 0, scratched: 0 });
  });
  it('brand = cards allocated out of the pool; every redeemed / scratched card; per club', () => {
    expect(fig.brand()).toEqual({ received: 14, redeemed: 9, scratched: 7 });
    expect(fig.brand('k1')).toEqual({ received: 14, redeemed: 9, scratched: 7 });
    expect(fig.brand('other')).toEqual({ received: 0, redeemed: 0, scratched: 0 });
  });
  it('a retrieval takes cards back off received (same as the tree)', () => {
    const b = computeBalances({ hops: [...HOPS, { clubId: 'k1', kind: 'RETRIEVE', from: 'X', to: 'A', count: 2 }], held: [], redeemed: REDEEMED, edges: EDGES });
    expect(figureReader(b, new Map(), []).person('X').received).toBe(8);
  });
});

const idsOf = (rows: { id: string }[]) => rows.map((r) => r.id);

describe('top-level rows', () => {
  const f = (id: string) => fig.person(id);
  it('manager ⇒ direct reports only (removed one with figures kept, tagged)', () => {
    const ids = topLevelIds(PEOPLE, 'A', f);
    expect(idsOf(ids).sort()).toEqual(['R', 'X']);
    const rows = personRows(PEOPLE, ids, f);
    expect(rows.find((r) => r.salesUserId === 'R')).toMatchObject({ removed: true, received: 4, redeemed: 3, redeemedRate: { pct: 75 }, scratchedRate: { pct: 100 } });
    expect(idsOf(topLevelIds(PEOPLE, 'Z', f))).toEqual(['A']);
  });
  it('removed people with no figure at all are left out; live people with zeros stay', () => {
    const people = [...PEOPLE, person('Q', 'A', 4, true), person('L', 'A', 4)];
    expect(idsOf(topLevelIds(people, 'A', f)).sort()).toEqual(['L', 'R', 'X']);
  });
  it('HO ⇒ the top of the brand; a dangling manager is a top; a reporting loop is ONE extra top', () => {
    expect(idsOf(topLevelIds(PEOPLE, null, f))).toEqual(['N']);
    const people = [...PEOPLE, person('D', 'gone', 2), person('L1', 'L2', 3), person('L2', 'L1', 3)];
    expect(idsOf(topLevelIds(people, null, f))).toEqual(['N', 'D', 'L1']);
  });
  it('rows sum to the brand when every card went down from the top', () => {
    const rows = personRows(PEOPLE, topLevelIds(PEOPLE, null, f), f);
    expect(rows.reduce((n, r) => n + r.received, 0)).toBe(fig.brand().received);
    expect(rows.reduce((n, r) => n + r.redeemed, 0)).toBe(fig.brand().redeemed);
  });

  // A vacant (removed) position gets no allocation hop — its own "received" is 0. It must never be a row.
  it('vacant NSM at the top (HO view): replaced by its live ZSMs; rows add up to the brand (500 received)', () => {
    const edges = [
      { id: 'NSM', reportingToId: null, deletedAt: new Date(), isActive: false },
      { id: 'ZS1', reportingToId: 'NSM', deletedAt: null, isActive: true },
      { id: 'ZS2', reportingToId: 'NSM', deletedAt: null, isActive: true },
      { id: 'R1', reportingToId: 'ZS1', deletedAt: null, isActive: true },
    ];
    const people = [person('NSM', null, 1, true), person('ZS1', 'NSM', 2), person('ZS2', 'NSM', 2), person('R1', 'ZS1', 3)];
    const b = computeBalances({
      hops: [...chain([null, 'ZS1', 'R1'], 300), ...chain([null, 'ZS2'], 200)],
      held: [],
      redeemed: [{ salesUserId: 'R1', clubId: 'k1', count: 120 }, { salesUserId: 'ZS2', clubId: 'k1', count: 80 }],
      edges,
    });
    const rd = figureReader(b, new Map(), []);
    const ids = topLevelIds(people, null, (id) => rd.person(id), (id) => rd.own(id));
    expect(ids).toEqual([{ id: 'ZS1', ownOnly: false }, { id: 'ZS2', ownOnly: false }]); // the vacant NSM kept nothing: no own row
    const rows = personRows(people, ids, (id) => rd.person(id));
    expect(rows.reduce((n, r) => n + r.received, 0)).toBe(500);
    expect(rows.reduce((n, r) => n + r.received, 0)).toBe(rd.brand().received);
    expect(rows.reduce((n, r) => n + r.redeemed, 0)).toBe(rd.brand().redeemed);
    expect(rows.every((r) => !r.removed)).toBe(true);
  });

  it('vacant middle manager (manager view): its live reports are promoted, recursively; rows add up to the viewer', () => {
    // ZNM (viewer) → ASM (removed) → SO (removed) → X, Y (live); ZNM → Q (removed rep, no one below, redeemed cards)
    const edges = [
      { id: 'ZNM', reportingToId: null, deletedAt: null, isActive: true },
      { id: 'ASM', reportingToId: 'ZNM', deletedAt: new Date(), isActive: false },
      { id: 'SO', reportingToId: 'ASM', deletedAt: new Date(), isActive: false },
      { id: 'X', reportingToId: 'SO', deletedAt: null, isActive: true },
      { id: 'Y', reportingToId: 'SO', deletedAt: null, isActive: true },
      { id: 'Q', reportingToId: 'ZNM', deletedAt: new Date(), isActive: false },
    ];
    const people = [person('ZNM', null, 1), person('ASM', 'ZNM', 2, true), person('SO', 'ASM', 3, true), person('X', 'SO', 4), person('Y', 'SO', 4), person('Q', 'ZNM', 4, true)];
    const b = computeBalances({
      hops: [...chain([null, 'ZNM', 'X'], 10), ...chain([null, 'ZNM', 'Y'], 6), ...chain([null, 'ZNM', 'Q'], 4)],
      held: [],
      redeemed: [{ salesUserId: 'X', clubId: 'k1', count: 7 }, { salesUserId: 'Q', clubId: 'k1', count: 4 }],
      edges,
    });
    const rd = figureReader(b, new Map(), []);
    const ids = topLevelIds(people, 'ZNM', (id) => rd.person(id), (id) => rd.own(id));
    expect(idsOf(ids)).toEqual(['X', 'Y', 'Q']);
    const rows = personRows(people, ids, (id) => rd.person(id));
    expect(rows.find((r) => r.salesUserId === 'Q')).toMatchObject({ removed: true, received: 4, redeemed: 4 });
    expect(rows.reduce((n, r) => n + r.received, 0)).toBe(rd.person('ZNM').received);
    expect(rows.reduce((n, r) => n + r.redeemed, 0)).toBe(rd.person('ZNM').redeemed);
  });

  it('manager viewer with own cards: a last "You — own cards" row; rows add up to the Rates card (100 received, 10 redeemed)', () => {
    // ASM (viewer) receives 100, passes 30 + 30 to two SOs, holds 30 and redeems 10 itself.
    const edges = [
      { id: 'ASM', reportingToId: null, deletedAt: null, isActive: true },
      { id: 'SO1', reportingToId: 'ASM', deletedAt: null, isActive: true },
      { id: 'SO2', reportingToId: 'ASM', deletedAt: null, isActive: true },
    ];
    const people = [person('ASM', null, 1), person('SO1', 'ASM', 2), person('SO2', 'ASM', 2)];
    const scratchedRows = [{ salesUserId: 'ASM', clubId: 'k1', count: 5 }];
    const b = computeBalances({
      hops: [...chain([null, 'ASM'], 100), ...chain(['ASM', 'SO1'], 30), ...chain(['ASM', 'SO2'], 30)],
      held: [{ salesUserId: 'ASM', clubId: 'k1', count: 30 }, { salesUserId: 'SO1', clubId: 'k1', count: 30 }, { salesUserId: 'SO2', clubId: 'k1', count: 30 }],
      redeemed: [{ salesUserId: 'ASM', clubId: 'k1', count: 10 }],
      edges,
    });
    const rd = figureReader(b, scratchedTotals(edges, scratchedRows), scratchedRows);
    const top = topLevelIds(people, 'ASM', (id) => rd.person(id), (id) => rd.own(id));
    expect(top).toEqual([{ id: 'SO1', ownOnly: false }, { id: 'SO2', ownOnly: false }, { id: 'ASM', ownOnly: true, self: true }]);
    const rows = personRows(people, top, (id) => rd.person(id), (id) => rd.own(id));
    expect(rows[2]).toMatchObject({ self: true, received: 40, redeemed: 10, scratched: 5 });
    const me = rd.person('ASM');
    expect(me).toEqual({ received: 100, redeemed: 10, scratched: 5 });
    for (const k of ['received', 'redeemed', 'scratched'] as const) expect(rows.reduce((n, r) => n + r[k], 0)).toBe(me[k]);
    // a viewer who kept nothing gets no "You" row
    const none = topLevelIds(people, 'SO1', (id) => rd.person(id), () => ({ received: 0, redeemed: 0, scratched: 0 }));
    expect(none).toEqual([]);
  });

  it('reporting loop with a removed member: ONE row for the group (never an own-only row); both orders sum to the brand', () => {
    // L-dead (removed) ↔ L-live (live), a loop at the top of the brand. Vacant ⇒ no hop: pool → live member.
    const run = (deadName: string, liveName: string) => {
      const edges = [
        { id: 'DEAD', reportingToId: 'LIVE', deletedAt: new Date(), isActive: false },
        { id: 'LIVE', reportingToId: 'DEAD', deletedAt: null, isActive: true },
        { id: 'K', reportingToId: 'LIVE', deletedAt: null, isActive: true },
      ];
      const people = [
        { ...person('DEAD', 'LIVE', 1, true), name: deadName },
        { ...person('LIVE', 'DEAD', 1), name: liveName },
        person('K', 'LIVE', 2),
      ];
      const scratchedRows = [{ salesUserId: 'DEAD', clubId: 'k1', count: 2 }, { salesUserId: 'K', clubId: 'k1', count: 1 }];
      const b = computeBalances({
        hops: [...chain([null, 'LIVE'], 20)],
        held: [],
        redeemed: [{ salesUserId: 'DEAD', clubId: 'k1', count: 3 }, { salesUserId: 'K', clubId: 'k1', count: 2 }],
        edges,
      });
      const rd = figureReader(b, scratchedTotals(edges, scratchedRows), scratchedRows);
      const top = topLevelIds(people, null, (id) => rd.person(id), (id) => rd.own(id));
      const rows = personRows(people, top, (id) => rd.person(id), (id) => rd.own(id));
      return { top, rows, brand: rd.brand() };
    };
    for (const [dead, live] of [['Aaa', 'Zzz'], ['Zzz', 'Aaa']]) {
      const { top, rows, brand } = run(dead, live);
      expect(top).toEqual([{ id: 'LIVE', ownOnly: false }]);
      expect(rows.some((r) => r.ownOnly)).toBe(false);
      for (const k of ['received', 'redeemed', 'scratched'] as const) expect(rows.reduce((n, r) => n + r[k], 0)).toBe(brand[k]);
    }
  });

  it('a removed manager whose whole branch is removed with no figures yields no rows (never a vacant row)', () => {
    const people = [person('M', null, 1), person('V', 'M', 2, true), person('V2', 'V', 3, true)];
    expect(topLevelIds(people, 'M', () => ({ received: 0, redeemed: 0, scratched: 0 }))).toEqual([]);
  });

  it('vacant ASM that self-redeemed before leaving: rows X, Y + "ASM (removed) — own cards only"; sums equal the viewer', () => {
    // ZNM (viewer) → ASM (removed after redeeming 4 of the 10 it received; 6 passed on) → X, Y (live)
    const edges = [
      { id: 'ZNM', reportingToId: null, deletedAt: null, isActive: true },
      { id: 'ASM', reportingToId: 'ZNM', deletedAt: new Date(), isActive: false },
      { id: 'X', reportingToId: 'ASM', deletedAt: null, isActive: true },
      { id: 'Y', reportingToId: 'ASM', deletedAt: null, isActive: true },
    ];
    const people = [person('ZNM', null, 1), person('ASM', 'ZNM', 2, true), person('X', 'ASM', 3), person('Y', 'ASM', 3)];
    const scratchedRows = [{ salesUserId: 'ASM', clubId: 'k1', count: 3 }, { salesUserId: 'X', clubId: 'k1', count: 1 }];
    const b = computeBalances({
      hops: [...chain([null, 'ZNM', 'ASM'], 10), ...chain(['ASM', 'X'], 4), ...chain(['ASM', 'Y'], 2)],
      held: [],
      redeemed: [{ salesUserId: 'ASM', clubId: 'k1', count: 4 }, { salesUserId: 'X', clubId: 'k1', count: 2 }],
      edges,
    });
    const rd = figureReader(b, scratchedTotals(edges, scratchedRows), scratchedRows);
    const top = topLevelIds(people, 'ZNM', (id) => rd.person(id), (id) => rd.own(id));
    expect(top).toEqual([{ id: 'X', ownOnly: false }, { id: 'Y', ownOnly: false }, { id: 'ASM', ownOnly: true }]);
    const rows = personRows(people, top, (id) => rd.person(id), (id) => rd.own(id));
    expect(rows[2]).toMatchObject({ salesUserId: 'ASM', removed: true, ownOnly: true, received: 4, redeemed: 4, scratched: 3 });
    const me = rd.person('ZNM');
    expect(me).toEqual({ received: 10, redeemed: 6, scratched: 4 });
    for (const k of ['received', 'redeemed', 'scratched'] as const) expect(rows.reduce((n, r) => n + r[k], 0)).toBe(me[k]);
  });
});

describe('zone rows', () => {
  it('only the zone stored on each redemption: redeemed, scratched, scratched %; no received; empty zones dropped; No zone last', () => {
    const rows = zoneRows({
      labelOf: (k) => (k === 'UNZONED' ? 'No zone' : `Zone ${k}`),
      redeemedByZone: new Map([['Z', 8], ['UNZONED', 1], ['EMPTY', 0], ['A', 0]]),
      scratchedByZone: new Map([['Z', 7]]),
      unzonedKey: 'UNZONED',
    });
    expect(rows.map((r) => r.zoneKey)).toEqual(['Z', 'UNZONED']);
    expect(rows[0]).toEqual({ zoneKey: 'Z', zoneLabel: 'Zone Z', redeemed: 8, scratched: 7, scratchedRate: { count: 7, of: 8, pct: 87.5 } });
    expect(rows[1]).toMatchObject({ redeemed: 1, scratched: 0, scratchedRate: { pct: 0 } });
    expect(rows[0]).not.toHaveProperty('received');
    expect(rows[0]).not.toHaveProperty('redeemedRate');
    expect(zoneRows({ labelOf: String, redeemedByZone: new Map(), scratchedByZone: new Map(), unzonedKey: 'UNZONED' })).toEqual([]);
  });
});

describe('redemptions per IST day', () => {
  it('IST day boundary: 18:30 UTC is the next IST day', () => {
    expect(istDay(new Date('2026-12-08T18:29:59Z'))).toBe('2026-12-08');
    expect(istDay(new Date('2026-12-08T18:30:00Z'))).toBe('2026-12-09');
  });
  it('fills missing days from the campaign start to today; a running campaign ends today', () => {
    const now = new Date('2026-12-09T06:00:00Z');
    const s = dailySeries([{ day: '2026-12-08', cards: 5, redemptions: 2 }], {
      startsAt: new Date('2026-12-06T00:00:00Z'),
      endsAt: new Date('2026-12-31T00:00:00Z'),
      now,
    });
    expect(s.days.map((d) => `${d.day}:${d.cards}`)).toEqual(['2026-12-06:0', '2026-12-07:0', '2026-12-08:5', '2026-12-09:0']);
    expect(s).toMatchObject({ capped: false, running: true, from: '2026-12-06', to: '2026-12-09' });
  });
  it('a campaign that ended long ago still shows its FINAL 90 days (window ends at the campaign end)', () => {
    const now = new Date();
    const endsAt = new Date(now.getTime() - 400 * 86_400_000);
    const startsAt = new Date(endsAt.getTime() - 200 * 86_400_000);
    const last = istDay(endsAt);
    const s = dailySeries([{ day: last, cards: 3, redemptions: 1 }], { startsAt, endsAt, now });
    expect(s.days).toHaveLength(90);
    expect(s.days[89]).toEqual({ day: last, cards: 3, redemptions: 1 });
    expect(s).toMatchObject({ capped: true, running: false, to: last });
    const w = dailyWindow({ startsAt, endsAt, now });
    expect(w.endsBefore.getTime() - w.startsAt.getTime()).toBe(90 * 86_400_000);
  });
  it('a short ended campaign: whole campaign, not capped', () => {
    const now = new Date('2026-12-09T06:00:00Z');
    const s = dailySeries([], { startsAt: new Date('2026-12-01T00:00:00Z'), endsAt: new Date('2026-12-03T00:00:00Z'), now });
    expect(s.days.map((d) => d.day)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
    expect(s).toMatchObject({ capped: false, running: false });
  });
  it('a running campaign longer than 90 days: the last 90 days up to today (relative to now)', () => {
    const now = new Date();
    const s = dailySeries([], { startsAt: new Date(now.getTime() - 200 * 86_400_000), endsAt: new Date(now.getTime() + 86_400_000), now });
    expect(s.days).toHaveLength(90);
    expect(s.days[89].day).toBe(istDay(now));
    expect(s.capped).toBe(true);
  });
  it('a campaign that has not started yet ⇒ no days, no period', () => {
    const now = new Date();
    const s = dailySeries([], { startsAt: new Date(now.getTime() + 5 * 86_400_000), endsAt: new Date(now.getTime() + 9 * 86_400_000), now });
    expect(s).toMatchObject({ days: [], from: null, to: null });
  });
  it('SQL bounds are 00:00 IST of the first day to 00:00 IST after the last day', () => {
    const w = dailyWindow({ startsAt: new Date('2026-12-01T00:00:00Z'), endsAt: new Date('2027-01-01T00:00:00Z'), now: new Date('2026-12-09T06:00:00Z'), maxDays: 1 });
    expect(w).toMatchObject({ from: '2026-12-09', to: '2026-12-09', startsAt: new Date('2026-12-08T18:30:00Z'), endsBefore: new Date('2026-12-09T18:30:00Z') });
  });
});

// ── ZTMSE phase 1 (owner 2026-12-10): the zonal admin's cards PASS THROUGH the ZNM, so its rows are own-cards-only ──
describe('zonal admin (ZTMSE) — every table adds up', () => {
  // N (NSM) → Z1 (ZNM) → A1 → X1 ; N → Z2 (ZNM) → X2 ; T1 = ZTMSE (zone Z1, reports to N) ; T2 = ZTMSE (zone Z2).
  // pool→N ×100 ; N→Z1 ×40 ; N→T1 ×30 (NSM quota) ; T1→Z1→A1→X1 ×10 (gift into the zone) ; X1 redeems 6 ;
  // N→Z2 ×5 ; pool→N→T2 ×8 (pool quota through the NSM) ; T2→Z2→X2 ×3.
  const ZE = [
    { id: 'N', reportingToId: null, deletedAt: null, isActive: true },
    { id: 'Z1', reportingToId: 'N', deletedAt: null, isActive: true },
    { id: 'A1', reportingToId: 'Z1', deletedAt: null, isActive: true },
    { id: 'X1', reportingToId: 'A1', deletedAt: null, isActive: true },
    { id: 'Z2', reportingToId: 'N', deletedAt: null, isActive: true },
    { id: 'X2', reportingToId: 'Z2', deletedAt: null, isActive: true },
    { id: 'T1', reportingToId: 'N', deletedAt: null, isActive: true },
    { id: 'T2', reportingToId: 'N', deletedAt: null, isActive: true },
  ];
  const zp = (id: string, to: string | null, level: number, levelCode: string): InsightPerson => ({
    id, name: `P-${id}`, employeeCode: `E-${id}`, reportingToId: to, isActive: true, removed: false, levelCode, levelName: levelCode, level,
  });
  const ZP = [zp('N', null, 1, 'NSM'), zp('Z1', 'N', 2, 'ZNM'), zp('Z2', 'N', 2, 'ZNM'), zp('A1', 'Z1', 3, 'ASM'), zp('X1', 'A1', 4, 'XSR'), zp('X2', 'Z2', 4, 'XSR'), zp('T1', 'N', 50, 'ZONAL'), zp('T2', 'N', 50, 'ZONAL')];
  const ZH = [
    ...chain([null, 'N'], 100),
    ...chain(['N', 'Z1'], 40),
    ...chain(['N', 'T1'], 30),
    ...chain(['T1', 'Z1', 'A1', 'X1'], 10),
    ...chain(['N', 'Z2'], 5),
    ...chain([null, 'N', 'T2'], 8),
    ...chain(['T2', 'Z2', 'X2'], 3),
  ];
  const ZR = [{ salesUserId: 'X1', clubId: 'k1', count: 6 }];
  const zb = computeBalances({ hops: ZH, held: [], redeemed: ZR, edges: ZE });
  const zf = figureReader(zb, scratchedTotals(ZE, ZR), ZR);
  const side = (id: string) => id === 'T1' || id === 'T2';
  const add = (rows: { salesUserId?: string; received: number; redeemed: number }[]) =>
    rows.reduce((a, r) => ({ received: a.received + r.received, redeemed: a.redeemed + r.redeemed }), { received: 0, redeemed: 0 });

  it('the NSM table: a ZTMSE row is its OWN kept cards only — ZNM (m+k) + ZTMSE own (n−k) + … = the NSM', () => {
    const top = topLevelIds(ZP, 'N', (id) => zf.person(id), (id) => zf.own(id), side);
    const rows = personRows(ZP, top, (id) => zf.person(id), (id) => zf.own(id));
    const t1 = rows.find((r) => r.salesUserId === 'T1')!;
    expect(t1).toMatchObject({ ownOnly: true, received: 20 }); // 30 received − 10 given into the zone
    expect(rows.find((r) => r.salesUserId === 'Z1')).toMatchObject({ ownOnly: false, received: 50 }); // 40 + 10 through
    expect(rows.find((r) => r.salesUserId === 'T2')).toMatchObject({ ownOnly: true, received: 5 }); // 8 − 3
    expect(add(rows)).toEqual({ received: zf.person('N').received, redeemed: zf.person('N').redeemed });
    expect(zf.person('N').received).toBe(108);
  });

  it('the head-office table (top of the brand) still adds up to the brand with ZTMSEs present', () => {
    const top = topLevelIds(ZP, null, (id) => zf.person(id), (id) => zf.own(id), side);
    expect(add(personRows(ZP, top, (id) => zf.person(id), (id) => zf.own(id)))).toMatchObject({ received: zf.brand().received });
  });

  it('a zone with no NSM above (ZNM and ZTMSE both tops of the brand): the ZTMSE is an own-only row and the brand adds up', () => {
    // The ZTMSE reports to the nearest NSM above its ZNM — none here, so both are tops (Lane H keeps this in sync).
    const E2 = ZE.map((e) => (e.id === 'T1' || e.id === 'Z1' ? { ...e, reportingToId: null } : e));
    const P2 = ZP.map((p) => (p.id === 'T1' || p.id === 'Z1' ? { ...p, reportingToId: null } : p));
    const H2 = [...chain([null, 'N'], 100), ...chain([null, 'Z1'], 40), ...chain([null, 'T1'], 30), ...chain(['T1', 'Z1', 'A1', 'X1'], 10)];
    const b2 = computeBalances({ hops: H2, held: [], redeemed: ZR, edges: E2 });
    const f2 = figureReader(b2, scratchedTotals(E2, ZR), ZR);
    const top = topLevelIds(P2, null, (id) => f2.person(id), (id) => f2.own(id), side);
    expect(top.find((r) => r.id === 'T1')).toEqual({ id: 'T1', ownOnly: true });
    expect(add(personRows(P2, top, (id) => f2.person(id), (id) => f2.own(id))).received).toBe(f2.brand().received);
  });

  it("the ZTMSE's own table: the ZNM's direct reports + \"<ZNM> — own cards\" + \"You — own cards\" = person(ZNM) + own(ZTMSE)", () => {
    const top = zonalTopRows(ZP, 'Z1', 'T1', (id) => zf.person(id), (id) => zf.own(id), side);
    expect(top).toEqual([
      { id: 'A1', ownOnly: false },
      { id: 'Z1', ownOnly: true, zoneHead: true },
      { id: 'T1', ownOnly: true, self: true },
    ]);
    const rows = personRows(ZP, top, (id) => zf.person(id), (id) => zf.own(id));
    expect(rows[1]).toMatchObject({ zoneHead: true, received: 40 });
    expect(rows[2]).toMatchObject({ self: true, received: 20 });
    expect(add(rows).received).toBe(zf.person('Z1').received + zf.own('T1').received); // 70
    // Never another zone, the NSM, or another ZTMSE.
    expect(rows.map((r) => r.salesUserId)).not.toEqual(expect.arrayContaining(['N']));
    for (const id of ['N', 'Z2', 'X2', 'T2']) expect(rows.some((r) => r.salesUserId === id)).toBe(false);
  });

  it('own(id, clubId) narrows to one club; no side people ⇒ the old rows exactly (Deoleo / Bajaj unchanged)', () => {
    expect(zf.own('T1', 'k1')).toEqual(zf.own('T1'));
    expect(zf.own('T1', 'other')).toEqual({ received: 0, redeemed: 0, scratched: 0 });
    expect(topLevelIds(PEOPLE, null, (id) => fig.person(id), (id) => fig.own(id))).toEqual(
      topLevelIds(PEOPLE, null, (id) => fig.person(id), (id) => fig.own(id), () => false),
    );
    expect(JSON.stringify(personRows(PEOPLE, topLevelIds(PEOPLE, 'N', (id) => fig.person(id), (id) => fig.own(id)), (id) => fig.person(id), (id) => fig.own(id)))).not.toContain('zoneHead');
  });
});
