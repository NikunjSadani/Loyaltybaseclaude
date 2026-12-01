/**
 * scheme-copy.helper.ts — pure helpers behind POST /v1/schemes/:id/copy ("Copy scheme").
 *
 * A copy carries the source scheme's SETUP only (owner decision): name/description, dates,
 * the enrollment form (current version's definition), the audience rules and the WhatsApp
 * confirmation setup. It never carries roster / enrollments / submissions / media /
 * broadcasts / report data / version history / audit rows.
 *
 * Everything here is pure (no DB, no Nest) so the fidelity + remap rules are unit-testable.
 * Every adjustment is reported back as a CopyNote — the admin sees each one in the UI
 * (no silent pass-through).
 */
import { randomBytes } from 'node:crypto';
import { istDateKey } from '../common/ist-date';

/**
 * One thing the admin must know about the copy:
 *   ADJUSTED   — copied, but changed to stay valid;
 *   NOT_COPIED — deliberately left out;
 *   NEEDS_FIX  — copied as-is, but must be fixed before the scheme can be activated;
 *   INFO       — copied as-is; worth knowing (e.g. a shared image).
 */
export interface CopyNote {
  kind: 'ADJUSTED' | 'NOT_COPIED' | 'NEEDS_FIX' | 'INFO';
  message: string;
}

/**
 * Re-word a validateFormSchema / campaign-type message for an admin: replace the internal
 * property names with the words the form builder uses. The "Field N (…)" prefix is kept —
 * it is how the builder's error list points at a field.
 */
export function plainFormProblem(message: string): string {
  // Only the validator's own words are rewritten. Anything inside double quotes — a field's
  // label, a field id, a stored type — is the admin's data and is left exactly as stored.
  return message
    .split(/("[^"]*")/)
    .map((part) => (part.startsWith('"') && part.endsWith('"') && part.length >= 2 ? part : rewordOutsideQuotes(part)))
    .join('');
}

function rewordOutsideQuotes(text: string): string {
  return text
    .replace(/formSchema\.captureGpsOnSubmit is true but the form has no GPS_POINT field to store the fix\./, 'Capture GPS on submit is on, but the form has no GPS Location field — add one or turn it off.')
    .replace(/formSchema\.captureGpsOnSubmit must be a boolean\./, 'The "Capture GPS on submit" setting is missing or invalid.')
    .replace(/formSchema\.requireOtp must be a boolean\./, 'The "Require phone-OTP verification" setting is missing or invalid.')
    .replace(/formSchema\.fields must be an array\./, 'The form has no list of fields.')
    .replace(/formSchema must be a JSON object\./, 'The form is not in a readable format — rebuild it.')
    .replace(/\bvisibleWhen\b/g, 'show-when rule')
    .replace(/\brequiredWhen\b/g, 'require-when rule')
    .replace(/\blookupSourceFieldId\b/g, 'lookup source')
    .replace(/\blookupMap\b/g, 'lookup mapping')
    .replace(/\boutletField\b/g, 'outlet-field prefill')
    .replace(/\bgpsMaxAccuracy\b/g, 'GPS accuracy cap')
    .replace(/\bcaptureTrigger\b/g, 'GPS capture mode')
    .replace(/\botpRequired\b/g, 'OTP verification')
    .replace(/\bgeoFenceRequired\b/g, 'geo-fence requirement')
    .replace(/\bprefillKey\b/g, 'Excel prefill column')
    .replace(/\bGPS_POINT\b/g, 'GPS Location')
    .replace(/\bPHONE_OTP\b/g, 'Phone (OTP)')
    .replace(/\bMULTI_SELECT\b/g, 'Multi-select')
    .replace(/\bDROPDOWN\b/g, 'Dropdown')
    .replace(/\bCALCULATED\b/g, 'Calculation')
    .replace(/\bCAMERA\b/g, 'Camera');
}

/** Prefix of every copy's name (owner decision: "Copy of <name>"). */
export const COPY_NAME_PREFIX = 'Copy of ';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Window length used only when the source's own dates are unusable (end not after start). */
export const FALLBACK_WINDOW_DAYS = 30;

// ─────────────────────────────────────────────────────────────────────────────
// Name de-duplication
// ─────────────────────────────────────────────────────────────────────────────

/**
 * "Copy of <name>", or "Copy of <name> (2)", "(3)", … — the first candidate that no LIVE
 * scheme in the tenant already uses (case-insensitive, trimmed). `takenNames` is every live
 * scheme name in the tenant that starts with the base (the service narrows the query).
 */
export function dedupeCopyName(sourceName: string, takenNames: Iterable<string>): string {
  const base = `${COPY_NAME_PREFIX}${sourceName.trim()}`;
  const taken = new Set([...takenNames].map((n) => n.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} (${n})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * A fresh scheme code, in the SAME convention the create page uses
 * (`<NAME_UPPER_SNAKE ≤20>_<base36 timestamp>`), plus a short random tail so two copies
 * made in the same millisecond can never collide.
 */
export function generateCopyCode(name: string, now: Date = new Date()): string {
  const codeBase = name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .slice(0, 20)
    .replace(/^_|_$/g, '');
  const tail = randomBytes(2).toString('hex').toUpperCase();
  return `${codeBase || 'SCHEME'}_${now.getTime().toString(36).toUpperCase()}${tail}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Dates
// ─────────────────────────────────────────────────────────────────────────────

/** UTC midnight of an IST calendar day key — the same instant the date inputs store. */
function dayKeyToInstant(key: string): Date {
  return new Date(`${key}T00:00:00.000Z`);
}

function dayLabel(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * The copy's dates. Kept as-is when still usable. Adjusted (with a note) when:
 *   - the source's window has ENDED (its end day is before today, IST) → the copy keeps the
 *     same length but starts today, so it is not born already expired;
 *   - the source's end is not after its start (a shape create refuses) → the copy gets a
 *     valid window (same start, or today if that start has passed, + 30 days).
 * The result always satisfies create's rule: end strictly after start.
 */
export function planCopyDates(
  sourceStart: Date,
  sourceEnd: Date,
  now: Date = new Date(),
): { startDate: Date; endDate: Date; note?: CopyNote } {
  const todayKey = istDateKey(now);
  const orderValid = sourceEnd.getTime() > sourceStart.getTime();
  const ended = istDateKey(sourceEnd) < todayKey;

  if (orderValid && !ended) {
    return { startDate: new Date(sourceStart), endDate: new Date(sourceEnd) };
  }

  const durationMs = orderValid ? sourceEnd.getTime() - sourceStart.getTime() : FALLBACK_WINDOW_DAYS * DAY_MS;
  const today = dayKeyToInstant(todayKey);
  const startDate = ended || istDateKey(sourceStart) < todayKey ? today : new Date(sourceStart);
  const endDate = new Date(startDate.getTime() + durationMs);

  const original = `${dayLabel(sourceStart)} → ${dayLabel(sourceEnd)}`;
  const copied = `${dayLabel(startDate)} → ${dayLabel(endDate)}`;
  const message = !orderValid
    ? `Dates changed: the original's end date (${original}) is not after its start date, which a new scheme cannot have. The copy runs ${copied} (${FALLBACK_WINDOW_DAYS} days). Check the dates on the Details tab.`
    : `Dates changed: the original ran ${original}, which has already ended. The copy keeps the same length and runs ${copied}. Check the dates on the Details tab.`;
  return { startDate, endDate, note: { kind: 'ADJUSTED', message } };
}

// ─────────────────────────────────────────────────────────────────────────────
// Enrollment form — deep clone with FRESH field ids (every reference remapped)
// ─────────────────────────────────────────────────────────────────────────────

/** A fresh field id, never equal to any id in `avoid` (source ids + already-issued ids). */
function freshFieldId(avoid: Set<string>): string {
  for (;;) {
    const id = `f${randomBytes(5).toString('hex')}`;
    if (!avoid.has(id)) {
      avoid.add(id);
      return id;
    }
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Deep-clone a stored form schema, giving EVERY field a fresh id and rewriting every
 * in-form reference to a field id:
 *   - `visibleWhen.fieldId`, `requiredWhen.fieldId`   (conditional logic)
 *   - `lookupSourceFieldId`                            (LOOKUP)
 *   - `{fieldId}` tokens inside a CALCULATED `formula`
 * Option values, lookupMap keys, prefill keys and outlet-field keys are VALUES, not ids,
 * and are copied verbatim. Returns the clone + the old→new id map (the WhatsApp config's
 * FORM_FIELD references are remapped with it). The source object is never mutated.
 */
export function cloneFormSchemaWithFreshIds(schema: unknown): {
  formSchema: Record<string, unknown>;
  idMap: Map<string, string>;
  /** Source ids that more than one field shared (each copy now has its own id). */
  duplicateIds: string[];
} {
  const clone = JSON.parse(JSON.stringify(schema ?? {})) as Record<string, unknown>;
  const fields = Array.isArray(clone.fields) ? (clone.fields as unknown[]) : [];

  const avoid = new Set<string>();
  for (const f of fields) if (isObj(f) && typeof f.id === 'string') avoid.add(f.id);

  // Every field gets its OWN fresh id. References resolve to the FIRST field that carried a
  // source id (the same field the validator/runtime would have resolved).
  const idMap = new Map<string, string>();
  const ownId = new Map<unknown, string>();
  const duplicateIds = new Set<string>();
  for (const f of fields) {
    if (!isObj(f) || typeof f.id !== 'string') continue;
    const fresh = freshFieldId(avoid);
    ownId.set(f, fresh);
    if (idMap.has(f.id)) duplicateIds.add(f.id);
    else idMap.set(f.id, fresh);
  }
  const remap = (id: unknown) => (typeof id === 'string' && idMap.has(id) ? idMap.get(id)! : id);

  for (const f of fields) {
    if (!isObj(f)) continue;
    if (ownId.has(f)) f.id = ownId.get(f);
    if (isObj(f.visibleWhen)) f.visibleWhen.fieldId = remap(f.visibleWhen.fieldId);
    if (isObj(f.requiredWhen)) f.requiredWhen.fieldId = remap(f.requiredWhen.fieldId);
    if (f.lookupSourceFieldId !== undefined) f.lookupSourceFieldId = remap(f.lookupSourceFieldId);
    if (typeof f.formula === 'string') {
      f.formula = f.formula.replace(/\{([^}]+)\}/g, (whole, ref: string) =>
        idMap.has(ref) ? `{${idMap.get(ref)}}` : whole,
      );
    }
  }
  return { formSchema: clone, idMap, duplicateIds: [...duplicateIds] };
}

/**
 * Rewrite a (validated) WhatsApp-confirm config's FORM_FIELD references through `idMap`.
 * A reference that is not in the map (its field was not copied) is reported in `dangling`
 * and left out — the caller decides how to keep the copy valid.
 */
export function remapWhatsappConfirm(
  raw: unknown,
  idMap: Map<string, string>,
): { config: Record<string, unknown>; dangling: string[] } {
  const config = JSON.parse(JSON.stringify(raw ?? {})) as Record<string, unknown>;
  const dangling: string[] = [];
  const fix = (holder: Record<string, unknown>) => {
    if (typeof holder.formFieldId !== 'string') return;
    const next = idMap.get(holder.formFieldId);
    if (next) holder.formFieldId = next;
    else {
      dangling.push(holder.formFieldId);
      delete holder.formFieldId;
    }
  };
  if (isObj(config.recipient)) fix(config.recipient);
  if (Array.isArray(config.variables)) for (const v of config.variables) if (isObj(v)) fix(v);
  return { config, dangling };
}
