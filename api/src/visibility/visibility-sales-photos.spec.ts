/**
 * Sales photo view (owner 2026-11-24) — TENANT-SCOPED via visibilityConfig.salesPhotoViewLevels.
 *
 * Covers: the outlet-status photos (level allowed vs not, reach 403, current month only, OFF = no photo keys — only the approved platform-wide rejection-display fields),
 * the on-demand GET sales/captures/:id/photos (403 / 404 / old month), the media-stream tightening for SALES callers
 * (in reach + current month allowed; out of reach / old month / old version / level not listed → 403; the rep's own
 * pre-submit read-back + form sample images still allowed; admin + OFF tenants untouched), and the pure builder.
 *
 * Run: npx jest src/visibility/visibility-sales-photos.spec.ts
 */
import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { RECAPTURE_PHOTOS_UNAVAILABLE, VisibilityCaptureService } from './visibility-capture.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { VisibilityMediaService } from './visibility-media.service';
import { VisibilityGuideService } from './visibility-guide.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { currentWindowKey, windowsForMonth } from './visibility-window.helper';
import { buildSalesCapturePhotos, captureRejectionDisplay, mediaKeyRefWhere } from './visibility-sales-photos';

const mockPrisma = {
  client: { findUnique: jest.fn() },
  salesUser: { findFirst: jest.fn(), findMany: jest.fn() },
  salesUserAssignment: { findMany: jest.fn() },
  outlet: { findFirst: jest.fn(), findMany: jest.fn() },
  channelPartner: { findFirst: jest.fn() },
  visibilityForm: { findUnique: jest.fn() },
  visibilityFormVersion: { findMany: jest.fn() },
  visibilityCapture: { findFirst: jest.fn(), findMany: jest.fn() },
  visibilityCaptureSubmission: { findFirst: jest.fn(), findMany: jest.fn() },
};
const mockMedia = { uploadMedia: jest.fn() };
const mockTenant = { resolveVisibilityEnabled: jest.fn(), resolveVisibilityCaptureMode: jest.fn() };
const mockSettings = { getEffectiveSettings: jest.fn(), invalidate: jest.fn() };

const user: JwtPayload = { sub: 'u1', role: 'SALES_ASM', clientId: 't1', phone: '9', name: 'Asha' };
const admin: JwtPayload = { sub: 'a1', role: 'CLIENT_ADMIN', clientId: 't1', phone: '8', name: 'Admin' };

const baseConfig = {
  outletScope: ['SSS'],
  frequencyPerMonth: 1,
  allowedSalesLevels: ['XSR', 'SO'],
  geoFence: { enabled: true, radiusMeters: 50 },
  programs: [],
  subPrograms: [],
};
const ON = { ...baseConfig, salesPhotoViewLevels: ['XSR', 'SO', 'ASM'] };

const CUR = currentWindowKey(new Date(), 1); // e.g. 2026-11-P1
const CUR_MONTH_KEYS = windowsForMonth(CUR.slice(0, 7), 1);
const OLD = '2020-01-P1';

const formSchema = {
  fields: [
    { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geoFenceRequired: true, sampleImageKey: 'visibility-media/t1/2026-01/sample.jpg' },
    { id: 'w2', type: 'CAMERA', label: 'Counter', required: false, order: 2 },
    { id: 'note', type: 'TEXT', label: 'Note', required: false, order: 3 },
  ],
};

const KEY1 = 'visibility-media/t1/2026-11/aaa-w1.jpg';
const KEY2 = 'visibility-media/t1/2026-11/bbb-w2.jpg';

function captureRow(over: Record<string, unknown> = {}) {
  return {
    id: 'cap1',
    outletId: 'o1',
    windowKey: CUR,
    status: 'CHANGES_REQUESTED',
    currentVersion: 2,
    formVersion: 4,
    formValues: {
      w1: { key: KEY1, geo: { lat: 12.9, lng: 77.5, accuracy: 10, capturedAt: '2026-11-03T05:00:00.000Z' } },
      w2: KEY2,
      note: 'ok',
    },
    photoReviews: {
      w1: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'g' },
      w2: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x', reviewedByUserId: 'g' },
    },
    rejectionReason: null,
    rejectionReasonCode: null,
    receivedAt: new Date('2026-11-03T05:01:00.000Z'),
    submittedBy: { user: { name: 'Ravi ISR' } },
    ...over,
  };
}

describe('Sales photo view (salesPhotoViewLevels)', () => {
  let service: VisibilityCaptureService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');
    mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: ON });
    mockPrisma.client.findUnique.mockResolvedValue({ features: {} });
    // Caller = ASM su1, whose downline holds o1 only.
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'ASM' } });
    mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null, userId: 'u1' }]);
    mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1' }]);
    mockPrisma.outlet.findFirst.mockResolvedValue({
      id: 'o1', outletCode: 'OC1', name: 'Shop 1', partnerId: 'p1', isActive: true,
      programName: null, programCategory: null, outletType: { code: 'SSS', name: 'Retail' },
    });
    mockPrisma.channelPartner.findFirst.mockResolvedValue({ kycSubmissions: [{ boardPhotoLat: 12.9, boardPhotoLng: 77.5 }] });
    mockPrisma.visibilityForm.findUnique.mockResolvedValue({ formSchema });
    mockPrisma.visibilityFormVersion.findMany.mockResolvedValue([{ version: 4, formSchema }]);
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([captureRow()]);
    mockPrisma.visibilityCapture.findFirst.mockResolvedValue(null);
    mockPrisma.visibilityCaptureSubmission.findFirst.mockResolvedValue(null);
    mockPrisma.visibilityCaptureSubmission.findMany.mockResolvedValue([]);
    mockMedia.uploadMedia.mockResolvedValue({ key: 'k' });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VisibilityCaptureService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StorageService, useValue: {} },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockSettings },
        { provide: VisibilityMediaService, useValue: mockMedia },
        // Not used by these paths (guide images are allowed by key shape alone); provided for DI.
        { provide: VisibilityGuideService, useValue: { isGuideEnabled: jest.fn(), resolveForOutlet: jest.fn() } },
      ],
    }).compile();
    service = module.get(VisibilityCaptureService);
  });

  // ── Outlet card (GET outlet/:id/status) ──────────────────────────────────────────
  describe('getOutletStatus', () => {
    it('allowed level + in reach → the CURRENT version photos per window, with badges, reason, capturedBy — never GPS', async () => {
      const res = await service.getOutletStatus(user, 'o1');
      expect(res).toHaveProperty('photoView', true);
      const w = res.windows.find((x) => x.windowKey === CUR) as unknown as { photos: Record<string, unknown> };
      expect(w.photos).toMatchObject({
        captureId: 'cap1',
        version: 2,
        submittedBy: 'Ravi ISR',
        submittedAt: '2026-11-03T05:01:00.000Z',
        captureReason: null,
        windowClosed: false,
        photos: [
          { fieldId: 'w1', label: 'Window 1', mediaKey: KEY1, status: 'approved', reason: null, capturedAt: '2026-11-03T05:00:00.000Z', fenceStatus: 'inside' },
          { fieldId: 'w2', label: 'Counter', mediaKey: KEY2, status: 'needs_retake', reason: 'Photo is blurry / unclear' },
        ],
      });
      // Versions are read once for all this outlet's captures (by captureId — indexed), never per photo.
      expect(mockPrisma.visibilityCaptureSubmission.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.visibilityCaptureSubmission.findMany.mock.calls[0][0].where).toEqual({
        clientId: 't1', captureId: { in: ['cap1'] },
      });
      expect((w.photos.photos as Array<{ viewPath: string }>)[1].viewPath).toBe(
        `/v1/visibility/captures/media?key=${encodeURIComponent(KEY2)}&c=cap1`,
      );
      // No coordinates anywhere in the response.
      const json = JSON.stringify(res);
      expect(json).not.toMatch(/"lat"|"lng"|captureLat|captureLng|accuracy/);
    });

    it('reads only the CURRENT month windows (never another month)', async () => {
      await service.getOutletStatus(user, 'o1');
      const where = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].where;
      expect(where.windowKey.in).toEqual(CUR_MONTH_KEYS);
      expect(where.windowKey.in).not.toContain(OLD);
    });

    it('level NOT in salesPhotoViewLevels → no photo keys at all', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...ON, salesPhotoViewLevels: ['XSR'] } });
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        { id: 'cap1', windowKey: CUR, status: 'SUBMITTED', currentVersion: 1, rejectionReason: null, photoReviews: null },
      ]);
      const res = await service.getOutletStatus(user, 'o1');
      expect(res).not.toHaveProperty('photoView');
      for (const w of res.windows) expect(w).not.toHaveProperty('photos');
    });

    it('outlet outside the caller team → 403 (unchanged reach rule)', async () => {
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o9' }]);
      await expect(service.getOutletStatus(user, 'o1')).rejects.toThrow(ForbiddenException);
    });

    it('setting UNSET (Deoleo) → no photo keys; only the rejection-display keys are added (platform-wide)', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig });
      const row = { id: 'cap1', windowKey: CUR, status: 'SUBMITTED', currentVersion: 1, rejectionReason: null, rejectionReasonCode: null, formVersion: 4, photoReviews: null };
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([row]);
      const res = await service.getOutletStatus(user, 'o1');
      expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select).toEqual({
        id: true, windowKey: true, status: true, currentVersion: true, rejectionReason: true,
        rejectionReasonCode: true, formVersion: true, photoReviews: true,
      });
      expect(Object.keys(res)).toEqual(['outlet', 'inScope', 'notInScopeReason', 'notApplicable', 'canCapture', 'windows']);
      const w = res.windows.find((x) => x.windowKey === CUR)!;
      expect(Object.keys(w)).toEqual([
        'windowKey', 'startDay', 'endDay', 'closed', 'captureId', 'status', 'currentVersion', 'rejectionReason', 'photoReviews',
        'rejectionReasonText', 'flaggedPhotos', 'state',
      ]);
      expect(w).toMatchObject({ rejectionReasonText: null, flaggedPhotos: [] });
      // No CHANGES_REQUESTED window → no form read at all.
      expect(mockPrisma.visibilityFormVersion.findMany).not.toHaveBeenCalled();
    });

    it('whole-capture REJECTED with a code only → rejectionReasonText = the code label; rejectionReason unchanged (null)', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig });
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        { id: 'cap1', windowKey: CUR, status: 'REJECTED', currentVersion: 1, rejectionReason: null, rejectionReasonCode: 'INCORRECT_POSM', formVersion: 4, photoReviews: null },
      ]);
      const res = await service.getOutletStatus(user, 'o1');
      const w = res.windows.find((x) => x.windowKey === CUR)!;
      expect(w).toMatchObject({ rejectionReason: null, rejectionReasonText: 'Incorrect POSM', flaggedPhotos: [] });
    });

    it('CHANGES_REQUESTED (no photo view) → flaggedPhotos labelled from the capture form version (one form read)', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig });
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([captureRow()]);
      const res = await service.getOutletStatus(user, 'o1');
      const w = res.windows.find((x) => x.windowKey === CUR)!;
      expect(w).toMatchObject({
        rejectionReasonText: null,
        flaggedPhotos: [{ fieldId: 'w2', label: 'Counter', reason: 'Photo is blurry / unclear' }],
      });
      expect(mockPrisma.visibilityFormVersion.findMany).toHaveBeenCalledTimes(1);
    });

    it('photo view ON → the form is read ONCE and shared by the photo build + flagged photos', async () => {
      const res = await service.getOutletStatus(user, 'o1');
      const w = res.windows.find((x) => x.windowKey === CUR)!;
      expect(w.flaggedPhotos).toEqual([{ fieldId: 'w2', label: 'Counter', reason: 'Photo is blurry / unclear' }]);
      expect(mockPrisma.visibilityFormVersion.findMany).toHaveBeenCalledTimes(1);
    });
  });

  // ── Eligible list flag ───────────────────────────────────────────────────────────
  describe('getSalesEligible', () => {
    beforeEach(() => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'ASM' }, subordinates: [] });
      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o1', outletCode: 'OC1', name: 'Shop 1', zone: null, state: null, outletType: { code: 'SSS', name: 'R' } },
      ]);
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
    });

    it('ON for the level → a photoView flag only (photos are never inlined in the list)', async () => {
      const res = await service.getSalesEligible(user);
      expect(res).toHaveProperty('photoView', true);
      expect(res.outlets[0]).not.toHaveProperty('photos');
    });

    it('A3: level not listed → no photoView, but the caller OWN captures carry ownCapture (others do not)', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...ON, salesPhotoViewLevels: ['XSR'] } });
      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o1', outletCode: 'OC1', name: 'Shop 1', zone: null, state: null, outletType: { code: 'SSS', name: 'R' } },
        { id: 'o2', outletCode: 'OC2', name: 'Shop 2', zone: null, state: null, outletType: { code: 'SSS', name: 'R' } },
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1' }, { outletId: 'o2' }]);
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        { outletId: 'o1', id: 'c1', status: 'SUBMITTED', currentVersion: 1, rejectionReason: null, photoReviews: null, submittedBySalesUserId: 'su1' },
        { outletId: 'o2', id: 'c2', status: 'SUBMITTED', currentVersion: 1, rejectionReason: null, photoReviews: null, submittedBySalesUserId: 'su7' },
      ]);
      const res = await service.getSalesEligible(user);
      expect(res).not.toHaveProperty('photoView');
      expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select).toHaveProperty('submittedBySalesUserId', true);
      expect(res.outlets.find((o) => o.outletId === 'o1')).toHaveProperty('ownCapture', true);
      expect(res.outlets.find((o) => o.outletId === 'o2')).not.toHaveProperty('ownCapture');
    });

    it('rejection display: REJECTED code-only / text wins / CHANGES_REQUESTED flagged photos; form read only for CHANGES_REQUESTED', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig });
      mockPrisma.outlet.findMany.mockResolvedValue(
        ['o1', 'o2', 'o3', 'o4'].map((id) => ({ id, outletCode: id, name: id, zone: null, state: null, outletType: { code: 'SSS', name: 'R' } })),
      );
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue(['o1', 'o2', 'o3', 'o4'].map((outletId) => ({ outletId })));
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        { outletId: 'o1', id: 'c1', status: 'REJECTED', currentVersion: 1, formVersion: 4, rejectionReason: null, rejectionReasonCode: 'INCORRECT_POSM', photoReviews: null },
        { outletId: 'o2', id: 'c2', status: 'REJECTED', currentVersion: 1, formVersion: 4, rejectionReason: 'Shelf strip missing', rejectionReasonCode: 'OTHER', photoReviews: null },
        { ...captureRow({ id: 'c3', outletId: 'o3' }) },
        { outletId: 'o4', id: 'c4', status: 'SUBMITTED', currentVersion: 1, formVersion: 4, rejectionReason: null, rejectionReasonCode: null, photoReviews: null },
      ]);
      const res = await service.getSalesEligible(user);
      const by = (id: string) => res.outlets.find((o) => o.outletId === id)!;
      expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select).toMatchObject({ rejectionReasonCode: true, formVersion: true });
      expect(by('o1')).toMatchObject({ rejectionReason: null, rejectionReasonText: 'Incorrect POSM', flaggedPhotos: [] });
      expect(by('o2')).toMatchObject({ rejectionReason: 'Shelf strip missing', rejectionReasonText: 'Other — Shelf strip missing' });
      expect(by('o3')).toMatchObject({
        rejectionReasonText: null,
        flaggedPhotos: [{ fieldId: 'w2', label: 'Counter', reason: 'Photo is blurry / unclear' }],
      });
      expect(by('o4')).toMatchObject({ rejectionReasonText: null, flaggedPhotos: [] });
      // One batched form-version read, for the CHANGES_REQUESTED capture only.
      expect(mockPrisma.visibilityFormVersion.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.visibilityFormVersion.findMany.mock.calls[0][0].where).toEqual({ clientId: 't1', version: { in: [4] } });
    });

    it('no CHANGES_REQUESTED capture → no form read (no extra cost on the list)', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig });
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        { outletId: 'o1', id: 'c1', status: 'REJECTED', currentVersion: 1, formVersion: 4, rejectionReason: null, rejectionReasonCode: 'BLURRY', photoReviews: null },
      ]);
      await service.getSalesEligible(user);
      expect(mockPrisma.visibilityFormVersion.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityForm.findUnique).not.toHaveBeenCalled();
    });

    it('UNSET → no photoView key and no photo select (only the approved platform-wide rejection-display fields are added)', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig });
      const res = await service.getSalesEligible(user);
      expect(res).not.toHaveProperty('photoView');
      expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select).not.toHaveProperty('submittedBySalesUserId');
    });
  });

  // ── GET sales/captures/:captureId/photos ─────────────────────────────────────────
  describe('getSalesCapturePhotos', () => {
    beforeEach(() => mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureRow()));

    it('returns the current version photos for an in-reach current-month capture', async () => {
      const res = await service.getSalesCapturePhotos(user, 'cap1');
      expect(res.captureId).toBe('cap1');
      expect(res.photos.map((p) => p.status)).toEqual(['approved', 'needs_retake']);
      expect(mockPrisma.visibilityCapture.findFirst.mock.calls[0][0].where).toEqual({ id: 'cap1', clientId: 't1' });
    });

    it('level not listed → 403', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...ON, salesPhotoViewLevels: ['XSR'] } });
      await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow('Your role cannot view visibility photos.');
    });

    it("level not listed BUT the caller submitted this capture → its own photos are shown (A3)", async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...ON, salesPhotoViewLevels: ['XSR'] } });
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureRow({ submittedBySalesUserId: 'su1' }));
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o9' }]);
      await expect(service.getSalesCapturePhotos(user, 'cap1')).resolves.toMatchObject({ captureId: 'cap1' });
    });

    it('B3: a v2 merge — the carried-forward approved photo keeps its v1 time + submitter; the new photo is v2', async () => {
      // v1 (Asha SO, 2 Nov) held w1 + an old w2; v2 (Ravi ISR, 3 Nov) re-took w2 only, carrying w1 forward approved.
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(
        captureRow({
          formValues: { w1: KEY1, w2: KEY2 },
          photoReviews: { w1: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'g' } },
          status: 'SUBMITTED',
        }),
      );
      mockPrisma.visibilityCaptureSubmission.findMany.mockResolvedValue([
        { captureId: 'cap1', version: 2, formValues: { w1: KEY1, w2: KEY2 }, createdAt: new Date('2026-11-03T05:01:00.000Z'), submittedBy: { user: { name: 'Ravi ISR' } } },
        { captureId: 'cap1', version: 1, formValues: { w1: KEY1, w2: 'visibility-media/t1/old.jpg' }, createdAt: new Date('2026-11-02T04:00:00.000Z'), submittedBy: { user: { name: 'Asha SO' } } },
      ]);
      const res = await service.getSalesCapturePhotos(user, 'cap1');
      expect(res.submittedBy).toBe('Ravi ISR');
      expect(res.photos).toEqual([
        expect.objectContaining({ fieldId: 'w1', status: 'approved', takenBy: 'Asha SO', capturedAt: '2026-11-02T04:00:00.000Z' }),
        expect.objectContaining({ fieldId: 'w2', status: 'pending', takenBy: 'Ravi ISR', capturedAt: '2026-11-03T05:01:00.000Z' }),
      ]);
    });

    it('feature OFF (unset) → 403', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig });
      await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow(RECAPTURE_PHOTOS_UNAVAILABLE);
    });

    it('photo-view tenant: unknown capture → 404', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(null);
      await expect(service.getSalesCapturePhotos(user, 'nope')).rejects.toThrow(NotFoundException);
    });

    it('outlet outside the team → 403', async () => {
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o9' }]);
      await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow('This outlet is not within your team.');
    });

    it('a capture of another month → 403', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureRow({ windowKey: OLD }));
      await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow("Only this month's visibility photos can be viewed.");
    });

    // ── Re-capture right (owner 2026-12-10, every client — no salesPhotoViewLevels needed) ──
    describe('re-capture right (the rep re-shooting a sent-back capture)', () => {
      // Feature OFF; the caller's level (ASM) may capture.
      const RECAP_OFF = { ...baseConfig, allowedSalesLevels: ['ASM'] };

      it('feature OFF: a CHANGES_REQUESTED capture in reach, current window, capture level → per-field photos', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: RECAP_OFF });
        const res = await service.getSalesCapturePhotos(user, 'cap1');
        expect(res.photos).toEqual([
          expect.objectContaining({ fieldId: 'w1', status: 'approved', viewPath: expect.stringContaining('&c=cap1') }),
          expect.objectContaining({ fieldId: 'w2', status: 'needs_retake', mediaKey: KEY2 }),
        ]);
      });

      it('feature OFF: a whole-capture REJECTED capture is re-capturable too (mirrors resubmit)', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: RECAP_OFF });
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureRow({ status: 'REJECTED', photoReviews: null }));
        await expect(service.getSalesCapturePhotos(user, 'cap1')).resolves.toMatchObject({ captureId: 'cap1' });
      });

      it('feature OFF: SUBMITTED / APPROVED (nothing to re-capture) → 403', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: RECAP_OFF });
        for (const status of ['SUBMITTED', 'APPROVED']) {
          mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureRow({ status }));
          await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow(RECAPTURE_PHOTOS_UNAVAILABLE);
        }
      });

      it('feature OFF: level may NOT capture → 403 (before any team-reach read)', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig }); // ASM not in XSR/SO
        await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow(RECAPTURE_PHOTOS_UNAVAILABLE);
        expect(mockPrisma.salesUserAssignment.findMany).not.toHaveBeenCalled();
        expect(mockPrisma.outlet.findFirst).not.toHaveBeenCalled();
      });

      it('feature OFF: outlet outside the team → 403 (same refusal; the scope read is skipped)', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: RECAP_OFF });
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o9' }]);
        await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow(RECAPTURE_PHOTOS_UNAVAILABLE);
        expect(mockPrisma.outlet.findFirst).not.toHaveBeenCalled();
      });

      it('feature OFF: the submitter alone (no re-capture right) is NOT enough — A3 is a photo-view-tenant rule', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig });
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureRow({ submittedBySalesUserId: 'su1' }));
        await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow(RECAPTURE_PHOTOS_UNAVAILABLE);
      });

      it('an earlier window of this month (frequency 2) is no longer re-capturable → 403', async () => {
        const freq2 = { ...RECAP_OFF, frequencyPerMonth: 2 };
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: freq2 });
        const keys = windowsForMonth(CUR.slice(0, 7), 2);
        const now2 = currentWindowKey(new Date(), 2);
        const other = keys.find((k) => k !== now2)!;
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureRow({ windowKey: other }));
        await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow(RECAPTURE_PHOTOS_UNAVAILABLE);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureRow({ windowKey: now2 }));
        await expect(service.getSalesCapturePhotos(user, 'cap1')).resolves.toMatchObject({ captureId: 'cap1' });
      });

      it('photo-view tenant: level NOT listed for viewing but may re-capture → allowed', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({
          visibilityConfig: { ...ON, allowedSalesLevels: ['ASM'], salesPhotoViewLevels: ['XSR'] },
        });
        await expect(service.getSalesCapturePhotos(user, 'cap1')).resolves.toMatchObject({ captureId: 'cap1' });
      });

      it('feature OFF: an unknown / other-tenant capture id → the SAME 403 as a denied one (no existence probe)', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: RECAP_OFF });
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(null);
        const err = await service.getSalesCapturePhotos(user, 'capOther').catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ForbiddenException);
        expect(err).not.toBeInstanceOf(NotFoundException);
        expect((err as Error).message).toBe(RECAPTURE_PHOTOS_UNAVAILABLE);
        expect(mockPrisma.visibilityCapture.findFirst.mock.calls[0][0].where).toEqual({ id: 'capOther', clientId: 't1' });
        // …and identical to a denied existing capture.
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureRow({ status: 'SUBMITTED' }));
        await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow((err as Error).message);
      });

      it('photo-view tenant: an unknown capture id → 404 (unchanged)', async () => {
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(null);
        await expect(service.getSalesCapturePhotos(user, 'capOther')).rejects.toThrow(NotFoundException);
      });

      it('feature OFF: outlet no longer in visibility scope (deactivated / not-interested / parked / type) → 403', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: RECAP_OFF });
        mockPrisma.outlet.findFirst.mockResolvedValue(null); // visibilityUniverseWhere excludes it
        await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow(RECAPTURE_PHOTOS_UNAVAILABLE);
        const where = mockPrisma.outlet.findFirst.mock.calls[0][0].where;
        expect(where.AND[0]).toEqual({ id: 'o1' });
      });

      it('feature OFF: an empty outletScope (nothing in scope) → 403 without an outlet read', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...RECAP_OFF, outletScope: [] } });
        await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow(RECAPTURE_PHOTOS_UNAVAILABLE);
        expect(mockPrisma.outlet.findFirst).not.toHaveBeenCalled();
      });

      it('feature OFF: tenant not in photo-approval mode → 403', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: RECAP_OFF });
        mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('AMOUNT_UPLOAD');
        await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow(RECAPTURE_PHOTOS_UNAVAILABLE);
      });

      it('photo-view tenant: re-capture level but outlet out of scope → falls back to the view rule (level not listed → 403)', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({
          visibilityConfig: { ...ON, allowedSalesLevels: ['ASM'], salesPhotoViewLevels: ['XSR'] },
        });
        mockPrisma.outlet.findFirst.mockResolvedValue(null);
        await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow('Your role cannot view visibility photos.');
      });

      it('photo-view tenant: re-capture level but not photo-approval mode → falls back to the view rule (403)', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({
          visibilityConfig: { ...ON, allowedSalesLevels: ['ASM'], salesPhotoViewLevels: ['XSR'] },
        });
        mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('AMOUNT_UPLOAD');
        await expect(service.getSalesCapturePhotos(user, 'cap1')).rejects.toThrow('Your role cannot view visibility photos.');
      });
    });
  });

  // ── Media-stream tightening (GET captures/media) — FAIL-CLOSED ───────────────────
  describe('assertSalesMediaAccess', () => {
    const CUR_MONTH = CUR.slice(0, 7);
    const OWN_KEY = `visibility-media/t1/u/u1/${CUR_MONTH}/abc-w1.jpg`;
    beforeEach(() => {
      // findMany here = the current-month lookup; default: KEY1 sits on cap1 (o1, in reach), submitted by someone else.
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        { outletId: 'o1', formValues: captureRow().formValues, submittedBySalesUserId: 'su9' },
      ]);
    });

    it('in reach + current month + level listed → allowed (indexed current-month lookup only)', async () => {
      await expect(service.assertSalesMediaAccess(user, KEY1)).resolves.toBeUndefined();
      const where = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].where;
      expect(where.windowKey.in).toEqual(CUR_MONTH_KEYS);
      expect(where.OR).toEqual(mediaKeyRefWhere(['w1', 'w2'], KEY1));
      // No all-history scans any more.
      expect(mockPrisma.visibilityCapture.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityCaptureSubmission.findFirst).not.toHaveBeenCalled();
    });

    it('caches the field ids + team reach: a second image needs no form-version / hierarchy reads', async () => {
      await service.assertSalesMediaAccess(user, KEY1);
      await service.assertSalesMediaAccess(user, KEY2);
      expect(mockPrisma.visibilityFormVersion.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.salesUserAssignment.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.visibilityCapture.findMany).toHaveBeenCalledTimes(2);
    });

    it('outlet out of reach → 403', async () => {
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o9' }]);
      await expect(service.assertSalesMediaAccess(user, KEY1)).rejects.toThrow(ForbiddenException);
    });

    it('level not listed → 403', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...ON, salesPhotoViewLevels: ['XSR'] } });
      await expect(service.assertSalesMediaAccess(user, KEY1)).rejects.toThrow(ForbiddenException);
    });

    it('A3: level not listed and out of reach, but the caller submitted that capture → allowed', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...ON, salesPhotoViewLevels: ['XSR'] } });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o9' }]);
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        { outletId: 'o1', formValues: captureRow().formValues, submittedBySalesUserId: 'su1' },
      ]);
      await expect(service.assertSalesMediaAccess(user, KEY1)).resolves.toBeUndefined();
    });

    it('re-capture right: level not listed for viewing, but may re-capture this sent-back capture → allowed', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({
        visibilityConfig: { ...ON, allowedSalesLevels: ['ASM'], salesPhotoViewLevels: ['XSR'] },
      });
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        { outletId: 'o1', formValues: captureRow().formValues, submittedBySalesUserId: 'su9', status: 'CHANGES_REQUESTED', windowKey: CUR },
      ]);
      await expect(service.assertSalesMediaAccess(user, KEY2)).resolves.toBeUndefined();
      expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select).toMatchObject({ status: true, windowKey: true });
    });

    it('re-capture right needs ALL of: sent back + capture level + team reach (else 403)', async () => {
      const cfg = { ...ON, allowedSalesLevels: ['ASM'], salesPhotoViewLevels: ['XSR'] };
      const row = (over: Record<string, unknown>) => [
        { outletId: 'o1', formValues: captureRow().formValues, submittedBySalesUserId: 'su9', status: 'CHANGES_REQUESTED', windowKey: CUR, ...over },
      ];
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: cfg });
      mockPrisma.visibilityCapture.findMany.mockResolvedValue(row({ status: 'SUBMITTED' }));
      await expect(service.assertSalesMediaAccess(user, KEY1)).rejects.toThrow(ForbiddenException);
      mockPrisma.visibilityCapture.findMany.mockResolvedValue(row({ outletId: 'o9' }));
      await expect(service.assertSalesMediaAccess(user, KEY1)).rejects.toThrow(ForbiddenException);
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...cfg, allowedSalesLevels: ['XSR'] } });
      mockPrisma.visibilityCapture.findMany.mockResolvedValue(row({}));
      await expect(service.assertSalesMediaAccess(user, KEY1)).rejects.toThrow(ForbiddenException);
    });

    it('re-capture right needs the outlet still in visibility scope + photo-approval mode (else 403)', async () => {
      const cfg = { ...ON, allowedSalesLevels: ['ASM'], salesPhotoViewLevels: ['XSR'] };
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: cfg });
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        { outletId: 'o1', formValues: captureRow().formValues, submittedBySalesUserId: 'su9', status: 'CHANGES_REQUESTED', windowKey: CUR },
      ]);
      mockPrisma.outlet.findFirst.mockResolvedValue(null); // deactivated / out of scope
      await expect(service.assertSalesMediaAccess(user, KEY1)).rejects.toThrow(ForbiddenException);
    });

    it('re-capture right: not in photo-approval mode → 403', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({
        visibilityConfig: { ...ON, allowedSalesLevels: ['ASM'], salesPhotoViewLevels: ['XSR'] },
      });
      mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('AMOUNT_UPLOAD');
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        { outletId: 'o1', formValues: captureRow().formValues, submittedBySalesUserId: 'su9', status: 'CHANGES_REQUESTED', windowKey: CUR },
      ]);
      await expect(service.assertSalesMediaAccess(user, KEY1)).rejects.toThrow(ForbiddenException);
    });

    it('re-capture right: reach + mode/scope are cached — a second image needs no hierarchy / outlet reads', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({
        visibilityConfig: { ...ON, allowedSalesLevels: ['ASM'], salesPhotoViewLevels: ['XSR'] },
      });
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([
        { outletId: 'o1', formValues: captureRow().formValues, submittedBySalesUserId: 'su9', status: 'CHANGES_REQUESTED', windowKey: CUR },
      ]);
      await expect(service.assertSalesMediaAccess(user, KEY1)).resolves.toBeUndefined();
      await expect(service.assertSalesMediaAccess(user, KEY2)).resolves.toBeUndefined();
      expect(mockPrisma.salesUserAssignment.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.outlet.findFirst).toHaveBeenCalledTimes(1);
    });

    it('not on a current-month current version (old month / replaced photo / unknown) → 403', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
      await expect(service.assertSalesMediaAccess(user, KEY1)).rejects.toThrow(ForbiddenException);
    });

    it('an OLD-FORMAT unattached upload (ownership cannot be proven) → 403', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
      await expect(service.assertSalesMediaAccess(user, `visibility-media/t1/${CUR_MONTH}/new.jpg`)).rejects.toThrow(ForbiddenException);
    });

    it('the caller OWN upload of this month → allowed without any capture lookup', async () => {
      await expect(service.assertSalesMediaAccess(user, OWN_KEY)).resolves.toBeUndefined();
      expect(mockPrisma.visibilityCapture.findMany).not.toHaveBeenCalled();
    });

    it('the caller own upload of an OLDER month, or another user upload → 403', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
      await expect(service.assertSalesMediaAccess(user, 'visibility-media/t1/u/u1/2020-01/old.jpg')).rejects.toThrow(ForbiddenException);
      await expect(service.assertSalesMediaAccess(user, `visibility-media/t1/u/u2/${CUR_MONTH}/x.jpg`)).rejects.toThrow(ForbiddenException);
    });

    it('a /vendor-import/ key not on a current-month capture → 403; a path with .. → 403', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
      await expect(service.assertSalesMediaAccess(user, 'visibility-media/t1/vendor-import/a.jpg')).rejects.toThrow(ForbiddenException);
      await expect(service.assertSalesMediaAccess(user, `visibility-media/t1/u/u1/${CUR_MONTH}/../../x.jpg`)).rejects.toThrow(ForbiddenException);
    });

    it('a form with no photo field → 403 (fail closed)', async () => {
      mockPrisma.visibilityForm.findUnique.mockResolvedValue({ formSchema: { fields: [] } });
      mockPrisma.visibilityFormVersion.findMany.mockResolvedValue([]);
      await expect(service.assertSalesMediaAccess(user, KEY1)).rejects.toThrow(ForbiddenException);
    });

    it('the form sample image → allowed without any capture lookup', async () => {
      await expect(service.assertSalesMediaAccess(user, 'visibility-media/t1/2026-01/sample.jpg')).resolves.toBeUndefined();
      expect(mockPrisma.visibilityCapture.findMany).not.toHaveBeenCalled();
    });

    it('Visibility Guide: an own-tenant guide image → allowed without any capture / form / reach lookup', async () => {
      await expect(service.assertSalesMediaAccess(user, 'visibility-media/t1/guide/2026-12/abc.jpg')).resolves.toBeUndefined();
      expect(mockPrisma.visibilityCapture.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityFormVersion.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.salesUserAssignment.findMany).not.toHaveBeenCalled();
    });

    it('Visibility Guide exception is ONLY for well-formed guide keys of the caller tenant', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
      // Traversal / malformed guide paths fall through to the normal checks → 403.
      await expect(service.assertSalesMediaAccess(user, 'visibility-media/t1/guide/../2026-11/x.jpg')).rejects.toThrow(ForbiddenException);
      await expect(service.assertSalesMediaAccess(user, 'visibility-media/t1/guide/')).rejects.toThrow(ForbiddenException);
      await expect(service.assertSalesMediaAccess(user, 'visibility-media/t1/guidex/a.jpg')).rejects.toThrow(ForbiddenException);
      // A capture photo outside /guide/ is unaffected (still needs a current-month capture).
      await expect(service.assertSalesMediaAccess(user, `visibility-media/t1/${CUR_MONTH}/guide.jpg`)).rejects.toThrow(ForbiddenException);
    });

    it('a substring look-alike in a row is not a match (exact key only) → 403', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([{ outletId: 'o1', formValues: { w2: `${KEY1}x` } }]);
      await expect(service.assertSalesMediaAccess(user, KEY1)).rejects.toThrow(ForbiddenException);
    });

    it('admin roles are unchanged (no checks at all)', async () => {
      await expect(service.assertSalesMediaAccess(admin, KEY1)).resolves.toBeUndefined();
      await expect(service.assertSalesMediaAccess({ ...admin, role: 'GIFSY_ADMIN' }, KEY1)).resolves.toBeUndefined();
      expect(mockSettings.getEffectiveSettings).not.toHaveBeenCalled();
    });

    it('tenant with the setting UNSET → unchanged (no lookups, allowed)', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig });
      await expect(service.assertSalesMediaAccess(user, `visibility-media/t1/${CUR_MONTH}/new.jpg`)).resolves.toBeUndefined();
      expect(mockPrisma.visibilityForm.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityCapture.findMany).not.toHaveBeenCalled();
    });

    it('tenant with the setting UNSET → still a no-op even for a re-capture key (no reach / scope / mode reads)', async () => {
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...baseConfig, allowedSalesLevels: ['ASM'] } });
      await expect(service.assertSalesMediaAccess(user, KEY1, 'cap1')).resolves.toBeUndefined();
      expect(mockPrisma.visibilityCapture.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.salesUserAssignment.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.outlet.findFirst).not.toHaveBeenCalled();
      expect(mockTenant.resolveVisibilityCaptureMode).not.toHaveBeenCalled();
    });

    it('another tenant key is left to viewMedia (its existing 403)', async () => {
      await expect(service.assertSalesMediaAccess(user, 'visibility-media/t2/x.jpg')).resolves.toBeUndefined();
      expect(mockSettings.getEffectiveSettings).not.toHaveBeenCalled();
    });

    it('A2: a capture-id hint → one primary-key read, no month scan; a wrong hint falls back to the scan', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({ outletId: 'o1', formValues: captureRow().formValues, submittedBySalesUserId: 'su9' });
      await expect(service.assertSalesMediaAccess(user, KEY1, 'cap1')).resolves.toBeUndefined();
      expect(mockPrisma.visibilityCapture.findFirst.mock.calls[0][0].where).toEqual({
        id: 'cap1', clientId: 't1', windowKey: { in: CUR_MONTH_KEYS },
      });
      expect(mockPrisma.visibilityCapture.findMany).not.toHaveBeenCalled();
      // Hint row does not hold the key → the scan decides.
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({ outletId: 'o1', formValues: { w1: 'other' }, submittedBySalesUserId: 'su9' });
      await expect(service.assertSalesMediaAccess(user, KEY1, 'capX')).resolves.toBeUndefined();
      expect(mockPrisma.visibilityCapture.findMany).toHaveBeenCalledTimes(1);
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
      await expect(service.assertSalesMediaAccess(user, KEY1, 'capX')).rejects.toThrow(ForbiddenException);
    });

    describe('N2: the UTC-month form of an own key only between 00:00 and 05:30 IST on the 1st', () => {
      const at = (iso: string) => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] });
        jest.setSystemTime(new Date(iso));
      };
      afterEach(() => jest.useRealTimers());
      const NOV_KEY = 'visibility-media/t1/u/u1/2026-11/late-night.jpg';

      it('01:30 IST on 1 Dec (UTC still 30 Nov) → the Nov-stamped own key is allowed', async () => {
        at('2026-11-30T20:00:00.000Z');
        await expect(service.assertSalesMediaAccess(user, NOV_KEY)).resolves.toBeUndefined();
      });

      it('11:30 IST on 1 Dec → the Nov-stamped own key is refused (IST month only)', async () => {
        at('2026-12-01T06:00:00.000Z');
        mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
        await expect(service.assertSalesMediaAccess(user, NOV_KEY)).rejects.toThrow(ForbiddenException);
        await expect(service.assertSalesMediaAccess(user, 'visibility-media/t1/u/u1/2026-12/x.jpg')).resolves.toBeUndefined();
      });
    });

    it('private caching only for a sales caller of a photo-view tenant', async () => {
      await expect(service.salesMediaCacheable(user)).resolves.toBe(true);
      await expect(service.salesMediaCacheable(admin)).resolves.toBe(false);
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig });
      await expect(service.salesMediaCacheable(user)).resolves.toBe(false);
    });
  });

  // ── Sales upload key carries the uploader only on photo-view tenants ────────────
  describe('uploadCaptureMedia', () => {
    it('photo-view tenant → owner-foldered key; unset tenant → exactly the old call', async () => {
      const file = { buffer: Buffer.from('x') } as Express.Multer.File;
      await service.uploadCaptureMedia(user, file);
      expect(mockMedia.uploadMedia).toHaveBeenLastCalledWith(user, file, { ownerFolder: true });
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: baseConfig });
      await service.uploadCaptureMedia(user, file);
      expect(mockMedia.uploadMedia).toHaveBeenLastCalledWith(user, file);
    });
  });

  // ── Pure builder ─────────────────────────────────────────────────────────────────
  describe('buildSalesCapturePhotos', () => {
    it('whole-capture REJECTED → every photo needs re-take; the reason is given ONCE (captureReason)', () => {
      const out = buildSalesCapturePhotos(
        captureRow({ status: 'REJECTED', photoReviews: null, rejectionReason: null, rejectionReasonCode: 'WRONG_OUTLET' }) as never,
        formSchema as never,
        null,
      );
      expect(out.captureReason).toBe('Wrong outlet');
      expect(out.photos.map((p) => [p.status, p.reason])).toEqual([
        ['needs_retake', null],
        ['needs_retake', null],
      ]);
      expect(out.photos[0]).not.toHaveProperty('fenceStatus'); // no policy → no fence word
    });

    it('whole-capture REJECTED with every photo stamped (the real reject shape) → the reason ONCE, never per photo', () => {
      const stamp = { status: 'REJECTED', reasonCode: 'INCORRECT_POSM', reason: 'Old poster', reviewedAt: 'x', reviewedByUserId: 'g' };
      const out = buildSalesCapturePhotos(
        captureRow({
          status: 'REJECTED', rejectionReasonCode: 'INCORRECT_POSM', rejectionReason: 'Old poster',
          photoReviews: { w1: stamp, w2: stamp },
        }) as never,
        formSchema as never,
        null,
      );
      expect(out.captureReason).toBe('Incorrect POSM — Old poster');
      expect(out.photos.map((p) => [p.status, p.reason])).toEqual([
        ['needs_retake', null],
        ['needs_retake', null],
      ]);
    });

    it('SUBMITTED with no reviews → pending; APPROVED whole-capture → approved; windowClosed is passed through', () => {
      const sub = buildSalesCapturePhotos(captureRow({ status: 'SUBMITTED', photoReviews: null }) as never, formSchema as never, null, { windowClosed: true });
      expect(sub.photos.map((p) => p.status)).toEqual(['pending', 'pending']);
      expect(sub.windowClosed).toBe(true);
      const ok = buildSalesCapturePhotos(captureRow({ status: 'APPROVED', photoReviews: null }) as never, formSchema as never, null);
      expect(ok.photos.map((p) => p.status)).toEqual(['approved', 'approved']);
      expect(ok.windowClosed).toBe(false);
    });
  });

  // ── Pure rejection display (rep-facing "why was this sent back") ─────────────────
  describe('captureRejectionDisplay', () => {
    const rej = (over: Record<string, unknown>) =>
      ({ status: 'REJECTED', rejectionReason: null, rejectionReasonCode: null, photoReviews: null, ...over }) as never;

    it('code only → the code label', () => {
      expect(captureRejectionDisplay(rej({ rejectionReasonCode: 'INCORRECT_POSM' }), null)).toEqual({
        rejectionReasonText: 'Incorrect POSM', flaggedPhotos: [],
      });
    });
    it('text only → the text (trimmed)', () => {
      expect(captureRejectionDisplay(rej({ rejectionReason: '  Board is torn ' }), null).rejectionReasonText).toBe('Board is torn');
    });
    it('both → "Code label — words" (the admin queue / re-capture form format)', () => {
      expect(
        captureRejectionDisplay(rej({ rejectionReason: 'Old campaign poster', rejectionReasonCode: 'INCORRECT_POSM' }), null).rejectionReasonText,
      ).toBe('Incorrect POSM — Old campaign poster');
    });
    it('OTHER with no words → "Other (no details given)"; OTHER with words → "Other — words"', () => {
      expect(captureRejectionDisplay(rej({ rejectionReasonCode: 'OTHER' }), null).rejectionReasonText).toBe('Other (no details given)');
      expect(captureRejectionDisplay(rej({ rejectionReasonCode: 'OTHER', rejectionReason: ' ' }), null).rejectionReasonText).toBe('Other (no details given)');
      expect(captureRejectionDisplay(rej({ rejectionReasonCode: 'OTHER', rejectionReason: 'Shop shut' }), null).rejectionReasonText).toBe('Other — Shop shut');
      const cr = captureRejectionDisplay(
        rej({ status: 'CHANGES_REQUESTED', photoReviews: { w1: { status: 'REJECTED', reasonCode: 'OTHER', reviewedAt: 'x', reviewedByUserId: 'g' } } }),
        formSchema as never,
      );
      expect(cr.flaggedPhotos).toEqual([{ fieldId: 'w1', label: 'Window 1', reason: 'Other (no details given)' }]);
    });
    it('unknown code → the raw code (never blank); neither → null (the app shows "no reason recorded")', () => {
      expect(captureRejectionDisplay(rej({ rejectionReasonCode: 'LEGACY_X' }), null).rejectionReasonText).toBe('LEGACY_X');
      expect(captureRejectionDisplay(rej({ rejectionReason: '   ' }), null).rejectionReasonText).toBeNull();
    });
    it('not REJECTED / no capture → null + [] (a stale reason on another status is never shown)', () => {
      expect(captureRejectionDisplay(rej({ status: 'SUBMITTED', rejectionReasonCode: 'BLURRY' }), null)).toEqual({
        rejectionReasonText: null, flaggedPhotos: [],
      });
      expect(captureRejectionDisplay(null, null)).toEqual({ rejectionReasonText: null, flaggedPhotos: [] });
    });
    it('whole REJECTED stamps every photo → no flaggedPhotos (the reason is shown once)', () => {
      const out = captureRejectionDisplay(
        rej({
          rejectionReasonCode: 'BLURRY',
          photoReviews: { w1: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x', reviewedByUserId: 'g' } },
        }),
        formSchema as never,
      );
      expect(out.flaggedPhotos).toEqual([]);
    });
    it('CHANGES_REQUESTED per-photo: form order + label, text wins, code label, no reason → null, unknown field → "Photo"', () => {
      const out = captureRejectionDisplay(
        rej({
          status: 'CHANGES_REQUESTED',
          photoReviews: {
            gone: { status: 'REJECTED', reasonCode: 'DUPLICATE_PHOTO', reviewedAt: 'x', reviewedByUserId: 'g' },
            w2: { status: 'REJECTED', reasonCode: 'BLURRY', reason: 'Too dark', reviewedAt: 'x', reviewedByUserId: 'g' },
            w1: { status: 'REJECTED', reviewedAt: 'x', reviewedByUserId: 'g' },
            note: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'g' },
          },
        }),
        formSchema as never,
      );
      expect(out).toEqual({
        rejectionReasonText: null,
        flaggedPhotos: [
          { fieldId: 'w1', label: 'Window 1', reason: null },
          { fieldId: 'w2', label: 'Counter', reason: 'Photo is blurry / unclear — Too dark' },
          { fieldId: 'gone', label: 'Photo', reason: 'Duplicate photo' },
        ],
      });
    });
    it('CHANGES_REQUESTED with no form → every flagged photo labelled "Photo"', () => {
      const out = captureRejectionDisplay(
        rej({ status: 'CHANGES_REQUESTED', photoReviews: { w2: { status: 'REJECTED', reasonCode: 'GEO_MISMATCH', reviewedAt: 'x', reviewedByUserId: 'g' } } }),
        null,
      );
      expect(out.flaggedPhotos).toEqual([{ fieldId: 'w2', label: 'Photo', reason: 'Location mismatch' }]);
    });
  });
  // ── Previous attempts (owner 2026-12-22) ─────────────────────────────────────────
  describe('previous attempts — history endpoint, photo beside the reason, older-photo media access', () => {
    const OLD_KEY2 = 'visibility-media/t1/2026-11/old-w2.jpg';
    const v1 = { captureId: 'cap1', version: 1, formVersion: 4, formValues: { w1: { key: KEY1 }, w2: OLD_KEY2 }, photoReviews: null, createdAt: new Date('2026-11-02T05:00:00.000Z'), submittedBy: { user: { name: 'Ravi ISR' } } };
    const v2 = { captureId: 'cap1', version: 2, formVersion: 4, formValues: captureRow().formValues, photoReviews: captureRow().photoReviews, createdAt: new Date('2026-11-03T05:00:00.000Z'), submittedBy: { user: { name: 'Ravi ISR' } } };
    const events = [
      { id: 'e1', version: 1, action: 'PHOTO_APPROVED', fieldId: 'w1', reasonCode: null, reason: null, createdAt: new Date('2026-11-02T06:00:00.000Z') },
      { id: 'e2', version: 1, action: 'PHOTO_REJECTED', fieldId: 'w2', reasonCode: 'POSM_NOT_VISIBLE', reason: null, createdAt: new Date('2026-11-02T06:00:00.000Z') },
      { id: 'e3', version: 2, action: 'PHOTO_REJECTED', fieldId: 'w2', reasonCode: 'BLURRY', reason: null, createdAt: new Date('2026-11-03T06:00:00.000Z') },
    ];

    describe('getSalesCaptureHistory', () => {
      beforeEach(() => {
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureRow({ submittedBySalesUserId: 'su9' }));
        mockPrisma.visibilityCaptureSubmission.findMany.mockResolvedValue([v1, v2]);
        (mockPrisma as unknown as Record<string, unknown>).visibilityReviewEvent = { findMany: jest.fn().mockResolvedValue(events) };
      });

      it('allowed viewer (listed level + team) → per photo, oldest → newest, decision + reason; reviewer = role word', async () => {
        const res = await service.getSalesCaptureHistory(user, 'cap1');
        expect(res).toMatchObject({ captureId: 'cap1', windowKey: CUR, currentVersion: 2, status: 'CHANGES_REQUESTED' });
        const w2 = res.photos.find((p) => p.fieldId === 'w2')!;
        expect(w2.label).toBe('Counter');
        expect(w2.attempts.map((a) => [a.mediaKey, a.decision, a.reasonText, a.reviewer, a.current])).toEqual([
          [OLD_KEY2, 'REJECTED', 'POSM not visible', 'Reviewer', false],
          [KEY2, 'REJECTED', 'Photo is blurry / unclear', 'Reviewer', true],
        ]);
        expect(res.photos.find((p) => p.fieldId === 'w1')!.attempts).toHaveLength(1);
        // Never asks for reviewer identity columns.
        const sel = ((mockPrisma as unknown as { visibilityReviewEvent: { findMany: jest.Mock } }).visibilityReviewEvent.findMany.mock.calls[0][0]).select;
        expect(sel).not.toHaveProperty('actorName');
        expect(sel).not.toHaveProperty('actorUserId');
      });

      it('non-team rep (listed level, outlet out of reach, not submitter, cannot re-capture) → 403', async () => {
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o9' }]);
        await expect(service.getSalesCaptureHistory(user, 'cap1')).rejects.toThrow(ForbiddenException);
      });

      it('another tenant / unknown capture → 404 (photo-view tenant), never read', async () => {
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(null);
        await expect(service.getSalesCaptureHistory(user, 'capX')).rejects.toThrow(NotFoundException);
        expect(mockPrisma.visibilityCapture.findFirst.mock.calls[0][0].where).toEqual({ id: 'capX', clientId: 't1' });
      });

      it('a capture of another month → 403', async () => {
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureRow({ windowKey: OLD }));
        await expect(service.getSalesCaptureHistory(user, 'cap1')).rejects.toThrow(ForbiddenException);
      });

      it('feature OFF: the rep with the re-capture right gets the history; without it → 403', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...baseConfig, allowedSalesLevels: ['ASM'] } });
        await expect(service.getSalesCaptureHistory(user, 'cap1')).resolves.toMatchObject({ captureId: 'cap1' });
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...baseConfig } });
        await expect(service.getSalesCaptureHistory(user, 'cap1')).rejects.toThrow(ForbiddenException);
      });
    });

    describe('rejectionPhotos on the list + outlet card', () => {
      it('getOutletStatus (photo view) → the rejected photo + previous count; versions read ONCE', async () => {
        mockPrisma.visibilityCaptureSubmission.findMany.mockResolvedValue([v1, v2]);
        const res = await service.getOutletStatus(user, 'o1');
        const w = res.windows.find((x: { windowKey: string }) => x.windowKey === CUR) as Record<string, unknown>;
        expect(w.rejectionPhotos).toEqual([
          { fieldId: 'w2', label: 'Counter', reason: 'Photo is blurry / unclear', viewPath: expect.stringContaining('&c=cap1'), previousAttempts: 1 },
        ]);
        expect(mockPrisma.visibilityCaptureSubmission.findMany).toHaveBeenCalledTimes(1);
      });

      it('outlet card + list photoReviews never carry the reviewer user id', async () => {
        const res = await service.getOutletStatus(user, 'o1');
        const w = res.windows.find((x: { windowKey: string }) => x.windowKey === CUR) as Record<string, unknown>;
        expect(w.photoReviews).toEqual({
          w1: { status: 'APPROVED', reviewedAt: 'x' },
          w2: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x' },
        });
        expect(JSON.stringify(res)).not.toContain('reviewedByUserId');
      });

      it('getOutletStatus: feature OFF and the caller cannot re-capture → no rejectionPhotos key', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...baseConfig } }); // ASM not a capture level
        const res = await service.getOutletStatus(user, 'o1');
        const w = res.windows.find((x: { windowKey: string }) => x.windowKey === CUR) as Record<string, unknown>;
        expect(w).not.toHaveProperty('rejectionPhotos');
      });

      it('getSalesEligible: feature OFF but the caller may re-capture → rejectionPhotos on the sent-back row', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...baseConfig, allowedSalesLevels: ['ASM'] } });
        mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'ASM' }, subordinates: [] });
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1', salesUser: { userId: 'u1' } }]);
        mockPrisma.outlet.findMany.mockResolvedValue([{ id: 'o1', outletCode: 'OC1', name: 'Shop 1', outletType: { code: 'SSS', name: 'Retail' } }]);
        mockPrisma.visibilityCapture.findMany.mockImplementation((args: { select?: Record<string, unknown> }) =>
          Promise.resolve(args?.select && 'formValues' in args.select && !('status' in args.select)
            ? [{ id: 'cap1', formValues: captureRow().formValues }]
            : [captureRow()]),
        );
        mockPrisma.visibilityCaptureSubmission.findMany.mockResolvedValue([v1, v2]);
        const res = await service.getSalesEligible(user);
        expect(res.outlets[0]).toMatchObject({
          rejectionPhotos: [expect.objectContaining({ fieldId: 'w2', previousAttempts: 1 })],
        });
      });

      it('getSalesEligible: feature OFF and NOT a capture level → no rejectionPhotos (text reason only, as before)', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...baseConfig } });
        mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'ASM' }, subordinates: [] });
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1', salesUser: { userId: 'u1' } }]);
        mockPrisma.outlet.findMany.mockResolvedValue([{ id: 'o1', outletCode: 'OC1', name: 'Shop 1', outletType: { code: 'SSS', name: 'Retail' } }]);
        const res = await service.getSalesEligible(user);
        expect(res.outlets[0]).not.toHaveProperty('rejectionPhotos');
        expect(mockPrisma.visibilityCaptureSubmission.findMany).not.toHaveBeenCalled();
      });
    });

    describe('assertSalesMediaAccess — an OLDER version photo', () => {
      const capRow = (over: Record<string, unknown> = {}) => ({
        outletId: 'o1', formValues: captureRow().formValues, submittedBySalesUserId: 'su9', status: 'CHANGES_REQUESTED', windowKey: CUR, ...over,
      });
      beforeEach(() => {
        // 1st findMany = current-version scan (miss); 2nd = the captures of the versions that hold the key.
        mockPrisma.visibilityCapture.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([capRow()]);
        mockPrisma.visibilityCaptureSubmission.findMany.mockResolvedValue([{ captureId: 'cap1', formValues: v1.formValues }]);
      });

      it('allowed viewer (listed level + team) → an older attempt of a current-month capture is allowed', async () => {
        await expect(service.assertSalesMediaAccess(user, OLD_KEY2)).resolves.toBeUndefined();
        const where = mockPrisma.visibilityCaptureSubmission.findMany.mock.calls[0][0].where;
        expect(where).toMatchObject({ clientId: 't1', windowKey: { in: CUR_MONTH_KEYS } });
        expect(mockPrisma.visibilityCapture.findMany.mock.calls[1][0].where).toEqual({ id: { in: ['cap1'] }, clientId: 't1', windowKey: { in: CUR_MONTH_KEYS } });
      });

      it('with the capture hint → that capture versions only (by captureId), and NO month-wide scan', async () => {
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(capRow()); // current version does NOT hold OLD_KEY2
        mockPrisma.visibilityCapture.findMany.mockReset().mockResolvedValue([capRow()]);
        await expect(service.assertSalesMediaAccess(user, OLD_KEY2, 'cap1')).resolves.toBeUndefined();
        expect(mockPrisma.visibilityCaptureSubmission.findMany.mock.calls[0][0].where).toEqual({
          clientId: 't1', captureId: 'cap1', windowKey: { in: CUR_MONTH_KEYS },
        });
        // The only capture findMany is the by-id read of the hinted capture — never the month scan (no OR filter).
        expect(mockPrisma.visibilityCapture.findMany).toHaveBeenCalledTimes(1);
        expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].where).not.toHaveProperty('OR');
      });

      it('non-team rep → 403 for the older photo too', async () => {
        mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o9' }]);
        await expect(service.assertSalesMediaAccess(user, OLD_KEY2)).rejects.toThrow(ForbiddenException);
      });

      it('level not listed and no re-capture right → 403 (a capture they cannot see)', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...ON, salesPhotoViewLevels: ['XSR'] } });
        await expect(service.assertSalesMediaAccess(user, OLD_KEY2)).rejects.toThrow(ForbiddenException);
      });

      it('older photo of another month / not on any version this month → 403 (versions are month-filtered)', async () => {
        mockPrisma.visibilityCaptureSubmission.findMany.mockResolvedValue([]);
        await expect(service.assertSalesMediaAccess(user, OLD_KEY2)).rejects.toThrow(ForbiddenException);
      });

      it('a version row that does not REALLY hold the key (substring look-alike) → 403', async () => {
        mockPrisma.visibilityCaptureSubmission.findMany.mockResolvedValue([{ captureId: 'cap1', formValues: { w2: `${OLD_KEY2}x` } }]);
        await expect(service.assertSalesMediaAccess(user, OLD_KEY2)).rejects.toThrow(ForbiddenException);
      });

      it('another tenant key → left to viewMedia (no lookups here)', async () => {
        await expect(service.assertSalesMediaAccess(user, 'visibility-media/t2/2026-11/x.jpg')).resolves.toBeUndefined();
        expect(mockPrisma.visibilityCaptureSubmission.findMany).not.toHaveBeenCalled();
      });

      it('the capture-owner (submitter) sees older attempts even when level is not listed', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...ON, salesPhotoViewLevels: ['XSR'] } });
        mockPrisma.visibilityCapture.findMany.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([capRow({ submittedBySalesUserId: 'su1' })]);
        await expect(service.assertSalesMediaAccess(user, OLD_KEY2)).resolves.toBeUndefined();
      });
    });
  });
});
