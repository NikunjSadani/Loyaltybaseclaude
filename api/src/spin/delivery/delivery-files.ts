/**
 * Spin-the-Wheel — the delivery Excel files (SPIN-WHEEL-MODULE-PLAN.md §15): writing "to send", "on the way" and "rejected", and
 * reading them back. Pure, no database.
 *
 * The cells people fill in are written as TEXT cells, so Excel keeps leading zeros, never shows 1.2E+11 and never swaps day and
 * month. Every written text goes through the shared formula guard, which puts ' before = + - @; reading takes it off again.
 */
import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import { istDateKey } from '../../common/ist-date';
import { aoaToSheetSafe } from '../../common/xlsx';
import { normaliseHeader } from '../../off-portal-payments/off-portal-payments.parse';
import { textKeyOf } from '../core';
import { cleanText, idCellText, unguarded } from '../list/spin-list.parse';
import { readSpinSheet, type SpinSheet } from '../list/spin-xlsx';
import { COURIER_MAX, dayStart, NOTE_MAX, shownDay, TRACKING_MAX } from './delivery-rules';
import type { DeliveryFileType } from './dto/spin-delivery.dto';

export const DELIVERY_MAX_ROWS = 5_000;

type Field = 'claimId' | 'outletName' | 'recipientName' | 'recipientMobile' | 'address' | 'city' | 'state' | 'pincode' | 'parcelNo' | 'courier' | 'tracking' | 'sentOn' | 'on' | 'outcome' | 'note';
interface Column {
  field: Field;
  header: string;
  aliases: string[];
  required: boolean;
  /** Filled in by hand. */
  fill: boolean;
}
const col = (field: Field, header: string, required: boolean, fill: boolean, aliases: string[] = []): Column => ({ field, header, aliases, required, fill });

const COLUMNS: Record<DeliveryFileType, Column[]> = {
  DISPATCH: [
    col('claimId', 'Claim ID', true, false),
    col('outletName', 'Outlet name', true, false),
    col('recipientName', 'Recipient name', false, false),
    col('recipientMobile', 'Recipient mobile', false, false),
    col('address', 'Address', false, false),
    col('city', 'City', false, false),
    col('state', 'State', false, false),
    col('pincode', 'Pincode', false, false, ['pin code']),
    col('courier', 'Courier', true, true),
    col('tracking', 'Tracking number', true, true, ['tracking no', 'awb', 'awb number']),
    col('on', 'Sent on (DD-MM-YYYY)', true, true, ['dispatched on', 'dispatch date']),
  ],
  OUTCOME: [
    col('claimId', 'Claim ID', true, false),
    col('outletName', 'Outlet name', true, false),
    col('parcelNo', 'Parcel number', false, false),
    col('tracking', 'Tracking number', false, false, ['tracking no', 'awb', 'awb number']),
    col('sentOn', 'Sent on', false, false),
    col('outcome', 'Outcome (Delivered or Failed)', true, true),
    col('on', 'Outcome date (DD-MM-YYYY)', true, true),
    col('note', 'Note', true, true),
  ],
};
const ADDRESS: Field[] = ['address', 'city', 'state', 'pincode'];
const RECIPIENT: Field[] = ['recipientName', 'recipientMobile', ...ADDRESS];
const headerOf = (type: DeliveryFileType, f: Field): string => COLUMNS[type].find((c) => c.field === f)!.header;
const plain = (header: string): string => header.replace(/ \(.*\)$/, '');

// ── Writing ───────────────────────────────────────────────────────────────────────────────────

export interface ToSendRow {
  claimId: string;
  outletCode: string | null;
  outletName: string;
  tier: string;
  zone: string;
  gift: string;
  recipientName: string;
  recipientMobile: string;
  address: string;
  city: string | null;
  state: string | null;
  pincode: string | null;
  lastParcel: 'RETURNED' | 'LOST' | null;
}
export interface OnTheWayRow {
  claimId: string;
  outletCode: string | null;
  outletName: string;
  gift: string;
  recipientName: string;
  recipientMobile: string;
  city: string | null;
  /** 1 = the first parcel of this claim. */
  attemptNo: number;
  courier: string | null;
  tracking: string | null;
  dispatchedAt: Date;
}

/** `aoa` with a header row. Every cell of a `textCols` header is a text cell, empty ones too. */
function textSheet(headers: string[], rows: (string | null)[][], textCols: string[]): XLSX.WorkSheet {
  const ws = aoaToSheetSafe([headers, ...rows]);
  for (const c of textCols.map((h) => headers.indexOf(h))) {
    for (let r = 1; r <= rows.length; r++) {
      const at = XLSX.utils.encode_cell({ r, c });
      ws[at] = { t: 's', v: '', ...(ws[at] as XLSX.CellObject | undefined), z: '@' };
    }
  }
  ws['!cols'] = headers.map((h) => ({ wch: Math.min(Math.max(h.length + 2, 14), 34) }));
  return ws;
}

function book(sheets: [name: string, ws: XLSX.WorkSheet][]): Buffer {
  const wb = XLSX.utils.book_new();
  for (const [name, ws] of sheets) XLSX.utils.book_append_sheet(wb, ws, name);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

const HELP: Record<DeliveryFileType, string[]> = {
  DISPATCH: [
    'Fill in Courier, Tracking number and Sent on for each gift you sent. Then upload this file as "Gifts sent".',
    'Leave the three cells empty for gifts not sent yet. Those rows are left alone.',
    'The tracking number may stay empty, for example for delivery by hand.',
  ],
  OUTCOME: [
    'Fill in Outcome (Delivered or Failed) and Outcome date for each parcel. A failed parcel also needs a Note.',
    'The client can read the Note of a failed parcel.',
    'Leave the three cells empty for parcels still on their way. Those rows are left alone.',
    'Parcel number 1 is the first parcel of a gift, 2 is the second one after the first failed. Do not change it.',
  ],
};

function help(type: DeliveryFileType, total: number): XLSX.WorkSheet {
  return aoaToSheetSafe([
    ...HELP[type].map((t) => [t]),
    ['Dates are DD-MM-YYYY, for example 05-01-2027.'],
    ['Do not change Claim ID or Outlet name. They are checked when you upload.'],
    [`At most ${DELIVERY_MAX_ROWS} rows per file.`],
    ...(total > DELIVERY_MAX_ROWS ? [[`This file has the ${DELIVERY_MAX_ROWS} oldest of ${total}. Upload it, then download again for the rest.`]] : []),
  ]);
}

const LAST_PARCEL = { RETURNED: 'Came back', LOST: 'Lost: this uses another unit' } as const;

/** `rows` = at most DELIVERY_MAX_ROWS; `total` = how many there are. */
export function toSendWorkbook(rows: ToSendRow[], total: number): Buffer {
  const fill = COLUMNS.DISPATCH.filter((c) => c.fill).map((c) => c.header);
  const headers = ['Claim ID', 'Outlet ID', 'Outlet name', 'Tier', 'Zone', 'Gift', 'Recipient name', 'Recipient mobile', 'Address', 'City', 'State', 'Pincode', 'Last parcel', ...fill];
  const body = rows.map((r) => [r.claimId, r.outletCode, r.outletName, r.tier, r.zone, r.gift, r.recipientName, r.recipientMobile, r.address, r.city, r.state, r.pincode, r.lastParcel && LAST_PARCEL[r.lastParcel]]);
  return book([['Gifts to send', textSheet(headers, body, ['Claim ID', ...fill])], ['How to fill', help('DISPATCH', total)]]);
}

export function onTheWayWorkbook(rows: OnTheWayRow[], total: number): Buffer {
  const fill = COLUMNS.OUTCOME.filter((c) => c.fill).map((c) => c.header);
  const headers = ['Claim ID', 'Outlet ID', 'Outlet name', 'Gift', 'Recipient name', 'Recipient mobile', 'City', 'Parcel number', 'Courier', 'Tracking number', 'Sent on', ...fill];
  const body = rows.map((r) => [r.claimId, r.outletCode, r.outletName, r.gift, r.recipientName, r.recipientMobile, r.city, String(r.attemptNo), r.courier, r.tracking, shownDay(istDateKey(r.dispatchedAt))]);
  return book([['On the way', textSheet(headers, body, ['Claim ID', 'Tracking number', ...fill])], ['How to fill', help('OUTCOME', total)]]);
}

/** The cells as they were in the upload, by field. A column that need not be there is listed when it was, also with an empty cell. */
export type DeliveryCells = Partial<Record<Field, string>>;

/** For rows that can no longer be in a rejected file: do not keep the recipient's details. */
export const withoutRecipient = (cells: DeliveryCells): DeliveryCells => Object.fromEntries(Object.entries(cells).filter(([f]) => !RECIPIENT.includes(f as Field)));

/**
 * The headings the upload had, plus the reason, so it can be corrected and uploaded again. Without the recipient or parcel
 * number, the next upload could not see that an address has changed or that there is a newer parcel.
 */
export function rejectedWorkbook(type: DeliveryFileType, rows: { cells: DeliveryCells; reasons: string[] }[]): Buffer {
  const columns = COLUMNS[type].filter((c) => c.required || rows.some((r) => r.cells[c.field] !== undefined));
  const headers = columns.map((c) => c.header);
  const body = rows.map((r) => [...columns.map((c) => r.cells[c.field] ?? ''), r.reasons.join(' ')]);
  return book([['Rejected rows', textSheet([...headers, 'Reason'], body.length ? body : [], headers)]]);
}

// ── Reading ───────────────────────────────────────────────────────────────────────────────────

export interface ParsedDeliveryRow {
  rowNumber: number;
  claimId: string;
  outletName: string;
  courier: string | null;
  tracking: string | null;
  /** India day; null = blank or not readable (then there is a reason). */
  on: string | null;
  outcome: 'DELIVERED' | 'FAILED' | null;
  note: string | null;
  /** Who the file says the parcel goes to; null where the file has no such column. DISPATCH only. */
  recipient: RecipientKeys;
  /** Undefined = the file has no such column; null = blank or not a number. OUTCOME only. */
  parcelNo?: number | null;
  /** India day the parcel was sent. OUTCOME only. */
  sentOn: string | null;
  /** All cells to fill in are blank. */
  notFilled: boolean;
  reasons: string[];
  cells: DeliveryCells;
}
export interface ParsedDeliveryFile {
  /** The whole file could not be used. */
  fileError: string | null;
  rowsInFile: number;
  blankRows: number;
  ignoredColumns: string[];
  /** DISPATCH: not every recipient column is there, so a change since the download cannot be seen. */
  recipientMissing: boolean;
  rows: ParsedDeliveryRow[];
  sha256: string;
}

export interface RecipientKeys {
  name: string | null;
  mobile: string | null;
  /** Null unless the file has all four address columns. */
  address: string | null;
}
/** In a form that can be compared. `address` = address, city, state, pincode. */
export const recipientKeys = (name: string | null | undefined, mobile: string, address: (string | null | undefined)[]) => ({
  name: textKeyOf(cleanText(name)),
  mobile: mobile.replace(/\D/g, '').slice(-10),
  address: textKeyOf(address.map(cleanText).join(' ')),
});

/** A tracking number as typed. Excel has already destroyed a long number stored as a number, so that is refused. */
export function trackingText(cell: XLSX.CellObject | undefined): { text: string } | { error: string } {
  const text = unguarded(idCellText(cell));
  const tooLong = typeof cell?.v === 'number' && (!Number.isSafeInteger(cell.v) || Math.abs(cell.v) >= 1e15);
  if (tooLong || /^\d+([.,]\d+)?E\+\d+$/i.test(text)) return { error: 'Excel has shortened the tracking number. Format the cell as Text and type it again.' };
  return { text };
}

/** A real Excel date, or text DD-MM-YYYY (also with / or .) or YYYY-MM-DD. */
export function dayOfCell(cell: XLSX.CellObject | undefined, date1904 = false): string | null {
  const v = cell?.v;
  let ymd: [number, number, number] | null = null;
  if (typeof v === 'number') {
    if (typeof cell?.z !== 'string' || !XLSX.SSF.is_date(cell.z)) return null;
    const d = XLSX.SSF.parse_date_code(v, { date1904 }) as { y: number; m: number; d: number } | null;
    ymd = d && [d.y, d.m, d.d];
  } else {
    const s = unguarded(cleanText(v));
    const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    ymd = dmy ? [+dmy[3], +dmy[2], +dmy[1]] : iso ? [+iso[1], +iso[2], +iso[3]] : null;
  }
  if (!ymd) return null;
  const day = [String(ymd[0]).padStart(4, '0'), ...ymd.slice(1).map((n) => String(n).padStart(2, '0'))].join('-');
  return dayStart(day) ? day : null;
}

const OUTCOMES: Record<string, 'DELIVERED' | 'FAILED'> = { DELIVERED: 'DELIVERED', FAILED: 'FAILED', 'DELIVERY FAILED': 'FAILED' };

export function parseDeliveryFile(type: DeliveryFileType, buf: Buffer): ParsedDeliveryFile {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const bad = (fileError: string): ParsedDeliveryFile => ({ fileError, rowsInFile: 0, blankRows: 0, ignoredColumns: [], recipientMissing: false, rows: [], sha256 });
  const wanted = type === 'DISPATCH' ? 'Download "Gifts to send", fill it in and upload it.' : 'Download "On the way", fill it in and upload it.';

  let read: SpinSheet | { fault: string };
  try {
    read = readSpinSheet(buf, DELIVERY_MAX_ROWS, { cellNF: true });
  } catch {
    return bad(`The file could not be read. ${wanted}`);
  }
  if ('fault' in read) return bad(read.fault);
  const { sheet, range, date1904, isBlank } = read;
  if (!sheet) return bad(`The file is empty. ${wanted}`);
  const at = (r: number, c: number) => (c < 0 ? undefined : (sheet[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined));

  const columns = COLUMNS[type];
  const known = new Set([...COLUMNS.DISPATCH, ...COLUMNS.OUTCOME].map((c) => normaliseHeader(c.header)));
  for (const h of ['Outlet ID', 'Tier', 'Zone', 'Gift', 'Last parcel', 'Reason']) known.add(normaliseHeader(h));
  const outcomeHeader = normaliseHeader(headerOf('OUTCOME', 'outcome'));
  const index = new Map<Field, number>();
  const ignoredColumns: string[] = [];
  for (let c = range.s.c; c <= range.e.c; c++) {
    const header = cleanText(at(range.s.r, c)?.v);
    if (!header) continue;
    const h = normaliseHeader(header);
    // Its "Sent on" is the day of a parcel that is already recorded.
    if (type === 'DISPATCH' && h === outcomeHeader) return bad(`This is the "On the way" file. Upload it under outcomes. ${wanted}`);
    const match = columns.find((x) => !index.has(x.field) && (normaliseHeader(x.header) === h || x.aliases.includes(h)));
    if (match) index.set(match.field, c);
    else if (!known.has(h)) ignoredColumns.push(header.slice(0, 60));
  }
  const missing = columns.filter((c) => c.required && !index.has(c.field)).map((c) => `"${plain(c.header)}"`);
  if (missing.length) return bad(`The file has no ${missing.join(', ')} column. ${wanted}`);
  if (type === 'OUTCOME' && !index.has('parcelNo') && !(index.has('tracking') && index.has('sentOn'))) return bad(`The file has no "Parcel number" column. ${wanted}`);
  const rowsInFile = range.e.r - range.s.r;
  if (rowsInFile > DELIVERY_MAX_ROWS) return bad(`The file has more than ${DELIVERY_MAX_ROWS} rows. Split it into smaller files.`);

  const rows: ParsedDeliveryRow[] = [];
  let blankRows = 0;
  for (let r = range.s.r + 1; r <= range.e.r; r++) {
    if (isBlank(r)) {
      blankRows++;
      continue;
    }
    const cell = (f: Field) => at(r, index.get(f) ?? -1);
    const shown = (f: Field): string => unguarded(idCellText(cell(f)));
    const reasons: string[] = [];
    const text = (f: Field, max: number): string | null => {
      const s = shown(f);
      if (s.length > max) reasons.push(`${plain(headerOf(type, f))} is longer than ${max} characters.`);
      return s ? s.slice(0, max) : null;
    };

    const notFilled = columns.filter((c) => c.fill).every((c) => shown(c.field) === '');
    const claimId = shown('claimId').slice(0, 64);
    const outletName = shown('outletName').slice(0, 300);
    const on = dayOfCell(cell('on'), date1904);
    const tracking = trackingText(cell('tracking'));
    let outcome: ParsedDeliveryRow['outcome'] = null;
    if (!notFilled) {
      if (!claimId) reasons.push('The Claim ID is missing.');
      if (!on) reasons.push(`${plain(headerOf(type, 'on'))} ${shown('on') ? 'is not a date' : 'is empty'}. Use DD-MM-YYYY.`);
      if ('error' in tracking) reasons.push(tracking.error);
      else if (tracking.text.length > TRACKING_MAX) reasons.push(`Tracking number is longer than ${TRACKING_MAX} characters.`);
      if (type === 'OUTCOME') {
        outcome = OUTCOMES[textKeyOf(shown('outcome'))] ?? null;
        if (!outcome) reasons.push('Outcome must be Delivered or Failed.');
      }
    }
    const courier = type === 'DISPATCH' ? text('courier', COURIER_MAX) : null;
    const note = type === 'OUTCOME' ? text('note', NOTE_MAX) : null;
    const sentOn = dayOfCell(cell('sentOn'), date1904);
    const cells: DeliveryCells = {};
    for (const c of columns) {
      const day = c.field === 'on' ? on : c.field === 'sentOn' ? sentOn : null;
      const v = day ? shownDay(day) : shown(c.field).slice(0, 600);
      if (v || (!c.required && index.has(c.field))) cells[c.field] = v;
    }
    const keys = recipientKeys(shown('recipientName'), shown('recipientMobile'), ADDRESS.map(shown));
    const parcelNo = shown('parcelNo');
    rows.push({
      rowNumber: r + 1,
      claimId,
      outletName,
      courier,
      tracking: 'text' in tracking ? tracking.text.slice(0, TRACKING_MAX) || null : null,
      on,
      outcome,
      note,
      recipient: {
        name: index.has('recipientName') ? keys.name : null,
        mobile: index.has('recipientMobile') ? keys.mobile : null,
        address: ADDRESS.every((f) => index.has(f)) ? keys.address : null,
      },
      ...(index.has('parcelNo') ? { parcelNo: /^\d{1,4}$/.test(parcelNo) ? Number(parcelNo) : null } : {}),
      sentOn,
      notFilled,
      reasons,
      cells,
    });
  }
  if (rows.length === 0) return bad(`The file has no rows. ${wanted}`);
  return { fileError: null, rowsInFile, blankRows, ignoredColumns, recipientMissing: type === 'DISPATCH' && !RECIPIENT.every((f) => index.has(f)), rows, sha256 };
}
