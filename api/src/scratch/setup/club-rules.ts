/**
 * Club + band rules (SCRATCH-CARD-MODULE-DESIGN.md §2.3 ScratchClub / ScratchBand, D13, D16, M7) — TENANT-SCOPED.
 * Pure functions; cases are compared as integer hundredths (Decimal(10,2)) so 14.9 vs 15 never drifts.
 */

export const CLUB_CAP_MIN = 1;
export const CLUB_CAP_MAX = 6; // D16 — the outlet page always shows 6 cards
const CASES_MAX_HUNDREDTHS = 99_999_999_99; // Decimal(10,2)

type CasesLike = number | string | { toString(): string };

export function casesToHundredths(v: CasesLike): number {
  const s = typeof v === 'number' ? v.toFixed(2) : String(v);
  return Math.round(Number(s) * 100);
}

export function formatCases(h: number): string {
  return Number.isInteger(h / 100) ? String(h / 100) : (h / 100).toFixed(2);
}

/** Null when acceptable, else the human reason. */
export function validateCases(v: unknown, label: string): string | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return `${label} must be a number.`;
  if (v < 0) return `${label} must be 0 or more.`;
  if (Math.abs(v * 100 - Math.round(v * 100)) > 1e-6) return `${label} may have at most 2 decimal places.`;
  if (Math.round(v * 100) > CASES_MAX_HUNDREDTHS) return `${label} is too large.`;
  return null;
}

export interface BandInput {
  minCases: CasesLike;
  cards: number;
}

/** Validates a club's whole band list (after any add / change / remove). Returns every problem. */
export function validateBands(club: { minCases: CasesLike; capPerOutlet: number }, bands: BandInput[]): string[] {
  const errors: string[] = [];
  if (bands.length === 0) return ['A club needs at least one band (cases → cards).'];
  const sorted = [...bands]
    .map((b) => ({ h: casesToHundredths(b.minCases), cards: b.cards }))
    .sort((a, b) => a.h - b.h);
  const clubMin = casesToHundredths(club.minCases);
  if (sorted[0].h !== clubMin) {
    errors.push(`The first band must start at the club's minimum cases (${formatCases(clubMin)}), not ${formatCases(sorted[0].h)}.`);
  }
  for (let i = 0; i < sorted.length; i++) {
    const b = sorted[i];
    if (!Number.isInteger(b.cards) || b.cards < 1 || b.cards > club.capPerOutlet) {
      errors.push(`The band at ${formatCases(b.h)} cases gives ${b.cards} cards — it must be between 1 and ${club.capPerOutlet} (the club's cap).`);
    }
    if (i > 0) {
      const prev = sorted[i - 1];
      if (b.h === prev.h) errors.push(`Two bands start at ${formatCases(b.h)} cases — band thresholds must be strictly ascending.`);
      else if (b.cards < prev.cards) {
        errors.push(`The band at ${formatCases(b.h)} cases gives fewer cards (${b.cards}) than the band below it (${prev.cards}).`);
      }
    }
  }
  return errors;
}

export interface ClubLadderInput {
  name: string;
  sortOrder: number;
  minCases: CasesLike;
  capPerOutlet?: number;
}

/** Validates a campaign's whole club list: names, sort order = ascending cases, unique thresholds, cap 1…6. */
export function validateClubLadder(clubs: ClubLadderInput[]): string[] {
  const errors: string[] = [];
  const seenNames = new Map<string, string>();
  const seenOrder = new Set<number>();
  const seenMin = new Set<number>();
  for (const c of clubs) {
    const name = (c.name ?? '').trim();
    if (!name) errors.push('Every club needs a name.');
    const key = name.toLowerCase();
    if (name && seenNames.has(key)) errors.push(`Two clubs are named "${name}" — club names must be different.`);
    seenNames.set(key, name);
    if (!Number.isInteger(c.sortOrder) || c.sortOrder < 1) errors.push(`Club "${name}" needs a sort order of 1 or more.`);
    if (seenOrder.has(c.sortOrder)) errors.push(`Two clubs share sort order ${c.sortOrder}.`);
    seenOrder.add(c.sortOrder);
    const h = casesToHundredths(c.minCases);
    if (seenMin.has(h)) errors.push(`Two clubs start at the same minimum cases (${formatCases(h)}).`);
    seenMin.add(h);
    if (c.capPerOutlet !== undefined && (!Number.isInteger(c.capPerOutlet) || c.capPerOutlet < CLUB_CAP_MIN || c.capPerOutlet > CLUB_CAP_MAX)) {
      errors.push(`Club "${name}" cap must be between ${CLUB_CAP_MIN} and ${CLUB_CAP_MAX} cards per outlet.`);
    }
  }
  const byOrder = [...clubs].sort((a, b) => a.sortOrder - b.sortOrder);
  for (let i = 1; i < byOrder.length; i++) {
    if (casesToHundredths(byOrder[i].minCases) <= casesToHundredths(byOrder[i - 1].minCases)) {
      errors.push(
        `Club order must follow cases: "${byOrder[i].name}" (order ${byOrder[i].sortOrder}) must start above "${byOrder[i - 1].name}" (order ${byOrder[i - 1].sortOrder}).`,
      );
      break;
    }
  }
  return errors;
}

/**
 * Bands at or above the NEXT club's threshold can never be reached (an outlet with that many cases belongs to the
 * next club). Not an error — returned as warnings so the setup screen shows them loudly.
 */
export function unreachableBandWarnings(
  clubs: Array<{ name: string; minCases: CasesLike; bands: BandInput[] }>,
): string[] {
  const sorted = [...clubs].sort((a, b) => casesToHundredths(a.minCases) - casesToHundredths(b.minCases));
  const out: string[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const next = sorted[i + 1];
    const nextMin = casesToHundredths(next.minCases);
    for (const b of sorted[i].bands) {
      const h = casesToHundredths(b.minCases);
      if (h >= nextMin) {
        out.push(
          `Club "${sorted[i].name}": the band at ${formatCases(h)} cases can never be reached — at ${formatCases(nextMin)} cases an outlet is in club "${next.name}".`,
        );
      }
    }
  }
  return out;
}
