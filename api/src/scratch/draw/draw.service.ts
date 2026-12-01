import { ConflictException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { HIERARCHY_MAX_HOPS } from '../../sales/sales-hierarchy-access.helper';
import { cryptoRng, DrawRng, InvalidPoolStateError, pickDenominations, PoolExhaustedError, UNZONED } from './pick-denominations';
import { ZONE_LEVEL_CODE, ZoneWalkNode, zoneWalk } from './zone-of';

type Tx = Prisma.TransactionClient;

export interface DrawValuesInput {
  clientId: string;
  campaignId: string;
  clubId: string;
  /** From `resolveZoneKey` — the rep's ZNM SalesUser id; 'UNZONED' when no ZNM is at/above the rep. */
  zoneKey: string;
  /** Number of values to draw (= cards claimed, 1..6). */
  count: number;
}

export interface DrawValuesResult {
  /** `count` amounts in paise, random order. */
  values: bigint[];
  zoneKey: string;
  /** Picks the pool forced off the zone's target ratio (design §3.4) — surface it, never drop it. */
  forcedOffRatio: number;
}

export interface AssignValuesInput {
  clientId: string;
  campaignId: string;
  clubId: string;
  zoneKey: string;
  /** The cards just claimed by the redemption (already locked FOR UPDATE by the caller). Order = slot order. */
  cardIds: string[];
  /** drawnAt stamp (default: now). */
  now?: Date;
}

export interface AssignValuesResult {
  /** One entry per card id, in the order given. */
  cards: Array<{ cardId: string; amountPaise: bigint }>;
  totalPaise: bigint;
  zoneKey: string;
  forcedOffRatio: number;
  /** true ⇒ every card already carried a value (a replay): nothing was drawn, the STORED values are returned. */
  replay: boolean;
}

interface PoolRow {
  id: string;
  amountPaise: bigint;
  totalCount: number;
  drawnCount: number;
}

/**
 * Server-side value draw (SCRATCH-CARD-MODULE-DESIGN.md §3.3, D1′ + D2′) — TENANT-SCOPED. Called by the redemption
 * transaction (W5) AFTER the cards are claimed; it never opens its own transaction.
 *
 * Locking: the club's ScratchDenomination rows are taken `FOR UPDATE` (ordered by amount) — this serialises every
 * draw of the club AND card creation / batch cancel (which lock the same rows). The zone tally is read and written
 * under that lock. Lock order across the module: campaign → (cards) → club → denominations.
 *
 * Writes: `drawnCount += Δ` per amount with a guard `drawnCount + Δ <= totalCount` (plus the DB CHECK), and
 * `ScratchZoneDraw.count += Δ` (upsert). A rollback of the caller's transaction rolls the draw back.
 */
@Injectable()
export class ScratchDrawService {
  /** Test seam: production always uses node:crypto. */
  protected rng: DrawRng = cryptoRng;
  private readonly logger = new Logger(ScratchDrawService.name);

  /** Draw `count` values for one zone of one club. Throws 409 if the pool can't supply them (never a short draw). */
  async drawValues(tx: Tx, input: DrawValuesInput): Promise<DrawValuesResult> {
    const { clientId, campaignId, clubId, count } = input;
    const zoneKey = input.zoneKey?.trim() ? input.zoneKey : UNZONED;
    const pool = await tx.$queryRaw<PoolRow[]>`
      SELECT id, "amountPaise", "totalCount", "drawnCount"
      FROM scratch_denominations
      WHERE "clubId" = ${clubId} AND "clientId" = ${clientId} AND "campaignId" = ${campaignId}
      ORDER BY "amountPaise"
      FOR UPDATE`;
    const tally = await tx.scratchZoneDraw.findMany({
      where: { clientId, clubId, zoneKey },
      select: { amountPaise: true, count: true },
    });
    const zoneCount = new Map(tally.map((t) => [t.amountPaise, t.count]));

    let picked;
    try {
      picked = pickDenominations(
        pool.map((p) => ({
          amountPaise: BigInt(p.amountPaise),
          total: Number(p.totalCount),
          drawn: Number(p.drawnCount),
          zoneCount: zoneCount.get(BigInt(p.amountPaise)) ?? 0,
        })),
        count,
        this.rng,
      );
    } catch (e) {
      if (e instanceof PoolExhaustedError) {
        throw new ConflictException({ message: e.message, details: { requested: e.requested, remaining: e.remaining, clubId } });
      }
      if (e instanceof InvalidPoolStateError) throw new InternalServerErrorException(`Card pool is inconsistent: ${e.message}`);
      throw e;
    }

    const byAmount = new Map(pool.map((p) => [BigInt(p.amountPaise), p]));
    for (const [amount, n] of picked.delta) {
      const row = byAmount.get(amount)!;
      const updated = await tx.$executeRaw`
        UPDATE scratch_denominations
        SET "drawnCount" = "drawnCount" + ${n}, "updatedAt" = now()
        WHERE id = ${row.id} AND "drawnCount" + ${n} <= "totalCount"`;
      if (updated !== 1) {
        // Unreachable under the row lock — refuse loudly rather than over-draw.
        throw new ConflictException(`The card pool changed while drawing (amount ${amount} paise). Nothing was drawn — try again.`);
      }
      await tx.scratchZoneDraw.upsert({
        where: { clubId_zoneKey_amountPaise: { clubId, zoneKey, amountPaise: amount } },
        create: { clientId, campaignId, clubId, zoneKey, amountPaise: amount, count: n },
        update: { count: { increment: n } },
      });
    }
    return { values: picked.values, zoneKey, forcedOffRatio: picked.forcedOffRatio };
  }

  /**
   * Draw and WRITE values onto claimed cards (amountPaise, zoneKey, drawnAt) — never re-rolls:
   *  - every card already valued ⇒ replay: returns the stored values, draws nothing;
   *  - some valued, some not ⇒ 409 (inconsistent; nothing changes);
   *  - card missing / other tenant / campaign / club ⇒ 404 listing the ids.
   * Status / slot / redemption fields are the caller's (W5) to set in the same transaction.
   */
  async assignValuesToCards(tx: Tx, input: AssignValuesInput): Promise<AssignValuesResult> {
    const { clientId, campaignId, clubId, cardIds } = input;
    const zoneKey = input.zoneKey?.trim() ? input.zoneKey : UNZONED;
    if (!cardIds.length) throw new ConflictException('No cards to draw values for.');
    if (new Set(cardIds).size !== cardIds.length) throw new ConflictException('The same card was listed twice for one draw.');

    // Cards first (the caller already holds them; re-locking in the same tx is a no-op), then the pool.
    await tx.$queryRaw`
      SELECT id FROM scratch_cards
      WHERE id IN (${Prisma.join(cardIds)}) AND "clientId" = ${clientId}
      ORDER BY id
      FOR UPDATE`;
    const rows = await tx.scratchCard.findMany({
      where: { id: { in: cardIds }, clientId, campaignId, clubId },
      select: { id: true, amountPaise: true, zoneKey: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const missing = cardIds.filter((id) => !byId.has(id));
    if (missing.length) throw new NotFoundException(`Card(s) not found in this club: ${missing.join(', ')}.`);

    const valued = rows.filter((r) => r.amountPaise != null);
    if (valued.length === rows.length) {
      const cards = cardIds.map((id) => ({ cardId: id, amountPaise: byId.get(id)!.amountPaise! }));
      // Replay: the STORED zone key (a snapshot from the original draw) — never the freshly resolved one, which may
      // differ if the hierarchy changed since.
      const storedZone = byId.get(cardIds[0])!.zoneKey ?? UNZONED;
      return { cards, totalPaise: cards.reduce((s, c) => s + c.amountPaise, 0n), zoneKey: storedZone, forcedOffRatio: 0, replay: true };
    }
    if (valued.length > 0) {
      throw new ConflictException(
        `${valued.length} of ${rows.length} cards already have a value — values are never re-drawn. Nothing was changed.`,
      );
    }

    const drawn = await this.drawValues(tx, { clientId, campaignId, clubId, zoneKey, count: cardIds.length });
    const now = input.now ?? new Date();
    const cards = cardIds.map((cardId, i) => ({ cardId, amountPaise: drawn.values[i] }));
    for (const c of cards) {
      const n = await tx.scratchCard.updateMany({
        where: { id: c.cardId, clientId, amountPaise: null },
        data: { amountPaise: c.amountPaise, zoneKey, drawnAt: now },
      });
      if (n.count !== 1) throw new ConflictException('A card changed while its value was being drawn. Nothing was drawn — try again.');
    }
    return { cards, totalPaise: cards.reduce((s, c) => s + c.amountPaise, 0n), zoneKey, forcedOffRatio: drawn.forcedOffRatio, replay: false };
  }

  /**
   * Zone of a redemption (design §3.2, owner 2026-12-01): the id of the nearest ZNM-level SalesUser at or above the
   * rep, walking `reportingTo` through deleted / inactive nodes; none ⇒ 'UNZONED'. `SalesUser.zone` is NOT read.
   *
   * Runs inside the redemption transaction, so it reads ONLY the rep's own chain: one recursive query up
   * `reportingToId`, tenant-scoped at every step (people AND levels), at most HIERARCHY_MAX_HOPS managers deep, and
   * stopping at the first ZNM — ≤ 21 index lookups instead of loading the whole tenant. The rows are then walked by
   * the same `zoneWalk` the Zones view uses, so both agree. No `deletedAt` / `isActive` filter (vacant managers and
   * a vacant ZNM are walked through / counted). A broken chain is logged loudly with the broken edge and is listed in
   * the Zones view ("broken reporting chain"); the redemption itself still goes ahead as UNZONED.
   */
  async resolveZoneKey(db: Tx, clientId: string, salesUserId: string): Promise<string> {
    const rows = await db.$queryRaw<Array<{ id: string; reportingToId: string | null; code: string | null }>>`
      WITH RECURSIVE chain (id, "reportingToId", code, depth) AS (
        SELECT su.id, su."reportingToId", hl.code, 0
        FROM sales_users su
        LEFT JOIN sales_hierarchy_levels hl ON hl.id = su."hierarchyLevelId" AND hl."clientId" = ${clientId}
        WHERE su.id = ${salesUserId} AND su."clientId" = ${clientId}
        UNION ALL
        SELECT p.id, p."reportingToId", hl.code, c.depth + 1
        FROM chain c
        JOIN sales_users p ON p.id = c."reportingToId" AND p."clientId" = ${clientId}
        LEFT JOIN sales_hierarchy_levels hl ON hl.id = p."hierarchyLevelId" AND hl."clientId" = ${clientId}
        WHERE c.depth < ${HIERARCHY_MAX_HOPS} AND UPPER(TRIM(COALESCE(c.code, ''))) <> ${ZONE_LEVEL_CODE}
      )
      SELECT id, "reportingToId", code FROM chain ORDER BY depth`;
    const byId = new Map<string, ZoneWalkNode>();
    for (const r of rows) {
      if (!byId.has(r.id)) byId.set(r.id, { id: r.id, reportingToId: r.reportingToId, hierarchyLevel: r.code == null ? null : { code: r.code } });
    }
    const walk = zoneWalk(salesUserId, byId);
    if (walk.broken) {
      this.logger.warn(
        `Scratch zone: broken reporting chain for sales user ${salesUserId} (tenant ${clientId}) — ${walk.broken.reason} at ` +
          `${walk.broken.from ?? '(the rep)'} → ${walk.broken.to ?? '(none)'}; drawn as UNZONED. Fix the Employee Hierarchy.`,
      );
    }
    return walk.key;
  }
}
