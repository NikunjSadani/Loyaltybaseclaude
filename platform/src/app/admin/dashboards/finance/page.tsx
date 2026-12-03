'use client';

/* ─── Admin Finance Dashboard (REAL data) ────────────────────────────────────────
   100% wired to GET /api/admin/dashboard/finance (proxy → backend
   /v1/admin/dashboard/finance). Every number on this page comes from that
   endpoint — there are NO hardcoded metric constants or fabricated arrays. If the
   fetch fails or returns nothing, an explicit error / empty state is shown (never a
   mock fallback). Auth follows the same authHeader() + fetch + useEffect/useState
   pattern as the KYC dashboard.

   Money: the backend already converts BigInt paise → ₹ and points → ₹ at the
   tenant conversion rate. This page only formats; it never re-derives money.

   Dashboard month (owner 2026-12-02 — ONE Month picker in the header; no Program filter on this page):
   breakage = the picked month (lifetime under All time); TDS = the FY of the picked month (current FY under
   All time); liability + fund = "right now" snapshots, tagged so whatever month is picked.
──────────────────────────────────────────────────────────────────────────────── */

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  Coins, Lock, TrendingDown, Receipt, Wallet, AlertCircle, Loader2,
} from 'lucide-react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { authHeader } from '@/lib/api-client';
import { liabilitySplitNote } from '@/lib/wallet-negative';
import { ALL_TIME, dashboardMonthLabel, useDashboardMonth, withMonthParam } from '@/lib/dashboard-month';
import { MonthPicker, SnapshotTag } from '@/components/admin/dashboard/MonthPicker';

const DARK_NAVY = '#1A1A2E';

/* ─── API response model (precise to the endpoint contract) ─────────────────── */

interface TdsSection {
  liabilityRupees: number;
  depositedRupees: number;
  outstandingRupees: number;
  /** 194R only — present when imported (vendor) payouts are counted in this FY's figure. */
  importedPayoutsNote?: string;
  /** 194R only — present only when scratch prizes with the TDS method not yet recorded are in the liability (> 0). */
  methodPendingRupees?: number;
  methodPendingNote?: string;
}

interface FinanceDashboardData {
  scope: { tenant: string; generatedAt: string; fy: string };
  /** The applied dashboard month ('all' = All time) + the current IST month. Older API: absent. */
  monthFilter?: { month: string; currentMonth: string };
  liability: {
    redeemablePoints: number;
    lockedPoints: number;
    conversionRate: number;
    redeemableRupees: number;
    lockedRupees: number;
    /** Owner D1/D2 (2026-11-19): Σ |negative balances| + how many wallets — reported separately, never netted. */
    owedPoints?: number;
    owedWallets?: number;
  };
  breakage: {
    /** "November 2026" or "All time". */
    period: string;
    /** 'YYYY-MM' or 'all'. Older API: absent. */
    month?: string;
    expiredPoints: number;
    issuedPoints: number;
    breakagePct: number;
    expiredRupees: number;
  };
  tds: {
    fy: string;
    sec194R: TdsSection;
    sec194C: TdsSection;
  };
  /**
   * Client fund (fund reconciliation engine — full detail on /admin/fund). received = opening + receipts.
   * null = the caller may not see the fund (e.g. MIS_USER) → the card is hidden. noClientContext = an un-assumed
   * Gifsy operator ("Open a client first"); hasSettings=false = nothing set up for this client yet ("Not set up").
   */
  fund: {
    receivedRupees: number;
    adjustmentsRupees: number;
    committedRupees: number;
    paidRupees: number;
    returnedRupees: number;
    balanceRupees: number;
    lowBalance: boolean;
    thresholdRupees: number | null;
    hasSettings: boolean;
    noClientContext?: boolean;
  } | null;
}

/* ─── Formatting helpers ─────────────────────────────────────────────────────── */

const fmtInt = (n: number) => n.toLocaleString('en-IN');
const fmtPct = (n: number) => `${n.toFixed(1)}%`;
const fmtRs = (n: number) =>
  `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function fmtTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

/* ─── Small presentational pieces (chrome only, fully prop-driven) ──────────── */

interface StatCardProps {
  label: string;
  value: string;
  sub?: string;
  icon: React.ElementType;
  iconBg: string;
  iconColor: string;
  valColor: string;
  /** Optional tag under the figure (e.g. the SnapshotTag on a "right now" card). */
  tag?: React.ReactNode;
}

function StatCard({ label, value, sub, icon: Icon, iconBg, iconColor, valColor, tag }: StatCardProps) {
  return (
    <Card className="border border-gray-100 shadow-sm rounded-2xl">
      <CardContent className="pt-6">
        <div className="flex items-center justify-between">
          <div className="min-w-0">
            <p className="text-sm text-gray-500">{label}</p>
            <p className={`text-3xl font-bold mt-1 ${valColor}`}>{value}</p>
            {sub && <p className="text-[11px] text-gray-400 mt-1">{sub}</p>}
            {tag && <div className="mt-1.5">{tag}</div>}
          </div>
          <div className={`p-3 rounded-xl ${iconBg} shrink-0`}>
            <Icon className={`w-6 h-6 ${iconColor}`} />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/* TDS three-line block (liability / deposited / outstanding) for one section. */
function TdsBlock({
  title, scopeLabel, section,
}: {
  title: string;
  scopeLabel: string;
  section: TdsSection;
}) {
  const outstandingColor =
    section.outstandingRupees > 0 ? 'text-red-600'
      : section.outstandingRupees < 0 ? 'text-green-600'
      : 'text-gray-700';
  return (
    <div className="rounded-xl border border-gray-100 bg-white px-4 py-4">
      <div className="flex items-center justify-between mb-3">
        <span className="text-sm font-semibold text-gray-700">{title}</span>
        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-gray-100 text-gray-500 uppercase tracking-wide">
          {scopeLabel}
        </span>
      </div>
      <dl className="space-y-1.5 text-sm">
        <div className="flex items-center justify-between">
          <dt className="text-gray-500">Liability</dt>
          <dd className="font-semibold text-gray-900">{fmtRs(section.liabilityRupees)}</dd>
        </div>
        <div className="flex items-center justify-between">
          <dt className="text-gray-500">Deposited</dt>
          <dd className="font-semibold text-gray-900">{fmtRs(section.depositedRupees)}</dd>
        </div>
        <div className="flex items-center justify-between border-t border-gray-100 pt-1.5">
          <dt className="text-gray-500">Outstanding</dt>
          <dd className={`font-bold ${outstandingColor}`}>{fmtRs(section.outstandingRupees)}</dd>
        </div>
      </dl>
      {section.importedPayoutsNote && (
        <p data-testid="finance-tds-imported-note" role="note" className="mt-2 text-[11px] text-amber-800">
          {section.importedPayoutsNote} — liability only, nothing was withheld.
        </p>
      )}
      {section.methodPendingNote && (section.methodPendingRupees ?? 0) > 0 && (
        <p data-testid="finance-tds-method-pending-note" role="note" className="mt-2 text-[11px] text-amber-800">
          {section.methodPendingNote} Counted in the 194R figures above — TDS is due only once a retailer passes the yearly 194R threshold.
        </p>
      )}
    </div>
  );
}

/* A single labelled ₹ row in the fund-reconciliation ledger. */
function FundRow({
  label, value, emphasis,
}: {
  label: string;
  value: number;
  emphasis?: 'balance' | 'low' | 'pending';
}) {
  const valCls =
    emphasis === 'low' ? 'text-red-700'
      : emphasis === 'pending' ? 'text-amber-600'
      : emphasis === 'balance' ? 'text-gray-900'
      : 'text-gray-700';
  return (
    <div className={`flex items-center justify-between py-2.5 ${emphasis ? 'border-t border-gray-100' : ''}`}>
      <span className="text-sm text-gray-500">{label}</span>
      <span className={`text-sm font-bold ${valCls}`}>{fmtRs(value)}</span>
    </div>
  );
}

/* ─── Page ───────────────────────────────────────────────────────────────────── */

export default function AdminFinanceDashboardPage() {
  const [data, setData] = useState<FinanceDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The ONE page month (URL ?month= / session / default the current IST month).
  const monthState = useDashboardMonth();
  const { month, ready: monthReady, setMonth } = monthState;

  useEffect(() => {
    if (!monthReady) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(withMonthParam('/api/admin/dashboard/finance', month), { headers: { ...authHeader() } })
      .then(async (r) => {
        if (!r.ok) throw new Error(`Request failed (${r.status})`);
        const json: unknown = await r.json();
        // The endpoint may return the bare shape or wrap it as { success, data }.
        const payload = (json && typeof json === 'object' && 'data' in json)
          ? (json as { data: FinanceDashboardData }).data
          : (json as FinanceDashboardData);
        if (!payload || typeof payload !== 'object' || !('liability' in payload)) {
          throw new Error('Empty or malformed response');
        }
        if (!cancelled) setData(payload);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Never leave another month's numbers behind a failed refetch.
        setData(null);
        setError(err instanceof Error ? err.message : 'Failed to load finance dashboard');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [month, monthReady]);

  // A refetch (month change) keeps the current numbers visible — labelled with THEIR period — plus "Updating…".
  const refetching = loading && !!data;
  const monthControls = (
    <div className="flex flex-wrap items-start justify-end gap-2 min-w-0">
      {refetching && (
        <span className="flex items-center gap-1 text-[11px] text-gray-400 self-center" data-testid="finance-dashboard-refetching">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          Updating…
        </span>
      )}
      <MonthPicker
        id="finance-month-filter"
        testId="finance-month-filter"
        value={month}
        onChange={setMonth}
        droppedMonth={monthState.droppedMonth}
        onDismissDropped={monthState.dismissDropped}
      />
    </div>
  );

  /* ── Initial loading state (full-page spinner only before the first payload) ── */
  if (loading && !data) {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h1 className="text-2xl font-bold tracking-tight" style={{ color: DARK_NAVY }}>
            Finance Dashboard
          </h1>
          {monthControls}
        </div>
        <div className="flex flex-col items-center justify-center py-32 text-gray-400" data-testid="finance-dashboard-loading">
          <Loader2 className="w-8 h-8 animate-spin mb-3" />
          <p className="text-sm">Loading finance dashboard…</p>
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
            Finance Dashboard
          </h1>
          {monthControls}
        </div>
        <Card className="border border-red-100 shadow-sm rounded-2xl" data-testid="finance-dashboard-error">
          <CardContent className="py-12 flex flex-col items-center text-center gap-2">
            <AlertCircle className="w-8 h-8 text-red-500" />
            <p className="text-sm font-semibold text-red-600">Couldn&apos;t load the finance dashboard</p>
            <p className="text-xs text-gray-500 max-w-md">
              {error ?? 'No data was returned by the server.'} Please refresh or try again later.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const { scope, liability, breakage, tds } = data;
  const fund = data.fund ?? null;
  // The fund figures are real only for a client context with something set up.
  const fundLive = !!fund && !fund.noClientContext && fund.hasSettings;
  // The month the numbers on screen were fetched for (the response's own echo; never the picker's new value).
  const dataMonth = data.monthFilter?.month ?? breakage.month ?? null;
  const breakagePeriod = breakage.month ? dashboardMonthLabel(breakage.month) : breakage.period;
  const tdsBasis = dataMonth === ALL_TIME
    ? 'the current financial year (All time is picked)'
    : dataMonth
      ? `the financial year of ${dashboardMonthLabel(dataMonth)}`
      : null;

  return (
    <div className="space-y-6" data-testid="finance-dashboard">

      {/* ── Header ── */}
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold tracking-tight" style={{ color: DARK_NAVY }}>
            Finance Dashboard
          </h1>
          <p className="text-sm text-gray-500 mt-1">
            {scope.tenant} · Points liability, breakage, TDS &amp; fund reconciliation · FY {scope.fy}
          </p>
        </div>
        <div className="flex flex-col items-end gap-2">
          {monthControls}
          <p className="text-xs text-gray-400">as of {fmtTimestamp(scope.generatedAt)}</p>
        </div>
      </div>

      {/* ── Points Liability ── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard
          label="Redeemable Liability"
          value={fmtRs(liability.redeemableRupees)}
          sub={`${fmtInt(liability.redeemablePoints)} pts redeemable${liabilitySplitNote(liability.owedPoints, liability.owedWallets) ? ` · ${liabilitySplitNote(liability.owedPoints, liability.owedWallets)}` : ''}`}
          icon={Coins} iconBg="bg-emerald-100" iconColor="text-emerald-700" valColor="text-emerald-700"
          tag={<SnapshotTag testId="snapshot-tag-redeemable" />}
        />
        <StatCard
          label="Locked Liability"
          value={fmtRs(liability.lockedRupees)}
          sub={`${fmtInt(liability.lockedPoints)} pts locked`}
          icon={Lock} iconBg="bg-indigo-100" iconColor="text-indigo-600" valColor="text-indigo-700"
          tag={<SnapshotTag testId="snapshot-tag-locked" />}
        />
        <StatCard
          label={`Breakage · ${breakagePeriod}`}
          value={fmtPct(breakage.breakagePct)}
          sub={`${fmtInt(breakage.expiredPoints)} expired · ${fmtRs(breakage.expiredRupees)}`}
          icon={TrendingDown} iconBg="bg-rose-100" iconColor="text-rose-600" valColor="text-rose-700"
        />
        {fund && fundLive && (
          <StatCard
            label="Fund balance"
            value={fmtRs(fund.balanceRupees)}
            sub={`${fmtRs(fund.committedRupees)} committed, not yet paid`}
            icon={Wallet} iconBg="bg-sky-100" iconColor="text-sky-600"
            valColor={fund.lowBalance ? 'text-red-700' : 'text-sky-700'}
            tag={<SnapshotTag testId="snapshot-tag-fund-balance" />}
          />
        )}
      </div>

      {/* ── Points Liability detail + Breakage ── */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">

        {/* Points liability (3 cols) */}
        <Card className="lg:col-span-3 border border-gray-100 shadow-sm rounded-2xl">
          <CardHeader>
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>Points Liability</CardTitle>
              <SnapshotTag testId="snapshot-tag-liability" />
            </div>
            <p className="text-xs text-gray-400 mt-0.5">
              Outstanding points obligation across all wallets · valued at {fmtInt(liability.conversionRate)} pts / ₹
            </p>
          </CardHeader>
          <CardContent className="pb-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="rounded-xl border border-gray-100 bg-emerald-50/40 px-4 py-4">
                <p className="text-xs font-semibold text-gray-600">Redeemable</p>
                <p className="text-3xl font-bold text-emerald-700 mt-1">{fmtRs(liability.redeemableRupees)}</p>
                <p className="text-[11px] text-gray-400 mt-1">{fmtInt(liability.redeemablePoints)} points</p>
              </div>
              <div className="rounded-xl border border-gray-100 bg-indigo-50/40 px-4 py-4">
                <p className="text-xs font-semibold text-gray-600">Locked</p>
                <p className="text-3xl font-bold text-indigo-700 mt-1">{fmtRs(liability.lockedRupees)}</p>
                <p className="text-[11px] text-gray-400 mt-1">{fmtInt(liability.lockedPoints)} points</p>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Breakage (2 cols) */}
        <Card className="lg:col-span-2 border border-gray-100 shadow-sm rounded-2xl">
          <CardHeader>
            <CardTitle data-testid="finance-breakage-title">Breakage · {breakagePeriod}</CardTitle>
            <p className="text-xs text-gray-400 mt-0.5" data-testid="finance-breakage-period">
              {breakage.month === ALL_TIME ? 'Lifetime — every point ever issued' : `Points issued and expired in ${breakagePeriod}`} · expired ÷ issued
            </p>
          </CardHeader>
          <CardContent className="pb-6 flex flex-col items-center justify-center gap-1.5 py-4">
            <TrendingDown className="w-7 h-7 text-rose-500" />
            <p className="text-4xl font-bold text-rose-600">{fmtPct(breakage.breakagePct)}</p>
            <p className="text-xs text-gray-500">
              {fmtInt(breakage.expiredPoints)} expired / {fmtInt(breakage.issuedPoints)} issued
            </p>
            <p className="text-[11px] text-gray-400">{fmtRs(breakage.expiredRupees)} value broken</p>
          </CardContent>
        </Card>
      </div>

      {/* ── TDS ── */}
      <Card className="border border-gray-100 shadow-sm rounded-2xl">
        <CardHeader>
          <div className="flex items-center gap-2">
            <Receipt className="w-4 h-4 text-gray-400" />
            <CardTitle data-testid="finance-tds-title">TDS Position · FY {tds.fy}</CardTitle>
          </div>
          <p className="text-xs text-gray-400 mt-0.5">
            {tdsBasis ? `Figures for ${tdsBasis} · ` : ''}194R is tenant-scoped; 194C is platform-wide (Gifsy deductor) by design
          </p>
        </CardHeader>
        <CardContent className="pb-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <TdsBlock title="Section 194R" scopeLabel="Tenant" section={tds.sec194R} />
            <TdsBlock title="Section 194C" scopeLabel="Platform" section={tds.sec194C} />
          </div>
        </CardContent>
      </Card>

      {/* ── Fund Reconciliation (hidden when the caller may not see the fund: fund === null) ── */}
      {fund && (
      <Card className="border border-gray-100 shadow-sm rounded-2xl" data-testid="finance-fund-card">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Fund Reconciliation</CardTitle>
            <SnapshotTag testId="snapshot-tag-fund" />
          </div>
          <p className="text-xs text-gray-400 mt-0.5">
            The client&apos;s advance less spend. Committed spend is already deducted from the balance.
          </p>
        </CardHeader>
        {fund.noClientContext ? (
          <CardContent className="pb-5">
            <p data-testid="finance-fund-no-client" className="text-sm text-gray-600">
              Open a client first — the fund is per client. Switch into a client from the Gifsy console to see its fund.
            </p>
          </CardContent>
        ) : !fund.hasSettings ? (
          <CardContent className="pb-5">
            <p data-testid="finance-fund-not-set-up" className="text-sm text-gray-600">
              Not set up — no advance, rates or alert have been recorded for this client yet.
            </p>
            <div className="pt-2 text-right">
              <Link href="/admin/fund" className="text-xs font-medium text-[var(--brand-primary)] hover:underline">
                Open fund reconciliation →
              </Link>
            </div>
          </CardContent>
        ) : (
        <CardContent className="pb-3">
          {fund.lowBalance && (
            <p data-testid="finance-fund-low" className="mb-2 flex items-center gap-1.5 rounded-lg bg-red-50 px-3 py-2 text-xs font-medium text-red-700">
              <AlertCircle className="h-3.5 w-3.5 flex-shrink-0" />
              Balance is below the low-balance threshold
              {fund.thresholdRupees != null ? ` of ${fmtRs(fund.thresholdRupees)}` : ''}. Spend is never blocked.
            </p>
          )}
          <FundRow label="Advance received" value={fund.receivedRupees} />
          <FundRow label="Adjustments" value={fund.adjustmentsRupees} />
          <FundRow label="Committed (not yet paid)" value={fund.committedRupees} emphasis="pending" />
          <FundRow label="Paid out" value={fund.paidRupees} />
          <FundRow label="Balance" value={fund.balanceRupees} emphasis={fund.lowBalance ? 'low' : 'balance'} />
          <div className="pt-2 text-right">
            <Link href="/admin/fund" className="text-xs font-medium text-[var(--brand-primary)] hover:underline">
              Open fund reconciliation →
            </Link>
          </div>
        </CardContent>
        )}
      </Card>
      )}

    </div>
  );
}
