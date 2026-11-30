import { InternalServerErrorException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ScratchCardsService, CARD_NUMBER_MAX_ROUNDS } from './cards.service';
import { ScratchCardsController } from './cards.controller';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { CANCEL_GONE_LIVE, CARD_NUMBER_RE } from './cards.rules';
import { ScratchDrawService } from './draw.service';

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

describe('ScratchDrawService.resolveZoneKey (§3.2)', () => {
  const svc = new ScratchDrawService();
  const tx = (users: Array<{ id: string; reportingToId: string | null; zone: string | null }>) => ({
    salesUser: {
      findMany: jest.fn(async (args: { select: Record<string, boolean>; where: { id?: { in: string[] } } }) => {
        if (args.select.zone) return users.filter((u) => args.where.id!.in.includes(u.id)).map((u) => ({ id: u.id, zone: u.zone }));
        return users.map((u) => ({ id: u.id, reportingToId: u.reportingToId, userId: u.id, isActive: true, deletedAt: null }));
      }),
    },
  });
  it('first non-empty zone walking up, normalised', async () => {
    const t = tx([
      { id: 'nsm', reportingToId: null, zone: 'all india' },
      { id: 'znm', reportingToId: 'nsm', zone: ' north  east ' },
      { id: 'so', reportingToId: 'znm', zone: '' },
      { id: 'xsr', reportingToId: 'so', zone: null },
    ]);
    await expect(svc.resolveZoneKey(t as never, 't1', 'xsr')).resolves.toBe('NORTH EAST');
  });
  it('no zone anywhere ⇒ UNZONED', async () => {
    const t = tx([
      { id: 'a', reportingToId: null, zone: null },
      { id: 'b', reportingToId: 'a', zone: '  ' },
    ]);
    await expect(svc.resolveZoneKey(t as never, 't1', 'b')).resolves.toBe('UNZONED');
  });
});
