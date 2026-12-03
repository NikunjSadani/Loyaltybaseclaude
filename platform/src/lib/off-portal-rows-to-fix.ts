/**
 * Off-portal payments — "Download rows to fix (Excel)" (owner 2026-12-03, platform-wide display/download change).
 *
 * Built ENTIRELY in the browser from the file the admin chose + its preview — nothing new is sent to or stored on the
 * server. Two sheets:
 *  1. "Errors - fix and re-upload": every row the server refused (preview.invalid), copied CELL-FOR-CELL from the
 *     uploaded file (same header row, same columns, same values/number formats — formulas are dropped, their value
 *     kept), plus a LAST column "Problem (ignored on upload)". The upload ignores columns it does not recognise, so the
 *     admin fixes the values and uploads this sheet as-is.
 *  2. "Warnings - review": one line per (warning, row) for the rows that WILL be recorded, grouped by warning in the
 *     preview's order, with the same notes the preview shows.
 *
 * The row numbers line up with the server's parse (api/src/off-portal-payments/off-portal-payments.parse.ts): FIRST
 * sheet, header = first row of its range, data row i (1-based array index) = "row i + 1".
 * A row the server reported that cannot be found in the file is NOT silently skipped — it is listed with its Outlet ID
 * and problem, and the result says how many (no silent pass-through).
 */
import * as XLSX from 'xlsx';
import { aoaToSheetSafe, cellSafe } from '@/lib/xlsx-safe';
import { CATEGORY_SHORT, type OffPortalPreview } from '@/lib/off-portal-payments';

export const ERRORS_SHEET = 'Errors - fix and re-upload';
export const WARNINGS_SHEET = 'Warnings - review';
export const PROBLEM_HEADER = 'Problem (ignored on upload)';

export interface RowsToFixResult {
  workbook: ArrayBuffer;
  errorRows: number;
  warningLines: number;
  /** Error rows the server reported whose row number is not in the file (listed with Outlet ID only). */
  notFoundInFile: number;
}

const rupees = (paise: string) => {
  const p = BigInt(paise);
  const neg = p < BigInt(0);
  const a = neg ? -p : p;
  return `${neg ? '-' : ''}${(a / BigInt(100)).toString()}.${(a % BigInt(100)).toString().padStart(2, '0')}`;
};

/**
 * Copy one source cell EXACTLY (value + type + number format) so the re-upload reads the same value — never a formula
 * (its computed value is kept). Text is NOT apostrophe-prefixed: a stored text cell (t:'s') is never evaluated by
 * Excel, and a prefix would become part of the value on re-upload (e.g. a "+91 …" phone would then fail validation).
 */
function copyCell(src: XLSX.CellObject | undefined): XLSX.CellObject | undefined {
  if (!src || src.v === undefined || src.v === null || src.v === '') return undefined;
  const out: XLSX.CellObject = { t: src.t, v: src.v };
  if (src.z) out.z = src.z;
  if (out.t === 'd' || out.t === 'n' || out.t === 'b' || out.t === 's' || out.t === 'e') return out;
  return { t: 's', v: String(src.w ?? src.v) };
}

/** sha256 hex of the bytes — compared with the preview's fileSha256 so a file changed on disk is refused. */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function buildRowsToFixWorkbook(fileBytes: ArrayBuffer, preview: OffPortalPreview): RowsToFixResult {
  const src = XLSX.read(new Uint8Array(fileBytes), { type: 'array', cellDates: false, cellNF: true });
  const name = src.SheetNames[0];
  const ws = name ? src.Sheets[name] : undefined;
  if (!ws || !ws['!ref']) throw new Error('The chosen file has no sheet — preview it again.');
  const range = XLSX.utils.decode_range(ws['!ref']);
  const width = range.e.c - range.s.c + 1;

  // ── Sheet 1: the refused rows, copied from the file + a Problem column at the end ──
  const out: XLSX.WorkSheet = {};
  const put = (r: number, c: number, cell: XLSX.CellObject | undefined) => {
    if (cell) out[XLSX.utils.encode_cell({ r, c })] = cell;
  };
  for (let c = 0; c < width; c++) put(0, c, copyCell(ws[XLSX.utils.encode_cell({ r: range.s.r, c: range.s.c + c })]));
  put(0, width, { t: 's', v: PROBLEM_HEADER });

  const invalid = [...preview.invalid].sort((a, b) => a.rowNumber - b.rowNumber);
  let r = 1;
  let notFoundInFile = 0;
  const missing: typeof invalid = [];
  for (const row of invalid) {
    const sheetRow = range.s.r + row.rowNumber - 1;
    if (row.rowNumber < 2 || sheetRow > range.e.r) {
      missing.push(row);
      continue;
    }
    for (let c = 0; c < width; c++) put(r, c, copyCell(ws[XLSX.utils.encode_cell({ r: sheetRow, c: range.s.c + c })]));
    put(r, width, { t: 's', v: cellSafe(`Row ${row.rowNumber}: ${row.errors.join('; ')}`) });
    r++;
  }
  // Never silently dropped: a reported row we could not find is still listed (Outlet ID + name + problem).
  for (const row of missing) {
    notFoundInFile++;
    put(r, width, {
      t: 's',
      v: cellSafe(`Row ${row.rowNumber} (${row.outletCode || 'no Outlet ID'}${row.outletName ? `, ${row.outletName}` : ''}) — not found in this file, re-enter it: ${row.errors.join('; ')}`),
    });
    r++;
  }
  out['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(r - 1, 0), c: width } });
  if (ws['!cols']) out['!cols'] = [...ws['!cols'].slice(range.s.c, range.e.c + 1), { wch: 60 }];
  else out['!cols'] = [...Array.from({ length: width }, () => ({ wch: 16 })), { wch: 60 }];

  // ── Sheet 2: warnings, grouped by warning in the preview's order ──
  const label = new Map(preview.categories.map((c) => [c.category, c.label]));
  const order = preview.categories.map((c) => c.category).filter((c) => c !== 'INVALID');
  const lines: unknown[][] = [];
  for (const cat of order) {
    for (const row of preview.rows) {
      if (!row.flags.includes(cat)) continue;
      lines.push([
        CATEGORY_SHORT[cat] ?? cat,
        label.get(cat) ?? '',
        row.rowNumber,
        row.outletCode,
        row.outletName,
        row.onPortal ? 'Yes' : 'No',
        Number(rupees(row.amountPaise)),
        row.paymentDate,
        row.period,
        row.payoutStream === 'INCENTIVE' ? 'Incentive' : 'Visibility',
        row.paymentMode === 'GIFT' ? 'Gift' : 'Cash',
        row.utr ?? '',
        row.panNumber ?? '',
        row.panSource === 'FILE' ? 'File' : row.panSource === 'PORTAL' ? 'Portal' : 'None (no-PAN rate)',
        row.tdsTreatment ?? row.tdsSection,
        row.notes.join('; '),
      ]);
    }
  }
  const warnings = aoaToSheetSafe([
    ['Warning', 'What it means', 'Row in file', 'Outlet ID', 'Outlet name', 'On portal', 'Amount (₹)', 'Payment date', 'Month', 'Type', 'Cash or Gift', 'UTR / reference', 'PAN', 'PAN from', 'TDS treatment', 'Notes'],
    ...lines,
  ]);
  warnings['!cols'] = [{ wch: 16 }, { wch: 40 }, { wch: 10 }, { wch: 14 }, { wch: 28 }, { wch: 9 }, { wch: 12 }, { wch: 12 }, { wch: 9 }, { wch: 10 }, { wch: 11 }, { wch: 18 }, { wch: 12 }, { wch: 16 }, { wch: 50 }, { wch: 60 }];

  const wb = XLSX.utils.book_new();
  // Sheet 1 FIRST — the upload reads the first sheet, so the downloaded file uploads as-is.
  XLSX.utils.book_append_sheet(wb, out, ERRORS_SHEET);
  XLSX.utils.book_append_sheet(wb, warnings, WARNINGS_SHEET);
  return {
    workbook: XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer,
    errorRows: invalid.length,
    warningLines: lines.length,
    notFoundInFile,
  };
}

/** "paid.xlsx" → "paid - rows to fix.xlsx". */
export function rowsToFixFileName(original: string): string {
  const base = (original || 'off-portal-payments').replace(/\.xlsx$/i, '');
  return `${base} - rows to fix.xlsx`;
}
