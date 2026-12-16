/**
 * Unit tests for InvoicesService (P6.7) and invoice.helpers.ts.
 *
 * Covers:
 *  - computeGST: intra-state (CGST+SGST), inter-state (IGST), unregistered (no GST),
 *    composite (no GST), null GSTIN (no GST).
 *  - generateInvoiceNumber: format + zero-padding.
 *  - generateForPeriod: idempotent generation, KYC-incomplete skip, happy path.
 *  - updateInvoiceNumber: validation + GENERATED-only lock + uniqueness 409.
 *  - markPaid: transitions + idempotent re-call.
 *
 * Run: npx jest src/invoices/invoices.service.spec.ts
 */

import { Test, TestingModule } from '@nestjs/testing';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { InvoicesService } from './invoices.service';
import { createInvoiceGstResolver } from './invoice-gst-identity';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import {
  TECH_GIFSY,
  computeGST,
  generateInvoiceNumber,
  formatPeriodLabel,
  buildInvoiceDescription,
  buildInvoiceExportXlsx,
  buildInvoiceUploadTemplate,
  type InvoiceExportRow,
} from './invoice.helpers';
import { GenerateInvoicesDto, UpdateInvoiceNumberDto } from './dto/invoices.dto';
import * as XLSX from 'xlsx';

/** Read a built workbook Buffer back into per-sheet array-of-objects (round-trip). */
function readWorkbook(buffer: Buffer): Record<string, Record<string, unknown>[]> {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const name of wb.SheetNames) {
    out[name] = XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: '' });
  }
  return out;
}

// ── Helper unit tests ─────────────────────────────────────────────────────────

describe('computeGST', () => {
  const BASE = 500000n; // ₹5,000.00 in paise

  it('intra-state (WB GSTIN starting 19) → CGST_SGST, each 9%, total 18%', () => {
    const result = computeGST(BASE, 'REGULAR', '19ABCDE1234F1Z5');
    expect(result.gstApplicable).toBe(true);
    expect(result.gstType).toBe('CGST_SGST');
    // 9% of 500000 = 45000, twice = 90000
    expect(result.gstPaise).toBe(90000n);
    expect(result.totalPaise).toBe(590000n);
  });

  it('inter-state (non-WB GSTIN starting 27) → IGST 18%', () => {
    const result = computeGST(BASE, 'REGULAR', '27ABCDE1234F1Z5');
    expect(result.gstApplicable).toBe(true);
    expect(result.gstType).toBe('IGST');
    // 18% of 500000 = 90000
    expect(result.gstPaise).toBe(90000n);
    expect(result.totalPaise).toBe(590000n);
  });

  it('UNREGISTERED → no GST regardless of state', () => {
    const result = computeGST(BASE, 'UNREGISTERED', '19ABCDE1234F1Z5');
    expect(result.gstApplicable).toBe(false);
    expect(result.gstType).toBeNull();
    expect(result.gstPaise).toBe(0n);
    expect(result.totalPaise).toBe(BASE);
  });

  it('COMPOSITE → no GST', () => {
    const result = computeGST(BASE, 'COMPOSITE', '19ABCDE1234F1Z5');
    expect(result.gstApplicable).toBe(false);
    expect(result.gstType).toBeNull();
    expect(result.gstPaise).toBe(0n);
    expect(result.totalPaise).toBe(BASE);
  });

  it('null GSTIN → no GST even if REGULAR', () => {
    const result = computeGST(BASE, 'REGULAR', null);
    expect(result.gstApplicable).toBe(false);
    expect(result.gstType).toBeNull();
    expect(result.gstPaise).toBe(0n);
    expect(result.totalPaise).toBe(BASE);
  });

  it('paise rounding: 1 paise base, intra → rounds each component to nearest paise', () => {
    const tiny = 1n;
    const result = computeGST(tiny, 'REGULAR', '19ABCDE1234F1Z5');
    // 9% of 1 = 0.09 → rounds to 0; total gst = 0, total = 1
    expect(result.gstPaise).toBe(0n);
    expect(result.totalPaise).toBe(1n);
  });

  it('paise rounding: inter-state, base=1n → igst rounds to 0', () => {
    const result = computeGST(1n, 'REGULAR', '27ABCDE1234F1Z5');
    expect(result.gstPaise).toBe(0n);
    expect(result.totalPaise).toBe(1n);
  });

  it('paise rounding: inter-state, base=100n → igst = 18', () => {
    const result = computeGST(100n, 'REGULAR', '27ABCDE1234F1Z5');
    expect(result.gstPaise).toBe(18n);
    expect(result.totalPaise).toBe(118n);
  });
});

describe('generateInvoiceNumber', () => {
  it('formats correctly with zero-padded seq', () => {
    expect(generateInvoiceNumber('O2', '2025-01', 1)).toBe('TGSL-VIS-O2-202501-001');
    expect(generateInvoiceNumber('O2', '2025-01', 42)).toBe('TGSL-VIS-O2-202501-042');
    expect(generateInvoiceNumber('O2', '2025-01', 999)).toBe('TGSL-VIS-O2-202501-999');
  });

  it('uppercases the outlet code', () => {
    expect(generateInvoiceNumber('abc', '2025-01', 1)).toBe('TGSL-VIS-ABC-202501-001');
  });
});

describe('formatPeriodLabel', () => {
  it('converts YYYY-MM to Month YYYY', () => {
    // en-IN locale may render differently; test the structure.
    const label = formatPeriodLabel('2025-01');
    expect(label).toContain('2025');
    expect(label.toLowerCase()).toContain('january');
  });
});

describe('buildInvoiceDescription', () => {
  it('formats the EXACT narration string (design D14)', () => {
    expect(buildInvoiceDescription('January 2025')).toBe(
      'Payment for Marketing and support services for the month of January 2025',
    );
  });
});

// ── Excel round-trip (#44) ─────────────────────────────────────────────────────

describe('buildInvoiceExportXlsx', () => {
  const cgstSgstRow: InvoiceExportRow = {
    invoiceNumber: 'TGSL-VIS-O1-202501-001',
    outletCode: 'O1',
    period: '2025-01',
    invoiceDate: new Date('2025-01-15T00:00:00Z'),
    status: 'GENERATED',
    subtotalPaise: 500000n, // ₹5,000.00
    gstPaise: 90000n, // ₹900.00
    gstType: 'CGST_SGST',
    totalPaise: 590000n, // ₹5,900.00
    snapshot: {
      outletName: 'Sharma Kirana',
      firmName: 'Sharma Enterprises',
      panNumber: 'ABCPS1234D',
      retailerState: 'West Bengal',
      retailerGstin: '19ABCPS1234D1Z5',
    },
  };

  it('renders paise → ₹ with 2 decimals (no float drift)', () => {
    const { buffer } = buildInvoiceExportXlsx([cgstSgstRow], 'January 2025');
    const sheets = readWorkbook(buffer);
    const row = sheets['Invoices'][0];
    expect(row['Subtotal (₹)']).toBe('5000.00');
    expect(row['Total GST (₹)']).toBe('900.00');
    expect(row['Total (₹)']).toBe('5900.00');
  });

  it('splits CGST_SGST gst into equal CGST + SGST that sum back to gstPaise', () => {
    const { buffer } = buildInvoiceExportXlsx([cgstSgstRow]);
    const row = readWorkbook(buffer)['Invoices'][0];
    expect(row['CGST (₹)']).toBe('450.00');
    expect(row['SGST (₹)']).toBe('450.00');
    expect(row['IGST (₹)']).toBe('0.00');
    expect(row['GST Type']).toBe('CGST_SGST');
  });

  it('odd-paise gst split: remainder lands on CGST so CGST+SGST === gstPaise', () => {
    const oddRow: InvoiceExportRow = {
      ...cgstSgstRow,
      gstPaise: 901n, // ₹9.01 — odd paise
      subtotalPaise: 5006n,
      totalPaise: 5907n,
    };
    const row = readWorkbook(buildInvoiceExportXlsx([oddRow]).buffer)['Invoices'][0];
    // 901 → CGST 451 (4.51) + SGST 450 (4.50) = 901
    expect(row['CGST (₹)']).toBe('4.51');
    expect(row['SGST (₹)']).toBe('4.50');
  });

  it('puts IGST in the IGST column, leaves CGST/SGST at 0', () => {
    const igstRow: InvoiceExportRow = {
      ...cgstSgstRow,
      gstType: 'IGST',
    };
    igstRow.snapshot = { ...cgstSgstRow.snapshot, retailerGstin: '27ABCPS1234D1Z5' };
    const row = readWorkbook(buildInvoiceExportXlsx([igstRow]).buffer)['Invoices'][0];
    expect(row['IGST (₹)']).toBe('900.00');
    expect(row['CGST (₹)']).toBe('0.00');
    expect(row['SGST (₹)']).toBe('0.00');
  });

  it('accepts number-typed paise (post-JSON round-trip) identically to bigint', () => {
    const numberRow: InvoiceExportRow = {
      ...cgstSgstRow,
      subtotalPaise: 500000,
      gstPaise: 90000,
      totalPaise: 590000,
    };
    const row = readWorkbook(buildInvoiceExportXlsx([numberRow]).buffer)['Invoices'][0];
    expect(row['Subtotal (₹)']).toBe('5000.00');
    expect(row['Total (₹)']).toBe('5900.00');
  });

  it('neutralises spreadsheet formula injection in partner-supplied cells', () => {
    const evilRow: InvoiceExportRow = {
      ...cgstSgstRow,
      snapshot: {
        ...cgstSgstRow.snapshot,
        firmName: '=WEBSERVICE("http://evil")',
        outletName: '+1+1',
      },
    };
    const row = readWorkbook(buildInvoiceExportXlsx([evilRow]).buffer)['Invoices'][0];
    // Leading =/+ are defused with a leading apostrophe → Excel treats them as text.
    expect(row['Firm Name']).toBe('\'=WEBSERVICE("http://evil")');
    expect(row['Outlet Name']).toBe("'+1+1");
  });

  it('summary sheet totals are the paise sums rendered in ₹', () => {
    const second: InvoiceExportRow = {
      ...cgstSgstRow,
      invoiceNumber: 'TGSL-VIS-O2-202501-002',
      outletCode: 'O2',
      subtotalPaise: 300000n,
      gstPaise: 0n,
      gstType: null,
      totalPaise: 300000n,
    };
    const { buffer } = buildInvoiceExportXlsx([cgstSgstRow, second]);
    const summary = readWorkbook(buffer)['Summary'];
    const byField = Object.fromEntries(summary.map((r) => [r.Field, r.Value]));
    expect(byField['Total Invoices']).toBe(2);
    expect(byField['Total Subtotal (₹)']).toBe('8000.00'); // 5000 + 3000
    expect(byField['Total GST (₹)']).toBe('900.00');
    expect(byField['Total Invoice Value (₹)']).toBe('8900.00'); // 5900 + 3000
  });

  it('empty set still emits a labelled (header-only) Invoices sheet + summary', () => {
    const { buffer } = buildInvoiceExportXlsx([]);
    const sheets = readWorkbook(buffer);
    // No data rows, but the header row keys exist on the worksheet.
    const headerKeys = Object.keys(
      XLSX.utils.sheet_to_json(
        XLSX.read(buffer, { type: 'buffer' }).Sheets['Invoices'],
        { header: 1 },
      )[0] as Record<string, unknown>,
    );
    expect(headerKeys.length).toBeGreaterThan(0);
    const summary = sheets['Summary'];
    const byField = Object.fromEntries(summary.map((r) => [r.Field, r.Value]));
    expect(byField['Total Invoices']).toBe(0);
    expect(byField['Total Invoice Value (₹)']).toBe('0.00');
  });
});

describe('buildInvoiceUploadTemplate', () => {
  it('produces a parseable xlsx with the documented period columns', () => {
    const buffer = buildInvoiceUploadTemplate();
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {
      header: 1,
    }) as unknown[][];
    expect(aoa[0]).toEqual(['Period (YYYY-MM)', 'Outlet Code (optional)']);
  });
});

// ── InvoicesService tests ─────────────────────────────────────────────────────

// ── Mock Prisma TX ─────────────────────────────────────────────────────────────
const mockTx = {
  autoInvoice: {
    upsert: jest.fn(),
    findFirst: jest.fn(),
    // generateForBatch's up-front live-SERVICE-invoice check (owner 2026-12-16) → none by default.
    findMany: jest.fn().mockResolvedValue([]),
    update: jest.fn(),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn().mockResolvedValue({ id: 'inv-new' }),
  },
  creditPayoutEntry: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
  outlet: { findMany: jest.fn().mockResolvedValue([]) },
  gstReimbursement: { create: jest.fn() },
  // the per-(client, month) invoice lock (audit fix 2026-11-26)
  $executeRaw: jest.fn().mockResolvedValue(1),
};

// ── Mock Prisma ────────────────────────────────────────────────────────────────
const mockPrisma = {
  creditField: { findMany: jest.fn() },
  creditPayoutEntry: { findMany: jest.fn() },
  outlet: { findMany: jest.fn() },
  channelPartner: { findFirst: jest.fn() },
  autoInvoice: {
    count: jest.fn(),
    findMany: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn(),
  },
  // generateForPeriod ensures a HELD reimbursement (create + refresh self-heal); default: none exists.
  gstReimbursement: {
    findUnique: jest.fn().mockResolvedValue(null),
    create: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  $transaction: jest.fn(async (cb: (tx: typeof mockTx) => unknown) => cb(mockTx)),
  $executeRaw: jest.fn().mockResolvedValue(1),
};

// ── Fixtures ──────────────────────────────────────────────────────────────────

const admin: JwtPayload = {
  sub: 'admin1',
  role: 'CLIENT_ADMIN',
  clientId: 'deoleo',
  phone: '',
  name: '',
};

const gifsy: JwtPayload = {
  sub: 'g1',
  role: 'GIFSY_ADMIN',
  clientId: 'deoleo',
  phone: '',
  name: '',
};

const partnerUser: JwtPayload = {
  sub: 'partner1',
  role: 'PARTNER',
  clientId: 'deoleo',
  phone: '',
  name: '',
};

/** A KYC-complete REGULAR WB outlet fixture. */
const kycApprovedWBOutlet = {
  outletCode: 'O1',
  name: 'Test Store',
  state: 'West Bengal',
  partnerId: 'p1',
  partner: {
    id: 'p1',
    businessName: 'Test Enterprises',
    ownerName: 'Rajesh',
    phone: '9999999999',
    panNumber: 'ABCDE1234F',
    gstNumber: '19ABCDE1234F1Z5',
    entityType: 'INDIVIDUAL',
    gstRegistrationType: 'REGULAR',
    bankName: 'SBI',
    bankAccountNumber: '123456789',
    ifscCode: 'SBIN0001234',
    kycSubmissions: [{ status: 'APPROVED' }],
  },
};

// ── describe InvoicesService ───────────────────────────────────────────────────

describe('InvoicesService', () => {
  let service: InvoicesService;

  beforeEach(async () => {
    jest.clearAllMocks();

    // Default mockPrisma.autoInvoice.count = 0 (no prior invoices in this period)
    mockPrisma.autoInvoice.count.mockResolvedValue(0);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();
    service = module.get(InvoicesService);
  });

  // ── generateForPeriod ────────────────────────────────────────────────────────

  describe('generateForPeriod', () => {
    // Audit fix 2026-11-26: the run is ONE transaction behind the per-(client, month) invoice lock — the tx here is the
    // same mock client, so the existing expectations read the same calls.
    beforeEach(() => {
      mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
    });
    afterEach(() => {
      mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockTx));
    });

    it('runs in one transaction behind the per-(client, month) invoice lock (shared with confirm + cancel); a P2002 is rolled back to a savepoint', async () => {
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([]);
      await service.generateForPeriod(admin, { period: '2025-01' });
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mockPrisma.$executeRaw.mock.calls[0])).toContain('INVMONTH|deoleo|2025-01');
    });

    it('returns early if no separate-payout fields exist', async () => {
      mockPrisma.creditField.findMany.mockResolvedValue([]);

      const result = await service.generateForPeriod(admin, { period: '2025-01' });
      expect(result.generated).toBe(0);
      expect(mockPrisma.creditPayoutEntry.findMany).not.toHaveBeenCalled();
    });

    it('owner 2026-11-18: the per-period (Path-2) generation reads ONLY 194C visibility entries (null = legacy 194C)', async () => {
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([]);
      await service.generateForPeriod(admin, { period: '2025-01' });
      expect(mockPrisma.creditPayoutEntry.findMany.mock.calls[0][0].where.OR).toEqual([{ tdsSection: 'SEC_194C' }, { tdsSection: null }]);
    });

    it('returns early if no payout entries for the period', async () => {
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([]);

      const result = await service.generateForPeriod(admin, { period: '2025-01' });
      expect(result.generated).toBe(0);
    });

    it('generates an invoice for a KYC-approved REGULAR WB outlet (intra-state CGST_SGST)', async () => {
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([
        { outletId: 'O1', amountPaise: 500000n }, // ₹5,000
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([kycApprovedWBOutlet]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);
      mockPrisma.autoInvoice.create.mockResolvedValue({ id: 'inv1' });

      const result = await service.generateForPeriod(admin, { period: '2025-01' });

      expect(result.generated).toBe(1);
      expect(result.skipped).toHaveLength(0);

      const createData = mockPrisma.autoInvoice.create.mock.calls[0][0].data;
      // Verify GST computed as CGST_SGST (WB intra-state)
      expect(createData.gstType).toBe('CGST_SGST');
      expect(createData.subtotalPaise).toBe(500000n);
      // 9% + 9% = 90000 paise
      expect(createData.gstPaise).toBe(90000n);
      expect(createData.totalPaise).toBe(590000n);
      expect(createData.invoiceNumber).toMatch(/^TGSL-VIS-O1-202501-001$/);
      expect(createData.status).toBe('GENERATED');
      expect(createData.invoiceNumberEdited).toBe(false);
    });

    it('generates invoice with IGST for inter-state (non-WB GSTIN)', async () => {
      const interStateOutlet = {
        ...kycApprovedWBOutlet,
        state: 'Maharashtra',
        partner: {
          ...kycApprovedWBOutlet.partner,
          gstNumber: '27ABCDE1234F1Z5', // Maharashtra state code 27
        },
      };
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([
        { outletId: 'O1', amountPaise: 100000n }, // ₹1,000
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([interStateOutlet]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);
      mockPrisma.autoInvoice.create.mockResolvedValue({ id: 'inv2' });

      const result = await service.generateForPeriod(admin, { period: '2025-01' });
      expect(result.generated).toBe(1);

      const createData = mockPrisma.autoInvoice.create.mock.calls[0][0].data;
      expect(createData.gstType).toBe('IGST');
      // 18% of 100000 = 18000
      expect(createData.gstPaise).toBe(18000n);
      expect(createData.totalPaise).toBe(118000n);
    });

    it('generates invoice with no GST for UNREGISTERED outlet', async () => {
      const unregisteredOutlet = {
        ...kycApprovedWBOutlet,
        partner: {
          ...kycApprovedWBOutlet.partner,
          gstRegistrationType: 'UNREGISTERED',
          gstNumber: null,
        },
      };
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([
        { outletId: 'O1', amountPaise: 200000n },
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([unregisteredOutlet]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);
      mockPrisma.autoInvoice.create.mockResolvedValue({ id: 'inv3' });

      const result = await service.generateForPeriod(admin, { period: '2025-01' });
      expect(result.generated).toBe(1);

      const createData = mockPrisma.autoInvoice.create.mock.calls[0][0].data;
      expect(createData.gstType).toBeNull();
      expect(createData.gstPaise).toBe(0n);
      expect(createData.totalPaise).toBe(200000n);
    });

    it('skips outlet whose KYC is not APPROVED', async () => {
      const notApprovedOutlet = {
        ...kycApprovedWBOutlet,
        partner: {
          ...kycApprovedWBOutlet.partner,
          kycSubmissions: [{ status: 'PENDING_GIFSY' }],
        },
      };
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([
        { outletId: 'O1', amountPaise: 100000n },
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([notApprovedOutlet]);

      const result = await service.generateForPeriod(admin, { period: '2025-01' });
      expect(result.generated).toBe(0);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0].outletCode).toBe('O1');
      expect(result.skipped[0].reason).toMatch(/KYC not approved/i);
      expect(mockPrisma.autoInvoice.create).not.toHaveBeenCalled();
    });

    it('skips outlet with no KYC submission at all', async () => {
      const noKycOutlet = {
        ...kycApprovedWBOutlet,
        partner: {
          ...kycApprovedWBOutlet.partner,
          kycSubmissions: [],
        },
      };
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([
        { outletId: 'O1', amountPaise: 100000n },
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([noKycOutlet]);

      const result = await service.generateForPeriod(admin, { period: '2025-01' });
      expect(result.generated).toBe(0);
      expect(result.skipped[0].reason).toMatch(/KYC not approved/i);
    });

    it('skips outlet missing panNumber', async () => {
      const noPanOutlet = {
        ...kycApprovedWBOutlet,
        partner: { ...kycApprovedWBOutlet.partner, panNumber: null },
      };
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([
        { outletId: 'O1', amountPaise: 100000n },
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([noPanOutlet]);

      const result = await service.generateForPeriod(admin, { period: '2025-01' });
      expect(result.generated).toBe(0);
      expect(result.skipped[0].reason).toMatch(/panNumber/);
    });

    it('skips REGULAR outlet missing gstNumber', async () => {
      const noGstOutlet = {
        ...kycApprovedWBOutlet,
        partner: { ...kycApprovedWBOutlet.partner, gstNumber: null },
      };
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([
        { outletId: 'O1', amountPaise: 100000n },
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([noGstOutlet]);

      const result = await service.generateForPeriod(admin, { period: '2025-01' });
      expect(result.generated).toBe(0);
      expect(result.skipped[0].reason).toMatch(/REGULAR GST retailer missing gstNumber/);
    });

    it('is idempotent: a re-run refreshes a still-GENERATED invoice (create conflict → guarded updateMany)', async () => {
      mockPrisma.autoInvoice.count.mockResolvedValue(1);
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([
        { outletId: 'O1', amountPaise: 500000n },
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([kycApprovedWBOutlet]);
      // create hits the composite unique → P2002; the still-GENERATED row is refreshed.
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.0.0',
      });
      mockPrisma.autoInvoice.create.mockRejectedValue(p2002);
      // The disambiguation read finds THIS outlet's existing row → tuple conflict.
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({ id: 'inv1' });
      mockPrisma.autoInvoice.updateMany.mockResolvedValue({ count: 1 });

      const result = await service.generateForPeriod(admin, { period: '2025-01' });
      expect(result.generated).toBe(1);
      // The guarded refresh targets ONLY status:'GENERATED'.
      const where = mockPrisma.autoInvoice.updateMany.mock.calls[0][0].where;
      expect(where.status).toBe('GENERATED');
      expect(where.outletCode).toBe('O1');
    });

    it('audit fix 2026-11-26: the re-run only ever looks up / refreshes the SERVICE invoice — a TDS invoice of the same outlet + month (or a locked one) is never touched', async () => {
      mockPrisma.autoInvoice.count.mockResolvedValue(2);
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([{ outletId: 'O1', amountPaise: 500000n }]);
      mockPrisma.outlet.findMany.mockResolvedValue([kycApprovedWBOutlet]);
      const p2002 = new Prisma.PrismaClientKnownRequestError('x', { code: 'P2002', clientVersion: '5.0.0' });
      mockPrisma.autoInvoice.create.mockRejectedValue(p2002);
      // Only the TDS invoice exists for this outlet + month; the SERVICE-filtered lookup must not see it as the tuple.
      const tdsInvoice = { id: 'tds1', invoiceKind: 'TDS', status: 'GENERATED', lockedAt: new Date() };
      mockPrisma.autoInvoice.findFirst.mockImplementation(async (a: any) => (a?.where?.invoiceKind === 'SERVICE' ? null : tdsInvoice));
      mockPrisma.autoInvoice.updateMany.mockResolvedValue({ count: 0 });

      const result = await service.generateForPeriod(admin, { period: '2025-01' });

      for (const c of mockPrisma.autoInvoice.findFirst.mock.calls) expect(c[0].where.invoiceKind).toBe('SERVICE');
      for (const c of mockPrisma.autoInvoice.updateMany.mock.calls) {
        expect(c[0].where).toMatchObject({ invoiceKind: 'SERVICE', status: 'GENERATED', lockedAt: null, voidedAt: null });
      }
      // No SERVICE tuple → treated as a number collision and retried, never a refresh of the TDS invoice.
      expect(mockPrisma.autoInvoice.updateMany).not.toHaveBeenCalled();
      expect(result.skipped).toEqual([expect.objectContaining({ outletCode: 'O1', reason: expect.stringMatching(/unique invoice number/) })]);
    });

    it('SELF-HEAL: a refresh that (re)gains GST creates the missing HELD reimbursement', async () => {
      mockPrisma.autoInvoice.count.mockResolvedValue(1);
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([{ outletId: 'O1', amountPaise: 500000n }]);
      mockPrisma.outlet.findMany.mockResolvedValue([kycApprovedWBOutlet]); // REGULAR → GST applies
      const p2002 = new Prisma.PrismaClientKnownRequestError('x', { code: 'P2002', clientVersion: '5.0.0' });
      mockPrisma.autoInvoice.create.mockRejectedValue(p2002);
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({ id: 'inv1' }); // tuple exists + self-heal id read
      mockPrisma.autoInvoice.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.gstReimbursement.findUnique.mockResolvedValue(null); // no reimbursement yet

      await service.generateForPeriod(admin, { period: '2025-01' });

      expect(mockPrisma.gstReimbursement.create).toHaveBeenCalledTimes(1);
      const data = mockPrisma.gstReimbursement.create.mock.calls[0][0].data;
      expect(data).toMatchObject({ clientId: 'deoleo', autoInvoiceId: 'inv1', outletCode: 'O1', status: 'HELD' });
      expect(Number(data.gstPaise)).toBeGreaterThan(0);
    });

    it('SELF-HEAL is idempotent: an existing reimbursement is NOT duplicated on refresh', async () => {
      mockPrisma.autoInvoice.count.mockResolvedValue(1);
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([{ outletId: 'O1', amountPaise: 500000n }]);
      mockPrisma.outlet.findMany.mockResolvedValue([kycApprovedWBOutlet]);
      const p2002 = new Prisma.PrismaClientKnownRequestError('x', { code: 'P2002', clientVersion: '5.0.0' });
      mockPrisma.autoInvoice.create.mockRejectedValue(p2002);
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({ id: 'inv1' });
      mockPrisma.autoInvoice.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.gstReimbursement.findUnique.mockResolvedValue({ id: 'gr1' }); // already exists

      await service.generateForPeriod(admin, { period: '2025-01' });

      expect(mockPrisma.gstReimbursement.create).not.toHaveBeenCalled();
    });

    describe('B-M3: a regenerate that changes the GST reconciles the HELD reimbursement (never leaves it stale)', () => {
      const refreshWith = (outlet: unknown, reimb: unknown) => {
        mockPrisma.autoInvoice.count.mockResolvedValue(1);
        mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
        mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([{ outletId: 'O1', amountPaise: 500000n }]);
        mockPrisma.outlet.findMany.mockResolvedValue([outlet]);
        const p2002 = new Prisma.PrismaClientKnownRequestError('x', { code: 'P2002', clientVersion: '5.0.0' });
        mockPrisma.autoInvoice.create.mockRejectedValue(p2002);
        mockPrisma.autoInvoice.findFirst.mockResolvedValue({ id: 'inv1' });
        mockPrisma.autoInvoice.updateMany.mockResolvedValue({ count: 1 });
        mockPrisma.gstReimbursement.findUnique.mockResolvedValue(reimb);
      };
      const unregistered = { ...kycApprovedWBOutlet, partner: { ...kycApprovedWBOutlet.partner, gstRegistrationType: 'UNREGISTERED', gstNumber: null } };

      it('HELD + a LOWER GST base → the held amount is updated to the invoice GST (guarded on HELD)', async () => {
        refreshWith(kycApprovedWBOutlet, { id: 'gr1', status: 'HELD', gstPaise: 999_999n });
        const res = await service.generateForPeriod(admin, { period: '2025-01' });
        expect(mockPrisma.gstReimbursement.updateMany).toHaveBeenCalledTimes(1);
        const call = mockPrisma.gstReimbursement.updateMany.mock.calls[0][0];
        expect(call.where).toEqual({ id: 'gr1', status: 'HELD' });
        expect(call.data.gstPaise).not.toBe(999_999n);
        expect(Number(call.data.gstPaise)).toBeGreaterThan(0);
        expect(mockPrisma.gstReimbursement.create).not.toHaveBeenCalled();
        expect(res.warnings).toEqual([]);
      });

      it('HELD + the invoice no longer has GST → KEPT at ₹0 (still HELD, with a note) — never deleted', async () => {
        refreshWith(unregistered, { id: 'gr1', status: 'HELD', gstPaise: 90_000n });
        await service.generateForPeriod(admin, { period: '2025-01' });
        expect(mockPrisma.gstReimbursement.deleteMany).not.toHaveBeenCalled();
        expect(mockPrisma.gstReimbursement.updateMany).toHaveBeenCalledTimes(1);
        const call = mockPrisma.gstReimbursement.updateMany.mock.calls[0][0];
        expect(call.where).toEqual({ id: 'gr1', status: 'HELD' });
        expect(call.data.gstPaise).toBe(0n);
        expect(call.data.notes).toMatch(/₹900\.00/);
        expect(call.data.notes).toMatch(/no GST/i);
      });

      it('a ₹0 HELD row is REUSED when GST comes back (amount updated, no second row)', async () => {
        refreshWith(kycApprovedWBOutlet, { id: 'gr1', status: 'HELD', gstPaise: 0n });
        await service.generateForPeriod(admin, { period: '2025-01' });
        expect(mockPrisma.gstReimbursement.create).not.toHaveBeenCalled();
        const call = mockPrisma.gstReimbursement.updateMany.mock.calls[0][0];
        expect(call.where).toEqual({ id: 'gr1', status: 'HELD' });
        expect(Number(call.data.gstPaise)).toBeGreaterThan(0);
      });

      it('HELD + the same GST → untouched', async () => {
        refreshWith(kycApprovedWBOutlet, { id: 'gr1', status: 'HELD', gstPaise: 90_000n });
        await service.generateForPeriod(admin, { period: '2025-01' });
        const newGst = mockPrisma.autoInvoice.updateMany.mock.calls[0][0].data.gstPaise as bigint;
        mockPrisma.gstReimbursement.updateMany.mockClear();
        refreshWith(kycApprovedWBOutlet, { id: 'gr1', status: 'HELD', gstPaise: newGst });
        await service.generateForPeriod(admin, { period: '2025-01' });
        expect(mockPrisma.gstReimbursement.updateMany).not.toHaveBeenCalled();
        expect(mockPrisma.gstReimbursement.deleteMany).not.toHaveBeenCalled();
      });

      it('already RELEASED with a different amount → NOT changed, flagged LOUDLY in the result', async () => {
        refreshWith(kycApprovedWBOutlet, { id: 'gr1', status: 'RELEASED', gstPaise: 999_999n });
        const res = await service.generateForPeriod(admin, { period: '2025-01' });
        expect(mockPrisma.gstReimbursement.updateMany).not.toHaveBeenCalled();
        expect(mockPrisma.gstReimbursement.deleteMany).not.toHaveBeenCalled();
        expect(res.warnings).toHaveLength(1);
        expect(res.warnings[0].outletCode).toBe('O1');
        expect(res.warnings[0].reason).toMatch(/already released/i);
        expect(res.warnings[0].reason).toContain('₹9,999.99');
      });
    });

    it('does NOT mutate a PAID (finalized) invoice on re-run — guarded updateMany skips it', async () => {
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([
        { outletId: 'O1', amountPaise: 100000n },
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([kycApprovedWBOutlet]);
      mockPrisma.autoInvoice.count.mockResolvedValue(1);

      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.0.0',
      });
      mockPrisma.autoInvoice.create.mockRejectedValue(p2002);
      // The disambiguation read finds the row (tuple conflict); but it is PAID →
      // the status:'GENERATED' guard matches 0 rows.
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({ id: 'inv1' });
      mockPrisma.autoInvoice.updateMany.mockResolvedValue({ count: 0 });

      const result = await service.generateForPeriod(admin, { period: '2025-01' });
      expect(result.generated).toBe(0);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0].reason).toMatch(/finalized|PAID/i);
      // Proof the refresh was guarded on GENERATED (so a PAID row is never written).
      expect(mockPrisma.autoInvoice.updateMany.mock.calls[0][0].where.status).toBe('GENERATED');
    });

    it('AF-8: retries with the next sequence on a GLOBAL invoiceNumber collision — never skips the outlet', async () => {
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([
        { outletId: 'O1', amountPaise: 100000n },
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([kycApprovedWBOutlet]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);

      // P2002 on create — the GLOBAL invoiceNumber collided. The disambiguation read
      // finds NO row for this outlet's tuple → it's a number collision, not a re-run.
      const numberClash = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.0.0',
      });
      mockPrisma.autoInvoice.findFirst.mockResolvedValue(null); // tuple absent
      // First number (…-001) is taken; the retry (…-002) succeeds.
      mockPrisma.autoInvoice.create
        .mockRejectedValueOnce(numberClash)
        .mockResolvedValueOnce({ id: 'inv-retry' });

      const result = await service.generateForPeriod(admin, { period: '2025-01' });

      expect(result.generated).toBe(1);
      expect(result.skipped).toHaveLength(0);
      expect(mockPrisma.autoInvoice.create).toHaveBeenCalledTimes(2);
      // The retry advanced the sequence rather than skipping the outlet (AF-8).
      expect(mockPrisma.autoInvoice.create.mock.calls[0][0].data.invoiceNumber).toBe('TGSL-VIS-O1-202501-001');
      expect(mockPrisma.autoInvoice.create.mock.calls[1][0].data.invoiceNumber).toBe('TGSL-VIS-O1-202501-002');
      // A number collision must NOT trigger the tuple-refresh path.
      expect(mockPrisma.autoInvoice.updateMany).not.toHaveBeenCalled();
    });

    it('AF-8: gives up gracefully (skips, no infinite loop) if every number stays colliding', async () => {
      mockPrisma.creditField.findMany.mockResolvedValue([{ id: 'f1' }]);
      mockPrisma.creditPayoutEntry.findMany.mockResolvedValue([
        { outletId: 'O1', amountPaise: 100000n },
      ]);
      mockPrisma.outlet.findMany.mockResolvedValue([kycApprovedWBOutlet]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);

      const numberClash = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.0.0',
      });
      mockPrisma.autoInvoice.findFirst.mockResolvedValue(null); // tuple never exists → always a number collision
      mockPrisma.autoInvoice.create.mockRejectedValue(numberClash); // always collides

      const result = await service.generateForPeriod(admin, { period: '2025-01' });

      expect(result.generated).toBe(0);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0].reason).toMatch(/unique invoice number/i);
      // Bounded retry — not an unbounded loop.
      expect(mockPrisma.autoInvoice.create.mock.calls.length).toBeLessThanOrEqual(60);
      // updateMany (tuple-refresh) must never fire for a pure number collision.
      expect(mockPrisma.autoInvoice.updateMany).not.toHaveBeenCalled();
    });
  });

  // ── updateInvoiceNumber ───────────────────────────────────────────────────────

  describe('updateInvoiceNumber', () => {
    const dto: UpdateInvoiceNumberDto = { invoiceNumber: 'TGSL-VIS-O1-202501-099' };

    it('updates the number and sets invoiceNumberEdited = true', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        partnerId: 'p1',
        status: 'GENERATED',
      });
      mockPrisma.autoInvoice.update.mockResolvedValue({
        id: 'inv1',
        invoiceNumber: 'TGSL-VIS-O1-202501-099',
        invoiceNumberEdited: true,
      });

      const result = await service.updateInvoiceNumber(admin, 'inv1', dto);
      expect(result.invoiceNumberEdited).toBe(true);
      const updateData = mockPrisma.autoInvoice.update.mock.calls[0][0].data;
      expect(updateData.invoiceNumber).toBe('TGSL-VIS-O1-202501-099');
      expect(updateData.invoiceNumberEdited).toBe(true);
    });

    it('trims and uppercases the number before persisting', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        partnerId: 'p1',
        status: 'GENERATED',
      });
      mockPrisma.autoInvoice.update.mockResolvedValue({ id: 'inv1', invoiceNumberEdited: true });

      // Service normalises: trim + toUpperCase before persisting.
      const dtoLower: UpdateInvoiceNumberDto = { invoiceNumber: '  tgsl-vis-o1-202501-099  ' };
      await service.updateInvoiceNumber(admin, 'inv1', dtoLower);
      const updateData = mockPrisma.autoInvoice.update.mock.calls[0][0].data;
      expect(updateData.invoiceNumber).toBe('TGSL-VIS-O1-202501-099');
    });

    it('throws NotFoundException when invoice not found or outside tenant', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue(null);
      await expect(
        service.updateInvoiceNumber(admin, 'ghost', dto),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws 409 once locked at UTR entry (lockedAt != null) — design D12', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        partnerId: 'p1',
        status: 'GENERATED',
        lockedAt: new Date('2026-05-10T00:00:00Z'),
      });
      await expect(
        service.updateInvoiceNumber(admin, 'inv1', dto),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('FIX-5: a TDS-kind invoice number is IMMUTABLE (409) even when not lockedAt — for admin', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv-tds',
        clientId: 'deoleo',
        partnerId: 'p1',
        status: 'GENERATED',
        invoiceKind: 'TDS',
        lockedAt: null,
      });
      await expect(
        service.updateInvoiceNumber(admin, 'inv-tds', dto),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mockPrisma.autoInvoice.update).not.toHaveBeenCalled();
    });

    it('a manually-PAID but NOT-yet-locked invoice stays editable (lock moved to UTR)', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        partnerId: 'p1',
        status: 'PAID',
        lockedAt: null,
      });
      mockPrisma.autoInvoice.update.mockResolvedValue({ id: 'inv1', invoiceNumberEdited: true });
      const result = await service.updateInvoiceNumber(admin, 'inv1', dto);
      expect(result.invoiceNumberEdited).toBe(true);
    });

    it('throws 409 when invoice number already in use (P2002)', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        partnerId: 'p1',
        status: 'GENERATED',
      });
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', {
        code: 'P2002',
        clientVersion: '5.0.0',
      });
      mockPrisma.autoInvoice.update.mockRejectedValue(p2002);

      await expect(
        service.updateInvoiceNumber(admin, 'inv1', dto),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('partner cannot edit another partner invoice (ForbiddenException)', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        partnerId: 'p-OTHER',
        status: 'GENERATED',
      });
      // caller resolves to partner 'p1'
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ id: 'p1' });

      await expect(
        service.updateInvoiceNumber(partnerUser, 'inv1', dto),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('partner can edit their OWN invoice', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        partnerId: 'p1',
        status: 'GENERATED',
      });
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ id: 'p1' });
      mockPrisma.autoInvoice.update.mockResolvedValue({ id: 'inv1', invoiceNumberEdited: true });

      const result = await service.updateInvoiceNumber(partnerUser, 'inv1', dto);
      expect(result.invoiceNumberEdited).toBe(true);
    });
  });

  // ── generateForBatch (invoice-at-CONFIRM) ─────────────────────────────────────

  describe('generateForBatch', () => {
    const visEntries = [
      { id: 'e1', outletId: 'O1', outletName: 'Test Store', amountPaise: 500000n },
    ];

    it('creates a SERVICE invoice + GST holdback and links the entries (WB REGULAR)', async () => {
      mockTx.creditPayoutEntry.findMany.mockResolvedValue(visEntries);
      mockTx.outlet.findMany.mockResolvedValue([
        {
          outletCode: 'O1',
          name: 'Test Store',
          state: 'West Bengal',
          partner: {
            id: 'p1',
            businessName: 'Test Enterprises',
            ownerName: 'Rajesh',
            phone: '9999999999',
            panNumber: 'ABCDE1234F',
            gstNumber: '19ABCDE1234F1Z5',
            entityType: 'INDIVIDUAL',
            gstRegistrationType: 'REGULAR',
            bankName: 'SBI',
            bankAccountNumber: '123',
            ifscCode: 'SBIN0001234',
            kycSubmissions: [{ status: 'APPROVED' }],
          },
        },
      ]);
      mockTx.autoInvoice.findFirst.mockResolvedValue(null); // no existing SERVICE invoice
      mockTx.autoInvoice.count.mockResolvedValue(0);
      mockTx.autoInvoice.create.mockResolvedValue({ id: 'inv-svc' });

      const res = await service.generateForBatch(mockTx as never, {
        clientId: 'deoleo',
        period: '2026-05',
        batchId: 'b1',
        visibilityFieldIds: ['f-vis'],
      });

      expect(res.generated).toBe(1);
      const created = mockTx.autoInvoice.create.mock.calls[0][0].data;
      expect(created.invoiceKind).toBe('SERVICE');
      expect(created.subtotalPaise).toBe(500000n);
      expect(created.gstType).toBe('CGST_SGST');
      expect(created.gstPaise).toBe(90000n);
      // Narration = the exact D14 wording.
      expect(created.snapshot.description).toBe(
        'Payment for Marketing and support services for the month of May 2026',
      );
      // GST holdback created (D5) for the GST-registered retailer.
      expect(mockTx.gstReimbursement.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'HELD', gstPaise: 90000n, autoInvoiceId: 'inv-svc' }),
        }),
      );
      // Entries linked to the new invoice.
      expect(mockTx.creditPayoutEntry.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['e1'] } },
        data: { autoInvoiceId: 'inv-svc' },
      });
    });

    it('owner 2026-12-16: an outlet that already has the month’s LIVE SERVICE invoice REFUSES the batch (no silent re-link)', async () => {
      mockTx.creditPayoutEntry.findMany.mockResolvedValue(visEntries);
      mockTx.autoInvoice.findMany.mockResolvedValueOnce([
        { id: 'inv-1', outletCode: 'O1', invoiceNumber: 'SB-O1-2026-05-1', creditEntries: [{ status: 'PENDING', fieldId: 'f-vis', amountPaise: 500000n }] },
      ]);
      await expect(
        service.generateForBatch(mockTx as never, { clientId: 'deoleo', period: '2026-05', batchId: 'b1', visibilityFieldIds: ['f-vis'] }),
      ).rejects.toMatchObject({
        status: 409,
        response: {
          message: expect.stringMatching(/^This outlet already has a May 2026 invoice; a second batch for that month can't be invoiced\. Remove these rows or contact Gifsy: O1 \(SB-O1-2026-05-1 — a payout on it is pending or paid\)/),
          details: { invoiceConflicts: [{ outletCode: 'O1', invoiceNumber: 'SB-O1-2026-05-1', reason: 'ACTIVE' }] },
        },
      });
      expect(mockTx.autoInvoice.findMany.mock.calls.at(-1)![0].where).toMatchObject({ outletCode: { in: ['O1'] }, invoiceKind: 'SERVICE', voidedAt: null, period: '2026-05' });
      expect(mockTx.autoInvoice.create).not.toHaveBeenCalled();
      expect(mockTx.creditPayoutEntry.updateMany).not.toHaveBeenCalled();
      expect(mockTx.gstReimbursement.create).not.toHaveBeenCalled();
    });

    // ── Owner 2026-12-16 exception: re-payment of an invoice whose payouts are all cancelled / reversed ──
    const visEntriesF = [{ id: 'e1', outletId: 'O1', outletName: 'Test Store', fieldId: 'f-vis', amountPaise: 500000n }];
    const liveInv = (entries: Array<{ status: string; amountPaise: bigint; fieldId?: string }>) => [{
      id: 'inv-1', outletCode: 'O1', invoiceNumber: 'SB-O1-2026-05-1',
      creditEntries: entries.map((e) => ({ fieldId: 'f-vis', ...e })),
    }];
    const gen = () => service.generateForBatch(mockTx as never, { clientId: 'deoleo', period: '2026-05', batchId: 'b2', visibilityFieldIds: ['f-vis'] });

    it('re-payment: every payout on the invoice CANCELLED / REVERSED and the same amount → ALLOWED, linked to that invoice', async () => {
      mockTx.creditPayoutEntry.findMany.mockResolvedValue(visEntriesF);
      mockTx.autoInvoice.findMany.mockResolvedValueOnce(liveInv([{ status: 'CANCELLED', amountPaise: 300000n }, { status: 'REVERSED', amountPaise: 200000n }]));
      await expect(gen()).resolves.toEqual({ generated: 0, linked: 1, skipped: [] });
      expect(mockTx.creditPayoutEntry.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['e1'] } }, data: { autoInvoiceId: 'inv-1' } });
      expect(mockTx.autoInvoice.create).not.toHaveBeenCalled();
      expect(mockTx.gstReimbursement.create).not.toHaveBeenCalled();
    });

    it.each([
      ['one payout on it still PENDING', [{ status: 'CANCELLED', amountPaise: 300000n }, { status: 'PENDING', amountPaise: 200000n }], 'ACTIVE'],
      ['one payout on it PAID', [{ status: 'PAID', amountPaise: 500000n }], 'ACTIVE'],
      ['its payout FAILED (re-banked in the next payout file — would pay twice)', [{ status: 'FAILED', amountPaise: 500000n }], 'FAILED'],
      ['all cancelled but the re-paid amount differs', [{ status: 'CANCELLED', amountPaise: 400000n }], 'AMOUNT'],
      ['all cancelled but for a different field', [{ status: 'CANCELLED', amountPaise: 500000n, fieldId: 'f-other' }], 'AMOUNT'],
    ])('re-payment BLOCKED: %s', async (_n, entries, reason) => {
      mockTx.creditPayoutEntry.findMany.mockResolvedValue(visEntriesF);
      mockTx.autoInvoice.findMany.mockResolvedValueOnce(liveInv(entries));
      await expect(gen()).rejects.toMatchObject({ status: 409, response: { details: { invoiceConflicts: [{ outletCode: 'O1', reason }] } } });
      expect(mockTx.creditPayoutEntry.updateMany).not.toHaveBeenCalled();
      expect(mockTx.autoInvoice.create).not.toHaveBeenCalled();
    });

    it('the per-outlet re-check under the lock refuses too (belt and braces) — never re-links', async () => {
      mockTx.creditPayoutEntry.findMany.mockResolvedValue(visEntries);
      mockTx.outlet.findMany.mockResolvedValue([
        {
          outletCode: 'O1', name: 'Test Store', state: 'West Bengal',
          partner: {
            id: 'p1', businessName: 'Test', ownerName: 'R', phone: '9', panNumber: 'ABCDE1234F',
            gstNumber: '19ABCDE1234F1Z5', entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR',
            bankName: '', bankAccountNumber: '', ifscCode: '',
            kycSubmissions: [{ status: 'APPROVED' }],
          },
        },
      ]);
      mockTx.autoInvoice.findFirst.mockResolvedValue({ id: 'inv-existing', invoiceNumber: 'SB-1' });

      await expect(service.generateForBatch(mockTx as never, {
        clientId: 'deoleo', period: '2026-05', batchId: 'b1', visibilityFieldIds: ['f-vis'],
      })).rejects.toMatchObject({ status: 409, response: { details: { invoiceConflicts: [{ outletCode: 'O1', invoiceNumber: 'SB-1' }] } } });

      expect(mockTx.autoInvoice.create).not.toHaveBeenCalled();
      expect(mockTx.gstReimbursement.create).not.toHaveBeenCalled();
      expect(mockTx.creditPayoutEntry.updateMany).not.toHaveBeenCalled();
    });

    it('creates NO GST holdback for an UNREGISTERED retailer', async () => {
      mockTx.creditPayoutEntry.findMany.mockResolvedValue(visEntries);
      mockTx.outlet.findMany.mockResolvedValue([
        {
          outletCode: 'O1', name: 'Test Store', state: 'West Bengal',
          partner: {
            id: 'p1', businessName: 'Test', ownerName: 'R', phone: '9', panNumber: 'ABCDE1234F',
            gstNumber: null, entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED',
            bankName: '', bankAccountNumber: '', ifscCode: '',
            kycSubmissions: [{ status: 'APPROVED' }],
          },
        },
      ]);
      mockTx.autoInvoice.findFirst.mockResolvedValue(null);
      mockTx.autoInvoice.count.mockResolvedValue(0);
      mockTx.autoInvoice.create.mockResolvedValue({ id: 'inv-svc' });

      const res = await service.generateForBatch(mockTx as never, {
        clientId: 'deoleo', period: '2026-05', batchId: 'b1', visibilityFieldIds: ['f-vis'],
      });

      expect(res.generated).toBe(1);
      expect(mockTx.autoInvoice.create.mock.calls[0][0].data.gstType).toBeNull();
      expect(mockTx.gstReimbursement.create).not.toHaveBeenCalled();
    });

    it('skips a not-KYC-approved outlet (no invoice, entries left unlinked)', async () => {
      mockTx.creditPayoutEntry.findMany.mockResolvedValue(visEntries);
      mockTx.outlet.findMany.mockResolvedValue([
        {
          outletCode: 'O1', name: 'Test Store', state: 'West Bengal',
          partner: {
            id: 'p1', businessName: 'Test', ownerName: 'R', phone: '9', panNumber: 'ABCDE1234F',
            gstNumber: '19ABCDE1234F1Z5', entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR',
            bankName: '', bankAccountNumber: '', ifscCode: '',
            kycSubmissions: [{ status: 'PENDING_GIFSY' }],
          },
        },
      ]);

      const res = await service.generateForBatch(mockTx as never, {
        clientId: 'deoleo', period: '2026-05', batchId: 'b1', visibilityFieldIds: ['f-vis'],
      });

      expect(res.generated).toBe(0);
      expect(res.skipped[0].reason).toMatch(/KYC not approved/i);
      expect(mockTx.autoInvoice.create).not.toHaveBeenCalled();
    });

    it('owner 2026-11-18: ONLY visibility frozen 194C is invoiced — the entry read excludes 194R (null = legacy 194C)', async () => {
      // The DB applies the filter; model it: the confirm's only visibility entry is frozen 194R → none returned.
      mockTx.creditPayoutEntry.findMany.mockImplementation(async (a: { where: { OR?: unknown } }) =>
        a.where.OR ? [] : visEntries,
      );
      const res = await service.generateForBatch(mockTx as never, {
        clientId: 'bajaj', period: '2026-05', batchId: 'b1', visibilityFieldIds: ['f-vis'],
      });
      expect(mockTx.creditPayoutEntry.findMany.mock.calls[0][0].where.OR).toEqual([{ tdsSection: 'SEC_194C' }, { tdsSection: null }]);
      expect(res).toEqual({ generated: 0, linked: 0, skipped: [] });
      expect(mockTx.autoInvoice.create).not.toHaveBeenCalled();
      expect(mockTx.gstReimbursement.create).not.toHaveBeenCalled();
    });

    it('no-ops when there are no visibility fields', async () => {
      const res = await service.generateForBatch(mockTx as never, {
        clientId: 'deoleo', period: '2026-05', batchId: 'b1', visibilityFieldIds: [],
      });
      expect(res).toEqual({ generated: 0, linked: 0, skipped: [] });
      expect(mockTx.creditPayoutEntry.findMany).not.toHaveBeenCalled();
    });
  });

  // ── createTdsInvoice (GROSS-UP at-threshold) ───────────────────────────────────

  describe('createTdsInvoice', () => {
    const baseParams = {
      clientId: 'deoleo',
      period: '2026-05',
      panNumber: 'ABCDE1234F',
      fyLabel: '2026-27',
      bodyPaise: 110000n,
      partnerId: 'p1',
      outletCode: 'O1',
      outletName: 'Test Store',
      retailerState: 'West Bengal',
      businessName: 'Test Enterprises',
      ownerName: 'Rajesh',
      phone: '9999999999',
      entityType: 'INDIVIDUAL',
      bankName: 'SBI',
      accountNumber: '123',
      ifscCode: 'SBIN0001234',
      // FIX-1: monthly-incremental top-up seq + anchor flag.
      seq: 1,
      isAnchor: true,
    };

    it('creates an ANCHOR (seq=1) TDS-kind invoice with the linked tuple, born LOCKED, + GST holdback', async () => {
      mockTx.autoInvoice.create.mockResolvedValue({ id: 'inv-tds' });

      const res = await service.createTdsInvoice(mockTx as never, {
        ...baseParams,
        gstRegistrationType: 'REGULAR',
        gstNumber: '19ABCDE1234F1Z5',
      });

      const data = mockTx.autoInvoice.create.mock.calls[0][0].data;
      expect(data.invoiceKind).toBe('TDS');
      // Anchor carries the linked (PAN, FY) tuple that satisfies the partial unique.
      expect(data.linkedPanNumber).toBe('ABCDE1234F');
      expect(data.linkedFyLabel).toBe('2026-27');
      expect(data.subtotalPaise).toBe(110000n);
      // FIX-1: number now carries the monthly top-up seq.
      expect(data.invoiceNumber).toBe('TGSL-TDS-ABCDE1234F-202627-001');
      // FIX-5: a TDS invoice is born LOCKED (number immutable).
      expect(data.lockedAt).toBeInstanceOf(Date);
      expect(data.snapshot.description).toBe(
        'Payment for Marketing and support services for the month of May 2026',
      );
      // GST on the TDS invoice follows the normal holdback (D9).
      expect(mockTx.gstReimbursement.create).toHaveBeenCalled();
      expect(res).toMatchObject({ invoiceId: 'inv-tds', gstApplicable: true });
    });

    it('FIX-1: a TOP-UP (seq>1, isAnchor=false) leaves the linked tuple NULL so it coexists under the partial unique', async () => {
      mockTx.autoInvoice.create.mockResolvedValue({ id: 'inv-tds-topup' });
      await service.createTdsInvoice(mockTx as never, {
        ...baseParams,
        seq: 2,
        isAnchor: false,
        gstRegistrationType: 'UNREGISTERED',
        gstNumber: null,
      });
      const data = mockTx.autoInvoice.create.mock.calls[0][0].data;
      // Non-anchor top-up: linked tuple NULL (distinct in the partial unique → coexists), number seq=002.
      expect(data.linkedPanNumber).toBeNull();
      expect(data.linkedFyLabel).toBeNull();
      expect(data.invoiceNumber).toBe('TGSL-TDS-ABCDE1234F-202627-002');
      // Still born locked.
      expect(data.lockedAt).toBeInstanceOf(Date);
    });

    it('no GST holdback when the retailer is UNREGISTERED', async () => {
      mockTx.autoInvoice.create.mockResolvedValue({ id: 'inv-tds2' });
      const res = await service.createTdsInvoice(mockTx as never, {
        ...baseParams,
        gstRegistrationType: 'UNREGISTERED',
        gstNumber: null,
      });
      expect(mockTx.gstReimbursement.create).not.toHaveBeenCalled();
      expect(res.gstApplicable).toBe(false);
    });
  });

  // ── markPaid ─────────────────────────────────────────────────────────────────

  describe('markPaid', () => {
    it('transitions GENERATED → PAID', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        status: 'GENERATED',
      });
      mockPrisma.autoInvoice.update.mockResolvedValue({
        id: 'inv1',
        status: 'PAID',
      });

      const result = await service.markPaid(gifsy, 'inv1');
      expect(result.status).toBe('PAID');
      const updateData = mockPrisma.autoInvoice.update.mock.calls[0][0].data;
      expect(updateData.status).toBe('PAID');
      // FIX-6: marking PAID also LOCKS the number (so a manual PAID outside the UTR flow is not
      // left editable).
      expect(updateData.lockedAt).toBeInstanceOf(Date);
    });

    it('FIX-6: markPaid preserves an existing lockedAt (idempotent lock)', async () => {
      const existingLock = new Date('2026-05-01T00:00:00Z');
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1', clientId: 'deoleo', status: 'GENERATED', lockedAt: existingLock,
      });
      mockPrisma.autoInvoice.update.mockResolvedValue({ id: 'inv1', status: 'PAID' });
      await service.markPaid(gifsy, 'inv1');
      expect(mockPrisma.autoInvoice.update.mock.calls[0][0].data.lockedAt).toBe(existingLock);
    });

    it('is idempotent: re-calling on a PAID invoice returns no-op result', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        status: 'PAID',
      });

      const result = await service.markPaid(gifsy, 'inv1') as { message?: string };
      expect(result.message).toMatch(/no-op/i);
      expect(mockPrisma.autoInvoice.update).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when invoice not found', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue(null);
      await expect(service.markPaid(gifsy, 'ghost')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ── list ─────────────────────────────────────────────────────────────────────

  describe('VOID invoices (payout cancellation, owner 2026-11-25)', () => {
    it('lists hide VOID by default (admin + partner); an admin can ask for them; a partner never sees one', async () => {
      mockPrisma.autoInvoice.findMany.mockResolvedValue([]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);
      await service.list(admin, {});
      expect(mockPrisma.autoInvoice.findMany.mock.calls[0][0].where.status).toEqual({ not: 'VOID' });
      await service.list(admin, { status: 'VOID' });
      expect(mockPrisma.autoInvoice.findMany.mock.calls[1][0].where.status).toBe('VOID');
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ id: 'p1' });
      const r = await service.list(partnerUser, { status: 'VOID' });
      expect(r.invoices).toEqual([]);
    });

    it('a VOID invoice cannot be marked paid or renumbered', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({ id: 'inv1', clientId: 'deoleo', status: 'VOID', invoiceKind: 'SERVICE', lockedAt: null });
      await expect(service.markPaid(gifsy, 'inv1')).rejects.toThrow(/voided/);
      await expect(service.updateInvoiceNumber(admin, 'inv1', { invoiceNumber: 'X-1' })).rejects.toThrow(/voided/);
      expect(mockPrisma.autoInvoice.update).not.toHaveBeenCalled();
    });

    it('generateForBatch: only a LIVE invoice is reused — a later upload for an outlet+month whose invoice is VOID gets a NEW one', async () => {
      mockTx.creditPayoutEntry.findMany.mockResolvedValue([{ id: 'e9', outletId: 'O1', outletName: 'Test Store', amountPaise: 300000n }]);
      mockTx.outlet.findMany.mockResolvedValue([
        {
          outletCode: 'O1', name: 'Test Store', state: 'West Bengal',
          partner: {
            id: 'p1', businessName: 'Test Enterprises', ownerName: 'Rajesh', phone: '9999999999', panNumber: 'ABCDE1234F',
            gstNumber: null, entityType: 'INDIVIDUAL', gstRegistrationType: 'UNREGISTERED', bankName: 'SBI',
            bankAccountNumber: '123', ifscCode: 'SBIN0001234', kycSubmissions: [{ status: 'APPROVED' }],
          },
        },
      ]);
      mockTx.autoInvoice.findFirst.mockResolvedValue(null); // the VOID one is filtered out by voidedAt: null
      mockTx.autoInvoice.count.mockResolvedValue(1);
      mockTx.autoInvoice.create.mockResolvedValue({ id: 'inv-new' });
      const res = await service.generateForBatch(mockTx as never, { clientId: 'deoleo', period: '2026-05', batchId: 'b2', visibilityFieldIds: ['f-vis'] });
      expect(mockTx.autoInvoice.findFirst.mock.calls[0][0].where).toMatchObject({ outletCode: 'O1', invoiceKind: 'SERVICE', voidedAt: null });
      expect(res.generated).toBe(1);
      expect(res.skipped).toEqual([]);
      expect(mockTx.creditPayoutEntry.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['e9'] } }, data: { autoInvoiceId: 'inv-new' } });
    });
  });

  describe('list', () => {
    it('scopes to the tenant clientId for admin', async () => {
      mockPrisma.autoInvoice.findMany.mockResolvedValue([]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);

      await service.list(admin, {});
      const where = mockPrisma.autoInvoice.findMany.mock.calls[0][0].where;
      expect(where.clientId).toBe('deoleo');
      expect(where.partnerId).toBeUndefined();
    });

    it('additionally scopes to partnerId for partner roles', async () => {
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ id: 'p1' });
      mockPrisma.autoInvoice.findMany.mockResolvedValue([]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);

      await service.list(partnerUser, {});
      const where = mockPrisma.autoInvoice.findMany.mock.calls[0][0].where;
      expect(where.partnerId).toBe('p1');
    });

    it('applies period + status + outletCode filters', async () => {
      mockPrisma.autoInvoice.findMany.mockResolvedValue([]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);

      await service.list(admin, { period: '2025-01', status: 'PAID', outletCode: 'O1' });
      const where = mockPrisma.autoInvoice.findMany.mock.calls[0][0].where;
      expect(where.period).toBe('2025-01');
      expect(where.status).toBe('PAID');
      expect(where.outletCode).toBe('O1');
    });

    it('applies the server-side search OR (invoiceNumber + outletCode) on BOTH find and count', async () => {
      mockPrisma.autoInvoice.findMany.mockResolvedValue([]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);

      await service.list(admin, { search: 'TGSL-VIS' });

      const findWhere = mockPrisma.autoInvoice.findMany.mock.calls[0][0].where;
      const countWhere = mockPrisma.autoInvoice.count.mock.calls[0][0].where;
      const expectedOr = [
        { invoiceNumber: { contains: 'TGSL-VIS', mode: 'insensitive' } },
        { outletCode: { contains: 'TGSL-VIS', mode: 'insensitive' } },
      ];
      expect(findWhere.OR).toEqual(expectedOr);
      // The count MUST use the SAME where (incl. the search OR) or the page count lies.
      expect(countWhere.OR).toEqual(expectedOr);
      // Search NARROWS within tenant scope — clientId is still pinned.
      expect(findWhere.clientId).toBe('deoleo');
    });

    it('search is trimmed and omitted when blank (no OR clause)', async () => {
      mockPrisma.autoInvoice.findMany.mockResolvedValue([]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);

      await service.list(admin, { search: '   ' });
      const where = mockPrisma.autoInvoice.findMany.mock.calls[0][0].where;
      expect(where.OR).toBeUndefined();
    });

    it('paginates: skip/take derive from page/limit', async () => {
      mockPrisma.autoInvoice.findMany.mockResolvedValue([]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);

      const res = await service.list(admin, { page: 3, limit: 10 });
      const args = mockPrisma.autoInvoice.findMany.mock.calls[0][0];
      expect(args.skip).toBe(20); // (3 - 1) * 10
      expect(args.take).toBe(10);
      expect(res.pagination).toEqual({ page: 3, limit: 10, total: 0, pages: 0 });
    });
  });

  // ── getById ───────────────────────────────────────────────────────────────────

  describe('getById', () => {
    it('returns invoice for admin', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({ id: 'inv1', clientId: 'deoleo', partnerId: 'p1' });
      const result = await service.getById(admin, 'inv1');
      expect(result).toBeDefined();
    });

    it('throws NotFoundException when not found', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue(null);
      await expect(service.getById(admin, 'ghost')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ForbiddenException when partner tries to access another partner invoice', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({ id: 'inv1', clientId: 'deoleo', partnerId: 'p-OTHER' });
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ id: 'p1' });
      await expect(service.getById(partnerUser, 'inv1')).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ── Wave 3: x-active-partner-id selector (login picker) ────────────────────────

  describe('active partner selector (Wave 3)', () => {
    // A partner login carrying a real phone (needed for sibling resolution).
    const partnerWithPhone: JwtPayload = {
      sub: 'partner1',
      role: 'PARTNER',
      clientId: 'deoleo',
      phone: '9990000001',
      name: '',
    };

    it('list: no selector → own partnerId (today’s behaviour)', async () => {
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ id: 'p1', groupId: 'g1' });
      mockPrisma.autoInvoice.findMany.mockResolvedValue([]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);

      await service.list(partnerWithPhone, {});
      const where = mockPrisma.autoInvoice.findMany.mock.calls[0][0].where;
      expect(where.partnerId).toBe('p1');
      // Only the own lookup ran — no sibling query on the absent-header hot path.
      expect(mockPrisma.channelPartner.findFirst).toHaveBeenCalledTimes(1);
    });

    it('list: valid sibling selector → the sibling’s invoices', async () => {
      mockPrisma.channelPartner.findFirst
        .mockResolvedValueOnce({ id: 'p1', groupId: 'g1' }) // own
        .mockResolvedValueOnce({ id: 'p2' }); // resolved sibling
      mockPrisma.autoInvoice.findMany.mockResolvedValue([]);
      mockPrisma.autoInvoice.count.mockResolvedValue(0);

      await service.list(partnerWithPhone, {}, 'p2');
      const where = mockPrisma.autoInvoice.findMany.mock.calls[0][0].where;
      expect(where.partnerId).toBe('p2');
    });

    it('list: forbidden selector → ForbiddenException', async () => {
      mockPrisma.channelPartner.findFirst
        .mockResolvedValueOnce({ id: 'p1', groupId: 'g1' }) // own
        .mockResolvedValueOnce(null); // not an operable sibling
      await expect(
        service.list(partnerWithPhone, {}, 'p-OTHER'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('getById: switched partner sees the ACTIVE (sibling) outlet invoice', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        partnerId: 'p2',
      });
      mockPrisma.channelPartner.findFirst
        .mockResolvedValueOnce({ id: 'p1', groupId: 'g1' }) // own
        .mockResolvedValueOnce({ id: 'p2' }); // resolved sibling
      const result = await service.getById(partnerWithPhone, 'inv1', 'p2');
      expect(result).toBeDefined();
    });

    it('getById: forbidden selector → ForbiddenException', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        partnerId: 'p2',
      });
      mockPrisma.channelPartner.findFirst
        .mockResolvedValueOnce({ id: 'p1', groupId: 'g1' })
        .mockResolvedValueOnce(null);
      await expect(
        service.getById(partnerWithPhone, 'inv1', 'bad'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('updateInvoiceNumber: switched partner edits the ACTIVE outlet invoice', async () => {
      mockPrisma.autoInvoice.findFirst.mockResolvedValue({
        id: 'inv1',
        clientId: 'deoleo',
        partnerId: 'p2',
        status: 'GENERATED',
      });
      mockPrisma.channelPartner.findFirst
        .mockResolvedValueOnce({ id: 'p1', groupId: 'g1' })
        .mockResolvedValueOnce({ id: 'p2' });
      mockPrisma.autoInvoice.update.mockResolvedValue({ id: 'inv1', invoiceNumberEdited: true });

      const result = await service.updateInvoiceNumber(
        partnerWithPhone,
        'inv1',
        { invoiceNumber: 'TGSL-VIS-O2-202501-001' },
        'p2',
      );
      expect(result.invoiceNumberEdited).toBe(true);
    });
  });

  // ── exportXlsx (#44) ───────────────────────────────────────────────────────────

  describe('exportXlsx', () => {
    const dbInvoice = {
      id: 'inv1',
      invoiceNumber: 'TGSL-VIS-O1-202501-001',
      outletCode: 'O1',
      period: '2025-01',
      invoiceDate: new Date('2025-01-15T00:00:00Z'),
      status: 'GENERATED',
      subtotalPaise: 500000n,
      gstPaise: 90000n,
      gstType: 'CGST_SGST',
      totalPaise: 590000n,
      snapshot: {
        outletName: 'Sharma Kirana',
        firmName: 'Sharma Enterprises',
        panNumber: 'ABCPS1234D',
        retailerState: 'West Bengal',
        retailerGstin: '19ABCPS1234D1Z5',
      },
    };

    it('admin export is tenant-scoped (clientId pinned, no partnerId filter)', async () => {
      mockPrisma.autoInvoice.findMany.mockResolvedValue([dbInvoice]);
      const { buffer, filename } = await service.exportXlsx(admin, { period: '2025-01' });

      const where = mockPrisma.autoInvoice.findMany.mock.calls[0][0].where;
      expect(where.clientId).toBe('deoleo');
      expect(where.partnerId).toBeUndefined();
      expect(where.period).toBe('2025-01');
      expect(filename).toMatch(/^visibility-invoices-.*\.xlsx$/);
      // Buffer is a real xlsx (starts with the PK zip magic).
      expect(buffer.slice(0, 2).toString('binary')).toBe('PK');
    });

    it('partner export is restricted to the caller partnerId', async () => {
      mockPrisma.channelPartner.findFirst.mockResolvedValue({ id: 'p1' });
      mockPrisma.autoInvoice.findMany.mockResolvedValue([dbInvoice]);

      await service.exportXlsx(partnerUser, {});
      const where = mockPrisma.autoInvoice.findMany.mock.calls[0][0].where;
      expect(where.partnerId).toBe('p1');
      expect(where.clientId).toBe('deoleo');
    });

    it('partner with no partner record exports an empty workbook (no tenant leak)', async () => {
      mockPrisma.channelPartner.findFirst.mockResolvedValue(null);

      const { buffer } = await service.exportXlsx(partnerUser, {});
      // findMany must NOT have been called (no query that could leak).
      expect(mockPrisma.autoInvoice.findMany).not.toHaveBeenCalled();
      expect(buffer.slice(0, 2).toString('binary')).toBe('PK');
    });

    it('exported money matches the DB paise (paise → ₹ at the edge)', async () => {
      mockPrisma.autoInvoice.findMany.mockResolvedValue([dbInvoice]);
      const { buffer } = await service.exportXlsx(gifsy, {});
      const wb = XLSX.read(buffer, { type: 'buffer' });
      const row = XLSX.utils.sheet_to_json(wb.Sheets['Invoices'], { defval: '' })[0] as Record<string, unknown>;
      expect(row['Total (₹)']).toBe('5900.00');
      expect(row['Invoice Number']).toBe('TGSL-VIS-O1-202501-001');
    });
  });

  // ── uploadTemplate (#44) ───────────────────────────────────────────────────────

  describe('uploadTemplate', () => {
    it('returns a non-empty xlsx Buffer', () => {
      const buffer = service.uploadTemplate();
      expect(buffer.length).toBeGreaterThan(0);
      expect(buffer.slice(0, 2).toString('binary')).toBe('PK');
    });
  });
});

// ════════════════════════════════════════════════════════════════════════════════
// KYC-GOV-REGISTRATION-DESIGN.md §9 / §11.4 (Lane D, MONEY PATH) + owner decisions D1/D1b/D2/D3 + audit fixes A–C
// (2026-11-28): a non-GST child of a GST-registered group is invoiced on the GROUP GSTIN with the GROUP's type. Each
// test builds its OWN fresh db fake (no shared-mock leakage).
// ════════════════════════════════════════════════════════════════════════════════

describe('§9 group-GSTIN invoicing (kycGovRegistrationDoc)', () => {
  const PARENT_GSTIN_WB = '19ABCDE1234F1Z5'; // PAN ABCDE1234F, state 19 (= Tech Gifsy) → intra-state
  const PARENT_GSTIN_MH = '27ABCDE1234F1Z5'; // same PAN, state 27 → inter-state
  const PERIOD = '2026-05';
  const DESCRIPTION = buildInvoiceDescription(formatPeriodLabel(PERIOD));

  type Partner = {
    id: string; businessName: string | null; ownerName: string | null; phone: string; panNumber: string | null;
    gstNumber: string | null; entityType: string | null; gstRegistrationType: string | null; bankName: string | null;
    bankAccountNumber: string | null; ifscCode: string | null; kycSubmissions: { status: string }[];
  };
  type OutletFx = { outletCode: string; name: string; state: string; partnerId: string; parentId: string | null; partner: Partner };
  type Member = { id: string; gstNumber: string | null; gstRegistrationType: string | null; kycSubmissions: { approvedAt: Date; proposedPartner?: unknown }[] };

  /** A KYC-approved grouped child with no GSTIN of its own (REGULAR by default — the group lock). */
  function child(code: string, partner: Partial<Partner> = {}, over: Partial<OutletFx> = {}): OutletFx {
    return {
      outletCode: code,
      name: `${code} Store`,
      state: 'West Bengal',
      partnerId: `p-${code}`,
      parentId: 'PARENT',
      partner: {
        id: `p-${code}`, businessName: `${code} Ent`, ownerName: 'Asha', phone: '9000000000', panNumber: 'ABCDE1234F',
        gstNumber: null, entityType: 'INDIVIDUAL', gstRegistrationType: 'REGULAR', bankName: 'SBI',
        bankAccountNumber: '111', ifscCode: 'SBIN0000001', kycSubmissions: [{ status: 'APPROVED' }],
        ...partner,
      },
      ...over,
    };
  }
  /** An approved grouped member holding a GSTIN (D2: sets the group's type when it holds the group GSTIN). */
  const member = (id: string, gstNumber: string, gstRegistrationType: string | null, approvedAt = '2026-01-01'): Member => ({
    id, gstNumber, gstRegistrationType, kycSubmissions: [{ approvedAt: new Date(approvedAt) }],
  });

  /** Exactly the snapshot the PRE-CHANGE code built (copied formula — the OFF parity oracle). */
  function legacySnapshot(o: OutletFx) {
    const p = o.partner;
    return {
      outletCode: o.outletCode,
      outletName: o.name,
      firmName: p.businessName,
      partnerName: p.ownerName,
      mobile: p.phone,
      retailerState: o.state,
      retailerGstin: p.gstNumber ?? null,
      panNumber: p.panNumber,
      entityType: p.entityType ?? null,
      gstRegistrationType: p.gstRegistrationType ?? null,
      bankName: p.bankName ?? null,
      accountNumber: p.bankAccountNumber ?? null,
      ifscCode: p.ifscCode ?? null,
      recipient: TECH_GIFSY,
      sacCode: TECH_GIFSY.sacCode,
      description: DESCRIPTION,
    };
  }

  function makeDb(opts: {
    flagOn: boolean;
    parent?: { id: string; gstNumber: string | null } | null;
    members?: Member[];
    outlets: OutletFx[];
    basePaise?: bigint;
    /** D1b: an earlier invoice of this outlet + month (its snapshot is the frozen identity). */
    earlierSnapshot?: Record<string, unknown> | null;
    /** Round 4: the month's invoices oldest first (VOID ones carry voidedAt). */
    history?: Array<{ snapshot: Record<string, unknown>; voidedAt?: Date | null }>;
  }) {
    const db: any = {
      creditField: { findMany: jest.fn(async () => [{ id: 'f-vis' }]) },
      creditPayoutEntry: {
        findMany: jest.fn(async () =>
          opts.outlets.map((o, i) => ({ id: `e${i}`, outletId: o.outletCode, outletName: o.name, amountPaise: opts.basePaise ?? 500000n })),
        ),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      outlet: { findMany: jest.fn(async () => opts.outlets) },
      channelPartner: {
        findFirst: jest.fn(async (_a?: any) => opts.parent ?? null),
        findMany: jest.fn(async (_a?: any) => opts.members ?? []),
      },
      client: {
        findUnique: jest.fn(async (_a?: any) => ({ features: opts.flagOn ? { kycGovRegistrationDoc: true } : { soDeclarationKyc: true } })),
      },
      autoInvoice: {
        count: jest.fn(async () => 0),
        create: jest.fn(async () => ({ id: `inv-${db.autoInvoice.create.mock.calls.length}` })),
        // The SERVICE tuple lookups → none by default.
        findFirst: jest.fn(async (_a?: any) => null),
        // D1b batched freeze lookup (one query per run) → the earlier snapshot for every asked outlet.
        findMany: jest.fn(async (a: any) => {
          const codes: string[] = a?.where?.outletCode?.in ?? [];
          // Round 4: an ordered month history (oldest first); the DB's `voidedAt: null` filter is modelled.
          if (opts.history) {
            return codes.flatMap((outletCode) =>
              opts.history!.filter((h) => (a?.where?.voidedAt === null ? h.voidedAt == null : true)).map((h) => ({ outletCode, snapshot: h.snapshot })),
            );
          }
          return opts.earlierSnapshot ? codes.map((outletCode) => ({ outletCode, snapshot: opts.earlierSnapshot })) : [];
        }),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      gstReimbursement: {
        findUnique: jest.fn(async () => null),
        create: jest.fn(async () => ({})),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      // Stateful: the same-day de-duplication reads back what earlier runs wrote.
      auditLog: {
        rows: [] as any[],
        create: jest.fn(async (a: any) => {
          db.auditLog.rows.push({ ...a.data, createdAt: new Date() });
          return {};
        }),
        findMany: jest.fn(async (_a?: any) => db.auditLog.rows.map((r: any) => ({ metadata: r.metadata }))),
      },
      $executeRaw: jest.fn(async () => 1),
    };
    db.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(db));
    return db;
  }
  const run = (db: any) => new InvoicesService(db).generateForPeriod({ ...admin, clientId: 'bajaj' }, { period: PERIOD });
  const createdFor = (db: any, code: string) =>
    db.autoInvoice.create.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.outletCode === code);
  const flagAudits = (db: any) => db.auditLog.create.mock.calls.map((c: any[]) => c[0].data).filter((d: any) => d.entityType === 'INVOICE_GST_FLAGS');
  /** A WB-parent group whose type was set Regular by an approved outlet holding the same GSTIN. */
  const regularGroup = (gstin = PARENT_GSTIN_WB) => ({ parent: { id: 'PARENT-P', gstNumber: gstin }, members: [member('m-gst', gstin, 'REGULAR')] });

  // ── §11.4-1: flag OFF → deep-equal to the pre-change output (incl. grouped children) ────────────────────────
  it('11.4-1 OFF: snapshots, amounts and skips deep-equal the pre-change output — grouped children incl.; no group lookup, no freeze read, no audit row', async () => {
    const outlets = [
      child('C-REG'), // grouped REGULAR, no GSTIN → today's skip
      child('C-COMP', { gstRegistrationType: 'COMPOSITE' }), // grouped COMPOSITE, no GSTIN → invoice, no GST
      child('C-OWN', { gstNumber: '27ABCDE1234F1Z5' }), // grouped, own GSTIN → IGST
      child('U-UNREG', { gstRegistrationType: 'UNREGISTERED' }, { parentId: null }), // ungrouped
    ];
    const db = makeDb({ flagOn: false, ...regularGroup(), outlets, earlierSnapshot: { retailerGstin: '29ZZZZZ9999Z1Z5' } });
    const res = await run(db);

    expect(Object.keys(res).sort()).toEqual(['generated', 'skipped', 'warnings']);
    expect(res.skipped).toEqual([{ outletCode: 'C-REG', reason: 'REGULAR GST retailer missing gstNumber' }]);
    expect(res.generated).toBe(3);
    for (const o of outlets.filter((x) => x.outletCode !== 'C-REG')) {
      const d = createdFor(db, o.outletCode);
      const gst = computeGST(500000n, o.partner.gstRegistrationType, o.partner.gstNumber);
      expect(d.snapshot).toStrictEqual(legacySnapshot(o));
      expect([d.subtotalPaise, d.gstPaise, d.gstType, d.totalPaise]).toEqual([500000n, gst.gstPaise, gst.gstType ?? null, gst.totalPaise]);
    }
    expect(db.channelPartner.findFirst).not.toHaveBeenCalled();
    expect(db.channelPartner.findMany).not.toHaveBeenCalled();
    // The flag is read ONCE for the run (only grouped outlets need it); OFF → no freeze lookup (orderBy query).
    expect(db.client.findUnique).toHaveBeenCalledTimes(1);
    expect(db.autoInvoice.findMany).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it('11.4-1 any tenant: an UNGROUPED run issues NO extra query (no flag read, no freeze read)', async () => {
    const db = makeDb({ flagOn: true, outlets: [child('U1', { gstNumber: PARENT_GSTIN_WB }, { parentId: null }), child('U2', {}, { parentId: null })] });
    await run(db);
    expect(db.client.findUnique).not.toHaveBeenCalled();
    expect(db.channelPartner.findFirst).not.toHaveBeenCalled();
    expect(db.autoInvoice.findMany).not.toHaveBeenCalled();
  });

  // ── §11.4-2 + D2 + D3: group GSTIN, the GROUP's type, place of supply = the GSTIN's state ─────────────────────
  it.each([
    ['intra-state (group GSTIN state 19)', PARENT_GSTIN_WB, 'CGST_SGST', '19', 'West Bengal'],
    ['inter-state (group GSTIN state 27)', PARENT_GSTIN_MH, 'IGST', '27', 'Maharashtra'],
  ])('11.4-2 ON: %s — on the parent GSTIN with the group type; place of supply = GSTIN state; outlet address unchanged', async (_l, gstin, gstType, code, stateName) => {
    const o = child('C1');
    const db = makeDb({ flagOn: true, ...regularGroup(gstin), outlets: [o] });
    const res = await run(db);
    expect(res.generated).toBe(1);
    expect(res.skipped).toEqual([]);
    expect((res as any).gstFlags).toBeUndefined();
    const d = createdFor(db, 'C1');
    expect(d.gstType).toBe(gstType);
    expect(d.gstPaise).toBe(90000n);
    expect(d.totalPaise).toBe(590000n);
    expect(d.snapshot).toStrictEqual({
      ...legacySnapshot(o),
      retailerGstin: gstin,
      gstRegistrationType: 'REGULAR',
      retailerGstinSource: 'GROUP',
      retailerGstinSourcePartnerId: 'PARENT-P',
      placeOfSupplyStateCode: code,
      placeOfSupply: stateName,
    });
    // The outlet's own address / state stays as the outlet's (D3) — West Bengal even for the Maharashtra GSTIN.
    expect(d.snapshot.retailerState).toBe('West Bengal');
    expect(d.partnerId).toBe('p-C1');
    expect(db.gstReimbursement.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ partnerId: 'p-C1', outletCode: 'C1', gstPaise: 90000n, status: 'HELD', clientId: 'bajaj' }),
    });
    expect(db.channelPartner.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'PARENT', clientId: 'bajaj', isParent: true, isActive: true });
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it('A ON: a COMPOSITION group → the child (even REGULAR) is invoiced on the group GSTIN as Composition: no GST and NOT flagged', async () => {
    const o = child('C1'); // child says REGULAR; the group type governs (D2)
    const db = makeDb({ flagOn: true, parent: { id: 'PARENT-P', gstNumber: PARENT_GSTIN_MH }, members: [member('m1', PARENT_GSTIN_MH, 'COMPOSITE')], outlets: [o] });
    const res = await run(db);
    const d = createdFor(db, 'C1');
    expect([d.gstPaise, d.gstType]).toEqual([0n, null]);
    expect(d.snapshot).toMatchObject({ retailerGstin: PARENT_GSTIN_MH, gstRegistrationType: 'COMPOSITE', retailerGstinSource: 'GROUP' });
    expect(db.gstReimbursement.create).not.toHaveBeenCalled();
    expect((res as any).gstFlags).toBeUndefined();
  });

  it('A ON: a COMPOSITE child of a group with NO GSTIN → no GST (normal) and NOT flagged', async () => {
    const o = child('C-COMP', { gstRegistrationType: 'COMPOSITE' });
    const db = makeDb({ flagOn: true, parent: null, outlets: [o] });
    const res = await run(db);
    expect(createdFor(db, 'C-COMP').snapshot).toStrictEqual(legacySnapshot(o));
    expect((res as any).gstFlags).toBeUndefined();
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  // ── D2: the group's type not set yet → invoiced without GST + FLAGGED ──────────────────────────────────────
  it('owner 2026-11-28: PARENT-sourced GSTIN with no type → ₹0 GST on ₹5,000, flagged "Gifsy must set Regular/Composition on the parent"', async () => {
    const o = child('C1');
    const db = makeDb({ flagOn: true, parent: { id: 'PARENT-P', gstNumber: PARENT_GSTIN_WB, partnerCode: 'PAR-001' } as any, members: [], outlets: [o] });
    const res = await run(db);
    const d = createdFor(db, 'C1');
    expect([d.subtotalPaise, d.gstPaise, d.gstType, d.totalPaise]).toEqual([500000n, 0n, null, 500000n]);
    expect((res as any).gstFlags).toEqual([
      { outletCode: 'C1', reason: "Invoiced without GST — Parent PAR-001's GST Registration Type isn't set — Gifsy must set Regular/Composition on the parent", invoiceNumber: d.invoiceNumber },
    ]);
  });

  it('D2 ON: member-sourced group GSTIN but no outlet approved holding it set the type → invoiced without GST, flagged with the masked GSTIN, audit row', async () => {
    const o = child('C1');
    const db = makeDb({ flagOn: true, parent: null, members: [member('m1', PARENT_GSTIN_WB, null)], outlets: [o] });
    const res = await run(db);
    expect(res.skipped).toEqual([]); // never silently skipped
    const d = createdFor(db, 'C1');
    expect([d.gstPaise, d.gstType]).toEqual([0n, null]);
    const reason = "Invoiced without GST — Group GSTIN's registration type not set yet — approve an outlet holding 19…F1Z5";
    expect((res as any).gstFlags).toEqual([{ outletCode: 'C1', reason, invoiceNumber: d.invoiceNumber }]);
    expect(d.snapshot).toStrictEqual({ ...legacySnapshot(o), retailerGstinFlag: "Group GSTIN's registration type not set yet — approve an outlet holding 19…F1Z5" });
    expect(d.snapshot.retailerGstinFlag).not.toContain(PARENT_GSTIN_WB);
    // Audit C: durable row (one per run).
    expect(flagAudits(db)).toEqual([
      expect.objectContaining({ action: 'EXPORT', entityId: `bajaj:${PERIOD}`, actorId: admin.sub, metadata: { clientId: 'bajaj', source: 'GENERATE', period: PERIOD, flags: (res as any).gstFlags.map((f: any) => ({ ...f, period: PERIOD, invoiceKind: 'SERVICE' })) } }),
    ]);
  });

  // ── §11.4-3: own GSTIN → OWN ───────────────────────────────────────────────────────────────────────────
  it('11.4-3 ON: a grouped child with its OWN GSTIN is invoiced on it — no source keys, no group lookup', async () => {
    const o = child('C-OWN', { gstNumber: '29ABCDE1234F1Z5' });
    const db = makeDb({ flagOn: true, ...regularGroup(), outlets: [o] });
    await run(db);
    const d = createdFor(db, 'C-OWN');
    expect(d.snapshot).toStrictEqual(legacySnapshot(o));
    expect(d.gstType).toBe('IGST');
    expect(db.channelPartner.findFirst).not.toHaveBeenCalled();
  });

  // ── §11.4-4 + audit B: UNREGISTERED child ─────────────────────────────────────────────────────────────────
  it('11.4-4 / B ON: an UNREGISTERED child while its group HAS a GSTIN → no GST, never on the group GSTIN, FLAGGED for review', async () => {
    const o = child('C-U', { gstRegistrationType: 'UNREGISTERED' });
    const db = makeDb({ flagOn: true, ...regularGroup(), outlets: [o] });
    const res = await run(db);
    const d = createdFor(db, 'C-U');
    expect([d.gstPaise, d.gstType, d.snapshot.retailerGstin]).toEqual([0n, null, null]);
    expect(db.gstReimbursement.create).not.toHaveBeenCalled();
    expect((res as any).gstFlags).toEqual([
      expect.objectContaining({ outletCode: 'C-U', reason: 'Invoiced without GST — Outlet set to Unregistered but its group has GSTIN 19…F1Z5 — review its GST Registration Type' }),
    ]);
  });

  it('11.4-4 ON: an UNREGISTERED child of a group WITHOUT a GSTIN → no GST, not flagged', async () => {
    const o = child('C-U', { gstRegistrationType: 'UNREGISTERED' });
    const db = makeDb({ flagOn: true, parent: null, outlets: [o] });
    const res = await run(db);
    expect(createdFor(db, 'C-U').snapshot).toStrictEqual(legacySnapshot(o));
    expect((res as any).gstFlags).toBeUndefined();
  });

  // ── §11.4-5: group without a valid GSTIN ──────────────────────────────────────────────────────────────────
  it.each([
    ['no parent and no approved member', null, []],
    ['a malformed parent GSTIN and a malformed member GSTIN', { id: 'PARENT-P', gstNumber: '19BAD' }, [member('s1', 'NOT-A-GSTIN', 'REGULAR')]],
  ])('11.4-5 ON: %s → the REGULAR child is invoiced WITHOUT GST and FLAGGED (owner §14-3 — never silently skipped)', async (_l, parent, members) => {
    const o = child('C1');
    const db = makeDb({ flagOn: true, parent: parent as any, members: members as any, outlets: [o] });
    const res = await run(db);
    expect(res.skipped).toEqual([]);
    expect(res.generated).toBe(1);
    expect([createdFor(db, 'C1').gstPaise, createdFor(db, 'C1').gstType]).toEqual([0n, null]);
    expect((res as any).gstFlags).toEqual([expect.objectContaining({ outletCode: 'C1', reason: expect.stringMatching(/^Invoiced without GST — .*group has no valid GSTIN/) })]);
    expect(flagAudits(db)).toHaveLength(1);
  });

  it('11.4-5: an UNGROUPED REGULAR outlet without a GSTIN is still skipped exactly as today', async () => {
    const db = makeDb({ flagOn: true, outlets: [child('U1', {}, { parentId: null })] });
    const res = await run(db);
    expect(res.skipped).toEqual([{ outletCode: 'U1', reason: 'REGULAR GST retailer missing gstNumber' }]);
    expect(db.autoInvoice.create).not.toHaveBeenCalled();
  });

  // ── §11.4-6: PAN mismatch ───────────────────────────────────────────────────────────────────────────────
  it('11.4-6 ON: group GSTIN PAN ≠ child PAN → REGULAR invoiced without GST + flagged; COMPOSITE no GST, NOT flagged; warning logged; one lookup per parent', async () => {
    const { Logger } = await import('@nestjs/common');
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const reg = child('C-REG', { panNumber: 'ZZZZZ9999Z' });
      const comp = child('C-COMP', { panNumber: 'zzzzz9999z', gstRegistrationType: 'COMPOSITE' });
      const db = makeDb({ flagOn: true, ...regularGroup(), outlets: [reg, comp] });
      const res = await run(db);
      expect(res.skipped).toEqual([]);
      expect([createdFor(db, 'C-REG').gstPaise, createdFor(db, 'C-REG').snapshot.retailerGstin]).toEqual([0n, null]);
      expect(createdFor(db, 'C-COMP').snapshot).toStrictEqual(legacySnapshot(comp));
      expect((res as any).gstFlags).toEqual([
        expect.objectContaining({ outletCode: 'C-REG', reason: expect.stringMatching(/^Invoiced without GST — .*\(…999Z\).*\(…234F\)/) }),
      ]);
      expect(warn).toHaveBeenCalled();
      expect(db.channelPartner.findFirst).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  // ── §11.4-7 / D1: sibling approved FIRST + memoization ────────────────────────────────────────────────────
  it('11.4-7 / D1 ON: no parent GSTIN → the member whose GSTIN was APPROVED FIRST (not created first); memoized per parent per run', async () => {
    const db = makeDb({
      flagOn: true,
      parent: null,
      members: [
        member('s-a', PARENT_GSTIN_WB, 'REGULAR', '2026-03-01'), // approved later
        member('s-b', PARENT_GSTIN_MH, 'REGULAR', '2026-02-01'), // approved first → source
      ],
      outlets: [child('C1'), child('C2'), child('C3')],
    });
    const res = await run(db);
    expect(res.generated).toBe(3);
    for (const code of ['C1', 'C2', 'C3']) {
      const s = createdFor(db, code).snapshot;
      expect([s.retailerGstin, s.retailerGstinSource, s.retailerGstinSourcePartnerId]).toEqual([PARENT_GSTIN_MH, 'GROUP', 's-b']);
      expect(createdFor(db, code).gstType).toBe('IGST');
    }
    expect(db.channelPartner.findFirst).toHaveBeenCalledTimes(1);
    expect(db.channelPartner.findMany).toHaveBeenCalledTimes(1);
    expect(db.client.findUnique).toHaveBeenCalledTimes(1);
  });

  // ── D1b: freeze per month ──────────────────────────────────────────────────────────────────────────────
  it('D1b ON: an outlet + month already invoiced on a GSTIN keeps THAT GSTIN / type — even when the live group now resolves differently', async () => {
    const o = child('C1');
    const earlier = {
      retailerGstin: PARENT_GSTIN_MH, gstRegistrationType: 'REGULAR', retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'OLD-SRC',
      placeOfSupplyStateCode: '27', placeOfSupply: 'Maharashtra',
    };
    const db = makeDb({ flagOn: true, ...regularGroup(PARENT_GSTIN_WB), outlets: [o], earlierSnapshot: earlier });
    await run(db);
    const d = createdFor(db, 'C1');
    expect(d.gstType).toBe('IGST'); // by the FROZEN Maharashtra GSTIN, not today's WB parent
    expect(d.snapshot).toMatchObject(earlier);
    // ONE batched lookup for the run (round 2 item 7), never per outlet.
    expect(db.autoInvoice.findMany).toHaveBeenCalledTimes(1);
    expect(db.autoInvoice.findMany.mock.calls[0][0]).toEqual({
      where: { clientId: 'bajaj', period: PERIOD, outletCode: { in: ['C1'] }, voidedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { outletCode: true, snapshot: true },
    });
    expect(db.channelPartner.findFirst).not.toHaveBeenCalled(); // never re-resolved live
  });

  it('round 2 item 1: a FLAGGED first invoice is never frozen — the group type set since then takes effect (₹5,000 → ₹900 GST)', async () => {
    const db = makeDb({
      flagOn: true, ...regularGroup(), outlets: [child('C1')],
      earlierSnapshot: { retailerGstin: null, gstRegistrationType: 'REGULAR', retailerGstinFlag: "Group GSTIN's registration type not set yet — approve an outlet holding 19…F1Z5" },
    });
    const res = await run(db);
    const d = createdFor(db, 'C1');
    expect([d.subtotalPaise, d.gstPaise, d.gstType, d.totalPaise]).toEqual([500000n, 90000n, 'CGST_SGST', 590000n]);
    expect(d.snapshot.retailerGstin).toBe(PARENT_GSTIN_WB);
    expect((res as any).gstFlags).toBeUndefined();
  });

  it('round 2 item 1: a NONE (no-GSTIN, unflagged) first invoice is never frozen either', async () => {
    const db = makeDb({ flagOn: true, ...regularGroup(PARENT_GSTIN_MH), outlets: [child('C1')], earlierSnapshot: { retailerGstin: null, gstRegistrationType: 'REGULAR' } });
    await run(db);
    expect([createdFor(db, 'C1').gstPaise, createdFor(db, 'C1').gstType]).toEqual([90000n, 'IGST']);
  });

  it('round 2 item 2: a grouped outlet whose first invoice was on its OWN GSTIN keeps today’s self-heal (reclassified → live values)', async () => {
    // First invoice: own 27… GSTIN as REGULAR (IGST ₹900). Since re-classified: own 29… GSTIN as Composition (₹0 GST).
    const o = child('C1', { gstNumber: '29ABCDE1234F1Z5', gstRegistrationType: 'COMPOSITE' });
    const db = makeDb({ flagOn: true, ...regularGroup(), outlets: [o], earlierSnapshot: { retailerGstin: '27ABCDE1234F1Z5', gstRegistrationType: 'REGULAR' } });
    await run(db);
    const d = createdFor(db, 'C1');
    expect(d.snapshot).toStrictEqual(legacySnapshot(o)); // the live own identity, not the old snapshot
    expect([d.gstPaise, d.gstType]).toEqual([0n, null]);
  });

  it('round 2 item 4: a frozen GROUP identity is re-checked against the PAN being invoiced — mismatch → no GSTIN, ₹0 GST, flagged', async () => {
    const earlier = { retailerGstin: PARENT_GSTIN_MH, gstRegistrationType: 'REGULAR', retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'OLD-SRC' };
    const db = makeDb({ flagOn: true, ...regularGroup(), outlets: [child('C1', { panNumber: 'ZZZZZ9999Z' })], earlierSnapshot: earlier });
    const res = await run(db);
    const d = createdFor(db, 'C1');
    expect([d.subtotalPaise, d.gstPaise, d.gstType, d.totalPaise, d.snapshot.retailerGstin]).toEqual([500000n, 0n, null, 500000n, null]);
    expect((res as any).gstFlags).toEqual([
      expect.objectContaining({ outletCode: 'C1', reason: expect.stringMatching(/PAN being invoiced \(…999Z\) does not match the PAN inside the GSTIN this month's invoices use \(…234F\)/) }),
    ]);
  });

  it('round 2 item 7: N grouped outlets of one group → ONE flag read, ONE freeze query, ONE group lookup (no per-outlet queries)', async () => {
    const N = 20;
    const outlets = Array.from({ length: N }, (_, i) => child(`C${i}`));
    const db = makeDb({ flagOn: true, ...regularGroup(), outlets, earlierSnapshot: null });
    const res = await run(db);
    expect(res.generated).toBe(N);
    expect(db.client.findUnique).toHaveBeenCalledTimes(1);
    expect(db.autoInvoice.findMany).toHaveBeenCalledTimes(1);
    expect(db.autoInvoice.findMany.mock.calls[0][0].where.outletCode.in).toHaveLength(N);
    expect(db.channelPartner.findFirst).toHaveBeenCalledTimes(1);
    expect(db.channelPartner.findMany).toHaveBeenCalledTimes(1);
    // No per-outlet freeze findFirst (the only findFirst calls are none — every create succeeded).
    expect(db.autoInvoice.findFirst).not.toHaveBeenCalled();
    // Σ GST = N × ₹900.
    const gst = db.autoInvoice.create.mock.calls.reduce((s: bigint, c: any[]) => s + c[0].data.gstPaise, 0n);
    expect(gst).toBe(BigInt(N) * 90000n);
  });

  it('round 2 item 3: regenerating a flagged month the same day writes NO second INVOICE_GST_FLAGS row', async () => {
    const db = makeDb({ flagOn: true, parent: { id: 'PARENT-P', gstNumber: PARENT_GSTIN_WB }, members: [], outlets: [child('C1')] });
    await run(db);
    expect(flagAudits(db)).toHaveLength(1);
    db.autoInvoice.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: '5.0.0' }));
    db.autoInvoice.findFirst.mockResolvedValue({ id: 'inv-1' });
    const second = await run(db);
    expect((second as any).gstFlags).toHaveLength(1); // the screen still lists it
    expect(flagAudits(db)).toHaveLength(1); // the durable trail is not inflated
  });

  // ── §11.4-10: regeneration idempotent with a GROUP source ─────────────────────────────────────────────────
  it('11.4-10 ON: regenerating the period refreshes the SAME invoice with the same GROUP snapshot + GST; the HELD reimbursement is untouched', async () => {
    const o = child('C1');
    const db = makeDb({ flagOn: true, ...regularGroup(), outlets: [o] });
    const first = await run(db);
    expect(first.generated).toBe(1);
    const firstData = db.autoInvoice.create.mock.calls[0][0].data;

    // Second run: the month is now invoiced (freeze reads it), the tuple exists (P2002) → refresh path.
    db.autoInvoice.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: '5.0.0' }));
    db.autoInvoice.findMany.mockImplementation(async (a: any) => (a?.where?.outletCode?.in ?? []).map((outletCode: string) => ({ outletCode, snapshot: firstData.snapshot })));
    db.autoInvoice.findFirst.mockResolvedValue({ id: 'inv-1' });
    db.gstReimbursement.findUnique.mockResolvedValue({ id: 'g1', status: 'HELD', gstPaise: 90000n });
    const second = await run(db);
    expect(second).toEqual({ generated: 1, skipped: [], warnings: [] });
    const refresh = db.autoInvoice.updateMany.mock.calls[0][0];
    expect(refresh.where).toMatchObject({ clientId: 'bajaj', outletCode: 'C1', period: PERIOD, invoiceKind: 'SERVICE', status: 'GENERATED', lockedAt: null, voidedAt: null });
    expect(refresh.data.snapshot).toStrictEqual(firstData.snapshot);
    expect([refresh.data.gstPaise, refresh.data.gstType, refresh.data.totalPaise]).toEqual([firstData.gstPaise, firstData.gstType, firstData.totalPaise]);
    expect(db.gstReimbursement.create).toHaveBeenCalledTimes(1);
    expect(db.gstReimbursement.updateMany).not.toHaveBeenCalled();
  });

  // ── generateForBatch (invoice-at-confirm) ────────────────────────────────────────────────────────────────
  describe('generateForBatch', () => {
    const batch = (db: any) =>
      new InvoicesService(db).generateForBatch(db, { clientId: 'bajaj', period: PERIOD, batchId: 'b1', visibilityFieldIds: ['f-vis'] });

    it('ON: a non-GST REGULAR child is invoiced at confirm on the group GSTIN (+ source keys, place of supply, GST HELD)', async () => {
      const o = child('C1');
      const db = makeDb({ flagOn: true, ...regularGroup(PARENT_GSTIN_MH), outlets: [o] });
      const res = await batch(db);
      expect(res).toEqual({ generated: 1, linked: 0, skipped: [] });
      const d = createdFor(db, 'C1');
      expect(d.invoiceKind).toBe('SERVICE');
      expect(d.gstType).toBe('IGST');
      expect(d.snapshot).toStrictEqual({
        ...legacySnapshot(o), retailerGstin: PARENT_GSTIN_MH, retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'PARENT-P',
        placeOfSupplyStateCode: '27', placeOfSupply: 'Maharashtra',
      });
      expect(db.gstReimbursement.create).toHaveBeenCalledWith({ data: expect.objectContaining({ gstPaise: 90000n, status: 'HELD' }) });
      expect(db.auditLog.create).not.toHaveBeenCalled();
    });

    it('ON + C: a flagged outlet is invoiced without GST, listed in gstFlags and recorded in an audit row keyed by the batch', async () => {
      const db = makeDb({ flagOn: true, ...regularGroup(), outlets: [child('C-REG', { panNumber: 'ZZZZZ9999Z' })] });
      const res = await batch(db);
      expect(res.generated).toBe(1);
      expect(res.skipped).toEqual([]);
      expect(res.gstFlags).toEqual([{ outletCode: 'C-REG', reason: expect.stringMatching(/^Invoiced without GST — /), invoiceNumber: createdFor(db, 'C-REG').invoiceNumber }]);
      expect(flagAudits(db)).toEqual([expect.objectContaining({ entityId: 'b1', actorId: null, metadata: expect.objectContaining({ source: 'CONFIRM', clientId: 'bajaj', period: PERIOD }) })]);
    });

    it('owner 2026-12-16: a month that already has the outlet’s live invoice REFUSES the batch (was: re-link + re-flag)', async () => {
      const db = makeDb({ flagOn: true, parent: null, outlets: [child('C1')], earlierSnapshot: { retailerGstin: null, gstRegistrationType: 'REGULAR' } });
      db.autoInvoice.findFirst.mockResolvedValue({ id: 'inv-existing' });
      await expect(batch(db)).rejects.toMatchObject({ status: 409 });
      expect(db.autoInvoice.create).not.toHaveBeenCalled();
      expect(flagAudits(db)).toHaveLength(0);
    });

    it('OFF: grouped children deep-equal the pre-change confirm output (no gstFlags key, no audit row)', async () => {
      const outlets = [child('C-REG'), child('C-COMP', { gstRegistrationType: 'COMPOSITE' })];
      const db = makeDb({ flagOn: false, ...regularGroup(), outlets });
      const res = await batch(db);
      expect(res).toEqual({ generated: 1, linked: 0, skipped: [{ outletCode: 'C-REG', reason: 'REGULAR GST retailer missing gstNumber' }] });
      expect(createdFor(db, 'C-COMP').snapshot).toStrictEqual(legacySnapshot(outlets[1]));
      expect(db.channelPartner.findFirst).not.toHaveBeenCalled();
      expect(db.auditLog.create).not.toHaveBeenCalled();
    });
  });

  // ── createTdsInvoice: source / place-of-supply / flag keys only when they carry information ───────────────────
  describe('createTdsInvoice GST identity keys', () => {
    const params = {
      clientId: 'bajaj', period: PERIOD, panNumber: 'ABCDE1234F', fyLabel: '2026-27', bodyPaise: 110000n, partnerId: 'p1',
      outletCode: 'C1', outletName: 'C1 Store', retailerState: 'West Bengal', businessName: 'C1 Ent', ownerName: 'Asha',
      phone: '9', entityType: 'INDIVIDUAL', bankName: 'SBI', accountNumber: '1', ifscCode: 'I', seq: 1, isAnchor: true,
      gstRegistrationType: 'REGULAR', gstNumber: PARENT_GSTIN_MH,
    };
    it('GROUP → source keys + place of supply (Maharashtra); GST by the group GSTIN state; outlet state unchanged', async () => {
      const db = makeDb({ flagOn: true, outlets: [] });
      const res = await new InvoicesService(db).createTdsInvoice(db, { ...params, gstinSource: 'GROUP', gstinSourcePartnerId: 'PARENT-P' });
      const d = db.autoInvoice.create.mock.calls[0][0].data;
      expect(d.snapshot).toMatchObject({
        retailerGstin: PARENT_GSTIN_MH, retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'PARENT-P',
        placeOfSupplyStateCode: '27', placeOfSupply: 'Maharashtra', retailerState: 'West Bengal',
      });
      expect(d.gstType).toBe('IGST');
      expect(res.gstApplicable).toBe(true);
    });
    it('round 3 money #1 — own GSTIN wins: group invoice on the 5th, own REGULAR 27… approved on the 15th, TDS at paid on the 20th on ₹10,000 → 180000 IGST on the own GSTIN, no flag', async () => {
      // The month's FIRST invoice (5th) was on the group's WB GSTIN.
      const earlier = {
        retailerGstin: PARENT_GSTIN_WB, gstRegistrationType: 'REGULAR', retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'PARENT-P',
        placeOfSupplyStateCode: '19', placeOfSupply: 'West Bengal',
      };
      const db = makeDb({ flagOn: true, ...regularGroup(), outlets: [], earlierSnapshot: earlier });
      const resolve = createInvoiceGstResolver(db);
      await resolve.prefetchFreeze('bajaj', PERIOD, ['C1']);
      // 15th: re-KYC approved — the outlet now holds its OWN REGULAR Maharashtra GSTIN.
      const id = await resolve('bajaj', { gstNumber: '27ABCDE1234F1Z5', gstRegistrationType: 'REGULAR', panNumber: 'ABCDE1234F' }, 'PARENT', { outletCode: 'C1', period: PERIOD });
      expect(id).toEqual({ gstNumber: '27ABCDE1234F1Z5', gstRegistrationType: 'REGULAR', gstinSource: 'OWN', gstinSourcePartnerId: null, flagReason: null });
      // 20th: TDS invoice at paid on a ₹10,000 body.
      const res = await new InvoicesService(db).createTdsInvoice(db, {
        ...params, bodyPaise: 1000000n, gstNumber: id.gstNumber, gstRegistrationType: id.gstRegistrationType, gstinSource: id.gstinSource,
        gstinSourcePartnerId: id.gstinSourcePartnerId, gstinFlagReason: id.flagReason,
      });
      const d = db.autoInvoice.create.mock.calls[0][0].data;
      expect([d.subtotalPaise, d.gstPaise, d.gstType, d.totalPaise]).toEqual([1000000n, 180000n, 'IGST', 1180000n]);
      expect(res).toMatchObject({ gstPaise: 180000n, gstApplicable: true });
      expect(d.snapshot.retailerGstin).toBe('27ABCDE1234F1Z5'); // place of supply = the own GSTIN's state (27 Maharashtra → IGST)
      for (const k of ['retailerGstinSource', 'retailerGstinSourcePartnerId', 'placeOfSupply', 'placeOfSupplyStateCode', 'retailerGstinFlag']) {
        expect(k in d.snapshot).toBe(false); // an own-GSTIN invoice snapshot is unchanged (no group keys, no flag)
      }
      expect(db.gstReimbursement.create).toHaveBeenCalledWith({ data: expect.objectContaining({ gstPaise: 180000n, status: 'HELD' }) });
    });

    it('round 4: Dec 5 INV-1 flagged, Dec 12 INV-2 on parent 19…, Dec 20 parent deactivated, Dec 28 TDS on ₹10,000 → still 19… CGST+SGST 90000+90000', async () => {
      const DEC = '2026-12';
      const history = [
        { snapshot: { retailerGstin: null, gstRegistrationType: 'REGULAR', retailerGstinFlag: "Parent PAR-001's GST Registration Type isn't set — Gifsy must set Regular/Composition on the parent" } },
        { snapshot: { retailerGstin: PARENT_GSTIN_WB, gstRegistrationType: 'REGULAR', retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'PARENT-P', placeOfSupplyStateCode: '19', placeOfSupply: 'West Bengal' } },
      ];
      // Dec 20: the parent is deactivated → the live group resolves to NOTHING.
      const db = makeDb({ flagOn: true, parent: null, members: [], outlets: [], history });
      const resolve = createInvoiceGstResolver(db);
      await resolve.prefetchFreeze('bajaj', DEC, ['C1']);
      const id = await resolve('bajaj', { gstNumber: null, gstRegistrationType: 'REGULAR', panNumber: 'ABCDE1234F' }, 'PARENT', { outletCode: 'C1', period: DEC });
      expect(id).toMatchObject({ gstNumber: PARENT_GSTIN_WB, gstRegistrationType: 'REGULAR', gstinSource: 'GROUP', gstinSourcePartnerId: 'PARENT-P', flagReason: null });
      const res = await new InvoicesService(db).createTdsInvoice(db, {
        ...params, period: DEC, bodyPaise: 1000000n, gstNumber: id.gstNumber, gstRegistrationType: id.gstRegistrationType,
        gstinSource: id.gstinSource, gstinSourcePartnerId: id.gstinSourcePartnerId, gstinFlagReason: id.flagReason,
      });
      const d = db.autoInvoice.create.mock.calls[0][0].data;
      expect([d.subtotalPaise, d.gstPaise, d.gstType, d.totalPaise]).toEqual([1000000n, 180000n, 'CGST_SGST', 1180000n]); // 9% + 9% = 90000 + 90000
      expect(d.snapshot).toMatchObject({ retailerGstin: PARENT_GSTIN_WB, retailerGstinSource: 'GROUP', placeOfSupply: 'West Bengal' });
      expect('retailerGstinFlag' in d.snapshot).toBe(false);
      expect(res.gstApplicable).toBe(true);
      expect(db.autoInvoice.findMany).toHaveBeenCalledTimes(1); // the batched freeze read
      expect(db.channelPartner.findFirst).not.toHaveBeenCalled(); // never re-resolved live
    });

    it('round 4: a VOID group invoice does not pin the month — the live group GSTIN is used (₹10,000 → 180000 IGST on 27…)', async () => {
      const history = [{ voidedAt: new Date(), snapshot: { retailerGstin: PARENT_GSTIN_WB, gstRegistrationType: 'REGULAR', retailerGstinSource: 'GROUP', retailerGstinSourcePartnerId: 'OLD' } }];
      const db = makeDb({ flagOn: true, ...regularGroup(PARENT_GSTIN_MH), outlets: [], history });
      const resolve = createInvoiceGstResolver(db);
      await resolve.prefetchFreeze('bajaj', PERIOD, ['C1']);
      const id = await resolve('bajaj', { gstNumber: null, gstRegistrationType: 'REGULAR', panNumber: 'ABCDE1234F' }, 'PARENT', { outletCode: 'C1', period: PERIOD });
      expect(id).toMatchObject({ gstNumber: PARENT_GSTIN_MH, gstinSource: 'GROUP', gstinSourcePartnerId: 'PARENT-P' });
      await new InvoicesService(db).createTdsInvoice(db, { ...params, bodyPaise: 1000000n, gstNumber: id.gstNumber, gstRegistrationType: id.gstRegistrationType, gstinSource: id.gstinSource, gstinSourcePartnerId: id.gstinSourcePartnerId });
      const d = db.autoInvoice.create.mock.calls[0][0].data;
      expect([d.gstPaise, d.gstType, d.snapshot.retailerGstin]).toEqual([180000n, 'IGST', PARENT_GSTIN_MH]);
    });

    it('flagged → retailerGstinFlag only', async () => {
      const db = makeDb({ flagOn: true, outlets: [] });
      await new InvoicesService(db).createTdsInvoice(db, { ...params, gstNumber: null, gstinFlagReason: 'x reason' });
      const s = db.autoInvoice.create.mock.calls[0][0].data.snapshot;
      expect(s.retailerGstinFlag).toBe('x reason');
      expect('retailerGstinSource' in s || 'placeOfSupply' in s).toBe(false);
    });
    it.each([[undefined], ['OWN'], ['NONE']])('gstinSource %s, no flag → no extra keys (snapshot unchanged)', async (src) => {
      const db = makeDb({ flagOn: true, outlets: [] });
      await new InvoicesService(db).createTdsInvoice(db, { ...params, ...(src ? { gstinSource: src as 'OWN' | 'NONE' } : {}) });
      const s = db.autoInvoice.create.mock.calls[0][0].data.snapshot;
      for (const k of ['retailerGstinSource', 'retailerGstinSourcePartnerId', 'placeOfSupply', 'placeOfSupplyStateCode', 'retailerGstinFlag']) {
        expect(k in s).toBe(false);
      }
    });
  });
});
