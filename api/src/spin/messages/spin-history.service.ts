import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, SpinChange } from '@prisma/client';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { fileIdOf } from '../claims/claim-files';
import { gifsyClientOf } from '../setup/spin-write';
import type { SpinHistoryQueryDto } from './dto/spin-messages.dto';
import { actionsOf, actionWords, changeLines, DELIVERY_UPLOADS, idsIn, type HistoryGroup, type HistoryLine, type HistoryNames } from './history-words';

export interface SpinHistoryItem {
  id: string;
  at: Date;
  action: string;
  actionText: string;
  group: HistoryGroup;
  /** What it was done to: an outlet, a tier, a gift, a file … */
  subject: string | null;
  entryId: string | null;
  winId: string | null;
  /** Null = done by the outlet through its link, or by the system; `byRole` then says which. */
  byName: string | null;
  byRole: string | null;
  reason: string | null;
  changes: HistoryLine[];
  /** Replaced files that are still kept. They open on the claim page only. */
  fileIds: string[];
}

/** Who changed what (plan §15). Gifsy admin only: it can hold PAN numbers. */
@Injectable()
export class SpinHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(user: JwtPayload, campaignId: string, q: SpinHistoryQueryDto) {
    const clientId = gifsyClientOf(user);
    const own = { clientId, campaignId };
    const campaign = await this.prisma.spinCampaign.findFirst({ where: { id: campaignId, clientId }, select: { name: true } });
    if (!campaign) throw new NotFoundException('Campaign not found.');
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 50;

    const filters: Prisma.SpinChangeWhereInput[] = [];
    if (q.group) {
      const deliveryDiscard = { action: 'UPLOAD_DISCARD', OR: DELIVERY_UPLOADS.map((t) => ({ after: { path: ['uploadType'], equals: t } })) };
      const byAction = { action: actionsOf(q.group) };
      filters.push(q.group === 'DELIVERY' ? { OR: [byAction, deliveryDiscard] } : q.group === 'LIST' ? { ...byAction, NOT: deliveryDiscard } : byAction);
    }
    if (q.winId) filters.push({ OR: await this.ofWins(own, { id: q.winId }) });
    if (q.entryId) filters.push({ OR: [{ entityType: 'ENTRY', entityId: q.entryId }, ...(await this.ofWins(own, { entryId: q.entryId }))] });
    const where: Prisma.SpinChangeWhereInput = { ...own, AND: filters };
    const [total, rows] = await Promise.all([
      this.prisma.spinChange.count({ where }),
      this.prisma.spinChange.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    return { items: await this.items(own, campaign.name, rows), page, pageSize, total };
  }

  /** Changes of these wins and their parcels, also when a row does not name its win. */
  private async ofWins(own: { clientId: string; campaignId: string }, win: Prisma.SpinWinWhereInput): Promise<Prisma.SpinChangeWhereInput[]> {
    const wins = await this.prisma.spinWin.findMany({ where: { ...own, ...win }, select: { id: true, dispatches: { select: { id: true } } } });
    const ids = wins.map((w) => w.id);
    return [{ winId: { in: ids } }, { entityType: 'WIN', entityId: { in: ids } }, { entityType: 'DISPATCH', entityId: { in: wins.flatMap((w) => w.dispatches.map((d) => d.id)) } }];
  }

  private async items(own: { clientId: string; campaignId: string }, campaignName: string, rows: SpinChange[]): Promise<SpinHistoryItem[]> {
    const idsOf = (type: string) => [...new Set(rows.filter((r) => r.entityType === type).map((r) => r.entityId))];
    const inside = (ids: readonly string[]) => ({ ...own, id: { in: [...ids] } });
    const mentioned = [...new Set(rows.flatMap((r) => idsIn(r.before, r.after)))];
    const actors = rows.flatMap((r) => r.actorUserId ?? []);

    const [parcels, rules, uploads, tiers, prizes, users, employees] = await Promise.all([
      this.prisma.spinDispatch.findMany({ where: inside(idsOf('DISPATCH')), select: { id: true, winId: true } }),
      this.prisma.spinRule.findMany({ where: inside(idsOf('RULE')), select: { id: true, zoneName: true, tier: { select: { name: true } } } }),
      this.prisma.spinListUpload.findMany({ where: inside(idsOf('UPLOAD')), select: { id: true, fileName: true, source: true } }),
      this.prisma.spinTier.findMany({ where: inside([...idsOf('TIER'), ...mentioned]), select: { id: true, name: true } }),
      this.prisma.spinPrize.findMany({ where: inside([...idsOf('PRIZE'), ...mentioned]), select: { id: true, name: true } }),
      // Gifsy's own people belong to another client. Only ids this campaign's history names are looked up, and only the name.
      this.prisma.user.findMany({ where: { id: { in: [...actors, ...mentioned] } }, select: { id: true, name: true } }),
      this.prisma.salesUser.findMany({ where: { id: { in: mentioned }, clientId: own.clientId }, select: { id: true, user: { select: { name: true } } } }),
    ]);
    const winOfParcel = new Map(parcels.map((p) => [p.id, p.winId]));
    const winIdOf = (r: SpinChange): string | null => r.winId ?? (r.entityType === 'WIN' ? r.entityId : (winOfParcel.get(r.entityId) ?? null));
    const wins = await this.prisma.spinWin.findMany({ where: inside(rows.flatMap((r) => winIdOf(r) ?? [])), select: { id: true, entryId: true } });
    const entryOfWin = new Map(wins.map((w) => [w.id, w.entryId]));
    const entries = await this.prisma.spinEntry.findMany({ where: inside([...idsOf('ENTRY'), ...entryOfWin.values()]), select: { id: true, name: true, outletCode: true } });

    const outlet = new Map(entries.map((e) => [e.id, e.outletCode ? `${e.name} (${e.outletCode})` : e.name]));
    const rule = new Map(rules.map((r) => [r.id, `${r.tier.name}, ${r.zoneName}`]));
    const upload = new Map(uploads.map((u) => [u.id, u.fileName ?? (u.source === 'PICKER' ? 'Registered outlets' : 'Upload')]));
    const names: HistoryNames = {
      tiers: new Map(tiers.map((t) => [t.id, t.name])),
      prizes: new Map(prizes.map((p) => [p.id, p.name])),
      people: new Map([...users.map((u) => [u.id, u.name] as const), ...employees.map((s) => [s.id, s.user.name] as const)]),
    };

    /** A deleted tier, and what hung on it, is known only from the row itself. */
    const saved = (r: SpinChange, field: string): string | null => {
      const v = (r.before as Record<string, unknown> | null)?.[field] ?? (r.after as Record<string, unknown> | null)?.[field];
      return typeof v === 'string' ? v : null;
    };
    const subjectOf = (r: SpinChange, entryId: string | null): string | null => {
      if (entryId) return outlet.get(entryId) ?? null;
      switch (r.entityType) {
        case 'CAMPAIGN': return campaignName;
        case 'TIER': return names.tiers.get(r.entityId) ?? saved(r, 'name');
        case 'RULE': return rule.get(r.entityId) ?? saved(r, 'zoneName');
        case 'PRIZE': return names.prizes.get(r.entityId) ?? saved(r, 'name');
        case 'UPLOAD': return upload.get(r.entityId) ?? null;
        default: return null;
      }
    };

    return rows.map((r) => {
      const { text, group } = actionWords(r.action, r.entityType, r.after);
      const winId = winIdOf(r);
      const entryId = r.entityType === 'ENTRY' ? r.entityId : winId ? (entryOfWin.get(winId) ?? null) : null;
      // An outlet's own change has no role; from the portal it does have a user.
      const byOutlet = r.actorUserId != null || r.action === 'CLAIM_EDIT' || r.action === 'TERMS_REPLACED';
      return {
        id: r.id,
        at: r.createdAt,
        action: r.action,
        actionText: text,
        group,
        subject: subjectOf(r, entryId),
        entryId,
        winId,
        byName: r.actorUserId ? (names.people.get(r.actorUserId) ?? 'A removed user') : null,
        byRole: r.actorRole ?? (byOutlet ? 'Outlet' : 'System'),
        reason: r.reason,
        changes: changeLines(r.action, r.before, r.after, names),
        fileIds: winId && !r.filesDeletedAt ? r.replacedFileKeys.map((k) => fileIdOf(winId, k)) : [],
      };
    });
  }
}
