/** Both upload readers against files that unpack to far more than they weigh, and files whose rows start lower down. */
import { PassThrough } from 'node:stream';
import * as ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
import { DELIVERY_MAX_ROWS, parseDeliveryFile } from '../delivery/delivery-files';
import { parseSpinListFile, SPIN_LIST_MAX_ROWS } from './spin-list.parse';
import { readSpinSheet } from './spin-xlsx';

const DELIVERY = { head: ['Claim ID', 'Outlet name', 'Courier', 'Tracking number', 'Dispatched on'], row: ['w1', 'Shop', '', '', ''] };
const LIST = { head: ['Mobile', 'Outlet name'], row: ['9876543210', 'Shop'] };
const READERS = [
  ['delivery', (b: Buffer) => { const p = parseDeliveryFile('DISPATCH', b); return { fileError: p.fileError, rows: p.rows.length }; }, DELIVERY, DELIVERY_MAX_ROWS],
  ['outlet list', (b: Buffer) => { const p = parseSpinListFile(b); return { fileError: p.fileError, rows: p.rows.length }; }, LIST, SPIN_LIST_MAX_ROWS],
] as const;

type Shape = { head: readonly string[]; row: readonly string[] };
function file({ head, row }: Shape, rows: number, blankOnTop = 0, change: (ws: XLSX.WorkSheet) => void = () => undefined): Buffer {
  const ws = XLSX.utils.aoa_to_sheet([[...head], ...Array.from({ length: rows }, () => [...row])], { origin: { r: blankOnTop, c: 0 } } as XLSX.AOA2SheetOpts);
  ws['!ref'] = XLSX.utils.encode_range({ s: { r: blankOnTop, c: 0 }, e: { r: blankOnTop + rows, c: head.length - 1 } });
  change(ws);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'S');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;
}
/** The file plus `mb` megabytes of zeros, which weigh almost nothing in the zip. */
function bomb(buf: Buffer, mb: number, lie: boolean): Buffer {
  const zip = XLSX.CFB.read(buf, { type: 'buffer' });
  const size = mb * 1024 * 1024;
  XLSX.CFB.utils.cfb_add(zip, '/xl/media/a.bin', Buffer.alloc(size));
  const out = Buffer.from(XLSX.CFB.write(zip, { type: 'buffer', fileType: 'zip', compression: true } as never) as Buffer);
  if (lie) for (let i = out.length - 4; i >= 0; i--) if (out.readUInt32LE(i) === size) out.writeUInt32LE(10, i);
  return out;
}

describe.each(READERS)('%s', (_name, read, shape, max) => {
  it('a small file that unpacks to a huge one is refused, also when it lies about its size', () => {
    const good = file(shape, 2);
    expect(read(bomb(good, 1, false))).toEqual({ fileError: null, rows: 2 });
    for (const lie of [false, true]) {
      const buf = bomb(good, 60, lie);
      expect(buf.length).toBeLessThan(1_000_000);
      expect(read(buf)).toEqual({ fileError: expect.stringMatching(/too large/), rows: 0 });
    }
  });

  it('never drops the last rows silently when the table starts lower down', () => {
    expect(read(file(shape, max, 7))).toEqual({ fileError: null, rows: max });
    expect(read(file(shape, max + 1, 7)).fileError).toMatch(/more than \d+ rows/);
    // Too low to be sure that all rows were read.
    expect(read(file(shape, 3, 5_000)).fileError).toMatch(/first 1000 rows/);
  });
});

/** Where the zip keeps what the two readers could read differently. */
function partsOf(buf: Buffer) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  const entries: { dir: number; local: number }[] = [];
  for (let i = 0, at = buf.readUInt32LE(end + 16); i < buf.readUInt16LE(end + 10); i++) {
    entries.push({ dir: at, local: buf.readUInt32LE(at + 42) });
    at += 46 + buf.readUInt16LE(at + 28) + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return { end, entries };
}

describe('a zip that says one thing here and another there', () => {
  const small = () => file(LIST, 2);
  const change = (buf: Buffer, fn: (b: Buffer, p: ReturnType<typeof partsOf>) => void) => {
    fn(buf, partsOf(buf));
    return buf;
  };
  const tricks: [string, () => Buffer][] = [
    ['fewer entries in the total than on this disk', () => change(bomb(small(), 60, false), (b, p) => b.writeUInt16LE(p.entries.length - 1, p.end + 10))],
    ['the first signature is changed', () => change(bomb(small(), 60, false), (b) => b.writeUInt16LE(0, 2))],
    ['a later signature is changed', () => change(small(), (b, p) => b.writeUInt16LE(0, p.entries[2].local + 2))],
    ['a directory signature is changed', () => change(small(), (b, p) => b.writeUInt16LE(0, p.entries[2].dir + 2))],
    ['a tiny entry says it is 60 MB', () => change(small(), (b, p) => { b.writeUInt32LE(60 << 20, p.entries[1].dir + 24); b.writeUInt32LE(60 << 20, p.entries[1].local + 22); })],
    ['only the entry itself says 60 MB', () => change(small(), (b, p) => b.writeUInt32LE(60 << 20, p.entries[1].local + 22))],
  ];
  it.each(tricks)('%s: refused, and the reader never sees it', (_name, make) => {
    const buf = make();
    const seen = jest.spyOn(jest.requireActual<typeof XLSX>('xlsx'), 'read');
    expect(parseSpinListFile(buf)).toMatchObject({ fileError: expect.any(String), rows: [] });
    expect(seen).not.toHaveBeenCalled();
    seen.mockRestore();
  });
});

describe('files of real programs still open', () => {
  const rows = [['Mobile', 'Outlet name'], ['9876543210', 'Dukān & Sons'], ['9876543211', 'Shop 2']];
  const cells = (buf: Buffer) => {
    const x = readSpinSheet(buf, 100);
    if ('fault' in x) throw new Error(x.fault);
    return XLSX.utils.sheet_to_json(x.sheet!, { header: 1 });
  };

  it('exceljs', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('S').addRows(rows);
    expect(cells(Buffer.from(await wb.xlsx.writeBuffer()))).toEqual(rows);
  });

  it('written as a stream: the sizes come after the data', async () => {
    const out = new PassThrough();
    const parts: Buffer[] = [];
    out.on('data', (d: Buffer) => parts.push(d));
    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out });
    const ws = wb.addWorksheet('S');
    for (const r of rows) ws.addRow(r).commit();
    await wb.commit();
    const buf = Buffer.concat(parts);
    const { local } = partsOf(buf).entries[0];
    expect([buf.readUInt16LE(local + 6) & 8, buf.readUInt32LE(local + 22)]).toEqual([8, 0]);
    expect(cells(buf)).toEqual(rows);
  });

  it.each([['xlsx', true], ['xlsx', false], ['xlsb', true], ['biff8', false]] as const)('SheetJS, %s, compressed: %s', (bookType, compression) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'S');
    expect(cells(XLSX.write(wb, { type: 'buffer', bookType, compression }) as Buffer)).toEqual(rows);
  });
});
