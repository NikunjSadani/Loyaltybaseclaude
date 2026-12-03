/**
 * Per-tenant payout-tracker email config — ProgramSetting(clientId, PAYOUT_TRACKER_SETTING_KEY).
 *
 *   { enabled: boolean, recipients: string[], cc?: string[], sendTimeIst?: 'HH:mm' (default '10:00'),
 *     days?: number[] (ISO 1=Mon..7=Sun, default [1..6]), sendOnHolidays?: boolean (default true) }
 *
 * INERT by default: no row / `enabled !== true` ⇒ the tenant is never touched (Deoleo has no row).
 * An ENABLED row with a bad value is NOT silently ignored — parse returns an error that the sender records as a
 * FAILED run + ops alert.
 *
 * Environment guard (copied from fundAlertTarget — client-facing email must not leave staging by accident):
 *   PAYOUT_TRACKER_EMAIL_LIVE=true            → the tenant's configured recipients (production only);
 *   else PAYOUT_TRACKER_EMAIL_TEST_RECIPIENT  → ONE internal test address (subject names the real recipients);
 *   else                                      → nothing is sent: ops alerted once a day, the day is NOT consumed.
 */
import { allowedRecipientDomains, splitRecipientsByDomain } from '../../common/report-recipients';

export const PAYOUT_TRACKER_SETTING_KEY = 'payoutTracker';
export const PAYOUT_TRACKER_REPORT_KEY = 'payout-tracker';
/** Run rows for manual send-now (one row per send; runDate = IST timestamp so resends never collide). */
export const PAYOUT_TRACKER_MANUAL_REPORT_KEY = 'payout-tracker-manual';
/** Once-a-day "could not even try" marker (env guard off / client inactive) — dedupes the ops alert WITHOUT claiming
 *  the scheduled day, so the report still goes once the blocker is fixed. */
export const PAYOUT_TRACKER_BLOCKED_REPORT_KEY = 'payout-tracker-blocked';

export interface PayoutTrackerConfig {
  enabled: true;
  recipients: string[];
  cc: string[];
  sendTimeIst: string;
  days: number[];
  sendOnHolidays: boolean;
}

export type ParsedConfig = { kind: 'off' } | { kind: 'on'; config: PayoutTrackerConfig } | { kind: 'invalid'; error: string };

/** Basic shape: one "@", a dot in the domain, no whitespace. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Characters an address in a recipient list never contains (list separators, display-name punctuation, control
 *  characters). Mirrored by the console editor (platform/src/lib/payout-tracker-recipients.ts). */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_EMAIL_CHARS = /[,;<>"():\x00-\x1f\x7f]/;
/** Zero-width characters that ride along in copy-pasted lists — stripped while normalising. */
const ZERO_WIDTH_RE = /[\u00AD\u180E\u200B-\u200F\u2060-\u2064\uFEFF]/g;

/** Normalise one list entry: strip zero-width characters, trim, lower-case. */
export function normaliseTrackerEmail(raw: string): string {
  return raw.replace(ZERO_WIDTH_RE, '').trim().toLowerCase();
}

/**
 * Is a NORMALISED entry a valid tracker address? The basic shape plus: none of , ; < > " ( ) : or control
 * characters; no ".." anywhere; the local part neither starts nor ends with a dot.
 */
export function isValidTrackerEmail(e: string): boolean {
  if (!EMAIL_RE.test(e) || FORBIDDEN_EMAIL_CHARS.test(e) || e.includes('..')) return false;
  const local = e.slice(0, e.indexOf('@'));
  return !local.startsWith('.') && !local.endsWith('.');
}
/** Hard ceiling on to + cc (distinct addresses) for one tenant's tracker. */
export const MAX_TOTAL_RECIPIENTS = 1000;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const DEFAULT_SEND_TIME_IST = '10:00';
export const DEFAULT_DAYS = [1, 2, 3, 4, 5, 6];

type RecipientField = 'recipients' | 'cc';

interface EmailListFindings {
  invalid: Array<{ field: RecipientField; value: string }>;
  duplicates: Array<{ field: RecipientField; value: string }>;
  notAList: RecipientField[];
}

function emails(raw: unknown, field: RecipientField, errors: string[], found?: EmailListFindings): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${field} must be a list of email addresses`);
    found?.notAList.push(field);
    return [];
  }
  const out: string[] = [];
  for (const item of raw) {
    const e = typeof item === 'string' ? normaliseTrackerEmail(item) : '';
    if (!isValidTrackerEmail(e)) {
      errors.push(`${field}: "${String(item)}" is not a valid email address`);
      found?.invalid.push({ field, value: String(item) });
    } else if (!out.includes(e)) out.push(e);
    else found?.duplicates.push({ field, value: e });
  }
  return out;
}

/** Result of checking a To + CC pair against the tracker's recipient rules (see checkTrackerRecipients). */
export interface TrackerRecipientCheck {
  /** Normalised To list (trimmed, lower-cased, deduped, order kept). */
  recipients: string[];
  /** Normalised CC list — also minus anything already in To. */
  cc: string[];
  /** Every rule broken, as the stored-config parser reports it ([] = valid). */
  errors: string[];
  /** Every entry that is not a valid email address, as given. */
  invalid: Array<{ field: RecipientField; value: string }>;
  /** Entries that collapsed into an earlier identical address in the SAME list (after trim + lower-case). */
  duplicates: Array<{ field: RecipientField; value: string }>;
  /** CC entries dropped because the address is already in To. */
  ccAlsoInTo: string[];
  /** A field that was not a list at all. */
  notAList: RecipientField[];
  /** To is empty (and To had no invalid entries to explain it). */
  emptyTo: boolean;
  /** Distinct To + CC addresses after normalising. */
  total: number;
  /** total > MAX_TOTAL_RECIPIENTS. */
  overLimit: boolean;
}

/**
 * THE recipient rules of the payout tracker — used by parsePayoutTrackerConfig (the scheduled send) AND the Gifsy
 * console recipients editor, so a list the editor accepts is exactly a list the sender accepts. Never throws.
 * Rules: each entry a valid email (trimmed, lower-cased); deduped; cc minus anything in To; ≥ 1 To;
 * To + CC ≤ MAX_TOTAL_RECIPIENTS distinct addresses.
 */
export function checkTrackerRecipients(rawRecipients: unknown, rawCc: unknown): TrackerRecipientCheck {
  const errors: string[] = [];
  const found: EmailListFindings = { invalid: [], duplicates: [], notAList: [] };
  const recipients = emails(rawRecipients, 'recipients', errors, found);
  const ccAll = emails(rawCc, 'cc', errors, found);
  const ccAlsoInTo = ccAll.filter((e) => recipients.includes(e));
  const cc = ccAll.filter((e) => !recipients.includes(e));
  const emptyTo = recipients.length === 0 && !errors.some((e) => e.startsWith('recipients'));
  if (emptyTo) errors.push('recipients is empty');
  const total = recipients.length + cc.length;
  const overLimit = total > MAX_TOTAL_RECIPIENTS;
  if (overLimit) errors.push(`recipients + cc has ${total} distinct addresses — at most ${MAX_TOTAL_RECIPIENTS} allowed`);
  return { recipients, cc, errors, ...found, ccAlsoInTo, emptyTo, total, overLimit };
}

/** Parse a stored settingValue. Never throws. */
export function parsePayoutTrackerConfig(raw: unknown): ParsedConfig {
  if (raw === undefined || raw === null) return { kind: 'off' };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'invalid', error: 'payoutTracker setting is not an object' };
  const o = raw as Record<string, unknown>;
  if (o.enabled !== true) return { kind: 'off' };

  const check = checkTrackerRecipients(o.recipients, o.cc);
  const errors: string[] = [...check.errors];
  const { recipients, cc } = check;

  let sendTimeIst = DEFAULT_SEND_TIME_IST;
  if (o.sendTimeIst !== undefined) {
    if (typeof o.sendTimeIst === 'string' && TIME_RE.test(o.sendTimeIst.trim())) sendTimeIst = o.sendTimeIst.trim();
    else errors.push(`sendTimeIst "${String(o.sendTimeIst)}" must be HH:mm (24h, IST)`);
  }

  let days = DEFAULT_DAYS;
  if (o.days !== undefined) {
    if (Array.isArray(o.days) && o.days.length > 0 && o.days.every((d) => Number.isInteger(d) && (d as number) >= 1 && (d as number) <= 7)) {
      days = [...new Set(o.days as number[])].sort((a, b) => a - b);
    } else errors.push('days must be a non-empty list of ISO weekdays 1 (Mon) … 7 (Sun)');
  }

  let sendOnHolidays = true;
  if (o.sendOnHolidays !== undefined) {
    if (typeof o.sendOnHolidays === 'boolean') sendOnHolidays = o.sendOnHolidays;
    else errors.push('sendOnHolidays must be true or false');
  }

  if (errors.length) return { kind: 'invalid', error: `Invalid payoutTracker setting: ${errors.join('; ')}` };
  return { kind: 'on', config: { enabled: true, recipients, cc, sendTimeIst, days, sendOnHolidays } };
}

export type TrackerEmailTarget =
  | { mode: 'live' }
  | { mode: 'test'; to: string }
  | { mode: 'off' }
  | { mode: 'invalid-test'; value: string };

/** Where the scheduled tracker email may go in THIS environment (see the header). */
export function payoutTrackerEmailTarget(env: NodeJS.ProcessEnv = process.env): TrackerEmailTarget {
  if ((env.PAYOUT_TRACKER_EMAIL_LIVE ?? '').trim().toLowerCase() === 'true') return { mode: 'live' };
  const t = (env.PAYOUT_TRACKER_EMAIL_TEST_RECIPIENT ?? '').trim().toLowerCase();
  if (!t) return { mode: 'off' };
  const ok = isValidTrackerEmail(t) && splitRecipientsByDomain([t], allowedRecipientDomains(env.REPORTS_RECIPIENT_DOMAINS)).allowed.length === 1;
  return ok ? { mode: 'test', to: t } : { mode: 'invalid-test', value: t };
}

/** Validate an explicit manual-send recipient list (sendNow). Throws a readable error. */
export function validateRecipientList(list: unknown): string[] {
  const errors: string[] = [];
  const out = emails(list, 'recipients', errors);
  if (errors.length) throw new Error(errors.join('; '));
  if (out.length === 0) throw new Error('recipients is empty');
  if (out.length > MAX_TOTAL_RECIPIENTS) throw new Error(`recipients has ${out.length} distinct addresses — at most ${MAX_TOTAL_RECIPIENTS} allowed`);
  return out;
}

/**
 * Per-message recipient cap. A large list (Bajaj: ~358 addresses, all visible in To/CC by owner decision 2026-11-27)
 * goes as consecutive copies of the SAME email, each addressed to at most this many recipients.
 * Override: PAYOUT_TRACKER_MAX_RECIPIENTS_PER_EMAIL (integer 1..500). An invalid override is an error, never a silent
 * fallback to the default.
 */
export const MAX_RECIPIENTS_PER_EMAIL = 50;
export const MAX_RECIPIENTS_PER_EMAIL_LIMIT = 500;

export function maxRecipientsPerEmail(env: NodeJS.ProcessEnv = process.env): { ok: true; cap: number } | { ok: false; error: string } {
  const raw = (env.PAYOUT_TRACKER_MAX_RECIPIENTS_PER_EMAIL ?? '').trim();
  if (!raw) return { ok: true, cap: MAX_RECIPIENTS_PER_EMAIL };
  const n = Number(raw);
  if (/^\d+$/.test(raw) && Number.isInteger(n) && n >= 1 && n <= MAX_RECIPIENTS_PER_EMAIL_LIMIT) return { ok: true, cap: n };
  return { ok: false, error: `PAYOUT_TRACKER_MAX_RECIPIENTS_PER_EMAIL "${raw}" must be a whole number 1..${MAX_RECIPIENTS_PER_EMAIL_LIMIT}` };
}

export interface RecipientChunk {
  to: string[];
  cc: string[];
}

/**
 * Split to + cc into messages of at most `cap` addresses (deduped case-insensitively, order kept). The FIRST message
 * carries the configured `to` list first (in To) then fills with cc (in Cc); every later message puts its chunk in To.
 * A list within the cap is ONE message with to/cc exactly as configured.
 */
export function chunkRecipients(to: string[], cc: string[], cap: number): RecipientChunk[] {
  if (!Number.isInteger(cap) || cap < 1) throw new Error(`invalid recipient cap ${cap}`);
  const seen = new Set<string>();
  const tagged: Array<{ email: string; role: 'to' | 'cc' }> = [];
  for (const [list, role] of [[to, 'to'], [cc, 'cc']] as const) {
    for (const raw of list) {
      const email = raw.trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);
      tagged.push({ email, role });
    }
  }
  const chunks: RecipientChunk[] = [];
  for (let i = 0; i < tagged.length; i += cap) {
    const slice = tagged.slice(i, i + cap);
    if (i === 0) chunks.push({ to: slice.filter((t) => t.role === 'to').map((t) => t.email), cc: slice.filter((t) => t.role === 'cc').map((t) => t.email) });
    else chunks.push({ to: slice.map((t) => t.email), cc: [] });
  }
  // A first chunk made only of cc addresses (all `to` already delivered on an earlier attempt) → put them in To.
  if (chunks[0] && chunks[0].to.length === 0) chunks[0] = { to: chunks[0].cc, cc: [] };
  return chunks;
}
