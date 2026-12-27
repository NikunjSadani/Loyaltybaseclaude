import type { Prisma } from '@prisma/client';
import { termsAccepted } from './play-rules';
import { stepOf } from './spin-step';

/**
 * Rows of the "choose your outlet" step, in the order of `ids`. The caller has already checked they belong to the visitor:
 * `mobile` is the visitor's and the current one of every outlet in `ids`.
 * `step` is what the outlet's own page would say, so a gift that waits at one of several shops is not forgotten.
 * ⚠️ Only the step leaves here: never the gift, the win, a chance or a loss reason.
 */
export async function outletSummaries(db: Pick<Prisma.TransactionClient, 'spinEntry'>, ids: string[], mobile: string, now: Date) {
  const rows = await db.spinEntry.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, outletCode: true, spinsTotal: true, spinsUsed: true, termsHash: true, termsMobile: true, termsAcceptedAt: true, tier: { select: { name: true } }, campaign: { select: { status: true, startAt: true, endAt: true, closedAt: true, terms: true, consentText: true } }, win: { select: { claimStatus: true } } },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => {
    const e = byId.get(id);
    return e ? [{ entryId: e.id, outletName: e.name, outletCode: e.outletCode, tierName: e.tier.name, spinsRemaining: e.spinsTotal - e.spinsUsed, step: stepOf(e, now), termsAccepted: termsAccepted(e, e.campaign, mobile) }] : [];
  });
}
