/**
 * Per-campaign outlet-ID format (OQ-8, SCRATCH-CARD-MODULE-DESIGN.md §2.3) — TENANT-SCOPED.
 * Pattern stored WITHOUT anchors and applied as `^(?:…)$`; optional length bounds 1…40 checked BEFORE the pattern.
 * Validated at save: compiles, ≤ 100 chars, no back-references, matches every sample ID entered on the form.
 * `checkOutletId` is the single check used by both entry paths (rep redemption §4.3 step 5 and outlet upload, W2/W5).
 */

/** The old app's format. */
export const OUTLET_ID_PRESET = '\\d{5,10}';
export const OUTLET_ID_HARD_MAX = 40;
const PATTERN_MAX = 100;

export interface OutletIdFormat {
  pattern?: string | null;
  minLen?: number | null;
  maxLen?: number | null;
  /** The sample IDs entered when the format was saved (kept in campaign settings.outletIdSamples) — shown as examples. */
  samples?: string[] | null;
}

/** How many sample IDs are kept / shown. */
export const OUTLET_ID_SAMPLES_KEPT = 5;
const SAMPLES_SHOWN = 3;

/** Trim, drop blanks + duplicates, keep the first few (the samples stored with the format). */
export function cleanOutletIdSamples(samples: readonly unknown[] | null | undefined): string[] {
  const out: string[] = [];
  for (const s of samples ?? []) {
    const v = String(s ?? '').trim();
    if (v && v.length <= OUTLET_ID_HARD_MAX && !out.includes(v)) out.push(v);
    if (out.length >= OUTLET_ID_SAMPLES_KEPT) break;
  }
  return out;
}

/** The stored sample IDs from a campaign's settings JSON (defensive — anything malformed reads as none). */
export function outletIdSamplesOf(settings: unknown): string[] {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return [];
  const raw = (settings as Record<string, unknown>).outletIdSamples;
  return Array.isArray(raw) ? cleanOutletIdSamples(raw.filter((s): s is string => typeof s === 'string')) : [];
}

/** Character classes we can name in plain words: [singular, plural]. */
const CLASS_WORDS: Record<string, [string, string]> = {
  '\\d': ['digit', 'digits'],
  '[0-9]': ['digit', 'digits'],
  '[A-Z]': ['capital letter', 'capital letters'],
  '[a-z]': ['small letter', 'small letters'],
  '[A-Za-z]': ['letter', 'letters'],
  '[a-zA-Z]': ['letter', 'letters'],
  '[A-Z0-9]': ['capital letter or digit', 'capital letters or digits'],
  '[0-9A-Z]': ['capital letter or digit', 'capital letters or digits'],
  '[A-Za-z0-9]': ['letter or digit', 'letters or digits'],
  '[a-zA-Z0-9]': ['letter or digit', 'letters or digits'],
  '[0-9A-Za-z]': ['letter or digit', 'letters or digits'],
  '[0-9a-zA-Z]': ['letter or digit', 'letters or digits'],
};

/** Optional literal prefix (letters / digits / - / _), ONE nameable class, optional quantifier — nothing else. */
const SIMPLE_PATTERN = /^([A-Za-z0-9_-]*)(\\d|\[[^\]\\]+\])(?:\{(\d+)(?:(,)(\d*))?\}|(\+))?$/;

/** "5–10 digits" / '"OUT" followed by 5 digits' for a simple pattern (length bounds folded in); null otherwise. */
function describeSimplePattern(pattern: string, minLen: number | null, maxLen: number | null): string | null {
  const m = SIMPLE_PATTERN.exec(pattern);
  if (!m) return null;
  const [, prefix, cls, nStr, comma, mStr, plus] = m;
  const words = CLASS_WORDS[cls];
  if (!words) return null;
  let lo: number;
  let hi: number | null;
  if (plus) [lo, hi] = [1, null];
  else if (nStr === undefined) [lo, hi] = [1, 1];
  else if (!comma) [lo, hi] = [Number(nStr), Number(nStr)];
  else [lo, hi] = [Number(nStr), mStr ? Number(mStr) : null];
  const p = prefix.length;
  if (minLen != null) lo = Math.max(lo, minLen - p);
  if (maxLen != null) hi = hi == null ? maxLen - p : Math.min(hi, maxLen - p);
  if (lo < 1 || (hi != null && hi < lo)) return null;
  const [one, many] = words;
  const count =
    hi === lo ? `${lo} ${lo === 1 ? one : many}` : hi == null ? (lo === 1 ? `one or more ${many}` : `at least ${lo} ${many}`) : `${lo}–${hi} ${many}`;
  return prefix ? `"${prefix}" followed by ${count}` : count;
}

function lengthText(minLen: number | null, maxLen: number | null): string | null {
  if (minLen != null && maxLen != null) return minLen === maxLen ? `${minLen} characters` : `${minLen}–${maxLen} characters`;
  if (minLen != null) return `at least ${minLen} characters`;
  if (maxLen != null) return `at most ${maxLen} characters`;
  return null;
}

/** True when the pattern contains a numbered (`\1`) or named (`\k<x>`) back-reference. */
function hasBackReference(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] !== '\\') continue;
    const next = pattern[i + 1];
    if (next && next >= '1' && next <= '9') return true;
    if (next === 'k' && pattern[i + 2] === '<') return true;
    i++; // skip the escaped character (so `\\1` is a literal backslash + "1")
  }
  return false;
}

export function compileOutletIdPattern(pattern: string): RegExp {
  return new RegExp(`^(?:${pattern})$`);
}

/**
 * Human description of the format, for every hint and 422 message (THE single source — the outlet upload, the rep
 * redeem screen and the setup screen all use it). NEVER shows the raw pattern (runtime walkthrough #2 F-c):
 * a simple pattern is put in words ("5–10 digits"); anything else shows the campaign's sample IDs
 * ("e.g. 12345, 1234567890") or, when none are on file, an honest generic text.
 */
export function describeOutletIdFormat(fmt: OutletIdFormat): string {
  const minLen = fmt.minLen ?? null;
  const maxLen = fmt.maxLen ?? null;
  const len = lengthText(minLen, maxLen);
  const pattern = fmt.pattern?.trim() || null;
  if (!pattern) return len ?? 'any outlet ID up to 40 characters';
  const simple = describeSimplePattern(pattern, minLen, maxLen);
  if (simple) return simple;
  const samples = cleanOutletIdSamples(fmt.samples).slice(0, SAMPLES_SHOWN);
  if (samples.length) return `${len ? `${len}, ` : ''}e.g. ${samples.join(', ')}`;
  return len ? `${len}, in the campaign's own outlet-ID format` : "the campaign's own outlet-ID format";
}

/** Returns null when the ID is acceptable, else the human reason. */
export function checkOutletId(code: string, fmt: OutletIdFormat): string | null {
  const id = (code ?? '').trim();
  if (!id) return 'The outlet ID is empty.';
  if (id.length > OUTLET_ID_HARD_MAX) return `The outlet ID is longer than ${OUTLET_ID_HARD_MAX} characters.`;
  if (fmt.minLen != null && id.length < fmt.minLen) return `The outlet ID must be at least ${fmt.minLen} characters.`;
  if (fmt.maxLen != null && id.length > fmt.maxLen) return `The outlet ID must be at most ${fmt.maxLen} characters.`;
  if (fmt.pattern) {
    let re: RegExp;
    try {
      re = compileOutletIdPattern(fmt.pattern);
    } catch {
      return 'The campaign outlet-ID format is invalid — ask Gifsy to fix it.';
    }
    if (!re.test(id)) return `The outlet ID does not match this campaign's format (${describeOutletIdFormat(fmt)}).`;
  }
  return null;
}

/** Save-time validation. Returns every problem found (empty = valid). */
export function validateOutletIdFormat(input: OutletIdFormat & { samples?: string[] | null }): string[] {
  const errors: string[] = [];
  const { pattern, minLen, maxLen } = input;
  const samples = (input.samples ?? []).map((s) => String(s).trim()).filter(Boolean);
  for (const [label, v] of [['minimum', minLen], ['maximum', maxLen]] as const) {
    if (v != null && (!Number.isInteger(v) || v < 1 || v > OUTLET_ID_HARD_MAX)) {
      errors.push(`The ${label} outlet-ID length must be a whole number between 1 and ${OUTLET_ID_HARD_MAX}.`);
    }
  }
  if (minLen != null && maxLen != null && minLen > maxLen) {
    errors.push('The minimum outlet-ID length is larger than the maximum.');
  }
  let re: RegExp | null = null;
  if (pattern != null && pattern !== '') {
    if (pattern.length > PATTERN_MAX) errors.push(`The outlet-ID pattern is longer than ${PATTERN_MAX} characters.`);
    else if (hasBackReference(pattern)) errors.push('The outlet-ID pattern may not use back-references (\\1, \\k<name>).');
    else {
      try {
        re = compileOutletIdPattern(pattern);
      } catch (e) {
        errors.push(`The outlet-ID pattern is not a valid pattern: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (samples.length === 0) errors.push('Enter at least one sample outlet ID so the pattern can be checked.');
  }
  if (errors.length) return errors;
  const bad = samples.filter((s) => checkOutletId(s, { pattern: re ? pattern : null, minLen, maxLen }) !== null);
  if (bad.length) {
    errors.push(`These sample outlet IDs do not fit the format: ${bad.map((s) => `"${s}"`).join(', ')}.`);
  }
  return errors;
}
