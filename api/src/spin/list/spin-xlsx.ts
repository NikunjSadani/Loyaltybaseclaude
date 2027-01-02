/** Reads the first sheets of an uploaded Excel file safely. Shared by the outlet list and the delivery files. Pure. */
import { inflateRawSync } from 'node:zlib';
import * as XLSX from 'xlsx';

/** 10,000 full rows unpack to about 5 MB. A zip can hold a thousand times its own size, and the reader unpacks all of it. */
const MAX_UNPACKED = 30 * 1024 * 1024;
const MAX_ENTRIES = 1_000;
/** The table may start this far down. */
const TOP_ROWS = 1_000;

const TOO_LARGE = 'This Excel file is too large once it is opened. Copy only the table into a new Excel file and upload that.';

const damaged = (): never => {
  throw new Error('Not a readable zip file');
};

/**
 * The same files in a new, unpacked zip, or null when they are too large. The reader (SheetJS) finds and measures the parts of
 * a zip in its own way, so a file could show this check one thing and the reader another. It therefore gets only what was
 * unpacked and measured here. Sizes may stand after the data ("data descriptor"), so those in the directory count.
 * 0xffffffff in an entry = its size stands elsewhere (zip64).
 */
function cleanZip(buf: Buffer): Buffer | null {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0) damaged();
  const entries = buf.readUInt16LE(end + 10);
  if (entries !== buf.readUInt16LE(end + 8)) damaged();
  if (entries > MAX_ENTRIES) return null;
  let left = MAX_UNPACKED;
  const files: { name: Buffer; data: Buffer }[] = [];
  for (let i = 0, at = buf.readUInt32LE(end + 16); i < entries; i++) {
    const local = buf.readUInt32LE(at + 42);
    if (buf.readUInt32LE(at) !== 0x02014b50 || buf.readUInt32LE(local) !== 0x04034b50) damaged();
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const packed = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const name = buf.subarray(at + 46, at + 46 + buf.readUInt16LE(at + 28));
    at += 46 + name.length + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    const localSize = buf.readUInt32LE(local + 22);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (flags & 0x2041 || (method !== 0 && method !== 8) || start + packed > buf.length) damaged(); // 0x2041 = encrypted
    let data = buf.subarray(start, start + packed);
    if (method === 8) {
      try {
        data = inflateRawSync(data, { maxOutputLength: left + 1 });
      } catch (e) {
        if ((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') return null;
        throw e;
      }
    }
    left -= data.length;
    if (left < 0) return null;
    if (data.length !== size || (localSize !== size && localSize !== 0xffffffff && !(flags & 8 && localSize === 0))) damaged();
    files.push({ name, data });
  }
  // Other zipped formats, such as Apple Numbers, are packed a second time inside.
  const names = files.map((f) => f.name.toString('latin1'));
  if (!names.includes('[Content_Types].xml') || names.some((n) => /\.iwa/i.test(n))) throw new Error('Not an Excel file');
  return zipOf(files);
}

/** A plain zip, nothing packed. Without checksums, which the reader does not look at. */
function zipOf(files: { name: Buffer; data: Buffer }[]): Buffer {
  const body: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const { name, data } of files) {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(at, 42);
    body.push(local, name, data);
    directory.push(entry, name);
    at += local.length + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.reduce((n, d) => n + d.length, 0), 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...body, ...directory, end]);
}

export interface SpinSheet {
  /** Undefined = the sheet is empty. */
  sheet: XLSX.WorkSheet | undefined;
  range: XLSX.Range;
  date1904: boolean;
  /** No cell of this row holds any text or number. */
  isBlank: (r: number) => boolean;
}

/** `maxRows` without the heading. Throws when the file cannot be read. `fault` = our own reason to refuse it. */
export function readSpinSheet(buf: Buffer, maxRows: number, o: { sheetName?: string; cellNF?: boolean } = {}): SpinSheet | { fault: string } {
  // Everything that starts like a zip is treated as one; an old .xls is not packed.
  const safe = buf.length > 1 && buf[0] === 0x50 && buf[1] === 0x4b ? cleanZip(buf) : buf;
  if (!safe) return { fault: TOO_LARGE };
  // Counted from the top of the sheet, so rows above the table need room too.
  const wb = XLSX.read(safe, { type: 'buffer', cellNF: o.cellNF, sheetRows: TOP_ROWS + maxRows + 2 });
  const sheet = wb.Sheets[o.sheetName && wb.SheetNames.includes(o.sheetName) ? o.sheetName : wb.SheetNames[0]];
  const range = XLSX.utils.decode_range(sheet?.['!ref'] ?? 'A1');
  if (range.s.r >= TOP_ROWS) return { fault: `The table must start in the first ${TOP_ROWS} rows of the sheet.` };
  // The reader left something out. Never go on without it.
  if (sheet?.['!fullref']) return { fault: `The sheet has more than ${maxRows} rows, or something far below the table. Split the file, or copy only the table into a new one.` };

  const filled = new Set<number>();
  for (const [at, cell] of Object.entries(sheet ?? {})) {
    if (!at.startsWith('!') && /[^\p{Cc}\p{Cf}\s]/u.test(String((cell as XLSX.CellObject).v ?? ''))) filled.add(XLSX.utils.decode_cell(at).r);
  }
  return { sheet: sheet?.['!ref'] ? sheet : undefined, range, date1904: wb.Workbook?.WBProps?.date1904 === true, isBlank: (r) => !filled.has(r) };
}
