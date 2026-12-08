/**
 * Scratch cards — HO approvals, the PURE half (WP-B1; SCRATCH-CARD-MODULE-DESIGN.md §1 Phase 1b, §5.2 *1b*, §6 M9).
 * No DB here: decision / remark checks, the APPROVED-message trigger rule, the Excel export rows and the import
 * parser + row classifier.
 *
 * Import rules (design §5.2 — fixes old D2/D3/D4):
 *  - ONLY the decision (APPROVED / REJECTED) and its remark are read from the sheet, matched by card number +
 *    redemption ref. Status, amount, phone and every other column are NEVER read.
 *  - Every row that is not applied is listed with its reason (owner: no silent pass-through). Rows with an empty
 *    Decision cell are reported as "no decision" (the card stays as it is).
 *  - A card with a decision on more than one row refuses every one of those rows (we can't know which is right).
 *  - A decided card is never changed: the same decision again = "already done", a different one = refused.
 *
 * Formula safety: the export rows are written with `buildXlsx` (cellSafe on every string cell + header).
 */
import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import { normaliseHeader } from '../../off-portal-payments/off-portal-payments.parse';
import { paiseToRupees } from '../../common/money';
import { istDateTimeCell, formatDateIST } from '../../common/ist-date';
import { outletIdDisplay } from '../outlets/outlet-mapping';

export type ApprovalDecision = 'APPROVED' | 'REJECTED';

/** Remark length cap (single decision and sheet). */
export const APPROVAL_REMARK_MAX = 500;
/** Rows per import file. */
export const APPROVAL_IMPORT_MAX_ROWS = 50_000;
/** Rows per export file (one per issued card). Over this the export refuses loudly — filter by status first. */
export const APPROVAL_EXPORT_MAX_ROWS = 100_000;

/** Cell text, trimmed; a non-breaking space (U+00A0, common in pasted Excel cells) counts as a plain space. */
const str = (v: unknown): string => (v == null ? '' : String(v)).replace(/ /g, ' ').trim();
const keyOf = (s: string): string => s.trim().toUpperCase();

/** null = blank (no decision); a decision; or a reason it can't be read. Only APPROVED / REJECTED are accepted. */
export function parseApprovalDecision(raw: unknown): ApprovalDecision | null | { error: string } {
  const s = str(raw);
  if (!s) return null;
  const k = s.toUpperCase();
  if (k === 'APPROVED' || k === 'APPROVE') return 'APPROVED';
  if (k === 'REJECTED' || k === 'REJECT') return 'REJECTED';
  return { error: `Decision "${s.slice(0, 40)}" is not understood — write APPROVED or REJECTED, or leave it empty to decide later.` };
}

/** Remark rules: trimmed, at most APPROVAL_REMARK_MAX characters, REQUIRED for a rejection (design §5.2). */
export function checkDecision(decision: ApprovalDecision, rawRemark: unknown): { remark: string | null } | { error: string } {
  const remark = str(rawRemark);
  if (remark.length > APPROVAL_REMARK_MAX) return { error: `The remark is longer than ${APPROVAL_REMARK_MAX} characters.` };
  if (decision === 'REJECTED' && !remark) return { error: 'A rejection needs a remark — write why the card is rejected.' };
  return { remark: remark || null };
}

/**
 * APPROVED outlet message (M9, OQ-6): once per redemption, when NO card of the redemption is PENDING and at least one
 * is APPROVED — even after campaign close and even if the outlet never scratched. All-rejected ⇒ no message.
 */
export function approvalMessageDue(r: { pending: number; approved: number; notified: boolean }): boolean {
  return r.pending === 0 && r.approved > 0 && !r.notified;
}

// ── Export ────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ApprovalExportSource {
  cardNumber: string;
  ref: string;
  redeemedAt: Date;
  outletCode: string;
  outletName: string | null;
  inList: boolean;
  repName: string;
  repCode: string;
  club: string;
  amountPaise: bigint | null;
  revealed: boolean;
  upiCaptured: boolean;
  approvalStatus: string | null;
  approvalRemark: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  /** "Outlet beats + ISR mapping" switch ON only. */
  beatName?: string | null;
  mappedIsr?: string | null;
}

/**
 * Export headers for this client: with the "Outlet beats + ISR mapping" switch ON, "Beat name" + "Mapped ISR" go right
 * after "Outlet name" (owner 2026-12-08). The import reads columns by NAME, so the extra columns are ignored on upload.
 */
export function approvalExportHeaders(mapping = false): string[] {
  const hs: string[] = [...APPROVAL_EXPORT_HEADERS];
  if (!mapping) return hs;
  const at = hs.indexOf('Outlet name') + 1;
  return [...hs.slice(0, at), 'Beat name', 'Mapped ISR', ...hs.slice(at)];
}

const STATUS_WORD: Record<string, string> = { PENDING: 'Awaiting approval', APPROVED: 'Approved', REJECTED: 'Rejected' };
export const NOT_IN_LIST_CELL = 'Yes — not in the uploaded outlet list';

/** The columns the import reads back (the rest are for the reader only). */
export const APPROVAL_EXPORT_HELP = [
  'Fill in the "Decision" column with APPROVED or REJECTED (a rejection needs a "Decision remark"), then upload the file.',
  'Only "Card number", "Redemption ref", "Decision" and "Decision remark" are read. Amounts, status and every other column are ignored.',
  'Leave "Decision" empty to decide later. A card that is already approved or rejected cannot be changed.',
  'Check each "Not in list" outlet against your own sales records before approving.',
];

/** Export column order (the streaming writer and the object form share it). */
export const APPROVAL_EXPORT_HEADERS = [
  'Card number',
  'Redemption ref',
  'Redeemed on',
  'Outlet ID',
  'Outlet name',
  'Not in list',
  'Rep',
  'Rep code',
  'Club',
  'Amount (₹)',
  'Scratched',
  'UPI given',
  'Approval status',
  'Current remark',
  'Decided by',
  'Decided on',
  'Decision',
  'Decision remark',
] as const;

/** One export row as cells, in `approvalExportHeaders(mapping)` order. */
export function approvalExportCells(r: ApprovalExportSource, mapping = false): Array<string | number> {
  const cells = approvalExportCellsBase(r);
  if (!mapping) return cells;
  const at = APPROVAL_EXPORT_HEADERS.indexOf('Outlet name') + 1;
  return [...cells.slice(0, at), r.beatName ?? '', r.mappedIsr ?? 'Unmapped', ...cells.slice(at)];
}

function approvalExportCellsBase(r: ApprovalExportSource): Array<string | number> {
  return [
    r.cardNumber,
    r.ref,
    istDateTimeCell(r.redeemedAt),
    // A rep-added outlet with no ID yet ("Outlet beats + ISR mapping"): "— (new, no ID yet)", never a blank cell.
    outletIdDisplay(r.outletCode),
    r.outletName ?? '',
    r.inList ? 'No' : NOT_IN_LIST_CELL,
    r.repName,
    r.repCode,
    r.club,
    r.amountPaise == null ? '' : paiseToRupees(r.amountPaise),
    r.revealed ? 'Yes' : 'No',
    r.upiCaptured ? 'Yes' : 'No',
    r.approvalStatus ? (STATUS_WORD[r.approvalStatus] ?? r.approvalStatus) : '',
    r.approvalRemark ?? '',
    r.decidedBy ?? '',
    r.decidedAt ? formatDateIST(r.decidedAt) : '',
    '',
    '',
  ];
}

export function buildApprovalExportRows(src: ApprovalExportSource[]): Record<string, unknown>[] {
  return src.map((r) => {
    const cells = approvalExportCells(r);
    return Object.fromEntries(APPROVAL_EXPORT_HEADERS.map((h, i) => [h, cells[i]]));
  });
}

// ── Import: what the screen gets back (owner: no silent pass-through, but never 50k rows in one reply) ────────────

/** At most this many skipped rows and this many no-decision rows are sent to the screen — the counts are complete and
 * the FULL list is the "Download rows not applied" Excel (built on the server). */
export const APPROVAL_SCREEN_LIST_MAX = 200;

export const NO_DECISION_REASON = 'No decision entered — the card was left as it is.';
export const NOT_APPLIED_HEADERS = ['Row in file', 'Card number', 'Redemption ref', 'Decision', 'Result', 'Reason'] as const;

/** Every row not applied (refused / already done / no decision), sorted by row — cells for the server-built Excel. */
export function notAppliedCells(
  skipped: Array<Pick<ApprovalSkippedRow, 'rowNumber' | 'cardNumber' | 'ref' | 'decision' | 'kind' | 'reason'>>,
  noDecision: Array<{ rowNumber: number; cardNumber: string }>,
): Array<Array<string | number>> {
  return [
    ...skipped.map((s) => [s.rowNumber, s.cardNumber, s.ref, s.decision, s.kind === 'ALREADY_DONE' ? 'Already done' : 'Refused', s.reason]),
    ...noDecision.map((n) => [n.rowNumber, n.cardNumber, '', '', 'No decision', NO_DECISION_REASON]),
  ].sort((a, b) => Number(a[0]) - Number(b[0]));
}

/** Screen-sized lists + complete counts. */
export function capForScreen<T>(rows: T[], max = APPROVAL_SCREEN_LIST_MAX): { shown: T[]; total: number; truncated: boolean } {
  return { shown: rows.slice(0, max), total: rows.length, truncated: rows.length > max };
}

// ── The outlet's "approved" message on the approvals screen (§10A delivery + the never-sent rule) ────────────────

/** A QUEUED message that the messenger CLAIMED (attemptedAt set) this long ago and never finished = never sent. */
export const APPROVED_NEVER_SENT_AFTER_MS = 2 * 60_000;
export const APPROVED_RESEND_HINT = 'Gifsy can re-send it from Payments → Outlet messages.';

export interface ApprovedMessageView {
  /** Effective status: QUEUED / NEVER_SENT / SENT (waiting for report) / SENT_UNTRACKED / SENT_REPORT_GONE / NO_REPORT /
   * DELIVERED / READ / FAILED / NOT_CONFIGURED / INVALID_RECIPIENT. */
  status: string;
  error: string | null;
  createdAt: Date;
  sentAt: Date | null;
  /** true = the outlet did not / may not get it (failed, not delivered, never sent, no report after 24 h). */
  problem: boolean;
  /** Plain words on what can be done about a problem (null when nothing is wrong). */
  hint: string | null;
}

const PROBLEM = ['FAILED', 'NOT_CONFIGURED', 'INVALID_RECIPIENT', 'NO_REPORT', 'NEVER_SENT'];

/**
 * The approvals row's message cell. `effective` = scratch-delivery-status `effectiveDelivery` of the row (receipt
 * applied). Never-sent: still QUEUED although the messenger claimed it (attemptedAt) over 2 minutes ago — a QUEUED
 * row not yet claimed is simply waiting for the 30-second drain.
 */
export function approvedMessageView(
  m: { status: string; createdAt: Date; sentAt: Date | null; attemptedAt: Date | null },
  effective: { status: string; error: string | null },
  now: number,
): ApprovedMessageView {
  const neverSent = m.status === 'QUEUED' && m.attemptedAt != null && now - m.attemptedAt.getTime() > APPROVED_NEVER_SENT_AFTER_MS;
  const status = neverSent ? 'NEVER_SENT' : effective.status;
  const error = neverSent ? 'Never sent — the send step started but did not finish.' : effective.error;
  const problem = PROBLEM.includes(status);
  return { status, error, createdAt: m.createdAt, sentAt: m.sentAt, problem, hint: problem ? APPROVED_RESEND_HINT : null };
}

// ── Import: parse ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface ParsedApprovalRow {
  rowNumber: number;
  cardNumber: string;
  cardKey: string;
  ref: string;
  refKey: string;
  decisionRaw: string;
  remarkRaw: string;
}

export interface ParsedApprovalFile {
  /** Whole-file problem — set ⇒ rows is empty. */
  fileError: string | null;
  rowsInFile: number;
  blankRows: number;
  rows: ParsedApprovalRow[];
  sha256: string;
}

type Field = 'card' | 'ref' | 'decision' | 'remark';
const HEADER_ALIASES: Record<Field, string[]> = {
  card: ['card number', 'card no', 'card'],
  ref: ['redemption ref', 'redemption reference', 'redemption', 'ref', 'reference'],
  decision: ['decision', 'your decision'],
  remark: ['decision remark', 'remark for decision'],
};
const FIELD_LABEL: Record<Field, string> = { card: 'Card number', ref: 'Redemption ref', decision: 'Decision', remark: 'Decision remark' };

export function parseApprovalSheet(buf: Buffer): ParsedApprovalFile {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const empty = (fileError: string, rowsInFile = 0): ParsedApprovalFile => ({ fileError, rowsInFile, blankRows: 0, rows: [], sha256 });
  let data: unknown[][];
  try {
    // sheetRows: never materialise more than header + limit + 1 rows (huge-sheet guard, like the outlet upload).
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: false, sheetRows: APPROVAL_IMPORT_MAX_ROWS + 2 });
    const sheet = wb.SheetNames[0];
    if (!sheet) return empty('The file has no sheet.');
    data = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheet], { header: 1, defval: '', raw: true }) as unknown[][];
  } catch {
    return empty('The file could not be read — upload the approvals Excel file you downloaded from this page.');
  }
  if (!data.length || (data[0] ?? []).every((c) => str(c) === '')) {
    return empty('The file has no header row — upload the approvals Excel file you downloaded from this page.');
  }
  const norm = (data[0] ?? []).map((h) => normaliseHeader(str(h)));
  const col = {} as Record<Field, number>;
  for (const f of Object.keys(HEADER_ALIASES) as Field[]) col[f] = norm.findIndex((h) => h !== '' && HEADER_ALIASES[f].includes(h));
  for (const f of ['card', 'ref', 'decision'] as Field[]) {
    if (col[f] < 0) return empty(`The file has no "${FIELD_LABEL[f]}" column — use the approvals Excel file from this page. No rows were read.`, Math.max(0, data.length - 1));
  }
  if (data.length < 2) return empty('The file has no data rows.');
  if (data.length - 1 > APPROVAL_IMPORT_MAX_ROWS) {
    return empty(`The file has more than ${APPROVAL_IMPORT_MAX_ROWS.toLocaleString('en-IN')} rows — split it into smaller files.`, data.length - 1);
  }
  const cell = (row: unknown[], f: Field): string => (col[f] >= 0 ? str(row[col[f]]) : '');
  const rows: ParsedApprovalRow[] = [];
  let blankRows = 0;
  for (let i = 1; i < data.length; i++) {
    const row = (data[i] ?? []) as unknown[];
    const cardNumber = cell(row, 'card');
    const ref = cell(row, 'ref');
    const decisionRaw = cell(row, 'decision');
    const remarkRaw = cell(row, 'remark');
    if (!cardNumber && !ref && !decisionRaw && !remarkRaw) {
      blankRows++;
      continue;
    }
    rows.push({ rowNumber: i + 1, cardNumber, cardKey: keyOf(cardNumber), ref, refKey: keyOf(ref), decisionRaw, remarkRaw });
  }
  return { fileError: null, rowsInFile: data.length - 1, blankRows, rows, sha256 };
}

// ── Import: classify against the DB ───────────────────────────────────────────────────────────────────────────────

export interface ApprovalCardInfo {
  id: string;
  cardNumber: string;
  status: string;
  redemptionId: string | null;
  ref: string | null;
  approvalStatus: string | null;
  approvedAt: Date | null;
  amountPaise: bigint | null;
}

export interface ApprovalToApply {
  rowNumber: number;
  cardId: string;
  cardNumber: string;
  redemptionId: string;
  ref: string;
  decision: ApprovalDecision;
  remark: string | null;
  amountPaise: bigint;
}

export interface ApprovalSkippedRow {
  rowNumber: number;
  cardNumber: string;
  ref: string;
  decision: string;
  /** REFUSED = a problem with the row; ALREADY_DONE = the card already has that decision (nothing to change). */
  kind: 'REFUSED' | 'ALREADY_DONE';
  reason: string;
}

export interface ClassifiedApprovalRows {
  apply: ApprovalToApply[];
  skipped: ApprovalSkippedRow[];
  noDecision: { rowNumber: number; cardNumber: string }[];
}

const WORD: Record<ApprovalDecision, string> = { APPROVED: 'approved', REJECTED: 'rejected' };

/** `cards` = the campaign's cards found for the file's card numbers, keyed by UPPER-case card number. */
export function classifyApprovalRows(rows: ParsedApprovalRow[], cards: Map<string, ApprovalCardInfo>): ClassifiedApprovalRows {
  const apply: ApprovalToApply[] = [];
  const skipped: ApprovalSkippedRow[] = [];
  const noDecision: { rowNumber: number; cardNumber: string }[] = [];
  const refuse = (r: ParsedApprovalRow, reason: string, kind: ApprovalSkippedRow['kind'] = 'REFUSED') =>
    skipped.push({ rowNumber: r.rowNumber, cardNumber: r.cardNumber, ref: r.ref, decision: r.decisionRaw, kind, reason });

  // Rows with a decision, per card — a card decided on two rows refuses both.
  const withDecision = rows.filter((r) => r.decisionRaw !== '');
  const rowsPerCard = new Map<string, number[]>();
  for (const r of withDecision) if (r.cardKey) rowsPerCard.set(r.cardKey, [...(rowsPerCard.get(r.cardKey) ?? []), r.rowNumber]);

  for (const r of rows) {
    const d = parseApprovalDecision(r.decisionRaw);
    if (d === null) {
      noDecision.push({ rowNumber: r.rowNumber, cardNumber: r.cardNumber });
      continue;
    }
    if (typeof d === 'object') {
      refuse(r, d.error);
      continue;
    }
    if (!r.cardNumber) {
      refuse(r, 'Card number is missing.');
      continue;
    }
    if (!r.ref) {
      refuse(r, 'Redemption ref is missing — it must match the card (it is checked so a row can’t approve the wrong card).');
      continue;
    }
    const same = rowsPerCard.get(r.cardKey) ?? [];
    if (same.length > 1) {
      refuse(r, `Card ${r.cardNumber} has a decision on more than one row (rows ${same.join(', ')}) — keep one row per card.`);
      continue;
    }
    const checked = checkDecision(d, r.remarkRaw);
    if ('error' in checked) {
      refuse(r, checked.error);
      continue;
    }
    const c = cards.get(r.cardKey);
    if (!c) {
      refuse(r, `Card ${r.cardNumber} is not a card of this campaign.`);
      continue;
    }
    if (c.status !== 'ISSUED' || !c.redemptionId || !c.ref || c.amountPaise == null) {
      refuse(r, `Card ${c.cardNumber} has not been given to an outlet yet — only cards sent to an outlet can be approved or rejected.`);
      continue;
    }
    if (keyOf(c.ref) !== r.refKey) {
      refuse(r, `Redemption ref "${r.ref}" does not match card ${c.cardNumber} (its redemption is ${c.ref}) — check the row.`);
      continue;
    }
    if (c.approvalStatus !== 'PENDING') {
      const when = c.approvedAt ? ` on ${formatDateIST(c.approvedAt)}` : '';
      if (c.approvalStatus === d) {
        refuse(r, `Already ${WORD[d]}${when} — nothing to change.`, 'ALREADY_DONE');
      } else {
        const was = c.approvalStatus === 'APPROVED' || c.approvalStatus === 'REJECTED' ? WORD[c.approvalStatus] : String(c.approvalStatus).toLowerCase();
        refuse(r, `Card ${c.cardNumber} was already ${was}${when} — a decision can’t be changed.`);
      }
      continue;
    }
    apply.push({
      rowNumber: r.rowNumber,
      cardId: c.id,
      cardNumber: c.cardNumber,
      redemptionId: c.redemptionId,
      ref: c.ref,
      decision: d,
      remark: checked.remark,
      amountPaise: c.amountPaise,
    });
  }
  skipped.sort((a, b) => a.rowNumber - b.rowNumber);
  return { apply, skipped, noDecision };
}
