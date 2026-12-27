/**
 * Spin-the-Wheel: who is asking, and may they act for this outlet? Both doors end up here, on EVERY request and again inside
 * every write (SPIN-WHEEL-MODULE-PLAN.md §4.3).
 */
import type { Prisma } from '@prisma/client';
import { spinFlagsOf, scratchFlagsOf } from '../../scratch/campaign-live';
import { currentMobileOf, SPIN_ENTRY_LINKS } from '../core';
import { outletNotFound, sessionEnded } from './play-rules';

export type SpinActor =
  | { door: 'LINK'; clientId: string; campaignId: string; mobile: string; sessionId: string }
  | { door: 'PORTAL'; clientId: string; partnerId: string; mobile: string; userId: string };

export const SPIN_ENTRY_INCLUDE = {
  ...SPIN_ENTRY_LINKS,
  campaign: true,
  tier: { select: { name: true, colours: true } },
  win: true,
} satisfies Prisma.SpinEntryInclude;
export type SpinOwnedEntry = Prisma.SpinEntryGetPayload<{ include: typeof SPIN_ENTRY_INCLUDE }>;

type Db = Pick<Prisma.TransactionClient, 'spinEntry' | 'spinSession'>;

/** The entry, if this actor may act for it right now. Otherwise one answer for every reason, so nothing can be probed. */
export async function ownedEntry(db: Db, actor: SpinActor, entryId: string, now: Date): Promise<SpinOwnedEntry> {
  if (actor.door === 'LINK') {
    const { sessionId: id, clientId, campaignId, mobile } = actor;
    const live = await db.spinSession.findFirst({
      where: { id, clientId, campaignId, mobile, revokedAt: null, expiresAt: { gt: now } },
      select: { id: true },
    });
    if (!live) throw sessionEnded();
  }
  const entry = await db.spinEntry.findFirst({
    where: {
      id: entryId,
      clientId: actor.clientId,
      ...(actor.door === 'LINK' ? { campaignId: actor.campaignId } : { outlet: { partnerId: actor.partnerId, clientId: actor.clientId, deletedAt: null } }),
    },
    include: SPIN_ENTRY_INCLUDE,
  });
  if (!entry || currentMobileOf(entry) !== actor.mobile) throw outletNotFound();
  return entry;
}

/** The client's switches, read uncached. Null = no such client, or it is inactive. */
export async function wheelSwitches(
  db: Pick<Prisma.TransactionClient, 'client'>,
  clientId: string,
): Promise<{ wheelOn: boolean; linkOnly: boolean } | null> {
  const row = await db.client.findUnique({ where: { id: clientId }, select: { features: true, status: true } });
  if (!row || row.status === 'INACTIVE') return null;
  const { spinWheel, spinOnly } = spinFlagsOf(row.features);
  return { wheelOn: spinWheel, linkOnly: spinOnly || scratchFlagsOf(row.features).scratchOnly };
}
