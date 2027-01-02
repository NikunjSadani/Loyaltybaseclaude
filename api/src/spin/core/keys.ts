/**
 * Spin-the-Wheel — identity keys and shared code lists (SPIN-WHEEL-MODULE-PLAN.md §4.2, §14.5). Pure, no I/O.
 *
 * `outletKey` decides whether two rows are the same outlet: `ID:<UPPER(TRIM(id))>`, or `M:<10 digits>` with no ID.
 * The mobile and ID rules are the repo's own (off-portal register), so the wheel can never read a file differently.
 */
import { outletKeyOf, parsePhoneCell } from '../../off-portal-payments/off-portal-payments.parse';

/** Bare 10-digit Indian mobile (+91 / 91 / 0 prefix tolerated; an Excel number cell is fine), or a plain refusal. */
export function normaliseSpinMobile(raw: unknown): { mobile: string } | { error: string } {
  const r = parsePhoneCell(raw);
  if ('error' in r) return { error: 'Mobile must be a 10-digit mobile number' };
  if (!r.phone) return { error: 'Mobile is required' };
  return { mobile: r.phone };
}

export interface SpinOutletIdentity {
  /** SpinEntry.outletKey. */
  outletKey: string;
  /** SpinEntry.outletCode — as typed (trimmed). Null exactly when the key is `M:`. */
  outletCode: string | null;
  mobile: string;
}

/** Key + stored columns of one listed outlet. A null / blank ID gives an `M:` key; the mobile is always required. */
export function spinOutletIdentity(input: { outletId?: string | number | null; mobile: unknown }):SpinOutletIdentity | { error: string } {
  const m = normaliseSpinMobile(input.mobile);
  if ('error' in m) return m;
  const outletCode = input.outletId == null ? '' : String(input.outletId).trim();
  if (!outletCode) return { outletKey: mobileOutletKey(m.mobile), outletCode: null, mobile: m.mobile };
  return { outletKey: idOutletKey(outletCode), outletCode, mobile: m.mobile };
}

/** `ID:` key of an outlet ID. Throws on a blank ID — a blank one must use the mobile key. */
export function idOutletKey(outletId: string): string {
  const key = outletKeyOf(outletId);
  if (!key) throw new Error('idOutletKey needs a non-blank outlet ID');
  return `ID:${key}`;
}

/** `M:` key of an already normalised mobile. */
export function mobileOutletKey(mobile: string): string {
  if (!/^[6-9]\d{9}$/.test(mobile)) throw new Error('mobileOutletKey needs a normalised 10-digit mobile');
  return `M:${mobile}`;
}

/** Match key of a tier or zone name: case, outer spaces and repeated spaces do not matter. */
export function textKeyOf(name: string): string {
  return name.normalize('NFKC').replace(/\s+/g, ' ').trim().toUpperCase();
}

/** Stored form of a campaign code (public link part), or a plain refusal. Matches CHECK spin_campaigns_code_format. */
export function normaliseCampaignCode(raw: string): { code: string } | { error: string } {
  const code = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(code)) {
    return { error: 'Campaign code must be 2 to 40 letters, digits or hyphens, starting with a letter or digit' };
  }
  return { code };
}

/** SpinRateLimit.scope values. */
export const SPIN_RATE_SCOPES = [
  'LOOKUP_IP',
  'LOOKUP_CAMPAIGN',
  'OTP_SEND_MOBILE',
  'OTP_SEND_IP',
  'OTP_SEND_CAMPAIGN',
  'OTP_GUESS_MOBILE',
  'OTP_GUESS_IP',
] as const;
export type SpinRateScope = (typeof SPIN_RATE_SCOPES)[number];

/** SpinChange.action values. The first three need a reason (CHECK spin_changes_reason_required). */
export const SPIN_CHANGE_ACTIONS = [
  'CLAIM_EDIT',
  'CLAIM_CANCEL',
  'CLAIM_SEND_BACK',
  'CLAIM_CHECK',
  /** Not an edit: a claim was not saved, and its PAN card photo waits for clean-up. */
  'CLAIM_FILE_KEPT',
  /** An outlet ticked again (new terms or a new mobile): `before` keeps the acceptance its earlier spins were made under. */
  'TERMS_REPLACED',
  'PAN_PHOTO_VIEW',
  'CAMPAIGN_CREATE',
  'CAMPAIGN_EDIT',
  'CAMPAIGN_DATES',
  'CAMPAIGN_LIVE',
  'CAMPAIGN_PAUSE',
  'CAMPAIGN_RESUME',
  'CAMPAIGN_CLOSE',
  'CAMPAIGN_TAX',
  'TIER_CREATE',
  'TIER_EDIT',
  'RULE_CREATE',
  'RULE_EDIT',
  'PRIZE_CREATE',
  'PRIZE_EDIT',
  'PRIZE_RETIRE',
  'LIST_UPLOAD',
  'UPLOAD_DISCARD',
  'ENTRY_EDIT',
  'ENTRY_SPINS',
  'ENTRY_MOBILE',
  'ENTRY_LINK',
  'DISPATCH_CREATE',
  'DISPATCH_OUTCOME',
  'DISPATCH_PARCEL',
  /** Courier or tracking number corrected, or a wrong outcome taken back. */
  'DISPATCH_EDIT',
  'MESSAGE_RESEND',
] as const;
export type SpinChangeAction = (typeof SPIN_CHANGE_ACTIONS)[number];

export const SPIN_CHANGE_ENTITIES = ['CAMPAIGN', 'TIER', 'RULE', 'PRIZE', 'ENTRY', 'WIN', 'DISPATCH', 'UPLOAD'] as const;
export type SpinChangeEntity = (typeof SPIN_CHANGE_ENTITIES)[number];
