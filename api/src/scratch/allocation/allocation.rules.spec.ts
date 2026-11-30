import {
  AllocationRuleError,
  allocationChain,
  allocationHops,
  computeBalances,
  HopAggregate,
  planRetrieval,
  POOL_KEY,
  retrievalOrder,
} from './allocation.rules';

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

  it('caller NOT on the path (re-parent): whole stored path reversed incl. the pool hop; path reset to [caller]', () => {
    const plan = planRetrieval(SALES('M'), 'X', [card(1, ['N', 'Z', 'A', 'S', 'X'])]);
    expect(plan.hops).toEqual([
      { from: 'X', to: 'S', count: 1 },
      { from: 'S', to: 'A', count: 1 },
      { from: 'A', to: 'Z', count: 1 },
      { from: 'Z', to: 'N', count: 1 },
      { from: 'N', to: null, count: 1 },
    ]);
    expect(plan.groups[0]).toMatchObject({ newPath: ['M'], newFromPool: false, callerOnPath: false });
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

  it('re-parent between allocation and retrieval changes nothing for the original path (OQ-13)', () => {
    const alloc = allocationHops(SALES('A'), ['S', 'X'], 5);
    // X is moved under S2 afterwards; S2 retrieves 2 — S2 is not on the stored path ⇒ whole path reversed.
    const plan = planRetrieval(SALES('S2'), 'X', [
      { id: 'a', cardNumber: 'PL-1', allocPath: ['A', 'S', 'X'], allocFromPool: false },
      { id: 'b', cardNumber: 'PL-2', allocPath: ['A', 'S', 'X'], allocFromPool: false },
    ]);
    const b = computeBalances({
      hops: [...hopsAgg('ALLOCATE', alloc), ...hopsAgg('RETRIEVE', plan.hops)],
      held: [],
      redeemed: [],
      edges: edges(),
    });
    expect(b.get('S')!.get('c1')).toMatchObject({ received: 3, allocated: 3 });
    expect(b.get('X')!.get('c1')).toMatchObject({ received: 3 });
    expect(b.get('A')!.get('c1')).toMatchObject({ allocated: 3 });
    expect(b.get('S2')?.get('c1')?.received ?? 0).toBe(0); // caller's Held rises from card rows, Received not inflated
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
