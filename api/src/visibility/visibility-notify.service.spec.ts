/**
 * Unit tests for visibility-notify.service.ts — the WEEKLY Visibility (POSM) reminder.
 *
 * Covers pending detection + per-rep aggregation + the notification-eligibility edges:
 *   - an outlet already APPROVED this window is excluded (via the findMany NOT filter);
 *   - a due/rejected outlet notifies its allowed-level assigned rep;
 *   - an assigned rep whose level is NOT in allowedSalesLevels is skipped for push;
 *   - an outlet with no active assignment is skipped for push (still counts as pending);
 *   - per-rep aggregation → ONE push per rep (count = pending outlets for that rep);
 *   - a non-PHOTO_APPROVAL tenant is skipped entirely;
 *   - an empty outlet scope short-circuits (no outlet query).
 *
 * Prisma / Tenant / TenantSettings / Notifications mocked.
 * Run: npx jest src/visibility/visibility-notify.service.spec.ts
 */

import { Test, TestingModule } from '@nestjs/testing';
import { VisibilityNotifyService } from './visibility-notify.service';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { NotificationsService } from '../notifications/notifications.service';

const mockPrisma = {
  programSetting: { findMany: jest.fn() },
  outlet: { findMany: jest.fn() },
  // Campaign tenants only (per-stream reminders) — a Bajaj-shaped run must never touch these.
  visibilityCampaignOutlet: { findMany: jest.fn() },
  visibilityCapture: { findMany: jest.fn() },
};
const mockTenant = {
  resolveVisibilityCaptureMode: jest.fn(),
  resolveClient: jest.fn(),
};
const mockSettings = { getEffectiveSettings: jest.fn() };
const mockNotifications = { enqueue: jest.fn(), writeInApp: jest.fn().mockResolvedValue({ id: 'n1' }) };

const config = {
  outletScope: ['SSS'],
  frequencyPerMonth: 1,
  allowedSalesLevels: ['SO'],
  geoFence: { enabled: true, radiusMeters: 50 },
};

/** An outlet row shaped like the service's findMany select, assigned to a rep of `level`. */
function outletAssignedTo(userId: string | null, level?: string) {
  return {
    id: `o-${userId ?? 'none'}-${Math.random()}`,
    salesAssignments:
      userId === null
        ? []
        : [{ salesUser: { userId, hierarchyLevel: { code: level } } }],
  };
}

describe('VisibilityNotifyService', () => {
  let service: VisibilityNotifyService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrisma.programSetting.findMany.mockResolvedValue([{ clientId: 't1' }]);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');
    mockTenant.resolveClient.mockResolvedValue({ branding: { displayName: 'Deoleo' } });
    mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: config });
    mockNotifications.enqueue.mockResolvedValue({ id: 'q1' });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VisibilityNotifyService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockSettings },
        { provide: NotificationsService, useValue: mockNotifications },
      ],
    }).compile();
    service = module.get(VisibilityNotifyService);
  });

  it('excludes already-APPROVED-this-window outlets at the query level (NOT filter)', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    await service.runWeeklyReminder();
    const where = mockPrisma.outlet.findMany.mock.calls[0][0].where;
    // THE single in-scope rule (visibilityUniverseBase: KYC-approved isActive, kycIntent OR-wrapped) + scope + NOT approved.
    expect(where).toMatchObject({
      clientId: 't1',
      deletedAt: null,
      deactivatedAt: null,
      outletType: { code: { in: ['SSS'] } },
    });
    expect(where.OR).toEqual([{ kycIntent: null }, { kycIntent: { notIn: ['NOT_INTERESTED', 'PARKED'] } }]);
    expect(where.NOT).toEqual({
      visibilityCaptures: { some: { windowKey: expect.any(String), status: 'APPROVED' } },
    });
    // A pending-KYC outlet (isActive:false) is not on the rep's capture list → never nudged about it.
    expect(where.isActive).toBe(true);
  });

  it('notifies the allowed-level assigned rep of a pending (due/rejected) outlet', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletAssignedTo('u1', 'SO')]);
    const res = await service.runWeeklyReminder();

    expect(mockNotifications.enqueue).toHaveBeenCalledTimes(1);
    const arg = mockNotifications.enqueue.mock.calls[0][0];
    expect(arg).toMatchObject({
      userId: 'u1',
      channel: 'PUSH',
      subject: 'Deoleo Visibility',
      variables: { url: '/sales/visibility' },
    });
    expect(arg.body).toContain('1 outlet');
    expect(res).toEqual({ tenants: 1, repsNotified: 1, outletsPending: 1 });
  });

  it('skips (for push) a pending outlet whose assigned rep is NOT an allowed level', async () => {
    // 'XSR' is not in allowedSalesLevels (['SO']) → no natural front-line capturer to push.
    mockPrisma.outlet.findMany.mockResolvedValue([outletAssignedTo('u9', 'XSR')]);
    const res = await service.runWeeklyReminder();

    expect(mockNotifications.enqueue).not.toHaveBeenCalled();
    // Still counted in the coverage gap, but nobody is notified.
    expect(res).toEqual({ tenants: 1, repsNotified: 0, outletsPending: 1 });
  });

  it('skips (for push) a pending outlet with no active assignment (still a pending count)', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletAssignedTo(null)]);
    const res = await service.runWeeklyReminder();

    expect(mockNotifications.enqueue).not.toHaveBeenCalled();
    expect(res).toEqual({ tenants: 1, repsNotified: 0, outletsPending: 1 });
  });

  it('L3: never enqueues a push for a rep with a null/empty userId (no enqueuePush(null,…))', async () => {
    // A rep row with a null login (defence-in-depth) must be skipped, not pushed.
    mockPrisma.outlet.findMany.mockResolvedValue([outletAssignedTo(null as unknown as string, 'SO')]);
    // outletAssignedTo(null) yields an empty salesAssignments array, so simulate the
    // other shape too: an assignment present but its salesUser.userId is null.
    mockPrisma.outlet.findMany.mockResolvedValue([
      { id: 'o-nulluser', salesAssignments: [{ salesUser: { userId: null, hierarchyLevel: { code: 'SO' } } }] },
    ]);
    const res = await service.runWeeklyReminder();
    expect(mockNotifications.enqueue).not.toHaveBeenCalled();
    expect(res).toEqual({ tenants: 1, repsNotified: 0, outletsPending: 1 });
  });

  it('aggregates per rep: ONE push per rep with the pending-outlet count', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([
      outletAssignedTo('u1', 'SO'),
      outletAssignedTo('u1', 'SO'),
      outletAssignedTo('u2', 'SO'),
    ]);
    const res = await service.runWeeklyReminder();

    expect(mockNotifications.enqueue).toHaveBeenCalledTimes(2); // one per distinct rep
    const byUser = Object.fromEntries(
      mockNotifications.enqueue.mock.calls.map((c) => [c[0].userId, c[0].body]),
    );
    expect(byUser['u1']).toContain('2 outlets'); // aggregated
    expect(byUser['u2']).toContain('1 outlet');
    expect(res).toEqual({ tenants: 1, repsNotified: 2, outletsPending: 3 });
  });

  it('skips a tenant whose capture mode is not PHOTO_APPROVAL (no outlet query, no push)', async () => {
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('AMOUNT_UPLOAD');
    const res = await service.runWeeklyReminder();

    expect(mockPrisma.outlet.findMany).not.toHaveBeenCalled();
    expect(mockNotifications.enqueue).not.toHaveBeenCalled();
    expect(res).toEqual({ tenants: 0, repsNotified: 0, outletsPending: 0 });
  });

  it('short-circuits a tenant with an empty outlet scope (no outlet query)', async () => {
    mockSettings.getEffectiveSettings.mockResolvedValue({
      visibilityConfig: { ...config, outletScope: [] },
    });
    const res = await service.runWeeklyReminder();

    expect(mockPrisma.outlet.findMany).not.toHaveBeenCalled();
    expect(res).toEqual({ tenants: 1, repsNotified: 0, outletsPending: 0 });
  });

  it('a per-tenant failure is swallowed (never aborts the whole pass)', async () => {
    mockPrisma.programSetting.findMany.mockResolvedValue([{ clientId: 't1' }, { clientId: 't2' }]);
    mockSettings.getEffectiveSettings
      .mockRejectedValueOnce(new Error('boom')) // t1 blows up
      .mockResolvedValueOnce({ visibilityConfig: config }); // t2 ok
    mockPrisma.outlet.findMany.mockResolvedValue([outletAssignedTo('u1', 'SO')]);

    const res = await service.runWeeklyReminder();
    // t1 counted (eligible) but errored → 0 contribution; t2 notified 1.
    expect(res.repsNotified).toBe(1);
    expect(res.outletsPending).toBe(1);
  });

  it('only iterates tenants with visibilityEnabled=true (program_settings filter)', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    await service.runWeeklyReminder();
    expect(mockPrisma.programSetting.findMany).toHaveBeenCalledWith({
      where: { settingKey: 'visibilityEnabled', settingValue: { equals: true } },
      select: { clientId: true },
    });
  });

  // ── APPLIES-TO (D12): only nudge about outlets inside the program/sub-program narrowing ─────
  it('APPLIES-TO: programs/subPrograms AND onto the unchanged pending where; unscoped → no AND', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...config, programs: ['RLP'], subPrograms: ['Urban'] } });
    await service.runWeeklyReminder();
    const where = mockPrisma.outlet.findMany.mock.calls[0][0].where;
    expect(where.AND[0]).toMatchObject({ clientId: 't1', outletType: { code: { in: ['SSS'] } } });
    expect(where.AND[0].NOT).toBeDefined();
    expect(where.AND[1]).toEqual({
      AND: [
        { OR: [{ programName: { equals: 'RLP', mode: 'insensitive' } }] },
        { OR: [{ programCategory: { equals: 'Urban', mode: 'insensitive' } }] },
      ],
    });
    mockPrisma.outlet.findMany.mockClear();
    mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...config, programs: [], subPrograms: [] } });
    await service.runWeeklyReminder();
    expect(mockPrisma.outlet.findMany.mock.calls[0][0].where).not.toHaveProperty('AND');
  });

  it('Bajaj-shaped tenant (no campaign key): no campaign table / capture read, the standing NOT filter has no campaignId', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([outletAssignedTo('u1', 'SO')]);
    await service.runWeeklyReminder();
    expect(mockPrisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.visibilityCapture.findMany).not.toHaveBeenCalled();
    expect(JSON.stringify(mockPrisma.outlet.findMany.mock.calls[0][0].where)).not.toContain('campaign');
  });

  // ── Capture STREAMS (owner 2027-01-01): a campaign tenant is reminded per stream ─────────────
  describe('campaign tenant — per-stream reminders', () => {
    const member = (outletId: string, campaignId: string, userId: string | null) => ({
      outletId,
      campaignId,
      outlet: { salesAssignments: userId ? [{ salesUser: { userId, hierarchyLevel: { code: 'SO' } } }] : [] },
    });
    beforeEach(() => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...config, campaigns: true } });
    });

    it('standing visits (no APPROVED standing capture) + campaign visits (no APPROVED capture of THAT campaign), aggregated per rep', async () => {
      // Standing stream: o1 (u1) and o2 (u2) still need their standing photo.
      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o1', salesAssignments: [{ salesUser: { userId: 'u1', hierarchyLevel: { code: 'SO' } } }] },
        { id: 'o2', salesAssignments: [{ salesUser: { userId: 'u2', hierarchyLevel: { code: 'SO' } } }] },
      ]);
      // Campaign streams this month: o1 in K1 (standing AND campaign → a 2nd visit for u1), o7 in K1 (campaign-only,
      // u1), o8 in K1 (already approved for K1 → not pending).
      mockPrisma.visibilityCampaignOutlet.findMany.mockResolvedValue([member('o1', 'K1', 'u1'), member('o7', 'K1', 'u1'), member('o8', 'K1', 'u3')]);
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([{ outletId: 'o8', campaignId: 'K1' }]);
      const res = await service.runWeeklyReminder();

      expect(res).toEqual({ tenants: 1, repsNotified: 2, outletsPending: 4 });
      const byUser = Object.fromEntries(mockNotifications.enqueue.mock.calls.map((c) => [c[0].userId, c[0].body]));
      expect(byUser['u1']).toContain('3 outlet visits');
      expect(byUser['u2']).toContain('1 outlet visit still');
      expect(byUser['u3']).toBeUndefined();

      // Standing NOT filter looks only at STANDING approvals (a campaign approval never fills the standing visit).
      const standingWhere = mockPrisma.outlet.findMany.mock.calls[0][0].where;
      expect(standingWhere.NOT).toEqual({
        visibilityCaptures: { some: { windowKey: expect.any(String), status: 'APPROVED', campaignId: null } },
      });
      expect(standingWhere.outletType).toEqual({ code: { in: ['SSS'] } });
      // Memberships of the CURRENT month, outlet in the month's scope (standing ∪ campaign branch).
      const mWhere = mockPrisma.visibilityCampaignOutlet.findMany.mock.calls[0][0].where;
      expect(mWhere).toMatchObject({ clientId: 't1', removedAt: null, campaign: { archivedAt: null } });
      expect(mWhere.outlet.OR).toHaveLength(2);
      const capWhere = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].where;
      expect(capWhere).toMatchObject({ clientId: 't1', status: 'APPROVED', campaignId: { not: null }, outletId: { in: ['o1', 'o7', 'o8'] } });
    });

    it('the current month outside every campaign period → standing reminders only (no membership read)', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({
        visibilityConfig: { ...config, campaigns: false, campaignPeriods: [{ fromMonth: '2020-01', toMonth: '2020-02' }] },
      });
      mockPrisma.outlet.findMany.mockResolvedValue([outletAssignedTo('u1', 'SO')]);
      const res = await service.runWeeklyReminder();
      expect(res).toEqual({ tenants: 1, repsNotified: 1, outletsPending: 1 });
      expect(mockPrisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
      expect(mockNotifications.enqueue.mock.calls[0][0].body).toContain('1 outlet visit still');
    });

    it('S2 (2027-01-02): switched OFF with THIS month kept as a campaign month → no campaign visit is reminded', async () => {
      const cur = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7); // IST month
      mockSettings.getEffectiveSettings.mockResolvedValue({
        visibilityConfig: { ...config, campaignHistory: true, campaignPeriods: [{ fromMonth: cur, toMonth: cur }] },
      });
      mockPrisma.outlet.findMany.mockResolvedValue([outletAssignedTo('u1', 'SO')]);
      const res = await service.runWeeklyReminder();
      expect(res).toEqual({ tenants: 1, repsNotified: 1, outletsPending: 1 });
      expect(mockPrisma.visibilityCampaignOutlet.findMany).not.toHaveBeenCalled();
    });
  });
});
