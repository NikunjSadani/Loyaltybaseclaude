import { ConflictException, InternalServerErrorException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ScratchCardsService, CARD_NUMBER_MAX_ROUNDS } from './cards.service';
import { ScratchCardsController } from './cards.controller';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { CANCEL_GONE_LIVE, CARD_NUMBER_RE } from './cards.rules';
import { ScratchDrawService } from './draw.service';

/* eslint-disable @typescript-eslint/no-explicit-any */
const user = { sub: 'u1', clientId: 't1', role: 'GIFSY_ADMIN', assumed: true } as never;

describe('ScratchCardsService — card number insertion (OQ-11, D15)', () => {
  const svc = new ScratchCardsService({} as never);
  const insert = (tx: unknown, n: number) =>
    (svc as unknown as { insertCards: (tx: unknown, b: unknown, p: string, n: number) => Promise<number> }).insertCards(
      tx,
      { clientId: 't1', campaignId: 'k', clubId: 'c', stockBatchId: 'b' },
      'PL',
      n,
    );

  it('chunks by 1,000 and regenerates the shortfall after a collision', async () => {
    const calls: number[] = [];
    let first = true;
    const tx = {
      scratchCard: {
        createMany: jest.fn(async ({ data }: { data: Array<{ cardNumber: string }> }) => {
          calls.push(data.length);
          for (const d of data) expect(d.cardNumber).toMatch(CARD_NUMBER_RE);
          if (first) {
            first = false;
            return { count: data.length - 2 }; // 2 collided
          }
          return { count: data.length };
        }),
      },
    };
    await expect(insert(tx, 2500)).resolves.toBe(2500);
    expect(calls).toEqual([1000, 2, 1000, 500]);
  });

  it('refuses loudly (500, nothing short) after the max rounds', async () => {
    const tx = { scratchCard: { createMany: jest.fn(async () => ({ count: 0 })) } };
    await expect(insert(tx, 3)).rejects.toThrow(InternalServerErrorException);
    expect(tx.scratchCard.createMany).toHaveBeenCalledTimes(CARD_NUMBER_MAX_ROUNDS);
  });
});

describe('ScratchCardsService — form validation lists every problem', () => {
  it('422 with one entry per bad line + duplicates; nothing written', async () => {
    const prisma = {
      scratchClub: { findMany: jest.fn(async () => [{ id: 'c1', name: 'Gold', sortOrder: 1, hasCards: false }]) },
      scratchCampaign: { findFirst: jest.fn(async () => ({ id: 'k', code: 'PL', name: 'x', cardPrefix: 'PL' })) },
      $transaction: jest.fn(),
    };
    const svc = new ScratchCardsService(prisma as never);
    const err = await svc
      .createFromForm(user, 'k', {
        lines: [
          { clubId: 'nope', amountRupees: 10.5, count: 0 },
          { clubId: 'c1', amountRupees: 50, count: 60_000 },
        ],
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    const problems = (err.getResponse() as { details: { problems: string[] } }).details.problems;
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/Line 1: choose a club.*whole number.*at least 1/);
    expect(problems[1]).toMatch(/Line 2: number of cards 60,000/);
    expect(prisma.$transaction).not.toHaveBeenCalled();

    const dup = await svc
      .createFromForm(user, 'k', { lines: [{ clubId: 'c1', amountRupees: 50, count: 1 }, { clubId: 'c1', amountRupees: 50, count: 2 }] })
      .catch((e) => e);
    expect((dup.getResponse() as { details: { problems: string[] } }).details.problems[0]).toMatch(/Gold ₹50 appears 2 times/);
  });
});

describe('ScratchCardsService — form create with a request key (lost-reply retry, 2026-12-04)', () => {
  const KEY = '0f1e2d3c-4b5a-6978-8a9b-acbdcedfe0f1';
  const LINES = [{ clubId: 'c1', amountRupees: 50, count: 3 }];
  const VIEW = {
    batchId: 'b1',
    source: 'FORM',
    cardCount: 3,
    totalPaise: '15000',
    lines: [{ clubId: 'c1', amountPaise: '5000', count: 3, clubName: 'Gold' }],
    clubsLocked: ['Gold'],
  };
  const storedBatch = (over: Record<string, unknown> = {}) => ({
    id: 'b1',
    source: 'FORM',
    cardCount: 3,
    totalPaise: 15000n,
    lines: [{ clubId: 'c1', amountPaise: '5000', count: 3 }],
    requestKey: KEY,
    ...over,
  });
  function prismaWith(batch: unknown) {
    const prisma: any = {
      scratchClub: { findMany: jest.fn(async () => [{ id: 'c1', name: 'Gold', sortOrder: 1, hasCards: true }]) },
      scratchCampaign: { findFirst: jest.fn(async () => ({ id: 'k', code: 'PL', name: 'x', cardPrefix: 'PL' })) },
      scratchStockBatch: { findFirst: jest.fn(async () => batch) },
      auditLog: { findFirst: jest.fn(async () => ({ newValues: VIEW })) },
      $transaction: jest.fn(async () => {
        throw new Error('must not open a transaction');
      }),
    };
    return prisma;
  }

  it('the SAME key again ⇒ the ORIGINAL batch result (same shape) + alreadyCreated, nothing created', async () => {
    const prisma = prismaWith(storedBatch());
    const out = await new ScratchCardsService(prisma).createFromForm(user, 'k', { lines: LINES, requestKey: KEY });
    expect(out).toEqual({ ...VIEW, alreadyCreated: true });
    expect(prisma.scratchStockBatch.findFirst).toHaveBeenCalledWith({ where: { clientId: 't1', campaignId: 'k', requestKey: KEY } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('the replay is answered even if a club changed since (no misleading "not created" re-validation)', async () => {
    const prisma = prismaWith(storedBatch());
    prisma.scratchClub.findMany.mockResolvedValue([]); // club gone ⇒ fresh validation would refuse
    const out = await new ScratchCardsService(prisma).createFromForm(user, 'k', { lines: LINES, requestKey: KEY });
    expect(out.alreadyCreated).toBe(true);
  });

  it('the key reused for DIFFERENT lines ⇒ loud 409, nothing created', async () => {
    const prisma = prismaWith(storedBatch());
    await expect(
      new ScratchCardsService(prisma).createFromForm(user, 'k', { lines: [{ clubId: 'c1', amountRupees: 50, count: 4 }], requestKey: KEY }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a new key ⇒ creates (opens the transaction); no key ⇒ old behaviour, no key lookup', async () => {
    const created = { ...VIEW, alreadyCreated: false };
    const prisma = prismaWith(null);
    prisma.$transaction = jest.fn(async () => created);
    const svc = new ScratchCardsService(prisma);
    await expect(svc.createFromForm(user, 'k', { lines: LINES, requestKey: KEY })).resolves.toEqual(created);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    prisma.scratchStockBatch.findFirst.mockClear();
    await svc.createFromForm(user, 'k', { lines: LINES });
    expect(prisma.scratchStockBatch.findFirst).not.toHaveBeenCalled();
  });

  it('a concurrent same-key create lost the unique race (P2002) ⇒ answers with the winner batch', async () => {
    const prisma = prismaWith(null);
    prisma.$transaction = jest.fn(async () => {
      prisma.scratchStockBatch.findFirst.mockResolvedValue(storedBatch()); // the winner committed meanwhile
      throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test', meta: { target: ['campaignId', 'requestKey'] } });
    });
    const out = await new ScratchCardsService(prisma).createFromForm(user, 'k', { lines: LINES, requestKey: KEY });
    expect(out).toEqual({ ...VIEW, alreadyCreated: true });
  });

  it('no audit row (unexpected) ⇒ rebuilt from the batch itself, still alreadyCreated', async () => {
    const prisma = prismaWith(storedBatch());
    prisma.auditLog.findFirst.mockResolvedValue(null);
    const out = await new ScratchCardsService(prisma).createFromForm(user, 'k', { lines: LINES, requestKey: KEY });
    expect(out).toEqual({ ...VIEW, clubsLocked: [], alreadyCreated: true });
  });
});

describe('ScratchCardsService — cancel blockers (owner: only while the campaign has never been switched on)', () => {
  const svc = new ScratchCardsService({} as never);
  const blockers = (
    batch: { cancelledAt: Date | null; lines: unknown; cardCount: number },
    everSwitchedOn: boolean,
    status: Record<string, number>,
    denoms: Record<string, { totalCount: number; drawnCount: number }>,
  ) =>
    (svc as unknown as { cancelBlockers: (...a: unknown[]) => string[] }).cancelBlockers(
      batch,
      everSwitchedOn,
      new Map(Object.entries(status)),
      new Map(Object.entries(denoms)),
      () => 'Gold',
    );
  const lines = [{ clubId: 'c1', amountPaise: '5000', count: 10 }];
  const open = { cancelledAt: null, lines, cardCount: 10 };

  it('cancellable when the campaign never went live and every card is in the pool', () => {
    expect(blockers(open, false, { IN_POOL: 10 }, { 'c1|5000': { totalCount: 30, drawnCount: 0 } })).toEqual([]);
  });
  it('gone live ⇒ refused with ONLY the gone-live message, regardless of draws or card states', () => {
    expect(blockers(open, true, { IN_POOL: 10 }, { 'c1|5000': { totalCount: 30, drawnCount: 0 } })).toEqual([CANCEL_GONE_LIVE]);
    expect(blockers(open, true, { IN_POOL: 7, HELD: 2, ISSUED: 1 }, { 'c1|5000': { totalCount: 30, drawnCount: 25 } })).toEqual([CANCEL_GONE_LIVE]);
    expect(CANCEL_GONE_LIVE).toBe("This campaign has gone live — batches can't be cancelled; add cards instead.");
  });
  it('never live: still lists allocated + issued cards (every card must be in the pool); no drawn-value blocker any more', () => {
    const b = blockers(open, false, { IN_POOL: 7, HELD: 2, ISSUED: 1 }, { 'c1|5000': { totalCount: 30, drawnCount: 0 } });
    expect(b).toHaveLength(2);
    expect(b.join(' ')).toMatch(/2 of its cards are allocated/);
    expect(b.join(' ')).toMatch(/1 of its cards are already issued/);
    expect(b.join(' ')).not.toMatch(/drawn/);
  });
  it('held cards: names the holders (first 10), and says to extend an ended campaign', () => {
    const run = (holders: string[], ended: boolean) =>
      (svc as unknown as { cancelBlockers: (...a: unknown[]) => string[] }).cancelBlockers(
        open, false, new Map([['HELD', 10]]), new Map([['c1|5000', { totalCount: 30, drawnCount: 0 }]]), () => 'Gold', { holders, ended },
      )[0];
    expect(run(['Ravi (PLD-1) 10 Gold'], false)).toBe('10 of its cards are allocated to sales users — retrieve them to the pool first. Held by: Ravi (PLD-1) 10 Gold.');
    expect(run(Array.from({ length: 12 }, (_, i) => `P${i}`), true)).toMatch(/P9 and 2 more\. The campaign has ended, so extend its end date before retrieving\.$/);
  });
  it('pool smaller than the batch ⇒ inconsistency blocker', () => {
    expect(blockers(open, false, { IN_POOL: 10 }, { 'c1|5000': { totalCount: 5, drawnCount: 0 } }).join(' ')).toMatch(/pool has fewer cards than this batch created/);
  });
  it('already cancelled wins over gone-live', () => {
    expect(blockers({ ...open, cancelledAt: new Date() }, true, {}, {})).toEqual(['Already cancelled.']);
  });
});

describe('ScratchCardsService — "has this campaign ever been switched on"', () => {
  const ever = (campaign: { redemptionOn: boolean } | null, auditHit: boolean) => {
    const db = {
      scratchCampaign: { findFirst: jest.fn(async () => campaign) },
      auditLog: { findFirst: jest.fn(async () => (auditHit ? { id: 'a1' } : null)) },
    };
    const svc = new ScratchCardsService({} as never);
    const p = (svc as unknown as { everSwitchedOn: (db: unknown, c: string, id: string) => Promise<boolean> }).everSwitchedOn(db, 't1', 'k1');
    return { p, db };
  };

  it('switched on now ⇒ true without reading the audit', async () => {
    const { p, db } = ever({ redemptionOn: true }, false);
    await expect(p).resolves.toBe(true);
    expect(db.auditLog.findFirst).not.toHaveBeenCalled();
  });
  it('off now but a switch-ON audit row exists ⇒ true (looks for ScratchCampaign rows with newValues.redemptionOn = true)', async () => {
    const { p, db } = ever({ redemptionOn: false }, true);
    await expect(p).resolves.toBe(true);
    expect(db.scratchCampaign.findFirst).toHaveBeenCalledWith({ where: { id: 'k1', clientId: 't1' }, select: { redemptionOn: true } });
    expect(db.auditLog.findFirst).toHaveBeenCalledWith({
      where: { entityType: 'ScratchCampaign', entityId: 'k1', newValues: { path: ['redemptionOn'], equals: true } },
      select: { id: true },
    });
  });
  it('never switched on ⇒ false', async () => {
    await expect(ever({ redemptionOn: false }, false).p).resolves.toBe(false);
  });
  it('campaign of another tenant / missing ⇒ 404', async () => {
    await expect(ever(null, false).p).rejects.toThrow(NotFoundException);
  });
});

describe('ScratchCardsController — access', () => {
  it('GIFSY_ADMIN only + ScratchFeatureGuard', () => {
    expect(Reflect.getMetadata('roles', ScratchCardsController)).toEqual(['GIFSY_ADMIN']);
    expect(Reflect.getMetadata(GUARDS_METADATA, ScratchCardsController)).toEqual([ScratchFeatureGuard]);
  });
});

describe('ScratchDrawService.resolveZoneKey (§3.2 — zone = the ZNM above the rep, owner 2026-12-01)', () => {
  // Behaviour against the real schema (soft-deleted ASM / ZNM, cycle, foreign-tenant manager, depth bound) is proven
  // in test/scratch-zone.e2e-spec.ts. Here: the query SHAPE (bounded, tenant-scoped at every step, never the whole
  // tenant) and that a broken chain is logged loudly.
  const rawTx = (rows: Array<{ id: string; reportingToId: string | null; code: string | null }>) => {
    const $queryRaw = jest.fn(async (..._args: unknown[]) => rows);
    const findMany = jest.fn();
    return { $queryRaw, salesUser: { findMany } };
  };

  it('ONE recursive query up the rep’s own chain — tenant-scoped people AND levels, hop-bounded, stops at the ZNM', async () => {
    const t = rawTx([
      { id: 'xsr', reportingToId: 'so', code: 'XSR' },
      { id: 'so', reportingToId: 'znm', code: 'SO' },
      { id: 'znm', reportingToId: 'nsm', code: 'ZNM' },
    ]);
    await expect(new ScratchDrawService().resolveZoneKey(t as never, 't1', 'xsr')).resolves.toBe('znm');
    expect(t.salesUser.findMany).not.toHaveBeenCalled(); // never the whole tenant
    const [strings, ...values] = t.$queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join('?');
    expect(sql).toMatch(/WITH RECURSIVE/);
    expect(sql).toContain('su.id = ? AND su."clientId" = ?');
    expect(sql).toContain('p.id = c."reportingToId" AND p."clientId" = ?');
    expect(sql.match(/hl\."clientId" = \?/g)).toHaveLength(2);
    expect(sql).toContain('c.depth < ?');
    expect(sql).not.toMatch(/deletedAt|isActive/); // walks THROUGH removed / inactive people
    expect(values).toEqual(expect.arrayContaining(['t1', 'xsr', 20, 'ZNM']));
  });

  it('a broken chain ⇒ UNZONED and a WARNING naming the rep and the broken edge', async () => {
    const svc = new ScratchDrawService();
    const warn = jest.spyOn((svc as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    const t = rawTx([{ id: 'xsr', reportingToId: 'ghost', code: 'XSR' }]); // manager row not in this tenant
    await expect(svc.resolveZoneKey(t as never, 't1', 'xsr')).resolves.toBe('UNZONED');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/broken reporting chain for sales user xsr .*DANGLING at xsr → ghost/));
    warn.mockClear();
    const ok = rawTx([{ id: 'xsr', reportingToId: null, code: 'XSR' }]); // natural top: no ZNM, NOT broken
    await expect(svc.resolveZoneKey(ok as never, 't1', 'xsr')).resolves.toBe('UNZONED');
    expect(warn).not.toHaveBeenCalled();
  });
});
