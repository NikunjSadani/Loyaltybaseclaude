/**
 * Spin-the-Wheel, outlet side: limits, refusals and small pure helpers (SPIN-WHEEL-MODULE-PLAN.md §10, §14).
 */
import { createHash } from 'node:crypto';
import { isIP, isIPv6 } from 'node:net';
import { HttpException, HttpStatus } from '@nestjs/common';
import type { SpinCampaign } from '@prisma/client';
import { effectiveCampaignState, SPIN_CAMPAIGN_STATE_MESSAGES, type SpinCampaignState } from '../core';

const MIN = 60_000;

export const SPIN_SESSION_MS = 12 * 60 * MIN;
export const SPIN_OTP_TTL_MS = 5 * MIN;
export const SPIN_OTP_MAX_ATTEMPTS = 5;
export const SPIN_OTP_RESEND_MS = 30_000;

/**
 * Per fixed window, in SpinRateLimit. PAIR = one mobile from one network. It is tighter than the per-mobile send total, so one
 * stranger cannot use up the outlet's own allowance. Look-ups count only numbers that are NOT listed.
 *
 * ⚠️ No guess total per mobile: anyone could use it up and lock the outlet out. Guesses at one mobile are held down by the
 * sends (10 codes in 10 minutes) and 5 tries per code: at most 150 in 30 minutes, of 900,000 codes.
 */
export const SPIN_LIMITS = {
  LOOKUP_IP: { limit: 30, windowMs: 10 * MIN },
  LOOKUP_CAMPAIGN: { limit: 1_000, windowMs: 10 * MIN },
  OTP_SEND_PAIR: { limit: 4, windowMs: 10 * MIN },
  OTP_SEND_MOBILE: { limit: 10, windowMs: 10 * MIN },
  OTP_SEND_IP: { limit: 60, windowMs: 10 * MIN },
  OTP_SEND_CAMPAIGN: { limit: 2_000, windowMs: 10 * MIN },
  OTP_GUESS_PAIR: { limit: 10, windowMs: 30 * MIN },
  OTP_GUESS_IP: { limit: 60, windowMs: 30 * MIN },
} as const;

/** Replaced files and edit history are kept this long: 7 years, never less (at most 2 leap days in it). Plan O2. */
export const SPIN_PII_RETENTION_MS = (7 * 365 + 2) * 24 * 60 * MIN;

/** Last paragraph of the terms when the campaign has no PAN wording of its own (O4). */
export const DEFAULT_CONSENT_TEXT =
  'If you win, your PAN number and PAN card photo will be used to check and deliver your prize and to meet tax rules.';

/** Every refusal of the outlet side: `{ message, details: { code, … } }`. The web app switches on `details.code`. */
export class SpinRefusal extends HttpException {
  constructor(status: HttpStatus, readonly code: string, message: string, extra: Record<string, unknown> = {}) {
    super({ message, details: { code, ...extra } }, status);
  }
}

export const campaignNotFound = (): SpinRefusal => new SpinRefusal(HttpStatus.NOT_FOUND, 'CAMPAIGN_NOT_FOUND', 'This campaign was not found. Check the link.');

export const outletNotFound = (): SpinRefusal =>
  new SpinRefusal(HttpStatus.NOT_FOUND, 'OUTLET_NOT_FOUND', 'This outlet is not available for your mobile number.');

export const sessionEnded = (): SpinRefusal => new SpinRefusal(HttpStatus.UNAUTHORIZED, 'SESSION_ENDED', 'Please enter your mobile number again to continue.');

export const detailsChanged = (): SpinRefusal =>
  new SpinRefusal(HttpStatus.CONFLICT, 'DETAILS_CHANGED', 'The details have changed since you opened this page. Please reload and check them.');

/** What the outlet sees. A wheel that is switched off looks paused. */
export type PublicCampaignState = 'LIVE' | 'PAUSED' | 'NOT_STARTED' | 'STOPPED';

/** Throws unless the campaign is open. A draft is not admitted to exist. */
export function requireLive(c: SpinCampaign, wheelOn: boolean, now: Date): void {
  const state = effectiveCampaignState(c, wheelOn, now);
  if (state === 'LIVE') return;
  if (state === 'DRAFT') throw campaignNotFound();
  throw new SpinRefusal(HttpStatus.CONFLICT, `CAMPAIGN_${publicState(state)}`, SPIN_CAMPAIGN_STATE_MESSAGES[state]);
}

export const publicState = (s: Exclude<SpinCampaignState, 'DRAFT'>): PublicCampaignState => (s === 'MODULE_OFF' ? 'PAUSED' : s);

const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Only named fields leave the server, so a value added to `look` or `settings` later cannot leak by itself. */
export function campaignView(c: SpinCampaign, state: Exclude<SpinCampaignState, 'DRAFT'>) {
  const look = record(c.look);
  return {
    code: c.code,
    name: c.name,
    state: publicState(state),
    message: state === 'LIVE' ? null : SPIN_CAMPAIGN_STATE_MESSAGES[state],
    startAt: c.startAt,
    endAt: c.endAt,
    look: { logoKey: text(look.logoKey), backgroundKey: text(look.backgroundKey), colours: record(look.colours), labels: record(look.labels) },
    ...termsOf(c),
  };
}
export type SpinCampaignView = ReturnType<typeof campaignView>;

type TermsSource = Pick<SpinCampaign, 'terms' | 'consentText'>;

/** The ONE full terms text: the campaign's terms, then the PAN sentence. A spin or claim sends the hash back to say which text was ticked. */
export function termsOf(c: TermsSource): { terms: string; termsHash: string } {
  const terms = [text(c.terms), text(c.consentText) ?? DEFAULT_CONSENT_TEXT].filter(Boolean).join('\n\n');
  return { terms, termsHash: sha256(terms) };
}

type Acceptance = { termsHash: string | null; termsMobile: string | null; termsAcceptedAt: Date | null };
/** `mobile` = the outlet's CURRENT one (core/current-mobile.ts). A tick is for exactly this text and by this person only. */
export const termsAccepted = (e: Acceptance, c: TermsSource, mobile: string): boolean =>
  e.termsAcceptedAt != null && e.termsMobile === mobile && e.termsHash === termsOf(c).termsHash;

/**
 * The acceptance that holds for this write: the saved one, or the tick just sent. `isNew` = it must be saved on the entry.
 * Refuses, with the current terms so the page can show them at once, unless exactly these terms were accepted.
 */
export function acceptTerms(e: Acceptance, c: TermsSource, mobile: string, sentHash: string | undefined, now: Date): { termsHash: string; termsMobile: string; termsAcceptedAt: Date; isNew: boolean } {
  const current = termsOf(c);
  const { termsHash } = current;
  const accepted = termsAccepted(e, c, mobile);
  if (sentHash ? sentHash !== termsHash : !accepted) {
    if (sentHash || (e.termsHash && e.termsMobile === mobile)) {
      throw new SpinRefusal(HttpStatus.CONFLICT, 'TERMS_CHANGED', 'The terms and conditions have changed. Please read them again and agree to continue.', current);
    }
    throw new SpinRefusal(HttpStatus.CONFLICT, 'TERMS_NOT_ACCEPTED', 'Please read the terms and conditions and agree to continue.', current);
  }
  return { termsHash, termsMobile: mobile, ...(accepted ? { termsAcceptedAt: e.termsAcceptedAt!, isNew: false } : { termsAcceptedAt: now, isNew: true }) };
}

/** Name of a message template in SpinCampaign.templates. */
export const templateOf = (c: Pick<SpinCampaign, 'templates'>, key: 'otp' | 'claimSubmitted' | 'sentBack' | 'dispatched'): string | null => text(record(c.templates)[key]);

export const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');
export const maskMobile = (mobile: string): string => `••••••${mobile.slice(-4)}`;

/** One network: an IPv4 address, or the /64 of an IPv6 one (a phone or home gets a whole /64). Null = not an address. */
export function networkOf(ip: string | null): string | null {
  if (!ip || !isIP(ip)) return null;
  if (!isIPv6(ip)) return ip;
  const v4 = /:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (v4) return v4[1];
  const [head, tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':');
}

const GAP = String.raw`[\s._/\u2010-\u2015-]`;
const SPACED_PAN = new RegExp(`(?<![A-Z0-9])(?:[A-Z]{5}${GAP}{0,3}|(?:[A-Z]${GAP}{1,3}){5})(?:[0-9]${GAP}{0,3}){4}[A-Z](?![A-Z0-9])`, 'gi');
const replacePan = (v: string, by: string): string => v.replace(/[A-Z]{5}[0-9]{4}[A-Z]/gi, by).replace(SPACED_PAN, by);

/**
 * Text typed by Gifsy could quote a PAN: joined, in its three parts ("ABCDE-1234-F"), or letter by letter ("A B C D E 1234 F").
 * The parts must stand alone, so "photo 2024 and" stays. When in doubt it hides: "house 1234 F" looks like a PAN too.
 */
export const hidePan = (v: string): string => replacePan(v.replace(/\s+/g, ' ').trim(), '[PAN hidden]');

/** Provider and database texts can repeat a mobile, an OTP or a PAN. Nothing like that may be stored or logged. */
export const scrub = (v: unknown): string =>
  replacePan(String((v as Error)?.message ?? v), '[hidden]')
    .replace(/\d{4,}/g, '[hidden]')
    .slice(0, 300);
