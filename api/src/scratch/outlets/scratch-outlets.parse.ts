/**
 * Scratch cards — outlet-list upload, the PURE half (WP-W2; SCRATCH-CARD-MODULE-DESIGN.md §2.3 ScratchOutlet, §5.1).
 * Template, outlet-ID format check (OQ-8), file parsing + per-row validation (no DB).
 *
 *  - Outlet ID matching ignores case (D5): key = upper(trim(code)) — the same rule as the off-portal register.
 *  - Mobile (M4) is normalised to bare 10 digits with the register's `parsePhoneCell` rules; an unparseable mobile
 *    REJECTS the row with its reason (never silently dropped or blanked).
 *  - Every rejected row is returned with all its reasons (owner rule: loud, never log-only). Blank rows are counted.
 *  - An outlet ID repeated in the file (ignoring case) rejects EVERY row of that ID — we can't know which is right.
 *
 * PII: nothing here logs.
 */
import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import { aoaToSheetSafe } from '../../common/xlsx';
import { normaliseHeader, outletKeyOf, parsePhoneCell } from '../../off-portal-payments/off-portal-payments.parse';
import { describeOutletIdFormat, outletIdSamplesOf } from '../setup/outlet-id-format';
import { checkOutletName, cleanFreeText, FREE_OUTLET_NAME_MAX_CHARS, OUTLET_NAME_MAX_CHARS as REDEEM_OUTLET_NAME_MAX_CHARS } from '../redeem/redeem.rules';
import { BEAT_MAX_CHARS, ISR_CLEAR_TOKEN } from './outlet-mapping';

export const SCRATCH_OUTLET_TEMPLATE_HEADERS = ['Outlet ID', 'Outlet name', 'Mobile', 'Zone'] as const;
/** Extra template columns when the client's "Outlet beats + ISR mapping" switch is ON (owner 2026-12-07, Pladis). */
export const SCRATCH_OUTLET_MAPPING_HEADERS = ['Beat ID', 'Beat Name', 'ISR ID', 'New outlet ref'] as const;

/** Rows per file. */
export const SCRATCH_OUTLET_MAX_ROWS = 20_000;
/** Hard ceiling on an outlet ID even when the campaign sets no format (the format's own max is ≤ 40). */
export const OUTLET_ID_MAX_CHARS = 40;
/**
 * Outlet names in the upload follow the SAME rule as a rep-typed name (security audit 2026-11-30 — the name is shown
 * on the outlet's own page): letters, digits, spaces and . , & ' - /, at most 60 characters, no web address, no run
 * of 6+ digits. One rule, imported from redeem (`checkOutletName`), so the two can never drift. A client with the
 * "Outlet name is free text" switch ON (owner 2026-12-16, Pladis — `opts.freeName`) gets the free rule instead (any
 * characters, line breaks / invisible characters removed, ≤ 100) — the same `checkOutletName` call.
 */
export const OUTLET_NAME_MAX_CHARS = REDEEM_OUTLET_NAME_MAX_CHARS;
export const ZONE_MAX_CHARS = 100;
/** Extra (reference) columns kept per row. */
const EXTRA_MAX_COLUMNS = 20;
const EXTRA_MAX_CHARS = 200;

type BaseField = 'outletCode' | 'name' | 'mobile' | 'zone';
type MappingField = 'beatId' | 'beatName' | 'isrCode' | 'newOutletRef';
type Field = BaseField | MappingField;
const BASE_ALIASES: Record<BaseField, string[]> = {
  outletCode: ['outlet id', 'outlet code', 'outletid', 'outlet', 'retailer id', 'retailer code', 'customer code'],
  name: ['outlet name', 'name', 'retailer name', 'shop name', 'store name'],
  mobile: ['mobile', 'phone', 'mobile number', 'phone number', 'mobile no', 'phone no', 'contact', 'contact number'],
  zone: ['zone', 'region'],
};
/** Read ONLY when the mapping switch is on — off, such columns stay plain reference columns exactly as before. */
const MAPPING_ALIASES: Record<MappingField, string[]> = {
  beatId: ['beat id', 'beat code', 'beatid'],
  beatName: ['beat name', 'beat', 'beatname'],
  isrCode: ['isr id', 'isr code', 'isr employee code', 'isr emp code', 'isr'],
  newOutletRef: ['new outlet ref', 'new outlet reference', 'outlet ref'],
};

/** Options of the upload parse / template. `mapping` = the client's "Outlet beats + ISR mapping" switch. */
export interface ScratchOutletParseOptions {
  mapping?: boolean;
  /** The client's "Outlet name is free text" switch (redeem.rules.ts `scratchFreeOutletNameOn`). Absent ⇒ the strict rule. */
  freeName?: boolean;
}

/** The template's "How to fill" text for the Outlet name column — the rule THIS client's switch applies. */
export function outletNameHelpText(freeName: boolean): string {
  return freeName
    ? `When given, reps see this name and cannot change it. Up to ${FREE_OUTLET_NAME_MAX_CHARS} characters — any letters, numbers or symbols. Line breaks and tabs become a space and extra spaces are removed. Blank → the rep may type a name.`
    : `When given, reps see this name and cannot change it. Up to ${OUTLET_NAME_MAX_CHARS} characters: letters, numbers, spaces and . , & ' - / only — no web address, no phone or account numbers (6+ digits in a row). Blank → the rep may type a name.`;
}

/** Upper-cased trimmed outlet code — THE case-insensitive key (D5). */
export const outletCodeKeyOf = (code: string): string => outletKeyOf(code);

/** '••••1234' — never a full mobile to anyone but the uploader's own preview. */
export const maskMobile = (m: string | null | undefined): string | null => (m ? `••••${m.slice(-4)}` : null);

// ── Outlet-ID format (OQ-8) ─────────────────────────────────────────────────────────────────────

export interface OutletIdFormatSource {
  outletIdPattern: string | null;
  outletIdMinLen: number | null;
  outletIdMaxLen: number | null;
  /** Campaign settings JSON — only `outletIdSamples` is read (examples for a pattern that can't be put in words). */
  settings?: unknown;
}

export interface OutletIdFormat {
  re: RegExp | null;
  min: number | null;
  max: number | null;
  /** Human hint, e.g. "6–8 digits" (describeOutletIdFormat — never the raw pattern). Null when no format is set. */
  hint: string | null;
}

/**
 * Compile the campaign's format. The pattern is stored WITHOUT anchors and applied as `^(?:…)$` (design §2.3).
 * A pattern that no longer compiles throws — the caller turns it into a whole-file error (never "skip the check").
 */
export function compileOutletIdFormat(src: OutletIdFormatSource): OutletIdFormat {
  let re: RegExp | null = null;
  const pattern = src.outletIdPattern?.trim() || null;
  if (pattern) {
    try {
      re = new RegExp(`^(?:${pattern})$`);
    } catch {
      throw new Error("The campaign's outlet-ID format can't be used (the pattern is not valid). Fix it in the campaign settings first.");
    }
  }
  const min = src.outletIdMinLen ?? null;
  const max = src.outletIdMaxLen ?? null;
  // One human description for every screen (F-c) — never the raw pattern; null when no format is set.
  const hint =
    pattern || min != null || max != null
      ? describeOutletIdFormat({ pattern, minLen: min, maxLen: max, samples: outletIdSamplesOf(src.settings) })
      : null;
  return { re, min, max, hint };
}

/** null = OK; else the reason. Length bounds are checked before the pattern (design §2.3). */
export function checkOutletIdFormat(code: string, f: OutletIdFormat): string | null {
  const c = code.trim();
  if (f.min != null && c.length < f.min) return `Outlet ID "${c}" is shorter than the campaign format (at least ${f.min} characters)`;
  if (f.max != null && c.length > f.max) return `Outlet ID "${c}" is longer than the campaign format (at most ${f.max} characters)`;
  if (f.re && !f.re.test(c)) return `Outlet ID "${c}" does not match the campaign's outlet-ID format (${f.hint})`;
  return null;
}

// ── Template ────────────────────────────────────────────────────────────────────────────────────

export function buildScratchOutletTemplate(fmt: OutletIdFormatSource, opts: ScratchOutletParseOptions = {}): Buffer {
  let hint: string | null = null;
  try {
    hint = compileOutletIdFormat(fmt).hint;
  } catch {
    hint = `(the campaign's pattern ${fmt.outletIdPattern} is not valid — fix it in the campaign settings)`;
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    aoaToSheetSafe(
      opts.mapping
        ? [
            [...SCRATCH_OUTLET_TEMPLATE_HEADERS, ...SCRATCH_OUTLET_MAPPING_HEADERS],
            ['100234', 'Sharma Stores', '9876543210', 'North', 'B-101', 'Andheri East Mon', 'ISR0042', ''],
          ]
        : [[...SCRATCH_OUTLET_TEMPLATE_HEADERS], ['100234', 'Sharma Stores', '9876543210', 'North']],
    ),
    'Outlets',
  );
  const help = aoaToSheetSafe([
    ['Column', 'Required?', 'What to enter'],
    ['Outlet ID', 'Yes', `The outlet's ID. Upper / lower case does not matter (abc12 = ABC12). Each ID once per file.${hint ? ` Format for this campaign: ${hint}.` : ''}`],
    ['Outlet name', 'No', outletNameHelpText(opts.freeName === true)],
    ['Mobile', 'No', "10-digit mobile. When given, the outlet's OTP can ONLY go to this number. Blank on an existing outlet keeps its current mobile."],
    ['Zone', 'No', 'Reference only.'],
    ...(opts.mapping
      ? [
          ['Beat ID', 'No', `The beat's ID. Up to ${BEAT_MAX_CHARS} characters. Blank on an existing outlet keeps its current beat ID.`],
          ['Beat Name', 'No', `The beat's name. Up to ${BEAT_MAX_CHARS} characters. Reps see it when they search for the outlet. Blank keeps the current one.`],
          [
            'ISR ID',
            'No',
            `The employee code of the ISR (lowest-level sales rep) who looks after this outlet. Only that ISR or their managers can give this outlet cards. Blank on an existing outlet keeps its current ISR; type ${ISR_CLEAR_TOKEN} to remove the ISR (then anyone in the sales team can give it cards). The code must be an active ISR of this brand, or the row is not applied.`,
          ],
          [
            'New outlet ref',
            'No',
            'Only to give an outlet that a rep added WITHOUT an ID its real Outlet ID: copy the outlet\'s "New outlet ref" from the outlet list and fill its Outlet ID. Leave blank for every other row.',
          ],
        ]
      : []),
    ['Other columns', 'No', 'Kept as reference against the outlet (up to 20 columns).'],
    ['', '', 'Delete the example row before uploading. Blank cells on an outlet that is already in the list keep its current value.'],
  ]);
  XLSX.utils.book_append_sheet(wb, help, 'How to fill');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

// ── Parse ───────────────────────────────────────────────────────────────────────────────────────

export interface ParsedScratchOutletRow {
  rowNumber: number;
  outletCode: string;
  outletCodeKey: string;
  name: string | null;
  /** Bare 10 digits (M4) or null when the cell is blank. */
  mobile: string | null;
  zone: string | null;
  /** Other columns of the file, header → text. Null when none are filled. */
  extra: Record<string, string> | null;
  /** Mapping switch ON only (absent otherwise). Blank cell = null = keep the current value. */
  beatId?: string | null;
  beatName?: string | null;
  /** 'keep' (blank cell) · 'clear' (NONE) · the ISR employee code as typed. */
  isr?: { kind: 'keep' } | { kind: 'clear' } | { kind: 'set'; code: string };
  /** ScratchOutlet.id of a blank-ID (rep-added) outlet this row gives its Outlet ID to. */
  newOutletRef?: string | null;
}

export interface RejectedScratchOutletRow {
  rowNumber: number;
  outletCode: string;
  name: string;
  reasons: string[];
}

export interface ParsedScratchOutletFile {
  /** Whole-file problem — set ⇒ rows / rejected are empty. */
  fileError: string | null;
  rowsInFile: number;
  blankRows: number;
  rows: ParsedScratchOutletRow[];
  rejected: RejectedScratchOutletRow[];
  sha256: string;
}

const str = (v: unknown): string => (v == null ? '' : String(v)).replace(/ /g, ' ').trim();
/** An ID-like cell: a numeric cell (e.g. 100234) must not become "100234.0" or 1.00234e5. */
const cellText = (v: unknown): string => (typeof v === 'number' && Number.isInteger(v) ? String(v) : str(v));

export function parseScratchOutletFile(buf: Buffer, fmt: OutletIdFormat, opts: ScratchOutletParseOptions = {}): ParsedScratchOutletFile {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const empty = (fileError: string, rowsInFile = 0): ParsedScratchOutletFile => ({
    fileError,
    rowsInFile,
    blankRows: 0,
    rows: [],
    rejected: [],
    sha256,
  });
  let data: unknown[][];
  try {
    // sheetRows: never materialise more than header + limit + 1 rows (zip-bomb / huge-sheet guard — audit 2026-11-30).
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: false, sheetRows: SCRATCH_OUTLET_MAX_ROWS + 2 });
    const sheet = wb.SheetNames[0];
    if (!sheet) return empty('The file has no sheet.');
    data = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheet], { header: 1, defval: '', raw: true }) as unknown[][];
  } catch {
    return empty('The file could not be read — upload the .xlsx template.');
  }
  if (!data.length || (data[0] ?? []).every((c) => str(c) === '')) return empty('The file has no header row — use the template.');
  const header = (data[0] ?? []).map((h) => str(h));
  const norm = header.map((h) => normaliseHeader(h));
  const aliases: Partial<Record<Field, string[]>> = opts.mapping ? { ...BASE_ALIASES, ...MAPPING_ALIASES } : { ...BASE_ALIASES };
  const col = { beatId: -1, beatName: -1, isrCode: -1, newOutletRef: -1 } as Record<Field, number>;
  for (const f of Object.keys(aliases) as Field[]) col[f] = norm.findIndex((h) => h !== '' && aliases[f]!.includes(h));
  if (col.outletCode < 0) return empty('The file has no "Outlet ID" column — use the template. No rows were read.', Math.max(0, data.length - 1));
  if (data.length < 2) return empty('The file has no data rows.');
  if (data.length - 1 > SCRATCH_OUTLET_MAX_ROWS) {
    // Reading stops at limit + 1 data rows, so the true count is unknown beyond that — say "more than".
    return empty(`The file has more than ${SCRATCH_OUTLET_MAX_ROWS} rows — the limit is ${SCRATCH_OUTLET_MAX_ROWS} per upload. Split the file.`, data.length - 1);
  }
  const known = new Set(Object.values(col).filter((i) => i >= 0));
  const extraCols = header
    .map((h, i) => ({ h, i }))
    .filter(({ h, i }) => h !== '' && !known.has(i))
    .slice(0, EXTRA_MAX_COLUMNS);

  const candidates: ParsedScratchOutletRow[] = [];
  const rejected: RejectedScratchOutletRow[] = [];
  let blankRows = 0;
  const cell = (row: unknown[], f: Field): unknown => (col[f] >= 0 ? row[col[f]] : '');

  for (let i = 1; i < data.length; i++) {
    const row = (data[i] ?? []) as unknown[];
    const rowNumber = i + 1;
    if (row.every((c) => str(c) === '')) {
      blankRows++;
      continue;
    }
    const reasons: string[] = [];
    // A numeric ID cell (e.g. 100234) must not become "100234.0" or 1.00234e5.
    const rawCode = cell(row, 'outletCode');
    const outletCode = cellText(rawCode);
    const freeName = opts.freeName === true;
    // Free names: line breaks / invisible characters are removed before the name is shown back in a rejection reason.
    const rawName = freeName ? cleanFreeText(cell(row, 'name') == null ? '' : String(cell(row, 'name'))) : str(cell(row, 'name'));
    const checkedName = checkOutletName(rawName, { free: freeName });
    const name = 'name' in checkedName ? (checkedName.name ?? '') : rawName;
    const zone = str(cell(row, 'zone'));
    if (!outletCode) reasons.push('Outlet ID is required');
    else if (outletCode.length > OUTLET_ID_MAX_CHARS) reasons.push(`Outlet ID is longer than ${OUTLET_ID_MAX_CHARS} characters`);
    // Re-audit N7 (mapping switch): "NOID-…" is a new outlet's internal 194R reference, never an Outlet ID.
    else if (opts.mapping && /^NOID-/i.test(outletCode)) {
      reasons.push(`Outlet ID "${outletCode}" is an internal reference of a new outlet, not an Outlet ID — put the outlet's real ID here (and its ref in "New outlet ref").`);
    }
    else {
      const bad = checkOutletIdFormat(outletCode, fmt);
      if (bad) reasons.push(bad);
    }
    if ('error' in checkedName) reasons.push(`Outlet name "${freeName ? [...rawName].slice(0, 80).join('') : rawName.slice(0, 80)}": ${checkedName.error}`);
    if (zone.length > ZONE_MAX_CHARS) reasons.push(`Zone is longer than ${ZONE_MAX_CHARS} characters`);
    const phone = parsePhoneCell(cell(row, 'mobile'));
    if ('error' in phone) reasons.push(`Mobile "${str(cell(row, 'mobile'))}" is not a 10-digit mobile number`);
    // Mapping columns (switch ON only — col = -1 otherwise, so these are all blank).
    const beatId = cellText(cell(row, 'beatId'));
    const beatName = str(cell(row, 'beatName'));
    const isrRaw = cellText(cell(row, 'isrCode'));
    const newOutletRef = str(cell(row, 'newOutletRef'));
    if (beatId.length > BEAT_MAX_CHARS) reasons.push(`Beat ID is longer than ${BEAT_MAX_CHARS} characters`);
    if (beatName.length > BEAT_MAX_CHARS) reasons.push(`Beat Name is longer than ${BEAT_MAX_CHARS} characters`);
    if (isrRaw.length > OUTLET_ID_MAX_CHARS) reasons.push(`ISR ID is longer than ${OUTLET_ID_MAX_CHARS} characters`);
    if (newOutletRef && !/^[a-z0-9]{10,40}$/i.test(newOutletRef)) {
      reasons.push(`New outlet ref "${newOutletRef.slice(0, 50)}" is not a ref from the outlet list — copy it from the outlet list, or leave it blank`);
    }

    if (reasons.length || 'error' in phone) {
      rejected.push({ rowNumber, outletCode, name, reasons });
      continue;
    }
    let extra: Record<string, string> | null = null;
    for (const { h, i: ci } of extraCols) {
      const v = str(row[ci]).slice(0, EXTRA_MAX_CHARS);
      if (v) (extra ??= {})[h] = v;
    }
    const parsedRow: ParsedScratchOutletRow = {
      rowNumber,
      outletCode,
      outletCodeKey: outletCodeKeyOf(outletCode),
      name: name || null,
      mobile: phone.phone,
      zone: zone || null,
      extra,
    };
    if (opts.mapping) {
      parsedRow.beatId = beatId || null;
      parsedRow.beatName = beatName || null;
      parsedRow.isr = !isrRaw ? { kind: 'keep' } : isrRaw.toUpperCase() === ISR_CLEAR_TOKEN ? { kind: 'clear' } : { kind: 'set', code: isrRaw };
      parsedRow.newOutletRef = newOutletRef || null;
    }
    candidates.push(parsedRow);
  }

  // In-file duplicates (ignoring case): reject every row of that ID, each naming all its rows. Same for a repeated
  // "New outlet ref" (mapping switch on) — one blank-ID outlet can be given only one Outlet ID.
  const byKey = new Map<string, ParsedScratchOutletRow[]>();
  const byRef = new Map<string, ParsedScratchOutletRow[]>();
  for (const r of candidates) {
    byKey.set(r.outletCodeKey, [...(byKey.get(r.outletCodeKey) ?? []), r]);
    if (r.newOutletRef) byRef.set(r.newOutletRef, [...(byRef.get(r.newOutletRef) ?? []), r]);
  }
  const rows: ParsedScratchOutletRow[] = [];
  for (const r of candidates) {
    const same = byKey.get(r.outletCodeKey)!;
    const sameRef = r.newOutletRef ? byRef.get(r.newOutletRef)! : [r];
    if (same.length === 1 && sameRef.length === 1) {
      rows.push(r);
      continue;
    }
    const reasons: string[] = [];
    if (same.length > 1) {
      reasons.push(
        `Outlet ID "${r.outletCode}" appears more than once in the file (rows ${same.map((x) => x.rowNumber).join(', ')}; upper / lower case is ignored) — keep one row per outlet`,
      );
    }
    if (sameRef.length > 1) {
      reasons.push(`New outlet ref "${r.newOutletRef}" appears more than once in the file (rows ${sameRef.map((x) => x.rowNumber).join(', ')}) — one new outlet gets one Outlet ID`);
    }
    rejected.push({ rowNumber: r.rowNumber, outletCode: r.outletCode, name: r.name ?? '', reasons });
  }
  rejected.sort((a, b) => a.rowNumber - b.rowNumber);
  return { fileError: null, rowsInFile: data.length - 1, blankRows, rows, rejected, sha256 };
}
