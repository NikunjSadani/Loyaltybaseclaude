/**
 * ZTMSE phase 1 (owner-approved ⚠️ PLATFORM-WIDE 2026-12-10) × REAL Postgres — the zonal side level, the zone link and
 * the hierarchy save, on the migrated schema (incl. 20261210100000_zonal_admin_role + 20261210100100_sales_user_zone_znm).
 *
 * Proves: the migrations apply (enum value, column, index, FK ON DELETE SET NULL); a hierarchy save with a ZTMSE keeps
 * the level (never parked) and the person (level, login role, zone); the chain download → upload round trip can never
 * turn a ZTMSE into an XSR; the ZTMSE follows its ZNM's NSM after a re-parent; KYC routing / approver walks never pick
 * a ZTMSE; and a Deoleo-shaped tenant's save is unchanged (levels 1..6, no zonal reads in the reply, no panel).
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_EMBEDDED=pglite npx jest --config ./test/jest-e2e.json zonal-admin-hierarchy --runInBand
 */
import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { AdminCoreService } from '../src/admin-core/admin-core.service';
import type { TenantService } from '../src/tenant/tenant.service';
import type { TenantSettingsService } from '../src/tenant/tenant-settings.service';
import type { SalesNotificationsService } from '../src/notifications/sales-notifications.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { loadSalesHierarchy } from '../src/sales/sales-hierarchy.loader';
import { firstActiveApproverId, managerChainOf } from '../src/sales/sales-hierarchy-access.helper';
import { loadZonalByUser, zoneMembers } from '../src/sales/zonal';
import { DisposableDb, disposableMode, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(240_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const rid = () => randomBytes(4).toString('hex');
let phoneSeq = 0;
const phone = () => `9${String(Date.now() % 1_000_000).padStart(6, '0')}${String(phoneSeq++).padStart(3, '0')}`;

type Row = { id: string; roleCode: string; reportsToId: string | null; name: string | null; mobile: string | null; status?: string };

d(`Zonal admin (ZTMSE) hierarchy × real Postgres [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: AdminCoreService;
  const features = new Map<string, unknown>();

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 6 });
    prisma = db.prisma();
    const tenant = { resolveClient: async (id: string) => ({ features: features.get(id) ?? {} }) } as unknown as TenantService;
    svc = new AdminCoreService(
      prisma as unknown as PrismaService,
      tenant,
      {} as unknown as TenantSettingsService,
      {} as unknown as SalesNotificationsService,
    );
    console.log(`[zonal] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  async function tenant(feat: Record<string, unknown>) {
    const t = `t${rid()}`;
    await prisma.client.create({
      data: {
        id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(),
        branding: {}, features: feat as never, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      },
    });
    features.set(t, feat);
    const adminId = `u_admin_${rid()}`;
    await prisma.user.create({ data: { id: adminId, clientId: t, phone: phone(), name: 'HO', role: 'CLIENT_ADMIN', status: 'ACTIVE' } });
    const admin: JwtPayload = { sub: adminId, role: 'CLIENT_ADMIN', clientId: t, phone: '', name: 'HO' };
    return { t, admin };
  }

  const chain = (): Row[] => {
    const p: Record<string, string> = {};
    for (const k of ['N1', 'N2', 'Z1', 'Z2', 'R1', 'X1', 'Y1']) p[k] = phone();
    return [
      { id: 'N1', roleCode: 'NSM', reportsToId: null, name: 'Nisha', mobile: p.N1 },
      { id: 'N2', roleCode: 'NSM', reportsToId: null, name: 'Naveen', mobile: p.N2 },
      { id: 'Z1', roleCode: 'ZNM', reportsToId: 'N1', name: 'Zubin', mobile: p.Z1 },
      { id: 'Z2', roleCode: 'ZNM', reportsToId: 'N1', name: 'Zara', mobile: p.Z2 },
      { id: 'R1', roleCode: 'RSM', reportsToId: 'Z1', name: 'Ravi', mobile: p.R1 },
      { id: 'X1', roleCode: 'XSR', reportsToId: 'R1', name: 'Xavier', mobile: p.X1 },
      { id: 'Y1', roleCode: 'XSR', reportsToId: 'Z2', name: 'Yash', mobile: p.Y1 },
    ];
  };

  const su = (t: string, code: string) =>
    prisma.salesUser.findUniqueOrThrow({
      where: { clientId_employeeCode: { clientId: t, employeeCode: code } },
      include: { user: true, hierarchyLevel: true, reportingTo: true },
    });

  it('the migrations apply: ZONAL_ADMIN enum value, sales_users.zoneZnmId + index + self-FK ON DELETE SET NULL', async () => {
    expect(db.migrationsApplied).toBeGreaterThan(0);
    const enumRows = await prisma.$queryRawUnsafe<Array<{ v: string }>>(
      `SELECT unnest(enum_range(NULL::"UserRole"))::text AS v`,
    );
    expect(enumRows.map((r) => r.v)).toContain('ZONAL_ADMIN');
    const col = await prisma.$queryRawUnsafe<Array<{ is_nullable: string }>>(
      `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'sales_users' AND column_name = 'zoneZnmId'`,
    );
    expect(col).toEqual([{ is_nullable: 'YES' }]);
    const idx = await prisma.$queryRawUnsafe<Array<{ indexname: string }>>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'sales_users' AND indexname = 'sales_users_clientId_zoneZnmId_idx'`,
    );
    expect(idx).toHaveLength(1);
    const fk = await prisma.$queryRawUnsafe<Array<{ confdeltype: string }>>(
      `SELECT confdeltype::text AS confdeltype FROM pg_constraint WHERE conname = 'sales_users_zoneZnmId_fkey'`,
    );
    expect(fk).toEqual([{ confdeltype: 'n' }]); // n = SET NULL
  });

  it('Deoleo-shaped tenant: save twice → ladder 1..6, no side level, reply without zonal keys, page without the panel', async () => {
    const { t, admin } = await tenant({});
    const rows = chain();
    const first = await svc.saveHierarchyConfig(admin, { employees: rows } as never);
    const second = await svc.saveHierarchyConfig(admin, { employees: rows } as never);
    for (const r of [first, second]) {
      expect(r.message).toBe('Employee hierarchy saved');
      expect(Object.keys(r.persisted).sort()).toEqual(
        ['levelsUpserted', 'placeholders', 'reportingLinksSet', 'salesUsersUpserted', 'usersUpserted'].sort(),
      );
    }
    const levels = await prisma.salesHierarchyLevel.findMany({ where: { clientId: t }, orderBy: { level: 'asc' } });
    expect(levels.map((l) => [l.code, l.level])).toEqual([
      ['XSR', 1], ['SO', 2], ['ASM', 3], ['RSM', 4], ['ZNM', 5], ['NSM', 6],
    ]);
    expect((await su(t, 'X1')).user.role).toBe('SALES_ISR');
    expect((await su(t, 'X1')).zoneZnmId).toBeNull();
    const cfg = await svc.getHierarchyConfig(admin);
    expect(cfg).not.toHaveProperty('zonal');
    expect(cfg.employees).toHaveLength(7);
  });

  it('ZTMSE end to end: turn on, add, save keeps level + person, round trip refused, re-parent re-syncs, KYC walks never pick it', async () => {
    const { t, admin } = await tenant({ scratchCards: true, scratchOnly: true });
    let rows = chain();
    await svc.saveHierarchyConfig(admin, { employees: rows } as never);

    // Panel offered (scratch-card tenant) but off.
    expect((await svc.getHierarchyConfig(admin)).zonal).toEqual({ enabled: false, label: 'Zonal admin', rows: [] });

    // Adding before turning on → 400.
    await expect(
      svc.createZonalEmployee(admin, { employeeCode: 'ZT1', name: 'Tara', phone: phone(), znmEmployeeCode: 'Z1' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await svc.enableZonalLevel(admin, { label: 'ZTMSE' });
    const zlevel = await prisma.salesHierarchyLevel.findUniqueOrThrow({ where: { clientId_code: { clientId: t, code: 'ZONAL' } } });
    expect([zlevel.name, zlevel.level]).toEqual(['ZTMSE', 50]);

    const ztPhone = phone();
    // Phone held by an ACTIVE chain person → 409; ID already used → 409; ZNM must be a ZNM.
    await expect(
      svc.createZonalEmployee(admin, { employeeCode: 'ZT1', name: 'Tara', phone: rows[0].mobile as string, znmEmployeeCode: 'Z1' }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      svc.createZonalEmployee(admin, { employeeCode: 'X1', name: 'Tara', phone: ztPhone, znmEmployeeCode: 'Z1' }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      svc.createZonalEmployee(admin, { employeeCode: 'ZT1', name: 'Tara', phone: ztPhone, znmEmployeeCode: 'R1' }),
    ).rejects.toThrow(/R1 is a RSM — a zone is picked by its ZNM/);

    await svc.createZonalEmployee(admin, { employeeCode: 'ZT1', name: 'Tara', phone: ztPhone, znmEmployeeCode: 'Z1' });
    let zt = await su(t, 'ZT1');
    const z1 = await su(t, 'Z1');
    const n1 = await su(t, 'N1');
    const n2 = await su(t, 'N2');
    expect(zt.user.role).toBe('ZONAL_ADMIN');
    expect(zt.user.status).toBe('ACTIVE');
    expect(zt.hierarchyLevel.code).toBe('ZONAL');
    expect(zt.zoneZnmId).toBe(z1.id);
    expect(zt.reportingToId).toBe(n1.id);
    expect(await loadZonalByUser(prisma, t, zt.userId)).toEqual({
      salesUserId: zt.id, znmSalesUserId: z1.id, zoneStatus: 'OK', label: 'ZTMSE',
    });

    // GET: the ZTMSE is never a chain row; the panel lists it.
    let cfg = await svc.getHierarchyConfig(admin);
    expect((cfg.employees as Row[]).map((e) => e.id)).not.toContain('ZT1');
    expect(cfg.zonal?.rows).toEqual([
      expect.objectContaining({ code: 'ZT1', name: 'Tara', znmCode: 'Z1', znmName: 'Zubin', zoneStatus: 'OK', nsmCode: 'N1', cardsHeld: 0, status: 'ACTIVE' }),
    ]);

    // A plain chain re-save (what the page sends — no ZTMSE row) keeps the level and the person.
    const saved = await svc.saveHierarchyConfig(admin, { employees: rows } as never);
    expect(saved.persisted).toMatchObject({ zonalReportingResynced: 0 });
    zt = await su(t, 'ZT1');
    expect([zt.hierarchyLevel.code, zt.hierarchyLevel.level, zt.user.role, zt.zoneZnmId, zt.reportingToId, zt.deletedAt]).toEqual([
      'ZONAL', 50, 'ZONAL_ADMIN', z1.id, n1.id, null,
    ]);

    // Round trip gone wrong: the ZTMSE comes back as an XSR row → refused, nothing written.
    const asXsr = [...rows, { id: 'ZT1', roleCode: 'XSR', reportsToId: 'R1', name: 'Tara', mobile: ztPhone }];
    await expect(svc.saveHierarchyConfig(admin, { employees: asXsr } as never)).rejects.toThrow(/ZT1 is a ZTMSE/);
    zt = await su(t, 'ZT1');
    expect([zt.hierarchyLevel.code, zt.user.role]).toEqual(['ZONAL', 'ZONAL_ADMIN']);
    // Someone reporting to the ZTMSE → refused.
    const underZt = rows.map((r) => (r.id === 'X1' ? { ...r, reportsToId: 'ZT1' } : r));
    await expect(svc.saveHierarchyConfig(admin, { employees: underZt } as never)).rejects.toThrow(/cannot report to ZT1/);

    // Re-parent the ZNM under N2 → the ZTMSE follows (same tx).
    rows = rows.map((r) => (r.id === 'Z1' ? { ...r, reportsToId: 'N2' } : r));
    const moved = await svc.saveHierarchyConfig(admin, { employees: rows } as never);
    expect(moved.persisted).toMatchObject({ zonalReportingResynced: 1 });
    expect((await su(t, 'ZT1')).reportingToId).toBe(n2.id);

    // The single-employee edit moving the ZNM under N1 is refused until confirmed (plain warning, nothing saved) …
    await expect(svc.updateEmployee(admin, z1.id, { reportingToId: n1.id })).rejects.toThrow(
      /ZTMSE Tara \(ZT1\) will report to Nisha, N1 instead of Naveen, N2\./,
    );
    expect((await su(t, 'Z1')).reportingToId).toBe(n2.id);
    expect((await su(t, 'ZT1')).reportingToId).toBe(n2.id);
    // … and once confirmed the ZTMSE follows in the same transaction.
    await svc.updateEmployee(admin, z1.id, { reportingToId: n1.id, confirmZonalMove: true });
    expect((await su(t, 'ZT1')).reportingToId).toBe(n1.id);
    await svc.updateEmployee(admin, z1.id, { reportingToId: n2.id, confirmZonalMove: true });
    expect((await su(t, 'ZT1')).reportingToId).toBe(n2.id);

    // Raw PUT: the live ZTMSE carried with a changed name → refused; a removed ZTMSE's ID as a chain row → "use a new ID".
    const ztNow = { id: 'ZT1', roleCode: 'ZONAL', reportsToId: 'N2', name: 'Tara Renamed', mobile: ztPhone };
    await expect(svc.saveHierarchyConfig(admin, { employees: [...rows, ztNow] } as never)).rejects.toThrow(
      'Upload rejected — ZT1: change a ZTMSE on the ZTMSE panel.',
    );

    // Zone change preview writes nothing.
    const preview = await svc.setZonalZone(admin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z2', dryRun: true });
    expect(preview).toMatchObject({ dryRun: true });
    expect((await su(t, 'ZT1')).zoneZnmId).toBe(z1.id);

    // KYC routing / approver / chain walks: nobody's upward chain contains the ZTMSE; it is in no zone.
    const edges = await loadSalesHierarchy(prisma, t);
    for (const e of edges) {
      if (e.id === zt.id) continue;
      expect(managerChainOf(e.id, edges)).not.toContain(zt.id);
      expect(firstActiveApproverId(e.id, edges)).not.toBe(zt.id);
    }
    const lv = new Map(
      (await prisma.salesUser.findMany({ where: { clientId: t }, select: { id: true, hierarchyLevel: { select: { code: true } } } })).map(
        (r) => [r.id, r.hierarchyLevel.code],
      ),
    );
    expect(zoneMembers(z1.id, edges, { levelCodeOf: (id) => lv.get(id) ?? null }).has(zt.id)).toBe(false);

    // Change zone → Z2 (re-sync stays N1's? Z2 is under N1); clear → reports to nobody; foreign / bad picks refused.
    const toZ2 = await svc.setZonalZone(admin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z2' });
    expect(toZ2.zonal?.rows[0]).toMatchObject({ znmCode: 'Z2', nsmCode: 'N1', zoneStatus: 'OK' });
    await expect(svc.setZonalZone(admin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'X1' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.setZonalZone(admin, { zonalEmployeeCode: 'Z1', znmEmployeeCode: 'Z2' })).rejects.toThrow(/No ZTMSE with ID Z1/);
    const other = await tenant({ scratchCards: true });
    await svc.saveHierarchyConfig(other.admin, { employees: chain() } as never);
    await expect(svc.setZonalZone(admin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z9-foreign' })).rejects.toBeInstanceOf(BadRequestException);
    // The other tenant has its own Z1 — it must never be picked from this tenant (codes resolve per tenant).
    const cleared = await svc.setZonalZone(admin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: null });
    expect(cleared.zonal?.rows[0]).toMatchObject({ znmCode: null, zoneStatus: 'NO_ZONE', nsmCode: null });
    expect((await su(t, 'ZT1')).reportingToId).toBeNull();
    const audits = await prisma.auditLog.findMany({ where: { entityId: zt.id }, orderBy: { createdAt: 'asc' } });
    expect(audits.map((a) => (a.metadata as { event?: string }).event)).toEqual([
      'zonal_admin_created', 'zonal_zone_changed', 'zonal_zone_changed',
    ]);

    // Turning the level off while someone holds it → 409.
    await expect(svc.disableZonalLevel(admin)).rejects.toBeInstanceOf(ConflictException);

    // Hard delete of the ZNM sets the zone link to NULL (FK ON DELETE SET NULL).
    await svc.setZonalZone(admin, { zonalEmployeeCode: 'ZT1', znmEmployeeCode: 'Z2' });
    const z2 = await su(t, 'Z2');
    await prisma.salesUser.updateMany({ where: { reportingToId: z2.id }, data: { reportingToId: null } });
    await prisma.salesUser.delete({ where: { id: z2.id } });
    expect((await su(t, 'ZT1')).zoneZnmId).toBeNull();
    cfg = await svc.getHierarchyConfig(admin);
    expect(cfg.zonal?.rows[0]).toMatchObject({ zoneStatus: 'NO_ZONE' });

    // Removed ZTMSE: its ID can't come back through the chain file.
    await prisma.salesUser.update({ where: { id: zt.id }, data: { deletedAt: new Date(), isActive: false } });
    cfg = await svc.getHierarchyConfig(admin);
    expect(cfg.zonal?.removedCodes).toEqual(['ZT1']);
    // (Z2 was hard-deleted above — its leftover login still holds its phone, so it is left out of this file.)
    const reuse = [...rows.filter((r) => r.id !== 'Z2' && r.reportsToId !== 'Z2'), { id: 'ZT1', roleCode: 'XSR', reportsToId: 'R1', name: 'New Rep', mobile: phone() }];
    await expect(svc.saveHierarchyConfig(admin, { employees: reuse } as never)).rejects.toThrow(
      'Upload rejected — ZT1 belonged to a removed ZTMSE — use a new ID.',
    );
  });

  it('turn on → off with nobody on it deletes the level row; rename keeps it', async () => {
    const { t, admin } = await tenant({ scratchCards: true });
    await svc.enableZonalLevel(admin, {});
    expect((await prisma.salesHierarchyLevel.findUniqueOrThrow({ where: { clientId_code: { clientId: t, code: 'ZONAL' } } })).name).toBe('Zonal admin');
    await svc.enableZonalLevel(admin, { label: '  ZTMSE ' });
    expect((await prisma.salesHierarchyLevel.findUniqueOrThrow({ where: { clientId_code: { clientId: t, code: 'ZONAL' } } })).name).toBe('ZTMSE');
    const off = await svc.disableZonalLevel(admin);
    expect(off.zonal).toEqual({ enabled: false, label: 'Zonal admin', rows: [] });
    expect(await prisma.salesHierarchyLevel.count({ where: { clientId: t, code: 'ZONAL' } })).toBe(0);
  });
});
