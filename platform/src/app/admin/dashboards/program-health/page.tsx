'use client';

/* ─── Admin Program Health Dashboard (REAL data) ─────────────────────────────────
   100% wired to GET /api/admin/dashboard/program-health (proxy → backend
   /v1/admin/dashboard/program-health). Every number on this page comes from that
   endpoint — there are NO hardcoded metric constants or fabricated arrays. If the
   fetch fails or returns nothing, an explicit error / empty state is shown (never a
   mock fallback). Auth follows the same authHeader() + fetch + useEffect/useState
   pattern as /admin/dashboards/kyc/page.tsx.

   Month (owner 2026-12-02): the shared page Month picker (`useDashboardMonth`, `month=YYYY-MM|all`, default the
   current IST month) sits next to the Program filter. Issued / redeemed / breakage and redemptions follow the month
   (lifetime under All time); participation, the 6-month trend and target achievement are MONTHLY (under All time
   they show the current month + MonthlyCardNote); activation, liability / owed and expiring ≤30d are snapshots
   (SnapshotTag). Every period label is read from the RESPONSE, never the picker.
──────────────────────────────────────────────────────────────────────────────── */

import React, { useEffect, useMemo, useState } from 'react';
import { displayPct, fmtAchieved, fmtAchievedWithUnit, fmtTarget, fmtTargetWithUnit, hasDisplayedAmount } from '@/lib/target-display';
import {
  Coins, Gift, TrendingUp, Target,
  AlertCircle, Loader2, Activity, Hourglass, ArrowDownCircle,
} from 'lucide-react';
import {
  ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid,
} from 'recharts';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { authHeader } from '@/lib/api-client';
import { liabilitySplitNote } from '@/lib/wallet-negative';
import { redemptionModeLabel, canonicalRedemptionMode } from '@/lib/redemption-mode';
import { useDashboardProgram, withProgramParam, isTenantWideMetric, MIN_PROGRAMS_FOR_FILTER } from '@/lib/dashboard-program';
import { ProgramFilter, TenantWideNote } from '@/components/admin/dashboard/ProgramFilter';
import { ALL_TIME, dashboardMonthLabel, useDashboardMonth, withMonthParam } from '@/lib/dashboard-month';
import { MonthPicker, MonthlyCardNote, SnapshotTag } from '@/components/admin/dashboard/MonthPicker';
import { isNotOutletTypeScoped, useDashboardOutletType, withOutletTypeParam } from '@/lib/dashboard-outlet-type';
import { NotOutletTypeScopedNote, OutletTypeFilter, PartnerTotalsNote } from '@/components/admin/dashboard/OutletTypeFilter';

const DARK_NAVY = '#1A1A2E';

/* ─── API response model (precise to the endpoint contract — no `any`) ───────── */

interface TrendPoint { month: string; activeEarners: number; }

interface KpiRow {
  kpiCode: string;
  kpiName: string;
  unit: string;
  target: number;
  /** null = no outlet reported a value this period ("No sales yet"). Targeted outlets only. */
  achieved: number | null;
  /** Sales at outlets WITHOUT this KPI's target — never in achieved / % (shown apart). */
  untargetedAchieved?: number;
  pct: number | null;
  isPrimary: boolean;
}

interface ByModeRow { mode: string; count: number; points: number; valueRupees: number; }
interface FulfilmentRow { status: string; count: number; }

interface ProgramHealthData {
  /** `period` = the month the MONTHLY cards show (the current IST month under All time). */
  scope: { tenant: string; generatedAt: string; period: string };
  /** The applied dashboard month ('all' = All time) + the server's current IST month. */
  monthFilter?: { month: string; currentMonth: string };
  activation: {
    registered: number;
    kycApproved: number;
    firstEarn: number;
    firstRedeem: number;
    medianTimeToActivateDays: number;
  };
  participation: {
    /** The month active earners / rate are for (current IST month under All time); trend ENDS here. */
    month?: string;
    addressable: number;
    activeEarnersThisMonth: number;
    activeRatePct: number;
    trend: TrendPoint[];
  };
  pointsEconomy: {
    /** 'YYYY-MM' | 'all' — issued / redeemed / breakage cover this period (lifetime under 'all'). */
    period?: string;
    issued: number;
    /** NET redeemed = redeemedGross − refunded (owner 2026-12-09). Older API: the gross figure. */
    redeemed: number;
    /** Σ REDEEM deductions in the period. Older API: absent. */
    redeemedGross?: number;
    /** Points refunded whose deduction is dated in the period (failed / cancelled / returned orders). Older API: absent. */
    refunded?: number;
    refundedOrders?: number;
    /** Distinct refunded orders by CURRENT status (FAILED / CANCELLED / RETURNED; UNKNOWN = order not found). */
    refundedOrdersByStatus?: Record<string, number>;
    /** Refunds in the period NOT subtracted (no deduction record / no order reference / above the deduction). */
    refundsNotNetted?: { count: number; points: number };
    outstandingLiabilityPoints: number;
    outstandingLiabilityRupees: number;
    /** Owner D1/D2 (2026-11-19): Σ |negative balances| + how many wallets — reported separately, never netted. */
    owedPoints?: number;
    owedWallets?: number;
    breakagePct: number;
    expiringIn30dPoints: number;
  };
  /** Real distinct Outlet.programName values (dropdown source). Older API: absent → []. */
  availablePrograms?: string[];
  /** Metric keys that stay tenant-wide when a program is selected (e.g. "pointsEconomy" / "pointsEconomy.issued"). */
  notProgramScoped?: string[];
  /** The tenant's distinct live outlet types (Outlet type dropdown source). Older API: absent → []. */
  availableOutletTypes?: string[];
  /** Metric keys that could NOT be split by the selected outlet type (section or "section.metric"). */
  notOutletTypeScoped?: string[];
  targetAchievement: {
    period: string;
    primary: KpiRow | null;
    kpis: KpiRow[];
  };
  redemptions: {
    /** 'YYYY-MM' | 'all' (every order under 'all'). */
    period: string;
    byMode: ByModeRow[];
    fulfilment: FulfilmentRow[];
  };
}

/** A failed request → its plain server message when there is one (e.g. a 400 for a bad month), else the status. */
async function requestError(r: Response): Promise<Error> {
  let msg = '';
  try {
    const j = (await r.json()) as { message?: unknown } | null;
    const m = j?.message;
    msg = typeof m === 'string' ? m : Array.isArray(m) ? m.filter((x) => typeof x === 'string').join(' ') : '';
  } catch { /* no JSON body */ }
  return new Error(msg ? `${msg.replace(/\.?\s*$/, '')}.` : `Request failed (${r.status})`);
}

/* ─── Formatting helpers ─────────────────────────────────────────────────────── */

const fmtInt = (n: number) => n.toLocaleString('en-IN');
const fmtPct = (n: number) => `${n.toFixed(1)}%`;
const fmtRupees = (n: number) =>
  `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

/** Refund statuses in display order; anything else (incl. UNKNOWN = the order was not found) reads "other". */
const REFUND_STATUS_WORD: Record<string, string> = { FAILED: 'failed', CANCELLED: 'cancelled', RETURNED: 'returned' };

/**
 * Sub-line under the NET "Redeemed" figure (owner 2026-12-09: "Show net + breakdown"):
 *   "4,63,476 deducted − 48,201 refunded (9 failed orders)"  ·  mixed statuses → "(3 orders: 2 failed, 1 cancelled)".
 * No refunds → just the deductions. An older API without the breakdown → the old "REDEEM points".
 */
function redeemedSubLine(pe: ProgramHealthData['pointsEconomy']): string {
  if (pe.redeemedGross === undefined || pe.refunded === undefined) return 'REDEEM points';
  // Refunds the API could not net against a deduction are said out loud, never hidden (audit fix 2026-12-09).
  const nn = pe.refundsNotNetted;
  const notNetted =
    nn && nn.count > 0
      ? ` · ${fmtInt(nn.points)} more refunded (${fmtInt(nn.count)} ${nn.count === 1 ? 'refund' : 'refunds'}) not subtracted — no matching deduction record`
      : '';
  return redeemedRefundPart(pe, pe.redeemedGross, pe.refunded) + notNetted;
}

function redeemedRefundPart(pe: ProgramHealthData['pointsEconomy'], gross: number, refunded: number): string {
  if (refunded === 0) return 'points deducted for redemptions';
  const orders = pe.refundedOrders ?? 0;
  const by = pe.refundedOrdersByStatus ?? {};
  const words = new Map<string, number>();
  const known = Object.keys(REFUND_STATUS_WORD).filter((s) => (by[s] ?? 0) > 0);
  for (const s of known) words.set(REFUND_STATUS_WORD[s], by[s]);
  const other = Object.entries(by).filter(([s]) => !REFUND_STATUS_WORD[s]).reduce((n, [, c]) => n + c, 0);
  if (other > 0) words.set('other', other);
  const noun = (n: number) => (n === 1 ? 'order' : 'orders');
  let detail: string;
  if (words.size === 1) {
    const [word] = [...words.keys()];
    detail = word === 'other' ? `${fmtInt(orders)} ${noun(orders)}` : `${fmtInt(orders)} ${word} ${noun(orders)}`;
  } else if (words.size > 1) {
    detail = `${fmtInt(orders)} ${noun(orders)}: ${[...words].map(([w, c]) => `${fmtInt(c)} ${w}`).join(', ')}`;
  } else {
    detail = `${fmtInt(orders)} ${noun(orders)}`;
  }
  return `${fmtInt(gross)} deducted − ${fmtInt(refunded)} refunded (${detail})`;
}

function fmtTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

/** "2026-06" → "Jun '26" for compact chart/axis labels. */
function monthLabel(m: string): string {
  const [y, mm] = m.split('-');
  const abbr = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][
    Number(mm) - 1
  ] ?? mm;
  return `${abbr} '${(y ?? '').slice(2)}`;
}

/** Target-achievement % on this admin view — the SAME rule as every sales / partner screen (round-5 sweep):
 *  floored from the snapped exact values, never 100 while short; no target → null ("—"). */
function kpiPct(achieved: number | null, target: number): number | null {
  return target > 0 && achieved !== null ? displayPct(achieved, target) : null;
}

function pctColor(pct: number): string {
  if (pct >= 90) return '#16a34a';
  if (pct >= 60) return '#f59e0b';
  return '#ef4444';
}

const STATUS_LABEL: Record<string, string> = {
  PENDING: 'Pending',
  CONFIRMED: 'Confirmed',
  PROCESSING: 'Processing',
  DISPATCHED: 'Dispatched',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
  RETURNED: 'Returned',
  FAILED: 'Failed',
};

/* ─── Small presentational pieces (chrome only, fully prop-driven) ──────────── */

interface StatCardProps {
  label: string;
  value: string;
  sub?: string;
  icon: React.ElementType;
  iconBg: string;
  iconColor: string;
  valColor: string;
  /** Show the "Tenant-wide — not split by program" note under the value. */
  tenantWide?: boolean;
  /** Show the "not split by outlet type" note under the value. */
  notTypeSplit?: boolean;
  /** A "right now" figure — tagged "As of today — not affected by the month". */
  snapshot?: boolean;
  testId?: string;
}

function StatCard({ label, value, sub, icon: Icon, iconBg, iconColor, valColor, tenantWide, notTypeSplit, snapshot, testId }: StatCardProps) {
  return (
    // Layout (owner 2026-11-24): the icon sits on the LABEL row so the value gets the card's full width — a big figure
    // ("4,40,968", "₹64,14,997") must never run under the icon or clip on a laptop-width row.
    <Card className="border border-gray-100 shadow-sm rounded-2xl min-w-0" data-testid={testId}>
      <CardContent className="pt-5">
        <div className="flex items-start justify-between gap-2">
          <p className="text-sm text-gray-500 leading-snug min-w-0">{label}</p>
          <div className={`p-2 rounded-lg ${iconBg} shrink-0`}>
            <Icon className={`w-4 h-4 ${iconColor}`} />
          </div>
        </div>
        <p className={`text-2xl xl:text-3xl font-bold mt-2 tabular-nums leading-tight whitespace-nowrap ${valColor}`}>{value}</p>
        {sub && <p className="text-[11px] text-gray-400 mt-1 leading-snug">{sub}</p>}
        {tenantWide && <TenantWideNote className="mt-1" />}
        {notTypeSplit && <NotOutletTypeScopedNote className="mt-1" />}
        {snapshot && <SnapshotTag className="mt-2" />}
      </CardContent>
    </Card>
  );
}

/* ─── Activation funnel row ──────────────────────────────────────────────────── */

function FunnelRow({ stage, count, max, registered }: {
  stage: string; count: number; max: number; registered: number;
}) {
  const barW = max > 0 ? (count / max) * 100 : 0;
  const share = registered > 0 ? (count / registered) * 100 : 0;
  return (
    <div className="flex items-center gap-3">
      <span className="text-xs font-medium text-gray-600 w-40 shrink-0">{stage}</span>
      <div className="flex-1 h-6 bg-gray-100 rounded-lg overflow-hidden flex items-center">
        <div
          className="h-full rounded-lg flex items-center justify-end pr-2 transition-all min-w-[2.5rem]"
          style={{ width: `${barW}%`, backgroundColor: 'var(--brand-primary)' }}
        >
          <span className="text-[10px] font-bold text-white whitespace-nowrap">{fmtInt(count)}</span>
        </div>
      </div>
      <span className="text-[10px] text-gray-400 w-12 shrink-0 text-right">{fmtPct(share)}</span>
    </div>
  );
}

/* ─── Page ───────────────────────────────────────────────────────────────────── */

export default function AdminProgramHealthDashboardPage() {
  const [data, setData] = useState<ProgramHealthData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Shared dashboard program ('' = All programs → the request is byte-identical to before).
  const programState = useDashboardProgram();
  const { program, ready: programReady, setProgram, reconcile } = programState;
  // Last-known program list — kept across a failed refetch so the person can still switch back.
  const [programOptions, setProgramOptions] = useState<string[]>([]);
  // Shared dashboard month ('YYYY-MM' | 'all'; default the current IST month) — always sent.
  const monthState = useDashboardMonth();
  const { month, ready: monthReady, setMonth } = monthState;
  // Outlet type filter ('' = All outlet types → no param, request unchanged). Last-known options kept on failure.
  const outletTypeState = useDashboardOutletType();
  const { outletType, ready: outletTypeReady, setOutletType, reconcile: reconcileOutletType } = outletTypeState;
  const [outletTypeOptions, setOutletTypeOptions] = useState<string[]>([]);

  useEffect(() => {
    if (!programReady || !monthReady || !outletTypeReady) return;
    let cancelled = false;
    let dropped = false; // response discarded because its program / outlet type isn't usable → a fresh fetch follows
    setLoading(true);
    setError(null);
    const url = withOutletTypeParam(withMonthParam(withProgramParam('/api/admin/dashboard/program-health', program), month), outletType);
    fetch(url, { headers: { ...authHeader() } })
      .then(async (r) => {
        if (!r.ok) throw await requestError(r);
        const json: unknown = await r.json();
        // The endpoint may return the bare shape or wrap it as { success, data }.
        const payload = (json && typeof json === 'object' && 'data' in json)
          ? (json as { data: ProgramHealthData }).data
          : (json as ProgramHealthData);
        if (!payload || typeof payload !== 'object' || !('targetAchievement' in payload)) {
          throw new Error('Empty or malformed response');
        }
        if (cancelled) return;
        const available = Array.isArray(payload.availablePrograms) ? payload.availablePrograms : [];
        setProgramOptions(available);
        const outletTypes = Array.isArray(payload.availableOutletTypes) ? payload.availableOutletTypes : [];
        setOutletTypeOptions(outletTypes);
        if (!reconcile(program, available)) { dropped = true; return; }
        // An outlet type this tenant doesn't have (stale link) → back to All outlet types, said out loud.
        if (!reconcileOutletType(outletType, outletTypes)) { dropped = true; return; }
        setData(payload);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load program health');
      })
      .finally(() => { if (!cancelled && !dropped) setLoading(false); });
    return () => { cancelled = true; };
  }, [program, programReady, month, monthReady, reconcile, outletType, outletTypeReady, reconcileOutletType]);

  const funnelMax = useMemo(
    () => (data ? Math.max(data.activation.registered, 1) : 1),
    [data],
  );
  const kpiBarMax = useMemo(
    () => (data
      ? Math.max(1, ...data.targetAchievement.kpis.map((k) => Math.max(k.target, k.achieved ?? 0)))
      : 1),
    [data],
  );

  // A program switch keeps the current dashboard on screen (dimmed) with a small "Updating…" note —
  // no full-page spinner blank / layout jump.
  const refetching = loading && !!data;

  // An ACTIVE program keeps the filter visible even when the load failed (never a hidden filter).
  const showProgramUi = programOptions.length >= MIN_PROGRAMS_FOR_FILTER || !!programState.droppedProgram || !!program;
  // The Month picker shows ALWAYS (every tenant has months); the Program filter only when there is a choice.
  const programFilter = (
    <div className="flex items-start gap-3 flex-wrap justify-end">
      {refetching && (
        <span className="flex items-center gap-1 text-[11px] text-gray-400 self-center" data-testid="program-health-refetching">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          Updating…
        </span>
      )}
      {showProgramUi && (
        <ProgramFilter
          id="program-health-program-filter"
          testId="program-health-program-filter"
          programs={programOptions}
          value={program}
          onChange={setProgram}
          droppedProgram={programState.droppedProgram}
          onDismissDropped={programState.dismissDropped}
        />
      )}
      <OutletTypeFilter
        id="ph-outlet-type-filter"
        testId="ph-outlet-type-filter"
        outletTypes={outletTypeOptions}
        value={outletType}
        onChange={setOutletType}
        droppedOutletType={outletTypeState.droppedOutletType}
        onDismissDropped={outletTypeState.dismissDropped}
      />
      <MonthPicker
        id="program-health-month-filter"
        testId="program-health-month-filter"
        value={month}
        onChange={setMonth}
        droppedMonth={monthState.droppedMonth}
        onDismissDropped={monthState.dismissDropped}
      />
      {outletType && <PartnerTotalsNote what="Points, liability, points owed, expiring points and redemptions" />}
    </div>
  );

  /* ── Loading state (only before the first payload) ── */
  if (loading && !data) {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h1 className="text-2xl font-bold tracking-tight" style={{ color: DARK_NAVY }}>
            Program Health
          </h1>
          {programFilter}
        </div>
        <div className="flex flex-col items-center justify-center py-32 text-gray-400" data-testid="program-health-loading">
          <Loader2 className="w-8 h-8 animate-spin mb-3" />
          <p className="text-sm">Loading program health…</p>
        </div>
      </div>
    );
  }

  /* ── Error / empty state — NEVER fabricated numbers ── */
  if (error || !data) {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h1 className="text-2xl font-bold tracking-tight" style={{ color: DARK_NAVY }}>
            Program Health
          </h1>
          {programFilter}
        </div>
        <Card className="border border-red-100 shadow-sm rounded-2xl" data-testid="program-health-error">
          <CardContent className="py-12 flex flex-col items-center text-center gap-2">
            <AlertCircle className="w-8 h-8 text-red-500" />
            <p className="text-sm font-semibold text-red-600">Couldn&apos;t load program health</p>
            <p className="text-xs text-gray-500 max-w-md">
              {error ?? 'No data was returned by the server.'} Please refresh or try again later.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const { scope, activation, participation, pointsEconomy, targetAchievement, redemptions } = data;
  const primaryPct = targetAchievement.primary
    ? kpiPct(targetAchievement.primary.achieved, targetAchievement.primary.target) : null;
  const tw = (key: string) => isTenantWideMetric(program, data.notProgramScoped, key);
  const nts = (key: string) => isNotOutletTypeScoped(outletType, data.notOutletTypeScoped, key);
  // Labels come from the RESPONSE (never the picker), so a refetch in flight never labels the old numbers as the
  // newly picked month. `appliedMonth` = what the server applied ('all' = All time).
  const appliedMonth = data.monthFilter?.month ?? pointsEconomy.period ?? redemptions.period ?? scope.period;
  const allTime = appliedMonth === ALL_TIME;
  const sumPeriodLabel = dashboardMonthLabel(pointsEconomy.period ?? appliedMonth);
  const redemptionsLabel = dashboardMonthLabel(redemptions.period);
  const participationMonth = participation.month ?? scope.period;
  const funnelStages = [
    { stage: 'Registered', count: activation.registered },
    { stage: 'KYC Approved', count: activation.kycApproved },
    { stage: 'First Earn', count: activation.firstEarn },
    { stage: 'First Redeem', count: activation.firstRedeem },
  ];
  const trendData = participation.trend.map((t) => ({ ...t, label: monthLabel(t.month) }));
  // Collapse the two cash modes (UPI + BANK_TRANSFER) into one "Cash Payout" bar so this chart
  // matches the unified catalogue label — both are the same product concept.
  const byModeMerged = Object.values(
    redemptions.byMode.reduce<Record<string, ByModeRow>>((acc, m) => {
      const key = canonicalRedemptionMode(m.mode);
      const ex = acc[key];
      if (ex) {
        ex.count += m.count; ex.points += m.points; ex.valueRupees += m.valueRupees;
      } else {
        acc[key] = { ...m, mode: key };
      }
      return acc;
    }, {}),
  );
  const redemptionModeMax = Math.max(1, ...byModeMerged.map((m) => m.count));
  const fulfilmentTotal = redemptions.fulfilment.reduce((s, f) => s + f.count, 0);

  return (
    <div className="space-y-6" data-testid="program-health-dashboard" aria-busy={refetching || undefined}>

      {/* ── Header ── */}
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold tracking-tight" style={{ color: DARK_NAVY }}>
            Program Health
          </h1>
          <p className="text-sm text-gray-500 mt-1">
            {scope.tenant} · Activation, participation, points economy &amp; target achievement ·{' '}
            <span data-testid="program-health-period">{dashboardMonthLabel(appliedMonth)}</span>
          </p>
        </div>
        <div className="flex flex-col items-end gap-2">
          {programFilter}
          <p className="text-xs text-gray-400">as of {fmtTimestamp(scope.generatedAt)}</p>
        </div>
      </div>

      <div className={`space-y-6 transition-opacity ${refetching ? 'opacity-60' : ''}`}>

      {/* ══ HERO: TARGET ACHIEVEMENT ══ */}
      <Card className="border-2 shadow-sm rounded-2xl" style={{ borderColor: 'var(--brand-primary)' }} data-testid="target-achievement">
        <CardHeader>
          <div className="flex items-center gap-2">
            <Target className="w-5 h-5" style={{ color: 'var(--brand-primary)' }} />
            <CardTitle>Target Achievement</CardTitle>
          </div>
          <p className="text-xs text-gray-400 mt-0.5">
            Achieved vs target across all addressable outlets for {dashboardMonthLabel(targetAchievement.period)}
          </p>
          {allTime && <MonthlyCardNote month={targetAchievement.period} className="mt-2" testId="target-achievement-monthly-note" />}
          {tw('targetAchievement') && <TenantWideNote className="mt-1" />}
            {nts('targetAchievement') && <NotOutletTypeScopedNote className="mt-1" />}
        </CardHeader>
        <CardContent className="pb-6 space-y-6">

          {/* Primary KPI — big achieved-vs-target */}
          {targetAchievement.primary ? (
            <div className="rounded-xl bg-gray-50 border border-gray-100 px-5 py-5">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                    Primary KPI · {targetAchievement.primary.kpiName}
                  </p>
                  <p className="text-4xl font-bold mt-1 text-gray-900" data-testid="primary-kpi-achieved">
                    {/* round-10 F5: "No sales yet" only when there IS a target; no target + no data → "—". */}
                    {targetAchievement.primary.achieved === null
                      ? (targetAchievement.primary.target > 0
                        ? <span className="text-gray-400" data-testid="primary-kpi-no-sales">No sales yet</span>
                        : <span className="text-gray-400" data-testid="primary-kpi-no-target">—</span>)
                      : fmtAchieved(targetAchievement.primary.achieved, targetAchievement.primary.unit, targetAchievement.primary.target)}
                    <span className="text-lg font-medium text-gray-400">
                      {' '}/ {targetAchievement.primary.target > 0
                        ? fmtTargetWithUnit(targetAchievement.primary.target, targetAchievement.primary.unit, targetAchievement.primary.achieved)
                        : '—'}
                    </span>
                  </p>
                </div>
                <div className="text-right">
                  <p
                    className="text-4xl font-bold"
                    style={{ color: primaryPct !== null ? pctColor(primaryPct) : '#9ca3af' }}
                    data-testid="primary-kpi-pct"
                  >
                    {primaryPct !== null ? `${primaryPct}%` : '—'}
                  </p>
                  <p className="text-[11px] text-gray-400">of target</p>
                </div>
              </div>
              <div className="h-3 w-full bg-gray-200 rounded-full overflow-hidden mt-4">
                <div
                  className="h-full rounded-full transition-all"
                  style={{
                    width: `${Math.min(primaryPct ?? 0, 100)}%`,
                    backgroundColor: primaryPct !== null ? pctColor(primaryPct) : '#9ca3af',
                  }}
                />
              </div>
            </div>
          ) : (
            <p className="text-xs text-gray-400">No primary KPI configured for this tenant.</p>
          )}

          {/* All KPIs table */}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100">
                  <th className="text-left py-2 font-semibold text-gray-500 text-xs">KPI</th>
                  <th className="text-right py-2 font-semibold text-gray-500 text-xs">Target</th>
                  <th className="text-right py-2 font-semibold text-gray-500 text-xs">Achieved</th>
                  <th className="py-2 font-semibold text-gray-500 text-xs w-56">Achievement</th>
                </tr>
              </thead>
              <tbody>
                {targetAchievement.kpis.length === 0 && (
                  <tr>
                    <td colSpan={4} className="py-6 text-center text-xs text-gray-400">
                      No KPIs configured for this tenant.
                    </td>
                  </tr>
                )}
                {targetAchievement.kpis.map((k, i) => {
                  const barW = (Math.max(0, k.achieved ?? 0) / kpiBarMax) * 100;
                  const targetTick = (k.target / kpiBarMax) * 100;
                  const kp = kpiPct(k.achieved, k.target);
                  const color = kp !== null ? pctColor(kp) : '#9ca3af';
                  return (
                    <tr key={k.kpiCode} className={`border-b border-gray-50 ${i % 2 === 0 ? '' : 'bg-gray-50/40'}`}>
                      <td className="py-2.5 font-medium text-gray-800 text-xs">
                        {k.kpiName}
                        {k.isPrimary && (
                          <span className="ml-2 text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700">PRIMARY</span>
                        )}
                        {k.unit && <span className="ml-1 text-[10px] text-gray-400">({k.unit})</span>}
                      </td>
                      <td className="py-2.5 text-right text-gray-500 text-xs">{k.target > 0 ? fmtTarget(k.target, k.unit, k.achieved) : '—'}</td>
                      <td className="py-2.5 text-right text-gray-700 text-xs font-semibold" data-testid={`ph-kpi-achieved-${k.kpiCode}`}>
                        {/* round-10 F5: no target (sum 0 / null) + no data → "—", never "No sales yet". */}
                        {k.achieved === null
                          ? <span className="font-normal text-gray-400">{(k.target ?? 0) > 0 ? 'No sales yet' : '—'}</span>
                          : fmtAchieved(k.achieved, k.unit, k.target)}
                        {hasDisplayedAmount(k.untargetedAchieved, k.unit) && (
                          <span className="block text-[10px] font-normal text-gray-400">
                            +{fmtAchievedWithUnit(k.untargetedAchieved, k.unit)} from outlets without a target
                          </span>
                        )}
                      </td>
                      <td className="py-2.5">
                        <div className="flex items-center gap-2">
                          <div className="relative flex-1 h-2 bg-gray-100 rounded-full overflow-visible">
                            <div className="h-full rounded-full" style={{ width: `${Math.min(barW, 100)}%`, backgroundColor: color }} />
                            {/* target tick marker */}
                            {k.target > 0 && (
                              <div
                                className="absolute top-[-2px] h-[12px] w-[2px] bg-gray-400"
                                style={{ left: `${Math.min(targetTick, 100)}%` }}
                                title={`Target: ${fmtTargetWithUnit(k.target, k.unit, k.achieved)}`}
                              />
                            )}
                          </div>
                          <span className="text-xs font-bold w-14 text-right shrink-0" style={{ color }}>
                            {kp !== null ? `${kp}%` : '—'}
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      {/* ── Participation rate ⭐ + trend ── */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        <Card className="lg:col-span-2 border border-gray-100 shadow-sm rounded-2xl" data-testid="participation-card">
          <CardHeader>
            <div className="flex items-center gap-2">
              <Activity className="w-5 h-5 text-emerald-600" />
              <CardTitle>Participation Rate</CardTitle>
            </div>
            <p className="text-xs text-gray-400 mt-0.5">Addressable outlets earning in {dashboardMonthLabel(participationMonth)}</p>
            {allTime && <MonthlyCardNote month={participationMonth} className="mt-2" testId="participation-monthly-note" />}
            {tw('participation.activeRatePct') && <TenantWideNote className="mt-1" />}
            {nts('participation.activeRatePct') && <NotOutletTypeScopedNote className="mt-1" />}
          </CardHeader>
          <CardContent className="pb-6 flex flex-col items-center justify-center gap-1 py-6">
            <p className="text-5xl font-bold text-emerald-600" data-testid="participation-rate">
              {fmtPct(participation.activeRatePct)}
            </p>
            <p className="text-xs text-gray-500">
              {fmtInt(participation.activeEarnersThisMonth)} / {fmtInt(participation.addressable)} active earners
            </p>
          </CardContent>
        </Card>

        <Card className="lg:col-span-3 border border-gray-100 shadow-sm rounded-2xl" data-testid="trend-card">
          <CardHeader>
            <CardTitle>Active Earners — 6-Month Trend</CardTitle>
            <p className="text-xs text-gray-400 mt-0.5">
              Distinct addressable outlets earning each month · 6 months ending {dashboardMonthLabel(participationMonth)}
            </p>
            {allTime && <MonthlyCardNote month={participationMonth} className="mt-2" testId="trend-monthly-note" />}
            {tw('participation.trend') && <TenantWideNote className="mt-1" />}
            {nts('participation.trend') && <NotOutletTypeScopedNote className="mt-1" />}
          </CardHeader>
          <CardContent className="pb-6">
            <div style={{ width: '100%', height: 220 }}>
              <ResponsiveContainer>
                <LineChart data={trendData} margin={{ top: 8, right: 12, left: -8, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f1f4" />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#9ca3af' }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fontSize: 11, fill: '#9ca3af' }} axisLine={false} tickLine={false} allowDecimals={false} />
                  <Tooltip
                    formatter={(v) => [fmtInt(Number(v)), 'Active earners']}
                    labelStyle={{ fontSize: 12 }}
                    contentStyle={{ fontSize: 12, borderRadius: 8 }}
                  />
                  <Line
                    type="monotone"
                    dataKey="activeEarners"
                    stroke="var(--brand-primary)"
                    strokeWidth={2.5}
                    dot={{ r: 3 }}
                    activeDot={{ r: 5 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* ── Activation funnel + time-to-activate ── */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        <Card className="lg:col-span-3 border border-gray-100 shadow-sm rounded-2xl" data-testid="activation-funnel-card">
          <CardHeader>
            <CardTitle>Activation Funnel</CardTitle>
            <p className="text-xs text-gray-400 mt-0.5">
              From registration through first redemption (% of {fmtInt(activation.registered)} registered)
            </p>
            <div><SnapshotTag className="mt-1" testId="activation-funnel-snapshot" /></div>
            {tw('activation.funnel') && <TenantWideNote className="mt-1" />}
            {nts('activation.funnel') && <NotOutletTypeScopedNote className="mt-1" />}
          </CardHeader>
          <CardContent className="pb-5 space-y-3">
            {funnelStages.map((s) => (
              <FunnelRow key={s.stage} stage={s.stage} count={s.count} max={funnelMax} registered={activation.registered} />
            ))}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2 border border-gray-100 shadow-sm rounded-2xl">
          <CardHeader>
            <div className="flex items-center gap-2">
              <Hourglass className="w-5 h-5 text-indigo-500" />
              <CardTitle>Time to Activate</CardTitle>
            </div>
            <p className="text-xs text-gray-400 mt-0.5">Median days from outlet creation to KYC approval</p>
            <div><SnapshotTag className="mt-1" testId="time-to-activate-snapshot" /></div>
            {tw('activation.medianTimeToActivateDays') && <TenantWideNote className="mt-1" />}
            {nts('activation.medianTimeToActivateDays') && <NotOutletTypeScopedNote className="mt-1" />}
          </CardHeader>
          <CardContent className="pb-6 flex flex-col items-center justify-center gap-1 py-8">
            <p className="text-5xl font-bold text-indigo-600">
              {activation.medianTimeToActivateDays.toFixed(1)}
            </p>
            <p className="text-xs text-gray-500">median days to KYC approval</p>
          </CardContent>
        </Card>
      </div>

      {/* ── Points economy ── */}
      <Card className="border border-gray-100 shadow-sm rounded-2xl">
        <CardHeader>
          <div className="flex items-center gap-2">
            <Coins className="w-5 h-5 text-amber-500" />
            <CardTitle>Points Economy</CardTitle>
          </div>
          <p className="text-xs text-gray-400 mt-0.5">
            Issued, redeemed &amp; breakage for {sumPeriodLabel === 'All time' ? 'all time (lifetime)' : sumPeriodLabel} · liability &amp; expiring points as of today
          </p>
        </CardHeader>
        <CardContent className="pb-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 gap-4">
            <StatCard label={`Issued · ${sumPeriodLabel}`} value={fmtInt(pointsEconomy.issued)} sub="EARN points" tenantWide={tw('pointsEconomy.issued')} notTypeSplit={nts('pointsEconomy.issued')}
              testId="pe-issued"
              icon={TrendingUp} iconBg="bg-green-100" iconColor="text-green-700" valColor="text-green-700" />
            <StatCard label={`Redeemed · ${sumPeriodLabel}`} value={fmtInt(pointsEconomy.redeemed)} sub={redeemedSubLine(pointsEconomy)} tenantWide={tw('pointsEconomy.redeemed')} notTypeSplit={nts('pointsEconomy.redeemed')}
              testId="pe-redeemed"
              icon={Gift} iconBg="bg-purple-100" iconColor="text-purple-600" valColor="text-purple-700" />
            <StatCard label="Outstanding Liability" value={fmtInt(pointsEconomy.outstandingLiabilityPoints)}
              sub={`${fmtRupees(pointsEconomy.outstandingLiabilityRupees)} redeemable${liabilitySplitNote(pointsEconomy.owedPoints, pointsEconomy.owedWallets) ? ` · ${liabilitySplitNote(pointsEconomy.owedPoints, pointsEconomy.owedWallets)}` : ''}`} tenantWide={tw('pointsEconomy.outstandingLiabilityPoints')} notTypeSplit={nts('pointsEconomy.outstandingLiabilityPoints')}
              snapshot testId="pe-liability"
              icon={Coins} iconBg="bg-blue-100" iconColor="text-blue-600" valColor="text-blue-700" />
            <StatCard label="Liability (₹)" value={fmtRupees(pointsEconomy.outstandingLiabilityRupees)} sub="at tenant rate" tenantWide={tw('pointsEconomy.outstandingLiabilityRupees')} notTypeSplit={nts('pointsEconomy.outstandingLiabilityRupees')}
              snapshot testId="pe-liability-rupees"
              icon={Coins} iconBg="bg-sky-100" iconColor="text-sky-600" valColor="text-sky-700" />
            <StatCard label={`Breakage · ${sumPeriodLabel}`} value={fmtPct(pointsEconomy.breakagePct)} sub="expired ÷ issued" tenantWide={tw('pointsEconomy.breakagePct')} notTypeSplit={nts('pointsEconomy.breakagePct')}
              testId="pe-breakage"
              icon={ArrowDownCircle} iconBg="bg-red-100" iconColor="text-red-600" valColor="text-red-700" />
            <StatCard label="Expiring ≤ 30d" value={fmtInt(pointsEconomy.expiringIn30dPoints)} sub="points at risk" tenantWide={tw('pointsEconomy.expiringIn30dPoints')} notTypeSplit={nts('pointsEconomy.expiringIn30dPoints')}
              snapshot testId="pe-expiring"
              icon={Hourglass} iconBg="bg-amber-100" iconColor="text-amber-600" valColor="text-amber-700" />
          </div>
        </CardContent>
      </Card>

      {/* ── Redemptions: by mode + fulfilment ── */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        <Card className="lg:col-span-3 border border-gray-100 shadow-sm rounded-2xl" data-testid="redemptions-by-mode-card">
          <CardHeader>
            <CardTitle>Redemptions by Mode · {redemptionsLabel}</CardTitle>
            <p className="text-xs text-gray-400 mt-0.5">
              Completed redemptions {redemptions.period === ALL_TIME ? 'across all time' : `placed in ${redemptionsLabel}`} (excludes pending/failed/cancelled/returned)
            </p>
            {tw('redemptions.byMode') && <TenantWideNote className="mt-1" />}
            {nts('redemptions.byMode') && <NotOutletTypeScopedNote className="mt-1" />}
          </CardHeader>
          <CardContent className="pb-5 space-y-4">
            {byModeMerged.length === 0 && (
              <p className="text-xs text-gray-400">
                {redemptions.period === ALL_TIME ? 'No completed redemptions yet.' : `No completed redemptions in ${redemptionsLabel}.`}
              </p>
            )}
            {byModeMerged.map((m) => {
              const barW = (m.count / redemptionModeMax) * 100;
              return (
                <div key={m.mode}>
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-medium text-gray-700">{redemptionModeLabel(m.mode)}</span>
                    <span className="text-xs text-gray-500 ml-3 shrink-0">
                      <span className="font-bold text-gray-700">{fmtInt(m.count)}</span> orders ·{' '}
                      {fmtInt(m.points)} pts · {fmtRupees(m.valueRupees)}
                    </span>
                  </div>
                  <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                    <div className="h-full rounded-full transition-all" style={{ width: `${barW}%`, backgroundColor: 'var(--brand-primary)' }} />
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2 border border-gray-100 shadow-sm rounded-2xl" data-testid="fulfilment-card">
          <CardHeader>
            <CardTitle>Fulfilment Status · {redemptionsLabel}</CardTitle>
            <p className="text-xs text-gray-400 mt-0.5">
              Today&apos;s status of the orders {redemptions.period === ALL_TIME ? 'placed across all time' : `placed in ${redemptionsLabel}`}
            </p>
            {tw('redemptions.fulfilment') && <TenantWideNote className="mt-1" />}
            {nts('redemptions.fulfilment') && <NotOutletTypeScopedNote className="mt-1" />}
          </CardHeader>
          <CardContent className="pb-5">
            <table className="w-full text-sm">
              <tbody>
                {redemptions.fulfilment.length === 0 && (
                  <tr><td className="py-6 text-center text-xs text-gray-400">
                    {redemptions.period === ALL_TIME ? 'No redemption orders yet.' : `No redemption orders in ${redemptionsLabel}.`}
                  </td></tr>
                )}
                {redemptions.fulfilment.map((f) => {
                  const share = fulfilmentTotal > 0 ? (f.count / fulfilmentTotal) * 100 : 0;
                  return (
                    <tr key={f.status} className="border-b border-gray-50">
                      <td className="py-2.5 text-xs font-medium text-gray-700">{STATUS_LABEL[f.status] ?? f.status}</td>
                      <td className="py-2.5 text-right text-xs font-bold text-gray-700 w-16">{fmtInt(f.count)}</td>
                      <td className="py-2.5 pl-3 w-28">
                        <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
                          <div className="h-full rounded-full" style={{ width: `${share}%`, backgroundColor: 'var(--brand-primary)' }} />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </CardContent>
        </Card>
      </div>

      </div>
    </div>
  );
}
