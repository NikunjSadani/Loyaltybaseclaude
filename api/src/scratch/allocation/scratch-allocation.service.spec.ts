/**
 * WP-W4 — ScratchAllocationService with a mocked Prisma: access matrix (SALES / pool operators / MIS read-only /
 * other roles), OQ-14 refusal before any card is touched, idempotency fast path + loud key-reuse conflict,
 * tenant isolation of every read, and the controller wiring (ScratchFeatureGuard + roles).
 * The SQL (locks, path updates, balances) is proven on real Postgres in test/scratch-allocation-concurrency.e2e-spec.ts.
 */
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ScratchAllocationService } from './scratch-allocation.service';
import { ScratchAllocationCampaignsController, ScratchAllocationController } from './scratch-allocation.controller';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';

/* eslint-disable @typescript-eslint/no-explicit-any */

// The zonal-admin resolver is mocked per test (the real one is pinned by api/src/sales/zonal.spec.ts); every other
// export of the shared zone module (zoneMembers, isZonalLevel …) is the real code.
jest.mock('../../sales/zonal', () => ({ ...jest.requireActual('../../sales/zonal'), loadZonalByUser: jest.fn(async () => null) }));
import { loadZonalByUser } from '../../sales/zonal';
const zonalByUser = loadZonalByUser as jest.MockedFunction<typeof loadZonalByUser>;

const T = 'pladisindia';
const u = (role: string, extra: Partial<JwtPayload> = {}): JwtPayload => ({ sub: `u-${role}`, role, clientId: T, phone: '', name: role, ...extra });
const NOW = Date.now();
const LIVE = { id: 'camp1', name: 'Diwali', code: 'DIW', redemptionOn: true, startsAt: new Date(NOW - 86_400_000), endsAt: new Date(NOW + 86_400_000) };

function makePrisma(campaign = LIVE) {
  const p: any = {
    salesUser: {
      findFirst: jest.fn(async ({ where }: any) => (where.userId === 'u-SALES_ASM' && where.clientId === T ? { id: 'su-asm' } : null)),
      findMany: jest.fn(async () => []),
    },
    scratchCampaign: { findFirst: jest.fn(async ({ where }: any) => (where.id === campaign.id && where.clientId === T ? campaign : null)) },
    client: { findUnique: jest.fn(async () => ({ features: { scratchCards: true } })) },
    scratchClub: { findFirst: jest.fn(async () => ({ id: 'club1', name: 'Gold' })), findMany: jest.fn(async () => []) },
    scratchAllocation: { findUnique: jest.fn(async () => null), findFirst: jest.fn(async () => null), create: jest.fn() },
    scratchAllocationHop: { createMany: jest.fn() },
    scratchCard: { groupBy: jest.fn(async () => []) },
    scratchRedemption: { groupBy: jest.fn(async () => []) },
    auditLog: { create: jest.fn() },
    $queryRaw: jest.fn(async () => [{ redemptionOn: campaign.redemptionOn, startsAt: campaign.startsAt, endsAt: campaign.endsAt }]),
    $executeRaw: jest.fn(async () => 0),
  };
  p.$transaction = jest.fn(async (fn: any) => fn(p));
  return p;
}

/** Nothing moved: the only raw write allowed is the idempotency-key advisory lock taken first in the transaction. */
function expectNoCardWrite(prisma: any) {
  const writes = (prisma.$executeRaw as jest.Mock).mock.calls.map((c: any[]) => (c[0] as string[]).join('?'));
  expect(writes.filter((t: string) => !t.includes('pg_advisory_xact_lock'))).toEqual([]);
}

const ALLOC = { idempotencyKey: 'key-12345678', clubId: 'club1', toSalesUserId: 'su-so', count: 2 };

describe('ScratchAllocationService — access', () => {
  it('resolves SALES to their live SalesUser in THIS tenant, pool operators to POOL, MIS to READ', async () => {
    const svc = new ScratchAllocationService(makePrisma());
    await expect(svc.actor(u('SALES_ASM'))).resolves.toEqual({ kind: 'SALES', salesUserId: 'su-asm', clientId: T });
    await expect(svc.actor(u('CLIENT_ADMIN'))).resolves.toEqual({ kind: 'POOL', clientId: T });
    await expect(svc.actor(u('GIFSY_ADMIN', { assumed: true }))).resolves.toEqual({ kind: 'POOL', clientId: T });
    await expect(svc.actor(u('MIS_USER'))).resolves.toEqual({ kind: 'READ', clientId: T });
  });

  it('"Hide the tier" ON: a SALES_ISR is refused on the club-based allocate screens (team / campaigns / allocate); OFF + other roles unchanged', async () => {
    const prisma = makePrisma();
    prisma.client.findUnique = jest.fn(async () => ({ features: { scratchCards: true, scratchHideTier: true } }));
    prisma.salesUser.findFirst = jest.fn(async () => ({ id: 'su-isr' }));
    const svc = new ScratchAllocationService(prisma);
    await expect(svc.team(u('SALES_ISR'), 'camp1')).rejects.toThrow('Card tiers are not shown on your login');
    await expect(svc.campaigns(u('SALES_ISR'))).rejects.toThrow('Card tiers are not shown on your login');
    await expect(svc.allocate(u('SALES_ISR'), 'camp1', ALLOC)).rejects.toThrow('Card tiers are not shown on your login');
    // the removed-holders ENDPOINT is per club ⇒ refused too (audit 2026-12-08); the dashboard's internal read is not
    // (the dashboard merges clubs per holder for them instead)
    await expect(svc.removedHolders(u('SALES_ISR'), 'camp1')).rejects.toThrow('Card tiers are not shown on your login');
    await expect(svc.removedHoldersInternal(u('SALES_ISR'), 'camp1')).resolves.toBeDefined();
    // tenant OFF ⇒ not refused for this reason
    const off = makePrisma();
    off.salesUser.findFirst = jest.fn(async () => ({ id: 'su-isr' }));
    off.scratchCampaign.findMany = jest.fn(async () => []);
    await expect(new ScratchAllocationService(off).campaigns(u('SALES_ISR'))).resolves.toBeDefined();
  });

  it('refuses a SALES login with no live sales profile, and every other role, loudly', async () => {
    const svc = new ScratchAllocationService(makePrisma());
    await expect(svc.actor(u('SALES_SO'))).rejects.toThrow(/profile was not found/);
    await expect(svc.actor(u('GIFSY_STAFF'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.actor(u('RETAILER'))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses an INACTIVE sales profile (isActive=false) like redeem does — no move, no read', async () => {
    const prisma = makePrisma();
    prisma.salesUser.findFirst = jest.fn(async () => ({ id: 'su-asm', isActive: false }));
    const svc = new ScratchAllocationService(prisma);
    await expect(svc.actor(u('SALES_ASM'))).rejects.toThrow(/inactive/);
    await expect(svc.allocate(u('SALES_ASM'), 'camp1', ALLOC)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.team(u('SALES_ASM'), 'camp1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('MIS cannot allocate or retrieve (read-only)', async () => {
    const svc = new ScratchAllocationService(makePrisma());
    await expect(svc.allocate(u('MIS_USER'), 'camp1', ALLOC)).rejects.toThrow(/Read-only/);
    await expect(svc.retrieve(u('MIS_USER'), 'camp1', { ...ALLOC, fromSalesUserId: 'x' })).rejects.toThrow(/Read-only/);
  });

  it('another tenant’s campaign is a 404', async () => {
    const svc = new ScratchAllocationService(makePrisma());
    await expect(svc.allocate(u('CLIENT_ADMIN'), 'other-camp', ALLOC)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('ScratchAllocationService — OQ-14 (closed campaign)', () => {
  const OFF = { ...LIVE, redemptionOn: false };
  const ENDED = { ...LIVE, endsAt: new Date(NOW - 1000) };
  const SOON = { ...LIVE, startsAt: new Date(NOW + 60_000) };
  const move = (svc: ScratchAllocationService, op: string, user: JwtPayload) =>
    op === 'allocate' ? svc.allocate(user, 'camp1', ALLOC) : svc.retrieve(user, 'camp1', { ...ALLOC, fromSalesUserId: 'su-so' } as never);

  it.each([
    ['allocate', 'SALES_ASM', 'switched off', OFF, /switched off/],
    ['retrieve', 'SALES_ASM', 'switched off', OFF, /switched off/],
    ['allocate', 'SALES_ASM', 'not started', SOON, /not started/],
    ['allocate', 'SALES_ASM', 'ended', ENDED, /ended/],
    ['allocate', 'CLIENT_ADMIN', 'ended', ENDED, /ended/],
    ['retrieve', 'CLIENT_ADMIN', 'ended', ENDED, /ended/],
    ['allocate', 'CLIENT_ADMIN', 'ended AND switched off', { ...ENDED, redemptionOn: false }, /ended/],
    ['retrieve', 'GIFSY_ADMIN', 'ended AND switched off', { ...ENDED, redemptionOn: false }, /ended/],
  ])('%s by %s, %s ⇒ 409 naming the reason; no card is touched', async (op, role, _n, campaign, re) => {
    const prisma = makePrisma(campaign);
    const svc = new ScratchAllocationService(prisma);
    const err = await move(svc, op, u(role, role === 'GIFSY_ADMIN' ? { assumed: true } : {})).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toMatch(/Allocation and retrieval are closed/);
    expect(err.message).toMatch(re);
    expectNoCardWrite(prisma);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1); // only the campaign FOR SHARE read
  });

  it.each([
    ['allocate', 'CLIENT_ADMIN', OFF],
    ['retrieve', 'CLIENT_ADMIN', OFF],
    ['allocate', 'GIFSY_ADMIN', SOON],
    ['retrieve', 'GIFSY_ADMIN', SOON],
  ])('owner 2026-12-24: %s by %s gets past the closed check before launch', async (op, role, campaign) => {
    const prisma = makePrisma(campaign);
    const err = await move(new ScratchAllocationService(prisma), op, u(role, role === 'GIFSY_ADMIN' ? { assumed: true } : {})).catch((e) => e);
    expect(prisma.scratchClub.findFirst).toHaveBeenCalled(); // the step right after the campaign check
    expect(String(err?.message)).not.toMatch(/are closed/);
  });

  it('module switched off for the brand ⇒ closed for head office too', async () => {
    const prisma = makePrisma(OFF);
    prisma.client.findUnique = jest.fn(async () => ({ features: {} }));
    await expect(move(new ScratchAllocationService(prisma), 'allocate', u('CLIENT_ADMIN'))).rejects.toThrow(/switched off for this brand/);
  });

  it('team view: canMove + message per viewer', async () => {
    const see = async (role: string, campaign: typeof LIVE) => {
      const v = await new ScratchAllocationService(makePrisma(campaign)).team(u(role), 'camp1');
      return { canMove: v.actor.canMove, closed: v.campaign.closedMessage, note: v.campaign.openNote, live: v.campaign.live };
    };
    expect(await see('CLIENT_ADMIN', OFF)).toEqual({ canMove: true, closed: null, note: expect.stringMatching(/switched off\. Head office and Gifsy can still allocate/), live: false });
    expect(await see('CLIENT_ADMIN', { ...ENDED, redemptionOn: false })).toEqual({ canMove: false, closed: expect.stringMatching(/ended/), note: null, live: false });
    expect(await see('MIS_USER', OFF)).toEqual({ canMove: false, closed: null, note: expect.stringMatching(/Head office and Gifsy can still/), live: false });
    expect(await see('MIS_USER', ENDED)).toMatchObject({ canMove: false, closed: expect.stringMatching(/ended/), note: null });
    expect(await see('CLIENT_ADMIN', LIVE)).toEqual({ canMove: true, closed: null, note: null, live: true });
  });
});

describe('ScratchAllocationService — idempotency', () => {
  it('same key + same request ⇒ the first result, flagged replayed, no transaction', async () => {
    const prisma = makePrisma();
    prisma.scratchAllocation.findUnique.mockResolvedValue({ id: 'a1', clientId: T, kind: 'ALLOCATE', clubId: 'club1', fromSalesUserId: null, toSalesUserId: 'su-so', count: 2 });
    prisma.scratchAllocation.findFirst.mockResolvedValue({
      id: 'a1', kind: 'ALLOCATE', clubId: 'club1', count: 2, fromSalesUserId: null, toSalesUserId: 'su-so', club: { name: 'Gold' },
      hops: [{ seq: 1, fromSalesUserId: null, toSalesUserId: 'su-so', count: 2 }],
    });
    const svc = new ScratchAllocationService(prisma);
    const r = await svc.allocate(u('CLIENT_ADMIN'), 'camp1', ALLOC);
    expect(r).toMatchObject({ allocationId: 'a1', replayed: true, count: 2 });
    expect(r.message).toMatch(/Already done/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.scratchAllocation.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { campaignId_actorUserId_idempotencyKey: { campaignId: 'camp1', actorUserId: 'u-CLIENT_ADMIN', idempotencyKey: ALLOC.idempotencyKey } } }),
    );
  });

  it('same key reused for a DIFFERENT movement ⇒ loud 409, never a silent replay', async () => {
    const prisma = makePrisma();
    prisma.scratchAllocation.findUnique.mockResolvedValue({ id: 'a1', clientId: T, kind: 'ALLOCATE', clubId: 'club1', fromSalesUserId: null, toSalesUserId: 'su-so', count: 5 });
    const svc = new ScratchAllocationService(prisma);
    await expect(svc.allocate(u('CLIENT_ADMIN'), 'camp1', ALLOC)).rejects.toThrow(/already used for a different/);
  });
});

describe('ScratchAllocationService — team(): removed people placed in the tree (2026-12-07)', () => {
  const GONE = new Date('2026-01-01');
  const row = (id: string, reportingToId: string | null, level: number, deleted = false) => ({
    id,
    employeeCode: `E-${id}`,
    reportingToId,
    isActive: true,
    deletedAt: deleted ? GONE : null,
    user: { name: `N-${id}` },
    hierarchyLevel: { name: `L${level}`, code: `L${level}`, level },
  });
  /*
   * ho ─┬─ asm (SALES viewer) ─┬─ soGone (REMOVED, holds 0) ─┬─ isr1 (redeemed 4)
   *     │                      │                              └─ isr2
   *     │                      └─ so2 ── isrGone (REMOVED, holds 3, redeemed 2) ── isrUnder (live, redeemed 1)
   *     └─ asm2 ── soGone2 (REMOVED, holds 5) ── isr9
   * topGone (REMOVED, no manager) ── isrX
   * loneGone (REMOVED, holds nothing, nobody under them) — never listed
   */
  const PEOPLE = [
    row('ho', null, 1),
    row('su-asm', 'ho', 2),
    row('soGone', 'su-asm', 3, true),
    row('isr1', 'soGone', 4),
    row('isr2', 'soGone', 4),
    row('so2', 'su-asm', 3),
    row('isrGone', 'so2', 4, true),
    row('isrUnder', 'isrGone', 5),
    row('asm2', 'ho', 2),
    row('soGone2', 'asm2', 3, true),
    row('isr9', 'soGone2', 4),
    row('topGone', null, 2, true),
    row('isrX', 'topGone', 4),
    row('loneGone', 'so2', 4, true),
  ];
  const HELD = [
    { holderSalesUserId: 'isrGone', clubId: 'g', _count: { _all: 3 } },
    { holderSalesUserId: 'soGone2', clubId: 'g', _count: { _all: 5 } },
    { holderSalesUserId: 'isr1', clubId: 'g', _count: { _all: 1 } },
  ];
  const REDEEMED = [
    { redeemedBySalesUserId: 'isr1', clubId: 'g', _sum: { cardCount: 4 } },
    { redeemedBySalesUserId: 'isrGone', clubId: 'g', _sum: { cardCount: 2 } },
    { redeemedBySalesUserId: 'isrUnder', clubId: 'g', _sum: { cardCount: 1 } },
    { redeemedBySalesUserId: 'isr9', clubId: 'g', _sum: { cardCount: 7 } },
  ];

  function teamPrisma(people: any[] = PEOPLE, held: any[] = HELD, redeemed: any[] = REDEEMED) {
    const p = makePrisma();
    p.salesUser.findMany = jest.fn(async () => people);
    p.scratchClub.findMany = jest.fn(async () => [{ id: 'g', name: 'Gold', sortOrder: 1 }]);
    p.scratchCard.groupBy = jest.fn(async ({ where }: any) => (where.status === 'HELD' ? held : [{ clubId: 'g', _count: { _all: 10 } }]));
    p.scratchRedemption.groupBy = jest.fn(async () => redeemed);
    p.$queryRaw = jest.fn(async () => []); // no hops — Received/Allocated are not under test here
    return p;
  }
  const ids = (xs: { id: string }[]) => xs.map((x) => x.id).sort();

  it('SALES: removed manager on the chain + removed holder listed in removedPeople, with full teamRedeemed', async () => {
    const svc = new ScratchAllocationService(teamPrisma());
    const v = await svc.team(u('SALES_ASM'), 'camp1');
    expect(ids(v.members)).toEqual(['isr1', 'isr2', 'isrUnder', 'so2'].sort());
    expect(ids(v.removedPeople)).toEqual(['isrGone', 'soGone']);
    expect(ids(v.removedHolders)).toEqual(['isrGone']);
    expect(v.removedHeldTotal).toBe(3);
    const soGone = v.removedPeople.find((p) => p.id === 'soGone')!;
    expect(soGone).toMatchObject({ removed: true, reportingToId: 'su-asm', employeeCode: 'E-soGone', levelName: 'L3', level: 3 });
    expect(soGone.balances.g).toMatchObject({ held: 0, selfRedeemed: 0, teamRedeemed: 4 });
    const isrGone = v.removedPeople.find((p) => p.id === 'isrGone')!;
    expect(isrGone.balances.g).toMatchObject({ held: 3, selfRedeemed: 2, teamRedeemed: 1 });
    // The removed holder in the old field now carries the team figure too.
    expect(v.removedHolders[0].balances.g.teamRedeemed).toBe(1);
    // The viewer's own team figure counts everything below, removed people included: 4 + 2 + 1.
    expect(v.actor.me!.balances.g.teamRedeemed).toBe(7);
    // Live people under the removed manager point at them — the client can place them.
    expect(v.members.find((m) => m.id === 'isr1')!.reportingToId).toBe('soGone');
  });

  it('SALES scope never leaks: nobody outside the viewer’s downline (removed or live), not the viewer, not their bosses', async () => {
    const svc = new ScratchAllocationService(teamPrisma());
    const v = await svc.team(u('SALES_ASM'), 'camp1');
    const downline = new Set(['soGone', 'isr1', 'isr2', 'so2', 'isrGone', 'isrUnder', 'loneGone']);
    const listed = [...v.members, ...v.removedPeople, ...v.removedHolders];
    for (const p of listed) expect(downline.has(p.id)).toBe(true);
    for (const outside of ['ho', 'su-asm', 'asm2', 'soGone2', 'isr9', 'topGone', 'isrX']) {
      expect(listed.some((p) => p.id === outside)).toBe(false);
    }
    // Every reportingToId shown points inside the downline or at the viewer.
    for (const p of listed) expect(p.reportingToId === 'su-asm' || downline.has(p.reportingToId!)).toBe(true);
    expect(v.pool).toBeNull();
  });

  it('a removed person with no cards and nobody listed under them is not listed', async () => {
    const svc = new ScratchAllocationService(teamPrisma());
    const sales = await svc.team(u('SALES_ASM'), 'camp1');
    const pool = await svc.team(u('CLIENT_ADMIN'), 'camp1');
    expect(sales.removedPeople.some((p) => p.id === 'loneGone')).toBe(false);
    expect(pool.removedPeople.some((p) => p.id === 'loneGone')).toBe(false);
  });

  it('pool viewers (HO / Gifsy) and MIS see every needed removed person in the brand, with team figures', async () => {
    for (const role of ['CLIENT_ADMIN', 'MIS_USER']) {
      const svc = new ScratchAllocationService(teamPrisma());
      const v = await svc.team(u(role), 'camp1');
      expect(ids(v.removedPeople)).toEqual(['isrGone', 'soGone', 'soGone2', 'topGone'].sort());
      expect(ids(v.removedHolders)).toEqual(['isrGone', 'soGone2']);
      expect(v.removedHeldTotal).toBe(8);
      expect(v.members.every((m) => !m.removed)).toBe(true);
      expect(v.removedPeople.find((p) => p.id === 'soGone2')!.balances.g).toMatchObject({ held: 5, teamRedeemed: 7 });
      expect(v.removedPeople.find((p) => p.id === 'topGone')!.balances.g).toMatchObject({ held: 0, teamRedeemed: 0 });
      // Live member team figures still walk through removed managers (ho sees all 14 redeemed).
      expect(v.members.find((m) => m.id === 'ho')!.balances.g.teamRedeemed).toBe(14);
    }
  });

  it('removed managers chained above another removed person are both listed (chain walks through removed)', async () => {
    const people = [row('su-asm', null, 1), row('g1', 'su-asm', 2, true), row('g2', 'g1', 3, true), row('leaf', 'g2', 4)];
    const svc = new ScratchAllocationService(teamPrisma(people, [], [{ redeemedBySalesUserId: 'leaf', clubId: 'g', _sum: { cardCount: 5 } }]));
    const v = await svc.team(u('SALES_ASM'), 'camp1');
    expect(ids(v.members)).toEqual(['leaf']);
    expect(ids(v.removedPeople)).toEqual(['g1', 'g2']);
    expect(v.removedPeople.find((p) => p.id === 'g1')!.balances.g.teamRedeemed).toBe(5);
    expect(v.removedHolders).toEqual([]);
  });

  it('a removed REDEEMER (holds nothing, nobody under them) is listed so parent Redeemed = Σ visible children', async () => {
    const people = [
      ...PEOPLE,
      row('redGone', 'so2', 4, true), // removed, redeemed 6, holds 0, nobody under
      row('redGone2', 'asm2', 3, true), // removed redeemer OUTSIDE the SALES viewer's downline
    ];
    const redeemed = [
      ...REDEEMED,
      { redeemedBySalesUserId: 'redGone', clubId: 'g', _sum: { cardCount: 6 } },
      { redeemedBySalesUserId: 'redGone2', clubId: 'g', _sum: { cardCount: 9 } },
    ];
    const v = await new ScratchAllocationService(teamPrisma(people, HELD, redeemed)).team(u('SALES_ASM'), 'camp1');
    expect(ids(v.removedPeople)).toEqual(['isrGone', 'redGone', 'soGone']);
    expect(v.removedHolders.map((p) => p.id)).toEqual(['isrGone']); // the old field keeps its meaning
    expect(v.removedPeople.some((p) => p.id === 'redGone2' || p.id === 'loneGone')).toBe(false); // scope + no-activity rule
    // Every visible parent's Redeemed (self + team) = Σ (self + team) of its visible children.
    const listed = [...v.members, ...v.removedPeople, v.actor.me!];
    const red = (p: { balances: Record<string, { selfRedeemed: number; teamRedeemed: number }> }) => p.balances.g.selfRedeemed + p.balances.g.teamRedeemed;
    for (const parent of listed) {
      const kids = listed.filter((c) => c.reportingToId === parent.id);
      if (kids.length === 0) continue;
      expect(parent.balances.g.teamRedeemed).toBe(kids.reduce((n, c) => n + red(c), 0));
    }
    const so2 = v.members.find((m) => m.id === 'so2')!;
    expect(so2.balances.g.teamRedeemed).toBe(2 + 1 + 6); // isrGone + isrUnder + redGone
    expect(v.actor.me!.balances.g.teamRedeemed).toBe(4 + 2 + 1 + 6);

    const pool = await new ScratchAllocationService(teamPrisma(people, HELD, redeemed)).team(u('CLIENT_ADMIN'), 'camp1');
    expect(ids(pool.removedPeople)).toEqual(['isrGone', 'redGone', 'redGone2', 'soGone', 'soGone2', 'topGone'].sort());
  });

  it('fixed query count, independent of team size (2,000 people — no per-person query)', async () => {
    const big: any[] = [row('ho', null, 1), row('su-asm', 'ho', 2)];
    for (let i = 0; i < 40; i++) {
      big.push(row(`so${i}`, 'su-asm', 3, i % 4 === 0));
      for (let j = 0; j < 49; j++) big.push(row(`isr${i}-${j}`, `so${i}`, 4, j === 0));
    }
    const held = big.filter((p) => p.deletedAt && p.id.startsWith('isr')).map((p) => ({ holderSalesUserId: p.id, clubId: 'g', _count: { _all: 1 } }));
    const redeemed = big.filter((p) => p.id.startsWith('isr')).map((p) => ({ redeemedBySalesUserId: p.id, clubId: 'g', _sum: { cardCount: 1 } }));
    for (const role of ['SALES_ASM', 'CLIENT_ADMIN']) {
      const prisma = teamPrisma(big, held, redeemed);
      const svc = new ScratchAllocationService(prisma);
      const t0 = Date.now();
      const v = await svc.team(u(role), 'camp1');
      const ms = Date.now() - t0;
      expect(big.length).toBeGreaterThanOrEqual(1_960);
      expect(prisma.salesUser.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1); // the hop aggregate
      expect(prisma.scratchRedemption.groupBy).toHaveBeenCalledTimes(1);
      expect(prisma.scratchCard.groupBy).toHaveBeenCalledTimes(role === 'SALES_ASM' ? 1 : 2); // held (+ pool stock)
      // 10 removed SOs (all have live reports) + 40 removed holder ISRs.
      expect(v.removedPeople).toHaveLength(50);
      expect(v.removedHolders).toHaveLength(40);
      expect(v.removedPeople.find((p) => p.id === 'so0')!.balances.g.teamRedeemed).toBe(49);
      expect(ms).toBeLessThan(5_000);
    }
  });
});

describe('ScratchAllocationController wiring', () => {
  it('both controllers are behind ScratchFeatureGuard', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ScratchAllocationController)).toContain(ScratchFeatureGuard);
    expect(Reflect.getMetadata(GUARDS_METADATA, ScratchAllocationCampaignsController)).toContain(ScratchFeatureGuard);
    const r = Reflect.getMetadata(ROLES_KEY, ScratchAllocationCampaignsController.prototype.campaigns) as string[];
    expect(r).toContain('MIS_USER');
    expect(r).not.toContain('GIFSY_STAFF');
  });

  it('campaign picker lists only the caller tenant’s campaigns with a live state', async () => {
    const prisma = makePrisma();
    prisma.scratchCampaign.findMany = jest.fn(async () => [LIVE, { ...LIVE, id: 'c2', redemptionOn: false }]);
    const svc = new ScratchAllocationService(prisma);
    const list = await svc.campaigns(u('CLIENT_ADMIN'));
    expect(prisma.scratchCampaign.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { clientId: T } }));
    expect(list.map((c) => c.liveState)).toEqual(['LIVE', 'SWITCHED_OFF']);
  });

  it('writes: SALES + CLIENT_ADMIN + GIFSY_ADMIN (no MIS, no GIFSY_STAFF); reads add MIS', () => {
    const roles = (m: keyof ScratchAllocationController) => Reflect.getMetadata(ROLES_KEY, ScratchAllocationController.prototype[m]) as string[];
    for (const m of ['allocate', 'retrieve', 'previewRetrieval'] as const) {
      expect(roles(m)).toEqual(expect.arrayContaining(['SALES_ISR', 'SALES_HO', 'CLIENT_ADMIN', 'GIFSY_ADMIN']));
      expect(roles(m)).not.toContain('MIS_USER');
      expect(roles(m)).not.toContain('GIFSY_STAFF');
    }
    for (const m of ['team', 'removedHolders'] as const) {
      expect(roles(m)).toContain('MIS_USER');
      expect(roles(m)).not.toContain('GIFSY_STAFF');
    }
  });
});

describe('ScratchAllocationService — bulk-allocation row keys are campaign-wide (re-audit B1)', () => {
  const KEY = `bulk-${'a'.repeat(64)}-g0-r2`;
  const prior = { id: 'a1', clientId: T, kind: 'ALLOCATE', clubId: 'club1', fromSalesUserId: null, toSalesUserId: 'su-so', count: 2 };
  const priorResult = {
    id: 'a1', kind: 'ALLOCATE', clubId: 'club1', count: 2, fromSalesUserId: null, toSalesUserId: 'su-so', club: { name: 'Gold' },
    hops: [{ seq: 1, kind: 'ALLOCATE', fromSalesUserId: null, toSalesUserId: 'su-so', count: 2 }],
  };

  it('another actor’s movement under the same bulk key is REPLAYED (looked up by campaign + key, not per user) — nothing moves', async () => {
    const prisma = makePrisma();
    prisma.scratchAllocation.findFirst.mockImplementation(async ({ where }: any) => (where.idempotencyKey === KEY || where.id === 'a1' ? { ...prior, ...priorResult } : null));
    const svc = new ScratchAllocationService(prisma);
    const r = await svc.allocate(u('GIFSY_ADMIN', { assumed: true, sub: 'someone-else' }), 'camp1', { ...ALLOC, idempotencyKey: KEY });
    expect(r).toMatchObject({ allocationId: 'a1', replayed: true });
    expect(prisma.scratchAllocation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { campaignId: 'camp1', idempotencyKey: KEY } }));
    expect(prisma.scratchAllocation.findUnique).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a new bulk key takes the per-key advisory lock FIRST inside the transaction, then re-checks campaign-wide', async () => {
    const prisma = makePrisma();
    const order: string[] = [];
    prisma.$executeRaw = jest.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
      order.push(strings.join('?').includes('pg_advisory_xact_lock') ? `lock:${vals[0]}` : 'exec');
      return 0;
    });
    prisma.$queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
      order.push(strings.join('?').includes('scratch_campaigns') ? 'campaign' : 'query');
      return strings.join('?').includes('scratch_campaigns') ? [{ redemptionOn: false, startsAt: LIVE.startsAt, endsAt: new Date(NOW - 1000) }] : [];
    });
    const svc = new ScratchAllocationService(prisma);
    await expect(svc.allocate(u('CLIENT_ADMIN'), 'camp1', { ...ALLOC, idempotencyKey: KEY })).rejects.toThrow(/closed/);
    expect(order.slice(0, 2)).toEqual([`lock:camp1:${KEY}`, 'campaign']);
  });

  it('storm fix: a screen key takes a per-(campaign, actor, key) advisory lock FIRST, then replays a twin’s committed move BEFORE any card claim (allocate + retrieve)', async () => {
    for (const op of ['allocate', 'retrieve'] as const) {
      const prisma = makePrisma();
      const order: string[] = [];
      prisma.$executeRaw = jest.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
        order.push(strings.join('?').includes('pg_advisory_xact_lock') ? `lock:${vals[0]}` : 'exec');
        return 0;
      });
      prisma.$queryRaw = jest.fn(async () => {
        order.push('query');
        return [];
      });
      // Outside the tx the key is unused; inside (after the lock) the twin's committed movement is visible.
      let reads = 0;
      prisma.scratchAllocation.findUnique = jest.fn(async () => {
        reads += 1;
        order.push('replay-check');
        return reads === 1
          ? null
          : { id: 'a1', clientId: T, kind: op === 'allocate' ? 'ALLOCATE' : 'RETRIEVE', clubId: 'club1', fromSalesUserId: op === 'allocate' ? null : 'su-so', toSalesUserId: op === 'allocate' ? 'su-so' : null, count: 2 };
      });
      prisma.scratchAllocation.findFirst = jest.fn(async () => ({
        id: 'a1', kind: op === 'allocate' ? 'ALLOCATE' : 'RETRIEVE', clubId: 'club1', count: 2,
        fromSalesUserId: op === 'allocate' ? null : 'su-so', toSalesUserId: op === 'allocate' ? 'su-so' : null, club: { name: 'Gold' }, hops: [],
      }));
      const svc = new ScratchAllocationService(prisma);
      const r =
        op === 'allocate'
          ? await svc.allocate(u('CLIENT_ADMIN'), 'camp1', ALLOC)
          : await svc.retrieve(u('CLIENT_ADMIN'), 'camp1', { idempotencyKey: ALLOC.idempotencyKey, clubId: 'club1', fromSalesUserId: 'su-so', count: 2 });
      expect(r).toMatchObject({ allocationId: 'a1', replayed: true });
      expect(order).toEqual(['replay-check', `lock:camp1:u-CLIENT_ADMIN:${ALLOC.idempotencyKey}`, 'replay-check']);
      expect(prisma.scratchAllocation.create).not.toHaveBeenCalled();
    }
  });

  it('screens can never send a bulk- request id (reserved)', async () => {
    const { validate } = await import('class-validator');
    const { plainToInstance } = await import('class-transformer');
    const { ScratchAllocateDto, ScratchRetrieveDto } = await import('./dto/scratch-allocation.dto');
    const bad = await validate(plainToInstance(ScratchAllocateDto, { ...ALLOC, idempotencyKey: KEY }));
    expect(bad.map((e) => Object.values(e.constraints ?? {}).join(' ')).join(' ')).toMatch(/reserved/);
    expect(await validate(plainToInstance(ScratchAllocateDto, ALLOC))).toEqual([]);
    const badR = await validate(plainToInstance(ScratchRetrieveDto, { idempotencyKey: KEY, clubId: 'c', fromSalesUserId: 'x', count: 1 }));
    expect(badR.length).toBeGreaterThan(0);
  });
});

describe('ScratchAllocationService — ZTMSE (zonal admin, 2026-12-10)', () => {
  const ZT = u('ZONAL_ADMIN', { sub: 'u-zt' });
  const row = (id: string, reportingToId: string | null, code: string, extra: Partial<{ deletedAt: Date | null; isActive: boolean }> = {}) => ({
    id,
    employeeCode: `E-${id}`,
    reportingToId,
    isActive: extra.isActive ?? true,
    deletedAt: extra.deletedAt ?? null,
    user: { name: `N-${id}` },
    hierarchyLevel: { name: code === 'ZONAL' ? 'ZTMSE' : code, code, level: code === 'ZONAL' ? 50 : 1 },
  });
  /* nsm ─┬─ znm ── rsm ─┬─ xsr ;  └─ gone (REMOVED, holds 2)
   *      ├─ znm2 ── y
   *      ├─ zt (ZONAL, zone znm) ;  zt2 (ZONAL, zone znm) */
  const PEOPLE = [
    row('nsm', null, 'NSM'),
    row('znm', 'nsm', 'ZNM'),
    row('rsm', 'znm', 'RSM'),
    row('xsr', 'rsm', 'XSR'),
    row('gone', 'rsm', 'XSR', { deletedAt: new Date('2026-01-01') }),
    row('znm2', 'nsm', 'ZNM'),
    row('y', 'znm2', 'XSR'),
    row('zt', 'nsm', 'ZONAL'),
    row('zt2', 'nsm', 'ZONAL'),
  ];
  const HELD = [
    { holderSalesUserId: 'gone', clubId: 'g', _count: { _all: 2 } },
    { holderSalesUserId: 'zt', clubId: 'g', _count: { _all: 7 } },
    { holderSalesUserId: 'y', clubId: 'g', _count: { _all: 4 } },
  ];
  function zPrisma(people: any[] = PEOPLE) {
    const p = makePrisma();
    p.salesUser.findFirst = jest.fn(async ({ where }: any) => {
      const r = people.find((x) => x.id === where.id && where.clientId === T && (where.deletedAt === undefined || x.deletedAt == null));
      return r ? { id: r.id, isActive: r.isActive } : null;
    });
    p.salesUser.findMany = jest.fn(async ({ where }: any) => (where.clientId === T ? people : []));
    p.scratchClub.findMany = jest.fn(async () => [{ id: 'g', name: 'Gold', sortOrder: 1 }]);
    p.scratchCard.groupBy = jest.fn(async ({ where }: any) => (where.status === 'HELD' ? HELD.filter((h) => !where.holderSalesUserId || where.holderSalesUserId.in.includes(h.holderSalesUserId)) : []));
    p.$queryRaw = jest.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
      const text = strings.join('?');
      if (text.includes('scratch_campaigns')) return [{ redemptionOn: true, startsAt: LIVE.startsAt, endsAt: LIVE.endsAt }];
      if (text.includes('FROM sales_users')) return people.filter((x) => x.id === vals[0]).map((x) => ({ id: x.id, isActive: x.isActive, deletedAt: x.deletedAt }));
      return [];
    });
    return p;
  }
  const zone = (over: Partial<{ znmSalesUserId: string | null; zoneStatus: any }> = {}) =>
    zonalByUser.mockResolvedValue({ salesUserId: 'zt', znmSalesUserId: 'znm', zoneStatus: 'OK', label: 'ZTMSE', ...over });
  beforeEach(() => zonalByUser.mockReset().mockResolvedValue(null));

  it('actor(): a ZONAL_ADMIN login resolves to ZONAL with its zone; tenant-scoped lookup; no zonal position / inactive ⇒ 403', async () => {
    zone();
    const prisma = zPrisma();
    await expect(new ScratchAllocationService(prisma).actor(ZT)).resolves.toEqual({
      kind: 'ZONAL', salesUserId: 'zt', clientId: T, znmId: 'znm', zoneStatus: 'OK', label: 'ZTMSE',
    });
    expect(zonalByUser).toHaveBeenCalledWith(prisma, T, 'u-zt');
    zonalByUser.mockResolvedValue(null);
    await expect(new ScratchAllocationService(zPrisma()).actor(ZT)).rejects.toThrow(/zonal profile was not found/);
    zone();
    await expect(new ScratchAllocationService(zPrisma(PEOPLE.map((p) => (p.id === 'zt' ? { ...p, isActive: false } : p)))).actor(ZT)).rejects.toThrow(/inactive/);
  });

  it('refusals map to the contract’s HTTP codes: outside zone 403, no zone 422, zone broken 409 — before any card is claimed', async () => {
    const cases: [() => void, any[], number, RegExp][] = [
      [() => zone(), PEOPLE, 403, /not in your zone/],
      [() => zone({ znmSalesUserId: null, zoneStatus: 'NO_ZONE' }), PEOPLE, 422, /Your zone is not set/],
      [() => zone(), PEOPLE.map((p) => (p.id === 'zt' ? { ...p, reportingToId: 'rsm' } : p)), 409, /broken/],
    ];
    for (const [setup, people, status, re] of cases) {
      setup();
      const prisma = zPrisma(people);
      const err = await new ScratchAllocationService(prisma).allocate(ZT, 'camp1', { ...ALLOC, toSalesUserId: people === PEOPLE && status === 403 ? 'y' : 'xsr' }).catch((e) => e);
      expect(err.getStatus?.()).toBe(status);
      expect(err.message).toMatch(re);
      expectNoCardWrite(prisma);
    }
  });

  it('give: claims from the ZTMSE’s OWN stock and appends ZNM → … → target to the stored path', async () => {
    zone();
    const prisma = zPrisma();
    const sql: { text: string; vals: any[] }[] = [];
    prisma.$queryRaw = jest.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
      const text = strings.join('?');
      sql.push({ text, vals });
      if (text.includes('scratch_campaigns')) return [{ redemptionOn: true, startsAt: LIVE.startsAt, endsAt: LIVE.endsAt }];
      if (text.includes('FROM sales_users')) return [{ id: 'zt', isActive: true, deletedAt: null }];
      return [{ id: 'card1' }, { id: 'card2' }];
    });
    prisma.$executeRaw = jest.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
      sql.push({ text: strings.join('?'), vals });
      return 2;
    });
    prisma.scratchAllocation.create = jest.fn(async () => ({ id: 'a1' }));
    prisma.scratchAllocation.findFirst = jest.fn(async () => ({
      id: 'a1', kind: 'ALLOCATE', clubId: 'club1', count: 2, fromSalesUserId: 'zt', toSalesUserId: 'xsr', club: { name: 'Gold' }, hops: [],
    }));
    await new ScratchAllocationService(prisma).allocate(ZT, 'camp1', { ...ALLOC, toSalesUserId: 'xsr' });
    const claim = sql.find((q) => q.text.includes('FROM scratch_cards'))!;
    expect(claim.text).toContain(`status = 'HELD' AND "holderSalesUserId" =`);
    expect(claim.vals).toContain('zt');
    const upd = sql.find((q) => q.text.includes('UPDATE scratch_cards'))!;
    expect(upd.text).toContain('"allocPath" || ');
    expect(upd.vals).toEqual(expect.arrayContaining([['znm', 'rsm', 'xsr']]));
    expect(prisma.scratchAllocationHop.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ fromSalesUserId: 'zt', toSalesUserId: 'znm', count: 2, kind: 'ALLOCATE' }),
        expect.objectContaining({ fromSalesUserId: 'znm', toSalesUserId: 'rsm', count: 2 }),
        expect.objectContaining({ fromSalesUserId: 'rsm', toSalesUserId: 'xsr', count: 2 }),
      ],
    });
    expect(prisma.scratchAllocation.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ fromSalesUserId: 'zt', toSalesUserId: 'xsr' }) }));
  });

  it('zone re-read INSIDE the transaction after locking the ZTMSE row (review MINOR 2/4): changed ⇒ 409, now invalid ⇒ 422, nothing moves', async () => {
    const base = { salesUserId: 'zt', znmSalesUserId: 'znm', zoneStatus: 'OK' as const, label: 'ZTMSE' };
    // 1) the zone moved to znm2 between actor() and the transaction
    zonalByUser.mockResolvedValueOnce(base).mockResolvedValueOnce({ ...base, znmSalesUserId: 'znm2' });
    let prisma = zPrisma();
    let err = await new ScratchAllocationService(prisma).allocate(ZT, 'camp1', { ...ALLOC, toSalesUserId: 'xsr' }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe('Your zone was just changed — reload and try again. Nothing was moved.');
    expectNoCardWrite(prisma);
    const lock = (prisma.$queryRaw as jest.Mock).mock.calls.map((c: any[]) => (c[0] as string[]).join('?')).find((t: string) => t.includes('FROM sales_users'));
    expect(lock).toMatch(/FOR SHARE/);
    // 2) the ZNM's level changed meanwhile ⇒ ZNM_INVALID ⇒ NO_ZONE wording (never "not in your zone")
    zonalByUser.mockResolvedValueOnce(base).mockResolvedValueOnce({ ...base, znmSalesUserId: null, zoneStatus: 'ZNM_INVALID' });
    prisma = zPrisma();
    err = await new ScratchAllocationService(prisma).retrieve(ZT, 'camp1', { ...ALLOC, fromSalesUserId: 'xsr' }).catch((e) => e);
    expect(err.getStatus()).toBe(422);
    expect(err.message).toMatch(/^Your zone is not set/);
    expectNoCardWrite(prisma);
    // 3) the preview re-reads too (no lock — nothing moves)
    zonalByUser.mockResolvedValueOnce(base).mockResolvedValueOnce({ ...base, znmSalesUserId: 'znm2' });
    err = await new ScratchAllocationService(zPrisma()).previewRetrieval(ZT, 'camp1', { clubId: 'club1', fromSalesUserId: 'xsr', count: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    // 4) the ZTMSE position removed meanwhile ⇒ 403
    zone();
    prisma = zPrisma(PEOPLE.map((p) => (p.id === 'zt' ? { ...p, deletedAt: new Date() } : p)));
    prisma.salesUser.findFirst = jest.fn(async () => ({ id: 'zt', isActive: true })); // actor() saw it live
    err = await new ScratchAllocationService(prisma).allocate(ZT, 'camp1', { ...ALLOC, toSalesUserId: 'xsr' }).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expectNoCardWrite(prisma);
  });

  it('take back: a holder outside the zone / another ZTMSE / self is refused before any card is claimed; removed rep in zone is allowed', async () => {
    zone();
    for (const [from, re] of [['y', /not in your zone/], ['zt2', /not in your zone/], ['zt', /yourself/], ['nsm', /not in your zone/]] as const) {
      const prisma = zPrisma();
      const err = await new ScratchAllocationService(prisma).retrieve(ZT, 'camp1', { ...ALLOC, fromSalesUserId: from }).catch((e) => e);
      expect(err.message).toMatch(re);
      expectNoCardWrite(prisma);
    }
    const prisma = zPrisma();
    // the removed rep passes the zone check and reaches the (empty) card claim → loud short-stock 409
    await expect(new ScratchAllocationService(prisma).retrieve(ZT, 'camp1', { ...ALLOC, fromSalesUserId: 'gone' })).rejects.toThrow(/holds only 0 free Gold cards/);
  });

  it('team(): scope = live zone members, removed holders of the zone, me = the ZTMSE, actor.zone + isZonal; no pool', async () => {
    zone();
    const v = await new ScratchAllocationService(zPrisma()).team(ZT, 'camp1');
    expect(v.actor).toMatchObject({ kind: 'ZONAL', zone: { znm: { id: 'znm', name: 'N-znm', removed: false }, status: 'OK', label: 'ZTMSE' } });
    expect(v.actor.me).toMatchObject({ id: 'zt', isZonal: true, levelName: 'ZTMSE' });
    expect(v.actor.me!.balances.g.held).toBe(7);
    expect(v.members.map((m) => m.id).sort()).toEqual(['rsm', 'xsr', 'znm']);
    expect(v.members.every((m) => m.isZonal === false)).toBe(true);
    expect(v.removedHolders.map((m) => m.id)).toEqual(['gone']);
    expect(v.pool).toBeNull();
    // never another zone, the NSM, another ZTMSE
    for (const id of ['y', 'znm2', 'nsm', 'zt2']) expect([...v.members, ...v.removedPeople].some((p) => p.id === id)).toBe(false);
  });

  it('team(): no zone ⇒ nobody in scope, zone.znm null, status NO_ZONE (the screen says "Zone not set")', async () => {
    zone({ znmSalesUserId: null, zoneStatus: 'NO_ZONE' });
    const v = await new ScratchAllocationService(zPrisma()).team(ZT, 'camp1');
    expect(v.members).toEqual([]);
    expect(v.removedPeople).toEqual([]);
    expect(v.actor.zone).toEqual({ znm: null, status: 'NO_ZONE', label: 'ZTMSE' });
    expect(v.actor.me!.id).toBe('zt');
  });

  it('team() for the NSM / HO lists the ZTMSE under its NSM, tagged isZonal; other actors carry zone: null', async () => {
    const prisma = zPrisma();
    prisma.salesUser.findFirst = jest.fn(async () => ({ id: 'nsm', isActive: true }));
    const nsm = await new ScratchAllocationService(prisma).team(u('SALES_HO'), 'camp1');
    const zt = nsm.members.find((m) => m.id === 'zt')!;
    expect(zt).toMatchObject({ reportingToId: 'nsm', isZonal: true, levelName: 'ZTMSE' });
    expect(nsm.actor.zone).toBeNull();
    const ho = await new ScratchAllocationService(zPrisma()).team(u('CLIENT_ADMIN'), 'camp1');
    expect(ho.members.filter((m) => m.isZonal).map((m) => m.id).sort()).toEqual(['zt', 'zt2']);
    expect(ho.actor.zone).toBeNull();
  });

  it('removed-holders tile for a ZTMSE: only removed holders inside the zone', async () => {
    zone();
    const people = [...PEOPLE, row('gone2', 'znm2', 'XSR', { deletedAt: new Date('2026-01-01') })];
    const prisma = zPrisma(people);
    const r = await new ScratchAllocationService(prisma).removedHoldersInternal(ZT, 'camp1');
    expect(prisma.scratchCard.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ holderSalesUserId: { in: ['gone'] } }) }));
    expect(r.total).toBe(2);
  });
});
