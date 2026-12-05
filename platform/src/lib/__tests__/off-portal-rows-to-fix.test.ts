// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * Off-portal "Download rows to fix (Excel)" — buildRowsToFixWorkbook (owner 2026-12-03).
 *  R1: sheet 1 = the refused rows copied cell-for-cell from the file (same header, same values incl. an Excel-date
 *      number), in row order, + a LAST "Problem" column naming the row + its errors; sheet 1 is FIRST (upload reads it)
 *  R2: a reported row that is not in the file is NOT dropped — listed with its Outlet ID, counted in notFoundInFile
 *  R3: sheet 2 = one line per (warning, row), grouped in the preview's category order, with notes + ₹ amount
 *  R4: text copied exactly (never a formula, no apostrophe); formulas not copied (their value is)
 *  R6: "+91 …" phone text + "- paid" narration round-trip unchanged
 *  R7: sha256Hex (the file-changed-since-preview guard)
 *  R5: no file sheet → a clear error (the caller shows it)
 */
import * as XLSX from 'xlsx';
import { describe, it, expect } from 'vitest';
import { buildRowsToFixWorkbook, ERRORS_SHEET, PROBLEM_HEADER, rowsToFixFileName, sha256Hex, WARNINGS_SHEET } from '../off-portal-rows-to-fix';
import type { OffPortalPreview, OffPortalPreviewRow } from '../off-portal-payments';

const HEADER = ['Outlet ID', 'Outlet name', 'PAN', 'Amount (₹)', 'Payment date', 'UTR / reference', 'Payment type (Incentive / Visibility)', 'Cash or Gift'];

function fileOf(rows: unknown[][]): ArrayBuffer {
  const ws = XLSX.utils.aoa_to_sheet([HEADER, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Payments');
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}

const row = (over: Partial<OffPortalPreviewRow>): OffPortalPreviewRow => ({
  rowNumber: 2, outletCode: 'D1', outletName: 'One', onPortal: true, portalOutletName: 'One', amountPaise: '123456',
  paymentDate: '2026-11-10', period: '2026-11', payoutStream: 'INCENTIVE', paymentMode: 'CASH', utr: 'U1',
  panNumber: 'ABCDE1234F', panSource: 'PORTAL', tdsSection: '194R', tdsMethodology: 'GROSS_UP',
  tdsTreatment: '194R · borne by the client (gross-up)', flags: [], notes: [], ...over,
});

function preview(over: Partial<OffPortalPreview>): OffPortalPreview {
  return {
    fileSha256: 'x', rowsInFile: 5, blankRows: 0, recordableCount: 0, recordableTotalPaise: '0', invalidCount: 0,
    tdsPolicy: { visibilitySection: '194C', methodology: 'GROSS_UP' }, categories: [], requiredAcknowledgements: [],
    invalid: [], invalidTruncated: false, rows: [], rowsTruncated: false, ...over,
  };
}

const read = (buf: ArrayBuffer) => XLSX.read(new Uint8Array(buf), { type: 'array' });
const aoa = (wb: XLSX.WorkBook, name: string) => XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, defval: '' });

describe('buildRowsToFixWorkbook', () => {
  it('R1: refused rows copied from the file, in order, + Problem column last; errors sheet first', () => {
    const file = fileOf([
      ['D1', 'One', 'ABCDE1234F', 1000, 46336, 'U1', 'Incentive', 'Cash'], // row 2 — fine
      ['D2', 'Two', '', 2000, 46337, '', 'Incentive', 'Cash'], // row 3 — refused
      ['D3', 'Three', '', 3000, 46338, 'U3', 'Incentive', 'Cash'], // row 4 — fine
      ['D4', 'Four', 'BADPAN', 'abc', 46339, 'U4', 'Incentive', 'Cash'], // row 5 — refused
    ]);
    const p = preview({
      invalidCount: 2,
      categories: [{ category: 'INVALID', label: 'Rows with errors', count: 2 }],
      invalid: [
        { rowNumber: 5, outletCode: 'D4', outletName: 'Four', errors: ['PAN "BADPAN" is not a valid PAN', 'Amount is not a number'] },
        { rowNumber: 3, outletCode: 'D2', outletName: 'Two', errors: ['UTR / reference is required for a cash payment'] },
      ],
    });
    const r = buildRowsToFixWorkbook(file, p);
    expect(r.errorRows).toBe(2);
    expect(r.notFoundInFile).toBe(0);
    const wb = read(r.workbook);
    expect(wb.SheetNames).toEqual([ERRORS_SHEET, WARNINGS_SHEET]);
    const s1 = aoa(wb, ERRORS_SHEET);
    expect(s1[0]).toEqual([...HEADER, PROBLEM_HEADER]);
    expect(s1[1]).toEqual(['D2', 'Two', '', 2000, 46337, '', 'Incentive', 'Cash', 'Row 3: UTR / reference is required for a cash payment']);
    expect(s1[2]).toEqual(['D4', 'Four', 'BADPAN', 'abc', 46339, 'U4', 'Incentive', 'Cash', 'Row 5: PAN "BADPAN" is not a valid PAN; Amount is not a number']);
    expect(s1).toHaveLength(3);
  });

  it('R2: a reported row missing from the file is listed with its Outlet ID, never dropped', () => {
    const file = fileOf([['D1', 'One', '', 1000, 46336, 'U1', 'Incentive', 'Cash']]);
    const p = preview({ invalid: [{ rowNumber: 40, outletCode: 'D40', outletName: 'Forty', errors: ['Amount is required'] }] });
    const r = buildRowsToFixWorkbook(file, p);
    expect(r.notFoundInFile).toBe(1);
    const s1 = aoa(read(r.workbook), ERRORS_SHEET);
    expect(String(s1[1][HEADER.length])).toContain('Row 40 (D40, Forty) — not found in this file, re-enter it: Amount is required');
  });

  it('R3: warnings sheet — one line per (warning, row) in the preview category order, with notes + rupees', () => {
    const file = fileOf([['D1', 'One', '', 1000, 46336, 'U1', 'Incentive', 'Cash']]);
    const p = preview({
      categories: [
        { category: 'NEW_PAYEE', label: 'Outlet IDs not on the portal', count: 1 },
        { category: 'PORTAL_PAN_USED', label: 'No PAN in the file — portal PAN used', count: 2 },
      ],
      rows: [
        row({ rowNumber: 2, outletCode: 'D1', flags: ['PORTAL_PAN_USED'], notes: ['Counts under portal PAN ABCDE1234F'] }),
        row({ rowNumber: 3, outletCode: 'N9', onPortal: false, panNumber: null, panSource: 'NONE', amountPaise: '50005', flags: ['NEW_PAYEE', 'PORTAL_PAN_USED'], notes: ['Recorded as an off-portal payee'] }),
      ],
    });
    const r = buildRowsToFixWorkbook(file, p);
    expect(r.warningLines).toBe(3);
    const s2 = aoa(read(r.workbook), WARNINGS_SHEET);
    expect(s2[0][0]).toBe('Warning');
    expect(s2.slice(1).map((l) => [l[2], l[3]])).toEqual([[3, 'N9'], [2, 'D1'], [3, 'N9']]);
    expect(s2[1][1]).toBe('Outlet IDs not on the portal');
    expect(s2[1][5]).toBe('No');
    expect(s2[1][6]).toBe(500.05);
    expect(s2[1][13]).toBe('None (no-PAN rate)');
    expect(s2[2][15]).toBe('Counts under portal PAN ABCDE1234F');
  });

  it('R4: text is copied EXACTLY (stored as text, never a formula, no apostrophe); formulas are not copied, their value is', () => {
    const ws = XLSX.utils.aoa_to_sheet([HEADER, ['=HYPERLINK("x")', 'Two', '', 0, 46336, '', 'Incentive', 'Cash']]);
    ws['D2'] = { t: 'n', v: 2500, f: 'SUM(1,2)' };
    const wb0 = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb0, ws, 'P');
    const file = XLSX.write(wb0, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    const r = buildRowsToFixWorkbook(file, preview({ invalid: [{ rowNumber: 2, outletCode: '=HYPERLINK("x")', outletName: 'Two', errors: ['UTR required'] }] }));
    const out = read(r.workbook).Sheets[ERRORS_SHEET];
    expect(out['A2'].v).toBe('=HYPERLINK("x")');
    expect(out['A2'].t).toBe('s');
    expect(out['A2'].f).toBeUndefined();
    expect(out['D2'].v).toBe(2500);
    expect(out['D2'].f).toBeUndefined();
  });

  it('R6: a "+91 …" phone stored as text and a "- paid" narration come back unchanged (re-upload safe)', () => {
    const ws = XLSX.utils.aoa_to_sheet([[...HEADER, 'Phone', 'Narration'], ['D2', 'Two', '', 2000, 46337, '', 'Incentive', 'Cash', '+91 98765 43210', '- paid']]);
    const wb0 = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb0, ws, 'P');
    const file = XLSX.write(wb0, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    const r = buildRowsToFixWorkbook(file, preview({ invalid: [{ rowNumber: 2, outletCode: 'D2', outletName: 'Two', errors: ['UTR required'] }] }));
    const s1 = aoa(read(r.workbook), ERRORS_SHEET);
    expect(s1[1].slice(8, 10)).toEqual(['+91 98765 43210', '- paid']);
  });

  it('R7: sha256Hex matches a known digest', async () => {
    expect(await sha256Hex(new TextEncoder().encode('abc').buffer as ArrayBuffer)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('R5: a file without a sheet → clear error; file name helper', () => {
    const emptyWb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(emptyWb, {} as XLSX.WorkSheet, 'Empty');
    const empty = XLSX.write(emptyWb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    expect(() => buildRowsToFixWorkbook(empty, preview({}))).toThrow(/no sheet/);
    expect(rowsToFixFileName('Deoleo paid.xlsx')).toBe('Deoleo paid - rows to fix.xlsx');
    expect(rowsToFixFileName('')).toBe('off-portal-payments - rows to fix.xlsx');
  });
});
