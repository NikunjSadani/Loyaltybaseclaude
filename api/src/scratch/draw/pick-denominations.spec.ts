import {
  DenominationState,
  DrawRng,
  InvalidPoolStateError,
  normaliseZone,
  pickDenominations,
  PoolExhaustedError,
  seededRng,
  shuffle,
} from './pick-denominations';

/**
 * Property tests for the pure draw (design §3.5) — hand-rolled generator, seeded RNG (no fast-check).
 * A simulator keeps the club pool + per-zone tallies exactly as draw.service does (drawnCount += Δ, tally += Δ).
 */
class Sim {
  totals = new Map<bigint, number>();
  drawn = new Map<bigint, number>();
  zones = new Map<string, Map<bigint, number>>();
  forced = 0;
  constructor(mix: Array<[number, number]>) {
    for (const [rupees, n] of mix) this.topUp(rupees, n);
  }
  topUp(rupees: number, n: number) {
    const a = BigInt(rupees * 100);
    this.totals.set(a, (this.totals.get(a) ?? 0) + n);
    if (!this.drawn.has(a)) this.drawn.set(a, 0);
  }
  remaining(): number {
    let r = 0;
    for (const [a, t] of this.totals) r += t - (this.drawn.get(a) ?? 0);
    return r;
  }
  exhaustedAny(): boolean {
    return [...this.totals].some(([a, t]) => t - (this.drawn.get(a) ?? 0) === 0);
  }
  state(zone: string): DenominationState[] {
    const z = this.zones.get(zone) ?? new Map<bigint, number>();
    return [...this.totals].map(([a, t]) => ({ amountPaise: a, total: t, drawn: this.drawn.get(a) ?? 0, zoneCount: z.get(a) ?? 0 }));
  }
  draw(zone: string, k: number, rng: DrawRng): bigint[] {
    const r = pickDenominations(this.state(zone), k, rng);
    const z = this.zones.get(zone) ?? new Map<bigint, number>();
    for (const [a, n] of r.delta) {
      this.drawn.set(a, (this.drawn.get(a) ?? 0) + n);
      z.set(a, (z.get(a) ?? 0) + n);
    }
    this.zones.set(zone, z);
    this.forced += r.forcedOffRatio;
    expect(r.values).toHaveLength(k);
    const counted = new Map<bigint, number>();
    for (const v of r.values) counted.set(v, (counted.get(v) ?? 0) + 1);
    expect(counted).toEqual(r.delta);
    return r.values;
  }
  /** Post-draw deviation numerators T·m − d·S for a zone (D' · S). */
  deviations(zone: string): { num: bigint; S: bigint }[] {
    const z = this.zones.get(zone) ?? new Map<bigint, number>();
    const S = [...this.totals.values()].reduce((s, t) => s + BigInt(t), 0n);
    const m = [...z.values()].reduce((s, n) => s + BigInt(n), 0n);
    return [...this.totals].map(([a, t]) => ({ num: BigInt(t) * m - BigInt(z.get(a) ?? 0) * S, S }));
  }
}

const MIXES: Array<{ name: string; mix: Array<[number, number]> }> = [
  { name: '70/20/10', mix: [[10, 700], [50, 200], [100, 100]] },
  { name: '50/30/15/5', mix: [[10, 500], [20, 300], [50, 150], [500, 50]] },
  { name: '999/1', mix: [[10, 999], [1000, 1]] },
  { name: '6 amounts', mix: [[5, 400], [10, 250], [20, 150], [50, 100], [100, 70], [500, 30]] },
  { name: 'single amount', mix: [[25, 300]] },
];

function assertBound(sim: Sim, zone: string, amounts: number) {
  const upper = amounts <= 3 ? 1n : 2n;
  for (const { num, S } of sim.deviations(zone)) {
    expect(num > -S).toBe(true); // D' > −1
    expect(num < upper * S).toBe(true); // D' < 1 (≤3 amounts) / < 2 (4–6)
  }
}

describe('pickDenominations — properties (seeded)', () => {
  for (const { name, mix } of MIXES) {
    for (const zonesCount of [1, 3, 8]) {
      it(`${name}, ${zonesCount} zone(s): exact totals on full exhaustion, zone bound while nothing is exhausted`, () => {
        const rng = seededRng(name.length * 1000 + zonesCount);
        const sim = new Sim(mix);
        const zones = Array.from({ length: zonesCount }, (_, i) => `Z${i}`);
        while (sim.remaining() > 0) {
          const zone = zones[rng.randomInt(zones.length)];
          const k = Math.min(1 + rng.randomInt(6), sim.remaining());
          const exhaustedBefore = sim.exhaustedAny();
          sim.draw(zone, k, rng);
          for (const [a, t] of sim.totals) expect(sim.drawn.get(a)!).toBeLessThanOrEqual(t);
          if (!exhaustedBefore && !sim.exhaustedAny()) assertBound(sim, zone, mix.length);
        }
        for (const [a, t] of sim.totals) expect(sim.drawn.get(a)).toBe(t); // exact
        const zoneSum = [...sim.zones.values()].reduce((s, z) => s + [...z.values()].reduce((x, y) => x + y, 0), 0);
        expect(zoneSum).toBe(mix.reduce((s, [, n]) => s + n, 0));
      });
    }
  }

  it('zone sizes 1…5,000 on a large pool: −1 < D′ after every single draw; < 1 for 3 amounts, < 2 for 4–6', () => {
    for (const { mix } of MIXES.slice(0, 4)) {
      const scaled = mix.map(([r, n]) => [r, n * 100] as [number, number]);
      const rng = seededRng(42 + mix.length);
      const sim = new Sim(scaled);
      for (let i = 0; i < 5_000; i++) {
        sim.draw('BIG', 1, rng);
        assertBound(sim, 'BIG', mix.length);
      }
    }
  });

  it('mid-run top-ups (T grows): Σ drawn == Σ created, drawn ≤ total, full exhaustion exact', () => {
    const rng = seededRng(7);
    const sim = new Sim([[10, 200], [50, 50]]);
    let draws = 0;
    let toppedUp = 0;
    while (sim.remaining() > 0) {
      sim.draw(`Z${rng.randomInt(4)}`, Math.min(1 + rng.randomInt(6), sim.remaining()), rng);
      draws++;
      if (draws % 20 === 0 && toppedUp < 5) {
        sim.topUp(toppedUp % 2 ? 50 : 100, 40);
        toppedUp++;
      }
      for (const [a, t] of sim.totals) expect(sim.drawn.get(a)!).toBeLessThanOrEqual(t);
    }
    expect(toppedUp).toBe(5);
    for (const [a, t] of sim.totals) expect(sim.drawn.get(a)).toBe(t);
  });

  it('k = 1…6 in one call never draws from an empty amount', () => {
    const rng = seededRng(99);
    for (let trial = 0; trial < 500; trial++) {
      const pool: DenominationState[] = [
        { amountPaise: 1000n, total: 10, drawn: 10, zoneCount: 0 },
        { amountPaise: 5000n, total: 5, drawn: rng.randomInt(3), zoneCount: rng.randomInt(4) },
        { amountPaise: 10000n, total: 4, drawn: 4 - (1 + rng.randomInt(3)), zoneCount: 0 },
      ];
      const remaining = pool.reduce((s, p) => s + p.total - p.drawn, 0);
      const k = 1 + rng.randomInt(Math.min(6, remaining));
      const r = pickDenominations(pool, k, rng);
      expect(r.delta.get(1000n) ?? 0).toBe(0);
      for (const p of pool) expect((r.delta.get(p.amountPaise) ?? 0) <= p.total - p.drawn).toBe(true);
    }
  });

  it('deterministic for a given seed; different seeds differ', () => {
    const pool: DenominationState[] = [
      { amountPaise: 1000n, total: 700, drawn: 0, zoneCount: 0 },
      { amountPaise: 5000n, total: 200, drawn: 0, zoneCount: 0 },
      { amountPaise: 10000n, total: 100, drawn: 0, zoneCount: 0 },
    ];
    const run = (seed: number) => {
      const rng = seededRng(seed);
      const sim = new Sim([[10, 700], [50, 200], [100, 100]]);
      return Array.from({ length: 50 }, () => sim.draw('Z', 3, rng).join(',')).join('|');
    };
    expect(run(1)).toBe(run(1));
    expect(run(1)).not.toBe(run(2));
    expect(pickDenominations(pool, 6, seededRng(5))).toEqual(pickDenominations(pool, 6, seededRng(5)));
  });

  it('unpredictability smoke: first top-value position in a fresh zone spreads over draws 1–10, none > 30%', () => {
    const rng = seededRng(2026);
    const positions = new Map<number, number>();
    const zonesRun = 3000;
    for (let z = 0; z < zonesRun; z++) {
      const sim = new Sim([[10, 70_000], [50, 20_000], [100, 10_000]]);
      for (let i = 1; i <= 10; i++) {
        const [v] = sim.draw('Z', 1, rng);
        if (v === 10000n) {
          positions.set(i, (positions.get(i) ?? 0) + 1);
          break;
        }
      }
    }
    const total = [...positions.values()].reduce((s, n) => s + n, 0);
    expect(total).toBe(zonesRun); // the must-serve rule guarantees it by draw 10
    expect(positions.size).toBeGreaterThanOrEqual(8);
    for (const n of positions.values()) expect(n / zonesRun).toBeLessThanOrEqual(0.3);
  });

  it('forced off-ratio is counted when an exhausted amount still has a positive deficit', () => {
    const pool: DenominationState[] = [
      { amountPaise: 1000n, total: 50, drawn: 0, zoneCount: 0 },
      { amountPaise: 10000n, total: 50, drawn: 50, zoneCount: 0 }, // exhausted by other zones
    ];
    const r = pickDenominations(pool, 4, seededRng(3));
    expect(r.values).toEqual([1000n, 1000n, 1000n, 1000n]);
    expect(r.forcedOffRatio).toBe(4);
    const ok = pickDenominations([{ amountPaise: 1000n, total: 5, drawn: 0, zoneCount: 0 }], 2, seededRng(3));
    expect(ok.forcedOffRatio).toBe(0);
  });
});

describe('pickDenominations — refusals (loud, never partial)', () => {
  const rng = seededRng(1);
  it('throws PoolExhaustedError (nothing drawn) when fewer undrawn values than requested', () => {
    const pool: DenominationState[] = [{ amountPaise: 1000n, total: 3, drawn: 2, zoneCount: 0 }];
    expect(() => pickDenominations(pool, 2, rng)).toThrow(PoolExhaustedError);
    expect(() => pickDenominations([], 1, rng)).toThrow(PoolExhaustedError);
    expect(pool[0].drawn).toBe(2); // input not mutated
  });
  it('rejects bad k and inconsistent pool rows', () => {
    const ok: DenominationState = { amountPaise: 1000n, total: 3, drawn: 0, zoneCount: 0 };
    expect(() => pickDenominations([ok], 0, rng)).toThrow(InvalidPoolStateError);
    expect(() => pickDenominations([ok], 1.5, rng)).toThrow(InvalidPoolStateError);
    expect(() => pickDenominations([{ ...ok, drawn: 4 }], 1, rng)).toThrow(InvalidPoolStateError);
    expect(() => pickDenominations([ok, { ...ok }], 1, rng)).toThrow(InvalidPoolStateError);
    expect(() => pickDenominations([{ ...ok, amountPaise: 0n }], 1, rng)).toThrow(InvalidPoolStateError);
    expect(() => pickDenominations([{ ...ok, zoneCount: -1 }], 1, rng)).toThrow(InvalidPoolStateError);
  });
});

describe('normaliseZone / shuffle', () => {
  it('normalises zones; empty ⇒ UNZONED', () => {
    expect(normaliseZone('  north   east ')).toBe('NORTH EAST');
    expect(normaliseZone('')).toBe('UNZONED');
    expect(normaliseZone('   ')).toBe('UNZONED');
    expect(normaliseZone(null)).toBe('UNZONED');
  });
  it('shuffle keeps the multiset', () => {
    const xs = [1, 2, 2, 3, 4, 5];
    expect([...shuffle(xs, seededRng(8))].sort()).toEqual([...xs].sort());
  });
});
