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
