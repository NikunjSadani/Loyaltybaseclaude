/**
 * Spin-the-Wheel — outlet list template and file reading (SPIN-WHEEL-MODULE-PLAN.md §4.1). Pure, no database.
 * Every row comes back, either usable or with ALL the reasons it is not. A blank cell on an outlet already in the list
 * means "keep what is there". Nothing here logs.
 */
import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import { aoaToSheetSafe } from '../../common/xlsx';
import { normaliseHeader } from '../../off-portal-payments/off-portal-payments.parse';
import { idOutletKey, isCount, normaliseSpinMobile } from '../core';

export const SPIN_LIST_MAX_ROWS = 10_000;
export const OUTLET_CODE_MAX = 64;
/** Typed in the win chance column: go back to the tier + zone chance. */
export const CHANCE_DEFAULT_WORD = 'DEFAULT';

/** One usable row. null = the cell was blank. */
export interface SpinListRow {
  rowNumber: number;
  outletCode: string | null;
  mobile: string;
  name: string | null;
  tier: string | null;
  zone: string | null;
  spins: number | null;
  state: string | null;
  /** Always with 2 decimals. */
  cases: string | null;
  email: string | null;
  employeeCode: string | null;
  /** Basis points; 0 is a real 0. */
  winChance: number | typeof CHANCE_DEFAULT_WORD | null;
  /** Picked from Loyaltybase: the exact outlet, so no matching by code is needed. */
  pickedOutletId: string | null;
}

export interface UnusableListRow {
  rowNumber: number;
  outletCode: string | null;
  mobile: string | null;
  name: string | null;
  reasons: string[];
  /** What was typed, for the file of rejected rows. Absent for picks and for uploads made before this was kept. */
  cells?: SpinListCells;
}

export interface ParsedSpinList {
  /** The whole file could not be used; there are no rows. */
  fileError: string | null;
  rowsInFile: number;
  blankRows: number;
  ignoredColumns: string[];
  rows: SpinListRow[];
  unusable: UnusableListRow[];
  sha256: string;
}

export type SpinListCells = Partial<Record<Field, string>>;
type Field = 'mobile' | 'name' | 'tier' | 'zone' | 'spins' | 'outletCode' | 'state' | 'cases' | 'email' | 'employeeCode' | 'winChance';

const COLUMNS: ReadonlyArray<{ field: Field; header: string; aliases: string[]; required: string; help: string }> = [
  { field: 'mobile', header: 'Mobile', aliases: ['mobile number', 'mobile no', 'phone', 'phone number', 'phone no'], required: 'Yes', help: '10-digit mobile. For an outlet that is registered in Loyaltybase it must be its registered mobile.' },
  { field: 'name', header: 'Outlet name', aliases: ['name', 'shop name', 'store name'], required: 'New outlets', help: 'Up to 200 characters.' },
  { field: 'tier', header: 'Tier', aliases: [], required: 'New outlets', help: 'One of the tiers of this campaign. Cannot change after the first spin.' },
  { field: 'zone', header: 'Zone', aliases: [], required: 'New outlets', help: 'A zone that already has a win chance and winner limit for that tier. Cannot change after the first spin.' },
  { field: 'spins', header: 'Spins', aliases: ['spin', 'number of spins', 'no of spins'], required: 'New outlets', help: 'Whole number. When uploading you choose whether it is added to the current spins or replaces the total.' },
  { field: 'outletCode', header: 'Outlet ID', aliases: ['outlet code', 'outletid'], required: 'No', help: 'Upper and lower case do not matter. Needed when several outlets share one mobile.' },
  { field: 'state', header: 'State', aliases: [], required: 'No', help: 'Up to 100 characters.' },
  { field: 'cases', header: 'Cases purchased', aliases: ['cases'], required: 'No', help: 'Number, up to 2 decimals. Shown on the wheel page.' },
  { field: 'email', header: 'Email', aliases: ['email id', 'e mail'], required: 'No', help: '' },
  { field: 'employeeCode', header: 'Employee code', aliases: ['employee id', 'emp code'], required: 'No', help: 'The sales person who looks after this outlet. Not a zonal admin.' },
  { field: 'winChance', header: 'Win chance (%)', aliases: [], required: 'No', help: `Only for this outlet, e.g. 12.5. 0 means it never wins. Blank keeps the current value; ${CHANCE_DEFAULT_WORD} returns to the tier and zone chance.` },
];

const EXAMPLE = ['9876543210', 'Sharma Stores', '', '', 3, 'OUT1001', 'Maharashtra', 12.5, 'sharma@example.com', 'EMP042', ''];

/** The data sheet has headings only, so an example can never be uploaded by mistake. */
export function buildSpinListTemplate(pairs: ReadonlyArray<{ tier: string; zone: string }>): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, aoaToSheetSafe([COLUMNS.map((c) => c.header)]), 'Outlets');
  const example = [...EXAMPLE];
  example[2] = pairs[0]?.tier ?? 'Gold';
  example[3] = pairs[0]?.zone ?? 'North';
  XLSX.utils.book_append_sheet(
    wb,
    aoaToSheetSafe([
      ['Column', 'Required?', 'What to enter'],
      ...COLUMNS.map((c) => [c.header, c.required, c.help]),
      [],
      ['For an outlet that is already in the list, a blank cell keeps the current value.'],
      [`At most ${SPIN_LIST_MAX_ROWS} rows per file.`],
      [],
      ['Example'],
      COLUMNS.map((c) => c.header),
      example,
      [],
      ['Tier', 'Zone (ready to use)'],
      ...(pairs.length ? pairs.map((p) => [p.tier, p.zone]) : [['', 'None yet: set a win chance and winner limit for each tier and zone first.']]),
    ]),
    'How to fill',
  );
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

/** A usable row as the template's cells. */
export const cellsOfRow = (r: SpinListRow): SpinListCells => {
  const { outletCode, mobile, name, tier, zone, spins, state, cases, email, employeeCode, winChance } = r;
  const chance = typeof winChance === 'number' ? winChance / 100 : winChance;
  const all = { outletCode, mobile, name, tier, zone, spins, state, cases, email, employeeCode, winChance: chance };
  return Object.fromEntries(Object.entries(all).flatMap(([f, v]) => (v == null ? [] : [[f, String(v)]])));
};

/** The template's columns plus "Reason", so the rows can be corrected and uploaded again. Text cells: IDs keep their zeros. */
export function buildRejectedList(rows: ReadonlyArray<{ cells: SpinListCells; reasons: string[] }>): Buffer {
  const ws = aoaToSheetSafe([[...COLUMNS.map((c) => c.header), 'Reason'], ...rows.map((r) => [...COLUMNS.map((c) => r.cells[c.field] ?? ''), r.reasons.join(' ')])]);
  rows.forEach((_, r) => COLUMNS.forEach((_c, c) => ((ws[XLSX.utils.encode_cell({ r: r + 1, c })] as XLSX.CellObject).z = '@')));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Outlets');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

/** Text without control characters, single-spaced. */
export const cleanText = (v: unknown): string =>
  (v == null ? '' : String(v))
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim();

/** Our own files put ' before = + - @ (common/xlsx.ts cellSafe). Taken off again when such a file comes back. */
export const unguarded = (s: string): string => s.replace(/^'(?=[=+\-@])/, '');

/**
 * The match key of an outlet ID, for BOTH sides: files, picks, choices and registered outlets. Case, hidden characters, and
 * outer or repeated spaces do not matter. Throws on a blank ID.
 */
export const outletIdKey = (code: string): string => idOutletKey(cleanText(code));

/** An ID of digits only, without leading zeros ("0045" and "45" → "45"); null for any other ID. */
export function bareDigits(code: string | null): string | null {
  const text = cleanText(code);
  return /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, '') : null;
}

/**
 * An ID cell. Excel may store 00123 as the number 123 with a format, so a number is read as it is SHOWN. Shortened
 * (1.2E+11), grouped (1,234) and decimal (123.00) displays of the same number are only layout: there the number counts.
 */
export function idCellText(cell: Pick<XLSX.CellObject, 'v' | 'w'> | undefined): string {
  const raw = cleanText(cell?.v);
  if (typeof cell?.v !== 'number') return raw;
  const seen = cleanText(cell.w);
  if (!seen || /^[+-]?[\d.,]+E[+-]?\d+$/i.test(seen)) return raw;
  if (/^\d+$/.test(seen)) return seen;
  return Number(seen.replace(/,/g, '')) === cell.v ? raw : seen;
}

/** "1,234.5" / 1234.5 → { whole: "1234", decimals: "5" }; null when it is not a plain number >= 0. */
function plainNumber(v: unknown): { whole: string; decimals: string } | null {
  if (typeof v === 'number' && !Number.isFinite(v)) return null;
  const s = typeof v === 'number' ? v.toFixed(6) : cleanText(v).replace(/[, ]/g, '');
  const m = /^(\d{1,15})(?:\.(\d*))?$/.exec(s);
  return m && { whole: m[1].replace(/^0+(?=\d)/, ''), decimals: (m[2] ?? '').replace(/0+$/, '') };
}

export function parseSpins(v: unknown): number | null {
  const n = plainNumber(v);
  return n && n.decimals === '' && isCount(Number(n.whole)) ? Number(n.whole) : null;
}

/** "12.5" cases → "12.50"; null when it does not fit. */
export function parseCases(v: unknown): string | null {
  const n = plainNumber(v);
  return n && n.decimals.length <= 2 && n.whole.length <= 10 ? `${n.whole}.${n.decimals.padEnd(2, '0')}` : null;
}

/** Percent → basis points. `shown` is the text Excel displays: a cell formatted as % stores 50% as 0.5. */
export function parseChance(v: unknown, shown?: string): number | null {
  const percentCell = typeof v === 'number' && /%\s*$/.test(shown ?? '');
  const n = plainNumber(percentCell ? v * 100 : typeof v === 'number' ? v : cleanText(v).replace(/%$/, ''));
  if (!n || n.decimals.length > 2 || n.whole.length > 4) return null;
  return Number(n.whole) * 100 + Number(n.decimals.padEnd(2, '0'));
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseSpinListFile(buf: Buffer): ParsedSpinList {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const bad = (fileError: string): ParsedSpinList => ({ fileError, rowsInFile: 0, blankRows: 0, ignoredColumns: [], rows: [], unusable: [], sha256 });

  let sheet: XLSX.WorkSheet | undefined;
  try {
    const wb = XLSX.read(buf, { type: 'buffer', sheetRows: SPIN_LIST_MAX_ROWS + 2 });
    sheet = wb.Sheets[wb.SheetNames.includes('Outlets') ? 'Outlets' : wb.SheetNames[0]];
  } catch {
    return bad('The file could not be read. Upload the Excel template.');
  }
  if (!sheet?.['!ref']) return bad('The file is empty. Use the template.');
  const range = XLSX.utils.decode_range(sheet['!ref']);
  const at = (r: number, c: number) => (c < 0 ? undefined : (sheet[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined));

  const col = Object.fromEntries(COLUMNS.map((c) => [c.field, -1])) as Record<Field, number>;
  const ignoredColumns: string[] = [];
  for (let c = range.s.c; c <= range.e.c; c++) {
    const header = cleanText(at(range.s.r, c)?.v);
    if (!header) continue;
    const h = normaliseHeader(header);
    const known = COLUMNS.find((x) => col[x.field] < 0 && (normaliseHeader(x.header) === h || x.aliases.includes(h)));
    if (known) col[known.field] = c;
    else ignoredColumns.push(header.slice(0, 60));
  }
  if (col.mobile < 0) return bad('The file has no "Mobile" column. Use the template.');
  const rowsInFile = range.e.r - range.s.r;
  if (rowsInFile < 1) return bad('The file has no outlets.');
  if (rowsInFile > SPIN_LIST_MAX_ROWS) return bad(`The file has more than ${SPIN_LIST_MAX_ROWS} rows. Split it into smaller files.`);

  const rows: SpinListRow[] = [];
  const unusable: UnusableListRow[] = [];
  let blankRows = 0;
  for (let r = range.s.r + 1; r <= range.e.r; r++) {
    let blank = true;
    for (let c = range.s.c; c <= range.e.c && blank; c++) blank = cleanText(at(r, c)?.v) === '';
    if (blank) {
      blankRows++;
      continue;
    }
    const reasons: string[] = [];
    const raw = (f: Field): unknown => {
      const v = at(r, col[f])?.v;
      return typeof v === 'string' ? unguarded(cleanText(v)) : v;
    };
    const idText = (f: Field): string => unguarded(idCellText(at(r, col[f])));
    const text = (f: Field, max: number, s = cleanText(raw(f))): string | null => {
      if (s.length > max) reasons.push(`${COLUMNS.find((c) => c.field === f)!.header} is longer than ${max} characters.`);
      return s ? s.slice(0, max) : null;
    };
    /** Blank → null; not readable → null and a reason. */
    const value = <T>(f: Field, read: (v: unknown) => T | null, wanted: string): T | null => {
      if (cleanText(raw(f)) === '') return null;
      const v = read(raw(f));
      if (v == null) reasons.push(`${COLUMNS.find((c) => c.field === f)!.header} "${cleanText(raw(f)).slice(0, 40)}" ${wanted}.`);
      return v;
    };

    const typedCells = (): SpinListCells => {
      const cells: SpinListCells = {};
      for (const { field: f } of COLUMNS) {
        const shown = cleanText(at(r, col[f])?.w);
        const typed = f === 'outletCode' || f === 'employeeCode' ? idText(f) : f === 'winChance' && shown.endsWith('%') ? shown : cleanText(raw(f));
        if (typed) cells[f] = typed.slice(0, 300);
      }
      return cells;
    };
    const mobile = normaliseSpinMobile(raw('mobile'));
    if ('error' in mobile) reasons.push(`${mobile.error}.`);
    const row = {
      rowNumber: r + 1,
      outletCode: text('outletCode', OUTLET_CODE_MAX, idText('outletCode')),
      name: text('name', 200),
      tier: text('tier', 60),
      zone: text('zone', 100),
      spins: value('spins', parseSpins, 'must be a whole number, 0 or more'),
      state: text('state', 100),
      cases: value('cases', parseCases, 'must be a number with at most 2 decimals'),
      email: value('email', (v) => (EMAIL.test(cleanText(v)) && cleanText(v).length <= 200 ? cleanText(v) : null), 'is not a valid email address'),
      employeeCode: text('employeeCode', 64, idText('employeeCode')),
      winChance: value(
        'winChance',
        (v) => (cleanText(v).toUpperCase() === CHANCE_DEFAULT_WORD ? CHANCE_DEFAULT_WORD : parseChance(v, at(r, col.winChance)?.w)),
        `must be a percentage with at most 2 decimals, or ${CHANCE_DEFAULT_WORD}`,
      ),
      pickedOutletId: null,
    } satisfies Omit<SpinListRow, 'mobile'>;
    if ('mobile' in mobile && reasons.length === 0) rows.push({ ...row, mobile: mobile.mobile });
    else unusable.push({ rowNumber: row.rowNumber, outletCode: row.outletCode, name: row.name, mobile: 'mobile' in mobile ? mobile.mobile : null, reasons, cells: typedCells() });
  }
  if (rows.length + unusable.length === 0) return bad('The file has no outlets.');
  return { fileError: null, rowsInFile, blankRows, ignoredColumns, rows, unusable, sha256 };
}
