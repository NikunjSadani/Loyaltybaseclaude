/**
 * WP-W3 — scratch card creation + value draw × REAL Postgres (SCRATCH-CARD-MODULE-DESIGN.md §2.3, §3, §4.5, §9.2).
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_ADMIN_URL=postgresql://…@localhost:<port>/postgres npx jest --config ./test/jest-e2e.json scratch-draw --maxWorkers=1
 * Neither WRE_PG_ADMIN_URL nor WRE_PG_EMBEDDED set → skipped. Concurrency cases need the real server mode.
 *
 * Proves: batch creation writes N unique-numbered IN_POOL cards and totalCount += N in one transaction (Σ total =
 * cards); parallel draws on one club never over-draw and tallies equal the card rows; replay never re-rolls; full
 * exhaustion is exact then refuses; card creation racing draws keeps the invariant; batch cancel rules (only while the
 * campaign has never been switched on — owner rule; a drawn-over pool is refused and rolled back); Excel
 * preview/confirm incl. stale tab + same file twice; tenant isolation.
 */
import { randomBytes } from 'node:crypto';
import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as XLSX from 'xlsx';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchCardsService } from '../src/scratch/draw/cards.service';
import { ScratchDrawService } from '../src/scratch/draw/draw.service';
import { CANCEL_GONE_LIVE, CARD_NUMBER_RE } from '../src/scratch/draw/cards.rules';
import { DisposableDb, disposableMode, serverOnly, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(300_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const itServer = serverOnly(MODE, 'a true race / storm needs parallel sessions — PGlite runs one serialised session, so it would prove nothing');
const rid = () => randomBytes(4).toString('hex');

const xlsx = (rows: unknown[][]): Express.Multer.File => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Cards');
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  return { buffer, originalname: 'cards.xlsx', size: buffer.length } as Express.Multer.File;
};

d(`Scratch cards + draw × real Postgres (W3) [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let cards: ScratchCardsService;
  let draw: ScratchDrawService;
  const T = `scr${rid()}`;
  let admin: { sub: string; clientId: string; role: string; assumed: boolean };
  let campaignId: string;
  const club: Record<'A' | 'B' | 'C', string> = { A: '', B: '', C: '' };

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 30 });
    prisma = db.prisma({ poolSize: 30 });
    cards = new ScratchCardsService(prisma as unknown as PrismaService);
    draw = new ScratchDrawService();
    await prisma.client.create({
      data: {
        id: T,
        internalName: T,
        status: 'ACTIVE',
        onboardedAt: new Date(),
        branding: {},
        features: { scratchCards: true },
        approvalHierarchy: {},
        notifications: {},
        invoicing: {},
        wallet: {},
      },
    });
    const u = await prisma.user.create({ data: { clientId: T, phone: `9${Date.now().toString().slice(-9)}`, name: 'Gifsy Admin', role: 'GIFSY_ADMIN' } });
    admin = { sub: u.id, clientId: T, role: 'GIFSY_ADMIN', assumed: true };
    const c = await prisma.scratchCampaign.create({
      data: { clientId: T, code: 'PL25', name: 'Pilot', startsAt: new Date(), endsAt: new Date(Date.now() + 30 * 86_400_000), cardPrefix: 'PL', createdById: u.id },
    });
    campaignId = c.id;
    for (const [k, i] of [['A', 1], ['B', 2], ['C', 3]] as const) {
      const row = await prisma.scratchClub.create({ data: { clientId: T, campaignId, name: `Club ${k}`, sortOrder: i, minCases: i * 10, capPerOutlet: 6 } });
      club[k] = row.id;
    }
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await db?.dispose();
  });

  const invariant = async (clubId: string) => {
    const [n, sum, tallies, valued] = await Promise.all([
      prisma.scratchCard.count({ where: { clubId } }),
      prisma.scratchDenomination.aggregate({ where: { clubId }, _sum: { totalCount: true, drawnCount: true } }),
      prisma.scratchZoneDraw.groupBy({ by: ['amountPaise'], where: { clubId }, _sum: { count: true } }),
      prisma.scratchCard.groupBy({ by: ['amountPaise'], where: { clubId, amountPaise: { not: null } }, _count: { _all: true } }),
    ]);
    expect(sum._sum.totalCount ?? 0).toBe(n); // Σ total = cards (M7)
    const denoms = await prisma.scratchDenomination.findMany({ where: { clubId } });
    for (const dn of denoms) {
      expect(dn.drawnCount).toBeLessThanOrEqual(dn.totalCount);
      const t = tallies.find((x) => x.amountPaise === dn.amountPaise)?._sum.count ?? 0;
      const v = valued.find((x) => x.amountPaise === dn.amountPaise)?._count._all ?? 0;
      expect(t).toBe(dn.drawnCount); // zone tallies = drawn
      expect(v).toBe(dn.drawnCount); // card rows carrying the value = drawn
    }
  };

  let batch1: string;

  it('form batch: N unique IN_POOL cards per line, pool totals, clubs locked, audit row', async () => {
    const r = await cards.createFromForm(admin as never, campaignId, {
      lines: [
        { clubId: club.A, amountRupees: 10, count: 700 },
        { clubId: club.A, amountRupees: 50, count: 200 },
        { clubId: club.A, amountRupees: 100, count: 100 },
        { clubId: club.B, amountRupees: 20, count: 30 },
        { clubId: club.B, amountRupees: 200, count: 20 },
      ],
      note: 'first stock',
    });
    batch1 = r.batchId;
    expect(r.cardCount).toBe(1050);
    expect(r.totalPaise).toBe(String(700 * 1000 + 200 * 5000 + 100 * 10000 + 30 * 2000 + 20 * 20000));
    expect(r.clubsLocked.sort()).toEqual(['Club A', 'Club B']);
    const all = await prisma.scratchCard.findMany({ where: { campaignId }, select: { cardNumber: true, status: true, amountPaise: true } });
    expect(all).toHaveLength(1050);
    expect(new Set(all.map((c) => c.cardNumber)).size).toBe(1050);
    for (const c of all) {
      expect(c.cardNumber).toMatch(CARD_NUMBER_RE);
      expect(c.cardNumber.startsWith('PL-')).toBe(true);
      expect(c.status).toBe('IN_POOL');
      expect(c.amountPaise).toBeNull(); // D1′: value drawn later
    }
    const clubs = await prisma.scratchClub.findMany({ where: { campaignId }, orderBy: { sortOrder: 'asc' } });
    expect(clubs.map((c) => c.hasCards)).toEqual([true, true, false]);
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchStockBatch', entityId: batch1, action: 'CREATE' } })).toBe(1);
    await invariant(club.A);
    await invariant(club.B);
  });

  it('refuses a bad form with every problem and writes nothing', async () => {
    const before = await prisma.scratchCard.count({ where: { campaignId } });
    await expect(
      cards.createFromForm(admin as never, campaignId, { lines: [{ clubId: club.A, amountRupees: 0, count: 5 }, { clubId: 'x', amountRupees: 5, count: 5 }] }),
    ).rejects.toThrow(UnprocessableEntityException);
    expect(await prisma.scratchCard.count({ where: { campaignId } })).toBe(before);
  });

  itServer('40 parallel draws on one club (4 zones): no over-draw, tallies = card rows, values never re-rolled', async () => {
    const pool = await prisma.scratchCard.findMany({ where: { clubId: club.A, amountPaise: null }, select: { id: true }, take: 120, orderBy: { cardNumber: 'asc' } });
    const groups = Array.from({ length: 40 }, (_, i) => pool.slice(i * 3, i * 3 + 3).map((c) => c.id));
    const results = await Promise.all(
      groups.map((ids, i) =>
        prisma.$transaction((tx) => draw.assignValuesToCards(tx, { clientId: T, campaignId, clubId: club.A, zoneKey: `Z${i % 4}`, cardIds: ids }), {
          maxWait: 60_000,
          timeout: 60_000,
        }),
      ),
    );
    expect(results.every((r) => !r.replay && r.cards.length === 3)).toBe(true);
    const drawn = await prisma.scratchDenomination.aggregate({ where: { clubId: club.A }, _sum: { drawnCount: true } });
    expect(drawn._sum.drawnCount).toBe(120);
    await invariant(club.A);

    const again = await prisma.$transaction((tx) => draw.assignValuesToCards(tx, { clientId: T, campaignId, clubId: club.A, zoneKey: 'Z0', cardIds: groups[0] }));
    expect(again.replay).toBe(true);
    expect(again.cards).toEqual(results[0].cards);
    expect((await prisma.scratchDenomination.aggregate({ where: { clubId: club.A }, _sum: { drawnCount: true } }))._sum.drawnCount).toBe(120);
  });

  it('a mixed valued/unvalued card set is refused (no re-roll), nothing changes', async () => {
    const valued = await prisma.scratchCard.findFirst({ where: { clubId: club.A, amountPaise: { not: null } } });
    const fresh = await prisma.scratchCard.findFirst({ where: { clubId: club.A, amountPaise: null } });
    if (!valued) return; // pglite mode skipped the parallel draw
    await expect(
      prisma.$transaction((tx) => draw.assignValuesToCards(tx, { clientId: T, campaignId, clubId: club.A, zoneKey: 'Z0', cardIds: [valued.id, fresh!.id] })),
    ).rejects.toThrow(ConflictException);
    expect((await prisma.scratchCard.findUnique({ where: { id: fresh!.id } }))!.amountPaise).toBeNull();
  });

  it('full exhaustion of club B is exact; one more draw is refused (409)', async () => {
    const ids = (await prisma.scratchCard.findMany({ where: { clubId: club.B }, select: { id: true }, orderBy: { id: 'asc' } })).map((c) => c.id);
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += 6) chunks.push(ids.slice(i, i + 6));
    await Promise.all(
      chunks.map((ch, i) =>
        prisma.$transaction((tx) => draw.assignValuesToCards(tx, { clientId: T, campaignId, clubId: club.B, zoneKey: i % 2 ? 'NORTH' : 'UNZONED', cardIds: ch }), {
          maxWait: 60_000,
          timeout: 60_000,
        }),
      ),
    );
    const denoms = await prisma.scratchDenomination.findMany({ where: { clubId: club.B } });
    for (const dn of denoms) expect(dn.drawnCount).toBe(dn.totalCount);
    await invariant(club.B);
    await expect(prisma.$transaction((tx) => draw.drawValues(tx, { clientId: T, campaignId, clubId: club.B, zoneKey: 'NORTH', count: 1 }))).rejects.toThrow(
      ConflictException,
    );
  });

  itServer('card creation racing 20 draws on the same club keeps Σ total = cards and drawn ≤ total', async () => {
    const pool = await prisma.scratchCard.findMany({ where: { clubId: club.A, amountPaise: null }, select: { id: true }, take: 40, orderBy: { cardNumber: 'desc' } });
    const ops: Promise<unknown>[] = [cards.createFromForm(admin as never, campaignId, { lines: [{ clubId: club.A, amountRupees: 10, count: 2000 }] })];
    for (let i = 0; i < 20; i++) {
      const ids = pool.slice(i * 2, i * 2 + 2).map((c) => c.id);
      ops.push(
        prisma.$transaction((tx) => draw.assignValuesToCards(tx, { clientId: T, campaignId, clubId: club.A, zoneKey: 'Z9', cardIds: ids }), {
          maxWait: 60_000,
          timeout: 60_000,
        }),
      );
    }
    await Promise.all(ops);
    await invariant(club.A);
  });

  it('backstop: values drawn on a never-live campaign (test-only state) ⇒ cancel refused loudly, everything rolled back', async () => {
    // Real flows can't draw before switch-on (allocation + redemption need it); the draws above bypass that.
    const cardsBefore = await prisma.scratchCard.count({ where: { campaignId } });
    const denomsBefore = await prisma.scratchDenomination.findMany({ where: { campaignId }, orderBy: { id: 'asc' } });
    const err = await cards.cancelBatch(admin as never, campaignId, batch1, 'typo in count').catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    expect(String(err.message)).toMatch(/fewer cards than values already drawn — the pool is inconsistent; nothing was cancelled/);
    expect((await prisma.scratchStockBatch.findUnique({ where: { id: batch1 } }))!.cancelledAt).toBeNull();
    expect(await prisma.scratchCard.count({ where: { campaignId } })).toBe(cardsBefore);
    expect(await prisma.scratchDenomination.findMany({ where: { campaignId }, orderBy: { id: 'asc' } })).toEqual(denomsBefore);
  });

  it('cancel of an untouched batch deletes its cards, decrements the pool, unlocks a club left without cards, audits', async () => {
    const r = await cards.createFromForm(admin as never, campaignId, { lines: [{ clubId: club.C, amountRupees: 5, count: 10_000 }] });
    expect((await prisma.scratchClub.findUnique({ where: { id: club.C } }))!.hasCards).toBe(true);
    const out = await cards.cancelBatch(admin as never, campaignId, r.batchId, 'typed 10,000 instead of 1,000');
    expect(out.cardsDeleted).toBe(10_000);
    expect(out.clubsWithoutCards).toEqual(['Club C']);
    expect(await prisma.scratchCard.count({ where: { clubId: club.C } })).toBe(0);
    expect(await prisma.scratchDenomination.count({ where: { clubId: club.C } })).toBe(0);
    expect((await prisma.scratchClub.findUnique({ where: { id: club.C } }))!.hasCards).toBe(false);
    const b = await prisma.scratchStockBatch.findUnique({ where: { id: r.batchId } });
    expect(b!.cancelledAt).not.toBeNull();
    expect(b!.cancelReason).toBe('typed 10,000 instead of 1,000');
    expect(await prisma.auditLog.count({ where: { entityId: r.batchId, action: 'UPDATE', entityType: 'ScratchStockBatch' } })).toBe(1);
    await expect(cards.cancelBatch(admin as never, campaignId, r.batchId, 'again please')).rejects.toThrow(ConflictException);
    const s = await cards.summary(admin as never, campaignId);
    const row = s.batches.find((x) => x.id === r.batchId)!;
    expect(row.cancelledAt).not.toBeNull();
    expect(row.cancellable).toBe(false);
  });

  it('never-live campaign: cancelling a top-up batch on a club with drawn values is allowed while the pool still covers them', async () => {
    // Club A ₹100: drawn so far d; top-up 5 more then cancel → allowed (total − 5 ≥ drawn).
    const r = await cards.createFromForm(admin as never, campaignId, { lines: [{ clubId: club.A, amountRupees: 100, count: 5 }] });
    await cards.cancelBatch(admin as never, campaignId, r.batchId, 'not needed after all');
    await invariant(club.A);
  });

  it('Excel: preview classifies, confirm applies all-or-nothing, same file twice refused, stale preview refused', async () => {
    const file = xlsx([
      ['Club', 'Denomination (₹)', 'Number of cards'],
      ['club c', 25, 40],
      ['Club C', 500, 2],
    ]);
    const p = await cards.preview(admin as never, campaignId, file);
    expect(p.canConfirm).toBe(true);
    expect(p.totals.cards).toBe(42);
    expect(p.totals.valuePaise).toBe(String(25 * 100 * 40 + 500 * 100 * 2));
    const c = await cards.confirm(admin as never, campaignId, p.previewId, file);
    expect(c.cardCount).toBe(42);
    expect(await prisma.auditLog.count({ where: { entityId: c.batchId, action: 'IMPORT' } })).toBe(1);

    const again = await cards.preview(admin as never, campaignId, file);
    expect(again.canConfirm).toBe(false);
    expect(again.blocking.join(' ')).toMatch(/already applied/);
    await expect(cards.confirm(admin as never, campaignId, again.previewId, file)).rejects.toThrow(ConflictException);

    const file2 = xlsx([
      ['Club', 'Denomination', 'Cards'],
      ['Club C', 30, 3],
    ]);
    const p2 = await cards.preview(admin as never, campaignId, file2);
    await cards.createFromForm(admin as never, campaignId, { lines: [{ clubId: club.C, amountRupees: 1, count: 1 }] }); // state moves on
    await expect(cards.confirm(admin as never, campaignId, p2.previewId, file2)).rejects.toThrow(/changed since this preview/);

    const bad = xlsx([
      ['Club', 'Denomination (₹)', 'Number of cards'],
      ['Club C', 7, 1],
      ['Nope', 7.5, -1],
    ]);
    const pb = await cards.preview(admin as never, campaignId, bad);
    expect(pb.canConfirm).toBe(false);
    expect(pb.rejectedRows[0].reasons).toHaveLength(3);
    const before = await prisma.scratchCard.count({ where: { clubId: club.C } });
    await expect(cards.confirm(admin as never, campaignId, pb.previewId, bad)).rejects.toThrow(UnprocessableEntityException);
    expect(await prisma.scratchCard.count({ where: { clubId: club.C } })).toBe(before);
    await invariant(club.C);
  });

  it('owner rule: once the campaign has EVER been switched on, no batch can be cancelled (even untouched, even switched off again)', async () => {
    // The audit row exactly as ScratchSetupService.switchCampaign writes it (same tx as the flag flip).
    const switchTo = async (id: string, on: boolean) => {
      await prisma.scratchCampaign.update({ where: { id }, data: { redemptionOn: on } });
      await prisma.auditLog.create({
        data: {
          actorId: admin.sub,
          action: 'UPDATE',
          entityType: 'ScratchCampaign',
          entityId: id,
          oldValues: { redemptionOn: !on },
          newValues: { redemptionOn: on },
          metadata: { clientId: T, module: 'scratch-setup', switch: on ? 'ON' : 'OFF', warnings: [] },
        },
      });
    };
    const openBatches = async () => (await cards.summary(admin as never, campaignId)).batches.filter((b) => !b.cancelledAt);
    const untouched = await cards.createFromForm(admin as never, campaignId, { lines: [{ clubId: club.C, amountRupees: 9, count: 3 }] });
    const refusedGoneLive = async () => {
      const cardsBefore = await prisma.scratchCard.count({ where: { campaignId } });
      const err = await cards.cancelBatch(admin as never, campaignId, untouched.batchId, 'typo in count').catch((e) => e);
      expect(err).toBeInstanceOf(UnprocessableEntityException);
      expect(String(err.message)).toBe(`Batch not cancelled: ${CANCEL_GONE_LIVE}`);
      expect((await prisma.scratchStockBatch.findUnique({ where: { id: untouched.batchId } }))!.cancelledAt).toBeNull();
      expect(await prisma.scratchCard.count({ where: { campaignId } })).toBe(cardsBefore);
      for (const b of await openBatches()) {
        expect(b.cancellable).toBe(false);
        expect(b.cancelBlockers).toEqual([CANCEL_GONE_LIVE]);
      }
    };

    // Never switched on: the untouched batch is cancellable.
    expect((await openBatches()).find((b) => b.id === untouched.batchId)!.cancellable).toBe(true);

    // Another campaign's switch-on doesn't count.
    const other = await prisma.scratchCampaign.create({
      data: { clientId: T, code: 'OTH', name: 'Other', startsAt: new Date(), endsAt: new Date(Date.now() + 86_400_000), cardPrefix: 'OT', createdById: admin.sub },
    });
    await switchTo(other.id, true);
    expect((await openBatches()).find((b) => b.id === untouched.batchId)!.cancellable).toBe(true);

    // Switched on now ⇒ refused.
    await switchTo(campaignId, true);
    await refusedGoneLive();

    // Switched off again ⇒ still refused (it has gone live once).
    await switchTo(campaignId, false);
    expect((await prisma.scratchCampaign.findUnique({ where: { id: campaignId } }))!.redemptionOn).toBe(false);
    await refusedGoneLive();

    // Adding cards is still allowed after going live.
    await expect(cards.createFromForm(admin as never, campaignId, { lines: [{ clubId: club.C, amountRupees: 9, count: 2 }] })).resolves.toMatchObject({ cardCount: 2 });
    await invariant(club.C);
  });

  it('tenant isolation: another tenant sees nothing and cannot cancel', async () => {
    const other = { ...admin, clientId: `${T}x` };
    await expect(cards.summary(other as never, campaignId)).rejects.toThrow(NotFoundException);
    await expect(cards.cancelBatch(other as never, campaignId, batch1, 'cross tenant')).rejects.toThrow(NotFoundException);
    await expect(cards.createFromForm(other as never, campaignId, { lines: [{ clubId: club.A, amountRupees: 5, count: 1 }] })).rejects.toThrow();
  });
});
