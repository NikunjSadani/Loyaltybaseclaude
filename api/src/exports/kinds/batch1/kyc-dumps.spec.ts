/**
 * `kyc-review-dump` and `kyc-rejected` export kinds — PARITY with the old SheetJS generators
 * (generateKycReviewDumpExcel / generateRejectedKycExcel, copied below verbatim), paging through KycService's page
 * methods (> 2,000 rows), hyperlinks, cellSafe, scoping pass-through, heavy rules and access.
 */
import * as XLSX from 'xlsx';
import type { JwtPayload } from '../../../common/decorators/current-user.decorator';
import { aoaToSheetSafe } from '../../../common/xlsx';
import { KycService, type KycExportCursor } from '../../../kyc/kyc.service';
import { parseKycApprovalSheet } from '../../../kyc/kyc-bulk-verify';
import { TenantService } from '../../../tenant/tenant.service';
import type { GovRegistrationSummary } from '../../../common/gov-registration';
import {
  KYC_DUMP_CONTEXT_HEADERS,
  KYC_DUMP_DOC_HEADERS,
  KYC_FIELD_ORDER,
  REJECTED_KYC_IDENTITY_HEADERS,
  REJECTED_KYC_VALUE_HEADERS,
  kycFieldDecisionHeader,
  kycFieldRemarkHeader,
  rejectedFieldRemarkHeader,
  rejectedFieldVerdictHeader,
  type KycReviewDumpEntry,
  type RejectedKycRow,
} from '../../../kyc/kyc-review-dump';
import { KYC_REJECTED_KIND, KYC_REVIEW_DUMP_KIND } from './kyc-dumps';
import { expectSameWorkbook, fakeModuleRef, readBack, runKindToBuffer, seeded } from './parity-testkit-spec';

// ─── The OLD generators, verbatim (kyc-review-dump.ts before 2026-11-13) ─────────────────────────────────────

function oldReviewDump(entries: KycReviewDumpEntry[], routing: boolean): Buffer {
  const perFieldHeaders: string[] = [];
  for (const { label } of KYC_FIELD_ORDER) {
    perFieldHeaders.push(kycFieldDecisionHeader(label));
    perFieldHeaders.push(kycFieldRemarkHeader(label));
  }
  // + the trailing "Routing" column (GIFSY-reject fast-track, 2026-11-17) ONLY when a flag-on tenant is in scope —
  // the ONLY intended layout change; a flag-off scope (Deoleo) is the exact old 40-column file.
  const headerRow: string[] = [...KYC_DUMP_CONTEXT_HEADERS, ...KYC_DUMP_DOC_HEADERS, ...perFieldHeaders, ...(routing ? ['Routing'] : [])];
  const dataRows: unknown[][] = entries.map((e) => {
    const row: unknown[] = [
      e.submissionId, e.outletCode, e.outletName, e.ownerName, e.mobile, e.outletType, e.gstNumber, e.panNumber,
      e.address, e.city, e.state, e.pincode, e.paymentMode, e.bankName ?? '', e.accountHolderName ?? '',
      e.accountNumber ?? '', e.ifscCode ?? '', e.upiId ?? '', e.boardGeo ? `${e.boardGeo.lat},${e.boardGeo.lng}` : '',
      e.nameMismatch ? 'Yes' : 'No',
      e.documents.gstCertificateUrl ? 'Open' : '', e.documents.addressDocUrl ? 'Open' : '',
      e.documents.selfDeclarationUrl ? 'Open' : '', e.documents.boardPhotoUrl ? 'Open' : '',
      e.documents.ownerPhotoUrl ? 'Open' : '', e.documents.chequeUrl ? 'Open' : '',
    ];
    for (const { key } of KYC_FIELD_ORDER) {
      const fs = e.fields[key];
      const decision = fs.decision === 'PENDING' ? '' : fs.decision === 'APPROVED' ? 'APPROVE' : 'REJECT';
      row.push(decision);
      row.push(decision === 'REJECT' ? fs.remark || 'Rejected (no remark on file)' : (fs.remark ?? ''));
    }
    if (routing) row.push(e.fastTrack ? 'Direct to GIFSY (resubmitted after GIFSY rejection)' : '');
    return row;
  });
  const ws = aoaToSheetSafe([headerRow, ...dataRows]);
  const DOC_URLS: (keyof KycReviewDumpEntry['documents'])[] = [
    'gstCertificateUrl', 'addressDocUrl', 'selfDeclarationUrl', 'boardPhotoUrl', 'ownerPhotoUrl', 'chequeUrl',
  ];
  entries.forEach((e, rowIdx) => {
    DOC_URLS.forEach((docKey, colOffset) => {
      const url = e.documents[docKey];
      if (!url) return;
      const cell = ws[XLSX.utils.encode_cell({ r: rowIdx + 1, c: 20 + colOffset })];
      if (cell) cell.l = { Target: url };
    });
  });
  ws['!cols'] = headerRow.map((label) => ({ wch: Math.max(label.length + 2, 14) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'KYC Review Dump');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

function oldRejected(rows: RejectedKycRow[], routing: boolean): Buffer {
  const verdictLabel = (d: string) => (d === 'APPROVED' ? 'OK' : d === 'REJECTED' ? 'REJECTED' : 'PENDING');
  const perFieldHeaders: string[] = [];
  for (const { label } of KYC_FIELD_ORDER) {
    perFieldHeaders.push(rejectedFieldVerdictHeader(label));
    perFieldHeaders.push(rejectedFieldRemarkHeader(label));
  }
  // + the trailing "Routing" column (GIFSY-reject fast-track, 2026-11-17) ONLY when a flag-on tenant is in scope.
  const headerRow: string[] = [...REJECTED_KYC_IDENTITY_HEADERS, ...perFieldHeaders, ...REJECTED_KYC_VALUE_HEADERS, ...(routing ? ['Routing'] : [])];
  const dataRows: unknown[][] = rows.map((r) => {
    const rejectedFields = KYC_FIELD_ORDER.filter(({ key }) => r.fields[key]?.decision === 'REJECTED').map(({ label }) => label).join(', ');
    const row: unknown[] = [r.outletCode, r.outletName, r.ownerName, r.mobile, r.salesRep, r.submittedDate, r.rejectedDate, r.rejectedBy, r.rejectionReason, rejectedFields];
    for (const { key } of KYC_FIELD_ORDER) {
      const fs = r.fields[key];
      row.push(verdictLabel(fs?.decision ?? 'PENDING'));
      row.push(fs?.remark ?? '');
    }
    row.push(r.gstNumber, r.panNumber, r.address, r.city, r.state, r.pincode, r.bankName ?? '', r.accountHolderName ?? '',
      r.accountNumber ?? '', r.ifscCode ?? '', r.upiId ?? '', r.slaAgeHrs != null ? String(r.slaAgeHrs) : '');
    if (routing) row.push(r.fastTrack ? 'Direct to GIFSY (resubmitted after GIFSY rejection)' : '');
    return row;
  });
  const ws = aoaToSheetSafe([headerRow, ...dataRows]);
  ws['!cols'] = headerRow.map((label) => ({ wch: Math.max(label.length + 2, 14) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Rejected Outlets');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

// ─── Fixtures + a paging KycService stand-in ─────────────────────────────────────────────────────────────────

function fields(rnd: () => number) {
  const f = {} as KycReviewDumpEntry['fields'];
  for (const { key } of KYC_FIELD_ORDER) {
    const d = (['PENDING', 'APPROVED', 'REJECTED'] as const)[Math.floor(rnd() * 3)];
    f[key] = { decision: d, ...(rnd() < 0.6 ? { remark: rnd() < 0.1 ? '=HYPERLINK("x")' : 'remark' } : {}) };
  }
  return f;
}

function entries(n: number): KycReviewDumpEntry[] {
  const rnd = seeded(21);
  const url = (i: number, k: string) => (rnd() < 0.5 ? `https://storage.example/${k}/${i}?sig=a%2Bb` : undefined);
  return Array.from({ length: n }, (_, i) => ({
    submissionId: `KYC-${i}`, outletCode: `OUT-${i}`, outletName: i === 1 ? '=cmd()' : `Store ${i}`, ownerName: 'Owner',
    mobile: '98201', outletType: 'SSS', gstNumber: 'G', panNumber: 'P', address: '12 Road', city: '-2', state: 'MH',
    pincode: '400058', paymentMode: 'bank', bankName: rnd() < 0.5 ? 'HDFC' : undefined, accountHolderName: undefined,
    accountNumber: '50100', ifscCode: 'HDFC0001', upiId: undefined, boardGeo: rnd() < 0.5 ? { lat: 19.1, lng: 72.8 } : undefined,
    nameMismatch: rnd() < 0.3,
    documents: { gstCertificateUrl: url(i, 'g'), addressDocUrl: url(i, 'a'), selfDeclarationUrl: url(i, 's'), boardPhotoUrl: url(i, 'b'), ownerPhotoUrl: url(i, 'o'), chequeUrl: url(i, 'c') },
    fields: fields(rnd),
    // Some GIFSY-reject fast-tracked rows exercise the trailing "Routing" label (no rnd() draw → fixtures unchanged).
    fastTrack: i % 7 === 3 ? { previousSubmissionId: `KYC-P${i}`, previousRejectedAt: new Date(0).toISOString() } : null,
  }));
}

function rejectedRows(n: number): RejectedKycRow[] {
  const rnd = seeded(33);
  return Array.from({ length: n }, (_, i) => ({
    outletCode: `OUT-${i}`, outletName: i === 2 ? '@SUM(A1)' : `Store ${i}`, ownerName: 'Owner', mobile: '9', salesRep: 'Rep',
    submittedDate: '2026-06-20', rejectedDate: rnd() < 0.9 ? '2026-06-21' : '', rejectedBy: 'Gifsy', rejectionReason: 'GST',
    slaAgeHrs: rnd() < 0.8 ? Math.floor(rnd() * 100) : undefined, fields: fields(rnd), gstNumber: 'G', panNumber: 'P',
    address: 'A', city: 'C', state: 'S', pincode: '1', bankName: rnd() < 0.5 ? 'HDFC' : undefined, accountHolderName: undefined,
    accountNumber: undefined, ifscCode: 'I', upiId: rnd() < 0.5 ? 'x@upi' : undefined,
    fastTrack: i % 5 === 1 ? { previousSubmissionId: `P${i}`, previousRejectedAt: new Date(0).toISOString() } : null,
  }));
}

/** Serves `all` in (createdAt, id) keyset pages like the real page methods; records the cursors it was given. */
function pagingKyc(allEntries: KycReviewDumpEntry[], allRows: RejectedKycRow[], routing = true, asmDecl = false) {
  const cursors: Array<KycExportCursor | null> = [];
  const users: JwtPayload[] = [];
  const origins: Array<string | null | undefined> = [];
  const page = <T,>(all: T[], after: KycExportCursor | null, take: number) => {
    const start = after ? Number(after.id) + 1 : 0;
    const slice = all.slice(start, start + take);
    const next = slice.length === take ? { createdAt: new Date(0), id: String(start + take - 1) } : null;
    return { slice, next };
  };
  return {
    cursors,
    users,
    // Whether a gifsyRejectFastTrack tenant is in the requester's scope → the trailing Routing column.
    fastTrackInScope: async (u: JwtPayload) => {
      users.push(u);
      return routing;
    },
    // Whether a Bajaj Sub-D policy is in the requester's scope → the trailing ASM Declaration column.
    asmDeclarationInScope: async (u: JwtPayload) => {
      users.push(u);
      return asmDecl;
    },
    origins,
    reviewDumpPage: async (u: JwtPayload, after: KycExportCursor | null, take: number, origin?: string | null) => {
      cursors.push(after);
      users.push(u);
      origins.push(origin);
      const { slice, next } = page(allEntries, after, take);
      return { entries: slice, next };
    },
    rejectedExportPage: async (u: JwtPayload, after: KycExportCursor | null, take: number, holidays: Set<string>) => {
      cursors.push(after);
      users.push(u);
      expect(holidays).toBeInstanceOf(Set);
      const { slice, next } = page(allRows, after, take);
      return { rows: slice, next };
    },
  };
}

const gifsy: JwtPayload = { sub: 'g', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '', name: '' };

/**
 * The tenants' `features` (kycGovRegistrationDoc drives the Government Registration Document layout): an un-assumed
 * Gifsy owner sees every tenant → `client.findMany`; a tenant-pinned caller → TenantService.resolveClient.
 * Default = a Deoleo-only scope with the flag absent (the established layout).
 */
function fakeDb(features: Record<string, Record<string, unknown>> = { deoleo: {} }) {
  return {
    // loadHolidaySet reads one programSetting row (none here → empty set).
    programSetting: { findFirst: async () => null },
    client: {
      findMany: async () => Object.values(features).map((f) => ({ features: f })),
      // Lane B round 3 #2: a tenant-pinned caller's flag is a FRESH client.features read (govRegistrationInScope).
      findUnique: async (a: { where: { id: string } }) => (features[a.where.id] ? { features: features[a.where.id] } : null),
    },
  };
}
const tenantFor = (features: Record<string, Record<string, unknown>>) => ({
  resolveClient: async (id: string) => (features[id] ? { features: features[id] } : null),
});
const prisma = fakeDb();
const refs = (kyc: unknown, features: Record<string, Record<string, unknown>> = { deoleo: {} }) =>
  fakeModuleRef([[KycService, kyc], [TenantService, tenantFor(features)]]);

// Thousands of rows through two full xlsx builds per test: allow for a loaded CI box.
jest.setTimeout(120_000);

describe('kyc-review-dump export kind', () => {
  it('PARITY (4,100 entries = 3 pages): headers, cells, hyperlink targets equal the old generator', async () => {
    const all = entries(4100);
    const kyc = pagingKyc(all, []);
    const res = await runKindToBuffer(KYC_REVIEW_DUMP_KIND, {}, { prisma, moduleRef: refs(kyc), user: gifsy });
    const got = expectSameWorkbook(res.buffer, oldReviewDump(all, true));
    expect(res.rowCount).toBe(4100);
    expect(kyc.cursors).toEqual([null, { createdAt: new Date(0), id: '1999' }, { createdAt: new Date(0), id: '3999' }]);
    expect(kyc.users.every((u) => u === gifsy)).toBe(true); // KycService scopes with the requester (kycTenantFilter)
    expect(Object.keys(got.links['KYC Review Dump']).length).toBeGreaterThan(1000);
    expect(JSON.stringify(got.rows)).toContain("'=cmd()");
    expect(res.heavy).toBe(false);
    expect(res.fileName).toBe('kyc-review-dump.xlsx');
  });

  it('PARITY (empty queue): header row only', async () => {
    const res = await runKindToBuffer(KYC_REVIEW_DUMP_KIND, {}, { prisma, moduleRef: refs(pagingKyc([], [])), user: gifsy });
    const got = expectSameWorkbook(res.buffer, oldReviewDump([], true));
    expect(got.rows['KYC Review Dump']).toHaveLength(1);
  });

  it('FLAG-OFF scope (Deoleo): exactly the old 40-column file — no Routing header or cells', async () => {
    const all = entries(30);
    const res = await runKindToBuffer(KYC_REVIEW_DUMP_KIND, {}, {
      prisma, moduleRef: refs(pagingKyc(all, [], false)), user: gifsy,
    });
    const got = expectSameWorkbook(res.buffer, oldReviewDump(all, false));
    expect(got.rows['KYC Review Dump'][0]).toHaveLength(40);
    expect(got.rows['KYC Review Dump'][0]).not.toContain('Routing');
    expect(got.rows['KYC Review Dump'][0]).not.toContain('ASM Declaration');
  });

  it('Bajaj Sub-D in scope → ONE trailing "ASM Declaration" column: link / "Not on file" / blank; origin passed through', async () => {
    const all = entries(3).map((e, i) => ({
      ...e,
      asmDeclaration: [{ signed: true, url: 'https://api.gifsy.in/v1/kyc/documents/view?token=t' }, { signed: false }, null][i],
    }));
    const kyc = pagingKyc(all, [], true, true);
    const res = await runKindToBuffer(KYC_REVIEW_DUMP_KIND, { requestOrigin: 'https://api.gifsy.in' }, {
      prisma, moduleRef: refs(kyc), user: gifsy,
    });
    const back = readBack(res.buffer);
    const rows = back.rows['KYC Review Dump'];
    const header = rows[0];
    expect(header[header.length - 1]).toBe('ASM Declaration');
    expect(header).toHaveLength(42); // 40 + Routing + ASM Declaration
    expect(rows[2][header.length - 1]).toBe('Not on file');
    expect(rows[3][header.length - 1] ?? '').toBe('');
    expect(JSON.stringify(back.links['KYC Review Dump'])).toContain('https://api.gifsy.in/v1/kyc/documents/view?token=t');
    expect(kyc.origins.every((o) => o === 'https://api.gifsy.in')).toBe(true);
  });
});

describe('kyc-rejected export kind', () => {
  it('PARITY (2,600 rows = 2 pages)', async () => {
    const all = rejectedRows(2600);
    const kyc = pagingKyc([], all);
    const res = await runKindToBuffer(KYC_REJECTED_KIND, {}, { prisma, moduleRef: refs(kyc), user: gifsy });
    expectSameWorkbook(res.buffer, oldRejected(all, true));
    expect(kyc.cursors).toHaveLength(2);
    expect(JSON.stringify(readBack(res.buffer).rows)).toContain("'@SUM(A1)");
    expect(res.heavy).toBe(true);
    expect(res.fileName).toBe('kyc-rejected.xlsx');
  });

  it('FLAG-OFF scope (Deoleo): no Routing column — SLA Age (hrs) stays last', async () => {
    const all = rejectedRows(20);
    const res = await runKindToBuffer(KYC_REJECTED_KIND, {}, {
      prisma, moduleRef: refs(pagingKyc([], all, false)), user: gifsy,
    });
    const got = expectSameWorkbook(res.buffer, oldRejected(all, false));
    const header = got.rows['Rejected Outlets'][0];
    expect(header).not.toContain('Routing');
    expect(header[header.length - 1]).toBe('SLA Age (hrs)');
  });

  it('access is Gifsy-only + kyc:read for both kinds', () => {
    expect(KYC_REJECTED_KIND.access).toEqual({ roles: ['GIFSY_ADMIN'], permission: 'kyc:read' });
    expect(KYC_REVIEW_DUMP_KIND.access).toEqual({ roles: ['GIFSY_ADMIN'], permission: 'kyc:read' });
  });
});

// ─── Government Registration Document layout (KYC-GOV-REGISTRATION-DESIGN.md §10, decisions 13–15, §14-2) ─────────

const FSSAI: GovRegistrationSummary = {
  type: 'GOVREG_FSSAI_LICENSE', label: 'FSSAI License', number: '12345678901234', name: null, isGst: false,
  inherited: false, invoiceGstinSource: 'NONE',
};
const OTHERS: GovRegistrationSummary = {
  type: 'GOVREG_OTHER', label: 'Others — Pollution NOC', number: null, name: 'Pollution NOC', isGst: false,
  inherited: false, invoiceGstinSource: 'NONE',
};
const GST: GovRegistrationSummary = {
  type: 'GST_CERTIFICATE', label: 'GST Certificate', number: '27ABCDE1234F1ZK', name: null, isGst: true,
  inherited: false, invoiceGstinSource: 'OWN',
};
const withGovReg = <T extends object>(xs: T[]): T[] =>
  xs.map((x, i) => ({ ...x, govRegistration: [FSSAI, OTHERS, GST, null, undefined][i % 5] }));
const tail2 = (r: unknown[]) => [r[r.length - 2] ?? '', r[r.length - 1] ?? ''];

describe('Government Registration Document — kyc-review-dump', () => {
  it('Deoleo-only MIXED scope (un-assumed Gifsy; every tenant flag OFF/absent/non-boolean): byte-identical to the old file even when entries carry a summary', async () => {
    const all = withGovReg(entries(40));
    const features = { deoleo: {}, acme: { kycGovRegistrationDoc: false }, beta: { kycGovRegistrationDoc: 'true' } };
    const res = await runKindToBuffer(KYC_REVIEW_DUMP_KIND, {}, {
      prisma: fakeDb(features), moduleRef: refs(pagingKyc(all, [], false), features), user: gifsy,
    });
    const got = expectSameWorkbook(res.buffer, oldReviewDump(all, false));
    const header = got.rows['KYC Review Dump'][0];
    expect(header).toHaveLength(40);
    expect(header).toContain('GST Certificate');
    expect(header).toContain('GST Document — Decision');
    expect(header).not.toContain('Registration No.');
  });

  it('a flag read ERROR fails closed → the established file', async () => {
    const all = withGovReg(entries(10));
    const broken = { ...fakeDb(), client: { findMany: async () => { throw new Error('db down'); } } };
    const res = await runKindToBuffer(KYC_REVIEW_DUMP_KIND, {}, {
      prisma: broken, moduleRef: refs(pagingKyc(all, [], false)), user: gifsy,
    });
    expectSameWorkbook(res.buffer, oldReviewDump(all, false));
  });

  const expectRenamed = (header: unknown[], routing: boolean) => {
    // Doc header renamed IN PLACE (the first document column, index 20).
    expect(header[20]).toBe('Government Registration Document');
    expect(header).not.toContain('GST Certificate');
    expect(header).toContain('Government Registration Document — Decision');
    expect(header).toContain('Government Registration Document — Remark');
    expect(header).toContain('PAN Check — Decision');
    expect(header).toContain('PAN Check — Remark');
    expect(header).not.toContain('GST Document — Decision');
    expect(header).not.toContain('GST Validation — Decision');
    // The two new columns trail EVERYTHING (after Routing when present).
    expect(header.slice(-2)).toEqual(['Government Registration Document Type', 'Registration No.']);
    expect(header).toHaveLength(40 + (routing ? 1 : 0) + 2);
    if (routing) expect(header[header.length - 3]).toBe('Routing');
  };

  it('ON-only scope (tenant-pinned caller of a flag-ON tenant): renamed headers + 2 trailing cells per row', async () => {
    const all = withGovReg(entries(10));
    const features = { bajaj: { kycGovRegistrationDoc: true } };
    const pinned = { ...gifsy, clientId: 'bajaj', assumed: true } as JwtPayload;
    const res = await runKindToBuffer(KYC_REVIEW_DUMP_KIND, {}, {
      prisma: fakeDb(features), moduleRef: refs(pagingKyc(all, [], false), features), user: pinned,
    });
    const rows = readBack(res.buffer).rows['KYC Review Dump'];
    expectRenamed(rows[0], false);
    expect(tail2(rows[1])).toEqual(['FSSAI License', '12345678901234']);
    expect(tail2(rows[2])).toEqual(['Others — Pollution NOC', '']);
    expect(tail2(rows[3])).toEqual(['GST Certificate', '27ABCDE1234F1ZK']);
    expect(tail2(rows[4])).toEqual(['', '']); // null summary (legacy) → blanks
    expect(tail2(rows[5])).toEqual(['', '']); // absent summary → blanks
    // Every established cell is unchanged: the first 40 cells equal the old generator's row.
    const old = readBack(oldReviewDump(all, false)).rows['KYC Review Dump'];
    for (let i = 1; i < rows.length; i++) {
      for (let c = 0; c < 40; c++) expect(rows[i][c] ?? '').toEqual(old[i][c] ?? '');
    }
  });

  it('a tenant-pinned caller of a flag-OFF tenant gets the established file even when another tenant is ON', async () => {
    const all = withGovReg(entries(10));
    const features = { deoleo: {}, bajaj: { kycGovRegistrationDoc: true } };
    const pinned = { ...gifsy, clientId: 'deoleo', assumed: true } as JwtPayload;
    const res = await runKindToBuffer(KYC_REVIEW_DUMP_KIND, {}, {
      prisma: fakeDb(features), moduleRef: refs(pagingKyc(all, [], false), features), user: pinned,
    });
    expectSameWorkbook(res.buffer, oldReviewDump(all, false));
  });

  it('MIXED scope (un-assumed Gifsy; Deoleo OFF + one tenant ON): new names for ALL rows, Routing kept before the 2 columns', async () => {
    const all = withGovReg(entries(12));
    const features = { deoleo: {}, bajaj: { kycGovRegistrationDoc: true, gifsyRejectFastTrack: true } };
    const res = await runKindToBuffer(KYC_REVIEW_DUMP_KIND, {}, {
      prisma: fakeDb(features), moduleRef: refs(pagingKyc(all, [], true), features), user: gifsy,
    });
    const rows = readBack(res.buffer).rows['KYC Review Dump'];
    expectRenamed(rows[0], true);
    expect(tail2(rows[1])).toEqual(['FSSAI License', '12345678901234']);
  });

  it('the flag-ON file round-trips through the bulk-verify parser (new headers, same field keys)', async () => {
    const all = withGovReg(entries(6));
    const features = { bajaj: { kycGovRegistrationDoc: true } };
    const res = await runKindToBuffer(KYC_REVIEW_DUMP_KIND, {}, {
      prisma: fakeDb(features), moduleRef: refs(pagingKyc(all, [], false), features), user: gifsy,
    });
    const wb = XLSX.read(res.buffer, { type: 'buffer' });
    const raw = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: false });
    expect(Object.keys(raw[0])).toContain('PAN Check — Decision');
    const parsed = parseKycApprovalSheet(raw, new Set(all.map((e) => e.submissionId)));
    expect(parsed.errors).toEqual([]);
    all.forEach((e, i) => {
      for (const key of ['GST_DOCUMENT', 'GST_VALIDATION'] as const) {
        const d = e.fields[key].decision;
        expect(parsed.updates[i].fields[key]?.decision).toBe(d === 'PENDING' ? undefined : d);
      }
    });
  });
});

describe('Government Registration Document — kyc-rejected', () => {
  it('Deoleo-only scope: byte-identical to the old file', async () => {
    const all = withGovReg(rejectedRows(25));
    const res = await runKindToBuffer(KYC_REJECTED_KIND, {}, {
      prisma: fakeDb({ deoleo: {} }), moduleRef: refs(pagingKyc([], all, false)), user: gifsy,
    });
    expectSameWorkbook(res.buffer, oldRejected(all, false));
  });

  it('flag-ON scope: renamed Verdict/Remark headers + "Rejected Fields" labels, 2 trailing columns after Routing', async () => {
    const base = rejectedRows(8);
    base[0].fields.GST_DOCUMENT = { decision: 'REJECTED', remark: 'blurry' };
    base[0].fields.GST_VALIDATION = { decision: 'REJECTED', remark: 'PAN mismatch' };
    const all = withGovReg(base);
    const features = { deoleo: {}, bajaj: { kycGovRegistrationDoc: true } };
    const res = await runKindToBuffer(KYC_REJECTED_KIND, {}, {
      prisma: fakeDb(features), moduleRef: refs(pagingKyc([], all, true), features), user: gifsy,
    });
    const rows = readBack(res.buffer).rows['Rejected Outlets'];
    const h = rows[0] as string[];
    expect(h).toContain('Government Registration Document — Verdict');
    expect(h).toContain('Government Registration Document — Remark');
    expect(h).toContain('PAN Check — Verdict');
    expect(h).not.toContain('GST Document — Verdict');
    expect(h).not.toContain('GST Validation — Verdict');
    expect(h.slice(-3)).toEqual(['Routing', 'Government Registration Document Type', 'Registration No.']);
    const rejectedFields = String(rows[1][h.indexOf('Rejected Fields')]);
    expect(rejectedFields).toContain('PAN Check');
    expect(rejectedFields).toContain('Government Registration Document');
    expect(rejectedFields).not.toContain('GST Document');
    expect(rejectedFields).not.toContain('GST Validation');
    expect(tail2(rows[1])).toEqual(['FSSAI License', '12345678901234']);
    expect(tail2(rows[4])).toEqual(['', '']);
  });
});
