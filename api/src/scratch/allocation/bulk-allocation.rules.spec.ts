import * as XLSX from 'xlsx';
import {
  BULK_ALLOC_MAX_ROWS,
  BULK_ALLOC_MAX_SHEET_ROWS,
  bulkRowKey,
  CHANGED_SINCE_PREVIEW,
  classifyBulkRows,
  clubTotals,
  fromStored,
  okEntries,
  okHash,
  parseBulkAllocationSheet,
  parseBulkRowKey,
  parseCardCount,
  planBulkRun,
  resolvePerson,
  shortageMessage,
  toStored,
  type ParsedBulkRow,
  type PeopleByKey,
} from './bulk-allocation.rules';

function xlsxBuf(rows: unknown[][], opts: { sheetName?: string; hiddenRows?: number[]; ref?: string; before?: { name: string; rows: unknown[][]; hidden?: boolean } } = {}): Buffer {
  const wb = XLSX.utils.book_new();
  if (opts.before) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(opts.before.rows), opts.before.name);
  const ws = XLSX.utils.aoa_to_sheet(rows);
  if (opts.hiddenRows) {
    const r: Array<{ hidden?: boolean } | undefined> = [];
    for (const i of opts.hiddenRows) r[i] = { hidden: true };
    ws['!rows'] = r as XLSX.RowInfo[];
  }
  if (opts.ref) ws['!ref'] = opts.ref;
  XLSX.utils.book_append_sheet(wb, ws, opts.sheetName ?? 'Allocations');
  if (opts.before?.hidden) wb.Workbook = { Sheets: [{ Hidden: 1 }, { Hidden: 0 }] } as XLSX.WBProps;
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
const HEAD = ['Employee ID', 'Employee name (optional)', 'Club', 'Number of cards'];

describe('parseBulkAllocationSheet', () => {
  it('reads the template headers, skips blank rows, row numbers are the sheet’s own, counts filled rows only', () => {
    const p = parseBulkAllocationSheet(xlsxBuf([HEAD, ['e1', 'Asha', 'Gold', 5], ['', '', '', ''], ['E2', '', 'silver', '3']]));
    expect(p.fileError).toBeNull();
    expect(p.rowsInFile).toBe(2);
    expect(p.blankRows).toBe(1);
    expect(p.rows.map((r) => [r.rowNumber, r.employeeCode, r.clubRaw, r.countRaw, r.hidden])).toEqual([
      [2, 'e1', 'Gold', '5', false],
      [4, 'E2', 'silver', '3', false],
    ]);
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a header that is not on row 1 keeps the real row numbers', () => {
    const p = parseBulkAllocationSheet(xlsxBuf([[], ['note: fill below'], [], HEAD, ['E1', '', 'Gold', 1]]));
    // first non-blank row is the note — no Employee ID column there ⇒ named refusal
    expect(p.fileError).toMatch(/"Employee ID"/);
    const q = parseBulkAllocationSheet(xlsxBuf([[], [], HEAD, ['E1', '', 'Gold', 1]]));
    expect(q.rows[0].rowNumber).toBe(4);
  });

  it('S5: hidden / filtered rows are flagged; a hidden sheet is skipped', () => {
    const p = parseBulkAllocationSheet(xlsxBuf([HEAD, ['E1', '', 'Gold', 1], ['E2', '', 'Gold', 1]], { hiddenRows: [2] }));
    expect(p.rows.map((r) => r.hidden)).toEqual([false, true]);
    const q = parseBulkAllocationSheet(xlsxBuf([HEAD, ['E1', '', 'Gold', 1]], { sheetName: 'Data', before: { name: 'Secret', rows: [HEAD, ['X', '', 'Gold', 9]], hidden: true } }));
    expect(q.rows.map((r) => r.employeeCode)).toEqual(['E1']);
  });

  it('S4: formatted empty rows do not count toward the cap; a sheet past the physical guard is refused, never cut', () => {
    const p = parseBulkAllocationSheet(xlsxBuf([HEAD, ['E1', '', 'Gold', 1]], { ref: 'A1:D3000' }));
    expect(p.fileError).toBeNull();
    expect(p.rowsInFile).toBe(1);
    const q = parseBulkAllocationSheet(xlsxBuf([HEAD, ['E1', '', 'Gold', 1]], { ref: `A1:D${BULK_ALLOC_MAX_SHEET_ROWS + 50}` }));
    expect(q.fileError).toMatch(/delete the rows below your data/);
  });

  it('names a missing column; refuses too many filled rows; refuses garbage', () => {
    expect(parseBulkAllocationSheet(xlsxBuf([['Employee ID', 'Club'], ['E1', 'Gold']])).fileError).toMatch(/"Number of cards"/);
    const many = [HEAD, ...Array.from({ length: BULK_ALLOC_MAX_ROWS + 1 }, (_, i) => [`E${i}`, '', 'Gold', 1])];
    expect(parseBulkAllocationSheet(xlsxBuf(many)).fileError).toMatch(/split it/);
    expect(parseBulkAllocationSheet(Buffer.from('not a spreadsheet at all')).fileError).toBeTruthy();
  });
});

describe('parseCardCount', () => {
  it.each([
    ['5', 5],
    [' 1,000 ', 1000],
    ['7.0', 7],
  ])('%s ⇒ %s', (raw, n) => expect(parseCardCount(raw)).toBe(n));
  it.each([[''], ['0'], ['-3'], ['2.5'], ['abc'], ['10001']])('%s ⇒ a reason', (raw) => expect(parseCardCount(raw)).toHaveProperty('error'));
});

const P = (id: string, code: string, name: string) => ({ id, employeeCode: code, name });
const people: PeopleByKey = new Map([
  ['E1', [P('u1', 'E1', 'Asha Rao')]],
  ['E2', [P('u2', 'E2', 'Bala')]],
  ['GONE', [P('u3', 'GONE', 'Left')]],
  ['OFF', [P('u4', 'OFF', 'Paused')]],
  // S6: exact "ab1" is REMOVED, "AB1" is live
  ['AB1', [P('u5', 'ab1', 'Old Ab'), P('u6', 'AB1', 'New Ab')]],
  // two case variants, neither exact for "Xy1"
  ['XY1', [P('u7', 'xy1', 'X'), P('u8', 'XY1', 'Y')]],
]);
const edges = [
  { id: 'top', reportingToId: null, deletedAt: null, isActive: true },
  { id: 'u1', reportingToId: 'top', deletedAt: null, isActive: true },
  { id: 'u2', reportingToId: 'u1', deletedAt: null, isActive: true },
  { id: 'u3', reportingToId: 'top', deletedAt: new Date(), isActive: true },
  { id: 'u4', reportingToId: 'top', deletedAt: null, isActive: false },
  { id: 'u5', reportingToId: 'top', deletedAt: new Date(), isActive: true },
  { id: 'u6', reportingToId: 'top', deletedAt: null, isActive: true },
  { id: 'u7', reportingToId: 'top', deletedAt: null, isActive: true },
  { id: 'u8', reportingToId: 'top', deletedAt: null, isActive: true },
];
const clubs = [
  { id: 'c1', name: 'Gold' },
  { id: 'c2', name: 'Silver Club' },
];
const row = (n: number, code: string, club: string, count: string, name = '', hidden = false): ParsedBulkRow => ({ rowNumber: n, employeeCode: code, nameRaw: name, clubRaw: club, countRaw: count, hidden });

describe('resolvePerson (S6)', () => {
  it('exact case wins even when removed; a single variant is used; several variants are ambiguous', () => {
    expect(resolvePerson('ab1', people)).toMatchObject({ id: 'u5' });
    expect(resolvePerson('AB1', people)).toMatchObject({ id: 'u6' });
    expect(resolvePerson('e1', people)).toMatchObject({ id: 'u1' });
    expect(resolvePerson('Xy1', people)).toBe('AMBIGUOUS');
    expect(resolvePerson('nope', people)).toBeNull();
  });
});

describe('classifyBulkRows', () => {
  it('OK rows carry the person + club; every refusal is named; the club list is not repeated per row', () => {
    const out = classifyBulkRows({
      rows: [
        row(2, 'e1', 'gold', '5', 'asha  rao'),
        row(3, 'E2', 'silver   club', '2', 'B. Kumar'),
        row(4, 'NOPE', 'Gold', '1'),
        row(5, 'GONE', 'Gold', '1'),
        row(6, 'OFF', 'Gold', '1'),
        row(7, 'E2', 'Platinum', '1'),
        row(8, 'E1', 'Silver Club', '0'),
        row(9, '', 'Gold', '1'),
        row(10, 'ab1', 'Gold', '1'),
        row(11, 'Xy1', 'Gold', '1'),
        row(12, 'E2', 'Gold', '1', '', true),
      ],
      people,
      edges,
      clubs,
    });
    expect(out[0]).toMatchObject({ status: 'OK', salesUserId: 'u1', clubId: 'c1', clubName: 'Gold', count: 5, warning: null });
    expect(out[1]).toMatchObject({ status: 'OK', clubId: 'c2', count: 2 });
    expect(out[1].warning).toMatch(/differs from the name on record \("Bala"\)/);
    expect(out[2].reason).toMatch(/No one with Employee ID "NOPE"/);
    expect(out[3].reason).toMatch(/removed from the sales team/);
    expect(out[4].reason).toMatch(/inactive/);
    expect(out[5].reason).toBe('Club "Platinum" is not in this campaign (see the "Clubs" sheet of the template).');
    expect(out[6].reason).toMatch(/at least 1/);
    expect(out[7].reason).toMatch(/Employee ID is blank/);
    expect(out[8].reason).toMatch(/Old Ab \(ab1\) has been removed/); // never falls through to the live "AB1"
    expect(out[9].reason).toMatch(/More than one person has Employee ID "Xy1"/);
    expect(out[10].reason).toMatch(/Hidden row/);
    expect(out.slice(2).every((r) => r.status === 'REJECTED')).toBe(true);
  });

  it('duplicates reject EVERY such row; the reason names at most 5 rows + "and N more"', () => {
    const rows = [2, 3, 4, 5, 6, 7, 8].map((n) => row(n, 'E1', 'Gold', '1'));
    const out = classifyBulkRows({ rows: [...rows, row(9, 'E1', 'Silver Club', '1')], people, edges, clubs });
    expect(out.slice(0, 7).every((r) => r.status === 'REJECTED')).toBe(true);
    expect(out[7].status).toBe('OK');
    expect(out[0].reason).toMatch(/appears 7 times for club Gold \(rows 2, 3, 4, 5, 6 … and 2 more\)/);
  });

  it('club totals vs pool: shortage per club, named with numbers', () => {
    const out = classifyBulkRows({ rows: [row(2, 'E1', 'Gold', '5'), row(3, 'E2', 'Gold', '6'), row(4, 'NOPE', 'Gold', '100')], people, edges, clubs });
    const totals = clubTotals(out, clubs, new Map([['c1', 10]]));
    expect(totals[0]).toEqual({ clubId: 'c1', clubName: 'Gold', requested: 11, inPool: 10, short: 1 });
    expect(shortageMessage(totals)).toMatch(/Gold needs 11, the pool has 10 \(short by 1\)/);
    expect(shortageMessage(clubTotals(out, clubs, new Map([['c1', 11]])))).toBeNull();
  });
});

describe('keys + preview → run plan', () => {
  const SHA = 'a'.repeat(64);
  it('row keys are stable for the file + generation, valid allocation keys, and parse back', () => {
    const k = bulkRowKey(SHA, 0, 4999);
    expect(k).toBe(`bulk-${SHA}-g0-r4999`);
    expect(k).toMatch(/^[A-Za-z0-9_-]{8,100}$/);
    expect(parseBulkRowKey(k)).toEqual({ sha: SHA, generation: 0, rowNumber: 4999 });
    expect(parseBulkRowKey('some-other-key')).toBeNull();
  });

  it('stored rows round-trip; the OK set hash is order-independent', () => {
    const rows = [row(2, 'E1', 'Gold', '5', 'Asha'), row(3, 'E2', 'Gold', '1', '', true)];
    expect(fromStored(toStored(rows))).toEqual(rows);
    const out = classifyBulkRows({ rows: [row(2, 'E1', 'Gold', '5'), row(3, 'E2', 'Gold', '1')], people, edges, clubs });
    const ok = okEntries(out);
    expect(okHash(ok)).toBe(okHash([...ok].reverse()));
  });

  it('S2: only rows OK at preview AND still OK (same person/club/count) are allocated; done rows skipped; changes listed', () => {
    const atPreview = classifyBulkRows({ rows: [row(2, 'E1', 'Gold', '5'), row(3, 'E2', 'Gold', '1'), row(4, 'NOPE', 'Gold', '1'), row(5, 'E2', 'Silver Club', '2')], people, edges, clubs });
    const ok = okEntries(atPreview);
    // Now: E2 became inactive; NOPE now exists (newly OK); row 5 already done.
    const nowPeople: PeopleByKey = new Map([...people, ['NOPE', [P('u9', 'NOPE', 'New')]]]);
    const nowEdges = edges.map((e) => (e.id === 'u2' ? { ...e, isActive: false } : e)).concat([{ id: 'u9', reportingToId: 'top', deletedAt: null, isActive: true }]);
    const now = classifyBulkRows({ rows: [row(2, 'E1', 'Gold', '5'), row(3, 'E2', 'Gold', '1'), row(4, 'NOPE', 'Gold', '1'), row(5, 'E2', 'Silver Club', '2')], people: nowPeople, edges: nowEdges, clubs });
    const plan = planBulkRun({ now, okAtPreview: ok, doneRows: new Set([5]) });
    expect(plan.apply.map((r) => r.rowNumber)).toEqual([2]);
    expect(plan.done.map((r) => r.rowNumber)).toEqual([5]);
    expect(plan.notApplied.find((r) => r.rowNumber === 3)!.reason).toMatch(/^Changed since the preview: .*inactive/);
    expect(plan.notApplied.find((r) => r.rowNumber === 4)!.reason).toBe(CHANGED_SINCE_PREVIEW);
  });
});
