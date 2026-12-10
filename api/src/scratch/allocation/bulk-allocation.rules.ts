/**
 * Scratch cards — BULK allocation from the campaign pool by Excel (owner 2026-12-07/08, "initial level"). PURE: no DB.
 *
 * One row = Employee ID · Employee name (optional, only checked) · Club · Number of cards. A row may name ANYONE live +
 * active in the brand's sales team; the cards then pass down the reporting chain exactly like a single pool allocation
 * (the run applies each row through ScratchAllocationService.allocate — same chain, hops, refusals).
 *
 * Decisions (documented for the owner):
 *  - DUPLICATES (same person + same club on two or more rows) ⇒ EVERY such row is rejected, none merged (a merge would
 *    silently hand out the sum when the second row was very often a paste mistake). The reason names the rows (capped).
 *  - NAME column ⇒ never a refusal: a different name is a WARNING (the Employee ID decides who receives).
 *  - EMPLOYEE ID ⇒ the exact-case match wins (a removed exact match is refused as removed — never replaced by a
 *    case-variant); without one, a single case-insensitive match is used; two or more ⇒ refused as ambiguous.
 *  - HIDDEN / FILTERED rows ⇒ refused ("unhide or delete it") — what you see is what is applied. Hidden sheets are skipped.
 *  - POOL SHORTAGE ⇒ judged per club on the TOTAL of the rows still to allocate, at preview AND at confirm: if any club
 *    asks for more than the pool holds, the file cannot be confirmed (per-club shortage table). Only if the pool is
 *    drained by someone else WHILE the run is going do the later rows of that club fail (each listed with the reason).
 *  - REJECTED rows do not block the file: the run allocates the rows that were OK at preview AND are still OK; all
 *    others are listed (screen + the result on Downloads), never dropped silently.
 *  - ROW KEYS are stable for the FILE (campaign + file SHA-256 + generation + row): previewing the same file again after
 *    a run was cut off continues it — rows already allocated are never allocated twice. Allocating the same file AGAIN on
 *    purpose needs an explicit "allocate again" token from the preview (a new generation of keys).
 */
import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import { normaliseHeader } from '../../off-portal-payments/off-portal-payments.parse';
import { AllocationRuleError, allocationChain } from './allocation.rules';
import { SCRATCH_MOVE_MAX } from './dto/scratch-allocation.dto';

/** Most NON-BLANK data rows in one file. Each row is its own allocation transaction in the background run (~5k rows ≈ a few minutes). */
export const BULK_ALLOC_MAX_ROWS = 5_000;
/** Most PHYSICAL sheet rows read (blank / formatted rows included) — a huge-sheet guard; beyond it the file is refused, never cut. */
export const BULK_ALLOC_MAX_SHEET_ROWS = 20_000;
/** Rows of a list sent to the screen (counts are always complete; the Excel downloads carry every row). */
export const BULK_ALLOC_SCREEN_MAX = 500;
/** Row numbers named in one duplicate reason. */
const DUP_ROWS_NAMED = 5;
/** A stored reason is cut to this length (the full reason is rebuilt by the run). */
const REASON_MAX = 300;
export const BULK_ALLOC_SHEET = 'Allocations';
export const BULK_ALLOC_HEADERS = ['Employee ID', 'Employee name (optional)', 'Club', 'Number of cards'] as const;

const str = (v: unknown): string => (v == null ? '' : String(v)).replace(/ /g, ' ').trim();
export const keyOf = (s: string): string => s.trim().toUpperCase();
/** Names / club names compared case- and spacing-insensitively. */
export const looseKey = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase();
/** Longest Employee ID read (longer ⇒ refused with a reason, never cut into another person's ID). */
export const EMPLOYEE_CODE_MAX = 64;
/** Stored cell lengths (S1): the preview classifies the STORED values, so the run sees exactly what the preview saw. */
const STORE_MAX = { e: EMPLOYEE_CODE_MAX + 1, m: 120, c: 80, n: 40 } as const;
const cut = (s: string) => (s.length > REASON_MAX ? `${s.slice(0, REASON_MAX - 1)}…` : s);

export interface ParsedBulkRow {
  /** The row's number in the sheet (1-based, as Excel shows it). */
  rowNumber: number;
  employeeCode: string;
  nameRaw: string;
  clubRaw: string;
  countRaw: string;
  /** Hidden / filtered out in Excel. */
  hidden: boolean;
}

export interface ParsedBulkFile {
  fileError: string | null;
  /** Non-blank data rows. */
  rowsInFile: number;
  blankRows: number;
  rows: ParsedBulkRow[];
  sha256: string;
}

type Field = 'employee' | 'name' | 'club' | 'count';
const HEADER_ALIASES: Record<Field, string[]> = {
  employee: ['employee id', 'employee code', 'emp id', 'emp code', 'erp id', 'employee'],
  name: ['employee name', 'name'],
  club: ['club', 'club name'],
  count: ['number of cards', 'no of cards', 'cards', 'card count', 'count', 'quantity'],
};
const FIELD_LABEL: Record<Field, string> = { employee: 'Employee ID', name: 'Employee name', club: 'Club', count: 'Number of cards' };
const USE_TEMPLATE = 'Use the template from this page.';

export function parseBulkAllocationSheet(buf: Buffer): ParsedBulkFile {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const empty = (fileError: string, rowsInFile = 0): ParsedBulkFile => ({ fileError, rowsInFile, blankRows: 0, rows: [], sha256 });
  let ws: XLSX.WorkSheet;
  try {
    // cellStyles: needed for the hidden-row flags. sheetRows: never materialise more than the physical-row guard.
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: false, cellStyles: true, sheetRows: BULK_ALLOC_MAX_SHEET_ROWS + 1 });
    const meta = wb.Workbook?.Sheets ?? [];
    const visible = wb.SheetNames.filter((n) => !meta.find((m) => m.name === n && (m.Hidden ?? 0) !== 0));
    // The template's own sheet when visible (it also carries "How to fill" + "Clubs"), else the first visible sheet.
    const sheet = visible.find((n) => looseKey(n) === looseKey(BULK_ALLOC_SHEET)) ?? visible[0];
    if (!sheet) return empty('The file has no visible sheet.');
    ws = wb.Sheets[sheet];
  } catch {
    return empty(`The file could not be read — upload an Excel file (.xlsx). ${USE_TEMPLATE}`);
  }
  if (!ws?.['!ref']) return empty(`The file has no header row. ${USE_TEMPLATE}`);
  const range = XLSX.utils.decode_range(ws['!ref']);
  const full = ws['!fullref'] ? XLSX.utils.decode_range(ws['!fullref'] as string) : range;
  if (full.e.r > range.e.r) {
    return empty(
      `The sheet runs past row ${BULK_ALLOC_MAX_SHEET_ROWS.toLocaleString('en-IN')} (empty but formatted rows count too) — delete the rows below your data and upload again. No rows were read.`,
    );
  }
  const hiddenRow = (r: number) => !!(ws['!rows'] as Array<{ hidden?: boolean } | undefined> | undefined)?.[r]?.hidden;
  const rowCells = (r: number): string[] => {
    const out: string[] = [];
    for (let c = range.s.c; c <= range.e.c; c++) out.push(str((ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined)?.v));
    return out;
  };
  let headerRow = -1;
  let header: string[] = [];
  for (let r = range.s.r; r <= range.e.r; r++) {
    const cells = rowCells(r);
    if (cells.some((x) => x !== '')) {
      headerRow = r;
      header = cells;
      break;
    }
  }
  if (headerRow < 0) return empty(`The file has no header row. ${USE_TEMPLATE}`);
  const norm = header.map((h) => normaliseHeader(h));
  const col = {} as Record<Field, number>;
  for (const f of Object.keys(HEADER_ALIASES) as Field[]) col[f] = norm.findIndex((h) => h !== '' && HEADER_ALIASES[f].includes(h));
  for (const f of ['employee', 'club', 'count'] as Field[]) {
    if (col[f] < 0) return empty(`The file has no "${FIELD_LABEL[f]}" column. ${USE_TEMPLATE} No rows were read.`);
  }
  const rows: ParsedBulkRow[] = [];
  let blankRows = 0;
  for (let r = headerRow + 1; r <= range.e.r; r++) {
    const cells = rowCells(r);
    const at = (f: Field) => (col[f] >= 0 ? cells[col[f]] ?? '' : '');
    const row = { employeeCode: at('employee'), nameRaw: at('name'), clubRaw: at('club'), countRaw: at('count') };
    if (!row.employeeCode && !row.nameRaw && !row.clubRaw && !row.countRaw) {
      blankRows++;
      continue;
    }
    if (rows.length >= BULK_ALLOC_MAX_ROWS) {
      return empty(`The file has more than ${BULK_ALLOC_MAX_ROWS.toLocaleString('en-IN')} filled rows — split it into smaller files.`, rows.length + 1);
    }
    rows.push({ rowNumber: r + 1, ...row, hidden: hiddenRow(r) });
  }
  if (!rows.length) return empty('The file has no data rows.');
  return { fileError: null, rowsInFile: rows.length, blankRows, rows, sha256 };
}

/** A whole number ≥ 1 and ≤ SCRATCH_MOVE_MAX, or the plain reason it is not. "1,000" / " 12 " are read as numbers. */
export function parseCardCount(raw: string): number | { error: string } {
  const t = raw.replace(/[,\s]/g, '');
  if (!t) return { error: 'Number of cards is blank.' };
  if (!/^\d+(\.0+)?$/.test(t)) return { error: `Number of cards "${raw}" is not a whole number.` };
  const n = Number(t);
  if (!Number.isSafeInteger(n) || n < 1) return { error: 'Number of cards must be at least 1.' };
  if (n > SCRATCH_MOVE_MAX) return { error: `Number of cards ${n.toLocaleString('en-IN')} is above the most one row can move (${SCRATCH_MOVE_MAX.toLocaleString('en-IN')}).` };
  return n;
}

export interface BulkPerson {
  id: string;
  employeeCode: string;
  name: string;
}

export interface BulkEdge {
  id: string;
  reportingToId: string | null;
  deletedAt: Date | null;
  isActive?: boolean;
}

export interface BulkRowResult {
  rowNumber: number;
  employeeCode: string;
  /** The name on record (null when the Employee ID is unknown). */
  employeeName: string | null;
  /** The campaign's club name when matched, else what the file said. */
  clubName: string;
  /** null when the count could not be read. */
  count: number | null;
  status: 'OK' | 'REJECTED';
  reason: string | null;
  warning: string | null;
  salesUserId: string | null;
  clubId: string | null;
}

export interface ClubTotal {
  clubId: string;
  clubName: string;
  /** Σ cards on the rows still to allocate for this club. */
  requested: number;
  inPool: number;
  /** requested − inPool when positive, else 0. */
  short: number;
}

/** Everyone whose Employee ID matches case-insensitively, per upper-cased key (removed people included). */
export type PeopleByKey = Map<string, BulkPerson[]>;

/** S6: exact case first (even when removed); else the single case-insensitive match; else ambiguous / unknown. */
export function resolvePerson(code: string, people: PeopleByKey): BulkPerson | 'AMBIGUOUS' | null {
  const list = people.get(keyOf(code)) ?? [];
  const exact = list.find((p) => p.employeeCode === code.trim());
  if (exact) return exact;
  if (list.length === 1) return list[0];
  return list.length > 1 ? 'AMBIGUOUS' : null;
}

/**
 * Classify every row against the tenant's sales team (people by Employee ID — removed ones included so the reason is
 * exact), today's reporting tree and the campaign's clubs. Same person rules as a single pool allocation
 * (`allocationChain` with a POOL actor: unknown / removed / inactive refused).
 */
export function classifyBulkRows(input: { rows: ParsedBulkRow[]; people: PeopleByKey; edges: BulkEdge[]; clubs: { id: string; name: string }[] }): BulkRowResult[] {
  const clubByKey = new Map(input.clubs.map((c) => [looseKey(c.name), c]));
  const out: BulkRowResult[] = input.rows.map((r) => {
    const base: BulkRowResult = {
      rowNumber: r.rowNumber,
      employeeCode: r.employeeCode,
      employeeName: null,
      clubName: r.clubRaw,
      count: null,
      status: 'REJECTED',
      reason: null,
      warning: null,
      salesUserId: null,
      clubId: null,
    };
    const reasons: string[] = [];
    if (r.hidden) reasons.push('Hidden row (hidden or filtered out in Excel) — unhide it or delete it, then upload again.');
    const person = r.employeeCode && r.employeeCode.length <= EMPLOYEE_CODE_MAX ? resolvePerson(r.employeeCode, input.people) : null;
    if (!r.employeeCode) reasons.push('Employee ID is blank.');
    else if (r.employeeCode.length > EMPLOYEE_CODE_MAX) reasons.push(`Employee ID is longer than ${EMPLOYEE_CODE_MAX} characters — check the cell.`);
    else if (person === 'AMBIGUOUS') reasons.push(`More than one person has Employee ID "${r.employeeCode}" in different capital letters — type it exactly as on record.`);
    else if (!person) reasons.push(`No one with Employee ID "${r.employeeCode}" is in this brand’s sales team.`);
    else {
      base.employeeName = person.name;
      base.salesUserId = person.id;
      try {
        allocationChain({ kind: 'POOL' }, person.id, input.edges);
      } catch (e) {
        if (!(e instanceof AllocationRuleError)) throw e;
        const who = `${person.name} (${person.employeeCode})`;
        reasons.push(
          e.code === 'TARGET_REMOVED'
            ? `${who} has been removed from the sales team — cards cannot be allocated to them.`
            : e.code === 'TARGET_INACTIVE'
              ? `${who} is inactive — cards cannot be allocated to them.`
              : e.code === 'UNKNOWN_USER'
                ? `No one with Employee ID "${r.employeeCode}" is in this brand’s sales team.`
                : `${who}: ${e.message}`,
        );
      }
      if (r.nameRaw && looseKey(r.nameRaw) !== looseKey(person.name)) {
        base.warning = cut(`The name in the file ("${r.nameRaw}") differs from the name on record ("${person.name}") — check the Employee ID.`);
      }
    }
    const club = r.clubRaw ? clubByKey.get(looseKey(r.clubRaw)) : undefined;
    if (!r.clubRaw) reasons.push('Club is blank (see the "Clubs" sheet of the template).');
    else if (!club) reasons.push(`Club "${r.clubRaw}" is not in this campaign (see the "Clubs" sheet of the template).`);
    else {
      base.clubId = club.id;
      base.clubName = club.name;
    }
    const n = parseCardCount(r.countRaw);
    if (typeof n === 'number') base.count = n;
    else reasons.push(n.error);
    if (reasons.length) return { ...base, reason: cut(reasons.join(' ')) };
    return { ...base, status: 'OK' };
  });

  // Duplicates: the same person + club on more than one row (judged on rows whose person and club were recognised).
  const groups = new Map<string, BulkRowResult[]>();
  for (const r of out) {
    if (!r.salesUserId || !r.clubId) continue;
    const k = `${r.salesUserId}|${r.clubId}`;
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const named = g.slice(0, DUP_ROWS_NAMED).map((x) => x.rowNumber).join(', ');
    const more = g.length > DUP_ROWS_NAMED ? ` … and ${g.length - DUP_ROWS_NAMED} more` : '';
    const dup = `Employee ID ${g[0].employeeCode} appears ${g.length} times for club ${g[0].clubName} (rows ${named}${more}). Put ONE row per person and club with the total — none of these rows is allocated.`;
    for (const r of g) {
      r.status = 'REJECTED';
      r.reason = cut(r.reason ? `${r.reason} ${dup}` : dup);
    }
  }
  return out;
}

/** Per club: Σ cards of `rows` (rows to allocate) vs the pool (every club of the campaign, so the table is complete). */
export function clubTotals(rows: BulkRowResult[], clubs: { id: string; name: string }[], inPool: Map<string, number>): ClubTotal[] {
  const req = new Map<string, number>();
  for (const r of rows) if (r.status === 'OK' && r.clubId) req.set(r.clubId, (req.get(r.clubId) ?? 0) + (r.count ?? 0));
  return clubs.map((c) => {
    const requested = req.get(c.id) ?? 0;
    const pool = inPool.get(c.id) ?? 0;
    return { clubId: c.id, clubName: c.name, requested, inPool: pool, short: Math.max(0, requested - pool) };
  });
}

export function shortageMessage(totals: ClubTotal[]): string | null {
  const short = totals.filter((t) => t.short > 0);
  if (!short.length) return null;
  return (
    'The campaign pool does not have enough cards for this file — nothing can be allocated until it fits: ' +
    short.map((t) => `${t.clubName} needs ${t.requested.toLocaleString('en-IN')}, the pool has ${t.inPool.toLocaleString('en-IN')} (short by ${t.short.toLocaleString('en-IN')})`).join('; ') +
    '. Lower the numbers or add cards to the pool, then preview again. If you make a new file, put in it only the rows still to ' +
    'allocate — rows whose person and club already received cards from a bulk file are warned about before you confirm.'
  );
}

// ── Keys (B1) ─────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The FILE's identity for its row keys (re-audit S1): a SHA-256 of what each row allocates — row number, Employee ID,
 * club, number of cards — normalised (case / spacing / "1,000"), NOT of the raw bytes. So the same rows re-saved in Excel
 * (new bytes) are recognised as the same file; the optional name column and hidden flags do not change it. The raw
 * byte SHA only binds a preview to its confirm.
 */
export function bulkFileKey(rows: ParsedBulkRow[]): string {
  const canon = [...rows]
    .sort((a, b) => a.rowNumber - b.rowNumber)
    .map((r) => `${r.rowNumber}|${keyOf(r.employeeCode)}|${looseKey(r.clubRaw)}|${r.countRaw.replace(/[,\s]/g, '').replace(/\.0+$/, '')}`)
    .join('\n');
  return createHash('sha256').update(canon).digest('hex');
}

/** Prefix of every row key of one FILE (campaign-scoped by the allocation table) and generation. */
export function bulkKeyPrefix(fileSha256: string, generation: number): string {
  return `bulk-${fileSha256}-g${generation}-r`;
}
/** The allocation idempotency key of one row: stable across previews of the same file (≤ 100 chars, [A-Za-z0-9_-]). */
export function bulkRowKey(fileSha256: string, generation: number, rowNumber: number): string {
  return `${bulkKeyPrefix(fileSha256, generation)}${rowNumber}`;
}
const KEY_RE = /^bulk-([0-9a-f]{64})-g(\d+)-r(\d+)$/;
export function parseBulkRowKey(key: string): { sha: string; generation: number; rowNumber: number } | null {
  const m = KEY_RE.exec(key);
  return m ? { sha: m[1], generation: Number(m[2]), rowNumber: Number(m[3]) } : null;
}

// ── Preview → run (S2) ────────────────────────────────────────────────────────────────────────────────────────────

/** A parsed row as stored on the preview (the run re-classifies it against the live team; the file is not needed). */
export interface StoredRow {
  r: number;
  e: string;
  m: string;
  c: string;
  n: string;
  h?: 1;
}
/** A row that was OK at preview: who, which club, how many. */
export interface OkEntry {
  r: number;
  u: string;
  c: string;
  n: number;
}

export const toStored = (rows: ParsedBulkRow[]): StoredRow[] =>
  rows.map((x) => ({
    r: x.rowNumber,
    e: x.employeeCode.slice(0, STORE_MAX.e),
    m: x.nameRaw.slice(0, STORE_MAX.m),
    c: x.clubRaw.slice(0, STORE_MAX.c),
    n: x.countRaw.slice(0, STORE_MAX.n),
    ...(x.hidden ? { h: 1 as const } : {}),
  }));
/** The rows exactly as they will be stored — the preview classifies and keys THESE (S1: no preview/confirm mismatch). */
export const asStored = (rows: ParsedBulkRow[]): ParsedBulkRow[] => fromStored(toStored(rows));
export const fromStored = (rows: StoredRow[]): ParsedBulkRow[] =>
  rows.map((x) => ({ rowNumber: x.r, employeeCode: x.e, nameRaw: x.m, clubRaw: x.c, countRaw: x.n, hidden: x.h === 1 }));
export const okEntries = (rows: BulkRowResult[]): OkEntry[] =>
  rows.filter((x) => x.status === 'OK').map((x) => ({ r: x.rowNumber, u: x.salesUserId!, c: x.clubId!, n: x.count! }));
export function okHash(entries: OkEntry[]): string {
  const canon = [...entries].sort((a, b) => a.r - b.r).map((x) => `${x.r}|${x.u}|${x.c}|${x.n}`).join('\n');
  return createHash('sha256').update(canon).digest('hex');
}

export interface NotAppliedRow {
  rowNumber: number;
  employeeCode: string;
  employeeName: string | null;
  clubName: string;
  count: number | null;
  reason: string;
}

export const CHANGED_SINCE_PREVIEW = 'Changed since the preview — not allocated. Preview the file again to include it.';

/**
 * What a run does with each row (S2): allocate only rows that were OK at preview AND are still OK with the SAME person,
 * club and count; rows this file+generation already allocated are "already done"; everything else is listed.
 */
export function planBulkRun(input: { now: BulkRowResult[]; okAtPreview: OkEntry[]; doneRows: Set<number> }) {
  const ok = new Map(input.okAtPreview.map((x) => [x.r, x]));
  const apply: BulkRowResult[] = [];
  const done: BulkRowResult[] = [];
  const notApplied: NotAppliedRow[] = [];
  const na = (r: BulkRowResult, reason: string) =>
    notApplied.push({ rowNumber: r.rowNumber, employeeCode: r.employeeCode, employeeName: r.employeeName, clubName: r.clubName, count: r.count, reason: cut(reason) });
  for (const r of input.now) {
    if (input.doneRows.has(r.rowNumber)) {
      done.push(r);
      continue;
    }
    const p = ok.get(r.rowNumber);
    if (r.status === 'OK') {
      if (p && p.u === r.salesUserId && p.c === r.clubId && p.n === r.count) apply.push(r);
      else na(r, CHANGED_SINCE_PREVIEW);
    } else {
      na(r, p ? `Changed since the preview: ${r.reason ?? 'not allocatable now.'}` : (r.reason ?? 'Not allocated.'));
    }
  }
  return { apply, done, notApplied };
}

export const NOT_APPLIED_HEADERS = ['Row', 'Employee ID', 'Employee name', 'Club', 'Number of cards', 'Why not allocated'] as const;

export function notAppliedCells(rows: NotAppliedRow[]): (string | number)[][] {
  return [...rows].sort((a, b) => a.rowNumber - b.rowNumber).map((r) => [r.rowNumber, r.employeeCode, r.employeeName ?? '', r.clubName, r.count ?? '', r.reason]);
}
