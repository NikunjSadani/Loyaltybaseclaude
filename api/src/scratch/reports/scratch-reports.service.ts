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
 * Zonal admin (ZTMSE, owner 2026-12-10): a SALES-kind viewer whose "team" is THEMSELVES + their ZONE (the ONE zone rule,
 * sales/zonal.ts `zoneMembers` — the ZNM + everyone below, removed people included), never the NSM's other zones and
 * never another ZTMSE. No zone set ⇒ only themselves. See `viewer`.
 * Self-dealing FLAGS (audit 2026-11-30, risk-flags.ts): HO / Gifsy / MIS only — per row (`flags`), `flagged=true`
 * filter on the list + export, and the dashboard "Needs attention" counts. SALES never receive them (`flags: null`).
 */
import { measureOf } from '../measure';
import { LIVE_REDEMPTION } from '../redemptions-admin/redemption-admin.rules';
import { ForbiddenException, Injectable, NotFoundException, BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, ScratchOutletProgress, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { istDayRangeFilter } from '../../common/ist-date';
import { loadSalesHierarchy, SalesHierarchyNode } from '../../sales/sales-hierarchy.loader';
import { descendantSalesUserIds } from '../../sales/sales-hierarchy-access.helper';
import { isSideLevel, isZonalLevel, loadZonalInfo, ZNM_LEVEL_CODE, ZONAL_LEVEL_CODE, ZoneStatus, zoneMembers } from '../../sales/zonal';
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
import { hasActiveApproverGrant } from '../approvals/approver-grant';
import { hidesTierFor, TIER_HIDDEN_ROLE } from '../tier-visibility';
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
  seesDelivery,
  DELIVERY_REFUSED_MESSAGE,
  viewerKindOf,
  isZonalRole,
  waitingOf,
} from './reports.rules';
import { SCRATCH_PROGRESS_VALUES, ScratchRedemptionFiltersDto, ScratchRedemptionListQueryDto } from './dto/scratch-reports.dto';
import { outletMappingEnabledFrom } from '../outlets/outlet-mapping';
import { dailySeries, dailyWindow, figureReader, Figures, personRows, scratchedTotals, topLevelIds, withRates, zonalTopRows, zoneRows } from './summary-insights';
import { mappedIsrLabels, mappedIsrText } from '../outlets/isr-labels';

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
    /**
     * Set ONLY for the zonal admin (ZTMSE): `team` = me + zoneMembers(znmId, removed included), `liveBelow` = the live
     * zone members. Absent / null for every other viewer.
     */
    zonal?: ScratchZonal | null;
  };
  /**
   * The tier (club) is hidden from this caller — role SALES_ISR on a tenant with "Hide the tier from reps and outlets"
   * ON (scratch/tier-visibility.ts, owner 2026-12-07). Every reply then leaves the club out. Absent = false.
   */
  hideTier?: boolean;
}

/** The zonal admin's zone, as /scratch/me and the screens see it. */
export interface ScratchZonal {
  /** The ZNM position the zone hangs from (null = no zone set). */
  znmId: string | null;
  zoneStatus: ZoneStatus;
  /** The client's name for the side level (Pladis: "ZTMSE"). */
  label: string;
  /** The ZNM, for "Your zone: …" (null when no zone is set or the position is gone). */
  znm: { id: string; name: string; employeeCode: string; removed: boolean } | null;
}

/** The zonal admin's zone holds people the screens can show (a set ZNM, still a ZNM position). Pure. */
export const zoneUsable = (z: Pick<ScratchZonal, 'znmId' | 'zoneStatus'> | null | undefined): boolean =>
  !!z && !!z.znmId && z.zoneStatus !== 'NO_ZONE' && z.zoneStatus !== 'ZNM_INVALID';

export const ZONAL_NO_PROFILE_MESSAGE =
  'Your zonal position was not found in this brand — ask head office to add you on the Employee hierarchy page.';

/** One row per removed holder with every club's cards added up and no club left (tier-hidden callers). Pure. */
export function mergeHolderClubs<R extends { salesUserId: string; count: number; clubId: string; clubName: string }>(rows: R[]): R[] {
  const by = new Map<string, R>();
  for (const r of rows) {
    const prev = by.get(r.salesUserId);
    by.set(r.salesUserId, prev ? { ...prev, count: prev.count + r.count } : { ...r, clubId: '', clubName: '' });
  }
  return [...by.values()];
}

/** Refusal for a club filter / club-only screen asked by a tier-hidden caller. */
export const TIER_HIDDEN_REFUSAL = 'Card tiers are not shown on your login — ask your manager.';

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
  // Only to pick the messages that carried the CURRENT link (deliveryOf / carriesCurrentLink) — never put in a row.
  linkTokenHash: true,
  zoneKey: true,
  // NB: totalAmountPaise is deliberately NOT selected — totals are rebuilt from the masked cards (D1′).
  redeemedBySalesUser: {
    select: { id: true, employeeCode: true, deletedAt: true, user: { select: { name: true } }, hierarchyLevel: { select: { code: true, name: true } } },
  },
  outlet: { select: { outletCode: true, name: true, inList: true, beatName: true, mappedSalesUserId: true } },
  club: { select: { id: true, name: true } },
  cards: { select: { id: true, cardNumber: true, slot: true, amountPaise: true, revealedAt: true, approvalStatus: true, payoutStatus: true } },
  messages: {
    // bodyVarsRef: only its linkTokenHash is read (current-link test) — never put in a row.
    select: { id: true, kind: true, channel: true, status: true, error: true, createdAt: true, sentAt: true, attemptedAt: true, receiptId: true, bodyVarsRef: true },
    orderBy: { createdAt: 'desc' as const },
  },
} satisfies Prisma.ScratchRedemptionSelect;
export type RowIn = Prisma.ScratchRedemptionGetPayload<{ select: typeof ROW_SELECT }> & {
  /**
   * The CURRENT link was handed over by Gifsy ("Get link", a ROTATE link token — no WhatsApp / SMS message carries it).
   * Set by `receiptsFor` (one batched read per page). Rule (audit 2026-12-08, everywhere): a hand-over is NOT a delivery
   * problem — Transactions / Unclaimed say "Link handed over by Gifsy", the filters and counters leave it out.
   */
  linkHandedOver?: boolean;
};

// `settings` only for the campaign's measure (scratch/measure.ts) — never returned as is.
const CAMPAIGN_SELECT = { id: true, name: true, code: true, redemptionOn: true, startsAt: true, endsAt: true, settings: true } as const;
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
    const zonalRole = isZonalRole(user.role);
    const su = await db.salesUser.findFirst({
      where: { userId: user.sub, clientId, deletedAt: null },
      select: { id: true, employeeCode: true, user: { select: { name: true } }, hierarchyLevel: { select: { code: true, name: true } } },
    });
    if (!su) {
      throw new ForbiddenException(
        zonalRole ? ZONAL_NO_PROFILE_MESSAGE : 'Your sales-team profile was not found in this brand — ask your admin to add you to the hierarchy.',
      );
    }
    const hideTier =
      user.role === TIER_HIDDEN_ROLE && hidesTierFor(user.role, (await db.client.findUnique({ where: { id: clientId }, select: { features: true } }))?.features);
    const edges = await loadSalesHierarchy(db, clientId);
    // The zonal admin (role ZONAL_ADMIN, or — defensively — any login sitting on a ZONAL position): its team is its ZONE.
    const zonal = zonalRole || isZonalLevel(su.hierarchyLevel?.code) ? await this.zonalOf(db, clientId, su.id, zonalRole) : null;
    let team: Set<string>;
    let liveBelow: Set<string>;
    if (zonal) {
      const sideIds = await this.sideLevelIds(db, clientId);
      const zone = zoneUsable(zonal) ? zonal.znmId : null;
      // loadZonalInfo only hands out a usable znmId when that position IS a ZNM (else NO_ZONE / ZNM_INVALID), so the
      // root reads as 'ZNM'; side-level people read as 'ZONAL' (never members, never walked through).
      const levelCodeOf = (id: string) => (id === zone ? ZNM_LEVEL_CODE : sideIds.has(id) ? ZONAL_LEVEL_CODE : null);
      // THE zone rule (sales/zonal.ts) — never a side-level person (another ZTMSE), never outside the ZNM's subtree.
      team = new Set([su.id, ...[...zoneMembers(zone, edges, { includeDeleted: true, levelCodeOf })].filter((id) => !sideIds.has(id))]);
      liveBelow = new Set([...zoneMembers(zone, edges, { levelCodeOf })].filter((id) => !sideIds.has(id)));
      liveBelow.delete(su.id);
    } else {
      team = descendantSalesUserIds(su.id, edges, { includeDeleted: true });
      liveBelow = descendantSalesUserIds(su.id, edges);
      liveBelow.delete(su.id);
    }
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
        ...(zonal ? { zonal } : {}),
      },
      hideTier,
    };
  }

  /** Every side-level (ZONAL) position of the tenant, removed included — kept out of every zone (one indexed read). */
  private async sideLevelIds(db: Db, clientId: string): Promise<Set<string>> {
    const rows = await db.salesUser.findMany({ where: { clientId, hierarchyLevel: { code: ZONAL_LEVEL_CODE } }, select: { id: true } });
    return new Set((Array.isArray(rows) ? rows : []).map((r) => r.id));
  }

  /**
   * The zonal admin's zone (sales/zonal.ts loadZonalInfo) + the ZNM's name for "Your zone: …". A ZONAL_ADMIN login
   * whose position is not a zonal position is refused (never falls back to a downline scope).
   */
  private async zonalOf(db: Db, clientId: string, salesUserId: string, zonalRole: boolean): Promise<ScratchZonal | null> {
    const info = await loadZonalInfo(db, clientId, salesUserId);
    if (!info) {
      if (zonalRole) throw new ForbiddenException(ZONAL_NO_PROFILE_MESSAGE);
      return null;
    }
    const znm = info.znmSalesUserId
      ? await db.salesUser.findFirst({
          where: { id: info.znmSalesUserId, clientId },
          select: { id: true, employeeCode: true, deletedAt: true, user: { select: { name: true } } },
        })
      : null;
    return {
      znmId: info.znmSalesUserId,
      zoneStatus: info.zoneStatus,
      label: info.label,
      znm: znm ? { id: znm.id, name: znm.user?.name ?? '', employeeCode: znm.employeeCode, removed: znm.deletedAt != null } : null,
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
    // Owner 2026-12-07: an MIS user head office allowed to approve also gets Approvals (the same check the approvals API makes).
    const canApprove = v.kind === 'MIS' ? await hasActiveApproverGrant(this.prisma, v.clientId, v.userId) : false;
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
            // The zonal admin only (additive): its zone — "Your zone: …" / "Zone not set — ask head office".
            ...(v.sales.zonal ? { zonal: v.sales.zonal } : {}),
          }
        : null,
      // Tier hidden (SALES_ISR + switch ON): no Allocate / Card history — both are built on clubs.
      nav: {
        ...navFor(v.kind, { hasTeam, canExport: canExport(v.kind, v.sales?.levelCode), canApprove, zonal: !!v.sales?.zonal }),
        ...(v.hideTier ? { allocate: false, cardHistory: false } : {}),
      },
      /** true ⇒ every campaign's `clubs` is empty and no club appears anywhere for this caller (owner 2026-12-07). */
      tierHidden: v.hideTier === true,
      campaigns: campaigns.map((c) => ({
        id: c.id,
        name: c.name,
        code: c.code,
        startsAt: c.startsAt,
        endsAt: c.endsAt,
        /** How this campaign's casesBefore / casesAfter read (scratch/measure.ts): CASES or VALUE_INR (₹). */
        measure: measureOf(c.settings),
        ...ScratchReportsService.liveOf(campaignLiveState(c, features)),
        clubs: v.hideTier ? [] : c.clubs.map((k) => ({ id: k.id, name: k.name, sortOrder: k.sortOrder, ...(v.sales ? { held: heldOf(c.id, k.id) } : {}) })),
        ...(v.sales ? { cardsInHand: c.clubs.reduce((n, k) => n + heldOf(c.id, k.id), 0) } : {}),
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
        where: { clientId, campaignId, ...LIVE_REDEMPTION, ...(onlyReps ? { redeemedBySalesUserId: { in: onlyReps } } : {}) },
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
   * `linkNotReached` (the unclaimed list — owner 2026-12-07): "link not delivered" = NO channel carried the current
   * link successfully (a redemption reached on WhatsApp OR SMS is fine; a channel skipped on purpose by a
   * single-channel resend is not a problem) — the same rule as the rows there (history.rules
   * `unclaimedDeliveryProblem`). Without it (Transactions): any channel of the current link with a problem.
   * `delivery=problem` is refused for SALES (owner 2026-12-07: no delivery status for the sales team).
   */
  async where(v: ScratchViewer, campaignId: string, q: ScratchRedemptionFiltersDto, opts: { linkNotReached?: boolean } = {}) {
    const { scope, salesUserIds } = this.scope(v, q.scope);
    // Loaded here only for the `flagged` filter; otherwise the list / export load it for their own rows (riskFor).
    const risk = v.kind !== 'SALES' && q.flagged === 'true' ? await this.riskMap(v.clientId, campaignId) : null;
    // A redemption Gifsy deleted (soft delete, redemptions-admin) is never listed, counted or exported.
    const and: Prisma.ScratchRedemptionWhereInput[] = [{ clientId: v.clientId, campaignId, ...LIVE_REDEMPTION }];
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
    if (q.clubId) {
      if (v.hideTier) throw new ForbiddenException(TIER_HIDDEN_REFUSAL);
      and.push({ clubId: q.clubId });
    }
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
    if (q.delivery === 'problem') {
      if (!seesDelivery(v.kind)) throw new ForbiddenException(DELIVERY_REFUSED_MESSAGE);
      and.push({
        id: { in: opts.linkNotReached ? await this.linkNotReachedIds(v.clientId, campaignId) : await this.problemRedemptionIds(v.clientId, campaignId) },
      });
    }
    if (q.flagged === 'true') {
      if (!risk) throw new ForbiddenException('Flagged redemptions are shown to head office, Gifsy and MIS only.');
      and.push({ id: { in: [...risk.keys()] } });
    }
    return { scope, salesUserIds, risk, where: { AND: and } as Prisma.ScratchRedemptionWhereInput };
  }

  /**
   * Redemptions whose CURRENT link failed, was never sent, was accepted but reported NOT delivered (delivery receipt
   * FAILED — or already persisted as FAILED on the scratch row, §10A), or has had NO delivery report for 24 h on a
   * channel (latest LINK/LINK_RESEND per channel that carried the CURRENT link — its bodyVarsRef.linkTokenHash is the
   * redemption's linkTokenHash). Same rules as reports.rules `deliveryOf`. Receipt joined tenant-scoped.
   */
  private async problemRedemptionIds(clientId: string, campaignId: string): Promise<string[]> {
    const now = Date.now();
    const cutoff = new Date(now - SCRATCH_NEVER_SENT_AFTER_MS);
    const noReportCutoff = new Date(now - SCRATCH_NO_REPORT_AFTER_MS);
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT t."redemptionId" AS id FROM (
        SELECT DISTINCT ON (m."redemptionId", m.channel) m."redemptionId", m.status::text AS status, m."createdAt",
          COALESCE(m."sentAt", m."createdAt") AS "sentOrCreatedAt", d.status::text AS "receiptStatus"
        FROM scratch_messages m
        JOIN scratch_redemptions r ON r.id = m."redemptionId" AND r."clientId" = ${clientId} AND r."deletedAt" IS NULL
        LEFT JOIN message_delivery_receipts d ON d.id = m."receiptId" AND d."clientId" = ${clientId}
        WHERE m."clientId" = ${clientId} AND m."campaignId" = ${campaignId} AND m."redemptionId" IS NOT NULL
          AND m.kind::text IN ('LINK', 'LINK_RESEND')
          AND m."bodyVarsRef"->>'linkTokenHash' = r."linkTokenHash"
        ORDER BY m."redemptionId", m.channel, m."createdAt" DESC
      ) t
      WHERE t.status IN ('FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT') OR (t.status = 'QUEUED' AND t."createdAt" < ${cutoff})
        OR (t.status = 'SENT' AND t."receiptStatus" = 'FAILED')
        OR (t.status = 'SENT' AND t."receiptStatus" IN ('QUEUED', 'SENT') AND t."sentOrCreatedAt" <= ${noReportCutoff})`;
    return [...new Set(rows.map((r) => r.id))];
  }

  /**
   * Unclaimed "link not delivered" (owner 2026-12-07): redemptions where NO channel's latest current-link message is
   * fine — i.e. every channel that carried the current link has a problem (same conditions as problemRedemptionIds),
   * or no channel carried it at all (never sent / Gifsy hand-over). Reached on WhatsApp OR SMS ⇒ not listed.
   */
  private async linkNotReachedIds(clientId: string, campaignId: string): Promise<string[]> {
    const now = Date.now();
    const cutoff = new Date(now - SCRATCH_NEVER_SENT_AFTER_MS);
    const noReportCutoff = new Date(now - SCRATCH_NO_REPORT_AFTER_MS);
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM scratch_redemptions r
      WHERE r."clientId" = ${clientId} AND r."campaignId" = ${campaignId} AND r."deletedAt" IS NULL
        -- a link Gifsy handed over by hand ("Get link") is not a delivery problem (audit 2026-12-08)
        AND NOT EXISTS (SELECT 1 FROM scratch_link_tokens h WHERE h."clientId" = ${clientId} AND h.hash = r."linkTokenHash" AND h.source = 'ROTATE')
        AND NOT EXISTS (
          SELECT 1 FROM (
            SELECT DISTINCT ON (m.channel) m.status::text AS status, m."createdAt",
              COALESCE(m."sentAt", m."createdAt") AS "sentOrCreatedAt", d.status::text AS "receiptStatus"
            FROM scratch_messages m
            LEFT JOIN message_delivery_receipts d ON d.id = m."receiptId" AND d."clientId" = ${clientId}
            WHERE m."clientId" = ${clientId} AND m."redemptionId" = r.id
              AND m.kind::text IN ('LINK', 'LINK_RESEND')
              AND m."bodyVarsRef"->>'linkTokenHash' = r."linkTokenHash"
            ORDER BY m.channel, m."createdAt" DESC
          ) t
          WHERE NOT COALESCE(
            t.status IN ('FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT') OR (t.status = 'QUEUED' AND t."createdAt" < ${cutoff})
              OR (t.status = 'SENT' AND t."receiptStatus" = 'FAILED')
              OR (t.status = 'SENT' AND t."receiptStatus" IN ('QUEUED', 'SENT') AND t."sentOrCreatedAt" <= ${noReportCutoff}),
            false)
        )`;
    return rows.map((r) => r.id);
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
    // Also marks rows whose current link Gifsy handed over by hand (no message carries it) — see RowIn.linkHandedOver.
    const hashes = rows.map((r) => r.linkTokenHash).filter(Boolean);
    if (hashes.length) {
      const rotated = await this.prisma.scratchLinkToken.findMany({ where: { clientId, hash: { in: hashes }, source: 'ROTATE' }, select: { hash: true } });
      const set = new Set(rotated.map((t) => t.hash));
      for (const r of rows) r.linkHandedOver = set.has(r.linkTokenHash);
    }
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
    /** "Outlet beats + ISR mapping" ON: mapped-ISR labels (mappedIsrLabels) ⇒ the row gets beatName + mappedIsr. Off: null. */
    isrLabels: ReadonlyMap<string, string> | null = null,
  ) {
    const masked = maskCards(r.cards, seesAmounts(v.kind));
    // SALES never get delivery (owner 2026-12-07) — null, like `flags`; HO / Gifsy / MIS get it per channel.
    const delivery = seesDelivery(v.kind) ? deliveryOf(r.messages, now, receipts, r.linkTokenHash) : null;
    let resendBlockedReason: string | null = null;
    if (v.kind === 'MIS') resendBlockedReason = 'View only — MIS users cannot send links.';
    // The zonal admin sees its zone's links but never sends them (the resend endpoint does not admit it either).
    else if (v.sales?.zonal) resendBlockedReason = `View only — a ${v.sales.zonal.label} cannot send links. Ask the rep who redeemed.`;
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
      /** null when the tier is hidden from this caller (owner 2026-12-07). */
      club: v.hideTier ? null : r.club,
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
      deliveryProblem: delivery ? delivery.some((d) => d.problem) : null,
      /** The current link was handed over by Gifsy ("Get link") — no message carries it; NOT a delivery problem. */
      linkHandedOver: r.linkHandedOver === true,
      canResend: resendBlockedReason === null,
      resendBlockedReason,
      canRotateLink: v.kind === 'GIFSY' && resendBlockedReason === null,
      /** Self-dealing flags (risk-flags.ts) — null for SALES (never shown to them); [] = nothing flagged. */
      flags: risk ? (risk.get(r.id) ?? []) : null,
      // Switch ON only (owner 2026-12-08): the outlet's beat + mapped ISR ("Name · CODE", "Unmapped" when none).
      ...(isrLabels ? { beatName: r.outlet.beatName ?? null, mappedIsr: mappedIsrText(r.outlet.mappedSalesUserId, isrLabels) } : {}),
    };
  }

  /** Mapping switch ON ⇒ the labels of these rows' mapped ISRs (tenant-scoped); OFF ⇒ null (rows stay as before). */
  async isrLabelsFor(clientId: string, features: unknown, rows: Array<{ outlet: { mappedSalesUserId: string | null } }>): Promise<Map<string, string> | null> {
    if (!outletMappingEnabledFrom(features)) return null;
    return mappedIsrLabels(this.prisma, clientId, rows.map((r) => r.outlet.mappedSalesUserId));
  }

  // ── GET /scratch/campaigns/:id/redemptions ──────────────────────────────────────────────────────

  async redemptions(user: JwtPayload, campaignId: string, q: ScratchRedemptionListQueryDto) {
    const v = await this.viewer(user);
    const c = await this.campaign(v.clientId, campaignId);
    const features = await this.features(v.clientId);
    const state = campaignLiveState(c, features);
    const { scope, where, risk } = await this.where(v, campaignId, q);
    const limit = q.limit ?? 25;
    if (q.cursor) {
      const anchor = await this.prisma.scratchRedemption.findFirst({ where: { id: q.cursor, clientId: v.clientId, campaignId, ...LIVE_REDEMPTION }, select: { id: true } });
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
    const isrLabels = await this.isrLabelsFor(v.clientId, features, page);
    return {
      // `measure`: how every row's casesBefore / casesAfter read (scratch/measure.ts).
      campaign: { id: c.id, name: c.name, code: c.code, measure: measureOf(c.settings), ...ScratchReportsService.liveOf(state) },
      scope,
      seesAmounts: seesAmounts(v.kind),
      canExport: canExport(v.kind, v.sales?.levelCode),
      // "Outlet beats + ISR mapping" ON: rows carry beatName + mappedIsr (present only when ON).
      ...(isrLabels ? { mappingEnabled: true as const } : {}),
      total,
      items: page.map((r) => ({ ...this.toRow(r, v, state, now, flags, receipts, isrLabels), zoneLabel: zoneLabel(r.zoneKey) })),
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    };
  }

  // ── GET /scratch/campaigns/:id/redemptions/export ───────────────────────────────────────────────

  async exportRedemptions(user: JwtPayload, campaignId: string, q: ScratchRedemptionFiltersDto) {
    const v = await this.viewer(user);
    if (!canExport(v.kind, v.sales?.levelCode)) throw new ForbiddenException(exportRefusedMessage(v.clientId));
    const c = await this.campaign(v.clientId, campaignId);
    const features = await this.features(v.clientId);
    const state = campaignLiveState(c, features);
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
    const isrLabels = await this.isrLabelsFor(v.clientId, features, rows);
    return {
      // `measure`: the casesBefore / casesAfter columns are "Cases before / after" (CASES) or "Purchase value before /
      // after (₹)" (VALUE_INR) — scratch/measure.ts measureBeforeAfterHeaders.
      campaign: { id: c.id, name: c.name, code: c.code, measure: measureOf(c.settings) },
      scope,
      seesAmounts: seesAmounts(v.kind),
      generatedAt: new Date(now),
      ...(isrLabels ? { mappingEnabled: true as const } : {}),
      total: rows.length,
      items: rows.map((r) => ({ ...this.toRow(r, v, state, now, flags, receipts, isrLabels), zoneLabel: zoneLabel(r.zoneKey) })),
    };
  }

  // ── GET /scratch/campaigns/:id/dashboard ────────────────────────────────────────────────────────

  async dashboard(user: JwtPayload, campaignId: string) {
    const v = await this.viewer(user);
    const c = await this.campaign(v.clientId, campaignId);
    const state = campaignLiveState(c, await this.features(v.clientId));
    const clientId = v.clientId;
    const scopeIds = v.sales ? [...v.sales.team] : null;
    // Every `r` query of the dashboard skips redemptions Gifsy deleted (soft delete, redemptions-admin).
    const scopeSql = scopeIds
      ? Prisma.sql`AND r."deletedAt" IS NULL AND r."redeemedBySalesUserId" = ANY(${scopeIds}::text[])`
      : Prisma.sql`AND r."deletedAt" IS NULL`;
    const redWhere: Prisma.ScratchRedemptionWhereInput = {
      clientId,
      campaignId,
      ...LIVE_REDEMPTION,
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
    const perClub = clubs.map((k) => {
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

    // Tier hidden (SALES_ISR + switch ON): ONE combined row — never a club name or a per-club figure.
    const sumOf = (key: 'held' | 'heldByTeam' | 'issued' | 'revealed') => perClub.reduce((n, r) => n + (r[key] ?? 0), 0);
    const clubRows = v.hideTier
      ? perClub.length === 0
        ? []
        : [
          {
            id: 'ALL',
            created: null,
            inPool: null,
            issuedValuePaise: null,
            name: 'All cards',
            held: sumOf('held'),
            heldByTeam: sumOf('heldByTeam'),
            issued: sumOf('issued'),
            revealed: sumOf('revealed'),
            revealedValuePaise: perClub.reduce((n, r) => n + BigInt(r.revealedValuePaise), 0n).toString(),
          },
        ]
      : perClub;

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

    // Message counters — HO / Gifsy / MIS only. SALES get `messages: null` (owner 2026-12-07: no WhatsApp / SMS
    // delivery status for the sales team), so none of these reads run for them.
    const messages = seesDelivery(v.kind) ? await this.messageCounters(clientId, campaignId, scopeSql) : null;

    // "Not in list" outlets (D6).
    const [notInListRedemptions, notInListOutlets] = await Promise.all([
      this.prisma.scratchRedemption.count({ where: { ...redWhere, outlet: { inList: false } } }),
      this.prisma.scratchOutlet.count({
        where: { clientId, campaignId, inList: false, redemptions: { some: { ...LIVE_REDEMPTION, ...(scopeIds ? { redeemedBySalesUserId: { in: scopeIds } } : {}) } } },
      }),
    ]);

    // UNZONED + forced off-ratio (HO / Gifsy / MIS only — §3.2, §3.4).
    let zones: null | { unzonedRedemptions: number; unzonedCards: number; forcedOffRatio: number; zoneLevelLabel: string } = null;
    if (!v.sales) {
      const un = await this.prisma.scratchRedemption.aggregate({
        where: { clientId, campaignId, zoneKey: UNZONED, ...LIVE_REDEMPTION },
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
    const removedAll = await this.allocation.removedHoldersInternal(user, campaignId);
    // Tier hidden: the removed-holders tile keeps its counts but loses every club — ONE row per holder, clubs merged.
    const removed = v.hideTier ? { ...removedAll, byClub: [], rows: mergeHolderClubs(removedAll.rows) } : removedAll;

    // Rates, per-person / per-zone tables, chart series (owner 2026-12-09) — counts only (summary-insights.ts).
    const insights = await this.insights(v, c, clubs, scopeSql);

    return {
      campaign: { id: c.id, name: c.name, code: c.code, startsAt: c.startsAt, endsAt: c.endsAt, ...ScratchReportsService.liveOf(state) },
      kind: v.kind,
      scope: v.sales ? 'team' : 'all',
      insights,
      seesAmounts: seesAmounts(v.kind),
      clubs: clubRows,
      redemptions: { total: redemptionsTotal, pendingLinks, byProgress: progress },
      messages,
      notInList: { redemptions: notInListRedemptions, outlets: notInListOutlets },
      zones,
      removedHolders: removed,
      needsAttention: { selfDealing },
    };
  }

  /**
   * Summary rates + tables + chart series (owner decision 2026-12-09; definitions in summary-insights.ts). COUNTS ONLY.
   * Per-person figures come from ScratchAllocationService.distributionBalances — the Card Distribution Overview's own
   * `balanceMap` — so Summary and Allocate always agree. Scope:
   *   HO / Gifsy / MIS — brand figures (cards allocated out of the pool), one row per top-of-brand person, zone table
   *                      (by the zone stored on each redemption only — redeemed / scratched / scratched %).
   *   SALES            — their own figures incl. their whole downline (removed people included); one row per DIRECT
   *                      report; a rep with nobody below gets no table. No zone table.
   *   Zonal admin      — headline = the ZNM's figures + its own kept cards; rows = the ZNM's direct reports + "<ZNM> —
   *   (ZTMSE)            own cards" + "You — own cards" (summary-insights `zonalTopRows`). No zone set ⇒ own figures only.
   *   Every table      — a ZTMSE row is its OWN kept cards only (its gifts are already in the ZNM's row), so an NSM's rows
   *                      still add up to the NSM (summary-insights `topLevelIds` ownOnlyOf).
   * Tier hidden (SALES_ISR + switch ON): `clubs: null` — the club chart's data never leaves the server.
   */
  private async insights(v: ScratchViewer, c: CampaignRow, clubs: Array<{ id: string; name: string }>, scopeSql: Prisma.Sql) {
    const clientId = v.clientId;
    const campaignId = c.id;
    const { people, edges, balances } = await this.allocation.distributionBalances(clientId, campaignId);
    const scratchedRaw = await this.prisma.$queryRaw<{ salesUserId: string; clubId: string; zoneKey: string; count: number | bigint }[]>`
      SELECT r."redeemedBySalesUserId" AS "salesUserId", c."clubId" AS "clubId", r."zoneKey" AS "zoneKey", COUNT(*)::int AS count
      FROM scratch_cards c JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
      WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c."revealedAt" IS NOT NULL
      GROUP BY 1, 2, 3`;
    const scratchedRows = scratchedRaw.map((r) => ({ salesUserId: r.salesUserId, clubId: r.clubId, zoneKey: r.zoneKey, count: num(r.count) }));
    const fig = figureReader(balances, scratchedTotals(edges, scratchedRows), scratchedRows);
    const me = v.sales?.id ?? null;
    const zonal = v.sales?.zonal ?? null;
    const zoneZnm = zonal && zoneUsable(zonal) ? zonal.znmId : null;
    const sum = (a: Figures, b: Figures): Figures => ({ received: a.received + b.received, redeemed: a.redeemed + b.redeemed, scratched: a.scratched + b.scratched });
    const scopeOf = (clubId?: string): Figures =>
      !me
        ? fig.brand(clubId)
        : zonal
          ? zoneZnm
            ? sum(fig.person(zoneZnm, clubId), fig.own(me, clubId))
            : fig.own(me, clubId)
          : fig.person(me, clubId);
    // Side-level people (ZTMSE) are own-cards-only rows in every table (their gifts are already in the ZNM's row).
    const sideIds = new Set(people.filter((p) => isSideLevel(p.levelCode)).map((p) => p.id));
    const ownOnlyOf = (id: string) => sideIds.has(id);

    // People table: HO / Gifsy / MIS = top of the brand; a manager = direct reports; a rep (nobody below) = none;
    // the zonal admin = its ZNM's direct reports + the ZNM's / its own kept cards (none when no zone is set).
    const top = zonal
      ? zoneZnm
        ? zonalTopRows(people, zoneZnm, me!, (id) => fig.person(id), (id) => fig.own(id), ownOnlyOf)
        : []
      : topLevelIds(people, me, (id) => fig.person(id), (id) => fig.own(id), ownOnlyOf);
    const peopleTable =
      // A rep (nobody below) gets no table — their own figures are the Rates card; the "You" row is not a reason.
      // The zonal admin with no zone (or nobody in it) likewise.
      (zonal && (!zoneZnm || v.sales!.liveBelow.size === 0)) || (v.sales && v.sales.liveBelow.size === 0 && top.every((r) => r.self))
        ? null
        : { level: me ? ('DIRECT' as const) : ('TOP' as const), rows: personRows(people, top, (id) => fig.person(id), (id) => fig.own(id)) };

    // Zone table — HO / Gifsy / MIS only. ONLY the zone stored on each redemption (as GET …/zones): no hierarchy walk.
    let zoneTable: null | { zoneLevelLabel: string; rows: ReturnType<typeof zoneRows> } = null;
    if (!v.sales) {
      const draws = await this.prisma.scratchRedemption.groupBy({ by: ['zoneKey'], where: { clientId, campaignId, ...LIVE_REDEMPTION }, _sum: { cardCount: true } });
      const redeemedByZone = new Map<string, number>();
      for (const d of draws) redeemedByZone.set(d.zoneKey, (redeemedByZone.get(d.zoneKey) ?? 0) + (d._sum.cardCount ?? 0));
      const scratchedByZone = new Map<string, number>();
      for (const r of scratchedRows) scratchedByZone.set(r.zoneKey, (scratchedByZone.get(r.zoneKey) ?? 0) + r.count);
      const labelOf = await this.zoneLabeller(clientId, [...redeemedByZone.keys(), ...scratchedByZone.keys()]);
      zoneTable = {
        zoneLevelLabel: rungDisplayLabel(clientId, ZONE_LEVEL_CODE),
        rows: zoneRows({ labelOf, redeemedByZone, scratchedByZone, unzonedKey: UNZONED }),
      };
    }

    // Redemptions per IST day — the last 90 days of the campaign up to today / its end, within scope.
    const range = { startsAt: c.startsAt, endsAt: c.endsAt, now: new Date() };
    const window = dailyWindow(range);
    const dayRows = window.from
      ? await this.prisma.$queryRaw<{ day: string; cards: number | bigint; redemptions: number | bigint }[]>`
          SELECT to_char((r."createdAt" + interval '330 minutes')::date, 'YYYY-MM-DD') AS day,
            COALESCE(SUM(r."cardCount"), 0)::int AS cards, COUNT(*)::int AS redemptions
          FROM scratch_redemptions r
          WHERE r."clientId" = ${clientId} AND r."campaignId" = ${campaignId}
            AND r."createdAt" >= ${window.startsAt} AND r."createdAt" < ${window.endsBefore} ${scopeSql}
          GROUP BY 1`
      : [];
    const daily = dailySeries(
      dayRows.map((r) => ({ day: String(r.day), cards: num(r.cards), redemptions: num(r.redemptions) })),
      range,
    );

    return {
      /** BRAND = HO / Gifsy / MIS; TEAM = a manager (them + everyone below); SELF = a rep with nobody below. */
      basis: !v.sales ? ('BRAND' as const) : peopleTable ? ('TEAM' as const) : ('SELF' as const),
      scope: withRates(scopeOf()),
      people: peopleTable,
      zones: zoneTable,
      daily,
      /** null when the tier is hidden from this caller — never a club name or a per-club figure. */
      clubs: v.hideTier ? null : clubs.map((k) => {
        const f = scopeOf(k.id);
        return { id: k.id, name: k.name, allocated: f.received, redeemed: f.redeemed, scratched: f.scratched };
      }),
    };
  }

  /** The dashboard's message counters (HO / Gifsy / MIS only — see dashboard). */
  private async messageCounters(clientId: string, campaignId: string, scopeSql: Prisma.Sql) {
    // Message counters (latest per redemption × channel × kind group). LINK counters are about the CURRENT link only:
    // a link message for an older link (replaced by a resend on the other channel, or a Gifsy hand-over) is skipped,
    // so "link not delivered" cards agree with `?delivery=problem` and the rows (owner 2026-12-07 channel choice).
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
        AND (m.kind::text NOT IN ('LINK', 'LINK_RESEND') OR m."bodyVarsRef"->>'linkTokenHash' = r."linkTokenHash")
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
    return {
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
      otpFailed: await this.prisma.scratchMessage.count({
        where: { clientId, campaignId, kind: 'OTP', status: { in: ['FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT'] } },
      }),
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
      where: { clientId: v.clientId, campaignId, ...LIVE_REDEMPTION },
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
