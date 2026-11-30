/**
 * Scratch cards — the PURE value draw (SCRATCH-CARD-MODULE-DESIGN.md §3, decisions D1′ + D2′). TENANT-SCOPED, no DB.
 *
 * Per club `c` (one call = one redemption's k cards for one zone):
 *  - Pool (M7): T[a] = cards created at amount a (ScratchDenomination.totalCount); R[a] = T[a] − drawn[a].
 *  - Target share p[a] = T[a] / ΣT — derived from the card counts (a top-up changes T ⇒ the target from then on).
 *  - Zone tally d[a] (ScratchZoneDraw.count for this club + zone); before each pick n = Σd + 1.
 *  - Pick: RANDOM SLOTS PER BLOCK — see `pickDenominations` (owner audit decision 2026-11-30).
 *
 * Guarantees (asserted by the property spec): Σ drawn never exceeds the pool; nothing is drawn from an empty
 * amount; drawing the whole pool yields exactly T per amount; while no amount is exhausted each zone stays within
 * about one block of the target mix (spec bound); the top value's position inside its block is ~uniform.
 *
 * Randomness comes ONLY from the injected `rng` (production: `cryptoRng` = node:crypto randomInt; tests: seeded).
 * A pick is "forced off-ratio" when an EXHAUSTED amount still had a positive deficit at that moment — reported, so
 * the setup / report screens can show "off-ratio draws forced by the pool: N" (design §3.4). Never silent.
 */
import { randomInt } from 'node:crypto';

/** Uniform integer in [0, maxExclusive). */
export interface DrawRng {
  randomInt(maxExclusive: number): number;
}

export const cryptoRng: DrawRng = { randomInt: (max: number) => randomInt(max) };

/** Deterministic RNG for tests (mulberry32). NEVER used in production code paths. */
export function seededRng(seed: number): DrawRng {
  let s = seed >>> 0;
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { randomInt: (max: number) => Math.floor(next() * max) };
}

export interface DenominationState {
  amountPaise: bigint;
  /** Cards created at this amount (ScratchDenomination.totalCount). */
  total: number;
  /** Values already drawn at this amount, all zones (ScratchDenomination.drawnCount). */
  drawn: number;
  /** This zone's tally at this amount (ScratchZoneDraw.count; 0 when no row yet). */
  zoneCount: number;
}

export interface PickResult {
  /** k amounts, in a random order. */
  values: bigint[];
  /** Per amount: how many of the k picks landed on it (the Δ to add to drawnCount and the zone tally). */
  delta: Map<bigint, number>;
  /** Picks the pool forced off the zone's target ratio (an exhausted amount still had a positive deficit). */
  forcedOffRatio: number;
}

export class PoolExhaustedError extends Error {
  constructor(
    readonly requested: number,
    readonly remaining: number,
  ) {
    super(
      `The club's card pool has only ${remaining} undrawn value(s) left but ${requested} are needed. ` +
        'Every claimed card must have an undrawn value — create more cards for this club (this should not happen: ' +
        'the number of values always equals the number of cards).',
    );
    this.name = 'PoolExhaustedError';
  }
}

export class InvalidPoolStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPoolStateError';
  }
}

/** Zone key for the draw (design §3.2): trim, collapse spaces, upper-case; nothing ⇒ 'UNZONED'. */
export const UNZONED = 'UNZONED';
export function normaliseZone(raw: string | null | undefined): string {
  const z = (raw ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
  return z === '' ? UNZONED : z;
}

/** Random pick among `ids` (ties). */
function pickTie<T>(ids: T[], rng: DrawRng): T {
  return ids.length === 1 ? ids[0] : ids[rng.randomInt(ids.length)];
}

/** Fisher–Yates with the injected rng. */
export function shuffle<T>(xs: T[], rng: DrawRng): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = rng.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function validate(pool: DenominationState[]): void {
  const seen = new Set<bigint>();
  for (const p of pool) {
    if (p.amountPaise <= 0n) throw new InvalidPoolStateError(`Amount ${p.amountPaise} paise is not positive.`);
    if (seen.has(p.amountPaise)) throw new InvalidPoolStateError(`Amount ${p.amountPaise} paise appears twice in the pool.`);
    seen.add(p.amountPaise);
    for (const [k, v] of [['total', p.total], ['drawn', p.drawn], ['zoneCount', p.zoneCount]] as const) {
      if (!Number.isSafeInteger(v) || v < 0) throw new InvalidPoolStateError(`Pool ${k} for ${p.amountPaise} paise is invalid (${v}).`);
    }
    if (p.drawn > p.total) throw new InvalidPoolStateError(`Pool for ${p.amountPaise} paise has drawn ${p.drawn} > total ${p.total}.`);
  }
}

/**
 * Draw `k` values for one zone of one club. Pure: the input is not mutated. All-or-nothing: if the pool can't
 * supply k values it throws PoolExhaustedError before picking anything.
 *
 * RANDOM SLOTS PER BLOCK (owner audit decision 2026-11-30; replaces the deterministic "must-serve when a whole card
 * behind" rule, which let anyone watching the issued counts predict the next top-value card).
 *
 * For amount a, the zone's draw sequence (positions n = 1, 2, 3, … — n = Σ zone tally + 1) is cut into blocks of
 * size ΣT/T[a] (non-integer sizes handled exactly: block j = positions ⌈(j−1)·ΣT/T⌉+1 … ⌈j·ΣT/T⌉). Each block owns
 * exactly one card of a, placed at a SECRET uniformly-random position inside the block. The position is not stored:
 * it is sampled lazily with crypto randomness — while a's card for the current block is still open, the position
 * is "now" with probability 1 / (positions left in the block). That is exactly the distribution of a position fixed
 * uniformly at random when the block started (and revealed only when reached), so no schema / stored secret is
 * needed and nothing about the next position is knowable from the tally beyond what any secret-slot scheme leaks
 * (the last position of a block whose card has not appeared yet).
 *
 * Per pick: block j = ⌊(n−1)·T/ΣT⌋ + 1; zone tally d: d ≥ j ⇒ served (or ahead); d = j−1 ⇒ open; d < j−1 ⇒ behind
 * (lost a collision earlier). Choice, among amounts with undrawn values left:
 *   1. "hits" (open amounts whose secret slot is now) — rarest amount (smallest T) first, ties random. Collisions
 *      are resolved in favour of the rarest so the top value's position stays uniform; a losing open amount simply
 *      re-samples over its remaining positions, a losing last-position amount becomes "behind";
 *   2. else "behind" amounts — largest deficit first (T·n − d·ΣT), ties random;
 *   3. else a filler: an open amount, random weighted by T (common amounts absorb the spare positions);
 *   4. else (everything served / pool-forced) the largest deficit among what is left, ties random.
 * The k results are returned in a random order.
 */
export function pickDenominations(pool: DenominationState[], k: number, rng: DrawRng): PickResult {
  if (!Number.isSafeInteger(k) || k < 1) throw new InvalidPoolStateError(`Number of values to draw must be a positive whole number (got ${k}).`);
  validate(pool);
  const rows = pool.map((p) => ({ a: p.amountPaise, T: BigInt(p.total), Tn: p.total, R: p.total - p.drawn, d: BigInt(p.zoneCount) }));
  const remaining = rows.reduce((s, r) => s + r.R, 0);
  if (remaining < k) throw new PoolExhaustedError(k, remaining);
  const S = rows.reduce((s, r) => s + r.T, 0n); // ΣT > 0 here (remaining ≥ k ≥ 1)

  const picks: bigint[] = [];
  const delta = new Map<bigint, number>();
  let forcedOffRatio = 0;

  for (let i = 0; i < k; i++) {
    const n = rows.reduce((s, r) => s + r.d, 0n) + 1n;
    // num = deficit·ΣT (exact) = T·n − d·ΣT
    const num = rows.map((r) => r.T * n - r.d * S);
    const avail = rows.map((_, idx) => idx).filter((idx) => rows[idx].R > 0);
    if (avail.length === 0) throw new PoolExhaustedError(k, 0); // unreachable after the pre-check

    if (rows.some((r, idx) => r.R === 0 && num[idx] > 0n)) forcedOffRatio++;

    const weightedBySquare = (ids: number[]): number => {
      const w = (idx: number) => rows[idx].Tn * rows[idx].Tn;
      const weight = ids.reduce((s, idx) => s + w(idx), 0);
      let roll = rng.randomInt(weight);
      for (const idx of ids) {
        if (roll < w(idx)) return idx;
        roll -= w(idx);
      }
      return ids[ids.length - 1];
    };
    const argmax = (ids: number[]): number => {
      let best = num[ids[0]];
      for (const id of ids) if (num[id] > best) best = num[id];
      return pickTie(ids.filter((id) => num[id] === best), rng);
    };

    const hits: number[] = [];
    const behind: number[] = [];
    const open: number[] = [];
    for (const idx of avail) {
      const r = rows[idx];
      const j = ((n - 1n) * r.T) / S + 1n; // current block (1-based)
      if (r.d >= j) continue; // this block's card already served (or ahead)
      if (r.d < j - 1n) {
        behind.push(idx);
        continue;
      }
      open.push(idx);
      const blockEnd = ceilDiv(j * S, r.T); // last position of block j
      const left = blockEnd - n + 1n; // ≥ 1
      if (left <= 1n || rng.randomInt(Number(left)) === 0) hits.push(idx);
    }

    let pick: number;
    if (hits.length) {
      const minT = hits.reduce((m, idx) => (rows[idx].T < m ? rows[idx].T : m), rows[hits[0]].T);
      pick = pickTie(hits.filter((idx) => rows[idx].T === minT), rng);
    } else if (behind.length) {
      pick = argmax(behind);
    } else {
      // Filler (a spare position no slot claimed): an amount still below its target (deficit > 0 — so nothing ever
      // runs a whole card ahead), random weighted by T²: the common amounts absorb nearly all spare positions, so the
      // rare amounts' secret slots stay ~uniform. (Σ deficits = ΣT > 0, so `below` is empty only when the pool
      // has exhausted every amount that is below target.)
      const below = avail.filter((idx) => num[idx] > 0n);
      pick = weightedBySquare(below.length ? below : avail);
    }
    rows[pick].R -= 1;
    rows[pick].d += 1n;
    picks.push(rows[pick].a);
    delta.set(rows[pick].a, (delta.get(rows[pick].a) ?? 0) + 1);
  }
  return { values: shuffle(picks, rng), delta, forcedOffRatio };
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}
