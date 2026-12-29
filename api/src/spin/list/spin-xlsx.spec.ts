/** Both upload readers against files that unpack to far more than they weigh, and files whose rows start lower down. */
import * as XLSX from 'xlsx';
import { DELIVERY_MAX_ROWS, parseDeliveryFile } from '../delivery/delivery-files';
import { parseSpinListFile, SPIN_LIST_MAX_ROWS } from './spin-list.parse';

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
