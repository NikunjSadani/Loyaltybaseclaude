/**
 * Wheel setup — what is typed ↔ what the API stores. Percentages and rupees are read as TEXT, digit by digit, so nothing
 * ever goes through a floating-point multiplication (0.29 * 100 is 28.999…). Dates are typed and shown in India time.
 */
export type Parsed = { ok: true; value: number } | { ok: false; error: string };
const bad = (error: string): Parsed => ({ ok: false, error });
export const errorOf = (p: Parsed): string | false => !p.ok && p.error;
/** For a value that `errorOf` has already passed. */
export function numberOf(p: Parsed): number {
  if (!p.ok) throw new Error(p.error);
  return p.value;
}

export const FULL_CHANCE_BP = 10_000;
/** ₹1 crore for one gift, the API's own limit. */
const MAX_GIFT_PAISE = 1_000_000_000;
const MAX_COUNT = 2_147_483_647;

/** "12.5" → 1250 hundredths; null unless it is a plain number with at most two decimals. */
function hundredths(text: string): number | null {
  const m = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(text);
  return m && Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

/** 1250 → "12.5"; `pad` keeps two decimals when there are any ("12.50"). */
function fromHundredths(n: number, pad: boolean): string {
  const rest = String(n % 100).padStart(2, '0');
  const whole = String((n - (n % 100)) / 100);
  if (rest === '00') return whole;
  return `${whole}.${pad ? rest : rest.replace(/0$/, '')}`;
}

/** Commas only where a person groups digits (1,000 or 1,00,000); "1,5" is refused, not read as 15. */
function withoutCommas(text: string): string | null {
  if (!text.includes(',')) return text;
  return /^\d{1,3}(,\d{2,3})*,\d{3}(\.\d+)?$/.test(text) ? text.replace(/,/g, '') : null;
}

/** A win chance typed as a percentage → basis points (12.5 → 1250). 0 is a real value; blank is an error. */
export function parsePercent(raw: string): Parsed {
  const text = raw.trim().replace(/\s*%$/, '');
  if (!text) return bad('Type a win chance. Type 0 for "never wins".');
  const bp = hundredths(text);
  if (bp == null || bp > FULL_CHANCE_BP) return bad('The win chance must be a number from 0 to 100, with at most 2 decimals.');
  return { ok: true, value: bp };
}
export const percentInput = (bp: number): string => fromHundredths(bp, false);
export const percentText = (bp: number): string => `${percentInput(bp)}%`;

/** Rupees typed by a person → paise. */
export function parseRupees(raw: string): Parsed {
  const text = withoutCommas(raw.trim().replace(/^₹\s*/, ''));
  if (text === '') return bad('Type the value in rupees.');
  const paise = text == null ? null : hundredths(text);
  if (paise == null) return bad('The value must be a number in rupees, with at most 2 decimals.');
  if (paise < 1) return bad('The value must be more than ₹0.');
  if (paise > MAX_GIFT_PAISE) return bad('The value can be at most ₹1,00,00,000 (one crore).');
  return { ok: true, value: paise };
}
export const rupeesInput = (paise: number): string => fromHundredths(paise, true);

/** `what` starts the sentence, e.g. "Stock". */
export function parseCount(raw: string, what: string, min = 0): Parsed {
  const text = withoutCommas(raw.trim());
  if (text === '') return bad(`${what}: type a number.`);
  const n = text != null && /^\d{1,10}$/.test(text) ? Number(text) : null;
  if (n == null || n < min || n > MAX_COUNT) return bad(`${what} must be a whole number, ${min} or more.`);
  return { ok: true, value: n };
}

const IST_OFFSET_MS = 330 * 60_000;

/** An instant → the value of a date-and-time box, in India time ("2027-01-05T18:30"). */
export function istInput(iso: string | null): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '' : new Date(t + IST_OFFSET_MS).toISOString().slice(0, 16);
}

/** The value of a date-and-time box, read as India time whatever the computer's own zone → an instant. "" → null. */
export function istToIso(local: string): { ok: true; iso: string | null } | { ok: false } {
  if (!local) return { ok: true, iso: null };
  if (!/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) return { ok: false };
  const t = Date.parse(`${local}:00.000+05:30`);
  if (Number.isNaN(t)) return { ok: false };
  const iso = new Date(t).toISOString();
  // 31 February would roll over to March.
  return istInput(iso) === local ? { ok: true, iso } : { ok: false };
}

/** The API's rule for the campaign code. False = fine. */
export const codeError = (code: string): string | false =>
  !/^[a-z0-9][a-z0-9-]{1,39}$/.test(code) && 'Use 2 to 40 small letters, digits or hyphens, starting with a letter or digit.';

/** Same rule as the API: case and repeated spaces do not matter in a tier or zone name. */
export const nameKey = (name: string): string => name.normalize('NFKC').replace(/\s+/g, ' ').trim().toUpperCase();
