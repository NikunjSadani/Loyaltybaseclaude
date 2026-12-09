'use client';

import React, { useState, useMemo, useEffect, useCallback } from 'react';
import {
  Users,
  Clock,
  Eye,
  TrendingUp,
  CheckCircle2,
  AlertCircle,
  Banknote,
  Loader2,
} from 'lucide-react';
import { authHeader } from '@/lib/api-client';
import {
  useDashboardProgram, withProgramParam, isTenantWideMetric, MIN_PROGRAMS_FOR_FILTER,
} from '@/lib/dashboard-program';
import { ProgramFilter, TenantWideNote } from '@/components/admin/dashboard/ProgramFilter';
import { liabilitySplitNote } from '@/lib/wallet-negative';
import {
  BillingProgressCard, BillingScopeFilters, EMPTY_BILLING_FILTER_OPTIONS, type BillingFilterOptions,
} from '@/components/admin/dashboard/BillingProgressCard';
import { monthLabel } from '@/lib/visibility-report';
import {
  ALL_TIME, dashboardMonthLabel, useDashboardMonth, withMonthParam,
} from '@/lib/dashboard-month';
import { MonthPicker, MonthlyCardNote, SnapshotTag } from '@/components/admin/dashboard/MonthPicker';
import { SameStoreGrowthSection } from '@/components/admin/dashboard/SameStoreGrowthSection';
import { KYC_SCOPE_LABEL, kycScopeNoteText } from '@/lib/overview-kyc-scope';

/* ─── KPI card data ──────────────────────────────────────────────────────────── */

// KPI card chrome (label/icon/colors). Values come from the live /admin/dashboard/kpis endpoint;
// no mock bases (the old 4821/214/… were fabricated, #40/#47). "Fund Available Balance" was dropped —
// the payout fund is GIFSY-only (Q1), not a tenant KPI. MoM/YoY trend deltas need time-series we don't
// aggregate yet, so they're omitted here rather than faked (analytics deferred to P8).
// Dashboard month (owner 2026-12-02): all four tiles are "right now" snapshots → ONE SnapshotTag on the strip
// heading (owner 2026-12-04 compact strip) whatever month is picked; the month only drives the Payout Summary
// (Completed / Failed), the visibility sub-lines and the billing card.
// Page order (owner 2026-12-04, + same-store 2026-12-05): filter bar → Monthly billing progress → Same-store growth →
// Key metrics → Payout summary.
interface KpiMeta {
  /** Response key — also the `notProgramScoped` key for the "Tenant-wide" note. */
  key:   'activePartners' | 'pendingKyc' | 'pendingVisibility' | 'totalRedeemablePoints';
  label: string;
  icon:  React.ElementType;
  color: string;
  border: string;
}

const KPI_META: KpiMeta[] = [
  { key: 'activePartners',        label: 'Total Active Partners',        icon: Users,      color: 'bg-blue-50 text-blue-600',     border: 'border-blue-100'   },
  { key: 'pendingKyc',            label: 'Pending KYC',                  icon: Clock,      color: 'bg-amber-50 text-amber-600',   border: 'border-amber-100'  },
  { key: 'pendingVisibility',     label: 'Pending Visibility Approvals', icon: Eye,        color: 'bg-purple-50 text-purple-600', border: 'border-purple-100' },
  { key: 'totalRedeemablePoints', label: 'Total Points Liability',       icon: TrendingUp, color: 'bg-red-50 text-red-600',       border: 'border-red-100'    },
];

/* ─── Payout summary chrome ──────────────────────────────────────────────────── */
// Counts/amounts are overlaid from the live KPI endpoint. The chrome below is label/icon/colour only — never a
// fabricated count. Completed / Failed = payouts RAISED in the dashboard month (payoutSummary); Pending = TODAY's
// queue (pendingPayouts — a snapshot, tagged so).
interface PayoutTile {
  key: 'completed' | 'pending' | 'failed';
  label: string;
  /** null until the endpoint responds (or after it failed) — shown as "—", never a fabricated 0. */
  count: number | null;
  amount: string;
  icon: React.ElementType;
  color: string;
  bg: string;
  border: string;
  snapshot: boolean;
}

const payoutSummary: PayoutTile[] = [
  { key: 'completed', label: 'Completed', count: null, amount: '—', icon: CheckCircle2, color: 'text-emerald-600', bg: 'bg-emerald-50', border: 'border-emerald-200', snapshot: false },
  { key: 'pending',   label: 'Pending',   count: null, amount: '—', icon: Clock,        color: 'text-amber-600',   bg: 'bg-amber-50',   border: 'border-amber-200',   snapshot: true  },
  { key: 'failed',    label: 'Failed',    count: null, amount: '—', icon: AlertCircle,  color: 'text-red-500',     bg: 'bg-red-50',     border: 'border-red-200',     snapshot: false },
];

/** PayoutStatus values per tile (api prisma enum PayoutStatus). Completed = SUCCESS — the old 'PAID' / 'COMPLETED'
 *  keys are not PayoutStatus values, so the tile always read 0 before (fixed 2026-12-02). */
const COMPLETED_STATUSES = ['SUCCESS'];
const FAILED_STATUSES = ['FAILED', 'REVERSED'];
const PENDING_STATUSES = ['PENDING', 'INITIATED', 'PROCESSING'];

/* ─── API types ──────────────────────────────────────────────────────────────── */

interface ApiKpiData {
  activePartners:        number;
  pendingKyc:            number;
  pendingVisibility:     number;
  /**
   * PHOTO_APPROVAL tenants with visibility ON (else null / absent). pendingVisibility = EVERY capture still waiting
   * for review, any month (Gifsy's whole queue). This block: the dashboard month (the CURRENT month under All time —
   * `month` says which) and its share of that queue, the part from earlier months, what waits on reps (open windows
   * only) and the re-takes left when the window closed ("Not approved — window closed").
   */
  visibility?: {
    month: string;
    waiting: number;
    waitingAllMonths?: number;
    waitingEarlierMonths?: number;
    needsRetake: number;
    rejected?: number;
    waitingOnReps?: number;
    closedNotApproved?: number;
  } | null;
  totalRedeemablePoints: number;
  /** Owner D1/D2 (2026-11-19): Σ |negative balances| + how many wallets — reported apart from the liability. */
  totalOwedPoints?:      number;
  owedWallets?:          number;
  /** Payouts RAISED in the dashboard month (every payout under All time), by PayoutStatus. */
  payoutSummary:         Record<string, { count: number; amountPaise: number }>;
  /** Snapshot: today's pending queue (PENDING / INITIATED / PROCESSING, any month). Older API: absent. */
  pendingPayouts?:       { count: number; amountPaise: number };
  /** The applied dashboard month + the current IST month. Older API: absent. */
  monthFilter?:          { month: string; currentMonth: string };
  /** Real distinct Outlet.programName values (dropdown source). Older API: absent → []. */
  availablePrograms?:    string[];
  /** Metric keys that stay tenant-wide when a program is selected. Older API: absent → []. */
  notProgramScoped?:     string[];
  /** 'APPROVED' = every figure counts approved-KYC owners / outlets only (owner 2026-12-09). Older API: absent. */
  kycScope?:             'APPROVED' | 'ALL';
  /** Metric keys NOT limited to approved-KYC outlets (Pending KYC — the not-yet-approved queue itself). */
  notKycScoped?:         string[];
  /** Live outlets (in the program) whose KYC is not approved — left out of the approved-only figures. */
  kycNotApprovedOutlets?: number;
}

/* ─── Page ───────────────────────────────────────────────────────────────────── */

export default function DashboardPage() {
  // Live KPIs from the API — the only source for the cards. No mock fallback (was 4821/214/…).
  const [liveKpis, setLiveKpis] = useState<ApiKpiData | null>(null);
  const [kpiLoading, setKpiLoading] = useState(true);
  const [kpiError, setKpiError] = useState<string | null>(null);
  // Shared dashboard program ('' = All programs → the request is byte-identical to before).
  const programState = useDashboardProgram();
  const { program, ready: programReady, setProgram, reconcile } = programState;
  // Last-known program list — kept across a failed refetch so the person can still switch back.
  const [programOptions, setProgramOptions] = useState<string[]>([]);
  // The ONE page month (URL ?month= / session / default the current IST month) — replaces the per-card pickers.
  const monthState = useDashboardMonth();
  const { month, ready: monthReady, setMonth } = monthState;
  // The month the numbers ON SCREEN were fetched for — a refetch for a new month never relabels the old numbers.
  const [kpiMonth, setKpiMonth] = useState<string>(month);

  useEffect(() => {
    if (!programReady || !monthReady) return;
    let cancelled = false;
    let dropped = false; // response discarded because its program isn't usable → a fresh fetch follows
    setKpiLoading(true);
    setKpiError(null);
    const url = withMonthParam(withProgramParam('/api/admin/dashboard/kpis', program), month);
    fetch(url, { headers: { ...authHeader() } })
      .then(async (r) => {
        if (!r.ok) throw new Error(`Request failed (${r.status})`);
        return r.json();
      })
      .then((json) => {
        if (cancelled) return;
        if (!json?.success || !json.data) throw new Error('No data was returned by the server.');
        const data = json.data as ApiKpiData;
        const available = Array.isArray(data.availablePrograms) ? data.availablePrograms : [];
        setProgramOptions(available);
        if (!reconcile(program, available)) { dropped = true; return; }
        setLiveKpis(data);
        setKpiMonth(data.monthFilter?.month ?? month);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Never leave another program's / month's numbers on screen under the new selection.
        setLiveKpis(null);
        setKpiError(err instanceof Error && err.message ? err.message : 'Failed to load key metrics.');
      })
      .finally(() => { if (!cancelled && !dropped) setKpiLoading(false); });
    return () => { cancelled = true; };
  }, [program, programReady, reconcile, month, monthReady]);

  const kpiRefetching = kpiLoading && !!liveKpis;
  const tenantWide = (key: string) => isTenantWideMetric(program, liveKpis?.notProgramScoped, key);
  // A program that is ACTIVE keeps the filter on screen even if /kpis failed (never a hidden filter).
  const showProgramUi = programOptions.length >= MIN_PROGRAMS_FOR_FILTER || !!programState.droppedProgram || !!program;
  // The period the Payout Summary covers: the numbers' own month once loaded, else the picked one.
  const payoutPeriod = dashboardMonthLabel(liveKpis ? kpiMonth : month);

  // Build the cards from real data; '—' until the endpoint responds (never a fabricated number).
  const displayedKpiCards = useMemo(() => {
    const fmt = (n: number) => n.toLocaleString('en-IN');
    return KPI_META.map((meta, i) => {
      let value = '—';
      if (liveKpis) {
        if (i === 0) value = fmt(liveKpis.activePartners);
        else if (i === 1) value = fmt(liveKpis.pendingKyc);
        else if (i === 2) value = fmt(liveKpis.pendingVisibility);
        else if (i === 3) value = `₹${(liveKpis.totalRedeemablePoints / 10_000_000).toFixed(2)} Cr`;
      }
      return { ...meta, value };
    });
  }, [liveKpis]);

  // Overlay real payout counts/amounts (groups by raw PayoutStatus).
  const displayedPayoutSummary = useMemo(() => {
    if (!liveKpis?.payoutSummary) return payoutSummary;
    const ps = liveKpis.payoutSummary;
    const sum = (keys: string[], field: 'count' | 'amountPaise') =>
      keys.reduce((acc, k) => acc + (ps[k]?.[field] ?? 0), 0);
    const fmtL = (p: number) => `₹${(p / 10_000_000).toFixed(1)}L`;
    // Pending = today's queue (snapshot). An older API without pendingPayouts had an all-time payoutSummary, whose
    // pending statuses are exactly today's queue.
    const pending = liveKpis.pendingPayouts ?? {
      count: sum(PENDING_STATUSES, 'count'),
      amountPaise: sum(PENDING_STATUSES, 'amountPaise'),
    };
    return [
      { ...payoutSummary[0], count: sum(COMPLETED_STATUSES, 'count'), amount: fmtL(sum(COMPLETED_STATUSES, 'amountPaise')) },
      { ...payoutSummary[1], count: pending.count,                    amount: fmtL(pending.amountPaise)                     },
      { ...payoutSummary[2], count: sum(FAILED_STATUSES, 'count'),    amount: fmtL(sum(FAILED_STATUSES, 'amountPaise'))    },
    ];
  }, [liveKpis]);

  // Outlet type / Manager: filter ONLY the Monthly billing progress card (owner 2026-12-04, option A) and the
  // Same-store growth section (owner 2026-12-05) — the state lives here so the ONE filter bar can hold them; the
  // billing card reports its option lists back.
  const [outletType, setOutletType] = useState('');
  const [managerId, setManagerId] = useState('');
  const [billingFilterOptions, setBillingFilterOptions] = useState<BillingFilterOptions>(EMPTY_BILLING_FILTER_OPTIONS);
  const onBillingFilterOptions = useCallback((opts: BillingFilterOptions) => {
    setBillingFilterOptions(opts);
    // No lists (the card is hidden — the tenant has no enabled KPI): drop any selection, so no scope note is left
    // pointing at a filter that is no longer on screen.
    if (opts.outletTypes.length === 0 && opts.managers.length === 0) {
      setOutletType('');
      setManagerId('');
    }
  }, []);
  const billingScoped = !!(outletType || managerId);
  // Audit 2026-12-04: the tiles DO follow the Program filter — say so instead of "Whole client" when one is set.
  const scopeNoteText = program
    ? `All outlet types and managers in ${program} — the Outlet type / Manager filters apply to Monthly billing progress and Same-store growth only`
    : 'Whole client — the Outlet type / Manager filters apply to Monthly billing progress and Same-store growth only';
  const selectedManagerName = managerId
    ? billingFilterOptions.managers.find((m) => m.id === managerId)?.name ?? null
    : null;

  return (
    <div className="space-y-5 fade-in">

      {/* ── ONE filter bar: Program · Month · Outlet type · Manager ──────────── */}
      <div
        className="bg-white rounded-xl border border-gray-200 px-4 py-3 flex flex-wrap items-start gap-x-4 gap-y-2 min-w-0"
        data-testid="overview-filter-bar"
        role="group"
        aria-label="Dashboard filters"
      >
        {showProgramUi && (
          <ProgramFilter
            id="overview-program-filter"
            testId="overview-program-filter"
            programs={programOptions}
            value={program}
            onChange={setProgram}
            droppedProgram={programState.droppedProgram}
            onDismissDropped={programState.dismissDropped}
          />
        )}
        <MonthPicker
          id="overview-month-filter"
          testId="overview-month-filter"
          value={month}
          onChange={setMonth}
          droppedMonth={monthState.droppedMonth}
          onDismissDropped={monthState.dismissDropped}
        />
        <BillingScopeFilters
          options={billingFilterOptions}
          outletType={outletType}
          managerId={managerId}
          onOutletTypeChange={setOutletType}
          onManagerChange={setManagerId}
        />
      </div>

      {/* ── Monthly billing progress (real — /admin/dashboard/billing-progress) ── */}
      <BillingProgressCard
        programState={programState}
        month={month}
        monthReady={monthReady}
        outletType={outletType}
        managerId={managerId}
        onFilterOptions={onBillingFilterOptions}
      />

      {/* ── Same-store growth (real — /admin/dashboard/same-store-growth; follows ALL page filters) ── */}
      <SameStoreGrowthSection
        program={program}
        programReady={programReady}
        month={month}
        monthReady={monthReady}
        outletType={outletType}
        managerId={managerId}
        managerName={selectedManagerName}
      />

      {/* ── Key metrics — compact strip (real — /admin/dashboard/kpis, #47) ──── */}
      <div className="space-y-2" data-testid="overview-kpis">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Key metrics</p>
          {/* Every tile's BIG number is today's figure — whatever month is picked (never a silent pass-through). */}
          <SnapshotTag testId="snapshot-tag-kpis" />
          {kpiRefetching && (
            <span className="flex items-center gap-1 text-[11px] text-gray-400" data-testid="overview-refetching">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Updating…
            </span>
          )}
        </div>
        {billingScoped && (
          <p className="text-[11px] text-amber-700" data-testid="kpis-filter-scope-note">{scopeNoteText}</p>
        )}
        {liveKpis?.kycScope === 'APPROVED' && (
          <p className="text-[11px] text-amber-700" data-testid="kpis-kyc-note">
            {kycScopeNoteText(liveKpis.kycNotApprovedOutlets)} · Pending KYC shows every pending submission.
          </p>
        )}

        {kpiError && (
          <div
            role="alert"
            data-testid="overview-kpis-error"
            className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
          >
            <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
            <span>Couldn&apos;t load key metrics — {kpiError} Please refresh or try again later.</span>
          </div>
        )}

        <div
          className={`grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3 transition-opacity ${kpiRefetching ? 'opacity-60' : ''}`}
          aria-busy={kpiRefetching || undefined}
        >
          {displayedKpiCards.map((card) => {
            const Icon = card.icon;
            const vis = card.key === 'pendingVisibility' ? liveKpis?.visibility ?? null : null;
            return (
              <div
                key={card.label}
                data-testid={`kpi-tile-${card.key}`}
                className={`bg-white rounded-xl border ${card.border} p-3 flex items-start gap-3 min-w-0`}
              >
                <div className={`p-1.5 rounded-lg shrink-0 ${card.color}`}>
                  <Icon className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <p className="text-xl font-bold text-gray-900 leading-tight">{card.value}</p>
                  <p className="text-xs text-gray-500 mt-0.5">{card.label}</p>
                  {vis && (
                    // The month split below DOES follow the month — set apart under its own month heading so the
                    // "as of today" tag above reads as belonging to the big number only.
                    <div className="mt-2 pt-2 border-t border-gray-100 space-y-1" data-testid="kpi-visibility-month">
                      <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-400" data-testid="kpi-visibility-month-heading">
                        {monthLabel(vis.month)} split
                      </p>
                      <p className="text-[11px] text-gray-600" data-testid="kpi-visibility-waiting">
                        Waiting for review, all months
                        {(vis.waitingEarlierMonths ?? 0) > 0
                          ? ` · ${vis.waitingEarlierMonths!.toLocaleString('en-IN')} from earlier months`
                          : ''}
                        {` · ${vis.waiting.toLocaleString('en-IN')} from ${monthLabel(vis.month)}`}
                      </p>
                      <p className="text-[11px] text-orange-700" data-testid="kpi-visibility-retake">
                        Waiting on reps (window still open), {monthLabel(vis.month)}:{' '}
                        {(vis.waitingOnReps ?? vis.needsRetake).toLocaleString('en-IN')}
                      </p>
                      {(vis.closedNotApproved ?? 0) > 0 && (
                        <p className="text-[11px] text-red-700" data-testid="kpi-visibility-closed">
                          Not approved — window closed, {monthLabel(vis.month)}: {vis.closedNotApproved!.toLocaleString('en-IN')}
                        </p>
                      )}
                      {/* The month split is monthly: under All time it shows the current month and says so. */}
                      {kpiMonth === ALL_TIME && (
                        <MonthlyCardNote month={vis.month} testId="kpi-visibility-monthly-note" />
                      )}
                    </div>
                  )}
                  {tenantWide(card.key) && <TenantWideNote className="mt-1" />}
                  {liveKpis?.kycScope === 'APPROVED' && (
                    (liveKpis.notKycScoped ?? []).includes(card.key) ? (
                      <p className="text-[11px] text-gray-500 mt-1" data-testid={`kpi-not-kyc-scoped-${card.key}`}>
                        Every pending submission — not limited to approved outlets
                      </p>
                    ) : (
                      <p className="text-[11px] text-amber-700 mt-1" data-testid={`kpi-kyc-scoped-${card.key}`}>{KYC_SCOPE_LABEL}</p>
                    )
                  )}
                  {card.key === 'totalRedeemablePoints' && liveKpis && liabilitySplitNote(liveKpis.totalOwedPoints, liveKpis.owedWallets) && (
                    <p data-testid="kpi-liability-split" className="text-[11px] text-amber-700 mt-1">
                      {liabilitySplitNote(liveKpis.totalOwedPoints, liveKpis.owedWallets)}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* ── Payout Summary (real — overlaid from the KPI endpoint) ────────────── */}
      <div
        className={`bg-white rounded-xl border border-gray-200 px-5 py-4 transition-opacity ${kpiRefetching ? 'opacity-60' : ''}`}
        data-testid="payout-summary"
      >
        <div className="flex items-start justify-between gap-2 mb-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <Banknote className="w-4 h-4 text-gray-400" />
              <h3 className="text-sm font-semibold text-gray-800" data-testid="payout-summary-title">
                Payout Summary · {payoutPeriod}
              </h3>
              {tenantWide('payoutSummary') && <TenantWideNote className="ml-1" />}
            </div>
            <p className="text-[11px] text-gray-500 mt-0.5" data-testid="payout-summary-subtitle">
              Completed and failed = payouts raised {payoutPeriod === 'All time' ? 'at any time' : `in ${payoutPeriod}`} · pending = today&apos;s queue
            </p>
            {billingScoped && (
              <p className="text-[11px] text-amber-700 mt-0.5" data-testid="payout-filter-scope-note">{scopeNoteText}</p>
            )}
            {liveKpis?.kycScope === 'APPROVED' && (
              <p className="text-[11px] text-amber-700 mt-0.5" data-testid="payout-kyc-note">{KYC_SCOPE_LABEL} (owners whose KYC is currently approved)</p>
            )}
          </div>
          <a href="/admin/payouts" className="text-xs text-[var(--brand-primary)] hover:text-[var(--brand-primary-dark)] font-medium shrink-0">
            Manage →
          </a>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {displayedPayoutSummary.map((p) => {
            const Icon = p.icon;
            return (
              <div key={p.label} className={`rounded-lg border ${p.border} ${p.bg} px-3 py-2.5`} data-testid={`payout-tile-${p.key}`}>
                <div className="flex items-center gap-1 mb-1">
                  <Icon className={`w-3 h-3 ${p.color}`} />
                  <span className={`text-[10px] font-semibold ${p.color}`}>{p.label}</span>
                </div>
                <p className="text-sm font-bold text-gray-900">{p.amount}</p>
                <p className="text-[10px] text-gray-400 mt-0.5">{p.count === null ? '—' : `${p.count.toLocaleString('en-IN')} txns`}</p>
                {p.snapshot && <SnapshotTag className="mt-1" testId="snapshot-tag-pendingPayouts" />}
                {liveKpis?.kycScope === 'APPROVED' && (
                  <p className="text-[10px] text-amber-700 mt-0.5" data-testid={`payout-kyc-scoped-${p.key}`}>{KYC_SCOPE_LABEL}</p>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
