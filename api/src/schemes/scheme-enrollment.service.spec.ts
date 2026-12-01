import { Readable } from 'node:stream';
/**
 * scheme-enrollment.service.spec.ts — Scheme Data-Collection (Wave-0/W1)
 *
 * Unit tests (mocked Prisma) for the roster-anchored enrollment engine:
 *   - SELF lazy-create (Mode-A live-rule) happy path + append-only versioning + invariant
 *   - SALES via an existing standalone roster row (tagged-downline reach)
 *   - SALES out-of-reach → Forbidden
 *   - standalone row self-enroll → Forbidden (D19)
 *   - self-enroll disabled (D21) → Forbidden
 *   - frozen roster lazy-create → BadRequest
 *   - PHONE_OTP required: no verified OTP → Forbidden; verified → writes the number
 *   - already-SUBMITTED enroll → BadRequest (immutability, D10)
 *   - reject (admin only) → REJECTED + reason
 *   - resubmit: only a REJECTED enrollment; bumps the version (supersede)
 *   - tenant scope: foreign scheme → NotFound
 *   - admin-list gate
 *
 * Run: npx jest src/schemes/scheme-enrollment.service.spec.ts
 */

import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SchemeEnrollmentService } from './scheme-enrollment.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { Msg91Service } from '../notifications/msg91.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { endOfIstDay, startOfIstDay } from '../common/ist-date';

const PAST = new Date('2020-01-01');
const FUTURE = new Date('2099-12-31');

const makeScheme = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  clientId: 'deoleo',
  status: 'ACTIVE',
  startDate: PAST,
  endDate: FUTURE,
  deletedAt: null,
  audienceConfig: null,
  enrollmentForm: {
    version: 1,
    campaignType: 'MIXED',
    formSchema: {
      captureGpsOnSubmit: false,
      requireOtp: false,
      fields: [
        { id: 'f1', type: 'TEXT', label: 'Shop', required: true, order: 0 },
      ],
    },
  },
  ...over,
});

const mockPrisma = {
  scheme: { findFirst: jest.fn(), findMany: jest.fn() },
  schemeOutlet: { findFirst: jest.fn(), findMany: jest.fn(), upsert: jest.fn(), count: jest.fn() },
  schemeEnrollment: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  schemeSubmission: { create: jest.fn() },
  schemeEnrollmentForm: { findUnique: jest.fn() },
  schemeEnrollmentFormVersion: { findFirst: jest.fn() },
  channelPartner: { findFirst: jest.fn(), findMany: jest.fn() },
  salesUser: { findFirst: jest.fn(), findMany: jest.fn() },
  salesUserAssignment: { findFirst: jest.fn(), findMany: jest.fn() },
  outlet: { findMany: jest.fn(), findFirst: jest.fn() },
  otpCode: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), deleteMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  $transaction: jest.fn(),
  // The OTP attempt claim (common/otp-attempt) is ONE `UPDATE "otp_codes" … RETURNING "attempts"`.
  $queryRaw: jest.fn(),
};

const mockStorage = { generateKey: jest.fn(), uploadFile: jest.fn(), openBoundedObject: jest.fn() };
const mockMsg91 = { sendOtp: jest.fn(), sendWhatsappTemplate: jest.fn() };

/** Flush the fire-and-forget WhatsApp-confirm IIFE (a short chain of resolved promises). */
const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0));

const partnerUser: JwtPayload = { sub: 'u-partner', role: 'SSS', clientId: 'deoleo', phone: '9990001111', name: '' };
const salesUser: JwtPayload = { sub: 'u-sales', role: 'SALES_SO', clientId: 'deoleo', phone: '', name: '' };
const adminUser: JwtPayload = { sub: 'u-admin', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '', name: '' };
// A tenant admin (read-only captured-data access to their OWN tenant, D26).
const tenantAdminUser: JwtPayload = { sub: 'u-cadmin', role: 'CLIENT_ADMIN', clientId: 'deoleo', phone: '', name: '' };

describe('SchemeEnrollmentService', () => {
  let service: SchemeEnrollmentService;

  beforeEach(async () => {
    jest.resetAllMocks();
    // Default: $transaction runs the callback against the same mock (tx === prisma).
    mockPrisma.$transaction.mockImplementation((cb: (tx: typeof mockPrisma) => unknown) => cb(mockPrisma));
    // OTP attempt claim — default: the claim wins as attempt 1 (returns the post-increment value).
    mockPrisma.$queryRaw.mockResolvedValue([{ attempts: 1 }]);
    // A refused claim re-reads the row for the honest message — default: still live (cap spent).
    mockPrisma.otpCode.findUnique.mockResolvedValue({ expiresAt: new Date(Date.now() + 60_000), verifiedAt: null });
    // Dual-source prefill (loadOutletFieldContext) loads matched partners for the approval
    // pre-pin hint; default to none unless a test primes it.
    mockPrisma.channelPartner.findMany.mockResolvedValue([]);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SchemeEnrollmentService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StorageService, useValue: mockStorage },
        { provide: Msg91Service, useValue: mockMsg91 },
      ],
    }).compile();
    service = module.get(SchemeEnrollmentService);
  });

  // ── SELF lazy-create happy path ───────────────────────────────────────────
  describe('enroll SELF (lazy-create, no audience)', () => {
    it('creates enrollment v1 + an immutable submission v1 with consistent invariant fields', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      // resolveActivePartnerId → own partner
      mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null });
      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o1', name: 'Shop', partnerId: 'cp1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null },
      ]);
      mockPrisma.schemeOutlet.upsert.mockResolvedValue({ id: 'ro1', schemeId: 's1', clientId: 'deoleo', matchedPartnerId: 'cp1', matchedOutletId: 'o1', outletRef: 'o1', outletName: 'Shop', taggedSalesUserId: null });
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
      mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enr1', schemeId: 's1', schemeOutletId: 'ro1', currentVersion: 1 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub1', version: 1 });

      const res = await service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'My Shop' } });

      expect(res.enrollment.id).toBe('enr1');
      const enrData = mockPrisma.schemeEnrollment.create.mock.calls[0][0].data;
      expect(enrData.schemeOutletId).toBe('ro1');
      expect(enrData.currentVersion).toBe(1);
      expect(enrData.formVersion).toBe(1);
      expect(enrData.status).toBe('SUBMITTED');
      // Invariant (§13.3): submission denormalizes schemeId/schemeOutletId/enrollmentId from the enrollment.
      const subData = mockPrisma.schemeSubmission.create.mock.calls[0][0].data;
      expect(subData).toMatchObject({ schemeId: 's1', schemeOutletId: 'ro1', enrollmentId: 'enr1', version: 1, status: 'SUBMITTED' });
      // Lazy find-or-create has NO resurrecting side effect — `update: {}` leaves an existing
      // (possibly admin-removed) row untouched. "Removed stays removed" (see the removed-row test).
      expect(mockPrisma.schemeOutlet.upsert.mock.calls[0][0].update).toEqual({});
    });

    it('a REMOVED (soft-deleted) matched row is NOT enrollable via the lazy path (no side-effect resurrect)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null });
      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o1', name: 'Shop', partnerId: 'cp1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null },
      ]);
      // The find-or-create returns the EXISTING, admin-removed row (deletedAt set) untouched.
      mockPrisma.schemeOutlet.upsert.mockResolvedValue({ id: 'ro1', schemeId: 's1', clientId: 'deoleo', matchedPartnerId: 'cp1', matchedOutletId: 'o1', outletRef: 'o1', outletName: 'Shop', taggedSalesUserId: null, deletedAt: new Date() });

      await expect(
        service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'x' } }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      // Removal is durable: no enrollment was created for the removed outlet.
      expect(mockPrisma.schemeEnrollment.create).not.toHaveBeenCalled();
    });

    it('rejects a missing required field', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null });
      mockPrisma.outlet.findMany.mockResolvedValue([{ id: 'o1', name: 'Shop', partnerId: 'cp1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null }]);
      mockPrisma.schemeOutlet.upsert.mockResolvedValue({ id: 'ro1', schemeId: 's1', matchedPartnerId: 'cp1', matchedOutletId: 'o1' });
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);

      await expect(service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: {} })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('blocks re-enroll of an already-SUBMITTED outlet (immutability, D10)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null });
      mockPrisma.outlet.findMany.mockResolvedValue([{ id: 'o1', name: 'Shop', partnerId: 'cp1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null }]);
      mockPrisma.schemeOutlet.upsert.mockResolvedValue({ id: 'ro1', schemeId: 's1', matchedPartnerId: 'cp1', matchedOutletId: 'o1' });
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue({ id: 'enr1', status: 'SUBMITTED' });

      await expect(service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'x' } })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ── WhatsApp confirmation on submit (fire-and-forget) ──────────────────────
  describe('WhatsApp confirmation on submit', () => {
    const primeSelfEnroll = (schemeOver: Record<string, unknown> = {}) => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme(schemeOver));
      // resolveActivePartnerId → own partner (consumed first).
      mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null });
      // The fire-and-forget path re-reads the matched partner for owner name/phone.
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ ownerName: 'Ravi Kumar', phone: '+91 98300 11252' });
      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o1', name: 'Shop', partnerId: 'cp1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null },
      ]);
      // The fire path re-reads the matched outlet for name/code.
      mockPrisma.outlet.findFirst.mockResolvedValue({ id: 'o1', name: 'Ravi Stores', outletCode: 'OUT001', ownerName: null, phone: null });
      mockPrisma.schemeOutlet.upsert.mockResolvedValue({ id: 'ro1', schemeId: 's1', clientId: 'deoleo', matchedPartnerId: 'cp1', matchedOutletId: 'o1', outletRef: 'o1', outletName: 'Shop', taggedSalesUserId: null });
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
      mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enr1', schemeId: 's1', schemeOutletId: 'ro1', currentVersion: 1 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub1', version: 1 });
    };

    it('sends the confirmation with the resolved recipient + body when enabled', async () => {
      primeSelfEnroll({
        name: 'Diwali Dhamaka',
        metadata: {
          whatsappConfirm: {
            enabled: true,
            templateName: 'scheme_confirm',
            recipient: { source: 'PARTNER_PHONE' },
            variables: [{ token: 'OWNER_NAME' }, { token: 'OUTLET_NAME' }, { token: 'SCHEME_NAME' }, { token: 'FORM_FIELD', formFieldId: 'f1' }],
          },
        },
      });

      const res = await service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'My Shop' } });
      expect(res.enrollment.id).toBe('enr1'); // submit returned successfully first
      await flushMicrotasks();

      expect(mockMsg91.sendWhatsappTemplate).toHaveBeenCalledTimes(1);
      const [phone, templateName, bodyValues] = mockMsg91.sendWhatsappTemplate.mock.calls[0];
      expect(phone).toBe('9830011252'); // normalized owner phone
      expect(templateName).toBe('scheme_confirm');
      expect(bodyValues).toEqual(['Ravi Kumar', 'Ravi Stores', 'Diwali Dhamaka', 'My Shop']);
    });

    it('does NOT send when whatsappConfirm is absent', async () => {
      primeSelfEnroll(); // default scheme has no metadata.whatsappConfirm
      await service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'My Shop' } });
      await flushMicrotasks();
      expect(mockMsg91.sendWhatsappTemplate).not.toHaveBeenCalled();
    });

    it('does NOT send when whatsappConfirm is disabled', async () => {
      primeSelfEnroll({ metadata: { whatsappConfirm: { enabled: false, templateName: 't', recipient: { source: 'PARTNER_PHONE' }, variables: [] } } });
      await service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'My Shop' } });
      await flushMicrotasks();
      expect(mockMsg91.sendWhatsappTemplate).not.toHaveBeenCalled();
    });

    it('never fails the submission when the WhatsApp send throws', async () => {
      primeSelfEnroll({ metadata: { whatsappConfirm: { enabled: true, templateName: 't', recipient: { source: 'PARTNER_PHONE' }, variables: [] } } });
      mockMsg91.sendWhatsappTemplate.mockRejectedValue(new Error('MSG91 down'));
      const res = await service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'My Shop' } });
      expect(res.enrollment.id).toBe('enr1'); // submit still succeeded
      await flushMicrotasks(); // the rejected send is swallowed (no unhandled rejection)
      expect(mockMsg91.sendWhatsappTemplate).toHaveBeenCalledTimes(1);
    });
  });

  // ── Tenant scope ──────────────────────────────────────────────────────────
  it('throws NotFound for a scheme outside the caller tenant', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(null);
    await expect(service.enroll(partnerUser, 'sX', { enrollmentMode: 'SELF' })).rejects.toBeInstanceOf(NotFoundException);
  });

  // ── Audience: self-enroll disabled + frozen roster ─────────────────────────
  it('forbids self-enroll when the scheme disables it (D21)', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme({ audienceConfig: { mode: 'FILTER', selfEnrollAllowed: false, frozen: false } }));
    mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null });
    mockPrisma.outlet.findMany.mockResolvedValue([{ id: 'o1', name: 'Shop', partnerId: 'cp1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null }]);

    await expect(service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'x' } })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('requires targetSchemeOutletId for a frozen FILTER roster (no lazy rows)', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme({ audienceConfig: { mode: 'FILTER', selfEnrollAllowed: true, frozen: true } }));

    await expect(service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'x' } })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a lazy enroll on an EXCEL roster (closed set) — see scheme-enrollment.excel-roster.spec.ts', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme({ audienceConfig: { mode: 'EXCEL', selfEnrollAllowed: true, frozen: true } }));

    await expect(service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'x' } })).rejects.toBeInstanceOf(ForbiddenException);
  });

  // ── SALES via existing standalone roster row ───────────────────────────────
  describe('enroll SALES (existing roster row)', () => {
    const standaloneRow = { id: 'ro9', schemeId: 's1', clientId: 'deoleo', outletRef: 'EXT-42', outletName: 'Kirana', matchedOutletId: null, matchedPartnerId: null, taggedSalesUserId: 'su-child' };

    it('succeeds when the tagged employee is in the caller downline', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.schemeOutlet.findFirst.mockResolvedValue(standaloneRow);
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' }); // requireCallerSalesUser
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su-caller', reportingToId: null },
        { id: 'su-child', reportingToId: 'su-caller' },
      ]);
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
      mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enr9', schemeId: 's1', schemeOutletId: 'ro9', currentVersion: 1 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub9' });

      const res = await service.enroll(salesUser, 's1', { enrollmentMode: 'SALES', targetSchemeOutletId: 'ro9', formValues: { f1: 'Kirana' } });
      expect(res.enrollment.id).toBe('enr9');
      expect(mockPrisma.schemeEnrollment.create.mock.calls[0][0].data.enrollmentMode).toBe('SALES');
      // The roster-row lookup excludes soft-removed rows.
      expect(mockPrisma.schemeOutlet.findFirst.mock.calls[0][0].where).toMatchObject({
        id: 'ro9', schemeId: 's1', clientId: 'deoleo', deletedAt: null,
      });
    });

    it('404s a targetSchemeOutletId whose roster row was REMOVED (soft-delete → findFirst null)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.schemeOutlet.findFirst.mockResolvedValue(null); // removed row is filtered out
      await expect(
        service.enroll(salesUser, 's1', { enrollmentMode: 'SALES', targetSchemeOutletId: 'ro-removed', formValues: { f1: 'x' } }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('forbids a caller who cannot reach the row', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.schemeOutlet.findFirst.mockResolvedValue({ ...standaloneRow, taggedSalesUserId: 'su-other' });
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su-caller', reportingToId: null },
        { id: 'su-other', reportingToId: null },
      ]);

      await expect(service.enroll(salesUser, 's1', { enrollmentMode: 'SALES', targetSchemeOutletId: 'ro9', formValues: { f1: 'x' } })).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('G3: an ASM above a soft-DELETED SO can enroll a row tagged to that SO\'s ISR; a row tagged to the deleted SO itself is refused', async () => {
      const DEL = new Date('2026-11-01');
      const NODES = [
        { id: 'su-caller', reportingToId: null, deletedAt: null },
        { id: 'su-so', reportingToId: 'su-caller', deletedAt: DEL },
        { id: 'su-child', reportingToId: 'su-so', deletedAt: null },
      ];
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
      // Honour a deletedAt:null filter like the DB (the pre-G3 read lost the SO → the ISR fell out of reach).
      mockPrisma.salesUser.findMany.mockImplementation((args: { where: { deletedAt?: null } }) =>
        Promise.resolve(NODES.filter((n) => !('deletedAt' in args.where && n.deletedAt))),
      );
      mockPrisma.schemeOutlet.findFirst.mockResolvedValue(standaloneRow); // tagged su-child (the ISR)
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
      mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enr9', schemeId: 's1', schemeOutletId: 'ro9', currentVersion: 1 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub9' });

      const res = await service.enroll(salesUser, 's1', { enrollmentMode: 'SALES', targetSchemeOutletId: 'ro9', formValues: { f1: 'Kirana' } });
      expect(res.enrollment.id).toBe('enr9');
      expect(mockPrisma.salesUser.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo' });

      mockPrisma.schemeOutlet.findFirst.mockResolvedValue({ ...standaloneRow, taggedSalesUserId: 'su-so' });
      mockPrisma.salesUserAssignment.findFirst.mockResolvedValue(null); // no assignment reach either
      await expect(
        service.enroll(salesUser, 's1', { enrollmentMode: 'SALES', targetSchemeOutletId: 'ro9', formValues: { f1: 'x' } }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('forbids self-enroll of a standalone row (D19)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.schemeOutlet.findFirst.mockResolvedValue(standaloneRow);

      await expect(service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', targetSchemeOutletId: 'ro9', formValues: { f1: 'x' } })).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ── PHONE_OTP consent gate (D16) ───────────────────────────────────────────
  describe('PHONE_OTP required', () => {
    const otpScheme = () =>
      makeScheme({
        enrollmentForm: {
          version: 1,
          campaignType: 'MIXED',
          formSchema: {
            captureGpsOnSubmit: false,
            requireOtp: false,
            fields: [
              { id: 'ph', type: 'PHONE_OTP', label: 'Phone', required: true, otpRequired: true, order: 0 },
            ],
          },
        },
      });

    const primeLazySelf = () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(otpScheme());
      mockPrisma.channelPartner.findFirst
        .mockResolvedValueOnce({ id: 'cp1', groupId: null }) // resolveActivePartnerId
        .mockResolvedValueOnce({ phone: null, kycSubmissions: [] }); // resolveOtpTarget → not approved → typed
      mockPrisma.outlet.findMany.mockResolvedValue([{ id: 'o1', name: 'Shop', partnerId: 'cp1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null }]);
      mockPrisma.schemeOutlet.upsert.mockResolvedValue({ id: 'ro1', schemeId: 's1', matchedPartnerId: 'cp1', matchedOutletId: 'o1' });
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
    };

    it('blocks submit when no verified OTP exists', async () => {
      primeLazySelf();
      mockPrisma.otpCode.findFirst.mockResolvedValue(null); // hasVerifiedOtp → false

      await expect(service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { ph: '9900000041' }, mobile: '9900000041' })).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('accepts submit with a verified OTP and writes the verified number into formValues', async () => {
      primeLazySelf();
      mockPrisma.otpCode.findFirst.mockResolvedValue({ id: 'otp1' }); // hasVerifiedOtp → true
      mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enrO', schemeId: 's1', schemeOutletId: 'ro1', currentVersion: 1 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'subO' });

      const res = await service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { ph: '9900000041' }, mobile: '9900000041' });
      expect(res.enrollment.id).toBe('enrO');
      const enrData = mockPrisma.schemeEnrollment.create.mock.calls[0][0].data;
      expect((enrData.formValues as Record<string, unknown>).ph).toBe('9900000041');
    });

    it('overwrites an EDITABLE phone-OTP field with the verified number even when the field value differs (A-MED-1)', async () => {
      primeLazySelf();
      mockPrisma.otpCode.findFirst.mockResolvedValue({ id: 'otp1' }); // hasVerifiedOtp → true
      mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enrO', schemeId: 's1', schemeOutletId: 'ro1', currentVersion: 1 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'subO' });

      // The client verified `dto.mobile` (9900000041) but typed a DIFFERENT number into the
      // field (8000000000). The recorded field value MUST equal the OTP-verified number.
      const res = await service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { ph: '8000000000' }, mobile: '9900000041' });
      expect(res.enrollment.id).toBe('enrO');
      const enrData = mockPrisma.schemeEnrollment.create.mock.calls[0][0].data;
      expect((enrData.formValues as Record<string, unknown>).ph).toBe('9900000041');
    });
  });

  // ── Prefilled Excel variables + Editable/Locked (D13 / D13a) ────────────────
  describe('prefill pins (Locked)', () => {
    const lockedTextScheme = () =>
      makeScheme({
        enrollmentForm: {
          version: 1,
          campaignType: 'MIXED',
          formSchema: {
            captureGpsOnSubmit: false,
            requireOtp: false,
            fields: [
              { id: 'f1', type: 'TEXT', label: 'Shop', required: true, order: 0 },
              { id: 'slab', type: 'TEXT', label: 'Slab', required: true, locked: true, prefillKey: 'Slab', order: 1 },
            ],
          },
        },
      });

    const primeSalesStandalone = (row: Record<string, unknown>) => {
      mockPrisma.schemeOutlet.findFirst.mockResolvedValue(row);
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' }); // requireCallerSalesUser
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su-caller', reportingToId: null },
        { id: 'su-child', reportingToId: 'su-caller' },
      ]);
    };

    it('pins a LOCKED prefill field to its roster value in persisted formValues (client value discarded)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(lockedTextScheme());
      primeSalesStandalone({
        id: 'ro9', schemeId: 's1', clientId: 'deoleo', outletRef: 'EXT-42', outletName: 'Kirana',
        matchedOutletId: null, matchedPartnerId: null, taggedSalesUserId: 'su-child',
        prefillValues: { Slab: 'Gold' },
      });
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
      mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enr9', schemeId: 's1', schemeOutletId: 'ro9', currentVersion: 1 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub9' });

      await service.enroll(salesUser, 's1', {
        enrollmentMode: 'SALES', targetSchemeOutletId: 'ro9',
        formValues: { f1: 'Kirana', slab: 'Bronze (client typed)' },
      });

      const persisted = mockPrisma.schemeEnrollment.create.mock.calls[0][0].data.formValues as Record<string, unknown>;
      expect(persisted.slab).toBe('Gold'); // pinned — the client value is discarded
      expect(persisted.f1).toBe('Kirana');
    });

    it('does NOT pin (and does not block) a locked field when the roster has no value for the key', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(lockedTextScheme());
      primeSalesStandalone({
        id: 'ro9', schemeId: 's1', clientId: 'deoleo', outletRef: 'EXT-42', outletName: 'Kirana',
        matchedOutletId: null, matchedPartnerId: null, taggedSalesUserId: 'su-child',
        prefillValues: { Other: 'x' }, // no "Slab" key
      });
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
      mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enr9', schemeId: 's1', schemeOutletId: 'ro9', currentVersion: 1 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub9' });

      await service.enroll(salesUser, 's1', {
        enrollmentMode: 'SALES', targetSchemeOutletId: 'ro9',
        formValues: { f1: 'Kirana', slab: 'Editable client value' },
      });

      const persisted = mockPrisma.schemeEnrollment.create.mock.calls[0][0].data.formValues as Record<string, unknown>;
      expect(persisted.slab).toBe('Editable client value'); // graceful fall-back — not forced
    });
  });

  // ── Locked PHONE_OTP → roster-number OTP target (D13a + D16) ────────────────
  describe('locked PHONE_OTP → roster number', () => {
    const lockedPhoneScheme = () =>
      makeScheme({
        enrollmentForm: {
          version: 1,
          campaignType: 'MIXED',
          formSchema: {
            captureGpsOnSubmit: false,
            requireOtp: false,
            fields: [
              { id: 'ph', type: 'PHONE_OTP', label: 'Phone', required: true, otpRequired: true, locked: true, prefillKey: 'Owner Phone', order: 0 },
            ],
          },
        },
      });

    const primeSalesStandalone = (row: Record<string, unknown>) => {
      mockPrisma.scheme.findFirst.mockResolvedValue(lockedPhoneScheme());
      mockPrisma.schemeOutlet.findFirst.mockResolvedValue(row);
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su-caller', reportingToId: null },
        { id: 'su-child', reportingToId: 'su-caller' },
      ]);
    };

    it('send OTP targets the roster number, ignoring the client-typed mobile', async () => {
      primeSalesStandalone({
        id: 'ro9', schemeId: 's1', clientId: 'deoleo', outletRef: 'EXT-42', outletName: 'Kirana',
        matchedOutletId: null, matchedPartnerId: null, taggedSalesUserId: 'su-child',
        prefillValues: { 'Owner Phone': '9812345678' },
      });
      mockPrisma.otpCode.deleteMany.mockResolvedValue({ count: 0 });
      mockPrisma.otpCode.create.mockResolvedValue({ id: 'otpX' });
      mockMsg91.sendOtp.mockResolvedValue(undefined);

      const res = await service.sendEnrollOtp(salesUser, 's1', {
        enrollmentMode: 'SALES', targetSchemeOutletId: 'ro9', mobile: '8000000000',
      });

      expect(res.locked).toBe(true);
      expect(mockPrisma.otpCode.create.mock.calls[0][0].data.phone).toBe('9812345678');
      expect(res.phoneMasked).toBe('******5678');
    });

    const rosterRow = {
      id: 'ro9', schemeId: 's1', clientId: 'deoleo', outletRef: 'EXT-42', outletName: 'Kirana',
      matchedOutletId: null, matchedPartnerId: null, taggedSalesUserId: 'su-child',
      prefillValues: { 'Owner Phone': '9812345678' },
    };
    const verify = (otp: string) =>
      service.verifyEnrollOtp(salesUser, 's1', { enrollmentMode: 'SALES', targetSchemeOutletId: 'ro9', otp } as never);

    it('verify OTP: claims atomically, keeps the 401 copy on a miss, marks verified on a hit', async () => {
      primeSalesStandalone(rosterRow);
      mockPrisma.otpCode.findFirst.mockResolvedValue({ id: 'otpE', code: '424242', attempts: 0, maxAttempts: 3 });
      mockPrisma.otpCode.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.otpCode.update.mockResolvedValue({});

      const err = await verify('000000').catch((e) => e);
      expect(err.getStatus()).toBe(400);
      expect(err.message).toBe('Invalid OTP. 2 attempt(s) remaining.');
      // ONE conditional UPDATE … RETURNING bound to this row + its cap
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(mockPrisma.$queryRaw.mock.calls[0][0].values).toEqual(['otpE', 3]);
      expect(mockPrisma.otpCode.updateMany.mock.calls.filter((c: any[]) => c[0]?.data?.verifiedAt)).toHaveLength(0);

      await expect(verify('424242')).resolves.toEqual({ verified: true, phone: '9812345678' });
      // consumed CONDITIONALLY (#3)
      expect(mockPrisma.otpCode.updateMany).toHaveBeenCalledWith({ where: { id: 'otpE', verifiedAt: null }, data: { verifiedAt: expect.any(Date) } });
    });

    it('verify OTP: exact remaining comes from the claim post-increment value, not the stale read', async () => {
      primeSalesStandalone(rosterRow);
      mockPrisma.otpCode.findFirst.mockResolvedValue({ id: 'otpE', code: '424242', attempts: 0, maxAttempts: 3 });
      mockPrisma.$queryRaw.mockResolvedValueOnce([{ attempts: 3 }]); // two parallel guesses claimed first
      const err = await verify('000000').catch((e) => e);
      expect(err.getStatus()).toBe(400);
      expect(err.message).toBe('Invalid OTP. 0 attempt(s) remaining.');
    });

    it('#3 verify OTP: the "mark used" is conditional — already used → 400 "OTP not found or expired"', async () => {
      primeSalesStandalone(rosterRow);
      mockPrisma.otpCode.findFirst.mockResolvedValue({ id: 'otpE', code: '424242', attempts: 0, maxAttempts: 3 });
      mockPrisma.otpCode.updateMany.mockImplementation(async ({ data }: any) =>
        (data?.verifiedAt ? { count: 0 } : { count: 1 }));
      const err = await verify('424242').catch((e) => e);
      expect(err.getStatus()).toBe(400);
      expect(err.message).toBe('OTP not found or expired');
      expect(mockPrisma.otpCode.updateMany).toHaveBeenCalledWith({
        where: { id: 'otpE', verifiedAt: null }, data: { verifiedAt: expect.any(Date) },
      });
    });

    it('#3 verify OTP: two parallel CORRECT verifies → exactly one succeeds', async () => {
      primeSalesStandalone(rosterRow);
      mockPrisma.otpCode.findFirst.mockResolvedValue({ id: 'otpE', code: '424242', attempts: 0, maxAttempts: 3 });
      const row = simulateOtpRow(mockPrisma);
      const results = await Promise.allSettled([verify('424242'), verify('424242')]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(row.marks).toBe(1);
    });

    it('verify OTP: a lost claim → the existing 429 "OTP locked…" and the right code is NOT accepted', async () => {
      primeSalesStandalone(rosterRow);
      mockPrisma.otpCode.findFirst.mockResolvedValue({ id: 'otpE', code: '424242', attempts: 0, maxAttempts: 3 });
      mockPrisma.$queryRaw.mockResolvedValue([]); // claim refused: no row updated
      const err = await verify('424242').catch((e) => e);
      expect(err.getStatus()).toBe(429);
      expect(err.message).toBe('OTP locked due to too many attempts. Request a new OTP.');
      expect(mockPrisma.otpCode.updateMany.mock.calls.filter((c: any[]) => c[0]?.data?.verifiedAt)).toHaveLength(0); // never marked verified
    });

    it('L1 wording: a lost claim on a code that EXPIRED meanwhile → 400 "OTP not found or expired"', async () => {
      primeSalesStandalone(rosterRow);
      mockPrisma.otpCode.findFirst.mockResolvedValue({ id: 'otpE', code: '424242', attempts: 0, maxAttempts: 3 });
      mockPrisma.$queryRaw.mockResolvedValue([]);
      mockPrisma.otpCode.findUnique.mockResolvedValue({ expiresAt: new Date(Date.now() - 1000), verifiedAt: null });
      const err = await verify('424242').catch((e) => e);
      expect(err.getStatus()).toBe(400);
      expect(err.message).toBe('OTP not found or expired');
    });

    it('L1 wording: a lost claim on a code that is GONE → 400 "OTP not found or expired"', async () => {
      primeSalesStandalone(rosterRow);
      mockPrisma.otpCode.findFirst.mockResolvedValue({ id: 'otpE', code: '424242', attempts: 0, maxAttempts: 3 });
      mockPrisma.$queryRaw.mockResolvedValue([]);
      mockPrisma.otpCode.findUnique.mockResolvedValue(null);
      const err = await verify('424242').catch((e) => e);
      expect(err.getStatus()).toBe(400);
      expect(err.message).toBe('OTP not found or expired');
    });

    it('verify OTP: 100 parallel guesses (all reading attempts=0), right code LAST → never verified', async () => {
      primeSalesStandalone(rosterRow);
      mockPrisma.otpCode.findFirst.mockResolvedValue({ id: 'otpE', code: '424242', attempts: 0, maxAttempts: 3 });
      mockPrisma.otpCode.update.mockResolvedValue({});
      const row = simulateOtpClaims(mockPrisma);
      const otps = Array.from({ length: 100 }, (_, i) => (i === 99 ? '424242' : String(200000 + i)));
      const results = await Promise.allSettled(otps.map((otp) => verify(otp)));
      const msgs = results.map((r) => (r.status === 'rejected' ? (r.reason as Error).message : 'OK'));
      expect(msgs.filter((m) => m.startsWith('Invalid OTP'))).toHaveLength(3);
      // Exact remaining per winner, from each claim's post-increment value (was "2 …" for all three).
      expect(msgs.filter((m) => m.startsWith('Invalid OTP')).sort()).toEqual([
        'Invalid OTP. 0 attempt(s) remaining.',
        'Invalid OTP. 1 attempt(s) remaining.',
        'Invalid OTP. 2 attempt(s) remaining.',
      ]);
      expect(msgs.filter((m) => m === 'OTP locked due to too many attempts. Request a new OTP.')).toHaveLength(97);
      expect(msgs).not.toContain('OK');
      expect(row.attempts).toBe(3);
      expect(mockPrisma.otpCode.updateMany.mock.calls.filter((c: any[]) => c[0]?.data?.verifiedAt)).toHaveLength(0); // never marked verified
    });

    it('submit records the roster number (a client-typed field/mobile is ignored)', async () => {
      primeSalesStandalone({
        id: 'ro9', schemeId: 's1', clientId: 'deoleo', outletRef: 'EXT-42', outletName: 'Kirana',
        matchedOutletId: null, matchedPartnerId: null, taggedSalesUserId: 'su-child',
        prefillValues: { 'Owner Phone': '9812345678' },
      });
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
      // hasVerifiedOtp checks a verified OTP for (row, '9812345678') — a verified rec exists.
      mockPrisma.otpCode.findFirst.mockResolvedValue({ id: 'otp1' });
      mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enr9', schemeId: 's1', schemeOutletId: 'ro9', currentVersion: 1 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub9' });

      await service.enroll(salesUser, 's1', {
        enrollmentMode: 'SALES', targetSchemeOutletId: 'ro9',
        formValues: { ph: '8000000000' }, mobile: '8000000000',
      });

      const persisted = mockPrisma.schemeEnrollment.create.mock.calls[0][0].data.formValues as Record<string, unknown>;
      expect(persisted.ph).toBe('9812345678'); // server-authoritative roster number
    });

    it('falls back to the typed number when the field is EDITABLE (locked !== true)', async () => {
      const editableScheme = makeScheme({
        enrollmentForm: {
          version: 1, campaignType: 'MIXED',
          formSchema: {
            captureGpsOnSubmit: false, requireOtp: false,
            fields: [
              { id: 'ph', type: 'PHONE_OTP', label: 'Phone', required: true, otpRequired: true, order: 0 },
            ],
          },
        },
      });
      mockPrisma.scheme.findFirst.mockResolvedValue(editableScheme);
      mockPrisma.schemeOutlet.findFirst.mockResolvedValue({
        id: 'ro9', schemeId: 's1', clientId: 'deoleo', outletRef: 'EXT-42', outletName: 'Kirana',
        matchedOutletId: null, matchedPartnerId: null, taggedSalesUserId: 'su-child',
        prefillValues: { 'Owner Phone': '9812345678' },
      });
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su-caller', reportingToId: null },
        { id: 'su-child', reportingToId: 'su-caller' },
      ]);
      mockPrisma.otpCode.deleteMany.mockResolvedValue({ count: 0 });
      mockPrisma.otpCode.create.mockResolvedValue({ id: 'otpX' });
      mockMsg91.sendOtp.mockResolvedValue(undefined);

      const res = await service.sendEnrollOtp(salesUser, 's1', {
        enrollmentMode: 'SALES', targetSchemeOutletId: 'ro9', mobile: '8000000000',
      });

      expect(res.locked).toBe(false);
      expect(mockPrisma.otpCode.create.mock.calls[0][0].data.phone).toBe('8000000000'); // typed number
    });
  });

  // ── A-LOW-6: unknown keys are projected out before persist ──────────────────
  it('drops client-sent keys that are not in the form schema (A-LOW-6)', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
    mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null });
    mockPrisma.outlet.findMany.mockResolvedValue([
      { id: 'o1', name: 'Shop', partnerId: 'cp1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null },
    ]);
    mockPrisma.schemeOutlet.upsert.mockResolvedValue({ id: 'ro1', schemeId: 's1', clientId: 'deoleo', matchedPartnerId: 'cp1', matchedOutletId: 'o1', outletRef: 'o1', outletName: 'Shop', taggedSalesUserId: null });
    mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
    mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enr1', schemeId: 's1', schemeOutletId: 'ro1', currentVersion: 1 });
    mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub1', version: 1 });

    await service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'My Shop', evil: 'x', __proto__hack: 1 } });

    const enrData = mockPrisma.schemeEnrollment.create.mock.calls[0][0].data;
    const persisted = enrData.formValues as Record<string, unknown>;
    expect(persisted).toEqual({ f1: 'My Shop' }); // only the schema field id survives
  });

  // ── B-MED-2: a field hidden by visibleWhen is not persisted ─────────────────
  it('drops a field hidden by visibleWhen from persisted formValues (B-MED-2)', async () => {
    const hiddenFieldScheme = makeScheme({
      enrollmentForm: {
        version: 1,
        campaignType: 'MIXED',
        formSchema: {
          captureGpsOnSubmit: false,
          requireOtp: false,
          fields: [
            { id: 'f1', type: 'TEXT', label: 'Mode', required: true, order: 0 },
            { id: 'f2', type: 'TEXT', label: 'Detail', required: false, order: 1, visibleWhen: { fieldId: 'f1', op: 'eq', value: 'SHOW' } },
          ],
        },
      },
    });
    mockPrisma.scheme.findFirst.mockResolvedValue(hiddenFieldScheme);
    mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null });
    mockPrisma.outlet.findMany.mockResolvedValue([
      { id: 'o1', name: 'Shop', partnerId: 'cp1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null },
    ]);
    mockPrisma.schemeOutlet.upsert.mockResolvedValue({ id: 'ro1', schemeId: 's1', clientId: 'deoleo', matchedPartnerId: 'cp1', matchedOutletId: 'o1', outletRef: 'o1', outletName: 'Shop', taggedSalesUserId: null });
    mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
    mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enr1', schemeId: 's1', schemeOutletId: 'ro1', currentVersion: 1 });
    mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub1', version: 1 });

    // f1='HIDE' → f2's visibleWhen (f1 eq 'SHOW') is false → its stale value must NOT persist.
    await service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'HIDE', f2: 'stale value' } });

    const persisted = mockPrisma.schemeEnrollment.create.mock.calls[0][0].data.formValues as Record<string, unknown>;
    expect(persisted).toEqual({ f1: 'HIDE' });
    expect(persisted).not.toHaveProperty('f2');
  });

  // ── A-LOW-4: a unique-violation surfaces as a clean 409, not a 500 ──────────
  it('maps a Prisma P2002 unique-violation to a ConflictException (A-LOW-4)', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
    mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null });
    mockPrisma.outlet.findMany.mockResolvedValue([
      { id: 'o1', name: 'Shop', partnerId: 'cp1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null },
    ]);
    mockPrisma.schemeOutlet.upsert.mockResolvedValue({ id: 'ro1', schemeId: 's1', matchedPartnerId: 'cp1', matchedOutletId: 'o1' });
    mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
    // A concurrent enroll won the 1:1 schemeOutletId race → the transaction throws P2002.
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
    });
    mockPrisma.$transaction.mockRejectedValueOnce(p2002);

    await expect(
      service.enroll(partnerUser, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'x' } }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  // ── Reject (admin only) ────────────────────────────────────────────────────
  describe('reject', () => {
    it('sets status REJECTED + reason for an admin', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.schemeEnrollment.findFirst.mockResolvedValue({ id: 'enr1', schemeId: 's1' });
      mockPrisma.schemeEnrollment.update.mockResolvedValue({ id: 'enr1', status: 'REJECTED', rejectionReason: 'blurry photo' });

      const res = await service.reject(adminUser, 's1', 'enr1', { reason: 'blurry photo' });
      expect(res.enrollment.status).toBe('REJECTED');
      expect(mockPrisma.schemeEnrollment.update.mock.calls[0][0].data).toMatchObject({ status: 'REJECTED', rejectionReason: 'blurry photo' });
    });

    it('forbids a non-admin', async () => {
      await expect(service.reject(partnerUser, 's1', 'enr1', { reason: 'x' })).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ── Resubmit (post-rejection versioning) ───────────────────────────────────
  describe('resubmit', () => {
    it('bumps the version and supersedes when the enrollment was REJECTED', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.schemeEnrollment.findFirst.mockResolvedValue({
        id: 'enr1', schemeId: 's1', status: 'REJECTED', enrollmentMode: 'SELF',
        schemeOutlet: { id: 'ro1', schemeId: 's1', matchedPartnerId: 'cp1' },
      });
      mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null }); // authorizeRoster SELF
      // inside the tx: read prev, then update
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue({ id: 'enr1', currentVersion: 1, schemeId: 's1', schemeOutletId: 'ro1' });
      mockPrisma.schemeEnrollment.update.mockResolvedValue({ id: 'enr1', schemeId: 's1', schemeOutletId: 'ro1', currentVersion: 2 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub2', version: 2 });

      const res = await service.resubmit(partnerUser, 's1', 'enr1', { formValues: { f1: 'Fixed' } });
      expect(res.enrollment.currentVersion).toBe(2);
      expect(mockPrisma.schemeEnrollment.update.mock.calls[0][0].data.currentVersion).toBe(2);
      expect(mockPrisma.schemeSubmission.create.mock.calls[0][0].data.version).toBe(2);
    });

    it('rejects resubmit of a non-rejected enrollment', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.schemeEnrollment.findFirst.mockResolvedValue({ id: 'enr1', schemeId: 's1', status: 'SUBMITTED', enrollmentMode: 'SELF', schemeOutlet: { id: 'ro1', schemeId: 's1', matchedPartnerId: 'cp1' } });

      await expect(service.resubmit(partnerUser, 's1', 'enr1', { formValues: { f1: 'x' } })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('404s resubmit when the roster row was REMOVED (enrollment hidden through its row)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
      mockPrisma.schemeEnrollment.findFirst.mockResolvedValue({
        id: 'enr1', schemeId: 's1', status: 'REJECTED', enrollmentMode: 'SELF',
        schemeOutlet: { id: 'ro1', schemeId: 's1', matchedPartnerId: 'cp1', deletedAt: new Date() },
      });

      await expect(service.resubmit(partnerUser, 's1', 'enr1', { formValues: { f1: 'x' } })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('ALLOWS a SELF enroller to edit a SUBMITTED enrollment when allowEnrollerEdit is on (bumps version)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(
        makeScheme({ audienceConfig: { mode: 'FILTER', selfEnrollAllowed: true, frozen: false, allowEnrollerEdit: true } }),
      );
      mockPrisma.schemeEnrollment.findFirst.mockResolvedValue({
        id: 'enr1', schemeId: 's1', status: 'SUBMITTED', enrollmentMode: 'SELF', currentVersion: 1,
        formValues: { f1: 'Old' }, schemeOutlet: { id: 'ro1', schemeId: 's1', matchedPartnerId: 'cp1' },
      });
      mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null }); // authorizeRoster SELF
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue({ id: 'enr1', currentVersion: 1, schemeId: 's1', schemeOutletId: 'ro1' });
      mockPrisma.schemeEnrollment.update.mockResolvedValue({ id: 'enr1', schemeId: 's1', schemeOutletId: 'ro1', currentVersion: 2 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub2', version: 2 });

      const res = await service.resubmit(partnerUser, 's1', 'enr1', { formValues: { f1: 'Corrected' } });
      expect(res.enrollment.currentVersion).toBe(2);
    });

    it('BLOCKS an enroller edit of a SUBMITTED enrollment in SALES mode even when allowEnrollerEdit is on (MED-1)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(
        makeScheme({ audienceConfig: { mode: 'FILTER', selfEnrollAllowed: true, frozen: false, allowEnrollerEdit: true } }),
      );
      mockPrisma.schemeEnrollment.findFirst.mockResolvedValue({
        id: 'enr1', schemeId: 's1', status: 'SUBMITTED', enrollmentMode: 'SALES', currentVersion: 1,
        formValues: { f1: 'Old' }, schemeOutlet: { id: 'ro1', schemeId: 's1', matchedPartnerId: 'cp1' },
      });

      await expect(service.resubmit(salesUser, 's1', 'enr1', { formValues: { f1: 'x' } })).rejects.toBeInstanceOf(BadRequestException);
      // The SELF-mode gate fires BEFORE authorizeRoster — no roster re-auth query is reached.
      expect(mockPrisma.schemeEnrollment.update).not.toHaveBeenCalled();
    });
  });

  // ── Admin edit: consent carry-forward on a PHONE_OTP scheme (HIGH-1) ─────────
  describe('adminEditEnrollment consent carry-forward', () => {
    const otpEditScheme = () =>
      makeScheme({
        enrollmentForm: {
          version: 1, campaignType: 'MIXED',
          formSchema: {
            captureGpsOnSubmit: false, requireOtp: false,
            fields: [{ id: 'ph', type: 'PHONE_OTP', label: 'Phone', required: true, otpRequired: true, order: 0 }],
          },
        },
      });

    it('reuses the ORIGINALLY-verified phone (no fresh OTP) and ignores a client-substituted number', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(otpEditScheme());
      mockPrisma.schemeEnrollment.findFirst.mockResolvedValue({
        id: 'enr1', schemeId: 's1', status: 'SUBMITTED', enrollmentMode: 'SELF', currentVersion: 1,
        formValues: { ph: '9812300099' }, // the phone OTP-verified at original capture
        schemeOutlet: { id: 'ro1', schemeId: 's1', matchedPartnerId: 'cp1', matchedOutletId: 'o1' },
      });
      mockPrisma.otpCode.findFirst.mockResolvedValue(null); // NO fresh OTP on file
      mockPrisma.schemeEnrollment.findUnique.mockResolvedValue({ id: 'enr1', currentVersion: 1, schemeId: 's1', schemeOutletId: 'ro1' });
      mockPrisma.schemeEnrollment.update.mockResolvedValue({ id: 'enr1', schemeId: 's1', schemeOutletId: 'ro1', currentVersion: 2 });
      mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub2', version: 2 });

      // Admin edits with a DIFFERENT number typed into the field — it must be discarded.
      const res = await service.adminEditEnrollment(adminUser, 's1', 'enr1', { formValues: { ph: '8000000000' } });
      expect(res.enrollment.currentVersion).toBe(2);
      const updData = mockPrisma.schemeEnrollment.update.mock.calls[0][0].data;
      expect((updData.formValues as Record<string, unknown>).ph).toBe('9812300099'); // carried, not 8000000000
      // Carry-forward must NOT consult a fresh OTP — the edit succeeds without one.
      expect(mockPrisma.otpCode.findFirst).not.toHaveBeenCalled();
    });
  });

  // ── Admin list gate ────────────────────────────────────────────────────────
  it('forbids a non-admin from the admin enrollments list', async () => {
    await expect(service.adminListEnrollments(partnerUser, 's1', {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('forbids a SALES role from the admin enrollments list (read is admin-only)', async () => {
    await expect(service.adminListEnrollments(salesUser, 's1', {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('adminListEnrollments scopes the roster where with deletedAt: null (removed rows excluded)', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
    mockPrisma.schemeOutlet.findMany.mockResolvedValue([]);
    mockPrisma.schemeOutlet.count.mockResolvedValue(0);
    await service.adminListEnrollments(adminUser, 's1', {});
    const where = mockPrisma.schemeOutlet.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ schemeId: 's1', clientId: 'deoleo', deletedAt: null });
  });

  // ── IST date-boundary bug: the roster date filter must treat a date-only bound as a
  //    FULL INCLUSIVE IST day (was: raw `new Date(to)` = 00:00 UTC = 05:30 IST, which
  //    truncated the last IST day and dropped late-evening-IST enrollments). ──────────
  it('adminListEnrollments: a date-only `to` filters on the INCLUSIVE end of the IST day (not raw new Date(to))', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
    mockPrisma.schemeOutlet.findMany.mockResolvedValue([]);
    mockPrisma.schemeOutlet.count.mockResolvedValue(0);

    const to = '2026-08-31'; // date-only, as a FE <input type="date"> emits
    const from = '2026-08-01';
    await service.adminListEnrollments(adminUser, 's1', { from, to } as any);

    const where = mockPrisma.schemeOutlet.findMany.mock.calls[0][0].where;
    const enrolledAt = where.enrollment.is.enrolledAt;

    // The `to` bound is the LAST instant of the IST day (23:59:59.999 IST), NOT raw 00:00 UTC.
    expect(enrolledAt.lte).toEqual(endOfIstDay(new Date(to)));
    expect(enrolledAt.lte.getTime()).not.toBe(new Date(to).getTime());
    // The `from` bound is the START of the IST day (00:00 IST), not raw 00:00 UTC.
    expect(enrolledAt.gte).toEqual(startOfIstDay(new Date(from)));

    // An enrollment at 23:00 IST on `to` (= 17:30 UTC) — previously DROPPED because it fell
    // after the old 05:30-IST cutoff — is now within [gte, lte].
    const at2300Ist = new Date('2026-08-31T17:30:00.000Z');
    expect(at2300Ist.getTime()).toBeLessThanOrEqual(enrolledAt.lte.getTime());
    expect(at2300Ist.getTime()).toBeGreaterThanOrEqual(enrolledAt.gte.getTime());
    // Under the OLD (buggy) bound this same enrollment would have been excluded.
    expect(at2300Ist.getTime()).toBeGreaterThan(new Date(to).getTime());
  });

  it('adminListEnrollments: no date bounds → no enrolledAt filter is applied', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
    mockPrisma.schemeOutlet.findMany.mockResolvedValue([]);
    mockPrisma.schemeOutlet.count.mockResolvedValue(0);
    await service.adminListEnrollments(adminUser, 's1', {});
    const where = mockPrisma.schemeOutlet.findMany.mock.calls[0][0].where;
    // No status/date filter → no enrollment relation constraint at all.
    expect(where.enrollment).toBeUndefined();
  });

  // ── D26: tenant CLIENT_ADMIN read-only access is ALLOWED but HARD-SCOPED to own tenant ──
  it('ALLOWS a tenant CLIENT_ADMIN to list — and pins the scheme lookup to their own clientId', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme());
    mockPrisma.schemeOutlet.findMany.mockResolvedValue([]);
    mockPrisma.schemeOutlet.count.mockResolvedValue(0);
    await expect(service.adminListEnrollments(tenantAdminUser, 's1', {})).resolves.toBeDefined();
    // The scheme (hence the whole roster) is loaded ONLY within the caller's tenant.
    expect(mockPrisma.scheme.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 's1', clientId: 'deoleo' }) }),
    );
  });

  it('cross-tenant isolation: a CLIENT_ADMIN requesting a scheme outside their tenant → NotFound (list)', async () => {
    // loadScheme applies { clientId: 'deoleo' }; a foreign scheme does not match → null → NotFound.
    mockPrisma.scheme.findFirst.mockResolvedValue(null);
    await expect(service.adminListEnrollments(tenantAdminUser, 'foreign-scheme', {})).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cross-tenant isolation: a CLIENT_ADMIN requesting a foreign scheme detail → NotFound (detail)', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(null);
    await expect(service.adminGetEnrollment(tenantAdminUser, 'foreign-scheme', 'enr1')).rejects.toBeInstanceOf(NotFoundException);
    // The detail lookup never runs once the tenant-scoped scheme fails to load.
    expect(mockPrisma.schemeEnrollment.findFirst).not.toHaveBeenCalled();
  });

  it('forbids a SALES / partner role from the enrollment DETAIL (read is admin-only)', async () => {
    await expect(service.adminGetEnrollment(salesUser, 's1', 'enr1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.adminGetEnrollment(partnerUser, 's1', 'enr1')).rejects.toBeInstanceOf(ForbiddenException);
  });

  // ── getEligibleSchemes: mySchemeOutletId (frozen roster vs live-rule) ───────
  describe('getEligibleSchemes → mySchemeOutletId', () => {
    it('returns the matched roster-row id for a frozen/EXCEL scheme, null for a live-rule scheme', async () => {
      mockPrisma.scheme.findMany.mockResolvedValue([
        makeScheme({ id: 'sFrozen', audienceConfig: { mode: 'EXCEL', selfEnrollAllowed: true, frozen: true } }),
        makeScheme({ id: 'sLive', audienceConfig: { mode: 'FILTER', selfEnrollAllowed: true, frozen: false } }),
      ]);
      mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({ id: 'cp1', groupId: null }); // resolveActivePartnerId
      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null },
      ]);
      // Frozen scheme → a materialized roster row exists for this partner.
      mockPrisma.schemeOutlet.findFirst.mockResolvedValueOnce({ id: 'roFROZEN' });

      const res = await service.getEligibleSchemes(partnerUser);
      const byId = Object.fromEntries(res.schemes.map((s) => [s.id, s]));
      expect(byId['sFrozen'].mySchemeOutletId).toBe('roFROZEN');
      expect(byId['sLive'].mySchemeOutletId).toBeNull(); // live-rule → server lazy-creates on enroll
    });
  });

  // ── getSalesEligibleSchemes ────────────────────────────────────────────────
  describe('getSalesEligibleSchemes', () => {
    it('returns active in-window schemes for a rep', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' }); // requireCallerSalesUser
      mockPrisma.scheme.findMany.mockResolvedValue([
        { id: 's1', clientId: 'deoleo', status: 'ACTIVE', startDate: PAST, endDate: FUTURE, enrollmentForm: { campaignType: 'MIXED', version: 2 } },
      ]);

      const res = await service.getSalesEligibleSchemes(salesUser);
      expect(res.schemes).toHaveLength(1);
      expect(res.schemes[0].enrollmentForm).toEqual({ campaignType: 'MIXED', version: 2 });
      // Scoped to the caller tenant, ACTIVE, and the enroll window [startDate,endDate].
      const where = mockPrisma.scheme.findMany.mock.calls[0][0].where;
      expect(where.clientId).toBe('deoleo');
      expect(where.status).toBe('ACTIVE');
      expect(where.deletedAt).toBeNull();
      expect(where.startDate.lte).toBeInstanceOf(Date);
      expect(where.endDate.gte).toBeInstanceOf(Date);
    });

    it('forbids a caller that is not a sales user', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      await expect(service.getSalesEligibleSchemes(salesUser)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('scopes the list: no-audience visible to all; a tagged/EXCEL scheme only when the rep reach has a target', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su-caller', reportingToId: null },
        { id: 'su-child', reportingToId: 'su-caller' },
      ]);
      mockPrisma.scheme.findMany.mockResolvedValue([
        { id: 'sNo', clientId: 'deoleo', status: 'ACTIVE', startDate: PAST, endDate: FUTURE, audienceConfig: null, enrollmentForm: null },
        { id: 'sHit', clientId: 'deoleo', status: 'ACTIVE', startDate: PAST, endDate: FUTURE, audienceConfig: { mode: 'EXCEL', frozen: true }, enrollmentForm: null },
        { id: 'sMiss', clientId: 'deoleo', status: 'ACTIVE', startDate: PAST, endDate: FUTURE, audienceConfig: { mode: 'EXCEL', frozen: true }, enrollmentForm: null },
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1', partnerId: null }]);
      // Only sHit has a roster row reachable by the rep's downline; sMiss has none.
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([{ schemeId: 'sHit' }]);

      const res = await service.getSalesEligibleSchemes(salesUser);
      const ids = res.schemes.map((s) => s.id).sort();
      expect(ids).toEqual(['sHit', 'sNo']); // sMiss hidden
      // The roster scan is scoped by reach (self + downline), bounded to the scoped scheme ids.
      const w = mockPrisma.schemeOutlet.findMany.mock.calls[0][0].where;
      expect(w.schemeId).toEqual({ in: ['sHit', 'sMiss'] });
      expect(w.deletedAt).toBeNull(); // removed roster rows never make a scheme visible
      expect(w.OR[0]).toEqual({ taggedSalesUserId: { in: ['su-caller', 'su-child'] } });
    });

    it('scopes a FILTER live-rule scheme: visible iff a reachable outlet matches the filter', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su-caller', reportingToId: null }]);
      mockPrisma.scheme.findMany.mockResolvedValue([
        { id: 'sNorth', clientId: 'deoleo', status: 'ACTIVE', startDate: PAST, endDate: FUTURE, audienceConfig: { mode: 'FILTER', frozen: false, filter: { zones: ['NORTH'] } }, enrollmentForm: null },
        { id: 'sSouth', clientId: 'deoleo', status: 'ACTIVE', startDate: PAST, endDate: FUTURE, audienceConfig: { mode: 'FILTER', frozen: false, filter: { zones: ['SOUTH'] } }, enrollmentForm: null },
      ]);
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1', partnerId: null }]);
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([]); // no materialized roster rows
      // The rep's one reachable outlet is in NORTH → matches sNorth, not sSouth.
      mockPrisma.outlet.findMany.mockResolvedValue([
        { outletTypeId: 't', programName: null, programCategory: null, zone: 'NORTH', state: null },
      ]);

      const res = await service.getSalesEligibleSchemes(salesUser);
      expect(res.schemes.map((s) => s.id)).toEqual(['sNorth']); // sSouth hidden
    });

    it('open-list returns an end-dated-TODAY scheme late in the IST day (was wrongly closed by the +5:30 skew)', async () => {
      jest.useFakeTimers();
      // 23:00 IST on 2026-08-31 (= 17:30Z). endDate is the date-only "today" (00:00Z),
      // which the old endDate.gte:now prefilter excluded once past 05:30 IST.
      jest.setSystemTime(new Date('2026-08-31T17:30:00.000Z'));
      try {
        mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
        mockPrisma.scheme.findMany.mockResolvedValue([
          {
            id: 'sToday',
            clientId: 'deoleo',
            status: 'ACTIVE',
            startDate: new Date('2026-08-01T00:00:00.000Z'),
            endDate: new Date('2026-08-31T00:00:00.000Z'), // date-only "today"
            audienceConfig: null,
            enrollmentForm: null,
          },
        ]);
        const res = await service.getSalesEligibleSchemes(salesUser);
        expect(res.schemes.map((s) => s.id)).toEqual(['sToday']);
        // The Prisma prefilter is LOOSE (±1 day) so it can never exclude a valid row.
        const where = mockPrisma.scheme.findMany.mock.calls[0][0].where;
        expect(where.endDate.gte.getTime()).toBeLessThan(new Date('2026-08-31T00:00:00.000Z').getTime());
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // ── enrollment window (IST-day inclusive) ──────────────────────────────────
  describe('enrollment window (assertSchemeOpen / isSchemeOpen)', () => {
    // Scheme dates come from a date-only <input type="date"> → stored at 00:00 UTC.
    // The window must be the INCLUSIVE IST calendar-day range [start 00:00 IST, end 23:59:59.999 IST].
    const START = new Date('2026-08-01T00:00:00.000Z'); // date-only "2026-08-01"
    const END = new Date('2026-08-31T00:00:00.000Z'); // date-only "2026-08-31"
    const openScheme = { status: 'ACTIVE', startDate: START, endDate: END };
    const assertOpen = (now: Date) =>
      (service as unknown as { isSchemeOpen: (n: Date, s: unknown) => boolean }).isSchemeOpen(now, openScheme);

    it('OPEN at 23:00 IST on the END date (17:30Z) — was wrongly CLOSED (~05:30 IST cutoff)', () => {
      expect(assertOpen(new Date('2026-08-31T17:30:00.000Z'))).toBe(true);
    });

    it('OPEN at 23:59 IST on the END date (18:29Z) — inclusive to end of the IST day', () => {
      expect(assertOpen(new Date('2026-08-31T18:29:00.000Z'))).toBe(true);
    });

    it('OPEN at 00:30 IST on the START date (2026-07-31T19:00Z) — was wrongly CLOSED pre-05:30', () => {
      // 00:30 IST on 2026-08-01 = 2026-07-31T19:00:00Z.
      expect(assertOpen(new Date('2026-07-31T19:00:00.000Z'))).toBe(true);
    });

    it('CLOSED just before the START IST day (23:59 IST on 2026-07-31 = 18:29Z)', () => {
      expect(assertOpen(new Date('2026-07-31T18:29:00.000Z'))).toBe(false);
    });

    it('CLOSED the day AFTER the END date (00:30 IST on 2026-09-01 = 2026-08-31T19:00Z)', () => {
      expect(assertOpen(new Date('2026-08-31T19:00:00.000Z'))).toBe(false);
    });

    it('assertSchemeOpen throws outside the window and passes inside it', () => {
      jest.useFakeTimers();
      try {
        const call = () =>
          (service as unknown as { assertSchemeOpen: (s: unknown) => void }).assertSchemeOpen(openScheme);
        jest.setSystemTime(new Date('2026-08-31T17:30:00.000Z')); // 23:00 IST end day → open
        expect(call).not.toThrow();
        jest.setSystemTime(new Date('2026-08-31T19:00:00.000Z')); // next IST day → closed
        expect(call).toThrow(BadRequestException);
      } finally {
        jest.useRealTimers();
      }
    });

    it('assertSchemeOpen still rejects a non-ACTIVE scheme regardless of window', () => {
      expect(() =>
        (service as unknown as { assertSchemeOpen: (s: unknown) => void }).assertSchemeOpen({
          status: 'DRAFT',
          startDate: START,
          endDate: END,
        }),
      ).toThrow(BadRequestException);
    });
  });

  // ── getSalesTargets ────────────────────────────────────────────────────────
  describe('getSalesTargets', () => {
    const primeReach = () => {
      // caller → su-caller; downline includes su-child. su-other is out of reach.
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su-caller', reportingToId: null },
        { id: 'su-child', reportingToId: 'su-caller' },
        { id: 'su-other', reportingToId: null },
      ]);
    };

    it('returns tagged-downline + standalone + assignment-reach roster rows and a live-rule outlet, each with status; excludes out-of-reach rows', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(
        makeScheme({ audienceConfig: { mode: 'FILTER', selfEnrollAllowed: true, frozen: false } }),
      );
      primeReach();
      // Reach assignments → outlet o-assigned + partner cp-assigned + subtree outlet o-live.
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outletId: 'o-assigned', partnerId: 'cp-assigned' },
        { outletId: 'o-live', partnerId: null },
      ]);
      // Roster rows (already scoped by reach in the query): a standalone tagged row (NOT_ENROLLED),
      // a matched-by-assignment row (SUBMITTED), a matched-partner row (REJECTED).
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([
        { id: 'ro-standalone', outletRef: 'EXT-1', outletName: 'Kirana', matchedOutletId: null, matchedPartnerId: null, taggedSalesUserId: 'su-child', enrollment: null },
        { id: 'ro-assigned', outletRef: 'o-assigned', outletName: 'Assigned Shop', matchedOutletId: 'o-assigned', matchedPartnerId: null, taggedSalesUserId: null, enrollment: { id: 'enrA', status: 'SUBMITTED', rejectionReason: null, currentVersion: 1 } },
        { id: 'ro-partner', outletRef: 'o-cp', outletName: 'Partner Shop', matchedOutletId: 'o-cp', matchedPartnerId: 'cp-assigned', taggedSalesUserId: null, enrollment: { id: 'enrP', status: 'REJECTED', rejectionReason: 'blurry', currentVersion: 2 } },
      ]);
      // Live-rule candidate outlets (o-live not yet rostered → matches filter).
      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o-live', name: 'Live Outlet', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null },
      ]);

      const res = await service.getSalesTargets(salesUser, 's1', {});
      const byRef = Object.fromEntries(res.targets.map((t) => [t.outletName, t]));

      // Standalone tagged-downline row (D19): standalone=true, matched=false, NOT_ENROLLED.
      expect(byRef['Kirana']).toMatchObject({ schemeOutletId: 'ro-standalone', targetOutletRef: null, standalone: true, matched: false, status: 'NOT_ENROLLED', enrollmentId: null, currentVersion: null });
      // Assignment-reach matched row: SUBMITTED.
      expect(byRef['Assigned Shop']).toMatchObject({ schemeOutletId: 'ro-assigned', matched: true, standalone: false, status: 'SUBMITTED', enrollmentId: 'enrA', currentVersion: 1 });
      // Matched-partner row: REJECTED with a reason.
      expect(byRef['Partner Shop']).toMatchObject({ schemeOutletId: 'ro-partner', status: 'REJECTED', rejectionReason: 'blurry', currentVersion: 2 });
      // Live-rule subtree outlet: schemeOutletId null, targetOutletRef set, NOT_ENROLLED.
      expect(byRef['Live Outlet']).toMatchObject({ schemeOutletId: null, targetOutletRef: 'o-live', matched: true, status: 'NOT_ENROLLED' });

      expect(res.targets).toHaveLength(4);
      expect(res.pagination.total).toBe(4);

      // The roster query is scoped BY reach (never the whole roster): OR includes the reach ids.
      const rosterWhere = mockPrisma.schemeOutlet.findMany.mock.calls[0][0].where;
      expect(rosterWhere.schemeId).toBe('s1');
      expect(rosterWhere.deletedAt).toBeNull(); // removed rows are not reachable targets
      expect(rosterWhere.OR[0]).toEqual({ taggedSalesUserId: { in: ['su-caller', 'su-child'] } });
    });

    it('EXCLUDES admin-PARKED outlets from the rep scheme reach (regression: PARKED must stay fully hidden)', async () => {
      // A PARKED outlet must never surface as an enrollment target. The reach assignment
      // query carries NOT:{outlet:{kycIntent:'PARKED'}} — dropping parked outlets while
      // keeping partner-only assignments (outletId null → relation predicate false → kept).
      mockPrisma.scheme.findFirst.mockResolvedValue(
        makeScheme({ audienceConfig: { mode: 'FILTER', selfEnrollAllowed: true, frozen: false } }),
      );
      primeReach();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([]);
      mockPrisma.outlet.findMany.mockResolvedValue([]);

      await service.getSalesTargets(salesUser, 's1', {});

      const assignWhere = mockPrisma.salesUserAssignment.findMany.mock.calls[0][0].where;
      expect(assignWhere.NOT).toEqual({ outlet: { kycIntent: 'PARKED' } });
    });

    it('surfaces a partner-only-assigned partner\'s filter-matching outlets as live-rule targets (A-MED-1)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(
        makeScheme({ audienceConfig: { mode: 'FILTER', selfEnrollAllowed: true, frozen: false } }),
      );
      primeReach();
      // A PARTNER-ONLY assignment: partnerId set, outletId null → reachOutletIds stays empty,
      // so the partner's outlets only enter the live-rule set via the reachPartnerIds branch.
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([
        { outletId: null, partnerId: 'cp-x' },
      ]);
      // No roster rows materialized for this scheme yet.
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([]);
      // The partner's outlets, loaded via the partnerId branch of the candidate query.
      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o-p1', name: 'Partner Outlet 1', outletTypeId: 't', programName: null, programCategory: null, zone: null, state: null },
      ]);

      const res = await service.getSalesTargets(salesUser, 's1', {});
      const byName = Object.fromEntries(res.targets.map((t) => [t.outletName, t]));
      expect(byName['Partner Outlet 1']).toMatchObject({
        schemeOutletId: null, targetOutletRef: 'o-p1', matched: true, status: 'NOT_ENROLLED',
      });
      expect(res.targets).toHaveLength(1);
      // The candidate-outlet lookup includes the partner-only branch (A-MED-1).
      const outletWhere = mockPrisma.outlet.findMany.mock.calls[0][0].where;
      expect(outletWhere.OR).toContainEqual({ partnerId: { in: ['cp-x'] } });
    });

    it('applies the status filter', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(
        makeScheme({ audienceConfig: { mode: 'EXCEL', selfEnrollAllowed: false, frozen: true } }),
      );
      primeReach();
      mockPrisma.salesUserAssignment.findMany.mockResolvedValue([]);
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([
        { id: 'ro1', outletRef: 'EXT-1', outletName: 'A', matchedOutletId: null, matchedPartnerId: null, taggedSalesUserId: 'su-child', enrollment: { id: 'e1', status: 'SUBMITTED', rejectionReason: null, currentVersion: 1 } },
        { id: 'ro2', outletRef: 'EXT-2', outletName: 'B', matchedOutletId: null, matchedPartnerId: null, taggedSalesUserId: 'su-child', enrollment: null },
      ]);

      const res = await service.getSalesTargets(salesUser, 's1', { status: 'NOT_ENROLLED' });
      expect(res.targets).toHaveLength(1);
      expect(res.targets[0].outletName).toBe('B');
      // Frozen roster → no live-rule outlet lookup.
      expect(mockPrisma.outlet.findMany).not.toHaveBeenCalled();
    });

    it('forbids a caller that is not a sales user', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue(null);
      await expect(service.getSalesTargets(salesUser, 's1', {})).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('throws NotFound for a scheme outside the caller tenant', async () => {
      mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
      mockPrisma.scheme.findFirst.mockResolvedValue(null);
      await expect(service.getSalesTargets(salesUser, 'sX', {})).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ── Cross-tenant read boundary: assumed-vs-unassumed GIFSY (tenant-scope helper) ──
  describe('schemeTenant (cross-tenant scope)', () => {
    // schemeTenant is private; the where-fragment it returns is the whole scoping contract.
    const schemeTenant = (u: JwtPayload): { clientId?: string } =>
      (service as unknown as { schemeTenant(user: JwtPayload): { clientId?: string } }).schemeTenant(u);

    const assumedGifsy: JwtPayload = { sub: 'u-admin', role: 'GIFSY_ADMIN', clientId: 'deoleo', phone: '', name: '', assumed: true };

    it('un-assumed GIFSY → all tenants ({})', () => {
      expect(schemeTenant(adminUser)).toEqual({});
    });

    it('ASSUMED GIFSY → pinned to the assumed clientId', () => {
      expect(schemeTenant(assumedGifsy)).toEqual({ clientId: 'deoleo' });
    });

    it('CLIENT_ADMIN / tenant user → pinned to own clientId', () => {
      expect(schemeTenant(partnerUser)).toEqual({ clientId: 'deoleo' });
      // The read-only tenant admin is a non-platformWide caller → pinned like any tenant user,
      // so their captured-data reads can never cross into another tenant.
      expect(schemeTenant(tenantAdminUser)).toEqual({ clientId: 'deoleo' });
    });
  });

  describe('viewMedia (tenant-from-key) — assumed operator is pinned', () => {
    const assumedGifsy: JwtPayload = { sub: 'u-admin', role: 'GIFSY_ADMIN', clientId: 'deoleo', phone: '', name: '', assumed: true };

    it('404s a cross-tenant key for an ASSUMED operator (no openBoundedObject)', async () => {
      await expect(
        service.viewMedia(assumedGifsy, 'scheme-media/other-tenant/2026-07/a.jpg'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mockStorage.openBoundedObject).not.toHaveBeenCalled();
    });

    it('serves the assumed tenant’s own media to an ASSUMED operator', async () => {
      mockStorage.openBoundedObject.mockResolvedValue({ stream: Readable.from([Buffer.from([0xff, 0xd8, 0xff])]), size: (Buffer.from([0xff, 0xd8, 0xff])).length, contentType: 'image/jpeg' });
      const out = await service.viewMedia(assumedGifsy, 'scheme-media/deoleo/2026-07/a.jpg');
      expect(out.contentType).toBe('image/jpeg');
    });

    it('lets an un-assumed GIFSY read any tenant key (cross-tenant operator)', async () => {
      mockStorage.openBoundedObject.mockResolvedValue({ stream: Readable.from([Buffer.from([0xff, 0xd8, 0xff])]), size: (Buffer.from([0xff, 0xd8, 0xff])).length, contentType: 'image/jpeg' });
      const out = await service.viewMedia(adminUser, 'scheme-media/other-tenant/2026-07/a.jpg');
      expect(out.contentType).toBe('image/jpeg');
    });
  });

  // The Excel viewer page's endpoint (GET /v1/schemes/media/file) — forbidForeignTenant.
  describe('viewMedia for the signed-in viewer page (forbidForeignTenant)', () => {
    const jpeg = () => ({ stream: Readable.from([Buffer.from([0xff, 0xd8, 0xff])]), size: 3, contentType: 'image/jpeg' });

    it('another programme’s key → 403 (the page says "no access"), storage never touched', async () => {
      for (const u of [tenantAdminUser, salesUser, partnerUser]) {
        await expect(
          service.viewMedia(u, 'scheme-media/bajaj/2026-09/a.jpg', { forbidForeignTenant: true }),
        ).rejects.toBeInstanceOf(ForbiddenException);
      }
      expect(mockStorage.openBoundedObject).not.toHaveBeenCalled();
    });

    it('own tenant key → served (image inline; PDF inline as application/pdf)', async () => {
      mockStorage.openBoundedObject.mockResolvedValueOnce(jpeg());
      const img = await service.viewMedia(tenantAdminUser, 'scheme-media/deoleo/2026-09/a.jpg', { forbidForeignTenant: true });
      expect(img).toMatchObject({ contentType: 'image/jpeg', inline: true });
      mockStorage.openBoundedObject.mockResolvedValueOnce({ ...jpeg(), contentType: 'application/pdf' });
      const pdf = await service.viewMedia(tenantAdminUser, 'scheme-media/deoleo/2026-09/gst.pdf', { forbidForeignTenant: true });
      expect(pdf).toMatchObject({ contentType: 'application/pdf', inline: true });
    });

    it('missing object / non-scheme key / path tricks → 404', async () => {
      mockStorage.openBoundedObject.mockResolvedValueOnce(null);
      await expect(service.viewMedia(tenantAdminUser, 'scheme-media/deoleo/2026-09/gone.jpg', { forbidForeignTenant: true })).rejects.toBeInstanceOf(NotFoundException);
      for (const k of ['visibility-media/deoleo/a.jpg', 'scheme-media/deoleo/../bajaj/a.jpg', 'scheme-media//a.jpg', 'scheme-media/deoleo\\a.jpg', '']) {
        await expect(service.viewMedia(tenantAdminUser, k, { forbidForeignTenant: true })).rejects.toBeInstanceOf(NotFoundException);
      }
    });

    it('un-assumed GIFSY reads any tenant (no 403)', async () => {
      mockStorage.openBoundedObject.mockResolvedValueOnce(jpeg());
      const out = await service.viewMedia(adminUser, 'scheme-media/bajaj/2026-09/a.jpg', { forbidForeignTenant: true });
      expect(out.contentType).toBe('image/jpeg');
    });
  });

  // Audit fix (2026-11-21): SALES_* and partner logins see ONLY media of a record in their reach.
  describe('viewMedia — record-level scope for sales + partner logins', () => {
    const KEY = 'scheme-media/deoleo/2026-09/p-shop.jpg';
    const jpeg = () => ({ stream: Readable.from([Buffer.from([0xff, 0xd8, 0xff])]), size: 3, contentType: 'image/jpeg' });
    const holder = (over: Record<string, unknown> = {}) => ({
      schemeOutletId: 'so1', taggedSalesUserId: null, matchedOutletId: null, matchedPartnerId: null, submittedByUserId: null, ...over,
    });
    const team = () => {
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'su-caller' }); // the caller
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'su-caller', reportingToId: null },
        { id: 'su-child', reportingToId: 'su-caller' },
        { id: 'su-other', reportingToId: null },
      ]);
    };
    beforeEach(() => {
      mockPrisma.$queryRaw.mockReset();
      mockPrisma.salesUser.findFirst.mockReset();
      mockPrisma.salesUserAssignment.findFirst.mockReset();
      mockPrisma.channelPartner.findFirst.mockReset();
      mockPrisma.channelPartner.findMany.mockReset();
      mockStorage.openBoundedObject.mockResolvedValue(jpeg());
    });

    it('looks the key up bounded by tenant + upload month (one raw query with the key as a bound value)', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([holder({ submittedByUserId: salesUser.sub })]);
      await service.viewMedia(salesUser, KEY, { forbidForeignTenant: true });
      const q = mockPrisma.$queryRaw.mock.calls[0];
      const sql = (q[0] as string[]).join('?');
      expect(sql).toContain('jsonb_path_exists');
      expect(sql).toContain('"scheme_submissions"');
      expect(q.slice(1)).toEqual(expect.arrayContaining([new Date(Date.UTC(2026, 8, 1)), 'deoleo', KEY]));
    });

    it('SALES: own submission / tagged in downline / submitted by downline / assigned in downline → served', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([holder({ submittedByUserId: salesUser.sub })]);
      await expect(service.viewMedia(salesUser, KEY)).resolves.toMatchObject({ contentType: 'image/jpeg' });

      team();
      mockPrisma.$queryRaw.mockResolvedValueOnce([holder({ taggedSalesUserId: 'su-child' })]);
      await expect(service.viewMedia(salesUser, KEY)).resolves.toMatchObject({ contentType: 'image/jpeg' });

      team();
      mockPrisma.$queryRaw.mockResolvedValueOnce([holder({ submittedByUserId: 'u-child' })]);
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ id: 'su-child' }); // team submitter
      await expect(service.viewMedia(salesUser, KEY)).resolves.toMatchObject({ contentType: 'image/jpeg' });

      team();
      mockPrisma.$queryRaw.mockResolvedValueOnce([holder({ matchedOutletId: 'o1' })]);
      mockPrisma.salesUserAssignment.findFirst.mockResolvedValueOnce({ id: 'a1' });
      await expect(service.viewMedia(salesUser, KEY)).resolves.toMatchObject({ contentType: 'image/jpeg' });
      expect(mockPrisma.salesUserAssignment.findFirst.mock.calls[0][0].where).toMatchObject({
        unassignedAt: null, OR: [{ outletId: 'o1' }],
      });
    });

    it('SALES: a record outside the team, an unheld key, or a caller with no sales profile → 403 on BOTH routes; no bytes read', async () => {
      for (const opts of [{}, { forbidForeignTenant: true }]) {
        team();
        mockPrisma.$queryRaw.mockResolvedValueOnce([holder({ taggedSalesUserId: 'su-other', submittedByUserId: 'u-other', matchedOutletId: 'o9' })]);
        mockPrisma.salesUser.findFirst.mockResolvedValueOnce(null); // submitter not in team
        mockPrisma.salesUserAssignment.findFirst.mockResolvedValueOnce(null);
        await expect(service.viewMedia(salesUser, KEY, opts)).rejects.toBeInstanceOf(ForbiddenException);

        mockPrisma.$queryRaw.mockResolvedValueOnce([]); // no record holds the key
        await expect(service.viewMedia(salesUser, KEY, opts)).rejects.toBeInstanceOf(ForbiddenException);

        mockPrisma.$queryRaw.mockResolvedValueOnce([holder({ taggedSalesUserId: 'su-child' })]);
        mockPrisma.salesUser.findFirst.mockResolvedValueOnce(null); // no SalesUser row for the login
        await expect(service.viewMedia(salesUser, KEY, opts)).rejects.toBeInstanceOf(ForbiddenException);
      }
      expect(mockStorage.openBoundedObject).not.toHaveBeenCalled();
    });

    it('PARTNER: only a record of a partner this login operates (or submitted)', async () => {
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ id: 'cp-own', businessName: 'B', ownerName: 'O', groupId: null, isParent: false, outlets: [] });
      mockPrisma.$queryRaw.mockResolvedValueOnce([holder({ matchedPartnerId: 'cp-own' })]);
      await expect(service.viewMedia(partnerUser, KEY)).resolves.toMatchObject({ contentType: 'image/jpeg' });
      mockPrisma.$queryRaw.mockResolvedValueOnce([holder({ matchedPartnerId: 'cp-someone-else' })]);
      await expect(service.viewMedia(partnerUser, KEY)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('admins are unchanged: CLIENT_ADMIN / GIFSY never run the record lookup', async () => {
      await service.viewMedia(tenantAdminUser, KEY);
      await service.viewMedia(adminUser, KEY);
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('uploadMedia — key extension = sniffed type', () => {
    it('a PDF uploaded as "scan.jpg" is stored as …/scan.pdf; a nameless JPEG as capture.jpg', async () => {
      mockStorage.generateKey.mockImplementation((folder: string, name: string) => `${folder}/2026-11/u-${name}`);
      mockStorage.uploadFile.mockResolvedValue('gs://x');
      const pdf = Buffer.from('%PDF-1.4 test');
      await service.uploadMedia(partnerUser, { buffer: pdf, size: pdf.length, originalname: 'scan.jpg' } as Express.Multer.File);
      expect(mockStorage.generateKey).toHaveBeenLastCalledWith('scheme-media/deoleo', 'scan.pdf');
      const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
      await service.uploadMedia(partnerUser, { buffer: jpg, size: jpg.length, originalname: '' } as Express.Multer.File);
      expect(mockStorage.generateKey.mock.calls.at(-1)?.[1]).toMatch(/^capture\.jpe?g$/);
    });
  });

  describe('adminGetEnrollment media — a legacy scheme-media key under a non-media type is a photo, not a raw value', () => {
    it('lists a pre-2026-09-14 UPI_QR_SCAN image key in media (VPA values stay values)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue({ id: 's1', clientId: 'deoleo', deletedAt: null });
      mockPrisma.schemeEnrollment.findFirst.mockResolvedValue({
        id: 'enr1', formVersion: 1, schemeOutlet: {}, submissions: [],
        formValues: { f_upi: 'scheme-media/deoleo/2026-09/q-upi.jpg', f_upi2: 'shop@upi', f_photo: 'scheme-media/deoleo/2026-09/p.jpg' },
      });
      mockPrisma.schemeEnrollmentFormVersion.findFirst.mockResolvedValue({
        formSchema: { fields: [
          { id: 'f_upi', type: 'UPI_QR_SCAN', label: 'UPI QR', order: 1 },
          { id: 'f_upi2', type: 'UPI_QR_SCAN', label: 'UPI QR 2', order: 2 },
          { id: 'f_photo', type: 'CAMERA', label: 'Photo', order: 3 },
        ] },
      });
      const out = await service.adminGetEnrollment(tenantAdminUser, 's1', 'enr1');
      expect(out.enrollment.media.map((m) => m.fieldId)).toEqual(['f_upi', 'f_photo']);
    });
  });
});

/**
 * Claim-before-compare (2026-11-10): simulate the OtpCode row's atomic conditional increment — the
 * ONLY serialisation point — so N parallel verifies that all READ attempts=0 can be exercised.
 */
function simulateOtpClaims(db: { $queryRaw: jest.Mock; otpCode: { updateMany: jest.Mock } }, maxAttempts = 3) {
  const state = { attempts: 0 };
  // The claim: ONE `UPDATE "otp_codes" … WHERE … "attempts" < $2 RETURNING "attempts"` (values [id, max]).
  db.$queryRaw.mockImplementation(async (q: any) => {
    await new Promise((r) => setImmediate(r)); // interleave the parallel callers
    if (state.attempts < (q.values?.[1] ?? maxAttempts)) { state.attempts++; return [{ attempts: state.attempts }]; }
    return [];
  });
  db.otpCode.updateMany.mockImplementation(async ({ data }: any) => {
    await new Promise((r) => setImmediate(r));
    if (data?.attempts?.decrement) { if (state.attempts > 0) state.attempts--; return { count: 1 }; }
    return { count: 1 };
  });
  return state;
}

/**
 * A one-OtpCode-row fake for updateMany (2026-11-10): honours the claim (attempts < max, unverified),
 * the refund (decrement) and the conditional "mark used" (verifiedAt: null → set once). Interleaves
 * callers so parallel verifies race exactly as they would against the DB's row-level serialisation.
 */
function simulateOtpRow(db: { $queryRaw: jest.Mock; otpCode: { updateMany: jest.Mock } }, maxAttempts = 3) {
  const row = { attempts: 0, verifiedAt: null as Date | null, marks: 0 };
  // The claim: ONE `UPDATE … WHERE id AND verifiedAt IS NULL AND attempts < $max RETURNING attempts`.
  db.$queryRaw.mockImplementation(async (q: any) => {
    await new Promise((r) => setImmediate(r));
    if (row.verifiedAt || !(row.attempts < (q.values?.[1] ?? maxAttempts))) return [];
    row.attempts++;
    return [{ attempts: row.attempts }];
  });
  const updateMany = db.otpCode.updateMany;
  updateMany.mockImplementation(async ({ where, data }: any) => {
    await new Promise((r) => setImmediate(r));
    if (data?.verifiedAt) {
      if (where?.verifiedAt === null && row.verifiedAt) return { count: 0 };
      row.verifiedAt = data.verifiedAt; row.marks++; return { count: 1 };
    }
    if (data?.attempts?.increment) {
      if (row.verifiedAt && where?.verifiedAt === null) return { count: 0 };
      if (row.attempts < (where?.attempts?.lt ?? maxAttempts)) { row.attempts++; return { count: 1 }; }
      return { count: 0 };
    }
    if (data?.attempts?.decrement) { if (row.attempts > 0) row.attempts--; return { count: 1 }; }
    return { count: 1 };
  });
  return row;
}
