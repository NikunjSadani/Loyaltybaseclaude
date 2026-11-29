// Unit tests for the pure KYC review-dump layout (40-column Lane A export) + the rejected-outlets layout, written
// through the streaming writer exactly as the `kyc-review-dump` / `kyc-rejected` export kinds write them.

import { PassThrough } from 'node:stream';
import * as XLSX from 'xlsx';
import { createXlsxStreamWriter, type XlsxCell } from '../common/xlsx-stream';
import {
  kycDumpColumnWidths,
  kycReviewDumpCells,
  kycReviewDumpHeaders,
  rejectedKycCells,
  rejectedKycHeaders,
  KYC_DUMP_TOTAL_COLUMN_COUNT,
  kycDumpTotalColumnCount,
  KYC_FIELD_ORDER,
  kycFieldDecisionHeader,
  kycFieldOrder,
  govRegistrationCells,
  rejectedFieldVerdictHeader,
  rejectedFieldRemarkHeader,
  KycReviewDumpEntry,
  RejectedKycRow,
} from './kyc-review-dump';
import { parseKycApprovalSheet } from './kyc-bulk-verify';

async function viaStream(sheetName: string, headers: string[], rows: XlsxCell[][]): Promise<Buffer> {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((r) => sink.on('end', () => r()));
  const w = createXlsxStreamWriter(sink);
  const sheet = await w.addSheet(sheetName, headers, { widths: kycDumpColumnWidths(headers) });
  for (const r of rows) await sheet.addRow(r);
  await w.finish();
  await done;
  return Buffer.concat(chunks);
}
/** `routing` = a gifsyRejectFastTrack tenant is in the export's scope (adds the trailing "Routing" column). */
const generateKycReviewDumpExcel = (entries: KycReviewDumpEntry[], routing = true) =>
  viaStream('KYC Review Dump', kycReviewDumpHeaders(routing), entries.map((e) => kycReviewDumpCells(e, routing)));
const generateRejectedKycExcel = (rows: RejectedKycRow[], routing = true) =>
  viaStream('Rejected Outlets', rejectedKycHeaders(routing), rows.map((r) => rejectedKycCells(r, routing)));

const allPending = (): KycReviewDumpEntry['fields'] => {
  const f = {} as KycReviewDumpEntry['fields'];
  for (const { key } of KYC_FIELD_ORDER) f[key] = { decision: 'PENDING' };
  return f;
};

const entry = (over: Partial<KycReviewDumpEntry> = {}): KycReviewDumpEntry => ({
  submissionId: 'KYC-1',
  outletCode: 'OUT-1',
  outletName: 'Kumar Store',
  ownerName: 'Suresh',
  mobile: '9820100001',
  outletType: 'SSS',
  gstNumber: '27ABCDE1234F1ZK',
  panNumber: 'ABCDE1234F',
  address: '12 SV Road',
  city: 'Mumbai',
  state: 'Maharashtra',
  pincode: '400058',
  paymentMode: 'bank',
  bankName: 'HDFC',
  accountHolderName: 'Suresh',
  accountNumber: '50100',
  ifscCode: 'HDFC0001',
  boardGeo: { lat: 19.1, lng: 72.8 },
  nameMismatch: false,
  documents: { gstCertificateUrl: 'https://signed/gst' },
  fields: allPending(),
  ...over,
});

const parse = (buf: Buffer) => {
  const wb = XLSX.read(buf, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { defval: '', raw: false, header: 1 }) as string[][];
  return { ws, rows };
};

describe('KYC review dump layout (kycReviewDumpCells)', () => {
  it('flag-off scope: EXACTLY the established 40 columns, no Routing (Deoleo byte-identical)', async () => {
    const { rows } = parse(await generateKycReviewDumpExcel([entry({ fastTrack: null })], false));
    expect(KYC_DUMP_TOTAL_COLUMN_COUNT).toBe(40);
    expect(kycDumpTotalColumnCount(false)).toBe(40);
    expect(rows[0].length).toBe(40);
    expect(rows[1].length).toBeLessThanOrEqual(40);
    expect(rows[0]).not.toContain('Routing');
    expect(kycReviewDumpHeaders()).toEqual(kycReviewDumpHeaders(false)); // default = no Routing
    expect(kycReviewDumpCells(entry())).toHaveLength(40);
    expect(rows[0][0]).toBe('Submission ID');
    expect(rows[0][5]).toBe('Partner Class');
  });

  it('flag-on scope: 41 columns (Partner Class at index 5, Routing appended LAST)', async () => {
    const { rows } = parse(await generateKycReviewDumpExcel([entry()]));
    expect(kycDumpTotalColumnCount(true)).toBe(41);
    expect(rows[0].length).toBe(41);
    expect(rows[0][0]).toBe('Submission ID');
    expect(rows[0][5]).toBe('Partner Class');
    expect(rows[0]).toContain(kycFieldDecisionHeader('Owner Photo'));
    // Appended after every existing column so the original 40 keep their positions (bulk-verify keys by header).
    expect(rows[0][40]).toBe('Routing');
  });

  it.each([
    ['flag-off (40 columns)', false],
    ['flag-on (41 columns, Routing)', true],
  ])('bulk-verify re-upload round-trips the %s dump', async (_label, routing) => {
    const fields = allPending();
    fields.OWNER_PHOTO = { decision: 'REJECTED', remark: 'blurry' };
    fields.PAYMENT = { decision: 'APPROVED' };
    const ft = { previousSubmissionId: 'KYC-0', previousRejectedAt: new Date().toISOString() };
    const buf = await generateKycReviewDumpExcel([entry({ fields, fastTrack: ft })], routing);
    const ws = XLSX.read(buf, { type: 'buffer' }).Sheets['KYC Review Dump'];
    const rawRows = XLSX.utils.sheet_to_json(ws, { defval: '', raw: false }) as Record<string, unknown>[];
    const res = parseKycApprovalSheet(rawRows, new Set(['KYC-1']));
    expect(res.errors).toEqual([]);
    expect(res.updates).toHaveLength(1);
    expect(res.updates[0].submissionId).toBe('KYC-1');
    expect(res.updates[0].fields.OWNER_PHOTO).toMatchObject({ decision: 'REJECTED', remark: 'blurry' });
    expect(res.updates[0].fields.PAYMENT).toMatchObject({ decision: 'APPROVED' });
  });

  it('Routing = "Direct to GIFSY (resubmitted after GIFSY rejection)" for a fast-tracked entry, blank otherwise', async () => {
    const ft = { previousSubmissionId: 'KYC-0', previousRejectedAt: new Date().toISOString() };
    const { rows } = parse(
      await generateKycReviewDumpExcel([entry({ fastTrack: ft }), entry({ submissionId: 'KYC-2', fastTrack: null }), entry({ submissionId: 'KYC-3' })]),
    );
    const idx = rows[0].indexOf('Routing');
    expect(rows[1][idx]).toBe('Direct to GIFSY (resubmitted after GIFSY rejection)');
    expect(rows[2][idx] ?? '').toBe('');
    expect(rows[3][idx] ?? '').toBe('');
  });

  it('puts the outlet type value into the Partner Class column', async () => {
    const { rows } = parse(await generateKycReviewDumpExcel([entry({ outletType: 'WHOLESALER' })]));
    expect(rows[1][5]).toBe('WHOLESALER');
  });

  it('maps field decisions APPROVED→APPROVE, REJECTED→REJECT, PENDING→blank', async () => {
    const fields = allPending();
    fields.PAYMENT = { decision: 'APPROVED' };
    fields.OWNER_PHOTO = { decision: 'REJECTED', remark: 'blurry' };
    const { rows } = parse(await generateKycReviewDumpExcel([entry({ fields })]));
    const payIdx = rows[0].indexOf(kycFieldDecisionHeader('Payment (Bank/UPI)'));
    const ownIdx = rows[0].indexOf(kycFieldDecisionHeader('Owner Photo'));
    const gstIdx = rows[0].indexOf(kycFieldDecisionHeader('GST Validation'));
    expect(rows[1][payIdx]).toBe('APPROVE');
    expect(rows[1][ownIdx]).toBe('REJECT');
    expect(rows[1][gstIdx]).toBe('');
  });

  it('applies a clickable hyperlink to a document cell', async () => {
    const { ws } = parse(
      await generateKycReviewDumpExcel([entry({ documents: { gstCertificateUrl: 'https://signed/gst' } })]),
    );
    const cell = ws[XLSX.utils.encode_cell({ r: 1, c: 20 })]; // GST Certificate column
    expect((cell as { l?: { Target: string } }).l?.Target).toBe('https://signed/gst');
  });

  it('renders an empty doc cell (no hyperlink) when the URL is absent', async () => {
    const { ws } = parse(await generateKycReviewDumpExcel([entry({ documents: {} })]));
    const cell = ws[XLSX.utils.encode_cell({ r: 1, c: 20 })];
    expect(cell?.v ?? '').toBe('');
  });

  it('a REJECTED field with no remark gets a placeholder (round-trip stays valid)', async () => {
    const fields = allPending();
    fields.PAYMENT = { decision: 'REJECTED' }; // no remark
    const { rows } = parse(await generateKycReviewDumpExcel([entry({ fields })]));
    const decIdx = rows[0].indexOf(kycFieldDecisionHeader('Payment (Bank/UPI)'));
    expect(rows[1][decIdx]).toBe('REJECT');
    expect(rows[1][decIdx + 1]).not.toBe(''); // remark column carries a non-empty placeholder
  });

  it('is deterministic in content', async () => {
    const a = parse(await generateKycReviewDumpExcel([entry()])).rows;
    const b = parse(await generateKycReviewDumpExcel([entry()])).rows;
    expect(a).toEqual(b);
  });

  // ─── AF-5: formula-injection hardening (export is a sink — reviewers open it) ──
  it('neutralises formula-injection in user/data string cells', async () => {
    const { rows } = parse(
      await generateKycReviewDumpExcel([
        entry({
          outletName: '=cmd|\'/c calc\'!A1',
          ownerName: '@SUM(A1)',
          address: '+1+1',
          city: '-2',
          gstNumber: 'Benign Value',
        }),
      ]),
    );
    // header at rows[0]; first data row at rows[1]
    expect(rows[1][2]).toBe('\'=cmd|\'/c calc\'!A1'); // Outlet Name (col 2)
    expect(rows[1][3]).toBe('\'@SUM(A1)'); // Owner Name (col 3)
    expect(rows[1][8]).toBe('\'+1+1'); // Address (col 8)
    expect(rows[1][9]).toBe('\'-2'); // City (col 9)
    expect(rows[1][6]).toBe('Benign Value'); // GST Number (col 6) — unchanged
  });
});

describe('Rejected outlets layout (rejectedKycCells)', () => {
  const allPendingRej = (): RejectedKycRow['fields'] => {
    const f = {} as RejectedKycRow['fields'];
    for (const { key } of KYC_FIELD_ORDER) f[key] = { decision: 'PENDING' };
    return f;
  };

  const row = (over: Partial<RejectedKycRow> = {}): RejectedKycRow => ({
    outletCode: 'OUT-1',
    outletName: 'Kumar Store',
    ownerName: 'Suresh',
    mobile: '9820100001',
    salesRep: 'Rep A',
    submittedDate: '2026-06-20',
    rejectedDate: '2026-06-21',
    rejectedBy: 'Gifsy Admin',
    rejectionReason: 'GST mismatch',
    slaAgeHrs: 24,
    fields: allPendingRej(),
    gstNumber: '27ABCDE1234F1ZK',
    panNumber: 'ABCDE1234F',
    address: '12 SV Road',
    city: 'Mumbai',
    state: 'Maharashtra',
    pincode: '400058',
    bankName: 'HDFC',
    accountHolderName: 'Suresh',
    accountNumber: '50100',
    ifscCode: 'HDFC0001',
    upiId: '',
    ...over,
  });

  const byHeader = (rows: string[][], data: string[], name: string) => data[rows[0].indexOf(name)];

  it('emits the per-field verdict + remark columns and the rejected-fields summary', async () => {
    const fields = allPendingRej();
    fields.GST_DOCUMENT = { decision: 'REJECTED', remark: 'illegible' };
    fields.PAYMENT = { decision: 'APPROVED' };
    const { rows } = parse(await generateRejectedKycExcel([row({ fields })]));
    const data = rows[1];

    expect(rows[0]).toContain(rejectedFieldVerdictHeader('GST Document'));
    expect(rows[0]).toContain(rejectedFieldRemarkHeader('GST Document'));
    expect(byHeader(rows, data, rejectedFieldVerdictHeader('GST Document'))).toBe('REJECTED');
    expect(byHeader(rows, data, rejectedFieldRemarkHeader('GST Document'))).toBe('illegible');
    expect(byHeader(rows, data, rejectedFieldVerdictHeader('Payment (Bank/UPI)'))).toBe('OK');
    expect(byHeader(rows, data, rejectedFieldVerdictHeader('Owner Photo'))).toBe('PENDING');
    expect(byHeader(rows, data, 'Rejected Fields')).toBe('GST Document');
  });

  it('maps identity + KYC value columns', async () => {
    const { rows } = parse(await generateRejectedKycExcel([row()]));
    const data = rows[1];
    expect(byHeader(rows, data, 'Outlet ID')).toBe('OUT-1');
    expect(byHeader(rows, data, 'Rejected By')).toBe('Gifsy Admin');
    expect(byHeader(rows, data, 'Overall Rejection Reason')).toBe('GST mismatch');
    expect(byHeader(rows, data, 'GST Number')).toBe('27ABCDE1234F1ZK');
    expect(byHeader(rows, data, 'IFSC')).toBe('HDFC0001');
    expect(byHeader(rows, data, 'SLA Age (hrs)')).toBe('24');
  });

  it('Routing column (appended last): fast-track label vs blank', async () => {
    const ft = { previousSubmissionId: 'KYC-0', previousRejectedAt: new Date().toISOString() };
    const { rows } = parse(await generateRejectedKycExcel([row({ fastTrack: ft }), row()]));
    expect(rows[0][rows[0].length - 1]).toBe('Routing');
    expect(byHeader(rows, rows[1], 'Routing')).toBe('Direct to GIFSY (resubmitted after GIFSY rejection)');
    expect(byHeader(rows, rows[2], 'Routing') ?? '').toBe('');
  });

  it('flag-off scope: no Routing column, SLA Age (hrs) stays the LAST column (Deoleo byte-identical)', async () => {
    const ft = { previousSubmissionId: 'KYC-0', previousRejectedAt: new Date().toISOString() };
    const { rows } = parse(await generateRejectedKycExcel([row({ fastTrack: ft })], false));
    expect(rows[0]).not.toContain('Routing');
    expect(rows[0][rows[0].length - 1]).toBe('SLA Age (hrs)');
    expect(rejectedKycHeaders()).toEqual(rejectedKycHeaders(false));
    expect(rejectedKycCells(row())).toHaveLength(rejectedKycHeaders(false).length);
    expect(rejectedKycCells(row(), true)).toHaveLength(rejectedKycHeaders(true).length);
  });

  it('neutralises formula-injection in user-supplied cells (AF-5)', async () => {
    const fields = allPendingRej();
    fields.ADDRESS = { decision: 'REJECTED', remark: '=cmd|\'/c calc\'!A1' };
    const { rows } = parse(
      await generateRejectedKycExcel([
        row({ outletName: '=HYPERLINK("http://evil")', ownerName: '@SUM(A1)', city: '-2', fields }),
      ]),
    );
    const data = rows[1];
    expect(byHeader(rows, data, 'Outlet Name')).toBe('\'=HYPERLINK("http://evil")');
    expect(byHeader(rows, data, 'Owner Name')).toBe('\'@SUM(A1)');
    expect(byHeader(rows, data, 'City')).toBe('\'-2');
    // The injected remark is neutralised too (per-field remarks are user-supplied).
    expect(byHeader(rows, data, rejectedFieldRemarkHeader('Address'))).toBe('\'=cmd|\'/c calc\'!A1');
  });

  it('is deterministic in content', async () => {
    const a = parse(await generateRejectedKycExcel([row()])).rows;
    const b = parse(await generateRejectedKycExcel([row()])).rows;
    expect(a).toEqual(b);
  });
});

// ─── Government Registration Document (KYC-GOV-REGISTRATION-DESIGN.md §10) — pure layout ─────────────────────────

describe('Government Registration Document layout (govReg flag in scope)', () => {
  const fssai = {
    type: 'GOVREG_FSSAI_LICENSE' as const, label: 'FSSAI License', number: '12345678901234', name: null, isGst: false,
    inherited: false, invoiceGstinSource: 'NONE' as const,
  };

  it('govReg=false (default) is exactly the established headers/cells, even when the entry carries a summary', () => {
    for (const routing of [false, true]) {
      expect(kycReviewDumpHeaders(routing, false)).toEqual(kycReviewDumpHeaders(routing));
      expect(kycReviewDumpCells(entry({ govRegistration: fssai }), routing, false)).toEqual(kycReviewDumpCells(entry(), routing));
      expect(rejectedKycHeaders(routing, false)).toEqual(rejectedKycHeaders(routing));
    }
    expect(kycDumpTotalColumnCount(false, false)).toBe(40);
    expect(kycFieldOrder(false)).toBe(KYC_FIELD_ORDER);
  });

  it('govReg=true: doc header renamed in place, two field labels renamed, 2 trailing columns (after Routing)', () => {
    const h = kycReviewDumpHeaders(true, true);
    expect(h).toHaveLength(kycDumpTotalColumnCount(true, true));
    expect(kycDumpTotalColumnCount(true, true)).toBe(43);
    expect(kycDumpTotalColumnCount(false, true)).toBe(42);
    expect(h[20]).toBe('Government Registration Document');
    expect(h).toContain(kycFieldDecisionHeader('Government Registration Document'));
    expect(h).toContain(kycFieldDecisionHeader('PAN Check'));
    expect(h).not.toContain(kycFieldDecisionHeader('GST Document'));
    expect(h).not.toContain(kycFieldDecisionHeader('GST Validation'));
    expect(h.slice(-3)).toEqual(['Routing', 'Government Registration Document Type', 'Registration No.']);
    // Every other header keeps its text + position.
    const old = kycReviewDumpHeaders(true);
    const renamed = new Set([20, ...old.map((x, i) => (/^(GST Document|GST Validation) — /.test(x) ? i : -1)).filter((i) => i >= 0)]);
    old.forEach((x, i) => { if (!renamed.has(i)) expect(h[i]).toBe(x); });
  });

  it('govReg=true cells: label + number; Others without a number; legacy/absent → blanks; established cells unchanged', () => {
    const cells = kycReviewDumpCells(entry({ govRegistration: fssai }), false, true);
    expect(cells).toHaveLength(42);
    expect(cells.slice(-2)).toEqual(['FSSAI License', '12345678901234']);
    expect(cells.slice(0, 40)).toEqual(kycReviewDumpCells(entry(), false));
    const others = { ...fssai, type: 'GOVREG_OTHER' as const, label: 'Others — NOC', number: null, name: 'NOC' };
    expect(kycReviewDumpCells(entry({ govRegistration: others }), false, true).slice(-2)).toEqual(['Others — NOC', '']);
    const legacy = { ...fssai, type: null, label: null, number: null };
    expect(kycReviewDumpCells(entry({ govRegistration: legacy }), false, true).slice(-2)).toEqual(['', '']);
    expect(kycReviewDumpCells(entry({ govRegistration: null }), false, true).slice(-2)).toEqual(['', '']);
    expect(kycReviewDumpCells(entry(), false, true).slice(-2)).toEqual(['', '']);
    expect(govRegistrationCells(undefined)).toEqual(['', '']);
  });

  it('govReg=true file round-trips: re-imported decisions land on GST_DOCUMENT / GST_VALIDATION', async () => {
    const f = allPending();
    f.GST_DOCUMENT = { decision: 'REJECTED', remark: 'expired licence' };
    f.GST_VALIDATION = { decision: 'APPROVED' };
    const e = entry({ fields: f, govRegistration: fssai });
    const buf = await viaStream('KYC Review Dump', kycReviewDumpHeaders(false, true), [kycReviewDumpCells(e, false, true)]);
    const wb = XLSX.read(buf, { type: 'buffer' });
    const raw = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: false });
    const res = parseKycApprovalSheet(raw, new Set(['KYC-1']));
    expect(res.errors).toEqual([]);
    expect(res.updates[0].fields.GST_DOCUMENT).toEqual({ decision: 'REJECTED', remark: 'expired licence' });
    expect(res.updates[0].fields.GST_VALIDATION).toEqual({ decision: 'APPROVED' });
  });

  it('rejected export govReg=true: renamed Verdict/Remark headers + Rejected Fields list + 2 trailing cells', () => {
    const f = {} as RejectedKycRow['fields'];
    for (const { key } of KYC_FIELD_ORDER) f[key] = { decision: 'APPROVED' };
    f.GST_DOCUMENT = { decision: 'REJECTED', remark: 'x' };
    f.GST_VALIDATION = { decision: 'REJECTED', remark: 'y' };
    const r: RejectedKycRow = {
      outletCode: 'O', outletName: 'N', ownerName: 'W', mobile: '9', salesRep: 'R', submittedDate: '', rejectedDate: '',
      rejectedBy: '', rejectionReason: '', fields: f, gstNumber: '', panNumber: '', address: '', city: '', state: '',
      pincode: '', govRegistration: fssai,
    };
    const h = rejectedKycHeaders(false, true);
    expect(h).toContain(rejectedFieldVerdictHeader('Government Registration Document'));
    expect(h).toContain(rejectedFieldRemarkHeader('PAN Check'));
    expect(h).not.toContain(rejectedFieldVerdictHeader('GST Document'));
    expect(h.slice(-2)).toEqual(['Government Registration Document Type', 'Registration No.']);
    const cells = rejectedKycCells(r, false, true);
    expect(cells).toHaveLength(h.length);
    expect(cells[9]).toBe('PAN Check, Government Registration Document');
    expect(cells.slice(-2)).toEqual(['FSSAI License', '12345678901234']);
    // OFF: the established list + no trailing cells
    expect(rejectedKycCells(r)[9]).toBe('GST Validation, GST Document');
    expect(rejectedKycCells(r)).toHaveLength(rejectedKycHeaders().length);
  });
});
