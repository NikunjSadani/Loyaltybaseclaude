// Unit tests for ReportsService — ported reports domain.
// Covers tenant/clientId scoping on each source query + a builder's row-mapping
// (the visibility, tds, and engagement row shapes) and the json/xlsx switch.
// Run: npx jest src/reports/reports.service.spec.ts

import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { ReportsService, appInstalledCell } from './reports.service';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { ReportFormat } from './dto/reports.dto';
import { deriveKycStage } from '../common/kyc-rekyc.helper';
import * as XLSX from 'xlsx';
import { clearUserAreaCache } from './area/user-area';

const mockPrisma = {
  visibilityCapture: { findMany: jest.fn() },
  scheme: { findMany: jest.fn() },
  tdsRecord: { findMany: jest.fn() },
  payoutTransaction: { findMany: jest.fn() },
  user: { count: jest.fn(), findMany: jest.fn() },
  // findMany = active-day counts; groupBy = installed-app activity (the shared installed-users definition).
  userActivityDay: { findMany: jest.fn(), groupBy: jest.fn() },
  kycSubmission: { findMany: jest.fn() },
  outlet: { findMany: jest.fn() },
  // kycStatus reads clients.features.gifsyRejectFastTrack (Bajaj "Routing" column). Default: no flag → OFF.
  client: { findUnique: jest.fn() },
  kycStatusHistory: { findMany: jest.fn() },
  // Session Report: App Installed (pwa_install) + level-ID columns (user-area resolver's 4 tenant-wide reads).
  pwaInstall: { findMany: jest.fn() },
  salesHierarchyLevel: { findMany: jest.fn() },
  salesUser: { findMany: jest.fn() },
  salesUserAssignment: { findMany: jest.fn() },
  // Session Report: Outlet ID / Outlet Name (one tenant-wide channelPartner read — user-outlet-ids.helper).
  channelPartner: { findMany: jest.fn() },
};

// visibilityStatus is master-gated; default ON so the existing scoping tests run.
const mockTenant = {
  resolveVisibilityEnabled: jest.fn().mockResolvedValue(true),
};

const gifsy: JwtPayload = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'deoleo', phone: '', name: '' };

describe('ReportsService', () => {
  let service: ReportsService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
    // kycStatus always runs a tenant-scoped outlet.findMany for the outlet columns;
    // default to no outlets so tests that don't care about enrichment still work.
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    mockPrisma.pwaInstall.findMany.mockResolvedValue([]);
    mockPrisma.userActivityDay.groupBy.mockResolvedValue([]);
    mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([]);
    mockPrisma.salesUser.findMany.mockResolvedValue([]);
    mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
    mockPrisma.channelPartner.findMany.mockResolvedValue([]);
    clearUserAreaCache();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReportsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
      ],
    }).compile();
    service = module.get(ReportsService);
  });

  describe('visibilityStatus', () => {
    it('scopes the query to the caller clientId', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
      await service.visibilityStatus(gifsy, {});
      const where = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].where;
      expect(where).toEqual({ clientId: 'deoleo' });
    });

    it('403s a tenant MIS user when visibility is OFF — no capture read', async () => {
      mockTenant.resolveVisibilityEnabled.mockResolvedValue(false);
      const mis: JwtPayload = { sub: 'm1', role: 'MIS_USER', clientId: 'deoleo', phone: '', name: '' };
      await expect(service.visibilityStatus(mis, {})).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.visibilityCapture.findMany).not.toHaveBeenCalled();
    });

    it('maps a capture row into the report shape', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        {
          id: 'v1',
          outletCode: 'OUT-1',
          outletName: 'Acme Store',
          windowKey: '2026-01',
          status: 'APPROVED',
          captureLat: { toString: () => '12.34' },
          captureLng: { toString: () => '56.78' },
          geoFenceOk: true,
          createdAt: new Date('2026-01-15T10:00:00.000Z'),
          outlet: { name: 'Acme Store', city: 'Pune' },
          submittedBy: { employeeCode: 'E-1', user: { name: 'Rep One' } },
        },
      ]);
      const res = await service.visibilityStatus(gifsy, {});
      expect(res).toEqual({
        kind: 'json',
        data: {
          recordCount: 1,
          data: [
            {
              'S.No': 1,
              'Capture ID': 'v1',
              'Outlet Code': 'OUT-1',
              'Outlet Name': 'Acme Store',
              City: 'Pune',
              Window: '2026-01',
              Status: 'Approved', // plain words (2026-11-20)
              'Captured By': 'Rep One',
              Latitude: '12.34',
              Longitude: '56.78',
              'Geo-fence': 'ok',
              'Submitted On': '2026-01-15',
            },
          ],
        },
      });
    });

    // format=xlsx is the `visibility-status` export kind (exports/kinds/batch1/visibility-status.spec.ts).
  });

  describe('schemePerformance', () => {
    it('scopes to clientId, excludes soft-deleted, and applies date bounds', async () => {
      mockPrisma.scheme.findMany.mockResolvedValue([]);
      await service.schemePerformance(gifsy, { dateFrom: '2026-01-01', dateTo: '2026-03-31' });
      const where = mockPrisma.scheme.findMany.mock.calls[0][0].where;
      expect(where.clientId).toBe('deoleo');
      expect(where.deletedAt).toBeNull();
      expect(where.startDate).toEqual({ gte: new Date('2026-01-01') });
      expect(where.endDate).toEqual({ lte: new Date('2026-03-31') });
    });
  });

  describe('tds', () => {
    it('scopes via payoutTransaction.batch.clientId and aggregates by PAN', async () => {
      mockPrisma.tdsRecord.findMany.mockResolvedValue([
        { panNumber: 'ABCDE1234F', partnerId: 'pa1', tdsPaise: 1000, tdsRate: 0.1, assessmentYear: '2025-26', quarterPeriod: 'Q1', createdAt: new Date('2026-02-01T00:00:00.000Z') },
        { panNumber: 'ABCDE1234F', partnerId: 'pa1', tdsPaise: 500, tdsRate: 0.1, assessmentYear: '2025-26', quarterPeriod: 'Q1', createdAt: new Date('2026-02-02T00:00:00.000Z') },
      ]);
      const res = await service.tds(gifsy, {});
      const where = mockPrisma.tdsRecord.findMany.mock.calls[0][0].where;
      expect(where).toEqual({ payoutTransaction: { batch: { clientId: 'deoleo' } } });
      expect(res.kind).toBe('json');
      if (res.kind === 'json') {
        const data = res.data as { panSummary: unknown[] };
        expect(data.panSummary).toEqual([
          { PAN: 'ABCDE1234F', 'Transaction Count': 2, 'Total TDS (₹)': '15.00' },
        ]);
      }
    });

    it('adds an assessmentYear filter when fy is supplied', async () => {
      mockPrisma.tdsRecord.findMany.mockResolvedValue([]);
      await service.tds(gifsy, { fy: '2024-25' });
      const where = mockPrisma.tdsRecord.findMany.mock.calls[0][0].where;
      expect(where.assessmentYear).toBe('2024-25');
    });
  });

  describe('payoutLiability', () => {
    it('filters PENDING transactions scoped by batch.clientId and sums liability', async () => {
      mockPrisma.payoutTransaction.findMany.mockResolvedValue([
        { amountPaise: 10000, payoutMode: 'UPI', status: 'PENDING', createdAt: new Date('2026-01-10T00:00:00.000Z'), partner: { businessName: 'Acme' }, batch: { batchCode: 'B1' } },
      ]);
      const res = await service.payoutLiability(gifsy, {});
      const where = mockPrisma.payoutTransaction.findMany.mock.calls[0][0].where;
      expect(where).toEqual({ status: 'PENDING', batch: { clientId: 'deoleo' } });
      expect(res.kind).toBe('json');
      if (res.kind === 'json') {
        expect((res.data as { totalLiability: number }).totalLiability).toBe(100);
      }
    });
  });

  describe('sessionReport', () => {
    /** Current IST month as 'YYYY-MM' (fixed UTC+5:30), computed the same way as the service. */
    const currentIstYm = (): string => {
      const d = new Date(Date.now() + (5 * 60 + 30) * 60 * 1000);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    };

    it('scopes the user query to the caller clientId and excludes soft-deleted + deactivated logins', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      // No tenant users → activity query must be skipped entirely.
      await service.sessionReport(gifsy, {});
      const where = mockPrisma.user.findMany.mock.calls[0][0].where;
      expect(where).toEqual({ clientId: 'deoleo', deletedAt: null, status: { not: 'INACTIVE' } });
      expect(mockPrisma.userActivityDay.findMany).not.toHaveBeenCalled();
    });

    // ── Deactivated logins hidden (owner 2026-12-24, ALL tenants incl. Deoleo) ──────────────────────────────────
    describe('deactivated logins (status INACTIVE) are not listed', () => {
      const statusUsers = [
        { id: 'ua', name: 'Active Ann', phone: '9000000001', role: 'XSR', status: 'ACTIVE', lastLoginAt: null },
        { id: 'ui', name: 'Inactive Ian', phone: '9000000002', role: 'XSR', status: 'INACTIVE', lastLoginAt: null },
        { id: 'us', name: 'Suspended Sue', phone: '9000000003', role: 'SO', status: 'SUSPENDED', lastLoginAt: null },
        { id: 'up', name: 'Pending Pat', phone: '9000000004', role: 'ISR', status: 'PENDING_VERIFICATION', lastLoginAt: null },
      ];
      /** Emulates Postgres applying the where: status { not } on a NON-NULL enum. */
      const applyWhere = (args: { where: { status?: { not?: string } } }) =>
        Promise.resolve(statusUsers.filter((u) => u.status !== args.where.status?.not));

      it('JSON: ACTIVE, SUSPENDED and PENDING_VERIFICATION kept; INACTIVE dropped (and its activity never read)', async () => {
        mockPrisma.user.findMany.mockImplementation(applyWhere);
        mockPrisma.userActivityDay.findMany.mockResolvedValue([]);
        const res = await service.sessionReport(gifsy, {});
        expect(res.kind).toBe('json');
        if (res.kind === 'json') {
          const ids = (res.data as { rows: { userId: string }[] }).rows.map((r) => r.userId);
          expect(ids).toEqual(['ua', 'us', 'up']);
        }
        expect(mockPrisma.userActivityDay.findMany.mock.calls[0][0].where.userId).toEqual({ in: ['ua', 'us', 'up'] });
      });

      it('Excel: the same 3 logins (consistent with screen) + an About-sheet note saying deactivated logins are not listed', async () => {
        mockPrisma.user.findMany.mockImplementation(applyWhere);
        mockPrisma.userActivityDay.findMany.mockResolvedValue([]);
        const res = await service.sessionReport(gifsy, { format: ReportFormat.XLSX });
        expect(res.kind).toBe('xlsx');
        if (res.kind === 'xlsx') {
          const wb = XLSX.read(res.buffer, { type: 'buffer' });
          const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['Session Report']);
          expect(rows.map((r) => r.Name)).toEqual(['Active Ann', 'Suspended Sue', 'Pending Pat']);
          const about = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets['About']);
          expect(about).toContainEqual({ 'About this report': 'Logins listed', Notes: 'Deactivated logins are not listed.' });
        }
      });
    });

    it('produces a 13-month window oldest→newest with the current IST month last', async () => {
      mockPrisma.user.findMany.mockResolvedValue([]);
      const res = await service.sessionReport(gifsy, {});
      expect(res.kind).toBe('json');
      if (res.kind === 'json') {
        const data = res.data as { months: { ym: string; label: string }[]; timezone: string };
        expect(data.timezone).toBe('Asia/Kolkata');
        expect(data.months).toHaveLength(13);
        // Strictly increasing 'YYYY-MM' ⇒ oldest→newest ordering.
        const yms = data.months.map((m) => m.ym);
        const sorted = [...yms].sort();
        expect(yms).toEqual(sorted);
        // Last bucket = current IST month; label uses the hardcoded 3-letter month.
        expect(yms[yms.length - 1]).toBe(currentIstYm());
        expect(data.months[12].label).toMatch(/^[A-Z][a-z]{2} \d{4}$/);
      }
    });

    it('scopes activity by tenant userIds (not clientId) and counts active days per month', async () => {
      const cur = currentIstYm();
      mockPrisma.user.findMany.mockResolvedValue([
        { id: 'u1', name: 'Alice', phone: '900', role: 'XSR', lastLoginAt: new Date('2026-06-20T08:30:00.000Z') },
      ]);
      // Two days in the current month + one day in the prior month.
      const [y, m] = cur.split('-').map(Number);
      const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
      mockPrisma.userActivityDay.findMany.mockResolvedValue([
        { userId: 'u1', activityDate: new Date(`${cur}-01T00:00:00.000Z`) },
        { userId: 'u1', activityDate: new Date(`${cur}-02T00:00:00.000Z`) },
        { userId: 'u1', activityDate: new Date(`${prev}-15T00:00:00.000Z`) },
      ]);
      const res = await service.sessionReport(gifsy, {});
      // Activity scoped by userId IN, NOT by clientId.
      const actWhere = mockPrisma.userActivityDay.findMany.mock.calls[0][0].where;
      expect(actWhere.userId).toEqual({ in: ['u1'] });
      expect(actWhere.clientId).toBeUndefined();
      expect(actWhere.activityDate.gte).toBeInstanceOf(Date);
      expect(res.kind).toBe('json');
      if (res.kind === 'json') {
        const data = res.data as { rows: { activeDays: Record<string, number> }[] };
        expect(data.rows[0].activeDays[cur]).toBe(2);
        expect(data.rows[0].activeDays[prev]).toBe(1);
      }
    });

    it('shows an empty activeDays map for a user with no activity, and surfaces lastLoginAt', async () => {
      mockPrisma.user.findMany.mockResolvedValue([
        { id: 'u2', name: 'Bob', phone: '901', role: 'SO', lastLoginAt: new Date('2026-06-21T10:15:00.000Z') },
      ]);
      mockPrisma.userActivityDay.findMany.mockResolvedValue([]);
      const res = await service.sessionReport(gifsy, {});
      expect(res.kind).toBe('json');
      if (res.kind === 'json') {
        const data = res.data as { rows: { lastLoginAt: string | null; activeDays: Record<string, number> }[] };
        expect(data.rows[0].activeDays).toEqual({});
        expect(data.rows[0].lastLoginAt).toBe('2026-06-21T10:15:00.000Z');
      }
    });

    it('null lastLoginAt surfaces as null in JSON', async () => {
      mockPrisma.user.findMany.mockResolvedValue([
        { id: 'u3', name: 'Cara', phone: '902', role: 'ISR', lastLoginAt: null },
      ]);
      mockPrisma.userActivityDay.findMany.mockResolvedValue([]);
      const res = await service.sessionReport(gifsy, {});
      expect(res.kind).toBe('json');
      if (res.kind === 'json') {
        const data = res.data as { rows: { lastLoginAt: string | null }[] };
        expect(data.rows[0].lastLoginAt).toBeNull();
      }
    });

    it('returns an xlsx buffer with one month column per bucket when format=xlsx', async () => {
      mockPrisma.user.findMany.mockResolvedValue([
        { id: 'u4', name: 'Dan', phone: '903', role: 'XSR', lastLoginAt: null },
      ]);
      mockPrisma.userActivityDay.findMany.mockResolvedValue([]);
      const res = await service.sessionReport(gifsy, { format: ReportFormat.XLSX });
      expect(res.kind).toBe('xlsx');
      if (res.kind === 'xlsx') {
        expect(res.filename).toBe('session-report.xlsx');
        expect(Buffer.isBuffer(res.buffer)).toBe(true);
      }
    });

    // ── App Installed + level-ID columns (owner 2026-11-24, platform-wide) ──────────────────────────────────────
    describe('App Installed + level-ID columns', () => {
      const bajajAdmin: JwtPayload = { sub: 'a1', role: 'CLIENT_ADMIN', clientId: 'bajaj-co', phone: '', name: '' };
      const lvl = (code: string, level: number, name: string | null = code) => ({ code, name, level });
      const su = (id: string, userId: string, code: string, reportingToId: string | null, employeeCode: string) => ({
        id,
        userId,
        reportingToId,
        isActive: true,
        deletedAt: null,
        employeeCode,
        zone: null,
        hierarchyLevel: { code },
        user: { name: id, status: 'ACTIVE' },
      });
      const user = (id: string, role: string) => ({ id, name: id, phone: '9000000000', role, lastLoginAt: null });
      const outlet = (id: string, ownerUserId: string) => ({
        id,
        partnerId: `p-${id}`,
        parentId: null,
        isPrimary: true,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        zone: null,
        state: null,
        city: null,
        partner: { userId: ownerUserId },
        parent: null,
      });

      /** Bajaj-shaped tenant: ISR → SO → ASM → SM → ZH; a 2nd ISR/SO line under the same ASM. */
      const seedBajaj = () => {
        mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([
          lvl('ZH', 5),
          lvl('ISR', 1),
          lvl('ASM', 3),
          lvl('SO', 2),
          lvl('SM', 4),
        ]);
        mockPrisma.salesUser.findMany.mockResolvedValue([
          su('zh1', 'uZh', 'ZH', null, 'Z1'),
          su('sm1', 'uSm', 'SM', 'zh1', 'M1'),
          su('asm1', 'uAsm', 'ASM', 'sm1', 'A1'),
          su('so1', 'uSo', 'SO', 'asm1', 'S1'),
          su('isr1', 'uIsr', 'ISR', 'so1', 'I1'),
          su('so2', 'uSo2', 'SO', 'asm1', 'S2'),
          su('isr2', 'uIsr2', 'ISR', 'so2', 'I2'),
        ]);
        mockPrisma.outlet.findMany.mockResolvedValue([outlet('o1', 'uR1'), outlet('o2', 'uR2')]);
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
          { salesUserId: 'isr1', outletId: 'o1', partnerId: null },
          { salesUserId: 'isr1', outletId: 'o2', partnerId: null },
          { salesUserId: 'isr2', outletId: 'o2', partnerId: null },
        ]);
        mockPrisma.user.findMany.mockResolvedValue([
          user('uIsr', 'SALES_ISR'),
          user('uSo', 'SALES_SO'),
          user('uAsm', 'SALES_ASM'),
          user('uSm', 'SALES_STATE_HEAD'),
          user('uZh', 'SALES_HO'),
          user('uR1', 'SSS'),
          user('uR2', 'WHOLESALER'),
          user('uAdmin', 'CLIENT_ADMIN'),
        ]);
        mockPrisma.userActivityDay.findMany.mockResolvedValue([]);
        mockPrisma.pwaInstall.findMany.mockResolvedValue([
          { userId: 'uIsr', platform: 'IOS' },
          { userId: 'uIsr', platform: 'ANDROID' },
          { userId: 'uR1', platform: 'ANDROID' },
        ]);
      };

      type Row = { userId: string; appInstalled: boolean; appPlatforms: string[]; levelIds: string[] };
      const jsonOf = async (u: JwtPayload = bajajAdmin) => {
        const res = await service.sessionReport(u, {});
        if (res.kind !== 'json') throw new Error('expected json');
        const data = res.data as { idHeaders: string[]; rows: Row[] };
        return { ...data, byId: new Map(data.rows.map((r) => [r.userId, r])) };
      };

      it('App Installed: Yes with platforms (Android before iOS) from ONE tenant-wide pwa_install read; No otherwise', async () => {
        seedBajaj();
        const { byId } = await jsonOf();
        expect(byId.get('uIsr')).toMatchObject({ appInstalled: true, appPlatforms: ['Android', 'iOS'] });
        expect(byId.get('uR1')).toMatchObject({ appInstalled: true, appPlatforms: ['Android'] });
        expect(byId.get('uSo')).toMatchObject({ appInstalled: false, appPlatforms: [] });
        expect(mockPrisma.pwaInstall.findMany).toHaveBeenCalledTimes(1);
        // Same population as the App Adoption page (tenantInstallWhere): tenant-stamped AND the user's own tenant, not deleted.
        expect(mockPrisma.pwaInstall.findMany.mock.calls[0][0].where).toEqual({
          clientId: 'bajaj-co',
          user: { clientId: 'bajaj-co', deletedAt: null },
        });
        // …unioned with installed-app activity: ONE grouped aggregate, same tenant-membership rule, appUsed only.
        expect(mockPrisma.userActivityDay.groupBy).toHaveBeenCalledTimes(1);
        expect(mockPrisma.userActivityDay.groupBy.mock.calls[0][0].where).toEqual({
          clientId: 'bajaj-co',
          appUsed: true,
          user: { clientId: 'bajaj-co', deletedAt: null },
        });
      });

      it('App Installed: a user seen only using the installed app (no install row) is "Yes" with no platform; counted once with both', async () => {
        seedBajaj();
        const at = new Date(Date.now() - 2 * 86_400_000);
        // The fake honours the where: only appUsed rows of this tenant's own, non-deleted users come back.
        const tenantUsers = new Set(['uIsr', 'uSo', 'uAsm', 'uSm', 'uZh', 'uR1', 'uR2', 'uAdmin']);
        const days = [
          { userId: 'uSo', clientId: 'bajaj-co', appUsed: true }, // activity only → Yes (no platform)
          { userId: 'uIsr', clientId: 'bajaj-co', appUsed: true }, // both sources → once, platforms kept
          { userId: 'uAsm', clientId: 'bajaj-co', appUsed: false }, // browser only → No
          { userId: 'uZh', clientId: 'other-co', appUsed: true }, // stamped with another tenant → No
          { userId: 'uOther', clientId: 'bajaj-co', appUsed: true }, // not this tenant's user → never a row
        ];
        mockPrisma.userActivityDay.groupBy.mockImplementation(
          async ({ where }: { where: { clientId: string; appUsed: boolean } }) =>
            days
              .filter((d) => d.clientId === where.clientId && d.appUsed === where.appUsed && tenantUsers.has(d.userId))
              .map((d) => ({ userId: d.userId, _min: { activityDate: at }, _max: { activityDate: at } })),
        );
        const { byId, rows } = await jsonOf();
        expect(byId.get('uSo')).toMatchObject({ appInstalled: true, appPlatforms: [] });
        expect(byId.get('uIsr')).toMatchObject({ appInstalled: true, appPlatforms: ['Android', 'iOS'] });
        expect(rows.filter((r) => r.userId === 'uIsr')).toHaveLength(1);
        expect(byId.get('uAsm')).toMatchObject({ appInstalled: false });
        expect(byId.get('uZh')).toMatchObject({ appInstalled: false });
        expect(byId.has('uOther')).toBe(false);

        const res = await service.sessionReport(bajajAdmin, { format: ReportFormat.XLSX });
        if (res.kind !== 'xlsx') throw new Error('expected xlsx');
        const wb = XLSX.read(res.buffer, { type: 'buffer' });
        const aoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['Session Report'], { header: 1, defval: '' });
        expect((aoa.find((r) => r[1] === 'uSo') as unknown[])[6]).toBe('Yes');
        expect((aoa.find((r) => r[1] === 'uAsm') as unknown[])[6]).toBe('No');
        const about = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['About'], { header: 1, defval: '' }) as string[][];
        const note = about.find((r) => r[0] === 'App Installed')![1];
        expect(note).toMatch(/"Yes" \(no platform\)/);
        expect(note).toMatch(/seen by the server opening the installed app/);
        // Same RULE as the App Adoption page — not the same count (this report lists no deactivated logins).
        expect(note).toMatch(/the same rule as "Installed to home screen"/);
        expect(note).toMatch(/deactivated logins are not listed in this report/);
      });

      it('appInstalledCell wording', () => {
        expect(appInstalledCell(['Android', 'iOS'])).toBe('Yes — Android, iOS');
        expect(appInstalledCell([], true)).toBe('Yes');
        expect(appInstalledCell([])).toBe('No');
        expect(appInstalledCell([], false)).toBe('No');
      });

      it('level-ID headers = the tenant level names ranked 1..5 + " ID" (Bajaj ISR/SO/ASM/SM/ZH)', async () => {
        seedBajaj();
        const { idHeaders } = await jsonOf();
        expect(idHeaders).toEqual(['ISR ID', 'SO ID', 'ASM ID', 'SM ID', 'ZH ID']);
      });

      it('sales user at each level: own code at own level + codes above, blank below', async () => {
        seedBajaj();
        const { byId } = await jsonOf();
        expect(byId.get('uIsr')!.levelIds).toEqual(['I1', 'S1', 'A1', 'M1', 'Z1']);
        expect(byId.get('uSo')!.levelIds).toEqual(['', 'S1', 'A1', 'M1', 'Z1']);
        expect(byId.get('uAsm')!.levelIds).toEqual(['', '', 'A1', 'M1', 'Z1']);
        expect(byId.get('uSm')!.levelIds).toEqual(['', '', '', 'M1', 'Z1']);
        expect(byId.get('uZh')!.levelIds).toEqual(['', '', '', '', 'Z1']);
      });

      it('retailer with one rep = that rep chain; with two reps = aligned chains joined " | "; admin blank', async () => {
        seedBajaj();
        const { byId } = await jsonOf();
        expect(byId.get('uR1')!.levelIds).toEqual(['I1', 'S1', 'A1', 'M1', 'Z1']);
        expect(byId.get('uR2')!.levelIds).toEqual(['I1 | I2', 'S1 | S2', 'A1 | A1', 'M1 | M1', 'Z1 | Z1']);
        expect(byId.get('uAdmin')!.levelIds).toEqual(['', '', '', '', '']);
        expect(byId.get('uAdmin')!.appInstalled).toBe(false);
      });

      it('Deoleo level names (XSR/SO/ASM/RSM/ZNM) drive the headers', async () => {
        mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([
          lvl('XSR', 1),
          lvl('SO', 2),
          lvl('ASM', 3),
          lvl('RSM', 4),
          lvl('ZNM', 5),
        ]);
        mockPrisma.user.findMany.mockResolvedValue([user('uX', 'SALES_ISR')]);
        mockPrisma.salesUser.findMany.mockResolvedValue([su('x1', 'uX', 'XSR', null, 'X9')]);
        mockPrisma.userActivityDay.findMany.mockResolvedValue([]);
        const { idHeaders, byId } = await jsonOf(gifsy);
        expect(idHeaders).toEqual(['XSR ID', 'SO ID', 'ASM ID', 'RSM ID', 'ZNM ID']);
        expect(byId.get('uX')!.levelIds).toEqual(['X9', 'Not set', 'Not set', 'Not set', 'Not set']);
      });

      it('hierarchy is read once per REQUEST (4 tenant-wide reads, not per row) and fresh each time — matches the installed-users Excel', async () => {
        seedBajaj();
        await jsonOf();
        await jsonOf();
        // Fresh per request (no 60 s cache): right after a hierarchy upload this report and the App Adoption
        // installed-users Excel (which also reads fresh) must never disagree. Still one read per table per request.
        expect(mockPrisma.salesUser.findMany).toHaveBeenCalledTimes(2);
        expect(mockPrisma.salesHierarchyLevel.findMany).toHaveBeenCalledTimes(2);
        expect(mockPrisma.salesUserAssignment.findMany).toHaveBeenCalledTimes(2);
        expect(mockPrisma.salesHierarchyLevel.findMany.mock.calls[0][0].where).toEqual({ clientId: 'bajaj-co' });
      });

      it('Excel: App Installed + 5 ID columns between Role and Last Login, cells match, plus an About sheet', async () => {
        seedBajaj();
        const res = await service.sessionReport(bajajAdmin, { format: ReportFormat.XLSX });
        if (res.kind !== 'xlsx') throw new Error('expected xlsx');
        const wb = XLSX.read(res.buffer, { type: 'buffer' });
        expect(wb.SheetNames).toEqual(['Session Report', 'About']);
        const aoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['Session Report'], { header: 1, defval: '' });
        const header = aoa[0] as string[];
        expect(header.slice(0, 13)).toEqual([
          'S.No', 'Name', 'Mobile', 'Outlet ID', 'Outlet Name', 'Role', 'App Installed',
          'ISR ID', 'SO ID', 'ASM ID', 'SM ID', 'ZH ID', 'Last Login',
        ]);
        expect(header).toHaveLength(13 + 13);
        const rowOf = (name: string) => aoa.find((r) => r[1] === name) as unknown[];
        expect(rowOf('uIsr').slice(6, 12)).toEqual(['Yes — Android, iOS', 'I1', 'S1', 'A1', 'M1', 'Z1']);
        expect(rowOf('uR2').slice(6, 12)).toEqual(['No', 'I1 | I2', 'S1 | S2', 'A1 | A1', 'M1 | M1', 'Z1 | Z1']);
        expect(rowOf('uAdmin').slice(6, 12)).toEqual(['No', '', '', '', '', '']);
        const about = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['About'], { header: 1, defval: '' }) as string[][];
        const labels = about.map((r) => r[0]);
        expect(labels).toEqual(expect.arrayContaining([
          'App Installed',
          'ISR ID · SO ID · ASM ID · SM ID · ZH ID',
          'Level IDs — sales users',
          'Level IDs — retailers / wholesalers',
          'Level IDs — admin / Gifsy / vendor',
        ]));
        const idWhat = about.find((r) => r[0] === 'ISR ID · SO ID · ASM ID · SM ID · ZH ID')![1];
        expect(idWhat).toMatch(/^Level ID columns \(ISR ID · SO ID · ASM ID · SM ID · ZH ID\): employee codes only/);
      });

      it('a caller with no tenant: no install / hierarchy reads, columns empty', async () => {
        mockPrisma.user.findMany.mockResolvedValue([user('u1', 'CLIENT_ADMIN')]);
        mockPrisma.userActivityDay.findMany.mockResolvedValue([]);
        const { idHeaders, rows } = await jsonOf({ ...gifsy, clientId: '' });
        expect(idHeaders).toEqual([]);
        expect(rows[0]).toMatchObject({ appInstalled: false, levelIds: [] });
        expect(mockPrisma.pwaInstall.findMany).not.toHaveBeenCalled();
        expect(mockPrisma.userActivityDay.groupBy).not.toHaveBeenCalled();
        expect(mockPrisma.salesUser.findMany).not.toHaveBeenCalled();
        expect(mockPrisma.channelPartner.findMany).not.toHaveBeenCalled();
        expect(rows[0]).toMatchObject({ outletIds: '', outletNames: '' });
      });
    });

    // ── Outlet ID / Outlet Name (owner 2026-12-23, all tenants) ─────────────────────────────────────────────────
    describe('Outlet ID / Outlet Name columns', () => {
      const T = 'bajaj-co';
      const admin: JwtPayload = { sub: 'a1', role: 'CLIENT_ADMIN', clientId: T, phone: '', name: '' };
      // Relative to now — never a hardcoded date.
      const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
      const usr = (id: string, role: string, phone: string) => ({ id, name: id, phone, role, lastLoginAt: daysAgo(1) });
      const ol = (code: string, name: string, clientId = T, isActive = true) => ({ outletCode: code, name, clientId, isActive });
      type Row = { userId: string; outletIds: string; outletNames: string };

      /** Rows as the DB returns them (partner order + outlet order already applied by the asserted orderBy). */
      const seed = () => {
        mockPrisma.user.findMany.mockResolvedValue([
          usr('uSingle', 'SSS', '9000000001'),
          usr('uMulti', 'WHOLESALER', '9830011252'),
          usr('uStaff', 'SALES_ISR', '9000000003'),
          usr('uAdmin', 'CLIENT_ADMIN', '9000000004'),
        ]);
        mockPrisma.userActivityDay.findMany.mockResolvedValue([]);
        mockPrisma.channelPartner.findMany.mockResolvedValue([
          // single-outlet login
          { userId: 'uSingle', groupId: null, phone: '9000000001', clientId: T, outlets: [ol('BJ10023', 'Shree Traders')] },
          // multi-outlet login: 2 own outlets (one inactive — own outlets count while live) + group g1
          {
            userId: 'uMulti', groupId: 'g1', phone: '9830011252', clientId: T,
            outlets: [ol('BJ20001', 'Multi Mart Main'), ol('BJ20002', 'Multi Mart Annex', T, false)],
          },
          // login-less siblings of g1: same phone → operable (only ACTIVE outlets); other phone → not
          { userId: null, groupId: 'g1', phone: '+919830011252', clientId: T, outlets: [ol('BJ20101', 'Multi Mart East, Pune'), ol('BJ20102', 'Closed', T, false)] },
          { userId: null, groupId: 'g1', phone: '9111111111', clientId: T, outlets: [ol('BJ20201', 'Someone Else')] },
          // ANOTHER tenant's partner + an outlet of another tenant (must never appear even if returned)
          { userId: 'uSingle', groupId: null, phone: '9000000001', clientId: 'deoleo', outlets: [ol('DE00001', 'Deoleo Store', 'deoleo')] },
          { userId: null, groupId: 'g1', phone: '9830011252', clientId: 'deoleo', outlets: [ol('DE00002', 'Deoleo Sibling', 'deoleo')] },
        ]);
      };
      const jsonOf = async () => {
        const res = await service.sessionReport(admin, {});
        if (res.kind !== 'json') throw new Error('expected json');
        const rows = (res.data as { rows: Row[] }).rows;
        return new Map(rows.map((r) => [r.userId, r]));
      };

      it('single-outlet login: its outlet code + outlet name', async () => {
        seed();
        const byId = await jsonOf();
        expect(byId.get('uSingle')).toMatchObject({ outletIds: 'BJ10023', outletNames: 'Shree Traders' });
      });

      it('multi-outlet login: ALL operable outlets "; "-joined, own (primary first) then group siblings, same order in both columns', async () => {
        seed();
        const byId = await jsonOf();
        const r = byId.get('uMulti')!;
        expect(r.outletIds).toBe('BJ20001; BJ20002; BJ20101');
        // A name containing a comma ("Multi Mart East, Pune") stays ONE entry — the columns stay aligned.
        expect(r.outletNames).toBe('Multi Mart Main; Multi Mart Annex; Multi Mart East, Pune');
        const ids = r.outletIds.split('; ');
        const names = r.outletNames.split('; ');
        expect(names).toHaveLength(ids.length);
        expect(names[ids.indexOf('BJ20101')]).toBe('Multi Mart East, Pune');
      });

      it('staff / admin logins: both blank', async () => {
        seed();
        const byId = await jsonOf();
        expect(byId.get('uStaff')).toMatchObject({ outletIds: '', outletNames: '' });
        expect(byId.get('uAdmin')).toMatchObject({ outletIds: '', outletNames: '' });
      });

      // ── audit B F7 / F8 ──────────────────────────────────────────────────────────────────────────────────────
      /** A focused fixture: the given users + the channelPartner rows the (tenant-pinned) DB read returns. */
      const seedWith = (users: ReturnType<typeof usr>[], partners: unknown[]) => {
        mockPrisma.user.findMany.mockResolvedValue(users);
        mockPrisma.userActivityDay.findMany.mockResolvedValue([]);
        mockPrisma.channelPartner.findMany.mockResolvedValue(partners);
      };

      it('a ";" inside an outlet NAME is shown as "," — the Nth name still lines up with the Nth ID', async () => {
        seedWith(
          [usr('uSemi', 'WHOLESALER', '9822222222')],
          [{
            userId: 'uSemi', groupId: null, phone: '9822222222', clientId: T,
            outlets: [ol('BJ30001', 'Shree Traders; Pune'), ol('BJ30002', 'Annex ;Kothrud ; West'), ol('BJ30003', 'Plain')],
          }],
        );
        const r = (await jsonOf()).get('uSemi')!;
        expect(r.outletIds).toBe('BJ30001; BJ30002; BJ30003');
        expect(r.outletNames).toBe('Shree Traders, Pune; Annex, Kothrud, West; Plain');
        expect(r.outletNames.split('; ')).toHaveLength(r.outletIds.split('; ').length);
        expect(r.outletNames.split('; ')[1]).toBe('Annex, Kothrud, West');
      });

      it('an INACTIVE sibling outlet is excluded (own inactive outlets still count while live)', async () => {
        seedWith(
          [usr('uG', 'SSS', '9833333333')],
          [
            { userId: 'uG', groupId: 'g7', phone: '9833333333', clientId: T, outlets: [ol('BJ40001', 'Own Active'), ol('BJ40002', 'Own Inactive', T, false)] },
            { userId: null, groupId: 'g7', phone: '9833333333', clientId: T, outlets: [ol('BJ40101', 'Sib Active'), ol('BJ40102', 'Sib Inactive', T, false)] },
          ],
        );
        const r = (await jsonOf()).get('uG')!;
        expect(r.outletIds).toBe('BJ40001; BJ40002; BJ40101');
        expect(r.outletIds).not.toMatch(/BJ40102/);
        expect(r.outletNames).not.toMatch(/Sib Inactive/);
      });

      it('a login with operable siblings but NO own outlet lists the siblings\' active outlets', async () => {
        seedWith(
          [usr('uNoOwn', 'SSS', '9844444444')],
          [
            { userId: 'uNoOwn', groupId: 'g8', phone: '9844444444', clientId: T, outlets: [] },
            { userId: null, groupId: 'g8', phone: '+919844444444', clientId: T, outlets: [ol('BJ50101', 'Sibling One')] },
            { userId: null, groupId: 'g8', phone: '9844444444', clientId: T, outlets: [ol('BJ50201', 'Sibling Two')] },
          ],
        );
        expect((await jsonOf()).get('uNoOwn')).toMatchObject({ outletIds: 'BJ50101; BJ50201', outletNames: 'Sibling One; Sibling Two' });
      });

      it('a PARENT (group-owner) login is blank — parents are excluded by the read (isParent: false), never listed', async () => {
        // The DB read excludes isParent partners, so a parent's row never comes back → its login has no outlets.
        seedWith([usr('uParent', 'WHOLESALER', '9855555555'), usr('uChild', 'SSS', '9855555555')], [
          { userId: 'uChild', groupId: 'g9', phone: '9855555555', clientId: T, outlets: [ol('BJ60001', 'Child Store')] },
        ]);
        const byId = await jsonOf();
        expect(mockPrisma.channelPartner.findMany.mock.calls[0][0].where).toMatchObject({ isParent: false, deletedAt: null });
        expect(byId.get('uParent')).toMatchObject({ outletIds: '', outletNames: '' });
        expect(byId.get('uChild')).toMatchObject({ outletIds: 'BJ60001' });
      });

      it('a SOFT-DELETED user\'s partner is ignored — the user is not in the report and its outlets never leak onto another row', async () => {
        // The users read is deletedAt:null, so 'uGone' is absent; its partner row may still come back from the
        // tenant-wide partner read and must be dropped (no row for it, nothing attached to anyone else).
        seedWith([usr('uLive', 'SSS', '9866666666')], [
          { userId: 'uLive', groupId: null, phone: '9866666666', clientId: T, outlets: [ol('BJ70001', 'Live Store')] },
          { userId: 'uGone', groupId: null, phone: '9877777777', clientId: T, outlets: [ol('BJ79999', 'Gone Store')] },
        ]);
        const byId = await jsonOf();
        expect(mockPrisma.user.findMany.mock.calls[0][0].where).toMatchObject({ clientId: T, deletedAt: null });
        expect(byId.has('uGone')).toBe(false);
        expect(byId.get('uLive')).toMatchObject({ outletIds: 'BJ70001', outletNames: 'Live Store' });
        const all = [...byId.values()].map((r) => `${r.outletIds} ${r.outletNames}`).join(' ');
        expect(all).not.toMatch(/BJ79999|Gone Store/);
      });

      it('tenant isolation: ONE tenant-pinned read; another tenant\'s partner / outlet never appears', async () => {
        seed();
        const byId = await jsonOf();
        expect(mockPrisma.channelPartner.findMany).toHaveBeenCalledTimes(1); // never per row
        const args = mockPrisma.channelPartner.findMany.mock.calls[0][0];
        expect(args.where).toEqual({
          clientId: T, deletedAt: null, isParent: false,
          OR: [{ userId: { not: null } }, { userId: null, groupId: { not: null } }],
        });
        expect(args.where.userId).toBeUndefined(); // no 10k-element IN list
        expect(args.select.outlets.where).toEqual({ clientId: T, deletedAt: null });
        expect(args.select.outlets.orderBy).toEqual([{ isPrimary: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }]);
        expect(args.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
        const all = [...byId.values()].map((r) => `${r.outletIds} ${r.outletNames}`).join(' ');
        expect(all).not.toMatch(/DE0000|Deoleo/);
        expect(all).not.toMatch(/BJ20201|BJ20102/); // other-phone sibling + inactive sibling outlet
      });

      it('Excel: Outlet ID + Outlet Name right after Mobile, cells match, About row present', async () => {
        seed();
        const res = await service.sessionReport(admin, { format: ReportFormat.XLSX });
        if (res.kind !== 'xlsx') throw new Error('expected xlsx');
        const wb = XLSX.read(res.buffer, { type: 'buffer' });
        const aoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['Session Report'], { header: 1, defval: '' });
        expect((aoa[0] as string[]).slice(0, 7)).toEqual(['S.No', 'Name', 'Mobile', 'Outlet ID', 'Outlet Name', 'Role', 'App Installed']);
        const rowOf = (name: string) => aoa.find((r) => r[1] === name) as unknown[];
        expect(rowOf('uMulti').slice(3, 5)).toEqual(['BJ20001; BJ20002; BJ20101', 'Multi Mart Main; Multi Mart Annex; Multi Mart East, Pune']);
        expect(rowOf('uSingle').slice(3, 5)).toEqual(['BJ10023', 'Shree Traders']);
        expect(rowOf('uStaff').slice(3, 5)).toEqual(['', '']);
        const about = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['About'], { header: 1, defval: '' }) as string[][];
        expect(about.map((r) => r[0])).toContain('Outlet ID / Outlet Name');
      });

      it('a tenant level named "Outlet" never collides with the Outlet ID column', async () => {
        seed();
        mockPrisma.salesHierarchyLevel.findMany.mockResolvedValue([{ code: 'OUT', name: 'Outlet', level: 1 }]);
        const res = await service.sessionReport(admin, {});
        if (res.kind !== 'json') throw new Error('expected json');
        expect((res.data as { idHeaders: string[] }).idHeaders).toEqual(['Outlet ID (OUT)']);
      });
    });
  });

  describe('kycStatus (outlet-driven full snapshot)', () => {
    // Build a tenant outlet row in the shape the outlet-driven report selects. `sub` (when
    // given) becomes the owner partner's single latest submission.
    const outletRow = (
      over: Partial<{
        zone: string | null;
        outletCode: string | null;
        name: string | null;
        programName: string | null;
        deactivatedAt: Date | null;
        kycIntent: string | null;
        partner: unknown;
      }> = {},
      sub?: {
        status: string;
        submittedAt: Date | null;
        createdAt: Date;
        id?: string;
        rejectionReason?: string | null;
        reviewerNotes?: string | null;
        reviewedAt?: Date | null;
        statusHistory?: {
          createdAt: Date;
          changedByUserId: string | null;
          fromStatus: string | null;
        }[];
      },
    ) => ({
      zone: 'West',
      outletCode: 'OUT-1',
      name: 'Acme Store',
      programName: 'Gold',
      deactivatedAt: null,
      kycIntent: null,
      partner: {
        ownerName: 'Owner One',
        phone: '900',
        businessName: 'Acme',
        panNumber: 'ABCDE1234F',
        kycSubmissions: sub ? [sub] : [],
      },
      ...over,
    });

    const rowsOf = (res: Awaited<ReturnType<ReportsService['kycStatus']>>) => {
      if (res.kind !== 'json') throw new Error('expected json');
      return (res.data as { data: Record<string, unknown>[] }).data;
    };

    it('drives off outlet.findMany, tenant-scoped + non-deleted (no kycSubmission query)', async () => {
      await service.kycStatus(gifsy, {});
      const where = mockPrisma.outlet.findMany.mock.calls[0][0].where;
      expect(where).toEqual({ clientId: 'deoleo', deletedAt: null });
      // The report no longer queries KycSubmission directly (a foreign-tenant outlet can
      // never appear because the outlet query itself is tenant-scoped above).
      expect(mockPrisma.kycSubmission.findMany).not.toHaveBeenCalled();
    });

    it('a never-submitted outlet appears with status "Not Started" and blank Last Submitted On', async () => {
      mockPrisma.outlet.findMany.mockResolvedValue([outletRow()]);
      const rows = rowsOf(await service.kycStatus(gifsy, {}));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        'S.No': 1,
        'Outlet ID': 'OUT-1',
        'Outlet Name': 'Acme Store',
        Zone: 'West',
        'Program Name': 'Gold',
        'Business Name': 'Acme',
        'Owner/User Name': 'Owner One',
        Mobile: '900',
        PAN: 'ABCDE1234F',
        Status: 'Not Started',
        'Last Submitted On': '',
        // The 5 rejection-detail columns are blank for any non-rejected row.
        'Rejected Stage': '',
        'Rejected By': '',
        'Rejection Reason': '',
        'Reviewer Notes': '',
        'Rejected On': '',
      });
    });

    it('gifsyRejectFastTrack tenant: each row gains "Routing" (label for a fast-tracked latest submission)', async () => {
      mockPrisma.client.findUnique.mockResolvedValueOnce({ features: { gifsyRejectFastTrack: true } });
      mockPrisma.outlet.findMany.mockResolvedValue([
        outletRow({}, { id: 'sub-ft', status: 'PENDING_GIFSY', submittedAt: new Date(), createdAt: new Date() } as never),
      ]);
      mockPrisma.kycStatusHistory.findMany.mockResolvedValueOnce([
        {
          kycSubmissionId: 'sub-ft', fromStatus: 'DRAFT', toStatus: 'PENDING_GIFSY', createdAt: new Date(),
          metadata: { fastTrack: 'GIFSY_REJECT_RESUBMISSION', previousSubmissionId: 'sub-0', previousRejectedAt: new Date().toISOString() },
        },
      ]);
      const rows = rowsOf(await service.kycStatus({ ...gifsy, clientId: 'bajaj' }, {}));
      expect(rows[0].Routing).toBe('Direct to GIFSY (resubmitted after GIFSY rejection)');
      expect(mockPrisma.client.findUnique.mock.calls[0][0].where).toEqual({ id: 'bajaj' });
    });

    it('an approved outlet shows Approved with Last Submitted On set', async () => {
      mockPrisma.outlet.findMany.mockResolvedValue([
        outletRow({}, {
          status: 'APPROVED',
          submittedAt: new Date('2026-02-01T00:00:00.000Z'),
          createdAt: new Date('2026-01-20T00:00:00.000Z'),
        }),
      ]);
      const rows = rowsOf(await service.kycStatus(gifsy, {}));
      expect(rows[0].Status).toBe('Approved');
      expect(rows[0]['Last Submitted On']).toBe('2026-02-01');
    });

    it('falls back to the submission createdAt for Last Submitted On when submittedAt is null (DRAFT)', async () => {
      mockPrisma.outlet.findMany.mockResolvedValue([
        outletRow({}, {
          status: 'DRAFT',
          submittedAt: null,
          createdAt: new Date('2026-03-05T00:00:00.000Z'),
        }),
      ]);
      const rows = rowsOf(await service.kycStatus(gifsy, {}));
      expect(rows[0].Status).toBe('In Progress');
      expect(rows[0]['Last Submitted On']).toBe('2026-03-05');
    });

    it('a NOT_INTERESTED outlet shows its state (overlay wins over any submission)', async () => {
      mockPrisma.outlet.findMany.mockResolvedValue([
        outletRow({ kycIntent: 'NOT_INTERESTED' }),
      ]);
      const rows = rowsOf(await service.kycStatus(gifsy, {}));
      expect(rows[0].Status).toBe('Not Interested');
    });

    it('a deactivated outlet shows Deactivated even with an APPROVED submission', async () => {
      mockPrisma.outlet.findMany.mockResolvedValue([
        outletRow({ deactivatedAt: new Date('2026-02-10T00:00:00.000Z') }, {
          status: 'APPROVED',
          submittedAt: new Date('2026-02-01T00:00:00.000Z'),
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
        }),
      ]);
      const rows = rowsOf(await service.kycStatus(gifsy, {}));
      expect(rows[0].Status).toBe('Deactivated');
    });

    it('emits exactly one row per outlet with sequential S.No', async () => {
      mockPrisma.outlet.findMany.mockResolvedValue([
        outletRow({ outletCode: 'OUT-1' }),
        outletRow({ outletCode: 'OUT-2' }, {
          status: 'PENDING_GIFSY',
          submittedAt: new Date('2026-02-02T00:00:00.000Z'),
          createdAt: new Date('2026-02-02T00:00:00.000Z'),
        }),
        outletRow({ outletCode: 'OUT-3', kycIntent: 'PARKED' }),
      ]);
      const rows = rowsOf(await service.kycStatus(gifsy, {}));
      expect(rows).toHaveLength(3);
      expect(rows.map((r) => r['S.No'])).toEqual([1, 2, 3]);
      expect(rows.map((r) => r['Outlet ID'])).toEqual(['OUT-1', 'OUT-2', 'OUT-3']);
      expect(rows.map((r) => r.Status)).toEqual(['Not Started', 'Pending Gifsy', 'Parked']);
    });

    it('ignores dateFrom/dateTo — the row set is identical with or without a date range', async () => {
      const fixture = [
        outletRow({ outletCode: 'OUT-1' }),
        outletRow({ outletCode: 'OUT-2' }, {
          status: 'APPROVED',
          submittedAt: new Date('2020-01-01T00:00:00.000Z'),
          createdAt: new Date('2020-01-01T00:00:00.000Z'),
        }),
      ];
      mockPrisma.outlet.findMany.mockResolvedValue(fixture);
      const noRange = rowsOf(await service.kycStatus(gifsy, {}));
      mockPrisma.outlet.findMany.mockResolvedValue(fixture);
      const withRange = rowsOf(
        await service.kycStatus(gifsy, { dateFrom: '2026-02-01', dateTo: '2026-02-28' }),
      );
      expect(withRange).toEqual(noRange);
      // The outlet query where-clause never carries a createdAt/date bound.
      const where = mockPrisma.outlet.findMany.mock.calls.at(-1)![0].where;
      expect(where).toEqual({ clientId: 'deoleo', deletedAt: null });
    });

    // format=xlsx is the `kyc-status` export kind (exports/kinds/batch1/kyc-status.spec.ts, incl. the empty tenant).

    // Parity: the report's Status for an in-pipeline outlet (no lifecycle overlay) is
    // EXACTLY the shared canonical derivation deriveKycStage(latest status).
    it.each([
      ['SUBMITTED', 'Submitted (field approval)'],
      ['PENDING_ASM_APPROVAL', 'Submitted (field approval)'],
      ['PENDING_GIFSY', 'Pending Gifsy'],
      ['APPROVED', 'Approved'],
      ['REJECTED', 'Rejected'],
      ['RE_UPLOAD_REQUIRED', 'Re-upload'],
      ['DRAFT', 'In Progress'],
    ])('report Status for latest=%s equals deriveKycStage → %s', async (status, expected) => {
      mockPrisma.outlet.findMany.mockResolvedValue([
        outletRow({}, {
          status,
          submittedAt: new Date('2026-02-01T00:00:00.000Z'),
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
        }),
      ]);
      const rows = rowsOf(await service.kycStatus(gifsy, {}));
      expect(rows[0].Status).toBe(expected);
      expect(rows[0].Status).toBe(deriveKycStage(status as never));
    });

    describe('rejection-detail columns (populated only for currently-Rejected rows)', () => {
      it('a Gifsy-stage rejection fills all 5 columns (stage=Gifsy, By=name + Gifsy Admin)', async () => {
        mockPrisma.outlet.findMany.mockResolvedValue([
          outletRow({}, {
            status: 'REJECTED',
            submittedAt: new Date('2026-02-01T00:00:00.000Z'),
            createdAt: new Date('2026-02-01T00:00:00.000Z'),
            id: 'sub-1',
            rejectionReason: 'PAN mismatch; Bank proof unclear',
            reviewerNotes: 'Ask partner to re-upload PAN card',
            reviewedAt: new Date('2026-02-05T09:00:00.000Z'),
            statusHistory: [
              {
                createdAt: new Date('2026-02-05T09:00:00.000Z'),
                changedByUserId: 'U-gifsy',
                fromStatus: 'PENDING_GIFSY',
              },
            ],
          }),
        ]);
        mockPrisma.user.findMany.mockResolvedValue([
          { id: 'U-gifsy', name: 'Gifsy Admin', role: 'GIFSY_ADMIN' },
        ]);

        const rows = rowsOf(await service.kycStatus(gifsy, {}));
        expect(rows[0].Status).toBe('Rejected');
        expect(rows[0]['Rejected Stage']).toBe('Gifsy');
        expect(rows[0]['Rejected By']).toBe('Gifsy Admin (Gifsy Admin)');
        expect(rows[0]['Rejection Reason']).toBe('PAN mismatch; Bank proof unclear');
        expect(rows[0]['Reviewer Notes']).toBe('Ask partner to re-upload PAN card');
        expect(rows[0]['Rejected On']).toBe('2026-02-05');
      });

      it('a Field-stage rejection classifies as Field and labels the sales role (ASM)', async () => {
        mockPrisma.outlet.findMany.mockResolvedValue([
          outletRow({}, {
            status: 'REJECTED',
            submittedAt: new Date('2026-03-01T00:00:00.000Z'),
            createdAt: new Date('2026-03-01T00:00:00.000Z'),
            id: 'sub-2',
            rejectionReason: 'Address proof missing',
            reviewerNotes: null,
            reviewedAt: new Date('2026-03-03T00:00:00.000Z'),
            statusHistory: [
              {
                createdAt: new Date('2026-03-03T11:30:00.000Z'),
                changedByUserId: 'U-asm',
                fromStatus: 'PENDING_ASM_APPROVAL',
              },
            ],
          }),
        ]);
        mockPrisma.user.findMany.mockResolvedValue([
          { id: 'U-asm', name: 'Ramesh Kumar', role: 'SALES_ASM' },
        ]);

        const rows = rowsOf(await service.kycStatus(gifsy, {}));
        expect(rows[0]['Rejected Stage']).toBe('Field');
        expect(rows[0]['Rejected By']).toBe('Ramesh Kumar (ASM)');
        expect(rows[0]['Rejection Reason']).toBe('Address proof missing');
        expect(rows[0]['Reviewer Notes']).toBe('');
        expect(rows[0]['Rejected On']).toBe('2026-03-03');
      });

      it('a non-rejected (Approved) outlet leaves all 5 rejection columns blank', async () => {
        mockPrisma.outlet.findMany.mockResolvedValue([
          outletRow({}, {
            status: 'APPROVED',
            submittedAt: new Date('2026-02-01T00:00:00.000Z'),
            createdAt: new Date('2026-02-01T00:00:00.000Z'),
            id: 'sub-3',
            // Even if stray rejection fields/history exist, a non-Rejected status blanks them.
            rejectionReason: 'should not surface',
            reviewerNotes: 'should not surface',
            reviewedAt: new Date('2026-02-05T00:00:00.000Z'),
            statusHistory: [
              { createdAt: new Date('2026-02-05T00:00:00.000Z'), changedByUserId: 'U-x', fromStatus: 'PENDING_GIFSY' },
            ],
          }),
        ]);
        mockPrisma.user.findMany.mockResolvedValue([{ id: 'U-x', name: 'X', role: 'GIFSY_ADMIN' }]);

        const rows = rowsOf(await service.kycStatus(gifsy, {}));
        expect(rows[0].Status).toBe('Approved');
        expect(rows[0]['Rejected Stage']).toBe('');
        expect(rows[0]['Rejected By']).toBe('');
        expect(rows[0]['Rejection Reason']).toBe('');
        expect(rows[0]['Reviewer Notes']).toBe('');
        expect(rows[0]['Rejected On']).toBe('');
      });

      it('resolves all rejecters in a SINGLE user.findMany (no N+1) across many rejected rows', async () => {
        mockPrisma.outlet.findMany.mockResolvedValue([
          outletRow({ outletCode: 'OUT-1' }, {
            status: 'REJECTED', submittedAt: new Date('2026-02-01T00:00:00.000Z'), createdAt: new Date('2026-02-01T00:00:00.000Z'),
            id: 's1', rejectionReason: 'r1', reviewerNotes: null, reviewedAt: new Date('2026-02-02T00:00:00.000Z'),
            statusHistory: [{ createdAt: new Date('2026-02-02T00:00:00.000Z'), changedByUserId: 'U-a', fromStatus: 'PENDING_GIFSY' }],
          }),
          outletRow({ outletCode: 'OUT-2' }, {
            status: 'REJECTED', submittedAt: new Date('2026-02-01T00:00:00.000Z'), createdAt: new Date('2026-02-01T00:00:00.000Z'),
            id: 's2', rejectionReason: 'r2', reviewerNotes: null, reviewedAt: new Date('2026-02-02T00:00:00.000Z'),
            statusHistory: [{ createdAt: new Date('2026-02-02T00:00:00.000Z'), changedByUserId: 'U-b', fromStatus: 'PENDING_ASM_APPROVAL' }],
          }),
        ]);
        mockPrisma.user.findMany.mockResolvedValue([
          { id: 'U-a', name: 'Alice', role: 'GIFSY_ADMIN' },
          { id: 'U-b', name: 'Bob', role: 'SALES_ASM' },
        ]);

        const rows = rowsOf(await service.kycStatus(gifsy, {}));
        expect(mockPrisma.user.findMany).toHaveBeenCalledTimes(1);
        // The one lookup is scoped to exactly the distinct actor ids.
        const where = mockPrisma.user.findMany.mock.calls[0][0].where;
        expect(where.id.in.sort()).toEqual(['U-a', 'U-b']);
        expect(rows[0]['Rejected By']).toBe('Alice (Gifsy Admin)');
        expect(rows[1]['Rejected By']).toBe('Bob (ASM)');
      });

      it('a Deactivated outlet whose latest submission is REJECTED shows Deactivated with all 5 rejection columns blank (lifecycle overlay wins → no rejection-detail leak)', async () => {
        mockPrisma.outlet.findMany.mockResolvedValue([
          outletRow({ deactivatedAt: new Date('2026-02-10T00:00:00.000Z') }, {
            status: 'REJECTED',
            submittedAt: new Date('2026-02-01T00:00:00.000Z'),
            createdAt: new Date('2026-02-01T00:00:00.000Z'),
            id: 'sub-deact',
            rejectionReason: 'must not surface on a deactivated row',
            reviewerNotes: 'must not surface',
            reviewedAt: new Date('2026-02-05T00:00:00.000Z'),
            statusHistory: [
              { createdAt: new Date('2026-02-05T00:00:00.000Z'), changedByUserId: 'U-g', fromStatus: 'PENDING_GIFSY' },
            ],
          }),
        ]);
        mockPrisma.user.findMany.mockResolvedValue([{ id: 'U-g', name: 'G', role: 'GIFSY_ADMIN' }]);

        const rows = rowsOf(await service.kycStatus(gifsy, {}));
        expect(rows[0].Status).toBe('Deactivated');
        expect(rows[0]['Rejected Stage']).toBe('');
        expect(rows[0]['Rejected By']).toBe('');
        expect(rows[0]['Rejection Reason']).toBe('');
        expect(rows[0]['Reviewer Notes']).toBe('');
        expect(rows[0]['Rejected On']).toBe('');
      });

      it('a Rejected row with no rejection history / unresolved actor degrades cleanly (By + Stage blank, Reason/Notes/Date still from the submission)', async () => {
        mockPrisma.outlet.findMany.mockResolvedValue([
          outletRow({}, {
            status: 'REJECTED',
            submittedAt: new Date('2026-04-01T00:00:00.000Z'),
            createdAt: new Date('2026-04-01T00:00:00.000Z'),
            id: 'sub-old',
            rejectionReason: 'Legacy rejection (pre-history)',
            reviewerNotes: 'Fix and resubmit',
            reviewedAt: new Date('2026-04-03T00:00:00.000Z'),
            statusHistory: [], // older data: no recorded REJECTED transition
          }),
        ]);
        mockPrisma.user.findMany.mockResolvedValue([]);

        const rows = rowsOf(await service.kycStatus(gifsy, {}));
        expect(rows[0].Status).toBe('Rejected');
        expect(rows[0]['Rejected By']).toBe('');
        expect(rows[0]['Rejected Stage']).toBe('');
        expect(rows[0]['Rejection Reason']).toBe('Legacy rejection (pre-history)');
        expect(rows[0]['Reviewer Notes']).toBe('Fix and resubmit');
        expect(rows[0]['Rejected On']).toBe('2026-04-03'); // falls back to reviewedAt when no history row
      });
    });
  });
});
