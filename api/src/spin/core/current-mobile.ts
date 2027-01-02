/**
 * Spin-the-Wheel: which mobile is an outlet's CURRENT one (SPIN-WHEEL-MODULE-PLAN.md §4.3). THE only place that decides it,
 * for list matching, OTP, session checks and messages.
 *
 *   linked, with a login → login User.phone; else ChannelPartner.phone; else Outlet.phone; else the uploaded mobile
 *
 * Only an EMPTY number moves on to the next one. When the number that counts cannot be used (login switched off or removed,
 * owner or outlet removed, not a valid mobile) the outlet is BLOCKED and nobody may act for it: an older number may belong to
 * someone else by now. The owner is the outlet's owner NOW (Outlet.partnerId), not the `partnerId` saved on the entry.
 */
import type { Prisma } from '@prisma/client';
import { normaliseSpinMobile } from './keys';

/** Load an outlet with at least this before asking for its mobile. */
export const SPIN_OUTLET_LINKS = {
  id: true,
  clientId: true,
  partnerId: true,
  phone: true,
  deletedAt: true,
  addressLine1: true,
  addressLine2: true,
  city: true,
  state: true,
  pincode: true,
  partner: {
    select: {
      clientId: true,
      ownerName: true,
      phone: true,
      deletedAt: true,
      user: { select: { clientId: true, phone: true, status: true, deletedAt: true } },
    },
  },
} satisfies Prisma.OutletSelect;

/** The same, from an entry. */
export const SPIN_ENTRY_LINKS = { outlet: { select: SPIN_OUTLET_LINKS } } satisfies Prisma.SpinEntryInclude;

type LinkedOutlet = Prisma.OutletGetPayload<{ select: typeof SPIN_OUTLET_LINKS }>;
type LinkedUser = NonNullable<NonNullable<LinkedOutlet['partner']>['user']>;
/** Only the fields the rule reads. */
export type SpinOutletPhones = Pick<LinkedOutlet, 'clientId' | 'phone' | 'deletedAt'> & {
  partner: (Pick<NonNullable<LinkedOutlet['partner']>, 'clientId' | 'phone' | 'deletedAt'> & { user: LinkedUser | null }) | null;
};
export interface SpinEntryPhones {
  clientId: string;
  /** The uploaded mobile. */
  mobile: string;
  outletId: string | null;
  outlet: SpinOutletPhones | null;
}

/** `reason` is a plain sentence for Gifsy and client staff. Never show it to an outlet. */
export type SpinMobileBlocked = { state: 'BLOCKED'; reason: string };
/** NONE = Loyaltybase holds no number for this outlet, so the uploaded mobile is used. */
export type SpinOutletMobile = { state: 'HELD'; mobile: string } | { state: 'NONE' } | SpinMobileBlocked;
/** HELD = from Loyaltybase; UPLOADED = not linked, or Loyaltybase holds none. */
export type SpinEntryMobile = { state: 'HELD' | 'UPLOADED'; mobile: string } | SpinMobileBlocked;

const LOGIN_OFF: readonly string[] = ['INACTIVE', 'SUSPENDED'];
const blocked = (reason: string): SpinMobileBlocked => ({ state: 'BLOCKED', reason });

/** The mobile Loyaltybase holds for a registered outlet. `outlet` null = it was removed. */
export function outletMobile(outlet: SpinOutletPhones | null, clientId: string): SpinOutletMobile {
  if (!outlet || outlet.clientId !== clientId || outlet.deletedAt) return blocked('This outlet has been removed from Loyaltybase.');
  const { partner } = outlet;
  if (partner) {
    if (partner.clientId !== clientId || partner.deletedAt) return blocked('The partner who owns this outlet has been removed from Loyaltybase.');
    const { user } = partner;
    if (user) {
      if (user.clientId !== clientId || user.deletedAt) return blocked("The partner's login for this outlet has been removed.");
      if (LOGIN_OFF.includes(user.status)) return blocked("The partner's login for this outlet is switched off.");
      return held(user.phone, "The mobile on the partner's login is not a valid mobile number. Correct it in Loyaltybase.");
    }
    if (partner.phone?.trim()) return held(partner.phone, "The partner's mobile in Loyaltybase is not a valid mobile number. Correct it there.");
  }
  if (outlet.phone?.trim()) return held(outlet.phone, "The outlet's mobile in Loyaltybase is not a valid mobile number. Correct it there.");
  return { state: 'NONE' };
}

function held(raw: string, invalid: string): SpinOutletMobile {
  const r = normaliseSpinMobile(raw);
  return 'mobile' in r ? { state: 'HELD', mobile: r.mobile } : blocked(invalid);
}

/** The current mobile of a wheel list entry. */
export function entryMobile(e: SpinEntryPhones): SpinEntryMobile {
  const own: SpinOutletMobile = e.outletId == null ? { state: 'NONE' } : outletMobile(e.outlet, e.clientId);
  if (own.state !== 'NONE') return own;
  const r = normaliseSpinMobile(e.mobile);
  return 'mobile' in r ? { state: 'UPLOADED', mobile: r.mobile } : blocked('The mobile uploaded for this outlet is not a valid mobile number.');
}

/** The number that may act for this entry, or null when it is blocked. */
export function currentMobileOf(e: SpinEntryPhones): string | null {
  const m = entryMobile(e);
  return m.state === 'BLOCKED' ? null : m.mobile;
}

/**
 * Entries of one campaign whose CURRENT mobile is `mobile` (already normalised). The SQL finds every entry where any of the
 * four numbers could match, however it was typed ("98765 43210", "+91-98765..."); `currentMobileOf` then decides.
 */
export async function entryIdsForMobile(
  db: Pick<Prisma.TransactionClient, 'spinEntry' | '$queryRaw'>,
  q: { clientId: string; campaignId: string; mobile: string },
): Promise<string[]> {
  const found = await db.$queryRaw<{ id: string }[]>`
    SELECT e.id FROM spin_entries e
      LEFT JOIN outlets o ON o.id = e."outletId"
      LEFT JOIN channel_partners p ON p.id = o."partnerId"
      LEFT JOIN users u ON u.id = p."userId"
     WHERE e."clientId" = ${q.clientId} AND e."campaignId" = ${q.campaignId}
       AND ${q.mobile} IN (
         e.mobile,
         right(regexp_replace(o.phone, '[^0-9]', '', 'g'), 10),
         right(regexp_replace(p.phone, '[^0-9]', '', 'g'), 10),
         right(regexp_replace(u.phone, '[^0-9]', '', 'g'), 10))`;
  if (found.length === 0) return [];
  const candidates = await db.spinEntry.findMany({
    where: { id: { in: found.map((r) => r.id) }, clientId: q.clientId, campaignId: q.campaignId },
    select: { id: true, clientId: true, mobile: true, outletId: true, ...SPIN_ENTRY_LINKS },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  return candidates.filter((e) => currentMobileOf(e) === q.mobile).map((e) => e.id);
}
