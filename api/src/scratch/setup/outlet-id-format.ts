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

/** Human description of the format, for hints and 422 messages. */
export function describeOutletIdFormat(fmt: OutletIdFormat): string {
  const parts: string[] = [];
  if (fmt.minLen != null && fmt.maxLen != null) parts.push(`${fmt.minLen}–${fmt.maxLen} characters`);
  else if (fmt.minLen != null) parts.push(`at least ${fmt.minLen} characters`);
  else if (fmt.maxLen != null) parts.push(`at most ${fmt.maxLen} characters`);
  if (fmt.pattern) parts.push(`matching ${fmt.pattern}`);
  return parts.length ? parts.join(', ') : 'any outlet ID up to 40 characters';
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
