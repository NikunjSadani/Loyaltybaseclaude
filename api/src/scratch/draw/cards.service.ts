import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AuditAction, Prisma, ScratchStockSource } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { problemRowsEcho } from '../../common/upload-echo';
import {
  batchProblems,
  buildCardsTemplate,
  CANCEL_GONE_LIVE,
  CardLine,
  cardsPreviewId,
  ClubRef,
  countReason,
  denominationToPaise,
  formatRupees,
  generateCardNumbers,
  parseCardsFile,
  RejectedCardsRow,
} from './cards.rules';
import type { CreateScratchCardsDto } from './dto/scratch-cards.dto';

type Tx = Prisma.TransactionClient;
type Db = PrismaService | Tx;

/** Cards inserted per createMany. */
export const CARD_INSERT_CHUNK = 1_000;
/** Regenerate-on-collision rounds per chunk before the whole batch is refused (never a short batch — D15). */
export const CARD_NUMBER_MAX_ROUNDS = 5;
const TX_OPTS = { maxWait: 10_000, timeout: 180_000 } as const;

/** POST …/cards response (form + Excel confirm). `alreadyCreated` = a repeat of the same request key (2026-12-04). */
export interface BatchCreatedView {
  batchId: string;
  source: ScratchStockSource;
  cardCount: number;
  totalPaise: string;
  lines: Array<StoredLine & { clubName: string }>;
  clubsLocked: string[];
  alreadyCreated: boolean;
}

function refuse(intro: string, problems: string[]): never {
  throw new UnprocessableEntityException({ message: `${intro} ${problems.join(' ')}`.trim(), details: { problems } });
}

export interface StoredLine {
  clubId: string;
  amountPaise: string;
  count: number;
}

const linesOf = (json: Prisma.JsonValue): StoredLine[] =>
  (Array.isArray(json) ? json : []).map((l) => {
    const o = (l ?? {}) as Record<string, unknown>;
    return { clubId: String(o.clubId), amountPaise: String(o.amountPaise), count: Number(o.count) };
  });

/**
 * Card creation + batch cancel (SCRATCH-CARD-MODULE-DESIGN.md §2.3, §5.1, M7, OQ-11, D15) — TENANT-SCOPED, GIFSY_ADMIN.
 * The created cards ARE the prize pool: one batch writes N IN_POOL cards and `ScratchDenomination.totalCount += N`
 * in ONE transaction (Σ totalCount(club) = cards of the club, by construction).
 *
 * Locks (same order everywhere in the module): campaign FOR SHARE (W1's campaign/club edits take FOR UPDATE, so they
 * serialise with us; redemptions take FOR SHARE, so they don't block) → [cancel: the batch's cards FOR UPDATE] →
 * clubs FOR NO KEY UPDATE (sorted — conflicts with W1's club FOR UPDATE, so the identity lock can't race the first
 * cards; NOT plain FOR UPDATE, because a draw's ScratchZoneDraw insert takes FOR KEY SHARE on the club via its FK while
 * holding the pool rows — FOR UPDATE there deadlocked in the real-Postgres race test) → the clubs' denomination rows
 * FOR UPDATE (the draw's lock — creation vs draw serialise). Every change writes an AuditLog row in the same tx.
 */
/** Holders named in the cancel blocker before "and N more". */
const MAX_HOLDERS_NAMED = 10;

@Injectable()
export class ScratchCardsService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── reads ─────────────────────────────────────────────────────────────────

  private async loadCampaign(db: Db, clientId: string, id: string) {
    const c = await db.scratchCampaign.findFirst({ where: { id, clientId }, select: { id: true, code: true, name: true, cardPrefix: true } });
    if (!c) throw new NotFoundException('Campaign not found.');
    return c;
  }

  private async campaignEnded(db: Db, clientId: string, id: string): Promise<boolean> {
    const c = await db.scratchCampaign.findFirst({ where: { id, clientId }, select: { endsAt: true } });
    return !!c?.endsAt && Date.now() > c.endsAt.getTime();
  }

  private async clubsOf(db: Db, clientId: string, campaignId: string) {
    return db.scratchClub.findMany({
      where: { clientId, campaignId },
      select: { id: true, name: true, sortOrder: true, hasCards: true },
      orderBy: { sortOrder: 'asc' },
    });
  }

  /**
   * Has this campaign EVER been switched on? (owner: batches are cancellable only until then).
   * There is no first-switched-on column; the marker is "switched on now" OR any ScratchCampaign AuditLog row whose
   * newValues.redemptionOn is true. ScratchSetupService.switchCampaign — the only code path that sets
   * redemptionOn = true — writes exactly such a row in the SAME transaction ({ redemptionOn: true }), and an edit
   * while switched on logs campaignView (which carries redemptionOn: true) — so every match proves it was on.
   * Audit rows are never deleted. Callers hold the campaign row lock (FOR SHARE), which serialises with the
   * switch's FOR UPDATE, so a concurrent switch-on is either seen here or waits for us.
   */
  private async everSwitchedOn(db: Db, clientId: string, campaignId: string): Promise<boolean> {
    const c = await db.scratchCampaign.findFirst({ where: { id: campaignId, clientId }, select: { redemptionOn: true } });
    if (!c) throw new NotFoundException('Campaign not found.');
    if (c.redemptionOn) return true;
    const switched = await db.auditLog.findFirst({
      where: { entityType: 'ScratchCampaign', entityId: campaignId, newValues: { path: ['redemptionOn'], equals: true } },
      select: { id: true },
    });
    return !!switched;
  }

  /**
   * Why a batch can't be cancelled (empty = cancellable). Gone live ⇒ that one message only (nothing else matters).
   * Before the first switch-on no card can be issued / drawn (redemption needs the campaign live), so the old "values
   * already drawn" blocker is retired. Head office / Gifsy CAN allocate before launch (2026-12-24) ⇒ held cards block,
   * naming who holds them (`holders`). cancelBatch's guarded decrement still refuses loudly if the pool were ever
   * inconsistent.
   */
  private cancelBlockers(
    batch: { cancelledAt: Date | null; lines: Prisma.JsonValue; cardCount: number },
    everSwitchedOn: boolean,
    statusCounts: Map<string, number>,
    denoms: Map<string, { totalCount: number; drawnCount: number }>,
    clubName: (id: string) => string,
    heldInfo: { holders: string[]; ended: boolean } = { holders: [], ended: false },
  ): string[] {
    if (batch.cancelledAt) return ['Already cancelled.'];
    if (everSwitchedOn) return [CANCEL_GONE_LIVE];
    const out: string[] = [];
    const held = statusCounts.get('HELD') ?? 0;
    const issued = statusCounts.get('ISSUED') ?? 0;
    if (held) {
      const { holders, ended } = heldInfo;
      const who = holders.length ? ` Held by: ${holders.slice(0, MAX_HOLDERS_NAMED).join(', ')}${holders.length > MAX_HOLDERS_NAMED ? ` and ${holders.length - MAX_HOLDERS_NAMED} more` : ''}.` : '';
      const extend = ended ? ' The campaign has ended, so extend its end date before retrieving.' : '';
      out.push(`${held} of its cards are allocated to sales users — retrieve them to the pool first.${who}${extend}`);
    }
    if (issued) out.push(`${issued} of its cards are already issued to outlets.`);
    for (const l of linesOf(batch.lines)) {
      const d = denoms.get(`${l.clubId}|${l.amountPaise}`);
      if (!d || d.totalCount < l.count) {
        out.push(
          `${clubName(l.clubId)} ${formatRupees(BigInt(l.amountPaise))}: the pool has fewer cards than this batch created — the pool is inconsistent; contact engineering.`,
        );
      }
    }
    return out;
  }

  /** Who holds cards of each batch ("Ravi (PLD-1) 10 Classic"), most cards first — for the cancel blocker. */
  private async batchHolders(db: Db, clientId: string, campaignId: string, clubName: (id: string) => string, batchId?: string): Promise<Map<string, string[]>> {
    const groups = await db.scratchCard.groupBy({
      by: ['stockBatchId', 'clubId', 'holderSalesUserId'],
      where: { clientId, campaignId, status: 'HELD', ...(batchId ? { stockBatchId: batchId } : {}) },
      _count: { _all: true },
    });
    const ids = [...new Set(groups.map((g) => g.holderSalesUserId).filter((x): x is string => !!x))];
    const people = ids.length
      ? await db.salesUser.findMany({ where: { id: { in: ids }, clientId }, select: { id: true, employeeCode: true, user: { select: { name: true } } } })
      : [];
    const label = new Map(people.map((p) => [p.id, `${p.user.name ?? 'No name'} (${p.employeeCode})`]));
    const out = new Map<string, string[]>();
    for (const g of [...groups].sort((a, b) => b._count._all - a._count._all)) {
      const list = out.get(g.stockBatchId) ?? [];
      list.push(`${label.get(g.holderSalesUserId ?? '') ?? 'unknown user'} ${g._count._all} ${clubName(g.clubId)}`);
      out.set(g.stockBatchId, list);
    }
    return out;
  }

  async summary(user: JwtPayload, campaignId: string) {
    const clientId = user.clientId;
    const campaign = await this.loadCampaign(this.prisma, clientId, campaignId);
    const [everOn, clubs, denoms, batches, cardGroups] = await Promise.all([
      this.everSwitchedOn(this.prisma, clientId, campaignId),
      this.clubsOf(this.prisma, clientId, campaignId),
      this.prisma.scratchDenomination.findMany({ where: { clientId, campaignId }, orderBy: [{ clubId: 'asc' }, { amountPaise: 'asc' }] }),
      this.prisma.scratchStockBatch.findMany({ where: { clientId, campaignId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.scratchCard.groupBy({ by: ['stockBatchId', 'status'], where: { clientId, campaignId }, _count: { _all: true } }),
    ]);
    const names = new Map(clubs.map((c) => [c.id, c.name]));
    const clubName = (id: string) => names.get(id) ?? '(deleted club)';
    const userIds = [...new Set(batches.flatMap((b) => [b.createdById, b.cancelledById].filter((x): x is string => !!x)))];
    const users = userIds.length ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
    const userName = new Map(users.map((u) => [u.id, u.name]));
    const byBatch = new Map<string, Map<string, number>>();
    for (const g of cardGroups) {
      const m = byBatch.get(g.stockBatchId) ?? new Map<string, number>();
      m.set(g.status, g._count._all);
      byBatch.set(g.stockBatchId, m);
    }
    const denomMap = new Map(denoms.map((d) => [`${d.clubId}|${d.amountPaise}`, d]));
    // Only a never-live campaign's batches can be cancelled, so holders are read only then.
    const anyHeld = !everOn && cardGroups.some((g) => g.status === 'HELD');
    const [holders, ended] = anyHeld
      ? await Promise.all([this.batchHolders(this.prisma, clientId, campaignId, clubName), this.campaignEnded(this.prisma, clientId, campaignId)])
      : [new Map<string, string[]>(), false];

    return {
      campaign,
      clubs: clubs.map((c) => {
        const rows = denoms.filter((d) => d.clubId === c.id);
        const total = rows.reduce((s, d) => s + d.totalCount, 0);
        const drawn = rows.reduce((s, d) => s + d.drawnCount, 0);
        return {
          id: c.id,
          name: c.name,
          hasCards: c.hasCards,
          cardCount: total,
          drawnCount: drawn,
          totalValuePaise: rows.reduce((s, d) => s + d.amountPaise * BigInt(d.totalCount), 0n).toString(),
          denominations: rows.map((d) => ({
            amountPaise: d.amountPaise.toString(),
            totalCount: d.totalCount,
            drawnCount: d.drawnCount,
            remaining: d.totalCount - d.drawnCount,
            sharePct: total ? Math.round((d.totalCount / total) * 1000) / 10 : 0,
          })),
        };
      }),
      batches: batches.map((b) => {
        const counts = byBatch.get(b.id) ?? new Map<string, number>();
        const blockers = this.cancelBlockers(b, everOn, counts, denomMap, clubName, { holders: holders.get(b.id) ?? [], ended });
        return {
          id: b.id,
          source: b.source,
          fileName: b.fileName,
          cardCount: b.cardCount,
          totalPaise: b.totalPaise.toString(),
          lines: linesOf(b.lines).map((l) => ({ ...l, clubName: clubName(l.clubId) })),
          createdAt: b.createdAt.toISOString(),
          createdByName: userName.get(b.createdById) ?? null,
          cancelledAt: b.cancelledAt?.toISOString() ?? null,
          cancelledByName: b.cancelledById ? (userName.get(b.cancelledById) ?? null) : null,
          cancelReason: b.cancelReason,
          cardsInPool: counts.get('IN_POOL') ?? 0,
          cardsHeld: counts.get('HELD') ?? 0,
          cardsIssued: counts.get('ISSUED') ?? 0,
          cancellable: blockers.length === 0,
          cancelBlockers: b.cancelledAt ? [] : blockers,
        };
      }),
    };
  }

  // ─── create ────────────────────────────────────────────────────────────────

  /** Lock campaign (SHARE) → clubs (NO KEY UPDATE, sorted) → their denomination rows (UPDATE). Returns the locked clubs. */
  private async lockForCards(tx: Tx, clientId: string, campaignId: string, clubIds: string[]) {
    const camp = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM scratch_campaigns WHERE id = ${campaignId} AND "clientId" = ${clientId} FOR SHARE`;
    if (!camp.length) throw new NotFoundException('Campaign not found.');
    const ids = [...new Set(clubIds)].sort();
    const clubs = ids.length
      ? await tx.$queryRaw<Array<{ id: string; name: string; hasCards: boolean }>>`
          SELECT id, name, "hasCards" FROM scratch_clubs
          WHERE id IN (${Prisma.join(ids)}) AND "campaignId" = ${campaignId} AND "clientId" = ${clientId}
          ORDER BY id FOR NO KEY UPDATE`
      : [];
    if (ids.length) {
      await tx.$queryRaw`
        SELECT id FROM scratch_denominations
        WHERE "clubId" IN (${Prisma.join(ids)}) AND "clientId" = ${clientId}
        ORDER BY "clubId", "amountPaise" FOR UPDATE`;
    }
    return clubs;
  }

  /** Insert `n` IN_POOL cards with fresh numbers; regenerate the shortfall on collision; never short (else throws). */
  private async insertCards(
    tx: Tx,
    base: { clientId: string; campaignId: string; clubId: string; stockBatchId: string },
    prefix: string,
    n: number,
  ): Promise<number> {
    let created = 0;
    while (created < n) {
      const want = Math.min(CARD_INSERT_CHUNK, n - created);
      let need = want;
      for (let round = 0; need > 0; round++) {
        if (round >= CARD_NUMBER_MAX_ROUNDS) {
          throw new InternalServerErrorException(
            `Could not generate ${need} unique card numbers after ${CARD_NUMBER_MAX_ROUNDS} attempts (prefix ${prefix}). ` +
              'Nothing was created — try again; if it repeats, contact engineering.',
          );
        }
        const numbers = generateCardNumbers(prefix, need);
        const r = await tx.scratchCard.createMany({
          data: numbers.map((cardNumber) => ({ ...base, cardNumber, status: 'IN_POOL' as const })),
          skipDuplicates: true,
        });
        need -= r.count;
      }
      created += want;
    }
    return created;
  }

  private async createBatch(
    user: JwtPayload,
    campaignId: string,
    lines: CardLine[],
    source: ScratchStockSource,
    file: { name: string; sha256: string; previewId: string } | null,
    note: string | undefined,
    requestKey: string | null = null,
  ): Promise<BatchCreatedView> {
    const clientId = user.clientId;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const clubs = await this.lockForCards(tx, clientId, campaignId, lines.map((l) => l.clubId));
        // Same key committed while we waited for the club locks (concurrent double-submit) ⇒ that batch, nothing new.
        if (requestKey) {
          const replay = await this.findBatchReplay(tx, clientId, campaignId, requestKey, lines);
          if (replay) return replay;
        }
        const campaign = await this.loadCampaign(tx, clientId, campaignId);
        const known = new Map(clubs.map((c) => [c.id, c]));
        const missing = [...new Set(lines.map((l) => l.clubId))].filter((id) => !known.has(id));
        if (missing.length) refuse('Cards not created:', [`${missing.length} club(s) are not clubs of this campaign (they may have been deleted) — reload and try again.`]);

        if (file) {
          // Stale-tab guard: recompute the preview id against the locked state.
          const fresh = cardsPreviewId({
            campaignId,
            fileSha256: file.sha256,
            cardPrefix: campaign.cardPrefix,
            clubs: await this.clubsOf(tx, clientId, campaignId),
            batches: await tx.scratchStockBatch.findMany({ where: { clientId, campaignId }, select: { id: true, cancelledAt: true } }),
          });
          if (fresh !== file.previewId) {
            throw new ConflictException('The cards or clubs of this campaign changed since this preview (or it is from another file). Nothing was created — upload the file again to preview.');
          }
          const dup = await tx.scratchStockBatch.findFirst({ where: { clientId, campaignId, fileSha256: file.sha256 } });
          if (dup) throw new ConflictException(this.alreadyAppliedMessage(dup));
        }

        const totalCards = lines.reduce((s, l) => s + l.count, 0);
        const totalPaise = lines.reduce((s, l) => s + l.amountPaise * BigInt(l.count), 0n);
        const stored: StoredLine[] = lines.map((l) => ({ clubId: l.clubId, amountPaise: l.amountPaise.toString(), count: l.count }));
        const batch = await tx.scratchStockBatch.create({
          data: {
            clientId,
            campaignId,
            source,
            fileName: file?.name ?? null,
            fileSha256: file?.sha256 ?? null,
            requestKey,
            lines: stored as unknown as Prisma.InputJsonValue,
            cardCount: totalCards,
            totalPaise,
            createdById: user.sub,
          },
        });
        for (const l of lines) {
          await tx.scratchDenomination.upsert({
            where: { clubId_amountPaise: { clubId: l.clubId, amountPaise: l.amountPaise } },
            create: { clientId, campaignId, clubId: l.clubId, amountPaise: l.amountPaise, totalCount: l.count },
            update: { totalCount: { increment: l.count } },
          });
          const made = await this.insertCards(tx, { clientId, campaignId, clubId: l.clubId, stockBatchId: batch.id }, campaign.cardPrefix, l.count);
          if (made !== l.count) throw new InternalServerErrorException('Card count mismatch — nothing was created.');
        }
        const firstCards = clubs.filter((c) => !c.hasCards).map((c) => c.id);
        if (firstCards.length) await tx.scratchClub.updateMany({ where: { id: { in: firstCards }, clientId }, data: { hasCards: true } });

        // Invariant check (M7): Σ totalCount = cards, per club touched.
        const ids = [...known.keys()];
        const [cardCounts, denomSums] = await Promise.all([
          tx.scratchCard.groupBy({ by: ['clubId'], where: { clientId, clubId: { in: ids } }, _count: { _all: true } }),
          tx.scratchDenomination.groupBy({ by: ['clubId'], where: { clientId, clubId: { in: ids } }, _sum: { totalCount: true } }),
        ]);
        const sums = new Map(denomSums.map((d) => [d.clubId, d._sum.totalCount ?? 0]));
        for (const c of cardCounts) {
          if ((sums.get(c.clubId) ?? 0) !== c._count._all) {
            throw new InternalServerErrorException(`Club "${known.get(c.clubId)?.name}": pool total and card count differ — nothing was created.`);
          }
        }

        const view = {
          batchId: batch.id,
          source,
          cardCount: totalCards,
          totalPaise: totalPaise.toString(),
          lines: stored.map((s) => ({ ...s, clubName: known.get(s.clubId)!.name })),
          clubsLocked: firstCards.map((id) => known.get(id)!.name),
        };
        await tx.auditLog.create({
          data: {
            actorId: user.sub,
            action: source === 'EXCEL' ? AuditAction.IMPORT : AuditAction.CREATE,
            entityType: 'ScratchStockBatch',
            entityId: batch.id,
            newValues: view as unknown as Prisma.InputJsonValue,
            metadata: {
              clientId,
              module: 'scratch-cards',
              campaignId,
              fileName: file?.name ?? null,
              fileSha256: file?.sha256 ?? null,
              note: note ?? null,
              requestKey,
            },
          },
        });
        return { ...view, alreadyCreated: false };
      }, TX_OPTS);
    } catch (e) {
      // Two same-key requests raced past the in-tx check: the unique (campaignId, requestKey) let exactly one insert;
      // the loser answers with the winner's batch.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' && requestKey) {
        const replay = await this.findBatchReplay(this.prisma, clientId, campaignId, requestKey, lines);
        if (replay) return replay;
      }
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' && file) {
        throw new ConflictException('This file was just applied by someone else. Nothing more was created — check the batches list.');
      }
      throw e;
    }
  }

  /**
   * The batch this campaign already created under `requestKey`, answered in the SAME shape as a fresh create (the
   * audit row written with it holds the exact view) + `alreadyCreated: true`. The key reused for DIFFERENT lines ⇒ a
   * loud 409 — never a silent replay of something the admin did not ask for. Null when the key is unused.
   */
  private async findBatchReplay(db: Db, clientId: string, campaignId: string, requestKey: string, lines: CardLine[] | null): Promise<BatchCreatedView | null> {
    const b = await db.scratchStockBatch.findFirst({ where: { clientId, campaignId, requestKey } });
    if (!b) return null;
    // Audit 2026-12-04 (M1): a batch created under this key and CANCELLED since must never be replayed as "already
    // created" — the cards no longer exist. Refuse loudly so the admin reloads and creates afresh (new key).
    if (b.cancelledAt) {
      throw new ConflictException(
        `The batch this request created was cancelled on ${b.cancelledAt.toISOString().slice(0, 10)} — its cards no longer exist. ` +
          'Nothing was created now. Reload the page and create the cards again.',
      );
    }
    const stored = linesOf(b.lines);
    if (lines) {
      const same =
        stored.length === lines.length &&
        stored.every((s, i) => s.clubId === lines[i].clubId && s.amountPaise === lines[i].amountPaise.toString() && s.count === lines[i].count);
      if (!same) {
        throw new ConflictException(
          'This request was already used to create a DIFFERENT set of cards (see the batches list). Nothing more was created — reload the page and try again.',
        );
      }
    }
    const audit = await db.auditLog.findFirst({
      where: { entityType: 'ScratchStockBatch', entityId: b.id, action: { in: [AuditAction.CREATE, AuditAction.IMPORT] } },
      orderBy: { createdAt: 'asc' },
      select: { newValues: true },
    });
    const logged = (audit?.newValues ?? null) as Partial<Omit<BatchCreatedView, 'alreadyCreated'>> | null;
    if (logged && logged.batchId === b.id && Array.isArray(logged.lines) && Array.isArray(logged.clubsLocked)) {
      return { ...(logged as Omit<BatchCreatedView, 'alreadyCreated'>), alreadyCreated: true };
    }
    const clubs = await this.clubsOf(db, clientId, campaignId);
    const names = new Map(clubs.map((c) => [c.id, c.name]));
    return {
      batchId: b.id,
      source: b.source,
      cardCount: b.cardCount,
      totalPaise: b.totalPaise.toString(),
      lines: stored.map((s) => ({ ...s, clubName: names.get(s.clubId) ?? '(deleted club)' })),
      clubsLocked: [],
      alreadyCreated: true,
    };
  }

  private alreadyAppliedMessage(b: { id: string; createdAt: Date; cancelledAt: Date | null; cardCount: number }): string {
    return (
      `This exact file was already applied on ${b.createdAt.toISOString().slice(0, 10)} (${b.cardCount} cards` +
      `${b.cancelledAt ? ', later cancelled' : ''}). The same file can't be applied twice — ` +
      `${b.cancelledAt ? 'change the file (e.g. fix the typo) and upload it again.' : 'nothing was created.'}`
    );
  }

  async createFromForm(user: JwtPayload, campaignId: string, dto: CreateScratchCardsDto): Promise<BatchCreatedView> {
    const clubs = await this.clubsOf(this.prisma, user.clientId, campaignId);
    await this.loadCampaign(this.prisma, user.clientId, campaignId);
    const requestKey = dto.requestKey ?? null;
    if (requestKey) {
      // Fast path for a retry after a lost reply — answered BEFORE re-validating, so a club edited since can't turn a
      // batch that WAS created into a misleading "not created" refusal. Lines are compared exactly (else 409).
      const want = this.exactLines(dto.lines);
      const replay = await this.findBatchReplay(this.prisma, user.clientId, campaignId, requestKey, want);
      if (replay) return replay;
    }
    const names = new Map(clubs.map((c) => [c.id, c.name]));
    const problems: string[] = [];
    const lines: CardLine[] = [];
    dto.lines.forEach((l, i) => {
      const label = `Line ${i + 1}:`;
      const own: string[] = [];
      if (!names.has(l.clubId)) own.push('choose a club of this campaign');
      const d = denominationToPaise(l.amountRupees);
      if (d.reason) own.push(d.reason.charAt(0).toLowerCase() + d.reason.slice(1));
      const c = countReason(l.count);
      if (c.reason) own.push(c.reason.charAt(0).toLowerCase() + c.reason.slice(1));
      if (own.length) problems.push(`${label} ${own.join('; ')}.`);
      else lines.push({ clubId: l.clubId, amountPaise: d.paise!, count: c.count! });
    });
    if (!problems.length) problems.push(...batchProblems(lines, (id) => names.get(id) ?? id));
    if (problems.length) refuse('Cards not created:', problems);
    return this.createBatch(user, campaignId, lines, 'FORM', null, dto.note?.trim() || undefined, requestKey);
  }

  /** The request's lines in stored form for the replay comparison (an unparseable line can never match a stored one). */
  private exactLines(lines: CreateScratchCardsDto['lines']): CardLine[] {
    return lines.map((l) => {
      const d = denominationToPaise(l.amountRupees);
      const c = countReason(l.count);
      return { clubId: l.clubId, amountPaise: d.reason ? BigInt(-1) : d.paise!, count: c.reason ? -1 : c.count! };
    });
  }

  // ─── Excel ─────────────────────────────────────────────────────────────────

  async template(user: JwtPayload, campaignId: string) {
    const c = await this.loadCampaign(this.prisma, user.clientId, campaignId);
    const clubs = await this.clubsOf(this.prisma, user.clientId, campaignId);
    return { buffer: buildCardsTemplate(clubs as ClubRef[], c.cardPrefix), filename: `scratch-cards-${c.code}-template.xlsx` };
  }

  private parse(file: Express.Multer.File | undefined, clubs: ClubRef[]) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose an .xlsx file to upload.');
    const parsed = parseCardsFile(file.buffer, clubs);
    if (parsed.fileError) throw new BadRequestException(parsed.fileError);
    return parsed;
  }

  async preview(user: JwtPayload, campaignId: string, file: Express.Multer.File | undefined) {
    const clientId = user.clientId;
    const c = await this.loadCampaign(this.prisma, clientId, campaignId);
    const clubs = await this.clubsOf(this.prisma, clientId, campaignId);
    const parsed = this.parse(file, clubs);
    const [batches, dup] = await Promise.all([
      this.prisma.scratchStockBatch.findMany({ where: { clientId, campaignId }, select: { id: true, cancelledAt: true } }),
      this.prisma.scratchStockBatch.findFirst({ where: { clientId, campaignId, fileSha256: parsed.sha256 } }),
    ]);
    const lines: CardLine[] = parsed.rows.map((r) => ({ clubId: r.clubId, amountPaise: r.amountPaise, count: r.count }));
    const blocking: string[] = [];
    if (parsed.rejected.length) blocking.push(`${parsed.rejected.length} row(s) are rejected — fix them and upload again (the whole file is applied or nothing).`);
    if (!parsed.rows.length) blocking.push('The file has no valid rows.');
    else blocking.push(...batchProblems(lines, (id) => clubs.find((k) => k.id === id)?.name ?? id));
    if (dup) blocking.push(this.alreadyAppliedMessage(dup));

    const perClub = new Map<string, { clubId: string; clubName: string; cards: number; valuePaise: bigint }>();
    for (const r of parsed.rows) {
      const x = perClub.get(r.clubId) ?? { clubId: r.clubId, clubName: r.clubName, cards: 0, valuePaise: 0n };
      x.cards += r.count;
      x.valuePaise += r.amountPaise * BigInt(r.count);
      perClub.set(r.clubId, x);
    }
    const allRows: Array<{ ok: boolean; rej?: RejectedCardsRow }> = [
      ...parsed.rows.map(() => ({ ok: true })),
      ...parsed.rejected.map((rej) => ({ ok: false, rej })),
    ];
    const echo = problemRowsEcho(allRows, (r) => !r.ok);
    return {
      previewId: cardsPreviewId({ campaignId, fileSha256: parsed.sha256, cardPrefix: c.cardPrefix, clubs, batches }),
      fileName: file!.originalname,
      fileSha256: parsed.sha256,
      rowsInFile: parsed.rowsInFile,
      blankRows: parsed.blankRows,
      validRows: parsed.rows.map((r) => ({ rowNumber: r.rowNumber, clubId: r.clubId, clubName: r.clubName, amountPaise: r.amountPaise.toString(), count: r.count })),
      rejectedCount: parsed.rejected.length,
      rejectedRows: echo.problemRows.map((r) => r.rej!),
      rejectedRowsTruncated: echo.problemRowsTruncated,
      totals: {
        cards: lines.reduce((s, l) => s + l.count, 0),
        valuePaise: lines.reduce((s, l) => s + l.amountPaise * BigInt(l.count), 0n).toString(),
        perClub: [...perClub.values()].map((x) => ({ ...x, valuePaise: x.valuePaise.toString() })),
      },
      canConfirm: blocking.length === 0,
      blocking,
    };
  }

  async confirm(user: JwtPayload, campaignId: string, previewId: string, file: Express.Multer.File | undefined) {
    const clubs = await this.clubsOf(this.prisma, user.clientId, campaignId);
    await this.loadCampaign(this.prisma, user.clientId, campaignId);
    const parsed = this.parse(file, clubs);
    const lines: CardLine[] = parsed.rows.map((r) => ({ clubId: r.clubId, amountPaise: r.amountPaise, count: r.count }));
    const problems: string[] = parsed.rejected.map((r) => `Row ${r.rowNumber}: ${r.reasons.join('; ')}.`);
    if (!parsed.rows.length && !problems.length) problems.push('The file has no valid rows.');
    if (!problems.length) problems.push(...batchProblems(lines, (id) => clubs.find((k) => k.id === id)?.name ?? id));
    if (problems.length) refuse('Nothing was created — the file still has problems:', problems);
    return this.createBatch(user, campaignId, lines, 'EXCEL', { name: file!.originalname, sha256: parsed.sha256, previewId }, undefined);
  }

  // ─── cancel ────────────────────────────────────────────────────────────────

  async cancelBatch(user: JwtPayload, campaignId: string, batchId: string, reason: string) {
    const clientId = user.clientId;
    const why = reason.trim();
    if (why.length < 5) refuse('Batch not cancelled:', ['Give a reason (at least 5 characters).']);
    return this.prisma.$transaction(async (tx) => {
      const camp = await tx.$queryRaw<Array<{ id: string; endsAt: Date }>>`
        SELECT id, "endsAt" FROM scratch_campaigns WHERE id = ${campaignId} AND "clientId" = ${clientId} FOR SHARE`;
      if (!camp.length) throw new NotFoundException('Campaign not found.');
      await tx.$queryRaw`
        SELECT id FROM scratch_stock_batches WHERE id = ${batchId} AND "clientId" = ${clientId} AND "campaignId" = ${campaignId} FOR UPDATE`;
      const batch = await tx.scratchStockBatch.findFirst({ where: { id: batchId, clientId, campaignId } });
      if (!batch) throw new NotFoundException('Batch not found.');
      if (batch.cancelledAt) throw new ConflictException(`This batch was already cancelled on ${batch.cancelledAt.toISOString().slice(0, 10)}.`);
      // Owner rule: once the campaign has ever been switched on, no batch can be cancelled (checked under the
      // campaign FOR SHARE lock above, which a switch-on's FOR UPDATE must wait for).
      const everOn = await this.everSwitchedOn(tx, clientId, campaignId);
      if (everOn) refuse('Batch not cancelled:', [CANCEL_GONE_LIVE]);

      // Cards of the batch first (blocks allocation's SKIP LOCKED claim from taking them while we decide).
      const cards = await tx.$queryRaw<Array<{ id: string; status: string; clubId: string }>>`
        SELECT id, status::text AS status, "clubId" FROM scratch_cards
        WHERE "stockBatchId" = ${batchId} AND "clientId" = ${clientId}
        ORDER BY id FOR UPDATE`;
      const lines = linesOf(batch.lines);
      await this.lockForCards(tx, clientId, campaignId, lines.map((l) => l.clubId));
      const clubs = await this.clubsOf(tx, clientId, campaignId);
      const names = new Map(clubs.map((c) => [c.id, c.name]));
      const clubName = (id: string) => names.get(id) ?? '(deleted club)';
      const denoms = await tx.scratchDenomination.findMany({ where: { clientId, clubId: { in: [...new Set(lines.map((l) => l.clubId))] } } });
      const denomMap = new Map(denoms.map((d) => [`${d.clubId}|${d.amountPaise}`, d]));
      const statusCounts = new Map<string, number>();
      for (const c of cards) statusCounts.set(c.status, (statusCounts.get(c.status) ?? 0) + 1);

      const holders = statusCounts.get('HELD') ? ((await this.batchHolders(tx, clientId, campaignId, clubName, batchId)).get(batchId) ?? []) : [];
      const blockers = this.cancelBlockers(batch, everOn, statusCounts, denomMap, clubName, { holders, ended: Date.now() > camp[0].endsAt.getTime() });
      if (cards.length !== batch.cardCount) {
        blockers.push(`The batch lists ${batch.cardCount} cards but ${cards.length} exist — inconsistent; contact engineering.`);
      }
      const perClubLines = new Map<string, number>();
      for (const l of lines) perClubLines.set(l.clubId, (perClubLines.get(l.clubId) ?? 0) + l.count);
      const perClubCards = new Map<string, number>();
      for (const c of cards) perClubCards.set(c.clubId, (perClubCards.get(c.clubId) ?? 0) + 1);
      for (const [clubId, n] of perClubLines) {
        if ((perClubCards.get(clubId) ?? 0) !== n) blockers.push(`${clubName(clubId)}: the batch's cards don't match its lines — inconsistent; contact engineering.`);
      }
      if (blockers.length) refuse('Batch not cancelled:', blockers);

      const del = await tx.scratchCard.deleteMany({ where: { stockBatchId: batchId, clientId, status: 'IN_POOL' } });
      if (del.count !== cards.length) throw new ConflictException('Cards of this batch changed while cancelling. Nothing was cancelled — try again.');
      for (const l of lines) {
        const amountPaise = BigInt(l.amountPaise);
        const n = await tx.$executeRaw`
          UPDATE scratch_denominations SET "totalCount" = "totalCount" - ${l.count}, "updatedAt" = now()
          WHERE "clubId" = ${l.clubId} AND "amountPaise" = ${amountPaise} AND "clientId" = ${clientId}
            AND "totalCount" - ${l.count} >= "drawnCount"`;
        // We hold the denomination rows FOR UPDATE, so this only fails if the pool is inconsistent (values drawn
        // from a campaign that never went live, or a missing row) — refuse loudly, roll everything back.
        if (n !== 1) {
          refuse('Batch not cancelled:', [
            `${clubName(l.clubId)} ${formatRupees(amountPaise)}: removing ${l.count} cards would leave fewer cards than values already drawn — ` +
              'the pool is inconsistent; nothing was cancelled, contact engineering.',
          ]);
        }
      }
      await tx.scratchDenomination.deleteMany({ where: { clientId, clubId: { in: [...perClubLines.keys()] }, totalCount: 0, drawnCount: 0 } });

      // A club left with no cards at all loses its "has cards" lock again (switch-on then flags it as missing cards).
      const unlocked: string[] = [];
      for (const clubId of perClubLines.keys()) {
        const left = await tx.scratchCard.count({ where: { clientId, clubId } });
        if (left === 0) {
          await tx.scratchClub.updateMany({ where: { id: clubId, clientId }, data: { hasCards: false } });
          unlocked.push(clubName(clubId));
        }
      }
      const now = new Date();
      await tx.scratchStockBatch.update({ where: { id: batchId }, data: { cancelledAt: now, cancelledById: user.sub, cancelReason: why } });
      const view = {
        batchId,
        cardsDeleted: del.count,
        totalPaise: batch.totalPaise.toString(),
        lines: lines.map((l) => ({ ...l, clubName: clubName(l.clubId) })),
        clubsWithoutCards: unlocked,
        cancelledAt: now.toISOString(),
        reason: why,
      };
      await tx.auditLog.create({
        data: {
          actorId: user.sub,
          action: AuditAction.UPDATE,
          entityType: 'ScratchStockBatch',
          entityId: batchId,
          oldValues: { cancelledAt: null, cardCount: batch.cardCount } as Prisma.InputJsonValue,
          newValues: view as unknown as Prisma.InputJsonValue,
          metadata: { clientId, module: 'scratch-cards', event: 'BATCH_CANCEL', campaignId },
        },
      });
      return view;
    }, TX_OPTS);
  }
}
