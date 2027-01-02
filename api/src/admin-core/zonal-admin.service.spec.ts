// ZTMSE (owner-approved ⚠️ PLATFORM-WIDE 2026-12-10) — AdminCoreService zonal-admin paths with a mocked Prisma:
// updateEmployee guards (to/from the side level, reports-to a zonal admin, a zonal admin's reporting line), the
// level on/rename/off rules, setZonalZone validation + tenant scoping + audit, createZonalEmployee, and the
// getHierarchyConfig panel (absent for Deoleo / Bajaj). Real-DB behaviour: test/zonal-admin-hierarchy.e2e-spec.ts.
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AdminCoreService } from './admin-core.service';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { SalesNotificationsService } from '../notifications/sales-notifications.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { CreateZonalEmployeeDto, ZonalLevelDto } from './dto/config.dto';

const mockTx = {
  user: { create: jest.fn(), updateMany: jest.fn() },
  salesUser: { create: jest.fn(), updateMany: jest.fn(), update: jest.fn(), findMany: jest.fn() },
  auditLog: { create: jest.fn() },
  pushSubscription: { deleteMany: jest.fn() },
  salesUserAssignment: { updateMany: jest.fn() },
};
const mockPrisma = {
  user: { findFirst: jest.fn(), update: jest.fn() },
  userSession: { updateMany: jest.fn() },
  salesUser: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
  salesUserAssignment: { count: jest.fn() },
  salesHierarchyLevel: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
  scratchCard: { count: jest.fn(), groupBy: jest.fn() },
  programSetting: { findFirst: jest.fn() },
  auditLog: { create: jest.fn() },
  $transaction: jest.fn(async (cb: (tx: typeof mockTx) => unknown) => cb(mockTx)),
};
const mockTenant = { resolveClient: jest.fn(), invalidateCache: jest.fn() };

const pladisAdmin: JwtPayload = { sub: 'ca1', role: 'CLIENT_ADMIN', clientId: 'pladis', phone: '', name: '' };
const deoleoAdmin: JwtPayload = { sub: 'ca2', role: 'CLIENT_ADMIN', clientId: 'deoleo', phone: '', name: '' };
const LEVEL = { id: 'lvl-z', name: 'ZTMSE' };

describe('AdminCoreService — zonal admin (ZTMSE)', () => {
  let service: AdminCoreService;

  beforeEach(async () => {
    jest.clearAllMocks();
    for (const m of [mockPrisma.salesUser.findFirst, mockPrisma.salesUser.findMany, mockPrisma.salesHierarchyLevel.findFirst]) m.mockReset();
    mockPrisma.userSession.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.salesUserAssignment.count.mockResolvedValue(0);
    mockPrisma.salesUser.count.mockResolvedValue(0);
    mockPrisma.salesUser.findMany.mockResolvedValue([]);
    mockPrisma.scratchCard.count.mockResolvedValue(0);
    mockPrisma.scratchCard.groupBy.mockResolvedValue([]);
    mockTx.user.updateMany.mockResolvedValue({ count: 1 });
    mockTx.salesUser.updateMany.mockResolvedValue({ count: 1 });
    mockTx.salesUser.findMany.mockResolvedValue([]);
    mockTx.user.create.mockResolvedValue({ id: 'u-new' });
    mockTx.salesUser.create.mockResolvedValue({ id: 'su-new' });
    mockTenant.resolveClient.mockResolvedValue({ features: {} });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminCoreService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: { invalidate: jest.fn() } },
        { provide: SalesNotificationsService, useValue: { outletsAssigned: jest.fn() } },
      ],
    }).compile();
    service = module.get(AdminCoreService);
  });

  // ── updateEmployee guards ──────────────────────────────────────────────────
  const position = (code: string, name = code) => ({
    id: 'su1', clientId: 'pladis', hierarchyLevelId: `lvl-${code}`, employeeCode: 'E1', reportingToId: 'nsm1',
    hierarchyLevel: { code, name },
    user: { id: 'u1', role: 'SALES_ISR', phone: '1111111111', email: null, status: 'ACTIVE' },
  });

  it('chain → zonal level by edit: 400, nothing written', async () => {
    mockPrisma.salesUser.findFirst.mockResolvedValueOnce(position('XSR'));
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValueOnce({ id: 'lvl-z', code: 'ZONAL', name: 'ZTMSE' });
    await expect(service.updateEmployee(pladisAdmin, 'su1', { hierarchyLevelId: 'lvl-z' })).rejects.toThrow(
      /cannot be made a ZTMSE here/,
    );
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('zonal → chain level by edit: 400', async () => {
    mockPrisma.salesUser.findFirst.mockResolvedValueOnce(position('ZONAL', 'ZTMSE'));
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValueOnce({ id: 'lvl-x', code: 'XSR', name: 'XSR' });
    await expect(service.updateEmployee(pladisAdmin, 'su1', { hierarchyLevelId: 'lvl-x' })).rejects.toThrow(
      /A ZTMSE cannot be moved into the reporting chain/,
    );
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("a zonal admin's reporting line cannot be edited (it follows the zone); re-sending the same value is fine", async () => {
    mockPrisma.salesUser.findFirst.mockResolvedValueOnce(position('ZONAL', 'ZTMSE'));
    await expect(service.updateEmployee(pladisAdmin, 'su1', { reportingToId: 'other' })).rejects.toThrow(
      /ZTMSE's reporting line follows their zone/,
    );
    mockPrisma.salesUser.findFirst
      .mockResolvedValueOnce(position('ZONAL', 'ZTMSE'))
      .mockResolvedValueOnce({ id: 'nsm1', hierarchyLevel: { code: 'NSM', name: 'NSM' } })
      .mockResolvedValueOnce({ id: 'su1' });
    mockPrisma.salesUser.findMany.mockResolvedValueOnce([{ id: 'su1', reportingToId: 'nsm1' }, { id: 'nsm1', reportingToId: null }]);
    await expect(service.updateEmployee(pladisAdmin, 'su1', { name: 'Tara K', reportingToId: 'nsm1' })).resolves.toBeDefined();
  });

  it('nobody may report to a zonal admin', async () => {
    mockPrisma.salesUser.findFirst
      .mockResolvedValueOnce(position('XSR'))
      .mockResolvedValueOnce({ id: 'zt1', hierarchyLevel: { code: 'ZONAL', name: 'ZTMSE' } });
    await expect(service.updateEmployee(pladisAdmin, 'su1', { reportingToId: 'zt1' })).rejects.toThrow(
      /Nobody can report to a ZTMSE/,
    );
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  // ── re-sync on every write path that can move a ZNM / NSM (review MAJOR 1) ──
  const EDGES_AFTER_MOVE = [
    { id: 'n1', reportingToId: null, isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'NSM' } },
    { id: 'n2', reportingToId: null, isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'NSM' } },
    { id: 'z1', reportingToId: 'n2', isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'ZNM' } },
    { id: 'zt1', reportingToId: 'n1', isActive: true, deletedAt: null, zoneZnmId: 'z1', hierarchyLevel: { code: 'ZONAL' } },
  ];
  const ZNM_POSITION = {
    id: 'z1', clientId: 'pladis', hierarchyLevelId: 'lvl-znm', employeeCode: 'Z1', reportingToId: 'n1',
    hierarchyLevel: { code: 'ZNM', name: 'ZNM' },
    user: { id: 'u-z1', role: 'SALES_STATE_HEAD', phone: '1111111111', email: null, status: 'ACTIVE' },
  };

  // The tenant tree BEFORE the move (the preview reads it): zt1's zone z1 sits under n1.
  const TREE_BEFORE = [
    { id: 'n1', employeeCode: 'N1', reportingToId: null, isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'NSM', name: 'NSM' }, user: { name: 'Nisha' } },
    { id: 'n2', employeeCode: 'N2', reportingToId: null, isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'NSM', name: 'NSM' }, user: { name: 'Naveen' } },
    { id: 'z1', employeeCode: 'Z1', reportingToId: 'n1', isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'ZNM', name: 'ZNM' }, user: { name: 'Zubin' } },
    { id: 'zt1', employeeCode: 'ZT1', reportingToId: 'n1', isActive: true, deletedAt: null, zoneZnmId: 'z1', hierarchyLevel: { code: 'ZONAL', name: 'ZTMSE' }, user: { name: 'Tara' } },
  ];
  const primeMove = () => {
    mockPrisma.salesUser.findFirst
      .mockResolvedValueOnce(ZNM_POSITION)
      .mockResolvedValueOnce({ id: 'n2', hierarchyLevel: { code: 'NSM', name: 'NSM' } })
      .mockResolvedValueOnce({ id: 'z1' });
    mockPrisma.salesUser.findMany
      .mockResolvedValueOnce([{ id: 'z1', reportingToId: 'n1' }, { id: 'n2', reportingToId: null }]) // cycle check
      .mockResolvedValueOnce(TREE_BEFORE); // zonal move preview
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValueOnce({ id: 'lvl-z', code: 'ZONAL' }); // tenant has the level
  };

  it('updateEmployee: moving a ZNM to another NSM is REFUSED until confirmed, with the plain warning; nothing written', async () => {
    primeMove();
    mockPrisma.scratchCard.count.mockResolvedValueOnce(4).mockResolvedValueOnce(7);
    let err: unknown;
    try { await service.updateEmployee(pladisAdmin, 'z1', { reportingToId: 'n2' }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConflictException);
    const warning =
      "ZTMSE Tara (ZT1) will report to Naveen, N2 instead of Nisha, N1. They hold 4 cards — they keep them. 7 cards came to them from Nisha, N1; those stay counted as given by that NSM, so that NSM's Summary table will no longer add up for them.";
    expect((err as ConflictException).getResponse()).toEqual({ message: warning, details: { code: 'ZONAL_MOVE_CONFIRM', warning } });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('updateEmployee: confirmed move saves and re-syncs the ZTMSE in the same transaction', async () => {
    primeMove();
    mockTx.salesUser.findMany.mockResolvedValueOnce(EDGES_AFTER_MOVE);
    await service.updateEmployee(pladisAdmin, 'z1', { reportingToId: 'n2', confirmZonalMove: true });
    expect(mockTx.salesUser.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { clientId: 'pladis' } }));
    expect(mockTx.salesUser.update).toHaveBeenCalledWith({ where: { id: 'zt1' }, data: { reportingToId: 'n2' } });
  });

  it('updateEmployee: a move that does not change any ZTMSE NSM needs no confirm', async () => {
    mockPrisma.salesUser.findFirst
      .mockResolvedValueOnce({ ...ZNM_POSITION, id: 'x9', hierarchyLevel: { code: 'XSR', name: 'XSR' } })
      .mockResolvedValueOnce({ id: 'z1', hierarchyLevel: { code: 'ZNM', name: 'ZNM' } })
      .mockResolvedValueOnce({ id: 'x9' });
    mockPrisma.salesUser.findMany
      .mockResolvedValueOnce([{ id: 'x9', reportingToId: null }, { id: 'z1', reportingToId: 'n1' }])
      .mockResolvedValueOnce([...TREE_BEFORE, { ...TREE_BEFORE[2], id: 'x9', employeeCode: 'X9', reportingToId: null, hierarchyLevel: { code: 'XSR', name: 'XSR' } }]);
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValueOnce({ id: 'lvl-z', code: 'ZONAL' });
    await expect(service.updateEmployee(pladisAdmin, 'x9', { reportingToId: 'z1' })).resolves.toBeDefined();
    expect(mockPrisma.$transaction).toHaveBeenCalled();
  });

  it('setZonalZone dryRun: returns the warning and writes NOTHING', async () => {
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    mockPrisma.salesUser.findFirst
      .mockResolvedValueOnce({ id: 'zt', employeeCode: 'ZT1', zoneZnmId: 'z1', reportingToId: null, hierarchyLevel: { code: 'ZONAL' }, user: { name: 'Tara' } })
      .mockResolvedValueOnce({ id: 'z2', employeeCode: 'Z2', isActive: true, deletedAt: null, hierarchyLevel: { code: 'ZNM', name: 'ZNM' } });
    mockPrisma.salesUser.findMany.mockResolvedValueOnce([]);
    mockPrisma.scratchCard.count.mockResolvedValueOnce(4);
    const res = await service.setZonalZone(pladisAdmin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z2', dryRun: true });
    expect(res).toEqual({ dryRun: true, warning: 'Tara holds 4 cards — they keep them and can give them in the new zone.' });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('updateEmployee on a tenant WITHOUT the zonal level (Deoleo / Bajaj): no re-sync read at all', async () => {
    mockPrisma.salesUser.findFirst
      .mockResolvedValueOnce({ ...ZNM_POSITION, clientId: 'deoleo' })
      .mockResolvedValueOnce({ id: 'n2', hierarchyLevel: { code: 'NSM', name: 'NSM' } })
      .mockResolvedValueOnce({ id: 'z1' });
    mockPrisma.salesUser.findMany.mockResolvedValueOnce([{ id: 'z1', reportingToId: 'n1' }, { id: 'n2', reportingToId: null }]);
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValueOnce(null);
    await service.updateEmployee(deoleoAdmin, 'z1', { reportingToId: 'n2' });
    expect(mockTx.salesUser.findMany).not.toHaveBeenCalled();
    // A plain name edit never even probes for the level.
    mockPrisma.salesHierarchyLevel.findFirst.mockClear();
    mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ ...ZNM_POSITION, clientId: 'deoleo' }).mockResolvedValueOnce({ id: 'z1' });
    await service.updateEmployee(deoleoAdmin, 'z1', { name: 'New Name' });
    expect(mockPrisma.salesHierarchyLevel.findFirst).not.toHaveBeenCalled();
  });

  it('bulk resign of an NSM re-syncs the zonal admins below it (same transaction); none without the level', async () => {
    mockPrisma.salesUser.findMany.mockResolvedValueOnce([{ id: 'n1', userId: 'u-n1', employeeCode: 'N1' }]);
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValueOnce({ id: 'lvl-z', code: 'ZONAL' });
    mockTx.salesUser.findMany.mockResolvedValueOnce([
      { id: 'top', reportingToId: null, isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'NSM' } },
      { id: 'n1', reportingToId: 'top', isActive: false, deletedAt: new Date(), zoneZnmId: null, hierarchyLevel: { code: 'NSM' } },
      { id: 'z1', reportingToId: 'n1', isActive: true, deletedAt: null, zoneZnmId: null, hierarchyLevel: { code: 'ZNM' } },
      { id: 'zt1', reportingToId: 'n1', isActive: true, deletedAt: null, zoneZnmId: 'z1', hierarchyLevel: { code: 'ZONAL' } },
    ]);
    await service.bulkEditUsers(pladisAdmin, { action: 'resign', employeeCodes: ['N1'] } as never);
    expect(mockTx.salesUser.update).toHaveBeenCalledWith({ where: { id: 'zt1' }, data: { reportingToId: 'top' } });

    jest.clearAllMocks();
    mockPrisma.salesUser.findMany.mockResolvedValueOnce([{ id: 'n1', userId: 'u-n1', employeeCode: 'N1' }]);
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValueOnce(null);
    await service.bulkEditUsers(deoleoAdmin, { action: 'resign', employeeCodes: ['N1'] } as never);
    expect(mockTx.salesUser.findMany).not.toHaveBeenCalled();
  });

  it('setZonalZone warning: moving to a zone under another NSM says the old NSM table stops adding up for its cards', async () => {
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    mockPrisma.salesUser.findFirst
      .mockResolvedValueOnce({ id: 'zt', employeeCode: 'ZT1', zoneZnmId: 'z1', reportingToId: 'n1', hierarchyLevel: { code: 'ZONAL' }, user: { name: 'Tara' } })
      .mockResolvedValueOnce({ id: 'z2', employeeCode: 'Z2', isActive: true, deletedAt: null, hierarchyLevel: { code: 'ZNM', name: 'ZNM' } })
      .mockResolvedValueOnce({ employeeCode: 'N1', user: { name: 'Nisha' } });
    mockPrisma.salesUser.findMany.mockResolvedValueOnce([
      { id: 'n1', reportingToId: null, isActive: true, deletedAt: null, hierarchyLevel: { code: 'NSM' } },
      { id: 'n2', reportingToId: null, isActive: true, deletedAt: null, hierarchyLevel: { code: 'NSM' } },
      { id: 'z1', reportingToId: 'n1', isActive: true, deletedAt: null, hierarchyLevel: { code: 'ZNM' } },
      { id: 'z2', reportingToId: 'n2', isActive: true, deletedAt: null, hierarchyLevel: { code: 'ZNM' } },
    ]);
    mockPrisma.scratchCard.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValueOnce(7);
    const res = await service.setZonalZone(pladisAdmin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z2' });
    expect(res.warning).toBe(
      "7 cards came to them from their current NSM (Nisha, N1). The new zone is under a different NSM, so those cards stay counted as given by the old NSM and the old NSM's Summary table will no longer add up for them.",
    );
    expect(mockPrisma.scratchCard.count.mock.calls[2][0].where).toEqual({ clientId: 'pladis', allocPath: { hasEvery: ['n1', 'zt'] } });

    // Same NSM (z1 → z3 both under n1) → no NSM sentence, no extra count.
    jest.clearAllMocks();
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    mockPrisma.salesUser.findFirst
      .mockResolvedValueOnce({ id: 'zt', employeeCode: 'ZT1', zoneZnmId: 'z1', reportingToId: 'n1', hierarchyLevel: { code: 'ZONAL' }, user: { name: 'Tara' } })
      .mockResolvedValueOnce({ id: 'z3', employeeCode: 'Z3', isActive: true, deletedAt: null, hierarchyLevel: { code: 'ZNM', name: 'ZNM' } });
    mockPrisma.salesUser.findMany.mockResolvedValueOnce([
      { id: 'n1', reportingToId: null, isActive: true, deletedAt: null, hierarchyLevel: { code: 'NSM' } },
      { id: 'z1', reportingToId: 'n1', isActive: true, deletedAt: null, hierarchyLevel: { code: 'ZNM' } },
      { id: 'z3', reportingToId: 'n1', isActive: true, deletedAt: null, hierarchyLevel: { code: 'ZNM' } },
    ]);
    mockPrisma.scratchCard.count.mockResolvedValue(0);
    const same = await service.setZonalZone(pladisAdmin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z3' });
    expect(same.warning).toBeUndefined();
    expect(mockPrisma.scratchCard.count).toHaveBeenCalledTimes(2);
  });

  // ── level on / rename / off ────────────────────────────────────────────────
  it('enable creates the ZONAL level at 50 with the label (default "Zonal admin"); rename updates; both audited', async () => {
    mockTenant.resolveClient.mockResolvedValue({ features: { scratchCards: true } });
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValueOnce(null).mockResolvedValue(LEVEL);
    mockPrisma.salesHierarchyLevel.create.mockResolvedValueOnce(LEVEL);
    await service.enableZonalLevel(pladisAdmin, {});
    expect(mockPrisma.salesHierarchyLevel.create).toHaveBeenCalledWith({
      data: { clientId: 'pladis', code: 'ZONAL', name: 'Zonal admin', level: 50 },
      select: { id: true, name: true },
    });
    mockPrisma.salesHierarchyLevel.update.mockResolvedValueOnce({ ...LEVEL, name: 'ZTMSE' });
    await service.enableZonalLevel(pladisAdmin, { label: ' ZTMSE ' });
    expect(mockPrisma.salesHierarchyLevel.update).toHaveBeenCalledWith({
      where: { id: 'lvl-z' }, data: { name: 'ZTMSE' }, select: { id: true, name: true },
    });
    expect(mockPrisma.auditLog.create.mock.calls.map((c) => c[0].data.metadata.event)).toEqual([
      'zonal_level_enabled', 'zonal_level_renamed',
    ]);
    // Every lookup is tenant-scoped.
    for (const c of mockPrisma.salesHierarchyLevel.findFirst.mock.calls) expect(c[0].where.clientId).toBe('pladis');
  });

  it('label longer than 40 chars is refused by the DTO', () => {
    expect(validateSync(plainToInstance(ZonalLevelDto, { label: 'x'.repeat(41) })).map((e) => e.property)).toEqual(['label']);
  });

  it('disable: 409 while anyone (live or removed) holds it; deletes the row when nobody does', async () => {
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    mockPrisma.salesUser.count.mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    await expect(service.disableZonalLevel(pladisAdmin)).rejects.toThrow(/2 ZTMSEs still hold this role/);
    mockPrisma.salesUser.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    await expect(service.disableZonalLevel(pladisAdmin)).rejects.toBeInstanceOf(ConflictException);
    expect(mockPrisma.salesHierarchyLevel.delete).not.toHaveBeenCalled();
    mockPrisma.salesUser.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    await service.disableZonalLevel(pladisAdmin);
    expect(mockPrisma.salesHierarchyLevel.delete).toHaveBeenCalledWith({ where: { id: 'lvl-z' } });
  });

  // ── setZonalZone ───────────────────────────────────────────────────────────
  it('setZonalZone: unknown / non-zonal code → 404; non-ZNM pick → 400; lookups tenant-scoped', async () => {
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    mockPrisma.salesUser.findFirst.mockResolvedValueOnce(null);
    await expect(service.setZonalZone(pladisAdmin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z1' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'x', employeeCode: 'X1', zoneZnmId: null, hierarchyLevel: { code: 'XSR' }, user: { name: 'X' } });
    await expect(service.setZonalZone(pladisAdmin, { zonalEmployeeCode: 'X1', znmEmployeeCode: 'Z1' })).rejects.toThrow(/No ZTMSE with ID X1/);
    mockPrisma.salesUser.findFirst
      .mockResolvedValueOnce({ id: 'zt', employeeCode: 'ZT1', zoneZnmId: null, hierarchyLevel: { code: 'ZONAL' }, user: { name: 'T' } })
      .mockResolvedValueOnce({ id: 'r1', employeeCode: 'R1', isActive: true, deletedAt: null, hierarchyLevel: { code: 'RSM', name: 'RSM' } });
    await expect(service.setZonalZone(pladisAdmin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'R1' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    for (const c of mockPrisma.salesUser.findFirst.mock.calls) expect(c[0].where.clientId).toBe('pladis');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('setZonalZone: writes conditionally, re-syncs, audits, and warns about cards left in the old zone', async () => {
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    mockPrisma.salesUser.findFirst
      .mockResolvedValueOnce({ id: 'zt', employeeCode: 'ZT1', zoneZnmId: 'z1', hierarchyLevel: { code: 'ZONAL' }, user: { name: 'Tara' } })
      .mockResolvedValueOnce({ id: 'z2', employeeCode: 'Z2', isActive: true, deletedAt: null, hierarchyLevel: { code: 'ZNM', name: 'ZNM' } });
    mockPrisma.salesUser.findMany.mockResolvedValueOnce([
      { id: 'n1', reportingToId: null, isActive: true, deletedAt: null, hierarchyLevel: { code: 'NSM' } },
      { id: 'z1', reportingToId: 'n1', isActive: true, deletedAt: null, hierarchyLevel: { code: 'ZNM' } },
      { id: 'x1', reportingToId: 'z1', isActive: true, deletedAt: null, hierarchyLevel: { code: 'XSR' } },
    ]);
    mockPrisma.scratchCard.count.mockResolvedValueOnce(4).mockResolvedValueOnce(3);
    const res = await service.setZonalZone(pladisAdmin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z2' });
    expect(res.warning).toBe(
      'Tara holds 4 cards — they keep them and can give them in the new zone. 3 cards they gave are still with people in the old zone — they can no longer take those back (the NSM or head office can).',
    );
    expect(mockPrisma.scratchCard.count.mock.calls[1][0].where).toEqual({
      clientId: 'pladis', status: 'HELD', allocPath: { has: 'zt' }, holderSalesUserId: { in: ['z1', 'x1'] },
    });
    expect(mockTx.salesUser.updateMany).toHaveBeenCalledWith({
      where: { id: 'zt', clientId: 'pladis', zoneZnmId: 'z1' }, data: { zoneZnmId: 'z2' },
    });
    expect(mockTx.salesUser.findMany).toHaveBeenCalled(); // re-sync in the same tx
    expect(mockTx.auditLog.create.mock.calls[0][0].data.metadata).toMatchObject({
      event: 'zonal_zone_changed', previousZnmId: 'z1', znmId: 'z2', znmEmployeeCode: 'Z2',
    });
  });

  it('setZonalZone: a concurrent change (0 rows) → 409', async () => {
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'zt', employeeCode: 'ZT1', zoneZnmId: null, hierarchyLevel: { code: 'ZONAL' }, user: { name: 'T' } });
    mockTx.salesUser.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.setZonalZone(pladisAdmin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: null })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  // ── createZonalEmployee ────────────────────────────────────────────────────
  it('create: needs the level; refuses a taken ID / an ACTIVE phone; creates a ZONAL_ADMIN login + position', async () => {
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValueOnce(null);
    await expect(
      service.createZonalEmployee(pladisAdmin, { employeeCode: 'ZT1', name: 'Tara', phone: '9876543210' }),
    ).rejects.toThrow(/Turn on the zonal admin role first/);

    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'taken' });
    await expect(
      service.createZonalEmployee(pladisAdmin, { employeeCode: 'ZT1', name: 'Tara', phone: '9876543210' }),
    ).rejects.toThrow(/Employee ID ZT1 is already used/);

    mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'gone', deletedAt: new Date() });
    await expect(
      service.createZonalEmployee(pladisAdmin, { employeeCode: 'ZT1', name: 'Tara', phone: '9876543210' }),
    ).rejects.toThrow(
      "Employee ID ZT1 belonged to someone who was removed, and a removed ZTMSE can't be brought back. Add them as a new ZTMSE with a new ID.",
    );

    mockPrisma.salesUser.findFirst.mockResolvedValueOnce(null);
    mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'holder' });
    await expect(
      service.createZonalEmployee(pladisAdmin, { employeeCode: 'ZT1', name: 'Tara', phone: '9876543210' }),
    ).rejects.toThrow(/Phone number already in use/);
    expect(mockPrisma.user.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'pladis', phone: '9876543210', status: 'ACTIVE' });

    mockPrisma.salesUser.findFirst.mockResolvedValueOnce(null);
    mockPrisma.user.findFirst.mockResolvedValueOnce(null);
    await service.createZonalEmployee(pladisAdmin, { employeeCode: ' ZT1 ', name: ' Tara ', phone: '9876543210' });
    expect(mockTx.user.create).toHaveBeenCalledWith({
      data: { clientId: 'pladis', phone: '9876543210', name: 'Tara', role: 'ZONAL_ADMIN', status: 'ACTIVE' },
      select: { id: true },
    });
    expect(mockTx.salesUser.create).toHaveBeenCalledWith({
      data: { clientId: 'pladis', employeeCode: 'ZT1', userId: 'u-new', hierarchyLevelId: 'lvl-z', isActive: true, zoneZnmId: null },
      select: { id: true },
    });
    expect(mockTx.auditLog.create.mock.calls[0][0].data.metadata.event).toBe('zonal_admin_created');
  });

  it('CreateZonalEmployeeDto: 10-digit phone, required ID + name', () => {
    const errs = (b: object) => validateSync(plainToInstance(CreateZonalEmployeeDto, b)).map((e) => e.property).sort();
    expect(errs({ employeeCode: 'ZT1', name: 'T', phone: '9876543210' })).toEqual([]);
    expect(errs({ employeeCode: '', name: '', phone: '123' })).toEqual(['employeeCode', 'name', 'phone']);
  });

  // ── User Accounts surface never mints / un-mints ZONAL_ADMIN ───────────────
  it('createUser with role ZONAL_ADMIN → 400 even for the platform owner; nothing written', async () => {
    const owner = { sub: 'g', role: 'GIFSY_ADMIN', clientId: 'pladis', phone: '', name: '' } as JwtPayload;
    mockPrisma.user.findFirst.mockResolvedValue(null);
    (mockPrisma.user as Record<string, jest.Mock>).create = jest.fn();
    await expect(
      service.createUser(owner, { phone: '9876543210', name: 'X', role: 'ZONAL_ADMIN' } as never),
    ).rejects.toThrow(/created on the Employee hierarchy page/);
    expect((mockPrisma.user as Record<string, jest.Mock>).create).not.toHaveBeenCalled();
  });

  it("updateUser: a zonal admin's login can't change role; other role changes are unaffected", async () => {
    (mockPrisma.user as Record<string, jest.Mock>).updateMany = jest.fn().mockResolvedValue({ count: 1 });
    mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'u-zt', role: 'ZONAL_ADMIN', status: 'ACTIVE', phone: '1', email: null });
    await expect(service.updateUser(pladisAdmin, 'u-zt', { role: 'SALES_ISR' } as never)).rejects.toThrow(
      /role follows their position/,
    );
    mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'u-x', role: 'SALES_ISR', status: 'ACTIVE', phone: '2', email: null });
    await expect(service.updateUser(pladisAdmin, 'u-x', { role: 'ZONAL_ADMIN' } as never)).rejects.toBeInstanceOf(Error);
    expect((mockPrisma.user as Record<string, jest.Mock>).updateMany).not.toHaveBeenCalled();
  });

  // ── getHierarchyConfig panel ───────────────────────────────────────────────
  it('Deoleo / Bajaj (no level, no scratch cards, client admin): no `zonal` key, no zonal reads beyond the level probe', async () => {
    mockPrisma.programSetting.findFirst.mockResolvedValue(null);
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(null);
    const res = await service.getHierarchyConfig(deoleoAdmin);
    expect(res).toEqual({ employees: [] });
    expect(mockPrisma.salesUser.findMany).not.toHaveBeenCalled();
  });

  it('a scratch-card tenant sees the panel switched off; chain rows never include a ZONAL row; a Gifsy operator on a tenant without scratch cards gets no panel', async () => {
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(null);
    mockTenant.resolveClient.mockResolvedValue({ features: { scratchCards: true } });
    mockPrisma.programSetting.findFirst.mockResolvedValue({
      settingValue: [
        { id: 'X1', roleCode: 'XSR', reportsToId: null, name: 'X', mobile: '1' },
        { id: 'ZT1', roleCode: 'ZONAL', reportsToId: null, name: 'T', mobile: '2' },
      ],
    });
    mockPrisma.salesUser.findMany.mockResolvedValue([]);
    const res = await service.getHierarchyConfig(pladisAdmin);
    expect(res.zonal).toEqual({ enabled: false, label: 'Zonal admin', rows: [] });
    expect((res.employees as Array<{ id: string }>).map((e) => e.id)).toEqual(['X1']);

    mockTenant.resolveClient.mockResolvedValue({ features: {} });
    const gifsy = { ...deoleoAdmin, role: 'GIFSY_ADMIN' } as JwtPayload;
    mockPrisma.programSetting.findFirst.mockResolvedValue(null);
    expect(await service.getHierarchyConfig(gifsy)).toEqual({ employees: [] });
  });

  it('enable on a tenant WITHOUT scratch cards → 409 in plain words; renaming an existing level is still allowed', async () => {
    mockTenant.resolveClient.mockResolvedValue({ features: {} });
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValueOnce(null);
    await expect(service.enableZonalLevel(deoleoAdmin, { label: 'ZTMSE' })).rejects.toThrow(
      /Zonal admins work with scratch cards, which are not switched on for this client/,
    );
    expect(mockPrisma.salesHierarchyLevel.create).not.toHaveBeenCalled();
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    mockPrisma.salesHierarchyLevel.update.mockResolvedValueOnce(LEVEL);
    await expect(service.enableZonalLevel(pladisAdmin, { label: 'ZTMSE' })).resolves.toBeDefined();
  });

  // ── scratch cards or Spin the Wheel (owner-approved ⚠️ PLATFORM-WIDE 2026-12-25) ──
  const OFF_PANEL = { enabled: false, label: 'Zonal admin', rows: [] };
  it.each([
    ['neither', { someOtherFlag: true }, null],
    ['scratch cards only', { scratchCards: true }, OFF_PANEL], // exactly today's block: no usedFor
    ['wheel only', { spinWheel: true }, { ...OFF_PANEL, usedFor: ['SPIN_WHEEL'] }],
    ['both', { scratchCards: true, spinWheel: true }, { ...OFF_PANEL, usedFor: ['SCRATCH_CARDS', 'SPIN_WHEEL'] }],
    ['wheel flag not a real true', { spinWheel: 'true' }, null],
    ['client cannot be resolved', new NotFoundException('Unknown client'), null],
  ])('modules: %s → panel offered and role can be turned on only with a module', async (_n, features, panel) => {
    if (features instanceof Error) mockTenant.resolveClient.mockRejectedValue(features);
    else mockTenant.resolveClient.mockResolvedValue({ features });
    mockPrisma.programSetting.findFirst.mockResolvedValue(null);
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(null);
    expect(await service.getHierarchyConfig(pladisAdmin)).toStrictEqual(panel ? { employees: [], zonal: panel } : { employees: [] });

    mockPrisma.salesHierarchyLevel.create.mockResolvedValue(LEVEL);
    const enable = service.enableZonalLevel(pladisAdmin, { label: 'ZTMSE' });
    if (panel) await expect(enable).resolves.toBeDefined();
    else await expect(enable).rejects.toBeInstanceOf(ConflictException);
    expect(mockPrisma.salesHierarchyLevel.create).toHaveBeenCalledTimes(panel ? 1 : 0);
  });

  it('wheel without scratch cards: add, list, change zone, remove and turn off all work with no cards', async () => {
    mockTenant.resolveClient.mockResolvedValue({ features: { spinWheel: true } });
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    mockPrisma.salesUser.findFirst.mockResolvedValueOnce(null);
    mockPrisma.user.findFirst.mockResolvedValueOnce(null);
    const person = { id: 'zt', employeeCode: 'ZT1', isActive: true, zoneZnmId: null, user: { name: 'Tara', phone: '9876543210', status: 'ACTIVE' }, reportingTo: null };
    mockPrisma.salesUser.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([person]).mockResolvedValueOnce([]);
    const added = await service.createZonalEmployee(pladisAdmin, { employeeCode: 'ZT1', name: 'Tara', phone: '9876543210' });
    expect(added.zonal).toMatchObject({ enabled: true, usedFor: ['SPIN_WHEEL'], rows: [{ code: 'ZT1', cardsHeld: 0 }] });

    mockPrisma.salesUser.findFirst
      .mockResolvedValueOnce({ id: 'zt', employeeCode: 'ZT1', zoneZnmId: null, reportingToId: null, hierarchyLevel: { code: 'ZONAL' }, user: { name: 'Tara' } })
      .mockResolvedValueOnce({ id: 'z2', employeeCode: 'Z2', isActive: true, deletedAt: null, hierarchyLevel: { code: 'ZNM', name: 'ZNM' } });
    const moved = await service.setZonalZone(pladisAdmin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z2' });
    expect(moved.warning).toBeUndefined();

    mockPrisma.salesUser.findMany.mockResolvedValueOnce([{ id: 'zt', userId: 'u-zt', employeeCode: 'ZT1' }]);
    await expect(service.bulkEditUsers(pladisAdmin, { action: 'resign', employeeCodes: ['ZT1'] } as never)).resolves.toBeDefined();

    mockPrisma.salesUser.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    await expect(service.disableZonalLevel(pladisAdmin)).rejects.toThrow('1 removed ZTMSE still keeps their history under it.');
  });

  it('turn-off refusal for a scratch-card client keeps its exact words', async () => {
    mockTenant.resolveClient.mockResolvedValue({ features: { scratchCards: true } });
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    mockPrisma.salesUser.count.mockResolvedValueOnce(0).mockResolvedValueOnce(2);
    await expect(service.disableZonalLevel(pladisAdmin)).rejects.toThrow(
      "The ZTMSE role can't be turned off: 2 removed ZTMSEs still keep their card history under it.",
    );
  });

  it('role on, scratch-card client: the panel block has no usedFor key', async () => {
    mockTenant.resolveClient.mockResolvedValue({ features: { scratchCards: true } });
    mockPrisma.programSetting.findFirst.mockResolvedValue(null);
    mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(LEVEL);
    expect(await service.getHierarchyConfig(pladisAdmin)).toStrictEqual({
      employees: [], zonal: { enabled: true, label: 'ZTMSE', rows: [], removedCodes: [] },
    });
  });

  it('bulk reassign_outlet to a ZTMSE code → 400 naming the code; to a chain rep unchanged', async () => {
    (mockPrisma as Record<string, unknown>).outlet = { findMany: jest.fn().mockResolvedValue([{ id: 'o1', partnerId: null }]) };
    mockTx.salesUserAssignment = { updateMany: jest.fn(), create: jest.fn() } as never;
    mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'zt', hierarchyLevel: { code: 'ZONAL', name: 'ZTMSE' } });
    await expect(
      service.bulkEditUsers(pladisAdmin, { action: 'reassign_outlet', outletIds: ['o1'], newXsrEmployeeCode: 'ZT1' } as never),
    ).rejects.toThrow('ZT1 is a ZTMSE — outlets can only be given to someone in the reporting chain.');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'x1', hierarchyLevel: { code: 'XSR', name: 'XSR' } });
    await service.bulkEditUsers(pladisAdmin, { action: 'reassign_outlet', outletIds: ['o1'], newXsrEmployeeCode: 'X1' } as never);
    expect((mockTx.salesUserAssignment as unknown as { create: jest.Mock }).create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ salesUserId: 'x1', outletId: 'o1' }) }),
    );
  });
});
