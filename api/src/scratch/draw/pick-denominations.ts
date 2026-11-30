/**
 * Scratch cards — the PURE value draw (SCRATCH-CARD-MODULE-DESIGN.md §3, decisions D1′ + D2′). TENANT-SCOPED, no DB.
 *
 * Per club `c` (one call = one redemption's k cards for one zone):
 *  - Pool (M7): T[a] = cards created at amount a (ScratchDenomination.totalCount); R[a] = T[a] − drawn[a].
 *  - Target share p[a] = T[a] / ΣT — derived from the card counts (a top-up changes T ⇒ the target from then on).
 *  - Zone tally d[a] (ScratchZoneDraw.count for this club + zone); before each pick n = Σd + 1.
 *  - Deficit D[a] = p[a]·n − d[a], compared EXACTLY as the BigInt numerator T[a]·n − d[a]·ΣT (same denominator ΣT).
 *  - Pick: must-serve M = {avail : D ≥ 1} → argmax D (ties random); else E = {avail : D > 0} → random weighted by T;
 *    else (only when the pool forces it) argmax D over avail. Then R[pick]−−, d[pick]++.
 *  - The k results are returned in a random order (so slot 1 never systematically carries the must-serve value).
 *
 * Guarantees (asserted by the property spec): Σ drawn never exceeds the pool; nothing is drawn from an empty
 * amount; drawing the whole pool yields exactly T per amount; while no amount is exhausted, after every pick the
 * zone's post-draw deviation p·m − d stays > −1, and < 1 for ≤ 3 amounts (< 2 for 4–6).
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
    // num = D·ΣT (exact)
    const num = rows.map((r) => r.T * n - r.d * S);
    const avail = rows.map((_, idx) => idx).filter((idx) => rows[idx].R > 0);
    if (avail.length === 0) throw new PoolExhaustedError(k, 0); // unreachable after the pre-check

    if (rows.some((r, idx) => r.R === 0 && num[idx] > 0n)) forcedOffRatio++;

    const argmax = (ids: number[]): number => {
      let best = num[ids[0]];
      for (const id of ids) if (num[id] > best) best = num[id];
      return pickTie(ids.filter((id) => num[id] === best), rng);
    };

    let pick: number;
    const must = avail.filter((idx) => num[idx] >= S);
    if (must.length) {
      pick = argmax(must);
    } else {
      const eligible = avail.filter((idx) => num[idx] > 0n);
      if (eligible.length) {
        const weight = eligible.reduce((s, idx) => s + rows[idx].Tn, 0);
        let roll = rng.randomInt(weight);
        pick = eligible[eligible.length - 1];
        for (const idx of eligible) {
          if (roll < rows[idx].Tn) {
            pick = idx;
            break;
          }
          roll -= rows[idx].Tn;
        }
      } else {
        pick = argmax(avail);
      }
    }
    rows[pick].R -= 1;
    rows[pick].d += 1n;
    picks.push(rows[pick].a);
    delta.set(rows[pick].a, (delta.get(rows[pick].a) ?? 0) + 1);
  }
  return { values: shuffle(picks, rng), delta, forcedOffRatio };
}
