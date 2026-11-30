/**
 * Pure rules of the outlet redemption (SCRATCH-CARD-MODULE-DESIGN.md §4.2–4.3, D4, D12, D13, M4) — TENANT-SCOPED.
 * No I/O here: the service loads rows, these functions decide, so every refusal has ONE wording and is unit-tested.
 */
import { createHash } from 'node:crypto';
import { parsePhoneCell } from '../../off-portal-payments/off-portal-payments.parse';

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

/** Cases as integer hundredths ("14.9" → 1490). Up to 2 decimals, 0 < cases ≤ 99,999,999.99. */
export function parseCases(raw: unknown): { cents: number } | { error: string } {
  const s = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  const m = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return { error: 'Enter the cumulative cases as a number (up to 2 decimals), e.g. 14.5.' };
  const cents = Number(m[1]) * 100 + Number(((m[2] ?? '') + '00').slice(0, 2));
  if (cents <= 0) return { error: 'Cumulative cases must be more than 0.' };
  return { cents };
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
}): Entitlement {
  const { outlet, casesCents } = input;
  const before = outlet?.casesCents ?? 0;
  if (casesCents < before) {
    return {
      ok: false,
      code: 'CASES_DOWN',
      club: null,
      message: `Cumulative cases can't go down — this outlet is already at ${centsToCases(before)} cases. Enter the total sold so far (${centsToCases(before)} or more).`,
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
      message: `${centsToCases(casesCents)} cases is below the lowest club (${clubs[0].name} starts at ${centsToCases(clubs[0].minCasesCents)} cases).`,
    };
  }
  if (outlet?.clubId && outlet.clubId !== club.id) {
    const locked = input.clubs.find((c) => c.id === outlet.clubId);
    return {
      ok: false,
      code: 'OTHER_CLUB',
      club,
      message: `This outlet is already in ${locked?.name ?? 'another club'} for this campaign (one club per outlet). ${centsToCases(casesCents)} cases falls in ${club.name}.`,
    };
  }
  const band = [...club.bands].sort((a, b) => b.minCasesCents - a.minCasesCents).find((b) => b.minCasesCents <= casesCents);
  if (!band) {
    return { ok: false, code: 'NO_BAND', club, message: `${club.name} has no card band for ${centsToCases(casesCents)} cases — ask Gifsy to fix the club setup.` };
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
      message: `${centsToCases(casesCents)} cases earns ${entitlement} card(s) in ${club.name} and this outlet already has ${outletIssued}. No new cards until it reaches the next band.`,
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
