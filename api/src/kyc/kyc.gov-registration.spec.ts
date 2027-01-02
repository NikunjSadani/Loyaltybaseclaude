// KYC — Government Registration Document (per-tenant flag `kycGovRegistrationDoc`), Lane B.
// Spec: platform/docs/plans/KYC-GOV-REGISTRATION-DESIGN.md §5, §6.1–6.3, §6.5–6.7, §8.4, §11.1.
// Run: npx jest src/kyc/kyc.gov-registration.spec.ts

import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { KycService, GOV_REG_NOT_ENABLED_MESSAGE, GOV_REG_NON_GST_ONLY_MESSAGE } from './kyc.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SalesNotificationsService } from '../notifications/sales-notifications.service';
import { Msg91Service } from '../notifications/msg91.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { TenantService } from '../tenant/tenant.service';
import { StorageService } from '../storage/storage.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { KYC_FIELD_KEYS } from './kyc-verification.helper';
import { SalesService } from '../sales/sales.service';
import { VisibilityGuideService } from '../visibility/visibility-guide.service';

jest.mock('../common/reward-account.helper', () => ({
  ensureOutletAccount: jest.fn().mockResolvedValue('acc-x'),
}));

// ─── Mocks ────────────────────────────────────────────────────────────────────
const mockTx = {
  kycSubmission: { update: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
  kycVerificationItem: { upsert: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), createMany: jest.fn() },
  kycStatusHistory: { create: jest.fn() },
  kycDocument: { create: jest.fn(), findMany: jest.fn() },
  auditLog: { create: jest.fn() },
  autoInvoice: { count: jest.fn() },
  user: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
  channelPartner: {
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
  },
  userSession: { updateMany: jest.fn() },
  wallet: { findFirst: jest.fn(), create: jest.fn() },
  heldOpeningBalance: { findMany: jest.fn() },
  outlet: { update: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
  $executeRaw: jest.fn(),
  $queryRaw: jest.fn(),
};

const mockPrisma = {
  client: { findUnique: jest.fn(), findMany: jest.fn() },
  auditLog: { create: jest.fn() },
  channelPartner: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), count: jest.fn() },
  user: { findMany: jest.fn() },
  kycSubmission: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  kycStatusHistory: { create: jest.fn(), findMany: jest.fn() },
  kycDocument: { create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
  kycVerificationItem: { upsert: jest.fn() },
  outlet: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), findMany: jest.fn(), count: jest.fn() },
  outletTypeClientConfig: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
  salesUser: { findFirst: jest.fn(), findMany: jest.fn() },
  salesUserAssignment: { findFirst: jest.fn(), findMany: jest.fn() },
  $transaction: jest.fn(async (cb: (tx: typeof mockTx) => unknown) => cb(mockTx)),
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
};

let mockKycGstinRequired = false;
const mockTenantSettings = {
  getOtpTemplateId: jest.fn(async () => undefined),
  getEffectiveSettings: jest.fn(async () => ({
    salesApp: { upiEnabled: false, upiManualEntry: false },
    uniquenessPolicy: { gst: true, phone: true, bank: false, upi: false },
    kycGstinRequired: mockKycGstinRequired,
  })),
  getKycGstinRequiredUncached: jest.fn(async () => mockKycGstinRequired),
};
const mockTenant = { resolveClient: jest.fn() };
const mockStorage = {
  publicUrl: jest.fn((k: string) => `https://storage.googleapis.com/bucket/${k}`),
  getSignedUrl: jest.fn(async (k: string) => `signed:${k}`),
  downloadAsDataUrl: jest.fn(),
  openBoundedObject: jest.fn(),
  generateKey: jest.fn(),
  uploadFile: jest.fn(),
  deleteFile: jest.fn(),
};

const isr: JwtPayload = { sub: 'isr1', role: 'SALES_ISR', clientId: 'bajaj', phone: '', name: 'Isha' };
const so: JwtPayload = { sub: 'so1', role: 'SALES_SO', clientId: 'bajaj', phone: '', name: 'Sohan' };
const gifsy: JwtPayload = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'bajaj', phone: '', name: '' };
const mis: JwtPayload = { sub: 'mis1', role: 'MIS_USER', clientId: 'bajaj', phone: '', name: '' };

const TREE = [
  { id: 'so1-su', userId: 'so1', reportingToId: null, isActive: true, deletedAt: null },
  { id: 'isr1-su', userId: 'isr1', reportingToId: 'so1-su', isActive: true, deletedAt: null },
];

const ON = { requireLocation: false, kycGovRegistrationDoc: true };
const OFF = { requireLocation: false };
const setFlag = (features: Record<string, unknown>) => {
  mockPrisma.client.findUnique.mockResolvedValue({ features });
  mockTenant.resolveClient.mockResolvedValue({ features: { soDeclarationKyc: true, ...features } });
  mockPrisma.client.findMany.mockImplementation(async (args?: { where?: { id?: { in?: string[] } } }) => {
    const ids = args?.where?.id?.in ?? ['bajaj'];
    return ids.map((id) => ({ id, features }));
  });
};

const GSTIN = '27ABCDE1234F1Z5'; // PAN inside = ABCDE1234F
const KEY = (n: string) => `kyc/bajaj/2026-11/${n}.pdf`;

const baseDto = {
  outletId: 'outlet-1',
  partnerName: 'Kumar Store',
  mobile: '9820100001',
  address: '12 SV Road',
  city: 'Mumbai',
  state: 'Maharashtra',
  pincode: '400058',
  paymentMode: 'bank' as const,
  bankName: 'HDFC',
  accountNumber: '50100123',
  ifscCode: 'HDFC0001234',
};

/** Brand-new outlet (no partner) create path. */
const primeNew = (outlet: Record<string, unknown> = {}) => {
  mockPrisma.outlet.findFirst.mockResolvedValueOnce({
    id: 'outlet-1',
    clientId: 'bajaj',
    partnerId: null,
    parentId: null,
    outletCode: 'OUT-1',
    outletType: { code: 'SSS' },
    requiredPaymentType: 'BANK',
    reKycFlags: null,
    ...outlet,
  });
  mockPrisma.channelPartner.findFirst.mockResolvedValue(null);
  mockPrisma.salesUser.findFirst.mockResolvedValue(null);
  mockTx.user.findFirst.mockResolvedValueOnce(null);
  mockTx.user.create.mockResolvedValueOnce({ id: 'owner-1' });
  mockTx.channelPartner.create.mockResolvedValueOnce({ id: 'cp-new' });
  mockTx.outlet.update.mockResolvedValueOnce({});
  mockTx.kycSubmission.findFirst.mockResolvedValueOnce(null);
  mockTx.kycSubmission.create.mockResolvedValueOnce({ id: 'sub-1' });
  mockTx.kycDocument.create.mockResolvedValue({});
  mockPrisma.kycStatusHistory.create.mockResolvedValue({});
  mockPrisma.kycDocument.create.mockResolvedValue({});
};

/** Re-KYC of an approved outlet (partner cp-1). `priorDocs` = the latest submission's documents. */
const primeReKyc = (opts: {
  flags: Record<string, boolean> | null;
  priorDocs: Array<{ documentType: string; metadata?: unknown; createdAt?: Date; fileKey?: string }>;
  stored?: Record<string, unknown>;
  parentId?: string | null;
}) => {
  mockPrisma.outlet.findFirst.mockResolvedValueOnce({
    id: 'outlet-1',
    clientId: 'bajaj',
    partnerId: 'cp-1',
    parentId: opts.parentId ?? null,
    outletCode: 'OUT-1',
    addressLine1: baseDto.address,
    city: baseDto.city,
    state: baseDto.state,
    pincode: baseDto.pincode,
    outletType: { code: 'SSS' },
    requiredPaymentType: 'BANK',
    reKycFlags: opts.flags,
  });
  const stored = {
    ownerName: baseDto.partnerName,
    phone: baseDto.mobile,
    gstNumber: GSTIN,
    panNumber: 'ABCDE1234F',
    bankName: baseDto.bankName,
    bankAccountHolder: null,
    bankAccountNumber: baseDto.accountNumber,
    ifscCode: baseDto.ifscCode,
    upiId: null,
    upiCaptureMethod: null,
    ...(opts.stored ?? {}),
  };
  mockPrisma.channelPartner.findUnique.mockResolvedValue(stored);
  mockPrisma.channelPartner.findFirst.mockResolvedValue(null);
  mockPrisma.salesUser.findFirst.mockResolvedValue(null);
  const prior = {
    id: 'sub-prior',
    documents: opts.priorDocs.map((d, i) => ({
      id: `d${i}`,
      documentType: d.documentType,
      metadata: d.metadata ?? null,
      createdAt: d.createdAt ?? new Date('2026-10-01T00:00:00Z'),
      fileUrl: `https://storage.googleapis.com/bucket/${d.fileKey ?? KEY(`prior-${i}`)}`,
      fileKey: d.fileKey ?? KEY(`prior-${i}`),
      fileName: null,
      mimeType: null,
      fileSizeBytes: null,
    })),
  };
  mockPrisma.kycSubmission.findFirst.mockResolvedValue(prior);
  mockTx.kycSubmission.findFirst.mockResolvedValueOnce(null);
  mockTx.kycSubmission.create.mockResolvedValueOnce({ id: 'sub-2' });
  mockTx.kycDocument.create.mockResolvedValue({});
  mockPrisma.kycStatusHistory.create.mockResolvedValue({});
  mockPrisma.kycDocument.create.mockResolvedValue({});
};

const regDoc = (type: string, n = 'reg') => ({ type, fileKey: KEY(n) });
const createdPartner = () => mockTx.channelPartner.create.mock.calls[0][0].data;
const txDocCalls = () => mockTx.kycDocument.create.mock.calls.map((c) => c[0].data);
const postTxDocCalls = () => mockPrisma.kycDocument.create.mock.calls.map((c) => c[0].data);
const stagedProposal = () => mockTx.kycSubmission.create.mock.calls[0][0].data.proposedPartner as Record<string, unknown>;

describe('KycService — Government Registration Document (Lane B)', () => {
  let service: KycService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockKycGstinRequired = false;
    for (const table of Object.values(mockTx)) {
      if (typeof table === 'function') {
        (table as jest.Mock).mockReset();
        continue;
      }
      for (const fn of Object.values(table)) (fn as jest.Mock).mockReset();
    }
    for (const [k, v] of Object.entries(mockPrisma)) {
      if (k === '$transaction') continue;
      if (typeof v === 'function') {
        (v as jest.Mock).mockReset();
        continue;
      }
      for (const fn of Object.values(v as Record<string, jest.Mock>)) fn.mockReset();
    }
    mockTenant.resolveClient.mockReset();
    mockTx.channelPartner.findFirst.mockResolvedValue(null);
    mockTx.channelPartner.findMany.mockResolvedValue([]);
    mockTx.outlet.findMany.mockResolvedValue([]);
    mockTx.outlet.findFirst.mockResolvedValue(null);
    mockTx.heldOpeningBalance.findMany.mockResolvedValue([]);
    mockTx.channelPartner.findUniqueOrThrow.mockResolvedValue({ clientId: 'bajaj' });
    mockTx.$queryRaw.mockResolvedValue([]); // registration-number holder: none
    mockPrisma.outlet.findMany.mockResolvedValue([]);
    mockPrisma.outletTypeClientConfig.findMany.mockResolvedValue([]);
    mockPrisma.salesUser.findMany.mockResolvedValue(TREE);
    mockPrisma.salesUserAssignment.findMany.mockResolvedValue([{ salesUserId: 'so1-su' }, { salesUserId: 'isr1-su' }]);
    setFlag(ON);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        KycService,
        { provide: PrismaService, useValue: mockPrisma },
        {
          provide: NotificationsService,
          useValue: {
            enqueue: jest.fn().mockResolvedValue({ id: 'n1' }),
            writeInApp: jest.fn().mockResolvedValue({ id: 'n1' }),
            notifyUser: jest.fn().mockResolvedValue(undefined),
            notifyUserWithChannels: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: SalesNotificationsService,
          useValue: {
            outletsAssigned: jest.fn().mockResolvedValue(undefined),
            kycSubmittedForApproval: jest.fn().mockResolvedValue(undefined),
            kycBounced: jest.fn().mockResolvedValue(undefined),
            targetsUploaded: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: Msg91Service,
          useValue: { sendOtp: jest.fn().mockResolvedValue(undefined), sendWhatsappTemplate: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: TenantSettingsService, useValue: mockTenantSettings },
        { provide: TenantService, useValue: mockTenant },
        { provide: StorageService, useValue: mockStorage },
        { provide: JwtService, useValue: { sign: jest.fn(() => 't'), verify: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn(() => 'secret') } },
      ],
    }).compile();
    service = module.get(KycService);
  });

  // ─── §5.1 Flag OFF ──────────────────────────────────────────────────────────
  describe('flag OFF (every tenant incl. Deoleo) — unchanged', () => {
    beforeEach(() => setFlag(OFF));

    it('refuses a body carrying govRegistration before any write', async () => {
      primeNew();
      await expect(
        service.create(isr, { ...baseDto, govRegistration: { type: 'GST_CERTIFICATE' } } as never),
      ).rejects.toThrow(GOV_REG_NOT_ENABLED_MESSAGE);
      expect(mockTx.channelPartner.create).not.toHaveBeenCalled();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('refuses any GOVREG_* document', async () => {
      primeNew();
      await expect(
        service.create(isr, { ...baseDto, documents: [regDoc('GOVREG_FSSAI_LICENSE')] } as never),
      ).rejects.toThrow(GOV_REG_NOT_ENABLED_MESSAGE);
    });

    it('creates a GST-certificate KYC exactly as today (doc post-tx, no metadata, kycGstinRequired still applies)', async () => {
      primeNew();
      await service.create(isr, { ...baseDto, documents: [regDoc('GST_CERTIFICATE')] } as never);
      expect(mockTx.kycDocument.create).not.toHaveBeenCalled();
      expect(postTxDocCalls()).toHaveLength(1);
      expect(postTxDocCalls()[0]).not.toHaveProperty('metadata');
      expect(createdPartner().gstRegistrationType).toBeUndefined();
      // OFF → kycGstinRequired is the rule (decision 9)
      mockKycGstinRequired = true;
      primeNew();
      await expect(service.create(isr, { ...baseDto, documents: [regDoc('GST_CERTIFICATE')] } as never)).rejects.toThrow(
        /GSTIN is required/,
      );
      // ...and a blank PAN is still accepted when OFF (PAN not compulsory)
      mockKycGstinRequired = false;
      primeNew();
      await expect(service.create(isr, { ...baseDto } as never)).resolves.toMatchObject({ submissionId: 'sub-1' });
    });
  });

  // ─── §5.2 STANDARD, flag ON ─────────────────────────────────────────────────
  describe('flag ON — STANDARD create', () => {
    it.each([
      ['GOVREG_FSSAI_LICENSE', '12345678901234', '12345678901234'],
      ['GOVREG_UDYAM_CERTIFICATE', ' udyam-mh-12-0001234 ', 'UDYAM-MH-12-0001234'],
      ['GOVREG_TRADE_LICENSE', 'tl/2024/  99', 'TL/2024/ 99'],
      ['GOVREG_SHOP_ESTABLISHMENT', 'se-778', 'SE-778'],
    ])('%s happy path: doc created IN the tx with the normalized number; UNREGISTERED default', async (type, raw, norm) => {
      primeNew();
      await service.create(isr, {
        ...baseDto,
        panNumber: 'abcde1234f',
        govRegistration: { type, number: raw },
        documents: [regDoc(type)],
      } as never);
      expect(txDocCalls()).toHaveLength(1);
      expect(txDocCalls()[0]).toMatchObject({
        kycSubmissionId: 'sub-1',
        documentType: type,
        fileKey: KEY('reg'),
        metadata: { govRegistrationNumber: norm },
      });
      expect(txDocCalls()[0].metadata).not.toHaveProperty('govRegistrationName');
      // the post-tx loop skips the registration doc (no duplicate row)
      expect(postTxDocCalls().filter((d) => d.documentType === type)).toHaveLength(0);
      expect(createdPartner().gstRegistrationType).toBe('UNREGISTERED');
      expect(createdPartner().panNumber).toBe('ABCDE1234F');
      // uniqueness: the advisory lock key + the holder query ran in the tx
      const lockSql = mockTx.$executeRaw.mock.calls.map((c) => (c[0] as string[]).join('?'));
      expect(lockSql.some((s) => s.includes('pg_advisory_xact_lock(hashtextextended('))).toBe(true);
      expect(mockTx.$executeRaw.mock.calls.some((c) => c.includes(`GOVREG|bajaj|${type}|${norm}`))).toBe(true);
    });

    it('Others: name required; number optional; name stored trimmed', async () => {
      primeNew();
      await expect(
        service.create(isr, {
          ...baseDto,
          panNumber: 'ABCDE1234F',
          govRegistration: { type: 'GOVREG_OTHER' },
          documents: [regDoc('GOVREG_OTHER')],
        } as never),
      ).rejects.toThrow('Document name is required (2–80 characters).');
      primeNew();
      await service.create(isr, {
        ...baseDto,
        panNumber: 'ABCDE1234F',
        govRegistration: { type: 'GOVREG_OTHER', name: '  Drug Licence  ' },
        documents: [regDoc('GOVREG_OTHER')],
      } as never);
      expect(txDocCalls()[0].metadata).toEqual({ govRegistrationName: 'Drug Licence' });
      // no number → no uniqueness lock for a registration number
      expect(mockTx.$executeRaw.mock.calls.some((c) => String(c.slice(1)).includes('GOVREG|'))).toBe(false);
    });

    it('GST Certificate happy path: GSTIN required, blank PAN derived from the GSTIN, no metadata', async () => {
      primeNew();
      await service.create(isr, {
        ...baseDto,
        gstNumber: GSTIN,
        govRegistration: { type: 'GST_CERTIFICATE', number: 'ignored', name: 'ignored' },
        documents: [regDoc('GST_CERTIFICATE')],
      } as never);
      expect(createdPartner().gstNumber).toBe(GSTIN);
      expect(createdPartner().panNumber).toBe('ABCDE1234F');
      expect(txDocCalls()[0]).toMatchObject({ documentType: 'GST_CERTIFICATE' });
      expect(txDocCalls()[0]).not.toHaveProperty('metadata');
      expect(createdPartner().gstRegistrationType).toBeUndefined();
    });

    const reject = async (dto: Record<string, unknown>, msg: string | RegExp) => {
      primeNew();
      await expect(service.create(isr, { ...baseDto, ...dto } as never)).rejects.toThrow(msg);
      expect(mockTx.channelPartner.create).not.toHaveBeenCalled();
      expect(mockTx.kycDocument.create).not.toHaveBeenCalled();
    };

    it.each([['1234567890123'], ['123456789012345'], ['1234567890123A']])('FSSAI %s → 400', async (n) => {
      await reject(
        { panNumber: 'ABCDE1234F', govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: n }, documents: [regDoc('GOVREG_FSSAI_LICENSE')] },
        'FSSAI License number must be exactly 14 digits.',
      );
    });

    it('Udyam bad pattern → 400', async () => {
      await reject(
        { panNumber: 'ABCDE1234F', govRegistration: { type: 'GOVREG_UDYAM_CERTIFICATE', number: 'UDYAM-MH-1-0001234' }, documents: [regDoc('GOVREG_UDYAM_CERTIFICATE')] },
        'Udyam number must look like UDYAM-XX-00-0000000.',
      );
    });

    it('Trade License 51 chars / blank → 400', async () => {
      await reject(
        { panNumber: 'ABCDE1234F', govRegistration: { type: 'GOVREG_TRADE_LICENSE', number: 'X'.repeat(51) }, documents: [regDoc('GOVREG_TRADE_LICENSE')] },
        'Trade License number is required (up to 50 characters).',
      );
      await reject(
        { panNumber: 'ABCDE1234F', govRegistration: { type: 'GOVREG_SHOP_ESTABLISHMENT', number: '  ' }, documents: [regDoc('GOVREG_SHOP_ESTABLISHMENT')] },
        'Shop & Establishment number is required (up to 50 characters).',
      );
    });

    it('missing choice / missing upload / mismatched / two registration docs → 400', async () => {
      await reject({ panNumber: 'ABCDE1234F', documents: [regDoc('GOVREG_FSSAI_LICENSE')] }, 'Choose the Government Registration Document type.');
      await reject(
        { panNumber: 'ABCDE1234F', govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' } },
        'Upload the Government Registration Document (FSSAI License).',
      );
      await reject(
        { panNumber: 'ABCDE1234F', govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' }, documents: [regDoc('GOVREG_TRADE_LICENSE')] },
        'The uploaded document does not match the selected type (FSSAI License).',
      );
      await reject(
        {
          panNumber: 'ABCDE1234F',
          govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
          documents: [regDoc('GOVREG_FSSAI_LICENSE', 'a'), regDoc('GST_CERTIFICATE', 'b')],
        },
        'Only one Government Registration Document can be uploaded.',
      );
    });

    it('non-GST type with a GSTIN → 400', async () => {
      await reject(
        { gstNumber: GSTIN, panNumber: 'ABCDE1234F', govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' }, documents: [regDoc('GOVREG_FSSAI_LICENSE')] },
        'GST number is only for a GST Certificate — clear it or choose GST Certificate.',
      );
    });

    it('GST: PAN ≠ the PAN inside the GSTIN → 400; GSTIN missing → 400', async () => {
      await reject(
        { gstNumber: GSTIN, panNumber: 'ZZZZZ9999Z', govRegistration: { type: 'GST_CERTIFICATE' }, documents: [regDoc('GST_CERTIFICATE')] },
        'PAN must match the PAN inside the GSTIN (ABCDE1234F).',
      );
      await reject(
        { govRegistration: { type: 'GST_CERTIFICATE' }, documents: [regDoc('GST_CERTIFICATE')] },
        'A GSTIN is required to submit KYC for this outlet.',
      );
    });

    it('PAN missing / malformed → 400 for a non-GST document', async () => {
      const fssai = { govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' }, documents: [regDoc('GOVREG_FSSAI_LICENSE')] };
      await reject(fssai, 'PAN is required.');
      await reject({ ...fssai, panNumber: 'ABCD1234F' }, 'PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F).');
    });

    it('kycGstinRequired=true is IGNORED when ON — an FSSAI KYC is accepted (decision 9)', async () => {
      mockKycGstinRequired = true;
      primeNew();
      await expect(
        service.create(isr, {
          ...baseDto,
          panNumber: 'ABCDE1234F',
          govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
          documents: [regDoc('GOVREG_FSSAI_LICENSE')],
        } as never),
      ).resolves.toMatchObject({ submissionId: 'sub-1' });
      expect(mockTenantSettings.getKycGstinRequiredUncached).not.toHaveBeenCalled();
    });

    it('refuses a foreign-tenant registration document key before any write', async () => {
      await reject(
        { panNumber: 'ABCDE1234F', govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' }, documents: [{ type: 'GOVREG_FSSAI_LICENSE', fileKey: 'kyc/deoleo/x.pdf' }] },
        'Invalid document reference',
      );
    });
  });

  // ─── §5.3 Uniqueness ────────────────────────────────────────────────────────
  describe('registration-number uniqueness (§5.3)', () => {
    const fssaiDto = {
      ...baseDto,
      panNumber: 'ABCDE1234F',
      govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
      documents: [regDoc('GOVREG_FSSAI_LICENSE')],
    };

    it('another (ungrouped) outlet holds it → 400 naming outletCode + name; nothing created', async () => {
      primeNew();
      mockTx.$queryRaw.mockResolvedValueOnce([{ partnerId: 'cp-other' }]);
      mockTx.outlet.findFirst.mockResolvedValueOnce({ outletCode: 'OUT-77', name: 'Sharma Kirana' });
      await expect(service.create(isr, fssaiDto as never)).rejects.toThrow(
        'Registration No. 12345678901234 (FSSAI License) is already used by outlet OUT-77 (Sharma Kirana). Each outlet needs its own registration unless they are in the same group.',
      );
      expect(mockTx.kycDocument.create).not.toHaveBeenCalled();
      expect(mockTx.channelPartner.create).not.toHaveBeenCalled();
      // the holder query is parameterized with tenant / type / number / group / own partner
      const values = mockTx.$queryRaw.mock.calls[0].slice(1);
      expect(values).toEqual(expect.arrayContaining(['GOVREG_FSSAI_LICENSE', '12345678901234', 'bajaj']));
    });

    it('a grouped outlet passes its group key (same group may share)', async () => {
      primeNew({ parentId: 'grp-1' });
      await service.create(isr, fssaiDto as never);
      const values = mockTx.$queryRaw.mock.calls.find((c) => (c[0] as string[]).join('?').includes('kyc_documents'))!.slice(1);
      expect(values).toContain('grp-1');
      expect(txDocCalls()).toHaveLength(1);
    });

    it('own re-KYC: the outlet’s own partner is excluded', async () => {
      primeReKyc({
        flags: { gstCertificate: true, gstNumber: true, panNumber: true },
        priorDocs: [{ documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' } }],
        stored: { gstNumber: null },
      });
      await service.create(isr, fssaiDto as never);
      const values = mockTx.$queryRaw.mock.calls.find((c) => (c[0] as string[]).join('?').includes('kyc_documents'))!.slice(1);
      expect(values).toContain('cp-1');
    });

    it('a group departure (re-KYC PAN ≠ group PAN) is validated STANDALONE (no group key)', async () => {
      primeReKyc({
        flags: { gstCertificate: true, gstNumber: true, panNumber: true },
        priorDocs: [{ documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' } }],
        stored: { gstNumber: null },
        parentId: 'grp-1',
      });
      const dep = jest
        .spyOn(service as unknown as { isGroupDeparture: () => Promise<boolean> }, 'isGroupDeparture')
        .mockResolvedValue(true);
      await service.create(isr, fssaiDto as never);
      const values = mockTx.$queryRaw.mock.calls.find((c) => (c[0] as string[]).join('?').includes('kyc_documents'))!.slice(1);
      expect(values).not.toContain('grp-1');
      dep.mockRestore();
    });

    it('the lock is taken BEFORE the holder check and the doc is created after both, in the same tx', async () => {
      primeNew();
      const order: string[] = [];
      mockTx.$executeRaw.mockImplementation(async (...a: unknown[]) => {
        if (a.slice(1).some((v) => String(v).startsWith('GOVREG|'))) order.push('lock');
      });
      mockTx.$queryRaw.mockImplementation(async (s: string[]) => {
        if (s.join('?').includes('kyc_documents')) order.push('check');
        return [];
      });
      mockTx.kycDocument.create.mockImplementation(async () => {
        order.push('doc');
        return {};
      });
      await service.create(isr, fssaiDto as never);
      expect(order).toEqual(['lock', 'check', 'doc']);
    });

    it('a different type with the same number is a different key (no clash)', async () => {
      primeNew();
      await service.create(isr, {
        ...fssaiDto,
        govRegistration: { type: 'GOVREG_TRADE_LICENSE', number: '12345678901234' },
        documents: [regDoc('GOVREG_TRADE_LICENSE')],
      } as never);
      expect(mockTx.$executeRaw.mock.calls.some((c) => c.includes('GOVREG|bajaj|GOVREG_TRADE_LICENSE|12345678901234'))).toBe(true);
    });
  });

  // ─── §5.4 SO Declaration ────────────────────────────────────────────────────
  describe('flag ON — SO Declaration variant (§5.4)', () => {
    const soDto = {
      ...baseDto,
      kycVariant: 'SO_DECLARATION',
      declaration: { ownerFatherName: 'Ram', ownerResidence: '1 Long Road', soSignatureFileKey: 'kyc/bajaj/sig.png' },
    };

    it('nothing required: no choice, no PAN, no GSTIN, no document', async () => {
      primeNew();
      await expect(service.create(so, soDto as never)).resolves.toMatchObject({ submissionId: 'sub-1' });
      expect(createdPartner().gstRegistrationType).toBe('UNREGISTERED'); // SO default (no PAN, no GST)
    });

    it('an invalid PAN / number provided → 400; a number without its document → 400 (cannot be saved)', async () => {
      primeNew();
      await expect(service.create(so, { ...soDto, panNumber: 'BAD' } as never)).rejects.toThrow(
        'PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCDE1234F).',
      );
      primeNew();
      await expect(
        service.create(so, { ...soDto, govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '123' }, documents: [regDoc('GOVREG_FSSAI_LICENSE')] } as never),
      ).rejects.toThrow('FSSAI License number must be exactly 14 digits.');
      primeNew();
      await expect(
        service.create(so, { ...soDto, govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' } } as never),
      ).rejects.toThrow('Upload the Government Registration Document (FSSAI License).');
    });

    it('non-GST type with a PAN → UNREGISTERED; uniqueness applies', async () => {
      primeNew();
      mockTx.$queryRaw.mockResolvedValueOnce([{ partnerId: 'cp-x' }]);
      mockTx.outlet.findFirst.mockResolvedValueOnce({ outletCode: 'OUT-9', name: 'X' });
      await expect(
        service.create(so, {
          ...soDto,
          panNumber: 'ABCDE1234F',
          govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
          documents: [regDoc('GOVREG_FSSAI_LICENSE')],
        } as never),
      ).rejects.toThrow(/already used by outlet OUT-9/);
      primeNew();
      await service.create(so, {
        ...soDto,
        panNumber: 'ABCDE1234F',
        govRegistration: { type: 'GOVREG_UDYAM_CERTIFICATE' },
        documents: [regDoc('GOVREG_UDYAM_CERTIFICATE')],
      } as never);
      expect(createdPartner().gstRegistrationType).toBe('UNREGISTERED');
    });

    it('GST type: typed GSTIN derives the PAN; mismatching PAN → 400', async () => {
      primeNew();
      await service.create(so, { ...soDto, gstNumber: GSTIN, govRegistration: { type: 'GST_CERTIFICATE' } } as never);
      expect(createdPartner().panNumber).toBe('ABCDE1234F');
      primeNew();
      await expect(
        service.create(so, { ...soDto, gstNumber: GSTIN, panNumber: 'ZZZZZ9999Z', govRegistration: { type: 'GST_CERTIFICATE' } } as never),
      ).rejects.toThrow('PAN must match the PAN inside the GSTIN (ABCDE1234F).');
    });
  });

  // ─── Classification + groups ────────────────────────────────────────────────
  describe('classification default + parent–child groups (§5.2 rule 10, §7)', () => {
    it('grouped non-GST child inherits the group classification lock (group GSTIN typed REGULAR); no GSTIN anywhere → UNREGISTERED', async () => {
      const spy = jest
        .spyOn(await import('../common/partner-group.helper'), 'resolveGroupClassification')
        .mockResolvedValue({ entityType: 'PROPRIETORSHIP', gstRegistrationType: 'REGULAR', sourcePartnerId: 'sib' } as never);
      const gg = jest.spyOn(await import('../common/group-gstin'), 'resolveGroupGstin').mockResolvedValue({
        gstin: '27ABCDE1234F1Z5', pan: 'ABCDE1234F', sourcePartnerId: 'sib',
        registrationType: 'REGULAR', registrationTypeSourcePartnerId: 'sib',
      });
      mockPrisma.channelPartner.findFirst.mockImplementation(async (a: { where?: { id?: string } }) =>
        a?.where?.id === 'sib' ? { entityType: 'PROPRIETORSHIP' } : null,
      );
      const dto = {
        ...baseDto,
        panNumber: 'ABCDE1234F',
        govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
        documents: [regDoc('GOVREG_FSSAI_LICENSE')],
      };
      try {
        primeNew({ parentId: 'grp-1' });
        mockPrisma.channelPartner.findFirst.mockImplementation(async (a: { where?: { id?: string } }) =>
          a?.where?.id === 'sib' ? { entityType: 'PROPRIETORSHIP' } : null,
        );
        await service.create(isr, dto as never);
        expect(createdPartner()).toMatchObject({ entityType: 'PROPRIETORSHIP', gstRegistrationType: 'REGULAR' });
        // audit round 2 #5: a legacy REGULAR lock with NO GSTIN anywhere is never imposed — born UNREGISTERED
        gg.mockResolvedValue(null);
        mockTx.channelPartner.create.mockReset();
        primeNew({ parentId: 'grp-1' });
        await service.create(isr, dto as never);
        expect(createdPartner()).toMatchObject({ entityType: 'PROPRIETORSHIP', gstRegistrationType: 'UNREGISTERED' });
      } finally {
        spy.mockRestore();
        gg.mockRestore();
      }
    });

    it('same-GSTIN grouped child inherits the group GST certificate — no upload needed', async () => {
      const helper = await import('../common/partner-group.helper');
      const idSpy = jest.spyOn(helper, 'resolveGroupIdentity').mockResolvedValue({
        sourcePartnerId: 'cp-src',
        gstNumber: GSTIN,
        panNumber: 'ABCDE1234F',
      } as never);
      const docSpy = jest.spyOn(helper, 'resolveGroupCarryForwardDocs').mockResolvedValue({
        gstCertificate: { fileUrl: 'u', fileKey: KEY('group-cert'), fileName: null, mimeType: null, fileSizeBytes: null, metadata: null },
        cancelledCheque: null,
      });
      primeNew({ parentId: 'grp-1' });
      await service.create(isr, { ...baseDto, gstNumber: GSTIN, govRegistration: { type: 'GST_CERTIFICATE' } } as never);
      expect(postTxDocCalls()).toEqual(
        expect.arrayContaining([expect.objectContaining({ documentType: 'GST_CERTIFICATE', fileKey: KEY('group-cert') })]),
      );
      idSpy.mockRestore();
      docSpy.mockRestore();
    });

    it('non-GST child uploads its own document (GST_CERTIFICATE never carried)', async () => {
      const helper = await import('../common/partner-group.helper');
      const idSpy = jest.spyOn(helper, 'resolveGroupIdentity').mockResolvedValue({
        sourcePartnerId: 'cp-src',
        gstNumber: GSTIN,
        panNumber: 'ABCDE1234F',
      } as never);
      const docSpy = jest.spyOn(helper, 'resolveGroupCarryForwardDocs').mockResolvedValue({
        gstCertificate: { fileUrl: 'u', fileKey: KEY('group-cert'), fileName: null, mimeType: null, fileSizeBytes: null, metadata: null },
        cancelledCheque: null,
      });
      primeNew({ parentId: 'grp-1' });
      await service.create(isr, {
        ...baseDto,
        panNumber: 'ABCDE1234F',
        govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
        documents: [regDoc('GOVREG_FSSAI_LICENSE')],
      } as never);
      expect(postTxDocCalls().some((d) => d.documentType === 'GST_CERTIFICATE')).toBe(false);
      expect(txDocCalls()[0].documentType).toBe('GOVREG_FSSAI_LICENSE');
      idSpy.mockRestore();
      docSpy.mockRestore();
    });

    it('non-GST child whose PAN ≠ the group PAN → 400 (checkPanMatchesGroup)', async () => {
      const helper = await import('../common/partner-group.helper');
      const panSpy = jest.spyOn(helper, 'checkGroupUniqueness').mockResolvedValue({
        field: 'pan',
        message: 'PAN must match the group PAN',
      } as never);
      primeNew({ parentId: 'grp-1' });
      await expect(
        service.create(isr, {
          ...baseDto,
          panNumber: 'ZZZZZ9999Z',
          govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
          documents: [regDoc('GOVREG_FSSAI_LICENSE')],
        } as never),
      ).rejects.toThrow('PAN must match the group PAN');
      expect(mockTx.kycDocument.create).not.toHaveBeenCalled();
      panSpy.mockRestore();
    });
  });

  // ─── Re-KYC (create side) ───────────────────────────────────────────────────
  describe('re-KYC create (§5.2 rules 1, 8, 10; §6.3)', () => {
    const fssai = {
      ...baseDto,
      panNumber: 'ABCDE1234F',
      govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
      documents: [regDoc('GOVREG_FSSAI_LICENSE')],
    };

    it('GST → FSSAI with gstNumber reopened: stages gstNumber:null + UNREGISTERED (nothing applied at draft)', async () => {
      primeReKyc({
        flags: { gstCertificate: true, gstNumber: true, panNumber: true },
        priorDocs: [{ documentType: 'GST_CERTIFICATE' }],
      });
      await service.create(isr, fssai as never);
      const p = stagedProposal();
      expect(p).toHaveProperty('gstNumber', null);
      expect(p).toHaveProperty('gstRegistrationType', 'UNREGISTERED');
      expect(mockTx.channelPartner.update).not.toHaveBeenCalled();
    });

    it('grouped under a group GSTIN → the GSTIN clear is staged but NOT the UNREGISTERED type', async () => {
      primeReKyc({
        flags: { gstCertificate: true, gstNumber: true, panNumber: true },
        priorDocs: [{ documentType: 'GST_CERTIFICATE' }],
        parentId: 'grp-1',
      });
      // resolveGroupGstin (tx): the approved parent has a valid GSTIN.
      mockTx.channelPartner.findFirst.mockImplementation(async (a: { where?: { isParent?: boolean } }) =>
        a?.where?.isParent ? { id: 'parent-1', gstNumber: '27PQRST6789K1Z2' } : null,
      );
      await service.create(isr, fssai as never);
      const p = stagedProposal();
      expect(p).toHaveProperty('gstNumber', null);
      expect(p).not.toHaveProperty('gstRegistrationType');
    });

    it('switching GST ↔ non-GST without gstNumber reopened → 400', async () => {
      primeReKyc({ flags: { gstCertificate: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE' }] });
      await expect(service.create(isr, fssai as never)).rejects.toThrow(
        'Changing between a GST Certificate and another document needs the GST details reopened — ask the reviewer to reject the Government Registration Document.',
      );
    });

    it('locked PAN stored blank is not demanded (decision 8)', async () => {
      primeReKyc({
        flags: { gstCertificate: true, gstNumber: true },
        priorDocs: [{ documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' } }],
        stored: { gstNumber: null, panNumber: null },
      });
      await expect(service.create(isr, { ...fssai, panNumber: undefined } as never)).resolves.toMatchObject({
        submissionId: 'sub-2',
      });
    });

    it('registration doc NOT flagged: incoming choice ignored, prior carried WITH metadata (and Bajaj OTHER label kept)', async () => {
      primeReKyc({
        flags: { storeBoardPhoto: true },
        priorDocs: [
          { documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' }, fileKey: KEY('old-fssai') },
          { documentType: 'OTHER', metadata: { label: 'Imported photo' }, fileKey: KEY('old-other') },
        ],
        stored: { gstNumber: null },
      });
      await service.create(isr, {
        ...baseDto,
        panNumber: 'ABCDE1234F',
        govRegistration: { type: 'GOVREG_TRADE_LICENSE', number: 'NEW' },
        documents: [regDoc('GOVREG_TRADE_LICENSE'), { type: 'STORE_BOARD_PHOTO', fileKey: KEY('board') }],
      } as never);
      // audit #6: the locked registration document is carried INSIDE the tx (lock + re-check first), with metadata
      expect(txDocCalls()).toEqual([
        expect.objectContaining({ documentType: 'GOVREG_FSSAI_LICENSE', fileKey: KEY('old-fssai'), metadata: { govRegistrationNumber: '12345678901234' } }),
      ]);
      expect(mockTx.$executeRaw.mock.calls.some((c) => c.includes('GOVREG|bajaj|GOVREG_FSSAI_LICENSE|12345678901234'))).toBe(true);
      const post = postTxDocCalls();
      expect(post).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ documentType: 'OTHER', metadata: { label: 'Imported photo' } }),
          expect.objectContaining({ documentType: 'STORE_BOARD_PHOTO' }),
        ]),
      );
      expect(post.some((d) => d.documentType === 'GOVREG_FSSAI_LICENSE')).toBe(false);
      expect(post.some((d) => d.documentType === 'GOVREG_TRADE_LICENSE')).toBe(false);
      // carried non-GST type, no GSTIN stored → only the UNREGISTERED type staged
      expect(stagedProposal()).not.toHaveProperty('gstNumber', null);
      expect(stagedProposal()).toHaveProperty('gstRegistrationType', 'UNREGISTERED');
    });

    // ── "Nothing on file" (owner-approved platform-wide 2026-12-07): imported outlets carry a GSTIN but NO
    //    registration document. An unflagged registration slot with nothing on file is EDITABLE + required. ──
    it('NOTHING ON FILE: unflagged registration slot, GSTIN stored but no document → the uploaded GST certificate is accepted', async () => {
      primeReKyc({ flags: { ownerPhoto: true, panNumber: true }, priorDocs: [{ documentType: 'STORE_BOARD_PHOTO' }] });
      await service.create(isr, {
        ...baseDto,
        gstNumber: GSTIN,
        panNumber: 'ABCDE1234F',
        govRegistration: { type: 'GST_CERTIFICATE' },
        documents: [regDoc('GST_CERTIFICATE', 'new-gst'), { type: 'SELFIE', fileKey: KEY('selfie') }],
      } as never);
      expect(txDocCalls()).toEqual([
        expect.objectContaining({ documentType: 'GST_CERTIFICATE', fileKey: KEY('new-gst'), metadata: { openedBecause: 'NOT_ON_FILE' } }),
      ]);
      const post = postTxDocCalls();
      expect(post.some((d) => d.documentType === 'SELFIE' && d.fileKey === KEY('selfie'))).toBe(true);
      expect(post.some((d) => d.documentType === 'STORE_BOARD_PHOTO')).toBe(true); // on file → carried
    });

    it('NOTHING ON FILE: …and it is REQUIRED — no upload → 400 naming the document', async () => {
      primeReKyc({ flags: { ownerPhoto: true, panNumber: true }, priorDocs: [] });
      await expect(
        service.create(isr, {
          ...baseDto,
          gstNumber: GSTIN,
          panNumber: 'ABCDE1234F',
          govRegistration: { type: 'GST_CERTIFICATE' },
          documents: [{ type: 'SELFIE', fileKey: KEY('selfie') }],
        } as never),
      ).rejects.toThrow('Upload the Government Registration Document');
    });

    it('NOTHING ON FILE: a stored GSTIN still forbids switching to a non-GST document while gstNumber is locked', async () => {
      primeReKyc({ flags: { ownerPhoto: true, panNumber: true }, priorDocs: [] });
      await expect(service.create(isr, fssai as never)).rejects.toThrow(
        'Changing between a GST Certificate and another document needs the GST details reopened',
      );
    });

    it('S3: opened slot + GSTIN locked AND blank on file → a GST Certificate is refused (non-GST only)', async () => {
      primeReKyc({ flags: { ownerPhoto: true, panNumber: true }, priorDocs: [], stored: { gstNumber: null } });
      await expect(
        service.create(isr, {
          ...baseDto,
          panNumber: 'ABCDE1234F',
          govRegistration: { type: 'GST_CERTIFICATE' },
          documents: [regDoc('GST_CERTIFICATE', 'gst'), { type: 'SELFIE', fileKey: KEY('selfie') }],
        } as never),
      ).rejects.toThrow(GOV_REG_NON_GST_ONLY_MESSAGE);
    });

    it('S3: …and a non-GST registration document is accepted there (tagged as newly captured)', async () => {
      primeReKyc({ flags: { ownerPhoto: true, panNumber: true }, priorDocs: [], stored: { gstNumber: null } });
      await service.create(isr, {
        ...baseDto,
        panNumber: 'ABCDE1234F',
        govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
        documents: [regDoc('GOVREG_FSSAI_LICENSE', 'fssai'), { type: 'SELFIE', fileKey: KEY('selfie') }],
      } as never);
      expect(txDocCalls()).toEqual([
        expect.objectContaining({
          documentType: 'GOVREG_FSSAI_LICENSE',
          metadata: { govRegistrationNumber: '12345678901234', openedBecause: 'NOT_ON_FILE' },
        }),
      ]);
      const hist = mockPrisma.kycStatusHistory.create.mock.calls[0][0].data;
      expect(hist.metadata).toEqual({ reKycNotOnFile: { fields: [], docTypes: ['GOVREG_FSSAI_LICENSE'] } });
    });

    it('stale list: the wizard opened the registration slot but a document is NOW on file → 400 (not a silent drop)', async () => {
      primeReKyc({ flags: { ownerPhoto: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
      await expect(
        service.create(isr, {
          ...baseDto,
          gstNumber: GSTIN,
          panNumber: 'ABCDE1234F',
          govRegistration: { type: 'GST_CERTIFICATE' },
          reKycOpenedDocTypes: ['GST_CERTIFICATE'],
          documents: [regDoc('GST_CERTIFICATE', 'new'), { type: 'SELFIE', fileKey: KEY('selfie') }],
        } as never),
      ).rejects.toThrow('GST certificate is already on file for this outlet');
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('a registration document ON FILE stays locked: an incoming one is ignored and the prior carried', async () => {
      primeReKyc({ flags: { ownerPhoto: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
      await service.create(isr, {
        ...baseDto,
        gstNumber: GSTIN,
        panNumber: 'ABCDE1234F',
        documents: [regDoc('GST_CERTIFICATE', 'tampered'), { type: 'SELFIE', fileKey: KEY('selfie') }],
      } as never);
      expect(txDocCalls()).toEqual([expect.objectContaining({ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') })]);
      expect(postTxDocCalls().some((d) => d.fileKey === KEY('tampered'))).toBe(false);
    });

    it('Option A (owner 2026-12-07): owner-photo-only flags → a MISSING registration doc is NOT demanded (no 400, nothing carried)', async () => {
      primeReKyc({ flags: { ownerPhoto: true }, priorDocs: [] });
      await expect(
        service.create(isr, {
          ...baseDto,
          gstNumber: GSTIN,
          panNumber: 'ABCDE1234F',
          documents: [{ type: 'SELFIE', fileKey: KEY('selfie') }],
        } as never),
      ).resolves.toMatchObject({ submissionId: 'sub-2' });
      expect(txDocCalls()).toEqual([]);
    });
  });

  // ─── §6.2 re-KYC flag mapping ───────────────────────────────────────────────
  // ── Sub-Stockist KYC (audit F2): a flagged + CHANGED GSTIN opens the registration slot on a flag-ON tenant ──
  describe('Sub-Stockist re-KYC — GSTIN flagged and changed (registration-document setting ON)', () => {
    const NEW_GSTIN = '27ABCDE1234F2Z5'; // same embedded PAN, a different GSTIN
    const ssPolicy = () => {
      mockPrisma.outletTypeClientConfig.findFirst.mockResolvedValue({ kycPolicy: 'SUBSTOCKIST' });
      mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ hierarchyLevel: { code: 'XSR', level: 1 } }); // S1
    };
    const dtoWith = (gstNumber: string, documents: unknown[]) => ({
      ...baseDto, panNumber: 'ABCDE1234F', gstNumber, govRegistration: { type: 'GST_CERTIFICATE' }, documents,
    });

    it('a NEW GST certificate is ACCEPTED (stored), the prior one is not carried', async () => {
      primeReKyc({ flags: { gstNumber: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
      ssPolicy();
      await expect(service.create(isr, dtoWith(NEW_GSTIN, [regDoc('GST_CERTIFICATE', 'new-gst')]) as never))
        .resolves.toMatchObject({ submissionId: 'sub-2' });
      const gst = [...txDocCalls(), ...postTxDocCalls()].filter((d) => d.documentType === 'GST_CERTIFICATE');
      expect(gst.map((d) => d.fileKey)).toEqual([KEY('new-gst')]);
    });

    it('changed GSTIN with NO new certificate → refused (never a silent carry of the old one)', async () => {
      primeReKyc({ flags: { gstNumber: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
      ssPolicy();
      await expect(service.create(isr, dtoWith(NEW_GSTIN, []) as never)).rejects.toBeInstanceOf(BadRequestException);
      expect(mockTx.kycSubmission.create).not.toHaveBeenCalled();
    });

    it('changed GSTIN with the OLD certificate file re-sent → refused', async () => {
      primeReKyc({ flags: { gstNumber: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
      ssPolicy();
      await expect(service.create(isr, dtoWith(NEW_GSTIN, [regDoc('GST_CERTIFICATE', 'old-gst')]) as never))
        .rejects.toThrow('GST certificate upload is required when a GSTIN is entered.');
    });

    it('UNCHANGED GSTIN, nothing sent → the slot stays locked and the prior certificate is carried (no regression)', async () => {
      primeReKyc({ flags: { gstNumber: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
      ssPolicy();
      await expect(service.create(isr, dtoWith(GSTIN, []) as never)).resolves.toMatchObject({ submissionId: 'sub-2' });
      expect(txDocCalls()).toEqual([expect.objectContaining({ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') })]);
    });

    // Owner decision 2026-12-24 (audit item 5): "no GSTIN → PAN card only" wins on registration-document tenants too.
    describe('no GSTIN → PAN card only (owner 2026-12-24)', () => {
      const PAN_CARD = { type: 'PAN_CARD', fileKey: KEY('pan-card') };

      it('re-KYC: flagged GSTIN CLEARED + a PAN card → accepted; no registration document demanded; GSTIN clear staged; old GST certificate NOT carried', async () => {
        primeReKyc({ flags: { gstNumber: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
        ssPolicy();
        await expect(service.create(isr, dtoWith('', [PAN_CARD]) as never)).resolves.toMatchObject({ submissionId: 'sub-2' });
        const all = [...txDocCalls(), ...postTxDocCalls()];
        expect(all.filter((d) => d.documentType === 'GST_CERTIFICATE')).toEqual([]);
        expect(all.filter((d) => d.documentType === 'PAN_CARD').map((d) => d.fileKey)).toEqual([KEY('pan-card')]);
        expect(stagedProposal()).toHaveProperty('gstNumber', null);
        expect(stagedProposal()).toHaveProperty('gstRegistrationType', 'UNREGISTERED');
      });

      it('re-KYC: flagged GSTIN CLEARED with NO PAN card → the PAN card is demanded (not a registration document)', async () => {
        primeReKyc({ flags: { gstNumber: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
        ssPolicy();
        await expect(service.create(isr, dtoWith('', []) as never))
          .rejects.toThrow('PAN card upload is required when there is no GSTIN.');
        expect(mockTx.kycSubmission.create).not.toHaveBeenCalled();
      });

      it('first KYC with no GSTIN and no registration choice → only the PAN card is needed', async () => {
        primeNew();
        mockPrisma.outletTypeClientConfig.findFirst.mockResolvedValue({ kycPolicy: 'SUBSTOCKIST' });
        mockPrisma.salesUser.findFirst.mockReset();
        mockPrisma.salesUser.findFirst.mockResolvedValueOnce({ hierarchyLevel: { code: 'XSR', level: 1 } }).mockResolvedValue(null);
        await expect(service.create(isr, { ...baseDto, panNumber: 'ABCDE1234F', documents: [PAN_CARD] } as never))
          .resolves.toMatchObject({ submissionId: 'sub-1' });
        expect(txDocCalls().filter((d) => String(d.documentType).startsWith('GOVREG') || d.documentType === 'GST_CERTIFICATE')).toEqual([]);
      });

      it('a non-GST document the rep DOES provide is still validated (number required when uploaded)', async () => {
        primeReKyc({ flags: { gstNumber: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
        ssPolicy();
        await expect(service.create(isr, {
          ...baseDto, panNumber: 'ABCDE1234F', gstNumber: '',
          govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12' },
          documents: [regDoc('GOVREG_FSSAI_LICENSE', 'fssai'), PAN_CARD],
        } as never)).rejects.toBeInstanceOf(BadRequestException);
      });

      // Review F1: a NON-GST registration document on file is never silently dropped by a GSTIN-less Sub-Stockist KYC.
      describe('review F1 — the on-file non-GST registration document is carried', () => {
        const FSSAI_NO = '12345678901234';
        const fssaiOnFile = () =>
          primeReKyc({
            flags: { gstCertificate: true },
            stored: { gstNumber: null },
            priorDocs: [
              { documentType: 'GOVREG_FSSAI_LICENSE', fileKey: KEY('old-fssai'), metadata: { govRegistrationNumber: FSSAI_NO } },
              { documentType: 'PAN_CARD', fileKey: KEY('old-pan') },
            ],
          });
        const regRows = () =>
          [...txDocCalls(), ...postTxDocCalls()].filter((d) => String(d.documentType).startsWith('GOVREG') || d.documentType === 'GST_CERTIFICATE');

        it('slot editable, no GSTIN, nothing uploaded → the FSSAI is carried WITH its number (not lost at approval)', async () => {
          fssaiOnFile();
          ssPolicy();
          await expect(service.create(isr, { ...baseDto, panNumber: 'ABCDE1234F', gstNumber: '', documents: [] } as never))
            .resolves.toMatchObject({ submissionId: 'sub-2' });
          expect(regRows()).toEqual([
            expect.objectContaining({ documentType: 'GOVREG_FSSAI_LICENSE', fileKey: KEY('old-fssai'), metadata: { govRegistrationNumber: FSSAI_NO } }),
          ]);
        });

        it('…the wizard re-sending the SAME type + number with no file is not a new value → carried, not refused', async () => {
          fssaiOnFile();
          ssPolicy();
          await expect(service.create(isr, {
            ...baseDto, panNumber: 'ABCDE1234F', gstNumber: '',
            govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: FSSAI_NO }, documents: [],
          } as never)).resolves.toMatchObject({ submissionId: 'sub-2' });
          expect(regRows().map((d) => d.fileKey)).toEqual([KEY('old-fssai')]);
        });

        it('…a DIFFERENT number typed with no file → refused loudly (never silently dropped)', async () => {
          fssaiOnFile();
          ssPolicy();
          await expect(service.create(isr, {
            ...baseDto, panNumber: 'ABCDE1234F', gstNumber: '',
            govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '99999999999999' }, documents: [],
          } as never)).rejects.toBeInstanceOf(BadRequestException);
          expect(mockTx.kycSubmission.create).not.toHaveBeenCalled();
        });

        it('a NEW registration document uploaded replaces the one on file', async () => {
          fssaiOnFile();
          ssPolicy();
          await expect(service.create(isr, {
            ...baseDto, panNumber: 'ABCDE1234F', gstNumber: '',
            govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '22345678901234' },
            documents: [regDoc('GOVREG_FSSAI_LICENSE', 'new-fssai')],
          } as never)).resolves.toMatchObject({ submissionId: 'sub-2' });
          expect(regRows().map((d) => d.fileKey)).toEqual([KEY('new-fssai')]);
        });

        it('an old GST certificate is still NEVER carried by a GSTIN-less KYC', async () => {
          primeReKyc({ flags: { gstNumber: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
          ssPolicy();
          await service.create(isr, dtoWith('', [{ type: 'PAN_CARD', fileKey: KEY('pan-card') }]) as never);
          expect(regRows()).toEqual([]);
        });

        it('STANDARD control: the same flagged FSSAI with nothing uploaded is still demanded (unchanged)', async () => {
          fssaiOnFile();
          await expect(service.create(isr, {
            ...baseDto, panNumber: 'ABCDE1234F', gstNumber: '',
            govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: FSSAI_NO }, documents: [],
          } as never)).rejects.toBeInstanceOf(BadRequestException);
          expect(mockTx.kycSubmission.create).not.toHaveBeenCalled();
        });
      });

      it('STANDARD control: the same flagged GSTIN cleared still demands a registration document choice (stricter rule unchanged)', async () => {
        primeReKyc({ flags: { gstNumber: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
        await expect(service.create(isr, { ...baseDto, panNumber: 'ABCDE1234F', gstNumber: '', documents: [] } as never))
          .rejects.toThrow('A GSTIN is required to submit KYC for this outlet.');
        expect(mockTx.kycSubmission.create).not.toHaveBeenCalled();
      });

      it('STANDARD control: first KYC with no GSTIN and no choice → the registration choice is still demanded', async () => {
        primeNew();
        await expect(service.create(isr, { ...baseDto, panNumber: 'ABCDE1234F', documents: [] } as never))
          .rejects.toThrow('Choose the Government Registration Document type.');
        expect(mockTx.kycSubmission.create).not.toHaveBeenCalled();
      });
    });

    it('STANDARD control: the same flagged + changed GSTIN does NOT open the registration slot (unchanged)', async () => {
      primeReKyc({ flags: { gstNumber: true }, priorDocs: [{ documentType: 'GST_CERTIFICATE', fileKey: KEY('old-gst') }] });
      await service.create(isr, dtoWith(NEW_GSTIN, [regDoc('GST_CERTIFICATE', 'new-gst')]) as never);
      const gst = [...txDocCalls(), ...postTxDocCalls()].filter((d) => d.documentType === 'GST_CERTIFICATE');
      expect(gst.map((d) => d.fileKey)).toEqual([KEY('old-gst')]); // locked → the prior one carried, the upload ignored
    });
  });

  describe('re-KYC flag mapping for GST_DOCUMENT (§6.2)', () => {
    const seedReKyc = () => {
      mockTx.kycSubmission.findFirst.mockResolvedValueOnce({
        id: 's1',
        userId: 'user1',
        status: 'APPROVED',
        user: { id: 'user1', name: 'n', phone: 'p' },
        partner: { clientId: 'bajaj', outlets: [{ id: 'outlet-1', reKycFlags: null }] },
      });
      mockTx.kycSubmission.update.mockResolvedValue({});
      mockTx.outlet.update.mockResolvedValue({});
      mockTx.kycStatusHistory.create.mockResolvedValue({});
      mockTx.auditLog.create.mockResolvedValue({});
    };

    it('flag ON → gstCertificate + gstNumber + panNumber', async () => {
      seedReKyc();
      await service.reKyc(gifsy, 's1', { reason: 'r', fieldKeys: ['GST_DOCUMENT'] } as never);
      expect(mockTx.outlet.update.mock.calls[0][0].data.reKycFlags).toEqual({
        gstCertificate: true,
        gstNumber: true,
        panNumber: true,
      });
    });

    it('flag OFF → gstCertificate only (unchanged)', async () => {
      setFlag(OFF);
      seedReKyc();
      await service.reKyc(gifsy, 's1', { reason: 'r', fieldKeys: ['GST_DOCUMENT'] } as never);
      expect(mockTx.outlet.update.mock.calls[0][0].data.reKycFlags).toEqual({ gstCertificate: true });
    });
  });

  // ─── Approval (§6.1, §6.6) ──────────────────────────────────────────────────
  describe('approval — staged clear + classification (§6.1, §6.6)', () => {
    const ALL_APPROVED = KYC_FIELD_KEYS.map((k) => ({ fieldKey: k, decision: 'APPROVED' as const }));
    const seedApprove = (proposed: Record<string, unknown> | null, live: Record<string, unknown>) => {
      const partner = {
        userId: 'owner-9',
        clientId: 'bajaj',
        isParent: false,
        entityType: 'INDIVIDUAL',
        gstRegistrationType: 'REGULAR',
        ownerName: 'Owner',
        phone: '9000011111',
        gstNumber: GSTIN,
        ...live,
        outlets: [{ id: 'outlet-1', isPrimary: true, deletedAt: null, parentId: null, reKycFlags: null }],
      };
      mockTx.$queryRaw.mockResolvedValueOnce([
        { upiId: null, bankAccountNumber: null, ifscCode: null, paymentDetailsStatus: 'VERIFIED' },
      ]);
      const subRow = {
        id: 's1', userId: 'user1', status: 'PENDING_GIFSY', partnerId: 'p1',
        proposedPartner: proposed, user: { name: 'n', phone: 'p' }, partner,
      };
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(subRow);
      mockTx.kycSubmission.findFirst.mockResolvedValueOnce(subRow);
      mockTx.kycVerificationItem.findMany.mockResolvedValueOnce([]);
      mockTx.kycVerificationItem.updateMany.mockResolvedValueOnce({ count: 0 });
      mockTx.kycVerificationItem.createMany.mockResolvedValueOnce({ count: 7 });
      mockTx.kycVerificationItem.findMany.mockResolvedValueOnce(ALL_APPROVED);
      mockTx.kycSubmission.updateMany.mockResolvedValueOnce({ count: 1 });
      mockTx.user.findUnique.mockResolvedValueOnce({ phone: '9000011111', clientId: 'bajaj' });
      mockTx.channelPartner.findUnique.mockResolvedValueOnce({ phone: '9000011111' });
      mockTx.wallet.findFirst.mockResolvedValueOnce(null);
      mockTx.wallet.create.mockResolvedValueOnce({ id: 'w1' });
      mockTx.user.update.mockResolvedValueOnce({});
      mockTx.outlet.updateMany.mockResolvedValueOnce({ count: 1 });
      mockTx.kycStatusHistory.create.mockResolvedValueOnce({});
      mockTx.auditLog.create.mockResolvedValueOnce({});
      mockTx.channelPartner.update.mockResolvedValue({ id: 'p1' });
    };

    it('GST → FSSAI: the staged clear + UNREGISTERED are applied only at approval (same update)', async () => {
      seedApprove({ gstNumber: null, gstRegistrationType: 'UNREGISTERED', panNumber: 'ABCDE1234F' }, {});
      await service.approve(gifsy, 's1');
      const data = mockTx.channelPartner.update.mock.calls[0][0].data;
      expect(data.gstNumber).toBeNull();
      expect(data.gstRegistrationType).toBe('UNREGISTERED');
    });

    it('§6.6: a GSTIN outlet set to UNREGISTERED cannot be approved (flag ON); status never flips', async () => {
      seedApprove(null, { gstRegistrationType: 'UNREGISTERED' });
      await expect(service.approve(gifsy, 's1')).rejects.toThrow(
        'This outlet has a GSTIN — set GST Registration Type to Regular or Composition before approving.',
      );
      expect(mockTx.kycSubmission.updateMany).not.toHaveBeenCalled();
    });

    it('§6.6 is inert for a flag-OFF tenant (today’s behaviour); no D1 record written', async () => {
      setFlag(OFF);
      seedApprove(null, { gstRegistrationType: 'UNREGISTERED' });
      await expect(service.approve(gifsy, 's1')).resolves.toBeDefined();
      const approvedRow = mockTx.kycStatusHistory.create.mock.calls.find((c) => c[0].data.toStatus === 'APPROVED')![0];
      expect(approvedRow.data.metadata).toEqual({ stage: 'GIFSY', source: 'PORTAL' });
    });

    it('R3#6: ONE fresh flag read per approval; a read failure fails BEFORE any write (clear 503)', async () => {
      setFlag(OFF);
      seedApprove(null, { gstRegistrationType: 'UNREGISTERED', gstNumber: null });
      mockPrisma.client.findUnique.mockClear();
      await service.approve(gifsy, 's1');
      expect(mockPrisma.client.findUnique.mock.calls.filter((c) => c[0]?.select?.features)).toHaveLength(1);
      jest.clearAllMocks();
      seedApprove(null, { gstRegistrationType: 'UNREGISTERED', gstNumber: null });
      mockPrisma.client.findUnique.mockRejectedValue(new Error('db down'));
      const err = await service.approve(gifsy, 's1').catch((e: unknown) => e);
      expect((err as { getStatus?: () => number }).getStatus?.()).toBe(503);
      expect((err as Error).message).toBe("Couldn't load KYC settings — retry");
      expect(mockTx.kycSubmission.updateMany).not.toHaveBeenCalled();
      expect(mockTx.channelPartner.update).not.toHaveBeenCalled();
    });

    it('R3#4: approval lock order = partner row → identity locks → registration-number lock', async () => {
      seedApprove({ gstNumber: null, gstRegistrationType: 'UNREGISTERED', panNumber: 'ABCDE1234F' }, {});
      mockTx.kycDocument.findMany.mockResolvedValue([
        { kycSubmissionId: 's1', documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' }, createdAt: new Date() },
      ]);
      const order: string[] = [];
      const lockedRow = [{ upiId: null, bankAccountNumber: null, ifscCode: null, paymentDetailsStatus: 'VERIFIED' }];
      mockTx.$queryRaw.mockReset();
      mockTx.$queryRaw.mockImplementation(async (sq: string[]) => {
        const sql = sq.join('?');
        if (sql.includes('FOR UPDATE')) {
          order.push('row');
          return lockedRow;
        }
        if (sql.includes('kyc_documents')) order.push('check');
        return [];
      });
      mockTx.$executeRaw.mockImplementation(async (sq: string[], ...vals: unknown[]) => {
        const sql = sq.join('?');
        if (vals.some((v) => String(v).startsWith('GOVREG|'))) order.push('govreg-lock');
        else if (sql.includes('hashtext(')) order.push('identity-lock');
      });
      await service.approve(gifsy, 's1');
      const iRow = order.indexOf('row');
      const iIdentity = order.indexOf('identity-lock');
      const iGovreg = order.indexOf('govreg-lock');
      expect(iRow).toBeGreaterThanOrEqual(0);
      expect(iIdentity).toBeGreaterThan(iRow);
      expect(iGovreg).toBeGreaterThan(order.lastIndexOf('identity-lock'));
      expect(order[iGovreg + 1]).toBe('check');
    });

    it('D1: every flag-ON approval records the effective GSTIN on the APPROVED history row', async () => {
      seedApprove(null, {}); // first KYC (no proposal), live GSTIN, REGULAR
      await service.approve(gifsy, 's1');
      let row = mockTx.kycStatusHistory.create.mock.calls.find((c) => c[0].data.toStatus === 'APPROVED')![0];
      expect(row.data.metadata).toEqual({ stage: 'GIFSY', source: 'PORTAL', approvedGstin: GSTIN });
      jest.clearAllMocks();
      // re-KYC clearing the GSTIN → recorded as null
      seedApprove({ gstNumber: null, gstRegistrationType: 'UNREGISTERED', panNumber: 'ABCDE1234F' }, {});
      await service.approve(gifsy, 's1');
      row = mockTx.kycStatusHistory.create.mock.calls.find((c) => c[0].data.toStatus === 'APPROVED')![0];
      expect(row.data.metadata).toMatchObject({ approvedGstin: null });
    });

    it('FSSAI → GST re-KYC: approval blocked while the staged / live type is UNREGISTERED', async () => {
      seedApprove({ gstNumber: GSTIN, panNumber: 'ABCDE1234F' }, { gstNumber: null, gstRegistrationType: 'UNREGISTERED' });
      await expect(service.approve(gifsy, 's1')).rejects.toThrow(/has a GSTIN/);
    });
  });

  // ─── §6.5 gstDetails guard ──────────────────────────────────────────────────
  describe('gstDetails guard (§6.5)', () => {
    const seed = (partner: Record<string, unknown>, proposed: unknown = null) => {
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce({
        id: 's1',
        proposedPartner: proposed,
        partner: { id: 'p1', clientId: 'bajaj', gstNumber: null, outlets: [{ parentId: null }], ...partner },
      });
      mockPrisma.channelPartner.update.mockResolvedValue({});
    };

    it('ungrouped outlet without GSTIN → REGULAR refused', async () => {
      seed({});
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).rejects.toThrow('This outlet has no GSTIN — GST Registration Type must be Unregistered.');
      expect(mockPrisma.channelPartner.update).not.toHaveBeenCalled();
    });

    it('a staged GSTIN clear counts as "no GSTIN"', async () => {
      seed({ gstNumber: GSTIN }, { gstNumber: null });
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'COMPOSITE' } as never),
      ).rejects.toThrow(/no GSTIN/);
    });

    it('grouped with a group GSTIN → allowed; UNREGISTERED always allowed; GSTIN present → any type', async () => {
      seed({ outlets: [{ parentId: 'grp-1' }] });
      const gg = await import('../common/group-gstin');
      const ggSpy = jest
        .spyOn(gg, 'resolveGroupGstin')
        .mockResolvedValue({ gstin: '27PQRST6789K1Z2', pan: 'PQRST6789K', sourcePartnerId: 'parent-1' } as never);
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).resolves.toMatchObject({ gstRegistrationType: 'REGULAR' });
      seed({});
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' } as never),
      ).resolves.toBeDefined();
      seed({ gstNumber: GSTIN });
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).resolves.toBeDefined();
      ggSpy.mockRestore();
    });

    it('flag OFF → no guard (today)', async () => {
      setFlag(OFF);
      seed({});
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).resolves.toBeDefined();
    });

    // ── Dual audit A5: gstDetails serializes with the parent-type save on the SAME group lock ──
    /** The ONE routing read (gstDetailsNeedsGroupLock): the record tenant's features + the outlet's group. */
    const route = (features: Record<string, unknown>, parentId: string | null) =>
      mockPrisma.$queryRaw.mockResolvedValueOnce([{ features, parentId }]);
    it('A5: grouped + flag ON → takes the group lock FIRST, then validates and writes inside that one transaction', async () => {
      route(ON, 'grp-1');
      seed({ outlets: [{ parentId: 'grp-1' }] });
      const gg = await import('../common/group-gstin');
      const order: string[] = [];
      const ggSpy = jest.spyOn(gg, 'resolveGroupGstin').mockImplementation(async (db) => {
        order.push(db === (mockTx as never) ? 'resolve:tx' : 'resolve:root');
        return { gstin: '27PQRST6789K1Z2', pan: 'PQRST6789K', sourcePartnerId: 'parent-1', registrationType: null, registrationTypeSourcePartnerId: null } as never;
      });
      mockTx.$executeRaw.mockImplementation(async (sq: string[], ...vals: unknown[]) => { order.push(`lock:${vals.join('|')}`); return 1; });
      mockTx.channelPartner.update.mockImplementation(async () => { order.push('write:tx'); return {}; });
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).resolves.toMatchObject({ gstRegistrationType: 'REGULAR' });
      expect(order[0]).toBe('lock:bajaj:classification:grp-1'); // the lock comes before ANY read or write
      expect(order).toContain('resolve:tx');
      expect(order).not.toContain('resolve:root');
      expect(order[order.length - 1]).toBe('write:tx');
      expect(mockPrisma.channelPartner.update).not.toHaveBeenCalled();
      ggSpy.mockRestore();
    });

    it('A5 lock order: gstDetails and the parent-type save take the SAME single key as their first statement (no deadlock)', async () => {
      // gstDetails
      route(ON, 'par-1');
      seed({ outlets: [{ parentId: 'par-1' }] });
      const gg = await import('../common/group-gstin');
      const ggSpy = jest.spyOn(gg, 'resolveGroupGstin').mockResolvedValue({
        gstin: '27PQRST6789K1Z2', pan: 'PQRST6789K', sourcePartnerId: 'par-1', registrationType: null, registrationTypeSourcePartnerId: null,
      } as never);
      const firstStmt: string[][] = [];
      let calls: string[] = [];
      mockTx.$executeRaw.mockImplementation(async (_sq: string[], ...vals: unknown[]) => { calls.push(`lock:${vals.join('|')}`); return 1; });
      mockTx.channelPartner.update.mockImplementation(async () => { calls.push('write'); return {}; });
      mockTx.channelPartner.findFirst.mockImplementation(async () => { calls.push('read'); return { gstRegistrationType: null }; });
      await service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never);
      firstStmt.push(calls); calls = [];
      // parent-type save on the same group
      mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({
        id: 'par-1', clientId: 'bajaj', gstNumber: '27PQRST6789K1Z2', gstRegistrationType: null, partnerCode: 'PAR-001',
        onboardedAt: new Date('2026-10-01T00:00:00Z'), isActive: true,
      });
      mockTx.auditLog.create.mockResolvedValue({});
      mockTx.outlet.findMany.mockResolvedValue([]);
      mockTx.autoInvoice.count.mockResolvedValue(0);
      await service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'REGULAR' });
      firstStmt.push(calls);
      // Both: exactly ONE advisory lock, the same key, taken before any read/write → a total order, no lock cycle.
      for (const c of firstStmt) {
        expect(c[0]).toBe('lock:bajaj:classification:par-1');
        expect(c.filter((x) => x.startsWith('lock:'))).toHaveLength(1);
      }
      ggSpy.mockRestore();
    });

    it('A5: ungrouped (or flag OFF) → no lock, no transaction: the ORIGINAL body after ONE routing read', async () => {
      route(ON, null);
      seed({});
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' } as never),
      ).resolves.toBeDefined();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      expect(mockPrisma.channelPartner.update).toHaveBeenCalled();
      setFlag(OFF);
      mockPrisma.$queryRaw.mockClear();
      route(OFF, 'grp-1');
      seed({ outlets: [{ parentId: 'grp-1' }] });
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).resolves.toBeDefined();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1); // the only added read for a flag-OFF tenant
      const sql = (mockPrisma.$queryRaw.mock.calls[0][0] as { sql: string }).sql;
      expect(sql).toContain('"clients"');
      expect(sql).not.toContain('clientId" = '); // un-assumed Gifsy → not tenant-pinned (same as kycTenantFilter)
    });

    it('A5 routing: a pinned caller is tenant-scoped; a DB error is the flag-read 503', async () => {
      const pinned = { ...gifsy, assumed: true } as JwtPayload;
      route(OFF, null);
      seed({});
      await service.gstDetails(pinned, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' } as never);
      const q = mockPrisma.$queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
      expect(q.sql).toContain('u."clientId" = ');
      expect(q.values).toEqual(['s1', 'bajaj']);
      mockPrisma.$queryRaw.mockRejectedValueOnce(new Error('db down'));
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' } as never),
      ).rejects.toThrow("Couldn't load KYC settings — retry");
    });
  });

  // ─── Owner addendum 2026-11-28: own GSTIN in an UNREGISTERED-locked group ──
  describe('own-GSTIN child vs the group classification lock (owner 2026-11-28)', () => {
    const OWN_GSTIN = '27ABCDE1234F1Z5';
    const helperMod = () => import('../common/partner-group.helper');
    const gstinMod = () => import('../common/group-gstin');
    const spies: jest.SpyInstance[] = [];
    afterEach(() => {
      while (spies.length) spies.pop()!.mockRestore();
    });
    const lockTo = async (gst: string, src = 'sib-old', entityType = 'INDIVIDUAL') => {
      spies.push(
        jest
          .spyOn(await helperMod(), 'resolveGroupClassification')
          .mockResolvedValue({ entityType, gstRegistrationType: gst, sourcePartnerId: src } as never),
      );
    };
    type GG = {
      gstin: string;
      pan: string;
      sourcePartnerId: string;
      registrationType?: 'REGULAR' | 'COMPOSITE' | null;
      registrationTypeSourcePartnerId?: string | null;
    };
    /** resolveGroupGstin spy; honours `excludePartnerId` like the real one (`whenExcluded` = the next source). */
    const groupGstin = async (v: GG | null, whenExcluded: GG | null = null) => {
      const full = (x: GG | null) => (x ? { registrationType: null, registrationTypeSourcePartnerId: null, ...x } : null);
      const s = jest
        .spyOn(await gstinMod(), 'resolveGroupGstin')
        .mockImplementation(async (_db, _c, _p, opts) =>
          v && opts?.excludePartnerId && opts.excludePartnerId === v.sourcePartnerId ? full(whenExcluded) : full(v),
        );
      spies.push(s);
      return s;
    };
    const seedGst = (partner: Record<string, unknown>) => {
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce({
        id: 's1',
        proposedPartner: null,
        partner: { id: 'p1', clientId: 'bajaj', gstNumber: OWN_GSTIN, outlets: [{ parentId: 'grp-1' }], ...partner },
      });
      mockPrisma.channelPartner.update.mockResolvedValue({});
    };

    it('gstDetails: own GSTIN + UNREGISTERED group lock → REGULAR / COMPOSITE allowed (Entity Type still locked)', async () => {
      await lockTo('UNREGISTERED');
      await groupGstin(null);
      seedGst({});
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).resolves.toMatchObject({ gstRegistrationType: 'REGULAR' });
      seedGst({});
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'COMPOSITE' } as never),
      ).resolves.toBeDefined();
      seedGst({});
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'PARTNERSHIP', gstRegistrationType: 'REGULAR' } as never),
      ).rejects.toThrow('Classification is locked to the group');
      // no own GSTIN and no group GSTIN → only Unregistered (the precise message)
      seedGst({ gstNumber: null });
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).rejects.toThrow('This outlet has no GSTIN — GST Registration Type must be Unregistered.');
    });

    it('gstDetails flag OFF: the UNREGISTERED lock still refuses REGULAR (byte-identical)', async () => {
      setFlag(OFF);
      await lockTo('UNREGISTERED');
      const g = await groupGstin(null);
      seedGst({});
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).rejects.toThrow('Classification is locked to the group');
      expect(g).not.toHaveBeenCalled();
    });

    const seedGroupedApprove = (partner: Record<string, unknown>) => {
      const subRow = {
        id: 's1', userId: 'user1', status: 'PENDING_GIFSY', partnerId: 'p-child', proposedPartner: null,
        user: { name: 'n', phone: 'p' },
        partner: {
          userId: 'owner-9', clientId: 'bajaj', isParent: false, entityType: 'INDIVIDUAL', ownerName: 'o',
          phone: '9000011111', gstNumber: OWN_GSTIN, gstRegistrationType: 'REGULAR', ...partner,
          outlets: [{ id: 'outlet-1', isPrimary: true, deletedAt: null, parentId: 'grp-1', reKycFlags: null }],
        },
      };
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(subRow);
      mockTx.kycSubmission.findFirst.mockResolvedValueOnce(subRow);
      mockTx.kycVerificationItem.findMany.mockResolvedValueOnce([]);
      mockTx.kycVerificationItem.updateMany.mockResolvedValueOnce({ count: 0 });
      mockTx.kycVerificationItem.createMany.mockResolvedValueOnce({ count: 7 });
      mockTx.kycVerificationItem.findMany.mockResolvedValueOnce(
        KYC_FIELD_KEYS.map((k) => ({ fieldKey: k, decision: 'APPROVED' as const })),
      );
      mockTx.kycSubmission.updateMany.mockResolvedValueOnce({ count: 1 });
      mockTx.user.findUnique.mockResolvedValueOnce({ phone: '9000011111', clientId: 'bajaj' });
      mockTx.channelPartner.findUnique.mockResolvedValueOnce({ phone: '9000011111' });
      mockTx.wallet.findFirst.mockResolvedValueOnce(null);
      mockTx.wallet.create.mockResolvedValueOnce({ id: 'w1' });
      mockTx.user.update.mockResolvedValueOnce({});
      mockTx.outlet.updateMany.mockResolvedValueOnce({ count: 1 });
      mockTx.kycStatusHistory.create.mockResolvedValueOnce({});
      mockTx.auditLog.create.mockResolvedValueOnce({});
    };

    it('approve: own-GSTIN child set REGULAR in an UNREGISTERED-locked group is approved and keeps REGULAR', async () => {
      await lockTo('UNREGISTERED');
      await groupGstin(null);
      seedGroupedApprove({});
      await expect(service.approve(gifsy, 's1')).resolves.toBeDefined();
      // the lock did NOT overwrite the child's own registration type
      const classWrites = mockTx.channelPartner.update.mock.calls.filter((c) => 'gstRegistrationType' in c[0].data);
      expect(classWrites).toHaveLength(0);
      expect(mockTx.kycSubmission.updateMany).toHaveBeenCalled();
    });

    it('approve: own-GSTIN child still UNREGISTERED → §6.6 blocks with the clear message (no silent pass)', async () => {
      await lockTo('UNREGISTERED');
      await groupGstin(null);
      seedGroupedApprove({ gstRegistrationType: 'UNREGISTERED' });
      await expect(service.approve(gifsy, 's1')).rejects.toThrow(/has a GSTIN — set GST Registration Type/);
      expect(mockTx.kycSubmission.updateMany).not.toHaveBeenCalled();
    });

    it('the lock MOVES to the approved own-GSTIN child (no parent GSTIN): getOne lock + a later non-GST child inherits REGULAR', async () => {
      await lockTo('UNREGISTERED', 'sib-old');
      // D2: the approved own-GSTIN child set the group's type when it was approved holding the group GSTIN
      await groupGstin({
        gstin: OWN_GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'child-gst',
        registrationType: 'REGULAR', registrationTypeSourcePartnerId: 'child-gst',
      });
      // the type-setting outlet's Entity Type
      mockPrisma.channelPartner.findFirst.mockImplementation(async (a: { where?: { id?: string } }) =>
        a?.where?.id === 'child-gst' ? { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } : null,
      );
      // later non-GST child (brand-new, grouped) → created with the moved lock
      primeNew({ parentId: 'grp-1' });
      mockPrisma.channelPartner.findFirst.mockImplementation(async (a: { where?: { id?: string } }) =>
        a?.where?.id === 'child-gst' ? { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } : null,
      );
      await service.create(isr, {
        ...baseDto,
        panNumber: 'ABCDE1234F',
        govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
        documents: [regDoc('GOVREG_FSSAI_LICENSE')],
      } as never);
      expect(createdPartner()).toMatchObject({ entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' });
      // its gst-details: REGULAR (group GSTIN) allowed, UNREGISTERED now refused by the moved lock
      seedGst({ id: 'cp-new', gstNumber: null });
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).resolves.toBeDefined();
      seedGst({ id: 'cp-new', gstNumber: null });
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' } as never),
      ).rejects.toThrow('Classification is locked to the group');
    });

    it('resolveGroupGstin (Step-0, real) returns the approved own-GSTIN child when the parent has none', async () => {
      const { resolveGroupGstin } = jest.requireActual('../common/group-gstin') as typeof import('../common/group-gstin');
      const db = {
        channelPartner: {
          findFirst: jest.fn().mockResolvedValue({ id: 'parent-1', gstNumber: null }),
          findMany: jest.fn().mockResolvedValue([{ id: 'child-gst', gstNumber: OWN_GSTIN }]),
        },
      };
      await expect(resolveGroupGstin(db as never, 'bajaj', 'grp-1')).resolves.toMatchObject({
        gstin: OWN_GSTIN,
        pan: 'ABCDE1234F',
        sourcePartnerId: 'child-gst',
      });
    });

    const lockOf = (svc: KycService) =>
      (
        svc as unknown as {
          groupClassificationLock: (db: unknown, c: string, p: string) => Promise<{ lock: unknown }>;
        }
      ).groupClassificationLock(mockPrisma, 'bajaj', 'grp-1');

    it('parent GSTIN present → the parent’s GSTIN wins; the TYPE comes from the first outlet approved holding it (D2), not the parent’s column', async () => {
      await lockTo('UNREGISTERED', 'sib-old');
      await groupGstin({
        gstin: '27PQRST6789K1Z2', pan: 'PQRST6789K', sourcePartnerId: 'parent-1',
        registrationType: 'COMPOSITE', registrationTypeSourcePartnerId: 'sib-typed',
      });
      mockPrisma.channelPartner.findFirst.mockImplementation(async (a: { where?: { id?: string } }) =>
        a?.where?.id === 'parent-1'
          ? { entityType: 'PARTNERSHIP', gstRegistrationType: 'REGULAR' }
          : a?.where?.id === 'sib-typed'
            ? { entityType: 'PROPRIETORSHIP' }
            : null,
      );
      const res = await lockOf(service);
      expect(res.lock).toEqual({ entityType: 'PROPRIETORSHIP', gstRegistrationType: 'COMPOSITE', sourcePartnerId: 'sib-typed' });
    });

    it('D2: a group GSTIN with NO registration type yet imposes no Regular/Composition (lock → UNREGISTERED)', async () => {
      await lockTo('REGULAR', 'legacy-sib');
      await groupGstin({ gstin: '27PQRST6789K1Z2', pan: 'PQRST6789K', sourcePartnerId: 'parent-1' });
      const res = await lockOf(service);
      expect(res.lock).toEqual({ entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED', sourcePartnerId: 'legacy-sib' });
      // a later non-GST child is created UNREGISTERED (Lane D flags it until a type is set)
      primeNew({ parentId: 'grp-1' });
      await service.create(isr, {
        ...baseDto,
        panNumber: 'PQRST6789K',
        govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
        documents: [regDoc('GOVREG_FSSAI_LICENSE')],
      } as never);
      expect(createdPartner()).toMatchObject({ gstRegistrationType: 'UNREGISTERED' });
    });

    it('D2: the first own-GSTIN child holding the group GSTIN may still pick REGULAR (sets the type)', async () => {
      await lockTo('REGULAR', 'legacy-sib');
      await groupGstin({ gstin: OWN_GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'parent-1' });
      seedGst({});
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).resolves.toBeDefined();
    });

    it('flag OFF: the lock is resolveGroupClassification unchanged (group GSTIN never consulted)', async () => {
      setFlag(OFF);
      await lockTo('UNREGISTERED', 'sib-old');
      const g = await groupGstin({ gstin: OWN_GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'child-gst' });
      const res = await (
        service as unknown as {
          groupClassificationLock: (db: unknown, c: string, p: string) => Promise<{ lock: unknown }>;
        }
      ).groupClassificationLock(mockPrisma, 'bajaj', 'grp-1');
      expect(res.lock).toEqual({ entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED', sourcePartnerId: 'sib-old' });
      expect(g).not.toHaveBeenCalled();
    });

    // ── Audit fixes 2026-11-28 ──────────────────────────────────────────────
    const detailSub = (partner: Record<string, unknown>, proposed: unknown = null) => ({
      id: 's1', userId: 'isr1', partnerId: 'p-child', outletId: null, proposedPartner: proposed,
      kycVariant: 'STANDARD', submitterManagerChain: [], statusHistory: [], verificationItems: [],
      user: { id: 'isr1', name: 'Isha', phone: '1', role: 'SALES_ISR' }, documents: [],
      partner: {
        clientId: 'bajaj', gstNumber: OWN_GSTIN, gstRegistrationType: 'UNREGISTERED', panNumber: 'ABCDE1234F',
        outlets: [{ parentId: 'grp-1', isPrimary: true }], ...partner,
      },
    });

    it('#1 getOne classificationLock: ownGstinOverride / noGstinOverride signals (flag ON only)', async () => {
      await lockTo('UNREGISTERED');
      await groupGstin(null);
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({}));
      let res = await service.getOne(gifsy, 's1');
      expect(res.submission.classificationLock).toEqual({
        entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED', sourcePartnerId: 'sib-old',
        ownGstinOverride: true, allowedGstRegistrationTypes: ['REGULAR', 'COMPOSITE'], groupGstinExists: false,
      });
      spies.pop()!.mockRestore();
      spies.pop()!.mockRestore();
      await lockTo('REGULAR');
      await groupGstin(null);
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({ gstNumber: null, gstRegistrationType: 'REGULAR' }));
      res = await service.getOne(gifsy, 's1');
      expect(res.submission.classificationLock).toMatchObject({
        gstRegistrationType: 'REGULAR', noGstinOverride: true, allowedGstRegistrationTypes: ['UNREGISTERED'],
      });
      // flag OFF → the plain lock (shape unchanged)
      setFlag(OFF);
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({}));
      res = await service.getOne(gifsy, 's1');
      expect(res.submission.classificationLock).toEqual({
        entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR', sourcePartnerId: 'sib-old',
      });
    });

    it('#2/#4 approval: a child CLEARING the group’s only GSTIN cannot stay REGULAR — no REGULAR write, clear 400', async () => {
      await lockTo('REGULAR', 'p-child');
      // resolveGroupGstin still sees the child itself (its live GSTIN) — it must be excluded while being cleared
      await groupGstin({ gstin: OWN_GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'p-child' }); // excluded → none
      seedGroupedApprove({ gstRegistrationType: 'REGULAR' });
      // replace the seeded submission loads with one that stages the GSTIN clear
      mockPrisma.kycSubmission.findFirst.mockReset();
      mockTx.kycSubmission.findFirst.mockReset();
      const subRow = {
        id: 's1', userId: 'user1', status: 'PENDING_GIFSY', partnerId: 'p-child',
        proposedPartner: { gstNumber: null }, user: { name: 'n', phone: 'p' },
        partner: {
          userId: 'owner-9', clientId: 'bajaj', isParent: false, entityType: 'INDIVIDUAL', ownerName: 'o',
          phone: '9000011111', gstNumber: OWN_GSTIN, gstRegistrationType: 'REGULAR',
          outlets: [{ id: 'outlet-1', isPrimary: true, deletedAt: null, parentId: 'grp-1', reKycFlags: null }],
        },
      };
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(subRow);
      mockTx.kycSubmission.findFirst.mockResolvedValueOnce(subRow);
      await expect(service.approve(gifsy, 's1')).rejects.toThrow(
        'This outlet has no GSTIN and the group has none — set GST Registration Type to Unregistered.',
      );
      expect(mockTx.kycSubmission.updateMany).not.toHaveBeenCalled();
      const regularWrites = mockTx.channelPartner.update.mock.calls.filter(
        (c) => c[0].data.gstRegistrationType === 'REGULAR',
      );
      expect(regularWrites).toHaveLength(0);
    });

    it('#4 ensureGroupClassification: a REGULAR lock from a no-GSTIN sibling is never written when no GSTIN exists', async () => {
      await lockTo('REGULAR', 'legacy-sib');
      await groupGstin(null);
      mockTx.channelPartner.update.mockResolvedValue({});
      const submission = {
        partnerId: 'p-child',
        proposedPartner: null,
        partner: { clientId: 'bajaj', entityType: null, gstRegistrationType: null, gstNumber: null, outlets: [{ parentId: 'grp-1' }] },
      };
      await (
        service as unknown as { ensureGroupClassification: (tx: unknown, s: unknown) => Promise<boolean> }
      ).ensureGroupClassification(mockTx, submission);
      expect(mockTx.channelPartner.update).toHaveBeenCalledWith({
        where: { id: 'p-child' },
        data: { entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' },
      });
    });

    it('#2 gstDetails: a staged GSTIN clear excludes the outlet itself as the group GSTIN source', async () => {
      await lockTo('REGULAR', 'p1');
      const g = await groupGstin({ gstin: OWN_GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'p1' });
      const seedClear = () => {
        mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce({
          id: 's1',
          proposedPartner: { gstNumber: null },
          partner: { id: 'p1', clientId: 'bajaj', gstNumber: OWN_GSTIN, outlets: [{ parentId: 'grp-1' }] },
        });
        mockPrisma.channelPartner.update.mockResolvedValue({});
      };
      seedClear();
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).rejects.toThrow('This outlet has no GSTIN — GST Registration Type must be Unregistered.');
      seedClear();
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' } as never),
      ).resolves.toBeDefined();
      // the shared resolver was asked for "the group after this approval" (self excluded)
      expect(g.mock.calls.some((c) => c[3]?.excludePartnerId === 'p1')).toBe(true);
      // another approved sibling with a GSTIN exists → that one is the group GSTIN → REGULAR allowed
      g.mockRestore();
      spies.splice(spies.indexOf(g), 1);
      await groupGstin(
        { gstin: OWN_GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'p1' },
        // D2: sib-2 set the group's type (REGULAR) when approved holding this GSTIN
        {
          gstin: '27ABCDE1234F2Z4', pan: 'ABCDE1234F', sourcePartnerId: 'sib-2',
          registrationType: 'REGULAR', registrationTypeSourcePartnerId: 'sib-2',
        },
      );
      seedClear();
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR' } as never),
      ).resolves.toBeDefined();
    });

    it('#2 re-KYC staging: clearing the group’s only GSTIN (self as source) stages UNREGISTERED', async () => {
      await groupGstin({ gstin: GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'cp-1' });
      primeReKyc({
        flags: { gstCertificate: true, gstNumber: true, panNumber: true },
        priorDocs: [{ documentType: 'GST_CERTIFICATE' }],
        parentId: 'grp-1',
      });
      await service.create(isr, {
        ...baseDto,
        panNumber: 'ABCDE1234F',
        govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
        documents: [regDoc('GOVREG_FSSAI_LICENSE')],
      } as never);
      expect(stagedProposal()).toMatchObject({ gstNumber: null, gstRegistrationType: 'UNREGISTERED' });
    });

    it('#5 the carried type comes from the last ACCEPTED submission, not a later rejected FSSAI attempt', async () => {
      primeReKyc({ flags: { storeBoardPhoto: true }, priorDocs: [] });
      const doc = (documentType: string, key: string, metadata: unknown = null) => ({
        id: key, documentType, metadata, createdAt: new Date('2026-10-01T00:00:00Z'),
        fileUrl: `https://storage.googleapis.com/bucket/${KEY(key)}`, fileKey: KEY(key),
        fileName: null, mimeType: null, fileSizeBytes: null,
      });
      mockPrisma.kycSubmission.findFirst.mockImplementation(async (a: { where?: { OR?: unknown } }) =>
        a?.where?.OR
          ? { id: 'sub-approved', documents: [doc('GST_CERTIFICATE', 'approved-gst')] }
          : { id: 'sub-rejected', documents: [doc('GOVREG_FSSAI_LICENSE', 'rejected-fssai', { govRegistrationNumber: '12345678901234' })] },
      );
      await service.create(isr, { ...baseDto, gstNumber: GSTIN, panNumber: 'ABCDE1234F', documents: [{ type: 'STORE_BOARD_PHOTO', fileKey: KEY('board') }] } as never);
      const acceptedQuery = mockPrisma.kycSubmission.findFirst.mock.calls.find((c) => c[0]?.where?.OR)![0];
      expect(acceptedQuery.where.OR[0]).toEqual({ status: { in: ['APPROVED', 'RE_KYC_REQUIRED'] } });
      // GST stays: no clear / UNREGISTERED staged; the approved GST certificate is carried, the rejected FSSAI is not
      expect(stagedProposal()).not.toHaveProperty('gstNumber', null);
      expect(stagedProposal()).not.toHaveProperty('gstRegistrationType');
      expect(txDocCalls()).toEqual([expect.objectContaining({ documentType: 'GST_CERTIFICATE', fileKey: KEY('approved-gst') })]);
      expect(postTxDocCalls().some((d) => d.documentType === 'GOVREG_FSSAI_LICENSE')).toBe(false);
    });

    it('#6 a carried number on a group DEPARTURE is re-validated standalone (lock → check → row, in the tx)', async () => {
      primeReKyc({
        flags: { panNumber: true },
        priorDocs: [{ documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' } }],
        stored: { gstNumber: null },
        parentId: 'grp-1',
      });
      const dep = jest
        .spyOn(service as unknown as { isGroupDeparture: () => Promise<boolean> }, 'isGroupDeparture')
        .mockResolvedValue(true);
      spies.push(dep);
      const order: string[] = [];
      mockTx.$executeRaw.mockImplementation(async (...a: unknown[]) => {
        if (a.slice(1).some((v) => String(v).startsWith('GOVREG|'))) order.push('lock');
      });
      mockTx.$queryRaw.mockImplementation(async (sq: string[]) => {
        if (sq.join('?').includes('kyc_documents')) order.push('check');
        return [{ partnerId: 'cp-outside' }];
      });
      mockTx.outlet.findFirst.mockResolvedValue({ outletCode: 'OUT-5', name: 'Outside' });
      await expect(
        service.create(isr, { ...baseDto, panNumber: 'ZZZZZ9999Z', documents: [] } as never),
      ).rejects.toThrow(/Registration No\. 12345678901234 \(FSSAI License\) is already used by outlet OUT-5/);
      expect(order).toEqual(['lock', 'check']);
      const values = mockTx.$queryRaw.mock.calls.find((c) => (c[0] as string[]).join('?').includes('kyc_documents'))!.slice(1);
      expect(values).not.toContain('grp-1');
      expect(mockTx.kycDocument.create).not.toHaveBeenCalled();
    });

    // ── Audit round 2 + UI audit ────────────────────────────────────────────
    const departing = () => {
      const dep = jest
        .spyOn(service as unknown as { isGroupDeparture: () => Promise<boolean> }, 'isGroupDeparture')
        .mockResolvedValue(true);
      spies.push(dep);
      return dep;
    };

    it('R2#1 departure: ensureGroupClassification applies NO group lock to a departing outlet', async () => {
      await lockTo('REGULAR', 'sib');
      await groupGstin({ gstin: OWN_GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'sib', registrationType: 'REGULAR', registrationTypeSourcePartnerId: 'sib' });
      departing();
      mockTx.channelPartner.update.mockResolvedValue({});
      await (
        service as unknown as { ensureGroupClassification: (tx: unknown, s: unknown) => Promise<boolean> }
      ).ensureGroupClassification(mockTx, {
        partnerId: 'p-child',
        proposedPartner: { panNumber: 'ZZZZZ9999Z', gstNumber: null, gstRegistrationType: 'UNREGISTERED' },
        partner: { clientId: 'bajaj', entityType: 'PARTNERSHIP', gstRegistrationType: 'UNREGISTERED', gstNumber: null, outlets: [{ parentId: 'grp-1' }] },
      });
      expect(mockTx.channelPartner.update).not.toHaveBeenCalled();
    });

    it('R2#1 departure: gstDetails + getOne signals treat a departing outlet as ungrouped (no lock, Unregistered only)', async () => {
      await lockTo('REGULAR', 'sib', 'PROPRIETORSHIP');
      await groupGstin({ gstin: OWN_GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'sib', registrationType: 'REGULAR', registrationTypeSourcePartnerId: 'sib' });
      departing();
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce({
        id: 's1',
        proposedPartner: { panNumber: 'ZZZZZ9999Z' },
        partner: { id: 'p1', clientId: 'bajaj', gstNumber: null, outlets: [{ parentId: 'grp-1' }] },
      });
      mockPrisma.channelPartner.update.mockResolvedValue({});
      // a different Entity Type is fine (no group lock once departing); Unregistered is the only valid type
      await expect(
        service.gstDetails(gifsy, 's1', { entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED' } as never),
      ).resolves.toBeDefined();
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(
        detailSub({ gstNumber: null, gstRegistrationType: 'UNREGISTERED' }, { panNumber: 'ZZZZZ9999Z' }),
      );
      const res = await service.getOne(gifsy, 's1');
      expect(res.submission.classificationLock).toBeNull();
      expect(res.submission.govRegClassification).toEqual({
        allowedGstRegistrationTypes: ['UNREGISTERED'],
        groupGstinExists: false,
        entityTypeLocked: null,
      });
    });

    it('UI-A getOne: allowed types + groupGstinExists for grouped and UNGROUPED outlets (flag ON); absent when OFF', async () => {
      // ungrouped, own GSTIN → Regular / Composition
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({ outlets: [{ parentId: null, isPrimary: true }] }));
      let res = await service.getOne(gifsy, 's1');
      expect(res.submission.govRegClassification).toEqual({
        allowedGstRegistrationTypes: ['REGULAR', 'COMPOSITE'],
        groupGstinExists: false,
        entityTypeLocked: null,
      });
      // grouped, no own GSTIN, group GSTIN typed REGULAR → REGULAR only; groupGstinExists true
      await lockTo('UNREGISTERED');
      await groupGstin({ gstin: OWN_GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'sib', registrationType: 'REGULAR', registrationTypeSourcePartnerId: 'sib' });
      mockPrisma.channelPartner.findFirst.mockImplementation(async (a: { where?: { id?: string } }) =>
        a?.where?.id === 'sib' ? { entityType: 'INDIVIDUAL' } : null,
      );
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({ gstNumber: null }));
      res = await service.getOne(gifsy, 's1');
      expect(res.submission.govRegClassification).toMatchObject({ allowedGstRegistrationTypes: ['REGULAR'], groupGstinExists: true });
      expect(res.submission.classificationLock).toMatchObject({ gstRegistrationType: 'REGULAR', allowedGstRegistrationTypes: ['REGULAR'], groupGstinExists: true });
      setFlag(OFF);
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({}));
      res = await service.getOne(gifsy, 's1');
      expect(res.submission).not.toHaveProperty('govRegClassification');
    });

    it('R2#5 create: an own-GSTIN child under an UNREGISTERED lock is born with NO type (reviewer picks), not UNREGISTERED', async () => {
      await lockTo('UNREGISTERED', 'sib');
      await groupGstin(null);
      primeNew({ parentId: 'grp-1' });
      await service.create(isr, {
        ...baseDto,
        gstNumber: GSTIN,
        govRegistration: { type: 'GST_CERTIFICATE' },
        documents: [regDoc('GST_CERTIFICATE')],
      } as never);
      expect(createdPartner().entityType).toBe('INDIVIDUAL');
      expect(createdPartner().gstRegistrationType).toBeUndefined(); // null → not written
    });

    it('R2#4 approval re-checks the registration number under the lock; another holder → 400, nothing approved', async () => {
      seedGroupedApprove({});
      mockTx.kycDocument.findMany.mockResolvedValue([
        { kycSubmissionId: 's1', documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' }, createdAt: new Date() },
      ]);
      mockTx.$queryRaw.mockImplementation(async (sq: string[]) =>
        sq.join('?').includes('kyc_documents') ? [{ partnerId: 'cp-other' }] : [],
      );
      mockTx.outlet.findFirst.mockResolvedValue({ outletCode: 'OUT-8', name: 'Other Shop' });
      await expect(service.approve(gifsy, 's1')).rejects.toThrow(/Registration No\. 12345678901234 \(FSSAI License\) is already used by outlet OUT-8/);
      // round 3 #4: the locked check runs in the global lock order (after the identity locks) — it throws inside the
      // approval transaction, so the status flip rolls back with it; the owner is never activated.
      expect(mockTx.user.update).not.toHaveBeenCalled();
      const holderVals = mockTx.$queryRaw.mock.calls.find((c) => (c[0] as string[]).join('?').includes('kyc_documents'))!.slice(1);
      expect(holderVals).toEqual(expect.arrayContaining(['p-child', 'grp-1']));
    });

    it('R2#2 Others uniqueness is NAME + number (create passes the name into the lock key)', async () => {
      primeNew();
      await service.create(isr, {
        ...baseDto,
        panNumber: 'ABCDE1234F',
        govRegistration: { type: 'GOVREG_OTHER', number: 'dl-9', name: '  Drug   licence ' },
        documents: [regDoc('GOVREG_OTHER')],
      } as never);
      expect(mockTx.$executeRaw.mock.calls.some((c) => c.includes('GOVREG|bajaj|GOVREG_OTHER|DL-9|DRUG LICENCE'))).toBe(true);
    });

    it('R2#6 getOne: a failed flag read is a 503, never a silent OFF', async () => {
      mockPrisma.client.findUnique.mockRejectedValue(new Error('db down')); // round 3 #2: fresh read, DB error only
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({}));
      const err = await service.getOne(gifsy, 's1').catch((e: unknown) => e);
      expect((err as { getStatus?: () => number }).getStatus?.()).toBe(503);
      expect((err as Error).message).toBe("Couldn't load KYC settings — retry");
    });

    it('Parent type: getOne of a child flags parentRegistrationTypeMissing when the parent is the GSTIN source with no type', async () => {
      await groupGstin({ gstin: OWN_GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'grp-1' }); // parent = group key
      mockPrisma.channelPartner.findFirst.mockImplementation(async (a: { where?: { id?: string } }) =>
        a?.where?.id === 'grp-1' ? { partnerCode: 'PAR-001', businessName: 'Parent Co' } : null,
      );
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({ gstNumber: null }));
      const res = await service.getOne(gifsy, 's1');
      expect(res.submission).toMatchObject({
        parentRegistrationTypeMissing: true,
        parentRegistrationTypeMessage:
          "Parent PAR-001's GST Registration Type isn't set — Gifsy must set Regular/Composition on the parent before children can be invoiced with GST.",
      });
      // typed group → no flag
      spies.pop()!.mockRestore();
      await groupGstin({ gstin: OWN_GSTIN, pan: 'ABCDE1234F', sourcePartnerId: 'grp-1', registrationType: 'REGULAR', registrationTypeSourcePartnerId: 'grp-1' });
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({ gstNumber: null }));
      const res2 = await service.getOne(gifsy, 's1');
      expect(res2.submission).not.toHaveProperty('parentRegistrationTypeMissing');
    });

    it('R3#3 verifyField: the last field approved but the registration number is held elsewhere → HOLD (decision kept)', async () => {
      mockTx.kycSubmission.findFirst.mockResolvedValueOnce({
        id: 's1', userId: 'user1', status: 'PENDING_GIFSY', partnerId: 'p-child', proposedPartner: null,
        user: { name: 'n', phone: 'p' },
        partner: {
          clientId: 'bajaj', entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED', gstNumber: null,
          outlets: [{ id: 'outlet-1', isPrimary: true, deletedAt: null, parentId: null, reKycFlags: null }],
        },
      });
      mockTx.kycVerificationItem.upsert.mockResolvedValueOnce({});
      mockTx.kycVerificationItem.findMany.mockResolvedValueOnce(
        KYC_FIELD_KEYS.map((k) => ({ fieldKey: k, decision: 'APPROVED' as const })),
      );
      mockTx.kycDocument.findMany.mockResolvedValue([
        { kycSubmissionId: 's1', documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' }, createdAt: new Date() },
      ]);
      mockTx.$queryRaw.mockImplementation(async (sq: string[]) =>
        sq.join('?').includes('kyc_documents') ? [{ partnerId: 'cp-other' }] : [],
      );
      mockTx.outlet.findFirst.mockResolvedValue({ outletCode: 'OUT-8', name: 'Other Shop' });
      const res = await service.verifyField(gifsy, 's1', { fieldKey: 'PAYMENT', decision: 'APPROVED' } as never);
      expect(res).toMatchObject({
        derivedStatus: 'PENDING_GIFSY',
        registrationMessage: expect.stringContaining('Registration No. 12345678901234 (FSSAI License) is already used by outlet OUT-8 (Other Shop)'),
      });
      expect(mockTx.kycVerificationItem.upsert).toHaveBeenCalled(); // the reviewer's decision persists
      expect(mockTx.kycSubmission.updateMany).not.toHaveBeenCalled();
      // the pre-check takes NO advisory lock (the locked check lives in the approval's global lock order)
      expect(mockTx.$executeRaw.mock.calls.some((c) => c.slice(1).some((v) => String(v).startsWith('GOVREG|')))).toBe(false);
    });

    it('R3#4 create: a lock conflict (40P01) on the registration-number lock → a clear 409 "Please retry"', async () => {
      primeNew();
      mockTx.$executeRaw.mockImplementation(async (_sq: string[], ...vals: unknown[]) => {
        if (vals.some((v) => String(v).startsWith('GOVREG|'))) {
          throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        }
      });
      const err = await service
        .create(isr, {
          ...baseDto,
          panNumber: 'ABCDE1234F',
          govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
          documents: [regDoc('GOVREG_FSSAI_LICENSE')],
        } as never)
        .catch((e: unknown) => e);
      expect((err as { getStatus?: () => number }).getStatus?.()).toBe(409);
      expect((err as Error).message).toMatch(/^Please retry/);
    });

    it('R3#4 create: lock order = identity locks → registration-number lock', async () => {
      primeNew();
      const order: string[] = [];
      mockTx.$executeRaw.mockImplementation(async (sq: string[], ...vals: unknown[]) => {
        if (vals.some((v) => String(v).startsWith('GOVREG|'))) order.push('govreg');
        else if (sq.join('?').includes('hashtext(')) order.push('identity');
      });
      await service.create(isr, {
        ...baseDto,
        panNumber: 'ABCDE1234F',
        govRegistration: { type: 'GOVREG_FSSAI_LICENSE', number: '12345678901234' },
        documents: [regDoc('GOVREG_FSSAI_LICENSE')],
      } as never);
      expect(order.indexOf('identity')).toBeGreaterThanOrEqual(0);
      expect(order.lastIndexOf('identity')).toBeLessThan(order.indexOf('govreg'));
    });

    it('UI-B: an OWN-GSTIN child never gets parentRegistrationTypeMissing (it sets the group type itself)', async () => {
      await groupGstin({ gstin: '27PQRST6789K1Z2', pan: 'PQRST6789K', sourcePartnerId: 'grp-1' });
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ partnerCode: 'PAR-001' });
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({})); // own GSTIN
      const res = await service.getOne(gifsy, 's1');
      expect(res.submission).not.toHaveProperty('parentRegistrationTypeMissing');
    });

    it('getOne (flag ON) carries clientName = the record tenant display name; absent when OFF', async () => {
      mockPrisma.client.findUnique.mockImplementation(async (a: { select?: Record<string, boolean> }) =>
        a?.select?.branding ? { internalName: 'Bajaj Consumer Care', branding: { displayName: 'Bajaj' } } : { features: ON },
      );
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({}));
      let res = await service.getOne(gifsy, 's1');
      expect(res.submission).toMatchObject({ clientName: 'Bajaj' });
      setFlag(OFF);
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(detailSub({}));
      res = await service.getOne(gifsy, 's1');
      expect(res.submission).not.toHaveProperty('clientName');
    });

    it('getOne registrationHoldMessage: all fields approved + PENDING_GIFSY + number held elsewhere (no lock); absent otherwise', async () => {
      const allApproved = KYC_FIELD_KEYS.map((k) => ({ fieldKey: k, decision: 'APPROVED', remark: null, source: 'PORTAL', verifiedAt: null }));
      const held = () => ({
        ...detailSub({ outlets: [{ parentId: null, isPrimary: true }] }),
        status: 'PENDING_GIFSY',
        verificationItems: allApproved,
      });
      mockPrisma.kycDocument.findMany.mockResolvedValue([
        { kycSubmissionId: 's1', documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' }, createdAt: new Date() },
      ]);
      mockPrisma.$queryRaw.mockImplementation(async (sq: string[]) =>
        sq.join('?').includes('kyc_documents') ? [{ partnerId: 'cp-other' }] : [],
      );
      mockPrisma.outlet.findFirst.mockResolvedValue({ outletCode: 'OUT-8', name: 'Other Shop' });
      mockPrisma.$executeRaw.mockClear();
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(held());
      let res = await service.getOne(gifsy, 's1');
      expect(res.submission.registrationHoldMessage).toBe(
        'Registration No. 12345678901234 (FSSAI License) is already used by outlet OUT-8 (Other Shop). Each outlet needs its own registration unless they are in the same group.',
      );
      expect(mockPrisma.$executeRaw).not.toHaveBeenCalled(); // recomputed on load without locks
      // a field still pending → no key
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce({ ...held(), verificationItems: allApproved.slice(1) });
      res = await service.getOne(gifsy, 's1');
      expect(res.submission).not.toHaveProperty('registrationHoldMessage');
      // nobody holds it → no key
      mockPrisma.$queryRaw.mockResolvedValue([]);
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(held());
      res = await service.getOne(gifsy, 's1');
      expect(res.submission).not.toHaveProperty('registrationHoldMessage');
      // flag OFF → no key
      setFlag(OFF);
      mockPrisma.$queryRaw.mockResolvedValue([{ partnerId: 'cp-other' }]);
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(held());
      res = await service.getOne(gifsy, 's1');
      expect(res.submission).not.toHaveProperty('registrationHoldMessage');
    });

    it('R4: govRegApprovalBlock reads through the APPROVAL transaction client, not the root client', async () => {
      const tx = {
        channelPartner: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
        outlet: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      mockPrisma.channelPartner.findFirst.mockClear();
      mockPrisma.channelPartner.findMany.mockClear();
      const msg = await (
        service as unknown as {
          govRegApprovalBlock: (s: unknown, on: boolean, db: unknown) => Promise<string | null>;
        }
      ).govRegApprovalBlock(
        {
          partnerId: 'p-child',
          proposedPartner: null,
          partner: { clientId: 'bajaj', gstRegistrationType: 'REGULAR', gstNumber: null, outlets: [{ parentId: 'grp-1' }] },
        },
        true,
        tx,
      );
      expect(msg).toBe('This outlet has no GSTIN and the group has none — set GST Registration Type to Unregistered.');
      expect(tx.channelPartner.findMany).toHaveBeenCalled(); // resolveGroupGstin members, via tx
      expect(mockPrisma.channelPartner.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.channelPartner.findFirst).not.toHaveBeenCalled();
    });

    describe('POST /kyc/parents/:parentId/gst-registration-type', () => {
      it('round 3 #5: invoices already issued this month for the group → still saved, appliesFrom + message say so', async () => {
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce({
          id: 'par-1', clientId: 'bajaj', gstNumber: '27PQRST6789K1Z2', gstRegistrationType: null, partnerCode: 'PAR-001',
          onboardedAt: new Date('2026-10-01T00:00:00Z'), isActive: true,
        });
        await groupGstin({ gstin: '27PQRST6789K1Z2', pan: 'PQRST6789K', sourcePartnerId: 'par-1' });
        mockTx.channelPartner.findFirst.mockResolvedValue({ gstRegistrationType: null }); // A1 in-tx re-read
        mockTx.channelPartner.update.mockResolvedValue({});
        mockTx.auditLog.create.mockResolvedValue({});
        mockTx.outlet.findMany.mockResolvedValue([{ outletCode: 'K1' }, { outletCode: 'K2' }]);
        mockTx.autoInvoice.count.mockResolvedValue(2);
        const res = await service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'COMPOSITE' });
        expect(res).toMatchObject({
          gstRegistrationType: 'COMPOSITE',
          appliesFrom: "next invoices; this month's issued invoices keep their type",
        });
        expect(res.message).toContain("this month's 2 issued invoice(s) for the group keep their type");
        const where = mockTx.autoInvoice.count.mock.calls[0][0].where;
        expect(where).toMatchObject({ clientId: 'bajaj', outletCode: { in: ['K1', 'K2'] }, voidedAt: null });
        expect(where.period).toMatch(/^\d{4}-\d{2}$/);
        expect(mockTx.channelPartner.update).toHaveBeenCalled(); // still applied
      });

      const parentRow = (over: Record<string, unknown> = {}) => ({
        id: 'par-1', clientId: 'bajaj', gstNumber: '27PQRST6789K1Z2', gstRegistrationType: null, partnerCode: 'PAR-001',
        onboardedAt: new Date('2026-10-01T00:00:00Z'), isActive: true, ...over,
      });
      it('sets REGULAR on a GSTIN parent + writes an audit row (one tx)', async () => {
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce(parentRow());
        await groupGstin({ gstin: '27PQRST6789K1Z2', pan: 'PQRST6789K', sourcePartnerId: 'par-1' });
        mockTx.channelPartner.findFirst.mockResolvedValue({ gstRegistrationType: null }); // A1 in-tx re-read
        mockTx.channelPartner.update.mockResolvedValue({});
        mockTx.auditLog.create.mockResolvedValue({});
        mockTx.outlet.findMany.mockResolvedValue([{ outletCode: 'K1' }]);
        mockTx.autoInvoice.count.mockResolvedValue(0);
        await expect(service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'REGULAR' })).resolves.toEqual({
          parentId: 'par-1', gstRegistrationType: 'REGULAR', previous: null, message: 'Parent PAR-001 GST Registration Type set to Regular.',
          headline: 'Parent PAR-001 GST Registration Type set to Regular.',
          updatedChildren: [],
          unregisteredChildren: [],
          invalidGstinChildren: [],
          panMismatchChildren: [],
          noTypeChildren: [],
        });
        // round 3 #5: serialized with group approvals (group-classification lock) and re-resolved under it
        expect(mockTx.$executeRaw).toHaveBeenCalled();
        expect(mockTx.channelPartner.update).toHaveBeenCalledWith({ where: { id: 'par-1' }, data: { gstRegistrationType: 'REGULAR' } });
        expect(mockTx.auditLog.create.mock.calls[0][0].data).toMatchObject({
          action: 'UPDATE', entityType: 'CHANNEL_PARTNER', entityId: 'par-1', actorId: 'admin1',
          oldValues: { gstRegistrationType: null }, newValues: { gstRegistrationType: 'REGULAR' },
        });
        expect(mockPrisma.channelPartner.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'par-1', isParent: true, deletedAt: null });
      });
      it('refuses: non-Gifsy, flag OFF, parent without a valid GSTIN, a different type already set by a member, bad value', async () => {
        await expect(service.setParentGstRegistrationType(isr, 'par-1', { gstRegistrationType: 'REGULAR' })).rejects.toThrow(/Gifsy Admin only/);
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce(parentRow({ gstNumber: null }));
        await expect(service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'REGULAR' })).rejects.toThrow(
          'Parent PAR-001 has no valid GSTIN — a GST Registration Type can only be set on a parent with a GSTIN.',
        );
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce(parentRow());
        await groupGstin({ gstin: '27PQRST6789K1Z2', pan: 'PQRST6789K', sourcePartnerId: 'par-1', registrationType: 'COMPOSITE', registrationTypeSourcePartnerId: 'kid-1' });
        await expect(service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'REGULAR' })).rejects.toThrow(
          /already Composition Scheme \(set by the first outlet approved with the group GSTIN\)/,
        );
        // round 3 #5: a MEMBER-set type refuses even the SAME value (the parent follows it)
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce(parentRow());
        await expect(service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'COMPOSITE' })).rejects.toThrow(
          /the parent follows it/,
        );
        // round 3 #5: a parent that is not approved + active would never be used → refused with the reason
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce(parentRow({ onboardedAt: null }));
        await expect(service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'REGULAR' })).rejects.toThrow(
          "Parent PAR-001 isn't approved and active yet",
        );
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce(parentRow({ isActive: false }));
        await expect(service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'REGULAR' })).rejects.toThrow(
          /isn't approved and active yet/,
        );
        await expect(service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'UNREGISTERED' as never })).rejects.toThrow(/REGULAR or COMPOSITE/);
        setFlag(OFF);
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce(parentRow());
        await expect(service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'REGULAR' })).rejects.toThrow(GOV_REG_NOT_ENABLED_MESSAGE);
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce(null);
        await expect(service.setParentGstRegistrationType(gifsy, 'nope', { gstRegistrationType: 'REGULAR' })).rejects.toThrow('Parent not found');
        expect(mockTx.channelPartner.update).not.toHaveBeenCalled();
      });

      // ── Defect 1 (owner 2026-11-29 "Update children too") + dual audit A1/A2/A3/A4/A6/A12 ─────────────────────
      const kid = (id: string, over: Record<string, unknown> = {}, status = 'APPROVED') => ({
        id, gstNumber: null, gstRegistrationType: 'REGULAR', panNumber: 'PQRST6789K', partnerCode: `CP-${id}`, businessName: `Biz ${id}`,
        outlets: [{ outletCode: `OUT-${id}`, name: `Store ${id}`, parentId: 'par-1' }],
        kycSubmissions: [{ status }],
        _count: { kycSubmissions: status === 'APPROVED' ? 1 : 0 },
        ...over,
      });
      /** `txType` = the parent's type as re-read INSIDE the transaction (after the lock) — A1. */
      const primeChildren = async (rows: unknown[], parentOver: Record<string, unknown> = {}, txType: string | null = 'REGULAR') => {
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce(parentRow({ gstRegistrationType: 'REGULAR', ...parentOver }));
        mockTx.channelPartner.findFirst.mockResolvedValue({ gstRegistrationType: txType });
        await groupGstin({ gstin: '27PQRST6789K1Z2', pan: 'PQRST6789K', sourcePartnerId: 'par-1', registrationType: 'REGULAR', registrationTypeSourcePartnerId: 'par-1' });
        mockTx.channelPartner.findMany.mockResolvedValue(rows);
        mockTx.channelPartner.update.mockResolvedValue({});
        mockTx.auditLog.create.mockResolvedValue({});
        mockTx.outlet.findMany.mockResolvedValue([]);
        mockTx.autoInvoice.count.mockResolvedValue(0);
      };
      const kidUpdates = () => mockTx.channelPartner.update.mock.calls.map((c) => c[0]).filter((a) => a.where.id !== 'par-1');

      it('Regular → Composition updates the 2 no-GSTIN children, leaves the own-GSTIN child alone, lists + audits them', async () => {
        await primeChildren([kid('k1'), kid('k2', {}, 'PENDING_GIFSY'), kid('k3', { gstNumber: '27ABCDE1234F1Z5' })]);
        const res = await service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'COMPOSITE' });

        // A4: the shared live-member filter (resolveGroupGstin's) — active, not deleted, non-parent.
        expect(mockTx.channelPartner.findMany.mock.calls[0][0].where).toMatchObject({
          clientId: 'bajaj', isParent: false, deletedAt: null, isActive: true,
          outlets: { some: { parentId: { in: ['par-1'] }, deletedAt: null } },
        });
        expect(kidUpdates()).toEqual([
          { where: { id: 'k1' }, data: { gstRegistrationType: 'COMPOSITE' } },
          { where: { id: 'k2' }, data: { gstRegistrationType: 'COMPOSITE' } },
        ]);
        expect(res.updatedChildren).toEqual([
          { partnerId: 'k1', outletCode: 'OUT-k1', outletName: 'Store k1', previous: 'REGULAR', gstRegistrationType: 'COMPOSITE', kycApproved: true, kycStatus: 'APPROVED', kycNote: null },
          { partnerId: 'k2', outletCode: 'OUT-k2', outletName: 'Store k2', previous: 'REGULAR', gstRegistrationType: 'COMPOSITE', kycApproved: false, kycStatus: 'PENDING_GIFSY', kycNote: 'KYC not approved yet' },
        ]);
        expect(res).toMatchObject({ unregisteredChildren: [], invalidGstinChildren: [], panMismatchChildren: [], noTypeChildren: [] });
        // A12: one label set ("Composition Scheme") + one KYC wording.
        expect(res.message).toBe(
          'Parent PAR-001 GST Registration Type set to Composition Scheme. 2 child outlet(s) without their own GSTIN moved from Regular to Composition Scheme: ' +
            'OUT-k1 (Store k1), OUT-k2 (Store k2) (KYC not approved yet).',
        );
        // A10: the short head for the UI status line — no list.
        expect(res.headline).toBe('Parent PAR-001 GST Registration Type set to Composition Scheme. 2 child outlets updated — see below.');
        const audits = mockTx.auditLog.create.mock.calls.map((c) => c[0].data);
        expect(audits.map((a) => a.entityId)).toEqual(['par-1', 'k1', 'k2']);
        expect(audits[0]).toMatchObject({ oldValues: { gstRegistrationType: 'REGULAR' }, newValues: { gstRegistrationType: 'COMPOSITE' } });
        expect(audits[1]).toMatchObject({
          action: 'UPDATE', entityType: 'CHANNEL_PARTNER', actorId: 'admin1',
          oldValues: { gstRegistrationType: 'REGULAR' }, newValues: { gstRegistrationType: 'COMPOSITE' },
          metadata: { parentId: 'par-1', outletCode: 'OUT-k1' },
        });
        expect(mockPrisma.channelPartner.update).not.toHaveBeenCalled();
        expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
      });

      it('A1 race: the parent type is RE-READ inside the tx after the lock — a concurrent save in between ends consistent', async () => {
        // Pre-tx read says REGULAR; another save committed COMPOSITE before our lock → tx re-read = COMPOSITE.
        await primeChildren([kid('k1')], {}, 'COMPOSITE');
        const order: string[] = [];
        mockTx.$executeRaw.mockImplementation(async () => { order.push('lock'); return 1; });
        mockTx.channelPartner.findFirst.mockImplementation(async () => { order.push('reread'); return { gstRegistrationType: 'COMPOSITE' }; });
        const res = await service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'COMPOSITE' });
        expect(order.slice(0, 2)).toEqual(['lock', 'reread']);
        expect(mockTx.channelPartner.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'par-1', clientId: 'bajaj' });
        // Parent already COMPOSITE → no parent write / audit; the stale REGULAR child still converges to COMPOSITE.
        expect(mockTx.channelPartner.update.mock.calls.map((c) => c[0])).toEqual([{ where: { id: 'k1' }, data: { gstRegistrationType: 'COMPOSITE' } }]);
        expect(mockTx.auditLog.create.mock.calls.map((c) => c[0].data.entityId)).toEqual(['k1']);
        expect(res.previous).toBe('COMPOSITE');
        expect(res.message.startsWith('Parent PAR-001 GST Registration Type is already Composition Scheme — nothing changed on the parent.')).toBe(true);
      });

      it('A1: the in-tx value drives oldValues (pre-tx REGULAR, in-tx null → audit old = null)', async () => {
        await primeChildren([], {}, null);
        const res = await service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'COMPOSITE' });
        expect(mockTx.auditLog.create.mock.calls[0][0].data.oldValues).toEqual({ gstRegistrationType: null });
        expect(res.previous).toBeNull();
      });

      it('A2/A3/A6 + Unregistered: not changed, no write, no audit — each LISTED in its own group', async () => {
        await primeChildren([
          kid('k1'),
          kid('u1', { gstRegistrationType: 'UNREGISTERED' }),
          kid('u2', { gstRegistrationType: 'UNREGISTERED' }, 'PENDING_SO_APPROVAL'),
          kid('u3', { gstRegistrationType: 'UNREGISTERED', gstNumber: '27ABCDE1234F1Z5' }), // own valid GSTIN → ignored
          kid('na', { gstNumber: 'NA' }),
          kid('x14', { gstNumber: '27ABCDE1234F1Z' }),
          kid('pan', { panNumber: 'ZZZZZ9999Z' }),
          kid('nt', { gstRegistrationType: null }),
          kid('sus', { gstRegistrationType: 'UNREGISTERED', kycSubmissions: [{ status: 'SUSPENDED' }], _count: { kycSubmissions: 0 } }),
        ]);
        const res = await service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'COMPOSITE' });
        expect(kidUpdates().map((u) => u.where.id)).toEqual(['k1']);
        expect(mockTx.auditLog.create.mock.calls.map((c) => c[0].data.entityId)).toEqual(['par-1', 'k1']);
        expect(res.unregisteredChildren.map((c) => [c.partnerId, c.outletCode, c.kycNote])).toEqual([
          ['u1', 'OUT-u1', null], ['u2', 'OUT-u2', 'KYC not approved yet'], ['sus', 'OUT-sus', 'Suspended'],
        ]);
        expect(res.invalidGstinChildren.map((c) => [c.partnerId, c.gstinMasked])).toEqual([['na', '****'], ['x14', '27…4F1Z']]);
        expect(res.panMismatchChildren.map((c) => c.partnerId)).toEqual(['pan']);
        expect(res.noTypeChildren.map((c) => c.partnerId)).toEqual(['nt']);
        expect(res.message).toContain(
          "Not changed — GSTIN on file looks invalid (invoiced on its own GSTIN) — 2 child outlet(s): OUT-na (Store na) '****', OUT-x14 (Store x14) '27…4F1Z'.",
        );
        expect(res.message).toContain(
          "Not changed — PAN differs from the group GSTIN's PAN (already flagged at invoicing) — 1 child outlet(s): OUT-pan (Store pan).",
        );
        expect(res.message).toContain(
          'Not changed, invoiced without GST (no GSTIN of their own, Unregistered) — 3 child outlet(s): OUT-u1 (Store u1), OUT-u2 (Store u2) (KYC not approved yet), OUT-sus (Store sus) (Suspended).',
        );
        expect(res.message).toContain('No GST type set — invoiced without GST until set — 1 child outlet(s): OUT-nt (Store nt).');
        expect(res.headline).toBe(
          'Parent PAR-001 GST Registration Type set to Composition Scheme. 1 child outlet updated — see below. 7 child outlets need attention — see below.',
        );
      });

      it('transactional: a child write failing part-way rejects the whole save (all writes on the tx client)', async () => {
        await primeChildren([kid('k1'), kid('k2')]);
        mockTx.channelPartner.update.mockImplementation(async (a: { where: { id: string } }) => {
          if (a.where.id === 'k2') throw new Error('db down');
          return {};
        });
        await expect(service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'COMPOSITE' })).rejects.toThrow('db down');
        expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
        expect(mockPrisma.channelPartner.update).not.toHaveBeenCalled();
        expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
        expect(mockTx.channelPartner.update.mock.calls.map((c) => c[0].where.id)).toEqual(['par-1', 'k1', 'k2']);
      });

      it('the same type again is a no-op (no parent write, no audit, no children)', async () => {
        await primeChildren([], { gstRegistrationType: 'COMPOSITE' }, 'COMPOSITE');
        const res = await service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'COMPOSITE' });
        expect(mockTx.channelPartner.update).not.toHaveBeenCalled();
        expect(mockTx.auditLog.create).not.toHaveBeenCalled();
        expect(res).toMatchObject({ previous: 'COMPOSITE', gstRegistrationType: 'COMPOSITE', updatedChildren: [], unregisteredChildren: [] });
        expect(res.message).toBe('Parent PAR-001 GST Registration Type is already Composition Scheme — nothing changed on the parent.');
      });

      it('Re-apply parent type: saving the CURRENT type re-syncs out-of-sync children (no parent write) and lists them', async () => {
        await primeChildren([kid('stale', { gstRegistrationType: 'REGULAR' }), kid('ok', { gstRegistrationType: 'COMPOSITE' })], { gstRegistrationType: 'COMPOSITE' }, 'COMPOSITE');
        const res = await service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'COMPOSITE' });
        expect(mockTx.channelPartner.update.mock.calls.map((c) => c[0])).toEqual([{ where: { id: 'stale' }, data: { gstRegistrationType: 'COMPOSITE' } }]);
        expect(mockTx.auditLog.create.mock.calls.map((c) => c[0].data.entityId)).toEqual(['stale']);
        expect(res.updatedChildren.map((c) => c.partnerId)).toEqual(['stale']);
        expect(res.headline).toBe(
          'Parent PAR-001 GST Registration Type is already Composition Scheme — nothing changed on the parent. 1 child outlet updated — see below.',
        );
      });

      it('Unregistered is still rejected, even on a parent with a GSTIN', async () => {
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce(parentRow());
        await expect(
          service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'UNREGISTERED' as never }),
        ).rejects.toThrow(/REGULAR or COMPOSITE/);
        expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      });

      it('a member-set group type still refuses — and no child is touched', async () => {
        mockPrisma.channelPartner.findFirst.mockResolvedValueOnce(parentRow());
        mockTx.channelPartner.findFirst.mockResolvedValue({ gstRegistrationType: null });
        await groupGstin({ gstin: '27PQRST6789K1Z2', pan: 'PQRST6789K', sourcePartnerId: 'par-1', registrationType: 'REGULAR', registrationTypeSourcePartnerId: 'kid-gst' });
        mockTx.channelPartner.findMany.mockResolvedValue([kid('k1')]);
        await expect(service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'COMPOSITE' })).rejects.toThrow(/the parent follows it/);
        expect(mockTx.channelPartner.update).not.toHaveBeenCalled();
        expect(mockTx.auditLog.create).not.toHaveBeenCalled();
      });

      it('issued invoices this month → message + headline say outlets already invoiced on the group GSTIN keep the type this month', async () => {
        await primeChildren([kid('k1')]);
        mockTx.outlet.findMany.mockResolvedValue([{ outletCode: 'OUT-k1' }]);
        mockTx.autoInvoice.count.mockResolvedValue(1);
        const res = await service.setParentGstRegistrationType(gifsy, 'par-1', { gstRegistrationType: 'COMPOSITE' });
        expect(res.updatedChildren).toHaveLength(1);
        for (const text of [res.message, res.headline]) {
          expect(text).toContain("this month's 1 issued invoice(s) for the group keep their type");
          expect(text).toContain('outlets already invoiced on the group GSTIN this month stay on that type until the month ends');
        }
      });
    });
  });

  // ─── Read surfaces (§4.5, §6.7, §8.4) ───────────────────────────────────────
  describe('read surfaces', () => {
    const sub = (over: Record<string, unknown> = {}) => ({
      id: 's1',
      userId: 'isr1',
      partnerId: null,
      outletId: null,
      proposedPartner: null,
      kycVariant: 'STANDARD',
      submitterManagerChain: [],
      statusHistory: [],
      verificationItems: [],
      user: { id: 'isr1', name: 'Isha', phone: '1', role: 'SALES_ISR' },
      documents: [
        {
          id: 'd1',
          documentType: 'GOVREG_FSSAI_LICENSE',
          metadata: { govRegistrationNumber: '12345678901234' },
          createdAt: new Date('2026-11-20T00:00:00Z'),
          fileKey: 'pending',
          fileUrl: 'pending://x',
          mimeType: null,
        },
      ],
      // A payout method on file (UPI) so the key-set checks below stay about the registration document — a partner
      // with NO payout method would (correctly) add getOne's `payoutMissingAfterApproval` reviewer warning.
      partner: { clientId: 'bajaj', gstNumber: null, panNumber: 'ABCDE1234F', bankAccountNumber: null, upiId: 'p@upi', outlets: [] },
      ...over,
    });
    const EXPECTED_GETONE_EXTRA = [
      'partner', 'proposedPartner', 'removedRail', 'documents', 'reKycFlags', 'parentVerified', 'willLeaveGroup',
      'salesRedeemEnabled', 'soSignatureViewUrl', 'asmSignatureViewUrl', 'entityType', 'gstRegistrationType',
      'classificationLock',
    ];

    it('getOne OFF: key set unchanged (no govRegistration), metadata untouched for full readers', async () => {
      setFlag(OFF);
      const s = sub();
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(s);
      const res = await service.getOne(gifsy, 's1');
      expect(Object.keys(res.submission).sort()).toEqual([...new Set([...Object.keys(s), ...EXPECTED_GETONE_EXTRA])].sort());
      expect(res.submission).not.toHaveProperty('govRegistration');
    });

    it('getOne ON: govRegistration summary (full for an unmasked reader)', async () => {
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(sub());
      const res = await service.getOne(gifsy, 's1');
      expect(res.submission.govRegistration).toEqual({
        type: 'GOVREG_FSSAI_LICENSE',
        label: 'FSSAI License',
        number: '12345678901234',
        name: null,
        isGst: false,
        inherited: false,
        invoiceGstinSource: 'NONE',
      });
    });

    it('getOne ON, masked reader: summary number + document metadata masked ****1234', async () => {
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(sub({ userId: 'someone-else' }));
      const res = await service.getOne(mis, 's1');
      expect(res.submission.govRegistration?.number).toBe('****1234');
      expect((res.submission.documents[0].metadata as Record<string, unknown>).govRegistrationNumber).toBe('****1234');
    });

    it('getOne ON, own submission (a non-PII role that filed it) stays unmasked', async () => {
      const own: JwtPayload = { ...mis, sub: 'isr1' };
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(sub());
      const res = await service.getOne(own, 's1');
      expect(res.submission.govRegistration?.number).toBe('12345678901234');
    });

    it('getOne ON (audit #7): GROUP only when the invoice resolver would use it (REGULAR + PAN = GSTIN PAN); else NONE', async () => {
      const groupPartner = (over: Record<string, unknown>) =>
        sub({
          partnerId: 'p-child',
          proposedPartner: { gstNumber: null },
          partner: {
            clientId: 'bajaj', gstNumber: GSTIN, gstRegistrationType: 'REGULAR', panNumber: 'PQRST6789K',
            outlets: [{ parentId: 'grp-1', isPrimary: true }], ...over,
          },
        });
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ id: 'parent-1', gstNumber: '27PQRST6789K1Z2' });
      // the group's registration type is set (a member approved holding the group GSTIN as REGULAR — owner D2)
      mockPrisma.channelPartner.findMany.mockResolvedValue([
        { id: 'sib-1', gstNumber: '27PQRST6789K1Z2', gstRegistrationType: 'REGULAR', kycSubmissions: [] },
      ]);
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(groupPartner({}));
      let res = await service.getOne(gifsy, 's1');
      expect(res.submission.govRegistration).toMatchObject({ type: 'GOVREG_FSSAI_LICENSE', invoiceGstinSource: 'GROUP' });
      expect(res.submission.proposedPartner).toMatchObject({ gstNumber: null });
      // PAN ≠ the group GSTIN's PAN → the invoice run would NOT use it → NONE
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(groupPartner({ panNumber: 'ABCDE1234F' }));
      res = await service.getOne(gifsy, 's1');
      expect(res.submission.govRegistration?.invoiceGstinSource).toBe('NONE');
      // UNREGISTERED → never put on a GSTIN → NONE
      mockPrisma.kycSubmission.findFirst.mockResolvedValueOnce(groupPartner({ gstRegistrationType: 'UNREGISTERED' }));
      res = await service.getOne(gifsy, 's1');
      expect(res.submission.govRegistration?.invoiceGstinSource).toBe('NONE');
    });

    const queueRow = (id: string, clientId: string) => ({
      id,
      proposedPartner: null,
      boardPhotoLat: null,
      boardPhotoLng: null,
      user: { name: 'n', phone: 'p', clientId },
      partner: { gstNumber: null, ownerName: 'o', outlets: [{ outletCode: 'OC', parentId: null }] },
      verificationItems: [],
    });

    it('reviewQueue: key only on flag-ON tenants’ rows (one flags + one docs query); OFF rows unchanged', async () => {
      mockPrisma.kycSubmission.findMany.mockResolvedValueOnce([queueRow('s-on', 'bajaj'), queueRow('s-off', 'deoleo')]);
      mockPrisma.client.findMany.mockResolvedValue([
        { id: 'bajaj', features: ON },
        { id: 'deoleo', features: OFF },
      ]);
      mockPrisma.kycDocument.findMany.mockResolvedValueOnce([
        { kycSubmissionId: 's-on', documentType: 'GOVREG_UDYAM_CERTIFICATE', metadata: { govRegistrationNumber: 'UDYAM-MH-12-0001234' }, createdAt: new Date() },
      ]);
      const { entries } = await service.reviewQueue(gifsy);
      const on = entries.find((e) => e.submissionId === 's-on')!;
      const off = entries.find((e) => e.submissionId === 's-off')!;
      expect(on.govRegistration).toMatchObject({ type: 'GOVREG_UDYAM_CERTIFICATE', number: 'UDYAM-MH-12-0001234' });
      expect(off).not.toHaveProperty('govRegistration');
      expect(mockPrisma.kycDocument.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.kycDocument.findMany.mock.calls[0][0].where.kycSubmissionId.in).toEqual(['s-on']);
    });

    it('R5 reviewQueue: registrationHoldMessage only for all-approved rows whose number another outlet holds (no locks)', async () => {
      const approved = KYC_FIELD_KEYS.map((k) => ({ fieldKey: k, decision: 'APPROVED', remark: null, source: 'PORTAL' }));
      mockPrisma.kycSubmission.findMany.mockResolvedValueOnce([
        { ...queueRow('s-held', 'bajaj'), partnerId: 'p-held', verificationItems: approved },
        { ...queueRow('s-open', 'bajaj'), partnerId: 'p-open', verificationItems: approved.slice(1) },
      ]);
      mockPrisma.client.findMany.mockResolvedValue([{ id: 'bajaj', features: ON }]);
      mockPrisma.kycDocument.findMany.mockResolvedValueOnce([
        { kycSubmissionId: 's-held', documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' }, createdAt: new Date() },
        { kycSubmissionId: 's-open', documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '99999999999999' }, createdAt: new Date() },
      ]);
      mockPrisma.$queryRaw.mockImplementation(async (sq: string[]) =>
        sq.join('?').includes('kyc_documents') ? [{ partnerId: 'cp-other' }] : [],
      );
      mockPrisma.outlet.findFirst.mockResolvedValue({ outletCode: 'OUT-8', name: 'Other Shop' });
      mockPrisma.$executeRaw.mockClear();
      const { entries } = await service.reviewQueue(gifsy);
      const held = entries.find((e) => e.submissionId === 's-held')!;
      const open = entries.find((e) => e.submissionId === 's-open')!;
      expect(held.registrationHoldMessage).toMatch(/Registration No\. 12345678901234 \(FSSAI License\) is already used by outlet OUT-8/);
      expect(open).not.toHaveProperty('registrationHoldMessage');
      // only the candidate row was checked (one holder query), no locks
      expect(mockPrisma.$queryRaw.mock.calls.filter((c) => (c[0] as string[]).join('?').includes('kyc_documents'))).toHaveLength(1);
      expect(mockPrisma.$executeRaw).not.toHaveBeenCalled();
    });

    it('reviewQueue OFF everywhere: no key, no documents query', async () => {
      setFlag(OFF);
      mockPrisma.kycSubmission.findMany.mockResolvedValueOnce([queueRow('s1', 'deoleo')]);
      const { entries } = await service.reviewQueue(gifsy);
      expect(entries[0]).not.toHaveProperty('govRegistration');
      expect(mockPrisma.kycDocument.findMany).not.toHaveBeenCalled();
    });
  });
});

// ─── /sales/outlets existingKyc.govRegistration (§4.5 / §6.7) ────────────────
describe('SalesService existingKyc.govRegistration', () => {
  const sp = {
    salesUser: { findFirst: jest.fn(), findMany: jest.fn() },
    salesUserAssignment: { findMany: jest.fn() },
    outletTarget: { findFirst: jest.fn(), findMany: jest.fn() },
    outletSalesRecord: { findFirst: jest.fn(), findMany: jest.fn() },
    kpiDef: { findMany: jest.fn() },
    salesHierarchyLevel: { findFirst: jest.fn(), findMany: jest.fn() },
    channelPartner: { findUnique: jest.fn(), findFirst: jest.fn() },
    outlet: { findFirst: jest.fn(), findMany: jest.fn() },
    kycSubmission: { findFirst: jest.fn(), findMany: jest.fn() },
    kycDocument: { findMany: jest.fn() },
    visibilityCapture: { findMany: jest.fn() },
    // round 3 #2: the flag is a FRESH client.features read
    client: { findUnique: jest.fn() },
  };
  const tenant = { resolveClient: jest.fn(), resolveVisibilityEnabled: jest.fn() };
  let sales: SalesService;
  const caller: JwtPayload = { sub: 'user-mgr', role: 'SALES', clientId: 'bajaj', phone: '', name: '' };

  const assignment = (gstNumber: string | null) => [
    {
      outlet: {
        id: 'o1', outletCode: 'OC1', name: 'Outlet 1', phone: '999', addressLine1: 'a', addressLine2: null,
        city: 'c', district: 'd', state: 's', pincode: '110001', outletType: { code: 'RETAIL' },
        partner: {
          id: 'cp1', phone: '888', businessName: 'Acme', gstNumber, panNumber: 'ABCDE1234F', bankName: null,
          bankAccountNumber: null, bankAccountHolder: null, ifscCode: null, upiId: null, wallets: [],
          kycSubmissions: [{ id: 'k1', status: 'REJECTED', createdAt: new Date('2026-11-01T00:00:00Z'), rejectionReason: 'x' }],
        },
      },
    },
  ];

  beforeEach(async () => {
    jest.clearAllMocks();
    tenant.resolveVisibilityEnabled.mockResolvedValue(false);
    sp.visibilityCapture.findMany.mockResolvedValue([]);
    sp.salesUser.findFirst.mockResolvedValue({ id: 'caller-su' });
    sp.salesUser.findMany.mockResolvedValue([{ id: 'caller-su', reportingToId: null }]);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SalesService,
        { provide: PrismaService, useValue: sp },
        { provide: TenantService, useValue: tenant },
        { provide: TenantSettingsService, useValue: { getEffectiveSettings: jest.fn().mockResolvedValue({}) } },
        // SalesService's 4th dependency (Visibility Guide — /sales/me hint only); mocked as "no guide".
        { provide: VisibilityGuideService, useValue: { isGuideEnabled: jest.fn().mockResolvedValue(false) } },
      ],
    }).compile();
    sales = module.get(SalesService);
  });

  it('flag OFF: existingKyc has no govRegistration key and no documents query', async () => {
    sp.client.findUnique.mockResolvedValue({ features: {} });
    sp.salesUserAssignment.findMany.mockResolvedValue(assignment(GSTIN));
    const res = await sales.getMyOutlets(caller);
    expect(res.outlets[0].existingKyc).not.toHaveProperty('govRegistration');
    expect(sp.kycDocument.findMany).not.toHaveBeenCalled();
  });

  it('flag ON: full values from the latest submission’s registration doc', async () => {
    sp.client.findUnique.mockResolvedValue({ features: { kycGovRegistrationDoc: true } });
    sp.salesUserAssignment.findMany.mockResolvedValue(assignment(null));
    sp.kycDocument.findMany.mockResolvedValue([
      { kycSubmissionId: 'k1', documentType: 'GOVREG_OTHER', metadata: { govRegistrationNumber: 'DL-9', govRegistrationName: 'Drug Licence' }, createdAt: new Date() },
    ]);
    const res = await sales.getMyOutlets(caller);
    expect((res.outlets[0].existingKyc as Record<string, unknown>).govRegistration).toEqual({
      type: 'GOVREG_OTHER',
      number: 'DL-9',
      name: 'Drug Licence',
      priorGstness: 'NON_GST',
    });
  });

  it('flag ON: none + GSTIN → GST Certificate with the GSTIN; none + no GSTIN → null (legacy)', async () => {
    sp.client.findUnique.mockResolvedValue({ features: { kycGovRegistrationDoc: true } });
    sp.kycDocument.findMany.mockResolvedValue([]);
    sp.salesUserAssignment.findMany.mockResolvedValue(assignment(GSTIN));
    let res = await sales.getMyOutlets(caller);
    expect((res.outlets[0].existingKyc as Record<string, unknown>).govRegistration).toEqual({
      type: 'GST_CERTIFICATE',
      number: GSTIN,
      name: null,
      priorGstness: 'GST',
    });
    sp.salesUserAssignment.findMany.mockResolvedValue(assignment(null));
    res = await sales.getMyOutlets(caller);
    // UI audit B: legacy (no prior registration doc AND no GSTIN) → type null, so the form offers every type
    expect((res.outlets[0].existingKyc as Record<string, unknown>).govRegistration).toEqual({
      type: null,
      number: null,
      name: null,
      priorGstness: null,
    });
  });

  it('UI-B: the pre-fill comes from the LAST ACCEPTED submission (planGovRegistration rule), not kycSubmissions[0]', async () => {
    sp.client.findUnique.mockResolvedValue({ features: { kycGovRegistrationDoc: true } });
    sp.salesUserAssignment.findMany.mockResolvedValue(assignment(GSTIN));
    sp.kycSubmission.findMany.mockResolvedValue([{ id: 'k-approved', partnerId: 'cp1' }]);
    sp.kycDocument.findMany.mockImplementation(async (a: { where: { kycSubmissionId: { in: string[] } } }) =>
      a.where.kycSubmissionId.in.includes('k-approved')
        ? [{ kycSubmissionId: 'k-approved', documentType: 'GST_CERTIFICATE', metadata: null, createdAt: new Date() }]
        : [{ kycSubmissionId: 'k1', documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' }, createdAt: new Date() }],
    );
    const res = await sales.getMyOutlets(caller);
    expect((res.outlets[0].existingKyc as Record<string, unknown>).govRegistration).toEqual({
      type: 'GST_CERTIFICATE', number: GSTIN, name: null, priorGstness: 'GST',
    });
    const where = sp.kycSubmission.findMany.mock.calls[0][0].where;
    expect(where.partnerId).toEqual({ in: ['cp1'] });
    expect(where.OR[0]).toEqual({ status: { in: ['APPROVED', 'RE_KYC_REQUIRED'] } });
  });

  it('UI-A / R3#2: a features-read DB failure never 503s the list — re-entry rows get govRegistrationUnavailable', async () => {
    sp.client.findUnique.mockRejectedValue(new Error('db down'));
    sp.salesUserAssignment.findMany.mockResolvedValue(assignment(GSTIN));
    const res = await sales.getMyOutlets(caller);
    expect(res.outlets).toHaveLength(1);
    expect(res.outlets[0].existingKyc).toMatchObject({ govRegistrationUnavailable: true });
    expect(res.outlets[0].existingKyc).not.toHaveProperty('govRegistration');
    expect(tenant.resolveClient).not.toHaveBeenCalledWith('bajaj'); // never the cached / throwing tenant resolver
  });

  it('R4: a failure in the later pre-fill reads also marks rows govRegistrationUnavailable (list still returned)', async () => {
    sp.client.findUnique.mockResolvedValue({ features: { kycGovRegistrationDoc: true } });
    sp.salesUserAssignment.findMany.mockResolvedValue(assignment(GSTIN));
    sp.kycSubmission.findMany.mockRejectedValue(new Error('db down'));
    let res = await sales.getMyOutlets(caller);
    expect(res.outlets).toHaveLength(1);
    expect(res.outlets[0].existingKyc).toMatchObject({ govRegistrationUnavailable: true });
    expect(res.outlets[0].existingKyc).not.toHaveProperty('govRegistration');
    sp.kycSubmission.findMany.mockResolvedValue([]);
    sp.kycDocument.findMany.mockRejectedValue(new Error('db down'));
    res = await sales.getMyOutlets(caller);
    expect(res.outlets[0].existingKyc).toMatchObject({ govRegistrationUnavailable: true });
    expect(res.outlets[0].existingKyc).not.toHaveProperty('govRegistration');
  });

  it('R3#2: an unknown / inactive client (no row) is simply OFF — no error, no key', async () => {
    sp.client.findUnique.mockResolvedValue(null);
    sp.salesUserAssignment.findMany.mockResolvedValue(assignment(GSTIN));
    const res = await sales.getMyOutlets(caller);
    expect(res.outlets[0].existingKyc).not.toHaveProperty('govRegistration');
    expect(res.outlets[0].existingKyc).not.toHaveProperty('govRegistrationUnavailable');
  });

  // ── existingKyc.onFileDocTypes (re-KYC "nothing on file", owner-approved platform-wide 2026-12-07) ──
  const flaggedAssignment = (gstNumber: string | null) => {
    const a = assignment(gstNumber);
    (a[0].outlet as Record<string, unknown>).reKycFlags = { bankName: true };
    return a;
  };

  it('onFileDocTypes: no field flags → key absent and no extra documents query (flag OFF)', async () => {
    sp.client.findUnique.mockResolvedValue({ features: {} });
    sp.salesUserAssignment.findMany.mockResolvedValue(assignment(GSTIN));
    const res = await sales.getMyOutlets(caller);
    expect(res.outlets[0].existingKyc).not.toHaveProperty('onFileDocTypes');
    expect(sp.kycDocument.findMany).not.toHaveBeenCalled();
  });

  it('onFileDocTypes (flag OFF): the LATEST submission’s document types, signature excluded', async () => {
    sp.client.findUnique.mockResolvedValue({ features: {} });
    sp.salesUserAssignment.findMany.mockResolvedValue(flaggedAssignment(GSTIN));
    sp.kycDocument.findMany.mockResolvedValue([
      { kycSubmissionId: 'k1', documentType: 'STORE_BOARD_PHOTO' },
      { kycSubmissionId: 'k1', documentType: 'GST_CERTIFICATE' },
    ]);
    const res = await sales.getMyOutlets(caller);
    expect((res.outlets[0].existingKyc as Record<string, unknown>).onFileDocTypes).toEqual(['GST_CERTIFICATE', 'STORE_BOARD_PHOTO']);
    const where = sp.kycDocument.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ kycSubmissionId: { in: ['k1'] }, documentType: { not: 'SIGNATURE' } });
  });

  it('onFileDocTypes (flag ON): registration types come from the ACCEPTED source submission, others from the latest', async () => {
    sp.client.findUnique.mockResolvedValue({ features: { kycGovRegistrationDoc: true } });
    sp.salesUserAssignment.findMany.mockResolvedValue(flaggedAssignment(GSTIN));
    sp.kycSubmission.findMany.mockResolvedValue([{ id: 'k-approved', partnerId: 'cp1' }]);
    sp.kycDocument.findMany.mockImplementation(async (a: { where: { kycSubmissionId: { in: string[] }; documentType?: unknown } }) => {
      if (a.where.kycSubmissionId.in.includes('k-approved')) return []; // accepted source: NO registration document
      // latest (k1): a registration doc from an unaccepted attempt + a selfie
      return [
        { kycSubmissionId: 'k1', documentType: 'GOVREG_FSSAI_LICENSE', metadata: null, createdAt: new Date() },
        { kycSubmissionId: 'k1', documentType: 'SELFIE', metadata: null, createdAt: new Date() },
      ];
    });
    const res = await sales.getMyOutlets(caller);
    // N3: "on file" = the last ACCEPTED submission (KycService.loadOnFileSubmission) — the later, unaccepted attempt's
    // FSSAI doc and selfie do NOT count; the accepted one holds nothing → both slots open.
    expect((res.outlets[0].existingKyc as Record<string, unknown>).onFileDocTypes).toEqual([]);
  });

  it('N3: no accepted submission → the latest ROUTED one counts, never an abandoned DRAFT', async () => {
    sp.client.findUnique.mockResolvedValue({ features: {} });
    sp.salesUserAssignment.findMany.mockResolvedValue(flaggedAssignment(GSTIN));
    sp.kycSubmission.findMany.mockImplementation(async (a: { where: Record<string, unknown> }) =>
      'status' in a.where ? [{ id: 'k-routed', partnerId: 'cp1' }] : [], // routed (non-DRAFT) query → k-routed
    );
    sp.kycDocument.findMany.mockImplementation(async (a: { where: { kycSubmissionId: { in: string[] } } }) =>
      a.where.kycSubmissionId.in.includes('k-routed') ? [{ kycSubmissionId: 'k-routed', documentType: 'SELFIE' }] : [],
    );
    const res = await sales.getMyOutlets(caller);
    expect((res.outlets[0].existingKyc as Record<string, unknown>).onFileDocTypes).toEqual(['SELFIE']);
    const docWhere = sp.kycDocument.findMany.mock.calls[0][0].where;
    expect(docWhere.kycSubmissionId.in).toEqual(['k-routed']); // the latest (k1, the draft) is not consulted
  });

  it('U1: an onFileDocTypes read failure is LOUD — the row is marked onFileUnavailable (the wizard blocks with Retry)', async () => {
    sp.client.findUnique.mockResolvedValue({ features: {} });
    sp.salesUserAssignment.findMany.mockResolvedValue(flaggedAssignment(GSTIN));
    sp.kycDocument.findMany.mockRejectedValue(new Error('db down'));
    const res = await sales.getMyOutlets(caller);
    expect(res.outlets).toHaveLength(1);
    expect(res.outlets[0].existingKyc).not.toHaveProperty('onFileDocTypes');
    expect(res.outlets[0].existingKyc).toMatchObject({ onFileUnavailable: true });
  });

  it('S1: onFileTextIssues is judged from the columns create() pins (partner.ownerName, outlet.addressLine1 …), not the prefill', async () => {
    sp.client.findUnique.mockResolvedValue({ features: {} });
    const a = flaggedAssignment(GSTIN);
    const o = a[0].outlet as Record<string, unknown>;
    // businessName 'Acme' is valid but the pinned ownerName is blank; addressLine1 'ab' is invalid although
    // addressLine2 makes the prefilled full address look fine; pincode padded → INVALID like the DTO.
    (o.partner as Record<string, unknown>).ownerName = '';
    o.addressLine1 = 'ab';
    o.addressLine2 = 'Long Street Name';
    o.pincode = ' 110001';
    o.city = 'Delhi';
    o.state = 'Delhi';
    sp.salesUserAssignment.findMany.mockResolvedValue(a);
    sp.kycDocument.findMany.mockResolvedValue([]);
    const res = await sales.getMyOutlets(caller);
    expect((res.outlets[0].existingKyc as Record<string, unknown>).onFileTextIssues).toEqual({
      partnerName: 'MISSING',
      address: 'INVALID',
      pincode: 'INVALID',
    });
    // EMPTY owner name → the prefill is BLANK (field opens via MISSING), never the business name 'Acme'.
    expect((res.outlets[0].existingKyc as Record<string, unknown>).partnerName).toBe('');
  });

  it('S2: the owner-name prefill is the PINNED column (ownerName) and an EMPTY partner phone is reported MISSING', async () => {
    sp.client.findUnique.mockResolvedValue({ features: {} });
    const a = flaggedAssignment(GSTIN);
    const o = a[0].outlet as Record<string, unknown>;
    const p = o.partner as Record<string, unknown>;
    p.businessName = 'Acme Stores';
    p.ownerName = 'Ravi Kumar';
    p.phone = null;
    o.phone = null;
    sp.salesUserAssignment.findMany.mockResolvedValue(a);
    sp.kycDocument.findMany.mockResolvedValue([]);
    const res = await sales.getMyOutlets(caller);
    const k = res.outlets[0].existingKyc as Record<string, unknown>;
    expect(k.partnerName).toBe('Ravi Kumar'); // what the lock pins — never a different businessName
    expect(k.mobile).toBe('');
    expect((k.onFileTextIssues as Record<string, unknown>).mobile).toBe('MISSING');
  });
});

// ─── group-gstin D1 read side: the recorded approved GSTIN (KycService writes it at approval) ────────────
describe('gstinApprovedAt — recorded approvedGstin (D1)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { gstinApprovedAt, resolveGroupGstin } = jest.requireActual('../common/group-gstin') as typeof import('../common/group-gstin');
  const G1 = '27ABCDE1234F1Z5';
  const G2 = '27ABCDE1234F2Z4';
  const at = (d: string) => new Date(`${d}T00:00:00Z`);
  const sub = (d: string, approvedGstin?: string | null, proposedPartner: unknown = null) => ({
    approvedAt: at(d),
    proposedPartner,
    statusHistory: approvedGstin === undefined ? [] : [{ metadata: { stage: 'GIFSY', approvedGstin } }],
  });

  it('a record of a DIFFERENT GSTIN ends the run even when the proposal never staged a gstNumber', () => {
    // newest approval holds G1; an older approval recorded G2 (changed outside a staged proposal)
    expect(gstinApprovedAt(G1, [sub('2026-03-01', G1), sub('2026-01-01', G2)])).toBe(at('2026-03-01').getTime());
  });

  it('a record of the SAME GSTIN continues the run; a null record (none held) ends it', () => {
    expect(gstinApprovedAt(G1, [sub('2026-03-01', G1), sub('2026-01-01', G1)])).toBe(at('2026-01-01').getTime());
    expect(gstinApprovedAt(G1, [sub('2026-03-01', G1), sub('2026-01-01', null)])).toBe(at('2026-03-01').getTime());
  });

  it('legacy approvals without a record fall back to the staged-proposal inference', () => {
    expect(gstinApprovedAt(G1, [sub('2026-03-01'), sub('2026-01-01', undefined, { gstNumber: G2 })])).toBe(
      at('2026-03-01').getTime(),
    );
    expect(gstinApprovedAt(G1, [sub('2026-03-01'), sub('2026-01-01')])).toBe(at('2026-01-01').getTime());
  });

  it('resolveGroupGstin selects each approved submission’s latest APPROVED history metadata', async () => {
    const db = {
      channelPartner: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    await resolveGroupGstin(db as never, 'bajaj', 'grp-1');
    const sel = db.channelPartner.findMany.mock.calls[0][0].select.kycSubmissions.select;
    expect(sel.statusHistory).toMatchObject({
      where: { toStatus: 'APPROVED' },
      orderBy: { createdAt: 'desc' },
      take: 1,
      select: expect.objectContaining({ metadata: true }),
    });
  });
});

// ─── group-gstin membership: a Gifsy-re-opened (RE_KYC_REQUIRED) approved KYC still counts ──────────────
describe('resolveGroupGstin — re-KYC-opened member (coordinator 2026-11-28)', () => {
  const { resolveGroupGstin, LIVE_APPROVED_KYC_STATUSES } = jest.requireActual(
    '../common/group-gstin',
  ) as typeof import('../common/group-gstin');
  const G = '27ABCDE1234F1Z5';
  type Sub = { status: string; approvedAt: Date; proposedPartner: unknown; statusHistory: unknown[] };
  type Member = { id: string; gstNumber: string; gstRegistrationType: string; subs: Sub[] };
  /** A fake DB that APPLIES the status filters the helper sends (so the test proves the widening, not a mock echo). */
  const fakeDb = (members: Member[]) => ({
    channelPartner: {
      findFirst: jest.fn().mockResolvedValue(null), // no parent GSTIN
      findMany: jest.fn(async (a: { where: { kycSubmissions: { some: { status: { in: string[] } } } }; select: { kycSubmissions: { where: { status: { in: string[] } } } } }) => {
        const some = a.where.kycSubmissions.some.status.in;
        const keep = a.select.kycSubmissions.where.status.in;
        return members
          .filter((m) => m.subs.some((s) => some.includes(s.status)))
          .map((m) => ({ ...m, kycSubmissions: m.subs.filter((s) => keep.includes(s.status)) }));
      }),
    },
  });
  const sub = (status: string, d: string, approvedGstin?: string): Sub => ({
    status,
    approvedAt: new Date(`${d}T00:00:00Z`),
    proposedPartner: null,
    statusHistory: approvedGstin ? [{ metadata: { approvedGstin } }] : [],
  });

  it('the statuses are APPROVED + RE_KYC_REQUIRED', () => {
    expect([...LIVE_APPROVED_KYC_STATUSES]).toEqual(['APPROVED', 'RE_KYC_REQUIRED']);
  });

  it('a member whose approved KYC Gifsy re-opened stays the group GSTIN source AND keeps setting the type', async () => {
    const db = fakeDb([
      // approved first (Jan), KYC since re-opened by Gifsy for re-KYC
      { id: 'first', gstNumber: G, gstRegistrationType: 'COMPOSITE', subs: [sub('RE_KYC_REQUIRED', '2026-01-01', G)] },
      // approved later (Mar) with the same GSTIN as REGULAR
      { id: 'later', gstNumber: G, gstRegistrationType: 'REGULAR', subs: [sub('APPROVED', '2026-03-01', G)] },
    ]);
    await expect(resolveGroupGstin(db as never, 'bajaj', 'grp-1')).resolves.toEqual({
      gstin: G,
      pan: 'ABCDE1234F',
      sourcePartnerId: 'first',
      registrationType: 'COMPOSITE',
      registrationTypeSourcePartnerId: 'first',
    });
  });

  it('a member with only a REJECTED / in-review history is still not a member', async () => {
    const db = fakeDb([
      { id: 'pending', gstNumber: G, gstRegistrationType: 'REGULAR', subs: [sub('PENDING_GIFSY', '2026-01-01')] },
      { id: 'rejected', gstNumber: G, gstRegistrationType: 'REGULAR', subs: [sub('REJECTED', '2026-01-02')] },
    ]);
    await expect(resolveGroupGstin(db as never, 'bajaj', 'grp-1')).resolves.toBeNull();
  });
});

describe('resolveGroupGstin — parent registration type fallback (owner decision 2026-11-28)', () => {
  const { resolveGroupGstin } = jest.requireActual('../common/group-gstin') as typeof import('../common/group-gstin');
  const PG = '27PQRST6789K1Z2';
  const db = (parent: unknown, members: unknown[] = []) => ({
    channelPartner: { findFirst: jest.fn().mockResolvedValue(parent), findMany: jest.fn().mockResolvedValue(members) },
  });
  it('parent is the source and no member holds its GSTIN with a type → the PARENT’s own type', async () => {
    await expect(resolveGroupGstin(db({ id: 'par', gstNumber: PG, gstRegistrationType: 'COMPOSITE' }) as never, 'bajaj', 'par')).resolves.toMatchObject({
      sourcePartnerId: 'par', registrationType: 'COMPOSITE', registrationTypeSourcePartnerId: 'par',
    });
  });
  it('a member holding the GSTIN with a type still wins over the parent’s own; parent UNREGISTERED/null → null', async () => {
    const member = { id: 'm1', gstNumber: PG, gstRegistrationType: 'REGULAR', kycSubmissions: [{ approvedAt: new Date('2026-01-01') }] };
    await expect(resolveGroupGstin(db({ id: 'par', gstNumber: PG, gstRegistrationType: 'COMPOSITE' }, [member]) as never, 'bajaj', 'par')).resolves.toMatchObject({
      registrationType: 'REGULAR', registrationTypeSourcePartnerId: 'm1',
    });
    await expect(resolveGroupGstin(db({ id: 'par', gstNumber: PG, gstRegistrationType: 'UNREGISTERED' }) as never, 'bajaj', 'par')).resolves.toMatchObject({
      registrationType: null, registrationTypeSourcePartnerId: null,
    });
  });
});

// ─── listParents group-level signals (UI audit C) + resolveGroupGstinMany ────────────────────────────────
describe('ParentsService.listParents — group GST Registration Type signals (flag ON only)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ParentsService } = require('../admin-outlets/parents.service') as typeof import('../admin-outlets/parents.service');
  const PG = '27PQRST6789K1Z2';
  const user = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'bajaj', phone: '', name: '' } as JwtPayload;
  const parents = [
    { id: 'par-a', partnerCode: 'PA', gstNumber: PG, gstRegistrationType: 'REGULAR', panNumber: null, bankAccountNumber: null, upiId: null, isActive: true, onboardedAt: new Date('2026-01-01'), _count: { childOutlets: 2 } },
    { id: 'par-b', partnerCode: 'PB', gstNumber: PG, gstRegistrationType: null, panNumber: null, bankAccountNumber: null, upiId: null, isActive: true, onboardedAt: new Date('2026-01-01'), _count: { childOutlets: 1 } },
    { id: 'par-c', partnerCode: 'PC', gstNumber: null, gstRegistrationType: null, panNumber: null, bankAccountNumber: null, upiId: null, isActive: true, onboardedAt: new Date('2026-01-01'), _count: { childOutlets: 0 } },
  ];
  const ak = (id: string, over: Record<string, unknown>) => ({
    id, gstNumber: null, gstRegistrationType: 'REGULAR', panNumber: 'PQRST6789K', partnerCode: id, businessName: id,
    outlets: [{ outletCode: `O-${id}`, name: id, parentId: 'par-a' }], kycSubmissions: [{ status: 'APPROVED' }], _count: { kycSubmissions: 1 }, ...over,
  });
  const attentionKids = [
    ak('k-ok', {}), ak('k-u', { gstRegistrationType: 'UNREGISTERED' }), ak('k-n', { gstRegistrationType: null }),
    ak('k-i', { gstNumber: 'NA' }), ak('k-p', { panNumber: 'ZZZZZ9999Z' }),
    ak('k-o', { gstRegistrationType: 'COMPOSITE' }), // stale: the group (par-a) is REGULAR
  ];
  const build = (features: Record<string, unknown>) => {
    const prisma = {
      client: { findUnique: jest.fn().mockResolvedValue({ features }) },
      channelPartner: {
        findMany: jest.fn(async (a: { where: { isParent?: boolean; id?: unknown; gstNumber?: unknown } }) => {
          if (a.where.isParent === true && !a.where.id) return parents; // the list itself
          if (a.where.isParent === true) return parents.filter((p) => p.id !== 'par-c'); // batched parents read
          if (!('gstNumber' in a.where)) return attentionKids; // A13: the batched children selection (loadGroupChildren)
          // batched members: par-b's child holds PG as COMPOSITE
          return [{ id: 'kid-b', gstNumber: PG, gstRegistrationType: 'COMPOSITE', outlets: [{ parentId: 'par-b' }], kycSubmissions: [{ approvedAt: new Date('2026-02-01') }] }];
        }),
      },
    };
    return { prisma, svc: new ParentsService(prisma as never, {} as never) };
  };

  it('ON: groupGstRegistrationType / groupTypeSource / parentTypeEditable (+ reason) per parent, batched (no N+1)', async () => {
    const { prisma, svc } = build({ kycGovRegistrationDoc: true });
    const { parents: rows } = await svc.listParents(user);
    const by = Object.fromEntries(rows.map((r: Record<string, unknown>) => [r.id, r]));
    expect(by['par-a']).toMatchObject({ groupGstRegistrationType: 'REGULAR', groupTypeSource: 'PARENT', parentTypeEditable: true, parentTypeNotEditableReason: null });
    expect(by['par-b']).toMatchObject({ groupGstRegistrationType: 'COMPOSITE', groupTypeSource: 'MEMBER', parentTypeEditable: false });
    expect(by['par-b'].parentTypeNotEditableReason).toMatch(/parent follows it/);
    expect(by['par-c']).toMatchObject({ groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: false, parentTypeNotEditableReason: 'The parent has no valid GSTIN.' });
    expect(prisma.channelPartner.findMany).toHaveBeenCalledTimes(4); // list + batched parents + batched members + batched children
  });

  it('A13: gstAttention per parent — Unregistered / no type / invalid GSTIN / PAN mismatch, from the SAME selection helper', async () => {
    const { prisma, svc } = build({ kycGovRegistrationDoc: true });
    const { parents: rows } = await svc.listParents(user);
    const by = Object.fromEntries(rows.map((r: Record<string, unknown>) => [r.id, r]));
    const att = by['par-a'].gstAttention as Record<string, Array<{ partnerId: string }>> & { count: number };
    expect(att.count).toBe(5);
    expect(att.outOfSync.map((x) => x.partnerId)).toEqual(['k-o']); // Out of sync — still on the old type
    expect(att.unregistered.map((x) => x.partnerId)).toEqual(['k-u']);
    expect(att.noType.map((x) => x.partnerId)).toEqual(['k-n']);
    expect(att.invalidGstin.map((x) => x.partnerId)).toEqual(['k-i']);
    expect(att.panMismatch.map((x) => x.partnerId)).toEqual(['k-p']);
    expect(by['par-c']).not.toHaveProperty('gstAttention'); // no valid GSTIN → no group attention
    const childCall = prisma.channelPartner.findMany.mock.calls.find((c: [{ where: Record<string, unknown> }]) => !('gstNumber' in c[0].where) && c[0].where.isParent === false)!;
    expect(childCall[0].where).toMatchObject({ clientId: 'bajaj', isActive: true, deletedAt: null, outlets: { some: { parentId: { in: ['par-a', 'par-b', 'par-c'] } } } });
  });

  it('R5: a features / group read failure never fails the list (any tenant) — list returned without the group keys', async () => {
    const { prisma, svc } = build({ kycGovRegistrationDoc: true });
    prisma.client.findUnique.mockRejectedValue(new Error('db down'));
    const { parents: rows } = await svc.listParents(user);
    expect(rows).toHaveLength(3);
    expect(rows[0]).not.toHaveProperty('groupGstRegistrationType');
    // the batched group read failing is also contained
    const b = build({ kycGovRegistrationDoc: true });
    b.prisma.channelPartner.findMany.mockImplementation(async (a: { where: { isParent?: boolean; id?: unknown } }) => {
      if (a.where.isParent === true && !a.where.id) return parents;
      throw new Error('db down');
    });
    const r2 = await b.svc.listParents(user);
    expect(r2.parents).toHaveLength(3);
    expect(r2.parents[0]).not.toHaveProperty('groupTypeSource');
  });

  it('OFF: rows unchanged (no group keys, no extra reads)', async () => {
    const { prisma, svc } = build({});
    const { parents: rows } = await svc.listParents(user);
    expect(rows[0]).not.toHaveProperty('groupGstRegistrationType');
    expect(prisma.channelPartner.findMany).toHaveBeenCalledTimes(1);
  });
});
