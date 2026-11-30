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

const ALLOC = { idempotencyKey: 'key-12345678', clubId: 'club1', toSalesUserId: 'su-so', count: 2 };

describe('ScratchAllocationService — access', () => {
  it('resolves SALES to their live SalesUser in THIS tenant, pool operators to POOL, MIS to READ', async () => {
    const svc = new ScratchAllocationService(makePrisma());
    await expect(svc.actor(u('SALES_ASM'))).resolves.toEqual({ kind: 'SALES', salesUserId: 'su-asm', clientId: T });
    await expect(svc.actor(u('CLIENT_ADMIN'))).resolves.toEqual({ kind: 'POOL', clientId: T });
    await expect(svc.actor(u('GIFSY_ADMIN', { assumed: true }))).resolves.toEqual({ kind: 'POOL', clientId: T });
    await expect(svc.actor(u('MIS_USER'))).resolves.toEqual({ kind: 'READ', clientId: T });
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
  it.each([
    ['switched off', { ...LIVE, redemptionOn: false }, /switched off/],
    ['ended', { ...LIVE, endsAt: new Date(NOW - 1000) }, /ended/],
    ['not started', { ...LIVE, startsAt: new Date(NOW + 60_000) }, /not started/],
  ])('%s ⇒ 409 naming the reason; no card is touched', async (_n, campaign, re) => {
    const prisma = makePrisma(campaign);
    const svc = new ScratchAllocationService(prisma);
    const err = await svc.allocate(u('CLIENT_ADMIN'), 'camp1', ALLOC).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toMatch(/Allocation and retrieval are closed/);
    expect(err.message).toMatch(re);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1); // only the campaign FOR SHARE read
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
