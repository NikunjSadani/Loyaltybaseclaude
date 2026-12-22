'use client';

/**
 * Monthly billing progress — Overview dashboard card (all tenants).
 *
 * 100% wired to GET /api/admin/dashboard/billing-progress (proxy → /v1/admin/dashboard/billing-progress):
 * how far each outlet has billed against its target for ONE KPI this month (the tenant's primary KPI, or the
 * platform fallback), bucketed 0 → 100%+, with a pace line paced to the DATA date ("Day 12 of 30 · N outlets
 * behind pace" + what "behind pace" means), and every outlet that isn't bucketed called out: no target,
 * not covered by the KPI's applies-to scope, and target rows for outlets outside the live roster.
 * Clicking a bucket / "behind pace" / "no target" / "not covered" opens the outlet list
 * (GET …/billing-progress/outlets, paginated) with a "Download outlet list (Excel)" button (…/billing-progress/outlets/export,
 * export kind `billing-progress-outlets` — streams instantly, or 202 → Downloads page via useDownloadAction).
 *
 * Program: follows the Overview page's program filter (no dropdown on the card itself); the subtitle names it.
 * Outlet type / Manager: owned by the Overview page's ONE filter bar (owner 2026-12-04) — passed in as props; the card
 * reports its option lists back via `onFilterOptions` and the page renders them with `BillingScopeFilters`.
 * Month: follows the Overview page's month picker (`month` prop — no Month select on the card, owner 2026-12-02).
 * The card is inherently monthly, so under "All time" it shows the CURRENT IST month and says so (MonthlyCardNote).
 * Honest states: no enabled KPI → the card is hidden; no sales uploaded yet → says so (no fake zeros, no red
 * "behind pace"); future month → empty state; past month → "missed target"; fetch failure → an error (the previous
 * filter's numbers are never left on screen under new filters).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BillingComparison } from './BillingComparison';
import { AlertCircle, ChevronLeft, ChevronRight, Download, Loader2, Receipt, RefreshCw } from 'lucide-react';
import { authHeader } from '@/lib/api-client';
import { isInrUnit } from '@/lib/format-inr';
import { displayPct, fmtAchieved, fmtAchievedWithUnit, fmtTarget, fmtTargetWithUnit, formatTargetPair, isTargetMet } from '@/lib/target-display';
import { formatISTDate } from '@/lib/ist-date';
import { type DashboardProgram, PROGRAM_URL_PARAM } from '@/lib/dashboard-program';
import { ALL_TIME, effectiveDashboardMonth } from '@/lib/dashboard-month';
import { MonthlyCardNote } from './MonthPicker';
import { Modal } from '@/components/ui/modal';
import { downloadButtonLabel, useDownloadAction } from '@/lib/exports/use-download-action';
import { DownloadActionStatus } from '@/components/exports/download-action-status';
import { usePermissions } from '@/lib/use-permissions';
import {
  TVS_REPORT_URL, canDownloadTargetVsSales, describeTvsFilters, isTvsBucketKey, tvsQueryString,
} from '@/lib/target-vs-sales';
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels';
import { kycScopeNoteText } from '@/lib/overview-kyc-scope';

/** Backend: BILLING_PROGRESS_OUTLETS_KIND_ID (api/src/exports/kinds/batch2/billing-progress.kind.ts). */
export const BILLING_PROGRESS_EXPORT_KIND = 'billing-progress-outlets';

export const BILLING_PROGRESS_URL = '/api/admin/dashboard/billing-progress';
export const BILLING_OUTLETS_URL = '/api/admin/dashboard/billing-progress/outlets';
export const BILLING_OUTLETS_EXPORT_URL = '/api/admin/dashboard/billing-progress/outlets/export';
export const BILLING_OUTLETS_PAGE_SIZE = 25;

/* ─── API contract ─────────────────────────────────────────────────────────── */

export type BillingBucketKey = 'NOT_STARTED' | 'P0_20' | 'P20_40' | 'P40_60' | 'P60_80' | 'P80_100' | 'ACHIEVED';
export type BillingListKey = BillingBucketKey | 'BEHIND_PACE' | 'NO_TARGET' | 'NOT_COVERED';

export interface BillingBucket {
  key: BillingBucketKey;
  label: string;
  count: number;
  pctOfOutlets: number;
  targetSum: number;
  achievedSum: number;
}

export interface BillingManager { id: string; name: string; levelCode: string; levelName: string }

export interface BillingProgressData {
  month: string;
  kpi: { code: string; label: string; unit: string } | null;
  asOf: string | null;
  monthStatus?: 'PAST' | 'CURRENT' | 'FUTURE';
  /** null = no pace (no sales yet, or a future month). */
  daysElapsed: number | null;
  daysInMonth: number;
  pacePct: number | null;
  /** The IST date pace is measured to (YYYY-MM-DD). */
  paceAsOf?: string | null;
  /** Past month whose data reaches its last day ("missed target"); false = data stops early. */
  fullMonth?: boolean;
  /** Outlets with a positive target — approved-KYC outlets only (owner 2026-12-09). */
  outletsInScope: number;
  /** Live outlets in the filters left out because their KYC is not approved (older API: absent). */
  outletsKycNotApproved?: number;
  /** 'APPROVED' = approved-KYC outlets only. Absent (older API) → the card never claims approved-only. */
  kycScope?: 'APPROVED' | 'ALL';
  outletsWithoutTarget: number;
  outletsNotCovered?: number;
  targetsOutsideRoster?: number;
  /** Σ over the outlets WITH a target only. */
  totals: { targetSum: number; achievedSum: number };
  behindPace: { count: number; targetSum: number; achievedSum: number };
  buckets: BillingBucket[];
  availablePrograms: string[];
  availableOutletTypes: string[];
  availableManagers: BillingManager[];
}

export interface BillingOutletRow {
  outletCode: string;
  outletName: string;
  program: string | null;
  outletType: string | null;
  soName: string | null;
  asmName: string | null;
  target: number;
  achieved: number;
  pct: number | null;
  /** e.g. "Not counted — outside this target’s scope" (NOT_COVERED rows). */
  note?: string | null;
}

interface BillingOutletsPage {
  rows: BillingOutletRow[];
  total: number;
  page: number;
  pageSize: number;
  /** Outlets with KYC not yet approved that would have been in THIS list (older API: absent). */
  kycNotApprovedInList?: number;
}

interface Filters { month: string; program: string; outletType: string; managerId: string }

/* ─── Helpers ──────────────────────────────────────────────────────────────── */

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "2026-11" → "November 2026" (falls back to the raw key). */
export function monthWords(key: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(key ?? '');
  if (!m) return key ?? '';
  const name = MONTH_NAMES[Number(m[2]) - 1];
  return name ? `${name} ${m[1]}` : key;
}

/** Shift a "YYYY-MM" key by `delta` months. */
export function shiftMonth(key: string, delta: number): string {
  const [y, m] = key.split('-').map(Number);
  const idx = y * 12 + (m - 1) + delta;
  const ny = Math.floor(idx / 12);
  const nm = (idx % 12) + 1;
  return `${ny}-${String(nm).padStart(2, '0')}`;
}

/**
 * Billed / target figures on this admin CARD — the shared target display rules (round-5 sweep, owner 2026-11-28:
 * every screen incl. admin): an ACHIEVEMENT rounds toward zero, a TARGET rounds up, at the unit's precision,
 * Indian grouping (no compact K/L/Cr on a card). `kind` picks the rounding direction.
 */
export function fmtBillingAmount(
  value: number, unit: string | null | undefined, kind: 'achieved' | 'target' = 'achieved',
  /** The paired figure (target for an achievement, and vice versa) — a MET pair shows exact equal figures. */
  other?: number | null,
): string {
  return kind === 'target' ? fmtTargetWithUnit(value, unit, other) : fmtAchievedWithUnit(value, unit, other);
}

/**
 * Billed + target shown TOGETHER on this card (headline totals, every bucket tile) — always at the unit's display
 * precision (whole rupees for INR), so every tile reads alike (owner 2026-12-12: the "Achieved (100%+)" tile showed
 * "₹1,41,77,610.05" beside whole-rupee tiles). While short: billed rounds toward zero, target rounds UP (the shared
 * rule). Once MET both round DOWN the same way — floor is monotonic, so a met pair can never read as short (the reason
 * the shared rule shows exact figures), without the paise decimals. No target → "—"; no sales → "No sales yet".
 */
export function fmtBillingPair(
  achieved: number | null | undefined, target: number | null | undefined, unit: string | null | undefined,
): { achieved: string; target: string } {
  // No paired figure passed → each rounds toward zero at the unit's precision (never the exact met display).
  if (isTargetMet(achieved, target)) {
    return { achieved: fmtAchievedWithUnit(achieved, unit), target: fmtAchievedWithUnit(target, unit) };
  }
  return formatTargetPair(achieved, target, unit);
}

/** Exact-cell / tooltip / aria figure (unit in the column header) — same rules as fmtBillingAmount. */
export function fmtBillingExact(value: number, unit: string | null | undefined, kind: 'achieved' | 'target' = 'achieved'): string {
  return kind === 'target' ? fmtTarget(value, unit) : fmtAchieved(value, unit);
}

/** Column-header unit: INR → "(₹)", another unit → "(<unit>)", none → "". */
export function unitHeader(unit: string | null | undefined): string {
  if (isInrUnit(unit)) return ' (₹)';
  const u = (unit ?? '').trim();
  return u ? ` (${u})` : '';
}

/** Achieved ÷ target — the shared floored, snapped whole % (never 100 while short); no target → "—". */
export function pctOf(achieved: number, target: number): string {
  if (!(target > 0)) return '—';
  return `${displayPct(achieved, target)}%`;
}

const fmtInt = (n: number) => (Number.isFinite(n) ? n : 0).toLocaleString('en-IN');
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

function filterQuery(f: Filters, extra: Record<string, string | number> = {}): string {
  const sp = new URLSearchParams();
  sp.set('month', f.month);
  if (f.program) sp.set(PROGRAM_URL_PARAM, f.program);
  if (f.outletType) sp.set('outletType', f.outletType);
  if (f.managerId) sp.set('managerId', f.managerId);
  for (const [k, v] of Object.entries(extra)) sp.set(k, String(v));
  return sp.toString();
}

/** `{ success, data }` or the bare body. */
function unwrap<T>(json: unknown): T | null {
  if (!json || typeof json !== 'object') return null;
  const j = json as { data?: unknown };
  return ('data' in j && j.data && typeof j.data === 'object' ? j.data : json) as T;
}

async function readError(r: Response): Promise<string> {
  try {
    const body = (await r.json()) as { error?: unknown; message?: unknown };
    const raw = body?.error ?? body?.message;
    if (typeof raw === 'string' && raw.trim()) return raw;
    if (Array.isArray(raw)) return raw.join(', ');
  } catch { /* not JSON */ }
  return `Request failed (${r.status})`;
}

/**
 * Colours: "Not started" = a clearly distinct LIGHT grey (always drawn with a border / stripe so it reads on
 * white); the middle bands = a blue ramp light → dark, every step ≥ 3:1 against white (WCAG non-text);
 * Achieved = green. The text labels stay the source of truth.
 */
export const BUCKET_COLORS: Record<BillingBucketKey, string> = {
  NOT_STARTED: '#e5e7eb',
  // Each step ≥ 3:1 vs white AND ≥ 1.25:1 vs its neighbour (60–79% and 80–99% clearly apart).
  P0_20: '#3b82f6',
  P20_40: '#2563eb',
  P40_60: '#1d4ed8',
  P60_80: '#1e3a8a',
  P80_100: '#172554',
  ACHIEVED: '#15803d',
};
const NOT_STARTED_BORDER = '#9ca3af';
const NOT_STARTED_STRIPES = `repeating-linear-gradient(45deg, ${BUCKET_COLORS.NOT_STARTED} 0 4px, #d1d5db 4px 6px)`;

/** Inline style for a bucket swatch / bar segment (Not started gets its stripe + border). */
function bucketStyle(key: BillingBucketKey): React.CSSProperties {
  if (key === 'NOT_STARTED') {
    return { background: NOT_STARTED_STRIPES, border: `1px solid ${NOT_STARTED_BORDER}` };
  }
  return { backgroundColor: BUCKET_COLORS[key] ?? '#6b7280' };
}

/* ─── Target vs Sales download (card + bucket list) ────────────────────────── */

/**
 * "Download Target vs Sales (Excel)" for the card's CURRENT month + filters (+ the open bucket, when given) — the
 * Reports page's export kind via the same Downloads mechanism (one month → streams instantly; the hook also handles
 * a 202 → Downloads page). The filters the file covers are shown next to the button and in its tooltip; the Excel's
 * About sheet repeats them.
 */
export function TargetVsSalesDownload({
  filters, managerName, bucket, testId, disabled = false, note,
}: {
  filters: Filters;
  managerName: string | null;
  bucket?: { key: string; label: string } | null;
  testId: string;
  /** True while the card refetches (its numbers are stale) — the file would not match what is on screen. */
  disabled?: boolean;
  /** Optional plain-English line under the button. */
  note?: string;
}) {
  const action = useDownloadAction();
  const run = action.run;
  // The "For:" line + button tooltip name the TENANT label (Bajaj SSS → "RLP"), not the code (staging 2026-12-21).
  const { label: outletTypeLabel } = useOutletTypeLabels();
  const forText = describeTvsFilters({
    period: monthWords(filters.month),
    program: filters.program,
    outletType: filters.outletType ? outletTypeLabel(filters.outletType, filters.outletType) : filters.outletType,
    managerId: filters.managerId,
    managerName,
    bucketLabel: bucket?.label ?? null,
  });
  const onClick = useCallback(() => {
    const qs = tvsQueryString({
      fromMonth: filters.month,
      toMonth: filters.month,
      format: 'xlsx',
      program: filters.program,
      outletType: filters.outletType,
      managerId: filters.managerId,
      bucket: bucket?.key ?? null,
      // Launched from the Overview → the same approved-KYC outlets as the card (the Reports page omits it).
      kycScope: 'APPROVED',
    });
    void run(`${TVS_REPORT_URL}?${qs}`, {
      fallbackFileName: `target-vs-sales-${filters.month}-to-${filters.month}${bucket ? `-${bucket.key.toLowerCase().replace(/_/g, '-')}` : ''}.xlsx`,
      init: { headers: { ...authHeader() } },
    });
  }, [filters, bucket, run]);
  const label = bucket ? 'Download Target vs Sales for this bucket (Excel)' : 'Download Target vs Sales (Excel)';
  return (
    <div className="flex flex-col items-start gap-1 min-w-0">
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <button
          type="button"
          onClick={onClick}
          disabled={action.blocked || disabled}
          title={`Target vs Sales report for: ${forText}`}
          aria-describedby={`${testId}-for`}
          data-testid={testId}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-60"
        >
          {action.busy ? <RefreshCw className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Download className="h-3 w-3" aria-hidden="true" />}
          {downloadButtonLabel(action, label)}
        </button>
        <span id={`${testId}-for`} className="text-[11px] text-gray-500 break-words" data-testid={`${testId}-for`}>
          For: {forText}
        </span>
      </div>
      {note && (
        <p className="text-[11px] text-gray-500 break-words" data-testid={`${testId}-note`}>{note}</p>
      )}
      <DownloadActionStatus action={action} />
    </div>
  );
}

/** Under the card-level button: why the file's rows need not match the card's outlet counts. */
export const TVS_CARD_NOTE =
  'The file also lists outlets that are not on the live outlet list (marked as such), and leaves out live outlets ' +
  'with no target and no sales — so its rows can differ from the outlet counts on this card.';

/** In the Behind pace / Missed target, No target and Not covered lists (not progress buckets). */
export const TVS_NOT_FOR_LIST =
  'A Target vs Sales file isn’t available for this list — “Download outlet list (Excel)” gives these outlets; ' +
  'the Target vs Sales file can only be filtered by a progress bucket.';

/* ─── Outlet type / Manager filters (rendered in the Overview page's filter bar) ─── */

/** The option lists the card reports up to the page (from the billing-progress response). */
export interface BillingFilterOptions { outletTypes: string[]; managers: BillingManager[] }

export const EMPTY_BILLING_FILTER_OPTIONS: BillingFilterOptions = { outletTypes: [], managers: [] };

/**
 * The card's Outlet type + Manager selects — owned by the Overview page's ONE filter bar (owner 2026-12-04, option A).
 * They filter ONLY the Monthly billing progress card and the Same-store growth section (owner 2026-12-05), so each
 * label carries a "(billing progress + same-store growth)" hint. A select
 * shows only when its option list is non-empty; managers are grouped by level (optgroup).
 */
export function BillingScopeFilters({
  options, outletType, managerId, onOutletTypeChange, onManagerChange,
}: {
  options: BillingFilterOptions;
  outletType: string;
  managerId: string;
  onOutletTypeChange: (v: string) => void;
  onManagerChange: (v: string) => void;
}) {
  // Outlet-type options are CODES; show the tenant's display name (Bajaj SSS→"RLP"), else the code (Deoleo unchanged).
  const { label: outletTypeLabel } = useOutletTypeLabels();
  const managerGroups = useMemo(() => {
    const groups = new Map<string, BillingManager[]>();
    for (const m of options.managers) {
      const g = m.levelName || m.levelCode || 'Managers';
      groups.set(g, [...(groups.get(g) ?? []), m]);
    }
    return [...groups.entries()];
  }, [options.managers]);
  if (options.outletTypes.length === 0 && options.managers.length === 0) return null;

  const selectCls = 'w-full sm:w-auto min-w-0 max-w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm text-gray-800 bg-white focus:outline-none focus:border-[var(--brand-primary)]';
  const hint = <span className="font-normal text-gray-400">(billing progress + same-store growth)</span>;
  return (
    <>
      {options.outletTypes.length > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2 min-w-0 w-full sm:w-auto">
          <label htmlFor="billing-outlet-type" className="text-xs font-medium text-gray-500 shrink-0">
            Outlet type {hint}
          </label>
          <select
            id="billing-outlet-type"
            data-testid="billing-outlet-type"
            className={selectCls}
            value={outletType}
            onChange={(e) => onOutletTypeChange(e.target.value)}
          >
            <option value="">All outlet types</option>
            {outletType && !options.outletTypes.includes(outletType) && <option value={outletType}>{outletTypeLabel(outletType, outletType)} (no longer listed)</option>}
            {options.outletTypes.map((t) => <option key={t} value={t}>{outletTypeLabel(t, t)}</option>)}
          </select>
        </div>
      )}
      {options.managers.length > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2 min-w-0 w-full sm:w-auto">
          <label htmlFor="billing-manager" className="text-xs font-medium text-gray-500 shrink-0">
            Manager {hint}
          </label>
          <select
            id="billing-manager"
            data-testid="billing-manager"
            className={`${selectCls} sm:max-w-[16rem]`}
            value={managerId}
            onChange={(e) => onManagerChange(e.target.value)}
          >
            <option value="">Everyone</option>
            {managerId && !options.managers.some((m) => m.id === managerId) && (
              <option value={managerId}>Selected manager (no longer listed)</option>
            )}
            {managerGroups.map(([group, list]) => (
              <optgroup key={group} label={group}>
                {list.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </optgroup>
            ))}
          </select>
        </div>
      )}
    </>
  );
}

/* ─── Card ─────────────────────────────────────────────────────────────────── */

export function BillingProgressCard({
  programState, month: pageMonth, monthReady = true, outletType = '', managerId = '', onFilterOptions,
}: {
  programState: DashboardProgram;
  /** The page month (`YYYY-MM` or `all`) — from useDashboardMonth(). Under `all` the card shows the current IST month. */
  month: string;
  /** false until the page month has been read from the URL (the card waits, like the page). */
  monthReady?: boolean;
  /** Outlet type filter ('' = all) — owned by the page's filter bar. */
  outletType?: string;
  /** Manager filter ('' = everyone) — owned by the page's filter bar. */
  managerId?: string;
  /**
   * Reports the Outlet type / Manager option lists to the page (last-known lists, kept across a failed refetch).
   * Empty lists while the card is hidden because the tenant has no enabled KPI (no dead selects in the bar).
   */
  onFilterOptions?: (opts: BillingFilterOptions) => void;
}) {
  // The card has NO dropdowns of its own — it follows the Overview page's filter bar.
  const { program, ready: programReady, reconcile } = programState;
  const allTime = pageMonth === ALL_TIME;
  // The billing endpoint takes a real month only; "All time" → the current IST month (the card says so).
  const month = effectiveDashboardMonth(pageMonth);

  const [data, setData] = useState<BillingProgressData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Last-known option lists — kept across a failed refetch so the filters stay usable.
  const [opts, setOpts] = useState<BillingFilterOptions>(EMPTY_BILLING_FILTER_OPTIONS);
  const [drill, setDrill] = useState<{ key: BillingListKey; label: string } | null>(null);
  // The last GOOD response said the tenant has no enabled KPI → the card stays hidden, even while a refetch is
  // loading or fails (no "Couldn't load" flash for a card that has nothing to show).
  const [noKpi, setNoKpi] = useState(false);

  // Report the option lists up to the page's filter bar (a ref keeps an inline callback from re-firing the effect).
  const onFilterOptionsRef = useRef(onFilterOptions);
  useEffect(() => { onFilterOptionsRef.current = onFilterOptions; }, [onFilterOptions]);
  useEffect(() => {
    onFilterOptionsRef.current?.(noKpi ? EMPTY_BILLING_FILTER_OPTIONS : opts);
  }, [opts, noKpi]);

  const filters: Filters = useMemo(() => ({ month, program, outletType, managerId }), [month, program, outletType, managerId]);
  // Only roles that can already download the Target vs Sales report see its button (backend guard mirrored).
  const perms = usePermissions();
  const canTvs = perms.ready && canDownloadTargetVsSales(perms.role, perms.permissions);

  useEffect(() => {
    if (!programReady || !monthReady) return;
    let cancelled = false;
    let dropped = false;
    setLoading(true);
    setError(null);
    fetch(`${BILLING_PROGRESS_URL}?${filterQuery(filters)}`, { headers: { ...authHeader() } })
      .then(async (r) => {
        if (!r.ok) throw new Error(await readError(r));
        const payload = unwrap<BillingProgressData>(await r.json());
        if (!payload || !Array.isArray(payload.buckets)) throw new Error('Empty or malformed response');
        if (cancelled) return;
        const programs = Array.isArray(payload.availablePrograms) ? payload.availablePrograms : [];
        setOpts({
          outletTypes: Array.isArray(payload.availableOutletTypes) ? payload.availableOutletTypes : [],
          managers: Array.isArray(payload.availableManagers) ? payload.availableManagers : [],
        });
        if (!reconcile(filters.program, programs)) { dropped = true; return; }
        setNoKpi(!payload.kpi);
        setData(payload);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setData(null); // never leave the previous filters' numbers under the new ones
        setError(err instanceof Error && err.message ? err.message : 'Failed to load billing progress');
      })
      .finally(() => { if (!cancelled && !dropped) setLoading(false); });
    return () => { cancelled = true; };
  }, [filters, programReady, monthReady, reconcile]);

  const refetching = loading && !!data;
  const kpi = data?.kpi ?? null;
  const unit = kpi?.unit ?? '';
  const titleMonth = monthWords(data?.month ?? month);

  const managerName = managerId ? opts.managers.find((m) => m.id === managerId)?.name ?? null : null;

  const openDrill = useCallback((key: BillingListKey, label: string) => setDrill({ key, label }), []);

  // F3 / D6: the tenant has no enabled KPI at all → nothing to report; the card is hidden (no fake zeros, and no
  // error / loading flash on a later refetch).
  if (noKpi) return null;

  const subtitleParts = [
    kpi ? `Against each outlet's ${kpi.label} target` : null,
    program ? `Program: ${program}` : null,
    data?.asOf ? `Data as of ${formatISTDate(data.asOf) || data.asOf}` : null,
  ].filter((p): p is string => !!p);
  const subtitle = subtitleParts.length ? subtitleParts.join(' · ') : null;

  return (
    <section
      className="bg-white rounded-xl border border-gray-200 px-4 sm:px-5 py-4 space-y-4 min-w-0"
      data-testid="billing-progress-card"
      aria-labelledby="billing-progress-title"
      aria-busy={loading || undefined}
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Receipt className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
            <h3 id="billing-progress-title" className="text-sm font-semibold text-gray-800">
              Monthly billing progress — {titleMonth}
            </h3>
          </div>
          {subtitle && (
            <p className="text-xs text-gray-500 mt-0.5 break-words" data-testid="billing-progress-subtitle">{subtitle}</p>
          )}
          {allTime && (
            // The month the numbers on screen are for (matches the title even while a refetch is in flight).
            <MonthlyCardNote month={data?.month ?? month} className="mt-1.5" testId="billing-monthly-note" />
          )}
        </div>
        {refetching && (
          <span className="flex items-center gap-1 text-[11px] text-gray-400" data-testid="billing-progress-refetching">
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            Updating…
          </span>
        )}
      </div>

      {/* Filters: Month, Program, Outlet type and Manager all live in the page's filter bar (BillingScopeFilters). */}

      {canTvs && data && kpi && !error && (
        <TargetVsSalesDownload
          filters={filters}
          managerName={managerName}
          testId="billing-tvs-download"
          disabled={refetching}
          note={TVS_CARD_NOTE}
        />
      )}

      {/* Body */}
      {loading && !data ? (
        <div className="flex items-center justify-center gap-2 py-12 text-gray-400" data-testid="billing-progress-loading">
          <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
          <span className="text-sm">Loading billing progress…</span>
        </div>
      ) : error || !data || !kpi ? (
        <div role="alert" data-testid="billing-progress-error" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-3 text-xs text-red-700">
          <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Couldn&apos;t load billing progress — {error ?? 'No data was returned by the server.'} Please refresh or try again later.</span>
        </div>
      ) : (
        <div className={`space-y-4 transition-opacity ${refetching ? 'opacity-60' : ''}`}>
          <BillingBody
            data={data}
            unit={unit}
            kpiLabel={kpi.label}
            monthLabel={titleMonth}
            filtered={!!(program || outletType || managerId)}
            disabled={refetching}
            onOpen={openDrill}
            comparison={
              // MTD vs last month / 3-month average — directly under the headline totals (renders nothing for
              // tenants without day-level sales).
              <BillingComparison
                month={month}
                program={program}
                outletType={outletType}
                managerId={managerId}
                managerName={managerName}
              />
            }
          />
        </div>
      )}

      {drill && data && kpi && (
        <BillingDrillDown
          filters={filters}
          listKey={drill.key}
          listLabel={drill.label}
          monthLabel={titleMonth}
          managerName={managerName}
          unit={unit}
          canTvs={canTvs}
          cardRefetching={refetching}
          onClose={() => setDrill(null)}
        />
      )}
    </section>
  );
}

/* ─── Body (headline + distribution) ───────────────────────────────────────── */

function BillingBody({
  data, unit, kpiLabel, monthLabel, filtered, disabled, onOpen, comparison,
}: {
  data: BillingProgressData;
  unit: string;
  kpiLabel: string;
  monthLabel: string;
  filtered: boolean;
  disabled: boolean;
  onOpen: (key: BillingListKey, label: string) => void;
  /** The MTD comparison row — placed directly under the headline totals (only when there are sales to compare). */
  comparison?: React.ReactNode;
}) {
  // "Missed target" only when the month is over AND the data reaches its end; otherwise pace to the data date.
  const isPast = data.monthStatus === 'PAST' && data.fullMonth !== false;
  const partialPast = data.monthStatus === 'PAST' && data.fullMonth === false;
  const notCovered = data.outletsNotCovered ?? 0;
  const outsideRoster = data.targetsOutsideRoster ?? 0;

  const linkCls = 'text-left text-xs text-gray-600 underline decoration-dotted underline-offset-2 hover:text-gray-900 disabled:opacity-60';
  // Only claim approved-only when the API says so (an older API without kycScope counts every live outlet).
  const approvedOnly = data.kycScope === 'APPROVED';
  const activeWord = approvedOnly ? 'active approved' : 'active';
  const noTargetLabel = `No ${kpiLabel} target`;
  const noTargetLine = data.outletsWithoutTarget > 0 ? (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onOpen('NO_TARGET', noTargetLabel)}
      data-testid="billing-no-target"
      className={linkCls}
    >
      {fmtInt(data.outletsWithoutTarget)} {activeWord} {plural(data.outletsWithoutTarget, 'outlet has', 'outlets have')} no {kpiLabel} target this month
    </button>
  ) : (
    <p className="text-xs text-gray-500" data-testid="billing-no-target">
      Every {activeWord} outlet has a {kpiLabel} target this month
    </p>
  );
  const notCoveredLine = notCovered > 0 ? (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onOpen('NOT_COVERED', `Not covered by the ${kpiLabel} target`)}
      data-testid="billing-not-covered"
      className={linkCls}
    >
      {fmtInt(notCovered)} {plural(notCovered, "outlet isn't", "outlets aren't")} covered by the {kpiLabel} target
    </button>
  ) : null;
  const outsideRosterLine = outsideRoster > 0 ? (
    <p className="text-xs text-amber-800" data-testid="billing-outside-roster">
      {fmtInt(outsideRoster)} target {plural(outsideRoster, 'row', 'rows')} for this month {plural(outsideRoster, 'belongs', 'belong')} to
      outlets that aren&apos;t in the live roster (deleted, parked or not interested) and aren&apos;t counted here.
      {filtered ? ' (tenant-wide)' : ''}
    </p>
  ) : null;
  const kycNote = approvedOnly ? (
    <p className="text-[11px] text-amber-700" data-testid="billing-kyc-note">{kycScopeNoteText(data.outletsKycNotApproved)}</p>
  ) : null;

  const sideLines = (
    <div className="flex flex-col items-start gap-1">
      {noTargetLine}
      {notCoveredLine}
      {outsideRosterLine}
      {kycNote}
    </div>
  );

  // Future month — nothing has happened yet.
  if (data.monthStatus === 'FUTURE') {
    return (
      <div className="space-y-3" data-testid="billing-future-month">
        <p className="py-6 text-center text-sm text-gray-500">{monthLabel} hasn&apos;t started yet.</p>
      </div>
    );
  }

  if (data.outletsInScope === 0) {
    return (
      <div className="space-y-3" data-testid="billing-progress-empty">
        <p className="py-6 text-center text-sm text-gray-500">
          {approvedOnly
            ? `No outlets with approved KYC have a ${kpiLabel} target for ${monthLabel} with these filters.`
            : `No outlets have a ${kpiLabel} target for ${monthLabel} with these filters.`}
        </p>
        {sideLines}
      </div>
    );
  }

  const { totals, behindPace } = data;
  const headlineCount = (
    <div className="rounded-lg bg-gray-50 border border-gray-100 px-3 py-2.5 min-w-0">
      <p className="text-[11px] text-gray-500">Outlets with a target</p>
      <p className="text-xl font-bold text-gray-900" data-testid="billing-outlets-in-scope">{fmtInt(data.outletsInScope)}</p>
    </div>
  );

  // F2: no sales uploaded for the month — show the target, not fake zeros or a red "behind pace".
  if (!data.asOf) {
    return (
      <>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {headlineCount}
          <div className="rounded-lg bg-gray-50 border border-gray-100 px-3 py-2.5 min-w-0 sm:col-span-2">
            <p className="text-[11px] text-gray-500">Target (outlets with a target)</p>
            <p className="text-xl font-bold text-gray-900 break-words" data-testid="billing-target-total">
              <span title={fmtBillingExact(totals.targetSum, unit, 'target')}>{fmtBillingAmount(totals.targetSum, unit, 'target')}</span>
            </p>
          </div>
        </div>
        <p className="rounded-lg border border-dashed border-gray-300 px-3 py-4 text-center text-sm text-gray-600" data-testid="billing-no-sales">
          No sales uploaded for {monthLabel} yet
        </p>
        {sideLines}
      </>
    );
  }

  const totalCount = data.buckets.reduce((s, b) => s + b.count, 0) || 1;
  const notStarted = data.buckets.find((b) => b.key === 'NOT_STARTED');
  const rest = data.buckets.filter((b) => b.key !== 'NOT_STARTED');
  const behindWord = isPast ? 'missed target' : 'behind pace';
  const behindListLabel = isPast ? 'Missed target' : 'Behind pace';
  const hasPace = data.pacePct !== null && data.pacePct !== undefined && data.daysElapsed !== null && data.daysElapsed !== undefined;
  const totalsPair = fmtBillingPair(totals.achievedSum, totals.targetSum, unit);

  return (
    <>
      {/* Headline */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {headlineCount}
        <div className="rounded-lg bg-gray-50 border border-gray-100 px-3 py-2.5 min-w-0 sm:col-span-2">
          <p className="text-[11px] text-gray-500" data-testid="billing-totals-label">Billed vs target (outlets with a target)</p>
          <p className="text-xl font-bold text-gray-900 break-words" data-testid="billing-totals">
            {/* A PAIR (fmtBillingPair): billed ↓ / target ↑ while short, both ↓ once met — whole rupees either way. */}
            {/* Tooltips = the displayed pair figures (a met pair's target must never hover as rounded UP). */}
            <span title={totalsPair.achieved}>{totalsPair.achieved}</span>
            <span className="text-sm font-medium text-gray-500">
              {' '}of <span title={totalsPair.target}>{totalsPair.target}</span>
              {' '}({pctOf(totals.achievedSum, totals.targetSum)})
            </span>
          </p>
        </div>
      </div>

      {comparison}

      {/* Pace (to the data date) */}
      {hasPace && (
        <div className="space-y-0.5">
          <p className="text-xs text-gray-600" data-testid="billing-pace">
            {isPast
              ? 'Full month · '
              : partialPast && data.paceAsOf
                ? `Data up to ${formatISTDate(data.paceAsOf) || data.paceAsOf} (${data.pacePct}% of month) · `
                : `Day ${fmtInt(data.daysElapsed as number)} of ${fmtInt(data.daysInMonth)} (${data.pacePct}% of month) · `}
            {behindPace.count > 0 ? (
              <button
                type="button"
                disabled={disabled}
                onClick={() => onOpen('BEHIND_PACE', behindListLabel)}
                data-testid="billing-behind-pace"
                className="font-semibold text-red-700 underline decoration-dotted underline-offset-2 hover:text-red-900 disabled:opacity-60"
              >
                {fmtInt(behindPace.count)} {plural(behindPace.count, 'outlet', 'outlets')} {behindWord}
              </button>
            ) : (
              <span className="font-semibold text-emerald-700" data-testid="billing-behind-pace">0 outlets {behindWord}</span>
            )}
          </p>
          {!isPast && data.paceAsOf && (
            <p className="text-[11px] text-gray-500" data-testid="billing-pace-caption">
              Behind pace = billed less than {data.pacePct}% of target by {formatISTDate(data.paceAsOf) || data.paceAsOf}
            </p>
          )}
        </div>
      )}

      {/* Distribution: stacked bar (visual) + labelled, clickable rows (the accessible source of truth) */}
      <div className="space-y-3">
        <div className="flex h-3 w-full gap-[2px] rounded-full overflow-hidden bg-gray-100" aria-hidden="true" data-testid="billing-stacked-bar">
          {data.buckets.filter((b) => b.count > 0).map((b) => (
            <div
              key={b.key}
              className="h-full first:rounded-l-full last:rounded-r-full"
              style={{ width: `${(b.count / totalCount) * 100}%`, ...bucketStyle(b.key) }}
              title={`${b.label}: ${fmtInt(b.count)} outlets`}
            />
          ))}
        </div>

        <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2" aria-label="Outlets by billing progress">
          {notStarted && (
            <li className="sm:col-span-2 lg:col-span-3">
              <BucketButton bucket={notStarted} unit={unit} disabled={disabled} onOpen={onOpen} prominent />
            </li>
          )}
          {rest.map((b) => (
            <li key={b.key}>
              <BucketButton bucket={b} unit={unit} disabled={disabled} onOpen={onOpen} />
            </li>
          ))}
        </ul>
      </div>

      {sideLines}
    </>
  );
}

function BucketButton({
  bucket, unit, disabled, onOpen, prominent,
}: {
  bucket: BillingBucket;
  unit: string;
  disabled: boolean;
  onOpen: (key: BillingListKey, label: string) => void;
  prominent?: boolean;
}) {
  // Target + billed as a PAIR, at the same whole-rupee precision as the headline (a met bucket — always
  // "Achieved (100%+)" — rounds both down instead of showing paise decimals).
  const pair = fmtBillingPair(bucket.achievedSum, bucket.targetSum, unit);
  const target = pair.target;
  const billed = pair.achieved;
  // Screen readers + tooltips get the SAME pair figures the tile shows (staging 2026-12-14: a met tile read
  // "Target ₹1,41,77,610" while its label said ₹1,41,77,611 — the label still rounded the target UP). A zero-count
  // bucket is disabled, so it doesn't invite "Show outlets".
  const aria = `${bucket.label}: ${fmtInt(bucket.count)} ${plural(bucket.count, 'outlet', 'outlets')}, ${bucket.pctOfOutlets}% of outlets, target ${target}, billed ${billed}${bucket.count > 0 ? '. Show outlets' : ''}`;
  return (
    <button
      type="button"
      disabled={disabled || bucket.count === 0}
      onClick={() => onOpen(bucket.key, bucket.label)}
      aria-label={aria}
      data-testid={`billing-bucket-${bucket.key}`}
      className={`w-full text-left rounded-lg border px-3 py-2.5 min-w-0 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] enabled:hover:bg-gray-50 disabled:cursor-default ${
        prominent ? 'border-2 border-gray-700 bg-gray-50' : 'border-gray-200 bg-white'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 min-w-0">
          <span
            className="w-2.5 h-2.5 rounded-sm shrink-0"
            style={bucketStyle(bucket.key)}
            data-testid={`billing-swatch-${bucket.key}`}
            aria-hidden="true"
          />
          <span className={`truncate ${prominent ? 'text-sm font-bold text-gray-900' : 'text-xs font-semibold text-gray-700'}`}>{bucket.label}</span>
        </span>
        <span className="text-[11px] text-gray-500 shrink-0">{bucket.pctOfOutlets}% of outlets</span>
      </div>
      <p className={`font-bold text-gray-900 mt-1 ${prominent ? 'text-2xl' : 'text-lg'}`}>
        {fmtInt(bucket.count)} <span className="text-xs font-medium text-gray-500">{plural(bucket.count, 'outlet', 'outlets')}</span>
      </p>
      <p className="text-[11px] text-gray-500 break-words">
        Target <span title={target}>{target}</span>
        {' · '}Billed <span title={billed}>{billed}</span>
      </p>
    </button>
  );
}

/* ─── Drill-down ───────────────────────────────────────────────────────────── */

function BillingDrillDown({
  filters, listKey, listLabel, monthLabel, managerName, unit, canTvs, cardRefetching = false, onClose,
}: {
  filters: Filters;
  listKey: BillingListKey;
  listLabel: string;
  monthLabel: string;
  managerName: string | null;
  unit: string;
  /** The caller may download the Target vs Sales report (offered for a progress-band list only). */
  canTvs?: boolean;
  /** The card behind the modal is refetching — the Target vs Sales button waits for fresh numbers. */
  cardRefetching?: boolean;
  onClose: () => void;
}) {
  // Row + filter-chip outlet types are CODES → tenant display name when overridden (Deoleo unchanged).
  const { label: outletTypeLabel } = useOutletTypeLabels();
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<BillingOutletsPage | null>(null);
  // Last known total / page size — paging keeps working after a failed page load.
  const [known, setKnown] = useState<{ total: number; pageSize: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const exportAction = useDownloadAction();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const qs = filterQuery(filters, { bucket: listKey, page, pageSize: BILLING_OUTLETS_PAGE_SIZE });
    fetch(`${BILLING_OUTLETS_URL}?${qs}`, { headers: { ...authHeader() } })
      .then(async (r) => {
        if (!r.ok) throw new Error(await readError(r));
        const payload = unwrap<BillingOutletsPage>(await r.json());
        if (!payload || !Array.isArray(payload.rows)) throw new Error('Empty or malformed response');
        if (cancelled) return;
        setResult(payload);
        setKnown({ total: payload.total, pageSize: payload.pageSize || BILLING_OUTLETS_PAGE_SIZE });
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setResult(null);
          setError(err instanceof Error && err.message ? err.message : 'Failed to load outlets');
        }
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [filters, listKey, page, attempt]);

  const total = known?.total ?? 0;
  const pageSize = known?.pageSize ?? BILLING_OUTLETS_PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  // The range describes the rows ON SCREEN — i.e. the page the server returned, not the one requested.
  const shownPage = result?.page ?? page;
  const shownSize = result?.pageSize || pageSize;
  const from = !result || result.total === 0 ? 0 : (shownPage - 1) * shownSize + 1;
  const to = result ? Math.min(result.total, shownPage * shownSize) : 0;

  const runExport = exportAction.run;
  const handleExport = useCallback(() => {
    void runExport(`${BILLING_OUTLETS_EXPORT_URL}?${filterQuery(filters, { bucket: listKey })}`, {
      fallbackFileName: `billing-progress-${listKey.toLowerCase()}-${filters.month}.xlsx`,
      init: { headers: { ...authHeader() } },
    });
  }, [filters, listKey, runExport]);

  const filterBits = [monthLabel];
  if (filters.program) filterBits.push(`Program: ${filters.program}`);
  if (filters.outletType) filterBits.push(`Outlet type: ${outletTypeLabel(filters.outletType, filters.outletType)}`);
  if (filters.managerId) filterBits.push(`Manager: ${managerName ?? 'selected manager'} (and team)`);

  const u = unitHeader(unit);
  // Phone (< sm): Outlet, %, Billed, Target (+ SO) — Program / Type / ASM only from sm up.
  const wide = 'hidden sm:table-cell';
  const th = 'font-semibold px-3 py-2';

  return (
    <Modal
      open
      onOpenChange={(o) => { if (!o) onClose(); }}
      title={`${listLabel} — ${monthLabel}`}
      description={filterBits.join(' · ')}
      className="max-w-[calc(100vw-1rem)] sm:max-w-4xl p-4 sm:p-6"
    >
      <div className="space-y-3" data-testid="billing-drilldown">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {error ? (
            <span />
          ) : (
            <p className="text-xs text-gray-500" data-testid="billing-drilldown-count">
              {loading && !result
                ? 'Loading outlets…'
                : `Showing ${fmtInt(from)}–${fmtInt(to)} of ${fmtInt(result?.total ?? total)} ${plural(result?.total ?? total, 'outlet', 'outlets')}`}
            </p>
          )}
          {!error && typeof result?.kycNotApprovedInList === 'number' && (
            <p className="w-full text-[11px] text-amber-700" data-testid="billing-drilldown-kyc-note">
              Approved-KYC outlets only
              {result.kycNotApprovedInList > 0
                ? ` · ${fmtInt(result.kycNotApprovedInList)} ${plural(result.kycNotApprovedInList, 'outlet', 'outlets')} with KYC not yet approved would have been in this list and ${result.kycNotApprovedInList === 1 ? 'is' : 'are'} not shown`
                : ''}
            </p>
          )}
          <button
            type="button"
            onClick={handleExport}
            disabled={exportAction.blocked}
            data-testid="billing-download-excel"
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-60"
          >
            {exportAction.busy ? <RefreshCw className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Download className="h-3 w-3" aria-hidden="true" />}
            {downloadButtonLabel(exportAction, 'Download outlet list (Excel)')}
          </button>
        </div>
        <DownloadActionStatus action={exportAction} />
        {canTvs && isTvsBucketKey(listKey) && (
          // A progress band is a per-row state of the Target vs Sales report too (its `bucket` filter).
          <TargetVsSalesDownload
            filters={filters}
            managerName={managerName}
            bucket={{ key: listKey, label: listLabel }}
            testId="billing-tvs-download-bucket"
            disabled={cardRefetching}
          />
        )}
        {canTvs && !isTvsBucketKey(listKey) && (
          // "Behind pace" / "Missed target", "No target" and "Not covered" are not per-row bands of the report —
          // say so plainly instead of silently offering no Target vs Sales file.
          <p className="text-[11px] text-gray-600" data-testid="billing-tvs-not-for-list">{TVS_NOT_FOR_LIST}</p>
        )}

        {error ? (
          <div role="alert" data-testid="billing-drilldown-error" className="flex flex-wrap items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-3 text-xs text-red-700">
            <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">Couldn&apos;t load the outlet list — {error}</span>
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              disabled={loading}
              data-testid="billing-drilldown-retry"
              className="inline-flex items-center gap-1 rounded-md border border-red-300 bg-white px-2 py-1 font-semibold text-red-700 hover:bg-red-50 disabled:opacity-60"
            >
              <RefreshCw className="w-3 h-3" aria-hidden="true" /> Retry
            </button>
          </div>
        ) : (
          <div className={`overflow-x-auto rounded-lg border border-gray-100 ${loading && result ? 'opacity-60' : ''}`} aria-busy={loading || undefined}>
            <table className="w-full text-xs">
              <thead className="bg-gray-50 text-gray-500">
                <tr>
                  <th scope="col" className={`text-left ${th}`}>Outlet</th>
                  <th scope="col" className={`text-right ${th}`}>%</th>
                  <th scope="col" className={`text-right ${th} whitespace-nowrap`}>Billed{u}</th>
                  <th scope="col" className={`text-right ${th} whitespace-nowrap`}>Target{u}</th>
                  <th scope="col" className={`text-left ${th}`}>SO</th>
                  <th scope="col" className={`text-left ${th} ${wide}`}>ASM</th>
                  <th scope="col" className={`text-left ${th} ${wide}`}>Program</th>
                  <th scope="col" className={`text-left ${th} ${wide}`}>Type</th>
                </tr>
              </thead>
              <tbody>
                {loading && !result && (
                  <tr><td colSpan={8} className="px-3 py-8 text-center text-gray-400">Loading…</td></tr>
                )}
                {result && result.rows.length === 0 && (
                  <tr><td colSpan={8} className="px-3 py-8 text-center text-gray-400">No outlets in this list.</td></tr>
                )}
                {result?.rows.map((r) => (
                  <tr key={r.outletCode} className="border-t border-gray-50">
                    <td className="px-3 py-2 min-w-[8rem] sm:min-w-[10rem]">
                      <span className="font-medium text-gray-800">{r.outletName}</span>
                      <span className="block text-[10px] text-gray-400">{r.outletCode}</span>
                      {r.note && (
                        <span className="block text-[10px] text-amber-700" data-testid={`billing-row-note-${r.outletCode}`}>{r.note}</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right text-gray-600 whitespace-nowrap">{r.target > 0 && r.achieved !== null && r.achieved !== undefined ? `${displayPct(r.achieved, r.target)}%` : '—'}</td>
                    <td className="px-3 py-2 text-right font-semibold text-gray-800 whitespace-nowrap">{fmtAchieved(r.achieved, unit, r.target)}</td>
                    <td className="px-3 py-2 text-right text-gray-600 whitespace-nowrap">{r.target > 0 ? fmtTarget(r.target, unit, r.achieved) : '—'}</td>
                    <td className="px-3 py-2 text-gray-600">{r.soName ?? '—'}</td>
                    <td className={`px-3 py-2 text-gray-600 ${wide}`}>{r.asmName ?? '—'}</td>
                    <td className={`px-3 py-2 text-gray-600 ${wide}`}>{r.program ?? '—'}</td>
                    <td className={`px-3 py-2 text-gray-600 ${wide}`}>{r.outletType ? outletTypeLabel(r.outletType, r.outletType) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {pages > 1 && (
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={loading || page <= 1}
              data-testid="billing-drilldown-prev"
              className="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2 py-1 text-xs disabled:opacity-50"
            >
              <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" /> Previous
            </button>
            <span className="text-xs text-gray-500">Page {shownPage} of {pages}</span>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(pages, p + 1))}
              disabled={loading || page >= pages}
              data-testid="billing-drilldown-next"
              className="inline-flex items-center gap-1 rounded-md border border-gray-200 px-2 py-1 text-xs disabled:opacity-50"
            >
              Next <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}

export default BillingProgressCard;
