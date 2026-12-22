'use client';

/**
 * Points Engine — COMPUTE → PREVIEW → EXPORT / COMMIT screen (Wave 3).
 *
 * The credits-upload analog (design §14.4): a stepper SELECT → PREVIEW → ACT.
 *  - SELECT: period month-picker + optional program / KPI filters → POST /preview.
 *  - PREVIEW: engineDisabled banner, 4 summary cards + total points, rule versions used,
 *    then ERROR → SKIP → NO_RULE → OK row groups (first ~25 each + "+N more").
 *  - ACT (operator chooses — §12 #6, BOTH shown): EXPORT the credit-upload file + review
 *    report; and — only when the preview has OK rows AND the engine is on — CREDIT IN PORTAL
 *    (POST /commit → a PENDING batch confirmed in Credits & Payouts, the money gate). The
 *    backend additionally gates directCreditEnabled and 403s otherwise; that message is shown.
 *
 * Reads only the scaffolded api module; ApiResponse unwrapped on every call. No new deps.
 */

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  Coins,
  Download,
  FileSpreadsheet,
  Info,
  Loader2,
  Play,
  RotateCcw,
  Wallet,
  XCircle,
} from 'lucide-react';
import {
  commitCompute,
  downloadExport,
  downloadPayoutReport,
  downloadPayoutWorkingFile,
  downloadPreviewReport,
  previewCompute,
  fetchExportStatus,
  releasesStatus,
  trackerPaymentCheck,
  voidRelease,
} from '@/lib/points-engine/api';
import type {
  ComputeCommitResult,
  ComputePreview,
  ComputePreviewRow,
  PreviewRowStatus,
  TrackerPaymentCheck,
} from '@/lib/points-engine/types';
import { latestEndedQuarterKey, parseQuarterKey, previousQuarterKey, quarterKeyForMonth } from '@/lib/points-engine/types';
import { SearchableSelect } from '@/components/ui/searchable-select';
import { useAdminSession } from '@/lib/admin-session';
import { useGifsySettings } from '@/lib/gifsy-settings';
import type { DownloadOutcome } from '@/lib/exports/download';
import { DownloadActionStatus } from '@/components/exports/download-action-status';
import { downloadButtonLabel, useDownloadAction } from '@/lib/exports/use-download-action';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const ROWS_PER_GROUP = 25;

function getPreviousMonth(): string {
  const now = new Date();
  const y = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
  const m = now.getMonth() === 0 ? 12 : now.getMonth();
  return `${y}-${String(m).padStart(2, '0')}`;
}

/**
 * The quarter picker: the latest FULLY ENDED FY quarter first (the default), then the 7 before it — plus, last, the
 * quarter in progress (so it can be previewed; export / credit stay refused until it ends). Date-relative.
 */
function recentQuarters(n = 8): string[] {
  const now = new Date();
  const current = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const out: string[] = [];
  let key = latestEndedQuarterKey(current);
  for (let i = 0; i < n; i++) {
    out.push(key);
    key = previousQuarterKey(key);
  }
  out.push(quarterKeyForMonth(current)); // in progress — preview only
  return out;
}

function monthLabel(yyyyMm: string): string {
  // A quarter run (YYYY-Qn) names its months: "Oct–Dec 2026 (Q3 FY2026-27)".
  const q = parseQuarterKey(yyyyMm);
  if (q) return `${q.label} (${q.fyLabel})`;
  const [y, m] = yyyyMm.split('-').map(Number);
  if (!y || !m) return yyyyMm;
  return new Date(y, m - 1, 1).toLocaleDateString('en-IN', {
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 'Nov 2026' (the server's file-name month). */
function shortMonth(yyyyMm: string): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  return SHORT_MONTHS[m - 1] ? `${SHORT_MONTHS[m - 1]} ${y}` : yyyyMm;
}

const rupees = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** The run's paid (outlet, field) pairs per class — what the releases refresh needs to keep the KYC lines exact. */
function paidPairs(rows: ComputePreviewRow[], payout: boolean): string[] {
  return rows
    .filter((r) => r.status === 'OK' && !!r.fieldId && (r.awardType === 'PAYOUT') === payout && (payout ? r.payoutRupees ?? 0 : r.points ?? 0) > 0)
    .map((r) => `${r.outletCode}\t${r.fieldId}`);
}

/** The run's credit amount per pair (Σ OK POINTS rows with points > 0), "<outlet>\t<fieldId>" → points. */
function creditAmounts(rows: ComputePreviewRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    if (r.status !== 'OK' || !r.fieldId || r.awardType === 'PAYOUT' || !((r.points ?? 0) > 0)) continue;
    const k = `${r.outletCode}\t${r.fieldId}`;
    out[k] = (out[k] ?? 0) + (r.points as number);
  }
  return out;
}

/** The run's deduction magnitude per pair (Σ −points of OK POINTS rows with points < 0), same key format. */
function deductionAmounts(rows: ComputePreviewRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    if (r.status !== 'OK' || !r.fieldId || r.awardType === 'PAYOUT' || !((r.points ?? 0) < 0)) continue;
    const k = `${r.outletCode}\t${r.fieldId}`;
    out[k] = (out[k] ?? 0) - (r.points as number);
  }
  return out;
}

/** The run's deduction pairs (OK POINTS rows with negative points — returns exceeded sales), same format. */
function deductionPairs(rows: ComputePreviewRow[]): string[] {
  return rows
    .filter((r) => r.status === 'OK' && !!r.fieldId && r.awardType !== 'PAYOUT' && (r.points ?? 0) < 0)
    .map((r) => `${r.outletCode}\t${r.fieldId}`);
}

/** Poll a queued payment file this often (ms) and at most this many times, then refresh the releases once. */
const EXPORT_POLL_MS = 5000;
const EXPORT_POLL_MAX = 120;

function num(n: number | null | undefined): string {
  return n == null ? '—' : n.toLocaleString('en-IN');
}

/** A negative amount with a real minus sign ("−50"); non-negative as num(). */
function signed(n: number): string {
  return n < 0 ? `−${Math.abs(n).toLocaleString('en-IN')}` : n.toLocaleString('en-IN');
}

/**
 * Returns exceeded sales (owner 2026-12-21) — the points / payout cell. Keyed on the structured `returns` flag only.
 * A DEDUCTION row shows its negative points in red; a HELD_AT_ZERO row shows 0 + what it would have been.
 * Only used when `r.returns` is set — rows without it render exactly as before (the caller keeps its old cell).
 */
function ReturnsAmount({ r, payout }: { r: ComputePreviewRow; payout: boolean }) {
  const value = (payout ? r.payoutRupees : r.points) ?? 0;
  if (r.returns === 'DEDUCTION') {
    return (
      <span className="text-red-600" data-testid="row-deduction-amount">
        {payout && value < 0 ? `−₹${Math.abs(value).toLocaleString('en-IN')}` : signed(value)}
      </span>
    );
  }
  return (
    <>
      <span data-testid="row-held-amount">{payout ? `₹${num(value)}` : num(value)}</span>
      {r.returnsWouldBe != null && r.returnsWouldBe < 0 && (
        <span className="block text-[11px] font-normal text-gray-400" data-testid="row-held-would-be">
          would be {payout ? `−₹${Math.abs(r.returnsWouldBe).toLocaleString('en-IN')}` : signed(r.returnsWouldBe)}
        </span>
      )}
    </>
  );
}

/** The explanation-column reason: red for a deduction, amber otherwise (unchanged). */
function RowReason({ r }: { r: ComputePreviewRow }) {
  if (!r.reason) return null;
  return (
    <span
      className={`mr-1 font-semibold ${r.returns === 'DEDUCTION' ? 'text-red-700' : 'text-amber-700'}`}
      data-testid="row-reason"
    >
      {r.reason} —
    </span>
  );
}

type Step = 'select' | 'preview' | 'act';

interface AppliedFilter {
  period: string;
  program?: string | null;
  kpiCode?: string | null;
}

// ─── Row groups ───────────────────────────────────────────────────────────────

const GROUP_STYLES: Record<
  Exclude<PreviewRowStatus, 'OK'>,
  { card: string; head: string; title: string; detail: string; label: string }
> = {
  ERROR: {
    card: 'border-red-200',
    head: 'bg-red-50 border-red-100 text-red-800',
    title: 'text-gray-800',
    detail: 'text-red-600',
    label: 'Errors',
  },
  SKIP: {
    card: 'border-amber-200',
    head: 'bg-amber-50 border-amber-100 text-amber-800',
    title: 'text-gray-800',
    detail: 'text-amber-700',
    label: 'Skipped',
  },
  NO_RULE: {
    card: 'border-gray-200',
    head: 'bg-gray-50 border-gray-100 text-gray-600',
    title: 'text-gray-800',
    detail: 'text-gray-500',
    label: 'No rule',
  },
};

/** APPLIES-TO D5: the backend SKIPs an (outlet, KPI) pair outside the KPI's scope and flags it `skipKind: 'KPI_SCOPE'`
 *  (the row shows its reason verbatim). Structured flag only — a gate's failReason text may contain anything. */
const isKpiScopeSkip = (r: ComputePreviewRow) => r.skipKind === 'KPI_SCOPE';
/** KYC gate (owner 2026-12-02): an OK row withheld because the outlet is not payable (KYC not approved / owner inactive). */
const isKycSkip = (r: ComputePreviewRow) => r.skipKind === 'KYC_NOT_APPROVED';

/** ERROR / SKIP / NO_RULE non-OK groups rendered as a reasoned panel list. */
function NonOkGroup({ status, rows }: { status: Exclude<PreviewRowStatus, 'OK'>; rows: ComputePreviewRow[] }) {
  if (rows.length === 0) return null;
  const s = GROUP_STYLES[status];
  const shown = rows.slice(0, ROWS_PER_GROUP);
  // The full count (shown rows are capped), so an operator sees how many skips are just the KPI scope at work.
  const scopeSkips = status === 'SKIP' ? rows.filter(isKpiScopeSkip).length : 0;
  // KYC gate (owner 2026-12-02): rows the rule would have paid, NOT paid for the period (never paid later).
  const kycRows = status === 'SKIP' ? rows.filter(isKycSkip) : [];
  const kycSkips = kycRows.length;
  const kycOutlets = new Set(kycRows.map((r) => r.outletCode)).size;
  // The full list lives in the review report (points rows) and/or the payout report (payout rows) — name the right one(s).
  const hasPointsRows = rows.some((r) => r.awardType !== 'PAYOUT');
  const hasPayoutRows = rows.some((r) => r.awardType === 'PAYOUT');
  const fullListIn =
    hasPointsRows && hasPayoutRows ? 'the review report (points) and the payout report (₹)' : hasPayoutRows ? 'the payout report' : 'the review report';
  return (
    <div className={`overflow-hidden rounded-xl border bg-white ${s.card}`} data-testid={`group-${status}`}>
      <div className={`flex items-center gap-2 border-b px-4 py-3 ${s.head}`}>
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        <p className="text-xs font-semibold">
          {rows.length.toLocaleString('en-IN')} {s.label.toLowerCase()} row{rows.length !== 1 ? 's' : ''}
        </p>
        {scopeSkips > 0 && (
          <p className="text-xs font-normal" data-testid="skip-kpi-scope-count">
            · {scopeSkips.toLocaleString('en-IN')} because the KPI doesn&apos;t apply to that outlet (KPI scope) — expected, nothing to fix
          </p>
        )}
        {kycSkips > 0 && (
          <p className="text-xs font-normal" data-testid="skip-kyc-count">
            · {kycSkips.toLocaleString('en-IN')} row{kycSkips === 1 ? '' : 's'} ({kycOutlets.toLocaleString('en-IN')} outlet
            {kycOutlets === 1 ? '' : 's'}) not paid for this period — KYC not approved or owner account inactive
          </p>
        )}
      </div>
      <div className="max-h-72 divide-y divide-gray-100 overflow-y-auto">
        {shown.map((r, i) => (
          <div key={`${r.outletCode}-${r.kpiCode}-${i}`} className="px-4 py-2.5">
            <p className={`text-xs font-medium ${s.title}`}>
              <span className="font-semibold text-gray-900">{r.outletCode}</span>
              {r.outletName && <span className="text-gray-400"> · {r.outletName}</span>}
              {' · '}
              <span className="font-mono text-gray-500">{r.kpiCode}</span>
              {(r.achievement != null || r.target != null) && (
                <span className="ml-1 text-gray-400">
                  ({num(r.achievement)} / {num(r.target)})
                </span>
              )}
            </p>
            {(r.reason || r.explanation) && (
              <p className={`mt-0.5 text-xs ${s.detail}`}>• {r.reason ?? r.explanation}</p>
            )}
          </div>
        ))}
      </div>
      {rows.length > shown.length && (
        <p className="border-t border-gray-100 px-4 py-2 text-xs text-gray-400">
          …and {(rows.length - shown.length).toLocaleString('en-IN')} more — download {fullListIn} for the full list.
        </p>
      )}
    </div>
  );
}

/**
 * GIFSY ADMIN: void an earlier credit-upload file / payout report of this period that was never uploaded / sent
 * (reason required, audited) — the only way to release the period again (pay a period once, owner 2026-12-02).
 */
function VoidRelease({ id, onVoided }: { id: string; onVoided: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="ml-2 text-xs font-semibold text-red-700 underline" data-testid="release-void-open">
        Void — this file/report was not used for payment
      </button>
    );
  }
  const submit = async () => {
    setBusy(true);
    setError(null);
    const res = await voidRelease(id, reason);
    setBusy(false);
    if (res.success) onVoided();
    else setError(res.error ?? 'Could not void this release');
  };
  return (
    <div className="mt-2 space-y-1.5">
      <p className="text-[11px] font-semibold text-red-700" role="alert" data-testid="release-void-warning">
        Only void if this file/report was NOT used to pay anyone. If it was, voiding allows a double payment.
      </p>
      <label className="block text-[11px] font-medium text-gray-600">
        Why was it not used for payment? (recorded in the audit log)
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={500}
          className="mt-1 w-full rounded-lg border border-gray-300 px-2 py-1 text-xs"
          data-testid="release-void-reason"
        />
      </label>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy || reason.trim().length < 10}
          className="rounded-lg bg-red-600 px-3 py-1 text-xs font-semibold text-white disabled:opacity-40"
          data-testid="release-void-confirm"
        >
          {busy ? 'Voiding…' : 'Void this release'}
        </button>
        <button type="button" onClick={() => setOpen(false)} className="text-xs text-gray-500 underline">
          Cancel
        </button>
      </div>
      {error && <p className="text-[11px] font-semibold text-red-700" role="alert">{error}</p>}
    </div>
  );
}

/** OK rows rendered as a normal table. */
function OkGroup({
  rows,
  engineDisabled,
  deductionsNotExportable = false,
}: {
  rows: ComputePreviewRow[];
  engineDisabled: boolean;
  deductionsNotExportable?: boolean;
}) {
  if (rows.length === 0) return null;
  const shown = rows.slice(0, ROWS_PER_GROUP);
  // Full count (shown rows are capped): rows whose points are a deduction (returns exceeded sales).
  const deductionRows = rows.filter((r) => r.returns === 'DEDUCTION').length;
  return (
    <div className="overflow-hidden rounded-xl border border-gray-200 bg-white" data-testid="group-OK">
      <div className="flex items-center gap-2 border-b border-emerald-100 bg-emerald-50 px-4 py-3 text-emerald-800">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
        <p className="text-xs font-semibold">
          {rows.length.toLocaleString('en-IN')} row{rows.length !== 1 ? 's' : ''} to credit
        </p>
        {deductionRows > 0 && (
          <p className="text-xs font-semibold text-red-700" data-testid="ok-group-deduction-count">
            · {deductionRows.toLocaleString('en-IN')} of them {deductionRows === 1 ? 'is a deduction' : 'are deductions'} (returns
            exceeded sales) —{' '}
            {deductionsNotExportable
              ? "cannot be applied (the client's credit-upload deduction switch is OFF)"
              : 'applied only through the credit-upload file'}
          </p>
        )}
      </div>
      <div className="max-h-96 overflow-auto">
        <table className="w-full text-left">
          <thead>
            <tr className="sticky top-0 bg-gray-50 text-[10px] font-semibold uppercase tracking-wide text-gray-400">
              <th className="px-4 py-2.5">Outlet</th>
              <th className="px-2 py-2.5">KPI</th>
              <th className="px-2 py-2.5 text-right">Achievement</th>
              <th className="px-2 py-2.5 text-right">Target</th>
              <th className="px-2 py-2.5 text-right">Points</th>
              <th className="px-4 py-2.5">Explanation</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={`${r.outletCode}-${r.kpiCode}-${i}`} className="border-b border-gray-50 text-sm">
                <td className="px-4 py-2.5">
                  <span className="font-medium text-gray-900">{r.outletCode}</span>
                  {r.outletName && <span className="block text-xs text-gray-400">{r.outletName}</span>}
                </td>
                <td className="px-2 py-2.5 font-mono text-xs text-gray-500">{r.kpiCode}</td>
                <td className="px-2 py-2.5 text-right text-gray-700">{num(r.achievement)}</td>
                <td className="px-2 py-2.5 text-right text-gray-700">{num(r.target)}</td>
                <td className="px-2 py-2.5 text-right font-semibold text-gray-900">
                  {r.returns ? <ReturnsAmount r={r} payout={false} /> : num(r.points)}
                </td>
                <td className="px-4 py-2.5 text-xs text-gray-500">
                  {r.narration && (
                    <span className="mb-0.5 block font-semibold text-violet-700" data-testid="row-narration">Credit narration: {r.narration}</span>
                  )}
                  <RowReason r={r} />
                  {r.explanation ?? '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > shown.length && (
        <p className="border-t border-gray-100 px-4 py-2 text-xs text-gray-400">
          Showing the first {shown.length.toLocaleString('en-IN')} of {rows.length.toLocaleString('en-IN')} —
          download the {engineDisabled ? 'review report' : 'credit-upload file or review report'} for all rows.
        </p>
      )}
    </div>
  );
}

/** OK PAYOUT rows rendered as a normal table — the "rows to pay out" report (indigo to parallel the emerald Ok group). */
function PayoutOkGroup({ rows }: { rows: ComputePreviewRow[] }) {
  if (rows.length === 0) return null;
  const shown = rows.slice(0, ROWS_PER_GROUP);
  return (
    <div className="overflow-hidden rounded-xl border border-gray-200 bg-white" data-testid="group-PAYOUT">
      <div className="flex items-center gap-2 border-b border-indigo-100 bg-indigo-50 px-4 py-3 text-indigo-800">
        <Wallet className="h-3.5 w-3.5 shrink-0" />
        <p className="text-xs font-semibold">
          {rows.length.toLocaleString('en-IN')} row{rows.length !== 1 ? 's' : ''} to pay out
        </p>
      </div>
      <div className="max-h-96 overflow-auto">
        <table className="w-full text-left">
          <thead>
            <tr className="sticky top-0 bg-gray-50 text-[10px] font-semibold uppercase tracking-wide text-gray-400">
              <th className="px-4 py-2.5">Outlet</th>
              <th className="px-2 py-2.5">KPI</th>
              <th className="px-2 py-2.5 text-right">Achievement</th>
              <th className="px-2 py-2.5 text-right">Target</th>
              <th className="px-2 py-2.5 text-right">Payout (₹)</th>
              <th className="px-4 py-2.5">Explanation</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={`${r.outletCode}-${r.kpiCode}-${i}`} className="border-b border-gray-50 text-sm">
                <td className="px-4 py-2.5">
                  <span className="font-medium text-gray-900">{r.outletCode}</span>
                  {r.outletName && <span className="block text-xs text-gray-400">{r.outletName}</span>}
                </td>
                <td className="px-2 py-2.5 font-mono text-xs text-gray-500">{r.kpiCode}</td>
                <td className="px-2 py-2.5 text-right text-gray-700">{num(r.achievement)}</td>
                <td className="px-2 py-2.5 text-right text-gray-700">{num(r.target)}</td>
                <td className="px-2 py-2.5 text-right font-semibold text-indigo-700">
                  {r.returns ? <ReturnsAmount r={r} payout /> : <>₹{num(r.payoutRupees)}</>}
                </td>
                <td className="px-4 py-2.5 text-xs text-gray-500">
                  {r.narration && (
                    <span className="mb-0.5 block font-semibold text-violet-700" data-testid="row-narration">Credit narration: {r.narration}</span>
                  )}
                  <RowReason r={r} />
                  {r.explanation ?? '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > shown.length && (
        <p className="border-t border-gray-100 px-4 py-2 text-xs text-gray-400">
          Showing the first {shown.length.toLocaleString('en-IN')} of {rows.length.toLocaleString('en-IN')} —
          download the payout report for all rows.
        </p>
      )}
    </div>
  );
}

// ─── Page ───────────────────────────────────────────────────────────────────────

export default function PointsComputePage() {
  const [step, setStep] = useState<Step>('select');

  // SELECT inputs
  // Monthly run (YYYY-MM → monthly rules) or quarter run (YYYY-Qn → quarterly rules only).
  const [runKind, setRunKind] = useState<'MONTH' | 'QUARTER'>('MONTH');
  const [month, setPeriod] = useState<string>(getPreviousMonth());
  const quarterOptions = recentQuarters();
  const [quarterKey, setQuarterKey] = useState<string>(quarterOptions[0]);
  const period = runKind === 'QUARTER' ? quarterKey : month;
  const [program, setProgram] = useState('');
  const [kpiCode, setKpiCode] = useState('');

  // ── Filter dropdown options (searchable) — same sources the rule builder's Attachment uses, so the
  //    operator picks from the tenant's real configured programs / KPI catalogue instead of free-typing
  //    (a typo like `unnati` ≠ `Unnati` silently matched nothing before). Blank = no filter (unchanged). ──
  const settings = useGifsySettings();
  const programOptions = settings.outletPrograms ?? [];
  const [kpiCodes, setKpiCodes] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/admin/kpis');
        const json = await res.json();
        if (!cancelled && json?.success && Array.isArray(json.data)) {
          setKpiCodes(
            (json.data as Array<{ code: string; enabled?: boolean }>)
              .filter((k) => k.enabled !== false)
              .map((k) => k.code),
          );
        }
      } catch {
        /* leave empty — the KPI filter falls back to "no options" (operator can clear to run all) */
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // PREVIEW
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ComputePreview | null>(null);
  const [applied, setApplied] = useState<AppliedFilter | null>(null);
  // The previewed run's content hash — passed back as `expectedKey` on commit so a run that changed since
  // the preview (achievements/targets/rules edited) is rejected with a 409 instead of crediting stale data.
  const [appliedSourceKey, setAppliedSourceKey] = useState<string | null>(null);
  // Pay a period once: the period's releases — from the preview, then REFRESHED after every download / commit / void.
  const [releases, setReleases] = useState<ComputePreview['releases'] | null>(null);
  // Client-format tenants: the payment-file pre-check (blockers / notes / reconciliation / already paid) for the month.
  const [check, setCheck] = useState<TrackerPaymentCheck | null>(null);
  const [checking, setChecking] = useState(false);
  // A queued payment file being prepared — polled until READY / FAILED, then the releases are refreshed (audit L2).
  const [pendingExportId, setPendingExportId] = useState<string | null>(null);
  // Whether the polled file is a PAYOUT file (then the heavy check is rebuilt once it is READY).
  const pendingIsPayoutRef = useRef(false);
  const setPendingIsPayout = (v: boolean) => {
    pendingIsPayoutRef.current = v;
  };
  const latestPreview = useRef<{ preview: ComputePreview; applied: AppliedFilter } | null>(null);
  // §3a: the admin's explicit "I accept N outlets will read visibility = not approved" for THIS preview.
  const [visAccepted, setVisAccepted] = useState(false);
  // Imported-months guard: the Gifsy admin's explicit confirmation for THIS preview (server-enforced + audited).
  const [importedConfirmed, setImportedConfirmed] = useState(false);
  const session = useAdminSession();
  const isGifsyAdmin = session?.role === 'GIFSY_ADMIN';

  // EXPORT
  // One shared button state per file (useDownloadAction): "Preparing…" while in flight; a big file is
  // prepared in the background (HTTP 202) → the button stays "Being prepared — see Downloads" until the
  // message is dismissed; errors show under the buttons.
  const fileAction = useDownloadAction();
  const reportAction = useDownloadAction();
  const payoutAction = useDownloadAction();
  const workingAction = useDownloadAction();
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const showOutcome = (out: DownloadOutcome | null, doneMsg: string) => {
    if (out?.kind === 'downloaded') setExportMsg(doneMsg);
  };
  const resetExports = () => {
    setExportMsg(null);
    fileAction.reset();
    reportAction.reset();
    payoutAction.reset();
    workingAction.reset();
  };

  // COMMIT (direct credit)
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [commitResult, setCommitResult] = useState<ComputeCommitResult | null>(null);

  const runPreview = async () => {
    if (!period || previewing) return;
    setPreviewing(true);
    setPreviewError(null);
    setPreview(null);
    setReleases(null);
    setCheck(null);
    setPendingExportId(null);
    setCommitResult(null);
    setCommitError(null);
    setVisAccepted(false);
    setImportedConfirmed(false);
    resetExports();

    const filter: AppliedFilter = {
      period,
      program: program.trim() || null,
      kpiCode: kpiCode.trim() || null,
    };
    const res = await previewCompute(filter);
    if (res.success) {
      setPreview(res.data);
      setReleases(res.data.releases && res.data.releases.items.length > 0 ? res.data.releases : null);
      setApplied(filter);
      latestPreview.current = { preview: res.data, applied: filter };
      if (res.data.payoutReportFormat === 'CLIENT_TRACKER') void runCheck(filter.period, res.data.payoutKey, false);
      setAppliedSourceKey(res.data.sourceKey);
      setStep('preview');
    } else {
      setPreviewError(res.error ?? 'Failed to run the preview');
    }
    setPreviewing(false);
  };

  /** The client-format payment-file pre-check (heavy — runs once per preview, and after a download / void). */
  const runCheck = async (forPeriod: string, payoutKey: string, fresh: boolean) => {
    setChecking(true);
    const res = await trackerPaymentCheck(forPeriod, { payoutKey, fresh });
    setChecking(false);
    // A late answer for a period that is no longer the applied one is ignored (audit L3 / L-c).
    if (latestPreview.current?.applied.period !== forPeriod) return;
    if (res?.success) setCheck(res.data);
    else setCheck({ formatName: '', period: forPeriod, refusal: res?.error ?? 'Could not check the payment file.', blockers: [], alreadyPaid: null, notes: { client: [], ops: [] } });
  };

  /**
   * Re-read the period's releases (light — no recompute) after a download / commit / void (audit L2). The heavy
   * payment-file check is rebuilt only after a PAYOUT download or a void (`recheck`), never after a credit-upload / commit.
   */
  const refreshReleases = async (recheck = false) => {
    const cur = latestPreview.current;
    if (!cur) return;
    const res = await releasesStatus({
      period: cur.applied.period,
      sourceKey: cur.preview.sourceKey,
      payoutKey: cur.preview.payoutKey,
      pointsPaid: paidPairs(cur.preview.rows, false),
      payoutPaid: paidPairs(cur.preview.rows, true),
      filtered: !!(cur.applied.program || cur.applied.kpiCode),
      // Not when the client's upload deduction switch is OFF — the credit file then carries no deductions.
      ...(cur.preview.deductions && !cur.preview.deductionsNotExportable ? { pointsDeductions: deductionPairs(cur.preview.rows), pointsCredits: creditAmounts(cur.preview.rows), pointsDeductionAmounts: deductionAmounts(cur.preview.rows) } : {}),
    });
    if (res?.success) setReleases(res.data.items.length > 0 ? res.data : null);
    if (recheck && cur.preview.payoutReportFormat === 'CLIENT_TRACKER') await runCheck(cur.applied.period, cur.preview.payoutKey, true);
  };

  /** After a money download: refresh now; a queued (background) file is polled until READY / FAILED, then refreshed. */
  const afterMoneyDownload = (out: DownloadOutcome | null, payout: boolean) => {
    if (!out || out.kind === 'error') return;
    void refreshReleases(payout);
    if (out.kind === 'queued' && out.exportRequestId) setPendingExportId(out.exportRequestId);
    setPendingIsPayout(payout);
  };

  useEffect(() => {
    if (!pendingExportId) return;
    let stopped = false;
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      void (async () => {
        const res = await fetchExportStatus(pendingExportId);
        if (stopped) return;
        const status = res?.success ? res.data.status : null;
        if (status === 'READY' || status === 'FAILED' || status === 'EXPIRED' || tries >= EXPORT_POLL_MAX) {
          stopped = true;
          clearInterval(timer);
          setPendingExportId(null);
          await refreshReleases(pendingIsPayoutRef.current);
        }
      })();
    }, EXPORT_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingExportId]);

  const handleExport = async () => {
    if (!applied || fileAction.blocked) return;
    setExportMsg(null);
    const out = await fileAction.run(() => downloadExport({ ...applied, ...visAccept, ...importedAccept, expectedKey: preview?.sourceKey ?? null }));
    showOutcome(out, 'Credit-upload file downloaded.');
    afterMoneyDownload(out, false);
  };

  const handleReport = async () => {
    if (!applied || reportAction.blocked) return;
    setExportMsg(null);
    showOutcome(await reportAction.run(() => downloadPreviewReport(applied)), 'Review report downloaded.');
  };

  const handlePayoutReport = async () => {
    if (!applied || payoutAction.blocked) return;
    setExportMsg(null);
    const q = { ...applied, ...visAccept, ...importedAccept, expectedKey: preview?.payoutKey ?? null };
    const out = await payoutAction.run(() =>
      clientFormat
        ? downloadPayoutReport(q, `${clientFormatName} payout report - ${shortMonth(applied.period)}.xlsx`) // = the server's name
        : downloadPayoutReport(q),
    );
    showOutcome(out, 'Payout report downloaded.');
    afterMoneyDownload(out, true);
  };

  /** Client-format tenants: the standard payout layout, for checking only — never a payment record (no release). */
  const handleWorkingFile = async () => {
    if (!applied || workingAction.blocked) return;
    setExportMsg(null);
    showOutcome(await workingAction.run(() => downloadPayoutWorkingFile(applied)), 'Working file downloaded (internal — not a payment record).');
  };

  const handleCommit = async () => {
    if (!applied || committing) return;
    setCommitting(true);
    setCommitError(null);
    // Pass the previewed run's sourceKey as expectedKey — the backend rejects the commit with a 409 if the
    // computation changed since this preview, and that message surfaces in the commit-error banner below.
    const res = await commitCompute({
      period: applied.period,
      program: applied.program,
      kpiCode: applied.kpiCode,
      expectedKey: appliedSourceKey,
      ...visAccept,
      ...importedAccept,
    });
    if (res.success) {
      setCommitResult(res.data);
      setStep('act');
      void refreshReleases();
    } else {
      setCommitError(res.error ?? 'Failed to credit the computed points');
    }
    setCommitting(false);
  };

  const startOver = () => {
    setStep('select');
    setPreview(null);
    setApplied(null);
    setAppliedSourceKey(null);
    setVisAccepted(false);
    setPreviewError(null);
    resetExports();
    setCommitResult(null);
    setCommitError(null);
  };

  // ─── Derived ──────────────────────────────────────────────────────────────
  // §3a: outlets whose visibility is still pending (waiting for review / window open). Money actions (credit file,
  // payout report, direct credit) need the explicit acceptance; the server refuses them otherwise.
  const visPending = preview?.visibility?.available ? preview.visibility.outletsPending : 0;
  const visBlocked = visPending > 0 && !visAccepted;
  // The acceptance is bound to the EXACT pending outlet set (the server recomputes the key and refuses a different set).
  const visAccept =
    visPending > 0 && visAccepted && preview?.visibility ? { acceptVisibilityPendingKey: preview.visibility.pendingKey } : {};
  // Quarter not over yet / imported months not confirmed → money actions blocked (the server refuses them too).
  const quarterOpen = preview?.quarter?.openMonths ?? [];
  const imported = preview?.importedMonths;
  const moneyBlocked = quarterOpen.length > 0 || (!!imported && !importedConfirmed);
  const importedAccept = imported && importedConfirmed ? { confirmImportedMonthsKey: imported.confirmKey } : {};
  const errorRows = preview?.rows.filter((r) => r.status === 'ERROR') ?? [];
  const skipRows = preview?.rows.filter((r) => r.status === 'SKIP') ?? [];
  const noRuleRows = preview?.rows.filter((r) => r.status === 'NO_RULE') ?? [];
  const okRows = preview?.rows.filter((r) => r.status === 'OK') ?? [];
  // OK rows split by award type: POINTS rows credit/export; PAYOUT rows are reporting-only (whole-INR).
  const pointsOkRows = okRows.filter((r) => r.awardType !== 'PAYOUT');
  const payoutOkRows = okRows.filter((r) => r.awardType === 'PAYOUT');
  const hasPointsOkRows = pointsOkRows.length > 0;
  const hasPayoutRows = payoutOkRows.length > 0;
  // The payout report also lists every non-OK PAYOUT row (incl. outlets not paid for KYC) — offer it whenever the run
  // has ANY payout row, even when every one was withheld (audit UX H2).
  const hasAnyPayoutRows = (preview?.rows ?? []).some((r) => r.awardType === 'PAYOUT') || (preview?.kycExcluded?.withheldPayoutRupees ?? 0) > 0;
  // Pay a period once: the exact message the server would refuse each money path with (absent = allowed).
  const refused = releases?.refused ?? {};
  // The client's own payout report (Bajaj: the payout-tracker workbook) — only for client-format tenants' month runs.
  const clientFormat = preview?.payoutReportFormat === 'CLIENT_TRACKER';
  // The format name comes from the server (never hard-coded here) — the label and the file name use the same.
  const clientFormatName = preview?.payoutReportFormatName ?? 'client';
  // STRICT pay-once: money (credit file, payout report, in-portal credit) is released only from an UNFILTERED run.
  const runFiltered = !!(applied?.program || applied?.kpiCode);
  const UNFILTERED_ONLY = 'To pay a period, run it for all programmes and KPIs at once — a period is paid only once.';
  // Why the client-format payment file cannot be requested now — shown as VISIBLE text (UX-L5), never a tooltip only.
  const clientFileBlock: string | null = !clientFormat
    ? null
    : preview?.engineDisabled
      ? 'The points engine is disabled for this client — the payment file cannot be made.'
      : checking || !check
        ? 'Checking the payment file…'
        : check.refusal
          ? check.refusal
          : check.blockers.length
            ? `${check.blockers.length.toLocaleString('en-IN')} outlet${check.blockers.length === 1 ? '' : 's'} with a data problem — fix ${check.blockers.length === 1 ? 'it' : 'them'} first (listed above).`
            : check.alreadyPaid;
  // Visible reasons for every disabled money button (UX-L5). A function: it reads values declared further down.
  const moneyReasonsOf = (): string[] => [
    ...(runFiltered ? [UNFILTERED_ONLY] : []),
    ...(visBlocked ? ['Accept the pending visibility outlets above first.'] : []),
    ...(quarterOpen.length ? [`${preview?.quarter?.label ?? 'The quarter'} is not finished yet.`] : []),
    ...(imported && !importedConfirmed ? ['Imported months need the Gifsy confirmation above.'] : []),
    ...(filtersChanged ? ['You changed the selection — run the preview again.'] : []),
    ...(refused.creditUpload ? ['Credit-upload file: this period has already been paid (see above).'] : []),
    ...(!clientFormat && refused.payoutReport ? ['Payout report: this period has already been paid (see above).'] : []),
    ...(clientFormat && clientFileBlock ? [`Payout report (${clientFormatName} format): ${clientFileBlock}`] : []),
  ];
  // Direct credit is offered only when the engine is on AND Gifsy has enabled in-portal crediting AND
  // there are POINTS rows to credit — known from the preview BEFORE the click (the backend still enforces it).
  // Returns exceeded sales: deduction rows are never applied in portal. A run whose ONLY non-zero points rows are deductions
  // has nothing to credit in portal (the server answers 400) — explain instead of offering the button.
  const deductionRowCount = pointsOkRows.filter((r) => r.returns === 'DEDUCTION').length;
  const creditablePointsRows = pointsOkRows.length - deductionRowCount;
  const onlyDeductions = !!preview?.deductions && !pointsOkRows.some((r) => r.returns !== 'DEDUCTION' && (r.points ?? 0) > 0);
  const canDirectCredit = !!preview && !preview.engineDisabled && preview.directCreditEnabled && hasPointsOkRows && !onlyDeductions;
  // Engine on + POINTS OK rows but Gifsy hasn't turned on in-portal crediting → explain, point to Export.
  const directCreditOffByGifsy = !!preview && !preview.engineDisabled && !preview.directCreditEnabled && hasPointsOkRows;
  // The SELECT inputs stay editable; if they drift from the previewed snapshot, block Export/Credit (which
  // act on `applied`) so a visible selection can never contradict what gets exported/credited (money safety).
  const filtersChanged =
    !!applied &&
    (period !== applied.period ||
      (program.trim() || null) !== (applied.program ?? null) ||
      (kpiCode.trim() || null) !== (applied.kpiCode ?? null));

  // ─── Stepper ──────────────────────────────────────────────────────────────
  const stepOrder: Step[] = ['select', 'preview', 'act'];
  const stepIdx = stepOrder.indexOf(step);
  const stepLabel = (s: Step, n: number, title: string) => {
    const idx = stepOrder.indexOf(s);
    const active = step === s;
    const done = idx < stepIdx;
    return (
      <div
        className={`flex items-center gap-2 ${
          active ? 'text-[var(--brand-primary)]' : done ? 'text-emerald-600' : 'text-gray-400'
        }`}
      >
        <div
          className={`flex h-6 w-6 items-center justify-center rounded-full border-2 text-xs font-bold ${
            active
              ? 'border-[var(--brand-primary)] bg-[var(--brand-primary)]/10 text-[var(--brand-primary)]'
              : 'border-current bg-transparent'
          }`}
        >
          {n}
        </div>
        <span className="hidden text-sm font-medium sm:block">{title}</span>
        {n < 3 && <ChevronRight className="hidden h-3.5 w-3.5 text-gray-300 sm:block" />}
      </div>
    );
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Coins className="h-5 w-5 text-[var(--brand-primary)]" />
        <div>
          <h1 className="text-lg font-bold text-gray-900">Compute Points</h1>
          <p className="text-xs text-gray-500">
            Calculate points from your published rules, preview every outlet, then export a credit-upload file or
            credit directly in-portal.
          </p>
        </div>
      </div>

      {/* Stepper */}
      <div className="flex items-center gap-3 rounded-xl border border-gray-200 bg-white px-5 py-3">
        {stepLabel('select', 1, 'Select period')}
        {stepLabel('preview', 2, 'Preview')}
        {stepLabel('act', 3, 'Export / Credit')}
      </div>

      {/* ─── SELECT ─────────────────────────────────────────────────────────── */}
      <div className="space-y-4 rounded-2xl border border-gray-200 bg-white p-5">
        <h2 className="text-sm font-semibold text-gray-900">Step 1 — Choose what to compute</h2>
        <div className="flex flex-wrap items-center gap-4 text-sm" role="radiogroup" aria-label="Run type">
          {([
            ['MONTH', 'Monthly run (monthly rules)'],
            ['QUARTER', 'Quarter run (quarterly rules only)'],
          ] as const).map(([v, l]) => (
            <label key={v} className="flex items-center gap-1.5 text-gray-700">
              <input
                type="radio"
                name="pe-run-kind"
                checked={runKind === v}
                onChange={() => setRunKind(v)}
                className="accent-[var(--brand-primary)]"
              />
              {l}
            </label>
          ))}
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div>
            <label htmlFor="pe-period" className="mb-1 block text-xs font-semibold text-gray-500">
              {runKind === 'QUARTER' ? 'Quarter *' : 'Period *'}
            </label>
            {runKind === 'QUARTER' ? (
              <select
                id="pe-period"
                value={quarterKey}
                onChange={(e) => setQuarterKey(e.target.value)}
                className="w-full rounded-xl border border-gray-200 px-3 py-2 text-sm focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20"
              >
                {quarterOptions.map((k) => (
                  <option key={k} value={k}>{monthLabel(k)}</option>
                ))}
              </select>
            ) : (
              <input
                id="pe-period"
                type="month"
                value={month}
                onChange={(e) => setPeriod(e.target.value)}
                className="w-full rounded-xl border border-gray-200 px-3 py-2 text-sm focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20"
              />
            )}
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-gray-500">
              Program <span className="font-normal text-gray-400">(optional)</span>
            </label>
            <SearchableSelect
              value={program}
              options={programOptions}
              placeholder="(any)"
              aria-label="Program"
              testIdPrefix="pe-program"
              className="w-full rounded-xl border border-gray-200 px-3 py-2 text-sm focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20"
              onChange={setProgram}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-gray-500">
              KPI code <span className="font-normal text-gray-400">(optional)</span>
            </label>
            <SearchableSelect
              value={kpiCode}
              options={kpiCodes}
              placeholder="(any)"
              aria-label="KPI code"
              testIdPrefix="pe-kpi"
              className="w-full rounded-xl border border-gray-200 px-3 py-2 text-sm focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20"
              onChange={setKpiCode}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => void runPreview()}
            disabled={!period || previewing}
            className="inline-flex items-center gap-2 rounded-xl bg-[var(--brand-primary)] px-4 py-2.5 text-sm font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {previewing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {previewing ? 'Running preview…' : 'Run preview'}
          </button>
          {period && <span className="text-xs text-gray-400">Period: {monthLabel(period)}</span>}
        </div>

        {previewError && (
          <div className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4">
            <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-500" />
            <div className="flex-1">
              <p className="text-sm font-semibold text-red-800">Couldn&apos;t run the preview</p>
              <p className="mt-0.5 text-xs text-red-700">{previewError}</p>
              <button
                onClick={() => void runPreview()}
                className="mt-2 text-xs font-semibold text-red-800 underline"
              >
                Try again
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ─── PREVIEW ────────────────────────────────────────────────────────── */}
      {preview && applied && (
        <div className="space-y-4">
          <h2 className="text-sm font-semibold text-gray-900">
            Step 2 — Preview for {monthLabel(applied.period)}
          </h2>

          {quarterOpen.length > 0 && (
            <div className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4" data-testid="quarter-open-months" role="alert">
              <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-500" />
              <div className="text-xs text-red-800">
                <p className="text-sm font-semibold">
                  {preview.quarter!.label} is not finished — {quarterOpen.join(', ')} {quarterOpen.length === 1 ? 'has' : 'have'} not ended yet.
                </p>
                <p className="mt-0.5">This preview is for checking only. Export and in-portal credit open once all three months are over.</p>
              </div>
            </div>
          )}

          {imported && (
            <div className="space-y-2 rounded-xl border border-red-300 bg-red-50 p-4" data-testid="imported-months" role="alert">
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
                <div className="text-xs text-red-800">
                  <p className="text-sm font-semibold">
                    {imported.monthLabels.join(', ')} {imported.monthLabels.length === 1 ? 'is' : 'are'} before this programme&apos;s first live
                    month on the portal ({monthLabel(imported.firstLiveMonth)}) — the data was imported from the old system.
                  </p>
                  <p className="mt-0.5">
                    Points for these months may already have been paid on the old system. Export and in-portal credit are blocked
                    until a Gifsy admin confirms below (recorded in the audit log; anyone else is refused).
                  </p>
                </div>
              </div>
              <label className="flex items-start gap-2 pl-8 text-xs font-medium text-red-900">
                <input
                  type="checkbox"
                  checked={importedConfirmed}
                  disabled={!isGifsyAdmin}
                  onChange={(e) => setImportedConfirmed(e.target.checked)}
                  className="mt-0.5 accent-red-600 disabled:cursor-not-allowed"
                  data-testid="imported-months-confirm"
                />
                <span>
                  I confirm {imported.monthLabels.join(', ')} {imported.monthLabels.length === 1 ? 'was' : 'were'} imported from the old system and
                  {' '}{imported.monthLabels.length === 1 ? 'has' : 'have'} not been paid on the portal or the old system for{' '}
                  {preview.ruleVersionsUsed.length === 1 ? 'this rule' : 'these rules'} (
                  {preview.ruleVersionsUsed
                    .map((v) => `${preview.ruleNames?.[v.ruleId] ?? v.ruleId} v${v.version}`)
                    .join(', ') || '—'}). Gifsy admin only.
                </span>
              </label>
              {!isGifsyAdmin && (
                <p className="pl-8 text-xs font-semibold text-red-700" data-testid="imported-months-gifsy-only">
                  Only a Gifsy admin can confirm imported months. Ask Gifsy to review this run — until then the credit file,
                  payout report and in-portal credit stay blocked.
                </p>
              )}
            </div>
          )}

          {/* KYC gate (owner 2026-12-02): outlets NOT paid for this period — never paid later (no catch-up). */}
          {preview.kycExcluded && preview.kycExcluded.outlets > 0 && (() => {
            const k = preview.kycExcluded;
            const notPaid = [
              k.withheldPoints > 0 ? `${k.withheldPoints.toLocaleString('en-IN')} pts` : null,
              k.withheldPayoutRupees > 0 ? `₹${k.withheldPayoutRupees.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` : null,
            ].filter(Boolean).join(' and ');
            const inPoints = preview.rows.some((r) => r.skipKind === 'KYC_NOT_APPROVED' && r.awardType !== 'PAYOUT');
            const inPayout = preview.rows.some((r) => r.skipKind === 'KYC_NOT_APPROVED' && r.awardType === 'PAYOUT');
            const fullList = inPoints && inPayout ? 'the review report and the payout report' : inPayout ? 'the payout report' : 'the review report';
            return (
              <div className="flex items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4" data-testid="kyc-excluded">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
                <div className="text-xs text-amber-800">
                  <div role="alert">
                    <p className="text-sm font-semibold" data-testid="kyc-excluded-heading">
                      {k.outlets.toLocaleString('en-IN')} outlet{k.outlets === 1 ? '' : 's'} not paid for {monthLabel(applied.period)} — KYC
                      not approved or owner account inactive
                    </p>
                    <p className="mt-0.5" data-testid="kyc-excluded-summary">
                      Points and payouts go only to outlets whose KYC is approved and whose owner account is active. These outlets
                      are not paid {notPaid || 'anything'} for {monthLabel(applied.period)}. Re-running this period later — even
                      after their KYC is approved — will not pay them. They are left out of the totals, the credit file, the
                      payout amounts and in-portal credit; each is listed under Skipped with its reason.
                      {(k.withheldDeductionPoints ?? 0) > 0 && (
                        <span className="font-semibold" data-testid="kyc-excluded-deductions">
                          {' '}· −{(k.withheldDeductionPoints ?? 0).toLocaleString('en-IN')} pts of deductions not applied (KYC)
                        </span>
                      )}
                    </p>
                  </div>
                  <ul className="mt-1 list-disc pl-5" data-testid="kyc-excluded-reasons">
                    {k.byReason.map((b) => (
                      <li key={b.reason}>
                        {b.reason}: {b.outlets.toLocaleString('en-IN')} outlet{b.outlets === 1 ? '' : 's'}
                      </li>
                    ))}
                  </ul>
                  <p className="mt-1 text-[11px] text-amber-700" data-testid="kyc-excluded-codes">
                    {k.codes.join(', ')}
                    {k.outlets > k.codes.length
                      ? ` … and ${(k.outlets - k.codes.length).toLocaleString('en-IN')} more — full list in ${fullList}`
                      : ''}
                  </p>
                </div>
              </div>
            );
          })()}
          {/* KYC-withheld deductions when NO outlet's credit was withheld (the banner above is then not shown). */}
          {preview.kycExcluded && preview.kycExcluded.outlets === 0 && (preview.kycExcluded.withheldDeductionRows ?? 0) > 0 && (
            <p
              className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs font-semibold text-amber-800"
              data-testid="kyc-excluded-deductions"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
              <span>
                −{(preview.kycExcluded.withheldDeductionPoints ?? 0).toLocaleString('en-IN')} pts of deductions not applied (KYC) —{' '}
                {(preview.kycExcluded.withheldDeductionRows ?? 0).toLocaleString('en-IN')} deduction row
                {preview.kycExcluded.withheldDeductionRows === 1 ? '' : 's'} of outlets whose KYC is not approved or whose owner account
                is inactive.
              </span>
            </p>
          )}

          {/* Pay a period ONCE (owner 2026-12-02): earlier releases of this period + what the server will refuse. */}
          {releases && releases.items.length > 0 && (() => {
            const rel = releases;
            const refusals = Object.values(rel.refused).filter((m): m is string => !!m);
            const uniqueRefusals = [...new Set(refusals)];
            return (
              <div
                className={`space-y-2 rounded-xl border p-4 text-xs ${uniqueRefusals.length ? 'border-red-300 bg-red-50 text-red-800' : 'border-gray-200 bg-gray-50 text-gray-700'}`}
                data-testid="period-releases"
              >
                <div role={uniqueRefusals.length ? 'alert' : undefined}>
                  <p className="text-sm font-semibold">
                    {uniqueRefusals.length
                      ? `${monthLabel(applied.period)} has already been paid — a period is paid only once`
                      : `Earlier payments of ${monthLabel(applied.period)}`}
                  </p>
                  {uniqueRefusals.map((m) => (
                    <p key={m} className="mt-1" data-testid="period-release-refusal">{m}</p>
                  ))}
                </div>
                <ul className="space-y-1.5" data-testid="period-release-items">
                  {rel.items.map((it) => (
                    <li key={it.id} className="rounded-lg border border-current/10 bg-white/60 px-3 py-2 text-gray-700">
                      <span className="font-medium">{it.what}</span>
                      {' — '}
                      {it.paidOutlets.toLocaleString('en-IN')} outlet{it.paidOutlets === 1 ? '' : 's'} paid
                      {it.withheldOutlets > 0 ? `, ${it.withheldOutlets.toLocaleString('en-IN')} not paid (KYC)` : ''}
                      {it.state === 'VOIDED' && <span className="ml-1 font-semibold text-gray-500">· voided{it.voidReason ? ` (${it.voidReason})` : ''}</span>}
                      {it.state === 'REVERSED' && <span className="ml-1 font-semibold text-gray-500">· reversed in full</span>}
                      {it.state === 'PENDING' && <span className="ml-1 font-semibold text-amber-700">· being prepared (already locks the period)</span>}
                      {it.state === 'FAILED' && <span className="ml-1 font-semibold text-gray-500">· not prepared (the build failed — nothing paid)</span>}
                      {isGifsyAdmin && it.voidable && (
                        <VoidRelease id={it.id} onVoided={() => void refreshReleases(true)} />
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })()}

          {preview.quarter && (
            <div className="flex items-start gap-3 rounded-xl border border-violet-200 bg-violet-50 p-4" data-testid="quarter-run">
              <Info className="mt-0.5 h-5 w-5 shrink-0 text-violet-600" />
              <div className="text-xs text-violet-800">
                <p className="text-sm font-semibold">
                  Quarter run — {preview.quarter.label} ({preview.quarter.fyLabel})
                </p>
                <p className="mt-0.5">
                  Only QUARTERLY rules are computed, over {preview.quarter.monthLabels.join(', ')} (all three months must be
                  closed in Sales Import). Each credit&apos;s narration names the quarter. Credits are filed under{' '}
                  <strong>{monthLabel(preview.quarter.creditPeriod)}</strong> (the quarter&apos;s last month) — upload the
                  credit file under that month; it never merges with that month&apos;s monthly run.
                </p>
              </div>
            </div>
          )}

          {preview.engineDisabled && (
            <div className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4" data-testid="engine-disabled">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
              <div>
                <p className="text-sm font-semibold text-amber-800">The points engine is disabled for this tenant</p>
                <p className="mt-0.5 text-xs text-amber-700">
                  You can review the computed preview and download the review report, but the credit-upload file
                  and in-portal crediting are unavailable until Gifsy enables the engine.
                </p>
              </div>
            </div>
          )}

          {/* Visibility (POSM) inputs — only when a rule read visibility this run (design §3a). */}
          {preview.visibility && (
            preview.visibility.available ? (
              <div className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-xs text-gray-600" data-testid="visibility-summary">
                <span className="font-semibold text-gray-800">Visibility used by the rules:</span>{' '}
                {preview.visibility.outletsApproved.toLocaleString('en-IN')} outlet
                {preview.visibility.outletsApproved === 1 ? '' : 's'} with approved visibility in{' '}
                {monthLabel(preview.visibility.month)}
                {preview.visibility.mode === 'AMOUNT_UPLOAD'
                  ? ' (from the uploaded visibility status)'
                  : ` · ${preview.visibility.windows} window${preview.visibility.windows === 1 ? '' : 's'} this month`}
                . Each row's explanation shows that outlet's visibility.
                {(preview.visibility.countedOutsideDatedScope > 0 ||
                  preview.visibility.excluded.notInProgramme > 0 ||
                  preview.visibility.excluded.notLive > 0 ||
                  preview.visibility.excluded.olderFrequency > 0) && (
                  <ul className="mt-1 list-disc pl-5" data-testid="visibility-exceptions">
                    {preview.visibility.countedOutsideDatedScope > 0 && (
                      <li>
                        {preview.visibility.countedOutsideDatedScope} approved capture(s) counted for outlets added or
                        KYC-approved after their window (the approval is proof of the visit).
                      </li>
                    )}
                    {preview.visibility.excluded.notInProgramme > 0 && (
                      <li>
                        {preview.visibility.excluded.notInProgramme} approved capture(s) NOT counted — the outlet&apos;s type /
                        programme is not in the visibility programme.
                      </li>
                    )}
                    {preview.visibility.excluded.notLive > 0 && (
                      <li>
                        {preview.visibility.excluded.notLive} approved capture(s) NOT counted — the outlet is removed,
                        deactivated, not KYC-approved, parked or not interested.
                      </li>
                    )}
                    {preview.visibility.excluded.olderFrequency > 0 && (
                      <li>
                        {preview.visibility.excluded.olderFrequency} approved capture(s) NOT counted — taken under an older
                        capture frequency (a window this month no longer has).
                      </li>
                    )}
                  </ul>
                )}
              </div>
            ) : (
              <div className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4" data-testid="visibility-unavailable">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
                <div>
                  <p className="text-sm font-semibold text-amber-800">A rule reads visibility, but there is no visibility result</p>
                  <p className="mt-0.5 text-xs text-amber-700">{preview.visibility.unavailableReason}</p>
                </div>
              </div>
            )
          )}

          {visPending > 0 && preview.visibility && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-4" data-testid="visibility-pending">
              <p className="text-sm font-semibold text-amber-800">
                {visPending.toLocaleString('en-IN')} outlet{visPending === 1 ? '' : 's'} will read visibility = NOT approved for
                part of {monthLabel(preview.visibility.month)}
              </p>
              <p className="mt-0.5 text-xs text-amber-700">
                {preview.visibility.outletsWaitingReview.toLocaleString('en-IN')} with a capture still waiting for review ·{' '}
                {preview.visibility.outletsOpenWindow.toLocaleString('en-IN')} with a window still open (
                {preview.visibility.openWindowsInMonth} of {preview.visibility.windows} window
                {preview.visibility.windows === 1 ? '' : 's'} of the month still open). If you go ahead now, they are paid as
                not approved. Wait for the reviews / windows to finish, or accept below.
              </p>
              {(() => {
                const codes = [...new Set([...preview.visibility.waitingOutletCodes, ...preview.visibility.openOutletCodes])].sort();
                const shown = codes.slice(0, 20);
                return (
                  <p className="mt-1 text-[11px] text-amber-700" data-testid="visibility-pending-codes">
                    Outlets: {shown.join(', ')}
                    {visPending > shown.length ? ` (+${(visPending - shown.length).toLocaleString('en-IN')} more — in the review report)` : ''}
                  </p>
                );
              })()}
              <label className="mt-2 flex items-start gap-2 text-xs font-semibold text-amber-900">
                <input
                  type="checkbox"
                  checked={visAccepted}
                  onChange={(e) => setVisAccepted(e.target.checked)}
                  className="mt-0.5 accent-amber-600"
                  data-testid="visibility-accept"
                />
                I accept {visPending.toLocaleString('en-IN')} outlet{visPending === 1 ? '' : 's'} will read visibility = not
                approved because review is pending / the window is open. (Recorded in the audit log.)
              </label>
            </div>
          )}

          {/* Summary cards */}
          {(() => {
            const showPayoutCard = hasAnyPayoutRows || preview.totalPayoutRupees > 0;
            const ded = preview.deductions;
            const cards: { label: string; value: string; color: string; sub?: string; testId?: string }[] = [
              { label: 'OK', value: preview.counts.ok.toLocaleString('en-IN'), color: 'text-emerald-600' },
              { label: 'Skipped', value: preview.counts.skip.toLocaleString('en-IN'), color: 'text-amber-600' },
              { label: 'Errors', value: preview.counts.error.toLocaleString('en-IN'), color: 'text-red-600' },
              { label: 'No rule', value: preview.counts.noRule.toLocaleString('en-IN'), color: 'text-gray-500' },
            ];
            if (ded) {
              // Returns exceeded sales: credited, deductions and net shown SEPARATELY — never only a net number.
              cards.push(
                { label: 'Points to credit', value: `+${preview.totalPoints.toLocaleString('en-IN')}`, color: 'text-[var(--brand-primary)]', testId: 'total-credited' },
                {
                  label: 'Deductions',
                  value: `−${ded.points.toLocaleString('en-IN')}`,
                  color: 'text-red-600',
                  sub: `${ded.rows.toLocaleString('en-IN')} row${ded.rows === 1 ? '' : 's'} / ${ded.outlets.toLocaleString('en-IN')} outlet${ded.outlets === 1 ? '' : 's'}`,
                  testId: 'total-deductions',
                },
                { label: 'Net points', value: signed(ded.netPoints), color: 'text-gray-900', testId: 'total-net' },
              );
            } else {
              cards.push({ label: 'Total points', value: preview.totalPoints.toLocaleString('en-IN'), color: 'text-[var(--brand-primary)]' });
            }
            if (showPayoutCard) {
              cards.push({
                label: 'Total payout',
                value: `₹${preview.totalPayoutRupees.toLocaleString('en-IN')}`,
                color: 'text-indigo-600',
              });
            }
            return (
              <div className={`grid grid-cols-2 gap-3 ${ded ? 'sm:grid-cols-4' : showPayoutCard ? 'sm:grid-cols-6' : 'sm:grid-cols-5'}`}>
                {cards.map((c) => (
                  <div key={c.label} className="rounded-xl border border-gray-200 bg-white p-3 text-center" data-testid={c.testId}>
                    <p className={`text-xl font-bold ${c.color}`}>{c.value}</p>
                    <p className="mt-0.5 text-xs text-gray-500">{c.label}</p>
                    {c.sub && <p className="text-[11px] text-gray-400">{c.sub}</p>}
                  </div>
                ))}
              </div>
            );
          })()}

          {/* Returns exceeded sales (owner 2026-12-21): deductions are NEVER applied by Credit in portal. */}
          {preview.deductions && preview.deductionsNotExportable && (
            // The setting is ON but the client's credit-upload deduction switch is OFF: the deductions go nowhere.
            <div className="flex items-start gap-3 rounded-xl border border-red-300 bg-red-50 p-4" data-testid="deductions-not-exportable" role="alert">
              <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
              <div className="text-xs text-red-800">
                <p className="text-sm font-semibold">
                  The client&apos;s credit-upload deduction switch is OFF — the {preview.deductions.rows.toLocaleString('en-IN')} deduction
                  row{preview.deductions.rows === 1 ? '' : 's'} (−{preview.deductions.points.toLocaleString('en-IN')} pts) cannot be exported
                  or applied.
                </p>
                <p className="mt-0.5">
                  The credit file carries the credits only. Ask Gifsy to turn deductions on, then re-run.
                </p>
              </div>
            </div>
          )}
          {preview.deductions && !preview.deductionsNotExportable && (
            <div className="flex items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4" data-testid="deductions-info" role="alert">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
              <div className="text-xs text-amber-800">
                <p className="text-sm font-semibold">
                  {preview.deductions.rows.toLocaleString('en-IN')} deduction row{preview.deductions.rows === 1 ? '' : 's'} (−
                  {preview.deductions.points.toLocaleString('en-IN')} pts) — returns exceeded sales on rate rules.
                </p>
                <p className="mt-0.5">
                  They are NOT deducted by Credit in portal; download the credit file and upload it in Credits &amp; Payouts →
                  Upload to deduct (the client&apos;s deduction switch must be on). If you credit this run in portal instead, the
                  deductions-only credit file is offered once that batch is confirmed in Credits &amp; Payouts.
                </p>
              </div>
            </div>
          )}
          {preview.heldAtZero && preview.heldAtZero.rows > 0 && (
            <div className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-xs text-gray-700" data-testid="held-at-zero-info">
              <p>
                <Info className="mr-1 inline h-3.5 w-3.5 align-[-2px] text-gray-500" />
                {preview.heldAtZero.rows.toLocaleString('en-IN')} row{preview.heldAtZero.rows === 1 ? '' : 's'} (
                {preview.heldAtZero.outlets.toLocaleString('en-IN')} outlet{preview.heldAtZero.outlets === 1 ? '' : 's'}) held at 0 —
                returns exceeded sales. Each is marked in its row.
              </p>
              {preview.heldAtZero.payoutRupeesNotDeducted > 0 && (
                <p className="mt-0.5 font-semibold text-gray-800" data-testid="held-payout-not-deducted">
                  −₹{preview.heldAtZero.payoutRupeesNotDeducted.toLocaleString('en-IN')} not deducted — ₹ payouts can&apos;t be negative
                </p>
              )}
            </div>
          )}

          {/* Rule versions used */}
          {preview.ruleVersionsUsed.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-gray-500">Rule versions used:</span>
              {preview.ruleVersionsUsed.map((rv) => (
                <span
                  key={`${rv.ruleId}@${rv.version}`}
                  title={`${rv.ruleId}@${rv.version}`}
                  data-testid="rule-version-chip"
                  className={`rounded-full border border-gray-200 bg-gray-50 px-2 py-0.5 text-[11px] text-gray-600 ${
                    preview.ruleNames?.[rv.ruleId] ? '' : 'font-mono'
                  }`}
                >
                  {/* The rule's NAME when it has one (ruleId on hover / for Gifsy admins); unnamed → the ruleId. */}
                  {preview.ruleNames?.[rv.ruleId] ? (
                    <>
                      <span className="font-semibold">{preview.ruleNames[rv.ruleId]}</span> v{rv.version}
                      {isGifsyAdmin && <span className="ml-1 font-mono text-[10px] text-gray-400">{rv.ruleId}</span>}
                    </>
                  ) : (
                    <>{rv.ruleId}@{rv.version}</>
                  )}
                </span>
              ))}
            </div>
          )}

          {preview.counts.total === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-2xl border border-gray-200 bg-white py-16 text-center">
              <FileSpreadsheet className="h-10 w-10 text-gray-200" />
              <p className="text-sm font-semibold text-gray-400">Nothing to compute for this selection.</p>
              <p className="text-xs text-gray-300">
                No outlet/KPI rows matched {monthLabel(applied.period)}
                {applied.program ? ` · ${applied.program}` : ''}
                {applied.kpiCode ? ` · ${applied.kpiCode}` : ''}.
              </p>
              {preview.emptyReason && (
                <p className="max-w-xl text-xs font-medium text-amber-700" data-testid="empty-reason">{preview.emptyReason}</p>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {/* ERROR → SKIP → NO_RULE → OK */}
              <NonOkGroup status="ERROR" rows={errorRows} />
              <NonOkGroup status="SKIP" rows={skipRows} />
              <NonOkGroup status="NO_RULE" rows={noRuleRows} />
              <OkGroup rows={pointsOkRows} engineDisabled={preview.engineDisabled} deductionsNotExportable={!!preview.deductionsNotExportable} />
              {hasPayoutRows && <PayoutOkGroup rows={payoutOkRows} />}
            </div>
          )}

          {/* Client-format PAYMENT FILE pre-check (owner D1 / UX-H2 / UX-M1): shown BEFORE anyone clicks. */}
          {clientFormat && (
            <div className="space-y-2 rounded-xl border border-gray-200 bg-white p-4 text-xs text-gray-700" data-testid="payment-file-check">
              <p className="text-sm font-semibold text-gray-900">Payout report ({clientFormatName} format) — payment file check</p>
              {checking || !check ? (
                <p className="inline-flex items-center gap-1.5 text-gray-500">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking the payment file for {monthLabel(applied.period)}…
                </p>
              ) : (
                <>
                  {check.refusal && <p className="font-semibold text-red-700" role="alert" data-testid="payment-file-refusal">{check.refusal}</p>}
                  {check.blockers.length > 0 && (
                    <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-red-800" data-testid="payment-file-blockers">
                      <p className="font-semibold" role="alert">
                        {check.blockers.length.toLocaleString('en-IN')} outlet{check.blockers.length === 1 ? '' : 's'} with a data problem — the
                        payment file cannot be made until {check.blockers.length === 1 ? 'it is' : 'they are'} fixed (a period is paid only once).
                      </p>
                      <ul className="mt-1 list-disc pl-5">
                        {check.blockers.slice(0, 50).map((b) => (
                          <li key={b.code}>
                            <span className="font-semibold">{b.code}</span>
                            {b.programme ? ` (${b.programme})` : ''}: {b.reasons.join('; ')}
                          </li>
                        ))}
                      </ul>
                      {check.blockers.length > 50 && <p>… and {(check.blockers.length - 50).toLocaleString('en-IN')} more.</p>}
                    </div>
                  )}
                  {check.alreadyPaid && <p className="font-semibold text-red-700" data-testid="payment-file-already-paid">{check.alreadyPaid}</p>}
                  {check.reconciliation && (
                    <p data-testid="payment-file-reconciliation">
                      Preview {rupees(check.reconciliation.previewPayout)} (already excludes {rupees(check.reconciliation.kycWithheld.amount)} not
                      payable for KYC, {check.reconciliation.kycWithheld.outlets.toLocaleString('en-IN')} outlet
                      {check.reconciliation.kycWithheld.outlets === 1 ? '' : 's'})
                      {check.reconciliation.notOnFile.length > 0 &&
                        ` − ${rupees(check.reconciliation.notOnFile.reduce((t, x) => t + x.amount, 0))} not on the file (${check.reconciliation.notOnFile
                          .slice(0, 5)
                          .map((x) => `${x.code} ${rupees(x.amount)}: ${x.why}`)
                          .join('; ')}${check.reconciliation.notOnFile.length > 5 ? '; …' : ''})`}
                      {check.reconciliation.other !== 0 && ` − ${rupees(check.reconciliation.other)} other difference`}
                      {' '}→ file {rupees(check.reconciliation.filePayout)}.
                    </p>
                  )}
                  {(check.notes.client.length > 0 || check.notes.ops.length > 0) && (
                    <div data-testid="payment-file-notes">
                      <p className="font-semibold text-gray-800">Data notes</p>
                      <ul className="list-disc pl-5">
                        {check.notes.client.map((n) => (
                          <li key={`c-${n}`}>{n} <span className="text-gray-400">(printed on the file)</span></li>
                        ))}
                        {check.notes.ops.map((n) => (
                          <li key={`o-${n}`}>{n} <span className="text-gray-400">(internal)</span></li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {!check.refusal && !check.blockers.length && !check.alreadyPaid && (
                    <p className="text-emerald-700" data-testid="payment-file-ok">Ready — no data problems for {monthLabel(applied.period)}.</p>
                  )}
                </>
              )}
            </div>
          )}

          {/* ─── ACT ──────────────────────────────────────────────────────────── */}
          <div className="space-y-4 rounded-2xl border border-gray-200 bg-white p-5">
            <h2 className="text-sm font-semibold text-gray-900">Step 3 — Export or credit</h2>

            {filtersChanged && (
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  You changed the selection since this preview. Run the preview again to export or credit the new
                  selection — the actions below still apply to the previewed one.
                </span>
              </div>
            )}

            {/* Export */}
            <div className="space-y-3">
              <p className="text-xs text-gray-500">
                Download the computed points for the offline client-approval flow, then re-upload via Credits &amp;
                Payouts.
              </p>
              <div className="flex flex-wrap gap-3">
                <button
                  onClick={() => void handleExport()}
                  disabled={fileAction.blocked || preview.engineDisabled || !hasPointsOkRows || filtersChanged || visBlocked || moneyBlocked || runFiltered || !!refused.creditUpload}
                  title={
                    preview.engineDisabled
                      ? 'Unavailable while the engine is disabled'
                      : !hasPointsOkRows
                        ? 'No points rows to credit in this preview'
                        : runFiltered
                          ? UNFILTERED_ONLY
                          : refused.creditUpload
                            ? 'This period has already been paid — see above'
                            : undefined
                  }
                  className="inline-flex items-center gap-2 rounded-xl bg-[var(--brand-primary)] px-4 py-2.5 text-sm font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {fileAction.busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                  {downloadButtonLabel(fileAction, 'Download credit-upload file')}
                </button>
                <button
                  onClick={() => void handleReport()}
                  disabled={reportAction.blocked || filtersChanged}
                  className="inline-flex items-center gap-2 rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50 disabled:opacity-40"
                >
                  {reportAction.busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}
                  {downloadButtonLabel(reportAction, 'Download review report')}
                </button>
                {hasAnyPayoutRows && (
                  <button
                    onClick={() => void handlePayoutReport()}
                    disabled={
                      payoutAction.blocked || filtersChanged || visBlocked || moneyBlocked || runFiltered ||
                      (clientFormat ? !!clientFileBlock : !!refused.payoutReport)
                    }
                    className="inline-flex items-center gap-2 rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50 disabled:opacity-40"
                  >
                    {payoutAction.busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wallet className="h-4 w-4" />}
                    {downloadButtonLabel(payoutAction, clientFormat ? `Download payout report (${clientFormatName} format)` : 'Download payout report')}
                  </button>
                )}
                {hasAnyPayoutRows && clientFormat && (
                  <button
                    onClick={() => void handleWorkingFile()}
                    disabled={workingAction.blocked || filtersChanged}
                    className="inline-flex items-center gap-2 rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50 disabled:opacity-40"
                  >
                    {workingAction.busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}
                    {downloadButtonLabel(workingAction, 'Download working file (internal)')}
                  </button>
                )}
              </div>
              {runFiltered && (
                <p className="flex items-start gap-1.5 text-xs font-semibold text-amber-800" data-testid="unfiltered-only">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  {UNFILTERED_ONLY} This filtered run can be reviewed (download the review report) but not paid.
                </p>
              )}
              {moneyReasonsOf().length > 0 && (
                <ul className="list-disc space-y-0.5 pl-5 text-xs text-amber-800" data-testid="money-disabled-reasons">
                  {moneyReasonsOf().map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              )}
              {hasAnyPayoutRows && clientFormat && (
                <div className="space-y-1 text-xs text-gray-500" data-testid="payout-client-format-note">
                  <p>
                    <strong>Payout report ({clientFormatName} format)</strong> — the payment file: the client&apos;s own workbook
                    (the payout-tracker layout) for {monthLabel(applied.period)}, KYC-approved outlets only. It pays the retail ₹
                    payouts; its wholesale points are for information — they are credited through the credit file / in-portal credit.
                  </p>
                  <p>
                    <strong>Working file (internal)</strong> — the engine&apos;s standard payout layout, for checking only. It is not a
                    payment record and does not lock the month.
                  </p>
                </div>
              )}
              {hasAnyPayoutRows && (
                <p className="text-xs text-gray-500" data-testid="payout-report-lock-note">
                  Requesting the payout report{clientFormat ? ` (${clientFormatName} format)` : ''} records it as this period&apos;s
                  payment once the file is ready on the Downloads page. Send it for approval only when the data is final; to
                  correct it later a Gifsy admin must void it. (A report where every payout is held back for KYC pays nobody
                  and is not recorded.) The engine itself never pays out — the final payment status is uploaded through your
                  existing payout flow.
                </p>
              )}
              {exportMsg && (
                <p className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                  <CheckCircle2 className="h-3.5 w-3.5" /> {exportMsg}
                </p>
              )}
              <DownloadActionStatus action={fileAction} />
              <DownloadActionStatus action={reportAction} />
              <DownloadActionStatus action={payoutAction} />
              <DownloadActionStatus action={workingAction} />
            </div>

            {/* Direct credit */}
            {canDirectCredit && !commitResult && (
              <div className="space-y-3 border-t border-gray-100 pt-4">
                <div className="flex items-start gap-2">
                  <Wallet className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-primary)]" />
                  {deductionRowCount > 0 ? (
                    <p className="text-xs text-gray-500" data-testid="direct-credit-with-deductions">
                      Or credit the {creditablePointsRows.toLocaleString('en-IN')} OK points row
                      {creditablePointsRows !== 1 ? 's' : ''} directly. This creates a <strong>pending</strong> batch
                      you then review &amp; confirm in Credits &amp; Payouts — wallets are only credited there.{' '}
                      <strong className="text-red-700">
                        The {deductionRowCount.toLocaleString('en-IN')} deduction row{deductionRowCount !== 1 ? 's are' : ' is'} NOT
                        applied here
                        {preview?.deductionsNotExportable
                          ? " — and cannot be applied at all while the client's credit-upload deduction switch is OFF."
                          : ' — after you confirm the batch in Credits & Payouts, download the credit file (it then holds only the deductions) and upload it to deduct.'}
                      </strong>
                    </p>
                  ) : (
                    <p className="text-xs text-gray-500">
                      Or credit the {pointsOkRows.length.toLocaleString('en-IN')} OK points row
                      {pointsOkRows.length !== 1 ? 's' : ''} directly. This creates a <strong>pending</strong> batch
                      you then review &amp; confirm in Credits &amp; Payouts — wallets are only credited there.
                    </p>
                  )}
                </div>
                <button
                  onClick={() => void handleCommit()}
                  disabled={committing || filtersChanged || visBlocked || moneyBlocked || runFiltered || !!refused.directCredit}
                  title={runFiltered ? UNFILTERED_ONLY : refused.directCredit ? 'This period has already been paid — see above' : undefined}
                  className="inline-flex items-center gap-2 rounded-xl border-2 border-[var(--brand-primary)] px-4 py-2.5 text-sm font-semibold text-[var(--brand-primary)] transition hover:bg-[var(--brand-primary)]/5 disabled:opacity-40"
                >
                  {committing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wallet className="h-4 w-4" />}
                  {committing ? 'Creating batch…' : 'Credit in portal'}
                </button>
                {commitError && (
                  <div className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4">
                    <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-500" />
                    <div>
                      <p className="text-sm font-semibold text-red-800">Couldn&apos;t credit in portal</p>
                      <p className="mt-0.5 text-xs text-red-700">{commitError}</p>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Only deductions in this run → nothing to credit in portal (the server would refuse it too). */}
            {onlyDeductions && !preview.engineDisabled && preview.directCreditEnabled && !commitResult && (
              <div className="flex items-start gap-2 border-t border-gray-100 pt-4 text-xs text-amber-800" data-testid="direct-credit-only-deductions">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <span>
                  Nothing to credit in portal — this run has only deduction rows (returns exceeded sales).
                  {preview.deductionsNotExportable
                    ? " They cannot be applied while the client's credit-upload deduction switch is OFF."
                    : ' Download the credit file and upload it in Credits & Payouts → Upload to deduct.'}
                </span>
              </div>
            )}

            {/* Direct credit offered by the engine but not turned on by Gifsy for this tenant */}
            {directCreditOffByGifsy && !commitResult && (
              <div className="flex items-start gap-2 border-t border-gray-100 pt-4 text-xs text-gray-500">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />
                <span>
                  In-portal direct crediting isn&apos;t enabled for this tenant. Use the credit-upload file above for
                  the offline approval flow, or ask Gifsy to enable direct crediting.
                </span>
              </div>
            )}

            {/* Commit result */}
            {commitResult && (
              <div className="space-y-3 border-t border-gray-100 pt-4" data-testid="commit-result">
                <div className="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4">
                  <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
                  <div className="flex-1">
                    <p className="text-sm font-semibold text-emerald-900">
                      {commitResult.idempotentHit ? 'Batch already existed' : 'Pending batch created'}
                    </p>
                    <p className="mt-0.5 text-xs text-emerald-800">
                      Batch{' '}
                      <code className="rounded bg-white/70 px-1 font-mono">{commitResult.batchCode}</code> ·{' '}
                      <span className="font-semibold">{commitResult.status}</span> ·{' '}
                      {commitResult.totalPoints.toLocaleString('en-IN')} pts ·{' '}
                      {commitResult.totalOutlets.toLocaleString('en-IN')} outlet
                      {commitResult.totalOutlets !== 1 ? 's' : ''}
                    </p>
                  </div>
                </div>

                {commitResult.deductionsNotApplied && (
                  <div
                    className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900"
                    data-testid="commit-deductions-not-applied"
                    role="alert"
                  >
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                    <span>
                      <strong>{commitResult.deductionsNotApplied.message}</strong>
                      {' '}(−{commitResult.deductionsNotApplied.points.toLocaleString('en-IN')} pts,{' '}
                      {commitResult.deductionsNotApplied.outlets.toLocaleString('en-IN')} outlet
                      {commitResult.deductionsNotApplied.outlets === 1 ? '' : 's'}).{' '}
                      {preview.deductionsNotExportable
                        ? "They cannot be applied while the client's credit-upload deduction switch is OFF."
                        : 'Once this batch is confirmed in Credits & Payouts, download the credit file here — it then holds only the deductions, because this batch already has the credits — and upload it in Credits & Payouts → Upload.'}
                    </span>
                  </div>
                )}

                {commitResult.priorBatchesThisPeriod > 0 && (() => {
                  const list = commitResult.priorBatches ?? [];
                  const dups = list.filter((b) => b.likelyDuplicate);
                  const kindWords = (b: (typeof list)[number]) =>
                    b.kind === 'QUARTER_ENGINE' ? `quarterly bonus ${b.quarter ?? ''}`.trim()
                      : b.kind === 'MONTHLY_ENGINE' ? 'monthly engine run'
                        : b.kind === 'UPLOAD' ? 'manual upload' : 'other';
                  return (
                    <div
                      className={`flex items-start gap-2 rounded-xl border p-3 text-xs ${dups.length > 0 ? 'border-red-200 bg-red-50 text-red-800' : 'border-amber-200 bg-amber-50 text-amber-800'}`}
                      data-testid="prior-batches"
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>
                        {dups.length > 0 ? (
                          <>
                            <strong>Possible double credit:</strong>{' '}
                            {dups.map((b) => `${b.batchCode} (${kindWords(b)})`).join(', ')} already credit{dups.length === 1 ? 's' : ''} the same
                            {commitResult.quarter ? ` quarter (${commitResult.quarter.label})` : ' month'} into the same credit field. Review before confirming.
                          </>
                        ) : list.length > 0 ? (
                          <>
                            Other batches filed under {monthLabel(commitResult.period)} (not the same run):{' '}
                            {list.map((b) => `${b.batchCode} (${kindWords(b)})`).join(', ')}.
                          </>
                        ) : (
                          <>
                            There {commitResult.priorBatchesThisPeriod === 1 ? 'is' : 'are'} already{' '}
                            {commitResult.priorBatchesThisPeriod} credit batch
                            {commitResult.priorBatchesThisPeriod !== 1 ? 'es' : ''} for this period (review before
                            confirming to avoid double-crediting).
                          </>
                        )}
                      </span>
                    </div>
                  );
                })()}

                <Link
                  href="/admin/credits-payouts/status"
                  className="inline-flex items-center gap-2 rounded-xl bg-[var(--brand-primary)] px-4 py-2.5 text-sm font-semibold text-white transition hover:opacity-90"
                >
                  Review &amp; confirm this batch in Credits &amp; Payouts
                  <ArrowRight className="h-4 w-4" />
                </Link>
                <p className="flex items-start gap-1.5 text-xs text-gray-500">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gray-400" />
                  Confirming is the actual wallet credit and happens in Credits &amp; Payouts, not here.
                </p>
              </div>
            )}
          </div>

          {/* Start over */}
          <div className="flex justify-center pt-1">
            <button
              onClick={startOver}
              className="inline-flex items-center gap-2 rounded-xl border border-gray-300 px-4 py-2 text-sm text-gray-700 transition hover:bg-gray-50"
            >
              <RotateCcw className="h-4 w-4" />
              Start over
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
