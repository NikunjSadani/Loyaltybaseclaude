'use client';

/**
 * Same-store growth — Overview dashboard section (all tenants; owner-approved 2026-12-05). Outlets are constantly
 * added and removed, so a plain "sales up X%" mixes real growth with roster churn. This section answers: are the SAME
 * outlets (billed in both periods) growing?
 *
 * Wired to GET /api/admin/dashboard/same-store-growth?compare=MOM|QOQ|YOY&month=&program=&outletType=&managerId=
 * (proxy → /v1/admin/dashboard/same-store-growth). Follows EVERY Overview filter (Program, Month, Outlet type, Manager);
 * the Month → Quarter → Year toggle is the section's own. "Download outlet list (Excel)" → …/same-store-growth/export
 * with the same params (export kind `same-store-growth`, via useDownloadAction: streams, or 202 → Downloads page).
 *
 * Honest states: loading; error + Retry (the previous selection's numbers are never left on screen); refetch keeps
 * the old numbers dimmed under THEIR period labels with "Updating…"; `hasKpi: false` or `comparable: false` → the
 * backend's reason, no numbers (toggle kept); otherwise `hasData: false` → "No sales data for this client yet" only;
 * an older API (404, or a body without `hasData`) → the section is hidden (no crash, no fake zeros).
 * Owner 2026-12-05: removed outlets are a separate DEACTIVATED bucket (Lost = live outlets only); net-negative outlets
 * ARE counted — direction follows the ₹ change, growthPct null (previous ≤ 0) shows "—" with the signed ₹ change.
 * Owner 2026-12-05 (v2): every bridge step and direction card shows its backend definition on hover / focus / tap
 * (DefinitionTooltip); each step shows its share of the CURRENT period's sales; "New outlets" is renamed "Started
 * billing" and — when the client has a new-outlet cut-off (Gifsy Settings) — split into Newly onboarded / Restarted
 * (cards, bridge, breakdown columns). In-progress subtitles use what was actually read ("in 1–5 Nov 2026").
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, ChevronDown, Download, Loader2, RefreshCw, Store } from 'lucide-react';
import { authHeader } from '@/lib/api-client';
import { PROGRAM_URL_PARAM } from '@/lib/dashboard-program';
import { ALL_TIME, effectiveDashboardMonth } from '@/lib/dashboard-month';
import { formatISTDate } from '@/lib/ist-date';
import { isInrUnit } from '@/lib/format-inr';
import { fmtAchievedWithUnit } from '@/lib/target-display';
import { downloadButtonLabel, useDownloadAction } from '@/lib/exports/use-download-action';
import { DownloadActionStatus } from '@/components/exports/download-action-status';
import { MonthlyCardNote } from './MonthPicker';
import { type BridgeStep, SameStoreBridgeChart, fmtSignedAmount } from './SameStoreBridgeChart';
import { DefinitionTooltip } from './DefinitionTooltip';
import { KYC_SCOPE_LABEL } from '@/lib/overview-kyc-scope';
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels';

/** Backend export kind (api/src/exports — `same-store-growth`). */
export const SAME_STORE_EXPORT_KIND = 'same-store-growth';
export const SAME_STORE_URL = '/api/admin/dashboard/same-store-growth';
export const SAME_STORE_EXPORT_URL = '/api/admin/dashboard/same-store-growth/export';

export type CompareMode = 'MOM' | 'QOQ' | 'YOY';
export const COMPARE_OPTIONS: Array<{ value: CompareMode; label: string }> = [
  { value: 'MOM', label: 'Month on month' },
  { value: 'QOQ', label: 'Quarter on quarter' },
  { value: 'YOY', label: 'Year on year' },
];

export type BreakdownDim = 'outletType' | 'program' | 'manager';
const BREAKDOWN_OPTIONS: Array<{ value: BreakdownDim; label: string; column: string }> = [
  { value: 'outletType', label: 'Outlet type', column: 'Outlet type' },
  { value: 'program', label: 'Program', column: 'Program' },
  { value: 'manager', label: 'Manager', column: 'Manager' },
];

/* ─── API contract (normalised defensively — older / partial responses never crash) ─── */

export interface SameStoreBreakdownRow {
  key: string;
  label: string;
  outlets: number;
  previous: number;
  current: number;
  change: number;
  growthPct: number | null;
  /** Every outlet that started billing. */
  newOutlets: number;
  /** With a new-outlet cut-off: newly onboarded / restarted (0 without one). */
  newlyOnboardedOutlets: number;
  restartedOutlets: number;
  lostOutlets: number;
  deactivatedOutlets: number;
}

/** One period: its label, plus what was actually read (`readLabel`) and its short name for "% of … sales". */
export interface SameStorePeriodView { label: string; months: string[]; readLabel: string; shortLabel: string }

export interface SameStoreGrowthData {
  hasData: boolean;
  /** False = no enabled KPI (NO_KPI) — the reason is shown, not "No sales data". Older API: absent → true. */
  hasKpi: boolean;
  comparable: boolean;
  reason: string | null;
  periods: { current: SameStorePeriodView; previous: SameStorePeriodView } | null;
  asOf: string | null;
  kpi: { code: string; label: string; unit: string } | null;
  /** Every definition, in order ("How this is calculated"). */
  definitions: string[];
  /** The same definitions by key — the source of every hover / focus / tap tooltip (never re-written on screen). */
  definitionsByKey: Record<string, string>;
  totals: { previous: number; current: number; change: number; growthPct: number | null };
  sameStore: { outlets: number; previous: number; current: number; change: number; growthPct: number | null };
  /** Every outlet that started billing (active now, not before). */
  newOutlets: { outlets: number; value: number };
  /** The client's new-outlet cut-off ('YYYY-MM-DD'); null = not set → "Started billing" is not split. */
  newOutletCutoff: string | null;
  /** With a cut-off: KYC approved on/after it. */
  newlyOnboarded: { outlets: number; value: number } | null;
  /** With a cut-off: the rest (older outlets billing again + those with no approval date). */
  restarted: { outlets: number; value: number; noApprovalDate: number } | null;
  /** Live outlets that billed before but not now. */
  lostOutlets: { outlets: number; value: number };
  /** Outlets removed from the program (not live now) that billed before but not now — apart from Lost. */
  deactivated: { outlets: number; value: number };
  bridge: BridgeStep[];
  distribution: { growing: number; flat: number; declining: number };
  breakdown: Record<BreakdownDim, SameStoreBreakdownRow[]>;
  /** A period read only up to a day (like-for-like, current month in progress): "to day 5" per side. */
  partial: { current: { month: string; toDay: number } | null; previous: { month: string; toDay: number } | null };
  /** Outlets left out of the figures — called out on screen, never silently dropped. */
  notCounted: Array<{ key: string; outlets: number; text: string }>;
  /** 'APPROVED' = approved-KYC outlets only (owner 2026-12-09); absent (older API) → no approved-only claim. */
  kycScope: 'APPROVED' | 'ALL' | null;
  /** Plain-words notes about what the figures cover (shown in the amber box). */
  notes: string[];
  /** Plain-words caveats for the breakdown table (shown under it). */
  breakdownNotes: string[];
}

const NOT_COUNTED_TEXT: Record<string, (n: number) => string> = {
  notInOutletMaster: (n) => `${fmtInt(n)} ${plural(n, 'outlet code', 'outlet codes')} in the sales data ${plural(n, 'is', 'are')} not in the outlet list (whole client)`,
  outsideKpiScope: (n) => `${fmtInt(n)} ${plural(n, 'outlet is', 'outlets are')} outside this KPI’s scope`,
  notInDayData: (n) => `${fmtInt(n)} removed ${plural(n, 'outlet is', 'outlets are')} not in the day-by-day data, so ${plural(n, 'it is', 'they are')} left out of the month in progress`,
  // Owner 2026-12-09: the Overview counts approved-KYC outlets only (filtered on the server).
  kycNotApproved: (n) => `${fmtInt(n)} ${plural(n, 'outlet', 'outlets')} with KYC not yet approved ${plural(n, 'has', 'have')} sales in either period and ${plural(n, 'is', 'are')} not counted (removed outlets included)`,
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
/** A count that may come bare (`3`) or wrapped (`{ outlets: 3 }` / `{ count: 3 }`). */
const countOf = (v: unknown): number => (isObj(v) ? num(v.outlets ?? v.count) : num(v));

/** Growth % — null when there is no positive base (previous ≤ 0: nothing, or returns above sales). */
export function growthPctOf(current: number, previous: number): number | null {
  return previous > 0 ? ((current - previous) / previous) * 100 : null;
}

const DEFAULT_STEP_LABELS: Record<string, string> = {
  previous: 'Previous total',
  deactivated: 'Deactivated outlets',
  lost: 'Lost outlets',
  sameStoreChange: 'Same-store change',
  new: 'Started billing',
  current: 'Current total',
};

/** Definition key per bridge step, when an (older) API sends no `definitionKey` — the backend's own mapping. */
const STEP_DEFINITION_KEY: Record<string, string> = {
  PREVIOUS_TOTAL: 'previousTotal', previous: 'previousTotal',
  DEACTIVATED: 'deactivated', deactivated: 'deactivated',
  LOST: 'lost', lost: 'lost',
  SAME_STORE_CHANGE: 'sameStoreChange', sameStoreChange: 'sameStoreChange',
  NEW: 'new', new: 'new',
  NEW_ONBOARDED: 'newlyOnboarded',
  RESTARTED: 'restarted',
  CURRENT_TOTAL: 'currentTotal', current: 'currentTotal',
};

/**
 * Share of the current total for an API that sends none — the backend's rule (|value| ÷ current × 100, 1 dp, half away
 * from zero; null when the current total ≤ 0).
 */
export function sharePctOf(value: number, currentTotal: number): number | null {
  if (!(currentTotal > 0)) return null;
  const tenths = (Math.abs(value) * 1000) / currentTotal;
  return Math.round(tenths + 1e-9) / 10;
}

/** The backend's ordered steps when well-formed; otherwise derived from the headline figures (same identity). */
function normaliseBridge(
  raw: unknown,
  d: Pick<SameStoreGrowthData, 'totals' | 'sameStore' | 'newOutlets' | 'lostOutlets' | 'deactivated' | 'definitionsByKey'>,
): BridgeStep[] {
  const defOf = (key: string, explicit?: unknown) =>
    d.definitionsByKey[typeof explicit === 'string' && explicit ? explicit : STEP_DEFINITION_KEY[key] ?? ''] ?? null;
  const shareOf = (s: Obj, value: number) =>
    'shareOfCurrentPct' in s ? numOrNull(s.shareOfCurrentPct) : sharePctOf(value, d.totals.current);
  if (Array.isArray(raw) && raw.length >= 2 && raw.every((s) => isObj(s) && typeof s.value === 'number' && Number.isFinite(s.value))) {
    const last = raw.length - 1;
    return (raw as Obj[]).map((s, i) => {
      const key = str(s.key, `step-${i}`);
      const kind = str(s.kind ?? s.type);
      const total = kind ? kind === 'total' : s.isTotal === true || i === 0 || i === last;
      let value = s.value as number;
      // "−lost" / "−deactivated" — an amount sent unsigned still lowers the total.
      if (!total && /lost|deactivated/i.test(key) && value > 0) value = -value;
      return {
        key,
        label: str(s.label) || DEFAULT_STEP_LABELS[key] || key,
        value,
        total,
        definition: defOf(key, s.definitionKey),
        sharePct: shareOf(s, value),
      };
    });
  }
  const derived: Array<[string, number, boolean]> = [
    ['previous', d.totals.previous, true],
    ['deactivated', -Math.abs(d.deactivated.value), false],
    ['lost', -Math.abs(d.lostOutlets.value), false],
    ['sameStoreChange', d.sameStore.current - d.sameStore.previous, false],
    ['new', Math.abs(d.newOutlets.value), false],
    ['current', d.totals.current, true],
  ];
  return derived.map(([key, value, total]) => ({
    key, label: DEFAULT_STEP_LABELS[key], value, total, definition: defOf(key), sharePct: sharePctOf(value, d.totals.current),
  }));
}

function normaliseRow(raw: unknown, i: number): SameStoreBreakdownRow | null {
  if (!isObj(raw)) return null;
  const ss = isObj(raw.sameStore) ? raw.sameStore : null;
  const previous = num(raw.previous ?? ss?.previous);
  const current = num(raw.current ?? ss?.current);
  const label = str(raw.label) || str(raw.name) || str(raw.key) || str(raw.id) || '—';
  return {
    key: str(raw.key) || str(raw.id) || `${label}-${i}`,
    label,
    outlets: countOf(raw.sameStoreOutlets ?? raw.outlets ?? ss?.outlets),
    previous,
    current,
    change: num(raw.change ?? ss?.change, current - previous),
    growthPct: 'growthPct' in raw || (ss && 'growthPct' in ss) ? numOrNull(raw.growthPct ?? ss?.growthPct) : growthPctOf(current, previous),
    newOutlets: countOf(raw.newOutlets ?? raw.new),
    newlyOnboardedOutlets: countOf(raw.newlyOnboardedOutlets),
    restartedOutlets: countOf(raw.restartedOutlets),
    lostOutlets: countOf(raw.lostOutlets ?? raw.lost),
    deactivatedOutlets: countOf(raw.deactivatedOutlets ?? raw.deactivated),
  };
}

const rowsOf = (v: unknown): SameStoreBreakdownRow[] =>
  Array.isArray(v) ? v.map(normaliseRow).filter((r): r is SameStoreBreakdownRow => !!r) : [];

/** Raw body → data, or `null` when this is not a same-store response we understand (older API → hide). */
export function normaliseSameStore(raw: unknown): SameStoreGrowthData | null {
  if (!isObj(raw) || typeof raw.hasData !== 'boolean') return null;
  const totalsRaw = isObj(raw.totals) ? raw.totals : {};
  const ssRaw = isObj(raw.sameStore) ? raw.sameStore : {};
  const newRaw = isObj(raw.new) ? raw.new : isObj(raw.newOutlets) ? raw.newOutlets : {};
  const lostRaw = isObj(raw.lost) ? raw.lost : isObj(raw.lostOutlets) ? raw.lostOutlets : {};
  const deactRaw = isObj(raw.deactivated) ? raw.deactivated : {};
  const p = isObj(raw.periods) ? raw.periods : null;
  const period = (v: unknown): SameStorePeriodView | null => {
    if (!isObj(v)) return null;
    const label = str(v.label);
    return {
      label,
      months: Array.isArray(v.months) ? v.months.map((m) => String(m)) : [],
      readLabel: str(v.readLabel) || label,
      shortLabel: str(v.shortLabel) || label,
    };
  };
  const cur = p ? period(p.current) : null;
  const prev = p ? period(p.previous) : null;
  const kpiRaw = isObj(raw.kpi) ? raw.kpi : null;
  const dist = isObj(raw.distribution) ? raw.distribution : {};
  const bd = isObj(raw.breakdown) ? raw.breakdown : {};
  const totals = { previous: num(totalsRaw.previous), current: num(totalsRaw.current), change: 0, growthPct: null as number | null };
  totals.change = num(totalsRaw.change, totals.current - totals.previous);
  totals.growthPct = 'growthPct' in totalsRaw ? numOrNull(totalsRaw.growthPct) : growthPctOf(totals.current, totals.previous);
  const sameStore = {
    outlets: countOf(ssRaw.outlets),
    previous: num(ssRaw.previous),
    current: num(ssRaw.current),
    change: 0,
    growthPct: null as number | null,
  };
  sameStore.change = num(ssRaw.change, sameStore.current - sameStore.previous);
  sameStore.growthPct = 'growthPct' in ssRaw ? numOrNull(ssRaw.growthPct) : growthPctOf(sameStore.current, sameStore.previous);
  const newOutlets = { outlets: countOf(newRaw.outlets), value: num(newRaw.value) };
  const lostOutlets = { outlets: countOf(lostRaw.outlets), value: num(lostRaw.value) };
  const deactivated = { outlets: countOf(deactRaw.outlets), value: num(deactRaw.value) };
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()) : []);
  const definitions = Array.isArray(raw.definitions)
    ? raw.definitions.filter((x): x is string => typeof x === 'string' && !!x.trim())
    : isObj(raw.definitions)
      ? Object.values(raw.definitions).filter((x): x is string => typeof x === 'string' && !!x.trim())
      : [];
  const definitionsByKey: Record<string, string> = {};
  if (isObj(raw.definitions)) {
    for (const [k, v] of Object.entries(raw.definitions)) if (typeof v === 'string' && v.trim()) definitionsByKey[k] = v;
  }
  const cutoff = typeof raw.newOutletCutoff === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.newOutletCutoff) ? raw.newOutletCutoff : null;
  const onbRaw = isObj(raw.newlyOnboarded) ? raw.newlyOnboarded : null;
  const restRaw = isObj(raw.restarted) ? raw.restarted : null;
  // The split is shown only when the cut-off AND both parts are present (never half a split).
  const split = !!cutoff && !!onbRaw && !!restRaw;
  const newlyOnboarded = split ? { outlets: countOf(onbRaw!.outlets), value: num(onbRaw!.value) } : null;
  const restarted = split ? { outlets: countOf(restRaw!.outlets), value: num(restRaw!.value), noApprovalDate: countOf(restRaw!.noApprovalDate) } : null;
  const partialOf = (v: unknown) => {
    const pp = isObj(v) && isObj(v.partial) ? v.partial : null;
    return pp && typeof pp.toDay === 'number' ? { month: str(pp.month), toDay: pp.toDay } : null;
  };
  const nc = isObj(raw.notCounted) ? raw.notCounted : {};
  const notCounted = Object.keys(NOT_COUNTED_TEXT)
    .map((key) => ({ key, outlets: countOf(nc[key]) }))
    .filter((x) => x.outlets > 0)
    .map((x) => ({ ...x, text: NOT_COUNTED_TEXT[x.key](x.outlets) }));
  return {
    partial: { current: p ? partialOf(p.current) : null, previous: p ? partialOf(p.previous) : null },
    notCounted,
    notes: strings(raw.notes),
    breakdownNotes: strings(raw.breakdownNotes),
    hasData: raw.hasData,
    kycScope: raw.kycScope === 'APPROVED' || raw.kycScope === 'ALL' ? raw.kycScope : null,
    hasKpi: raw.hasKpi !== false,
    comparable: raw.comparable !== false,
    reason: typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason : null,
    periods: cur && prev ? { current: cur, previous: prev } : null,
    asOf: typeof raw.asOf === 'string' && raw.asOf ? raw.asOf : null,
    kpi: kpiRaw ? { code: str(kpiRaw.code), label: str(kpiRaw.label), unit: str(kpiRaw.unit) } : null,
    definitions,
    definitionsByKey,
    totals,
    sameStore,
    newOutlets,
    newOutletCutoff: split ? cutoff : null,
    newlyOnboarded,
    restarted,
    lostOutlets,
    deactivated,
    bridge: normaliseBridge(raw.bridge, { totals, sameStore, newOutlets, lostOutlets, deactivated, definitionsByKey }),
    distribution: { growing: countOf(dist.growing), flat: countOf(dist.flat), declining: countOf(dist.declining) },
    breakdown: { outletType: rowsOf(bd.outletType), program: rowsOf(bd.program), manager: rowsOf(bd.manager) },
  };
}

/* ─── Helpers ──────────────────────────────────────────────────────────────── */

interface Filters { month: string; program: string; outletType: string; managerId: string }

export function sameStoreQuery(f: Filters, compare: CompareMode): string {
  const sp = new URLSearchParams();
  sp.set('compare', compare);
  sp.set('month', f.month);
  if (f.program) sp.set(PROGRAM_URL_PARAM, f.program);
  if (f.outletType) sp.set('outletType', f.outletType);
  if (f.managerId) sp.set('managerId', f.managerId);
  return sp.toString();
}

/** Thrown for a 404 — the API predates this endpoint → hide the section. */
class NotSupported extends Error {}

async function readError(r: Response): Promise<string> {
  try {
    const body = (await r.json()) as { error?: unknown; message?: unknown };
    const raw = body?.error ?? body?.message;
    if (typeof raw === 'string' && raw.trim()) return raw;
    if (Array.isArray(raw)) return raw.join(', ');
  } catch { /* not JSON */ }
  return `Request failed (${r.status})`;
}

const fmtInt = (n: number) => (Number.isFinite(n) ? n : 0).toLocaleString('en-IN');
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * "▲ +12.4%" / "▼ −3.1%" / "no change" (+ screen-reader words). Direction follows the ₹ CHANGE (owner 2026-12-05): a
 * change that rounds to 0.0% still shows "+0.0%" / "−0.0%" by its real sign; "no change" only when the change is
 * exactly 0. growthPct null (previous ≤ 0 — no base) → "—" followed by the signed ₹ change.
 */
function Growth({
  pct, change, unit, testId, className = '',
}: { pct: number | null; change: number; unit: string; testId?: string; className?: string }) {
  const dir = change > 0 ? 'up' : change < 0 ? 'down' : 'flat';
  const cls = dir === 'up' ? 'text-emerald-700' : dir === 'down' ? 'text-red-700' : 'text-gray-700';
  if (pct === null || !Number.isFinite(pct)) {
    return (
      <span
        className={`whitespace-nowrap ${className}`}
        data-testid={testId}
        data-dir={dir}
        title="No growth % — nothing (or returns above sales) in the previous period"
      >
        <span className="text-gray-500">—</span>
        {change !== 0 && <span className={`ml-1 text-[0.85em] font-semibold ${cls}`}>({fmtSignedAmount(change, unit)})</span>}
        <span className="sr-only">{change === 0 ? ' no change' : ` no growth percentage, change ${fmtSignedAmount(change, unit)}`}</span>
      </span>
    );
  }
  const abs = Math.abs(pct).toLocaleString('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const shown = dir === 'up' ? `▲ +${abs}%` : dir === 'down' ? `▼ −${abs}%` : 'no change';
  const words = dir === 'up' ? `up ${abs}%` : dir === 'down' ? `down ${abs}%` : 'no change';
  return (
    <span className={`font-semibold whitespace-nowrap ${cls} ${className}`} data-testid={testId} data-dir={dir}>
      <span aria-hidden="true">{shown}</span>
      <span className="sr-only">{words}</span>
    </span>
  );
}

/* ─── Section ──────────────────────────────────────────────────────────────── */

export function SameStoreGrowthSection({
  program, programReady = true, month: pageMonth, monthReady = true, outletType = '', managerId = '', managerName = null,
}: {
  /** The page program ('' = all). */
  program: string;
  programReady?: boolean;
  /** The page month (`YYYY-MM` or `all` — under All time the section is anchored on the current IST month). */
  month: string;
  monthReady?: boolean;
  outletType?: string;
  managerId?: string;
  /** Display name of the selected manager (for the download's "For:" line). */
  managerName?: string | null;
}) {
  const allTime = pageMonth === ALL_TIME;
  const month = effectiveDashboardMonth(pageMonth);
  const [compare, setCompare] = useState<CompareMode>('MOM');
  const filters: Filters = useMemo(() => ({ month, program, outletType, managerId }), [month, program, outletType, managerId]);

  const [data, setData] = useState<SameStoreGrowthData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The API doesn't serve this section (older backend) → hidden, remembered across refetches.
  const [unsupported, setUnsupported] = useState(false);
  const [dim, setDim] = useState<BreakdownDim>('outletType');
  const exportAction = useDownloadAction();
  // The outlet-type filter is a CODE → tenant display name when overridden (Bajaj SSS→"RLP"; Deoleo unchanged).
  const { label: outletTypeLabel } = useOutletTypeLabels();

  useEffect(() => {
    if (!programReady || !monthReady) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`${SAME_STORE_URL}?${sameStoreQuery(filters, compare)}`, { headers: { ...authHeader() } })
      .then(async (r) => {
        if (r.status === 404) throw new NotSupported();
        if (!r.ok) throw new Error(await readError(r));
        const json = (await r.json()) as unknown;
        const body = isObj(json) && 'data' in json ? json.data : json;
        const payload = normaliseSameStore(body);
        if (cancelled) return;
        if (!payload) throw new NotSupported();
        setUnsupported(false);
        setData(payload);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setData(null); // never leave the previous selection's numbers under the new one
        if (err instanceof NotSupported) { setUnsupported(true); return; }
        setError(err instanceof Error && err.message ? err.message : 'Failed to load same-store growth');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [filters, compare, programReady, monthReady, attempt]);

  const runExport = exportAction.run;
  const handleExport = useCallback(() => {
    void runExport(`${SAME_STORE_EXPORT_URL}?${sameStoreQuery(filters, compare)}`, {
      fallbackFileName: `same-store-growth-${compare.toLowerCase()}-${filters.month}.xlsx`,
      init: { headers: { ...authHeader() } },
    });
  }, [filters, compare, runExport]);

  if (unsupported) return null;

  const refetching = loading && !!data;
  // Order of checks (owner 2026-12-05): no KPI / not comparable → the reason; else no sales → "No sales data".
  const showReason = !!data && (!data.hasKpi || !data.comparable);
  const showNoData = !!data && !showReason && !data.hasData;
  const showNumbers = !!data && !showReason && !showNoData;
  const title = showNumbers && data.periods
    ? `Same-store growth — ${data.periods.current.label} vs ${data.periods.previous.label}`
    : 'Same-store growth';
  const unit = data?.kpi?.unit ?? 'INR';
  const forBits = [COMPARE_OPTIONS.find((o) => o.value === compare)?.label ?? compare];
  if (program) forBits.push(`Program: ${program}`);
  if (outletType) forBits.push(`Outlet type: ${outletTypeLabel(outletType, outletType)}`);
  if (managerId) forBits.push(`Manager: ${managerName ?? 'selected manager'} (and team)`);

  const toggle = (
    <div role="group" aria-label="Compare" className="inline-flex rounded-lg border border-gray-200 p-0.5 bg-gray-50 max-w-full flex-wrap" data-testid="same-store-compare">
      {COMPARE_OPTIONS.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={compare === o.value}
          onClick={() => setCompare(o.value)}
          data-testid={`same-store-compare-${o.value}`}
          className={`rounded-md px-2.5 py-1 text-xs font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] ${
            compare === o.value ? 'bg-white text-gray-900 shadow-sm border border-gray-200' : 'text-gray-600 hover:text-gray-900'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );

  let body: React.ReactNode;
  if (loading && !data) {
    body = (
      <div className="flex items-center justify-center gap-2 py-10 text-gray-400" data-testid="same-store-loading">
        <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
        <span className="text-sm">Loading same-store growth…</span>
      </div>
    );
  } else if (error || !data) {
    body = (
      <div role="alert" data-testid="same-store-error" className="flex flex-wrap items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-3 text-xs text-red-700">
        <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">Couldn&apos;t load same-store growth — {error ?? 'No data was returned by the server.'}</span>
        <button
          type="button"
          onClick={() => setAttempt((n) => n + 1)}
          disabled={loading}
          data-testid="same-store-retry"
          className="inline-flex items-center gap-1 rounded-md border border-red-300 bg-white px-2 py-1 font-semibold text-red-700 hover:bg-red-50 disabled:opacity-60"
        >
          <RefreshCw className="w-3 h-3" aria-hidden="true" /> Retry
        </button>
      </div>
    );
  } else if (showReason) {
    body = (
      <p className="rounded-lg border border-dashed border-gray-300 px-3 py-4 text-center text-sm text-gray-600" data-testid="same-store-not-comparable">
        {data.reason ?? (data.hasKpi ? 'These periods can’t be compared.' : 'No KPI is set up to measure sales growth.')}
      </p>
    );
  } else if (showNoData) {
    body = (
      <p className="rounded-lg border border-dashed border-gray-300 px-3 py-4 text-center text-sm text-gray-600" data-testid="same-store-no-data">
        No sales data for this client yet
      </p>
    );
  } else {
    body = (
      <SameStoreBody
        data={data}
        unit={unit}
        dim={dim}
        onDim={setDim}
      />
    );
  }

  return (
    <section
      className="bg-white rounded-xl border border-gray-200 px-4 sm:px-5 py-4 space-y-4 min-w-0"
      data-testid="same-store-growth"
      aria-labelledby="same-store-growth-title"
      aria-busy={loading || undefined}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Store className="w-4 h-4 text-gray-400 shrink-0" aria-hidden="true" />
            <h3 id="same-store-growth-title" className="text-sm font-semibold text-gray-800 break-words" data-testid="same-store-title">
              {title}
            </h3>
          </div>
          {showNumbers && (
            <p className="text-xs text-gray-500 mt-0.5 break-words" data-testid="same-store-subtitle">
              {[
                data.kpi?.label ? `${data.kpi.label}` : null,
                'Outlets billed in both periods',
                data.asOf ? `Data as of ${formatISTDate(data.asOf) || data.asOf}` : null,
              ].filter(Boolean).join(' · ')}
            </p>
          )}
          {data?.kycScope === 'APPROVED' && (
            <p className="text-[11px] text-amber-700 mt-0.5" data-testid="same-store-kyc-note">{KYC_SCOPE_LABEL}</p>
          )}
          {allTime && <MonthlyCardNote month={month} className="mt-1.5" testId="same-store-monthly-note" />}
        </div>
        {refetching && (
          <span className="flex items-center gap-1 text-[11px] text-gray-400" data-testid="same-store-refetching">
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            Updating…
          </span>
        )}
      </div>

      {!showNoData && toggle}

      <div className={`space-y-4 transition-opacity ${refetching ? 'opacity-60' : ''}`}>
        {body}
      </div>

      {showNumbers && !error && (
        <div className="flex flex-col items-start gap-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={handleExport}
              disabled={exportAction.blocked || refetching}
              aria-describedby="same-store-download-for"
              data-testid="same-store-download"
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-60"
            >
              {exportAction.busy ? <RefreshCw className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Download className="h-3 w-3" aria-hidden="true" />}
              {downloadButtonLabel(exportAction, 'Download outlet list (Excel)')}
            </button>
            <span id="same-store-download-for" className="text-[11px] text-gray-500 break-words" data-testid="same-store-download-for">
              For: {forBits.join(' · ')}
            </span>
          </div>
          <DownloadActionStatus action={exportAction} />
        </div>
      )}
    </section>
  );
}

/* ─── Body (comparable) ────────────────────────────────────────────────────── */

/** Like-for-like line from EACH period's own partial day (equal today, but both are read). */
function partialText(data: SameStoreGrowthData): string | null {
  const c = data.partial.current;
  const p = data.partial.previous;
  if (!c && !p) return null;
  if (c && p && c.toDay === p.toDay) {
    const cr = data.periods?.current;
    const pr = data.periods?.previous;
    const words = cr && pr && cr.readLabel !== cr.label ? ` (${pr.readLabel} vs ${cr.readLabel})` : '';
    return `Compared like for like${words} — the month in progress is read up to day ${c.toDay} in both periods.`;
  }
  const bits = [
    c ? `${data.periods?.current.label ?? 'the current period'} up to day ${c.toDay}` : null,
    p ? `${data.periods?.previous.label ?? 'the previous period'} up to day ${p.toDay}` : null,
  ].filter(Boolean);
  return `Compared like for like — read ${bits.join(', ')}.`;
}

function SameStoreBody({
  data, unit, dim, onDim,
}: {
  data: SameStoreGrowthData;
  unit: string;
  dim: BreakdownDim;
  onDim: (d: BreakdownDim) => void;
}) {
  const amt = (v: number) => fmtAchievedWithUnit(v, unit);
  const ss = data.sameStore;
  const { growing, flat, declining } = data.distribution;
  const distTotal = growing + flat + declining;
  const share = (n: number) => (distTotal > 0 ? `${Math.round((n / distTotal) * 100)}%` : '—');
  const prevLabel = data.periods?.previous.label ?? 'Previous period';
  const curLabel = data.periods?.current.label ?? 'Current period';
  // What was actually READ (an in-progress month: "1–5 Nov 2026"), for every "in <period>" subtitle.
  const prevRead = data.periods?.previous.readLabel ?? prevLabel;
  const curRead = data.periods?.current.readLabel ?? curLabel;
  const shareLabel = data.periods?.current.shortLabel ?? curLabel;
  const defs = data.definitionsByKey;
  const split = !!data.newlyOnboarded && !!data.restarted;
  const rows = data.breakdown[dim];
  const dimMeta = BREAKDOWN_OPTIONS.find((o) => o.value === dim) ?? BREAKDOWN_OPTIONS[0];
  const u = isInrUnit(unit) ? ' (₹)' : unit.trim() ? ` (${unit.trim()})` : '';
  const th = 'font-semibold px-3 py-2';
  // "Outlet type" breakdown rows are keyed by CODE (label = code) → tenant display name when overridden.
  const { label: outletTypeLabel } = useOutletTypeLabels();
  const rowLabel = (r: SameStoreBreakdownRow) => (dim === 'outletType' && r.key ? outletTypeLabel(r.key, r.label) : r.label);

  return (
    <>
      {/* Headline */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="rounded-lg bg-gray-50 border border-gray-100 px-3 py-2.5 min-w-0" data-testid="same-store-headline">
          <p className="text-[11px] text-gray-500">Same-store growth</p>
          <p className="text-2xl font-bold leading-tight"><Growth pct={ss.growthPct} change={ss.change} unit={unit} testId="same-store-growth-pct" /></p>
          <p className="text-[11px] text-gray-600 mt-0.5" data-testid="same-store-outlets">
            {fmtInt(ss.outlets)} {plural(ss.outlets, 'outlet', 'outlets')} billed in both periods
          </p>
          <p className="text-[11px] text-gray-500 break-words">
            {amt(ss.current)} vs {amt(ss.previous)}
          </p>
        </div>
        <div className="rounded-lg bg-gray-50 border border-gray-100 px-3 py-2.5 min-w-0 sm:col-span-2" data-testid="same-store-totals">
          <p className="text-[11px] text-gray-500">All outlets (incl. started billing, lost and deactivated)</p>
          <p className="text-xl font-bold text-gray-900 break-words">
            {amt(data.totals.current)}
            <span className="text-sm font-medium text-gray-500"> {curLabel} vs {amt(data.totals.previous)} {prevLabel}</span>
          </p>
          <p className="text-xs text-gray-600">
            Overall growth: <Growth pct={data.totals.growthPct} change={data.totals.change} unit={unit} testId="same-store-overall-pct" />
          </p>
        </div>
      </div>

      {partialText(data) && (
        <p className="text-[11px] text-gray-600" data-testid="same-store-partial">{partialText(data)}</p>
      )}
      {(data.notes.length > 0 || data.notCounted.length > 0) && (
        <div role="note" className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800 space-y-1" data-testid="same-store-not-counted">
          {data.notes.length > 0 && (
            <ul className="list-disc pl-4" aria-label="Notes" data-testid="same-store-notes">
              {data.notes.map((n, i) => <li key={i}>{n}</li>)}
            </ul>
          )}
          {data.notCounted.length > 0 && (
            <>
              <p className="font-semibold">Not counted in these figures:</p>
              <ul className="list-disc pl-4">
                {data.notCounted.map((n) => <li key={n.key} data-testid={`same-store-not-counted-${n.key}`}>{n.text}</li>)}
              </ul>
            </>
          )}
        </div>
      )}

      {/* Growth bridge */}
      <div className="space-y-1.5 min-w-0">
        <p className="text-xs font-semibold text-gray-700">How the total moved</p>
        <p className="text-[11px] text-gray-500">Hover, focus or tap a step to see what it means.</p>
        <SameStoreBridgeChart steps={data.bridge} unit={unit} shareLabel={shareLabel} />
      </div>

      {/* Distribution */}
      <div className="space-y-1.5">
        <p className="text-xs font-semibold text-gray-700">Same-store outlets by direction</p>
        <ul
          className={`grid grid-cols-2 sm:grid-cols-3 ${split ? 'lg:grid-cols-7' : 'lg:grid-cols-6'} gap-2`}
          aria-label="Outlets by growth direction"
          data-testid="same-store-distribution"
        >
          {[
            { key: 'growing', def: 'growing', label: 'Growing', n: growing, cls: 'text-emerald-700', shareText: `${share(growing)} of same-store` },
            { key: 'flat', def: 'flat', label: 'Flat (±2%)', n: flat, cls: 'text-gray-700', shareText: `${share(flat)} of same-store` },
            { key: 'declining', def: 'declining', label: 'Declining', n: declining, cls: 'text-red-700', shareText: `${share(declining)} of same-store` },
            ...(split
              ? [
                { key: 'newlyOnboarded', def: 'newlyOnboarded', label: 'Newly onboarded', n: data.newlyOnboarded!.outlets, cls: 'text-gray-700', shareText: `${amt(data.newlyOnboarded!.value)} in ${curRead}` },
                {
                  key: 'restarted', def: 'restarted', label: 'Restarted', n: data.restarted!.outlets, cls: 'text-gray-700',
                  shareText: `${amt(data.restarted!.value)} in ${curRead}${data.restarted!.noApprovalDate > 0 ? ` · ${fmtInt(data.restarted!.noApprovalDate)} with no approval date` : ''}`,
                },
              ]
              : [{ key: 'new', def: 'new', label: 'Started billing', n: data.newOutlets.outlets, cls: 'text-gray-700', shareText: `${amt(data.newOutlets.value)} in ${curRead}` }]),
            { key: 'lost', def: 'lost', label: 'Lost', n: data.lostOutlets.outlets, cls: 'text-gray-700', shareText: `${amt(data.lostOutlets.value)} in ${prevRead} (still live)` },
            { key: 'deactivated', def: 'deactivated', label: 'Deactivated', n: data.deactivated.outlets, cls: 'text-gray-700', shareText: `${amt(data.deactivated.value)} in ${prevRead} (removed from the program)` },
          ].map((t) => (
            <li key={t.key} className="min-w-0" data-testid={`same-store-dist-${t.key}`}>
              <DefinitionTooltip
                definition={defs[t.def]}
                testId={`same-store-dist-${t.key}-def`}
                className="block h-full w-full rounded-lg border border-gray-200 px-3 py-2 text-left hover:bg-gray-50"
              >
                <span className={`block text-[11px] font-semibold ${t.cls}`}>{t.label}</span>
                <span className="block text-lg font-bold text-gray-900">{fmtInt(t.n)} <span className="text-xs font-medium text-gray-500">{plural(t.n, 'outlet', 'outlets')}</span></span>
                <span className="block text-[11px] text-gray-500 break-words" data-testid={`same-store-dist-${t.key}-sub`}>{t.shareText}</span>
              </DefinitionTooltip>
            </li>
          ))}
        </ul>
      </div>

      {/* Breakdown */}
      <div className="space-y-2 min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="same-store-breakdown-by" className="text-xs font-semibold text-gray-700">Break down by</label>
          <select
            id="same-store-breakdown-by"
            data-testid="same-store-breakdown-by"
            value={dim}
            onChange={(e) => onDim(e.target.value as BreakdownDim)}
            className="min-w-0 border border-gray-200 rounded-lg px-3 py-1.5 text-sm text-gray-800 bg-white focus:outline-none focus:border-[var(--brand-primary)]"
          >
            {BREAKDOWN_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
        <div className="overflow-x-auto rounded-lg border border-gray-100">
          <table className="w-full text-xs" data-testid="same-store-breakdown">
            <caption className="sr-only">Same-store growth by {dimMeta.label.toLowerCase()}</caption>
            <thead className="bg-gray-50 text-gray-500">
              <tr>
                <th scope="col" className={`text-left ${th}`}>{dimMeta.column}</th>
                <th scope="col" className={`text-right ${th}`}>Same-store outlets</th>
                <th scope="col" className={`text-right ${th} whitespace-nowrap`}>{prevLabel}{u}</th>
                <th scope="col" className={`text-right ${th} whitespace-nowrap`}>{curLabel}{u}</th>
                <th scope="col" className={`text-right ${th}`}>Growth</th>
                {split ? (
                  <>
                    <th scope="col" className={`text-right ${th}`}>Newly onboarded</th>
                    <th scope="col" className={`text-right ${th}`}>Restarted</th>
                  </>
                ) : (
                  <th scope="col" className={`text-right ${th}`}>Started billing</th>
                )}
                <th scope="col" className={`text-right ${th}`}>Lost</th>
                <th scope="col" className={`text-right ${th}`}>Deactivated</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr><td colSpan={split ? 9 : 8} className="px-3 py-6 text-center text-gray-400">Nothing to break down for these filters.</td></tr>
              )}
              {rows.map((r) => (
                <tr key={r.key} className="border-t border-gray-50" data-testid="same-store-breakdown-row">
                  <th scope="row" className="px-3 py-2 text-left font-medium text-gray-800 min-w-[7rem]">{rowLabel(r)}</th>
                  <td className="px-3 py-2 text-right text-gray-700">{fmtInt(r.outlets)}</td>
                  <td className="px-3 py-2 text-right text-gray-600 whitespace-nowrap">{fmtAchievedWithUnit(r.previous, unit)}</td>
                  <td className="px-3 py-2 text-right font-semibold text-gray-800 whitespace-nowrap">{fmtAchievedWithUnit(r.current, unit)}</td>
                  <td className="px-3 py-2 text-right"><Growth pct={r.growthPct} change={r.change} unit={unit} /></td>
                  {split ? (
                    <>
                      <td className="px-3 py-2 text-right text-gray-700">{fmtInt(r.newlyOnboardedOutlets)}</td>
                      <td className="px-3 py-2 text-right text-gray-700">{fmtInt(r.restartedOutlets)}</td>
                    </>
                  ) : (
                    <td className="px-3 py-2 text-right text-gray-700">{fmtInt(r.newOutlets)}</td>
                  )}
                  <td className="px-3 py-2 text-right text-gray-700">{fmtInt(r.lostOutlets)}</td>
                  <td className="px-3 py-2 text-right text-gray-700">{fmtInt(r.deactivatedOutlets)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {data.breakdownNotes.length > 0 && (
          <ul className="list-disc pl-4 text-[11px] text-gray-600 space-y-0.5" data-testid="same-store-breakdown-notes">
            {data.breakdownNotes.map((n, i) => <li key={i}>{n}</li>)}
          </ul>
        )}
      </div>

      {/* How this is calculated */}
      {data.definitions.length > 0 && (
        <details className="group rounded-lg border border-gray-100 bg-gray-50 px-3 py-2" data-testid="same-store-definitions">
          <summary className="flex cursor-pointer items-center gap-1 text-xs font-semibold text-gray-700 list-none">
            <ChevronDown className="w-3.5 h-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />
            How this is calculated
          </summary>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-[11px] text-gray-600">
            {data.definitions.map((d, i) => <li key={i}>{d}</li>)}
          </ul>
        </details>
      )}
    </>
  );
}

export default SameStoreGrowthSection;
