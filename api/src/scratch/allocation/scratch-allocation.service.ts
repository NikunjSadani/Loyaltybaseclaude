/**
 * Scratch cards — allocate / retrieve down the hierarchy, balances, team, removed holders (WP-W4,
 * SCRATCH-CARD-MODULE-DESIGN.md §2.3, §4.5, §4.6, §5.2, OQ-2′, OQ-13, OQ-14, M3). TENANT-SCOPED.
 *
 * Every query carries the caller's JWT `clientId`. Actors:
 *   - SALES (any rung): moves cards they HOLD to anyone BELOW them (D10, self refused); retrieves from anyone below
 *     them, incl. removed reps (descendantSalesUserIds … includeDeleted — M3); retrieved cards land with them (OQ-2′).
 *   - Pool operators CLIENT_ADMIN / assumed GIFSY_ADMIN: allocate from the campaign pool to any live SalesUser;
 *     retrieve from any SalesUser (removed included) back INTO the pool.
 *   - ZONAL (UserRole ZONAL_ADMIN — Pladis "ZTMSE", api/src/sales/zonal.ts): a HOLDER whose reach is their ZONE (the
 *     linked ZNM + everyone below — `zoneMembers`). Receives from the NSM above / the pool like anyone; gives ONLY from
 *     their own stock to anyone in the zone (cards pass THROUGH the ZNM); takes back any unredeemed card held in the
 *     zone (removed reps included) into their own stock. Never redeems, never approves (other services).
 *   - MIS_USER: read-only (balances, team, removed holders).
 * Writes: advisory lock on the idempotency key + replay check FIRST (same-key twins serialise and replay — never an
 * availability 409) → campaign row FOR SHARE (vs the switch's FOR UPDATE) + open check (OQ-14: live;
 * pool operators also while switched off / not started — owner 2026-12-24) → cards `FOR UPDATE SKIP
 * LOCKED` → card update + ScratchAllocation + hops + AuditLog in ONE transaction; P2002 on the per-user key (belt and
 * braces) ⇒ replay the first result. All or nothing: fewer free cards than asked ⇒ 409, nothing moves.
 */
import { LIVE_REDEMPTION } from '../redemptions-admin/redemption-admin.rules';
import { hidesTierFor, TIER_HIDDEN_ROLE } from '../tier-visibility';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { loadSalesHierarchy, SALES_HIERARCHY_SELECT } from '../../sales/sales-hierarchy.loader';
import { descendantSalesUserIds } from '../../sales/sales-hierarchy-access.helper';
import { isZonalLevel, loadZonalByUser, ZONAL_ADMIN_ROLE, zoneMembers, type ZoneStatus } from '../../sales/zonal';
import { allocationClosedState, CAMPAIGN_LIVE_MESSAGES, campaignLiveState, CampaignLiveState } from '../campaign-live';
import { SCRATCH_GIFSY_ROLES, SCRATCH_HO_ROLES, SCRATCH_MIS_ROLES, SCRATCH_SALES_ROLES } from '../scratch.types';
import {
  AllocationActor,
  allocationChain,
  allocationHops,
  AllocationRuleError,
  assertZonalRetrievable,
  ClubBalance,
  computeBalances,
  EMPTY_BALANCE,
  HopAggregate,
  holderIdOf,
  HopSpec,
  planRetrieval,
  POOL_KEY,
  ZONE_MESSAGES,
} from './allocation.rules';

type Db = Prisma.TransactionClient | PrismaService;

export type ScratchActor =
  | { kind: 'SALES'; salesUserId: string; clientId: string }
  /** A zonal admin (ZTMSE): their own SalesUser position + the zone link (`znmId` null = no zone), `label` = the client's name for the level. */
  | { kind: 'ZONAL'; salesUserId: string; clientId: string; znmId: string | null; zoneStatus: ZoneStatus; label: string }
  | { kind: 'POOL'; clientId: string }
  | { kind: 'READ'; clientId: string };

export interface PersonRef {
  id: string;
  name: string;
  employeeCode: string | null;
  removed: boolean;
}

export interface MoveResult {
  allocationId: string;
  kind: 'ALLOCATE' | 'RETRIEVE';
  replayed: boolean;
  clubId: string;
  clubName: string;
  count: number;
  /** null = the campaign pool. */
  from: PersonRef | null;
  to: PersonRef | null;
  /** `kind` per hop: a re-parent retrieval carries RETRIEVE hops then ALLOCATE hops down to the caller (OQ-2′). */
  hops: { seq: number; kind: 'ALLOCATE' | 'RETRIEVE'; from: PersonRef | null; to: PersonRef | null; count: number }[];
  /** RETRIEVE only — every level whose Received drops (OQ-2′ / OQ-13). */
  levelsDropped: { person: PersonRef; count: number }[];
  message: string;
}

export const ALLOCATION_CLOSED_PREFIX = 'Allocation and retrieval are closed';
/** Head office / Gifsy on a campaign that is not live but still open to them (allocationClosedState) — shown on the page. */
export const POOL_ONLY_NOTE =
  'Head office and Gifsy can still allocate and retrieve cards. The sales team cannot move cards, and outlets cannot redeem or scratch, until the campaign is live.';
/** Request ids with this prefix are bulk-allocation row keys (campaign-wide, never per user) — refused from the screens' DTOs. */
export const BULK_KEY_PREFIX = 'bulk-';
export const isBulkKey = (key: string): boolean => key.startsWith(BULK_KEY_PREFIX);

const POOL_ROLES: readonly string[] = [...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES];
const SALES_ROLES: readonly string[] = SCRATCH_SALES_ROLES;
const READ_ROLES: readonly string[] = SCRATCH_MIS_ROLES;
/** A hierarchy edge as the zonal rules need it (`levelCode` keeps other zonal admins out of a zone). */
type ZonalEdge = { id: string; reportingToId: string | null; deletedAt: Date | null; isActive: boolean; levelCode: string | null };

const RULE_STATUS: Record<AllocationRuleError['code'], (m: string) => HttpException> = {
  NOT_IN_TEAM: (m) => new ForbiddenException(m),
  SELF: (m) => new UnprocessableEntityException(m),
  TARGET_REMOVED: (m) => new UnprocessableEntityException(m),
  TARGET_INACTIVE: (m) => new UnprocessableEntityException(m),
  UNKNOWN_USER: (m) => new NotFoundException(m),
  PATH_INCONSISTENT: (m) => new ConflictException(m),
  NOT_IN_ZONE: (m) => new ForbiddenException(m),
  NO_ZONE: (m) => new UnprocessableEntityException(m),
  ZONE_BROKEN: (m) => new ConflictException(m),
};

function ruleToHttp(e: unknown): never {
  if (e instanceof AllocationRuleError) throw RULE_STATUS[e.code](e.message);
  throw e;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

interface PersonRow {
  id: string;
  employeeCode: string;
  reportingToId: string | null;
  isActive: boolean;
  deletedAt: Date | null;
  user: { name: string } | null;
  hierarchyLevel: { name: string; code: string; level: number } | null;
}

const PERSON_SELECT = {
  id: true,
  employeeCode: true,
  reportingToId: true,
  isActive: true,
  deletedAt: true,
  user: { select: { name: true } },
  hierarchyLevel: { select: { name: true, code: true, level: true } },
} as const;

@Injectable()
export class ScratchAllocationService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Access ──────────────────────────────────────────────────────────────────────────────────

  /** Who is calling. SALES must have a live SalesUser row in this tenant (loud 403 otherwise). */
  async actor(user: JwtPayload, db: Db = this.prisma): Promise<ScratchActor> {
    const clientId = user.clientId;
    if (!clientId) throw new ForbiddenException('No brand on this session.');
    if (POOL_ROLES.includes(user.role)) return { kind: 'POOL', clientId };
    if (READ_ROLES.includes(user.role)) return { kind: 'READ', clientId };
    if (SALES_ROLES.includes(user.role)) {
      const su = await db.salesUser.findFirst({ where: { userId: user.sub, clientId, deletedAt: null }, select: { id: true, isActive: true } });
      if (!su) throw new ForbiddenException('Your sales-team profile was not found in this brand — ask your admin to add you to the hierarchy.');
      // Same rule as redeem: an INACTIVE sales profile can neither move nor read cards (audit LOW 2026-11-30).
      if (su.isActive === false) throw new ForbiddenException('Your sales-team profile is inactive in this brand — ask your admin to reactivate it.');
      return { kind: 'SALES', salesUserId: su.id, clientId };
    }
    if (user.role === ZONAL_ADMIN_ROLE) {
      const z = await loadZonalByUser(db, clientId, user.sub);
      const su = z
        ? await db.salesUser.findFirst({ where: { id: z.salesUserId, clientId, deletedAt: null }, select: { id: true, isActive: true } })
        : null;
      if (!z || !su) {
        throw new ForbiddenException('Your zonal profile was not found in this brand — ask head office to add you on the Employee hierarchy page.');
      }
      if (su.isActive === false) throw new ForbiddenException('Your profile is inactive in this brand — ask head office to reactivate it.');
      return { kind: 'ZONAL', salesUserId: su.id, clientId, znmId: z.znmSalesUserId, zoneStatus: z.zoneStatus, label: z.label };
    }
    throw new ForbiddenException('Your role cannot use scratch-card allocation.');
  }

  /**
   * "Hide the tier from reps and outlets" (owner 2026-12-07): Allocate is built on clubs — a SALES_ISR on a tenant with
   * the switch ON never uses it (the menu hides it too). Every other caller: one role compare, no read.
   */
  private async refuseTierHidden(user: JwtPayload, clientId: string): Promise<void> {
    if (user.role !== TIER_HIDDEN_ROLE) return;
    const client = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } });
    if (hidesTierFor(user.role, client?.features)) throw new ForbiddenException('Card tiers are not shown on your login — ask your manager.');
  }

  private moverOf(a: ScratchActor): AllocationActor {
    if (a.kind === 'READ') throw new ForbiddenException('Read-only access — MIS users cannot allocate or retrieve cards.');
    if (a.kind === 'ZONAL') return { kind: 'ZONAL', salesUserId: a.salesUserId, znmId: a.znmId, zoneStatus: a.zoneStatus };
    return a.kind === 'SALES' ? { kind: 'SALES', salesUserId: a.salesUserId } : { kind: 'POOL' };
  }

  /**
   * The tenant's reporting tree for a move (removed people included). A zonal admin's rules also need each person's
   * level code (another zonal admin is never part of a zone), so their read selects it; every other actor keeps the
   * shared `loadSalesHierarchy` read unchanged.
   */
  private async hierarchyFor(db: Db, clientId: string, mover: AllocationActor): Promise<ZonalEdge[]> {
    if (mover.kind !== 'ZONAL') return (await loadSalesHierarchy(db, clientId)).map((e) => ({ ...e, levelCode: null }));
    const rows = (await db.salesUser.findMany({
      where: { clientId },
      select: { ...SALES_HIERARCHY_SELECT, hierarchyLevel: { select: { code: true } } },
    })) as { id: string; reportingToId: string | null; isActive: boolean; deletedAt: Date | null; hierarchyLevel: { code: string } | null }[];
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      id: r.id,
      reportingToId: r.reportingToId,
      isActive: r.isActive,
      deletedAt: r.deletedAt,
      levelCode: r.hierarchyLevel?.code ?? null,
    }));
  }

  /**
   * The zone a ZONAL mover acts in, re-read INSIDE the move's transaction (review MINOR 2/4, 2026-12-10): `actor()` read
   * it before the transaction, so a concurrent zone change (Employee hierarchy → "Change zone") could otherwise let a
   * give land in the OLD zone. With `lock`, the zonal admin's own position row is taken FOR SHARE first — the zone write
   * (an UPDATE of that row) waits for this move, or this move waits for it and then reads the committed zone.
   *   - position gone / inactive / no longer zonal ⇒ 403;
   *   - zone now unset or its ZNM no longer valid (e.g. its level changed) ⇒ 422 with the NO_ZONE wording;
   *   - a DIFFERENT ZNM than when the request started ⇒ 409 "Your zone was just changed — reload and try again.";
   *   - same ZNM ⇒ the FRESH status (a ZNM removed / made inactive meanwhile is ruled on by the current state).
   * Every other actor is returned unchanged (no read).
   */
  private async zoneNow(db: Db, clientId: string, user: JwtPayload, mover: AllocationActor, lock: boolean): Promise<AllocationActor> {
    if (mover.kind !== 'ZONAL') return mover;
    if (lock) {
      const rows = await db.$queryRaw<{ id: string; isActive: boolean | null; deletedAt: Date | null }[]>`
        SELECT id, "isActive", "deletedAt" FROM sales_users WHERE id = ${mover.salesUserId} AND "clientId" = ${clientId} FOR SHARE`;
      const row = rows[0];
      if (!row || row.deletedAt != null) {
        throw new ForbiddenException('Your zonal profile was not found in this brand — ask head office to add you on the Employee hierarchy page.');
      }
      if (row.isActive === false) throw new ForbiddenException('Your profile is inactive in this brand — ask head office to reactivate it.');
    }
    const z = await loadZonalByUser(db, clientId, user.sub);
    if (!z || z.salesUserId !== mover.salesUserId) {
      throw new ForbiddenException('Your zonal profile changed in the Employee hierarchy — reload and try again. Nothing was moved.');
    }
    if (z.zoneStatus === 'NO_ZONE' || z.zoneStatus === 'ZNM_INVALID' || z.znmSalesUserId == null) {
      throw new UnprocessableEntityException(ZONE_MESSAGES.NO_ZONE);
    }
    if (z.znmSalesUserId !== mover.znmId) throw new ConflictException('Your zone was just changed — reload and try again. Nothing was moved.');
    return { ...mover, zoneStatus: z.zoneStatus };
  }

  /**
   * A zonal admin's VIEW scope (team / removed-holders tiles) — never throws: no zone / an invalid ZNM ⇒ nobody; a
   * removed / inactive ZNM still shows the zone (its cards can still be taken back). Never the zonal admin themself.
   */
  private static zonalViewScope(actor: { salesUserId: string; znmId: string | null; zoneStatus: ZoneStatus }, edges: ZonalEdge[], includeDeleted: boolean): Set<string> {
    if (actor.znmId == null || actor.zoneStatus === 'NO_ZONE' || actor.zoneStatus === 'ZNM_INVALID') return new Set();
    const levelOf = new Map(edges.map((e) => [e.id, e.levelCode]));
    const zone = zoneMembers(actor.znmId, edges, { includeDeleted, levelCodeOf: (id) => levelOf.get(id) ?? null });
    zone.delete(actor.salesUserId);
    return zone;
  }

  private async campaign(db: Db, clientId: string, campaignId: string) {
    const c = await db.scratchCampaign.findFirst({
      where: { id: campaignId, clientId },
      select: { id: true, name: true, code: true, redemptionOn: true, startsAt: true, endsAt: true },
    });
    if (!c) throw new NotFoundException('Campaign not found.');
    return c;
  }

  private async features(db: Db, clientId: string): Promise<unknown> {
    const row = await db.client.findUnique({ where: { id: clientId }, select: { features: true } });
    return row?.features ?? null;
  }

  private async club(db: Db, clientId: string, campaignId: string, clubId: string) {
    const club = await db.scratchClub.findFirst({ where: { id: clubId, campaignId, clientId }, select: { id: true, name: true } });
    if (!club) throw new NotFoundException('That club is not part of this campaign.');
    return club;
  }

  /** Lock the campaign row FOR SHARE and refuse when it is closed to this actor (allocationClosedState) — loud, with the reason. */
  private async lockOpenCampaign(tx: Prisma.TransactionClient, clientId: string, campaignId: string, kind: ScratchActor['kind']): Promise<void> {
    const rows = await tx.$queryRaw<{ redemptionOn: boolean; startsAt: Date; endsAt: Date }[]>`
      SELECT "redemptionOn", "startsAt", "endsAt" FROM scratch_campaigns
      WHERE id = ${campaignId} AND "clientId" = ${clientId} FOR SHARE`;
    if (rows.length === 0) throw new NotFoundException('Campaign not found.');
    const state = allocationClosedState(kind, rows[0], await this.features(tx, clientId));
    if (state) throw new ConflictException(`${ALLOCATION_CLOSED_PREFIX}: ${CAMPAIGN_LIVE_MESSAGES[state]}`);
  }

  private async people(db: Db, clientId: string, ids?: string[]): Promise<Map<string, PersonRow>> {
    const rows = (await db.salesUser.findMany({
      where: ids ? { clientId, id: { in: ids } } : { clientId },
      select: PERSON_SELECT,
    })) as PersonRow[];
    return new Map(rows.map((r) => [r.id, r]));
  }

  private static ref(id: string | null, people: Map<string, PersonRow>): PersonRef | null {
    if (!id) return null;
    const p = people.get(id);
    return { id, name: p?.user?.name ?? 'Unknown person', employeeCode: p?.employeeCode ?? null, removed: p?.deletedAt != null };
  }

  // ── Writes ──────────────────────────────────────────────────────────────────────────────────

  async allocate(user: JwtPayload, campaignId: string, dto: { idempotencyKey: string; clubId: string; toSalesUserId: string; count: number }): Promise<MoveResult> {
    const actor = await this.actor(user);
    await this.refuseTierHidden(user, actor.clientId);
    const mover = this.moverOf(actor);
    const clientId = actor.clientId;
    await this.campaign(this.prisma, clientId, campaignId);
    const holderId = holderIdOf(mover); // SALES / ZONAL: their own stock; null = the campaign pool
    const want = { kind: 'ALLOCATE' as const, clubId: dto.clubId, from: holderId, to: dto.toSalesUserId, count: dto.count };
    const fast = await this.findReplay(this.prisma, clientId, campaignId, user.sub, dto.idempotencyKey, want);
    if (fast) return fast;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // Same-key twins are serialised FIRST and replayed BEFORE any card is claimed (see lockIdempotencyKey).
          const done = await this.lockIdempotencyKey(tx, clientId, campaignId, user.sub, dto.idempotencyKey, want);
          if (done) return done;
          await this.lockOpenCampaign(tx, clientId, campaignId, actor.kind);
          const club = await this.club(tx, clientId, campaignId, dto.clubId);
          const mv = await this.zoneNow(tx, clientId, user, mover, true);
          const edges = await this.hierarchyFor(tx, clientId, mv);
          let chain: string[];
          try {
            chain = allocationChain(mv, dto.toSalesUserId, edges);
          } catch (e) {
            ruleToHttp(e);
          }
          const claimed =
            holderId != null
              ? await tx.$queryRaw<{ id: string }[]>`
                  SELECT id FROM scratch_cards
                  WHERE "clientId" = ${clientId} AND "campaignId" = ${campaignId} AND "clubId" = ${dto.clubId}
                    AND status = 'HELD' AND "holderSalesUserId" = ${holderId}
                  ORDER BY "cardNumber" LIMIT ${dto.count} FOR UPDATE SKIP LOCKED`
              : await tx.$queryRaw<{ id: string }[]>`
                  SELECT id FROM scratch_cards
                  WHERE "clientId" = ${clientId} AND "campaignId" = ${campaignId} AND "clubId" = ${dto.clubId}
                    AND status = 'IN_POOL' AND "holderSalesUserId" IS NULL
                  ORDER BY "cardNumber" LIMIT ${dto.count} FOR UPDATE SKIP LOCKED`;
          if (claimed.length < dto.count) {
            const owner = holderId != null ? 'You hold' : 'The campaign pool has';
            throw new ConflictException(
              `${owner} only ${plural(claimed.length, `free ${club.name} card`)} right now — ${dto.count} requested. Nothing was moved. ` +
                `(Cards being redeemed or moved by someone else at this moment are not counted; try again in a moment if that may be the case.)`,
            );
          }
          // Defensive re-check after the card locks (the key lock above already serialised same-key twins).
          const again = await this.findReplay(tx, clientId, campaignId, user.sub, dto.idempotencyKey, want);
          if (again) return again;
          const ids = claimed.map((c) => c.id);
          if (holderId != null) {
            // The holder's stored path ends at them (SALES or ZONAL) ⇒ append the chain below them.
            await tx.$executeRaw`
              UPDATE scratch_cards SET "holderSalesUserId" = ${dto.toSalesUserId},
                "allocPath" = "allocPath" || ${chain}::text[], "updatedAt" = now()
              WHERE id = ANY(${ids}::text[])`;
          } else {
            await tx.$executeRaw`
              UPDATE scratch_cards SET status = 'HELD'::"ScratchCardStatus", "holderSalesUserId" = ${dto.toSalesUserId},
                "allocPath" = ${chain}::text[], "allocFromPool" = true, "updatedAt" = now()
              WHERE id = ANY(${ids}::text[])`;
          }
          const hops = allocationHops(mv, chain, dto.count);
          const alloc = await this.writeMove(tx, user, clientId, campaignId, dto.idempotencyKey, {
            kind: 'ALLOCATE',
            clubId: dto.clubId,
            from: want.from,
            to: dto.toSalesUserId,
            cardIds: ids,
            hops,
          });
          return this.result(tx, clientId, alloc.id, false);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60_000, maxWait: 10_000 },
      );
    } catch (e) {
      return this.replayOnDuplicate(e, clientId, campaignId, user.sub, dto.idempotencyKey, want);
    }
  }

  async retrieve(user: JwtPayload, campaignId: string, dto: { idempotencyKey: string; clubId: string; fromSalesUserId: string; count: number }): Promise<MoveResult> {
    const actor = await this.actor(user);
    await this.refuseTierHidden(user, actor.clientId);
    const mover = this.moverOf(actor);
    const clientId = actor.clientId;
    await this.campaign(this.prisma, clientId, campaignId);
    const callerId = holderIdOf(mover);
    const want = { kind: 'RETRIEVE' as const, clubId: dto.clubId, from: dto.fromSalesUserId, to: callerId, count: dto.count };
    const fast = await this.findReplay(this.prisma, clientId, campaignId, user.sub, dto.idempotencyKey, want);
    if (fast) return fast;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const done = await this.lockIdempotencyKey(tx, clientId, campaignId, user.sub, dto.idempotencyKey, want);
          if (done) return done;
          await this.lockOpenCampaign(tx, clientId, campaignId, actor.kind);
          const club = await this.club(tx, clientId, campaignId, dto.clubId);
          const mv = await this.zoneNow(tx, clientId, user, mover, true);
          const edges = await this.hierarchyFor(tx, clientId, mv);
          this.assertRetrievable(mv, dto.fromSalesUserId, edges);
          const cards = await this.claimForRetrieval(tx, clientId, campaignId, dto.clubId, dto.fromSalesUserId, callerId, dto.count, true);
          if (cards.length < dto.count) {
            const people = await this.people(tx, clientId, [dto.fromSalesUserId]);
            const who = ScratchAllocationService.ref(dto.fromSalesUserId, people)!.name;
            throw new ConflictException(
              `${who} holds only ${plural(cards.length, `free ${club.name} card`)} right now — ${dto.count} requested. Nothing was moved. ` +
                `(Redeemed cards cannot be retrieved; cards being redeemed or moved at this moment are not counted.)`,
            );
          }
          const again = await this.findReplay(tx, clientId, campaignId, user.sub, dto.idempotencyKey, want);
          if (again) return again;
          let plan: ReturnType<typeof planRetrieval>;
          try {
            plan = planRetrieval(mv, dto.fromSalesUserId, cards, edges);
          } catch (e) {
            ruleToHttp(e);
          }
          for (const g of plan.groups) {
            if (callerId) {
              await tx.$executeRaw`
                UPDATE scratch_cards SET "holderSalesUserId" = ${callerId}, "allocPath" = ${g.newPath}::text[],
                  "allocFromPool" = ${g.newFromPool}, "updatedAt" = now()
                WHERE id = ANY(${g.cardIds}::text[])`;
            } else {
              await tx.$executeRaw`
                UPDATE scratch_cards SET status = 'IN_POOL'::"ScratchCardStatus", "holderSalesUserId" = NULL,
                  "allocPath" = '{}'::text[], "allocFromPool" = false, "updatedAt" = now()
                WHERE id = ANY(${g.cardIds}::text[])`;
            }
          }
          const alloc = await this.writeMove(tx, user, clientId, campaignId, dto.idempotencyKey, {
            kind: 'RETRIEVE',
            clubId: dto.clubId,
            from: dto.fromSalesUserId,
            to: callerId,
            cardIds: cards.map((c) => c.id),
            hops: plan.hops,
          });
          return this.result(tx, clientId, alloc.id, false);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60_000, maxWait: 10_000 },
      );
    } catch (e) {
      return this.replayOnDuplicate(e, clientId, campaignId, user.sub, dto.idempotencyKey, want);
    }
  }

  /**
   * SALES: holder must be strictly below the caller (removed reps included — M3). ZONAL: holder in the caller's zone
   * (removed included), never the caller (`assertZonalRetrievable`). Pool operator: any tenant SalesUser.
   */
  private assertRetrievable(mover: AllocationActor, fromId: string, edges: ZonalEdge[]): void {
    if (!edges.some((e) => e.id === fromId)) throw new NotFoundException('That person is not in this brand’s sales team.');
    if (mover.kind === 'ZONAL') {
      try {
        assertZonalRetrievable(mover, fromId, edges);
      } catch (e) {
        ruleToHttp(e);
      }
    }
    if (mover.kind === 'SALES') {
      if (mover.salesUserId === fromId) throw new UnprocessableEntityException('You cannot retrieve cards from yourself.');
      if (!descendantSalesUserIds(mover.salesUserId, edges, { includeDeleted: true }).has(fromId)) {
        throw new ForbiddenException('That person is not in your team — you can only retrieve cards from people below you.');
      }
    }
  }

  private async claimForRetrieval(
    db: Db,
    clientId: string,
    campaignId: string,
    clubId: string,
    fromId: string,
    callerId: string | null,
    count: number,
    lock: boolean,
  ) {
    const pref = callerId ?? '';
    const lockSql = lock ? Prisma.sql`FOR UPDATE SKIP LOCKED` : Prisma.empty;
    return db.$queryRaw<{ id: string; cardNumber: string; allocPath: string[]; allocFromPool: boolean }[]>`
      SELECT id, "cardNumber", "allocPath", "allocFromPool" FROM scratch_cards
      WHERE "clientId" = ${clientId} AND "campaignId" = ${campaignId} AND "clubId" = ${clubId}
        AND status = 'HELD' AND "holderSalesUserId" = ${fromId}
      ORDER BY CASE WHEN ${pref} = ANY("allocPath") THEN 0 ELSE 1 END, "cardNumber"
      LIMIT ${count} ${lockSql}`;
  }

  private async writeMove(
    tx: Prisma.TransactionClient,
    user: JwtPayload,
    clientId: string,
    campaignId: string,
    idempotencyKey: string,
    m: { kind: 'ALLOCATE' | 'RETRIEVE'; clubId: string; from: string | null; to: string | null; cardIds: string[]; hops: HopSpec[] },
  ) {
    const alloc = await tx.scratchAllocation.create({
      data: {
        clientId,
        campaignId,
        clubId: m.clubId,
        kind: m.kind,
        fromSalesUserId: m.from,
        toSalesUserId: m.to,
        count: m.cardIds.length,
        cardIds: m.cardIds,
        actorUserId: user.sub,
        idempotencyKey,
      },
      select: { id: true },
    });
    await tx.scratchAllocationHop.createMany({
      data: m.hops.map((h, i) => ({ clientId, allocationId: alloc.id, kind: h.kind ?? m.kind, seq: i + 1, fromSalesUserId: h.from, toSalesUserId: h.to, count: h.count })),
    });
    await tx.auditLog.create({
      data: {
        actorId: user.sub,
        action: 'CREATE',
        entityType: 'ScratchAllocation',
        entityId: alloc.id,
        newValues: {
          kind: m.kind,
          campaignId,
          clubId: m.clubId,
          fromSalesUserId: m.from,
          toSalesUserId: m.to,
          count: m.cardIds.length,
          hops: m.hops.map((h) => ({ kind: h.kind ?? m.kind, from: h.from, to: h.to, count: h.count })),
        } as Prisma.InputJsonValue,
        metadata: { clientId, idempotencyKey, actorRole: user.role, assumed: user.assumed === true },
      },
    });
    return alloc;
  }

  /**
   * The FIRST statement of every allocate / retrieve transaction (storm fix, 2026-12-10): a transaction-scoped advisory
   * lock on the idempotency key — (campaign, actor, key) for a screen key, (campaign, key) for a campaign-wide bulk row
   * key — then the replay check. Without it, same-key twins ran side by side: the campaign / position locks are FOR SHARE
   * (they do not serialise two moves) and the card claim is SKIP LOCKED, so a twin skipped the winner's still-locked
   * cards and failed the availability check ("You hold only 1 free … card") before it could see the winner's row. With
   * it, a twin waits until the winner commits (the lock is released at commit / rollback), then — READ COMMITTED, a new
   * statement snapshot — finds the committed movement and replays it; if the winner rolled back, the twin proceeds as
   * the first. Lock order is always key lock → campaign row → position row → cards, so no new deadlock cycle.
   */
  private async lockIdempotencyKey(
    tx: Prisma.TransactionClient,
    clientId: string,
    campaignId: string,
    actorUserId: string,
    idempotencyKey: string,
    want: { kind: 'ALLOCATE' | 'RETRIEVE'; clubId: string; from: string | null; to: string | null; count: number },
  ): Promise<MoveResult | null> {
    const lockKey = isBulkKey(idempotencyKey) ? `${campaignId}:${idempotencyKey}` : `${campaignId}:${actorUserId}:${idempotencyKey}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    return this.findReplay(tx, clientId, campaignId, actorUserId, idempotencyKey, want);
  }

  /** Same per-user key ⇒ the first result; the key reused for a DIFFERENT request ⇒ loud 409 (never a silent replay). */
  private async findReplay(
    db: Db,
    clientId: string,
    campaignId: string,
    actorUserId: string,
    idempotencyKey: string,
    want: { kind: 'ALLOCATE' | 'RETRIEVE'; clubId: string; from: string | null; to: string | null; count: number },
  ): Promise<MoveResult | null> {
    const select = { id: true, clientId: true, kind: true, clubId: true, fromSalesUserId: true, toSalesUserId: true, count: true } as const;
    // A bulk-allocation row key is campaign-wide (any actor — re-audit B1); every other key is per user.
    const prior = isBulkKey(idempotencyKey)
      ? await db.scratchAllocation.findFirst({ where: { campaignId, idempotencyKey }, select, orderBy: { createdAt: 'asc' } })
      : await db.scratchAllocation.findUnique({ where: { campaignId_actorUserId_idempotencyKey: { campaignId, actorUserId, idempotencyKey } }, select });
    if (!prior || prior.clientId !== clientId) return null;
    if (
      prior.kind !== want.kind ||
      prior.clubId !== want.clubId ||
      prior.fromSalesUserId !== want.from ||
      prior.toSalesUserId !== want.to ||
      prior.count !== want.count
    ) {
      throw new ConflictException('This request id was already used for a different card movement. Reload the page and try again.');
    }
    return this.result(db, clientId, prior.id, true);
  }

  private async replayOnDuplicate(
    e: unknown,
    clientId: string,
    campaignId: string,
    actorUserId: string,
    idempotencyKey: string,
    want: { kind: 'ALLOCATE' | 'RETRIEVE'; clubId: string; from: string | null; to: string | null; count: number },
  ): Promise<MoveResult> {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const replay = await this.findReplay(this.prisma, clientId, campaignId, actorUserId, idempotencyKey, want);
      if (replay) return replay;
    }
    throw e;
  }

  private async result(db: Db, clientId: string, allocationId: string, replayed: boolean): Promise<MoveResult> {
    const a = await db.scratchAllocation.findFirst({
      where: { id: allocationId, clientId },
      select: {
        id: true,
        kind: true,
        clubId: true,
        count: true,
        fromSalesUserId: true,
        toSalesUserId: true,
        club: { select: { name: true } },
        hops: { select: { seq: true, kind: true, fromSalesUserId: true, toSalesUserId: true, count: true }, orderBy: { seq: 'asc' } },
      },
    });
    if (!a) throw new NotFoundException('Movement not found.');
    const ids = new Set<string>();
    for (const id of [a.fromSalesUserId, a.toSalesUserId, ...a.hops.flatMap((h) => [h.fromSalesUserId, h.toSalesUserId])]) if (id) ids.add(id);
    const people = await this.people(db, clientId, [...ids]);
    const R = (id: string | null) => ScratchAllocationService.ref(id, people);
    const dropped = new Map<string, number>();
    // Only RETRIEVE hops drop a level — a re-parent retrieval's ALLOCATE hops (down to the caller) raise them.
    if (a.kind === 'RETRIEVE') for (const h of a.hops) if (h.kind === 'RETRIEVE' && h.fromSalesUserId) dropped.set(h.fromSalesUserId, (dropped.get(h.fromSalesUserId) ?? 0) + h.count);
    const from = R(a.fromSalesUserId);
    const to = R(a.toSalesUserId);
    const cards = plural(a.count, `${a.club.name} card`);
    const message =
      a.kind === 'ALLOCATE'
        ? `${cards} allocated ${from ? `from ${from.name} ` : 'from the campaign pool '}to ${to!.name}.`
        : `${cards} retrieved from ${from!.name} ${to ? `to ${to.name}` : 'back to the campaign pool'}.`;
    return {
      allocationId: a.id,
      kind: a.kind,
      replayed,
      clubId: a.clubId,
      clubName: a.club.name,
      count: a.count,
      from,
      to,
      hops: a.hops.map((h) => ({ seq: h.seq, kind: h.kind, from: R(h.fromSalesUserId), to: R(h.toSalesUserId), count: h.count })),
      levelsDropped: [...dropped.entries()].map(([id, count]) => ({ person: R(id)!, count })),
      message: replayed ? `${message} (Already done — this is the earlier result.)` : message,
    };
  }

  // ── Reads ───────────────────────────────────────────────────────────────────────────────────

  /**
   * Campaigns the allocate screen can pick (newest first) with their live state — every reader role of the tenant.
   * (WP-W7's `GET /me` may later carry the same list; this keeps the allocate screen self-contained.)
   */
  async campaigns(user: JwtPayload) {
    const actor = await this.actor(user);
    await this.refuseTierHidden(user, actor.clientId);
    const rows = await this.prisma.scratchCampaign.findMany({
      where: { clientId: actor.clientId },
      select: { id: true, name: true, code: true, redemptionOn: true, startsAt: true, endsAt: true },
      orderBy: { startsAt: 'desc' },
    });
    const features = await this.features(this.prisma, actor.clientId);
    return rows.map((c) => {
      const liveState = campaignLiveState(c, features);
      return { id: c.id, name: c.name, code: c.code, startsAt: c.startsAt, endsAt: c.endsAt, liveState, live: liveState === 'LIVE' };
    });
  }

  /** Read-only preview of a retrieval: which cards would move and which levels drop (no locks, no writes — M6). */
  async previewRetrieval(user: JwtPayload, campaignId: string, q: { clubId: string; fromSalesUserId: string; count: number }) {
    const actor = await this.actor(user);
    await this.refuseTierHidden(user, actor.clientId);
    const mover = this.moverOf(actor);
    const clientId = actor.clientId;
    await this.campaign(this.prisma, clientId, campaignId);
    const club = await this.club(this.prisma, clientId, campaignId, q.clubId);
    const mv = await this.zoneNow(this.prisma, clientId, user, mover, false);
    const edges = await this.hierarchyFor(this.prisma, clientId, mv);
    this.assertRetrievable(mv, q.fromSalesUserId, edges);
    const callerId = holderIdOf(mover);
    const cards = await this.claimForRetrieval(this.prisma, clientId, campaignId, q.clubId, q.fromSalesUserId, callerId, q.count, false);
    let plan: ReturnType<typeof planRetrieval>;
    try {
      plan = planRetrieval(mv, q.fromSalesUserId, cards, edges);
    } catch (e) {
      ruleToHttp(e);
    }
    const ids = new Set<string>([q.fromSalesUserId, ...(callerId ? [callerId] : []), ...plan.levelsDropped.map((l) => l.salesUserId)]);
    const people = await this.people(this.prisma, clientId, [...ids]);
    const R = (id: string | null) => ScratchAllocationService.ref(id, people);
    const levelsDropped = plan.levelsDropped.map((l) => ({ person: R(l.salesUserId)!, count: l.count }));
    const from = R(q.fromSalesUserId)!;
    const short = cards.length < q.count;
    const dest = callerId ? 'you' : 'the campaign pool';
    const summary = short
      ? `${from.name} holds only ${plural(cards.length, `free ${club.name} card`)} — ${q.count} requested. Nothing will be moved.`
      : `${plural(q.count, `${club.name} card`)} will move from ${from.name} to ${dest}. ` +
        `These counts drop: ${levelsDropped.map((l) => `${l.person.name}${l.person.removed ? ' (removed)' : ''} −${l.count}`).join(', ')}.`;
    return {
      clubId: club.id,
      clubName: club.name,
      requested: q.count,
      available: cards.length,
      short,
      from,
      to: callerId ? R(callerId) : null,
      wholePathReversed: plan.groups.filter((g) => !g.callerOnPath).reduce((n, g) => n + g.cardIds.length, 0),
      levelsDropped,
      summary,
    };
  }

  /**
   * Balance + team view (§5.2 `GET …/team`, §7.1 /scratch/allocate). Scope: SALES = their downline (minus self);
   * pool operators + MIS = the whole tenant. Removed users are never in `members` (live only — old clients unchanged).
   *
   * Response (additive since 2026-12-07 — old fields keep their meaning):
   *   - `members`        live people in scope (unchanged).
   *   - `removedHolders` removed people in scope who still HOLD cards (M3; unchanged set, now with full `teamRedeemed`).
   *   - `removedPeople`  NEW — every removed person the screen needs to draw the tree truthfully: removed holders, removed
   *                      people with any redemption in this campaign (so parent Redeemed = Σ visible children), PLUS
   *                      removed managers on the reporting chain between a listed person (live member or removed one)
   *                      and the viewer (SALES) / the top of the brand (pool + MIS). Each carries `removed: true` and
   *                      full balances INCLUDING `teamRedeemed` (same downline rule as live users — walks through removed).
   *                      A superset of `removedHolders`. SALES scope is kept exactly: only removed people strictly inside
   *                      the viewer's own downline (`descendantSalesUserIds … includeDeleted`) can ever appear.
   * Queries: a fixed number (people once, hops/held/redeemed once each) — no per-person query.
   */
  async team(user: JwtPayload, campaignId: string) {
    const actor = await this.actor(user);
    await this.refuseTierHidden(user, actor.clientId);
    const clientId = actor.clientId;
    const campaign = await this.campaign(this.prisma, clientId, campaignId);
    const features = await this.features(this.prisma, clientId);
    const liveState: CampaignLiveState = campaignLiveState(campaign, features);
    // MIS sees the campaign's own state (head office can still move cards), not "closed"; canMove stays false for them.
    const closed = allocationClosedState(actor.kind === 'READ' ? 'POOL' : actor.kind, campaign, features);
    const clubs = await this.prisma.scratchClub.findMany({
      where: { campaignId, clientId },
      select: { id: true, name: true, sortOrder: true },
      orderBy: { sortOrder: 'asc' },
    });
    const peopleAll = await this.people(this.prisma, clientId);
    const edges = [...peopleAll.values()].map((p) => ({
      id: p.id,
      reportingToId: p.reportingToId,
      deletedAt: p.deletedAt,
      isActive: p.isActive,
      levelCode: p.hierarchyLevel?.code ?? null,
    }));
    /** The viewer's own position (SALES or ZONAL) — listed as `actor.me`, never in `members`. */
    const selfId = actor.kind === 'SALES' || actor.kind === 'ZONAL' ? actor.salesUserId : null;

    let scope: Set<string>;
    let removedScope: Set<string>;
    if (actor.kind === 'ZONAL') {
      // THE zone rule: live zone members (givable / shown) and the zone incl. removed people (their cards come back).
      scope = ScratchAllocationService.zonalViewScope(actor, edges, false);
      removedScope = ScratchAllocationService.zonalViewScope(actor, edges, true);
    } else if (actor.kind === 'SALES') {
      scope = descendantSalesUserIds(actor.salesUserId, edges);
      scope.delete(actor.salesUserId);
      removedScope = descendantSalesUserIds(actor.salesUserId, edges, { includeDeleted: true });
      removedScope.delete(actor.salesUserId);
    } else {
      scope = new Set(edges.filter((e) => e.deletedAt == null).map((e) => e.id));
      removedScope = new Set(edges.map((e) => e.id));
    }
    // Removed people inside the scope (SALES: strictly within the viewer's downline; pool/MIS: the whole brand).
    const removedInScope = [...removedScope].filter((id) => peopleAll.get(id)?.deletedAt != null);
    const balances = await this.balanceMap(clientId, campaignId, edges, [
      ...scope,
      ...removedInScope,
      ...(selfId ? [selfId] : []),
    ]);
    const byClub = (id: string) => Object.fromEntries(clubs.map((c) => [c.id, balances.get(id)?.get(c.id) ?? { ...EMPTY_BALANCE }]));
    const holdsCards = (id: string) => [...(balances.get(id)?.values() ?? [])].some((b) => b.held > 0);

    // Removed people to list: holders, plus every removed manager on the chain from a listed person up to the viewer /
    // the top. The walk only ever adds ids inside `removedScope` and stops at the first node outside it (for SALES the
    // viewer themself, or anything above them) — so nobody outside the viewer's downline can be added. O(N) overall:
    // each node is climbed through at most once (`climbed`).
    // Removed redeemers too (owner 2026-12-07): someone who redeemed and left still counts in their managers' Redeemed,
    // so they are listed — a parent row then adds up from its visible children.
    const redeemedAny = (id: string) => [...(balances.get(id)?.values() ?? [])].some((b) => b.selfRedeemed > 0);
    const removedSeedIds = removedInScope.filter((id) => holdsCards(id) || redeemedAny(id));
    const needed = new Set<string>(removedSeedIds);
    const climbed = new Set<string>();
    for (const start of [...scope, ...removedSeedIds]) {
      let cur = peopleAll.get(start)?.reportingToId ?? null;
      while (cur && removedScope.has(cur) && !climbed.has(cur)) {
        climbed.add(cur);
        if (peopleAll.get(cur)?.deletedAt != null) needed.add(cur);
        cur = peopleAll.get(cur)?.reportingToId ?? null;
      }
    }

    const person = (id: string) => {
      const p = peopleAll.get(id)!;
      const mgr = p.reportingToId ? peopleAll.get(p.reportingToId) : undefined;
      return {
        id,
        name: p.user?.name ?? 'Unknown person',
        employeeCode: p.employeeCode,
        levelName: p.hierarchyLevel?.name ?? null,
        levelCode: p.hierarchyLevel?.code ?? null,
        level: p.hierarchyLevel?.level ?? null,
        reportingToId: p.reportingToId,
        reportingToName: mgr?.user?.name ?? null,
        isActive: p.isActive,
        removed: p.deletedAt != null,
        /** A zonal admin (ZTMSE) — the screens tag the row with the level's name (the client's label). */
        isZonal: isZonalLevel(p.hierarchyLevel?.code),
        balances: byClub(id),
      };
    };
    const members = [...scope]
      .map(person)
      .sort((a, b) => (a.level ?? 99) - (b.level ?? 99) || a.name.localeCompare(b.name));
    const removedPeople = [...needed]
      .map(person)
      .sort((a, b) => (a.level ?? 99) - (b.level ?? 99) || a.name.localeCompare(b.name));
    const removedHolders = removedPeople.filter((p) => Object.values(p.balances).some((b) => b.held > 0));

    const holderView = actor.kind === 'SALES' || actor.kind === 'ZONAL';
    const poolRows =
      holderView
        ? []
        : await this.prisma.scratchCard.groupBy({ by: ['clubId'], where: { campaignId, clientId, status: 'IN_POOL' }, _count: { _all: true } });
    const poolBal = balances.get(POOL_KEY);
    return {
      campaign: { id: campaign.id, name: campaign.name, code: campaign.code, liveState, live: liveState === 'LIVE',
        closedMessage: closed ? `${ALLOCATION_CLOSED_PREFIX}: ${CAMPAIGN_LIVE_MESSAGES[closed]}` : null,
        /** Not live, but open to head office / Gifsy (shown to them and MIS); null otherwise. */
        openNote: !closed && liveState !== 'LIVE' ? `${CAMPAIGN_LIVE_MESSAGES[liveState]} ${POOL_ONLY_NOTE}` : null },
      clubs,
      actor: {
        kind: actor.kind,
        canMove: actor.kind !== 'READ' && !closed,
        me: selfId ? person(selfId) : null,
        /**
         * ZONAL only (additive 2026-12-10; null for everyone else): the zone the zonal admin works in — its ZNM (null
         * when not set) and the zone status (`OK` | `NO_ZONE` | `ZNM_INACTIVE` | `ZNM_REMOVED` | `ZNM_INVALID`); `label` =
         * the client's name for the level (Pladis "ZTMSE"). Giving needs `OK` or `ZNM_INACTIVE`; taking back also works
         * for a removed ZNM.
         */
        zone:
          actor.kind === 'ZONAL'
            ? {
                znm: ScratchAllocationService.ref(actor.znmId, peopleAll), // null when no zone / an invalid link
                status: actor.zoneStatus,
                label: actor.label,
              }
            : null,
      },
      pool:
        holderView
          ? null
          : Object.fromEntries(
              clubs.map((c) => [c.id, { inPool: poolRows.find((r) => r.clubId === c.id)?._count._all ?? 0, allocatedFromPool: poolBal?.get(c.id)?.allocated ?? 0 }]),
            ),
      members,
      removedHolders,
      removedPeople,
      removedHeldTotal: removedHolders.reduce((n, p) => n + Object.values(p.balances).reduce((m, b) => m + b.held, 0), 0),
    };
  }

  /** M3 dashboard tile: "Cards held by removed users: N" in the caller's scope, per club and per removed user. */
  /**
   * GET /scratch/campaigns/:id/removed-holders — per club, so a tier-hidden caller (SALES_ISR + "Hide the tier") is
   * refused (audit 2026-12-08). The dashboard reads `removedHoldersInternal` and masks the clubs itself.
   */
  async removedHolders(user: JwtPayload, campaignId: string) {
    const actor = await this.actor(user);
    await this.refuseTierHidden(user, actor.clientId);
    return this.removedHoldersInternal(user, campaignId);
  }

  /** The removed-holders figures WITHOUT the tier refusal — for the dashboard, which masks clubs for hidden callers. */
  async removedHoldersInternal(user: JwtPayload, campaignId: string) {
    const actor = await this.actor(user);
    const clientId = actor.clientId;
    await this.campaign(this.prisma, clientId, campaignId);
    const edges = actor.kind === 'ZONAL' ? await this.hierarchyFor(this.prisma, clientId, this.moverOf(actor)) : await loadSalesHierarchy(this.prisma, clientId);
    const removed = new Set(edges.filter((e) => e.deletedAt != null).map((e) => e.id));
    let scope = removed;
    if (actor.kind === 'ZONAL') {
      const zone = ScratchAllocationService.zonalViewScope(actor, edges as ZonalEdge[], true);
      scope = new Set([...removed].filter((id) => zone.has(id)));
    } else if (actor.kind === 'SALES') {
      const below = descendantSalesUserIds(actor.salesUserId, edges, { includeDeleted: true });
      scope = new Set([...removed].filter((id) => below.has(id) && id !== actor.salesUserId));
    }
    if (scope.size === 0) return { total: 0, byClub: [], rows: [] };
    const held = await this.prisma.scratchCard.groupBy({
      by: ['holderSalesUserId', 'clubId'],
      where: { campaignId, clientId, status: 'HELD', holderSalesUserId: { in: [...scope] } },
      _count: { _all: true },
    });
    const clubs = await this.prisma.scratchClub.findMany({ where: { campaignId, clientId }, select: { id: true, name: true } });
    const clubName = new Map(clubs.map((c) => [c.id, c.name]));
    const people = await this.people(this.prisma, clientId, [...new Set(held.map((h) => h.holderSalesUserId!))]);
    const rows = held.map((h) => ({
      salesUserId: h.holderSalesUserId!,
      name: people.get(h.holderSalesUserId!)?.user?.name ?? 'Unknown person',
      employeeCode: people.get(h.holderSalesUserId!)?.employeeCode ?? null,
      clubId: h.clubId,
      clubName: clubName.get(h.clubId) ?? h.clubId,
      count: h._count._all,
    }));
    const byClubMap = new Map<string, number>();
    for (const r of rows) byClubMap.set(r.clubId, (byClubMap.get(r.clubId) ?? 0) + r.count);
    return {
      total: rows.reduce((n, r) => n + r.count, 0),
      byClub: [...byClubMap.entries()].map(([clubId, count]) => ({ clubId, clubName: clubName.get(clubId) ?? clubId, count })),
      rows,
    };
  }

  /**
   * The Card Distribution Overview's figures for EVERY person of the brand (removed included) — the SAME `balanceMap`
   * `team()` uses (tree Allocated = `received`, Redeemed = `selfRedeemed + teamRedeemed`), so the Summary rates
   * (ScratchReportsService.dashboard → summary-insights.ts) always agree with the Allocate screen. No access check and
   * no scope here: the caller has already resolved its viewer and picks the rows its scope allows. Tenant-scoped.
   */
  async distributionBalances(clientId: string, campaignId: string) {
    const peopleAll = await this.people(this.prisma, clientId);
    const edges = [...peopleAll.values()].map((p) => ({ id: p.id, reportingToId: p.reportingToId, deletedAt: p.deletedAt, isActive: p.isActive }));
    const balances = await this.balanceMap(clientId, campaignId, edges, edges.map((e) => e.id));
    const people = [...peopleAll.values()].map((p) => ({
      id: p.id,
      name: p.user?.name ?? 'Unknown person',
      employeeCode: p.employeeCode ?? null,
      reportingToId: p.reportingToId,
      isActive: p.isActive,
      removed: p.deletedAt != null,
      levelCode: p.hierarchyLevel?.code ?? null,
      levelName: p.hierarchyLevel?.name ?? null,
      level: p.hierarchyLevel?.level ?? null,
    }));
    return { people, edges, balances };
  }

  /** Derived balances (§2.3) for the given users (team-redeemed computed for them only). */
  private async balanceMap(
    clientId: string,
    campaignId: string,
    edges: { id: string; reportingToId: string | null; deletedAt: Date | null }[],
    teamFor: string[],
  ): Promise<Map<string, Map<string, ClubBalance>>> {
    const hopRows = await this.prisma.$queryRaw<{ clubId: string; kind: 'ALLOCATE' | 'RETRIEVE'; from: string | null; to: string | null; count: bigint | number }[]>`
      SELECT a."clubId" AS "clubId", h.kind::text AS kind, h."fromSalesUserId" AS "from", h."toSalesUserId" AS "to", SUM(h.count) AS count
      FROM scratch_allocation_hops h JOIN scratch_allocations a ON a.id = h."allocationId"
      WHERE a."campaignId" = ${campaignId} AND a."clientId" = ${clientId} AND h."clientId" = ${clientId}
      GROUP BY 1, 2, 3, 4`;
    const hops: HopAggregate[] = hopRows.map((r) => ({ clubId: r.clubId, kind: r.kind, from: r.from, to: r.to, count: Number(r.count) }));
    const heldRows = await this.prisma.scratchCard.groupBy({
      by: ['holderSalesUserId', 'clubId'],
      where: { campaignId, clientId, status: 'HELD' },
      _count: { _all: true },
    });
    const redRows = await this.prisma.scratchRedemption.groupBy({
      by: ['redeemedBySalesUserId', 'clubId'],
      // A deleted redemption's cards are back in the rep's hand (HELD) — never counted as redeemed too.
      where: { campaignId, clientId, ...LIVE_REDEMPTION },
      _sum: { cardCount: true },
    });
    return computeBalances({
      hops,
      held: heldRows.filter((r) => r.holderSalesUserId).map((r) => ({ salesUserId: r.holderSalesUserId!, clubId: r.clubId, count: r._count._all })),
      redeemed: redRows.map((r) => ({ salesUserId: r.redeemedBySalesUserId, clubId: r.clubId, count: r._sum.cardCount ?? 0 })),
      edges,
      teamFor,
    });
  }
}
