/** The claim queue's database reads (plan §15): the counts of all views, and one page of a view, oldest waiting first. */
import type { Prisma } from '@prisma/client';
import { effectiveClaimStatus, type SpinCampaignTimes } from '../core';
import type { Tx } from '../setup/spin-write';
import { CLAIM_ROW_SELECT, CLAIM_VIEWS, UNDECIDED_PARCEL, viewOf, type ClaimView } from './claim-rows';

/** Every view's count from one grouping. */
export async function countViews(tx: Tx, where: Prisma.SpinWinWhereInput, campaign: SpinCampaignTimes, now: Date): Promise<Record<ClaimView, number>> {
  const counts = Object.fromEntries(CLAIM_VIEWS.map((v) => [v, 0])) as Record<ClaimView, number>;
  const groups = await tx.spinWin.groupBy({ by: ['claimStatus', 'fulfilmentStatus'], where, _count: { _all: true } });
  const undecided = await tx.spinWin.count({ where: { AND: [where, { claimStatus: 'CHECKED', fulfilmentStatus: 'FAILED', dispatches: { some: UNDECIDED_PARCEL } }] } });
  for (const g of groups) {
    counts[viewOf(effectiveClaimStatus(g.claimStatus, campaign, now), g.fulfilmentStatus, false)] += g._count._all;
    counts.ALL += g._count._all;
  }
  counts.TO_SEND -= undecided;
  counts.FAILED += undecided;
  return counts;
}

/** A place in the order of a view: the date it sorts by, then the win id. */
export interface QueuePlace {
  winId: string;
  since: Date;
}
interface Range {
  after: QueuePlace | null;
  skip: number;
  take: number;
}

/** Rows of one view in the order of `waitingSinceIn` (claim-rows.ts). `where` already holds the view and the filters. */
export async function queuePage(tx: Tx, view: ClaimView, where: Prisma.SpinWinWhereInput, r: Range) {
  const wins = async (field: 'wonAt' | 'chosenAt' | 'sentBackAt' | 'submittedAt' | 'checkedAt', { after, skip, take }: Range, extra: Prisma.SpinWinWhereInput = {}): Promise<QueuePlace[]> => {
    const behind: Prisma.SpinWinWhereInput = after ? { OR: [{ [field]: { gt: after.since } }, { [field]: after.since, id: { gt: after.winId } }] } : {};
    const rows = await tx.spinWin.findMany({
      where: { AND: [where, extra, behind] },
      orderBy: [{ [field]: 'asc' }, { id: 'asc' }],
      skip,
      take,
      select: { id: true, wonAt: true, chosenAt: true, sentBackAt: true, submittedAt: true, checkedAt: true },
    });
    return rows.map((w) => ({ winId: w.id, since: w[field] ?? w.wonAt }));
  };
  /** Exactly one parcel of such a claim matches `extra`: the latest. */
  const parcels = async (field: 'dispatchedAt' | 'outcomeAt', { after, skip, take }: Range, extra: Prisma.SpinDispatchWhereInput): Promise<QueuePlace[]> => {
    const behind: Prisma.SpinDispatchWhereInput = after ? { OR: [{ [field]: { gt: after.since } }, { [field]: after.since, winId: { gt: after.winId } }] } : {};
    const rows = await tx.spinDispatch.findMany({
      where: { AND: [{ win: where }, extra, behind] },
      orderBy: [{ [field]: 'asc' }, { winId: 'asc' }],
      skip,
      take,
      select: { winId: true, dispatchedAt: true, outcomeAt: true },
    });
    return rows.map((d) => ({ winId: d.winId, since: d[field] ?? d.dispatchedAt }));
  };
  /** Two sorted lists, each by its own date, merged. Either one may fill the whole page. */
  const waitingForOutlet = async (): Promise<QueuePlace[]> => {
    const both = { after: r.after, skip: 0, take: r.skip + r.take };
    const chosen = await wins('chosenAt', both, { claimStatus: 'CHOSEN' });
    const sentBack = await wins('sentBackAt', both, { claimStatus: 'SENT_BACK' });
    return [...chosen, ...sentBack].sort((a, b) => a.since.getTime() - b.since.getTime() || (a.winId < b.winId ? -1 : 1)).slice(r.skip, r.skip + r.take);
  };
  const places = (): Promise<QueuePlace[]> => {
    switch (view) {
      case 'WAITING_OUTLET':
        return waitingForOutlet();
      case 'TO_CHECK':
        return wins('submittedAt', r);
      case 'TO_SEND':
        return wins('checkedAt', r);
      case 'ON_THE_WAY':
        return parcels('dispatchedAt', r, { outcome: null });
      case 'FAILED':
        return parcels('outcomeAt', r, UNDECIDED_PARCEL);
      default:
        return wins('wonAt', r);
    }
  };
  const ids = (await places()).map((p) => p.winId);
  const rows = await tx.spinWin.findMany({ where: { id: { in: ids } }, select: CLAIM_ROW_SELECT });
  return rows.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
}
