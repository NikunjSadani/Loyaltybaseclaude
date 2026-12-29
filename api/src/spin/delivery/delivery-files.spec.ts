import * as XLSX from 'xlsx';
import { istDateKey } from '../../common/ist-date';
import { addressKey, dayOfCell, DELIVERY_MAX_ROWS, onTheWayWorkbook, parseDeliveryFile, rejectedWorkbook, toSendWorkbook, trackingText, type ToSendRow } from './delivery-files';
import { checkUndoOutcome, dayStart } from './delivery-rules';

const book = (rows: unknown[][], opts: XLSX.AOA2SheetOpts = {}): Buffer => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows, opts), 'S');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
};
const HEAD = ['Claim ID', 'Outlet name', 'Courier', 'Tracking number', 'Dispatched on'];
const send: ToSendRow = {
  claimId: 'w1', outletCode: '0045', outletName: '=HYPERLINK("x")', tier: 'Gold', zone: 'North', gift: 'Mixer', recipientName: '+Asha', recipientMobile: '9876543210',
  address: '-1 Main Rd', city: 'Pune', state: 'MH', pincode: '011001', lastParcel: 'LOST',
};

describe('days', () => {
  it('only real India days', () => {
    expect(istDateKey(dayStart('2027-01-05')!)).toBe('2027-01-05');
    expect(dayStart('2027-01-05')!.toISOString()).toBe('2027-01-04T18:30:00.000Z');
    expect([dayStart('2027-02-30'), dayStart('2027-13-01'), dayStart('05-01-2027'), dayStart('')]).toEqual([null, null, null, null]);
  });

  it('reads date cells and day-first text, and refuses anything else', () => {
    expect(['05-01-2027', '5/1/2027', '05.01.2027', '2027-01-05'].map((v) => dayOfCell({ t: 's', v }))).toEqual(Array(4).fill('2027-01-05'));
    expect(dayOfCell({ t: 'n', v: 46392, z: 'dd-mm-yyyy' })).toBe('2027-01-05');
    expect(dayOfCell({ t: 'n', v: 46392 - 1462, z: 'dd-mm-yyyy' }, true)).toBe('2027-01-05');
    // A plain number, a month-first date that cannot be one, words, nothing.
    expect([dayOfCell({ t: 'n', v: 46392, z: 'General' }), dayOfCell({ t: 's', v: '01-25-2027' }), dayOfCell({ t: 's', v: 'yesterday' }), dayOfCell(undefined)]).toEqual([null, null, null, null]);
  });
});

describe('tracking numbers', () => {
  it('keep leading zeros and long digits; a number Excel has shortened is refused', () => {
    expect(trackingText({ t: 's', v: '00123' })).toEqual({ text: '00123' });
    expect(trackingText({ t: 'n', v: 123, w: '00123' })).toEqual({ text: '00123' });
    expect(trackingText({ t: 'n', v: 120000000000, w: '1.2E+11' })).toEqual({ text: '120000000000' });
    expect(trackingText({ t: 's', v: '12345678901234567890' })).toEqual({ text: '12345678901234567890' });
    expect(trackingText({ t: 's', v: "'-AB1" })).toEqual({ text: '-AB1' });
    expect(trackingText({ t: 'n', v: 12345678901234567890, w: '1.23457E+19' })).toEqual({ error: expect.stringMatching(/shortened/) });
    expect(trackingText({ t: 's', v: '1.2E+11' })).toEqual({ error: expect.stringMatching(/shortened/) });
    expect(trackingText(undefined)).toEqual({ text: '' });
  });
});

describe('the files we write', () => {
  it('to send: formulas are defused, cells to fill in are text, and it reads back as "not filled"', () => {
    const buf = toSendWorkbook([send], 1);
    const ws = XLSX.read(buf, { cellNF: true, cellFormula: true }).Sheets['Gifts to send'];
    const cells = Object.entries(ws).filter(([k]) => !k.startsWith('!')).map(([, c]) => c as XLSX.CellObject);
    expect(cells.some((c) => c.f)).toBe(false);
    expect(ws.C2.v).toBe(`'=HYPERLINK("x")`);
    expect([ws.B2.v, ws.L2.v]).toEqual(['0045', '011001']);
    expect(['N2', 'O2', 'P2'].map((a) => (ws[a] as XLSX.CellObject).z)).toEqual(['@', '@', '@']);
    const p = parseDeliveryFile('DISPATCH', buf);
    expect(p).toMatchObject({ fileError: null, ignoredColumns: [], rows: [{ claimId: 'w1', outletName: '=HYPERLINK("x")', notFilled: true, reasons: [], address: addressKey(['-1 Main Rd', 'Pune', 'MH', '011001']) }] });
  });

  it('on the way: nothing is unknown when it comes back', () => {
    const buf = onTheWayWorkbook([{ claimId: 'w1', outletCode: null, outletName: 'Shop', gift: 'Mixer', recipientName: 'A', recipientMobile: '9876543210', city: null, courier: 'BD', tracking: '007', dispatchedAt: dayStart('2027-01-05')! }], 1);
    expect(XLSX.utils.sheet_to_json<string[]>(XLSX.read(buf).Sheets['On the way'], { header: 1 })[1]).toContain('05-01-2027');
    expect(parseDeliveryFile('OUTCOME', buf)).toMatchObject({ ignoredColumns: [], rows: [{ tracking: '007', notFilled: true }] });
  });

  it('says so when not every claim fits', () => {
    const text = (total: number) => XLSX.utils.sheet_to_csv(XLSX.read(toSendWorkbook([send], total)).Sheets['How to fill']);
    expect(text(DELIVERY_MAX_ROWS + 7)).toMatch(/oldest of 5007/);
    expect(text(1)).not.toMatch(/oldest of/);
  });

  it('rejected rows come back with the reason and can be uploaded again', () => {
    const bad = parseDeliveryFile('DISPATCH', book([HEAD, ['w1', 'Shop', 'BD', '00123', 'soon']])).rows[0];
    expect(bad.reasons).toEqual(['Dispatched on is not a date. Use DD-MM-YYYY.']);
    const again = parseDeliveryFile('DISPATCH', rejectedWorkbook('DISPATCH', [bad]));
    expect(again).toMatchObject({ fileError: null, rows: [{ claimId: 'w1', outletName: 'Shop', courier: 'BD', tracking: '00123', address: null, cells: { on: 'soon' } }] });
  });
});

describe('reading a file', () => {
  it('a real Excel date is a date; every fault of a row is listed', () => {
    const p = parseDeliveryFile('DISPATCH', book([HEAD, ['w1', 'Shop', 'BD', 'T1', new Date(2027, 0, 5)], [], ['', 'Shop', 'x'.repeat(101), '1.2E+11', '']], { cellDates: false, dateNF: 'dd-mm-yyyy' }));
    expect(p).toMatchObject({ rowsInFile: 3, blankRows: 1 });
    expect(p.rows[0]).toMatchObject({ rowNumber: 2, on: '2027-01-05', reasons: [], cells: { on: '05-01-2027' } });
    expect(p.rows[1]).toMatchObject({ rowNumber: 4 });
    expect(p.rows[1].reasons).toHaveLength(4);
  });

  it('outcomes', () => {
    const p = parseDeliveryFile('OUTCOME', book([['Claim ID', 'Outlet name', 'Outcome', 'Outcome date', 'Note'], ['w1', 'S', 'delivered', '05-01-2027', ''], ['w2', 'S', 'maybe', '05-01-2027', ''], ['w3', 'S', '', '', '']]));
    expect(p.rows.map((r) => [r.outcome, r.notFilled, r.reasons.length])).toEqual([['DELIVERED', false, 0], [null, false, 1], [null, true, 0]]);
  });

  it('refuses the wrong file with a clear reason', () => {
    expect(parseDeliveryFile('DISPATCH', book([['Name'], ['x']])).fileError).toMatch(/"Claim ID", "Outlet name"/);
    expect(parseDeliveryFile('OUTCOME', toSendWorkbook([send], 1)).fileError).toMatch(/"Outcome"/);
    expect(parseDeliveryFile('DISPATCH', book([HEAD])).fileError).toMatch(/no rows/);
    expect(parseDeliveryFile('DISPATCH', book([HEAD, ...Array.from({ length: DELIVERY_MAX_ROWS + 1 }, () => ['w', 's'])])).fileError).toMatch(/more than 5000/);
  });
});

it('an outcome can be taken back only while nothing was decided about the parcel', () => {
  const ok = (fulfilmentStatus: 'NOT_SENT' | 'DISPATCHED' | 'DELIVERED' | 'FAILED', failedParcel: 'LOST' | 'RETURNED' | null = null) => checkUndoOutcome({ fulfilmentStatus, failedParcel }).ok;
  expect([ok('DELIVERED'), ok('FAILED'), ok('NOT_SENT'), ok('DISPATCHED'), ok('FAILED', 'LOST'), ok('FAILED', 'RETURNED')]).toEqual([true, true, false, false, false, false]);
});
