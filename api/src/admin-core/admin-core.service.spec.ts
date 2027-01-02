// Unit tests for AdminCoreService — ported admin sub-domains.
// Covers: user CRUD tenant-scoping, phone-change session revoke, soft delete,
// the GIFSY force-logout-all kill switch, and the bulk-resign transaction.
// Run: npx jest src/admin-core/admin-core.service.spec.ts

import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AdminCoreService } from './admin-core.service';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { SalesNotificationsService } from '../notifications/sales-notifications.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { istDateKey, istMonthBounds, istMonthKey } from '../common/ist-date';

const mockTx = {
  salesUser: { updateMany: jest.fn(), update: jest.fn(), upsert: jest.fn(), findMany: jest.fn() },
  user: { updateMany: jest.fn(), upsert: jest.fn() },
  salesUserAssignment: { updateMany: jest.fn(), create: jest.fn() },
  salesHierarchyLevel: { upsert: jest.fn() },
  auditLog: { create: jest.fn() },
  programSetting: { upsert: jest.fn() },
};

const mockPrisma = {
  user: {
    findMany: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  userSession: { updateMany: jest.fn() },
  salesUser: { findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn() },
  salesUserAssignment: { count: jest.fn() },
  salesHierarchyLevel: { findFirst: jest.fn(), findMany: jest.fn() },
  outlet: { findMany: jest.fn(), count: jest.fn() },
  // KYC dashboard outlet-type dropdown source (loadAvailableOutletTypes).
  outletType: { findMany: jest.fn() },
  // User Accounts Outlet ID column / search (user-outlet-ids.helper).
  channelPartner: { findMany: jest.fn() },
  // findMany / wallet: first-time vs re-KYC of the month's approvals (rules: dashboards/kyc-approved-in-month.pglite.spec.ts).
  kycSubmission: { count: jest.fn(), findMany: jest.fn(async () => []) },
  wallet: { findMany: jest.fn(async () => []) },
  kycStatusHistory: { findMany: jest.fn() },
  programSetting: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), upsert: jest.fn() },
  pointExpiryConfig: {
    findFirst: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn(),
  },
  auditLog: { create: jest.fn() },
  client: { update: jest.fn(), findUnique: jest.fn() },
  $transaction: jest.fn(async (cb: (tx: typeof mockTx) => unknown) => cb(mockTx)),
};

const mockTenant = { resolveClient: jest.fn(), invalidateCache: jest.fn() };
const mockTenantSettings = {
  invalidate: jest.fn(),
  getVisibilityEnabledUncached: jest.fn().mockResolvedValue(true),
  // VPA safeguard (salesApp.upiManualEntry guard) reads the STORED uniqueness policy.
  getEffectiveSettings: jest.fn(),
};

const gifsy: JwtPayload = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'deoleo', phone: '', name: '' };
// A GIFSY_ADMIN operating from the platform (gifsy) context — NOT assumed into a tenant.
const gifsyHome: JwtPayload = { sub: 'admin0', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '', name: '' };
const clientAdmin: JwtPayload = { sub: 'ca1', role: 'CLIENT_ADMIN', clientId: 'deoleo', phone: '', name: '' };
const misUser: JwtPayload  = { sub: 'mis1',  role: 'MIS_USER',     clientId: 'deoleo', phone: '', name: '' };
// A GIFSY_STAFF operator — un-assumed, so clientId 'gifsy' (shares the owner's tenant).
const gifsyStaff: JwtPayload = { sub: 'st1', role: 'GIFSY_STAFF' as never, clientId: 'gifsy', phone: '', name: '', gifsyRoleId: 'role1' } as JwtPayload;

describe('AdminCoreService', () => {
  let service: AdminCoreService;

  beforeEach(async () => {
    jest.clearAllMocks();
    // Safe defaults so revokeAllSessionsForUser (now also called on deactivate / role-change /
    // delete — RBAC Option-X P4 Finding B — not only on phone change) never NPEs on
    // result.count. Individual tests still override these where they assert specific values.
    mockPrisma.userSession.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.user.update.mockResolvedValue({});
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminCoreService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockTenantSettings },
        {
          provide: SalesNotificationsService,
          useValue: {
            outletsAssigned: jest.fn(),
            kycSubmittedForApproval: jest.fn(),
            kycBounced: jest.fn(),
            targetsUploaded: jest.fn(),
          },
        },
      ],
    }).compile();
    service = module.get(AdminCoreService);
  });

  describe('listUsers', () => {
    // Default: no partner rows (individual tests queue their own with mockResolvedValueOnce).
    beforeEach(() => { mockPrisma.channelPartner.findMany.mockReset().mockResolvedValue([]); });

    it('scopes the query to the caller clientId', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      mockPrisma.user.count.mockResolvedValue(0);
      await service.listUsers(clientAdmin, {});
      const where = mockPrisma.user.findMany.mock.calls[0][0].where;
      expect(where).toEqual({ clientId: 'deoleo' });
    });

    it('adds role/status/search filters when provided', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      mockPrisma.user.count.mockResolvedValue(0);
      await service.listUsers(clientAdmin, { role: 'SALES_SO' as never, status: 'ACTIVE' as never, search: 'raj' });
      const where = mockPrisma.user.findMany.mock.calls[0][0].where;
      expect(where.clientId).toBe('deoleo');
      expect(where.role).toBe('SALES_SO');
      expect(where.status).toBe('ACTIVE');
      // name / phone / email / salesUser.employeeCode / channelPartner outlet code
      expect(where.OR).toHaveLength(5);
    });

    it('OID: searching matches the login\'s own outlet ID (prefix, case-insensitive), live non-parent partner, tenant-pinned', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      mockPrisma.user.count.mockResolvedValue(0);
      await service.listUsers(gifsy, { search: 'bj100' });
      const where = mockPrisma.user.findMany.mock.calls[0][0].where;
      expect(where.clientId).toBe('deoleo');
      expect(where.OR).toContainEqual({
        channelPartner: {
          clientId: 'deoleo',
          deletedAt: null,
          isParent: false,
          outlets: {
            some: { clientId: 'deoleo', deletedAt: null, outletCode: { startsWith: 'bj100', mode: 'insensitive' } },
          },
        },
      });
      // No sibling match → no extra id branch (5 branches exactly).
      expect(where.OR).toHaveLength(5);
      // The count uses the SAME where, so pagination totals agree with the rows.
      expect(mockPrisma.user.count.mock.calls[0][0].where).toBe(where);
      // The sibling pre-lookup is tenant-pinned, live, non-parent, login-less, ACTIVE outlets only.
      expect(mockPrisma.channelPartner.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.channelPartner.findMany.mock.calls[0][0].where).toEqual({
        clientId: 'deoleo', deletedAt: null, isParent: false, userId: null, groupId: { not: null },
        outlets: { some: { clientId: 'deoleo', isActive: true, deletedAt: null, outletCode: { startsWith: 'bj100', mode: 'insensitive' } } },
      });
    });

    it('OID: escapes LIKE wildcards (% _ \\) in the outlet-ID prefix — Prisma 7.8 does not', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      mockPrisma.user.count.mockResolvedValue(0);
      await service.listUsers(clientAdmin, { search: 'BJ_1%\\' });
      const where = mockPrisma.user.findMany.mock.calls[0][0].where;
      const own = where.OR.find((b: { channelPartner?: unknown }) => b.channelPartner);
      expect(own.channelPartner.outlets.some.outletCode.startsWith).toBe('BJ\\_1\\%\\\\');
      expect(mockPrisma.channelPartner.findMany.mock.calls[0][0].where.outlets.some.outletCode.startsWith).toBe('BJ\\_1\\%\\\\');
      // The name/phone/email branches keep their existing (unescaped `contains`) behaviour.
      expect(where.OR[0]).toEqual({ name: { contains: 'BJ_1%\\', mode: 'insensitive' } });
    });

    it('OID: a grouped login is found by a login-less same-phone SIBLING\'s outlet ID (operable rule)', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      mockPrisma.user.count.mockResolvedValue(0);
      mockPrisma.channelPartner.findMany
        // 1) siblings whose active outlet matches
        .mockResolvedValueOnce([
          // Raw-string endsWith, exactly like the helper's Prisma `phone: { endsWith: last10 }`.
          { groupId: 'g1', phone: '+919830011252' },
          { groupId: 'g2', phone: '9999999999' },
        ])
        // 2) logins in those groups
        .mockResolvedValueOnce([
          { userId: 'login-g1', groupId: 'g1', user: { phone: '9830011252' } },   // same last-10 → operates it
          { userId: 'other-g1', groupId: 'g1', user: { phone: '9000000000' } },   // different phone → not
          { userId: 'login-g2', groupId: 'g2', user: { phone: '8888888888' } },   // different phone → not
        ]);
      await service.listUsers(clientAdmin, { search: 'SIB' });
      const loginsQuery = mockPrisma.channelPartner.findMany.mock.calls[1][0];
      expect(loginsQuery.where).toEqual({
        clientId: 'deoleo', deletedAt: null, isParent: false, userId: { not: null }, groupId: { in: ['g1', 'g2'] },
      });
      const where = mockPrisma.user.findMany.mock.calls[0][0].where;
      expect(where.OR).toHaveLength(6);
      expect(where.OR).toContainEqual({ id: { in: ['login-g1'] } });
      expect(where.clientId).toBe('deoleo');
    });

    it('OID: maps the own primary outlet code + "+N" (own extras + operable siblings), batched, tenant-scoped', async () => {
      mockPrisma.user.findMany.mockResolvedValue([
        { id: 'admin', name: 'A', phone: '9000000001', email: null, role: 'CLIENT_ADMIN', status: 'ACTIVE', salesUser: null },
        { id: 'sss', name: 'S', phone: '9000000002', email: null, role: 'SSS', status: 'ACTIVE', salesUser: null },
        { id: 'multi', name: 'M', phone: '9000000003', email: null, role: 'WHOLESALER', status: 'ACTIVE', salesUser: null },
        { id: 'grouped', name: 'G', phone: '9830011252', email: null, role: 'SSS', status: 'ACTIVE', salesUser: null },
        { id: 'nooutlet', name: 'N', phone: '9000000004', email: null, role: 'SSS', status: 'ACTIVE', salesUser: null },
      ]);
      mockPrisma.user.count.mockResolvedValue(5);
      const ol = (code: string) => ({ outletCode: code, name: `N-${code}`, clientId: 'deoleo', isActive: true });
      const ols = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ol(`${prefix}${i}`));
      mockPrisma.channelPartner.findMany
        // own partners (outlets already primary-first — the DB applies the asserted orderBy)
        .mockResolvedValueOnce([
          { userId: 'sss', groupId: null, clientId: 'deoleo', outlets: [ol('BJ10023')] },
          { userId: 'multi', groupId: null, clientId: 'deoleo', outlets: [ol('BJ20001'), ol('BJ20002'), ol('BJ20003')] },
          { userId: 'grouped', groupId: 'g1', clientId: 'deoleo', outlets: [ol('BJ30001')] },
          { userId: 'nooutlet', groupId: null, clientId: 'deoleo', outlets: [] },
        ])
        // login-less siblings of g1 (outlets already active-only — the DB applies the asserted where)
        .mockResolvedValueOnce([
          { groupId: 'g1', phone: '919830011252', clientId: 'deoleo', outlets: ols('S1-', 1) },  // same phone → operable
          { groupId: 'g1', phone: '9830011252', clientId: 'deoleo', outlets: ols('S2-', 2) },    // same phone → operable
          { groupId: 'g1', phone: '9111111111', clientId: 'deoleo', outlets: ols('S3-', 5) },    // other phone → NOT operable
          { groupId: 'g1', phone: '9830011252', clientId: 'deoleo', outlets: [] },               // no active outlet → adds 0
        ]);

      const res = await service.listUsers(clientAdmin, {});

      expect(mockPrisma.channelPartner.findMany).toHaveBeenCalledTimes(2);
      const ownArgs = mockPrisma.channelPartner.findMany.mock.calls[0][0];
      expect(ownArgs.where).toEqual({
        clientId: 'deoleo', deletedAt: null, isParent: false,
        userId: { in: ['admin', 'sss', 'multi', 'grouped', 'nooutlet'] },
      });
      expect(ownArgs.select.outlets).toEqual({
        where: { clientId: 'deoleo', deletedAt: null },
        // the client's outlet code + outlet name (+ tenant/active for the in-memory re-check) — never the row id / CP- partnerCode
        select: { outletCode: true, name: true, clientId: true, isActive: true },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      });
      const sibArgs = mockPrisma.channelPartner.findMany.mock.calls[1][0];
      expect(sibArgs.where).toEqual({ clientId: 'deoleo', deletedAt: null, isParent: false, userId: null, groupId: { in: ['g1'] } });
      expect(sibArgs.select.outlets.where).toEqual({ clientId: 'deoleo', isActive: true, deletedAt: null });
      expect(sibArgs.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);

      const byId = Object.fromEntries(res.users.map((u) => [u.id, u]));
      expect(byId.admin).toMatchObject({ outletCode: null, additionalOutletCount: 0 });
      expect(byId.sss).toMatchObject({ outletCode: 'BJ10023', additionalOutletCount: 0 });
      expect(byId.multi).toMatchObject({ outletCode: 'BJ20001', additionalOutletCount: 2 });
      expect(byId.grouped).toMatchObject({ outletCode: 'BJ30001', additionalOutletCount: 3 });
      expect(byId.nooutlet).toMatchObject({ outletCode: null, additionalOutletCount: 0 });
      // Page-size cap unchanged (default 20).
      expect(mockPrisma.user.findMany.mock.calls[0][0].take).toBe(20);
    });

    it('OID: no grouped login on the page → only ONE lookup; empty page → none', async () => {
      mockPrisma.user.findMany.mockResolvedValue([
        { id: 'p1', name: 'P', phone: '9000000005', email: null, role: 'SSS', status: 'ACTIVE', salesUser: null },
      ]);
      mockPrisma.user.count.mockResolvedValue(1);
      mockPrisma.channelPartner.findMany.mockResolvedValueOnce([
        { userId: 'p1', groupId: null, clientId: 'deoleo', outlets: [{ outletCode: 'X1', name: 'X', clientId: 'deoleo', isActive: true }] },
      ]);
      await service.listUsers(clientAdmin, {});
      expect(mockPrisma.channelPartner.findMany).toHaveBeenCalledTimes(1);

      jest.clearAllMocks();
      mockPrisma.channelPartner.findMany.mockResolvedValue([]);
      mockPrisma.user.findMany.mockResolvedValue([]);
      mockPrisma.user.count.mockResolvedValue(0);
      await service.listUsers(clientAdmin, {});
      expect(mockPrisma.channelPartner.findMany).not.toHaveBeenCalled();
    });

    it('OID: an assumed GIFSY operator\'s outlet lookups are pinned to the assumed tenant', async () => {
      const assumedBajaj: JwtPayload = { ...gifsy, clientId: 'bajaj' };
      mockPrisma.user.findMany.mockResolvedValue([
        { id: 'p1', name: 'P', phone: '9830011252', email: null, role: 'SSS', status: 'ACTIVE', salesUser: null },
      ]);
      mockPrisma.user.count.mockResolvedValue(1);
      mockPrisma.channelPartner.findMany
        .mockResolvedValueOnce([
          { userId: 'p1', groupId: 'g1', clientId: 'bajaj', outlets: [{ outletCode: 'B1', name: 'B', clientId: 'bajaj', isActive: true }] },
        ])
        .mockResolvedValueOnce([]);
      await service.listUsers(assumedBajaj, {});
      expect(mockPrisma.user.findMany.mock.calls[0][0].where.clientId).toBe('bajaj');
      for (const [args] of mockPrisma.channelPartner.findMany.mock.calls) {
        expect(args.where.clientId).toBe('bajaj');
      }
      expect(mockPrisma.channelPartner.findMany.mock.calls[0][0].select.outlets.where.clientId).toBe('bajaj');
      expect(mockPrisma.channelPartner.findMany.mock.calls[1][0].select.outlets.where.clientId).toBe('bajaj');
    });

    it('makes employees searchable by their hierarchy employeeCode', async () => {
      // The Employee Hierarchy tab fetches the full user by employeeCode ("Pune101") to open
      // the shared edit modal — so the search OR must include a SalesUser.employeeCode branch.
      const emp = {
        id: 'u9',
        phone: '9800000009',
        name: 'Asha Patel',
        email: null,
        role: 'SALES_SO',
        status: 'ACTIVE',
        salesUser: { id: 's9', employeeCode: 'Pune101', hierarchyLevelId: 'lvl1', reportingToId: null },
      };
      mockPrisma.user.findMany.mockResolvedValue([emp]);
      mockPrisma.user.count.mockResolvedValue(1);

      const res = await service.listUsers(clientAdmin, { search: 'Pune101' });

      const where = mockPrisma.user.findMany.mock.calls[0][0].where;
      expect(where.OR).toContainEqual({
        salesUser: { employeeCode: { contains: 'Pune101', mode: 'insensitive' } },
      });
      // The employeeCode is projected so the frontend can match the fetched row exactly.
      const select = mockPrisma.user.findMany.mock.calls[0][0].select;
      expect(select.salesUser.select.employeeCode).toBe(true);
      // And the matching employee is returned to the caller.
      // (+ the additive Outlet ID fields, blank for an employee — no linked ChannelPartner).
      expect(res.users).toEqual([{ ...emp, outletCode: null, additionalOutletCount: 0 }]);
    });

    it('employee-ID search (owner 2026-12-22): a lower-case PREFIX matches case-insensitively, tenant-pinned, and the count uses the same filter (pagination-safe)', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      mockPrisma.user.count.mockResolvedValue(0);

      await service.listUsers(clientAdmin, { search: 'pune1', page: 2, limit: 20 });

      const args = mockPrisma.user.findMany.mock.calls[0][0];
      // Server-side `contains` + insensitive ⇒ exact AND prefix ("pune1" finds "Pune101").
      expect(args.where.OR).toContainEqual({
        salesUser: { employeeCode: { contains: 'pune1', mode: 'insensitive' } },
      });
      // Tenant scope is the outer AND — the employee branch can never reach another tenant.
      expect(args.where.clientId).toBe(clientAdmin.clientId);
      // Server-side pagination over the SAME filter (total counts employee matches too).
      expect(args.skip).toBe(20);
      expect(mockPrisma.user.count.mock.calls[0][0].where).toBe(args.where);
    });

    it('P5-F2: a GIFSY_STAFF caller cannot enumerate operator accounts (excludes GIFSY_ADMIN/GIFSY_STAFF)', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      mockPrisma.user.count.mockResolvedValue(0);
      await service.listUsers(gifsyStaff, {});
      const where = mockPrisma.user.findMany.mock.calls[0][0].where;
      expect(where.clientId).toBe('gifsy');
      expect(where.role).toEqual({ notIn: ['GIFSY_ADMIN', 'GIFSY_STAFF'] });
    });
  });

  describe('getEmployeeByCode (Hierarchy-tab edit lookup)', () => {
    it('returns the AdminUser-shaped row for an ACTIVE employee, tenant + status scoped', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 's1', employeeCode: 'Pune101', hierarchyLevelId: 'lvl1', reportingToId: 'r1',
        user: { id: 'u1', phone: '9800000009', name: 'Asha Patel', email: null, role: 'SALES_SO', status: 'ACTIVE', createdAt: new Date() },
      });
      const res = await service.getEmployeeByCode(clientAdmin, 'Pune101');
      const where = mockPrisma.salesUser.findFirst.mock.calls.at(-1)[0].where;
      // ACTIVE employees, or VACANT positions (so a vacant position can be opened and filled).
      expect(where).toEqual({
        clientId: 'deoleo', employeeCode: 'Pune101', deletedAt: null,
        OR: [
          { user: { status: 'ACTIVE' } },
          { user: { phone: { startsWith: '__vacant__:' }, status: { not: 'ACTIVE' } } },
        ],
      });
      // Shaped like a listUsers row: user fields flattened + a salesUser sub-object.
      expect(res.user.name).toBe('Asha Patel');
      expect(res.user.salesUser).toEqual({ id: 's1', employeeCode: 'Pune101', hierarchyLevelId: 'lvl1', reportingToId: 'r1' });
    });

    it('404s when the code matches no ACTIVE or vacant employee (e.g. resigned)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      await expect(service.getEmployeeByCode(clientAdmin, 'GHOST')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rejects a blank code', async () => {
      await expect(service.getEmployeeByCode(clientAdmin, '   ')).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('getEmployeeOptions (Reports-to candidates)', () => {
    it('L2: includes VACANT positions, labelled "Vacant (code)" and flagged', async () => {
      mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([]);
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 's1', employeeCode: 'Pune001', hierarchyLevelId: 'l2', user: { name: 'Boss', phone: '9800000001', status: 'ACTIVE' } },
        { id: 's2', employeeCode: 'Pune002', hierarchyLevelId: 'l2', user: { name: '(vacant) Pune002', phone: '__vacant__:Pune002', status: 'INACTIVE' } },
      ]);
      const res = await service.getEmployeeOptions(clientAdmin);
      expect(mockPrisma.salesUser.findMany.mock.calls.at(-1)[0].where).toEqual({
        clientId: 'deoleo', deletedAt: null,
        OR: [{ isActive: true }, { user: { phone: { startsWith: '__vacant__:' }, status: { not: 'ACTIVE' } } }],
      });
      expect(res.managers).toEqual([
        { id: 's1', name: 'Boss', employeeCode: 'Pune001', hierarchyLevelId: 'l2' },
        { id: 's2', name: 'Vacant (Pune002)', employeeCode: 'Pune002', hierarchyLevelId: 'l2', vacant: true },
      ]);
    });
  });

  describe('getHierarchyConfig (live overlay so single-employee edits show)', () => {
    it('overlays live name/mobile/role/manager onto the snapshot; leaves placeholders as-is', async () => {
      mockPrisma.programSetting.findFirst.mockResolvedValue({
        settingValue: [
          { id: 'Pune101', roleCode: 'XSR', roleLabel: 'XSR', reportsToId: 'Pune001', name: 'OLD Name', mobile: '9000000000', status: 'ACTIVE', hierarchyPath: '/Pune001/Pune101/' },
          { id: 'Pune102', roleCode: 'XSR', roleLabel: 'XSR', reportsToId: 'Pune001', name: null, mobile: null, status: 'PLACEHOLDER', hierarchyPath: '/Pune001/Pune102/' },
        ],
      });
      // Only Pune101 has a live SalesUser — its fields were edited since the last upload.
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { employeeCode: 'Pune101', user: { name: 'NEW Name', phone: '9811111111' }, hierarchyLevel: { code: 'SO', name: 'Sales Officer' }, reportingTo: { employeeCode: 'Pune900' } },
      ]);

      const { employees } = await service.getHierarchyConfig(clientAdmin);
      const p101 = employees.find((e: { id: string }) => e.id === 'Pune101');
      const p102 = employees.find((e: { id: string }) => e.id === 'Pune102');

      // Live values win; the structural hierarchyPath stays from the snapshot.
      expect(p101).toMatchObject({
        name: 'NEW Name', mobile: '9811111111', roleCode: 'SO', roleLabel: 'Sales Officer',
        reportsToId: 'Pune900', hierarchyPath: '/Pune001/Pune101/',
      });
      // Placeholder (no live SalesUser) is untouched.
      expect(p102).toMatchObject({ id: 'Pune102', name: null, status: 'PLACEHOLDER' });
    });

    it('a position vacated from the Edit dialog shows as PLACEHOLDER with no name/mobile; a filled one shows ACTIVE', async () => {
      mockPrisma.programSetting.findFirst.mockResolvedValue({
        settingValue: [
          { id: 'Pune101', roleCode: 'XSR', reportsToId: 'Pune001', name: 'Ravi', mobile: '9811111111', status: 'ACTIVE' },
          { id: 'Pune102', roleCode: 'XSR', reportsToId: 'Pune001', name: null, mobile: null, status: 'PLACEHOLDER' },
        ],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        // Pune101 was vacated via the edit dialog (synthetic phone, INACTIVE).
        { employeeCode: 'Pune101', user: { name: '(vacant) Pune101', phone: '__vacant__:Pune101', status: 'INACTIVE' }, hierarchyLevel: { code: 'XSR', name: 'XSR' }, reportingTo: { employeeCode: 'Pune001' } },
        // Pune102 was filled via the edit dialog.
        { employeeCode: 'Pune102', user: { name: 'Asha New', phone: '9833333333', status: 'ACTIVE' }, hierarchyLevel: { code: 'XSR', name: 'XSR' }, reportingTo: { employeeCode: 'Pune001' } },
      ]);
      const { employees } = await service.getHierarchyConfig(clientAdmin);
      expect(employees.find((e: { id: string }) => e.id === 'Pune101')).toMatchObject({
        name: null, mobile: null, status: 'PLACEHOLDER', reportsToId: 'Pune001',
      });
      expect(employees.find((e: { id: string }) => e.id === 'Pune102')).toMatchObject({
        name: 'Asha New', mobile: '9833333333', status: 'ACTIVE',
      });
    });

    it('vacant logins (2026-12-22): a still-ACTIVE login with the synthetic phone (pre-fix upload) shows a BLANK mobile — never "__vacant__:"', async () => {
      mockPrisma.programSetting.findFirst.mockResolvedValue({
        settingValue: [{ id: 'SO9', roleCode: 'SO', reportsToId: 'ASM1', name: 'Vacant', mobile: null, status: 'ACTIVE' }],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { employeeCode: 'SO9', user: { name: 'Vacant', phone: '__vacant__:SO9', status: 'ACTIVE' }, hierarchyLevel: { code: 'SO', name: 'SO' }, reportingTo: { employeeCode: 'ASM1' } },
      ]);
      const { employees } = await service.getHierarchyConfig(clientAdmin);
      expect(employees[0]).toMatchObject({ id: 'SO9', name: 'Vacant', mobile: null, reportsToId: 'ASM1' });
      expect(JSON.stringify(employees)).not.toContain('__vacant__');
    });

    it('returns the empty snapshot without a relational read', async () => {
      mockPrisma.programSetting.findFirst.mockResolvedValue(null);
      mockPrisma.salesUser.findMany.mockClear();
      const { employees } = await service.getHierarchyConfig(clientAdmin);
      expect(employees).toEqual([]);
      expect(mockPrisma.salesUser.findMany).not.toHaveBeenCalled();
    });
  });

  describe('updateEmployee — role-change outlet/team guard (Option A: pencil matches bulk)', () => {
    beforeEach(() => {
      // Target employee (a field rep) at level lvl1, being changed to lvl2 (a role change).
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 's1', clientId: 'deoleo', hierarchyLevelId: 'lvl1',
        user: { id: 'u1', clientId: 'deoleo', role: 'SALES_ISR', status: 'ACTIVE', phone: '9900000041', email: null, name: 'Ravi' },
      });
      mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue({ id: 'lvl2', code: 'SO' });
    });

    it('BLOCKS a level change when the employee has outlets assigned', async () => {
      mockPrisma.salesUserAssignment.count.mockResolvedValue(3);
      mockPrisma.salesUser.count.mockResolvedValue(0);
      await expect(
        service.updateEmployee(clientAdmin, 's1', { hierarchyLevelId: 'lvl2' } as never),
      ).rejects.toThrow(/outlets assigned/i);
    });

    it('BLOCKS a level change when the employee has team members reporting to them', async () => {
      mockPrisma.salesUserAssignment.count.mockResolvedValue(0);
      mockPrisma.salesUser.count.mockResolvedValue(2);
      await expect(
        service.updateEmployee(clientAdmin, 's1', { hierarchyLevelId: 'lvl2' } as never),
      ).rejects.toThrow(/team members/i);
    });

    it('does NOT run the outlet/team guard when the level is unchanged (pure manager change is allowed)', async () => {
      mockPrisma.salesUserAssignment.count.mockClear();
      mockPrisma.salesUser.count.mockClear();
      // No hierarchyLevelId in the dto → levelChanged is false → the guard is never reached.
      // (The reporting-to path is exercised by other flows; here we only assert the guard is
      // skipped, so we don't need the full transaction mock — a throw would fail this test.)
      await service
        .updateEmployee(clientAdmin, 's1', { reportingToId: null } as never)
        .catch(() => undefined);
      expect(mockPrisma.salesUserAssignment.count).not.toHaveBeenCalled();
    });
  });

  describe('createUser', () => {
    it('rejects a duplicate phone within the tenant', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({ id: 'dup' });
      await expect(
        service.createUser(clientAdmin, { phone: '9000000000', name: 'A', role: 'SALES_SO' as never }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('scopes the phone-existence check to ACTIVE holders only (a freed number is reusable)', async () => {
      // Only an ACTIVE user reserves the number, so the pre-check must carry status:'ACTIVE'.
      mockPrisma.user.findFirst.mockResolvedValue(null); // no ACTIVE holder
      mockPrisma.user.create.mockResolvedValue({ id: 'u1' });
      await service.createUser(clientAdmin, { phone: '9000000000', name: 'A', role: 'SALES_SO' as never });
      expect(mockPrisma.user.findFirst.mock.calls[0][0].where).toEqual({
        phone: '9000000000',
        clientId: 'deoleo',
        status: 'ACTIVE',
      });
    });

    it('does NOT collide when the only holder of the phone is INACTIVE (create proceeds)', async () => {
      // An INACTIVE holder no longer matches the ACTIVE-scoped pre-check → the DB returns null,
      // so the create goes through (the freed number is reused).
      mockPrisma.user.findFirst.mockResolvedValue(null);
      mockPrisma.user.create.mockResolvedValue({ id: 'u1' });
      await expect(
        service.createUser(clientAdmin, { phone: '9000000000', name: 'A', role: 'SALES_SO' as never }),
      ).resolves.toBeDefined();
      expect(mockPrisma.user.create).toHaveBeenCalled();
    });

    it('maps a racing active-phone P2002 on create to a clean 400 (not a 500)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null); // pre-check sees no ACTIVE holder
      mockPrisma.user.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('unique', {
          code: 'P2002',
          clientVersion: 'test',
          meta: { target: 'users_clientId_phone_active_key' },
        }),
      );
      await expect(
        service.createUser(clientAdmin, { phone: '9000000000', name: 'A', role: 'SALES_SO' as never }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a duplicate email within the tenant (clean 400, not a P2002 → 500)', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce(null)          // phone free
        .mockResolvedValueOnce({ id: 'dup' }); // email taken
      await expect(
        service.createUser(clientAdmin, {
          phone: '9000000000', name: 'A', role: 'SALES_SO' as never, email: 'taken@deoleo.com',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it('creates the user scoped to clientId and writes an audit log', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      mockPrisma.user.create.mockResolvedValue({ id: 'u1' });
      await service.createUser(clientAdmin, { phone: '9000000000', name: 'A', role: 'SALES_SO' as never });
      expect(mockPrisma.user.create.mock.calls[0][0].data.clientId).toBe('deoleo');
      expect(mockPrisma.auditLog.create).toHaveBeenCalled();
    });

    // ── GLB-4 role-assignment guard ───────────────────────────────────────────
    it('GLB-4: CLIENT_ADMIN cannot create a GIFSY_ADMIN (privilege escalation)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null); // no duplicate
      await expect(
        service.createUser(clientAdmin, { phone: '9000000001', name: 'Evil', role: 'GIFSY_ADMIN' as never }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it('GLB-4: CLIENT_ADMIN cannot create another CLIENT_ADMIN', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      await expect(
        service.createUser(clientAdmin, { phone: '9000000002', name: 'Evil2', role: 'CLIENT_ADMIN' as never }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it('GLB-4: MIS_USER cannot create a GIFSY_ADMIN', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      await expect(
        service.createUser(misUser, { phone: '9000000003', name: 'Evil3', role: 'GIFSY_ADMIN' as never }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('GLB-4: GIFSY_ADMIN can freely create a CLIENT_ADMIN', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      mockPrisma.user.create.mockResolvedValue({ id: 'u2' });
      await expect(
        service.createUser(gifsy, { phone: '9000000004', name: 'LegitAdmin', role: 'CLIENT_ADMIN' as never }),
      ).resolves.toBeDefined();
    });

    it('GLB-4: CLIENT_ADMIN can create an in-tenant operational role (SALES_SO)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      mockPrisma.user.create.mockResolvedValue({ id: 'u3' });
      await expect(
        service.createUser(clientAdmin, { phone: '9000000005', name: 'Field', role: 'SALES_SO' as never }),
      ).resolves.toBeDefined();
    });

    // ── GIFSY-operator-in-tenant footgun: a GIFSY_ADMIN may only be MINTED from the
    //    platform (gifsy) context, never from an assumed tenant context ────────────
    it('platform GIFSY_ADMIN (clientId gifsy) CAN create a GIFSY_ADMIN', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      mockPrisma.user.create.mockResolvedValue({ id: 'u4' });
      await expect(
        service.createUser(gifsyHome, { phone: '9000000006', name: 'PlatformAdmin', role: 'GIFSY_ADMIN' as never }),
      ).resolves.toBeDefined();
    });

    it('GIFSY_ADMIN assumed into a tenant CANNOT create a GIFSY_ADMIN (mis-scoped-operator footgun)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null); // no duplicate
      await expect(
        service.createUser(gifsy, { phone: '9000000007', name: 'MisScoped', role: 'GIFSY_ADMIN' as never }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it('GIFSY_ADMIN assumed into a tenant CAN still create a CLIENT_ADMIN (legit tenant-admin minting)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      mockPrisma.user.create.mockResolvedValue({ id: 'u5' });
      await expect(
        service.createUser(gifsy, { phone: '9000000008', name: 'TenantAdmin', role: 'CLIENT_ADMIN' as never }),
      ).resolves.toBeDefined();
    });
  });

  describe('getUser', () => {
    it('throws NotFound when the user is outside the tenant', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      await expect(service.getUser(clientAdmin, 'u1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('queries with the tenant clientId', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({ id: 'u1' });
      await service.getUser(clientAdmin, 'u1');
      expect(mockPrisma.user.findFirst.mock.calls[0][0].where).toEqual({ id: 'u1', clientId: 'deoleo' });
    });

    it('P5-F2: a GIFSY_STAFF caller cannot read an operator account (NotFound), but can read a non-operator', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'owner', role: 'GIFSY_ADMIN' });
      await expect(service.getUser(gifsyStaff, 'owner')).rejects.toBeInstanceOf(NotFoundException);
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'u9', role: 'SALES_SO' });
      await expect(service.getUser(gifsyStaff, 'u9')).resolves.toBeDefined();
    });
  });

  describe('updateUser', () => {
    it('throws NotFound for a user outside the tenant', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce(null);
      await expect(service.updateUser(clientAdmin, 'u1', { name: 'X' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('throws Conflict when the new phone clashes with another user', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u1', phone: '1111111111' }) // target
        .mockResolvedValueOnce({ id: 'other' }); // clash
      await expect(
        service.updateUser(clientAdmin, 'u1', { phone: '2222222222' }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('throws Conflict when the new email clashes with another user (clean 409, not P2002 → 500)', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u1', phone: '1111111111', email: 'old@deoleo.com' }) // target
        .mockResolvedValueOnce({ id: 'other' }); // email clash
      await expect(
        service.updateUser(clientAdmin, 'u1', { email: 'taken@deoleo.com' }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('revokes all sessions for the user when the phone changes', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u1', phone: '1111111111' }) // target
        .mockResolvedValueOnce(null)                               // no clash
        .mockResolvedValueOnce({ id: 'u1', phone: '2222222222' }); // re-fetch after updateMany
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 2 });

      await service.updateUser(clientAdmin, 'u1', { phone: '2222222222' });

      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it('does NOT revoke sessions when the phone is unchanged', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u1', phone: '1111111111' })  // target
        .mockResolvedValueOnce({ id: 'u1', phone: '1111111111' }); // re-fetch after updateMany
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await service.updateUser(clientAdmin, 'u1', { name: 'New Name' });
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
    });

    // ── P4 Finding A — operator-row target guard (owner-takeover block) ────────
    it('P4-GUARD: a GIFSY_STAFF cannot edit a GIFSY_ADMIN target (blocks owner phone-swap takeover)', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'owner', role: 'GIFSY_ADMIN', phone: '9830011252' });
      await expect(
        // Status-only body (a phone body is now refused even earlier — staff status-only rule), so this
        // still proves the OPERATOR-row guard fires on the owner target.
        service.updateUser(gifsyStaff, 'owner', { status: 'INACTIVE' } as never),
      ).rejects.toBeInstanceOf(ForbiddenException);
      // Guard fires before any write.
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
    });

    it('P4-GUARD: a GIFSY_STAFF cannot edit another GIFSY_STAFF target', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'st2', role: 'GIFSY_STAFF', phone: '9800000002' });
      await expect(
        service.updateUser(gifsyStaff, 'st2', { status: 'INACTIVE' } as never),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('P4-GUARD: the GIFSY_ADMIN owner CAN edit an operator target (guard exempts the owner)', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'st2', role: 'GIFSY_STAFF', phone: '9800000002' }) // target
        .mockResolvedValueOnce({ id: 'st2', name: 'Renamed' });                          // re-fetch
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await expect(service.updateUser(gifsyHome, 'st2', { name: 'Renamed' })).resolves.toBeDefined();
      expect(mockPrisma.user.updateMany).toHaveBeenCalled();
    });

    // ── P4 Finding B — deactivate / role-change revoke sessions (staff-panel parity) ──
    it('P4-REVOKE: deactivation revokes sessions via this generic admin path', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u3', phone: '1111111111', role: 'MIS_USER', status: 'ACTIVE' }) // target
        .mockResolvedValueOnce({ id: 'u3', status: 'INACTIVE' });                                      // re-fetch
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 3 });
      await service.updateUser(clientAdmin, 'u3', { status: 'INACTIVE' as never });
      // Session sweep fired (stamp-before-sweep via revokeAllSessionsForUser).
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'u3' },
        data: { sessionsInvalidBefore: expect.any(Date) },
      });
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u3', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it('P4-REVOKE: a role change revokes sessions (a demoted token must not survive)', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u4', phone: '1111111111', role: 'SALES_ISR' }) // target
        .mockResolvedValueOnce({ id: 'u4', role: 'MIS_USER' });                        // re-fetch
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 1 });
      await service.updateUser(gifsyHome, 'u4', { role: 'MIS_USER' as never });
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u4', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    // ── GLB-4 role-assignment guard via updateUser ────────────────────────────
    it('GLB-4: CLIENT_ADMIN cannot escalate a user to GIFSY_ADMIN via updateUser', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'u1', phone: '1111111111' });
      await expect(
        service.updateUser(clientAdmin, 'u1', { role: 'GIFSY_ADMIN' as never }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      // updateMany must NOT be called — the guard fires before any write
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('GLB-4: CLIENT_ADMIN cannot escalate a user to CLIENT_ADMIN via updateUser', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'u1', phone: '1111111111' });
      await expect(
        service.updateUser(clientAdmin, 'u1', { role: 'CLIENT_ADMIN' as never }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('GLB-4: a PLATFORM-context GIFSY_ADMIN CAN set role to GIFSY_ADMIN via updateUser', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u1', phone: '1111111111' })  // target
        .mockResolvedValueOnce({ id: 'u1', role: 'GIFSY_ADMIN' }); // re-fetch
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await expect(
        service.updateUser(gifsyHome, 'u1', { role: 'GIFSY_ADMIN' as never }),
      ).resolves.toBeDefined();
      expect(mockPrisma.user.updateMany).toHaveBeenCalled();
    });

    it('footgun: a TENANT-assumed GIFSY_ADMIN CANNOT promote a user to GIFSY_ADMIN via updateUser', async () => {
      // gifsy fixture has clientId:'deoleo' (assumed into a tenant) → the mis-scoped-operator
      // guard blocks GIFSY_ADMIN role assignment on the update path too, before any write.
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'u1', phone: '1111111111' });
      await expect(
        service.updateUser(gifsy, 'u1', { role: 'GIFSY_ADMIN' as never }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('GLB-4: GIFSY_ADMIN CAN set role to CLIENT_ADMIN via updateUser', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u1', phone: '1111111111' })   // target
        .mockResolvedValueOnce({ id: 'u1', role: 'CLIENT_ADMIN' }); // re-fetch
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await expect(
        service.updateUser(gifsy, 'u1', { role: 'CLIENT_ADMIN' as never }),
      ).resolves.toBeDefined();
      expect(mockPrisma.user.updateMany).toHaveBeenCalled();
    });

    it('GLB-4: CLIENT_ADMIN updating only non-role fields (name) still succeeds', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u1', phone: '1111111111' })  // target
        .mockResolvedValueOnce({ id: 'u1', name: 'New Name' });    // re-fetch
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      const result = await service.updateUser(clientAdmin, 'u1', { name: 'New Name' });
      expect(result).toBeDefined();
      expect(mockPrisma.user.updateMany).toHaveBeenCalled();
    });

    // ── Self-deactivate + last-active-admin guards ────────────────────────────
    it('DEACT-1: deactivating your OWN account throws BadRequest (before any write)', async () => {
      // target is the caller themselves (id === user.sub)
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'ca1', phone: '1111111111', role: 'CLIENT_ADMIN' });
      await expect(
        service.updateUser(clientAdmin, 'ca1', { status: 'INACTIVE' as never }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('DEACT-2: deactivating the LAST active admin (count <= 1) throws BadRequest', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'u2', phone: '1111111111', role: 'CLIENT_ADMIN' });
      mockPrisma.user.count.mockResolvedValueOnce(1); // only one active admin remains
      await expect(
        service.updateUser(clientAdmin, 'u2', { status: 'INACTIVE' as never }),
      ).rejects.toBeInstanceOf(BadRequestException);
      // the count must be tenant-scoped over admin roles
      const where = mockPrisma.user.count.mock.calls[0][0].where;
      expect(where).toEqual({
        clientId: 'deoleo',
        status: 'ACTIVE',
        role: { in: ['GIFSY_ADMIN', 'CLIENT_ADMIN'] },
      });
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('DEACT-3: deactivating a NON-last admin (count > 1) succeeds', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u2', phone: '1111111111', role: 'CLIENT_ADMIN' }) // target
        .mockResolvedValueOnce({ id: 'u2', status: 'INACTIVE' });                        // re-fetch
      mockPrisma.user.count.mockResolvedValueOnce(2); // more than one active admin
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await expect(
        service.updateUser(clientAdmin, 'u2', { status: 'INACTIVE' as never }),
      ).resolves.toBeDefined();
      expect(mockPrisma.user.updateMany).toHaveBeenCalled();
    });

    it('DEACT-4: deactivating a NON-admin (MIS_USER) succeeds and skips the admin count', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u3', phone: '1111111111', role: 'MIS_USER' }) // target
        .mockResolvedValueOnce({ id: 'u3', status: 'INACTIVE' });                    // re-fetch
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await expect(
        service.updateUser(clientAdmin, 'u3', { status: 'INACTIVE' as never }),
      ).resolves.toBeDefined();
      // the last-admin count must NOT run for a non-admin target
      expect(mockPrisma.user.count).not.toHaveBeenCalled();
      expect(mockPrisma.user.updateMany).toHaveBeenCalled();
    });

    it('DEACT-5: reactivating (status ACTIVE) is never blocked by the deactivation guards', async () => {
      // target is the caller AND the only admin — but status is ACTIVE, so the self-deactivate
      // and last-admin guards never fire. The ONLY count on this path is the reactivation phone
      // re-check (see REACT-*), not the last-admin count — assert its shape to prove that.
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'ca1', phone: '1111111111', role: 'CLIENT_ADMIN', status: 'INACTIVE' }) // target (self)
        .mockResolvedValueOnce({ id: 'ca1', status: 'ACTIVE' });                                              // re-fetch
      mockPrisma.user.count.mockResolvedValueOnce(0); // no other ACTIVE holder of the phone
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await expect(
        service.updateUser(clientAdmin, 'ca1', { status: 'ACTIVE' as never }),
      ).resolves.toBeDefined();
      // The single count is the phone re-check (no role / in-roles filter → not the last-admin guard).
      expect(mockPrisma.user.count).toHaveBeenCalledTimes(1);
      expect(mockPrisma.user.count.mock.calls[0][0].where).toEqual({
        clientId: 'deoleo',
        phone: '1111111111',
        status: 'ACTIVE',
        id: { not: 'ca1' },
      });
      expect(mockPrisma.user.updateMany).toHaveBeenCalled();
    });

    it('DEACT-6: SUSPEND-ing your OWN account is ALSO blocked (guard covers non-ACTIVE, not just INACTIVE)', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'ca1', phone: '1111111111', role: 'CLIENT_ADMIN' });
      await expect(
        service.updateUser(clientAdmin, 'ca1', { status: 'SUSPENDED' as never }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('DEACT-7: SUSPEND-ing the LAST active admin is ALSO blocked (no bypass via SUSPENDED)', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'u2', phone: '1111111111', role: 'CLIENT_ADMIN' });
      mockPrisma.user.count.mockResolvedValueOnce(1);
      await expect(
        service.updateUser(clientAdmin, 'u2', { status: 'SUSPENDED' as never }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    // ── Phone freed on deactivation: ACTIVE-scoped clash guard + reactivation re-check ──────────
    it('PHONE-1: the phone-clash guard collides only with an ACTIVE holder (freed numbers reusable)', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u1', phone: '1111111111', status: 'ACTIVE' }) // target
        .mockResolvedValueOnce(null)                                                 // no ACTIVE clash
        .mockResolvedValueOnce({ id: 'u1', phone: '2222222222' });                   // re-fetch
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await service.updateUser(clientAdmin, 'u1', { phone: '2222222222' });
      // The clash lookup (2nd findFirst) must be scoped to ACTIVE holders, excluding self.
      expect(mockPrisma.user.findFirst.mock.calls[1][0].where).toEqual({
        phone: '2222222222',
        clientId: 'deoleo',
        status: 'ACTIVE',
        id: { not: 'u1' },
      });
    });

    it('L1: reactivating a vacant position\'s (synthetic-phone) login is refused with a pointer to "Fill vacant position"', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({
        id: 'u1', phone: '__vacant__:Pune101', role: 'SALES_SO', status: 'INACTIVE',
      });
      const err = await service.updateUser(clientAdmin, 'u1', { status: 'ACTIVE' as never }).catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toMatch(/vacant position and cannot be reactivated.*Fill vacant position.*Employee Hierarchy/);
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('REACT-1: reactivation is BLOCKED when the phone is held by another ACTIVE user', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({
        id: 'u1', phone: '1111111111', role: 'MIS_USER', status: 'INACTIVE',
      }); // target (currently inactive)
      mockPrisma.user.count.mockResolvedValueOnce(1); // an ACTIVE user now holds the phone
      const err = await service
        .updateUser(clientAdmin, 'u1', { status: 'ACTIVE' as never })
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toBe(
        'This phone number is already in use by another active user. Change the phone number before reactivating this account.',
      );
      // The re-check counts ACTIVE holders of the reclaimed phone, excluding self.
      expect(mockPrisma.user.count.mock.calls[0][0].where).toEqual({
        clientId: 'deoleo',
        phone: '1111111111',
        status: 'ACTIVE',
        id: { not: 'u1' },
      });
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('REACT-2: reactivation is ALLOWED when no other ACTIVE user holds the phone, and clears deletedAt', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u1', phone: '1111111111', role: 'MIS_USER', status: 'INACTIVE' }) // target
        .mockResolvedValueOnce({ id: 'u1', status: 'ACTIVE' });                                          // re-fetch
      mockPrisma.user.count.mockResolvedValueOnce(0); // no ACTIVE holder → free to reclaim
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await service.updateUser(clientAdmin, 'u1', { status: 'ACTIVE' as never });
      const data = mockPrisma.user.updateMany.mock.calls[0][0].data;
      expect(data.status).toBe('ACTIVE');
      // A soft-deleted account is fully restored — deletedAt cleared on reactivation.
      expect(data.deletedAt).toBeNull();
    });

    it('REACT-3: a plain deactivation (INACTIVE) never sets deletedAt and skips the reactivation count', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ id: 'u3', phone: '1111111111', role: 'MIS_USER', status: 'ACTIVE' }) // target
        .mockResolvedValueOnce({ id: 'u3', status: 'INACTIVE' });                                      // re-fetch
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await service.updateUser(clientAdmin, 'u3', { status: 'INACTIVE' as never });
      const data = mockPrisma.user.updateMany.mock.calls[0][0].data;
      expect(data.status).toBe('INACTIVE');
      expect('deletedAt' in data).toBe(false); // deleteUser owns deletedAt — deactivate never touches it
      // No count call at all: non-admin target skips last-admin guard, and it's not a reactivation.
      expect(mockPrisma.user.count).not.toHaveBeenCalled();
    });

    it('REACT-4: a P2002 race on the phone index surfaces the clean reactivation error, not a 500', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({
        id: 'u1', phone: '1111111111', role: 'MIS_USER', status: 'INACTIVE',
      }); // target
      mockPrisma.user.count.mockResolvedValueOnce(0); // pre-check passes, but a racer grabs it first
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: 'users_clientId_phone_active_key' },
      });
      mockPrisma.user.updateMany.mockRejectedValueOnce(p2002);
      const err = await service
        .updateUser(clientAdmin, 'u1', { status: 'ACTIVE' as never })
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toBe(
        'This phone number is already in use by another active user. Change the phone number before reactivating this account.',
      );
    });

    it('REACT-5: an unrelated P2002 (different index) is NOT swallowed — it re-throws', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({
        id: 'u1', phone: '1111111111', role: 'MIS_USER', status: 'INACTIVE',
      }); // target
      mockPrisma.user.count.mockResolvedValueOnce(0);
      const emailClash = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: 'users_clientId_email_key' },
      });
      mockPrisma.user.updateMany.mockRejectedValueOnce(emailClash);
      const err = await service
        .updateUser(clientAdmin, 'u1', { status: 'ACTIVE' as never })
        .catch((e) => e);
      // Not remapped to the phone message — the original Prisma error propagates.
      expect(err).toBe(emailClash);
    });
  });

  describe('deleteUser', () => {
    it('prevents deleting your own account', async () => {
      await expect(service.deleteUser(gifsy, 'admin1')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('soft-deletes (status INACTIVE + deletedAt) and audits', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({ id: 'u1' });
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await service.deleteUser(gifsy, 'u1');
      const call = mockPrisma.user.updateMany.mock.calls[0][0];
      expect(call.data.status).toBe('INACTIVE');
      expect(call.data.deletedAt).toBeInstanceOf(Date);
      // Confirm the write is scoped to both id AND clientId (defense-in-depth)
      expect(call.where).toEqual({ id: 'u1', clientId: 'deoleo' });
      expect(mockPrisma.auditLog.create).toHaveBeenCalled();
    });

    it('P4-REVOKE: soft-delete revokes the target\'s sessions (deleted user must not keep renewing)', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({ id: 'u1' });
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 2 });
      await service.deleteUser(gifsy, 'u1');
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it('P4-GUARD: a GIFSY_STAFF cannot delete an operator account even with users:delete', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({ id: 'owner', role: 'GIFSY_ADMIN' });
      await expect(service.deleteUser(gifsyStaff, 'owner')).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });
  });

  // ── Owner rule 2026-12-23 (⚠️ platform-wide, approved after two audits): a GIFSY_STAFF may only
  //    DEACTIVATE / REACTIVATE + REVOKE SESSIONS — never edit, never create, never touch a client admin / vendor. ──
  describe('GIFSY_STAFF: status-only + protected targets', () => {
    // A staff member ASSUMED into a tenant (clientId = the tenant) — the only way staff reach client users.
    const staffAssumed: JwtPayload = { sub: 'st1', role: 'GIFSY_STAFF' as never, clientId: 'deoleo', phone: '', name: '', gifsyRoleId: 'role1' } as JwtPayload;
    const CA = { id: 'ca9', role: 'CLIENT_ADMIN', phone: '9830011252', email: null, status: 'ACTIVE' };
    const VENDOR = { id: 'v9', role: 'VENDOR', phone: '9830011253', email: null, status: 'ACTIVE' };
    const MIS = { id: 'mis9', role: 'MIS_USER', phone: '9900000041', email: null, status: 'ACTIVE' };
    const SALES = { id: 'sr9', role: 'SALES_ISR', phone: '9900000051', email: null, status: 'ACTIVE' };
    const OUTLET = { id: 'p9', role: 'SSS', phone: '9900000061', email: null, status: 'ACTIVE' };
    const STATUS_ONLY = 'Gifsy staff can only deactivate or reactivate users.';
    const CHANGED = 'This user changed while you were saving — reload and try again.';
    const STAFF_PIN = { role: { notIn: ['CLIENT_ADMIN', 'VENDOR', 'GIFSY_ADMIN', 'GIFSY_STAFF'] } };

    // Every target role × every non-status field: refused BEFORE any read or write (so no mock is queued).
    const TARGET_ROLES = ['MIS_USER', 'SALES_ISR', 'SSS', 'WHOLESALER', 'SUB_STOCKIST', 'CLIENT_ADMIN', 'VENDOR', 'GIFSY_ADMIN', 'GIFSY_STAFF', 'ZONAL_ADMIN'];
    const EDITS: [string, Record<string, unknown>][] = [
      ['phone', { phone: '9999999999' }],
      ['role', { role: 'MIS_USER' }],
      ['name', { name: 'Renamed' }],
      ['email', { email: 'x@deoleo.com' }],
      ['email cleared', { email: null }],
      ['phone + status', { phone: '9999999999', status: 'INACTIVE' }],
    ];
    it.each(TARGET_ROLES.flatMap((r) => EDITS.map(([label, dto]) => [r, label, dto] as const)))(
      'a %s target: staff PATCH with %s → 403 status-only, nothing read or written',
      async (_role, _label, dto) => {
        await expect(service.updateUser(staffAssumed, 'any', dto as never)).rejects.toThrow(new ForbiddenException(STATUS_ONLY));
        expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
        expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
        expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['an empty body', {}],
      ['SUSPENDED', { status: 'SUSPENDED' }],
      ['PENDING_VERIFICATION', { status: 'PENDING_VERIFICATION' }],
    ])('staff PATCH with %s → 403 (only ACTIVE / INACTIVE)', async (_l, dto) => {
      await expect(service.updateUser(staffAssumed, 'mis9', dto as never)).rejects.toThrow(new ForbiddenException(STATUS_ONLY));
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      ['MIS_USER', MIS],
      ['a sales user', SALES],
      ['an outlet login', OUTLET],
    ])('staff CAN deactivate %s (status-only) — write is role-pinned, sessions swept', async (_label, target) => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce(target)                          // target
        .mockResolvedValueOnce({ ...target, status: 'INACTIVE' }); // re-fetch
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await expect(service.updateUser(staffAssumed, target.id, { status: 'INACTIVE' } as never)).resolves.toBeDefined();
      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
        // role-pinned AND pinned to the status the transition rule was checked against (ACTIVE)
        where: { id: target.id, clientId: 'deoleo', ...STAFF_PIN, status: 'ACTIVE' },
        data: expect.objectContaining({ status: 'INACTIVE' }),
      });
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId: target.id, revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it('staff CAN reactivate an inactive MIS user (status ACTIVE)', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ ...MIS, status: 'INACTIVE' })
        .mockResolvedValueOnce({ ...MIS, status: 'ACTIVE' });
      mockPrisma.user.count.mockResolvedValueOnce(0); // reactivation phone check: no other ACTIVE holder
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await expect(service.updateUser(staffAssumed, 'mis9', { status: 'ACTIVE' } as never)).resolves.toBeDefined();
      expect(mockPrisma.user.updateMany.mock.calls[0][0].data.status).toBe('ACTIVE');
    });

    // ── Staff status transitions (owner 2026-12-24): ONLY ACTIVE → INACTIVE and INACTIVE → ACTIVE ──
    it.each([
      ['PENDING_VERIFICATION', 'ACTIVE', 'Gifsy staff can only reactivate deactivated users.'],
      ['SUSPENDED', 'ACTIVE', 'Gifsy staff can only reactivate deactivated users.'],
      ['ACTIVE', 'ACTIVE', 'Gifsy staff can only reactivate deactivated users.'],
      ['PENDING_VERIFICATION', 'INACTIVE', 'Gifsy staff can only deactivate active users.'],
      ['SUSPENDED', 'INACTIVE', 'Gifsy staff can only deactivate active users.'],
      ['INACTIVE', 'INACTIVE', 'Gifsy staff can only deactivate active users.'],
    ])('staff %s → %s is refused (403) — never activates a pending / suspended login, nothing written', async (from, to, msg) => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ ...OUTLET, status: from });
      await expect(service.updateUser(staffAssumed, 'p9', { status: to } as never)).rejects.toThrow(new ForbiddenException(msg));
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
    });

    it('staff reactivation write is pinned to status INACTIVE (a concurrent status change → 409)', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ ...MIS, status: 'INACTIVE' });
      mockPrisma.user.count.mockResolvedValueOnce(0);
      mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 0 }); // e.g. moved to PENDING meanwhile
      await expect(service.updateUser(staffAssumed, 'mis9', { status: 'ACTIVE' } as never)).rejects.toThrow(new ConflictException(CHANGED));
      expect(mockPrisma.user.updateMany.mock.calls[0][0].where).toEqual({ id: 'mis9', clientId: 'deoleo', ...STAFF_PIN, status: 'INACTIVE' });
    });

    it('GIFSY_ADMIN may still activate a PENDING_VERIFICATION login (unchanged)', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ ...OUTLET, status: 'PENDING_VERIFICATION' })
        .mockResolvedValueOnce({ ...OUTLET, status: 'ACTIVE' });
      mockPrisma.user.count.mockResolvedValueOnce(0);
      mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 1 });
      await expect(service.updateUser(gifsy, 'p9', { status: 'ACTIVE' } as never)).resolves.toBeDefined();
      expect(mockPrisma.user.updateMany.mock.calls[0][0].where).toEqual({ id: 'p9', clientId: 'deoleo' });
    });

    // ── Response hygiene (staging check 2026-12-24): never passwordHash / fcmToken / sessionsInvalidBefore ──
    it('getUser / updateUser / createUser read with the explicit safe select (no secret columns)', async () => {
      const assertSafe = (select: Record<string, unknown>) => {
        expect(select).toBeDefined();
        for (const k of ['passwordHash', 'fcmToken', 'sessionsInvalidBefore']) expect(select).not.toHaveProperty(k);
        expect(select).toMatchObject({ id: true, phone: true, name: true, role: true, status: true });
      };
      // getUser
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'mis9', role: 'MIS_USER' });
      await service.getUser(clientAdmin, 'mis9');
      const getArgs = mockPrisma.user.findFirst.mock.calls[0][0];
      expect(getArgs.include).toBeUndefined();
      assertSafe(getArgs.select);
      expect(getArgs.select).toMatchObject({ channelPartner: true, salesUser: true });
      // updateUser — the re-fetch that is returned
      mockPrisma.user.findFirst
        .mockResolvedValueOnce({ ...MIS })
        .mockResolvedValueOnce({ id: 'mis9' });
      mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 1 });
      await service.updateUser(clientAdmin, 'mis9', { name: 'New' });
      assertSafe(mockPrisma.user.findFirst.mock.calls[2][0].select);
      // createUser
      mockPrisma.user.findFirst.mockResolvedValueOnce(null);
      mockPrisma.user.create.mockResolvedValueOnce({ id: 'n1' });
      await service.createUser(clientAdmin, { name: 'X', phone: '9123456780', role: 'MIS_USER' as never });
      assertSafe(mockPrisma.user.create.mock.calls[0][0].select);
    });

    it('staff reactivation still honours the phone check (another ACTIVE holder → 400)', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ ...MIS, status: 'INACTIVE' });
      mockPrisma.user.count.mockResolvedValueOnce(1);
      await expect(service.updateUser(staffAssumed, 'mis9', { status: 'ACTIVE' } as never)).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      ['CLIENT_ADMIN', CA, 'Client admin accounts can only be changed by the Gifsy owner.'],
      ['VENDOR', VENDOR, 'Vendor accounts can only be changed by the Gifsy owner.'],
      ['GIFSY_ADMIN', { id: 'own', role: 'GIFSY_ADMIN', phone: '9', status: 'ACTIVE' }, 'Operator accounts can only be managed by the platform owner.'],
      ['GIFSY_STAFF', { id: 'st2', role: 'GIFSY_STAFF', phone: '9', status: 'ACTIVE' }, 'Operator accounts can only be managed by the platform owner.'],
    ])('staff status-only PATCH on a %s target → 403, nothing written', async (_l, target, msg) => {
      mockPrisma.user.findFirst.mockResolvedValueOnce(target);
      await expect(service.updateUser(staffAssumed, target.id, { status: 'INACTIVE' } as never)).rejects.toThrow(new ForbiddenException(msg));
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
    });

    it('staff CANNOT reactivate an inactive client admin either', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ ...CA, status: 'INACTIVE' });
      await expect(service.updateUser(staffAssumed, 'ca9', { status: 'ACTIVE' } as never)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('TOCTOU: the target became protected between read and write → 409, no session sweep', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce(MIS); // read: still an MIS user
      mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 0 }); // role-pinned write matched nothing
      await expect(service.updateUser(staffAssumed, 'mis9', { status: 'INACTIVE' } as never)).rejects.toThrow(new ConflictException(CHANGED));
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
    });

    it.each([['CLIENT_ADMIN', CA], ['VENDOR', VENDOR]])('staff CANNOT revoke a %s login\'s sessions', async (_l, target) => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: target.id, role: target.role });
      await expect(service.revokeUserSessions(staffAssumed, target.id)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('staff CAN revoke a sales user\'s sessions — the stamp is role-pinned', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'sr9', role: 'SALES_ISR' });
      mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 1 });
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 1 });
      await expect(service.revokeUserSessions(staffAssumed, 'sr9')).resolves.toEqual({ revoked: 1 });
      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'sr9', ...STAFF_PIN },
        data: { sessionsInvalidBefore: expect.any(Date) },
      });
    });

    it('TOCTOU on revoke: target became protected → 409, no sessions revoked', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'sr9', role: 'SALES_ISR' });
      mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.revokeUserSessions(staffAssumed, 'sr9')).rejects.toThrow(new ConflictException(CHANGED));
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
    });

    it.each([['CLIENT_ADMIN', CA], ['VENDOR', VENDOR], ['MIS_USER', MIS], ['a sales user', SALES], ['an outlet login', OUTLET]])(
      'staff (even holding users:delete) CANNOT soft-delete %s — 403 status-only, before any read or write',
      async (_l, target) => {
        await expect(service.deleteUser(staffAssumed, target.id)).rejects.toThrow(new ForbiddenException(STATUS_ONLY));
        expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
        expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
        expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
      },
    );

    it('GIFSY_ADMIN can still soft-delete (unchanged, no staff pin on the write)', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce(MIS);
      mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 1 });
      await expect(service.deleteUser(gifsy, 'mis9')).resolves.toEqual({ message: 'User deleted successfully' });
      expect(mockPrisma.user.updateMany.mock.calls[0][0].where).toEqual({ id: 'mis9', clientId: 'deoleo' });
    });

    it('staff CANNOT create a user (any role) — 403 before any read', async () => {
      await expect(
        service.createUser(staffAssumed, { name: 'X', phone: '9123456780', role: 'MIS_USER' as never }),
      ).rejects.toThrow(new ForbiddenException('Gifsy staff cannot create users — ask the Gifsy owner or the client admin.'));
      expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.user.create).not.toHaveBeenCalled();
    });

    it.each([['CLIENT_ADMIN'], ['VENDOR']])('staff bulk-resign including a %s-linked position is refused whole (names the code)', async (role) => {
      mockPrisma.salesUser.findMany.mockResolvedValueOnce([
        { id: 's1', userId: 'u1', employeeCode: 'E1', user: { role: 'SALES_ISR' } },
        { id: 's2', userId: 'x9', employeeCode: 'E2', user: { role } },
      ]);
      await expect(
        service.bulkEditUsers(staffAssumed, { action: 'resign', employeeCodes: ['E1', 'E2'] }),
      ).rejects.toThrow(/can only be changed by the Gifsy owner\. Remove E2/);
      expect(mockTx.user.updateMany).not.toHaveBeenCalled();
    });

    it('staff bulk-resign of sales positions works; the deactivation is role-pinned', async () => {
      mockPrisma.salesUser.findMany.mockResolvedValueOnce([{ id: 's1', userId: 'u1', employeeCode: 'E1', user: { role: 'SALES_ISR' } }]);
      mockTx.user.updateMany.mockResolvedValueOnce({ count: 1 });
      await expect(service.bulkEditUsers(staffAssumed, { action: 'resign', employeeCodes: ['E1'] })).resolves.toMatchObject({ resigned: 1 });
      expect(mockTx.user.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['u1'] }, ...STAFF_PIN }, data: { status: 'INACTIVE' } });
    });

    it('TOCTOU on staff bulk-resign: a login became protected → 409 (whole resign rolled back)', async () => {
      mockPrisma.salesUser.findMany.mockResolvedValueOnce([
        { id: 's1', userId: 'u1', employeeCode: 'E1', user: { role: 'SALES_ISR' } },
        { id: 's2', userId: 'u2', employeeCode: 'E2', user: { role: 'SALES_ISR' } },
      ]);
      mockTx.user.updateMany.mockResolvedValueOnce({ count: 1 });
      await expect(service.bulkEditUsers(staffAssumed, { action: 'resign', employeeCodes: ['E1', 'E2'] })).rejects.toThrow(
        new ConflictException(CHANGED),
      );
    });

    it('staff hierarchy upload touching a client-admin/vendor-linked Employee ID is refused INSIDE the tx, before any write, keyed on the exact save key', async () => {
      mockTx.salesUser.findMany.mockResolvedValueOnce([{ employeeCode: ' E2' }]);
      await expect(
        service.saveHierarchyConfig(staffAssumed, { employees: [{ id: ' E2', name: 'X', mobile: '9999999999' }] } as never),
      ).rejects.toThrow(/Employee ID\(s\)  E2 belong to such a login/);
      // Same value the save would upsert on (raw emp.id, not a separately trimmed copy) — audit F3.
      expect(mockTx.salesUser.findMany.mock.calls[0][0].where).toEqual({
        clientId: 'deoleo', employeeCode: { in: [' E2'] }, user: { role: { in: ['CLIENT_ADMIN', 'VENDOR'] } },
      });
      expect(mockTx.programSetting.upsert).not.toHaveBeenCalled();
      expect(mockPrisma.salesUser.findMany).not.toHaveBeenCalled();
    });

    it('CLIENT_ADMIN caller is unchanged — may still edit a fellow client admin\'s phone and revoke its sessions', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce(CA)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...CA, phone: '9999999997' });
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await expect(service.updateUser(clientAdmin, 'ca9', { phone: '9999999997' })).resolves.toBeDefined();
      expect(mockPrisma.user.updateMany.mock.calls[0][0].where).toEqual({ id: 'ca9', clientId: 'deoleo' }); // no staff pin

      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: 'ca9', role: 'CLIENT_ADMIN' });
      await expect(service.revokeUserSessions(clientAdmin, 'ca9')).resolves.toBeDefined();
      expect(mockPrisma.user.update).toHaveBeenCalledWith({ where: { id: 'ca9' }, data: { sessionsInvalidBefore: expect.any(Date) } });
    });

    it('CLIENT_ADMIN caller may still create an MIS user', async () => {
      mockPrisma.user.findFirst.mockResolvedValueOnce(null);
      mockPrisma.user.create.mockResolvedValueOnce({ id: 'new1' });
      await expect(service.createUser(clientAdmin, { name: 'X', phone: '9123456780', role: 'MIS_USER' as never })).resolves.toEqual({ user: { id: 'new1' } });
    });

    it('GIFSY_ADMIN is unrestricted — may demote and deactivate a client admin', async () => {
      mockPrisma.user.findFirst
        .mockResolvedValueOnce(CA)
        .mockResolvedValueOnce({ ...CA, role: 'MIS_USER', status: 'INACTIVE' });
      mockPrisma.user.count.mockResolvedValueOnce(2); // not the last active admin
      mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
      await expect(
        service.updateUser(gifsy, 'ca9', { role: 'MIS_USER', status: 'INACTIVE' } as never),
      ).resolves.toBeDefined();
      expect(mockPrisma.user.updateMany.mock.calls[0][0].where).toEqual({ id: 'ca9', clientId: 'deoleo' });
    });
  });

  describe('forceLogoutAll', () => {
    it('revokes EVERY session globally (no userId/clientId filter) and audits with entityId ALL', async () => {
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 7 });
      mockPrisma.user.updateMany.mockResolvedValue({ count: 42 });
      const res = await service.forceLogoutAll(gifsy);

      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      // AUTHORITATIVE (1b): stamps EVERY user's sessionsInvalidBefore so a concurrent refresh
      // can't out-race the global kill switch (no where filter → all users).
      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
        data: { sessionsInvalidBefore: expect.any(Date) },
      });
      expect(res).toEqual({ message: 'All users logged out', revoked: 7 });

      const audit = mockPrisma.auditLog.create.mock.calls[0][0].data;
      expect(audit.action).toBe('LOGOUT');
      expect(audit.entityId).toBe('ALL');
      expect(audit.metadata).toMatchObject({ revoked: 7, reason: 'force-logout-all' });
    });
  });

  // ── revokeUserSessions — admin per-user "log out of all devices" (#101 / 10-ii) ──
  describe('revokeUserSessions', () => {
    it('throws NotFound for a CROSS-TENANT target (never revokes another tenant\'s user)', async () => {
      // The tenant-scoped findFirst returns null → the target isn't in the caller's tenant.
      mockPrisma.user.findFirst.mockResolvedValue(null);
      await expect(service.revokeUserSessions(clientAdmin, 'other-tenant-user')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      // The lookup MUST be scoped to the caller's clientId
      expect(mockPrisma.user.findFirst.mock.calls[0][0].where).toEqual({
        id: 'other-tenant-user',
        clientId: 'deoleo',
      });
      // No revoke on the failure path
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
    });

    it('revokes all sessions for a SAME-TENANT target and audits the admin_revoke_sessions event', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({ id: 'u9' }); // target in-tenant
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 4 });

      const res = await service.revokeUserSessions(clientAdmin, 'u9');

      // Revoke goes through the shared helper: user-scoped + non-revoked only
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u9', revokedAt: null },
        data:  { revokedAt: expect.any(Date) },
      });
      expect(res).toEqual({ revoked: 4 });

      const audit = mockPrisma.auditLog.create.mock.calls[0][0].data;
      expect(audit.action).toBe('LOGOUT');
      expect(audit.entityId).toBe('u9');
      expect(audit.actorId).toBe('ca1');
      expect(audit.metadata).toMatchObject({ event: 'admin_revoke_sessions', targetUserId: 'u9', by: 'ca1' });
    });

    it('P4-GUARD: a GIFSY_STAFF cannot force-logout an operator (owner) account', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({ id: 'owner', role: 'GIFSY_ADMIN' });
      await expect(service.revokeUserSessions(gifsyStaff, 'owner')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mockPrisma.userSession.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('bulkEditUsers (resign)', () => {
    it('rejects an empty employeeCodes list', async () => {
      await expect(
        service.bulkEditUsers(clientAdmin, { action: 'resign', employeeCodes: [] }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('tenant-scopes the salesUser lookup via user.clientId', async () => {
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 's1', userId: 'u1', employeeCode: 'E1' }]);
      await service.bulkEditUsers(clientAdmin, { action: 'resign', employeeCodes: ['E1'] });
      const where = mockPrisma.salesUser.findMany.mock.calls[0][0].where;
      expect(where.user).toEqual({ clientId: 'deoleo' });
      expect(where.deletedAt).toBeNull();
    });

    it('runs the resign transaction (deactivate users + unassign + audit)', async () => {
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 's1', userId: 'u1', employeeCode: 'E1' }]);
      const res = await service.bulkEditUsers(clientAdmin, { action: 'resign', employeeCodes: ['E1', 'E2'] });
      expect(mockTx.salesUser.updateMany).toHaveBeenCalled();
      expect(mockTx.user.updateMany).toHaveBeenCalled();
      expect(mockTx.salesUserAssignment.updateMany).toHaveBeenCalled();
      expect(mockTx.auditLog.create).toHaveBeenCalled();
      expect(res).toEqual({ resigned: 1, notFound: 1 });
    });

    it('F4: revokes EVERY resigned rep\'s live sessions (stamp-before-sweep), so a resigned token stops working', async () => {
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 's1', userId: 'u1', employeeCode: 'E1' },
        { id: 's2', userId: 'u2', employeeCode: 'E2' },
      ]);
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 1 });
      await service.bulkEditUsers(clientAdmin, { action: 'resign', employeeCodes: ['E1', 'E2'] });
      for (const uid of ['u1', 'u2']) {
        expect(mockPrisma.user.update).toHaveBeenCalledWith({
          where: { id: uid },
          data: { sessionsInvalidBefore: expect.any(Date) },
        });
        expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
          where: { userId: uid, revokedAt: null },
          data: { revokedAt: expect.any(Date) },
        });
      }
      // Only the resigned users — nobody else's sessions are touched.
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledTimes(2);
    });

    it('K3: a session-revoke FAILURE after a committed resign is reported (not a 500) and the others still revoke', async () => {
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 's1', userId: 'u1', employeeCode: 'E1' },
        { id: 's2', userId: 'u2', employeeCode: 'E2' },
      ]);
      mockPrisma.user.update.mockImplementation((args: { where: { id: string } }) =>
        args.where.id === 'u1' ? Promise.reject(new Error('db blip')) : Promise.resolve({}),
      );
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 1 });
      const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const res = await service.bulkEditUsers(clientAdmin, { action: 'resign', employeeCodes: ['E1', 'E2'] });
      expect(res).toMatchObject({
        resigned: 2,
        notFound: 0,
        sessionRevokeFailures: [{ employeeCode: 'E1', error: 'db blip' }],
      });
      expect((res as { message?: string }).message).toMatch(/could not be signed out/);
      // u2 still revoked despite u1's failure; the failure was logged LOUDLY.
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({ where: { userId: 'u2', revokedAt: null }, data: { revokedAt: expect.any(Date) } });
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('SESSION REVOKE FAILED for user u1'));
      errSpy.mockRestore();
    });
  });

  describe('saveHierarchyConfig — K3 placeholder re-upload revokes the vacated person\'s sessions', () => {
    it('revokes every vacated user after the commit and keeps vacatedUserIds out of the response', async () => {
      mockPrisma.$transaction.mockImplementationOnce(async () => ({
        levelsUpserted: 1, usersUpserted: 1, salesUsersUpserted: 1, reportingLinksSet: 0, placeholders: 1,
        vacatedUserIds: ['u-gone'],
      }));
      mockPrisma.userSession.updateMany.mockResolvedValue({ count: 2 });
      const res = await service.saveHierarchyConfig(clientAdmin, { employees: [] } as never);
      expect(mockPrisma.user.update).toHaveBeenCalledWith({ where: { id: 'u-gone' }, data: { sessionsInvalidBefore: expect.any(Date) } });
      expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({ where: { userId: 'u-gone', revokedAt: null }, data: { revokedAt: expect.any(Date) } });
      expect(res).toEqual({
        message: 'Employee hierarchy saved',
        persisted: { levelsUpserted: 1, usersUpserted: 1, salesUsersUpserted: 1, reportingLinksSet: 0, placeholders: 1 },
      });
    });

    it('vacant logins (2026-12-22): "named Vacant" positions + no-phone employees are called out LOUDLY (message + vacantWarning + lists)', async () => {
      const treatedAsVacant = [
        { employeeCode: 'SO9', roleCode: 'SO', name: 'Vacant', phoneIgnored: false },
        { employeeCode: 'ASM4', roleCode: 'ASM', name: 'VACANT_ASM', phoneIgnored: true },
      ];
      const noPhone = [{ employeeCode: 'XSR7', roleCode: 'XSR', name: 'Ramesh' }];
      mockPrisma.$transaction.mockImplementationOnce(async () => ({
        levelsUpserted: 6, usersUpserted: 3, salesUsersUpserted: 3, reportingLinksSet: 1, placeholders: 2,
        treatedAsVacant, noPhone, vacatedUserIds: [],
      }));
      const res = (await service.saveHierarchyConfig(clientAdmin, { employees: [] } as never)) as Record<string, any>;
      expect(res.vacantWarning).toContain('2 positions named Vacant treated as vacant: SO9 (SO), ASM4 (ASM) — phone not saved');
      expect(res.vacantWarning).toContain("1 employee has no phone — they can't log in or approve until a phone is added: XSR7 Ramesh (XSR)");
      expect(res.message).toBe(`Employee hierarchy saved. ${res.vacantWarning}`);
      expect(res.persisted.treatedAsVacant).toEqual(treatedAsVacant);
      expect(res.persisted.noPhone).toEqual(noPhone);
    });

    it('rejects an unknown action', async () => {
      await expect(
        service.bulkEditUsers(clientAdmin, { action: 'nope' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('getTenantConfig', () => {
    it('returns only non-secret branding + features for the caller tenant', async () => {
      mockTenant.resolveClient.mockResolvedValue({
        slug: 'deoleo',
        name: 'Deoleo',
        isActive: true,
        branding: { primaryColor: '#000', displayName: 'Deoleo' },
        features: { loyalty: true },
      });
      const res = await service.getTenantConfig(clientAdmin);
      expect(mockTenant.resolveClient).toHaveBeenCalledWith('deoleo');
      expect(res).toEqual({
        slug: 'deoleo',
        internalName: 'Deoleo',
        status: 'ACTIVE',
        branding: { primaryColor: '#000', displayName: 'Deoleo' },
        features: { loyalty: true },
      });
    });
  });

  describe('getSettings', () => {
    it('merges stored rows over defaults, tenant-scoped', async () => {
      mockPrisma.programSetting.findMany.mockResolvedValue([
        { settingKey: 'conversionRate', settingValue: 5 },
      ]);
      const res = await service.getSettings(clientAdmin);
      expect(mockPrisma.programSetting.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo' });
      expect(res.settings.conversionRate).toBe(5);
      expect(res.settings.programName).toBe('Loyalty Program'); // default preserved
    });

    it('surfaces the read-only Security & Platform Config from the enforced auth constants (#101)', async () => {
      mockPrisma.programSetting.findMany.mockResolvedValue([]);
      const res = await service.getSettings(clientAdmin);
      // Values come from auth.constants (single source of truth) + env JWT TTL.
      expect(res.settings).toMatchObject({
        refreshTtlDays: 30, // sliding-session idle window (SESSION_TTL_DAYS)
        assumedSessionTtlHours: 720,
        otpExpiryMinutes: 10,
        maxOtpAttempts: 3,
        otpResendWindowHours: 1,
        otpMaxResendsPerWindow: 5,
      });
      // jwtAccessTtl falls back to ACCESS_TTL (60m) when JWT_EXPIRES_IN is unset.
      expect(typeof res.settings.jwtAccessTtl).toBe('string');
    });

    it('a stray programSetting row can NOT override the enforced otpExpiryMinutes display value', async () => {
      // A rogue/stale row must not make the DISPLAYED security value drift from what's enforced.
      mockPrisma.programSetting.findMany.mockResolvedValue([
        { settingKey: 'otpExpiryMinutes', settingValue: 999 },
      ]);
      const res = await service.getSettings(clientAdmin);
      expect(res.settings.otpExpiryMinutes).toBe(10); // constant wins (set after the DB loop)
    });

    it('returns stored fieldSlaTargetHours / gifsySlaTargetHours rows, overlaying the defaults', async () => {
      mockPrisma.programSetting.findMany.mockResolvedValue([
        { settingKey: 'fieldSlaTargetHours', settingValue: 12 },
        { settingKey: 'gifsySlaTargetHours', settingValue: 120 },
      ]);
      const res = await service.getSettings(clientAdmin);
      expect(res.settings.fieldSlaTargetHours).toBe(12);
      expect(res.settings.gifsySlaTargetHours).toBe(120);
    });

    it('falls back to the 24 / 96 SLA defaults when no rows exist', async () => {
      mockPrisma.programSetting.findMany.mockResolvedValue([]);
      const res = await service.getSettings(clientAdmin);
      expect(res.settings.fieldSlaTargetHours).toBe(24);
      expect(res.settings.gifsySlaTargetHours).toBe(96);
    });
  });

  describe('upsertSetting', () => {
    beforeEach(() => {
      mockPrisma.programSetting.upsert.mockResolvedValue({ id: 'ps1' });
      mockPrisma.auditLog.create.mockResolvedValue({ id: 'al1' });
    });

    it('persists fieldSlaTargetHours as a normalised integer, tenant-scoped', async () => {
      await service.upsertSetting(gifsy, { key: 'fieldSlaTargetHours', value: '12' });
      const call = mockPrisma.programSetting.upsert.mock.calls[0][0];
      expect(call.where).toEqual({
        clientId_settingKey: { clientId: 'deoleo', settingKey: 'fieldSlaTargetHours' },
      });
      // '12' string was normalised to the integer 12 on both update + create paths.
      expect(call.update.settingValue).toBe(12);
      expect(call.create.settingValue).toBe(12);
      // Cache bust so the new value is visible immediately.
      expect(mockTenantSettings.invalidate).toHaveBeenCalledWith('deoleo');
    });

    // Upload deductions switch (owner 2026-12-21): written ONLY via the owner-only console endpoint
    // PUT /v1/gifsy/clients/:slug/credit-deductions — the generic settings PUT refuses it (any value, no bypass).
    it.each([true, 'true', false, null])('creditUploadNegativeDeductions %j is refused by the generic settings PUT', async (value) => {
      const before = mockPrisma.programSetting.upsert.mock.calls.length;
      await expect(service.upsertSetting(gifsy, { key: 'creditUploadNegativeDeductions', value })).rejects.toThrow(
        /Gifsy Admin on the client page in the Gifsy console/,
      );
      await expect(
        service.upsertSetting(gifsy, { key: 'creditUploadNegativeDeductions', value }, { allowPlatformOnlyKey: true }),
      ).rejects.toThrow(/Nothing was changed/);
      expect(mockPrisma.programSetting.upsert.mock.calls.length).toBe(before);
    });

    // Same-store growth new-outlet cut-off (owner 2026-12-05): a real YYYY-MM-DD date, or empty (stored as '') to clear.
    // Dates relative to "now" (IST day), never a fixed future date.
    const istDay = (offsetDays: number) => istDateKey(new Date(Date.now() + offsetDays * 86_400_000));
    it.each([
      [istDay(-200), istDay(-200)], [` ${istDay(-1)} `, istDay(-1)], [istDay(0), istDay(0)], ['', ''], ['  ', ''], [null, ''], [undefined, ''],
    ])('newOutletCutoffDate %j is stored as %j', async (value, stored) => {
      await service.upsertSetting(gifsy, { key: 'newOutletCutoffDate', value });
      const call = mockPrisma.programSetting.upsert.mock.calls.at(-1)[0];
      expect(call.where).toEqual({ clientId_settingKey: { clientId: 'deoleo', settingKey: 'newOutletCutoffDate' } });
      expect(call.update.settingValue).toBe(stored);
      expect(call.create.settingValue).toBe(stored);
      expect(mockTenantSettings.invalidate).toHaveBeenCalledWith('deoleo');
    });

    it('newOutletCutoffDate in the future (IST) is refused with a clear 400', async () => {
      mockPrisma.programSetting.upsert.mockClear();
      await expect(service.upsertSetting(gifsy, { key: 'newOutletCutoffDate', value: istDay(2) })).rejects.toThrow(
        "The new-outlet cut-off can't be in the future",
      );
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    it.each([['2026-02-30'], ['2026-13-01'], ['01/05/2026'], ['2026-5-1'], ['tomorrow'], [20260501], [true], [{ d: '2026-05-01' }], ['1999-12-31']])(
      'newOutletCutoffDate %j is refused with a 400 and nothing is written',
      async (value) => {
        mockPrisma.programSetting.upsert.mockClear();
        await expect(service.upsertSetting(gifsy, { key: 'newOutletCutoffDate', value })).rejects.toThrow(
          'The new-outlet cut-off must be a real date written YYYY-MM-DD',
        );
        expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
      },
    );

    // Wallet Reversal Engine: the POINTS reversal pause and the RETIRED engine-mode key are NEVER written by the generic
    // upsert — not even with allowPlatformOnlyKey (the pause has its dedicated GIFSY_ADMIN endpoint; the mode is gone).
    it.each([
      ['reversalEngine', 'V2'],
      ['reversalEngine', 'LEGACY'],
      ['pointsReversalApprovalsPaused', { paused: false }],
    ])('refuses %s (value %j) — 403, nothing written', async (key, value) => {
      await expect(service.upsertSetting(gifsy, { key, value })).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.upsertSetting(gifsy, { key, value }, { allowPlatformOnlyKey: true })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    it('refuses the payoutTracker key (even with allowPlatformOnlyKey) and points to the dedicated editor', async () => {
      const value = { enabled: true, recipients: ['a@b.com'] };
      await expect(service.upsertSetting(gifsy, { key: 'payoutTracker', value })).rejects.toThrow(
        /can only be changed in its own "Daily payout-tracker email" section/,
      );
      await expect(service.upsertSetting(gifsy, { key: 'payoutTracker', value }, { allowPlatformOnlyKey: true }))
        .rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    it('the retired reversalEngine key is refused with plain words: the mode is retired, nothing changed', async () => {
      await expect(service.upsertSetting(gifsy, { key: 'reversalEngine', value: 'V2' })).rejects.toThrow(
        'The points reversal engine mode was retired — every program uses the same reversal engine. Nothing was changed.',
      );
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    // ── APPLIES-TO (plan §4): generic visibilityConfig writer carries over absent program lists ──
    describe('visibilityConfig programs/subPrograms carry-over', () => {
      const base = { outletScope: ['SSS'], frequencyPerMonth: 1, allowedSalesLevels: ['SO'], geoFence: { enabled: false, radiusMeters: 50 } };
      const written = () => mockPrisma.programSetting.upsert.mock.calls[0][0].update.settingValue;

      it('ABSENT keys carry the stored non-empty lists over (stale tab never wipes them)', async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: { ...base, programs: ['RLP'], subPrograms: ['Urban'] } });
        mockTenantSettings.getEffectiveSettings.mockResolvedValueOnce({ outletPrograms: ['RLP'], outletCategories: ['Urban'] });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, frequencyPerMonth: 2 } });
        expect(written()).toEqual({ ...base, frequencyPerMonth: 2, programs: ['RLP'], subPrograms: ['Urban'] });
      });

      it('PRESENT keys are validated + canonicalised; unknown → 400 and nothing written', async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValue(null);
        mockTenantSettings.getEffectiveSettings.mockResolvedValue({ outletPrograms: ['RLP'], outletCategories: [] });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, programs: ['rlp'] } });
        expect(written().programs).toEqual(['RLP']);
        mockPrisma.programSetting.upsert.mockClear();
        (mockPrisma as unknown as { outlet: { groupBy?: jest.Mock } }).outlet.groupBy = jest.fn().mockResolvedValue([]);
        await expect(service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, programs: ['Nope'] } }))
          .rejects.toThrow(/Unknown program: Nope/);
        expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
      });

      it('a STALE stored value is NOT re-validated (no 400); a case-only edit of it applies (submitted spelling)', async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: { ...base, programs: ['Old Prog'] } });
        mockTenantSettings.getEffectiveSettings.mockResolvedValueOnce({ outletPrograms: ['RLP'], outletCategories: [] });
        const groupBy = jest.fn().mockResolvedValue([]);
        (mockPrisma as unknown as { outlet: { groupBy?: jest.Mock } }).outlet.groupBy = groupBy;
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, programs: ['OLD PROG'] } });
        // audit #7: no canonical spelling exists anywhere (stale) → the submitted spelling is stored (never a silent no-op).
        expect(written().programs).toEqual(['OLD PROG']);
      });

      it('audit #7: a stored value is re-canonicalised to the settings spelling on a case-only edit', async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: { ...base, programs: ['rlp'] } });
        mockTenantSettings.getEffectiveSettings.mockResolvedValueOnce({ outletPrograms: ['RLP'], outletCategories: [] });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, programs: ['Rlp'] } });
        expect(written().programs).toEqual(['RLP']);
      });

      it('UNSCOPED tenant (nothing stored, nothing sent) → the value is persisted exactly as sent', async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: base });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: base });
        expect(written()).toBe(base); // same object, untouched
        expect(mockTenantSettings.getEffectiveSettings).not.toHaveBeenCalled();
      });

      it('salesPhotoViewLevels: an ABSENT key carries the stored list; a present one is kept as sent', async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: { ...base, salesPhotoViewLevels: ['XSR', 'SO'] } });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, frequencyPerMonth: 2 } });
        expect(written()).toEqual({ ...base, frequencyPerMonth: 2, salesPhotoViewLevels: ['XSR', 'SO'] });
        mockPrisma.programSetting.upsert.mockClear();
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: { ...base, salesPhotoViewLevels: ['XSR', 'SO'] } });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, salesPhotoViewLevels: [] } });
        expect(written().salesPhotoViewLevels).toEqual([]);
      });

      it('allowApproveOverride: an ABSENT key carries a stored true; an UNCHANGED value passes; nothing stored → untouched', async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: { ...base, allowApproveOverride: true } });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, frequencyPerMonth: 2 } });
        expect(written()).toEqual({ ...base, frequencyPerMonth: 2, allowApproveOverride: true });
        mockPrisma.programSetting.upsert.mockClear();
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: { ...base, allowApproveOverride: true } });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, allowApproveOverride: true } });
        expect(written().allowApproveOverride).toBe(true);
        mockPrisma.programSetting.upsert.mockClear();
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: base });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: base });
        expect(written()).toBe(base); // Deoleo-style: same object, untouched
      });

      it('audit #4: the generic writer REFUSES a change to allowApproveOverride (either direction), nothing written', async () => {
        for (const [storedVal, sent] of [[undefined, true], [true, false]] as const) {
          mockPrisma.programSetting.upsert.mockClear();
          mockPrisma.programSetting.findUnique.mockResolvedValueOnce({
            settingValue: storedVal === undefined ? base : { ...base, allowApproveOverride: storedVal },
          });
          await expect(
            service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, allowApproveOverride: sent } }),
          ).rejects.toThrow('Approve-override can only be switched on or off by a Gifsy Admin');
          expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
        }
      });

      it('overrideGraceDays: ABSENT carries a stored value; unchanged passes; a CHANGE is refused; nothing stored → untouched', async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: { ...base, overrideGraceDays: 3 } });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, frequencyPerMonth: 2 } });
        expect(written()).toEqual({ ...base, frequencyPerMonth: 2, overrideGraceDays: 3 });
        mockPrisma.programSetting.upsert.mockClear();
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: { ...base, overrideGraceDays: 3 } });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, overrideGraceDays: 3 } });
        expect(written().overrideGraceDays).toBe(3);
        for (const [storedVal, sent] of [[undefined, 3], [3, 0], [3, 5]] as const) {
          mockPrisma.programSetting.upsert.mockClear();
          mockPrisma.programSetting.findUnique.mockResolvedValueOnce({
            settingValue: storedVal === undefined ? base : { ...base, overrideGraceDays: storedVal },
          });
          await expect(
            service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, overrideGraceDays: sent } }),
          ).rejects.toThrow('The override grace period can only be changed by a Gifsy Admin');
          expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
        }
        mockPrisma.programSetting.upsert.mockClear();
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce({ settingValue: base });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: base });
        expect(written()).toBe(base);
      });

      it('salesPhotoViewLevels: a present list is checked against the tenant levels (case-insensitive); unknown → 400', async () => {
        mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([
          { code: 'XSR', name: 'ISR', level: 1 }, { code: 'SO', name: 'SO', level: 2 },
        ]);
        mockPrisma.programSetting.findUnique.mockResolvedValue({ settingValue: base });
        await service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, salesPhotoViewLevels: ['xsr', 'SO', 'so'] } });
        expect(written().salesPhotoViewLevels).toEqual(['XSR', 'SO']);
        mockPrisma.programSetting.upsert.mockClear();
        await expect(
          service.upsertSetting(gifsy, { key: 'visibilityConfig', value: { ...base, salesPhotoViewLevels: ['ISR'] } }),
        ).rejects.toThrow('Unknown sales level: ISR. Use one of: XSR, SO.');
        expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
      });
    });

    // ── VPA safeguard: manual UPI entry requires STORED UPI-ID uniqueness ──
    describe('salesApp.upiManualEntry guard', () => {
      const stored = (upi: boolean, upiManualEntry = false) =>
        mockTenantSettings.getEffectiveSettings.mockResolvedValueOnce({
          // The DERIVED policy may already read upi=true (it ORs in upiManualEntry) — the guard
          // must ignore it and use the STORED value.
          uniquenessPolicy: { gst: true, phone: true, bank: false, upi: true },
          uniquenessPolicyStored: { gst: true, phone: true, bank: false, upi },
          salesApp: { ledgerLabel: 'Wallet', upiEnabled: true, upiManualEntry },
        });

      it('rejects turning manual entry ON while STORED UPI uniqueness is OFF (400, nothing written)', async () => {
        stored(false);
        await expect(
          service.upsertSetting(gifsy, {
            key: 'salesApp',
            value: { ledgerLabel: 'Wallet', upiEnabled: true, upiManualEntry: true },
          }),
        ).rejects.toThrow('Turn on UPI ID uniqueness first');
        expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
        // Cache busted first so the check reads the DB, not a stale copy.
        expect(mockTenantSettings.invalidate).toHaveBeenCalledWith('deoleo');
      });

      it('allows turning manual entry ON when STORED UPI uniqueness is ON', async () => {
        stored(true);
        await service.upsertSetting(gifsy, {
          key: 'salesApp',
          value: { ledgerLabel: 'Wallet', upiEnabled: true, upiManualEntry: true },
        });
        expect(mockPrisma.programSetting.upsert).toHaveBeenCalled();
      });

      it('always allows turning manual entry OFF (no policy read needed)', async () => {
        await service.upsertSetting(gifsy, {
          key: 'salesApp',
          value: { ledgerLabel: 'Wallet', upiEnabled: true, upiManualEntry: false },
        });
        expect(mockTenantSettings.getEffectiveSettings).not.toHaveBeenCalled();
        expect(mockPrisma.programSetting.upsert).toHaveBeenCalled();
      });

      // F8 — only an OFF→ON TRANSITION is gated (previous value read fresh from the DB).
      it('allows re-saving salesApp with manual entry ALREADY ON even if stored UPI uniqueness reads OFF (not a transition)', async () => {
        stored(false, true);
        await service.upsertSetting(gifsy, {
          key: 'salesApp',
          value: { ledgerLabel: 'Points', upiEnabled: true, upiManualEntry: true },
        });
        expect(mockTenantSettings.invalidate).toHaveBeenCalledWith('deoleo');
        expect(mockPrisma.programSetting.upsert).toHaveBeenCalled();
      });

      it('rejects uniquenessPolicy.upi=false while manual entry is STORED ON (400, nothing written)', async () => {
        stored(true, true);
        await expect(
          service.upsertSetting(gifsy, {
            key: 'uniquenessPolicy',
            value: { gst: true, phone: true, bank: true, upi: false },
          }),
        ).rejects.toThrow('Turn off UPI Manual Entry first');
        expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
        expect(mockTenantSettings.invalidate).toHaveBeenCalledWith('deoleo');
      });

      it('rejects a uniquenessPolicy write that OMITS upi (replace-whole → OFF) while manual entry is ON', async () => {
        stored(true, true);
        await expect(
          service.upsertSetting(gifsy, { key: 'uniquenessPolicy', value: { gst: true, phone: true, bank: true } }),
        ).rejects.toThrow('Turn off UPI Manual Entry first');
        expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
      });

      it('allows uniquenessPolicy.upi=false when manual entry is stored OFF', async () => {
        stored(true, false);
        await service.upsertSetting(gifsy, {
          key: 'uniquenessPolicy',
          value: { gst: true, phone: true, bank: false, upi: false },
        });
        expect(mockPrisma.programSetting.upsert).toHaveBeenCalled();
      });

      it('allows a uniquenessPolicy write keeping upi=true without reading settings', async () => {
        await service.upsertSetting(gifsy, {
          key: 'uniquenessPolicy',
          value: { gst: true, phone: true, bank: false, upi: true },
        });
        expect(mockTenantSettings.getEffectiveSettings).not.toHaveBeenCalled();
        expect(mockPrisma.programSetting.upsert).toHaveBeenCalled();
      });

      // R9 — recovery from an INVALID stored state (manual entry ON while stored upi uniqueness OFF).
      it('R9: invalid stored state (manual ON, upi OFF) → a uniquenessPolicy write turning upi ON is allowed', async () => {
        // Stored state is irrelevant: the ON direction is never read nor gated.
        await service.upsertSetting(gifsy, {
          key: 'uniquenessPolicy',
          value: { gst: true, phone: true, bank: false, upi: true },
        });
        expect(mockTenantSettings.getEffectiveSettings).not.toHaveBeenCalled();
        expect(mockPrisma.programSetting.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            update: expect.objectContaining({ settingValue: { gst: true, phone: true, bank: false, upi: true } }),
          }),
        );
      });

      it('R9: invalid stored state (manual ON, upi OFF) → a write keeping upi OFF is still rejected', async () => {
        stored(false, true);
        await expect(
          service.upsertSetting(gifsy, {
            key: 'uniquenessPolicy',
            value: { gst: true, phone: true, bank: false, upi: false },
          }),
        ).rejects.toThrow('Turn off UPI Manual Entry first');
        expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
      });
    });

    it('persists gifsySlaTargetHours as a normalised integer, tenant-scoped', async () => {
      await service.upsertSetting(gifsy, { key: 'gifsySlaTargetHours', value: '120' });
      const call = mockPrisma.programSetting.upsert.mock.calls[0][0];
      expect(call.where).toEqual({
        clientId_settingKey: { clientId: 'deoleo', settingKey: 'gifsySlaTargetHours' },
      });
      expect(call.update.settingValue).toBe(120);
      expect(call.create.settingValue).toBe(120);
    });

    it('accepts the SLA boundary values 1 and 168', async () => {
      await service.upsertSetting(gifsy, { key: 'fieldSlaTargetHours', value: 1 });
      await service.upsertSetting(gifsy, { key: 'gifsySlaTargetHours', value: 168 });
      const calls = mockPrisma.programSetting.upsert.mock.calls;
      expect(calls[0][0].update.settingValue).toBe(1);
      expect(calls[1][0].update.settingValue).toBe(168);
    });

    it('rejects an out-of-range fieldSlaTargetHours (169) and does not persist', async () => {
      await expect(
        service.upsertSetting(gifsy, { key: 'fieldSlaTargetHours', value: 169 }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    it('rejects an out-of-range gifsySlaTargetHours (0) and does not persist', async () => {
      await expect(
        service.upsertSetting(gifsy, { key: 'gifsySlaTargetHours', value: 0 }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    it('rejects a non-integer gifsySlaTargetHours and does not persist', async () => {
      await expect(
        service.upsertSetting(gifsy, { key: 'gifsySlaTargetHours', value: 'abc' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    // ── B11: per-tenant OTP SMS templates — dedicated GIFSY_ADMIN-only path ──
    describe('otpTemplates (B11)', () => {
      const HEX_A = '6a391d46aaaaaaaaaaaaaaaa';
      const HEX_B = '6a391cf2bbbbbbbbbbbbbbbb';
      const NEW   = '0123456789abcdef01234567';
      const DEOLEO_ROW = { login: HEX_A, redemptionSelf: HEX_A, kycConsent: HEX_B, redemptionSales: HEX_B };
      const assumed = { ...gifsy, assumed: true } as JwtPayload;

      it('M1: the GENERIC PUT /v1/admin/settings REJECTS an otpTemplates write (staff with write_finance cannot reach it)', async () => {
        await expect(
          service.upsertSetting(gifsyStaff, { key: 'otpTemplates', value: DEOLEO_ROW }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
          service.upsertSetting(gifsy, { key: 'otpTemplates', value: DEOLEO_ROW }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
      });

      it('M3: GET reads the STORED row (Deoleo values as-is) and echoes the loaded clientId', async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValue({ settingValue: DEOLEO_ROW });
        const res = await service.getOtpTemplates(assumed);
        expect(mockPrisma.programSetting.findUnique).toHaveBeenCalledWith({
          where: { clientId_settingKey: { clientId: 'deoleo', settingKey: 'otpTemplates' } },
          select: { settingValue: true },
        });
        // Deoleo's stored row has no Sub-D ASM-declaration purpose → it reads as '' (the global template).
        expect(res).toEqual({ clientId: 'deoleo', templates: { ...DEOLEO_ROW, kycApproverDeclaration: '' }, stored: true });
      });

      it('M3: GET with no row → all empty, stored:false; a DB read error PROPAGATES (never a silent empty map)', async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValueOnce(null);
        expect(await service.getOtpTemplates(assumed)).toEqual({
          clientId: 'deoleo',
          templates: { login: '', redemptionSelf: '', kycConsent: '', redemptionSales: '', kycApproverDeclaration: '' },
          stored: false,
        });
        mockPrisma.programSetting.findUnique.mockRejectedValueOnce(new Error('db down'));
        await expect(service.getOtpTemplates(assumed)).rejects.toThrow('db down');
      });

      it("M3: Deoleo's login template survives a partial save (only the changed purpose is merged onto the stored row)", async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValue({ settingValue: DEOLEO_ROW });
        await service.saveOtpTemplates(assumed, { clientId: 'deoleo', changes: { redemptionSales: ` ${NEW} ` } });
        const call = mockPrisma.programSetting.upsert.mock.calls[0][0];
        const expected = { ...DEOLEO_ROW, redemptionSales: NEW, kycApproverDeclaration: '' };
        expect(call.where).toEqual({ clientId_settingKey: { clientId: 'deoleo', settingKey: 'otpTemplates' } });
        expect(call.update.settingValue).toEqual(expected);
        expect(call.update.settingValue.login).toBe(HEX_A);
        const audit = mockPrisma.auditLog.create.mock.calls[0][0].data;
        expect(audit.entityType).toBe('PROGRAM_SETTINGS');
        expect(audit.metadata).toEqual({ key: 'otpTemplates', value: expected });
        expect(mockTenantSettings.invalidate).toHaveBeenCalledWith('deoleo');
      });

      it('M3: an untouched stored value is never re-validated or blanked (no stored row → others stay "")', async () => {
        mockPrisma.programSetting.findUnique.mockResolvedValue(null);
        await service.saveOtpTemplates(assumed, { clientId: 'deoleo', changes: { login: NEW } });
        expect(mockPrisma.programSetting.upsert.mock.calls[0][0].update.settingValue).toEqual({
          login: NEW, redemptionSelf: '', kycConsent: '', redemptionSales: '', kycApproverDeclaration: '',
        });
      });

      it('M2: a clientId different from the current (assumed) tenant → 409, nothing read or written', async () => {
        await expect(
          service.saveOtpTemplates(assumed, { clientId: 'bajaj', changes: { login: NEW } }),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(mockPrisma.programSetting.findUnique).not.toHaveBeenCalled();
        expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
      });

      it('rejects an un-assumed (platform) GIFSY session on both GET and PUT', async () => {
        await expect(service.getOtpTemplates(gifsy)).rejects.toBeInstanceOf(BadRequestException);
        await expect(
          service.saveOtpTemplates(gifsy, { clientId: 'deoleo', changes: { login: NEW } }),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it.each([
        ['a non-hex ID', { login: 'not-a-template-id-000000' }],
        ['a 23-char ID', { login: NEW.slice(1) }],
        ['a non-string value', { login: 123 }],
        ['an unknown purpose key', { signup: NEW }],
        ['no change at all', {}],
        ['a non-object value', 'abc'],
        ['an array value', [NEW]],
      ])('REJECTS %s with 400 and does not persist', async (_label, changes) => {
        mockPrisma.programSetting.findUnique.mockResolvedValue({ settingValue: DEOLEO_ROW });
        await expect(
          service.saveOtpTemplates(assumed, { clientId: 'deoleo', changes: changes as never }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
        expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
      });
    });

    it('leaves non-SLA keys untouched (no coercion)', async () => {
      await service.upsertSetting(gifsy, { key: 'programName', value: 'My Program' });
      const call = mockPrisma.programSetting.upsert.mock.calls[0][0];
      expect(call.update.settingValue).toBe('My Program');
    });

    it('REJECTS a raw notificationTemplates write via the generic PUT (no opt-in) and does not persist', async () => {
      // A GIFSY_STAFF with tenancy:write_finance could reach the generic PUT /v1/admin/settings.
      // Writing the notificationTemplates key raw (e.g. masterWhatsapp:false to dark a live tenant)
      // must be blocked here so ALL writes are forced through NotificationTemplatesService.saveConfig.
      const p = service.upsertSetting(gifsy, { key: 'notificationTemplates', value: { masterWhatsapp: false } });
      await expect(p).rejects.toBeInstanceOf(ForbiddenException);
      // The refusal points to where the editor now lives (moved 2026-11-28).
      await expect(p).rejects.toThrow('Gifsy → Clients → <client> → Notifications');
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    it('ALLOWS a notificationTemplates write when the dedicated path passes allowPlatformOnlyKey', async () => {
      // The dedicated NotificationTemplatesService.saveConfig opt-in still persists (audit + write).
      await service.upsertSetting(
        gifsy,
        { key: 'notificationTemplates', value: { masterWhatsapp: true, masterSms: false, events: {} } },
        { allowPlatformOnlyKey: true },
      );
      const call = mockPrisma.programSetting.upsert.mock.calls[0][0];
      expect(call.where).toEqual({
        clientId_settingKey: { clientId: 'deoleo', settingKey: 'notificationTemplates' },
      });
      expect(call.update.settingValue).toEqual({ masterWhatsapp: true, masterSms: false, events: {} });
    });

    it('appends a dedicated TdsPolicy audit (old→new, entityId=clientId) on a tdsPolicy write', async () => {
      mockPrisma.programSetting.findUnique.mockResolvedValue({
        settingValue: { section: 'SEC_194R', methodology: 'DEDUCT' },
      });
      const next = { section: 'SEC_194C', methodology: 'GROSS_UP' };
      await service.upsertSetting(gifsy, { key: 'tdsPolicy', value: next });

      // Prior value was read BEFORE the upsert (from the same clientId+key row).
      expect(mockPrisma.programSetting.findUnique).toHaveBeenCalledWith({
        where: { clientId_settingKey: { clientId: 'deoleo', settingKey: 'tdsPolicy' } },
        select: { settingValue: true },
      });
      // Two audit rows: the generic PROGRAM_SETTINGS + the dedicated TdsPolicy one.
      const tdsAudit = mockPrisma.auditLog.create.mock.calls
        .map((c) => c[0].data)
        .find((d) => d.entityType === 'TdsPolicy');
      expect(tdsAudit).toBeDefined();
      expect(tdsAudit.action).toBe('UPDATE');
      expect(tdsAudit.entityId).toBe('deoleo');
      expect(tdsAudit.actorId).toBe('admin1');
      expect(tdsAudit.oldValues).toEqual({ section: 'SEC_194R', methodology: 'DEDUCT' });
      expect(tdsAudit.newValues).toEqual(next);
      // Cache bust still fires.
      expect(mockTenantSettings.invalidate).toHaveBeenCalledWith('deoleo');
    });

    it('records oldValues=undefined when there was no prior tdsPolicy row (first write)', async () => {
      mockPrisma.programSetting.findUnique.mockResolvedValue(null);
      const next = { section: 'SEC_194C', methodology: 'DEDUCT' };
      await service.upsertSetting(gifsy, { key: 'tdsPolicy', value: next });
      const tdsAudit = mockPrisma.auditLog.create.mock.calls
        .map((c) => c[0].data)
        .find((d) => d.entityType === 'TdsPolicy');
      expect(tdsAudit).toBeDefined();
      expect(tdsAudit.oldValues).toBeUndefined();
      expect(tdsAudit.newValues).toEqual(next);
    });

    it('BLOCKS a generic tdsImportedPayouts write (dedicated GIFSY_ADMIN endpoint only) — nothing written', async () => {
      await expect(
        service.upsertSetting(gifsy, { key: 'tdsImportedPayouts', value: { countFrom: '2026-04-01' } }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    it('tdsImportedPayouts via the dedicated path: persists + a dedicated TdsImportedPayouts audit (old→new)', async () => {
      mockPrisma.programSetting.findUnique.mockResolvedValue({ settingValue: { countFrom: null } });
      await service.upsertSetting(
        gifsy,
        { key: 'tdsImportedPayouts', value: { countFrom: '2026-04-01' } },
        { allowPlatformOnlyKey: true },
      );
      expect(mockPrisma.programSetting.upsert.mock.calls[0][0].update.settingValue).toEqual({ countFrom: '2026-04-01' });
      const audit = mockPrisma.auditLog.create.mock.calls
        .map((c) => c[0].data)
        .find((d) => d.entityType === 'TdsImportedPayouts');
      expect(audit).toBeDefined();
      expect(audit.entityId).toBe('deoleo');
      expect(audit.oldValues).toEqual({ countFrom: null });
      expect(audit.newValues).toEqual({ countFrom: '2026-04-01' });
      expect(mockTenantSettings.invalidate).toHaveBeenCalledWith('deoleo');
    });
  });

  describe('saveGiftConfig', () => {
    it('rejects a non-array gift body', async () => {
      await expect(service.saveGiftConfig(clientAdmin, { not: 'array' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  // setVisibilityCaptureMode
  // ────────────────────────────────────────────────────────────────────────────
  describe('setVisibilityCaptureMode', () => {
    const baseConfig = {
      slug: 'deoleo',
      name: 'Deoleo',
      isActive: true,
      branding: { primaryColor: '#c00', displayName: 'Deoleo' },
      features: {
        loyalty: true,
        visibility: true,
        leaderboard: false,
        schemes: false,
        selfEnrollment: false,
        targets: true,
        rewards: true,
        tds: false,
        visibilityCaptureMode: 'PHOTO_APPROVAL' as const,
      },
    };

    beforeEach(() => {
      // setVisibilityCaptureMode now reads the merge-base FRESH from clients.findUnique.
      mockPrisma.client.findUnique.mockResolvedValue({ features: structuredClone(baseConfig.features) });
      mockTenant.resolveClient.mockResolvedValue(structuredClone(baseConfig));
      mockPrisma.client.update.mockResolvedValue({ id: 'deoleo' });
      mockPrisma.auditLog.create.mockResolvedValue({ id: 'al1' });
    });

    it('VCM1: sets mode to AMOUNT_UPLOAD and persists to clients.features', async () => {
      const res = await service.setVisibilityCaptureMode(gifsy, { mode: 'AMOUNT_UPLOAD' });
      expect(res).toEqual({ mode: 'AMOUNT_UPLOAD' });

      const arg = mockPrisma.client.update.mock.calls[0][0];
      expect(arg.data.features.visibilityCaptureMode).toBe('AMOUNT_UPLOAD');
    });

    it('VCM2: merges — does NOT clobber other feature flags when changing mode', async () => {
      await service.setVisibilityCaptureMode(gifsy, { mode: 'AMOUNT_UPLOAD' });

      const arg = mockPrisma.client.update.mock.calls[0][0];
      // All other feature flags must remain intact in the written features blob
      expect(arg.data.features.loyalty).toBe(true);
      expect(arg.data.features.visibility).toBe(true);
      expect(arg.data.features.rewards).toBe(true);
      expect(arg.data.features.targets).toBe(true);
    });

    it('VCM3: sets mode to PHOTO_APPROVAL (round-trip back)', async () => {
      // Start from AMOUNT_UPLOAD
      mockPrisma.client.findUnique.mockResolvedValueOnce({
        features: { ...baseConfig.features, visibilityCaptureMode: 'AMOUNT_UPLOAD' as const },
      });
      const res = await service.setVisibilityCaptureMode(gifsy, { mode: 'PHOTO_APPROVAL' });
      expect(res).toEqual({ mode: 'PHOTO_APPROVAL' });
      const arg = mockPrisma.client.update.mock.calls[0][0];
      expect(arg.data.features.visibilityCaptureMode).toBe('PHOTO_APPROVAL');
    });

    it('VCM4: writes clients.update scoped to the caller clientId + busts the cache', async () => {
      await service.setVisibilityCaptureMode(gifsy, { mode: 'AMOUNT_UPLOAD' });
      expect(mockPrisma.client.update.mock.calls[0][0].where).toEqual({ id: 'deoleo' });
      expect(mockTenant.invalidateCache).toHaveBeenCalledWith('deoleo');
    });

    it('VCM5: writes an audit log entry with the new mode', async () => {
      await service.setVisibilityCaptureMode(gifsy, { mode: 'AMOUNT_UPLOAD' });
      const audit = mockPrisma.auditLog.create.mock.calls[0][0].data;
      expect(audit.action).toBe('UPDATE');
      expect(audit.entityType).toBe('CLIENT_CONFIG');
      expect(audit.actorId).toBe('admin1');
      expect(audit.metadata).toMatchObject({ key: 'visibilityCaptureMode', value: 'AMOUNT_UPLOAD' });
    });

    it('VCM6: propagates NotFoundException when the client row does not exist', async () => {
      mockPrisma.client.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.setVisibilityCaptureMode(gifsy, { mode: 'AMOUNT_UPLOAD' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  // getPointsExpiry / setPointsExpiry — per-tenant default points-expiry config
  // ────────────────────────────────────────────────────────────────────────────
  describe('getPointsExpiry', () => {
    it('returns the active default config expiryDays, tenant-scoped', async () => {
      mockPrisma.pointExpiryConfig.findFirst.mockResolvedValue({ id: 'pe1', expiryDays: 90 });
      const res = await service.getPointsExpiry(clientAdmin);
      expect(mockPrisma.pointExpiryConfig.findFirst.mock.calls[0][0].where).toEqual({
        clientId: 'deoleo',
        isDefault: true,
        isActive: true,
      });
      expect(res).toEqual({ pointsExpiryDays: 90 });
    });

    it('returns null when there is no active default config (never expire)', async () => {
      mockPrisma.pointExpiryConfig.findFirst.mockResolvedValue(null);
      const res = await service.getPointsExpiry(clientAdmin);
      expect(res).toEqual({ pointsExpiryDays: null });
    });
  });

  describe('setPointsExpiry', () => {
    it('positive N + existing default → UPDATE that row to { expiryDays, isActive:true }', async () => {
      mockPrisma.pointExpiryConfig.findFirst.mockResolvedValue({ id: 'pe1', isDefault: true });
      mockPrisma.pointExpiryConfig.update.mockResolvedValue({ id: 'pe1' });
      const res = await service.setPointsExpiry(gifsy, { pointsExpiryDays: 120 });

      // find-then-update scoped to the tenant's default row (no upsert)
      expect(mockPrisma.pointExpiryConfig.findFirst.mock.calls[0][0].where).toEqual({
        clientId: 'deoleo',
        isDefault: true,
      });
      expect(mockPrisma.pointExpiryConfig.update).toHaveBeenCalledWith({
        where: { id: 'pe1' },
        data: { expiryDays: 120, isActive: true },
      });
      expect(mockPrisma.pointExpiryConfig.create).not.toHaveBeenCalled();
      expect(res).toEqual({ pointsExpiryDays: 120 });
    });

    it('positive N + no existing default → CREATE a default row', async () => {
      mockPrisma.pointExpiryConfig.findFirst.mockResolvedValue(null);
      mockPrisma.pointExpiryConfig.create.mockResolvedValue({ id: 'pe2' });
      const res = await service.setPointsExpiry(gifsy, { pointsExpiryDays: 30 });

      const data = mockPrisma.pointExpiryConfig.create.mock.calls[0][0].data;
      expect(data).toEqual({
        clientId: 'deoleo',
        schemeId: null,
        isDefault: true,
        isActive: true,
        expiryDays: 30,
        warningDaysBefore: 7,
      });
      expect(mockPrisma.pointExpiryConfig.update).not.toHaveBeenCalled();
      expect(res).toEqual({ pointsExpiryDays: 30 });
    });

    it('null → DEACTIVATE the default via updateMany (never expire; not deleted)', async () => {
      mockPrisma.pointExpiryConfig.updateMany.mockResolvedValue({ count: 1 });
      const res = await service.setPointsExpiry(gifsy, { pointsExpiryDays: null });

      expect(mockPrisma.pointExpiryConfig.updateMany).toHaveBeenCalledWith({
        where: { clientId: 'deoleo', isDefault: true },
        data: { isActive: false },
      });
      // No find/update/create on the null path
      expect(mockPrisma.pointExpiryConfig.update).not.toHaveBeenCalled();
      expect(mockPrisma.pointExpiryConfig.create).not.toHaveBeenCalled();
      expect(res).toEqual({ pointsExpiryDays: null });
    });

    it('writes a POINT_EXPIRY_CONFIG audit log entry with the new value', async () => {
      mockPrisma.pointExpiryConfig.findFirst.mockResolvedValue(null);
      mockPrisma.pointExpiryConfig.create.mockResolvedValue({ id: 'pe2' });
      await service.setPointsExpiry(gifsy, { pointsExpiryDays: 60 });
      const audit = mockPrisma.auditLog.create.mock.calls[0][0].data;
      expect(audit.action).toBe('UPDATE');
      expect(audit.entityType).toBe('POINT_EXPIRY_CONFIG');
      expect(audit.actorId).toBe('admin1');
      expect(audit.metadata).toMatchObject({ pointsExpiryDays: 60 });
    });

    it('rejects in the operator (gifsy) context — must assume a real tenant first', async () => {
      const gifsyHome = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'gifsy' } as never;
      await expect(
        service.setPointsExpiry(gifsyHome, { pointsExpiryDays: 90 }),
      ).rejects.toBeInstanceOf(BadRequestException);
      // no config write attempted for the pseudo-tenant
      expect(mockPrisma.pointExpiryConfig.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.pointExpiryConfig.create).not.toHaveBeenCalled();
      expect(mockPrisma.pointExpiryConfig.updateMany).not.toHaveBeenCalled();
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  // kycDashboard — GET /v1/admin/dashboard/kyc (KYC program-health aggregation)
  // ────────────────────────────────────────────────────────────────────────────
  describe('nationalHolidays (platform calendar)', () => {
    it('getNationalHolidays returns the gazetted-national defaults when no row exists', async () => {
      mockPrisma.programSetting.findFirst.mockResolvedValue(null);
      const { holidays } = await service.getNationalHolidays();
      expect(holidays).toEqual([
        { date: '2026-01-26', label: 'Republic Day' },
        { date: '2026-08-15', label: 'Independence Day' },
        { date: '2026-10-02', label: 'Gandhi Jayanti' },
      ]);
      // Read from the platform (gifsy) row, not the caller's tenant.
      expect(mockPrisma.programSetting.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { clientId: 'gifsy', settingKey: 'nationalHolidays' } }),
      );
    });

    it('getNationalHolidays normalizes, de-dups and sorts a stored override', async () => {
      mockPrisma.programSetting.findFirst.mockResolvedValue({
        settingValue: [
          { date: '2026-03-21', label: 'Holi' },
          { date: '2026-01-01', label: 'New Year' },
          { date: '2026-01-01', label: 'New Year (dupe)' }, // de-duped: last wins
          { date: 'not-a-date', label: 'junk' }, // dropped
        ],
      });
      const { holidays } = await service.getNationalHolidays();
      expect(holidays).toEqual([
        { date: '2026-01-01', label: 'New Year (dupe)' },
        { date: '2026-03-21', label: 'Holi' },
      ]);
    });

    it('setNationalHolidays (GIFSY) validates, de-dups, sorts, and upserts the platform row', async () => {
      mockPrisma.programSetting.upsert.mockResolvedValue({ id: 'ps' });
      const { holidays } = await service.setNationalHolidays(gifsy, {
        holidays: [
          { date: '2026-03-21', label: '  Holi  ' },
          { date: '2026-01-26', label: 'Republic Day' },
          { date: '2026-01-26', label: 'Republic Day (dupe)' },
        ],
      });
      expect(holidays).toEqual([
        { date: '2026-01-26', label: 'Republic Day (dupe)' },
        { date: '2026-03-21', label: 'Holi' },
      ]);
      const call = mockPrisma.programSetting.upsert.mock.calls[0][0];
      expect(call.where).toEqual({ clientId_settingKey: { clientId: 'gifsy', settingKey: 'nationalHolidays' } });
      expect(call.create.settingValue).toEqual(holidays);
      expect(call.update.settingValue).toEqual(holidays);
    });

    it('setNationalHolidays rejects an impossible calendar date', async () => {
      await expect(
        service.setNationalHolidays(gifsy, { holidays: [{ date: '2026-02-30', label: 'X' }] }),
      ).rejects.toThrow(/Invalid holiday date/);
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    it('setNationalHolidays rejects a blank label', async () => {
      await expect(
        service.setNationalHolidays(gifsy, { holidays: [{ date: '2026-01-26', label: '   ' }] }),
      ).rejects.toThrow(/missing a label/);
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    it('setNationalHolidays forbids a non-GIFSY caller', async () => {
      await expect(
        service.setNationalHolidays(clientAdmin, { holidays: [{ date: '2026-01-26', label: 'X' }] }),
      ).rejects.toThrow(/Gifsy Admin only/);
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });
  });

  describe('reportRecipients (platform store)', () => {
    it('getReportRecipients returns an empty list when no row exists', async () => {
      mockPrisma.programSetting.findFirst.mockResolvedValue(null);
      const { recipients } = await service.getReportRecipients();
      expect(recipients).toEqual({ dailyDigest: [] });
      // Read from the platform (gifsy) row, not the caller's tenant.
      expect(mockPrisma.programSetting.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { clientId: 'gifsy', settingKey: 'reportRecipients' } }),
      );
    });

    it('getReportRecipients normalizes, lowercases, de-dups and drops invalid emails', async () => {
      mockPrisma.programSetting.findFirst.mockResolvedValue({
        settingValue: { dailyDigest: ['Ops@Gifsy.in', 'ops@gifsy.in', 'not-an-email', ''] },
      });
      const { recipients } = await service.getReportRecipients();
      expect(recipients).toEqual({ dailyDigest: ['ops@gifsy.in'] });
    });

    it('getReportRecipients falls back to the UNION of the legacy lists when dailyDigest is absent', async () => {
      mockPrisma.programSetting.findFirst.mockResolvedValue({
        settingValue: {
          creditsPayouts: ['Finance@Gifsy.in', 'ops@gifsy.in'],
          kycActionables: ['OPS@gifsy.in', 'kyc@gifsy.in'],
        },
      });
      const { recipients } = await service.getReportRecipients();
      expect(recipients).toEqual({ dailyDigest: ['finance@gifsy.in', 'ops@gifsy.in', 'kyc@gifsy.in'] });
    });

    it('setReportRecipients (GIFSY) normalizes and upserts the platform row', async () => {
      mockPrisma.programSetting.upsert.mockResolvedValue({ id: 'ps' });
      const { recipients } = await service.setReportRecipients(gifsy, {
        dailyDigest: ['  Finance@Gifsy.in ', 'finance@gifsy.in', 'bad'],
      });
      expect(recipients).toEqual({ dailyDigest: ['finance@gifsy.in'] });
      const call = mockPrisma.programSetting.upsert.mock.calls[0][0];
      expect(call.where).toEqual({
        clientId_settingKey: { clientId: 'gifsy', settingKey: 'reportRecipients' },
      });
      expect(call.create.settingValue).toEqual(recipients);
      expect(call.create.category).toBe('reports');
      expect(call.update.settingValue).toEqual(recipients);
    });

    it('setReportRecipients stores an explicit empty list (no legacy fallback after a save)', async () => {
      mockPrisma.programSetting.upsert.mockResolvedValue({ id: 'ps' });
      const { recipients } = await service.setReportRecipients(gifsy, { dailyDigest: [] });
      expect(recipients).toEqual({ dailyDigest: [] });
      expect(mockPrisma.programSetting.upsert.mock.calls[0][0].update.settingValue).toEqual({ dailyDigest: [] });
    });

    it('getReportRecipients reports the source, the allowed domains and any blocked (non-internal) address', async () => {
      mockPrisma.programSetting.findFirst.mockResolvedValue({
        settingValue: { creditsPayouts: ['finance@gifsy.in', 'cfo@acme.com'] },
      });
      const r = await service.getReportRecipients();
      expect(r).toEqual({
        recipients: { dailyDigest: ['finance@gifsy.in', 'cfo@acme.com'] },
        source: 'legacy',
        allowedDomains: ['gifsy.in'],
        blocked: ['cfo@acme.com'],
      });
      mockPrisma.programSetting.findFirst.mockResolvedValue(null);
      expect((await service.getReportRecipients()).source).toBe('none');
      mockPrisma.programSetting.findFirst.mockResolvedValue({ settingValue: { dailyDigest: [] } });
      expect((await service.getReportRecipients()).source).toBe('saved');
    });

    it('setReportRecipients REFUSES a non-internal address (400 naming it) and writes nothing', async () => {
      await expect(
        service.setReportRecipients(gifsy, { dailyDigest: ['ops@gifsy.in', 'client@deoleo.com', 'x@evil-gifsy.in'] }),
      ).rejects.toThrow(/client@deoleo\.com.*x@evil-gifsy\.in|only internal/i);
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });

    it('setReportRecipients honours REPORTS_RECIPIENT_DOMAINS (comma-separated)', async () => {
      const prev = process.env.REPORTS_RECIPIENT_DOMAINS;
      process.env.REPORTS_RECIPIENT_DOMAINS = 'gifsy.in, @notify.gifsy.in';
      try {
        mockPrisma.programSetting.upsert.mockResolvedValue({ id: 'ps' });
        const r = await service.setReportRecipients(gifsy, { dailyDigest: ['a@notify.gifsy.in', 'b@gifsy.in'] });
        expect(r.recipients.dailyDigest).toEqual(['a@notify.gifsy.in', 'b@gifsy.in']);
        expect(r.allowedDomains).toEqual(['gifsy.in', 'notify.gifsy.in']);
        expect(r.source).toBe('saved');
      } finally {
        if (prev === undefined) delete process.env.REPORTS_RECIPIENT_DOMAINS;
        else process.env.REPORTS_RECIPIENT_DOMAINS = prev;
      }
    });

    it('setReportRecipients forbids a non-GIFSY caller', async () => {
      await expect(
        service.setReportRecipients(clientAdmin, { dailyDigest: ['finance@gifsy.in'] }),
      ).rejects.toThrow(/Gifsy Admin only/);
      expect(mockPrisma.programSetting.upsert).not.toHaveBeenCalled();
    });
  });

  describe('kycDashboard', () => {
    const HOUR = 60 * 60 * 1000;
    // Fixed Friday so the business-hours SLA clock is DETERMINISTIC: every fixture below looks
    // back at most 100h, which from Fri 09 Jan 2026 reaches only to Mon 05 Jan — no weekend or
    // national holiday in that window, so business hours == calendar hours and the within/breached
    // expectations are unchanged by the business-day switch. (Relative-to-real-now fixtures would
    // flip buckets depending on the day the suite runs.)
    const now = new Date('2026-01-09T12:00:00Z').getTime();
    let nowSpy: jest.SpyInstance;
    beforeEach(() => {
      // Mock Date.now() only (not the Date constructor) so kycDashboard's internal `now`
      // matches the fixed `now` above; businessHoursBetween still runs on real Date math.
      nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
      // resolveKycSlaTargets() reads the two SLA-target programSetting rows. No rows → the
      // 24h/96h defaults apply, which is what these fixtures expect. Individual tests may
      // override this to exercise a configured target.
      mockPrisma.programSetting.findMany.mockResolvedValue([]);
    });
    afterEach(() => {
      nowSpy.mockRestore();
    });

    /** Build an addressable-outlet fixture in the shape kycDashboard selects. */
    type Hist = { toStatus: string; createdAt: Date; fromStatus?: string; metadata?: unknown };
    /** The marker the GIFSY-reject fast-track writes on its DRAFT→PENDING_GIFSY row. */
    const FT_META = { fastTrack: 'GIFSY_REJECT_RESUBMISSION', previousSubmissionId: 'prev', stage: 'GIFSY' };
    const outlet = (opts: {
      status?: string | null; // null/undefined → NOT_STARTED (no submission)
      submittedAt?: Date | null;
      approvedAt?: Date | null;
      createdAt?: Date;
      history?: Hist[];
      state?: string | null;
      type?: string | null;
      program?: string | null;
    }) => {
      const sub =
        opts.status == null
          ? null
          : {
              status: opts.status,
              submittedAt: opts.submittedAt ?? null,
              approvedAt: opts.approvedAt ?? null,
              createdAt: opts.createdAt ?? new Date(now),
              statusHistory: opts.history ?? [],
            };
      return {
        id: Math.random().toString(36).slice(2),
        // Preserve an explicit null/'' the caller passes (do NOT ?? it away) so the
        // service's own null-handling (programName ?? 'Unassigned', empty→Unspecified)
        // is what's under test. Only `undefined` falls back to the default.
        state: opts.state === undefined ? 'KA' : opts.state,
        programName: opts.program === undefined ? 'P1' : opts.program,
        outletType: { code: opts.type === undefined ? 'SSS' : opts.type },
        partner: opts.status == null && !opts.history ? null : { kycSubmissions: sub ? [sub] : [] },
      };
    };

    /** Wire all the count/findMany mocks. Defaults model an empty tenant. */
    const wire = (opts: {
      outlets?: ReturnType<typeof outlet>[];
      notInterested?: number;
      inactive?: number;
      reUploadCount?: number;
      totalSubmissions?: number;
      rejectionHistory?: { notes: string | null }[];
      /** Rows returned by the distinct-programs query (the FE dropdown source). */
      programRows?: { programName: string | null }[];
      /** Rows returned by the outlet-type dropdown query (OutletType rows with a live tenant outlet). */
      outletTypeRows?: { code: string }[];
    }) => {
      mockPrisma.outletType.findMany.mockResolvedValue(opts.outletTypeRows ?? []);
      // outlet.findMany serves two queries: the addressable universe and the distinct-programs dropdown
      // source (`distinct` set). Route by shape (with a program filter the catalog is read FIRST).
      mockPrisma.outlet.findMany.mockImplementation((args: { distinct?: unknown }) =>
        Promise.resolve(args?.distinct ? opts.programRows ?? [] : opts.outlets ?? []),
      );
      // count is called 3× in order: notInterested, inactive, then NEVER outlet again.
      mockPrisma.outlet.count
        .mockResolvedValueOnce(opts.notInterested ?? 0)
        .mockResolvedValueOnce(opts.inactive ?? 0);
      mockPrisma.kycSubmission.count
        .mockResolvedValueOnce(opts.reUploadCount ?? 0) // RE_UPLOAD_REQUIRED
        .mockResolvedValueOnce(opts.totalSubmissions ?? 0); // total
      mockPrisma.kycStatusHistory.findMany.mockResolvedValue(opts.rejectionHistory ?? []);
      mockTenant.resolveClient.mockResolvedValue({ slug: 'deoleo' });
    };

    it('coverage formula: approved / addressable * 100, excludes NOT_INTERESTED from denom', async () => {
      wire({
        outlets: [
          outlet({ status: 'APPROVED', submittedAt: new Date(now - 10 * HOUR), approvedAt: new Date(now - 2 * HOUR) }),
          outlet({ status: 'APPROVED', submittedAt: new Date(now - 8 * HOUR), approvedAt: new Date(now - 1 * HOUR) }),
          outlet({ status: null }), // NOT_STARTED
          outlet({ status: 'PENDING_GIFSY' }),
        ],
        notInterested: 5, // must NOT enter the denominator
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.universe.addressableOutlets).toBe(4);
      expect(res.universe.notInterested).toBe(5);
      expect(res.headline.coveragePct).toBe(50); // 2/4
      expect(res.headline.approved).toBe(2);
    });

    it('groups the FULL field-approval chain (SO/ASM/RSM) into pendingField + awaitingGifsy separately', async () => {
      wire({
        outlets: [
          outlet({ status: 'SUBMITTED' }),
          outlet({ status: 'UNDER_REVIEW' }),
          outlet({ status: 'PENDING_SO_APPROVAL' }),
          outlet({ status: 'PENDING_ASM_APPROVAL' }),
          outlet({ status: 'PENDING_RSM_APPROVAL' }),
          outlet({ status: 'PENDING_PENNY_DROP' }),
          outlet({ status: 'PENDING_AGREEMENT' }),
          outlet({ status: 'PENDING_GIFSY' }), // → awaitingGifsy, NOT pendingField
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.headline.pendingField).toBe(7);
      expect(res.headline.awaitingGifsy).toBe(1);
      expect(res.headline.inPipeline).toBe(8);
    });

    it('folds REJECTED/RE_UPLOAD/RESUBMISSION/RE_KYC/SUSPENDED into rejectedOrReupload; DRAFT→inProgress', async () => {
      wire({
        outlets: [
          outlet({ status: 'REJECTED' }),
          outlet({ status: 'RE_UPLOAD_REQUIRED' }),
          outlet({ status: 'RESUBMISSION_REQUIRED' }),
          outlet({ status: 'RE_KYC_REQUIRED' }),
          outlet({ status: 'SUSPENDED' }),
          outlet({ status: 'DRAFT' }),
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.headline.rejectedOrReupload).toBe(5);
      expect(res.funnel.find((s) => s.stage === 'In progress')?.count).toBe(1);
    });

    it('approvalRatePct uses approved / (approved + currently-REJECTED) — re-upload NOT in denom', async () => {
      wire({
        outlets: [
          outlet({ status: 'APPROVED' }),
          outlet({ status: 'APPROVED' }),
          outlet({ status: 'APPROVED' }),
          outlet({ status: 'REJECTED' }),
          outlet({ status: 'RE_UPLOAD_REQUIRED' }), // excluded from the rate denom
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      // 3 / (3 + 1) = 75
      expect(res.headline.approvalRatePct).toBe(75);
    });

    it('per-stage SLA: a >24h field-pending breaches; a >96h gifsy-pending breaches', async () => {
      wire({
        outlets: [
          // field-pending, submitted 30h ago → breach
          outlet({ status: 'SUBMITTED', submittedAt: new Date(now - 30 * HOUR) }),
          // field-pending, submitted 5h ago → within
          outlet({ status: 'PENDING_SO_APPROVAL', submittedAt: new Date(now - 5 * HOUR) }),
          // gifsy-pending, entered PENDING_GIFSY 100h ago → breach
          outlet({
            status: 'PENDING_GIFSY',
            history: [{ toStatus: 'PENDING_GIFSY', createdAt: new Date(now - 100 * HOUR) }],
          }),
          // gifsy-pending, entered PENDING_GIFSY 10h ago → within
          outlet({
            status: 'PENDING_GIFSY',
            history: [{ toStatus: 'PENDING_GIFSY', createdAt: new Date(now - 10 * HOUR) }],
          }),
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.buckets.pendingFieldApproval).toMatchObject({ count: 2, withinSla: 1, breached: 1, slaHours: 24 });
      expect(res.buckets.pendingGifsyApproval).toMatchObject({ count: 2, withinSla: 1, breached: 1, slaHours: 96 });
    });

    it('uses the per-tenant configured field/gifsy SLA targets (not the defaults)', async () => {
      // field target 12h, gifsy target 48h — the bucket comparisons + echoed slaHours follow them.
      mockPrisma.programSetting.findMany.mockResolvedValue([
        { settingKey: 'fieldSlaTargetHours', settingValue: 12 },
        { settingKey: 'gifsySlaTargetHours', settingValue: 48 },
      ]);
      wire({
        outlets: [
          // field-pending 18h → within default 24 but BREACHES the configured 12
          outlet({ status: 'SUBMITTED', submittedAt: new Date(now - 18 * HOUR) }),
          // gifsy-pending 60h → within default 96 but BREACHES the configured 48
          outlet({
            status: 'PENDING_GIFSY',
            history: [{ toStatus: 'PENDING_GIFSY', createdAt: new Date(now - 60 * HOUR) }],
          }),
          // gifsy-pending 20h → within the configured 48
          outlet({
            status: 'PENDING_GIFSY',
            history: [{ toStatus: 'PENDING_GIFSY', createdAt: new Date(now - 20 * HOUR) }],
          }),
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      // resolveKycSlaTargets read the SLA rows for this tenant.
      expect(mockPrisma.programSetting.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { clientId: 'deoleo', settingKey: { in: ['fieldSlaTargetHours', 'gifsySlaTargetHours'] } },
        }),
      );
      expect(res.buckets.pendingFieldApproval).toMatchObject({ count: 1, withinSla: 0, breached: 1, slaHours: 12 });
      expect(res.buckets.pendingGifsyApproval).toMatchObject({ count: 2, withinSla: 1, breached: 1, slaHours: 48 });
    });

    it('gifsy clock RESTARTS on re-entry — timed from the LATEST PENDING_GIFSY entry, not the earliest', async () => {
      wire({
        outlets: [
          // Bounced then re-entered Gifsy: first entry 100h ago (would breach 96), re-entry 10h ago.
          // Latest-entry logic times from 10h ago → within the 96h default (would breach under earliest).
          outlet({
            status: 'PENDING_GIFSY',
            history: [
              { toStatus: 'PENDING_GIFSY', createdAt: new Date(now - 100 * HOUR) },
              { toStatus: 'PENDING_GIFSY', createdAt: new Date(now - 10 * HOUR) },
            ],
          }),
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.buckets.pendingGifsyApproval).toMatchObject({ count: 1, withinSla: 1, breached: 0 });
    });

    it('sla block computes field/gifsy/end-to-end over APPROVED submissions with history', async () => {
      const submittedAt = new Date(now - 50 * HOUR);
      const enteredGifsy = new Date(now - 40 * HOUR); // fieldChain = 10h (<=24 → compliant)
      const approvedAt = new Date(now - 10 * HOUR); // gifsyReview = 30h (<=96 → compliant); e2e = 40h
      wire({
        outlets: [
          outlet({
            status: 'APPROVED',
            submittedAt,
            approvedAt,
            history: [{ toStatus: 'PENDING_GIFSY', createdAt: enteredGifsy }],
          }),
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.sla.fieldChainAvgHours).toBe(10);
      expect(res.sla.gifsyReviewAvgHours).toBe(30);
      expect(res.sla.endToEndAvgHours).toBe(40);
      expect(res.sla.fieldCompliancePct).toBe(100);
      expect(res.sla.gifsyCompliancePct).toBe(100);
      expect(res.sla.sampleSize).toBe(1);
    });

    it('M2: bounced-then-approved — field chain = submitted→FIRST entry, gifsy review = LATEST entry→approval', async () => {
      // A KYC that reached Gifsy, was bounced back to field, reworked, re-entered Gifsy, then
      // approved. The field-chain tile must measure submitted → FIRST hand-off (pure field time),
      // NOT submitted → latest entry (which would wrongly absorb the first Gifsy review + rework).
      const submittedAt = new Date(now - 100 * HOUR);
      const firstEntry = new Date(now - 90 * HOUR); // field chain = 10h (submitted → first hand-off)
      const secondEntry = new Date(now - 30 * HOUR); // re-entry after a bounce (the LATEST)
      const approvedAt = new Date(now - 10 * HOUR); // gifsy review = 20h (latest entry → approval)
      wire({
        outlets: [
          outlet({
            status: 'APPROVED',
            submittedAt,
            approvedAt,
            history: [
              { toStatus: 'PENDING_GIFSY', createdAt: firstEntry },
              { toStatus: 'PENDING_GIFSY', createdAt: secondEntry },
            ],
          }),
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.sla.fieldChainAvgHours).toBe(10); // submitted → FIRST entry (not 70h to latest)
      expect(res.sla.gifsyReviewAvgHours).toBe(20); // LATEST entry → approval
      expect(res.sla.endToEndAvgHours).toBe(90); // submitted → approval, unchanged
    });

    it('GIFSY-reject fast-track (DRAFT→PENDING_GIFSY, no field stage) is EXCLUDED from the field-chain tile', async () => {
      // A fast-tracked KYC skipped the managers: it has NO field stage, so it must not feed a ~0h
      // "field chain" sample (inflating field compliance). Gifsy review + end-to-end still count it.
      const submittedAt = new Date(now - 30 * HOUR);
      const approvedAt = new Date(now - 10 * HOUR);
      const normalSubmitted = new Date(now - 50 * HOUR);
      const normalEntered = new Date(now - 40 * HOUR); // field chain 10h
      wire({
        outlets: [
          outlet({
            status: 'APPROVED',
            submittedAt,
            approvedAt,
            history: [{ fromStatus: 'DRAFT', toStatus: 'PENDING_GIFSY', createdAt: submittedAt, metadata: FT_META }],
          }),
          outlet({
            status: 'APPROVED',
            submittedAt: normalSubmitted,
            approvedAt,
            history: [{ fromStatus: 'PENDING_SO_APPROVAL', toStatus: 'PENDING_GIFSY', createdAt: normalEntered }],
          }),
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.sla.fieldChainAvgHours).toBe(10); // only the normal KYC (not (0+10)/2)
      expect(res.sla.gifsyReviewAvgHours).toBe(25); // (20 + 30) / 2 — both reached Gifsy
      expect(res.sla.sampleSize).toBe(2);
    });

    it('R4: a BARE DRAFT→PENDING_GIFSY edge WITHOUT the fast-track marker is still a field-chain sample', async () => {
      // Only the marker proves the field stage was skipped; an unmarked edge (legacy / hand-written / any other
      // writer) is counted like every other KYC — never silently dropped from the tile.
      const submittedAt = new Date(now - 30 * HOUR);
      const enteredAt = new Date(now - 24 * HOUR); // 6 h field chain
      const approvedAt = new Date(now - 10 * HOUR);
      wire({
        outlets: [
          outlet({
            status: 'APPROVED',
            submittedAt,
            approvedAt,
            history: [{ fromStatus: 'DRAFT', toStatus: 'PENDING_GIFSY', createdAt: enteredAt, metadata: { stage: 'GIFSY' } }],
          }),
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.sla.fieldChainAvgHours).toBe(6);
      // The history select now reads metadata (to see the marker).
      const outletArgs = JSON.stringify(mockPrisma.outlet.findMany.mock.calls);
      expect(outletArgs).toContain('"metadata":true');
    });

    it('a PENDING fast-tracked KYC sits only in the Gifsy bucket (never a field breach)', async () => {
      wire({
        outlets: [
          outlet({
            status: 'PENDING_GIFSY',
            submittedAt: new Date(now - 200 * HOUR),
            history: [{ fromStatus: 'DRAFT', toStatus: 'PENDING_GIFSY', createdAt: new Date(now - 5 * HOUR) }],
          }),
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.buckets.pendingFieldApproval).toMatchObject({ count: 0, breached: 0 });
      expect(res.buckets.pendingGifsyApproval).toMatchObject({ count: 1, withinSla: 1, breached: 0 });
    });

    it('rejection reasons are tenant-filtered in the query and grouped (null→Unspecified, top 8)', async () => {
      wire({
        outlets: [],
        rejectionHistory: [
          { notes: 'Bad PAN' },
          { notes: 'Bad PAN' },
          { notes: 'Blurry cheque' },
          { notes: null },
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      // The history query MUST be tenant-scoped via kycSubmission → user.clientId
      const where = mockPrisma.kycStatusHistory.findMany.mock.calls[0][0].where;
      expect(where.toStatus).toBe('REJECTED');
      expect(where.kycSubmission).toEqual({ user: { clientId: 'deoleo' } });
      expect(res.quality.topRejectionReasons[0]).toEqual({ reason: 'Bad PAN', count: 2 });
      expect(res.quality.topRejectionReasons).toContainEqual({ reason: 'Unspecified', count: 1 });
      expect(res.quality.topRejectionReasons.length).toBeLessThanOrEqual(8);
    });

    it('reUploadRatePct = reUpload / totalSubmissions * 100', async () => {
      wire({ outlets: [], reUploadCount: 3, totalSubmissions: 12 });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.quality.reUploadRatePct).toBe(25);
    });

    it('the addressable outlet query is tenant-scoped + excludes NOT_INTERESTED/deactivated/deleted but KEEPS pending', async () => {
      wire({ outlets: [] });
      await service.kycDashboard(clientAdmin);
      const where = mockPrisma.outlet.findMany.mock.calls[0][0].where;
      expect(where.clientId).toBe('deoleo');
      expect(where.deletedAt).toBeNull();
      // Pending outlets (isActive=false, deactivatedAt=null) MUST stay in the universe;
      // only genuinely-deactivated/NI/deleted are excluded.
      expect(where.deactivatedAt).toBeNull();
      expect(where.isActive).toBeUndefined();
      // kycIntent exclusion uses an explicit OR so NULL rows (the vast majority)
      // are kept — Prisma's bare `{ not }` would drop them.
      expect(where.kycIntent).toBeUndefined();
      expect(where.OR).toEqual([{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }]);
    });

    it('empty tenant → no NaN / divide-by-zero (coverage 0, compliance 100, rate 0)', async () => {
      wire({ outlets: [], notInterested: 0, inactive: 0, reUploadCount: 0, totalSubmissions: 0 });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.universe.addressableOutlets).toBe(0);
      expect(res.headline.coveragePct).toBe(0);
      expect(res.headline.approvalRatePct).toBe(100); // denom 0 → 100
      expect(res.sla.fieldCompliancePct).toBe(100);
      expect(res.sla.gifsyCompliancePct).toBe(100);
      expect(res.sla.endToEndAvgHours).toBe(0);
      expect(res.quality.reUploadRatePct).toBe(0);
      expect(res.scope.tenant).toBe('deoleo');
      expect(typeof res.scope.generatedAt).toBe('string');
      // no NaN anywhere in the headline numbers
      for (const v of [res.headline.coveragePct, res.headline.approvalRatePct, res.headline.inPipeline]) {
        expect(Number.isNaN(v)).toBe(false);
      }
    });

    it('coverageBy groups by state/type/program with per-group coveragePct, empty key → Unspecified', async () => {
      wire({
        outlets: [
          outlet({ status: 'APPROVED', state: 'KA', type: 'SSS', program: 'P1' }),
          outlet({ status: 'PENDING_GIFSY', state: 'KA', type: 'SSS', program: 'P1' }),
          outlet({ status: 'APPROVED', state: '', type: 'WHOLESALER', program: null }),
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      const ka = res.coverageBy.state.find((e) => e.key === 'KA');
      expect(ka).toEqual({ key: 'KA', addressable: 2, approved: 1, coveragePct: 50 });
      // empty state string → 'Unspecified'
      expect(res.coverageBy.state.some((e) => e.key === 'Unspecified')).toBe(true);
      // null programName falls back to 'Unassigned' on the outlet, which is a non-empty key
      expect(res.coverageBy.program.some((e) => e.key === 'Unassigned')).toBe(true);
    });

    it('the funnel array is ordered Not started → In progress → Submitted → Pending Gifsy → Approved', async () => {
      wire({
        outlets: [
          outlet({ status: null }), // not started
          outlet({ status: 'DRAFT' }), // in progress
          outlet({ status: 'SUBMITTED' }), // field
          outlet({ status: 'PENDING_GIFSY' }),
          outlet({ status: 'APPROVED' }),
        ],
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.funnel.map((f) => f.stage)).toEqual([
        'Not started',
        'In progress',
        'Submitted (field approval)',
        'Pending Gifsy',
        'Approved',
      ]);
      expect(res.funnel.map((f) => f.count)).toEqual([1, 1, 1, 1, 1]);
    });

    /** The universe pull = the first NON-distinct outlet.findMany. */
    const universeCall = () =>
      mockPrisma.outlet.findMany.mock.calls.find((c: [{ distinct?: unknown }]) => !c[0].distinct)![0];
    const GOLD_ROWS = [{ programName: 'Gold Programme' }, { programName: 'Gold Programme ' }, { programName: 'Silver Scheme' }];
    const GOLD_IN = { in: ['Gold Programme', 'Gold Programme '] };
    const LIVE = {
      deletedAt: null,
      deactivatedAt: null,
      OR: [{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }],
    };

    it('D2 programName filter scopes the outlet universe + counts by EVERY whitespace variant', async () => {
      wire({ outlets: [], notInterested: 0, inactive: 0, programRows: GOLD_ROWS });
      const res = await service.kycDashboard(clientAdmin, 'Gold Programme');

      // Addressable universe folds to the selected program (this is what makes every
      // outlet-derived metric — headline, funnel, buckets, SLA, coverageBy — scope).
      const findManyWhere = universeCall().where;
      expect(findManyWhere.clientId).toBe('deoleo');
      expect(findManyWhere.programName).toEqual(GOLD_IN);

      // notInterested (call 0) + inactive (call 1) counts scope too, so the universe tile matches.
      expect(mockPrisma.outlet.count.mock.calls[0][0].where.programName).toEqual(GOLD_IN);
      expect(mockPrisma.outlet.count.mock.calls[1][0].where.programName).toEqual(GOLD_IN);
      expect(res.availablePrograms).toEqual(['Gold Programme', 'Silver Scheme']); // trimmed + distinct
    });

    it('D2 programName filter scopes quality/rejection via partner→LIVE outlets (same rule as Overview)', async () => {
      // WAYS-OF-WORKING #2: reUpload / total-submission / rejection queries are keyed off
      // kycSubmission→user, NOT the outlet list — so they must be scoped independently or the
      // quality numbers would disagree with the filtered headline.
      wire({ outlets: [], reUploadCount: 0, totalSubmissions: 0, rejectionHistory: [], programRows: GOLD_ROWS });
      await service.kycDashboard(clientAdmin, 'Gold Programme', 'all');

      const scope = { partner: { outlets: { some: { programName: GOLD_IN, ...LIVE } } } };

      // reUpload count (call 0) + total submissions (call 1)
      expect(mockPrisma.kycSubmission.count.mock.calls[0][0].where).toEqual({
        user: { clientId: 'deoleo' },
        status: 'RE_UPLOAD_REQUIRED',
        ...scope,
      });
      expect(mockPrisma.kycSubmission.count.mock.calls[1][0].where).toEqual({
        user: { clientId: 'deoleo' },
        ...scope,
      });

      // rejection-reason history
      expect(mockPrisma.kycStatusHistory.findMany.mock.calls[0][0].where).toEqual({
        toStatus: 'REJECTED',
        kycSubmission: { user: { clientId: 'deoleo' }, ...scope },
      });
    });

    describe('dashboard month', () => {
      // The suite's fixed clock is in `now`'s IST month; "earlier" = approvals ~40 days before it (the month before).
      const thisMonth = istMonthKey(new Date(now));
      const approvedNow = () =>
        outlet({ status: 'APPROVED', submittedAt: new Date(now - 10 * HOUR), approvedAt: new Date(now - 2 * HOUR),
          history: [{ toStatus: 'PENDING_GIFSY', createdAt: new Date(now - 6 * HOUR) }] });
      const approvedEarlier = () =>
        outlet({ status: 'APPROVED', submittedAt: new Date(now - 41 * 24 * HOUR), approvedAt: new Date(now - 40 * 24 * HOUR),
          history: [{ toStatus: 'PENDING_GIFSY', createdAt: new Date(now - 40.5 * 24 * HOUR) }] });

      it('a month: SLA samples = KYCs APPROVED in that month; approvedInMonth counts them; snapshots unchanged', async () => {
        wire({ outlets: [approvedNow(), approvedEarlier(), outlet({ status: 'PENDING_GIFSY' })], reUploadCount: 1, totalSubmissions: 4 });
        const month = await service.kycDashboard(clientAdmin, undefined, thisMonth);
        expect(month.sla.sampleSize).toBe(1);
        expect(month.sla.endToEndAvgHours).toBe(8);
        expect(month.approvedInMonth).toBe(1);
        expect(month.monthFilter).toEqual({ month: thisMonth, currentMonth: thisMonth });

        jest.clearAllMocks();
        mockPrisma.programSetting.findMany.mockResolvedValue([]);
        wire({ outlets: [approvedNow(), approvedEarlier(), outlet({ status: 'PENDING_GIFSY' })], reUploadCount: 1, totalSubmissions: 4 });
        const all = await service.kycDashboard(clientAdmin, undefined, 'all');
        expect(all.sla.sampleSize).toBe(2);
        expect(all.approvedInMonth).toBeNull();
        expect(all.monthFilter.month).toBe('all');
        // Snapshots: identical whatever the month.
        expect(month.headline).toEqual(all.headline);
        expect(month.funnel).toEqual(all.funnel);
        expect(month.buckets).toEqual(all.buckets);
        expect(month.universe).toEqual(all.universe);
        expect(month.coverageBy).toEqual(all.coverageBy);
        expect(month.quality.reUploadRatePct).toBe(all.quality.reUploadRatePct);
      });

      it('rejection reasons = rejections recorded in the month (KycStatusHistory.createdAt, IST bounds); All time = no date filter', async () => {
        wire({ outlets: [] });
        await service.kycDashboard(clientAdmin, undefined, thisMonth);
        const { start, endExclusive } = istMonthBounds(thisMonth);
        expect(mockPrisma.kycStatusHistory.findMany.mock.calls[0][0].where.createdAt).toEqual({ gte: start, lt: endExclusive });

        jest.clearAllMocks();
        mockPrisma.programSetting.findMany.mockResolvedValue([]);
        wire({ outlets: [] });
        await service.kycDashboard(clientAdmin, undefined, 'all');
        expect(mockPrisma.kycStatusHistory.findMany.mock.calls[0][0].where).toEqual({
          toStatus: 'REJECTED',
          kycSubmission: { user: { clientId: 'deoleo' } },
        });
      });

      it('no month → the current IST month (default); an invalid month → 400', async () => {
        wire({ outlets: [approvedNow(), approvedEarlier()] });
        const res = await service.kycDashboard(clientAdmin);
        expect(res.monthFilter.month).toBe(thisMonth);
        expect(res.sla.sampleSize).toBe(1);
        await expect(service.kycDashboard(clientAdmin, undefined, '2026-13')).rejects.toBeInstanceOf(BadRequestException);
      });
    });

    it('no programName leaves every query UNSCOPED (default dashboard unchanged)', async () => {
      wire({ outlets: [] });
      await service.kycDashboard(clientAdmin);

      expect(mockPrisma.outlet.findMany.mock.calls[0][0].where.programName).toBeUndefined();
      expect(mockPrisma.outlet.count.mock.calls[0][0].where.programName).toBeUndefined();
      expect(mockPrisma.outlet.count.mock.calls[1][0].where.programName).toBeUndefined();
      // submission queries carry ONLY the tenant filter — no partner/program scope
      expect(mockPrisma.kycSubmission.count.mock.calls[0][0].where).toEqual({
        user: { clientId: 'deoleo' },
        status: 'RE_UPLOAD_REQUIRED',
      });
      expect(mockPrisma.kycSubmission.count.mock.calls[1][0].where).toEqual({ user: { clientId: 'deoleo' } });
      expect(mockPrisma.kycStatusHistory.findMany.mock.calls[0][0].where.kycSubmission).toEqual({
        user: { clientId: 'deoleo' },
      });
    });

    it('treats ONLY empty / whitespace as no filter (no ALL special-case)', async () => {
      for (const arg of ['', '   ', undefined] as const) {
        jest.clearAllMocks();
        mockPrisma.programSetting.findMany.mockResolvedValue([]);
        wire({ outlets: [] });
        await service.kycDashboard(clientAdmin, arg);
        expect(mockPrisma.outlet.findMany.mock.calls[0][0].where.programName).toBeUndefined();
        expect(mockPrisma.kycSubmission.count.mock.calls[0][0].where.partner).toBeUndefined();
      }
    });

    it("no longer special-cases 'ALL' — a program literally named ALL now filters", async () => {
      wire({ outlets: [], programRows: [{ programName: 'ALL' }] });
      await service.kycDashboard(clientAdmin, 'ALL');
      expect(universeCall().where.programName).toEqual({ in: ['ALL'] });
      expect(mockPrisma.kycSubmission.count.mock.calls[0][0].where.partner).toEqual({
        outlets: { some: { programName: { in: ['ALL'] }, ...LIVE } },
      });
    });

    it('D2 an unknown program matches nothing (`in: []`), never an error', async () => {
      wire({ outlets: [], programRows: GOLD_ROWS });
      await service.kycDashboard(clientAdmin, 'Platinum');
      expect(universeCall().where.programName).toEqual({ in: [] });
    });

    it('returns availablePrograms — the FULL distinct program list, sorted, filter-independent', async () => {
      // The dropdown source must be the WHOLE tenant program list even when a filter is active, so
      // the distinct query IGNORES the program filter and reads all non-null programNames.
      wire({
        outlets: [outlet({ status: 'APPROVED', program: 'Gold Programme' })],
        programRows: [{ programName: 'Gold Programme' }, { programName: 'Silver Scheme' }],
      });
      const res = await service.kycDashboard(clientAdmin, 'Gold Programme');

      // The distinct-programs query (2nd outlet.findMany call) is tenant-scoped, non-null, distinct,
      // sorted — and carries NO programName equality filter.
      const distinctCall = mockPrisma.outlet.findMany.mock.calls.find((c: [{ distinct?: unknown }]) => !!c[0].distinct)![0];
      expect(distinctCall.where).toEqual({ clientId: 'deoleo', deletedAt: null, programName: { not: null } });
      expect(distinctCall.distinct).toEqual(['programName']);
      expect(distinctCall.orderBy).toEqual({ programName: 'asc' });

      // Response carries the full list even though the dashboard itself is scoped to one program.
      expect(res.availablePrograms).toEqual(['Gold Programme', 'Silver Scheme']);
    });

    it('availablePrograms drops blank/whitespace program names defensively', async () => {
      wire({
        outlets: [],
        programRows: [{ programName: 'Gold Programme' }, { programName: '   ' }, { programName: '' }],
      });
      const res = await service.kycDashboard(clientAdmin);
      expect(res.availablePrograms).toEqual(['Gold Programme']);
    });

    describe('outletType filter', () => {
      /** Emulate the DB applying the universe `where` (program variants + outlet-type code) to a fixture roster. */
      const wireRoster = (roster: ReturnType<typeof outlet>[], extra: Parameters<typeof wire>[0] = {}) => {
        wire({ ...extra, outlets: [] });
        mockPrisma.outlet.findMany.mockImplementation(
          (args: { distinct?: unknown; where?: { programName?: { in: string[] }; outletType?: { code: string } } }) => {
            if (args?.distinct) return Promise.resolve(extra.programRows ?? []);
            const w = args?.where ?? {};
            return Promise.resolve(
              roster.filter(
                (o) =>
                  (!w.programName || w.programName.in.includes(o.programName as string)) &&
                  (!w.outletType || o.outletType.code === w.outletType.code),
              ),
            );
          },
        );
      };
      const roster = () => [
        outlet({ status: 'APPROVED', type: 'SSS', state: 'KA', submittedAt: new Date(now - 10 * HOUR), approvedAt: new Date(now - 2 * HOUR) }),
        outlet({ status: 'PENDING_GIFSY', type: 'SSS', state: 'KA' }),
        outlet({ status: null, type: 'WHOLESALER', state: 'MH' }),
        outlet({ status: 'SUBMITTED', type: 'WHOLESALER', state: 'MH', submittedAt: new Date(now - 2 * HOUR) }),
        outlet({ status: 'APPROVED', type: 'WHOLESALER', state: 'MH', program: 'Gold Programme', submittedAt: new Date(now - 10 * HOUR), approvedAt: new Date(now - 2 * HOUR) }),
      ];
      const TYPE_ROWS = [{ code: 'WHOLESALER' }, { code: 'SSS' }, { code: 'SSS' }, { code: '  ' }];
      const stripVolatile = (r: Awaited<ReturnType<AdminCoreService['kycDashboard']>>) => ({
        ...r,
        scope: { ...r.scope, generatedAt: 'X' },
      });

      it('scopes EVERY outlet-derived section (universe, headline, funnel, buckets, SLA, coverageBy) to the type', async () => {
        wireRoster(roster(), { outletTypeRows: TYPE_ROWS });
        const res = await service.kycDashboard(clientAdmin, undefined, 'all', 'WHOLESALER');

        // Universe query + both informational counts carry the type (exact code match).
        expect(universeCall().where.outletType).toEqual({ code: 'WHOLESALER' });
        expect(mockPrisma.outlet.count.mock.calls[0][0].where.outletType).toEqual({ code: 'WHOLESALER' });
        expect(mockPrisma.outlet.count.mock.calls[1][0].where.outletType).toEqual({ code: 'WHOLESALER' });
        // Never isActive:true; the live condition stays OR-wrapped.
        expect('isActive' in universeCall().where).toBe(false);
        expect(universeCall().where.OR).toEqual(LIVE.OR);

        expect(res.universe.addressableOutlets).toBe(3);
        expect(res.headline).toMatchObject({ approved: 1, notStarted: 1, pendingField: 1, awaitingGifsy: 0, coveragePct: 33.3 });
        expect(res.funnel.map((f) => f.count)).toEqual([1, 0, 1, 0, 1]);
        expect(res.buckets.pendingFieldApproval.count).toBe(1);
        expect(res.buckets.pendingGifsyApproval.count).toBe(0);
        expect(res.sla.sampleSize).toBe(1); // only the approved WHOLESALER outlet (the approved SSS one is out of scope)
        expect(res.coverageBy.outletType).toEqual([{ key: 'WHOLESALER', addressable: 3, approved: 1, coveragePct: 33.3 }]);
        expect(res.coverageBy.state.map((s) => s.key)).toEqual(['MH']);
        expect(res.notOutletTypeScoped).toEqual([]);
      });

      it('scopes quality / rejection through the submitting partner\'s LIVE outlets of that type', async () => {
        wireRoster([], { outletTypeRows: TYPE_ROWS });
        await service.kycDashboard(clientAdmin, undefined, 'all', 'SSS');
        const scope = { partner: { outlets: { some: { outletType: { code: 'SSS' }, ...LIVE } } } };
        expect(mockPrisma.kycSubmission.count.mock.calls[0][0].where).toEqual({
          user: { clientId: 'deoleo' },
          status: 'RE_UPLOAD_REQUIRED',
          ...scope,
        });
        expect(mockPrisma.kycSubmission.count.mock.calls[1][0].where).toEqual({ user: { clientId: 'deoleo' }, ...scope });
        expect(mockPrisma.kycStatusHistory.findMany.mock.calls[0][0].where).toEqual({
          toStatus: 'REJECTED',
          kycSubmission: { user: { clientId: 'deoleo' }, ...scope },
        });
      });

      it('program + outletType = AND on the SAME outlet (universe and partner scope)', async () => {
        wireRoster(roster(), { programRows: GOLD_ROWS, outletTypeRows: TYPE_ROWS });
        const res = await service.kycDashboard(clientAdmin, 'Gold Programme', 'all', 'WHOLESALER');
        expect(universeCall().where).toMatchObject({ programName: GOLD_IN, outletType: { code: 'WHOLESALER' } });
        expect(mockPrisma.kycSubmission.count.mock.calls[0][0].where.partner).toEqual({
          outlets: { some: { programName: GOLD_IN, outletType: { code: 'WHOLESALER' }, ...LIVE } },
        });
        expect(res.universe.addressableOutlets).toBe(1);
        expect(res.headline.approved).toBe(1);
      });

      it('an unknown outlet type is not an error — it matches no outlet (zeros)', async () => {
        wireRoster(roster(), { outletTypeRows: TYPE_ROWS });
        const res = await service.kycDashboard(clientAdmin, undefined, 'all', 'NOPE');
        expect(universeCall().where.outletType).toEqual({ code: 'NOPE' });
        expect(res.universe.addressableOutlets).toBe(0);
        expect(res.headline).toMatchObject({ approved: 0, inPipeline: 0, notStarted: 0, coveragePct: 0 });
        expect(res.funnel.every((f) => f.count === 0)).toBe(true);
        expect(res.coverageBy.outletType).toEqual([]);
        expect(res.availableOutletTypes).toEqual(['SSS', 'WHOLESALER']);
      });

      it('availableOutletTypes = distinct non-blank live-outlet type codes, sorted, unaffected by the filters', async () => {
        for (const args of [[undefined, undefined], ['Gold Programme', 'SSS'], [undefined, 'NOPE']] as const) {
          jest.clearAllMocks();
          mockPrisma.programSetting.findMany.mockResolvedValue([]);
          wireRoster(roster(), { programRows: GOLD_ROWS, outletTypeRows: TYPE_ROWS });
          const res = await service.kycDashboard(clientAdmin, args[0], 'all', args[1]);
          expect(res.availableOutletTypes).toEqual(['SSS', 'WHOLESALER']);
          expect(mockPrisma.outletType.findMany).toHaveBeenCalledTimes(1);
          expect(mockPrisma.outletType.findMany.mock.calls[0][0]).toEqual({
            where: { outlets: { some: { clientId: 'deoleo', ...LIVE } } },
            select: { code: true },
          });
        }
      });

      it('absent / blank outletType → every query exactly as before and the same response', async () => {
        const responses: unknown[] = [];
        for (const t of [undefined, '', '   '] as const) {
          jest.clearAllMocks();
          mockPrisma.programSetting.findMany.mockResolvedValue([]);
          wireRoster(roster(), { outletTypeRows: TYPE_ROWS });
          const res = await service.kycDashboard(clientAdmin, undefined, 'all', t);
          responses.push(stripVolatile(res));
          expect(universeCall().where).toEqual({ clientId: 'deoleo', ...LIVE });
          expect(mockPrisma.outlet.count.mock.calls[0][0].where).toEqual({ clientId: 'deoleo', deletedAt: null, kycIntent: 'NOT_INTERESTED' });
          expect(mockPrisma.outlet.count.mock.calls[1][0].where).toEqual({
            clientId: 'deoleo', deletedAt: null, deactivatedAt: { not: null }, OR: LIVE.OR,
          });
          expect(mockPrisma.kycSubmission.count.mock.calls[1][0].where).toEqual({ user: { clientId: 'deoleo' } });
          expect(mockPrisma.kycStatusHistory.findMany.mock.calls[0][0].where).toEqual({
            toStatus: 'REJECTED',
            kycSubmission: { user: { clientId: 'deoleo' } },
          });
        }
        expect(responses[1]).toEqual(responses[0]);
        expect(responses[2]).toEqual(responses[0]);
        // Unfiltered numbers = the whole roster; the only additions to the payload are the two new keys.
        const r0 = responses[0] as { universe: { addressableOutlets: number }; notOutletTypeScoped: string[] };
        expect(r0.universe.addressableOutlets).toBe(5);
        expect(Object.keys(r0)).toEqual([
          'scope', 'monthFilter', 'approvedInMonth', 'approvedInMonthSplit', 'availablePrograms', 'availableOutletTypes', 'notOutletTypeScoped',
          'universe', 'headline', 'funnel', 'buckets', 'sla', 'quality', 'coverageBy',
        ]);
      });

      it('a repeated or over-long outletType → 400 before any query runs', async () => {
        await expect(service.kycDashboard(clientAdmin, undefined, 'all', ['SSS', 'WHOLESALER'])).rejects.toBeInstanceOf(
          BadRequestException,
        );
        await expect(service.kycDashboard(clientAdmin, undefined, 'all', 'x'.repeat(201))).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(mockPrisma.outlet.findMany).not.toHaveBeenCalled();
        expect(mockPrisma.kycSubmission.count).not.toHaveBeenCalled();
      });
    });
  });
});
