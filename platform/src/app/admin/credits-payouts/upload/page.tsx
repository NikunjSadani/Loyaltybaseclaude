'use client';

import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import {
  Download,
  Upload,
  CheckCircle,
  XCircle,
  AlertTriangle,
  FileSpreadsheet,
  ChevronRight,
  RotateCcw,
  Coins,
  ExternalLink,
} from 'lucide-react';
import Link from 'next/link';
import { useAdminSession } from '@/lib/admin-session';
import { generateCreditTemplate } from '@/lib/credits-payouts-template';
import { parseCreditUpload }      from '@/lib/credits-payouts-parser';
import { getGifsySettings, refreshGifsySettings } from '@/lib/gifsy-settings';
import { jsonToSheetSafe }        from '@/lib/xlsx-safe';
import { downloadBlob }           from '@/lib/download';
import {
  currentFy, fyOf, isUploadWindowOpen, monthLabel, previousMonth, uploadablePeriods,
} from '@/lib/credits-upload-period';
import { DeductionsPanel }        from './_components/deductions-panel';
import { InvoiceGstFlags, readInvoiceGstFlags, type InvoiceGstFlag } from '@/components/admin/invoice-gst-flags';
import {
  ACK_ORDER,
  BeforeYouConfirm,
  InvoiceConflictPanel,
  NotReadyPanel,
  UploadPreviewStatus,
  notReadyOutlets,
  presentCategories,
  previewRequestBody,
  withServerRequired,
  ackSignature,
  ackItemsFor,
  type ServerAckItems,
  type AckCategory,
  type UploadPreviewData,
  type UploadPreviewState,
} from './_components/before-you-confirm';
import type { CreditField, CreditParseResult } from '@/types';
import type { TemplateOutlet } from '@/lib/credits-payouts-template';
import { uploadReportRows } from '@/lib/credits-upload-report';
import { DiscardBatchButton } from '../_components/discard-batch-button';
import { BatchNotificationsProgress } from '../_components/batch-notifications-progress';
import { recheckConfirmedBatch, type RecheckResult } from '@/lib/credits-confirm-recheck';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function downloadBuffer(buf: ArrayBuffer, fileName: string) {
  const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  downloadBlob(blob, fileName);
}

/**
 * Rows to POST when saving a batch: ONLY the OK rows, unchanged.
 *
 * The parser emits one row per outlet × field, so a mostly-blank file is mostly SKIP rows
 * (amount 0, plus a long skipReason). Every server-side reader of CreditBatch.rows acts only on
 * `status === 'OK'` rows (create-time caps/whole-unit checks, confirm, reversals, wallet pairing,
 * the Status page), and SKIP rows carry amount 0 so they never match a credit either. ERROR rows
 * can't be present (canProceed requires no errors). Sending the SKIP rows only bloated the body —
 * 6,517 outlets × 7 fields with 2 values was ~12.7 MB and got truncated by the frontend proxy.
 * The points-engine direct-credit path already stores OK rows only, so this is not a new shape.
 * OK rows are sent whole (every field is read: narration → wallet description, outletName/
 * fieldName → Status page + reversals, originalAmount → audit), so each stored row is identical.
 */
function rowsToSave(rows: CreditParseResult['rows']): CreditParseResult['rows'] {
  return rows.filter((r) => r.status === 'OK');
}

const PAYOUT_STATUS_HREF = '/admin/credits-payouts/status';

// ─── User-facing messages for the save → confirm requests ────────────────────
// Every message must be TRUE whatever actually happened server-side. Once a batch is saved
// this preview never saves another one (see `pendingBatch`), so none of these invite a re-upload.

/** Save rejected with 413 — the body was too large for the server/proxy. */
const SAVE_TOO_LARGE_MSG =
  'The upload was too large for the server — nothing was credited. Split the file into smaller uploads and try again.';

/**
 * Save failed for any other reason (5xx, non-JSON reply, network drop). A gateway timeout can
 * arrive after the API created the (unconfirmed) batch, so we don't claim "nothing was saved" —
 * only that nothing was credited, which is always true (crediting happens at confirm).
 */
function saveFailedMsg(serverError?: string): string {
  return `Couldn't save the batch${serverError ? ` (${serverError})` : ''} — nothing was credited. ` +
    'If an unconfirmed batch from this attempt appears in Payout Status, ignore it and upload again.';
}

/** Batch saved, but the confirm outcome is unknown (5xx / non-JSON / network drop). */
function confirmUnknownMsg(batchCode: string, serverError?: string): string {
  return `Batch ${batchCode} was saved but we couldn't confirm whether it was credited` +
    `${serverError ? ` (${serverError})` : ''}. Check Payout Status: if it shows Confirmed, you're done; ` +
    'if it shows Pending Approval, use Retry confirm below. Do not upload this file again.';
}

/** Batch saved, confirm REJECTED with a readable reason (e.g. upload window closed) — nothing credited. */
function confirmRejectedMsg(batchCode: string, serverError: string): string {
  return `Batch ${batchCode} was saved but not confirmed: ${serverError.trim().replace(/\.+$/, '')}. ` +
    "Nothing has been credited yet. Once that's resolved, use Retry confirm below (or check Payout Status). " +
    'Do not upload this file again.';
}

/** Confirm refused because a "Before you confirm" category wasn't acknowledged — the checks are refreshed in place. */
function missingAcksMsg(batchCode: string): string {
  return `Batch ${batchCode} is saved but not confirmed yet — something changed since the check, so it was refreshed ` +
    'below. Review the lists under "Before you confirm", tick the boxes, then press Retry confirm. ' +
    'Nothing has been credited or deducted.';
}

/** Confirm refused (409) because some deduction wallets aren't prepared — the batch stays saved, the check re-runs. */
function walletsNotReadyMsg(batchCode: string, outlets?: string): string {
  return `Batch ${batchCode} is saved and waiting — some outlets' wallets aren't ready for deductions yet` +
    `${outlets ? ` (${outlets.trim()})` : ''}, so nothing was credited or deducted. Ask Gifsy to prepare the listed ` +
    'wallets, then press Retry confirm — no need to upload again.';
}

/**
 * A SAVED batch refused because deductions are switched off for this client: the server's "remove the negative rows"
 * advice doesn't apply once the batch is saved — Gifsy switches deductions on, then Retry confirm.
 */
function deductionsOffSavedMsg(batchCode: string): string {
  return `Batch ${batchCode} is saved and waiting — deductions are switched off for this client, so nothing was credited ` +
    'or deducted. Ask Gifsy to switch deductions on, then press Retry confirm — no need to upload again.';
}

/** The outlet list of the server's wallet-not-ready refusal ("… Outlets: O4, O5. Nothing was …") — up to the first full stop. */
function outletListOf(err: string): string | undefined {
  return /Outlets:\s*([^.]+)/i.exec(err)?.[1]?.trim() || undefined;
}

/** `details.code` of the server's refusal when rows no longer match the field settings / outlet master. */
const UPLOAD_ROWS_STALE_CODE = 'UPLOAD_ROWS_STALE';
function isRowsStale(body: unknown): boolean {
  return (body as { details?: { code?: unknown } } | null)?.details?.code === UPLOAD_ROWS_STALE_CODE;
}

/** Which kinds of problem the stale-rows refusal carries (server `details.fieldProblems` / `details.outletProblems`). */
function staleKinds(body: unknown): { field: boolean; outlet: boolean } {
  const d = (body as { details?: { fieldProblems?: unknown; outletProblems?: unknown } } | null)?.details;
  const n = (x: unknown) => (Array.isArray(x) ? x.length : 0);
  const field = n(d?.fieldProblems) > 0;
  const outlet = n(d?.outletProblems) > 0;
  // An older server sent no split: treat it as a field-settings problem.
  return field || outlet ? { field, outlet } : { field: true, outlet: false };
}

/**
 * Save / confirm refused because the rows no longer match the CURRENT field settings or outlet master (re-audits
 * 2026-12-21), worded by kind: field settings → reload + upload again; outlets → remove the rows or add the outlets
 * (never "download a fresh template" for outlets). A saved batch can't be confirmed → discard it (button shown below).
 */
function rowsStaleMsg(batchCode: string | null, kinds: { field: boolean; outlet: boolean }): string {
  const parts: string[] = [];
  if (kinds.field) parts.push('Field settings changed — reload this page and upload again.');
  if (kinds.outlet) parts.push("These outlets aren't in the outlet master — remove the rows or add the outlets first.");
  parts.push(batchCode
    ? `Batch ${batchCode} was saved earlier but can't be confirmed — discard the old batch (below); nothing was credited or deducted.`
    : 'Nothing was saved.');
  return parts.join(' ');
}

/** Confirm says the batch is already CONFIRMED — e.g. an earlier attempt went through. */
function alreadyConfirmedMsg(batchCode: string): string {
  return `Batch ${batchCode} is already confirmed — its credits were applied when it was first confirmed. ` +
    'See Payout Status for what was credited. Do not upload this file again.';
}

interface ApiEnvelope {
  success?: boolean;
  data?: Record<string, unknown> & { id?: string; batchCode?: string };
  error?: string;
}

/**
 * Read a reply's `{ success, data | error }` envelope without ever throwing. `body` is null when
 * the reply isn't a JSON object (e.g. a proxy's plain-text "Internal Server Error"), so callers
 * show a readable message instead of a raw SyntaxError.
 */
async function readReply(res: Response): Promise<{ status: number; body: ApiEnvelope | null }> {
  try {
    const body = (await res.json()) as unknown;
    return { status: res.status, body: body && typeof body === 'object' ? (body as ApiEnvelope) : null };
  } catch {
    return { status: res.status, body: null };
  }
}

/** A string `error` from an envelope, if the server sent one. */
function serverErrorOf(body: ApiEnvelope | null): string | undefined {
  return typeof body?.error === 'string' && body.error.trim() ? body.error : undefined;
}

/** A batch that was saved by this preview (whether or not its confirm has gone through). */
interface PendingBatch {
  id:               string;
  batchCode:        string;
  totalOutlets:     number;
  totalPoints:      number;
  totalPayoutPaise: number;
}

type Step = 'template' | 'upload' | 'preview' | 'done';

interface SkippedRow {
  outletId:  string;
  fieldName: string;
  /** Negative for a skipped deduction row. */
  points:    number;
  reason:    string;
  /** 'DEDUCTION' for a deduction row that was NOT deducted (absent for credits). */
  kind?:     'DEDUCTION';
}

const isDeductionSkip = (s: SkippedRow) => s.kind === 'DEDUCTION';

interface SavedBatch {
  id:               string;
  batchCode:        string;
  totalOutlets:     number;
  totalPoints:      number;
  /** totalPayoutPaise from the API — integer paise. */
  totalPayoutPaise: number;
  // ── confirm-time actuals (what the server actually did) ──
  /** Number of POINTS rows actually credited. */
  pointsCreditedRows:  number;
  /** Sum of points actually credited (may be < uploaded total if rows were skipped). */
  pointsCreditedTotal: number;
  payoutEntriesCreated: number;
  /** Deduction rows actually deducted (0 when the batch has none / the setting is OFF). */
  pointsDeductedRows:  number;
  /** Sum (positive magnitude) of the points actually deducted. */
  pointsDeductedTotal: number;
  /** Rows the server could NOT credit, with a reason. */
  skipped: SkippedRow[];
  /** The "Before you confirm" boxes ticked for this confirm (their checkbox text), shown on the done screen. */
  acceptedLabels: string[];
  /** §14-3: visibility invoices raised at confirm WITHOUT GST (or not raised) because the group GSTIN couldn't be used. */
  invoiceGstFlags: InvoiceGstFlag[];
  /** Outlet notifications the confirm queued for the background sender (null = unknown, e.g. a recovered confirm). */
  notificationsQueued: number | null;
  /**
   * The confirm's reply was lost (network / 5xx / proxy timeout) and the page re-checked the batch: it IS confirmed.
   * Per-row counts are then unknown — the totals come from the confirm record.
   */
  recovered?: boolean;
}

/** Human-readable explanation for a server-side skip reason. */
function skipReasonLabel(reason: string): string {
  switch (reason) {
    case 'OUTLET_NOT_FOUND':
      return 'Outlet ID not found in this tenant';
    case 'OUTLET_NOT_LINKED_TO_PARTNER':
      return 'Outlet is not linked to a partner account (onboard/KYC the outlet first)';
    default:
      return reason;
  }
}

/** "3 rows NOT credited" — unchanged unless some skipped rows are deductions. */
function skippedHeader(skipped: SkippedRow[]): string {
  const d = skipped.filter(isDeductionSkip).length;
  const c = skipped.length - d;
  const rows = (n: number) => `${n} row${n !== 1 ? 's' : ''}`;
  if (d === 0) return `${rows(c)} NOT credited`;
  if (c === 0) return `${rows(d)} NOT deducted`;
  return `${rows(c)} NOT credited · ${rows(d)} NOT deducted`;
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function CreditsPayoutsUploadPage() {
  const session  = useAdminSession();
  const settings = getGifsySettings();
  const cp       = settings.creditsPayouts ?? {
    monthCutoffDay:  28,
    safetyCapPoints: 50000,
    safetyCapInr:    100000,
    fourEyesEnabled: false,
    notifyEmails:    [],
  };

  // IST "now", recomputed on every render (a tab left open across month-end / a non-IST browser still offers what the
  // server — which reads IST — will accept).
  const now = new Date();
  const uploadWindowOpen = isUploadWindowOpen(cp.monthCutoffDay, now);
  // Per-tenant (Gifsy-set) switch: negative POINTS deduct from the wallet. Strict `=== true`.
  const negativeDeductions = settings.creditUploadNegativeDeductions === true;

  /**
   * The tenant's real cutoff day: the cached settings may still hold a default / stale value at first render, so the
   * earlier months are offered only once a fresh /settings answer has been applied (failed refresh → the cached value;
   * the server enforces the window either way). Until then only last month (the default) is shown.
   */
  const [settingsFresh, setSettingsFresh] = useState(false);
  useEffect(() => {
    let alive = true;
    refreshGifsySettings().catch(() => {}).finally(() => { if (alive) setSettingsFresh(true); });
    return () => { alive = false; };
  }, []);

  const [step,        setStep]        = useState<Step>('template');
  // Period picker (owner 2026-12-16): last month by default; earlier months the server still accepts (see
  // credits-upload-period). Fixed once a file is loaded — a parsed file / saved batch belongs to one month.
  const defaultPeriod = previousMonth(now);
  const periodOptions = settingsFresh ? uploadablePeriods(cp.monthCutoffDay, now) : [defaultPeriod];
  /** The month picked in the select (null = the default). Ignored when it is no longer offered. */
  const [chosenPeriod, setChosenPeriod] = useState<string | null>(null);
  /** The month a loaded file is being uploaded for — frozen from file load until Upload Again. */
  const [filePeriod,   setFilePeriod]   = useState<string | null>(null);
  const period = filePeriod ?? (chosenPeriod && periodOptions.includes(chosenPeriod) ? chosenPeriod : defaultPeriod);
  const isOlderPeriod = period !== defaultPeriod;
  /** The month can't change once a file is loaded (its preview / saved batch belong to that month) — Upload Again frees it. */
  const periodLocked = filePeriod !== null;
  const [fields,      setFields]      = useState<CreditField[]>([]);
  const [outlets,     setOutlets]     = useState<TemplateOutlet[]>([]);
  const [fileName,    setFileName]    = useState('');
  const [dragging,    setDragging]    = useState(false);
  const [parsing,     setParsing]     = useState(false);
  const [parseResult, setParseResult] = useState<CreditParseResult | null>(null);
  /**
   * The file's own month (template title row) vs the picked one: a different month is a hard block; no recognisable
   * month (older template / hand-made) needs an explicit "this file is for <Month>" tick.
   */
  const parsedOk     = !!parseResult && !parseResult.headerError;
  const fileMonth    = parsedOk ? (parseResult!.fileMonth ?? null) : null;
  const monthMismatch = parsedOk && fileMonth !== null && fileMonth !== period;
  const monthUnknown  = parsedOk && fileMonth === null;
  const [monthConfirmed, setMonthConfirmed] = useState(false);
  const [confirming,  setConfirming]  = useState(false);
  const [saved,       setSaved]       = useState(false);
  const [savedBatch,  setSavedBatch]  = useState<SavedBatch | null>(null);
  const [confirmError, setConfirmError] = useState('');
  /** Set while the page re-checks a batch whose confirm reply was lost (before any "couldn't confirm" message). */
  const [recheckingCode, setRecheckingCode] = useState<string | null>(null);
  /** The re-check found the confirm still running on the server ("still being processed — don't retry yet"). */
  const [recheckInProgress, setRecheckInProgress] = useState(false);
  /** False once the page unmounts — stops a running re-check loop. */
  const mountedRef = useRef(true);
  // Re-armed on every mount (React StrictMode runs mount → unmount → mount in development).
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // Stale-rows refusal (re-audits 2026-12-21): the server's row list, and the saved batch that can't be confirmed (discard it).
  const [staleDetail, setStaleDetail] = useState<string | null>(null);
  const [staleBatch, setStaleBatch] = useState<PendingBatch | null>(null);
  /** The batch this preview already SAVED — from then on only its confirm may be retried. */
  const [pendingBatch, setPendingBatch] = useState<PendingBatch | null>(null);
  /** pendingBatch's id for the preview request (money audit 2026-12-16: the saved batch is never its own repeat). */
  const pendingBatchIdRef = useRef<string | null>(null);
  // Declared before the preview effect, so in a commit where both run the ref is already current.
  useEffect(() => { pendingBatchIdRef.current = pendingBatch?.id ?? null; }, [pendingBatch]);
  /** Confirm reported the pending batch as already CONFIRMED — nothing left to retry. */
  const [alreadyConfirmed, setAlreadyConfirmed] = useState(false);
  /**
   * Server check of every OK POINTS row's outlet (found / linked / wallet balance / readiness / prior deductions),
   * every tenant. null = the file has no OK POINTS rows (nothing to check).
   */
  const [preview, setPreview] = useState<UploadPreviewState | null>(null);
  /** Bumped by "Check again" to re-run the preview for the same parse. */
  const [previewRun, setPreviewRun] = useState(0);
  /** Ignore a stale preview reply after a newer file / re-check replaced it. */
  const previewSeqRef = useRef(0);
  /**
   * "Before you confirm" ticks: category → the signature (box text + item KEYS) that was ticked. A tick only counts while
   * the signature is unchanged, so a re-check that changes a list's rows (e.g. a different after-balance) clears it (U1);
   * a new file resets all.
   */
  const [ackLabels, setAckLabels] = useState<Map<AckCategory, string>>(() => new Map());
  const hasDeductions = (parseResult?.summary.deducted ?? 0) > 0;
  const previewData: UploadPreviewData | null = preview?.status === 'ok' ? preview.data : null;
  /**
   * A refused confirm's `missingAcknowledgements` + `details.items` (U1/U2): those categories need a box WITH the server's
   * rows. Cleared on every new preview answer except the re-check that the refusal itself started.
   */
  const [serverRequired, setServerRequired] = useState<AckCategory[]>([]);
  const [serverItems, setServerItems] = useState<ServerAckItems>({});
  /** Set by a refused confirm: the NEXT preview answer (the re-check it starts) keeps the server's findings. */
  const keepServerFindingsRef = useRef(false);
  const categories = useMemo(
    () => (parseResult && !parseResult.headerError
      ? withServerRequired(presentCategories(parseResult, previewData, monthLabel(period), pendingBatch?.id ?? null), serverRequired, serverItems)
      : []),
    [parseResult, previewData, serverRequired, serverItems, period, pendingBatch?.id],
  );
  const invoiceConflicts = previewData?.invoiceConflicts ?? [];
  const notReady = useMemo(
    () => (parseResult && previewData ? notReadyOutlets(parseResult.rows, previewData) : []),
    [parseResult, previewData],
  );
  const acked = useMemo(
    () => new Set(categories.filter((c) => c.required && ackLabels.get(c.category) === ackSignature(c)).map((c) => c.category)),
    [categories, ackLabels],
  );
  // Only the categories THIS client must acknowledge (server ackCategories) need a tick.
  const unticked = categories.filter((c) => c.required && !acked.has(c.category));
  // HARD blocks (no tick overrides them) first, then the unticked boxes. null = Confirm may run.
  // U4: once a batch is SAVED (pending confirm) the advice never says to remove rows or upload again — the batch waits;
  // the fix is made elsewhere, then Retry confirm.
  const saved_ = !!pendingBatch;
  const SAVED_WAITS = 'This batch is saved and waiting.';
  const wallets = notReady.length !== 1 ? 'these wallets' : 'this wallet';
  const confirmBlockReason: string | null =
    monthMismatch
      ? `This file is the ${monthLabel(fileMonth!)} template but you picked ${monthLabel(period)} — pick ${monthLabel(fileMonth!).split(' ')[0]} or use the ${monthLabel(period).split(' ')[0]} template.`
    : invoiceConflicts.length > 0
      ? `${invoiceConflicts.length === 1 ? 'An outlet' : `${invoiceConflicts.length} outlets`} in this file already ${invoiceConflicts.length === 1 ? 'has' : 'have'} ${/^[AEIOU]/.test(monthLabel(period)) ? 'an' : 'a'} ${monthLabel(period)} invoice — remove those rows or contact Gifsy.`
    : preview?.status === 'loading'
      ? 'Checking wallet balances… Confirm switches on when the check is done.'
      : preview?.status === 'error'
        ? saved_
          ? `${SAVED_WAITS} The wallet check failed — press Check again, then Retry confirm.`
          : "Couldn't check wallet balances — use Check again. Confirm stays off until the check succeeds."
        : hasDeductions && previewData && !previewData.deductionsEnabled
          ? saved_
            ? `${SAVED_WAITS} Ask Gifsy to switch deductions on for this client, then press Retry confirm — no need to upload again.`
            : 'Deductions are switched off for this client — remove the negative rows or ask Gifsy.'
          : notReady.length > 0
            ? saved_
              ? `${SAVED_WAITS} Ask Gifsy to prepare the listed wallets, then press Retry confirm — no need to upload again.`
              : `${notReady.length} outlet wallet${notReady.length !== 1 ? 's are' : ' is'} not prepared for deductions, so the server would refuse the whole batch (nothing credited or deducted). Ask Gifsy to prepare ${wallets}, or remove those rows and re-upload.`
            : unticked.length > 0
              ? `Tick ${unticked.length === 1 ? 'the box' : `all ${unticked.length} boxes`} under "Before you confirm" to continue.`
              : monthUnknown && !monthConfirmed
                ? `Tick "I confirm this file is for ${monthLabel(period)}" to continue — the file doesn't say which month it is for.`
                : null;
  /**
   * U4: for a SAVED batch, "wallet not prepared" / "deductions switched off" are fixed by Gifsy elsewhere — Retry confirm
   * stays pressable (the server re-checks under the wallet lock and refuses again, loudly, if it isn't fixed yet).
   */
  const blockedByGifsyFix = saved_ && (notReady.length > 0 || (hasDeductions && !!previewData && !previewData.deductionsEnabled));
  const retryBlocked = blockedByGifsyFix ? unticked.length > 0 || (monthUnknown && !monthConfirmed) : !!confirmBlockReason;
  /** A hard block (not just unticked boxes) — shown in red. */
  const isHardBlock = !!confirmBlockReason && !confirmBlockReason.startsWith('Tick ');

  // Older-month notice — accurate to what lands where: payout entries / invoices / TDS carry the batch month; wallet
  // points are credited (or deducted) TODAY (the passbook is dated today). Before a file is loaded both are described.
  const okRows       = parsedOk ? parseResult!.rows.filter((r) => r.status === 'OK') : [];
  const filePoints   = !parsedOk || okRows.some((r) => r.awardType === 'POINTS');
  const filePayouts  = !parsedOk || okRows.some((r) => r.awardType === 'PAYOUT');
  const pointsVerb   = hasDeductions ? 'credited or deducted' : 'credited';
  const olderPeriodEffect =
    filePayouts && filePoints
      ? `Payout entries, invoices and TDS will be recorded for ${monthLabel(period)}; wallet points are ${pointsVerb} today.`
      : filePayouts
        ? `Payout entries, invoices and TDS will be recorded for ${monthLabel(period)}.`
        : `The batch is recorded for ${monthLabel(period)}; wallet points are ${pointsVerb} today (the passbook shows today's date).`;
  /** The picked month is in an earlier Indian financial year than today's (e.g. March picked in April). */
  const olderFy = fyOf(period) !== currentFy(now);

  const fileInputRef    = useRef<HTMLInputElement>(null);
  const confirmErrorRef = useRef<HTMLDivElement>(null);
  /** Synchronous re-entry guard (a double-click lands before `confirming` re-renders the button). */
  const inFlightRef     = useRef(false);

  /** Forget any saved batch — ONLY when a fresh file replaces this preview. */
  function clearPendingBatch() {
    setPendingBatch(null);
    setAlreadyConfirmed(false);
    setConfirmError('');
    setStaleDetail(null);
    setStaleBatch(null);
  }

  // Re-fetched (masterRun) when the server says the rows no longer match the field settings / outlet master, so the
  // next file is parsed against the current configuration.
  const [masterRun, setMasterRun] = useState(0);
  useEffect(() => {
    Promise.all([
      fetch('/api/admin/credits/fields?active=true').then((r) => r.json()),
      fetch('/api/admin/credits/eligible-outlets').then((r) => r.json()),
    ]).then(([fieldsRes, outletsRes]) => {
      if (fieldsRes.success)  setFields(fieldsRes.data);
      if (outletsRes.success) setOutlets(outletsRes.data);
    }).catch(() => {});
  }, [masterRun]);

  // Server check of the file's points rows — every tenant, whenever the parse has OK POINTS rows (a PAYOUT-only file
  // needs none). Re-run by "Check again" (previewRun). Any failure is a visible hard block, never silent.
  useEffect(() => {
    const seq = ++previewSeqRef.current;
    // A re-check after save excludes the saved batch (read from a ref so saving doesn't itself re-run the check).
    const req = parseResult && !parseResult.headerError
      ? previewRequestBody(parseResult.rows, period, pendingBatchIdRef.current)
      : null;
    if (!req) {
      setPreview(null);
      return;
    }
    setPreview({ status: 'loading' });
    (async () => {
      let next: UploadPreviewState;
      try {
        const res = await fetch('/api/admin/credits/upload-preview', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify(req),
        });
        const { status, body } = await readReply(res);
        const d = body?.data as Partial<UploadPreviewData> | undefined;
        if (res.ok && body?.success && d && Array.isArray(d.outlets)) {
          next = {
            status: 'ok',
            data: {
              deductionsEnabled: d.deductionsEnabled === true,
              outlets:           d.outlets,
              priorDeductions:   Array.isArray(d.priorDeductions) ? d.priorDeductions : [],
              // Absent (older server) → every category must be acknowledged (the safe side).
              ackCategories:     Array.isArray(d.ackCategories) ? d.ackCategories : [...ACK_ORDER],
              // 2026-12-16: repeat credits (ack) + outlets already invoiced for the month (hard block).
              priorCredits:      Array.isArray(d.priorCredits) ? d.priorCredits : [],
              invoiceConflicts:  Array.isArray(d.invoiceConflicts) ? d.invoiceConflicts : [],
            },
          };
        } else {
          next = { status: 'error', message: `${(serverErrorOf(body) ?? `the server answered HTTP ${status}`).replace(/\.+$/, '')}.` };
        }
      } catch {
        next = { status: 'error', message: 'the server could not be reached.' };
      }
      if (seq !== previewSeqRef.current) return;
      setPreview(next);
      // A fresh answer replaces the refused confirm's findings — except the re-check that refusal started (U2).
      if (next.status === 'ok') {
        if (keepServerFindingsRef.current) keepServerFindingsRef.current = false;
        else { setServerRequired([]); setServerItems({}); }
      }
    })();
  }, [parseResult, period, previewRun]);

  // New file / Upload Again → every box must be ticked again.
  useEffect(() => {
    setAckLabels(new Map());
    setMonthConfirmed(false);
    setServerRequired([]);
    setServerItems({});
    keepServerFindingsRef.current = false;
  }, [parseResult]);

  function toggleAck(c: AckCategory) {
    const cat = categories.find((x) => x.category === c);
    setAckLabels((cur) => {
      const next = new Map(cur);
      if (acked.has(c) || !cat) next.delete(c); else next.set(c, ackSignature(cat));
      return next;
    });
  }

  // ─── Step 1: Download template ──────────────────────────────────────────────

  function handleDownloadTemplate() {
    const buf = generateCreditTemplate(fields, period, outlets);
    downloadBuffer(buf, `credits-payouts-${period}-template.xlsx`);
  }

  // ─── Step 2: Upload file ────────────────────────────────────────────────────

  async function processFile(file: File) {
    // The month is fixed for this file from here on (preview, save, confirm) — Upload Again frees it.
    setFilePeriod(period);
    setFileName(file.name);
    setParsing(true);
    setParseResult(null);
    clearPendingBatch();

    const buf    = await file.arrayBuffer();
    const result = parseCreditUpload(buf, {
      fields,
      outlets,
      month:           period,
      safetyCapPoints: cp.safetyCapPoints,
      safetyCapInr:    cp.safetyCapInr,
      negativeDeductions,
    });

    setParseResult(result);
    setParsing(false);
    setStep('preview');
  }

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) processFile(file);
  };

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files[0];
    if (file) processFile(file);
  }, [fields, period, outlets, cp, negativeDeductions]); // eslint-disable-line react-hooks/exhaustive-deps

  // ─── Step 3: Confirm ────────────────────────────────────────────────────────
  //
  // DOUBLE-CREDIT GUARD: once this preview has SAVED a batch (`pendingBatch`), it never saves
  // another. Every post-save failure offers "Retry confirm" for the SAME batch id instead —
  // confirm is idempotent server-side (guarded PENDING_CONFIRM → CONFIRMED claim), and an
  // "already CONFIRMED" reply is reported as such. Only a fresh upload (Upload Again / a new
  // file) clears it.

  async function handleConfirm() {
    if (!parseResult?.canProceed || inFlightRef.current) return;
    // Hard blocks + unticked "Before you confirm" boxes (the button is disabled too; this guards keyboard / races).
    // Also for "Retry confirm": after a refused acknowledgement the refreshed boxes must be ticked first.
    if (pendingBatch ? retryBlocked : !!confirmBlockReason) return;
    inFlightRef.current = true;
    setConfirming(true);
    setConfirmError('');
    setStaleDetail(null);
    setStaleBatch(null);

    try {
      const batch = pendingBatch ?? (await saveBatch(parseResult));
      if (batch) await confirmSavedBatch(batch);
    } finally {
      inFlightRef.current = false;
      setConfirming(false);
    }
  }

  /** POST the batch. Returns it when saved (and records it as pending), or null after showing why not. */
  async function saveBatch(pr: CreditParseResult): Promise<PendingBatch | null> {
    // Only the OK rows (see rowsToSave); totals unchanged from the parse.
    const okRows = rowsToSave(pr.rows);
    const uniqueOutlets = new Set(okRows.map((r) => r.outletId));

    let reply: Awaited<ReturnType<typeof readReply>>;
    try {
      const saveRes = await fetch('/api/admin/credits/batches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          period,
          totalOutlets:    uniqueOutlets.size,
          totalPoints:     pr.summary.totalPoints,
          // totalPayoutPaise: already in paise from the parser
          totalPayoutPaise: pr.summary.totalPayoutPaise,
          rows:             okRows,
        }),
      });
      reply = await readReply(saveRes);
    } catch {
      // Network drop / aborted request — never surface a raw TypeError.
      showConfirmError(saveFailedMsg());
      return null;
    }

    const { status, body } = reply;
    if (status === 413) {
      showConfirmError(SAVE_TOO_LARGE_MSG);
      return null;
    }
    if (status >= 500 || !body) {
      showConfirmError(saveFailedMsg(status >= 500 ? serverErrorOf(body) : undefined));
      return null;
    }
    if (!body.success && isRowsStale(body)) {
      // The rows no longer match the field settings / outlet master (the server re-checks them) — nothing was saved.
      setMasterRun((n) => n + 1);
      setStaleDetail(serverErrorOf(body) ?? null);
      showConfirmError(rowsStaleMsg(null, staleKinds(body)));
      return null;
    }
    if (!body.success || !body.data?.id) {
      // A readable rejection (validation, safety cap, upload window) — the batch was NOT created.
      showConfirmError(serverErrorOf(body) ?? 'Failed to save batch');
      return null;
    }

    const d = body.data;
    const batch: PendingBatch = {
      id:               String(d.id),
      batchCode:        String(d.batchCode ?? d.id),
      totalOutlets:     Number(d.totalOutlets),
      totalPoints:      Number(d.totalPoints),
      // BigInt is serialised to number via toJSON patch in api/src/main.ts
      totalPayoutPaise: Number(d.totalPayoutPaise),
    };
    setPendingBatch(batch);
    return batch;
  }

  /** POST /confirm for an already-saved batch (first attempt or a retry). Never saves a batch. */
  async function confirmSavedBatch(batch: PendingBatch) {
    // Only the ticked categories that are present; the server refuses a confirm missing one it finds.
    // Exactly the required categories, ticked (Confirm is disabled until each one is).
    const acknowledged = ACK_ORDER.filter((c) => acked.has(c));
    const acceptedLabels = categories.filter((c) => acknowledged.includes(c.category)).map((c) => c.label);
    let reply: Awaited<ReturnType<typeof readReply>>;
    try {
      // Confirm (creates payout entries + notifies Gifsy)
      const confirmRes = await fetch(`/api/admin/credits/batches/${batch.id}/confirm`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        // ackItems: the exact item keys the admin saw per ticked category — the server refuses a different set.
        body:    JSON.stringify({
          acknowledged,
          ackItems:    ackItemsFor(categories, acknowledged),
          skippedRows: parseResult?.summary.skipped ?? 0,
        }),
      });
      reply = await readReply(confirmRes);
    } catch {
      await resolveUnknownConfirm(batch, acceptedLabels);
      return;
    }

    const { status, body } = reply;
    if (status >= 500 || !body) {
      await resolveUnknownConfirm(batch, acceptedLabels, status >= 500 ? serverErrorOf(body) : undefined);
      return;
    }
    if (!body.success) {
      const err = serverErrorOf(body) ?? 'Failed to confirm batch';
      // confirmBatch: `Batch is already ${batch.status}` for any non-PENDING_CONFIRM batch.
      // "Batch is already CONFIRMED" (not PENDING_CONFIRM) and the race reply "Batch already confirmed" — a missing status
      // word means CONFIRMED.
      const alreadyMatch = /^Batch (?:is )?already\b\s*(\w+)?/i.exec(err);
      const already = alreadyMatch ? (alreadyMatch[1] ?? 'CONFIRMED').toUpperCase() : undefined;
      const details = (body as { details?: { missingAcknowledgements?: unknown; items?: unknown; invoiceConflicts?: unknown } }).details;
      const missing = details?.missingAcknowledgements;
      if (isRowsStale(body)) {
        // The field settings / outlets changed after this batch was saved — it can never be confirmed as it is.
        setMasterRun((n) => n + 1);
        setStaleDetail(err);
        setStaleBatch(batch);
        showConfirmError(rowsStaleMsg(batch.batchCode, staleKinds(body)));
      } else if (Array.isArray(details?.invoiceConflicts) && details.invoiceConflicts.length > 0) {
        // Owner 2026-12-16: an outlet already has this month's invoice — this batch can never be confirmed as it is.
        // Re-run the check so the red list shows; say plainly what to do (a corrected file without those rows).
        setPreviewRun((n) => n + 1);
        showConfirmError(
          `Batch ${batch.batchCode} is saved but can't be confirmed: ${err.trim().replace(/\.+$/, '')}. ` +
          'Upload a corrected file without these rows — this saved batch is never credited unless it is confirmed.',
        );
      } else if (Array.isArray(missing) && missing.length > 0) {
        // U1: the server found a category this screen hadn't acknowledged (e.g. a wallet's balance changed since the
        // check). Never a re-upload: refresh the check, keep this batch pending, let the admin tick and Retry confirm.
        const cats = missing.filter((c): c is AckCategory => (ACK_ORDER as string[]).includes(String(c)));
        setServerRequired(cats);
        // U2: the server's own rows for each re-shown box (used for its keys when ticked).
        const items = details?.items && typeof details.items === 'object' ? (details.items as ServerAckItems) : {};
        setServerItems(items);
        keepServerFindingsRef.current = true;
        setAckLabels((cur) => {
          const next = new Map(cur);
          cats.forEach((c) => next.delete(c)); // the refused categories must be ticked again
          return next;
        });
        setPreviewRun((n) => n + 1);
        showConfirmError(missingAcksMsg(batch.batchCode));
      } else if (status === 409 && /wallet/i.test(err) && /(not ready|aren.t ready|prepare)/i.test(err)) {
        // A wallet isn't prepared for deductions (the server refused the WHOLE batch). Never a silent wait and never
        // "upload again": re-run the check so the not-ready list shows now; the saved batch waits for Gifsy.
        setPreviewRun((n) => n + 1);
        showConfirmError(walletsNotReadyMsg(batch.batchCode, outletListOf(err)));
      } else if (/^Deductions are switched off for this client/i.test(err)) {
        // The batch is saved: never the server's "remove the negative rows" advice — refresh the check and say how to
        // resolve it here (Gifsy switches deductions on, then Retry confirm).
        setPreviewRun((n) => n + 1);
        showConfirmError(deductionsOffSavedMsg(batch.batchCode));
      } else if (already === 'CONFIRMED') {
        // Confirmed by an earlier attempt (its reply was lost) — show the confirmed result + message progress, not a warning.
        const r = await recheckBatch(batch);
        if (r.kind === 'confirmed') showRecoveredConfirm(batch, acceptedLabels, r);
        else {
          setAlreadyConfirmed(true);
          showConfirmError(alreadyConfirmedMsg(batch.batchCode));
        }
      } else if (already === 'DISCARDED') {
        // The batch was discarded (Payout Status / this page) — it can never be confirmed.
        clearPendingBatch();
        showConfirmError(`Batch ${batch.batchCode} was discarded — nothing was credited. Reload this page and upload the file again.`);
      } else if (already) {
        // Some other terminal state — we can't say what was credited; point to Payout Status.
        showConfirmError(confirmUnknownMsg(batch.batchCode, err));
      } else {
        showConfirmError(confirmRejectedMsg(batch.batchCode, err));
      }
      return;
    }

    // The confirm response is the source of truth for what was ACTUALLY credited.
    // (Previously this was ignored, so silently-skipped points showed as "success".)
    const cd = body.data ?? {};
    setSavedBatch({
      ...batch,
      pointsCreditedRows:   Number(cd.pointsCredited ?? 0),
      pointsCreditedTotal:  Number(cd.pointsCreditedTotal ?? 0),
      payoutEntriesCreated: Number(cd.payoutEntriesCreated ?? 0),
      // Present only when the batch had deduction rows (absent → 0, a credit-only reply is unchanged).
      pointsDeductedRows:   Number(cd.pointsDeducted ?? 0),
      pointsDeductedTotal:  Math.abs(Number(cd.pointsDeductedTotal ?? 0)),
      skipped:             Array.isArray(cd.skipped) ? (cd.skipped as SkippedRow[]) : [],
      acceptedLabels,
      // Present only when a visibility invoice went out without GST although the outlet is grouped (absent → []).
      invoiceGstFlags:     readInvoiceGstFlags(cd.invoiceGstFlags),
      // Outlet notifications queued for the background sender (absent on an older API → unknown).
      notificationsQueued: typeof (cd.notifications as { queued?: unknown } | undefined)?.queued === 'number'
        ? Number((cd.notifications as { queued: number }).queued)
        : null,
    });
    setSaved(true);
    setStep('done');
  }

  /**
   * The confirm's reply was lost (network drop / 5xx / non-JSON / proxy timeout). Before saying "we couldn't confirm",
   * ask the server what the batch's status is now: CONFIRMED → show the confirmed result; DISCARDED → say so; still
   * waiting (after a few looks — the server may still be committing) → Retry confirm; unreadable → the old message.
   */
  async function resolveUnknownConfirm(batch: PendingBatch, acceptedLabels: string[], serverError?: string) {
    const r = await recheckBatch(batch);
    if (r.kind === 'confirmed') {
      showRecoveredConfirm(batch, acceptedLabels, r);
    } else if (r.kind === 'discarded') {
      clearPendingBatch();
      showConfirmError(`Batch ${batch.batchCode} was discarded — nothing was credited. Reload this page and upload the file again.`);
    } else if (r.kind === 'pending') {
      // The server says no confirm is running and the batch is still waiting.
      showConfirmError(
        `Batch ${batch.batchCode} is not confirmed yet — the server shows it still waiting and no confirm is running. ` +
        'Press Retry confirm below (a batch can never be credited twice). Do not upload this file again.',
      );
    } else if (r.kind === 'still-processing') {
      showConfirmError(
        `Batch ${batch.batchCode} was still being processed when this page stopped checking (3 minutes). Open Payout Status ` +
        "in a minute: if it shows Confirmed, you're done; if it still shows Pending Approval, use Retry confirm below. " +
        'Do not upload this file again.',
      );
    } else {
      showConfirmError(confirmUnknownMsg(batch.batchCode, serverError));
    }
  }

  /** Ask the server about the batch (status + whether its confirm is still running), showing that we're checking. */
  async function recheckBatch(batch: PendingBatch) {
    setRecheckingCode(batch.batchCode);
    setRecheckInProgress(false);
    try {
      return await recheckConfirmedBatch(batch.id, () => setRecheckInProgress(true), () => !mountedRef.current);
    } finally {
      setRecheckingCode(null);
      setRecheckInProgress(false);
    }
  }

  /** The batch IS confirmed (its reply was lost / an earlier attempt went through): the done screen + message progress. */
  function showRecoveredConfirm(batch: PendingBatch, acceptedLabels: string[], r: Extract<RecheckResult, { kind: 'confirmed' }>) {
    setConfirmError('');
    setAlreadyConfirmed(false);
    setSavedBatch({
      ...batch,
      pointsCreditedRows:   0,
      pointsCreditedTotal:  r.pointsCreditedTotal ?? 0,
      payoutEntriesCreated: 0,
      pointsDeductedRows:   0,
      pointsDeductedTotal:  r.pointsDeductedTotal ?? 0,
      skipped:              r.notApplied,
      acceptedLabels,
      invoiceGstFlags:      [],
      notificationsQueued:  null,
      recovered:            true,
    });
    setSaved(true);
    setStep('done');
  }


  /** Show an error/notice next to the Confirm button and bring it into view. */
  function showConfirmError(message: string) {
    setConfirmError(message);
    // After render: the alert sits beside the buttons, but a long preview can push it off-screen.
    requestAnimationFrame(() => confirmErrorRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }));
  }

  // ─── Download report ─────────────────────────────────────────────────────────

  function handleDownloadReport() {
    if (!parseResult) return;
    import('xlsx').then((XLSX) => {
      // "Typed Amount" appears only when something was rounded (whole-number uploads keep
      // the exact previous report layout).
      const rows = uploadReportRows(parseResult);
      const ws = jsonToSheetSafe(rows);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Upload Report');

      // The server-check findings ("Before you confirm" lists beyond the first 20, and unprepared wallets) — skipped
      // and rounded rows are already in the main sheet. Absent when there is nothing to report.
      const checkRows = [
        ...categories
          .filter((c) => c.category !== 'SKIPPED' && c.category !== 'ROUNDED')
          .flatMap((c) => c.items.map((it) => ({ 'Check': c.title, 'Row': it.text, 'Detail': it.detail ?? '' }))),
        ...notReady.map((o) => ({
          'Check':  'Wallet not prepared for deductions — confirm refused',
          'Row':    o.outletCode,
          'Detail': o.reason ?? '',
        })),
        ...invoiceConflicts.map((c) => ({
          'Check':  `Already has a ${monthLabel(period)} invoice — confirm refused (remove these rows)`,
          'Row':    c.outletCode,
          'Detail': `Invoice ${c.invoiceNumber}`,
        })),
      ];
      if (checkRows.length > 0) {
        XLSX.utils.book_append_sheet(wb, jsonToSheetSafe(checkRows), 'Before you confirm');
      }

      // After a confirm, append the server-side skipped rows (what was NOT credited
      // and why) so the report actually explains the skips — not just the client parse.
      if (savedBatch && savedBatch.skipped.length > 0) {
        const anyDeductionSkip = savedBatch.skipped.some(isDeductionSkip);
        const skippedRows = savedBatch.skipped.map((s) => ({
          'Outlet ID': s.outletId,
          'Field':     s.fieldName,
          ...(anyDeductionSkip ? { 'Type': isDeductionSkip(s) ? 'Deduction (NOT deducted)' : 'Credit (NOT credited)' } : {}),
          'Points':    s.points,
          'Reason':    skipReasonLabel(s.reason),
        }));
        const sws = jsonToSheetSafe(skippedRows);
        XLSX.utils.book_append_sheet(wb, sws, anyDeductionSkip ? 'Skipped (Not Applied)' : 'Skipped (Not Credited)');
      }

      const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
      downloadBuffer(buf, `credits-payouts-${period}-report.xlsx`);
    });
  }

  function handleReset() {
    setStep('template');
    setFileName('');
    setParseResult(null);
    setSaved(false);
    setSavedBatch(null);
    clearPendingBatch();
    // Back to the default month (last month) — an older month must be picked again on purpose.
    setFilePeriod(null);
    setChosenPeriod(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  // ─── Render ─────────────────────────────────────────────────────────────────

  const stepLabel = (s: Step, n: number, title: string) => (
    <div className={`flex items-center gap-2 ${step === s ? 'text-[var(--brand-primary)]' : step > s || saved ? 'text-emerald-600' : 'text-gray-400'}`}>
      <div className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold border-2
        ${step === s ? 'border-[var(--brand-primary)] bg-[var(--brand-primary)]/10 text-[var(--brand-primary)]'
                    : 'border-current bg-transparent'}`}>
        {n}
      </div>
      <span className="text-sm font-medium hidden sm:block">{title}</span>
      {n < 3 && <ChevronRight className="w-3.5 h-3.5 text-gray-300 hidden sm:block" />}
    </div>
  );

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Coins className="w-5 h-5 text-[var(--brand-primary)]" />
        <div>
          <h2 className="text-lg font-bold text-gray-900">Upload Credits & Payouts</h2>
          {periodOptions.length > 1 && !periodLocked ? (
            <label className="text-xs text-gray-500 flex items-center gap-2 mt-0.5">
              Period:
              <select
                value={period}
                onChange={(e) => setChosenPeriod(e.target.value)}
                data-testid="credits-period-select"
                className="text-xs font-semibold text-gray-900 border border-gray-300 rounded-md px-2 py-1 bg-white"
              >
                {periodOptions.map((p, i) => (
                  <option key={p} value={p}>{monthLabel(p)}{i === 0 ? ' (last month)' : ''}</option>
                ))}
              </select>
            </label>
          ) : (
            <p className="text-xs text-gray-500">
              Period: <strong data-testid="credits-period-label">{monthLabel(period)}</strong>
              {periodLocked && periodOptions.length > 1 && (
                <span className="text-gray-400"> · to change the month, use Upload Again</span>
              )}
            </p>
          )}
        </div>
      </div>

      {/* Live region mounted empty and filled when an older month is picked, so screen readers announce the change. */}
      <div role="status" aria-live="polite" data-testid="credits-older-period-live">
        {(isOlderPeriod || olderFy) && (
          <div
            data-testid="credits-older-period"
            className="flex items-start gap-3 bg-amber-50 border border-amber-300 rounded-xl px-4 py-3"
          >
            <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              {isOlderPeriod && (
                <p className="text-sm text-amber-900" data-testid="credits-older-month">
                  You&apos;re uploading credits for <strong>{monthLabel(period)}</strong> — not last month.{' '}
                  {olderPeriodEffect}
                </p>
              )}
              {/* Also for the default month (e.g. March uploaded in April): the picked month is in last FY. */}
              {olderFy && (
                <p className="text-sm text-amber-900" data-testid="credits-older-fy">
                  This month is in FY {fyOf(period)} — TDS returns for that year may already be filed.
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      {monthMismatch && (
        <div role="alert" className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 flex items-start gap-2" data-testid="credits-month-mismatch">
          <XCircle className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" aria-hidden="true" />
          <p className="text-sm text-red-800">
            This file is the <strong>{monthLabel(fileMonth!)}</strong> template but you picked{' '}
            <strong>{monthLabel(period)}</strong> — pick {monthLabel(fileMonth!).split(' ')[0]} or use the{' '}
            {monthLabel(period).split(' ')[0]} template. Press Upload Again to change the month.
          </p>
        </div>
      )}

      {!uploadWindowOpen && (
        <div className="flex items-start gap-3 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3">
          <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
          <div>
            <p className="text-sm font-semibold text-amber-800">Upload window closed</p>
            <p className="text-xs text-amber-700 mt-0.5">
              The cutoff for <strong>{monthLabel(period)}</strong> was day&nbsp;
              <strong>{cp.monthCutoffDay}</strong> of this month.
            </p>
          </div>
        </div>
      )}

      {/* Stepper */}
      <div className="flex items-center gap-3 bg-white rounded-xl border border-gray-200 px-5 py-3">
        {stepLabel('template', 1, 'Download Template')}
        {stepLabel('upload',   2, 'Upload File')}
        {stepLabel('preview',  3, 'Preview & Confirm')}
      </div>

      {/* Step 1: Download template */}
      {(step === 'template' || step === 'upload') && (
        <div className="bg-white rounded-xl border border-gray-200 p-5 space-y-4">
          <h3 className="font-semibold text-gray-900 text-sm">Step 1 — Download Template</h3>
          <p className="text-xs text-gray-500">
            Template includes {fields.length} active field{fields.length !== 1 ? 's' : ''} for {monthLabel(period)}.
            Outlets: {outlets.length} eligible.
          </p>
          {fields.length === 0 ? (
            <div className="bg-amber-50 rounded-lg p-4 text-xs text-amber-700">
              No active fields configured. Ask your Gifsy admin to set up fields first.
            </div>
          ) : (
            <button
              onClick={handleDownloadTemplate}
              disabled={!uploadWindowOpen}
              className="flex items-center gap-2 px-4 py-2 bg-[var(--brand-primary)] text-white rounded-lg text-sm font-medium hover:opacity-90 transition-opacity disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4" />
              Download Template ({fields.filter((f) => f.isActive).length} fields)
            </button>
          )}
          {step === 'template' && fields.length > 0 && (
            <button
              onClick={() => setStep('upload')}
              className="text-xs text-[var(--brand-primary)] hover:underline"
            >
              Skip — I already have a filled template →
            </button>
          )}
        </div>
      )}

      {/* Step 2: Upload */}
      {(step === 'upload' || step === 'template') && fields.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 p-5 space-y-4">
          <h3 className="font-semibold text-gray-900 text-sm">Step 2 — Upload Filled Template</h3>
          <div
            className={`border-2 border-dashed rounded-xl p-8 text-center transition-colors cursor-pointer
              ${dragging ? 'border-[var(--brand-primary)] bg-[var(--brand-primary)]/5' : 'border-gray-300 hover:border-gray-400'}`}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
          >
            <FileSpreadsheet className="w-8 h-8 text-gray-400 mx-auto mb-3" />
            <p className="text-sm text-gray-600 font-medium">
              {fileName ? fileName : 'Drop your filled template here or click to browse'}
            </p>
            <p className="text-xs text-gray-400 mt-1">.xlsx files only</p>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx"
              className="hidden"
              onChange={handleFileChange}
            />
          </div>
          {parsing && (
            <p className="text-xs text-gray-500 text-center animate-pulse">Parsing file…</p>
          )}
        </div>
      )}

      {/* Step 3: Preview & Confirm */}
      {step === 'preview' && parseResult && (
        <div className="space-y-4">
          {parseResult.headerError && (
            <div className="bg-red-50 border border-red-200 rounded-xl p-4 flex items-start gap-3">
              <XCircle className="w-5 h-5 text-red-500 flex-shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-semibold text-red-800">File format error</p>
                <p className="text-xs text-red-700 mt-1">{parseResult.headerError}</p>
              </div>
            </div>
          )}

          {/* Summary cards */}
          {/* Without deductions the four cards are exactly as before ("Total Pts"). */}
          <div className={`grid grid-cols-2 ${hasDeductions ? 'sm:grid-cols-5' : 'sm:grid-cols-4'} gap-3`}>
            {[
              { label: 'OK Rows',   value: parseResult.summary.ok,      color: 'text-emerald-600',
                sub: hasDeductions
                  ? `${parseResult.summary.ok - parseResult.summary.deducted} to credit or pay · ${parseResult.summary.deducted} to deduct`
                  : undefined },
              { label: 'Skipped',   value: parseResult.summary.skipped,  color: 'text-gray-500' },
              { label: 'Errors',    value: parseResult.summary.errors,   color: 'text-red-600' },
              // Same unit ("pts") on both totals when there are deductions; "Total Pts" exactly as before otherwise.
              { label: hasDeductions ? 'Total credited' : 'Total Pts',
                value: hasDeductions
                  ? `${parseResult.summary.totalPoints.toLocaleString('en-IN')} pts`
                  : parseResult.summary.totalPoints.toLocaleString('en-IN'),
                color: 'text-blue-600' },
              ...(hasDeductions
                ? [{ label: 'Total deducted', value: `${parseResult.summary.totalDeductedPoints.toLocaleString('en-IN')} pts`, color: 'text-orange-600' }]
                : []),
            ].map((c: { label: string; value: string | number; color: string; sub?: string }) => (
              <div key={c.label} className="bg-white rounded-xl border border-gray-200 p-3 text-center min-w-0">
                {/* 5 cards at 640px: smaller value text that wraps instead of overflowing. */}
                <p className={`${hasDeductions ? 'text-lg sm:text-base md:text-xl break-words' : 'text-xl'} font-bold ${c.color}`}>{c.value}</p>
                <p className="text-xs text-gray-500 mt-0.5">{c.label}</p>
                {c.sub && <p className="text-[11px] text-gray-600 mt-0.5 break-words" data-testid="credits-ok-split">{c.sub}</p>}
              </div>
            ))}
          </div>

          {parseResult.summary.totalPayoutPaise > 0 && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3">
              <p className="text-sm text-emerald-800">
                {/* totalPayoutPaise is integer paise; divide by 100 for human display */}
                Total Payout: <strong>₹{(parseResult.summary.totalPayoutPaise / 100).toLocaleString('en-IN')}</strong>
              </p>
            </div>
          )}

          <DeductionsPanel rows={parseResult.rows} />

          <UploadPreviewStatus state={preview} onRetry={() => setPreviewRun((n) => n + 1)} />

          {hasDeductions && previewData && !previewData.deductionsEnabled && (
            <div role="alert" className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 flex items-start gap-2" data-testid="credits-deductions-off">
              <XCircle className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" aria-hidden="true" />
              <p className="text-xs text-red-800">
                {pendingBatch
                  ? 'Deductions are switched off for this client. This batch is saved and waiting — ask Gifsy to switch deductions on, then press Retry confirm. No need to upload again.'
                  : 'Deductions are switched off for this client — remove the negative rows or ask Gifsy. Nothing in this file can be confirmed while it has negative points.'}
              </p>
            </div>
          )}

          <NotReadyPanel outlets={notReady} />

          <InvoiceConflictPanel conflicts={invoiceConflicts} monthText={monthLabel(period)} />

          {parseResult.hasErrors && (
            <div className="bg-white rounded-xl border border-red-200 overflow-hidden">
              <div className="px-4 py-3 bg-red-50 border-b border-red-100">
                <p className="text-xs font-semibold text-red-800 flex items-center gap-2">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {parseResult.summary.errors} error{parseResult.summary.errors !== 1 ? 's' : ''} — fix and re-upload
                </p>
              </div>
              <div className="divide-y divide-gray-100 max-h-52 overflow-y-auto">
                {parseResult.rows
                  .filter((r) => r.status === 'ERROR')
                  .slice(0, 10)
                  .map((r, i) => (
                    <div key={i} className="px-4 py-2.5">
                      <p className="text-xs font-medium text-gray-800">
                        Row {r.rowNum} · {r.outletId} · {r.fieldName}
                      </p>
                      {r.errors.map((e, j) => (
                        <p key={j} className="text-xs text-red-600 mt-0.5">• {e}</p>
                      ))}
                    </div>
                  ))}
              </div>
            </div>
          )}

          {/* Skipped / rounded / not applied / below zero / repeat — each listed with a required tick. */}
          <BeforeYouConfirm
            categories={categories}
            acked={acked}
            onToggle={toggleAck}
            disabled={saved || preview?.status === 'loading'}
          />

          {/* The file doesn't say its month (older template / hand-made) → the admin confirms it explicitly. */}
          {monthUnknown && parseResult.canProceed && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 space-y-2" data-testid="credits-month-unknown">
              <p className="text-xs text-amber-900">
                This file doesn&apos;t say which month it is for (it isn&apos;t the current template). Check it is the{' '}
                <strong>{monthLabel(period)}</strong> file before confirming.
              </p>
              <label htmlFor="credits-month-confirm" className="flex items-start gap-2 text-xs text-gray-900 cursor-pointer">
                <input
                  id="credits-month-confirm"
                  type="checkbox"
                  className="mt-0.5"
                  checked={monthConfirmed}
                  disabled={saved}
                  onChange={(e) => setMonthConfirmed(e.target.checked)}
                />
                <span>I confirm this file is for {monthLabel(period)}</span>
              </label>
            </div>
          )}

          {recheckingCode && (
            <p className="text-sm text-gray-700 flex items-center gap-2" role="status" data-testid="confirm-rechecking">
              <RotateCcw className="w-4 h-4 animate-spin" />
              {recheckInProgress
                ? <>Batch {recheckingCode} is still being processed — don&apos;t retry yet. This page keeps checking (up to 3 minutes).</>
                : <>Checking with the server whether batch {recheckingCode} was confirmed…</>}
            </p>
          )}

          {/* Next to the buttons (and scrolled into view) so a failed click is never invisible. */}
          {confirmError && (
            <div
              ref={confirmErrorRef}
              role="alert"
              className={`rounded-xl p-4 flex items-start gap-3 border ${
                alreadyConfirmed ? 'bg-amber-50 border-amber-200' : 'bg-red-50 border-red-200'}`}
            >
              <AlertTriangle className={`w-5 h-5 flex-shrink-0 mt-0.5 ${alreadyConfirmed ? 'text-amber-500' : 'text-red-500'}`} />
              <div className="space-y-2">
                <p className={`text-sm ${alreadyConfirmed ? 'text-amber-800' : 'text-red-700'}`}>{confirmError}</p>
                {staleDetail && <p className="text-xs text-red-600" data-testid="stale-rows-detail">Details: {staleDetail}</p>}
                {staleBatch && pendingBatch?.id === staleBatch.id && (
                  <DiscardBatchButton
                    batchId={staleBatch.id}
                    batchCode={staleBatch.batchCode}
                    onDiscarded={(code) => {
                      clearPendingBatch();
                      setStaleBatch(null);
                      setStaleDetail(null);
                      showConfirmError(`Batch ${code} was discarded — it will never be credited. Reload this page and upload the corrected file.`);
                    }}
                  />
                )}
              </div>
            </div>
          )}

          {parseResult.canProceed && !saved && !alreadyConfirmed && confirmBlockReason && (
            <p
              id="confirm-block-reason"
              className={`text-xs ${isHardBlock ? 'text-red-700' : 'text-amber-800'}`}
              data-testid="credits-confirm-blocked"
            >
              Confirm is disabled: {confirmBlockReason}
            </p>
          )}

          <div className="flex flex-wrap gap-3">
            {parseResult.canProceed && !saved && !pendingBatch && (
              <button
                onClick={handleConfirm}
                aria-describedby={confirmBlockReason ? 'confirm-block-reason' : undefined}
                disabled={!uploadWindowOpen || confirming || !!confirmBlockReason}
                className="flex items-center gap-2 px-4 py-2.5 bg-[var(--brand-primary)] text-white rounded-lg text-sm font-medium hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <CheckCircle className="w-4 h-4" />
                {confirming ? 'Saving…' : `${hasDeductions ? 'Confirm' : 'Confirm & Credit'} for ${monthLabel(period)}`}
              </button>
            )}
            {/* A batch is already saved: only its confirm may be retried — never a second batch. */}
            {pendingBatch && !saved && !alreadyConfirmed && (
              <button
                onClick={handleConfirm}
                aria-describedby={confirmBlockReason ? 'confirm-block-reason' : undefined}
                disabled={confirming || retryBlocked}
                className="flex items-center gap-2 px-4 py-2.5 bg-[var(--brand-primary)] text-white rounded-lg text-sm font-medium hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <RotateCcw className="w-4 h-4" />
                {confirming ? 'Confirming…' : `Retry confirm for ${pendingBatch.batchCode}`}
              </button>
            )}
            {pendingBatch && !saved && (
              <Link
                href={PAYOUT_STATUS_HREF}
                className="flex items-center gap-2 px-4 py-2.5 border border-gray-300 rounded-lg text-sm text-gray-700 hover:bg-gray-50"
              >
                <ExternalLink className="w-4 h-4" />
                Open Payout Status
              </Link>
            )}
            <button
              onClick={handleDownloadReport}
              className="flex items-center gap-2 px-4 py-2.5 border border-gray-300 rounded-lg text-sm text-gray-700 hover:bg-gray-50"
            >
              <Download className="w-4 h-4" />
              Download Report
            </button>
            <button
              onClick={handleReset}
              className="flex items-center gap-2 px-4 py-2.5 border border-gray-300 rounded-lg text-sm text-gray-700 hover:bg-gray-50"
            >
              <RotateCcw className="w-4 h-4" />
              Upload Again
            </button>
          </div>
        </div>
      )}

      {/* Done */}
      {step === 'done' && savedBatch && (
        <div className="bg-white rounded-xl border border-emerald-200 p-6 text-center space-y-3">
          {savedBatch.skipped.length > 0 || savedBatch.invoiceGstFlags.length > 0
            ? <AlertTriangle className="w-10 h-10 text-amber-500 mx-auto" />
            : <CheckCircle className="w-10 h-10 text-emerald-500 mx-auto" />}
          <div>
            <p className="font-semibold text-gray-900">
              {/* A file with deductions isn't only "credits" (U8); credit-only files keep the old title. */}
              {hasDeductions
                ? (savedBatch.skipped.length > 0 ? 'Upload confirmed — some rows were skipped' : 'Upload confirmed')
                : savedBatch.skipped.length > 0
                  ? 'Credits confirmed — some rows were skipped'
                  : 'Credits confirmed successfully'}
            </p>
            <p className="text-xs text-gray-500 mt-1">
              Batch: <code className="font-mono bg-gray-100 px-1 rounded">{savedBatch.batchCode}</code>
              {' · '}recorded for <strong>{monthLabel(period)}</strong>
            </p>
            {savedBatch.recovered && (
              <p className="text-xs text-gray-600 mt-1" data-testid="confirm-recovered">
                This page checked the batch with the server: it is <strong>Confirmed</strong>
                {savedBatch.pointsCreditedTotal > 0 && ` · ${savedBatch.pointsCreditedTotal.toLocaleString('en-IN')} pts credited`}
                {savedBatch.pointsDeductedTotal > 0 && ` · ${savedBatch.pointsDeductedTotal.toLocaleString('en-IN')} pts deducted`}
                . Full details are on Payout Status. Do not upload this file again.
              </p>
            )}
            {/* Show what was ACTUALLY credited (from the confirm response), not just the uploaded totals. */}
            {!savedBatch.recovered && <p className="text-xs text-gray-500">
              {savedBatch.pointsCreditedRows > 0
                ? `${savedBatch.pointsCreditedRows} outlet${savedBatch.pointsCreditedRows !== 1 ? 's' : ''} credited · ${savedBatch.pointsCreditedTotal.toLocaleString('en-IN')} pts`
                : 'No points credited'}
              {savedBatch.payoutEntriesCreated > 0 && ` · ${savedBatch.payoutEntriesCreated} payout entr${savedBatch.payoutEntriesCreated !== 1 ? 'ies' : 'y'}`}
              {savedBatch.totalPayoutPaise > 0 && ` · ₹${(savedBatch.totalPayoutPaise / 100).toLocaleString('en-IN')} payout`}
              {savedBatch.pointsDeductedRows > 0 &&
                ` · ${savedBatch.pointsDeductedRows} deduction${savedBatch.pointsDeductedRows !== 1 ? 's' : ''} · ${savedBatch.pointsDeductedTotal.toLocaleString('en-IN')} pts deducted`}
            </p>}
          </div>

          {/* Outlet WhatsApp / SMS go out in the background after the confirm (incident 2026-12-23) — live progress. */}
          {(savedBatch.recovered || (savedBatch.notificationsQueued ?? 0) > 0) && (
            <BatchNotificationsProgress batchId={savedBatch.id} batchCode={savedBatch.batchCode} justConfirmed />
          )}

          <InvoiceGstFlags flags={savedBatch.invoiceGstFlags} />

          {savedBatch.acceptedLabels.length > 0 && (
            <div className="bg-gray-50 border border-gray-200 rounded-xl px-4 py-3 text-left" data-testid="credits-accepted">
              <p className="text-xs font-semibold text-gray-800">You accepted:</p>
              <ul className="list-disc pl-4 mt-1 space-y-0.5">
                {savedBatch.acceptedLabels.map((l) => (
                  <li key={l} className="text-xs text-gray-700">{l.replace(/^I understand /, '')}</li>
                ))}
              </ul>
            </div>
          )}

          {savedBatch.skipped.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl text-left overflow-hidden">
              <div className="px-4 py-2.5 border-b border-amber-100">
                <p className="text-xs font-semibold text-amber-800 flex items-center gap-2">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {skippedHeader(savedBatch.skipped)}
                </p>
              </div>
              <div className="divide-y divide-amber-100 max-h-52 overflow-y-auto">
                {savedBatch.skipped.slice(0, 12).map((s, i) => (
                  <div key={i} className="px-4 py-2">
                    <p className="text-xs font-medium text-gray-800">
                      {isDeductionSkip(s)
                        ? `${s.outletId} · ${s.fieldName} · −${Math.abs(s.points).toLocaleString('en-IN')} pts · NOT deducted`
                        : `${s.outletId} · ${s.fieldName} · ${s.points.toLocaleString('en-IN')} pts`}
                    </p>
                    <p className="text-xs text-amber-700 mt-0.5">{skipReasonLabel(s.reason)}</p>
                  </div>
                ))}
                {savedBatch.skipped.length > 12 && (
                  <p className="px-4 py-2 text-xs text-amber-700">
                    …and {savedBatch.skipped.length - 12} more — see the downloaded report.
                  </p>
                )}
              </div>
            </div>
          )}
          <div className="flex gap-3 justify-center pt-2">
            <button
              onClick={handleDownloadReport}
              className="flex items-center gap-2 px-4 py-2 border border-gray-300 rounded-lg text-sm text-gray-700 hover:bg-gray-50"
            >
              <Download className="w-4 h-4" />
              Download Report
            </button>
            <button
              onClick={handleReset}
              className="flex items-center gap-2 px-4 py-2 border border-gray-300 rounded-lg text-sm text-gray-700 hover:bg-gray-50"
            >
              <Upload className="w-4 h-4" />
              New Upload
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
