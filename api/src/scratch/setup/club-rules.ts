/**
 * Club + band rules (SCRATCH-CARD-MODULE-DESIGN.md §2.3 ScratchClub / ScratchBand, D13, D16, M7) — TENANT-SCOPED.
 * Pure functions; cases are compared as integer hundredths (Decimal(10,2)) so 14.9 vs 15 never drifts.
 *
 * Every message follows the campaign's measure (scratch/measure.ts, optional `m`, default CASES — byte-identical to the
 * historical wording): VALUE_INR says "purchase value" and shows amounts as ₹ with en-IN grouping.
 */
import { formatInr, parseRupees, VALUE_TOO_LARGE_MESSAGE, type ScratchMeasure } from '../measure';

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

/** A threshold inside a sentence: CASES "14.50 cases" · VALUE_INR "₹1,00,000". */
const amt = (h: number, m: ScratchMeasure): string => (m === 'VALUE_INR' ? formatInr(h) : `${formatCases(h)} cases`);
/** A threshold on its own: CASES "14.50" · VALUE_INR "₹1,00,000". */
const num = (h: number, m: ScratchMeasure): string => (m === 'VALUE_INR' ? formatInr(h) : formatCases(h));

/** "Club minimum cases" · "Club minimum purchase value" (and the band's). */
export function thresholdLabel(kind: 'club' | 'band', m: ScratchMeasure = 'CASES'): string {
  const what = m === 'VALUE_INR' ? 'purchase value' : 'cases';
  return `${kind === 'club' ? 'Club' : 'Band'} minimum ${what}`;
}

/**
 * The class-validator IsNumber message a CASES threshold has always been refused with (400, Bad Request) — `path` is
 * the request-body path the ValidationPipe used: "minCases" or "bands.0.minCases". Byte-identical to the old wording.
 */
export const isNumberMessage = (path: string): string => `${path} must be a number conforming to the specified constraints`;

/** VALUE_INR: an empty / whitespace-only / symbol-only ("₹", "Rs") threshold — never silently ₹0. */
export const thresholdRupeesEmptyMessage = (label: string): string =>
  `Enter the ${label.toLowerCase()} in rupees, e.g. 1,00,000.`;

/** The same optional ₹ / Rs / Rs. / INR prefix parseRupees accepts (scratch/measure.ts). */
const RUPEE_PREFIX = /^(?:₹|rs\.?|inr)\s*/i;

/**
 * A threshold as sent by the setup screen → a number (rupees / cases), in the campaign's measure, or the reason.
 *  - CASES: EXACTLY the historical behaviour (the DTO was `@IsNumber` under the global ValidationPipe's
 *    `enableImplicitConversion`): a string / boolean is read with `Number(x)` ("" → 0, "1e2" → 100, true → 1); a
 *    value that is not a finite number then ⇒ `{ error: isNumberMessage(path), badRequest: true }` — the caller
 *    throws it as the old 400. null (an explicit null on an optional field) ⇒ "<label> must be a number." as before.
 *  - VALUE_INR: a number, or a typed amount — "1,00,000", "100,000", "₹ 15,000.50", "Rs. 2500" (parseRupees, ₹0
 *    allowed for a threshold). Empty / symbol-only ⇒ {@link thresholdRupeesEmptyMessage}; too large ⇒ parseRupees'
 *    VALUE_TOO_LARGE_MESSAGE; anything else ⇒ "<label> must be an amount in rupees …".
 * The result still goes through {@link validateCases} (decimals, range).
 */
export function readThreshold(
  v: unknown,
  label: string,
  m: ScratchMeasure = 'CASES',
  path = 'minCases',
): { value: number } | { error: string; badRequest?: true } {
  if (typeof v === 'number') return { value: v };
  if (m === 'VALUE_INR') {
    if (v === null || v === undefined || (typeof v === 'string' && v.trim().replace(RUPEE_PREFIX, '').trim() === '')) {
      return { error: thresholdRupeesEmptyMessage(label) };
    }
    if (typeof v !== 'string') return { error: `${label} must be an amount in rupees (up to 2 decimals), e.g. 1,00,000.` };
    const r = parseRupees(v, { allowZero: true });
    if ('error' in r) {
      if (r.error === VALUE_TOO_LARGE_MESSAGE) return { error: r.error };
      return { error: `${label} must be an amount in rupees (up to 2 decimals), e.g. 1,00,000.` };
    }
    return { value: r.cents / 100 };
  }
  if (v === null || v === undefined) return { error: `${label} must be a number.` };
  if (typeof v === 'string' || typeof v === 'boolean') {
    const n = Number(v);
    return Number.isFinite(n) ? { value: n } : { error: isNumberMessage(path), badRequest: true };
  }
  return { error: isNumberMessage(path), badRequest: true };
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
export function validateBands(club: { minCases: CasesLike; capPerOutlet: number }, bands: BandInput[], m: ScratchMeasure = 'CASES'): string[] {
  const errors: string[] = [];
  if (bands.length === 0) return [m === 'VALUE_INR' ? 'A club needs at least one band (purchase value → cards).' : 'A club needs at least one band (cases → cards).'];
  const sorted = [...bands]
    .map((b) => ({ h: casesToHundredths(b.minCases), cards: b.cards }))
    .sort((a, b) => a.h - b.h);
  const clubMin = casesToHundredths(club.minCases);
  if (sorted[0].h !== clubMin) {
    errors.push(
      `The first band must start at the club's minimum ${m === 'VALUE_INR' ? 'purchase value' : 'cases'} (${num(clubMin, m)}), not ${num(sorted[0].h, m)}.`,
    );
  }
  for (let i = 0; i < sorted.length; i++) {
    const b = sorted[i];
    if (!Number.isInteger(b.cards) || b.cards < 1 || b.cards > club.capPerOutlet) {
      errors.push(`The band at ${amt(b.h, m)} gives ${b.cards} cards — it must be between 1 and ${club.capPerOutlet} (the club's cap).`);
    }
    if (i > 0) {
      const prev = sorted[i - 1];
      if (b.h === prev.h) errors.push(`Two bands start at ${amt(b.h, m)} — band thresholds must be strictly ascending.`);
      else if (b.cards < prev.cards) {
        errors.push(`The band at ${amt(b.h, m)} gives fewer cards (${b.cards}) than the band below it (${prev.cards}).`);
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
export function validateClubLadder(clubs: ClubLadderInput[], m: ScratchMeasure = 'CASES'): string[] {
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
    if (seenMin.has(h)) errors.push(`Two clubs start at the same minimum ${m === 'VALUE_INR' ? 'purchase value' : 'cases'} (${num(h, m)}).`);
    seenMin.add(h);
    if (c.capPerOutlet !== undefined && (!Number.isInteger(c.capPerOutlet) || c.capPerOutlet < CLUB_CAP_MIN || c.capPerOutlet > CLUB_CAP_MAX)) {
      errors.push(`Club "${name}" cap must be between ${CLUB_CAP_MIN} and ${CLUB_CAP_MAX} cards per outlet.`);
    }
  }
  const byOrder = [...clubs].sort((a, b) => a.sortOrder - b.sortOrder);
  for (let i = 1; i < byOrder.length; i++) {
    if (casesToHundredths(byOrder[i].minCases) <= casesToHundredths(byOrder[i - 1].minCases)) {
      errors.push(
        `Club order must follow ${m === 'VALUE_INR' ? 'purchase value' : 'cases'}: "${byOrder[i].name}" (order ${byOrder[i].sortOrder}) must start above "${byOrder[i - 1].name}" (order ${byOrder[i - 1].sortOrder}).`,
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
  m: ScratchMeasure = 'CASES',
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
          `Club "${sorted[i].name}": the band at ${amt(h, m)} can never be reached — at ${amt(nextMin, m)} an outlet is in club "${next.name}".`,
        );
      }
    }
  }
  return out;
}
