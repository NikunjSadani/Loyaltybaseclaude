/**
 * Scratch cards — payouts, the PURE half (WP-B2; SCRATCH-CARD-MODULE-DESIGN.md §5.2 *1b*, §5.2a, §6 M9 / OQ-17).
 * No DB here: export codes, the payment-file rows, the result-file parser and the row classifier that enforces the
 * §5.2a state machine, plus the CREDITED-message trigger rule.
 *
 * §5.2a (followed exactly):
 *   NONE ──export──▶ EXPORTED ──import PAID──▶ PAID ──import RETURNED (bank return, reason)──▶ FAILED
 *                       └──import FAILED (reason, incl. "file not sent to bank")──▶ FAILED ──re-export──▶ EXPORTED
 *   Import ALLOWED: EXPORTED → PAID / FAILED (the open membership gets the outcome; RETURNED on an EXPORTED card reads
 *   as FAILED), PAID → FAILED only from a row whose status is RETURNED (owner 2026-12-03 — a plain FAILED row on a PAID
 *   card is refused: "card is paid — write RETURNED if the bank sent the money back"; reason required), and (owner
 *   2026-12-02/03) FAILED → PAID "correction" — only when the card has NO open membership in any export, with UTR +
 *   paid date + matching amount (no reason needed since 2026-12-03); the outcome of the export it FAILED in becomes
 *   PAID. Everything else is refused and listed with its reason: unknown card/ref pair; card NONE; PAID → PAID with a
 *   different UTR; FAILED → PAID from an older export whose outcome is FAILED while the card sits in a newer open export
 *   ("card is in two unreconciled exports …"); amount in the sheet ≠ card amount; a blank "Export code" for a card that
 *   has been in more than one payment file (owner 2026-12-03); a UTR that is not ≥ 6 letters/digits, is on another row
 *   of the file, is already recorded for another card of the tenant (live paid), or was RETURNED by the bank for this
 *   card (owner 2026-12-03). A card this SAME file already changed (an earlier upload of it — `appliedFromThisFile`) is
 *   "already done", whatever its state now (per-row idempotency: re-uploading a file after a failed part applies only
 *   the rest). Rows are matched on card number AND redemption ref; the export code column is optional for a card that
 *   was in exactly one payment file. "Paid on" is never refused except before 2015-04-01 — the preview lists dates per
 *   day / FY and warns about dates before the file's creation day or in the future (`payoutDatesSummary`).
 *
 * Formula safety: rows are written with `buildXlsx` (cellSafe on every string cell).
 */
import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import { normaliseHeader, parseAmountCell } from '../../off-portal-payments/off-portal-payments.parse';
import { financialYear, istDayStartInstant, parseDateCell } from '../../tds/tds.helpers';
import { formatINR, paiseToRupees } from '../../common/money';
import { formatDateIST, istDateKey } from '../../common/ist-date';
import { outletIdDisplay } from '../outlets/outlet-mapping';

/** Most cards in one payment file (bank upload limits; more eligible cards ⇒ another file). */
export const PAYOUT_EXPORT_MAX_ROWS = 10_000;
/**
 * Rows per result (UTR / status) file (applied in parts of ≤ PAYOUT_IMPORT_PART_CARDS cards). Owner 2026-12-03: the apply
 * runs in the BACKGROUND through the Downloads (exports) worker — 2 GiB, 1-hour task — so the limit is no longer the
 * ~100 s proxy cut. 50,000 rows ≈ 7.4 MiB as Excel saves it: under the shared 10 MiB upload cap and the 15 MB proxy
 * limit. Local bench (test/scratch-payouts-bench.e2e-spec.ts): 10,000 rows = 27.7 s ⇒ 50,000 ≈ 2.5 min local, ~7 min
 * on Cloud SQL — far inside the worker's hour. Payment FILES stay at PAYOUT_EXPORT_MAX_ROWS (10,000 cards).
 */
export const PAYOUT_IMPORT_MAX_ROWS = 50_000;
/** Cards per import part (each part = one transaction; all cards of one redemption stay in the same part). */
export const PAYOUT_IMPORT_PART_CARDS = 500;
export const PAYOUT_REASON_MAX = 300;
export const PAYOUT_UTR_MAX = 64;
/** A UTR is at least this many letters / digits (after removing spaces) — owner 2026-12-03. */
export const PAYOUT_UTR_MIN = 6;
/** UPI-correction reason: at least this many characters (design §5.2b). */
export const UPI_CORRECTION_REASON_MIN = 5;
export const UPI_CORRECTION_REASON_MAX = 500;

const str = (v: unknown): string => (v == null ? '' : String(v)).replace(/ /g, ' ').trim();
const keyOf = (s: string): string => s.trim().toUpperCase();
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

// ── export codes ──────────────────────────────────────────────────────────────────────────────────────────────────

/** `PAY-<campaignCode>-<seq>` (design §2.3). */
export function exportCodeOf(campaignCode: string, seq: number): string {
  return `PAY-${campaignCode}-${seq}`;
}

/** The seq of an export code of THIS campaign, or null (blank / malformed / another campaign's code). */
export function parseExportCode(raw: string, campaignCode: string): number | null {
  const m = /^PAY-(.+)-(\d{1,9})$/i.exec(raw.trim());
  if (!m || keyOf(m[1]) !== keyOf(campaignCode)) return null;
  const n = Number(m[2]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function payoutFileName(code: string): string {
  return `scratch-payout-${code}.xlsx`;
}

// ── the payment file ──────────────────────────────────────────────────────────────────────────────────────────────

export interface PayoutExportSource {
  exportCode: string;
  cardNumber: string;
  ref: string;
  outletCode: string;
  outletName: string | null;
  upi: string;
  amountPaise: bigint;
  club: string;
}

export const PAYOUT_EXPORT_HELP = [
  'Pay each row to the UPI ID shown, for the amount shown. Do not change the UPI ID or the amount.',
  'After the bank run, fill "Status" with PAID or FAILED for every row, then upload this file on the Payments page.',
  'PAID rows need the "UTR" (at least 6 letters / digits, a different one for every payment) and the "Paid on" date (DD/MM/YYYY). FAILED rows need a "Failure reason" (for example "file not sent to bank" or the bank\'s reason).',
  'Only "Card number", "Redemption ref", "Export code", "Amount", "Status", "UTR", "Paid on" and "Failure reason" are read. Leave "Status" empty for a row you have no result for yet. Keep the "Export code" — a card that was in more than one payment file is refused without it.',
  'A card that was paid but came back from the bank: write RETURNED in "Status" with the reason — it can then be paid in a new file. (FAILED is refused for a paid card.)',
  'A card marked FAILED that the bank did pay after all: upload it as PAID with the UTR and the "Paid on" date — accepted only while the card is not in a newer payment file.',
];

export const PAYOUT_RESULT_COLUMNS = ['Status', 'UTR', 'Paid on', 'Failure reason'] as const;

export function buildPayoutExportRows(src: PayoutExportSource[]): Record<string, unknown>[] {
  return src.map((r) => ({
    'Export code': r.exportCode,
    'Card number': r.cardNumber,
    'Redemption ref': r.ref,
    'Outlet ID': outletIdDisplay(r.outletCode),
    'Outlet name': r.outletName ?? '',
    'UPI ID': r.upi,
    'Amount (₹)': paiseToRupees(r.amountPaise),
    Club: r.club,
    Status: '',
    UTR: '',
    'Paid on': '',
    'Failure reason': '',
  }));
}

// ── the result file: parse ────────────────────────────────────────────────────────────────────────────────────────

export type PayoutOutcomeWord = 'PAID' | 'FAILED';
/** What a result row's "Status" says: RETURNED = a bank return of a PAID card (owner 2026-12-03). */
export type PayoutStatusWord = PayoutOutcomeWord | 'RETURNED';

export interface ParsedPayoutRow {
  rowNumber: number;
  cardNumber: string;
  cardKey: string;
  ref: string;
  refKey: string;
  exportCode: string;
  statusRaw: string;
  utr: string;
  paidOnRaw: unknown;
  amountRaw: unknown;
  reason: string;
}

export interface ParsedPayoutFile {
  fileError: string | null;
  rowsInFile: number;
  blankRows: number;
  rows: ParsedPayoutRow[];
  sha256: string;
}

type Field = 'card' | 'ref' | 'exportCode' | 'status' | 'utr' | 'paidOn' | 'amount' | 'reason';
const HEADER_ALIASES: Record<Field, string[]> = {
  card: ['card number', 'card no', 'card'],
  ref: ['redemption ref', 'redemption reference', 'redemption', 'ref', 'reference'],
  exportCode: ['export code', 'payment file', 'export', 'file code'],
  status: ['status', 'payment status', 'result'],
  utr: ['utr', 'utr number', 'utr no', 'bank reference'],
  paidOn: ['paid on', 'payment date', 'paid date', 'date'],
  amount: ['amount', 'amount rs', 'amount inr'],
  reason: ['failure reason', 'reason', 'remark', 'remarks', 'correction reason'],
};
const FIELD_LABEL: Record<Field, string> = {
  card: 'Card number',
  ref: 'Redemption ref',
  exportCode: 'Export code',
  status: 'Status',
  utr: 'UTR',
  paidOn: 'Paid on',
  amount: 'Amount (₹)',
  reason: 'Failure reason',
};
const REQUIRED: Field[] = ['card', 'ref', 'status', 'amount'];

export function parsePayoutSheet(buf: Buffer): ParsedPayoutFile {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const empty = (fileError: string, rowsInFile = 0): ParsedPayoutFile => ({ fileError, rowsInFile, blankRows: 0, rows: [], sha256 });
  let data: unknown[][];
  try {
    // sheetRows: never materialise more than header + limit + 1 rows (huge-sheet guard).
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: false, sheetRows: PAYOUT_IMPORT_MAX_ROWS + 2 });
    const sheet = wb.SheetNames[0];
    if (!sheet) return empty('The file has no sheet.');
    data = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheet], { header: 1, defval: '', raw: true }) as unknown[][];
  } catch {
    return empty('The file could not be read — upload the payment file you downloaded from this page, with the results filled in.');
  }
  if (!data.length || (data[0] ?? []).every((c) => str(c) === '')) {
    return empty('The file has no header row — upload the payment file you downloaded from this page.');
  }
  const norm = (data[0] ?? []).map((h) => normaliseHeader(str(h)));
  const col = {} as Record<Field, number>;
  for (const f of Object.keys(HEADER_ALIASES) as Field[]) col[f] = norm.findIndex((h) => h !== '' && HEADER_ALIASES[f].includes(h));
  for (const f of REQUIRED) {
    if (col[f] < 0) return empty(`The file has no "${FIELD_LABEL[f]}" column — use the payment file from this page. No rows were read.`, Math.max(0, data.length - 1));
  }
  if (data.length < 2) return empty('The file has no data rows.');
  if (data.length - 1 > PAYOUT_IMPORT_MAX_ROWS) {
    return empty(`The file has more than ${PAYOUT_IMPORT_MAX_ROWS.toLocaleString('en-IN')} rows — split it into smaller files.`, data.length - 1);
  }
  const raw = (row: unknown[], f: Field): unknown => (col[f] >= 0 ? row[col[f]] : '');
  const cell = (row: unknown[], f: Field): string => str(raw(row, f));
  const rows: ParsedPayoutRow[] = [];
  let blankRows = 0;
  for (let i = 1; i < data.length; i++) {
    const row = (data[i] ?? []) as unknown[];
    const r: ParsedPayoutRow = {
      rowNumber: i + 1,
      cardNumber: cell(row, 'card'),
      cardKey: keyOf(cell(row, 'card')),
      ref: cell(row, 'ref'),
      refKey: keyOf(cell(row, 'ref')),
      exportCode: cell(row, 'exportCode'),
      statusRaw: cell(row, 'status'),
      utr: cell(row, 'utr'),
      paidOnRaw: raw(row, 'paidOn'),
      amountRaw: raw(row, 'amount'),
      reason: cell(row, 'reason'),
    };
    if (!r.cardNumber && !r.ref && !r.statusRaw && !r.utr && !r.reason && str(r.amountRaw) === '' && str(r.paidOnRaw) === '') {
      blankRows++;
      continue;
    }
    rows.push(r);
  }
  return { fileError: null, rowsInFile: data.length - 1, blankRows, rows, sha256 };
}

/**
 * null = blank (no result yet); PAID / FAILED / RETURNED; or a reason it can't be read. RETURNED (owner 2026-12-03) is
 * its own word — the only status that turns a PAID card back to FAILED. Accepted spellings are exactly the ones the
 * code accepted before (RETURNED was a FAILED synonym; no new synonyms were added).
 */
export function parsePayoutStatus(raw: string): PayoutStatusWord | null | { error: string } {
  const s = raw.trim();
  if (!s) return null;
  const k = s.toUpperCase().replace(/[^A-Z]/g, '');
  if (['PAID', 'SUCCESS', 'SUCCESSFUL', 'CREDITED', 'COMPLETED'].includes(k)) return 'PAID';
  if (k === 'RETURNED') return 'RETURNED';
  if (['FAILED', 'FAIL', 'FAILURE', 'REJECTED'].includes(k)) return 'FAILED';
  return {
    error: `Status "${s.slice(0, 40)}" is not understood — write PAID, FAILED or RETURNED (a paid card the bank sent back), or leave it empty if there is no result yet.`,
  };
}

/** A UTR as stored / compared: spaces removed, upper-case. */
export function normaliseUtr(raw: string): string {
  return raw.replace(/\s+/g, '').toUpperCase();
}

/** null = a usable UTR; else the plain-words refusal (owner 2026-12-03: ≥ 6, letters and digits only). */
export function utrFormatError(utr: string): string | null {
  if (!utr) return 'A PAID row needs the UTR.';
  if (utr.length > PAYOUT_UTR_MAX) return `The UTR is longer than ${PAYOUT_UTR_MAX} characters.`;
  if (!/^[A-Z0-9]+$/i.test(utr) || utr.length < PAYOUT_UTR_MIN) {
    return `UTR "${utr.slice(0, 40)}" is not a UTR — it must be at least ${PAYOUT_UTR_MIN} letters / digits (no other signs). Check the bank statement.`;
  }
  return null;
}

// ── the result file: classify against the DB ──────────────────────────────────────────────────────────────────────

export interface PayoutMembershipInfo {
  exportId: string;
  seq: number;
  code: string;
  outcome: PayoutOutcomeWord | null;
  outcomeAt: Date | null;
  /** The import that set the outcome (audit of a FAILED → PAID correction). */
  importId?: string | null;
  amountPaise: bigint;
  upiSnapshot: string;
  /** The UTR of this membership's outcome: PAID ⇒ the paid UTR; FAILED after a bank return ⇒ the RETURNED UTR. */
  utr?: string | null;
  /** When the payment file was created (the "Paid on" warning compares the paid date with its IST day). */
  exportCreatedAt?: Date | null;
}

export interface PayoutCardInfo {
  id: string;
  cardNumber: string;
  redemptionId: string | null;
  ref: string | null;
  payoutStatus: 'NONE' | 'EXPORTED' | 'PAID' | 'FAILED';
  currentExportId: string | null;
  amountPaise: bigint | null;
  utr: string | null;
  payoutFailureReason: string | null;
  offPortalPaymentId: string | null;
  /**
   * When the redemption's CREDITED message was actually SENT (null = not sent yet / not sent at all). A card paid
   * after that is "paid after the credited message" (owner 2026-12-03: the SENT time, not the queue time).
   */
  creditedSentAt: Date | null;
  /** Every export the card was ever in, oldest first. */
  memberships: PayoutMembershipInfo[];
  /**
   * Every UTR the bank RETURNED for this card, from its audit history (the import's RETURN rows) — a later FAILED → PAID
   * correction overwrites the membership's UTR, so the membership alone can forget a returned UTR (audit 2026-12-03).
   */
  returnedUtrs?: string[];
}

/** CORRECT = FAILED → PAID through the file (owner 2026-12-02): the card's FAILED export outcome becomes PAID. */
export type PayoutAction = 'PAY' | 'FAIL' | 'RETURN' | 'CORRECT';

export interface PayoutToApply {
  rowNumber: number;
  action: PayoutAction;
  cardId: string;
  cardNumber: string;
  redemptionId: string;
  ref: string;
  amountPaise: bigint;
  /** The membership (export) the outcome is written on. */
  exportId: string;
  exportCode: string;
  upiSnapshot: string;
  /** PAY / CORRECT: the paid UTR; RETURN: the UTR of the payment the bank returned (kept on the membership). */
  utr: string | null;
  /** PAY / CORRECT only: IST calendar day 'YYYY-MM-DD'. */
  paidDay: string | null;
  /** FAIL / RETURN: the failure reason; CORRECT: why the failed card is now paid. */
  reason: string | null;
  /** RETURN only: the card's live 194R register row (B5b voids it). */
  offPortalPaymentId: string | null;
  /** PAY / CORRECT: the redemption's CREDITED message already went out (OQ-17 — no second message). */
  paidAfterCredited: boolean;
  /** PAY / CORRECT: the IST day the payment file (the membership's export) was created — for the dates warning. */
  exportCreatedDay?: string | null;
  /** CORRECT only: the failure reason the card had before (FAILED → PAID). */
  previousFailureReason?: string | null;
  /** Plain-words notes shown with the row (never a refusal). */
  notes: string[];
}

export interface PayoutSkippedRow {
  rowNumber: number;
  cardNumber: string;
  ref: string;
  status: string;
  /** REFUSED = a problem with the row; ALREADY_DONE = the card already has that result (nothing to change). */
  kind: 'REFUSED' | 'ALREADY_DONE';
  /** TWO_EXPORTS = the "card is in two unreconciled exports" double-pay warning (§5.2a); PART_FAILED = its import part
   *  could not be saved (upload the same file again). */
  code?: 'TWO_EXPORTS' | 'PART_FAILED';
  reason: string;
  /** PART_FAILED only: the part number, and whether THIS row's card is the one that stopped the part. */
  part?: number;
  problemCard?: boolean;
}

/** A card the UTR is already recorded on (live paid, this tenant) — keyed by normalised UTR. */
export type PayoutUtrInUse = Map<string, { cardId: string; cardNumber: string }[]>;

export interface ClassifiedPayoutRows {
  apply: PayoutToApply[];
  skipped: PayoutSkippedRow[];
  noStatus: { rowNumber: number; cardNumber: string }[];
}

/** The exact §5.2a wording for the double-pay case. */
export function twoExportsReason(failedCode: string, openCode: string): string {
  return `card is in two unreconciled exports (${failedCode} marked failed, ${openCode} open) — check the bank did not pay twice`;
}

/**
 * Classify every row of a result file. `cards` = the campaign's cards found for the file's card numbers, keyed by
 * UPPER-case card number. `utrInUse` = the tenant's live-paid UTRs for the file's UTRs (DB lookup by the caller).
 */
export function classifyPayoutRows(
  rows: ParsedPayoutRow[],
  cards: Map<string, PayoutCardInfo>,
  ctx: {
    campaignCode: string;
    /** Today's IST day (kept for callers; future paid dates are a preview WARNING since 2026-12-03, not a refusal). */
    todayKey: string;
    /** Card ids an earlier upload of THIS same file already changed (from the import's audit rows) ⇒ already done. */
    appliedFromThisFile?: Set<string>;
    /** Normalised UTR → the cards it is recorded on (live PAID, this tenant, any campaign). */
    utrInUse?: PayoutUtrInUse;
  },
): ClassifiedPayoutRows {
  const apply: PayoutToApply[] = [];
  const skipped: PayoutSkippedRow[] = [];
  const noStatus: { rowNumber: number; cardNumber: string }[] = [];
  const refuse = (r: ParsedPayoutRow, reason: string, extra: Partial<PayoutSkippedRow> = {}) =>
    skipped.push({ rowNumber: r.rowNumber, cardNumber: r.cardNumber, ref: r.ref, status: r.statusRaw, kind: 'REFUSED', reason, ...extra });
  const done = (r: ParsedPayoutRow, reason: string) =>
    skipped.push({ rowNumber: r.rowNumber, cardNumber: r.cardNumber, ref: r.ref, status: r.statusRaw, kind: 'ALREADY_DONE', reason });

  // A card with a result on more than one row refuses every one of those rows (we can't know which is right).
  const rowsPerCard = new Map<string, number[]>();
  for (const r of rows) if (r.cardKey && r.statusRaw) rowsPerCard.set(r.cardKey, [...(rowsPerCard.get(r.cardKey) ?? []), r.rowNumber]);
  // A UTR on more than one PAID row of the file refuses every one of those rows (owner 2026-12-03).
  const rowsPerUtr = new Map<string, number[]>();
  for (const r of rows) {
    const u = normaliseUtr(r.utr);
    if (u && parsePayoutStatus(r.statusRaw) === 'PAID') rowsPerUtr.set(u, [...(rowsPerUtr.get(u) ?? []), r.rowNumber]);
  }

  for (const r of rows) {
    const status = parsePayoutStatus(r.statusRaw);
    if (status === null) {
      noStatus.push({ rowNumber: r.rowNumber, cardNumber: r.cardNumber });
      continue;
    }
    if (typeof status === 'object') {
      refuse(r, status.error);
      continue;
    }
    if (!r.cardNumber) {
      refuse(r, 'Card number is missing.');
      continue;
    }
    if (!r.ref) {
      refuse(r, 'Redemption ref is missing — it must match the card (it is checked so a row can’t update the wrong card).');
      continue;
    }
    const same = rowsPerCard.get(r.cardKey) ?? [];
    if (same.length > 1) {
      refuse(r, `Card ${r.cardNumber} has a result on more than one row (rows ${same.join(', ')}) — keep one row per card.`);
      continue;
    }
    const c = cards.get(r.cardKey);
    if (!c || !c.ref || !c.redemptionId || keyOf(c.ref) !== r.refKey) {
      refuse(r, `Card ${r.cardNumber} with redemption ref ${r.ref} is not a card of this campaign — check the card number and ref.`);
      continue;
    }
    if (ctx.appliedFromThisFile?.has(c.id)) {
      done(r, 'Already applied from an earlier upload of this same file — nothing to change.');
      continue;
    }
    const amount = parseAmountCell(r.amountRaw);
    if ('error' in amount) {
      refuse(r, `Amount: ${amount.error}.`);
      continue;
    }
    if (c.amountPaise == null || amount.paise !== c.amountPaise) {
      refuse(r, `The amount in the file (${formatINR(amount.paise)}) is not this card’s amount (${c.amountPaise == null ? 'none' : formatINR(c.amountPaise)}) — check the row. Nothing was changed for this card.`);
      continue;
    }
    if (c.payoutStatus === 'NONE' || c.memberships.length === 0) {
      refuse(r, `Card ${c.cardNumber} has not been put in a payment file yet (payout: not exported) — there is nothing to update.`);
      continue;
    }
    // Owner 2026-12-03: a card that was in more than one payment file needs the export code (a stale / re-saved file
    // could otherwise be matched to the wrong file).
    if (!r.exportCode && c.memberships.length > 1) {
      refuse(r, `This card has been in more than one payment file — fill in the Export code (it was in ${c.memberships.map((m) => m.code).join(', ')}).`);
      continue;
    }
    // The export the row names (optional column).
    let named: PayoutMembershipInfo | null = null;
    if (r.exportCode) {
      const seq = parseExportCode(r.exportCode, ctx.campaignCode);
      if (seq == null) {
        refuse(r, `Export code "${r.exportCode.slice(0, 40)}" is not a payment file of this campaign.`);
        continue;
      }
      named = c.memberships.find((m) => m.seq === seq) ?? null;
      if (!named) {
        refuse(r, `Card ${c.cardNumber} was never in ${exportCodeOf(ctx.campaignCode, seq)} (it was in ${c.memberships.map((m) => m.code).join(', ')}).`);
        continue;
      }
    }
    const open = c.memberships.find((m) => m.outcome === null) ?? null;
    const lastPaid = [...c.memberships].reverse().find((m) => m.outcome === 'PAID') ?? null;
    const latest = c.memberships[c.memberships.length - 1];
    const dayOf = (m: PayoutMembershipInfo) => (m.exportCreatedAt ? istDateKey(m.exportCreatedAt) : null);
    const base = {
      rowNumber: r.rowNumber,
      cardId: c.id,
      cardNumber: c.cardNumber,
      redemptionId: c.redemptionId,
      ref: c.ref,
      amountPaise: c.amountPaise,
      offPortalPaymentId: null as string | null,
      paidAfterCredited: false,
      utr: null as string | null,
      paidDay: null as string | null,
      reason: null as string | null,
    };

    if (status === 'PAID') {
      const utr = normaliseUtr(r.utr);
      const utrErr = utrFormatError(utr);
      if (utrErr) {
        refuse(r, utrErr);
        continue;
      }
      const d = parseDateCell(r.paidOnRaw);
      if (!d) {
        refuse(r, str(r.paidOnRaw) ? `Paid on "${str(r.paidOnRaw).slice(0, 30)}" is not a date (use DD/MM/YYYY).` : 'A PAID row needs the "Paid on" date.');
        continue;
      }
      const paidDay = istDateKey(d);
      // Owner 2026-12-03: no refusal for a future / pre-file date (the preview warns); only the 2015 floor stays.
      if (paidDay < '2015-04-01') {
        refuse(r, `Paid on ${paidDay} is too old — check the date.`);
        continue;
      }
      // UTR checks (owner 2026-12-03) — a UTR is one payment: never on two rows, never on two cards, never re-used after
      // the bank returned it.
      const sameUtr = rowsPerUtr.get(utr) ?? [];
      if (sameUtr.length > 1) {
        refuse(r, `UTR ${utr} is on more than one row of this file (rows ${sameUtr.join(', ')}) — every payment has its own UTR. Check the bank statement.`);
        continue;
      }
      const returnedIn = c.memberships.find((x) => x.outcome === 'FAILED' && x.utr && normaliseUtr(x.utr) === utr);
      if (returnedIn || (c.returnedUtrs ?? []).some((x) => normaliseUtr(x) === utr)) {
        refuse(
          r,
          `UTR ${utr} is the payment of card ${c.cardNumber} that the bank RETURNED${returnedIn ? ` (${returnedIn.code})` : ''} — that money came back, so it can't mark the card paid. Use the UTR of the new payment.`,
        );
        continue;
      }
      const others = (ctx.utrInUse?.get(utr) ?? []).filter((x) => x.cardId !== c.id);
      if (others.length) {
        refuse(r, `UTR ${utr} is already recorded for another card (${others.map((x) => x.cardNumber).slice(0, 5).join(', ')}, paid) — every payment has its own UTR. Check the row.`);
        continue;
      }
      if (c.payoutStatus === 'EXPORTED' && open) {
        if (named && named !== open) {
          // A result for an OLDER export while the card already sits in a newer open one.
          refuse(r, twoExportsReason(named.code, open.code), { code: 'TWO_EXPORTS' });
          continue;
        }
        const notes: string[] = [];
        const paidAfterCredited = c.creditedSentAt != null;
        if (paidAfterCredited) {
          notes.push('Paid after the outlet’s “credited” message went out — no second message is sent (one per redemption).');
        }
        apply.push({
          ...base,
          action: 'PAY',
          exportId: open.exportId,
          exportCode: open.code,
          upiSnapshot: open.upiSnapshot,
          utr,
          paidDay,
          paidAfterCredited,
          exportCreatedDay: dayOf(open),
          notes,
        });
        continue;
      }
      if (c.payoutStatus === 'PAID') {
        const sameUtr = normaliseUtr(c.utr ?? '') === utr;
        if (named && lastPaid && named !== lastPaid) {
          refuse(
            r,
            `Card ${c.cardNumber} was already paid from ${lastPaid.code}${c.utr ? ` (UTR ${c.utr})` : ''}; this row says ${named.code} paid it too — check the bank did not pay twice.`,
            { code: 'TWO_EXPORTS' },
          );
          continue;
        }
        if (sameUtr) {
          done(r, `Already paid with UTR ${c.utr} — nothing to change.`);
          continue;
        }
        refuse(
          r,
          `Card ${c.cardNumber} is already paid with UTR ${c.utr ?? '(none)'}; this row has UTR ${utr} — a paid card can’t be paid again. If the first payment came back from the bank, upload it as RETURNED with the reason first.`,
        );
        continue;
      }
      if (c.payoutStatus !== 'FAILED') {
        refuse(r, `Card ${c.cardNumber} is not in an open payment file (its last file is ${latest.code}) — nothing to update.`);
        continue;
      }
      // FAILED → PAID correction (owner 2026-12-02): only with NO open export membership anywhere.
      if (open) {
        const lastFailed = [...c.memberships].reverse().find((m) => m.outcome === 'FAILED') ?? latest;
        refuse(r, twoExportsReason((named ?? lastFailed).code, open.code), { code: 'TWO_EXPORTS' });
        continue;
      }
      const failedIn = named ?? [...c.memberships].reverse().find((m) => m.outcome === 'FAILED') ?? null;
      if (!failedIn || failedIn.outcome !== 'FAILED') {
        refuse(r, `Card ${c.cardNumber} is marked failed, but not in ${(failedIn ?? latest).code} — check the export code.`);
        continue;
      }
      // Owner 2026-12-03: no reason needed for a correction (any text in the reason column is kept as a note).
      const why = r.reason.trim().slice(0, PAYOUT_REASON_MAX);
      const notes = [
        `Correction: was FAILED in ${failedIn.code}${c.payoutFailureReason ? ` (${c.payoutFailureReason})` : ''}, now PAID${why ? ` — reason: ${why}` : ''}`,
      ];
      const paidAfterCredited = c.creditedSentAt != null;
      if (paidAfterCredited) notes.push('Paid after the outlet’s “credited” message went out — no second message is sent (one per redemption).');
      apply.push({
        ...base,
        action: 'CORRECT',
        exportId: failedIn.exportId,
        exportCode: failedIn.code,
        upiSnapshot: failedIn.upiSnapshot,
        utr,
        paidDay,
        reason: why || null,
        previousFailureReason: c.payoutFailureReason,
        paidAfterCredited,
        exportCreatedDay: dayOf(failedIn),
        notes,
      });
      continue;
    }

    // status === 'FAILED' or 'RETURNED'
    // Owner 2026-12-03: only RETURNED turns a PAID card back (a stale FAILED row must never un-pay a paid card).
    if (status === 'FAILED' && c.payoutStatus === 'PAID' && lastPaid && (!named || named === lastPaid)) {
      refuse(r, 'card is paid — write RETURNED if the bank sent the money back');
      continue;
    }
    const reason = r.reason.trim();
    if (!reason) {
      refuse(r, 'A FAILED row needs a "Failure reason" (for example "file not sent to bank" or the bank’s return reason).');
      continue;
    }
    if (reason.length > PAYOUT_REASON_MAX) {
      refuse(r, `The failure reason is longer than ${PAYOUT_REASON_MAX} characters.`);
      continue;
    }
    if (c.payoutStatus === 'EXPORTED' && open) {
      if (named && named !== open) {
        if (named.outcome === 'FAILED') {
          done(r, `Already marked failed in ${named.code} — the card is now in ${open.code} (still open).`);
        } else {
          refuse(r, `Card ${c.cardNumber} is now in ${open.code} (open); ${named.code} is no longer the card’s current payment file — upload the result for ${open.code}.`);
        }
        continue;
      }
      apply.push({ ...base, action: 'FAIL', exportId: open.exportId, exportCode: open.code, upiSnapshot: open.upiSnapshot, reason, notes: [] });
      continue;
    }
    if (c.payoutStatus === 'PAID' && lastPaid) {
      if (named && named !== lastPaid) {
        if (named.outcome === 'FAILED') done(r, `Already marked failed in ${named.code}; the card was already paid from ${lastPaid.code} — that payment is not changed by this row.`);
        else refuse(r, `Card ${c.cardNumber} was paid from ${lastPaid.code}, not ${named.code} — check the export code.`);
        continue;
      }
      apply.push({
        ...base,
        action: 'RETURN',
        exportId: lastPaid.exportId,
        exportCode: lastPaid.code,
        upiSnapshot: lastPaid.upiSnapshot,
        reason,
        // The returned payment's UTR — kept on the membership so it can never mark this card paid again (Q4).
        utr: lastPaid.utr ?? c.utr,
        offPortalPaymentId: c.offPortalPaymentId,
        notes: [`Bank return: the card was paid from ${lastPaid.code}${c.utr ? ` (UTR ${c.utr})` : ''}; it becomes FAILED and can be paid again in a new payment file.`],
      });
      continue;
    }
    // FAILED already.
    const where = named ?? latest;
    if (where.outcome === 'FAILED') {
      done(r, `Already marked failed in ${where.code} — nothing to change.`);
    } else {
      refuse(r, `Card ${c.cardNumber} is not in an open payment file (its last file is ${latest.code}) — nothing to update.`);
    }
  }
  skipped.sort((a, b) => a.rowNumber - b.rowNumber);
  return { apply, skipped, noStatus };
}

// ── "Paid on" dates summary (owner 2026-12-03 — shown before Apply; never a refusal) ───────────────────────────────

export interface PayoutDateWarning {
  rowNumber: number;
  cardNumber: string;
  paidDay: string;
  exportCode: string;
  /** BEFORE_FILE = paid before the payment file was created (IST day); FUTURE = after today (IST). */
  kind: 'BEFORE_FILE' | 'FUTURE';
  text: string;
}

export interface PayoutDatesSummary {
  /** Every paid date in the rows to apply (PAID + corrections), oldest first. */
  byDay: { day: string; cards: number; amountPaise: number }[];
  /** Per Indian financial year (IST), e.g. "2026-27". */
  byFy: { fy: string; cards: number; amountPaise: number }[];
  warnings: PayoutDateWarning[];
}

/** The IST financial year label ("2026-27") of an IST day 'YYYY-MM-DD'. */
export function fyOfDay(day: string): string {
  return financialYear(istDayStartInstant(day)).fyLabel;
}

/**
 * Dates summary of the rows that will become PAID (PAY + FAILED → PAID corrections): counts per day and per FY, and a
 * warning per row whose paid date is BEFORE its payment file's creation day (IST — for a correction, the file it FAILED
 * in) or AFTER today (IST).
 */
export function payoutDatesSummary(apply: PayoutToApply[], todayKey: string): PayoutDatesSummary {
  const paid = apply.filter((a) => (a.action === 'PAY' || a.action === 'CORRECT') && a.paidDay);
  const byDay = new Map<string, { cards: number; amountPaise: number }>();
  const byFy = new Map<string, { cards: number; amountPaise: number }>();
  const warnings: PayoutDateWarning[] = [];
  for (const a of paid) {
    const day = a.paidDay!;
    const fy = fyOfDay(day);
    for (const [m, k] of [[byDay, day], [byFy, fy]] as const) {
      const x = m.get(k) ?? { cards: 0, amountPaise: 0 };
      x.cards += 1;
      x.amountPaise += Number(a.amountPaise);
      m.set(k, x);
    }
    if (day > todayKey) {
      warnings.push({ rowNumber: a.rowNumber, cardNumber: a.cardNumber, paidDay: day, exportCode: a.exportCode, kind: 'FUTURE', text: `Row ${a.rowNumber} · ${a.cardNumber}: paid on ${day} is in the future (today is ${todayKey}).` });
    } else if (a.exportCreatedDay && day < a.exportCreatedDay) {
      warnings.push({
        rowNumber: a.rowNumber,
        cardNumber: a.cardNumber,
        paidDay: day,
        exportCode: a.exportCode,
        kind: 'BEFORE_FILE',
        text: `Row ${a.rowNumber} · ${a.cardNumber}: paid on ${day}, before payment file ${a.exportCode} was created (${a.exportCreatedDay}).`,
      });
    }
  }
  warnings.sort((x, y) => x.rowNumber - y.rowNumber);
  return {
    byDay: [...byDay.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([day, v]) => ({ day, ...v })),
    byFy: [...byFy.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([fy, v]) => ({ fy, ...v })),
    warnings,
  };
}

// ── CREDITED message (M9, OQ-6, OQ-17) ────────────────────────────────────────────────────────────────────────────

export interface CreditedState {
  /** cards of the redemption still PENDING approval */
  pending: number;
  /** cards APPROVED */
  approved: number;
  /** APPROVED cards whose payout is PAID or FAILED */
  settled: number;
  /** APPROVED cards PAID */
  paid: number;
  notified: boolean;
}

/**
 * CREDITED (design §6 rule 5): once per redemption, only when NO card is PENDING approval and EVERY APPROVED card is
 * PAID or FAILED with ≥ 1 PAID — carrying the paid total. Already notified ⇒ never again (OQ-17).
 */
export function creditedMessageDue(s: CreditedState): boolean {
  return !s.notified && s.pending === 0 && s.approved > 0 && s.settled === s.approved && s.paid > 0;
}

// ── misc copy helpers ─────────────────────────────────────────────────────────────────────────────────────────────

export function unpayableText(cards: number, paise: bigint | number): string {
  return cards > 0 ? `Approved, no UPI — unpayable: ${plural(cards, 'card')} (${formatINR(paise)}). The outlet has not given a UPI ID yet.` : '';
}

export function dateWords(d: Date | null | undefined): string {
  return d ? formatDateIST(d) : '';
}
