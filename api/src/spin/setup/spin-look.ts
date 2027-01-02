/** Spin-the-Wheel — cleans the free-form look values (colours, wheel labels) typed on the setup screen. Pure. */

const FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const MAX_FIELDS = 40;
const MAX_LABEL_CHARS = 80;

export type LookValues = { values: Record<string, string> } | { errors: string[] };

function clean(kind: string, raw: Record<string, unknown>, check: (v: unknown) => string | null, wanted: string): LookValues {
  const entries = Object.entries(raw);
  if (entries.length > MAX_FIELDS) return { errors: [`Too many ${kind}s: at most ${MAX_FIELDS}.`] };
  const errors: string[] = [];
  const out: Array<[string, string]> = [];
  for (const [name, v] of entries) {
    const value = check(v);
    if (!FIELD_NAME.test(name)) errors.push(`"${name.slice(0, 40)}" is not a valid ${kind} name.`);
    else if (value == null) errors.push(`The ${kind} "${name}" must be ${wanted}.`);
    else out.push([name, value]);
  }
  return errors.length ? { errors } : { values: Object.fromEntries(out) };
}

export const cleanColours = (raw: Record<string, unknown>): LookValues =>
  clean('colour', raw, (v) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim().toUpperCase() : null), 'like #1A2B3C');

export const cleanLabels = (raw: Record<string, unknown>): LookValues =>
  clean('label', raw, (v) => (typeof v === 'string' && v.trim().length <= MAX_LABEL_CHARS ? v.trim() : null), `text of at most ${MAX_LABEL_CHARS} characters`);
