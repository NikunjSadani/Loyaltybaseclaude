/**
 * Lost-reply fixes (owner decision 2026-12-04) × REAL Postgres — request keys on the outlet reveal and on the Gifsy
 * "Create cards" form. Proves on the real schema + the new unique indexes (migration 20261204100000_scratch_request_keys):
 *   reveal — N concurrent POST /reveal with the SAME key reveal exactly ONE card and all answer with it; a repeat of
 *            the key returns that card again without revealing another; a new key reveals the next slot; no key keeps
 *            the old behaviour; a one-card link retried with its key gets its card back (not "already revealed").
 *   create — N concurrent creates with the SAME key make exactly ONE batch (cards + pool counted once), every caller
 *            gets that batch (the others flagged alreadyCreated); the key with different lines ⇒ 409; a new key ⇒ a
 *            second batch.
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_ADMIN_URL=postgresql://…@localhost:<port>/postgres npx jest --config ./test/jest-e2e.json scratch-request-keys --maxWorkers=1
 * Neither WRE_PG_ADMIN_URL nor WRE_PG_EMBEDDED set → skipped. Concurrency cases need the real server mode.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchCardsService } from '../src/scratch/draw/cards.service';
import { ScratchPublicService } from '../src/scratch/public/scratch-public.service';
import { mintLinkToken } from '../src/scratch/public/link-token';
import { DisposableDb, disposableMode, serverOnly, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(300_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const itServer = serverOnly(MODE, 'a true race / storm needs parallel sessions — PGlite runs one serialised session, so it would prove nothing');
const rid = () => randomBytes(4).toString('hex');

d(`Scratch request keys × real Postgres (lost-reply fixes) [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let pub: ScratchPublicService;
  let cards: ScratchCardsService;
  const T = `srk${rid()}`;
  let admin: { sub: string; clientId: string; role: string; assumed: boolean };
  let campaignId: string;
  let clubId: string;
  let batchId: string;
  let salesUserId: string;
  let n = 0;

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 30 });
    prisma = db.prisma({ poolSize: 30 });
    const ps = prisma as unknown as PrismaService;
    pub = new ScratchPublicService(ps);
    cards = new ScratchCardsService(ps);
    console.log(`[request-keys] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
    await prisma.client.create({
      data: {
        id: T, internalName: T, status: 'ACTIVE', onboardedAt: new Date(),
        branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      },
    });
    const u = await prisma.user.create({ data: { clientId: T, phone: `9${rid()}`, name: 'Gifsy Admin', role: 'GIFSY_ADMIN' } });
    admin = { sub: u.id, clientId: T, role: 'GIFSY_ADMIN', assumed: true };
    const lvl = await prisma.salesHierarchyLevel.create({ data: { clientId: T, code: 'XSR', name: 'XSR', level: 1 } });
    const rep = await prisma.user.create({ data: { clientId: T, phone: `8${rid()}`, name: 'Rep', role: 'SALES_ISR' as never, status: 'ACTIVE' } });
    salesUserId = (await prisma.salesUser.create({ data: { clientId: T, userId: rep.id, hierarchyLevelId: lvl.id, employeeCode: 'E-1' } })).id;
    const c = await prisma.scratchCampaign.create({
      data: {
        clientId: T, code: 'DIW', name: 'Diwali', cardPrefix: 'PL', createdById: u.id, redemptionOn: false,
        startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 30 * 86_400_000),
      },
    });
    campaignId = c.id;
    clubId = (await prisma.scratchClub.create({ data: { clientId: T, campaignId, name: 'Gold', sortOrder: 1, minCases: 1, capPerOutlet: 6 } })).id;
    batchId = (
      await prisma.scratchStockBatch.create({
        data: { clientId: T, campaignId, source: 'FORM', lines: [], cardCount: 0, totalPaise: 0n, createdById: u.id },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await db?.dispose();
  });

  /** A live outlet link with `amounts.length` issued, unrevealed cards and a confirmed UPI. Returns the raw token. */
  async function link(amounts: bigint[]): Promise<{ token: string; redemptionId: string }> {
    await prisma.scratchCampaign.update({ where: { id: campaignId }, data: { redemptionOn: true } });
    const code = `${1_000_000 + n++}`;
    const outlet = await prisma.scratchOutlet.create({
      data: { clientId: T, campaignId, outletCode: code, outletCodeKey: code, inList: true, nameSource: 'NONE', upiId: `shop${code}@ybl`, upiKey: `shop${code}@ybl` },
    });
    const { token, hash } = mintLinkToken();
    const r = await prisma.scratchRedemption.create({
      data: {
        clientId: T, campaignId, outletId: outlet.id, clubId, ref: `SC-DIW-${code}`,
        redeemedByUserId: admin.sub, redeemedBySalesUserId: salesUserId, zoneKey: 'Z', outletMobile: `98765${code.slice(-5)}`,
        casesBefore: 0, casesAfter: 10, cardCount: amounts.length, totalAmountPaise: amounts.reduce((s, a) => s + a, 0n),
        otpCodeId: `otp-${rid()}`, idempotencyKey: `k-${rid()}`, linkTokenHash: hash, linkIssuedAt: new Date(),
        outletProgress: 'UPI_CAPTURED', upiIdSnapshot: `shop${code}@ybl`, upiCapturedAt: new Date(),
      },
    });
    for (const [i, amountPaise] of amounts.entries()) {
      await prisma.scratchCard.create({
        data: {
          clientId: T, campaignId, clubId, stockBatchId: batchId, cardNumber: `PL-${T}-${n++}`, status: 'ISSUED',
          redemptionId: r.id, slot: i + 1, amountPaise, zoneKey: 'Z', drawnAt: new Date(), approvalStatus: 'PENDING',
        },
      });
    }
    return { token, redemptionId: r.id };
  }

  const revealedRows = (redemptionId: string) =>
    prisma.scratchCard.findMany({ where: { redemptionId, revealedAt: { not: null } }, select: { slot: true, revealKey: true }, orderBy: { slot: 'asc' } });

  itServer('reveal: 12 concurrent requests with the SAME key reveal exactly ONE card and all answer with it', async () => {
    const { token, redemptionId } = await link([11_100n, 22_200n, 33_300n]);
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 12 }, () => pub.reveal(token, T, null, key)));
    for (const r of results) {
      expect(r.card).toEqual({ slot: 1, amountPaise: 11_100 });
      expect(r.revealed).toEqual([{ slot: 1, amountPaise: 11_100 }]);
      expect(r.done).toBe(false);
    }
    expect(await revealedRows(redemptionId)).toEqual([{ slot: 1, revealKey: key }]);
    // slots 2 + 3 stay hidden and unrevealed (no amount leaked in any answer)
    expect(JSON.stringify(results)).not.toMatch(/22200|33300/);
  });

  it('reveal: a repeat of the key (lost reply) returns the SAME card; a new key reveals the next; no key = old behaviour', async () => {
    const { token, redemptionId } = await link([11_100n, 22_200n, 33_300n]);
    const k1 = randomUUID();
    const first = await pub.reveal(token, T, null, k1);
    expect(first.card).toEqual({ slot: 1, amountPaise: 11_100 });
    const again = await pub.reveal(token, T, null, k1); // the "Try again" after a lost reply
    expect(again.card).toEqual({ slot: 1, amountPaise: 11_100 });
    expect(again.revealed).toEqual([{ slot: 1, amountPaise: 11_100 }]);
    const k2 = randomUUID();
    expect((await pub.reveal(token, T, null, k2)).card).toEqual({ slot: 2, amountPaise: 22_200 });
    const last = await pub.reveal(token, T, null); // an old page without a key
    expect(last.card).toEqual({ slot: 3, amountPaise: 33_300 });
    expect(last.done).toBe(true);
    expect(await revealedRows(redemptionId)).toEqual([
      { slot: 1, revealKey: k1 },
      { slot: 2, revealKey: k2 },
      { slot: 3, revealKey: null },
    ]);
    // the finished link: k2 again still answers with ITS card; exactly one completion message
    expect((await pub.reveal(token, T, null, k2)).card).toEqual({ slot: 2, amountPaise: 22_200 });
    expect(await prisma.scratchMessage.count({ where: { redemptionId, kind: 'AMOUNT_REVEALED' } })).toBe(1);
    const red = await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: redemptionId } });
    expect(red.outletProgress).toBe('SCRATCHED');
  });

  it('reveal: a ONE-card link retried with its key gets its card back (never "already revealed elsewhere")', async () => {
    const { token } = await link([50_000n]);
    const key = randomUUID();
    expect((await pub.reveal(token, T, null, key)).card).toEqual({ slot: 1, amountPaise: 50_000 });
    const retry = await pub.reveal(token, T, null, key);
    expect(retry.card).toEqual({ slot: 1, amountPaise: 50_000 });
    expect(retry.done).toBe(true);
    // a DIFFERENT key on the finished link honestly gets card:null (nothing left to reveal)
    expect((await pub.reveal(token, T, null, randomUUID())).card).toBeNull();
  });

  itServer('create cards: 8 concurrent creates with the SAME key ⇒ exactly ONE batch; every caller gets it', async () => {
    await prisma.scratchCampaign.update({ where: { id: campaignId }, data: { redemptionOn: false } });
    const club2 = await prisma.scratchClub.create({ data: { clientId: T, campaignId, name: `Silver ${rid()}`, sortOrder: 2, minCases: 5, capPerOutlet: 6 } });
    const key = randomUUID();
    const lines = [{ clubId: club2.id, amountRupees: 25, count: 40 }];
    const results = await Promise.all(Array.from({ length: 8 }, () => cards.createFromForm(admin as never, campaignId, { lines, requestKey: key })));
    const ids = new Set(results.map((r) => r.batchId));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => !r.alreadyCreated)).toHaveLength(1);
    for (const r of results) {
      expect(r.cardCount).toBe(40);
      expect(r.totalPaise).toBe(String(40 * 2500));
      expect(r.lines).toEqual([{ clubId: club2.id, amountPaise: '2500', count: 40, clubName: club2.name }]);
    }
    // the replay carries the ORIGINAL answer (from the audit row), incl. "club locked" — same shape as the first reply
    for (const r of results) expect(r.clubsLocked).toEqual([club2.name]);
    expect(await prisma.scratchStockBatch.count({ where: { campaignId, requestKey: key } })).toBe(1);
    expect(await prisma.scratchCard.count({ where: { clubId: club2.id } })).toBe(40);
    const denom = await prisma.scratchDenomination.findFirstOrThrow({ where: { clubId: club2.id } });
    expect(denom.totalCount).toBe(40);
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchStockBatch', entityId: [...ids][0], action: 'CREATE' } })).toBe(1);
  });

  it('create cards: the key re-sent after a lost reply ⇒ the same batch; with different lines ⇒ 409; a new key ⇒ a new batch', async () => {
    await prisma.scratchCampaign.update({ where: { id: campaignId }, data: { redemptionOn: false } });
    const club3 = await prisma.scratchClub.create({ data: { clientId: T, campaignId, name: `Bronze ${rid()}`, sortOrder: 3, minCases: 9, capPerOutlet: 6 } });
    const key = randomUUID();
    const lines = [{ clubId: club3.id, amountRupees: 10, count: 5 }];
    const first = await cards.createFromForm(admin as never, campaignId, { lines, requestKey: key });
    expect(first.alreadyCreated).toBe(false);
    const again = await cards.createFromForm(admin as never, campaignId, { lines, requestKey: key });
    expect(again).toEqual({ ...first, alreadyCreated: true });
    await expect(
      cards.createFromForm(admin as never, campaignId, { lines: [{ clubId: club3.id, amountRupees: 10, count: 6 }], requestKey: key }),
    ).rejects.toBeInstanceOf(ConflictException);
    const other = await cards.createFromForm(admin as never, campaignId, { lines, requestKey: randomUUID() });
    expect(other.batchId).not.toBe(first.batchId);
    const noKey = await cards.createFromForm(admin as never, campaignId, { lines });
    expect(noKey.alreadyCreated).toBe(false);
    expect(await prisma.scratchCard.count({ where: { clubId: club3.id } })).toBe(15);
  });

  it('create cards: a retry whose batch was CANCELLED since ⇒ a loud 409, never "already created" (audit 2026-12-04 M1)', async () => {
    await prisma.scratchCampaign.update({ where: { id: campaignId }, data: { redemptionOn: false } });
    const club4 = await prisma.scratchClub.create({ data: { clientId: T, campaignId, name: `Copper ${rid()}`, sortOrder: 4, minCases: 11, capPerOutlet: 6 } });
    const key = randomUUID();
    const lines = [{ clubId: club4.id, amountRupees: 10, count: 2 }];
    const first = await cards.createFromForm(admin as never, campaignId, { lines, requestKey: key });
    await prisma.scratchStockBatch.update({ where: { id: first.batchId }, data: { cancelledAt: new Date() } });
    const err = await cards.createFromForm(admin as never, campaignId, { lines, requestKey: key }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).message).toMatch(/was cancelled on \d{4}-\d{2}-\d{2} — its cards no longer exist/);
    expect(await prisma.scratchStockBatch.count({ where: { campaignId, requestKey: key } })).toBe(1); // nothing new created
  });
});
