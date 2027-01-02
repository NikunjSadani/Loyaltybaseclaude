import * as XLSX from 'xlsx';
import { buildRejectedList, buildSpinListTemplate, cellsOfRow, parseCases, parseChance, parseSpinListFile, parseSpins, SPIN_LIST_MAX_ROWS } from './spin-list.parse';

const HEAD = ['Mobile', 'Outlet name', 'Tier', 'Zone', 'Spins', 'Outlet ID', 'Win chance (%)', 'Email', 'Cases purchased'];
function book(rows: unknown[][]): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

describe('reading a file', () => {
  it('reads good rows, keeps every bad row with all its reasons, and counts blank rows', () => {
    const p = parseSpinListFile(
      book([
        [...HEAD, 'Remarks'],
        ['+91 98765 43210', ' A  B ', 'Gold', 'North', 3, 'x1', 12.5, 'a@b.in', '1,200.5'],
        [],
        ['123', 'C', 'Gold', 'North', 1.5, '', 101.234, 'nope', -1],
        [9876543211, 'D', '', '', '', 1001, 'default', '', ''],
      ]),
    );
    expect(p).toMatchObject({ fileError: null, rowsInFile: 4, blankRows: 1, ignoredColumns: ['Remarks'] });
    expect(p.rows).toEqual([
      expect.objectContaining({ rowNumber: 2, mobile: '9876543210', name: 'A B', spins: 3, outletCode: 'x1', winChance: 1250, email: 'a@b.in', cases: '1200.50' }),
      expect.objectContaining({ rowNumber: 5, mobile: '9876543211', tier: null, zone: null, spins: null, outletCode: '1001', winChance: 'DEFAULT', cases: null }),
    ]);
    expect(p.unusable).toEqual([expect.objectContaining({ rowNumber: 4, mobile: null, name: 'C' })]);
    expect(p.unusable[0].reasons).toHaveLength(5);
  });

  it('rejected rows go back into a file as typed, formulas defused, and read the same when uploaded again', () => {
    const typed = [['12', '=1+1', 'Gold', 'North', 'x', '0045', 12.5, '-a@b.in', '1,200.5']];
    const first = parseSpinListFile(book([HEAD, ...typed])).unusable[0];
    expect(first.cells).toMatchObject({ mobile: '12', name: '=1+1', spins: 'x', outletCode: '0045', winChance: '12.5', cases: '1,200.5' });
    const buf = buildRejectedList([{ cells: first.cells!, reasons: first.reasons }]);
    const ws = XLSX.read(buf, { cellFormula: true }).Sheets.Outlets;
    expect([ws.B2.v, ws.B2.f, ws.F2.v]).toEqual(["'=1+1", undefined, '0045']);
    const again = parseSpinListFile(buf);
    expect(again).toMatchObject({ ignoredColumns: ['Reason'], unusable: [{ cells: first.cells, reasons: first.reasons }] });
    const [row] = parseSpinListFile(book([HEAD, ['9876543210', 'A', 'Gold', 'North', 3, '007', 0.25, 'a@b.in', 2]])).rows;
    expect(parseSpinListFile(buildRejectedList([{ cells: cellsOfRow(row), reasons: [] }])).rows).toEqual([row]);
  });

  it('refuses a whole file with a clear reason', () => {
    expect(parseSpinListFile(book([['Name'], ['x']])).fileError).toMatch(/"Mobile" column/);
    expect(parseSpinListFile(book([HEAD])).fileError).toMatch(/no outlets/);
    const big = Array.from({ length: SPIN_LIST_MAX_ROWS + 1 }, () => ['9876543210']);
    expect(parseSpinListFile(book([['Mobile'], ...big])).fileError).toMatch(/more than 10000 rows/);
  });

  it('the template holds no example in its data sheet and lists the usable tier + zone pairs', () => {
    const buf = buildSpinListTemplate([{ tier: 'Gold', zone: 'North' }]);
    expect(parseSpinListFile(buf).fileError).toMatch(/no outlets/);
    const help = XLSX.utils.sheet_to_json<string[]>(XLSX.read(buf).Sheets['How to fill'], { header: 1 });
    expect(help).toContainEqual(['Gold', 'North']);
  });

  it('an ID cell that holds a number is read as Excel shows it, so leading zeros stay', () => {
    const ids: [number, string | undefined, string][] = [
      [123, '00000', '00123'], [1234567, '#,##0', '1234567'], [123, '0.00', '123'], [123456789012, undefined, '123456789012'], [42, '\"OUT\"000', 'OUT042'], [1001, undefined, '1001'],
    ];
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([['Mobile', 'Outlet ID', 'Employee code'], ...ids.map(([v], i) => [String(9876543210 + i), v, v])]);
    ids.forEach(([, z], i) => { if (z) for (const c of ['B', 'C']) (ws[`${c}${i + 2}`] as XLSX.CellObject).z = z; });
    XLSX.utils.book_append_sheet(wb, ws, 'Outlets');
    const p = parseSpinListFile(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer);
    expect(p.rows.map((r) => r.outletCode)).toEqual(ids.map(([, , shown]) => shown));
    expect(p.rows.map((r) => r.employeeCode)).toEqual(ids.map(([, , shown]) => shown));
  });

  it('numbers: 0 is a real 0, a percent cell is read as shown, too many decimals are refused', () => {
    expect([parseChance(0), parseChance('0%'), parseChance(0.5), parseChance(0.5, '50%'), parseChance('100'), parseChance(12.345), parseChance('')]).toEqual([0, 0, 50, 5000, 10000, null, null]);
    expect([parseSpins(0), parseSpins('1,000'), parseSpins(1.5), parseSpins('-1'), parseSpins('1e3')]).toEqual([0, 1000, null, null, null]);
    expect([parseCases(5), parseCases('5.5'), parseCases(0.1 + 0.2), parseCases('5.555')]).toEqual(['5.00', '5.50', '0.30', null]);
  });
});
