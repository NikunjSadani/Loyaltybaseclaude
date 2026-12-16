/**
 * WP-W2 — scratch outlet-list parser (pure): template, outlet-ID format (OQ-8), mobile normalisation (M4),
 * case-insensitive keys + in-file duplicates (D5), every rejected row listed with its reason (owner: loud).
 */
import * as XLSX from 'xlsx';
import {
  buildScratchOutletTemplate,
  checkOutletIdFormat,
  compileOutletIdFormat,
  maskMobile,
  outletCodeKeyOf,
  parseScratchOutletFile,
  SCRATCH_OUTLET_MAX_ROWS,
  SCRATCH_OUTLET_TEMPLATE_HEADERS,
} from './scratch-outlets.parse';

const NO_FORMAT = compileOutletIdFormat({ outletIdPattern: null, outletIdMinLen: null, outletIdMaxLen: null });

function xlsx(rows: unknown[][]): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Outlets');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

describe('outletCodeKeyOf (D5)', () => {
  it('upper-cases and trims, same rule as the off-portal register', () => {
    expect(outletCodeKeyOf('  abc12 ')).toBe('ABC12');
  });
});

describe('maskMobile', () => {
  it('shows only the last 4 digits', () => {
    expect(maskMobile('9876543210')).toBe('••••3210');
    expect(maskMobile(null)).toBeNull();
  });
});

describe('outlet-ID format (OQ-8)', () => {
  it('passes everything when the campaign sets no format', () => {
    expect(checkOutletIdFormat('anything-goes', NO_FORMAT)).toBeNull();
  });

  it('checks length bounds before the pattern', () => {
    const f = compileOutletIdFormat({ outletIdPattern: '\\d{5,10}', outletIdMinLen: 6, outletIdMaxLen: 8 });
    expect(checkOutletIdFormat('12345', f)).toMatch(/at least 6/);
    expect(checkOutletIdFormat('123456789', f)).toMatch(/at most 8/);
    expect(checkOutletIdFormat('123456', f)).toBeNull();
  });

  it('anchors the stored pattern (no partial match)', () => {
    const f = compileOutletIdFormat({ outletIdPattern: '\\d{5,10}', outletIdMinLen: null, outletIdMaxLen: null });
    expect(checkOutletIdFormat('12345', f)).toBeNull();
    expect(checkOutletIdFormat('X12345', f)).toMatch(/format/);
    expect(checkOutletIdFormat('12345X', f)).toMatch(/format/);
  });

  it('the hint is human (F-c): words for a simple pattern, the stored sample IDs otherwise — never the regex', () => {
    expect(compileOutletIdFormat({ outletIdPattern: '\\d{5,10}', outletIdMinLen: null, outletIdMaxLen: null }).hint).toBe('5–10 digits');
    expect(compileOutletIdFormat({ outletIdPattern: '\\d{5,10}', outletIdMinLen: 6, outletIdMaxLen: 8 }).hint).toBe('6–8 digits');
    const odd = compileOutletIdFormat({
      outletIdPattern: '(AB|CD)\\d{4}',
      outletIdMinLen: null,
      outletIdMaxLen: null,
      settings: { outletIdSamples: ['AB1234', 'CD9876'] },
    });
    expect(odd.hint).toBe('e.g. AB1234, CD9876');
    expect(checkOutletIdFormat('XY1234', odd)).toContain('(e.g. AB1234, CD9876)');
    expect(NO_FORMAT.hint).toBeNull();
  });

  it('refuses an unusable stored pattern instead of passing every row', () => {
    expect(() => compileOutletIdFormat({ outletIdPattern: '([a-z', outletIdMinLen: null, outletIdMaxLen: null })).toThrow(/format/);
  });
});

describe('buildScratchOutletTemplate', () => {
  it('has the template headers and a how-to sheet with the campaign format', () => {
    const buf = buildScratchOutletTemplate({ outletIdPattern: '\\d{5,10}', outletIdMinLen: null, outletIdMaxLen: null });
    const wb = XLSX.read(buf, { type: 'buffer' });
    const first = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]], { header: 1 });
    expect(first[0]).toEqual([...SCRATCH_OUTLET_TEMPLATE_HEADERS]);
    const help = JSON.stringify(XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[1]], { header: 1 }));
    expect(help).toContain('Format for this campaign: 5–10 digits.');
    expect(help).not.toContain('\\\\d'); // never the raw pattern (F-c)
  });
});

describe('parseScratchOutletFile', () => {
  it('parses valid rows, normalises mobile (M4), keeps zone + extra columns', () => {
    const p = parseScratchOutletFile(
      xlsx([
        ['Outlet ID', 'Outlet name', 'Mobile', 'Zone', 'Beat'],
        ['abc12', 'Sharma Stores', '+91 98765 43210', 'North', 'B1'],
        ['XYZ9', '', 9123456789, '', ''],
      ]),
      NO_FORMAT,
    );
    expect(p.fileError).toBeNull();
    expect(p.rejected).toEqual([]);
    expect(p.rows).toHaveLength(2);
    expect(p.rows[0]).toMatchObject({
      rowNumber: 2,
      outletCode: 'abc12',
      outletCodeKey: 'ABC12',
      name: 'Sharma Stores',
      mobile: '9876543210',
      zone: 'North',
      extra: { Beat: 'B1' },
    });
    expect(p.rows[1]).toMatchObject({ outletCodeKey: 'XYZ9', name: null, mobile: '9123456789', zone: null, extra: null });
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects (never drops) a row with an unparseable mobile, a missing ID, or a format mismatch — each with a reason', () => {
    const fmt = compileOutletIdFormat({ outletIdPattern: '\\d{5,10}', outletIdMinLen: null, outletIdMaxLen: null });
    const p = parseScratchOutletFile(
      xlsx([
        ['Outlet ID', 'Outlet name', 'Mobile'],
        ['12345', 'Good', '9876543210'],
        ['12346', 'Bad mobile', '12345'],
        ['', 'No id', ''],
        ['AB123', 'Bad format', ''],
      ]),
      fmt,
    );
    expect(p.rows.map((r) => r.outletCode)).toEqual(['12345']);
    expect(p.rejected).toHaveLength(3);
    expect(p.rejected[0]).toMatchObject({ rowNumber: 3, outletCode: '12346' });
    expect(p.rejected[0].reasons.join(' ')).toMatch(/mobile/i);
    expect(p.rejected[1].reasons.join(' ')).toMatch(/Outlet ID is required/);
    expect(p.rejected[2].reasons.join(' ')).toMatch(/format/);
  });

  it('rejects EVERY row of an outlet ID repeated in the file, ignoring case (D5)', () => {
    const p = parseScratchOutletFile(
      xlsx([
        ['Outlet ID', 'Outlet name'],
        ['abc1', 'One'],
        ['ok1', 'Fine'],
        ['ABC1 ', 'Two'],
      ]),
      NO_FORMAT,
    );
    expect(p.rows.map((r) => r.outletCodeKey)).toEqual(['OK1']);
    expect(p.rejected.map((r) => r.rowNumber)).toEqual([2, 4]);
    expect(p.rejected[0].reasons[0]).toMatch(/rows 2, 4/);
  });

  it('counts blank rows without listing them', () => {
    const p = parseScratchOutletFile(xlsx([['Outlet ID'], ['A1'], ['', ''], ['A2']]), NO_FORMAT);
    expect(p.rows).toHaveLength(2);
    expect(p.blankRows).toBe(1);
    expect(p.rowsInFile).toBe(3);
  });

  it('whole-file errors: no Outlet ID column, no rows, unreadable, too many rows', () => {
    expect(parseScratchOutletFile(xlsx([['Name'], ['x']]), NO_FORMAT).fileError).toMatch(/Outlet ID/);
    expect(parseScratchOutletFile(xlsx([['Outlet ID']]), NO_FORMAT).fileError).toMatch(/no data rows/);
    expect(parseScratchOutletFile(Buffer.from('not a spreadsheet'), NO_FORMAT).fileError).toBeTruthy();
    const many: unknown[][] = [['Outlet ID']];
    for (let i = 0; i <= SCRATCH_OUTLET_MAX_ROWS; i++) many.push([`O${i}`]);
    expect(parseScratchOutletFile(xlsx(many), NO_FORMAT).fileError).toMatch(/more than 20000 rows — the limit/);
  });

  it('zip-bomb guard: a huge sheet is read only up to limit + 1 data rows (sheetRows)', () => {
    const many: unknown[][] = [['Outlet ID']];
    for (let i = 0; i < SCRATCH_OUTLET_MAX_ROWS + 500; i++) many.push([`O${i}`]);
    const p = parseScratchOutletFile(xlsx(many), NO_FORMAT);
    expect(p.fileError).toMatch(/more than/);
    expect(p.rowsInFile).toBe(SCRATCH_OUTLET_MAX_ROWS + 1); // stopped reading there
    const ok: unknown[][] = [['Outlet ID']];
    for (let i = 0; i < SCRATCH_OUTLET_MAX_ROWS; i++) ok.push([`O${i}`]);
    const q = parseScratchOutletFile(xlsx(ok), NO_FORMAT);
    expect(q.fileError).toBeNull();
    expect(q.rows).toHaveLength(SCRATCH_OUTLET_MAX_ROWS); // exactly the limit still passes
  });

  it('outlet names follow the rep-typed name rule (letters, digits, spaces and . , & apostrophe - /; max 60; no URL; no 6+ digit run)', () => {
    const p = parseScratchOutletFile(
      xlsx([
        ['Outlet ID', 'Outlet name'],
        ['N1', "Sharma & Sons Kirana-Store, No. 12/B"],
        ['N2', 'Win cash at bit.ly/x'],
        ['N3', 'Call 98765 43210 now'],
        ['N4', 'Shop <script>'],
        ['N5', 'n'.repeat(61)],
        ['N6', 'www shop'],
        ['N7', 'शर्मा स्टोर्स'],
        ['N8', '  Ravi    Stores  '],
        ['N9', ''],
      ]),
      NO_FORMAT,
    );
    expect(p.rows.map((r) => [r.outletCode, r.name])).toEqual([
      ['N1', "Sharma & Sons Kirana-Store, No. 12/B"],
      ['N7', 'शर्मा स्टोर्स'],
      ['N8', 'Ravi Stores'], // spaces collapsed, as for a rep-typed name
      ['N9', null],
    ]);
    const why = Object.fromEntries(p.rejected.map((r) => [r.outletCode, r.reasons.join(' ')]));
    expect(why.N2).toMatch(/link or web address/);
    expect(why.N3).toMatch(/6 or more digits/);
    expect(why.N4).toMatch(/only letters, numbers/);
    expect(why.N5).toMatch(/longer than 60/);
    expect(why.N6).toMatch(/link or web address/);
    expect(p.rejected.every((r) => r.reasons[0].startsWith('Outlet name'))).toBe(true);
  });

  it('rejects over-long names / IDs', () => {
    const p = parseScratchOutletFile(xlsx([['Outlet ID', 'Outlet name'], ['X'.repeat(41), 'n'], ['Y1', 'n'.repeat(201)]]), NO_FORMAT);
    expect(p.rows).toHaveLength(0);
    expect(p.rejected[0].reasons.join()).toMatch(/40 characters/);
    expect(p.rejected[1].reasons.join()).toMatch(/60 characters/);
  });
});

describe('"Outlet beats + ISR mapping" columns (switch on only — owner 2026-12-07)', () => {
  const file = () =>
    xlsx([
      ['Outlet ID', 'Outlet name', 'Beat ID', 'Beat Name', 'ISR ID', 'New outlet ref'],
      ['A1', 'Sharma', 101, 'Andheri Mon', 'isr0042', ''],
      ['A2', '', '', '', 'none', ''],
      ['A3', '', '', '', '', 'clxyz12345abcdefghij'],
    ]);

  it('switch OFF: the columns stay plain reference columns, exactly as before', () => {
    const p = parseScratchOutletFile(file(), NO_FORMAT);
    expect(p.rows[0]).not.toHaveProperty('isr');
    expect(p.rows[0]).not.toHaveProperty('beatId');
    expect(p.rows[0].extra).toEqual({ 'Beat ID': '101', 'Beat Name': 'Andheri Mon', 'ISR ID': 'isr0042' });
  });

  it('switch ON: beat ID (numeric cell kept as typed), beat name, ISR set / NONE = clear / blank = keep, new outlet ref', () => {
    const p = parseScratchOutletFile(file(), NO_FORMAT, { mapping: true });
    expect(p.rejected).toEqual([]);
    expect(p.rows[0]).toMatchObject({ beatId: '101', beatName: 'Andheri Mon', isr: { kind: 'set', code: 'isr0042' }, newOutletRef: null, extra: null });
    expect(p.rows[1]).toMatchObject({ beatId: null, beatName: null, isr: { kind: 'clear' } });
    expect(p.rows[2]).toMatchObject({ isr: { kind: 'keep' }, newOutletRef: 'clxyz12345abcdefghij' });
  });

  it('rejects over-long beat / ISR values, a malformed ref, and a ref repeated in the file (every row of it)', () => {
    const p = parseScratchOutletFile(
      xlsx([
        ['Outlet ID', 'Beat ID', 'Beat Name', 'ISR ID', 'New outlet ref'],
        ['B1', 'x'.repeat(101), '', '', ''],
        ['B2', '', 'y'.repeat(101), '', ''],
        ['B3', '', '', 'z'.repeat(41), ''],
        ['B4', '', '', '', 'not a ref!'],
        ['B5', '', '', '', 'clref0000000001'],
        ['B6', '', '', '', 'clref0000000001'],
      ]),
      NO_FORMAT,
      { mapping: true },
    );
    expect(p.rows).toEqual([]);
    const why = Object.fromEntries(p.rejected.map((r) => [r.outletCode, r.reasons.join(' ')]));
    expect(why.B1).toMatch(/Beat ID is longer than 100/);
    expect(why.B2).toMatch(/Beat Name is longer than 100/);
    expect(why.B3).toMatch(/ISR ID is longer than 40/);
    expect(why.B4).toMatch(/not a ref from the outlet list/);
    expect(why.B5).toMatch(/rows 6, 7/);
    expect(why.B6).toMatch(/one new outlet gets one Outlet ID/);
  });

  it('template: the 4 extra columns + help only when ON', () => {
    const headers = (buf: Buffer) => (XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(buf).Sheets.Outlets, { header: 1 })[0] as string[]);
    expect(headers(buildScratchOutletTemplate({ outletIdPattern: null, outletIdMinLen: null, outletIdMaxLen: null }))).toEqual([...SCRATCH_OUTLET_TEMPLATE_HEADERS]);
    const on = buildScratchOutletTemplate({ outletIdPattern: null, outletIdMinLen: null, outletIdMaxLen: null }, { mapping: true });
    expect(headers(on)).toEqual([...SCRATCH_OUTLET_TEMPLATE_HEADERS, 'Beat ID', 'Beat Name', 'ISR ID', 'New outlet ref']);
    const help = XLSX.utils.sheet_to_json<string[]>(XLSX.read(on).Sheets['How to fill'], { header: 1 }).map((r) => r[0]);
    expect(help).toEqual(expect.arrayContaining(['Beat ID', 'Beat Name', 'ISR ID', 'New outlet ref']));
  });
});

describe('NOID- is never an Outlet ID (re-audit N7, mapping switch only)', () => {
  it('ON: rejected with the reason; OFF: unchanged', () => {
    const f = () => xlsx([['Outlet ID'], ['NOID-clabc123']]);
    expect(parseScratchOutletFile(f(), NO_FORMAT, { mapping: true }).rejected[0].reasons.join()).toMatch(/internal reference of a new outlet/);
    expect(parseScratchOutletFile(f(), NO_FORMAT).rows).toHaveLength(1);
  });
});

describe('"Outlet name is free text" (owner 2026-12-16, Pladis — opts.freeName)', () => {
  const NAMES = ['Sharma (Main) #2 @Gate+1', 'Shop 9876543210', 'bestdeals.in', 'शर्मा किराना 😀', '=HYPERLINK("x") Stores'];
  const file = () => xlsx([['Outlet ID', 'Outlet name'], ...NAMES.map((n, i) => [`A${i + 1}`, n]), ['A9', 'Line\nbreak\tand\u200Bzero-width'], ['A10', 'x'.repeat(101)]]);

  it('switch OFF (default): the strict rule, exactly as before — every free-only name is rejected with its reason', () => {
    const p = parseScratchOutletFile(file(), NO_FORMAT);
    expect(p.rows.map((r) => r.outletCode)).toEqual([]);
    expect(p.rejected).toHaveLength(NAMES.length + 2);
    for (const r of p.rejected) expect(r.reasons.join(' ')).toMatch(/^Outlet name "/);
  });

  it('switch ON: any characters kept; line breaks / tabs / zero-width cleaned; 101 characters rejected with a clear reason', () => {
    const p = parseScratchOutletFile(file(), NO_FORMAT, { freeName: true });
    expect(p.rows.map((r) => r.name)).toEqual([...NAMES, 'Line break andzero-width']);
    expect(p.rejected).toHaveLength(1);
    expect(p.rejected[0]).toMatchObject({ rowNumber: 8, outletCode: 'A10' });
    expect(p.rejected[0].reasons.join(' ')).toMatch(/longer than 100 characters/);
  });

  it('template help text describes the rule THIS client gets', () => {
    const help = (opts: { freeName?: boolean }) =>
      XLSX.utils
        .sheet_to_json<string[]>(XLSX.read(buildScratchOutletTemplate({ outletIdPattern: null, outletIdMinLen: null, outletIdMaxLen: null }, opts)).Sheets['How to fill'], { header: 1 })
        .find((r) => r[0] === 'Outlet name')![2];
    expect(help({})).toMatch(/Up to 60 characters: letters, numbers, spaces and \. , & ' - \/ only/);
    expect(help({ freeName: true })).toMatch(/Up to 100 characters — any letters, numbers or symbols\. Line breaks and tabs become a space/);
    expect(help({ freeName: true })).not.toMatch(/web address|6\+ digits/);
  });
});
