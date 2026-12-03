/**
 * Scratch cards — staff-screen reads (WP-W7, SCRATCH-CARD-MODULE-DESIGN.md §3.2, §4.6 M3, §5.2, §6 rule 4, §7.1, §8.2).
 * TENANT-SCOPED: every query carries the JWT `clientId`; campaigns are loaded by (id, clientId). GET only — nothing
 * here changes business state (M6); the Excel export only writes an AuditLog EXPORT row. The one other write is the
 * §10A bookkeeping copy of a terminal "not delivered" receipt onto its ScratchMessage (persistDeliveryFailures).
 *
 *   GET /scratch/me                                  who am I, which menu items apply, campaigns + live state
 *   GET /scratch/campaigns/:id/dashboard             scoped counts per club, links, message counters, tiles
 *   GET /scratch/campaigns/:id/redemptions           transactions (cursor paging), one row per redemption + its cards
 *   GET /scratch/campaigns/:id/redemptions/export    the same rows for Excel — SALES only at ZNM / NSM (OQ-19)
 *   GET /scratch/campaigns/:id/zones                 zone list + UNZONED (HO / Gifsy / MIS)
 *
 * D1′ scope: SALES (every rung) never receive an unrevealed amount — `maskCards` is the only path a card amount
 * takes to the output, and the redemption total is never selected (it is recomputed from the masked cards).
 * Scope: SALES = themselves + everyone below them INCLUDING removed reps (owner, plan §2); HO / Gifsy / MIS = brand.
 * Self-dealing FLAGS (audit 2026-11-30, risk-flags.ts): HO / Gifsy / MIS only — per row (`flags`), `flagged=true`
 * filter on the list + export, and the dashboard "Needs attention" counts. SALES never receive them (`flags: null`).
 */
import { ForbiddenException, Injectable, NotFoundException, BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, ScratchOutletProgress, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { istDayRangeFilter } from '../../common/ist-date';
import { loadSalesHierarchy, SalesHierarchyNode } from '../../sales/sales-hierarchy.loader';
import { descendantSalesUserIds } from '../../sales/sales-hierarchy-access.helper';
import { CAMPAIGN_LIVE_MESSAGES, campaignLiveState, CampaignLiveState } from '../campaign-live';
import { UNZONED } from '../draw/pick-denominations';
import {
  describeZoneBreak,
  labelForZoneKey,
  ZONE_LABEL_SELECT,
  ZONE_LEVEL_CODE,
  ZONE_WALK_SELECT,
  ZoneBreakReason,
  ZoneLabelNode,
  zoneLabelOf,
  zoneWalk,
  ZoneWalkNode,
  tenantScopedWalkNode,
} from '../draw/zone-of';
import { rungDisplayLabel } from '../../common/hierarchy-labels';
import { centsToCases, SCRATCH_NEVER_SENT_AFTER_MS, SCRATCH_STAFF_ROLES, toCents } from '../redeem/redeem.rules';
import { loadReceiptStates, persistDeliveryFailures, SCRATCH_NO_REPORT_AFTER_MS, ScratchReceiptState } from '../redeem/scratch-delivery-status';
import { computeRiskFlags, RiskFlag, RiskFlagCode, SELF_DEALING_RULES } from './risk-flags';
import { ScratchAllocationService } from '../allocation/scratch-allocation.service';
import {
  canExport,
  countMessages,
  deliveryOf,
  maskCards,
  navFor,
  resolveScope,
  ScopeError,
  ScratchViewerKind,
  seesAmounts,
  viewerKindOf,
  waitingOf,
} from './reports.rules';
import { SCRATCH_PROGRESS_VALUES, ScratchRedemptionFiltersDto, ScratchRedemptionListQueryDto } from './dto/scratch-reports.dto';

type Db = PrismaService | Prisma.TransactionClient;

/** Export cap — beyond this the export is refused with the count, never cut short silently. */
export const SCRATCH_EXPORT_MAX_REDEMPTIONS = 20_000;

export const EXPORT_REFUSED_MESSAGE =
  'Excel downloads are for Zonal (ZNM) and National (NSM) heads, head office, Gifsy and MIS. Your list is on screen.';

/** The same refusal in the tenant's own rung names (Bajaj: "ZH" for ZNM) — copy never hardcodes "ZNM". */
export function exportRefusedMessage(clientId: string): string {
  return `Excel downloads are for Zonal (${rungDisplayLabel(clientId, 'ZNM')}) and National (${rungDisplayLabel(clientId, 'NSM')}) heads, head office, Gifsy and MIS. Your list is on screen.`;
}

export interface ScratchViewer {
  kind: ScratchViewerKind;
  clientId: string;
  userId: string;
  role: string;
  sales: null | {
    id: string;
    name: string;
    employeeCode: string;
    levelCode: string | null;
    levelName: string | null;
    edges: SalesHierarchyNode[];
    /** me + everyone below me, removed reps included (redemption scope). */
    team: Set<string>;
    /** live people below me (excl. me). */
    liveBelow: Set<string>;
  };
}

export const ROW_SELECT = {
  id: true,
  ref: true,
  createdAt: true,
  cardCount: true,
  casesBefore: true,
  casesAfter: true,
  outletMobile: true,
  outletProgress: true,
  firstOpenedAt: true,
  upiCapturedAt: true,
  scratchCompletedAt: true,
  linkIssuedAt: true,
  linkSendCount: true,
  zoneKey: true,
  // NB: totalAmountPaise is deliberately NOT selected — totals are rebuilt from the masked cards (D1′).
  redeemedBySalesUser: {
    select: { id: true, employeeCode: true, deletedAt: true, user: { select: { name: true } }, hierarchyLevel: { select: { code: true, name: true } } },
  },
  outlet: { select: { outletCode: true, name: true, inList: true } },
  club: { select: { id: true, name: true } },
  cards: { select: { id: true, cardNumber: true, slot: true, amountPaise: true, revealedAt: true, approvalStatus: true, payoutStatus: true } },
  messages: {
    select: { id: true, kind: true, channel: true, status: true, error: true, createdAt: true, sentAt: true, attemptedAt: true, receiptId: true },
    orderBy: { createdAt: 'desc' as const },
  },
} satisfies Prisma.ScratchRedemptionSelect;
export type RowIn = Prisma.ScratchRedemptionGetPayload<{ select: typeof ROW_SELECT }>;

const CAMPAIGN_SELECT = { id: true, name: true, code: true, redemptionOn: true, startsAt: true, endsAt: true } as const;
export type CampaignRow = Prisma.ScratchCampaignGetPayload<{ select: typeof CAMPAIGN_SELECT }>;

const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : Number(v ?? 0));

@Injectable()
export class ScratchReportsService {
  /** Zones view: at most this many broken-chain people are listed by name (the total is always given). */
  static readonly BROKEN_CHAIN_LIST_MAX = 100;

  constructor(
    private readonly prisma: PrismaService,
    private readonly allocation: ScratchAllocationService,
  ) {}

  // ── who is calling ──────────────────────────────────────────────────────────────────────────────

  async viewer(user: JwtPayload, db: Db = this.prisma): Promise<ScratchViewer> {
    const clientId = user.clientId;
    if (!clientId) throw new ForbiddenException('No brand on this session.');
    const kind = viewerKindOf(user.role, user.assumed === true);
    if (!kind) throw new ForbiddenException('Your role cannot open scratch cards.');
    if (kind !== 'SALES') return { kind, clientId, userId: user.sub, role: user.role, sales: null };
    const su = await db.salesUser.findFirst({
      where: { userId: user.sub, clientId, deletedAt: null },
      select: { id: true, employeeCode: true, user: { select: { name: true } }, hierarchyLevel: { select: { code: true, name: true } } },
    });
    if (!su) {
      throw new ForbiddenException('Your sales-team profile was not found in this brand — ask your admin to add you to the hierarchy.');
    }
    const edges = await loadSalesHierarchy(db, clientId);
    const team = descendantSalesUserIds(su.id, edges, { includeDeleted: true });
    const liveBelow = descendantSalesUserIds(su.id, edges);
    liveBelow.delete(su.id);
    return {
      kind,
      clientId,
      userId: user.sub,
      role: user.role,
      sales: {
        id: su.id,
        name: su.user?.name ?? '',
        employeeCode: su.employeeCode,
        levelCode: su.hierarchyLevel?.code ?? null,
        levelName: su.hierarchyLevel?.name ?? null,
        edges,
        team,
        liveBelow,
      },
    };
  }

  /** Shared with the 1b history / unclaimed reports (scratch-history.service.ts). */
  async campaign(clientId: string, campaignId: string): Promise<CampaignRow> {
    const c = await this.prisma.scratchCampaign.findFirst({ where: { id: campaignId, clientId }, select: CAMPAIGN_SELECT });
    if (!c) throw new NotFoundException('Campaign not found.');
    return c;
  }

  async features(clientId: string): Promise<unknown> {
    const row = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true, status: true } });
    return row && row.status !== 'INACTIVE' ? row.features : {};
  }

  static liveOf(state: CampaignLiveState) {
    return { liveState: state, live: state === 'LIVE', closedReason: state === 'LIVE' ? null : CAMPAIGN_LIVE_MESSAGES[state] };
  }

  // ── GET /scratch/me ─────────────────────────────────────────────────────────────────────────────

  async me(user: JwtPayload) {
    const v = await this.viewer(user);
    const features = await this.features(v.clientId);
    const campaigns = await this.prisma.scratchCampaign.findMany({
      where: { clientId: v.clientId },
      orderBy: [{ startsAt: 'desc' }],
      select: { ...CAMPAIGN_SELECT, clubs: { select: { id: true, name: true, sortOrder: true }, orderBy: { sortOrder: 'asc' } } },
    });
    const held = v.sales
      ? await this.prisma.scratchCard.groupBy({
          by: ['campaignId', 'clubId'],
          where: { clientId: v.clientId, status: 'HELD', holderSalesUserId: v.sales.id },
          _count: { _all: true },
        })
      : [];
    const heldOf = (campaignId: string, clubId: string) => held.find((h) => h.campaignId === campaignId && h.clubId === clubId)?._count._all ?? 0;
    const hasTeam = v.sales ? v.sales.team.size > 1 : false;
    return {
      role: v.role,
      kind: v.kind,
      readOnly: v.kind === 'MIS',
      seesAmounts: seesAmounts(v.kind),
      canExport: canExport(v.kind, v.sales?.levelCode),
      sales: v.sales
        ? {
            salesUserId: v.sales.id,
            name: v.sales.name,
            employeeCode: v.sales.employeeCode,
            levelCode: v.sales.levelCode,
            levelName: v.sales.levelName,
            hasTeam,
            teamSize: v.sales.liveBelow.size,
          }
        : null,
      nav: navFor(v.kind, { hasTeam, canExport: canExport(v.kind, v.sales?.levelCode) }),
      campaigns: campaigns.map((c) => ({
        id: c.id,
        name: c.name,
        code: c.code,
        startsAt: c.startsAt,
        endsAt: c.endsAt,
        ...ScratchReportsService.liveOf(campaignLiveState(c, features)),
        clubs: c.clubs.map((k) => ({ id: k.id, name: k.name, sortOrder: k.sortOrder, ...(v.sales ? { held: heldOf(c.id, k.id) } : {}) })),
      })),
    };
  }

  // ── scope + filters ─────────────────────────────────────────────────────────────────────────────

  private scope(v: ScratchViewer, asked: string | undefined) {
    try {
      return resolveScope(v.kind, asked, v.sales ? { me: v.sales.id, team: v.sales.team } : null);
    } catch (e) {
      if (e instanceof ScopeError) throw new ForbiddenException(e.message);
      throw e;
    }
  }

  /**
   * Self-dealing flags (rules: risk-flags.ts). HO / Gifsy / MIS only. Rep clustering must see ALL of a rep's outlets
   * in the campaign whatever the screen filters are, so the input is every redemption of the campaign — or, for a page
   * of rows, every redemption of the reps on that page (identical flags for those rows, a fraction of the read).
   */
  private async riskMap(clientId: string, campaignId: string, onlyReps?: string[]): Promise<Map<string, RiskFlag[]>> {
    if (onlyReps && onlyReps.length === 0) return new Map();
    const [reds, staff] = await Promise.all([
      this.prisma.scratchRedemption.findMany({
        where: { clientId, campaignId, ...(onlyReps ? { redeemedBySalesUserId: { in: onlyReps } } : {}) },
        select: {
          id: true,
          redeemedBySalesUserId: true,
          outletId: true,
          outletMobile: true,
          upiIdSnapshot: true,
          outlet: { select: { inList: true, upiId: true } },
        },
      }),
      // ANY staff user of the client — active, inactive or removed (the refusal at redeem time covers ACTIVE only).
      this.prisma.user.findMany({
        where: { clientId, role: { in: SCRATCH_STAFF_ROLES as unknown as UserRole[] } },
        select: { phone: true, name: true, status: true, deletedAt: true },
      }),
    ]);
    return computeRiskFlags(
      reds.map((r) => ({
        id: r.id,
        salesUserId: r.redeemedBySalesUserId,
        outletId: r.outletId,
        inList: r.outlet.inList,
        outletMobile: r.outletMobile,
        upi: r.upiIdSnapshot ?? r.outlet.upiId,
      })),
      staff.map((u) => ({ phone: u.phone, name: u.name, active: u.status === 'ACTIVE' && u.deletedAt == null })),
    );
  }

  /**
   * `missingLinkIsProblem` (the unclaimed list, audit 2026-12-02): a channel with NO link message at all also counts as
   * "not delivered" — the same rule as the red rows there (history.rules `unclaimedDeliveryProblem`).
   */
  async where(v: ScratchViewer, campaignId: string, q: ScratchRedemptionFiltersDto, opts: { missingLinkIsProblem?: boolean } = {}) {
    const { scope, salesUserIds } = this.scope(v, q.scope);
    // Loaded here only for the `flagged` filter; otherwise the list / export load it for their own rows (riskFor).
    const risk = v.kind !== 'SALES' && q.flagged === 'true' ? await this.riskMap(v.clientId, campaignId) : null;
    const and: Prisma.ScratchRedemptionWhereInput[] = [{ clientId: v.clientId, campaignId }];
    if (salesUserIds) and.push({ redeemedBySalesUserId: { in: salesUserIds } });
    if (q.redeemedBy) {
      if (salesUserIds && !salesUserIds.includes(q.redeemedBy)) {
        throw new ForbiddenException('That person is not in your team — you can only see redemptions by you and the people below you.');
      }
      and.push({ redeemedBySalesUserId: q.redeemedBy });
    }
    if (q.progress) {
      const list = q.progress.split(',');
      const bad = list.filter((p) => !SCRATCH_PROGRESS_VALUES.includes(p));
      if (bad.length) throw new BadRequestException(`Unknown progress value(s): ${bad.join(', ')}.`);
      and.push({ outletProgress: { in: list as ScratchOutletProgress[] } });
    }
    if (q.clubId) and.push({ clubId: q.clubId });
    const range = istDayRangeFilter(q.from, q.to);
    if (range) and.push({ createdAt: range });
    const text = q.q?.trim();
    if (text) {
      and.push({
        OR: [
          { ref: { contains: text, mode: 'insensitive' } },
          { outlet: { outletCode: { contains: text, mode: 'insensitive' } } },
          { outlet: { name: { contains: text, mode: 'insensitive' } } },
        ],
      });
    }
    if (q.inList) and.push({ outlet: { inList: q.inList === 'true' } });
    if (q.delivery === 'problem') and.push({ id: { in: await this.problemRedemptionIds(v.clientId, campaignId, opts.missingLinkIsProblem === true) } });
    if (q.flagged === 'true') {
      if (!risk) throw new ForbiddenException('Flagged redemptions are shown to head office, Gifsy and MIS only.');
      and.push({ id: { in: [...risk.keys()] } });
    }
    return { scope, salesUserIds, risk, where: { AND: and } as Prisma.ScratchRedemptionWhereInput };
  }

  /**
   * Redemptions whose CURRENT link failed, was never sent, was accepted but reported NOT delivered (delivery receipt
   * FAILED — or already persisted as FAILED on the scratch row, §10A), or has had NO delivery report for 24 h on a
   * channel (latest LINK/LINK_RESEND per channel). Same rules as reports.rules `deliveryOf`. Receipt joined
   * tenant-scoped.
   */
  private async problemRedemptionIds(clientId: string, campaignId: string, missingLinkIsProblem = false): Promise<string[]> {
    const now = Date.now();
    const cutoff = new Date(now - SCRATCH_NEVER_SENT_AFTER_MS);
    const noReportCutoff = new Date(now - SCRATCH_NO_REPORT_AFTER_MS);
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT t."redemptionId" AS id FROM (
        SELECT DISTINCT ON (m."redemptionId", m.channel) m."redemptionId", m.status::text AS status, m."createdAt",
          COALESCE(m."sentAt", m."createdAt") AS "sentOrCreatedAt", d.status::text AS "receiptStatus"
        FROM scratch_messages m
        LEFT JOIN message_delivery_receipts d ON d.id = m."receiptId" AND d."clientId" = ${clientId}
        WHERE m."clientId" = ${clientId} AND m."campaignId" = ${campaignId} AND m."redemptionId" IS NOT NULL
          AND m.kind::text IN ('LINK', 'LINK_RESEND')
        ORDER BY m."redemptionId", m.channel, m."createdAt" DESC
      ) t
      WHERE t.status IN ('FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT') OR (t.status = 'QUEUED' AND t."createdAt" < ${cutoff})
        OR (t.status = 'SENT' AND t."receiptStatus" = 'FAILED')
        OR (t.status = 'SENT' AND t."receiptStatus" IN ('QUEUED', 'SENT') AND t."sentOrCreatedAt" <= ${noReportCutoff})`;
    const ids = new Set(rows.map((r) => r.id));
    if (missingLinkIsProblem) {
      // A redemption with no LINK / LINK_RESEND message on WhatsApp or on SMS (shown as "never sent" on that channel).
      const missing = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT r.id FROM scratch_redemptions r
        WHERE r."clientId" = ${clientId} AND r."campaignId" = ${campaignId}
          AND (
            NOT EXISTS (SELECT 1 FROM scratch_messages m WHERE m."clientId" = ${clientId} AND m."redemptionId" = r.id
                          AND m.channel::text = 'WHATSAPP' AND m.kind::text IN ('LINK', 'LINK_RESEND'))
            OR NOT EXISTS (SELECT 1 FROM scratch_messages m WHERE m."clientId" = ${clientId} AND m."redemptionId" = r.id
                          AND m.channel::text = 'SMS' AND m.kind::text IN ('LINK', 'LINK_RESEND'))
          )`;
      for (const m of missing) ids.add(m.id);
    }
    return [...ids];
  }

  /** Flags for these rows: null for SALES (never shown); reuse the campaign-wide map when the filter already loaded it. */
  private async riskFor(v: ScratchViewer, campaignId: string, rows: RowIn[], loaded: Map<string, RiskFlag[]> | null) {
    if (v.kind === 'SALES') return null;
    if (loaded) return loaded;
    return this.riskMap(v.clientId, campaignId, [...new Set(rows.map((r) => r.redeemedBySalesUser.id))]);
  }

  /**
   * Delivery receipts of every message on these rows — one batched, tenant-scoped read (no N+1). A terminal FAILED
   * receipt on a row still stored as SENT is then persisted onto the scratch row (§10A — survives receipt retention):
   * at most one guarded updateMany per distinct reason, AFTER the reads and before the response is built (the export
   * is built in memory, not streamed, so nothing half-written is ever sent). The response itself comes from the
   * receipt either way, so it is identical whether or not the write lands.
   */
  async receiptsFor(clientId: string, rows: RowIn[]): Promise<Map<string, ScratchReceiptState>> {
    const messages = rows.flatMap((r) => r.messages);
    const receipts = await loadReceiptStates(this.prisma, clientId, messages.map((m) => m.receiptId));
    await persistDeliveryFailures(this.prisma, clientId, messages, receipts);
    return receipts;
  }

  toRow(
    r: RowIn,
    v: ScratchViewer,
    state: CampaignLiveState,
    now: number,
    risk: Map<string, RiskFlag[]> | null,
    receipts: Map<string, ScratchReceiptState>,
  ) {
    const masked = maskCards(r.cards, seesAmounts(v.kind));
    const delivery = deliveryOf(r.messages, now, receipts);
    let resendBlockedReason: string | null = null;
    if (v.kind === 'MIS') resendBlockedReason = 'View only — MIS users cannot send links.';
    else if (r.outletProgress === 'SCRATCHED') resendBlockedReason = 'The outlet has scratched every card — no new link is needed.';
    else if (state !== 'LIVE') resendBlockedReason = `${CAMPAIGN_LIVE_MESSAGES[state]} Links can no longer be sent.`;
    const by = r.redeemedBySalesUser;
    return {
      id: r.id,
      ref: r.ref,
      createdAt: r.createdAt,
      outletCode: r.outlet.outletCode,
      outletName: r.outlet.name,
      inList: r.outlet.inList,
      // Owner decision 2026-11-30 (plan §2): staff screens + exports show the outlet mobile IN FULL to every staff
      // role. (The PUBLIC outlet page keeps masking — that is a different path.)
      outletMobile: r.outletMobile,
      club: r.club,
      cardCount: r.cardCount,
      casesBefore: centsToCases(toCents(r.casesBefore)),
      casesAfter: centsToCases(toCents(r.casesAfter)),
      outletProgress: r.outletProgress,
      firstOpenedAt: r.firstOpenedAt,
      upiCaptured: r.upiCapturedAt != null,
      scratchCompletedAt: r.scratchCompletedAt,
      linkIssuedAt: r.linkIssuedAt,
      linkSendCount: r.linkSendCount,
      zoneKey: r.zoneKey,
      redeemedBy: {
        id: by.id,
        name: by.user?.name ?? 'Unknown person',
        employeeCode: by.employeeCode,
        levelCode: by.hierarchyLevel?.code ?? null,
        removed: by.deletedAt != null,
      },
      cards: masked.cards,
      totalAmountPaise: masked.totalAmountPaise,
      revealedAmountPaise: masked.revealedAmountPaise,
      delivery,
      deliveryProblem: delivery.some((d) => d.problem),
      canResend: resendBlockedReason === null,
      resendBlockedReason,
      canRotateLink: v.kind === 'GIFSY' && resendBlockedReason === null,
      /** Self-dealing flags (risk-flags.ts) — null for SALES (never shown to them); [] = nothing flagged. */
      flags: risk ? (risk.get(r.id) ?? []) : null,
    };
  }

  // ── GET /scratch/campaigns/:id/redemptions ──────────────────────────────────────────────────────

  async redemptions(user: JwtPayload, campaignId: string, q: ScratchRedemptionListQueryDto) {
    const v = await this.viewer(user);
    const c = await this.campaign(v.clientId, campaignId);
    const state = campaignLiveState(c, await this.features(v.clientId));
    const { scope, where, risk } = await this.where(v, campaignId, q);
    const limit = q.limit ?? 25;
    if (q.cursor) {
      const anchor = await this.prisma.scratchRedemption.findFirst({ where: { id: q.cursor, clientId: v.clientId, campaignId }, select: { id: true } });
      if (!anchor) throw new BadRequestException('The page marker is no longer valid — reload the list.');
    }
    const [rows, total] = await Promise.all([
      this.prisma.scratchRedemption.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        select: ROW_SELECT,
      }),
      this.prisma.scratchRedemption.count({ where }),
    ]);
    const page = rows.slice(0, limit);
    const now = Date.now();
    const flags = await this.riskFor(v, campaignId, page, risk);
    const receipts = await this.receiptsFor(v.clientId, page);
    const zoneLabel = await this.zoneLabeller(v.clientId, page.map((r) => r.zoneKey));
    return {
      campaign: { id: c.id, name: c.name, code: c.code, ...ScratchReportsService.liveOf(state) },
      scope,
      seesAmounts: seesAmounts(v.kind),
      canExport: canExport(v.kind, v.sales?.levelCode),
      total,
      items: page.map((r) => ({ ...this.toRow(r, v, state, now, flags, receipts), zoneLabel: zoneLabel(r.zoneKey) })),
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    };
  }

  // ── GET /scratch/campaigns/:id/redemptions/export ───────────────────────────────────────────────

  async exportRedemptions(user: JwtPayload, campaignId: string, q: ScratchRedemptionFiltersDto) {
    const v = await this.viewer(user);
    if (!canExport(v.kind, v.sales?.levelCode)) throw new ForbiddenException(exportRefusedMessage(v.clientId));
    const c = await this.campaign(v.clientId, campaignId);
    const state = campaignLiveState(c, await this.features(v.clientId));
    const { scope, where, risk } = await this.where(v, campaignId, q);
    const total = await this.prisma.scratchRedemption.count({ where });
    if (total > SCRATCH_EXPORT_MAX_REDEMPTIONS) {
      throw new UnprocessableEntityException(
        `${total.toLocaleString('en-IN')} redemptions match — the download is limited to ${SCRATCH_EXPORT_MAX_REDEMPTIONS.toLocaleString('en-IN')}. ` +
          'Narrow the dates or filters and download in parts.',
      );
    }
    const rows = await this.prisma.scratchRedemption.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: ROW_SELECT });
    await this.prisma.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'EXPORT',
        entityType: 'ScratchRedemptionExport',
        entityId: campaignId,
        newValues: { redemptions: rows.length, cards: rows.reduce((n, r) => n + r.cards.length, 0) },
        metadata: { clientId: v.clientId, campaignId, scope, filters: { ...q }, role: user.role, amountsMasked: !seesAmounts(v.kind) } as Prisma.InputJsonValue,
      },
    });
    const now = Date.now();
    const flags = await this.riskFor(v, campaignId, rows, risk);
    const receipts = await this.receiptsFor(v.clientId, rows);
    const zoneLabel = await this.zoneLabeller(v.clientId, rows.map((r) => r.zoneKey));
    return {
      campaign: { id: c.id, name: c.name, code: c.code },
      scope,
      seesAmounts: seesAmounts(v.kind),
      generatedAt: new Date(now),
      total: rows.length,
      items: rows.map((r) => ({ ...this.toRow(r, v, state, now, flags, receipts), zoneLabel: zoneLabel(r.zoneKey) })),
    };
  }

  // ── GET /scratch/campaigns/:id/dashboard ────────────────────────────────────────────────────────

  async dashboard(user: JwtPayload, campaignId: string) {
    const v = await this.viewer(user);
    const c = await this.campaign(v.clientId, campaignId);
    const state = campaignLiveState(c, await this.features(v.clientId));
    const clientId = v.clientId;
    const scopeIds = v.sales ? [...v.sales.team] : null;
    const scopeSql = scopeIds ? Prisma.sql`AND r."redeemedBySalesUserId" = ANY(${scopeIds}::text[])` : Prisma.empty;
    const redWhere: Prisma.ScratchRedemptionWhereInput = {
      clientId,
      campaignId,
      ...(scopeIds ? { redeemedBySalesUserId: { in: scopeIds } } : {}),
    };

    const clubs = await this.prisma.scratchClub.findMany({
      where: { clientId, campaignId },
      select: { id: true, name: true, sortOrder: true },
      orderBy: { sortOrder: 'asc' },
    });

    // Cards per club.
    type ClubAgg = Record<string, unknown> & { clubId: string };
    let clubAgg: ClubAgg[];
    if (v.sales) {
      const me = v.sales.id;
      const below = [...v.sales.liveBelow];
      const team = scopeIds!;
      clubAgg = await this.prisma.$queryRaw<ClubAgg[]>`
        SELECT c."clubId" AS "clubId",
          COUNT(*) FILTER (WHERE c.status = 'HELD' AND c."holderSalesUserId" = ${me})::int AS "heldByMe",
          COUNT(*) FILTER (WHERE c.status = 'HELD' AND c."holderSalesUserId" = ANY(${below}::text[]))::int AS "heldByTeam",
          COUNT(*) FILTER (WHERE c.status = 'ISSUED' AND r."redeemedBySalesUserId" = ANY(${team}::text[]))::int AS issued,
          COUNT(*) FILTER (WHERE c."revealedAt" IS NOT NULL AND r."redeemedBySalesUserId" = ANY(${team}::text[]))::int AS revealed,
          COALESCE(SUM(c."amountPaise") FILTER (WHERE c."revealedAt" IS NOT NULL AND r."redeemedBySalesUserId" = ANY(${team}::text[])), 0)::text AS "revealedPaise"
        FROM scratch_cards c LEFT JOIN scratch_redemptions r ON r.id = c."redemptionId"
        WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId}
          AND (c."holderSalesUserId" = ANY(${team}::text[]) OR r."redeemedBySalesUserId" = ANY(${team}::text[]))
        GROUP BY c."clubId"`;
    } else {
      clubAgg = await this.prisma.$queryRaw<ClubAgg[]>`
        SELECT c."clubId" AS "clubId",
          COUNT(*)::int AS created,
          COUNT(*) FILTER (WHERE c.status = 'IN_POOL')::int AS "inPool",
          COUNT(*) FILTER (WHERE c.status = 'HELD')::int AS held,
          COUNT(*) FILTER (WHERE c.status = 'ISSUED')::int AS issued,
          COUNT(*) FILTER (WHERE c."revealedAt" IS NOT NULL)::int AS revealed,
          COALESCE(SUM(c."amountPaise") FILTER (WHERE c.status = 'ISSUED'), 0)::text AS "issuedPaise",
          COALESCE(SUM(c."amountPaise") FILTER (WHERE c."revealedAt" IS NOT NULL), 0)::text AS "revealedPaise"
        FROM scratch_cards c
        WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId}
        GROUP BY c."clubId"`;
    }
    const aggOf = (id: string) => clubAgg.find((a) => a.clubId === id) ?? ({ clubId: id } as ClubAgg);
    const clubRows = clubs.map((k) => {
      const a = aggOf(k.id);
      return v.sales
        ? {
            id: k.id,
            name: k.name,
            created: null,
            inPool: null,
            held: num(a.heldByMe),
            heldByTeam: num(a.heldByTeam),
            issued: num(a.issued),
            revealed: num(a.revealed),
            issuedValuePaise: null,
            revealedValuePaise: String(a.revealedPaise ?? '0'),
          }
        : {
            id: k.id,
            name: k.name,
            created: num(a.created),
            inPool: num(a.inPool),
            held: num(a.held),
            heldByTeam: null,
            issued: num(a.issued),
            revealed: num(a.revealed),
            issuedValuePaise: String(a.issuedPaise ?? '0'),
            revealedValuePaise: String(a.revealedPaise ?? '0'),
          };
    });

    // Redemptions by outlet progress.
    const byProgress = await this.prisma.scratchRedemption.groupBy({
      by: ['outletProgress'],
      where: redWhere,
      _count: { _all: true },
      _sum: { cardCount: true },
    });
    const progress = SCRATCH_PROGRESS_VALUES.map((p) => {
      const g = byProgress.find((b) => b.outletProgress === p);
      return { progress: p, redemptions: g?._count._all ?? 0, cards: g?._sum.cardCount ?? 0 };
    });
    const redemptionsTotal = progress.reduce((n, p) => n + p.redemptions, 0);
    const pendingLinks = progress.filter((p) => p.progress !== 'SCRATCHED').reduce((n, p) => n + p.redemptions, 0);

    // Message counters (latest per redemption × channel × kind group).
    // The delivery receipt (§10A) is LEFT JOINed tenant-scoped in the same query — no per-row read.
    const latest = await this.prisma.$queryRaw<
      {
        id: string;
        kind: string;
        channel: string;
        status: string;
        error: string | null;
        createdAt: Date;
        sentAt: Date | null;
        receiptId: string | null;
        receiptStatus: string | null;
        receiptFailureReason: string | null;
      }[]
    >`
      SELECT DISTINCT ON (m."redemptionId", m.channel, CASE WHEN m.kind::text IN ('LINK', 'LINK_RESEND') THEN 'LINK' ELSE m.kind::text END)
        m.id AS id, m.kind::text AS kind, m.channel::text AS channel, m.status::text AS status, m.error AS error,
        m."createdAt" AS "createdAt", m."sentAt" AS "sentAt",
        m."receiptId" AS "receiptId", d.status::text AS "receiptStatus", d."failureReason" AS "receiptFailureReason"
      FROM scratch_messages m JOIN scratch_redemptions r ON r.id = m."redemptionId"
      LEFT JOIN message_delivery_receipts d ON d.id = m."receiptId" AND d."clientId" = ${clientId}
      WHERE m."clientId" = ${clientId} AND m."campaignId" = ${campaignId} AND r."clientId" = ${clientId} ${scopeSql}
      ORDER BY m."redemptionId", m.channel, CASE WHEN m.kind::text IN ('LINK', 'LINK_RESEND') THEN 'LINK' ELSE m.kind::text END, m."createdAt" DESC`;
    const counts = countMessages(latest);
    // §10A: persist any terminal FAILED receipt onto its scratch row (guarded, tenant-scoped; never throws).
    await persistDeliveryFailures(
      this.prisma,
      clientId,
      latest,
      new Map(
        latest
          .filter((l) => l.receiptId && l.receiptStatus)
          .map((l) => [l.receiptId!, { status: l.receiptStatus!, failureReason: l.receiptFailureReason }] as const),
      ),
    );
    const waitRows = await this.prisma.$queryRaw<
      { pending: number; approved: number; settled: number; paid: number; approvalNotified: boolean; creditedNotified: boolean }[]
    >`
      SELECT
        COUNT(*) FILTER (WHERE c."approvalStatus" = 'PENDING')::int AS pending,
        COUNT(*) FILTER (WHERE c."approvalStatus" = 'APPROVED')::int AS approved,
        COUNT(*) FILTER (WHERE c."approvalStatus" = 'APPROVED' AND c."payoutStatus" IN ('PAID', 'FAILED'))::int AS settled,
        COUNT(*) FILTER (WHERE c."approvalStatus" = 'APPROVED' AND c."payoutStatus" = 'PAID')::int AS paid,
        BOOL_OR(r."approvalNotifiedAt" IS NOT NULL) AS "approvalNotified",
        BOOL_OR(r."creditedNotifiedAt" IS NOT NULL) AS "creditedNotified"
      FROM scratch_redemptions r JOIN scratch_cards c ON c."redemptionId" = r.id AND c."clientId" = ${clientId}
      WHERE r."clientId" = ${clientId} AND r."campaignId" = ${campaignId} ${scopeSql}
      GROUP BY r.id`;
    const waiting = waitingOf(waitRows.map((w) => ({ ...w, pending: num(w.pending), approved: num(w.approved), settled: num(w.settled), paid: num(w.paid) })));
    const otpFailed = v.sales
      ? null
      : await this.prisma.scratchMessage.count({
          where: { clientId, campaignId, kind: 'OTP', status: { in: ['FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT'] } },
        });

    // "Not in list" outlets (D6).
    const [notInListRedemptions, notInListOutlets] = await Promise.all([
      this.prisma.scratchRedemption.count({ where: { ...redWhere, outlet: { inList: false } } }),
      this.prisma.scratchOutlet.count({
        where: { clientId, campaignId, inList: false, redemptions: { some: scopeIds ? { redeemedBySalesUserId: { in: scopeIds } } : {} } },
      }),
    ]);

    // UNZONED + forced off-ratio (HO / Gifsy / MIS only — §3.2, §3.4).
    let zones: null | { unzonedRedemptions: number; unzonedCards: number; forcedOffRatio: number; zoneLevelLabel: string } = null;
    if (!v.sales) {
      const un = await this.prisma.scratchRedemption.aggregate({
        where: { clientId, campaignId, zoneKey: UNZONED },
        _count: { _all: true },
        _sum: { cardCount: true },
      });
      zones = {
        unzonedRedemptions: un._count._all,
        unzonedCards: un._sum.cardCount ?? 0,
        forcedOffRatio: await this.forcedOffRatio(clientId, campaignId),
        // The tenant's name for the ZNM rung (Bajaj calls it "ZH") — copy never hardcodes "ZNM".
        zoneLevelLabel: rungDisplayLabel(clientId, ZONE_LEVEL_CODE),
      };
    }

    // "Needs attention" — self-dealing flags (HO / Gifsy / MIS only; rules in risk-flags.ts, returned as text too).
    let selfDealing: null | { redemptions: number; byRule: Record<RiskFlagCode, number>; rules: readonly string[] } = null;
    if (!v.sales) {
      const risk = await this.riskMap(clientId, campaignId);
      const byRule: Record<RiskFlagCode, number> = { STAFF_MOBILE: 0, STAFF_UPI: 0, REP_MANY_NEW_OUTLETS: 0, REP_SHARED_UPI_NAME: 0 };
      for (const flags of risk.values()) for (const f of flags) byRule[f.code]++;
      selfDealing = { redemptions: risk.size, byRule, rules: SELF_DEALING_RULES };
    }

    // M3 tile — cards held by removed users, inside the caller's scope.
    const removed = await this.allocation.removedHolders(user, campaignId);

    return {
      campaign: { id: c.id, name: c.name, code: c.code, startsAt: c.startsAt, endsAt: c.endsAt, ...ScratchReportsService.liveOf(state) },
      kind: v.kind,
      scope: v.sales ? 'team' : 'all',
      seesAmounts: seesAmounts(v.kind),
      clubs: clubRows,
      redemptions: { total: redemptionsTotal, pendingLinks, byProgress: progress },
      messages: {
        // All kinds (the "Messages to outlets" table) …
        failed: counts.failed,
        deliveryFailed: counts.deliveryFailed,
        neverSent: counts.neverSent,
        sending: counts.sending,
        sent: counts.sent,
        noReport: counts.noReport,
        untracked: counts.untracked,
        reportGone: counts.reportGone,
        delivered: counts.delivered,
        byChannel: counts.byChannel,
        // … and split: the outlet's LINK (Needs attention link cards ↔ `?delivery=problem`) vs the other updates.
        link: counts.link,
        other: counts.other,
        waiting,
        otpFailed,
      },
      notInList: { redemptions: notInListRedemptions, outlets: notInListOutlets },
      zones,
      removedHolders: removed,
      needsAttention: { selfDealing },
    };
  }

  /** Σ "off-ratio draws forced by the pool" (W5 writes it on each redemption's AuditLog, design §3.4). */
  private async forcedOffRatio(clientId: string, campaignId: string): Promise<number> {
    const rows = await this.prisma.$queryRaw<{ n: bigint | number | null }[]>`
      SELECT COALESCE(SUM(("metadata"->>'forcedOffRatio')::int), 0) AS n
      FROM audit_logs
      WHERE "entityType" = 'ScratchRedemption' AND action = 'CREATE'
        AND "metadata"->>'campaignId' = ${campaignId} AND "metadata"->>'clientId' = ${clientId}
        AND ("metadata"->>'forcedOffRatio') ~ '^[0-9]+$'`;
    return num(rows[0]?.n);
  }

  /**
   * Display label per STORED zone key (§3.2): a ZNM id ⇒ "Name · CODE" (vacant ⇒ code), 'UNZONED' ⇒ "No zone", any
   * other key ⇒ shown as-is. One tenant-scoped read of the distinct ZNM ids on the page / export (deleted rows too).
   */
  async zoneLabeller(clientId: string, zoneKeys: string[]): Promise<(zoneKey: string) => string> {
    const ids = [...new Set(zoneKeys.filter((k) => k && k !== UNZONED))];
    const znms = ids.length
      ? ((await this.prisma.salesUser.findMany({ where: { clientId, id: { in: ids } }, select: ZONE_LABEL_SELECT })) as Array<
          ZoneLabelNode & { id: string }
        >)
      : [];
    const byId = new Map(znms.map((z) => [z.id, z]));
    return (zoneKey) => labelForZoneKey(zoneKey, byId);
  }

  // ── GET /scratch/campaigns/:id/zones ────────────────────────────────────────────────────────────

  async zones(user: JwtPayload, campaignId: string) {
    const v = await this.viewer(user);
    if (v.kind === 'SALES') throw new ForbiddenException('The zone list is for head office, Gifsy and MIS.');
    const c = await this.campaign(v.clientId, campaignId);
    // Whole tenant, deleted rows included — the walk goes THROUGH removed managers and a vacant ZNM is still a zone.
    const people = (await this.prisma.salesUser.findMany({
      where: { clientId: v.clientId },
      select: { ...ZONE_WALK_SELECT, ...ZONE_LABEL_SELECT },
    })) as Array<ZoneWalkNode & ZoneLabelNode & { id: string; hierarchyLevel: { code: string; clientId: string } | null }>;
    // A level row of another tenant never counts — exactly like the draw's tenant-scoped recursive query.
    const byId = new Map(people.map((p) => [p.id, tenantScopedWalkNode(p, v.clientId)]));
    /**
     * Effective draw zone (§3.2, owner 2026-12-01): the ZNM at/above the person — the same `zoneWalk` the draw uses.
     * Counted: ACTIVE, not-removed people (managers included — anyone in the hierarchy can hold cards). A person whose
     * reporting chain is BROKEN is listed separately with the broken edge, never lumped into "no ZNM above".
     */
    const counted = people.filter((p) => p.deletedAt == null && p.isActive);
    const users = new Map<string, number>();
    const broken: Array<{ salesUserId: string; person: string; reason: ZoneBreakReason; detail: string }> = [];
    const who = (id: string | null) => {
      const p = id ? byId.get(id) : undefined;
      return p ? zoneLabelOf(p) : null;
    };
    for (const p of counted) {
      const w = zoneWalk(p.id, byId);
      if (w.broken) {
        broken.push({ salesUserId: p.id, person: zoneLabelOf(p), reason: w.broken.reason, detail: describeZoneBreak(w.broken, who) });
        continue;
      }
      users.set(w.key, (users.get(w.key) ?? 0) + 1);
    }
    broken.sort((a, b) => a.person.localeCompare(b.person));
    const draws = await this.prisma.scratchRedemption.groupBy({
      by: ['zoneKey'],
      where: { clientId: v.clientId, campaignId },
      _count: { _all: true },
      _sum: { cardCount: true },
    });
    const keys = new Set<string>([...users.keys(), ...draws.map((d) => d.zoneKey)]);
    const rows = [...keys]
      .map((zoneKey) => {
        const d = draws.find((x) => x.zoneKey === zoneKey);
        return {
          zoneKey,
          zoneLabel: labelForZoneKey(zoneKey, byId),
          salesUsers: users.get(zoneKey) ?? 0,
          redemptions: d?._count._all ?? 0,
          cards: d?._sum.cardCount ?? 0,
        };
      })
      .sort((a, b) => (a.zoneKey === UNZONED ? 1 : b.zoneKey === UNZONED ? -1 : a.zoneLabel.localeCompare(b.zoneLabel)));
    const un = rows.find((r) => r.zoneKey === UNZONED) ?? { zoneKey: UNZONED, salesUsers: 0, redemptions: 0, cards: 0 };
    return {
      campaign: { id: c.id, name: c.name, code: c.code },
      /** The tenant's name for the ZNM rung (Bajaj: "ZH"). */
      zoneLevelLabel: rungDisplayLabel(v.clientId, ZONE_LEVEL_CODE),
      zones: rows.filter((r) => r.zoneKey !== UNZONED),
      /** salesUsers = active people with genuinely no ZNM above; redemptions / cards = everything stored as UNZONED. */
      unzoned: { salesUsers: un.salesUsers, redemptions: un.redemptions, cards: un.cards },
      /** Active people whose reporting chain is broken (loop / missing manager / too deep) — their draws are UNZONED. */
      brokenChains: { total: broken.length, items: broken.slice(0, ScratchReportsService.BROKEN_CHAIN_LIST_MAX), truncated: broken.length > ScratchReportsService.BROKEN_CHAIN_LIST_MAX },
      forcedOffRatio: await this.forcedOffRatio(v.clientId, campaignId),
    };
  }
}
