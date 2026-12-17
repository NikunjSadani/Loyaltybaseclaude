/**
 * Pure rules of the outlet redemption (SCRATCH-CARD-MODULE-DESIGN.md §4.2–4.3, D4, D12, D13, M4) — TENANT-SCOPED.
 * No I/O here: the service loads rows, these functions decide, so every refusal has ONE wording and is unit-tested.
 */
import { createHash } from 'node:crypto';
import { parsePhoneCell } from '../../off-portal-payments/off-portal-payments.parse';
import { formatMeasure, measureAmountText, parseMeasure, type ScratchMeasure } from '../measure';

/** OTP rules (§4.2): 10-minute code, 3 guesses, verified OTP usable for 15 minutes, per-phone cap + cooldown. */
export const SCRATCH_OTP_TTL_MS = 10 * 60_000;
export const SCRATCH_OTP_MAX_ATTEMPTS = 3;
export const SCRATCH_OTP_VERIFIED_WINDOW_MS = 15 * 60_000;
export const SCRATCH_OTP_SEND_WINDOW_MS = 60 * 60_000;
export const SCRATCH_OTP_MAX_SENDS_PER_WINDOW = 5;
export const SCRATCH_OTP_COOLDOWN_MS = 30_000;
/** A QUEUED outbox row older than this is "never sent" (§6 rule 4). */
export const SCRATCH_NEVER_SENT_AFTER_MS = 2 * 60_000;

/** OtpCode.referenceId for a scratch outlet OTP — binds the code to (campaign, outlet). */
export const otpReferenceOf = (campaignId: string, outletCodeKey: string): string => `${campaignId}:${outletCodeKey}`;

/** Bare 10-digit Indian mobile (+91 / 0 prefix tolerated), or a human refusal. */
export function normaliseOutletMobile(raw: unknown): { mobile: string } | { error: string } {
  const r = parsePhoneCell(typeof raw === 'string' ? raw : '');
  if ('error' in r) return { error: 'Enter the outlet’s 10-digit mobile number.' };
  if (!r.phone) return { error: 'Enter the outlet’s 10-digit mobile number.' };
  return { mobile: r.phone };
}

export const maskMobile = (m: string): string => `••••${m.slice(-4)}`;
export const phoneHashOf = (m: string): string => createHash('sha256').update(m).digest('hex');

/**
 * Cases as integer hundredths ("14.9" → 1490). Up to 2 decimals, 0 < cases ≤ 99,999,999.99. CASES measure only —
 * callers that know the campaign use {@link parseMeasure}(raw, measure) (scratch/measure.ts).
 */
export function parseCases(raw: unknown): { cents: number } | { error: string } {
  return parseMeasure(raw, 'CASES');
}

/** Decimal-ish (Prisma.Decimal / string / number) → integer hundredths. */
export function toCents(v: { toString(): string } | number | string): number {
  const s = typeof v === 'number' ? v.toFixed(2) : v.toString();
  const neg = s.startsWith('-');
  const [i, f = ''] = (neg ? s.slice(1) : s).split('.');
  const cents = Number(i) * 100 + Number((f + '00').slice(0, 2));
  return neg ? -cents : cents;
}

export const centsToCases = (c: number): string => {
  const whole = Math.trunc(c / 100);
  const frac = c % 100;
  return frac === 0 ? String(whole) : `${whole}.${String(frac).padStart(2, '0').replace(/0$/, '')}`;
};

export interface ClubRule {
  id: string;
  name: string;
  sortOrder: number;
  minCasesCents: number;
  capPerOutlet: number;
  bands: Array<{ minCasesCents: number; cards: number }>;
}

export interface OutletState {
  clubId: string | null;
  casesCents: number;
  cardsIssued: number;
}

export type EntitlementRefusal =
  | 'CASES_DOWN'
  | 'BELOW_LOWEST_CLUB'
  | 'OTHER_CLUB'
  | 'NO_BAND'
  | 'OUTLET_CAP_REACHED'
  | 'MOBILE_CAP_REACHED'
  | 'NOTHING_NEW';

export type Entitlement =
  | {
      ok: true;
      club: ClubRule;
      /** Cumulative cards the cases earn (highest band ≤ cases), capped at the club cap. */
      entitlement: number;
      outletIssued: number;
      mobileIssued: number;
      /** Cards this redemption issues (≥ 1). */
      net: number;
      /** Which limit bound `net` when it is below the band figure. */
      limitedBy: 'BAND' | 'OUTLET_CAP' | 'MOBILE_CAP';
    }
  | { ok: false; code: EntitlementRefusal; message: string; club: ClubRule | null };

/**
 * Entitlement (design §4.3 step 7, D13):
 *  - cases can't go down; club = highest club with minCases ≤ cases; outlet locked to another club ⇒ refused;
 *  - entitlement = highest band ≤ cases, capped at capPerOutlet; net = entitlement − outlet's cardsIssued (rejected
 *    cards still count — D12), then min with the per-mobile remainder of the same club (cap applies per mobile too);
 *  - net ≤ 0 ⇒ refused, naming which limit.
 */
export function computeEntitlement(input: {
  clubs: ClubRule[];
  outlet: OutletState | null;
  casesCents: number;
  /** Cards already issued in each club to redemptions with THIS mobile (any outlet) in this campaign. */
  mobileIssuedByClub: Map<string, number>;
  /** The campaign's measure — only the wording of the refusals follows it (absent ⇒ CASES). */
  measure?: ScratchMeasure;
}): Entitlement {
  const { outlet, casesCents } = input;
  const m: ScratchMeasure = input.measure ?? 'CASES';
  const inr = m === 'VALUE_INR';
  /** The value inside a sentence: "14.5 cases" · "₹1,00,000". */
  const amt = (c: number) => measureAmountText(c, m);
  const before = outlet?.casesCents ?? 0;
  if (casesCents < before) {
    return {
      ok: false,
      code: 'CASES_DOWN',
      club: null,
      message: inr
        ? `Total purchase value can't go down — this outlet is already at ${formatMeasure(before, m)}. Enter the total purchased so far (${formatMeasure(before, m)} or more).`
        : `Cumulative cases can't go down — this outlet is already at ${centsToCases(before)} cases. Enter the total sold so far (${centsToCases(before)} or more).`,
    };
  }
  const clubs = [...input.clubs].sort((a, b) => a.minCasesCents - b.minCasesCents);
  if (!clubs.length) return { ok: false, code: 'BELOW_LOWEST_CLUB', club: null, message: 'This campaign has no clubs set up yet.' };
  const club = [...clubs].reverse().find((c) => c.minCasesCents <= casesCents) ?? null;
  if (!club) {
    return {
      ok: false,
      code: 'BELOW_LOWEST_CLUB',
      club: null,
      message: `${amt(casesCents)} is below the lowest club (${clubs[0].name} starts at ${amt(clubs[0].minCasesCents)}).`,
    };
  }
  if (outlet?.clubId && outlet.clubId !== club.id) {
    const locked = input.clubs.find((c) => c.id === outlet.clubId);
    return {
      ok: false,
      code: 'OTHER_CLUB',
      club,
      message: `This outlet is already in ${locked?.name ?? 'another club'} for this campaign (one club per outlet). ${amt(casesCents)} falls in ${club.name}.`,
    };
  }
  const band = [...club.bands].sort((a, b) => b.minCasesCents - a.minCasesCents).find((b) => b.minCasesCents <= casesCents);
  if (!band) {
    return { ok: false, code: 'NO_BAND', club, message: `${club.name} has no card band for ${amt(casesCents)} — ask Gifsy to fix the club setup.` };
  }
  const entitlement = Math.min(band.cards, club.capPerOutlet);
  const outletIssued = outlet?.cardsIssued ?? 0;
  const mobileIssued = input.mobileIssuedByClub.get(club.id) ?? 0;
  const byOutlet = entitlement - outletIssued;
  const byMobile = club.capPerOutlet - mobileIssued;
  if (outletIssued >= club.capPerOutlet) {
    return { ok: false, code: 'OUTLET_CAP_REACHED', club, message: `This outlet already has ${outletIssued} ${club.name} cards — the most allowed (${club.capPerOutlet}).` };
  }
  if (byMobile <= 0) {
    return { ok: false, code: 'MOBILE_CAP_REACHED', club, message: `This mobile has already received ${mobileIssued} ${club.name} cards — the most allowed per mobile (${club.capPerOutlet}).` };
  }
  if (byOutlet <= 0) {
    return {
      ok: false,
      code: 'NOTHING_NEW',
      club,
      message: `${amt(casesCents)} earns ${entitlement} card(s) in ${club.name} and this outlet already has ${outletIssued}. No new cards until it reaches the next band.`,
    };
  }
  const net = Math.min(byOutlet, byMobile);
  const limitedBy = net === byOutlet ? (entitlement < band.cards ? 'OUTLET_CAP' : 'BAND') : 'MOBILE_CAP';
  return { ok: true, club, entitlement, outletIssued, mobileIssued, net, limitedBy };
}

/** Advisory-lock keys (§4.3 step 3), returned in the fixed (lexicographic) order every caller takes them in. */
export function redeemLockKeys(campaignId: string, outletCodeKey: string, mobile: string): string[] {
  return [`scratch:o:${campaignId}:${outletCodeKey}`, `scratch:m:${campaignId}:${mobile}`].sort();
}

export const redemptionRef = (campaignCode: string, seq: number): string => `SC-${campaignCode}-${String(seq).padStart(6, '0')}`;

// ── Audit 2026-11-30 (plan §2 "Audit decisions (owner)") ──────────────────────────────────────────────────────────

/** Staff "Resend" of a new link: at most this many per redemption per IST day (Gifsy's hand-issued link is exempt). */
export const SCRATCH_MAX_LINK_RESENDS_PER_DAY = 5;
/** Outlet OTP sends per rep per IST day (DB-counted, on top of the per-phone cap + cooldown). */
export const SCRATCH_MAX_OTPS_PER_REP_PER_DAY = 60;

export const OUTLET_NAME_MAX_CHARS = 60;
/**
 * "Outlet name is free text" (owner 2026-12-16, TENANT-SCOPED — Pladis): the per-client switch
 * `clients.features.scratchFreeOutletName`, edited by Gifsy only (Gifsy console → client page). OFF / absent / any
 * non-`true` value ⇒ the strict rule below, exactly as before. ON ⇒ no character / web-address / digit-run rule, up to
 * {@link FREE_OUTLET_NAME_MAX_CHARS} user-perceived characters (graphemes); only what technically has to go is removed ({@link cleanFreeText}).
 */
export const SCRATCH_FREE_OUTLET_NAME_FEATURE = 'scratchFreeOutletName';
export const FREE_OUTLET_NAME_MAX_CHARS = 100;
/** The switch, read from a `clients.features` blob (strict: only a real boolean `true` turns it on). */
export function scratchFreeOutletNameOn(features: unknown): boolean {
  return !!features && typeof features === 'object' && (features as Record<string, unknown>)[SCRATCH_FREE_OUTLET_NAME_FEATURE] === true;
}
/** The longest outlet name the client's rule allows. */
export const outletNameMaxChars = (free: boolean): number => (free ? FREE_OUTLET_NAME_MAX_CHARS : OUTLET_NAME_MAX_CHARS);

/** Control characters, line / paragraph separators and every whitespace kind → one plain space. */
const FREE_TEXT_TO_SPACE = /[\p{Cc}\p{Zl}\p{Zp}\s]+/gu;
/**
 * Blank-looking "fillers" that are not Unicode whitespace (owner 2026-12-16 — they count as spaces): Braille blank
 * U+2800, Hangul fillers U+3164 / U+115F / U+1160 / U+FFA0, Khmer inherent vowels U+17B4 / U+17B5, Mongolian vowel
 * separator U+180E.
 */
const FREE_TEXT_BLANK_FILLERS = /[\u2800\u3164\u115F\u1160\uFFA0\u17B4\u17B5\u180E]/gu;
/**
 * Invisible formatting characters (Unicode Cf) that are removed: zero-width space, word joiner, BOM, soft hyphen, bidi
 * marks / overrides / isolates (U+200E/200F, U+202A–202E, U+2066–2069) and every other Cf — EXCEPT the ones that shape
 * real text (audit m1): ZWNJ / ZWJ (U+200C / U+200D — emoji sequences, Indic half-forms) and emoji tag characters
 * (U+E0020–E007F). Variation selectors (FE00–FE0F) are marks, not Cf, so they stay too.
 */
const FREE_TEXT_INVISIBLE = /(?![\u200C\u200D\u{E0020}-\u{E007F}])\p{Cf}/gu;
/** Nothing visible left: only spaces, joiners, variation selectors or tag characters. */
const FREE_TEXT_LOOKS_EMPTY = /^[\s\u200C\u200D\uFE00-\uFE0F\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}]*$/u;

/**
 * Free text made safe to store, show and send (not a content rule): line breaks, tabs, other control characters and
 * blank-looking fillers become a space; invisible formatting characters are removed (ZWJ / ZWNJ / emoji tags kept);
 * runs of spaces collapse to one; trimmed; a value with nothing visible left is empty. WhatsApp template variables
 * refuse newlines, tabs and 4+ spaces in a row — none survive this.
 */
export function cleanFreeText(raw: unknown): string {
  const v = (typeof raw === 'string' ? raw : '')
    .replace(FREE_TEXT_BLANK_FILLERS, ' ')
    .replace(FREE_TEXT_INVISIBLE, '')
    .replace(FREE_TEXT_TO_SPACE, ' ')
    .trim();
  return FREE_TEXT_LOOKS_EMPTY.test(v) ? '' : v;
}

/** User-perceived characters (grapheme clusters): an emoji sequence or a Hindi syllable counts once. */
const graphemes = (s: string): string[] => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)].map((g) => g.segment);
export const graphemeCount = (s: string): number => graphemes(s).length;

/** SMS variable limit for the outlet name (DLT `{#var#}` practice: ≤ 30 characters each). Owner 2026-12-16. */
export const SMS_OUTLET_NAME_MAX = 30;
const SMS_OUTLET_NAME_KEEP = 27;

/**
 * SMS ONLY (owner 2026-12-16, every scratch client — platform-wide approved): an outlet name over 30 user-perceived
 * characters (grapheme clusters — an emoji or a Hindi syllable is never split) is cut to its first 27 + "..." (three
 * ASCII dots, GSM-7 safe). WhatsApp, screens and Excel keep the full name.
 */
export function smsOutletName(name: string): string {
  const g = graphemes(name);
  return g.length <= SMS_OUTLET_NAME_MAX ? name : `${g.slice(0, SMS_OUTLET_NAME_KEEP).join('')}...`;
}

/** Letters (any script, incl. combining marks), digits, spaces and . , & ' - / — nothing else. */
const OUTLET_NAME_CHARS = /^[\p{L}\p{M}\p{N} .,&'\-/]+$/u;
/** Web-address shapes: http(s) / www, or a word followed by a common top-level domain. */
const OUTLET_NAME_URL = /\b(?:https?|www)\b|[\p{L}\p{N}-]+\.(?:com|in|net|org|io|co|me|ly|xyz|link|app|info|site|online|top|biz|club|shop|store|live|tk|gl|to|ai)\b/iu;
/** 6+ digits in a row, also when split by spaces, dots, dashes or slashes (a phone / account number). */
const OUTLET_NAME_DIGIT_RUN = /\d(?:[ .\-/]?\d){5,}/;

/**
 * The ONE outlet-name check, used by every path that writes an outlet name (rep redeem new outlet + typed name, Gifsy
 * edit, outlet Excel upload). Empty after cleaning ⇒ no name.
 *  - `free: false` (every client by default): the strict rule (security audit: the name is shown on the outlet's own
 *    page and in staff screens, so it must not carry a link or a phone / account number — a phishing vector). Trimmed,
 *    inner spaces collapsed; letters / digits / spaces and . , & ' - / only; ≤ 60; no web address; no 6+ digit run.
 *  - `free: true` (the client's "Outlet name is free text" switch is ON): any characters; {@link cleanFreeText}; ≤ 100
 *    user-perceived characters (grapheme clusters).
 */
export function checkOutletName(raw: unknown, opts: { free: boolean }): { name: string | null } | { error: string } {
  if (opts.free) {
    const free = cleanFreeText(raw);
    if (!free) return { name: null };
    if (graphemeCount(free) > FREE_OUTLET_NAME_MAX_CHARS) {
      return { error: `The outlet name is longer than ${FREE_OUTLET_NAME_MAX_CHARS} characters — shorten it.` };
    }
    return { name: free };
  }
  const name = (typeof raw === 'string' ? raw : '').trim().replace(/\s+/g, ' ');
  if (!name) return { name: null };
  if (name.length > OUTLET_NAME_MAX_CHARS) return { error: `The outlet name is longer than ${OUTLET_NAME_MAX_CHARS} characters — shorten it.` };
  if (!OUTLET_NAME_CHARS.test(name)) {
    return { error: "The outlet name can use only letters, numbers, spaces and . , & ' - / — remove any other symbols." };
  }
  if (OUTLET_NAME_URL.test(name)) return { error: 'The outlet name cannot contain a link or web address — type only the shop’s name.' };
  if (OUTLET_NAME_DIGIT_RUN.test(name)) {
    return { error: 'The outlet name cannot contain 6 or more digits in a row (like a phone or account number) — type only the shop’s name.' };
  }
  return { name };
}

/** Last 10 digits of an Indian mobile written in any common way (+91 / 91 / 0 prefix, spaces, dashes), else null. */
export function phoneKeyOf(raw: string | null | undefined): string | null {
  let d = (raw ?? '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^\d{10}$/.test(d) ? d : null;
}

/** Stored forms of a bare 10-digit mobile that a User.phone may hold — an indexed `phone IN (…)` lookup. */
export const staffPhoneVariants = (m: string): string[] => [m, `+91${m}`, `91${m}`, `0${m}`, `+91 ${m}`];

/**
 * "Staff" for the self-dealing rules = every operator / sales login. NOT outlet-side logins (SSS, WHOLESALER,
 * SUB_STOCKIST) or third-party VENDOR — an outlet owner who also has a loyalty login is not staff.
 */
export const SCRATCH_STAFF_ROLES = [
  'GIFSY_ADMIN',
  'GIFSY_STAFF',
  'CLIENT_ADMIN',
  'MIS_USER',
  'SALES_HO',
  'SALES_STATE_HEAD',
  'SALES_ASM',
  'SALES_SO',
  'SALES_ISR',
  // The zonal admin (ZTMSE, 2026-12-10) is staff too: its own mobile can never take an outlet's cards.
  'ZONAL_ADMIN',
] as const;

/**
 * The zonal admin (ZTMSE) gives and takes back cards in its zone but NEVER redeems (owner 2026-12-10) — every redeem
 * step (campaigns, OTP, quote, submit, my redemptions, resend) refuses it with this, in the client's own name for it.
 */
export function zonalRedeemRefusal(label: string | null | undefined): string {
  const l = (label ?? '').trim() || 'Zonal admin';
  return `A ${l} gives and takes back cards in their zone but cannot redeem — give the cards to a rep.`;
}

export const STAFF_MOBILE_MESSAGE =
  'This mobile number belongs to a staff member of this brand, so cards cannot be redeemed to it. Use the outlet owner’s own mobile number.';

/**
 * A reused request key must describe the SAME redemption (two tabs / a retry) — otherwise it is a different request
 * and is refused loudly (409), never silently answered with the earlier result. Returns the differing fields or null.
 */
export function idempotencyMismatch(
  prior: { outletCodeKey: string; outletMobile: string; casesAfterCents: number; otpCodeId: string },
  now: { outletCodeKey: string; mobile: string; casesCents: number; otpRef: string },
): string[] | null {
  const diff: string[] = [];
  if (prior.outletCodeKey !== now.outletCodeKey) diff.push('outlet');
  if (prior.outletMobile !== now.mobile) diff.push('mobile');
  if (prior.casesAfterCents !== now.casesCents) diff.push('cases');
  if (prior.otpCodeId !== now.otpRef) diff.push('OTP');
  return diff.length ? diff : null;
}
