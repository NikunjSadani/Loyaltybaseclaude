'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import Link from '@/components/navigation/no-prefetch-link';
import { useRouter } from 'next/navigation';
import {
  FileCheck, XCircle, Plus, Search,
  ChevronRight, Clock, MapPin, TrendingUp, Target,
  CheckCircle2, Bell, ListTodo, RefreshCw, Layers, Tag, Camera,
} from 'lucide-react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { KYCStatus } from '@/types';
import { kycTaskHrefFor } from '@/lib/sales-kyc-link';
import { pctBarColor } from '@/lib/targets';
import { fmtAchieved, fmtAchievedWithUnit, fmtTarget, displayPct, targetStatus, hasDisplayedAmount, formatPairLine, fmtSoFar } from '@/lib/target-display';
import { TargetStatusLine } from '@/components/target-status-line';
import { type SalesRole, getRole, canEnroll, hasTeamView } from '@/lib/sales-role';
import { classifyPaceGap } from '@/lib/pace';
import { istDateKey, istMonthKey } from '@/lib/ist-date';
import { getGifsySettings } from '@/lib/gifsy-settings';
import { fetchTaskConfigResult, type TaskConfig, type CustomTaskItem } from '@/lib/task-config';
import { fetchSalesBannersResult, getActiveSalesBanners, getBgStyle, safeCtaUrl, type Banner } from '@/lib/banner';
import { swr, peekCached, invalidateCached, DASHBOARD_REUSE_MS, DASH_PREFIX } from '@/lib/session-cache';
import { getSalesOutlets, getKycSubmissions, getVisibilitySalesEligible } from '@/lib/cached-reads';
import { schemeApi } from '@/lib/schemes';
import type { EligibleScheme } from '@/lib/scheme-types';
import { fetchOutletVisibilityStatuses, VISIBILITY_ELIGIBLE_OUTLET_TYPES, VISIBILITY_STATUS_LOAD_ERROR } from '@/lib/visibility-upload';
import {
  buildKycSubRows, buildVisibilityTaskItems, buildPhotoCaptureTaskItems, type KycSubRow,
} from '@/lib/sales-tasks';
import { visibilityApi } from '@/lib/visibility';
import { summarizeVisibilityCaptures, VISIBILITY_SUMMARY_BUCKET_LABELS, type VisibilitySummaryCounts } from '@/lib/visibility-types';
import { useClientConfig } from '@/lib/platform/client-config-context';
import { excludedNote, SALES_TARGET_POPULATION, SALES_TARGET_POPULATION_TREND_NOTE, type ExcludedInfo } from '@/lib/sales-team';
import { fetchTargetTrend, type TargetTrendResult } from '@/lib/sales-trend';
import { TargetTrendChart } from '@/components/target-trend-chart';
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels';
import { useTenantFeatures } from '@/lib/tenant-features';
import { TradeComparisonCard } from '@/components/sales/trade-comparison-card';
import { isInrUnit } from '@/lib/format-inr';

/* ─── Types ──────────────────────────────────────────────────────────────────── */

type OutletType = 'SSS' | 'WHOLESALER' | 'SUB_STOCKIST';

interface OutletRow {
  id: string; kycId: string; name: string; mobile: string;
  /** K2: owner's KYC filed via ANOTHER outlet this caller cannot open → no detail link (see sales-kyc-link). */
  kycFiledViaOutletCode?: string;
  location: string; type: OutletType; kycStatus: KYCStatus;
  lastVisit?: string; kycSubmittedAt?: string;
  outletCode: string; // for the visibility-status lookup
}

interface TaskItem {
  id: string; title: string; subtitle: string;
  href?: string; priority: 'high' | 'medium' | 'low';
  ageDays?: number;
}

interface TaskGroup {
  id:       string;
  label:    string;
  icon:     React.ReactNode;
  items:    TaskItem[];
  accentBg: string;
  accentBorder: string;
  accentText: string;
  badgeBg:  string;
  /** Where tapping this row navigates to */
  href:     string;
}


/* ─── Age helper ─────────────────────────────────────────────────────────────── */

function ageInDays(dateStr?: string): number {
  if (!dateStr) return 0;
  return Math.floor((Date.now() - new Date(dateStr).getTime()) / 86_400_000);
}

/* ─── Target achievement card ────────────────────────────────────────────────── */

interface SalesKpi {
  code: string; name: string; unit: string; isPrimary: boolean;
  /** achieved null = no outlet reported a value (→ "No sales yet"). SUM KPIs: targeted outlets only. */
  target: number; achieved: number | null; pace: number | null;
  /** SUM KPIs: sales at outlets WITHOUT this KPI's target — never part of achieved / % (shown apart). */
  untargetedAchieved?: number;
  // Aggregation roll-up (backend): 'OUTLET_COUNT' → target/achieved are OUTLET counts, not sums.
  rollup?: 'SUM' | 'OUTLET_COUNT';
}
/** Display unit for a KPI line — an OUTLET_COUNT KPI counts outlets, not its own unit. */
const kpiUnitLabel = (k: SalesKpi): string => (k.rollup === 'OUTLET_COUNT' ? 'outlets' : k.unit);
interface SalesTargets {
  period: string | null; outletCount: number;
  kpis: SalesKpi[];
  /** Targets on assigned outlets OUTSIDE the population (not KYC-approved + active) — not counted, always stated
   *  (2026-12-15; absent when none). OUTLET_COUNT KPIs: target = outlets. */
  excluded?: ({ code: string; name: string; unit: string; rollup?: 'SUM' | 'OUTLET_COUNT' } & ExcludedInfo)[];
  /** achieved null = no sales data that month (API, round-5 #6). */
  trend: { month: string; target: number; achieved: number | null }[];
}

/** Real target vs achievement, summed across the rep's outlets (GET /api/sales/targets). */
function TargetSummaryCard({ targets, role }: { targets: SalesTargets; role: SalesRole }) {
  const kpis = targets.kpis;
  const withTarget = kpis.filter((k) => k.target > 0);

  const now          = new Date();
  // Month label + pacing math resolve against the IST calendar (not the viewer's zone / SSR UTC).
  const periodKey    = targets.period ?? istMonthKey(now);          // "YYYY-MM"
  const [pYear, pMonth] = periodKey.split('-').map(Number);
  const periodLabel  = new Date(pYear, pMonth - 1, 1)
    .toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
  const istToday     = istDateKey(now);                             // "YYYY-MM-DD"
  const istYear      = Number(istToday.slice(0, 4));
  const istMonth     = Number(istToday.slice(5, 7));                // 1-indexed
  const istDayOfMonth = Number(istToday.slice(8, 10));
  const daysInMonth  = new Date(istYear, istMonth, 0).getDate();
  const daysLeft     = daysInMonth - istDayOfMonth;
  const timePct      = Math.round((istDayOfMonth / daysInMonth) * 100);

  // Pace badge is driven by the PRIMARY metric (owner): a plain "{remaining} {unit}
  // to go" the rep can act on, coloured by how the PRIMARY KPI is pacing — NOT the
  // all-KPI average, which is skewed green when a secondary KPI is over-achieved.
  // A KPI without a target is never the pace headline (never "target met 🎉" with nothing to meet): the
  // first FLAGGED primary that has a target, else the first KPI with one — same pick as the partner side.
  const primaryKpi    = kpis.find((k) => k.isPrimary && k.target > 0) ?? withTarget[0] ?? null;
  // Display-only (lib/target-display, owner 2026-11-27): floored %, ceil "to go" from exact values.
  const primaryPct    = primaryKpi && primaryKpi.target > 0 ? displayPct(primaryKpi.achieved, primaryKpi.target) : 0;
  const primaryStatus = primaryKpi ? targetStatus(primaryKpi.target, primaryKpi.achieved, kpiUnitLabel(primaryKpi)) : null;
  const primaryLeft   = primaryStatus?.kind === 'short' ? primaryStatus.toGo : 0;
  const noSalesYet    = primaryStatus?.kind === 'noData';
  // No sales data → neutral / pending style (same as the partner footer + chart badge).
  const paceStatus    = noSalesYet
    ? 'neutral'
    : primaryLeft === 0
    ? 'green'
    : classifyPaceGap(timePct - primaryPct, timePct, getGifsySettings().paceAmberThreshold ?? 10);
  const paceBg        = paceStatus === 'neutral' ? 'bg-gray-50' : paceStatus === 'green' ? 'bg-emerald-50' : paceStatus === 'amber' ? 'bg-amber-50' : 'bg-red-50';
  const paceTextColor = paceStatus === 'neutral' ? 'text-gray-600' : paceStatus === 'green' ? 'text-emerald-700' : paceStatus === 'amber' ? 'text-amber-700' : 'text-red-600';
  // round-10 F6: the primary's ROW already says "No sales yet · target X" — the pace line gives only the days left.
  const paceText      = noSalesYet
    ? `${daysLeft} ${daysLeft === 1 ? 'day' : 'days'} left`
    : primaryLeft === 0
    // Met → the surplus is stated (round-6 #8), like every secondary tile.
    ? `${primaryKpi?.name ?? 'Primary'}: ${primaryStatus?.kind === 'achieved' ? primaryStatus.label : '✓ Achieved'} 🎉`
    : `${primaryStatus?.kind === 'short' ? primaryStatus.label : ''} · ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'} left`;

  return (
    <Link href={hasTeamView(role) ? '/sales/team' : '/sales/outlets'} className="block">
      <Card className="border-[var(--brand-primary)]/20 cursor-pointer hover:border-[var(--brand-primary)]/40 transition-colors">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <Target className="h-4 w-4 text-[var(--brand-primary)]" /> Target Achievement
            </CardTitle>
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-gray-400 font-medium">{periodLabel}</span>
              {daysLeft > 0 && (
                <span className={`text-[11px] font-semibold ${daysLeft <= 7 ? 'text-red-500' : daysLeft <= 14 ? 'text-amber-600' : 'text-gray-400'}`}>
                  · {daysLeft}d left
                </span>
              )}
            </div>
          </div>
          {targets.outletCount > 0 && (
            // Population (owner 2026-12-15, platform-wide): canonical KYC-approved owner + active — the same set as My Team.
            <p className="text-[11px] text-gray-400 mt-1" data-testid="target-card-population">Across {targets.outletCount} KYC-approved, active outlet{targets.outletCount === 1 ? '' : 's'}</p>
          )}
          {/* Targets the population leaves out — stated per KPI, never a silent drop (2026-12-15). */}
          {(targets.excluded ?? []).map((e) => {
            const note = excludedNote(e, { unit: e.unit, rollup: e.rollup });
            return note ? (
              <p key={e.code} className="text-[10px] text-amber-700 leading-tight mt-1" data-testid={`target-card-excluded-${e.code}`}>{e.name} · {note}</p>
            ) : null;
          })}
        </CardHeader>
        <CardContent className="space-y-2.5">
          {kpis.length === 0 ? (
            // All targets sit on excluded outlets → say so (never a silent empty card); else nothing uploaded yet.
            (targets.excluded?.length ?? 0) > 0
              ? <p className="text-xs text-gray-500 py-2" data-testid="target-card-all-excluded">No targets on {SALES_TARGET_POPULATION} yet.</p>
              : <p className="text-xs text-gray-400 py-2">No targets have been uploaded for your outlets yet.</p>
          ) : (
            <>
              {kpis.map((k) => {
                const p   = k.target > 0 ? displayPct(k.achieved, k.target) : 0;
                const bar = pctBarColor(p);
                // Whole numbers (owner 2026-11-27): achievement rounded DOWN, target UP, ₹ for INR KPIs;
                // OUTLET_COUNT KPIs count outlets (never ₹).
                const unit     = kpiUnitLabel(k);
                const isInrKpi = k.rollup !== 'OUTLET_COUNT' && isInrUnit(k.unit);
                return (
                  <div key={k.code} className="space-y-1">
                    {/* flex-wrap: at 360 px the figures drop below the KPI name instead of truncating it. */}
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5" data-testid={`sales-kpi-row-${k.code}`}>
                      <p className="text-xs font-medium text-gray-700 flex-1 min-w-[7rem]">
                        {k.name}
                      </p>
                      <span className={`text-[11px] font-bold shrink-0 ml-auto ${!(k.target > 0) || k.achieved === null ? 'text-gray-500' : p >= 100 ? 'text-emerald-600' : p >= 80 ? 'text-amber-600' : p >= 60 ? 'text-orange-500' : 'text-red-500'}`}>
                        {/* No target → the neutral "so far" figure like every screen (round-10 F7): "₹2,755 so far" /
                            "—", no % / bar — never "₹2,755 /—" or a red "₹2,755/₹0 · 0%". */}
                        {k.target > 0
                          // The shared pair line (round-8 #6): no data → "No sales yet · target X".
                          ? `${formatPairLine(k.achieved, k.target, unit)}${k.achieved === null ? '' : ` · ${p}%`}`
                          : fmtSoFar(k.achieved, unit)}
                      </span>
                    </div>
                    {/* No target or no sales data → no empty grey bar (round-6 #9). */}
                    {k.target > 0 && k.achieved !== null && (
                      <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
                        <div className={`h-full rounded-full transition-all ${bar}`} style={{ width: `${Math.max(0, Math.min(p, 100))}%` }} />
                      </div>
                    )}
                    {/* The primary KPI's "to go" is stated once — in the pace badge below. */}
                    {k.code !== primaryKpi?.code && (
                      <TargetStatusLine target={k.target} achieved={k.achieved} unit={unit} testId={`sales-kpi-status-${k.code}`} />
                    )}
                    {/* Sales at outlets WITHOUT this target — never in the figure / % above (owner 2026-11-27). */}
                    {hasDisplayedAmount(k.untargetedAchieved, k.unit) && (
                      <p className="text-[10px] text-gray-500" data-testid={`sales-kpi-untargeted-${k.code}`}>
                        +{fmtAchievedWithUnit(k.untargetedAchieved, k.unit)} from outlets without a target
                      </p>
                    )}
                  </div>
                );
              })}

              {primaryKpi && (
                <div className={`flex items-center gap-1.5 text-[11px] font-semibold px-2 py-1.5 rounded-lg mt-1 ${paceBg} ${paceTextColor}`}>
                  <TrendingUp className="h-3 w-3 shrink-0" />
                  {paceText}
                </div>
              )}

              <div className="flex items-center justify-center gap-1 text-xs font-semibold text-[var(--brand-primary)] pt-1">
                {hasTeamView(role) ? 'View team' : 'View full outlet KPIs'} <ChevronRight className="h-3.5 w-3.5" />
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </Link>
  );
}



/* ─── Visibility summary card (Bajaj) ─────────────────────────────────────────── */

/** The 5 concise status tiles — keys match VisibilitySummaryCounts (excl. total). The
 *  colours separate the win (green), the in-between (amber = partial), the queue (blue =
 *  in review), the not-started (gray = pending) and the failure (red = rejected). */
const VIS_SUMMARY_TILES: {
  key: keyof Omit<VisibilitySummaryCounts, 'total'>;
  label: string;
  title: string;
  valueCls: string;
  bg: string;
}[] = [
  // Labels = the shared plain status words (VISIBILITY_SUMMARY_BUCKET_LABELS).
  { key: 'approved',  label: VISIBILITY_SUMMARY_BUCKET_LABELS.approved,  title: 'Approved',                                       valueCls: 'text-emerald-600', bg: 'bg-emerald-50' },
  { key: 'partial',   label: VISIBILITY_SUMMARY_BUCKET_LABELS.partial,   title: 'Some photos approved — the rest need a re-take', valueCls: 'text-amber-600',   bg: 'bg-amber-50'   },
  { key: 'in_review', label: VISIBILITY_SUMMARY_BUCKET_LABELS.in_review, title: 'Photos sent — waiting for review',               valueCls: 'text-blue-600',    bg: 'bg-blue-50'    },
  { key: 'pending',   label: VISIBILITY_SUMMARY_BUCKET_LABELS.pending,   title: 'No photos sent yet for this period',             valueCls: 'text-gray-500',    bg: 'bg-gray-50'    },
  { key: 'rejected',  label: VISIBILITY_SUMMARY_BUCKET_LABELS.rejected,  title: 'Rejected, or every photo needs a re-take',       valueCls: 'text-red-600',     bg: 'bg-red-50'     },
];

/**
 * Concise per-rep Visibility summary for the current month (Bajaj dashboard). Aggregates
 * the rep's in-scope outlets (their downline's, for a manager) into the 5 capture statuses,
 * with an approved-coverage headline. Tapping opens the visibility list. The caller gates on
 * tenant + a positive total, so this always has outlets to show.
 */
function VisibilitySummaryCard({ counts }: { counts: VisibilitySummaryCounts }) {
  const coverPct = counts.total > 0 ? Math.round((counts.approved / counts.total) * 100) : 0;
  // Month label resolves against the IST calendar (not the viewer's zone / SSR UTC).
  const periodLabel = new Date().toLocaleDateString('en-IN', {
    month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata',
  });
  return (
    <Link href="/sales/visibility" className="block" data-testid="visibility-summary-card">
      <Card className="cursor-pointer hover:border-[var(--brand-primary)]/40 transition-colors">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <Camera className="h-4 w-4 text-[var(--brand-primary)]" /> Visibility
            </CardTitle>
            <span className="text-[11px] text-gray-400 font-medium">{periodLabel}</span>
          </div>
        </CardHeader>
        <CardContent className="space-y-2.5">
          {/* Approved-coverage headline + bar (approved ÷ total in-scope) */}
          <div className="flex items-baseline gap-1.5">
            <span className="text-xs text-gray-500">Covered</span>
            <span className="text-xs font-semibold text-gray-700">
              {counts.approved.toLocaleString('en-IN')} of {counts.total.toLocaleString('en-IN')}
            </span>
            <span className="text-[11px] text-gray-400">· {coverPct}%</span>
          </div>
          <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
            <div className="h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${coverPct}%` }} />
          </div>

          {/* 5-status tiles */}
          <div className="grid grid-cols-5 gap-1.5 pt-0.5">
            {VIS_SUMMARY_TILES.map((t) => (
              <div key={t.key} title={t.title} className={`rounded-lg py-1.5 text-center ${t.bg}`}>
                <div className={`text-base font-bold leading-none ${t.valueCls}`}>{counts[t.key]}</div>
                <div className="text-[9px] font-medium text-gray-500 mt-1 leading-tight">{t.label}</div>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-center gap-1 text-xs font-semibold text-[var(--brand-primary)] pt-0.5">
            View visibility <ChevronRight className="h-3.5 w-3.5" />
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}

/** Plain names for the dashboard parts in the "couldn't load" notice. */
const CORE_PART_LABEL: Record<string, string> = {
  taskConfig: 'task settings',
  outlets: 'your outlets',
  kyc: 'KYC submissions',
};

/* ─── Page ───────────────────────────────────────────────────────────────────── */

export default function SalesDashboard() {
  // Client-side navigation for the search results (was window.location.href — a FULL page reload that re-ran every
  // bootstrap request and dropped the read cache).
  const router = useRouter();
  const [outlets,      setOutlets]      = useState<OutletRow[]>([]);
  const [kycSubs,      setKycSubs]      = useState<KycSubRow[]>([]);
  const [visibilityItems, setVisibilityItems] = useState<TaskItem[]>([]);
  const [visibilityMode, setVisibilityMode] = useState<'PHOTO_APPROVAL' | 'AMOUNT_UPLOAD'>('PHOTO_APPROVAL');
  const [visibilityLoadError, setVisibilityLoadError] = useState(false);
  const [loading,      setLoading]      = useState(true);
  const [search,       setSearch]       = useState('');
  const [searchOpen,   setSearchOpen]   = useState(false);
  const searchRef = useRef<HTMLDivElement>(null);
  const [salesTargets,  setSalesTargets]  = useState<SalesTargets | null>(null);
  const [role,          setRoleState]     = useState<SalesRole>('SO');
  const [taskConfig,    setTaskConfig]    = useState<TaskConfig | null>(null);
  const [salesBanners,  setSalesBanners]  = useState<Banner[]>([]);
  // Dashboard parts that failed with no previous good value to keep (audit fix 3) + a Retry trigger.
  const [coreErrors, setCoreErrors] = useState<string[]>([]);
  const [coreRetry, setCoreRetry] = useState(0);
  const [schemes, setSchemes] = useState<EligibleScheme[]>([]);
  // Per-rep Visibility summary (current window), computed from the same getSalesEligible
  // call that feeds the Tasks "Visibility" count — rendered (Bajaj only) as its own card.
  const [visibilitySummary, setVisibilitySummary] = useState<VisibilitySummaryCounts | null>(null);
  // Tenant slug — the visibility summary card is Bajaj-scoped (tenant-only change).
  const slug = useClientConfig().slug;
  const isBajaj = (slug ?? '').trim().toLowerCase() === 'bajaj';
  // Trend-chart filters (Bajaj): KPI ('' = primary default) + Program ('' = all). When either is
  // set, we fetch a filtered trend; both empty → use the primary/all trend already in salesTargets.
  const [trendKpi, setTrendKpi] = useState('');
  const [trendProgram, setTrendProgram] = useState('');
  const [trendData, setTrendData] = useState<TargetTrendResult | null>(null);

  // ── RLP/BSC outlet-type toggle ──────────────────────────────────────────────────────
  // Gate = the EXPLICIT per-tenant feature flag `rlpBscView` (NO slug branch), read from the
  // AUTHENTICATED, DB-backed /api/sales/me (useClientConfig's SSR value degrades to DEFAULT for
  // DB tenants, so it is NOT reliable here). While it loads, DEFAULT_FEATURES → false → no toggle
  // flash; Deoleo / every other tenant defaults false → the feature is inert and the dashboard
  // renders byte-identically (no outletType is ever sent). Relabeling outlet types and enabling
  // this toggle are INDEPENDENT decisions — the flag turns the feature on, the outlet-type display
  // names (below) only supply the RLP/BSC button TEXT.
  const { features: tenantFeatures, loading: featuresLoading } = useTenantFeatures('/api/sales/me');
  const showToggle = tenantFeatures.rlpBscView;
  // Per-tenant outlet-type display names → the toggle's button labels (RLP = SSS, BSC = WHOLESALER).
  const outletTypeLabels = useOutletTypeLabels();
  // Selected outlet type: 'SSS' (RLP, default) | 'WHOLESALER' (BSC). Only meaningful when shown.
  const [outletType, setOutletType] = useState<'SSS' | 'WHOLESALER'>('SSS');

  // Request-volume work (2026-11-21): every dashboard read goes through `swr` (lib/session-cache.ts) — on a return
  // within DASHBOARD_REUSE_MS (2 min) the last answers are shown with NO request; older → shown at once AND
  // refreshed in the background. Any API write (KYC submit, capture, redemption, approval, …) clears them, so the
  // dashboard after a write is always fresh. A failed background refresh keeps the cached figures.
  useEffect(() => {
    setRoleState(getRole());
    let cancelled = false;

    // Real eligible schemes (roster-based §13.4; no localStorage demo data here).
    const schemesKey = `${DASH_PREFIX}schemes`;
    const hadSchemes = peekCached(schemesKey) !== undefined;
    swr(schemesKey, () => schemeApi.listSalesEligible(), {
      maxAgeMs: DASHBOARD_REUSE_MS,
      shouldCache: (r) => r.success,
      onValue: (r) => {
        if (cancelled) return;
        if (r.success) setSchemes(r.data.schemes ?? []);
        else if (!hadSchemes) setSchemes([]);
      },
    })?.catch(() => { if (!cancelled && !hadSchemes) setSchemes([]); });

    // NOTE: /api/sales/targets is intentionally NOT fetched here. It has a SINGLE owner — the
    // effect below, keyed on [outletTypeLabels.loading, showToggle, outletType] — so the toggle's
    // outlet-type scope can never be clobbered by a late-resolving unscoped mount request (audit
    // Finding 1). Deoleo/non-toggle tenants still issue exactly ONE no-param request there.
    // Banners (owner 2026-11-21): the SALES read path GET /api/sales/banners (every SALES_* role, own tenant; only
    // active, in-date, showInSalesApp banners). ONE cache layer: fetchSalesBannersResult's own session-cache entry
    // (60 s TTL, cleared on any write incl. a banner-config save) — deliberately NOT also wrapped in the 2-min
    // dashboard swr below, so a banner change shows within a minute. Never /api/partner/banners (partner roles only
    // → 403). None / a failed read → nothing rendered (banners are not a figure; no "couldn't load" notice).
    fetchSalesBannersResult()
      .then((r) => { if (!cancelled && r.ok) setSalesBanners(getActiveSalesBanners(r.banners)); })
      .catch(() => { /* never throws; nothing to show */ });
    //
    // Each part is cached ONLY when it succeeded (audit fix 3). A failed part keeps its previous good value (cached
    // or already on screen); with nothing to keep it is flagged in `coreErrors` → the Tasks card says which figures
    // could not load and offers Retry — never a silent 0.
    const parts = {
      taskConfig: () => fetchTaskConfigResult(),
      // force: this loader only runs on a miss or a stale (>2 min) revalidation → always a fresh roster.
      outlets:    () => getSalesOutlets({ force: true }),
      // force: this loader only runs on a miss or a stale revalidation → always fresh; the fresh copy is then shared
      // with the KYC list / Tasks (lib/cached-reads.ts).
      kyc:        () => getKycSubmissions({ force: true }),
    } as const;
    type PartName = keyof typeof parts;
    const okOf: Record<PartName, (v: any) => boolean> = {
      taskConfig: (v) => v?.ok === true,
      outlets:    (v) => v?.success === true,
      kyc:        (v) => v?.success === true,
    };
    const apply: Record<PartName, (v: any) => void> = {
      taskConfig: (v) => setTaskConfig(v.config),
      outlets:    (v) => setOutlets((v.data?.outlets ?? []).map((o: any) => ({
        id:             o.id,
        kycId:          o.kycId ?? '',
        kycFiledViaOutletCode: o.kycFiledViaOutletCode ?? undefined,
        outletCode:     o.outletCode ?? '',
        name:           o.name,
        mobile:         o.mobile,
        location:       o.location ?? o.city ?? '',
        type:           (o.type ?? 'SSS') as OutletType,
        kycStatus:      (o.kycStatus ?? 'NOT_STARTED') as KYCStatus,
        kycSubmittedAt: o.kycSubmittedAt,
      }))),
      // Approval/Rejected counts derive from SUBMISSIONS (shared with the Tasks
      // page via buildKycSubRows) so the two views can never disagree.
      kyc:        (v) => setKycSubs(buildKycSubRows(v)),
    };
    const names = Object.keys(parts) as PartName[];
    let pending = names.length;
    const settle = () => { pending -= 1; if (pending === 0 && !cancelled) setLoading(false); };
    setCoreErrors([]);
    for (const name of names) {
      const key = `${DASH_PREFIX}${name}`;
      let settled = false;
      const done = () => { if (!settled) { settled = true; settle(); } };
      const hadValue = peekCached(key) !== undefined;
      const fail = () => {
        if (cancelled) return;
        // Nothing good to keep → say so.
        if (!hadValue) setCoreErrors((prev) => (prev.includes(name) ? prev : [...prev, name]));
      };
      swr<any>(key, parts[name], {
        maxAgeMs: DASHBOARD_REUSE_MS,
        shouldCache: okOf[name],
        onValue: (v) => {
          if (cancelled) return;
          if (okOf[name](v)) apply[name](v);
          else fail();
          done();
        },
      })?.catch(() => { fail(); done(); });
    }
    return () => { cancelled = true; };
  }, [coreRetry]);

  useEffect(() => {
    // Another tab changed the stored role → re-read it and refresh the eligible schemes THROUGH the dashboard cache
    // (audit fix 6): the stale entry is dropped and the fresh answer is stored for the next return.
    const onStorage = () => {
      setRoleState(getRole());
      const schemesKey = `${DASH_PREFIX}schemes`;
      invalidateCached(schemesKey);
      swr(schemesKey, () => schemeApi.listSalesEligible(), {
        maxAgeMs: DASHBOARD_REUSE_MS,
        shouldCache: (r) => r.success,
        onValue: (r) => setSchemes(r.success ? (r.data.schemes ?? []) : []),
      })?.catch(() => setSchemes([]));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  /* ── Visibility tasks — same source + shape as the Tasks page (buildVisibilityTaskItems)
       so the dashboard's "Visibility" count matches /sales/tasks. Enroll roles only. ── */
  useEffect(() => {
    const isFieldRole = canEnroll(role, slug);
    const gs = getGifsySettings();
    const visibilityEnabled = gs.visibilityEnabled === true;
    const captureMode = gs.visibilityCaptureMode ?? 'PHOTO_APPROVAL';
    setVisibilityMode(captureMode);
    // Master Visibility switch OFF → no visibility task group / summary.
    if (!visibilityEnabled) { setVisibilityItems([]); setVisibilitySummary(null); return; }
    let cancelled = false;
    // Mode-aware (D3/D14): PHOTO_APPROVAL sources pending captures from the sales-eligible
    // window, driven by the backend's `canCapture` — so ANY capturer (incl. RSM/ZNM/NSM
    // managers via allowedSalesLevels / downline) gets the nudge, NOT just field roles.
    // AMOUNT_UPLOAD keeps the OutletVisibilityRecord path and stays field-role only.
    // Shared builders keep this count identical to the Tasks page.
    if (captureMode === 'PHOTO_APPROVAL') {
      const visKey = `${DASH_PREFIX}visibility-eligible`;
      const hadVis = peekCached(visKey) !== undefined;
      swr(visKey, () => getVisibilitySalesEligible({ force: true }), {
        maxAgeMs: DASHBOARD_REUSE_MS,
        shouldCache: (r) => r.success,
        onValue: (r) => {
          if (cancelled) return;
          if (!r.success && hadVis) return; // a failed background refresh keeps the cached figures
          setVisibilityItems(buildPhotoCaptureTaskItems(r.success ? r.data : null));
          // Aggregate the same eligible outlets into the 5-status summary (Bajaj card).
          setVisibilitySummary(r.success ? summarizeVisibilityCaptures(r.data.outlets ?? []) : null);
        },
      })?.catch(() => { if (!cancelled && !hadVis) { setVisibilityItems([]); setVisibilitySummary(null); } });
      return () => { cancelled = true; };
    }
    // AMOUNT_UPLOAD has no per-photo status model → no 5-status summary.
    setVisibilitySummary(null);
    if (!isFieldRole) { setVisibilityItems([]); return; }
    const eligible = outlets.filter((o) => VISIBILITY_ELIGIBLE_OUTLET_TYPES.includes(o.type));
    const codes = eligible.map((o) => o.outletCode).filter(Boolean);
    if (codes.length === 0) { setVisibilityItems([]); return; }
    // The visibility month is the IST calendar month (the UTC month is still the previous one 00:00–05:30 IST on the 1st).
    const month = istMonthKey(new Date());
    const statusKey = `${DASH_PREFIX}visibility-status:${month}:${codes.join(',')}`;
    const hadStatus = peekCached(statusKey) !== undefined;
    swr(statusKey, () => fetchOutletVisibilityStatuses(codes, month), {
      maxAgeMs: DASHBOARD_REUSE_MS,
      shouldCache: (map) => map !== null,
      onValue: (map) => {
        if (cancelled) return;
        if (map === null && hadStatus) return; // a failed background refresh keeps the cached figures
        // null = could not load → no fake "capture pending" tasks; say so instead.
        setVisibilityLoadError(map === null);
        setVisibilityItems(map === null ? [] : buildVisibilityTaskItems(eligible, map, visibilityEnabled));
      },
    })?.catch(() => { if (!cancelled && !hadStatus) { setVisibilityItems([]); setVisibilityLoadError(true); } });
    return () => { cancelled = true; };
  }, [outlets, role]);

  /* ── Target Achievement — THE single owner of the /api/sales/targets fetch (audit Finding 1+2).
       We wait until the tenant features have resolved (featuresLoading=false, which the hook always
       settles) so we KNOW whether this tenant shows the toggle before issuing exactly ONE request:
         • non-toggle tenant (Deoleo/others) → a single NO-PARAM request → byte-identical result.
         • toggle tenant → a single `?outletType=<selected>` request → the default RLP (SSS) view is
           SSS-scoped from the first paint, never the combined all-types totals.
       A per-run `cancelled` guard means a slow earlier response can never clobber the latest
       selection. The scoped result's `trend` also feeds the chart's default series. ── */
  useEffect(() => {
    if (featuresLoading) return;
    let cancelled = false;
    const url = showToggle
      ? `/api/sales/targets?outletType=${encodeURIComponent(outletType)}`
      : '/api/sales/targets';
    swr<{ success?: boolean; data?: unknown } | null>(`${DASH_PREFIX}${url}`, () => fetch(url).then((r) => r.json()).catch(() => null), {
      maxAgeMs: DASHBOARD_REUSE_MS,
      shouldCache: (res) => res?.success === true,
      onValue: (res) => { if (!cancelled && res?.success) setSalesTargets(res.data as SalesTargets); },
    });
    return () => { cancelled = true; };
  }, [featuresLoading, showToggle, outletType]);

  /* ── Trend chart: fetch a filtered series when a KPI/Program is chosen (Bajaj), OR when a
       RLP/BSC outlet type is active (toggle). When neither applies, fall back to salesTargets.trend
       (non-toggle tenants always take this path → unchanged). ── */
  useEffect(() => {
    const ot = showToggle ? outletType : undefined;
    if (!isBajaj && !ot) { setTrendData(null); return; }
    if (trendKpi === '' && trendProgram === '' && !ot) { setTrendData(null); return; }
    let cancelled = false;
    const trendKey = `${DASH_PREFIX}trend:${trendKpi}|${trendProgram}|${ot ?? ''}`;
    const hadTrend = peekCached(trendKey) !== undefined;
    swr(trendKey, () => fetchTargetTrend(trendKpi || undefined, trendProgram || undefined, undefined, ot), {
      maxAgeMs: DASHBOARD_REUSE_MS,
      shouldCache: (r) => r !== null,
      onValue: (r) => { if (!cancelled && (r !== null || !hadTrend)) setTrendData(r); },
    })?.catch(() => { if (!cancelled && !hadTrend) setTrendData(null); });
    return () => { cancelled = true; };
  }, [isBajaj, showToggle, outletType, trendKpi, trendProgram]);

  /* ── Close search dropdown on outside click ── */
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  /* ── Filtered outlets for search dropdown ── */
  const searchResults = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return outlets.filter(o =>
      o.name.toLowerCase().includes(q) || o.mobile.includes(q)
    ).slice(0, 6);
  }, [search, outlets]);

  /* ── Derive task groups from data ── */
  const taskGroups: TaskGroup[] = useMemo(() => {
    if (!taskConfig) return [];

    const groups: TaskGroup[] = [];

    // Role gates
    const isFieldRole = canEnroll(role, slug);
    const approvalStatus =
      role === 'SO'  ? KYCStatus.PENDING_SO_APPROVAL  :
      role === 'ASM' ? KYCStatus.PENDING_ASM_APPROVAL :
      null;
    const approverLabel = role === 'SO' ? 'XSR' : role === 'ASM' ? 'SO' : null;

    // ── Enroll-role tasks (XSR / SO / ASM) ─────────────────────────────────────

    if (isFieldRole) {
      // To-enroll: outlets that exist (master-loaded) but KYC was never started.
      // These were previously matched by NO group (the "Pending KYC" group keys on
      // PENDING = submitted-awaiting-processing, not NOT_STARTED), so a rep with
      // only fresh un-KYC'd outlets saw "no tasks" despite enrollment being the job.
      const notStartedOutlets = outlets.filter((o) => o.kycStatus === KYCStatus.NOT_STARTED);
      if (notStartedOutlets.length > 0) {
        groups.push({
          id: 'kyc_to_do', label: 'KYC to be done',
          icon: <FileCheck className="h-4 w-4 text-emerald-600" />,
          items: notStartedOutlets.map((o) => ({
            id: o.id, title: o.name,
            subtitle: `${o.location} · New enrollment — KYC not started`,
            href: '/sales/kyc/new', priority: 'high' as const,
          })),
          accentBg: 'bg-emerald-50', accentBorder: 'border-emerald-200',
          accentText: 'text-emerald-700', badgeBg: 'bg-emerald-100',
          href: '/sales/kyc?status=NOT_STARTED',
        });
      }

      // Re-KYC
      const rekycOutlets = outlets.filter((o) => o.kycStatus === KYCStatus.RE_KYC_REQUIRED);
      if (rekycOutlets.length > 0) {
        groups.push({
          id: 're_kyc', label: 'Re-KYC Required',
          icon: <RefreshCw className="h-4 w-4 text-purple-600" />,
          items: rekycOutlets.map((o) => ({
            id: o.kycId || o.id, title: o.name, subtitle: 'Re-KYC required',
            // Re-KYC outlets normally have a prior submission (kycId); guard the empty
            // case so the fallback never points at a non-existent submission id (an
            // outlet id) → "KYC not found". Empty → start wizard on this outlet.
            href: kycTaskHrefFor(o),
            priority: 'high' as const,
            ageDays: ageInDays(o.kycSubmittedAt),
          })),
          accentBg: 'bg-purple-50', accentBorder: 'border-purple-200',
          accentText: 'text-purple-700', badgeBg: 'bg-purple-100',
          href: '/sales/kyc?status=RE_KYC_REQUIRED',
        });
      }

      // Pending KYC
      const pendingOutlets = outlets.filter((o) => o.kycStatus === KYCStatus.PENDING);
      if (pendingOutlets.length > 0) {
        groups.push({
          id: 'pending_kyc', label: 'Pending KYC',
          icon: <Clock className="h-4 w-4 text-amber-600" />,
          items: pendingOutlets.map((o) => ({
            id: o.id, title: o.name,
            subtitle: `${o.location} · KYC not yet submitted`,
            // These outlets have NO submission yet (the subtitle says so), so the old
            // `/sales/kyc/${o.id}` linked to a non-existent submission id → "KYC not
            // found". With a real kycId, deep-link to the detail; otherwise open the
            // start wizard pre-selected on this outlet.
            href: kycTaskHrefFor(o),
            priority: 'medium' as const,
            ageDays: ageInDays(o.kycSubmittedAt),
          })),
          accentBg: 'bg-amber-50', accentBorder: 'border-amber-200',
          accentText: 'text-amber-700', badgeBg: 'bg-amber-100',
          href: '/sales/kyc?status=PENDING',
        });
      }
    }

    // ── Approval Required (SO approves XSR; ASM approves SO) ─────────────────

    if (approvalStatus) {
      // From SUBMISSIONS (not outlets) so the count matches the KYC list's "Approval
      // Pending" — including submissions with no linked outlet. href uses the
      // submission id (the detail page reads /api/kyc/:id, a submission id).
      const approvalSubs = kycSubs.filter((s) => s.status === approvalStatus);
      if (approvalSubs.length > 0) {
        groups.push({
          id: 'approval_required', label: 'Approval Required',
          icon: <FileCheck className="h-4 w-4 text-blue-600" />,
          items: approvalSubs.map((s) => ({
            id: s.id, title: s.title,
            subtitle: `KYC submitted by ${approverLabel} — awaiting your approval`,
            href: `/sales/kyc/${s.id}`, priority: 'high' as const,
            ageDays: ageInDays(s.updatedAt),
          })),
          accentBg: 'bg-blue-50', accentBorder: 'border-blue-200',
          accentText: 'text-blue-700', badgeBg: 'bg-blue-100',
          href: '/sales/kyc?status=APPROVAL_REQUIRED',
        });
      }
    }

    // ── More field-only tasks ─────────────────────────────────────────────────

    if (isFieldRole) {
      // Rejected KYC — the rejected family is ASSIGNMENT-scoped work: a rejected outlet
      // REASSIGNED to this rep whose original KYC was filed by ANOTHER rep never appears in
      // the submitter-scoped kycSubs (/api/kyc). So derive from the assignment-scoped
      // `outlets` (/api/sales/outlets), and merge in submitter-scoped submissions that have
      // NO linked outlet (kycSubs can't be derived from outlets), deduped by outletCode with
      // the outlet-derived row winning. Mirrors the KYC list's synth/subs merge.
      const REJECTED_FAMILY = [KYCStatus.REJECTED, KYCStatus.RE_UPLOAD_REQUIRED, KYCStatus.RESUBMISSION_REQUIRED];
      const rejectedOutlets = outlets.filter((o) => REJECTED_FAMILY.includes(o.kycStatus));
      const rejectedOutletCodes = new Set(rejectedOutlets.map((o) => o.outletCode).filter(Boolean));
      const rejectedNoOutletSubs = kycSubs.filter((s) =>
        REJECTED_FAMILY.includes(s.status) && (!s.outletCode || !rejectedOutletCodes.has(s.outletCode)),
      );
      const rejectedItems = [
        ...rejectedOutlets.map((o) => ({
          id: o.kycId || o.id, title: o.name,
          subtitle: 'Resubmission required',
          href: kycTaskHrefFor(o),
          priority: 'high' as const,
          ageDays: ageInDays(o.kycSubmittedAt),
        })),
        ...rejectedNoOutletSubs.map((s) => ({
          id: s.id, title: s.title,
          subtitle: 'Resubmission required',
          href: `/sales/kyc/${s.id}`, priority: 'high' as const,
          ageDays: ageInDays(s.updatedAt),
        })),
      ];
      if (rejectedItems.length > 0) {
        groups.push({
          id: 'rejected_kyc', label: 'Rejected KYC',
          icon: <XCircle className="h-4 w-4 text-red-600" />,
          items: rejectedItems,
          accentBg: 'bg-red-50', accentBorder: 'border-red-200',
          accentText: 'text-red-700', badgeBg: 'bg-red-100',
          href: '/sales/kyc?status=REJECTED',
        });
      }

    }

    // Visibility — outlets whose monthly capture isn't APPROVED yet (shared derivation
    // with the Tasks page). Mode-aware (D8/D14): PHOTO_APPROVAL surfaces to ANY capturer
    // (incl. managers, driven by canCapture) — NOT gated on isFieldRole; AMOUNT_UPLOAD
    // stays field-role only. visibilityItems is empty for a non-capturer either way.
    const showVisibilityGroup = visibilityMode === 'PHOTO_APPROVAL' || canEnroll(role, slug);
    if (showVisibilityGroup && visibilityItems.length > 0) {
      groups.push({
        id: 'visibility', label: 'Visibility',
        icon: <FileCheck className="h-4 w-4 text-blue-600" />,
        items: visibilityItems,
        accentBg: 'bg-blue-50', accentBorder: 'border-blue-200',
        accentText: 'text-blue-700', badgeBg: 'bg-blue-100',
        href: '/sales/visibility',
      });
    }

    // HO Notifications / Reminders (admin-configurable via Settings → Task Configuration)
    // Filter to items whose date window is active right now
    const now = new Date();
    const activeHoItems = taskConfig.customTaskItems.filter((item) => {
      if (item.startsAt && new Date(item.startsAt) > now) return false;
      if (item.endsAt   && new Date(item.endsAt)   < now) return false;
      return true;
    });
    if (activeHoItems.length > 0) {
      groups.push({
        id: 'admin_tasks', label: taskConfig.customTaskLabel,
        icon: <Bell className="h-4 w-4 text-indigo-600" />,
        items: activeHoItems,
        accentBg: 'bg-indigo-50', accentBorder: 'border-indigo-200',
        accentText: 'text-indigo-700', badgeBg: 'bg-indigo-100',
        href: '/sales/tasks',
      });
    }

    return groups;
  }, [outlets, kycSubs, visibilityItems, visibilityMode, taskConfig, role]);

  // Scheme "Activations / Tasks" is visible to EVERY sales role — the backend scopes
  // each person's targets to their own downline reach, so a tagged manager (RSM/ZNM/NSM)
  // sees them too. (The "New Enrollment" KYC button below stays field-only via canEnroll.)
  const schemeCount = schemes.length;
  const totalTasks  = taskGroups.reduce((s, g) => s + g.items.length, 0) + schemeCount;

  // Trend chart series/labels — a Bajaj-filtered trend (trendData) when a KPI/Program is chosen,
  // else the primary/all trend already in salesTargets (non-Bajaj always uses this → unchanged).
  const trendPrimaryKpi = salesTargets?.kpis.find((k) => k.isPrimary) ?? salesTargets?.kpis[0] ?? null;
  const chartTrend = trendData?.trend ?? salesTargets?.trend ?? [];
  const chartName  = trendData?.kpiName ?? trendPrimaryKpi?.name ?? 'Primary KPI';
  const chartUnit  = trendData
    ? (trendData.rollup === 'OUTLET_COUNT' ? 'outlets' : trendData.unit)
    : (trendPrimaryKpi ? kpiUnitLabel(trendPrimaryKpi) : '');
  // The current month's excluded targets/sales for the CHARTED KPI (owner 2026-12-15): from the filtered trend when
  // one is loaded, else the card's own `excluded` entry for its primary KPI (or the first one when nothing counts).
  const cardExcluded = salesTargets?.excluded ?? [];
  const trendExcludedEntry = trendData
    ? (trendData.excluded ? { ...trendData.excluded, unit: trendData.unit, rollup: trendData.rollup } : null)
    : (trendPrimaryKpi ? cardExcluded.find((e) => e.code === trendPrimaryKpi.code) ?? null : cardExcluded[0] ?? null);
  const trendExcludedNote = trendExcludedEntry
    ? excludedNote(trendExcludedEntry, { unit: trendExcludedEntry.unit, rollup: trendExcludedEntry.rollup })
    : null;
  const trendNothingCounted = trendData ? trendData.outletCount === 0 : (salesTargets?.outletCount ?? 0) === 0;

  /* ── Card fragments (extracted so the toggle can reorder them without duplicating JSX) ──
     NON-toggle tenants render them in today's exact order (Target → Visibility → My Outlets →
     Trend) so the layout stays byte-identical; the toggle branch moves My Outlets above the
     toggle and inserts the comparison card. ── */

  // Visibility summary stays Bajaj-scoped (isBajaj, unchanged). With the toggle shown it is RLP-only
  // (N/A for BSC); without the toggle the `!showToggle` short-circuit keeps today's exact condition.
  const showVisibility =
    isBajaj && !!visibilitySummary && visibilitySummary.total > 0 && (!showToggle || outletType === 'SSS');

  const myOutletsCard = (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <CardTitle className="flex items-center gap-2">
            <MapPin className="h-4 w-4 text-[var(--brand-primary)]" /> My Outlets
          </CardTitle>
          <Link href="/sales/outlets" className="text-xs font-semibold text-[var(--brand-primary)] hover:underline flex items-center gap-0.5">
            {outlets.length} outlets <ChevronRight className="h-3.5 w-3.5" />
          </Link>
        </div>

        {/* Search with live dropdown */}
        <div ref={searchRef} className="relative mt-2">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => { setSearch(e.target.value); setSearchOpen(true); }}
            onFocus={() => { if (search.trim()) setSearchOpen(true); }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { setSearchOpen(false); setSearch(''); }
              if (e.key === 'Enter' && search.trim()) {
                setSearchOpen(false);
                if (searchResults.length === 1) {
                  const only = searchResults[0];
                  // No submission yet → start wizard (else the empty kycId yields a
                  // dead /sales/kyc/ → "KYC not found").
                  router.push(kycTaskHrefFor(only));
                } else {
                  router.push(`/sales/outlets?q=${encodeURIComponent(search.trim())}`);
                }
              }
            }}
            placeholder="Search outlets by name or mobile…"
            className="w-full pl-9 pr-3 py-2 text-sm border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 focus:border-[var(--brand-primary)] bg-white"
            autoComplete="off"
          />

          {/* Dropdown */}
          {searchOpen && searchResults.length > 0 && (
            <div className="absolute left-0 right-0 top-full mt-1 bg-white rounded-xl border border-gray-200 shadow-lg z-50 overflow-hidden">
              {searchResults.map((o) => (
                <button
                  key={o.id}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setSearchOpen(false);
                    setSearch('');
                    // No submission yet → start wizard (else empty kycId → dead route).
                    router.push(kycTaskHrefFor(o));
                  }}
                  className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-gray-50 text-left transition-colors border-b border-gray-50 last:border-0"
                >
                  <div className="w-8 h-8 rounded-full bg-[var(--brand-primary)]/10 flex items-center justify-center shrink-0">
                    <span className="text-[11px] font-bold text-[var(--brand-primary)]">
                      {o.name.split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase()}
                    </span>
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold text-gray-900 truncate">{o.name}</p>
                    <p className="text-[11px] text-gray-400 truncate">{o.location} · {o.mobile}</p>
                  </div>
                  <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full shrink-0 bg-gray-100 text-gray-500">
                    {outletTypeLabels.label(o.type, o.type === 'SUB_STOCKIST' ? 'SS' : o.type === 'WHOLESALER' ? 'WS' : 'RT')}
                  </span>
                </button>
              ))}
              {/* View all results link */}
              <button
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setSearchOpen(false);
                  router.push(`/sales/outlets?q=${encodeURIComponent(search.trim())}`);
                }}
                className="w-full flex items-center justify-between px-3 py-2 text-xs font-semibold text-[var(--brand-primary)] hover:bg-[var(--brand-primary)]/5 transition-colors border-t border-gray-100"
              >
                <span>See all results for "{search}"</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* No results */}
          {searchOpen && search.trim() && searchResults.length === 0 && (
            <div className="absolute left-0 right-0 top-full mt-1 bg-white rounded-xl border border-gray-200 shadow-lg z-50 px-4 py-3 text-sm text-gray-400 text-center">
              No outlets found for "{search}"
            </div>
          )}
        </div>
      </CardHeader>
    </Card>
  );

  // Bajaj managers (SO+) get the text Trend Comparison card INSTEAD of this graph — but that card
  // only renders in the RLP/BSC-toggle branch (showToggle = rlpBscView). So we hide the graph ONLY
  // when that replacement actually renders; otherwise (rlpBscView OFF, incl. the /me-error default)
  // we KEEP the graph rather than leave a blank gap. A Bajaj rep and every non-Bajaj tenant: unchanged.
  const trendCard = salesTargets && !(isBajaj && hasTeamView(role) && showToggle) && (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <TrendingUp className="h-4 w-4 text-[var(--brand-primary)]" /> Target vs. Achievement
          </CardTitle>
          <div className="flex items-center gap-2 text-[10px] text-gray-400">
            <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-gray-200" /> Target</span>
            <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-[var(--brand-primary)]" /> Achieved</span>
          </div>
        </div>

        {/* Population (owner 2026-12-15): the SAME outlets as the Target Achievement card and My Team. */}
        <p className="text-[11px] text-gray-400 mt-1" data-testid="trend-population" title={SALES_TARGET_POPULATION_TREND_NOTE}>
          {SALES_TARGET_POPULATION} · {SALES_TARGET_POPULATION_TREND_NOTE}
        </p>

        {/* KPI + Program filters — Bajaj only (other tenants keep the primary/all trend). */}
        {isBajaj && (
          <div className="flex flex-wrap items-center gap-2 mt-2">
            <div className="relative shrink-0">
              <select
                value={trendKpi}
                onChange={(e) => setTrendKpi(e.target.value)}
                className={`appearance-none text-[11px] font-semibold border rounded-full pl-2.5 pr-6 py-1 bg-white focus:outline-none transition-colors cursor-pointer ${trendKpi !== '' ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]' : 'border-gray-200 text-gray-600 focus:border-[var(--brand-primary)]'}`}
              >
                <option value="">Primary KPI</option>
                {salesTargets.kpis.map((k) => <option key={k.code} value={k.code}>{k.name}</option>)}
              </select>
              <svg className={`pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-2.5 w-2.5 ${trendKpi !== '' ? 'text-[var(--brand-primary)]' : 'text-gray-400'}`} viewBox="0 0 10 6" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
            </div>
            {(getGifsySettings().outletPrograms ?? []).length > 0 && (
              <div className="relative shrink-0">
                <select
                  value={trendProgram}
                  onChange={(e) => setTrendProgram(e.target.value)}
                  className={`appearance-none text-[11px] font-semibold border rounded-full pl-2.5 pr-6 py-1 bg-white focus:outline-none transition-colors cursor-pointer ${trendProgram !== '' ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]' : 'border-gray-200 text-gray-600 focus:border-[var(--brand-primary)]'}`}
                >
                  <option value="">All programs</option>
                  {(getGifsySettings().outletPrograms ?? []).map((p) => <option key={p} value={p}>{p}</option>)}
                </select>
                <svg className={`pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-2.5 w-2.5 ${trendProgram !== '' ? 'text-[var(--brand-primary)]' : 'text-gray-400'}`} viewBox="0 0 10 6" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
              </div>
            )}
          </div>
        )}

        <p className="text-xs text-gray-400 mt-1">
          Last 6 months · {chartName}
        </p>
      </CardHeader>
      <CardContent className="px-2 pb-3">
        {/* Nothing counted but targets/sales on excluded outlets → explain instead of an empty chart. */}
        {trendNothingCounted && trendExcludedNote ? (
          <p className="text-xs text-gray-500 px-2 py-4" data-testid="trend-all-excluded">
            Nothing to chart yet — no {SALES_TARGET_POPULATION} carry this KPI.
          </p>
        ) : (
          <TargetTrendChart trend={chartTrend} unit={chartUnit} />
        )}
        {trendExcludedNote && (
          <p className="text-[10px] text-amber-700 leading-tight px-2 mt-1" data-testid="trend-excluded">This month · {trendExcludedNote}</p>
        )}
      </CardContent>
    </Card>
  );

  return (
    <div className="space-y-5 fade-in">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-gray-900">Dashboard</h1>
          <p className="text-sm text-gray-500">Your daily task overview</p>
        </div>
        {canEnroll(role, slug) && (
          <Link href="/sales/kyc/new">
            <Button variant="primary" size="sm">
              <Plus className="h-4 w-4" /> New Enrollment
            </Button>
          </Link>
        )}
      </div>

      {loading ? (
        <div className="flex items-center justify-center min-h-48">
          <Spinner size="lg" />
        </div>
      ) : (
        <>
          {/* ── Sales Banners Strip ── */}
          {salesBanners.length > 0 && (
            <div className="space-y-2">
              {salesBanners.map((banner) => (
                <div
                  key={banner.id}
                  className="rounded-2xl p-4 text-white"
                  style={getBgStyle(banner.bgColor) as React.CSSProperties}
                >
                  {banner.title && (
                    <p className="text-sm font-bold leading-snug">{banner.title}</p>
                  )}
                  {banner.body && (
                    <p className="text-xs text-white/80 mt-1 leading-relaxed">{banner.body}</p>
                  )}
                  {banner.ctaLabel && safeCtaUrl(banner.ctaUrl) && (
                    <a
                      href={safeCtaUrl(banner.ctaUrl)!}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-block mt-2.5 px-3 py-1 bg-white/20 rounded-lg text-xs font-semibold"
                    >
                      {banner.ctaLabel}
                    </a>
                  )}
                  {banner.ctaLabel && !safeCtaUrl(banner.ctaUrl) && (
                    // Not an http(s) link (or none) → the label as plain text, never an <a href>.
                    <span className="inline-block mt-2.5 px-3 py-1 bg-white/20 rounded-lg text-xs font-semibold">{banner.ctaLabel}</span>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* ── Tasks Summary Card ── */}
          <Card className="border-[var(--brand-primary)]/20">
            <CardHeader className="pb-2">
              <div className="flex items-center justify-between">
                <CardTitle className="flex items-center gap-2">
                  <ListTodo className="h-4 w-4 text-[var(--brand-primary)]" /> Tasks
                  {totalTasks > 0 && (
                    <span className="text-[11px] font-bold bg-[var(--brand-primary)] text-white px-1.5 py-0.5 rounded-full">
                      {totalTasks}
                    </span>
                  )}
                </CardTitle>
                <Link href="/sales/tasks" className="flex items-center gap-1 text-xs font-semibold text-[var(--brand-primary)] hover:underline">
                  View all <ChevronRight className="h-3.5 w-3.5" />
                </Link>
              </div>
            </CardHeader>
            <CardContent className="pt-0 pb-1">
              {coreErrors.length > 0 && (
                <div role="alert" data-testid="dashboard-core-error" className="mb-2 flex items-center justify-between gap-2 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                  <span>
                    Couldn&apos;t load {coreErrors.map((e) => CORE_PART_LABEL[e] ?? e).join(', ')} — task counts may be incomplete.
                  </span>
                  <button type="button" onClick={() => setCoreRetry((n) => n + 1)} className="shrink-0 font-semibold underline">
                    Retry
                  </button>
                </div>
              )}
              {visibilityLoadError && (
                <p role="alert" data-testid="visibility-status-error" className="mb-2 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                  Visibility tasks: {VISIBILITY_STATUS_LOAD_ERROR}
                </p>
              )}
              {taskGroups.length === 0 && schemeCount === 0 ? (
                <div className="flex items-center gap-2 py-2">
                  <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  <p className="text-xs text-gray-500">No pending tasks right now</p>
                </div>
              ) : (
                <div className="divide-y divide-gray-50 -mx-1">
                  {taskGroups.map((group) => {
                    const oldestAge = group.items.reduce((max, i) => Math.max(max, i.ageDays ?? 0), 0);
                    return (
                      <Link
                        key={group.id}
                        href={group.href}
                        className="flex items-center gap-3 px-1 py-2.5 hover:bg-gray-50 active:bg-gray-100 rounded-lg transition-colors"
                      >
                        <div className="shrink-0">{group.icon}</div>
                        <p className="text-sm text-gray-700 flex-1">{group.label}</p>
                        {oldestAge > 0 && (
                          <span className={`text-[11px] font-semibold shrink-0 ${oldestAge >= 7 ? 'text-red-500' : 'text-gray-400'}`}>
                            {oldestAge}d
                          </span>
                        )}
                        <span className={`text-[11px] font-bold px-1.5 py-0.5 rounded-full ${group.badgeBg} ${group.accentText}`}>
                          {group.items.length}
                        </span>
                        <ChevronRight className="h-3.5 w-3.5 text-gray-300 shrink-0" />
                      </Link>
                    );
                  })}
                  {/* Scheme Enrollment — visible to every sales role (backend scopes to downline) */}
                  {schemeCount > 0 && (
                    <Link
                      href="/sales/tasks"
                      className="flex items-center gap-3 px-1 py-2.5 hover:bg-gray-50 active:bg-gray-100 rounded-lg transition-colors"
                    >
                      <Tag className="h-4 w-4 text-emerald-600 shrink-0" />
                      <p className="text-sm text-gray-700 flex-1">Activations / Tasks</p>
                      <span className="text-[11px] font-bold px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700">
                        {schemeCount}
                      </span>
                      <ChevronRight className="h-3.5 w-3.5 text-gray-300 shrink-0" />
                    </Link>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          {showToggle ? (
            /* ── Bajaj (RLP/BSC toggle shown) — My Outlets moves above the toggle, then the
                 toggle-driven Target Achievement + comparison + (RLP-only) Visibility + trend. ── */
            <>
              {myOutletsCard}

              {/* RLP / BSC segmented control — labels come from the outlet-type overrides. */}
              <div
                className="flex items-center gap-1 p-1 bg-gray-100 rounded-xl"
                role="tablist"
                aria-label="Outlet type"
                data-testid="rlp-bsc-toggle"
              >
                {([
                  { code: 'SSS' as const, fallback: 'RLP' },
                  { code: 'WHOLESALER' as const, fallback: 'BSC' },
                ]).map(({ code, fallback }) => {
                  const active = outletType === code;
                  return (
                    <button
                      key={code}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setOutletType(code)}
                      className={`flex-1 text-xs font-semibold py-2 rounded-lg transition-colors ${active ? 'bg-white text-[var(--brand-primary)] shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                    >
                      {outletTypeLabels.label(code, fallback)}
                    </button>
                  );
                })}
              </div>

              {salesTargets && <TargetSummaryCard targets={salesTargets} role={role} />}

              {/* Trade comparison — SO-and-above only (hasTeamView); directly below Target Achievement. */}
              {hasTeamView(role) && <TradeComparisonCard outletType={outletType} />}

              {/* Visibility — RLP only (N/A for BSC). */}
              {showVisibility && visibilitySummary && <VisibilitySummaryCard counts={visibilitySummary} />}

              {trendCard}
            </>
          ) : (
            /* ── Deoleo / every other tenant — today's exact order, byte-identical. ── */
            <>
              {/* ── Target Achievement (real /api/sales/targets) ── */}
              {salesTargets && (
                <TargetSummaryCard targets={salesTargets} role={role} />
              )}

              {/* ── Visibility summary — 5-status, current month (Bajaj only) ── */}
              {showVisibility && visibilitySummary && (
                <VisibilitySummaryCard counts={visibilitySummary} />
              )}

              {/* ── My Outlets ── */}
              {myOutletsCard}

              {/* ── Target vs Achievement — 6-month trend (KPI + Program filterable for Bajaj) ── */}
              {trendCard}
            </>
          )}
        </>
      )}
    </div>
  );
}
