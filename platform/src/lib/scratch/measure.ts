/**
 * Scratch cards — what a campaign measures an outlet by (owner-approved 2026-12-17, Pladis).
 *
 *   CASES      — the outlet's cumulative cases in the campaign (the original behaviour; the default).
 *   VALUE_INR  — the outlet's total purchase value so far, in rupees.
 *
 * The maths (club, bands, cap) is the same either way; only the words and number formats change. The API keeps its
 * field names (`cumulativeCases`, `casesBefore`, `casesAfter`, `minCases`) — values are decimal strings in both modes.
 * A payload without `measure` (older server / older row) is CASES, so every CASES screen looks exactly as before.
 */

export type ScratchMeasure = 'CASES' | 'VALUE_INR';

/** The campaign's measure — anything missing or unknown is CASES. Accepts the measure itself or an object carrying it. */
export function measureOf(x: ScratchMeasure | string | { measure?: string | null } | null | undefined): ScratchMeasure {
  const m = typeof x === 'string' ? x : x?.measure;
  return m === 'VALUE_INR' ? 'VALUE_INR' : 'CASES';
}

export const isValueMeasure = (m: ScratchMeasure | string | { measure?: string | null } | null | undefined): boolean =>
  measureOf(m) === 'VALUE_INR';

/** Long label for the rep's input / a detail line: "Cumulative cases" · "Total purchase value so far (₹)". */
export function measureFieldLabel(m: ScratchMeasure): string {
  return m === 'VALUE_INR' ? 'Total purchase value so far (₹)' : 'Cumulative cases';
}

/** Short noun for sentences: "cases" · "purchase value". */
export function measureNoun(m: ScratchMeasure): string {
  return m === 'VALUE_INR' ? 'purchase value' : 'cases';
}

/** Table column header: "Cases" · "Purchase value (₹)". */
export function measureColumn(m: ScratchMeasure): string {
  return m === 'VALUE_INR' ? 'Purchase value (₹)' : 'Cases';
}

/** Threshold label on the clubs / bands screen: "Minimum cases" · "Minimum purchase value (₹)". */
export function measureMinLabel(m: ScratchMeasure): string {
  return m === 'VALUE_INR' ? 'Minimum purchase value (₹)' : 'Minimum cases';
}

/** Choice labels for the Gifsy setup control. */
export const MEASURE_CHOICE_LABEL: Record<ScratchMeasure, string> = {
  CASES: 'Cases',
  VALUE_INR: 'Purchase value (₹)',
};

/** en-IN grouping with paise only when there are paise: `1,00,000` · `1,00,000.50`. */
function inrBody(n: number): string {
  const r = Math.round(Math.abs(n) * 100) / 100;
  return Number.isInteger(r)
    ? r.toLocaleString('en-IN')
    : r.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * A measured value for people to read. CASES: the value exactly as the server sent it (today's look — never touched).
 * VALUE_INR: `₹1,00,000` / `₹1,00,000.50` (en-IN grouping, sign before the ₹). Empty / non-numeric → the raw text
 * (or `—` when empty) — never a made-up 0.
 */
export function formatMeasure(value: string | number | null | undefined, m: ScratchMeasure): string {
  if (value === null || value === undefined || value === '') return m === 'VALUE_INR' ? '—' : String(value ?? '');
  if (m !== 'VALUE_INR') return String(value);
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n)) return String(value);
  return `${n < 0 ? '-' : ''}₹${inrBody(n)}`;
}

/** "14.5 cases" · "₹15,000" — a value with its unit, for sentences. */
export function measureAmount(value: string | number | null | undefined, m: ScratchMeasure): string {
  return m === 'VALUE_INR' ? formatMeasure(value, m) : `${formatMeasure(value, m)} cases`;
}

// ── Rupees typed by a person — a MIRROR of the server's `parseRupees` (api/src/scratch/measure.ts) ──────────────────
// Same rules, same words, so a value the server would refuse is flagged on the phone at once with the server's text.
// The page still sends the rep's text (trimmed) — the server is the one that parses it.

export const VALUE_FORMAT_MESSAGE = 'Enter the total purchase value in rupees (up to 2 decimals), e.g. 15,000.';
export const VALUE_ZERO_MESSAGE = 'Total purchase value must be more than ₹0.';
export const VALUE_TOO_LARGE_MESSAGE = 'Total purchase value is too large — the most allowed is ₹9,99,99,999.99.';
/** The rep left the ₹ box empty. */
export const VALUE_EMPTY_MESSAGE = "Enter the outlet's total purchase value so far.";

/** Optional leading ₹ / Rs / Rs. / INR (any case), optional space after it. */
const RUPEE_PREFIX = /^(?:₹|rs\.?|inr)\s*/i;
/** Plain digits, or Indian grouping (1,00,000 · 12,34,567) or western grouping (100,000 · 1,234,567). */
const PLAIN = /^\d+$/;
const INDIAN = /^\d{1,2}(?:,\d{2})*,\d{3}$/;
const WESTERN = /^\d{1,3}(?:,\d{3})+$/;

/**
 * Rupees typed by a person → integer hundredths ("cents"), exactly as the server parses them. Accepts `100000`,
 * `1,00,000`, `100,000`, `₹ 1,00,000.50`, `Rs. 15000`; refuses `1500,50`, `1,0000`, `150 00`. Up to 2 decimals and 8
 * integer digits. `allowZero` for setup thresholds (a club may start at ₹0).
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

/** Integer hundredths of a decimal string the SERVER sent ("30000", "145000.5"); null when it is not one. */
export function centsOfDecimal(v: string | number | null | undefined): number | null {
  const s = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : (v ?? '').trim();
  const r = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!r) return null;
  const c = Number(r[2]) * 100 + Number(((r[3] ?? '') + '00').slice(0, 2));
  return r[1] ? -c : c;
}

/**
 * What the person typed → the text sent to the server. CASES: trimmed, nothing else (unchanged). VALUE_INR: trimmed
 * too — the rep's own text (₹ / Rs / grouping commas and all) goes to the server, which parses it ({@link parseRupees}).
 * Never strip inner commas / spaces: "1500,50" must be refused, not turned into 150050.
 */
export function normaliseMeasureInput(raw: string, _m: ScratchMeasure): string {
  return (raw ?? '').trim();
}

/**
 * The typed value as integer hundredths, for COMPARING values (stale answers, "above the known total"). CASES: the
 * trimmed number (as before); VALUE_INR: {@link parseRupees}. null = not a valid value.
 */
export function measureInputCents(raw: string, m: ScratchMeasure): number | null {
  if (m !== 'VALUE_INR') return centsOfDecimal((raw ?? '').trim());
  const r = parseRupees(raw);
  return 'cents' in r ? r.cents : null;
}

/** null = OK; else the reason — for the rep's input. CASES words are exactly as before; ₹ words are the server's. */
export function measureProblem(raw: string, m: ScratchMeasure): string | null {
  if (m !== 'VALUE_INR') {
    const s = (raw ?? '').trim();
    if (!s) return 'Enter the cumulative cases sold so far.';
    if (!/^\d{1,8}(\.\d{1,2})?$/.test(s)) return 'Enter a number with up to 2 decimals, e.g. 14.5.';
    if (Number(s) <= 0) return 'Cumulative cases must be more than 0.';
    return null;
  }
  if (!(raw ?? '').trim()) return VALUE_EMPTY_MESSAGE;
  const r = parseRupees(raw);
  return 'error' in r ? r.error : null;
}

/**
 * A club / band minimum typed on the setup screen (₹ campaign): null = OK, else the reason. Same rules as the rep's
 * value but ₹0 is allowed (a club may start at ₹0); empty is refused (never sent as 0).
 */
export function rupeeThresholdProblem(raw: string): string | null {
  if (!(raw ?? '').trim()) return 'Enter the minimum purchase value in rupees (₹0 is allowed).';
  const r = parseRupees(raw, { allowZero: true });
  return 'error' in r ? r.error : null;
}

/**
 * A stored ₹ threshold (decimal string from the server) as it goes back into an input: en-IN grouped, no ₹ sign, no
 * ".00" — "100000" / "100000.00" → "1,00,000"; "1500.5" → "1,500.50". Not a number → the text unchanged.
 */
export function rupeeInputText(v: string | number | null | undefined): string {
  const c = centsOfDecimal(v);
  if (c === null) return v === null || v === undefined ? '' : String(v);
  const abs = Math.abs(c);
  const whole = Math.trunc(abs / 100).toLocaleString('en-IN');
  const frac = abs % 100;
  return `${c < 0 ? '-' : ''}${whole}${frac ? `.${String(frac).padStart(2, '0')}` : ''}`;
}
