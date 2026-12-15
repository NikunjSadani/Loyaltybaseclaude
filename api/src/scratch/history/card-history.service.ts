/**
 * Scratch cards — Card History (owner-approved "take old", SCRATCH-OLD-VS-NEW-UI.md §7; old app `CardHistory.tsx`).
 * TENANT-SCOPED: every read carries the JWT `clientId`; the campaign is loaded by (id, clientId). READ-ONLY (GET only,
 * no writes of any kind).
 *
 *   GET /scratch/campaigns/:id/card-history            Cards tab: search cards (card number / person / outlet / ref) +
 *                                                       club + stage filters, keyset paging by card number
 *   GET /scratch/campaigns/:id/card-history/actions    All actions tab (owner decision B): one row per card per action,
 *                                                       newest first, the old columns (card · action · from → to ·
 *                                                       performed by · when); filters action / person / card / club / dates
 *   GET /scratch/campaigns/:id/card-history/:cardId    one card: summary + its whole trail, oldest first
 *
 * Who (old app: gifsy, admin, approver, ztmse, sm, asm, so — not isr/vsr): HO (CLIENT_ADMIN), assumed Gifsy, MIS
 * (read-only — nothing here writes), SALES managers and the zonal admin (ZTMSE — its "team" is its zone, see
 * ScratchReportsService.viewer). A SALES user with nobody below them is refused in plain words; a zonal admin whose
 * zone is not set is told so.
 *
 * SALES scope = cards that ARE or WERE in their team (me + everyone below me, removed reps included — the reports
 * `team`): held by the team now, on the stored path (allocPath), redeemed by the team, or moved by a movement that
 * touched the team. Per card: an ALLOCATE movement is one chain (every hop is every card's), so any hop counts; a
 * RETRIEVE movement stores several hop GROUPS (one per stored path), so only its holder / receiver (true for every card
 * of it) count — never another card's group (audit S1). Owner decision A: once a card leaves the team, SALES see a
 * single "Moved to another team" step (trail) / "With another team" (row) — nothing about the other team; the steps
 * show again if it comes back (card-history.rules.ts `scopeTrail`, `inTeamNow`). The All-actions feed shows SALES only
 * the actions that touch their team, with other people shown as "Outside your team".
 * Masking (D1′ scope, same as reports `maskCards`): SALES never receive an unrevealed amount; HO's approval remark and
 * the payout failure reason are head-office-only. The feed carries no amounts at all.
 *
 * Efficiency: the Cards list is ONE SQL page (+ one count on the first page only) and one batched read of the page's
 * rows; the trail is a fixed number of batched reads. Allocations are found through the (campaignId, clubId) index,
 * team touches through the hop (from / to) indexes. The feed is one UNION ALL of only the parts the action filter
 * needs; EACH part applies tenant + campaign + dates + the keyset cursor and its own `ORDER BY at DESC, k DESC LIMIT
 * n+1`, walking a (campaignId, <time>) index (migration 20261207120000_scratch_card_history_idx), so a page reads at most
 * n+1 rows per part and the outer merge sorts only those. No total count. Payout outcomes come from the payout import's
 * audit rows (found per card through audit_logs (entityType, entityId)); the per-card audit lookup runs only for cards in
 * the payout flow (scratch_cards (campaignId, payoutStatus)).
 */
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { rungDisplayLabel } from '../../common/hierarchy-labels';
import { istDayRangeFilter } from '../../common/ist-date';
import { managerChainOf } from '../../sales/sales-hierarchy-access.helper';
import { CARD_NUMBER_RE } from '../draw/cards.rules';
import { seesAmounts } from '../reports/reports.rules';
import { ScratchReportsService, ScratchViewer, TIER_HIDDEN_REFUSAL, zoneUsable } from '../reports/scratch-reports.service';
import { SCRATCH_SALES_ROLES, SCRATCH_ZONAL_ROLES } from '../scratch.types';
import { isSideLevel } from '../../sales/zonal';
import {
  buildTrail,
  CardStage,
  inTeamNow,
  maskPerson,
  MoveIn,
  OUTSIDE_LABEL,
  PayoutHistoryIn,
  PersonRef,
  RedemptionChangeIn,
  stageOf,
  visibleAmount,
  withManagersNow,
} from './card-history.rules';
import { CARD_ACTION_TYPES, CardActionsQueryDto, CardActionType, CardHistoryQueryDto } from './dto/card-history.dto';

/** Above this many people matching the search text, the search is refused (type more) — never silently cut. */
export const CARD_HISTORY_PEOPLE_MAX = 200;
export const CARD_HISTORY_DEFAULT_LIMIT = 25;
export const CARD_ACTIONS_DEFAULT_LIMIT = 50;

export const LONE_REP_MESSAGE =
  'Card history is for managers and head office — you have nobody below you. Your own redemptions are under Transactions.';
/** The zonal admin (ZTMSE) whose zone is not set — nothing to show until head office picks the ZNM. */
export const ZONE_NOT_SET_MESSAGE =
  'Your zone is not set — ask head office to pick your ZNM on the Employee hierarchy page. Card history shows your zone’s cards once it is set.';
export const CARD_NOT_FOUND_MESSAGE = 'That card is not in this campaign, or it was never with you or your team.';
export const BAD_CURSOR_MESSAGE = 'The page marker is no longer valid — reload the list.';

const PERSON_SELECT = {
  id: true,
  userId: true,
  employeeCode: true,
  deletedAt: true,
  user: { select: { name: true } },
  hierarchyLevel: { select: { code: true, name: true } },
} satisfies Prisma.SalesUserSelect;
type PersonRow = Prisma.SalesUserGetPayload<{ select: typeof PERSON_SELECT }>;

const ROW_SELECT = {
  id: true,
  cardNumber: true,
  status: true,
  amountPaise: true,
  revealedAt: true,
  approvalStatus: true,
  payoutStatus: true,
  createdAt: true,
  updatedAt: true,
  holderSalesUserId: true,
  club: { select: { id: true, name: true } },
  holder: { select: PERSON_SELECT },
  redemption: { select: { ref: true, redeemedBySalesUserId: true, outlet: { select: { outletCode: true, name: true } } } },
} satisfies Prisma.ScratchCardSelect;
type RowIn = Prisma.ScratchCardGetPayload<{ select: typeof ROW_SELECT }>;

const DETAIL_SELECT = {
  ...ROW_SELECT,
  clubId: true,
  approvedAt: true,
  approvedById: true,
  approvalRemark: true,
  approvalSubRemark: true,
  utr: true,
  paidAt: true,
  payoutFailureReason: true,
  payoutUpdatedById: true,
  stockBatch: { select: { createdAt: true, createdById: true, source: true, fileName: true } },
  redemption: {
    select: {
      ref: true,
      createdAt: true,
      redeemedByUserId: true,
      redeemedBySalesUserId: true,
      firstOpenedAt: true,
      upiCapturedAt: true,
      outlet: { select: { outletCode: true, name: true } },
    },
  },
  exportLines: {
    select: { createdAt: true, outcome: true, outcomeAt: true, utr: true, export: { select: { seq: true, createdById: true } } },
    orderBy: { createdAt: 'asc' as const },
  },
} satisfies Prisma.ScratchCardSelect;

/** Stage filters — EXACTLY card-history.rules `stageOf` (checked in the spec). */
const NOT_SETTLED = Prisma.sql`c."payoutStatus" NOT IN ('PAID', 'FAILED')`;
const NOT_DECIDED = Prisma.sql`(c."approvalStatus" IS NULL OR c."approvalStatus" NOT IN ('APPROVED', 'REJECTED'))`;
export const STAGE_SQL: Record<CardStage, Prisma.Sql> = {
  PAID: Prisma.sql`c."payoutStatus" = 'PAID'`,
  PAYMENT_FAILED: Prisma.sql`c."payoutStatus" = 'FAILED'`,
  REJECTED: Prisma.sql`c."approvalStatus" = 'REJECTED' AND ${NOT_SETTLED}`,
  APPROVED: Prisma.sql`c."approvalStatus" = 'APPROVED' AND ${NOT_SETTLED}`,
  SCRATCHED: Prisma.sql`c."revealedAt" IS NOT NULL AND ${NOT_DECIDED} AND ${NOT_SETTLED}`,
  WITH_OUTLET: Prisma.sql`c.status = 'ISSUED' AND c."revealedAt" IS NULL AND ${NOT_DECIDED} AND ${NOT_SETTLED}`,
  HELD: Prisma.sql`c.status = 'HELD' AND c."revealedAt" IS NULL AND ${NOT_DECIDED} AND ${NOT_SETTLED}`,
  IN_POOL: Prisma.sql`c.status = 'IN_POOL' AND c."revealedAt" IS NULL AND ${NOT_DECIDED} AND ${NOT_SETTLED}`,
};

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/** A search that is (the start of) a card number — the people search is skipped (it can never hit the people cap). */
export function looksLikeCardNumber(text: string, cardPrefix: string | null | undefined): boolean {
  const t = text.trim().toUpperCase();
  return CARD_NUMBER_RE.test(t) || (!!cardPrefix && t.startsWith(`${cardPrefix.toUpperCase()}-`));
}

/** Feed keyset cursor: base64url of [ISO time, key]. Pure. */
export function encodeActionsCursor(at: Date, key: string): string {
  return Buffer.from(JSON.stringify([at.toISOString(), key]), 'utf8').toString('base64url');
}
export function decodeActionsCursor(cursor: string): { at: Date; key: string } | null {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string' || typeof v[1] !== 'string') return null;
    const at = new Date(v[0]);
    return Number.isNaN(at.getTime()) ? null : { at, key: v[1] };
  } catch {
    return null;
  }
}

type CampaignRow = { id: string; name: string; code: string; cardPrefix: string };

/** A real calendar day (YYYY-MM-DD that round-trips — 2026-13-01 / 2026-02-31 are refused, audit N6). Pure. */
export function isRealDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const PAYOUT_SOURCES = ['payout-import', 'payout-import:bank-return', 'payout-import:failed-to-paid-correction'];

/** One payout audit row → its history step (audit S1). Pure. */
export function payoutHistoryOf(a: { createdAt: Date; actorId: string | null; oldValues: unknown; newValues: unknown; metadata: unknown }): PayoutHistoryIn | null {
  const m = (a.metadata ?? {}) as Record<string, unknown>;
  const nv = (a.newValues ?? {}) as Record<string, unknown>;
  const ov = (a.oldValues ?? {}) as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === 'string' && x.trim() ? x : null);
  const source = str(m.source);
  if (!source || !PAYOUT_SOURCES.includes(source)) return null;
  const kind: PayoutHistoryIn['kind'] =
    source === 'payout-import:bank-return' ? 'RETURN' : source === 'payout-import:failed-to-paid-correction' ? 'CORRECT' : nv.payoutStatus === 'PAID' ? 'PAY' : 'FAIL';
  return {
    at: a.createdAt,
    kind,
    actorId: a.actorId,
    utr: kind === 'RETURN' ? str(ov.returnedUtr) : kind === 'FAIL' ? null : str(nv.utr),
    paidDay: kind === 'PAY' || kind === 'CORRECT' ? str(nv.paidDay) : null,
    reason: kind === 'CORRECT' ? str(nv.correctionReason) : kind === 'PAY' ? null : str(nv.reason),
    file: str(m.exportCode),
  };
}

/** A From / To cell of the All-actions feed. */
export type ActionParty =
  | { kind: 'PERSON'; person: PersonRef }
  | { kind: 'POOL' }
  | { kind: 'OUTLET'; code: string; name: string | null; ref: string | null }
  | { kind: 'FILE'; file: string }
  | { kind: 'NONE' };

interface ActionSqlRow {
  at: Date;
  k: string;
  type: CardActionType;
  cardId: string;
  cardNumber: string;
  clubId: string;
  fromId: string | null;
  toId: string | null;
  actorId: string | null;
  outletCode: string | null;
  outletName: string | null;
  ref: string | null;
  seq: number | null;
  utr: string | null;
  file: string | null;
  /** REDEMPTION_DELETED / REDEMPTION_EDITED: the Gifsy reason. */
  note?: string | null;
}

@Injectable()
export class ScratchCardHistoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ScratchReportsService,
  ) {}

  // ── shared ──────────────────────────────────────────────────────────────────────────────────────────────

  /** The SALES gate: a rep with nobody below them does not get this screen (old app: not isr / vsr). */
  private refuseLoneRep(v: ScratchViewer): void {
    if (v.sales?.zonal && !zoneUsable(v.sales.zonal)) throw new ForbiddenException(ZONE_NOT_SET_MESSAGE);
    if (v.kind === 'SALES' && (!v.sales || v.sales.team.size <= 1)) throw new ForbiddenException(LONE_REP_MESSAGE);
    // "Hide the tier from reps and outlets" (owner 2026-12-07): card history is built on clubs — a tier-hidden caller
    // (SALES_ISR + switch ON) never reaches it, even with a team below them.
    if (v.hideTier) throw new ForbiddenException(TIER_HIDDEN_REFUSAL);
  }

  private async campaign(clientId: string, campaignId: string): Promise<CampaignRow> {
    const c = await this.prisma.scratchCampaign.findFirst({ where: { id: campaignId, clientId }, select: { id: true, name: true, code: true, cardPrefix: true } });
    if (!c) throw new NotFoundException('Campaign not found.');
    return c;
  }

  private static teamOf(v: ScratchViewer): Set<string> | null {
    return v.kind === 'SALES' ? v.sales!.team : null;
  }

  /** SALES only: the viewer's managers (reporting chain above them, removed included). */
  private static aboveOf(v: ScratchViewer): Set<string> | null {
    return v.kind === 'SALES' ? new Set(managerChainOf(v.sales!.id, v.sales!.edges)) : null;
  }

  private personRef(clientId: string, p: PersonRow | null | undefined, id?: string | null): PersonRef | null {
    if (!p) return id ? { id, name: 'Unknown person', employeeCode: null, levelCode: null, levelLabel: null, removed: false } : null;
    const code = p.hierarchyLevel?.code ?? null;
    return {
      id: p.id,
      name: p.user?.name || 'Unknown person',
      employeeCode: p.employeeCode ?? null,
      levelCode: code,
      // A side level (the zonal admin) shows the client's own name for it (Pladis: "ZTMSE"); rungs keep the rung label.
      levelLabel: code ? (isSideLevel(code) ? p.hierarchyLevel?.name || code : rungDisplayLabel(clientId, code)) : null,
      removed: p.deletedAt != null,
    };
  }

  /**
   * "Who did it" labels for these user ids, with level / role: "Ravi (E12) · SO", "Hema (head office)", "Mo (MIS)",
   * "Gifsy (Gita)". Only this tenant's users or Gifsy admins are read (no other tenant's names). For a SALES viewer a
   * sales actor outside their team reads "Outside your team".
   */
  private async actorLabeller(clientId: string, ids: Iterable<string | null | undefined>, team: Set<string> | null): Promise<(id: string | null) => string | null> {
    const uniq = [...new Set([...ids].filter((x): x is string => !!x))];
    if (!uniq.length) return (id) => (id ? 'Unknown person' : null);
    const [users, sales] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: uniq }, OR: [{ clientId }, { role: 'GIFSY_ADMIN' }] }, select: { id: true, name: true, role: true, clientId: true } }),
      this.prisma.salesUser.findMany({ where: { clientId, userId: { in: uniq } }, select: PERSON_SELECT }),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const suByUser = new Map(sales.map((s) => [s.userId, s]));
    return (id) => {
      if (!id) return null;
      const u = userById.get(id);
      if (!u) return 'Unknown person';
      if (u.clientId !== clientId) return `Gifsy (${u.name || 'admin'})`;
      // Audit N2: ANY person with a sales-team record is masked by team membership, whatever their login role now.
      const su = suByUser.get(id);
      if (team && su && !team.has(su.id)) return OUTSIDE_LABEL;
      if (team && !su && ([...SCRATCH_SALES_ROLES, ...SCRATCH_ZONAL_ROLES] as readonly string[]).includes(u.role)) return OUTSIDE_LABEL;
      if (u.role === 'CLIENT_ADMIN') return `${u.name || 'Head office'} (head office)`;
      if (u.role === 'MIS_USER') return `${u.name || 'MIS'} (MIS)`;
      if (su) {
        const p = this.personRef(clientId, su)!;
        return `${p.name}${p.employeeCode ? ` (${p.employeeCode})` : ''}${p.levelLabel ? ` · ${p.levelLabel}` : ''}`;
      }
      return u.name || 'Unknown person';
    };
  }

  /**
   * "This card touched these people", per card (audit S1): held by them now, on its stored path, redeemed by them, or a
   * movement that touched them — an ALLOCATE through ANY of its hops (one chain = every card's), a RETRIEVE only
   * through its holder / receiver (its hop groups belong to different cards). `c` = scratch_cards, `r` = its
   * redemption (LEFT JOIN).
   */
  private touchSql(clientId: string, campaignId: string, ids: string[]): Prisma.Sql {
    return Prisma.sql`(
      c."holderSalesUserId" = ANY(${ids}::text[])
      OR c."allocPath" && ${ids}::text[]
      OR r."redeemedBySalesUserId" = ANY(${ids}::text[])
      OR c.id IN (
        SELECT unnest(a."cardIds") FROM scratch_allocations a
        WHERE a."clientId" = ${clientId} AND a."campaignId" = ${campaignId} AND ${this.moveTouchSql(clientId, ids)}
      )
    )`;
  }

  /** A movement `a` touched these people for EVERY card it moved (see touchSql). */
  private moveTouchSql(clientId: string, ids: string[]): Prisma.Sql {
    return Prisma.sql`(
      a."fromSalesUserId" = ANY(${ids}::text[]) OR a."toSalesUserId" = ANY(${ids}::text[])
      OR (a.kind = 'ALLOCATE' AND EXISTS (
        SELECT 1 FROM scratch_allocation_hops h
        WHERE h."allocationId" = a.id AND h."clientId" = ${clientId}
          AND (h."fromSalesUserId" = ANY(${ids}::text[]) OR h."toSalesUserId" = ANY(${ids}::text[]))
      ))
    )`;
  }

  /** Sales people whose name / employee code contains `text` (SALES: only their team). Over the cap → 400. */
  private async peopleMatching(v: ScratchViewer, text: string): Promise<PersonRow[]> {
    const team = ScratchCardHistoryService.teamOf(v);
    const people = await this.prisma.salesUser.findMany({
      where: {
        clientId: v.clientId,
        ...(team ? { id: { in: [...team] } } : {}),
        OR: [{ employeeCode: { contains: text, mode: 'insensitive' } }, { user: { name: { contains: text, mode: 'insensitive' } } }],
      },
      select: PERSON_SELECT,
      take: CARD_HISTORY_PEOPLE_MAX + 1,
    });
    if (people.length > CARD_HISTORY_PEOPLE_MAX) {
      throw new BadRequestException(`More than ${CARD_HISTORY_PEOPLE_MAX} people match “${text}” — type more of the name, the employee code, or the card number.`);
    }
    return people;
  }

  // ── Cards tab ───────────────────────────────────────────────────────────────────────────────────────────

  /** The WHERE of the card search (scope first — a SALES caller can never widen it). */
  private async whereSql(v: ScratchViewer, c: CampaignRow, q: CardHistoryQueryDto): Promise<Prisma.Sql> {
    const clientId = v.clientId;
    const team = ScratchCardHistoryService.teamOf(v);
    const teamIds = team ? [...team] : null;
    const and: Prisma.Sql[] = [Prisma.sql`c."clientId" = ${clientId}`, Prisma.sql`c."campaignId" = ${c.id}`];
    if (teamIds) and.push(this.touchSql(clientId, c.id, teamIds));
    if (q.clubId) and.push(Prisma.sql`c."clubId" = ${q.clubId}`);
    if (q.stage) {
      and.push(Prisma.sql`(${STAGE_SQL[q.stage]})`);
      // SALES: a stage is only filterable while the card is with the team (inTeamNow) — never another team's stage.
      if (teamIds) {
        and.push(Prisma.sql`(c.status = 'IN_POOL' OR (c.status = 'HELD' AND c."holderSalesUserId" = ANY(${teamIds}::text[]))
          OR (c.status = 'ISSUED' AND r."redeemedBySalesUserId" = ANY(${teamIds}::text[])))`);
      }
    }
    const text = q.q?.trim();
    if (text) {
      const like = `%${escapeLike(text)}%`;
      // SALES: an outlet / ref only matches the team's own redemptions (another team's outlet is never searchable).
      const ownRed = teamIds ? Prisma.sql` AND r."redeemedBySalesUserId" = ANY(${teamIds}::text[])` : Prisma.empty;
      const ors: Prisma.Sql[] = [
        Prisma.sql`c."cardNumber" ILIKE ${like}`,
        Prisma.sql`((r.ref ILIKE ${like} OR o."outletCode" ILIKE ${like} OR o.name ILIKE ${like})${ownRed})`,
      ];
      if (!looksLikeCardNumber(text, c.cardPrefix)) {
        const people = await this.peopleMatching(v, text);
        if (people.length) ors.push(this.touchSql(clientId, c.id, people.map((p) => p.id)));
      }
      and.push(Prisma.sql`(${Prisma.join(ors, ' OR ')})`);
    }
    return Prisma.join(and, ' AND ');
  }

  private static readonly FROM = (clientId: string) => Prisma.sql`
    FROM scratch_cards c
    LEFT JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${clientId}
    LEFT JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${clientId}`;

  private rowOut(clientId: string, k: RowIn, internal: boolean, team: Set<string> | null, above: Set<string> | null) {
    if (team && !inTeamNow({ status: k.status, holderSalesUserId: k.holderSalesUserId, repSalesUserId: k.redemption?.redeemedBySalesUserId ?? null }, team)) {
      // Owner decision A: nothing outside the team — no holder, outlet, ref, amount, approval or payment, no time.
      // With a manager ABOVE the viewer ⇒ "Outside your team"; anywhere else ⇒ "With another team" (audit S4).
      const managers = withManagersNow({ status: k.status, holderSalesUserId: k.holderSalesUserId }, above ?? new Set());
      return {
        id: k.id,
        cardNumber: k.cardNumber,
        club: k.club,
        status: null,
        stage: (managers ? 'WITH_MANAGERS' : 'OTHER_TEAM') as CardStage | 'OTHER_TEAM' | 'WITH_MANAGERS',
        otherTeam: true,
        holder: null,
        outlet: null,
        ref: null,
        amountPaise: null,
        amountHidden: true,
        createdAt: k.createdAt,
        lastChangedAt: null,
      };
    }
    return {
      id: k.id,
      cardNumber: k.cardNumber,
      club: k.club,
      status: k.status as string | null,
      stage: stageOf(k) as CardStage | 'OTHER_TEAM' | 'WITH_MANAGERS',
      otherTeam: false,
      /** Only while the card is HELD by a person (pool / with an outlet ⇒ null). */
      holder: k.status === 'HELD' ? this.personRef(clientId, k.holder) : null,
      outlet: k.redemption ? { code: k.redemption.outlet.outletCode, name: k.redemption.outlet.name } : null,
      ref: k.redemption?.ref ?? null,
      ...visibleAmount(k.amountPaise, k.revealedAt != null, internal),
      createdAt: k.createdAt,
      // SALES: a card back in the pool may have been moved there by another team — its time is not shown (audit N1).
      lastChangedAt: (team && k.status === 'IN_POOL' ? null : k.updatedAt) as Date | null,
    };
  }

  /** GET /scratch/campaigns/:id/card-history — sorted by card number; `total` on the first page only (null after). */
  async list(user: JwtPayload, campaignId: string, q: CardHistoryQueryDto) {
    const v = await this.reports.viewer(user);
    this.refuseLoneRep(v);
    const c = await this.campaign(v.clientId, campaignId);
    const where = await this.whereSql(v, c, q);
    const limit = q.limit ?? CARD_HISTORY_DEFAULT_LIMIT;
    const from = ScratchCardHistoryService.FROM(v.clientId);
    const cursor = q.cursor ? Prisma.sql`AND c."cardNumber" > ${q.cursor}` : Prisma.empty;
    const [ids, counted] = await Promise.all([
      this.prisma.$queryRaw<{ id: string }[]>`SELECT c.id ${from} WHERE ${where} ${cursor} ORDER BY c."cardNumber" ASC LIMIT ${limit + 1}`,
      q.cursor ? Promise.resolve(null) : this.prisma.$queryRaw<{ n: number | bigint }[]>`SELECT COUNT(*)::int AS n ${from} WHERE ${where}`,
    ]);
    const pageIds = ids.slice(0, limit).map((r) => r.id);
    const rows = pageIds.length
      ? await this.prisma.scratchCard.findMany({ where: { clientId: v.clientId, campaignId, id: { in: pageIds } }, select: ROW_SELECT })
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const internal = seesAmounts(v.kind);
    const team = ScratchCardHistoryService.teamOf(v);
    const above = ScratchCardHistoryService.aboveOf(v);
    const items = pageIds
      .map((id) => byId.get(id))
      .filter((r): r is RowIn => !!r)
      .map((r) => this.rowOut(v.clientId, r, internal, team, above));
    return {
      campaign: { id: c.id, name: c.name, code: c.code },
      scope: team ? ('team' as const) : ('all' as const),
      seesAmounts: internal,
      sort: 'cardNumber' as const,
      total: counted ? Number(counted[0]?.n ?? 0) : null,
      items,
      nextCursor: ids.length > limit && items.length ? items[items.length - 1].cardNumber : null,
    };
  }

  // ── one card ────────────────────────────────────────────────────────────────────────────────────────────

  async detail(user: JwtPayload, campaignId: string, cardId: string) {
    const v = await this.reports.viewer(user);
    this.refuseLoneRep(v);
    const c = await this.campaign(v.clientId, campaignId);
    const clientId = v.clientId;
    const team = ScratchCardHistoryService.teamOf(v);
    const card = await this.prisma.scratchCard.findFirst({ where: { id: cardId, clientId, campaignId }, select: DETAIL_SELECT });
    if (!card) throw new NotFoundException(CARD_NOT_FOUND_MESSAGE);
    if (team) {
      const from = ScratchCardHistoryService.FROM(clientId);
      const scope = this.touchSql(clientId, campaignId, [...team]);
      const hit = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT c.id ${from} WHERE c."clientId" = ${clientId} AND c."campaignId" = ${campaignId} AND c.id = ${cardId} AND ${scope} LIMIT 1`;
      // Same answer as "no such card" — a SALES user learns nothing about cards outside their team.
      if (!hit.length) throw new NotFoundException(CARD_NOT_FOUND_MESSAGE);
    }

    const moves = (await this.prisma.scratchAllocation.findMany({
      where: { clientId, campaignId, clubId: card.clubId, cardIds: { has: card.id } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        kind: true,
        createdAt: true,
        actorUserId: true,
        fromSalesUserId: true,
        toSalesUserId: true,
        hops: { select: { seq: true, kind: true, fromSalesUserId: true, toSalesUserId: true }, orderBy: { seq: 'asc' } },
      },
    })) as MoveIn[];

    const personIds = new Set<string>();
    const add = (id: string | null | undefined) => id && personIds.add(id);
    for (const m of moves) {
      add(m.fromSalesUserId);
      add(m.toSalesUserId);
      for (const h of m.hops) {
        add(h.fromSalesUserId);
        add(h.toSalesUserId);
      }
    }
    add(card.redemption?.redeemedBySalesUserId);
    // Gifsy edits / deletes of redemptions this card was in (redemptions-admin; GIN index on cardIds).
    const changeRows = await this.prisma.scratchRedemptionChange.findMany({
      where: { clientId, campaignId, cardIds: { has: card.id } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { createdAt: true, kind: true, reason: true, actorUserId: true, redeemedBySalesUserId: true, before: true, after: true },
    });
    const redemptionChanges: RedemptionChangeIn[] = (Array.isArray(changeRows) ? changeRows : []).map((x) => ({
      at: x.createdAt,
      kind: x.kind,
      reason: x.reason,
      actorId: x.actorUserId,
      redeemedBySalesUserId: x.redeemedBySalesUserId,
      before: (x.before ?? {}) as RedemptionChangeIn['before'],
      after: (x.after ?? {}) as RedemptionChangeIn['after'],
    }));
    for (const ch of redemptionChanges) add(ch.redeemedBySalesUserId);
    // Audit S1: the full payout history (the membership keeps only the latest outcome). Indexed by (entityType, entityId).
    const audits = await this.prisma.auditLog.findMany({
      where: { entityType: 'ScratchCard', entityId: card.id, metadata: { path: ['clientId'], equals: clientId } },
      select: { createdAt: true, actorId: true, oldValues: true, newValues: true, metadata: true },
      orderBy: { createdAt: 'asc' },
    });
    const payoutHistory = (Array.isArray(audits) ? audits : []).map(payoutHistoryOf).filter((h): h is PayoutHistoryIn => !!h);
    const [people, actor] = await Promise.all([
      personIds.size ? this.prisma.salesUser.findMany({ where: { clientId, id: { in: [...personIds] } }, select: PERSON_SELECT }) : Promise.resolve([] as PersonRow[]),
      this.actorLabeller(
        clientId,
        [
          ...moves.map((m) => m.actorUserId),
          card.stockBatch.createdById,
          card.approvedById,
          card.payoutUpdatedById,
          card.redemption?.redeemedByUserId,
          ...card.exportLines.map((l) => l.export.createdById),
          ...payoutHistory.map((h) => h.actorId),
          ...redemptionChanges.map((h) => h.actorId),
        ],
        team,
      ),
    ]);
    const personById = new Map(people.map((p) => [p.id, p]));
    const person = (id: string | null) => (id ? this.personRef(clientId, personById.get(id), id) : null);
    const internal = seesAmounts(v.kind);
    const above = ScratchCardHistoryService.aboveOf(v);
    const trail = buildTrail({ ...card, payoutHistory, redemptionChanges }, moves, { internal, campaignCode: c.code, team, above, person, actor });
    return {
      campaign: { id: c.id, name: c.name, code: c.code },
      seesAmounts: internal,
      card: this.rowOut(clientId, card, internal, team, above),
      trail,
    };
  }

  // ── All actions tab (owner decision B) ──────────────────────────────────────────────────────────────────

  /**
   * GET /scratch/campaigns/:id/card-history/actions — newest first, keyset paged on (time, key), no total. Each UNION
   * part carries the cursor as an index range (`at <= cursor`) and its own ORDER BY + LIMIT n+1 (audit S2).
   */
  async actions(user: JwtPayload, campaignId: string, q: CardActionsQueryDto) {
    const v = await this.reports.viewer(user);
    this.refuseLoneRep(v);
    const c = await this.campaign(v.clientId, campaignId);
    const T = v.clientId;
    const C = c.id;
    const team = ScratchCardHistoryService.teamOf(v);
    const teamIds = team ? [...team] : null;
    const limit = q.limit ?? CARD_ACTIONS_DEFAULT_LIMIT;
    const cursor = q.cursor ? decodeActionsCursor(q.cursor) : null;
    if (q.cursor && !cursor) throw new BadRequestException(BAD_CURSOR_MESSAGE);
    for (const [name, d] of [['From', q.from], ['To', q.to]] as const) {
      if (d && !isRealDay(d)) throw new BadRequestException(`“${name}” is not a real date (${d}) — pick a date from the calendar.`);
    }
    if (q.from && q.to && q.from > q.to) throw new BadRequestException('“From” is after “To” — pick a From date on or before the To date.');
    const range = istDayRangeFilter(q.from, q.to);
    const dateF = (col: Prisma.Sql) =>
      Prisma.sql`${range?.gte ? Prisma.sql` AND ${col} >= ${range.gte}` : Prisma.empty}${range?.lte ? Prisma.sql` AND ${col} <= ${range.lte}` : Prisma.empty}`;

    // Person filter: the sales people it touched + the users who performed it (sales people's logins + this tenant's
    // other staff by name).
    let personIds: string[] | null = null;
    let actorIds: string[] | null = null;
    const personText = q.person?.trim();
    if (personText) {
      const people = await this.peopleMatching(v, personText);
      const staff = await this.prisma.user.findMany({
        where: { clientId: T, role: { in: ['CLIENT_ADMIN', 'MIS_USER'] }, name: { contains: personText, mode: 'insensitive' } },
        select: { id: true },
        take: CARD_HISTORY_PEOPLE_MAX + 1,
      });
      if (staff.length > CARD_HISTORY_PEOPLE_MAX) throw new BadRequestException(`More than ${CARD_HISTORY_PEOPLE_MAX} people match “${personText}” — type more of the name.`);
      personIds = people.map((p) => p.id);
      actorIds = [...people.map((p) => p.userId), ...staff.map((s) => s.id)];
    }
    const none = ['__none__'];
    const pIds = personIds && personIds.length ? personIds : none;
    const aIds = actorIds && actorIds.length ? actorIds : none;

    const cardText = q.card?.trim();
    const cardF = Prisma.sql`c."clientId" = ${T} AND c."campaignId" = ${C}${q.clubId ? Prisma.sql` AND c."clubId" = ${q.clubId}` : Prisma.empty}${
      cardText ? Prisma.sql` AND c."cardNumber" ILIKE ${`%${escapeLike(cardText)}%`}` : Prisma.empty
    }`;
    const want = (...ts: CardActionType[]) => !q.type || ts.includes(q.type);
    const RED_JOIN = Prisma.sql`JOIN scratch_redemptions r ON r.id = c."redemptionId" AND r."clientId" = ${T} AND r."campaignId" = ${C}
      JOIN scratch_outlets o ON o.id = r."outletId" AND o."clientId" = ${T}`;
    const repScope = teamIds ? Prisma.sql` AND r."redeemedBySalesUserId" = ANY(${teamIds}::text[])` : Prisma.empty;
    const repPerson = (actorCol: Prisma.Sql | null) =>
      personIds
        ? actorCol
          ? Prisma.sql` AND (r."redeemedBySalesUserId" = ANY(${pIds}::text[]) OR ${actorCol} = ANY(${aIds}::text[]))`
          : Prisma.sql` AND r."redeemedBySalesUserId" = ANY(${pIds}::text[])`
        : Prisma.empty;
    const NO_OUTLET = Prisma.sql`NULL::text AS "outletCode", NULL::text AS "outletName", NULL::text AS ref`;
    const OUTLET = Prisma.sql`o."outletCode" AS "outletCode", o.name AS "outletName", r.ref AS ref`;
    // The keyset cursor as an index range on each part's own time column + a tie-break on the key.
    const page = (at: Prisma.Sql, k: Prisma.Sql) =>
      cursor ? Prisma.sql` AND ${at} <= ${cursor.at} AND (${at} < ${cursor.at} OR ${k} < ${cursor.key})` : Prisma.empty;
    const parts: Prisma.Sql[] = [];
    const part = (select: Prisma.Sql, at: Prisma.Sql, k: Prisma.Sql, from: Prisma.Sql, where: Prisma.Sql) =>
      parts.push(Prisma.sql`(SELECT ${at} AS at, ${k} AS k, ${select} ${from} WHERE ${where}${dateF(at)}${page(at, k)} ORDER BY ${at} DESC, ${k} DESC LIMIT ${limit + 1})`);

    // Card created (the batch's time — one source, audit N4) — not a team action, so never in a SALES feed.
    if (want('CREATED') && !teamIds) {
      part(
        Prisma.sql`'CREATED'::text AS type, c.id AS "cardId", c."cardNumber" AS "cardNumber", c."clubId" AS "clubId", NULL::text AS "fromId",
          NULL::text AS "toId", b."createdById" AS "actorId", ${NO_OUTLET}, NULL::int AS seq, NULL::text AS utr, NULL::text AS file, NULL::text AS note`,
        Prisma.sql`b."createdAt"`,
        Prisma.sql`('C:' || c.id)::text`,
        Prisma.sql`FROM scratch_stock_batches b JOIN scratch_cards c ON c."stockBatchId" = b.id AND c."clientId" = ${T}`,
        Prisma.sql`b."clientId" = ${T} AND b."campaignId" = ${C} AND ${cardF}${personIds ? Prisma.sql` AND b."createdById" = ANY(${aIds}::text[])` : Prisma.empty}`,
      );
    }
    // Hand-overs / take-backs — one row per card per movement (move-level from → to; the card's own route is in its trail).
    if (want('ALLOCATED', 'RETRIEVED')) {
      const kind = q.type === 'ALLOCATED' ? Prisma.sql` AND a.kind = 'ALLOCATE'` : q.type === 'RETRIEVED' ? Prisma.sql` AND a.kind = 'RETRIEVE'` : Prisma.empty;
      part(
        Prisma.sql`(CASE WHEN a.kind = 'ALLOCATE' THEN 'ALLOCATED' ELSE 'RETRIEVED' END)::text AS type, c.id AS "cardId", c."cardNumber" AS "cardNumber",
          c."clubId" AS "clubId", a."fromSalesUserId" AS "fromId", a."toSalesUserId" AS "toId", a."actorUserId" AS "actorId", ${NO_OUTLET},
          NULL::int AS seq, NULL::text AS utr, NULL::text AS file, NULL::text AS note`,
        Prisma.sql`a."createdAt"`,
        Prisma.sql`('M:' || a.id || ':' || c.id)::text`,
        Prisma.sql`FROM scratch_allocations a CROSS JOIN LATERAL unnest(a."cardIds") AS u(cid) JOIN scratch_cards c ON c.id = u.cid AND c."clientId" = ${T}`,
        Prisma.sql`a."clientId" = ${T} AND a."campaignId" = ${C}${kind} AND ${cardF}
          ${teamIds ? Prisma.sql`AND ${this.moveTouchSql(T, teamIds)}` : Prisma.empty}
          ${personIds ? Prisma.sql`AND (${this.moveTouchSql(T, pIds)} OR a."actorUserId" = ANY(${aIds}::text[]))` : Prisma.empty}`,
      );
    }
    if (want('REDEEMED')) {
      part(
        Prisma.sql`'REDEEMED'::text AS type, c.id AS "cardId", c."cardNumber" AS "cardNumber", c."clubId" AS "clubId",
          r."redeemedBySalesUserId" AS "fromId", NULL::text AS "toId", r."redeemedByUserId" AS "actorId", ${OUTLET},
          NULL::int AS seq, NULL::text AS utr, NULL::text AS file, NULL::text AS note`,
        Prisma.sql`r."createdAt"`,
        Prisma.sql`('R:' || c.id)::text`,
        Prisma.sql`FROM scratch_cards c ${RED_JOIN}`,
        Prisma.sql`${cardF}${repScope}${repPerson(null)}`,
      );
    }
    if (want('SCRATCHED')) {
      part(
        Prisma.sql`'SCRATCHED'::text AS type, c.id AS "cardId", c."cardNumber" AS "cardNumber", c."clubId" AS "clubId",
          r."redeemedBySalesUserId" AS "fromId", NULL::text AS "toId", NULL::text AS "actorId", ${OUTLET},
          NULL::int AS seq, NULL::text AS utr, NULL::text AS file, NULL::text AS note`,
        Prisma.sql`c."revealedAt"`,
        Prisma.sql`('S:' || c.id)::text`,
        Prisma.sql`FROM scratch_cards c ${RED_JOIN}`,
        Prisma.sql`${cardF} AND c."revealedAt" IS NOT NULL${repScope}${repPerson(null)}`,
      );
    }
    if (want('APPROVED', 'REJECTED')) {
      const st = q.type === 'APPROVED' || q.type === 'REJECTED' ? [q.type] : ['APPROVED', 'REJECTED'];
      part(
        Prisma.sql`c."approvalStatus"::text AS type, c.id AS "cardId", c."cardNumber" AS "cardNumber", c."clubId" AS "clubId",
          r."redeemedBySalesUserId" AS "fromId", NULL::text AS "toId", c."approvedById" AS "actorId", ${OUTLET},
          NULL::int AS seq, NULL::text AS utr, NULL::text AS file, NULL::text AS note`,
        Prisma.sql`c."approvedAt"`,
        Prisma.sql`('D:' || c.id)::text`,
        Prisma.sql`FROM scratch_cards c ${RED_JOIN}`,
        Prisma.sql`${cardF} AND c."approvedAt" IS NOT NULL AND c."approvalStatus"::text = ANY(${st}::text[])${repScope}${repPerson(Prisma.sql`c."approvedById"`)}`,
      );
    }
    const PAY_JOIN = Prisma.sql`FROM scratch_payout_exports e
      JOIN scratch_payout_export_cards l ON l."exportId" = e.id AND l."clientId" = ${T}
      JOIN scratch_cards c ON c.id = l."cardId" AND c."clientId" = ${T} ${RED_JOIN}`;
    if (want('PAYMENT_FILE')) {
      part(
        Prisma.sql`'PAYMENT_FILE'::text AS type, c.id AS "cardId", c."cardNumber" AS "cardNumber", c."clubId" AS "clubId",
          r."redeemedBySalesUserId" AS "fromId", NULL::text AS "toId", e."createdById" AS "actorId", ${OUTLET},
          e.seq AS seq, NULL::text AS utr, NULL::text AS file, NULL::text AS note`,
        Prisma.sql`l."createdAt"`,
        Prisma.sql`('F:' || l.id)::text`,
        PAY_JOIN,
        Prisma.sql`e."clientId" = ${T} AND e."campaignId" = ${C} AND ${cardF}${repScope}${repPerson(Prisma.sql`e."createdById"`)}`,
      );
    }
    const PAYOUT_TYPES: CardActionType[] = ['PAID', 'PAYMENT_FAILED', 'PAYMENT_RETURNED', 'PAYMENT_CORRECTED'];
    if (want(...PAYOUT_TYPES)) {
      const types = q.type ? [q.type] : PAYOUT_TYPES;
      // Audit S1: every payout state change from the payout import's audit rows (paid → returned → paid again,
      // failed → corrected to paid …) — only cards in the payout flow are looked up, each through (entityType, entityId).
      const auditType = Prisma.sql`(CASE WHEN a.metadata->>'source' = 'payout-import:bank-return' THEN 'PAYMENT_RETURNED'
          WHEN a.metadata->>'source' = 'payout-import:failed-to-paid-correction' THEN 'PAYMENT_CORRECTED'
          WHEN a."newValues"->>'payoutStatus' = 'PAID' THEN 'PAID' ELSE 'PAYMENT_FAILED' END)`;
      part(
        Prisma.sql`${auditType}::text AS type, c.id AS "cardId", c."cardNumber" AS "cardNumber", c."clubId" AS "clubId",
          r."redeemedBySalesUserId" AS "fromId", NULL::text AS "toId", a."actorId" AS "actorId", ${OUTLET}, NULL::int AS seq,
          (CASE WHEN a.metadata->>'source' = 'payout-import:bank-return' THEN a."oldValues"->>'returnedUtr'
                WHEN a."newValues"->>'payoutStatus' = 'PAID' THEN a."newValues"->>'utr' ELSE NULL END) AS utr,
          a.metadata->>'exportCode' AS file, NULL::text AS note`,
        Prisma.sql`a."createdAt"`,
        Prisma.sql`('A:' || a.id)::text`,
        Prisma.sql`FROM scratch_cards c ${RED_JOIN}
          JOIN audit_logs a ON a."entityType" = 'ScratchCard' AND a."entityId" = c.id`,
        Prisma.sql`${cardF} AND c."payoutStatus" IN ('EXPORTED', 'PAID', 'FAILED')
          AND a.metadata->>'clientId' = ${T} AND a.metadata->>'source' = ANY(${PAYOUT_SOURCES}::text[])
          AND ${auditType} = ANY(${types}::text[])${repScope}${repPerson(Prisma.sql`a."actorId"`)}`,
      );
      // Legacy memberships with no payout audit row at all (never expected after the payout import) — latest outcome only.
      if (want('PAID', 'PAYMENT_FAILED')) {
        const oc = q.type === 'PAID' ? ['PAID'] : q.type === 'PAYMENT_FAILED' ? ['FAILED'] : ['PAID', 'FAILED'];
        part(
          Prisma.sql`(CASE WHEN l.outcome = 'PAID' THEN 'PAID' ELSE 'PAYMENT_FAILED' END)::text AS type, c.id AS "cardId", c."cardNumber" AS "cardNumber",
            c."clubId" AS "clubId", r."redeemedBySalesUserId" AS "fromId", NULL::text AS "toId", c."payoutUpdatedById" AS "actorId", ${OUTLET},
            e.seq AS seq, (CASE WHEN l.outcome = 'PAID' THEN l.utr ELSE NULL END) AS utr, NULL::text AS file, NULL::text AS note`,
          Prisma.sql`l."outcomeAt"`,
          Prisma.sql`('O:' || l.id)::text`,
          PAY_JOIN,
          Prisma.sql`e."clientId" = ${T} AND e."campaignId" = ${C} AND ${cardF} AND l."outcomeAt" IS NOT NULL AND l.outcome::text = ANY(${oc}::text[])
            AND NOT EXISTS (SELECT 1 FROM audit_logs x WHERE x."entityType" = 'ScratchCard' AND x."entityId" = c.id
                              AND x.metadata->>'source' = ANY(${PAYOUT_SOURCES}::text[]))${repScope}${repPerson(Prisma.sql`c."payoutUpdatedById"`)}`,
        );
      }
    }

    // Gifsy edits / deletes of a redemption (redemptions-admin) — one row per card of the change. The outlet / ref come
    // from the change's snapshot (a deleted redemption's cards no longer point at it). SALES: their team's reps only.
    if (want('REDEMPTION_DELETED', 'REDEMPTION_EDITED')) {
      const kinds = q.type === 'REDEMPTION_DELETED' ? ['DELETE'] : q.type === 'REDEMPTION_EDITED' ? ['EDIT'] : ['DELETE', 'EDIT'];
      part(
        Prisma.sql`(CASE WHEN g.kind = 'DELETE' THEN 'REDEMPTION_DELETED' ELSE 'REDEMPTION_EDITED' END)::text AS type, c.id AS "cardId",
          c."cardNumber" AS "cardNumber", c."clubId" AS "clubId", g."redeemedBySalesUserId" AS "fromId", NULL::text AS "toId",
          g."actorUserId" AS "actorId", g.before->'outlet'->>'outletCode' AS "outletCode", g.before->'outlet'->>'name' AS "outletName",
          g.before->>'ref' AS ref, NULL::int AS seq, NULL::text AS utr, NULL::text AS file, g.reason AS note`,
        Prisma.sql`g."createdAt"`,
        Prisma.sql`('G:' || g.id || ':' || c.id)::text`,
        Prisma.sql`FROM scratch_redemption_changes g CROSS JOIN LATERAL unnest(g."cardIds") AS u(cid) JOIN scratch_cards c ON c.id = u.cid AND c."clientId" = ${T}`,
        Prisma.sql`g."clientId" = ${T} AND g."campaignId" = ${C} AND g.kind::text = ANY(${kinds}::text[]) AND ${cardF}
          ${teamIds ? Prisma.sql`AND g."redeemedBySalesUserId" = ANY(${teamIds}::text[])` : Prisma.empty}
          ${personIds ? Prisma.sql`AND (g."redeemedBySalesUserId" = ANY(${pIds}::text[]) OR g."actorUserId" = ANY(${aIds}::text[]))` : Prisma.empty}`,
      );
    }

    const base = {
      campaign: { id: c.id, name: c.name, code: c.code },
      scope: team ? ('team' as const) : ('all' as const),
      types: team ? CARD_ACTION_TYPES.filter((t) => t !== 'CREATED') : CARD_ACTION_TYPES,
    };
    if (!parts.length) return { ...base, items: [], nextCursor: null };
    const rows = await this.prisma.$queryRaw<ActionSqlRow[]>`
      SELECT * FROM (${Prisma.join(parts, ' UNION ALL ')}) x
      ORDER BY x.at DESC, x.k DESC LIMIT ${limit + 1}`;
    const pageRows = rows.slice(0, limit);

    const pIdSet = new Set<string>();
    for (const r of pageRows) for (const id of [r.fromId, r.toId]) if (id) pIdSet.add(id);
    const [people, clubs, actor] = await Promise.all([
      pIdSet.size ? this.prisma.salesUser.findMany({ where: { clientId: T, id: { in: [...pIdSet] } }, select: PERSON_SELECT }) : Promise.resolve([] as PersonRow[]),
      this.prisma.scratchClub.findMany({ where: { clientId: T, campaignId: C }, select: { id: true, name: true } }),
      this.actorLabeller(T, pageRows.map((r) => r.actorId), team),
    ]);
    const personById = new Map(people.map((p) => [p.id, p]));
    const clubById = new Map(clubs.map((k) => [k.id, k]));
    const party = (id: string | null, poolIfNull: boolean): ActionParty => {
      if (!id) return poolIfNull ? { kind: 'POOL' } : { kind: 'NONE' };
      const p = this.personRef(T, personById.get(id), id)!;
      return { kind: 'PERSON', person: team ? maskPerson(p, team)! : p };
    };
    const outlet = (r: ActionSqlRow): ActionParty => ({ kind: 'OUTLET', code: r.outletCode ?? '', name: r.outletName, ref: r.ref });
    const file = (r: ActionSqlRow): ActionParty =>
      r.file ? { kind: 'FILE', file: r.file } : r.seq != null ? { kind: 'FILE', file: `PAY-${c.code}-${r.seq}` } : { kind: 'NONE' };
    const items = pageRows.map((r) => {
      let from: ActionParty = { kind: 'NONE' };
      let to: ActionParty = { kind: 'NONE' };
      let by = actor(r.actorId);
      switch (r.type) {
        case 'CREATED':
          to = { kind: 'POOL' };
          break;
        case 'ALLOCATED':
          from = party(r.fromId, true);
          to = party(r.toId, false);
          break;
        case 'RETRIEVED':
          from = party(r.fromId, false);
          to = party(r.toId, true);
          break;
        case 'REDEEMED':
          from = party(r.fromId, false);
          to = outlet(r);
          break;
        case 'SCRATCHED':
          from = outlet(r);
          by = 'The outlet';
          break;
        case 'APPROVED':
        case 'REJECTED':
          from = outlet(r);
          break;
        case 'PAYMENT_FILE':
          from = outlet(r);
          to = file(r);
          break;
        case 'REDEMPTION_DELETED':
          from = outlet(r);
          to = party(r.fromId, false);
          break;
        case 'REDEMPTION_EDITED':
          from = outlet(r);
          break;
        default: // PAID / PAYMENT_FAILED / PAYMENT_RETURNED / PAYMENT_CORRECTED
          from = file(r);
          to = outlet(r);
      }
      return {
        key: r.k,
        at: r.at,
        type: r.type,
        card: { id: r.cardId, cardNumber: r.cardNumber },
        club: clubById.get(r.clubId) ?? null,
        from,
        to,
        by,
        /** PAID / PAYMENT_CORRECTED: the paid UTR · PAYMENT_RETURNED: the UTR the bank returned (audit N7). */
        utr: r.type === 'PAID' || r.type === 'PAYMENT_CORRECTED' || r.type === 'PAYMENT_RETURNED' ? r.utr : null,
        /** REDEMPTION_DELETED / REDEMPTION_EDITED: "Deleted by Gifsy: <reason>" / "Edited by Gifsy: <reason>". */
        note: r.type === 'REDEMPTION_DELETED' ? `Deleted by Gifsy: ${r.note ?? ''}` : r.type === 'REDEMPTION_EDITED' ? `Edited by Gifsy: ${r.note ?? ''}` : null,
      };
    });
    const last = pageRows[pageRows.length - 1];
    return { ...base, items, nextCursor: rows.length > limit && last ? encodeActionsCursor(last.at, last.k) : null };
  }
}
