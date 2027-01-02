/**
 * Spin-the-Wheel — finding outlets by part of their CURRENT mobile, for the outlet list and the results. One query whatever the
 * number of rows. SQL finds every linked entry where any number could match, however it was typed; core decides.
 */
import { UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { currentMobileOf, type SpinOutletPhones } from '../core';

/** More IDs than this do not fit in one query. */
const MAX_IDS = 30_000;

/** The digits of a search text that looks like (part of) a mobile, else null. */
export function mobileDigits(text: string | undefined): string | null {
  const digits = (text ?? '').replace(/[\s+()-]/g, '');
  return /^\d{3,}$/.test(digits) ? digits.slice(-10) : null;
}

interface PhoneRow {
  id: string;
  mobile: string;
  outletId: string;
  oClient: string | null;
  oPhone: string | null;
  oDeleted: Date | null;
  pClient: string | null;
  pPhone: string | null;
  pDeleted: Date | null;
  uClient: string | null;
  uPhone: string | null;
  uStatus: NonNullable<NonNullable<SpinOutletPhones['partner']>['user']>['status'] | null;
  uDeleted: Date | null;
}

/** Prisma filters (join them with OR) for the entries whose current mobile contains `digits`. */
export async function currentMobileFilter(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  q: { clientId: string; campaignId: string; digits: string },
): Promise<Prisma.SpinEntryWhereInput[]> {
  const like = `%${q.digits}%`;
  const rows = await db.$queryRaw<PhoneRow[]>`
    SELECT e.id, e.mobile, e."outletId", o."clientId" AS "oClient", o.phone AS "oPhone", o."deletedAt" AS "oDeleted",
           p."clientId" AS "pClient", p.phone AS "pPhone", p."deletedAt" AS "pDeleted",
           u."clientId" AS "uClient", u.phone AS "uPhone", u.status::text AS "uStatus", u."deletedAt" AS "uDeleted"
      FROM spin_entries e
      LEFT JOIN outlets o ON o.id = e."outletId"
      LEFT JOIN channel_partners p ON p.id = o."partnerId"
      LEFT JOIN users u ON u.id = p."userId"
     WHERE e."clientId" = ${q.clientId} AND e."campaignId" = ${q.campaignId} AND e."outletId" IS NOT NULL
       AND (e.mobile LIKE ${like}
         OR right(regexp_replace(o.phone, '[^0-9]', '', 'g'), 10) LIKE ${like}
         OR right(regexp_replace(p.phone, '[^0-9]', '', 'g'), 10) LIKE ${like}
         OR right(regexp_replace(u.phone, '[^0-9]', '', 'g'), 10) LIKE ${like})`;
  const ids = rows.filter((r) => currentMobileOf({ clientId: q.clientId, mobile: r.mobile, outletId: r.outletId, outlet: outletOf(r) })?.includes(q.digits)).map((r) => r.id);
  if (ids.length > MAX_IDS) throw new UnprocessableEntityException('Too many outlets match these digits. Type more of the mobile number.');
  // Not linked: the uploaded mobile is the current one.
  return [{ outletId: null, mobile: { contains: q.digits } }, { id: { in: ids } }];
}

const outletOf = (r: PhoneRow): SpinOutletPhones | null =>
  r.oClient == null
    ? null
    : {
        clientId: r.oClient,
        phone: r.oPhone,
        deletedAt: r.oDeleted,
        partner:
          r.pClient == null
            ? null
            : {
                clientId: r.pClient,
                phone: r.pPhone,
                deletedAt: r.pDeleted,
                user: r.uClient == null || r.uPhone == null || r.uStatus == null ? null : { clientId: r.uClient, phone: r.uPhone, status: r.uStatus, deletedAt: r.uDeleted },
              },
      };
