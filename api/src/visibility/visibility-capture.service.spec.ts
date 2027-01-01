import { Readable } from 'node:stream';
/**
 * Unit tests for visibility-capture.service.ts (Stream B).
 *
 * Covers: reach+level auth (allowed-level-in-subtree passes; wrong level / out-of-subtree
 * → canCapture false or 403), window-key computed at submit, geo-fence block / allow /
 * flag-null, first-approved-wins 409, versioned reject→resubmit, and dup-hash surfacing.
 * Prisma / Tenant / TenantSettings / Storage / VisibilityMedia are mocked.
 *
 * Run: npx jest src/visibility/visibility-capture.service.spec.ts
 */

import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  CAPTURE_JUST_REVIEWED_MESSAGE,
  RECAPTURE_REOPEN_HINT,
  GUIDE_IMAGE_AS_PHOTO_MESSAGE,
  GUIDE_UNAVAILABLE_MESSAGE,
  VisibilityCaptureService,
  haversineMeters,
} from './visibility-capture.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { VisibilityMediaService } from './visibility-media.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { windowKeyForDate } from './visibility-window.helper';
import { istMonthKey } from '../common/ist-date';
import { VisibilityGuideService } from './visibility-guide.service';
import { loadEnabledGuide, resolveGuideForOutlet } from './visibility-guide.read';
import { visibilityOutOfScopeReason } from './visibility-scope.helper';
import { CAMPAIGNS_OFF_MESSAGE } from './campaigns/campaigns.contract';
import { fenceDisplayMeters, fenceRawDistanceMeters, formatDistance, formatRadius, outsideFenceMessage } from './geo-fence.helper';

const mockPrisma = {
  // persistCapture reads clients.features for the outlet-master geo-fence gate (outletMasterGeo).
  client: { findUnique: jest.fn() },
  // Location gate: an "outside the fence" refusal is recorded (features.requireLocation tenants only).
  auditLog: { create: jest.fn().mockResolvedValue({}) },
  salesUser: { findFirst: jest.fn(), findMany: jest.fn() },
  salesUserAssignment: { findMany: jest.fn() },
  outlet: { findFirst: jest.fn(), findMany: jest.fn() },
  channelPartner: { findFirst: jest.fn() },
  visibilityForm: { findUnique: jest.fn() },
  // The form a capture was taken against (partial re-capture: tells a field ADDED since from one left blank).
  visibilityFormVersion: { findMany: jest.fn() },
  visibilityCapture: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  visibilityCaptureSubmission: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  // Permanent review history: submit / resubmit append an event in the same tx.
  visibilityReviewEvent: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
  visibilityImageHash: { findMany: jest.fn() },
  // Visibility Guide (rep read path) — set per test in the getOutletGuide block.
  visibilityGuide: { findUnique: jest.fn() },
  visibilityGuideVersion: { findMany: jest.fn() },
  visibilityGuideCampaign: { findMany: jest.fn() },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $transaction: jest.fn((arg: any) =>
    typeof arg === 'function' ? arg(mockPrisma) : Promise.all(arg),
  ),
};

/**
 * The (outlet, window) capture lookups of a submit are findFirst (the old compound unique became two per-stream partial
 * indexes): `rows` answer them in order (prior row, then the in-tx re-read); the in-tx first-approved check
 * (where.status === 'APPROVED') answers `approved`. Anything past the queue → null.
 */
function captureLookups(rows: unknown[], approved: unknown = null): void {
  const queue = [...rows];
  mockPrisma.visibilityCapture.findFirst.mockImplementation((args: { where?: { status?: string } }) =>
    Promise.resolve(args?.where?.status === 'APPROVED' ? approved : queue.length ? queue.shift() : null),
  );
}

const mockTenant = {
  resolveVisibilityEnabled: jest.fn(),
  resolveVisibilityCaptureMode: jest.fn(),
};
const mockSettings = { getEffectiveSettings: jest.fn(), invalidate: jest.fn() };
const mockStorage = { openBoundedObject: jest.fn() };
const mockMedia = {
  computeImageHash: jest.fn(),
  computeImageHashFromStream: jest.fn(),
  recordImageHashes: jest.fn(),
  uploadMedia: jest.fn(),
};

/** The current IST window key at freq=1 (used by the resubmit specs). */
const CUR_WINDOW = windowKeyForDate(new Date(), 1);

const user: JwtPayload = { sub: 'u1', role: 'SALES_SO', clientId: 't1', phone: '9', name: 'Rep' };

const config = {
  outletScope: ['SSS'],
  frequencyPerMonth: 1,
  allowedSalesLevels: ['SO'],
  geoFence: { enabled: true, radiusMeters: 50 },
};

const form = {
  clientId: 't1',
  version: 3,
  formSchema: {
    captureGpsOnSubmit: true,
    fields: [
      { id: 'photo', type: 'CAMERA', label: 'Shelf', required: true, order: 1 },
      { id: 'geo', type: 'GPS_POINT', label: 'Location', required: false, order: 2 },
    ],
  },
};

const outletRow = {
  id: 'o1',
  outletCode: 'OC1',
  name: 'Shop 1',
  partnerId: 'p1',
  outletType: { code: 'SSS' },
};

/** A submit payload whose GPS is ~15 m from the reference (inside a 50 m fence). */
const nearFormValues = {
  photo: 'visibility-media/t1/x.jpg',
  geo: { lat: 12.9001, lng: 77.5001, accuracy: 10 },
};

function refKyc(lat: number, lng: number) {
  return { kycSubmissions: [{ boardPhotoLat: lat, boardPhotoLng: lng }] };
}

describe('VisibilityCaptureService', () => {
  let service: VisibilityCaptureService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('PHOTO_APPROVAL');
    mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: config });
    // Default: tenant NOT geo-enabled (no outletMasterGeo flag) → legacy KYC-board-ref fence
    // (byte-identical to before). The outletMasterGeo tests override this per case.
    // requireLocation is DEFAULT ON since 2026-11-21 — these legacy cases run with the explicit emergency-off
    // (`false`), which must stay byte-identical to the pre-gate behaviour.
    mockPrisma.client.findUnique.mockResolvedValue({ features: { requireLocation: false } });

    // Caller = SO (allowed), with an active assignment to o1 (in-subtree).
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'SO' } });
    mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', reportingToId: null }]);
    mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1' }]);
    mockPrisma.outlet.findFirst.mockResolvedValue(outletRow);
    mockPrisma.visibilityForm.findUnique.mockResolvedValue(form);
    mockPrisma.channelPartner.findFirst.mockResolvedValue(refKyc(12.9, 77.5));
    mockStorage.openBoundedObject.mockResolvedValue({ stream: Readable.from([Buffer.from('img')]), size: (Buffer.from('img')).length, contentType: 'image/jpeg' });
    mockMedia.computeImageHashFromStream.mockResolvedValue('hashA');
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: [] });

    // Transaction internals: no approved row, no current row → create path.
    mockPrisma.visibilityCapture.findFirst.mockResolvedValue(null);
    mockPrisma.visibilityCapture.findUnique.mockResolvedValue(null);
    mockPrisma.visibilityCapture.create.mockResolvedValue({ id: 'cap1', currentVersion: 1 });
    mockPrisma.visibilityCapture.update.mockResolvedValue({ id: 'cap1', currentVersion: 2 });
    mockPrisma.visibilityCaptureSubmission.create.mockResolvedValue({ id: 'sub1' });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VisibilityCaptureService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StorageService, useValue: mockStorage },
        { provide: TenantService, useValue: mockTenant },
        { provide: TenantSettingsService, useValue: mockSettings },
        { provide: VisibilityMediaService, useValue: mockMedia },
        // The guide read entry point, backed by the same Prisma mock (no cache) so each test sees its own guide rows.
        {
          provide: VisibilityGuideService,
          useValue: {
            isGuideEnabled: jest.fn(async (cid: string) => (await loadEnabledGuide(mockPrisma as never, cid)) !== null),
            resolveForOutlet: jest.fn((cid: string, o: never, m: string, f: never) =>
              resolveGuideForOutlet(mockPrisma as never, cid, o, m, f),
            ),
          },
        },
      ],
    }).compile();
    service = module.get(VisibilityCaptureService);
  });

  // ── Gates ──────────────────────────────────────────────────────────────────
  it('403s when visibilityEnabled is OFF', async () => {
    mockTenant.resolveVisibilityEnabled.mockResolvedValue(false);
    await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('403s a submit when capture-mode is not PHOTO_APPROVAL', async () => {
    mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('AMOUNT_UPLOAD');
    await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues })).rejects.toThrow(
      ForbiddenException,
    );
  });

  // ── Window-key + happy submit ────────────────────────────────────────────────
  it('creates v1 SUBMITTED with the IST window-key computed at submit + geo inside fence', async () => {
    const res = await service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues });
    expect(res.version).toBe(1);
    expect(res.geoFenceOk).toBe(true);
    const createArg = mockPrisma.visibilityCapture.create.mock.calls[0][0].data;
    expect(createArg.windowKey).toBe(windowKeyForDate(new Date(), 1));
    expect(createArg.status).toBe('SUBMITTED');
    expect(createArg.currentVersion).toBe(1);
    expect(mockMedia.recordImageHashes).toHaveBeenCalledWith(mockPrisma, 't1', 'cap1', ['hashA']);
    // Permanent review history: one SUBMITTED event (v1, the rep as actor), written via the tx client.
    expect(mockPrisma.visibilityReviewEvent.createMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.visibilityReviewEvent.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({
        clientId: 't1', captureId: 'cap1', outletId: 'o1', windowKey: createArg.windowKey, version: 1,
        action: 'SUBMITTED', statusAfter: 'SUBMITTED', actorUserId: user.sub,
      }),
    ]);
  });

  // ── Geo-fence ────────────────────────────────────────────────────────────────
  it('BLOCKS a capture outside the geo-fence radius (geoFenceOk false → 403)', async () => {
    mockPrisma.channelPartner.findFirst.mockResolvedValue(refKyc(13.5, 78.5)); // far away
    await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues })).rejects.toThrow(
      ForbiddenException,
    );
    // Same wording for every tenant (owner 2026-11-28): the fence distance + the tenant's configured radius (50 m).
    const d = formatDistance(haversineMeters(12.9001, 77.5001, 13.5, 78.5), 50);
    expect(d).toMatch(/ km$/);
    await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues })).rejects.toThrow(
      `Location: You are ${d} from the outlet. You need to be within 50 m. Please go to the outlet and try again.`,
    );
    expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
  });

  it('non-gated per-photo form: an outside photo blocks with the same distance + radius wording', async () => {
    mockPrisma.visibilityForm.findUnique.mockResolvedValue({
      clientId: 't1', version: 4,
      formSchema: { captureGpsOnSubmit: false, fields: [{ id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geotag: true, geoFenceRequired: true }] },
    });
    const fix = { lat: 12.9012, lng: 77.5, accuracy: 10 }; // ~133 m north of the KYC board (12.9, 77.5)
    const m = Math.ceil(haversineMeters(fix.lat, fix.lng, 12.9, 77.5)); // outside → rounded UP
    await expect(
      service.submitCapture(user, { outletId: 'o1', formValues: { w1: { key: 'visibility-media/t1/w1.jpg', geo: fix } } }),
    ).rejects.toThrow(`Window 1: You are ${m} m from the outlet. You need to be within 50 m. Please go to the outlet and try again.`);
    expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
  });

  it('non-gated per-photo form with ZERO GPS_POINT fields: an inside photo is accepted (no "GPS required" block)', async () => {
    mockPrisma.visibilityForm.findUnique.mockResolvedValue({
      clientId: 't1', version: 4,
      formSchema: { captureGpsOnSubmit: false, fields: [{ id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geotag: true, geoFenceRequired: true }] },
    });
    const fix = { lat: 12.9001, lng: 77.5, accuracy: 10 }; // ~11 m from the KYC board (12.9, 77.5), inside 50 m
    const res = await service.submitCapture(user, { outletId: 'o1', formValues: { w1: { key: 'visibility-media/t1/w1.jpg', geo: fix } } });
    expect(res.geoFenceOk).toBe(true);
    expect(mockPrisma.visibilityCapture.create.mock.calls[0][0].data).toMatchObject({ captureLat: 12.9001, captureLng: 77.5, geoFenceOk: true });
  });

  it('ALLOWS but FLAGS when the outlet has no reference geo (geoFenceOk null)', async () => {
    mockPrisma.channelPartner.findFirst.mockResolvedValue({ kycSubmissions: [] });
    const res = await service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues });
    expect(res.geoFenceOk).toBeNull();
    expect(res.flags).toContain('GEO_UNVERIFIABLE');
    expect(mockPrisma.visibilityCapture.create).toHaveBeenCalled();
  });

  // ── Outlet-master geo-fence (Bajaj-only via clients.features.outletMasterGeo) ─────────────
  // When ON, the reference becomes the OUTLET-MASTER lat/long, the fence is forced on at 200 m
  // (ignoring config.geoFence 50 m/enabled), outside → block with the owner message, and missing
  // master coords / no fix → unverifiable (allow + flag). Deoleo / non-gated stays byte-identical.
  describe('outlet-master geo-fence (outletMasterGeo gate)', () => {
    // Owner 2026-11-28: the block message states the FENCE's distance + radius (never the phone's ±accuracy).
    // These cases use the legacy GPS-point form → the message names its GPS field ("Location").
    const BLOCK_MSG = /^Location: You are \d+(\.\d)? (m|km) from the outlet\. You need to be within 200 m\. Please go to the outlet and try again\.$/;
    const gatedOn = () =>
      mockPrisma.client.findUnique.mockResolvedValue({ features: { outletMasterGeo: true, requireLocation: false } });
    /** outletRow + outlet-master coords (loadInScopeOutlet now selects latitude/longitude). */
    const outletWithMaster = (lat: number | null, lng: number | null) => ({
      ...outletRow,
      latitude: lat,
      longitude: lng,
    });
    // Form values whose GPS is ~14 m from (12.9, 77.5).
    const nearMaster = { photo: 'visibility-media/t1/x.jpg', geo: { lat: 12.9001, lng: 77.5001, accuracy: 10 } };
    const noGeo = { photo: 'visibility-media/t1/x.jpg' };

    it('uses the OUTLET-MASTER reference (not the KYC board) and ALLOWS within 200 m', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5)); // master near subject
      mockPrisma.channelPartner.findFirst.mockResolvedValue(refKyc(13.5, 78.5));     // KYC board FAR
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: nearMaster });
      // Proof the master ref (near) won over the KYC board (far): fence passes.
      expect(res.geoFenceOk).toBe(true);
      expect(mockPrisma.visibilityCapture.create).toHaveBeenCalled();
    });

    it('BLOCKS outside 200 m of the OUTLET-MASTER with the exact owner message', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(13.5, 78.5)); // master FAR from subject
      mockPrisma.channelPartner.findFirst.mockResolvedValue(refKyc(12.9, 77.5));     // KYC board near (would pass legacy)
      await expect(
        service.submitCapture(user, { outletId: 'o1', formValues: nearMaster }),
      ).rejects.toThrow(BLOCK_MSG);
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('UNVERIFIABLE + allowed when the outlet has NO master coords (never blocks)', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(null, null));
      mockPrisma.channelPartner.findFirst.mockResolvedValue(refKyc(12.9, 77.5)); // KYC board ignored under gate
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: nearMaster });
      expect(res.geoFenceOk).toBeNull();
      expect(res.flags).toContain('GEO_UNVERIFIABLE');
      expect(mockPrisma.visibilityCapture.create).toHaveBeenCalled();
    });

    it('UNVERIFIABLE + allowed when there is no photo GPS fix (no H1 hard-block under the gate)', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: noGeo });
      expect(res.geoFenceOk).toBeNull();
      expect(res.flags).toContain('GEO_UNVERIFIABLE');
      expect(mockPrisma.visibilityCapture.create).toHaveBeenCalled();
    });

    it('REGRESSION: with the gate OFF, outlet-master coords are IGNORED (uses the KYC board ref)', async () => {
      // Gate off (default). Master coords far, KYC board near → legacy fence uses the board → passes.
      mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(13.5, 78.5));
      mockPrisma.channelPartner.findFirst.mockResolvedValue(refKyc(12.9, 77.5));
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: nearMaster });
      expect(res.geoFenceOk).toBe(true);
      expect(mockPrisma.visibilityCapture.create).toHaveBeenCalled();
    });

    // ── ACCURACY BUFFER (gated path) ──────────────────────────────────────────────────
    // A fix whose OWN reported accuracy is worse than the (forced 200 m) fence radius cannot be
    // trusted to place the capture in/out → UNVERIFIABLE (allow + flag), never 'outside'.
    it('ACCURACY BUFFER: fix accuracy > 200 m (near master) → UNVERIFIABLE + allowed, never blocked', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5)); // master near subject
      const imprecise = { photo: 'visibility-media/t1/x.jpg', geo: { lat: 12.9001, lng: 77.5001, accuracy: 250 } };
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: imprecise });
      expect(res.geoFenceOk).toBeNull();
      expect(res.flags).toContain('GEO_UNVERIFIABLE');
      expect(res.distanceMeters).toBeNull();
      expect(mockPrisma.visibilityCapture.create).toHaveBeenCalled();
    });

    it('ACCURACY BUFFER: a precise (≤200 m) fix that is FAR still BLOCKS (buffer does not weaken a real outside)', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(13.5, 78.5)); // master FAR from subject
      const preciseFar = { photo: 'visibility-media/t1/x.jpg', geo: { lat: 12.9001, lng: 77.5001, accuracy: 20 } };
      await expect(
        service.submitCapture(user, { outletId: 'o1', formValues: preciseFar }),
      ).rejects.toThrow(BLOCK_MSG);
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('ACCURACY BUFFER is NOT applied with the gate OFF (a high-accuracy near fix still passes the legacy fence)', async () => {
      // Gate off (default). Imprecise (250 m) but geometrically near the KYC board (14 m < 50 m)
      // → legacy fence passes; the accuracy buffer is gated-only so it never fires here.
      mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(13.5, 78.5));
      mockPrisma.channelPartner.findFirst.mockResolvedValue(refKyc(12.9, 77.5));
      const imprecise = { photo: 'visibility-media/t1/x.jpg', geo: { lat: 12.9001, lng: 77.5001, accuracy: 250 } };
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: imprecise });
      expect(res.geoFenceOk).toBe(true);
      expect(mockPrisma.visibilityCapture.create).toHaveBeenCalled();
    });

    // ── LOCATION GATE (features.requireLocation — owner 2026-11-18; LOCATION-GATE.md) ──────────
    describe('requireLocation', () => {
      const NO_LOC = /Location is required to submit a visibility capture/;
      // Gate fixes carry a recent capturedAt (the rule checks freshness — never a hardcoded date).
      const nearNow = () => ({ photo: 'visibility-media/t1/x.jpg', geo: { lat: 12.9001, lng: 77.5001, accuracy: 10, capturedAt: new Date().toISOString() } });
      const requireOn = (extra: Record<string, unknown> = {}) =>
        mockPrisma.client.findUnique.mockResolvedValue({ features: { requireLocation: true, ...extra } });

      it('ON + no GPS on the capture → 400 before any write (legacy GPS_POINT form)', async () => {
        requireOn({ outletMasterGeo: true });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        await expect(service.submitCapture(user, { outletId: 'o1', formValues: noGeo })).rejects.toThrow(NO_LOC);
        expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
      });

      it('ON + no GPS field value but the phone sent a submit-time captureGeo → accepted (fresh fix of this request)', async () => {
        requireOn({ outletMasterGeo: true });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        const res = await service.submitCapture(user, {
          outletId: 'o1', formValues: noGeo, captureGeo: { lat: 12.9001, lng: 77.5001, accuracy: 9, capturedAt: new Date().toISOString() },
        } as never);
        expect(res.version).toBe(1);
        expect(mockPrisma.visibilityCapture.create).toHaveBeenCalled();
      });

      // ── AUDIT #1: a capture whose photos carried a fix is never stored as "No GPS" ──
      const perPhotoForm = {
        clientId: 't1', version: 4,
        formSchema: { fields: [{ id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 1, geoFenceRequired: true }] },
      };
      const shelf = (accuracy: number) => ({
        shelf: { key: 'visibility-media/t1/x.jpg', geo: { lat: 12.9001, lng: 77.5001, accuracy, capturedAt: new Date().toISOString() } },
      });

      it('AUDIT #1: ON + outlet WITHOUT master coordinates → the photo fix is still stored (unverifiable, not "No GPS")', async () => {
        requireOn({ outletMasterGeo: true });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(null, null));
        mockPrisma.visibilityForm.findUnique.mockResolvedValue(perPhotoForm);
        const res = await service.submitCapture(user, { outletId: 'o1', formValues: shelf(12) });
        expect(res.geoFenceOk).toBeNull();
        const data = mockPrisma.visibilityCapture.create.mock.calls[0][0].data;
        expect(data).toMatchObject({ captureLat: 12.9001, captureLng: 77.5001, captureAccuracy: 12, distanceMeters: null });
        expect(mockPrisma.visibilityCaptureSubmission.create.mock.calls[0][0].data.captureLat).toBe(12.9001);
      });

      it('AUDIT #1: ON + a fix worse than 200 m → stored with its accuracy (reported as poor accuracy), verdict unchanged', async () => {
        requireOn({ outletMasterGeo: true });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        mockPrisma.visibilityForm.findUnique.mockResolvedValue(perPhotoForm);
        const res = await service.submitCapture(user, { outletId: 'o1', formValues: shelf(350) });
        expect(res.geoFenceOk).toBeNull();
        expect(res.distanceMeters).toBeNull();
        expect(mockPrisma.visibilityCapture.create.mock.calls[0][0].data).toMatchObject({ captureLat: 12.9001, captureAccuracy: 350 });
      });

      it('GEO-TAG DROP: a form with ZERO GPS_POINT fields (only geotagged fence photos) + captureGeo → accepted; stored fix = the FIRST photo', async () => {
        requireOn({ outletMasterGeo: true });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        mockPrisma.visibilityForm.findUnique.mockResolvedValue({
          clientId: 't1', version: 5,
          formSchema: { captureGpsOnSubmit: false, fields: [
            { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geotag: true, geoFenceRequired: true },
            { id: 'w2', type: 'CAMERA', label: 'Window 2', required: true, order: 2, geotag: true, geoFenceRequired: true },
          ] },
        });
        const now = new Date().toISOString();
        const res = await service.submitCapture(user, {
          outletId: 'o1',
          formValues: {
            w1: { key: 'visibility-media/t1/w1.jpg', geo: { lat: 12.9002, lng: 77.5, accuracy: 7, capturedAt: now } },
            w2: { key: 'visibility-media/t1/w2.jpg', geo: { lat: 12.9004, lng: 77.5, accuracy: 9, capturedAt: now } },
          },
          captureGeo: { lat: 12.9003, lng: 77.5, accuracy: 6, capturedAt: now },
        } as never);
        expect(res.geoFenceOk).toBe(true);
        expect(res.flags).not.toContain('GEO_UNVERIFIABLE');
        const data = mockPrisma.visibilityCapture.create.mock.calls[0][0].data;
        expect(data).toMatchObject({ formVersion: 5, captureLat: 12.9002, captureLng: 77.5, captureAccuracy: 7, geoFenceOk: true });
        expect(data.distanceMeters).toBeGreaterThan(0);
        expect(data.distanceMeters).toBeLessThan(200);
      });

      it('ROUND 3 #3: phone clock more than 24 h off → 400 "set date and time to automatic"', async () => {
        requireOn({ outletMasterGeo: true });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        await expect(
          service.submitCapture(user, { outletId: 'o1', formValues: nearNow(), clientNow: new Date(Date.now() + 2 * 86_400_000).toISOString() } as never),
        ).rejects.toThrow(/date and time are wrong/);
        expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
      });

      it('ROUND 3 #8: the stored fix prefers the fresh captureGeo of this request over a carried-forward photo', async () => {
        requireOn({ outletMasterGeo: true });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(null, null)); // no reference → fallback path
        mockPrisma.visibilityForm.findUnique.mockResolvedValue({
          clientId: 't1', version: 4,
          formSchema: { fields: [
            { id: 'old', type: 'CAMERA', label: 'Old', required: false, order: 1, geotag: true },
            { id: 'plain', type: 'CAMERA', label: 'Plain', required: false, order: 2 },
          ] },
        });
        // A CHANGES_REQUESTED row whose APPROVED photo carries an old location elsewhere.
        captureLookups([
          {
            id: 'cap1', status: 'CHANGES_REQUESTED', currentVersion: 1,
            formValues: { old: { key: 'visibility-media/t1/o.jpg', geo: { lat: 13.5, lng: 78.5, accuracy: 5, capturedAt: '2026-01-01T00:00:00.000Z' } }, plain: 'visibility-media/t1/p.jpg' },
            photoReviews: { old: { status: 'APPROVED' }, plain: { status: 'REJECTED' } },
          },
          { id: 'cap1', status: 'CHANGES_REQUESTED', currentVersion: 1 },
        ]);
        await service.submitCapture(user, {
          outletId: 'o1',
          formValues: { plain: 'visibility-media/t1/p2.jpg' },
          captureGeo: { lat: 12.9001, lng: 77.5001, accuracy: 7, capturedAt: new Date().toISOString() },
        } as never);
        const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
        expect(data).toMatchObject({ captureLat: 12.9001, captureLng: 77.5001, captureAccuracy: 7 });
      });

      it('ROUND 4 #2: fence path — the STORED fix is the fresh photo of this request, not the farther carried one; verdict unchanged', async () => {
        requireOn({ outletMasterGeo: true });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        mockPrisma.visibilityForm.findUnique.mockResolvedValue({
          clientId: 't1', version: 4,
          formSchema: { fields: [
            { id: 'a', type: 'CAMERA', label: 'A', required: false, order: 1, geoFenceRequired: true },
            { id: 'b', type: 'CAMERA', label: 'B', required: false, order: 2, geoFenceRequired: true },
          ] },
        });
        // Carried APPROVED photo ~145 m away (inside 200 m, the farthest); the re-shot photo ~15 m away.
        captureLookups([
          {
            id: 'cap1', status: 'CHANGES_REQUESTED', currentVersion: 1,
            formValues: { a: { key: 'visibility-media/t1/a.jpg', geo: { lat: 12.9013, lng: 77.5, accuracy: 8, capturedAt: '2026-01-01T00:00:00.000Z' } }, b: { key: 'visibility-media/t1/b.jpg' } },
            photoReviews: { a: { status: 'APPROVED' }, b: { status: 'REJECTED' } },
          },
          { id: 'cap1', status: 'CHANGES_REQUESTED', currentVersion: 1 },
        ]);
        const res = await service.submitCapture(user, {
          outletId: 'o1',
          formValues: { b: { key: 'visibility-media/t1/b2.jpg', geo: { lat: 12.9001, lng: 77.5001, accuracy: 6, capturedAt: new Date().toISOString() } } },
        } as never);
        expect(res.geoFenceOk).toBe(true); // verdict from every photo, as before
        const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
        expect(data).toMatchObject({ captureLat: 12.9001, captureLng: 77.5001, captureAccuracy: 6 });
        expect(data.distanceMeters).toBeLessThan(30); // distance of the SAME stored fix (not the carried 145 m)
      });

      it('ROUND 4 #2: OFF (Deoleo-like, outletMasterGeo only) → the fence path keeps storing the farthest photo as before', async () => {
        gatedOn();
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        mockPrisma.visibilityForm.findUnique.mockResolvedValue({
          clientId: 't1', version: 4,
          formSchema: { fields: [
            { id: 'a', type: 'CAMERA', label: 'A', required: false, order: 1, geoFenceRequired: true },
            { id: 'b', type: 'CAMERA', label: 'B', required: false, order: 2, geoFenceRequired: true },
          ] },
        });
        await service.submitCapture(user, {
          outletId: 'o1',
          formValues: {
            a: { key: 'visibility-media/t1/a.jpg', geo: { lat: 12.9013, lng: 77.5, accuracy: 8 } },
            b: { key: 'visibility-media/t1/b.jpg', geo: { lat: 12.9001, lng: 77.5001, accuracy: 6 } },
          },
        } as never);
        expect(mockPrisma.visibilityCapture.create.mock.calls[0][0].data).toMatchObject({ captureLat: 12.9013, captureAccuracy: 8 });
      });

      it('AUDIT #1: OFF (Deoleo) → stored values unchanged (no fallback: NULL location columns as before)', async () => {
        gatedOn();
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(null, null));
        mockPrisma.visibilityForm.findUnique.mockResolvedValue(perPhotoForm);
        await service.submitCapture(user, { outletId: 'o1', formValues: shelf(12) });
        expect(mockPrisma.visibilityCapture.create.mock.calls[0][0].data.captureLat).toBeNull();
      });

      it('ON + a valid fix near the outlet → accepted, nothing recorded', async () => {
        requireOn({ outletMasterGeo: true });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        const res = await service.submitCapture(user, { outletId: 'o1', formValues: nearNow() });
        expect(res.geoFenceOk).toBe(true);
        expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
      });

      it('ON + per-photo form, a fence photo WITHOUT a fix → 400 naming the photo', async () => {
        requireOn({ outletMasterGeo: true });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        mockPrisma.visibilityForm.findUnique.mockResolvedValue({
          clientId: 't1', version: 4,
          formSchema: { fields: [{ id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 1, geoFenceRequired: true }] },
        });
        await expect(
          service.submitCapture(user, { outletId: 'o1', formValues: { shelf: { key: 'visibility-media/t1/x.jpg' } } }),
        ).rejects.toThrow(/"Shelf"/);
        expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
      });

      it('ON + outside the fence → owner message AND one LOCATION_FENCE_BLOCK audit row (flow VISIBILITY)', async () => {
        requireOn({ outletMasterGeo: true });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(13.5, 78.5));
        await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearNow() })).rejects.toThrow(BLOCK_MSG);
        expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(1);
        expect(mockPrisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
          action: 'REJECT', entityType: 'LOCATION_FENCE_BLOCK', entityId: 'o1', actorId: 'u1',
          metadata: { flow: 'VISIBILITY', clientId: 't1' },
        });
      });

      // DEFAULT ON (owner 2026-11-21): a tenant with NO requireLocation key (or no client row) is gated.
      it.each([
        ['absent key', { features: { outletMasterGeo: true } }],
        ['empty features', { features: {} }],
        ['no client row', null],
      ])('DEFAULT ON — %s → a rep capture without GPS is refused (400, nothing written)', async (_l, row) => {
        mockPrisma.client.findUnique.mockResolvedValue(row);
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        await expect(service.submitCapture(user, { outletId: 'o1', formValues: noGeo })).rejects.toThrow(NO_LOC);
        expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
      });

      it('DEFAULT ON — absent key + a fresh fix → accepted', async () => {
        mockPrisma.client.findUnique.mockResolvedValue({ features: { outletMasterGeo: true } });
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        const res = await service.submitCapture(user, { outletId: 'o1', formValues: nearNow() });
        expect(res.version).toBe(1);
      });

      it('explicit false (emergency off) → no GPS still allowed + flagged and an outside block records NOTHING (Deoleo parity)', async () => {
        gatedOn();
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(12.9, 77.5));
        const res = await service.submitCapture(user, { outletId: 'o1', formValues: noGeo });
        expect(res.flags).toContain('GEO_UNVERIFIABLE');
        mockPrisma.outlet.findFirst.mockResolvedValue(outletWithMaster(13.5, 78.5));
        mockPrisma.visibilityCapture.findUnique.mockResolvedValue(null);
        await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearNow() })).rejects.toThrow(BLOCK_MSG);
        expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
      });
    });
  });

  // ── Prod bug 2026-11-19: conditional (Privilege-only) fence photo hidden at an Elite/Unnati outlet ───────────
  // Bajaj form version cmwdgt7u2001e01s6ty73t1z5: Window 1 (required, fence) + Window 2 (fence, visible/required only
  // when __subProgram__ == Privilege) + the two GPS points. Outlet-master coords (12.9, 77.5).
  describe('conditional fence photos (outletMasterGeo tenants)', () => {
    const privilegeOnly = { op: 'eq', value: 'Privilege', fieldId: '__subProgram__' };
    const bajajForm = {
      clientId: 't1', version: 7,
      formSchema: {
        fields: [
          { id: 'wtk11hn', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geotag: true, geoFenceRequired: true },
          { id: 'g1', type: 'GPS_POINT', label: 'Geo tag 1', required: false, order: 2 },
          { id: 'np9d0cc', type: 'CAMERA', label: 'Window 2', required: false, order: 3, geotag: true, geoFenceRequired: true, visibleWhen: privilegeOnly, requiredWhen: privilegeOnly },
          { id: 'g2', type: 'GPS_POINT', label: 'Geo Tag 2', required: false, order: 4, visibleWhen: privilegeOnly, requiredWhen: privilegeOnly },
        ],
      },
    };
    const near = (key: string) => ({ key: `visibility-media/t1/${key}.jpg`, geo: { lat: 12.9003, lng: 77.5001, accuracy: 20 } }); // ~34 m
    const far = (key: string) => ({ key: `visibility-media/t1/${key}.jpg`, geo: { lat: 12.95, lng: 77.55, accuracy: 10 } });
    const outlet = (programCategory: string, gate = true) => {
      mockPrisma.client.findUnique.mockResolvedValue(
        gate ? { features: { outletMasterGeo: true, requireLocation: false } } : { features: { requireLocation: false } },
      );
      mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, latitude: 12.9, longitude: 77.5, programCategory });
      mockPrisma.visibilityForm.findUnique.mockResolvedValue(bajajForm);
    };

    it.each(['Elite', 'Unnati'])('%s outlet, only Window 1 inside → geoFenceOk TRUE, no GEO_UNVERIFIABLE', async (cat) => {
      outlet(cat);
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: { wtk11hn: near('w1') } });
      expect(res.geoFenceOk).toBe(true);
      expect(res.flags).not.toContain('GEO_UNVERIFIABLE');
      expect(mockPrisma.visibilityCapture.create.mock.calls[0][0].data.geoFenceOk).toBe(true);
      expect(mockPrisma.visibilityCaptureSubmission.create.mock.calls[0][0].data.geoFenceOk).toBe(true);
    });

    it('Privilege outlet, both windows inside → TRUE', async () => {
      outlet('Privilege');
      const res = await service.submitCapture(user, {
        outletId: 'o1',
        formValues: { wtk11hn: near('w1'), np9d0cc: near('w2'), g2: { lat: 12.9003, lng: 77.5001, accuracy: 20 } },
      });
      expect(res.geoFenceOk).toBe(true);
      expect(res.flags).not.toContain('GEO_UNVERIFIABLE');
    });

    it('Privilege outlet, Window 2 missing → the required-field error (as today)', async () => {
      outlet('Privilege');
      await expect(
        service.submitCapture(user, { outletId: 'o1', formValues: { wtk11hn: near('w1'), g2: { lat: 12.9, lng: 77.5 } } }),
      ).rejects.toThrow(/Window 2.*is required/);
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('Privilege outlet, Window 2 outside → BLOCKED', async () => {
      outlet('Privilege');
      await expect(
        service.submitCapture(user, {
          outletId: 'o1',
          formValues: { wtk11hn: near('w1'), np9d0cc: far('w2'), g2: { lat: 12.95, lng: 77.55 } },
        }),
      ).rejects.toThrow(
        // The WORST (farthest) fence photo's distance — Window 2 — in km, plus the forced 200 m radius.
        `Window 2: You are ${formatDistance(haversineMeters(12.95, 77.55, 12.9, 77.5), 200)} from the outlet. You need to be within 200 m. Please go to the outlet and try again.`,
      );
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('audit #6: outlet-master tenant, Window 1 fix at 0,0 → unverifiable (allow + flag), never "far from the outlet"', async () => {
      outlet('Elite');
      const res = await service.submitCapture(user, {
        outletId: 'o1',
        formValues: { wtk11hn: { key: 'visibility-media/t1/w1.jpg', geo: { lat: 0, lng: 0, accuracy: 5 } } },
      });
      expect(res.geoFenceOk).toBeNull();
      expect(res.flags).toContain('GEO_UNVERIFIABLE');
      expect(mockPrisma.visibilityCapture.create.mock.calls[0][0].data.distanceMeters).toBeNull();
    });

    it('audit #6: NON-gated tenant, a 0,0 fix → unchanged (fenced against the KYC board reference → blocked)', async () => {
      outlet('Elite', false);
      mockPrisma.channelPartner.findFirst.mockResolvedValue(refKyc(12.9, 77.5));
      await expect(
        service.submitCapture(user, {
          outletId: 'o1',
          formValues: { wtk11hn: { key: 'visibility-media/t1/w1.jpg', geo: { lat: 0, lng: 0, accuracy: 5 } } },
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('NON-gated tenant (Deoleo) → unchanged: the hidden fence slot still reads unverifiable (all fence fields, as before)', async () => {
      outlet('Elite', false);
      mockPrisma.channelPartner.findFirst.mockResolvedValue(refKyc(12.9, 77.5));
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: { wtk11hn: near('w1') } });
      expect(res.geoFenceOk).toBeNull();
      expect(res.flags).toContain('GEO_UNVERIFIABLE');
    });
  });

  // ── First-approved-wins ──────────────────────────────────────────────────────
  it('409s when the window is already satisfied by an APPROVED capture', async () => {
    mockPrisma.visibilityCapture.findFirst.mockResolvedValue({ id: 'approvedCap' });
    await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues })).rejects.toThrow(
      ConflictException,
    );
  });

  it('rejects a fresh submit over an existing SUBMITTED (awaiting) capture', async () => {
    // The (outlet, window) lookups are findFirst (the compound unique became two per-stream partial indexes); the
    // in-tx first-approved check filters status APPROVED → null.
    captureLookups([
      { id: 'cap1', status: 'SUBMITTED', currentVersion: 1 },
      { id: 'cap1', status: 'SUBMITTED', currentVersion: 1 },
    ]);
    await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('tenant without campaign config (Bajaj): the (outlet, window) lookups are exactly the 3-key where — no campaignId key', async () => {
    await service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues });
    const wheres = mockPrisma.visibilityCapture.findFirst.mock.calls.map((c) => (c[0] as { where: Record<string, unknown> }).where);
    expect(wheres.length).toBeGreaterThanOrEqual(3);
    for (const w of wheres) expect(w).not.toHaveProperty('campaignId');
    expect(wheres).toContainEqual({ clientId: 't1', outletId: 'o1', windowKey: CUR_WINDOW });
    expect(wheres).toContainEqual({ clientId: 't1', outletId: 'o1', windowKey: CUR_WINDOW, status: 'APPROVED' });
    expect(mockPrisma.visibilityCapture.create.mock.calls[0][0].data).not.toHaveProperty('campaignId');
  });

  it('tenant without the switch: a campaignId stream on submit → 400 CAMPAIGNS_OFF_MESSAGE, nothing read or written', async () => {
    await expect(
      service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues, campaignId: 'camp1' }),
    ).rejects.toThrow(new BadRequestException(CAMPAIGNS_OFF_MESSAGE));
    expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    // …while an explicit null stream is exactly today's standing submit.
    const res = await service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues, campaignId: null });
    expect(res.version).toBe(1);
  });

  // ── Versioned reject → resubmit ──────────────────────────────────────────────
  it('resubmit bumps a REJECTED capture to version+1 SUBMITTED, clearing the rejection', async () => {
    // Top-level lookup for resubmit (the REJECTED row) + in-tx re-read.
    mockPrisma.visibilityCapture.findFirst.mockImplementation((args: { where?: { status?: string } }) => {
      // The in-tx first-approved check filters by status APPROVED → null.
      if (args?.where?.status === 'APPROVED') return Promise.resolve(null);
      return Promise.resolve({
        id: 'cap1',
        status: 'REJECTED',
        outletId: 'o1',
        currentVersion: 1,
        windowKey: CUR_WINDOW,
      });
    });
    mockPrisma.visibilityCapture.findUnique.mockResolvedValue({
      id: 'cap1',
      status: 'REJECTED',
      currentVersion: 1,
      windowKey: CUR_WINDOW,
    });

    const res = await service.resubmitCapture(user, 'cap1', { formValues: nearFormValues });
    expect(res.version).toBe(2);
    const updateArg = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
    expect(updateArg.status).toBe('SUBMITTED');
    expect(updateArg.currentVersion).toBe(2);
    expect(updateArg.rejectionReason).toBeNull();
    expect(updateArg.rejectionReasonCode).toBeNull();
    // The cleared rejection survives in the permanent history; the resubmit itself is recorded.
    expect(mockPrisma.visibilityReviewEvent.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ captureId: 'cap1', version: 2, action: 'RESUBMITTED', statusAfter: 'SUBMITTED', windowKey: CUR_WINDOW }),
    ]);
  });

  // ── Visibility Guide reference images can never be capture evidence (security audit) ──────────
  describe('guide reference image submitted as a capture photo', () => {
    const GUIDE_KEY = 'visibility-media/t1/guide/2026-12/ref.jpg';

    it('submit: a bare guide key → 400 with the plain message, nothing hashed or written', async () => {
      await expect(
        service.submitCapture(user, { outletId: 'o1', formValues: { ...nearFormValues, photo: GUIDE_KEY } }),
      ).rejects.toThrow(`Shelf: ${GUIDE_IMAGE_AS_PHOTO_MESSAGE}`);
      expect(mockStorage.openBoundedObject).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('submit: a geotagged { key, geo } guide value and a malformed guide-folder key → 400 as well', async () => {
      for (const photo of [
        { key: GUIDE_KEY, geo: { lat: 12.9001, lng: 77.5001, accuracy: 10 } },
        'visibility-media/t1/guide/../2026-12/ref.jpg',
      ]) {
        await expect(
          service.submitCapture(user, { outletId: 'o1', formValues: { ...nearFormValues, photo } }),
        ).rejects.toThrow(BadRequestException);
      }
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('D-F8 submit: any key with a "..", "." or empty segment → 400 (no path tricks around the tenant / guide checks)', async () => {
      for (const photo of [
        'visibility-media/t1/./guide/2026-12/ref.jpg',
        'visibility-media/t1//guide/2026-12/ref.jpg',
        'visibility-media/t1/u/../../t2/x.jpg',
        'visibility-media/t1/u/2026-12/',
        { key: 'visibility-media/t1/u//x.jpg', geo: { lat: 12.9001, lng: 77.5001, accuracy: 10 } },
      ]) {
        await expect(
          service.submitCapture(user, { outletId: 'o1', formValues: { ...nearFormValues, photo } }),
        ).rejects.toThrow('references an invalid or cross-tenant media key');
      }
      expect(mockStorage.openBoundedObject).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('resubmit: a guide key on the re-taken photo → 400, no new version', async () => {
      mockPrisma.visibilityCapture.findFirst.mockImplementation((args: { where?: { status?: string } }) =>
        Promise.resolve(
          args?.where?.status === 'APPROVED'
            ? null
            : { id: 'cap1', status: 'REJECTED', outletId: 'o1', currentVersion: 1, windowKey: CUR_WINDOW },
        ),
      );
      mockPrisma.visibilityCapture.findUnique.mockResolvedValue({ id: 'cap1', status: 'REJECTED', currentVersion: 1, windowKey: CUR_WINDOW });
      await expect(
        service.resubmitCapture(user, 'cap1', { formValues: { ...nearFormValues, photo: GUIDE_KEY } }),
      ).rejects.toThrow(GUIDE_IMAGE_AS_PHOTO_MESSAGE);
      expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityCaptureSubmission.create).not.toHaveBeenCalled();
    });

    it('a normal capture key whose file name merely contains "guide" is accepted', async () => {
      const res = await service.submitCapture(user, {
        outletId: 'o1',
        formValues: { ...nearFormValues, photo: 'visibility-media/t1/2026-12/guide-shelf.jpg' },
      });
      expect(res.version).toBe(1);
    });
  });

  describe('N1 — photo-view tenants: every photo must be taken in this visit', () => {
    const photoCfg = () =>
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...config, salesPhotoViewLevels: ['SO'] } });
    const OWN = 'visibility-media/t1/u/u1/2026-11/mine.jpg';

    it("a BORROWED key (not the rep's own upload, not this capture's earlier photo) → 400, nothing written", async () => {
      photoCfg();
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues }))
        .rejects.toThrow('Photo must be taken in this visit.');
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it("the rep's OWN upload → accepted", async () => {
      photoCfg();
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: { ...nearFormValues, photo: OWN } });
      expect(res.version).toBe(1);
    });

    it("a CARRIED-FORWARD key (the same field's photo on this capture's previous version) → accepted on resubmit", async () => {
      photoCfg();
      const prior = { id: 'cap1', status: 'REJECTED', outletId: 'o1', currentVersion: 1, windowKey: CUR_WINDOW,
        formValues: { photo: 'visibility-media/t1/old-by-someone.jpg' } };
      mockPrisma.visibilityCapture.findFirst.mockImplementation((args: { where?: { status?: string } }) =>
        Promise.resolve(args?.where?.status === 'APPROVED' ? null : prior));
      mockPrisma.visibilityCapture.findUnique.mockResolvedValue(prior);
      const res = await service.resubmitCapture(user, 'cap1', {
        formValues: { ...nearFormValues, photo: 'visibility-media/t1/old-by-someone.jpg' },
      });
      expect(res.version).toBe(2);
      // …but a borrowed key in another field position still fails.
      await expect(service.resubmitCapture(user, 'cap1', {
        formValues: { ...nearFormValues, photo: 'visibility-media/t1/someone-else.jpg' },
      })).rejects.toThrow('Photo must be taken in this visit.');
    });

    it('tenant WITHOUT the setting → unchanged (any own-tenant key still accepted)', async () => {
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues });
      expect(res.version).toBe(1);
    });
  });

  it('resubmit guards against a concurrent review: writes only if the row is still the one read (status, version, updatedAt); else 409 and nothing written', async () => {
    const readAt = new Date('2026-11-20T05:00:00Z');
    const row = { id: 'cap1', status: 'REJECTED', outletId: 'o1', currentVersion: 1, windowKey: CUR_WINDOW, updatedAt: readAt };
    mockPrisma.visibilityCapture.findFirst.mockImplementation((args: { where?: { status?: string } }) =>
      Promise.resolve(args?.where?.status === 'APPROVED' ? null : row),
    );
    mockPrisma.visibilityCapture.findUnique.mockResolvedValue(row);
    // A review landed between the read and the write → the guarded update matches no row.
    mockPrisma.visibilityCapture.update.mockReset();
    mockPrisma.visibilityCapture.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('No record found', { code: 'P2025', clientVersion: 'test' }),
    );
    await expect(service.resubmitCapture(user, 'cap1', { formValues: nearFormValues })).rejects.toThrow(
      new ConflictException(CAPTURE_JUST_REVIEWED_MESSAGE),
    );
    expect(mockPrisma.visibilityCapture.update.mock.calls[0][0].where).toEqual({
      id: 'cap1', status: 'REJECTED', currentVersion: 1, updatedAt: readAt,
    });
    expect(CAPTURE_JUST_REVIEWED_MESSAGE).toBe('This visit was just reviewed — reload');
    expect(mockPrisma.visibilityCaptureSubmission.create).not.toHaveBeenCalled();
    expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
  });

  it('refuses to resubmit a non-REJECTED capture', async () => {
    mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
      id: 'cap1',
      status: 'SUBMITTED',
      outletId: 'o1',
      currentVersion: 1,
    });
    await expect(service.resubmitCapture(user, 'cap1', { formValues: nearFormValues })).rejects.toThrow(
      BadRequestException,
    );
    expect(mockPrisma.visibilityReviewEvent.createMany).not.toHaveBeenCalled();
  });

  // ── Dup-hash surfacing ───────────────────────────────────────────────────────
  it('surfaces duplicatePhoto:true when a photo hash is seen on another capture', async () => {
    mockMedia.recordImageHashes.mockResolvedValue({ dupHashes: ['hashA'] });
    const res = await service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues });
    expect(res.duplicatePhoto).toBe(true);
  });

  // ── Reach + level auth ───────────────────────────────────────────────────────
  it('403s a submit when the caller level is not in allowedSalesLevels', async () => {
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'ISR' } });
    await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('403s a submit when the outlet is outside the caller subtree reach', async () => {
    mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]); // no assignments → empty reach
    await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('getSalesEligible marks canCapture false for a non-allowed level (view-only, D8)', async () => {
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'ISR' } });
    mockPrisma.outlet.findMany.mockResolvedValue([
      { id: 'o1', outletCode: 'OC1', name: 'Shop 1', zone: null, state: null, outletType: { code: 'SSS' } },
    ]);
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
    const res = await service.getSalesEligible(user);
    expect(res.levelAllowed).toBe(false);
    expect(res.outlets[0].canCapture).toBe(false);
    expect(res.outlets[0].windowState).toBe('due');
  });

  it('getSalesEligible marks canCapture true + reflects status for an allowed level', async () => {
    mockPrisma.outlet.findMany.mockResolvedValue([
      { id: 'o1', outletCode: 'OC1', name: 'Shop 1', zone: null, state: null, outletType: { code: 'SSS' } },
    ]);
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([
      { outletId: 'o1', id: 'cap1', status: 'SUBMITTED', currentVersion: 1, rejectionReason: null },
    ]);
    const res = await service.getSalesEligible(user);
    expect(res.levelAllowed).toBe(true);
    expect(res.outlets[0].canCapture).toBe(true);
    expect(res.outlets[0].windowState).toBe('awaiting');
  });

  it('getSalesEligible returns programCategory so the capture form can evaluate the __subProgram__ clause', async () => {
    // Regression: without this, the FE sees a blank sub-program, HIDES a required 2nd photo, and the
    // BE (which re-derives the real sub-program) then rejects the submit → the rep is hard-blocked.
    mockPrisma.outlet.findMany.mockResolvedValue([
      { id: 'o1', outletCode: 'OC1', name: 'Shop 1', zone: null, state: null, programCategory: 'Premium', outletType: { code: 'SSS' } },
    ]);
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
    const res = await service.getSalesEligible(user);
    expect(res.outlets[0]).toHaveProperty('programCategory', 'Premium');
  });

  it('getSalesEligible returns each outlet assignedUserId + the caller’s direct-report members (Team Member filter)', async () => {
    // Manager su1 with one direct report su2; o1 is assigned to su2 (login-User u2).
    mockPrisma.salesUser.findFirst.mockResolvedValue({
      id: 'su1',
      hierarchyLevel: { code: 'SO' },
      subordinates: [{ id: 'su2', employeeCode: 'E2', user: { name: 'Rep Two' } }],
    });
    mockPrisma.salesUser.findMany.mockResolvedValue([
      { id: 'su1', reportingToId: null, userId: 'u1' },
      { id: 'su2', reportingToId: 'su1', userId: 'u2' },
    ]);
    mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
      { outletId: 'o1', salesUser: { userId: 'u2' } },
    ]);
    mockPrisma.outlet.findMany.mockResolvedValue([
      { id: 'o1', outletCode: 'OC1', name: 'Shop 1', zone: null, state: null, outletType: { code: 'SSS' } },
    ]);
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);

    const res = await service.getSalesEligible(user);
    // Each outlet carries the assigned rep's login-User id (the member-filter key).
    expect(res.outlets[0].assignedUserId).toBe('u2');
    // Direct-report members, each with their whole-sub-tree submitterUserIds.
    expect(res.members).toEqual([
      { id: 'su2', name: 'Rep Two', submitterUserIds: ['u2'] },
    ]);
  });

  it('G3: an ASM above a soft-deleted SO reaches the ISR\'s outlet AND gets the ISR as a promoted Team-Member option (never the SO)', async () => {
    const DEL = new Date('2026-11-01');
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'asm', hierarchyLevel: { code: 'SO' }, subordinates: [] });
    const NODES = [
      { id: 'asm', reportingToId: null, userId: 'u-asm', isActive: true, deletedAt: null },
      { id: 'so', reportingToId: 'asm', userId: 'u-so', isActive: true, deletedAt: DEL },
      { id: 'isr', reportingToId: 'so', userId: 'u-isr', isActive: true, deletedAt: null },
    ];
    // Edge read honours a deletedAt:null filter like the DB; the promoted-member fetch is by id.
    mockPrisma.salesUser.findMany.mockImplementation((args: { where: { id?: unknown; deletedAt?: null } }) =>
      Promise.resolve(
        args.where.id
          ? [{ id: 'isr', employeeCode: 'E-ISR', user: { name: 'Isr One' } }]
          : NODES.filter((n) => !('deletedAt' in args.where && n.deletedAt)),
      ),
    );
    mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1', salesUser: { userId: 'u-isr' } }]);
    mockPrisma.outlet.findMany.mockResolvedValue([
      { id: 'o1', outletCode: 'OC1', name: 'Shop 1', zone: null, state: null, outletType: { code: 'SSS' } },
    ]);
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);

    const res = await service.getSalesEligible(user);
    const aWhere = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
    expect([...aWhere.salesUserId.in].sort()).toEqual(['asm', 'isr']);
    expect(res.members).toEqual([{ id: 'isr', name: 'Isr One', submitterUserIds: ['u-isr'] }]);
    expect(mockPrisma.salesUser.findMany.mock.calls[0][0].where).toEqual({ clientId: 't1' });
  });

  it('getSalesEligible returns members [] for a leaf rep with no downline', async () => {
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'SO' }, subordinates: [] });
    mockPrisma.outlet.findMany.mockResolvedValue([
      { id: 'o1', outletCode: 'OC1', name: 'Shop 1', zone: null, state: null, outletType: { code: 'SSS' } },
    ]);
    mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
    const res = await service.getSalesEligible(user);
    expect(res.members).toEqual([]);
  });

  // ── H1: geo-fence fail-CLOSED on garbage/missing capture geo ─────────────────
  it('H1: BLOCKS a garbage present GPS value at validation (400) — cannot slip through as empty geo', async () => {
    mockPrisma.channelPartner.findFirst.mockResolvedValue(refKyc(12.9, 77.5)); // reference present
    await expect(
      service.submitCapture(user, {
        outletId: 'o1',
        formValues: { photo: 'visibility-media/t1/x.jpg', geo: { lat: 999, lng: 'nope' } },
      }),
    ).rejects.toThrow(BadRequestException);
    expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
  });

  it('H1: BLOCKS (403) when the fence is on + reference exists but NO capture GPS supplied', async () => {
    mockPrisma.channelPartner.findFirst.mockResolvedValue(refKyc(12.9, 77.5));
    await expect(
      service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/x.jpg' } }),
    ).rejects.toThrow(ForbiddenException);
    expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
  });

  it('H1: still ALLOWS+FLAGS garbage/missing capture geo when there is NO reference geo (unverifiable)', async () => {
    mockPrisma.channelPartner.findFirst.mockResolvedValue({ kycSubmissions: [] }); // no reference
    const res = await service.submitCapture(user, {
      outletId: 'o1',
      formValues: { photo: 'visibility-media/t1/x.jpg' }, // no GPS
    });
    expect(res.geoFenceOk).toBeNull();
    expect(res.flags).toContain('GEO_UNVERIFIABLE');
    expect(mockPrisma.visibilityCapture.create).toHaveBeenCalled();
  });

  // ── H2: sales-reachable capture-photo upload ─────────────────────────────────
  it('H2: uploadCaptureMedia lets a sales rep upload (enabled+photo+sales) and folders under the caller clientId', async () => {
    mockMedia.uploadMedia.mockResolvedValue({ key: 'visibility-media/t1/2026-07/uuid-shelf.jpg' });
    const file = { buffer: Buffer.from([0xff, 0xd8, 0xff]), size: 3, originalname: 'shelf.jpg' } as never;
    const res = await service.uploadCaptureMedia(user, file);
    expect(mockMedia.uploadMedia).toHaveBeenCalledWith(user, file);
    expect(res.key).toContain('visibility-media/t1/');
  });

  it('H2: uploadCaptureMedia 403s when the caller is not a sales user', async () => {
    mockPrisma.salesUser.findFirst.mockResolvedValue(null);
    const file = { buffer: Buffer.from([0xff, 0xd8, 0xff]), size: 3, originalname: 'shelf.jpg' } as never;
    await expect(service.uploadCaptureMedia(user, file)).rejects.toThrow(ForbiddenException);
    expect(mockMedia.uploadMedia).not.toHaveBeenCalled();
  });

  // ── M1: resubmit across a window boundary ────────────────────────────────────
  it('M1: 409s a resubmit whose REJECTED capture belongs to a PAST (closed) window', async () => {
    mockPrisma.visibilityCapture.findFirst.mockResolvedValue({
      id: 'cap1',
      status: 'REJECTED',
      outletId: 'o1',
      currentVersion: 1,
      windowKey: '1999-01-P1', // a window that is not the current one
    });
    await expect(
      service.resubmitCapture(user, 'cap1', { formValues: nearFormValues }),
    ).rejects.toThrow(ConflictException);
    expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
  });

  // ── L1: CAMERA key must belong to the caller's tenant ────────────────────────
  it('L1: 400s a submit whose CAMERA key is not under the caller tenant media folder', async () => {
    await expect(
      service.submitCapture(user, {
        outletId: 'o1',
        formValues: { photo: 'visibility-media/OTHER/x.jpg', geo: { lat: 12.9001, lng: 77.5001 } },
      }),
    ).rejects.toThrow(BadRequestException);
    expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
  });

  // ── M2: submit is blocked for a deactivated / out-of-scope outlet ────────────
  it('M2: 404s a submit for an outlet the denominator predicate excludes (deactivated/deleted)', async () => {
    // loadInScopeOutlet now filters deletedAt+deactivatedAt null → findFirst returns null.
    mockPrisma.outlet.findFirst.mockResolvedValue(null);
    await expect(
      service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues }),
    ).rejects.toThrow(NotFoundException);
  });

  // ── Design B: sub-program-driven conditional 2nd photo ───────────────────────
  // A form whose 2nd CAMERA is required (+visible) only when the OUTLET's sub-program
  // (programCategory) == 'X'. The context is server-authoritative and never persisted.
  const subProgramForm = {
    clientId: 't1',
    version: 5,
    formSchema: {
      captureGpsOnSubmit: true,
      fields: [
        { id: 'photo1', type: 'CAMERA', label: 'Photo 1', required: true, order: 1 },
        {
          id: 'photo2',
          type: 'CAMERA',
          label: 'Photo 2',
          required: false,
          order: 2,
          requiredWhen: { fieldId: '__subProgram__', op: 'eq', value: 'X' },
          visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'X' },
        },
        { id: 'geo', type: 'GPS_POINT', label: 'Location', required: false, order: 3 },
      ],
    },
  };
  const geoNear = { lat: 12.9001, lng: 77.5001, accuracy: 10 };

  it("REJECTS a submit missing the 2nd photo for an outlet whose sub-program == 'X'", async () => {
    mockPrisma.visibilityForm.findUnique.mockResolvedValue(subProgramForm);
    mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, programCategory: 'X' });
    await expect(
      service.submitCapture(user, {
        outletId: 'o1',
        formValues: { photo1: 'visibility-media/t1/a.jpg', geo: geoNear },
      }),
    ).rejects.toThrow(BadRequestException);
    expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
  });

  it("ACCEPTS the same single-photo submit for an outlet whose sub-program == 'Y'", async () => {
    mockPrisma.visibilityForm.findUnique.mockResolvedValue(subProgramForm);
    mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, programCategory: 'Y' });
    const res = await service.submitCapture(user, {
      outletId: 'o1',
      formValues: { photo1: 'visibility-media/t1/a.jpg', geo: geoNear },
    });
    expect(res.version).toBe(1);
    expect(mockPrisma.visibilityCapture.create).toHaveBeenCalled();
    // photo2 is hidden for 'Y' → never persisted.
    const createArg = mockPrisma.visibilityCapture.create.mock.calls[0][0].data;
    expect('photo2' in createArg.formValues).toBe(false);
  });

  it('IGNORES a client-sent __subProgram__ (server uses the outlet value → still requires the 2nd photo)', async () => {
    mockPrisma.visibilityForm.findUnique.mockResolvedValue(subProgramForm);
    // Outlet really is 'X' (needs 2 photos); client spoofs 'Y' to try to drop the 2nd.
    mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, programCategory: 'X' });
    await expect(
      service.submitCapture(user, {
        outletId: 'o1',
        formValues: { photo1: 'visibility-media/t1/a.jpg', geo: geoNear, __subProgram__: 'Y' },
      }),
    ).rejects.toThrow(BadRequestException);
    expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
  });

  // "is one of" over the outlet PROGRAMME (`__program__` ← Outlet.programName), server-derived like __subProgram__.
  const programInForm = {
    ...subProgramForm,
    formSchema: {
      ...subProgramForm.formSchema,
      fields: subProgramForm.formSchema.fields.map((f) =>
        f.id === 'photo2'
          ? { ...f, requiredWhen: undefined, required: true, visibleWhen: { fieldId: '__program__', op: 'in', value: '', values: ['Privilege', 'TOT'] } }
          : f,
      ),
    },
  };

  it('`__program__ in [Privilege, TOT]`: a TOT-programme outlet must send Photo 2 (server ctx from Outlet.programName)', async () => {
    mockPrisma.visibilityForm.findUnique.mockResolvedValue(programInForm);
    mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, programCategory: 'Elite', programName: 'tot' });
    await expect(
      service.submitCapture(user, { outletId: 'o1', formValues: { photo1: 'visibility-media/t1/a.jpg', geo: geoNear } }),
    ).rejects.toThrow(BadRequestException);
    expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
  });

  it('`__program__ in [...]`: another programme submits one photo; a client-sent __program__ is ignored + never stored', async () => {
    mockPrisma.visibilityForm.findUnique.mockResolvedValue(programInForm);
    mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, programCategory: 'Elite', programName: 'Unnati' });
    const res = await service.submitCapture(user, {
      outletId: 'o1',
      formValues: { photo1: 'visibility-media/t1/a.jpg', geo: geoNear, __program__: 'TOT' },
    });
    expect(res.version).toBe(1);
    const createArg = mockPrisma.visibilityCapture.create.mock.calls[0][0].data;
    expect('__program__' in createArg.formValues).toBe(false);
    expect('photo2' in createArg.formValues).toBe(false);
  });

  it('never persists a reserved __subProgram__ key in the stored formValues', async () => {
    mockPrisma.visibilityForm.findUnique.mockResolvedValue(subProgramForm);
    mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, programCategory: 'X' });
    const res = await service.submitCapture(user, {
      outletId: 'o1',
      formValues: {
        photo1: 'visibility-media/t1/a.jpg',
        photo2: 'visibility-media/t1/b.jpg',
        geo: geoNear,
        __subProgram__: 'spoof', // client-injected reserved key
      },
    });
    expect(res.version).toBe(1);
    const createArg = mockPrisma.visibilityCapture.create.mock.calls[0][0].data;
    expect('__subProgram__' in createArg.formValues).toBe(false);
    expect(createArg.formValues.photo1).toBe('visibility-media/t1/a.jpg');
    expect(createArg.formValues.photo2).toBe('visibility-media/t1/b.jpg');
  });

  it('re-derives sub-program context from the outlet on RESUBMIT too', async () => {
    mockPrisma.visibilityForm.findUnique.mockResolvedValue(subProgramForm);
    mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, programCategory: 'X' });
    // A REJECTED capture in the current window to resubmit over.
    mockPrisma.visibilityCapture.findFirst.mockImplementation((args: { where?: { status?: string } }) => {
      if (args?.where?.status === 'APPROVED') return Promise.resolve(null);
      return Promise.resolve({
        id: 'cap1',
        status: 'REJECTED',
        outletId: 'o1',
        currentVersion: 1,
        windowKey: CUR_WINDOW,
      });
    });
    mockPrisma.visibilityCapture.findUnique.mockResolvedValue({
      id: 'cap1',
      status: 'REJECTED',
      currentVersion: 1,
      windowKey: CUR_WINDOW,
    });
    // Outlet is 'X' → the 2nd photo is still required on resubmit; omitting it is rejected.
    await expect(
      service.resubmitCapture(user, 'cap1', {
        formValues: { photo1: 'visibility-media/t1/a.jpg', geo: geoNear },
      }),
    ).rejects.toThrow(BadRequestException);
    expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
  });

  // ── Partial re-capture merge (VISIBILITY-PER-PHOTO-APPROVAL) ─────────────────
  describe('partial re-capture merge over a CHANGES_REQUESTED capture', () => {
    const twoCamForm = {
      clientId: 't1',
      version: 3,
      formSchema: {
        captureGpsOnSubmit: false,
        fields: [
          { id: 'front', type: 'CAMERA', label: 'Front', required: true, order: 1 },
          { id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 2 },
        ],
      },
    };
    // front APPROVED (carry-forward), shelf rejected (must be re-captured).
    const priorCapture = {
      id: 'cap1',
      status: 'CHANGES_REQUESTED',
      outletId: 'o1',
      currentVersion: 1,
      windowKey: CUR_WINDOW,
      formValues: {
        front: 'visibility-media/t1/front-APPROVED.jpg',
        shelf: 'visibility-media/t1/shelf-OLD.jpg',
      },
      photoReviews: { front: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'admin1' } },
    };

    beforeEach(() => {
      mockPrisma.visibilityForm.findUnique.mockResolvedValue(twoCamForm);
      // No reference geo → the legacy fence allows+flags (keeps this test focused on the merge).
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ kycSubmissions: [] });
      mockPrisma.visibilityCapture.findFirst.mockImplementation((args: { where?: { status?: string } }) => {
        if (args?.where?.status === 'APPROVED') return Promise.resolve(null);
        return Promise.resolve(priorCapture);
      });
      mockPrisma.visibilityCapture.findUnique.mockResolvedValue(priorCapture);
    });
    // clearAllMocks keeps implementations — don't leak these list fakes into later describes.
    afterEach(() => {
      mockPrisma.visibilityCapture.findMany.mockReset();
      mockPrisma.visibilityFormVersion.findMany.mockReset();
    });

    it('carries the APPROVED photo forward, replaces only the rejected one, and ignores a payload that tries to replace the approved photo (anti-tamper)', async () => {
      const res = await service.resubmitCapture(user, 'cap1', {
        formValues: {
          front: 'visibility-media/t1/front-HACKED.jpg', // tamper attempt on the approved photo
          shelf: 'visibility-media/t1/shelf-NEW.jpg', // the legit re-capture
        },
      });
      expect(res.version).toBe(2);
      const updateArg = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
      expect(updateArg.status).toBe('SUBMITTED');
      // ANTI-TAMPER: the approved photo stays the STORED value, never the payload's.
      expect(updateArg.formValues.front).toBe('visibility-media/t1/front-APPROVED.jpg');
      // The rejected photo is replaced by the rep's new media.
      expect(updateArg.formValues.shelf).toBe('visibility-media/t1/shelf-NEW.jpg');
      // The approved review is carried; the rejected field's review is cleared (pending).
      expect(updateArg.photoReviews.front.status).toBe('APPROVED');
      expect(updateArg.photoReviews.shelf).toBeUndefined();
      // The version snapshot records the carried reviews too.
      const subArg = mockPrisma.visibilityCaptureSubmission.create.mock.calls[0][0].data;
      expect(subArg.photoReviews.front.status).toBe('APPROVED');
    });

    it('accepts a resubmit over a CHANGES_REQUESTED capture (re-open status honored)', async () => {
      const res = await service.resubmitCapture(user, 'cap1', {
        formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg' },
      });
      // front carried from the prior snapshot → both required photos present → passes validation.
      expect(res.version).toBe(2);
      expect(mockPrisma.visibilityCapture.update).toHaveBeenCalled();
    });

    // ── Fields the earlier capture has NO answer for (owner 2026-12-12 — Bajaj staging bug) ──
    describe('a field added to the form after the capture was taken', () => {
      // v3 = the form the capture was taken against (twoCamForm + an optional remarks field).
      const v3Fields = [
        ...twoCamForm.formSchema.fields,
        { id: 'remarks', type: 'TEXT', label: 'Remarks', required: false, order: 3 },
        { id: 'note', type: 'TEXT', label: 'Note', required: false, order: 4 },
      ];
      // v4 = today's form: + a required "Geo tag 1" GPS field and a required "Display type" dropdown; "legacy" removed.
      const v4Form = {
        clientId: 't1',
        version: 4,
        formSchema: {
          captureGpsOnSubmit: false,
          fields: [
            ...v3Fields,
            { id: 'geo1', type: 'GPS_POINT', label: 'Geo tag 1', required: true, order: 5, captureTrigger: 'ON_SUBMIT' },
            { id: 'display', type: 'DROPDOWN', label: 'Display type', required: true, order: 6, options: ['Shelf', 'Rack'] },
          ],
        },
      };
      const prior = {
        ...priorCapture,
        formVersion: 3,
        formValues: {
          front: 'visibility-media/t1/front-APPROVED.jpg',
          shelf: 'visibility-media/t1/shelf-OLD.jpg',
          remarks: 'earlier answer',
          legacy: 'a field since removed from the form',
        },
      };
      const geo1 = { lat: 12.9001, lng: 77.5001, accuracy: 8, capturedAt: new Date().toISOString() };

      beforeEach(() => {
        mockPrisma.visibilityForm.findUnique.mockResolvedValue(v4Form);
        mockPrisma.visibilityFormVersion.findMany.mockResolvedValue([
          { version: 3, formSchema: { captureGpsOnSubmit: false, fields: v3Fields } },
        ]);
        mockPrisma.visibilityCapture.findFirst.mockImplementation((args: { where?: { status?: string } }) =>
          Promise.resolve(args?.where?.status === 'APPROVED' ? null : prior),
        );
        mockPrisma.visibilityCapture.findUnique.mockResolvedValue(prior);
      });

      it('accepts the re-take once the new required fields are filled; stores them with the current form version', async () => {
        const res = await service.resubmitCapture(user, 'cap1', {
          formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', geo1, display: 'Rack' },
        });
        expect(res.version).toBe(2);
        const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
        expect(data.formValues).toEqual({
          front: 'visibility-media/t1/front-APPROVED.jpg',
          shelf: 'visibility-media/t1/shelf-NEW.jpg',
          remarks: 'earlier answer',
          geo1,
          display: 'Rack',
        });
        // The removed field is dropped (projected to the current form), as before.
        expect(data.formValues).not.toHaveProperty('legacy');
        // The values now satisfy the CURRENT form → stored against it (capture + version snapshot).
        expect(data.formVersion).toBe(4);
        expect(mockPrisma.visibilityCaptureSubmission.create.mock.calls[0][0].data.formVersion).toBe(4);
        expect(data.photoReviews.front.status).toBe('APPROVED');
      });

      it('still refuses (naming the field in plain words + what to do) when a new required field is left empty', async () => {
        const call = service.resubmitCapture(user, 'cap1', {
          formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', geo1 },
        });
        await expect(call).rejects.toThrow('Field "Display type" (display) is required.');
        await expect(
          service.resubmitCapture(user, 'cap1', { formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', geo1 } }),
        ).rejects.toThrow(RECAPTURE_REOPEN_HINT);
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      });

      it('the approved photo stays the stored one (anti-tamper); an earlier answer re-sent unchanged is fine', async () => {
        await service.resubmitCapture(user, 'cap1', {
          formValues: {
            shelf: 'visibility-media/t1/shelf-NEW.jpg',
            geo1,
            display: 'Shelf',
            remarks: 'earlier answer', // identical to the stored answer → accepted as a no-op
            front: 'visibility-media/t1/front-HACKED.jpg', // the approved photo
          },
        });
        const fv = mockPrisma.visibilityCapture.update.mock.calls[0][0].data.formValues;
        expect(fv.remarks).toBe('earlier answer');
        expect(fv.front).toBe('visibility-media/t1/front-APPROVED.jpg');
        expect(fv.display).toBe('Shelf');
      });

      it.each([
        ['an earlier answer', { remarks: 'TAMPERED' }, 'Remarks'],
        ['an optional field left blank on the same form (not offered)', { note: 'sneaked in' }, 'Note'],
      ])('REFUSES (never silently drops) a changed value for %s, telling the rep to reopen', async (_n, extra, label) => {
        await expect(
          service.resubmitCapture(user, 'cap1', {
            formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', geo1, display: 'Shelf', ...extra },
          }),
        ).rejects.toThrow(`"${label}" can’t be changed on this re-take — the form was changed. Close and reopen this outlet to see the latest fields.`);
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();
      });

      it('an earlier answer that no longer fits the form (option removed) is replaced by the new answer', async () => {
        mockPrisma.visibilityForm.findUnique.mockResolvedValue({
          ...v4Form,
          formSchema: {
            ...v4Form.formSchema,
            fields: [
              ...v4Form.formSchema.fields,
              { id: 'size', type: 'DROPDOWN', label: 'Size', required: true, order: 8, options: ['S', 'M'] },
            ],
          },
        });
        const p2 = { ...prior, formValues: { ...prior.formValues, size: 'XL' } };
        mockPrisma.visibilityCapture.findFirst.mockImplementation((args: { where?: { status?: string } }) =>
          Promise.resolve(args?.where?.status === 'APPROVED' ? null : p2),
        );
        mockPrisma.visibilityCapture.findUnique.mockResolvedValue(p2);
        // Not sent at all (an old phone that never showed it) → refused in plain words, never dropped silently.
        await expect(
          service.resubmitCapture(user, 'cap1', { formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', geo1, display: 'Shelf' } }),
        ).rejects.toThrow('"Size" needs a new answer — the form was changed. Close and reopen this outlet to see the latest fields.');
        // Sent empty (the phone showed it, the rep cleared it) → validation names it (required).
        await expect(
          service.resubmitCapture(user, 'cap1', {
            formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', geo1, display: 'Shelf', size: null },
          }),
        ).rejects.toThrow('Field "Size" (size) is required.');
        await service.resubmitCapture(user, 'cap1', {
          formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', geo1, display: 'Shelf', size: 'M' },
        });
        expect(mockPrisma.visibilityCapture.update.mock.calls[0][0].data.formValues.size).toBe('M');
      });

      it('a photo field added since is accepted — and still goes through the media-ownership check', async () => {
        mockPrisma.visibilityForm.findUnique.mockResolvedValue({
          ...v4Form,
          formSchema: {
            ...v4Form.formSchema,
            fields: [
              ...v3Fields,
              { id: 'window', type: 'CAMERA', label: 'Window', required: true, order: 7 },
            ],
          },
        });
        await expect(
          service.resubmitCapture(user, 'cap1', {
            formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', window: 'visibility-media/OTHER-TENANT/w.jpg' },
          }),
        ).rejects.toThrow(BadRequestException);
        expect(mockPrisma.visibilityCapture.update).not.toHaveBeenCalled();

        await service.resubmitCapture(user, 'cap1', {
          formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', window: 'visibility-media/t1/window.jpg' },
        });
        const data = mockPrisma.visibilityCapture.update.mock.calls[0][0].data;
        expect(data.formValues.window).toBe('visibility-media/t1/window.jpg');
        // A new photo has no review yet (pending) — only the approved one is carried.
        expect(Object.keys(data.photoReviews)).toEqual(['front']);
      });

      it('the plain submit path (prior row found by window) applies the same merge + refusal', async () => {
        await expect(
          service.submitCapture(user, {
            outletId: 'o1',
            formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', geo1, display: 'Rack', remarks: 'TAMPERED' },
          }),
        ).rejects.toThrow(/"Remarks" can’t be changed on this re-take/);
        const res = await service.submitCapture(user, {
          outletId: 'o1',
          formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', geo1, display: 'Rack' },
        });
        expect(res.version).toBe(2);
        const fv = mockPrisma.visibilityCapture.update.mock.calls[0][0].data.formValues;
        expect(fv.display).toBe('Rack');
        expect(fv.remarks).toBe('earlier answer');
      });

      it('getSalesEligible lists the fields the sent-back capture has no answer for (form order, added vs required)', async () => {
        mockPrisma.outlet.findMany.mockResolvedValue([
          { id: 'o1', outletCode: 'OC1', name: 'Shop 1', zone: null, state: null, outletType: { code: 'SSS' } },
        ]);
        mockPrisma.visibilityCapture.findMany.mockImplementation((args: { select?: { formValues?: boolean } }) =>
          Promise.resolve(
            args?.select?.formValues
              ? [{ id: 'cap1', formValues: prior.formValues }]
              : [{
                  outletId: 'o1', id: 'cap1', status: 'CHANGES_REQUESTED', currentVersion: 1, rejectionReason: null,
                  formVersion: 3,
                  photoReviews: {
                    front: { status: 'APPROVED', reviewedAt: 'x' },
                    shelf: { status: 'REJECTED', reviewedAt: 'x', reason: 'blurry' },
                  },
                }],
          ),
        );
        const res = await service.getSalesEligible(user);
        expect(res.outlets[0].recaptureMissing).toEqual({
          fields: [
            { fieldId: 'geo1', reason: 'ADDED' },
            { fieldId: 'display', reason: 'ADDED' },
          ],
          clauseValues: {},
        });
      });
    });

    describe('photo rules tightened after the capture (same form version → no reopen hint)', () => {
      const geoOf = (accuracy: number) => ({ lat: 12.9001, lng: 77.5001, accuracy, capturedAt: new Date().toISOString() });
      const strictForm = {
        clientId: 't1',
        version: 3,
        formSchema: {
          captureGpsOnSubmit: false,
          fields: [
            { id: 'front', type: 'CAMERA', label: 'Front', required: true, order: 1, gpsMaxAccuracy: 20 },
            { id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 2, gpsMaxAccuracy: 20 },
            { id: 'window', type: 'CAMERA', label: 'Window', required: false, order: 3, gpsMaxAccuracy: 20 },
          ],
        },
      };
      const loosePrior = {
        ...priorCapture,
        photoReviews: {
          front: { status: 'APPROVED', reviewedAt: 'x', reviewedByUserId: 'admin1' },
          shelf: { status: 'REJECTED', reviewedAt: 'x', reviewedByUserId: 'admin1', reasonCode: 'BLURRY' },
        },
        formValues: {
          front: { key: 'visibility-media/t1/front-APPROVED.jpg', geo: geoOf(45) }, // approved under the old 50 m cap
          shelf: 'visibility-media/t1/shelf-OLD.jpg',
          window: { key: 'visibility-media/t1/window-KEPT.jpg', geo: geoOf(45) }, // kept, unreviewed, now too imprecise
        },
      };
      beforeEach(() => {
        mockPrisma.visibilityForm.findUnique.mockResolvedValue(strictForm);
        mockPrisma.visibilityCapture.findFirst.mockImplementation((args: { where?: { status?: string } }) =>
          Promise.resolve(args?.where?.status === 'APPROVED' ? null : loosePrior),
        );
        mockPrisma.visibilityCapture.findUnique.mockResolvedValue(loosePrior);
      });

      it('an APPROVED photo is never re-judged; a kept unreviewed photo that no longer fits must be re-taken', async () => {
        // The kept Window photo is offered (INVALID) — an old phone that does not send it is refused, never stuck silently.
        await expect(
          service.resubmitCapture(user, 'cap1', { formValues: { shelf: { key: 'visibility-media/t1/shelf-NEW.jpg', geo: geoOf(5) } } }),
        ).rejects.toThrow('"Window" needs a new answer');
        // Re-shot (or cleared, it is optional) → accepted; the approved Front stays as stored despite the tighter cap.
        await service.resubmitCapture(user, 'cap1', {
          formValues: {
            shelf: { key: 'visibility-media/t1/shelf-NEW.jpg', geo: geoOf(5) },
            window: { key: 'visibility-media/t1/window-NEW.jpg', geo: geoOf(6) },
          },
        });
        const fv = mockPrisma.visibilityCapture.update.mock.calls[0][0].data.formValues;
        expect(fv.front).toEqual(loosePrior.formValues.front);
        expect(fv.window.key).toBe('visibility-media/t1/window-NEW.jpg');
      });

      it('a freshly re-shot flagged photo that fails its own rule keeps the ORIGINAL message (no reopen hint)', async () => {
        const err = await service
          .resubmitCapture(user, 'cap1', {
            formValues: { shelf: { key: 'visibility-media/t1/shelf-NEW.jpg', geo: geoOf(40) }, window: null },
          })
          .catch((e: Error) => e);
        expect((err as Error).message).toBe(
          'Form validation failed: Field "Shelf" (shelf): the photo\'s location is not precise enough — move to open sky and recapture.',
        );
      });
    });

    it('no field added → the merge is unchanged and the list row carries no recaptureMissing key', async () => {
      // (the existing two-photo form: the prior capture answers every field)
      const res = await service.resubmitCapture(user, 'cap1', {
        formValues: { shelf: 'visibility-media/t1/shelf-NEW.jpg', extra: 'ignored' },
      });
      expect(res.version).toBe(2);
      expect(mockPrisma.visibilityCapture.update.mock.calls[0][0].data.formValues).toEqual({
        front: 'visibility-media/t1/front-APPROVED.jpg',
        shelf: 'visibility-media/t1/shelf-NEW.jpg',
      });

      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o1', outletCode: 'OC1', name: 'Shop 1', zone: null, state: null, outletType: { code: 'SSS' } },
      ]);
      mockPrisma.visibilityCapture.findMany.mockImplementation((args: { select?: { formValues?: boolean } }) =>
        Promise.resolve(
          args?.select?.formValues
            ? [{ id: 'cap1', formValues: priorCapture.formValues }]
            : [{ outletId: 'o1', id: 'cap1', status: 'CHANGES_REQUESTED', currentVersion: 1, rejectionReason: null, formVersion: 3, photoReviews: priorCapture.photoReviews }],
        ),
      );
      const list = await service.getSalesEligible(user);
      expect(list.outlets[0]).not.toHaveProperty('recaptureMissing');
    });
  });

  // ── haversine sanity ─────────────────────────────────────────────────────────
  it('haversineMeters ~0 for identical points and grows with separation', () => {
    expect(haversineMeters(12.9, 77.5, 12.9, 77.5)).toBeCloseTo(0, 5);
    expect(haversineMeters(12.9, 77.5, 12.9001, 77.5001)).toBeGreaterThan(5);
    expect(haversineMeters(12.9, 77.5, 12.9001, 77.5001)).toBeLessThan(50);
  });


  // ── APPLIES-TO (D9/D12): visibility programs / subPrograms narrow the type scope ─────────────
  describe('APPLIES-TO program scope', () => {
    let activeCfg: Record<string, unknown> = config;
    const scopedCfg = (vc: Record<string, unknown>) => {
      activeCfg = { ...config, ...vc };
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: activeCfg });
    };
    /**
     * Emulates the DB for the in-scope query: a `findFirst` on visibilityUniverseWhere (an `AND` with the rule) returns
     * the row only when it is in scope (the explain-function as the oracle); a plain lookup returns the row.
     */
    const outletDb = (row: Record<string, unknown>) =>
      mockPrisma.outlet.findFirst.mockImplementation(({ where }: any) => {
        const full = { isActive: true, deletedAt: null, deactivatedAt: null, kycIntent: null, ...row };
        if (where?.AND) {
          const universe = where.AND[1];
          expect(universe.AND?.[0] ?? universe).toMatchObject({ isActive: true, deactivatedAt: null, deletedAt: null });
          return Promise.resolve(visibilityOutOfScopeReason(full as any, activeCfg as any) ? null : full);
        }
        return Promise.resolve(full);
      });

    it('submit 400s an in-type outlet whose program is outside visibility programs, with the plain reason', async () => {
      scopedCfg({ programs: ['RLP'], subPrograms: [] });
      outletDb({ ...outletRow, programName: 'BSC', programCategory: null });
      const err = service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues });
      await expect(err).rejects.toThrow(BadRequestException);
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues }))
        .rejects.toThrow("This outlet's programme / sub-programme is not part of the visibility programme.");
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('submit 400s on a sub-program mismatch, incl. a BLANK outlet sub-program (D4)', async () => {
      scopedCfg({ programs: [], subPrograms: ['Urban'] });
      outletDb({ ...outletRow, programName: 'RLP', programCategory: null });
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues }))
        .rejects.toThrow(BadRequestException);
    });

    it('submit 400s an outlet the single in-scope rule excludes (not KYC-approved / deactivated / parked) — plain reason', async () => {
      scopedCfg({});
      outletDb({ ...outletRow, isActive: false });
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues }))
        .rejects.toThrow('This outlet is not KYC-approved yet — visibility can be captured once its KYC is approved.');
      outletDb({ ...outletRow, deactivatedAt: new Date('2026-01-05T00:00:00Z') });
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues }))
        .rejects.toThrow('This outlet is deactivated, so visibility cannot be captured for it.');
      outletDb({ ...outletRow, kycIntent: 'PARKED' });
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues }))
        .rejects.toThrow('This outlet is marked Parked, so visibility cannot be captured for it.');
      outletDb({ ...outletRow, outletType: { code: 'WHS' } });
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues }))
        .rejects.toThrow('Outlet type WHS is not part of the visibility programme.');
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('submit succeeds when the program matches case-insensitively', async () => {
      scopedCfg({ programs: ['rlp'], subPrograms: [] });
      outletDb({ ...outletRow, programName: 'RLP', programCategory: null });
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: nearFormValues });
      expect(res.version).toBe(1);
    });

    it('getSalesEligible ANDs the program where onto the unchanged base where; unscoped → base only', async () => {
      mockPrisma.outlet.findMany.mockResolvedValue([]);
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
      scopedCfg({ programs: ['RLP'], subPrograms: [] });
      await service.getSalesEligible(user);
      const scopedWhere = mockPrisma.outlet.findMany.mock.calls[0][0].where;
      expect(scopedWhere.AND[0]).toMatchObject({ clientId: 't1', outletType: { code: { in: ['SSS'] } } });
      expect(scopedWhere.AND[1]).toEqual({ AND: [{ OR: [{ programName: { equals: 'RLP', mode: 'insensitive' } }] }] });

      mockPrisma.outlet.findMany.mockClear();
      scopedCfg({ programs: [], subPrograms: [] });
      await service.getSalesEligible(user);
      const where = mockPrisma.outlet.findMany.mock.calls[0][0].where;
      expect(where).not.toHaveProperty('AND');
      expect(where.outletType).toEqual({ code: { in: ['SSS'] } });
    });

    it('getOutletStatus: inScope/canCapture false + a plain reason when the program is excluded; true when unscoped', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
      outletDb({ id: 'o1', outletCode: 'OC1', name: 'Shop 1', programName: 'BSC', programCategory: null, outletType: { code: 'SSS', name: 'R' } });
      scopedCfg({ programs: ['RLP'], subPrograms: [] });
      const scoped = await service.getOutletStatus(user, 'o1');
      expect(scoped.inScope).toBe(false);
      expect(scoped.canCapture).toBe(false);
      expect(scoped.notInScopeReason).toBe("This outlet's programme / sub-programme is not part of the visibility programme.");
      expect(scoped.outlet).toEqual({ outletId: 'o1', outletCode: 'OC1', outletName: 'Shop 1', outletType: { code: 'SSS', name: 'R' } });
      scopedCfg({});
      const unscoped = await service.getOutletStatus(user, 'o1');
      expect(unscoped.inScope).toBe(true);
      expect(unscoped.notInScopeReason).toBeNull();
    });

    it('getOutletStatus uses THE single rule: a not-KYC-approved outlet of an in-scope type is NOT in scope (no button)', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
      scopedCfg({});
      outletDb({ id: 'o1', outletCode: 'OC1', name: 'Shop 1', isActive: false, programName: null, programCategory: null, outletType: { code: 'SSS', name: 'R' } });
      const res = await service.getOutletStatus(user, 'o1');
      expect(res).toMatchObject({
        inScope: false,
        canCapture: false,
        notInScopeReason: 'This outlet is not KYC-approved yet — visibility can be captured once its KYC is approved.',
        notApplicable: false, // temporary block — the sales app keeps showing the reason
      });
    });

    it('getOutletStatus: notApplicable for an outlet type / programme never covered — even while its KYC is pending', async () => {
      mockPrisma.visibilityCapture.findMany.mockResolvedValue([]);
      scopedCfg({});
      // A wholesaler (type not in outletScope) whose KYC is pending: the reason says "KYC", but it is still not applicable.
      outletDb({ id: 'o1', outletCode: 'OC1', name: 'W 1', isActive: false, programName: null, programCategory: null, outletType: { code: 'WHOLESALER', name: 'W' } });
      const w = await service.getOutletStatus(user, 'o1');
      expect(w).toMatchObject({ inScope: false, notApplicable: true });
      // Programme excluded → not applicable.
      outletDb({ id: 'o1', outletCode: 'OC1', name: 'Shop 1', programName: 'BSC', programCategory: null, outletType: { code: 'SSS', name: 'R' } });
      scopedCfg({ programs: ['RLP'], subPrograms: [] });
      expect((await service.getOutletStatus(user, 'o1')).notApplicable).toBe(true);
      // In scope → never notApplicable.
      scopedCfg({});
      expect((await service.getOutletStatus(user, 'o1')).notApplicable).toBe(false);
    });
  });

  // ── Rep-facing "Distance from outlet" (owner 2026-11-28, display only) ─────────────────────────────────────────
  // Reps read the phone's ±accuracy as their distance from the outlet. The capture screen now shows the FENCE's own
  // distance (getFenceDistance), and the outlet-master block message states it with the radius. Both numbers must be
  // the one the fence decides with.
  describe('fence distance shown to the rep', () => {
    const gatedOn = () =>
      mockPrisma.client.findUnique.mockResolvedValue({ features: { outletMasterGeo: true, requireLocation: false } });
    const perPhotoForm = {
      clientId: 't1', version: 9,
      formSchema: {
        captureGpsOnSubmit: false,
        fields: [{ id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geotag: true, geoFenceRequired: true }],
      },
    };
    const photo = (geo: Record<string, unknown>) => ({ w1: { key: 'visibility-media/t1/w1.jpg', geo } });
    // Prod case (outlet 50889136): master 21.2149334,72.7910879 vs capture 21.150509,72.832284 (±13 m on the phone).
    const MASTER = { lat: 21.2149334, lng: 72.7910879 };
    const FIX = { lat: 21.150509, lng: 72.832284, accuracy: 13 };

    it('formatDistance: whole metres under 1,000 m, one-decimal km from 1 km', () => {
      expect(formatDistance(0)).toBe('0 m');
      expect(formatDistance(12.4)).toBe('12 m');
      expect(formatDistance(999.4)).toBe('999 m');
      expect(formatDistance(999.6)).toBe('1.0 km');
      expect(formatDistance(1000)).toBe('1.0 km');
      expect(formatDistance(8340.2)).toBe('8.3 km');
      expect(formatDistance(12_960)).toBe('13.0 km');
    });

    it('outsideFenceMessage: distance + radius; unknown radius drops that sentence; unknown distance keeps the plain wording', () => {
      expect(outsideFenceMessage(8340.2, 200)).toBe(
        'You are 8.3 km from the outlet. You need to be within 200 m. Please go to the outlet and try again.',
      );
      expect(outsideFenceMessage(450, 200)).toBe(
        'You are 450 m from the outlet. You need to be within 200 m. Please go to the outlet and try again.',
      );
      expect(outsideFenceMessage(8340.2, null)).toBe('You are 8.3 km from the outlet. Please go to the outlet and try again.');
      expect(outsideFenceMessage(null, 200)).toBe(
        'You are far from the outlet. You need to be within 200 m. Please go to the outlet and try again.',
      );
    });

    it('at the radius the shown number never contradicts the verdict (199.6 / 200.0 / 200.3 at 200 m)', () => {
      expect(fenceDisplayMeters(199.6, 200)).toBe(200); // inside → normal rounding, never above the radius
      expect(formatDistance(199.6, 200)).toBe('200 m');
      expect(fenceDisplayMeters(200.0, 200)).toBe(200); // exactly the radius = inside (≤)
      expect(formatDistance(200.0, 200)).toBe('200 m');
      expect(fenceDisplayMeters(200.3, 200)).toBe(201); // outside → rounded UP, always > the radius
      expect(formatDistance(200.3, 200)).toBe('201 m');
      expect(outsideFenceMessage(200.3, 200)).toBe(
        'You are 201 m from the outlet. You need to be within 200 m. Please go to the outlet and try again.',
      );
      // Inside, a non-integer radius never shows a number above it.
      expect(fenceDisplayMeters(50.5, 50.5)).toBe(50);
      // Idempotent: the endpoint's whole metres format to the same text as the raw distance.
      expect(formatDistance(fenceDisplayMeters(8340.2, 200), 200)).toBe(formatDistance(8340.2, 200));
    });

    it('km radius: units match and an outside km figure is bumped above it', () => {
      expect(formatRadius(200)).toBe('200 m');
      expect(formatRadius(1000)).toBe('1.0 km');
      expect(formatRadius(1550)).toBe('1.5 km');
      expect(formatDistance(1000.3, 1000)).toBe('1.1 km'); // outside → never "1.0 km" against a 1.0 km radius
      expect(formatDistance(1000, 1000)).toBe('1.0 km');
      expect(formatDistance(1549, 1550)).toBe('1.5 km'); // inside → never above the shown radius
      expect(outsideFenceMessage(1000.3, 1000)).toBe(
        'You are 1.1 km from the outlet. You need to be within 1.0 km. Please go to the outlet and try again.',
      );
    });

    it('the block message names the farthest photo and counts the others', () => {
      expect(outsideFenceMessage(260, 200, { label: 'Window 2' })).toBe(
        'Window 2: You are 260 m from the outlet. You need to be within 200 m. Please go to the outlet and try again.',
      );
      expect(outsideFenceMessage(260, 200, { label: 'Window 2', moreCount: 1 })).toMatch(/^Window 2 \(and 1 more photo\): You are 260 m/);
      expect(outsideFenceMessage(260, 200, { label: 'Window 2', moreCount: 2 })).toMatch(/^Window 2 \(and 2 more photos\): /);
    });

    it('two photos outside → the farthest is named, "(and 1 more photo)"', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, latitude: 12.9, longitude: 77.5 });
      mockPrisma.visibilityForm.findUnique.mockResolvedValue({
        clientId: 't1', version: 9,
        formSchema: {
          captureGpsOnSubmit: false,
          fields: [
            { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 1, geotag: true, geoFenceRequired: true },
            { id: 'w2', type: 'CAMERA', label: 'Window 2', required: true, order: 2, geotag: true, geoFenceRequired: true },
          ],
        },
      });
      const near = { lat: 12.903, lng: 77.5, accuracy: 10 }; // ~334 m
      const far = { lat: 12.906, lng: 77.5, accuracy: 10 }; // ~667 m
      const d = formatDistance(haversineMeters(far.lat, far.lng, 12.9, 77.5), 200);
      await expect(service.submitCapture(user, {
        outletId: 'o1',
        formValues: { w1: { key: 'visibility-media/t1/w1.jpg', geo: near }, w2: { key: 'visibility-media/t1/w2.jpg', geo: far } },
      })).rejects.toThrow(`Window 2 (and 1 more photo): You are ${d} from the outlet. You need to be within 200 m.`);
    });

    // A fix whose RAW distance from (12.9, 77.5) due north is `m` metres (same longitude → haversine = R·Δlat exactly).
    const northOf = (m: number) => ({ lat: 12.9 + (m / 6371000) * (180 / Math.PI), lng: 77.5, accuracy: 10 });

    it('display derives from the RAW distance the verdict compared (200.003 / 200.0 / 199.996 at 200 m)', async () => {
      // 200.003 m: the stored 2-dp value is 200.00, but the verdict (raw > 200) blocks → shown "201 m", never "200 m".
      const out = northOf(200.003);
      const ref = { lat: 12.9, lng: 77.5 };
      const policy = { reference: ref, radiusMeters: 200, accuracyBuffer: true, nullIslandUnverifiable: true };
      expect(fenceRawDistanceMeters(out, policy)! > 200).toBe(true);
      expect(Math.round(fenceRawDistanceMeters(out, policy)! * 100) / 100).toBe(200); // what the column stores
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, latitude: 12.9, longitude: 77.5 });
      mockPrisma.visibilityForm.findUnique.mockResolvedValue(perPhotoForm);
      expect(await service.getFenceDistance(user, { outletId: 'o1', ...out })).toEqual({ distanceMeters: 201, radiusMeters: 200 });
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: photo(out) })).rejects.toThrow(
        'Window 1: You are 201 m from the outlet. You need to be within 200 m. Please go to the outlet and try again.',
      );
      // 200.0 exactly is inside (≤) → "200 m".
      expect(fenceDisplayMeters(200.0, 200)).toBe(200);
      expect(formatDistance(200.0, 200)).toBe('200 m');
      // 199.996 m: inside → accepted, shown "200 m" (never above the radius), preview and success screen agree.
      const inn = northOf(199.996);
      expect(await service.getFenceDistance(user, { outletId: 'o1', ...inn })).toEqual({ distanceMeters: 200, radiusMeters: 200 });
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: photo(inn) });
      expect(res.geoFenceOk).toBe(true);
      expect(res.fenceDecisionDistanceMeters).toBe(200);
    });

    it('success screen distance = the fence DECISION distance, never the location gate’s re-pointed stored one', async () => {
      // Location gate ON: the stored representative fix is chosen fresh-first — here a NON-fenced geotag photo ~300 m
      // away (schema order first). The fence judged only Window 1 (~33 m, inside) → accepted.
      mockPrisma.client.findUnique.mockResolvedValue({ features: { outletMasterGeo: true, requireLocation: true } });
      mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, latitude: 12.9, longitude: 77.5 });
      mockPrisma.visibilityForm.findUnique.mockResolvedValue({
        clientId: 't1', version: 9,
        formSchema: {
          captureGpsOnSubmit: false,
          fields: [
            { id: 'shelf', type: 'CAMERA', label: 'Shelf', required: true, order: 1, geotag: true },
            { id: 'w1', type: 'CAMERA', label: 'Window 1', required: true, order: 2, geotag: true, geoFenceRequired: true },
          ],
        },
      });
      const now = new Date().toISOString();
      const res = await service.submitCapture(user, {
        outletId: 'o1',
        formValues: {
          shelf: { key: 'visibility-media/t1/s.jpg', geo: { ...northOf(300), capturedAt: now } },
          w1: { key: 'visibility-media/t1/w1.jpg', geo: { ...northOf(33), capturedAt: now } },
        },
      });
      expect(res.geoFenceOk).toBe(true);
      // Stored informational distance keeps its meaning (the re-pointed ~300 m fix — feeds reports, unchanged).
      expect(Math.round(res.distanceMeters as number)).toBe(300);
      // The rep sees the DECISION distance (Window 1, inside) — never "300 m — outside the 200 m limit".
      expect(res.fenceDecisionDistanceMeters).toBe(33);
      expect(res.fenceRadiusMeters).toBe(200);
    });

    it('fence not applied (no outlet coordinates) → the submit returns no fence radius (no success-screen distance)', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, latitude: null, longitude: null });
      mockPrisma.visibilityForm.findUnique.mockResolvedValue(perPhotoForm);
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: photo({ lat: 12.9, lng: 77.5, accuracy: 10 }) });
      expect(res.fenceRadiusMeters).toBeNull();
      expect(res.distanceMeters).toBeNull();
    });

    it('prod case 50889136: the preview distance IS the number in the block message (8.3 km, within 200 m)', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, latitude: MASTER.lat, longitude: MASTER.lng });
      mockPrisma.visibilityForm.findUnique.mockResolvedValue(perPhotoForm);
      const preview = await service.getFenceDistance(user, { outletId: 'o1', ...FIX });
      // Whole metres (never cm), outside → rounded UP; and ONLY distance + radius (no coordinates).
      const expected = Math.ceil(haversineMeters(FIX.lat, FIX.lng, MASTER.lat, MASTER.lng));
      expect(preview).toEqual({ distanceMeters: expected, radiusMeters: 200 });
      expect(Object.keys(preview).sort()).toEqual(['distanceMeters', 'radiusMeters']);
      expect(Number.isInteger(preview.distanceMeters)).toBe(true);
      expect(formatDistance(preview.distanceMeters!, 200)).toBe('8.3 km');
      await expect(service.submitCapture(user, { outletId: 'o1', formValues: photo(FIX) })).rejects.toThrow(
        'Window 1: You are 8.3 km from the outlet. You need to be within 200 m. Please go to the outlet and try again.',
      );
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
    });

    it('inside the fence: the preview distance equals the distance the submit stores (per-photo path)', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, latitude: 12.9, longitude: 77.5 });
      mockPrisma.visibilityForm.findUnique.mockResolvedValue(perPhotoForm);
      const fix = { lat: 12.9003, lng: 77.5001, accuracy: 20 };
      const preview = await service.getFenceDistance(user, { outletId: 'o1', ...fix });
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: photo(fix) });
      expect(res.geoFenceOk).toBe(true);
      expect(preview.distanceMeters).not.toBeNull();
      // The preview is the whole-metre display of EXACTLY the distance the submit stores.
      expect(preview.distanceMeters).toBe(fenceDisplayMeters(res.distanceMeters as number, 200));
      expect(mockPrisma.visibilityCapture.create.mock.calls[0][0].data.distanceMeters).toBe(res.distanceMeters);
      expect(res.fenceRadiusMeters).toBe(200);
    });

    it('legacy GPS-point form: the preview distance is the one in the block message', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, latitude: 13.5, longitude: 78.5 });
      const fix = { lat: 12.9001, lng: 77.5001, accuracy: 10 };
      const preview = await service.getFenceDistance(user, { outletId: 'o1', ...fix });
      await expect(
        service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/x.jpg', geo: fix } }),
      ).rejects.toThrow(outsideFenceMessage(preview.distanceMeters, 200, { label: 'Location' }));
    });

    it('no outlet coordinates → no distance (the FE shows no line)', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, latitude: null, longitude: null });
      expect(await service.getFenceDistance(user, { outletId: 'o1', ...FIX })).toEqual({ distanceMeters: null, radiusMeters: null });
      // 0,0 master coords are "missing" too.
      mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, latitude: 0, longitude: 0 });
      expect(await service.getFenceDistance(user, { outletId: 'o1', ...FIX })).toEqual({ distanceMeters: null, radiusMeters: null });
    });

    it('a fix the fence cannot place (accuracy worse than 200 m, or 0,0) → no distance, as the submit stores none', async () => {
      gatedOn();
      mockPrisma.outlet.findFirst.mockResolvedValue({ ...outletRow, latitude: 12.9, longitude: 77.5 });
      expect(await service.getFenceDistance(user, { outletId: 'o1', lat: 12.9001, lng: 77.5001, accuracy: 250 }))
        .toEqual({ distanceMeters: null, radiusMeters: 200 });
      expect(await service.getFenceDistance(user, { outletId: 'o1', lat: 0, lng: 0, accuracy: 5 }))
        .toEqual({ distanceMeters: null, radiusMeters: 200 });
    });

    it('non-gated tenant: KYC board reference + the configured radius; fence disabled → no distance', async () => {
      // Default: gate off, KYC board (12.9, 77.5), config radius 50 m.
      const fix = { lat: 12.9001, lng: 77.5001, accuracy: 10 };
      const on = await service.getFenceDistance(user, { outletId: 'o1', ...fix });
      expect(on).toEqual({ distanceMeters: Math.round(haversineMeters(fix.lat, fix.lng, 12.9, 77.5)), radiusMeters: 50 });
      const res = await service.submitCapture(user, { outletId: 'o1', formValues: { photo: 'visibility-media/t1/x.jpg', geo: fix } });
      expect(on.distanceMeters).toBe(fenceDisplayMeters(res.distanceMeters as number, 50));
      expect(res.fenceRadiusMeters).toBe(50);
      mockSettings.getEffectiveSettings.mockResolvedValue({ visibilityConfig: { ...config, geoFence: { enabled: false, radiusMeters: 50 } } });
      expect(await service.getFenceDistance(user, { outletId: 'o1', ...fix })).toEqual({ distanceMeters: null, radiusMeters: null });
    });

    it('is gated like submit: wrong level / outside the team → 403, and it writes nothing', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'ISR' } });
      await expect(service.getFenceDistance(user, { outletId: 'o1', ...FIX })).rejects.toThrow(ForbiddenException);
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su1', hierarchyLevel: { code: 'SO' } });
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'other' }]);
      await expect(service.getFenceDistance(user, { outletId: 'o1', ...FIX })).rejects.toThrow('This outlet is not within your team.');
      expect(mockPrisma.visibilityCapture.create).not.toHaveBeenCalled();
      expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
    });
  });

  // ── Visibility Guide: GET sales/outlets/:outletId/guide (display only) ──────────────────────
  describe('getOutletGuide (rep "What to photograph this month")', () => {
    const MONTH = istMonthKey(new Date());
    const nextMonth = (() => {
      const [y, m] = MONTH.split('-').map(Number);
      return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
    })();
    const GRID = {
      brands: [{ code: 'ADHO', name: 'ADHO' }, { code: 'CNO_BLUE', name: 'CNO Blue' }],
      posmTypes: [{ code: 'WINDOW', label: 'Window' }, { code: 'SELF_TALKER', label: 'Self Talker' }],
      images: {},
      programmeRules: [
        { id: 'elite', subProgram: 'Elite', label: 'SAMT Elite', posmType: 'SELF_TALKER', photoCount: 1 },
        { id: 'priv', subProgram: 'Privilege', label: 'SAMT Privilege', posmType: 'SELF_TALKER', photoCount: 2 },
      ],
      stateRows: [{ label: 'Delhi', outletStates: ['Delhi'], brands: { elite: ['ADHO'], priv: ['ADHO', 'CNO_BLUE'] } }],
    };
    const GUIDE_FORM = {
      clientId: 't1', version: 5,
      formSchema: {
        captureGpsOnSubmit: false,
        fields: [
          { id: 'p2', type: 'CAMERA', label: 'Photo 2', required: false, order: 2, requiredWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Privilege' } },
          { id: 'p1', type: 'CAMERA', label: 'Photo 1', required: true, order: 1 },
        ],
      },
    };
    beforeEach(() => {
      mockPrisma.visibilityGuide.findUnique.mockResolvedValue({ enabled: true });
      mockPrisma.visibilityGuideVersion.findMany.mockResolvedValue([{ id: 'v1', validFromMonth: MONTH, grid: GRID }]);
      mockPrisma.visibilityGuideCampaign.findMany.mockResolvedValue([]);
      mockPrisma.visibilityForm.findUnique.mockResolvedValue(GUIDE_FORM);
      mockPrisma.outlet.findFirst.mockResolvedValue({ id: 'o1', state: 'Delhi', programName: 'SAMT', programCategory: 'Privilege' });
    });

    it('resolves the CURRENT IST month for the outlet: slots follow the form order, required photos only', async () => {
      const res = await service.getOutletGuide(user, 'o1');
      expect(res.guide).toMatchObject({ configured: true, month: MONTH, status: 'OK', programmeLabel: 'SAMT Privilege', warnings: [] });
      expect(res.guide!.slots.map((s) => [s.slot, s.fieldId, s.fieldLabel, s.expected.brandName])).toEqual([
        [1, 'p1', 'Photo 1', 'ADHO'],
        [2, 'p2', 'Photo 2', 'CNO Blue'],
      ]);
      expect(mockPrisma.outlet.findFirst.mock.calls[0][0].where).toEqual({ id: 'o1', clientId: 't1', deletedAt: null });
      expect(mockPrisma.visibilityGuide.findUnique).toHaveBeenCalledWith({ where: { clientId: 't1' }, select: { enabled: true } });
    });

    it('an Elite outlet: the Privilege-only photo is not asked for → 1 slot, no warning', async () => {
      mockPrisma.outlet.findFirst.mockResolvedValue({ id: 'o1', state: 'Delhi', programName: 'SAMT', programCategory: 'Elite' });
      const res = await service.getOutletGuide(user, 'o1');
      expect(res.guide!.slots.map((s) => [s.fieldId, s.expected.brandName])).toEqual([['p1', 'ADHO']]);
      expect(res.guide!.warnings).toEqual([]);
    });

    it('guide starts next month → NO_VERSION message (never blank)', async () => {
      mockPrisma.visibilityGuideVersion.findMany.mockResolvedValue([{ id: 'v1', validFromMonth: nextMonth, grid: GRID }]);
      const res = await service.getOutletGuide(user, 'o1');
      expect(res.guide).toMatchObject({ status: 'NO_VERSION', slots: [] });
      expect(res.guide!.message).toMatch(/^No guide yet for .+ \(guide starts .+\)$/);
    });

    it('no guide row / disabled guide → { guide: null } and the guide tables + form are not read', async () => {
      mockPrisma.visibilityGuide.findUnique.mockResolvedValue(null);
      expect(await service.getOutletGuide(user, 'o1')).toEqual({ guide: null });
      mockPrisma.visibilityGuide.findUnique.mockResolvedValue({ enabled: false });
      expect(await service.getOutletGuide(user, 'o1')).toEqual({ guide: null });
      expect(mockPrisma.visibilityGuideVersion.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.visibilityForm.findUnique).not.toHaveBeenCalled();
    });

    it('reach check like the outlet card: outside the team → 403; unknown outlet → 404; non-sales → 403', async () => {
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'other' }]);
      await expect(service.getOutletGuide(user, 'o1')).rejects.toThrow('This outlet is not within your team.');
      expect(mockPrisma.visibilityGuide.findUnique).not.toHaveBeenCalled();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1' }]);
      mockPrisma.outlet.findFirst.mockResolvedValue(null);
      await expect(service.getOutletGuide(user, 'o1')).rejects.toThrow(NotFoundException);
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      await expect(service.getOutletGuide(user, 'o1')).rejects.toThrow(ForbiddenException);
    });

    it('D-F3: the guide read throws → a clean 503 (the sheet shows Retry), logged as an error — never a 500', async () => {
      mockPrisma.visibilityGuide.findUnique.mockRejectedValue(new Error('relation "visibility_guides" does not exist'));
      const log = jest.spyOn((service as unknown as { guideLogger: { error: () => void } }).guideLogger, 'error').mockImplementation(() => undefined);
      const err = await service.getOutletGuide(user, 'o1').catch((e) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.getStatus()).toBe(503);
      expect(err.message).toBe(GUIDE_UNAVAILABLE_MESSAGE);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('visibility_guides'));
      // The access checks still answer first (a failure never masks a 403 / 404).
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'other' }]);
      await expect(service.getOutletGuide(user, 'o1')).rejects.toThrow('This outlet is not within your team.');
    });

    it('visibility off / amount-upload mode → 403', async () => {
      mockTenant.resolveVisibilityEnabled.mockResolvedValue(false);
      await expect(service.getOutletGuide(user, 'o1')).rejects.toThrow(ForbiddenException);
      mockTenant.resolveVisibilityEnabled.mockResolvedValue(true);
      mockTenant.resolveVisibilityCaptureMode.mockResolvedValue('AMOUNT_UPLOAD');
      await expect(service.getOutletGuide(user, 'o1')).rejects.toThrow(ForbiddenException);
    });
  });
});
