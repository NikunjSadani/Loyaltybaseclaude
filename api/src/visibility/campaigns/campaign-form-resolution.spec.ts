/**
 * Visibility campaigns — integration: every review-side read of "the form a capture was taken against" resolves a
 * CAMPAIGN capture (campaignId set) against VisibilityCampaignFormVersion, never the tenant VisibilityFormVersion
 * (same version number, different form). A capture without campaignId (every tenant without the switch — Bajaj) keeps
 * exactly the tenant reads of before.
 *
 * Covers: the shared helper (campaign-form.helper), the Gifsy review detail, the audit detail, the approve completeness
 * check (required photo of the CAMPAIGN form), the per-photo history's older attempts and the fraud-flag loader.
 *
 * Run: npx jest src/visibility/campaigns/campaign-form-resolution.spec.ts
 */
import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService } from '../../tenant/tenant-settings.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { VisibilityGuideService } from '../visibility-guide.service';
import { VisibilityMediaService } from '../visibility-media.service';
import { VisibilityReviewService } from '../visibility-review.service';
import { currentWindowKey } from '../visibility-window.helper';
import { loadFraudFlags } from '../visibility-metrics';
import { campaignFormKey, isCampaignCaptureRef, loadCampaignFormSchemas } from './campaign-form.helper';
import { GIFSY_VIEW_ONLY_MESSAGE } from './campaigns.contract';

const T = 't1';
const thisWindow = currentWindowKey(new Date(), 1);

/** Tenant form v1: ONE photo. */
const TENANT_V1 = { fields: [{ id: 'photo', type: 'CAMERA', label: 'Tenant photo', required: true, order: 1 }] };
/** Campaign form v1 (same number!): the tenant photo + a REQUIRED shelf photo. */
const CAMPAIGN_V1 = {
  fields: [
    { id: 'photo', type: 'CAMERA', label: 'Photo', required: true, order: 1 },
    { id: 'shelf', type: 'CAMERA', label: 'Shelf photo', required: true, order: 2 },
  ],
};

function capture(over: Record<string, unknown> = {}) {
  return {
    id: 'cap1',
    clientId: T,
    outletId: 'o1',
    outletCode: 'OC1',
    outletName: 'Outlet One',
    windowKey: thisWindow,
    status: 'SUBMITTED',
    formVersion: 1,
    formValues: { photo: 'visibility-media/t1/a.jpg' },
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
    updatedAt: new Date('2026-12-30T10:00:00.000Z'),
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
  visibilityFormVersion: { findUnique: jest.fn(), findMany: jest.fn() },
  visibilityCampaignFormVersion: { findUnique: jest.fn(), findMany: jest.fn() },
  // Fraud flags on a campaign tenant count a campaign capture only in its own stream (o1's live membership of camp1).
  visibilityCampaignOutlet: { findMany: jest.fn().mockResolvedValue([{ outletId: 'o1', campaignId: 'camp1' }]) },
  visibilityCampaignForm: { findUnique: jest.fn() },
  visibilityForm: { findUnique: jest.fn() },
  visibilityCampaign: { findFirst: jest.fn(), findMany: jest.fn() },
  outlet: { findFirst: jest.fn() },
  channelPartner: { findFirst: jest.fn() },
  kycSubmission: { findMany: jest.fn() },
  client: { findUnique: jest.fn() },
  salesUser: { findFirst: jest.fn() },
  user: { findFirst: jest.fn(), findMany: jest.fn() },
  auditLog: { create: jest.fn() },
  $queryRaw: jest.fn(),
  $transaction: jest.fn(),
};

const settings: Record<string, unknown> = {};
const mockSettings = { getEffectiveSettings: jest.fn(() => Promise.resolve(settings)), invalidate: jest.fn() };
const mockTenant = { resolveVisibilityEnabled: jest.fn(), resolveVisibilityCaptureMode: jest.fn() };

const gifsy: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: T, phone: '3', name: 'Gifsy', assumed: true };
const ho: JwtPayload = { sub: 'ho1', role: 'CLIENT_ADMIN', clientId: T, phone: '2', name: 'Head Office' };

describe('campaign form resolution (review / audit / fraud flags)', () => {
  let review: VisibilityReviewService;
  let row: Record<string, unknown>;

  beforeEach(async () => {
    jest.clearAllMocks();
    row = capture();
    Object.assign(settings, {
      visibilityConfig: { campaigns: true, frequencyPerMonth: 1, geoFence: { enabled: true, radiusMeters: 50 } },
    });
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');
    mockPrisma.visibilityCapture.findFirst.mockImplementation(() => Promise.resolve(row));
    mockPrisma.visibilityCapture.update.mockImplementation((a: { data: Record<string, unknown> }) => {
      row = { ...row, ...a.data };
      return Promise.resolve(row);
    });
    mockPrisma.visibilityCaptureSubmission.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.visibilityReviewEvent.createMany.mockResolvedValue({ count: 1 });
    mockPrisma.visibilityReviewEvent.findMany.mockResolvedValue([]);
    mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
    mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({ formSchema: TENANT_V1 });
    mockPrisma.visibilityFormVersion.findMany.mockResolvedValue([{ version: 1, formSchema: TENANT_V1 }]);
    mockPrisma.visibilityCampaignFormVersion.findUnique.mockImplementation(
      (a: { where: { campaignId_version: { campaignId: string; version: number } } }) =>
        Promise.resolve(
          a.where.campaignId_version.campaignId === 'camp1' && a.where.campaignId_version.version === 1
            ? { clientId: T, version: 1, formSchema: CAMPAIGN_V1 }
            : null,
        ),
    );
    mockPrisma.visibilityCampaignFormVersion.findMany.mockResolvedValue([
      { campaignId: 'camp1', version: 1, formSchema: CAMPAIGN_V1 },
    ]);
    mockPrisma.visibilityCampaignForm.findUnique.mockResolvedValue({ clientId: T, publishedVersion: 1 });
    mockPrisma.visibilityForm.findUnique.mockResolvedValue({ formSchema: TENANT_V1 });
    mockPrisma.visibilityCampaign.findFirst.mockResolvedValue({ id: 'camp1', name: 'Diwali', instructions: null, sampleImageKeys: [] });
    mockPrisma.outlet.findFirst.mockResolvedValue(null);
    mockPrisma.channelPartner.findFirst.mockResolvedValue(null);
    mockPrisma.kycSubmission.findMany.mockResolvedValue([]);
    mockPrisma.client.findUnique.mockResolvedValue(null);
    mockPrisma.user.findFirst.mockResolvedValue(null);
    mockPrisma.user.findMany.mockResolvedValue([]);
    mockPrisma.$transaction.mockImplementation((cb: (tx: typeof mockPrisma) => unknown) => Promise.resolve(cb(mockPrisma)));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VisibilityReviewService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockSettings },
        { provide: NotificationsService, useValue: { writeInApp: jest.fn(), enqueue: jest.fn() } },
        { provide: VisibilityMediaService, useValue: { viewMedia: jest.fn() } },
        { provide: VisibilityGuideService, useValue: { resolveForOutlet: jest.fn().mockResolvedValue(null) } },
      ],
    }).compile();
    review = module.get(VisibilityReviewService);
  });

  describe('shared helper', () => {
    it('isCampaignCaptureRef: only a non-empty string campaignId', () => {
      expect(isCampaignCaptureRef({ campaignId: 'c' })).toBe(true);
      expect(isCampaignCaptureRef({ campaignId: '' })).toBe(false);
      expect(isCampaignCaptureRef({ campaignId: null })).toBe(false);
      expect(isCampaignCaptureRef({})).toBe(false);
    });

    it('loadCampaignFormSchemas: no pairs → no read', async () => {
      const out = await loadCampaignFormSchemas(mockPrisma as never, T, []);
      expect(out.size).toBe(0);
      expect(mockPrisma.visibilityCampaignFormVersion.findMany).not.toHaveBeenCalled();
    });

    it('loadCampaignFormSchemas: ONE tenant-pinned batched read, keyed "<campaignId>:<version>"', async () => {
      const out = await loadCampaignFormSchemas(mockPrisma as never, T, [
        { campaignId: 'camp1', version: 1 },
        { campaignId: 'camp1', version: 1 },
        { campaignId: 'camp2', version: 3 },
      ]);
      expect(mockPrisma.visibilityCampaignFormVersion.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.visibilityCampaignFormVersion.findMany).toHaveBeenCalledWith({
        where: { clientId: T, campaignId: { in: ['camp1', 'camp2'] }, version: { in: [1, 3] } },
        select: { campaignId: true, version: true, formSchema: true },
      });
      expect(out.get(campaignFormKey('camp1', 1))).toEqual(CAMPAIGN_V1);
      expect(out.has(campaignFormKey('camp2', 3))).toBe(false);
    });
  });

  describe('review detail', () => {
    it('campaign capture → the CAMPAIGN form version (photo labels + media from it), never the tenant version', async () => {
      row = capture({ formValues: { photo: 'visibility-media/t1/a.jpg', shelf: 'visibility-media/t1/b.jpg' } });
      const res = (await review.adminGetCapture(gifsy, 'cap1')).capture as unknown as {
        media: Array<{ fieldId: string; label: string }>;
        fieldLabels: Record<string, string>;
      };
      expect(mockPrisma.visibilityCampaignFormVersion.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { campaignId_version: { campaignId: 'camp1', version: 1 } } }),
      );
      expect(mockPrisma.visibilityFormVersion.findUnique).not.toHaveBeenCalled();
      expect(res.media.map((m) => [m.fieldId, m.label])).toEqual([
        ['photo', 'Photo'],
        ['shelf', 'Shelf photo'],
      ]);
      expect(res.fieldLabels).toEqual({ photo: 'Photo', shelf: 'Shelf photo' });
      // Every stored key had a label → no fallback read (tenant form never consulted).
      expect(mockPrisma.visibilityForm.findUnique).not.toHaveBeenCalled();
    });

    it("campaign capture with an unknown key → the label fallback is the campaign's CURRENT form, not the tenant form", async () => {
      row = capture({ formValues: { photo: 'visibility-media/t1/a.jpg', extra: 'x' } });
      await review.adminGetCapture(gifsy, 'cap1');
      expect(mockPrisma.visibilityCampaignForm.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { campaignId: 'camp1' } }),
      );
      expect(mockPrisma.visibilityForm.findUnique).not.toHaveBeenCalled();
    });

    it('a campaign capture whose campaign snapshot is missing → no schema (no media), never the tenant form', async () => {
      row = capture({ formVersion: 9 });
      const res = (await review.adminGetCapture(gifsy, 'cap1')).capture as unknown as { media: unknown[] };
      expect(res.media).toEqual([]);
      expect(mockPrisma.visibilityFormVersion.findUnique).not.toHaveBeenCalled();
    });

    it('a capture of another tenant\'s campaign snapshot is refused by the tenant pin (no schema)', async () => {
      mockPrisma.visibilityCampaignFormVersion.findUnique.mockResolvedValue({ clientId: 'other', version: 1, formSchema: CAMPAIGN_V1 });
      const res = (await review.adminGetCapture(gifsy, 'cap1')).capture as unknown as { media: unknown[] };
      expect(res.media).toEqual([]);
    });

    it('older attempts under the campaign resolve against their own (campaignId, formVersion)', async () => {
      row = capture({
        currentVersion: 2,
        formVersion: 1,
        submissions: [
          { version: 2, formVersion: 1, campaignId: 'camp1', formValues: {}, photoReviews: null, createdAt: new Date() },
          { version: 1, formVersion: 2, campaignId: 'camp1', formValues: {}, photoReviews: null, createdAt: new Date() },
          { version: 0, formVersion: 5, campaignId: null, formValues: {}, photoReviews: null, createdAt: new Date() },
        ],
      });
      await review.adminGetCapture(gifsy, 'cap1');
      const campaignKeys = mockPrisma.visibilityCampaignFormVersion.findUnique.mock.calls.map(
        (c: Array<{ where: { campaignId_version: { campaignId: string; version: number } } }>) => c[0].where.campaignId_version,
      );
      expect(campaignKeys).toEqual([
        { campaignId: 'camp1', version: 1 },
        { campaignId: 'camp1', version: 2 },
      ]);
      // The pre-campaign attempt (no campaignId) is a TENANT form version.
      expect(mockPrisma.visibilityFormVersion.findUnique).toHaveBeenCalledTimes(1);
      expect(mockPrisma.visibilityFormVersion.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { clientId_version: { clientId: T, version: 5 } } }),
      );
    });

    it('Bajaj-style capture (no campaignId) → exactly the tenant reads; the campaign tables are never touched', async () => {
      Object.assign(settings, { visibilityConfig: { frequencyPerMonth: 2, geoFence: { enabled: true, radiusMeters: 50 } } });
      row = capture({ campaignId: null, formValues: { photo: 'visibility-media/t1/a.jpg' } });
      const res = (await review.adminGetCapture(gifsy, 'cap1')).capture as unknown as {
        media: Array<{ fieldId: string; label: string }>;
      };
      expect(mockPrisma.visibilityFormVersion.findUnique).toHaveBeenCalledWith({
        where: { clientId_version: { clientId: T, version: 1 } },
        select: { formSchema: true },
      });
      expect(res.media.map((m) => m.label)).toEqual(['Tenant photo']);
      expect(mockPrisma.visibilityCampaignFormVersion.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityCampaignFormVersion.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityCampaignForm.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('approve completeness', () => {
    it("a campaign capture missing the CAMPAIGN form's required shelf photo stays waiting (tenant form would have approved)", async () => {
      const res = await review.approveAsClient(ho, row as never, { actorRole: 'CLIENT_ADMIN' });
      expect(res.capture.status).toBe('SUBMITTED');
      expect(mockPrisma.visibilityFormVersion.findUnique).not.toHaveBeenCalled();
    });

    it('switch turned OFF later: a leftover campaignId is ignored → the tenant form (exactly the pre-campaign rule)', async () => {
      Object.assign(settings, { visibilityConfig: { frequencyPerMonth: 1, geoFence: { enabled: true, radiusMeters: 50 } } });
      const res = await review.approveAsClient(ho, row as never, { actorRole: 'CLIENT_ADMIN' });
      expect(res.capture.status).toBe('APPROVED');
      expect(mockPrisma.visibilityCampaignFormVersion.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityFormVersion.findUnique).toHaveBeenCalled();
    });

    it('a complete campaign capture (photo + shelf) is approved', async () => {
      row = capture({ formValues: { photo: 'visibility-media/t1/a.jpg', shelf: 'visibility-media/t1/b.jpg' } });
      const res = await review.approveAsClient(ho, row as never, { actorRole: 'CLIENT_ADMIN' });
      expect(res.capture.status).toBe('APPROVED');
    });

    it('Q4: Gifsy per-photo review on a campaigns tenant is refused (view-only) — nothing written, no form read', async () => {
      // (Owner 2027-01-01: the client reviews its own photos; the shared form resolution is covered by the
      // approveAsClient cases above — resolveReviewContext is the same code for both.)
      row = capture({ formValues: { photo: 'visibility-media/t1/a.jpg', shelf: 'visibility-media/t1/b.jpg' } });
      await expect(review.reviewPhoto(gifsy, 'cap1', 'shelf', 'APPROVED')).rejects.toThrow(
        new ForbiddenException(GIFSY_VIEW_ONLY_MESSAGE),
      );
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityFormVersion.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityCampaignFormVersion.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('fraud flags (loadFraudFlags)', () => {
    const cfg = { outletScope: ['SSS'], programs: [], subPrograms: [], geoFence: { radiusMeters: 200 } };
    const fraudCap = (over: Record<string, unknown> = {}) => ({
      id: 'f1', outletId: 'o1', outletCode: 'OC1', outletName: 'O', windowKey: '2026-10-P1', status: 'SUBMITTED',
      formVersion: 1, formValues: {}, geoFenceOk: true, outlet: { latitude: null, longitude: null, partnerId: null },
      ...over,
    });

    it('campaigns on: campaign captures read the campaign versions (one batched read); tenant versions only for the rest', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([fraudCap({ campaignId: 'camp1' }), fraudCap({ id: 'f2', formVersion: 4, campaignId: null })]);
      // S3: 2026-10 must be inside a recorded campaign period (on-without-periods = current month onwards only).
      const onCfg = { ...cfg, campaigns: true, campaignPeriods: [{ fromMonth: '2026-10', toMonth: null }] };
      await loadFraudFlags(mockPrisma as never, T, onCfg as never, '2026-10', new Date(), 1);
      const sel = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select;
      expect(sel.campaignId).toBe(true);
      expect(mockPrisma.visibilityCampaignFormVersion.findMany).toHaveBeenCalledWith({
        where: { clientId: T, campaignId: { in: ['camp1'] }, version: { in: [1] } },
        select: { campaignId: true, version: true, formSchema: true },
      });
      expect(mockPrisma.visibilityFormVersion.findMany).toHaveBeenCalledWith({
        where: { clientId: T, version: { in: [4] } },
        select: { version: true, formSchema: true },
      });
    });

    it('switch off: the same select as before (no campaignId) and the campaign table is never read', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([fraudCap()]);
      await loadFraudFlags(mockPrisma as never, T, cfg as never, '2026-10', new Date(), 1);
      const sel = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select;
      expect('campaignId' in sel).toBe(false);
      expect(mockPrisma.visibilityCampaignFormVersion.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityFormVersion.findMany).toHaveBeenCalledWith({
        where: { clientId: T, version: { in: [1] } },
        select: { version: true, formSchema: true },
      });
    });
  });
});
