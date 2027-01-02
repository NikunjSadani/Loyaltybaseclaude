/**
 * Spin-the-Wheel results (SPIN-WHEEL-MODULE-PLAN.md §3, §14.1, §14.6). Reads only; the Excel download writes one audit row.
 * Every query starts from `visibleEntries` (results-scope.ts) and every claim status is the effective one (spin/core).
 */
import { BadRequestException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, SpinClaimStatus, SpinFulfilmentStatus } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { istDateKey } from '../../common/ist-date';
import { PrismaService } from '../../prisma/prisma.service';
import { effectiveCampaignState, effectiveClaimStatus, storedClaimStatusesFor, textKeyOf } from '../core';
import type { SpinOutletFiltersDto, SpinOutletListQueryDto, SpinWinnerListQueryDto } from './dto/spin-results.dto';
import { spinRead } from '../setup/spin-write';
import { currentMobileFilter, mobileDigits } from '../list/mobile-search';
import { buildCaXlsx, buildResultsXlsx } from './results-export';
import {
  claimOf,
  deliveryRow,
  DISPATCH_SELECT,
  entrySelect,
  outletRow,
  PLAY_SELECT,
  playRow,
  winnerRow,
  type EntryIn,
  type RowContext,
  type WinIn,
} from './results-rows';
import { loadResultsScope, notMappedToAnyone, visibleEntries, type SpinResultsScope } from './results-scope';
import { addUp, COUNT_KEY, giftLine, groupUp, noCounts, type GiftLine, type SpinCounts } from './results-summary';

/** Beyond this the download is refused with the count, never cut short silently. */
export const SPIN_EXPORT_MAX_OUTLETS = 20_000;
export const DEFAULT_PAGE_SIZE = 25;

const CAMPAIGN_SELECT = { id: true, code: true, name: true, status: true, startAt: true, endAt: true, closedAt: true } satisfies Prisma.SpinCampaignSelect;
type CampaignIn = Prisma.SpinCampaignGetPayload<{ select: typeof CAMPAIGN_SELECT }>;

/** The wheel switch is on for every request that gets past SpinFeatureGuard. */
const campaignHead = (c: CampaignIn, now: Date) => ({
  id: c.id,
  code: c.code,
  name: c.name,
  startAt: c.startAt,
  endAt: c.endAt,
  closedAt: c.closedAt,
  state: effectiveCampaignState(c, true, now),
});

/** % and _ are wildcards to the database; a search must match them as typed. */
const literal = (text: string) => text.replace(/[\\%_]/g, '\\$&');

function parseList<T extends string>(raw: string | undefined, allowed: Record<string, T>, name: string): T[] | null {
  if (!raw) return null;
  const list = raw.split(',');
  const bad = list.filter((v) => !Object.hasOwn(allowed, v));
  if (bad.length) throw new BadRequestException(`Unknown ${name}: ${bad.join(', ')}.`);
  return list as T[];
}

@Injectable()
export class SpinResultsService {
  constructor(private readonly prisma: PrismaService) {}

  /** One snapshot for a count and its rows, so they agree while outlets are spinning. Takes the server's slot for long work. */
  private snapshot<T>(clientId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return spinRead(this.prisma, clientId, fn, { maxWait: 20_000, timeout: 30_000 });
  }

  /** Scope + campaign for one request. Another client's campaign, or a draft for anyone but Gifsy, is simply not found. */
  private async open(user: JwtPayload, campaignId: string): Promise<RowContext & { campaign: CampaignIn }> {
    const scope = await loadResultsScope(this.prisma, user);
    const campaign = await this.prisma.spinCampaign.findFirst({ where: { id: campaignId, clientId: scope.clientId }, select: CAMPAIGN_SELECT });
    if (!campaign || (campaign.status === 'DRAFT' && scope.kind !== 'GIFSY')) throw new NotFoundException('Campaign not found.');
    return { scope, campaign, now: new Date() };
  }

  /** Visibility + the screen's filters. */
  private async where(c: RowContext & { campaign: CampaignIn }, q: SpinOutletFiltersDto, winnersOnly = false): Promise<Prisma.SpinEntryWhereInput> {
    const { scope, campaign, now } = c;
    const and: Prisma.SpinEntryWhereInput[] = [visibleEntries(scope, campaign.id)];
    if (winnersOnly || q.won === 'yes') and.push({ win: { isNot: null } });
    if (!winnersOnly && q.won === 'no') and.push({ win: { is: null } });
    const text = q.q?.trim();
    if (text) {
      const has = { contains: literal(text), mode: 'insensitive' as const };
      const digits = mobileDigits(text);
      const byMobile = digits ? await currentMobileFilter(this.prisma, { clientId: scope.clientId, campaignId: campaign.id, digits }) : [];
      and.push({ OR: [{ name: has }, { outletCode: has }, ...byMobile] });
    }
    if (q.tierId) and.push({ tierId: q.tierId });
    if (q.zone?.trim()) and.push({ zoneKey: textKeyOf(q.zone) });
    const claims = parseList(q.claimStatus, SpinClaimStatus, 'claim status');
    if (claims) and.push({ win: { is: { claimStatus: { in: claims.flatMap((s) => storedClaimStatusesFor(s, campaign, now)) } } } });
    const delivery = parseList(q.fulfilmentStatus, SpinFulfilmentStatus, 'delivery status');
    if (delivery) and.push({ win: { is: { fulfilmentStatus: { in: delivery } } } });
    if (q.spins === 'NOT_STARTED') and.push({ spinsUsed: 0 });
    const allSpins = this.prisma.spinEntry.fields.spinsTotal;
    if (q.spins === 'UNUSED') and.push({ spinsUsed: { lt: allSpins } });
    if (q.spins === 'FINISHED') and.push({ spinsUsed: { gte: allSpins } });
    if (q.mapping === 'none') {
      if (scope.kind === 'FIELD') throw new BadRequestException('Outlets not mapped to anyone are shown to head office and Gifsy only.');
      and.push(notMappedToAnyone(scope.clientId));
    }
    return { AND: and };
  }

  async campaigns(user: JwtPayload) {
    const scope = await loadResultsScope(this.prisma, user);
    const now = new Date();
    const rows = await this.prisma.spinCampaign.findMany({
      where: { clientId: scope.clientId, ...(scope.kind === 'GIFSY' ? {} : { status: { not: 'DRAFT' } }) },
      orderBy: [{ startAt: { sort: 'desc', nulls: 'first' } }, { id: 'desc' }],
      select: CAMPAIGN_SELECT,
    });
    return { scope: scope.info, campaigns: rows.map((c) => campaignHead(c, now)) };
  }

  async summary(user: JwtPayload, campaignId: string) {
    const c = await this.open(user, campaignId);
    const { scope, campaign, now } = c;
    const entries = visibleEntries(scope, campaignId);
    const by = ['tierId', 'zoneKey'] as const satisfies Prisma.SpinEntryScalarFieldEnum[];
    const { listed, spun, wins, tiers, unmapped } = await this.snapshot(scope.clientId, async (tx) => ({
      listed: await tx.spinEntry.groupBy({ by: [...by], where: entries, _count: { _all: true }, _sum: { spinsTotal: true, spinsUsed: true }, _min: { zoneName: true } }),
      spun: await tx.spinEntry.groupBy({ by: [...by], where: { AND: [entries, { spinsUsed: { gt: 0 } }] }, _count: { _all: true } }),
      wins: await tx.spinWin.groupBy({ by: [...by, 'claimStatus'], where: { clientId: scope.clientId, campaignId, entry: entries }, _count: { _all: true } }),
      tiers: await tx.spinTier.findMany({ where: { clientId: scope.clientId, campaignId }, select: { id: true, name: true, sortOrder: true } }),
      unmapped: scope.kind === 'FIELD' ? 0 : await tx.spinEntry.count({ where: { AND: [entries, notMappedToAnyone(scope.clientId)] } }),
    }));

    const tierById = new Map(tiers.map((t) => [t.id, t]));
    const zoneNames = new Map<string, string>();
    for (const g of listed) if (!zoneNames.has(g.zoneKey)) zoneNames.set(g.zoneKey, g._min.zoneName ?? g.zoneKey);
    const cells = new Map<string, SpinCounts & { tierId: string; tierName: string; zoneKey: string; zoneName: string }>();
    const cell = (g: { tierId: string; zoneKey: string }) => {
      const key = JSON.stringify([g.tierId, g.zoneKey]);
      const found = cells.get(key) ?? {
        tierId: g.tierId,
        tierName: tierById.get(g.tierId)?.name ?? '',
        zoneKey: g.zoneKey,
        zoneName: zoneNames.get(g.zoneKey) ?? g.zoneKey,
        ...noCounts(),
      };
      cells.set(key, found);
      return found;
    };
    for (const g of listed) {
      const x = cell(g);
      x.outletsListed = g._count._all;
      x.spinsTotal = g._sum.spinsTotal ?? 0;
      x.spinsUsed = g._sum.spinsUsed ?? 0;
      x.spinsUnused = x.spinsTotal - x.spinsUsed;
    }
    for (const g of spun) cell(g).outletsSpun = g._count._all;
    for (const g of wins) {
      const x = cell(g);
      x.wins += g._count._all;
      x[COUNT_KEY[effectiveClaimStatus(g.claimStatus, campaign, now)]] += g._count._all;
    }
    const order = (id: string) => tierById.get(id)?.sortOrder ?? 0;
    const rows = [...cells.values()].sort(
      (a, b) => order(a.tierId) - order(b.tierId) || a.tierName.localeCompare(b.tierName) || a.zoneName.localeCompare(b.zoneName),
    );
    return {
      campaign: campaignHead(campaign, now),
      scope: scope.info,
      totals: { ...addUp(rows), ...(scope.kind === 'FIELD' ? {} : { notMappedToAnyone: unmapped }) },
      byTier: groupUp(rows, (r) => r.tierId, ({ tierId, tierName }) => ({ tierId, tierName })),
      byZone: groupUp(rows, (r) => r.zoneKey, ({ zoneKey, zoneName }) => ({ zoneKey, zoneName })).sort((a, b) => a.zoneName.localeCompare(b.zoneName)),
      byTierAndZone: rows,
    };
  }

  private async page(c: RowContext & { campaign: CampaignIn }, where: Prisma.SpinEntryWhereInput, q: { page?: number; limit?: number }, orderBy: Prisma.SpinEntryOrderByWithRelationInput[]) {
    const page = q.page ?? 1;
    const limit = q.limit ?? DEFAULT_PAGE_SIZE;
    const { total, rows } = await this.snapshot(c.scope.clientId, async (tx) => ({
      total: await tx.spinEntry.count({ where }),
      rows: await tx.spinEntry.findMany({ where, orderBy, skip: (page - 1) * limit, take: limit, select: entrySelect(c.scope.clientId) }),
    }));
    return { head: { campaign: campaignHead(c.campaign, c.now), scope: c.scope.info, total, page, limit }, rows };
  }

  async outlets(user: JwtPayload, campaignId: string, q: SpinOutletListQueryDto) {
    const c = await this.open(user, campaignId);
    const { head, rows } = await this.page(c, await this.where(c, q), q, [{ name: 'asc' }, { id: 'asc' }]);
    return { ...head, items: rows.map((e) => outletRow(e, c)) };
  }

  async winners(user: JwtPayload, campaignId: string, q: SpinWinnerListQueryDto) {
    const c = await this.open(user, campaignId);
    const { head, rows } = await this.page(c, await this.where(c, q, true), q, [{ win: { wonAt: 'desc' } }, { id: 'asc' }]);
    return { ...head, items: rows.filter(hasWin).map((e) => winnerRow(e, c)) };
  }

  async outlet(user: JwtPayload, campaignId: string, entryId: string) {
    const c = await this.open(user, campaignId);
    const found = await this.snapshot(c.scope.clientId, async (tx) => {
      const entry = await tx.spinEntry.findFirst({ where: { AND: [visibleEntries(c.scope, campaignId), { id: entryId }] }, select: entrySelect(c.scope.clientId) });
      if (!entry) return null;
      return {
        entry,
        plays: await tx.spinPlay.findMany({ where: { entryId, campaignId }, orderBy: { seq: 'asc' }, select: PLAY_SELECT }),
        dispatches: entry.win ? await tx.spinDispatch.findMany({ where: { winId: entry.win.id, campaignId }, orderBy: { attemptNo: 'asc' }, select: DISPATCH_SELECT }) : [],
      };
    });
    if (!found) throw new NotFoundException('Outlet not found.');
    const { entry, plays, dispatches } = found;
    return {
      campaign: campaignHead(c.campaign, c.now),
      scope: c.scope.info,
      outlet: outletRow(entry, c),
      plays: plays.map((p) => playRow(p, c.scope)),
      claim: entry.win ? { ...claimOf(entry.win, c), deliveries: dispatches.map((d) => deliveryRow(d, c.scope)) } : null,
    };
  }

  /** The outlets of one file with every parcel of their winners. Too many = refused with the count, never cut short. */
  private async fileRows(tx: Prisma.TransactionClient, c: RowContext, campaignId: string, where: Prisma.SpinEntryWhereInput, advice: string) {
    const { scope } = c;
    const total = await tx.spinEntry.count({ where });
    if (total > SPIN_EXPORT_MAX_OUTLETS) {
      throw new UnprocessableEntityException(
        `${total.toLocaleString('en-IN')} outlets match. One file can hold ${SPIN_EXPORT_MAX_OUTLETS.toLocaleString('en-IN')}. ${advice} Nothing was downloaded.`,
      );
    }
    const entries = await tx.spinEntry.findMany({ where, orderBy: [{ name: 'asc' }, { id: 'asc' }], select: entrySelect(scope.clientId) });
    const parcels = await tx.spinDispatch.findMany({
      where: { clientId: scope.clientId, campaignId, win: { entry: where } },
      orderBy: [{ winId: 'asc' }, { attemptNo: 'asc' }],
      select: DISPATCH_SELECT,
    });
    const byWin = new Map<string, ReturnType<typeof deliveryRow>[]>();
    for (const p of parcels) {
      const list = byWin.get(p.winId);
      if (list) list.push(deliveryRow(p, scope));
      else byWin.set(p.winId, [deliveryRow(p, scope)]);
    }
    return {
      outlets: entries.map((e) => outletRow(e, c)),
      winners: entries.filter(hasWin).map((e) => ({ ...winnerRow(e, c), deliveries: byWin.get(e.win.id) ?? [] })),
    };
  }

  /** Every gift of the campaign, whatever the filters: stock belongs to a tier, not to the outlets of a filter. */
  private async giftLines(tx: Prisma.TransactionClient, clientId: string, campaignId: string): Promise<GiftLine[]> {
    const own = { clientId, campaignId };
    const gifts = await tx.spinPrize.findMany({
      where: own,
      orderBy: [{ tier: { sortOrder: 'asc' } }, { tier: { name: 'asc' } }, { sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, valuePaise: true, stock: true, reserved: true, lostUnits: true, retiredAt: true, tier: { select: { name: true } } },
    });
    const wins = await tx.spinWin.groupBy({ by: ['prizeId', 'fulfilmentStatus'], where: { ...own, prizeId: { not: null }, claimStatus: { not: 'CANCELLED' } }, _count: { _all: true } });
    const failed = await tx.spinWin.findMany({
      where: { ...own, fulfilmentStatus: 'FAILED', claimStatus: { not: 'CANCELLED' }, dispatches: { some: { failedParcel: 'LOST' } } },
      select: { prizeId: true, dispatches: { orderBy: { attemptNo: 'desc' }, take: 1, select: { failedParcel: true } } },
    });
    const counts = wins.map((w) => ({ prizeId: w.prizeId, fulfilmentStatus: w.fulfilmentStatus, count: w._count._all }));
    return gifts.map((g) => giftLine(g, counts, failed.filter((w) => w.prizeId === g.id && w.dispatches[0]?.failedParcel === 'LOST').length));
  }

  private async recordDownload(user: JwtPayload, c: RowContext & { campaign: CampaignIn }, entityType: string, newValues: Prisma.InputJsonObject, metadata: Prisma.InputJsonObject) {
    await this.prisma.auditLog.create({
      data: { actorId: user.sub, action: 'EXPORT', entityType, entityId: c.campaign.id, newValues, metadata: { clientId: c.scope.clientId, campaignId: c.campaign.id, role: user.role, ...metadata } },
    });
  }

  /** Gifsy, client admin and MIS (the controller's @Roles). All sheets come from ONE read, so they always agree. */
  async exportXlsx(user: JwtPayload, campaignId: string, q: SpinOutletFiltersDto): Promise<{ buffer: Buffer; filename: string }> {
    const c = await this.open(user, campaignId);
    if (c.scope.kind === 'FIELD') throw new NotFoundException('Campaign not found.');
    const { clientId } = c.scope;
    const where = await this.where(c, q);
    const { rows, gifts, tiers } = await this.snapshot(clientId, async (tx) => ({
      rows: await this.fileRows(tx, c, campaignId, where, 'Filter by tier or zone and download in parts.'),
      gifts: await this.giftLines(tx, clientId, campaignId),
      tiers: await tx.spinTier.findMany({ where: { clientId, campaignId }, select: { id: true, sortOrder: true } }),
    }));
    const filters = Object.entries(q).filter(([, v]) => v !== undefined && v !== '');
    const gifsy = c.scope.kind === 'GIFSY';
    const buffer = await buildResultsXlsx({
      gifsy,
      campaign: c.campaign,
      filters: filters.map(([k, v]) => `${k}: ${v}`).join('; '),
      now: c.now,
      ...rows,
      gifts,
      tierOrder: new Map(tiers.map((t) => [t.id, t.sortOrder])),
    });
    await this.recordDownload(user, c, 'SpinResultsExport', { outlets: rows.outlets.length, winners: rows.winners.length }, { filters: Object.fromEntries(filters), panNumbers: gifsy });
    return { buffer, filename: `wheel-results-${c.campaign.code}-${istDateKey(c.now)}.xlsx` };
  }

  /** The winners for the CA: PAN, gift, value and delivery of the whole campaign. Gifsy only. No tax is worked out here. */
  async caWinnersXlsx(user: JwtPayload, campaignId: string): Promise<{ buffer: Buffer; filename: string }> {
    const c = await this.open(user, campaignId);
    if (c.scope.kind !== 'GIFSY') throw new NotFoundException('Campaign not found.');
    const where: Prisma.SpinEntryWhereInput = { AND: [visibleEntries(c.scope, campaignId), { win: { isNot: null } }] };
    const { winners } = await this.snapshot(c.scope.clientId, (tx) => this.fileRows(tx, c, campaignId, where, 'This list cannot be split on this screen: ask the technical team for it.'));
    const { buffer, listed, panMissing } = await buildCaXlsx({ campaign: c.campaign, now: c.now, winners });
    await this.recordDownload(user, c, 'SpinCaWinnersExport', { winners: listed, panMissing }, { panNumbers: true });
    return { buffer, filename: `wheel-winners-for-ca-${c.campaign.code}-${istDateKey(c.now)}.xlsx` };
  }

  /** For the PAN photo: the caller's scope and one win of their client. */
  async winForPanPhoto(user: JwtPayload, winId: string, campaignId?: string): Promise<{ scope: SpinResultsScope; win: { id: string; campaignId: string; panImageKey: string | null } | null }> {
    const scope = await loadResultsScope(this.prisma, user);
    const win = await this.prisma.spinWin.findFirst({ where: { id: winId, clientId: scope.clientId, campaignId }, select: { id: true, campaignId: true, panImageKey: true } });
    return { scope, win };
  }
}

const hasWin = (e: EntryIn): e is EntryIn & { win: WinIn } => e.win != null;
