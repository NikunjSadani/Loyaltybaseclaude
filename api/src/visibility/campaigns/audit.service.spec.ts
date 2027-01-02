/**
 * Visibility campaigns — client Visibility Auditor (/v1/visibility/audit/*). Lane C.
 *
 * Real VisibilityAuditService + VisibilityAuditGate + VisibilityReviewService (the shared approve / reject cores and the
 * persistReview lost-update guard) over a mocked Prisma. Covers: the role matrix, the tenant gates, hold rules, the
 * reject-after-month warning, 409s, notifications (campaign tenants only) and the Bajaj-unchanged Gifsy paths.
 *
 * Run: npx jest src/visibility/campaigns/audit.service.spec.ts
 */
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { VisibilityGuideService } from '../visibility-guide.service';
import { VisibilityMediaService } from '../visibility-media.service';
import {
  CAPTURE_CHANGED_MESSAGE,
  HOLD_NOTIFY_SUBJECT,
  RETAKE_NEEDED_SUBJECT,
  VisibilityReviewService,
} from '../visibility-review.service';
import { currentWindowKey } from '../visibility-window.helper';
import {
  AUDIT_ALREADY_DECIDED_MESSAGE,
  AUDITOR_NO_GRANT_MESSAGE,
  CAMPAIGNS_OFF_MESSAGE,
  currentIstMonth,
  GIFSY_VIEW_ONLY_MESSAGE,
  STANDING_CAMPAIGN_FILTER,
  STANDING_CAMPAIGN_LABEL,
  HELD_AUDITOR_CANNOT_DECIDE_MESSAGE,
  HELD_READ_ONLY_TEXT,
  HOLD_ALREADY_MESSAGE,
  HOLD_ONLY_PENDING_MESSAGE,
  HOLD_REASON_REQUIRED_MESSAGE,
  HOLD_REASON_TOO_LONG_MESSAGE,
  REJECT_AFTER_MONTH_WARNING,
  shiftCampaignMonth,
} from './campaigns.contract';
import { VisibilityAuditService } from './audit.service';
import {
  AUDIT_GIFSY_ASSUME_MESSAGE,
  AUDIT_ROLE_MESSAGE,
  PHOTO_MODE_NOT_ACTIVE_MESSAGE,
  VISIBILITY_NOT_ENABLED_MESSAGE,
  VisibilityAuditGate,
} from './audit-gate';

const CAMPAIGN_TENANT = 't1';
const BAJAJ = 'bajaj';

const thisWindow = currentWindowKey(new Date(), 1);
const lastMonthWindow = `${shiftCampaignMonth(currentIstMonth(), -1)}-P1`;

const mis: JwtPayload = { sub: 'mis1', role: 'MIS_USER', clientId: CAMPAIGN_TENANT, phone: '1', name: 'Mira MIS' };
const ho: JwtPayload = { sub: 'ho1', role: 'CLIENT_ADMIN', clientId: CAMPAIGN_TENANT, phone: '2', name: 'Head Office' };
const gifsyAssumed: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: CAMPAIGN_TENANT, phone: '3', name: 'Gifsy', assumed: true };
const gifsyUnassumed: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '3', name: 'Gifsy' };
const sales: JwtPayload = { sub: 's1', role: 'SALES_SO', clientId: CAMPAIGN_TENANT, phone: '4', name: 'Rep' };
const bajajGifsy: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: BAJAJ, phone: '3', name: 'Gifsy' };

const updatedAt = new Date('2026-12-30T10:00:00.000Z');

function baseCapture(over: Record<string, unknown> = {}) {
  return {
    id: 'cap1',
    clientId: CAMPAIGN_TENANT,
    outletId: 'o1',
    outletCode: 'OC1',
    outletName: 'Outlet One',
    windowKey: thisWindow,
    status: 'SUBMITTED',
    formVersion: 1,
    formValues: { photo: 'visibility-media/t1/x.jpg' },
    photoReviews: null,
    currentVersion: 1,
    campaignId: 'camp1',
    holdAt: null,
    holdByUserId: null,
    holdReason: null,
    submittedBySalesUserId: 'su1',
    capturedAt: null,
    receivedAt: new Date('2026-12-29T10:00:00.000Z'),
    geoFenceOk: true,
    updatedAt,
    // include / select relations (one mock row serves every read)
    submittedBy: { id: 'su1', employeeCode: 'E1', user: { name: 'Rep One' } },
    outlet: { state: 'Kerala', zone: 'South', programName: null, programCategory: null },
    submissions: [],
    imageHashes: [],
    approvedBy: null,
    ...over,
  };
}

const mockPrisma = {
  visibilityCapture: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), count: jest.fn() },
  visibilityCaptureSubmission: { updateMany: jest.fn() },
  visibilityReviewEvent: { createMany: jest.fn(), findMany: jest.fn() },
  visibilityImageHash: { findMany: jest.fn() },
  visibilityFormVersion: { findUnique: jest.fn() },
  // A campaign capture's formVersion is a CAMPAIGN form version (integration: the review side reads this table).
  visibilityCampaignFormVersion: { findUnique: jest.fn(), findMany: jest.fn() },
  visibilityCampaignForm: { findUnique: jest.fn() },
  visibilityForm: { findUnique: jest.fn() },
  visibilityCampaign: { findFirst: jest.fn(), findMany: jest.fn() },
  visibilityAuditorGrant: { findFirst: jest.fn() },
  outlet: { findFirst: jest.fn() },
  channelPartner: { findFirst: jest.fn() },
  client: { findUnique: jest.fn() },
  salesUser: { findFirst: jest.fn() },
  user: { findFirst: jest.fn(), findMany: jest.fn() },
  auditLog: { create: jest.fn() },
  $queryRaw: jest.fn(),
  $transaction: jest.fn(),
};

const settingsByTenant: Record<string, unknown> = {};
const mockSettings = {
  getEffectiveSettings: jest.fn((cid: string) => Promise.resolve(settingsByTenant[cid])),
  invalidate: jest.fn(),
};
const mockTenant = {
  resolveVisibilityEnabled: jest.fn(),
  resolveVisibilityCaptureMode: jest.fn(),
};
const mockNotifications = { writeInApp: jest.fn(), enqueue: jest.fn() };
const mockMedia = { viewMedia: jest.fn() };

/** SQL text of every $queryRaw call (tagged template → strings array). */
function rawSql(): string[] {
  return mockPrisma.$queryRaw.mock.calls.map((c: unknown[]) => (c[0] as string[]).join('?'));
}

describe('VisibilityAuditService (client Visibility Auditor)', () => {
  let audit: VisibilityAuditService;
  let review: VisibilityReviewService;
  let grantLive: boolean;
  let misUserState: Record<string, unknown>;

  beforeEach(async () => {
    jest.clearAllMocks();
    grantLive = true;
    misUserState = { id: 'mis1', clientId: CAMPAIGN_TENANT, role: 'MIS_USER', status: 'ACTIVE', deletedAt: null };
    settingsByTenant[CAMPAIGN_TENANT] = {
      visibilityConfig: { campaigns: true, frequencyPerMonth: 1, geoFence: { enabled: true, radiusMeters: 50 } },
    };
    settingsByTenant[BAJAJ] = { visibilityConfig: { frequencyPerMonth: 2, geoFence: { enabled: true, radiusMeters: 50 } } };
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');

    // Tenant-pinned capture reads: a capture of another tenant is never found.
    let row: Record<string, unknown> = baseCapture();
    (mockPrisma as unknown as { __setRow: (r: Record<string, unknown>) => void }).__setRow = (r) => (row = r);
    mockPrisma.visibilityCapture.findFirst.mockImplementation((args: { where: { id: string; clientId: string } }) =>
      Promise.resolve(args.where.id === row.id && args.where.clientId === row.clientId ? row : null),
    );
    mockPrisma.visibilityCapture.findMany.mockImplementation(() => Promise.resolve([row]));
    mockPrisma.visibilityCapture.count.mockResolvedValue(1);
    mockPrisma.visibilityCapture.update.mockImplementation((args: { data: Record<string, unknown> }) => {
      row = { ...row, ...args.data };
      return Promise.resolve(row);
    });
    mockPrisma.visibilityCaptureSubmission.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.visibilityReviewEvent.createMany.mockResolvedValue({ count: 1 });
    mockPrisma.visibilityReviewEvent.findMany.mockResolvedValue([]);
    mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
    mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
      formSchema: { fields: [{ id: 'photo', type: 'CAMERA', label: 'Photo', required: true, order: 1 }] },
    });
    mockPrisma.visibilityCampaignFormVersion.findUnique.mockResolvedValue({
      clientId: CAMPAIGN_TENANT,
      version: 1,
      formSchema: { fields: [{ id: 'photo', type: 'CAMERA', label: 'Photo', required: true, order: 1 }] },
    });
    mockPrisma.visibilityCampaignFormVersion.findMany.mockResolvedValue([]);
    mockPrisma.visibilityCampaignForm.findUnique.mockResolvedValue(null);
    mockPrisma.visibilityForm.findUnique.mockResolvedValue(null);
    mockPrisma.visibilityCampaign.findFirst.mockResolvedValue({
      id: 'camp1', name: 'Diwali 2026', instructions: 'Show the shelf', sampleImageKeys: ['visibility-media/t1/s.jpg'],
    });
    mockPrisma.visibilityCampaign.findMany.mockResolvedValue([{ id: 'camp1', name: 'Diwali 2026' }]);
    mockPrisma.visibilityAuditorGrant.findFirst.mockImplementation(() => Promise.resolve(grantLive ? { id: 'gr1' } : null));
    mockPrisma.outlet.findFirst.mockResolvedValue(null);
    mockPrisma.channelPartner.findFirst.mockResolvedValue(null);
    mockPrisma.client.findUnique.mockResolvedValue(null);
    mockPrisma.salesUser.findFirst.mockResolvedValue({ userId: 'repLogin1' });
    mockPrisma.user.findFirst.mockImplementation((args: { where: { id: string } }) =>
      Promise.resolve(args.where.id === 'mis1' ? misUserState : null),
    );
    mockPrisma.user.findMany.mockImplementation((args: { where: { role?: string } }) =>
      Promise.resolve(args.where.role === 'CLIENT_ADMIN' ? [{ id: 'ho1' }, { id: 'ho2' }] : []),
    );
    mockPrisma.auditLog.create.mockResolvedValue({});
    // FOR SHARE lock + auto-revoke: rows only while the grant is live.
    mockPrisma.$queryRaw.mockImplementation(() => Promise.resolve(grantLive ? [{ id: 'gr1' }] : []));
    mockPrisma.$transaction.mockImplementation((cb: (tx: typeof mockPrisma) => unknown) => Promise.resolve(cb(mockPrisma)));
    mockNotifications.writeInApp.mockResolvedValue({ id: 'n1' });
    mockNotifications.enqueue.mockResolvedValue({ id: 'n2' });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VisibilityAuditService,
        VisibilityAuditGate,
        VisibilityReviewService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockSettings },
        { provide: NotificationsService, useValue: mockNotifications },
        { provide: VisibilityMediaService, useValue: mockMedia },
        { provide: VisibilityGuideService, useValue: { resolveForOutlet: jest.fn().mockResolvedValue(null) } },
      ],
    }).compile();
    audit = module.get(VisibilityAuditService);
    review = module.get(VisibilityReviewService);
  });

  const setRow = (r: Record<string, unknown>) =>
    (mockPrisma as unknown as { __setRow: (r: Record<string, unknown>) => void }).__setRow(r);
  const lastUpdateData = () => {
    const calls = mockPrisma.visibilityCapture.update.mock.calls;
    return calls[calls.length - 1][0].data as Record<string, unknown>;
  };
  const lastEvents = () => {
    const calls = mockPrisma.visibilityReviewEvent.createMany.mock.calls;
    return calls[calls.length - 1][0].data as Array<Record<string, unknown>>;
  };

  // ── Role matrix + tenant gates ───────────────────────────────────────────────────────────────────────────────────
  describe('role matrix', () => {
    it('MIS user WITHOUT a grant → 403 with the "no auditor access" message', async () => {
      grantLive = false;
      await expect(audit.listCaptures(mis, {})).rejects.toThrow(new ForbiddenException(AUDITOR_NO_GRANT_MESSAGE));
    });

    it('MIS user WITH a live grant → the queue (ALL captures of this tenant — standing and campaign)', async () => {
      const res = await audit.listCaptures(mis, {});
      expect(res.captures).toHaveLength(1);
      expect(res.captures[0]).toEqual(
        expect.objectContaining({ campaignName: 'Diwali 2026', reviewState: 'PENDING', state: 'Kerala', zone: 'South' }),
      );
      const where = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].where;
      expect(where).toEqual({ clientId: CAMPAIGN_TENANT, AND: [] });
      expect(JSON.stringify(where)).not.toContain('campaignId');
    });

    it('a revoked grant → 403', async () => {
      grantLive = false; // findFirst({ revokedAt: null }) finds nothing
      await expect(audit.getCapture(mis, 'cap1')).rejects.toThrow(new ForbiddenException(AUDITOR_NO_GRANT_MESSAGE));
    });

    it('a live grant whose user was deactivated → 403 AND the grant is turned off automatically (audited)', async () => {
      misUserState = { ...misUserState, status: 'INACTIVE' };
      await expect(audit.listCaptures(mis, {})).rejects.toThrow(new ForbiddenException(AUDITOR_NO_GRANT_MESSAGE));
      expect(rawSql().some((s) => s.includes('UPDATE visibility_auditor_grants') && s.includes('"revokedReason"'))).toBe(true);
      expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ entityType: 'VisibilityAuditorGrant', actorId: null }) }),
      );
    });

    it('CLIENT_ADMIN → ok (no grant needed)', async () => {
      grantLive = false;
      await expect(audit.listCaptures(ho, {})).resolves.toEqual(expect.objectContaining({ captures: expect.any(Array) }));
    });

    it('assumed GIFSY_ADMIN → ok; un-assumed GIFSY_ADMIN → 403 "open this client first"', async () => {
      await expect(audit.listCaptures(gifsyAssumed, {})).resolves.toBeDefined();
      await expect(audit.listCaptures(gifsyUnassumed, {})).rejects.toThrow(new ForbiddenException(AUDIT_GIFSY_ASSUME_MESSAGE));
    });

    it('any other role (sales) → 403', async () => {
      await expect(audit.listCaptures(sales, {})).rejects.toThrow(new ForbiddenException(AUDIT_ROLE_MESSAGE));
    });

    it("another tenant's capture → 404 (tenant = the caller's clientId, never the row's)", async () => {
      setRow(baseCapture({ clientId: 't2' }));
      settingsByTenant.t2 = settingsByTenant[CAMPAIGN_TENANT];
      await expect(audit.getCapture(ho, 'cap1')).rejects.toThrow(NotFoundException);
      await expect(audit.approve(ho, 'cap1')).rejects.toThrow(NotFoundException);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
    });

    it('B1 (owner 2027-01-02): switched OFF with the lasting marker → the client KEEPS reviewing; Gifsy stays view-only', async () => {
      settingsByTenant[CAMPAIGN_TENANT] = {
        visibilityConfig: { campaignHistory: true, frequencyPerMonth: 1, geoFence: { enabled: true, radiusMeters: 50 } },
      };
      // Auditor + head office: list / detail / media.
      await expect(audit.listCaptures(mis, {})).resolves.toEqual(expect.objectContaining({ captures: expect.any(Array) }));
      const { capture } = await audit.getCapture(ho, 'cap1');
      expect(capture).toEqual(expect.objectContaining({ canApprove: true, canReject: true, canHold: true, campaignName: 'Diwali 2026' }));
      // Gifsy: may view, never decide.
      await expect(audit.listCaptures(gifsyAssumed, {})).resolves.toBeDefined();
      await expect(audit.approve(gifsyAssumed, 'cap1')).rejects.toThrow(new ForbiddenException(GIFSY_VIEW_ONLY_MESSAGE));
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      // Hold → head office notified; approve by head office works (the CAMPAIGN form is used — a campaign form version read).
      await audit.hold(mis, 'cap1', 'check the shelf');
      expect(mockNotifications.writeInApp).toHaveBeenCalledWith(expect.objectContaining({ userId: 'ho1', subject: HOLD_NOTIFY_SUBJECT }));
      mockPrisma.visibilityCampaignFormVersion.findUnique.mockClear();
      mockPrisma.visibilityFormVersion.findUnique.mockClear();
      await audit.approve(ho, 'cap1');
      expect(lastUpdateData()).toEqual(expect.objectContaining({ status: 'APPROVED', approvedByUserId: 'ho1' }));
      expect(mockPrisma.visibilityCampaignFormVersion.findUnique).toHaveBeenCalled();
      expect(mockPrisma.visibilityFormVersion.findUnique).not.toHaveBeenCalled();
      // Reject → the rep is told (re-take notice with the stream).
      setRow(baseCapture());
      mockNotifications.writeInApp.mockClear();
      await audit.reject(mis, 'cap1', 'BLURRY');
      expect(mockNotifications.writeInApp).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'repLogin1', subject: RETAKE_NEEDED_SUBJECT, url: '/sales/visibility?outletId=o1&campaignId=camp1' }),
      );
    });

    it('B1: switched OFF with recorded campaign periods only (no marker key) → also still reviewable', async () => {
      settingsByTenant[CAMPAIGN_TENANT] = {
        visibilityConfig: { campaignPeriods: [{ fromMonth: '2026-10', toMonth: '2026-11' }], frequencyPerMonth: 1, geoFence: { enabled: true, radiusMeters: 50 } },
      };
      await expect(audit.listCaptures(ho, {})).resolves.toBeDefined();
      await expect(audit.selfCheck(mis)).resolves.toEqual(expect.objectContaining({ canAudit: true }));
    });

    it('a tenant that NEVER had campaigns (no switch, no marker, no periods) → 403 on every audit route, read fresh (cache busted)', async () => {
      settingsByTenant[CAMPAIGN_TENANT] = { visibilityConfig: { frequencyPerMonth: 1, geoFence: { enabled: true, radiusMeters: 50 } } };
      const off = new ForbiddenException(CAMPAIGNS_OFF_MESSAGE);
      await expect(audit.listCaptures(ho, {})).rejects.toThrow(off);
      await expect(audit.getCapture(ho, 'cap1')).rejects.toThrow(off);
      await expect(audit.viewMedia(ho, 'visibility-media/t1/x.jpg')).rejects.toThrow(off);
      await expect(audit.approve(ho, 'cap1')).rejects.toThrow(off);
      await expect(audit.reject(ho, 'cap1', 'BLURRY')).rejects.toThrow(off);
      await expect(audit.hold(mis, 'cap1', 'check')).rejects.toThrow(off);
      expect(mockSettings.invalidate).toHaveBeenCalledWith(CAMPAIGN_TENANT);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
    });

    it('visibility OFF / AMOUNT_UPLOAD mode → 403 with their own messages', async () => {
      mockTenant.resolveVisibilityEnabled.mockResolvedValueOnce(false);
      await expect(audit.listCaptures(ho, {})).rejects.toThrow(new ForbiddenException(VISIBILITY_NOT_ENABLED_MESSAGE));
      mockTenant.resolveVisibilityCaptureMode.mockResolvedValueOnce('AMOUNT_UPLOAD');
      await expect(audit.listCaptures(ho, {})).rejects.toThrow(new ForbiddenException(PHOTO_MODE_NOT_ACTIVE_MESSAGE));
    });

    it('a STANDING capture (campaignId null) is listed as "Standing", has no campaign in the detail, and head office decides it', async () => {
      setRow(baseCapture({ campaignId: null }));
      const list = await audit.listCaptures(ho, {});
      expect(list.captures[0]).toEqual(expect.objectContaining({ campaignId: null, campaignName: STANDING_CAMPAIGN_LABEL }));
      const { capture } = await audit.getCapture(ho, 'cap1');
      expect(capture.campaign).toBeNull();
      expect(capture.campaignName).toBe(STANDING_CAMPAIGN_LABEL);
      expect(capture).toEqual(expect.objectContaining({ canApprove: true, canReject: true, canHold: true, readOnlyReason: null }));
      expect(mockPrisma.visibilityCampaign.findFirst).not.toHaveBeenCalled();
      await audit.approve(ho, 'cap1');
      expect(lastUpdateData()).toEqual(expect.objectContaining({ status: 'APPROVED', approvedByUserId: 'ho1' }));
      expect(lastEvents()[0]).toEqual(expect.objectContaining({ action: 'CAPTURE_APPROVED_ALL', actorRole: 'CLIENT_ADMIN' }));
    });

    it('a STANDING capture can be put on hold / rejected by the auditor too', async () => {
      setRow(baseCapture({ campaignId: null }));
      await audit.hold(mis, 'cap1', 'check the brand');
      expect(lastUpdateData()).toEqual({ holdAt: expect.any(Date), holdByUserId: 'mis1', holdReason: 'check the brand' });
      setRow(baseCapture({ campaignId: null }));
      const res = await audit.reject(mis, 'cap1', 'BLURRY');
      expect(lastUpdateData()).toEqual(expect.objectContaining({ status: 'REJECTED', rejectionReasonCode: 'BLURRY' }));
      expect(res.capture.campaignName).toBe(STANDING_CAMPAIGN_LABEL);
    });

    it('assumed Gifsy is VIEW-ONLY: queue / detail / media open, detail flags off + readOnlyReason; approve / reject / hold → 403', async () => {
      await expect(audit.listCaptures(gifsyAssumed, {})).resolves.toEqual(expect.objectContaining({ captures: expect.any(Array) }));
      mockMedia.viewMedia.mockResolvedValue({ stream: null, size: 1, contentType: 'image/jpeg', inline: true });
      await expect(audit.viewMedia(gifsyAssumed, 'visibility-media/t1/x.jpg')).resolves.toBeDefined();
      for (const over of [{}, { campaignId: null }, { holdAt: new Date(), holdByUserId: 'mis1', holdReason: 'check' }]) {
        setRow(baseCapture(over));
        const { capture } = await audit.getCapture(gifsyAssumed, 'cap1');
        expect(capture).toEqual(
          expect.objectContaining({
            canApprove: false,
            canReject: false,
            canHold: false,
            readOnlyReason: GIFSY_VIEW_ONLY_MESSAGE,
            approveBlockedReason: null,
          }),
        );
      }
      setRow(baseCapture());
      const viewOnly = new ForbiddenException(GIFSY_VIEW_ONLY_MESSAGE);
      await expect(audit.approve(gifsyAssumed, 'cap1')).rejects.toThrow(viewOnly);
      await expect(audit.reject(gifsyAssumed, 'cap1', 'BLURRY')).rejects.toThrow(viewOnly);
      await expect(audit.hold(gifsyAssumed, 'cap1', 'check')).rejects.toThrow(viewOnly);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
      // Head office + auditor are unchanged on the same capture.
      expect((await audit.getCapture(ho, 'cap1')).capture.canApprove).toBe(true);
      expect((await audit.getCapture(mis, 'cap1')).capture.canHold).toBe(true);
    });

    it('media goes through the tenant-pinned media service after the gate', async () => {
      mockMedia.viewMedia.mockResolvedValue({ stream: null, size: 1, contentType: 'image/jpeg', inline: true });
      await audit.viewMedia(mis, 'visibility-media/t1/x.jpg');
      expect(mockMedia.viewMedia).toHaveBeenCalledWith(mis, 'visibility-media/t1/x.jpg');
      grantLive = false;
      await expect(audit.viewMedia(mis, 'visibility-media/t1/x.jpg')).rejects.toThrow(ForbiddenException);
    });
  });

  // ── Queue filters ───────────────────────────────────────────────────────────────────────────────────────────────
  describe('queue filters', () => {
    it('ON_HOLD = SUBMITTED + holdAt set; PENDING = SUBMITTED + holdAt null; month → windowKey prefix', async () => {
      await audit.listCaptures(ho, { status: 'ON_HOLD', month: '2026-12', campaignId: 'camp1', zone: 'South' });
      const where = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].where;
      expect(where.AND).toEqual(
        expect.arrayContaining([
          { windowKey: { startsWith: '2026-12-' } },
          { campaignId: 'camp1' },
          { outlet: { zone: { equals: 'South', mode: 'insensitive' } } },
          { status: 'SUBMITTED', holdAt: { not: null } },
        ]),
      );
      // One count per review state (badges) + the total + the filter-independent held total (U14).
      expect(mockPrisma.visibilityCapture.count).toHaveBeenCalledTimes(7);
    });

    it('campaignId=STANDING → only standing captures (campaignId null); no campaign filter → no campaignId clause', async () => {
      await audit.listCaptures(ho, { campaignId: STANDING_CAMPAIGN_FILTER });
      const where = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].where;
      expect(where.AND).toEqual([{ campaignId: null }]);
      // Every badge count uses the same filter.
      const countWheres = mockPrisma.visibilityCapture.count.mock.calls.map((c: [{ where: Record<string, unknown> }]) => c[0].where);
      expect(countWheres.filter((w) => 'AND' in w).every((w) => JSON.stringify(w).includes('"campaignId":null'))).toBe(true);
    });

    it('a bad month / status → 400 with plain words', async () => {
      await expect(audit.listCaptures(ho, { month: '2026-13' })).rejects.toThrow(BadRequestException);
      await expect(audit.listCaptures(ho, { status: 'HELD' })).rejects.toThrow(BadRequestException);
    });
  });

  // ── Hold rules ──────────────────────────────────────────────────────────────────────────────────────────────────
  describe('hold', () => {
    it('auditor puts a pending capture on hold: stays SUBMITTED, hold columns + CAPTURE_ON_HOLD event (actorRole), grant locked FOR SHARE', async () => {
      const res = await audit.hold(mis, 'cap1', '  Wrong POSM brand?  ');
      const data = lastUpdateData();
      expect(data).toEqual({ holdAt: expect.any(Date), holdByUserId: 'mis1', holdReason: 'Wrong POSM brand?' });
      expect(data).not.toHaveProperty('status');
      expect(lastEvents()).toEqual([
        expect.objectContaining({ action: 'CAPTURE_ON_HOLD', statusAfter: 'SUBMITTED', actorRole: 'MIS_USER', reason: 'Wrong POSM brand?' }),
      ]);
      expect(mockPrisma.visibilityCaptureSubmission.updateMany).not.toHaveBeenCalled();
      expect(rawSql().some((s) => s.includes('FOR SHARE'))).toBe(true);
      expect(res.capture.reviewState).toBe('ON_HOLD');
      expect(res.capture.hold).toEqual(expect.objectContaining({ reason: 'Wrong POSM brand?' }));
    });

    it('hold refusals: reason required / too long / already on hold / not pending', async () => {
      await expect(audit.hold(mis, 'cap1', '   ')).rejects.toThrow(new BadRequestException(HOLD_REASON_REQUIRED_MESSAGE));
      await expect(audit.hold(mis, 'cap1', undefined)).rejects.toThrow(new BadRequestException(HOLD_REASON_REQUIRED_MESSAGE));
      await expect(audit.hold(mis, 'cap1', 'x'.repeat(501))).rejects.toThrow(new BadRequestException(HOLD_REASON_TOO_LONG_MESSAGE));
      setRow(baseCapture({ holdAt: new Date(), holdByUserId: 'mis1', holdReason: 'r' }));
      await expect(audit.hold(mis, 'cap1', 'again')).rejects.toThrow(new BadRequestException(HOLD_ALREADY_MESSAGE));
      setRow(baseCapture({ status: 'APPROVED' }));
      await expect(audit.hold(mis, 'cap1', 'late')).rejects.toThrow(new BadRequestException(HOLD_ONLY_PENDING_MESSAGE));
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
    });

    it('a held capture is read-only for the auditor (detail says why; approve / reject → 403)', async () => {
      setRow(baseCapture({ holdAt: new Date(), holdByUserId: 'mis1', holdReason: 'check' }));
      const { capture } = await audit.getCapture(mis, 'cap1');
      expect(capture).toEqual(
        expect.objectContaining({ canApprove: false, canReject: false, canHold: false, readOnlyReason: HELD_READ_ONLY_TEXT }),
      );
      await expect(audit.approve(mis, 'cap1')).rejects.toThrow(new ForbiddenException(HELD_AUDITOR_CANNOT_DECIDE_MESSAGE));
      await expect(audit.reject(mis, 'cap1', 'BLURRY')).rejects.toThrow(new ForbiddenException(HELD_AUDITOR_CANNOT_DECIDE_MESSAGE));
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
    });

    it('head office approves a held capture: APPROVED + hold cleared + actorRole CLIENT_ADMIN', async () => {
      setRow(baseCapture({ holdAt: new Date(), holdByUserId: 'mis1', holdReason: 'check' }));
      const detail = await audit.getCapture(ho, 'cap1');
      expect(detail.capture).toEqual(expect.objectContaining({ canApprove: true, canReject: true, canHold: false }));
      const res = await audit.approve(ho, 'cap1');
      expect(lastUpdateData()).toEqual(
        expect.objectContaining({ status: 'APPROVED', holdAt: null, holdByUserId: null, holdReason: null, approvedByUserId: 'ho1' }),
      );
      expect(lastEvents()[0]).toEqual(expect.objectContaining({ action: 'CAPTURE_APPROVED_ALL', actorRole: 'CLIENT_ADMIN' }));
      expect(res.warnings).toEqual([]);
      // Head office is not an auditor → no grant lock.
      expect(rawSql().some((s) => s.includes('FOR SHARE'))).toBe(false);
    });

    it('Q4: Gifsy approve / reject / photo-review on the EXISTING queue of a campaign tenant → 403 view-only, nothing written', async () => {
      setRow(baseCapture({ holdAt: new Date(), holdByUserId: 'mis1', holdReason: 'check' }));
      const viewOnly = new ForbiddenException(GIFSY_VIEW_ONLY_MESSAGE);
      await expect(review.approve(gifsyAssumed, 'cap1')).rejects.toThrow(viewOnly);
      await expect(review.reject(gifsyAssumed, 'cap1', 'BLURRY')).rejects.toThrow(viewOnly);
      await expect(review.reviewPhoto(gifsyAssumed, 'cap1', 'photo', 'REJECTED', 'BLURRY')).rejects.toThrow(viewOnly);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
    });

    it('a leftover hold on a tenant with NO campaign config (legacy on-without-periods, switched off): Gifsy approve / reject clear it, no actorRole', async () => {
      setRow(baseCapture({ clientId: BAJAJ, holdAt: new Date(), holdByUserId: 'mis1', holdReason: 'check' }));
      await review.approve(bajajGifsy, 'cap1');
      expect(lastUpdateData()).toEqual(expect.objectContaining({ status: 'APPROVED', holdAt: null, holdByUserId: null, holdReason: null }));
      expect(lastEvents()[0]).not.toHaveProperty('actorRole');
      setRow(baseCapture({ clientId: BAJAJ, holdAt: new Date(), holdByUserId: 'mis1', holdReason: 'check' }));
      await review.reject(bajajGifsy, 'cap1', 'BLURRY');
      expect(lastUpdateData()).toEqual(expect.objectContaining({ status: 'REJECTED', holdAt: null }));
    });

    it('a decided capture cannot be approved / rejected again on the audit path', async () => {
      setRow(baseCapture({ status: 'APPROVED' }));
      await expect(audit.approve(ho, 'cap1')).rejects.toThrow(new BadRequestException(AUDIT_ALREADY_DECIDED_MESSAGE));
      setRow(baseCapture({ status: 'CHANGES_REQUESTED' }));
      await expect(audit.reject(ho, 'cap1', 'BLURRY')).rejects.toThrow(new BadRequestException(AUDIT_ALREADY_DECIDED_MESSAGE));
    });
  });

  // ── Reject + month end ──────────────────────────────────────────────────────────────────────────────────────────
  describe('reject', () => {
    it('auditor rejects a pending capture in an open month → re-take possible, no warning, rep notified', async () => {
      const res = await audit.reject(mis, 'cap1', 'POSM_NOT_VISIBLE', 'no material');
      expect(lastUpdateData()).toEqual(expect.objectContaining({ status: 'REJECTED', rejectionReasonCode: 'POSM_NOT_VISIBLE' }));
      expect(lastEvents()[0]).toEqual(expect.objectContaining({ action: 'CAPTURE_REJECTED_ALL', actorRole: 'MIS_USER' }));
      expect(res).toEqual(expect.objectContaining({ retakePossible: true, warnings: [] }));
      expect(mockNotifications.writeInApp).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'repLogin1', subject: RETAKE_NEEDED_SUBJECT }),
      );
      expect(mockNotifications.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'repLogin1', channel: 'PUSH', subject: RETAKE_NEEDED_SUBJECT }),
      );
      // S5: the body names the stream (the campaign) and the link opens that outlet's campaign capture.
      expect(mockNotifications.writeInApp).toHaveBeenCalledWith({
        userId: 'repLogin1',
        subject: RETAKE_NEEDED_SUBJECT,
        body: 'Outlet OC1 (Outlet One) — campaign "Diwali 2026": the visibility photo was not accepted. Please take it again this month.',
        url: '/sales/visibility?outletId=o1&campaignId=camp1',
      });
      expect(mockNotifications.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ variables: { url: '/sales/visibility?outletId=o1&campaignId=camp1' } }),
      );
    });

    it('S5: a STANDING capture rejected → body says "Standing visibility", link has the outlet only', async () => {
      setRow(baseCapture({ campaignId: null }));
      await audit.reject(ho, 'cap1', 'BLURRY');
      expect(mockNotifications.writeInApp).toHaveBeenCalledWith({
        userId: 'repLogin1',
        subject: RETAKE_NEEDED_SUBJECT,
        body: 'Outlet OC1 (Outlet One) — Standing visibility: the visibility photo was not accepted. Please take it again this month.',
        url: '/sales/visibility?outletId=o1',
      });
    });

    it('reject after the month ended → warning + retakePossible false (no "re-take" push)', async () => {
      setRow(baseCapture({ windowKey: lastMonthWindow }));
      const res = await audit.reject(ho, 'cap1', 'BLURRY');
      expect(res.warnings).toEqual([REJECT_AFTER_MONTH_WARNING]);
      expect(res.retakePossible).toBe(false);
      expect(mockNotifications.writeInApp).not.toHaveBeenCalled();
    });

    it('detail says monthEnded for a past-month capture', async () => {
      setRow(baseCapture({ windowKey: lastMonthWindow }));
      const { capture } = await audit.getCapture(ho, 'cap1');
      expect(capture.monthEnded).toBe(true);
      expect(capture.campaign).toEqual(
        expect.objectContaining({ name: 'Diwali 2026', instructions: 'Show the shelf', sampleImageUrls: [expect.stringContaining('/v1/visibility/audit/captures/media?key=')] }),
      );
      expect(capture.media[0].url).toContain('/v1/visibility/audit/captures/media?key=');
    });

    it('an unknown reason code → 400, nothing written', async () => {
      await expect(audit.reject(ho, 'cap1', 'NOPE')).rejects.toThrow(BadRequestException);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
    });
  });

  // ── Lost update / revoke race ───────────────────────────────────────────────────────────────────────────────────
  describe('lost update + revoke race', () => {
    it('a concurrent change (row no longer matches) → 409, no event written', async () => {
      mockPrisma.visibilityCapture.update.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('gone', { code: 'P2025', clientVersion: 'test' }),
      );
      await expect(audit.approve(ho, 'cap1')).rejects.toThrow(new ConflictException(CAPTURE_CHANGED_MESSAGE));
      expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
    });

    it('the persist WHERE pins status + version + updatedAt (the existing guard)', async () => {
      await audit.hold(mis, 'cap1', 'why');
      expect(mockPrisma.visibilityCapture.update.mock.calls[0][0].where).toEqual({
        id: 'cap1', status: 'SUBMITTED', currentVersion: 1, updatedAt,
      });
    });

    it('expectedVersion that is no longer current → 409 before any write', async () => {
      await expect(audit.approve(ho, 'cap1', 2)).rejects.toThrow(new ConflictException(CAPTURE_CHANGED_MESSAGE));
      await expect(audit.hold(mis, 'cap1', 'x', 2)).rejects.toThrow(new ConflictException(CAPTURE_CHANGED_MESSAGE));
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
    });

    it('grant revoked between the request-start check and the write → 403 inside the transaction, nothing written', async () => {
      let calls = 0;
      mockPrisma.$queryRaw.mockImplementation(() => {
        calls += 1;
        return Promise.resolve([]); // the FOR SHARE read finds no live grant
      });
      await expect(audit.approve(mis, 'cap1')).rejects.toThrow(new ForbiddenException(AUDITOR_NO_GRANT_MESSAGE));
      expect(calls).toBe(1);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
    });
  });

  // ── Stale review (rep re-took the photos after the reviewer opened the capture) ─────────────────────────────────
  describe('stale-review guard (currentVersion → expectedVersion)', () => {
    it('detail carries currentVersion; after a re-take (version 2) every decision sent with version 1 → 409, nothing written', async () => {
      const { capture } = await audit.getCapture(mis, 'cap1');
      expect(capture.currentVersion).toBe(1);
      setRow(baseCapture({ currentVersion: 2 })); // the rep re-took the photos meanwhile
      const changed = new ConflictException(CAPTURE_CHANGED_MESSAGE);
      await expect(audit.approve(mis, 'cap1', capture.currentVersion)).rejects.toThrow(changed);
      await expect(audit.reject(mis, 'cap1', 'BLURRY', undefined, capture.currentVersion)).rejects.toThrow(changed);
      await expect(audit.hold(mis, 'cap1', 'check', capture.currentVersion)).rejects.toThrow(changed);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
    });

    it('the matching version decides normally', async () => {
      setRow(baseCapture({ currentVersion: 3 }));
      const { capture } = await audit.getCapture(ho, 'cap1');
      await expect(audit.approve(ho, 'cap1', capture.currentVersion)).resolves.toBeDefined();
      expect(lastUpdateData()).toEqual(expect.objectContaining({ status: 'APPROVED' }));
    });
  });

  // ── Geo in the audit detail ─────────────────────────────────────────────────────────────────────────────────────
  describe('detail geo', () => {
    it('carries the same geoFence (verdict, distance, accuracy) + GPS geo list as the Gifsy review', async () => {
      setRow(baseCapture({ geoFenceOk: false, distanceMeters: 812, captureLat: 9.9, captureLng: 76.2, captureAccuracy: 18 }));
      const { capture } = await audit.getCapture(mis, 'cap1');
      expect(capture.geoFence).toEqual({ geoFenceOk: false, distanceMeters: 812, captureLat: 9.9, captureLng: 76.2, captureAccuracy: 18 });
      expect(Array.isArray(capture.geo)).toBe(true);
      const gifsy = (await review.adminGetCapture(gifsyAssumed, 'cap1')) as unknown as { capture: { geoFence: unknown; geo: unknown } };
      expect(capture.geoFence).toEqual(gifsy.capture.geoFence);
      expect(capture.geo).toEqual(gifsy.capture.geo);
    });

    it('a capture without location → nulls, never a made-up distance', async () => {
      const { capture } = await audit.getCapture(ho, 'cap1');
      expect(capture.geoFence).toEqual({ geoFenceOk: true, distanceMeters: null, captureLat: null, captureLng: null, captureAccuracy: null });
    });
  });

  // ── Self-check (nav) ────────────────────────────────────────────────────────────────────────────────────────────
  describe('GET /audit/me (self-check)', () => {
    it('the same rule as the queue: MIS + grant / CLIENT_ADMIN / assumed Gifsy → true; otherwise false + the gate words', async () => {
      await expect(audit.selfCheck(mis)).resolves.toEqual({ canAudit: true, role: 'MIS_USER' });
      await expect(audit.selfCheck(ho)).resolves.toEqual({ canAudit: true, role: 'CLIENT_ADMIN' });
      await expect(audit.selfCheck(gifsyAssumed)).resolves.toEqual({ canAudit: true, role: 'GIFSY_ADMIN' });
      await expect(audit.selfCheck(gifsyUnassumed)).resolves.toEqual({ canAudit: false, role: 'GIFSY_ADMIN', reason: AUDIT_GIFSY_ASSUME_MESSAGE });
      await expect(audit.selfCheck(sales)).resolves.toEqual({ canAudit: false, role: 'SALES_SO', reason: AUDIT_ROLE_MESSAGE });
      grantLive = false;
      await expect(audit.selfCheck(mis)).resolves.toEqual({ canAudit: false, role: 'MIS_USER', reason: AUDITOR_NO_GRANT_MESSAGE });
    });

    it('Bajaj (switch off) → canAudit false with the campaigns-off words, for every role', async () => {
      const bajajMis: JwtPayload = { ...mis, clientId: BAJAJ };
      const bajajHo: JwtPayload = { ...ho, clientId: BAJAJ };
      for (const u of [bajajMis, bajajHo, { ...bajajGifsy, assumed: true }]) {
        await expect(audit.selfCheck(u)).resolves.toEqual({ canAudit: false, role: u.role, reason: CAMPAIGNS_OFF_MESSAGE });
      }
    });

    it('a non-403 failure is NOT swallowed', async () => {
      mockTenant.resolveVisibilityEnabled.mockRejectedValueOnce(new Error('db down'));
      await expect(audit.selfCheck(ho)).rejects.toThrow('db down');
    });
  });

  // ── Campaign names for the filter ───────────────────────────────────────────────────────────────────────────────
  describe('GET /audit/campaigns', () => {
    it('auditor gets this tenant\'s campaigns (archived left out) with derived status; read scoped to the caller tenant', async () => {
      const cur = currentIstMonth();
      mockPrisma.visibilityCampaign.findMany.mockResolvedValueOnce([
        { id: 'c2', name: 'Next', startMonth: shiftCampaignMonth(cur, 1), endMonth: shiftCampaignMonth(cur, 2), archivedAt: null },
        { id: 'c1', name: 'Now', startMonth: cur, endMonth: cur, archivedAt: null },
        { id: 'c0', name: 'Old', startMonth: shiftCampaignMonth(cur, -3), endMonth: shiftCampaignMonth(cur, -2), archivedAt: null },
      ]);
      const res = await audit.listCampaigns(mis);
      expect(res.campaigns.map((c) => [c.id, c.status, c.statusLabel])).toEqual([
        ['c2', 'SCHEDULED', 'Scheduled'],
        ['c1', 'LIVE', 'Live'],
        ['c0', 'ENDED', 'Ended'],
      ]);
      expect(Object.keys(res.campaigns[0]).sort()).toEqual(['endMonth', 'id', 'name', 'startMonth', 'status', 'statusLabel']);
      expect(mockPrisma.visibilityCampaign.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { clientId: CAMPAIGN_TENANT, archivedAt: null } }),
      );
    });

    it('same gate as the queue: no grant / switch off → 403, nothing read', async () => {
      grantLive = false;
      await expect(audit.listCampaigns(mis)).rejects.toThrow(new ForbiddenException(AUDITOR_NO_GRANT_MESSAGE));
      settingsByTenant[CAMPAIGN_TENANT] = { visibilityConfig: { frequencyPerMonth: 1, geoFence: { enabled: true, radiusMeters: 50 } } };
      await expect(audit.listCampaigns(ho)).rejects.toThrow(new ForbiddenException(CAMPAIGNS_OFF_MESSAGE));
      expect(mockPrisma.visibilityCampaign.findMany).not.toHaveBeenCalled();
    });
  });

  // ── Notifications ───────────────────────────────────────────────────────────────────────────────────────────────
  describe('notifications (campaign tenants only)', () => {
    it('hold → every other ACTIVE CLIENT_ADMIN gets in-app + push', async () => {
      await audit.hold(mis, 'cap1', 'check brand');
      const inApp = mockNotifications.writeInApp.mock.calls.map((c) => c[0]);
      expect(inApp.map((p) => p.userId).sort()).toEqual(['ho1', 'ho2']);
      expect(inApp[0]).toEqual(expect.objectContaining({ subject: HOLD_NOTIFY_SUBJECT, body: expect.stringContaining('check brand') }));
      expect(mockNotifications.enqueue).toHaveBeenCalledTimes(2);
      expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { clientId: CAMPAIGN_TENANT, role: 'CLIENT_ADMIN', status: 'ACTIVE', deletedAt: null } }),
      );
    });

    it('a failed notification never fails the decision', async () => {
      mockNotifications.writeInApp.mockRejectedValue(new Error('queue down'));
      await expect(audit.hold(mis, 'cap1', 'check')).resolves.toBeDefined();
    });

    it('Bajaj-shaped tenant (no switch, campaignId null): Gifsy reject sends NO notification and writes no new keys', async () => {
      setRow(baseCapture({ clientId: BAJAJ, campaignId: null, windowKey: thisWindow }));
      await review.reject(bajajGifsy, 'cap1', 'BLURRY');
      expect(mockNotifications.writeInApp).not.toHaveBeenCalled();
      expect(mockNotifications.enqueue).not.toHaveBeenCalled();
      expect(Object.keys(lastUpdateData()).sort()).toEqual(
        ['approvedByUserId', 'photoReviews', 'rejectionReason', 'rejectionReasonCode', 'reviewedAt', 'status'].sort(),
      );
      expect(lastEvents()[0]).not.toHaveProperty('actorRole');
    });

    it('Q4: Gifsy per-photo reject on a campaign tenant is refused (view-only) → no write, no rep notification', async () => {
      await expect(review.reviewPhoto(gifsyAssumed, 'cap1', 'photo', 'REJECTED', 'BLURRY')).rejects.toThrow(
        new ForbiddenException(GIFSY_VIEW_ONLY_MESSAGE),
      );
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      expect(mockNotifications.writeInApp).not.toHaveBeenCalled();
    });

    it('head office reject of a STANDING capture on a campaign tenant notifies the rep (re-take needed)', async () => {
      setRow(baseCapture({ campaignId: null }));
      await audit.reject(ho, 'cap1', 'BLURRY');
      expect(lastUpdateData()).not.toHaveProperty('holdAt');
      expect(mockNotifications.writeInApp).toHaveBeenCalledWith(expect.objectContaining({ subject: RETAKE_NEEDED_SUBJECT }));
    });

    it('a campaign capture whose tenant switched campaigns OFF → no notification from the Gifsy queue', async () => {
      settingsByTenant[CAMPAIGN_TENANT] = { visibilityConfig: { frequencyPerMonth: 1, geoFence: { enabled: true, radiusMeters: 50 } } };
      await review.reject(gifsyAssumed, 'cap1', 'BLURRY');
      expect(mockNotifications.writeInApp).not.toHaveBeenCalled();
    });
  });

  // ── Gifsy detail leak guard (adminGetCapture spreads whole rows) ────────────────────────────────────────────────
  describe('adminGetCapture — campaign columns', () => {
    const preCampaignRow = () => {
      const r = baseCapture({ clientId: BAJAJ, submissions: [{ id: 'sub1', version: 1, formVersion: 1, formValues: {}, photoReviews: null, createdAt: updatedAt }] });
      const { campaignId: _a, holdAt: _b, holdByUserId: _c, holdReason: _d, ...rest } = r;
      return rest;
    };

    it('switch OFF: the payload is byte-identical to a pre-campaign row (no campaignId / hold / submission campaignId)', async () => {
      setRow(preCampaignRow());
      const before = JSON.stringify(await review.adminGetCapture(bajajGifsy, 'cap1'));
      const withColumns = baseCapture({
        clientId: BAJAJ,
        submissions: [{ id: 'sub1', version: 1, formVersion: 1, formValues: {}, photoReviews: null, createdAt: updatedAt, campaignId: null }],
      });
      setRow(withColumns);
      const after = JSON.stringify(await review.adminGetCapture(bajajGifsy, 'cap1'));
      expect(after).toBe(before);
      expect(after).not.toContain('campaignId');
      expect(after).not.toContain('holdAt');
      expect(after).not.toContain('holdReason');
      expect(after).not.toContain('actorRole');
      expect(mockPrisma.visibilityCampaign.findFirst).not.toHaveBeenCalled();
    });

    it('switch OFF strips even non-null leftovers (e.g. a tenant that had campaigns on earlier)', async () => {
      setRow(baseCapture({ clientId: BAJAJ, holdAt: new Date(), holdByUserId: 'x', holdReason: 'r' }));
      const out = JSON.stringify(await review.adminGetCapture(bajajGifsy, 'cap1'));
      expect(out).not.toContain('campaignId');
      expect(out).not.toContain('holdReason');
    });

    it('switch ON: the columns are included + campaign name + hold + event actorRole', async () => {
      setRow(baseCapture({ holdAt: new Date('2026-12-30T11:00:00.000Z'), holdByUserId: 'mis1', holdReason: 'check' }));
      mockPrisma.visibilityReviewEvent.findMany.mockResolvedValue([
        { id: 'e1', version: 1, action: 'CAPTURE_ON_HOLD', statusAfter: 'SUBMITTED', fieldId: null, fieldLabel: null, reasonCode: null, reason: 'check', actorUserId: 'mis1', actorName: 'Mira MIS', actorRole: 'MIS_USER', backfilled: false, createdAt: new Date() },
      ]);
      const res = (await review.adminGetCapture(gifsyAssumed, 'cap1')) as unknown as { capture: Record<string, unknown> };
      expect(res.capture).toEqual(
        expect.objectContaining({
          campaignId: 'camp1',
          holdReason: 'check',
          // (the mock ignores `select`, so extra campaign columns ride along here — the real read selects id + name)
          campaign: expect.objectContaining({ id: 'camp1', name: 'Diwali 2026' }),
          hold: expect.objectContaining({ reason: 'check', heldAt: '2026-12-30T11:00:00.000Z' }),
        }),
      );
      expect((res.capture.reviewHistory as Array<Record<string, unknown>>)[0].actorRole).toBe('MIS_USER');
      // Q4: Gifsy is view-only on a campaign tenant — the dialog says so.
      expect(res.capture.reviewReadOnlyReason).toBe(GIFSY_VIEW_ONLY_MESSAGE);
    });

    it('Q4: the client audit detail never carries the Gifsy-only reviewReadOnlyReason; Bajaj Gifsy detail has no such key', async () => {
      const { capture } = await audit.getCapture(ho, 'cap1');
      expect(capture).not.toHaveProperty('reviewReadOnlyReason');
      setRow(baseCapture({ clientId: BAJAJ, campaignId: null }));
      const bajaj = (await review.adminGetCapture(bajajGifsy, 'cap1')) as unknown as { capture: Record<string, unknown> };
      expect(bajaj.capture).not.toHaveProperty('reviewReadOnlyReason');
    });
  });

  // ── Audit fix round 2027-01-01 ──────────────────────────────────────────────────────────────────────────────────
  describe('duplicate photo (owner sign-off 2027-01-01)', () => {
    it('the audit detail lists where the photo was used before: outlet code + stream + window', async () => {
      setRow(baseCapture({ imageHashes: [{ hash: 'h1' }] }));
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([
        { hash: 'h1', captureId: 'std9', capture: { outletCode: 'OC9', windowKey: thisWindow, campaignId: null } },
      ]);
      const { capture } = await audit.getCapture(ho, 'cap1');
      expect(capture.duplicateMatches).toEqual([
        { hash: 'h1', captureId: 'std9', outletCode: 'OC9', windowKey: thisWindow, campaignId: null, stream: 'Standing' },
      ]);
    });
  });

  describe('audit fixes (S5 / S6 / S7 / S11 / U14)', () => {
    const CAMPAIGN_KEYS = ['campaignId', 'holdAt', 'holdByUserId', 'holdReason'];

    it('S5: switch OFF — approve / reject / per-photo review responses carry NO campaign column (parity)', async () => {
      for (const act of [
        () => review.approve(bajajGifsy, 'cap1'),
        () => review.reject(bajajGifsy, 'cap1', 'BLURRY'),
        () => review.reviewPhoto(bajajGifsy, 'cap1', 'photo', 'REJECTED', 'BLURRY'),
      ]) {
        setRow(baseCapture({ clientId: BAJAJ, campaignId: null }));
        const res = (await act()) as { capture: Record<string, unknown> };
        for (const k of CAMPAIGN_KEYS) expect(res.capture).not.toHaveProperty(k);
        expect(res.capture).toHaveProperty('status');
      }
      // A row that never had the columns comes back as the SAME object (nothing copied, no settings read needed).
      const { campaignId: _a, holdAt: _b, holdByUserId: _c, holdReason: _d, ...plain } = baseCapture({ clientId: BAJAJ });
      setRow(plain);
      const res = (await review.approve(bajajGifsy, 'cap1')) as { capture: Record<string, unknown> };
      expect(Object.keys(res.capture).some((k) => CAMPAIGN_KEYS.includes(k))).toBe(false);
    });

    it('S5 / Q4: switch ON — Gifsy has no decision response at all (view-only 403); the client path keeps the campaign columns', async () => {
      await expect(review.reject(gifsyAssumed, 'cap1', 'BLURRY')).rejects.toThrow(new ForbiddenException(GIFSY_VIEW_ONLY_MESSAGE));
      const res = (await review.rejectAsClient(ho, baseCapture() as never, 'BLURRY', undefined, { actorRole: 'CLIENT_ADMIN' })) as {
        capture: Record<string, unknown>;
      };
      expect(res.capture.campaignId).toBe('camp1');
    });

    it('S6: an approve that leaves the capture waiting (a required photo missing) KEEPS the hold', async () => {
      mockPrisma.visibilityCampaignFormVersion.findUnique.mockResolvedValue({
        clientId: CAMPAIGN_TENANT,
        version: 1,
        formSchema: {
          fields: [
            { id: 'photo', type: 'CAMERA', label: 'Photo', required: true, order: 1 },
            { id: 'endcap', type: 'CAMERA', label: 'End cap', required: true, order: 2 },
          ],
        },
      });
      setRow(baseCapture({ holdAt: new Date(), holdByUserId: 'mis1', holdReason: 'check' }));
      const res = await audit.approve(ho, 'cap1');
      expect(res.capture.reviewState).toBe('ON_HOLD');
      expect(lastUpdateData()).not.toHaveProperty('holdAt');
      expect(res.warnings.length).toBe(1);
    });

    it('S7: a photo already rejected → canApprove false with the reason naming it; reject / hold still offered', async () => {
      mockPrisma.visibilityCampaignFormVersion.findUnique.mockResolvedValue({
        clientId: CAMPAIGN_TENANT,
        version: 1,
        formSchema: {
          fields: [
            { id: 'photo', type: 'CAMERA', label: 'Photo', required: true, order: 1 },
            { id: 'extra', type: 'CAMERA', label: 'Extra shelf', required: false, order: 2 },
          ],
        },
      });
      setRow(
        baseCapture({
          formValues: { photo: 'visibility-media/t1/x.jpg', extra: 'visibility-media/t1/y.jpg' },
          photoReviews: { extra: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: new Date().toISOString(), reviewedByUserId: 'g1' } },
        }),
      );
      const { capture } = await audit.getCapture(ho, 'cap1');
      expect(capture.canApprove).toBe(false);
      expect(capture.canReject).toBe(true);
      expect(capture.canHold).toBe(true);
      // N10: neutral words naming the photo — never implies Gifsy decides now.
      expect(capture.approveBlockedReason).toBe(
        'This photo "Extra shelf" was rejected earlier — the rep must take it again first. You can still reject or put it on hold.',
      );
      expect(capture.approveBlockedReason).not.toMatch(/Gifsy/);
      setRow(baseCapture());
      expect((await audit.getCapture(ho, 'cap1')).capture).toMatchObject({ canApprove: true, approveBlockedReason: null });
    });

    it('S11: rejecting a capture that was already REJECTED / CHANGES_REQUESTED sends no second "Re-take needed"', async () => {
      // (Q4: Gifsy can no longer decide on a campaign tenant, and the audit path only decides SUBMITTED captures — so the
      // reject core's "already told" guard is exercised directly on the shared core.)
      const ctx = { actorRole: 'CLIENT_ADMIN' };
      for (const status of ['REJECTED', 'CHANGES_REQUESTED']) {
        mockNotifications.writeInApp.mockClear();
        setRow(baseCapture({ status }));
        await review.rejectAsClient(ho, baseCapture({ status }) as never, 'BLURRY', undefined, ctx);
        expect(mockNotifications.writeInApp).not.toHaveBeenCalled();
      }
      mockNotifications.writeInApp.mockClear();
      setRow(baseCapture());
      await audit.reject(ho, 'cap1', 'BLURRY');
      expect(mockNotifications.writeInApp).toHaveBeenCalledWith(expect.objectContaining({ subject: RETAKE_NEEDED_SUBJECT }));
    });

    it('S11: a rep with no user login → no notification, and it is logged (warn)', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ userId: null });
      const warn = jest.spyOn((review as unknown as { notifyLogger: { warn: (m: string) => void } }).notifyLogger, 'warn').mockImplementation(() => undefined);
      await audit.reject(ho, 'cap1', 'BLURRY');
      expect(mockNotifications.writeInApp).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('has no user login'));
    });

    it('U14: heldTotal counts every held capture of the tenant (standing + campaign), ignoring the filters', async () => {
      mockPrisma.visibilityCapture.count.mockImplementation((args: { where: Record<string, unknown> }) =>
        Promise.resolve(JSON.stringify(args.where).includes('"holdAt":{"not":null}') && !('AND' in args.where) ? 7 : 1),
      );
      const res = await audit.listCaptures(ho, { month: currentIstMonth(), zone: 'South', q: 'OC' });
      expect(res.heldTotal).toBe(7);
      const heldCall = mockPrisma.visibilityCapture.count.mock.calls.find(
        (c: [{ where: Record<string, unknown> }]) => !('AND' in c[0].where),
      );
      expect(heldCall![0].where).toEqual({ clientId: CAMPAIGN_TENANT, status: 'SUBMITTED', holdAt: { not: null } });
    });
  });
});
