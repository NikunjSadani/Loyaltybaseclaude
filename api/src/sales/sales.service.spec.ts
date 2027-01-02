// Unit tests for SalesService — ported sales-org domain.
// Covers the hierarchy ownership / cross-tenant IDOR guard (isSelfOrDescendant)
// and tenant scoping (clientId from the JWT) on the ported real routes.
// Run: npx jest src/sales/sales.service.spec.ts

import 'reflect-metadata'; // polyfill Reflect.getMetadata for the @Roles SO-gate assertion
import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SalesService, flooredScore, aggregateTargetMet, scoreStatusOf, isSalesTargetOutlet } from './sales.service';
import { SalesController } from './sales.controller';
import { RolesGuard } from '../common/guards/roles.guard';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { isSelfOrDescendant } from './sales-hierarchy-access.helper';
import { currentMonthKey } from '../targets/targets.helpers';
import { currentWindowKey } from '../visibility/visibility-window.helper';
import { visibilityOutOfScopeReason } from '../visibility/visibility-scope.helper';
import { VisibilityGuideService } from '../visibility/visibility-guide.service';
import { VisibilityMediaService } from '../visibility/visibility-media.service';

const mockPrisma = {
  salesUser: { findFirst: jest.fn(), findMany: jest.fn() },
  salesUserAssignment: { findMany: jest.fn() },
  outletTarget: { findFirst: jest.fn(), findMany: jest.fn() },
  outletSalesRecord: { findFirst: jest.fn(), findMany: jest.fn() },
  kpiDef: { findMany: jest.fn() },
  salesHierarchyLevel: { findFirst: jest.fn(), findMany: jest.fn() },
  // Used by resolveGroupPan (owner-group PAN resolution) for the KYC pre-fill in buildOutlets.
  channelPartner: { findUnique: jest.fn(), findFirst: jest.fn() },
  outlet: { findFirst: jest.fn(), findMany: jest.fn() },
  // Used by resolveGroupCarryForwardDocs (group GST-cert/cheque inheritability booleans).
  // findMany: the per-row `pendingKyc` read (kyc-pending.helper) — default none in flight.
  kycSubmission: { findFirst: jest.fn(), findMany: jest.fn() },
  // Current-window APPROVED captures for the VISIBILITY pseudo-KPI (team-view).
  visibilityCapture: { findMany: jest.fn() },
  // Campaign-scope tenants only (two capture streams): the live campaign memberships of the window's month.
  visibilityCampaignOutlet: { findMany: jest.fn() },
  // Visibility Guide: /sales/me's `visibilityGuideEnabled` (REAL VisibilityGuideService over this mock; default = no row).
  visibilityGuide: { findUnique: jest.fn() },
  visibilityGuideVersion: { findMany: jest.fn() },
  visibilityGuideCampaign: { findMany: jest.fn() },
  // Sub-Stockist KYC policy (SUBSTOCKIST-KYC.md §3): ONE batched read on the /sales/outlets list (default: none).
  outletTypeClientConfig: { findMany: jest.fn() },
};

// TenantService.resolveClient feeds the DB-backed feature blob into /sales/me
// (§A-DOMAIN "P5"). resolveVisibilityEnabled gates the VISIBILITY pseudo-KPI (default OFF so
// the pre-visibility team-view tests stay byte-identical).
const TENANT_FEATURES = { salesTeamApp: true, walletModule: true };
const mockTenant = { resolveClient: jest.fn(), resolveVisibilityEnabled: jest.fn(), resolveVisibilityCaptureMode: jest.fn() };

// TenantSettingsService.getEffectiveSettings supplies the visibilityConfig (outletScope +
// frequencyPerMonth) the team-view reads when visibility is enabled.
const mockTenantSettings = { getEffectiveSettings: jest.fn() };
const VIS_CONFIG = {
  outletScope: ['SSS'],
  frequencyPerMonth: 1,
  allowedSalesLevels: ['ISR'],
  geoFence: { enabled: false, radiusMeters: 50 },
};

const caller: JwtPayload = { sub: 'user-mgr', role: 'SALES', clientId: 'deoleo', phone: '', name: '' };

describe('SalesService', () => {
  let service: SalesService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTenant.resolveClient.mockResolvedValue({ features: TENANT_FEATURES });
    // Default: visibility OFF → the VISIBILITY pseudo-KPI is absent everywhere (byte-identical).
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(false);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');
    mockTenantSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: VIS_CONFIG });
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
    mockPrisma.kycSubmission.findMany.mockResolvedValue([]);
    mockPrisma.visibilityGuide.findUnique.mockResolvedValue(null);
    mockPrisma.visibilityGuideVersion.findMany.mockResolvedValue([]);
    mockPrisma.visibilityGuideCampaign.findMany.mockResolvedValue([]);
    mockPrisma.outletTypeClientConfig.findMany.mockResolvedValue([]);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SalesService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockTenantSettings },
        // The REAL guide service (its 60 s per-client cache included); media is unused by isGuideEnabled.
        VisibilityGuideService,
        { provide: VisibilityMediaService, useValue: {} },
      ],
    }).compile();
    service = module.get(SalesService);
  });

  describe('getTeam', () => {
    it('scopes the lookup to the caller and their tenant', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      const res = await service.getTeam(caller);
      const where = mockPrisma.salesUser.findFirst.mock.calls[0][0].where;
      expect(where).toEqual({
        userId: 'user-mgr',
        user: { clientId: 'deoleo' },
        deletedAt: null,
      });
      // No SalesUser → empty team, not an error.
      expect(res).toEqual({ salesUser: null, members: [] });
    });

    it('maps subordinates into member rows (incl. the whole-subtree rollup fields)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'mgr1',
        employeeCode: 'E1',
        region: 'North',
        zone: null,
        hierarchyLevel: { code: 'ASM', name: 'Area Sales Manager', level: 2 },
        subordinates: [
          {
            id: 'sub1',
            employeeCode: 'E2',
            region: 'NCR',
            zone: null,
            joinedAt: new Date('2024-01-01T00:00:00.000Z'),
            user: { name: 'Sub One', phone: '9900000041' },
            hierarchyLevel: { code: 'SO', name: 'Sales Officer', level: 1 },
            _count: { subordinates: 3 },
          },
        ],
      });
      // buildTeamRollups: edges → assignments → kpiDef → primary maps.
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'mgr1', reportingToId: null, userId: 'u-mgr1' },
        { id: 'sub1', reportingToId: 'mgr1', userId: 'u-sub1' },
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]); // no outlets
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);              // no KPIs
      mockPrisma.outletTarget.findMany.mockResolvedValue([]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);

      const res = await service.getTeam(caller);
      expect(res.members).toEqual([
        {
          id: 'sub1',
          employeeCode: 'E2',
          name: 'Sub One',
          mobile: '9900000041', // employee phone — shown under the name in the team list
          role: 'SO',
          roleLabel: 'Sales Officer',
          territory: 'NCR',
          teamSize: 3,
          // sub1 has no downline of its own → its branch is just itself.
          submitterUserIds: ['u-sub1'],
          // Filing-time branch keys (K1 follow-up): a direct report → just its own SalesUser id.
          branchKeys: ['sub1'],
          joinedAt: '2024-01-01T00:00:00.000Z',
          // No outlets/targets → rollup is all-zero (but the FIELDS are present).
          outlets: 0,
          kycDone: 0,
          kycPending: 0,
          targetValue: 0,
          targetPct: 0,
        },
      ]);
    });

    it('a VACANT position never shows its synthetic "__vacant__:<code>" login phone as a mobile (Deoleo My Team)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'mgr1', employeeCode: 'E1', region: 'North', zone: null,
        hierarchyLevel: { code: 'ASM', name: 'Area Sales Manager', level: 2 },
        subordinates: [
          {
            id: 'sub1', employeeCode: 'E2', region: 'NCR', zone: null, joinedAt: new Date('2024-01-01T00:00:00.000Z'),
            user: { name: '(vacant) E2', phone: '__vacant__:E2' },
            hierarchyLevel: { code: 'SO', name: 'Sales Officer', level: 1 },
            _count: { subordinates: 0 },
          },
        ],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'mgr1', reportingToId: null, userId: 'u-mgr1' },
        { id: 'sub1', reportingToId: 'mgr1', userId: 'u-sub1' },
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);

      const res = await service.getTeam(caller);
      expect(res.members[0].mobile).toBe('');
      expect(JSON.stringify(res)).not.toContain('__vacant__');
    });

    it("rolls up each direct member's WHOLE SUBTREE (outlets/kyc/target) for the summary tiles", async () => {
      // Viewer mgr1 has one direct subordinate sub1; sub1 in turn manages sub2.
      // sub1 is assigned outlet O1 (APPROVED KYC); sub2 is assigned outlet O2
      // (NOT_STARTED, partner-less). The rollup on sub1 must roll up its WHOLE
      // subtree {sub1, sub2}: 2 outlets, 1 KYC done, 1 pending, and the primary-KPI
      // target/achieved summed over O1+O2.
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'mgr1',
        employeeCode: 'E1',
        region: 'North',
        zone: null,
        hierarchyLevel: { code: 'ASM', name: 'Area Sales Manager', level: 2 },
        subordinates: [
          {
            id: 'sub1',
            employeeCode: 'E2',
            region: 'NCR',
            zone: null,
            joinedAt: new Date('2024-01-01T00:00:00.000Z'),
            user: { name: 'Sub One', phone: '9900000041' },
            hierarchyLevel: { code: 'SO', name: 'Sales Officer', level: 1 },
            _count: { subordinates: 1 },
          },
        ],
      });
      // edges: mgr1 → sub1 → sub2 (sub2 is sub1's downline, NOT a direct member).
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'mgr1', reportingToId: null, userId: 'u-mgr1' },
        { id: 'sub1', reportingToId: 'mgr1', userId: 'u-sub1' },
        { id: 'sub2', reportingToId: 'sub1', userId: 'u-sub2' },
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        {
          salesUserId: 'sub1',
          outlet: {
            id: 'o1', outletCode: 'O1',
            isActive: true, // APPROVED → active → in the target-% set
            partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] },
          },
        },
        {
          salesUserId: 'sub2',
          outlet: {
            id: 'o2', outletCode: 'O2',
            isActive: false, // PENDING/partner-less → NOT active → EXCLUDED from target-%
            partner: null, // partner-less → NOT_STARTED → pending
          },
        },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'SALES', isPrimary: true }]);
      // primaryMapsForMonth: target then achievement reads. Both O1 AND O2 carry
      // target/achievement rows (sibling upload-relaxation now uploads non-approved
      // outlets too) — but only the ACTIVE outlet (O1) may count toward the target %.
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', targetValues: { SALES: 100 } },
        { outletCode: 'O2', targetValues: { SALES: 100 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', kpiValues: { SALES: 80 } },
        { outletCode: 'O2', kpiValues: { SALES: 40 } },
      ]);

      const res = await service.getTeam(caller);
      const sub1 = res.members.find((m: { id: string }) => m.id === 'sub1')!;
      expect(sub1).toMatchObject({
        // Branch submitter set = the member + its WHOLE downline (sub1 + sub2) — drives
        // the KYC-list "pick a manager → see their whole branch" filter.
        submitterUserIds: expect.arrayContaining(['u-sub1', 'u-sub2']),
        // COUNTS stay all-inclusive (approved + pending outlets both count).
        outlets: 2,        // O1 + O2 across the subtree {sub1, sub2}
        kycDone: 1,        // O1 APPROVED
        kycPending: 1,     // O2 NOT_STARTED (partner-less)
        // Target % is APPROVED+ACTIVE only → O1 alone (O2's target/ach are dropped).
        targetValue: 100,  // O1 only (O2 inactive → excluded)
        targetPct: 80,     // round(100 * 80 / 100)
      });

      // The assignment query is bounded by the viewer's whole subtree (no N+1
      // per-member queries) and only loads active outlets.
      const aWhere = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      expect(aWhere.salesUserId.in.sort()).toEqual(['mgr1', 'sub1', 'sub2']);
      expect(aWhere.unassignedAt).toBeNull();
      // Regression guard: must NOT add an `outlet:{isActive:true}` filter — outlets are
      // created isActive:false (PENDING) until KYC approval, so filtering it out would
      // under-count "Outlets" vs /sales/outlets and zero out "KYC Pending". Match
      // buildOutlets/getMember exactly (assignment-only scoping). O2 above is a
      // partner-less/NOT_STARTED outlet and STILL counts toward outlets(2)+kycPending(1).
      // The ONLY outlet filter permitted is the PARKED-exclusion OR-wrap (never isActive).
      expect(aWhere.outlet).toEqual({ OR: [{ kycIntent: null }, { kycIntent: { not: 'PARKED' } }], deletedAt: null });
      expect(JSON.stringify(aWhere.outlet)).not.toContain('isActive');
      // Exactly ONE assignment query (in-memory rollup, not per-member).
      expect(mockPrisma.salesUserAssignment.findMany).toHaveBeenCalledTimes(1);
    });

    it('rollup assignment query excludes admin-PARKED outlets (null-safe OR-wrap) so KYC-Pending counts skip them', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'mgr1', employeeCode: 'E1', region: 'North', zone: null,
        hierarchyLevel: { code: 'ASM', name: 'Area Sales Manager', level: 2 },
        subordinates: [
          {
            id: 'sub1', employeeCode: 'E2', region: 'NCR', zone: null,
            joinedAt: new Date('2024-01-01T00:00:00.000Z'),
            user: { name: 'Sub One', phone: '9900000041' },
            hierarchyLevel: { code: 'SO', name: 'Sales Officer', level: 1 },
            _count: { subordinates: 0 },
          },
        ],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'mgr1', reportingToId: null },
        { id: 'sub1', reportingToId: 'mgr1' },
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);
      await service.getTeam(caller);

      const aWhere = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      // The DB drops PARKED via this null-safe wrap → they never reach the in-memory
      // outlets/kycPending tally. Keeps null + NOT_INTERESTED (only PARKED is named).
      expect(aWhere.outlet).toEqual({ OR: [{ kycIntent: null }, { kycIntent: { not: 'PARKED' } }], deletedAt: null });
      expect(JSON.stringify(aWhere.outlet)).not.toContain('NOT_INTERESTED');
    });

    it('tenant-scopes the rollup edge + target reads to the caller clientId', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'mgr1', employeeCode: 'E1', region: 'North', zone: null,
        hierarchyLevel: { code: 'ASM', name: 'Area Sales Manager', level: 2 },
        subordinates: [
          {
            id: 'sub1', employeeCode: 'E2', region: 'NCR', zone: null,
            joinedAt: new Date('2024-01-01T00:00:00.000Z'),
            user: { name: 'Sub One', phone: '9900000041' },
            hierarchyLevel: { code: 'SO', name: 'Sales Officer', level: 1 },
            _count: { subordinates: 0 },
          },
        ],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'mgr1', reportingToId: null },
        { id: 'sub1', reportingToId: 'mgr1' },
      ]);
      // A primary KPI + one assigned outlet so the primary target/achievement reads
      // actually run (they short-circuit when there is no primary KPI / no outlet).
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'sub1', outlet: { id: 'o1', outletCode: 'O1', partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'SALES', isPrimary: true }]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);

      await service.getTeam(caller);
      // edge list tenant-scoped — G3: deleted-aware (no deletedAt filter; the walk passes through vacant slots)
      expect(mockPrisma.salesUser.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo' });
      // primary target/achievement reads tenant-scoped
      expect(mockPrisma.outletTarget.findMany.mock.calls[0][0].where).toMatchObject({ clientId: 'deoleo' });
      expect(mockPrisma.outletSalesRecord.findMany.mock.calls[0][0].where).toMatchObject({ clientId: 'deoleo' });
    });
  });

  describe('hierarchy ownership / IDOR guard (getMember)', () => {
    it('throws Forbidden when the caller has no SalesUser record', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce(null); // caller lookup
      await expect(service.getMember(caller, 'target1')).rejects.toBeInstanceOf(ForbiddenException);
      // Never reaches the edge-list load.
      expect(mockPrisma.salesUser.findMany).not.toHaveBeenCalled();
    });

    it('throws Forbidden when the target is not in the caller subtree (incl. cross-tenant)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'caller-su' }); // caller lookup
      // Edge list is tenant-scoped; target is absent → outside the subtree.
      mockPrisma.salesUser.findMany.mockResolvedValueOnce([
        { id: 'caller-su', reportingToId: null },
        { id: 'other', reportingToId: 'caller-su' },
      ]);
      await expect(service.getMember(caller, 'target-out-of-tenant')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      // The edge query is tenant-scoped.
      const where = mockPrisma.salesUser.findMany.mock.calls[0][0].where;
      expect(where).toEqual({ clientId: 'deoleo' }); // G3: deleted-aware, tenant-scoped
    });

    it('passes the guard for a descendant, then 404s when the member is missing', async () => {
      mockPrisma.salesUser.findFirst
        .mockResolvedValueOnce({ id: 'caller-su' }) // caller lookup
        .mockResolvedValueOnce(null); // member detail lookup
      mockPrisma.salesUser.findMany.mockResolvedValueOnce([
        { id: 'caller-su', reportingToId: null },
        { id: 'target1', reportingToId: 'caller-su' },
      ]);
      await expect(service.getMember(caller, 'target1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it("INCLUDES partner-less (un-KYC'd) outlets in outlets[] and COUNTS them in kycPending", async () => {
      mockPrisma.salesUser.findFirst
        .mockResolvedValueOnce({ id: 'caller-su' }) // caller lookup (guard)
        .mockResolvedValueOnce({
          // member-detail lookup
          id: 'target1',
          employeeCode: 'E9',
          region: 'NCR',
          zone: null,
          user: { name: 'Rep Nine', phone: '555' },
          hierarchyLevel: { code: 'SO', name: 'Sales Officer', level: 1 },
          _count: { subordinates: 0 },
          assignments: [
            {
              // KYC'd / partnered outlet → APPROVED
              outlet: {
                id: 'o1',
                name: 'Outlet 1',
                city: 'Delhi',
                outletCode: 'OC1',
                phone: '999',
                partner: {
                  id: 'cp1',
                  kycSubmissions: [{ id: 'k1', status: 'APPROVED' }],
                },
              },
            },
            {
              // partner-less outlet (uploaded, not yet KYC'd) → NOT_STARTED.
              // MUST be included AND counted in kycPending (the bug being fixed).
              outlet: {
                id: 'o2',
                name: 'Outlet 2',
                city: 'Mumbai',
                outletCode: 'OC2',
                phone: '777',
                partner: null,
              },
            },
          ],
        });
      mockPrisma.salesUser.findMany.mockResolvedValueOnce([
        { id: 'caller-su', reportingToId: null },
        { id: 'target1', reportingToId: 'caller-su' },
      ]);

      const res = await service.getMember(caller, 'target1');

      // The detail query selects partner.id so the projection works for both.
      const include = mockPrisma.salesUser.findFirst.mock.calls[1][0].include;
      expect(include.assignments.include.outlet.include.partner.select.id).toBe(true);
      // Member detail counts use the SAME listed-outlet filter as the outlets list (not PARKED,
      // not soft-deleted) so counts and list agree.
      expect(include.assignments.where.outlet).toEqual({ OR: [{ kycIntent: null }, { kycIntent: { not: 'PARKED' } }], deletedAt: null });

      expect(res.member.kycDone).toBe(1);
      expect(res.member.kycPending).toBe(1); // the partner-less NOT_STARTED outlet
      expect(res.member.outlets).toHaveLength(2);

      const o2 = res.member.outlets.find((o) => o.id === 'o2')!;
      expect(o2).toMatchObject({
        id: 'o2',
        partnerId: null,
        name: 'Outlet 2',
        location: 'Mumbai',
        outletCode: 'OC2',
        mobile: '777',
        kycId: '',
        kycStatus: 'NOT_STARTED',
        targetPct: 0,
      });
    });
  });

  describe('getMemberOutlets', () => {
    it('enforces the guard before loading outlets', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce(null); // caller lookup → Forbidden
      await expect(service.getMemberOutlets(caller, 'target1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mockPrisma.salesUserAssignment.findMany).not.toHaveBeenCalled();
    });
  });

  describe('getMyOutlets', () => {
    it('returns an empty list when the caller is not a sales user', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      const res = await service.getMyOutlets(caller);
      expect(res).toEqual({ outlets: [], members: [] });
    });

    it('a leaf rep (no subordinates) gets an EMPTY members list → the FE hides the Team Member filter', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su', subordinates: [] });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null, userId: 'u-caller' }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      const res = await service.getMyOutlets(caller);
      expect(res.members).toEqual([]);
    });

    it('a manager gets a members row per DIRECT report, submitterUserIds scoped to that report\'s OWN sub-tree', async () => {
      // mgr → so1 (which manages isr1) and so2. The manager sees so1 + so2 as filter
      // options; so1's branch is {so1, isr1}, so2's branch is just {so2}. isr1 (a
      // grand-child) is NOT itself a filter option — it is folded into so1's branch.
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'mgr',
        subordinates: [
          { id: 'so1', employeeCode: 'E-SO1', user: { name: 'Officer One' }, hierarchyLevel: { code: 'SO', name: 'Sales Officer' } },
          { id: 'so2', employeeCode: 'E-SO2', user: { name: 'Officer Two' }, hierarchyLevel: { code: 'SO', name: 'Sales Officer' } },
        ],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'mgr',  reportingToId: null,  userId: 'u-mgr'  },
        { id: 'so1',  reportingToId: 'mgr', userId: 'u-so1'  },
        { id: 'so2',  reportingToId: 'mgr', userId: 'u-so2'  },
        { id: 'isr1', reportingToId: 'so1', userId: 'u-isr1' },
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      const res = await service.getMyOutlets(caller);

      expect(res.members.map((m: { id: string }) => m.id)).toEqual(['so1', 'so2']);
      const so1 = res.members.find((m: { id: string }) => m.id === 'so1')!;
      const so2 = res.members.find((m: { id: string }) => m.id === 'so2')!;
      expect(so1).toMatchObject({ id: 'so1', name: 'Officer One', employeeCode: 'E-SO1' });
      // so1's branch = its OWN sub-tree (so1 + its downline isr1). The manager's other
      // branch (so2) is NOT leaked into so1's set — a manager can never filter outside
      // the relevant member's own branch.
      expect([...so1.submitterUserIds].sort()).toEqual(['u-isr1', 'u-so1']);
      expect(so2.submitterUserIds).toEqual(['u-so2']);

      // The outlet query stays scoped to the caller's WHOLE subtree (unchanged).
      const where = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      expect([...where.salesUserId.in].sort()).toEqual(['isr1', 'mgr', 'so1', 'so2']);
    });

    it('G3: an ASM above a soft-DELETED SO still sees that SO\'s ISRs\' outlets (the picker walks THROUGH deleted managers)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'asm', subordinates: [] });
      const EDGES_G3 = [
        { id: 'asm', reportingToId: null, userId: 'u-asm', deletedAt: null },
        { id: 'so', reportingToId: 'asm', userId: 'u-so', deletedAt: new Date('2026-01-01') },
        { id: 'isr1', reportingToId: 'so', userId: 'u-isr1', deletedAt: null },
      ];
      mockPrisma.salesUser.findMany.mockImplementation((args: { where: { id?: { in: string[] } } }) =>
        Promise.resolve(
          args.where.id
            ? [{ id: 'isr1', employeeCode: 'E-ISR1', user: { name: 'Isr One' }, hierarchyLevel: { code: 'ISR', name: 'ISR' } }]
            : EDGES_G3,
        ),
      );
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      const res = await service.getMyOutlets(caller);

      // R2 Team-Member filter: the deleted SO's live ISR is a SELECTABLE member under the ASM (promoted, the
      // same rule as the Team screen); the deleted SO is never an option.
      expect(res.members.map((m: { id: string }) => m.id)).toEqual(['isr1']);
      expect(res.members[0]).toMatchObject({ id: 'isr1', name: 'Isr One', submitterUserIds: ['u-isr1'] });
      const promotedWhere = mockPrisma.salesUser.findMany.mock.calls[1][0].where;
      expect(promotedWhere).toEqual({ id: { in: ['isr1'] }, clientId: 'deoleo', deletedAt: null, isActive: true });

      // The edge read must INCLUDE soft-deleted nodes (no deletedAt filter) so the walk can pass through them.
      const edgeWhere = mockPrisma.salesUser.findMany.mock.calls[0][0].where;
      expect(edgeWhere).toEqual({ clientId: 'deoleo' });
      // The outlet query reaches the ISR under the deleted SO; the deleted SO itself is not in the team.
      const where = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      expect([...where.salesUserId.in].sort()).toEqual(['asm', 'isr1']);
    });

    // ── Sub-Stockist KYC policy on the rows the wizard already loads (SUBSTOCKIST-KYC.md §3) ──
    describe('Sub-Stockist kycPolicy on the outlet rows', () => {
      const row = (id: string, type: string) => ({
        outlet: { id, outletCode: id, name: id, phone: null, city: 'C', district: 'D', state: 'S', outletType: { code: type }, partner: null },
      });
      const prime = () => {
        mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'caller-su', subordinates: [] });
        mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([row('ss1', 'SUB_STOCKIST'), row('w1', 'WHOLESALER'), row('ss2', 'SUB_STOCKIST')]);
      };
      const bajaj: JwtPayload = { sub: 'u-isr', role: 'SALES_ISR', clientId: 'bajaj', phone: '', name: '' };

      it('SUBSTOCKIST rows carry kycPolicy + canSubmit; other rows get NO new key; ONE batched config read', async () => {
        prime();
        mockPrisma.outletTypeClientConfig.findMany.mockResolvedValue([{ outletType: { code: 'SUB_STOCKIST' } }]);
        mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ hierarchyLevel: { code: 'XSR' } }); // the caller's level
        const res = await service.getMyOutlets(bajaj);
        const byId = Object.fromEntries(res.outlets.map((o: Record<string, unknown>) => [o.id, o]));
        expect(byId.ss1).toMatchObject({ kycPolicy: 'SUBSTOCKIST', kycCanSubmit: true, kycCannotSubmitReason: null });
        expect(byId.ss2).toMatchObject({ kycPolicy: 'SUBSTOCKIST', kycCanSubmit: true });
        expect('kycPolicy' in byId.w1).toBe(false);
        expect('kycCanSubmit' in byId.w1).toBe(false);
        expect(mockPrisma.outletTypeClientConfig.findMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.outletTypeClientConfig.findMany.mock.calls[0][0]).toEqual({
          where: { clientId: 'bajaj', kycPolicy: 'SUBSTOCKIST' },
          select: { outletType: { select: { code: true } } },
        });
      });

      it('an ASM-level caller → kycCanSubmit false with the server reason', async () => {
        prime();
        mockPrisma.outletTypeClientConfig.findMany.mockResolvedValue([{ outletType: { code: 'SUB_STOCKIST' } }]);
        mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ hierarchyLevel: { code: 'ASM' } });
        const res = await service.getMyOutlets({ ...bajaj, role: 'SALES_ASM' });
        expect(res.outlets.find((o: { id: string }) => o.id === 'ss1')).toMatchObject({
          kycPolicy: 'SUBSTOCKIST', kycCanSubmit: false, kycCannotSubmitReason: 'Only an XSR or SO can submit a Sub-Stockist KYC.',
        });
      });

      it('Deoleo / any STANDARD tenant: no row gains a key, no caller-level read (byte-identical payload)', async () => {
        prime();
        const res = await service.getMyOutlets(caller); // config read returns [] (no SUBSTOCKIST rows)
        for (const o of res.outlets as Record<string, unknown>[]) {
          expect(o).not.toHaveProperty('kycPolicy');
          expect(o).not.toHaveProperty('kycCanSubmit');
        }
        expect(mockPrisma.outletTypeClientConfig.findMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.salesUser.findFirst).toHaveBeenCalledTimes(1); // only the caller lookup — no level read
      });

      it('a failed config read leaves the rows untouched (the server enforces at submit) — never a failed list', async () => {
        prime();
        mockPrisma.outletTypeClientConfig.findMany.mockRejectedValue(new Error('db down'));
        const res = await service.getMyOutlets(caller);
        expect(res.outlets).toHaveLength(3);
        expect(res.outlets.some((o: Record<string, unknown>) => 'kycPolicy' in o)).toBe(false);
      });

      it('F3: a retailer outlet of a partner that ALSO owns a Sub-Stockist outlet is Sub-Stockist too (one batched read)', async () => {
        const partner = (id: string) => ({ id, phone: null, isParent: false, deletedAt: null, wallets: [], _count: { kycSubmissions: 0 }, kycSubmissions: [] });
        mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'caller-su', subordinates: [] });
        mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
          { outlet: { ...row('ret1', 'SSS').outlet, partner: partner('p-shared') } },
          { outlet: { ...row('ret2', 'SSS').outlet, partner: partner('p-other') } },
        ]);
        mockPrisma.outletTypeClientConfig.findMany.mockResolvedValue([{ outletType: { code: 'SUB_STOCKIST' } }]);
        mockPrisma.outlet.findMany.mockResolvedValue([{ partnerId: 'p-shared' }]); // p-shared owns a SUB_STOCKIST outlet
        mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ hierarchyLevel: { code: 'SO', level: 2 } });
        const res = await service.getMyOutlets(bajaj);
        const byId = Object.fromEntries(res.outlets.map((o: Record<string, unknown>) => [o.id, o]));
        expect(byId.ret1).toMatchObject({ kycPolicy: 'SUBSTOCKIST', kycCanSubmit: true });
        expect('kycPolicy' in byId.ret2).toBe(false);
        const ownedCalls = mockPrisma.outlet.findMany.mock.calls.filter((c) => c[0]?.distinct);
        expect(ownedCalls).toHaveLength(1);
        expect(ownedCalls[0][0].where).toEqual({
          clientId: 'bajaj', deletedAt: null, partnerId: { in: ['p-shared', 'p-other'] }, outletType: { code: { in: ['SUB_STOCKIST'] } },
        });
      });

      it('F6: a tenant level code the ladder does not know (ISR) uses the numeric level → can submit', async () => {
        prime();
        mockPrisma.outletTypeClientConfig.findMany.mockResolvedValue([{ outletType: { code: 'SUB_STOCKIST' } }]);
        mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ hierarchyLevel: { code: 'ISR', level: 1 } });
        const res = await service.getMyOutlets(bajaj);
        expect(res.outlets.find((o: { id: string }) => o.id === 'ss1')).toMatchObject({ kycCanSubmit: true });
      });

      it('an empty list makes no config read', async () => {
        mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'caller-su', subordinates: [] });
        mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
        await service.getMyOutlets(caller);
        expect(mockPrisma.outletTypeClientConfig.findMany).not.toHaveBeenCalled();
      });
    });

    it('KYC phone pre-check parity: partnerPhone = a live non-parent partner\'s phone only; phoneUniqueness = the tenant policy (null on a failed read)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
      const row = (id: string, phone: string | null, partner: unknown) => ({
        outlet: { id, outletCode: id, name: id, phone, city: 'C', district: 'D', state: 'S', outletType: { code: 'RETAIL' }, partner },
      });
      const p = (id: string, phone: string, extra: Record<string, unknown> = {}) => ({
        id, phone, isParent: false, deletedAt: null, wallets: [], _count: { kycSubmissions: 0 }, kycSubmissions: [], ...extra,
      });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        row('enrolled', '9000000001', p('cp1', '+91 98765 00088', { outlets: [{ parentId: 'G' }, { parentId: 'H' }, { parentId: 'G' }] })),
        row('unenrolled', '9000000002', null),
        row('parent-partner', null, p('cp2', '9000000003', { isParent: true })),
        row('removed-partner', null, p('cp3', '9000000004', { deletedAt: new Date() })),
      ]);
      mockTenantSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: VIS_CONFIG, uniquenessPolicy: { phone: true } });
      const res = await service.getMyOutlets(caller);
      const byId = Object.fromEntries(res.outlets.map((o: { id: string; partnerPhone: unknown }) => [o.id, o.partnerPhone]));
      expect(byId).toEqual({ enrolled: '+91 98765 00088', unenrolled: null, 'parent-partner': null, 'removed-partner': null });
      expect(res.phoneUniqueness).toBe(true);
      // The partner's owner groups (any of its outlets) — the server's `outlets.some.parentId` set; [] without a partner.
      const groups = Object.fromEntries(res.outlets.map((o: { id: string; partnerGroupIds: unknown }) => [o.id, o.partnerGroupIds]));
      expect(groups).toEqual({ enrolled: ['G', 'H'], unenrolled: [], 'parent-partner': [], 'removed-partner': [] });
      const partnerSelect = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].include.outlet.select.partner.select;
      expect(partnerSelect.outlets).toEqual({ where: { parentId: { not: null } }, select: { parentId: true }, distinct: ['parentId'] });

      mockTenantSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: VIS_CONFIG, uniquenessPolicy: { phone: false } });
      expect((await service.getMyOutlets(caller)).phoneUniqueness).toBe(false);
      mockTenantSettings.getEffectiveSettings.mockRejectedValue(new Error('settings down'));
      expect((await service.getMyOutlets(caller)).phoneUniqueness).toBeNull();
    });

    it('G1: notInterestedBlock = APPROVED (ever approved, even if the latest re-KYC was rejected) / IN_REVIEW (latest in flight) / null', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
      const row = (id: string, partner: unknown) => ({
        outlet: { id, outletCode: id, name: id, city: 'C', district: 'D', state: 'S', outletType: { code: 'RETAIL' }, partner },
      });
      const p = (status: string, approvedCount: number) => ({
        id: `cp-${status}`, wallets: [], _count: { kycSubmissions: approvedCount },
        kycSubmissions: [{ id: 'k', status, createdAt: new Date() }],
      });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        row('approved', p('APPROVED', 1)),
        row('rejected-rekyc-of-approved', p('REJECTED', 1)),
        row('pending-gifsy', p('PENDING_GIFSY', 0)),
        row('submitted', p('SUBMITTED', 0)),
        row('draft', p('DRAFT', 0)),
        row('rejected', p('REJECTED', 0)),
        row('no-partner', null),
      ]);
      const res = await service.getMyOutlets(caller);
      const block = Object.fromEntries(res.outlets.map((o: { id: string; notInterestedBlock: unknown }) => [o.id, o.notInterestedBlock]));
      expect(block).toEqual({
        approved: 'APPROVED',
        'rejected-rekyc-of-approved': 'APPROVED',
        'pending-gifsy': 'IN_REVIEW',
        submitted: 'IN_REVIEW',
        draft: null,
        rejected: null,
        'no-partner': null,
      });
      // The approved count is read in the SAME outlet query (no extra round-trip).
      const partnerSelect = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].include.outlet.select.partner.select;
      expect(partnerSelect._count).toEqual({ select: { kycSubmissions: { where: { status: 'APPROVED' } } } });
    });

    it('pendingKyc: an outlet whose partner has a KYC WAITING FOR APPROVAL names the routed approver; others null', async () => {
      // Hierarchy: caller (ASM) ← SO ← ISR (the submitter). Single-stage tenant → the SO (first active manager) approves.
      const EDGES = [
        { id: 'caller-su', reportingToId: null, userId: 'user-mgr', isActive: true, deletedAt: null },
        { id: 'so', reportingToId: 'caller-su', userId: 'u-so', isActive: true, deletedAt: null },
        { id: 'isr', reportingToId: 'so', userId: 'u-isr', isActive: true, deletedAt: null },
      ];
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockImplementation((args: { where: { id?: { in: string[] } } }) =>
        Promise.resolve(
          args.where.id
            ? [{ id: 'so', user: { name: 'Sunil SO', role: 'SALES_SO' }, hierarchyLevel: { name: 'Sales Officer' } }]
            : EDGES,
        ),
      );
      const row = (id: string, partner: unknown) => ({
        outlet: { id, outletCode: id, name: id, city: 'C', district: 'D', state: 'S', outletType: { code: 'RETAIL' }, partner },
      });
      const p = (pid: string, status: string, kid: string) => ({
        id: pid, wallets: [], _count: { kycSubmissions: 0 },
        kycSubmissions: [{ id: kid, status, createdAt: new Date('2026-12-10T05:00:00Z'), outletId: null, userId: 'u-isr', submitterManagerChain: [] }],
      });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        row('pending', p('cp-pending', 'PENDING_SO_APPROVAL', 'k-pending')),
        row('gifsy', p('cp-gifsy', 'PENDING_GIFSY', 'k-gifsy')),
        row('rejected', p('cp-rejected', 'REJECTED', 'k-rejected')),
        row('approved', p('cp-approved', 'APPROVED', 'k-approved')),
        row('no-partner', null),
      ]);
      mockPrisma.kycSubmission.findMany.mockResolvedValue([
        { id: 'k-pending', partnerId: 'cp-pending', status: 'PENDING_SO_APPROVAL', submittedAt: new Date('2026-12-10T05:00:00Z'),
          createdAt: new Date('2026-12-10T05:00:00Z'), userId: 'u-isr', submitterManagerChain: [], user: { name: 'Ishaan ISR' } },
        { id: 'k-gifsy', partnerId: 'cp-gifsy', status: 'PENDING_GIFSY', submittedAt: null,
          createdAt: new Date('2026-12-11T05:00:00Z'), userId: 'u-isr', submitterManagerChain: [], user: { name: 'Ishaan ISR' } },
      ]);
      const res = await service.getMyOutlets(caller);
      const pk = Object.fromEntries(res.outlets.map((o: { id: string; pendingKyc: unknown }) => [o.id, o.pendingKyc]));
      expect(pk.pending).toEqual({
        kycId: 'k-pending', status: 'PENDING_SO_APPROVAL', submittedAt: '2026-12-10T05:00:00.000Z',
        submittedByName: 'Ishaan ISR', awaitingName: 'Sunil SO', awaitingRole: 'Sales Officer', filedViaOutlet: null,
        awaitingYou: false, // the caller is the ASM, not the routed SO
      });
      expect(pk.gifsy).toMatchObject({ kycId: 'k-gifsy', status: 'PENDING_GIFSY', awaitingName: null, awaitingRole: 'Gifsy KYC team' });
      // Re-entry / approved / un-enrolled outlets are unaffected.
      expect(pk.rejected).toBeNull();
      expect(pk.approved).toBeNull();
      expect(pk['no-partner']).toBeNull();
      // The SAME predicate as KycService.create's duplicate guard, tenant-scoped.
      const where = mockPrisma.kycSubmission.findMany.mock.calls[0][0].where;
      expect(where.status.in).toEqual(['SUBMITTED', 'UNDER_REVIEW', 'PENDING_SO_APPROVAL', 'PENDING_ASM_APPROVAL', 'PENDING_RSM_APPROVAL', 'PENDING_GIFSY']);
      // I2: no submitter-tenant filter (a Gifsy-admin-filed KYC must be found) — the partner ids are the caller's outlets.
      expect(where.user).toBeUndefined();
      expect([...where.partnerId.in].sort()).toEqual(['cp-approved', 'cp-gifsy', 'cp-pending', 'cp-rejected']);
    });

    it('pendingKyc N1/I3: filed via ANOTHER outlet the caller cannot open → filedViaOutlet code, no link, no names', async () => {
      const EDGES = [
        { id: 'caller-su', reportingToId: null, userId: 'user-mgr', isActive: true, deletedAt: null },
        { id: 'so', reportingToId: 'caller-su', userId: 'u-so', isActive: true, deletedAt: null },
        { id: 'isr', reportingToId: 'so', userId: 'u-isr', isActive: true, deletedAt: null },
        { id: 'far', reportingToId: null, userId: 'u-far', isActive: true, deletedAt: null },
        { id: 'far-so', reportingToId: 'far', userId: 'u-far-so', isActive: true, deletedAt: null },
        { id: 'far-isr', reportingToId: 'far-so', userId: 'u-far-isr', isActive: true, deletedAt: null },
      ];
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockImplementation((args: { where: { id?: { in: string[] } } }) =>
        Promise.resolve(
          args.where.id
            ? [{ id: 'far-so', user: { name: 'Far SO', role: 'SALES_SO' }, hierarchyLevel: { name: 'Sales Officer' } }]
            : EDGES,
        ),
      );
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { id: 'o-mine', outletCode: 'OC-MINE', name: 'Mine', city: 'C', district: 'D', state: 'S', outletType: { code: 'RETAIL' },
          partner: { id: 'cp1', wallets: [], _count: { kycSubmissions: 0 },
            kycSubmissions: [{ id: 'k-other', status: 'PENDING_SO_APPROVAL', createdAt: new Date('2026-12-10T05:00:00Z'),
              outletId: 'o-other', userId: 'u-far-isr', submitterManagerChain: [], outlet: { outletCode: 'OC-OTHER' } }] } } },
      ]);
      mockPrisma.kycSubmission.findMany.mockResolvedValue([
        { id: 'k-other', partnerId: 'cp1', status: 'PENDING_SO_APPROVAL', submittedAt: new Date('2026-12-10T05:00:00Z'),
          createdAt: new Date('2026-12-10T05:00:00Z'), userId: 'u-far-isr', submitterManagerChain: [], user: { name: 'Far ISR' },
          outletId: 'o-other', outlet: { name: 'Other Store', outletCode: 'OC-OTHER' } },
      ]);
      // Path B: the other outlet is NOT held by the caller's subtree → the caller can't open it (K2).
      mockPrisma.salesUserAssignment.findMany.mockImplementation((args: { where: { outletId?: { in?: string[] } } }) =>
        Promise.resolve(args.where.outletId?.in ? [] : [
          { outlet: { id: 'o-mine', outletCode: 'OC-MINE', name: 'Mine', city: 'C', district: 'D', state: 'S', outletType: { code: 'RETAIL' },
            partner: { id: 'cp1', wallets: [], _count: { kycSubmissions: 0 },
              kycSubmissions: [{ id: 'k-other', status: 'PENDING_SO_APPROVAL', createdAt: new Date('2026-12-10T05:00:00Z'),
                outletId: 'o-other', userId: 'u-far-isr', submitterManagerChain: [], outlet: { outletCode: 'OC-OTHER' } }] } } },
        ]),
      );
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0].pendingKyc).toEqual({
        kycId: '', status: 'PENDING_SO_APPROVAL', submittedAt: '2026-12-10T05:00:00.000Z',
        submittedByName: null, awaitingName: null, awaitingRole: 'SO',
        filedViaOutlet: { name: null, code: 'OC-OTHER' }, awaitingYou: false,
      });
    });

    it('2026-12-21: the VIEWER is the routed approver (the SO) → pendingKyc.awaitingYou true', async () => {
      const EDGES = [
        { id: 'asm', reportingToId: null, userId: 'u-asm', isActive: true, deletedAt: null },
        { id: 'so', reportingToId: 'asm', userId: 'user-mgr', isActive: true, deletedAt: null },
        { id: 'isr', reportingToId: 'so', userId: 'u-isr', isActive: true, deletedAt: null },
      ];
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'so' });
      mockPrisma.salesUser.findMany.mockImplementation((args: { where: { id?: { in: string[] } } }) =>
        Promise.resolve(
          args.where.id
            ? [{ id: 'so', user: { name: 'Me SO', role: 'SALES_SO' }, hierarchyLevel: { name: 'Sales Officer' } }]
            : EDGES,
        ),
      );
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { id: 'pending', outletCode: 'pending', name: 'pending', city: 'C', district: 'D', state: 'S', outletType: { code: 'RETAIL' },
          partner: { id: 'cp-pending', wallets: [], _count: { kycSubmissions: 0 },
            kycSubmissions: [{ id: 'k-pending', status: 'PENDING_SO_APPROVAL', createdAt: new Date('2026-12-10T05:00:00Z'), outletId: null, userId: 'u-isr', submitterManagerChain: [] }] } } },
      ]);
      mockPrisma.kycSubmission.findMany.mockResolvedValue([
        { id: 'k-pending', partnerId: 'cp-pending', status: 'PENDING_SO_APPROVAL', submittedAt: new Date('2026-12-10T05:00:00Z'),
          createdAt: new Date('2026-12-10T05:00:00Z'), userId: 'u-isr', submitterManagerChain: [], user: { name: 'Ishaan ISR' } },
      ]);
      // Live hierarchy (2026-12-22): awaitingYou = the server's canAct — the viewer IS the live approver. The approve
      // guard checks the PERSON, not the token role, so the same person is awaited whatever their token role says.
      const res = await service.getMyOutlets({ ...caller, role: 'SALES_SO' });
      expect(res.outlets[0].pendingKyc).toMatchObject({ kycId: 'k-pending', awaitingName: 'Me SO', awaitingYou: true });
      const otherToken = await service.getMyOutlets({ ...caller, role: 'SALES_ASM' });
      expect(otherToken.outlets[0].pendingKyc).toMatchObject({ kycId: 'k-pending', awaitingYou: true });
    });

    it('live hierarchy: a viewer who is NOT the live approver (the ASM above a live SO) → pendingKyc.awaitingYou false', async () => {
      const EDGES = [
        { id: 'asm', reportingToId: null, userId: 'user-mgr', isActive: true, deletedAt: null },
        { id: 'so', reportingToId: 'asm', userId: 'u-so', isActive: true, deletedAt: null },
        { id: 'isr', reportingToId: 'so', userId: 'u-isr', isActive: true, deletedAt: null },
      ];
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'asm' });
      mockPrisma.salesUser.findMany.mockImplementation((args: { where: { id?: { in: string[] } } }) =>
        Promise.resolve(
          args.where.id
            ? [{ id: 'so', userId: 'u-so', user: { name: 'Sunil SO', role: 'SALES_SO' }, hierarchyLevel: { code: 'SO', name: 'Sales Officer' } }]
            : EDGES,
        ),
      );
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { id: 'pending', outletCode: 'pending', name: 'pending', city: 'C', district: 'D', state: 'S', outletType: { code: 'RETAIL' },
          partner: { id: 'cp-pending', wallets: [], _count: { kycSubmissions: 0 },
            kycSubmissions: [{ id: 'k-pending', status: 'PENDING_SO_APPROVAL', createdAt: new Date('2026-12-10T05:00:00Z'), outletId: null, userId: 'u-isr', submitterManagerChain: [] }] } } },
      ]);
      mockPrisma.kycSubmission.findMany.mockResolvedValue([
        { id: 'k-pending', partnerId: 'cp-pending', status: 'PENDING_SO_APPROVAL', submittedAt: new Date('2026-12-10T05:00:00Z'),
          createdAt: new Date('2026-12-10T05:00:00Z'), userId: 'u-isr', submitterManagerChain: [], user: { name: 'Ishaan ISR' } },
      ]);
      const res = await service.getMyOutlets({ ...caller, role: 'SALES_ASM' });
      expect(res.outlets[0].pendingKyc).toMatchObject({ kycId: 'k-pending', awaitingName: 'Sunil SO', awaitingYou: false });
    });

    it('pendingKyc read failure never fails the list — enrolled rows are marked pendingKycUnavailable (loud)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { id: 'o1', outletCode: 'o1', name: 'o1', city: 'C', district: 'D', state: 'S', outletType: { code: 'RETAIL' },
          partner: { id: 'cp1', wallets: [], _count: { kycSubmissions: 0 }, kycSubmissions: [] } } },
        { outlet: { id: 'o2', outletCode: 'o2', name: 'o2', city: 'C', district: 'D', state: 'S', outletType: { code: 'RETAIL' }, partner: null } },
      ]);
      mockPrisma.kycSubmission.findMany.mockRejectedValue(new Error('db down'));
      const res = await service.getMyOutlets(caller);
      const byId = Object.fromEntries(res.outlets.map((o: { id: string }) => [o.id, o]));
      expect(byId.o1).toMatchObject({ pendingKyc: null, pendingKycUnavailable: true });
      expect(byId.o2.pendingKycUnavailable).toBeUndefined();
    });

    it('scopes to the caller + downline and INCLUDES partner-less (un-KYC\'d) outlets as NOT_STARTED so the rep can enrol them', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      // No subordinates → subtree is just the caller.
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        {
          outlet: {
            id: 'o1',
            outletCode: 'OC1',
            name: 'Outlet 1',
            phone: '999',
            city: 'Delhi',
            district: 'Central',
            state: 'DL',
            outletType: { code: 'RETAIL' },
            partner: {
              id: 'cp1',
              phone: '888',
              wallets: [{ redeemablePoints: 1500 }],
              kycSubmissions: [
                { id: 'k1', status: 'APPROVED', createdAt: new Date('2024-05-01T00:00:00.000Z') },
              ],
            },
          },
        },
        // partner-less outlet (uploaded via master file, not yet KYC'd) → MUST be
        // surfaced (this was the bug: a rep whose outlets were all un-KYC'd saw none).
        {
          outlet: {
            id: 'o2',
            outletCode: 'OC2',
            name: 'Outlet 2',
            phone: '777',
            city: 'Mumbai',
            district: 'West',
            state: 'MH',
            outletType: { code: 'RETAIL' },
            partner: null,
          },
        },
        // outlet a rep marked NOT_INTERESTED (kycIntent set, no KYC submission) →
        // kycStatus must derive NOT_INTERESTED (so the sales KYC list shows it distinctly).
        {
          outlet: {
            id: 'o3',
            outletCode: 'OC3',
            name: 'Outlet 3',
            phone: '666',
            city: 'Pune',
            district: 'West',
            state: 'MH',
            outletType: { code: 'RETAIL' },
            kycIntent: 'NOT_INTERESTED',
            partner: null,
          },
        },
      ]);
      const res = await service.getMyOutlets(caller);
      const where = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      expect(where).toEqual({
        salesUserId: { in: ['caller-su'] },
        outletId: { not: null },
        unassignedAt: null,
        // PARKED outlets are FULLY hidden from reps via a null-safe OR-wrap (keeps null +
        // NOT_INTERESTED, drops only PARKED).
        outlet: { OR: [{ kycIntent: null }, { kycIntent: { not: 'PARKED' } }], deletedAt: null },
      });

      expect(res.outlets).toHaveLength(3);
      expect(res.outlets[0]).toMatchObject({
        id: 'o1', partnerId: 'cp1', balance: 1500, kycId: 'k1', kycStatus: 'APPROVED', kycSubmittedAt: '2024-05-01',
      });
      // the un-KYC'd outlet: surfaced, partner-derived fields null/0, NOT_STARTED.
      expect(res.outlets[1]).toMatchObject({
        id: 'o2', partnerId: null, balance: 0, kycId: '',
        outletCode: 'OC2', name: 'Outlet 2', mobile: '777', location: 'Mumbai',
        type: 'RETAIL', kycStatus: 'NOT_STARTED', targetPct: 0,
      });
      expect(res.outlets[1].kycSubmittedAt).toBeUndefined();
      // the not-interested outlet: kycIntent overrides the (absent) KYC status.
      expect(res.outlets[2]).toMatchObject({
        id: 'o3', outletCode: 'OC3', name: 'Outlet 3', kycStatus: 'NOT_INTERESTED',
      });
    });

    it('an APPROVED outlet flagged for re-KYC (reKycFlags set) derives RE_KYC_REQUIRED, not APPROVED', async () => {
      // Admin re-KYC upload sets Outlet.reKycFlags but leaves the submission APPROVED —
      // the rep must see the outlet under Re-KYC (mirrors admin deriveKycStatus).
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        {
          outlet: {
            id: 'o1', outletCode: 'OC1', name: 'Outlet 1', phone: '999',
            city: 'Delhi', district: 'Central', state: 'DL',
            outletType: { code: 'RETAIL' },
            reKycFlags: { mobileNumber: true, remarks: '' }, // flagged for re-KYC
            partner: {
              id: 'cp1', phone: '888', wallets: [{ redeemablePoints: 0 }],
              kycSubmissions: [{ id: 'k1', status: 'APPROVED', createdAt: new Date('2024-05-01T00:00:00.000Z') }],
            },
          },
        },
      ]);
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0]).toMatchObject({ id: 'o1', kycId: 'k1', kycStatus: 'RE_KYC_REQUIRED' });
      // reKycFlags surfaced so the wizard can pre-fill the fields to re-capture.
      expect(res.outlets[0].reKycFlags).toEqual({ mobileNumber: true, remarks: '' });
    });

    it('a flagged outlet whose resubmission is UNDER REVIEW shows the in-flight status, not RE_KYC_REQUIRED', async () => {
      // After the rep resubmits, the new submission is routed (PENDING_SO_APPROVAL) but the
      // flags STAY SET until approval. The list must show the under-review status, not keep
      // reading as "Re-KYC Required" — while still surfacing the flags for the approver.
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        {
          outlet: {
            id: 'o1', outletCode: 'OC1', name: 'Outlet 1', phone: '999',
            city: 'Delhi', district: 'Central', state: 'DL',
            outletType: { code: 'RETAIL' },
            reKycFlags: { mobileNumber: true, remarks: '' }, // still flagged
            partner: {
              id: 'cp1', phone: '888', wallets: [{ redeemablePoints: 0 }],
              // latest submission = the resubmit, now under review
              kycSubmissions: [{ id: 'k2', status: 'PENDING_SO_APPROVAL', createdAt: new Date('2024-06-01T00:00:00.000Z') }],
            },
          },
        },
      ]);
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0]).toMatchObject({ id: 'o1', kycId: 'k2', kycStatus: 'PENDING_SO_APPROVAL' });
      // Flags still surfaced (the approver highlight persists through review).
      expect(res.outlets[0].reKycFlags).toEqual({ mobileNumber: true, remarks: '' });
    });

    it("re-KYC prefill (REJECTED): existingKyc carries address/pincode from the outlet columns AND the NEW accountHolderName from partner.bankAccountHolder", async () => {
      // Re-KYC bug fix (Task E): Street Address, Pincode and Account Holder Name must
      // prefill from the last-submitted values. KycSubmission stores no address/bank
      // snapshot, so the canonical source IS the Outlet columns (addressLine1/pincode,
      // written on each submit) + ChannelPartner.bankAccountHolder. accountHolderName was
      // previously DROPPED (never selected, never set) → it came back blank.
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        {
          outlet: {
            id: 'o1',
            outletCode: 'OC1',
            name: 'Outlet 1',
            phone: '999',
            addressLine1: '12 MG Road',
            addressLine2: 'Near Park',
            city: 'Delhi',
            district: 'Central',
            state: 'DL',
            pincode: '110001',
            outletType: { code: 'RETAIL' },
            partner: {
              id: 'cp1',
              phone: '888',
              businessName: 'Acme Stores',
              gstNumber: '07AAACT9811F1Z9',
              panNumber: 'AAACT9811F',
              bankName: 'HDFC',
              bankAccountNumber: '123456789',
              bankAccountHolder: 'Ramesh Kumar',
              ifscCode: 'HDFC0000001',
              upiId: 'ramesh@upi',
              wallets: [{ redeemablePoints: 0 }],
              // Latest submission is REJECTED → re-entry → existingKyc is built.
              kycSubmissions: [
                {
                  id: 'k1',
                  status: 'REJECTED',
                  createdAt: new Date('2024-06-01T00:00:00.000Z'),
                  rejectionReason: 'Bank proof unclear',
                },
              ],
            },
          },
        },
      ]);

      const res = await service.getMyOutlets(caller);

      // The partner select must now include bankAccountHolder (fallback source).
      const include = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].include;
      expect(include.outlet.select.partner.select.bankAccountHolder).toBe(true);

      const existingKyc = res.outlets[0].existingKyc!;
      expect(existingKyc).not.toBeNull();
      // address/pincode prefill from the outlet columns (last-submitted snapshot).
      expect(existingKyc.address).toBe('12 MG Road, Near Park');
      expect(existingKyc.pincode).toBe('110001');
      // NEW key — account holder name now prefills from partner.bankAccountHolder.
      expect(existingKyc.accountHolderName).toBe('Ramesh Kumar');
      // city/state behaviour unchanged.
      expect(existingKyc.city).toBe('Delhi');
      expect(existingKyc.state).toBe('DL');
      // Mobile prefills the OWNER (partner) phone, not outlet.phone — the consent OTP is bound to it.
      expect(existingKyc.mobile).toBe('888');
    });

    it("re-KYC prefill: accountHolderName defaults to '' (never undefined) when partner.bankAccountHolder is null", async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        {
          outlet: {
            id: 'o1',
            outletCode: 'OC1',
            name: 'Outlet 1',
            phone: '999',
            addressLine1: null,
            addressLine2: null,
            city: 'Delhi',
            district: 'Central',
            state: 'DL',
            pincode: null,
            outletType: { code: 'RETAIL' },
            partner: {
              id: 'cp1',
              phone: '888',
              businessName: 'Acme Stores',
              gstNumber: null,
              panNumber: null,
              bankName: null,
              bankAccountNumber: null,
              bankAccountHolder: null,
              ifscCode: null,
              upiId: null,
              wallets: [],
              kycSubmissions: [
                { id: 'k1', status: 'REJECTED', createdAt: new Date('2024-06-01T00:00:00.000Z'), rejectionReason: null },
              ],
            },
          },
        },
      ]);

      const res = await service.getMyOutlets(caller);
      const existingKyc = res.outlets[0].existingKyc!;
      expect(existingKyc.accountHolderName).toBe('');
      expect(existingKyc.address).toBe('');
      expect(existingKyc.pincode).toBe('');
      // No owner name on file → BLANK (the field opens), never prefilled with businessName 'Acme Stores'.
      expect(existingKyc.partnerName).toBe('');
      // R5: no rail at all → paymentMode null.
      expect(existingKyc.paymentMode).toBeNull();
    });

    describe('R5 — existingKyc.paymentMode = the partner CURRENT rail (re-KYC wizard default)', () => {
      const primeReentryPartner = (p: Record<string, unknown>) => {
        mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
        mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
          {
            outlet: {
              id: 'o1', outletCode: 'OC1', name: 'Outlet 1', phone: '999',
              addressLine1: null, addressLine2: null, city: 'Delhi', district: 'C', state: 'DL', pincode: null,
              outletType: { code: 'RETAIL' },
              partner: {
                id: 'cp1', phone: '888', businessName: 'Acme', gstNumber: null, panNumber: null,
                bankName: null, bankAccountNumber: null, bankAccountHolder: null, ifscCode: null, upiId: null,
                wallets: [],
                kycSubmissions: [
                  { id: 'k1', status: 'REJECTED', createdAt: new Date('2024-06-01T00:00:00.000Z'), rejectionReason: null },
                ],
                ...p,
              },
            },
          },
        ]);
      };

      it('NOTHING ON FILE (2027-01-01): field-flagged re-KYC + no payout on file → existingKyc.payoutNotOnFile; else absent', async () => {
        const flagged = async (p: Record<string, unknown>, flags: Record<string, unknown> | null) => {
          primeReentryPartner(p);
          const assign = await mockPrisma.salesUserAssignment.findMany();
          assign[0].outlet.reKycFlags = flags;
          mockPrisma.salesUserAssignment.findMany.mockResolvedValue(assign);
          const res = await service.getMyOutlets(caller);
          return res.outlets[0].existingKyc as Record<string, unknown> | null;
        };
        expect((await flagged({}, { mobileNumber: true }))?.payoutNotOnFile).toBe(true);
        expect((await flagged({ bankAccountNumber: '1' }, { mobileNumber: true }))?.payoutNotOnFile).toBe(true); // half rail
        expect((await flagged({ upiId: 'a@upi' }, { mobileNumber: true }))?.payoutNotOnFile).toBeUndefined();
        expect((await flagged({ bankAccountNumber: '1', ifscCode: 'I' }, { mobileNumber: true }))?.payoutNotOnFile).toBeUndefined();
        // hidden (unverified self-captured) rail is still ON FILE
        expect((await flagged({ upiId: 'a@upi', paymentDetailsStatus: 'UNVERIFIED' }, { mobileNumber: true }))?.payoutNotOnFile)
          .toBeUndefined();
        // not a field-flagged re-KYC → never sent
        expect((await flagged({}, null))?.payoutNotOnFile).toBeUndefined();
        // audit #8: a hidden (unverified, captured at redemption) payout IS on file → the lock-note key instead
        expect((await flagged({ upiId: 'a@upi', paymentDetailsStatus: 'UNVERIFIED' }, { mobileNumber: true }))?.payoutHiddenOnFile)
          .toBe(true);
        expect((await flagged({ upiId: 'a@upi' }, { mobileNumber: true }))?.payoutHiddenOnFile).toBeUndefined();
      });

      it('ANY PAYOUT ON FILE COUNTS (owner 2027-01-01): a stored UPI on a UPI-OFF tenant → NOT payoutNotOnFile', async () => {
        mockTenantSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: VIS_CONFIG, salesApp: { upiEnabled: false } });
        primeReentryPartner({ upiId: 'a@upi' });
        const assign = await mockPrisma.salesUserAssignment.findMany();
        assign[0].outlet.reKycFlags = { mobileNumber: true };
        assign[0].outlet.requiredPaymentType = 'ANY';
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue(assign);
        const res = await service.getMyOutlets(caller);
        expect((res.outlets[0].existingKyc as Record<string, unknown>).payoutNotOnFile).toBeUndefined();
      });

      it('audit #7: existingKyc.bankOnFile = a COMPLETE bank account on file (hidden / unverified included)', async () => {
        primeReentryPartner({ bankAccountNumber: '1', ifscCode: 'I', paymentDetailsStatus: 'UNVERIFIED' });
        let res = await service.getMyOutlets(caller);
        const ek = res.outlets[0].existingKyc as Record<string, unknown>;
        expect(ek.bankOnFile).toBe(true);
        expect(ek.accountNumber).toBe(''); // the hidden VALUE still never reaches the rep
        primeReentryPartner({ bankAccountNumber: '1' }); // no IFSC → not a complete account
        res = await service.getMyOutlets(caller);
        expect((res.outlets[0].existingKyc as Record<string, unknown>).bankOnFile).toBeUndefined();
      });

      it("a visible UPI → 'upi' (UPI-first, even when a bank account is also on file)", async () => {
        primeReentryPartner({ upiId: 'shop@upi', bankAccountNumber: '123', ifscCode: 'HDFC0001' });
        const res = await service.getMyOutlets(caller);
        expect(res.outlets[0].existingKyc!.paymentMode).toBe('upi');
      });

      it("bank only → 'bank'", async () => {
        primeReentryPartner({ bankAccountNumber: '123', ifscCode: 'HDFC0001' });
        const res = await service.getMyOutlets(caller);
        expect(res.outlets[0].existingKyc!.paymentMode).toBe('bank');
      });

      it('an UNVERIFIED / NEEDS_RECAPTURE (hidden) rail → null, like the payout fields', async () => {
        for (const status of ['UNVERIFIED', 'NEEDS_RECAPTURE']) {
          primeReentryPartner({ upiId: 'self@upi', paymentDetailsStatus: status });
          const res = await service.getMyOutlets(caller);
          expect(res.outlets[0].existingKyc).toMatchObject({ upiId: '', paymentMode: null });
        }
      });
    });

    it('FULLY hides admin-PARKED outlets via a null-safe OR-wrap (drops PARKED, keeps null + NOT_INTERESTED)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
      // The DB applies the where — assert the query carries the exact null-safe exclusion so
      // a PARKED outlet is dropped while a null-kycIntent (normal) and a NOT_INTERESTED outlet
      // are KEPT (the OR-null-wrap that the Prisma `{not:'PARKED'}` NULL-drop trap requires).
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      await service.getMyOutlets(caller);

      const where = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      expect(where.outlet).toEqual({ OR: [{ kycIntent: null }, { kycIntent: { not: 'PARKED' } }], deletedAt: null });
      // Soft-deleted outlets are hidden from the rep too (they can't be picked for a ticket).
      expect(where.outlet.deletedAt).toBeNull();
      // The wrap keeps null-kycIntent rows: the `{ kycIntent: null }` OR branch is present.
      expect(where.outlet.OR).toContainEqual({ kycIntent: null });
      // NOT_INTERESTED is NOT excluded — only PARKED is named in the `not`.
      expect(JSON.stringify(where.outlet)).not.toContain('NOT_INTERESTED');
      expect(JSON.stringify(where.outlet)).toContain('PARKED');
    });

    // ── Stream C: owner-group KYC pre-fill (parentPrefill) ──────────────────────
    // A child outlet grouped-before-KYC (Outlet.parentId set) whose parent is APPROVED.
    const groupedOutlet = (parent: Record<string, unknown> | null) => ({
      outlet: {
        id: 'o-child',
        outletCode: 'OC-CHILD',
        name: 'Child Outlet',
        phone: '999',
        city: 'Delhi',
        district: 'Central',
        state: 'DL',
        outletType: { code: 'RETAIL' },
        parentId: parent ? 'parent-1' : null,
        parent,
        partner: null, // not KYC'd yet — grouped before KYC
      },
    });
    const primeCaller = () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
    };

    it('emits parentPrefill (with groupPan) when the outlet is grouped under an APPROVED parent', async () => {
      primeCaller();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        groupedOutlet({ onboardedAt: new Date('2024-01-01T00:00:00.000Z') }),
      ]);
      // resolveGroupIdentity reads the parent via findFirst (where.id); an APPROVED parent carrying
      // details IS the source. resolveGroupPan reads the parent's PAN via findUnique.
      mockPrisma.channelPartner.findFirst.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(where.id
          ? {
              onboardedAt: new Date('2024-01-01T00:00:00.000Z'),
              businessName: 'Group Owner Co', ownerName: 'Group Owner',
              gstNumber: '07AAACT9811F1Z9', panNumber: 'AAACT9811F',
              bankName: 'HDFC', bankAccountNumber: '123456789', bankAccountHolder: 'Group Owner',
              ifscCode: 'HDFC0000001', upiId: 'owner@upi',
            }
          : null),
      );
      mockPrisma.channelPartner.findUnique.mockResolvedValue({ panNumber: 'AAACT9811F' });

      const res = await service.getMyOutlets(caller);
      const prefill = res.outlets[0].parentPrefill!;
      expect(prefill).toBeDefined();
      expect(prefill).toMatchObject({
        businessName: 'Group Owner Co',
        ownerName: 'Group Owner',
        gstNumber: '07AAACT9811F1Z9',
        panNumber: 'AAACT9811F',
        bankName: 'HDFC',
        bankAccountNumber: '123456789',
        bankAccountHolder: 'Group Owner',
        ifscCode: 'HDFC0000001',
        upiId: 'owner@upi',
        groupPan: 'AAACT9811F',
      });
    });

    it('emits parentPrefill from an APPROVED SIBLING when the parent carries no details', async () => {
      primeCaller();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([groupedOutlet({ onboardedAt: null })]);
      // Parent unapproved/no details → resolveGroupIdentity's 2nd findFirst (the sibling, no where.id).
      mockPrisma.channelPartner.findFirst.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(where.id
          ? { onboardedAt: null, panNumber: null }
          : {
              businessName: 'Sibling Store', ownerName: 'Sib Owner',
              gstNumber: null, panNumber: 'AAACT9811F',
              bankName: 'ICICI', bankAccountNumber: '999', bankAccountHolder: 'Sib Owner',
              ifscCode: 'ICIC0000001', upiId: 'sib@upi',
            }),
      );
      mockPrisma.channelPartner.findUnique.mockResolvedValue({ panNumber: null }); // parent has no PAN
      // resolveGroupPan → parent PAN null → sibling PAN (findFirst on outlet returns the sibling PAN).
      mockPrisma.outlet.findFirst.mockResolvedValue({ partner: { panNumber: 'AAACT9811F' } });

      const res = await service.getMyOutlets(caller);
      const prefill = res.outlets[0].parentPrefill!;
      expect(prefill).toMatchObject({
        businessName: 'Sibling Store', ownerName: 'Sib Owner', upiId: 'sib@upi',
        panNumber: 'AAACT9811F', groupPan: 'AAACT9811F',
      });
    });

    // F9 — the group's upiCaptureMethod travels with the UPI it prefills, under the SAME
    // payout-verified gating (resolveGroupIdentity blanks both for an unverified source).
    const primeApprovedParent = (extra: Record<string, unknown>) => {
      primeCaller();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        groupedOutlet({ onboardedAt: new Date('2024-01-01T00:00:00.000Z') }),
      ]);
      mockPrisma.channelPartner.findFirst.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(where.id
          ? {
              onboardedAt: new Date('2024-01-01T00:00:00.000Z'),
              businessName: 'Group Owner Co', ownerName: 'Group Owner',
              gstNumber: '07AAACT9811F1Z9', panNumber: 'AAACT9811F',
              bankName: null, bankAccountNumber: null, bankAccountHolder: null,
              ifscCode: null, upiId: 'owner@upi',
              ...extra,
            }
          : null),
      );
      mockPrisma.channelPartner.findUnique.mockResolvedValue({ panNumber: 'AAACT9811F' });
    };

    it('F9: parentPrefill carries the group UPI upiCaptureMethod alongside the UPI', async () => {
      primeApprovedParent({ upiCaptureMethod: 'MANUAL', paymentDetailsStatus: 'VERIFIED' });
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0].parentPrefill).toMatchObject({ upiId: 'owner@upi', upiCaptureMethod: 'MANUAL' });
    });

    it('F9: parentPrefill blanks upiCaptureMethod with the UPI when the group source payout is UNVERIFIED', async () => {
      primeApprovedParent({ upiCaptureMethod: 'QR', paymentDetailsStatus: 'UNVERIFIED' });
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0].parentPrefill).toMatchObject({ upiId: '', upiCaptureMethod: null });
    });

    it('F9: a legacy group UPI with no recorded method prefills upiCaptureMethod null', async () => {
      primeApprovedParent({});
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0].parentPrefill).toMatchObject({ upiId: 'owner@upi', upiCaptureMethod: null });
    });

    it('OMITS parentPrefill when the group has nothing verified (unapproved parent, no approved sibling)', async () => {
      primeCaller();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([groupedOutlet({ onboardedAt: null })]);
      mockPrisma.channelPartner.findFirst.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(where.id ? { onboardedAt: null, panNumber: null } : null),
      );
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0].parentPrefill).toBeUndefined();
    });

    it('OMITS parentPrefill when the outlet has no parent (ungrouped)', async () => {
      primeCaller();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([groupedOutlet(null)]);
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0].parentPrefill).toBeUndefined();
      expect(mockPrisma.channelPartner.findUnique).not.toHaveBeenCalled();
    });

    it('sets gstCertInheritable/chequeInheritable TRUE when the group source has both approved docs', async () => {
      primeCaller();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        groupedOutlet({ onboardedAt: new Date('2024-01-01T00:00:00.000Z') }),
      ]);
      mockPrisma.channelPartner.findFirst.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(where.id
          ? {
              onboardedAt: new Date('2024-01-01T00:00:00.000Z'),
              businessName: 'Group Owner Co', ownerName: 'Group Owner',
              gstNumber: '07AAACT9811F1Z9', panNumber: 'AAACT9811F',
              bankName: 'HDFC', bankAccountNumber: '123456789', bankAccountHolder: 'Group Owner',
              ifscCode: 'HDFC0000001', upiId: 'owner@upi',
            }
          : null),
      );
      mockPrisma.channelPartner.findUnique.mockResolvedValue({ panNumber: 'AAACT9811F' });
      // resolveGroupCarryForwardDocs: the source's approved submission carries BOTH docs.
      mockPrisma.kycSubmission.findFirst.mockResolvedValue({
        documents: [
          { documentType: 'GST_CERTIFICATE', fileUrl: 'u1', fileKey: 'k1', fileName: 'g.pdf', mimeType: 'application/pdf', fileSizeBytes: 10 },
          { documentType: 'CANCELLED_CHEQUE', fileUrl: 'u2', fileKey: 'k2', fileName: 'c.pdf', mimeType: 'application/pdf', fileSizeBytes: 20 },
        ],
      });

      const res = await service.getMyOutlets(caller);
      const prefill = res.outlets[0].parentPrefill!;
      expect(prefill.gstCertInheritable).toBe(true);
      expect(prefill.chequeInheritable).toBe(true);
    });

    it('sets both inheritability booleans FALSE when the group source has no approved docs', async () => {
      primeCaller();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        groupedOutlet({ onboardedAt: new Date('2024-01-01T00:00:00.000Z') }),
      ]);
      mockPrisma.channelPartner.findFirst.mockImplementation(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(where.id
          ? {
              onboardedAt: new Date('2024-01-01T00:00:00.000Z'),
              businessName: 'Group Owner Co', ownerName: 'Group Owner',
              gstNumber: '07AAACT9811F1Z9', panNumber: 'AAACT9811F',
              bankName: 'HDFC', bankAccountNumber: '123456789', bankAccountHolder: 'Group Owner',
              ifscCode: 'HDFC0000001', upiId: 'owner@upi',
            }
          : null),
      );
      mockPrisma.channelPartner.findUnique.mockResolvedValue({ panNumber: 'AAACT9811F' });
      // No approved submission → resolveGroupCarryForwardDocs returns both null.
      mockPrisma.kycSubmission.findFirst.mockResolvedValue(null);

      const res = await service.getMyOutlets(caller);
      const prefill = res.outlets[0].parentPrefill!;
      expect(prefill.gstCertInheritable).toBe(false);
      expect(prefill.chequeInheritable).toBe(false);
    });

    // ── Sales-assisted physical-gift redeem: delivery-address pre-fill (PLATFORM-WIDE) ──
    // The rep's redeem form pre-fills from the TARGET outlet's address on file — the same
    // pickDeliveryDefaults (junk-placeholder cleaning + valid-pincode rule) as /partner/me.
    const addrOutlet = (over: Record<string, unknown>) => ({
      salesUserId: 'caller-su',
      outlet: {
        id: 'o1', outletCode: 'OC1', name: 'Shop One', phone: '9830011252',
        addressLine1: '12 MG Road', addressLine2: null, city: 'Pune', district: 'West',
        state: 'Maharashtra', pincode: '411001', ownerName: null,
        outletType: { code: 'BSC' },
        partner: {
          id: 'cp1', phone: '9830011252', ownerName: 'Asha Patil',
          wallets: [{ redeemablePoints: 5000 }],
          kycSubmissions: [{ id: 'k1', status: 'APPROVED', createdAt: new Date('2024-05-01T00:00:00.000Z') }],
        },
        ...over,
      },
    });

    it('DA1: surfaces deliveryDefaults from the outlet address on file + the owner name for the recipient', async () => {
      primeCaller();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([addrOutlet({ addressLine2: 'Near Bus Stand' })]);
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0].deliveryDefaults).toEqual({
        line1: '12 MG Road, Near Bus Stand', city: 'Pune', state: 'Maharashtra', pincode: '411001',
      });
      expect(res.outlets[0].ownerName).toBe('Asha Patil');
      // Read from the EXISTING assignment query (no extra outlet query) — partner.ownerName selected.
      const include = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].include;
      expect(include.outlet.select.partner.select.ownerName).toBe(true);
      expect(mockPrisma.outlet.findMany).not.toHaveBeenCalled();
    });

    it('DA2: junk placeholders (-, NA, 0) and an invalid pincode become null — never pre-filled', async () => {
      primeCaller();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        addrOutlet({ addressLine1: '-', addressLine2: 'NA', pincode: '0', city: 'Pune', state: 'n/a' }),
      ]);
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0].deliveryDefaults).toEqual({ line1: null, city: 'Pune', state: null, pincode: null });
    });

    it('DA3: nothing usable on file → deliveryDefaults null; the outlet\'s own ownerName wins over the partner\'s', async () => {
      primeCaller();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        addrOutlet({ addressLine1: null, city: ' ', state: '.', pincode: null, ownerName: 'Outlet Owner' }),
      ]);
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0].deliveryDefaults).toBeNull();
      expect(res.outlets[0].ownerName).toBe('Outlet Owner');
    });

    it('DA4 (scoping): a rep never receives the address of an outlet outside their downline', async () => {
      // Tree: caller-su → isr1 (caller's downline); other-mgr → isr2 (a SIBLING branch).
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su', subordinates: [] });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'caller-su', reportingToId: null, userId: 'u-c' },
        { id: 'isr1', reportingToId: 'caller-su', userId: 'u-1' },
        { id: 'other-mgr', reportingToId: null, userId: 'u-o' },
        { id: 'isr2', reportingToId: 'other-mgr', userId: 'u-2' },
      ]);
      // Fake DB: honour the salesUserId scope the service asks for.
      const rows = [
        { ...addrOutlet({ id: 'o-mine', addressLine1: 'Mine Street' }), salesUserId: 'isr1' },
        { ...addrOutlet({ id: 'o-foreign', addressLine1: 'Foreign Street' }), salesUserId: 'isr2' },
      ];
      mockPrisma.salesUserAssignment.findMany.mockImplementationOnce(({ where }: { where: { salesUserId: { in: string[] } } }) =>
        Promise.resolve(rows.filter((r) => where.salesUserId.in.includes(r.salesUserId))),
      );

      const res = await service.getMyOutlets(caller);
      const scope = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where.salesUserId.in;
      expect([...scope].sort()).toEqual(['caller-su', 'isr1']);
      expect(res.outlets.map((o: { id: string }) => o.id)).toEqual(['o-mine']);
      expect(JSON.stringify(res)).not.toContain('Foreign Street');
    });

    it('DA5 (tenant scoping): a cross-tenant / non-sales caller gets no outlets and no addresses', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      const res = await service.getMyOutlets(caller);
      expect(res).toEqual({ outlets: [], members: [] });
      expect(mockPrisma.salesUser.findFirst.mock.calls[0][0].where).toMatchObject({
        userId: 'user-mgr', user: { clientId: 'deoleo' },
      });
      expect(mockPrisma.salesUserAssignment.findMany).not.toHaveBeenCalled();
    });
  });

  // ─── getMe (real sales identity for the header employee ID + profile) ──────────
  describe('getMe', () => {
    it('returns the real employeeCode + role from the SalesUser, scoped to the caller', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        employeeCode: 'XSR-M001', region: 'West', zone: 'Z1',
        user: { name: 'Anita Rep', phone: '9900000041' },
        hierarchyLevel: { code: 'SALES_ISR', name: 'Executive Sales Representative', level: 5 },
      });
      const res = await service.getMe(caller);
      const where = mockPrisma.salesUser.findFirst.mock.calls[0][0].where;
      expect(where).toEqual({ userId: 'user-mgr', user: { clientId: 'deoleo' }, deletedAt: null });
      expect(res).toEqual({
        employeeCode: 'XSR-M001', role: 'SALES_ISR', roleLabel: 'Executive Sales Representative',
        level: 5, region: 'West', zone: 'Z1', name: 'Anita Rep', phone: '9900000041',
        features: TENANT_FEATURES,
        visibilityGuideEnabled: false,
      });
    });

    it('visibilityGuideEnabled: Deoleo (visibility OFF) → false with NO guide-table query at all (D-F3)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      expect((await service.getMe(caller)).visibilityGuideEnabled).toBe(false);
      expect((await service.getMe(caller)).visibilityGuideEnabled).toBe(false);
      expect(mockPrisma.visibilityGuide.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityGuideVersion.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityGuideCampaign.findMany).not.toHaveBeenCalled();
    });

    it('visibilityGuideEnabled: visibility ON but no guide row → false, ONE cached guide-row read, no version/campaign reads', async () => {
      mockTenantSettings.getEffectiveSettings.mockResolvedValue({ visibilityEnabled: true, visibilityConfig: VIS_CONFIG });
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      expect((await service.getMe(caller)).visibilityGuideEnabled).toBe(false);
      expect((await service.getMe(caller)).visibilityGuideEnabled).toBe(false); // second open: served from the cache
      expect(mockPrisma.visibilityGuide.findUnique).toHaveBeenCalledTimes(1);
      expect(mockPrisma.visibilityGuide.findUnique).toHaveBeenCalledWith({ where: { clientId: 'deoleo' }, select: { enabled: true } });
      expect(mockPrisma.visibilityGuideVersion.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityGuideCampaign.findMany).not.toHaveBeenCalled();
    });

    it('visibilityGuideEnabled: a DISABLED guide → false; an ENABLED guide → true', async () => {
      mockTenantSettings.getEffectiveSettings.mockResolvedValue({ visibilityEnabled: true, visibilityConfig: VIS_CONFIG });
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      mockPrisma.visibilityGuide.findUnique.mockResolvedValue({ enabled: false });
      expect((await service.getMe({ ...caller, clientId: 'c-off' })).visibilityGuideEnabled).toBe(false);
      mockPrisma.visibilityGuide.findUnique.mockResolvedValue({ enabled: true });
      expect((await service.getMe({ ...caller, clientId: 'c-on' })).visibilityGuideEnabled).toBe(true);
    });

    it('visibilityGuideEnabled: a failed guide read never breaks /sales/me → null = unknown, never a silent false (logged as an error)', async () => {
      mockTenantSettings.getEffectiveSettings.mockResolvedValue({ visibilityEnabled: true, visibilityConfig: VIS_CONFIG });
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      mockPrisma.visibilityGuide.findUnique.mockRejectedValue(new Error('relation "visibility_guides" does not exist'));
      const err = jest.spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error').mockImplementation(() => undefined);
      const res = await service.getMe(caller);
      expect(res.visibilityGuideEnabled).toBeNull();
      expect(res.features).toEqual(TENANT_FEATURES);
      expect(err).toHaveBeenCalledWith(expect.stringContaining('client deoleo'));
      expect(err).toHaveBeenCalledWith(expect.stringContaining('answering null (unknown)'));
    });

    it('includes the DB-backed tenant feature blob (resolveClient) on /sales/me', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      const res = await service.getMe(caller);
      expect(mockTenant.resolveClient).toHaveBeenCalledWith('deoleo');
      expect(res.features).toEqual(TENANT_FEATURES);
    });

    it('falls back to JWT name/phone + null employeeCode when not a sales user', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      const res = await service.getMe({ ...caller, name: 'JWT Name', phone: '99' });
      expect(res.employeeCode).toBeNull();
      expect(res.role).toBeNull();
      expect(res.name).toBe('JWT Name');
      expect(res.phone).toBe('99');
    });
  });

  // ─── getTargets (real target vs achievement, summed across the rep's outlets) ──
  describe('getTargets', () => {
    it('returns empty when the caller is not a sales user', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      const res = await service.getTargets(caller);
      expect(res).toEqual({ period: null, outletCount: 0, kpis: [], trend: [] });
    });

    it('returns empty when the rep has no assigned outlets', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      const res = await service.getTargets(caller);
      expect(res).toEqual({ period: null, outletCount: 0, kpis: [], trend: [] });
    });

    it('sums target + achieved per KPI across the rep\'s outlets, primary first, with pace', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } }, { outlet: { outletCode: 'O2', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
      ]);
      mockPrisma.outletTarget.findFirst.mockResolvedValue({ month: '2026-05' });
      // current-month targets: two outlets
      mockPrisma.outletTarget.findMany
        .mockResolvedValueOnce([
          // Real rows always carry outletCode (the OUTLET_COUNT roll-up keys aggregation by it).
          { outletCode: 'O1', targetValues: { CONSISTENCY: 500, FOCUS: 100 } },
          { outletCode: 'O2', targetValues: { CONSISTENCY: 400 } },
        ])
        // trend query (6 months) — return nothing extra
        .mockResolvedValueOnce([]);
      mockPrisma.outletSalesRecord.findMany
        .mockResolvedValueOnce([
          { outletCode: 'O1', kpiValues: { CONSISTENCY: 450, FOCUS: 0 } },
          { outletCode: 'O2', kpiValues: { CONSISTENCY: 200 } },
        ])
        .mockResolvedValueOnce([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'FOCUS', label: 'Focus Pack', unit: 'units', isPrimary: false },
        { code: 'CONSISTENCY', label: 'Consistency', unit: 'Litre', isPrimary: true },
      ]);

      const res = await service.getTargets(caller, '2026-05');
      expect(res.period).toBe('2026-05');
      expect(res.outletCount).toBe(2);
      // primary KPI first
      expect(res.kpis[0]).toMatchObject({
        code: 'CONSISTENCY', isPrimary: true, unit: 'Litre',
        target: 900, achieved: 650, // 500+400 vs 450+200
      });
      expect(res.kpis[0].pace).toBeCloseTo(650 / 900);
      const focus = res.kpis.find((k: { code: string }) => k.code === 'FOCUS')!;
      expect(focus).toMatchObject({ target: 100, achieved: 0, pace: 0 });
      // trend has 6 month buckets on the primary KPI
      expect(res.trend).toHaveLength(6);
      expect(res.trend[5].month).toBe('2026-05');
    });

    it('OUTLET_COUNT roll-up counts outlets that met their own target (not a sum)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { outlet: { outletCode: 'O2', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { outlet: { outletCode: 'O3', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
      ]);
      mockPrisma.outletTarget.findMany
        .mockResolvedValueOnce([
          { outletCode: 'O1', targetValues: { LINES: 10 } },
          { outletCode: 'O2', targetValues: { LINES: 8 } },
          { outletCode: 'O3', targetValues: { LINES: 0 } }, // no target → excluded from denominator
        ])
        .mockResolvedValueOnce([]); // trend
      mockPrisma.outletSalesRecord.findMany
        .mockResolvedValueOnce([
          { outletCode: 'O1', kpiValues: { LINES: 12 } }, // met (12 >= 10)
          { outletCode: 'O2', kpiValues: { LINES: 5 } },  // missed (5 < 8)
        ])
        .mockResolvedValueOnce([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'LINES', label: 'Lines', unit: 'Unit', isPrimary: true, order: 1, rollup: 'OUTLET_COUNT' },
      ]);

      const res = await service.getTargets(caller, '2026-05');
      const lines = res.kpis.find((k: { code: string }) => k.code === 'LINES')!;
      // 2 outlets have a LINES target (O1, O2); exactly 1 met it (O1) → 1 / 2 outlets.
      expect(lines).toMatchObject({ rollup: 'OUTLET_COUNT', target: 2, achieved: 1 });
      expect(lines.pace).toBeCloseTo(0.5);
    });

    it('SUM "vs target" achieved counts TARGETED outlets only; untargeted sales apart; no data → null (owner 2026-11-27)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { outlet: { outletCode: 'O2', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { outlet: { outletCode: 'O3', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
      ]);
      mockPrisma.outletTarget.findMany
        .mockResolvedValueOnce([
          { outletCode: 'O1', targetValues: { SALES: 1000, NODATA: 50 } },
          { outletCode: 'O3', targetValues: { SALES: 0 } },
        ])
        .mockResolvedValueOnce([]); // trend
      mockPrisma.outletSalesRecord.findMany
        .mockResolvedValueOnce([
          { outletCode: 'O1', kpiValues: { SALES: 500, GATE: 10 } },
          { outletCode: 'O2', kpiValues: { SALES: 2000, GATE: 20 } },
          { outletCode: 'O3', kpiValues: { SALES: 300 } },
        ])
        .mockResolvedValueOnce([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'SALES', label: 'Sales', unit: 'INR', isPrimary: true },
        { code: 'GATE', label: 'Gate', unit: 'INR', isPrimary: false },
        { code: 'NODATA', label: 'No data', unit: 'INR', isPrimary: false },
      ]);

      const res = await service.getTargets(caller, '2026-05');
      const by = (c: string) => res.kpis.find((k: { code: string }) => k.code === c)!;
      expect(by('SALES')).toMatchObject({ target: 1000, achieved: 500, pace: 0.5, untargetedAchieved: 2300 });
      expect(by('GATE')).toMatchObject({ target: 0, achieved: 30, pace: null });
      expect(by('GATE')).not.toHaveProperty('untargetedAchieved');
      // A targeted KPI no outlet reported → null (never a stated 0 / full "to go").
      expect(by('NODATA')).toMatchObject({ target: 50, achieved: null, pace: null });
    });

    it('round-6 #6: OUTLET_COUNT KPI with targets but NO achievement imported → achieved null (not "0 met")', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } }]);
      mockPrisma.outletTarget.findMany.mockResolvedValueOnce([{ outletCode: 'O1', targetValues: { LINES: 10 } }]).mockResolvedValueOnce([]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'LINES', label: 'Lines', unit: 'Unit', isPrimary: true, order: 1, rollup: 'OUTLET_COUNT' }]);
      const res = await service.getTargets(caller, '2026-05');
      expect(res.kpis[0]).toMatchObject({ rollup: 'OUTLET_COUNT', target: 1, achieved: null, pace: null });
    });

    it('with NO period, defaults to the CURRENT calendar month — not a future target month', async () => {
      // Regression: targets existed for a future month (2026-08) but achievements only
      // for the current month; picking the latest TARGET month showed 0 achievement.
      const cm = currentMonthKey();
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } }]);
      mockPrisma.outletTarget.findMany
        .mockResolvedValueOnce([{ targetValues: { MONTH: 100 } }]) // target for the current month
        .mockResolvedValueOnce([]);                                // trend
      mockPrisma.outletSalesRecord.findMany
        .mockResolvedValueOnce([{ kpiValues: { MONTH: 40 } }])     // achievement for the current month
        .mockResolvedValueOnce([]);                                // trend
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'MONTH', label: 'Monthly', unit: 'Litre', isPrimary: true },
      ]);

      const res = await service.getTargets(caller); // no period
      expect(res.period).toBe(cm);
      expect(res.kpis[0]).toMatchObject({ code: 'MONTH', target: 100, achieved: 40 });
      // Anchored on the calendar month — no "latest target/achievement month" DB lookup.
      expect(mockPrisma.outletTarget.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.outletSalesRecord.findFirst).not.toHaveBeenCalled();
      // The month-scoped queries used the current month.
      expect(mockPrisma.outletTarget.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ month: cm }) }),
      );
    });
  });

  // ─── getOutletTargets (real PER-OUTLET KPIs for the Outlets list page) ─────────
  describe('getTargetTrend', () => {
    beforeEach(() => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { outlet: { outletCode: 'O2', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { outlet: { outletCode: 'O3', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
      ]);
    });

    it('SUM KPI → sums target/achieved per month across the active outlets', async () => {
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'MONTH_TGT', label: 'Month Target', unit: 'cases', isPrimary: true, order: 1, rollup: 'SUM' },
      ]);
      const cur = currentMonthKey();
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, targetValues: { MONTH_TGT: 100 } },
        { outletCode: 'O2', month: cur, targetValues: { MONTH_TGT: 50 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, kpiValues: { MONTH_TGT: 40 } },
        { outletCode: 'O2', month: cur, kpiValues: { MONTH_TGT: 10 } },
      ]);
      const res = await service.getTargetTrend(caller);
      expect(res).toMatchObject({ kpiCode: 'MONTH_TGT', rollup: 'SUM' });
      expect(res.trend).toHaveLength(6);
      expect(res.trend[5]).toMatchObject({ month: cur, target: 150, achieved: 50 });
    });

    it('re-audit #3: SUM trend counts TARGETED outlets only; a month with no target sums every outlet', async () => {
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'MONTH_TGT', label: 'Month Target', unit: 'cases', isPrimary: true, order: 1, rollup: 'SUM' },
      ]);
      const cur = currentMonthKey();
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, targetValues: { MONTH_TGT: 100 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, kpiValues: { MONTH_TGT: 40 } },
        { outletCode: 'O2', month: cur, kpiValues: { MONTH_TGT: 900 } }, // no target → excluded
      ]);
      const res = await service.getTargetTrend(caller);
      expect(res.trend[5]).toMatchObject({ month: cur, target: 100, achieved: 40 });
    });

    it('OUTLET_COUNT KPI → counts outlets that met their own target per month', async () => {
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'LINES', label: 'Lines', unit: 'Unit', isPrimary: true, order: 1, rollup: 'OUTLET_COUNT' },
      ]);
      const cur = currentMonthKey();
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, targetValues: { LINES: 10 } },
        { outletCode: 'O2', month: cur, targetValues: { LINES: 8 } },
        { outletCode: 'O3', month: cur, targetValues: { LINES: 0 } }, // no target → excluded
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, kpiValues: { LINES: 12 } }, // met
        { outletCode: 'O2', month: cur, kpiValues: { LINES: 5 } },  // missed
      ]);
      const res = await service.getTargetTrend(caller, 'LINES');
      expect(res.rollup).toBe('OUTLET_COUNT');
      expect(res.trend[5]).toMatchObject({ month: cur, target: 2, achieved: 1 });
    });

    it('program filter restricts the trend to outlets in that program', async () => {
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'MONTH_TGT', label: 'Month Target', unit: 'cases', isPrimary: true, order: 1, rollup: 'SUM' },
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([{ outletCode: 'O1' }]); // only O1 in "Unnati"
      const cur = currentMonthKey();
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, targetValues: { MONTH_TGT: 100 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, kpiValues: { MONTH_TGT: 90 } },
      ]);
      const res = await service.getTargetTrend(caller, undefined, 'Unnati');
      expect(mockPrisma.outlet.findMany).toHaveBeenCalled();
      expect(mockPrisma.outlet.findMany.mock.calls[0][0].where).toMatchObject({
        clientId: 'deoleo', programName: 'Unnati', deletedAt: null,
      });
      expect(res.trend[5]).toMatchObject({ month: cur, target: 100, achieved: 90 });
    });

    it('single outlet → raw SUM series for that outlet even when the KPI is OUTLET_COUNT', async () => {
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'LINES', label: 'Lines', unit: 'Unit', isPrimary: true, order: 1, rollup: 'OUTLET_COUNT' },
      ]);
      const cur = currentMonthKey();
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, targetValues: { LINES: 10 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, kpiValues: { LINES: 12 } },
      ]);
      const res = await service.getTargetTrend(caller, 'LINES', undefined, 'O1');
      // A single outlet is forced to SUM → raw values (10/12), NOT a 0/1 "met target" count;
      // and the program path is never taken.
      expect(res.rollup).toBe('SUM');
      expect(mockPrisma.outlet.findMany).not.toHaveBeenCalled();
      expect(res.trend[5]).toMatchObject({ month: cur, target: 10, achieved: 12 });
    });

    it('single outlet authorizes via the FULL subtree — incl. a pending/non-active outlet', async () => {
      // A pending (isActive:false) outlet is in `all` but NOT `active`; the single-outlet trend
      // must still show its data so it matches the detail-page card's scope (not an empty chart).
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { outlet: { outletCode: 'O4', isActive: false } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'MONTH_TGT', label: 'Month Target', unit: 'cases', isPrimary: true, order: 1, rollup: 'SUM' },
      ]);
      const cur = currentMonthKey();
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O4', month: cur, targetValues: { MONTH_TGT: 100 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O4', month: cur, kpiValues: { MONTH_TGT: 80 } },
      ]);
      const res = await service.getTargetTrend(caller, 'MONTH_TGT', undefined, 'O4');
      expect(res.trend[5]).toMatchObject({ month: cur, target: 100, achieved: 80 });
    });

    it("single outlet outside the caller's reach → empty (all-zero) trend", async () => {
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'MONTH_TGT', label: 'Month Target', unit: 'cases', isPrimary: true, order: 1, rollup: 'SUM' },
      ]);
      const res = await service.getTargetTrend(caller, undefined, undefined, 'O9');
      expect(res.trend).toHaveLength(6);
      expect(
        // round-5 #6: no sales data → achieved null (never a stated 0).
        res.trend.every((p: { target: number; achieved: number | null }) => p.target === 0 && p.achieved === null),
      ).toBe(true);
    });
  });

  describe('getTeamView', () => {
    const edges = [
      { id: 'root', reportingToId: null },
      { id: 'so1', reportingToId: 'root' },
      { id: 'so2', reportingToId: 'root' },
      { id: 'isr1', reportingToId: 'so1' },
      { id: 'isr2', reportingToId: 'so2' },
    ];
    const sub = (id: string, name: string, code: string) => ({
      id, employeeCode: code, region: null, zone: null,
      user: { name, phone: '' }, hierarchyLevel: { code: 'SO', name: 'SO' },
      _count: { subordinates: 1 },
    });
    // My Team counts KYC-approved AND active outlets (owner 2026-12-15) → fixtures are active unless stated.
    const approved = { isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } };

    function primeHappy() {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'root', user: { name: 'Root', phone: '' },
        hierarchyLevel: { code: 'ASM', name: 'ASM', level: 3 },
        subordinates: [sub('so1', 'SO One', 'SO1'), sub('so2', 'SO Two', 'SO2')],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue(edges);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'K', label: 'KPI K', isPrimary: true, order: 1 }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'Unnati', outletType: { code: 'SSS', name: 'Retailer' }, ...approved } },
        { salesUserId: 'isr1', outlet: { id: 'o2', outletCode: 'O2', programName: 'Unnati', outletType: { code: 'SSS', name: 'Retailer' }, ...approved } },
        { salesUserId: 'isr2', outlet: { id: 'o3', outletCode: 'O3', programName: 'BSC', outletType: { code: 'WHOLESALER', name: 'Wholesaler' }, ...approved } },
      ]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', targetValues: { K: 10 } },
        { outletCode: 'O2', targetValues: { K: 10 } },
        { outletCode: 'O3', targetValues: { K: 10 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', kpiValues: { K: 12 } }, // hit
        { outletCode: 'O2', kpiValues: { K: 5 } },  // miss
        { outletCode: 'O3', kpiValues: { K: 20 } }, // hit
      ]);
    }

    it('scores each direct report by outlets-hit-target ÷ outlets-with-target, ascending (worst first)', async () => {
      primeHappy();
      const res = await service.getTeamView(caller, { kpi: 'K' });
      expect(res.mode).toBe('SINGLE');
      expect(res.members.map((m: { id: string }) => m.id)).toEqual(['so1', 'so2']); // 50% before 100%
      expect(res.members[0]).toMatchObject({ id: 'so1', outletsWithTarget: 2, outletsAchieved: 1, achievedPct: 50 });
      expect(res.members[1]).toMatchObject({ id: 'so2', outletsWithTarget: 1, outletsAchieved: 1, achievedPct: 100 });
      expect(res.summary).toMatchObject({ outlets: 3, kycDone: 3, avgTargetPct: 66 }); // 2 of 3 across the team → 66.67% FLOORED (owner 2026-11-27)
      expect(res.filterOptions.programs).toEqual(['BSC', 'Unnati']);
    });

    it('the outletType filter narrows the outlet population (and empties non-matching members)', async () => {
      primeHappy();
      const res = await service.getTeamView(caller, { outletType: 'WHOLESALER', kpi: 'K' });
      expect(res.members.find((m: { id: string }) => m.id === 'so1')).toMatchObject({ outletsWithTarget: 0, achievedPct: null });
      expect(res.members.find((m: { id: string }) => m.id === 'so2')).toMatchObject({ outletsWithTarget: 1, achievedPct: 100 });
      expect(res.summary.outlets).toBe(1);
    });

    it('sorts a null-% member (no targeted outlets) BELOW a 0% member', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'root', user: { name: 'Root', phone: '' },
        hierarchyLevel: { code: 'ASM', name: 'ASM', level: 3 },
        subordinates: [sub('so1', 'SO One', 'SO1'), sub('so2', 'SO Two', 'SO2')],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue(edges);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'K', label: 'KPI K', isPrimary: true, order: 1 }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'Unnati', outletType: { code: 'SSS', name: 'Retailer' }, ...approved } },
        { salesUserId: 'isr2', outlet: { id: 'o3', outletCode: 'O3', programName: 'BSC', outletType: { code: 'WHOLESALER', name: 'Wholesaler' }, ...approved } },
      ]);
      // O1 HAS a target (so1 → 0% after a miss); O3 has NO target for K (so2 → null, no targeted outlets).
      mockPrisma.outletTarget.findMany.mockResolvedValue([{ outletCode: 'O1', targetValues: { K: 10 } }]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'O1', kpiValues: { K: 0 } }]);
      const res = await service.getTeamView(caller, { kpi: 'K' });
      expect(res.members.map((m: { id: string }) => m.id)).toEqual(['so1', 'so2']); // 0% above null
      expect(res.members[0]).toMatchObject({ id: 'so1', achievedPct: 0 });
      expect(res.members[1]).toMatchObject({ id: 'so2', achievedPct: null });
    });

    it('no enabled KPIs (empty tenant) → OVERVIEW with empty kpis, null avgScore, null member scores', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'root', user: { name: 'Root', phone: '' },
        hierarchyLevel: { code: 'ASM', name: 'ASM', level: 3 },
        subordinates: [sub('so1', 'SO One', 'SO1')],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue(edges);
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'Unnati', outletType: { code: 'SSS', name: 'Retailer' }, ...approved } },
      ]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
      const res: any = await service.getTeamView(caller, {}); // empty kpi → OVERVIEW (new default)
      expect(res.mode).toBe('OVERVIEW');
      expect(res.kpis).toEqual([]);
      expect(res.filterOptions.kpis).toEqual([]);
      expect(res.summary.avgScore).toBeNull();
      expect(res.members[0]).toMatchObject({ id: 'so1', score: null, kpiPercents: {} });
    });

    // ── OVERVIEW mode (the new default) ─────────────────────────────────────────────────
    function primeOverview() {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'root', user: { name: 'Root', phone: '' },
        hierarchyLevel: { code: 'ASM', name: 'ASM', level: 3 },
        subordinates: [sub('so1', 'SO One', 'SO1'), sub('so2', 'SO Two', 'SO2')],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue(edges);
      // Two KPIs, out of KpiDef.order so we can assert ordering is honoured (A before B).
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'A', label: 'KPI A', isPrimary: true, order: 1 },
        { code: 'B', label: 'KPI B', isPrimary: false, order: 2 },
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'Unnati', outletType: { code: 'SSS', name: 'Retailer' }, ...approved } },
        { salesUserId: 'isr1', outlet: { id: 'o2', outletCode: 'O2', programName: 'Unnati', outletType: { code: 'SSS', name: 'Retailer' }, ...approved } },
        { salesUserId: 'isr2', outlet: { id: 'o3', outletCode: 'O3', programName: 'BSC', outletType: { code: 'WHOLESALER', name: 'Wholesaler' }, ...approved } },
      ]);
      // so1 (O1,O2): A → O1 hit, O2 miss (50%); B → only O1 targeted & hit (100%) → score 75.
      // so2 (O3): A → hit (100%); B → no target (null) → score 100.
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', targetValues: { A: 10, B: 10 } },
        { outletCode: 'O2', targetValues: { A: 10 } },
        { outletCode: 'O3', targetValues: { A: 10 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', kpiValues: { A: 12, B: 12 } },
        { outletCode: 'O2', kpiValues: { A: 5 } },
        { outletCode: 'O3', kpiValues: { A: 20 } },
      ]);
    }

    it('OVERVIEW payload shape + per-KPI % + simple-average score + ascending sort', async () => {
      primeOverview();
      const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
      expect(res.mode).toBe('OVERVIEW');
      // kpis = ALL tenant KpiDefs, ordered by KpiDef.order.
      expect(res.kpis).toEqual([{ code: 'A', label: 'KPI A', unit: '', rollup: 'SUM' }, { code: 'B', label: 'KPI B', unit: '', rollup: 'SUM' }]); // unit: additive 2026-12-15
      // No memberId → no `member` on the root call.
      expect(res).not.toHaveProperty('member');
      expect(res.filterOptions.kpis).toEqual([{ code: 'A', label: 'KPI A' }, { code: 'B', label: 'KPI B' }]);
      // Ascending by score (worst first): so1 (75) before so2 (100).
      expect(res.members.map((m: { id: string }) => m.id)).toEqual(['so1', 'so2']);
      expect(res.members[0]).toMatchObject({
        id: 'so1', outlets: 2, teamSize: 1, kycDone: 2,
        kpiPercents: { A: 50, B: 100 }, score: 75,
      });
      expect(res.members[1]).toMatchObject({
        id: 'so2', outlets: 1, kpiPercents: { A: 100, B: null }, score: 100,
      });
      // summary: team-wide counts + avg of the members' non-null scores ((75+100)/2 = 87.5 → FLOORED 87;
      // a member is still short, so never 100 either — re-audit #2).
      expect(res.summary).toMatchObject({ outlets: 3, kycDone: 3, kycPending: 0, avgScore: 87 });
    });

    it('OVERVIEW: each per-KPI % equals the single-KPI % for the same KPI (A)', async () => {
      primeOverview();
      const ov: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
      primeOverview();
      const single: any = await service.getTeamView(caller, { kpi: 'A' });
      expect(single.mode).toBe('SINGLE');
      const ovSo1 = ov.members.find((m: { id: string }) => m.id === 'so1')!;
      const singleSo1 = single.members.find((m: { id: string }) => m.id === 'so1')!;
      expect(ovSo1.kpiPercents.A).toBe(singleSo1.achievedPct); // both 50
      const ovSo2 = ov.members.find((m: { id: string }) => m.id === 'so2')!;
      const singleSo2 = single.members.find((m: { id: string }) => m.id === 'so2')!;
      expect(ovSo2.kpiPercents.A).toBe(singleSo2.achievedPct); // both 100
    });

    it('OVERVIEW: a member with no targeted outlet for ANY KPI → score null, sorts LAST', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'root', user: { name: 'Root', phone: '' },
        hierarchyLevel: { code: 'ASM', name: 'ASM', level: 3 },
        subordinates: [sub('so1', 'SO One', 'SO1'), sub('so2', 'SO Two', 'SO2')],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue(edges);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'A', label: 'KPI A', isPrimary: true, order: 1 },
        { code: 'B', label: 'KPI B', isPrimary: false, order: 2 },
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'Unnati', outletType: { code: 'SSS', name: 'Retailer' }, ...approved } },
        { salesUserId: 'isr2', outlet: { id: 'o3', outletCode: 'O3', programName: 'BSC', outletType: { code: 'WHOLESALER', name: 'Wholesaler' }, ...approved } },
      ]);
      // O1 has a target for A (so1 → 0% after a miss). O3 has NO target for A or B (so2 → null).
      mockPrisma.outletTarget.findMany.mockResolvedValue([{ outletCode: 'O1', targetValues: { A: 10 } }]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([{ outletCode: 'O1', kpiValues: { A: 0 } }]);
      const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
      expect(res.members.map((m: { id: string }) => m.id)).toEqual(['so1', 'so2']); // 0 above null
      expect(res.members[0]).toMatchObject({ id: 'so1', kpiPercents: { A: 0, B: null }, score: 0 });
      expect(res.members[1]).toMatchObject({ id: 'so2', kpiPercents: { A: null, B: null }, score: null });
    });

    it('OVERVIEW drill-down (memberId) includes the member {id,name,roleLabel}', async () => {
      primeOverview();
      const res: any = await service.getTeamView(caller, { memberId: 'root', kpi: 'OVERVIEW' });
      expect(res.mode).toBe('OVERVIEW');
      expect(res.member).toEqual({ id: 'root', name: 'Root', roleLabel: 'ASM' });
    });

    it('OVERVIEW: empty tenant (no root sales user) → empty members, null avgScore', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'A', label: 'KPI A', isPrimary: true, order: 1 }]);
      const res: any = await service.getTeamView(caller, {}); // default → OVERVIEW
      expect(res.mode).toBe('OVERVIEW');
      expect(res.members).toEqual([]);
      expect(res.summary).toEqual({ outlets: 0, kycDone: 0, kycPending: 0, avgScore: null });
      expect(res.kpis).toEqual([{ code: 'A', label: 'KPI A', unit: '', rollup: 'SUM' }]);
    });

    it('SINGLE mode (explicit real kpi) still returns the old shape + a mode:SINGLE flag', async () => {
      primeHappy();
      const res: any = await service.getTeamView(caller, { kpi: 'K' });
      expect(res.mode).toBe('SINGLE');
      // Old single-KPI shape intact: member{...role,level}, kpiCode, achievedPct/outletsWithTarget etc.
      expect(res.kpiCode).toBe('K');
      expect(res.member).toMatchObject({ id: 'root', roleLabel: 'ASM', role: 'ASM', level: 3 });
      expect(res.summary).toMatchObject({ avgTargetPct: 66 }); // 2/3 floored, never rounded up
      expect(res.members[0]).toMatchObject({ id: 'so1', outletsWithTarget: 2, outletsAchieved: 1, achievedPct: 50 });
      expect(res.members[0]).not.toHaveProperty('kpiPercents');
      expect(res.members[0]).not.toHaveProperty('score');
    });

    it('a drill-down memberId outside the caller subtree is Forbidden', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'root' });
      mockPrisma.salesUser.findMany.mockResolvedValue(edges); // 'x' is not in the tenant edges
      await expect(service.getTeamView(caller, { memberId: 'x' })).rejects.toThrow('Forbidden');
    });

    // ── MONEY LINE + team totals (owner-approved 2026-12-15, platform-wide) ──────────────────
    // Population (owner 2026-12-15): KYC-APPROVED **and ACTIVE** outlets — for the % AND the ₹.
    describe('money line (absolute achieved / target) + team totals', () => {
      // root(ASM) → so1 → isr1 ; root → so2 → isr2 ; root holds O9 itself ; O5 is assigned to BOTH isr1 + isr2.
      // O2 = KYC pending ; O6 = KYC approved but INACTIVE ; O7 = no target, net RETURNS (-2,000).
      const pending = { partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'PENDING' }] } };
      function primeMoney(kpis: unknown[] = [
        { code: 'TOTAL', label: 'Total', unit: 'INR', isPrimary: true, order: 1 },
        { code: 'LINES', label: 'Lines', unit: 'Lines', isPrimary: false, order: 2 },
        { code: 'FB', label: 'Focus Brand', unit: 'INR', rollup: 'OUTLET_COUNT', isPrimary: false, order: 3 },
      ]) {
        mockPrisma.salesUser.findFirst.mockResolvedValue({
          id: 'root', user: { name: 'Root', phone: '' },
          hierarchyLevel: { code: 'ASM', name: 'ASM', level: 3 },
          subordinates: [sub('so1', 'SO One', 'SO1'), sub('so2', 'SO Two', 'SO2')],
        });
        mockPrisma.salesUser.findMany.mockResolvedValue(edges);
        mockPrisma.kpiDef.findMany.mockResolvedValue(kpis);
        const o = (salesUserId: string, id: string, code: string, programName: string, kyc: object = approved) =>
          ({ salesUserId, outlet: { id, outletCode: code, programName, outletType: { code: 'SSS', name: 'Retailer' }, ...kyc } });
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
          o('isr1', 'o1', 'O1', 'RLP'),
          o('isr1', 'o2', 'O2', 'RLP', pending),
          o('isr1', 'o6', 'O6', 'RLP', { ...approved, isActive: false }),
          o('isr1', 'o5', 'O5', 'RLP'),
          o('isr2', 'o5', 'O5', 'RLP'), // the SAME outlet in a second branch
          o('isr2', 'o3', 'O3', 'BSC'),
          o('isr2', 'o7', 'O7', 'RLP'),
          o('root', 'o9', 'O9', 'BSC'), // the root's own outlet (in no member's subtree)
        ]);
        mockPrisma.outletTarget.findMany.mockResolvedValue([
          { outletCode: 'O1', targetValues: { TOTAL: 100000, LINES: 10, FB: 1 } },
          { outletCode: 'O2', targetValues: { TOTAL: 50000 } },
          { outletCode: 'O6', targetValues: { TOTAL: 8000, FB: 1 } },
          { outletCode: 'O5', targetValues: { TOTAL: 20000 } },
          { outletCode: 'O3', targetValues: { TOTAL: 30000, FB: 1 } },
          { outletCode: 'O9', targetValues: { TOTAL: 5000 } },
        ]);
        mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
          { outletCode: 'O1', kpiValues: { TOTAL: 40000, LINES: 4, FB: 1 } },
          { outletCode: 'O2', kpiValues: { TOTAL: 10000 } },
          { outletCode: 'O6', kpiValues: { TOTAL: 9000, FB: 1 } },
          { outletCode: 'O5', kpiValues: { TOTAL: 25000 } },
          { outletCode: 'O3', kpiValues: { TOTAL: 30000, LINES: 7, FB: 0 } }, // LINES sale with NO LINES target
          { outletCode: 'O7', kpiValues: { TOTAL: -2000 } },                   // returns at an untargeted outlet
          { outletCode: 'O9', kpiValues: { TOTAL: 1000 } },
        ]);
      }
      const byId = (res: any, id: string) => res.members.find((m: { id: string }) => m.id === id);
      const pair = (achieved: number | null, target: number | null, extra: Record<string, unknown> = {}) =>
        ({ achieved, target, untargeted: 0, outletsWithTarget: 0, outletsAtTarget: 0, excludedTarget: 0, excludedOutlets: 0,
          excludedSales: 0, excludedSalesOutlets: 0, excludedReasons: {}, ...extra });
      // so1's excluded outlets: O2 (KYC pending: ₹50,000 target, ₹10,000 sales) + O6 (approved, inactive: ₹8,000 / ₹9,000).
      const SO1_EX = { excludedTarget: 58000, excludedOutlets: 2, excludedSales: 19000, excludedSalesOutlets: 2,
        excludedReasons: { 'KYC not approved': 1, 'outlet inactive': 1 } };

      it('OVERVIEW: member pair over KYC-approved + ACTIVE outlets only; pending + inactive targets reported apart; moneyKpi names it', async () => {
        primeMoney();
        const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
        expect(res.moneyKpi).toEqual({ code: 'TOTAL', label: 'Total', unit: 'INR', rollup: 'SUM' });
        expect(res.kpis).toEqual([
          { code: 'TOTAL', label: 'Total', unit: 'INR', rollup: 'SUM' },
          { code: 'LINES', label: 'Lines', unit: 'Lines', rollup: 'SUM' },
          { code: 'FB', label: 'Focus Brand', unit: 'INR', rollup: 'OUTLET_COUNT' },
        ]);
        // so1 = O1 + O5 ; O2 (pending, ₹50,000) + O6 (approved but inactive, ₹8,000) are NOT counted but stated.
        expect(byId(res, 'so1').total).toEqual(pair(65000, 120000, { outletsWithTarget: 2, outletsAtTarget: 1, ...SO1_EX }));
        // so2 = O5 + O3 (met) ; O7's returns (-2,000) kept apart, never dropped.
        expect(byId(res, 'so2').total).toEqual(pair(55000, 50000, { untargeted: -2000, outletsWithTarget: 2, outletsAtTarget: 2 }));
        // The % is outletsAtTarget ÷ outletsWithTarget over the SAME set (O6 met its target but is inactive → out).
        expect(byId(res, 'so1').kpiPercents.TOTAL).toBe(50);
        // Per-member kpiValues are NOT sent (the UI never used them).
        expect(byId(res, 'so1')).not.toHaveProperty('kpiValues');
      });

      it('the % ignores an approved-but-INACTIVE outlet too (same set as the ₹)', async () => {
        primeMoney();
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
          { salesUserId: 'isr1', outlet: { id: 'o6', outletCode: 'O6', programName: 'RLP', outletType: { code: 'SSS', name: 'Retailer' }, ...approved, isActive: false } },
        ]);
        const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
        expect(byId(res, 'so1').kpiPercents.TOTAL).toBeNull();
        expect(byId(res, 'so1').kycDone).toBe(1); // population counts are unchanged (KYC is approved)
        expect(byId(res, 'so1').total).toEqual(pair(null, null, {
          excludedTarget: 8000, excludedOutlets: 1, excludedSales: 9000, excludedSalesOutlets: 1, excludedReasons: { 'outlet inactive': 1 } }));
      });

      it('TEAM total = the root\'s unique eligible outlets (shared O5 once, root-held O9 in) — NOT the sum of rows; per-KPI incl. OUTLET_COUNT as counts', async () => {
        primeMoney();
        const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
        // O1,O5,O3,O9: target 155,000 ; achieved 96,000 ; 2 of 4 at target (O5, O3) ; O7 returns apart.
        expect(res.summary.total).toEqual(pair(96000, 155000, { untargeted: -2000, outletsWithTarget: 4, outletsAtTarget: 2, ...SO1_EX }));
        const memberSum = res.members.reduce((s: number, m: any) => s + m.total.target, 0);
        expect(memberSum).toBe(170000); // O5 in both branches — exactly the double count the team total avoids
        expect(res.summary.kpiValues.LINES).toEqual(pair(4, 10, { untargeted: 7, outletsWithTarget: 1, outletsAtTarget: 0 }));
        // OUTLET_COUNT KPI: never a summed ₹ — target/achieved ARE outlet counts (O1 met, O3 not; O6 inactive → excluded).
        expect(res.summary.kpiValues.FB).toEqual(pair(1, 2, {
          outletsWithTarget: 2, outletsAtTarget: 1, excludedTarget: 1, excludedOutlets: 1, excludedReasons: { 'outlet inactive': 1 } }));
      });

      it('nested downline: a drill-down into so1 totals so1\'s WHOLE subtree (isr1\'s outlets)', async () => {
        primeMoney();
        mockPrisma.salesUser.findFirst.mockResolvedValue({
          id: 'so1', user: { name: 'SO One', phone: '' },
          hierarchyLevel: { code: 'SO', name: 'SO', level: 2 },
          subordinates: [{ ...sub('isr1', 'ISR One', 'I1'), _count: { subordinates: 0 } }],
        });
        const res: any = await service.getTeamView(caller, { memberId: 'so1', kpi: 'OVERVIEW' });
        const so1Pair = pair(65000, 120000, { outletsWithTarget: 2, outletsAtTarget: 1, ...SO1_EX });
        expect(res.summary.total).toEqual(so1Pair);
        expect(byId(res, 'isr1').total).toEqual(so1Pair);
      });

      it('the programme filter narrows both the member pairs and the team total', async () => {
        primeMoney();
        const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW', program: 'BSC' });
        expect(byId(res, 'so1').total).toEqual(pair(null, null)); // nothing BSC
        expect(byId(res, 'so2').total).toEqual(pair(30000, 30000, { outletsWithTarget: 1, outletsAtTarget: 1 }));
        expect(res.summary.total).toEqual(pair(31000, 35000, { outletsWithTarget: 2, outletsAtTarget: 1 })); // O3 + O9
      });

      it('targets but no sales imported → achieved null ("No sales yet"), never ₹0', async () => {
        primeMoney();
        mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
        const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
        expect(byId(res, 'so1').total).toEqual(pair(null, 120000, { outletsWithTarget: 2, outletsAtTarget: null,
          excludedTarget: 58000, excludedOutlets: 2, excludedReasons: { 'KYC not approved': 1, 'outlet inactive': 1 } }));
      });

      it('SINGLE mode: the selected KPI\'s pair per member + team total; moneyKpi = the selected KPI (non-INR unit)', async () => {
        primeMoney();
        const res: any = await service.getTeamView(caller, { kpi: 'LINES' });
        expect(res.mode).toBe('SINGLE');
        expect(res.moneyKpi).toEqual({ code: 'LINES', label: 'Lines', unit: 'Lines', rollup: 'SUM' });
        expect(byId(res, 'so1').total).toEqual(pair(4, 10, { outletsWithTarget: 1, outletsAtTarget: 0 }));
        expect(byId(res, 'so2').total).toEqual(pair(7, null));
        expect(res.summary.total).toEqual(pair(4, 10, { untargeted: 7, outletsWithTarget: 1, outletsAtTarget: 0 }));
      });

      it('SINGLE mode on an OUTLET_COUNT KPI: counts, never a summed amount', async () => {
        primeMoney();
        const res: any = await service.getTeamView(caller, { kpi: 'FB' });
        expect(res.moneyKpi).toMatchObject({ code: 'FB', rollup: 'OUTLET_COUNT' });
        expect(byId(res, 'so1').total).toEqual(pair(1, 1, {
          outletsWithTarget: 1, outletsAtTarget: 1, excludedTarget: 1, excludedOutlets: 1, excludedReasons: { 'outlet inactive': 1 } }));
        expect(byId(res, 'so2').total).toEqual(pair(0, 1, { outletsWithTarget: 1, outletsAtTarget: 0 }));
      });

      it('no enabled KPI → moneyKpi null, member total null', async () => {
        primeMoney([]);
        const res: any = await service.getTeamView(caller, {});
        expect(res.moneyKpi).toBeNull();
        expect(byId(res, 'so1').total).toBeNull();
        expect(res.summary.total).toBeNull();
      });

      // ── ₹-line badge (tenant flag teamBadgeSalesVsTarget, owner 2026-12-22 — Bajaj) ──────────────────────────
      describe('₹-line badge (teamBadgeSalesVsTarget)', () => {
        const flagOn = () => mockTenant.resolveClient.mockResolvedValue({ features: { teamBadgeSalesVsTarget: true } });
        /** isr1 (so1) holds O1, isr2 (so2) holds O3 — no shared outlet. */
        function primeTwo(o1: { t?: number; s?: number }, o3: { t?: number; s?: number }) {
          primeMoney();
          const o = (salesUserId: string, id: string, code: string) =>
            ({ salesUserId, outlet: { id, outletCode: code, programName: 'RLP', outletType: { code: 'SSS', name: 'Retailer' }, ...approved } });
          mockPrisma.salesUserAssignment.findMany.mockResolvedValue([o('isr1', 'o1', 'O1'), o('isr2', 'o3', 'O3')]);
          const tv = (t?: number) => (t === undefined ? {} : { TOTAL: t });
          mockPrisma.outletTarget.findMany.mockResolvedValue([
            { outletCode: 'O1', targetValues: { ...tv(o1.t), LINES: 10 } },
            { outletCode: 'O3', targetValues: { ...tv(o3.t), LINES: 10 } },
          ]);
          const sv = (s?: number) => (s === undefined ? {} : { TOTAL: s });
          mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
            { outletCode: 'O1', kpiValues: { ...sv(o1.s), LINES: 10 } },
            { outletCode: 'O3', kpiValues: { ...sv(o3.s), LINES: 10 } },
          ]);
        }

        it('Manoj example: ₹30,77,012 of ₹65,30,958 → 47% (floored), off the SAME pair as the ₹ line; avgScore unchanged', async () => {
          flagOn();
          primeTwo({ t: 6530958, s: 3077012 }, { t: 100, s: 10 });
          const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
          expect(res.badgeBasis).toBe('SALES_VS_TARGET');
          const so1 = byId(res, 'so1');
          expect(so1.total).toMatchObject({ achieved: 3077012, target: 6530958 });
          expect(so1.salesPct).toBe(47);
          expect(so1.salesPctStatus).toBe('OK');
          // The KPI-average `score` is still sent unchanged (TOTAL 0 of 1 at target, LINES 100 → avg 50) and still
          // drives the Avg Score tile.
          expect(so1.score).toBe(50);
          expect(res.summary.avgScore).toBe(50);
        });

        it('members are ordered by the ₹-line badge ascending (not the KPI average, not the name)', async () => {
          flagOn();
          primeTwo({ t: 6530958, s: 3077012 }, { t: 100, s: 10 }); // so1 47%, so2 10%
          const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
          expect(res.members.map((m: any) => [m.id, m.salesPct])).toEqual([['so2', 10], ['so1', 47]]);
        });

        it('no ₹ target → salesPct null / NO_TARGET ("—") and sorts LAST; target but no sales → NO_DATA before it', async () => {
          flagOn();
          primeTwo({ s: 5000 }, { t: 100, s: 10 }); // so1 has sales but NO ₹ target
          let res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
          expect(res.members.map((m: any) => [m.id, m.salesPct, m.salesPctStatus])).toEqual([['so2', 10, 'OK'], ['so1', null, 'NO_TARGET']]);
          expect(res.members.every((m: any) => m.salesPct === null || Number.isFinite(m.salesPct))).toBe(true);
          primeTwo({ t: 100 }, {}); // so1: target, no sales imported ; so2: no target
          res = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
          expect(res.members.map((m: any) => [m.id, m.salesPctStatus])).toEqual([['so1', 'NO_DATA'], ['so2', 'NO_TARGET']]);
        });

        it('flag OFF (Deoleo): no badgeBasis / salesPct keys and today\'s KPI-average order', async () => {
          primeTwo({ t: 6530958, s: 3077012 }, { t: 100, s: 10 });
          const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
          expect(res).not.toHaveProperty('badgeBasis');
          expect(res).not.toHaveProperty('badgeFallback');
          for (const m of res.members) { expect(m).not.toHaveProperty('salesPct'); expect(m).not.toHaveProperty('salesPctStatus'); }
          // Both average 50 (TOTAL 0 + LINES 100) → name order, exactly as before.
          expect(res.members.map((m: any) => m.id)).toEqual(['so1', 'so2']);
        });

        it('flag ON but no ₹ line (non-₹ primary KPI) or a single-KPI view → unchanged (no keys)', async () => {
          flagOn();
          primeTwo({ t: 6530958, s: 3077012 }, { t: 100, s: 10 });
          mockPrisma.kpiDef.findMany.mockResolvedValue([
            { code: 'LINES', label: 'Lines', unit: 'Lines', isPrimary: true, order: 1 },
            { code: 'TOTAL', label: 'Total', unit: 'INR', isPrimary: false, order: 2 },
          ]);
          const nonRupee: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
          expect(nonRupee).not.toHaveProperty('badgeBasis');
          expect(nonRupee.badgeFallback).toBe('KPI_AVERAGE'); // stated by the FE ("Badge shows KPI average …")
          expect(byId(nonRupee, 'so1')).not.toHaveProperty('salesPct');
          const single: any = await service.getTeamView(caller, { kpi: 'TOTAL' });
          expect(single.mode).toBe('SINGLE');
          expect(single).not.toHaveProperty('badgeBasis');
          expect(byId(single, 'so1')).not.toHaveProperty('salesPct');
          expect(byId(single, 'so1').achievedPct).toBe(0); // the KPI's outlets-at-target % — as before
        });

        it('team tile: summary.salesPct = the TEAM pair (summary.total) ₹ sales ÷ ₹ target — not an average of member badges', async () => {
          flagOn();
          // so1: 30,77,012 / 65,30,958 (47%) ; so2: 29,22,988 / 34,69,042 (84%) → team 60,00,000 / 1,00,00,000 = 60%.
          primeTwo({ t: 6530958, s: 3077012 }, { t: 3469042, s: 2922988 });
          const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
          expect(res.members.map((m: any) => m.salesPct)).toEqual([47, 84]);
          expect(res.summary.total).toMatchObject({ achieved: 6000000, target: 10000000 });
          expect(res.summary.salesPct).toBe(60); // never (47 + 84) / 2 = 65
          expect(res.summary.salesPctStatus).toBe('OK');
          expect(res.summary.avgScore).toBe(50); // still sent, unchanged
          // the programme filter narrows the team pair exactly like the strip (nothing BSC → no ₹ target → "—").
          const bsc: any = await service.getTeamView(caller, { kpi: 'OVERVIEW', program: 'BSC' });
          expect(bsc.summary.salesPct).toBeNull();
          expect(bsc.summary.salesPctStatus).toBe('NO_TARGET');
        });

        it('flag ON + a filter whose primary is a DIFFERENT ₹ KPI → badgeFallback OTHER_RUPEE_KPI; the usual primary → none', async () => {
          flagOn();
          primeTwo({ t: 6530958, s: 3077012 }, { t: 100, s: 10 });
          mockPrisma.kpiDef.findMany.mockResolvedValue([
            { code: 'TOTAL', label: 'Total', unit: 'INR', isPrimary: true, order: 1, outletTypes: ['WHOLESALER'] },
            { code: 'SEC', label: 'Secondary', unit: 'INR', isPrimary: false, order: 2 },
          ]);
          const other: any = await service.getTeamView(caller, { kpi: 'OVERVIEW', outletType: 'SSS' });
          expect(other.moneyKpi).toMatchObject({ code: 'SEC' });
          expect(other.badgeBasis).toBe('SALES_VS_TARGET');
          expect(other.badgeFallback).toBe('OTHER_RUPEE_KPI');
          const usual: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
          expect(usual.moneyKpi).toMatchObject({ code: 'TOTAL' });
          expect(usual).not.toHaveProperty('badgeFallback');
        });

        it('team tile: flag OFF → no summary.salesPct keys (Deoleo unchanged)', async () => {
          primeTwo({ t: 6530958, s: 3077012 }, { t: 3469042, s: 2922988 });
          const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
          expect(res.summary).not.toHaveProperty('salesPct');
          expect(res.summary).not.toHaveProperty('salesPctStatus');
        });

        it('a tenant-config read failure → OFF (today\'s behaviour)', async () => {
          mockTenant.resolveClient.mockRejectedValue(new Error('db blip'));
          primeTwo({ t: 6530958, s: 3077012 }, { t: 100, s: 10 });
          const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
          expect(res).not.toHaveProperty('badgeBasis');
        });
      });

      it('aggregate is one batch: no per-member target/achievement reads (set-based)', async () => {
        primeMoney();
        await service.getTeamView(caller, { kpi: 'OVERVIEW' });
        expect(mockPrisma.outletTarget.findMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.outletSalesRecord.findMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.salesUserAssignment.findMany).toHaveBeenCalledTimes(1);
      });
    });

    // ── VISIBILITY pseudo-KPI (visibility-ENABLED tenants only) ──────────────────────────────
    describe('VISIBILITY pseudo-KPI', () => {
      // Root → so1 (isr1), so2 (isr2). All outlets are SSS (∈ outletScope ['SSS']), APPROVED + active.
      //   so1 subtree {so1,isr1}: O1,O2 in scope → den 2; APPROVED current-window capture on O1 → num 1 → 50%.
      //   so2 subtree {so2,isr2}: O3 in scope → den 1; no approved capture → num 0 → 0%.
      // One real KPI 'K' too, so the OVERVIEW score averages K% with VISIBILITY%.
      function primeVisibility() {
        mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
        mockTenantSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: VIS_CONFIG });
        mockPrisma.salesUser.findFirst.mockResolvedValue({
          id: 'root', user: { name: 'Root', phone: '' },
          hierarchyLevel: { code: 'ASM', name: 'ASM', level: 3 },
          subordinates: [sub('so1', 'SO One', 'SO1'), sub('so2', 'SO Two', 'SO2')],
        });
        mockPrisma.salesUser.findMany.mockResolvedValue(edges);
        mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'K', label: 'KPI K', isPrimary: true, order: 1 }]);
        const sss = (id: string, code: string) => ({
          id, outletCode: code, programName: 'Unnati',
          outletType: { code: 'SSS', name: 'Retailer' }, ...approved,
        });
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
          { salesUserId: 'isr1', outlet: sss('o1', 'O1') },
          { salesUserId: 'isr1', outlet: sss('o2', 'O2') },
          { salesUserId: 'isr2', outlet: sss('o3', 'O3') },
        ]);
        // K: O1 hit, O2 miss (so1 → 50%); O3 hit (so2 → 100%).
        mockPrisma.outletTarget.findMany.mockResolvedValue([
          { outletCode: 'O1', targetValues: { K: 10 } },
          { outletCode: 'O2', targetValues: { K: 10 } },
          { outletCode: 'O3', targetValues: { K: 10 } },
        ]);
        mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
          { outletCode: 'O1', kpiValues: { K: 12 } },
          { outletCode: 'O2', kpiValues: { K: 5 } },
          { outletCode: 'O3', kpiValues: { K: 20 } },
        ]);
        // Current-window APPROVED capture on O1 only.
        mockPrisma.visibilityCapture.findMany.mockResolvedValue([{ outletId: 'o1' }]);
        inScopeDb();
      }

      /**
       * Emulates the DB for THE single in-scope query (`{ AND: [{ id: { in } }, visibilityUniverseWhere] }`): the
       * assigned outlets whose current attributes pass the rule (visibilityOutOfScopeReason as the oracle).
       */
      function inScopeDb() {
        mockPrisma.outlet.findMany.mockImplementation(async ({ where }: any) => {
          const ids: string[] = where.AND[0].id.in;
          expect(where.AND[1].AND?.[0] ?? where.AND[1]).toMatchObject({ isActive: true, deactivatedAt: null, deletedAt: null });
          const cfg = (await mockTenantSettings.getEffectiveSettings()).visibilityConfig;
          const rows = ((await mockPrisma.salesUserAssignment.findMany()) as Array<{ outlet: any }>).map((a) => a.outlet);
          return rows
            .filter((o) => ids.includes(o.id))
            .filter((o) => !visibilityOutOfScopeReason({ deletedAt: null, deactivatedAt: null, kycIntent: null, ...o }, cfg))
            .map((o) => ({ id: o.id }));
        });
      }

      it('OVERVIEW: appends a VISIBILITY column (approved ÷ in-scope-approved-active) that folds into the score', async () => {
        primeVisibility();
        const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
        expect(res.mode).toBe('OVERVIEW');
        // VISIBILITY appended AFTER the real KpiDefs, in both kpis[] and the filter options.
        expect(res.kpis).toEqual([{ code: 'K', label: 'KPI K', unit: '', rollup: 'SUM' }, { code: 'VISIBILITY', label: 'Visibility', unit: '', rollup: 'OUTLET_COUNT' }]);
        expect(res.filterOptions.kpis).toEqual([
          { code: 'K', label: 'KPI K' }, { code: 'VISIBILITY', label: 'Visibility' },
        ]);
        const so1 = res.members.find((m: { id: string }) => m.id === 'so1')!;
        const so2 = res.members.find((m: { id: string }) => m.id === 'so2')!;
        // so1: K 50% + VISIBILITY 50% (O1 of {O1,O2}) → score 50.
        expect(so1.kpiPercents).toEqual({ K: 50, VISIBILITY: 50 });
        expect(so1.score).toBe(50);
        // so2: K 100% + VISIBILITY 0% (none of {O3}) → score 50.
        expect(so2.kpiPercents).toEqual({ K: 100, VISIBILITY: 0 });
        expect(so2.score).toBe(50);

        // Single efficient capture query: current window + APPROVED + scoped to the subtree outlets.
        const capWhere = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].where;
        expect(capWhere.clientId).toBe('deoleo');
        expect(capWhere.status).toBe('APPROVED');
        expect(capWhere.windowKey).toBe(currentWindowKey(new Date(), 1));
        expect([...capWhere.outletId.in].sort()).toEqual(['o1', 'o2', 'o3']);
        expect(mockPrisma.visibilityCapture.findMany).toHaveBeenCalledTimes(1);
      });

      it('SINGLE kpi=VISIBILITY returns the single shape scored by visibility %', async () => {
        primeVisibility();
        const res: any = await service.getTeamView(caller, { kpi: 'VISIBILITY' });
        expect(res.mode).toBe('SINGLE');
        expect(res.kpiCode).toBe('VISIBILITY');
        expect(res.member).toMatchObject({ id: 'root', roleLabel: 'ASM', role: 'ASM', level: 3 });
        // Ascending by vis% (worst first): so2 (0%) before so1 (50%).
        expect(res.members.map((m: { id: string }) => m.id)).toEqual(['so2', 'so1']);
        expect(res.members[0]).toMatchObject({ id: 'so2', outletsWithTarget: 1, outletsAchieved: 0, achievedPct: 0 });
        expect(res.members[1]).toMatchObject({ id: 'so1', outletsWithTarget: 2, outletsAchieved: 1, achievedPct: 50 });
        // Counts are KPI-independent; summary carries the root-level vis % as avgTargetPct.
        // Root den = {O1,O2,O3} = 3, num = {O1} = 1 → round(100/3) = 33.
        expect(res.summary).toMatchObject({ outlets: 3, kycDone: 3, avgTargetPct: 33 });
        // The single-KPI target/achievement maps are NOT loaded for the visibility pseudo-KPI.
        expect(mockPrisma.outletTarget.findMany).not.toHaveBeenCalled();
        expect(mockPrisma.outletSalesRecord.findMany).not.toHaveBeenCalled();
      });

      it('den = 0 (no in-scope approved+active outlets in the subtree) → pct null', async () => {
        primeVisibility();
        // Flip every outlet out of scope (WHOLESALER ∉ ['SSS']) → den 0 everywhere → null.
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
          { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'Unnati', outletType: { code: 'WHOLESALER', name: 'Wholesaler' }, ...approved } },
          { salesUserId: 'isr2', outlet: { id: 'o3', outletCode: 'O3', programName: 'BSC', outletType: { code: 'WHOLESALER', name: 'Wholesaler' }, ...approved } },
        ]);
        const res: any = await service.getTeamView(caller, { kpi: 'OVERVIEW' });
        const so1 = res.members.find((m: { id: string }) => m.id === 'so1')!;
        const so2 = res.members.find((m: { id: string }) => m.id === 'so2')!;
        expect(so1.kpiPercents.VISIBILITY).toBeNull();
        expect(so2.kpiPercents.VISIBILITY).toBeNull();
        // SINGLE visibility mode: null den → achievedPct null.
        primeVisibility();
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
          { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'Unnati', outletType: { code: 'WHOLESALER', name: 'Wholesaler' }, ...approved } },
        ]);
        const single: any = await service.getTeamView(caller, { kpi: 'VISIBILITY' });
        expect(single.members[0]).toMatchObject({ id: 'so1', outletsWithTarget: 0, achievedPct: null });
      });

      it('the denominator is THE single in-scope rule: not-KYC-approved (inactive), deactivated or Parked outlets are excluded', async () => {
        primeVisibility();
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
          // in-scope + APPROVED + active → counts (den), with an approved capture → num.
          { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'Unnati', outletType: { code: 'SSS', name: 'Retailer' }, ...approved } },
          // in-scope type but INACTIVE (KYC not approved yet) → excluded.
          { salesUserId: 'isr1', outlet: { id: 'o2', outletCode: 'O2', programName: 'Unnati', outletType: { code: 'SSS', name: 'Retailer' }, ...approved, isActive: false } },
          // in-scope type, active, but PARKED → excluded (the old in-memory check missed this).
          { salesUserId: 'isr1', outlet: { id: 'o4', outletCode: 'O4', kycIntent: 'PARKED', programName: 'Unnati', outletType: { code: 'SSS', name: 'Retailer' }, ...approved } },
          // in-scope type, active, but DEACTIVATED → excluded (the old in-memory check missed this too).
          { salesUserId: 'isr1', outlet: { id: 'o5', outletCode: 'O5', deactivatedAt: new Date('2026-01-02T00:00:00Z'), programName: 'Unnati', outletType: { code: 'SSS', name: 'Retailer' }, ...approved } },
        ]);
        const res: any = await service.getTeamView(caller, { kpi: 'VISIBILITY' });
        const so1 = res.members.find((m: { id: string }) => m.id === 'so1')!;
        // Only O1 qualifies → den 1, num 1 → 100%.
        expect(so1).toMatchObject({ outletsWithTarget: 1, outletsAchieved: 1, achievedPct: 100 });
      });

      // Two capture STREAMS (owner 2027-01-01): a campaign-scope tenant. o1 = standing AND in K1, o2 = standing only,
      // o3 = campaign-only (K1). Approved this window: o1's STANDING capture and o3's K1 capture (o1's K1 visit open).
      it('campaign-scope tenant: an outlet is achieved only when EVERY stream due has its own approved capture', async () => {
        primeVisibility();
        mockTenantSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...VIS_CONFIG, campaigns: true } });
        mockPrisma.outlet.findMany.mockImplementation(async () => [{ id: 'o1' }, { id: 'o2' }]); // the STANDING universe
        mockPrisma.visibilityCampaignOutlet.findMany.mockResolvedValue([
          { outletId: 'o1', campaignId: 'K1' },
          { outletId: 'o3', campaignId: 'K1' },
        ]);
        mockPrisma.visibilityCapture.findMany.mockResolvedValue([
          { outletId: 'o1', campaignId: null },
          { outletId: 'o3', campaignId: 'K1' },
        ]);
        const res: any = await service.getTeamView(caller, { kpi: 'VISIBILITY' });
        const so1 = res.members.find((m: { id: string }) => m.id === 'so1')!;
        const so2 = res.members.find((m: { id: string }) => m.id === 'so2')!;
        // so1: o1 (standing approved, K1 NOT) + o2 (standing not captured) → 0 of 2 outlets.
        expect(so1).toMatchObject({ outletsWithTarget: 2, outletsAchieved: 0, achievedPct: 0 });
        // so2: o3 campaign-only, its K1 visit approved → 1 of 1.
        expect(so2).toMatchObject({ outletsWithTarget: 1, outletsAchieved: 1, achievedPct: 100 });
        // Standing universe = the campaign clause dropped; memberships for the window's month; captures carry the stream.
        const outWhere = mockPrisma.outlet.findMany.mock.calls[0][0].where;
        expect(JSON.stringify(outWhere)).not.toContain('visibilityCampaignOutlets');
        const mWhere = mockPrisma.visibilityCampaignOutlet.findMany.mock.calls[0][0].where;
        const month = currentWindowKey(new Date(), 1).slice(0, 7);
        expect(mWhere).toMatchObject({ clientId: 'deoleo', removedAt: null, fromMonth: { lte: month }, toMonth: { gte: month } });
        expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select).toEqual({ outletId: true, campaignId: true });
      });

      it('Bajaj-shaped (no switch, no periods): no membership read and the capture select is unchanged', async () => {
        primeVisibility();
        await service.getTeamView(caller, { kpi: 'VISIBILITY' });
        expect(mockPrisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
        expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select).toEqual({ outletId: true });
      });

      it('visibility DISABLED tenant: NO VISIBILITY anywhere and kpi=VISIBILITY falls through to OVERVIEW (byte-identical)', async () => {
        // Default mock = resolveVisibilityEnabled false.
        primeOverview();
        const res: any = await service.getTeamView(caller, { kpi: 'VISIBILITY' });
        // kpi=VISIBILITY on a disabled tenant → OVERVIEW (safe default), no VISIBILITY column.
        expect(res.mode).toBe('OVERVIEW');
        expect(res.kpis).toEqual([{ code: 'A', label: 'KPI A', unit: '', rollup: 'SUM' }, { code: 'B', label: 'KPI B', unit: '', rollup: 'SUM' }]);
        expect(res.filterOptions.kpis).toEqual([{ code: 'A', label: 'KPI A' }, { code: 'B', label: 'KPI B' }]);
        for (const m of res.members) expect(m.kpiPercents).not.toHaveProperty('VISIBILITY');
        // No visibility reads happen at all when the tenant is OFF.
        expect(mockPrisma.visibilityCapture.findMany).not.toHaveBeenCalled();
        expect(mockTenantSettings.getEffectiveSettings).not.toHaveBeenCalled();
      });
    });
  });

  describe('getOutletTargets', () => {
    it('returns empty when not a sales user', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      const res = await service.getOutletTargets(caller);
      expect(res).toEqual({ period: null, kpiColumns: [], rows: [] });
    });

    it('returns per-outlet KPI columns (primary first) + per-outlet target/achieved/pace', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'O1' } }, { outlet: { outletCode: 'O2' } },
      ]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', targetValues: { CONSISTENCY: 500, FOCUS: 100 } },
        { outletCode: 'O2', targetValues: { CONSISTENCY: 400 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', kpiValues: { CONSISTENCY: 250, FOCUS: 0 } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'FOCUS', label: 'Focus Pack', unit: 'units', isPrimary: false },
        { code: 'CONSISTENCY', label: 'Consistency', unit: 'Litre', isPrimary: true },
      ]);

      const res = await service.getOutletTargets(caller, '2026-05');
      expect(res.period).toBe('2026-05');
      // primary KPI column first
      expect(res.kpiColumns.map((c: { code: string }) => c.code)).toEqual(['CONSISTENCY', 'FOCUS']);

      const o1 = res.rows.find((r: { outletCode: string }) => r.outletCode === 'O1')!;
      expect(o1.kpis.CONSISTENCY).toEqual({ target: 500, achieved: 250, pace: 0.5 });
      expect(o1.kpis.FOCUS).toEqual({ target: 100, achieved: 0, pace: 0 });

      const o2 = res.rows.find((r: { outletCode: string }) => r.outletCode === 'O2')!;
      // O2 has a target but NO achievement row → achieved null, pace null
      expect(o2.kpis.CONSISTENCY).toEqual({ target: 400, achieved: null, pace: null });
    });

    it('tenant- + caller-scopes the target/achievement reads to the rep clientId + outlet codes', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outlet: { outletCode: 'O1' } }]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);

      await service.getOutletTargets(caller, '2026-05');
      expect(mockPrisma.outletTarget.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { clientId: 'deoleo', outletCode: { in: ['O1'] }, month: '2026-05' } }),
      );
    });

    it('a MANAGER sees the DOWNLINE\'s outlet targets (Q4) — not just their own assignments', async () => {
      // caller su1 manages su2; su2 is assigned outlet OX. The manager must see OX's targets.
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su1', reportingToId: null },
        { id: 'su2', reportingToId: 'su1' },
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outlet: { outletCode: 'OX' } }]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'OX', targetValues: { CONSISTENCY: 300 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'OX', kpiValues: { CONSISTENCY: 120 } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'CONSISTENCY', label: 'Consistency', unit: 'Litre', isPrimary: true },
      ]);

      const res = await service.getOutletTargets(caller, '2026-05');
      // The assignment query must span the whole subtree [su1, su2].
      expect(mockPrisma.salesUserAssignment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ salesUserId: { in: ['su1', 'su2'] } }) }),
      );
      const ox = res.rows.find((r: { outletCode: string }) => r.outletCode === 'OX')!;
      expect(ox.kpis.CONSISTENCY).toEqual({ target: 300, achieved: 120, pace: 0.4 });
    });
  });

  // ─── WS3: KPI surfaces count APPROVED+ACTIVE outlets only; DETAIL views keep all ──
  // The sibling upload-relaxation now creates OutletTarget/OutletSalesRecord rows for
  // NON-approved outlets (isActive:false). The primary-performance KPI of a sales member
  // must exclude those; the per-outlet detail list must still show them.
  describe('WS3 approved+active KPI vs all-assigned detail', () => {
    // One APPROVED (isActive:true) outlet OA and one PENDING (isActive:false) outlet OP,
    // each with a target + achievement row for the current month.
    const APPROVED_AND_PENDING_ASSIGNMENTS = [
      { outlet: { outletCode: 'OA', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },  // approved + active
      { outlet: { outletCode: 'OP', isActive: false } }, // pending → excluded from KPI
    ];
    const KPIS = [{ code: 'SALES', label: 'Sales', unit: 'Litre', isPrimary: true }];
    const PRIMARY = [{ code: 'SALES', isPrimary: true }];
    const TARGETS = [
      { outletCode: 'OA', targetValues: { SALES: 100 } },
      { outletCode: 'OP', targetValues: { SALES: 100 } },
    ];
    const ACH = [
      { outletCode: 'OA', kpiValues: { SALES: 70 } },
      { outletCode: 'OP', kpiValues: { SALES: 10 } },
    ];

    it('owner 2026-12-15: getTargets counts ONLY canonical-payable + ACTIVE + listed outlets (re-KYC pending / parked / deleted / inactive out); excluded targets returned apart', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }]);
      const appr = { partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } };
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'OK', isActive: true, ...appr } },                                              // counted
        { outlet: { outletCode: 'RK', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'PENDING' }] } } }, // active, latest re-KYC pending
        { outlet: { outletCode: 'IN', isActive: false, ...appr } },                                             // approved but inactive
        { outlet: { outletCode: 'PK', isActive: true, kycIntent: 'PARKED', ...appr } },                         // admin-parked
        { outlet: { outletCode: 'DL', isActive: true, deletedAt: new Date('2026-12-01'), ...appr } },           // soft-deleted
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue(KPIS);
      // Faithful mock: return the target rows for whichever codes are asked for.
      const allTargets = ['OK', 'RK', 'IN', 'PK', 'DL'].map((c) => ({ outletCode: c, targetValues: { SALES: 100 } }));
      mockPrisma.outletTarget.findMany.mockImplementation(({ where }: any) =>
        Promise.resolve(allTargets.filter((r) => (where.outletCode?.in ?? []).includes(r.outletCode))));
      const allSales = [{ outletCode: 'OK', kpiValues: { SALES: 60 } }, { outletCode: 'RK', kpiValues: { SALES: 30 } }, { outletCode: 'DL', kpiValues: { SALES: 99 } }];
      mockPrisma.outletSalesRecord.findMany.mockImplementation(({ where }: any) =>
        Promise.resolve(allSales.filter((r) => (where.outletCode?.in ?? []).includes(r.outletCode))));
      const res: any = await service.getTargets(caller, '2026-05');
      expect(mockPrisma.outletTarget.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ outletCode: { in: ['OK'] } }) }),
      );
      expect(res.outletCount).toBe(1);
      expect(res.kpis[0]).toMatchObject({ code: 'SALES', target: 100, achieved: 60 });
      // The other 4 outlets' targets are NOT counted but stated (never a silent drop).
      // LISTED excluded outlets only: RK (re-KYC pending) + IN (inactive). PK (parked) + DL (deleted) are HIDDEN —
      // never revealed on the card.
      expect(res.excluded).toEqual([
        { code: 'SALES', name: 'Sales', unit: 'Litre', isPrimary: true, order: 0, rollup: 'SUM', target: 200, outlets: 2,
          sales: 30, salesOutlets: 1, reasons: { 'KYC not approved': 1, 'outlet inactive': 1 } },
      ]);
    });

    it('owner 2026-12-15: ALL targets on excluded outlets → empty kpis + `excluded` (never a silent empty card)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'RK', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'PENDING' }] } } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue(KPIS);
      mockPrisma.outletTarget.findMany.mockResolvedValue([{ outletCode: 'RK', targetValues: { SALES: 50 } }]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
      const res: any = await service.getTargets(caller, '2026-05');
      expect(res).toMatchObject({ outletCount: 0, kpis: [], trend: [] });
      expect(res.excluded).toEqual([expect.objectContaining({ code: 'SALES', target: 50, outlets: 1, reasons: { 'KYC not approved': 1 } })]);
    });

    it('owner 2026-12-15: getTargetTrend (aggregate view) uses the SAME population as the card', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'OK', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { outlet: { outletCode: 'RK', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'PENDING' }] } } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue(KPIS);
      mockPrisma.outletTarget.findMany.mockResolvedValue([]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
      mockPrisma.outletTarget.findMany.mockImplementation(({ where }: any) =>
        Promise.resolve((where.outletCode?.in ?? []).includes('RK') ? [{ outletCode: 'RK', targetValues: { SALES: 70 } }] : []));
      const res: any = await service.getTargetTrend(caller);
      // The chart's series reads ONLY the counted outlet; the excluded one is a separate, stated read.
      const seriesCalls = mockPrisma.outletTarget.findMany.mock.calls.filter((c: any) => !(c[0].where.outletCode?.in ?? []).includes('RK'));
      expect(seriesCalls.length).toBeGreaterThan(0);
      for (const call of seriesCalls) expect(call[0].where.outletCode).toEqual({ in: ['OK'] });
      expect(res.outletCount).toBe(1);
      expect(res.excluded).toMatchObject({ target: 70, outlets: 1, reasons: { 'KYC not approved': 1 } });
    });

    it('owner 2026-12-15: getTargetTrend with NOTHING counted still returns the excluded summary (the card explains)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'RK', isActive: false, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'PENDING' }] } } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue(KPIS);
      mockPrisma.outletTarget.findMany.mockResolvedValue([{ outletCode: 'RK', targetValues: { SALES: 70 } }]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
      const res: any = await service.getTargetTrend(caller);
      expect(res.outletCount).toBe(0);
      expect(res.excluded).toMatchObject({ target: 70, outlets: 1, sales: 0, reasons: { 'KYC not approved': 1 } });
    });

    it('(a) getTargets hero card counts ONLY the approved+active outlet', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue(APPROVED_AND_PENDING_ASSIGNMENTS);
      mockPrisma.kpiDef.findMany.mockResolvedValue(KPIS);
      // getTargets sums whatever findMany returns; the DB honours the `outletCode in
      // [active]` scope, so a faithful mock returns ONLY the active outlet's row (OA).
      // (The scoping itself is asserted below via toHaveBeenCalledWith.)
      mockPrisma.outletTarget.findMany
        .mockResolvedValueOnce([{ outletCode: 'OA', targetValues: { SALES: 100 } }]) // hero-card aggregation (active-scoped)
        .mockResolvedValueOnce([]);     // trend
      mockPrisma.outletSalesRecord.findMany
        .mockResolvedValueOnce([{ outletCode: 'OA', kpiValues: { SALES: 70 } }])
        .mockResolvedValueOnce([]);

      const res = await service.getTargets(caller, '2026-05');

      // outletCount + the SALES target/achieved must reflect OA ALONE (OP excluded).
      expect(res.outletCount).toBe(1);
      expect(res.kpis[0]).toMatchObject({ code: 'SALES', target: 100, achieved: 70 });
      // The aggregation query is scoped to the ACTIVE code set only (OA, not OP).
      expect(mockPrisma.outletTarget.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ outletCode: { in: ['OA'] } }) }),
      );
    });

    it('(a) getLeaderboard achievementPct/activeOutlets count ONLY the approved+active outlet', async () => {
      // Inline wiring (the getLeaderboard describe's `wire` helper is out of scope here):
      // caller lookup → population/edges → ZNM level → levels → assignments → kpiDef → curr/prev reads.
      // The caller's immediate manager rm1 (a higher level) must be present so the ancestor
      // walk resolves a tab; scope = that manager's id selects it.
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North', zone: null, isActive: true, user: { name: 'Me' } },
        { id: 'rm1', userId: 'user-rm1', reportingToId: null, hierarchyLevelId: 'L2', region: 'North', zone: null, isActive: true, user: { name: 'RM One' } },
      ]);
      mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(null);
      mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'su-me', outlet: { outletCode: 'OA', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { salesUserId: 'su-me', outlet: { outletCode: 'OP', isActive: false } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue(PRIMARY);
      mockPrisma.outletTarget.findMany
        .mockResolvedValueOnce(TARGETS) // current month
        .mockResolvedValueOnce([]);     // previous month
      mockPrisma.outletSalesRecord.findMany
        .mockResolvedValueOnce(ACH)
        .mockResolvedValueOnce([]);
      const res = await service.getLeaderboard(caller, 'rm1', '2026-06');
      expect(res.entries).toHaveLength(1);
      // pct = 70/100 (OA only); OP's 100 target + 10 ach are excluded.
      expect(res.entries[0].achievementPct).toBe(70);
      // activeOutlets counts distinct APPROVED+ACTIVE codes only → 1.
      expect(res.entries[0].activeOutlets).toBe(1);
    });

    it('owner 2026-12-15: getLeaderboard drops an ACTIVE outlet whose owner KYC is a pending re-KYC (same rule as My Team)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North', zone: null, isActive: true, user: { name: 'Me' } },
        { id: 'rm1', userId: 'user-rm1', reportingToId: null, hierarchyLevelId: 'L2', region: 'North', zone: null, isActive: true, user: { name: 'RM One' } },
      ]);
      mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(null);
      mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'su-me', outlet: { outletCode: 'OA', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        // isActive stays true through a re-KYC — the old isActive-only rule counted it.
        { salesUserId: 'su-me', outlet: { outletCode: 'OP', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'RE_KYC_REQUIRED' }] } } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue(PRIMARY);
      mockPrisma.outletTarget.findMany.mockResolvedValueOnce(TARGETS).mockResolvedValueOnce([]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValueOnce(ACH).mockResolvedValueOnce([]);
      const res = await service.getLeaderboard(caller, 'rm1', '2026-06');
      expect(res.entries[0].achievementPct).toBe(70);
      expect(res.entries[0].activeOutlets).toBe(1);
    });

    it('getLeaderboard achievementPct is FLOORED — 99.6 of 100 reads 99, never 100 (owner 2026-11-27)', async () => {
      // Inline wiring (the getLeaderboard describe's `wire` helper is out of scope here):
      // caller lookup → population/edges → ZNM level → levels → assignments → kpiDef → curr/prev reads.
      // The caller's immediate manager rm1 (a higher level) must be present so the ancestor
      // walk resolves a tab; scope = that manager's id selects it.
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North', zone: null, isActive: true, user: { name: 'Me' } },
        { id: 'rm1', userId: 'user-rm1', reportingToId: null, hierarchyLevelId: 'L2', region: 'North', zone: null, isActive: true, user: { name: 'RM One' } },
      ]);
      mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(null);
      mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'su-me', outlet: { outletCode: 'OA', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { salesUserId: 'su-me', outlet: { outletCode: 'OP', isActive: false } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue(PRIMARY);
      mockPrisma.outletTarget.findMany
        .mockResolvedValueOnce(TARGETS) // current month
        .mockResolvedValueOnce([]);     // previous month
      mockPrisma.outletSalesRecord.findMany
        .mockResolvedValueOnce([{ outletCode: 'OA', kpiValues: { SALES: 99.6 } }])
        .mockResolvedValueOnce([]);
      const res = await service.getLeaderboard(caller, 'rm1', '2026-06');
      expect(res.entries[0].achievementPct).toBe(99);
    });

    it('(a) getTeam per-member target % counts ONLY the approved+active outlet (counts stay all)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'mgr1', employeeCode: 'E1', region: 'North', zone: null,
        hierarchyLevel: { code: 'ASM', name: 'Area Sales Manager', level: 2 },
        subordinates: [
          {
            id: 'sub1', employeeCode: 'E2', region: 'NCR', zone: null,
            joinedAt: new Date('2024-01-01T00:00:00.000Z'),
            user: { name: 'Sub One', phone: '9900000041' },
            hierarchyLevel: { code: 'SO', name: 'Sales Officer', level: 1 },
            _count: { subordinates: 0 },
          },
        ],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'mgr1', reportingToId: null },
        { id: 'sub1', reportingToId: 'mgr1' },
      ]);
      // sub1 assigned OA (APPROVED/active) + OP (PENDING/inactive), both with rows.
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'sub1', outlet: { id: 'oa', outletCode: 'OA', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { salesUserId: 'sub1', outlet: { id: 'op', outletCode: 'OP', isActive: false, partner: null } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'SALES', isPrimary: true }]);
      mockPrisma.outletTarget.findMany.mockResolvedValue(TARGETS);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue(ACH);

      const res = await service.getTeam(caller);
      const sub1 = res.members.find((m: { id: string }) => m.id === 'sub1')!;
      // COUNTS include BOTH outlets (all-assigned); the target % is OA only.
      expect(sub1.outlets).toBe(2);       // OA + OP
      expect(sub1.kycDone).toBe(1);       // OA APPROVED
      expect(sub1.kycPending).toBe(1);    // OP NOT_STARTED (partner-less)
      expect(sub1.targetValue).toBe(100); // OA only (OP inactive → excluded)
      expect(sub1.targetPct).toBe(70);    // round(100 * 70 / 100)
    });

    it('re-audit sweep: getTeam % counts TARGETED outlets only + is FLOORED (99.6 → 99; untargeted sales ignored)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'mgr1', employeeCode: 'E1', region: 'North', zone: null,
        hierarchyLevel: { code: 'ASM', name: 'Area Sales Manager', level: 2 },
        subordinates: [
          {
            id: 'sub1', employeeCode: 'E2', region: 'NCR', zone: null,
            joinedAt: new Date('2024-01-01T00:00:00.000Z'),
            user: { name: 'Sub One', phone: '9900000041' },
            hierarchyLevel: { code: 'SO', name: 'Sales Officer', level: 1 },
            _count: { subordinates: 0 },
          },
        ],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'mgr1', reportingToId: null },
        { id: 'sub1', reportingToId: 'mgr1' },
      ]);
      // sub1 assigned OA (APPROVED/active) + OP (PENDING/inactive), both with rows.
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'sub1', outlet: { id: 'oa', outletCode: 'OA', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { salesUserId: 'sub1', outlet: { id: 'ox', outletCode: 'OX', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'SALES', isPrimary: true }]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([{ outletCode: 'OA', targetValues: { SALES: 100 } }]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'OA', kpiValues: { SALES: 99.6 } },
        { outletCode: 'OX', kpiValues: { SALES: 5000 } }, // NO target at OX → must not count
      ]);

      const res = await service.getTeam(caller);
      const sub1 = res.members.find((m: { id: string }) => m.id === 'sub1')!;
      expect(sub1.targetValue).toBe(100);
      expect(sub1.targetPct).toBe(99);
    });

    it('round-3 #3: getTeam % snaps — a float-summed exactly-met 5.19 reads 100, not 99', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'mgr1', employeeCode: 'E1', region: 'North', zone: null,
        hierarchyLevel: { code: 'ASM', name: 'Area Sales Manager', level: 2 },
        subordinates: [
          {
            id: 'sub1', employeeCode: 'E2', region: 'NCR', zone: null,
            joinedAt: new Date('2024-01-01T00:00:00.000Z'),
            user: { name: 'Sub One', phone: '9900000041' },
            hierarchyLevel: { code: 'SO', name: 'Sales Officer', level: 1 },
            _count: { subordinates: 0 },
          },
        ],
      });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'mgr1', reportingToId: null },
        { id: 'sub1', reportingToId: 'mgr1' },
      ]);
      // sub1 assigned OA (APPROVED/active) + OP (PENDING/inactive), both with rows.
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'sub1', outlet: { id: 'oa', outletCode: 'OA', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        { salesUserId: 'sub1', outlet: { id: 'ox', outletCode: 'OX', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'SALES', isPrimary: true }]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'OA', targetValues: { SALES: 0.7 } },  // targets sum to 5.19 exactly
        { outletCode: 'OX', targetValues: { SALES: 4.49 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'OA', kpiValues: { SALES: 2.07 } },  // achievements float-sum to 5.1899999…
        { outletCode: 'OX', kpiValues: { SALES: 3.12 } },
      ]);

      const res = await service.getTeam(caller);
      const sub1 = res.members.find((m: { id: string }) => m.id === 'sub1')!;
      expect(sub1.targetPct).toBe(100);
    });

    it('(b) getOutletTargets DETAIL list returns BOTH the approved AND the pending outlet', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue(APPROVED_AND_PENDING_ASSIGNMENTS);
      mockPrisma.outletTarget.findMany.mockResolvedValue(TARGETS);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue(ACH);
      mockPrisma.kpiDef.findMany.mockResolvedValue(KPIS);

      const res = await service.getOutletTargets(caller, '2026-05');
      // BOTH outlets appear (detail view is all-assigned, incl. the pending one).
      expect(res.rows.map((r: { outletCode: string }) => r.outletCode).sort()).toEqual(['OA', 'OP']);
      // The per-outlet read is scoped to the ALL code set (both OA and OP).
      const call = mockPrisma.outletTarget.findMany.mock.calls[0][0];
      expect(call.where.outletCode.in.sort()).toEqual(['OA', 'OP']);
      const op = res.rows.find((r: { outletCode: string }) => r.outletCode === 'OP')!;
      expect(op.kpis.SALES).toEqual({ target: 100, achieved: 10, pace: 0.1 });
    });
  });

  // ─── getMemberOutletTargets (team-member drill-down: real per-outlet targets) ──
  describe('getMemberOutletTargets', () => {
    it('returns the MEMBER\'s outlet targets for a viewable descendant', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' }); // assertCanViewMember caller
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'caller-su', reportingToId: null },
        { id: 'member-su', reportingToId: 'caller-su' }, // member reports to caller → viewable
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outlet: { outletCode: 'OM' } }]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'OM', targetValues: { CONSISTENCY: 200 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'OM', kpiValues: { CONSISTENCY: 50 } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'CONSISTENCY', label: 'Consistency', unit: 'Litre', isPrimary: true },
      ]);

      const res = await service.getMemberOutletTargets(caller, 'member-su', '2026-05');
      // The read targets exactly the member's outlets.
      expect(mockPrisma.salesUserAssignment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ salesUserId: 'member-su' }) }),
      );
      const om = res.rows.find((r: { outletCode: string }) => r.outletCode === 'OM')!;
      expect(om.kpis.CONSISTENCY).toEqual({ target: 200, achieved: 50, pace: 0.25 });
    });

    it('forbids viewing an out-of-subtree member (IDOR guard)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'caller-su', reportingToId: null },
        { id: 'stranger-su', reportingToId: null }, // NOT under the caller
      ]);
      await expect(
        service.getMemberOutletTargets(caller, 'stranger-su', '2026-05'),
      ).rejects.toThrow();
      // The guard must fire BEFORE any target/assignment read.
      expect(mockPrisma.salesUserAssignment.findMany).not.toHaveBeenCalled();
    });
  });

  // ─── getLeaderboard (same-level peer ranking by subtree primary-KPI %) ─────────
  describe('getLeaderboard', () => {
    // Helper: wire the standard call sequence the method makes, in order:
    //   1. salesUser.findFirst  → the caller
    //   2. salesUser.findMany   → the tenant's sales users (population + edges)
    //   3. salesUserAssignment.findMany → active assignments
    //   4. kpiDef.findMany      → KPI defs
    //   5. outletTarget.findMany / outletSalesRecord.findMany → curr then prev month
    const wire = (opts: {
      caller: unknown;
      users?: unknown[];
      assignments?: unknown[];
      kpis?: unknown[];
      currTargets?: unknown[];
      currAch?: unknown[];
      prevTargets?: unknown[];
      prevAch?: unknown[];
      znmLevel?: unknown;
      levels?: unknown[];
    }) => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(opts.caller);
      mockPrisma.salesUser.findMany.mockResolvedValue(opts.users ?? []);
      // ZNM hierarchy level (territory proxy); default null = no ZNM level → region/zone fallback.
      mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(opts.znmLevel ?? null);
      // Hierarchy levels (id→name) for the tab-label fallback + the national-head tab name.
      mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue(opts.levels ?? []);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue(opts.assignments ?? []);
      mockPrisma.kpiDef.findMany.mockResolvedValue(opts.kpis ?? []);
      // curr month read first, then prev month read.
      mockPrisma.outletTarget.findMany
        .mockResolvedValueOnce(opts.currTargets ?? [])
        .mockResolvedValueOnce(opts.prevTargets ?? []);
      mockPrisma.outletSalesRecord.findMany
        .mockResolvedValueOnce(opts.currAch ?? [])
        .mockResolvedValueOnce(opts.prevAch ?? []);
    };

    const PRIMARY = [{ code: 'SALES', isPrimary: true }];

    // Shared row builder for a sales user in the population/edge set.
    const su = (
      id: string,
      userId: string,
      reportingToId: string | null,
      name: string,
      level = 'L1',
      extra: Record<string, unknown> = {},
    ) => ({
      id, userId, reportingToId, hierarchyLevelId: level,
      region: 'North', zone: null, isActive: true, user: { name }, ...extra,
    });

    // ── TABS = the caller's reporting chain, up to MAX_LEADERBOARD_LEVELS (3). ──────────────────
    it('tabs = the caller\'s ancestor chain (names), capped at 3, selectedTabId defaults to the immediate manager', async () => {
      // caller L1 → sm1 L2 → zh1 L3 → nsm1 L4 → ceo L5. The walk collects 3 ancestors (sm1,zh1,nsm1);
      // ceo is beyond the cap and must NOT appear. All managers present so the chain resolves.
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'sm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me', 'user-mgr', 'sm1',  'Me',      'L1'),
          su('sm1',   'user-sm1', 'zh1',  'SM One',  'L2'),
          su('zh1',   'user-zh1', 'nsm1', 'ZH One',  'L3'),
          su('nsm1',  'user-nsm', 'ceo',  'NSM One', 'L4'),
          su('ceo',   'user-ceo', null,   'CEO',     'L5'),
        ],
        kpis: PRIMARY,
      });
      // No scope passed → selectedTabId defaults to the immediate manager (tabs[0]).
      const res = await service.getLeaderboard(caller, undefined, '2026-06');
      expect(res.tabs).toEqual([
        { id: 'sm1',  name: 'SM One' },
        { id: 'zh1',  name: 'ZH One' },
        { id: 'nsm1', name: 'NSM One' },
      ]);
      expect(res.selectedTabId).toBe('sm1');
    });

    it('tab label falls back to the hierarchy-level name when the ancestor\'s name is blank', async () => {
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'sm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me', 'user-mgr', 'sm1', 'Me', 'L1'),
          // blank name → label resolves from the level-name map.
          su('sm1',   'user-sm1', null, '   ', 'L2'),
        ],
        levels: [{ id: 'L2', name: 'Sales Manager' }],
        kpis: PRIMARY,
      });
      const res = await service.getLeaderboard(caller, 'sm1', '2026-06');
      expect(res.tabs).toEqual([{ id: 'sm1', name: 'Sales Manager' }]);
    });

    // ── COHORT = the selected ancestor's sub-tree at the caller's level, widening up the chain. ──
    it('cohort = the selected ancestor\'s sub-tree at the caller\'s level, and widens up the chain', async () => {
      // caller L1 → sm1 L2 → zh1 L3. A peer under sm1, and a cousin under sm2 (also under zh1).
      const users = [
        su('su-me',     'user-mgr', 'sm1', 'Me',     'L1'),
        su('su-peer',   'user-p',   'sm1', 'Peer',   'L1'),
        su('su-cousin', 'user-cz',  'sm2', 'Cousin', 'L1'),
        su('sm1',       'user-sm1', 'zh1', 'SM One', 'L2'),
        su('sm2',       'user-sm2', 'zh1', 'SM Two', 'L2'),
        su('zh1',       'user-zh1', null,  'ZH One', 'L3'),
      ];
      const callerSu = { id: 'su-me', userId: 'user-mgr', reportingToId: 'sm1', hierarchyLevelId: 'L1', region: 'North' };

      // Immediate-manager tab (sm1) → only sm1's L1 downline: Me + Peer.
      wire({ caller: callerSu, users, kpis: PRIMARY });
      const atSm1 = await service.getLeaderboard(caller, 'sm1', '2026-06');
      expect(atSm1.selectedTabId).toBe('sm1');
      expect(atSm1.entries.map((e) => e.name).sort()).toEqual(['Me', 'Peer']);

      // Grand-manager tab (zh1) → the whole zh1 L1 downline: Me + Peer + Cousin.
      wire({ caller: callerSu, users, kpis: PRIMARY });
      const atZh1 = await service.getLeaderboard(caller, 'zh1', '2026-06');
      expect(atZh1.selectedTabId).toBe('zh1');
      expect(atZh1.entries.map((e) => e.name).sort()).toEqual(['Cousin', 'Me', 'Peer']);
    });

    // ── NATIONAL HEAD: no manager → a single 'national' tab, cohort = all same-level peers. ──────
    it('a national head (no manager) gets a single \'national\' tab named after their level', async () => {
      wire({
        caller: { id: 'su-head', userId: 'user-mgr', reportingToId: null, hierarchyLevelId: 'L4', region: 'North' },
        users: [
          su('su-head', 'user-mgr',  null,        'Me',       'L4'),
          // another L4 head under a DIFFERENT (absent) parent → still in the national cohort (level-wide).
          su('su-peer', 'user-p',    'other-ceo', 'PeerHead', 'L4'),
          // a lower-level user → excluded (not the caller's level).
          su('su-low',  'user-l',    'su-head',   'Low',      'L1'),
        ],
        levels: [{ id: 'L4', name: 'National Sales Manager' }],
        kpis: PRIMARY,
      });
      const res = await service.getLeaderboard(caller, undefined, '2026-06');
      expect(res.tabs).toEqual([{ id: 'national', name: 'National Sales Manager' }]);
      expect(res.selectedTabId).toBe('national');
      expect(res.entries.map((e) => e.name).sort()).toEqual(['Me', 'PeerHead']);
    });

    // ── SECURITY: a forged/foreign scope id can never rank the caller outside their own chain. ───
    it('a forged/foreign scope id falls back to the immediate-manager tab (security boundary)', async () => {
      const users = [
        su('su-me',     'user-mgr', 'sm1', 'Me',     'L1'),
        su('su-peer',   'user-p',   'sm1', 'Peer',   'L1'),
        su('su-cousin', 'user-cz',  'sm2', 'Cousin', 'L1'),
        su('sm1',       'user-sm1', 'zh1', 'SM One', 'L2'),
        su('sm2',       'user-sm2', 'zh1', 'SM Two', 'L2'),
        su('zh1',       'user-zh1', null,  'ZH One', 'L3'),
      ];
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'sm1', hierarchyLevelId: 'L1', region: 'North' },
        users,
        kpis: PRIMARY,
      });
      // sm2 is a REAL ancestor id in the tenant but NOT one of the caller's tabs → must not be honoured.
      const res = await service.getLeaderboard(caller, 'sm2', '2026-06');
      expect(res.selectedTabId).toBe('sm1'); // tabs[0] = immediate manager
      // Cohort = sm1's downline only (Me + Peer) — Cousin (under sm2) must NOT leak in.
      expect(res.entries.map((e) => e.name).sort()).toEqual(['Me', 'Peer']);
    });

    it('no caller → { tabs: [], selectedTabId: \'\', entries: [] }', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      const res = await service.getLeaderboard(caller, 'sm1');
      expect(res).toEqual({ tabs: [], selectedTabId: '', entries: [] });
      // Never loads the population.
      expect(mockPrisma.salesUser.findMany).not.toHaveBeenCalled();
    });

    it('reportsTo = the rep\'s DIRECT manager (owner 2026-12-16); vacant / inactive / none → \'\'; a deleted manager is walked past', async () => {
      // ZNM → SO-A (live), SO-V (vacant placeholder), SO-I (inactive), SO-D (deleted → walks up to the ZNM).
      const users = [
        su('znm', 'user-znm', null, 'Sukanta Das', 'LZ'),
        su('so-a', 'user-soa', 'znm', 'Ravi Kumar', 'L2'),
        su('so-v', 'user-sov', 'znm', '(vacant) SO002', 'L2', { user: { name: '(vacant) SO002', phone: '__vacant__:SO002', status: 'INACTIVE' } }),
        su('so-i', 'user-soi', 'znm', 'Gone Person', 'L2', { isActive: false }),
        su('so-d', 'user-sod', 'znm', 'Deleted SO', 'L2', { deletedAt: new Date('2026-01-01') }),
        su('su-me', 'user-mgr', 'so-a', 'Me', 'L1'),
        su('isr-v', 'user-v', 'so-v', 'UnderVacant', 'L1'),
        su('isr-i', 'user-i', 'so-i', 'UnderInactive', 'L1'),
        su('isr-d', 'user-d', 'so-d', 'UnderDeleted', 'L1'),
      ];
      const callerSu = { id: 'su-me', userId: 'user-mgr', reportingToId: 'so-a', hierarchyLevelId: 'L1', region: 'North' };
      wire({ caller: callerSu, users, kpis: PRIMARY });
      const res = await service.getLeaderboard(caller, 'znm', '2026-06');
      const r = (n: string) => res.entries.find((e) => e.name === n)!.reportsTo;
      expect(r('Me')).toBe('Ravi Kumar');            // the SO, not the ZNM
      expect(r('UnderVacant')).toBe('');             // never "(vacant) SO002"
      expect(r('UnderInactive')).toBe('');
      expect(r('UnderDeleted')).toBe('Sukanta Das'); // G3: next live manager up
      expect(res.entries.some((e) => /\(vacant\)/i.test(e.reportsTo))).toBe(false);
      expect(res.entries.every((e) => !('territory' in e))).toBe(true);
    });

    it('N5 (2026-12-22): reportsTo uses the approver walks\' vacant-login rule — an ACTIVE "Vacant (X)" login or a no-phone login → \'\'', async () => {
      const users = [
        su('znm', 'user-znm', null, 'Sukanta Das', 'LZ'),
        su('so-n', 'user-son', 'znm', 'Vacant (Paramesha)', 'L2', { user: { name: 'Vacant (Paramesha)', phone: '9811111111', status: 'ACTIVE' } }),
        su('so-p', 'user-sop', 'znm', 'Ramesh', 'L2', { user: { name: 'Ramesh', phone: '__vacant__:SO9', status: 'ACTIVE' } }),
        su('so-a', 'user-soa', 'znm', 'Ravi Kumar', 'L2', { user: { name: 'Ravi Kumar', phone: '9822222222', status: 'ACTIVE' } }),
        su('su-me', 'user-mgr', 'so-a', 'Me', 'L1'),
        su('isr-n', 'user-n', 'so-n', 'UnderNamedVacant', 'L1'),
        su('isr-p', 'user-p', 'so-p', 'UnderNoPhone', 'L1'),
      ];
      wire({ caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'so-a', hierarchyLevelId: 'L1', region: 'North' }, users, kpis: PRIMARY });
      const res = await service.getLeaderboard(caller, 'znm', '2026-06');
      const r = (n: string) => res.entries.find((e) => e.name === n)!.reportsTo;
      expect(r('Me')).toBe('Ravi Kumar');
      expect(r('UnderNamedVacant')).toBe('');
      expect(r('UnderNoPhone')).toBe('');
    });

    it('a manager literally NAMED "Vacant" (Deoleo hierarchy rows) → reportsTo \'\' and the tab reads the level name (2026-12-21)', async () => {
      const users = [
        su('znm', 'user-znm', null, 'VACANT', 'LZ'),
        su('so-a', 'user-soa', 'znm', '  Vacant  ', 'L2'),
        su('so-b', 'user-sob', 'znm', 'Vacant - North', 'L2'),
        su('so-c', 'user-soc', 'znm', 'Vacanti Rao', 'L2'), // a real name that merely starts with "Vacant"
        su('su-me', 'user-mgr', 'so-a', 'Me', 'L1'),
        su('isr-b', 'user-b', 'so-b', 'UnderNorth', 'L1'),
        su('isr-c', 'user-c', 'so-c', 'UnderVacanti', 'L1'),
      ];
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'so-a', hierarchyLevelId: 'L1', region: 'North' },
        users,
        levels: [{ id: 'L2', name: 'SO' }, { id: 'LZ', name: 'ZNM' }],
        kpis: PRIMARY,
      });
      const res = await service.getLeaderboard(caller, 'znm', '2026-06');
      const r = (n: string) => res.entries.find((e) => e.name === n)!.reportsTo;
      expect(r('Me')).toBe('');
      expect(r('UnderNorth')).toBe('');
      expect(r('UnderVacanti')).toBe('Vacanti Rao');
      expect(res.tabs).toEqual([{ id: 'so-a', name: 'SO' }, { id: 'znm', name: 'ZNM' }]);
    });

    it('reportsTo is \'\' for a national head (no manager)', async () => {
      wire({
        caller: { id: 'su-head', userId: 'user-mgr', reportingToId: null, hierarchyLevelId: 'L4', region: 'North' },
        users: [su('su-head', 'user-mgr', null, 'Me', 'L4')],
        kpis: PRIMARY,
      });
      const res = await service.getLeaderboard(caller, undefined, '2026-06');
      expect(res.entries[0].reportsTo).toBe('');
    });

    it('(a) ranks by achievementPct desc; (e) isMe set on the caller', async () => {
      // Three same-level peers under the same manager rm1. su-me 50%, su-b 90%, su-c 0%.
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me', 'user-mgr', 'rm1', 'Me',      'L1'),
          su('su-b',  'user-b',   'rm1', 'Bravo',   'L1'),
          su('su-c',  'user-c',   'rm1', 'Charlie', 'L1'),
          su('rm1',   'user-rm1', null,  'RM One',  'L2'),
        ],
        assignments: [
          { salesUserId: 'su-me', outlet: { outletCode: 'OM', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
          { salesUserId: 'su-b',  outlet: { outletCode: 'OB', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
          { salesUserId: 'su-c',  outlet: { outletCode: 'OC', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        ],
        kpis: PRIMARY,
        currTargets: [
          { outletCode: 'OM', targetValues: { SALES: 100 } },
          { outletCode: 'OB', targetValues: { SALES: 100 } },
          { outletCode: 'OC', targetValues: { SALES: 100 } },
        ],
        currAch: [
          { outletCode: 'OM', kpiValues: { SALES: 50 } },
          { outletCode: 'OB', kpiValues: { SALES: 90 } },
          { outletCode: 'OC', kpiValues: { SALES: 0 } },
        ],
      });

      const res = await service.getLeaderboard(caller, 'rm1', '2026-06');
      expect(res.entries.map((e) => [e.name, e.achievementPct])).toEqual([
        ['Bravo', 90],
        ['Me', 50],
        ['Charlie', 0],
      ]);
      expect(res.entries.find((e) => e.name === 'Me')!.isMe).toBe(true);
      expect(res.entries.find((e) => e.name === 'Bravo')!.isMe).toBe(false);
    });

    it('re-audit #9/#3: ranks on the EXACT ratio (99.9% beats 99.0% though both display 99); untargeted sales never count', async () => {
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me', 'user-mgr', 'rm1', 'Abe',     'L1'),
          su('su-z',  'user-z',   'rm1', 'Zed',     'L1'),
          su('su-c',  'user-c',   'rm1', 'Charlie', 'L1'),
          su('rm1',   'user-rm1', null,  'RM One',  'L2'),
        ],
        assignments: [
          { salesUserId: 'su-me', outlet: { outletCode: 'OM', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
          { salesUserId: 'su-z',  outlet: { outletCode: 'OZ', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
          { salesUserId: 'su-c',  outlet: { outletCode: 'OC', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
          { salesUserId: 'su-c',  outlet: { outletCode: 'OX', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } }, // NO target
        ],
        kpis: PRIMARY,
        currTargets: [
          { outletCode: 'OM', targetValues: { SALES: 100 } },
          { outletCode: 'OZ', targetValues: { SALES: 100 } },
          { outletCode: 'OC', targetValues: { SALES: 100 } },
        ],
        currAch: [
          { outletCode: 'OM', kpiValues: { SALES: 99.0 } },
          { outletCode: 'OZ', kpiValues: { SALES: 99.9 } },
          { outletCode: 'OC', kpiValues: { SALES: 10 } },
          { outletCode: 'OX', kpiValues: { SALES: 5000 } }, // untargeted → must not inflate Charlie
        ],
      });
      const res = await service.getLeaderboard(caller, 'rm1', '2026-06');
      expect(res.entries.map((e) => [e.name, e.achievementPct])).toEqual([
        ['Zed', 99],
        ['Abe', 99],
        ['Charlie', 10],
      ]);
      // round-4 #7: the caller (Abe) gets the EXACT gap to Zed — 0.9 points, though both display 99%.
      expect(res.entries.find((e) => e.name === 'Abe')!.gapToNextPct).toBe(0.9);
      expect(res.entries.find((e) => e.name === 'Zed')).not.toHaveProperty('gapToNextPct');
    });

    it('(d) round-7 #3: subtree target sum 0 → achievementPct null + status NO_TARGET (no div-by-zero, never 0%)', async () => {
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me', 'user-mgr', 'rm1', 'Me',     'L1'),
          su('rm1',   'user-rm1', null,  'RM One', 'L2'),
        ],
        assignments: [{ salesUserId: 'su-me', outlet: { outletCode: 'OM', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } }],
        kpis: PRIMARY,
        currTargets: [], // no target rows → target sum 0
        currAch: [{ outletCode: 'OM', kpiValues: { SALES: 500 } }],
      });
      const res = await service.getLeaderboard(caller, 'rm1', '2026-06');
      expect(res.entries).toHaveLength(1);
      expect(res.entries[0]).toMatchObject({ achievementPct: null, status: 'NO_TARGET' });
    });

    it('round-7 #3: targets but NO data → pct null + NO_DATA, ranked LAST (after a 0% scored rep)', async () => {
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me', 'user-mgr', 'rm1', 'Abe', 'L1'),
          su('su-z',  'user-z',   'rm1', 'Zed', 'L1'),
          su('rm1',   'user-rm1', null,  'RM One', 'L2'),
        ],
        assignments: [
          { salesUserId: 'su-me', outlet: { outletCode: 'OM', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
          { salesUserId: 'su-z',  outlet: { outletCode: 'OZ', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        ],
        kpis: PRIMARY,
        currTargets: [
          { outletCode: 'OM', targetValues: { SALES: 100 } },
          { outletCode: 'OZ', targetValues: { SALES: 100 } },
        ],
        currAch: [{ outletCode: 'OZ', kpiValues: { SALES: 0 } }], // Zed: real 0; Abe: nothing imported
      });
      const res = await service.getLeaderboard(caller, 'rm1', '2026-06');
      expect(res.entries.map((e) => [e.name, e.achievementPct, e.status])).toEqual([
        ['Zed', 0, 'OK'],
        ['Abe', null, 'NO_DATA'],
      ]);
      expect(res.entries.find((e) => e.name === 'Abe')!.gapToNextPct).toBeNull();
    });

    it('round-8 #7: no rank change when the previous month had NO data (change = 0)', async () => {
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me', 'user-mgr', 'rm1', 'Abe', 'L1'),
          su('su-z',  'user-z',   'rm1', 'Zed', 'L1'),
          su('rm1',   'user-rm1', null,  'RM One', 'L2'),
        ],
        assignments: [
          { salesUserId: 'su-me', outlet: { outletCode: 'OM', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
          { salesUserId: 'su-z',  outlet: { outletCode: 'OZ', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        ],
        kpis: PRIMARY,
        currTargets: [{ outletCode: 'OM', targetValues: { SALES: 100 } }, { outletCode: 'OZ', targetValues: { SALES: 100 } }],
        currAch: [{ outletCode: 'OM', kpiValues: { SALES: 90 } }, { outletCode: 'OZ', kpiValues: { SALES: 50 } }],
        prevTargets: [{ outletCode: 'OM', targetValues: { SALES: 100 } }, { outletCode: 'OZ', targetValues: { SALES: 100 } }],
        prevAch: [{ outletCode: 'OZ', kpiValues: { SALES: 80 } }], // Abe had NO data last month
      });
      const res = await service.getLeaderboard(caller, 'rm1', '2026-06');
      expect(res.entries.find((e) => e.name === 'Abe')!.change).toBe(0);
    });

    it('(f) change = prevRank − currRank; change = 0 when no prior-month target', async () => {
      // Two peers. Current month: Me 90% (#1), Peer 50% (#2).
      // Previous month: Me 10%, Peer 80% → prev ranks Peer #1, Me #2.
      // So Me change = prevRank(2) − currRank(1) = +1 (moved up);
      //    Peer change = prevRank(1) − currRank(2) = −1 (moved down).
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me',   'user-mgr', 'rm1', 'Me',     'L1'),
          su('su-peer', 'user-p',   'rm1', 'Peer',   'L1'),
          su('rm1',     'user-rm1', null,  'RM One', 'L2'),
        ],
        assignments: [
          { salesUserId: 'su-me',   outlet: { outletCode: 'OM', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
          { salesUserId: 'su-peer', outlet: { outletCode: 'OP', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        ],
        kpis: PRIMARY,
        currTargets: [
          { outletCode: 'OM', targetValues: { SALES: 100 } },
          { outletCode: 'OP', targetValues: { SALES: 100 } },
        ],
        currAch: [
          { outletCode: 'OM', kpiValues: { SALES: 90 } },
          { outletCode: 'OP', kpiValues: { SALES: 50 } },
        ],
        prevTargets: [
          { outletCode: 'OM', targetValues: { SALES: 100 } },
          { outletCode: 'OP', targetValues: { SALES: 100 } },
        ],
        prevAch: [
          { outletCode: 'OM', kpiValues: { SALES: 10 } },
          { outletCode: 'OP', kpiValues: { SALES: 80 } },
        ],
      });
      const res = await service.getLeaderboard(caller, 'rm1', '2026-06');
      const me = res.entries.find((e) => e.name === 'Me')!;
      const peer = res.entries.find((e) => e.name === 'Peer')!;
      expect(me.change).toBe(1);
      expect(peer.change).toBe(-1);

      // Now no prior-month target at all → change = 0 for everyone.
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me', 'user-mgr', 'rm1', 'Me',     'L1'),
          su('rm1',   'user-rm1', null,  'RM One', 'L2'),
        ],
        assignments: [{ salesUserId: 'su-me', outlet: { outletCode: 'OM', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } }],
        kpis: PRIMARY,
        currTargets: [{ outletCode: 'OM', targetValues: { SALES: 100 } }],
        currAch: [{ outletCode: 'OM', kpiValues: { SALES: 50 } }],
        prevTargets: [], // no prior-month target data
        prevAch: [],
      });
      const res2 = await service.getLeaderboard(caller, 'rm1', '2026-06');
      expect(res2.entries[0].change).toBe(0);
    });

    it('aggregates a candidate\'s SUBTREE and counts distinct subtree outlets', async () => {
      // Manager su-me has a subordinate su-sub; the manager's number rolls up both.
      // su-me assigned OM, su-sub assigned OS → activeOutlets = 2 for su-me.
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me',  'user-mgr', 'rm1',   'Me',     'L1'),
          // subordinate is a DIFFERENT level — not in the population, but rolls into su-me's subtree
          su('su-sub', 'user-s',   'su-me', 'Sub',    'L2'),
          su('rm1',    'user-rm1', null,    'RM One', 'L2'),
        ],
        assignments: [
          { salesUserId: 'su-me',  outlet: { outletCode: 'OM', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
          { salesUserId: 'su-sub', outlet: { outletCode: 'OS', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } } },
        ],
        kpis: PRIMARY,
        currTargets: [
          { outletCode: 'OM', targetValues: { SALES: 100 } },
          { outletCode: 'OS', targetValues: { SALES: 100 } },
        ],
        currAch: [
          { outletCode: 'OM', kpiValues: { SALES: 80 } },
          { outletCode: 'OS', kpiValues: { SALES: 120 } },
        ],
      });
      const res = await service.getLeaderboard(caller, 'rm1', '2026-06');
      // only su-me is at L1 → single entry, subtree-aggregated
      expect(res.entries).toHaveLength(1);
      expect(res.entries[0].achievementPct).toBe(100); // (80+120)/(100+100)
      expect(res.entries[0].activeOutlets).toBe(2);
    });

    it('(h) cross-tenant: candidates from another clientId never appear (tenant-scoped queries)', async () => {
      // The population/target reads are tenant-scoped via the clientId filters;
      // assert every query carried the caller's clientId.
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me', 'user-mgr', 'rm1', 'Me',     'L1'),
          su('rm1',   'user-rm1', null,  'RM One', 'L2'),
        ],
        kpis: PRIMARY,
      });
      await service.getLeaderboard(caller, 'rm1', '2026-06');

      // caller lookup tenant-scoped
      expect(mockPrisma.salesUser.findFirst.mock.calls[0][0].where).toMatchObject({
        user: { clientId: 'deoleo' },
      });
      // population/edges tenant-scoped — G3: deleted-aware read; deleted users dropped from the population in memory
      expect(mockPrisma.salesUser.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo' });
      // the level-name lookup is tenant-scoped
      expect(mockPrisma.salesHierarchyLevel.findMany.mock.calls[0][0].where).toMatchObject({
        clientId: 'deoleo',
      });
      // both month target reads tenant-scoped
      for (const call of mockPrisma.outletTarget.findMany.mock.calls) {
        expect(call[0].where).toMatchObject({ clientId: 'deoleo' });
      }
      for (const call of mockPrisma.outletSalesRecord.findMany.mock.calls) {
        expect(call[0].where).toMatchObject({ clientId: 'deoleo' });
      }
    });

    it('excludes inactive sales users from the population', async () => {
      wire({
        caller: { id: 'su-me', userId: 'user-mgr', reportingToId: 'rm1', hierarchyLevelId: 'L1', region: 'North' },
        users: [
          su('su-me',   'user-mgr', 'rm1', 'Me',       'L1'),
          su('su-dead', 'user-d',   'rm1', 'Inactive', 'L1', { isActive: false }),
          su('rm1',     'user-rm1', null,  'RM One',   'L2'),
        ],
        kpis: PRIMARY,
      });
      const res = await service.getLeaderboard(caller, 'rm1', '2026-06');
      expect(res.entries.map((e) => e.name)).toEqual(['Me']);
    });
  });

  // ─── outletType threading into getTargets (RLP/BSC toggle; omitted → byte-identical) ──────────
  describe('getTargets — outletType scoping', () => {
    it('OMITTED outletType → no type filter applied (Deoleo byte-identical)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] }, outletType: { code: 'SSS' } } },
        { outlet: { outletCode: 'O2', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] }, outletType: { code: 'WHOLESALER' } } },
      ]);
      mockPrisma.outletTarget.findMany
        .mockResolvedValueOnce([
          { outletCode: 'O1', targetValues: { K: 100 } },
          { outletCode: 'O2', targetValues: { K: 100 } },
        ])
        .mockResolvedValueOnce([]); // trend
      mockPrisma.outletSalesRecord.findMany
        .mockResolvedValueOnce([
          { outletCode: 'O1', kpiValues: { K: 40 } },
          { outletCode: 'O2', kpiValues: { K: 60 } },
        ])
        .mockResolvedValueOnce([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'K', label: 'K', unit: '', isPrimary: true }]);

      const res = await service.getTargets(caller, '2026-05'); // no outletType
      // BOTH outlets counted; the assignment query carries NO outletType where-filter.
      expect(res.outletCount).toBe(2);
      expect(res.kpis[0]).toMatchObject({ code: 'K', target: 200, achieved: 100 });
      const where = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      expect(where).not.toHaveProperty('outlet.outletType');
    });

    it('PRESENT outletType → filters the subtree outlets to that type (scoped query + count)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] }, outletType: { code: 'SSS' } } },
        { outlet: { outletCode: 'O2', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] }, outletType: { code: 'WHOLESALER' } } },
      ]);
      // The real DB filters by outletCode IN (scoped) — mirror that: only O1 (SSS) comes back.
      mockPrisma.outletTarget.findMany
        .mockResolvedValueOnce([{ outletCode: 'O1', targetValues: { K: 100 } }])
        .mockResolvedValueOnce([]);
      mockPrisma.outletSalesRecord.findMany
        .mockResolvedValueOnce([{ outletCode: 'O1', kpiValues: { K: 40 } }])
        .mockResolvedValueOnce([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'K', label: 'K', unit: '', isPrimary: true }]);

      const res = await service.getTargets(caller, '2026-05', 'SSS');
      // Only the SSS outlet (O1) is in scope → outletCount 1.
      expect(res.outletCount).toBe(1);
      // The target/achievement queries are scoped to the SSS code set {O1}.
      expect(mockPrisma.outletTarget.findMany.mock.calls[0][0].where).toMatchObject({
        clientId: 'deoleo',
        outletCode: { in: ['O1'] },
        month: '2026-05',
      });
      expect(res.kpis[0]).toMatchObject({ code: 'K', target: 100, achieved: 40 });
    });

    // The owner chose DIFFERENT KPI SETS per outlet type — not just a different outlet population.
    const typeSetKpiDefs = [
      { code: 'SHARED', label: 'Shared', unit: '', isPrimary: true, order: 1, rollup: 'SUM', outletType: null },
      { code: 'RLP', label: 'RLP', unit: '', isPrimary: false, order: 2, rollup: 'SUM', outletType: 'SSS' },
      { code: 'BSC', label: 'BSC', unit: '', isPrimary: false, order: 3, rollup: 'SUM', outletType: 'WHOLESALER' },
    ];
    function primeTypeSet() {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] }, outletType: { code: 'SSS' } } },
      ]);
      // O1 carries data for ALL THREE KPI codes — proving the column is filtered by KPI SET, not by
      // which codes happen to appear in the data.
      mockPrisma.outletTarget.findMany
        .mockResolvedValueOnce([{ outletCode: 'O1', targetValues: { SHARED: 100, RLP: 100, BSC: 100 } }])
        .mockResolvedValueOnce([]); // trend
      mockPrisma.outletSalesRecord.findMany
        .mockResolvedValueOnce([{ outletCode: 'O1', kpiValues: { SHARED: 40, RLP: 50, BSC: 60 } }])
        .mockResolvedValueOnce([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue(typeSetKpiDefs);
    }

    it('PER-TYPE KPI SET: a type-tagged KpiDef shows only for its type; shared (null) shows always', async () => {
      primeTypeSet();
      const res = await service.getTargets(caller, '2026-05', 'SSS');
      // SSS set = shared SHARED + type-specific RLP; the WHOLESALER-tagged BSC is excluded.
      expect(res.kpis.map((k: { code: string }) => k.code).sort()).toEqual(['RLP', 'SHARED']);
      expect(res.kpis.find((k: { code: string }) => k.code === 'BSC')).toBeUndefined();
      // Primary resolves WITHIN the filtered set (SHARED is primary and in-set).
      expect(res.kpis.find((k: { isPrimary: boolean; code: string }) => k.isPrimary)?.code).toBe('SHARED');
    });

    it('omitted outletType → a legacy type-tagged KPI\'s stored value on an OUT-of-scope outlet is excluded (owner 2026-11-12)', async () => {
      primeTypeSet();
      const res = await service.getTargets(caller, '2026-05'); // no type
      // O1 is SSS: the WHOLESALER-only BSC value stored on it is out of scope → not summed / surfaced.
      expect(res.kpis.map((k: { code: string }) => k.code).sort()).toEqual(['RLP', 'SHARED']);
    });

    it('omitted outletType + ALL-unscoped KpiDefs → every code in the data shown (Deoleo byte-identical)', async () => {
      primeTypeSet();
      mockPrisma.kpiDef.findMany.mockResolvedValue(typeSetKpiDefs.map((k) => ({ ...k, outletType: null })));
      const res = await service.getTargets(caller, '2026-05'); // no type
      expect(res.kpis.map((k: { code: string }) => k.code).sort()).toEqual(['BSC', 'RLP', 'SHARED']);
      expect(res.kpis.find((k: { code: string }) => k.code === 'BSC')).toMatchObject({ target: 100, achieved: 60 });
    });
  });

  // ─── outletType threading into getTargetTrend (dashboard view only) ───────────────────────────
  describe('getTargetTrend — outletType scoping', () => {
    beforeEach(() => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outlet: { outletCode: 'O1', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] }, outletType: { code: 'SSS' } } },
        { outlet: { outletCode: 'O2', isActive: true, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] }, outletType: { code: 'WHOLESALER' } } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'MONTH_TGT', label: 'Month Target', unit: 'cases', isPrimary: true, order: 1, rollup: 'SUM' },
      ]);
    });

    it('PRESENT outletType → aggregate trend only sums the matching-type outlets', async () => {
      const cur = currentMonthKey();
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, targetValues: { MONTH_TGT: 100 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, kpiValues: { MONTH_TGT: 40 } },
      ]);
      const res = await service.getTargetTrend(caller, 'MONTH_TGT', undefined, undefined, 'SSS');
      // buildKpiTrend was called with ONLY the SSS outlet code (O1) → O2 (WHOLESALER) excluded.
      expect(res.trend[5]).toMatchObject({ month: cur, target: 100, achieved: 40 });
    });

    it('single-outlet view IGNORES outletType (authorizes against the full subtree)', async () => {
      const cur = currentMonthKey();
      // O2 is WHOLESALER; requesting outletType=SSS must NOT filter it out of the single-outlet auth.
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O2', month: cur, targetValues: { MONTH_TGT: 70 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O2', month: cur, kpiValues: { MONTH_TGT: 55 } },
      ]);
      const res = await service.getTargetTrend(caller, 'MONTH_TGT', undefined, 'O2', 'SSS');
      expect(res.trend[5]).toMatchObject({ month: cur, target: 70, achieved: 55 });
    });

    it('PER-TYPE KPI SET: a WHOLESALER-tagged KPI is excluded for an SSS trend (falls back to SSS primary)', async () => {
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'SHARED', label: 'Shared', unit: '', isPrimary: true, order: 1, rollup: 'SUM', outletType: null },
        { code: 'BSC', label: 'BSC', unit: '', isPrimary: false, order: 2, rollup: 'SUM', outletType: 'WHOLESALER' },
      ]);
      const cur = currentMonthKey();
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, targetValues: { SHARED: 100 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', month: cur, kpiValues: { SHARED: 40 } },
      ]);
      // Ask for the WHOLESALER KPI while scoped to SSS → not in the SSS set → default to SHARED.
      const res = await service.getTargetTrend(caller, 'BSC', undefined, undefined, 'SSS');
      expect(res.kpiCode).toBe('SHARED');
      expect(res.trend[5]).toMatchObject({ month: cur, target: 100, achieved: 40 });
    });
  });

  // ─── getTradeComparison (3-bucket monthly-sale + target-met; per-type; averaging) ─────────────
  describe('getTradeComparison', () => {
    const edges = [
      { id: 'root', reportingToId: null },
      { id: 'so1', reportingToId: 'root' },
      { id: 'isr1', reportingToId: 'so1' },
    ];
    const approved = { partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'APPROVED' }] } };

    function primeScope(assignments: unknown[]) {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'root',
        user: { name: 'Root' },
        hierarchyLevel: { code: 'ASM', name: 'ASM', level: 3 },
      });
      mockPrisma.salesUser.findMany.mockResolvedValue(edges);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue(assignments);
    }

    it('returns all-zero buckets when no KPI applies to the requested type', async () => {
      primeScope([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'BSC', label: 'BSC', isPrimary: true, order: 1, outletType: 'WHOLESALER' },
      ]);
      // Requesting SSS: the only KPI is WHOLESALER-specific → no primary → zero buckets.
      const res: any = await service.getTradeComparison(caller, { outletType: 'SSS' });
      expect(res.kpiCode).toBeNull();
      expect(res.buckets.current).toEqual({
        monthlySale: 0,
        monthlySaleUntargeted: 0,
        monthlyTarget: 0,
        targetMet: { achieved: 0, withTarget: 0, pct: null },
      });
      expect(res.buckets.last3Months.targetMet.pct).toBeNull();
    });

    it('resolves the PRIMARY per outlet type and scopes outlets to that type', async () => {
      primeScope([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'RLP', outletType: { code: 'SSS', name: 'Retailer' }, isActive: true, ...approved } },
        { salesUserId: 'isr1', outlet: { id: 'o2', outletCode: 'O2', programName: 'BSC', outletType: { code: 'WHOLESALER', name: 'Wholesaler' }, isActive: true, ...approved } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'SHARED', label: 'Shared', isPrimary: false, order: 1, outletType: null },
        { code: 'RLP', label: 'RLP KPI', isPrimary: true, order: 2, outletType: 'SSS' },
      ]);
      // Same data returned for all 3 months (persistent mock) → averages equal the single value.
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', targetValues: { RLP: 100 } },
        { outletCode: 'O2', targetValues: { RLP: 100 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', kpiValues: { RLP: 120 } }, // hit
        { outletCode: 'O2', kpiValues: { RLP: 999 } }, // WHOLESALER → filtered out of SSS scope
      ]);
      const res: any = await service.getTradeComparison(caller, { outletType: 'SSS' });
      expect(res.kpiCode).toBe('RLP'); // the SSS primary
      // Only O1 (SSS) is in scope → monthlySale = 120, targetMet 1/1 = 100%.
      expect(res.buckets.current).toEqual({
        month: currentMonthKey(),
        monthlySale: 120,
        monthlySaleUntargeted: 0,
        monthlyTarget: 100, // O1's RLP target (O2 is WHOLESALER → out of SSS scope)
        targetMet: { achieved: 1, withTarget: 1, pct: 100 },
        excludedTarget: 0, excludedOutlets: 0, excludedSales: 0, excludedSalesOutlets: 0, excludedReasons: {},
      });
      // All 3 months identical → sale average matches; last3 exposes ONLY the averaged pct
      // (achieved/withTarget are null — a mean of counts would not reconcile with the averaged ratio).
      expect(res.buckets.last3Months).toEqual({
        months: expect.arrayContaining([currentMonthKey()]),
        averagedMonths: expect.any(Array),
        targetedMonths: expect.any(Array),
        monthlySale: 120,
        monthlySaleUntargeted: 0,
        monthlyTarget: 100, // mean of 3 identical months
        targetMet: { achieved: null, withTarget: null, pct: 100, noData: false },
      });
    });

    it('AVERAGES the 3 months for the last3Months bucket (distinct per-month data)', async () => {
      primeScope([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'RLP', outletType: { code: 'SSS', name: 'Retailer' }, isActive: true, ...approved } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'K', label: 'K', isPrimary: true, order: 1, outletType: null },
      ]);
      const cur = currentMonthKey();
      const [cy, cm] = cur.split('-').map(Number);
      const prev1 = `${cm === 1 ? cy - 1 : cy}-${String(cm === 1 ? 12 : cm - 1).padStart(2, '0')}`;
      const pm = cm <= 2 ? cm + 10 : cm - 2;
      const py = cm <= 2 ? cy - 1 : cy;
      const prev2 = `${py}-${String(pm).padStart(2, '0')}`;
      // Target = 100 every month (so withTarget=1 each). Achievement differs: hit, hit, miss.
      const tByMonth: Record<string, unknown[]> = {
        [cur]: [{ outletCode: 'O1', targetValues: { K: 100 } }],
        [prev1]: [{ outletCode: 'O1', targetValues: { K: 100 } }],
        [prev2]: [{ outletCode: 'O1', targetValues: { K: 100 } }],
      };
      const aByMonth: Record<string, unknown[]> = {
        [cur]: [{ outletCode: 'O1', kpiValues: { K: 120 } }], // hit → pct 100, sale 120
        [prev1]: [{ outletCode: 'O1', kpiValues: { K: 90 } }], // miss → pct 0, sale 90
        [prev2]: [{ outletCode: 'O1', kpiValues: { K: 60 } }], // miss → pct 0, sale 60
      };
      mockPrisma.outletTarget.findMany.mockImplementation(({ where }: any) => Promise.resolve(tByMonth[where.month] ?? []));
      mockPrisma.outletSalesRecord.findMany.mockImplementation(({ where }: any) => Promise.resolve(aByMonth[where.month] ?? []));

      const res: any = await service.getTradeComparison(caller, {});
      expect(res.buckets.current.monthlySale).toBe(120);
      expect(res.buckets.current.targetMet.pct).toBe(100);
      expect(res.buckets.lastMonth.monthlySale).toBe(90);
      expect(res.buckets.lastMonth.targetMet.pct).toBe(0);
      // last3Months sale = mean(120,90,60) = 90; pct = mean(100,0,0) = 33 (rounded);
      // achieved/withTarget are null (only the averaged ratio is exposed for the window).
      expect(res.buckets.last3Months.monthlySale).toBe(90);
      expect(res.buckets.last3Months.targetMet).toEqual({ achieved: null, withTarget: null, pct: 33, noData: false });
    });

    it('round-3 #6: the 3-month average uses the SAME targeted-only rule every month (a no-target month never mixes in)', async () => {
      primeScope([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'RLP', outletType: { code: 'SSS', name: 'Retailer' }, isActive: true, ...approved } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'K', label: 'K', isPrimary: true, order: 1, outletType: null },
      ]);
      const cur = currentMonthKey();
      const [cy, cm] = cur.split('-').map(Number);
      const prev1 = `${cm === 1 ? cy - 1 : cy}-${String(cm === 1 ? 12 : cm - 1).padStart(2, '0')}`;
      const pm = cm <= 2 ? cm + 10 : cm - 2;
      const py = cm <= 2 ? cy - 1 : cy;
      const prev2 = `${py}-${String(pm).padStart(2, '0')}`;
      // Target = 100 every month (so withTarget=1 each). Achievement differs: hit, hit, miss.
      const tByMonth: Record<string, unknown[]> = {
        [cur]: [{ outletCode: 'O1', targetValues: { K: 100 } }],
        [prev1]: [{ outletCode: 'O1', targetValues: { K: 100 } }],
        [prev2]: [], // NO target this month → its 600 sale is untargeted for the average
      };
      const aByMonth: Record<string, unknown[]> = {
        [cur]: [{ outletCode: 'O1', kpiValues: { K: 120 } }], // hit → pct 100, sale 120
        [prev1]: [{ outletCode: 'O1', kpiValues: { K: 90 } }], // miss → pct 0, sale 90
        [prev2]: [{ outletCode: 'O1', kpiValues: { K: 600 } }],
      };
      mockPrisma.outletTarget.findMany.mockImplementation(({ where }: any) => Promise.resolve(tByMonth[where.month] ?? []));
      mockPrisma.outletSalesRecord.findMany.mockImplementation(({ where }: any) => Promise.resolve(aByMonth[where.month] ?? []));

      const res: any = await service.getTradeComparison(caller, {});
      // prev2 on its own (no target anywhere) is a plain total…
      // round-7 #2: the 3-month "vs target" sale AND target average over the SAME months (target AND data):
      // cur + prev1 → mean(120, 90) = 105 vs mean(100, 100) = 100 — never 270 (600 mixed in).
      expect(res.buckets.last3Months.monthlySale).toBe(105);
      expect(res.buckets.last3Months.monthlyTarget).toBe(100);
      // Audit 2026-12-16: the "+X no target" line averages over the SAME averagedMonths (cur + prev1 → mean(0, 0) = 0),
      // so the footnote's "only … counted" holds for the whole column. prev2 is left out and says why ("no target").
      expect(res.buckets.last3Months.averagedMonths).toEqual([prev1, cur]);
      expect(res.buckets.last3Months.targetedMonths).toEqual([prev1, cur]);
      expect(res.buckets.last3Months.monthlySaleUntargeted).toBe(0);
      // Not pre-rounded: exact averages reach the card's formatter.
      expect(res.buckets.current.monthlySale).toBe(120);
    });

    it('owner 2026-12-16 (BSC "Last month —" vs "Last 3 months ₹1,86,982"): window = [m-2, m-1, CURRENT]; the 3-month figures are a PER-MONTH AVERAGE over the months that have a target + sales only — a month with no target is left out (stated via averagedMonths), never averaged in as 0', async () => {
      primeScope([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'BSC', outletType: { code: 'BSC', name: 'Wholesale' }, isActive: true, ...approved } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'K', label: 'K', isPrimary: true, order: 1, outletType: null }]);
      const cur = currentMonthKey();
      const [cy, cm] = cur.split('-').map(Number);
      const prev1 = `${cm === 1 ? cy - 1 : cy}-${String(cm === 1 ? 12 : cm - 1).padStart(2, '0')}`;
      const pm = cm <= 2 ? cm + 10 : cm - 2;
      const prev2 = `${cm <= 2 ? cy - 1 : cy}-${String(pm).padStart(2, '0')}`;
      // m-2 and current targeted + sold; m-1 (last month) has NO target uploaded.
      const tByMonth: Record<string, unknown[]> = {
        [cur]: [{ outletCode: 'O1', targetValues: { K: 200000 } }],
        [prev1]: [],
        [prev2]: [{ outletCode: 'O1', targetValues: { K: 173964 } }],
      };
      const aByMonth: Record<string, unknown[]> = {
        [cur]: [{ outletCode: 'O1', kpiValues: { K: 150000 } }],
        [prev1]: [],
        [prev2]: [{ outletCode: 'O1', kpiValues: { K: 170000 } }],
      };
      mockPrisma.outletTarget.findMany.mockImplementation(({ where }: any) => Promise.resolve(tByMonth[where.month] ?? []));
      mockPrisma.outletSalesRecord.findMany.mockImplementation(({ where }: any) => Promise.resolve(aByMonth[where.month] ?? []));
      const res: any = await service.getTradeComparison(caller, {});
      expect(res.buckets.current.month).toBe(cur);
      expect(res.buckets.lastMonth.month).toBe(prev1);
      expect(res.buckets.lastMonth.monthlyTarget).toBe(0); // → the card's "—"
      expect(res.buckets.last3Months.months).toEqual([prev2, prev1, cur]); // includes the CURRENT month
      expect(res.buckets.last3Months.averagedMonths).toEqual([prev2, cur]); // last month left out, not counted as 0
      // AVERAGE of the two counted months — (173964 + 200000) / 2 = 186982 — not the total (373964) nor ÷3 (124654.67).
      expect(res.buckets.last3Months.monthlyTarget).toBe(186982);
      expect(res.buckets.last3Months.monthlySale).toBe(160000);
    });

    it('audit 2026-12-16: "+X no target" averages over averagedMonths (untargeted sales at a COUNTED month kept; a left-out month never mixed in)', async () => {
      primeScope([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'RLP', outletType: { code: 'SSS', name: 'Retailer' }, isActive: true, ...approved } },
        { salesUserId: 'isr1', outlet: { id: 'o2', outletCode: 'O2', programName: 'RLP', outletType: { code: 'SSS', name: 'Retailer' }, isActive: true, ...approved } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'K', label: 'K', isPrimary: true, order: 1, outletType: null }]);
      const cur = currentMonthKey();
      const [cy, cm] = cur.split('-').map(Number);
      const prev1 = `${cm === 1 ? cy - 1 : cy}-${String(cm === 1 ? 12 : cm - 1).padStart(2, '0')}`;
      const pm = cm <= 2 ? cm + 10 : cm - 2;
      const prev2 = `${cm <= 2 ? cy - 1 : cy}-${String(pm).padStart(2, '0')}`;
      // O1 targeted in prev2 + cur; O2 never targeted (its sales = "no target"). prev1: no target at all.
      const tByMonth: Record<string, unknown[]> = {
        [cur]: [{ outletCode: 'O1', targetValues: { K: 100 } }],
        [prev1]: [],
        [prev2]: [{ outletCode: 'O1', targetValues: { K: 100 } }],
      };
      const aByMonth: Record<string, unknown[]> = {
        [cur]: [{ outletCode: 'O1', kpiValues: { K: 80 } }, { outletCode: 'O2', kpiValues: { K: 30 } }],
        [prev1]: [{ outletCode: 'O1', kpiValues: { K: 900 } }, { outletCode: 'O2', kpiValues: { K: 900 } }],
        [prev2]: [{ outletCode: 'O1', kpiValues: { K: 60 } }, { outletCode: 'O2', kpiValues: { K: 10 } }],
      };
      mockPrisma.outletTarget.findMany.mockImplementation(({ where }: any) => Promise.resolve(tByMonth[where.month] ?? []));
      mockPrisma.outletSalesRecord.findMany.mockImplementation(({ where }: any) => Promise.resolve(aByMonth[where.month] ?? []));
      const res: any = await service.getTradeComparison(caller, {});
      const l3 = res.buckets.last3Months;
      expect(l3.averagedMonths).toEqual([prev2, cur]);
      expect(l3.targetedMonths).toEqual([prev2, cur]);
      expect(l3.monthlySale).toBe(70); // mean(60, 80)
      expect(l3.monthlyTarget).toBe(100);
      // mean(10, 30) over the SAME two months — prev1's 1,800 (no target that month) is never averaged in.
      expect(l3.monthlySaleUntargeted).toBe(20);
    });

    it('round-8 #3: no month with BOTH target and data → the 3-month target = the TARGETED months\' average (never "—")', async () => {
      primeScope([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'RLP', outletType: { code: 'SSS', name: 'Retailer' }, isActive: true, ...approved } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'K', label: 'K', isPrimary: true, order: 1, outletType: null }]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([{ outletCode: 'O1', targetValues: { K: 300 } }]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
      const res: any = await service.getTradeComparison(caller, {});
      expect(res.buckets.last3Months).toMatchObject({ monthlySale: null, monthlyTarget: 300 });
      // round-9 #6: the pct-only bucket carries an explicit no-data signal → the card says "No sales yet".
      expect(res.buckets.last3Months.targetMet).toMatchObject({ pct: null, noData: true });
    });

    it('owner 2026-12-15: ratio AND sale/target count ONLY KYC-approved + active outlets (same set as My Team)', async () => {
      // A NON-approved outlet with a target must be EXCLUDED from withTarget (same as team-view).
      primeScope([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'RLP', outletType: { code: 'SSS', name: 'Retailer' }, isActive: true, ...approved } },
        { salesUserId: 'isr1', outlet: { id: 'o2', outletCode: 'O2', programName: 'RLP', outletType: { code: 'SSS', name: 'Retailer' }, isActive: false, partner: { clientId: 'deoleo', kycSubmissions: [{ status: 'PENDING' }] } } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'K', label: 'K', isPrimary: true, order: 1, outletType: null },
      ]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', targetValues: { K: 100 } },
        { outletCode: 'O2', targetValues: { K: 100 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', kpiValues: { K: 120 } },
        { outletCode: 'O2', kpiValues: { K: 500 } }, // pending outlet: counts toward sale, NOT target-met
      ]);
      const res: any = await service.getTradeComparison(caller, {});
      // Was: sale summed BOTH outlets (620 / target 200). Now ONE population — only O1 counts.
      expect(res.buckets.current.monthlySale).toBe(120);
      expect(res.buckets.current.monthlyTarget).toBe(100);
      expect(res.buckets.current.targetMet).toEqual({ achieved: 1, withTarget: 1, pct: 100 });
      // The pending outlet's target is stated apart, never silently dropped.
      expect(res.buckets.current.excludedTarget).toBe(100);
      expect(res.buckets.current.excludedOutlets).toBe(1);
      // …and its SALES too (never a silent drop), with the reason.
      expect(res.buckets.current.excludedSales).toBe(500);
      expect(res.buckets.current.excludedSalesOutlets).toBe(1);
      expect(res.buckets.current.excludedReasons).toEqual({ 'KYC not approved': 1 });
    });

    it('scores an explicit `kpi` (not the primary), defaults to primary when omitted/invalid, and returns the kpis list', async () => {
      primeScope([
        { salesUserId: 'isr1', outlet: { id: 'o1', outletCode: 'O1', programName: 'RLP', outletType: { code: 'SSS', name: 'Retailer' }, isActive: true, ...approved } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([
        { code: 'PRI', label: 'Primary', unit: 'INR', isPrimary: true, order: 1, outletType: null },
        { code: 'VOL', label: 'Volume', unit: 'Litre', isPrimary: false, order: 2, outletType: null },
      ]);
      // Same data every month (persistent mock) → the 3-month averages equal the single month.
      mockPrisma.outletTarget.findMany.mockResolvedValue([
        { outletCode: 'O1', targetValues: { PRI: 100, VOL: 50 } },
      ]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([
        { outletCode: 'O1', kpiValues: { PRI: 120, VOL: 40 } },
      ]);

      // Default (no kpi) → PRIMARY (PRI): sale 120, 1/1 met. Plus the selectable KPI list (code+label+unit).
      const def: any = await service.getTradeComparison(caller, {});
      expect(def.kpiCode).toBe('PRI');
      expect(def.kpiUnit).toBe('INR');
      expect(def.buckets.current.monthlySale).toBe(120);
      expect(def.buckets.current.targetMet).toEqual({ achieved: 1, withTarget: 1, pct: 100 });
      expect(def.kpis).toEqual([
        { code: 'PRI', label: 'Primary', unit: 'INR' },
        { code: 'VOL', label: 'Volume', unit: 'Litre' },
      ]);

      // Explicit kpi=VOL → scored on VOL: sale 40, 0/1 met (40 < 50).
      const vol: any = await service.getTradeComparison(caller, { kpi: 'VOL' });
      expect(vol.kpiCode).toBe('VOL');
      expect(vol.kpiUnit).toBe('Litre');
      expect(vol.buckets.current.monthlySale).toBe(40);
      expect(vol.buckets.current.targetMet).toEqual({ achieved: 0, withTarget: 1, pct: 0 });

      // An unknown kpi code falls back to the primary (unchanged default).
      const bad: any = await service.getTradeComparison(caller, { kpi: 'NOPE' });
      expect(bad.kpiCode).toBe('PRI');
      expect(bad.buckets.current.monthlySale).toBe(120);
    });

    it('enforces the memberId IDOR guard (drill into a non-descendant → Forbidden)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
      mockPrisma.salesUser.findMany.mockResolvedValue(edges); // 'x' not in the caller's subtree
      await expect(service.getTradeComparison(caller, { memberId: 'x' })).rejects.toThrow('Forbidden');
    });
  });

  // ─── SO-and-above gate on the trade-comparison route (XSR/SALES_ISR excluded) ─────────────────
  describe('trade-comparison SO-gate', () => {
    // The gate is the method-level @Roles on the controller route (overrides the class floor).
    it('@Roles drops SALES_ISR and keeps SO-and-above', () => {
      const roles: string[] = Reflect.getMetadata(
        ROLES_KEY,
        SalesController.prototype.getTradeComparison,
      );
      expect(roles).toEqual(['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO']);
      expect(roles).not.toContain('SALES_ISR');
    });

    it('RolesGuard with those roles BLOCKS SALES_ISR and ALLOWS SALES_SO', () => {
      const roles: string[] = Reflect.getMetadata(
        ROLES_KEY,
        SalesController.prototype.getTradeComparison,
      );
      const reflector = { getAllAndOverride: jest.fn().mockReturnValue(roles) } as unknown as Reflector;
      const guard = new RolesGuard(reflector);
      const ctx = (role: string) =>
        ({
          switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
          getHandler: () => SalesController.prototype.getTradeComparison,
          getClass: () => SalesController,
        }) as unknown as ExecutionContext;
      expect(guard.canActivate(ctx('SALES_SO'))).toBe(true);
      expect(() => guard.canActivate(ctx('SALES_ISR'))).toThrow(ForbiddenException);
    });
  });

  describe('getOutletReportee', () => {
    // Tree: asm ─ so ─ xsr ; asm ─ so2 ─ xsr3 (so2 is a SIBLING branch under the same ASM).
    const REPORTEE_EDGES = [
      { id: 'asm', reportingToId: null },
      { id: 'so', reportingToId: 'asm' },
      { id: 'so2', reportingToId: 'asm' },
      { id: 'xsr', reportingToId: 'so' },
      { id: 'xsr3', reportingToId: 'so2' },
    ];

    it('returns null without hitting the DB when no outletId is given', async () => {
      const res = await service.getOutletReportee(caller, undefined);
      expect(res).toEqual({ immediateReportee: null });
      expect(mockPrisma.salesUser.findFirst).not.toHaveBeenCalled();
    });

    it('a manager two levels up gets the DIRECT report (SO), not the leaf rep (XSR), with the designation', async () => {
      // Viewer = ASM; outlet assigned to the leaf XSR (ASM → so → xsr). Must resolve to SO.
      mockPrisma.salesUser.findFirst
        .mockResolvedValueOnce({ id: 'asm' }) // viewer
        .mockResolvedValueOnce({ // reportee
          user: { name: 'SO One', phone: '9900000001' },
          hierarchyLevel: { name: 'Sales Officer' },
        });
      mockPrisma.salesUser.findMany.mockResolvedValue(REPORTEE_EDGES);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ salesUserId: 'xsr' }]);

      const res = await service.getOutletReportee(caller, 'outlet-1');
      // designation = the reportee's hierarchyLevel.name (the per-tenant `roleLabel`).
      expect(res).toEqual({
        immediateReportee: { name: 'SO One', phone: '9900000001', designation: 'Sales Officer' },
      });
      // The reportee lookup targeted the DIRECT report 'so' (not the leaf 'xsr'), tenant-scoped,
      // and selects the hierarchyLevel so the designation needs no extra query.
      expect(mockPrisma.salesUser.findFirst).toHaveBeenLastCalledWith({
        where: { id: 'so', deletedAt: null, user: { clientId: 'deoleo' } },
        select: {
          user: { select: { name: true, phone: true } },
          hierarchyLevel: { select: { name: true } },
        },
      });
    });

    it('resolves to the correct branch when the manager has sibling reports', async () => {
      // Viewer = ASM; outlet under so2's branch (xsr3) → the DIRECT report is so2, not so.
      mockPrisma.salesUser.findFirst
        .mockResolvedValueOnce({ id: 'asm' })
        .mockResolvedValueOnce({
          user: { name: 'SO Two', phone: '9900000002' },
          hierarchyLevel: { name: 'Sales Officer' },
        });
      mockPrisma.salesUser.findMany.mockResolvedValue(REPORTEE_EDGES);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ salesUserId: 'xsr3' }]);

      const res = await service.getOutletReportee(caller, 'outlet-2');
      expect(res).toEqual({
        immediateReportee: { name: 'SO Two', phone: '9900000002', designation: 'Sales Officer' },
      });
      expect(mockPrisma.salesUser.findFirst).toHaveBeenLastCalledWith({
        where: { id: 'so2', deletedAt: null, user: { clientId: 'deoleo' } },
        select: {
          user: { select: { name: true, phone: true } },
          hierarchyLevel: { select: { name: true } },
        },
      });
    });

    it('designation is null when the reportee has no hierarchy level (graceful fallback)', async () => {
      // A reportee with no hierarchyLevel loaded → designation null (FE falls back to "Contact:").
      mockPrisma.salesUser.findFirst
        .mockResolvedValueOnce({ id: 'asm' })
        .mockResolvedValueOnce({ user: { name: 'SO One', phone: '9900000001' }, hierarchyLevel: null });
      mockPrisma.salesUser.findMany.mockResolvedValue(REPORTEE_EDGES);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ salesUserId: 'xsr' }]);

      const res = await service.getOutletReportee(caller, 'outlet-1');
      expect(res).toEqual({
        immediateReportee: { name: 'SO One', phone: '9900000001', designation: null },
      });
    });

    it('an ISR/leaf viewer gets null (no direct report to call)', async () => {
      // Viewer = the leaf XSR; outlet assigned to that XSR → no reportee.
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'xsr' });
      mockPrisma.salesUser.findMany.mockResolvedValue(REPORTEE_EDGES);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ salesUserId: 'xsr' }]);

      const res = await service.getOutletReportee(caller, 'outlet-3');
      expect(res).toEqual({ immediateReportee: null });
      // Resolved to null → no second (reportee) lookup.
      expect(mockPrisma.salesUser.findFirst).toHaveBeenCalledTimes(1);
    });

    it('returns null for an outlet OUTSIDE the viewer subtree (scoping — no leak)', async () => {
      // Viewer = so2 (subtree {so2, xsr3}); outlet assigned to xsr (so's branch) is out of reach.
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'so2' });
      mockPrisma.salesUser.findMany.mockResolvedValue(REPORTEE_EDGES);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ salesUserId: 'xsr' }]);

      const res = await service.getOutletReportee(caller, 'foreign-outlet');
      expect(res).toEqual({ immediateReportee: null });
      // The assignment query is tenant-scoped via the outlet relation (cross-tenant guard).
      expect(mockPrisma.salesUserAssignment.findMany).toHaveBeenCalledWith({
        where: { outletId: 'foreign-outlet', unassignedAt: null, outlet: { clientId: 'deoleo' } },
        select: { salesUserId: true },
      });
      // Out of reach → no reportee lookup.
      expect(mockPrisma.salesUser.findFirst).toHaveBeenCalledTimes(1);
    });

    it('returns null when the caller is not a sales user', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce(null);
      const res = await service.getOutletReportee(caller, 'outlet-4');
      expect(res).toEqual({ immediateReportee: null });
    });
  });

  // ── G3 / R2 — ASM → (deleted) SO → ISR → outlet: every /sales screen agrees with the picker ─────────
  describe('G3 — walks THROUGH a soft-deleted manager on every /sales screen', () => {
    const DEL = new Date('2026-11-01');
    // rsm ─ asm ─ so (DELETED) ─ isr ; asm ─ so2 ─ isr2
    const G3_EDGES = [
      { id: 'rsm', reportingToId: null, userId: 'u-rsm', isActive: true, deletedAt: null },
      { id: 'asm', reportingToId: 'rsm', userId: 'u-asm', isActive: true, deletedAt: null },
      { id: 'so', reportingToId: 'asm', userId: 'u-so', isActive: true, deletedAt: DEL },
      { id: 'isr', reportingToId: 'so', userId: 'u-isr', isActive: true, deletedAt: null },
      { id: 'so2', reportingToId: 'asm', userId: 'u-so2', isActive: true, deletedAt: null },
      { id: 'isr2', reportingToId: 'so2', userId: 'u-isr2', isActive: true, deletedAt: null },
    ];
    const memberRow = (id: string, name: string, code: string, subs = 0) => ({
      id, employeeCode: `E-${id}`, region: 'R', zone: null, joinedAt: new Date('2025-01-01T00:00:00.000Z'),
      user: { name, phone: '9000000000' }, hierarchyLevel: { code, name: code, level: 1 },
      _count: { subordinates: subs },
    });
    // findMany: the promoted-member fetch (where.id.in) → member rows; everything else → the tenant edges.
    const wireEdges = (promoted: unknown[] = [memberRow('isr', 'Isr One', 'ISR')]) =>
      mockPrisma.salesUser.findMany.mockImplementation((args: { where: { id?: unknown } }) =>
        Promise.resolve(args.where.id ? promoted : G3_EDGES),
      );

    it('getTeam: the ASM lists the deleted SO\'s ISR as a member (never the SO) and rolls up the ISR\'s outlet', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'asm', employeeCode: 'E-asm', region: 'R', zone: null,
        hierarchyLevel: { code: 'ASM', name: 'ASM', level: 2 },
        subordinates: [memberRow('so2', 'SO Two', 'SO', 1)],
      });
      wireEdges();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { salesUserId: 'isr', outlet: { id: 'o1', outletCode: 'O1', isActive: false, partner: null } },
      ]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);

      const res = await service.getTeam(caller);
      expect(res.members.map((m: { id: string }) => m.id)).toEqual(['so2', 'isr']);
      const isr = res.members.find((m: { id: string }) => m.id === 'isr')!;
      expect(isr).toMatchObject({ outlets: 1, kycPending: 1, submitterUserIds: ['u-isr', 'u-so'] }); // K4: + the removed SO's own KYCs;
      // The rollup spans the whole effective downline (through the deleted SO), never the SO itself.
      const aWhere = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      expect([...aWhere.salesUserId.in].sort()).toEqual(['asm', 'isr', 'isr2', 'so2']);
      // Tenant scoping: the edge read + the promoted-member fetch are both tenant-scoped.
      expect(mockPrisma.salesUser.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo' });
      expect(mockPrisma.salesUser.findMany.mock.calls[1][0].where).toEqual({ id: { in: ['isr'] }, clientId: 'deoleo', deletedAt: null, isActive: true });
    });

    it('getTeam: the RSM above the ASM gets teamSize = the ASM\'s effective team (so2 + promoted isr)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'rsm', employeeCode: 'E-rsm', region: 'R', zone: null,
        hierarchyLevel: { code: 'RSM', name: 'RSM', level: 3 },
        // _count = live+active direct reports only (so2); the deleted SO's ISR is added on top.
        subordinates: [memberRow('asm', 'ASM One', 'ASM', 1)],
      });
      wireEdges([]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);
      const res = await service.getTeam(caller);
      expect(res.members).toHaveLength(1);
      expect(res.members[0]).toMatchObject({ id: 'asm', teamSize: 2 });
    });

    it('getTeamView: the deleted SO\'s ISR is a scored member row under the ASM; the SO never appears', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'asm', user: { name: 'ASM One', phone: '' },
        hierarchyLevel: { code: 'ASM', name: 'ASM', level: 2 },
        subordinates: [memberRow('so2', 'SO Two', 'SO', 1)],
      });
      wireEdges();
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);
      const res = await service.getTeamView(caller, {});
      expect(res.members.map((m: { id: string }) => m.id).sort()).toEqual(['isr', 'so2']);
    });

    it('getMember: the ASM may open the ISR under the deleted SO; the deleted SO itself is Forbidden', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'asm' }).mockResolvedValueOnce(null);
      wireEdges();
      await expect(service.getMember(caller, 'isr')).rejects.toBeInstanceOf(NotFoundException); // passed the guard

      mockPrisma.salesUser.findFirst.mockReset();
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'asm' });
      await expect(service.getMember(caller, 'so')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('getMember: a sibling SO cannot open the ISR under the deleted SO (branch isolation unchanged)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'so2' });
      wireEdges();
      await expect(service.getMember(caller, 'isr')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('getOutletReportee: the ASM\'s "whom to call" for the ISR\'s outlet is the ISR, never the deleted SO', async () => {
      mockPrisma.salesUser.findFirst
        .mockResolvedValueOnce({ id: 'asm' })
        .mockResolvedValueOnce({ user: { name: 'Isr One', phone: '9' }, hierarchyLevel: { name: 'ISR' } });
      wireEdges();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ salesUserId: 'isr' }]);
      const res = await service.getOutletReportee(caller, 'o1');
      expect(res.immediateReportee).toEqual({ name: 'Isr One', phone: '9', designation: 'ISR' });
      expect(mockPrisma.salesUser.findFirst.mock.calls[1][0].where).toMatchObject({ id: 'isr', deletedAt: null });
    });

    it('getOutletTargets (subtreeOutletCodes → targets / outlet-targets / KPI hero): the ISR\'s outlets count for the ASM', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'asm' });
      wireEdges();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);
      await service.getOutletTargets(caller, '2026-05');
      const where = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      expect([...where.salesUserId.in].sort()).toEqual(['asm', 'isr', 'isr2', 'so2']);
      expect(mockPrisma.salesUser.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo' });
    });

    it('getMyOutlets: a reporting cycle through deleted nodes terminates and never returns a deleted node', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'asm', subordinates: [] });
      const cyclic = [
        { id: 'asm', reportingToId: 'b', userId: 'u-asm', isActive: true, deletedAt: null },
        { id: 'a', reportingToId: 'asm', userId: 'u-a', isActive: true, deletedAt: DEL },
        { id: 'b', reportingToId: 'a', userId: 'u-b', isActive: true, deletedAt: DEL },
        { id: 'isr', reportingToId: 'b', userId: 'u-isr', isActive: true, deletedAt: null },
      ];
      mockPrisma.salesUser.findMany.mockImplementation((args: { where: { id?: unknown } }) =>
        Promise.resolve(args.where.id ? [{ id: 'isr', employeeCode: 'E', user: { name: 'I' }, hierarchyLevel: { code: 'ISR', name: 'ISR' } }] : cyclic),
      );
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      const res = await service.getMyOutlets(caller);
      // F7: a and b are ALSO the ASM's ancestors in this corrupt cycle → never walked into for promotion.
      expect(res.members.map((m: { id: string }) => m.id)).toEqual([]);
      const where = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      expect([...where.salesUserId.in].sort()).toEqual(['asm', 'isr']);
    });

    // ── K2 — status stays OWNER-level; a KYC filed via a sibling outlet the caller can't open → no link + note ──
    it('K2: 2-outlet owner — every row shows the OWNER latest status; a sibling-outlet KYC the caller cannot open has no link', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su', subordinates: [] });
      // caller holds O1 only; O2 belongs to a rep in ANOTHER branch (other-su).
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'caller-su', reportingToId: null, userId: 'user-mgr', isActive: true, deletedAt: null },
        { id: 'other-su', reportingToId: null, userId: 'u-other', isActive: true, deletedAt: null },
      ]);
      const owner = (latest: Record<string, unknown>) => ({
        id: 'cp-multi', wallets: [], _count: { kycSubmissions: 0 }, kycSubmissions: [latest],
      });
      const row = (id: string, partner: unknown) => ({
        outlet: { id, outletCode: id.toUpperCase(), name: id, city: 'C', district: 'D', state: 'S', outletType: { code: 'RETAIL' }, partner },
      });
      const viaO2 = { id: 'k-o2', status: 'PENDING_GIFSY', createdAt: new Date(), outletId: 'o2', userId: 'u-other', submitterManagerChain: [], outlet: { outletCode: 'O2' } };
      const legacy = { id: 'k-leg', status: 'REJECTED', createdAt: new Date(), outletId: null, userId: 'u-other', submitterManagerChain: [], outlet: null };
      const own = { id: 'k-o3', status: 'APPROVED', createdAt: new Date(), outletId: 'o3', userId: 'u-other', submitterManagerChain: [], outlet: { outletCode: 'O3' } };
      mockPrisma.salesUserAssignment.findMany.mockImplementation((args: { where: { outletId?: { in?: string[] } } }) =>
        Promise.resolve(
          args.where.outletId && 'in' in (args.where.outletId as object)
            ? [] // Path-B lookup: O2 is NOT assigned to the caller's subtree
            : [row('o1', owner(viaO2)), row('o4', owner(legacy)), row('o3', owner(own))],
        ),
      );
      const res = await service.getMyOutlets(caller);
      const by = Object.fromEntries(res.outlets.map((o: { id: string }) => [o.id, o as Record<string, unknown>]));
      // Owner-level status (never a fake "Not started"), but NO link and the "filed via" code.
      expect(by.o1).toMatchObject({ kycStatus: 'PENDING_GIFSY', kycId: '', kycFiledViaOutletCode: 'O2' });
      // Legacy (no outletId) → partner-level rule → linked, no note.
      expect(by.o4).toMatchObject({ kycStatus: 'REJECTED', kycId: 'k-leg' });
      expect(by.o4).not.toHaveProperty('kycFiledViaOutletCode');
      // Filed for THIS outlet → linked.
      expect(by.o3).toMatchObject({ kycStatus: 'APPROVED', kycId: 'k-o3' });
      // The status query is the owner's latest (take 1), exactly as before — no per-outlet window.
      const sel = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].include.outlet.select.partner.select.kycSubmissions;
      expect(sel.take).toBe(1);
      // Path B lookup is tenant-scoped to the caller's live subtree.
      const lookup = mockPrisma.salesUserAssignment.findMany.mock.calls[1][0].where;
      expect(lookup).toMatchObject({ outletId: { in: ['o2'] }, unassignedAt: null, salesUserId: { in: ['caller-su'] }, outlet: { clientId: 'deoleo' } });
    });

    it('K2: …and the SAME row links when the sibling outlet IS held by the caller subtree (path B)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'caller-su', subordinates: [] });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null, userId: 'user-mgr', isActive: true, deletedAt: null }]);
      const viaO2 = { id: 'k-o2', status: 'PENDING_GIFSY', createdAt: new Date(), outletId: 'o2', userId: 'u-x', submitterManagerChain: [], outlet: { outletCode: 'O2' } };
      const partner = { id: 'cp', wallets: [], _count: { kycSubmissions: 0 }, kycSubmissions: [viaO2] };
      mockPrisma.salesUserAssignment.findMany.mockImplementation((args: { where: { outletId?: unknown } }) =>
        Promise.resolve(
          args.where.outletId && typeof args.where.outletId === 'object' && 'in' in (args.where.outletId as object)
            ? [{ outletId: 'o2' }]
            : [{ outlet: { id: 'o1', outletCode: 'O1', name: 'o1', city: 'C', district: 'D', state: 'S', outletType: { code: 'RETAIL' }, partner } }],
        ),
      );
      const res = await service.getMyOutlets(caller);
      expect(res.outlets[0]).toMatchObject({ kycId: 'k-o2', kycStatus: 'PENDING_GIFSY' });
      expect(res.outlets[0]).not.toHaveProperty('kycFiledViaOutletCode');
    });

    // ── F2 — only REMOVED (deleted) managers are walked through; INACTIVE ones stay exactly as before ──
    it('F2: an INACTIVE (not deleted) SO is NOT walked through — no promotion; teamSize keeps the old non-deleted basis', async () => {
      const edges = [
        { id: 'asm', reportingToId: null, userId: 'u-asm', isActive: true, deletedAt: null },
        { id: 'soOff', reportingToId: 'asm', userId: 'u-soOff', isActive: false, deletedAt: null },
        { id: 'isr', reportingToId: 'soOff', userId: 'u-isr', isActive: true, deletedAt: null },
        { id: 'so2', reportingToId: 'asm', userId: 'u-so2', isActive: true, deletedAt: null },
        { id: 'isr2', reportingToId: 'so2', userId: 'u-isr2', isActive: false, deletedAt: null },
      ];
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'asm', employeeCode: 'E-asm', region: 'R', zone: null,
        hierarchyLevel: { code: 'ASM', name: 'ASM', level: 2 },
        // _count (getTeam basis = non-deleted incl. inactive) for so2 = 1 (isr2, inactive) — the old value.
        subordinates: [memberRow('so2', 'SO Two', 'SO', 1)],
      });
      wireEdges([]);
      mockPrisma.salesUser.findMany.mockImplementation((args: { where: { id?: unknown } }) =>
        Promise.resolve(args.where.id ? [] : edges),
      );
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);
      const res = await service.getTeam(caller);
      expect(res.members.map((m: { id: string }) => m.id)).toEqual(['so2']); // isr NOT promoted past the inactive SO
      expect(res.members[0].teamSize).toBe(1); // unchanged
      expect(mockPrisma.salesUser.findMany).toHaveBeenCalledTimes(1); // no promoted fetch at all

      // getMember: teamSize = non-deleted reports (active + inactive), as before.
      mockPrisma.salesUser.findFirst.mockReset();
      mockPrisma.salesUser.findFirst
        .mockResolvedValueOnce({ id: 'asm' })
        .mockResolvedValueOnce({ id: 'so2', employeeCode: 'E', region: null, zone: null, user: { name: 'S', phone: '' }, hierarchyLevel: { code: 'SO', name: 'SO', level: 1 }, assignments: [] });
      const m = await service.getMember(caller, 'so2');
      expect(m.member.teamSize).toBe(1);
    });

    it('F2: getMember teamSize = old count minus deleted + the deleted report\'s live reports', async () => {
      mockPrisma.salesUser.findFirst
        .mockResolvedValueOnce({ id: 'rsm' })
        .mockResolvedValueOnce({ id: 'asm', employeeCode: 'E', region: null, zone: null, user: { name: 'A', phone: '' }, hierarchyLevel: { code: 'ASM', name: 'ASM', level: 2 }, assignments: [] });
      wireEdges();
      const m = await service.getMember(caller, 'asm');
      // asm's reports: so (DELETED → replaced by isr) + so2 → 2.
      expect(m.member.teamSize).toBe(2);
    });

    // ── O1 — the KYC-list branch filter keeps a REMOVED rep's KYCs in their manager's branch ──
    it('K4: a PROMOTED member (past a removed SO) carries that removed SO\'s OWN login id — the SO\'s KYCs never vanish under a member filter', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'asm', employeeCode: 'E-asm', region: 'R', zone: null,
        hierarchyLevel: { code: 'ASM', name: 'ASM', level: 2 },
        subordinates: [memberRow('so2', 'SO Two', 'SO', 1)],
      });
      wireEdges(); // asm ← so (DELETED) ← isr ; asm ← so2 ← isr2
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);
      const res = await service.getTeam(caller);
      const isr = res.members.find((m: { id: string }) => m.id === 'isr')!;
      const so2 = res.members.find((m: { id: string }) => m.id === 'so2')!;
      expect([...isr.submitterUserIds].sort()).toEqual(['u-isr', 'u-so']); // the removed SO's own KYCs ride with isr
      expect(so2.submitterUserIds).not.toContain('u-so'); // a direct (non-promoted) member does not
      // K1 follow-up: filing-time branch keys — own SalesUser id, + the removed SO for the promoted member.
      expect(isr.branchKeys).toEqual(['isr', 'so']);
      expect(so2.branchKeys).toEqual(['so2']);
      // K5: the direct reports are loaded in a deterministic order (employeeCode), like the visibility filter.
      expect(mockPrisma.salesUser.findFirst.mock.calls[0][0].include.subordinates.orderBy).toEqual({ employeeCode: 'asc' });
    });

    it('K5: the outlets Team-Member filter loads direct reports in employeeCode order', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'asm', subordinates: [] });
      wireEdges([]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      await service.getMyOutlets(caller);
      expect(mockPrisma.salesUser.findFirst.mock.calls[0][0].select.subordinates.orderBy).toEqual({ employeeCode: 'asc' });
    });

    it('O1: getTeam submitterUserIds include a deleted rep under that member (their KYCs stay in the branch filter)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'asm', employeeCode: 'E-asm', region: 'R', zone: null,
        hierarchyLevel: { code: 'ASM', name: 'ASM', level: 2 },
        subordinates: [memberRow('so2', 'SO Two', 'SO', 1)],
      });
      const edges = [
        { id: 'asm', reportingToId: null, userId: 'u-asm', isActive: true, deletedAt: null },
        { id: 'so2', reportingToId: 'asm', userId: 'u-so2', isActive: true, deletedAt: null },
        { id: 'isrGone', reportingToId: 'so2', userId: 'u-isrGone', isActive: false, deletedAt: DEL },
      ];
      mockPrisma.salesUser.findMany.mockImplementation((args: { where: { id?: unknown } }) =>
        Promise.resolve(args.where.id ? [] : edges),
      );
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);
      const res = await service.getTeam(caller);
      expect([...res.members[0].submitterUserIds].sort()).toEqual(['u-isrGone', 'u-so2']);
      // …but the deleted rep is never a member row nor in the assignment scope.
      expect(res.members.map((m: { id: string }) => m.id)).toEqual(['so2']);
    });

    // ── F5 — one hierarchy read per request on the drill-down screens ──
    it('F5: team-view drill-down (memberId) reads the tenant hierarchy ONCE (guard + scope share it)', async () => {
      mockPrisma.salesUser.findFirst
        .mockResolvedValueOnce({ id: 'asm' }) // guard caller
        .mockResolvedValueOnce({
          id: 'so2', user: { name: 'SO Two', phone: '' }, hierarchyLevel: { code: 'SO', name: 'SO', level: 1 }, subordinates: [],
        });
      wireEdges([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      await service.getTeamView(caller, { memberId: 'so2' });
      const hierarchyReads = mockPrisma.salesUser.findMany.mock.calls.filter((c: [{ where: { id?: unknown } }]) => !c[0].where.id);
      expect(hierarchyReads).toHaveLength(1);
    });

    it('getLeaderboard: an ISR under a deleted SO gets their ASM\'s tab; the cohort reaches through the SO; deleted users never rank', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({
        id: 'isr', userId: 'user-mgr', reportingToId: 'so', hierarchyLevelId: 'L1', region: 'North',
      });
      const u = (id: string, userId: string, reportingToId: string | null, name: string, level: string, deletedAt: Date | null = null) => ({
        id, userId, reportingToId, hierarchyLevelId: level, region: 'North', zone: null, isActive: true, deletedAt, user: { name },
      });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        u('rsm', 'u-rsm', null, 'RSM One', 'L4'),
        u('asm', 'u-asm', 'rsm', 'ASM One', 'L3'),
        u('so', 'u-so', 'asm', 'SO Gone', 'L2', DEL),
        u('isr', 'user-mgr', 'so', 'Me', 'L1'),
        u('so2', 'u-so2', 'asm', 'SO Two', 'L2'),
        u('isr2', 'u-isr2', 'so2', 'Peer', 'L1'),
        u('isrX', 'u-isrX', 'so2', 'Resigned Peer', 'L1', DEL),
      ]);
      mockPrisma.salesHierarchyLevel.findFirst.mockResolvedValue(null);
      mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      mockPrisma.kpiDef.findMany.mockResolvedValue([{ code: 'SALES', isPrimary: true }]);
      mockPrisma.outletTarget.findMany.mockResolvedValue([]);
      mockPrisma.outletSalesRecord.findMany.mockResolvedValue([]);

      const res = await service.getLeaderboard(caller, undefined, '2026-06');
      // The deleted SO is skipped: tabs = ASM, RSM (never "SO Gone").
      expect(res.tabs).toEqual([{ id: 'asm', name: 'ASM One' }, { id: 'rsm', name: 'RSM One' }]);
      expect(res.selectedTabId).toBe('asm');
      // Cohort under the ASM = both live ISRs (me through the deleted SO + the peer); the resigned peer never ranks.
      expect(res.entries.map((e: { name: string }) => e.name).sort()).toEqual(['Me', 'Peer']);
      // Live assignments only.
      const aWhere = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      expect(aWhere.salesUserId.in).not.toContain('so');
      expect(aWhere.salesUserId.in).not.toContain('isrX');
    });
  });
});

// Direct coverage of the ported pure access helper (cross-tenant IDOR fix).
describe('isSelfOrDescendant', () => {
  const edges = [
    { id: 'rsm', reportingToId: null },
    { id: 'asm', reportingToId: 'rsm' },
    { id: 'so', reportingToId: 'asm' },
    { id: 'other', reportingToId: null },
  ];

  it('returns true for self', () => {
    expect(isSelfOrDescendant('asm', 'asm', edges)).toBe(true);
  });

  it('returns true for a descendant (transitively)', () => {
    expect(isSelfOrDescendant('so', 'rsm', edges)).toBe(true);
  });

  it('returns false for a non-descendant in the same tenant', () => {
    expect(isSelfOrDescendant('other', 'asm', edges)).toBe(false);
  });

  it('returns false when the target is absent from the edge list (cross-tenant)', () => {
    expect(isSelfOrDescendant('foreign-id', 'rsm', edges)).toBe(false);
  });

  it('guards against cycles', () => {
    const cyclic = [
      { id: 'a', reportingToId: 'b' },
      { id: 'b', reportingToId: 'a' },
    ];
    expect(isSelfOrDescendant('a', 'caller', cyclic)).toBe(false);
  });
});

// ─── re-audit 2026-11-28: shared display-score + target-met helpers ────────────────
describe('scoreStatusOf (team view, round-9 #2)', () => {
  it('OK with a %, NO_DATA when targeted but no data, NO_TARGET otherwise', () => {
    expect(scoreStatusOf(50, 3)).toBe('OK');
    expect(scoreStatusOf(null, 3)).toBe('NO_DATA');
    expect(scoreStatusOf(null, 0)).toBe('NO_TARGET');
  });
});

describe('flooredScore (team-view member / average score)', () => {
  it('floors the mean and never reads 100 while any KPI is short', () => {
    expect(flooredScore([100, 99])).toBe(99);
    expect(flooredScore([150, 60])).toBe(99);   // mean 105 but a KPI is short → capped
    expect(flooredScore([75, 100])).toBe(87);   // 87.5 floored
    expect(flooredScore([100, 120])).toBe(110); // all met → the floored mean
    expect(flooredScore([])).toBeNull();
  });
});

describe('aggregateTargetMet — targeted-only sale (re-audit #3)', () => {
  const outlets = new Map([['u1', [
    { id: 'a', code: 'A', status: 'APPROVED', isActive: true, salesEligible: true, typeCode: 'SSS', program: null, subProgram: null },
    { id: 'b', code: 'B', status: 'APPROVED', isActive: true, salesEligible: true, typeCode: 'SSS', program: null, subProgram: null },
  ]]]) as any;
  it('sale counts targeted outlets only; untargeted sales come back apart', () => {
    const r = aggregateTargetMet(new Set(['u1']), new Map([['A', 100]]), new Map([['A', 50], ['B', 900]]), outlets, () => true);
    expect(r).toMatchObject({ achievedSum: 50, targetSum: 100, untargetedSum: 900, withTarget: 1, achieved: 0, pct: 0 });
  });
  it('round-6 #6: targeted outlets but NO achievement imported → achieved/pct null ("no data"), not "0 met"', () => {
    const r = aggregateTargetMet(new Set(['u1']), new Map([['A', 100]]), new Map(), outlets, () => true);
    expect(r).toMatchObject({ withTarget: 1, achieved: null, pct: null });
    const z = aggregateTargetMet(new Set(['u1']), new Map([['A', 100]]), new Map([['A', 0]]), outlets, () => true);
    expect(z).toMatchObject({ withTarget: 1, achieved: 0, pct: 0 }); // real data of 0 → "0 met"
  });
  it('round-7 #2: no sale data imported for the covered outlets → achievedSum null ("No sales yet"), never ₹0', () => {
    const r = aggregateTargetMet(new Set(['u1']), new Map([['A', 100]]), new Map(), outlets, () => true);
    expect(r.achievedSum).toBeNull();
    const t = aggregateTargetMet(new Set(['u1']), new Map(), new Map(), outlets, () => true);
    expect(t.achievedSum).toBeNull();
  });
  it('owner 2026-12-15: ratio AND ₹ over KYC-approved + ACTIVE outlets for EVERY caller; the rest reported apart', () => {
    const mixed = new Map([['u1', [
      { id: 'a', code: 'A', status: 'APPROVED', isActive: true, salesEligible: true, typeCode: 'SSS', program: null, subProgram: null },
      { id: 'p', code: 'P', status: 'PENDING', isActive: false, salesEligible: false, typeCode: 'SSS', program: null, subProgram: null },
      { id: 'i', code: 'I', status: 'APPROVED', isActive: false, salesEligible: false, typeCode: 'SSS', program: null, subProgram: null },
    ]]]) as any;
    const t = new Map([['A', 100], ['P', 200], ['I', 40]]);
    const a = new Map([['A', 120], ['P', 50], ['I', 10]]);
    // Before 2026-12-15 the trade-comparison read was approved-only (A hit, I short → 50%) with every-outlet sums
    // (340 / 180). Now one population: only A counts; P (pending) + I (approved, inactive) are stated apart.
    const team = aggregateTargetMet(new Set(['u1']), t, a, mixed, () => true);
    expect(team).toMatchObject({
      targetSum: 100, achievedSum: 120, withTarget: 1, achieved: 1, pct: 100, outlets: 3, kycDone: 2, kycPending: 1,
      excludedTargetSum: 240, excludedTargetOutlets: 2,
    });
  });
  it('no outlet has a target → the plain total, nothing apart', () => {
    const r = aggregateTargetMet(new Set(['u1']), new Map(), new Map([['A', 50], ['B', 900]]), outlets, () => true);
    expect(r).toMatchObject({ achievedSum: 950, targetSum: 0, untargetedSum: 0, pct: null });
  });
});

describe('isSalesTargetOutlet — the ONE "team sales vs target" population (owner 2026-12-15)', () => {
  const t0 = new Date('2026-12-01T10:00:00Z');
  const sub = (status: string, updatedAt: Date, id: string) => ({ status, createdAt: t0, updatedAt, id });
  const ok = (over: Record<string, unknown> = {}, partner: Record<string, unknown> = {}) => ({
    isActive: true, deletedAt: null, kycIntent: null,
    partner: { clientId: 'c1', isActive: true, deletedAt: null, kycSubmissions: [sub('APPROVED', t0, 'a')], ...partner },
    ...over,
  });
  it('payable owner + active + listed → in', () => {
    expect(isSalesTargetOutlet(ok(), 'c1')).toBe(true);
  });
  it('canonical tie-break: same createdAt, the row touched LAST (re-KYC in place) wins → out', () => {
    const later = new Date('2026-12-02T00:00:00Z');
    expect(isSalesTargetOutlet(ok({}, { kycSubmissions: [sub('APPROVED', t0, 'a'), sub('RE_KYC_REQUIRED', later, 'a')] }), 'c1')).toBe(false);
  });
  it('owner inactive / deleted / of another client → out', () => {
    expect(isSalesTargetOutlet(ok({}, { isActive: false }), 'c1')).toBe(false);
    expect(isSalesTargetOutlet(ok({}, { deletedAt: t0 }), 'c1')).toBe(false);
    expect(isSalesTargetOutlet(ok(), 'other')).toBe(false);
  });
  it('outlet inactive / soft-deleted / parked / no partner → out', () => {
    expect(isSalesTargetOutlet(ok({ isActive: false }), 'c1')).toBe(false);
    expect(isSalesTargetOutlet(ok({ deletedAt: t0 }), 'c1')).toBe(false);
    expect(isSalesTargetOutlet(ok({ kycIntent: 'PARKED' }), 'c1')).toBe(false);
    expect(isSalesTargetOutlet(ok({ partner: null }), 'c1')).toBe(false);
  });
  it('admin re-KYC field flags do NOT exclude (canonical payability ignores them — ₹ matches what is paid)', () => {
    expect(isSalesTargetOutlet({ ...ok(), reKycFlags: { fields: ['PAN'] } } as any, 'c1')).toBe(true);
  });
});
