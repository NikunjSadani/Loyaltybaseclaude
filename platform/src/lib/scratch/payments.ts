/**
 * Scratch cards — payments (WP-B2): client types + fetch helpers for
 *   /api/scratch/campaigns/:campaignId/payouts[/exports|/import|/import/confirm|/imports/:importId/progress|/outlets]
 *   /api/scratch/payouts/exports/:exportId.xlsx
 *   /api/scratch/campaigns/:campaignId/outlets/:outletId/upi-correction
 *   /api/scratch/campaigns/:campaignId/messages/unsent | /messages/:messageId/send-now
 * proxied to backend /v1/… (api/src/scratch/payouts). Assumed Gifsy admin only. Never throws — every call returns a
 * FundResult.
 *
 * Flow (design §5.2a): create a numbered payment file (claims the cards) → download → bank → fill Status / UTR /
 * Paid on / Failure reason → preview(file) → confirm(file, preview.fileSha256) → HTTP 202: the apply runs IN THE
 * BACKGROUND (Downloads pipeline) → poll importProgress(importId) until `finished`; the full result report (every
 * applied / not-applied row) is a file on the Downloads page. Applied in parts (each saved on its own); the same file
 * uploaded again applies only the rows not applied yet (the rest read "already done"). Up to 50,000 rows per file.
 * Owner 2026-12-03: bank returns are written as RETURNED; the preview lists every return + a "Paid on" dates summary
 * with warnings; a part that can't be saved names the problem card(s) (error report).
 */
import * as XLSX from 'xlsx';
import { call, type FundResult } from '@/lib/fund';
import { aoaToSheetSafe } from '@/lib/xlsx-safe';

export interface Tile {
  cards: number;
  amountPaise: number;
}

export interface PaymentExport {
  id: string;
  code: string;
  status: 'OPEN' | 'RECONCILED';
  cardCount: number;
  totalPaise: number;
  open: number;
  openPaise: number;
  paid: number;
  failed: number;
  createdAt: string;
  createdBy: string;
}

/** B5b: a card's 194R state in Off-portal payments (api/src/scratch/tds/scratch-tds.rules.ts). */
export type ScratchTdsStatus = 'NOT_PAID' | 'RECORDED' | 'VOIDED' | 'ALREADY_VOIDED' | 'VOIDED_OUTSIDE' | 'PAID_NOT_RECORDED' | 'LIVE_NOT_PAID';

export interface Tds194RSummary {
  counts: Record<ScratchTdsStatus, Tile>;
  /** "194R row voided outside scratch: N" — null when none. */
  voidedOutsideNote: string | null;
  cards: {
    cardId: string;
    cardNumber: string;
    ref: string | null;
    outletCode: string | null;
    amountPaise: number;
    status: ScratchTdsStatus;
    text: string;
    recordedAt: string | null;
    voidedAt: string | null;
    registerVoidReason: string | null;
  }[];
  cardsTruncated: boolean;
}

export interface PaymentsOverview {
  campaign: { id: string; code: string; name: string };
  totals: {
    eligible: Tile;
    eligibleReExport: Tile;
    unpayable: Tile;
    pendingApproval: Tile;
    rejected: Tile;
    exported: Tile;
    paid: Tile;
    failed: Tile;
    /** Approved but no amount — cannot be paid (never in a payment file). */
    noAmount?: Tile;
  };
  clubs: { clubId: string; name: string; eligible: Tile; unpayable: Tile }[];
  unpayableNote: string;
  unpayable: { cardId: string; cardNumber: string; ref: string; outletId: string; outletCode: string; outletName: string | null; amountPaise: number; outletProgress: string; wasFailed: boolean }[];
  unpayableTruncated: boolean;
  /** "Approved but no amount — cannot be paid: N cards." ('' when none). */
  noAmountNote?: string;
  noAmount?: { cardId: string; cardNumber: string; ref: string; outletCode: string; outletName: string | null }[];
  noAmountTruncated?: boolean;
  failed: { cardId: string; cardNumber: string; ref: string; outletCode: string; outletName: string | null; amountPaise: number; reason: string | null; lastExportCode: string | null; hasUpi: boolean; updatedAt: string }[];
  failedTruncated: boolean;
  exports: PaymentExport[];
  paidAfterCredited: { cardId: string; cardNumber: string; ref: string; outletCode: string; amountPaise: number; paidAt: string | null; creditedAt: string }[];
  /** A bank-result import of this campaign still queued / running in the background (any admin's); null when none. */
  activeImport?: PayoutActiveImport | null;
  /** The campaign's latest background apply that did not start in time or was interrupted (shown loudly); null when none. */
  applyIssue?: PayoutApplyIssue | null;
  /** B5b: per-card 194R status (recorded / voided / already voided / voided outside / not yet paid). */
  tds194R?: Tds194RSummary;
}

export interface CreateExportResult {
  export: { id: string; code: string; cardCount: number; totalPaise: number; reExported: number; fileName: string };
  unpayable: { cards: number; amountPaise: number; note: string };
  remainingEligible: number;
  message: string;
}

export interface PayoutSkippedRow {
  rowNumber: number;
  cardNumber: string;
  ref?: string;
  status?: string;
  kind: 'REFUSED' | 'ALREADY_DONE' | 'NO_STATUS';
  /** TWO_EXPORTS = possible double payment; PART_FAILED = its import part could not be saved (upload the file again). */
  code?: 'TWO_EXPORTS' | 'PART_FAILED';
  reason: string;
  /** PART_FAILED: its part, and whether THIS row's card is the one that stopped the part. */
  part?: number;
  problemCard?: boolean;
}

/** A card that stopped an import part, with its row and the exact reason. */
export interface PayoutPartProblem {
  rowNumber: number | null;
  cardNumber: string;
  reason: string;
}

/** One part of an applied result file (each part = one transaction of ≤ 500 cards). */
export interface PayoutImportPart {
  part: number;
  redemptions: number;
  rows: number;
  applied: number;
  ok: boolean;
  error: string | null;
  rowNumbers: number[];
  /** Set when `rowNumbers` was capped (200 shown): the part's full row count — every row is in the result report. */
  rowNumbersTotal?: number;
  /** Failed part: the card(s) that stopped it (empty when the failure named no card). */
  problems?: PayoutPartProblem[];
}

/** "Paid on" summary shown before Apply (never a refusal). */
export interface PayoutDatesSummary {
  byDay: { day: string; cards: number; amountPaise: number }[];
  byFy: { fy: string; cards: number; amountPaise: number }[];
  warnings: { rowNumber: number; cardNumber: string; paidDay: string; exportCode: string; kind: 'BEFORE_FILE' | 'FUTURE'; text: string }[];
}

export interface PayoutApplyRow {
  rowNumber: number;
  /** CORRECT = a FAILED card marked PAID by the file; RETURN = a bank return (status RETURNED) of a PAID card. */
  action: 'PAY' | 'FAIL' | 'RETURN' | 'CORRECT';
  cardNumber: string;
  ref: string;
  exportCode: string;
  amountPaise: number;
  utr: string | null;
  paidDay: string | null;
  reason: string | null;
  paidAfterCredited: boolean;
  notes: string[];
}

export interface PayoutImportPreview {
  campaign: { id: string; code: string; name: string };
  fileName: string;
  fileSha256: string;
  rowsInFile: number;
  blankRows: number;
  /** The file was uploaded before: rows applied then are "already done"; only the rest is applied. */
  alreadyImported: { importId: string; at: string; by: string; applied: number; text: string } | null;
  /** Most rows per result file. */
  maxRows?: number;
  counts: {
    /** Every card that becomes PAID, incl. corrections. */
    paid: number;
    failed: number;
    returned: number;
    corrected?: number;
    paidPaise: number;
    failedPaise: number;
    returnedPaise: number;
    correctedPaise?: number;
    alreadyDone: number;
    refused: number;
    twoExports: number;
    noStatus: number;
    paidAfterCredited: number;
  };
  /** Applying takes this many parts of up to `partSize` cards (each its own save). */
  parts?: number;
  partSize?: number;
  toApply: PayoutApplyRow[];
  toApplyTruncated: boolean;
  /** FAILED → PAID corrections in the file (first 500; the total is `counts.corrected`). */
  corrections?: PayoutApplyRow[];
  correctionsTruncated?: boolean;
  /** Bank returns (RETURNED) in the file (first 500; the total is `counts.returned`). */
  returns?: PayoutApplyRow[];
  returnsTruncated?: boolean;
  /** "Paid on" per day / FY + warnings. */
  dates?: PayoutDatesSummary;
  skipped: PayoutSkippedRow[];
  skippedTotal?: number;
  skippedTruncated?: boolean;
  noStatus: { rowNumber: number; cardNumber: string }[];
  noStatusTruncated?: boolean;
  tdsNotes: string[];
}

export interface PayoutImportResult {
  importId: string;
  /** True when this file was uploaded before (this upload applied only the rows not applied then). */
  alreadyImported: boolean;
  rowsInFile: number;
  paid: number;
  failed: number;
  returned: number;
  corrected?: number;
  paidPaise: number;
  failedPaise: number;
  returnedPaise: number;
  correctedPaise?: number;
  /** Rows of parts that could not be saved (listed in `skipped` with code PART_FAILED). */
  notApplied?: number;
  parts?: PayoutImportPart[];
  partsFailed?: number;
  partsNote?: string | null;
  voidedOutsideFlagged?: number;
  /** "The 194R voided-outside check could not run — …" (null when it ran). */
  voidedOutsideError?: string | null;
  alreadyDone: number;
  refused: number;
  twoExports: number;
  noStatus: number;
  creditedQueued: number;
  reconciled: string[];
  paidAfterCredited: string[];
  /** Every card paid after the credited message (`paidAfterCredited` lists at most 200). */
  paidAfterCreditedTotal?: number;
  /** B5b: the 194R recorder's lines (also inside `message`). */
  tdsNotes?: string[];
  skipped: PayoutSkippedRow[];
  skippedTotal?: number;
  skippedTruncated?: boolean;
  applied: PayoutApplyRow[];
  message: string;
}

/** The summary of a background apply (state DONE / STOPPED) — the old result WITHOUT the long row lists (those are in
 *  the result report on the Downloads page). */
export type PayoutImportSummary = Partial<Omit<PayoutImportResult, 'skipped' | 'applied' | 'skippedTotal' | 'skippedTruncated'>> & {
  message?: string;
};

/** POST …/payouts/import/confirm (HTTP 202): the apply was queued and runs in the background. */
export interface PayoutImportStarted {
  importId: string;
  exportRequestId: string;
  message: string;
  background: true;
}

/** An import of this campaign still queued / running (overview `activeImport`). */
export interface PayoutActiveImport {
  importId: string;
  exportRequestId: string | null;
  fileName: string;
  createdAt: string;
  /** True when it was interrupted and may still resume (within 60 minutes of its start) — a new Apply is refused (409). */
  interrupted?: boolean;
}

/** What is wrong with a background apply that is not moving. */
export type PayoutApplyIssueKind = 'DID_NOT_START' | 'INTERRUPTED';
/** Overview `applyIssue`: DID_NOT_START = still queued past its 60-minute start window (nothing applied, it never will);
 *  INTERRUPTED = its worker stopped part-way (the saved parts stay applied). `text` is shown as written. */
export interface PayoutApplyIssue {
  kind: PayoutApplyIssueKind;
  importId: string;
  restartable: boolean;
  text: string;
  fileName: string;
}

/** GET …/payouts/imports/:importId/progress. */
export interface PayoutImportProgress {
  importId: string;
  exportRequestId: string | null;
  fileName: string;
  /** The Downloads request status. */
  status: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'EXPIRED' | null;
  /** The apply's own state. */
  state: 'QUEUED' | 'RUNNING' | 'DONE' | 'STOPPED' | 'NOT_STARTED';
  /** Nothing more will change (DONE / STOPPED / FAILED / NOT_STARTED). */
  finished: boolean;
  /** null until the run has classified the file. */
  partsTotal: number | null;
  partsDone: number;
  partsFailed: number;
  rowsInFile: number;
  /** Cards changed so far in this run. */
  applied: number;
  /** Plain message when FAILED / NOT_STARTED (shown as written). */
  error: string | null;
  /** Present when state is DONE or STOPPED. */
  result: PayoutImportSummary | null;
  /** Did not start in time / interrupted (the server also restarts the worker); null when moving or finished normally. */
  issue?: PayoutApplyIssueKind | null;
}

export interface OutletUpiLookup {
  outlet: {
    id: string;
    outletCode: string;
    name: string | null;
    upiId: string | null;
    upiCaptureMethod: string | null;
    upiCapturedAt: string | null;
    lastCorrection: { at: string; reason: string | null; previous: string | null; by: string | null } | null;
  };
  cards: Record<string, number>;
  blockingExports: string[];
  canCorrect: boolean;
  blockedReason: string | null;
}

export interface UpiCorrectionResult {
  outletId: string;
  outletCode: string;
  previousUpiId: string;
  upiId: string;
  redemptionsRefreshed: number;
  message: string;
}

export interface UnsentMessage {
  messageId: string;
  redemptionId: string;
  ref: string;
  outletCode: string;
  outletName: string | null;
  phoneMasked: string;
  kind: 'APPROVED' | 'CREDITED';
  status: string;
  error: string | null;
  createdAt: string;
  attempts: number;
  mayHaveGoneOut: boolean;
}

export interface SendNowResult {
  outcome: { id: string; kind: string; channel: string; status: string; error: string | null };
  message: string;
}

const enc = encodeURIComponent;
const base = (campaignId: string) => `/api/scratch/campaigns/${enc(campaignId)}`;
const post = <T,>(url: string, body: unknown) =>
  call<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function failureText(res: Response): Promise<string> {
  try {
    const b = (await res.json()) as { error?: unknown; message?: unknown } | null;
    const raw = b?.error ?? b?.message;
    if (typeof raw === 'string' && raw.trim()) return raw;
    if (raw && typeof raw === 'object' && typeof (raw as { message?: unknown }).message === 'string') return (raw as { message: string }).message;
  } catch {
    /* not JSON */
  }
  if (res.status === 403) return "You don't have permission to download this.";
  return `The download failed (error ${res.status}). Please try again.`;
}

export const scratchPaymentsApi = {
  overview: (campaignId: string): Promise<FundResult<PaymentsOverview>> => call<PaymentsOverview>(`${base(campaignId)}/payouts`),

  createExport: (campaignId: string, body: { clubId?: string; maxRows?: number }): Promise<FundResult<CreateExportResult>> =>
    post<CreateExportResult>(`${base(campaignId)}/payouts/exports`, body),

  /** The payment file (regenerated from the export — no state change) as a Blob + its file name. */
  downloadExport: async (exportId: string): Promise<FundResult<{ blob: Blob; fileName: string }>> => {
    let res: Response;
    try {
      res = await fetch(`/api/scratch/payouts/exports/${enc(exportId)}.xlsx`);
    } catch {
      return { ok: false, message: "Couldn't reach the server. Check your connection and try again." };
    }
    if (!res.ok) return { ok: false, status: res.status, message: await failureText(res) };
    const cd = res.headers.get('content-disposition') ?? '';
    const m = /filename="?([^";]+)"?/i.exec(cd);
    return { ok: true, data: { blob: await res.blob(), fileName: m?.[1] ?? 'scratch-payout.xlsx' } };
  },

  preview: (campaignId: string, file: File): Promise<FundResult<PayoutImportPreview>> => {
    const form = new FormData();
    form.append('file', file);
    return call<PayoutImportPreview>(`${base(campaignId)}/payouts/import`, { method: 'POST', body: form });
  },

  /** Starts the apply IN THE BACKGROUND (HTTP 202) — follow it with `importProgress`. 409 / 503 messages come back as written. */
  confirm: (campaignId: string, file: File, fileSha256: string): Promise<FundResult<PayoutImportStarted>> => {
    const form = new FormData();
    form.append('file', file);
    form.append('fileSha256', fileSha256);
    return call<PayoutImportStarted>(`${base(campaignId)}/payouts/import/confirm`, { method: 'POST', body: form }).then((r) =>
      // Cut with no server answer: we can't tell whether the apply was queued — never claim "nothing was applied".
      !r.ok && isConnectionCut(r) ? { ...r, message: CONFIRM_CUT_MESSAGE } : r,
    );
  },

  /** Live progress of a background apply (polled by the page). */
  importProgress: (campaignId: string, importId: string): Promise<FundResult<PayoutImportProgress>> =>
    call<PayoutImportProgress>(`${base(campaignId)}/payouts/imports/${enc(importId)}/progress`),

  lookupOutlet: (campaignId: string, code: string): Promise<FundResult<OutletUpiLookup>> =>
    call<OutletUpiLookup>(`${base(campaignId)}/payouts/outlets?code=${enc(code.trim())}`),

  correctUpi: (campaignId: string, outletId: string, newUpiId: string, reason: string): Promise<FundResult<UpiCorrectionResult>> =>
    post<UpiCorrectionResult>(`${base(campaignId)}/outlets/${enc(outletId)}/upi-correction`, { newUpiId: newUpiId.trim(), reason: reason.trim() }),

  unsent: (campaignId: string): Promise<FundResult<{ items: UnsentMessage[]; truncated: boolean }>> =>
    call<{ items: UnsentMessage[]; truncated: boolean }>(`${base(campaignId)}/messages/unsent`),

  sendNow: (campaignId: string, messageId: string): Promise<FundResult<SendNowResult>> =>
    post<SendNowResult>(`${base(campaignId)}/messages/${enc(messageId)}/send-now`, {}),
};

// ── pure helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Short words for the 194R status chips on the payments screen. */
export const TDS_STATUS_SHORT: Record<ScratchTdsStatus, string> = {
  NOT_PAID: 'Not yet paid',
  RECORDED: 'Recorded',
  VOIDED: 'Voided',
  ALREADY_VOIDED: 'Already voided',
  VOIDED_OUTSIDE: 'Voided outside scratch',
  PAID_NOT_RECORDED: 'Paid, not recorded',
  LIVE_NOT_PAID: 'Live row, card not paid',
};

export const ACTION_TEXT: Record<PayoutApplyRow['action'], string> = { PAY: 'Paid', FAIL: 'Failed', RETURN: 'Bank return — RETURNED (paid → failed)', CORRECT: 'Correction (failed → paid)' };

/** Q11 (owner 2026-12-03): shown next to every "voided outside scratch" card. */
export const voidedOutsideHint = (cardNumber: string) =>
  `If you re-add this prize in Off-portal payments, start the narration with SCRATCH ${cardNumber} so scratch can find it later.`;
/** Most cards in one payment file (same as the backend PAYOUT_EXPORT_MAX_ROWS — the server caps every file at this). */
export const PAYOUT_EXPORT_MAX_ROWS = 10_000;

/** Most rows in one bank-result file (same as the backend PAYOUT_IMPORT_MAX_ROWS — applied in the background). */
export const PAYOUT_IMPORT_MAX_ROWS = 50_000;
/** How often the page asks for the progress of a background apply. */
export const IMPORT_PROGRESS_POLL_MS = 3_000;
/** Most rows listed per preview list (refused / no status / corrections / returns); the counts are always complete. */
export const PREVIEW_LIST_CAP = 500;
/** Shown when the confirm request was cut (no reply / gateway timeout) — we can't tell whether the apply started. */
export const CONFIRM_CUT_MESSAGE =
  'The connection was cut while starting the apply. If it started, its progress shows on this page; if it did not, upload the same file again — rows already applied show as “already done”.';
/** Gateway / proxy statuses that mean "no answer from the server in time" (Cloudflare 52x, proxy 502/503/504). */
const CUT_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524]);
/** `call()`'s fallback text when the reply carried no message of its own (an HTML gateway page, an empty body). */
const NO_SERVER_TEXT = /^Something went wrong \(error \d+\)/;
/**
 * A confirm that failed without a server answer: the network dropped (no status) or a gateway gave up waiting. A 503
 * etc. that DOES carry the server's own message (e.g. "Background files are switched off…") is a real answer — shown
 * as written.
 */
export function isConnectionCut(r: { ok: false; status?: number; message?: string }): boolean {
  if (r.status === undefined) return true;
  if (!CUT_STATUSES.has(r.status)) return false;
  return r.message === undefined || NO_SERVER_TEXT.test(r.message);
}

/**
 * A failed request whose outcome is UNKNOWN: no reply (network drop), a 5xx / gateway timeout, 408 / 499, or a 2xx
 * that could not be read. Only a real 4xx refusal (400–499 except 408 / 499) means the server said no and changed
 * nothing — never claim "not created / not sent / not saved" otherwise.
 */
export function outcomeUnknown(r: { ok: false; status?: number; message?: string }): boolean {
  const s = r.status;
  if (s === undefined || s === 0) return true;
  // 2xx + not ok: an explicit `success:false` is a definite refusal; only an empty/unreadable reply is unknown.
  if (s >= 200 && s < 300) return /reply was empty/i.test(r.message ?? '');
  if (s === 408 || s === 499) return true;
  return !(s >= 400 && s < 500);
}

/** Why the outcome is unknown, in a few words (the generic "check your connection and try again" would invite a blind retry). */
export const unknownOutcomeWhy = (r: { ok: false; status?: number; message: string }): string =>
  r.status === undefined || r.status === 0 ? 'no reply from the server' : r.message.replace(/\.?\s*Please try again\.?$/i, '');

/** The "rows not applied" download from a capped preview: the button label (real counts) — never a silent truncation. */
export function notAppliedDownloadLabel(shown: number, total: number): string {
  return shown < total
    ? `Download first ${shown.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} rows not applied`
    : 'Download rows not applied';
}

/** First sheet of a PARTIAL "rows not applied" workbook (the preview lists are capped). */
export const partialNotAppliedNote = (shown: number, total: number, canApply = true) =>
  `PARTIAL LIST: this file has only the first ${shown.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} rows not applied (the preview lists are capped). ` +
  (canApply
    ? 'The full list — every row not applied, with the reason — is in the result report on Downloads after you apply.'
    : 'Nothing in the uploaded file can be applied, so no result report will be made: fix these rows and upload the file again to see the rest.');

/** "Showing the first 500 of 1,234 — the full list is in the result report after you apply." */
export const previewCapNote = (shown: number, total: number, canApply = true) =>
  canApply
    ? `Showing the first ${shown.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} — the full list is in the result report after you apply (the counts are complete).`
    : `Showing the first ${shown.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} (the counts are complete). Nothing in this file can be applied, so no result report will be made — fix these rows and upload the file again to see the rest.`;

/**
 * "Nothing was applied" may be said ONLY for an apply that never started and saved no part (ticket QUEUED / NOT_STARTED,
 * zero parts, zero cards). Every other ending keeps "k of N parts saved / X applied" in front.
 */
export function nothingApplied(p: Pick<PayoutImportProgress, 'state' | 'partsDone' | 'applied'>): boolean {
  return (p.state === 'QUEUED' || p.state === 'NOT_STARTED') && p.partsDone === 0 && p.applied === 0;
}

/** Heading + tone of a background apply's panel. */
export function progressHeading(
  p: Pick<PayoutImportProgress, 'state' | 'finished' | 'partsDone' | 'applied' | 'error' | 'issue'> | null,
): { heading: string; tone: 'running' | 'ok' | 'warn' | 'error' } {
  if (!p || !p.finished) return { heading: p?.issue === 'INTERRUPTED' ? 'The apply was interrupted — restarting' : 'Applying in the background', tone: p?.issue ? 'warn' : 'running' };
  if (p.state === 'DONE') return { heading: 'The result file is applied', tone: p.error ? 'warn' : 'ok' };
  if (p.state === 'STOPPED') return { heading: 'The apply stopped part-way', tone: 'warn' };
  if (nothingApplied(p)) return { heading: p.state === 'QUEUED' || p.issue === 'DID_NOT_START' ? 'The apply did not start' : 'The apply did not finish', tone: 'error' };
  return { heading: 'The apply was interrupted part-way', tone: 'error' };
}

/**
 * The error line of a background apply, as written — except that an apply which DID save parts never shows a
 * "nothing was applied" text (e.g. the generic Downloads message of a takeover): it says what stays applied instead.
 */
export function progressErrorText(p: Pick<PayoutImportProgress, 'state' | 'partsTotal' | 'partsDone' | 'partsFailed' | 'applied' | 'finished' | 'error'>): string | null {
  if (!p.error) return null;
  if (nothingApplied(p) || !/nothing (from your file )?was applied|nothing was changed/i.test(p.error)) return p.error;
  return `The apply ended early: ${progressText(p)} — they stay applied. Upload the same file again to apply the rest; rows already applied show as “already done”.`;
}

/** One line of plain-English progress for a background apply. */
export function progressText(p: Pick<PayoutImportProgress, 'state' | 'finished' | 'partsTotal' | 'partsDone' | 'partsFailed' | 'applied'>): string {
  const cards = `${p.applied.toLocaleString('en-IN')} card${p.applied === 1 ? '' : 's'} updated`;
  if (!p.finished && p.state === 'QUEUED') return 'Waiting to start…';
  if (p.partsTotal == null) return p.finished ? cards : 'Reading the file…';
  const total = p.partsTotal.toLocaleString('en-IN');
  return `${p.partsDone.toLocaleString('en-IN')} of ${total} part${p.partsTotal === 1 ? '' : 's'} saved · ${cards}`;
}
export const MESSAGE_KIND_TEXT: Record<UnsentMessage['kind'], string> = { APPROVED: '“Approved” message', CREDITED: '“Credited” message' };

/** A paid date in the file's own words (DD/MM/YYYY) from an ISO day. */
export const dayWords = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : iso);

/**
 * Every row that was not applied (refused / already done / no status / part not saved) as an .xlsx — formula-injection
 * safe. Owner 2026-12-03 (Q6): a part that could not be saved is an ERROR REPORT — each row carries its part number and
 * whether its card is the problem card, and a second sheet lists every failed part with all its row numbers and the
 * problem card(s) + exact reason.
 */
export function buildNotAppliedWorkbook(
  rows: PayoutSkippedRow[],
  noStatus: { rowNumber: number; cardNumber: string }[] = [],
  parts: PayoutImportPart[] = [],
  /** Set when the rows are a capped preview list: a "PARTIAL" first sheet says so and where the full list is. */
  partial?: { shown: number; total: number; canApply?: boolean },
): ArrayBuffer {
  const kindWord = (s: PayoutSkippedRow) =>
    s.code === 'PART_FAILED' ? 'Not applied (part not saved)' : s.kind === 'REFUSED' ? 'Refused' : s.kind === 'ALREADY_DONE' ? 'Already done' : 'No status';
  const all = [
    ...rows.map((s) => [
      s.rowNumber,
      s.cardNumber,
      s.ref ?? '',
      s.status ?? '',
      kindWord(s),
      s.part ?? '',
      s.code === 'PART_FAILED' ? (s.problemCard ? 'YES — fix this row' : 'no') : '',
      s.reason,
    ]),
    ...noStatus.map((n) => [n.rowNumber, n.cardNumber, '', '', 'No status', '', '', 'No status entered — the card was left as it is.']),
  ].sort((a, b) => Number(a[0]) - Number(b[0]));
  const wb = XLSX.utils.book_new();
  if (partial && partial.shown < partial.total) {
    XLSX.utils.book_append_sheet(wb, aoaToSheetSafe([['PARTIAL LIST — read this first'], [partialNotAppliedNote(partial.shown, partial.total, partial.canApply ?? true)]]), 'PARTIAL - read me');
  }
  XLSX.utils.book_append_sheet(
    wb,
    aoaToSheetSafe([['Row in file', 'Card number', 'Redemption ref', 'Status', 'Result', 'Part', 'Problem card', 'Reason'], ...all]),
    'Not applied',
  );
  const failed = parts.filter((p) => !p.ok);
  if (failed.length) {
    const lines: (string | number)[][] = [];
    for (const p of failed) {
      const probs = p.problems ?? [];
      if (!probs.length) lines.push([p.part, p.rowNumbers.join(', '), '', '', p.error ?? 'unknown error']);
      for (const x of probs) lines.push([p.part, p.rowNumbers.join(', '), x.cardNumber, x.rowNumber ?? '', x.reason]);
    }
    XLSX.utils.book_append_sheet(
      wb,
      aoaToSheetSafe([['Part', 'Rows in this part (not applied)', 'Problem card', 'Problem row', 'Reason'], ...lines]),
      'Parts not saved',
    );
  }
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}

/** Same rule as the backend (api/src/scratch/public/scratch-upi.ts) — instant feedback only; the server decides. */
export const UPI_PATTERN = /^[a-zA-Z0-9._-]{2,}@[a-zA-Z][a-zA-Z0-9]{1,}$/;
export const UPI_REASON_MIN = 5;
