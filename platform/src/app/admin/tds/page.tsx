'use client';

/**
 * Admin TDS page — P6.5d
 *
 * Features:
 *   - FY selector
 *   - 194R tab (CLIENT_ADMIN + GIFSY_ADMIN): liability table + export + off-platform upload
 *   - 194C tab (GIFSY_ADMIN only): liability table + export
 *   - Deposit upload panel (section toggle, preview→apply two-step)
 *
 * Money: all API fields are integer paise; displayed via formatINR from @/lib/money
 * Auth:  bearer token from localStorage (matches other admin pages)
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  Download,
  FileSpreadsheet,
  AlertTriangle,
  CheckCircle,
  XCircle,
  RotateCcw,
  ChevronDown,
  Landmark,
} from 'lucide-react';
import { useAdminSession } from '@/lib/admin-session';
import { authHeader } from '@/lib/api-client';
import {
  readJsonSafe,
  responseErrorMessage,
  networkErrorMessage,
  NOTHING_SAVED_NOTE,
} from '@/lib/safe-response';

/** TDS apply (off-platform / deposits) is ONE insert — all-or-nothing — and a re-upload of the same rows
 *  is de-duplicated server-side, so a lost response means "the whole file may have been saved", never "some". */
const TDS_APPLY_MAYBE_NOTE = 'It may have been saved — refresh and check before uploading again.';
import { formatInrPaise as formatINR } from '@/lib/money-format';
import { deducteeCellLabel, type NoPanDeductee } from '@/lib/tds-deductee-label';
import { formatCountFrom } from '@/components/operator/tds-imported-payouts-card';
import { downloadButtonLabel, useDownloadAction } from '@/lib/exports/use-download-action';
import { DownloadActionStatus } from '@/components/exports/download-action-status';
import { UploadTruncationNote, TRUNCATION_NEXT } from '@/components/admin/UploadTruncationNote';

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Present on a 194R / 194C row only when a payout on that PAN was reversed (fix round B — D1/D3/M2). Absent → the
 * row renders exactly as before. Paise fields are bigint-as-string like the rest of this endpoint; `notes` are
 * API-authored and shown verbatim.
 */
interface TdsReversalFlag {
  reversedPaise: number | string;
  items: Array<{ amountPaise: number | string; reversedAt: string; period: string; outletCode: string; retroactive: boolean }>;
  belowThresholdAfterReversal: boolean;
  notes: string[];
}

interface Tds194RRow {
  panNumber:        string;
  noPanDeductee?:   NoPanDeductee;
  unlinkedNoPanDeposit?: boolean;
  baseFyTotalPaise: number | string;
  liabilityPaise:   number | string;
  depositedPaise:   number | string;
  outstandingPaise: number | string;
  /** "TDS for month" (YYYY-MM) of the deposits counted on this row. */
  depositForPeriods?: string[];
  // ── D10 (owner 2026-11-18): how the year's TDS was worked out ──
  methodology?: 'DEDUCT' | 'GROSS_UP';
  ratePct?: number;
  cashBasePaise?: number | string;
  nonCashBasePaise?: number | string;
  deductLiabilityPaise?: number | string;
  clientBorneLiabilityPaise?: number | string;
  deductedPaise?: number | string;
  importedVendorDepositPaise?: number | string;
  /** B-M2: e.g. TDS withheld with no benefit counted this year — shown, never silent. */
  note?: string;
  /** Owner 2026-11-18: TDS taken in excess (flag only — no automatic refund). */
  excessDeductedPaise?: number | string;
  carryForwardDroppedPaise?: number | string;
  reversal?: TdsReversalFlag;
  /** Off-portal payments register: paid outside the portal (in the base) — only on rows that have any. */
  offPortalPaidPaise?: number | string;
  /** Of which paid in full on the Deduct method — TDS NOT withheld (a shortfall). */
  offPortalNotWithheldPaise?: number | string;
  /** The TDS amount short on those off-portal payments. */
  offPortalShortfallTdsPaise?: number | string;
}

interface Tds194RResponse {
  section:  string;
  fyLabel:  string;
  /** Per-tenant setting: imported (vendor) payouts paid on/after this date are in the base (null/absent = OFF). */
  importedPayoutsCountedFrom?: string | null;
  /** The API's summary keys (TdsController serializeSummary194R) — total*, NOT the row names. */
  summary: {
    totalBasePaise:        number | string;
    totalLiabilityPaise:   number | string;
    totalDepositedPaise:   number | string;
    totalOutstandingPaise: number | string;
    totalExcessDeductedPaise?: number | string;
    excessRetailerCount?: number;
    /** Count of rows carrying a `reversal` flag (newer API). */
    reversalFlags?: number;
    /** Off-portal payments register (only when any row has off-portal payments). */
    totalOffPortalPaidPaise?: number | string;
    totalOffPortalNotWithheldPaise?: number | string;
    totalOffPortalShortfallTdsPaise?: number | string;
    offPortalNotWithheldRetailerCount?: number;
    /** B5a: scratch prizes whose TDS method is not yet recorded (only when there are any) — inside the liability. */
    totalOffPortalMethodPendingPaise?: number | string;
    offPortalMethodPendingRetailerCount?: number;
  };
  rows: Tds194RRow[];
}

interface Tds194CRow {
  panNumber:               string;
  noPanDeductee?:          NoPanDeductee;
  unlinkedNoPanDeposit?: boolean;
  entityType:              string;
  maxSinglePaise:          number | string;
  thresholdMet:            boolean;
  liabilityPaise:          number | string;
  liabilityNoThresholdPaise: number | string;
  depositedPaise:          number | string;
  outstandingPaise:        number | string;
  depositForPeriods?:      string[];
  reversal?:               TdsReversalFlag;
  /** Off-portal payments register (only on rows that have any). */
  offPortalPaidPaise?:        number | string;
  offPortalNotWithheldPaise?: number | string;
  offPortalShortfallTdsPaise?: number | string;
  /** API-authored explanation — shown verbatim. */
  note?:                   string;
}

interface Tds194CResponse {
  section: string;
  fyLabel: string;
  /** The API's summary keys (TdsController serializeSummary194C) — total*, NOT the row names. */
  summary: {
    totalLiabilityPaise:            number | string;
    totalLiabilityNoThresholdPaise: number | string;
    totalDepositedPaise:            number | string;
    totalOutstandingPaise:          number | string;
    reversalFlags?:                 number;
  };
  rows: Tds194CRow[];
}

/** Backend row messages are `{ row, message }` objects (older builds: plain strings). */
type UploadRowMessage = string | { row: number; message: string };

interface UploadResult {
  processed: number;
  succeeded: number;
  skipped:   number;
  failed:    number;
  errors:    UploadRowMessage[];
  /** Non-blocking notices, e.g. "PAN found on file for outlet X — counted under that PAN". */
  warnings?: UploadRowMessage[];
  /** Memory-safety (2026-11-13): errors / warnings are capped at 500 each — `failed` and
   *  `warningCount` carry the true totals. */
  errorsTruncated?: boolean;
  warningCount?: number;
  warningsTruncated?: boolean;
}

const rowMessageText = (m: UploadRowMessage): string => (typeof m === 'string' ? m : m.message);

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Numeric paise that may arrive as number or numeric string → always number */
function p(v: number | string | undefined | null): number {
  return Number(v ?? 0);
}

/** Current and recent financial years (e.g. "2025-26", "2024-25") */
function buildFyOptions(): string[] {
  const now   = new Date();
  const year  = now.getFullYear();
  const month = now.getMonth() + 1; // 1-indexed
  // FY starts April; current FY is year-1 if before April
  const startYear = month >= 4 ? year : year - 1;
  return [0, 1, 2].map((offset) => {
    const s = startYear - offset;
    return `${s}-${String(s + 1).slice(-2)}`;
  });
}

/** Trigger a browser download of a blob response (xlsx) */
async function downloadXlsx(url: string, filename: string): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: authHeader() });
    if (!res.ok) {
      try {
        const j = (await res.json()) as { error?: string; message?: string };
        return j.error ?? j.message ?? `HTTP ${res.status}`;
      } catch { return `HTTP ${res.status}`; }
    }
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement('a'), {
      href:     objectUrl,
      download: filename,
    });
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(objectUrl);
    return null; // no error
  } catch (err) {
    return err instanceof Error ? err.message : 'Download failed';
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-03" → "Mar-2026" (anything else unchanged). */
function formatForPeriod(period: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  const idx = m ? Number(m[2]) - 1 : -1;
  return m && idx >= 0 && idx < 12 ? `${MONTHS[idx]}-${m[1]}` : period;
}

// ─── Sub-components ───────────────────────────────────────────────────────────

/** Deposited amount + the "TDS for month" the counted deposits pay for. */
function DepositedCell({ paise, periods }: { paise: number | string; periods?: string[] }) {
  return (
    <>
      <span>{formatINR(p(paise))}</span>
      {periods && periods.length > 0 && (
        <span className="block text-[11px] text-gray-400" title="TDS for month of the deposits counted here">
          for {periods.map(formatForPeriod).join(', ')}
        </span>
      )}
    </>
  );
}

function OutstandingCell({ paise }: { paise: number | string }) {
  const v = p(paise);
  if (v === 0) return <span className="text-gray-500">—</span>;
  if (v < 0)   return <span className="text-emerald-600 font-semibold">{formatINR(-v)} cr</span>;
  return <span className="font-semibold text-red-600">{formatINR(v)}</span>;
}

function SummaryCard({ label, paise, testId }: { label: string; paise: number | string; testId?: string }) {
  return (
    <div className="bg-white border border-gray-200 rounded-xl p-4" data-testid={testId}>
      <p className="text-xs text-gray-500">{label}</p>
      <p className="text-lg font-bold text-gray-900 mt-1">{formatINR(p(paise))}</p>
    </div>
  );
}

/** Amber flag + API notes on a row whose PAN had a reversed payout (D1/D3/M2). */
function ReversalFlagCell({ flag }: { flag?: TdsReversalFlag }) {
  if (!flag) return null;
  const retroactive = flag.items?.some((i) => i.retroactive);
  return (
    <div data-testid="tds-reversal-flag" className="mt-1 font-sans space-y-0.5">
      <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 text-amber-800 border border-amber-200 px-2 py-0.5 text-[10px] font-semibold">
        <AlertTriangle className="w-3 h-3" aria-hidden />
        Reversed {formatINR(p(flag.reversedPaise))}
        {flag.belowThresholdAfterReversal && ' · below threshold'}
        {retroactive && ' · changed after reversal'}
      </span>
      {flag.notes?.length > 0 && (
        <ul className="text-[11px] text-amber-800 list-disc pl-4 whitespace-normal">
          {flag.notes.map((n, i) => <li key={i}>{n}</li>)}
        </ul>
      )}
    </div>
  );
}

/** One-line summary above a liability table when any row is flagged. */
/**
 * Off-portal payments register — the loud banner when payments made OUTSIDE the portal were paid in full on the
 * Deduct method (TDS NOT withheld): that TDS is a shortfall the client has to cover.
 */
function OffPortalShortfallBanner({
  paise, shortfallTdsPaise, retailers, testId,
}: { paise: number; shortfallTdsPaise?: number; retailers?: number; testId: string }) {
  if (!(paise > 0) && !((shortfallTdsPaise ?? 0) > 0)) return null;
  return (
    <div role="alert" data-testid={testId} className="flex items-start gap-2 bg-red-50 border border-red-300 rounded-xl px-4 py-3 text-sm text-red-800">
      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden />
      <div>
        <p className="font-semibold">TDS not withheld on off-portal payments — shortfall</p>
        {shortfallTdsPaise !== undefined && (
          <p className="mt-0.5 font-semibold" data-testid={`${testId}-tds`}>TDS shortfall {formatINR(shortfallTdsPaise)}</p>
        )}
        <p className="text-xs mt-0.5">
          {formatINR(paise)} was paid outside the portal on the Deduct method without withholding TDS
          {retailers != null && retailers > 0 ? ` (${retailers} payee${retailers === 1 ? '' : 's'})` : ''}. Where the payee is
          over the yearly threshold, the TDS on it is due and nothing was withheld; below the threshold nothing is due yet. Each
          affected row below says which — see also the Off-portal payments register.
        </p>
      </div>
    </div>
  );
}

/** Off-portal figures on a 194R / 194C row (only when the row has any). */
function OffPortalRowLines({
  row, testId,
}: { row: { offPortalPaidPaise?: number | string; offPortalNotWithheldPaise?: number | string; offPortalShortfallTdsPaise?: number | string }; testId: string }) {
  if (row.offPortalPaidPaise === undefined && row.offPortalNotWithheldPaise === undefined && row.offPortalShortfallTdsPaise === undefined) return null;
  return (
    <div className="mt-1 font-sans text-[11px] leading-snug" data-testid={testId}>
      {row.offPortalPaidPaise !== undefined && (
        <div className="text-gray-600">Paid outside the portal: {formatINR(p(row.offPortalPaidPaise))}</div>
      )}
      {p(row.offPortalNotWithheldPaise ?? 0) > 0 && (
        <div className="font-semibold text-red-700">TDS not withheld on {formatINR(p(row.offPortalNotWithheldPaise))} paid off-portal</div>
      )}
      {p(row.offPortalShortfallTdsPaise ?? 0) > 0 && (
        <div className="font-semibold text-red-700" data-testid={`${testId}-row-shortfall`}>TDS shortfall {formatINR(p(row.offPortalShortfallTdsPaise))}</div>
      )}
    </div>
  );
}

function ReversalSummaryLine({ count, testId }: { count: number; testId: string }) {
  if (count <= 0) return null;
  return (
    <p data-testid={testId} role="note" className="mx-4 mt-3 flex items-start gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
      <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden />
      {count} PAN{count === 1 ? '' : 's'} changed after a payout reversal — see the flagged rows below; revise the TDS return if
      it was already filed.
    </p>
  );
}

/** Deposit-upload guidance: which FY a deposit counts for. */
function DepositForMonthHint() {
  return (
    <div data-testid="deposit-for-month-hint" className="space-y-1">
      <p>
        Each deposit counts for the financial year of the <strong>month whose TDS it pays</strong> — fill the
        optional <strong>TDS for month</strong> column (e.g. <code>2026-03</code> or <code>Mar-2026</code>). Left blank:
        a deposit made on the 1st–7th counts for the previous month, one made 8–30 April counts for March,
        otherwise its own month. So March TDS deposited in April stays in the March financial year.
        Dates are read day-first (<code>07/04/2026</code> = 7 April 2026).
      </p>
      <p data-testid="deposit-upload-warnings">
        <strong>Do not upload TDS that Gifsy already withheld from payouts</strong> (the &ldquo;deduct&rdquo;
        method) — it is already counted as withheld, so uploading it again counts it twice.{' '}
        <strong>An uploaded deposit cannot be edited or deleted</strong> — check every row in the preview
        before you apply. A deposit already uploaded (same PAN, date and amount) is skipped, or rejected if
        its TDS for month differs.
      </p>
    </div>
  );
}

/** Two-step upload panel: template download → pick file → preview (apply=false) → confirm (apply=true) */
function UploadPanel({
  title,
  templateUrl,
  templateFilename,
  uploadUrlFn,
  onApplied,
  hint,
}: {
  title:             string;
  /** Optional guidance shown under the title (e.g. the deposit "TDS for month" column). */
  hint?:             React.ReactNode;
  templateUrl:       string;
  templateFilename:  string;
  /** Returns the upload URL with the correct apply=true|false param */
  uploadUrlFn:       (apply: boolean) => string;
  /** Called after a successful apply so parent can refresh the table */
  onApplied:         () => void;
}) {
  const fileInputRef   = useRef<HTMLInputElement>(null);
  // Store the picked File in state so we can re-submit it on confirm
  const pendingFileRef = useRef<File | null>(null);
  const [fileName,      setFileName]      = useState('');
  const [uploading,     setUploading]     = useState(false);
  const [uploadError,   setUploadError]   = useState('');
  const [preview,       setPreview]       = useState<UploadResult | null>(null);
  const [confirming,    setConfirming]    = useState(false);
  const [confirmError,  setConfirmError]  = useState('');
  const [done,          setDone]          = useState(false);
  const [dlError,       setDlError]       = useState('');

  async function handleDownloadTemplate() {
    setDlError('');
    const err = await downloadXlsx(templateUrl, templateFilename);
    if (err) setDlError(err);
  }

  async function handleFile(file: File) {
    pendingFileRef.current = file;
    setFileName(file.name);
    setUploading(true);
    setUploadError('');
    setPreview(null);
    setDone(false);
    setConfirmError('');

    try {
      const form = new FormData();
      form.append('file', file);
      let res: Response;
      try {
        res = await fetch(uploadUrlFn(false), {
          method:  'POST',
          headers: authHeader(),
          body:    form,
        });
      } catch {
        // Preview only (apply=false) — nothing is written, so a dropped connection is safe to retry.
        setUploadError(networkErrorMessage(NOTHING_SAVED_NOTE));
        return;
      }
      const json = await readJsonSafe<{ success: boolean; data?: UploadResult; error?: string }>(res);
      if (!json) {
        setUploadError(responseErrorMessage(res, json, NOTHING_SAVED_NOTE));
        return;
      }
      if (!res.ok || !json.success) {
        setUploadError(json.error ?? `Upload failed (HTTP ${res.status})`);
        return;
      }
      setPreview(json.data!);
    } catch {
      setUploadError('Something went wrong showing the preview. Nothing was saved — please try again.');
    } finally {
      setUploading(false);
    }
  }

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) handleFile(file);
    // Reset value so same file can be re-picked; the File object itself is kept in pendingFileRef
    e.target.value = '';
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) handleFile(file);
  }

  async function handleConfirm() {
    if (!preview) return;
    const file = pendingFileRef.current;
    if (!file) {
      setConfirmError('No file found — please re-select and preview again.');
      return;
    }
    setConfirming(true);
    setConfirmError('');

    try {
      const form = new FormData();
      form.append('file', file);
      let res: Response;
      try {
        res = await fetch(uploadUrlFn(true), {
          method:  'POST',
          headers: authHeader(),
          body:    form,
        });
      } catch {
        setConfirmError(networkErrorMessage(TDS_APPLY_MAYBE_NOTE));
        return;
      }
      const json = await readJsonSafe<{ success: boolean; data?: UploadResult; error?: string }>(res);
      if (!json) {
        setConfirmError(responseErrorMessage(res, json, TDS_APPLY_MAYBE_NOTE));
        return;
      }
      if (!res.ok || !json.success) {
        setConfirmError(json.error ?? `Apply failed (HTTP ${res.status})`);
        return;
      }
      setDone(true);
      pendingFileRef.current = null;
      onApplied();
    } catch {
      setConfirmError(`Something went wrong showing the result. ${TDS_APPLY_MAYBE_NOTE}`);
    } finally {
      setConfirming(false);
    }
  }

  function handleReset() {
    pendingFileRef.current = null;
    setFileName('');
    setPreview(null);
    setDone(false);
    setUploadError('');
    setConfirmError('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  return (
    <div className="bg-white border border-gray-200 rounded-xl p-5 space-y-4">
      <h3 className="font-semibold text-gray-900 text-sm">{title}</h3>
      {hint && <div className="text-xs text-gray-500 leading-relaxed">{hint}</div>}

      {/* Template download */}
      <div className="flex items-center gap-3">
        <button
          onClick={handleDownloadTemplate}
          className="flex items-center gap-2 px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-700 hover:bg-gray-50"
        >
          <Download className="w-4 h-4" />
          Download Template
        </button>
        {dlError && <p className="text-xs text-red-600">{dlError}</p>}
      </div>

      {/* Drop zone */}
      {!done && (
        <div
          onDrop={handleDrop}
          onDragOver={(e) => e.preventDefault()}
          onClick={() => fileInputRef.current?.click()}
          className="border-2 border-dashed border-gray-200 rounded-xl px-6 py-8 text-center cursor-pointer hover:border-[var(--brand-primary)] hover:bg-green-50/20 transition-colors"
        >
          <FileSpreadsheet className="w-8 h-8 text-gray-300 mx-auto mb-2" />
          {fileName
            ? <p className="text-sm font-medium text-gray-700">{fileName}</p>
            : (
              <>
                <p className="text-sm text-gray-400">Drop your filled template here or <span className="text-[var(--brand-primary)] font-medium underline">browse</span></p>
                <p className="text-xs text-gray-300 mt-1">.xlsx files only</p>
              </>
            )}
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx"
            onChange={handleFileChange}
            className="hidden"
          />
        </div>
      )}

      {uploading && (
        <div className="flex items-center gap-2 text-sm text-gray-500">
          <div className="w-4 h-4 border-2 border-gray-200 border-t-[var(--brand-primary)] rounded-full animate-spin" />
          Uploading and parsing…
        </div>
      )}

      {uploadError && (
        <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5 text-sm text-red-700">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          {uploadError}
        </div>
      )}

      {/* Preview */}
      {preview && !done && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { label: 'Processed', value: preview.processed, color: 'gray'  },
              { label: 'Succeeded', value: preview.succeeded, color: 'green' },
              { label: 'Skipped',   value: preview.skipped,   color: 'gray'  },
              { label: 'Failed',    value: preview.failed,    color: preview.failed > 0 ? 'red' : 'gray' },
            ].map((s) => (
              <div
                key={s.label}
                className={`rounded-xl border px-4 py-3 text-center ${
                  s.color === 'green' ? 'bg-green-50 border-green-200 text-green-700'
                  : s.color === 'red' ? 'bg-red-50 border-red-200 text-red-700'
                  : 'bg-gray-50 border-gray-200 text-gray-700'
                }`}
              >
                <p className="text-2xl font-bold">{s.value}</p>
                <p className="text-xs font-medium mt-0.5 opacity-70">{s.label}</p>
              </div>
            ))}
          </div>

          <UploadTruncationNote shown={preview.errors.length} total={preview.failed} truncated={preview.errorsTruncated} noun="errors" next={TRUNCATION_NEXT.PREVIEW} />
          {preview.errors.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 max-h-40 overflow-y-auto space-y-1">
              <p className="text-xs font-semibold text-amber-800">Errors ({preview.errorsTruncated ? preview.failed : preview.errors.length})</p>
              {preview.errors.map((e, i) => (
                <p key={i} className="text-xs text-amber-700">• {rowMessageText(e)}</p>
              ))}
            </div>
          )}

          <UploadTruncationNote shown={preview.warnings?.length ?? 0} total={preview.warningCount} truncated={preview.warningsTruncated} noun="notes" next="Notes don't block the upload; the counts above cover every row." />
          {(preview.warnings?.length ?? 0) > 0 && (
            <div data-testid="tds-upload-warnings" className="bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 max-h-40 overflow-y-auto space-y-1">
              <p className="text-xs font-semibold text-blue-800">Notes ({preview.warningCount ?? preview.warnings!.length})</p>
              {preview.warnings!.map((w, i) => (
                <p key={i} className="text-xs text-blue-700">• {rowMessageText(w)}</p>
              ))}
            </div>
          )}

          {confirmError && (
            <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2.5 text-sm text-red-700">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              {confirmError}
            </div>
          )}

          <div className="flex gap-3">
            <button
              onClick={handleConfirm}
              disabled={confirming}
              className="flex items-center gap-2 px-4 py-2.5 bg-[var(--brand-primary)] text-white rounded-lg text-sm font-medium hover:opacity-90 disabled:opacity-40"
            >
              <CheckCircle className="w-4 h-4" />
              {confirming ? 'Applying…' : 'Confirm & Apply'}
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
      {done && (
        <div className="flex items-center gap-3 bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3">
          <CheckCircle className="w-5 h-5 text-emerald-600 shrink-0" />
          <div>
            <p className="text-sm font-semibold text-emerald-800">Applied successfully</p>
            {preview && (
              <p className="text-xs text-emerald-700 mt-0.5">
                {preview.succeeded} succeeded · {preview.skipped} skipped · {preview.failed} failed
              </p>
            )}
          </div>
          <button
            onClick={handleReset}
            className="ml-auto text-xs text-emerald-700 underline hover:no-underline"
          >
            Upload another
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Main Page ─────────────────────────────────────────────────────────────────

export default function AdminTdsPage() {
  const session  = useAdminSession();
  const isGifsy  = session.role === 'GIFSY_ADMIN';

  const fyOptions = buildFyOptions();
  const [fy,        setFy]        = useState(fyOptions[0] ?? '2025-26');
  const [activeTab, setActiveTab] = useState<'194R' | '194C'>('194R');

  // ── 194R data ──────────────────────────────────────────────────────────────
  const [r194Loading, setR194Loading] = useState(false);
  const [r194Error,   setR194Error]   = useState('');
  const [r194,        setR194]        = useState<Tds194RResponse | null>(null);
  const dl194R = useDownloadAction();

  const fetch194R = useCallback(async () => {
    setR194Loading(true);
    setR194Error('');
    try {
      const res  = await fetch(`/api/admin/tds/194r?fy=${encodeURIComponent(fy)}`, { headers: authHeader() });
      const json = (await res.json()) as { success: boolean; data?: Tds194RResponse; error?: string };
      if (!res.ok || !json.success) {
        setR194Error(json.error ?? `Failed to load 194R data (HTTP ${res.status})`);
        return;
      }
      setR194(json.data!);
    } catch (err) {
      setR194Error(err instanceof Error ? err.message : 'Failed to load 194R data');
    } finally {
      setR194Loading(false);
    }
  }, [fy]);

  // ── 194C data ──────────────────────────────────────────────────────────────
  const [r194cLoading, setR194cLoading] = useState(false);
  const [r194cError,   setR194cError]   = useState('');
  const [r194c,        setR194c]        = useState<Tds194CResponse | null>(null);
  const dl194C = useDownloadAction();

  const fetch194C = useCallback(async () => {
    if (!isGifsy) return;
    setR194cLoading(true);
    setR194cError('');
    try {
      const res  = await fetch(`/api/admin/tds/194c?fy=${encodeURIComponent(fy)}`, { headers: authHeader() });
      const json = (await res.json()) as { success: boolean; data?: Tds194CResponse; error?: string };
      if (!res.ok || !json.success) {
        setR194cError(json.error ?? `Failed to load 194C data (HTTP ${res.status})`);
        return;
      }
      setR194c(json.data!);
    } catch (err) {
      setR194cError(err instanceof Error ? err.message : 'Failed to load 194C data');
    } finally {
      setR194cLoading(false);
    }
  }, [fy, isGifsy]);

  // ── Deposit upload section toggle ──────────────────────────────────────────
  const [depositSection, setDepositSection] = useState<'194R' | '194C'>('194R');

  // Load on mount and when FY changes
  useEffect(() => {
    fetch194R();
  }, [fetch194R]);

  useEffect(() => {
    if (isGifsy) fetch194C();
  }, [fetch194C, isGifsy]);

  // 194R / 194C ledger exports: 200 → saves straight away; 202 → prepared in the background
  // and shown on the Downloads page.
  function handleDownload194R() {
    void dl194R.run(`/api/admin/tds/194r/export?fy=${encodeURIComponent(fy)}`, {
      fallbackFileName: `tds-194r-${fy}.xlsx`,
    });
  }

  function handleDownload194C() {
    void dl194C.run(`/api/admin/tds/194c/export?fy=${encodeURIComponent(fy)}`, {
      fallbackFileName: `tds-194c-${fy}.xlsx`,
    });
  }

  const tabs = [
    { id: '194R' as const, label: '194R — Perquisites',      show: true },
    { id: '194C' as const, label: '194C — Contractor (Gifsy)',show: isGifsy },
  ].filter((t) => t.show);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-[var(--brand-primary)]/10 flex items-center justify-center">
          <Landmark className="w-5 h-5 text-[var(--brand-primary)]" />
        </div>
        <div>
          <h2 className="text-xl font-bold text-gray-900">TDS Management</h2>
          <p className="text-sm text-gray-500">Liability overview, deposit tracking, and bulk uploads.</p>
        </div>

        {/* FY selector */}
        <div className="ml-auto flex items-center gap-2">
          <label className="text-xs font-medium text-gray-600">Financial Year</label>
          <div className="relative">
            <select
              value={fy}
              onChange={(e) => setFy(e.target.value)}
              className="border border-gray-200 rounded-lg pl-3 pr-8 py-2 text-sm text-gray-700 bg-white focus:outline-none focus:border-gray-400 appearance-none"
            >
              {fyOptions.map((f) => (
                <option key={f} value={f}>{f}</option>
              ))}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2 top-2.5 w-4 h-4 text-gray-400" />
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 bg-gray-100 rounded-xl p-1 w-fit">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${
              activeTab === tab.id
                ? 'bg-white text-gray-900 shadow-sm'
                : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* ── 194R Tab ─────────────────────────────────────────────────────────── */}
      {activeTab === '194R' && (
        <div className="space-y-5">
          {r194?.importedPayoutsCountedFrom && (
            <p
              data-testid="tds-194r-imported-note"
              role="note"
              className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2"
            >
              Includes imported (vendor) payouts paid on/after {formatCountFrom(r194.importedPayoutsCountedFrom)} — liability
              only, payer-borne (nothing was withheld from those payouts). Set on the TDS Treatment screen.
            </p>
          )}
          {r194 && (
            <OffPortalShortfallBanner
              testId="r194-offportal-shortfall"
              paise={p(r194.summary.totalOffPortalNotWithheldPaise ?? 0)}
              shortfallTdsPaise={r194.summary.totalOffPortalShortfallTdsPaise !== undefined ? p(r194.summary.totalOffPortalShortfallTdsPaise) : undefined}
              retailers={r194.summary.offPortalNotWithheldRetailerCount}
            />
          )}
          {/* Summary cards */}
          {r194 && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <SummaryCard label="Total Amount Paid"  paise={r194.summary.totalBasePaise}        testId="r194-summary-base" />
              <SummaryCard label="TDS Liability"      paise={r194.summary.totalLiabilityPaise}   testId="r194-summary-liability" />
              <SummaryCard label="Deposited"          paise={r194.summary.totalDepositedPaise}   testId="r194-summary-deposited" />
              <SummaryCard label="Outstanding"        paise={r194.summary.totalOutstandingPaise} testId="r194-summary-outstanding" />
              {p(r194.summary.totalExcessDeductedPaise ?? 0) > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-4" data-testid="r194-summary-excess">
                  <p className="text-xs text-amber-800">TDS taken in excess (flag only — no refund)</p>
                  <p className="text-lg font-bold text-amber-900 mt-1">{formatINR(p(r194.summary.totalExcessDeductedPaise))}</p>
                  <p className="text-[11px] text-amber-700">
                    {r194.summary.excessRetailerCount ?? 0} retailer{(r194.summary.excessRetailerCount ?? 0) === 1 ? '' : 's'}
                  </p>
                </div>
              )}
            </div>
          )}
          {r194 && p(r194.summary.totalOffPortalMethodPendingPaise ?? 0) > 0 && (
            <p
              data-testid="r194-method-pending"
              role="note"
              className="flex items-start gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2"
            >
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden />
              <span>
                Scratch prizes with TDS method not yet recorded: {formatINR(p(r194.summary.totalOffPortalMethodPendingPaise))} across{' '}
                {r194.summary.offPortalMethodPendingRetailerCount ?? 0} retailer{(r194.summary.offPortalMethodPendingRetailerCount ?? 0) === 1 ? '' : 's'} — counted in the 194R figures above; TDS is due only once a retailer passes the yearly 194R threshold.
              </span>
            </p>
          )}

          {/* Liability table */}
          <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
              <div>
                <h3 className="font-semibold text-gray-900 text-sm">
                  194R Liability — {r194?.fyLabel ?? fy}
                </h3>
                <p className="text-xs text-gray-500 mt-0.5">Section 194R: TDS on perquisites / gifts</p>
              </div>
              <div className="flex flex-col items-end gap-1.5 max-w-xs">
                <button
                  onClick={handleDownload194R}
                  disabled={dl194R.blocked}
                  className="flex items-center gap-2 px-3 py-1.5 border border-gray-300 rounded-lg text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-60"
                >
                  <Download className="w-3.5 h-3.5" />
                  {downloadButtonLabel(dl194R, 'Download 194R Excel')}
                </button>
                {/* Queued / error message — directly below the button. */}
                <DownloadActionStatus action={dl194R} />
              </div>
            </div>

            {r194Loading && (
              <div className="flex items-center justify-center py-12" aria-label="Loading">
                <div className="w-6 h-6 border-2 border-gray-200 border-t-[var(--brand-primary)] rounded-full animate-spin" />
              </div>
            )}

            {r194Error && (
              <div className="flex items-center gap-2 m-4 bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700">
                <XCircle className="w-4 h-4 shrink-0" /> {r194Error}
              </div>
            )}

            {!r194Loading && !r194Error && r194 && (
              <>
                <ReversalSummaryLine
                  testId="tds-194r-reversal-summary"
                  count={r194.summary.reversalFlags ?? r194.rows.filter((r) => r.reversal).length}
                />
                {r194.rows.length === 0 ? (
                  <p className="text-sm text-gray-500 text-center py-10">No 194R records for {fy}.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="bg-gray-50 border-b border-gray-100">
                          <th className="text-left px-4 py-3 text-xs font-semibold text-gray-600">Deductee PAN</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600">Amount Paid</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600" title="Cash = visibility + incentive payouts + UPI/bank redemptions; non-cash = gifts, vouchers, off-platform">Cash / Non-cash</th>
                          <th className="text-left px-4 py-3 text-xs font-semibold text-gray-600">Method · Rate</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600" title="Deducted part = TDS withheld from the retailer's visibility payouts; client-borne = gross-up the client pays">Deducted part / Client-borne</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600">TDS Liability</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600" title="TDS already withheld from payouts — shown for reference, not subtracted from the liability">Deducted so far</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600">Deposited</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600">Outstanding</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {r194.rows.map((row, i) => (
                          <tr key={i} className={`hover:bg-gray-50 transition-colors${row.reversal ? ' bg-amber-50/40' : ''}`}>
                            <td className="px-4 py-3 font-mono text-xs text-gray-800">
                              {deducteeCellLabel(row)}
                              {row.note && (
                                <div className="mt-1 font-sans text-[11px] text-amber-700" data-testid="r194-note">{row.note}</div>
                              )}
                              <OffPortalRowLines row={row} testId="r194-offportal" />
                              <ReversalFlagCell flag={row.reversal} />
                            </td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatINR(p(row.baseFyTotalPaise))}</td>
                            <td className="px-4 py-3 text-right text-xs text-gray-600" data-testid="r194-cash-noncash">
                              {formatINR(p(row.cashBasePaise ?? 0))} / {formatINR(p(row.nonCashBasePaise ?? 0))}
                            </td>
                            <td className="px-4 py-3 text-xs text-gray-600" data-testid="r194-method">
                              {row.methodology === 'DEDUCT' ? 'Deduct' : 'Gross-up'}{row.ratePct != null ? ` · ${row.ratePct}%` : ''}
                            </td>
                            <td className="px-4 py-3 text-right text-xs text-gray-600" data-testid="r194-parts">
                              {formatINR(p(row.deductLiabilityPaise ?? 0))} / {formatINR(p(row.clientBorneLiabilityPaise ?? 0))}
                            </td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatINR(p(row.liabilityPaise))}</td>
                            <td className="px-4 py-3 text-right text-gray-700" data-testid="r194-deducted">
                              {formatINR(p(row.deductedPaise ?? 0))}
                              {p(row.excessDeductedPaise ?? 0) > 0 && (
                                <div className="text-[11px] text-amber-700" data-testid="r194-excess">
                                  TDS taken in excess: {formatINR(p(row.excessDeductedPaise))}
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3 text-right text-gray-700">
                              <DepositedCell paise={row.depositedPaise} periods={row.depositForPeriods} />
                              {p(row.importedVendorDepositPaise ?? 0) > 0 && (
                                <div className="text-[11px] text-gray-500" data-testid="r194-imported">
                                  of which imported vendor TDS {formatINR(p(row.importedVendorDepositPaise ?? 0))}
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3 text-right">
                              <OutstandingCell paise={row.outstandingPaise} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Off-platform 194R upload */}
          <UploadPanel
            title="Off-Platform 194R Upload"
            templateUrl="/api/admin/tds/off-platform/template"
            templateFilename={`tds-off-platform-template.xlsx`}
            uploadUrlFn={(apply) =>
              `/api/admin/tds/off-platform/upload?apply=${apply}`
            }
            onApplied={fetch194R}
          />

          {/* Deposit upload — 194R */}
          <UploadPanel
            title="Deposit Upload — 194R"
            templateUrl="/api/admin/tds/deposits/template"
            templateFilename={`tds-deposits-194r-template.xlsx`}
            uploadUrlFn={(apply) =>
              `/api/admin/tds/deposits/upload?section=194R&apply=${apply}`
            }
            onApplied={fetch194R}
            hint={<DepositForMonthHint />}
          />
        </div>
      )}

      {/* ── 194C Tab (GIFSY_ADMIN only) ──────────────────────────────────────── */}
      {activeTab === '194C' && isGifsy && (
        <div className="space-y-5">
          {/* 194C summary has no off-portal totals — summed from the rows (the API returns every row of the year). */}
          {r194c && (
            <OffPortalShortfallBanner
              testId="r194c-offportal-shortfall"
              paise={r194c.rows.reduce((s, r) => s + p(r.offPortalNotWithheldPaise ?? 0), 0)}
              shortfallTdsPaise={
                r194c.rows.some((r) => r.offPortalShortfallTdsPaise !== undefined)
                  ? r194c.rows.reduce((s, r) => s + p(r.offPortalShortfallTdsPaise ?? 0), 0)
                  : undefined
              }
              retailers={r194c.rows.filter((r) => p(r.offPortalNotWithheldPaise ?? 0) > 0).length}
            />
          )}
          {/* Summary cards */}
          {r194c && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <SummaryCard label="TDS (with threshold)"    paise={r194c.summary.totalLiabilityPaise}            testId="r194c-summary-liability" />
              <SummaryCard label="TDS (no threshold)"     paise={r194c.summary.totalLiabilityNoThresholdPaise} testId="r194c-summary-nothreshold" />
              <SummaryCard label="Deposited"              paise={r194c.summary.totalDepositedPaise}            testId="r194c-summary-deposited" />
              <SummaryCard label="Outstanding"            paise={r194c.summary.totalOutstandingPaise}          testId="r194c-summary-outstanding" />
            </div>
          )}

          {/* Liability table */}
          <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
              <div>
                <h3 className="font-semibold text-gray-900 text-sm">
                  194C Liability — {r194c?.fyLabel ?? fy}
                </h3>
                <p className="text-xs text-gray-500 mt-0.5">Section 194C: TDS on contractor payments</p>
              </div>
              <div className="flex flex-col items-end gap-1.5 max-w-xs">
                <button
                  onClick={handleDownload194C}
                  disabled={dl194C.blocked}
                  className="flex items-center gap-2 px-3 py-1.5 border border-gray-300 rounded-lg text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-60"
                >
                  <Download className="w-3.5 h-3.5" />
                  {downloadButtonLabel(dl194C, 'Download 194C Excel')}
                </button>
                {/* Queued / error message — directly below the button. */}
                <DownloadActionStatus action={dl194C} />
              </div>
            </div>

            {r194cLoading && (
              <div className="flex items-center justify-center py-12" aria-label="Loading">
                <div className="w-6 h-6 border-2 border-gray-200 border-t-[var(--brand-primary)] rounded-full animate-spin" />
              </div>
            )}

            {r194cError && (
              <div className="flex items-center gap-2 m-4 bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700">
                <XCircle className="w-4 h-4 shrink-0" /> {r194cError}
              </div>
            )}

            {!r194cLoading && !r194cError && r194c && (
              <>
                <ReversalSummaryLine
                  testId="tds-194c-reversal-summary"
                  count={r194c.summary.reversalFlags ?? r194c.rows.filter((r) => r.reversal).length}
                />
                {r194c.rows.length === 0 ? (
                  <p className="text-sm text-gray-500 text-center py-10">No 194C records for {fy}.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="bg-gray-50 border-b border-gray-100">
                          <th className="text-left  px-4 py-3 text-xs font-semibold text-gray-600">PAN</th>
                          <th className="text-left  px-4 py-3 text-xs font-semibold text-gray-600">Entity</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600">Max Single Pmt</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600">TDS (with threshold)</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600">TDS (no threshold)</th>
                          <th className="text-center px-4 py-3 text-xs font-semibold text-gray-600">Threshold Met</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600">Deposited</th>
                          <th className="text-right px-4 py-3 text-xs font-semibold text-gray-600">Outstanding</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {r194c.rows.map((row, i) => (
                          <tr key={i} className={`hover:bg-gray-50 transition-colors${row.reversal ? ' bg-amber-50/40' : ''}`}>
                            <td className="px-4 py-3 font-mono text-xs text-gray-800">
                              {deducteeCellLabel(row)}
                              {row.note && (
                                <div className="mt-1 font-sans text-[11px] text-amber-700" data-testid="r194c-note">{row.note}</div>
                              )}
                              <OffPortalRowLines row={row} testId="r194c-offportal" />
                              <ReversalFlagCell flag={row.reversal} />
                            </td>
                            <td className="px-4 py-3 text-xs text-gray-700">{row.entityType}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatINR(p(row.maxSinglePaise))}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatINR(p(row.liabilityPaise))}</td>
                            <td className="px-4 py-3 text-right text-gray-700">{formatINR(p(row.liabilityNoThresholdPaise))}</td>
                            <td className="px-4 py-3 text-center">
                              {row.thresholdMet
                                ? <CheckCircle className="w-4 h-4 text-emerald-500 mx-auto" />
                                : <span className="text-gray-400 text-xs">No</span>}
                            </td>
                            <td className="px-4 py-3 text-right text-gray-700"><DepositedCell paise={row.depositedPaise} periods={row.depositForPeriods} /></td>
                            <td className="px-4 py-3 text-right">
                              <OutstandingCell paise={row.outstandingPaise} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Deposit upload — section toggle */}
          <div className="bg-white border border-gray-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-gray-900 text-sm">Deposit Upload</h3>
              <div className="flex gap-1 bg-gray-100 rounded-lg p-1">
                {(['194R', '194C'] as const).map((s) => (
                  <button
                    key={s}
                    onClick={() => setDepositSection(s)}
                    className={`px-3 py-1 rounded-md text-xs font-semibold transition-all ${
                      depositSection === s
                        ? 'bg-white text-gray-900 shadow-sm'
                        : 'text-gray-500 hover:text-gray-700'
                    }`}
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
            <UploadPanel
              key={depositSection} // remount when section changes so state resets
              title={`Deposit Upload — ${depositSection}`}
              templateUrl={`/api/admin/tds/deposits/template?section=${depositSection}`}
              templateFilename={`tds-deposits-${depositSection.toLowerCase()}-template.xlsx`}
              uploadUrlFn={(apply) =>
                `/api/admin/tds/deposits/upload?section=${depositSection}&apply=${apply}`
              }
              onApplied={depositSection === '194R' ? fetch194R : fetch194C}
              hint={<DepositForMonthHint />}
            />
          </div>
        </div>
      )}

      {/* Guard: 194C tab shown but user is CLIENT_ADMIN (shouldn't happen but belt-and-suspenders) */}
      {activeTab === '194C' && !isGifsy && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-5 py-4">
          <p className="text-sm text-amber-800">
            Section 194C data is only available to Gifsy Platform Admins.
          </p>
        </div>
      )}
    </div>
  );
}
