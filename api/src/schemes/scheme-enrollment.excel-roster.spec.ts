/**
 * EXCEL-audience roster is a CLOSED set (owner-approved platform-wide fix, 2026-12-01).
 *
 * Before: the audience editor saves EXCEL with frozen:false and resolveRoster only refused
 * lazy rows when `frozen`, so a SELF/SALES caller could POST a targetOutletRef (or a bare SELF
 * enroll) and lazy-create a roster row on ANY EXCEL scheme. Now EXCEL is a fixed roster
 * whatever the flag says: only a live, not-removed uploaded row can enroll; anything else is
 * refused with "This outlet is not on this scheme's list."
 *
 * One refusal test per enrollment entry point (enroll SELF / enroll SALES / OTP send / OTP verify
 * / resubmit / removed target row), the eligible lists (enroll/eligible, sales/eligible,
 * sales-targets) never offer an off-list outlet, an on-list row still enrolls, and FILTER
 * behaviour (live lazy-create + frozen refusal) is unchanged.
 *
 * Run: npx jest src/schemes/scheme-enrollment.excel-roster.spec.ts
 */
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EXCEL_OFF_LIST_MESSAGE, SchemeEnrollmentService } from './scheme-enrollment.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { Msg91Service } from '../notifications/msg91.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';

const DAY = 24 * 60 * 60 * 1000;
const PAST = new Date(Date.now() - 30 * DAY);
const FUTURE = new Date(Date.now() + 30 * DAY);

// The audience editor really saves EXCEL with frozen:false — that is the case the bug lived in.
const EXCEL = { mode: 'EXCEL', selfEnrollAllowed: true, frozen: false };
const FILTER_LIVE = { mode: 'FILTER', selfEnrollAllowed: true, frozen: false, filter: { zones: ['N'], kycApprovedOnly: false } };
const FILTER_FROZEN = { ...FILTER_LIVE, frozen: true };

const makeScheme = (audienceConfig: unknown, over: Record<string, unknown> = {}) => ({
  id: 's1',
  clientId: 'deoleo',
  name: 'Audit',
  status: 'ACTIVE',
  startDate: PAST,
  endDate: FUTURE,
  deletedAt: null,
  audienceConfig,
  metadata: null,
  enrollmentForm: {
    version: 1,
    campaignType: 'MIXED',
    formSchema: { captureGpsOnSubmit: false, requireOtp: false, fields: [{ id: 'f1', type: 'TEXT', label: 'Shop', required: true, order: 0 }] },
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
  $queryRaw: jest.fn(),
};

const partner: JwtPayload = { sub: 'u-partner', role: 'SSS', clientId: 'deoleo', phone: '9990001111', name: '' };
const rep: JwtPayload = { sub: 'u-sales', role: 'SALES_SO', clientId: 'deoleo', phone: '', name: '' };
const OUTLET = { id: 'o1', name: 'Shop', partnerId: 'cp1', outletTypeId: 't', programName: null, programCategory: null, zone: 'N', state: null };
const ON_LIST_ROW = { id: 'ro1', schemeId: 's1', clientId: 'deoleo', outletRef: 'OUT001', outletName: 'Shop', matchedOutletId: 'o1', matchedPartnerId: 'cp1', taggedSalesUserId: 'su-caller', prefillValues: null, deletedAt: null };

let service: SchemeEnrollmentService;

beforeEach(async () => {
  jest.resetAllMocks();
  mockPrisma.$transaction.mockImplementation((cb: (tx: typeof mockPrisma) => unknown) => cb(mockPrisma));
  mockPrisma.channelPartner.findMany.mockResolvedValue([]);
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      SchemeEnrollmentService,
      { provide: PrismaService, useValue: mockPrisma },
      { provide: StorageService, useValue: { generateKey: jest.fn(), uploadFile: jest.fn() } },
      { provide: Msg91Service, useValue: { sendOtp: jest.fn(), sendWhatsappTemplate: jest.fn() } },
    ],
  }).compile();
  service = module.get(SchemeEnrollmentService);
});

/** Assert the call is refused as off-list and that NOTHING was written. */
async function expectOffList(p: Promise<unknown>, Klass: typeof ForbiddenException | typeof NotFoundException = ForbiddenException) {
  await expect(p).rejects.toBeInstanceOf(Klass);
  await expect(p).rejects.toThrow(EXCEL_OFF_LIST_MESSAGE);
  expect(mockPrisma.schemeOutlet.upsert).not.toHaveBeenCalled();
  expect(mockPrisma.schemeEnrollment.create).not.toHaveBeenCalled();
  expect(mockPrisma.schemeSubmission.create).not.toHaveBeenCalled();
  expect(mockPrisma.otpCode.create).not.toHaveBeenCalled();
}

describe('EXCEL roster — every entry point refuses an off-list outlet', () => {
  beforeEach(() => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme(EXCEL));
  });

  it('enroll SELF without a roster row', async () => {
    await expectOffList(service.enroll(partner, 's1', { enrollmentMode: 'SELF', formValues: { f1: 'x' } }));
  });

  it('enroll SELF with a targetOutletRef', async () => {
    await expectOffList(service.enroll(partner, 's1', { enrollmentMode: 'SELF', targetOutletRef: 'o1', formValues: { f1: 'x' } }));
  });

  it('enroll SALES with a targetOutletRef (the reported hole)', async () => {
    await expectOffList(service.enroll(rep, 's1', { enrollmentMode: 'SALES', targetOutletRef: 'o1', formValues: { f1: 'x' } }));
  });

  it('OTP send with a targetOutletRef', async () => {
    await expectOffList(service.sendEnrollOtp(rep, 's1', { enrollmentMode: 'SALES', targetOutletRef: 'o1', mobile: '9876543210' }));
  });

  it('OTP verify with a targetOutletRef', async () => {
    await expectOffList(service.verifyEnrollOtp(rep, 's1', { enrollmentMode: 'SALES', targetOutletRef: 'o1', mobile: '9876543210', otp: '123456' }));
  });

  it('enroll with a targetSchemeOutletId whose row was removed / never existed → 404 with the same plain message', async () => {
    mockPrisma.schemeOutlet.findFirst.mockResolvedValue(null);
    await expectOffList(
      service.enroll(rep, 's1', { enrollmentMode: 'SALES', targetSchemeOutletId: 'ro-gone', formValues: { f1: 'x' } }),
      NotFoundException,
    );
    expect(mockPrisma.schemeOutlet.findFirst.mock.calls[0][0].where).toMatchObject({ schemeId: 's1', clientId: 'deoleo', deletedAt: null });
  });

  it('resubmit on an enrollment whose roster row was removed from the list', async () => {
    mockPrisma.schemeEnrollment.findFirst.mockResolvedValue({
      id: 'enr1', schemeId: 's1', status: 'REJECTED', deletedAt: null, enrollmentMode: 'SELF',
      schemeOutlet: { ...ON_LIST_ROW, deletedAt: new Date() },
    });
    await expectOffList(service.resubmit(partner, 's1', 'enr1', { formValues: { f1: 'x' } }), NotFoundException);
  });

  it('the refusal holds whatever the frozen flag says (frozen:true too)', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme({ ...EXCEL, frozen: true }));
    await expectOffList(service.enroll(rep, 's1', { enrollmentMode: 'SALES', targetOutletRef: 'o1', formValues: { f1: 'x' } }));
  });
});

describe('EXCEL roster — an on-list row still enrolls', () => {
  it('SALES via the uploaded row (targetSchemeOutletId) succeeds', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme(EXCEL));
    mockPrisma.schemeOutlet.findFirst.mockResolvedValue(ON_LIST_ROW);
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
    mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su-caller', reportingToId: null }]);
    mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
    mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enr1', schemeId: 's1', schemeOutletId: 'ro1', currentVersion: 1 });
    mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub1' });
    const res = await service.enroll(rep, 's1', { enrollmentMode: 'SALES', targetSchemeOutletId: 'ro1', formValues: { f1: 'Shop' } });
    expect(res.enrollment.id).toBe('enr1');
    expect(mockPrisma.schemeOutlet.upsert).not.toHaveBeenCalled();
  });
});

describe('EXCEL roster — eligible lists never offer an off-list outlet', () => {
  it('enroll/eligible: an EXCEL scheme is listed only when the partner has a live roster row', async () => {
    mockPrisma.channelPartner.findFirst.mockResolvedValue({ id: 'cp1', groupId: null });
    mockPrisma.scheme.findMany.mockResolvedValue([makeScheme(EXCEL)]);
    mockPrisma.outlet.findMany.mockResolvedValue([OUTLET]);
    mockPrisma.schemeOutlet.findFirst.mockResolvedValue(null); // not on the list
    const res = await service.getEligibleSchemes(partner);
    expect(res.schemes).toEqual([]);
    expect(mockPrisma.schemeOutlet.findFirst.mock.calls[0][0].where).toMatchObject({ schemeId: 's1', deletedAt: null });
  });

  it('sales/eligible: an EXCEL scheme with no reachable roster row is hidden (no live-rule fallback)', async () => {
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
    mockPrisma.scheme.findMany.mockResolvedValue([makeScheme(EXCEL)]);
    mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su-caller', reportingToId: null }]);
    mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1', partnerId: 'cp1' }]);
    mockPrisma.schemeOutlet.findMany.mockResolvedValue([]); // no roster hit
    mockPrisma.outlet.findMany.mockResolvedValue([OUTLET]); // would match a filter — must not matter
    const res = await service.getSalesEligibleSchemes(rep);
    expect(res.schemes).toEqual([]);
  });

  it('sales-targets: an EXCEL scheme offers ONLY roster rows, never live targetOutletRef targets', async () => {
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme(EXCEL));
    mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su-caller', reportingToId: null }]);
    mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ outletId: 'o1', partnerId: 'cp1' }, { outletId: 'o2', partnerId: 'cp2' }]);
    mockPrisma.schemeOutlet.findMany.mockResolvedValue([{ ...ON_LIST_ROW, enrollment: null }]);
    mockPrisma.outlet.findMany.mockResolvedValue([{ ...OUTLET, id: 'o2', partnerId: 'cp2' }]);
    const res = await service.getSalesTargets(rep, 's1');
    expect(res.targets.map((t) => [t.schemeOutletId, t.targetOutletRef])).toEqual([['ro1', null]]);
  });
});

describe('FILTER behaviour is unchanged (regression)', () => {
  it('live FILTER: a matching outlet via targetOutletRef still lazy-creates its roster row and enrolls', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme(FILTER_LIVE));
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
    mockPrisma.outlet.findFirst.mockResolvedValue(OUTLET);
    mockPrisma.salesUserAssignment.findFirst.mockResolvedValue({ id: 'a1', salesUserId: 'su-caller' });
    mockPrisma.schemeOutlet.upsert.mockResolvedValue({ ...ON_LIST_ROW, outletRef: 'o1', deletedAt: null });
    mockPrisma.schemeEnrollment.findUnique.mockResolvedValue(null);
    mockPrisma.schemeEnrollment.create.mockResolvedValue({ id: 'enr1', schemeId: 's1', schemeOutletId: 'ro1', currentVersion: 1 });
    mockPrisma.schemeSubmission.create.mockResolvedValue({ id: 'sub1' });
    const res = await service.enroll(rep, 's1', { enrollmentMode: 'SALES', targetOutletRef: 'o1', formValues: { f1: 'x' } });
    expect(res.enrollment.id).toBe('enr1');
    expect(mockPrisma.schemeOutlet.upsert).toHaveBeenCalledTimes(1);
  });

  it('live FILTER: an outlet outside the filter is still refused with the audience message', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme(FILTER_LIVE));
    mockPrisma.salesUser.findFirst.mockResolvedValue({ id: 'su-caller' });
    mockPrisma.outlet.findFirst.mockResolvedValue({ ...OUTLET, zone: 'S' });
    mockPrisma.salesUserAssignment.findFirst.mockResolvedValue({ id: 'a1', salesUserId: 'su-caller' });
    await expect(
      service.enroll(rep, 's1', { enrollmentMode: 'SALES', targetOutletRef: 'o1', formValues: { f1: 'x' } }),
    ).rejects.toThrow('This outlet is not in the scheme audience.');
  });

  it('frozen FILTER: lazy enroll still refused with the SAME 400 as before', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme(FILTER_FROZEN));
    const p = service.enroll(rep, 's1', { enrollmentMode: 'SALES', targetOutletRef: 'o1', formValues: { f1: 'x' } });
    await expect(p).rejects.toBeInstanceOf(BadRequestException);
    await expect(p).rejects.toThrow('This scheme has a fixed roster; targetSchemeOutletId is required.');
  });

  it('frozen FILTER: a removed target row keeps its old 404 message', async () => {
    mockPrisma.scheme.findFirst.mockResolvedValue(makeScheme(FILTER_FROZEN));
    mockPrisma.schemeOutlet.findFirst.mockResolvedValue(null);
    await expect(
      service.enroll(rep, 's1', { enrollmentMode: 'SALES', targetSchemeOutletId: 'ro-gone', formValues: { f1: 'x' } }),
    ).rejects.toThrow('Roster row not found for this scheme.');
  });
});
