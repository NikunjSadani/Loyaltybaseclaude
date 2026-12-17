/**
 * The campaign MEASURE (owner-approved 2026-12-17, TENANT-SCOPED per campaign — Pladis first).
 *
 * An outlet's club, card bands and cap are driven by ONE cumulative number the rep types. By default that number is
 * the outlet's cumulative CASES; a campaign may instead measure the outlet's total PURCHASE VALUE in rupees
 * (`VALUE_INR`). The maths is the same (integer hundredths — "cents" — everywhere, DB columns `cumulativeCases`,
 * `casesBefore`, `casesAfter`, `minCases` unchanged); only the parsing of what a person types and every human-facing
 * word / header / number format follow the measure.
 *
 * Stored in the campaign `settings` JSON at key `measure` (server-owned: set only through the campaign's `measure`
 * field, kept across a settings save). Missing / unknown ⇒ `CASES`, so every existing campaign is unchanged.
 */

export type ScratchMeasure = 'CASES' | 'VALUE_INR';
export const SCRATCH_MEASURES: readonly ScratchMeasure[] = ['CASES', 'VALUE_INR'];
export const DEFAULT_SCRATCH_MEASURE: ScratchMeasure = 'CASES';

/** The measure of a campaign from its `settings` blob. Missing / unknown / not an object ⇒ CASES. */
export function measureOf(settings: unknown): ScratchMeasure {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return DEFAULT_SCRATCH_MEASURE;
  return (settings as Record<string, unknown>).measure === 'VALUE_INR' ? 'VALUE_INR' : DEFAULT_SCRATCH_MEASURE;
}

export const isValueInr = (m: ScratchMeasure | null | undefined): boolean => m === 'VALUE_INR';

/** Cases text of integer hundredths: 1450 → "14.5", 1500 → "15" (same as redeem.rules centsToCases). */
function casesText(c: number): string {
  const whole = Math.trunc(c / 100);
  const frac = Math.abs(c % 100);
  const sign = c < 0 && whole === 0 ? '-' : '';
  return frac === 0 ? `${sign}${whole}` : `${sign}${whole}.${String(frac).padStart(2, '0').replace(/0$/, '')}`;
}

/** Indian digit grouping of a non-negative integer string: "10000000" → "1,00,00,000". */
function groupIndian(digits: string): string {
  if (digits.length <= 3) return digits;
  const last3 = digits.slice(-3);
  const rest = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${rest},${last3}`;
}

/** Integer hundredths as rupees, en-IN grouping: 10000000 → "₹1,00,000"; 10000050 → "₹1,00,000.50". */
export function formatInr(cents: number): string {
  const neg = cents < 0;
  const abs = Math.abs(Math.round(cents));
  const whole = Math.trunc(abs / 100);
  const frac = abs % 100;
  return `${neg ? '-' : ''}₹${groupIndian(String(whole))}${frac ? `.${String(frac).padStart(2, '0')}` : ''}`;
}

/** The value as shown on its own: CASES "14.5" · VALUE_INR "₹1,00,000" / "₹1,00,000.50". */
export function formatMeasure(cents: number, m: ScratchMeasure): string {
  return isValueInr(m) ? formatInr(cents) : casesText(cents);
}

/** The value inside a sentence: CASES "14.5 cases" · VALUE_INR "₹1,00,000". */
export function measureAmountText(cents: number, m: ScratchMeasure): string {
  return isValueInr(m) ? formatInr(cents) : `${casesText(cents)} cases`;
}

/** What the number is: "cumulative cases" · "total purchase value". */
export function measureNoun(m: ScratchMeasure): string {
  return isValueInr(m) ? 'total purchase value' : 'cumulative cases';
}

/** Excel / table column header: "Cumulative cases" · "Purchase value (₹)". */
export function measureHeader(m: ScratchMeasure): string {
  return isValueInr(m) ? 'Purchase value (₹)' : 'Cumulative cases';
}

/** Before / after headers of a redemption row (history Excel). */
export function measureBeforeAfterHeaders(m: ScratchMeasure): [string, string] {
  return isValueInr(m) ? ['Purchase value before (₹)', 'Purchase value after (₹)'] : ['Cases before', 'Cases after'];
}

// ── Parsing what a person types ────────────────────────────────────────────────────────────────────────────────────

export const CASES_FORMAT_MESSAGE = 'Enter the cumulative cases as a number (up to 2 decimals), e.g. 14.5.';
export const CASES_ZERO_MESSAGE = 'Cumulative cases must be more than 0.';
export const VALUE_FORMAT_MESSAGE = 'Enter the total purchase value in rupees (up to 2 decimals), e.g. 15,000.';
export const VALUE_ZERO_MESSAGE = 'Total purchase value must be more than ₹0.';
export const VALUE_TOO_LARGE_MESSAGE = 'Total purchase value is too large — the most allowed is ₹9,99,99,999.99.';

/** Optional leading ₹ / Rs / Rs. / INR (any case), optional space after it. */
const RUPEE_PREFIX = /^(?:₹|rs\.?|inr)\s*/i;
/** Plain digits, or Indian grouping (1,00,000 · 12,34,567) or western grouping (100,000 · 1,234,567). */
const PLAIN = /^\d+$/;
const INDIAN = /^\d{1,2}(?:,\d{2})*,\d{3}$/;
const WESTERN = /^\d{1,3}(?:,\d{3})+$/;

/**
 * Rupees typed by a person → integer hundredths. Accepts `100000`, `1,00,000`, `100,000`, `₹ 1,00,000.50`, `Rs. 15000`.
 * Up to 2 decimals and 8 integer digits. `allowZero` for setup thresholds (a club may start at ₹0).
 */
export function parseRupees(raw: unknown, opts: { allowZero?: boolean } = {}): { cents: number } | { error: string } {
  let s = typeof raw === 'number' ? (Number.isFinite(raw) ? String(raw) : '') : typeof raw === 'string' ? raw.trim() : '';
  s = s.replace(RUPEE_PREFIX, '').trim();
  const m = /^([\d,]+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return { error: VALUE_FORMAT_MESSAGE };
  const intPart = m[1];
  if (!(PLAIN.test(intPart) || INDIAN.test(intPart) || WESTERN.test(intPart))) return { error: VALUE_FORMAT_MESSAGE };
  const digits = intPart.replace(/,/g, '').replace(/^0+(?=\d)/, '');
  if (digits.length > 8) return { error: VALUE_TOO_LARGE_MESSAGE };
  const cents = Number(digits) * 100 + Number(((m[2] ?? '') + '00').slice(0, 2));
  if (cents <= 0 && !opts.allowZero) return { error: VALUE_ZERO_MESSAGE };
  return { cents };
}

/**
 * The rep's cumulative value (redeem quote / submit) → integer hundredths, in the campaign's measure.
 *  - CASES: EXACTLY the historical rule (no commas, no symbols): 1–8 digits, up to 2 decimals, > 0.
 *  - VALUE_INR: {@link parseRupees} (thousands separators + optional ₹ / Rs prefix), > 0.
 */
export function parseMeasure(raw: unknown, m: ScratchMeasure): { cents: number } | { error: string } {
  if (isValueInr(m)) return parseRupees(raw);
  const s = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  const r = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(s);
  if (!r) return { error: CASES_FORMAT_MESSAGE };
  const cents = Number(r[1]) * 100 + Number(((r[2] ?? '') + '00').slice(0, 2));
  if (cents <= 0) return { error: CASES_ZERO_MESSAGE };
  return { cents };
}
