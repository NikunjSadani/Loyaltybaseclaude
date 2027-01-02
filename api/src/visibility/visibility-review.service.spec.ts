/**
 * Unit tests for visibility-review.service.ts (Stream B).
 *
 * Covers: approve/reject status transitions, reject-reason-code validation, GIFSY-only
 * gate, and adminGetCapture surfacing cross-outlet duplicate-photo matches. Prisma +
 * TenantService mocked.
 *
 * Run: npx jest src/visibility/visibility-review.service.spec.ts
 */

import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  VisibilityReviewService,
  VISIBILITY_REJECT_REASONS,
  CAPTURE_CHANGED_MESSAGE,
  PHOTO_REJECTED_APPROVE_MESSAGE,
  APPROVE_OVERRIDE_REASON_CODE,
  OVERRIDE_WINDOW_CLOSED_MESSAGE,
  OVERRIDE_STALE_MESSAGE,
  OVERRIDE_MISSING_PHOTO_MESSAGE,
  PHOTO_REJECTED_NO_OVERRIDE_MESSAGE,
} from './visibility-review.service';
import { IMPORTED_REVIEW_ACTOR_LABEL } from './visibility-review-events';
import { GIFSY_VIEW_ONLY_MESSAGE, STANDING_CAMPAIGN_LABEL } from './campaigns/campaigns.contract';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { VisibilityGuideService } from './visibility-guide.service';
import { resolveGuideForOutlet } from './visibility-guide.read';
import { currentWindowKey, windowKeyForDate } from './visibility-window.helper';

const mockPrisma = {
  visibilityCapture: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), count: jest.fn() },
  visibilityCaptureSubmission: { updateMany: jest.fn() },
  visibilityImageHash: { findMany: jest.fn() },
  visibilityFormVersion: { findUnique: jest.fn() },
  // A campaign capture's detail resolves its CAMPAIGN form version (campaign tenants / recorded periods only).
  visibilityCampaignFormVersion: { findUnique: jest.fn().mockResolvedValue(null) },
  visibilityForm: { findUnique: jest.fn() },
  // Per-photo geotag: the review resolves the outlet reference geo (outlet → partner KYC).
  outlet: { findFirst: jest.fn() },
  channelPartner: { findFirst: jest.fn() },
  // The per-photo badge policy reads clients.features.outletMasterGeo (default: not set → legacy KYC-board policy).
  client: { findUnique: jest.fn() },
  // Permanent review history (append-only) + reviewer-name fallback.
  visibilityReviewEvent: { createMany: jest.fn(), findMany: jest.fn() },
  user: { findMany: jest.fn() },
  // Visibility Guide (display only): default = no guide row (dormant, Deoleo).
  visibilityGuide: { findUnique: jest.fn() },
  visibilityGuideVersion: { findMany: jest.fn() },
  visibilityGuideCampaign: { findMany: jest.fn() },
  // Per-photo review persists the capture row + the version snapshot in one tx.
  $transaction: jest.fn(),
  // Visibility campaigns (Q4 block only): campaign names for the Gifsy list / detail of a campaign-scope tenant.
  visibilityCampaign: { findMany: jest.fn(), findFirst: jest.fn() },
};

const mockTenant = { resolveVisibilityEnabled: jest.fn() };
const mockSettings = { getEffectiveSettings: jest.fn(), invalidate: jest.fn() };

const gifsy: JwtPayload = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 't1', phone: '9', name: 'Admin' };
const notGifsy: JwtPayload = { sub: 'u2', role: 'CLIENT_ADMIN', clientId: 't1', phone: '9', name: 'CA' };

describe('VisibilityReviewService', () => {
  let service: VisibilityReviewService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
    // Per-photo geotag defaults: a fence radius + no outlet reference geo (→ 'unverifiable').
    mockSettings.getEffectiveSettings.mockResolvedValue({
      visibilityConfig: { geoFence: { enabled: true, radiusMeters: 50 } },
    });
    mockPrisma.outlet.findFirst.mockResolvedValue(null);
    mockPrisma.channelPartner.findFirst.mockResolvedValue(null);
    mockPrisma.client.findUnique.mockResolvedValue(null);
    mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
      id: 'cap1',
      clientId: 't1',
      status: 'SUBMITTED',
      formVersion: 1,
      formValues: { photo: 'visibility-media/t1/x.jpg' },
      photoReviews: null,
    });
    // Single required CAMERA field, present in the capture → approve-ALL derives APPROVED.
    mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
      formSchema: { fields: [{ id: 'photo', type: 'CAMERA', label: 'Photo', required: true, order: 1 }] },
    });
    mockPrisma.visibilityCapture.update.mockImplementation((args: { data: unknown }) =>
      Promise.resolve({ id: 'cap1', ...(args.data as object) }),
    );
    mockPrisma.visibilityCaptureSubmission.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.visibilityReviewEvent.createMany.mockResolvedValue({ count: 1 });
    mockPrisma.visibilityReviewEvent.findMany.mockResolvedValue([]);
    mockPrisma.user.findMany.mockResolvedValue([]);
    mockPrisma.visibilityGuide.findUnique.mockResolvedValue(null);
    mockPrisma.visibilityGuideVersion.findMany.mockResolvedValue([]);
    mockPrisma.visibilityGuideCampaign.findMany.mockResolvedValue([]);
    // Run the review transaction against the same mock (tx === mockPrisma) so the existing
    // assertions on visibilityCapture.update.mock.calls still hold.
    mockPrisma.$transaction.mockImplementation((cb: (tx: typeof mockPrisma) => unknown) =>
      Promise.resolve(cb(mockPrisma)),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VisibilityReviewService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockSettings },
        // The guide read entry point, backed by the same Prisma mock (no cache) so each test sees its own guide rows.
        {
          provide: VisibilityGuideService,
          useValue: {
            resolveForOutlet: jest.fn((cid: string, o: never, m: string, f: never) =>
              resolveGuideForOutlet(mockPrisma as never, cid, o, m, f),
            ),
          },
        },
      ],
    }).compile();
    service = module.get(VisibilityReviewService);
  });

  it('exposes the controlled reject-reason vocabulary', () => {
    expect(VISIBILITY_REJECT_REASONS).toEqual(
      expect.arrayContaining(['BLURRY', 'WRONG_OUTLET', 'POSM_NOT_VISIBLE', 'GEO_MISMATCH', 'OTHER']),
    );
  });

  // ── Gate ─────────────────────────────────────────────────────────────────────
  it('403s approve/reject for a non-GIFSY caller', async () => {
    await expect(service.approve(notGifsy, 'cap1')).rejects.toThrow(ForbiddenException);
    await expect(service.reject(notGifsy, 'cap1', 'BLURRY')).rejects.toThrow(ForbiddenException);
  });

  it('403s when visibilityEnabled is OFF', async () => {
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(false);
    await expect(service.approve(gifsy, 'cap1')).rejects.toThrow(ForbiddenException);
  });

  // ── Approve ──────────────────────────────────────────────────────────────────
  it('approve transitions to APPROVED + records the reviewer', async () => {
    const res = await service.approve(gifsy, 'cap1');
    expect(res.capture.status).toBe('APPROVED');
    const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
    expect(data.approvedByUserId).toBe('admin1');
    expect(data.reviewedAt).toBeInstanceOf(Date);
  });

  it('rejects approving an already-approved capture', async () => {
    mockPrisma.visibilityCapture.findFirst.mockResolvedValue({ id: 'cap1', clientId: 't1', status: 'APPROVED' });
    await expect(service.approve(gifsy, 'cap1')).rejects.toThrow(BadRequestException);
  });

  // ── Reject ───────────────────────────────────────────────────────────────────
  it('reject validates the reason code against the vocabulary', async () => {
    await expect(service.reject(gifsy, 'cap1', 'NOT_A_REASON')).rejects.toThrow(BadRequestException);
  });

  it('reject transitions to REJECTED with the code + optional detail (re-opens window)', async () => {
    const res = await service.reject(gifsy, 'cap1', 'POSM_NOT_VISIBLE', 'no material on shelf');
    expect(res.capture.status).toBe('REJECTED');
    const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
    expect(data.rejectionReasonCode).toBe('POSM_NOT_VISIBLE');
    expect(data.rejectionReason).toBe('no material on shelf');
  });

  it('refuses to reject an approved capture', async () => {
    mockPrisma.visibilityCapture.findFirst.mockResolvedValue({ id: 'cap1', clientId: 't1', status: 'APPROVED' });
    await expect(service.reject(gifsy, 'cap1', 'BLURRY')).rejects.toThrow(BadRequestException);
  });

  // ── Admin detail: dup matches ──────────────────────────────────────────────────
  it('adminGetCapture surfaces cross-outlet duplicate-photo matches', async () => {
    mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
      id: 'cap1',
      clientId: 't1',
      status: 'SUBMITTED',
      formVersion: 1,
      formValues: { photo: 'visibility-media/t1/x.jpg', geo: { lat: 12.9, lng: 77.5 } },
      geoFenceOk: true,
      distanceMeters: 12,
      captureLat: 12.9,
      captureLng: 77.5,
      captureAccuracy: 10,
      submissions: [],
      imageHashes: [{ hash: 'hashA' }],
      submittedBy: { id: 'su1', employeeCode: 'E1' },
      approvedBy: null,
    });
    mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
      formSchema: {
        captureGpsOnSubmit: true,
        fields: [
          { id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 },
          { id: 'geo', type: 'GPS_POINT', label: 'Location', required: false, order: 2 },
        ],
      },
    });
    mockPrisma.visibilityImageHash.findMany.mockResolvedValue([
      { hash: 'hashA', captureId: 'cap2', capture: { outletCode: 'OC2', windowKey: '2026-07-P1' } },
    ]);

    const res = await service.adminGetCapture(gifsy, 'cap1');
    expect(res.capture.media).toHaveLength(1);
    expect(res.capture.media[0].viewPath).toContain('/v1/visibility/captures/media?key=');
    expect(res.capture.geo).toHaveLength(1);
    expect(res.capture.duplicateMatches).toEqual([
      { hash: 'hashA', captureId: 'cap2', outletCode: 'OC2', windowKey: '2026-07-P1' },
    ]);
    // Legacy single-GPS form (no fence-required photo): the GPS field IS the fenced fix.
    expect(res.capture.geo[0]).toEqual(expect.objectContaining({ fieldId: 'geo', usedForFence: true }));
    // Every GPS ref (the fenced one too) carries its OWN distance — see the gated-tenant case below.
    expect(res.capture.geo[0]).toHaveProperty('ownDistanceMeters');
  });

  // ── Admin detail: "Captured values" labels (Bajaj staging: a field added to the form + answered on a re-take showed
  // its raw id `3l2xwhc` — the detail sent no labels for non-photo / non-GPS values at all) ──
  describe('adminGetCapture — fieldLabels', () => {
    const capture = (formValues: Record<string, unknown>) => ({
      id: 'cap1', clientId: 't1', outletId: 'o1', status: 'CHANGES_REQUESTED', formVersion: 12, formValues,
      geoFenceOk: null, distanceMeters: null, captureLat: null, captureLng: null, captureAccuracy: null,
      submissions: [], imageHashes: [], submittedBy: null, approvedBy: null,
    });

    it('labels every value from the capture\'s OWN form version; the current form is not read', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(
        capture({ photo: 'visibility-media/t1/x.jpg', '3l2xwhc': 'yes', remarks: 'ok' }),
      );
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
        formSchema: { fields: [
          { id: 'photo', type: 'CAMERA', label: 'Photo', required: true, order: 1 },
          { id: 'remarks', type: 'TEXT', label: 'Remarks', required: false, order: 2 },
          { id: '3l2xwhc', type: 'TEXT', label: 'Test new field', required: false, order: 3 },
        ] },
      });
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);

      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(mockPrisma.visibilityFormVersion.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { clientId_version: { clientId: 't1', version: 12 } } }),
      );
      expect(res.capture.fieldLabels).toEqual({ photo: 'Photo', remarks: 'Remarks', '3l2xwhc': 'Test new field' });
      expect(mockPrisma.visibilityForm.findUnique).not.toHaveBeenCalled();
    });

    it('falls back to the CURRENT form for a key the snapshot lacks; an unknown key gets no label', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(capture({ remarks: 'ok', newer: 'x', ghost: 'y' }));
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
        formSchema: { fields: [{ id: 'remarks', type: 'TEXT', label: 'Remarks (v12)', required: false, order: 1 }] },
      });
      // Once: clearAllMocks keeps implementations, so a persistent value would leak into later tests.
      mockPrisma.visibilityForm.findUnique.mockResolvedValueOnce({
        formSchema: { fields: [
          { id: 'remarks', type: 'TEXT', label: 'Remarks (renamed later)', required: false, order: 1 },
          { id: 'newer', type: 'TEXT', label: 'Newer field', required: false, order: 2 },
        ] },
      });
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);

      const res = await service.adminGetCapture(gifsy, 'cap1');
      // The snapshot wins where it knows the field (the label the values were validated against).
      expect(res.capture.fieldLabels).toEqual({ remarks: 'Remarks (v12)', newer: 'Newer field' });
    });
  });

  // ── Admin detail: GPS pins on a per-photo-fenced form (Geo tag fields are informational) ──
  describe('adminGetCapture — geo refs (usedForFence / ownDistanceMeters)', () => {
    const baseCapture = (formValues: Record<string, unknown>) => ({
      id: 'cap1', clientId: 't1', outletId: 'o1', status: 'SUBMITTED', formVersion: 3, formValues,
      geoFenceOk: true, distanceMeters: 20, captureLat: 12.9, captureLng: 77.5, captureAccuracy: 8,
      submissions: [], imageHashes: [], submittedBy: null, approvedBy: null,
    });

    it('a GPS field on a form with fence-required photos is NOT used for the fence and gets its OWN distance', async () => {
      // Outlet reference = the partner's approved KYC board-photo geo (non-gated tenant).
      mockPrisma.outlet.findFirst.mockResolvedValue({ partnerId: 'p1' });
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ kycSubmissions: [{ boardPhotoLat: 12.9, boardPhotoLng: 77.5 }] });
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(baseCapture({
        w1: { key: 'visibility-media/t1/w1.jpg', geo: { lat: 12.9001, lng: 77.5, accuracy: 5 } },
        gt1: { lat: 12.91, lng: 77.5, accuracy: 6 },
        gt2: { lat: 12.9, lng: 77.5 },
      }));
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geotag: true, geoFenceRequired: true },
          { id: 'gt1', type: 'GPS_POINT', label: 'Geo tag 1', required: false, order: 2 },
          { id: 'gt2', type: 'GPS_POINT', label: 'Geo tag 2', required: false, order: 3 },
        ] },
      });
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);

      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(mockPrisma.visibilityFormVersion.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { clientId_version: { clientId: 't1', version: 3 } } }),
      );
      const [g1, g2] = res.capture.geo;
      expect(g1).toEqual(expect.objectContaining({ fieldId: 'gt1', usedForFence: false }));
      // ~0.01° latitude ≈ 1.11 km from the reference — its OWN distance, not the capture's 20 m.
      expect(g1.ownDistanceMeters).toBeGreaterThan(1100);
      expect(g1.ownDistanceMeters).toBeLessThan(1125);
      expect(g2).toEqual(expect.objectContaining({ fieldId: 'gt2', usedForFence: false, ownDistanceMeters: 0 }));
    });

    it('no outlet reference → an informational GPS field has no distance (null)', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(baseCapture({ gt1: { lat: 12.91, lng: 77.5 } }));
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geotag: true, geoFenceRequired: true },
          { id: 'gt1', type: 'GPS_POINT', label: 'Geo tag 1', required: false, order: 2 },
        ] },
      });
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture.geo).toEqual([
        expect.objectContaining({ fieldId: 'gt1', usedForFence: false, ownDistanceMeters: null }),
      ]);
    });

    it('legacy form with TWO GPS fields: only the FIRST is the fenced fix', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(baseCapture({
        photo: 'visibility-media/t1/x.jpg', a: { lat: 12.9, lng: 77.5 }, b: { lat: 12.9, lng: 77.5 },
      }));
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 },
          { id: 'a', type: 'GPS_POINT', label: 'A', required: false, order: 2 },
          { id: 'b', type: 'GPS_POINT', label: 'B', required: false, order: 3 },
        ] },
      });
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture.geo.map((g: { fieldId: string; usedForFence: boolean }) => [g.fieldId, g.usedForFence])).toEqual([
        ['a', true],
        ['b', false],
      ]);
    });

    it('a form with NO GPS field → empty geo (the FE falls back to the capture-location pin)', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(baseCapture({
        w1: { key: 'visibility-media/t1/w1.jpg', geo: { lat: 12.9001, lng: 77.5, accuracy: 5 } },
      }));
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geotag: true, geoFenceRequired: true },
        ] },
      });
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture.geo).toEqual([]);
      expect(res.capture.geoFence).toEqual(expect.objectContaining({ captureLat: 12.9, captureLng: 77.5, geoFenceOk: true }));
    });

    it('legacy GPS form, location gate on, submit-time fix differs from the field: the fenced pin gets its OWN distance (not the stored one)', async () => {
      // Location-gate tenants re-point the STORED location to firstRealFix (new tagged photo → submit-time
      // captureGeo → GPS field), so captureLat/Lng + distanceMeters here describe the submit fix (~5.5 km away),
      // while the verdict (geoFenceOk) came from the GPS field itself (~11 m away).
      mockPrisma.client.findUnique.mockResolvedValue({ features: { requireLocation: true } });
      mockPrisma.outlet.findFirst.mockResolvedValue({ partnerId: 'p1' });
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ kycSubmissions: [{ boardPhotoLat: 12.9, boardPhotoLng: 77.5 }] });
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
        ...baseCapture({ photo: 'visibility-media/t1/x.jpg', geo: { lat: 12.9001, lng: 77.5, accuracy: 5 } }),
        geoFenceOk: true, distanceMeters: 5559.75, captureLat: 12.95, captureLng: 77.5, captureAccuracy: 9,
      });
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
        formSchema: { captureGpsOnSubmit: true, fields: [
          { id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 },
          { id: 'geo', type: 'GPS_POINT', label: 'Location', required: true, order: 2 },
        ] },
      });
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);

      const res = await service.adminGetCapture(gifsy, 'cap1');
      const [g] = res.capture.geo;
      expect(g).toEqual(expect.objectContaining({ fieldId: 'geo', usedForFence: true }));
      // ~0.0001° latitude ≈ 11 m — the FIELD's own distance, never the stored 5.5 km of the submit fix.
      expect(g.ownDistanceMeters).toBeGreaterThan(10);
      expect(g.ownDistanceMeters).toBeLessThan(12);
      // The stored (different) location is still returned for the FE's separate "Capture location" pin.
      expect(res.capture.geoFence).toEqual(expect.objectContaining({ captureLat: 12.95, captureLng: 77.5, distanceMeters: 5559.75 }));
    });

    it('a 0,0 "no location" GPS value is not a real fix → no own distance (fenced or informational)', async () => {
      mockPrisma.client.findUnique.mockResolvedValue({ features: {} });
      mockPrisma.outlet.findFirst.mockResolvedValue({ partnerId: 'p1' });
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ kycSubmissions: [{ boardPhotoLat: 12.9, boardPhotoLng: 77.5 }] });
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(baseCapture({
        photo: 'visibility-media/t1/x.jpg', a: { lat: 0, lng: 0 }, b: { lat: 0, lng: 0, accuracy: 5 },
      }));
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
        formSchema: { captureGpsOnSubmit: false, fields: [
          { id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 },
          { id: 'a', type: 'GPS_POINT', label: 'A', required: false, order: 2 },
          { id: 'b', type: 'GPS_POINT', label: 'B', required: false, order: 3 },
        ] },
      });
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture.geo).toEqual([
        expect.objectContaining({ fieldId: 'a', usedForFence: true, ownDistanceMeters: null }),
        expect.objectContaining({ fieldId: 'b', usedForFence: false, ownDistanceMeters: null }),
      ]);
    });
  });

  // ── Visibility Guide on the review detail (display only; dormant unless enabled) ──────────────
  describe('adminGetCapture — capture.guide', () => {
    const GRID = {
      brands: [{ code: 'ADHO', name: 'ADHO' }, { code: 'CNO_BLUE', name: 'CNO Blue' }],
      posmTypes: [{ code: 'WINDOW', label: 'Window' }, { code: 'SELF_TALKER', label: 'Self Talker' }],
      images: { 'ADHO|SELF_TALKER': 'visibility-media/t1/guide/2026-12/adho.jpg' },
      programmeRules: [{ id: 'priv', programName: 'SAMT', subProgram: 'Privilege', label: 'SAMT Privilege', posmType: 'SELF_TALKER', photoCount: 2 }],
      stateRows: [{ label: 'Punjab', zone: 'North', outletStates: ['Punjab'], brands: { priv: ['ADHO', 'CNO_BLUE'] } }],
    };
    const CAPTURE = {
      id: 'cap1', clientId: 't1', outletId: 'o1', windowKey: '2026-12-P1', status: 'SUBMITTED', formVersion: 1,
      formValues: { p1: 'visibility-media/t1/2026-12/a.jpg', p2: 'visibility-media/t1/2026-12/b.jpg' }, photoReviews: null,
      geoFenceOk: null, distanceMeters: null, captureLat: null, captureLng: null, captureAccuracy: null,
      submissions: [], imageHashes: [], submittedBy: null, approvedBy: null,
      outlet: { programName: 'SAMT', programCategory: 'Privilege', state: 'Punjab', zone: 'North' },
    };
    beforeEach(() => {
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(CAPTURE);
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
        formSchema: {
          fields: [
            { id: 'p1', type: 'CAMERA', label: 'Photo 1', required: true, order: 1 },
            { id: 'p2', type: 'CAMERA', label: 'Photo 2', required: false, order: 2, requiredWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Privilege' } },
          ],
        },
      });
    });

    it('no guide row (Deoleo) → NO `guide` key, the detail keys are exactly as before, guide tables never read', async () => {
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture).not.toHaveProperty('guide');
      expect(Object.keys(res.capture).sort()).toEqual(
        [
          'id', 'clientId', 'outletId', 'windowKey', 'status', 'formVersion', 'formValues', 'photoReviews', 'geoFenceOk',
          'distanceMeters', 'captureLat', 'captureLng', 'captureAccuracy', 'submissions', 'imageHashes', 'submittedBy',
          'approvedBy', 'programName', 'programCategory', 'outletState', 'outletZone', 'imported', 'windowClosed', 'media',
          'geo', 'geoFence', 'duplicateMatches', 'reviewHistory', 'lastReview',
          // Additive (2026-12-14, every tenant): "Captured values" labels — not guide-related.
          'fieldLabels',
          // Additive (2026-12-22, every tenant with visibility): per-photo previous attempts.
          'photoHistory',
        ].sort(),
      );
      expect(mockPrisma.visibilityGuide.findUnique).toHaveBeenCalledWith({ where: { clientId: 't1' }, select: { enabled: true } });
      expect(mockPrisma.visibilityGuideVersion.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityGuideCampaign.findMany).not.toHaveBeenCalled();
    });

    it('D-F3: the guide read throws → the review detail still answers, without `guide`, with `guideError: true` (logged)', async () => {
      mockPrisma.visibilityGuide.findUnique.mockRejectedValue(new Error('relation "visibility_guides" does not exist'));
      const log = jest.spyOn((service as unknown as { guideLogger: { error: () => void } }).guideLogger, 'error').mockImplementation(() => undefined);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture).not.toHaveProperty('guide');
      expect((res.capture as { guideError?: boolean }).guideError).toBe(true);
      expect(res.capture.media).toHaveLength(2); // everything else intact
      expect(log).toHaveBeenCalledWith(expect.stringContaining('capture cap1'));
    });

    it('no failure → no `guideError` key at all', async () => {
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture).not.toHaveProperty('guideError');
    });

    it('a DISABLED guide row → still no `guide` key', async () => {
      mockPrisma.visibilityGuide.findUnique.mockResolvedValue({ enabled: false });
      mockPrisma.visibilityGuideVersion.findMany.mockResolvedValue([{ id: 'v1', validFromMonth: '2026-12', grid: GRID }]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture).not.toHaveProperty('guide');
    });

    it('enabled guide → `guide` resolved for the CAPTURE month, live outlet state/programme, per-photo slots by field', async () => {
      mockPrisma.visibilityGuide.findUnique.mockResolvedValue({ enabled: true });
      mockPrisma.visibilityGuideVersion.findMany.mockResolvedValue([{ id: 'v1', validFromMonth: '2026-12', grid: GRID }]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      const guide = (res.capture as { guide?: any }).guide;
      expect(guide).toMatchObject({ configured: true, month: '2026-12', versionId: 'v1', status: 'OK', message: null, stateLabel: 'Punjab', programmeLabel: 'SAMT Privilege' });
      expect(guide.slots.map((s: any) => [s.fieldId, s.fieldLabel, s.expected.brandName, s.expected.imageKey])).toEqual([
        ['p1', 'Photo 1', 'ADHO', 'visibility-media/t1/guide/2026-12/adho.jpg'],
        ['p2', 'Photo 2', 'CNO Blue', null],
      ]);
      expect(guide.warnings).toEqual([]);
      expect(mockPrisma.visibilityGuideVersion.findMany.mock.calls[0][0].where).toEqual({ clientId: 't1' });
      // Display only: the rest of the detail is unchanged.
      expect(res.capture.media).toHaveLength(2);
      expect(res.capture.status).toBe('SUBMITTED');
    });

    it('enabled guide, capture month before the first version → NO_VERSION (the capture month, not today, is used)', async () => {
      mockPrisma.visibilityGuide.findUnique.mockResolvedValue({ enabled: true });
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({ ...CAPTURE, windowKey: '2026-11-P1' });
      mockPrisma.visibilityGuideVersion.findMany.mockResolvedValue([{ id: 'v1', validFromMonth: '2026-12', grid: GRID }]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      const guide = (res.capture as { guide?: any }).guide;
      expect(guide).toMatchObject({ month: '2026-11', status: 'NO_VERSION', message: 'No guide yet for Nov 2026 (guide starts Dec 2026)', slots: [] });
    });

    it('enabled guide, Privilege rule but the capture has 1 photo → count warning (amber in the dialog)', async () => {
      mockPrisma.visibilityGuide.findUnique.mockResolvedValue({ enabled: true });
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
        ...CAPTURE,
        formValues: { p1: 'visibility-media/t1/2026-12/a.jpg' },
        outlet: { ...CAPTURE.outlet, programCategory: 'Privilege' },
      });
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
        formSchema: { fields: [{ id: 'p1', type: 'CAMERA', label: 'Photo 1', required: true, order: 1 }] },
      });
      mockPrisma.visibilityGuideVersion.findMany.mockResolvedValue([{ id: 'v1', validFromMonth: '2026-12', grid: GRID }]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      const guide = (res.capture as { guide?: any }).guide;
      expect(guide.warnings).toEqual(['Guide expects 2 photos; this capture has 1']);
    });
  });

  // ── List ─────────────────────────────────────────────────────────────────────
  it('adminListCaptures scopes by clientId + applies filters', async () => {
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
    mockPrisma.visibilityCapture.count.mockResolvedValue(0);
    await service.adminListCaptures(gifsy, { windowKey: '2026-07-P1', status: 'SUBMITTED', outletCode: 'OC1' });
    const where = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ clientId: 't1', windowKey: '2026-07-P1', status: 'SUBMITTED', outletCode: 'OC1' });
  });

  it('adminListCaptures lists oldest received first (first-come-first-served review), id as tie-break', async () => {
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
    mockPrisma.visibilityCapture.count.mockResolvedValue(0);
    await service.adminListCaptures(gifsy, {});
    expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].orderBy).toEqual([{ receivedAt: 'asc' }, { id: 'asc' }]);
  });

  // ── Programme / sub-programme (review-layout, 2026-11-19) — additive fields ──────
  it('adminListCaptures adds the outlet programme + sub-programme to each row (flattened, no nested outlet)', async () => {
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([
      { id: 'cap1', outletCode: 'OC1', windowKey: '2020-01-P1', status: 'SUBMITTED', outlet: { programName: 'Unnati', programCategory: 'Elite', state: ' Maharashtra ', zone: 'West' } },
      { id: 'cap2', outletCode: 'OC2', windowKey: '2020-01-P1', status: 'SUBMITTED', outlet: { programName: null, programCategory: null, state: '', zone: null } },
    ]);
    mockPrisma.visibilityCapture.count.mockResolvedValue(2);
    const res = await service.adminListCaptures(gifsy, {});
    const select = mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select;
    expect(select.outlet).toEqual({ select: { programName: true, programCategory: true, state: true, zone: true } });
    // Existing fields still selected (additive change).
    expect(select).toMatchObject({ id: true, outletCode: true, geoFenceOk: true, photoReviews: true });
    expect(res.captures[0]).toEqual({
      id: 'cap1', outletCode: 'OC1', windowKey: '2020-01-P1', status: 'SUBMITTED', programName: 'Unnati', programCategory: 'Elite', outletState: 'Maharashtra', outletZone: 'West',
      windowClosed: true,
    });
    expect(res.captures[1]).toMatchObject({ programName: null, programCategory: null, outletState: null, outletZone: null });
    expect(res.captures[0]).not.toHaveProperty('outlet');
  });

  it('adminListCaptures: windowClosed per row (IST, tenant frequency) — the queue words a closed re-take "Not approved — window closed"', async () => {
    const s = new Date(Date.now() + 330 * 60_000);
    const thisMonthP1 = `${s.getUTCFullYear()}-${String(s.getUTCMonth() + 1).padStart(2, '0')}-P1`;
    mockSettings.getEffectiveSettings.mockResolvedValue({
      visibilityConfig: { geoFence: { enabled: true, radiusMeters: 50 }, frequencyPerMonth: 1 },
    });
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([
      { id: 'open', windowKey: thisMonthP1, status: 'CHANGES_REQUESTED', outlet: null },
      { id: 'closed', windowKey: '2020-01-P1', status: 'CHANGES_REQUESTED', outlet: null },
    ]);
    mockPrisma.visibilityCapture.count.mockResolvedValue(2);
    const res = await service.adminListCaptures(gifsy, {});
    expect(res.captures.map((c: { id: string; windowClosed: boolean }) => [c.id, c.windowClosed])).toEqual([
      ['open', false],
      ['closed', true],
    ]);
  });

  it('adminGetCapture adds the outlet programme + sub-programme (null-safe when absent)', async () => {
    mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
    mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
      id: 'cap1', clientId: 't1', outletId: 'o1', status: 'SUBMITTED', formVersion: 1,
      formValues: { photo: 'visibility-media/t1/x.jpg' }, photoReviews: null,
      geoFenceOk: null, distanceMeters: null, captureLat: null, captureLng: null, captureAccuracy: null,
      submissions: [], imageHashes: [], submittedBy: null, approvedBy: null,
      outlet: { programName: 'SAMT', programCategory: 'Privilege', state: 'Punjab', zone: 'North' },
    });
    const res = await service.adminGetCapture(gifsy, 'cap1');
    const include = mockPrisma.visibilityCapture.findFirst.mock.calls[0][0].include;
    expect(include.outlet).toEqual({ select: { programName: true, programCategory: true, state: true, zone: true } });
    expect(res.capture.programName).toBe('SAMT');
    expect(res.capture.programCategory).toBe('Privilege');
    expect(res.capture.outletState).toBe('Punjab');
    expect(res.capture.outletZone).toBe('North');
    expect(res.capture).not.toHaveProperty('outlet');
    // Existing detail shape intact.
    expect(res.capture.media).toHaveLength(1);

    mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
      id: 'cap1', clientId: 't1', outletId: 'o1', status: 'SUBMITTED', formVersion: 1,
      formValues: {}, photoReviews: null, submissions: [], imageHashes: [], submittedBy: null, approvedBy: null,
    });
    const bare = await service.adminGetCapture(gifsy, 'cap1');
    expect(bare.capture.programName).toBeNull();
    expect(bare.capture.programCategory).toBeNull();
    expect(bare.capture.outletState).toBeNull();
    expect(bare.capture.outletZone).toBeNull();
  });

  // ── Per-photo review (VISIBILITY-PER-PHOTO-APPROVAL) ──────────────────────────
  // ── Per-photo badges use the capture verdict's policy (prod finding 2026-11-19) ─────────────────────────────
  describe('per-photo fence badges', () => {
    const bajajCapture = {
      id: 'cap1', clientId: 't1', outletId: 'o1', status: 'SUBMITTED', formVersion: 1, photoReviews: null,
      geoFenceOk: true, distanceMeters: 34, captureLat: 12.9003, captureLng: 77.5001, captureAccuracy: 20,
      formValues: { wtk11hn: { key: 'visibility-media/t1/w1.jpg', geo: { lat: 12.9003, lng: 77.5001, accuracy: 20 } } },
      submissions: [], imageHashes: [], submittedBy: null, approvedBy: null,
    };
    const privilegeOnly = { op: 'eq', value: 'Privilege', fieldId: '__subProgram__' };
    const bajajSchema = {
      formSchema: { fields: [
        { id: 'wtk11hn', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geotag: true, geoFenceRequired: true },
        { id: 'np9d0cc', type: 'CAMERA', label: 'Window 2', required: false, order: 3, geotag: true, geoFenceRequired: true, visibleWhen: privilegeOnly, requiredWhen: privilegeOnly },
      ] },
    };
    beforeEach(() => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(bajajCapture);
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue(bajajSchema);
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
    });

    it('outlet-master tenant: Elite outlet, Window 1 at 34 m / ±20 m → badge "inside" (matches the verdict true); hidden Window 2 has no badge', async () => {
      mockPrisma.client.findUnique.mockResolvedValue({ features: { outletMasterGeo: true } });
      mockPrisma.outlet.findFirst.mockResolvedValue({ latitude: 12.9, longitude: 77.5 });
      // The legacy KYC board reference is far away — it must NOT be used on an outlet-master tenant.
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ kycSubmissions: [{ boardPhotoLat: 13.5, boardPhotoLng: 78.5 }] });
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture.media.map((m: { fieldId: string }) => m.fieldId)).toEqual(['wtk11hn']);
      expect(res.capture.media[0].fenceStatus).toBe('inside');
      expect(res.capture.geoFence.geoFenceOk).toBe(true);
    });

    it('outlet-master tenant: a fix with accuracy worse than 200 m → badge "unverifiable" (same buffer as the verdict)', async () => {
      mockPrisma.client.findUnique.mockResolvedValue({ features: { outletMasterGeo: true } });
      mockPrisma.outlet.findFirst.mockResolvedValue({ latitude: 12.9, longitude: 77.5 });
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
        ...bajajCapture,
        formValues: { wtk11hn: { key: 'visibility-media/t1/w1.jpg', geo: { lat: 12.9003, lng: 77.5001, accuracy: 350 } } },
      });
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture.media[0].fenceStatus).toBe('unverifiable');
    });

    it('NON-gated tenant: unchanged — KYC board reference + configured 50 m radius, no buffer', async () => {
      mockPrisma.outlet.findFirst.mockResolvedValue({ partnerId: 'p1' });
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ kycSubmissions: [{ boardPhotoLat: 12.9, boardPhotoLng: 77.5 }] });
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture.media[0].fenceStatus).toBe('inside'); // 34 m < 50 m against the KYC board geo
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ kycSubmissions: [{ boardPhotoLat: 12.9006, boardPhotoLng: 77.5 }] });
      mockPrisma.outlet.findFirst.mockResolvedValue({ partnerId: 'p1' });
      const far = await service.adminGetCapture(gifsy, 'cap1');
      // ~33 m from the photo — still inside 50 m; the outlet-master path was not consulted.
      expect(far.capture.media[0].fenceStatus).toBe('inside');
      expect(mockPrisma.outlet.findFirst.mock.calls.every(([a]: [{ select?: Record<string, unknown> }]) => !a.select?.latitude)).toBe(true);
    });
  });

  describe('reviewPhoto + derived status', () => {
    // A two-required-photo form + a capture that submitted both photos (no reviews yet).
    const twoPhotoForm = {
      captureGpsOnSubmit: false,
      fields: [
        { id: 'front', type: 'CAMERA', label: 'Storefront', required: true, order: 1 },
        { id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 2 },
      ],
    };
    const captureWith = (photoReviews: unknown, status = 'SUBMITTED') => ({
      id: 'cap1',
      clientId: 't1',
      outletId: 'o1',
      status,
      formVersion: 1,
      currentVersion: 1,
      formValues: { front: 'visibility-media/t1/front.jpg', shelf: 'visibility-media/t1/shelf.jpg' },
      photoReviews,
    });

    beforeEach(() => {
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({ formSchema: twoPhotoForm });
    });

    it('sets per-photo state and derives SUBMITTED while a required photo is still pending', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureWith(null));
      const res = await service.reviewPhoto(gifsy, 'cap1', 'front', 'APPROVED');
      const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
      expect(data.photoReviews.front.status).toBe('APPROVED');
      expect(data.photoReviews.front.reviewedByUserId).toBe('admin1');
      // shelf still pending → not all approved → SUBMITTED.
      expect(data.status).toBe('SUBMITTED');
      expect(res.capture.status).toBe('SUBMITTED');
      // The version snapshot is updated too (trace).
      expect(mockPrisma.visibilityCaptureSubmission.updateMany).toHaveBeenCalled();
    });

    it('derives APPROVED only when every required photo is approved', async () => {
      // front already approved; approving shelf completes it.
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(
        captureWith({ front: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'admin1' } }),
      );
      await service.reviewPhoto(gifsy, 'cap1', 'shelf', 'APPROVED');
      const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
      expect(data.status).toBe('APPROVED');
      expect(data.approvedByUserId).toBe('admin1');
    });

    it('derives CHANGES_REQUESTED when a required photo is rejected', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureWith(null));
      const res = await service.reviewPhoto(gifsy, 'cap1', 'shelf', 'REJECTED', 'BLURRY', 'out of focus');
      const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
      expect(data.status).toBe('CHANGES_REQUESTED');
      expect(data.photoReviews.shelf).toMatchObject({ status: 'REJECTED', reasonCode: 'BLURRY', reason: 'out of focus' });
      expect(res.capture.status).toBe('CHANGES_REQUESTED');
    });

    it('a rejected photo never lets the window be satisfied (never APPROVED)', async () => {
      // shelf rejected, then front approved → still CHANGES_REQUESTED (not APPROVED).
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(
        captureWith({ shelf: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x', reviewedByUserId: 'admin1' } }),
      );
      await service.reviewPhoto(gifsy, 'cap1', 'front', 'APPROVED');
      const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
      expect(data.status).toBe('CHANGES_REQUESTED');
    });

    it('rejects a per-photo REJECTED without a valid reason code', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureWith(null));
      await expect(service.reviewPhoto(gifsy, 'cap1', 'shelf', 'REJECTED', 'NOPE')).rejects.toThrow(BadRequestException);
    });

    it('rejects reviewing a field that is not a CAMERA field of the form', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(captureWith(null));
      await expect(service.reviewPhoto(gifsy, 'cap1', 'ghost', 'APPROVED')).rejects.toThrow(BadRequestException);
    });

    it('403s reviewPhoto for a non-GIFSY caller', async () => {
      await expect(service.reviewPhoto(notGifsy, 'cap1', 'front', 'APPROVED')).rejects.toThrow(ForbiddenException);
    });
  });

  describe('approve-ALL / reject-ALL with per-photo state', () => {
    const twoPhotoForm = {
      captureGpsOnSubmit: false,
      fields: [
        { id: 'front', type: 'CAMERA', label: 'Storefront', required: true, order: 1 },
        { id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 2 },
      ],
    };
    beforeEach(() => {
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({ formSchema: twoPhotoForm });
    });

    it('approve-ALL is refused when a photo is currently rejected (must re-capture first)', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
        id: 'cap1',
        clientId: 't1',
        outletId: 'o1',
        status: 'CHANGES_REQUESTED',
        formVersion: 1,
        currentVersion: 1,
        formValues: { front: 'visibility-media/t1/front.jpg', shelf: 'visibility-media/t1/shelf.jpg' },
        photoReviews: { shelf: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x', reviewedByUserId: 'admin1' } },
      });
      await expect(service.approve(gifsy, 'cap1')).rejects.toThrow(BadRequestException);
    });

    it('approve-ALL writes an APPROVED review for every present photo + APPROVED status', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
        id: 'cap1',
        clientId: 't1',
        outletId: 'o1',
        status: 'SUBMITTED',
        formVersion: 1,
        currentVersion: 1,
        formValues: { front: 'visibility-media/t1/front.jpg', shelf: 'visibility-media/t1/shelf.jpg' },
        photoReviews: null,
      });
      const res = await service.approve(gifsy, 'cap1');
      const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
      expect(res.capture.status).toBe('APPROVED');
      expect(data.photoReviews.front.status).toBe('APPROVED');
      expect(data.photoReviews.shelf.status).toBe('APPROVED');
    });
  });

  // ── Approve-override (tenant switch visibilityConfig.allowApproveOverride — Bajaj) ─────────────────────────────
  describe('approve-override (tenant-scoped)', () => {
    const onePhotoForm = { fields: [{ id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 }] };
    const rejectedReview = { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x', reviewedByUserId: 'admin1' };
    // Window keys computed relative to NOW (never a hardcoded date): the open current window (frequency 1 = the whole
    // IST month) and a window ~40 days ago (always a closed earlier month).
    const OPEN_WINDOW = currentWindowKey(new Date(), 1);
    const CLOSED_WINDOW = windowKeyForDate(new Date(Date.now() - 40 * 24 * 3600 * 1000), 1);
    const UPDATED_AT = new Date('2026-01-05T10:00:00.000Z');
    const cap = (status: string, photoReviews: unknown, currentVersion = 2, windowKey = OPEN_WINDOW) => ({
      id: 'cap1', clientId: 't1', outletId: 'o1', windowKey, status, formVersion: 1, currentVersion,
      updatedAt: UPDATED_AT,
      formValues: { photo: 'visibility-media/t1/p.jpg' },
      photoReviews,
      rejectionReason: status === 'REJECTED' ? 'dark' : null,
      rejectionReasonCode: status === 'REJECTED' ? 'BLURRY' : null,
    });
    // What the review screen saw for a single-photo capture with `photo` rejected.
    const view = (over: Record<string, unknown> = {}) => ({
      expectedVersion: 2, expectedUpdatedAt: UPDATED_AT.toISOString(), expectedRejectedFieldIds: ['photo'], ...over,
    });
    const ov = (over: Record<string, unknown> = {}) => ({ overrideRejected: true, ...view(over) });
    const events = () => mockPrisma.visibilityReviewEvent.createMany.mock.calls.flatMap((c) => c[0].data);
    const setSwitch = (on: boolean | undefined) =>
      mockSettings.getEffectiveSettings.mockResolvedValue({
        visibilityConfig: { geoFence: { enabled: true, radiusMeters: 50 }, ...(on === undefined ? {} : { allowApproveOverride: on }) },
      });
    beforeEach(() => {
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({ formSchema: onePhotoForm });
    });

    it('switch OFF + override flag → refused with exactly today\'s message, nothing written', async () => {
      setSwitch(false);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('CHANGES_REQUESTED', { photo: rejectedReview }));
      const err = await service.approve(gifsy, 'cap1', ov()).catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toBe('A photo is rejected and must be re-captured before the capture can be approved.');
      expect(err.message).toBe(PHOTO_REJECTED_APPROVE_MESSAGE);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
    });

    it('switch ABSENT (default / Deoleo) + override flag → refused; a non-boolean truthy value is not ON', async () => {
      setSwitch(undefined);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('REJECTED', { photo: rejectedReview }));
      await expect(service.approve(gifsy, 'cap1', ov())).rejects.toThrow(PHOTO_REJECTED_APPROVE_MESSAGE);
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { geoFence: { enabled: true, radiusMeters: 50 }, allowApproveOverride: 'true' } });
      await expect(service.approve(gifsy, 'cap1', ov())).rejects.toThrow(PHOTO_REJECTED_APPROVE_MESSAGE);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
    });

    it('switch ON without the flag → refused with today\'s message, and the switch is never even read', async () => {
      setSwitch(true);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('CHANGES_REQUESTED', { photo: rejectedReview }));
      await expect(service.approve(gifsy, 'cap1')).rejects.toThrow(PHOTO_REJECTED_APPROVE_MESSAGE);
      await expect(service.approve(gifsy, 'cap1', view())).rejects.toThrow(PHOTO_REJECTED_APPROVE_MESSAGE);
      // The cache is busted ONCE per decision — only by the fresh Gifsy view-only check (Q4); the override switch
      // itself is never read without the flag (its fresh read would be a second invalidate per decision).
      expect(mockSettings.invalidate).toHaveBeenCalledTimes(2);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
    });

    it.each(['CHANGES_REQUESTED', 'REJECTED'])('switch ON + flag on a %s capture → APPROVED + override event', async (status) => {
      setSwitch(true);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap(status, { photo: rejectedReview }));
      const res = await service.approve(gifsy, 'cap1', ov());
      const call = mockPrisma.visibilityCapture.update.mock.calls[0][0];
      expect(res.capture.status).toBe('APPROVED');
      expect(call.where).toEqual({ id: 'cap1', status, currentVersion: 2, updatedAt: UPDATED_AT });
      expect(call.data).toMatchObject({
        status: 'APPROVED', approvedByUserId: 'admin1', rejectionReason: null, rejectionReasonCode: null,
      });
      expect(call.data.photoReviews.photo).toMatchObject({ status: 'APPROVED', reviewedByUserId: 'admin1' });
      expect(events()).toEqual([
        expect.objectContaining({
          action: 'CAPTURE_APPROVED_ALL', statusAfter: 'APPROVED', version: 2, actorUserId: 'admin1',
          reasonCode: APPROVE_OVERRIDE_REASON_CODE, reason: 'Approved over an earlier rejection of: Shelf',
        }),
      ]);
      // The switch is read FRESH (cache busted) on the override path.
      expect(mockSettings.invalidate).toHaveBeenCalledWith('t1');
    });

    it('an APPROVED capture is still refused (even with switch ON + flag)', async () => {
      setSwitch(true);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('APPROVED', { photo: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'a' } }));
      await expect(service.approve(gifsy, 'cap1', ov())).rejects.toThrow('This capture is already approved.');
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
    });

    // ── Audit #2: stale / unseen changes → 409 ─────────────────────────────────────────────────────────────────
    it.each([
      ['a different version', { expectedVersion: 1 }],
      ['a missing version', { expectedVersion: undefined }],
      ['a different updatedAt (another review since)', { expectedUpdatedAt: '2026-01-05T10:00:01.000Z' }],
      ['a missing updatedAt', { expectedUpdatedAt: undefined }],
      ['missing rejected ids', { expectedRejectedFieldIds: undefined }],
      ['different rejected ids', { expectedRejectedFieldIds: ['other'] }],
      ['no rejected ids', { expectedRejectedFieldIds: [] }],
    ])('stale view: %s → 409 "This capture changed — reload and review again", nothing written', async (_n, over) => {
      setSwitch(true);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('CHANGES_REQUESTED', { photo: rejectedReview }));
      const err = await service.approve(gifsy, 'cap1', ov(over)).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toBe('This capture changed — reload and review again');
      expect(err.message).toBe(OVERRIDE_STALE_MESSAGE);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
    });

    it('another reviewer rejected photo B (same version) after I loaded → 409 (never overrides an unseen rejection)', async () => {
      setSwitch(true);
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({ formSchema: { fields: [
        { id: 'front', type: 'CAMERA', label: 'Storefront', required: true, order: 1 },
        { id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 2 },
      ] } });
      // I saw only `shelf` rejected; meanwhile `front` was rejected too (same version — no resubmit).
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
        ...cap('CHANGES_REQUESTED', { shelf: rejectedReview, front: rejectedReview }),
        formValues: { front: 'visibility-media/t1/f.jpg', shelf: 'visibility-media/t1/s.jpg' },
      });
      await expect(service.approve(gifsy, 'cap1', ov({ expectedRejectedFieldIds: ['shelf'] }))).rejects.toThrow(OVERRIDE_STALE_MESSAGE);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
    });

    it('a SUBMITTED capture still holding a rejected photo is not overridable (409)', async () => {
      setSwitch(true);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('SUBMITTED', { photo: rejectedReview }));
      await expect(service.approve(gifsy, 'cap1', ov())).rejects.toThrow(OVERRIDE_STALE_MESSAGE);
    });

    it('override that lost a race with a resubmit (row changed under the lock) → 409, no event', async () => {
      setSwitch(true);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('CHANGES_REQUESTED', { photo: rejectedReview }));
      mockPrisma.visibilityCapture.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for an update.', { code: 'P2025', clientVersion: 'x' }),
      );
      await expect(service.approve(gifsy, 'cap1', ov())).rejects.toThrow(CAPTURE_CHANGED_MESSAGE);
      expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
    });

    it('PAYOUT PARITY: the override writes the SAME capture-row state as a normal approve (status-driven downstream)', async () => {
      // Normal approve of a clean SUBMITTED capture (switch OFF).
      setSwitch(false);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('SUBMITTED', null));
      await service.approve(gifsy, 'cap1');
      const normal = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
      // Override approve of a whole-capture REJECTED one (switch ON).
      mockPrisma.visibilityCapture.update.mockClear();
      setSwitch(true);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('REJECTED', { photo: rejectedReview }));
      await service.approve(gifsy, 'cap1', ov());
      const override = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
      const strip = (d: Record<string, unknown>) => {
        const pr = d.photoReviews as Record<string, Record<string, unknown>>;
        return {
          ...d,
          reviewedAt: typeof d.reviewedAt,
          photoReviews: Object.fromEntries(Object.entries(pr).map(([k, v]) => [k, { ...v, reviewedAt: typeof v.reviewedAt }])),
        };
      };
      expect(strip(override)).toEqual(strip(normal));
      expect(Object.keys(override).sort()).toEqual(
        ['approvedByUserId', 'photoReviews', 'rejectionReason', 'rejectionReasonCode', 'reviewedAt', 'status'],
      );
      // The version snapshot is mirrored the same way (one capture row per outlet+window; same submission update).
      expect(mockPrisma.visibilityCaptureSubmission.updateMany).toHaveBeenCalledWith({
        where: { captureId: 'cap1', version: 2 },
        data: { photoReviews: override.photoReviews },
      });
    });

    it('audit #3: an override that would NOT approve (a required photo is missing) → 400, NOTHING written', async () => {
      setSwitch(true);
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({
        formSchema: { fields: [
          { id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 },
          { id: 'extra', type: 'CAMERA', label: 'Counter', required: true, order: 2 },
        ] },
      });
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('CHANGES_REQUESTED', { photo: rejectedReview }));
      const err = await service.approve(gifsy, 'cap1', ov()).catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toBe('A required photo is missing — the rep must add it before this can be approved.');
      expect(err.message).toBe(OVERRIDE_MISSING_PHOTO_MESSAGE);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityCaptureSubmission.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
    });

    // ── Finding 1 (owner 2026-12-23, ⚠️ platform-wide, approved): per-photo approve of a REJECTED photo ─────────────
    describe('per-photo approve of a rejected photo', () => {
      const twoPhotoForm = { fields: [
        { id: 'front', type: 'CAMERA', label: 'Storefront', required: true, order: 1 },
        { id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 2 },
      ] };
      const twoCap = (windowKey = OPEN_WINDOW) => ({
        ...cap('CHANGES_REQUESTED', { shelf: rejectedReview }, 2, windowKey),
        formValues: { front: 'visibility-media/t1/f.jpg', shelf: 'visibility-media/t1/s.jpg' },
      });
      const shelfView = (over: Record<string, unknown> = {}) => view({ expectedRejectedFieldIds: ['shelf'], ...over });
      beforeEach(() => mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({ formSchema: twoPhotoForm }));

      it.each([undefined, false])('switch OFF (%s — Deoleo-like default tenant) → 400, nothing written (open or closed window)', async (sw) => {
        setSwitch(sw);
        for (const w of [OPEN_WINDOW, CLOSED_WINDOW]) {
          mockPrisma.visibilityCapture.findFirst.mockResolvedValue(twoCap(w));
          const err = await service.reviewPhoto(gifsy, 'cap1', 'shelf', 'APPROVED', undefined, undefined, shelfView()).catch((e) => e);
          expect(err).toBeInstanceOf(BadRequestException);
          expect(err.message).toBe('This photo was rejected — the rep must re-take it before it can be approved.');
          expect(err.message).toBe(PHOTO_REJECTED_NO_OVERRIDE_MESSAGE);
        }
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
        expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
      });

      it('switch ON, open window, current view → allowed + PHOTO_APPROVED marked as an override', async () => {
        setSwitch(true);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(twoCap());
        await service.reviewPhoto(gifsy, 'cap1', 'shelf', 'APPROVED', undefined, undefined, shelfView());
        expect(mockPrisma.visibilityCapture.update.mock.calls[0][0].data.photoReviews.shelf.status).toBe('APPROVED');
        expect(events()).toEqual([
          expect.objectContaining({
            action: 'PHOTO_APPROVED', fieldId: 'shelf', reasonCode: APPROVE_OVERRIDE_REASON_CODE,
            reason: 'Approved over an earlier rejection of: Shelf',
          }),
        ]);
      });

      it.each([
        ['no view at all', null],
        ['a different version', { expectedVersion: 3 }],
        ['a different updatedAt', { expectedUpdatedAt: '2026-01-05T09:00:00.000Z' }],
        ['different rejected ids', { expectedRejectedFieldIds: ['front', 'shelf'] }],
      ])('switch ON, stale view (%s) → 409, nothing written', async (_n, over) => {
        setSwitch(true);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(twoCap());
        const v = over === null ? undefined : shelfView(over);
        await expect(service.reviewPhoto(gifsy, 'cap1', 'shelf', 'APPROVED', undefined, undefined, v)).rejects.toThrow(OVERRIDE_STALE_MESSAGE);
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
        expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
      });

      it('switch ON, CLOSED window → 400 window closed, nothing written', async () => {
        setSwitch(true);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(twoCap(CLOSED_WINDOW));
        await expect(service.reviewPhoto(gifsy, 'cap1', 'shelf', 'APPROVED', undefined, undefined, shelfView())).rejects.toThrow(OVERRIDE_WINDOW_CLOSED_MESSAGE);
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      });

      it('unchanged everywhere: approving a PENDING photo and rejecting a photo (switch OFF, no view, closed window)', async () => {
        setSwitch(undefined);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(twoCap(CLOSED_WINDOW));
        await service.reviewPhoto(gifsy, 'cap1', 'front', 'APPROVED');
        await service.reviewPhoto(gifsy, 'cap1', 'front', 'REJECTED', 'BLURRY');
        expect(mockPrisma.visibilityCapture.update).toHaveBeenCalledTimes(2);
        expect(events().map((e: { reasonCode: string | null }) => e.reasonCode)).toEqual([null, 'BLURRY']);
        // Approving a pending photo never reads the override switch: the only cache busts are the fresh Gifsy
        // view-only checks (Q4), one per decision.
        expect(mockSettings.invalidate).toHaveBeenCalledTimes(2);
      });
    });

    // ── Owner 2026-12-23: approve-all override ONLY while the capture's window is open ────────────────────────────
    describe('window must be open (approve-all)', () => {
      it('open window → APPROVED', async () => {
        setSwitch(true);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('REJECTED', { photo: rejectedReview }, 2, OPEN_WINDOW));
        const res = await service.approve(gifsy, 'cap1', ov());
        expect(res.capture.status).toBe('APPROVED');
      });

      it.each(['CHANGES_REQUESTED', 'REJECTED'])('%s capture: CLOSED window → 400, nothing written', async (status) => {
        setSwitch(true);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap(status, { photo: rejectedReview }, 2, CLOSED_WINDOW));
        const err = await service.approve(gifsy, 'cap1', ov()).catch((e) => e);
        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.message).toBe('This window has closed — a rejected photo can no longer be approved by override.');
        expect(err.message).toBe(OVERRIDE_WINDOW_CLOSED_MESSAGE);
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
        expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
      });

      it('a key the tenant frequency does not have counts as closed (same rule as "Not approved — window closed")', async () => {
        setSwitch(true);
        const p3 = `${OPEN_WINDOW.slice(0, 7)}-P3`;
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('CHANGES_REQUESTED', { photo: rejectedReview }, 2, p3));
        await expect(service.approve(gifsy, 'cap1', ov())).rejects.toThrow(OVERRIDE_WINDOW_CLOSED_MESSAGE);
      });

      it('a NORMAL approve of a closed-window capture is unchanged (still allowed, no window check)', async () => {
        setSwitch(true);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('SUBMITTED', null, 2, CLOSED_WINDOW));
        const res = await service.approve(gifsy, 'cap1');
        expect(res.capture.status).toBe('APPROVED');
      });
    });

    // ── Owner 2027-01-01: per-tenant override GRACE (visibilityConfig.overrideGraceDays) ─────────────────────────
    // The clock is PINNED (fake system time) to instants around the owner's worked example: the December 2026 window
    // (freq 1 → 2026-12-P1, last day 31 Dec) with 3 days → allowed until 3 Jan 2027 23:59:59.999 IST.
    describe('override grace period (tenant-scoped)', () => {
      const DEC = '2026-12-P1';
      const at = (iso: string) => jest.setSystemTime(new Date(iso));
      const setGrace = (grace: unknown) =>
        mockSettings.getEffectiveSettings.mockResolvedValue({
          visibilityConfig: {
            geoFence: { enabled: true, radiusMeters: 50 }, frequencyPerMonth: 1, allowApproveOverride: true,
            ...(grace === undefined ? {} : { overrideGraceDays: grace }),
          },
        });
      const twoPhotoForm = { fields: [
        { id: 'front', type: 'CAMERA', label: 'Storefront', required: true, order: 1 },
        { id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 2 },
      ] };
      beforeEach(() => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'setInterval'] });
      });
      afterEach(() => jest.useRealTimers());

      it('N=0 / absent (today\'s rule, every other tenant): refused from 1 Jan 00:00 IST; allowed on 31 Dec 23:59 IST', async () => {
        for (const g of [undefined, 0]) {
          setGrace(g);
          mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('CHANGES_REQUESTED', { photo: rejectedReview }, 2, DEC));
          at('2026-12-31T18:30:00.000Z'); // 1 Jan 2027 00:00 IST
          await expect(service.approve(gifsy, 'cap1', ov())).rejects.toThrow(OVERRIDE_WINDOW_CLOSED_MESSAGE);
        }
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
        at('2026-12-31T18:29:00.000Z'); // 31 Dec 23:59 IST — window still open
        expect((await service.approve(gifsy, 'cap1', ov())).capture.status).toBe('APPROVED');
      });

      it('N=3: allowed on 1 Jan and at 3 Jan 23:59 IST (approve-all)', async () => {
        setGrace(3);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('REJECTED', { photo: rejectedReview }, 2, DEC));
        at('2027-01-01T06:00:00.000Z'); // 1 Jan 11:30 IST
        expect((await service.approve(gifsy, 'cap1', ov())).capture.status).toBe('APPROVED');
        at('2027-01-03T18:29:59.000Z'); // 3 Jan 23:59:59 IST
        expect((await service.approve(gifsy, 'cap1', ov())).capture.status).toBe('APPROVED');
        expect(events().every((e: { reasonCode: string }) => e.reasonCode === APPROVE_OVERRIDE_REASON_CODE)).toBe(true);
      });

      it('N=3: refused from 4 Jan 00:00 IST (and later), nothing written', async () => {
        setGrace(3);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('CHANGES_REQUESTED', { photo: rejectedReview }, 2, DEC));
        for (const t of ['2027-01-03T18:30:00.000Z' /* 4 Jan 00:00 IST */, '2027-01-20T06:00:00.000Z']) {
          at(t);
          const err = await service.approve(gifsy, 'cap1', ov()).catch((e) => e);
          expect(err).toBeInstanceOf(BadRequestException);
          expect(err.message).toBe(OVERRIDE_WINDOW_CLOSED_MESSAGE);
        }
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
        expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
      });

      it('N=3 per-photo override: 3 Jan 23:59 IST allowed, 4 Jan 00:00 IST refused', async () => {
        setGrace(3);
        mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({ formSchema: twoPhotoForm });
        const twoCap = {
          ...cap('CHANGES_REQUESTED', { shelf: rejectedReview }, 2, DEC),
          formValues: { front: 'visibility-media/t1/f.jpg', shelf: 'visibility-media/t1/s.jpg' },
        };
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(twoCap);
        const v = view({ expectedRejectedFieldIds: ['shelf'] });
        at('2027-01-03T18:30:00.000Z');
        await expect(service.reviewPhoto(gifsy, 'cap1', 'shelf', 'APPROVED', undefined, undefined, v)).rejects.toThrow(OVERRIDE_WINDOW_CLOSED_MESSAGE);
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
        at('2027-01-03T18:29:00.000Z');
        await service.reviewPhoto(gifsy, 'cap1', 'shelf', 'APPROVED', undefined, undefined, v);
        expect(mockPrisma.visibilityCapture.update).toHaveBeenCalledTimes(1);
      });

      it('an out-of-range / non-integer stored grace counts as 0 (never widens)', async () => {
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('CHANGES_REQUESTED', { photo: rejectedReview }, 2, DEC));
        at('2027-01-01T06:00:00.000Z');
        for (const g of [11, -1, 2.5, '3', true]) {
          setGrace(g);
          await expect(service.approve(gifsy, 'cap1', ov())).rejects.toThrow(OVERRIDE_WINDOW_CLOSED_MESSAGE);
        }
      });

      it('the grace never reaches a switch-OFF tenant (still refused with the no-override text)', async () => {
        mockSettings.getEffectiveSettings.mockResolvedValue({
          visibilityConfig: { geoFence: { enabled: true, radiusMeters: 50 }, frequencyPerMonth: 1, overrideGraceDays: 3 },
        });
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('CHANGES_REQUESTED', { photo: rejectedReview }, 2, DEC));
        at('2027-01-01T06:00:00.000Z');
        await expect(service.approve(gifsy, 'cap1', ov())).rejects.toThrow(PHOTO_REJECTED_APPROVE_MESSAGE);
      });

      it('non-override decisions are unchanged by the grace (normal approve + reject on a closed window)', async () => {
        setGrace(3);
        at('2027-01-20T06:00:00.000Z'); // after the grace
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('SUBMITTED', null, 2, DEC));
        expect((await service.approve(gifsy, 'cap1')).capture.status).toBe('APPROVED');
        mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({ formSchema: twoPhotoForm });
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
          ...cap('SUBMITTED', null, 2, DEC),
          formValues: { front: 'visibility-media/t1/f.jpg', shelf: 'visibility-media/t1/s.jpg' },
        });
        await service.reviewPhoto(gifsy, 'cap1', 'front', 'REJECTED', 'BLURRY');
        await service.reviewPhoto(gifsy, 'cap1', 'shelf', 'APPROVED');
        expect(mockPrisma.visibilityCapture.update).toHaveBeenCalledTimes(3);
      });

      it('adminGetCapture: overrideGrace ONLY during the grace (switch ON); windowClosed unchanged', async () => {
        mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
        const detailRow = { ...cap('CHANGES_REQUESTED', { photo: rejectedReview }, 2, DEC), submissions: [], imageHashes: [], submittedBy: null, approvedBy: null };
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow);
        setGrace(3);
        at('2026-12-31T06:00:00.000Z'); // window still open
        expect('overrideGrace' in (await service.adminGetCapture(gifsy, 'cap1')).capture).toBe(false);
        at('2027-01-02T06:00:00.000Z'); // inside the grace
        const inGrace = (await service.adminGetCapture(gifsy, 'cap1')).capture;
        expect(inGrace).toMatchObject({
          windowClosed: true, overrideGrace: { windowClosedOn: '2026-12-31', allowedUntil: '2027-01-03' },
        });
        at('2027-01-03T18:30:00.000Z'); // 4 Jan 00:00 IST — grace over
        const after = (await service.adminGetCapture(gifsy, 'cap1')).capture;
        expect(after.windowClosed).toBe(true);
        expect('overrideGrace' in after).toBe(false);
        // N=0 → never present.
        setGrace(0);
        at('2027-01-02T06:00:00.000Z');
        expect('overrideGrace' in (await service.adminGetCapture(gifsy, 'cap1')).capture).toBe(false);
        // Switch OFF → never present.
        mockSettings.getEffectiveSettings.mockResolvedValue({
          visibilityConfig: { geoFence: { enabled: true, radiusMeters: 50 }, frequencyPerMonth: 1, overrideGraceDays: 3 },
        });
        expect('overrideGrace' in (await service.adminGetCapture(gifsy, 'cap1')).capture).toBe(false);
      });
    });

    it('adminGetCapture exposes allowApproveOverride ONLY when the switch is ON (absent otherwise)', async () => {
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
      const detailRow = { ...cap('CHANGES_REQUESTED', { photo: rejectedReview }), submissions: [], imageHashes: [], submittedBy: null, approvedBy: null };
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow);
      setSwitch(undefined);
      expect('allowApproveOverride' in (await service.adminGetCapture(gifsy, 'cap1')).capture).toBe(false);
      setSwitch(false);
      expect('allowApproveOverride' in (await service.adminGetCapture(gifsy, 'cap1')).capture).toBe(false);
      setSwitch(true);
      expect((await service.adminGetCapture(gifsy, 'cap1')).capture).toMatchObject({ allowApproveOverride: true });
    });
  });

  // ── Permanent review history (visibility_review_events) ─────────────────────────
  describe('review history events', () => {
    const twoPhotoForm = {
      fields: [
        { id: 'front', type: 'CAMERA', label: 'Storefront', required: true, order: 1 },
        { id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 2 },
      ],
    };
    const cap = (status = 'SUBMITTED', photoReviews: unknown = null) => ({
      id: 'cap1', clientId: 't1', outletId: 'o1', windowKey: '2026-11-P1', status, formVersion: 1, currentVersion: 2,
      formValues: { front: 'visibility-media/t1/front.jpg', shelf: 'visibility-media/t1/shelf.jpg' },
      photoReviews,
    });
    const events = () => mockPrisma.visibilityReviewEvent.createMany.mock.calls.flatMap((c) => c[0].data);
    beforeEach(() => {
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({ formSchema: twoPhotoForm });
    });

    it('per-photo reject writes PHOTO_REJECTED (label, reason, reviewer name) + CHANGES_REQUESTED_RESULT in the SAME tx', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap());
      // Assert the event write happens inside the transaction callback.
      let insideTx = false;
      mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockPrisma) => unknown) => {
        insideTx = true;
        try { return await cb(mockPrisma); } finally { insideTx = false; }
      });
      mockPrisma.visibilityReviewEvent.createMany.mockImplementation(() => {
        expect(insideTx).toBe(true);
        return Promise.resolve({ count: 2 });
      });
      await service.reviewPhoto(gifsy, 'cap1', 'shelf', 'REJECTED', 'BLURRY', 'out of focus');
      expect(events()).toEqual([
        expect.objectContaining({
          clientId: 't1', captureId: 'cap1', outletId: 'o1', windowKey: '2026-11-P1', version: 2,
          action: 'PHOTO_REJECTED', statusAfter: 'CHANGES_REQUESTED', fieldId: 'shelf', fieldLabel: 'Shelf',
          reasonCode: 'BLURRY', reason: 'out of focus', actorUserId: 'admin1', actorName: 'Admin',
        }),
        expect.objectContaining({ action: 'CHANGES_REQUESTED_RESULT', statusAfter: 'CHANGES_REQUESTED', fieldId: null }),
      ]);
    });

    it('a second rejection while already Needs re-take does NOT repeat CHANGES_REQUESTED_RESULT', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(
        cap('CHANGES_REQUESTED', { shelf: { status: 'REJECTED', reasonCode: 'BLURRY', reviewedAt: 'x', reviewedByUserId: 'admin1' } }),
      );
      await service.reviewPhoto(gifsy, 'cap1', 'front', 'REJECTED', 'OTHER');
      expect(events().map((e: { action: string }) => e.action)).toEqual(['PHOTO_REJECTED']);
    });

    it('per-photo approve writes PHOTO_APPROVED with no reason', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap());
      await service.reviewPhoto(gifsy, 'cap1', 'front', 'APPROVED');
      expect(events()).toEqual([
        expect.objectContaining({ action: 'PHOTO_APPROVED', fieldId: 'front', reasonCode: null, reason: null, statusAfter: 'SUBMITTED' }),
      ]);
    });

    it('approve-all writes ONE CAPTURE_APPROVED_ALL; reject-all writes ONE CAPTURE_REJECTED_ALL with the reason', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap());
      await service.approve(gifsy, 'cap1');
      expect(events()).toEqual([expect.objectContaining({ action: 'CAPTURE_APPROVED_ALL', statusAfter: 'APPROVED', actorName: 'Admin' })]);
      mockPrisma.visibilityReviewEvent.createMany.mockClear();
      await service.reject(gifsy, 'cap1', 'WRONG_OUTLET', 'different shop');
      expect(events()).toEqual([
        expect.objectContaining({ action: 'CAPTURE_REJECTED_ALL', statusAfter: 'REJECTED', reasonCode: 'WRONG_OUTLET', reason: 'different shop' }),
      ]);
    });

    it('no event is written when the review is refused', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(cap('APPROVED'));
      await expect(service.reviewPhoto(gifsy, 'cap1', 'front', 'APPROVED')).rejects.toThrow(BadRequestException);
      expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
    });

    it('adminGetCapture returns the history newest-first with names (current-name fallback) + lastReview of the current version', async () => {
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
        ...cap('CHANGES_REQUESTED'), submissions: [], imageHashes: [], submittedBy: null, approvedBy: null,
      });
      const at = (m: number) => new Date(Date.now() - m * 60_000);
      mockPrisma.visibilityReviewEvent.findMany.mockResolvedValue([
        { id: 'e3', version: 2, action: 'PHOTO_REJECTED', statusAfter: 'CHANGES_REQUESTED', fieldId: 'shelf', fieldLabel: 'Shelf', reasonCode: 'BLURRY', reason: null, actorUserId: 'admin9', actorName: null, backfilled: true, createdAt: at(1) },
        { id: 'e2', version: 2, action: 'RESUBMITTED', statusAfter: 'SUBMITTED', fieldId: null, fieldLabel: null, reasonCode: null, reason: null, actorUserId: 'rep1', actorName: 'Rep One', backfilled: false, createdAt: at(5) },
        { id: 'e1', version: 1, action: 'CAPTURE_REJECTED_ALL', statusAfter: 'REJECTED', fieldId: null, fieldLabel: null, reasonCode: 'OTHER', reason: null, actorUserId: 'admin1', actorName: 'Admin', backfilled: false, createdAt: at(10) },
      ]);
      mockPrisma.user.findMany.mockResolvedValue([{ id: 'admin9', name: 'Later Name' }]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(mockPrisma.visibilityReviewEvent.findMany.mock.calls[0][0].where).toEqual({ clientId: 't1', captureId: 'cap1' });
      expect(res.capture.reviewHistory.map((e: { id: string }) => e.id)).toEqual(['e3', 'e2', 'e1']);
      expect(res.capture.reviewHistory[0].actorName).toBe('Later Name');
      expect(res.capture.lastReview).toMatchObject({ actorName: 'Later Name', action: 'PHOTO_REJECTED' });
    });

    // ── L2: lost-update guard + idempotent repeat approve ──────────────────────────
    it('the write is conditional on the row as read (status + version + updatedAt)', async () => {
      const updatedAt = new Date('2026-11-20T10:00:00.000Z');
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({ ...cap(), updatedAt });
      await service.reviewPhoto(gifsy, 'cap1', 'front', 'APPROVED');
      expect(mockPrisma.visibilityCapture.update.mock.calls[0][0].where).toEqual({
        id: 'cap1', status: 'SUBMITTED', currentVersion: 2, updatedAt,
      });
    });

    it('a review that lost the race (row changed meanwhile) → 409 "reload", and NO event is written', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({ ...cap(), updatedAt: new Date() });
      mockPrisma.visibilityCapture.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for an update.', { code: 'P2025', clientVersion: 'x' }),
      );
      const err = await service.reject(gifsy, 'cap1', 'BLURRY').catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toBe(CAPTURE_CHANGED_MESSAGE);
      expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
    });

    it('approving a photo that is ALREADY approved writes nothing (no second event)', async () => {
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(
        cap('SUBMITTED', { front: { status: 'APPROVED', reviewedAt: '2026-11-20T09:00:00.000Z', reviewedByUserId: 'admin1' } }),
      );
      await service.reviewPhoto(gifsy, 'cap1', 'front', 'APPROVED');
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
    });

    // ── B1: imported old-app captures never show the importing admin ───────────────
    it('an imported capture (photo under /vendor-import/) shows the old-app label, never the admin', async () => {
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
        ...cap('APPROVED'),
        formValues: { front: 'visibility-media/bajaj/vendor-import/prod/b/OUT1/2025-06_v1.jpg' },
        approvedByUserId: 'admin1',
        submissions: [], imageHashes: [], submittedBy: null, approvedBy: { id: 'admin1', name: 'Gifsy Admin' },
      });
      mockPrisma.visibilityReviewEvent.findMany.mockResolvedValue([
        // Even a row that names the admin (e.g. written before the fix) is shown as the old app's approval.
        { id: 'e1', version: 2, action: 'CAPTURE_APPROVED_ALL', statusAfter: 'APPROVED', fieldId: null, fieldLabel: null, reasonCode: null, reason: null, actorUserId: 'admin1', actorName: 'Gifsy Admin', backfilled: true, createdAt: new Date('2025-06-20T06:30:00.000Z') },
      ]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture.imported).toBe(true);
      expect(res.capture.approvedBy).toBeNull();
      expect(res.capture.approvedByUserId).toBeNull();
      expect(res.capture.reviewHistory[0]).toMatchObject({ actorName: IMPORTED_REVIEW_ACTOR_LABEL, actorUserId: null });
      expect(res.capture.lastReview).toMatchObject({ actorName: IMPORTED_REVIEW_ACTOR_LABEL, actorUserId: null });
      expect(JSON.stringify(res.capture.reviewHistory)).not.toContain('Gifsy Admin');
    });

    it('same-timestamp events come back in a fixed order (result above the photo decision)', async () => {
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
        ...cap('CHANGES_REQUESTED'), submissions: [], imageHashes: [], submittedBy: null, approvedBy: null,
      });
      const t = new Date('2026-11-20T10:00:00.000Z');
      const ev = (id: string, action: string) => ({ id, version: 2, action, statusAfter: 'CHANGES_REQUESTED', fieldId: null, fieldLabel: null, reasonCode: null, reason: null, actorUserId: 'admin1', actorName: 'Admin', backfilled: false, createdAt: t });
      // DB order by random id puts the photo decision first; the API must not depend on that.
      mockPrisma.visibilityReviewEvent.findMany.mockResolvedValue([ev('zzz', 'PHOTO_REJECTED'), ev('aaa', 'CHANGES_REQUESTED_RESULT')]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture.reviewHistory.map((e: { action: string }) => e.action)).toEqual(['CHANGES_REQUESTED_RESULT', 'PHOTO_REJECTED']);
    });

    it('lastReview is null when the current version has not been reviewed yet', async () => {
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([]);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
        ...cap('SUBMITTED'), submissions: [], imageHashes: [], submittedBy: null, approvedBy: null,
      });
      mockPrisma.visibilityReviewEvent.findMany.mockResolvedValue([
        { id: 'e2', version: 2, action: 'RESUBMITTED', statusAfter: 'SUBMITTED', fieldId: null, fieldLabel: null, reasonCode: null, reason: null, actorUserId: 'rep1', actorName: 'Rep', backfilled: false, createdAt: new Date() },
        { id: 'e1', version: 1, action: 'CAPTURE_REJECTED_ALL', statusAfter: 'REJECTED', fieldId: null, fieldLabel: null, reasonCode: 'OTHER', reason: null, actorUserId: 'admin1', actorName: 'Admin', backfilled: false, createdAt: new Date(Date.now() - 60_000) },
      ]);
      const res = await service.adminGetCapture(gifsy, 'cap1');
      expect(res.capture.lastReview).toBeNull();
      expect(mockPrisma.user.findMany).not.toHaveBeenCalled();
    });
  });

  // ── Back-compat: a single-photo capture approve/reject == today ────────────────
  describe('single-photo capture is identical to today', () => {
    const onePhotoForm = {
      captureGpsOnSubmit: false,
      fields: [{ id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 }],
    };
    beforeEach(() => {
      mockPrisma.visibilityFormVersion.findUnique.mockResolvedValue({ formSchema: onePhotoForm });
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
        id: 'cap1',
        clientId: 't1',
        outletId: 'o1',
        status: 'SUBMITTED',
        formVersion: 1,
        currentVersion: 1,
        formValues: { photo: 'visibility-media/t1/p.jpg' },
        photoReviews: null,
      });
    });

    it('approve → APPROVED (same terminal state as before)', async () => {
      const res = await service.approve(gifsy, 'cap1');
      expect(res.capture.status).toBe('APPROVED');
      expect(mockPrisma.visibilityCapture.update.mock.calls[0][0].data.approvedByUserId).toBe('admin1');
    });

    it('reject → REJECTED (whole-capture reject, same as before)', async () => {
      const res = await service.reject(gifsy, 'cap1', 'POSM_NOT_VISIBLE', 'no material');
      const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
      expect(res.capture.status).toBe('REJECTED');
      expect(data.rejectionReasonCode).toBe('POSM_NOT_VISIBLE');
      expect(data.photoReviews.photo.status).toBe('REJECTED');
    });
  });

  // ── Q4 (owner 2027-01-01): Gifsy is VIEW-ONLY on a campaign-scope tenant (switch on OR recorded periods) ─────────
  describe('Q4 — Gifsy view-only on campaign-scope tenants', () => {
    const geo = { enabled: true, radiusMeters: 50 };
    const CAMPAIGN_ON = { geoFence: geo, frequencyPerMonth: 1, campaigns: true };
    const OFF_WITH_PERIODS = {
      geoFence: geo,
      frequencyPerMonth: 1,
      campaigns: false,
      campaignPeriods: [{ fromMonth: '2026-01', toMonth: '2026-02' }],
    };
    const BAJAJ_CFG = { geoFence: geo, frequencyPerMonth: 2 };
    const detailRow = (over: Record<string, unknown> = {}) => ({
      id: 'cap1',
      clientId: 't1',
      outletId: 'o1',
      outletCode: 'OC1',
      windowKey: currentWindowKey(new Date(), 1),
      status: 'SUBMITTED',
      formVersion: 1,
      currentVersion: 1,
      formValues: { photo: 'visibility-media/t1/x.jpg' },
      photoReviews: null,
      campaignId: null,
      holdAt: null,
      holdByUserId: null,
      holdReason: null,
      submissions: [],
      imageHashes: [],
      submittedBy: { id: 'su1', employeeCode: 'E1' },
      approvedBy: null,
      ...over,
    });
    const cfgIs = (visibilityConfig: Record<string, unknown>) =>
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig });

    for (const [label, cfg] of [
      ['switch ON', CAMPAIGN_ON],
      ['switch OFF with recorded campaign periods', OFF_WITH_PERIODS],
    ] as const) {
      it(`${label}: approve / reject / reviewPhoto → 403 GIFSY_VIEW_ONLY_MESSAGE, nothing written`, async () => {
        cfgIs(cfg);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow());
        const viewOnly = new ForbiddenException(GIFSY_VIEW_ONLY_MESSAGE);
        await expect(service.approve(gifsy, 'cap1')).rejects.toThrow(viewOnly);
        await expect(service.approve(gifsy, 'cap1', { overrideRejected: true, expectedVersion: 1 })).rejects.toThrow(viewOnly);
        await expect(service.reject(gifsy, 'cap1', 'BLURRY')).rejects.toThrow(viewOnly);
        await expect(service.reviewPhoto(gifsy, 'cap1', 'photo', 'APPROVED')).rejects.toThrow(viewOnly);
        await expect(service.reviewPhoto(gifsy, 'cap1', 'photo', 'REJECTED', 'BLURRY')).rejects.toThrow(viewOnly);
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
        expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
        expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      });

      it(`${label}: the Gifsy detail carries reviewReadOnlyReason; the list says it once at the top + each row's stream`, async () => {
        cfgIs(cfg);
        mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow());
        const res = (await service.adminGetCapture(gifsy, 'cap1')) as unknown as { capture: Record<string, unknown> };
        expect(res.capture.reviewReadOnlyReason).toBe(GIFSY_VIEW_ONLY_MESSAGE);

        mockPrisma.visibilityCapture.findMany.mockResolvedValue([
          { id: 'a', windowKey: currentWindowKey(new Date(), 1), campaignId: null, outlet: null },
          { id: 'b', windowKey: currentWindowKey(new Date(), 1), campaignId: 'camp1', outlet: null },
          { id: 'c', windowKey: currentWindowKey(new Date(), 1), campaignId: 'gone', outlet: null },
        ]);
        mockPrisma.visibilityCapture.count.mockResolvedValue(3);
        mockPrisma.visibilityCampaign.findMany.mockResolvedValue([{ id: 'camp1', name: 'Diwali' }]);
        const list = (await service.adminListCaptures(gifsy, {} as never)) as unknown as {
          reviewReadOnlyReason?: string;
          captures: Array<Record<string, unknown>>;
        };
        expect(list.reviewReadOnlyReason).toBe(GIFSY_VIEW_ONLY_MESSAGE);
        expect(list.captures.map((r) => [r.id, r.campaignId, r.campaignName])).toEqual([
          ['a', null, STANDING_CAMPAIGN_LABEL],
          ['b', 'camp1', 'Diwali'],
          ['c', 'gone', 'Unknown campaign'],
        ]);
        expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select).toHaveProperty('campaignId', true);
        expect(mockPrisma.visibilityCampaign.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: { in: ['camp1', 'gone'] }, clientId: 't1' } }),
        );
      });
    }

    it('the view-only check reads FRESH: stale cache says no campaigns, fresh says on → Gifsy approve 403, nothing written', async () => {
      // Simulate the settings cache: until invalidate() runs, the stale (pre-switch) config is served.
      let fresh = false;
      mockSettings.invalidate.mockImplementation(() => {
        fresh = true;
      });
      mockSettings.getEffectiveSettings.mockImplementation(async () => ({
        visibilityConfig: fresh ? CAMPAIGN_ON : BAJAJ_CFG,
      }));
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow());
      try {
        await expect(service.approve(gifsy, 'cap1')).rejects.toThrow(new ForbiddenException(GIFSY_VIEW_ONLY_MESSAGE));
        expect(mockSettings.invalidate).toHaveBeenCalledWith('t1');
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
        expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
      } finally {
        mockSettings.invalidate.mockReset();
        mockSettings.getEffectiveSettings.mockReset();
      }
    });

    it('switch OFF with recorded periods: the Gifsy detail names the stream (campaignId + campaign + hold) so two rows of one outlet-month differ', async () => {
      cfgIs(OFF_WITH_PERIODS);
      mockPrisma.visibilityCampaign.findFirst.mockResolvedValue({ id: 'camp1', name: 'Diwali' });
      // 2027-01-02: the label fallback of a campaign capture reads ITS campaign's current form after a switch-off too.
      (mockPrisma as unknown as Record<string, unknown>).visibilityCampaignForm = { findUnique: jest.fn().mockResolvedValue(null) };
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow({ id: 'std', campaignId: null }));
      const std =(await service.adminGetCapture(gifsy, 'std')) as unknown as { capture: Record<string, unknown> };
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow({ id: 'cmp', campaignId: 'camp1' }));
      const cmp = (await service.adminGetCapture(gifsy, 'cmp')) as unknown as { capture: Record<string, unknown> };
      expect(std.capture).toMatchObject({ campaignId: null, campaign: null, hold: null, holdAt: null });
      expect(cmp.capture).toMatchObject({ campaignId: 'camp1', campaign: { id: 'camp1', name: 'Diwali' }, hold: null });
      // The campaign capture is rendered against ITS campaign form version (also after the switch-off).
      expect(mockPrisma.visibilityCampaignFormVersion.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { campaignId_version: { campaignId: 'camp1', version: expect.any(Number) } } }),
      );
      delete (mockPrisma as unknown as Record<string, unknown>).visibilityCampaignForm;
    });

    it('2027-01-02: the lasting marker alone (switched off, no period) keeps Gifsy view-only and the stream display', async () => {
      cfgIs({ ...BAJAJ_CFG, campaignHistory: true });
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow({ id: 'std', campaignId: null }));
      await expect(service.approve(gifsy, 'std')).rejects.toThrow(new ForbiddenException(GIFSY_VIEW_ONLY_MESSAGE));
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      const std = (await service.adminGetCapture(gifsy, 'std')) as unknown as { capture: Record<string, unknown> };
      expect(std.capture).toMatchObject({ campaignId: null, campaign: null, hold: null });
    });

    it('duplicate matches say where the photo was used before: outlet code + stream + window (campaign history only)', async () => {
      cfgIs(OFF_WITH_PERIODS);
      mockPrisma.visibilityCampaign.findFirst.mockResolvedValue({ id: 'camp1', name: 'Diwali' });
      mockPrisma.visibilityCampaign.findMany = jest.fn().mockResolvedValue([{ id: 'camp1', name: 'Diwali' }]);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue({ ...detailRow({ id: 'std', campaignId: null }), imageHashes: [{ hash: 'h1' }] });
      mockPrisma.visibilityImageHash.findMany.mockResolvedValue([
        { hash: 'h1', captureId: 'cmp', capture: { outletCode: 'OC1', windowKey: '2027-01-P1', campaignId: 'camp1' } },
        { hash: 'h1', captureId: 'x9', capture: { outletCode: 'OC9', windowKey: '2026-12-P1', campaignId: null } },
      ]);
      const res = (await service.adminGetCapture(gifsy, 'std')) as unknown as { capture: { duplicateMatches: unknown[] } };
      expect(res.capture.duplicateMatches).toEqual([
        { hash: 'h1', captureId: 'cmp', outletCode: 'OC1', windowKey: '2027-01-P1', campaignId: 'camp1', stream: 'Diwali' },
        { hash: 'h1', captureId: 'x9', outletCode: 'OC9', windowKey: '2026-12-P1', campaignId: null, stream: 'Standing' },
      ]);
    });

    it('Bajaj: the Gifsy detail carries NO campaign key (campaignId / campaign / hold / hold columns)', async () => {
      cfgIs(BAJAJ_CFG);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow());
      const res = (await service.adminGetCapture(gifsy, 'cap1')) as unknown as { capture: Record<string, unknown> };
      for (const k of ['campaignId', 'campaign', 'hold', 'holdAt', 'holdByUserId', 'holdReason']) {
        expect(res.capture).not.toHaveProperty(k);
      }
      expect(mockPrisma.visibilityCampaign.findFirst).not.toHaveBeenCalled();
    });

    it('Bajaj (no switch, no periods): decisions run as before; detail + list carry NO Q4 key / no stream columns', async () => {
      cfgIs(BAJAJ_CFG);
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow());
      await expect(service.approve(gifsy, 'cap1')).resolves.toEqual(
        expect.objectContaining({ capture: expect.objectContaining({ status: 'APPROVED' }) }),
      );
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow());
      await expect(service.reject(gifsy, 'cap1', 'BLURRY')).resolves.toBeDefined();
      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow());
      await expect(service.reviewPhoto(gifsy, 'cap1', 'photo', 'REJECTED', 'BLURRY')).resolves.toBeDefined();
      expect(mockPrisma.visibilityCapture.update).toHaveBeenCalledTimes(3);

      mockPrisma.visibilityCapture.findFirst.mockResolvedValue(detailRow());
      const res = (await service.adminGetCapture(gifsy, 'cap1')) as unknown as { capture: Record<string, unknown> };
      expect(res.capture).not.toHaveProperty('reviewReadOnlyReason');

      mockPrisma.visibilityCapture.findMany.mockResolvedValue([{ id: 'a', windowKey: currentWindowKey(new Date(), 2), outlet: null }]);
      mockPrisma.visibilityCapture.count.mockResolvedValue(1);
      const list = (await service.adminListCaptures(gifsy, {} as never)) as unknown as Record<string, unknown>;
      expect(Object.keys(list).sort()).toEqual(['captures', 'pagination']);
      const row = (list.captures as Array<Record<string, unknown>>)[0];
      expect(row).not.toHaveProperty('campaignName');
      expect(row).not.toHaveProperty('campaignId');
      expect(mockPrisma.visibilityCapture.findMany.mock.calls[0][0].select).not.toHaveProperty('campaignId');
      expect(mockPrisma.visibilityCampaign.findMany).not.toHaveBeenCalled();
    });
  });
});
