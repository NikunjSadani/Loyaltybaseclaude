import {
  AllocationRuleError,
  allocationChain,
  allocationHops,
  computeBalances,
  HopAggregate,
  planRetrieval,
  POOL_KEY,
  retrievalOrder,
  teamRedeemedTotals,
} from './allocation.rules';
import { descendantSalesUserIds, SalesUserEdge } from '../../sales/sales-hierarchy-access.helper';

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
