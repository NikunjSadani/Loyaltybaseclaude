import type { PrismaService } from '../../prisma/prisma.service';
import { isNoPod } from './pod.helpers';

/**
 * Which of these orders are "No POD" — a CURRENTLY Delivered physical gift with no live POD file and no legacy typed
 * POD link (pod.helpers isNoPod). ONE query for the whole page (never per row); only Delivered orders are read.
 * Used by the operator / client-admin order lists (never the member view).
 */
export async function loadNoPodOrderIds(
  prisma: Pick<PrismaService, 'redemptionOrder'>,
  orders: ReadonlyArray<{ id: string; status: string }>,
): Promise<Set<string>> {
  const ids = orders.filter((o) => o.status === 'DELIVERED').map((o) => o.id);
  if (ids.length === 0) return new Set();
  const rows = await prisma.redemptionOrder.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      status: true,
      redemptionMode: true,
      fulfilmentChannel: true,
      podUrl: true,
      _count: { select: { pods: { where: { removedAt: null } } } },
    },
  });
  const out = new Set<string>();
  for (const r of rows ?? []) {
    const live = r?._count?.pods;
    if (typeof live !== 'number') continue; // unreadable count → never claim "No POD" on a guess
    if (isNoPod({ ...r, livePodCount: live })) out.add(r.id);
  }
  return out;
}
