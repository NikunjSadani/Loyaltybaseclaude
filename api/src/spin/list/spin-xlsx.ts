/** Reads the first sheets of an uploaded Excel file safely. Shared by the outlet list and the delivery files. Pure. */
import { inflateRawSync } from 'node:zlib';
import * as XLSX from 'xlsx';

/** 10,000 full rows unpack to about 5 MB. A zip can hold a thousand times its own size, and the reader unpacks all of it. */
const MAX_UNPACKED = 30 * 1024 * 1024;
const MAX_ENTRIES = 1_000;
/** The table may start this far down. */
const TOP_ROWS = 1_000;

const TOO_LARGE = 'This Excel file is too large once it is opened. Copy only the table into a new Excel file and upload that.';

/** Unpacks every entry the way the reader does, but stops at the limit. The sizes written in the file are not trusted. */
function unpacksTooLarge(buf: Buffer): boolean {
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) return false; // .xls is not packed
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0) throw new Error('Not a zip file');
  const entries = buf.readUInt16LE(end + 10);
  if (entries > MAX_ENTRIES) return true;
  let left = MAX_UNPACKED;
  const names: string[] = [];
  for (let i = 0, at = buf.readUInt32LE(end + 16); i < entries; i++) {
    const local = buf.readUInt32LE(at + 42);
    at += 46 + buf.readUInt16LE(at + 28) + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    const nameEnd = local + 30 + buf.readUInt16LE(local + 26);
    names.push(buf.toString('latin1', local + 30, nameEnd));
    const data = buf.subarray(nameEnd + buf.readUInt16LE(local + 28));
    if (buf.readUInt16LE(local + 8) === 8) {
      try {
        left -= inflateRawSync(data, { maxOutputLength: left + 1 }).length;
      } catch (e) {
        if ((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') return true;
        throw e;
      }
    } else left -= Math.min(buf.readUInt32LE(local + 18), data.length);
    if (left < 0) return true;
  }
  // Other zipped formats, such as Apple Numbers, are packed a second time inside.
  if (!names.includes('[Content_Types].xml') || names.some((n) => /\.iwa$/i.test(n))) throw new Error('Not an Excel file');
  return false;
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
  if (unpacksTooLarge(buf)) return { fault: TOO_LARGE };
  // Counted from the top of the sheet, so rows above the table need room too.
  const wb = XLSX.read(buf, { type: 'buffer', cellNF: o.cellNF, sheetRows: TOP_ROWS + maxRows + 2 });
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
