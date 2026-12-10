import {
  AllocationActor,
  AllocationRuleError,
  allocationChain,
  allocationHops,
  assertZonalRetrievable,
  computeBalances,
  holderIdOf,
  HopAggregate,
  planRetrieval,
  POOL_KEY,
  retrievalOrder,
  teamRedeemedTotals,
  ZonalActor,
} from './allocation.rules';
import { descendantSalesUserIds, SalesUserEdge } from '../../sales/sales-hierarchy-access.helper';
import type { ZoneStatus } from '../../sales/zonal';

// N (NSM) → Z (ZNM) → A (ASM) → S (SO) → X (XSR); plus a second SO branch S2 → X2.
const edges = () => [
  { id: 'N', reportingToId: null, deletedAt: null, isActive: true },
  { id: 'Z', reportingToId: 'N', deletedAt: null, isActive: true },
  { id: 'A', reportingToId: 'Z', deletedAt: null, isActive: true },
  { id: 'S', reportingToId: 'A', deletedAt: null, isActive: true },
  { id: 'X', reportingToId: 'S', deletedAt: null, isActive: true },
  { id: 'S2', reportingToId: 'A', deletedAt: null, isActive: true },
  { id: 'X2', reportingToId: 'S2', deletedAt: null, isActive: true },
] as { id: string; reportingToId: string | null; deletedAt: Date | null; isActive: boolean }[];

const SALES = (id: string) => ({ kind: 'SALES' as const, salesUserId: id });
const POOL = { kind: 'POOL' as const };

function hopsAgg(kind: 'ALLOCATE' | 'RETRIEVE', hops: { from: string | null; to: string | null; count: number }[]): HopAggregate[] {
  return hops.map((h) => ({ clubId: 'c1', kind, ...h }));
}

describe('allocationChain', () => {
  it('manager → deep target: today’s chain cut at the caller, top → bottom, ending at the target', () => {
    expect(allocationChain(SALES('N'), 'X', edges())).toEqual(['Z', 'A', 'S', 'X']);
    expect(allocationChain(SALES('A'), 'X2', edges())).toEqual(['S2', 'X2']);
    expect(allocationChain(SALES('S'), 'X', edges())).toEqual(['X']);
  });

  it('any level below can be targeted (D10) — e.g. NSM straight to an ASM', () => {
    expect(allocationChain(SALES('N'), 'A', edges())).toEqual(['Z', 'A']);
  });

  it('refuses self-allocation', () => {
    expect(() => allocationChain(SALES('A'), 'A', edges())).toThrow(/yourself/);
  });

  it('refuses a target outside the caller’s downline (sibling branch / upline)', () => {
    expect(() => allocationChain(SALES('S'), 'X2', edges())).toThrow(AllocationRuleError);
    expect(() => allocationChain(SALES('S'), 'A', edges())).toThrow(/not in your team/);
  });

  it('refuses unknown, removed or inactive targets', () => {
    const e = edges();
    e.find((n) => n.id === 'X')!.deletedAt = new Date();
    e.find((n) => n.id === 'X2')!.isActive = false;
    expect(() => allocationChain(SALES('N'), 'nope', e)).toThrow(/not in this brand/);
    expect(() => allocationChain(SALES('N'), 'X', e)).toThrow(/removed/);
    expect(() => allocationChain(SALES('N'), 'X2', e)).toThrow(/inactive/);
  });

  it('walks THROUGH a removed (vacant) middle manager without giving it a hop', () => {
    const e = edges();
    e.find((n) => n.id === 'S')!.deletedAt = new Date();
    expect(allocationChain(SALES('A'), 'X', e)).toEqual(['X']);
    expect(allocationChain(SALES('N'), 'X', e)).toEqual(['Z', 'A', 'X']);
  });

  it('pool operator: the target’s whole live chain from the top', () => {
    expect(allocationChain(POOL, 'N', edges())).toEqual(['N']);
    expect(allocationChain(POOL, 'S', edges())).toEqual(['N', 'Z', 'A', 'S']);
  });
});

describe('allocationHops', () => {
  it('one hop per level, first from the caller (or the pool)', () => {
    expect(allocationHops(SALES('N'), ['Z', 'A'], 5)).toEqual([
      { from: 'N', to: 'Z', count: 5 },
      { from: 'Z', to: 'A', count: 5 },
    ]);
    expect(allocationHops(POOL, ['N'], 3)).toEqual([{ from: null, to: 'N', count: 3 }]);
  });
});

describe('planRetrieval (OQ-13)', () => {
  const card = (n: number, path: string[], fromPool = true) => ({ id: `id${n}`, cardNumber: `PL-${n}`, allocPath: path, allocFromPool: fromPool });

  it('caller ON the path: reverse holder → … → caller, path truncated at the caller', () => {
    const plan = planRetrieval(SALES('N'), 'X', [card(1, ['N', 'Z', 'A', 'S', 'X']), card(2, ['N', 'Z', 'A', 'S', 'X'])]);
    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0].newPath).toEqual(['N']);
    expect(plan.groups[0].newFromPool).toBe(true);
    expect(plan.hops).toEqual([
      { from: 'X', to: 'S', count: 2 },
      { from: 'S', to: 'A', count: 2 },
      { from: 'A', to: 'Z', count: 2 },
      { from: 'Z', to: 'N', count: 2 },
    ]);
    expect(plan.levelsDropped.map((l) => l.salesUserId)).toEqual(['X', 'S', 'A', 'Z']);
  });

  it('mid-level caller only reverses the segment below them', () => {
    const plan = planRetrieval(SALES('A'), 'X', [card(1, ['N', 'Z', 'A', 'S', 'X'])]);
    expect(plan.hops).toEqual([
      { from: 'X', to: 'S', count: 1 },
      { from: 'S', to: 'A', count: 1 },
    ]);
    expect(plan.groups[0].newPath).toEqual(['N', 'Z', 'A']);
  });

  it('caller NOT on the path (re-parent): stored path reversed to the meeting point, then ALLOCATE down to the caller', () => {
    // X re-parented under S2 (under A). Stored path N → Z → A → S → X; S2 retrieves. Meeting point = A.
    const e = edges();
    e.find((n) => n.id === 'X')!.reportingToId = 'S2';
    const plan = planRetrieval(SALES('S2'), 'X', [card(1, ['N', 'Z', 'A', 'S', 'X'])], e);
    expect(plan.hops).toEqual([
      { from: 'X', to: 'S', count: 1 },
      { from: 'S', to: 'A', count: 1 },
      { from: 'A', to: 'S2', count: 1, kind: 'ALLOCATE' },
    ]);
    expect(plan.groups[0]).toMatchObject({ newPath: ['N', 'Z', 'A', 'S2'], newFromPool: true, callerOnPath: false });
    expect(plan.levelsDropped).toEqual([
      { salesUserId: 'X', count: 1 },
      { salesUserId: 'S', count: 1 },
    ]); // A is the meeting point: its counts do not drop; the caller's Received rises
  });

  it('re-parent with NO live common manager, card from the pool: whole path into the pool, then pool → caller chain', () => {
    // M is a separate top manager; X re-parented under M.
    const e = [...edges(), { id: 'M', reportingToId: null, deletedAt: null, isActive: true }];
    e.find((n) => n.id === 'X')!.reportingToId = 'M';
    const plan = planRetrieval(SALES('M'), 'X', [card(1, ['N', 'Z', 'A', 'S', 'X'])], e);
    expect(plan.hops).toEqual([
      { from: 'X', to: 'S', count: 1 },
      { from: 'S', to: 'A', count: 1 },
      { from: 'A', to: 'Z', count: 1 },
      { from: 'Z', to: 'N', count: 1 },
      { from: 'N', to: null, count: 1 },
      { from: null, to: 'M', count: 1, kind: 'ALLOCATE' },
    ]);
    expect(plan.groups[0]).toMatchObject({ newPath: ['M'], newFromPool: true, callerOnPath: false });
  });

  it('re-parent: a REMOVED manager on the stored path is never the meeting point (walked through)', () => {
    const e = edges();
    e.find((n) => n.id === 'X')!.reportingToId = 'S2';
    e.find((n) => n.id === 'A')!.deletedAt = new Date(); // S2 still reports to the vacant A seat → Z
    const plan = planRetrieval(SALES('S2'), 'X', [card(1, ['N', 'Z', 'A', 'S', 'X'])], e);
    expect(plan.hops).toEqual([
      { from: 'X', to: 'S', count: 1 },
      { from: 'S', to: 'A', count: 1 },
      { from: 'A', to: 'Z', count: 1 },
      { from: 'Z', to: 'S2', count: 1, kind: 'ALLOCATE' }, // A removed ⇒ no hop through A on the way down
    ]);
    expect(plan.groups[0].newPath).toEqual(['N', 'Z', 'S2']);
  });

  it('legacy card not from the pool, no common manager: reversed to path[0], then path[0] → caller', () => {
    const e = [...edges(), { id: 'M', reportingToId: null, deletedAt: null, isActive: true }];
    e.find((n) => n.id === 'X')!.reportingToId = 'M';
    const plan = planRetrieval(SALES('M'), 'X', [card(1, ['S', 'X'], false)], e);
    expect(plan.hops).toEqual([
      { from: 'X', to: 'S', count: 1 },
      { from: 'S', to: 'M', count: 1, kind: 'ALLOCATE' },
    ]);
    expect(plan.groups[0]).toMatchObject({ newPath: ['S', 'M'], newFromPool: false });
  });

  it('pool operator: whole path back to the pool, path emptied', () => {
    const plan = planRetrieval(POOL, 'S', [card(1, ['N', 'Z', 'A', 'S'])]);
    expect(plan.hops[plan.hops.length - 1]).toEqual({ from: 'N', to: null, count: 1 });
    expect(plan.groups[0]).toMatchObject({ newPath: [], newFromPool: false });
  });

  it('a path that did not start at the pool gets no pool hop', () => {
    const plan = planRetrieval(POOL, 'Y', [card(1, ['M', 'Y'], false)]);
    expect(plan.hops).toEqual([{ from: 'Y', to: 'M', count: 1 }]);
  });

  it('cards with different paths form separate groups; identical ones aggregate', () => {
    const plan = planRetrieval(SALES('A'), 'X', [card(1, ['N', 'Z', 'A', 'S', 'X']), card(2, ['A', 'X'], false), card(3, ['N', 'Z', 'A', 'S', 'X'])]);
    expect(plan.groups).toHaveLength(2);
    expect(plan.groups.map((g) => g.cardIds.length).sort()).toEqual([1, 2]);
    const dropped = Object.fromEntries(plan.levelsDropped.map((l) => [l.salesUserId, l.count]));
    expect(dropped).toEqual({ X: 3, S: 2 });
  });

  it('refuses loudly (lists card numbers) when a stored path does not end at the holder', () => {
    expect(() => planRetrieval(SALES('N'), 'X', [card(1, ['N', 'Z']), card(2, [])])).toThrow(/PL-1, PL-2/);
  });
});

describe('retrievalOrder', () => {
  it('cards whose path contains the caller first, then by card number', () => {
    const cards = [
      { cardNumber: 'PL-C', allocPath: ['N', 'X'] },
      { cardNumber: 'PL-B', allocPath: ['M', 'X'] },
      { cardNumber: 'PL-A', allocPath: ['N', 'X'] },
    ];
    expect(retrievalOrder(cards, 'M').map((c) => c.cardNumber)).toEqual(['PL-B', 'PL-A', 'PL-C']);
    expect(retrievalOrder(cards, null).map((c) => c.cardNumber)).toEqual(['PL-A', 'PL-B', 'PL-C']);
  });
});

describe('computeBalances', () => {
  it('design worked check (OQ-2′): NSM allocates 10 to XSR then retrieves 4 — no negatives', () => {
    const alloc = allocationHops(SALES('N'), allocationChain(SALES('N'), 'X', edges()), 10);
    const plan = planRetrieval(
      SALES('N'),
      'X',
      Array.from({ length: 4 }, (_, i) => ({ id: `c${i}`, cardNumber: `PL-${i}`, allocPath: ['N', 'Z', 'A', 'S', 'X'], allocFromPool: true })),
    );
    const poolIn = hopsAgg('ALLOCATE', [{ from: null, to: 'N', count: 100 }]);
    const b = computeBalances({
      hops: [...poolIn, ...hopsAgg('ALLOCATE', alloc), ...hopsAgg('RETRIEVE', plan.hops)],
      held: [
        { salesUserId: 'N', clubId: 'c1', count: 94 },
        { salesUserId: 'X', clubId: 'c1', count: 6 },
      ],
      redeemed: [],
      edges: edges(),
    });
    for (const mid of ['Z', 'A', 'S']) expect(b.get(mid)!.get('c1')).toMatchObject({ received: 6, allocated: 6, held: 0 });
    expect(b.get('X')!.get('c1')).toMatchObject({ received: 6, allocated: 0, held: 6 });
    expect(b.get('N')!.get('c1')).toMatchObject({ received: 100, allocated: 6, held: 94 });
    expect(b.get(POOL_KEY)!.get('c1')).toMatchObject({ allocated: 100 });
  });

  /**
   * Invariants (audit MEDIUM 2026-11-30, OQ-2′): for every sales user and club, Received − Allocated = Held +
   * Self-redeemed; for the pool, Allocated-from-pool = cards HELD + ISSUED (so In-pool + Allocated-from-pool =
   * cards in the club).
   */
  function assertInvariants(b: ReturnType<typeof computeBalances>, held: Record<string, number>, redeemed: Record<string, number>) {
    const users = new Set([...b.keys()].filter((k) => k !== POOL_KEY));
    for (const id of [...Object.keys(held), ...Object.keys(redeemed)]) users.add(id);
    for (const id of users) {
      const c = b.get(id)?.get('c1') ?? { received: 0, allocated: 0 };
      expect({ id, net: c.received - c.allocated }).toEqual({ id, net: (held[id] ?? 0) + (redeemed[id] ?? 0) });
    }
    const outside = Object.values(held).reduce((s, n) => s + n, 0) + Object.values(redeemed).reduce((s, n) => s + n, 0);
    expect(b.get(POOL_KEY)?.get('c1')?.allocated ?? 0).toBe(outside);
  }
  const asAgg = (hops: { from: string | null; to: string | null; count: number; kind?: 'ALLOCATE' | 'RETRIEVE' }[]): HopAggregate[] =>
    hops.map((h) => ({ clubId: 'c1', kind: h.kind ?? 'RETRIEVE', from: h.from, to: h.to, count: h.count }));

  it('re-parent retrieval: cards accounted as RECEIVED by the retrieving manager; invariants hold (OQ-2′, OQ-13)', () => {
    // pool → N (10); N → Z → A → S → X (5); X moves under S2; S2 retrieves 2.
    const poolIn = allocationHops(POOL, ['N'], 10);
    const alloc = allocationHops(SALES('N'), ['Z', 'A', 'S', 'X'], 5);
    const e = edges();
    e.find((n) => n.id === 'X')!.reportingToId = 'S2';
    const plan = planRetrieval(
      SALES('S2'),
      'X',
      ['a', 'b'].map((id, i) => ({ id, cardNumber: `PL-${i}`, allocPath: ['N', 'Z', 'A', 'S', 'X'], allocFromPool: true })),
      e,
    );
    const b = computeBalances({ hops: [...hopsAgg('ALLOCATE', poolIn), ...hopsAgg('ALLOCATE', alloc), ...asAgg(plan.hops)], held: [], redeemed: [], edges: e });
    expect(b.get('S')!.get('c1')).toMatchObject({ received: 3, allocated: 3 });
    expect(b.get('X')!.get('c1')).toMatchObject({ received: 3 });
    expect(b.get('A')!.get('c1')).toMatchObject({ received: 5, allocated: 5 }); // meeting point: unchanged
    expect(b.get('S2')!.get('c1')).toMatchObject({ received: 2, allocated: 0 }); // the retrieving manager received them
    assertInvariants(b, { N: 5, X: 3, S2: 2 }, {});
  });

  it('re-parent retrieval with no common manager (via the pool) keeps the pool tile reconciled', () => {
    const e = [...edges(), { id: 'M', reportingToId: null, deletedAt: null, isActive: true }];
    e.find((n) => n.id === 'X')!.reportingToId = 'M';
    const poolIn = allocationHops(POOL, ['N', 'Z', 'A', 'S', 'X'], 6);
    const plan = planRetrieval(
      SALES('M'),
      'X',
      ['a', 'b', 'c', 'd'].map((id, i) => ({ id, cardNumber: `PL-${i}`, allocPath: ['N', 'Z', 'A', 'S', 'X'], allocFromPool: true })),
      e,
    );
    const b = computeBalances({ hops: [...hopsAgg('ALLOCATE', poolIn), ...asAgg(plan.hops)], held: [], redeemed: [], edges: e });
    expect(b.get('M')!.get('c1')).toMatchObject({ received: 4, allocated: 0 });
    expect(b.get(POOL_KEY)!.get('c1')).toMatchObject({ allocated: 6 }); // 6 out − 4 back + 4 out again
    assertInvariants(b, { X: 2, M: 4 }, {});
  });

  it('invariants after allocate + on-path retrieve + redemption', () => {
    const poolIn = allocationHops(POOL, ['N'], 20);
    const alloc = allocationHops(SALES('N'), allocationChain(SALES('N'), 'X', edges()), 10);
    const plan = planRetrieval(
      SALES('A'),
      'X',
      Array.from({ length: 3 }, (_, i) => ({ id: `c${i}`, cardNumber: `PL-${i}`, allocPath: ['N', 'Z', 'A', 'S', 'X'], allocFromPool: true })),
    );
    const b = computeBalances({
      hops: [...hopsAgg('ALLOCATE', poolIn), ...hopsAgg('ALLOCATE', alloc), ...asAgg(plan.hops)],
      held: [],
      redeemed: [{ salesUserId: 'X', clubId: 'c1', count: 2 }],
      edges: edges(),
    });
    assertInvariants(b, { N: 10, A: 3, X: 5 }, { X: 2 });
  });

  it('self- and team-redeemed (team = everyone below today, removed reps included)', () => {
    const e = edges();
    e.find((n) => n.id === 'X')!.deletedAt = new Date();
    const b = computeBalances({
      hops: [],
      held: [],
      redeemed: [
        { salesUserId: 'X', clubId: 'c1', count: 2 },
        { salesUserId: 'X2', clubId: 'c1', count: 3 },
        { salesUserId: 'A', clubId: 'c1', count: 1 },
      ],
      edges: e,
      teamFor: ['A', 'S', 'X2'],
    });
    expect(b.get('A')!.get('c1')).toMatchObject({ selfRedeemed: 1, teamRedeemed: 5 });
    expect(b.get('S')!.get('c1')).toMatchObject({ teamRedeemed: 2 });
    expect(b.get('X2')!.get('c1')).toMatchObject({ selfRedeemed: 3, teamRedeemed: 0 });
  });
});

describe('teamRedeemedTotals — one bottom-up pass (2026-12-07), identical to the per-user downline walk', () => {
  type Red = { salesUserId: string; clubId: string; count: number };
  /** The OLD per-user algorithm, kept here as the reference. */
  function reference(edgesIn: SalesUserEdge[], redeemed: Red[], users: string[]) {
    const out = new Map<string, Map<string, number>>();
    for (const u of users) {
      const below = descendantSalesUserIds(u, edgesIn, { includeDeleted: true });
      below.delete(u);
      for (const r of redeemed) {
        if (!below.has(r.salesUserId)) continue;
        let m = out.get(u);
        if (!m) out.set(u, (m = new Map()));
        m.set(r.clubId, (m.get(r.clubId) ?? 0) + r.count);
      }
    }
    return out;
  }
  /** Deterministic PRNG so a failure is reproducible. */
  function rng(seed: number) {
    let x = seed >>> 0;
    return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  }
  function randomCase(seed: number, n: number, opts: { loops: boolean }) {
    const r = rng(seed);
    const e: SalesUserEdge[] = [];
    for (let i = 0; i < n; i++) {
      // Mostly a forest (manager = an earlier person); some dangling managers, some removed people (removed chains).
      let mgr: string | null = i === 0 || r() < 0.05 ? null : `p${Math.floor(r() * i)}`;
      if (r() < 0.02) mgr = `ghost${Math.floor(r() * 3)}`;
      e.push({ id: `p${i}`, reportingToId: mgr, deletedAt: r() < 0.25 ? new Date() : null, isActive: true });
    }
    if (opts.loops) {
      // A 3-loop with a subtree hanging off it, a self-loop, and a 2-loop.
      e.push({ id: 'L1', reportingToId: 'L3', deletedAt: null }, { id: 'L2', reportingToId: 'L1', deletedAt: new Date() }, { id: 'L3', reportingToId: 'L2', deletedAt: null });
      e.push({ id: 'H1', reportingToId: 'L2', deletedAt: null }, { id: 'H2', reportingToId: 'H1', deletedAt: null });
      e.push({ id: 'SELF', reportingToId: 'SELF', deletedAt: null }, { id: 'SK', reportingToId: 'SELF', deletedAt: null });
      e.push({ id: 'T1', reportingToId: 'T2', deletedAt: null }, { id: 'T2', reportingToId: 'T1', deletedAt: null });
    }
    const ids = e.map((x) => x.id);
    const red: Red[] = [];
    for (let k = 0; k < n * 2; k++) red.push({ salesUserId: r() < 0.03 ? 'stranger' : ids[Math.floor(r() * ids.length)], clubId: r() < 0.5 ? 'g' : 's', count: Math.floor(r() * 4) });
    if (opts.loops) for (const id of ['L1', 'L2', 'L3', 'H1', 'H2', 'SELF', 'SK', 'T1', 'T2']) red.push({ salesUserId: id, clubId: 'g', count: 1 + ids.indexOf(id) });
    return { e, red, users: [...ids, 'ghost0', 'ghost1', 'ghost2', 'nobody'] };
  }
  const asObj = (m: Map<string, Map<string, number>>) => Object.fromEntries([...m].map(([k, v]) => [k, Object.fromEntries(v)]));

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('random tree seed %i (removed chains, dangling managers): same as the walk', (seed) => {
    const { e, red, users } = randomCase(seed, 300, { loops: false });
    const ref = reference(e, red, users);
    const got = teamRedeemedTotals(e, red);
    expect(asObj(new Map(users.filter((u) => got.has(u)).map((u) => [u, got.get(u)!])))).toEqual(asObj(ref));
  });

  it.each([11, 12, 13])('random tree + reporting loops seed %i: same as the walk; a loop member counts each person once', (seed) => {
    const { e, red, users } = randomCase(seed, 200, { loops: true });
    const ref = reference(e, red, users);
    const got = teamRedeemedTotals(e, red);
    expect(asObj(new Map(users.filter((u) => got.has(u)).map((u) => [u, got.get(u)!])))).toEqual(asObj(ref));
  });

  it('loops by hand: everyone in a loop gets the group total minus own — never double counted', () => {
    const e: SalesUserEdge[] = [
      { id: 'a', reportingToId: 'b' },
      { id: 'b', reportingToId: 'a' },
      { id: 'c', reportingToId: 'a' },
      { id: 's', reportingToId: 's' },
    ];
    const red = [
      { salesUserId: 'a', clubId: 'g', count: 1 },
      { salesUserId: 'b', clubId: 'g', count: 10 },
      { salesUserId: 'c', clubId: 'g', count: 100 },
      { salesUserId: 's', clubId: 'g', count: 5 },
    ];
    const t = teamRedeemedTotals(e, red);
    expect(t.get('a')!.get('g')).toBe(110);
    expect(t.get('b')!.get('g')).toBe(101);
    expect(t.has('c')).toBe(false);
    expect(t.has('s')).toBe(false); // a self-loop has nobody below
  });

  it('perf: 5,000 people + 20,000 redemption rows in well under a second', () => {
    const r = rng(99);
    const e: SalesUserEdge[] = [];
    for (let i = 0; i < 5_000; i++) e.push({ id: `p${i}`, reportingToId: i < 5 ? null : `p${Math.floor(r() * Math.min(i, 1 + i / 2))}`, deletedAt: r() < 0.3 ? new Date() : null });
    const red = Array.from({ length: 20_000 }, () => ({ salesUserId: `p${Math.floor(r() * 5_000)}`, clubId: ['g', 's', 'b'][Math.floor(r() * 3)], count: 1 }));
    const t0 = Date.now();
    const t = teamRedeemedTotals(e, red);
    const b = computeBalances({ hops: [], held: [], redeemed: red, edges: e, teamFor: e.map((x) => x.id) });
    const ms = Date.now() - t0;
    expect(ms).toBeLessThan(1_000);
    const tops = ['p0', 'p1', 'p2', 'p3', 'p4'];
    // Every row is somebody's own or below exactly one top (forest): Σ over tops of (own + team) = all rows.
    const sum = tops.reduce((n, id) => n + [...(t.get(id)?.values() ?? [])].reduce((a, x) => a + x, 0), 0);
    const own = red.filter((x) => tops.includes(x.salesUserId)).length;
    expect(sum + own).toBe(20_000);
    expect(b.size).toBeGreaterThan(4_000);
  });
});

// ── Zonal admin (ZTMSE, ZTMSE phase 1 — owner 2026-12-10) ─────────────────────────────────────────────────────
//
// Every movement below is replayed card by card through a tiny in-memory model of the service (the same rule
// functions the service applies: allocationChain / allocationHops / planRetrieval / retrievalOrder /
// assertZonalRetrievable), and after EVERY step the money-like invariants are asserted:
//   per person + club:  Received − Allocated = Held + Self-redeemed   (and Received, Allocated ≥ 0)
//   pool:               In-pool + Allocated-from-pool = cards in the club
//   every HELD card's stored path ends at its holder, a REDEEMED card left its holder, no card is counted twice.

describe('ZTMSE (zonal admin) — allocation rules + invariants', () => {
  type Node = { id: string; reportingToId: string | null; deletedAt: Date | null; isActive: boolean; levelCode: string };
  /*
   *   N (NSM) ─┬─ Z (ZNM) ── R (RSM) ─┬─ X (XSR)
   *            │                      └─ X2 (XSR)
   *            ├─ Z2 (ZNM) ── Y (XSR)              ← another zone
   *            ├─ T  (ZONAL, zone Z)                ← the ZTMSE under test
   *            └─ T2 (ZONAL, zone Z)                ← a second ZTMSE of the same zone
   *   T3 (ZONAL, zone Z, reports to nobody — no NSM above the zone)
   */
  const world = (): Node[] => [
    { id: 'N', reportingToId: null, deletedAt: null, isActive: true, levelCode: 'NSM' },
    { id: 'Z', reportingToId: 'N', deletedAt: null, isActive: true, levelCode: 'ZNM' },
    { id: 'R', reportingToId: 'Z', deletedAt: null, isActive: true, levelCode: 'RSM' },
    { id: 'X', reportingToId: 'R', deletedAt: null, isActive: true, levelCode: 'XSR' },
    { id: 'X2', reportingToId: 'R', deletedAt: null, isActive: true, levelCode: 'XSR' },
    { id: 'Z2', reportingToId: 'N', deletedAt: null, isActive: true, levelCode: 'ZNM' },
    { id: 'Y', reportingToId: 'Z2', deletedAt: null, isActive: true, levelCode: 'XSR' },
    { id: 'T', reportingToId: 'N', deletedAt: null, isActive: true, levelCode: 'ZONAL' },
    { id: 'T2', reportingToId: 'N', deletedAt: null, isActive: true, levelCode: 'ZONAL' },
    { id: 'T3', reportingToId: null, deletedAt: null, isActive: true, levelCode: 'ZONAL' },
  ];
  const ZONAL = (id: string, znmId: string | null = 'Z', zoneStatus: ZoneStatus = 'OK'): ZonalActor => ({ kind: 'ZONAL', salesUserId: id, znmId, zoneStatus });
  const T = ZONAL('T');

  type Card = { id: string; cardNumber: string; allocPath: string[]; allocFromPool: boolean; holder: string | null; status: 'IN_POOL' | 'HELD' | 'REDEEMED'; redeemedBy?: string };

  /** The service's write path, in memory — the SAME rule functions, card by card. */
  class Sim {
    cards: Card[];
    hops: HopAggregate[] = [];
    constructor(public edges: Node[], total = 60) {
      this.cards = Array.from({ length: total }, (_, i) => ({ id: `c${i}`, cardNumber: `PL-${String(i).padStart(4, '0')}`, allocPath: [], allocFromPool: false, holder: null, status: 'IN_POOL' }));
    }
    private node = (id: string) => this.edges.find((e) => e.id === id)!;
    allocate(actor: AllocationActor, to: string, count: number): string[] {
      const chain = allocationChain(actor, to, this.edges);
      const holder = holderIdOf(actor);
      const free = this.cards
        .filter((c) => (holder ? c.status === 'HELD' && c.holder === holder : c.status === 'IN_POOL'))
        .sort((a, b) => (a.cardNumber < b.cardNumber ? -1 : 1));
      if (free.length < count) throw new Error(`short: ${free.length} < ${count}`);
      for (const c of free.slice(0, count)) {
        c.allocPath = holder ? [...c.allocPath, ...chain] : [...chain];
        if (!holder) c.allocFromPool = true;
        c.status = 'HELD';
        c.holder = to;
      }
      for (const h of allocationHops(actor, chain, count)) this.hops.push({ clubId: 'c1', kind: 'ALLOCATE', from: h.from, to: h.to, count: h.count });
      return chain;
    }
    retrieve(actor: AllocationActor, from: string, count: number) {
      if (!this.edges.some((e) => e.id === from)) throw new Error('unknown');
      if (actor.kind === 'ZONAL') assertZonalRetrievable(actor, from, this.edges);
      if (actor.kind === 'SALES') {
        if (actor.salesUserId === from || !descendantSalesUserIds(actor.salesUserId, this.edges, { includeDeleted: true }).has(from)) {
          throw new AllocationRuleError('NOT_IN_TEAM', 'not in team');
        }
      }
      const caller = holderIdOf(actor);
      const held = retrievalOrder(this.cards.filter((c) => c.status === 'HELD' && c.holder === from), caller);
      if (held.length < count) throw new Error(`short: ${held.length} < ${count}`);
      const picked = held.slice(0, count);
      const plan = planRetrieval(actor, from, picked, this.edges);
      for (const g of plan.groups) {
        for (const id of g.cardIds) {
          const c = this.cards.find((x) => x.id === id)!;
          if (caller) {
            c.holder = caller;
            c.allocPath = [...g.newPath];
            c.allocFromPool = g.newFromPool;
          } else {
            c.status = 'IN_POOL';
            c.holder = null;
            c.allocPath = [];
            c.allocFromPool = false;
          }
        }
      }
      for (const h of plan.hops) this.hops.push({ clubId: 'c1', kind: h.kind ?? 'RETRIEVE', from: h.from, to: h.to, count: h.count });
      return plan;
    }
    redeem(who: string, count: number) {
      const held = this.cards.filter((c) => c.status === 'HELD' && c.holder === who).slice(0, count);
      for (const c of held) {
        c.status = 'REDEEMED';
        c.redeemedBy = who;
        c.holder = null;
      }
    }
    heldBy = (id: string) => this.cards.filter((c) => c.status === 'HELD' && c.holder === id).length;
    balances() {
      const held = new Map<string, number>();
      const red = new Map<string, number>();
      for (const c of this.cards) {
        if (c.status === 'HELD') held.set(c.holder!, (held.get(c.holder!) ?? 0) + 1);
        if (c.status === 'REDEEMED') red.set(c.redeemedBy!, (red.get(c.redeemedBy!) ?? 0) + 1);
      }
      return computeBalances({
        hops: this.hops,
        held: [...held].map(([salesUserId, count]) => ({ salesUserId, clubId: 'c1', count })),
        redeemed: [...red].map(([salesUserId, count]) => ({ salesUserId, clubId: 'c1', count })),
        edges: this.edges,
      });
    }
    bal = (id: string) => this.balances().get(id)?.get('c1') ?? { received: 0, allocated: 0, held: 0, selfRedeemed: 0, teamRedeemed: 0 };
    /** THE invariants — after every step. */
    check() {
      const b = this.balances();
      const people = new Set([...this.edges.map((e) => e.id), ...[...b.keys()].filter((k) => k !== POOL_KEY)]);
      for (const id of people) {
        const c = b.get(id)?.get('c1') ?? { received: 0, allocated: 0, held: 0, selfRedeemed: 0 };
        const held = this.heldBy(id);
        const redeemed = this.cards.filter((x) => x.status === 'REDEEMED' && x.redeemedBy === id).length;
        expect({ id, net: c.received - c.allocated, held: c.held }).toEqual({ id, net: held + redeemed, held });
        expect({ id, receivedNonNeg: c.received >= 0, allocatedNonNeg: c.allocated >= 0 }).toEqual({ id, receivedNonNeg: true, allocatedNonNeg: true });
      }
      const inPool = this.cards.filter((c) => c.status === 'IN_POOL').length;
      expect(inPool + (b.get(POOL_KEY)?.get('c1')?.allocated ?? 0)).toBe(this.cards.length);
      for (const c of this.cards) {
        if (c.status === 'HELD') expect({ card: c.id, end: c.allocPath[c.allocPath.length - 1] }).toEqual({ card: c.id, end: c.holder });
        if (c.status === 'HELD') expect(new Set(c.allocPath).size).toBe(c.allocPath.length); // nobody twice on a card's path
      }
    }
  }

  describe('giving TO a ZTMSE — existing NSM / pool rules unchanged', () => {
    it('NSM → ZTMSE: one hop, the ZTMSE holds them', () => {
      const s = new Sim(world());
      s.allocate(POOL, 'N', 20);
      expect(s.allocate(SALES('N'), 'T', 8)).toEqual(['T']);
      expect(s.heldBy('T')).toBe(8);
      expect(s.cards.find((c) => c.holder === 'T')!.allocPath).toEqual(['N', 'T']);
      s.check();
    });

    it('pool → ZTMSE with an NSM above: passes through the NSM; without an NSM: straight to the ZTMSE', () => {
      const s = new Sim(world());
      expect(s.allocate(POOL, 'T', 5)).toEqual(['N', 'T']);
      expect(s.allocate(POOL, 'T3', 4)).toEqual(['T3']);
      expect(s.bal('N')).toMatchObject({ received: 5, allocated: 5, held: 0 });
      expect(s.bal('T3')).toMatchObject({ received: 4, allocated: 0, held: 4 });
      s.check();
    });

    it('a ZNM (or anyone but the NSM chain) giving to a ZTMSE is refused NOT_IN_TEAM', () => {
      const e = world();
      for (const giver of ['Z', 'R', 'X', 'Z2']) {
        expect(() => allocationChain(SALES(giver), 'T', e)).toThrow(expect.objectContaining({ code: 'NOT_IN_TEAM' }));
      }
    });
  });

  describe('giving FROM a ZTMSE — only to their zone, cards pass THROUGH the ZNM', () => {
    it('ZTMSE → ZNM / RSM / XSR: chain = ZNM → … → target', () => {
      const e = world();
      expect(allocationChain(T, 'Z', e)).toEqual(['Z']);
      expect(allocationChain(T, 'R', e)).toEqual(['Z', 'R']);
      expect(allocationChain(T, 'X', e)).toEqual(['Z', 'R', 'X']);
      expect(allocationHops(T, ['Z', 'R', 'X'], 3)).toEqual([
        { from: 'T', to: 'Z', count: 3 },
        { from: 'Z', to: 'R', count: 3 },
        { from: 'R', to: 'X', count: 3 },
      ]);
    });

    it('a REMOVED RSM between is walked through with no hop; removed reps are still in the zone for take-back only', () => {
      const e = world();
      e.find((n) => n.id === 'R')!.deletedAt = new Date();
      expect(allocationChain(T, 'X', e)).toEqual(['Z', 'X']);
      expect(() => allocationChain(T, 'R', e)).toThrow(expect.objectContaining({ code: 'TARGET_REMOVED' }));
    });

    it('full flow pool → NSM → ZTMSE → XSR: every level adds up', () => {
      const s = new Sim(world());
      s.allocate(POOL, 'N', 30);
      s.check();
      s.allocate(SALES('N'), 'T', 12);
      s.check();
      s.allocate(T, 'X', 5);
      s.check();
      expect(s.cards.find((c) => c.holder === 'X')!.allocPath).toEqual(['N', 'T', 'Z', 'R', 'X']);
      expect(s.bal('T')).toMatchObject({ received: 12, allocated: 5, held: 7 });
      expect(s.bal('Z')).toMatchObject({ received: 5, allocated: 5, held: 0 });
      expect(s.bal('R')).toMatchObject({ received: 5, allocated: 5, held: 0 });
      expect(s.bal('N')).toMatchObject({ received: 30, allocated: 12, held: 18 });
      s.redeem('X', 2);
      s.check();
    });

    it('refusals: outside the zone, no zone, invalid / removed ZNM, self, inactive / removed target, unknown', () => {
      const e = world();
      expect(() => allocationChain(T, 'Y', e)).toThrow(expect.objectContaining({ code: 'NOT_IN_ZONE', message: 'That person is not in your zone.' }));
      expect(() => allocationChain(T, 'N', e)).toThrow(expect.objectContaining({ code: 'NOT_IN_ZONE' })); // above the zone
      expect(() => allocationChain(T, 'T2', e)).toThrow(expect.objectContaining({ code: 'NOT_IN_ZONE' })); // another ZTMSE
      expect(() => allocationChain(ZONAL('T', null, 'NO_ZONE'), 'X', e)).toThrow(
        expect.objectContaining({ code: 'NO_ZONE', message: 'Your zone is not set — ask head office to pick your ZNM on the Employee hierarchy page.' }),
      );
      expect(() => allocationChain(ZONAL('T', null, 'ZNM_INVALID'), 'X', e)).toThrow(expect.objectContaining({ code: 'NO_ZONE' }));
      expect(() => allocationChain(ZONAL('T', 'Z', 'ZNM_REMOVED'), 'X', e)).toThrow(expect.objectContaining({ code: 'NO_ZONE', message: expect.stringMatching(/removed/) }));
      expect(() => allocationChain(T, 'T', e)).toThrow(expect.objectContaining({ code: 'SELF' }));
      expect(() => allocationChain(T, 'nope', e)).toThrow(expect.objectContaining({ code: 'UNKNOWN_USER' }));
      const e2 = world();
      e2.find((n) => n.id === 'X')!.isActive = false;
      e2.find((n) => n.id === 'X2')!.deletedAt = new Date();
      expect(() => allocationChain(T, 'X', e2)).toThrow(expect.objectContaining({ code: 'TARGET_INACTIVE' }));
      expect(() => allocationChain(T, 'X2', e2)).toThrow(expect.objectContaining({ code: 'TARGET_REMOVED' }));
    });

    it('the ZNM no longer at the ZNM level / gone from the tree ⇒ NO_ZONE wording (never "not in your zone")', () => {
      const e = world();
      e.find((n) => n.id === 'Z')!.levelCode = 'RSM';
      expect(() => allocationChain(T, 'X', e)).toThrow(expect.objectContaining({ code: 'NO_ZONE', message: expect.stringMatching(/^Your zone is not set/) }));
      expect(() => assertZonalRetrievable(T, 'X', e)).toThrow(expect.objectContaining({ code: 'NO_ZONE' }));
      expect(() => allocationChain(T, 'X', world().filter((n) => n.id !== 'Z'))).toThrow(expect.objectContaining({ code: 'NO_ZONE' }));
    });

    it('an INACTIVE (vacant) ZNM is passed through like any inactive manager; giving to the ZNM itself is refused', () => {
      const e = world();
      e.find((n) => n.id === 'Z')!.isActive = false;
      const t = ZONAL('T', 'Z', 'ZNM_INACTIVE');
      expect(allocationChain(t, 'X', e)).toEqual(['Z', 'R', 'X']);
      expect(() => allocationChain(t, 'Z', e)).toThrow(expect.objectContaining({ code: 'TARGET_INACTIVE' }));
    });

    it('loop → ZONE_BROKEN: the ZTMSE inside its own zone, or linked to itself — nothing moves', () => {
      const e = world();
      e.find((n) => n.id === 'T')!.reportingToId = 'R'; // T now sits inside zone Z
      expect(() => allocationChain(T, 'X', e)).toThrow(expect.objectContaining({ code: 'ZONE_BROKEN' }));
      expect(() => assertZonalRetrievable(T, 'X', e)).toThrow(expect.objectContaining({ code: 'ZONE_BROKEN' }));
      // a reporting loop through the ZTMSE: Z → T → R → Z
      const loop = world();
      loop.find((n) => n.id === 'T')!.reportingToId = 'R';
      loop.find((n) => n.id === 'Z')!.reportingToId = 'T';
      expect(() => allocationChain(T, 'X', loop)).toThrow(expect.objectContaining({ code: 'ZONE_BROKEN' }));
      expect(() => allocationChain(ZONAL('T', 'T'), 'X', world())).toThrow(expect.objectContaining({ code: 'ZONE_BROKEN' }));
    });
  });

  describe('taking back by a ZTMSE — anyone in the zone, into their own stock', () => {
    it('cards the ZTMSE gave: on-path segment reversal back to the ZTMSE', () => {
      const s = new Sim(world());
      s.allocate(POOL, 'T', 10);
      s.allocate(T, 'X', 6);
      const plan = s.retrieve(T, 'X', 4);
      expect(plan.groups.every((g) => g.callerOnPath)).toBe(true);
      expect(plan.levelsDropped.map((l) => l.salesUserId)).toEqual(['X', 'R', 'Z']);
      expect(s.heldBy('T')).toBe(8);
      expect(s.cards.filter((c) => c.holder === 'T').every((c) => c.allocPath.join() === 'N,T')).toBe(true);
      s.check();
    });

    it('cards the NSM gave into the zone: meeting point = the NSM, then NSM → ZTMSE', () => {
      const s = new Sim(world());
      s.allocate(POOL, 'N', 10);
      s.allocate(SALES('N'), 'X', 6);
      const plan = s.retrieve(T, 'X', 2);
      expect(plan.hops).toEqual([
        { from: 'X', to: 'R', count: 2 },
        { from: 'R', to: 'Z', count: 2 },
        { from: 'Z', to: 'N', count: 2 },
        { from: 'N', to: 'T', count: 2, kind: 'ALLOCATE' },
      ]);
      expect(s.bal('T')).toMatchObject({ received: 2, allocated: 0, held: 2 });
      expect(s.bal('N')).toMatchObject({ received: 10, allocated: 6, held: 4 }); // meeting point unchanged
      s.check();
    });

    it('pool cards with a top-level ZTMSE (no NSM above them): whole path into the pool, then pool → ZTMSE', () => {
      const s = new Sim(world());
      s.allocate(POOL, 'X', 5);
      const plan = s.retrieve(ZONAL('T3'), 'X', 3);
      expect(plan.hops.slice(-2)).toEqual([
        { from: 'N', to: null, count: 3 },
        { from: null, to: 'T3', count: 3, kind: 'ALLOCATE' },
      ]);
      expect(s.cards.filter((c) => c.holder === 'T3').every((c) => c.allocFromPool && c.allocPath.join() === 'T3')).toBe(true);
      s.check();
    });

    it('cards ANOTHER ZTMSE gave into the zone: meeting point = the NSM above both', () => {
      const s = new Sim(world());
      s.allocate(POOL, 'T2', 8);
      s.allocate(ZONAL('T2'), 'X2', 8);
      const plan = s.retrieve(T, 'X2', 5);
      expect(plan.levelsDropped.map((l) => l.salesUserId)).toEqual(['X2', 'R', 'Z', 'T2']);
      expect(s.bal('T2')).toMatchObject({ received: 3, allocated: 3, held: 0 });
      expect(s.bal('T')).toMatchObject({ received: 5, held: 5 });
      s.check();
      // and the other ZTMSE's OWN stock is never reachable
      s.allocate(POOL, 'T2', 2);
      expect(() => s.retrieve(T, 'T2', 1)).toThrow(expect.objectContaining({ code: 'NOT_IN_ZONE' }));
      s.check();
    });

    it('from a REMOVED rep in the zone (M3) — and with the ZNM removed too; never outside the zone / from self', () => {
      const s = new Sim(world());
      s.allocate(POOL, 'X', 6);
      s.edges.find((n) => n.id === 'X')!.deletedAt = new Date();
      s.retrieve(T, 'X', 2);
      s.check();
      s.edges.find((n) => n.id === 'Z')!.deletedAt = new Date();
      s.retrieve(ZONAL('T', 'Z', 'ZNM_REMOVED'), 'X', 2); // the zone of a removed ZNM still gives its cards back
      s.check();
      expect(s.heldBy('T')).toBe(4);
      expect(() => s.retrieve(ZONAL('T', null, 'NO_ZONE'), 'X', 1)).toThrow(expect.objectContaining({ code: 'NO_ZONE' }));
      s.allocate(POOL, 'Y', 1);
      expect(() => s.retrieve(T, 'Y', 1)).toThrow(expect.objectContaining({ code: 'NOT_IN_ZONE', message: expect.stringMatching(/not in your zone/) }));
      expect(() => s.retrieve(T, 'T', 1)).toThrow(expect.objectContaining({ code: 'SELF' }));
      s.check();
    });

    it('the NSM / ZNM taking back cards a ZTMSE gave: the ZTMSE’s figures drop exactly', () => {
      const s = new Sim(world());
      s.allocate(POOL, 'N', 20);
      s.allocate(SALES('N'), 'T', 10);
      s.allocate(T, 'X', 10);
      s.retrieve(SALES('Z'), 'X', 3); // ZNM on the path ⇒ segment back to the ZNM
      s.check();
      s.retrieve(SALES('N'), 'X', 4); // NSM on the path ⇒ back through Z, T to the NSM
      expect(s.bal('T')).toMatchObject({ received: 6, allocated: 6, held: 0 });
      s.check();
      s.retrieve(POOL, 'X', 3); // HO ⇒ back into the pool
      s.check();
      expect(s.heldBy('X')).toBe(0);
    });
  });

  it('property: 400 random moves (pool / NSM / ZNM / RSM / three ZTMSEs, refusals included) — invariants after EVERY step', () => {
    let seed = 20261210;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const s = new Sim(world(), 200);
    const actors: AllocationActor[] = [POOL, SALES('N'), SALES('Z'), SALES('R'), T, ZONAL('T2'), ZONAL('T3')];
    const people = ['N', 'Z', 'R', 'X', 'X2', 'Z2', 'Y', 'T', 'T2', 'T3'];
    const tally = { ok: 0, refused: 0 };
    for (let step = 0; step < 400; step++) {
      const actor = actors[rnd(actors.length)];
      const who = people[rnd(people.length)];
      const count = 1 + rnd(6);
      try {
        const op = rnd(10);
        if (op < 5) s.allocate(actor, who, count);
        else if (op < 9) s.retrieve(actor, who, count);
        else s.redeem(who, count);
        tally.ok++;
      } catch (e) {
        if (!(e instanceof AllocationRuleError) && !/^short|^unknown/.test((e as Error).message)) throw e;
        tally.refused++;
      }
      s.check();
      if (step === 200) s.edges.find((n) => n.id === 'R')!.deletedAt = new Date(); // a manager leaves mid-campaign
    }
    expect(tally.ok).toBeGreaterThan(100);
    expect(tally.refused).toBeGreaterThan(20);
  });
});
